// One agent ask that carries several independent questions is shown as those
// questions and answered one at a time, partial answers allowed. Synthetic
// fixture modelled on a release card that offered only "Answer all questions"
// / "Approve recommended choices" and hid ten decisions in the thread.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { composeItemsReply, extractQuestionItems, mainDecisionItem, GROUP_OPTION_RE, enrichQuestionItemsWithPrContext, isBoilerplateLeadIn, ANSWERS_ONLY_NOTE, SCOPED_ANSWERS_NOTE } from "../src/fleet/decision-items.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

const NOW = Date.parse("2026-11-27T18:00:00Z");
const ASK = [
  "Nothing has merged yet. Original questions, unchanged:",
  "1. **Reviewers:** who approves #101 and #102/#103?",
  "2. **Certificates:** which clean host produces them? It should run uncached.",
  "3. **Canvas pages:** should a Canvas's pages be pages inside one document, or separate documents? The owner recommends separate documents.",
  "4. **Canvas closed-memory:** is it acceptable to drop the per-browser closed memory?",
  "5. **Canvas E2E:** a synthetic staging account and a clean preview for the browser test.",
  "6. **Mac preflight:** run the signing preflight once in your Mac's GUI session, or name another approved host.",
  "7. **Channel watches:** should pausing alerts and enabling autonomous turns require approval? The audit owner recommends yes for both.",
  "8. **#104 native-history bug:** the audit owner rates it a blocker for the next native build, not for web. Should they open the fix PR?",
  "9. **#105 owner:** restart it, or move it to another model.",
  "10. **Store scope:** is the whole shared store suspect, or only Vite?"
].join("\n");

function groupedQuestion(extra = {}) {
  return {
    id: "fq_release", kind: "agent-ask", status: "open",
    threadKey: "paseo:srv_test.release-coordinator",
    prRef: "example/app#7913",
    title: "example #7913: resolve release decisions",
    body: "…7. Channel watches: should pausing alerts and enabling autonomous turns require approval? …",
    options: ["Answer all questions", "Approve recommended choices", "open thread"],
    askContext: ASK,
    reviewedAt: "2026-11-27T17:00:00Z",
    reviewBrief: {
      context: "Coordinate and ship the scoped release.",
      decision: "Answer the ten unresolved release questions or approve the audit owner's recommended choices.",
      recommendation: "Recommend: Approve the audit owner's recommended choices where stated, then answer the rest in the thread.",
      suggestedReplies: ["Approve requiring approval for channel-watch changes; open the #104 fix PR.", "Approve recommended choices"]
    },
    contextSnapshot: {
      threadTitle: "Release coordinator",
      agentSummary: ASK,
      recentMessages: [{ role: "user", text: "Ship the scoped release" }, { role: "assistant", text: ASK }]
    },
    ...extra
  };
}

