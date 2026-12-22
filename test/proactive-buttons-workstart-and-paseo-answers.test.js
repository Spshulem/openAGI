import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { asksToMergePr } from "../src/fleet/policy.js";
import { buildProactiveDecisionCards, matchRoutineWorkStartAsk } from "../src/fleet/supervisor.js";
import { buildQuestionPermissionAnswers } from "../src/fleet/paseo-delivery.js";
import { buildPaseoPermissionResponse } from "../src/coding/paseo-stream.js";
import { FileBackedAgentStore } from "../src/agent-store.js";
import { appendSharedThreadMessages, sharedThreadHistory } from "../src/shared-conversations.js";

test("asksToMergePr ignores negative status disclaimers while keeping genuine merge asks", () => {
  assert.equal(asksToMergePr("Nothing is merged, and BoB's own tasks (part 5) won't start until I say go."), false);
  assert.equal(asksToMergePr("No PRs have been merged yet; start the UI test?"), false);
  assert.equal(asksToMergePr("This branch is not yet merged and remains unmerged."), false);
  assert.equal(asksToMergePr("The fix hasn't been merged yet."), false);
  assert.equal(asksToMergePr("Ready to merge PR #45?"), true);
  assert.equal(asksToMergePr("Merging still needs your explicit go."), true);
  assert.equal(asksToMergePr("Should I merge this PR?"), true);
});

test("matchRoutineWorkStartAsk matches in-scope start questions and blocks Hard Red Lines", () => {
  const bobQ = {
    id: "fq_bob",
    kind: "agent-ask",
    threadKey: "paseo:srv_1.bob",
    title: "BuildBetter workspace: start BoB tasks?",
    body: "Nothing is merged, the task check is still off, and BoB's own tasks (part 5) won't start until I say go.",
    options: ["yes, start them", "no, keep them off"],
    mergeAsk: false,
    risky: false
  };
  assert.deepEqual(
    matchRoutineWorkStartAsk(bobQ, { activeGoal: { id: "g1" } }),
    { affirmative: "yes, start them", negative: "no, keep them off" }
  );
  // Requires active goal or watch
  assert.equal(matchRoutineWorkStartAsk(bobQ, {}), null);
  // Never auto-answer Hard Red Lines
  for (const dangerous of [
    { ...bobQ, title: "Merge PR #123 and start deploy?" },
    { ...bobQ, body: "This will deploy to production right away." },
    { ...bobQ, body: "Will send email outreach to customers." },
    { ...bobQ, body: "Enable for everyone in production." },
    { ...bobQ, body: "This will charge the paid plan." },
    { ...bobQ, mergeAsk: true },
    { ...bobQ, risky: true },
    { ...bobQ, meta: { wall: "true" } },
    { ...bobQ, meta: { items: [{ itemId: "a" }, { itemId: "b" }] } }
  ]) {
    assert.equal(matchRoutineWorkStartAsk(dangerous, { activeGoal: { id: "g1" } }), null, dangerous.title || dangerous.body);
  }
});

test("buildProactiveDecisionCards builds valid one-tap cards that round-trip through shared-conversations", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-proactive-dc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FileBackedAgentStore({ dir });

  const cards = buildProactiveDecisionCards({
    openQ: {
      id: "fq_37432e1d3a36437d",
      threadKey: "paseo:srv_1.bob",
      title: "BuildBetter workspace: start BoB tasks?",
      body: "Paused on whether to start BoB tasks.",
      options: ["yes, start them", "no, keep them off", "Dismiss"]
    },
    label: "Bob unified chat experience"
  });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].kind, "choice");
  assert.equal(cards[0].options.length, 2);
  assert.equal(cards[0].options[0].reply, "yes, start them");
  assert.equal(cards[0].options[0].style, "primary");
  assert.equal(cards[0].options[1].reply, "no, keep them off");

  // Generic single-word options get scoped to the session label
  const permCards = buildProactiveDecisionCards({
    label: "Gorgias Search",
    thread: { key: "paseo:srv_1.gorgias" },
    pendingPermission: { id: "perm_1", title: "Run gh api user", actions: [{ label: "Allow" }, { label: "Deny" }] }
  });
  assert.equal(permCards.length, 1);
  assert.equal(permCards[0].kind, "approval");
  assert.equal(permCards[0].options[0].reply, "Gorgias Search: Allow");

  appendSharedThreadMessages(store, "supervisor", {
    messages: [{ id: "msg_ftw_1", role: "assistant", text: "**Bob** — blocked", decisionCards: cards, proactive: true }]
  });
  const hist = sharedThreadHistory(store, "supervisor", { limit: 5 });
  const msg = hist.messages.find((m) => m.id === "msg_ftw_1");
  assert.ok(msg);
  assert.equal(msg.decisionCards.length, 1);
  assert.equal(msg.decisionCards[0].options[0].label, "yes, start them");
});

test("buildQuestionPermissionAnswers and buildPaseoPermissionResponse handle inline numbered, semicolons, and universal recommended replies", () => {
  const perm = {
    kind: "question",
    input: {
      questions: [
        { header: "Scope", options: [{ label: "Full fix (Recommended)" }, { label: "Minimal" }] },
        { header: "Tests", options: [{ label: "Run all (Recommended)" }, { label: "Skip" }] },
        { header: "Rollout", options: [{ label: "Draft PR" }, { label: "Keep local" }] }
      ]
    }
  };

  // Inline numbered on one line
  assert.deepEqual(
    buildQuestionPermissionAnswers(perm, "1: Full fix, 2: Run all, 3: Draft PR"),
    { answers: { Scope: "Full fix", Tests: "Run all", Rollout: "Draft PR" } }
  );
  // Semicolon-separated
  assert.deepEqual(
    buildQuestionPermissionAnswers(perm, "Full fix; Run all; Draft PR"),
    { answers: { Scope: "Full fix", Tests: "Run all", Rollout: "Draft PR" } }
  );
  // Universal recommended
  assert.deepEqual(
    buildQuestionPermissionAnswers(perm, "go with recommended"),
    { answers: { Scope: "Full fix (Recommended)", Tests: "Run all (Recommended)", Rollout: "Draft PR" } }
  );
  assert.deepEqual(
    buildQuestionPermissionAnswers(perm, "yes to all"),
    { answers: { Scope: "Full fix (Recommended)", Tests: "Run all (Recommended)", Rollout: "Draft PR" } }
  );
  // Partial numbered reply still returns an explicit error
  const partial = buildQuestionPermissionAnswers(perm, "1: Full fix");
  assert.match(partial.error, /This prompt has 3 questions/);

  // Stream helper mirrors the same behavior
  assert.deepEqual(
    buildPaseoPermissionResponse(perm, { decision: "allow", answer: "1: A; 2: B; 3: C" }),
    { behavior: "allow", updatedInput: { answers: { Scope: "A", Tests: "B", Rollout: "C" } } }
  );
  assert.deepEqual(
    buildPaseoPermissionResponse(perm, { decision: "allow", answer: "all recommended" }),
    { behavior: "allow", updatedInput: { answers: { Scope: "Full fix (Recommended)", Tests: "Run all (Recommended)", Rollout: "Draft PR" } } }
  );
  assert.throws(
    () => buildPaseoPermissionResponse(perm, { decision: "allow", answer: "1: A" }),
    /This prompt has 3 questions/
  );
});
