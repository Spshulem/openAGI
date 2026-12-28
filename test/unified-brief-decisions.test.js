import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AbiRuntime } from "../src/abi-runtime.js";
import { AgentHost, extractTurnDecisionCards } from "../src/agent-host.js";
import {
  buildChiefOfStaffBriefPrompt,
  isBriefEligibleDecision,
  renderCompiledDecisionBriefCard,
  renderUnifiedBrief
} from "../src/fleet/brief.js";
import {
  CHECKIN_PREAMBLE,
  assembleCheckinBundle,
  checkinExpectation,
  composeCheckinFromCompiledDecisions,
  renderComposedItem,
  validateCheckinSubmission
} from "../src/fleet/checkin-compose.js";
import { renderDecisionContext } from "../src/fleet/decision-context.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { DEFAULT_SUPERVISOR_SKILLS } from "../src/supervisor-skills.js";
import { ToolRegistry } from "../src/tool-registry.js";

function makeCompiledDecision(overrides = {}) {
  const longSituation = `${"Threads UI v2 passed visual QA across light and dark viewports with zero layout regressions. ".repeat(18)}Ready for owner sign-off after fixing the draft badge spacing.`;
  return {
    version: 3,
    questionId: "fq_aa23ebe4a04a46e5",
    threadKey: "workbench:wb_13008",
    status: "ready",
    verdict: "needs_owner",
    compiledAt: "2026-12-28T05:00:00.000Z",
    sourceHash: "abc123def456",
    project: "buildbetter",
    subchannel: "threads-ui",
    title: "Approve Threads UI pairing & merge PR #13008",
    situation: longSituation,
    blocker: "Merging PR #13008 into main requires explicit owner approval.",
    ask: "Merge PR #13008 into main now, or request changes on the paired preview?",
    goal: "Ship the redesigned Threads panel cleanly without visual regressions.",
    pr: {
      ref: "buildbetter-app/buildbetter#13008",
      repo: "buildbetter-app/buildbetter",
      number: 13008,
      url: "https://github.com/buildbetter-app/buildbetter/pull/13008",
      title: "feat(threads): paired preview polish",
      state: "OPEN",
      isDraft: false,
      headRef: "feat/threads-ui",
      baseRef: "main",
      ciState: "SUCCESS",
      mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED",
      unresolvedThreads: 0,
      userStory: "Replaces the cramped legacy thread drawer with a paired side-by-side detail layout and verified keyboard navigation.",
      diffSummary: "12 files changed — +420/-180 — Key files: ThreadsPage.tsx, PairedPreview.tsx"
    },
    options: [
      {
        id: "opt_1",
        value: "merge_13008",
        label: "Merge PR #13008",
        summary: "Squash-merge PR #13008 into main",
        tradeoffs: "Ships immediately to staging; low rollback risk via git revert.",
        consequence: "PR #13008 lands on main and triggers staging deploy.",
        after: "Threads UI v2 is live on staging.",
        undo: "easy",
        undoHow: "Revert merge commit on main.",
        adminBypass: false,
        recommended: true,
        recommendedBecause: "CI is green and paired preview matches design.",
        requiresInput: false,
        inputPrompt: null
      },
      {
        id: "opt_2",
        value: "request_changes",
        label: "Request visual tweaks",
        summary: "Keep PR #13008 open and ask the agent for spacing adjustments",
        tradeoffs: "Delays launch by one iteration cycle.",
        consequence: "Agent stays on branch and adjusts padding.",
        after: "New preview screenshot posted for review.",
        undo: "easy",
        undoHow: null,
        adminBypass: false,
        recommended: false,
        recommendedBecause: null,
        requiresInput: true,
        inputPrompt: "Describe the visual tweak needed"
      },
      {
        id: "opt_3",
        value: "admin_merge",
        label: "Admin merge override",
        summary: "Merge with --admin flag",
        tradeoffs: "Bypasses branch protection checks; irreversible audit entry.",
        consequence: "Lands immediately without waiting on extra reviews.",
        after: "Merged via admin bypass.",
        undo: "impossible",
        undoHow: null,
        adminBypass: true,
        recommended: false,
        recommendedBecause: null,
        requiresInput: false,
        inputPrompt: null
      }
    ],
    recommendation: {
      optionValue: "merge_13008",
      label: "Merge PR #13008",
      rationale: "All 687 checks passed and paired screenshots verify zero layout regressions.",
      confidence: "high"
    },
    media: [
      {
        id: "med_1111222233334444",
        mediaId: "med_1111222233334444",
        kind: "after",
        mediaType: "image",
        mimeType: "image/png",
        label: "Threads paired preview",
        url: "/api/media/med_1111222233334444",
        tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1111222233334444",
        previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1111222233334444?mt=9999999999999.sig1",
        localPathHash: "a1b2c3d4e5f6",
        byteSize: 48200,
        pairGroupId: "pair_threads"
      },
      {
        id: "med_5555666677778888",
        mediaId: "med_5555666677778888",
        kind: "video",
        mediaType: "video",
        mimeType: "video/mp4",
        label: "Walkthrough recut",
        url: "/api/media/med_5555666677778888",
        tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_5555666677778888",
        previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_5555666677778888?mt=9999999999999.sig2",
        localPathHash: "f6e5d4c3b2a1",
        byteSize: 4200000,
        pairGroupId: null
      },
      {
        id: "med_99990000aaaabbbb",
        mediaId: "med_99990000aaaabbbb",
        kind: "html",
        mediaType: "html",
        mimeType: "text/html; charset=utf-8",
        label: "Creative comparison sheet",
        url: "/api/media/med_99990000aaaabbbb",
        tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_99990000aaaabbbb",
        previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_99990000aaaabbbb?mt=9999999999999.sig3",
        localPathHash: "123456abcdef",
        byteSize: 18400,
        pairGroupId: null
      }
    ],
    links: [
      {
        label: "buildbetter-app/buildbetter#13008",
        url: "https://github.com/buildbetter-app/buildbetter/pull/13008",
        kind: "pr"
      }
    ],
    autoHandle: null,
    critic: {
      passed: true,
      passNumber: 1,
      gradedAt: "2026-12-28T05:00:00.000Z",
      scores: { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 },
      failedGates: [],
      issues: [],
      selfFetchAttempted: false,
      askBackAttempted: false,
      askBackCount: 0,
      askBackRoute: null,
      askBackAt: null,
      askBackQuestion: null,
      askBackDeadlineAt: null
    },
    ...overrides
  };
}