test("the grouped release card shows each question with its choices, recommendation and what it unblocks", () => {
  const card = buildSupervisorCard(groupedQuestion(), { now: NOW });
  const items = card.questionItems;
  assert.equal(items.length, 10);
  assert.deepEqual(items.map((i) => i.index), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(items[0].label, "Reviewers");
  assert.match(items[0].question, /who approves #101/);
  assert.deepEqual(items[2].choices, ["Pages inside one document", "Separate documents"]);
  assert.match(items[2].recommendation, /recommends separate documents/);
  assert.deepEqual(items[6].choices, ["Yes", "No"]);
  assert.match(items[6].recommendation, /recommends yes for both/);
  assert.match(items[7].unblocks, /blocker for the next native build/);
  assert.deepEqual(items[8].choices, ["Restart it", "Move it to another model"]);
  assert.ok(items.every((i) => i.freeText === true && i.state.status === "unanswered"));
  assert.equal(card.questionItemsSummary.open, 10);

  // "Review 10 questions" starts a walkthrough; no canned group answer anywhere.
  assert.equal(card.primaryAction.op, "review_items");
  assert.equal(card.primaryAction.label, "Review 10 questions");
  const actions = [card.primaryAction, card.secondaryAction, ...card.extraActions].filter(Boolean);
  assert.ok(actions.every((a) => !GROUP_OPTION_RE.test(a.label) && a.op !== "answer"), JSON.stringify(actions));
  assert.ok(card.options.every((o) => !GROUP_OPTION_RE.test(o)));
  assert.deepEqual(card.suggestedReplies, []);
  assert.deepEqual(card.decisionView.decision.options, []);
  assert.equal(card.decisionView.recommendation.option, null);
  assert.doesNotMatch(card.decisionView.recommendation.why, /approve the audit owner/i);
  assert.equal(card.decisionAction.op, "review_items");
});

test("a single-question card keeps its own answer actions and has no walkthrough", () => {
  const card = buildSupervisorCard({
    id: "fq_single", kind: "agent-ask", status: "open", threadKey: "paseo:s.single",
    title: "Deploy or hold?", options: ["deploy", "hold"],
    contextSnapshot: { recentMessages: [{ role: "user", text: "Ship the fix" }, { role: "assistant", text: "CI is green. Deploy or hold?" }] }
  }, { now: NOW });
  assert.equal(card.questionItems, undefined);
  assert.equal(card.primaryAction.op, "answer");
  assert.deepEqual(card.options, ["deploy", "hold"]);
});

test("a completed acknowledgment without a result does not resurface a historical ask", () => {
  const card = buildSupervisorCard({
    id: "fq_done", kind: "completed", status: "open", threadKey: "paseo:s.done",
    title: "Release notes: finished", options: ["Got it"], askContext: ASK,
    contextSnapshot: { recentMessages: [{ role: "assistant", text: ASK }] }
  }, { now: NOW });
  assert.equal(card, null);
});

test("only plain answers are composed: group answers are dropped, skipped questions named, no approval implied", () => {
  const items = extractQuestionItems(ASK);
  const out = composeItemsReply(items, {
    answers: [
      { itemId: items[2].itemId, answer: "Separate documents" },
      { itemId: items[6].itemId, answer: "Approve recommended choices" }
    ],
    skipped: [items[0].itemId]
  });
  assert.match(out.text, /3\. Canvas pages: Separate documents/);
  assert.doesNotMatch(out.text, /Approve recommended choices/);
  assert.match(out.text, /Not answered yet \(still open.*\): 1 Reviewers/);
  assert.match(out.text, /do not approve any merge, deploy, permission/);
  assert.deepEqual(out.answered, [items[2].itemId]);
});

test("walkthrough answers: partial send, skip, resume, failed delivery kept, closes only when all are delivered", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "items-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({ dataDir: dir, config: resolveFleetConfig({}, { enabled: true, mode: "propose" }), deps: { now: () => NOW } });
  const sent = [];
  let delivery = "sent";
  sup.sendOwnerMessage = async (threadKey, text) => { sent.push({ threadKey, text }); return { delivery: { status: delivery, detail: delivery === "failed" ? "host offline" : null } }; };
  let precedents = 0;
  const memory = sup.precedentMemory;
  const record = memory.recordOwnerDecision.bind(memory);
  memory.recordOwnerDecision = (...args) => { precedents += 1; return record(...args); };
  const q = sup.store.upsertQuestion({ dedupeKey: "ask:release", ...groupedQuestion(), id: undefined });
  const cardOf = () => sup.getState().cards.find((c) => c.questionId === q.id);
  const items = cardOf().questionItems;
  assert.equal(items.length, 10);

  // "Review 10 questions" opens the walkthrough; nothing is sent.
  const review = await sup.actCard(q.id, { op: "primary" });
  assert.equal(review.kind, "review_items");
  assert.equal(sent.length, 0);

  // A blanket answer is refused and never sent.
  const blanket = await sup.actCard(q.id, { op: "answer", value: "Approve recommended choices" });
  assert.equal(blanket.ok, false);
  assert.equal(sent.length, 0);

  // Two answers and one skip: one plain reply, the rest stay open.
  const first = await sup.actCard(q.id, { op: "answer_items", items: [
    { itemId: items[2].itemId, answer: "Separate documents" },
    { itemId: items[8].itemId, answer: "Restart it" }
  ], skip: [items[0].itemId] });
  assert.equal(first.ok, true);
  assert.equal(first.status, "delivered");
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /3\. Canvas pages: Separate documents\n9\. #105 owner: Restart it/);
  assert.equal(sup.store.question(q.id).status, "open", "partial answers keep the card open");
  const resumed = cardOf();
  const byId = Object.fromEntries(resumed.questionItems.map((i) => [i.itemId, i.state]));
  assert.equal(byId[items[2].itemId].status, "delivered");
  assert.equal(byId[items[2].itemId].answer, "Separate documents");
  assert.equal(byId[items[0].itemId].status, "skipped");
  assert.equal(resumed.questionItemsSummary.open, 8);
  assert.equal(resumed.primaryAction.label, "Review 8 questions");

  // A failed delivery keeps the answer to retry, marked failed.
  delivery = "failed";
  const failed = await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: items[3].itemId, answer: "Yes" }] });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, "failed");
  const afterFail = Object.fromEntries(cardOf().questionItems.map((i) => [i.itemId, i.state]));
  assert.equal(afterFail[items[3].itemId].status, "failed");
  assert.equal(afterFail[items[3].itemId].answer, "Yes");

  // Answering every remaining question closes it.
  delivery = "sent";
  const rest = cardOf().questionItems.filter((i) => i.state.status !== "delivered").map((i) => ({ itemId: i.itemId, answer: i.choices[0] ?? "Use the default" }));
  const last = await sup.actCard(q.id, { op: "answer_items", items: rest });
  assert.equal(last.ok, true);
  assert.equal(sup.store.question(q.id).status, "answered");
  assert.equal(precedents, 0, "item answers never become owner precedents");
  assert.ok(sent.every((m) => /do not approve any merge, deploy, permission/.test(m.text)));
  assert.ok(sent.every((m) => !/Approve recommended choices/i.test(m.text)));
});

test("the agent's own headline decision leads the questions and is never hidden", () => {
  const withContext = [
    "DECISION CONTEXT",
    "Goal: Ship the scoped release.",
    "Assigned: Coordinate the owners and cut the release.",
    "Verified: Nothing has merged.",
    "Blocked: The certificate host must be one the owner accepts as clean.",
    "Decision: Should the build box count again as clean infrastructure?",
    "Options:",
    "- Accept it as clean — owners rerun certificates there",
    "- Keep it excluded — name another clean host",
    "Recommendation: Rule on the build box explicitly.",
    "",
    "Original questions, unchanged:",
    ASK.split("\n").slice(1).join("\n")
  ].join("\n");
  const card = buildSupervisorCard(groupedQuestion({ askContext: withContext, contextSnapshot: { agentSummary: withContext, recentMessages: [{ role: "user", text: "Ship it" }, { role: "assistant", text: withContext }] } }), { now: NOW });
  const [main, ...rest] = card.questionItems;
  assert.equal(main.label, "Main decision");
  assert.match(main.question, /count again as clean infrastructure/);
  assert.deepEqual(main.choices, ["Accept it as clean", "Keep it excluded"]);
  assert.equal(main.recommendation, "Rule on the build box explicitly.");
  assert.equal(rest.length, 10);
  assert.equal(card.primaryAction.label, "Review 11 questions");
});

// PR #394 review findings.
async function itemsSupervisor(t, { delivery = "sent", now = () => NOW } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "items-rev-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({ dataDir: dir, config: resolveFleetConfig({}, { enabled: true, mode: "propose" }), deps: { now } });
  const sent = [];
  const box = { delivery };
  sup.sendOwnerMessage = async (threadKey, text, opts) => { sent.push({ threadKey, text, opts }); return { delivery: { status: box.delivery } }; };
  const q = sup.store.upsertQuestion({ dedupeKey: "ask:release", ...groupedQuestion(), id: undefined, meta: { hasPlanArtifact: true } });
  const items = () => sup.getState().cards.find((c) => c.questionId === q.id).questionItems;
  return { dir, sup, sent, box, q, items };
}

