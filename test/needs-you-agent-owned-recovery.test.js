// Needs You: routine recovery stays with the agent and the Supervisor, and
// a dismissed notice does not come back.
// - A PR whose checks failed or that needs a rebase is the agent's to fix
//   (the Supervisor nudges it there); a session that stopped on a transient
//   provider error is the Supervisor's to retry. Neither counts.
// - Hard forks still count: a green merge ask, a held provider failover, a
//   sign-in or provider-auth error, an error nobody can classify, and any
//   verified owner blocker.
// - The owner dismisses a chat's finished notice: that chat's next finished
//   turns do not raise another one (each turn used to get its own key, so
//   on 2026-12-02 one chat raised ~20 in 9 hours and dismissals "recurred").
//   The same for the send-failure report. A decision is never held.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { isRoutineRecovery, needsOwnerDecision, noticeHoldScope } from "../src/fleet/cards.js";
import { FleetStore, NOTICE_HOLD_MS } from "../src/fleet/store.js";
import { isFinishedNoticeCard, selectBatchTargetCards } from "../src/fleet/coordinator.js";

const q = (kind, extra = {}) => ({ status: "open", kind, ...extra });

test("routine CI failure and transient-error recovery are not owner decisions; hard forks still are", () => {
  // A merge ask whose head went red, or that needs a rebase: card kind ci_failed.
  assert.equal(needsOwnerDecision(q("ready", { prRef: "o/r#1" }), { kind: "ci_failed" }), false, "red CI on a merge ask");
  assert.equal(needsOwnerDecision(q("ready", { prRef: "o/r#2", dedupeKey: "ready:o/r#2:def" }), { kind: "ci_failed" }), false, "needs rebase");
  assert.equal(needsOwnerDecision(q("agent-ask", { mergeAsk: true }), { kind: "ci_failed" }), false);
  // The same ask on a green head is still the owner's merge decision.
  assert.equal(needsOwnerDecision(q("ready", { prRef: "o/r#1" }), { kind: "merge_ready" }), true);
  // A held failover stays the owner's even when its PR's checks are red.
  assert.equal(needsOwnerDecision(q("stuck", { dedupeKey: "failover-blocked:c:0", meta: { failoverHeld: "x" } }), { kind: "ci_failed" }), true);
  // A verified owner blocker on a red PR stays the owner's.
  assert.equal(needsOwnerDecision(q("ready", { meta: { ownerBlocker: true } }), { kind: "ci_failed" }), true);

  // Transient provider errors: retried with backoff by the Supervisor.
  assert.equal(needsOwnerDecision(q("session-error", { body: "API Error: 529 Overloaded" }), { kind: "blocker" }), false);
  assert.equal(needsOwnerDecision(q("session-error", { body: "stream disconnected before completion" }), { kind: "blocker" }), false);
  assert.equal(needsOwnerDecision(q("session-error", { body: "Selected model is at capacity. Please try a different model." }), { kind: "blocker" }), false);
  // Hard forks: sign-in, provider auth, caps, disk, unknown.
  for (const body of [
    "Not logged in · Please run /login",
    "503 Service Unavailable: auth_not_found: no auth available (providers=codex, model=gpt-6.2-sol)",
    "You've hit your usage limit",
    "ENOSPC: no space left on device",
    "API Error 400: unknown model provider",
    ""
  ]) assert.equal(needsOwnerDecision(q("session-error", { body }), { kind: "blocker" }), true, body || "(no text)");
  assert.equal(needsOwnerDecision(q("session-error", { body: "Overloaded", meta: { ownerBlocker: true } }), { kind: "blocker" }), true);

  assert.equal(isRoutineRecovery(q("agent-ask")), false);
  assert.equal(isRoutineRecovery(q("completed")), false);
});

test("a prose test-fix question remains in Needs You until an authorized slice answer is available", () => {
  const ask = q("agent-ask", {
    title: "Should I fix the failing tests?",
    body: "The test suite is failing and I need your direction before changing it.",
    options: ["yes", "no"]
  });
  assert.equal(isRoutineRecovery(ask), false);
  assert.equal(needsOwnerDecision(ask), true);
});

test("hold scopes: a chat's finished notices and errors, and the send-failure report", () => {
  assert.equal(noticeHoldScope({ kind: "completed", threadKey: "paseo:s.a" }), "completed:paseo:s.a");
  assert.equal(noticeHoldScope({ kind: "session-error", threadKey: "paseo:s.a" }), "session-error:paseo:s.a");
  for (const kind of ["agent-ask", "ready", "stuck", "agent-card", "suggestion", "prompt", "deliver"]) {
    assert.equal(noticeHoldScope({ kind, threadKey: "paseo:s.a" }), null, kind);
  }
});

test("a notice hold survives a restart and ends after a day", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notice-hold-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse("2026-12-02T05:00:00Z");
  const store = new FleetStore({ dir, now: () => now });
  store.holdNotices("completed:paseo:s.a");
  const reopened = new FleetStore({ dir, now: () => now });
  assert.equal(reopened.noticeHeld("completed:paseo:s.a"), true);
  assert.equal(reopened.noticeHeld("completed:paseo:s.b"), false, "another chat is not held");
  now += NOTICE_HOLD_MS + 1;
  assert.equal(reopened.noticeHeld("completed:paseo:s.a"), false);
});

