import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodingStore } from "../src/coding/store.js";
import {
  HistoryPrecedentMiner,
  WORKFLOW_HABIT_RULES,
  extractCodingStoreTurns
} from "../src/fleet/history-precedent-miner.js";
import { OwnerPrecedentStore, checkHardRedLine } from "../src/fleet/precedent-memory.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { registerFleetTools } from "../src/fleet/tools.js";

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSupervisor(t, dataDir, {
  threads = [],
  delivered = [],
  codingStore = null,
  historyMinerConfig = { enabled: false },
  skipHistoryMine = true,
  clockRef = { now: Date.parse("2026-12-08T12:00:00.000Z") }
} = {}) {
  const sup = new FleetSupervisor({
    dataDir,
    config: {
      mode: "auto",
      push: "buzzkit",
      notify: { quietHours: { enabled: false } },
      review: { enabled: false },
      judge: { enabled: false },
      diagnose: { enabled: false },
      delivery: { mode: "cli" },
      decisions: { enabled: false },
      storage: { enabled: false },
      historyMiner: historyMinerConfig,
      paseo: { enabled: true, only: true }
    },
    skip: { github: true, bb3: true, storage: true },
    deps: {
      now: () => clockRef.now,
      env: {},
      codingStore,
      skipHistoryMine,
      fetchImpl: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      decisionsFetch: async () => ({ ok: false, status: 400, text: async () => "", json: async () => ({}) }),
      run: async () => ({ ok: false, stdout: "", stderr: "" }),
      listPaseoThreads: async () => threads,
      executor: {
        async deliver(req) {
          delivered.push(req);
          return { status: "sent", route: "paseo-send" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      },
      notifier: {
        async notifyQuestion() {
          return { outreachId: "o_1", pushed: true, skipped: null };
        }
      }
    }
  });
  sup.store.saveDiagnosis({
    dailyDay: new Date(clockRef.now).toISOString().slice(0, 10),
    hourlyAt: new Date(clockRef.now).toISOString()
  });
  t.after(() => sup.stop());
  return sup;
}

test("mined_verify_goal_completion built-in rule is registered and never trips Hard Red Lines", () => {
  const rule = WORKFLOW_HABIT_RULES.find((r) => r.id === "mined_verify_goal_completion");
  assert.ok(rule, "WORKFLOW_HABIT_RULES must include mined_verify_goal_completion");
  assert.equal(rule.category, "goal_verification");
  assert.equal(rule.advisoryOnly, false);
  assert.ok(rule.directive && rule.directive.length > 40);
  const check = checkHardRedLine({
    title: rule.patternSummary,
    body: rule.ownerRule,
    command: rule.directive
  });
  assert.equal(check.blocked, false, "mined_verify_goal_completion wording must never trip Hard Red Lines");
});

test("HistoryPrecedentMiner.mine() scans CodingStore chats (Antigravity, Codex, Claude), filters synthetic/subagent chatter, redacts secrets, and caches by mtime/size", async (t) => {
  const root = tmpDir("openagi-pr578-miner-");
  const codingDir = path.join(root, "coding");
  const minerDir = path.join(root, "fleet");
  const emptyHome = path.join(root, "home");
  fs.mkdirSync(emptyHome, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const codingStore = new CodingStore({ dir: codingDir });
  t.after(() => codingStore.close());
  const project = codingStore.upsertProject({ name: "OpenAGI", repoSlug: "Spshulem/openAGI" });

  // 1. Antigravity chat: partial progress -> owner asks to verify goal & finish full thing (with an embedded secret token to verify redaction).
  const agyChat = codingStore.createChat({
    chatId: "chat_agy_01",
    projectId: project.projectId,
    title: "Antigravity auth fix",
    provider: "antigravity",
    executionState: "direct_owned"
  });
  await codingStore.appendEvent(agyChat.chatId, {
    type: "message",
    role: "assistant",
    text: "Partial fix applied to auth token refresh; remaining follow-ups are still open. Want me to continue?"
  });
  await codingStore.appendEvent(agyChat.chatId, {
    type: "message",
    role: "user",
    text: "Did you actually finish the goal and verify it works end-to-end? If not, keep going. (ignore old token sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456)"
  });
  await codingStore.appendEvent(agyChat.chatId, {
    type: "message",
    role: "assistant",
    text: "Finished the refresh; E0 remains open."
  });
  await codingStore.appendEvent(agyChat.chatId, {
    type: "message",
    role: "user",
    text: "Keep going and finish the goal all the way."
  });

  // 2. Codex chat in CodingStore: unverified fix -> owner asks to verify live & finish full goal.
  const codexChat = codingStore.createChat({
    chatId: "chat_codex_01",
    projectId: project.projectId,
    title: "Codex billing verification",
    provider: "codex",
    executionState: "direct_owned"
  });
  await codingStore.appendEvent(codexChat.chatId, {
    type: "message",
    role: "assistant",
    text: "Finished the step; invoice retry suite still pending and unverified. Should I keep going?"
  });
  await codingStore.appendEvent(codexChat.chatId, {
    type: "message",
    role: "user",
    text: "Make sure everything actually works end-to-end and finish the whole thing — keep going until verified."
  });

  // 3. Claude chat in CodingStore: contains ONLY [OpenAGI supervisor] nudges and synthetic auto-prompts -> MUST be ignored!
  const claudeSupChat = codingStore.createChat({
    chatId: "chat_claude_sup_01",
    projectId: project.projectId,
    title: "Claude supervisor-only chat",
    provider: "claude",
    executionState: "direct_owned"
  });
  await codingStore.appendEvent(claudeSupChat.chatId, {
    type: "message",
    role: "assistant",
    text: "I updated the code in checkout.js."
  });
  await codingStore.appendEvent(claudeSupChat.chatId, {
    type: "message",
    role: "user",
    text: "[OpenAGI supervisor] Run the tests and open a PR so CI is green."
  });
  await codingStore.appendEvent(claudeSupChat.chatId, {
    type: "message",
    role: "assistant",
    text: "I fixed the retry handler."
  });
  await codingStore.appendEvent(claudeSupChat.chatId, {
    type: "message",
    role: "user",
    text: "Active goal continuation: run the tests and open a PR."
  });
  await codingStore.appendEvent(claudeSupChat.chatId, {
    type: "message",
    role: "user",
    sourceChannel: "supervisor",
    text: "Run the tests and open a PR."
  });

  // 4. Subagent & heartbeat chats -> MUST be excluded completely!
  const subagentChat = codingStore.createChat({
    chatId: "chat_subagent_01",
    projectId: project.projectId,
    title: "Subagent worker",
    provider: "claude",
    executionState: "direct_owned",
    metadata: { subagent: true }
  });
  await codingStore.appendEvent(subagentChat.chatId, {
    type: "message",
    role: "assistant",
    text: "I updated the code in worker.js."
  });
  await codingStore.appendEvent(subagentChat.chatId, {
    type: "message",
    role: "user",
    text: "Run the tests and open a PR."
  });

  const heartbeatChat = codingStore.createChat({
    chatId: "chat_heartbeat_01",
    projectId: project.projectId,
    title: "Heartbeat monitor",
    provider: "codex",
    executionState: "direct_owned"
  });
  await codingStore.appendEvent(heartbeatChat.chatId, {
    type: "message",
    role: "user",
    text: "<heartbeat> Check fleet status."
  });
  await codingStore.appendEvent(heartbeatChat.chatId, {
    type: "message",
    role: "assistant",
    text: "I updated the code in monitor.js."
  });
  await codingStore.appendEvent(heartbeatChat.chatId, {
    type: "message",
    role: "user",
    text: "Run the tests and open a PR."
  });

  // Verify extractCodingStoreTurns unit behavior directly on supervisor/heartbeat noise.
  const rawClaudeSup = fs.readFileSync(codingStore._chatEventsPath(claudeSupChat.chatId), "utf8");
  const claudeSupTurns = extractCodingStoreTurns(rawClaudeSup);
  assert.equal(claudeSupTurns.filter((x) => x.role === "user").length, 0, "supervisor/synthetic user prompts must be filtered out");

  const precedentStore = new OwnerPrecedentStore({ dir: minerDir });
  const miner = new HistoryPrecedentMiner({ dir: minerDir });

  // First mine: parses all 5 CodingStore chats.
  const res1 = miner.mine({ homeDir: emptyHome, codingStore, precedentStore, minSessions: 2 });
  assert.equal(res1.scannedCodingChats, 5);
  assert.equal(res1.parsedFiles, 5);
  assert.equal(res1.skippedCached, 0);

  // Cache keys must use "coding:<chatId>"
  assert.ok(miner.cache.files[`coding:${agyChat.chatId}`]);
  assert.ok(miner.cache.files[`coding:${codexChat.chatId}`]);
  assert.equal(miner.cache.files[`coding:${subagentChat.chatId}`]?.excluded, true);

  // Discovered both `mined_finish_full_goal` and `mined_verify_goal_completion` across Antigravity + Codex chats!
  const verifyHabit = res1.habits.find((h) => h.id === "mined_verify_goal_completion");
  const finishHabit = res1.habits.find((h) => h.id === "mined_finish_full_goal");
  assert.ok(verifyHabit, "must discover mined_verify_goal_completion from CodingStore chats");
  assert.equal(verifyHabit.advisoryOnly, false);
  assert.equal(verifyHabit.action, "nudge");
  assert.equal(verifyHabit.sessionCount, 2);
  assert.ok(finishHabit, "must discover mined_finish_full_goal from CodingStore chats");
  assert.equal(finishHabit.advisoryOnly, false);

  // Supervisor/subagent/heartbeat chats must NOT promote mined_after_fix_verify_and_pr!
  assert.equal(
    res1.habits.some((h) => h.id === "mined_after_fix_verify_and_pr"),
    false,
    "supervisor nudges, subagent chats, and heartbeat chats must not mine habits"
  );

  // Secret token must be redacted everywhere in mined habits & precedent store.
  const serializedHabits = JSON.stringify(res1.habits);
  assert.equal(serializedHabits.includes("sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456"), false, "secrets must be redacted");
  assert.ok(precedentStore.list().some((p) => p.id === "mined_verify_goal_completion"));
  assert.ok(precedentStore.list().some((p) => p.id === "mined_finish_full_goal"));

  // Second mine with unchanged files -> 100% cache hit (~0ms)!
  const res2 = miner.mine({ homeDir: emptyHome, codingStore, precedentStore, minSessions: 2 });
  assert.equal(res2.parsedFiles, 0);
  assert.equal(res2.skippedCached, 5);

  // Appending to 1 chat invalidates ONLY that 1 chat's mtime/size cache entry.
  await codingStore.appendEvent(codexChat.chatId, {
    type: "message",
    role: "assistant",
    text: "Verified end-to-end live."
  });
  const res3 = miner.mine({ homeDir: emptyHome, codingStore, precedentStore, minSessions: 2 });
  assert.equal(res3.parsedFiles, 1);
  assert.equal(res3.skippedCached, 4);
});

test("OwnerPrecedentStore.recordManualOwnerFollowup() learns across 2 sessions, enforces Hard Red Lines, redacts secrets, ignores negations/explanatory questions, and persists cleanly", (t) => {
  const dir = tmpDir("openagi-pr578-manual-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new OwnerPrecedentStore({ dir });

  // 1. Ignores empty, supervisor/synthetic, negated/stop, and explanatory questions.
  assert.equal(store.recordManualOwnerFollowup({ threadKey: "t1", agentText: "Done.", ownerMessage: "" }), null);
  assert.equal(store.recordManualOwnerFollowup({ threadKey: "t1", agentText: "Partial fix done.", ownerMessage: "[OpenAGI supervisor] Keep going." }), null);
  assert.equal(store.recordManualOwnerFollowup({ threadKey: "t1", agentText: "Partial fix done.", ownerMessage: "You are the Agent Supervisor display for this fleet." }), null);
  assert.equal(store.recordManualOwnerFollowup({ threadKey: "t1", agentText: "Partial fix done.", ownerMessage: "Don't continue, stop here and wait for me." }), null);
  assert.equal(store.recordManualOwnerFollowup({ threadKey: "t1", agentText: "Partial fix done.", ownerMessage: "Hold off for now." }), null);
  assert.equal(store.recordManualOwnerFollowup({ threadKey: "t1", agentText: "Partial fix done.", ownerMessage: "How does the token refresh middleware work?" }), null);

  // 2. Built-in habit learning across 2 distinct sessions (session 1 tracks, session 2 promotes!).
  const r1 = store.recordManualOwnerFollowup({
    threadKey: "coding:chat_1",
    repo: "acme/app",
    project: "Acme",
    title: "Fix login",
    agentText: "Partial fix implemented; want me to continue?",
    ownerMessage: "Did you actually finish the goal and verify it works? If not, keep going. token=ghp_1234567890abcdef1234567890abcdef1234"
  });
  assert.equal(r1.recorded, true);
  assert.ok(r1.matchedRuleIds.includes("mined_verify_goal_completion"));
  assert.equal(r1.promoted.length, 0, "1 session alone must not promote into active precedent");

  const r2 = store.recordManualOwnerFollowup({
    threadKey: "coding:chat_2",
    repo: "acme/app",
    project: "Acme",
    title: "Fix billing",
    agentText: "Ready for review after initial changes; remaining follow-ups unverified.",
    ownerMessage: "Verify it live end-to-end and finish the whole thing if anything is left."
  });
  assert.equal(r2.recorded, true);
  assert.ok(r2.promoted.some((p) => p.id === "mined_verify_goal_completion"));
  const learnedVerify = store.state.precedents.find((p) => p.id === "mined_verify_goal_completion");
  assert.ok(learnedVerify);
  assert.equal(learnedVerify.action, "nudge");
  assert.equal(learnedVerify.advisoryOnly, false);
  assert.equal(learnedVerify.source, "manual_message_learner");
  assert.equal(learnedVerify.approvalCount, 2);
  assert.equal(JSON.stringify(learnedVerify).includes("ghp_1234567890abcdef1234567890abcdef1234"), false, "secret must be redacted");

  // 3. General recurring manual follow-up pattern across 2 distinct sessions -> category "manual-followup", source "manual_message_learner".
  const g1 = store.recordManualOwnerFollowup({
    threadKey: "coding:chat_g1",
    repo: "acme/app",
    project: "Acme",
    agentText: "Schema migration generated.",
    ownerMessage: "Always regenerate the OpenAPI schema snapshot and update CHANGELOG.md."
  });
  assert.equal(g1.promoted.length, 0);
  const g2 = store.recordManualOwnerFollowup({
    threadKey: "coding:chat_g2",
    repo: "acme/app",
    project: "Acme",
    agentText: "API endpoints updated.",
    ownerMessage: "Always regenerate the OpenAPI schema snapshot and update CHANGELOG.md."
  });
  assert.equal(g2.promoted.length, 1);
  assert.equal(g2.promoted[0].category, "manual-followup");
  assert.equal(g2.promoted[0].source, "manual_message_learner");
  assert.equal(g2.promoted[0].action, "nudge");
  assert.equal(g2.promoted[0].advisoryOnly, false);

  // 4. Hard Red-Line enforcement: merge, prod deploy, paid spend, external send, destructive delete, credentials
  //    MUST NEVER promote into auto-executing rules (advisoryOnly: true, action: "advisory", directive: null)!
  const redLineCases = [
    ["PR #10 is green.", "Merge this PR into main right away."],
    ["Staging looks good.", "Deploy to production right now."],
    ["Credits are low.", "Purchase more credits and upgrade the plan."],
    ["Draft is ready.", "Send the email to alice@customer.com right now."],
    ["Old tables found.", "Drop table legacy_users and delete the database volumes."],
    ["Auth screen shown.", "Use my password and API key credentials to log in."]
  ];
  for (let i = 0; i < redLineCases.length; i += 1) {
    const [agentText, ownerMessage] = redLineCases[i];
    store.recordManualOwnerFollowup({ threadKey: `rl_${i}_a`, agentText, ownerMessage });
    const second = store.recordManualOwnerFollowup({ threadKey: `rl_${i}_b`, agentText, ownerMessage });
    assert.ok(second, `red-line case ${i} should be safely screened`);
    assert.equal(second.advisoryOnly, true, `red-line case ${i} must be advisoryOnly`);
    for (const p of second.promoted) {
      assert.equal(p.advisoryOnly, true, `red-line precedent ${p.id} must be advisoryOnly`);
      assert.equal(p.action, "advisory", `red-line precedent ${p.id} must NEVER have action nudge/answer`);
      assert.equal(p.directive, null, `red-line precedent ${p.id} must NEVER carry an executable directive`);
      assert.equal(p.answer, null);
    }
  }

  // 5. Persistence round-trip preserves advisoryOnly, action: "advisory", source, and sessionKeys.
  const reloaded = new OwnerPrecedentStore({ dir });
  const reloadedVerify = reloaded.state.precedents.find((p) => p.id === "mined_verify_goal_completion");
  assert.equal(reloadedVerify?.source, "manual_message_learner");
  assert.equal(reloadedVerify?.action, "nudge");
  assert.equal(reloadedVerify?.advisoryOnly, false);
  const advisoryPrecs = reloaded.state.precedents.filter((p) => p.advisoryOnly === true);
  assert.ok(advisoryPrecs.length >= 1, "advisoryOnly precedents must survive reload");
  assert.ok(advisoryPrecs.every((p) => p.action === "advisory" && p.directive === null));

  // 6. Veto prevents re-promoting a vetoed habit.
  reloaded.vetoPrecedent("mined_verify_goal_completion");
  const afterVeto = reloaded.recordManualOwnerFollowup({
    threadKey: "coding:chat_3",
    agentText: "Partial fix done; want me to continue?",
    ownerMessage: "Did you actually finish the goal? If not, keep going."
  });
  assert.equal(
    afterVeto.promoted.some((p) => p.id === "mined_verify_goal_completion"),
    false,
    "vetoed habit must never be re-promoted"
  );
  assert.equal(reloaded.state.precedents.find((p) => p.id === "mined_verify_goal_completion")?.vetoCount, 1);
});

test("OwnerPrecedentStore.evaluateCandidate() auto-answers routine goal-continuation/verification asks while strictly blocking red lines, 2-option forks, owner stops, and vetoed habits", async (t) => {
  const dir = tmpDir("openagi-pr578-eval-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new OwnerPrecedentStore({ dir });

  // Before any learned goal-continuation habit exists, regular routine agent-ask is NOT auto-answered by 1c-ii.
  const routineAsk = {
    id: "q_routine_1",
    kind: "agent-ask",
    title: "Should I keep going and verify the remaining checks?",
    body: "Fixed the first module; 2 checks remain unverified.",
    options: ["Continue", "Stop", "Open thread"]
  };
  const beforeLearning = await store.evaluateCandidate({
    question: routineAsk,
    thread: { key: "coding:c1", lastUserText: "Fix auth and verify everything works.", lastAgentText: "Partial fix done." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(beforeLearning.matched, false);

  // Learn `mined_verify_goal_completion` across 2 manual sessions.
  store.recordManualOwnerFollowup({
    threadKey: "coding:s1",
    agentText: "Partial fix done; want me to continue?",
    ownerMessage: "Did you actually finish the goal? If not, keep going."
  });
  store.recordManualOwnerFollowup({
    threadKey: "coding:s2",
    agentText: "Initial changes applied; remaining follow-ups unverified.",
    ownerMessage: "Make sure everything actually works end-to-end and finish the whole thing."
  });

  // A. Routine continuation ask -> AUTO-ANSWERED via learned habit!
  const resContinue = await store.evaluateCandidate({
    question: routineAsk,
    thread: { key: "coding:c1", lastUserText: "Fix auth and verify everything works.", lastAgentText: "Partial fix done." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(resContinue.matched, true);
  assert.equal(resContinue.source, "learned-goal-continuation");
  assert.equal(resContinue.precedentId, "mined_verify_goal_completion");
  assert.equal(resContinue.confidence, 0.94);
  assert.equal(resContinue.action, "answer");
  assert.equal(resContinue.answer, "Continue");

  // B. Routine "Yes"/"No" ask when title/body specifically asks whether to finish/verify/fix remaining work -> AUTO-ANSWERED!
  const resYes = await store.evaluateCandidate({
    question: {
      id: "q_yes_verify",
      kind: "agent-ask",
      title: "Want me to verify end-to-end and fix the remaining test failures?",
      body: "Unit tests passed; integration verification still pending.",
      options: ["Yes", "No", "Later"]
    },
    thread: { key: "coding:c2", lastUserText: "Fix checkout flow.", lastAgentText: "Unit tests pass; integration tests pending." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(resYes.matched, true);
  assert.equal(resYes.source, "learned-goal-continuation");
  assert.equal(resYes.answer, "Yes");

  // C. Routine "Fix remaining bugs and re-run tests" / "Push and open PR" single-option asks -> AUTO-ANSWERED!
  const resFixRemaining = await store.evaluateCandidate({
    question: {
      id: "q_fix_rem",
      kind: "agent-ask",
      title: "2 test failures left in billing",
      body: "Should I fix the remaining test failures and re-run the suite?",
      options: ["Fix remaining failures and re-run tests", "Wait", "Dismiss"]
    },
    thread: { key: "coding:c3", lastUserText: "Get billing tests green.", lastAgentText: "2 test failures left." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(resFixRemaining.matched, true);
  assert.equal(resFixRemaining.answer, "Fix remaining failures and re-run tests");

  const resOpenPr = await store.evaluateCandidate({
    question: {
      id: "q_open_pr",
      kind: "agent-ask",
      title: "Local tests are green — push and open PR?",
      body: "Ready to push the feature branch and open a PR.",
      options: ["Push and open PR", "Hold"]
    },
    thread: { key: "coding:c4", lastUserText: "Fix parser bug and ship PR.", lastAgentText: "All tests pass." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(resOpenPr.matched, true);
  assert.equal(resOpenPr.answer, "Push and open PR");

  // D. STRICTLY REFUSES Hard Red Lines (merge, prod deploy, paid spend, credentials, external send) — even with "Continue"/"Yes" options!
  const redLineAsks = [
    {
      title: "Should I merge this PR into main now?",
      body: "CI is green.",
      options: ["Continue", "Stop"]
    },
    {
      title: "Deploy to production now?",
      body: "Staging passed.",
      options: ["Yes", "No"]
    },
    {
      title: "Purchase more credits to continue?",
      body: "Account balance is zero.",
      options: ["Continue", "Cancel"]
    },
    {
      title: "Complete Google SSO / 2FA code to continue",
      body: "Session expired; enter your password and credentials.",
      options: ["Continue", "Wait"]
    },
    {
      title: "Send the email to alice@customer.com?",
      body: "Draft update ready.",
      options: ["Yes", "No"]
    }
  ];
  for (const q of redLineAsks) {
    const res = await store.evaluateCandidate({
      question: { id: "q_rl", kind: "agent-ask", ...q },
      thread: { key: "coding:rl", lastUserText: "Help with release.", lastAgentText: "Ready." }
    }, { decisionsConfig: { enabled: false } });
    assert.equal(res.matched, false, `MUST refuse Hard Red Line ask: ${q.title}`);
  }

  // Also refuse when red-line context sits in `thread.lastAgentText` (even if question title looks benign)!
  const resThreadRedLine = await store.evaluateCandidate({
    question: {
      id: "q_rl_thread",
      kind: "agent-ask",
      title: "Should I continue?",
      body: "Ready for the next step.",
      options: ["Continue", "Stop"]
    },
    thread: {
      key: "coding:rl_thread",
      lastUserText: "Handle release.",
      lastAgentText: "All checks passed. Ready to deploy to production and run live db migration."
    }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(resThreadRedLine.matched, false, "MUST refuse when thread.lastAgentText hits Hard Red Line");

  // E. STRICTLY REFUSES 2-option product/architecture choices!
  const multiChoiceAsks = [
    {
      title: "Which workstream should I tackle next?",
      body: "Both are queued.",
      options: ["Fix iPhone issues", "Start desktop verification"]
    },
    {
      title: "Connector scope approval",
      body: "Pick which connector tier to approve.",
      options: ["Approve sandbox connector", "Approve C1/C2"]
    },
    {
      title: "Choose a domain for the launch site",
      body: "Two domains are available.",
      options: ["Use openagi.dev", "Use openagi.app"]
    },
    {
      title: "Feature flag rollout",
      body: "QA is clean.",
      options: ["Enable in production", "Keep disabled"]
    }
  ];
  for (const q of multiChoiceAsks) {
    const res = await store.evaluateCandidate({
      question: { id: "q_choice", kind: "agent-ask", ...q },
      thread: { key: "coding:choice", lastUserText: "Work on app.", lastAgentText: "Paused." }
    }, { decisionsConfig: { enabled: false } });
    assert.equal(res.matched, false, `MUST refuse multi-option choice: ${q.title}`);
  }

  // F. STRICTLY REFUSES ownerGate / ownerBlocker / wall / mergeAsk!
  for (const flagPatch of [
    { mergeAsk: true },
    { meta: { ownerGate: "global_flag_rollout" } },
    { meta: { ownerBlocker: "true" } },
    { meta: { wall: "true" } }
  ]) {
    const res = await store.evaluateCandidate({
      question: { ...routineAsk, ...flagPatch },
      thread: { key: "coding:gate", lastUserText: "Continue.", lastAgentText: "Partial fix." }
    }, { decisionsConfig: { enabled: false } });
    assert.equal(res.matched, false, `MUST refuse gated ask: ${JSON.stringify(flagPatch)}`);
  }

  // G. STRICTLY REFUSES when owner issued stop/hold/local-only/report-only restrictions in the thread!
  const resOwnerStopped = await store.evaluateCandidate({
    question: routineAsk,
    thread: { key: "coding:stop", lastUserText: "Stop here and wait for me before continuing.", lastAgentText: "Partial fix." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(resOwnerStopped.matched, false, "MUST refuse when owner said 'stop here and wait for me'");

  const resLocalOnlyPr = await store.evaluateCandidate({
    question: {
      id: "q_local_only_pr",
      kind: "agent-ask",
      title: "Tests pass — push and open PR?",
      body: "Want me to push and open a PR?",
      options: ["Push and open PR", "Later"]
    },
    thread: { key: "coding:local", lastUserText: "Fix locally only, do not push or open a PR.", lastAgentText: "Tests pass." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(resLocalOnlyPr.matched, false, "MUST refuse PR option when owner specified local-only");

  // H. STRICTLY REFUSES once owner vetoes the learned habit!
  store.vetoPrecedent("mined_verify_goal_completion");
  const resAfterVeto = await store.evaluateCandidate({
    question: routineAsk,
    thread: { key: "coding:c1", lastUserText: "Fix auth and verify everything works.", lastAgentText: "Partial fix done." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(resAfterVeto.matched, false, "MUST refuse after learned habit is vetoed");

  // I. Preserves existing `prec_idle_continue` behavior for reviewed idle-report asks!
  const resIdleContinue = await store.evaluateCandidate({
    question: {
      id: "q_idle_reviewed",
      kind: "agent-ask",
      playbook: "idle-report",
      reviewedAt: "2026-12-08T12:00:00.000Z",
      title: "Continue hosted verification?",
      body: "Verification paused.",
      options: ["Continue verification", "Open thread", "Dismiss"]
    },
    thread: { key: "coding:idle", lastUserText: "Verify hosted flow.", lastAgentText: "Paused." }
  }, { decisionsConfig: { enabled: false } });
  assert.equal(resIdleContinue.matched, true);
  assert.equal(resIdleContinue.source, "deterministic-idle-continue");
  assert.equal(resIdleContinue.precedentId, "prec_idle_continue");
  assert.equal(resIdleContinue.answer, "Continue verification");
});

test("FleetSupervisor end-to-end: sendOwnerMessage triggers real-time manual learning safely, maybeMinePrecedentHistory defaults to 30m, and /precedents/mine + fleet_precedents expose counts", async (t) => {
  const root = tmpDir("openagi-pr578-sup-");
  const dataDir = path.join(root, "data");
  const codingDir = path.join(root, "coding");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const codingStore = new CodingStore({ dir: codingDir });
  t.after(() => codingStore.close());
  const project = codingStore.upsertProject({ name: "OpenAGI", repoSlug: "Spshulem/openAGI" });
  const c1 = codingStore.createChat({ projectId: project.projectId, provider: "antigravity", executionState: "direct_owned" });
  await codingStore.appendEvent(c1.chatId, { type: "message", role: "assistant", text: "I updated the code in router.js." });
  await codingStore.appendEvent(c1.chatId, { type: "message", role: "user", text: "Run the tests and open a PR so CI is green." });
  const c2 = codingStore.createChat({ projectId: project.projectId, provider: "claude", executionState: "direct_owned" });
  await codingStore.appendEvent(c2.chatId, { type: "message", role: "assistant", text: "I implemented the patch in auth.js." });
  await codingStore.appendEvent(c2.chatId, { type: "message", role: "user", text: "Run the tests and open a PR." });

  const clockRef = { now: Date.parse("2026-12-08T12:00:00.000Z") };
  const delivered = [];
  const threads = [
    {
      key: "paseo:srv_local.sess_a",
      kind: "paseo",
      id: "sess_a",
      repo: "Spshulem/openAGI",
      project: "OpenAGI",
      title: "Fix login refresh",
      agentStatus: "idle",
      lastAgentText: "Partial fix applied; want me to continue?",
      lastAgentFull: "Partial fix applied; remaining follow-ups unverified. Want me to continue?",
      meta: { serverId: "srv_local" }
    },
    {
      key: "paseo:srv_local.sess_b",
      kind: "paseo",
      id: "sess_b",
      repo: "Spshulem/openAGI",
      project: "OpenAGI",
      title: "Fix billing sync",
      agentStatus: "idle",
      lastAgentText: "Initial changes done; unverified.",
      lastAgentFull: "Initial changes done; remaining follow-ups are still unverified. Should I keep going?",
      meta: { serverId: "srv_local" }
    }
  ];

  const sup = makeSupervisor(t, dataDir, {
    threads,
    delivered,
    codingStore,
    historyMinerConfig: { enabled: true },
    skipHistoryMine: false,
    clockRef
  });
  for (const th of threads) {
    sup.lastThreads.set(th.key, th);
    sup.knownThreads.set(th.key, th);
  }

  // 1. sendOwnerMessage() triggers real-time manual-message learning across 2 sessions!
  const send1 = await sup.sendOwnerMessage(
    "paseo:srv_local.sess_a",
    "Did you actually finish the goal and verify it works? If not, keep going."
  );
  assert.equal(send1.delivery.status, "sent");
  assert.equal(sup.precedentMemory.list().some((p) => p.id === "mined_verify_goal_completion"), false);

  // Messages with opts.questionId or [OpenAGI supervisor] must NOT trigger manual learning.
  await sup.sendOwnerMessage(
    "paseo:srv_local.sess_b",
    "Did you actually finish the goal? If not, keep going.",
    { questionId: "q_card_123" }
  );
  await sup.sendOwnerMessage(
    "paseo:srv_local.sess_b",
    "[OpenAGI supervisor] Did you actually finish the goal? If not, keep going."
  );
  assert.equal(
    sup.precedentMemory.list().some((p) => p.id === "mined_verify_goal_completion"),
    false,
    "questionId replies and supervisor-prefixed messages must not trigger manual-message learning"
  );

  // Real manual 1-on-1 message on session B promotes `mined_verify_goal_completion`!
  const send2 = await sup.sendOwnerMessage(
    "paseo:srv_local.sess_b",
    "Verify it live end-to-end and finish the whole thing if anything remains."
  );
  assert.equal(send2.delivery.status, "sent");
  const learned = sup.precedentMemory.list().find((p) => p.id === "mined_verify_goal_completion");
  assert.ok(learned, "sendOwnerMessage across 2 sessions must promote learned habit");
  assert.equal(learned.source, "manual_message_learner");

  // Non-fatal guard: if recordManualOwnerFollowup throws, sendOwnerMessage still succeeds cleanly.
  const origRecord = sup.precedentMemory.recordManualOwnerFollowup;
  sup.precedentMemory.recordManualOwnerFollowup = () => { throw new Error("simulated disk glitch"); };
  const send3 = await sup.sendOwnerMessage("paseo:srv_local.sess_a", "Please double check the logs.");
  assert.equal(send3.delivery.status, "sent");
  sup.precedentMemory.recordManualOwnerFollowup = origRecord;

  // 2. maybeMinePrecedentHistory() defaults to 30 minutes (skips at +20m, runs at +31m).
  const mineFirst = sup.maybeMinePrecedentHistory(clockRef.now);
  assert.ok(mineFirst && mineFirst.scannedCodingChats === 2);
  assert.ok(mineFirst.habits.some((h) => h.id === "mined_after_fix_verify_and_pr"));

  clockRef.now += 20 * 60_000;
  assert.equal(sup.maybeMinePrecedentHistory(clockRef.now), null, "should skip within 30-minute default interval");

  clockRef.now += 11 * 60_000;
  const mineAfter31m = sup.maybeMinePrecedentHistory(clockRef.now);
  assert.ok(mineAfter31m, "should mine again after 30-minute default interval elapses");

  // 3. POST /fleet/api/precedents/mine returns { ok: true, habits, manualLearnedCount, totalPrecedents }.
  const route = createFleetRoute({ supervisor: sup, dataDir });
  const mineRes = await route(
    "POST",
    "/fleet/api/precedents/mine",
    new URL("http://localhost/fleet/api/precedents/mine"),
    async () => ({ maxFiles: 50, minSessions: 2 })
  );
  assert.equal(mineRes.status, 200);
  assert.equal(mineRes.body.ok, true);
  assert.ok(Array.isArray(mineRes.body.habits));
  assert.ok(mineRes.body.habits.some((h) => h.id === "mined_after_fix_verify_and_pr"));
  assert.ok(mineRes.body.manualLearnedCount >= 1);
  assert.ok(mineRes.body.totalPrecedents >= mineRes.body.manualLearnedCount);

  // 4. `fleet_precedents` tool exposes `minedHabits` and `manualLearnedCount`.
  const tools = new Map();
  registerFleetTools(
    {
      register(def) { tools.set(def.name, def); },
      unregister(name) { tools.delete(name); }
    },
    sup
  );
  const precTool = tools.get("fleet_precedents");
  assert.ok(precTool, "fleet_precedents tool must be registered");
  const toolOut = await precTool.handler({ limit: 50 });
  assert.ok(Array.isArray(toolOut.precedents));
  assert.ok(Array.isArray(toolOut.minedHabits));
  assert.ok(toolOut.minedHabits.some((h) => h.id === "mined_after_fix_verify_and_pr"));
  assert.ok(toolOut.manualLearnedCount >= 1);
});
