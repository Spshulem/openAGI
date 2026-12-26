import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { FleetSessionIndex, auditSessionRecord, extractTranscriptMessages } from "../src/fleet/session-index.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createFleetCapability } from "../src/fleet/remote.js";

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
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions\n<environment_context>cwd=/tmp</environment_context>" }] } }),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Fix nebula_quantum_cache eviction bug" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Patched LRU eviction in nebula_quantum_cache and opened org/repo#909" }] } })
  ].join("\n") + "\n");
  fs.writeFileSync(claudeFile, [
    JSON.stringify({ type: "user", isMeta: true, message: { content: "Injected meta context that must not become jobToBeDone" } }),
    JSON.stringify({ type: "user", isCompactSummary: true, message: { content: "Compacted session summary" } }),
    JSON.stringify({ type: "user", message: { content: "<command-name>/clear</command-name>" } }),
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
  const claudeStored = await index.getSession(`claude:${claudeId}`);
  assert.match(claudeStored.jobToBeDone, /zephyr_oauth_pkce/i);
  assert.doesNotMatch(claudeStored.jobToBeDone, /Injected meta context/i);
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

test("PR #455 regressions: preserves disk transcript across live updates, backfills budget-capped embeddings, reads lastUserText & activeWork owner.threadKey", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-session-reg-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-session-reg-home-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 1. auditSessionRecord reads lastUserText (Codex/Claude field) and matches activeWork via owner.threadKey.
  const audited = auditSessionRecord({
    key: "codex:t_user",
    kind: "codex",
    title: "Queue worker retry",
    state: "running",
    live: true,
    lastUserText: "Investigate redis_sentinel_failover storm in staging",
    lastAgentText: "Patched backoff timer"
  }, {
    activeWork: [{
      id: "aw_1",
      title: "Ship Redis sentinel failover fix",
      status: "in_progress",
      owner: { threadKey: "codex:t_user" }
    }]
  });
  assert.match(audited.jobToBeDone, /redis_sentinel_failover/i);
  assert.match(audited.goal, /Ship Redis sentinel failover fix/);
  assert.match(audited.transcriptExcerpt, /redis_sentinel_failover/i);

  // 2. Live indexThreads preserves deep disk-derived transcript excerpt instead of overwriting it.
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "04");
  fs.mkdirSync(codexDir, { recursive: true });
  const idA = "22222222-3333-4444-5555-666666666666";
  const idB = "33333333-4444-5555-6666-777777777777";
  const idC = "44444444-5555-6666-7777-888888888888";
  const fileA = path.join(codexDir, `rollout-2026-12-04-${idA}.jsonl`);
  const fileB = path.join(codexDir, `rollout-2026-12-04-${idB}.jsonl`);
  const fileC = path.join(codexDir, `rollout-2026-12-04-${idC}.jsonl`);
  fs.writeFileSync(fileA, [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Fix cobalt_archive_compaction leak" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Resolved cobalt_archive_compaction leak." }] } })
  ].join("\n") + "\n");
  fs.writeFileSync(fileB, [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Audit amber_webhook_retry latency" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Tuned retry jitter." }] } })
  ].join("\n") + "\n");
  fs.writeFileSync(fileC, [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Verify quartz_billing_export CSV" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Verified CSV totals." }] } })
  ].join("\n") + "\n");

  // Make fileC newest across an earlier directory with many older files to verify no premature traversal cutoff.
  const oldDir = path.join(home, ".codex", "sessions", "2026", "01", "01");
  fs.mkdirSync(oldDir, { recursive: true });
  const oldTime = new Date("2026-01-01T00:00:00Z");
  for (let i = 0; i < 8; i += 1) {
    const p = path.join(oldDir, `rollout-2026-01-01-00000000-0000-0000-0000-00000000000${i}.jsonl`);
    fs.writeFileSync(p, JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: `Old session ${i}` } }) + "\n");
    fs.utimesSync(p, oldTime, oldTime);
  }
  const nowTime = new Date("2026-12-04T18:00:00Z");
  for (const f of [fileA, fileB, fileC]) fs.utimesSync(f, nowTime, nowTime);

  const index = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => index.close());

  // maxFiles: 3 must still pick the 3 newest files even though 8 older files were visited first!
  // embedBudget: 1 leaves 2 sessions unembedded on pass 1.
  const scan1 = await index.refreshLocalTranscripts({ homeDir: home, maxFiles: 3, force: true, embedBudget: 1 });
  assert.equal(scan1.scanned, 3);
  assert.equal(scan1.updated, 3);
  assert.equal(scan1.embedded, 1);

  // Pass 2 has 0 modified transcript files, yet backfills the remaining 2 persisted sessions' embeddings!
  const scan2 = await index.refreshLocalTranscripts({ homeDir: home, maxFiles: 3, force: true, embedBudget: 2 });
  assert.equal(scan2.updated, 0);
  assert.equal(scan2.skippedCached, 3);
  assert.equal(scan2.embedded, 2);

  // Live indexThreads update with only a short status message must preserve the deep disk transcript excerpt!
  await index.indexThreads([{
    key: `codex:${idA}`,
    kind: "codex",
    id: idA,
    title: "Compaction status",
    state: "idle",
    lastAgentText: "Waiting for CI"
  }], { embedBudget: 5 });
  const hitAfterLiveUpdate = await index.searchHybrid("cobalt_archive_compaction", { limit: 5 });
  assert.equal(hitAfterLiveUpdate.results[0]?.key, `codex:${idA}`);
});

test("PR #455 regressions: includeArchived=false filters lexical archived matches and createFleetCapability forwards search/index params", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-cap-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-cap-home-"));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const supervisor = new FleetSupervisor({ dataDir });
  t.after(() => supervisor.stop());

  supervisor.recordDiscoveredThread({
    key: "paseo:srv.arch1",
    kind: "paseo",
    id: "arch1",
    title: "Archived titanium_flux_migration work",
    state: "archived",
    archived: true,
    live: false,
    lastActivityAt: "2026-11-01T10:00:00.000Z",
    lastUserText: "Run titanium_flux_migration on old cluster"
  });
  supervisor.recordDiscoveredThread({
    key: "paseo:srv.live1",
    kind: "paseo",
    id: "live1",
    title: "Active titanium_flux_migration follow-up",
    state: "running",
    archived: false,
    live: true,
    lastActivityAt: "2026-12-04T17:00:00.000Z",
    lastUserText: "Finish titanium_flux_migration rollout"
  });

  // Search with includeArchived: false must exclude archived threads from both hybrid AND lexical results.
  const activeOnly = await supervisor.searchThreads({
    query: "titanium_flux_migration",
    includeArchived: false,
    homeDir: home,
    includeDisk: false,
    includeRemotePaseoHosts: false
  });
  assert.equal(activeOnly.results.some((r) => r.key === "paseo:srv.arch1"), false);
  assert.equal(activeOnly.results.some((r) => r.key === "paseo:srv.live1"), true);

  // createFleetCapability forwards deep & includeArchived and permits /fleet/api/search/index + /reindex.
  const capability = createFleetCapability(supervisor);
  const capSearch = await capability.invoke("request", {
    method: "GET",
    path: "/fleet/api/search",
    body: { query: "titanium_flux_migration", includeArchived: false, deep: true, limit: 10 }
  });
  assert.equal(capSearch.response.status, 200);
  assert.equal(capSearch.response.body.searchTier, "deep");
  assert.equal(capSearch.response.body.results.some((r) => r.key === "paseo:srv.arch1"), false);

  const capIndex = await capability.invoke("request", { method: "GET", path: "/fleet/api/search/index" });
  assert.equal(capIndex.response.status, 200);
  assert.ok(capIndex.response.body.total >= 2);

  const capReindex = await capability.invoke("request", { method: "POST", path: "/fleet/api/search/reindex" });
  assert.equal(capReindex.response.status, 200);
  assert.equal(capReindex.response.body.ok, true);
});

