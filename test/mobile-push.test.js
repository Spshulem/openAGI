// test/mobile-push.test.js
// The daemon side of the iOS push pipe: what goes in the sealed activity and
// alert plaintexts, and when each relay send happens (fake clock, fake relay).
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { InMemoryAgentStore } from "../src/agent-store.js";
import { observeSharedThreads } from "../src/shared-conversations.js";
import { MobilePush, PUSH_TIMING, alertOptions, buildActivity, buildAlert } from "../src/mobile-push.js";
import { MobilePushStore } from "../src/mobile-push-store.js";
import { openPushEnvelope } from "../src/mobile-push-envelope.js";
const FULL = { previews: "full" };

const T0 = Date.parse("2026-10-15T12:00:00.000Z");
const SEC = 1000;
const MIN = 60 * SEC;
const NODE = "mobile:phone-1";

const thread = (key, group, extra = {}) => ({ key, title: `T ${key}`, watch: { group, since: null, waitingOn: null, ...extra } });
const question = (id, extra = {}) => ({ id, status: "open", title: `Q ${id}`, body: "", options: ["yes", "no"], threadKey: "codex:a", ...extra });

function harness(t, { threads = [], questions = [], chatStore = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-push-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = crypto.randomBytes(32).toString("base64url");
  const store = new MobilePushStore({ dir });
  store.put(NODE, { pass: "p1.pass-one", key, env: "sandbox", previews: "full" });
  const state = { snapshot: { threads }, questions };
  const supervisor = { getState: () => structuredClone(state) };

  let now = T0;
  let seq = 0;
  const pending = new Map();
  const timers = {
    setTimeout(fn, ms) { seq += 1; pending.set(seq, { at: now + ms, fn }); return seq; },
    clearTimeout(id) { pending.delete(id); }
  };

  const sent = [];
  const logs = [];
  let reply = () => ({ ok: true, apnsId: "apns-1" });
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push({ url, ...body });
    const r = await reply(body);
    if (r instanceof Error) throw r;
    const status = r.__status ?? 200;
    return { ok: status < 300, status, json: async () => r };
  };
  const events = new EventEmitter();
  const push = new MobilePush({ store, supervisor, events, chatStore, relayUrl: "https://relay.test/", fetch, now: () => now, timers, log: (line) => logs.push(line) });
  push.start();

  return {
    push, store, state, events, sent, logs, key, dir, pending, fetch,
    // A fresh process on the same push.json, sharing the relay.
    restart(at) {
      now = at;
      push.stop();
      const store2 = new MobilePushStore({ dir });
      const push2 = new MobilePush({ store: store2, supervisor, events, relayUrl: "https://relay.test/", fetch, now: () => now, timers, log: (line) => logs.push(line) });
      push2.start();
      return { push: push2, store: store2 };
    },
    setReply(fn) { reply = fn; },
    get now() { return now; },
    // Move the clock, firing due timers in order and letting each pass finish.
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...pending.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        pending.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await push.flushing;
      }
      now = end;
    },
    open(entry) {
      return JSON.parse(openPushEnvelope(key, entry.type === "alert" ? "alert" : "activity", entry.sealed));
    },
    types() { return sent.map((s) => s.type); }
  };
}

test("activity rows: active groups only, you → working → waiting, newest first, at most 3, capped", () => {
  const state = {
    snapshot: {
      threads: [
        thread("codex:w1", "waiting", { since: "2026-10-15T11:00:00.000Z" }),
        thread("codex:q", "quiet"),
        thread("codex:k1", "working", { since: "2026-10-15T11:10:00.000Z" }),
        thread("codex:k2", "working", { since: "2026-10-15T11:50:00.000Z" }),
        thread("codex:y", "you", { since: "2026-10-15T11:58:00.000Z", waitingOn: "your answer" }),
        thread("codex:k3", "working"),
        { key: "codex:nowatch", title: "x" },
        { key: "codex:long", title: "L".repeat(80), watch: { group: "waiting", since: "nope", waitingOn: "W".repeat(50) } }
      ]
    }
  };
  const activity = buildActivity(state, new Date(T0));
  assert.deepEqual(Object.keys(activity), ["at", "counts", "rows", "headline", "topThreadKey", "observedAt", "partial"]);
  assert.equal(activity.at, "2026-10-15T12:00:00.000Z");
  assert.deepEqual(activity.counts, { you: 1, working: 3, waiting: 2, blocked: 0, ci: 0 });
  assert.deepEqual(activity.rows.map((r) => r.key), ["codex:y", "codex:k2", "codex:k1"]);
  assert.deepEqual(activity.rows[0], { key: "codex:y", title: "T codex:y", group: "you", waitingOn: "your answer", since: "2026-10-15T11:58:00.000Z", step: "your answer" });

  const all = buildActivity({ snapshot: { threads: [state.snapshot.threads[7], thread("codex:w2", "waiting")] } }, new Date(T0));
  const long = all.rows.find((r) => r.key === "codex:long");
  assert.equal(long.title.length, 60);
  assert.ok(long.title.endsWith("…"));
  assert.equal(long.waitingOn.length, 40);
  assert.equal(long.since, null);
  assert.equal(all.rows.find((r) => r.key === "codex:w2").waitingOn, null);

  assert.deepEqual(buildActivity(null, new Date(T0)).counts, { you: 0, working: 0, waiting: 0, blocked: 0, ci: 0 });
  assert.deepEqual(buildActivity({ snapshot: null }, new Date(T0)).rows, []);
});

test("activity counts: sessions waiting on CI are counted within waiting, never as extra activity", () => {
  const ci = { key: "codex:ci", title: "Rate limits", state: "waiting-ci", watch: { group: "waiting" } };
  const pending = { key: "codex:pr", title: "Webhooks", state: "idle", pr: { ci: { state: "PENDING" } }, watch: { group: "waiting" } };
  const other = { key: "codex:wait", title: "Docs", state: "idle", watch: { group: "waiting" } };
  const notWaiting = { key: "codex:run", title: "Search", state: "waiting-ci", watch: { group: "working" } };
  const activity = buildActivity({ snapshot: { threads: [ci, pending, other, notWaiting] } }, new Date(T0));
  assert.deepEqual(activity.counts, { you: 0, working: 1, waiting: 3, blocked: 0, ci: 2 });
});

