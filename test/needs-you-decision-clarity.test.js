import test from "node:test";
import assert from "node:assert/strict";

import { clampText } from "../src/fleet/contracts.js";
import { buildSupervisorCard, isQuestionLiveForDeck } from "../src/fleet/cards.js";
import { alignActionsWithDecisionView, buildDecisionView, matchRecommendedOption } from "../src/fleet/decision-view.js";

test("matchRecommendedOption selects unique leading option when explanation mentions another option", () => {
  const opts = [
    { value: "fix selector", label: "Fix selector" },
    { value: "partial results", label: "Partial results" },
    { value: "both", label: "Both" }
  ];
  const matched = matchRecommendedOption("both — narrow selection and report partial results on timeout.", opts);
  assert.equal(matched?.value, "both");
});

test("clampText snaps to word boundaries instead of chopping mid-word", () => {
  const input = "blocked on owner/product decision and implementation of the accepted durable Canvas identity fix; one blocking conversation comment remains";
  const clamped = clampText(input, 96);
  assert.ok(clamped.endsWith("…"));
  assert.ok(!/blocking co…$|this PR i…$/.test(clamped), `unexpected mid-word chop: ${clamped}`);
  // Word before ellipsis must appear verbatim in original input
  const stem = clamped.slice(0, -1);
  assert.ok(input.startsWith(stem + " "), `clamped stem must end on a word boundary: "${stem}"`);
});

test("buildSupervisorCard never leaves 'Paused at a decision checkpoint' boilerplate and aligns primaryAction with Recommend: wait", () => {
  const question = {
    id: "fq_test_10422",
    status: "open",
    kind: "agent-ask",
    threadKey: "coding:chat-10422",
    prRef: "buildbetter-app/buildbetter#10422",
    title: "buildbetter #10422: choose whether to proceed",
    body: "Choose whether to proceed with the accepted durable Canvas identity/pages/revision-history fix now or wait while PR #10422 remains unready.",
    options: ["go ahead", "wait"],
    createdAt: "2026-12-09T16:30:00Z",
    reviewedAt: "2026-12-09T16:31:00Z",
    reviewBrief: {
      recommendation: "Recommend: wait until the draft is implemented, CI is green, and UI QA passes.",
      whatChanged: "Draft PR #10422 has red verification-certificate and an unresolved product decision on durable Canvas identity, pages, and revision history."
    }
  };
  const pr = {
    ref: "buildbetter-app/buildbetter#10422",
    number: 10422,
    state: "OPEN",
    isDraft: true,
    title: "[do not merge] fix(chat): keep a closed canvas closed across reloads and unrelated turns",
    url: "https://github.com/buildbetter-app/buildbetter/pull/10422",
    ci: { state: "FAILURE", failing: ["verification-certificate"] },
    mergeState: "BLOCKED"
  };
  const thread = {
    key: "coding:chat-10422",
    kind: "coding",
    title: "Bob unified chat experience",
    repo: "buildbetter-app/buildbetter",
    prRefs: ["buildbetter-app/buildbetter#10422"],
    lastAgentFull: "PR #10422 remains a draft with failing verification-certificate. Blocked on the accepted durable Canvas identity, pages, and revision-history design before implementing.",
    lastAgentAt: "2026-12-09T16:30:00Z"
  };

  const card = buildSupervisorCard(question, {
    rowsByKey: new Map([[thread.key, { key: thread.key, pr, repo: thread.repo }]]),
    threadsByKey: new Map([[thread.key, thread]]),
    prsByKey: new Map([[pr.ref, pr]])
  });

  assert.ok(
    !/^Paused at a decision checkpoint/i.test(String(card.brief.currentState ?? "")),
    `brief.currentState must not be boilerplate, got: ${card.brief.currentState}`
  );
  assert.ok(
    !/^Paused at a decision checkpoint/i.test(String(card.brief.whereItStands ?? "")),
    `brief.whereItStands must not be boilerplate, got: ${card.brief.whereItStands}`
  );
  assert.match(String(card.brief.currentState ?? ""), /Draft PR #10422|10422/i);
  assert.equal(card.primaryAction?.value, "wait", "primaryAction must match 'Recommend: wait...' instead of 'go ahead'");
  assert.equal(card.primaryAction?.recommended, true);
  // Both go ahead and wait must carry concrete consequences
  const optMap = new Map((card.decisionView?.decision?.options ?? []).map((o) => [o.value, o.consequence]));
  assert.ok(optMap.get("go ahead"), "go ahead must explain what it actually does");
  assert.ok(optMap.get("wait"), "wait must explain what it actually waits for");
});

test("isQuestionLiveForDeck suppresses bogus Deployment requires owner approval goal-gate cards on draft / [do not merge] PRs", () => {
  const bogusGoalGate = {
    id: "fq_18ae4d3cb1d5411a",
    status: "open",
    kind: "agent-ask",
    dedupeKey: "goal-gate:coding:chat-10422:deploy_approval",
    prRef: "buildbetter-app/buildbetter#10422",
    title: "Owner unblock needed: Bob unified chat experience",
    body: "Next step (remaining_milestones) requires owner approval: Deployment requires owner approval.",
    meta: { goalContractId: "gc_10422" }
  };
  assert.equal(
    isQuestionLiveForDeck(bogusGoalGate, { pr: { state: "OPEN", isDraft: true, title: "fix(chat): canvas" } }, {}),
    false
  );
  assert.equal(
    isQuestionLiveForDeck(bogusGoalGate, { pr: { state: "OPEN", isDraft: false, title: "[do not merge] fix(chat): canvas" } }, {}),
    false
  );
  // Real non-draft PR ready to deploy still surfaces
  assert.equal(
    isQuestionLiveForDeck(bogusGoalGate, { pr: { state: "MERGED", isDraft: false, title: "fix(chat): canvas" } }, {}),
    true
  );
});

test("alignActionsWithDecisionView promotes snooze/wait action when recommendation recommends wait", () => {
  const view = buildDecisionView({
    ctx: {
      goal: "Ship durable Canvas fix",
      status: "Draft PR #10422 has failing CI.",
      decision: "Go ahead with implementation or wait?"
    },
    options: ["go ahead", "wait"],
    recommendation: "Recommend: wait until CI is green."
  });
  const aligned = alignActionsWithDecisionView(view, {
    primaryAction: { op: "answer", label: "Go ahead", value: "go ahead" },
    secondaryAction: { op: "snooze", label: "Wait", value: "wait" },
    extraActions: []
  });
  assert.equal(aligned.primaryAction?.label, "Wait");
  assert.equal(aligned.primaryAction?.recommended, true);
});