test("PR #455 Round 2 regressions: initial user request >48 messages, Paseo ownership migration, embedder model invalidation, and persisted lifecycle roundtrip", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-session-r2-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-session-r2-home-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 1. Persisted lifecycle states (ready_to_merge, needs_human) round-trip cleanly when re-audited.
  const readyAudited = auditSessionRecord({ key: "codex:r1", title: "Ready PR", state: "ready_to_merge" });
  assert.equal(readyAudited.status, "ready_to_merge");
  const humanAudited = auditSessionRecord({ key: "codex:r2", title: "Needs decision", state: "needs_human" });
  assert.equal(humanAudited.status, "needs_human");

  // 2. Transcript with >48 messages preserves the initial user request in jobToBeDone & searchable excerpt.
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "04");
  fs.mkdirSync(codexDir, { recursive: true });
  const longId = "55555555-6666-7777-8888-999999999999";
  const longFile = path.join(codexDir, `rollout-2026-12-04-${longId}.jsonl`);
  const lines = [
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for repo\nAlways follow repository conventions." }] } }),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "<environment_context>cwd=/repo</environment_context>\n## My request for Codex:\nBuild invoice_reconciliation_ledger nightly audit" } })
  ];
  for (let i = 0; i < 55; i += 1) {
    if (i % 2 === 0) {
      lines.push(JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Follow-up status message ${i}` }] } }));
    } else {
      lines.push(JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: `Follow-up status message ${i}` } }));
    }
  }
  fs.writeFileSync(longFile, lines.join("\n") + "\n");

  const makeEmbedder = (model, dim) => ({
    name: "openai",
    model,
    dim,
    async embed(text) { return (await this.embedMany([text]))[0]; },
    async embedMany(texts) {
      return texts.map((text) => {
        const vec = new Array(dim).fill(0);
        const lower = String(text).toLowerCase();
        if (/invoice|reconciliation|billing|payment/.test(lower)) vec[0] = 1;
        else vec[dim - 1] = 1;
        return vec;
      });
    }
  });

  const index1 = new FleetSessionIndex({ dir, embedder: makeEmbedder("text-embedding-3-small", 4) });
  // Pre-seed native session with ready-needs-human status to confirm refresh preserves ready_to_merge.
  await index1.indexThreads([{ key: `codex:${longId}`, kind: "codex", id: longId, title: "Invoice audit", state: "ready-needs-human" }]);

  // First transcript scan stores under native key codex:<longId> and preserves initial user request + ready_to_merge.
  const scanNative = await index1.refreshLocalTranscripts({ homeDir: home, force: true });
  assert.equal(scanNative.updated, 1);
  const nativeRec = await index1.getSession(`codex:${longId}`);
  assert.equal(nativeRec.status, "ready_to_merge");
  assert.match(nativeRec.jobToBeDone, /invoice_reconciliation_ledger/i);
  const longHit = await index1.searchHybrid("invoice_reconciliation_ledger", { limit: 5 });
  assert.equal(longHit.results[0]?.key, `codex:${longId}`);
  const warmSemantic = await index1.searchHybrid("customer payment", { limit: 5 });
  assert.equal(warmSemantic.results[0]?.key, `codex:${longId}`);

  // 3. Reconcile ownership when Paseo mapping later appears for an unchanged transcript file:
  // must NOT skip via mtime cache, must migrate/delete the obsolete native record,
  // and must evict the obsolete key from the warmed in-memory search corpus cache.
  const paseoMap = new Map([[longId, { id: "agent_inv", serverId: "srv1", title: "Invoice Ledger", provider: "codex", status: "idle", archived: false }]]);
  const scanMigrated = await index1.refreshLocalTranscripts({ homeDir: home, paseoByNativeId: paseoMap, force: true });
  assert.equal(scanMigrated.skippedCached, 0);
  assert.equal(scanMigrated.updated, 1);
  assert.equal(await index1.getSession(`codex:${longId}`), null, "obsolete native key must be removed after Paseo link migration");
  const warmAfterMigration = await index1.searchHybrid("invoice_reconciliation_ledger", { limit: 10 });
  assert.equal(warmAfterMigration.results.some((r) => r.key === `codex:${longId}`), false, "obsolete native key must be evicted from warm corpus cache");
  assert.equal(warmAfterMigration.results[0]?.key, "paseo:srv1.agent_inv");
  const warmSemAfterMigration = await index1.searchHybrid("customer payment", { limit: 10 });
  assert.equal(warmSemAfterMigration.results.some((r) => r.key === `codex:${longId}`), false, "obsolete native embedding must be evicted from warm corpus cache");
  const migratedRec = await index1.getSession("paseo:srv1.agent_inv");
  assert.ok(migratedRec);
  assert.match(migratedRec.jobToBeDone, /invoice_reconciliation_ledger/i);
  assert.equal(migratedRec.openChat?.app, "paseo", "migrated Paseo record must recompute openChat instead of inheriting codex routing");
  assert.equal(migratedRec.openChat?.agentId, "agent_inv");
  assert.equal(migratedRec.openChat?.serverId, "srv1");
  index1.close();

  // 4. Reopening with a different embedding model/dimension invalidates old vectors and re-embeds cleanly.
  const index2 = new FleetSessionIndex({ dir, embedder: makeEmbedder("text-embedding-3-large", 8) });
  t.after(() => index2.close());
  const reembedded = await index2.indexThreads([], { embedBudget: 10 });
  assert.equal(reembedded.embedded, 1);
  const semAfterModelChange = await index2.searchHybrid("customer payment", { limit: 5 });
  assert.equal(semAfterModelChange.results[0]?.key, "paseo:srv1.agent_inv");
  assert.ok(semAfterModelChange.results[0].matchSignals.includes("semantic_openai"));
});

test("PR #455 Round 3 regressions: FTS excludes archived before LIMIT and supervisor merges classified snapshot facts onto cached raw threads", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-session-r3-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r3-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r3-home-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 1. 45 archived title matches must not crowd out an active transcript-only match when includeArchived: false.
  const index = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => index.close());
  const batch = [];
  for (let i = 0; i < 45; i += 1) {
    batch.push({
      key: `codex:arch-${i}`,
      kind: "codex",
      title: `zephyr_limit_probe archived task ${i}`,
      state: "archived",
      archived: true,
      lastActivityAt: `2026-11-01T00:00:${String(i).padStart(2, "0")}Z`
    });
  }
  batch.push({
    key: "codex:active-needle",
    kind: "codex",
    title: "Unrelated generic session title",
    state: "running",
    live: true,
    archived: false,
    lastActivityAt: "2026-12-04T18:00:00.000Z",
    lastAgentFull: "Deep transcript mentions zephyr_limit_probe only in transcript excerpt"
  });
  await index.indexThreads(batch, { embedBudget: 0 });
  const activeRes = await index.searchHybrid("zephyr_limit_probe", { limit: 5, includeArchived: false });
  assert.equal(activeRes.results[0]?.key, "codex:active-needle");

  // 2. FleetSupervisor merges classified snapshot state & fetched PR details onto raw lastThreads entries.
  const supervisor = new FleetSupervisor({ dataDir });
  t.after(() => supervisor.stop());
  supervisor.lastThreads.set("codex:snap1", {
    key: "codex:snap1",
    kind: "codex",
    id: "snap1",
    title: "Ship prism_snapshot_merge PR",
    agentStatus: "idle",
    lastUserText: "Prepare prism_snapshot_merge for review",
    lastAgentText: "All checks green"
  });
  supervisor.store.recordSnapshot({
    at: "2026-12-04T18:10:00.000Z",
    threads: [{
      key: "codex:snap1",
      kind: "codex",
      id: "snap1",
      title: "Ship prism_snapshot_merge PR",
      state: "ready-needs-human",
      pr: { ref: "Spshulem/openAGI#999", title: "Prism snapshot merge", state: "OPEN" },
      lastActivityAt: "2026-12-04T18:10:00.000Z"
    }]
  });

  const snapSearch = await supervisor.searchThreads({
    query: "prism_snapshot_merge",
    homeDir: home,
    includeDisk: false,
    includeRemotePaseoHosts: false
  });
  assert.equal(snapSearch.results[0]?.key, "codex:snap1");
  assert.equal(snapSearch.results[0]?.audit?.status, "ready_to_merge");
  assert.ok(snapSearch.results[0]?.audit?.deliverables?.some((d) => d.includes("Spshulem/openAGI#999")));
  assert.match(snapSearch.results[0]?.audit?.jobToBeDone ?? "", /prism_snapshot_merge/i);
});

test("PR #455 Round 4 regressions: live Claude process preserves classified state, openChat deep-link change invalidates cache, and PR #455 does not exact-match #4550", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-session-r4-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Live Claude peer process waiting on permission prompt keeps needs_human (never overwritten to running).
  const blockedClaude = auditSessionRecord({
    key: "claude:c1",
    kind: "claude",
    title: "Claude permission prompt",
    state: "needs-human",
    live: { pid: 4321, status: "waiting" }
  });
  assert.equal(blockedClaude.status, "needs_human");
  assert.equal(blockedClaude.live, false);
  const idleClaude = auditSessionRecord({
    key: "claude:c2",
    kind: "claude",
    title: "Claude idle peer",
    state: "idle",
    live: { pid: 4322, status: "idle" }
  });
  assert.equal(idleClaude.status, "idle");
  assert.equal(idleClaude.live, false);
  const busyClaude = auditSessionRecord({
    key: "claude:c3",
    kind: "claude",
    title: "Claude active turn",
    live: { pid: 4323, status: "busy" }
  });
  assert.equal(busyClaude.status, "running");
  assert.equal(busyClaude.live, true);

  // 2. openChat deep-link discovery updates persisted record even when audit text is unchanged.
  const index = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => index.close());
  const first = await index.indexThreads([{
    key: "codex:cond1",
    kind: "codex",
    title: "Conductor hosted session",
    state: "idle",
    openChat: { label: "Open in Conductor", url: null }
  }]);
  assert.equal(first.updated, 1);
  const second = await index.indexThreads([{
    key: "codex:cond1",
    kind: "codex",
    title: "Conductor hosted session",
    state: "idle",
    openChat: { label: "Open in Conductor", url: "conductor://workspace/abc/tab/1" }
  }]);
  assert.equal(second.updated, 1);
  const stored = await index.getSession("codex:cond1");
  assert.equal(stored.openChat?.url, "conductor://workspace/abc/tab/1");

  // 3. Searching for PR #455 must NOT exact-match PR #4550 or set confident: true!
  await index.indexThreads([{
    key: "paseo:s1.pr4550",
    kind: "paseo",
    title: "Unrelated future PR",
    pr: { ref: "acme/app#4550", title: "Unrelated PR 4550" },
    state: "idle"
  }]);
  const resUrl = await index.searchHybrid("https://github.com/acme/app/pull/455", { limit: 5 });
  assert.equal(resUrl.confident, false);
  assert.equal(resUrl.results.some((r) => r.matchSignals.includes("exact_pr")), false);
  const resNum = await index.searchHybrid("#455", { limit: 5 });
  assert.equal(resNum.confident, false);
  assert.equal(resNum.results.some((r) => r.matchSignals.includes("exact_pr")), false);
});

test("PR #455 Round 5 regressions: archived lexical hit does not block Tier 2 deep fallback and linked Paseo refresh preserves classified state", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r5-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r5-home-"));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "04");
  fs.mkdirSync(codexDir, { recursive: true });
  const diskId = "66666666-7777-8888-9999-aaaaaaaaaaaa";
  const linkedId = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
  fs.writeFileSync(path.join(codexDir, `rollout-2026-12-04-${diskId}.jsonl`), [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Audit sentinel invoice pipeline" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Fixed sentinel invoice reconciliation" } })
  ].join("\n") + "\n");
  fs.writeFileSync(path.join(codexDir, `rollout-2026-12-04-${linkedId}.jsonl`), [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Prepare opal_linked_ready release PR" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Ready to merge Spshulem/openAGI#888" } })
  ].join("\n") + "\n");

  const supervisor = new FleetSupervisor({ dataDir });
  t.after(() => supervisor.stop());

  // 1. Archived high-scoring lexical hit must NOT suppress Tier 2 fallback when includeArchived: false.
  supervisor.recordDiscoveredThread({
    key: "paseo:srv.arch_inv",
    kind: "paseo",
    id: "arch_inv",
    title: "sentinel invoice",
    state: "archived",
    archived: true,
    live: false,
    lastActivityAt: "2026-11-01T10:00:00.000Z"
  });
  const activeRes = await supervisor.searchThreads({
    query: "sentinel invoice",
    includeArchived: false,
    homeDir: home,
    includeDisk: true,
    includeRemotePaseoHosts: false
  });
  assert.equal(activeRes.deepFallbackUsed, true);
  assert.equal(activeRes.results.some((r) => r.key === `codex:${diskId}`), true);
  assert.equal(activeRes.results.some((r) => r.key === "paseo:srv.arch_inv"), false);

  // 2. Linked Paseo thread with raw agentStatus: "idle" and classified state: "ready-needs-human"
  // must retain ready_to_merge across deep transcript refresh.
  supervisor.lastThreads.set("paseo:srv.linked1", {
    key: "paseo:srv.linked1",
    kind: "paseo",
    id: "linked1",
    title: "Opal Linked Release",
    agentStatus: "idle",
    meta: { serverId: "srv", provider: "codex", aliases: [`codex:${linkedId}`] }
  });
  supervisor.store.recordSnapshot({
    at: "2026-12-04T18:40:00.000Z",
    threads: [{
      key: "paseo:srv.linked1",
      kind: "paseo",
      id: "linked1",
      title: "Opal Linked Release",
      state: "ready-needs-human",
      pr: { ref: "Spshulem/openAGI#888", title: "Opal Linked Release", state: "OPEN" }
    }]
  });

  await supervisor.reindexSearchIndex({ includeLocalTranscripts: true, force: true, homeDir: home });
  const linkedSearch = await supervisor.searchThreads({
    query: "opal_linked_ready",
    homeDir: home,
    includeDisk: false,
    includeRemotePaseoHosts: false
  });
  assert.equal(linkedSearch.results[0]?.key, "paseo:srv.linked1");
  assert.equal(linkedSearch.results[0]?.audit?.status, "ready_to_merge");
  assert.equal(linkedSearch.results[0]?.state, "ready-needs-human", "public search state must preserve hyphenated Mac palette vocabulary");

  // 3. Index-only transcript search hit must be inspectable via GET /fleet/api/threads/<key> (never 404).
  const handleRoute = createFleetRoute({ supervisor });
  const detailResp = await handleRoute("GET", `/fleet/api/threads/codex:${diskId}`, new URL(`http://localhost/fleet/api/threads/codex:${diskId}`), async () => ({}));
  assert.equal(detailResp.status, 200);
  assert.equal(detailResp.body.thread.key, `codex:${diskId}`);

  // 4. Deep search against an existing classified live Paseo session must preserve branch, PR deliverables, and ready_to_merge
  // even if the local Paseo catalog has raw idle metadata.
  const deepLinked = await supervisor.searchThreads({
    query: "opal_linked_ready",
    deep: true,
    homeDir: home,
    includeDisk: true,
    includeRemotePaseoHosts: false
  });
  assert.equal(deepLinked.results[0]?.key, "paseo:srv.linked1");
  assert.equal(deepLinked.results[0]?.state, "ready-needs-human");
  assert.equal(deepLinked.results[0]?.audit?.status, "ready_to_merge");
  assert.ok(deepLinked.results[0]?.audit?.deliverables?.some((d) => d.includes("Spshulem/openAGI#888")));
});

test("PR #455 Round 8 regressions: Paseo agentId hydration, unarchiving restored transcript, and last assistant outcome selection", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r8-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r8-home-"));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 1. Hydrating a persisted index-only Paseo session parses agentId and serverId separately via parsePaseoThreadKey.
  const supervisor = new FleetSupervisor({ dataDir });
  t.after(() => supervisor.stop());
  await supervisor.sessionIndex.indexThreads([{
    key: "paseo:server1.agent42",
    kind: "paseo",
    id: "agent42",
    title: "Persisted Paseo Agent 42",
    state: "idle",
    meta: { serverId: "server1", provider: "codex" }
  }]);
  const hydrated = supervisor._threadFromIndexRecord(await supervisor.sessionIndex.getSession("paseo:server1.agent42"));
  assert.equal(hydrated.id, "agent42");
  assert.equal(hydrated.meta.serverId, "server1");
  const detail = supervisor.threadDetail("paseo:server1.agent42");
  assert.equal(detail.openChat?.agentId, "agent42");
  assert.equal(detail.openChat?.serverId, "server1");

  // 2. Unarchiving a Codex transcript (moving from archived_sessions -> sessions) clears persisted archived state,
  // and ending a transcript with a pending user message still uses the last assistant reply for outcome.
  const archDir = path.join(home, ".codex", "archived_sessions");
  const activeDir = path.join(home, ".codex", "sessions", "2026", "12", "04");
  fs.mkdirSync(archDir, { recursive: true });
  fs.mkdirSync(activeDir, { recursive: true });
  const moveId = "88888888-9999-aaaa-bbbb-cccccccccccc";
  const archFile = path.join(archDir, `rollout-2026-12-04-${moveId}.jsonl`);
  const activeFile = path.join(activeDir, `rollout-2026-12-04-${moveId}.jsonl`);
  const transcriptBody = [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Fix garnet_billing_retries" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Fixed garnet_billing_retries exponential backoff." } }),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Now investigate the unrelated audio dropout" } })
  ].join("\n") + "\n";
  fs.writeFileSync(archFile, transcriptBody);

  await supervisor.sessionIndex.refreshLocalTranscripts({ homeDir: home, force: true });
  const archivedRec = await supervisor.sessionIndex.getSession(`codex:${moveId}`);
  assert.equal(archivedRec.archived, true);
  assert.match(archivedRec.outcome, /garnet_billing_retries exponential backoff/i);
  assert.doesNotMatch(archivedRec.outcome, /unrelated audio dropout/i);

  // Move transcript from archived_sessions back to active sessions and re-scan.
  fs.renameSync(archFile, activeFile);
  await supervisor.sessionIndex.refreshLocalTranscripts({ homeDir: home, force: true });
  const restoredRec = await supervisor.sessionIndex.getSession(`codex:${moveId}`);
  assert.equal(restoredRec.archived, false);
  assert.equal(restoredRec.status, "idle");
  const activeHit = await supervisor.sessionIndex.searchHybrid("garnet_billing_retries", { limit: 5, includeArchived: false });
  assert.equal(activeHit.results[0]?.key, `codex:${moveId}`);
});