// One Paseo chat whose turns keep finishing; `turn` changes what it says.
function paseoChat(state) {
  const agent = () => ({
    id: "agent-1",
    title: "Sales email voice audit",
    provider: "claude",
    status: "idle",
    cwd: "/home/dev/work/sales",
    workspaceId: "wks_0000000000000001",
    requiresAttention: true,
    attentionReason: state.reason,
    lastUserMessageAt: new Date(Date.parse(state.at) - 60_000).toISOString(),
    updatedAt: state.at
  });
  return () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_bb3" }, hosts: [] }) },
    agents: {
      list: async () => ({ entries: [{ agent: agent() }], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({
        archive: async () => {},
        reload: async () => ({ agent: { id: "agent-1", archivedAt: null } }),
        timeline: {
          refetch: async () => ({
            agent: agent(),
            entries: [
              { timestamp: new Date(Date.parse(state.at) - 60_000).toISOString(), item: { type: "user_message", text: "keep going" } },
              { timestamp: state.at, item: state.reason === "error" ? { type: "error", message: state.text } : { type: "assistant_message", text: state.text } }
            ]
          })
        }
      })
    }
  });
}

function supervisorFor(t, state, clock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-you-recovery-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new FleetSupervisor({
    dataDir: dir,
    config: { enabled: true, mode: "observe", paseo: { enabled: true, only: true, url: "ws://127.0.0.1:6767/ws", projectsDir: false } },
    deps: { now: () => clock.now, paseoFactory: paseoChat(state) }
  });
}

const KEY = "paseo:srv_bb3.agent-1";
const openFor = (sup, kind) => sup.store.openQuestions().filter((x) => x.threadKey === KEY && x.kind === kind);

test("a dismissed finished notice does not come back on the chat's next turns; an owner blocker still does", async (t) => {
  const clock = { now: Date.parse("2026-12-02T04:35:00Z") };
  const state = { reason: "finished", at: "2026-12-02T04:33:59Z", text: "Drafted the onboarding skill library." };
  const sup = supervisorFor(t, state, clock);

  await sup.tick();
  const first = openFor(sup, "completed");
  assert.equal(first.length, 1, "the first finish is surfaced");
  assert.equal(sup.getState().questions.find((x) => x.id === first[0].id).needsYou, false, "and not counted");
  sup.dismissQuestion(first[0].id);

  // The owner keeps driving the chat: three more turns finish.
  for (const at of ["2026-12-02T04:54:01Z", "2026-12-02T05:11:15Z", "2026-12-02T05:40:00Z"]) {
    state.at = at;
    state.text = `Turn at ${at}: refined the drafts.`;
    clock.now = Date.parse(at) + 60_000;
    await sup.tick();
    assert.equal(openFor(sup, "completed").length, 0, `no new finished notice at ${at}`);
  }
  assert.ok(sup.store.actions(500).some((a) => a.playbook === "notice-hold"), "the hold is logged");

  // A held turn is seen for good: it does not surface when the hold ends.
  clock.now += NOTICE_HOLD_MS + 60_000;
  await sup.tick();
  assert.equal(openFor(sup, "completed").length, 0, "the held turn does not surface after the hold");

  // A finish that asks the owner for something is a decision (the scan
  // makes it an agent ask): the hold never touches it.
  sup.store.holdNotices(`completed:${KEY}`);
  state.at = new Date(clock.now).toISOString();
  state.text = "Ready to ship, but this needs your approval before I deploy to production.";
  clock.now += 60_000;
  await sup.tick();
  const asks = openFor(sup, "agent-ask");
  assert.equal(asks.length, 1, "the owner's approval gets through the hold");
  assert.equal(sup.getState().questions.find((x) => x.id === asks[0].id).needsYou, true);
});

test("a transient session error is retried without the owner; a sign-in error still asks, and its dismissal holds nothing", async (t) => {
  const clock = { now: Date.parse("2026-12-02T06:01:00Z") };
  const state = { reason: "error", at: "2026-12-02T06:00:00Z", text: "API Error: 529 Overloaded" };
  const sup = supervisorFor(t, state, clock);

  await sup.tick();
  assert.equal(sup.getState().questions.filter((x) => x.needsYou !== false).length, 0, "nothing for the owner");
  assert.equal(sup.getState().snapshot.counts.needsYou, 0);
  assert.equal(sup.getState().snapshot.threads.find((r) => r.key === KEY)?.state, "infra-blocked", "the Supervisor waits and retries");

  state.at = "2026-12-02T06:40:00Z";
  state.text = "Not logged in · Please run /login";
  clock.now = Date.parse(state.at) + 60_000;
  await sup.tick();
  const [signIn] = openFor(sup, "session-error");
  assert.ok(signIn, "a sign-in error is a hard fork");
  assert.equal(sup.getState().cards.find((c) => c.questionId === signIn.id).needsYou, true);
  sup.dismissQuestion(signIn.id);
  assert.equal(sup.store.noticeHeld(`session-error:${KEY}`), false, "dismissing a decision holds nothing");

  // The same error on a later turn asks again.
  state.at = "2026-12-02T07:40:00Z";
  clock.now = Date.parse(state.at) + 60_000;
  await sup.tick();
  assert.equal(openFor(sup, "session-error").length, 1);
});

