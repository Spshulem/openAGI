import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FleetSupervisor, supervisorRuleDelivery } from "../src/fleet/supervisor.js";
import { ANSWER_ACTORS, FleetStore, answerActorForInitiator } from "../src/fleet/store.js";
import { OwnerPrecedentStore, isUnattributedAnswerPrecedent } from "../src/fleet/precedent-memory.js";
import { SAFE_SLICES, autoSliceAnswer, classifyQuestionSlice, pickAffirmativeOption } from "../src/fleet/preferences.js";
import { resolveFleetConfig, stripCharterHeader } from "../src/fleet/contracts.js";
import { createExecutor } from "../src/fleet/executor.js";
import { deliverPaseo } from "../src/fleet/paseo-delivery.js";
import { paseoThread } from "../src/fleet/sources/paseo.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ownerPrincipal } from "../src/owner-authority.js";

// 2026-12-16: the Supervisor's automatic routine-slice rule answered six
// asks on one machine and delivered each as "Owner answer: <button>.
// Continue with that." Four were cards a model had just raised for the owner
// ("Needs your decision", buttons written by code); one said yes to a hosted
// test service that needed an access grant. Agents took them as the owner
// clearing a host and approving work. A closed question recorded no actor,
// so every one of them could also become an 'Owner answered "..."' precedent.

const FIXTURE = JSON.parse(fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "supervisor-auto-answers-2026-12-16.json"), "utf8"));
const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const CHARTER_HEADER = "[Project Charter: Docs Site (milestone_ship)]\nGoal: Ship the new docs site\nStrategy: Small reviewed PRs\nApproval gates: Merges; production deploys";

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A supervisor whose sends are captured instead of delivered (the scan path).
function scanSupervisor(t) {
  const dir = tmpDir(t, "answer-attr-scan-");
  const sup = new FleetSupervisor({ dataDir: dir, runtime: { events: { emit() {} } } });
  t.after(() => sup.stop?.());
  const deliveries = [];
  sup._executor = { deliver: async (payload) => { deliveries.push(payload); return { status: "sent", route: payload.route ?? "paseo-send", detail: "Delivered" }; } };
  return { dir, sup, deliveries };
}

function scanThread(key) {
  return { key, kind: "paseo", title: "Worker", workspace: "acme-app", agentStatus: "idle", state: "needs-human", route: "paseo-send" };
}

async function scanAsk(sup, question, { started = Date.now() } = {}) {
  const thread = scanThread(question.threadKey);
  sup.lastThreads.set(thread.key, thread);
  await sup.setMode("auto");
  await sup.act([{ action: "ask-user", threadKey: thread.key, playbook: null, question }], {
    mode: "auto", byKey: new Map([[thread.key, thread]]), manager: null, started, config: sup.config, items: [{ thread }], skipReview: true
  });
  return sup.store.state.questions.find((q) => q.dedupeKey === question.dedupeKey) ?? null;
}

// A supervisor with the real executor and Paseo delivery over a fake Paseo
// host: what is typed to the agent and what is journaled are the real thing.
// agent: more of the scanned agent (an open question card). permissionAnswers:
// what the host was told to answer an open card with.
function liveSupervisor(t, { agent = {} } = {}) {
  const dir = tmpDir(t, "answer-attr-live-");
  const scanned = { id: "agent_one", status: "idle", updatedAt: "2026-12-16T11:40:00Z", cwd: "/work/acme-app", workspaceId: "ws_1", title: "acme-app workspace", provider: "claude", ...agent };
  const sent = [];
  const permissionAnswers = [];
  const ref = {
    refresh: async () => {},
    current: () => scanned,
    send: async (text, options) => { sent.push({ text, options }); },
    timeline: { refetch: async () => ({ agent: scanned, entries: sent.length ? [
      { item: { type: "user_message", messageId: sent.at(-1).options.messageId }, turnId: "turn-1", seqEnd: 1 },
      { item: { type: "assistant_message", text: "On it." }, turnId: "turn-1", seqStart: 2 }
    ] : [] }) }
  };
  const client = { connect: async () => {}, close: async () => {}, hosts: { list: async () => ({ self: { serverId: "srv_1" }, hosts: [] }) }, agents: { ref: () => ref },
    respondToPermission: async (_agentId, requestId, response) => { permissionAnswers.push({ requestId, response }); } };
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true } },
    deps: { now: () => NOW }
  });
  t.after(() => sup.stop?.());
  sup.deps.executor = createExecutor({ config: sup.config, store: sup.store, paseoDelivery: (args) => deliverPaseo({ ...args, factory: () => client }) });
  const thread = paseoThread(scanned, "srv_1");
  sup.lastThreads.set(thread.key, thread);
  let n = 0;
  const ask = (fields = {}) => {
    n += 1;
    return sup.store.upsertQuestion({
      dedupeKey: `ask:acme:lint:${n}`, kind: "agent-ask", threadKey: thread.key,
      title: `acme-app workspace: re-run the failing lint check (${n})?`, body: "The lint check failed on a formatting rule. Re-run it after the fix?", options: ["yes", "no"], ...fields
    });
  };
  return { dir, sup, thread, sent, permissionAnswers, ask, route: createFleetRoute({ supervisor: sup }) };
}

// An agent paused on its own question card (AskUserQuestion), and the fleet
// question a scan raises for it.
const QUESTION_CARD = { id: "perm-rerun", kind: "question", name: "AskUserQuestion",
  input: { questions: [{ header: "Rerun", question: "Re-run the failing unit tests in scope?", options: [{ label: "yes" }, { label: "no" }] }] } };

function cardAsk(threadKey, fields = {}) {
  return {
    dedupeKey: `card:${threadKey}:perm-rerun:0`, kind: "agent-card", threadKey,
    title: "acme-app workspace: Rerun", body: "Re-run the failing unit tests in scope?\n1. yes\n2. no", options: ["yes", "no", "Dismiss"],
    meta: { app: "paseo", cardId: "perm-rerun", labels: ["yes", "no"], paseoPermissionId: "perm-rerun" },
    agentAskedAt: "2026-12-16T11:40:00Z", ...fields
  };
}

// A scan may also ask the agent for missing context before a card reaches
// the owner; only a send that carries an answer counts here.
const answersSent = (deliveries) => deliveries.filter((d) => d.playbook === "owner-answer");
const post = (route, p, body, options = {}) => route("POST", p, new URL(`http://localhost${p}`), async () => body, options);
const answerRows = (sup) => sup.store.actions(50).filter((a) => a.playbook === "owner-answer");
const ownerPrecedents = (sup) => sup.precedentMemory.list({ includeUnattributed: true, limit: 500 }).filter((p) => !p.builtIn && /^Owner (?:answered|directive)/.test(p.ownerRule ?? ""));
const sliceApprovals = (sup) => sup.store.preferences().streaks?.slices?.in_scope_test_fix?.approvals ?? 0;