test("alert plaintext: the Android option filter, caps, and a fallback title", () => {
  assert.deepEqual(alertOptions(["Approve", "dismiss", "Open Thread", " DISMISS ", "Skip", "Later", "More"]), ["Approve", "Skip", "Later"]);
  assert.deepEqual(alertOptions(null), []);
  const alert = buildAlert({ id: "fq1", title: "  ", body: "B".repeat(300), options: ["Approve"], threadKey: "codex:abc" }, FULL);
  assert.deepEqual(Object.keys(alert), ["questionId", "title", "body", "options", "threadKey", "canReply"]);
  assert.equal(alert.title, "Needs you");
  assert.equal(alert.body.length, 220);
  assert.equal(buildAlert({ id: "fq2", title: "T".repeat(150) }, FULL).title.length, 100);
  assert.equal(buildAlert({ id: "fq3", title: "x" }, FULL).threadKey, null);
});

test("a fleet event starts the activity once, 2 s later, with a 30 min stale date", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  h.state.snapshot.at = new Date(T0).toISOString();
  h.events.emit("fleet", {});
  h.events.emit("outreach", {});
  h.events.emit("outreach-resolved", {});
  assert.equal(h.sent.length, 0);
  await h.advance(PUSH_TIMING.debounceMs - 1);
  assert.equal(h.sent.length, 0);
  await h.advance(1);
  assert.deepEqual(h.types(), ["activity-start"]);
  const start = h.sent[0];
  assert.equal(start.url, "https://relay.test/v1/send");
  assert.equal(start.pass, "p1.pass-one");
  assert.equal(start.staleAt, Math.floor((T0 + 30 * MIN) / 1000));
  assert.equal(start.priority, undefined);
  assert.deepEqual(h.open(start).counts, { you: 0, working: 1, waiting: 0, blocked: 0, ci: 0 });
  // No change, no send.
  h.events.emit("fleet", {});
  await h.advance(5 * SEC);
  assert.equal(h.sent.length, 1);
});

test("nothing active: no activity is started", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "quiet")] });
  await h.push.flush();
  assert.equal(h.sent.length, 0);
});

test("updates are throttled to one per 20 s; the trailing send carries the latest content", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  await h.push.flush();
  assert.deepEqual(h.types(), ["activity-start"]);

  h.state.snapshot.threads.push(thread("codex:b", "working"));
  h.events.emit("fleet", {});
  await h.advance(5 * SEC);
  assert.equal(h.sent.length, 1, "inside the 20 s window");
  h.state.snapshot.threads.push(thread("codex:c", "waiting"));
  h.events.emit("fleet", {});
  await h.advance(10 * SEC);
  assert.equal(h.sent.length, 1);
  await h.advance(5 * SEC);
  assert.deepEqual(h.types(), ["activity-start", "activity-update"]);
  const update = h.sent[1];
  assert.equal(h.now - T0, 20 * SEC);
  assert.deepEqual(h.open(update).counts, { you: 0, working: 2, waiting: 1, blocked: 0, ci: 0 });
  assert.equal(update.priority, undefined, "you did not rise");
  assert.equal(update.staleAt, Math.floor((T0 + 20 * SEC) / 1000), "unknown source age is immediately stale");
});

test("an update is priority 10 only when the you count rose", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  await h.push.flush();
  h.state.snapshot.threads[0].watch.group = "you";
  await h.advance(30 * SEC);
  await h.push.flush();
  assert.equal(h.sent[1].type, "activity-update");
  assert.equal(h.sent[1].priority, 10);
  h.state.snapshot.threads[0].watch.group = "working";
  await h.advance(30 * SEC);
  await h.push.flush();
  assert.equal(h.sent[2].type, "activity-update");
  assert.equal(h.sent[2].priority, undefined);
});

test("two idle minutes end the activity with a 15 min dismissal; activity again starts a new one", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  await h.push.flush();
  h.state.snapshot.threads = [];
  await h.advance(30 * SEC);
  await h.push.flush();
  assert.deepEqual(h.types(), ["activity-start", "activity-update"], "the zero counts are shown first");
  const idleAt = h.now;
  await h.advance(2 * MIN - 1);
  assert.equal(h.sent.length, 2);
  await h.advance(1);
  assert.deepEqual(h.types(), ["activity-start", "activity-update", "activity-end"]);
  const end = h.sent[2];
  assert.equal(end.dismissAt, Math.floor((idleAt + 2 * MIN + 15 * MIN) / 1000));
  assert.deepEqual(h.open(end).counts, { you: 0, working: 0, waiting: 0, blocked: 0, ci: 0 });

  h.state.snapshot.threads = [thread("codex:b", "you")];
  await h.push.flush();
  assert.equal(h.sent[3].type, "activity-start");
});

test("activity coming back inside the idle window cancels the end", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  await h.push.flush();
  h.state.snapshot.threads = [];
  await h.advance(30 * SEC);
  await h.push.flush();
  h.state.snapshot.threads = [thread("codex:a", "working")];
  await h.advance(30 * SEC);
  await h.push.flush();
  await h.advance(5 * MIN);
  assert.deepEqual(h.types(), ["activity-start", "activity-update", "activity-update"]);
});

test("after 7.5 h live the activity is ended and started again", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  await h.push.flush();
  await h.advance(7.5 * 60 * MIN - 1);
  assert.equal(h.sent.length, 1);
  await h.advance(1);
  assert.deepEqual(h.types(), ["activity-start", "activity-end", "activity-start"]);
  assert.equal(h.sent[1].dismissAt, Math.floor(h.now / 1000));
});

test("each open question alerts once, collapse id = question id, at most 5 per pass", async (t) => {
  const qs = Array.from({ length: 7 }, (_, i) => question(`fq${i}`));
  qs.push(question("fq0"));
  const h = harness(t, { questions: qs });
  await h.push.flush();
  const alerts = h.sent.filter((s) => s.type === "alert");
  assert.deepEqual(alerts.map((a) => a.collapseId), ["fq0", "fq1", "fq2", "fq3", "fq4"]);
  assert.deepEqual(h.open(alerts[0]), { questionId: "fq0", title: "Q fq0", body: "", options: ["yes", "no"], threadKey: "codex:a", canReply: false });
  await h.push.flush();
  assert.deepEqual(h.sent.filter((s) => s.type === "alert").map((a) => a.collapseId).slice(5), ["fq5", "fq6"]);
  await h.push.flush();
  assert.equal(h.sent.filter((s) => s.type === "alert").length, 7);
});

