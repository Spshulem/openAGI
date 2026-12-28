import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { buildSupervisorCard, buildSupervisorDeck } from "../src/fleet/cards.js";
import { isFinishedNoticeCard } from "../src/fleet/coordinator.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { applyOutcome, sessionOutcome } from "../src/fleet/session-outcomes.js";

const now = Date.parse("2026-12-21T10:00:00Z");
const key = "paseo:srv.device";
const goal = "Queue messages and interrupt active turns";
const report = "Portal sign-in is complete. Staging candidate 31bd4c2 passed. The release cut failed. Blocked: Fold phone is missing from the Mac device list. Please re-enable Wireless debugging on the Fold.";
const notice = (name, body, title = "Check links: finished") => ({
  dedupeKey: "completed:" + name, kind: "completed", threadKey: name,
  title, body, options: ["Got it"], status: "open"
});
const session = { key, title: goal, agentStatus: "waiting", kind: "paseo", lastAgentText: report,
  lastAgentAt: new Date(now - 1000).toISOString(), meta: { requiresAttention: true, attentionReason: "finished" } };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-outcome-"));
  const sent = [];
  const sup = new FleetSupervisor({ dataDir: dir, enableWatcher: false, forceMode: "observe",
    deps: { now: () => now, executor: { deliver: async input => { sent.push(input); return { status: "sent" }; } } } });
  t.after(() => { sup.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const route = createFleetRoute({ supervisor: sup });
  const post = (endpoint, body) => route("POST", endpoint, new URL("http://localhost" + endpoint), async () => body);
  return { sup, sent, post };
}

test("a live device blocker replaces stale completion copy in both payloads and retries only its session", async t => {
  for (const surface of ["questions", "cards"]) {
    const { sup, sent, post } = fixture(t);
    const q = sup.store.upsertQuestion({
      dedupeKey: "completed:" + key,
      kind: "owner-step",
      threadKey: key,
      title: goal,
      body: "Sign in to the requested portals.",
      options: ["Done, retry"],
      meta: { ownerBlocker: "true" }
    });
    sup.lastThreads.set(key, session);
    sup.lastThreads.set("paseo:srv.other", { ...session, key: "paseo:srv.other" });
    sup.store.recordCompiledDecision(q.id, {
      version: 3,
      questionId: q.id,
      threadKey: key,
      status: "ready",
      verdict: "needs_owner",
      compiledAt: new Date(now).toISOString(),
      sourceHash: "h_dev",
      project: "OpenAGI",
      subchannel: null,
      title: goal,
      situation: "Staging candidate 31bd4c2 passed. The release cut failed.",
      blocker: "Fold phone is missing from the Mac device list.",
      ask: "On the Fold, open Developer options and turn Wireless debugging on. Then tap Done, retry.",
      goal,
      pr: null,
      options: [{
        id: "opt_1",
        value: "Done, retry",
        label: "Done, retry",
        summary: "Retries blocked device verification.",
        tradeoffs: "None",
        consequence: "Tells the agent to retry wireless debugging verification.",
        after: "Agent rechecks Fold connection.",
        undo: "easy",
        undoHow: null,
        adminBypass: false,
        recommended: true,
        recommendedBecause: "Required physical step",
        requiresInput: false,
        inputPrompt: null
      }],
      recommendation: {
        optionValue: "Done, retry",
        label: "Done, retry",
        rationale: "On the Fold, open Developer options and turn Wireless debugging on.",
        confidence: "high"
      },
      media: [],
      links: [],
      autoHandle: { eligible: false, action: null, reason: "Physical device step", crossedRedLine: true, redLineCode: "HUMAN_STEP", executedAt: null, executionDetail: null },
      critic: { passed: true, passNumber: 1, gradedAt: new Date(now).toISOString(), scores: { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 }, failedGates: [], issues: [], selfFetchAttempted: false, askBackAttempted: false, askBackCount: 0, askBackRoute: null, askBackAt: null, askBackQuestion: null, askBackDeadlineAt: null }
    });
    const { questions, cards } = sup.getState();
    const card = cards.find(c => c.id === q.id);
    assert.equal(card.kind, "blocker");
    assert.equal(card.needsYou, true);
    assert.equal(card.headline, goal);
    assert.equal(questions[0].decisionHeadline, goal);
    assert.deepEqual(questions[0].options, ["Done, retry"]);
    assert.match(card.summary, /31bd4c2.*cut failed/);
    assert.doesNotMatch(JSON.stringify(card), /Session finished|Got it/i);
    assert.equal(sent.length, 0);
    const res = surface === "questions"
      ? await post("/fleet/api/questions/" + q.id, { answer: "Done, retry" })
      : await post("/fleet/api/cards/" + q.id + "/act", { op: card.primaryAction.op, value: card.primaryAction.value });
    assert.equal(res.status, 200);
    assert.deepEqual(sent.map(s => s.thread.key), [key]);
    assert.match(sent[0].message, /retry the blocked verification/i);
    assert.doesNotMatch(sent[0].message, /portal|31bd4c2/i);
  }
  const legacyOutcome = sessionOutcome(notice(key, "Sign in to the requested portals."), { thread: session });
  assert.equal(legacyOutcome?.kind, "blocker");
  assert.deepEqual(legacyOutcome?.options, ["Done, retry"]);
});

test("stale device retry does not send after a new turn", async t => {
  const { sup, sent } = fixture(t);
  const q = sup.store.upsertQuestion(notice(key, report));
  sup.lastThreads.set(key, { ...session, agentStatus: "running", lastAgentText: "I am checking the connection." });
  const result = await sup.answerQuestion(q.id, "Done, retry");
  assert.equal(result.delivery.status, "blocked");
  assert.equal(sent.length, 0);
});

test("waiting and actual owner questions outrank completion and use the bound goal", () => {
  for (const [agentStatus, lastAgentText, kind] of [
    ["waiting", "Waiting for CI to finish.", "waiting"],
    ["idle", "Which region should I use?", "blocker"]
  ]) {
    const out = sessionOutcome({ ...notice(key, "Done."), id: "notice" }, {
      thread: { ...session, agentStatus, lastAgentText },
      goal: { goal: "Verify message delivery" }
    });
    const base = buildSupervisorCard({ ...notice(key, "Done."), id: "notice" }, {
      threadsByKey: new Map([[key, { ...session, agentStatus, lastAgentText }]]),
      activeGoalResolver: () => ({ goal: "Verify message delivery" })
    });
    const card = applyOutcome(base, out);
    assert.equal(card.kind, kind);
    assert.equal(isFinishedNoticeCard(card), false);
    assert.equal(card.needsYou, kind === "blocker");
    assert.equal(card.decisionHeadline, "Verify message delivery");
    assert.doesNotMatch(card.recommendation, /finished/i);
  }
});

test("empty receipts close silently but shipped results keep their PR, CI and archive action", t => {
  const emptyOutcome = sessionOutcome(notice(key, "Done."), { thread: { ...session, agentStatus: "idle", lastAgentText: "Done." } });
  assert.equal(emptyOutcome, null);
  assert.equal(buildSupervisorCard({ ...notice(key, "Done."), id: "empty_1" }), null);

  const ref = "acme/mobile#42";
  const shippedOutcome = sessionOutcome({ ...notice("paseo:srv.ship", "Shipped the offline queue in PR #42."), prRef: ref }, {
    pr: { ref, state: "MERGED", ci: { state: "SUCCESS" } }
  });
  assert.equal(shippedOutcome?.kind, "completed");
  assert.equal(shippedOutcome?.owner, false);
  assert.match(shippedOutcome?.summary ?? "", /offline queue.*merged.*CI passed/);
  assert.equal(shippedOutcome?.primary?.value, "https://github.com/acme/mobile/pull/42");
  assert.equal(shippedOutcome?.primary?.label, "Open PR");
  assert.deepEqual(shippedOutcome?.options, []);
  for (const thread of [null, "codex:no-archive"]) {
    assert.equal(sessionOutcome(notice(thread, "Updated the documentation.")), null);
  }
});

test("sweep results collapse before delivery; archiving the digest leaves owner blockers open", t => {
  const { sup, sent } = fixture(t);
  const members = [];
  for (let n = 1; n <= 10; n++) {
    const ref = "acme/mobile#" + n;
    const pr = { ref, state: "OPEN", ci: { state: n === 2 ? "FAILURE" : "SUCCESS" } };
    sup.lastPrs.set(ref, pr);
    const q = sup.store.upsertQuestion({ ...notice("paseo:srv.s" + n, "Reviewed the patch.", "Sweep g" + n + ": finished"), prRef: ref });
    members.push({ q, outcome: sessionOutcome(q, { pr }) });
  }
  assert.ok(members.every((m) => m.outcome?.sweep === true));
  assert.match(members[1].outcome?.summary ?? "", /mobile#2.*CI failed/);
  assert.match(members[9].outcome?.summary ?? "", /mobile#10.*CI passed/);
  const blocker = sup.store.upsertQuestion({ ...notice(key, report, "Sweep g11: finished"), kind: "owner-step", meta: { ownerBlocker: "true" } });
  for (const m of members) sup.dismissQuestion(m.q.id);
  assert.ok(members.every(m => sup.store.question(m.q.id).status !== "open"));
  assert.equal(sup.store.question(blocker.id).status, "open");
  assert.equal(sent.length, 0);
});

test("a scan records the physical step instead of a completion and never stores empty receipts", async t => {
  const { sup, sent } = fixture(t);
  const idle = { ...session, key: "paseo:srv.empty", agentStatus: "idle", lastAgentText: "Done." };
  const items = [session, idle].map(thread => ({ thread, classified: { state: "idle-no-pr" } }));
  const byKey = new Map(items.map(({ thread }) => [thread.key, thread]));
  sup.lastThreads = byKey;
  await sup.act([], { items, byKey, mode: "observe", config: sup.config, started: now, skipReview: true });
  const open = sup.store.openQuestions();
  assert.deepEqual(open.map(q => [q.threadKey, q.kind, q.options]), [[key, "owner-step", ["Done, retry"]]]);
  assert.equal(sent.length, 0);
});

test("a newly blocked session cannot be archived by a stale completion button", async t => {
  const { sup } = fixture(t);
  const q = sup.store.upsertQuestion(notice(key, "Verified offline queue delivery."));
  assert.equal(sup.getState().cards[0].primaryAction.op, "archive_session");
  sup.lastThreads.set(key, session);
  sup.archiveThread = async () => assert.fail("must not archive");
  const outcome = await sup.actCard(q.id, { op: "archive_session", confirmed: true });
  assert.equal(outcome.status, "blocked");
  assert.equal(sup.store.question(q.id).status, "open");
});

test("Kudos #12588 outcome strips chopped fragments, ignores stale gate reason, and offers concrete AWS/Mac actions", () => {
  const kudosKey = "paseo:srv_YPz-2GSDPtzJ.07148c71-23db-42c4-8b8a-03e7a596bbbc";
  const kudosPr = "buildbetter-app/buildbetter#12588";
  const chopped = "…in as Mélanie without production access. Each sign-in code only lasts a few minutes, so I won't generate a fourth until you're at your Mac. When you are, tell me and I'll load a fresh code into the AWS tab for you to approve as `sshulem`.";
  const kudosQuestion = {
    dedupeKey: "completed:" + kudosKey,
    kind: "owner-step",
    threadKey: kudosKey,
    prRef: kudosPr,
    title: "Kudos integration questions & call reply",
    body: chopped,
    options: ["Answer question"],
    meta: { ownerBlocker: "true" },
    status: "open",
    id: "fq_kudos_outcome"
  };
  const kudosThread = {
    key: kudosKey,
    title: "Kudos integration questions & call reply",
    agentStatus: "waiting",
    kind: "paseo",
    lastAgentText: chopped,
    lastAgentAt: new Date(now - 60_000).toISOString(),
    meta: { requiresAttention: true, attentionReason: "finished" }
  };
  const kudosPrObj = { ref: kudosPr, state: "OPEN", ci: { state: "SUCCESS" } };
  const legacyOutcome = sessionOutcome(kudosQuestion, { thread: kudosThread, pr: kudosPrObj, verified: true });
  assert.equal(legacyOutcome?.kind, "blocker");
  assert.doesNotMatch(legacyOutcome?.summary ?? "", /^\.\.\.in as|^…in as/i);
  assert.deepEqual(legacyOutcome?.options, ["I'm at my Mac — send fresh code", "Wait until later"]);

  const card = buildSupervisorCard({
    ...kudosQuestion,
    compiledDecision: {
      version: 3,
      questionId: "fq_kudos_outcome",
      threadKey: kudosKey,
      status: "ready",
      verdict: "needs_owner",
      compiledAt: new Date(now).toISOString(),
      sourceHash: "h_kudos",
      project: "BuildBetter",
      subchannel: null,
      title: "Kudos integration questions & call reply",
      situation: "Each sign-in code only lasts a few minutes; agent will load a fresh AWS code for sshulem when you are at your Mac.",
      blocker: "Needs a fresh sign-in code when you're at your Mac.",
      ask: "Load a fresh AWS sign-in code now?",
      goal: "Complete Kudos AWS integration",
      pr: { ref: kudosPr, title: "Kudos integration", ciState: "SUCCESS", url: `https://github.com/buildbetter-app/buildbetter/pull/12588` },
      options: [
        { id: "opt_1", value: "I'm at my Mac — send fresh code", label: "I'm at my Mac — send fresh code", summary: "Generates fresh code.", tradeoffs: "Requires immediate 2FA approval.", consequence: "Loads fresh AWS code in browser.", after: "You approve AWS login.", undo: "easy", undoHow: null, adminBypass: false, recommended: true, recommendedBecause: "Ready to proceed", requiresInput: false, inputPrompt: null },
        { id: "opt_2", value: "Wait until later", label: "Wait until later", summary: "Holds code generation.", tradeoffs: "Delays Kudos work.", consequence: "Pauses until later.", after: "Card stays snoozed.", undo: "easy", undoHow: null, adminBypass: false, recommended: false, recommendedBecause: null, requiresInput: false, inputPrompt: null }
      ],
      recommendation: { optionValue: "I'm at my Mac — send fresh code", label: "I'm at my Mac — send fresh code", rationale: "Agent is ready once you are at your Mac.", confidence: "high" },
      media: [],
      links: [],
      autoHandle: { eligible: false, action: null, reason: "Human credential step", crossedRedLine: true, redLineCode: "HUMAN_STEP", executedAt: null, executionDetail: null },
      critic: { passed: true, passNumber: 1, gradedAt: new Date(now).toISOString(), scores: { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 }, failedGates: [], issues: [], selfFetchAttempted: false, askBackAttempted: false, askBackCount: 0, askBackRoute: null, askBackAt: null, askBackQuestion: null, askBackDeadlineAt: null }
    }
  }, {
    threadsByKey: new Map([[kudosKey, kudosThread]]),
    prsByKey: new Map([[kudosPr, kudosPrObj]])
  });
  assert.equal(card.kind, "blocker");
  assert.doesNotMatch(card.summary, /^\.\.\.in as|^…in as/i);
  assert.doesNotMatch(card.summary, /load a\.{3}$|load a…$/i);
  assert.doesNotMatch(card.decisionFact, /BuildBot3 full run missing/i);
  assert.doesNotMatch(card.recommendation, /Reply to the session with your decision\./i);
  assert.deepEqual(card.options, ["I'm at my Mac — send fresh code", "Wait until later"]);
});

test("open real agent-ask suppresses duplicate owner-step emission and resolves stale owner-step", async t => {
  const { sup } = fixture(t);
  const kudosKey = "paseo:srv.kudos";
  const staleOutcome = sup.store.upsertQuestion({
    dedupeKey: "completed:" + kudosKey,
    kind: "owner-step",
    threadKey: kudosKey,
    title: "Kudos integration questions & call reply",
    body: "Each sign-in code expired."
  });
  const thread = {
    ...session,
    key: kudosKey,
    title: "Kudos integration questions & call reply",
    agentStatus: "waiting",
    lastAgentText: "Each sign-in code expired; tell me when you're at your Mac so I can load a fresh AWS code."
  };
  const activeAsk = sup.store.upsertQuestion({
    dedupeKey: "ask:" + kudosKey + ":latest",
    kind: "agent-ask",
    threadKey: kudosKey,
    title: "Kudos AWS sign-in?",
    body: "Tell me when you're at your Mac.",
    options: ["At my Mac", "Wait"]
  });
  const items = [{ thread, classified: { state: "needs-human", reason: "agent asked" } }];
  const byKey = new Map([[kudosKey, thread]]);
  sup.lastThreads = byKey;
  await sup.act([], { items, byKey, mode: "observe", config: sup.config, started: now, skipReview: true });
  assert.equal(sup.store.openQuestions().filter((q) => q.threadKey === kudosKey && q.kind === "owner-step" && q.id !== staleOutcome.id).length, 0);
  // Upserting the real decision via act() also keeps no duplicate owner-step.
  await sup.act([{
    threadKey: kudosKey,
    action: "ask-user",
    playbook: null,
    question: {
      kind: "agent-ask",
      dedupeKey: "ask:" + kudosKey + ":fresh",
      threadKey: kudosKey,
      title: "Kudos AWS sign-in?",
      body: "Tell me when you're at your Mac.",
      options: ["At my Mac", "Wait"],
      agentAskedAt: new Date(now).toISOString()
    }
  }], { items: [], byKey, mode: "observe", config: sup.config, started: now, skipReview: true });
  assert.equal(sup.store.question(staleOutcome.id).status, "resolved");
  assert.ok(activeAsk.id);
});

test("Product Theory card uses concise title, humanizes tables, extracts owner decision, and never emits blank Answer question", () => {
  const ptKey = "paseo:srv_YPz-2GSDPtzJ.e5974878-6dbf-4b91-abf5-fb6d2898aeb8";
  const ptReport = [
    "Current state as of Dec 22:",
    "| Film | Script | Footage/render | Current blocker |",
    "| --- | --- | --- | --- |",
    "| The Line | Draft direction exists | Not rendered | Needs Spencer's script lock |",
    "| Cheat Code | Draft outline ready | Not rendered | Needs Spencer's lock |",
    "",
    "The next owner decision is to lock The Line and Cheat Code, and separately approve the Aman footage/source path."
  ].join("\n");
  const ptQuestion = {
    dedupeKey: "completed:" + ptKey,
    kind: "owner-step",
    threadKey: ptKey,
    title: "Product Theory — The Line + Cheat Code",
    body: ptReport,
    options: ["Answer question"],
    meta: { ownerBlocker: "true" },
    status: "open",
    id: "fq_pt_outcome"
  };
  const ptThread = {
    key: ptKey,
    title: "Product Theory — The Line + Cheat Code",
    agentStatus: "waiting",
    kind: "paseo",
    lastAgentText: ptReport,
    lastAgentAt: new Date(now - 60_000).toISOString(),
    meta: { requiresAttention: true, attentionReason: "finished" }
  };
  const legacyOutcome = sessionOutcome(ptQuestion, {
    thread: ptThread,
    goal: { goal: "Own Spencer Shulem's new Product Theory short film and separate second script." }
  });
  assert.match(legacyOutcome?.summary ?? "", /The Line:/);
  assert.match(legacyOutcome?.decision ?? "", /lock The Line and Cheat Code/i);
  assert.deepEqual(legacyOutcome?.options, ["Approve & proceed", "Hold / give feedback"]);

  const card = buildSupervisorCard({
    ...ptQuestion,
    compiledDecision: {
      version: 3,
      questionId: "fq_pt_outcome",
      threadKey: ptKey,
      status: "ready",
      verdict: "needs_owner",
      compiledAt: new Date(now).toISOString(),
      sourceHash: "h_pt",
      project: "Product Theory",
      subchannel: null,
      title: "Product Theory — The Line + Cheat Code",
      situation: "The Line: Draft direction exists · Needs Spencer's script lock. Cheat Code: Draft outline ready · Needs Spencer's lock.",
      blocker: "Needs Spencer's script lock for both films.",
      ask: "Lock The Line and Cheat Code, and separately approve the Aman footage/source path?",
      goal: "Ship Product Theory short films",
      pr: null,
      options: [
        { id: "opt_1", value: "Approve & proceed", label: "Approve & proceed", summary: "Locks scripts and footage path.", tradeoffs: "Commits creative direction.", consequence: "Moves both films to render.", after: "Agent starts rendering.", undo: "easy", undoHow: null, adminBypass: false, recommended: true, recommendedBecause: "Unblocks rendering", requiresInput: false, inputPrompt: null },
        { id: "opt_2", value: "Hold / give feedback", label: "Hold / give feedback", summary: "Keeps scripts open for edits.", tradeoffs: "Delays render.", consequence: "Waits for your script feedback.", after: "Scripts remain draft.", undo: "easy", undoHow: null, adminBypass: false, recommended: false, recommendedBecause: null, requiresInput: true, inputPrompt: "Share script feedback" }
      ],
      recommendation: { optionValue: "Approve & proceed", label: "Approve & proceed", rationale: "Lock scripts to begin rendering.", confidence: "high" },
      media: [],
      links: [],
      autoHandle: { eligible: false, action: null, reason: "Creative direction decision", crossedRedLine: true, redLineCode: "SUBJECTIVE_UX", executedAt: null, executionDetail: null },
      critic: { passed: true, passNumber: 1, gradedAt: new Date(now).toISOString(), scores: { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 }, failedGates: [], issues: [], selfFetchAttempted: false, askBackAttempted: false, askBackCount: 0, askBackRoute: null, askBackAt: null, askBackQuestion: null, askBackDeadlineAt: null }
    }
  }, {
    threadsByKey: new Map([[ptKey, ptThread]]),
    activeGoalResolver: () => ({
      goal: "Own Spencer Shulem's new Product Theory short film and separate second script. This is an intentional fresh session because the migrated session was stale."
    })
  });
  assert.equal(card.headline, "Product Theory — The Line + Cheat Code");
  assert.doesNotMatch(card.summary, /Film\s*·\s*Script\s*·\s*Footage\/render/i);
  assert.match(card.summary, /The Line:/);
  assert.match(card.brief.decision, /lock The Line and Cheat Code/i);
  assert.deepEqual(card.options, ["Approve & proceed", "Hold / give feedback"]);
  assert.doesNotMatch(card.recommendation, /Reply to the session with your decision\./i);

  const legacyVague = sessionOutcome({
    dedupeKey: "completed:" + ptKey + ":vague",
    kind: "owner-step",
    threadKey: ptKey,
    title: "Product Theory — status note",
    body: "Draft notes are updated in the workspace.",
    options: ["Answer question"],
    meta: { ownerBlocker: "true" }
  }, { now, thread: { key: ptKey, lastAgentText: "Draft notes are updated in the workspace.", lastAgentAt: new Date(now - 60_000).toISOString() } });
  assert.deepEqual(legacyVague?.options ?? [], []);
});