test("a closed question records who answered it; an unnamed actor stays unknown and a reopen clears it", (t) => {
  const store = new FleetStore({ dir: tmpDir(t, "answer-attr-store-") });
  assert.deepEqual([...ANSWER_ACTORS], ["owner", "supervisor-rule", "supervisor-chat", "system"]);
  const open = (key) => store.upsertQuestion({ dedupeKey: key, kind: "agent-ask", threadKey: "paseo:srv.a", title: `Question ${key} for the store`, options: ["yes", "no"] });

  for (const by of ANSWER_ACTORS) {
    const closed = store.answerQuestion(open(`named:${by}`).id, "yes", { by, via: "auto-slice:in_scope_test_fix" });
    assert.equal(closed.answeredBy, by);
    assert.equal(closed.answeredVia, "auto-slice:in_scope_test_fix");
  }
  // A caller that names nobody, or something that is not an actor, is never read as the owner.
  assert.equal(store.answerQuestion(open("unnamed").id, "yes").answeredBy, null);
  const bogus = store.answerQuestion(open("bogus").id, "yes", { by: "the owner, honest", via: "api-token" });
  assert.equal(bogus.answeredBy, null);
  assert.equal(bogus.answeredVia, "api-token", "what the caller called itself is kept for the audit");

  // An answer kept until it can be typed carries its actor too.
  const queued = store.queueAnswer(open("queued").id, "yes", "Owner answer: yes. Continue with that.", { actor: { by: "owner", via: "ui" } });
  assert.equal(queued.answeredBy, "owner");
  assert.ok(queued.pendingDelivery);

  // Put back (its delivery failed): the next answer may come from someone else.
  const reopened = store.reopenQuestion(queued.id);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.answeredBy, null);
  assert.equal(reopened.answeredVia, null);
  assert.equal(store.answerQuestion(queued.id, "yes", { by: "supervisor-chat", via: "fleet_answer_question" }).answeredBy, "supervisor-chat");

  // The server-verified initiator of a card or HTTP action.
  assert.deepEqual(answerActorForInitiator("owner", "ui"), { by: "owner", via: "ui" });
  assert.deepEqual(answerActorForInitiator(null), { by: "owner", via: null }, "an in-process owner surface names nobody");
  assert.deepEqual(answerActorForInitiator("session:chat_1"), { by: "supervisor-chat", via: "session:chat_1" });
  assert.deepEqual(answerActorForInitiator("agent:worker_1"), { by: "supervisor-chat", via: "agent:worker_1" });
  for (const unverified of ["api-token", "api-client", "client:curl", "node:mac_1", "remote-node"]) {
    assert.deepEqual(answerActorForInitiator(unverified), { by: null, via: unverified }, `${unverified} is not shown to be the owner`);
  }
});

test("none of the six automatic answers of 2026-12-16 would be given again", () => {
  assert.equal(FIXTURE.cases.length, 6);
  for (const entry of FIXTURE.cases) {
    const q = entry.question;
    const text = [q.title, q.body, q.askContext].join("\n");
    // What made the old rule answer: the keyword pattern filed it under a
    // routine slice, and an affirmative button was there to press.
    assert.ok(SAFE_SLICES[entry.recordedSlice].pattern.test(text), `${entry.id}: the slice pattern still matches`);
    assert.equal(pickAffirmativeOption(q.options), entry.sentAnswer, `${entry.id}: the button the old rule pressed`);

    const now = autoSliceAnswer(q, FIXTURE.preferences);
    assert.equal(now.choice, null, `${entry.id}: not answered automatically`);
    if (entry.modelVote) {
      assert.equal(q.askedBy, "judge");
      assert.equal(now.reason, "raised by a model vote that the owner is needed", entry.id);
    }
  }
  const byId = Object.fromEntries(FIXTURE.cases.map((entry) => [entry.id, entry.question]));
  // The hosted test service ask: no longer a routine slice at all (an access
  // grant, a hosted runner), whoever wrote its buttons.
  assert.equal(classifyQuestionSlice(byId["c3-hosted-test-service-access"]), null);
  assert.equal(classifyQuestionSlice({ ...byId["c3-hosted-test-service-access"], meta: { agentOptions: "true" } }), null);
  // The closest to routine: still a routine slice, but its "yes" was written
  // by the policy under a prose ask, not offered by the agent.
  assert.equal(classifyQuestionSlice(byId["c6-two-small-fixes-plus-browser-step"]), "in_scope_test_fix");
  assert.equal(autoSliceAnswer(byId["c6-two-small-fixes-plus-browser-step"], FIXTURE.preferences).reason, "no affirmative option offered by the agent");
});

test("spend and access asks are never a routine slice", () => {
  const ask = (body) => ({ kind: "agent-card", title: "Re-run the failing unit tests?", body, options: ["yes", "no"], meta: { labels: ["yes", "no"] } });
  assert.equal(classifyQuestionSlice(ask("The unit test suite flaked once.")), "in_scope_test_fix", "control: a plain test re-run is routine");
  for (const body of [
    "Run the unit tests on the paid CI tier?",
    "Re-running the test suite will spend about 400 credits.",
    "The failing tests need a larger runner at $0.08 per minute.",
    "Buy a subscription so the lint job can run?",
    "This needs runner access for this branch from you.",
    "Can you grant me access to the test bucket so the unit tests can run?",
    "Run the typecheck on a hosted runner instead?"
  ]) assert.equal(classifyQuestionSlice(ask(body)), null, body);
});

test("a scan does not answer any of the six live cases; each card stays open for the owner", async (t) => {
  for (const entry of FIXTURE.cases) {
    const { sup, deliveries } = scanSupervisor(t);
    const stored = await scanAsk(sup, { ...entry.question, agentAskedAt: new Date(Date.now() - 60_000).toISOString() });
    assert.equal(answersSent(deliveries).length, 0, `${entry.id}: no answer is sent to the agent`);
    assert.equal(stored?.status, "open", `${entry.id}: the card stays open`);
    assert.equal(sup.store.preferences().autonomousActions.length, 0, entry.id);
  }
});

