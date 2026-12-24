// test/outreach-store.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { OutreachStore } from "../src/outreach-store.js";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "outreach-"));
}

test("append assigns increasing seq and persists across reload", () => {
  const dir = tmpDir();
  const s = new OutreachStore({ dir });
  const a = s.append({ type: "draft", title: "A", needsDecision: false, actions: ["approve"] });
  const b = s.append({ type: "suggestion", title: "B", needsDecision: false, actions: ["accept"] });
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  assert.ok(a.id && a.createdAt);

  const reloaded = new OutreachStore({ dir });
  assert.equal(reloaded.list().length, 2);
  assert.equal(reloaded.nextSeq, 3);
});

test("since(cursor) returns only items with a greater seq", () => {
  const dir = tmpDir();
  const s = new OutreachStore({ dir });
  s.append({ type: "draft", title: "A" });
  const b = s.append({ type: "draft", title: "B" });
  s.append({ type: "draft", title: "C" });
  const got = s.since(b.seq);
  assert.deepEqual(got.map((i) => i.title), ["C"]);
});

test("resolve is idempotent and records the decision", () => {
  const dir = tmpDir();
  const s = new OutreachStore({ dir });
  const a = s.append({ type: "stalled-task", title: "X", needsDecision: true, actions: ["close", "keep"] });
  const first = s.resolve(a.id, { action: "close", by: "user" });
  assert.equal(first.status, "acted");
  assert.equal(first.decision.action, "close");
  const second = s.resolve(a.id, { action: "keep", by: "user" });
  assert.equal(second.status, "acted");
  assert.equal(second.decision.action, "close");
});

test("markSeen flips unseen->seen for the given ids", () => {
  const dir = tmpDir();
  const s = new OutreachStore({ dir });
  const a = s.append({ type: "draft", title: "A" });
  s.markSeen([a.id]);
  assert.equal(s.get(a.id).status, "seen");
});

test("list filters by status", () => {
  const dir = tmpDir();
  const s = new OutreachStore({ dir });
  const a = s.append({ type: "draft", title: "A" });
  s.append({ type: "draft", title: "B" });
  s.resolve(a.id, { action: "approve", by: "user" });
  assert.equal(s.list({ status: "acted" }).length, 1);
  assert.equal(s.list({ status: "unseen" }).length, 1);
});

test("reopen brings back only an item its source resolved, same id with a new seq and an event", () => {
  const dir = tmpDir();
  const events = [];
  const s = new OutreachStore({ dir, runtime: { events: { emit: (name, item) => events.push([name, item.id, item.seq]) } } });
  const auto = s.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "fq_1" }, title: "Merge?" });
  const firstSeq = auto.seq;
  const owner = s.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "fq_2" }, title: "Open?" });
  const open = s.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "fq_3" }, title: "Retry?" });
  s.resolve(auto.id, "resolved", { status: "dismissed" });
  s.resolve(owner.id, { action: "dismiss", by: "user" }, { status: "dismissed" });
  const cursor = s.nextSeq - 1;
  events.length = 0;
  const back = s.reopen(auto.id);
  assert.equal(back.status, "seen");
  // Read past a consumer's cursor (the Mac overlay dropped it when resolved).
  assert.ok(back.seq > cursor);
  assert.deepEqual(s.since(cursor).map((i) => i.id), [auto.id]);
  assert.deepEqual(events, [["outreach", auto.id, back.seq]]);
  assert.equal(s.reopen(owner.id), null);
  assert.equal(s.reopen(open.id), null);
  assert.equal(s.reopen("out_missing"), null);
  assert.equal(events.length, 1);
  const reloaded = new OutreachStore({ dir });
  assert.deepEqual([reloaded.get(auto.id).status, reloaded.get(auto.id).resolvedAt], ["seen", null]);
  assert.ok(reloaded.get(auto.id).seq > firstSeq);
  assert.equal(reloaded.get(owner.id).status, "dismissed");
  assert.ok(reloaded.append({ type: "draft", title: "next" }).seq > back.seq);
});

