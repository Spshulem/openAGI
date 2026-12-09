import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildAntigravitySpawnArgs } from "../src/coding/direct-runner/antigravity-direct.js";
import { CronScheduler } from "../src/cron-scheduler.js";
import { AbiRuntime } from "../src/abi-runtime.js";
import { evaluateGoalCompletion, isAlreadyDeployedAndVerified } from "../src/fleet/goal-contract.js";
import {
  buildSupervisorCard,
  buildSupervisorDeck,
  extractExplicitQuestionPrRef,
  isQuestionLiveForDeck
} from "../src/fleet/cards.js";
import { buildCanonicalPortfolio } from "../src/fleet/portfolio.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("AntigravityDirectDriver spills oversized (>256KB) prompts to stdin instead of --print argv", () => {
  const hugePrompt = "A".repeat(260 * 1024);
  const args = buildAntigravitySpawnArgs({
    sessionId: "conv-huge",
    model: "gemini-3-pro",
    text: hugePrompt
  });
  assert.ok(args.includes("--input-format"), "oversized prompt must switch to --input-format stream-json");
  assert.ok(args.includes("stream-json"));
  assert.ok(!args.includes("--print"), "oversized prompt must not be placed inline after --print");
  assert.ok(args.every((a) => Buffer.byteLength(String(a), "utf8") < 4096), "all argv entries must stay small");
});

test("CronScheduler onFailure and AbiRuntime.runScheduledPrompt surface failures clearly without spamming retries", async () => {
  const cron = new CronScheduler();
  const job = cron.addJob({
    id: "morning-brief",
    name: "Morning Brief",
    task: "prompt",
    intervalMs: 60_000,
    nextRunAt: new Date(Date.now() - 1000).toISOString(),
    input: { prompt: "Summarize fleet status", sessionId: "devices:supervisor:main", project: "openAGI" }
  });

  const failedCallbacks = [];
  await cron.runDue(
    async () => { throw new Error("spawn E2BIG"); },
    new Date(),
    { onFailure: (j, err, run) => failedCallbacks.push({ id: j.id, msg: err.message, status: run.status }) }
  );
  assert.equal(failedCallbacks.length, 1);
  assert.equal(failedCallbacks[0].id, "morning-brief");
  assert.equal(failedCallbacks[0].msg, "spawn E2BIG");
  assert.equal(failedCallbacks[0].status, "failed");

  const outreachEvents = [];
  const emittedEvents = [];
  const supervisorUpdates = [];
  const fakeRuntime = Object.create(AbiRuntime.prototype);
  fakeRuntime.cron = cron;
  fakeRuntime.agentHost = {
    handleMessage: async () => { throw new Error("Claude account request failed: spawn E2BIG"); }
  };
  fakeRuntime.outreach = { append: (item) => outreachEvents.push(item) };
  fakeRuntime.events = { emit: (type, payload) => emittedEvents.push({ type, payload }) };
  fakeRuntime.fleet = {
    postSupervisorChatUpdate: async (text, opts) => {
      supervisorUpdates.push({ text, opts });
      return { ok: true };
    }
  };

  await assert.rejects(() => fakeRuntime.runScheduledPrompt(job), /spawn E2BIG/);
  assert.equal(emittedEvents.length, 1);
  assert.equal(emittedEvents[0].type, "cron-job-failed");
  assert.match(emittedEvents[0].payload.error, /spawn E2BIG/);
  assert.equal(outreachEvents.length, 1);
  assert.equal(outreachEvents[0].title, "Morning Brief");
  assert.match(outreachEvents[0].summary, /Scheduled run failed:.*spawn E2BIG/);
  assert.equal(supervisorUpdates.length, 1);
  assert.match(supervisorUpdates[0].text, /Scheduled run failed.*Morning Brief/);
  assert.match(supervisorUpdates[0].text, /spawn E2BIG/);

  // Immediate retry with the same error must not spam outreach or supervisor chat.
  await assert.rejects(() => fakeRuntime.runScheduledPrompt(job), /spawn E2BIG/);
  assert.equal(outreachEvents.length, 1, "retry loop should not duplicate outreach failure notice");
  assert.equal(supervisorUpdates.length, 1, "retry loop should not spam supervisor conversation");
});

