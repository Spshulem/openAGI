import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cleanSessionLabel,
  formatHumanFollowUpUpdate,
  stripTableAndPlumbing,
  truncateAtSentence
} from "../src/fleet/human-update.js";
import {
  createHubProactiveGuard,
  reviewProactiveUpdateWithAgent
} from "../src/fleet/proactive-gate.js";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { evaluateHandoffWatch } from "../src/fleet/handoff-watch.js";
import { synthesizeDecisionCardsFromProactiveText } from "../src/shared-conversations.js";

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("stripTableAndPlumbing removes markdown tables, rules, and internal IDs while keeping prose and PR refs", () => {
  const raw = [
    "--- Updated the private Dec 21 paid-ads tracker.",
    "Promote none right now. Keep the strongest creatives as controls.",
    "",
    "| Platform | Creative | Status | Spend 7d |",
    "| --- | --- | --- | --- |",
    "| Meta | Workflows | Active | $270 |",
    "| Reddit | Winners | Paused | $0 |",
    "",
    "Session paseo:srv_6csfaHcKvC-A.0ca14ad6-7592-410c-b31c-ed0df3c0ef9a opened buildbetter-app/buildbetter#12446 (fq_eea57522eada405d)."
  ].join("\n");

  const cleaned = stripTableAndPlumbing(raw);
  assert.doesNotMatch(cleaned, /\|/);
  assert.doesNotMatch(cleaned, /---/);
  assert.doesNotMatch(cleaned, /paseo:srv_/);
  assert.doesNotMatch(cleaned, /fq_/);
  assert.match(cleaned, /Promote none right now\./);
  assert.match(cleaned, /buildbetter-app\/buildbetter#12446/);
});

test("truncateAtSentence cuts cleanly at sentence boundaries or word boundaries with ellipsis", () => {
  const multi = "First sentence is done. Second sentence confirms all 51 CI checks passed. Third sentence is extra detail that pushes this way past the limit for a concise mobile update.";
  const cut = truncateAtSentence(multi, 90);
  assert.equal(cut, "First sentence is done. Second sentence confirms all 51 CI checks passed.");

  const singleLong = "Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega";
  const wordCut = truncateAtSentence(singleLong, 55);
  assert.ok(wordCut.endsWith("…"));
  assert.ok(wordCut.length <= 55);
  assert.doesNotMatch(wordCut, /\s…$/);
});

test("formatHumanFollowUpUpdate produces crisp human copy with no robotic headers, raw IDs, or pipe soup", () => {
  const text = formatHumanFollowUpUpdate({
    label: "Defense Chronicles — game design review (paseo:srv_6csfaHcKvC-A.97f8e60b)",
    outcomeKind: "completed",
    prRef: "Spshulem/titan-defense#45",
    detail: "--- Fixed in PR #45. All 51 CI checks passed. | Test | Result | |---|---| | Duo | Fixed | | Folded | Passed |",
    openQ: { id: "fq_abc123", title: "Merge PR #45?", options: ["merge", "wait", "dismiss"] }
  });

  assert.doesNotMatch(text, /Post-send verification/i);
  assert.doesNotMatch(text, /Session:/i);
  assert.doesNotMatch(text, /Action card:/i);
  assert.doesNotMatch(text, /paseo:srv_/i);
  assert.doesNotMatch(text, /fq_abc123/i);
  assert.doesNotMatch(text, /\|/);
  assert.match(text, /Defense Chronicles — game design review/);
  assert.match(text, /Fixed in PR #45\. All 51 CI checks passed\./);
  assert.match(text, /\*\*How to answer:\*\* Reply with your choice \(merge \/ wait\)/);
  assert.doesNotMatch(text, /dismiss/i);

  const readyNoQ = formatHumanFollowUpUpdate({
    label: cleanSessionLabel("BB Recorder fix"),
    outcomeKind: "completed",
    prRef: "buildbetter-app/bb-recorder#478",
    detail: "Ready for review after CI turned green."
  });
  assert.match(readyNoQ, /\*\*Next:\*\* Reply \*\*"merge buildbetter-app\/bb-recorder#478"\*\*/);
});

test("reviewProactiveUpdateWithAgent in rewriteOnly mode rewrites via live LLM using sourceText and never suppresses", async () => {
  let seenPrompt = "";
  let seenInstructions = "";
  const mockProvider = {
    name: "openai",
    model: "test-model",
    isConfigured: () => true,
    generate: async ({ input, instructions }) => {
      seenPrompt = input;
      seenInstructions = instructions;
      return {
        text: JSON.stringify({
          send: false, // Must be ignored in rewriteOnly mode!
          reason: "model tried to suppress",
          message: "**Ads checkup — done**\n\nTracker updated through Dec 21 across 111 rows. Recommendation: promote none right now and keep top creatives as controls.\n\n**Next:** Nothing needed unless you want to cut spend."
        })
      };
    }
  };

  const verdict = await reviewProactiveUpdateWithAgent({
    candidateText: "**Ads checkup — done**\n\nUpdated the tracker.",
    sourceText: "Workstream: Ads checkup\nAgent reply / details:\n| Platform | Spend |\n|---|---|\n| Meta | $270 |\nPromote none right now.",
    kind: "follow_through_verification",
    modelProvider: mockProvider
  });

  assert.equal(verdict.send, true, "rewriteOnly must never suppress follow-through updates");
  assert.match(seenInstructions, /chief of staff/i);
  assert.match(seenPrompt, /Meta \| \$270/);
  assert.match(verdict.text, /promote none right now/i);
  assert.doesNotMatch(verdict.text, /\|/);

  // Guard fallback when provider throws or returns garbage
  const brokenProvider = {
    name: "openai",
    model: "test-model",
    isConfigured: () => true,
    generate: async () => { throw new Error("timeout"); }
  };
  const guard = createHubProactiveGuard({ getModelProvider: () => brokenProvider });
  const fallback = await guard.evaluate({
    text: "**Build — done**\n\nAll tests passed.",
    kind: "follow_through_verification",
    rewriteOnly: true
  });
  assert.equal(fallback.send, true);
  assert.equal(fallback.text, "**Build — done**\n\nAll tests passed.");
});

test("RemoteFleetSupervisor.mirrorPendingChatNotices requests hub rewriteOnly with rawContext and strips rawContext from events", async (t) => {
  const hubDir = tempDir(t, "openagi-remote-human-");
  const capturedEval = [];
  const emittedEvents = [];
  let hubMsgs = [];
  const hubStore = {
    getSession: () => ({ id: "devices:supervisor:main", messages: hubMsgs }),
    appendMessage: (_id, m) => {
      hubMsgs = [...hubMsgs, m];
      return { id: "devices:supervisor:main", messages: hubMsgs };
    }
  };

  const remote = new RemoteFleetSupervisor({
    nodeId: "node-bb3",
    dataDir: hubDir,
    runtime: {
      events: { emit: (ev, data) => emittedEvents.push({ ev, data }) },
      agentHost: { store: hubStore },
      hubProactiveGuard: {
        async evaluate(args) {
          capturedEval.push(args);
          await args.persist("**Ads checkup — done**\n\nPromote none right now.", { agentReviewed: true });
          return { send: true, agentReviewed: true };
        }
      }
    }
  });

  remote.mirrorPendingChatNotices([
    {
      id: "msg_ftw_1",
      text: "**Ads checkup — done**\n\nUpdated tracker.",
      at: new Date().toISOString(),
      kind: "follow_through_verification",
      proactive: true,
      metadata: {
        kind: "follow_through_verification",
        threadKey: "paseo:srv_abc.123",
        rawContext: "Workstream: Ads checkup\nFull table summary here."
      }
    }
  ]);

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(capturedEval.length, 1);
  assert.equal(capturedEval[0].alreadyAgentReviewed, false);
  assert.equal(capturedEval[0].rewriteOnly, true);
  assert.match(capturedEval[0].sourceText, /Full table summary here/);
  assert.equal(hubMsgs.length, 1);
  assert.equal(hubMsgs[0].content ?? hubMsgs[0].text, "**Ads checkup — done**\n\nPromote none right now.");
  assert.equal(emittedEvents[0]?.data?.metadata?.rawContext, undefined);
});

test("evaluateHandoffWatch omits raw session IDs and uses human-readable headlines", () => {
  const res = evaluateHandoffWatch({
    watch: {
      id: "hw_1",
      status: "awaiting_reply",
      threadKey: "paseo:srv_xyz.abc",
      projectName: "Defense Chronicles",
      ownerGoal: "Fix Duo main menu",
      sentAt: "2026-12-21T10:00:00Z"
    },
    thread: {
      key: "paseo:srv_xyz.abc",
      agentStatus: "idle",
      lastAgentAt: "2026-12-21T10:05:00Z",
      lastAgentText: "Fixed in PR #45. Ready for your approval to merge?"
    },
    now: Date.parse("2026-12-21T10:06:00Z")
  });
  assert.equal(res.action, "report_outcome");
  assert.doesNotMatch(res.message, /paseo:srv_/);
  assert.doesNotMatch(res.message, /Handoff update/i);
  assert.doesNotMatch(res.message, /Session:/i);
  assert.match(res.message, /\*\*Defense Chronicles — needs your decision\*\*/);
  assert.match(res.message, /\*\*How to answer:\*\*/);
});

test("synthesizeDecisionCardsFromProactiveText parses multi-question blocks with bulleted sub-options without turning headings into buttons", () => {
  const slackText = [
    "**Fix Slack marketplace submission — needs two answers from you**",
    "",
    "The Marketplace Review app needs a replacement environment. Only Staging and Production are live, and Staging is healthy. There is no Testing environment right now.",
    "",
    "1. **Which replacement should I use?**",
    "- 1) Staging (recommended)",
    "- 2) Restore Testing, which means a merge and deploy path",
    "- 3) Hold for a different decision",
    "2. **Can I prepare the Staging change?** This means tests plus a reviewable PR. It won't merge, deploy, change Slack settings or send anything to the Marketplace.",
    "- 1) Yes, prepare it",
    "- 2) No, only report the blocker",
    "",
    "**How to answer:** Reply \"1 and 1\" to use Staging and prepare the PR. Or tell me which options you want."
  ].join("\n");

  const cards = synthesizeDecisionCardsFromProactiveText(slackText, {
    messageId: "msg_sup_slack_test",
    targetThreadKey: "paseo:srv_abc.slack"
  });
  assert.equal(cards.length, 2);
  assert.equal(cards[0].title, "Q1: Which replacement should I use?");
  assert.deepEqual(
    cards[0].options.map((o) => o.label),
    [
      "1. Staging (recommended)",
      "2. Restore Testing, which means a merge and deploy path",
      "3. Hold for a different decision"
    ]
  );
  assert.deepEqual(
    cards[0].options.map((o) => o.reply),
    ["Question 1: 1", "Question 1: 2", "Question 1: 3"]
  );
  assert.equal(cards[0].options[0].style, "primary");

  assert.equal(cards[1].title, "Q2: Can I prepare the Staging change?");
  assert.deepEqual(
    cards[1].options.map((o) => o.label),
    ["1. Yes, prepare it", "2. No, only report the blocker"]
  );
  assert.deepEqual(
    cards[1].options.map((o) => o.reply),
    ["Question 2: 1", "Question 2: 2"]
  );
  // Question headings themselves must never become option buttons.
  assert.ok(!cards.flatMap((c) => c.options).some((o) => /Which replacement/i.test(o.label)));
});

test("RemoteFleetSupervisor.mirrorPendingChatNotices preserves explicit decisionCards and synthesizes from finalText when absent", async (t) => {
  const hubDir = tempDir(t, "openagi-remote-cards-");
  let hubMsgs = [];
  const hubStore = {
    getSession: () => ({ id: "devices:supervisor:main", messages: hubMsgs }),
    appendMessage: (_id, m) => {
      hubMsgs = [...hubMsgs, m];
      return { id: "devices:supervisor:main", messages: hubMsgs };
    }
  };
  const remote = new RemoteFleetSupervisor({
    nodeId: "node-bb3",
    dataDir: hubDir,
    runtime: {
      events: { emit: () => {} },
      agentHost: { store: hubStore },
      hubProactiveGuard: {
        async evaluate(args) {
          const out = args.kind === "agent_question_card" && args.text.includes("SYNTH")
            ? "1. **Which env?**\n- 1) Staging (recommended)\n- 2) Prod\n2. **Prepare PR?**\n- 1) Yes\n- 2) No\n\nReply with your choice here."
            : args.text;
          await args.persist(out, { agentReviewed: true });
          return { send: true, agentReviewed: true };
        }
      }
    }
  });

  remote.mirrorPendingChatNotices([
    {
      id: "msg_explicit_1",
      text: "Pick one below.",
      at: new Date().toISOString(),
      kind: "agent_question_card",
      proactive: true,
      decisionCards: [
        {
          id: "dc_explicit",
          title: "Choose",
          kind: "choice",
          options: [
            { label: "1. Option A", reply: "1", style: "primary" },
            { label: "2. Option B", reply: "2", style: "secondary" }
          ]
        }
      ],
      metadata: { kind: "agent_question_card", threadKey: "paseo:srv.1" }
    },
    {
      id: "msg_synth_2",
      text: "SYNTH raw text",
      at: new Date().toISOString(),
      kind: "agent_question_card",
      proactive: true,
      metadata: { kind: "agent_question_card", threadKey: "paseo:srv.2" }
    }
  ]);

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hubMsgs.length, 2);
  assert.equal(hubMsgs[0].metadata.decisionCards?.length, 1);
  assert.equal(hubMsgs[0].metadata.decisionCards[0].id, "dc_explicit");
  assert.equal(hubMsgs[1].metadata.decisionCards?.length, 2);
  assert.equal(hubMsgs[1].metadata.decisionCards[0].title, "Q1: Which env?");
  assert.equal(hubMsgs[1].metadata.decisionCards[1].title, "Q2: Prepare PR?");
});
