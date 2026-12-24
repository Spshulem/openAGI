import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FleetSessionIndex } from "../src/fleet/session-index.js";
import { readChatTranscript, startNativeCodingSession } from "../src/fleet/coordinator.js";
import { CodingStore } from "../src/coding/store.js";

function makeTempDir(t, prefix = "openagi-ctx-pack-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("searchHybrid recovers typos (nyduer -> snyder) and ranks PULL framework above git pull noise", async (t) => {
  const dir = makeTempDir(t);
  const idx = new FleetSessionIndex({ dir });
  await idx.ready;
  t.after(() => idx.close());

  await idx.indexThreads([
    {
      key: "paseo:srv_mac.pull-snyder-1",
      kind: "paseo",
      provider: "claude",
      title: "Rob Snyder PULL framework investor strategy",
      workspace: "content",
      status: "idle",
      lastActivityAt: "2026-12-23T18:00:00Z",
      lastUserText: "Apply Rob Snyder PULL framework to BuildBetter investor outreach",
      lastAgentText: "Reviewed PULL thesis doc and outbound investor notes.",
      meta: { file: "/Users/shooby/.codex/sessions/2026/12/23/rollout-snyder.jsonl" }
    },
    {
      key: "paseo:srv_mac.git-pull-1",
      kind: "paseo",
      provider: "codex",
      title: "Pull staging QA bugs (2)",
      workspace: "buildbetter",
      status: "idle",
      lastActivityAt: "2026-12-23T19:00:00Z",
      lastUserText: "Pull staging QA bugs from MCP and file tickets",
      lastAgentText: "Pulled 5 bugs."
    },
    {
      key: "paseo:srv_mac.git-pull-2",
      kind: "paseo",
      provider: "codex",
      title: "pull latest from main",
      workspace: "TitansRTS",
      status: "idle",
      lastActivityAt: "2026-12-23T20:00:00Z",
      lastUserText: "pull latest from main and run tests",
      lastAgentText: "Up to date."
    }
  ]);

  const res = await idx.searchHybrid("robs nyduer pull framework", { limit: 5, includeArchived: true });
  assert.ok(res.results.length >= 1, "Expected at least one result");
  assert.equal(res.results[0].key, "paseo:srv_mac.pull-snyder-1");
  assert.ok(
    res.results[0].matchSignals.includes("fuzzy_term") || res.results[0].matchSignals.includes("fts"),
    `Expected fuzzy_term or fts signal, got ${JSON.stringify(res.results[0].matchSignals)}`
  );
  assert.equal(res.results[0].transcriptPath, "/Users/shooby/.codex/sessions/2026/12/23/rollout-snyder.jsonl");
});

test("readChatTranscript falls back to sessionIndex when live Paseo read fails", async (t) => {
  const dir = makeTempDir(t);
  const idx = new FleetSessionIndex({ dir });
  await idx.ready;
  t.after(() => idx.close());

  await idx.indexThreads([
    {
      key: "paseo:srv_mac.abc12345",
      kind: "paseo",
      provider: "codex",
      title: "PULL framework status check",
      status: "idle",
      lastActivityAt: "2026-12-23T18:11:10Z",
      lastUserText: "Check the PULL framework folder and investor notes.",
      lastAgentText: "Found 6 docs in /Users/shooby/Downloads/Pull.",
      meta: { file: "/tmp/rollout-pull.jsonl" }
    }
  ]);

  const sup = {
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1" } },
    lastThreads: new Map(),
    knownThreads: new Map(),
    sessionIndex: idx
  };
  const tr = await readChatTranscript(sup, {
    key: "paseo:srv_mac.abc12345",
    limit: 6,
    factory: () => { throw new Error("remote host timed out"); }
  });
  assert.equal(tr.live, false);
  assert.equal(tr.fallbackSource, "session-index");
  assert.equal(tr.transcriptPath, "/tmp/rollout-pull.jsonl");
  assert.ok(tr.messages.length >= 1);
  assert.match(tr.messages[0].text, /PULL framework/i);
});