test("review: queued item answers settle on real delivery and never close the card early", async (t) => {
  const { sup, sent, box, q, items } = await itemsSupervisor(t, { delivery: "queued" });
  const all = items();
  const res = await sup.actCard(q.id, { op: "answer_items", items: all.map((i) => ({ itemId: i.itemId, answer: i.choices[0] ?? "ok" })) });
  assert.equal(res.status, "queued");
  assert.deepEqual(sent[0].opts.questionItemIds.length, 10, "the queued message is linked to its items");
  assert.equal(sup.store.question(q.id).status, "open", "queued is not delivered: the card stays");
  // The queue fails the message: items fail, answers kept.
  sup.settleQuestionItems({ questionId: q.id, itemIds: all.slice(0, 3).map((i) => i.itemId) }, "failed", "never sent");
  const failed = items().slice(0, 3);
  assert.ok(failed.every((i) => i.state.status === "failed" && i.state.answer));
  // The rest are sent from the queue: delivered, and the card still waits on the failed ones.
  sup.settleQuestionItems({ questionId: q.id, itemIds: all.slice(3).map((i) => i.itemId) }, "delivered");
  assert.equal(sup.store.question(q.id).status, "open");
  box.delivery = "sent";
  await sup.actCard(q.id, { op: "answer_items", items: failed.map((i) => ({ itemId: i.itemId, answer: i.state.answer })) });
  assert.equal(sup.store.question(q.id).status, "answered", "closes once every item is delivered");
  // The store keeps the item linkage on a queued entry.
  const entry = sup.store.enqueueOwnerMessage({ threadKey: "paseo:s.x", message: "hi", questionId: q.id, questionItemIds: ["q1-a"] });
  assert.deepEqual(entry.questionLinks[0].itemIds, ["q1-a"]);
});

// PR #423 review: Later hides the card from the deck, but answers queued
// before it still settle. Completion is read from the ask's own saved
// questions and answers, so the ask closes and never comes back with no
// open questions after the snooze.
test("review (#423): answers queued before Later settle while snoozed, close the ask, and it never comes back", async (t) => {
  let clock = NOW;
  const { sup, q, items } = await itemsSupervisor(t, { delivery: "queued", now: () => clock });
  const all = items();
  const res = await sup.actCard(q.id, { op: "answer_items", items: all.map((i) => ({ itemId: i.itemId, answer: i.choices[0] ?? "ok" })) });
  assert.equal(res.status, "queued");
  const later = await sup.actCard(q.id, { op: "defer" });
  assert.equal(later.status, "snoozed");
  assert.equal(sup.getState().cards.some((c) => c.questionId === q.id), false, "off the deck while snoozed");
  // A partial settle leaves it open (and snoozed).
  sup.settleQuestionItems({ questionId: q.id, itemIds: all.slice(0, 4).map((i) => i.itemId) }, "delivered");
  assert.equal(sup.store.question(q.id).status, "open");
  // The rest are delivered from the queue while it is snoozed: the ask closes.
  sup.settleQuestionItems({ questionId: q.id, itemIds: all.slice(4).map((i) => i.itemId) }, "delivered");
  assert.equal(sup.store.question(q.id).status, "answered", "every answer delivered: closed, snoozed or not");
  clock = NOW + 5 * 60 * 60 * 1000;
  const back = sup.getState();
  assert.equal(back.cards.some((c) => c.questionId === q.id), false, "it does not come back after the snooze");
  assert.equal(back.questions.some((x) => x.id === q.id), false);
  assert.deepEqual(back.snoozedQuestions, []);
});

test("review: a closed multi-question reply is never backfilled as an owner precedent", async (t) => {
  const { dir, sup, q, items } = await itemsSupervisor(t);
  await sup.actCard(q.id, { op: "answer_items", items: items().map((i) => ({ itemId: i.itemId, answer: i.choices[0] ?? "ok" })) });
  assert.equal(sup.store.question(q.id).status, "answered");
  assert.equal(sup.store.question(q.id).noPrecedent, true);
  const fresh = new FleetSupervisor({ dataDir: dir, config: resolveFleetConfig({}, { enabled: true, mode: "propose" }), deps: { now: () => NOW } });
  const memory = fresh.precedentMemory;
  const dump = JSON.stringify(typeof memory.list === "function" ? memory.list() : memory);
  assert.doesNotMatch(dump, /Answers to your questions/);
});

test("review: delivered or queued items can't be re-answered or skipped by a stale device", async (t) => {
  const { sup, sent, q, items } = await itemsSupervisor(t);
  const [a, b] = items();
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "first" }] });
  const stale = await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "second" }], skip: [a.itemId] });
  assert.equal(stale.ok, false, "nothing left to send");
  assert.equal(sent.length, 1);
  const after = items().find((i) => i.itemId === a.itemId);
  assert.equal(after.state.status, "delivered");
  assert.equal(after.state.answer, "first");
  assert.equal(items().find((i) => i.itemId === b.itemId).state.status, "unanswered");
});

test("review: a rescan keeps the owner's item answers", async (t) => {
  const { sup, q, items } = await itemsSupervisor(t, { delivery: "failed" });
  const [a] = items();
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "keep me" }] });
  sup.store.upsertQuestion({ dedupeKey: "ask:release", ...groupedQuestion(), id: undefined, meta: { hasPlanArtifact: true, wall: "x" } });
  const again = items().find((i) => i.itemId === a.itemId);
  assert.equal(again.state.status, "failed");
  assert.equal(again.state.answer, "keep me");
});

test("review: no surface can send a blanket answer", async (t) => {
  const { sup, sent, q } = await itemsSupervisor(t);
  const res = await sup.answerQuestion(q.id, "Approve recommended choices");
  assert.equal(res, null);
  assert.equal(sent.length, 0);
  assert.equal(sup.store.question(q.id).status, "open");
});