test("a card a model raised for the owner is never answered by the automatic rule, whatever its buttons", async (t) => {
  const routine = {
    kind: "agent-ask", threadKey: "paseo:srv.judge", title: "acme-app #7: Needs your decision",
    body: "The unit tests failed once on a flaky shard.", options: ["continue", "open thread"],
    // Even with buttons marked as the agent's own, the vote stands.
    meta: { agentOptions: "true" }, agentAskedAt: new Date(Date.now() - 60_000).toISOString()
  };

  const raised = scanSupervisor(t);
  const kept = await scanAsk(raised.sup, { ...routine, dedupeKey: "judge:paseo:srv.judge:1", askedBy: "judge" });
  assert.equal(answersSent(raised.deliveries).length, 0);
  assert.equal(kept.status, "open");

  // Three of the live answers came 69-84 seconds after the vote, on a later
  // scan that raised the same card again.
  await scanAsk(raised.sup, { ...routine, dedupeKey: "judge:paseo:srv.judge:1", askedBy: "judge" });
  assert.equal(answersSent(raised.deliveries).length, 0, "nor on the scans after");
  assert.equal(raised.sup.store.question(kept.id).status, "open");

  // Control: the same ask the agent raised itself, with its own buttons, is answered.
  const own = scanSupervisor(t);
  const answered = await scanAsk(own.sup, { ...routine, dedupeKey: "ask:paseo:srv.judge:1" });
  assert.equal(answersSent(own.deliveries).length, 1);
  assert.equal(answered.status, "answered");
  assert.equal(answered.answer, "continue");
});