test("notified ids survive a restart and are pruned to open questions", async (t) => {
  const h = harness(t, { questions: [question("fq_a"), question("fq_b")] });
  await h.push.flush();
  assert.equal(h.sent.length, 2);
  assert.deepEqual(new MobilePushStore({ dir: h.dir }).get(NODE).notified, ["fq_a", "fq_b"]);

  // A new process on the same file does not re-alert.
  const sent = [];
  const again = new MobilePush({
    store: new MobilePushStore({ dir: h.dir }),
    supervisor: { getState: () => structuredClone(h.state) },
    fetch: async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true }) }; },
    now: () => T0,
    timers: { setTimeout: () => 0, clearTimeout() {} },
    log() {}
  });
  await again.flush();
  assert.equal(sent.length, 0);

  h.state.questions = [question("fq_b")];
  await h.push.flush();
  assert.deepEqual(h.store.get(NODE).notified, ["fq_b"]);
  // Reopened: a fresh alert.
  h.state.questions = [question("fq_a"), question("fq_b")];
  await h.push.flush();
  assert.deepEqual(h.sent.map((s) => s.collapseId), ["fq_a", "fq_b", "fq_a"]);
});

test("gone deletes the registration; nothing more is sent to it", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")], questions: [question("fq1")] });
  h.setReply(() => ({ ok: false, gone: true, __status: 410 }));
  await h.push.flush();
  assert.deepEqual(h.types(), ["alert"]);
  assert.equal(h.store.get(NODE), null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, "push.json"), "utf8")).registrations.length, 0);
  await h.push.flush();
  assert.equal(h.sent.length, 1);
});

test("a network error keeps the registration, logs once, and retries on the next change", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")], questions: [question("fq1")] });
  h.setReply(() => new Error("connect ECONNREFUSED"));
  await h.push.flush();
  await h.push.flush();
  assert.ok(h.store.get(NODE));
  assert.deepEqual(h.store.get(NODE).notified, []);
  assert.equal(h.logs.filter((l) => l.includes("ECONNREFUSED")).length, 1);
  assert.ok(h.logs.every((l) => !l.includes("p1.pass-one") && !l.includes(h.key)));

  h.setReply(() => ({ ok: true, apnsId: "x" }));
  await h.push.flush();
  assert.deepEqual(h.types().slice(-2), ["alert", "activity-start"]);
  assert.deepEqual(h.store.get(NODE).notified, ["fq1"]);
});

test("a relay error reply keeps the registration and is retried", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  h.setReply(() => ({ ok: false, error: "rate_limited", __status: 429 }));
  await h.push.flush();
  assert.ok(h.store.get(NODE));
  assert.ok(h.logs.some((l) => l.includes("rate_limited")));
  h.setReply(() => ({ ok: true }));
  await h.push.flush();
  assert.deepEqual(h.types(), ["activity-start", "activity-start"]);
});

test("a supervisor that throws never escapes into the caller", async (t) => {
  const h = harness(t);
  h.push.supervisor = { getState() { throw new Error("boom"); } };
  await h.push.flush();
  h.events.emit("fleet", {});
  await h.advance(5 * SEC);
  assert.equal(h.sent.length, 0);
  assert.equal(h.logs.filter((l) => l.includes("boom")).length, 1);
});

test("a re-registration is a fresh activity", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  await h.push.flush();
  h.store.put(NODE, { pass: "p1.pass-two", key: h.key, env: "sandbox" });
  h.push.registrationChanged(NODE);
  await h.advance(PUSH_TIMING.debounceMs);
  assert.deepEqual(h.types(), ["activity-start", "activity-start"]);
  assert.equal(h.sent[1].pass, "p1.pass-two");
});

test("stop drops the listeners and timers", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  await h.push.flush();
  assert.equal(h.pending.size, 1, "the restart wake");
  h.push.stop();
  assert.equal(h.pending.size, 0);
  h.events.emit("fleet", {});
  assert.equal(h.pending.size, 0);
  assert.equal(h.events.listenerCount("fleet"), 0);
});

test("a daemon restart updates the activity it started instead of starting a second one", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  await h.push.flush();
  assert.deepEqual(h.store.get(NODE).activity, { startedAt: new Date(T0).toISOString() });

  const after = h.restart(T0 + 10 * MIN);
  await after.push.flush();
  assert.deepEqual(h.types(), ["activity-start", "activity-update"]);
  assert.equal(h.sent[1].priority, undefined);
  assert.deepEqual(h.open(h.sent[1]).counts, { you: 0, working: 1, waiting: 0, blocked: 0, ci: 0 });
  await after.push.flush();
  assert.equal(h.sent.length, 2, "unchanged content is not resent");
});

test("the 7.5 h restart counts from the persisted start, across a daemon restart", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  await h.push.flush();
  const after = h.restart(T0 + 7.5 * 60 * MIN);
  await after.push.flush();
  assert.deepEqual(h.types(), ["activity-start", "activity-end", "activity-start"]);
  assert.deepEqual(after.store.get(NODE).activity, { startedAt: new Date(T0 + 7.5 * 60 * MIN).toISOString() });
});

test("an idle end clears the persisted activity, so a restart starts afresh", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  await h.push.flush();
  h.state.snapshot.threads = [];
  await h.advance(30 * SEC);
  await h.push.flush();
  await h.advance(2 * MIN);
  assert.equal(h.sent.at(-1).type, "activity-end");
  assert.equal(h.store.get(NODE).activity, null);
  h.state.snapshot.threads = [thread("codex:a", "working")];
  const after = h.restart(T0 + 10 * MIN);
  await after.push.flush();
  assert.equal(h.sent.at(-1).type, "activity-start");
});

