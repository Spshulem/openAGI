// Decision-ready context on every owner ask: Needs You cards, outreach/phone
// notifications, scheduled Supervisor check-ins, and Active Work follow-ups all
// carry (1) the goal and what the item is, (2) the assignment, (3) verified /
// changed / blocked and why, (4) the decision, options with consequences, and
// the recommendation. Recovered from evidence only; gaps are requested from the
// owning agent before a new ask surfaces.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildSupervisorCard } from "../src/fleet/cards.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";
import {
  buildContextRequestMessage,
  buildDecisionContext,
  classifyAsk,
  decisionContextFromQuestion,
  parseAgentSuppliedContext,
  renderDecisionContext,
  stripInternalIds
} from "../src/fleet/decision-context.js";
import { createNotifier } from "../src/fleet/notify.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { echoCheckinTurn } from "./support/checkin-turn.js";

const INTERNAL_ID_RE = /\b(?:fq|ftw|tw|out)_[0-9a-z]{4,}\b|paseo:srv_|\bsess_[a-z]/i;

function tempDir(t, prefix = "openagi-decision-context-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeOutreach() {
  const items = new Map();
  let seq = 0;
  const calls = { append: 0, update: 0 };
  return {
    calls,
    items,
    seed(item) { items.set(item.id, { status: "unseen", ...item }); return items.get(item.id); },
    append(spec) {
      if (spec.dedupeOpen && spec.sourceRef?.id) {
        const open = [...items.values()].find((i) => ["unseen", "seen"].includes(i.status) && i.sourceRef?.kind === spec.sourceRef.kind && i.sourceRef?.id === spec.sourceRef.id);
        if (open) return open;
      }
      calls.append += 1;
      const item = { id: `out_new_${++seq}`, status: "unseen", ...spec };
      items.set(item.id, item);
      return item;
    },
    update(id, patch) { calls.update += 1; Object.assign(items.get(id) ?? {}, patch); return items.get(id); },
    get(id) { return items.get(id) ?? null; },
    reopen() {}
  };
}

// An old, already-pushed ask whose stored wording was context-poor: an internal
// id in the title and a bare "Answer?" body. Its source chat and PR say more.
const OLD_ASKED_AT = "2026-11-21T22:00:00.000Z";
const NOW = Date.parse("2026-11-22T18:00:00.000Z");
const oldUnansweredQuestion = {
  id: "fq_0ld0000000000001",
  dedupeKey: "ask:paseo:srv_local.sess_recorder:license",
  kind: "agent-ask",
  threadKey: "paseo:srv_local.sess_recorder",
  prRef: "Spshulem/bb-recorder#88",
  title: "fq_0ld0000000000001 · sess_recorder: needs your call. Answer?",
  body: "Answer?",
  options: ["rotate key", "hold"],
  status: "open",
  createdAt: OLD_ASKED_AT,
  updatedAt: OLD_ASKED_AT,
  outreachId: "out_old_1",
  pushedAt: OLD_ASKED_AT,
  contextSnapshot: {
    threadTitle: "bb-recorder TestFlight upload",
    repo: "Spshulem/bb-recorder",
    agentSummary: "Built and signed the macOS app; notarization verified locally. The TestFlight upload is blocked: the App Store Connect API key expired and rotating it needs owner approval. Rotate the key, or hold?",
    recentMessages: [
      { role: "user", text: "Get the bb-recorder macOS build onto TestFlight before Friday's customer demo.", at: "2026-11-21T19:00:00.000Z" },
      { role: "user", text: "continue", at: "2026-11-21T20:00:00.000Z" },
      { role: "assistant", text: "Built and signed the macOS app; notarization verified locally. The TestFlight upload is blocked: the App Store Connect API key expired and rotating it needs owner approval. Rotate the key, or hold?", at: "2026-11-21T21:59:00.000Z" }
    ],
    pr: { ref: "Spshulem/bb-recorder#88", url: "https://github.com/Spshulem/bb-recorder/pull/88", title: "Release pipeline: notarize and upload macOS build", state: "OPEN", ciState: "SUCCESS", additions: 120, deletions: 14 }
  }
};