test("startNativeCodingSession propagates prior chat context, transcript path, and local folder docs even without fork: true", async (t) => {
  const dir = makeTempDir(t);
  const docsDir = path.join(dir, "Pull");
  const workDir = path.join(dir, "content");
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, "PULL Thesis Analysis.md"), "# Thesis\n");
  fs.writeFileSync(path.join(docsDir, "90-day GTM plan.md"), "# GTM\n");
  fs.writeFileSync(path.join(docsDir, "emails-with-investors.txt"), "investor notes\n");

  const idx = new FleetSessionIndex({ dir });
  await idx.ready;
  t.after(() => idx.close());
  await idx.indexThreads([
    {
      key: "paseo:srv_mac.parent99",
      kind: "paseo",
      provider: "codex",
      title: "PULL framework status check (read-only)",
      workspace: "content",
      status: "idle",
      lastActivityAt: "2026-12-23T18:11:10Z",
      lastUserText: "Inspect the Pull thesis and investor outreach docs.",
      lastAgentText: "Summarized key thesis gaps and pending investor follow-ups.",
      meta: { file: "/tmp/prior-pull-transcript.jsonl" }
    }
  ]);

  const codingStore = new CodingStore({ dataDir: path.join(dir, "coding") });
  t.after(() => codingStore.close?.());
  const captured = [];
  const sup = {
    config: { paseo: { enabled: true, url: "ws://127.0.0.1:1" }, paths: { home: dir } },
    dataDir: dir,
    lastThreads: new Map(),
    knownThreads: new Map(),
    sessionIndex: idx,
    runtime: {
      codingStore,
      codingChatQueue: {
        enqueue: async (chatId, req) => {
          captured.push(req);
          return { requestId: "req_test_1", status: "queued" };
        }
      },
      memory: null
    },
    store: {
      preferences: () => ({ defaultAgentLocation: "openagi", defaultProvider: "claude", defaultModel: "claude-opus-5-6" }),
      recordAction: () => {},
      markSessionCreated: () => {}
    },
    emitFleet: () => {}
  };

  // Case 1: fromThreadKey WITHOUT fork: true still carries context, transcript path, and local docs.
  const res1 = await startNativeCodingSession(sup, {
    fromThreadKey: "paseo:srv_mac.parent99",
    cwd: workDir,
    title: "PULL investor outreach",
    prompt: `Build target list using docs in ${docsDir}.`,
    forceNew: true,
    factory: () => { throw new Error("timeout"); }
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.forked, undefined);
  assert.equal(res1.contextPack.inheritedFrom, "paseo:srv_mac.parent99");
  assert.equal(res1.contextPack.transcriptPath, "/tmp/prior-pull-transcript.jsonl");
  assert.equal(res1.contextPack.listedDocs.length, 3);
  const sent1 = String(captured[0]?.prompt ?? captured[0]?.text ?? "");
  assert.match(sent1, /Continued with prior context from session "PULL framework status check/);
  assert.match(sent1, /Prior chat transcript file: \/tmp\/prior-pull-transcript\.jsonl/);
  assert.match(sent1, /PULL Thesis Analysis\.md/);
  assert.match(sent1, /90-day GTM plan\.md/);
  assert.match(sent1, /emails-with-investors\.txt/);
  assert.match(sent1, /read these before doing fresh research/i);

  // Case 2: fresh chat WITHOUT fromThreadKey still auto-attaches related chat & local folder docs.
  const res2 = await startNativeCodingSession(sup, {
    cwd: workDir,
    title: "Rob Snyder PULL target list",
    prompt: `Pull framework investor outreach using ${docsDir}.`,
    forceNew: true
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.contextPack.inheritedFrom, null);
  assert.equal(res2.contextPack.listedDocs.length, 3);
  assert.ok(res2.contextPack.relatedThreads.length >= 1);
  const sent2 = String(captured[1]?.prompt ?? captured[1]?.text ?? "");
  assert.match(sent2, /\[Related Prior Context & Docs\]/);
  assert.match(sent2, /PULL framework status check/);
  assert.match(sent2, /PULL Thesis Analysis\.md/);

  // Case 3: inheritContext: false cleanly opts out.
  const res3 = await startNativeCodingSession(sup, {
    cwd: workDir,
    title: "Clean blank run",
    prompt: `Fresh test with ${docsDir}.`,
    forceNew: true,
    inheritContext: false
  });
  assert.equal(res3.contextPack.listedDocs.length, 0);
  assert.equal(res3.contextPack.relatedThreads.length, 0);
  const sent3 = String(captured[2]?.prompt ?? captured[2]?.text ?? "");
  assert.doesNotMatch(sent3, /Related Prior Context/);
  assert.doesNotMatch(sent3, /PULL Thesis Analysis\.md/);
});