test("isAlreadyDeployedAndVerified blocks bogus post-merge deploy_approval goal gates and auto-resolves open ones", () => {
  const mergedLiveReply = "Merged and live. PR #376 squash-merged as 9f8a1b2. Production Vercel check passed on the exact merge commit. /product/research and /pricing return 200.";
  assert.equal(isAlreadyDeployedAndVerified(mergedLiveReply), true);
  assert.equal(isAlreadyDeployedAndVerified("Deployed to production and verified."), true);
  assert.equal(isAlreadyDeployedAndVerified("Live on production; Vercel check passed."), true);
  assert.equal(isAlreadyDeployedAndVerified("Post-merge verification completed cleanly."), true);

  assert.equal(isAlreadyDeployedAndVerified("PR #376 merged. Ready to deploy to production?"), false);
  assert.equal(isAlreadyDeployedAndVerified("Not yet deployed to production."), false);
  assert.equal(isAlreadyDeployedAndVerified("Production Vercel check failed on main."), false);
  assert.equal(isAlreadyDeployedAndVerified("Deployed to production, then rolled back."), false);
  assert.equal(isAlreadyDeployedAndVerified("Post-merge verification is still pending."), false);

  const contract = {
    threadKey: "paseo:s1.seo",
    title: "bb-website #376",
    goal: "Merge PR #376, deploy to production, and run QA",
    rawGoal: "Merge PR #376, deploy to production, and run QA",
    autoContinue: true,
    workflowKind: "ship_and_qa",
    requiresShipping: true,
    requiresDeploy: true,
    requiresProdDeploy: true,
    requiresProdQa: true,
    deployAuthorized: false,
    prodDeployAuthorized: false,
    prRef: "buildbetter-app/bb-website#376",
    milestones: [],
    currentStage: "owner_merge"
  };
  const thread = {
    key: "paseo:s1.seo",
    title: "AI SEO audit",
    lastAgentText: mergedLiveReply,
    lastAgentFull: mergedLiveReply,
    lastAgentAt: "2026-12-09T10:00:00.000Z"
  };
  const verdict = evaluateGoalCompletion(contract, thread, {
    pr: { ref: "buildbetter-app/bb-website#376", state: "MERGED", mergedAt: "2026-12-09T09:58:00.000Z" },
    now: Date.parse("2026-12-09T10:02:00.000Z")
  });
  assert.notEqual(verdict.ownerGate, "deploy_approval");
  assert.equal(verdict.verdict, "verified_done");

  // Defense-in-depth in cards.js deck filter
  const deployGateQ = {
    id: "fq_469c149b0b1a42bb",
    status: "open",
    kind: "agent-ask",
    dedupeKey: "goal-gate:paseo:s1.seo:deploy_approval:abc123",
    threadKey: "paseo:s1.seo",
    title: "bb-website #376: deploy and run QA?",
    body: "Blocked on: PR merged. Ready to deploy to production and run QA?",
    meta: { goalContractId: "paseo:s1.seo", ownerGate: "deploy_approval", requiresProdDeploy: "true" }
  };
  assert.equal(
    isQuestionLiveForDeck(deployGateQ, { key: "paseo:s1.seo", state: "done", lastAgentText: mergedLiveReply }, {}),
    false
  );

  // Supervisor.isStaleGoalGateQuestion + settleMergedMergeCards auto-resolve it
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-deploy-gate-"));
  try {
    const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } } });
    const store = sup.store;
    sup.lastThreads.set("paseo:s1.seo", thread);
    const saved = store.upsertQuestion({
      dedupeKey: deployGateQ.dedupeKey,
      kind: "agent-ask",
      threadKey: "paseo:s1.seo",
      title: deployGateQ.title,
      body: deployGateQ.body,
      options: ["Deploy to production & QA", "Hold deploy"],
      meta: deployGateQ.meta
    });
    assert.equal(sup.isStaleGoalGateQuestion(saved, "paseo:s1.seo"), true);
    sup.settleMergedMergeCards();
    assert.equal(store.openQuestions().length, 0, "open deploy_approval gate must auto-resolve when merge is live");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR repo attribution resolves explicit <repoLeaf> #N and never misattributes across workspace repos", () => {
  const knownRepos = ["buildbetter-app/bb-website", "spshulem/ai-seo", "Spshulem/openAGI"];
  assert.equal(
    extractExplicitQuestionPrRef(
      { title: "bb-website #376: deploy and run QA?", body: "PR #376 merged" },
      "spshulem/ai-seo",
      { knownRepos }
    ),
    "buildbetter-app/bb-website#376"
  );
  // Unknown repo leaf must NOT fall back to the unrelated workspace repo
  assert.equal(
    extractExplicitQuestionPrRef(
      { title: "bb-website #376: deploy and run QA?", body: "PR #376 merged" },
      "spshulem/ai-seo",
      { knownRepos: ["spshulem/ai-seo"] }
    ),
    null
  );
  // Unrelated repo #18 must never be misfiled onto openAGI
  assert.equal(
    extractExplicitQuestionPrRef(
      { title: "landing-site #18: fix hero copy", body: "" },
      "Spshulem/openAGI",
      { knownRepos: ["Spshulem/openAGI"] }
    ),
    null
  );

  // buildSupervisorCard fixes a misattributed question.prRef when knownRepos maps bb-website
  const card = buildSupervisorCard(
    {
      id: "fq_attr",
      status: "open",
      kind: "agent-ask",
      threadKey: "paseo:s1.seo",
      prRef: "spshulem/ai-seo#376",
      title: "bb-website #376: review sitemap changes?",
      body: "Please confirm whether to keep /product/research indexed.",
      options: ["Keep indexed", "Noindex"]
    },
    {
      rowsByKey: new Map([["paseo:s1.seo", { key: "paseo:s1.seo", repo: "spshulem/ai-seo", title: "AI SEO audit" }]]),
      knownRepos
    }
  );
  assert.equal(card.prRef, "buildbetter-app/bb-website#376");

  // Supervisor.inferQuestionPrRef resolves bb-website #376 even when thread has workspace repo spshulem/ai-seo
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-pr-attr-"));
  try {
    const store = new FleetStore({ dir });
    const sup = new FleetSupervisor({ dataDir: dir, store, config: { paseo: { enabled: false } } });
    sup.lastThreads.set("paseo:s1.bbw", { key: "paseo:s1.bbw", repo: "buildbetter-app/bb-website" });
    const inferred = sup.inferQuestionPrRef(
      { title: "bb-website #376: review changes", body: "", prRef: "spshulem/ai-seo#376" },
      { key: "paseo:s1.seo", repo: "spshulem/ai-seo", prRefs: ["spshulem/ai-seo#376"] }
    );
    assert.equal(inferred, "buildbetter-app/bb-website#376");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildSupervisorDeck collapses duplicate stuck/deliver cards, removes boilerplate recommendations, avoids verbatim decision, and sanitizes agent-<hex> IDs", () => {
  const rows = [
    { key: "paseo:s1.t1", repo: "spshulem/ai-seo", title: "Sitemap crawl audit", state: "stopped", reason: "stuck: tool or environment snag" },
    { key: "paseo:s1.t2", repo: "spshulem/ai-seo", title: "Pricing page schema", state: "stopped", reason: "stuck: tool or environment snag" },
    { key: "paseo:s1.t3", repo: "spshulem/ai-seo", title: "Blog canonical links", state: "stopped", reason: "stuck: tool or environment snag" },
    { key: "paseo:s1.opaque", repo: "Spshulem/openAGI", title: "Release pipeline triage", workspace: "agent-a177c75e51a2a7f75", state: "needs-human", reason: "missing Vercel token" }
  ];
  const questions = [
    {
      id: "fq_s1", status: "open", kind: "stuck", threadKey: "paseo:s1.t1",
      title: "AI-SEO stuck on tool or environment snag. Unblock?",
      body: "3 nudges, no progress. Left: tool or environment snag.",
      options: ["keep going", "stop"], meta: { ownerBlocker: "true", blockerKind: "env-or-tool-snag" },
      createdAt: "2026-12-09T10:03:00.000Z"
    },
    {
      id: "fq_s2", status: "open", kind: "stuck", threadKey: "paseo:s1.t2",
      title: "AI-SEO stuck on tool or environment snag. Unblock?",
      body: "3 nudges, no progress. Left: tool or environment snag.",
      options: ["keep going", "stop"], meta: { ownerBlocker: "true", blockerKind: "env-or-tool-snag" },
      createdAt: "2026-12-09T10:02:00.000Z"
    },
    {
      id: "fq_s3", status: "open", kind: "stuck", threadKey: "paseo:s1.t3",
      title: "AI-SEO stuck on tool or environment snag. Unblock?",
      body: "3 nudges, no progress. Left: tool or environment snag.",
      options: ["keep going", "stop"], meta: { ownerBlocker: "true", blockerKind: "env-or-tool-snag" },
      createdAt: "2026-12-09T10:01:00.000Z"
    },
    {
      id: "fq_opaque", status: "open", kind: "agent-ask", threadKey: "paseo:s1.opaque",
      title: "agent-a177c75e51a2a7f75: Proceed with deploy token rotation?",
      body: "agent-a177c75e51a2a7f75: Proceed with deploy token rotation?",
      askContext: "The staging Vercel token expired with HTTP 401; should I rotate the token or wait?",
      options: ["Rotate token", "Wait"], createdAt: "2026-12-09T10:04:00.000Z"
    }
  ];

  const deck = buildSupervisorDeck({ snapshot: { threads: rows }, questions, actions: [] });
  const stuckCards = deck.cards.filter((c) => c.questionId?.startsWith("fq_s"));
  assert.equal(stuckCards.length, 1, "3 identical AI-SEO stuck cards must collapse into 1");
  assert.equal(stuckCards[0].affectedThreadCount, 3);
  assert.equal(stuckCards[0].threadKeys.length, 3);
  assert.match(stuckCards[0].headline, /\(3 threads\)/);
  assert.match(stuckCards[0].summary, /Affects 3 threads:.*Sitemap crawl audit.*Pricing page schema/);
  assert.doesNotMatch(stuckCards[0].recommendation ?? "", /caveats above look right|otherwise pick another option/i);

  const opaqueCard = deck.cards.find((c) => c.questionId === "fq_opaque");
  assert.ok(opaqueCard);
  assert.doesNotMatch(opaqueCard.headline, /agent-a177c75e51a2a7f75/i, "raw opaque agent ID must be sanitized in card headline");
  assert.match(opaqueCard.headline, /Release pipeline triage/);
  assert.doesNotMatch(opaqueCard.recommendation ?? "", /caveats above look right|otherwise pick another option/i);
  assert.notEqual(
    opaqueCard.brief.decision.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(),
    opaqueCard.headline.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(),
    "brief.decision must not merely repeat headline verbatim when askContext/reason exists"
  );
});