test("dismissing a decision sets no hold", (t) => {
  const clock = { now: Date.parse("2026-12-02T05:00:00Z") };
  const sup = supervisorFor(t, { reason: "finished", at: "2026-12-02T04:59:00Z", text: "x" }, clock);
  const ask = sup.store.upsertQuestion({ dedupeKey: "ask:paseo:x:1", kind: "agent-ask", threadKey: "paseo:x", title: "Pick a plan?", body: "A or B?", options: ["a", "b"] });
  const auth = sup.store.upsertQuestion({ dedupeKey: `session-error:${KEY}:2026-12-02T04:00:00Z`, kind: "session-error", threadKey: KEY, title: "x: session hit an error", body: "Not logged in · Please run /login", options: ["Got it"] });
  sup.dismissQuestion(ask.id);
  sup.dismissQuestion(auth.id);
  assert.equal(sup.store.noticeHeld(`session-error:${KEY}`), false, "a sign-in error's dismissal does not hold the next one");
  assert.deepEqual(Object.keys(sup.store.state.noticeHolds ?? {}), []);
});

test("sends that delivered nothing are retried by the Supervisor; one that may have landed stays the owner's", (t) => {
  const clock = { now: Date.parse("2026-12-02T05:10:00Z") };
  const sup = supervisorFor(t, { reason: "finished", at: "2026-12-02T05:00:00Z", text: "x" }, clock);
  const safe = sup.store.upsertQuestion({ dedupeKey: "deliver:group", kind: "deliver", threadKeys: ["paseo:a"], title: "1 stopped. Nudges can't get through. Nudge it?", body: "Sends keep failing: Website (Paseo chat is active, closed, or unavailable.).", options: ["done", "skip"], meta: { deliveryUncertain: "false" } });
  assert.equal(needsOwnerDecision(safe), false);
  const unsure = { status: "open", kind: "deliver", title: "1 stopped. Nudges can't get through. Nudge it?", body: "Sends keep failing: buildbetter #9570 (Paseo delivery unavailable or uncertain; no provider fallback or automatic resend.)." };
  assert.equal(needsOwnerDecision(unsure), true, "a resend could duplicate it");
  sup.dismissQuestion(safe.id);
  assert.deepEqual(Object.keys(sup.store.state.noticeHolds ?? {}), [], "send failures never set a hold (a hold would acknowledge streaks)");

  // The Supervisor's own retry: a streak that delivered nothing resumes after
  // the backoff, as the owner's "done" would; an uncertain one waits.
  const ledger = sup.store.state.ledger;
  const at = new Date(clock.now - 3 * 60 * 60_000).toISOString();
  ledger["paseo:safe"] = { nudges: [], attemptsWithoutProgress: 3, undelivered: { count: 3, since: at, lastAt: at, reason: "Paseo chat is active, closed, or unavailable", ackedAt: null, safe: true } };
  ledger["paseo:unsure"] = { nudges: [], attemptsWithoutProgress: 3, undelivered: { count: 3, since: at, lastAt: at, reason: "Previous delivery has no confirmed turn; no automatic resend", ackedAt: null } };
  const recent = new Date(clock.now - 10 * 60_000).toISOString();
  ledger["paseo:recent"] = { nudges: [], attemptsWithoutProgress: 3, undelivered: { count: 3, since: recent, lastAt: recent, reason: "Paseo chat changed; scan again before sending", ackedAt: null, safe: true } };
  assert.deepEqual(sup.store.retryUndelivered(clock.now), ["paseo:safe"]);
  assert.ok(sup.store.state.ledger["paseo:safe"].undelivered.ackedAt);
  assert.equal(sup.store.state.ledger["paseo:unsure"].undelivered.ackedAt, null, "only the owner resumes a send that may have landed");
  assert.equal(sup.store.state.ledger["paseo:recent"].undelivered.ackedAt, null, "not before the backoff");
});

test("each scan runs the Supervisor's delivery retry and logs it", async (t) => {
  const clock = { now: Date.parse("2026-12-02T05:10:00Z") };
  const sup = supervisorFor(t, { reason: "finished", at: "2026-12-02T05:00:00Z", text: "x" }, clock);
  const at = new Date(clock.now - 3 * 60 * 60_000).toISOString();
  sup.store.state.ledger["paseo:safe"] = { nudges: [], attemptsWithoutProgress: 3, undelivered: { count: 3, since: at, lastAt: at, reason: "Paseo chat is active, closed, or unavailable", ackedAt: null, safe: true } };
  await sup.tick();
  assert.ok(sup.store.ledgerFor("paseo:safe").undelivered.ackedAt);
  assert.ok(sup.store.actions(200).some((a) => a.playbook === "delivery-retry" && a.threadKey === "paseo:safe"));
});