test("review: concurrent submissions for one card are serialized", async (t) => {
  const { sup, sent, q, items } = await itemsSupervisor(t);
  const [a] = items();
  let release;
  sup.sendOwnerMessage = async (threadKey, text) => { sent.push({ text }); await new Promise((r) => { release = r; }); return { delivery: { status: "sent" } }; };
  const first = sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "first" }] });
  await new Promise((r) => setImmediate(r));
  const second = await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "second" }] });
  assert.equal(second.status, "busy");
  release();
  assert.equal((await first).status, "delivered");
  assert.equal(sent.length, 1);
  assert.equal(items().find((i) => i.itemId === a.itemId).state.answer, "first");
});

test("review: a multi-line free-text answer is sent as typed", () => {
  const items = extractQuestionItems(ASK);
  const code = "if ready:\n    deploy()\nelse:\n    hold()  # `keep`";
  const out = composeItemsReply(items, { answers: [{ itemId: items[1].itemId, answer: code }] });
  assert.ok(out.text.includes(`2. Certificates:\n${code}`), out.text);
});

test("review: a partially answered ask stays open when the agent replies", async (t) => {
  const { settledAsk } = await import("../src/fleet/supervisor.js");
  const base = { kind: "agent-ask", status: "open", agentAskedAt: "2026-11-27T17:00:00Z", createdAt: "2026-11-27T17:00:00Z" };
  const thread = { lastAgentAt: "2026-11-27T18:30:00Z", lastAgentText: "Thanks, I will use the dark theme. I still need your font choice." };
  const started = settledAsk({ ...base, meta: { itemAnswers: { "q1-a": { status: "delivered", answer: "Dark" } } } }, { thread });
  assert.equal(started, null, "kept open while questions remain");
});

test("review: fully bold questions keep their text and choices", () => {
  const items = extractQuestionItems("1. **Should we use PostgreSQL?**\n2. **Should we add Redis?**");
  assert.deepEqual(items.map((i) => i.question), ["Should we use PostgreSQL?", "Should we add Redis?"]);
  assert.deepEqual(items.map((i) => i.label), [null, null]);
  assert.deepEqual(items[0].choices, ["Yes", "No"]);
});

test("review: a suggestion's 'Answer question' is not a blanket answer", () => {
  assert.equal(GROUP_OPTION_RE.test("Answer question"), false);
  assert.equal(GROUP_OPTION_RE.test("Answer all questions"), true);
});

test("review: the questions survive once the full agent message is gone", async (t) => {
  const { sup, q, items } = await itemsSupervisor(t);
  const [a] = items();
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "Nikhil" }] });
  // Later excerpts no longer hold the list.
  const live = sup.store.state.questions.find((x) => x.id === q.id);
  live.askContext = "…10. Store scope: is the whole shared store suspect, or only Vite?";
  live.contextSnapshot = { agentSummary: "Thanks, noted.", recentMessages: [{ role: "assistant", text: "Thanks, noted." }] };
  live.body = "Thanks, noted.";
  const card = sup.getState().cards.find((c) => c.questionId === q.id);
  assert.equal(card.questionItems.length, 10);
  assert.equal(card.primaryAction.op, "review_items");
  assert.equal(card.questionItems.find((i) => i.itemId === a.itemId).state.answer, "Nikhil");
});

test("review: a failed multi-line answer is kept as typed for the retry", async (t) => {
  const { sup, q, items } = await itemsSupervisor(t, { delivery: "failed" });
  const [, b] = items();
  const code = "if ready:\n    deploy()\nelse:\n    hold()";
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: b.itemId, answer: code }] });
  assert.equal(items().find((i) => i.itemId === b.itemId).state.answer, code);
});

test("review: a single-question prompt's own 'Approve all' button still works", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "items-approve-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({ dataDir: dir, config: resolveFleetConfig({}, { enabled: true, mode: "propose" }), deps: { now: () => NOW } });
  const q = sup.store.upsertQuestion({ dedupeKey: "prompt:native", kind: "prompt", threadKey: "paseo:s.native", title: "Allow edits to 3 files?", body: "Allow edits to 3 files?", options: ["Approve all", "Deny"] });
  let reached = false;
  sup.deliverToAsker = async () => { reached = true; return { delivery: { status: "sent" } }; };
  sup.clickThread = async () => { reached = true; return { ok: true }; };
  await sup.answerQuestion(q.id, "Approve all").catch(() => null);
  assert.equal(reached, true, "the native approval is not swallowed by the blanket-answer guard");
});

test("review: a free-text headline decision is asked as its own question", () => {
  const withContext = [
    "DECISION CONTEXT",
    "Goal: Ship the release.",
    "Blocked: Nobody owns the release.",
    "Decision: Who should own the release?",
    "Recommendation: Name one owner.",
    "",
    "Original questions:",
    "1. **Theme:** dark or light?",
    "2. **Font:** which font should we use?"
  ].join("\n");
  const card = buildSupervisorCard(groupedQuestion({ askContext: withContext, contextSnapshot: { agentSummary: withContext, recentMessages: [{ role: "assistant", text: withContext }] } }), { now: NOW });
  const [main] = card.questionItems;
  assert.equal(main.label, "Main decision");
  assert.match(main.question, /Who should own the release/);
  assert.deepEqual(main.choices, []);
  assert.equal(main.freeText, true);
  assert.equal(card.questionItems.length, 3);
});

test("review: a background-resumed send settles items only when its turn is confirmed", async (t) => {
  const { sup, q, items } = await itemsSupervisor(t);
  const [a, b] = items();
  let finish;
  sup.sendOwnerMessage = async () => ({ delivery: { status: "sent", done: new Promise((r) => { finish = r; }) } });
  const res = await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "one" }, { itemId: b.itemId, answer: "two" }] });
  assert.equal(res.status, "queued", "not delivered until the background turn confirms");
  assert.equal(items().find((i) => i.itemId === a.itemId).state.status, "queued");
  finish(false);
  await new Promise((r) => setImmediate(r));
  const after = items().find((i) => i.itemId === a.itemId);
  assert.equal(after.state.status, "failed");
  assert.equal(after.state.answer, "one", "kept to retry");
  assert.equal(sup.store.question(q.id).status, "open");
});