test("buildCanonicalPortfolio includes 0-thread pinned/configured projects, enriches status/headline/openPrs, and sorts pinned first", () => {
  const portfolio = buildCanonicalPortfolio({
    now: Date.parse("2026-12-09T12:00:00.000Z"),
    organization: {
      projects: [
        { id: "vocaleo", name: "Vocaleo", pinned: true, priority: "asap", goal: "Ship voice beta", matchers: ["buildbetter-app/vocaleo"] },
        { id: "ai-seo", name: "AI-SEO", pinned: true, priority: "high", matchers: ["spshulem/ai-seo"] },
        { id: "docs", name: "Docs", pinned: false, priority: "normal", goal: "Refresh API docs" }
      ],
      projectAliases: {},
      threadAssignments: {}
    },
    snapshot: {
      at: "2026-12-09T11:55:00.000Z",
      threads: [
        {
          key: "paseo:s1.bb1",
          title: "Unpinned urgent PR",
          repo: "buildbetter-app/buildbetter",
          state: "needs-human",
          pr: { ref: "buildbetter-app/buildbetter#11200", number: 11200, state: "OPEN", ci: { state: "SUCCESS" }, url: "https://github.com/buildbetter-app/buildbetter/pull/11200" }
        },
        {
          key: "paseo:s1.bb2",
          title: "Duplicate PR ref thread",
          repo: "buildbetter-app/buildbetter",
          state: "running",
          pr: { ref: "buildbetter-app/buildbetter#11200", number: 11200, state: "OPEN", ci: { state: "SUCCESS" } }
        },
        {
          key: "paseo:s1.bb3",
          title: "Already merged PR thread",
          repo: "buildbetter-app/buildbetter",
          state: "done",
          pr: { ref: "buildbetter-app/buildbetter#11100", number: 11100, state: "MERGED", ci: { state: "SUCCESS" } }
        },
        {
          key: "paseo:s1.seo1",
          title: "SEO crawl worker",
          repo: "spshulem/ai-seo",
          state: "running",
          pr: { ref: "spshulem/ai-seo#42", number: 42, state: "OPEN", ci: { state: "PENDING" } }
        }
      ]
    },
    openQuestions: [
      { id: "fq_bb", status: "open", kind: "ready", threadKey: "paseo:s1.bb1", title: "buildbetter #11200 ready", prRef: "buildbetter-app/buildbetter#11200" }
    ]
  });

  // Pinned projects (AI-SEO, Vocaleo) MUST come before unpinned BuildBetter even though BuildBetter has needsYou=1
  assert.equal(portfolio.projects[0].id, "ai-seo");
  assert.equal(portfolio.projects[0].pinned, true);
  assert.equal(portfolio.projects[0].priority, "high");
  assert.equal(portfolio.projects[0].status, "working");
  assert.equal(portfolio.projects[0].repo, "spshulem/ai-seo");
  assert.equal(portfolio.projects[0].openPrs.length, 1);
  assert.equal(portfolio.projects[0].openPrs[0].number, 42);
  assert.equal(portfolio.projects[0].openPrs[0].ci, "PENDING");
  assert.match(portfolio.projects[0].headline, /1 running/);

  assert.equal(portfolio.projects[1].id, "vocaleo", "0-thread pinned project must still be included and sorted with pinned projects");
  assert.equal(portfolio.projects[1].pinned, true);
  assert.equal(portfolio.projects[1].priority, "asap");
  assert.equal(portfolio.projects[1].repo, "buildbetter-app/vocaleo");
  assert.equal(portfolio.projects[1].status, "quiet");
  assert.equal(portfolio.projects[1].headline, "Ship voice beta");
  assert.deepEqual(portfolio.projects[1].openPrs, []);

  const bb = portfolio.projects.find((p) => p.id === "buildbetter");
  assert.ok(bb);
  assert.equal(bb.pinned, false);
  assert.equal(bb.status, "needs-you");
  assert.equal(bb.openPrs.length, 1, "openPrs must deduplicate #11200 and omit MERGED #11100");
  assert.equal(bb.openPrs[0].ref, "buildbetter-app/buildbetter#11200");
  assert.equal(bb.openPrs[0].ci, "SUCCESS");

  const docs = portfolio.projects.find((p) => p.id === "docs");
  assert.ok(docs, "0-thread configured project must be included");
  assert.equal(docs.status, "quiet");
  assert.equal(docs.headline, "Refresh API docs");
});
