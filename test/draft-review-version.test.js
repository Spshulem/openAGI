import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DraftStore } from "../src/draft-store.js";
import { createHostedInterface } from "../src/hosted-interface.js";

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "draft-review-version-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("saving the displayed draft leaves its history intact; reverting an edit is a new version", t => {
  const dir = temp(t);
  const events = [];
  const s = new DraftStore({ dir, runtime: { events: { emit: name => events.push(name) } } });
  const d = s.add({ kind: "doc", title: "Handoff", body: "Original." });
  s.edit(d.id, { title: " Handoff ", body: "Original.", recipient: null });
  assert.equal(d.editedAt, null);
  assert.equal(d.originalBody, undefined);
  assert.equal(d.bodyRevision, 0);
  assert.deepEqual(events, ["draft-created"]);
  s.edit(d.id, { title: "For tomorrow" });
  assert.ok(d.editedAt);
  assert.equal(d.bodyRevision, 0);
  s.edit(d.id, { body: "Changed." });
  s.edit(d.id, { body: "Original." });
  const loaded = new DraftStore({ dir }).get(d.id);
  assert.equal(loaded.originalBody, "Original.");
  assert.equal(loaded.body, "Original.");
  assert.equal(loaded.bodyRevision, 2);
});

test("a pending legacy draft gets a version without changing its past reviews or original", t => {
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, "snapshot.json"), JSON.stringify({ version: 1, items: [
    { id: "old", status: "pending", body: "Edited before upgrade.", originalBody: "Earlier.", editedAt: "2026-01-01" }
  ] }));
  const s = new DraftStore({ dir });
  assert.equal(s.get("old").bodyRevision, 0);
  s.edit("old", { body: "Edited before upgrade." });
  assert.equal(s.get("old").editedAt, "2026-01-01");
  assert.equal(s.edit("old", { body: "New change." }).bodyRevision, 1);
  assert.equal(s.get("old").originalBody, "Earlier.");
});

test("a second review cannot overwrite, approve or send a version it hasn't seen", async t => {
  const dir = temp(t);
  const drafts = new DraftStore({ dir: path.join(dir, "drafts") });
  let delivered = 0;
  const app = createHostedInterface({ drafts, channels: { deliver: async () => { delivered++; return { delivered: true }; } } },
    { host: "127.0.0.1", port: 0, tickerMs: 0, dataDir: dir, authToken: "fixture-only" });
  const { url } = await app.listen();
  try {
    const d = drafts.add({ title: "Update", body: "First." });
    const request = (suffix, method, body) => fetch(url+"/drafts/"+d.id+suffix, {
      method, headers: { authorization: "Bearer fixture-only", "content-type": "application/json" }, body: JSON.stringify(body)
    });
    const updated = await request("", "PATCH", { expectedBodyRevision: 0, body: "Second." });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).bodyRevision, 1);
    assert.equal((await request("", "PATCH", { expectedBodyRevision: 0, body: "Stale." })).status, 409);
    for (const suffix of ["/approve", "/discard", "/stop-asking", "/send"]) {
      const res = await request(suffix, "POST", { expectedBodyRevision: 0, channel: "telegram", target: "fixture" });
      assert.equal(res.status, 409, suffix);
    }
    assert.equal(delivered, 0);
    assert.equal(d.status, "pending");
    assert.equal(d.body, "Second.");
    assert.equal((await request("/approve", "POST", { expectedBodyRevision: "bad" })).status, 400);
    assert.equal((await request("/approve", "POST", { expectedBodyRevision: 1 })).status, 200);
    assert.equal(d.status, "approved");
  } finally { await app.close(); }
});
