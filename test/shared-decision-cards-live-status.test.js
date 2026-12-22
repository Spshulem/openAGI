import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FileBackedAgentStore } from "../src/agent-store.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { formatProactiveStructure, sharedSessionId, sharedThreadHistory, synthesizeDecisionCardsFromProactiveText } from "../src/shared-conversations.js";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { buildDecisionContext } from "../src/fleet/decision-context.js";

test("sharedThreadHistory reconciles approval decisionCards against live pendingActions state", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-live-dc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new FileBackedAgentStore({ dir: path.join(dir, "sessions") });
  const pendingActions = new PendingActionStore({ dir: path.join(dir, "pending") });
  const sessionId = sharedSessionId("supervisor", "main");

  const act10 = pendingActions.enqueue({
    toolName: "fleet_send_message",
    args: { key: "paseo:srv_1.dc", message: "Switch Chrome account" },
    context: { sessionId },
    summary: "Send to Defense Chronicles Android",
    mode: "chat",
    announce: false
  });
  const act39 = pendingActions.enqueue({
    toolName: "fleet_send_message",
    args: { key: "paseo:srv_1.oa", message: "Confirm spshulem@gmail.com" },
    context: { sessionId },
    summary: "Send to OpenAGI Android",
    mode: "chat",
    announce: false
  });
  const actSup = pendingActions.enqueue({
    toolName: "fleet_send_message",
    args: { key: "paseo:srv_1.sup", message: "Superseded msg" },
    context: { sessionId },
    summary: "Superseded send",
    mode: "chat",
    announce: false
  });
  const actFail = pendingActions.enqueue({
    toolName: "fleet_send_message",
    args: { key: "paseo:srv_1.fail", message: "Failed msg" },
    context: { sessionId },
    summary: "Failed send",
    mode: "chat",
    announce: false
  });

  const c10 = String(act10.confirmCode);
  const c39 = String(act39.confirmCode);
  const cSup = String(actSup.confirmCode);
  const cFail = String(actFail.confirmCode);

  store.appendMessage(sessionId, {
    role: "assistant",
    content: "Waiting for your approval.",
    metadata: {
      pendingApprovals: [
        { id: act10.id, code: c10, summary: act10.summary, toolName: "fleet_send_message" },
        { id: act39.id, code: c39, summary: act39.summary, toolName: "fleet_send_message" },
        { id: actSup.id, code: cSup, summary: actSup.summary, toolName: "fleet_send_message" },
        { id: actFail.id, code: cFail, summary: actFail.summary, toolName: "fleet_send_message" }
      ],
      decisionCards: [
        {
          id: `approval-${c10}`,
          title: "Send to Defense Chronicles Android",
          kind: "approval",
          badges: [{ label: `Code ${c10}`, tone: "warn" }, { label: "Not yet run", tone: "neutral" }],
          options: [
            { label: `Approve (yes ${c10})`, reply: `yes ${c10}`, style: "primary" },
            { label: `Cancel (no ${c10})`, reply: `no ${c10}`, style: "secondary" }
          ]
        },
        {
          id: `approval-${c39}`,
          title: "Send to OpenAGI Android",
          kind: "approval",
          badges: [{ label: `Code ${c39}`, tone: "warn" }, { label: "Not yet run", tone: "neutral" }],
          options: [
            { label: `Approve (yes ${c39})`, reply: `yes ${c39}`, style: "primary" },
            { label: `Cancel (no ${c39})`, reply: `no ${c39}`, style: "secondary" }
          ]
        },
        {
          id: `approval-${cSup}`,
          title: "Superseded send",
          kind: "approval",
          badges: [{ label: `Code ${cSup}`, tone: "warn" }, { label: "Not yet run", tone: "neutral" }],
          options: [
            { label: `Approve (yes ${cSup})`, reply: `yes ${cSup}`, style: "primary" },
            { label: `Cancel (no ${cSup})`, reply: `no ${cSup}`, style: "secondary" }
          ]
        },
        {
          id: `approval-${cFail}`,
          title: "Failed send",
          kind: "approval",
          badges: [{ label: `Code ${cFail}`, tone: "warn" }, { label: "Not yet run", tone: "neutral" }],
          options: [
            { label: `Approve (yes ${cFail})`, reply: `yes ${cFail}`, style: "primary" },
            { label: `Cancel (no ${cFail})`, reply: `no ${cFail}`, style: "secondary" }
          ]
        }
      ]
    }
  });

  // 1. All pending initially
  let hist = sharedThreadHistory(store, "supervisor", { pendingActions });
  let cards = hist.messages[0].decisionCards;
  assert.equal(cards[0].resolvedStatus, undefined);
  assert.equal(cards[0].options.length, 2);
  assert.equal(cards[1].resolvedStatus, undefined);
  assert.equal(cards[1].options.length, 2);

  // 2. Approve c10 -> only c10 flips to Approved (good, no options); c39 stays pending!
  pendingActions.decide(act10.id, { decision: "approve", decidedBy: "owner:mac", result: { ok: true } });
  hist = sharedThreadHistory(store, "supervisor", { pendingActions });
  cards = hist.messages[0].decisionCards;
  assert.equal(cards[0].resolvedStatus, "approved");
  assert.equal(cards[0].options, undefined);
  assert.deepEqual(cards[0].badges, [{ label: `Code ${c10}`, tone: "neutral" }, { label: "Approved", tone: "good" }]);
  assert.equal(cards[1].resolvedStatus, undefined);
  assert.equal(cards[1].options.length, 2);

  // 3. Deny c39 -> canceled; supersede cSup -> completed (good); approve-with-error cFail -> failed (danger)
  pendingActions.decide(act39.id, { decision: "deny", decidedBy: "owner:mac" });
  pendingActions.decide(actSup.id, { decision: "deny", decidedBy: "system", error: "superseded: the owner's instruction ran it" });
  pendingActions.decide(actFail.id, { decision: "approve", decidedBy: "owner:mac", error: "delivery failed" });

  hist = sharedThreadHistory(store, "supervisor", { pendingActions });
  cards = hist.messages[0].decisionCards;
  assert.equal(cards[1].resolvedStatus, "canceled");
  assert.equal(cards[1].options, undefined);
  assert.deepEqual(cards[1].badges, [{ label: `Code ${c39}`, tone: "neutral" }, { label: "Canceled", tone: "neutral" }]);

  assert.equal(cards[2].resolvedStatus, "completed");
  assert.equal(cards[2].options, undefined);
  assert.deepEqual(cards[2].badges, [{ label: `Code ${cSup}`, tone: "neutral" }, { label: "Completed", tone: "good" }]);

  assert.equal(cards[3].resolvedStatus, "failed");
  assert.equal(cards[3].options, undefined);
  assert.deepEqual(cards[3].badges, [{ label: `Code ${cFail}`, tone: "neutral" }, { label: "Failed", tone: "danger" }]);
});

