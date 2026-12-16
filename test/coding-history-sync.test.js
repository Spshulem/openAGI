import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runImport, syncCodingHistory } from "../src/coding/importers/index.js";
import { CodingStore } from "../src/coding/store.js";

const hour = 3600_000;
const start = Date.parse("2026-12-15T00:00:00Z");
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paseoHome = path.join(dir, "paseo");
  const agents = path.join(paseoHome, "agents");
  fs.mkdirSync(agents, { recursive: true });
  const agent = (id, when) => fs.writeFileSync(path.join(agents, id + ".json"),
    JSON.stringify({ id, lastStatus: "idle", updatedAt: new Date(when).toISOString() }));
  const reopen = () => new CodingStore({ dir: path.join(dir, "coding") });
  return { agent, reopen, options: { store: reopen(), sources: ["paseo"], roots: { paseoHome } } };
}

test("restart sync catches up missed history without silently taking over or pulling older sessions", async t => {
  const { agent, reopen, options } = fixture(t);
  agent("old", start - hour);
  assert.equal((await syncCodingHistory({ ...options, now: start })).counts.newChats, 0);
  agent("during-downtime", start + hour);
  const store = reopen();
  const sync = now => syncCodingHistory({ ...options, store, now });
  const job = await sync(start + 4 * hour);
  assert.equal(job.counts.newChats, 1);
  assert.equal(store.getChat(job.chatIds[0]).executionState, "linked_live");
  assert.equal((await sync(start + 4 * hour + 60_000)).counts.newChats, 0);
  assert.equal(store.listChats().length, 1);
});

test("a failed or unavailable source keeps its previous checkpoint, even while other sources succeed", async t => {
  const { agent, options } = fixture(t);
  const store = options.store;
  const save = store.saveImportJob.bind(store);
  store.saveImportJob = () => { throw new Error("disk unavailable"); };
  await assert.rejects(syncCodingHistory({ ...options, now: start }), /disk unavailable/);
  store.saveImportJob = save;
  agent("missed", start - 10 * 60_000);
  const codexHome = path.join(options.roots.paseoHome, "codex");
  fs.mkdirSync(path.join(codexHome, "sessions"), { recursive: true });
  const absent = await syncCodingHistory({ ...options, now: start + hour, sources: ["paseo", "codex"],
    roots: { codexHome, paseoHome: path.join(codexHome, "missing") } });
  assert.equal(absent.sourceStatus.paseo.available, false);
  assert.equal(absent.sourceStatus.codex.available, true);
  assert.equal((await syncCodingHistory({ ...options, now: start + 2 * hour })).counts.newChats, 1);
});

test("manual and periodic imports do not race, and a stale cursor has bounded catch-up", async t => {
  const { agent, options } = fixture(t);
  const pending = syncCodingHistory({ ...options, now: start });
  await assert.rejects(runImport(options), { code: "import_busy", status: 409 });
  await pending;
  const manual = runImport(options);
  assert.equal(await syncCodingHistory({ ...options, now: start + hour }), null);
  await manual;
  agent("stale", start + hour);
  agent("recent", start + 8 * 24 * hour);
  const job = await syncCodingHistory({ ...options, now: start + 10 * 24 * hour });
  assert.equal(job.counts.newChats, 1);
  assert.equal(Date.parse(job.selection.since), start + 24 * hour);
});