test("update rewords only an open item in place, with a new seq and an outreach-updated event", () => {
  const dir = tmpDir();
  const events = [];
  const s = new OutreachStore({ dir, runtime: { events: { emit: (name) => events.push(name) } } });
  const a = s.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "fq_1" }, title: "4 stuck", summary: "Four threads", actions: ["retry", "dismiss"] });
  const closed = s.append({ type: "fleet-question", sourceRef: { kind: "fleet", id: "fq_2" }, title: "Merge?" });
  s.markSeen([a.id]);
  s.resolve(closed.id, { action: "merge", by: "user" });
  events.length = 0;

  const firstSeq = a.seq;
  const cursor = s.nextSeq - 1;
  const updated = s.update(a.id, {
    title: " 5 stuck ",
    actions: ["retry", "wait", "dismiss"],
    sourceRef: { kind: "fleet", id: "fq_1", mark: "evidence-b" }
  });
  assert.equal(updated.id, a.id);
  assert.deepEqual([updated.title, updated.summary, updated.actions], ["5 stuck", "Four threads", ["retry", "wait", "dismiss"]]);
  assert.equal(updated.sourceRef.mark, "evidence-b");
  assert.deepEqual([updated.status, updated.createdAt], ["seen", a.createdAt]);
  assert.ok(updated.seq > firstSeq);
  assert.deepEqual(s.since(cursor).map((i) => i.id), [a.id]);
  assert.deepEqual(events, ["outreach-updated"]);
  // Same text again: no new seq and no event, only a refresh time.
  const seq = updated.seq;
  const same = s.update(a.id, {
    title: "5 stuck",
    actions: ["retry", "wait", "dismiss"],
    sourceRef: { kind: "fleet", id: "fq_1", mark: "evidence-b" }
  });
  assert.deepEqual([same.seq, events.length], [seq, 1]);
  assert.ok(Date.parse(same.refreshedAt) >= Date.parse(a.createdAt));

  assert.equal(s.update(closed.id, { title: "Merge now?" }), null);
  assert.equal(s.get(closed.id).title, "Merge?");
  assert.equal(s.update("out_missing", { title: "x" }), null);

  const reloaded = new OutreachStore({ dir });
  assert.equal(reloaded.list().length, 2);
  assert.equal(reloaded.get(a.id).title, "5 stuck");
});

test("recordDelivery persists notification acceptance and bounded retry evidence", () => {
  const dir = tmpDir();
  const s = new OutreachStore({ dir });
  const item = s.append({ type: "fleet-question", title: "Needs you" });
  const at = new Date("2026-12-15T12:00:00.000Z");
  const failed = s.recordDelivery(item.id, { status: "failed", reason: "push-failed", at, retryAfterMs: 900_000 });
  assert.equal(failed.status, "failed");
  assert.equal(failed.attempts, 1);
  assert.equal(failed.reason, "push-failed");
  assert.equal(failed.nextRetryAt, "2026-12-15T12:15:00.000Z");
  const accepted = s.recordDelivery(item.id, { status: "accepted", reason: "accepted", at });
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.attempts, 2);
  assert.equal(accepted.nextRetryAt, null);
  const reloaded = new OutreachStore({ dir });
  assert.equal(reloaded.get(item.id).delivery.status, "accepted");
  assert.equal(reloaded.get(item.id).delivery.attempts, 2);
});

test("prune dismisses stale stalled-tasks, drops old terminal/seen items, preserves open decisions and nextSeq", () => {
  const dir = tmpDir();
  const baseMs = Date.parse("2026-12-24T12:00:00.000Z");
  const day = 24 * 60 * 60 * 1000;
  let nowMs = baseMs;
  const s = new OutreachStore({ dir, now: () => nowMs, maxItems: 5 });
  const release = s.holdWrites();

  const oldStalled = s.append({ type: "stalled-task", title: "Old stalled", needsDecision: true });
  oldStalled.createdAt = new Date(baseMs - 20 * day).toISOString();

  const freshStalled = s.append({ type: "stalled-task", title: "Fresh stalled", needsDecision: true });
  freshStalled.createdAt = new Date(baseMs - 2 * day).toISOString();

  const oldDismissed = s.append({ type: "fleet-question", title: "Old dismissed" });
  oldDismissed.status = "dismissed";
  oldDismissed.decision = "dismissed";
  oldDismissed.resolvedAt = new Date(baseMs - 20 * day).toISOString();

  const recentResolved = s.append({ type: "fleet-question", title: "Recent resolved" });
  recentResolved.status = "dismissed";
  recentResolved.decision = "resolved";
  recentResolved.resolvedAt = new Date(baseMs - 2 * day).toISOString();

  const oldSeenInfo = s.append({ type: "scheduled-run", title: "Old info", needsDecision: false });
  oldSeenInfo.status = "seen";
  oldSeenInfo.createdAt = new Date(baseMs - 35 * day).toISOString();

  const seqBefore = s.nextSeq;
  const res = s.prune(baseMs);
  release();
  assert.equal(res.dismissed, 1);
  assert.ok(res.removed >= 2);
  assert.equal(s.nextSeq, seqBefore);
  assert.equal(s.get(oldStalled.id).status, "dismissed");
  assert.equal(s.get(oldStalled.id).needsDecision, false);
  assert.equal(s.get(oldStalled.id).decision, "expired");
  assert.equal(s.get(freshStalled.id).status, "unseen");
  assert.equal(s.get(oldDismissed.id), null);
  assert.ok(s.get(recentResolved.id), "recent resolved stays reopenable");
  assert.equal(s.get(oldSeenInfo.id), null);

  // Cap protects open unseen/needsDecision items ahead of older seen non-decision items.
  for (let i = 0; i < 6; i += 1) {
    const info = s.append({ type: "digest", title: `Digest ${i}`, needsDecision: false });
    info.status = "seen";
    info.createdAt = new Date(baseMs - day).toISOString();
  }
  s.prune(baseMs);
  assert.equal(s.items.size, 5);
  assert.ok(s.get(freshStalled.id), "open needsDecision item is protected");
  assert.ok(s.nextSeq > seqBefore);
});