test("review: an ask with more questions than shown never closes from the shown ones", async (t) => {
  const many = Array.from({ length: 21 }, (_, i) => `${i + 1}. **Q${i + 1}:** should we do thing ${i + 1}?`).join("\n");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "items-many-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({ dataDir: dir, config: resolveFleetConfig({}, { enabled: true, mode: "propose" }), deps: { now: () => NOW } });
  sup.sendOwnerMessage = async () => ({ delivery: { status: "sent" } });
  const q = sup.store.upsertQuestion({ dedupeKey: "ask:many", kind: "agent-ask", threadKey: "paseo:s.many", title: "Many questions", body: many, askContext: many, options: ["Answer all questions"],
    contextSnapshot: { agentSummary: many, recentMessages: [{ role: "assistant", text: many }] } });
  const card = sup.getState().cards.find((c) => c.questionId === q.id);
  assert.equal(card.questionItems.length, 20);
  assert.equal(card.questionItemsSummary.truncated, true);
  assert.equal(card.questionItemsSummary.totalQuestions, 21);
  assert.match(card.decisionView.decision.question, /21 separate questions.*first 20/);
  await sup.actCard(q.id, { op: "answer_items", items: card.questionItems.map((i) => ({ itemId: i.itemId, answer: "Yes" })) });
  assert.equal(sup.store.question(q.id).status, "open", "question 21 was never shown or answered");
});

test("review: an unconfirmed send is never resent and settles when confirmed", async (t) => {
  const { sup, sent, q, items } = await itemsSupervisor(t);
  const [a, b] = items();
  sup.sendOwnerMessage = async (threadKey, text, opts) => { sent.push({ text, opts }); return { delivery: { status: "blocked", unconfirmed: true } }; };
  const res = await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "one" }] });
  assert.equal(res.status, "queued");
  assert.match(sent[0].opts.idempotencyKey, /^items:/);
  const state = items().find((i) => i.itemId === a.itemId).state;
  assert.equal(state.status, "queued", "read-only, not an ordinary failure");
  assert.match(state.detail, /not confirmed/);
  // A retry together with another answer cannot resend it.
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "one" }, { itemId: b.itemId, answer: "two" }] });
  assert.ok(!/1\. Reviewers: one/.test(sent[1]?.text ?? ""), "the unconfirmed answer is not sent again");
  // The handoff is confirmed later: the item is delivered.
  sup.settleItemsForHandoff(sent[0].opts.idempotencyKey);
  assert.equal(items().find((i) => i.itemId === a.itemId).state.status, "delivered");
});

test("review: answers held for an offline host settle when that handoff does", async (t) => {
  const { sup, sent, q, items } = await itemsSupervisor(t);
  const [a, b] = items();
  sup.sendOwnerMessage = async (threadKey, text, opts) => { sent.push({ opts }); return { delivery: { status: "queued", handoffKey: opts.idempotencyKey } }; };
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "one" }] });
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: b.itemId, answer: "two" }] });
  const [k1, k2] = sent.map((s) => s.opts.idempotencyKey);
  const status = new Map([[k1, { status: "waiting" }], [k2, { status: "waiting" }]]);
  sup.handoffs.get = (key) => status.get(key) ?? null;
  sup.reconcileItemHandoffs();
  assert.equal(items().find((i) => i.itemId === a.itemId).state.status, "queued", "still waiting");
  status.set(k1, { status: "delivered" });
  status.set(k2, { status: "superseded", detail: "a newer message replaced it" });
  sup.reconcileItemHandoffs();
  assert.equal(items().find((i) => i.itemId === a.itemId).state.status, "delivered");
  const failed = items().find((i) => i.itemId === b.itemId).state;
  assert.equal(failed.status, "failed");
  assert.equal(failed.answer, "two");
  assert.match(failed.detail, /superseded/);
});

test("review: three alternatives are three choices, never one choice naming two", () => {
  const [db] = extractQuestionItems("1. **Database:** Should we use PostgreSQL, MySQL, or SQLite?\n2. **Cache:** should we add Redis?");
  assert.deepEqual(db.choices, ["PostgreSQL", "MySQL", "SQLite"]);
  const [long] = extractQuestionItems("1. **Plan:** ship the full migration with backfill and rollback scripts, the partial migration that skips archived tenants entirely, or nothing?\n2. **Cache:** should we add Redis?");
  assert.ok(long.choices.every((c) => !c.includes(",")), JSON.stringify(long.choices));
});

test("review: a retry after a confirmed non-delivery is a new attempt", async (t) => {
  const { sup, sent, q, items } = await itemsSupervisor(t);
  const [a] = items();
  sup.sendOwnerMessage = async (threadKey, text, opts) => { sent.push({ opts }); return { delivery: { status: "queued" } }; };
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "one" }] });
  const firstKey = sent[0].opts.idempotencyKey;
  sup.handoffs.get = (key) => (key === firstKey ? { status: "stale", detail: "approved handoff stale" } : null);
  sup.reconcileItemHandoffs();
  assert.equal(items().find((i) => i.itemId === a.itemId).state.status, "failed");
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "one" }] });
  assert.equal(sent.length, 2);
  assert.notEqual(sent[1].opts.idempotencyKey, firstKey, "the retry gets its own handoff identity");
});

test("review: an over-long item answer is refused, never cut short", async (t) => {
  const { sup, sent, q, items } = await itemsSupervisor(t);
  const [a] = items();
  const res = await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "x".repeat(1201) }] });
  assert.equal(res.ok, false);
  assert.match(res.detail, /too long \(1201 characters; the limit is 1200\)/);
  assert.equal(sent.length, 0);
  assert.equal(items().find((i) => i.itemId === a.itemId).state.status, "unanswered");
});