test("re-POSTing the same pass keeps the activity and notified ids; a new pass resets the activity only", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")], questions: [question("fq1")] });
  await h.push.flush();
  assert.deepEqual(h.types(), ["alert", "activity-start"]);

  h.store.put(NODE, { pass: "p1.pass-one", key: h.key, env: "sandbox" });
  h.push.registrationChanged(NODE);
  await h.advance(PUSH_TIMING.debounceMs);
  assert.deepEqual(h.types(), ["alert", "activity-start"], "no second start, no second alert");
  assert.deepEqual(h.store.get(NODE).activity, { startedAt: new Date(T0).toISOString() });
  assert.deepEqual(h.store.get(NODE).notified, ["fq1"]);

  h.store.put(NODE, { pass: "p1.pass-two", key: h.key, env: "sandbox" });
  assert.equal(h.store.get(NODE).activity, null);
  assert.deepEqual(h.store.get(NODE).notified, ["fq1"]);
  h.push.registrationChanged(NODE);
  await h.advance(PUSH_TIMING.debounceMs);
  assert.deepEqual(h.types(), ["alert", "activity-start", "activity-start"]);
  assert.equal(h.sent[2].pass, "p1.pass-two");
});

test("a quick Live off/on starts a fresh activity with the same relay pass", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  await h.push.flush();
  const registration = h.store.get(NODE);
  assert.ok(registration.activity);
  h.store.put(NODE, { ...registration, activities: false });
  h.push.registrationChanged(NODE);
  assert.equal(h.store.status(NODE).activityRunning, false);
  h.store.put(NODE, { ...registration, activities: true });
  h.push.registrationChanged(NODE);
  await h.advance(2 * SEC);
  assert.deepEqual(h.types(), ["activity-start", "activity-start"]);
});

test("activities: false gets alerts and never an activity send", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "you")], questions: [question("fq1")] });
  h.store.put(NODE, { pass: "p1.pass-one", key: h.key, env: "sandbox", activities: false });
  await h.push.flush();
  await h.advance(8 * 60 * MIN);
  await h.push.flush();
  assert.deepEqual(h.types(), ["alert"]);
  assert.equal(h.store.get(NODE).activity, null);
});

test("a relay no_live_activity makes that pass alerts-only until a new pass", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  h.setReply((body) => (body.type.startsWith("activity-") ? { ok: false, error: "no_live_activity", __status: 400 } : { ok: true }));
  await h.push.flush();
  assert.equal(h.store.get(NODE).noLiveActivity, true);
  h.state.questions = [question("fq1")];
  h.state.snapshot.threads.push(thread("codex:b", "you"));
  await h.push.flush();
  assert.deepEqual(h.types(), ["activity-start", "alert"]);

  // The phone's routine re-POST of the same pass does not undo it.
  h.store.put(NODE, { pass: "p1.pass-one", key: h.key, env: "sandbox" });
  await h.push.flush();
  assert.deepEqual(h.types(), ["activity-start", "alert"]);
  assert.equal(new MobilePushStore({ dir: h.dir }).get(NODE).noLiveActivity, true);

  h.setReply(() => ({ ok: true }));
  h.store.put(NODE, { pass: "p1.pass-two", key: h.key, env: "sandbox" });
  await h.push.flush();
  assert.deepEqual(h.types(), ["activity-start", "alert", "activity-start"]);
});

test("a gone Live Activity channel makes the pass alerts-only; only an alert's gone deletes", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  h.setReply((body) => (body.type.startsWith("activity-") ? { ok: false, gone: true, __status: 410 } : { ok: true }));
  await h.push.flush();
  const record = h.store.get(NODE);
  assert.ok(record, "the registration is kept");
  assert.equal(record.noLiveActivity, true);
  assert.equal(record.activity, null);
  h.state.questions = [question("fq1")];
  h.state.snapshot.threads.push(thread("codex:b", "you"));
  await h.push.flush();
  assert.deepEqual(h.types(), ["activity-start", "alert"]);
});

test("a start answered after the phone re-registered does not attach to the new pass", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  h.setReply((body) => {
    if (body.type === "activity-start" && body.pass === "p1.pass-one") h.store.put(NODE, { pass: "p1.pass-two", key: h.key, env: "sandbox" });
    return { ok: true };
  });
  await h.push.flush();
  assert.equal(h.store.get(NODE).pass, "p1.pass-two");
  assert.equal(h.store.get(NODE).activity, null);
  await h.push.flush();
  assert.deepEqual(h.sent.map((s) => `${s.type} ${s.pass}`), ["activity-start p1.pass-one", "activity-start p1.pass-two"]);
  assert.deepEqual(h.store.get(NODE).activity, { startedAt: new Date(T0).toISOString() });
});

test("a refused pass (bad, expired, revoked) is marked renew and nothing more is sent with it", async (t) => {
  for (const error of ["bad_pass", "pass_expired", "pass_revoked"]) {
    const h = harness(t, { threads: [thread("codex:a", "working")], questions: [question("fq1"), question("fq2")] });
    h.setReply(() => ({ ok: false, error, __status: 400 }));
    await h.push.flush();
    assert.deepEqual(h.types(), ["alert"], error);
    assert.equal(new MobilePushStore({ dir: h.dir }).get(NODE).renew, true);
    await h.push.flush();
    assert.equal(h.sent.length, 1, "no further sends with that pass");

    h.setReply(() => ({ ok: true }));
    h.store.put(NODE, { pass: "p1.pass-one", key: h.key, env: "sandbox" });
    assert.equal(h.store.get(NODE).renew, true, "the same pass stays marked");
    await h.push.flush();
    assert.equal(h.sent.length, 1);
    h.store.put(NODE, { pass: "p1.pass-two", key: h.key, env: "sandbox" });
    assert.equal(h.store.get(NODE).renew, false);
    await h.push.flush();
    assert.deepEqual(h.types(), ["alert", "alert", "alert", "activity-start"]);
  }
});

test("alerts: false sends no alerts and marks nothing notified; turning it on alerts", async (t) => {
  const h = harness(t, { questions: [question("fq1")] });
  h.store.put(NODE, { pass: "p1.pass-one", key: h.key, env: "sandbox", alerts: false });
  await h.push.flush();
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.store.get(NODE).notified, []);
  h.store.put(NODE, { pass: "p1.pass-one", key: h.key, env: "sandbox", alerts: true });
  await h.push.flush();
  assert.deepEqual(h.sent.map((s) => s.collapseId), ["fq1"]);
});

test("closed questions are pruned while alerts are disabled so reopening alerts again", async (t) => {
  const h = harness(t, { questions: [question("fq1")] });
  t.after(() => h.push.stop());
  await h.push.flush();
  h.store.put(NODE, { pass: "p1.pass-one", key: h.key, env: "sandbox", alerts: false });
  h.state.questions = [];
  await h.push.flush();
  assert.deepEqual(h.store.get(NODE).notified, []);
  h.state.questions = [question("fq1")];
  await h.push.flush();
  assert.equal(h.sent.length, 1, "disabled alerts neither send nor mark a reopened question");
  h.store.put(NODE, { pass: "p1.pass-one", key: h.key, env: "sandbox", alerts: true });
  await h.push.flush();
  assert.deepEqual(h.sent.map((s) => s.collapseId), ["fq1", "fq1"]);
});

