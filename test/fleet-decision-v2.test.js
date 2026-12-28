import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { buildDecisionView, stripPromptBoilerplate } from "../src/fleet/decision-view.js";
import { buildSupervisorCard, buildSupervisorDeck, extractSignInMeta } from "../src/fleet/cards.js";
import { FleetStore } from "../src/fleet/store.js";
import { fleetChildEnv } from "../src/fleet/executor.js";
import { applyOutcome, sessionOutcome } from "../src/fleet/session-outcomes.js";
import fs from "node:fs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "openagi-dv2-test-"));
}

test("decisionView v2 preserves untruncated option labels and strips leading numbering", () => {
  const longA = "1. Identify the agent owner first. Only they can opt in, and each bug still needs approval.";
  const longB = "2. Identify the owner first. Let them opt in to automatic drafts for up to 10 bugs per run, with no merges.";
  const dv = buildDecisionView({
    ctx: {
      goal: "Decide who authorizes automated bug handoffs.",
      decision: "Which handoff rule should I build toward?",
      options: [
        { label: "1. Identify the agent owner first.…", consequence: null },
        { label: "2. Identify the owner first. Let them…", consequence: null }
      ]
    },
    options: ["1. Identify the agent owner first.…", "2. Identify the owner first. Let them…"],
    cardActions: [
      { op: "answer", label: longA, value: "1. Identify the agent owner first.…" },
      { op: "answer", label: longB, value: "2. Identify the owner first. Let them…" }
    ],
    reviewBrief: {
      ask: "Who can authorize an agent to start on a bug?",
      today: "Anyone in a channel can trigger an agent without knowing whose computer or plan it uses.",
      heldUp: "Automated bug handoffs",
      optionConsequences: [
        {
          option: "1. Identify the agent owner first.…",
          title: "Identify the agent owner first and require approval per bug",
          after: "Each bug goes to the agent's owner for manual approval before any work starts.",
          tradeoff: "Unowned bugs wait until an owner is assigned.",
          undo: "easy"
        }
      ]
    }
  });

  assert.equal(dv.version, 2);
  assert.equal(dv.ask, "Who can authorize an agent to start on a bug?");
  assert.match(dv.today, /Anyone in a channel/);
  assert.equal(dv.heldUp, "Automated bug handoffs");
  assert.equal(dv.decision.options[0].label, "Identify the agent owner first and require approval per bug");
  assert.equal(dv.decision.options[0].value, "1. Identify the agent owner first.…");
  assert.match(dv.decision.options[0].after, /manual approval/);
  assert.equal(dv.decision.options[1].label, "Identify the owner first. Let them opt in to automatic drafts for up to 10 bugs per run, with no merges.");
  assert.ok(!dv.decision.options[1].label.endsWith("…"));
});