test("review: a different ask on the same thread doesn't inherit the old questions", async (t) => {
  const { sup, q, items } = await itemsSupervisor(t);
  const [a] = items();
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "Nikhil" }] });
  sup.store.state.questions.find((x) => x.id === q.id).agentAskedAt = "2026-11-27T17:00:00Z";
  const later = new Date(NOW + 60_000).toISOString();
  sup.store.upsertQuestion({ dedupeKey: "ask:other", kind: "agent-ask", threadKey: groupedQuestion().threadKey, title: "Deploy or hold?", body: "CI is green. Deploy or hold?", options: ["deploy", "hold"],
    askContext: "CI is green. Deploy or hold?", agentAskedAt: later, contextSnapshot: { recentMessages: [{ role: "assistant", text: "CI is green. Deploy or hold?" }] } });
  const card = sup.getState().cards.find((c) => c.threadKey === groupedQuestion().threadKey);
  assert.equal(card.questionItems, undefined, "the new single question keeps its own answers");
  assert.equal(card.primaryAction.op, "answer");
});

test("review: an unchanged retry of a redacted answer resends the original", async (t) => {
  const { sup, sent, box, q, items } = await itemsSupervisor(t, { delivery: "failed" });
  const [a] = items();
  const secret = "Set SERVICE_TOKEN=sample-token-for-local-test";
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: secret }] });
  const shown = items().find((i) => i.itemId === a.itemId).state.answer;
  assert.notEqual(shown, secret, "the card shows it redacted");
  box.delivery = "sent";
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: shown }] });
  assert.ok(sent.at(-1).text.includes(secret), "the retry sends the stored original, not the redacted text");
});

test("review: a background send orphaned by a restart becomes actionable again", async (t) => {
  const { dir, sup, q, items } = await itemsSupervisor(t);
  const [a] = items();
  sup.sendOwnerMessage = async () => ({ delivery: { status: "sent", done: new Promise(() => {}) } });
  await sup.actCard(q.id, { op: "answer_items", items: [{ itemId: a.itemId, answer: "one" }] });
  assert.equal(items().find((i) => i.itemId === a.itemId).state.status, "queued");
  // A new process: the done callback is gone.
  const later = NOW + 5 * 60_000;
  const restarted = new FleetSupervisor({ dataDir: dir, config: resolveFleetConfig({}, { enabled: true, mode: "propose" }), deps: { now: () => later } });
  restarted.reconcileItemHandoffs();
  const state = restarted.getState().cards.find((c) => c.questionId === q.id).questionItems.find((i) => i.itemId === a.itemId).state;
  assert.equal(state.status, "failed");
  assert.equal(state.answer, "one");
  assert.match(state.detail, /may have reached the agent/);
});

// Follow-ups from the live v0.0.92 check (settlement-terms card).
test("a headline that only combines the numbered questions isn't repeated as its own question", () => {
  const ask = [
    "DECISION CONTEXT",
    "Goal: Settle the contract terms.",
    "Blocked: The billing rate needs the owner.",
    "Decision: Call recordings at 520 or 630 credits/hour; report credits charged or still waived?",
    "Options:",
    "- 520/hour, reports charged — matches the quote",
    "- 630/hour, reports charged — list price",
    "- 520/hour, reports waived — goodwill",
    "Recommendation: 520/hour, reports charged.",
    "",
    "Original questions:",
    "1. Should calls be billed at 520 or 630 per hour?",
    "2. Should report credits be charged or stay waived?"
  ].join("\n");
  const card = buildSupervisorCard(groupedQuestion({ askContext: ask, contextSnapshot: { agentSummary: ask, recentMessages: [{ role: "assistant", text: ask }] } }), { now: NOW });
  assert.deepEqual(card.questionItems.map((i) => i.index), [1, 2], "no combined 'Main decision' duplicating 1 and 2");
  assert.deepEqual(card.questionItems[0].choices, ["520 per hour", "630 per hour"]);
  assert.equal(card.primaryAction.label, "Review 2 questions");
});

test("a value with a shared unit splits evenly; plain alternatives are unchanged", () => {
  const [rate, theme] = extractQuestionItems("1. Should we bill at $520 or $630 per month?\n2. Should we use the dark theme or the light theme?");
  assert.deepEqual(rate.choices, ["$520 per month", "$630 per month"]);
  assert.deepEqual(theme.choices, ["The dark theme", "The light theme"]);
});

test("review (#403): a distinct headline on the same topic is kept", () => {
  const ask = [
    "DECISION CONTEXT",
    "Goal: Ship the release.",
    "Blocked: The deploy needs the owner.",
    "Decision: Should we deploy the production release today?",
    "Options:",
    "- Deploy today — users get the fix tonight",
    "- Wait for Monday — more soak time",
    "",
    "Original questions:",
    "1. Who should review the release?",
    "2. Which tests must pass before the release?"
  ].join("\n");
  const card = buildSupervisorCard(groupedQuestion({ askContext: ask, contextSnapshot: { agentSummary: ask, recentMessages: [{ role: "assistant", text: ask }] } }), { now: NOW });
  assert.equal(card.questionItems[0].label, "Main decision");
  assert.match(card.questionItems[0].question, /deploy the production release today/);
});

test("review (#403): ordinary action alternatives are not rewritten as units", () => {
  const [day] = extractQuestionItems("1. Should we deploy on Monday or postpone until Friday?\n2. Should we add Redis?");
  assert.deepEqual(day.choices, ["Deploy on Monday", "Postpone until Friday"]);
});