test("an in-flight alert never restores another question's pruned notification", async (t) => {
  const h = harness(t, { questions: [question("closed")] });
  await h.push.flush();
  h.state.questions.push(question("in-flight"));
  let release;
  let started;
  const sending = new Promise((resolve) => { started = resolve; });
  h.setReply(async () => {
    started();
    await new Promise((resolve) => { release = resolve; });
    return { ok: true };
  });
  const pass = h.push.flush();
  await sending;
  h.state.questions = [question("in-flight")];
  h.push.changed();
  assert.deepEqual(h.store.get(NODE).notified, []);
  release();
  await pass;
  assert.deepEqual(h.store.get(NODE).notified, ["in-flight"]);
  h.state.questions.push(question("closed"));
  h.setReply(() => ({ ok: true }));
  await h.push.flush();
  assert.equal(h.sent.filter((send) => send.collapseId === "closed").length, 2);
});

test("remote placeholder state cannot prune persisted notifications", async (t) => {
  const h = harness(t, { questions: [question("still-open")] });
  await h.push.flush();
  h.state.questionsAuthoritative = false;
  h.state.questions = [];
  h.push.changed();
  await h.push.flush();
  assert.deepEqual(h.store.get(NODE).notified, ["still-open"]);
  h.state.questions = [question("still-open")];
  h.state.questionsAuthoritative = true;
  await h.push.flush();
  assert.equal(h.sent.filter((send) => send.collapseId === "still-open").length, 1);
});

test("a close and reopen inside the debounce window alerts again", async (t) => {
  const h = harness(t, { questions: [question("fq1")] });
  t.after(() => h.push.stop());
  await h.push.flush();
  h.state.questions = [];
  h.events.emit("fleet");
  h.state.questions = [question("fq1")];
  h.events.emit("fleet");
  assert.equal(h.sent.length, 1, "delivery remains debounced");
  await h.advance(PUSH_TIMING.debounceMs);
  assert.deepEqual(h.sent.map((s) => s.collapseId), ["fq1", "fq1"]);
});

// The owner's Later hides a question until its snooze ends, then it simply
// comes back: off the list it is pruned from notified, and on its return it
// must not alert again (nor alert for the first time: the owner saw it).
test("a question the owner snoozed with Later never alerts when it comes back", async (t) => {
  const h = harness(t, { questions: [question("fq1"), question("fq2")] });
  await h.push.flush();
  assert.deepEqual(h.sent.map((s) => s.collapseId), ["fq1", "fq2"]);
  const snooze = { snoozedAt: new Date(T0).toISOString(), snoozedUntil: new Date(T0 + 4 * 60 * MIN).toISOString() };
  // Snoozed: off the state's questions.
  h.state.questions = [question("fq2")];
  await h.push.flush();
  // Back, carrying its snooze; fq3 was snoozed before any alert went out.
  h.state.questions = [question("fq1", snooze), question("fq2"), question("fq3", snooze)];
  await h.push.flush();
  assert.deepEqual(h.sent.map((s) => s.collapseId), ["fq1", "fq2"]);
  // A question never snoozed still alerts.
  h.state.questions.push(question("fq4"));
  await h.push.flush();
  assert.deepEqual(h.sent.map((s) => s.collapseId), ["fq1", "fq2", "fq4"]);
});

test("failed activity starts and updates retry on a quiet fleet", async (t) => {
  for (const failure of [new Error("network down"), { __status: 429, ok: false }, { __status: 503, ok: false }]) {
    await t.test(failure instanceof Error ? "network" : String(failure.__status), async (t) => {
      const h = harness(t, { threads: [thread("codex:a", "working")] });
      t.after(() => h.push.stop());
      h.setReply(() => failure);
      await h.push.flush();
      assert.equal(h.store.get(NODE).activity, null);
      await h.advance(30 * SEC - 1);
      assert.deepEqual(h.types(), ["activity-start"]);
      h.setReply(() => ({ ok: true }));
      await h.advance(1);
      assert.deepEqual(h.types(), ["activity-start", "activity-start"]);
      assert.ok(h.store.get(NODE).activity);
      await h.advance(30 * SEC);
      h.state.snapshot.threads[0].title = "Changed while the relay is down";
      h.setReply(() => failure);
      await h.push.flush();
      assert.equal(h.types().at(-1), "activity-update");
      const before = h.sent.length;
      await h.advance(30 * SEC - 1);
      assert.equal(h.sent.length, before);
      h.setReply(() => ({ ok: true }));
      await h.advance(1);
      assert.equal(h.sent.length, before + 1);
      assert.equal(h.open(h.sent.at(-1)).rows[0].title, "Changed while the relay is down");
      await h.push.flush();
      assert.equal(h.sent.length, before + 1, "successful retry commits the content hash");
    });
  }
});

test("a gone for an old pass does not delete the phone's new registration", async (t) => {
  const h = harness(t, { questions: [question("fq1")] });
  h.setReply((body) => {
    if (body.pass === "p1.pass-one") {
      h.store.put(NODE, { pass: "p1.pass-two", key: h.key, env: "sandbox" });
      return { ok: false, gone: true, __status: 410 };
    }
    return { ok: true };
  });
  await h.push.flush();
  assert.equal(h.store.get(NODE)?.pass, "p1.pass-two");
  await h.push.flush();
  assert.deepEqual(h.sent.map((s) => `${s.type} ${s.pass}`), ["alert p1.pass-one", "alert p1.pass-two"]);
});

test("questions over the per-pass cap go out on a follow-up pass 30 s later", async (t) => {
  const h = harness(t, { questions: Array.from({ length: 7 }, (_, i) => question(`fq${i}`)) });
  await h.push.flush();
  assert.equal(h.sent.length, 5);
  await h.advance(30 * SEC - 1);
  assert.equal(h.sent.length, 5);
  await h.advance(1);
  assert.deepEqual(h.sent.map((s) => s.collapseId).slice(5), ["fq5", "fq6"]);
  assert.equal(h.pending.size, 0, "no backlog, no follow-up");
  h.push.stop();
});