test("an old unanswered question is reworked in place with recovered context, without a new ping", async (t) => {
  const home = tempDir(t);
  const fleetDir = path.join(home, "fleet");
  fs.mkdirSync(fleetDir, { recursive: true });
  fs.writeFileSync(path.join(fleetDir, "state.json"), JSON.stringify({ version: 1, mode: "auto", questions: [oldUnansweredQuestion] }), { mode: 0o600 });
  const store = new FleetStore({ dir: fleetDir, now: () => NOW });
  const question = store.question(oldUnansweredQuestion.id);
  assert.ok(question, "the old question is still open");

  // Needs You card.
  const card = buildSupervisorCard(question, { now: NOW });
  const ctx = card.decisionContext;
  assert.equal(card.askType, "decision");
  assert.equal(card.contextStatus, "complete", `missing: ${ctx.missing.join(", ")}`);
  assert.match(ctx.goal, /TestFlight before Friday's customer demo/);
  assert.match(ctx.verified, /CI is green on PR #88/);
  assert.match(ctx.blocked, /needs owner approval/);
  assert.deepEqual(ctx.options.map((o) => o.label), ["Rotate key", "Hold"]);
  assert.match(ctx.options[1].consequence, /stays open/);
  assert.ok(ctx.sources.some((s) => s.url === "https://github.com/Spshulem/bb-recorder/pull/88"));
  assert.doesNotMatch(ctx.text, INTERNAL_ID_RE, "user-facing context never shows internal ids");
  assert.match(card.brief.whatChanged, /needs owner approval/);
  assert.equal(ctx.decision, "Rotate the key, or hold?", "a generic 'Answer?' is replaced by the agent's own question");
  assert.match(card.brief.decision, /Options:\n- Rotate key/);

  // The outreach copy is reworded in place; it was pushed before, so no push.
  const config = resolveFleetConfig({}, { home, push: "buzzkit" });
  fs.mkdirSync(path.dirname(config.paths.buzzEndpointFile), { recursive: true });
  fs.writeFileSync(config.paths.buzzEndpointFile, "https://ping.buzzkit.dev/device\n", { mode: 0o600 });
  const outreach = fakeOutreach();
  outreach.seed({ id: "out_old_1", type: "fleet-question", sourceRef: { kind: "fleet", id: question.id }, title: question.title, summary: "Answer?" });
  const pushes = [];
  const notifier = createNotifier({
    config,
    store,
    runtime: { outreach },
    now: () => new Date(NOW),
    fetchImpl: async (_url, init) => { pushes.push(JSON.parse(init.body)); return { ok: true, status: 200 }; },
    contextFor: (q) => decisionContextFromQuestion(q, { now: NOW })
  });
  const result = await notifier.notifyQuestion(question);
  assert.equal(result.pushed, false);
  assert.equal(result.skipped, "already-pushed");
  assert.equal(pushes.length, 0, "rewording an old ask never re-pushes it");
  assert.equal(outreach.calls.append, 0, "no second outreach copy");
  const copy = outreach.get("out_old_1");
  assert.match(copy.summary, /^1\. Goal: bb-recorder TestFlight upload\. Get the bb-recorder macOS build onto TestFlight/m);
  // The assignment is the same request as the goal, so it is not repeated.
  assert.doesNotMatch(copy.summary, /^2\. /m);
  // One short status from the newest evidence, with the real blocker kept.
  assert.match(copy.summary, /^3\. Where it stands: Built and signed the macOS app; notarization verified locally\. The TestFlight upload is blocked: the App Store Connect API key expired and rotating it needs owner approval\.$/m);
  assert.doesNotMatch(copy.summary, /Supervisor review|Not recoverable|Verified:|Changed:|Blocked:/);
  assert.match(copy.summary, /^4\. Decision now: .*Options: Rotate key; Hold \(Nothing changes now/m);
  assert.doesNotMatch(`${copy.title}\n${copy.summary}`, INTERNAL_ID_RE);

  // And the check-in ledger treats it as already surfaced: no repeat.
  const diff = store.diffSurfacedDecisions(store.openQuestions(), { now: NOW });
  assert.equal(diff.deltas.length, 0, "an unchanged old ask is not re-announced in a check-in");
});

// Holding a context-poor ask is the same whoever words the check-in: the fixed
// form posted by the scan, or the Supervisor's review (stubbed) on its run.
for (const composer of ["template", "agent"]) test(`a context-poor new card is held while its owning agent supplies context, then surfaces once (${composer} composer)`, async (t) => {
  const dir = tempDir(t);
  let nowMs = NOW;
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, ".claude", "buzz"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "buzz", "endpoint"), "https://ping.buzzkit.dev/device\n", { mode: 0o600 });
  const pushes = [];
  const delivered = [];
  const chat = [];
  const reviews = [];
  const outreach = fakeOutreach();
  const runtime = {
    outreach,
    events: { emit() {} },
    agentHost: {
      store: {
        sessions: new Map(),
        getSession(id) { return this.sessions.get(id) ?? null; },
        appendMessage(id, msg) {
          const sess = this.sessions.get(id) ?? { id, messages: [] };
          this.sessions.set(id, sess);
          sess.messages.push({ id: msg.id, content: msg.content ?? msg.text ?? "" });
          chat.push(msg.content ?? msg.text ?? "");
          return sess;
        }
      }
    }
  };
  const ask = "**Blocked on:** your go-ahead before I continue.\n- proceed\n- hold";
  const thread = (agentText, conversation) => ({
    key: "paseo:srv_local.sess_poor",
    kind: "paseo",
    id: "sess_poor",
    title: "Billing export cleanup",
    workspace: "billing",
    repo: "Spshulem/billing",
    branch: "spencer/billing-export",
    agentStatus: "idle",
    archived: false,
    excluded: null,
    lastActivityAt: new Date(nowMs - 60_000).toISOString(),
    lastAgentAt: new Date(nowMs - 60_000).toISOString(),
    lastAgentText: agentText,
    lastAgentFull: agentText,
    prRefs: [],
    meta: { serverId: "srv_local", provider: "codex", requiresAttention: true, attentionReason: "finished", historyKnown: true, conversation }
  });
  // Context-poor: no request from Spencer in view, no PR, no tracked goal.
  let threads = [thread(ask, [{ role: "assistant", text: ask, at: new Date(nowMs - 60_000).toISOString() }])];

  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime,
    config: {
      enabled: true,
      mode: "auto",
      proactiveSupervisorChat: true,
      push: "buzzkit",
      paths: { home, buzzEndpointFile: path.join(home, ".claude", "buzz", "endpoint") },
      paseo: { enabled: true, only: true },
      review: { enabled: false }
    },
    deps: {
      now: () => nowMs,
      checkinTurn: echoCheckinTurn({ calls: reviews }),
      fetchImpl: async (_url, init) => { pushes.push(JSON.parse(init.body)); return { ok: true, status: 200 }; },
      listPaseoThreads: async () => threads,
      fetchPrStates: async () => new Map(),
      executor: {
        deliver: async (args) => { delivered.push(args); return { status: "sent", route: args.route, detail: "sent", actionId: null }; },
        inFlight: () => [],
        whenIdle: async () => {}
      }
    }
  });

  if (composer === "template") sup.updatePreferences({ checkinComposer: "template" });
  const scan = async () => { await sup._tick("timer"); await sup.runScheduledCheckin(); };
  await scan();
  const open = sup.store.openQuestions().filter((q) => q.threadKey === "paseo:srv_local.sess_poor");
  assert.equal(open.length, 1, "the ask is tracked");
  const held = open[0];
  assert.equal(held.contextRequest?.sent, true, "the owning agent was asked for the missing context");
  // No request from Spencer in view, and "Blocked on: your go-ahead" names no
  // concrete decision: those gaps go to the owning agent, not to Spencer.
  assert.deepEqual(held.contextRequest.missing, ["goal", "assignment", "decision"]);
  const request = delivered.find((d) => d.playbook === "context-request");
  assert.ok(request, "context request delivered to the owning session");
  assert.equal(request.thread.key, "paseo:srv_local.sess_poor");
  assert.match(request.message, /DECISION CONTEXT/);
  assert.match(request.message, /not an approval of anything pending/i);
  assert.equal(pushes.length, 0, "not pushed while held");
  assert.equal(outreach.calls.append, 0, "no outreach copy while held");
  assert.equal(chat.length, 0, "no check-in while held");
  assert.equal(reviews.length, 0, "and nothing is put to the review while held");
  const heldCard = sup.getState().cards.find((c) => c.questionId === held.id);
  assert.equal(heldCard?.contextStatus, "requested");
  assert.equal(heldCard?.needsYou, false, "held out of Needs You until context arrives");

  // A second scan with no reply: no second request, still held.
  nowMs += 60_000;
  await scan();
  assert.equal(delivered.filter((d) => d.playbook === "context-request").length, 1, "one request per set of gaps");
  assert.equal(pushes.length, 0);

  // The owning agent answers with the labeled block, then restates its ask.
  nowMs += 60_000;
  const reply = [
    "DECISION CONTEXT",
    "Goal: Spencer wants the nightly billing export to stop double-counting refunds before month-end close.",
    "Assigned: Fix the refund double-count in the export job and prove it on last month's data.",
    "Verified: Re-ran October's export; refund totals now match Stripe to the cent.",
    "Changed: Export job dedupes refunds by charge id.",
    "Blocked: Shipping it rewrites last month's already-sent CSV, which only Spencer can approve.",
    "Decision: Re-send October's corrected CSV to finance, or only fix going forward?",
    "Options:",
    "- proceed — October's CSV is regenerated and re-sent to finance",
    "- hold — only November onward uses the fix; October stays as sent",
    "Recommendation: proceed, because finance closes on the corrected numbers.",
    "",
    ask
  ].join("\n");
  sup.store.upsertProject({ name: "Billing", priority: "high", matchers: ["Spshulem/billing"] });
  threads = [thread(reply, [
    { role: "assistant", text: ask, at: new Date(nowMs - 120_000).toISOString() },
    { role: "user", text: "[OpenAGI Supervisor] Before your question goes to Spencer…", at: new Date(nowMs - 90_000).toISOString() },
    { role: "assistant", text: reply, at: new Date(nowMs - 30_000).toISOString() }
  ])];
  await scan();

  const surfaced = sup.store.openQuestions().find((q) => q.threadKey === "paseo:srv_local.sess_poor");
  assert.ok(surfaced, "the ask is still open");
  const card = sup.getState().cards.find((c) => c.questionId === surfaced.id);
  assert.equal(card.contextStatus, "complete");
  assert.notEqual(card.needsYou, false, "now in Needs You");
  assert.equal(card.decisionContext.agentSupplied, true);
  assert.match(card.decisionContext.goal, /double-counting refunds/);
  assert.match(card.decisionContext.options[0].consequence, /regenerated and re-sent/);
  assert.equal(pushes.length, 1, "pushed exactly once, after context arrived");
  assert.match(pushes[0].body, /Re-send October's corrected CSV/);
  assert.equal(chat.length, 1, "one check-in for the new decision");
  assert.match(chat[0], /one decision needs you/i);
  if (composer === "template") {
    assert.match(chat[0], /1\. \*\*Goal:\*\* .*double-counting refunds/);
    assert.match(chat[0], /2\. \*\*You asked the agent to:\*\* Fix the refund double-count/);
    assert.match(chat[0], /3\. \*\*Where it stands:\*\* Export job dedupes refunds by charge id\. Shipping it rewrites last month's already-sent CSV, which only Spencer can approve\.\n/);
    // The agent restated its ask after the block; that is not part of its recommendation.
    assert.match(chat[0], /4\. \*\*Decision now:\*\* Re-send October's corrected CSV.*Recommendation: proceed, because finance closes on the corrected numbers\.\n/);
    assert.match(chat[0], /Picked because each is new or changed since the last check-in/);
    assert.equal(reviews.length, 0, "the fixed form asks no review");
  } else {
    assert.equal(reviews.length, 1, "reviewed once, after the context arrived");
    // The review reads what the agent first asked and, whole, what it said
    // when asked for context.
    const { bundle } = reviews[0].candidates[0];
    assert.equal(bundle.originalMessage.text, ask);
    assert.ok(bundle.transcript.messages.some((m) => m.role === "agent" && m.text === reply));
    assert.ok(bundle.transcript.messages.some((m) => m.role === "supervisor"), "the Supervisor's own context request is labelled as such");
    assert.match(chat[0], /\*\*Decision:\*\* Re-send October's corrected CSV to finance, or only fix going forward\?\n- \*\*Proceed\*\*: October's CSV is regenerated and re-sent to finance\.\n- \*\*Hold\*\*: only November onward uses the fix; October stays as sent\.\n\*\*The agent recommends:\*\* proceed, because finance closes on the corrected numbers\./);
  }
  // No status or backlog counts in a check-in; only the decisions and why.
  assert.doesNotMatch(chat[0], /Decisions waiting on you|Sessions running|tracked goals|more new or changed/);
  assert.doesNotMatch(chat[0].replace(/\]\(\/fleet\?q=[^)]+\)/g, "]"), INTERNAL_ID_RE, "visible check-in prose uses names, not ids");

  // Unchanged afterwards: nothing repeats.
  for (let i = 0; i < 2; i += 1) {
    nowMs += 60_000;
    await scan();
  }
  assert.equal(pushes.length, 1);
  assert.equal(chat.length, 1);
});