test("PR #455 Round 9 regressions: relocated Claude duplicate copies keep newest only, and hydrated index-only threads refresh without overwriting disk updates", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r9-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r9-home-"));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 1. Relocated Claude session with two project-slug copies must retain only the newest copy across scans.
  const oldProj = path.join(home, ".claude", "projects", "-old-repo");
  const newProj = path.join(home, ".claude", "projects", "-new-repo");
  fs.mkdirSync(oldProj, { recursive: true });
  fs.mkdirSync(newProj, { recursive: true });
  const dupId = "dddddddd-eeee-ffff-0000-111111111111";
  const oldCopy = path.join(oldProj, `${dupId}.jsonl`);
  const newCopy = path.join(newProj, `${dupId}.jsonl`);
  fs.writeFileSync(oldCopy, [
    JSON.stringify({ type: "user", message: { content: "Outdated relocated_claude_dup request" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Old outdated copy." }] } })
  ].join("\n") + "\n");
  fs.writeFileSync(newCopy, [
    JSON.stringify({ type: "user", message: { content: "Current relocated_claude_dup request" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Completed current copy cleanly." }] } })
  ].join("\n") + "\n");
  fs.utimesSync(oldCopy, new Date("2026-12-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"));
  fs.utimesSync(newCopy, new Date("2026-12-04T19:00:00Z"), new Date("2026-12-04T19:00:00Z"));

  const supervisor = new FleetSupervisor({ dataDir });
  t.after(() => supervisor.stop());

  const scanA = await supervisor.sessionIndex.refreshLocalTranscripts({ homeDir: home, force: true });
  assert.equal(scanA.scanned, 1);
  const recA = await supervisor.sessionIndex.getSession(`claude:${dupId}`);
  assert.match(recA.jobToBeDone, /Current relocated_claude_dup/);
  const scanB = await supervisor.sessionIndex.refreshLocalTranscripts({ homeDir: home, force: true });
  assert.equal(scanB.updated, 0);
  assert.equal(scanB.skippedCached, 1);

  // 2. Hydrated index-only thread must refresh after a disk transcript update and never overwrite the updated outcome on the next search.
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "04");
  fs.mkdirSync(codexDir, { recursive: true });
  const evolveId = "eeeeeeee-ffff-0000-1111-222222222222";
  const evolveFile = path.join(codexDir, `rollout-2026-12-04-${evolveId}.jsonl`);
  fs.writeFileSync(evolveFile, [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Investigate onyx_evolve_outcome bug" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Still investigating" } })
  ].join("\n") + "\n");

  // First search discovers & hydrates onyx_evolve_outcome into knownThreads.
  const firstSearch = await supervisor.searchThreads({
    query: "onyx_evolve_outcome",
    deep: true,
    homeDir: home,
    includeDisk: true,
    includeRemotePaseoHosts: false
  });
  assert.match(firstSearch.results[0]?.audit?.outcome ?? "", /Still investigating/);

  // Append fixed outcome on disk (bump mtime & size) and run a deep search.
  fs.appendFileSync(evolveFile, JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Fixed onyx_evolve_outcome permanently." } }) + "\n");
  const bumped = new Date(Date.now() + 5000);
  fs.utimesSync(evolveFile, bumped, bumped);

  const deepUpdated = await supervisor.searchThreads({
    query: "onyx_evolve_outcome",
    deep: true,
    homeDir: home,
    includeDisk: true,
    includeRemotePaseoHosts: false
  });
  assert.match(deepUpdated.results[0]?.audit?.outcome ?? "", /Fixed onyx_evolve_outcome permanently/);

  // Subsequent ordinary Tier 1 search must KEEP the fixed outcome (not revert to "Still investigating"!).
  const nextOrdinary = await supervisor.searchThreads({
    query: "onyx_evolve_outcome",
    homeDir: home,
    includeDisk: true,
    includeRemotePaseoHosts: false
  });
  assert.match(nextOrdinary.results[0]?.audit?.outcome ?? "", /Fixed onyx_evolve_outcome permanently/);
  assert.match(supervisor.threadDetail(`codex:${evolveId}`)?.lastAgentMessage?.text ?? "", /Fixed onyx_evolve_outcome permanently/);
});

test("PR #455 Round 10 regressions: Claude uds: SendMessage extraction, deep archive preserves disk Claude audit, and federated search preserves hybrid semantic scores", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r10-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r10-home-"));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 1. Claude transcript with uds: SendMessage final reply (and a subagent SendMessage that must be ignored)
  // keeps accurate jobToBeDone & socket-delivered outcome even after deep search archive ingestion!
  const claudeDir = path.join(home, ".claude", "projects", "-tmp-billing");
  fs.mkdirSync(claudeDir, { recursive: true });
  const sockId = "ffffffff-0000-1111-2222-333333333333";
  fs.writeFileSync(path.join(claudeDir, `${sockId}.jsonl`), [
    JSON.stringify({ type: "user", message: { content: "Reconcile topaz_duplicate_invoices ledger mismatch" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "I will investigate now." }] } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "SendMessage", input: { to: "subagent:helper", message: "Internal subagent note must be ignored" } }] } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "SendMessage", input: { to: "uds:/tmp/session.sock", message: "Duplicate topaz_duplicate_invoices fixed and reconciled." } }] } })
  ].join("\n") + "\n");

  const supervisor = new FleetSupervisor({ dataDir });
  t.after(() => supervisor.stop());

  const deepClaude = await supervisor.searchThreads({
    query: "topaz_duplicate_invoices",
    deep: true,
    homeDir: home,
    includeDisk: true,
    includeRemotePaseoHosts: false
  });
  const hit = deepClaude.results.find((r) => r.key === `claude:${sockId}`);
  assert.ok(hit);
  assert.match(hit.audit.jobToBeDone, /Reconcile topaz_duplicate_invoices/i);
  assert.match(hit.audit.outcome, /Duplicate topaz_duplicate_invoices fixed and reconciled/i);
  assert.doesNotMatch(hit.audit.outcome, /Internal subagent note/i);

  // 2. includeScores flows through createFleetCapability -> routes.js -> supervisor.searchThreads so federated search preserves semantic ranking.
  const cap = createFleetCapability(supervisor);
  const scoredRes = await cap.invoke("request", {
    method: "GET",
    path: "/fleet/api/search",
    body: { query: "topaz_duplicate_invoices", includeScores: true, limit: 5 }
  });
  assert.equal(scoredRes.response.status, 200);
  assert.equal(typeof scoredRes.response.body.results[0]?.score, "number");
  assert.ok(scoredRes.response.body.results[0].score > 0);
});

