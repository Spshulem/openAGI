// Verified-outcome alerts: one per finished-and-verified Active Work goal per
// phone, only to phones whose app registered outcomes: true, only for goals
// verified after it opted in, never for claimed-but-unverified work, and
// never twice. Same relay, same envelope kind as question alerts.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MobilePush, buildOutcomeAlert, verifiedOutcomes } from "../src/mobile-push.js";
import { MobilePushStore, validatePushRegistration } from "../src/mobile-push-store.js";
import { openPushEnvelope } from "../src/mobile-push-envelope.js";

const T0 = Date.parse("2026-11-29T12:00:00.000Z");
const at = (min) => new Date(T0 + min * 60_000).toISOString();

function harness(t, { outcomes = true, previews = "full" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-push-outcomes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = T0;
  const key = crypto.randomBytes(32).toString("base64url");
  const store = new MobilePushStore({ dir, now: () => new Date(now) });
  store.put("mobile:phone", { pass: "p1.pass", key, env: "sandbox", previews, outcomes, activities: false });
  const work = { items: [] };
  const supervisor = { getState: () => ({ questions: [], snapshot: { threads: [] } }), getActiveWork: async (options = {}) => {
    // Like ActiveWorkManager: verifiedSince (and verifiedAfterId, for ties)
    // filters, and orders oldest first by time then id.
    const since = Date.parse(options.verifiedSince ?? "");
    const afterId = options.verifiedAfterId ?? "";
    let items = structuredClone(work.items);
    if (Number.isFinite(since)) items = items.filter((it) => {
      const ms = Date.parse(it.verifiedAt ?? "");
      return ms > since || (ms === since && (!afterId || it.id > afterId));
    }).sort((a, b) => (Date.parse(a.verifiedAt) - Date.parse(b.verifiedAt)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { items: items.slice(0, options.limit ?? 60) };
  } };
  const sent = [];
  const fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
  const pending = [];
  const timers = { setTimeout: (fn, ms) => { pending.push({ at: now + ms, fn }); return pending.length; }, clearTimeout() {} };
  const push = new MobilePush({ store, supervisor, relayUrl: "https://relay.test/", fetch, now: () => now, timers, log: () => {} });
  return {
    store, work, sent, push, key, pending,
    set now(v) { now = v; },
    alerts: () => sent.filter((s) => s.type === "alert").map((s) => JSON.parse(openPushEnvelope(key, "alert", s.sealed)))
  };
}

const done = (id, min, extra = {}) => ({ id, goal: `Goal ${id}`, state: "done", outcomeVerified: true, verifiedAt: at(min), verifiedBy: "owner", prRef: `fixture/repo#${id.length}`, ...extra });

test("a goal verified after the phone opted in alerts once; older, unverified and repeat ones never do", async (t) => {
  const h = harness(t);
  h.work.items = [
    done("before", -30),
    { id: "claimed", goal: "Said done, not verified", state: "done", outcomeVerified: false, verifiedAt: at(5) },
    { id: "active", goal: "Still going", state: "active", outcomeVerified: false }
  ];
  h.now = T0 + 10 * 60_000;
  await h.push.flush(); await h.push.outcomesTask;
  assert.equal(h.alerts().length, 0, "nothing verified since opting in");

  h.work.items.push(done("shipped", 12));
  h.now = T0 + 15 * 60_000;
  await h.push.flush(); await h.push.outcomesTask;
  const alerts = h.alerts();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].questionId, "outcome:shipped");
  assert.equal(alerts[0].outcome, true);
  assert.equal(alerts[0].title, "Done: Goal shipped");
  assert.match(alerts[0].body, /^Confirmed by you · fixture\/repo#7$/);
  assert.deepEqual(alerts[0].options, [], "no buttons: an outcome needs no decision");
  assert.equal(h.sent[0].collapseId, "outcome:shipped");

  // Later passes (unchanged Active Work) send nothing more.
  await h.push.flush(); await h.push.outcomesTask;
  await h.push.flush(); await h.push.outcomesTask;
  assert.equal(h.alerts().length, 1);
  // Survives a restart.
  const again = new MobilePush({ store: new MobilePushStore({ dir: path.dirname(h.store.file) }), supervisor: h.push.supervisor,
    relayUrl: "https://relay.test/", fetch: async (u, i) => { h.sent.push(JSON.parse(i.body)); return { ok: true, status: 200, json: async () => ({ ok: true }) }; },
    now: () => T0 + 20 * 60_000, timers: { setTimeout: () => 0, clearTimeout() {} }, log: () => {} });
  await again.flush(); await again.outcomesTask;
  assert.equal(h.alerts().length, 1);
});

test("phones that did not opt in, or have alerts off, get no outcome alerts", async (t) => {
  const h = harness(t, { outcomes: false });
  h.work.items = [done("shipped", 5)];
  h.now = T0 + 10 * 60_000;
  await h.push.flush(); await h.push.outcomesTask;
  assert.equal(h.alerts().length, 0);
  assert.equal(validatePushRegistration({ pass: "p1.x", key: crypto.randomBytes(32).toString("base64url"), env: "sandbox", outcomes: "yes" }).ok, false);
});

test("private previews keep the goal off the lock screen", () => {
  const plain = buildOutcomeAlert(done("secret", 1, { goal: "Ship the private thing" }), { previews: "private" });
  assert.equal(plain.title, "Finished and verified");
  assert.doesNotMatch(JSON.stringify(plain), /private thing/);
  assert.equal(plain.questionId, "outcome:secret");
});

test("only verified done items count, newest first", () => {
  const items = verifiedOutcomes([done("a", 1), done("b", 3), { id: "c", state: "done", outcomeVerified: false, verifiedAt: at(4) },
    { id: "d", followThroughState: "done", outcomeVerified: true, verifiedAt: at(2) }, { id: "e", state: "done", outcomeVerified: true }]);
  assert.deepEqual(items.map((i) => i.id), ["a", "d", "b"], "oldest first, the order alerts go out in");
});

test("an outcome verified while the read was cached still alerts when the cache runs out", async (t) => {
  const h = harness(t);
  h.now = T0 + 10 * 60_000;
  await h.push.flush(); await h.push.outcomesTask;
  h.work.items = [done("late", 10.2)];
  h.now = T0 + 10 * 60_000 + 20_000;
  await h.push.flush(); await h.push.outcomesTask;
  assert.equal(h.alerts().length, 0, "served from the cache: not seen yet");
  const wake = h.pending.filter((p) => p.at === T0 + 11 * 60_000);
  assert.equal(wake.length, 1, "a re-read is scheduled for when the cache runs out");
  h.now = T0 + 11 * 60_000;
  wake[0].fn();
  await h.push.outcomesTask;
  assert.deepEqual(h.alerts().map((a) => a.questionId), ["outcome:late"]);
});

test("a slow outcome read never holds up question alerts", async (t) => {
  const h = harness(t);
  h.push.supervisor.getState = () => ({ questions: [{ id: "fq_now", status: "open", title: "Needs you now", body: "", options: ["Yes", "No"], threadKey: "codex:a" }], snapshot: { threads: [] } });
  h.push.supervisor.getActiveWork = () => new Promise(() => {});
  h.now = T0 + 10 * 60_000;
  await h.push.flush();
  assert.deepEqual(h.alerts().map((a) => a.questionId), ["fq_now"], "the question alert went out while outcomes were still loading");
});

test("a burst of outcomes past the per-pass cap and the read window is alerted in full, oldest first", async (t) => {
  const h = harness(t);
  h.work.items = Array.from({ length: 70 }, (_, i) => done(`b${String(i).padStart(2, "0")}`, 1 + i / 100));
  for (let step = 0; step < 40; step += 1) {
    h.now = T0 + (5 + step * 2) * 60_000;
    await h.push.flush(); await h.push.outcomesTask;
  }
  const ids = h.alerts().map((a) => a.questionId);
  assert.equal(ids.length, 70, "every outcome alerted once");
  assert.equal(new Set(ids).size, 70);
  assert.equal(ids[0], "outcome:b00");
});

test("a phone waiting for a new pass never holds back another phone's outcome alerts", async (t) => {
  const h = harness(t);
  h.store.put("mobile:stale", { pass: "p1.stale", key: h.key, env: "sandbox", previews: "full", outcomes: true, activities: false });
  h.store.records.get("mobile:stale").renew = true;
  h.work.items = Array.from({ length: 61 }, (_, i) => done(`g${String(i).padStart(2, "0")}`, 1 + i / 100));
  for (let step = 0; step < 40; step += 1) {
    h.now = T0 + (5 + step * 2) * 60_000;
    await h.push.flush(); await h.push.outcomesTask;
  }
  assert.equal(h.alerts().length, 61, "the healthy phone gets every outcome");
});

test("outcomes verified at the same moment, more than one read window, are all alerted", async (t) => {
  const h = harness(t);
  h.work.items = Array.from({ length: 61 }, (_, i) => done(`t${String(i).padStart(2, "0")}`, 1));
  for (let step = 0; step < 40; step += 1) {
    h.now = T0 + (5 + step * 2) * 60_000;
    await h.push.flush(); await h.push.outcomesTask;
  }
  const ids = h.alerts().map((a) => a.questionId);
  assert.equal(new Set(ids).size, 61, "the 61st tied outcome is reached");
  assert.equal(ids.length, 61, "and none twice");
  const record = h.store.get("mobile:phone");
  assert.equal(record.outcomesThrough, at(1));
  assert.equal(record.outcomesThroughId, "t60");
});

test("a goal verified while an outcome read is in flight is alerted without another event", async (t) => {
  const h = harness(t);
  const real = h.push.supervisor.getActiveWork;
  let release = null;
  // The computer answers from what it has when asked; the answer arrives later.
  h.push.supervisor.getActiveWork = (options) => {
    const answer = real(options);
    return new Promise((resolve) => { release = () => resolve(answer); });
  };
  h.now = T0 + 10 * 60_000;
  await h.push.flush();
  assert.ok(release, "a read is in flight");
  // Verified after that read was answered; its event starts another pass
  // while the read is still on its way.
  h.work.items = [done("during", 10.1)];
  await h.push.flush();
  release();
  while (h.push.outcomesTask) await h.push.outcomesTask;
  assert.equal(h.alerts().length, 0, "the in-flight answer predates it");
  // No further event: the follow-up read the rerun scheduled finds it.
  h.push.supervisor.getActiveWork = real;
  const due = h.pending.splice(0).sort((a, b) => a.at - b.at);
  assert.ok(due.length, "a follow-up read is scheduled");
  for (const timer of due) {
    h.now = Math.max(T0 + 10 * 60_000, timer.at);
    timer.fn();
    while (h.push.outcomesTask) await h.push.outcomesTask;
  }
  assert.deepEqual(h.alerts().map((a) => a.questionId), ["outcome:during"]);
});

test("another phone's older backlog never replays alerts this phone already had", async (t) => {
  const h = harness(t);
  h.work.items = Array.from({ length: 205 }, (_, i) => done(`r${String(i).padStart(3, "0")}`, 1 + i / 1000));
  let step = 0;
  const run = async (passes) => {
    for (let i = 0; i < passes; i += 1, step += 1) {
      h.now = T0 + (5 + step * 2) * 60_000;
      await h.push.flush(); await h.push.outcomesTask;
    }
  };
  await run(60);
  const toPhone = (pass) => h.sent.filter((s) => s.type === "alert" && s.pass === pass).length;
  assert.equal(toPhone("p1.pass"), 205, "the first phone has every outcome");
  // A second phone opted in at the same time, alerts newly enabled: the
  // shared read starts from its (older) position.
  h.store.put("mobile:second", { pass: "p2.pass", key: h.key, env: "sandbox", previews: "full", outcomes: true, activities: false });
  h.store.records.get("mobile:second").outcomesSince = at(0);
  await run(60);
  assert.equal(toPhone("p2.pass"), 205, "the second phone gets them all");
  assert.equal(toPhone("p1.pass"), 205, "the first phone gets none again");
});

test("a failed outcome read is tried again without another event", async (t) => {
  const h = harness(t);
  const real = h.push.supervisor.getActiveWork;
  let reads = 0;
  h.push.supervisor.getActiveWork = async () => { reads += 1; throw new Error("fleet computer unreachable"); };
  h.work.items = [done("after-outage", 9)];
  h.now = T0 + 10 * 60_000;
  await h.push.flush(); await h.push.outcomesTask;
  assert.equal(reads, 1);
  assert.equal(h.alerts().length, 0);
  const retry = h.pending.splice(0);
  assert.ok(retry.length, "a retry is scheduled");
  h.push.supervisor.getActiveWork = real;
  for (const timer of retry.sort((a, b) => a.at - b.at)) {
    h.now = Math.max(T0 + 10 * 60_000, timer.at);
    timer.fn();
    while (h.push.outcomesTask) await h.push.outcomesTask;
  }
  assert.deepEqual(h.alerts().map((a) => a.questionId), ["outcome:after-outage"]);
});

test("a phone that did not opt in schedules no outcome retries", async (t) => {
  const h = harness(t, { outcomes: false });
  h.push.supervisor.getActiveWork = async () => { throw new Error("never read"); };
  h.now = T0 + 10 * 60_000;
  await h.push.flush(); await h.push.outcomesTask;
  assert.equal(h.push.outcomesTimer ?? null, null, "nothing to retry");
});