test("the automatic reply says it is the Supervisor's, is recorded as the Supervisor's, and teaches nothing about the owner", async (t) => {
  const { dir, sup, deliveries } = scanSupervisor(t);
  const stored = await scanAsk(sup, {
    dedupeKey: "card:paseo:srv.safe:aq-1", kind: "agent-card", threadKey: "paseo:srv.safe",
    title: "Re-run failing unit tests in scope?", body: "Unit test flake in test suite.", options: ["yes", "no"],
    meta: { app: "paseo", cardId: "aq-1", labels: ["yes", "no"] }
  });

  assert.equal(deliveries.length, 1);
  const [sent] = deliveries;
  assert.doesNotMatch(sent.message, /owner answer/i);
  assert.match(sent.message, /^Supervisor automatic reply: yes\./);
  assert.match(sent.message, /the Supervisor answering on its own under the owner's standing setting for routine "In-scope test & lint fixes" items/);
  assert.match(sent.message, /the owner has not personally answered/);
  assert.match(sent.message, /"Blocked on:"/, "the agent is told how to hand a real decision back");
  // The choice still goes along (it picks a permission prompt's button); what
  // an open question card is answered with is checked on the real delivery below.
  assert.equal(sent.ownerChoice, "yes");
  assert.deepEqual(sent.actor, { by: "supervisor-rule", via: "auto-slice:in_scope_test_fix" });

  assert.equal(stored.status, "answered");
  assert.equal(stored.answer, "yes");
  assert.equal(stored.answeredBy, "supervisor-rule");
  assert.equal(stored.answeredVia, "auto-slice:in_scope_test_fix");

  const row = sup.store.actions(20).find((a) => a.playbook === "auto-slice:in_scope_test_fix");
  assert.equal(row.answeredBy, "supervisor-rule");
  assert.equal(row.answeredVia, "auto-slice:in_scope_test_fix");
  assert.equal(row.questionId, stored.id);
  const journal = fs.readFileSync(path.join(sup.store.dir, "actions.jsonl"), "utf8");
  assert.match(journal, /"answeredBy":"supervisor-rule"/, "the action log on disk says who answered");

  // Not an owner approval of the slice, and not an owner precedent: now, or
  // when the next start backfills precedents from answered questions.
  assert.equal(sliceApprovals(sup), 0);
  assert.deepEqual(ownerPrecedents(sup), []);
  const restarted = new FleetSupervisor({ dataDir: dir, runtime: { events: { emit() {} } } });
  t.after(() => restarted.stop?.());
  assert.deepEqual(ownerPrecedents(restarted), []);
});

test("supervisorRuleDelivery never reads as the owner's answer", () => {
  const text = supervisorRuleDelivery("continue", "the standing precedent rule prec_idle_continue for asks like this");
  assert.doesNotMatch(text, /owner answer|owner says/i);
  assert.match(text, /^Supervisor automatic reply: continue\./);
  assert.match(text, /prec_idle_continue/);
  assert.match(text, /the owner has not personally answered/);
});

test("an answer a precedent rule gives is sent and recorded as the Supervisor's", async (t) => {
  const { sup, deliveries } = scanSupervisor(t);
  // The rule itself is not under test: it matches, and the send path is.
  sup.precedentMemory.evaluateCandidate = async () => ({
    matched: true, source: "deterministic-idle-continue", precedentId: "prec_idle_continue", confidence: 0.94,
    action: "answer", answer: "continue verification", summary: "Auto-continued a routine idle-report ask"
  });
  const stored = await scanAsk(sup, {
    dedupeKey: "ask:paseo:srv.prec:1", kind: "agent-ask", threadKey: "paseo:srv.prec",
    title: "acme-app #9: carry on with the hosted verification?", body: "Focused checks pass; the hosted verification was incomplete.",
    options: ["continue verification", "open thread"], agentAskedAt: new Date(Date.now() - 60_000).toISOString()
  });
  assert.equal(deliveries.length, 1);
  assert.doesNotMatch(deliveries[0].message, /owner answer/i);
  assert.match(deliveries[0].message, /^Supervisor automatic reply: continue verification\./);
  assert.match(deliveries[0].message, /standing precedent rule prec_idle_continue/);
  assert.equal(deliveries[0].ownerChoice, "continue verification");
  assert.deepEqual(deliveries[0].actor, { by: "supervisor-rule", via: "precedent:prec_idle_continue" });
  assert.equal(stored.status, "answered");
  assert.equal(stored.answeredBy, "supervisor-rule");
  assert.equal(stored.answeredVia, "precedent:prec_idle_continue");
  const row = sup.store.actions(20).find((a) => a.playbook === "precedent:prec_idle_continue");
  assert.equal(row.answeredBy, "supervisor-rule");
  assert.deepEqual(ownerPrecedents(sup), []);
});

// Stub executors above capture the message, which a question card never
// gets: the real delivery answers the card itself. These run that delivery.
test("an automatic answer to an open question card puts the disclosure in the answer the agent reads", async (t) => {
  const scan = (ctx, question) => ctx.sup.act([{ action: "ask-user", threadKey: ctx.thread.key, playbook: null, question }], {
    mode: "auto", byKey: new Map([[ctx.thread.key, ctx.thread]]), manager: null, started: NOW, config: ctx.sup.config, items: [{ thread: ctx.thread }], skipReview: true
  });
  const answerValue = (ctx) => {
    assert.equal(ctx.permissionAnswers.length, 1, "the card was answered once");
    assert.equal(ctx.sent.length, 0, "the card is answered in place; nothing else is typed");
    const [{ requestId, response }] = ctx.permissionAnswers;
    assert.equal(response.behavior, "allow");
    return { requestId, value: Object.values(response.updatedInput.answers)[0], headers: Object.keys(response.updatedInput.answers) };
  };

  // The routine-slice rule.
  const sliced = liveSupervisor(t, { agent: { pendingPermissions: [QUESTION_CARD] } });
  await scan(sliced, cardAsk(sliced.thread.key));
  const bySlice = answerValue(sliced);
  assert.equal(bySlice.requestId, "perm-rerun");
  assert.deepEqual(bySlice.headers, ["Rerun"]);
  assert.notEqual(bySlice.value, "yes", "never the bare choice, which reads as the user's own pick");
  assert.match(bySlice.value, /^Supervisor automatic reply: yes\./);
  assert.match(bySlice.value, /the owner's standing setting for routine "In-scope test & lint fixes" items/);
  assert.match(bySlice.value, /the owner has not personally answered/);
  assert.doesNotMatch(bySlice.value, /owner answer/i);
  const closed = sliced.sup.store.state.questions.find((q) => q.kind === "agent-card");
  assert.equal(closed.status, "answered");
  assert.equal(closed.answer, "yes");
  assert.equal(closed.answeredBy, "supervisor-rule");
  assert.equal(answerRows(sliced.sup)[0].answeredBy, "supervisor-rule");

  // A precedent rule's answer to a card takes the same road.
  const verifyCard = { id: "perm-verify", kind: "question", name: "AskUserQuestion",
    input: { questions: [{ header: "Verify", question: "Carry on with the hosted verification?", options: [{ label: "continue verification" }, { label: "stop" }] }] } };
  const ruled = liveSupervisor(t, { agent: { pendingPermissions: [verifyCard] } });
  ruled.sup.precedentMemory.evaluateCandidate = async () => ({
    matched: true, source: "deterministic-idle-continue", precedentId: "prec_idle_continue", confidence: 0.94,
    action: "answer", answer: "continue verification", summary: "Auto-continued a routine idle-report ask"
  });
  await scan(ruled, cardAsk(ruled.thread.key, {
    dedupeKey: `card:${ruled.thread.key}:perm-verify:0`, title: "acme-app workspace: Verify", body: "Carry on with the hosted verification?\n1. continue verification\n2. stop",
    options: ["continue verification", "stop", "Dismiss"], meta: { app: "paseo", cardId: "perm-verify", labels: ["continue verification", "stop"], paseoPermissionId: "perm-verify" }
  }));
  const byPrecedent = answerValue(ruled);
  assert.equal(byPrecedent.requestId, "perm-verify");
  assert.match(byPrecedent.value, /^Supervisor automatic reply: continue verification\./);
  assert.match(byPrecedent.value, /standing precedent rule prec_idle_continue/);
  assert.match(byPrecedent.value, /the owner has not personally answered/);
  assert.equal(ruled.sup.store.state.questions.find((q) => q.kind === "agent-card").answeredBy, "supervisor-rule");

  // Control: the owner's own tap on the same card is the bare choice, as before.
  const owned = liveSupervisor(t, { agent: { pendingPermissions: [QUESTION_CARD] } });
  const card = owned.sup.store.upsertQuestion(cardAsk(owned.thread.key));
  const tapped = await owned.sup.answerQuestion(card.id, "yes");
  assert.equal(tapped.delivery.status, "sent");
  assert.equal(answerValue(owned).value, "yes");
  assert.equal(owned.sup.store.question(card.id).answeredBy, "owner");
});

test("a chat-turn answer that ran on a standing auto-approval tells the agent it is the Supervisor's own", async (t) => {
  const scheduledTools = (ctx) => {
    ctx.sup.updatePreferences({ autoApproveCategories: { session_messaging: "auto" } });
    const tools = new ToolRegistry();
    tools.bindPendingActions(new PendingActionStore({ dir: path.join(ctx.dir, "pending"), now: () => NOW }));
    registerFleetTools(tools, ctx.sup);
    // An owner-created scheduled run: nobody is there to approve the call.
    const run = { sessionId: "cron:morning-sweep", origin: "cron", scheduledJobId: "job_morning", scheduledJobName: "Morning sweep", ownerSchedule: true, runtime: { fleetSupervisor: ctx.sup } };
    return (name, args) => tools.invoke(name, args, run);
  };

  const ctx = liveSupervisor(t);
  const invoke = scheduledTools(ctx);
  const question = ctx.ask();
  const out = await invoke("fleet_answer_question", { questionId: question.id, answer: "yes" });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.result.questionStatus, "answered");
  const typed = ctx.sent.at(-1).text;
  assert.doesNotMatch(typed, /owner answer/i);
  assert.match(typed, /Supervisor automatic reply: yes\./);
  assert.match(typed, /the owner's standing auto-approval setting "session_messaging", in a Supervisor chat turn/);
  assert.match(typed, /the owner has not personally answered/);
  const stored = ctx.sup.store.question(question.id);
  assert.equal(stored.answeredBy, "supervisor-chat");
  assert.equal(stored.answeredVia, "fleet_answer_question (owner:schedule:category:session_messaging)");
  assert.deepEqual(ownerPrecedents(ctx.sup), []);

  // The same on an open question card: the disclosure is the answer it reads.
  const carded = liveSupervisor(t, { agent: { pendingPermissions: [QUESTION_CARD] } });
  const card = carded.sup.store.upsertQuestion(cardAsk(carded.thread.key));
  const onCard = await scheduledTools(carded)("fleet_answer_question", { questionId: card.id, answer: "yes" });
  assert.equal(onCard.ok, true, onCard.error);
  assert.equal(carded.sent.length, 0);
  assert.match(carded.permissionAnswers[0].response.updatedInput.answers.Rerun, /^Supervisor automatic reply: yes\..*the owner has not personally answered/);

  // An "auto" category on the owner's own turn is the same standing setting.
  const tools = new ToolRegistry();
  registerFleetTools(tools, ctx.sup);
  const answer = tools.get("fleet_answer_question").handler;
  const byCategory = ctx.ask();
  await answer({ questionId: byCategory.id, answer: "yes" }, { __confirmed: true, __approvedBy: "owner:chat:category:session_messaging" });
  assert.match(ctx.sent.at(-1).text, /Supervisor automatic reply: yes\./);
  assert.doesNotMatch(ctx.sent.at(-1).text, /owner answer/i);

  // Control: an answer the owner approved in the turn keeps the owner's wording
  // (it is still recorded as chosen by the chat turn).
  const approved = ctx.ask();
  await answer({ questionId: approved.id, answer: "yes" }, { __confirmed: true, __approvedBy: "owner:chat" });
  assert.match(ctx.sent.at(-1).text, /Owner answer: yes\. Continue with that\.$/);
  assert.equal(ctx.sup.store.question(approved.id).answeredBy, "supervisor-chat");
});

test("the owner's own answer keeps its wording, is recorded as the owner's and becomes the owner's precedent", async (t) => {
  const ctx = liveSupervisor(t);
  const question = ctx.ask();
  const p = `/fleet/api/questions/${question.id}`;
  const res = await post(ctx.route, p, { answer: "yes" }, { actor: "owner", actorVia: "ui" });
  assert.equal(res.status, 200);
  assert.equal(res.body.delivery.status, "sent");
  assert.match(ctx.sent.at(-1).text, /Owner answer: yes\. Continue with that\.$/);

  const stored = ctx.sup.store.question(question.id);
  assert.equal(stored.status, "answered");
  assert.equal(stored.answeredBy, "owner");
  assert.equal(stored.answeredVia, "ui");
  const row = answerRows(ctx.sup)[0];
  assert.equal(row.status, "sent");
  assert.equal(row.answeredBy, "owner", "the real executor's journal row says who answered");
  assert.equal(row.answeredVia, "ui");

  const learned = ownerPrecedents(ctx.sup);
  assert.equal(learned.length, 1);
  assert.match(learned[0].ownerRule, /^Owner answered "yes" on: /);
  assert.equal(learned[0].actor, "owner");
  assert.equal(isUnattributedAnswerPrecedent(learned[0]), false);
  assert.equal(sliceApprovals(ctx.sup), 1, "the owner's answer counts toward the slice's approval streak");
});

test("an answer from a caller the server did not verify as the owner is delivered but recorded as unknown", async (t) => {
  const ctx = liveSupervisor(t);
  const question = ctx.ask();
  const p = `/fleet/api/questions/${question.id}`;
  const res = await post(ctx.route, p, { answer: "yes" }, { actor: "api-token" });
  assert.equal(res.body.delivery.status, "sent");
  const stored = ctx.sup.store.question(question.id);
  assert.equal(stored.status, "answered");
  assert.equal(stored.answeredBy, null);
  assert.equal(stored.answeredVia, "api-token");
  assert.deepEqual(ownerPrecedents(ctx.sup), []);
  assert.equal(sliceApprovals(ctx.sup), 0);
});

test("an answer chosen in a Supervisor chat turn is recorded as supervisor-chat, by tool, card action or relayed body", async (t) => {
  const ctx = liveSupervisor(t);
  const tools = new ToolRegistry();
  registerFleetTools(tools, ctx.sup);

  // The chat tool: its turn runs on the owner's approval, but the model picked the answer.
  const viaTool = ctx.ask();
  const out = await tools.get("fleet_answer_question").handler({ questionId: viaTool.id, answer: "yes" }, { __confirmed: true, __approvedBy: "owner:chat" });
  assert.equal(out.questionStatus, "answered");
  let stored = ctx.sup.store.question(viaTool.id);
  assert.equal(stored.answeredBy, "supervisor-chat");
  assert.equal(stored.answeredVia, "fleet_answer_question (owner:chat)");
  assert.equal(answerRows(ctx.sup)[0].answeredBy, "supervisor-chat");

  // The card tool, on an authenticated owner turn (the card action itself still runs as the owner).
  const viaCardTool = ctx.ask();
  const acted = await tools.get("fleet_act_card").handler({ cardId: viaCardTool.id, op: "answer", value: "yes" }, { __confirmed: true });
  assert.equal(acted.kind, "answer");
  stored = ctx.sup.store.question(viaCardTool.id);
  assert.equal(stored.status, "answered");
  assert.equal(stored.answeredBy, "supervisor-chat");
  assert.equal(stored.answeredVia, "fleet_act_card");

  // A session calling the HTTP card action is a model too.
  const viaSession = ctx.ask();
  const cardPath = `/fleet/api/cards/${viaSession.id}/act`;
  await post(ctx.route, cardPath, { op: "answer", value: "yes" }, { actor: "session:chat_1" });
  stored = ctx.sup.store.question(viaSession.id);
  assert.equal(stored.answeredBy, "supervisor-chat");
  assert.equal(stored.answeredVia, "session:chat_1");

  // A main relaying a chat-turn answer names it in the body. That can lower
  // an owner-initiated request to the Supervisor's own ...
  const relayed = ctx.ask();
  await post(ctx.route, `/fleet/api/questions/${relayed.id}`, { answer: "yes", answerActor: { by: "supervisor-chat", via: "fleet_answer_question" } }, { actor: "owner" });
  assert.equal(ctx.sup.store.question(relayed.id).answeredBy, "supervisor-chat");
  // ... and nothing in a body can raise an unverified caller to the owner.
  const forged = ctx.ask();
  await post(ctx.route, `/fleet/api/questions/${forged.id}`, { answer: "yes", answerActor: { by: "owner" } }, { actor: "api-token" });
  assert.equal(ctx.sup.store.question(forged.id).answeredBy, null);

  // None of it is the owner's precedent or approval.
  assert.deepEqual(ownerPrecedents(ctx.sup), []);
  assert.equal(sliceApprovals(ctx.sup), 0);
});

test("a message the Supervisor wrote closes questions as the Supervisor's, without the charter header, and is not learned as the owner's follow-up", async (t) => {
  const ctx = liveSupervisor(t);
  ctx.sup.upsertProject({ name: "Docs Site", goal: "Ship the new docs site", matchers: ["acme-app"], charter: { objective: "Ship the new docs site", strategy: "Small reviewed PRs", mode: "milestone_ship" } });
  const withAgentText = { ...ctx.thread, project: "Docs Site", lastAgentAt: "2026-12-16T11:40:00Z", lastAgentText: "The docs build is green; the link checker still reports two warnings.", lastAgentFull: "The docs build is green; the link checker still reports two warnings." };
  ctx.sup.lastThreads.set(ctx.thread.key, withAgentText);
  const question = ctx.ask({ title: "acme-app workspace: which page first?", body: "Start with the install guide or the API reference?", options: ["open thread"] });
  const tools = new ToolRegistry();
  registerFleetTools(tools, ctx.sup);
  const send = tools.get("fleet_send_message");
  const ownerTurn = (intent) => ({ __confirmed: true, __owner: ownerPrincipal("owner"), __turn: { intent } });

  const modelText = "Please fix the two link checker warnings and then report the page count.";
  const receipt = await send.handler({ key: ctx.thread.key, message: modelText }, ownerTurn("sort out those docs warnings"));
  assert.equal(receipt.status, "sent");
  // The agent still gets the charter context in front of the message ...
  assert.match(ctx.sent.at(-1).text, /\[Project Charter: Docs Site/);
  assert.match(ctx.sent.at(-1).text, /Please fix the two link checker warnings/);
  // ... but what is kept as the question's answer is the message alone,
  const stored = ctx.sup.store.question(question.id);
  assert.equal(stored.status, "answered");
  assert.equal(stored.answer, modelText);
  assert.doesNotMatch(stored.answer, /Project Charter|Goal:|Strategy:/);
  // attributed to the chat turn that wrote it,
  assert.equal(stored.answeredBy, "supervisor-chat");
  assert.equal(stored.answeredVia, "fleet_send_message");
  // and the directive kept to follow up on has no header either.
  const watches = ctx.sup.store.state.followThroughWatches ?? [];
  assert.equal(watches.length, 1);
  assert.equal(watches[0].directiveSummary, modelText);
  assert.deepEqual(Object.keys(ctx.sup.precedentMemory.state.manualFollowups ?? {}), [], "the model's words are not an owner follow-up habit");
  // Its reply is still watched for, but the model's text is not the owner's goal.
  const handoffWatch = () => ctx.sup.handoffWatches.listActive().find((w) => w.threadKey === ctx.thread.key);
  assert.equal(handoffWatch().ownerGoal, "");

  // A short reply the model chose is not the owner's because the owner's
  // message happens to contain it (here, quoted from the agent).
  const quoted = ctx.ask({ title: "acme-app workspace: merge it?", body: "Should I merge it? yes or no", options: ["open thread"] });
  await send.handler({ key: ctx.thread.key, message: "yes" }, ownerTurn("the agent asked 'should I merge it? yes or no' - what do you think?"));
  assert.equal(ctx.sup.store.question(quoted.id).answer, "yes");
  assert.equal(ctx.sup.store.question(quoted.id).answeredBy, "supervisor-chat");
  assert.deepEqual(ownerPrecedents(ctx.sup), []);
  assert.equal(handoffWatch().ownerGoal, "");

  // The owner's own words, forwarded whole from this turn, are the owner's.
  const second = ctx.ask({ title: "acme-app workspace: anything else?", body: "Anything else before I open the PR?", options: ["open thread"] });
  const ownerText = "Also double check the sidebar order against the old site before the PR.";
  await send.handler({ key: ctx.thread.key, message: ownerText }, ownerTurn(`Tell it this: ${ownerText}`));
  const closed = ctx.sup.store.question(second.id);
  assert.equal(closed.answer, ownerText);
  assert.equal(closed.answeredBy, "owner");
  assert.equal(closed.answeredVia, "fleet_send_message (verbatim)");
  assert.equal(Object.keys(ctx.sup.precedentMemory.state.manualFollowups ?? {}).length, 1, "the owner's own follow-up is still learned from");
  assert.equal(handoffWatch().ownerGoal, ownerText, "the owner's own words are the goal the handoff is watched against");
});

test("a long charter's one-line header is taken off too; the owner's message is what is kept", async (t) => {
  const ctx = liveSupervisor(t);
  const long = (label) => `${label} ${"carefully planned work on the docs site ".repeat(6)}`.trim();
  ctx.sup.upsertProject({ name: "Docs Site", goal: "Ship the new docs site", matchers: ["acme-app"], charter: {
    objective: long("Ship"), strategy: long("Small"), metrics: [long("Pages").slice(0, 118)], safeAutonomy: [long("Fix").slice(0, 190)], approvalGates: [long("Merges").slice(0, 190)], mode: "milestone_ship"
  } });
  ctx.sup.lastThreads.set(ctx.thread.key, { ...ctx.thread, project: "Docs Site" });
  const question = ctx.ask({ title: "acme-app workspace: which page first?", body: "Start with the install guide or the API reference?", options: ["open thread"] });

  const ownerText = "Start with the install guide.\nGoal: have it reviewed by Friday.";
  const sent = await ctx.sup.sendOwnerMessage(ctx.thread.key, ownerText, { actor: { by: "owner", via: "ui" } });
  assert.equal(sent.delivery.status, "sent");
  // The agent got the header in its one-line form (the charter is too long for the other).
  const [headerLine, blank, ...message] = ctx.sent.at(-1).text.replace(/^\[OpenAGI supervisor\]\s*/, "").split("\n");
  assert.match(headerLine, /^\[Project Charter: Docs Site \(milestone_ship\)\] Goal: Ship .* Strategy: Small /);
  assert.equal(blank, "");
  assert.equal(message.join("\n"), ownerText);
  assert.equal(stripCharterHeader(`${headerLine}\n\n${ownerText}`), ownerText);
  // What is kept is the owner's message, whole, and never a placeholder.
  const stored = ctx.sup.store.question(question.id);
  assert.equal(stored.status, "answered");
  assert.equal(stored.answer, "Start with the install guide. Goal: have it reviewed by Friday.");
  assert.equal(stored.answeredBy, "owner");
  assert.equal(ctx.sup.store.state.followThroughWatches[0].directiveSummary, "Start with the install guide. Goal: have it reviewed by Friday.");
});

test("a message that waited behind a running turn keeps its follow-up directive without the charter header", async (t) => {
  const ctx = liveSupervisor(t);
  ctx.sup.upsertProject({ name: "Docs Site", goal: "Ship the new docs site", matchers: ["acme-app"], charter: { objective: "Ship the new docs site", strategy: "Small reviewed PRs", mode: "milestone_ship" } });
  const ownerText = "Rebuild the search index and report the page count.";
  // Mid-turn: the owner's message is queued, charter header and all.
  ctx.sup.lastThreads.set(ctx.thread.key, { ...ctx.thread, project: "Docs Site", agentStatus: "running" });
  const held = await ctx.sup.sendOwnerMessage(ctx.thread.key, ownerText, { actor: { by: "owner", via: "ui" } });
  assert.equal(held.delivery.status, "queued");
  assert.match(ctx.sup.store.queuedOwnerMessages(ctx.thread.key)[0].message, /^\[Project Charter: Docs Site/);
  assert.equal(ctx.sent.length, 0);

  // The turn ends; the queue drains.
  ctx.sup.lastThreads.set(ctx.thread.key, { ...ctx.thread, project: "Docs Site" });
  const [drained] = await ctx.sup.drainQueuedOwnerMessages();
  assert.equal(drained.status, "sent");
  assert.match(ctx.sent.at(-1).text, /\[Project Charter: Docs Site/);
  const watches = ctx.sup.store.state.followThroughWatches ?? [];
  assert.equal(watches.length, 1);
  assert.equal(watches[0].source, "owner-queued");
  assert.equal(watches[0].directiveSummary, ownerText);
});

test("the charter header is never a session's first request", () => {
  assert.equal(stripCharterHeader(`${CHARTER_HEADER}\n\nRebuild the search index and report.`), "Rebuild the search index and report.");
  assert.equal(stripCharterHeader(`[OpenAGI supervisor] ${CHARTER_HEADER}\n\nRebuild the index.`), "[OpenAGI supervisor] Rebuild the index.");
  assert.equal(stripCharterHeader(`${CHARTER_HEADER}\n\nFirst part.\n\nGoal: my own line stays.`), "First part.\n\nGoal: my own line stays.");
  assert.equal(stripCharterHeader("No header here.\nGoal: keep this."), "No header here.\nGoal: keep this.");
  // Header only, or flattened onto one line with its message by an earlier
  // clamp (as stored before this fix): where the message starts cannot be
  // found, so no text is taken from it.
  assert.equal(stripCharterHeader(CHARTER_HEADER), "");
  assert.equal(stripCharterHeader(CHARTER_HEADER.replace(/\n/g, " ") + " Rebuild the search index."), "");
  assert.equal(stripCharterHeader(null), "");
  // A long charter's header is one line; the message after the blank line is kept.
  assert.equal(stripCharterHeader(`${CHARTER_HEADER.replace(/\n/g, " ")}\n\nRebuild the search index.\nThen report.`), "Rebuild the search index.\nThen report.");
  assert.equal(stripCharterHeader(`[OpenAGI supervisor] ${CHARTER_HEADER.replace(/\n/g, " ")}\n\nRebuild the index.`), "[OpenAGI supervisor] Rebuild the index.");
  // Words someone typed after a title are no header of this code's.
  assert.equal(stripCharterHeader("[Project Charter: Docs Site] is out of date.\nPlease refresh it."), "[Project Charter: Docs Site] is out of date.\nPlease refresh it.");

  const agent = { id: "agent_first", status: "idle", updatedAt: "2026-12-16T11:40:00Z", cwd: "/work/acme-app", title: "acme-app workspace", provider: "claude" };
  const entry = (type, text, timestamp) => ({ item: { type, text }, timestamp });
  const led = paseoThread(agent, "srv_1", [
    entry("user_message", `${CHARTER_HEADER}\n\nRebuild the search index and report the page count.`, "2026-12-16T11:00:00Z"),
    entry("assistant_message", "Rebuilding now.", "2026-12-16T11:01:00Z")
  ]);
  assert.equal(led.meta.firstUserText, "Rebuild the search index and report the page count.");
  const headerOnly = paseoThread(agent, "srv_1", [
    entry("user_message", CHARTER_HEADER, "2026-12-16T11:00:00Z"),
    entry("assistant_message", "Noted.", "2026-12-16T11:01:00Z")
  ]);
  assert.equal("firstUserText" in headerOnly.meta, false, "a header with no message is no first request");
});

test("the precedent backfill imports only answers recorded as the owner's", (t) => {
  const dir = tmpDir(t, "answer-attr-backfill-");
  const store = new FleetStore({ dir });
  const answered = (key, actor) => {
    const q = store.upsertQuestion({
      dedupeKey: `ask:${key}`, kind: "agent-ask", threadKey: `paseo:srv.${key}`,
      title: `Flaky ${key} shard timed out; rerun the failed shard?`, body: `The ${key} shard timed out with no related change.`, options: ["Rerun shard", "Wait"]
    });
    return store.answerQuestion(q.id, "Rerun shard", actor);
  };
  answered("alpha", { by: "owner", via: "ui" });
  answered("bravo", { by: "supervisor-rule", via: "auto-slice:in_scope_test_fix" });
  answered("charlie", { by: "supervisor-chat", via: "fleet_answer_question" });
  answered("delta", { by: "system", via: "handoff-delivered" });
  answered("echo");
  // Answered before answers carried an actor: the same on disk as "echo".
  const legacy = answered("foxtrot", { by: "owner" });
  const raw = store.state.questions.find((q) => q.id === legacy.id);
  delete raw.answeredBy;
  delete raw.answeredVia;

  const precedents = new OwnerPrecedentStore({ dir });
  assert.equal(precedents.backfillFromFleetStore(store), 1);
  const learned = precedents.list({ includeUnattributed: true, limit: 500 }).filter((p) => !p.builtIn);
  assert.equal(learned.length, 1);
  assert.match(learned[0].ownerRule, /^Owner answered "Rerun shard" on: Flaky alpha shard/);
  assert.equal(learned[0].actor, "owner");
  assert.equal(precedents.backfillFromFleetStore(store), 0, "a second pass adds nothing");

  // Asked directly to record another actor's answer, the store refuses.
  const question = { kind: "agent-ask", title: "Rerun the golf shard after the timeout?", body: "It timed out once." };
  assert.equal(precedents.recordOwnerDecision({ question, answer: "Rerun shard", actor: "supervisor-rule" }), null);
  assert.equal(precedents.recordOwnerDecision({ question, answer: "Rerun shard", actor: null }), null);
  assert.equal(precedents.recordOwnerDecision({ question, answer: "Rerun shard", actor: "owner" })?.actor, "owner");
});

test("stored answer precedents that cannot be shown to be the owner's are kept on disk and ignored", async (t) => {
  const dir = tmpDir(t, "answer-attr-legacy-");
  const patternSummary = "Flaky CI vitest shard timed out — rerun failed shard? — Unit shard 2 timed out transiently with no code diff touching that module. Rerun failed shard?";
  const legacyRecord = {
    id: "prec_legacy0000000001", category: "agent-ask", repo: "acme/app", project: "*", patternSummary,
    ownerRule: `Owner answered "Rerun shard" on: ${patternSummary}`, action: "answer", answer: "Rerun shard", directive: null,
    approvalCount: 4, approvalTimestamps: ["2026-12-16T02:11:09.000Z"], decisionIds: ["q:fq_legacy"], vetoCount: 0, builtIn: false, updatedAt: "2026-12-16T02:11:09.000Z"
  };
  // What the charter header bug left behind: the "answer" is the header.
  const headerRecord = {
    ...legacyRecord, id: "prec_legacy0000000002", patternSummary: "acme-app workspace: which page first? — Start with the install guide or the API reference?",
    ownerRule: "Owner answered \"[Project Charter: Docs Site (milestone_ship)] Goal: Ship the new docs site\" on: acme-app workspace: which page first?",
    answer: "[Project Charter: Docs Site (milestone_ship)] Goal: Ship the new docs site", decisionIds: ["q:fq_header"]
  };
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "precedents.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, seededAt: "2026-12-01T00:00:00.000Z", backfilledCount: 2, precedents: [legacyRecord, headerRecord], applications: [], manualFollowups: {} }));

  const store = new OwnerPrecedentStore({ dir });
  assert.equal(isUnattributedAnswerPrecedent(legacyRecord), true);
  assert.equal(store.unattributedCount(), 2);
  assert.equal(store.list({ limit: 500 }).some((p) => p.id.startsWith("prec_legacy")), false, "readers do not see them");
  assert.equal(store.list({ limit: 500, includeUnattributed: true }).filter((p) => p.id.startsWith("prec_legacy")).length, 2);
  assert.ok(store.list({ limit: 500 }).some((p) => p.builtIn), "built-in precedents are untouched");

  // A new ask that matches the stored record closely is not answered from it,
  // even when the model is sure it matches.
  const asked = [];
  const evaluate = (precedents) => precedents.evaluateCandidate(
    { question: { id: "fq_new", dedupeKey: "ask:vitest-rerun-2", kind: "agent-ask", title: "Flaky CI vitest shard timed out on shard 3 — rerun failed shard?", body: "Transient timeout on vitest shard 3 with unrelated diff. Should I rerun shard?", options: ["Rerun shard", "Wait"], contextSnapshot: { repo: "acme/app" } } },
    { decisionsConfig: { apiKey: "test-key", url: "https://api.openai.test/v1/decisions" },
      fetchImpl: async (_url, init) => { asked.push(String(init?.body ?? "")); return { ok: true, status: 200, json: async () => ({ answers: [{ name: "matches_precedent", probability: 0.93 }, { name: "crosses_red_line", probability: 0.02 }] }) }; } }
  );
  const ignored = await evaluate(store);
  assert.equal(ignored.matched, false);
  assert.equal(asked.some((body) => /prec_legacy|Owner answered/.test(body)), false, "the model is never shown the record as a candidate");

  // The owner giving that same answer makes the record the owner's, counted from that answer.
  const adopted = store.recordOwnerDecision({
    question: { id: "fq_owner_now", kind: "agent-ask", title: "Flaky CI vitest shard timed out — rerun failed shard?", body: "Unit shard 2 timed out transiently with no code diff touching that module. Rerun failed shard?", options: ["Rerun shard", "Wait"] },
    answer: "Rerun shard", repo: "acme/app", at: "2026-12-17T09:00:00.000Z"
  });
  assert.equal(adopted.actor, "owner");
  assert.equal(adopted.approvalCount, 1);
  const applied = await evaluate(store);
  assert.equal(applied.matched, true, "control: the same match is applied once it is the owner's");
  assert.equal(applied.answer, "Rerun shard");
  assert.equal(applied.precedentId, adopted.id);

  // Nothing was deleted: both legacy records are still in the file, and a
  // reload still ignores them.
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8")).precedents.map((p) => p.id);
  assert.ok(onDisk.includes("prec_legacy0000000001") && onDisk.includes("prec_legacy0000000002"));
  const reloaded = new OwnerPrecedentStore({ dir });
  assert.equal(reloaded.unattributedCount(), 2);
  assert.equal(reloaded.list({ limit: 500 }).find((p) => p.id === adopted.id)?.actor, "owner", "the owner's record keeps its actor across a reload");
});

test("the executor journals the actor of an answer it delivers", async (t) => {
  const home = tmpDir(t, "answer-attr-exec-");
  const cwd = path.join(home, "repo");
  fs.mkdirSync(cwd);
  const config = resolveFleetConfig({}, { home, bins: { codex: "/abs/codex", claude: "/abs/claude" }, paths: { relayCwd: path.join(home, "relay") } });
  const store = new FleetStore({ dir: path.join(home, "fleet") });
  const executor = createExecutor({ config, store, run: async () => ({ code: 0, stdout: "ok", stderr: "", timedOut: false, error: null }), logDir: path.join(home, "fleet", "logs") });
  const thread = { key: "codex:t1", kind: "codex", id: "t1", cwd, archived: false, writerLocked: false, live: null, meta: { source: "cli" } };
  const message = supervisorRuleDelivery("yes", "the owner's standing setting for routine \"In-scope test & lint fixes\" items");
  const result = await executor.deliver({ thread, message, route: "codex-exec", playbook: "owner-answer", ownerChoice: "yes", actor: { by: "supervisor-rule", via: "auto-slice:in_scope_test_fix" } });
  assert.equal(result.status, "sent");
  const row = store.action(result.actionId);
  assert.equal(row.playbook, "owner-answer");
  assert.equal(row.answeredBy, "supervisor-rule");
  assert.equal(row.answeredVia, "auto-slice:in_scope_test_fix");
  // A send that carries no answer journals no actor.
  const nudge = await executor.deliver({ thread: { ...thread, key: "codex:t2", id: "t2" }, message: "Checks are red: lint.", route: "codex-exec", playbook: "merge-ready" });
  assert.equal(nudge.status, "sent");
  assert.equal("answeredBy" in store.action(nudge.actionId), false);
});

test("an answer kept until the agent can take it is journaled with its actor when it is sent later", async (t) => {
  const ctx = liveSupervisor(t);
  const kept = (actor, message) => {
    const question = ctx.ask();
    ctx.sup.store.queueAnswer(question.id, "yes", message, { actor });
    return question;
  };
  const ruleMessage = supervisorRuleDelivery("yes", "the owner's standing setting for routine \"In-scope test & lint fixes\" items");
  const ruled = kept({ by: "supervisor-rule", via: "auto-slice:in_scope_test_fix" }, ruleMessage);
  const owned = kept({ by: "owner", via: "ui" }, "Owner answer: yes. Continue with that.");
  const drained = await ctx.sup.deliverQueuedAnswers({
    byKey: new Map([[ctx.thread.key, ctx.thread]]), started: NOW, cappedKinds: new Set(),
    asked: new Set([ruled.dedupeKey, owned.dedupeKey]), decided: new Set([ctx.thread.key]), sourceUnknown: () => false
  });
  assert.equal(drained.sent, 2);
  assert.equal(ctx.sup.store.queuedAnswers().length, 0);
  const rows = answerRows(ctx.sup);
  assert.deepEqual(rows.map((row) => [row.answeredBy, row.answeredVia ?? null]).sort(), [["owner", "ui"], ["supervisor-rule", "auto-slice:in_scope_test_fix"]]);
  assert.ok(ctx.sent.some((entry) => entry.text.includes(ruleMessage)), "the kept automatic reply still says whose it is");
});