test("FYIs and session errors are kept apart from decisions and never pushed", async (t) => {
  const home = tempDir(t);
  const config = resolveFleetConfig({}, { home, push: "buzzkit" });
  fs.mkdirSync(path.dirname(config.paths.buzzEndpointFile), { recursive: true });
  fs.writeFileSync(config.paths.buzzEndpointFile, "https://ping.buzzkit.dev/device\n", { mode: 0o600 });
  const store = new FleetStore({ dir: path.join(home, "fleet"), now: () => NOW });
  const pushes = [];
  const outreach = fakeOutreach();
  const notifier = createNotifier({ config, store, runtime: { outreach }, now: () => new Date(NOW), fetchImpl: async (_u, init) => { pushes.push(init.body); return { ok: true, status: 200 }; } });
  const done = store.upsertQuestion({ dedupeKey: "done:a", kind: "completed", threadKey: "paseo:srv_local.a", title: "Docs refresh finished", options: ["dismiss"] });
  const crashed = store.upsertQuestion({ dedupeKey: "err:b", kind: "session-error", threadKey: "paseo:srv_local.b", title: "Session hit a provider error", options: ["retry", "dismiss"] });
  assert.equal(classifyAsk(done), "fyi");
  // The grouped "Nudges can't get through … done/skip" card is Supervisor
  // recovery, not an owner decision (live smoke 2026-11-23).
  assert.equal(classifyAsk({ kind: "deliver", dedupeKey: "deliver:group", threadKey: null, threadKeys: ["paseo:s.a"], options: ["done", "skip"], meta: { deliveryUncertain: "false" } }), "session_error");
  // One whose send may have landed waits on the owner: a decision, pushed (#432).
  assert.equal(classifyAsk({ kind: "deliver", dedupeKey: "deliver:group", threadKey: null, threadKeys: ["paseo:s.a"], options: ["done", "skip"], meta: { deliveryUncertain: "true" } }), "decision");
  assert.equal(classifyAsk({ kind: "deliver", dedupeKey: "deliver:group", threadKey: null, threadKeys: ["paseo:s.a"], options: ["done", "skip"] }), "decision", "no stored certainty: the owner's");
  assert.equal(classifyAsk({ kind: "limit", dedupeKey: "limit:group", threadKey: null, threadKeys: ["paseo:s.a"], options: ["wait", "added"] }), "decision", "adding an account is still the owner's call");
  assert.equal(classifyAsk(crashed), "session_error");
  for (const q of [done, crashed]) {
    const res = await notifier.notifyQuestion(q);
    assert.equal(res.pushed, false);
    assert.equal(res.skipped, "not-a-decision");
  }
  assert.equal(pushes.length, 0);
  assert.ok([...outreach.items.values()].every((i) => i.needsDecision === false), "FYI copies are not marked as decisions");
  const card = buildSupervisorCard(crashed, { now: NOW });
  assert.equal(card.askType, "session_error");
  assert.equal(card.contextStatus, "complete", "session errors are not held for decision context");
});

test("an existing open follow-up is reworded with the four-part context without a new notification", async (t) => {
  const dir = tempDir(t);
  const outreach = fakeOutreach();
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { outreach, events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false } },
    deps: { now: () => NOW, listPaseoThreads: async () => [], fetchPrStates: async () => new Map() }
  });
  const tracked = sup.activeWork.trackWork({
    project: "OpenAGI",
    theme: "Supervisor",
    goal: "Every Supervisor ask explains itself without opening the source chat",
    doneCriteria: "Spencer confirms check-ins are decision-ready",
    nextAction: "Ship the shared decision-context format",
    cadence: { staleAfterHours: 1 }
  });
  const item = sup.activeWork.state.items.find((it) => it.id === (tracked.item?.id ?? tracked.id));
  assert.ok(item, "goal tracked");
  // An old-format copy, raised before this change: internal id, no context.
  const old = outreach.seed({ id: "out_followup_old", type: "fleet-active-work", sourceRef: { kind: "active-work", id: item.id }, title: "Follow-through · OpenAGI / Supervisor", summary: `No meaningful progress for 30h (cadence 1h). (Choices: Assign orphan, Confirm done, Snooze) ${item.id}` });
  item.outreachId = old.id;
  item.lastMeaningfulProgress = { at: "2026-11-21T12:00:00.000Z", summary: "Drafted the context standard; tests not written yet", kind: "manual", ref: null };
  item.lastMeaningfulProgressAt = "2026-11-21T12:00:00.000Z";
  item.createdAt = "2026-11-21T12:00:00.000Z";

  await sup.activeWork.scanInventory({});
  const copy = outreach.get("out_followup_old");
  assert.equal(outreach.calls.append, 0, "no new follow-up copy");
  assert.equal(copy.title, "Tracked goal · OpenAGI / Supervisor", "a tracked goal is labeled as one, not as a running session");
  assert.match(copy.summary, /^1\. Goal: OpenAGI \/ Supervisor\. Every Supervisor ask explains itself/m);
  assert.match(copy.summary, /^2\. You asked the agent to: No session owns this yet: Ship the shared decision-context format; done when Spencer confirms/m);
  assert.match(copy.summary, /^3\. Where it stands: No meaningful progress for 30h \(cadence 1h\)\. Drafted the context standard; tests not written yet\.$/m);
  assert.match(copy.summary, /^4\. Decision now: OpenAGI \/ Supervisor has been idle 30h\. Resume owner, snooze, or confirm done\? Options: Assign orphan \(A session is assigned/m);
  assert.match(copy.summary, /Confirm done \(The goal is marked verified complete/);
  assert.doesNotMatch(copy.summary, INTERNAL_ID_RE);
  // The prompt a hosted hub mirrors carries the same copy, not a one-liner.
  const exported = sup.activeWork.getActiveWork({}).prompts.find((p) => p.id === item.id);
  assert.ok(exported, "the follow-up is exported to the hub");
  assert.equal(exported.title, copy.title);
  assert.equal(exported.summary, copy.summary);
});