test("PR #455 Round 11 regressions: ignores nested Claude subagent transcripts and advances lastActivityAt when a transcript grows", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-session-r11-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-session-r11-home-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 1. Nested <session-id>/subagents/*.jsonl must NOT be indexed as standalone owner sessions.
  const parentId = "12121212-3434-5656-7878-909090909090";
  const projDir = path.join(home, ".claude", "projects", "-tmp-app");
  const subDir = path.join(projDir, parentId, "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  const parentFile = path.join(projDir, `${parentId}.jsonl`);
  fs.writeFileSync(parentFile, [
    JSON.stringify({ type: "user", message: { content: "Investigate ruby_parent_task latency" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Initial parent reply." }] } })
  ].join("\n") + "\n");
  fs.writeFileSync(path.join(subDir, "agent-worker.jsonl"), [
    JSON.stringify({ type: "user", message: { content: "Internal worker_subagent_only instruction" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Worker done." }] } })
  ].join("\n") + "\n");
  const jan = new Date("2026-01-15T10:00:00.000Z");
  fs.utimesSync(parentFile, jan, jan);

  const index = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => index.close());

  const scan1 = await index.refreshLocalTranscripts({ homeDir: home, force: true });
  assert.equal(scan1.scanned, 1);
  assert.equal(await index.getSession("claude:agent-worker"), null);
  const recJan = await index.getSession(`claude:${parentId}`);
  assert.equal(recJan.lastActivityAt, jan.toISOString());

  // 2. Appending a reply and advancing mtime to December must advance lastActivityAt!
  fs.appendFileSync(parentFile, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Resolved ruby_parent_task in December." }] } }) + "\n");
  const dec = new Date("2026-12-04T19:30:00.000Z");
  fs.utimesSync(parentFile, dec, dec);
  const scan2 = await index.refreshLocalTranscripts({ homeDir: home, force: true });
  assert.equal(scan2.updated, 1);
  const recDec = await index.getSession(`claude:${parentId}`);
  assert.equal(recDec.lastActivityAt, dec.toISOString());
  assert.match(recDec.outcome, /Resolved ruby_parent_task in December/);
});

test("PR #455 Round 12 regressions: Conductor routing metadata preserved in threadDetail, async Codex cards excluded from outcome, and stale embeddings rejected on content change", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-session-r12-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r12-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r12-home-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 1. Persisted Conductor session retains conductorWorkspaceId/conductorSessionId & valid openChat URL in threadDetail().
  const supervisor = new FleetSupervisor({ dataDir });
  t.after(() => supervisor.stop());
  await supervisor.sessionIndex.indexThreads([{
    key: "conductor:ws_1:sess_9",
    kind: "conductor",
    id: "sess_9",
    title: "Conductor hosted task",
    state: "idle",
    meta: { conductorWorkspaceId: "ws_1", conductorSessionId: "sess_9" }
  }]);
  const condDetail = supervisor.threadDetail("conductor:ws_1:sess_9");
  assert.ok(condDetail?.openChat?.url, "Conductor deep link URL must survive index-only threadDetail hydration");
  assert.match(condDetail.openChat.url, /^conductor:\/\//);

  // 2. Async Codex agent_message card must NOT replace the preceding assistant reply in outcome.
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "04");
  fs.mkdirSync(codexDir, { recursive: true });
  const asyncId = "23232323-4545-6767-8989-abababababab";
  fs.writeFileSync(path.join(codexDir, `rollout-2026-12-04-${asyncId}.jsonl`), [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Ship jade_async_card fix" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Shipped jade_async_card fix and tests pass." } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", delivery: "async", message: "Choose next option:\n- Continue\n- Stop" } })
  ].join("\n") + "\n");
  await supervisor.sessionIndex.refreshLocalTranscripts({ homeDir: home, force: true });
  const asyncRec = await supervisor.sessionIndex.getSession(`codex:${asyncId}`);
  assert.match(asyncRec.outcome, /Shipped jade_async_card fix/);
  assert.doesNotMatch(asyncRec.outcome, /Choose next option/);

  // 3. Stale embeddings from before a description edit must be rejected when embedBudget was exhausted.
  const semanticEmbedder = {
    name: "openai",
    model: "test-v1",
    dim: 4,
    async embed(text) { return (await this.embedMany([text]))[0]; },
    async embedMany(texts) {
      return texts.map((t) => {
        const l = String(t).toLowerCase();
        if (/invoice|billing|payment/.test(l)) return [1, 0, 0, 0];
        if (/audio|microphone|speaker/.test(l)) return [0, 1, 0, 0];
        return [0, 0, 1, 0];
      });
    }
  };
  const index = new FleetSessionIndex({ dir, embedder: semanticEmbedder });
  t.after(() => index.close());
  await index.indexThreads([
    { key: "paseo:s1.a1", kind: "paseo", title: "Invoice retry task", state: "idle" },
    { key: "paseo:s1.a2", kind: "paseo", title: "Other task", state: "idle" }
  ], { embedBudget: 10 });
  // Edit BOTH sessions with embedBudget: 1 so a2 consumes the budget and a1 keeps a stale invoice vector on disk!
  await index.indexThreads([
    { key: "paseo:s1.a2", kind: "paseo", title: "Updated other task", state: "idle" },
    { key: "paseo:s1.a1", kind: "paseo", title: "Audio speaker calibration", state: "idle" }
  ], { embedBudget: 1 });
  const paymentSearch = await index.searchHybrid("customer payment", { limit: 5 });
  assert.equal(paymentSearch.results.some((r) => r.key === "paseo:s1.a1"), false, "stale pre-edit embedding must not match payment");
  assert.equal(paymentSearch.confident, false);
});

test("PR #455 Round 14 regressions: hydrated Paseo sessions read native linked transcripts cleanly, and transcript refresh retains merged PR evidence", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r14-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r14-home-"));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 1. Hydrated Paseo session absent from live caches must preserve native aliases & transcript path
  // so readThreadConversation() returns the real multi-turn Claude conversation instead of a flattened fallback.
  const projDir = path.join(home, ".claude", "projects", "-tmp-r14-paseo");
  fs.mkdirSync(projDir, { recursive: true });
  const claudeId = "34343434-5656-7878-9090-abababababab";
  const claudeFile = path.join(projDir, `${claudeId}.jsonl`);
  fs.writeFileSync(claudeFile, [
    JSON.stringify({ type: "user", message: { content: "First user turn: audit sapphire_paseo_hydrate retry queue" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "First assistant turn: found missing backoff cap." }] } }),
    JSON.stringify({ type: "user", message: { content: "Second user turn: add unit coverage for the cap" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Second assistant turn: added tests and all pass." }] } })
  ].join("\n") + "\n");

  const supervisor = new FleetSupervisor({
    dataDir,
    config: { paths: { home } }
  });
  t.after(() => supervisor.stop());

  const paseoByNativeId = new Map([[claudeId, {
    id: "paseo_agent_r14",
    serverId: "srv1",
    title: "Sapphire Paseo Hydrate",
    provider: "claude",
    status: "idle",
    cwd: "/tmp/r14-paseo",
    updatedAt: "2026-12-04T19:45:00.000Z"
  }]]);
  await supervisor.sessionIndex.refreshLocalTranscripts({ homeDir: home, paseoByNativeId, force: true });

  // Simulate restart / live-cache eviction: neither lastThreads nor knownThreads holds the live Paseo thread.
  supervisor.lastThreads.clear();
  supervisor.knownThreads.clear();

  const rec = await supervisor.sessionIndex.getSession("paseo:srv1.paseo_agent_r14");
  assert.deepEqual(rec.meta?.aliases, [`claude:${claudeId}`]);

  const convo = await supervisor.threadConversation("paseo:srv1.paseo_agent_r14");
  assert.equal(convo.messages.length, 4);
  assert.deepEqual(convo.messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.match(convo.messages[0].text, /First user turn/);
  assert.match(convo.messages[3].text, /Second assistant turn/);

  // Direct meta.file + meta.provider fallback also works when aliases are absent (legacy persisted rows).
  const legacyThread = {
    ...supervisor._threadFromIndexRecord(rec),
    meta: { provider: "claude", file: claudeFile, serverId: "srv1", fromSessionIndex: true }
  };
  supervisor.knownThreads.set("paseo:srv1.legacy_r14", { ...legacyThread, key: "paseo:srv1.legacy_r14" });
  const legacyConvo = await supervisor.threadConversation("paseo:srv1.legacy_r14");
  assert.equal(legacyConvo.messages.length, 4);
  assert.deepEqual(legacyConvo.messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);

  // 2. Refreshing a native transcript on disk must retain previously audited MERGED PR outcome & deliverable.
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "04");
  fs.mkdirSync(codexDir, { recursive: true });
  const mergedId = "45454545-6767-8989-0101-cdcdcdcdcdcd";
  const mergedFile = path.join(codexDir, `rollout-2026-12-04-${mergedId}.jsonl`);
  fs.writeFileSync(mergedFile, [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Fix retries in acme/app#455" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "The fix is ready for review (mentions acme/app#100 too)." } })
  ].join("\n") + "\n");

  await supervisor.sessionIndex.indexThreads([{
    key: `codex:${mergedId}`,
    kind: "codex",
    id: mergedId,
    title: "Fix retries",
    repo: "acme/app",
    pr: { ref: "acme/app#455", title: "Fix retries", state: "MERGED" },
    prRefs: ["acme/app#455"],
    state: "done",
    lastActivityAt: "2026-12-04T19:40:00.000Z"
  }]);
  const beforeRefresh = await supervisor.sessionIndex.getSession(`codex:${mergedId}`);
  assert.equal(beforeRefresh.outcome, "Merged acme/app#455 (Fix retries)");
  assert.equal(beforeRefresh.meta?.prState, "MERGED");
  assert.equal(beforeRefresh.meta?.prRef, "acme/app#455");

  await supervisor.sessionIndex.refreshLocalTranscripts({ homeDir: home, force: true });
  const afterRefresh = await supervisor.sessionIndex.getSession(`codex:${mergedId}`);
  assert.equal(afterRefresh.outcome, "Merged acme/app#455 (Fix retries)");
  assert.ok(afterRefresh.deliverables.some((d) => d.includes("acme/app#455") && /\(merged\)/i.test(d)));
  assert.equal(afterRefresh.meta?.prState, "MERGED");
  assert.equal(afterRefresh.meta?.prRef, "acme/app#455");

  // 3. Round 15: live partial indexThreads() update with a follow-up lastUserText ("Thanks, now check CI")
  // must preserve the disk-derived initial owner request in jobToBeDone & description while updating status/outcome.
  const liveDiskId = "56565656-7878-9090-1212-dededededede";
  const liveDiskFile = path.join(codexDir, `rollout-2026-12-04-${liveDiskId}.jsonl`);
  fs.writeFileSync(liveDiskFile, [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Fix duplicate invoice charging" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Implemented idempotency keys for invoice charging." } }),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Thanks, now check CI" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "CI is now green on all jobs." } })
  ].join("\n") + "\n");

  await supervisor.sessionIndex.refreshLocalTranscripts({ homeDir: home, force: true });
  const diskBefore = await supervisor.sessionIndex.getSession(`codex:${liveDiskId}`);
  assert.equal(diskBefore.jobToBeDone, "Fix duplicate invoice charging");
  assert.equal(diskBefore.meta?.initialOwnerPrompt, "Fix duplicate invoice charging");

  // Simulate partial live Codex thread exposing only latest user turn ("Thanks, now check CI") + new outcome.
  await supervisor.sessionIndex.indexThreads([{
    key: `codex:${liveDiskId}`,
    kind: "codex",
    id: liveDiskId,
    title: "Invoice charging fix",
    state: "ready-needs-human",
    lastUserText: "Thanks, now check CI",
    lastAgentText: "CI is green and ready to merge.",
    lastActivityAt: "2026-12-04T20:05:00.000Z"
  }]);
  const afterLive = await supervisor.sessionIndex.getSession(`codex:${liveDiskId}`);
  assert.equal(afterLive.jobToBeDone, "Fix duplicate invoice charging");
  assert.equal(afterLive.status, "ready_to_merge");
  assert.match(afterLive.description, /Fix duplicate invoice charging/);
  assert.doesNotMatch(afterLive.jobToBeDone, /Thanks, now check CI/);

  // 4. Round 16: (a) refreshLocalTranscripts with empty paseoByNativeId (e.g. after restart / offline host)
  // preserves persisted Paseo ownership & openChat.agentId even when transcript grows, and
  // (b) a freshly instantiated FleetSupervisor synchronously resolves persisted index-only threadDetail & threadConversation immediately.
  const offlineRes = await supervisor.sessionIndex.refreshLocalTranscripts({
    homeDir: home,
    paseoByNativeId: new Map(),
    force: true
  });
  assert.equal(offlineRes.updated, 0, "unchanged Paseo-linked file must stay cached even when paseoByNativeId is empty");
  assert.ok(await supervisor.sessionIndex.getSession("paseo:srv1.paseo_agent_r14"));
  assert.equal(await supervisor.sessionIndex.getSession(`claude:${claudeId}`), null);

  // Append a new turn while Paseo host is still offline: key & openChat.agentId must remain paseo_agent_r14!
  fs.appendFileSync(claudeFile, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Third turn while host offline." }] } }) + "\n");
  const bumpedOffline = new Date(Date.now() + 8000);
  fs.utimesSync(claudeFile, bumpedOffline, bumpedOffline);
  await supervisor.sessionIndex.refreshLocalTranscripts({
    homeDir: home,
    paseoByNativeId: new Map(),
    force: true
  });
  const stillPaseo = await supervisor.sessionIndex.getSession("paseo:srv1.paseo_agent_r14");
  assert.ok(stillPaseo);
  assert.equal(stillPaseo.openChat?.agentId, "paseo_agent_r14");
  assert.equal(await supervisor.sessionIndex.getSession(`claude:${claudeId}`), null);

  // Brand-new FleetSupervisor instance after restart resolves persisted threadDetail synchronously on first call!
  const restarted = new FleetSupervisor({
    dataDir,
    config: { paths: { home } }
  });
  t.after(() => restarted.stop());
  const firstDetail = restarted.threadDetail("paseo:srv1.paseo_agent_r14");
  assert.ok(firstDetail, "threadDetail must immediately find persisted index record on cold startup");
  assert.equal(firstDetail.openChat?.agentId, "paseo_agent_r14");
  const firstConvo = await restarted.threadConversation("paseo:srv1.paseo_agent_r14");
  assert.equal(firstConvo.messages.length, 5);

  // 5. Round 17: (a) Partial 24-entry Paseo meta.conversation must NOT overwrite disk-derived initialOwnerPrompt,
  // and (b) unresponsive remote OpenAI embedder must NEVER block lexical searchThreads() (even across consecutive calls).
  await supervisor.sessionIndex.indexThreads([{
    key: `codex:${liveDiskId}`,
    kind: "paseo",
    id: "paseo_partial_convo",
    title: "Invoice charging fix",
    state: "idle",
    lastUserText: "Thanks, now check CI",
    lastAgentText: "Checked CI.",
    meta: {
      conversation: [
        { role: "user", text: "Thanks, now check CI" },
        { role: "assistant", text: "Checked CI." }
      ]
    }
  }]);
  const afterPartialConvo = await supervisor.sessionIndex.getSession(`codex:${liveDiskId}`);
  assert.equal(afterPartialConvo.jobToBeDone, "Fix duplicate invoice charging");
  assert.doesNotMatch(afterPartialConvo.jobToBeDone, /Thanks, now check CI/);

  // Simulate an unresponsive remote OpenAI embedder (hangs forever) on searchThreads()!
  let remoteEmbedCalls = 0;
  const hangingEmbedder = {
    name: "openai",
    model: "text-embedding-3-small",
    dim: 4,
    async embed() {
      remoteEmbedCalls += 1;
      return new Promise(() => {}); // hangs forever
    },
    async embedMany() {
      remoteEmbedCalls += 1;
      return new Promise(() => {}); // hangs forever
    }
  };
  const outageDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r17-outage-"));
  t.after(() => fs.rmSync(outageDir, { recursive: true, force: true }));
  const outageSup = new FleetSupervisor({ dataDir: outageDir });
  t.after(() => outageSup.stop());
  outageSup._sessionIndex = new FleetSessionIndex({
    dir: path.join(outageDir, "fleet"),
    embedder: hangingEmbedder
  });
  outageSup.recordDiscoveredThread({
    key: "paseo:srv1.lexical_hit",
    kind: "paseo",
    id: "lexical_hit",
    title: "Exact cobalt_outage_match deployment",
    state: "idle",
    lastActivityAt: "2026-12-04T20:20:00.000Z"
  });
  const t0 = Date.now();
  const s1 = await outageSup.searchThreads({ query: "cobalt_outage_match", includeDisk: false, includeRemotePaseoHosts: false });
  const s2 = await outageSup.searchThreads({ query: "cobalt_outage_match", includeDisk: false, includeRemotePaseoHosts: false });
  const elapsedMs = Date.now() - t0;
  assert.equal(s1.results[0]?.key, "paseo:srv1.lexical_hit");
  assert.equal(s2.results[0]?.key, "paseo:srv1.lexical_hit");
  assert.ok(elapsedMs < 1500, `consecutive lexical searches during embedder outage must return fast (took ${elapsedMs}ms)`);
  assert.ok(remoteEmbedCalls <= 1, "background backfill must not stack repeated hanging remote calls per search");

  // 6. Round 18: Migrated Paseo session exposing two distinct native aliases (migration.sourceId
  // and persistence.sessionId) must deduplicate by resolved Paseo key so the older transcript
  // never overwrites the current outcome and consecutive forced scans stay stable & cached.
  const oldSourceId = "aaaaaaaa-1111-2222-3333-444444444444";
  const newPersistId = "bbbbbbbb-1111-2222-3333-444444444444";
  const oldMigratedFile = path.join(codexDir, `rollout-2026-12-03-${oldSourceId}.jsonl`);
  const newMigratedFile = path.join(codexDir, `rollout-2026-12-04-${newPersistId}.jsonl`);
  fs.writeFileSync(oldMigratedFile, [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Fix duplicate charges in billing" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Still investigating duplicate charges." } })
  ].join("\n") + "\n");
  fs.writeFileSync(newMigratedFile, [
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Fix duplicate charges in billing" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Fixed duplicate charges; tests passed." } })
  ].join("\n") + "\n");
  const tOld = new Date(Date.now() - 60_000);
  const tNew = new Date(Date.now() + 12_000);
  fs.utimesSync(oldMigratedFile, tOld, tOld);
  fs.utimesSync(newMigratedFile, tNew, tNew);
  const migratedPaseo = {
    serverId: "srv1",
    id: "paseo_migrated_r18",
    title: "Fix duplicate charges",
    provider: "codex",
    status: "idle"
  };
  const migratedMap = new Map([
    [oldSourceId, migratedPaseo],
    [newPersistId, migratedPaseo]
  ]);
  const r18First = await supervisor.sessionIndex.refreshLocalTranscripts({
    homeDir: home,
    paseoByNativeId: migratedMap,
    force: true
  });
  assert.ok(r18First.updated >= 1);
  const recAfterFirst = await supervisor.sessionIndex.getSession("paseo:srv1.paseo_migrated_r18");
  assert.ok(recAfterFirst);
  assert.match(recAfterFirst.outcome, /Fixed duplicate charges; tests passed/);
  assert.equal(recAfterFirst.transcriptPath, newMigratedFile);
  assert.ok(recAfterFirst.meta?.aliases?.includes(`codex:${newPersistId}`));
  assert.ok(recAfterFirst.meta?.aliases?.includes(`codex:${oldSourceId}`));

  // Consecutive forced scan must NOT overwrite with "Still investigating" or churn!
  const r18Second = await supervisor.sessionIndex.refreshLocalTranscripts({
    homeDir: home,
    paseoByNativeId: migratedMap,
    force: true
  });
  assert.equal(r18Second.updated, 0, "second forced scan with unchanged migrated aliases must skip cached with 0 writes");
  const recAfterSecond = await supervisor.sessionIndex.getSession("paseo:srv1.paseo_migrated_r18");
  assert.match(recAfterSecond.outcome, /Fixed duplicate charges; tests passed/);
  assert.equal(recAfterSecond.transcriptPath, newMigratedFile);

  // 7. Round 19: (a) Codex task_complete.last_agent_message must be extracted as final assistant outcome,
  // and (b) growing a transcript past the 2 MB bounded read limit must preserve meta.initialOwnerPrompt.
  const r19Id = "cccccccc-1111-2222-3333-444444444444";
  const r19File = path.join(codexDir, `rollout-2026-12-04-${r19Id}.jsonl`);
  const preambleLine = JSON.stringify({ type: "response_item", payload: { type: "message", role: "system", content: "P".repeat(145_000) } });
  fs.writeFileSync(r19File, [
    preambleLine,
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Fix duplicate invoice charging" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "I will investigate." } }),
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "Fixed duplicate charges; all billing tests passed." } })
  ].join("\n") + "\n");
  await supervisor.sessionIndex.refreshLocalTranscripts({ homeDir: home, force: true });
  const r19Initial = await supervisor.sessionIndex.getSession(`codex:${r19Id}`);
  assert.ok(r19Initial);
  assert.equal(r19Initial.jobToBeDone, "Fix duplicate invoice charging");
  assert.match(r19Initial.outcome, /Fixed duplicate charges; all billing tests passed/);

  // Append > 2 MB of tool output plus a later user follow-up so the initial owner prompt falls outside both 128 KB head and tail!
  const fillerChunk = JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: "X".repeat(250_000) } });
  fs.appendFileSync(r19File, [
    ...Array.from({ length: 9 }, () => fillerChunk),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Thanks, now check CI" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "CI is green on billing fix." } })
  ].join("\n") + "\n");
  const bumpedR19 = new Date(Date.now() + 20_000);
  fs.utimesSync(r19File, bumpedR19, bumpedR19);
  await supervisor.sessionIndex.refreshLocalTranscripts({ homeDir: home, force: true });
  const r19AfterGrow = await supervisor.sessionIndex.getSession(`codex:${r19Id}`);
  assert.equal(r19AfterGrow.jobToBeDone, "Fix duplicate invoice charging", "bounded read past 2 MB must preserve initialOwnerPrompt");
  assert.equal(r19AfterGrow.meta?.initialOwnerPrompt, "Fix duplicate invoice charging");
  assert.match(r19AfterGrow.outcome, /CI is green on billing fix/);

  // 8. Round 20: Archiving / unarchiving an index-hydrated Paseo session absent from live
  // inventory must persist immediately into sessionIndex so includeArchived: false excludes it.
  const r20Dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-r20-arch-"));
  t.after(() => fs.rmSync(r20Dir, { recursive: true, force: true }));
  const r20Sup = new FleetSupervisor({
    dataDir: r20Dir,
    config: {
      paseo: {
        enabled: true,
        hosts: [{ serverId: "srv1", name: "local", url: "http://127.0.0.1:41999", local: true }]
      }
    },
    deps: {
      paseoFactory: () => ({
        async connect() {},
        async close() {},
        hosts: {
          async list() { return { self: { serverId: "srv1" }, hosts: [] }; }
        },
        agents: {
          ref: () => ({
            async archive() { return { ok: true }; },
            async reload() { return { agent: { archivedAt: null } }; }
          })
        }
      })
    }
  });
  t.after(() => r20Sup.stop());
  await r20Sup.sessionIndex.indexThreads([{
    key: "paseo:srv1.hydrated_arch_r20",
    kind: "paseo",
    id: "hydrated_arch_r20",
    title: "Zirconium archive persistence check",
    state: "idle",
    archived: false,
    lastActivityAt: "2026-12-04T20:40:00.000Z"
  }]);
  // Search hydrates the session into knownThreads with meta.fromSessionIndex: true.
  const beforeArch = await r20Sup.searchThreads({ query: "Zirconium", includeArchived: false, includeDisk: false, includeRemotePaseoHosts: false });
  assert.equal(beforeArch.results[0]?.key, "paseo:srv1.hydrated_arch_r20");
  assert.equal(r20Sup.knownThreads.get("paseo:srv1.hydrated_arch_r20")?.meta?.fromSessionIndex, true);

  const archRes = await r20Sup.archiveThread("paseo:srv1.hydrated_arch_r20", { confirmed: true });
  assert.equal(archRes.ok, true);
  assert.equal((await r20Sup.sessionIndex.getSession("paseo:srv1.hydrated_arch_r20"))?.archived, true);
  const afterArch = await r20Sup.searchThreads({ query: "Zirconium", includeArchived: false, includeDisk: false, includeRemotePaseoHosts: false });
  assert.equal(afterArch.results.some((r) => r.key === "paseo:srv1.hydrated_arch_r20"), false, "archived hydrated session must stay excluded from includeArchived=false search");

  const unarchRes = await r20Sup.unarchiveThread("paseo:srv1.hydrated_arch_r20");
  assert.equal(unarchRes.ok, true);
  assert.equal((await r20Sup.sessionIndex.getSession("paseo:srv1.hydrated_arch_r20"))?.archived, false);
  const afterUnarch = await r20Sup.searchThreads({ query: "Zirconium", includeArchived: false, includeDisk: false, includeRemotePaseoHosts: false });
  assert.equal(afterUnarch.results[0]?.key, "paseo:srv1.hydrated_arch_r20");
});