test("FleetStore allows options up to 240 chars without 40-char truncation", () => {
  const dir = makeTempDir();
  try {
    const store = new FleetStore({ dir });
    const longOpt = "Identify the agent owner first. Only they can opt in, and each bug still needs approval.";
    const q = store.upsertQuestion({
      dedupeKey: "test:long-opt",
      kind: "agent-card",
      title: "Handoff rule",
      body: "Choose a handoff rule",
      options: [longOpt, "Keep manual"]
    });
    assert.equal(q.options[0], longOpt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stripPromptBoilerplate removes /goal Stop hook, BRIEF.md preamble, Charter prefix, and empty links", () => {
  const raw = '/goal ship cloud recording A session-scoped Stop hook is now active with condition: "ship cloud recording". Briefly acknowledge the goal, then start.';
  assert.equal(stripPromptBoilerplate(raw), "ship cloud recording");
  assert.equal(
    stripPromptBoilerplate("Read the saved file (BRIEF.md) in full and follow EVERY hard safety rule (NO merge). Fix docs."),
    "Fix docs."
  );
  assert.equal(
    stripPromptBoilerplate("[Project Charter: App] Goal: Core product fixes"),
    "Core product fixes"
  );
  assert.equal(stripPromptBoilerplate("See [All 35 drafts]( ) for details"), "See All 35 drafts for details");
});

test("PR with do-not-merge / PII cleanup options never gets classified as merge_ready with Merge PR button", () => {
  const card = buildSupervisorCard(
    {
      id: "fq_pii",
      kind: "agent-ask",
      status: "open",
      title: "example-app #1: choose privacy cleanup path",
      body: "The review found real lead profiles and contact details in PR #1. Do not merge until cleaned.",
      options: ["close and open sanitized PR", "clean worktree, fix findings"],
      prRef: "acme/example-app#1",
      threadKey: "paseo:srv_1.abc"
    },
    {
      prsByKey: new Map([["acme/example-app#1", {
        ref: "acme/example-app#1",
        state: "OPEN",
        isDraft: false,
        title: "Publish source",
        bodySummary: "Do not merge until PII is removed.",
        ci: { state: "SUCCESS" }
      }]]),
      rowsByKey: new Map(),
      threadsByKey: new Map()
    }
  );
  assert.notEqual(card.kind, "merge_ready");
  assert.notEqual(card.primaryAction?.op, "merge");
  assert.ok(!card.extraActions.some((a) => a.op === "merge_and_deploy"));
});

test("extractSignInMeta skips GitHub PR URLs and deduplicates Google Gmail passkey asks", () => {
  const meta = extractSignInMeta({
    title: "acme #123: Google requires passkey",
    body: "See https://github.com/acme/repo/pull/123. Please finish Google passkey sign-in for qa@example.com in the Paseo tab to reconnect Gmail."
  }, null);
  assert.ok(meta);
  assert.equal(meta.url, "https://accounts.google.com");
  assert.equal(meta.site, "google-gmail");
  assert.equal(meta.host, "Paseo browser");
  assert.equal(meta.dedupeKey, "google-gmail:qa@example.com");
});

test("buildSupervisorCards coalesces duplicate sign-in cards with same site and account", () => {
  const q1 = {
    id: "fq_s1",
    kind: "agent-card",
    status: "open",
    title: "workspace A: verify staging Gmail passkey",
    body: "Google requires passkey verification for qa@example.com to reconnect staging Gmail.",
    options: ["Sign-in completed", "Later"],
    threadKey: "paseo:srv_1.t1",
    createdAt: "2026-12-26T20:00:00.000Z"
  };
  const q2 = {
    id: "fq_s2",
    kind: "agent-card",
    status: "open",
    title: "workspace B: reconnect Gmail passkey",
    body: "Complete Google passkey sign-in for qa@example.com so Gmail can reconnect.",
    options: ["Sign-in completed", "Later"],
    threadKey: "paseo:srv_1.t2",
    createdAt: "2026-12-26T20:05:00.000Z"
  };
  const deck = buildSupervisorDeck({ questions: [q1, q2], snapshot: { threads: [], prs: [] } });
  const cards = deck.cards ?? [];
  const signInCards = cards.filter((c) => c.decisionView?.kind === "sign_in");
  assert.equal(signInCards.length, 1);
  assert.equal(signInCards[0].groupedCount, 2);
  assert.equal(signInCards[0].decisionView.blocker?.unblocksCount, 2);
});

test("buildDecisionView extracts Tailscale http URLs from decision question and blocks cross-PR leakage", () => {
  const dv = buildDecisionView({
    ctx: {
      goal: "Check audio edits for the next build.",
      changed: "PR #13008 reports updates in QA channel. Meanwhile PR #13012 Threads preview confirmed replies preserve drafts.",
      decision: "After listening at http://100.100.20.30:8793/listen.html, which edits sound natural?",
      options: [{ label: "Use both edits", consequence: "Replaces both tracks." }]
    },
    prRef: "acme/repo#13008",
    prContext: { ref: "acme/repo#13008", title: "QA channel updates", ciState: "SUCCESS" },
    options: ["Use both edits"],
    questionBody: "Listen at http://100.100.20.30:8793/listen.html"
  });
  assert.ok(dv.evidence.some((e) => e.url === "http://100.100.20.30:8793/listen.html"));
  assert.ok(!dv.status.done.some((s) => s.includes("13012")));
});

test("usage-limit work-blocker is never rewritten to Sign in to the requested portals and drops dead action", () => {
  const card = buildSupervisorCard(
    {
      id: "fq_wb",
      kind: "work-blocker",
      status: "open",
      title: "Sign in with ChatGPT · blocked",
      body: "You've hit your usage limit. Purchase more credits or wait.",
      options: ["Ask Supervisor to fix", "Later"],
      threadKey: null,
      canReply: false
    },
    { rowsByKey: new Map(), threadsByKey: new Map(), prsByKey: new Map() }
  );
  assert.ok(!/Sign in to the requested portals?/i.test(card.decisionHeadline));
  assert.equal(card.primaryAction?.op, "dismiss");
});

test("sessionOutcome drops merged PR 'Ready to merge?' zombie and applyOutcome preserves decisionView on owner blockers", () => {
  const zombie = sessionOutcome(
    { id: "q_z", prRef: "acme/repo#12930", threadKey: "paseo:srv_1.z", kind: "completed" },
    {
      thread: { lastAgentText: "DECISION CONTEXT Goal: Guard replies. Ready to merge?" },
      pr: { ref: "acme/repo#12930", state: "MERGED", ci: { state: "SUCCESS" } }
    }
  );
  assert.equal(zombie.owner, false, "merged PR 'Ready to merge?' must never become an owner blocker");

  const mockDv = { version: 2, kind: "choose", ask: "Should I send the support email?", today: "Pricing API is missing.", options: [] };
  const applied = applyOutcome(
    { id: "q_o", threadKey: "paseo:srv_1.o", decisionView: mockDv, decisionContext: { goal: "g" } },
    {
      kind: "blocker",
      owner: true,
      headline: "Sister sites",
      summary: "Pricing API is missing.",
      fact: "Cannot send without owner ok.",
      decision: "Should I send the support email?",
      recommendation: "Reply to answer.",
      options: ["Answer question"],
      primary: { op: "open_chat", label: "Reply in chat", value: "open thread" }
    }
  );
  assert.ok(applied.decisionView);
  assert.equal(applied.decisionView.ask, "Should I send the support email?");
});

test("fleetChildEnv includes ~/.local/bin so headless hosts discover claude CLI", () => {
  const env = fleetChildEnv({ PATH: "/usr/bin:/bin" });
  const localBin = path.join(os.homedir(), ".local", "bin");
  assert.ok(env.PATH.split(path.delimiter).includes(localBin));
});

test("sessionOutcome keeps deploy and other-PR merge asks on merged PR", () => {
  const deployAsk = sessionOutcome(
    { id: "q_d", prRef: "acme/repo#12930", threadKey: "paseo:srv_1.d", kind: "completed" },
    {
      thread: { lastAgentText: "Merge completed; should I deploy to production?" },
      pr: { ref: "acme/repo#12930", state: "MERGED", ci: { state: "SUCCESS" } }
    }
  );
  assert.equal(deployAsk.owner, true);

  const otherPrAsk = sessionOutcome(
    { id: "q_p", prRef: "acme/repo#12930", threadKey: "paseo:srv_1.p", kind: "completed" },
    {
      thread: { lastAgentText: "Should we merge PR #456?" },
      pr: { ref: "acme/repo#12930", state: "MERGED", ci: { state: "SUCCESS" } }
    }
  );
  assert.equal(otherPrAsk.owner, true);
});

test("buildSupervisorDeck keeps sign-in cards separate across distinct Paseo hosts", () => {
  const q1 = {
    id: "fq_ha", kind: "agent-card", status: "open",
    title: "host A: verify staging Gmail passkey",
    body: "Google requires passkey verification for qa@example.com to reconnect staging Gmail.",
    options: ["Sign-in completed", "Later"], threadKey: "paseo:hostA.t0",
    createdAt: "2026-12-26T20:00:00.000Z"
  };
  const q2 = {
    id: "fq_hb", kind: "agent-card", status: "open",
    title: "host B: reconnect Gmail passkey",
    body: "Complete Google passkey sign-in for qa@example.com so Gmail can reconnect.",
    options: ["Sign-in completed", "Later"], threadKey: "paseo:hostB.t1",
    createdAt: "2026-12-26T20:05:00.000Z"
  };
  const deck = buildSupervisorDeck({ questions: [q1, q2], snapshot: { threads: [], prs: [] } });
  const signInCards = (deck.cards ?? []).filter((c) => c.decisionView?.kind === "sign_in");
  assert.equal(signInCards.length, 2);
});

test("classifyOptionEffects scopes negation to its own clause", () => {
  const dv = buildDecisionView({
    ctx: {
      goal: "Clean up old backups",
      decision: "Which action should I run?",
      options: [
        { label: "Delete the old backups and keep the latest one", consequence: "Removes old archives." },
        { label: "Merge without deploying", consequence: "Merges to main only." }
      ]
    },
    options: ["Delete the old backups and keep the latest one", "Merge without deploying"]
  });
  const del = dv.decision.options[0];
  assert.ok(del.effects.includes("delete"), `expected delete in ${JSON.stringify(del.effects)}`);
  assert.equal(del.undo, "impossible");

  const mergeOnly = dv.decision.options[1];
  assert.ok(mergeOnly.effects.includes("merge"), `expected merge in ${JSON.stringify(mergeOnly.effects)}`);
  assert.ok(!mergeOnly.effects.includes("deploy"), `did not expect deploy in ${JSON.stringify(mergeOnly.effects)}`);
});

test("sessionOutcome ignores negated or historical readiness in other-PR fallback", () => {
  const negated = sessionOutcome(
    { id: "q_neg", prRef: "acme/repo#123", threadKey: "paseo:srv_1.neg", kind: "completed" },
    {
      thread: { lastAgentText: "PR #123 is done. acme/repo#456 is not ready for merge." },
      pr: { ref: "acme/repo#123", state: "MERGED", ci: { state: "SUCCESS" } }
    }
  );
  assert.equal(negated.owner, false);

  const historical = sessionOutcome(
    { id: "q_hist", prRef: "acme/repo#123", threadKey: "paseo:srv_1.hist", kind: "completed" },
    {
      thread: { lastAgentText: "PR #123 is done. acme/repo#456 was ready for merge, but is now closed." },
      pr: { ref: "acme/repo#123", state: "MERGED", ci: { state: "SUCCESS" } }
    }
  );
  assert.equal(historical.owner, false);

  const affirmative = sessionOutcome(
    { id: "q_aff", prRef: "acme/repo#123", threadKey: "paseo:srv_1.aff", kind: "completed" },
    {
      thread: { lastAgentText: "PR #123 merged. acme/repo#456 is ready for your merge." },
      pr: { ref: "acme/repo#123", state: "MERGED", ci: { state: "SUCCESS" } }
    }
  );
  assert.equal(affirmative.owner, true);
  assert.match(affirmative.headline, /#456/);
});

test("findReviewOpt prefers exact matches over shorter prefix matches", () => {
  const shortOpt = "Delete staging backups";
  const longOpt = "Delete staging backups and production backups";
  const dv = buildDecisionView({
    ctx: { goal: "Clean backups", decision: "Which backups?", options: [{ label: shortOpt }, { label: longOpt }] },
    options: [shortOpt, longOpt],
    reviewBrief: {
      optionConsequences: [
        { option: shortOpt, title: shortOpt, after: "Only staging backups are deleted; production is kept." },
        { option: longOpt, title: longOpt, after: "Both staging AND production backups are deleted permanently." }
      ]
    }
  });
  assert.match(dv.decision.options[0].after, /Only staging/);
  assert.match(dv.decision.options[1].after, /Both staging AND production/);
});

test("effects union original option value and reviewed display title", () => {
  const dv = buildDecisionView({
    ctx: { goal: "Backups", decision: "What should I do?", options: [{ label: "Delete production backups" }] },
    options: ["Delete production backups"],
    reviewBrief: {
      optionConsequences: [
        { option: "Delete production backups", title: "Clean up old backups", after: "Removes backups.", undo: "easy" }
      ]
    }
  });
  const opt = dv.decision.options[0];
  assert.ok(opt.effects.includes("delete"), `expected delete in ${JSON.stringify(opt.effects)}`);
  assert.equal(opt.undo, "impossible");
});

test("applyOutcome derives irreversible undo from approval decision instead of hardcoding easy", () => {
  const applied = applyOutcome(
    { id: "q_email", threadKey: "paseo:srv_1.e" },
    {
      kind: "blocker",
      owner: true,
      device: false,
      headline: "Support email",
      summary: "Draft ready.",
      fact: "Waiting on owner approval.",
      decision: "Next owner decision is approve sending the support email.",
      recommendation: "Approve or hold.",
      options: ["Approve & proceed", "Hold / give feedback"],
      primary: { op: "answer", label: "Approve & proceed", value: "Approve & proceed" }
    }
  );
  const approve = applied.decisionView.decision.options[0];
  assert.ok(approve.effects.includes("send"));
  assert.equal(approve.undo, "impossible");
  const hold = applied.decisionView.decision.options[1];
  assert.equal(hold.undo, "easy");
});

test("generic allow option inherits destructive risk from requested operation", () => {
  const card = buildSupervisorCard(
    {
      id: "fq_perm_del",
      kind: "prompt",
      status: "open",
      title: "Run SQL command",
      body: "Allow DELETE FROM customers?",
      options: ["allow", "deny"],
      meta: { command: "DELETE FROM customers" },
      threadKey: "paseo:srv_1.p"
    },
    { rowsByKey: new Map(), threadsByKey: new Map(), prsByKey: new Map() }
  );
  const allow = card.decisionView.decision.options.find((o) => o.value === "allow");
  assert.ok(allow.effects.includes("delete"), `expected delete in ${JSON.stringify(allow.effects)}`);
  assert.equal(allow.undo, "impossible");
  const deny = card.decisionView.decision.options.find((o) => o.value === "deny");
  assert.ok(!deny.effects.includes("delete"));
  assert.equal(deny.undo, "easy");
});

test("buildSupervisorCard projects compiledDecision v3 directly onto card and decisionView without appOnlyCard lockout", () => {
  const compiled = {
    version: 3,
    questionId: "fq_compiled_card",
    threadKey: "paseo:srv_1.c1",
    status: "ready",
    verdict: "needs_owner",
    compiledAt: "2026-12-28T05:00:00.000Z",
    sourceHash: "abc123",
    project: "BuildBetter",
    subchannel: "threads",
    title: "Choose paired Threads draft layout",
    situation: "Paired before/after preview was generated and verified on #13008.",
    blocker: "Waiting on layout choice.",
    ask: "Which paired Threads layout should ship?",
    goal: "Ship Threads draft picker",
    pr: {
      ref: "buildbetter-app/buildbetter#13008",
      repo: "buildbetter-app/buildbetter",
      number: 13008,
      url: "https://github.com/buildbetter-app/buildbetter/pull/13008",
      title: "Threads draft picker",
      state: "OPEN",
      isDraft: false,
      headRef: "feat/threads",
      baseRef: "main",
      ciState: "SUCCESS",
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      unresolvedThreads: 0,
      userStory: "Adds paired draft preview for Threads.",
      diffSummary: "3 files changed"
    },
    options: [
      {
        id: "opt_1",
        value: "Ship side-by-side layout",
        label: "Ship side-by-side layout",
        summary: "Ships paired layout",
        tradeoffs: "Uses wider horizontal card space",
        consequence: "Enables side-by-side drafts",
        after: "Users see paired drafts side by side",
        undo: "easy",
        undoHow: "Revert layout flag",
        adminBypass: false,
        recommended: true,
        recommendedBecause: "Verified in preview screenshot",
        requiresInput: false,
        inputPrompt: null
      },
      {
        id: "opt_2",
        value: "Keep stacked layout",
        label: "Keep stacked layout",
        summary: "Keeps vertical stack",
        tradeoffs: "Requires scrolling",
        consequence: "Leaves current layout intact",
        after: "Users scroll vertically",
        undo: "easy",
        undoHow: null,
        adminBypass: false,
        recommended: false,
        recommendedBecause: null,
        requiresInput: false,
        inputPrompt: null
      }
    ],
    recommendation: {
      optionValue: "Ship side-by-side layout",
      label: "Ship side-by-side layout",
      rationale: "Cleaner visual comparison in Threads.",
      confidence: "high"
    },
    media: [
      {
        id: "m1",
        mediaId: "med_1234567890abcdef",
        kind: "diff",
        mediaType: "image",
        mimeType: "image/png",
        label: "Paired preview",
        url: "/api/media/med_1234567890abcdef",
        tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1234567890abcdef",
        previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1234567890abcdef?mt=999.sig",
        localPathHash: "deadbeef1234",
        byteSize: 4096,
        pairGroupId: null
      }
    ],
    links: [{ label: "PR #13008", url: "https://github.com/buildbetter-app/buildbetter/pull/13008", kind: "pr" }],
    autoHandle: { eligible: false, action: null, reason: null, crossedRedLine: false, redLineCode: null, executedAt: null, executionDetail: null },
    critic: { passed: true, passNumber: 1, gradedAt: "2026-12-28T05:00:00.000Z", scores: { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 }, failedGates: [], issues: [], selfFetchAttempted: false, askBackAttempted: false, askBackCount: 0, askBackRoute: null, askBackAt: null, askBackQuestion: null, askBackDeadlineAt: null }
  };

  const card = buildSupervisorCard(
    {
      id: "fq_compiled_card",
      kind: "agent-card",
      status: "open",
      answerIn: "agent app",
      title: "Raw card title",
      body: "Raw card body",
      options: ["open thread"],
      threadKey: "paseo:srv_1.c1",
      meta: { paseoPermissionId: "perm_not_a_tool_prompt", cardId: "card_13008" },
      compiledDecision: compiled
    },
    { rowsByKey: new Map(), threadsByKey: new Map(), prsByKey: new Map() }
  );

  assert.equal(card.needsYou, true);
  assert.equal(card.answerIn, "here");
  assert.equal(card.canReply, true);
  assert.equal(card.headline, "Choose paired Threads draft layout");
  assert.equal(card.primaryAction.op, "answer");
  assert.equal(card.primaryAction.value, "Ship side-by-side layout");
  assert.equal(card.secondaryAction.value, "Keep stacked layout");
  assert.equal(card.decisionView.version, 2);
  assert.equal(card.decisionView.ask, "Which paired Threads layout should ship?");
  assert.equal(card.decisionView.media.length, 1);
  assert.equal(card.decisionView.media[0].previewUrl, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1234567890abcdef?mt=999.sig");
  assert.equal(card.compiledDecision.version, 3);
});