test("agent-supplied context parses, internal ids strip, and gaps are named rather than invented", () => {
  const parsed = parseAgentSuppliedContext("noise\nDECISION CONTEXT\nGoal: A\nAssigned: B\nVerified: C\nBlocked: D\nDecision: E?\nOptions:\n- go — it ships\n- stop: nothing ships\nRecommendation: go");
  assert.equal(parsed.goal, "A");
  assert.equal(parsed.assignment, "B");
  assert.deepEqual(parsed.options, [{ label: "go", consequence: "it ships" }, { label: "stop", consequence: "nothing ships" }]);
  assert.equal(parseAgentSuppliedContext("no block here"), null);

  assert.equal(stripInternalIds("Ask fq_0123456789abcdef from paseo:srv_local.sess_alpha (id 3fa9c1d2-1111-2222-3333-444455556666) about PR #3"), "Ask from about PR #3");

  // "Proceed?" alone is not a decision anyone can make without context.
  const bare = buildDecisionContext({ question: { kind: "agent-ask", title: "Proceed?", options: ["yes", "no"] } });
  assert.equal(bare.complete, false);
  assert.deepEqual(bare.missing, ["goal", "assignment", "progress", "blocked", "decision"]);
  const text = renderDecisionContext(bare);
  // Gaps are named in ctx.missing (and requested from the agent), not
  // printed as boilerplate: only what is known is rendered.
  assert.equal(text, "4. Decision now: Options: Yes (Approves the agent's proposal so it proceeds); No (The agent skips that step and stays paused until it hears how else to proceed).");
  assert.doesNotMatch(text, /undefined|null|Not recoverable/);
});

test("review fixes: stale agent context, permission approvals, reviewed recommendations, and the decision always survive", () => {
  // An older DECISION CONTEXT block for a merge must not label a newer,
  // different ask in the same chat.
  const oldBlock = "DECISION CONTEXT\nGoal: G\nAssigned: A\nVerified: V\nBlocked: B\nDecision: Merge the PR?\nOptions:\n- merge — it merges\n- wait — nothing";
  const stale = buildDecisionContext({
    question: { kind: "agent-ask", title: "Delete the staging database?", options: ["delete", "keep"] },
    recentMessages: [
      { role: "assistant", text: oldBlock },
      { role: "user", text: "ok" },
      { role: "assistant", text: "The staging database is corrupt. Delete it, or keep it for forensics?" }
    ]
  });
  assert.equal(stale.agentSupplied, false);
  assert.doesNotMatch(stale.decision, /Merge the PR/);
  // The latest message's block is the agent's direct reply: it counts even
  // when its option labels are worded differently (requiring a label match
  // discarded every real reply and looped context requests, live 2026-11-23).
  const reworded = buildDecisionContext({
    question: { kind: "agent-ask", title: "Choose the Amplemarket connection?", options: ["workspace connection", "personal connection"] },
    recentMessages: [{ role: "assistant", text: "DECISION CONTEXT\nGoal: G\nAssigned: A\nVerified: V\nBlocked: B\nDecision: Which connection?\nOptions:\n- Use the shared workspace connection — everyone shares it\n- Use my personal connection — only Spencer's\nRecommendation: workspace" }]
  });
  assert.equal(reworded.agentSupplied, true);
  assert.equal(reworded.assignment, "A");

  // "Approve" on a tool permission is not a merge.
  const perm = buildDecisionContext({ question: { kind: "prompt", title: "Run npm test?", options: ["Approve", "Deny"] }, permission: { command: "npm test" } });
  assert.match(perm.options[0].consequence, /runs `npm test`/);
  const merge = buildDecisionContext({ question: { kind: "ready", prRef: "o/r#5", title: "PR #5 ready", options: ["Approve", "later"] } });
  assert.match(merge.options[0].consequence, /PR #5 merges/);

  // A reviewed recommendation reaches notifications and check-ins.
  const reviewed = decisionContextFromQuestion({
    kind: "agent-ask", title: "Ship the hotfix?", options: ["ship", "hold"],
    reviewedAt: "2026-11-22T17:00:00.000Z",
    reviewBrief: { recommendation: "Hold until the staging smoke test passes." }
  });
  assert.equal(reviewed.recommendation, "Hold until the staging smoke test passes.");

  // A long context is budgeted so part 4 is never cut off.
  const long = "x".repeat(900);
  const big = buildDecisionContext({
    question: { kind: "agent-ask", title: "Pick a region?", options: ["us-east", "eu-west"] },
    recentMessages: [{ role: "user", text: `Move the database ${long}` }, { role: "assistant", text: `Blocked: needs your call on region ${long}. Pick a region?` }]
  });
  const text = renderDecisionContext(big, { maxChars: 1400 });
  assert.ok(text.length <= 1400, `bounded (${text.length})`);
  assert.match(text, /4\. Decision now: Pick a region\? Options: Us-east; Eu-west\./);
});

// Live 2026-12-16: an agent's context reply ended with "Restating my
// question:", which the parser read as more Recommendation. The extra text
// pushed the item over its share, and the cut glued parts 1-3 into one line
// ending in "…" with "Where it stands" gone.
const RESTATING_REPLY = [
  "DECISION CONTEXT",
  "Goal: Keep the staging cluster usable for the sales demo on Thursday. The demo covers the new import flow.",
  "Assigned: Move the import workers to the new queue and prove nothing is lost. Keep the old queue until the owner says otherwise.",
  "Verified: Replayed 4,000 jobs on staging; none were lost.",
  "Changed: Workers now read from the new queue behind a flag. The old queue is still draining.",
  "Blocked: Turning the flag on for everyone stops the old queue, which only the owner can approve.",
  "Decision: Turn the new queue on for everyone now, or wait until after the demo?",
  "Options:",
  "- Turn it on now — the old queue stops; a rollback takes about ten minutes",
  "- Wait until Friday — the demo runs on the old queue; the flag stays off",
  "Recommendation: Wait until Friday, because the demo is the riskier day.",
  "",
  "Restating my question: should I turn the new queue on for everyone now, or wait until after Thursday's demo? Options are turn it on now, or wait until Friday. I will keep waiting for your answer and will not change the flag before then."
].join("\n");

test("a trailing 'Restating my question' paragraph is not part of the Recommendation", () => {
  const parsed = parseAgentSuppliedContext(RESTATING_REPLY);
  assert.equal(parsed.recommendation, "Wait until Friday, because the demo is the riskier day.");
  // Same when the agent restates without the lead-in words.
  const bare = parseAgentSuppliedContext(RESTATING_REPLY.replace("Restating my question: should", "Should"));
  assert.equal(bare.recommendation, "Wait until Friday, because the demo is the riskier day.");
  // A recommendation that wraps onto a second line is still one recommendation.
  const wrapped = parseAgentSuppliedContext("DECISION CONTEXT\nDecision: Ship?\nOptions:\n- ship — it ships\n- hold — nothing ships\nRecommendation: ship,\nbecause staging is green.");
  assert.equal(wrapped.recommendation, "ship, because staging is green.");
  // A labeled part written after the recommendation still counts.
  const late = parseAgentSuppliedContext("DECISION CONTEXT\nDecision: Ship?\nRecommendation: ship\n\nBlocked: needs the owner's approval");
  assert.equal(late.blocked, "needs the owner's approval");
});

test("the recommendation's end does not end the block: a heading with its text below, parts written after it, and a restated option list", () => {
  // A heading-style reply: the label on its own line, the sentence after a blank one.
  const heading = parseAgentSuppliedContext([
    "DECISION CONTEXT", "**Decision:** Ship today, or hold for the audit?", "**Options:**", "- Ship today — customers get the fix now", "- Hold — one more day of testing", "",
    "**Recommendation:**", "", "Ship today, the tests are green.", "", "So, which would you like?"
  ].join("\n"));
  assert.equal(heading.recommendation, "Ship today, the tests are green.");
  assert.equal(heading.decision, "Ship today, or hold for the audit?");

  // The recommendation first, some talk, then the decision and its options.
  const first = parseAgentSuppliedContext([
    "DECISION CONTEXT", "Recommendation: Ship today, the tests are green.", "", "For the record, here is the rest.", "",
    "Decision: Ship today, or hold for the audit?", "Options:", "- Ship today — customers get the fix now", "- Hold — one more day of testing"
  ].join("\n"));
  assert.equal(first.recommendation, "Ship today, the tests are green.", "the talk in between is not part of it");
  assert.equal(first.decision, "Ship today, or hold for the audit?");
  assert.deepEqual(first.options.map((o) => o.label), ["Ship today", "Hold"]);
  assert.equal(first.options[0].consequence, "customers get the fix now");

  // Options listed again where the agent restates its question are not added twice.
  const restated = parseAgentSuppliedContext([
    "DECISION CONTEXT", "Decision: Ship today, or hold for the audit?", "Options:", "- Ship today — customers get the fix now", "- Hold — one more day of testing",
    "Recommendation: Ship today.", "", "So, to be clear about what I need:", "Options:", "- Ship today", "- Hold"
  ].join("\n"));
  assert.deepEqual(restated.options.map((o) => o.label), ["Ship today", "Hold"]);
  assert.equal(restated.recommendation, "Ship today.");
});

test("the context request asks for the restatement under a heading the parser stops at", () => {
  const request = buildContextRequestMessage({ missing: ["goal"] });
  assert.match(request, /end your reply with a line "Original question:" followed by your original question and its options unchanged/);
  const reply = RESTATING_REPLY.replace("Restating my question:", "Original question:");
  assert.equal(parseAgentSuppliedContext(reply).recommendation, "Wait until Friday, because the demo is the riskier day.");
});

test("over-budget rendering keeps one line per part, each ending on a sentence, with Where it stands present", () => {
  const ctx = buildDecisionContext({
    question: { kind: "agent-ask", threadKey: "paseo:s.queue", title: "Import queue: turn it on?", options: ["turn it on now", "wait until Friday"] },
    sessionTitle: "Import queue move",
    recentMessages: [{ role: "user", text: "Move the import workers to the new queue" }, { role: "assistant", text: RESTATING_REPLY }]
  });
  const full = renderDecisionContext(ctx, { markdown: true });
  for (const budget of [full.length - 1, full.length - 120, full.length - 260]) {
    const text = renderDecisionContext(ctx, { markdown: true, compact: true, maxChars: budget, preserveDecision: true });
    assert.ok(text && text.length <= budget, `bounded at ${budget}`);
    const lines = text.split("\n");
    assert.match(lines[0], /^1\. \*\*Goal:\*\* /);
    assert.match(lines[1], /^2\. \*\*You asked the agent to:\*\* /);
    assert.match(lines[2], /^3\. \*\*Where it stands:\*\* /, "Where it stands is never dropped");
    assert.match(lines[3], /^4\. \*\*Decision now:\*\* Turn the new queue on for everyone now, or wait until after the demo\?/);
    for (const line of lines.slice(0, 3)) {
      assert.doesNotMatch(line, /…/, "no part is cut mid-sentence");
      assert.match(line, /[.!?)]$/, "each part ends on a whole sentence");
    }
    assert.match(text, /Turn it on now[\s\S]*Wait until Friday[\s\S]*Recommendation: Wait until Friday/, "part 4 is whole");
  }
  // A part with no sentence short enough says so instead of being cut.
  const long = "x".repeat(900);
  const big = buildDecisionContext({
    question: { kind: "agent-ask", title: "Pick a region?", options: ["us-east", "eu-west"] },
    recentMessages: [{ role: "user", text: `Move the database ${long}` }, { role: "assistant", text: `Blocked: needs your call on region ${long}. Pick a region?` }]
  });
  const cut = renderDecisionContext(big, { maxChars: 600 });
  assert.match(cut, /^3\. Where it stands: \(long; open the source to read it\)$/m);
  assert.doesNotMatch(cut, /x…/);
});