test("a PR held only by shared main-CI failures stays the owner's, even shown as CI failed", () => {
  // policy ownerHoldDecision: main's own health is red for every PR, so the
  // Supervisor stopped nudging the agent and asks the owner ("main CI red
  // blocks it. Help?"). Nothing automatic clears it.
  const shared = q("ready", { dedupeKey: "held:paseo:s.dakar:main-health", prRef: "o/r#7" });
  assert.equal(isRoutineRecovery(shared, { kind: "ci_failed" }), false);
  assert.equal(needsOwnerDecision(shared, { kind: "ci_failed" }), true);
  // The PR's own red CI is still the agent's.
  assert.equal(needsOwnerDecision(q("ready", { dedupeKey: "ready:o/r#7:abc", prRef: "o/r#7" }), { kind: "ci_failed" }), false);
});

test("a merge ask whose PR went red or needs a rebase leaves Needs You, keeps Fix CI, and counts again once green", (t) => {
  const clock = { now: Date.parse("2026-12-02T05:00:00Z") };
  const sup = supervisorFor(t, { reason: "finished", at: "2026-12-02T04:59:00Z", text: "x" }, clock);
  const ref = "buildbetter-app/bb-website#370";
  const row = (pr) => ({ key: "paseo:srv_bb3.web", kind: "paseo", title: "bb-website #370", pr: { ref, url: `https://github.com/${ref.replace("#", "/pull/")}`, state: "OPEN", headOid: "7e6211d7a7", ...pr } });
  const snap = (pr) => sup.store.recordSnapshot({ at: new Date(clock.now).toISOString(), counts: { threads: 1, needsYou: 0 }, threads: [row(pr)], infra: {}, infraDecisions: [], sourceErrors: {} });
  const ready = sup.store.upsertQuestion({ dedupeKey: `ready:${ref}:7e6211d7a7`, kind: "ready", threadKey: "paseo:srv_bb3.web", prRef: ref, title: "bb-website #370 ready. Needs approve.", body: "CI green; approve to merge.", options: ["approved", "later"] });
  const ask = sup.store.upsertQuestion({ dedupeKey: "ask:paseo:x:1", kind: "agent-ask", threadKey: "paseo:x", title: "Pick a plan?", body: "A or B?", options: ["a", "b"] });

  const view = () => {
    const state = sup.getState();
    return { card: state.cards.find((c) => c.questionId === ready.id), question: state.questions.find((x) => x.id === ready.id), count: state.snapshot.counts.needsYou };
  };

  snap({ ci: { state: "FAILURE", failing: ["unit"] }, mergeState: "BLOCKED" });
  let v = view();
  assert.equal(v.card.kind, "ci_failed");
  assert.equal(v.card.needsYou, false, "red CI is the agent's to fix");
  assert.equal(v.question.needsYou, false, "the Mac reads the same answer");
  assert.equal(v.card.primaryAction?.op, "fix_ci", "Fix CI stays on the card");
  assert.equal(v.count, 1, "only the real decision counts");

  snap({ ci: { state: "SUCCESS" }, mergeState: "DIRTY" });
  v = view();
  assert.equal(v.card.kindLabel, "Needs Rebase");
  assert.equal(v.card.needsYou, false, "a rebase is the agent's");

  snap({ ci: { state: "PENDING" }, mergeState: "BLOCKED" });
  v = view();
  assert.equal(v.card.kindLabel, "Checks Running");
  assert.equal(v.card.needsYou, false, "the owner has no merge decision while checks run");
  assert.equal(v.count, 1);

  snap({ ci: { state: "SUCCESS" }, mergeState: "CLEAN" });
  v = view();
  assert.equal(v.card.kind, "merge_ready");
  assert.equal(v.card.needsYou, true, "green again: the merge decision is back");
  assert.equal(v.count, 2);
  assert.equal(sup.store.question(ask.id).status, "open");
});

test("a Supervisor retry that may have landed goes back to the owner; an owner's acknowledgment stands", (t) => {
  const clock = { now: Date.parse("2026-12-02T08:00:00Z") };
  const sup = supervisorFor(t, { reason: "finished", at: "2026-12-02T07:59:00Z", text: "x" }, clock);
  const old = new Date(clock.now - 3 * 60 * 60_000).toISOString();
  const store = sup.store;
  store.state.ledger["paseo:auto"] = { nudges: [], attemptsWithoutProgress: 3, undelivered: { count: 3, since: old, lastAt: old, reason: "Paseo chat is active, closed, or unavailable", ackedAt: null, safe: true } };
  store.state.ledger["paseo:owner"] = { nudges: [], attemptsWithoutProgress: 3, undelivered: { count: 3, since: old, lastAt: old, reason: "blocked", ackedAt: old } };
  assert.deepEqual(store.retryUndelivered(clock.now), ["paseo:auto"]);
  // Another send that delivered nothing: still the Supervisor's.
  store.recordNudge("paseo:auto", { status: "blocked", detail: "Paseo chat is active, closed, or unavailable" });
  assert.ok(store.ledgerFor("paseo:auto").undelivered.ackedAt, "still retried by the Supervisor");
  // Now a send that may have landed: the Supervisor's acknowledgment does not cover it.
  const uncertain = "Message accepted by Paseo; turn start unconfirmed. No automatic resend.";
  store.recordNudge("paseo:auto", { status: "blocked", detail: uncertain });
  assert.equal(store.ledgerFor("paseo:auto").undelivered.ackedAt, null, "the owner is asked again");
  // The owner's own acknowledgment stands, whatever the next failure says.
  store.recordNudge("paseo:owner", { status: "blocked", detail: uncertain });
  assert.equal(store.ledgerFor("paseo:owner").undelivered.ackedAt, old);
});