test("stop clears a pending backlog follow-up", async (t) => {
  const h = harness(t, { questions: Array.from({ length: 6 }, (_, i) => question(`fq${i}`)) });
  await h.push.flush();
  assert.equal(h.pending.size, 1);
  h.push.stop();
  assert.equal(h.pending.size, 0);
});

test("over 200 open questions never re-alert an old one", async (t) => {
  const qs = Array.from({ length: 210 }, (_, i) => question(`fq${i}`));
  const h = harness(t, { questions: qs });
  for (let i = 0; i < 45; i++) await h.push.flush();
  const ids = h.sent.filter((s) => s.type === "alert").map((a) => a.collapseId);
  assert.equal(ids.length, 210);
  assert.equal(new Set(ids).size, 210);
  assert.equal(h.store.get(NODE).notified.length, 210);
});

test("rate-limited alerts retry without another fleet event", async (t) => {
  const h = harness(t, { questions: [question("fq_a"), question("fq_b")] });
  t.after(() => h.push.stop());
  let limited = true;
  h.setReply((body) => body.type === "alert" && body.collapseId === "fq_b" && limited
    ? { __status: 429, ok: false, error: "rate_limited" } : { ok: true });
  await h.push.flush();
  assert.deepEqual(h.store.get(NODE).notified, ["fq_a"]);
  limited = false;
  await h.advance(30 * SEC);
  assert.deepEqual(h.store.get(NODE).notified, ["fq_a", "fq_b"]);
});

test("a failed idle end retries without another fleet event", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  t.after(() => h.push.stop());
  await h.push.flush();
  h.state.snapshot.threads = [];
  await h.advance(30 * SEC);
  await h.push.flush();
  let down = true;
  h.setReply((body) => body.type === "activity-end" && down
    ? { __status: 502, ok: false, error: "apns_unreachable" } : { ok: true });
  await h.advance(2 * MIN);
  const ends = () => h.types().filter((type) => type === "activity-end").length;
  assert.equal(ends(), 1);
  down = false;
  await h.advance(30 * SEC);
  assert.equal(ends(), 2);
  assert.equal(h.store.get(NODE).activity, null);
});

test("forgetting a phone invalidates alerts and starts already awaiting the relay", async (t) => {
  for (const type of ["alert", "activity-start"]) {
    await t.test(type, async (t) => {
      const h = harness(t, { threads: [thread("codex:a", "working")],
        questions: type === "alert" ? [question("fq1"), question("fq2")] : [] });
      t.after(() => h.push.stop());
      const entered = Promise.withResolvers();
      const reply = Promise.withResolvers();
      h.setReply((body) => {
        if (body.type !== type) return { ok: true };
        entered.resolve();
        return reply.promise;
      });
      const flushing = h.push.flush();
      await entered.promise;
      h.push.forget(NODE);
      h.store.remove(NODE);
      // Even a same-pass re-registration cannot revive the old batch.
      h.store.put(NODE, { pass: "p1.pass-one", key: h.key, env: "sandbox" });
      reply.resolve({ ok: true });
      await flushing;
      assert.deepEqual(h.types(), [type]);
      assert.equal(h.push.live.has(NODE), false);
      assert.equal(h.store.get(NODE).activity, null);
      assert.deepEqual(h.store.get(NODE).notified, []);
    });
  }
});

test("forgetting during a restart end prevents a replacement Live Activity", async (t) => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  t.after(() => h.push.stop());
  await h.push.flush();
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  h.setReply(() => { entered.resolve(); return reply.promise; });
  const advancing = h.advance(PUSH_TIMING.restartAfterMs);
  await entered.promise;
  h.push.forget(NODE);
  h.store.remove(NODE);
  reply.resolve({ ok: true });
  await advancing;
  assert.deepEqual(h.types(), ["activity-start", "activity-end"]);
  assert.equal(h.push.live.has(NODE), false);
});

test("blocked sessions stay visible, needs-you takes priority, and duplicate sessions count once", () => {
  const blocked = { ...thread("codex:blocked", "blocked"), reason: "Provider sign-in required" };
  const activity = buildActivity({ snapshot: { threads: [thread("codex:run", "working"), blocked,
    thread("codex:answer", "you"), blocked, thread("", "working"), thread("quiet", "quiet")] } });
  assert.deepEqual(activity.counts, { you: 1, working: 1, waiting: 0, blocked: 1, ci: 0 });
  assert.deepEqual(activity.rows.map(r => r.key), ["codex:answer", "codex:blocked", "codex:run"]);
  assert.equal(activity.rows[1].waitingOn, "Provider sign-in required");
});

test("a blocked-only fleet starts an activity instead of looking idle", async t => {
  const h = harness(t, { threads: [thread("codex:blocked", "blocked")] });
  await h.push.flush();
  assert.deepEqual(h.types(), ["activity-start"]);
  assert.equal(h.open(h.sent[0]).counts.blocked, 1);
});

test("a new successful scan refreshes an unchanged activity without inventing a fresh scan", async t => {
  const h = harness(t, { threads: [thread("codex:a", "working")] });
  h.state.snapshot.at = new Date(T0 - MIN).toISOString();
  await h.push.flush();
  assert.equal(h.open(h.sent[0]).observedAt, h.state.snapshot.at);
  assert.equal(h.sent[0].staleAt, Math.floor((T0 + 29 * MIN) / 1000));
  await h.advance(30 * SEC);
  await h.push.flush();
  assert.equal(h.sent.length, 1, "delivery time alone never refreshes the observation");
  h.state.snapshot.at = new Date(h.now).toISOString();
  await h.push.flush();
  assert.deepEqual(h.types(), ["activity-start", "activity-update"]);
  assert.equal(h.open(h.sent[1]).observedAt, h.state.snapshot.at);
  assert.equal(h.sent[1].staleAt, Math.floor((h.now + 30 * MIN) / 1000));
});

test("source failures flag partial results while preserving the last observed timestamp", () => {
  const activity = buildActivity({ lastError: "scan failed", snapshot: {
    at: new Date(T0 - 60 * MIN).toISOString(), threads: [thread("a", "working")]
  } }, new Date(T0));
  assert.equal(activity.partial, true);
  assert.equal(activity.observedAt, new Date(T0 - 60 * MIN).toISOString());
});

