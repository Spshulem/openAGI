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

test("Kudos card regression: real Goal, clean Done/Blocked, no raw paths, concrete per-option consequences, and no unverified boilerplate", () => {
  const originalMessage = [
    "Four things are waiting on you, most urgent first:",
    "",
    "1. **AWS sign-in, about 2 minutes.** Say \"ready\" when you're at your Mac. I'll generate a fresh code, and you approve it on the AWS page signed in as sshulem. That gives me 60 minutes in production to sign in as Mélanie and check Kudos's workflows, Zoom card, reports and their Zoom flag. The last three codes expired before anyone approved them.",
    "",
    "2. **Kudos reply email.** It's in `/home/dev/kudos-followup-20261221/reply-draft.md`. It answers Mélanie's unanswered Dec 1 Zoom question and adds Dave to the thread. Read it and say \"send\", or tell me what to change. I won't send it without your OK.",
    "",
    "3. **The EU compliance declaration on the Zoom app.** It's a legal statement on BuildBetter's behalf, and Zoom requires it before we can submit. Either tell me \"tick it\" or tick it yourself; it's on the App Listing page under EU & Discoverability. That's needed by Dec 28, when Zoom reopens submissions.",
    "",
    "4. **Kudos owes us (for the Jira automation).** Their Jira board, the field mapping and the link type. They promised these on the Dec 2 call; the reply email in item 2 can ask for them.",
    "",
    "Nothing else needs you. On Dec 28 I'll resolve Zoom's review note and submit the app, and once Zoom approves I'll handle production setup and test with Kudos."
  ].join("\n");

  const question = {
    id: "fq_f2929512cbc54a26",
    kind: "agent-ask",
    status: "open",
    threadKey: "paseo:srv_YPz-2GSDPtzJ.kudos",
    title: "Kudos workspace: AWS access, email, EU declaration?",
    body: originalMessage,
    originalMessage,
    options: ["Ready; send; tick it", "Ready only", "Send draft", "Tick declaration"],
    reviewedAt: "2026-12-23T10:00:00Z",
    reviewBrief: {
      context: "Restore Kudos and Zoom integration readiness before the Dec 28 submission window, including production checks and the required partner follow-up.",
      whatChanged: "Execution is paused on three owner actions: approve a fresh AWS sign-in for a 60-minute production check, approve or edit/send `/home/dev/kudos-followup-20261221/reply-draft.md`, and make BuildBetter's EU compliance declaration in Zoom. The reply also requests Kudos's Jira board, field mapping, and link type. Zoom submissions are closed through Dec 27; no external message or legal declaration will be sent without approval.",
      decision: "Choose which owner actions to authorize now: AWS sign-in, send the drafted Kudos reply, and/or tick the EU declaration. Acting now preserves readiness for Dec 28; waiting leaves those steps blocked.",
      recommendation: "Recommend: send the reply and tick the declaration; say “ready” for AWS only when at your Mac."
    },
    contextSnapshot: {
      recentMessages: [
        { role: "user", text: "sow hatws waiting on me?" },
        { role: "assistant", text: originalMessage }
      ]
    }
  };

  const card = buildSupervisorCard(question, { now: Date.parse("2026-12-23T12:00:00Z") });
  const dv = card.decisionView;
  assert.match(dv.goal.text, /Restore Kudos and Zoom integration readiness/i);
  assert.doesNotMatch(dv.goal.text, /sow hatws/i);

  const doneText = dv.status.done.join(" ");
  assert.doesNotMatch(doneText, /Execution is paused|Zoom submissions are closed|AWS sign-in, about 2 minutes|reply also requests/i);
  assert.ok(dv.status.blocked.length > 0, "expected real blocked items");
  assert.ok(dv.status.blocked.every((b) => !/:\s*$/.test(b.trim())), `dangling blocked line: ${dv.status.blocked.join(" | ")}`);
  assert.doesNotMatch(JSON.stringify(dv), /\/home\/dev\/kudos-followup-20261221\/reply-draft\.md/);
  assert.ok(dv.unknowns.every((u) => !/does not say what is still unverified/i.test(u)), `unexpected unverified boilerplate: ${dv.unknowns.join(" | ")}`);

  const opts = new Map(dv.decision.options.map((o) => [o.label, o.consequence]));
  for (const label of ["Ready; send; tick it", "Ready only", "Send draft", "Tick declaration"]) {
    assert.ok(opts.get(label), `expected concrete consequence for "${label}", got ${JSON.stringify([...opts])}`);
  }
  assert.match(opts.get("Tick declaration"), /EU compliance declaration|legal statement|Zoom/i);
  assert.match(opts.get("Ready; send; tick it"), /Authorizes:/i);
  assert.match(opts.get("Ready only"), /AWS sign-in/i);
  assert.match(opts.get("Send draft"), /Kudos reply email|reply-draft\.md/i);
});

test("common operational options and bundled fixes all receive accurate plain-English consequences", () => {
  const cases = [
    { kind: "ready", prRef: "org/repo#12", options: ["merged"], match: /#12 merges/i },
    { kind: "ready", prRef: "org/repo#13", options: ["approved"], match: /#13 merges/i },
    { kind: "stuck", options: ["Resume", "Mute 24h"], match: /Resumes automatic Supervisor follow-ups/i },
    { kind: "agent-ask", options: ["Complete CAPTCHA, resume"], match: /completed the CAPTCHA/i },
    { kind: "deliver", options: ["Retry send now", "Start fresh session"], match: /Starts a new coding session/i },
    { kind: "suggestion", options: ["Answer question", "Review plan", "Not now", "Never"], match: /concrete plan/i }
  ];
  for (const c of cases) {
    const card = buildSupervisorCard({
      id: `fq_${c.options[0].replace(/\W+/g, "_")}`,
      kind: c.kind,
      prRef: c.prRef ?? null,
      status: "open",
      title: "Action needed",
      body: "Choose how to proceed.",
      options: c.options
    });
    const opts = card.decisionView.decision.options;
    assert.ok(opts.every((o) => Boolean(o.consequence)), `missing consequence in ${c.kind}: ${JSON.stringify(opts)}`);
    assert.ok(opts.some((o) => c.match.test(o.consequence)), `expected ${c.match} in ${JSON.stringify(opts)}`);
  }

  // Fix Keycloak only with no PR must NOT claim "before anything merges".
  const kcCard = buildSupervisorCard({
    id: "fq_kc",
    kind: "agent-ask",
    status: "open",
    title: "BuildBetter release failures: choose three fixes",
    body: "Choose whether to fix Keycloak only or approve all three fixes.",
    options: ["Fix Keycloak only", "Hold all changes"]
  });
  const kcOpts = new Map(kcCard.decisionView.decision.options.map((o) => [o.label, o.consequence]));
  assert.doesNotMatch(kcOpts.get("Fix Keycloak only"), /before anything merges/i);
  assert.match(kcOpts.get("Hold all changes"), /unchanged/i);
});
