import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ObservationStore } from "../src/observation-store.js";

test("unfiltered Computer History merges focus activity with OCR-backed frames", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-observation-history-"));
  const store = new ObservationStore({ dir });
  await store.ready;
  t.after(() => {
    store.db?.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await store.record([
    {
      kind: "activity",
      at: "2026-08-19T20:00:00.000Z",
      app: "com.openai.codex",
      window: "Review the timeline",
      event: "focus",
      sourceMachineId: "node-a"
    },
    {
      kind: "frame-summary",
      frameId: "frame-safe-example",
      at: "2026-08-19T20:01:00.000Z",
      app: "com.openai.codex",
      window: "Review the timeline",
      ocrText: "screen text available to history",
      sourceMachineId: "node-a"
    },
    {
      kind: "frame-summary",
      frameId: "frame-other-node",
      at: "2026-08-19T20:02:00.000Z",
      app: "com.apple.finder",
      window: "Files",
      ocrText: "other machine",
      sourceMachineId: "node-b"
    }
  ]);

  const merged = await store.search({
    kinds: ["activity", "frame"],
    machine: "node-a",
    limit: 10
  });
  assert.deepEqual(merged.map((row) => row.kind), ["frame", "activity"]);
  assert.equal(merged[0].ref, "frame-safe-example");
  assert.equal(merged[0].text, null,
    "unfiltered history must not rescan the full OCR index once per recent frame");
  assert.ok(merged.every((row) => row.sourceMachineId === "node-a"));

  const searched = await store.search({ query: "screen text available", kinds: ["frame"], limit: 10 });
  assert.equal(searched[0].text, "screen text available to history",
    "an explicit search still returns the bounded matching OCR text");

  const framesOnly = await store.search({ kinds: ["frame"], app: "com.apple.finder", limit: 10 });
  assert.equal(framesOnly.length, 1);
  assert.equal(framesOnly[0].ref, "frame-other-node");

  const legacyDefault = await store.search({ limit: 10 });
  assert.deepEqual(legacyDefault.map((row) => row.kind), ["activity"],
    "callers that omit kinds keep the existing activity-only contract");
});


test("bounded history pages exhaust more than 5000 rows without repeated pages or gaps", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-history-pages-"));
  const store = new ObservationStore({ dir }); await store.ready;
  t.after(() => { store.db?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await store.record(Array.from({ length: 5005 }, (_, i) => ({ kind: 'frame-summary', frameId: 'page-' + i,
    at: '2026-01-01T12:00:00.000Z', app: 'fixture', window: 'Synthetic history', ocrText: 'search fixture' })));
  for (const query of [undefined, 'search fixture']) {
    const refs = [];
    for (let offset = 0; offset < 5005; offset += 200) {
      const page = await store.search({ kinds: ['frame'], query, limit: 200, offset });
      refs.push(...page.map(row => row.ref));
    }
    assert.equal(refs.length, 5005);
    assert.equal(new Set(refs).size, 5005);
  }
});

test("query pagination at limit 25 returns all 200 unique frames including the newest frame", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-history-200-"));
  const store = new ObservationStore({ dir }); await store.ready;
  t.after(() => { store.db?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  // Make the newest frames long/low-BM25 so a BM25-capped first page would drop them.
  const filler = "unrelated ".repeat(40);
  const frames = Array.from({ length: 200 }, (_, i) => ({
    kind: "frame-summary",
    frameId: `f-${String(i).padStart(3, "0")}`,
    at: new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 60_000).toISOString(),
    app: "fixture",
    window: "Synthetic pagination",
    ocrText: i >= 180 ? `needle ${filler}` : "needle needle needle"
  }));
  await store.record(frames);

  const refs = [];
  for (let offset = 0; offset < 200; offset += 25) {
    const page = await store.search({ kinds: ["frame"], query: "needle", limit: 25, offset });
    refs.push(...page.map(row => row.ref));
  }
  assert.equal(refs.length, 200);
  assert.equal(new Set(refs).size, 200);
  assert.equal(refs[0], "f-199");
});