test("an unreachable Paseo host marks the activity partial even when every source scanned", () => {
  const snapshot = { at: new Date(T0).toISOString(), threads: [thread("a", "working")], sourceErrors: {} };
  assert.equal(buildActivity({ snapshot }, new Date(T0)).partial, false);
  assert.equal(buildActivity({ snapshot: { ...snapshot, unknownPrefixes: ["paseo:host-b."] } }, new Date(T0)).partial, true);
  assert.equal(buildActivity({ snapshot: { ...snapshot, unknownPrefixes: [] } }, new Date(T0)).partial, false);
});

test("a phone registered with default settings gets one rich alert per new question, then none for repeats", async (t) => {
  const h = harness(t, { questions: [question("fq1", { title: "Merge acme/payroll #42?", body: "Salary table migration ready.", project: "payroll", prRef: "PR #42", decisionFact: "Migration checks passed." })] });
  h.store.put(NODE, { pass: "p1.pass-one", key: h.key, env: "sandbox" });
  await h.push.flush();
  const alerts = h.sent.filter((s) => s.type === "alert");
  assert.equal(alerts.length, 1);
  const plain = h.open(alerts[0]);
  assert.equal(plain.questionId, "fq1");
  assert.match(plain.title, /payroll.*PR #42/);
  assert.equal(plain.body, "Migration checks passed.");
  // The same open question never alerts twice; a new one does.
  await h.push.flush();
  assert.equal(h.sent.filter((s) => s.type === "alert").length, 1);
  h.state.questions.push(question("fq2"));
  await h.push.flush();
  assert.deepEqual(h.sent.filter((s) => s.type === "alert").map((a) => a.collapseId), ["fq1", "fq2"]);
});

test("buildActivity includes rich project, step, harness, progress, headline, and top deep-link metadata", () => {
  const activity = buildActivity({
    snapshot: {
      at: new Date(T0).toISOString(),
      threads: [
        {
          key: "codex:live1",
          title: "Fix push notifications",
          project: "openagi",
          harness: "codex",
          currentStep: "Running simulator tests",
          pr: { ref: "PR #88", ci: { state: "pending", passed: 2, total: 5, failing: [], pending: ["ios"] } },
          watch: { group: "you", since: new Date(T0 - 60_000).toISOString(), waitingOn: "Approve deploy" }
        }
      ]
    },
    questions: [{ id: "q-88", threadKey: "codex:live1", decisionHeadline: "Approve deploy for PR #88" }]
  }, new Date(T0));
  assert.equal(activity.counts.you, 1);
  assert.equal(activity.topQuestionId, "q-88");
  assert.equal(activity.topThreadKey, "codex:live1");
  assert.match(activity.headline, /1 needs you · openagi/);
  assert.equal(activity.rows[0].project, "openagi");
  assert.equal(activity.rows[0].harness, "codex");
  assert.equal(activity.rows[0].questionId, "q-88");
  assert.equal(activity.rows[0].progressDone, 2);
  assert.equal(activity.rows[0].progressTotal, 5);
});

test("a long native approval ID fits the APNs header without changing the answer target", async t => {
  const id = "native-codex:" + "x".repeat(80);
  const h = harness(t, { questions: [question(id), question("next")] });
  await h.push.flush();
  assert.match(h.sent[0].collapseId, /^[a-f0-9]{64}$/);
  assert.equal(h.open(h.sent[0]).questionId, id);
  assert.equal(h.sent[1].collapseId, "next");
});

test("private permission prompts keep only generic choices, and a non-decision cannot consume the alert", async t => {
  const q = question("permission", { kind: "agent-card", needsYou: false,
    options: ["Allow", "Allow & Full Access", "Always allow", "Deny"], body: "private command" });
  const h = harness(t, { questions: [q] });
  h.store.put(NODE, { ...h.store.get(NODE), previews: "private", approvals: true });
  await h.push.flush();
  assert.equal(h.sent.length, 0);
  q.needsYou = true;
  h.events.emit("coding-approval", { op: "raised" });
  await h.advance(3000);
  const alert = h.open(h.sent[0]);
  assert.deepEqual(alert.options, ["Allow", "Deny"]);
  assert.doesNotMatch(JSON.stringify(alert), /private command|Full Access|codex:a/);
  assert.deepEqual(h.store.get(NODE).notified, ["permission"]);
});

test("stored replies notify the right conversation, excluding failures, retries and unpaired phones", async t => {
  const chatStore = new InMemoryAgentStore();
  const h = harness(t, { chatStore });
  t.after(observeSharedThreads(chatStore, data => h.events.emit("conversation.updated", data)));
  const conversation = crypto.randomUUID();
  const session = "devices:agent:" + conversation;
  h.store.put(NODE, { ...h.store.get(NODE), messages: true });
  chatStore.appendMessage(session, { role: "assistant", content: "error", metadata: { status: "failed" } });
  await h.advance(3000);
  assert.equal(h.sent.length, 0);
  const reply = chatStore.appendMessage(session, { role: "assistant", content: "done" }).messages.at(-1);
  h.setReply(() => ({ ok: false, __status: 502, error: "DeviceTokenNotForTopic" }));
  await h.advance(3000);
  assert.equal(h.store.status(NODE).delivery.error, "DeviceTokenNotForTopic");
  h.setReply(() => ({ ok: true }));
  await h.advance(30000);
  assert.equal(h.sent.length, 2);
  assert.ok(h.open(h.sent[1]).questionId.startsWith("message:agent:" + conversation + ":"));
  assert.ok(!h.sent[1].collapseId.includes(conversation));
  assert.equal(h.sent[0].collapseId, h.sent[1].collapseId);
  h.events.emit("conversation.updated", { thread: "agent", conversationId: conversation, messageId: reply.id });
  await h.advance(3000);
  assert.equal(h.sent.length, 2);
  chatStore.appendMessage(session, { role: "assistant", content: "finished" });
  h.push.forget(NODE);
  h.store.remove(NODE);
  await h.advance(3000);
  assert.equal(h.sent.length, 2);
});

test("new Supervisor messages coalesce privately and never echo user turns or duplicate decisions", async t => {
  const messages = [];
  const h = harness(t, { chatStore: { getSession: () => ({ messages }) } });
  const append = async row => {
    messages.push({ content: "private project", ...row });
    h.events.emit("conversation.updated", { thread: "supervisor", conversationId: "main", messageId: row.id });
  };
  const phone = h.store.get(NODE);
  h.store.put(NODE, { ...phone, messages: true, questions: false, previews: "private" });
  await append({ role: "user", id: "echo" });
  await append({ role: "assistant", id: "decision", metadata: { decisionCards: [{}] } });
  await h.advance(3000);
  assert.equal(h.sent.length, 0);
  await append({ role: "assistant", id: "reply1" });
  await append({ role: "assistant", id: "reply2" });
  await h.advance(3000);
  assert.equal(h.sent.length, 1);
  const alert = h.open(h.sent[0]);
  assert.match(alert.questionId, /^message:/);
  assert.match(alert.body, /message is waiting/);
  assert.doesNotMatch(JSON.stringify(alert), /private project/);
  assert.deepEqual(alert.options, []);
  assert.equal(h.store.status(NODE).delivery.apnsId, "apns-1");
  h.store.put(NODE, { ...phone, messages: false });
  await append({ role: "assistant", id: "muted" });
  await h.advance(3000);
  assert.equal(h.sent.length, 1);
});

test("APNs rejection survives invalid token removal but stores no token or envelope", async t => {
  const h = harness(t, { questions: [question("approval")] });
  h.setReply(() => ({ ok: false, gone: true, error: "BadDeviceToken" }));
  await h.push.flush();
  const store = new MobilePushStore({ dir: h.dir });
  assert.equal(store.get(NODE), null);
  assert.equal(store.status(NODE).delivery.error, "BadDeviceToken");
  const saved = fs.readFileSync(path.join(h.dir, "push.json"), "utf8");
  assert.ok(!saved.includes(h.key) && !saved.includes("p1.pass-one"));
  const reposted = store.put(NODE, { pass: "p1.pass-one", key: h.key, env: "sandbox" });
  assert.equal(reposted.renew, true, "foreground sync must not revive a refused token");
  assert.equal(store.status(NODE).delivery.error, "BadDeviceToken");
  assert.equal(store.put(NODE, { pass: "p1.new", key: h.key, env: "sandbox" }).renew, false);
  assert.equal(store.status(NODE).delivery, undefined);
  store.remove(NODE);
  assert.deepEqual(store.status(NODE), { registered: false });
});

test("a Live Activity success cannot hide a rejected alert; refresh after a restart retries a waiting chat", async t => {
  const h = harness(t, { threads: [thread("codex:x", "working")] });
  h.store.put(NODE, { ...h.store.get(NODE), messages: true });
  h.store.queueMessage("message:supervisor:main:123");
  h.setReply(body => body.type === "alert" ? { __status: 502, error: "ExpiredProviderToken" } : { ok: true });
  await h.push.flush();
  assert.equal(h.store.status(NODE).delivery.error, "ExpiredProviderToken");
  const restarted = h.restart(h.now);
  h.setReply(() => ({ ok: true }));
  await restarted.push.flush();
  assert.equal(restarted.store.get(NODE).pendingMessage, null);
  assert.equal(restarted.store.status(NODE).delivery.result, "ok");
  assert.equal(h.sent.filter(s => s.type === "alert").length, 2);
});

test("direct activityMode sends activity-update instead of activity-start, skips 7.5h restart, and still ends on idle", async (t) => {
  const h = harness(t, { threads: [thread("codex:direct", "working")] });
  h.store.put(NODE, { ...h.store.get(NODE), activityMode: "direct" });
  await h.push.flush();
  assert.deepEqual(h.types(), ["activity-update"]);
  assert.equal(h.sent[0].priority, 10);
  assert.ok(Number.isFinite(h.sent[0].staleAt));
  assert.equal(h.store.get(NODE).noLiveActivity, false);
  assert.ok(h.store.get(NODE).activity?.startedAt);

  // Advancing past restartAfterMs while still active must not end/restart a direct-token activity.
  await h.advance(PUSH_TIMING.restartAfterMs + MIN);
  await h.push.flush();
  assert.deepEqual(h.types(), ["activity-update"]);

  // Becoming idle still ends the activity and clears live state after endAfterIdleMs.
  h.state.snapshot.threads = [];
  await h.push.flush();
  await h.advance(PUSH_TIMING.endAfterIdleMs);
  assert.equal(h.sent.at(-1).type, "activity-end");
  assert.equal(h.push.live.has(NODE), false);
  assert.equal(h.store.get(NODE).activity, null);
});

test("non-main project conversation notifications resolve the exact session and message digest without falling back to main", async (t) => {
  const convId = "11111111-2222-4333-8444-555555555555";
  const sessions = new Map([
    ["devices:supervisor:main", {
      metadata: { title: "Supervisor" },
      messages: [{ id: "main-msg-1", role: "assistant", content: "Main secret reply" }]
    }],
    [`devices:supervisor:${convId}`, {
      metadata: { title: "Project Alpha" },
      messages: [
        { id: "alpha-old", role: "assistant", content: "Older alpha reply" },
        { id: "alpha-target", role: "assistant", content: "Alpha build passed" }
      ]
    }]
  ]);
  const h = harness(t, { chatStore: { getSession: (id) => sessions.get(id) ?? null } });
  h.store.put(NODE, { ...h.store.get(NODE), messages: true, questions: false, previews: "full" });
  h.events.emit("conversation.updated", { thread: "supervisor", conversationId: convId, messageId: "alpha-target" });
  await h.advance(3000);
  const alerts = h.sent.filter((s) => s.type === "alert");
  assert.equal(alerts.length, 1);
  const alert = h.open(alerts[0]);
  assert.equal(alert.title, "Project Alpha");
  assert.equal(alert.body, "Alpha build passed");
  assert.doesNotMatch(JSON.stringify(alert), /Main secret reply|Older alpha reply/);

  // If the queued message digest no longer exists in that conversation, never leak main or a sibling reply.
  h.store.queueMessage(`message:supervisor:${convId}:000000000000000000000000`);
  await h.push.flush();
  const missingAlert = h.open(h.sent.filter((s) => s.type === "alert").at(-1));
  assert.equal(missingAlert.title, "OpenAGI");
  assert.equal(missingAlert.body, "A message is waiting for you.");
  assert.doesNotMatch(JSON.stringify(missingAlert), /Main secret reply|Older alpha reply|Alpha build passed/);
});