test("clearing finished notices skips a merge decision whose checks are red, so it comes back once green", (t) => {
  const cards = [
    { id: "red", kind: "ci_failed", needsYou: false },
    { id: "ready", kind: "merge_ready", needsYou: false },
    { id: "done", kind: "completed", needsYou: false }
  ];
  assert.deepEqual(selectBatchTargetCards(cards, { normOp: "dismiss", normFilter: "finished" }).map((c) => c.id), ["done"]);
  assert.equal(isFinishedNoticeCard(cards[0]), false);
});

test("a grouped send failure stays the owner's when any member may have landed, even past the stored prose", async (t) => {
  const { groupQuestions, withDeliveryCertainty } = await import("../src/fleet/supervisor.js");
  const clock = { now: Date.parse("2026-12-02T08:00:00Z") };
  const sup = supervisorFor(t, { reason: "finished", at: "2026-12-02T07:59:00Z", text: "x" }, clock);
  const at = new Date(clock.now - 60 * 60_000).toISOString();
  const reasons = [
    "Paseo chat is active, closed, or unavailable",
    "Paseo chat is active, closed, or unavailable",
    "Paseo chat is active, closed, or unavailable",
    "Message accepted by Paseo; turn start unconfirmed. No automatic resend."
  ];
  const byKey = new Map();
  const asks = reasons.map((reason, i) => {
    const key = `paseo:srv.member-${i}`;
    byKey.set(key, { key, kind: "paseo", title: `A fairly long chat title number ${i} for the group`, prRefs: [] });
    sup.store.state.ledger[key] = { nudges: [], attemptsWithoutProgress: 3, undelivered: { count: 3, since: at, lastAt: at, reason, ackedAt: null, ...(/unconfirmed/i.test(reason) ? {} : { safe: true }) } };
    return { threadKey: key, reason: `can't deliver: ${reason}`, question: { kind: "deliver", options: ["done", "skip"], dedupeKey: `deliver:${key}`, title: "x", body: "x" } };
  });
  const [group] = groupQuestions(asks, byKey).filter((q) => q.kind === "deliver");
  const stored = sup.store.upsertQuestion(withDeliveryCertainty(group, sup.store));
  assert.ok(!/unconfirmed/.test(stored.body), "the uncertain member falls outside the stored prose");
  assert.equal(stored.meta?.deliveryUncertain, "true");
  assert.equal(needsOwnerDecision(sup.store.question(stored.id)), true, "still the owner's");

  // None may have landed: the Supervisor's.
  Object.assign(sup.store.state.ledger["paseo:srv.member-3"].undelivered, { reason: "Paseo chat is active, closed, or unavailable", safe: true });
  asks[3].reason = "can't deliver: Paseo chat is active, closed, or unavailable";
  const [regrouped] = groupQuestions(asks, byKey).filter((q) => q.kind === "deliver");
  const again = sup.store.upsertQuestion(withDeliveryCertainty(regrouped, sup.store));
  assert.equal(again.meta?.deliveryUncertain, "false");
  assert.equal(needsOwnerDecision(sup.store.question(again.id)), false);
});

test("an agent's own merge ask on a red head goes back to PR recovery", () => {
  const ask = q("agent-ask", { mergeAsk: true, prRef: "o/r#6522", dedupeKey: "ask:paseo:s.a:1" });
  assert.equal(isRoutineRecovery(ask, { kind: "ci_failed" }), true);
  assert.equal(needsOwnerDecision(ask, { kind: "ci_failed" }), false);
  // The Supervisor's own merge-ready ask on a red head: the agent is nudged there.
  assert.equal(needsOwnerDecision(q("ready", { prRef: "o/r#6522", dedupeKey: "ready:o/r#6522:abc" }), { kind: "ci_failed" }), false);
});

test("a send that may have landed stays the owner's even when its long detail is shortened", async (t) => {
  const { withDeliveryCertainty } = await import("../src/fleet/supervisor.js");
  const clock = { now: Date.parse("2026-12-02T19:00:00Z") };
  const sup = supervisorFor(t, { reason: "finished", at: "2026-12-02T18:59:00Z", text: "x" }, clock);
  const longError = `${"backend said: ".repeat(20)}connection reset; unconfirmed: may have been sent; check the thread before retrying`;
  for (let i = 0; i < 3; i += 1) sup.store.recordNudge("paseo:srv.long", { status: "failed", detail: longError, unconfirmed: true });
  const streak = sup.store.ledgerFor("paseo:srv.long").undelivered;
  assert.ok(!/unconfirmed/.test(streak.reason), "the stored reason is cut before the marker");
  assert.equal(streak.uncertain, true, "the full outcome said it may have landed");
  // Not retried by the Supervisor, and the report stays the owner's.
  sup.store.state.ledger["paseo:srv.long"].undelivered.lastAt = new Date(clock.now - 3 * 60 * 60_000).toISOString();
  assert.deepEqual(sup.store.retryUndelivered(clock.now), []);
  const question = withDeliveryCertainty({ kind: "deliver", threadKeys: ["paseo:srv.long"], title: "1 stopped. Nudges can't get through. Nudge it?", body: "Sends keep failing: x (backend said…)." }, sup.store);
  assert.equal(question.meta.deliveryUncertain, "true");
  // The structured flag alone is enough, whatever the text says.
  sup.store.recordNudge("paseo:srv.flag", { status: "failed", detail: "send failed", unconfirmed: true });
  assert.equal(sup.store.ledgerFor("paseo:srv.flag").undelivered.uncertain, true);
});