test("under budget too, a long Where it stands ends on a whole sentence in the compact form", () => {
  const sentences = [
    "Staging has matched production row for row on each of the last three nightly runs.",
    "The cutover script was rehearsed twice against a copy of last month's data and finished inside the window both times.",
    "What is left is the production switch itself, which needs a quiet hour and somebody on call for the rollback."
  ];
  const base = { askType: "decision", itemName: "Billing export", goal: "Move the nightly export to the new warehouse.", assignment: null, decision: "Cut over tonight?", options: [{ label: "Cut over", consequence: "The new export runs from tomorrow." }], groups: null, recommendation: null, sources: [], missing: [] };
  const status = sentences.join(" ");
  assert.ok(status.length > 220);
  const text = renderDecisionContext({ ...base, status }, { markdown: true, compact: true, maxChars: 1400, preserveDecision: true });
  assert.ok(text.length < 1400, "the whole item is inside its budget");
  const line = text.split("\n").find((entry) => entry.startsWith("3. "));
  assert.equal(line, `3. **Where it stands:** ${sentences.slice(0, 2).join(" ")}`, "whole sentences up to the compact length, never a cut one");
  assert.doesNotMatch(text, /…/);
  // A short status is untouched, and the full form still prints all of it.
  assert.match(renderDecisionContext({ ...base, status: sentences[0] }, { compact: true }), new RegExp(`^3\\. Where it stands: ${sentences[0].replace(/\./g, "\\.")}$`, "m"));
  assert.ok(renderDecisionContext({ ...base, status }, { markdown: true }).includes(status));
  // One sentence longer than the compact length is kept whole, not cut.
  const one = `${"The export job was moved step by step and every step was checked against the row counts of the old job ".repeat(3).trim()}.`;
  assert.ok(one.length > 220);
  assert.ok(renderDecisionContext({ ...base, status: `${one} Nothing else is pending.` }, { compact: true, maxChars: 1400 }).includes(`3. Where it stands: ${one}\n`));
});

test("the goal is not printed when it only repeats the item name, and a title ending in an ellipsis takes no second mark", () => {
  const base = { askType: "decision", assignment: null, status: "Waiting on the owner.", decision: "Merge it?", options: [{ label: "Merge", consequence: "It merges." }], groups: null, recommendation: null, sources: [], missing: [] };
  const repeated = renderDecisionContext({ ...base, itemName: "Pull all AI sessions into one list for the weekly review", goal: "Pull all AI sessions into one list for the weekly review." });
  assert.equal(repeated.split("\n")[0], "1. Goal: Pull all AI sessions into one list for the weekly review.");
  const distinct = renderDecisionContext({ ...base, itemName: "Session inventory", goal: "Pull all AI sessions into one list for the weekly review." });
  assert.equal(distinct.split("\n")[0], "1. Goal: Session inventory. Pull all AI sessions into one list for the weekly review.");
  const clipped = renderDecisionContext({ ...base, itemName: "Billing export: fix the refund double-count before the month-end re…", goal: "Finance closes on correct numbers." });
  assert.equal(clipped.split("\n")[0], "1. Goal: Billing export: fix the refund double-count before the month-end re… Finance closes on correct numbers.");
  assert.doesNotMatch(clipped, /…\./);
  const clippedAlone = renderDecisionContext({ ...base, itemName: "Billing export: fix the refund double-count before the month-end re…", goal: null });
  assert.equal(clippedAlone.split("\n")[0], "1. Goal: Billing export: fix the refund double-count before the month-end re…");
});