test("Slack Marketplace #12446 agent-card restores clean button labels, extracts (recommended; ...), avoids robot slop, and stops duplicating body", () => {
  const threadKey = "paseo:srv_YPz-2GSDPtzJ.140f03c3-0be2-4276-a59e-41a1dc12fb44";
  const body = "Which supported replacement should I use for the Marketplace Review app? Live evidence shows only Staging and Production contexts. 1. Use Staging as the replacement (recommended; prepare the scoped code/config change and stop before external writes unless separately authorized) 2. Restore and use Testing (merge/deploy path; Testing is not currently live) 3. Hold for a different replacement decision";
  const question = {
    id: "fq_slack_12446",
    kind: "agent-card",
    threadKey,
    prRef: "buildbetter-app/buildbetter#12446",
    title: "buildbetter #12446: Which supported replacement should I use? (2 open)",
    body,
    options: [
      "1. Use Staging as the replacement…",
      "2. Restore and use Testing (merge/deplo…",
      "3. Hold for a different replacement…",
      "Dismiss"
    ],
    status: "open",
    answerIn: "here",
    meta: {
      app: "paseo",
      cardId: "perm-1",
      itemId: "perm-1:0",
      labels: [
        "Use Staging as the replacement (recommended; prepare the scoped code/config change and stop before external writes unless separately authorized)",
        "Restore and use Testing (merge/deploy path; Testing is not currently live)",
        "Hold for a different replacement decision"
      ],
      items: [
        {
          itemId: "perm-1:0",
          question: "Which supported replacement should I use for the Marketplace Review app?",
          options: [
            "Use Staging as the replacement (recommended; prepare the scoped code/config change and stop before external writes unless separately authorized)",
            "Restore and use Testing (merge/deploy path; Testing is not currently live)",
            "Hold for a different replacement decision"
          ]
        },
        {
          itemId: "perm-1:1",
          question: "May I modify the Staging Review-app code/config path after you select Staging?",
          options: ["Yes, prepare the Staging code/config change", "No, only report the blocker"]
        }
      ]
    }
  };
  const card = buildSupervisorCard(question, {
    rowsByKey: new Map([[threadKey, { key: threadKey, reason: "agent asks: question card" }]]),
    threadsByKey: new Map([[threadKey, { key: threadKey, title: "Fix Slack marketplace submission", agentStatus: "waiting" }]])
  });
  // Multi-question agent-card routes through Review 2 questions walkthrough without duplicating body or slop.
  assert.equal(card.primaryAction.op, "review_items");
  assert.equal(card.primaryAction.label, "Review 2 questions");
  assert.match(card.recommendation, /Use Staging as the replacement/);
  assert.doesNotMatch(card.recommendation, /question card|to hold\b|merge\/deplo/i);
  assert.notEqual(card.brief.whatChanged, body);

  // Single-question agent-card restores clean unclipped button labels from meta.labels.
  const singleCard = buildSupervisorCard({
    ...question,
    id: "fq_slack_12446_single",
    meta: { ...question.meta, items: [question.meta.items[0]] }
  }, {
    rowsByKey: new Map([[threadKey, { key: threadKey, reason: "agent asks: question card" }]]),
    threadsByKey: new Map([[threadKey, { key: threadKey, title: "Fix Slack marketplace submission", agentStatus: "waiting" }]])
  });
  assert.equal(singleCard.primaryAction.label, "1. Use Staging as the replacement");
  assert.equal(singleCard.secondaryAction.label, "2. Restore and use Testing");
  assert.equal(singleCard.extraActions[0].label, "3. Hold for a different replacement decision");
  assert.match(singleCard.recommendation, /Use Staging as the replacement/);
  assert.doesNotMatch(singleCard.recommendation, /question card|to hold\b|merge\/deplo/i);
  assert.notEqual(singleCard.brief.whatChanged, body);
});