test("every send path keeps whether a send may have landed; a failure with no word on it is never retried automatically", async (t) => {
  const { certaintyOf, withDeliveryCertainty } = await import("../src/fleet/supervisor.js");
  const clock = { now: Date.parse("2026-12-02T20:00:00Z") };
  const sup = supervisorFor(t, { reason: "finished", at: "2026-12-02T19:59:00Z", text: "x" }, clock);
  const old = () => new Date(clock.now - 3 * 60 * 60_000).toISOString();
  // A resume or owner-answer send that may have landed (Codex's reproduction):
  // recorded the way those paths record, without the shortened detail.
  const resumed = { status: "blocked", detail: "Message accepted by Paseo; turn start unconfirmed. No automatic resend." };
  sup.store.recordNudge("paseo:srv.resume", { playbook: "owner-answer", status: resumed.status, ...certaintyOf(resumed) });
  assert.equal(sup.store.ledgerFor("paseo:srv.resume").undelivered.uncertain, true);
  assert.deepEqual(certaintyOf({ status: "sent", detail: "ok" }), {}, "a delivered send adds nothing");
  // A failure that says nothing at all: unknown, so not the Supervisor's to retry.
  sup.store.recordNudge("paseo:srv.silent", { playbook: "owner-message", status: "blocked" });
  assert.notEqual(sup.store.ledgerFor("paseo:srv.silent").undelivered.safe, true, "no word on what happened: not safe");
  // One that says it delivered nothing: the Supervisor's.
  sup.store.recordNudge("paseo:srv.safe", { playbook: "owner-message", status: "blocked", ...certaintyOf({ status: "blocked", detail: "Paseo chat is active, closed, or unavailable" }) });
  for (const key of ["paseo:srv.resume", "paseo:srv.silent", "paseo:srv.safe"]) sup.store.state.ledger[key].undelivered.lastAt = old();
  assert.deepEqual(sup.store.retryUndelivered(clock.now), ["paseo:srv.safe"]);
  for (const key of ["paseo:srv.resume", "paseo:srv.silent"]) {
    const question = withDeliveryCertainty({ kind: "deliver", threadKeys: [key], title: "1 stopped. Nudges can't get through. Nudge it?", body: "Sends keep failing: x (blocked.)." }, sup.store);
    assert.equal(question.meta.deliveryUncertain, "true", `${key} stays the owner's`);
  }
});

test("only failures known to have sent nothing are resumed by the Supervisor; any other wording, like a relay that did not confirm, stays the owner's", (t) => {
  const clock = { now: Date.parse("2026-12-02T20:00:00Z") };
  const sup = supervisorFor(t, { reason: "finished", at: "2026-12-02T19:59:00Z", text: "x" }, clock);
  const fail = (key, detail, extra = {}) => sup.store.recordNudge(key, { status: "failed", detail, ...extra });
  fail("paseo:srv.busy", "Paseo chat is active, closed, or unavailable");
  fail("paseo:srv.changed", "Paseo chat changed; scan again before sending");
  // Codex (#432): the peer relay exits 0 but answers something other than DONE.
  fail("claude:relay", "relay did not confirm delivery: Sent it.");
  // A wording no rule knows: may have landed.
  fail("paseo:srv.novel", "backend hiccup 7781");
  // Mixed streak: one safe failure, then one that may have landed.
  fail("paseo:srv.mixed", "Paseo chat is active, closed, or unavailable");
  fail("paseo:srv.mixed", "Message accepted by Paseo; turn start unconfirmed. No automatic resend.");
  const old = new Date(clock.now - 3 * 60 * 60_000).toISOString();
  for (const k of Object.keys(sup.store.state.ledger)) sup.store.state.ledger[k].undelivered.lastAt = old;
  assert.deepEqual(sup.store.retryUndelivered(clock.now).sort(), ["paseo:srv.busy", "paseo:srv.changed"]);
});

test("the peer relay marks a send it could not confirm as unconfirmed", async () => {
  const { createExecutor } = await import("../src/fleet/executor.js");
  const thread = { key: "claude:p1", kind: "claude", id: "p1", cwd: "/tmp", live: { peerName: "peer-1" }, meta: {} };
  const send = (result) => createExecutor({ config: { bins: {}, paths: {} }, run: async () => result })
    .deliver({ thread, message: "hello", route: "peer-relay", playbook: "owner-message" });
  const notDone = await send({ code: 0, stdout: "Sent it.", stderr: "" });
  assert.equal(notDone.status, "failed");
  assert.match(notDone.detail, /did not confirm/);
  assert.equal(notDone.unconfirmed, true, "it may have been sent");
  const timedOut = await send({ code: null, timedOut: true, stdout: "", stderr: "" });
  assert.equal(timedOut.unconfirmed, true);
  const refused = await send({ code: 1, stdout: "", stderr: "no such peer" });
  assert.notEqual(refused.unconfirmed, true, "a relay that failed outright is not marked sent");
  const done = await send({ code: 0, stdout: "DONE", stderr: "" });
  assert.equal(done.status, "sent");
});