test("the hosted hub mirror honors a context hold and shows the four-part summary", async () => {
  const { RemoteFleetSupervisor } = await import("../src/fleet/remote.js");
  const outreach = fakeOutreach();
  outreach.list = () => [...outreach.items.values()];
  outreach.resolve = () => {};
  const base = { status: "open", createdAt: new Date().toISOString(), options: ["proceed", "hold"], kind: "agent-ask" };
  const questions = [
    { ...base, id: "fq_held000001", title: "Held ask", body: "Proceed?", contextRequest: { at: new Date().toISOString(), sent: true, missing: ["goal"] } },
    { ...base, id: "fq_ready00001", title: "Ready ask", body: "Proceed?", contextSnapshot: { recentMessages: [{ role: "user", text: "Ship the onboarding emails before Monday's launch" }, { role: "assistant", text: "Draft is verified in staging. Sending needs your approval. Send now, or hold?" }] } }
  ];
  const fake = { runtime: { outreach }, nodeId: "node1", pendingOutreachDecisions: new Set(), getState: () => ({ questions, preferences: null }) };
  RemoteFleetSupervisor.prototype.mirrorQuestions.call(fake);
  const posted = [...outreach.items.values()];
  assert.deepEqual(posted.map((i) => i.sourceRef.id), ["fq_ready00001"], "the held ask is not mirrored yet");
  assert.match(posted[0].summary, /^1\. Goal: Ship the onboarding emails/m);
  assert.match(posted[0].summary, /^4\. Decision now: Send now, or hold\?/m);
});

// Live bug, 2026-11-22: the Mac (a node paired to the main) posted "0 coding
// sessions are currently running across 0 unfinished goals" while the main's
// Active Work listed 5 unfinished OpenAGI goals. The node counted its own,
// empty Active Work store and rendered "unknown" as zero.
test("check-in counts: goals come from where they are tracked; unknown is never rendered as zero", async (t) => {
  const { writeNodeConfig } = await import("../src/cli-client.js");
  const makeSup = (dir) => new FleetSupervisor({
    dataDir: dir,
    runtime: { events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false } },
    deps: { now: () => NOW, listPaseoThreads: async () => [], fetchPrStates: async () => new Map() }
  });

  // A node paired to a main, with no goals tracked locally.
  const nodeDir = tempDir(t);
  writeNodeConfig({ remote: "http://100.64.0.1:43210", token: null, nodeToken: "node-token", nodeEnrollmentConfirmed: true }, nodeDir);
  const node = makeSup(nodeDir);
  const onNode = node.trackedGoalSummary();
  assert.equal(onNode.count, null);
  assert.equal(onNode.source, "main");
  assert.doesNotMatch(onNode.text, /: 0\b/, "a node never claims zero goals it does not track");
  assert.match(onNode.text, /tracked on the main/);

  // The machine that tracks the goals: 5 unverified OpenAGI goals, 0 running.
  const mainDir = tempDir(t);
  const main = makeSup(mainDir);
  for (const goal of ["Check-ins explain decisions", "Dictation survives pauses", "Voice mode slice 1", "Budget top-ups", "Paseo settings"]) {
    main.activeWork.trackWork({ project: "OpenAGI", goal, doneCriteria: "Verified live by Spencer" });
  }
  const items = main.activeWork.state.items;
  items[0].state = "blocked";
  items[1].awaitingFollowup = true;
  const onMain = main.trackedGoalSummary();
  assert.equal(onMain.source, "local");
  assert.equal(onMain.count, 5, "all 5 unverified goals are counted, including blocked and awaiting rollout");
  assert.equal(onMain.blocked, 1);
  assert.equal(onMain.awaiting, 1);
  assert.equal(onMain.text, "Unverified tracked goals: 5 (1 blocked, 1 awaiting rollout or verification)");
  assert.equal(main.runningSessionCount({ counts: { byState: { running: 0 } } }), 0, "zero running is a real zero");
  assert.equal(main.runningSessionCount(null), null, "no scan is unknown, not zero");

  // Counted over every tracked goal, not a 200-item display page.
  for (let i = 0; i < 200; i += 1) main.activeWork.trackWork({ project: "OpenAGI", goal: `Bulk goal ${i}`, doneCriteria: "done" });
  assert.equal(main.trackedGoalSummary().count, 205);

  // A failed Active Work read is unknown.
  main.activeWork.projectAllItems = () => { throw new Error("disk read failed"); };
  assert.equal(main.trackedGoalSummary().text, "Unverified tracked goals: unknown (Active Work could not be read)");
});

test("#348 review: a long agent context reply fills the card's brief decision and recommendation", () => {
  const pad = "Background detail. ".repeat(60);
  const reply = [
    "DECISION CONTEXT",
    `Goal: Spencer wants October's finance export corrected before close. ${pad}`,
    `Assigned: Fix the refund double-count and prove it on October data. ${pad}`,
    "Verified: October re-run matches Stripe to the cent.",
    "Blocked: Re-sending October's CSV to finance needs Spencer's approval.",
    "Decision: Re-send October to finance, or only fix November onward?",
    "Options:",
    "- proceed — October's CSV is regenerated and re-sent",
    "- hold — only November onward uses the fix",
    "Recommendation: Hold until finance authorizes reopening October."
  ].join("\n");
  assert.ok(reply.length > 1600);
  const question = { id: "fq_long000001", kind: "agent-ask", threadKey: "paseo:s.long", title: "Billing export: needs your call. Proceed?", body: "Proceed?", options: ["proceed", "hold"], status: "open", createdAt: new Date(NOW).toISOString() };
  const thread = { key: "paseo:s.long", title: "Billing export cleanup", lastAgentFull: reply, lastAgentText: reply.slice(-700), meta: { conversation: [{ role: "user", text: "Fix the billing export double-count" }, { role: "assistant", text: reply }] } };
  const card = buildSupervisorCard(question, { threadsByKey: new Map([[thread.key, thread]]), now: NOW });
  assert.equal(card.decisionContext.agentSupplied, true);
  assert.match(card.decisionContext.goal, /October's finance export/);
  assert.match(card.brief.decision, /^Re-send October to finance, or only fix November onward\?/);
  assert.equal(card.recommendation, "Hold until finance authorizes reopening October.");
});

test("#348 review: a context request that never reached the agent is retried after a backoff", async (t) => {
  const dir = tempDir(t);
  let nowMs = NOW;
  const attempts = [];
  let deliver = "blocked";
  const sup = new FleetSupervisor({
    dataDir: dir, runtime: { events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false } },
    deps: { now: () => nowMs, executor: { deliver: async (a) => { attempts.push(a.playbook); return { status: deliver, route: a.route, detail: deliver === "sent" ? "ok" : "agent busy" }; }, inFlight: () => [], whenIdle: async () => {} } }
  });
  const thread = { key: "paseo:srv.sess_r", kind: "paseo", id: "sess_r", title: "Retry case", agentStatus: "idle", archived: false, meta: { serverId: "srv" } };
  sup.knownThreads.set(thread.key, thread);
  const q = sup.store.upsertQuestion({ dedupeKey: "ask:r", kind: "agent-ask", threadKey: thread.key, title: "Go ahead?", options: ["go", "hold"] });
  const byKey = new Map([[thread.key, thread]]);
  await sup.gateDecisionContext(sup.store.question(q.id), { byKey, budgetLeft: 5, started: nowMs });
  assert.equal(sup.store.question(q.id).contextRequest.sent, false);
  nowMs += 5 * 60_000;
  await sup.gateDecisionContext(sup.store.question(q.id), { byKey, budgetLeft: 5, started: nowMs });
  assert.equal(attempts.length, 1, "no retry inside the backoff");
  deliver = "sent";
  nowMs += 31 * 60_000;
  await sup.gateDecisionContext(sup.store.question(q.id), { byKey, budgetLeft: 5, started: nowMs });
  assert.equal(attempts.length, 2, "retried after the backoff");
  assert.equal(sup.store.question(q.id).contextRequest.sent, true);
  assert.equal(sup.store.question(q.id).contextRequest.attempts, 2);
});

