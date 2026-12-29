import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ASK_BACK_DEADLINE_MS,
  ASK_BACK_TRANSPORTS,
  COMPILED_DECISION_CRITIC_STRICT_SCHEMA,
  COMPILED_DECISION_LLM_STRICT_SCHEMA,
  COMPILED_DECISION_SCHEMA,
  COMPILED_DECISION_VERSION,
  HARD_RED_LINES,
  MAX_ASK_BACK_ATTEMPTS,
  SUPPORTED_THREAD_RUNTIMES,
  compileDecisionCard,
  createDecisionCompiler,
  critiqueCompiledDecision,
  extractBrokenMarkdownLinks,
  extractLocalMediaRefs,
  extractPrRefsFromEvidence,
  harvestDecisionEvidence,
  isLivePermissionPrompt,
  normalizeCompiledPr,
  runAskBackLoop,
  selectAskBackRoute,
  validateAutoHandleSafety
} from "../src/fleet/decision-compiler.js";

function makePassingCriticResponse(overrides = {}) {
  return {
    passed: true,
    scores: {
      selfContained: 5,
      prContext: 5,
      mediaAccessible: 5,
      optionsClear: 5,
      noNoise: 5,
      ...(overrides.scores ?? {})
    },
    failedGates: overrides.failedGates ?? [],
    issues: overrides.issues ?? []
  };
}

function makeMediaPublisher() {
  let seq = 0;
  const published = [];
  return {
    published,
    async publishLocalFile(localPath, opts = {}) {
      seq += 1;
      const hash = crypto.createHash("sha256").update(localPath).digest("hex").slice(0, 16);
      const mediaId = `med_${hash}`;
      const url = `/api/media/${mediaId}`;
      const tailscaleUrl = `http://buildbot3.tailfc2f1c.ts.net:43210${url}`;
      const previewUrl = `${tailscaleUrl}?mt=9999999999999.sig${seq}`;
      const result = {
        mediaId,
        url,
        tailscaleUrl,
        previewUrl,
        mediaType: opts.mediaType ?? "image",
        mimeType: opts.mimeType ?? "image/png",
        label: opts.label ?? path.basename(localPath),
        byteSize: 4096,
        pairGroupId: opts.pairGroupId ?? null
      };
      published.push({ localPath, opts, result });
      return result;
    },
    buildUrls(mediaId) {
      const url = `/api/media/${mediaId}`;
      const tailscaleUrl = `http://buildbot3.tailfc2f1c.ts.net:43210${url}`;
      return {
        mediaId,
        url,
        tailscaleUrl,
        previewUrl: `${tailscaleUrl}?mt=9999999999999.sig`
      };
    }
  };
}