test("a send-failure hold that waits on the owner is announced like any decision", async (t) => {
  const { createNotifier } = await import("../src/fleet/notify.js");
  const { resolveFleetConfig } = await import("../src/fleet/contracts.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "deliver-notify-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = resolveFleetConfig({}, { home, push: "buzzkit" });
  fs.mkdirSync(path.dirname(config.paths.buzzEndpointFile), { recursive: true });
  fs.writeFileSync(config.paths.buzzEndpointFile, "https://ping.buzzkit.dev/device\n", { mode: 0o600 });
  const store = new FleetStore({ dir: path.join(home, "fleet"), now: () => Date.parse("2026-12-02T20:00:00Z") });
  const pushes = [];
  const items = new Map();
  const outreach = { post: (item) => { const id = `o${items.size + 1}`; items.set(id, { ...item, id }); return { id }; }, update: () => {}, reopen: () => {}, get: (id) => items.get(id) ?? null };
  const notifier = createNotifier({ config, store, runtime: { outreach }, now: () => new Date("2026-12-02T20:00:00Z"), fetchImpl: async (_u, init) => { pushes.push(init.body); return { ok: true, status: 200 }; } });
  const unsure = store.upsertQuestion({ dedupeKey: "deliver:group", kind: "deliver", threadKeys: ["paseo:s.a"], title: "1 stopped. Nudges can't get through. Nudge it?", body: "Sends keep failing: x.", options: ["done", "skip"], meta: { deliveryUncertain: "true" } });
  assert.equal(needsOwnerDecision(unsure), true);
  const res = await notifier.notifyQuestion(unsure);
  assert.notEqual(res.skipped, "not-a-decision", "not silently held");
  assert.equal(pushes.length, 1, "pushed to the phone");
});

test("the Supervisor's own follow-through is not pushed or announced as a decision; a held failover and an owner blocker still are", async (t) => {
  const { classifyAsk } = await import("../src/fleet/decision-context.js");
  const { createNotifier } = await import("../src/fleet/notify.js");
  const { resolveFleetConfig } = await import("../src/fleet/contracts.js");
  const stuck = { status: "open", kind: "stuck", dedupeKey: "stuck:codex:a3:merge-ready:abc", title: "#9625 stuck. Help?", options: ["keep going", "stop"] };
  assert.equal(classifyAsk(stuck), "fyi");
  assert.equal(classifyAsk({ ...stuck, dedupeKey: "failover-blocked:codex:a6:0", meta: { failoverHeld: "x" } }), "decision");
  assert.equal(classifyAsk({ ...stuck, meta: { ownerBlocker: true } }), "decision");

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "stuck-notify-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = resolveFleetConfig({}, { home, push: "buzzkit" });
  fs.mkdirSync(path.dirname(config.paths.buzzEndpointFile), { recursive: true });
  fs.writeFileSync(config.paths.buzzEndpointFile, "https://ping.buzzkit.dev/device\n", { mode: 0o600 });
  const store = new FleetStore({ dir: path.join(home, "fleet"), now: () => Date.parse("2026-12-02T20:00:00Z") });
  const pushes = [];
  const items = new Map();
  const outreach = { post: (item) => { const id = `o${items.size + 1}`; items.set(id, { ...item, id }); return { id }; }, update: () => {}, reopen: () => {}, get: (id) => items.get(id) ?? null };
  const notifier = createNotifier({ config, store, runtime: { outreach }, now: () => new Date("2026-12-02T20:00:00Z"), fetchImpl: async (_u, init) => { pushes.push(init.body); return { ok: true, status: 200 }; } });
  const q = store.upsertQuestion({ dedupeKey: stuck.dedupeKey, kind: "stuck", threadKey: "codex:a3", title: stuck.title, body: "Agent answered the nudge; nothing new since.", options: stuck.options });
  assert.equal(needsOwnerDecision(q), false);
  const res = await notifier.notifyQuestion(q);
  assert.equal(res.pushed, false);
  assert.equal(pushes.length, 0, "no phone push");
  assert.ok([...items.values()].every((i) => i.needsDecision === false), "the outreach copy (Mac pill) is not a decision");
});

test("an outreach copy posted as a decision stops counting once its question is reclassified", async (t) => {
  const { createNotifier } = await import("../src/fleet/notify.js");
  const { OutreachStore } = await import("../src/outreach-store.js");
  const { resolveFleetConfig } = await import("../src/fleet/contracts.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "outreach-reclass-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = resolveFleetConfig({}, { home });
  const store = new FleetStore({ dir: path.join(home, "fleet"), now: () => Date.parse("2026-12-02T20:00:00Z") });
  const outreach = new OutreachStore({ dir: path.join(home, "outreach") });
  const notifier = createNotifier({ config, store, runtime: { outreach }, now: () => new Date("2026-12-02T20:00:00Z") });
  const q = store.upsertQuestion({ dedupeKey: "stuck:codex:a3:merge-ready:abc", kind: "stuck", threadKey: "codex:a3", title: "#9625 stuck. Help?", body: "Nothing new since.", options: ["keep going", "stop"] });
  // A copy an older build posted as a decision (the Mac pill counts it).
  const old = outreach.append({ type: "fleet-question", sourceRef: { questionId: q.id }, title: q.title, needsDecision: true, actions: [] });
  store.state.questions.find((x) => x.id === q.id).outreachId = old.id;
  await notifier.notifyQuestion(store.question(q.id));
  assert.equal(outreach.items.get(old.id).needsDecision, false, "refreshed with the current classification");
});

test("an owner's acknowledgment stands even after the Supervisor had retried the streak", (t) => {
  const clock = { now: Date.parse("2026-12-02T21:00:00Z") };
  const sup = supervisorFor(t, { reason: "finished", at: "2026-12-02T20:59:00Z", text: "x" }, clock);
  sup.store.recordNudge("paseo:srv.r", { status: "blocked", detail: "Paseo chat is active, closed, or unavailable" });
  sup.store.state.ledger["paseo:srv.r"].undelivered.lastAt = new Date(clock.now - 3 * 60 * 60_000).toISOString();
  assert.deepEqual(sup.store.retryUndelivered(clock.now), ["paseo:srv.r"]);
  sup.store.ackUndelivered("paseo:srv.r");
  sup.store.recordNudge("paseo:srv.r", { status: "failed", detail: "send failed", unconfirmed: true });
  assert.ok(sup.store.ledgerFor("paseo:srv.r").undelivered.ackedAt, "the owner already answered this streak");
});

test("the attention pill's outreach copy follows Needs You: a merge ask stops counting on red CI and counts again once green", async (t) => {
  const { OutreachStore } = await import("../src/outreach-store.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "outreach-sync-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outreach = new OutreachStore({ dir: path.join(dir, "outreach") });
  const clock = { now: Date.parse("2026-12-02T21:00:00Z") };
  const sup = new FleetSupervisor({
    dataDir: dir, runtime: { outreach, events: { emit() {} } },
    config: { enabled: true, mode: "observe", paseo: { enabled: false } },
    deps: { now: () => clock.now }
  });
  const ref = "buildbetter-app/bb-website#370";
  const row = (pr) => ({ key: "paseo:srv_bb3.web", kind: "paseo", title: "bb-website #370", pr: { ref, url: `https://github.com/${ref.replace("#", "/pull/")}`, state: "OPEN", headOid: "7e6211d7a7", ...pr } });
  const snap = (pr) => sup.store.recordSnapshot({ at: new Date(clock.now).toISOString(), counts: { threads: 1, needsYou: 0 }, threads: [row(pr)], infra: {}, infraDecisions: [], sourceErrors: {} });
  const ready = sup.store.upsertQuestion({ dedupeKey: `ready:${ref}:7e6211d7a7`, kind: "ready", threadKey: "paseo:srv_bb3.web", prRef: ref, title: "bb-website #370 ready. Needs approve.", body: "CI green; approve to merge.", options: ["approved", "later"] });
  const stuck = sup.store.upsertQuestion({ dedupeKey: "stuck:codex:a3:merge-ready:abc", kind: "stuck", threadKey: "codex:a3", title: "#9625 stuck. Help?", body: "Nothing new since.", options: ["keep going", "stop"] });
  const copy = (q) => { const item = outreach.append({ type: "fleet-question", sourceRef: { questionId: q.id }, title: q.title, needsDecision: true, actions: [] }); sup.store.state.questions.find((x) => x.id === q.id).outreachId = item.id; return item.id; };
  const readyCopy = copy(ready);
  const stuckCopy = copy(stuck);
  // A sign-in error counts in Needs You but has never been announced as a
  // decision (classifyAsk: session_error); the sync does not start now.
  const signIn = sup.store.upsertQuestion({ dedupeKey: "session-error:paseo:srv_bb3.x:2026-12-02T20:00:00Z", kind: "session-error", threadKey: "paseo:srv_bb3.x", title: "x: session hit an error", body: "Not logged in · Please run /login", options: ["Got it"] });
  const signInItem = outreach.append({ type: "fleet-question", sourceRef: { questionId: signIn.id }, title: signIn.title, needsDecision: false, actions: [] });
  sup.store.state.questions.find((x) => x.id === signIn.id).outreachId = signInItem.id;

  snap({ ci: { state: "FAILURE", failing: ["unit"] }, mergeState: "BLOCKED" });
  sup.getState();
  assert.equal(outreach.get(readyCopy).needsDecision, false, "red CI: the agent's, not counted");
  assert.equal(outreach.get(stuckCopy).needsDecision, false, "follow-through: not counted");

  snap({ ci: { state: "SUCCESS" }, mergeState: "CLEAN" });
  sup.getState();
  assert.equal(outreach.get(readyCopy).needsDecision, true, "green again: the merge decision counts");
  assert.equal(outreach.get(stuckCopy).needsDecision, false, "follow-through still not counted");
  assert.equal(outreach.get(signInItem.id).needsDecision, false, "never raised beyond how it is announced");
});