// Spencer's regression (2026-11-23): "Bob on calls launch" showed the Google
// sign-in text twice plus a contradictory unknown blocker. With his new
// update, "Where it stands" must read as one current status.
test("Where it stands: one current status for Bob on calls launch, details kept for drill-down", () => {
  const now = Date.parse("2026-11-23T06:00:00.000Z");
  const signIn1 = "---\n\nGoogle still reports **“You don’t have permission to view this page”** for `@buildbetterai`; the chat approval did not authenticate the YouTube account. I’m reopening the Google sign-in handoff now—please sign in to the account that owns the BuildBetter channel in that browser tab.";
  const signIn2 = "---\n\nGoogle still blocks the BuildBetter Studio channel with “You don’t have permission.” The browser is reopened at the Google sign-in page; sign in to the account that owns `@buildbetterai`, then reply **done**.";
  const question = {
    id: "fq_951599d71b744bf3", kind: "agent-ask", status: "open",
    threadKey: "paseo:srv_x.70428329-339b-4e56-bac3-4593096f3f06",
    title: "Bob on calls launch: sign in to YouTube",
    body: signIn2, options: ["sign in and done", "open thread"],
    reviewedAt: "2026-11-20T18:20:00.000Z",
    reviewReason: "The Bob on calls launch thread still requires owner Google sign-in; its latest agent message at 2026-11-20T18:15:13Z requests replying done afterward.",
    reviewBrief: {
      context: "Upload the BuildBetter Studio launch video to the channel owned by @buildbetterai.",
      whatChanged: "Upload is blocked because Google still denies access to the BuildBetter Studio channel. The browser is reopened at Google sign-in; the owner must authenticate the account owning @buildbetterai, then confirm done.",
      decision: "Sign in to the owning Google account and confirm, or leave the upload blocked.",
      recommendation: "Recommend: Sign in to the @buildbetterai owner account and reply done."
    }
  };
  const history = [
    { role: "user", text: "Make the Bob on calls launch video and upload it unlisted to @buildbetterai.", at: "2026-11-20T17:00:00.000Z" },
    { role: "user", text: "approved continue here", at: "2026-11-20T18:13:51.293Z" },
    { role: "assistant", text: signIn1, at: "2026-11-20T18:14:55.408Z" },
    { role: "assistant", text: signIn2, at: "2026-11-20T18:15:13.917Z" }
  ];
  const card = (messages) => buildSupervisorCard(question, {
    threadsByKey: new Map([[question.threadKey, { key: question.threadKey, title: "Bob on calls launch video", lastAgentFull: messages.at(-1).text, meta: { conversation: messages } }]]),
    now
  });

  // With the new update and the agent's reply to it.
  const updated = card([...history,
    { role: "user", text: "The video is ready. I'm signed in as @buildbetterai in Safari now.", at: "2026-11-23T05:50:00.000Z" },
    { role: "assistant", text: "Video ready. Checking whether Safari can access YouTube Studio as @buildbetterai.", at: "2026-11-23T05:51:00.000Z" }
  ]);
  assert.equal(updated.decisionContext.status, "Video ready. Checking whether Safari can access YouTube Studio as @buildbetterai.");
  assert.equal(updated.brief.whatChanged, updated.decisionContext.status, "the card shows the short status");
  assert.doesNotMatch(updated.decisionContext.text, /Supervisor review|Not recoverable|Google still|Verified:|Changed:|Blocked:/);
  assert.match(updated.brief.details, /Google still denies access/, "the earlier source detail stays in drill-down");

  // The owner's update before the agent has replied is the current state.
  const pending = card([...history, { role: "user", text: "The video is ready. I'm signed in as @buildbetterai in Safari now.", at: "2026-11-23T05:50:00.000Z" }]);
  assert.equal(pending.decisionContext.status, "You said: The video is ready. The agent hasn't replied yet.");

  // Without any update, the old blocker is shown once and as last known.
  const stale = card(history);
  assert.match(stale.decisionContext.status, /^Last known \(Nov 20\): /);
  assert.equal((stale.decisionContext.status.match(/Google still/g) ?? []).length, 1, "the duplicated sign-in text appears once");
  assert.ok(stale.decisionContext.status.length <= 300);
});

// Live 2026-11-23: the grouped "N stopped. Nudges can't get through. Nudge
// them?" card took its first member's chat and goal ("🧭 Make Bob Useful…")
// and sat in Needs You asking for Done. Delivery recovery is the
// Supervisor's job: the card names the group and is not an owner decision.
test("a grouped delivery card names the group, borrows no member's context, and needs no Done", async () => {
  const { buildSupervisorDeck } = await import("../src/fleet/cards.js");
  const bob = { key: "paseo:srv_x.92b67cef", title: "🧭 Make Bob Useful, Actionable, and Habit-Forming", lastAgentFull: "[System Error] You've hit your usage limit.", meta: { conversation: [{ role: "user", text: "Make Bob useful, actionable and habit-forming for every customer" }] } };
  const ios = { key: "paseo:srv_x.305dfb97", title: "iOS Native App", meta: {} };
  const group = {
    id: "fq_group000001", kind: "deliver", status: "open", dedupeKey: "deliver:group", threadKey: null,
    threadKeys: [bob.key, ios.key], title: "2 stopped. Nudges can't get through. Nudge them?",
    body: "Sends keep failing: Make Bob Useful, iOS Native App.", options: ["done", "skip"], createdAt: new Date(NOW).toISOString(),
    // Every member's failure delivered nothing: the Supervisor resumes them itself (#432).
    meta: { deliveryUncertain: "false" }
  };
  const threadsByKey = new Map([[bob.key, bob], [ios.key, ios]]);
  const card = buildSupervisorCard(group, { threadsByKey, now: NOW, activeGoalResolver: () => ({ goal: "Bob goal that belongs to one member" }) });
  assert.equal(card.askType, "session_error");
  assert.equal(card.needsYou, false, "routine delivery recovery never waits on Done");
  assert.equal(card.decisionContext.itemName, "2 sessions: 🧭 Make Bob Useful, Actionable, and…, iOS Native App");
  assert.doesNotMatch(card.decisionContext.goal ?? "", /Bob goal|habit-forming for every customer/i, "no member's goal or chat stands in for the group");
  const deck = buildSupervisorDeck({ questions: [group], preferences: null }, { threadsByKey, now: NOW });
  assert.ok(!deck.cards.some((c) => c.questionId === group.id && c.needsYou !== false), "not in Needs You");
  // A member whose send may have landed: only the owner resumes it.
  const unsure = buildSupervisorCard({ ...group, id: "fq_group000002", meta: { deliveryUncertain: "true" } }, { threadsByKey, now: NOW });
  assert.equal(unsure.needsYou, true);
});