test("Unified Brief Contract replaces 1800-char / 3-bullet compression in brief prompt and supervisor-briefing skill", () => {
  const prompt = buildChiefOfStaffBriefPrompt({ cadence: "morning", totalProjects: 12 });
  assert.match(prompt, /Unified Brief Contract/i);
  assert.match(prompt, /2–3 line executive pulse/i);
  assert.match(prompt, /CompiledDecision/i);
  assert.match(prompt, /\[Watch video\]\(previewUrl\)/);
  assert.match(prompt, /\[Open HTML preview\]\(previewUrl\)/);
  assert.doesNotMatch(prompt, /1,800 chars/i);
  assert.doesNotMatch(prompt, /at most 3 crisp/i);

  const skill = DEFAULT_SUPERVISOR_SKILLS.find((s) => s.name === "supervisor-briefing");
  assert.ok(skill);
  assert.match(skill.instructions, /Unified Brief Contract/i);
  assert.match(skill.instructions, /2–3 line executive pulse/i);
  assert.match(skill.instructions, /CompiledDecision/i);
  assert.match(skill.instructions, /\[Watch video\]\(previewUrl\)/);
  assert.match(skill.instructions, /\[Open HTML preview\]\(previewUrl\)/);
  assert.doesNotMatch(skill.instructions, /1,800 chars/i);
  assert.doesNotMatch(skill.instructions, /max 3 short/i);
  assert.doesNotMatch(skill.instructions, /under 350 characters total/i);
});