test("ZeroShot standalone bullet options (>80 chars) and recommendation (>220 chars) are not chopped mid-sentence", () => {
  const longRec = "Name a reviewer and give server log access. The review is what gets the longer limit and the cache to you, because nothing ships until #12127 merges. The logs decide whether more is needed on the server side, and I wouldn't change the server without them.";
  const ctx = buildDecisionContext({
    question: {
      id: "fq_zs",
      kind: "agent-ask",
      title: "ZeroShot workspace: logs, build, and reviewers",
      body: "How do you want to close the evidence gap on the Insights timeout?",
      options: ["Name a reviewer", "Grant server log access"],
      reviewBrief: { recommendation: longRec }
    },
    recentMessages: [{
      role: "assistant",
      text: [
        "DECISION CONTEXT",
        "Decision: How do you want to close the evidence gap on the Insights timeout?",
        "Options:",
        "- Give server log access, either by someone running the production-operator log query for the 21:00Z window",
        "- Tell me which build your Mac runs, or approve a read-only look at its upload table",
        `Recommendation: ${longRec}`
      ].join("\n")
    }]
  });
  assert.match(ctx.options[0].label, /production-operator log query for the 21:00Z window/);
  assert.match(ctx.options[1].label, /approve a read-only look at its upload table/);
  assert.equal(ctx.recommendation, longRec);
});

test("formatProactiveStructure and synthesizeDecisionCardsFromProactiveText turn BuildBetter CLI wall of text into readable paragraphs + clickable options", () => {
  const wall = `**BuildBetter CLI headless onboarding — read-only check done, one decision needed** Nothing changed: no edits, commits, merges or deploys. The six related PRs are still open and unchanged since Dec 21. **Decision:** Can the user approve Bob's first taxonomy by typing yes in the CLI or in the chat with Bob, instead of clicking Apply in the web app? **How to answer:** Reply "yes, first taxonomy only" to allow it, or "keep Apply" to leave the rule as is. Since it's Spencer's call, you may want to loop him in.`;
  const formatted = formatProactiveStructure(wall);
  assert.match(formatted, /\*\*BuildBetter CLI headless onboarding — read-only check done, one decision needed\*\*\n\nNothing changed:/);
  assert.match(formatted, /\n\n\*\*Decision:\*\*/);
  assert.match(formatted, /\n\n\*\*How to answer:\*\*/);
  assert.doesNotMatch(formatted, /loop him in/i);

  const cards = synthesizeDecisionCardsFromProactiveText(wall, { messageId: "msg_cli_1" });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, "BuildBetter CLI headless onboarding — read-only check done, one decision needed");
  assert.deepEqual(cards[0].options.map((o) => o.label), ["yes, first taxonomy only", "keep Apply"]);
  assert.deepEqual(cards[0].options.map((o) => o.reply), ["yes, first taxonomy only", "keep Apply"]);

  // Also works with single quotes and backticks.
  const singleQuoted = `**Release check**\n\n**How to answer:** Reply 'ship now' or \`hold off\`.`;
  const singleCards = synthesizeDecisionCardsFromProactiveText(singleQuoted, { messageId: "msg_sq" });
  assert.deepEqual(singleCards[0].options.map((o) => o.label), ["ship now", "hold off"]);
});