test("context requests: at most one per session per cooldown, whatever new question ids appear", async (t) => {
  const dir = tempDir(t);
  let nowMs = NOW;
  const sent = [];
  const sup = new FleetSupervisor({
    dataDir: dir, runtime: { events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false } },
    deps: { now: () => nowMs, executor: { deliver: async (a) => { sent.push(a.playbook); return { status: "sent", route: a.route, detail: "ok" }; }, inFlight: () => [], whenIdle: async () => {} } }
  });
  const thread = { key: "paseo:srv.sess_loop", kind: "paseo", id: "sess_loop", title: "Loop case", agentStatus: "idle", archived: false, meta: { serverId: "srv" } };
  sup.knownThreads.set(thread.key, thread);
  const byKey = new Map([[thread.key, thread]]);
  // The agent restates its ask each time, so each is a new question id.
  for (let i = 0; i < 4; i += 1) {
    const q = sup.store.upsertQuestion({ dedupeKey: `ask:loop:${i}`, kind: "agent-ask", threadKey: thread.key, title: `Go ahead? (${i})`, options: ["go", "hold"] });
    await sup.gateDecisionContext(sup.store.question(q.id), { byKey, budgetLeft: 5, started: nowMs });
    nowMs += 10 * 60_000;
  }
  assert.equal(sent.filter((p) => p === "context-request").length, 1, "one request inside the cooldown");
  nowMs += 6 * 60 * 60_000;
  const later = sup.store.upsertQuestion({ dedupeKey: "ask:loop:later", kind: "agent-ask", threadKey: thread.key, title: "Go ahead? (later)", options: ["go", "hold"] });
  await sup.gateDecisionContext(sup.store.question(later.id), { byKey, budgetLeft: 5, started: nowMs });
  assert.equal(sent.filter((p) => p === "context-request").length, 2, "allowed again after the cooldown");
});

test("plain-English command, deploy/hold, bundled options, and visual-proof links surface clearly in decision context", async () => {
  const { describeCommandPlainEnglish } = await import("../src/fleet/decision-context.js");
  assert.match(
    describeCommandPlainEnglish("sed -n '1,120p' /home/dev/.openagi/.env | sed -E 's/(.*)=.*/\\1=<redacted>/' ; tr '\\0' '\\n' </proc/27862/cmdline"),
    /Reads variable names from \.env.*redacted/i
  );
  assert.match(
    describeCommandPlainEnglish("kubectl --context arn:aws:eks:us-east-1:123:cluster/production -n buildbetter exec hasura-123 -- echo hi"),
    /production Kubernetes pod/i
  );
  assert.match(
    describeCommandPlainEnglish("gh workflow run testing.yml --ref main -f force_full_build=true"),
    /GitHub Actions workflow "testing\.yml" on main/i
  );
  const ctx = buildDecisionContext({
    question: {
      id: "fq_bundle",
      kind: "agent-ask",
      title: "bilbao workspace: approve host remediation?",
      body: "Recommendation: Approve all three with 0a828c59 (stop bb-pr11087 to free a preview slot, run safe verification-cache cleanup on BuildBot2, and recover missing git objects). Preview: https://app-staging.buildbetter.app/reports/1234",
      options: ["approve all three", "Deploy & QA", "Hold for QA"]
    }
  });
  const allThree = ctx.options.find((o) => /approve all three/i.test(o.label));
  const deployOpt = ctx.options.find((o) => /deploy & qa/i.test(o.label));
  const holdOpt = ctx.options.find((o) => /hold for qa/i.test(o.label));
  assert.match(allThree?.consequence ?? "", /stop bb-pr11087/i);
  assert.match(deployOpt?.consequence ?? "", /Deploys/i);
  assert.match(holdOpt?.consequence ?? "", /without deploying/i);
  assert.ok(ctx.sources.some((s) => s.url === "https://app-staging.buildbetter.app/reports/1234"), "surfaces staging/visual proof URL in sources");
});


test("CodexBash permission context surfaces Why, What it does, Scope, and Allow & Full Access gating", async () => {
  const { classifyPermissionScope } = await import("../src/fleet/decision-context.js");
  const { decideThread } = await import("../src/fleet/policy.js");

  const routineCtx = buildDecisionContext({
    question: {
      kind: "prompt",
      title: "AI-SEO #18: allow CodexBash?",
      options: ["Allow", "Allow & Full Access", "Deny", "later"]
    },
    activeGoal: { goal: "Address PR #18 review feedback on competitive SEO boards" },
    permission: {
      toolName: "CodexBash",
      command: "rm -rf /tmp/ai-seo-pr18-fix && git worktree add /tmp/ai-seo-pr18-fix feedback-boards-competitive-seo",
      description: "May I create a temporary branch worktree to apply the review fix without disturbing your main checkout?",
      cwd: "/home/dev/conductor/repos/AI-SEO"
    }
  });
  assert.match(routineCtx.blocked, /Why: May I create a temporary branch worktree/i);
  assert.match(routineCtx.blocked, /What it does: Resets a temporary folder in \/tmp/i);
  assert.match(routineCtx.blocked, /Scope: .*does not alter your main checkout/i);
  const fullAccessOpt = routineCtx.options.find((o) => o.label === "Allow & Full Access");
  assert.ok(fullAccessOpt, "Allow & Full Access option should be present");
  assert.match(fullAccessOpt.consequence, /switches this agent to Full Access/i);

  const prodScope = classifyPermissionScope(
    "kubectl --context arn:aws:eks:us-east-1:123:cluster/production -n buildbetter exec hasura-123 -- env | cut -d= -f1 | sort",
    "/home/dev/buildbetter"
  );
  assert.equal(prodScope.isHighRisk, true);
  assert.match(prodScope.blastRadius, /strips values/i);

  // Verify policy.js offers "Allow & Full Access" for routine commands on auto-mode Codex
  // and withholds it for high-risk production kubectl / gh workflow commands.
  const baseThread = {
    key: "paseo:srv_1.agent-1",
    kind: "paseo",
    title: "AI-SEO PR #18",
    repo: "Spshulem/AI-SEO",
    agentStatus: "waiting",
    meta: {
      provider: "codex",
      paseoModeId: "auto",
      paseoAvailableModes: [{ id: "auto", label: "Default" }, { id: "full-access", label: "Full Access" }],
      blockedOnOwner: true
    }
  };
  const routineIntent = decideThread(
    { state: "needs-human", ask: {} },
    {
      ...baseThread,
      meta: {
        ...baseThread.meta,
        pendingPermission: {
          id: "perm-1",
          name: "CodexBash",
          description: "List matching Playwright tests.",
          command: "pnpm exec playwright test --list --grep stage",
          cwd: "/home/dev/buildbetter"
        }
      }
    },
    { mode: "auto", limits: { bodyMax: 280 } }
  );
  assert.ok(routineIntent.question.options.includes("Allow & Full Access"), "routine CodexBash should offer Allow & Full Access");
  assert.equal(routineIntent.question.meta.paseoFullAccessModeId, "full-access");

  const prodIntent = decideThread(
    { state: "needs-human", ask: {} },
    {
      ...baseThread,
      meta: {
        ...baseThread.meta,
        pendingPermission: {
          id: "perm-2",
          name: "CodexBash",
          description: "Inspect production Hasura env keys.",
          command: "kubectl --context prod -n buildbetter exec hasura-1 -- env | cut -d= -f1",
          cwd: "/home/dev/buildbetter"
        }
      }
    },
    { mode: "auto", limits: { bodyMax: 280 } }
  );
  assert.equal(prodIntent.question.options.includes("Allow & Full Access"), false, "production kubectl exec must NOT offer Allow & Full Access");
});