test("renderUnifiedBrief excludes enriching and auto_handled cards and preserves full situation, PR, options, media, and links", () => {
  const ready = makeCompiledDecision();
  const enriching = makeCompiledDecision({
    questionId: "fq_enriching_1",
    status: "enriching",
    title: "Enriching card should stay hidden",
    critic: { ...ready.critic, passed: false, failedGates: ["mediaAccessible"] }
  });
  const autoHandled = makeCompiledDecision({
    questionId: "fq_auto_1",
    status: "auto_handled",
    verdict: "auto_handle",
    title: "Sync main into #12742"
  });

  assert.equal(isBriefEligibleDecision(ready), true);
  assert.equal(isBriefEligibleDecision(enriching), false);
  assert.equal(isBriefEligibleDecision(autoHandled), false);
  assert.equal(renderCompiledDecisionBriefCard(enriching), "");
  assert.equal(renderCompiledDecisionBriefCard(autoHandled), "");

  const brief = renderUnifiedBrief({
    pulse: "1 decision needs your call (buildbetter #13008). 2 PRs merged in the last 24h; 1 routine branch sync auto-handled.",
    decisions: [enriching, ready, autoHandled]
  });

  assert.equal(brief.includedCount, 1);
  assert.equal(brief.excludedCount, 2);
  assert.ok(brief.text.length > 2200, "full Unified Brief must not be clamped to 1400 or 1800 chars");
  assert.ok(brief.text.includes(ready.situation), "full situation preserved without mid-sentence clipping");
  assert.ok(brief.text.includes(ready.pr.userStory));
  assert.ok(brief.text.includes("Admin merge override"));
  assert.ok(brief.text.includes("Bypasses branch protection checks; irreversible audit entry."));
  assert.ok(brief.text.includes("![Threads paired preview](/api/media/med_1111222233334444)"));
  assert.ok(brief.text.includes("[Watch video](http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_5555666677778888?mt=9999999999999.sig2)"));
  assert.ok(brief.text.includes("[Open HTML preview](http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_99990000aaaabbbb?mt=9999999999999.sig3)"));
  assert.ok(brief.text.includes("[buildbetter-app/buildbetter#13008](https://github.com/buildbetter-app/buildbetter/pull/13008)"));
  assert.doesNotMatch(brief.text, /Enriching card should stay hidden/);
  assert.doesNotMatch(brief.text, /Sync main into #12742/);
});

test("checkin-compose consumes CompiledDecision, filters enriching/auto_handled, removes 1400 clamp, and allows verified Markdown media/links", () => {
  const ready = makeCompiledDecision();
  const enriching = makeCompiledDecision({ questionId: "fq_enriching_2", status: "enriching", title: "Hidden enriching" });
  const autoHandled = makeCompiledDecision({ questionId: "fq_auto_2", status: "auto_handled", verdict: "auto_handle", title: "Hidden auto" });

  assert.equal(assembleCheckinBundle({ handle: "D1", card: { compiledDecision: enriching } }), null);
  assert.equal(assembleCheckinBundle({ handle: "D2", compiledDecision: autoHandled }), null);

  const bundle = assembleCheckinBundle({ handle: "D1", card: { compiledDecision: ready } });
  assert.ok(bundle);
  assert.equal(bundle.media.length, 3);
  assert.equal(bundle.media[1].mediaType, "video");
  assert.equal(bundle.media[2].mediaType, "html");
  assert.equal(bundle.decisionCards.length, 1);
  assert.equal(bundle.decisionCards[0].compiledDecision.questionId, ready.questionId);
  assert.equal(bundle.decisionCards[0].options.length, 3);

  const composed = composeCheckinFromCompiledDecisions([
    { compiledDecision: enriching },
    { compiledDecision: ready },
    { compiledDecision: autoHandled }
  ]);
  assert.equal(composed.includedCount, 1);
  assert.equal(composed.excludedCount, 2);
  assert.equal(composed.decisionCards.length, 1);
  assert.equal(composed.media.length, 3);
  assert.equal(composed.links.length, 1);
  assert.doesNotMatch(composed.text, /\*\*Where it stands:\*\*/);
  assert.ok(composed.text.includes(ready.situation));
  assert.ok(composed.text.includes("![Threads paired preview](/api/media/med_1111222233334444)"));
  assert.ok(composed.text.includes("[Watch video](http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_5555666677778888?mt=9999999999999.sig2)"));
  assert.ok(composed.text.includes("[Open HTML preview](http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_99990000aaaabbbb?mt=9999999999999.sig3)"));

  assert.equal(renderComposedItem({ badge: "New", compiledDecision: enriching }), "");
  const rendered = renderComposedItem({ badge: "New", compiledDecision: ready });
  assert.ok(rendered.length > 1400);
  assert.ok(rendered.includes(ready.situation));

  assert.match(CHECKIN_PREAMBLE, /!\[label\]\(url\)/);
  assert.match(CHECKIN_PREAMBLE, /\[Watch video\]\(previewUrl\)/);
  assert.match(CHECKIN_PREAMBLE, /\[Open HTML preview\]\(previewUrl\)/);

  const expect = checkinExpectation({
    handle: "D1",
    decisionKey: "dk_1",
    materialHash: "mh_1",
    compiledDecision: ready
  });
  const longCheckinRow = {
    key: "D1",
    verdict: "ask",
    reason: "Ready for owner review with green CI.",
    item: {
      title: ready.title,
      what: ready.goal,
      status: `${ready.situation} ![Threads paired preview](/api/media/med_1111222233334444) [Watch video](http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_5555666677778888?mt=9999999999999.sig2) [Open HTML preview](http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_99990000aaaabbbb?mt=9999999999999.sig3) [buildbetter-app/buildbetter#13008](https://github.com/buildbetter-app/buildbetter/pull/13008)`,
      decision: ready.ask,
      options: ready.options.map((o) => ({ label: o.label, consequence: o.consequence })),
      recommendation: { by: "agent" }
    }
  };
  const checked = validateCheckinSubmission([longCheckinRow], new Map([["D1", expect]]));
  assert.deepEqual(checked.problems, []);
  assert.equal(checked.valid.size, 1);
});

test("renderDecisionContext renders CompiledDecision with Situation label and zero sentence-budget clipping", () => {
  const ready = makeCompiledDecision();
  const out = renderDecisionContext(ready, { markdown: true, maxChars: 400 });
  assert.doesNotMatch(out, /Where it stands/i);
  assert.match(out, /\*\*Situation:\*\*/);
  assert.ok(out.includes(ready.situation), "full compiled situation never clipped by maxChars");
  assert.ok(out.includes("![Threads paired preview](/api/media/med_1111222233334444)"));
  assert.ok(out.includes("[Watch video](http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_5555666677778888?mt=9999999999999.sig2)"));
  assert.ok(out.includes("[Open HTML preview](http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_99990000aaaabbbb?mt=9999999999999.sig3)"));

  const legacyWithFlag = renderDecisionContext({
    askType: "decision",
    itemName: "Paid Ads creatives",
    goal: "Review the latest video creative variants.",
    assignment: "Prepare variants for owner approval.",
    status: "First full sentence is detailed. ".repeat(14).trim(),
    decision: "Approve variant A or B?",
    options: [{ label: "Variant A", consequence: "Higher CTR in test." }],
    sources: []
  }, { markdown: true, unified: true, maxChars: 200 });
  assert.match(legacyWithFlag, /3\. \*\*Situation:\*\*/);
  assert.equal(legacyWithFlag.includes("First full sentence is detailed. ".repeat(14).trim()), true);
});

test("fleet_screen and extractTurnDecisionCards preserve compiledDecision, mediaType, tailscaleUrl, previewUrl, and full options while filtering enriching", async (t) => {
  const ready = makeCompiledDecision();
  const enriching = makeCompiledDecision({ questionId: "fq_enriching_3", status: "enriching", title: "Hidden enriching" });

  const registry = new ToolRegistry();
  registerFleetTools(registry, {
    config: { mode: "auto", paseo: { enabled: true } },
    store: { openQuestions: () => [], preferences: () => ({}) },
    getState: () => ({
      questions: [],
      cards: [
        { id: "c_ready", needsYou: true, kind: "agent-card", headline: ready.title, compiledDecision: ready },
        { id: "c_enriching", needsYou: false, kind: "agent-card", headline: enriching.title, compiledDecision: enriching }
      ],
      snapshot: { threads: [] },
      preferences: {}
    }),
    screenThread: async () => ({})
  });

  const statusInv = await registry.invoke("fleet_status", {});
  assert.equal(statusInv.ok, true);
  assert.equal(statusInv.result.cards.length, 1);
  assert.equal(statusInv.result.cards[0].compiledDecision.questionId, ready.questionId);

  const screenInv = await registry.invoke("fleet_screen", {
    mode: "decision_cards",
    cards: [
      {
        id: "dc_ready",
        title: ready.title,
        kind: "choice",
        compiledDecision: ready,
        media: ready.media,
        options: ready.options.map((o) => ({
          ...o,
          reply: o.value
        }))
      },
      {
        id: "dc_enriching",
        title: enriching.title,
        kind: "choice",
        compiledDecision: enriching,
        options: [{ label: "Wait", reply: "wait" }]
      }
    ]
  });

  assert.equal(screenInv.ok, true);
  assert.equal(screenInv.result.count, 1);
  assert.doesNotMatch(screenInv.result.presentationRule, /350/);
  assert.match(screenInv.result.presentationRule, /Unified Brief Contract/i);

  const extracted = extractTurnDecisionCards([{ name: "fleet_screen", result: screenInv }]);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].id, "dc_ready");
  assert.equal(extracted[0].compiledDecision.questionId, ready.questionId);
  assert.equal(extracted[0].media.length, 3);
  assert.equal(extracted[0].media[1].mediaType, "video");
  assert.equal(extracted[0].media[1].tailscaleUrl, ready.media[1].tailscaleUrl);
  assert.equal(extracted[0].media[1].previewUrl, ready.media[1].previewUrl);
  assert.equal(extracted[0].media[2].mediaType, "html");
  assert.equal(extracted[0].options.length, 3);
  assert.equal(extracted[0].options[2].adminBypass, true);
  assert.equal(extracted[0].options[2].undo, "impossible");

  // Also verify AgentHost.handleMessage preserves compiledDecision + mediaType/tailscaleUrl/previewUrl
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-unified-ah-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = new AbiRuntime({ dataDir: dir, registerDefaults: false, skills: false, integrations: false });
  let step = 0;
  const host = new AgentHost({
    runtime,
    modelProvider: {
      isConfigured: () => true,
      async generate({ toolRegistry: reg, context }) {
        step += 1;
        if (step === 1) {
          const toolRes = await reg.invoke("fleet_screen", {
            mode: "decision_cards",
            cards: [{
              id: "dc_turn_1",
              title: ready.title,
              kind: "choice",
              compiledDecision: ready,
              media: ready.media,
              options: ready.options.map((o) => ({ ...o, reply: o.value }))
            }]
          }, context);
          return {
            id: "resp_1",
            provider: "test",
            model: "test-model",
            text: "1 decision needs your call (buildbetter #13008).\n\n" + renderCompiledDecisionBriefCard(ready),
            toolCalls: [{ name: "fleet_screen", arguments: { mode: "decision_cards" }, result: toolRes }]
          };
        }
        return { id: "resp_2", provider: "test", model: "test-model", text: "Done.", toolCalls: [] };
      }
    }
  });
  registerFleetTools(runtime.tools, {
    config: { mode: "auto", paseo: { enabled: true } },
    store: { openQuestions: () => [], preferences: () => ({}) },
    getState: () => ({ questions: [], snapshot: { threads: [] }, preferences: {} }),
    screenThread: async () => ({})
  });

  const turnOut = await host.handleMessage({
    channel: "local",
    from: "owner",
    sessionId: "devices:supervisor:main",
    text: "Give me the portfolio brief"
  });
  assert.equal(turnOut.decisionCards.length, 1);
  assert.equal(turnOut.decisionCards[0].compiledDecision.questionId, ready.questionId);
  assert.equal(turnOut.media.length, 3);
  assert.equal(turnOut.media[1].mediaType, "video");
  assert.equal(turnOut.media[1].previewUrl, ready.media[1].previewUrl);
  assert.equal(turnOut.media[2].mediaType, "html");
  assert.equal(turnOut.media[2].tailscaleUrl, ready.media[2].tailscaleUrl);
});