test("imperative yes/no questions get Yes/No choices and inherit non-boilerplate lead-in context", () => {
  const ask = [
    "Strictly Vacations PR #4 and #5 both passed checks and preview looks clean.",
    "1. Deploy #5, removing the 24 copies from the live guide?",
    "2. Merge PR #4?"
  ].join("\n");
  const items = extractQuestionItems(ask);
  assert.equal(items.length, 2);
  assert.deepEqual(items[0].choices, ["Yes", "No"]);
  assert.deepEqual(items[1].choices, ["Yes", "No"]);
  assert.match(items[0].context, /Strictly Vacations PR #4 and #5/);
  assert.match(items[1].context, /Strictly Vacations PR #4 and #5/);

  // Boilerplate header lines are never copied into item context.
  const boilerplateOnly = [
    "Nothing has merged yet. Original questions, unchanged:",
    "1. Deploy #5?",
    "2. Merge PR #4?"
  ].join("\n");
  const bpItems = extractQuestionItems(boilerplateOnly);
  assert.equal(bpItems[0].context, null);
  assert.equal(bpItems[1].context, null);
});

test("buildSupervisorCard backfills Yes/No choices onto legacy savedDefs with empty choices", () => {
  const card = buildSupervisorCard(groupedQuestion({
    title: "Strictly Vacations: deploy and merge decisions",
    meta: {
      questionItemDefs: [
        { itemId: "q1-deploy", index: 1, label: null, question: "Deploy #5, removing the 24 copies from the live guide?", context: null, choices: [], freeText: true, recommendation: null, unblocks: null },
        { itemId: "q2-merge", index: 2, label: null, question: "Merge PR #4?", context: null, choices: [], freeText: true, recommendation: null, unblocks: null }
      ]
    }
  }), { now: NOW });
  assert.deepEqual(card.questionItems[0].choices, ["Yes", "No"]);
  assert.deepEqual(card.questionItems[1].choices, ["Yes", "No"]);
});

test("dangling unchanged-questions boilerplate is stripped from lead-in context and savedDefs", () => {
  assert.equal(isBoilerplateLeadIn("The other five questions are unchanged:"), true);
  assert.equal(isBoilerplateLeadIn("Remaining decisions:"), true);
  assert.equal(isBoilerplateLeadIn("Spencer's four open questions are unchanged."), true);
  assert.equal(isBoilerplateLeadIn("Strictly Vacations PR #4 and #5 both passed checks."), false);

  const ask = [
    "**The other five questions are unchanged:**",
    "1. Merge #12651, #12640, #12641, #12654 and #12658, in that order?",
    "2. Merge #12666?"
  ].join("\n");
  const items = extractQuestionItems(ask);
  assert.equal(items.length, 2);
  assert.equal(items[0].context, null);
  assert.equal(items[1].context, null);

  const prCatalog = new Map([
    ["buildbetter-app/buildbetter#12651", {
      ref: "buildbetter-app/buildbetter#12651",
      number: 12651,
      title: "fix(inbox): a clipped inbox line never ends on half an emoji",
      isDraft: true,
      bodySummary: "## Why\n\n`clipItemText` cuts at `max - 1` UTF-16 units so an emoji at the cut fails Postgres jsonb save."
    }],
    ["buildbetter-app/buildbetter#12640", {
      ref: "buildbetter-app/buildbetter#12640",
      number: 12640,
      title: "fix(inbox): cap the BoB digest at five lines, grouped by person",
      isDraft: true,
      bodySummary: "## Why\n\nOn Dec 22 the BoB thread posted 42 drafts at once."
    }],
    ["buildbetter-app/buildbetter#12641", {
      ref: "buildbetter-app/buildbetter#12641",
      number: 12641,
      title: "feat(mail-sync): record when a mailbox caught up (salesMailboxCaughtUpAt)",
      isDraft: true,
      bodySummary: "Based on main (#12623 landed).\n\n## What changes\n\n- When a mailbox becomes current after a real gap, the sync writes salesMailboxCaughtUpAt."
    }],
    ["buildbetter-app/buildbetter#12654", {
      ref: "buildbetter-app/buildbetter#12654",
      number: 12654,
      title: "fix(mail-sync): Gmail read deadline and Outlook folder budget",
      isDraft: true,
      bodySummary: "Follow-ups to #12623 from its reviews.\n\n## What changes\n\n1. A deadline on every Gmail read prevents hung sync workers."
    }],
    ["buildbetter-app/buildbetter#12658", {
      ref: "buildbetter-app/buildbetter#12658",
      number: 12658,
      title: "fix(mail-sync): the monitoring-only delta never passes unread mail at a page bound",
      isDraft: true,
      bodySummary: "Stacked on #12641.\n\nPartial reads at page boundaries never falsely mark a mailbox caught up."
    }],
    ["buildbetter-app/buildbetter#12666", {
      ref: "buildbetter-app/buildbetter#12666",
      number: 12666,
      title: "feat(bob): record sent draft counts per workspace",
      isDraft: false,
      bodySummary: "Tracks draft volume so the cap can roll out safely."
    }]
  ]);

  const card = buildSupervisorCard(groupedQuestion({
    title: "acme workspace: approve merges and release?",
    prRef: null,
    contextSnapshot: { repo: "buildbetter-app/buildbetter" },
    meta: {
      questionItemDefs: [
        { itemId: "q1-five", index: 1, label: null, question: "Merge #12651, #12640, #12641, #12654 and #12658, in that order?", context: "The other five questions are unchanged:", choices: ["Yes", "No"], freeText: true },
        { itemId: "q2-66", index: 2, label: null, question: "Merge #12666?", context: "The other five questions are unchanged:", choices: ["Yes", "No"], freeText: true }
      ]
    }
  }), { now: NOW, prCatalog });

  const q1Ctx = card.questionItems[0].context;
  assert.doesNotMatch(q1Ctx, /unchanged:/i);
  assert.match(q1Ctx, /#12651 \[DRAFT\]:.*half an emoji/i);
  assert.match(q1Ctx, /#12640 \[DRAFT\]:.*five lines/i);
  assert.match(q1Ctx, /#12641 \[DRAFT\]:.*salesMailboxCaughtUpAt/i);
  assert.match(q1Ctx, /#12654 \[DRAFT\]:.*Gmail read deadline/i);
  assert.match(q1Ctx, /#12658 \[DRAFT\]:.*unread mail/i);
  assert.match(card.questionItems[1].context, /#12666: Record sent draft counts/);
  assert.equal(card.questionItems[0].prs.length, 5);
  assert.equal(card.questionItems[0].prs[0].storySource, "body");

  // No 5-PR cap when repo is known: all 6 PRs appear in item.prs and context.
  const many = enrichQuestionItemsWithPrContext(
    [{ itemId: "q1", index: 1, question: "Merge #12651, #12640, #12641, #12654, #12658 and #12666?", context: null }],
    prCatalog,
    { defaultRepo: "buildbetter-app/buildbetter" }
  );
  assert.equal(many[0].prs.length, 6);
  assert.doesNotMatch(many[0].context, /\(\+\d+ more\)/);
  assert.match(many[0].context, /#12666: Record sent draft counts/);

  // Strict repo safety: on a merge ask with NO defaultRepo, never guess repo from bare PR number.
  const unguessed = enrichQuestionItemsWithPrContext(
    [{ itemId: "q1", index: 1, question: "Merge #12651, #12640?", context: null }],
    prCatalog,
    { defaultRepo: null }
  );
  assert.equal(unguessed[0].prs.length, 2);
  assert.equal(unguessed[0].prs[0].status, "unavailable");
  assert.match(unguessed[0].prs[0].reason, /repo unknown/i);
});

test("bold question stem without colon is never stripped, stray ** removed, duplicate options disambiguated, and 9-PR merge asks return all 9 stories", async () => {
  const { parseAgentSuppliedContext } = await import("../src/fleet/decision-context.js");
  const ask = [
    "1. **Should I fix the 7 new issues before merging?**",
    "2. **May I mark the 15 fixed comments resolved**, 8 on sales-svc and 7 on worker-svc?",
    "3. **Should the sample email material stay in the private sales-svc repo?**"
  ].join("\n");
  const items = extractQuestionItems(ask);
  assert.equal(items.length, 3);
  for (const it of items) {
    assert.match(it.question, /^[A-Za-z0-9]/, `question must not start with punctuation: ${it.question}`);
    assert.doesNotMatch(it.question, /\*\*/);
  }
  assert.match(items[1].question, /^May I mark the 15 fixed comments resolved/i);

  const ctxBlock = [
    "DECISION CONTEXT:",
    "Decision: Choose (1) new issues, (2) fixed comments, and (3) private data.",
    "Options:",
    "- New issues: fix now (adds 1 review round)",
    "- New issues: open follow-up issue",
    "- Fixed comments: close all 15",
    "- Fixed comments: leave open for manual check",
    "Verified: sales-svc:** all earlier review comments are fixed."
  ].join("\n");
  const parsed = parseAgentSuppliedContext(ctxBlock);
  assert.doesNotMatch(parsed.verified, /\*\*/);
  const optLabels = parsed.options.map((o) => o.label);
  assert.equal(new Set(optLabels.map((l) => l.toLowerCase())).size, 4, `expected 4 distinct options, got ${JSON.stringify(optLabels)}`);
  assert.equal(mainDecisionItem({ ...parsed, agentSupplied: true }, items), null, "must drop redundant Main decision restating items");

  // 9-PR merge ask with known repo: all 9 returned, empty body -> explicit 'No user story in the PR'.
  const nineCatalog = new Map();
  for (let n = 1201; n <= 1209; n += 1) {
    nineCatalog.set(`acme/app#${n}`, {
      ref: `acme/app#${n}`,
      number: n,
      title: `feat: change ${n}`,
      bodySummary: n === 1205 ? "" : `Users can now complete flow ${n} in one tap.`,
      isDraft: false,
      ciState: "SUCCESS",
      state: "OPEN"
    });
  }
  const nine = enrichQuestionItemsWithPrContext(
    [{ itemId: "q2", index: 2, question: "Merge #1201, #1202, #1203, #1204, #1205, #1206, #1207, #1208 and #1209, one at a time?", context: null }],
    nineCatalog,
    { defaultRepo: "acme/app" }
  );
  assert.equal(nine[0].prs.length, 9);
  assert.equal(nine[0].prs[4].userStory, "No user story in the PR");
  assert.equal(nine[0].prs[4].storySource, "missing");
  assert.match(nine[0].prs[0].userStory, /Users can now complete flow 1201/);
  assert.equal(nine[0].prs[0].storySource, "body");
});

test("composeItemsReply scopes approval notes when owner answers Yes to merge/deploy questions", () => {
  const items = extractQuestionItems([
    "1. Merge #12651, #12640, #12641, #12654 and #12658, in that order?",
    "2. Which font should we use?"
  ].join("\n"));

  const approvalReply = composeItemsReply(items, { answers: [{ itemId: items[0].itemId, answer: "Yes" }] });
  assert.match(approvalReply.text, /1\. Merge #12651, #12640, #12641, #12654 and #12658, in that order\? — Yes/);
  assert.ok(approvalReply.text.includes(SCOPED_ANSWERS_NOTE));
  assert.doesNotMatch(approvalReply.text, /do not approve any merge, deploy, permission or other action/i);

  const nonActionReply = composeItemsReply(items, { answers: [{ itemId: items[1].itemId, answer: "Inter" }] });
  assert.ok(nonActionReply.text.includes(ANSWERS_ONLY_NOTE));
  assert.match(nonActionReply.text, /2\. Inter/);
});

test("settledAsk does not close an open agent-ask when agent replies that open questions are unchanged", async () => {
  const { settledAsk } = await import("../src/fleet/supervisor.js");
  const openAsk = {
    id: "fq_unchanged",
    kind: "agent-ask",
    status: "open",
    threadKey: "paseo:srv.bilbao",
    agentAskedAt: "2026-12-23T16:46:57.000Z",
    createdAt: "2026-12-23T16:46:57.000Z"
  };
  const unchangedThread = {
    lastAgentAt: "2026-12-23T16:51:04.000Z",
    lastAgentText: "Main has moved on again, but nothing in it affects the frozen app version. Spencer's five open questions are unchanged. Nothing further has been merged."
  };
  assert.equal(settledAsk(openAsk, { thread: unchangedThread }), null);

  const movedOnThread = {
    lastAgentAt: "2026-12-23T16:55:00.000Z",
    lastAgentText: "All five PRs are merged and verified in staging. Closing this out."
  };
  assert.equal(settledAsk(openAsk, { thread: movedOnThread }), "agent moved on: no longer asks");
});