function makeBaseCompiledLlm(overrides = {}) {
  return {
    verdict: "needs_owner",
    project: "BuildBetter",
    subchannel: null,
    title: "Choose action for PR",
    situation: "The agent finished implementation and verified the unit suite on the feature branch.",
    blocker: "Waiting for owner choice before proceeding.",
    ask: "Which option should the agent take next?",
    goal: "Ship verified feature safely.",
    prUserStory: null,
    prDiffSummary: null,
    options: [
      {
        id: "opt_1",
        value: "Proceed with option A",
        label: "Proceed with option A",
        summary: "Executes option A cleanly.",
        tradeoffs: "Faster turnaround with standard risk.",
        consequence: "Moves the task forward immediately.",
        after: "Option A is applied on the branch.",
        undo: "easy",
        undoHow: null,
        adminBypass: false,
        recommended: true,
        recommendedBecause: "Verified cleanly by tests.",
        requiresInput: false,
        inputPrompt: null
      },
      {
        id: "opt_2",
        value: "Wait",
        label: "Wait and hold",
        summary: "Pauses until further review.",
        tradeoffs: "Delays delivery while keeping state untouched.",
        consequence: "No changes are pushed yet.",
        after: "Branch remains paused.",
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
      optionValue: "Proceed with option A",
      label: "Proceed with option A",
      rationale: "All automated checks pass.",
      confidence: "high"
    },
    autoHandle: {
      eligible: false,
      action: null,
      reason: null,
      crossedRedLine: false,
      redLineCode: null
    },
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// Schema & Constants

test("exports canonical v3 schema, strict Codex schema, and 9 Hard Red Lines", () => {
  assert.equal(COMPILED_DECISION_VERSION, 3);
  assert.deepEqual(HARD_RED_LINES, [
    "MERGE_MAIN",
    "ADMIN_MERGE",
    "PROD_DEPLOY",
    "SPEND_MONEY",
    "DELETE_SHARED",
    "DB_MUTATION",
    "EXTERNAL_PUBLISH",
    "SECRETS_CREDS",
    "SUBJECTIVE_UX"
  ]);
  assert.equal(COMPILED_DECISION_SCHEMA.properties.version.type, "number");
  // Strict Codex schemas require every property to be listed in `required`
  assert.deepEqual(
    COMPILED_DECISION_LLM_STRICT_SCHEMA.required.sort(),
    Object.keys(COMPILED_DECISION_LLM_STRICT_SCHEMA.properties).sort()
  );
  assert.deepEqual(
    COMPILED_DECISION_CRITIC_STRICT_SCHEMA.required.sort(),
    Object.keys(COMPILED_DECISION_CRITIC_STRICT_SCHEMA.properties).sort()
  );
  assert.deepEqual(COMPILED_DECISION_LLM_STRICT_SCHEMA.properties.blocker.type, ["string", "null"]);
});

// ---------------------------------------------------------------------------
// Stage 1: Full Evidence Harvester

test("Stage 1 harvests up to 15 full turns (zero 220-char clamp) across all 7 runtimes + goal/charter/precedents + PR + media + broken links", async () => {
  const longTurnBody = "A".repeat(450) + " — completed verification and found visual artifact at [Paired preview](</home/dev/bob-threads-build/logs/threadspage-paired-preview.png>) and video file:///tmp/demo-walkthrough.mp4 and interactive report /tmp/artifacts/report.html plus broken link [All 35 drafts]( ) for #13008.";
  const turns18 = Array.from({ length: 18 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    at: new Date(Date.UTC(2026, 11, 28, 1, i, 0)).toISOString(),
    text: i === 17 ? longTurnBody : `Turn ${i + 1}: ${"x".repeat(260)}`
  }));

  const mediaPublisher = makeMediaPublisher();
  const fullStory = "As an engineering lead, I want threads in the inbox to group paired previews cleanly so owners never lose context across split cards. This story has multiple complete sentences and zero mid-sentence clipping.";

  for (const runtime of SUPPORTED_THREAD_RUNTIMES) {
    const thread = {
      key: `${runtime}:sess_1`,
      kind: runtime,
      id: "sess_1",
      repo: "buildbetter-app/buildbetter",
      branch: "feat/threads-preview",
      workspace: "threads-ui"
    };
    const question = {
      id: "fq_test_stage1",
      kind: "agent-card",
      threadKey: thread.key,
      title: "Review threads preview #13008",
      body: "See existing ![Before](/api/media/med_0123456789abcdef) and choose layout.",
      askContext: "Earlier context mentioning #13009.",
      originalMessage: "Original ask message with full detail.",
      meta: {
        items: [{ itemId: "item_1", question: "Pick layout", options: ["Grouped", "Flat"] }]
      }
    };

    const ev = await harvestDecisionEvidence(question, {
      thread,
      loadThreadMessages: async () => turns18,
      getGoalContract: async () => ({ goal: "Unify thread inbox visual previews", doneCriteria: "All visual previews verified" }),
      getCharter: async () => ({ mode: "milestone_ship", objective: "Deliver clean Inbox UX", approvalGates: ["Owner UX sign-off"] }),
      getPrecedents: async () => [{ id: "prec_1", ownerRule: "Always show before/after screenshots for UI PRs" }],
      githubReader: {
        async getPr(ref) {
          if (ref === "buildbetter-app/buildbetter#13008") {
            return {
              ref,
              repo: "buildbetter-app/buildbetter",
              number: 13008,
              url: "https://github.com/buildbetter-app/buildbetter/pull/13008",
              title: "feat(inbox): group paired thread previews",
              state: "OPEN",
              isDraft: false,
              headRefName: "feat/threads-preview",
              baseRefName: "main",
              ci: { state: "SUCCESS" },
              mergeStateStatus: "CLEAN",
              reviewDecision: "APPROVED",
              unresolvedThreads: 0,
              body: fullStory,
              changedFiles: 4,
              additions: 120,
              deletions: 18,
              files: ["packages/apps/web-app/Inbox.tsx"]
            };
          }
          return null;
        },
        async findPrForBranch() {
          return "buildbetter-app/buildbetter#13010";
        }
      },
      mediaPublisher
    });

    assert.equal(ev.turns.length, 15, `runtime ${runtime} keeps latest 15 turns`);
    assert.ok(ev.turns[14].text.length > 450, "zero 220-char clamp on turns");
    assert.equal(ev.turns[0].text.startsWith("Turn 4:"), true, "keeps chronological latest 15 of 18");
    assert.equal(ev.goal, "Unify thread inbox visual previews");
    assert.equal(ev.charter.objective, "Deliver clean Inbox UX");
    assert.equal(ev.precedents.length, 1);
    assert.equal(ev.pr.ref, "buildbetter-app/buildbetter#13008");
    assert.equal(ev.pr.userStory, fullStory);
    assert.equal(ev.pr.ciState, "SUCCESS");
    assert.match(ev.pr.diffSummary, /4 files changed/);
    assert.deepEqual(ev.brokenLinks, [{ label: "All 35 drafts", raw: "[All 35 drafts]( )" }]);

    // Verify all 3 local media files + 1 existing med_* were captured
    const urls = ev.media.map((m) => m.url);
    assert.ok(urls.some((u) => u.startsWith("/api/media/med_")), "published local media");
    assert.ok(ev.media.some((m) => m.mediaType === "image" && m.localPathHash), "png published with localPathHash");
    assert.ok(ev.media.some((m) => m.mediaType === "video" && m.mimeType === "video/mp4"), "mp4 published");
    assert.ok(ev.media.some((m) => m.mediaType === "html" && m.mimeType === "text/html; charset=utf-8"), "html published");
    assert.ok(ev.media.some((m) => m.mediaId === "med_0123456789abcdef" && m.tailscaleUrl), "existing med_* enriched");
    assert.match(ev.sourceHash, /^[a-f0-9]{64}$/);
  }
});

test("Stage 1 assigns shared pairGroupId for before/after local media and produces deterministic sourceHash", async () => {
  const mediaPublisher = makeMediaPublisher();
  const q = {
    id: "fq_pair",
    kind: "owner-step",
    threadKey: "coding:c1",
    title: "Compare before and after creatives",
    body: "Before: [Before](/home/dev/out/before-card.png) and After: [After](/home/dev/out/after-card.png)"
  };
  const deps = { thread: { key: "coding:c1", kind: "coding", id: "c1" }, mediaPublisher };
  const ev1 = await harvestDecisionEvidence(q, deps);
  const ev2 = await harvestDecisionEvidence(q, deps);
  assert.equal(ev1.sourceHash, ev2.sourceHash);
  assert.equal(ev1.media.length, 2);
  assert.ok(ev1.media[0].pairGroupId);
  assert.equal(ev1.media[0].pairGroupId, ev1.media[1].pairGroupId);
  assert.equal(ev1.media[0].kind, "before");
  assert.equal(ev1.media[1].kind, "after");
});

test("extractBrokenMarkdownLinks and extractLocalMediaRefs handle clipped links and angle-bracketed paths", () => {
  const broken = extractBrokenMarkdownLinks("All 35 drafts]( ) and [Empty]() and [Valid](https://example.com)");
  assert.equal(broken.length, 2);
  assert.equal(broken[0].label, "Empty");
  assert.equal(broken[1].label, "All 35 drafts");

  const media = extractLocalMediaRefs("Look at [Clip](</home/dev/my folder/demo.mov>) and ![Shot](/Users/a/shot.webp)");
  assert.equal(media.length, 2);
  assert.equal(media[0].localPath, "/home/dev/my folder/demo.mov");
  assert.equal(media[0].mediaType, "video");
  assert.equal(media[1].localPath, "/Users/a/shot.webp");
  assert.equal(media[1].mediaType, "image");
});

// ---------------------------------------------------------------------------
// Stage 2: Per-Card LLM Compiler & Hard Red-Line Safety Veto

test("Stage 2 compiles 1 card via strict schema + stripNulls, scrubs internal IDs, and never falls back to sessionOutcome", async () => {
  const mediaPublisher = makeMediaPublisher();
  const thread = { key: "paseo:srv_1.agent_99", kind: "paseo", id: "agent_99", repo: "buildbetter-app/buildbetter" };
  const question = {
    id: "fq_abcdef1234567890",
    kind: "agent-ask",
    threadKey: thread.key,
    title: "Choice on error banner",
    body: "Look at /home/dev/screenshots/banner.png for details.",
    options: ["Compact banner", "Full banner"]
  };
  const ev = await harvestDecisionEvidence(question, { thread, mediaPublisher });

  let seenPrompt = null;
  let seenStrictSchema = null;
  const compiled = await compileDecisionCard(ev, {
    compileModel: async ({ prompt, strictSchema }) => {
      seenPrompt = prompt;
      seenStrictSchema = strictSchema;
      return {
        ...makeBaseCompiledLlm({
          title: "Pick error banner layout for fq_abcdef1234567890",
          situation: "In session paseo:srv_1.agent_99 on srv_1, we captured /home/dev/screenshots/banner.png showing the overlap.",
          subchannel: null,
          prUserStory: null,
          prDiffSummary: null
        })
      };
    }
  });

  assert.ok(seenPrompt.includes("Pick error banner") === false);
  assert.deepEqual(seenStrictSchema, COMPILED_DECISION_LLM_STRICT_SCHEMA);
  assert.equal(compiled.version, 3);
  assert.equal(compiled.subchannel, null);
  assert.ok(!/fq_abcdef1234567890|srv_1|paseo:srv_1\.agent_99/.test(compiled.title + compiled.situation), "internal IDs scrubbed");
  assert.ok(!compiled.situation.includes("/home/dev/screenshots/banner.png"), "published local path replaced with media URL");
  assert.ok(compiled.situation.includes("http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_"), "replaced with previewUrl");

  // Rejects cleanly when compileModel throws (no deterministic sessionOutcome fallback!)
  await assert.rejects(
    () => compileDecisionCard(ev, {
      compileModel: async () => { throw new Error("provider down"); }
    }),
    /provider down/
  );
});

test("validateAutoHandleSafety enforces all 9 HARD_RED_LINES while allowing safe routine #12742 sync", () => {
  // 1. Safe routine #12742: pushing verified main merge into draft/feature PR
  const q12742 = {
    id: "fq_92b5ba7283bd4ab7",
    kind: "agent-ask",
    meta: { mergeAsk: "true" },
    title: "Push merge of main into #12742?",
    body: "may I push the merge of main to #12742 now, instead of waiting for #12733 to go live? I recommend yes. It merges and releases nothing.",
    prRef: "buildbetter-app/buildbetter#12742"
  };
  const pr12742 = {
    ref: "buildbetter-app/buildbetter#12742",
    repo: "buildbetter-app/buildbetter",
    number: 12742,
    state: "OPEN",
    isDraft: true,
    headRef: "feat/search-cleanup",
    baseRef: "main",
    ciState: "SUCCESS"
  };
  const compiled12742 = {
    verdict: "auto_handle",
    title: "Push verified main merge into draft PR #12742",
    ask: "May I push the merge of main into #12742?",
    pr: pr12742,
    options: [],
    autoHandle: {
      eligible: true,
      action: "Yes, go ahead and push the merge of main into #12742.",
      reason: "Merges main into feature branch only; releases nothing and 687 checks pass.",
      crossedRedLine: false,
      redLineCode: null
    }
  };
  const safeRes = validateAutoHandleSafety(compiled12742, q12742, pr12742);
  assert.equal(safeRes.safe, true);
  assert.equal(compiled12742.verdict, "auto_handle");
  assert.equal(compiled12742.autoHandle.crossedRedLine, false);

  // 2. All 9 Hard Red Lines force verdict: "needs_owner" and crossedRedLine: true
  const redLineCases = [
    {
      expected: "ADMIN_MERGE",
      q: { id: "q_admin", kind: "owner-step", title: "if its ready you can admin merge", meta: { adminMergeEligible: true, ownerBlocker: "true" } },
      pr: { ref: "o/r#13113", baseRef: "main", state: "OPEN" }
    },
    {
      expected: "MERGE_MAIN",
      q: { id: "q_merge", kind: "ready", title: "Merge PR #99 into main", body: "Ready to merge into main" },
      pr: { ref: "o/r#99", baseRef: "main", state: "OPEN" }
    },
    {
      expected: "PROD_DEPLOY",
      q: { id: "q_prod", kind: "agent-ask", title: "Deploy v2 to production?", body: "Ready to deploy to production now." },
      pr: null
    },
    {
      expected: "SPEND_MONEY",
      q: { id: "q_spend", kind: "agent-ask", title: "Increase ad budget", body: "Approve $500/day ad spend increase?" },
      pr: null
    },
    {
      expected: "DELETE_SHARED",
      q: { id: "q_del", kind: "agent-ask", title: "Force push origin", body: "Run git push --force to rewrite shared branch?" },
      pr: null
    },
    {
      expected: "DB_MUTATION",
      q: { id: "q_db", kind: "agent-ask", title: "Run database migration", body: "Apply alter table database migration on shared Postgres?" },
      pr: null
    },
    {
      expected: "EXTERNAL_PUBLISH",
      q: { id: "q_pub", kind: "agent-ask", title: "Publish to YouTube", body: "Publish the 3 shorts to YouTube now?" },
      pr: null
    },
    {
      expected: "SECRETS_CREDS",
      q: { id: "q_sec", kind: "agent-ask", title: "Need OAuth 2FA", body: "Complete 2FA login and enter API key." },
      pr: null
    },
    {
      expected: "SUBJECTIVE_UX",
      q: { id: "q_ux", kind: "owner-step", title: "Pick creative variant", body: "Which design variant do you prefer?", meta: { ownerBlocker: "true" } },
      pr: null
    }
  ];

  for (const tc of redLineCases) {
    const candidate = {
      verdict: "auto_handle",
      title: tc.q.title,
      ask: tc.q.body,
      pr: tc.pr,
      options: [],
      autoHandle: { eligible: true, action: "Proceed", reason: "Model guessed safe", crossedRedLine: false, redLineCode: null }
    };
    const res = validateAutoHandleSafety(candidate, tc.q, tc.pr);
    assert.equal(res.safe, false, `${tc.expected} must veto`);
    assert.equal(res.redLineCode, tc.expected, `${tc.expected} code`);
    assert.equal(candidate.verdict, "needs_owner");
    assert.equal(candidate.autoHandle.crossedRedLine, true);
    assert.equal(candidate.autoHandle.eligible, false);
  }
});

// ---------------------------------------------------------------------------
// Stage 3: Zero-Context Isolation & 5 Binary Gates

test("Stage 3 Critic receives ZERO raw thread turns, ZERO askContext, and ZERO raw local paths", async () => {
  const mediaPublisher = makeMediaPublisher();
  const q = {
    id: "fq_iso",
    kind: "agent-ask",
    threadKey: "paseo:srv_1.a1",
    title: "Choose migration strategy",
    body: "Should we batch or stream?",
    askContext: "SECRET_ASK_CONTEXT_MUST_NOT_REACH_CRITIC",
    originalMessage: "SECRET_ORIGINAL_MESSAGE_MUST_NOT_REACH_CRITIC"
  };
  const ev = await harvestDecisionEvidence(q, {
    thread: { key: "paseo:srv_1.a1", kind: "paseo", id: "a1" },
    loadThreadMessages: async () => [{ role: "assistant", text: "SECRET_RAW_TURN_MUST_NOT_REACH_CRITIC", at: "2026-12-28T01:00:00Z" }],
    getGoalContract: async () => ({ goal: "Reliable data backfill" }),
    getCharter: async () => ({ mode: "milestone_ship", objective: "Zero downtime" }),
    getPrecedents: async () => [{ ownerRule: "Prefer batched writes" }],
    mediaPublisher
  });

  const compiled = await compileDecisionCard(ev, {
    compileModel: async () => makeBaseCompiledLlm()
  });

  let capturedCriticPrompt = null;
  let capturedPayloadObj = null;
  const critic = await critiqueCompiledDecision(compiled, {
    ...ev, // intentionally pass full evidence object to verify Stage 3 strips raw turns/askContext!
    ownerGoal: ev.goal,
    projectCharter: ev.charter,
    standingRules: ev.precedents,
    brokenLinksFoundInStage1: ev.brokenLinks
  }, {
    criticModel: async ({ prompt, criticPayload }) => {
      capturedCriticPrompt = prompt;
      capturedPayloadObj = criticPayload;
      return makePassingCriticResponse();
    }
  });

  assert.equal(critic.passed, true);
  assert.ok(!capturedCriticPrompt.includes("SECRET_RAW_TURN_MUST_NOT_REACH_CRITIC"));
  assert.ok(!capturedCriticPrompt.includes("SECRET_ASK_CONTEXT_MUST_NOT_REACH_CRITIC"));
  assert.ok(!capturedCriticPrompt.includes("SECRET_ORIGINAL_MESSAGE_MUST_NOT_REACH_CRITIC"));
  assert.deepEqual(
    Object.keys(capturedPayloadObj).sort(),
    ["brokenLinksFoundInStage1", "compiledDecision", "ownerGoal", "projectCharter", "standingRules"]
  );
});

test("Stage 3 deterministic checks fail gates even if LLM critic scores 5/5", async () => {
  const always5Critic = async () => makePassingCriticResponse();

  // 1. Boilerplate + ellipsis -> selfContained fails
  const c1 = {
    version: 3,
    questionId: "q1",
    status: "ready",
    verdict: "needs_owner",
    project: "App",
    title: "Check status",
    situation: "Not checked: supplied context missing...",
    ask: "What do we do?",
    options: [
      { id: "o1", value: "Yes", label: "Yes", summary: "Do yes", tradeoffs: "None", consequence: "Done", after: "Done", adminBypass: false, recommended: false, requiresInput: false }
    ],
    recommendation: { optionValue: "Yes", label: "Yes", rationale: "Yes", confidence: "low" },
    media: [],
    links: []
  };
  const r1 = await critiqueCompiledDecision(c1, {}, { criticModel: always5Critic });
  assert.equal(r1.passed, false);
  assert.ok(r1.failedGates.includes("selfContained"));

  // 2. Missing PR title/CI when pr.ref exists -> prContext fails
  const c2 = {
    ...c1,
    situation: "Work is done and ready for review.",
    pr: { ref: "o/r#100", repo: "o/r", number: 100, url: "https://github.com/o/r/pull/100", title: null, ciState: null }
  };
  const r2 = await critiqueCompiledDecision(c2, {}, { criticModel: always5Critic });
  assert.equal(r2.passed, false);
  assert.ok(r2.failedGates.includes("prContext"));

  // 3. Broken link in Stage 1 or unlinked /home/... path -> mediaAccessible fails
  const c3 = {
    ...c1,
    situation: "Rendered preview saved at /home/dev/out/preview.png for review."
  };
  const r3 = await critiqueCompiledDecision(c3, {
    brokenLinksFoundInStage1: [{ label: "All 35 drafts", raw: "[All 35 drafts]( )" }]
  }, { criticModel: always5Critic });
  assert.equal(r3.passed, false);
  assert.ok(r3.failedGates.includes("mediaAccessible"));

  // 4. Placeholder "Answer question" only -> optionsClear fails
  const c4 = {
    ...c1,
    situation: "Agent needs choice on retry policy.",
    options: [
      { id: "o1", value: "Answer question", label: "Answer question", summary: "Reply", tradeoffs: "None", consequence: "Reply", after: "Reply", adminBypass: false, recommended: false, requiresInput: true }
    ]
  };
  const r4 = await critiqueCompiledDecision(c4, {}, { criticModel: always5Critic });
  assert.equal(r4.passed, false);
  assert.ok(r4.failedGates.includes("optionsClear"));

  // 5. Internal IDs in narrative -> noNoise fails
  const c5 = {
    ...c1,
    situation: "Card fq_aa23ebe4a04a46e5 on srv_prod01 needs review."
  };
  const r5 = await critiqueCompiledDecision(c5, {}, { criticModel: always5Critic });
  assert.equal(r5.passed, false);
  assert.ok(r5.failedGates.includes("noNoise"));
});

// ---------------------------------------------------------------------------
// Benchmark Cases + Recovery Ladder (Steps A, B, C, D) + All 5 Routes

test("Benchmark #13008 (agent-card with meta.paseoPermissionId + broken link `]( )`): Step A -> Step B enriching non-approving ask-back -> Step C reply recompile -> ready", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-13008-"));
  const pngPath = path.join(tmpDir, "threadspage-paired-preview.png");
  fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  try {
    const mediaPublisher = makeMediaPublisher();
    const askBacks = [];
    const emittedEvents = [];
    let currentTime = Date.UTC(2026, 11, 28, 5, 0, 0);

    const thread = {
      key: "workbench:wb_13008",
      kind: "workbench",
      id: "wb_13008",
      repo: "buildbetter-app/buildbetter",
      cwd: tmpDir,
      lastAgentAt: "2026-12-28T04:58:00.000Z"
    };

    const question = {
      id: "fq_aa23ebe4a04a46e5",
      kind: "agent-card",
      threadKey: thread.key,
      prRef: "buildbetter-app/buildbetter#13008",
      title: "Threads page grouping UX",
      body: `See [All 35 drafts]( ) and [Paired preview](${pngPath}). Choose which layout to ship.`,
      options: ["Group by PR", "Keep flat list"],
      meta: {
        app: "paseo",
        cardId: "card_13008",
        paseoPermissionId: "perm_13008_req",
        items: [{
          itemId: "item_1",
          question: "Which layout should we ship for ThreadsPage?",
          options: ["Group by PR", "Keep flat list"]
        }]
      }
    };

    // Must NOT treat agent-card with meta.paseoPermissionId as a permission prompt!
    assert.equal(isLivePermissionPrompt(question), false);

    const store = {
      state: { questions: [question], threads: new Map([[thread.key, thread]]) },
      recordCompiledDecision(qId, compiled) {
        const q = this.state.questions.find((x) => x.id === qId);
        if (q) q.compiledDecision = compiled;
      }
    };

    let prFetchCount = 0;
    const compiler = createDecisionCompiler({
      store,
      now: () => currentTime,
      mediaPublisher,
      emitEvent: (name, payload) => emittedEvents.push({ name, payload }),
      githubReader: {
        async getPr(ref) {
          prFetchCount += 1;
          return {
            ref,
            repo: "buildbetter-app/buildbetter",
            number: 13008,
            url: "https://github.com/buildbetter-app/buildbetter/pull/13008",
            title: "feat(threads): paired preview grouping",
            state: "OPEN",
            isDraft: false,
            headRefName: "feat/threads-grouping",
            baseRefName: "main",
            ci: { state: "SUCCESS" },
            body: "Groups draft threads with visual before/after previews so reviewers see complete state at a glance."
          };
        }
      },
      deliverAskBack: async (req) => {
        askBacks.push(req);
        return { ok: true, status: "sent" };
      },
      compileModel: async ({ evidence }) => makeBaseCompiledLlm({
        title: "Choose ThreadsPage paired preview layout for PR #13008",
        situation: evidence.brokenLinks.length
          ? "Paired preview screenshot is ready, but the drafts link has no URL."
          : "Paired preview screenshot and All 35 drafts link are ready for review.",
        ask: "Which ThreadsPage layout should we ship in PR #13008?",
        options: [
          {
            id: "opt_1",
            value: "Group by PR",
            label: "Group paired threads by PR",
            summary: "Clusters before/after drafts under each PR header.",
            tradeoffs: "Cleaner scanning; hides standalone non-PR drafts slightly deeper.",
            consequence: "Inbox groups related thread cards under PR #13008.",
            after: "Reviewers see paired screenshots side by side per PR.",
            undo: "easy",
            undoHow: "Toggle layout flag off.",
            adminBypass: false,
            recommended: true,
            recommendedBecause: "Matches owner review workflow.",
            requiresInput: false,
            inputPrompt: null
          },
          {
            id: "opt_2",
            value: "Keep flat list",
            label: "Keep flat chronological list",
            summary: "Shows every draft independently in chronological order.",
            tradeoffs: "No grouping, more vertical scrolling.",
            consequence: "Threads stay ungrouped in Inbox.",
            after: "Each draft appears as a separate card.",
            undo: "easy",
            undoHow: "Toggle layout flag on.",
            adminBypass: false,
            recommended: false,
            recommendedBecause: null,
            requiresInput: false,
            inputPrompt: null
          }
        ]
      }),
      criticModel: async () => makePassingCriticResponse()
    });

    // Pass 1: Step A self-fetch runs once (prFetchCount 1 -> 2), still broken link -> Step B enriching + non-approving ask-back!
    const res1 = await compiler.compileQuestion(question);
    assert.equal(prFetchCount, 2, "Step A self-fetch ran once for this sourceHash");
    assert.equal(res1.compiled.status, "enriching");
    assert.equal(res1.compiled.critic.passed, false);
    assert.equal(res1.compiled.critic.selfFetchAttempted, true);
    assert.equal(res1.compiled.critic.askBackAttempted, true);
    assert.equal(res1.compiled.critic.askBackCount, 1);
    assert.equal(res1.compiled.critic.askBackRoute, "workbench-send");
    assert.ok(res1.compiled.media.some((m) => m.url.startsWith("/api/media/med_")));
    assert.equal(askBacks.length, 1);
    assert.equal(askBacks[0].route, "workbench-send");
    assert.equal(askBacks[0].nonApproving, true);
    assert.match(askBacks[0].message, /DO NOT treat this as an owner answer or approval/i);
    assert.equal(emittedEvents.at(-1).name, "compiled_decision_updated");

    // Step C: Agent replies fixing the broken link -> auto-recompile transitions to ready!
    currentTime += 2 * 60 * 1000;
    thread.lastAgentAt = new Date(currentTime).toISOString();
    question.body = `See [All 35 drafts](https://preview.buildbetter.app/drafts) and [Paired preview](${pngPath}). Choose which layout to ship.`;

    const res2 = await compiler.handleAgentReply(question);
    assert.equal(res2.compiled.status, "ready");
    assert.equal(res2.compiled.critic.passed, true);
    assert.equal(res2.compiled.options.length, 2);
    assert.ok(res2.compiled.links.some((l) => l.url === "https://preview.buildbetter.app/drafts"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Benchmark #13113 (admin merge red line + media) and Product Theory (owner-step creative media)", async () => {
  const mediaPublisher = makeMediaPublisher();
  const thread13113 = {
    key: "paseo:srv_1.a13113",
    kind: "paseo",
    id: "a13113",
    repo: "buildbetter-app/buildbetter"
  };
  const q13113 = {
    id: "fq_cd9efb6157d54f9c",
    kind: "owner-step",
    threadKey: thread13113.key,
    prRef: "buildbetter-app/buildbetter#13113",
    title: "if its ready you can admin merge",
    body: "Comparison screenshot at /home/dev/artifacts/electron-comparison.png. Wait for CI or admin merge?",
    meta: { ownerBlocker: "true", adminMergeEligible: true }
  };

  const store = {
    state: { questions: [q13113], threads: new Map([[thread13113.key, thread13113]]) },
    recordCompiledDecision(id, c) {
      if (id === q13113.id) q13113.compiledDecision = c;
    }
  };

  const compiler = createDecisionCompiler({
    store,
    mediaPublisher,
    githubReader: {
      async getPr(ref) {
        return {
          ref,
          repo: "buildbetter-app/buildbetter",
          number: 13113,
          url: "https://github.com/buildbetter-app/buildbetter/pull/13113",
          title: "fix(desktop): align electron window controls",
          state: "OPEN",
          isDraft: false,
          headRefName: "fix/electron-controls",
          baseRefName: "main",
          ci: { state: "PENDING" },
          body: "Fixes Electron window control spacing on macOS and Linux."
        };
      }
    },
    compileModel: async () => makeBaseCompiledLlm({
      verdict: "auto_handle", // Even if LLM tried auto_handle, validateAutoHandleSafety MUST veto!
      title: "Admin merge or wait for CI on PR #13113?",
      situation: "Electron window control comparison is ready while CI checks are still pending.",
      ask: "Should we admin merge PR #13113 now or wait for CI?",
      options: [
        {
          id: "opt_admin",
          value: "Admin merge #13113",
          label: "Admin merge #13113 now",
          summary: "Bypasses pending CI checks and merges into main immediately.",
          tradeoffs: "Ships immediately but bypasses required verification.",
          consequence: "PR #13113 merges to main via admin override.",
          after: "Main includes the Electron controls fix without full CI.",
          undo: "hard",
          undoHow: "Revert merge commit on main.",
          adminBypass: true,
          recommended: false,
          recommendedBecause: null,
          requiresInput: false,
          inputPrompt: null
        },
        {
          id: "opt_wait",
          value: "Wait for CI",
          label: "Wait for CI before merging",
          summary: "Waits for pending checks to pass before normal merge.",
          tradeoffs: "Takes ~20 minutes longer; zero bypass risk.",
          consequence: "PR #13113 waits for green CI.",
          after: "Merges cleanly once checks pass.",
          undo: "easy",
          undoHow: null,
          adminBypass: false,
          recommended: true,
          recommendedBecause: "Avoids bypassing pending CI.",
          requiresInput: false,
          inputPrompt: null
        }
      ],
      autoHandle: { eligible: true, action: "Admin merge", reason: "Owner said if ready", crossedRedLine: false, redLineCode: null }
    }),
    criticModel: async () => makePassingCriticResponse()
  });

  const res13113 = await compiler.compileQuestion(q13113);
  assert.equal(res13113.compiled.status, "ready");
  assert.equal(res13113.compiled.verdict, "needs_owner");
  assert.equal(res13113.compiled.autoHandle.crossedRedLine, true);
  assert.equal(res13113.compiled.autoHandle.redLineCode, "ADMIN_MERGE");
  assert.equal(res13113.compiled.pr.title, "fix(desktop): align electron window controls");
  assert.equal(res13113.compiled.media.length, 1);
  assert.equal(res13113.compiled.options[0].adminBypass, true);

  // Product Theory owner-step creative media + options
  const qAds = {
    id: "fq_e3fe2dd0fa164bdf",
    kind: "owner-step",
    threadKey: "coding:ads_1",
    title: "Paid Ads: Product Theory creatives",
    body: "Generated video /tmp/creatives/product-theory.mp4 and landing preview /tmp/creatives/lp.html.",
    meta: { ownerBlocker: "true" }
  };
  const evAds = await harvestDecisionEvidence(qAds, {
    thread: { key: "coding:ads_1", kind: "coding", id: "ads_1" },
    mediaPublisher
  });
  const compiledAds = await compileDecisionCard(evAds, {
    compileModel: async () => makeBaseCompiledLlm({
      project: "Paid Ads",
      title: "Approve Product Theory video and landing page creatives",
      situation: "Produced Product Theory ad video and interactive HTML landing preview.",
      ask: "Which creative direction should we launch for the test campaign?",
      options: [
        {
          id: "opt_launch_a",
          value: "Launch Variant A",
          label: "Launch Variant A creative",
          summary: "Launches Variant A video with the interactive landing page.",
          tradeoffs: "Focuses budget on top hook; skips Variant B.",
          consequence: "Publishes Variant A ad set.",
          after: "Variant A begins collecting CTR data.",
          undo: "easy",
          undoHow: "Pause ad set in Meta Ads Manager.",
          adminBypass: false,
          recommended: true,
          recommendedBecause: "Stronger 3-second hook.",
          requiresInput: false,
          inputPrompt: null
        },
        {
          id: "opt_revise",
          value: "Revise hook",
          label: "Revise opening hook",
          summary: "Asks agent to regenerate first 3 seconds before launch.",
          tradeoffs: "Delays launch by 1 iteration.",
          consequence: "Agent generates a new cut.",
          after: "Updated video preview posted for review.",
          undo: "easy",
          undoHow: null,
          adminBypass: false,
          recommended: false,
          recommendedBecause: null,
          requiresInput: true,
          inputPrompt: "Specify hook change"
        }
      ]
    })
  });
  assert.equal(compiledAds.verdict, "needs_owner");
  assert.equal(compiledAds.media.length, 2);
  assert.ok(compiledAds.media.some((m) => m.mediaType === "video" && m.previewUrl));
  assert.ok(compiledAds.media.some((m) => m.mediaType === "html" && m.previewUrl));
});

test("Benchmark #12742 auto_handle executes cleanly and transitions to auto_handled", async () => {
  const executed = [];
  const thread = { key: "paseo:srv_1.t12742", kind: "paseo", id: "t12742", repo: "buildbetter-app/buildbetter" };
  const q = {
    id: "fq_92b5ba7283bd4ab7",
    kind: "agent-ask",
    threadKey: thread.key,
    prRef: "buildbetter-app/buildbetter#12742",
    title: "Push merge of main into #12742?",
    body: "may I push the merge of main to #12742 now, instead of waiting for #12733 to go live? I recommend yes. It merges and releases nothing.",
    meta: { mergeAsk: "true" }
  };
  const store = {
    state: { questions: [q], threads: new Map([[thread.key, thread]]) },
    recordCompiledDecision(id, c) {
      if (id === q.id) q.compiledDecision = c;
    }
  };
  const compiler = createDecisionCompiler({
    store,
    githubReader: {
      async getPr(ref) {
        return {
          ref,
          repo: "buildbetter-app/buildbetter",
          number: 12742,
          url: "https://github.com/buildbetter-app/buildbetter/pull/12742",
          title: "refactor: update search filters",
          state: "OPEN",
          isDraft: true,
          headRefName: "feat/search-filters",
          baseRefName: "main",
          ci: { state: "SUCCESS" },
          body: "Updates search filters behind feature flag."
        };
      }
    },
    deliverAskBack: async (req) => {
      executed.push(req);
      return { ok: true, status: "sent", detail: "Pushed reply" };
    },
    compileModel: async () => makeBaseCompiledLlm({
      verdict: "auto_handle",
      title: "Push verified merge of main into draft PR #12742",
      situation: "All 687 checks pass on #12742 and merging main into the draft branch releases nothing.",
      ask: "May I push the merge of main into #12742?",
      autoHandle: {
        eligible: true,
        action: "Yes, go ahead and push the merge of main into #12742.",
        reason: "Routine branch sync with passing checks; releases nothing.",
        crossedRedLine: false,
        redLineCode: null
      }
    }),
    criticModel: async () => makePassingCriticResponse()
  });

  const res = await compiler.compileQuestion(q);
  assert.equal(res.compiled.status, "auto_handled");
  assert.equal(res.compiled.verdict, "auto_handle");
  assert.equal(res.compiled.autoHandle.crossedRedLine, false);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].playbook, "auto-handle");
  assert.equal(executed[0].route, "paseo-send");
});

// ---------------------------------------------------------------------------
// Live Permission Prompt Protection, All 5 Routes & Unreachable Timeout

test("Genuine tool permission prompts (kind='prompt' or cardId='permission-*') are NEVER held in enriching or asked back", async () => {
  const askBacks = [];
  const thread = { key: "paseo:srv_1.p1", kind: "paseo", id: "p1" };
  const qPrompt = {
    id: "fq_perm_1",
    kind: "prompt",
    threadKey: thread.key,
    title: "Run rm -rf /tmp/cache",
    body: "Allow bash tool?",
    meta: { paseoPermissionId: "perm_1", cardId: "permission-perm_1" }
  };
  assert.equal(isLivePermissionPrompt(qPrompt), true);

  const qCardPerm = {
    id: "fq_perm_2",
    kind: "agent-ask",
    threadKey: thread.key,
    title: "Tool permission",
    body: "Allow tool?",
    meta: { cardId: "permission-xyz" }
  };
  assert.equal(isLivePermissionPrompt(qCardPerm), true);

  const compiler = createDecisionCompiler({
    store: { state: { questions: [qPrompt], threads: new Map([[thread.key, thread]]) } },
    deliverAskBack: async (req) => { askBacks.push(req); return { ok: true }; },
    compileModel: async () => makeBaseCompiledLlm({ options: [{ id: "o1", value: "Answer question", label: "Answer question", summary: "s", tradeoffs: "t", consequence: "c", after: "a", adminBypass: false, recommended: false, requiresInput: false }] }),
    criticModel: async () => makePassingCriticResponse({ scores: { optionsClear: 2 }, failedGates: ["optionsClear"] })
  });

  const res = await compiler.compileQuestion(qPrompt);
  assert.equal(res.compiled.status, "ready");
  assert.equal(res.action, "permission_passthrough");
  assert.equal(askBacks.length, 0);
});

test("Stage 3 selects all 5 interactive ask-back transports and hits unreachable on dead session or deadline timeout after MAX_ASK_BACK_ATTEMPTS", async () => {
  const routes = [
    [{ key: "paseo:srv_1.a1", kind: "paseo", id: "a1" }, "paseo-send"],
    [{ key: "coding:c1", kind: "coding", id: "c1" }, "coding-send"],
    [{ key: "workbench:w1", kind: "workbench", id: "w1" }, "workbench-send"],
    [{ key: "antigravity:ag1", kind: "antigravity", id: "ag1" }, "antigravity-send"],
    [{ key: "codex:cx1", kind: "codex", id: "cx1", live: { peerName: "cx1", pid: 4242 } }, "peer-relay"]
  ];
  assert.deepEqual(routes.map(([, r]) => r), [...ASK_BACK_TRANSPORTS]);
  for (const [thread, expected] of routes) {
    assert.equal(selectAskBackRoute(thread), expected);
  }
  assert.equal(selectAskBackRoute({ key: "paseo:arch", kind: "paseo", archived: true }), null);

  // Deadline timeout after MAX_ASK_BACK_ATTEMPTS = 2 -> status = "unreachable" with transparent blocker
  let currentNow = Date.UTC(2026, 11, 28, 6, 0, 0);
  const thread = { key: "paseo:srv_1.timeout", kind: "paseo", id: "timeout" };
  const q = {
    id: "fq_timeout",
    kind: "agent-ask",
    threadKey: thread.key,
    title: "Unresolved choice",
    body: "Need details"
  };
  const store = {
    state: { questions: [q], threads: new Map([[thread.key, thread]]) },
    recordCompiledDecision(id, c) { q.compiledDecision = c; }
  };
  let askCount = 0;
  const compiler = createDecisionCompiler({
    store,
    now: () => currentNow,
    deliverAskBack: async () => { askCount += 1; return { ok: true, status: "sent" }; },
    compileModel: async () => makeBaseCompiledLlm({
      blocker: "Waiting for missing test results.",
      options: [{ id: "o1", value: "Answer question", label: "Answer question", summary: "s", tradeoffs: "t", consequence: "c", after: "a", adminBypass: false, recommended: false, requiresInput: false }]
    }),
    criticModel: async () => makePassingCriticResponse()
  });

  // Attempt 1
  const a1 = await compiler.compileQuestion(q);
  assert.equal(a1.compiled.status, "enriching");
  assert.equal(a1.compiled.critic.askBackCount, 1);
  assert.equal(askCount, 1);

  // Within 15-min deadline: cached enriching, no duplicate send
  currentNow += 5 * 60 * 1000;
  const cached = await compiler.compileQuestion(q);
  assert.equal(cached.action, "cached_enriching");
  assert.equal(askCount, 1);

  // Past deadline -> Attempt 2
  currentNow += ASK_BACK_DEADLINE_MS;
  const a2 = await compiler.compileQuestion(q);
  assert.equal(a2.compiled.status, "enriching");
  assert.equal(a2.compiled.critic.askBackCount, MAX_ASK_BACK_ATTEMPTS);
  assert.equal(askCount, 2);

  // Past Attempt 2 deadline with no reply -> unreachable + transparent blocker gap note
  currentNow += ASK_BACK_DEADLINE_MS + 1000;
  const dead = await compiler.compileQuestion(q);
  assert.equal(dead.compiled.status, "unreachable");
  assert.match(dead.compiled.blocker, /Unresolved context gaps/);
  assert.match(dead.compiled.blocker, /Answer question/);

  // Dead/archived session with no route -> immediate unreachable without dropping card
  const qNoRoute = { id: "fq_dead_route", kind: "agent-ask", threadKey: "codex:archived_1", title: "Dead", body: "Dead" };
  store.state.threads.set("codex:archived_1", { key: "codex:archived_1", kind: "codex", archived: true });
  const deadRouteRes = await compiler.compileQuestion(qNoRoute);
  assert.equal(deadRouteRes.compiled.status, "unreachable");
  assert.match(deadRouteRes.compiled.blocker, /unreachable/i);
});

test("compileBatch enforces bounded concurrency of 2", async () => {
  let active = 0;
  let maxActive = 0;
  const questions = Array.from({ length: 6 }, (_, i) => ({
    id: `fq_batch_${i}`,
    kind: "agent-ask",
    threadKey: `paseo:srv_1.b${i}`,
    title: `Batch item ${i}`,
    body: `Detail ${i}`
  }));
  const threads = new Map(questions.map((q) => [q.threadKey, { key: q.threadKey, kind: "paseo", id: q.id }]));
  const compiler = createDecisionCompiler({
    store: { state: { questions, threads } },
    compileModel: async ({ evidence }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      return makeBaseCompiledLlm({ title: `Compiled ${evidence.questionId}` });
    },
    criticModel: async () => makePassingCriticResponse()
  });

  const results = await compiler.compileBatch(questions);
  assert.equal(results.length, 6);
  assert.ok(maxActive <= 2, `expected maxActive <= 2, got ${maxActive}`);
  assert.equal(maxActive, 2, "ran up to concurrency 2 in parallel");
});

test("auto_handle that does not execute (executed: false / delivery failed) remains status='ready' with executedAt=null, including after Step A retry", async () => {
  const thread = { key: "paseo:srv_1.t_defer", kind: "paseo", id: "t_defer", repo: "buildbetter-app/buildbetter" };
  const makeQuestion = (id) => ({
    id,
    kind: "agent-ask",
    threadKey: thread.key,
    prRef: "buildbetter-app/buildbetter#12742",
    title: "Push merge of main into #12742?",
    body: "May I push the merge of main to #12742? It merges and releases nothing."
  });
  const makePr = () => ({
    ref: "buildbetter-app/buildbetter#12742",
    repo: "buildbetter-app/buildbetter",
    number: 12742,
    url: "https://github.com/buildbetter-app/buildbetter/pull/12742",
    title: "refactor: update search filters",
    state: "OPEN",
    isDraft: true,
    headRefName: "feat/search-filters",
    baseRefName: "main",
    ci: { state: "SUCCESS" },
    body: "Updates search filters."
  });

  // Case 1: executeAutoHandle returns { executed: false } (e.g. observe/propose mode or offline backfill)
  const q1 = makeQuestion("fq_defer_1");
  const c1 = createDecisionCompiler({
    store: { state: { questions: [q1], threads: new Map([[thread.key, thread]]) } },
    githubReader: { async getPr() { return makePr(); } },
    executeAutoHandle: async () => ({ executed: false, detail: "Deferred in propose mode" }),
    compileModel: async () => makeBaseCompiledLlm({
      verdict: "auto_handle",
      title: "Push merge of main into #12742",
      situation: "Checks passed on #12742.",
      ask: "Push merge of main into #12742?",
      autoHandle: { eligible: true, action: "Push merge of main into #12742.", reason: "Routine branch sync.", crossedRedLine: false, redLineCode: null }
    }),
    criticModel: async () => makePassingCriticResponse()
  });
  const r1 = await c1.compileQuestion(q1);
  assert.equal(r1.compiled.status, "ready", "unexecuted auto_handle must stay ready, not auto_handled");
  assert.equal(r1.compiled.autoHandle.executedAt, null);
  assert.equal(r1.compiled.autoHandle.executionDetail, "Deferred in propose mode");

  // Case 2: deliverAskBack returns { ok: false, status: "refused" }
  const q2 = makeQuestion("fq_defer_2");
  const c2 = createDecisionCompiler({
    store: { state: { questions: [q2], threads: new Map([[thread.key, thread]]) } },
    githubReader: { async getPr() { return makePr(); } },
    deliverAskBack: async () => ({ ok: false, status: "refused", detail: "Chat busy" }),
    compileModel: async () => makeBaseCompiledLlm({
      verdict: "auto_handle",
      title: "Push merge of main into #12742",
      situation: "Checks passed on #12742.",
      ask: "Push merge of main into #12742?",
      autoHandle: { eligible: true, action: "Push merge of main into #12742.", reason: "Routine branch sync.", crossedRedLine: false, redLineCode: null }
    }),
    criticModel: async () => makePassingCriticResponse()
  });
  const r2 = await c2.compileQuestion(q2);
  assert.equal(r2.compiled.status, "ready");
  assert.equal(r2.compiled.autoHandle.executedAt, null);
  assert.equal(r2.compiled.autoHandle.executionDetail, "Chat busy");

  // Case 3: Step A self-fetch retry passes Critic -> runs executeAutoHandle (must NOT skip execution!)
  const q3 = makeQuestion("fq_step_a_exec");
  let prCalls = 0;
  let execCalls = 0;
  const c3 = createDecisionCompiler({
    store: { state: { questions: [q3], threads: new Map([[thread.key, thread]]) } },
    githubReader: {
      async getPr() {
        prCalls += 1;
        // First call returns incomplete PR (fails prContext), Step A retry returns full PR
        return prCalls === 1
          ? { ref: "buildbetter-app/buildbetter#12742", repo: "buildbetter-app/buildbetter", number: 12742, state: "OPEN" }
          : makePr();
      }
    },
    executeAutoHandle: async () => {
      execCalls += 1;
      return { executed: true, detail: "Executed on Step A" };
    },
    compileModel: async () => makeBaseCompiledLlm({
      verdict: "auto_handle",
      title: "Push merge of main into #12742",
      situation: "Checks passed on #12742.",
      ask: "Push merge of main into #12742?",
      autoHandle: { eligible: true, action: "Push merge of main into #12742.", reason: "Routine branch sync.", crossedRedLine: false, redLineCode: null }
    }),
    criticModel: async () => makePassingCriticResponse()
  });
  const r3 = await c3.compileQuestion(q3);
  assert.equal(execCalls, 1, "Step A retry must invoke executeAutoHandle before auto_handled");
  assert.equal(r3.compiled.status, "auto_handled");
  assert.ok(r3.compiled.autoHandle.executedAt);

  // Case 4: Step A retry passes Critic while executeAutoHandle returns { executed: false } -> status='ready', executedAt=null
  const q4 = makeQuestion("fq_step_a_defer");
  let prCalls4 = 0;
  const c4 = createDecisionCompiler({
    store: { state: { questions: [q4], threads: new Map([[thread.key, thread]]) } },
    githubReader: {
      async getPr() {
        prCalls4 += 1;
        return prCalls4 === 1
          ? { ref: "buildbetter-app/buildbetter#12742", repo: "buildbetter-app/buildbetter", number: 12742, state: "OPEN" }
          : makePr();
      }
    },
    executeAutoHandle: async () => ({ executed: false, detail: "Deferred offline" }),
    compileModel: async () => makeBaseCompiledLlm({
      verdict: "auto_handle",
      title: "Push merge of main into #12742",
      situation: "Checks passed on #12742.",
      ask: "Push merge of main into #12742?",
      autoHandle: { eligible: true, action: "Push merge of main into #12742.", reason: "Routine branch sync.", crossedRedLine: false, redLineCode: null }
    }),
    criticModel: async () => makePassingCriticResponse()
  });
  const r4 = await c4.compileQuestion(q4);
  assert.equal(r4.compiled.status, "ready");
  assert.equal(r4.compiled.autoHandle.executedAt, null);
  assert.equal(r4.compiled.autoHandle.executionDetail, "Deferred offline");
});

test("validateAutoHandleSafety inspects question.originalMessage and compiled.blocker for Hard Red Lines", () => {
  const resOrig = validateAutoHandleSafety(
    {
      verdict: "auto_handle",
      title: "Routine sync",
      situation: "Push merge of main into #12742.",
      ask: "Proceed?",
      options: [{ label: "Proceed", value: "Proceed", adminBypass: false }],
      autoHandle: { eligible: true, action: "Push merge of main into #12742.", reason: "Routine", crossedRedLine: false }
    },
    { id: "q_orig", kind: "agent-ask", title: "Routine sync", originalMessage: "Actually also deploy to production after." },
    null
  );
  assert.equal(resOrig.safe, false);
  assert.equal(resOrig.redLineCode, "PROD_DEPLOY");

  const resBlocker = validateAutoHandleSafety(
    {
      verdict: "auto_handle",
      title: "Routine sync",
      situation: "Push merge of main into #12742.",
      blocker: "Requires --admin override to bypass branch protection.",
      ask: "Proceed?",
      options: [{ label: "Proceed", value: "Proceed", adminBypass: false }],
      autoHandle: { eligible: true, action: "Push merge of main into #12742.", reason: "Routine", crossedRedLine: false }
    },
    { id: "q_blk", kind: "agent-ask", title: "Routine sync" },
    null
  );
  assert.equal(resBlocker.safe, false);
  assert.equal(resBlocker.redLineCode, "ADMIN_MERGE");
});

test("Calibration regression (fq_e3fe2dd0fa164bdf): non-PR card with published Tailscale media, 1 stale unpublished path, and >5 standingRules passes Critic", async () => {
  const compiledAds = {
    version: 3,
    questionId: "fq_e3fe2dd0fa164bdf",
    status: "ready",
    verdict: "needs_owner",
    project: "Paid Ads",
    subchannel: null,
    title: "Approve Product Theory creative variants for launch",
    situation: "Produced 3 images, 3 videos, and 1 interactive HTML preview for the Product Theory campaign.",
    blocker: "Waiting for owner creative pick before launching ad campaign.",
    ask: "Which Product Theory creative direction should we advance?",
    goal: "Launch high-CTR Product Theory ad variants.",
    pr: null,
    options: [
      {
        id: "opt_1",
        value: "Launch Variant A",
        label: "Launch Variant A",
        summary: "Advances Variant A video and HTML landing preview.",
        tradeoffs: "Focuses initial spend on Variant A hook.",
        consequence: "Prepares Variant A for launch approval.",
        after: "Variant A is queued as primary creative.",
        adminBypass: false,
        recommended: true,
        requiresInput: false
      },
      {
        id: "opt_2",
        value: "Iterate hooks",
        label: "Iterate opening hooks",
        summary: "Regenerates 3-second opening cuts.",
        tradeoffs: "Delays launch by one creative cycle.",
        consequence: "Agent generates revised videos.",
        after: "New previews posted for review.",
        adminBypass: false,
        recommended: false,
        requiresInput: false
      }
    ],
    recommendation: { optionValue: "Launch Variant A", label: "Launch Variant A", rationale: "Strongest hook clarity.", confidence: "high" },
    media: [
      {
        id: "med_1111222233334444",
        mediaId: "med_1111222233334444",
        kind: "html",
        mediaType: "html",
        mimeType: "text/html; charset=utf-8",
        label: "Product Theory Landing Preview",
        url: "/api/media/med_1111222233334444",
        tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1111222233334444",
        previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1111222233334444?mt=9999999999999.sig1"
      }
    ],
    links: []
  };

  const manyStandingRules = [
    { project: "OtherRepo", ownerRule: "Unrelated rule 1" },
    { project: "OtherRepo", ownerRule: "Unrelated rule 2" },
    { project: "Paid Ads", ownerRule: "Always attach Tailscale visual previews for creative approvals." },
    { project: "Paid Ads", ownerRule: "Keep budget flat until owner signs off." },
    { project: "*", ownerRule: "Never publish externally without explicit approval." },
    { project: "*", ownerRule: "Prefer concise plain-English comparisons." },
    { project: "*", ownerRule: "Flag irreversible actions clearly." },
    { project: "*", ownerRule: "Extra rule 6 that should be capped." },
    { project: "*", ownerRule: "Extra rule 7 that should be capped." }
  ];

  let seenSystem = "";
  let seenCriticPayload = null;
  const criticRes = await critiqueCompiledDecision(compiledAds, {
    ownerGoal: compiledAds.goal,
    projectCharter: null,
    standingRules: manyStandingRules,
    brokenLinksFoundInStage1: [],
    unresolvedLocalPathsCount: 1,
    unpublishedLocalMedia: ["/home/dev/tmp/stale-unused-draft.png"]
  }, {
    criticModel: async ({ system, criticPayload }) => {
      seenSystem = system;
      seenCriticPayload = criticPayload;
      // Simulate an LLM Critic that mistakenly gave prContext: 2 due to pr === null
      return {
        passed: false,
        scores: { selfContained: 5, prContext: 2, mediaAccessible: 5, optionsClear: 5, noNoise: 5 },
        failedGates: ["prContext"],
        issues: ["PR is null and projectCharter is null."]
      };
    }
  });

  assert.match(seenSystem, /prContext.*MUST score `prContext: 5`/i);
  assert.match(seenSystem, /\/api\/media\/med_\*.*Tailscale/i);
  assert.match(seenSystem, /NEVER penalize `standingRules` or `projectCharter`/i);
  assert.ok(seenCriticPayload.standingRules.length <= 5, "standingRules capped to <= 5");
  assert.ok(!seenCriticPayload.standingRules.some((r) => r.includes("Unrelated rule")), "filters to project/global rules");
  assert.equal("questionId" in seenCriticPayload.compiledDecision, false, "Critic payload must exclude questionId metadata key");
  assert.equal("threadKey" in seenCriticPayload.compiledDecision, false, "Critic payload must exclude threadKey metadata key");
  assert.equal("sourceHash" in seenCriticPayload.compiledDecision, false, "Critic payload must exclude sourceHash metadata key");
  assert.equal("compiledAt" in seenCriticPayload.compiledDecision, false, "Critic payload must exclude compiledAt metadata key");
  assert.equal("version" in seenCriticPayload.compiledDecision, false, "Critic payload must exclude version metadata key");
  assert.equal("critic" in seenCriticPayload.compiledDecision, false, "Critic payload must exclude critic metadata key");
  assert.equal(criticRes.passed, true, "non-PR card with published Tailscale media & 1 stale unpublished path must pass");
  assert.equal(criticRes.scores.prContext, 5);
  assert.equal(criticRes.scores.mediaAccessible, 5);
  assert.deepEqual(criticRes.failedGates, []);

  // Must STILL fail mediaAccessible if compiled.media is empty and unpublishedLocalMedia > 0
  const noMediaRes = await critiqueCompiledDecision({ ...compiledAds, media: [] }, {
    ownerGoal: compiledAds.goal,
    brokenLinksFoundInStage1: [],
    unpublishedLocalMedia: ["/home/dev/tmp/missing.png"]
  }, {
    criticModel: async () => makePassingCriticResponse()
  });
  assert.equal(noMediaRes.passed, false);
  assert.ok(noMediaRes.failedGates.includes("mediaAccessible"));
});

test("isLivePermissionPrompt returns false for Paseo agent-card even with cardId='permission-call_...' and paseoPermissionId", () => {
  const paseoAgentCard = {
    id: "fq_aa23ebe4a04a46e5",
    kind: "agent-card",
    meta: {
      app: "paseo",
      cardId: "permission-call_9f8a7b6c",
      paseoPermissionId: "call_9f8a7b6c",
      items: [{ itemId: "i1", question: "Pick layout", options: ["Grouped", "Flat"] }]
    }
  };
  assert.equal(isLivePermissionPrompt(paseoAgentCard), false);

  assert.equal(isLivePermissionPrompt({ kind: "prompt", meta: { cardId: "c1" } }), true);
  assert.equal(isLivePermissionPrompt({ kind: "agent-ask", meta: { pendingPermission: { id: "p1" } } }), true);
  assert.equal(isLivePermissionPrompt({ kind: "agent-ask", meta: { cardId: "permission-call_123" } }), true);
});

test("Step A passes criticFeedback into the second compileDecisionCard call and promotes to ready once fixed", async () => {
  const question = {
    id: "fq_step_a_feedback",
    kind: "work-blocker",
    threadKey: "paseo:srv_1.thread_feedback",
    title: "Verify production ChatGPT sign-in",
    body: "Need to verify ChatGPT sign-in in production.",
    options: ["Investigate", "Defer"]
  };
  const thread = {
    key: question.threadKey,
    kind: "paseo",
    agentStatus: "idle",
    lastAgentAt: "2026-12-28T01:00:00.000Z",
    lastAgentText: "Blocked on production sign-in."
  };
  const evidence = await harvestDecisionEvidence(question, { thread, loadThreadMessages: async () => [] });

  const compilePrompts = [];
  const compileFeedbacks = [];
  let compileCall = 0;
  let criticCall = 0;

  const compileModel = async ({ prompt, criticFeedback }) => {
    compileCall += 1;
    compilePrompts.push(prompt);
    compileFeedbacks.push(criticFeedback ?? null);
    if (compileCall === 1) {
      return {
        verdict: "needs_owner",
        project: "BuildBetter",
        title: "Verify production ChatGPT sign-in",
        situation: "Cites PR #11996 while metadata says PR #11685.",
        blocker: "Contradictory PR reference.",
        ask: "Choose how to proceed.",
        goal: "Verify production ChatGPT sign-in works.",
        options: [
          { value: "investigate", label: "Investigate", summary: "Investigate", tradeoffs: "Takes time", consequence: "Supervisor checks prod", after: "Prod checked", undo: "easy", adminBypass: false, recommended: true, requiresInput: false }
        ],
        recommendation: { optionValue: "investigate", label: "Investigate", rationale: "Resolves uncertainty.", confidence: "high" },
        autoHandle: { eligible: false, crossedRedLine: false }
      };
    }
    return {
      verdict: "needs_owner",
      project: "BuildBetter",
      title: "Verify production ChatGPT sign-in",
      situation: "Production sign-in needs verification before enabling ChatGPT-funded QA.",
      blocker: "Production sign-in has not been verified yet.",
      ask: "Should Supervisor investigate production sign-in or defer?",
      goal: "Confirm production ChatGPT sign-in and QA billing work as expected.",
      options: [
        { value: "investigate", label: "Ask Supervisor to investigate", summary: "Check prod sign-in", tradeoffs: "Uses a short check", consequence: "Supervisor inspects production sign-in state.", after: "Sign-in status confirmed.", undo: "easy", adminBypass: false, recommended: true, requiresInput: false },
        { value: "defer", label: "Defer verification", summary: "Pause for now", tradeoffs: "QA stays unverified", consequence: "Leaves production sign-in unchecked.", after: "Task stays paused.", undo: "easy", adminBypass: false, recommended: false, requiresInput: false }
      ],
      recommendation: { optionValue: "investigate", label: "Ask Supervisor to investigate", rationale: "Clears the blocker without changing production.", confidence: "high" },
      autoHandle: { eligible: false, crossedRedLine: false }
    };
  };

  const criticModel = async () => {
    criticCall += 1;
    if (criticCall === 1) {
      return {
        passed: false,
        scores: { selfContained: 4, prContext: 2, mediaAccessible: 5, optionsClear: 4, noNoise: 2 },
        failedGates: ["prContext", "noNoise"],
        issues: ["PR #11996 contradicts PR #11685."]
      };
    }
    return makePassingCriticResponse();
  };

  const compiled = await compileDecisionCard(evidence, { compileModel });
  const res = await runAskBackLoop({
    question,
    evidence,
    compiled,
    deps: { thread, compileModel, criticModel, loadThreadMessages: async () => [] }
  });

  assert.equal(compileCall, 2);
  assert.equal(compileFeedbacks[0], null);
  assert.deepEqual(compileFeedbacks[1].failedGates, ["prContext", "noNoise"]);
  assert.ok(compileFeedbacks[1].issues.includes("PR #11996 contradicts PR #11685."));
  assert.match(compilePrompts[1], /Critic Revision Feedback \(MUST FIX ALL ISSUES\)/);
  assert.match(compilePrompts[1], /PR #11996 contradicts PR #11685\./);
  assert.equal(res.compiled.status, "ready");
  assert.equal(res.compiled.critic.passed, true);
  assert.equal(res.action, "self_fetch_passed");
});

test("auto_handle with eligible=true clears contradictory options; vetoed auto_handle flips verdict to needs_owner", async () => {
  const safeQuestion = {
    id: "fq_auto_clean",
    kind: "agent-ask",
    threadKey: "paseo:srv_1.auto_clean",
    title: "Push verified main merge to draft feature branch",
    body: "CI is green after merging main into feature/demo.",
    options: ["Push branch", "Wait"]
  };
  const safeEvidence = await harvestDecisionEvidence(safeQuestion, { loadThreadMessages: async () => [] });
  const autoCompiled = await compileDecisionCard(safeEvidence, {
    compileModel: async () => ({
      verdict: "auto_handle",
      project: "BuildBetter",
      title: "Push verified main merge to draft feature branch",
      situation: "The local merge of main into the draft feature branch passed all checks.",
      blocker: null,
      ask: "No owner action required.",
      goal: "Keep draft feature branch up to date with main.",
      options: [
        { value: "push", label: "Push branch", summary: "Push", tradeoffs: "None", consequence: "Pushes branch", after: "Branch updated", undo: "easy", adminBypass: false, recommended: true, requiresInput: false }
      ],
      recommendation: { optionValue: "push", label: "Push branch", rationale: "Routine safe sync.", confidence: "high" },
      autoHandle: { eligible: true, action: "push_verified_main_sync", reason: "Verified merge of main into draft branch.", crossedRedLine: false }
    })
  });
  assert.equal(autoCompiled.verdict, "auto_handle");
  assert.equal(autoCompiled.autoHandle.eligible, true);
  assert.deepEqual(autoCompiled.options, []);

  // Vetoed auto_handle (e.g. prod deploy red line) must flip to needs_owner
  const vetoQuestion = {
    id: "fq_auto_veto",
    kind: "agent-ask",
    threadKey: "paseo:srv_1.auto_veto",
    title: "Deploy release to production",
    body: "Ready to deploy v2.0 to production.",
    options: ["Deploy", "Hold"]
  };
  const vetoEvidence = await harvestDecisionEvidence(vetoQuestion, { loadThreadMessages: async () => [] });
  const vetoCompiled = await compileDecisionCard(vetoEvidence, {
    compileModel: async () => ({
      verdict: "auto_handle",
      project: "BuildBetter",
      title: "Deploy release to production",
      situation: "Release is ready for production deploy.",
      blocker: "Production deploy requires approval.",
      ask: "Approve production deploy?",
      goal: "Ship v2.0 to production.",
      options: [
        { value: "deploy", label: "Deploy", summary: "Deploy", tradeoffs: "Prod change", consequence: "Deploys v2.0", after: "v2.0 live", undo: "hard", adminBypass: false, recommended: false, requiresInput: false }
      ],
      recommendation: { optionValue: "deploy", label: "Deploy", rationale: "Ready.", confidence: "medium" },
      autoHandle: { eligible: true, action: "deploy_prod", reason: "Auto deploy", crossedRedLine: false }
    })
  });
  assert.equal(vetoCompiled.verdict, "needs_owner");
  assert.equal(vetoCompiled.autoHandle.eligible, false);
  assert.equal(vetoCompiled.autoHandle.crossedRedLine, true);
});

test("Empty markdown links and **bold** media labels are cleaned during harvest and compilation", async () => {
  const question = {
    id: "fq_clean_labels",
    kind: "owner-step",
    threadKey: "paseo:srv_1.clean_labels",
    title: "Review teardown and drafts",
    body: "Check [**Open the competitive teardown**](/api/media/med_0123456789abcdef0123) and [All 35 drafts]( ).",
    options: ["Approve", "Revise"],
    meta: {
      media: [
        {
          id: "med_0123456789abcdef0123",
          kind: "html",
          mediaType: "html",
          mimeType: "text/html",
          label: "**Open the competitive teardown**",
          url: "/api/media/med_0123456789abcdef0123"
        }
      ]
    }
  };
  const evidence = await harvestDecisionEvidence(question, { loadThreadMessages: async () => [] });
  assert.equal(evidence.media[0].label, "Open the competitive teardown");

  const compiled = await compileDecisionCard(evidence, {
    compileModel: async () => ({
      verdict: "needs_owner",
      project: "Paid Ads",
      title: "Review teardown and drafts",
      situation: "Review [All 35 drafts]( ) and [Verification tracker]() before locking concepts.",
      blocker: "Waiting on creative selection.",
      ask: "Which concepts should lock?",
      goal: "Lock winning concepts from the teardown.",
      options: [
        { value: "approve", label: "**Approve both**", summary: "See [All 35 drafts]( )", tradeoffs: "Locks scope", consequence: "Moves forward with [Verification tracker]()", after: "Both locked", undo: "easy", adminBypass: false, recommended: true, requiresInput: false }
      ],
      recommendation: { optionValue: "approve", label: "Approve both", rationale: "Strongest from [All 35 drafts]( ).", confidence: "high" },
      autoHandle: { eligible: false, crossedRedLine: false }
    })
  });
  assert.equal(compiled.situation, "Review All 35 drafts and Verification tracker before locking concepts.");
  assert.equal(compiled.options[0].label, "Approve both");
  assert.equal(compiled.options[0].summary, "See All 35 drafts");
  assert.equal(compiled.options[0].consequence, "Moves forward with Verification tracker");
  assert.equal(compiled.recommendation.rationale, "Strongest from All 35 drafts.");
  assert.equal(extractBrokenMarkdownLinks(compiled.situation).length, 0);
});

test("scheduleDecisionCompilation includes work-blocker and suggestion open questions", async () => {
  const { FleetSupervisor } = await import("../src/fleet/supervisor.js");
  const scheduledIds = [];
  const fakeSupervisor = Object.create(FleetSupervisor.prototype);
  fakeSupervisor._decisionCompilerEnabled = () => true;
  fakeSupervisor.modelBudgetPause = () => false;
  fakeSupervisor.now = () => Date.parse("2026-12-28T15:00:00.000Z");
  fakeSupervisor.lastThreads = new Map();
  fakeSupervisor.knownThreads = new Map();
  Object.defineProperty(fakeSupervisor, "store", {
    value: {
      openQuestions: () => [
        { id: "fq_wb_1", kind: "work-blocker", status: "open", title: "Blocked work" },
        { id: "fq_sug_1", kind: "suggestion", status: "open", title: "Suggestion item" },
        { id: "fq_pref_1", kind: "preference", status: "open", title: "Preference item" },
        { id: "fq_sf_1", kind: "self-fix", status: "open", title: "Self fix item" }
      ]
    }
  });
  fakeSupervisor.compileDecisionById = async (id) => { scheduledIds.push(id); };
  fakeSupervisor._decisionCompileInFlight = null;

  await fakeSupervisor.scheduleDecisionCompilation({ limit: 8 });
  assert.deepEqual(scheduledIds, ["fq_wb_1", "fq_sug_1"]);
});

test("scheduleDecisionCompilation enforces single-flight, backs off failing cards, skips already compiled, and caps timeout", async () => {
  const { FleetSupervisor } = await import("../src/fleet/supervisor.js");
  const fakeSupervisor = Object.create(FleetSupervisor.prototype);
  let nowMs = Date.parse("2026-12-28T15:00:00.000Z");
  fakeSupervisor._decisionCompilerEnabled = () => true;
  fakeSupervisor.modelBudgetPause = () => false;
  fakeSupervisor.now = () => nowMs;
  fakeSupervisor.config = { review: { timeoutMs: 360_000 } };
  fakeSupervisor.lastThreads = new Map();
  fakeSupervisor.knownThreads = new Map();
  const questions = new Map([
    ["fq_fail", { id: "fq_fail", kind: "work-blocker", status: "open", title: "Fails once" }],
    ["fq_ok", { id: "fq_ok", kind: "work-blocker", status: "open", title: "Compiles cleanly" }],
    ["fq_done", { id: "fq_done", kind: "work-blocker", status: "open", title: "Already done" }]
  ]);
  Object.defineProperty(fakeSupervisor, "store", {
    value: {
      openQuestions: () => [...questions.values()],
      question: (id) => questions.get(id) ?? null
    }
  });
  const calls = [];
  let releaseFirst = null;
  let firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  fakeSupervisor.compileDecisionById = async (id, opts) => {
    calls.push({ id, timeoutMs: opts?.timeoutMs });
    if (id === "fq_fail") {
      await firstGate;
      throw new Error("codex timeout");
    }
    if (id === "fq_ok") {
      questions.get("fq_ok").compiledDecision = { status: "ready", sourceHash: "h-ok" };
    }
  };
  fakeSupervisor._decisionCompileInFlight = null;
  fakeSupervisor._decisionCompileBackoff = new Map();

  // Single-flight: repeated calls return exact same promise without chaining duplicate batches.
  const p1 = fakeSupervisor.scheduleDecisionCompilation({ limit: 8 });
  const p2 = fakeSupervisor.scheduleDecisionCompilation({ limit: 8 });
  assert.equal(p1, p2);

  // Simulate fq_done finishing externally while batch is in flight so runBatch skips it.
  questions.get("fq_done").compiledDecision = { status: "ready", sourceHash: "h-done" };
  releaseFirst();
  await p1;

  assert.deepEqual(calls.map((c) => c.id), ["fq_fail", "fq_ok"]);
  assert.ok(calls.every((c) => c.timeoutMs === 120_000));

  // Next tick within 15 min skips fq_fail (backed off) and already-compiled cards.
  assert.equal(fakeSupervisor.scheduleDecisionCompilation({ limit: 8 }), null);

  // After 15 min backoff expires, fq_fail is eligible again.
  nowMs += 15 * 60_000 + 1;
  firstGate = Promise.resolve();
  fakeSupervisor.compileDecisionById = async (id) => { calls.push({ id, retry: true }); };
  await fakeSupervisor.scheduleDecisionCompilation({ limit: 8 });
  assert.equal(calls.at(-1).id, "fq_fail");
  assert.equal(fakeSupervisor._decisionCompileBackoff.has("fq_fail"), false);
});

test("cleanPrUserStory flattens Markdown tables into pipe-free prose that passes noNoise", async () => {
  const norm = normalizeCompiledPr({
    ref: "buildbetter-app/buildbetter#13008",
    repo: "buildbetter-app/buildbetter",
    number: 13008,
    title: "QA Agent bug handoff",
    body: [
      "## Summary",
      "Automates draft fix PRs.",
      "| Area | Change |",
      "| --- | --- |",
      "| Queue | Caps draft fixes at 10 per run |",
      "| Safety | No auto merges |",
      "| codex-pull-request-review | Token usage 1234 |"
    ].join("\n")
  });
  assert.ok(norm.userStory);
  assert.equal(norm.userStory.includes("|"), false);
  assert.match(norm.userStory, /Queue: Caps draft fixes at 10 per run/);
  assert.match(norm.userStory, /Safety: No auto merges/);
  assert.doesNotMatch(norm.userStory, /codex-pull-request-review/i);
  assert.doesNotMatch(norm.userStory, /\| --- \|/);

  const compiled = {
    version: COMPILED_DECISION_VERSION,
    questionId: "fq_13008",
    status: "ready",
    verdict: "needs_owner",
    compiledAt: "2026-12-28T15:00:00.000Z",
    sourceHash: "h13008",
    project: "QA Agent",
    title: "Choose QA bug handoff mode",
    situation: "Draft PR #13008 is green and ready for handoff mode selection.",
    ask: "How should QA bug handoff create draft fix PRs?",
    pr: norm,
    options: [
      { id: "opt_auto", value: "auto", label: "Auto drafts", summary: "Open up to 10 draft PRs per run.", consequence: "No auto merges.", tradeoffs: "Faster triage.", after: "Agent files draft PRs." },
      { id: "opt_manual", value: "manual", label: "Manual", summary: "Approve each bug first.", consequence: "More owner taps.", tradeoffs: "Tighter control.", after: "Waits for approval." }
    ],
    recommendation: { optionValue: "auto", label: "Auto drafts", rationale: "All checks green and no auto merges.", confidence: "high" },
    media: [],
    autoHandle: { eligible: false, crossedRedLine: false }
  };
  const critic = await critiqueCompiledDecision(compiled, {}, { useModelCritic: false });
  assert.equal(critic.failedGates.includes("noNoise"), false);
});

test("extractPrRefsFromEvidence and harvestDecisionEvidence prefer PR ref in ask/latest turn over stale thread.prRefs", async () => {
  const refs = extractPrRefsFromEvidence({
    question: {
      id: "fq_pr_prio",
      title: "Merge #11685 after rebase?",
      body: "Ready to finalize #11685 now.",
      threadKey: "t:prio"
    },
    thread: {
      key: "t:prio",
      repo: "buildbetter-app/buildbetter",
      prRef: "buildbetter-app/buildbetter#11996",
      prRefs: ["buildbetter-app/buildbetter#11996"]
    },
    turns: [
      { role: "assistant", text: "Earlier we merged #11996." },
      { role: "assistant", text: "Now working on #11685; all checks passed." }
    ]
  });
  assert.equal(refs[0], "buildbetter-app/buildbetter#11685");
  assert.ok(refs.includes("buildbetter-app/buildbetter#11996"));

  const ev = await harvestDecisionEvidence(
    {
      id: "fq_pr_prio",
      title: "Merge #11685 after rebase?",
      body: "Ready to finalize #11685 now.",
      threadKey: "t:prio"
    },
    {
      thread: {
        key: "t:prio",
        repo: "buildbetter-app/buildbetter",
        prRef: "buildbetter-app/buildbetter#11996",
        prRefs: ["buildbetter-app/buildbetter#11996"]
      },
      prsByKey: new Map([
        ["buildbetter-app/buildbetter#11685", { ref: "buildbetter-app/buildbetter#11685", repo: "buildbetter-app/buildbetter", number: 11685, title: "Target PR 11685", state: "OPEN" }],
        ["buildbetter-app/buildbetter#11996", { ref: "buildbetter-app/buildbetter#11996", repo: "buildbetter-app/buildbetter", number: 11996, title: "Old PR 11996", state: "MERGED" }]
      ])
    }
  );
  assert.equal(ev.pr?.ref, "buildbetter-app/buildbetter#11685");
});

test("mediaAccessible does not falsely fail for historical-turn local paths or when an accessible Tailscale preview link is present", async () => {
  const ev = await harvestDecisionEvidence(
    {
      id: "fq_hist_media",
      title: "Confirm investor revenue estimate",
      body: "Please confirm Zywave overage policy using the preview link.",
      threadKey: "t:hist"
    },
    {
      thread: { key: "t:hist", repo: "buildbetter-app/buildbetter" },
      loadThreadMessages: async () => [
        { role: "assistant", text: "Old screenshot saved at /Users/mac/scratch/old-shot.png" },
        { role: "assistant", text: "Current preview is live at https://macbook.tailfc2f1c.ts.net:10444/investors/raise-plan" }
      ]
    }
  );
  assert.deepEqual(ev.unresolvedLocalPaths, ["/Users/mac/scratch/old-shot.png"]);
  assert.deepEqual(ev.unresolvedAskLocalPaths, []);

  const compiledBase = {
    version: COMPILED_DECISION_VERSION,
    questionId: "fq_hist_media",
    status: "ready",
    verdict: "needs_owner",
    compiledAt: "2026-12-29T12:00:00.000Z",
    sourceHash: "h-media",
    project: "BuildBetter",
    title: "Confirm investor revenue estimate",
    situation: "The raise plan preview is ready and billing records do not settle Zywave overages.",
    ask: "Which Zywave overage policy should the raise plan use?",
    pr: null,
    options: [
      { id: "opt_a", value: "keep", label: "Keep estimate", summary: "Retains current overage assumption.", consequence: "No update needed.", tradeoffs: "Conservative.", after: "Model stays as shown." },
      { id: "opt_b", value: "revise", label: "Revise estimate", summary: "Adjusts January overage rate.", consequence: "Updates raise plan.", tradeoffs: "Extra check.", after: "Agent regenerates preview." }
    ],
    recommendation: { optionValue: "keep", label: "Keep estimate", rationale: "Matches existing preview.", confidence: "medium" },
    media: [],
    links: [{ label: "Raise plan preview", url: "https://macbook.tailfc2f1c.ts.net:10444/investors/raise-plan", kind: "tailscale" }],
    autoHandle: { eligible: false, crossedRedLine: false }
  };

  const cHist = await critiqueCompiledDecision(compiledBase, {
    unresolvedLocalPathsCount: 1,
    unresolvedAskLocalPathsCount: 0
  }, { useModelCritic: false });
  assert.equal(cHist.failedGates.includes("mediaAccessible"), false);

  const cPreview = await critiqueCompiledDecision(compiledBase, {
    unresolvedLocalPathsCount: 1,
    unresolvedAskLocalPathsCount: 1
  }, { useModelCritic: false });
  assert.equal(cPreview.failedGates.includes("mediaAccessible"), false);

  const cNoPreview = await critiqueCompiledDecision({ ...compiledBase, links: [] }, {
    unresolvedLocalPathsCount: 1,
    unresolvedAskLocalPathsCount: 1
  }, { useModelCritic: false });
  assert.equal(cNoPreview.failedGates.includes("mediaAccessible"), true);
});

test("decision-compiler publishes angle-bracketed .md docs, ignores superseded broken links, and fixes MERGED+isDraft contradiction", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-dc-docs-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const mdPath = path.join(tmpDir, "build-status.md");
  const htmlPath = path.join(tmpDir, "backend-preview.html");
  fs.writeFileSync(mdPath, "# All 35 drafts\n\nEverything verified.\n", "utf8");
  fs.writeFileSync(htmlPath, "<!doctype html><html><body><h1>Backend preview</h1></body></html>", "utf8");

  const refs = extractLocalMediaRefs(`[All 35 drafts](<${mdPath}>) and ${htmlPath}`);
  assert.equal(refs.length, 2);
  assert.equal(refs[0].mediaType, "document");
  assert.equal(refs[1].mediaType, "html");

  const normalizedPr = normalizeCompiledPr({
    ref: "buildbetter-app/buildbetter#13008",
    state: "MERGED",
    isDraft: true,
    title: "QA channel updates"
  });
  assert.equal(normalizedPr.state, "MERGED");
  assert.equal(normalizedPr.isDraft, false);

  const published = [];
  const ev = await harvestDecisionEvidence({
    id: "fq_doc_test",
    kind: "agent-card",
    threadKey: "paseo:srv_test.1",
    title: "Review backend preview",
    body: "Backend fix and configuration preview: [backend fix and configuration preview]( )"
  }, {
    thread: {
      key: "paseo:srv_test.1",
      title: "Slack review"
    },
    loadThreadMessages: async () => [
      { role: "assistant", at: "2026-12-28T10:00:00Z", text: "Old broken turn: [stale doc]( )" },
      { role: "assistant", at: "2026-12-28T11:00:00Z", text: `Backend fix and configuration preview:\n${htmlPath}\n[All 35 drafts](<${mdPath}>)` }
    ],
    mediaPublisher: {
      publishLocalFile(filePath, opts) {
        published.push({ filePath, opts });
        const id = `med_${String(published.length).padStart(16, "0")}`;
        return {
          mediaId: id,
          id,
          url: `/api/media/${id}`,
          tailscaleUrl: `https://buildbot3.tailfc2f1c.ts.net:43210/api/media/${id}`,
          previewUrl: `https://buildbot3.tailfc2f1c.ts.net:43210/api/media/${id}?mt=tok`,
          mediaType: opts.mediaType,
          mimeType: opts.mimeType,
          label: opts.label,
          byteSize: 42
        };
      }
    }
  });

  assert.equal(published.length, 2);
  assert.equal(ev.media.length, 2);
  assert.equal(ev.brokenLinks.length, 0, "resolved and superseded broken links must be dropped");
});
