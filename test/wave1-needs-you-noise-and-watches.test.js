import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  SANDBOX_BWRAP_GROUP_KEY,
  buildSupervisorDeck,
  isSandboxBwrapFailure,
  needsOwnerDecision,
  resolveCanonicalCardProject
} from "../src/fleet/cards.js";
import {
  HandoffWatchStore,
  STALL_NUDGE_AFTER_MS,
  STALL_REPORT_MS,
  buildStrategicIterationPrompt,
  evaluateHandoffWatch
} from "../src/fleet/handoff-watch.js";
import { FleetSupervisor, groupQuestions, isTransientModelErrorStuckQuestion } from "../src/fleet/supervisor.js";
import { resolveSmartModelForTask } from "../src/fleet/coordinator.js";
import { FleetStore } from "../src/fleet/store.js";

function makeTempDir(t, prefix = "openagi-wave1a-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a recovery keeps its own PR, never the PR in a sibling or past rule", () => {
  const key = "coding:recovery";
  const ask = body => groupQuestions([{
    threadKey: key, playbook: "unblock-snag",
    question: { kind: "stuck", title: "Tool failed", body, meta: { siblingThreadKey: "coding:other" } }
  }], new Map([[key, { repo: "org/target" }]]))[0];
  assert.equal(ask("No response. Owning sibling: Restore main (org/other#123)").prRef, null);
  assert.equal(ask("Blocked on PR #7.\nConsulted sibling: Fix org/other#86").prRef, "org/target#7");
  assert.equal(ask("Offline. Past rule: approve org/other#80").prRef, null);
});

test("a thread PR cannot settle a later provider authentication failure", t => {
  const sup = new FleetSupervisor({ dataDir: makeTempDir(t) });
  const ref = "org/project#98";
  const question = {
    kind: "stuck", threadKey: "coding:offline", playbook: "unblock-snag",
    dedupeKey: "provider-offline", title: "Tool failed", body: "No response after two attempts",
    options: ["keep going", "stop"], meta: { blockerKind: "env-or-tool-snag" },
    contextSnapshot: { agentSummary: "API Error: 503 auth_unavailable: no auth available (providers=claude)" }
  };
  const byKey = new Map([[question.threadKey, { repo: "org/project", prRefs: [ref] }]]);
  const [fresh] = groupQuestions([{ question, threadKey: question.threadKey, playbook: question.playbook }], byKey);
  assert.equal(fresh.prRef, null);
  const saved = sup.store.upsertQuestion({ ...question, prRef: ref });
  sup.reapGhostQuestions({ prs: new Map([[ref, { ref, state: "MERGED" }]]), byKey });
  assert.ok(sup.store.openQuestions().some(q => q.id === saved.id));
});

test("a merged PR cited only in an enrichment cannot reap a stored snag", t => {
  const sup = new FleetSupervisor({ dataDir: makeTempDir(t) });
  const ref = "org/project#325";
  const seed = (id, body) => sup.store.upsertQuestion({
    dedupeKey: id, kind: "stuck", threadKey: "coding:" + id, playbook: "unblock-snag",
    prRef: ref, title: "Blocked on a tool", options: ["keep going", "stop"],
    body, meta: { siblingThreadKey: "coding:other", siblingPrRef: "org/project#354" }
  });
  const other = seed("other-note", "No progress. Owning sibling: Recover PR #325 (#354)");
  const own = seed("original", "Fix org/project#325. Owning sibling: Recover PR #325 (#354)");
  sup.reapGhostQuestions({ prs: new Map([[ref, { ref, state: "MERGED" }]]) });
  const open = sup.store.openQuestions().map(q => q.id);
  assert.ok(open.includes(other.id));
  assert.ok(!open.includes(own.id));
  const deck = buildSupervisorDeck({ questions: [other], snapshot: { threads: [] } }, {
    prsByKey: new Map([[ref, { ref, state: "CLOSED" }]])
  });
  const card = deck.cards.find(c => c.questionId === other.id);
  assert.ok(card);
  assert.equal(card.prRef, null);
});

const ORG_PROJECTS = [
  { name: "openAGI", repo: "spshulem/openAGI", pinned: true, matchers: ["openagi", "spshulem/openAGI"] },
  { name: "BuildBetter", repo: "BuildBetter-App/BuildBetter", pinned: true, matchers: ["buildbetter", "BuildBetter-App/BuildBetter"] },
  { name: "BB Recorder", repo: "BuildBetter-App/bb-recorder", pinned: true, matchers: ["bb-recorder", "recorder"], aliases: ["bb-recorder"] },
  { name: "Paid Ads", pinned: true, matchers: ["ads", "paid ads", "meta ads", "google ads", "attribution"], aliases: ["ads"] },
  { name: "Personal Apps", pinned: true, matchers: ["titan-defense", "personal apps"], aliases: ["titan-defense"] },
  { name: "Strictly", pinned: true, matchers: ["strictly", "strictly-regent"], aliases: ["strictly-regent"] }
];

test("resolveCanonicalCardProject maps aliases, matchers, repos, and prevents Paid Ads from landing in openAGI", () => {
  assert.equal(
    resolveCanonicalCardProject(
      { project: "bb-recorder", title: "Archive iOS build" },
      { organizationProjects: ORG_PROJECTS }
    ),
    "BB Recorder"
  );
  assert.equal(
    resolveCanonicalCardProject(
      { project: "ads", title: "Check campaign ROAS" },
      { organizationProjects: ORG_PROJECTS }
    ),
    "Paid Ads"
  );
  assert.equal(
    resolveCanonicalCardProject(
      { title: "Update tower balancing", workspace: "titan-defense" },
      { organizationProjects: ORG_PROJECTS, thread: { workspace: "titan-defense", title: "Titan Defense polish" } }
    ),
    "Personal Apps"
  );
  assert.equal(
    resolveCanonicalCardProject(
      { title: "Fix onboarding flow", prRef: "BuildBetter-App/BuildBetter#10901" },
      {
        organizationProjects: ORG_PROJECTS,
        thread: { repo: "BuildBetter-App/BuildBetter", workspace: "strictly-regent", title: "Strictly Regent auth" }
      }
    ),
    "Strictly"
  );
  // Paid Ads attribution card running in an openAGI thread/repo must resolve to Paid Ads, not openAGI
  assert.equal(
    resolveCanonicalCardProject(
      {
        title: "Paid Ads attribution pipeline: confirm conversion window",
        body: "Should we switch Google Ads / Meta Ads attribution to 7-day click?"
      },
      {
        organizationProjects: ORG_PROJECTS,
        thread: { repo: "spshulem/openAGI", workspace: "openAGI", title: "Paid Ads attribution audit" }
      }
    ),
    "Paid Ads"
  );
  // Plain openAGI card still resolves cleanly to openAGI
  assert.equal(
    resolveCanonicalCardProject(
      { title: "Fix fleet supervisor scan timing", body: "Adjust tick interval" },
      {
        organizationProjects: ORG_PROJECTS,
        thread: { repo: "spshulem/openAGI", workspace: "openAGI", title: "Fleet supervisor" }
      }
    ),
    "openAGI"
  );
});

test("buildSupervisorDeck preserves actionable open questions (BuildBetter #10325 & kind=suggestion), collapses bwrap failures into ONE infra card, and filters askType=fyi from needsYou", () => {
  const now = Date.parse("2026-12-11T06:00:00Z");
  const questions = [
    // 1. Open question for BuildBetter #10325 on a thread whose row.pr is an older MERGED PR #9999
    {
      id: "fq_bb_10325",
      status: "open",
      kind: "agent-ask",
      threadKey: "paseo:local.bb-1",
      prRef: "BuildBetter-App/BuildBetter#10325",
      title: "BuildBetter #10325: confirm schema migration rollout",
      body: "Ready to apply migration for #10325?",
      options: ["Approve", "Hold"],
      createdAt: "2026-12-11T05:00:00Z"
    },
    // 2. Open kind=suggestion without meta.plan.nextAction
    {
      id: "fq_sug_1",
      status: "open",
      kind: "suggestion",
      threadKey: "paseo:local.strictly-1",
      title: "Enable automatic cache warming for strictly-regent",
      body: "Saves ~40s per deploy.",
      options: ["Approve", "Dismiss"],
      createdAt: "2026-12-11T05:10:00Z"
    },
    // 3. Explicit askType=fyi pure red-CI / agent-work card -> must NOT be in needsYou
    {
      id: "fq_fyi_ci",
      status: "open",
      kind: "agent-ask",
      askType: "fyi",
      threadKey: "paseo:local.fyi-1",
      title: "CI red on feature branch (agent investigating)",
      body: "Unit test flake on runner; agent is retrying.",
      options: ["Got it"],
      createdAt: "2026-12-11T05:15:00Z"
    },
    // 4. Eight separate bwrap / namespace infra failure cards across threads/projects
    ...Array.from({ length: 8 }, (_, idx) => ({
      id: `fq_bwrap_${idx + 1}`,
      status: "open",
      kind: "session-error",
      threadKey: `paseo:local.bwrap-${idx + 1}`,
      title: `Worker ${idx + 1} failed to launch sandbox`,
      body: "bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.",
      options: ["Retry", "Dismiss"],
      createdAt: `2026-12-11T05:2${idx}:00Z`
    }))
  ];

  const threads = [
    {
      key: "paseo:local.bb-1",
      title: "BuildBetter migration worker",
      repo: "BuildBetter-App/BuildBetter",
      pr: { ref: "BuildBetter-App/BuildBetter#9999", state: "MERGED", mergedAt: "2026-12-10T01:00:00Z" }
    },
    {
      key: "paseo:local.strictly-1",
      title: "Strictly Regent deploy",
      workspace: "strictly-regent"
    },
    {
      key: "paseo:local.fyi-1",
      title: "OpenAGI CI runner",
      repo: "spshulem/openAGI"
    },
    ...Array.from({ length: 8 }, (_, idx) => ({
      key: `paseo:local.bwrap-${idx + 1}`,
      title: `Sandbox worker ${idx + 1}`,
      repo: idx % 2 === 0 ? "BuildBetter-App/bb-recorder" : "spshulem/openAGI",
      workspace: idx % 2 === 0 ? "bb-recorder" : "openAGI"
    }))
  ];

  const prsByKey = new Map([
    ["BuildBetter-App/BuildBetter#10325", { ref: "BuildBetter-App/BuildBetter#10325", state: "OPEN", title: "Migration #10325", ci: { state: "SUCCESS" } }]
  ]);

  const deck = buildSupervisorDeck(
    {
      snapshot: { threads },
      questions,
      organization: { projects: ORG_PROJECTS }
    },
    {
      now,
      prsByKey,
      threadsByKey: new Map(threads.map((t) => [t.key, t]))
    }
  );

  // BuildBetter #10325 must NOT be silently dropped despite row.pr being an older merged PR
  const card10325 = deck.cards.find((c) => c.questionId === "fq_bb_10325");
  assert.ok(card10325, "open BuildBetter #10325 question must be present in deck");
  assert.equal(card10325.needsYou, true);
  assert.equal(card10325.project, "BuildBetter");

  // kind=suggestion without meta.plan.nextAction must be included and actionable
  assert.equal(needsOwnerDecision(questions[1]), true);
  const sugCard = deck.cards.find((c) => c.questionId === "fq_sug_1");
  assert.ok(sugCard, "open suggestion question must be present in deck");
  assert.equal(sugCard.needsYou, true);
  assert.equal(sugCard.project, "Strictly");

  // askType=fyi must be excluded from actionable needsYou
  const fyiCard = deck.cards.find((c) => c.questionId === "fq_fyi_ci");
  assert.ok(fyiCard);
  assert.equal(fyiCard.askType, "fyi");
  assert.equal(fyiCard.needsYou, false);

  // All 8 bwrap cards must collapse into ONE grouped infra card
  const bwrapCards = deck.cards.filter((c) => c.groupKey === SANDBOX_BWRAP_GROUP_KEY || isSandboxBwrapFailure(null, c));
  assert.equal(bwrapCards.length, 1, "8 bwrap failures must collapse into 1 grouped infra card");
  const grouped = bwrapCards[0];
  assert.equal(grouped.dedupeKey, "infra:sandbox-bwrap");
  assert.equal(grouped.kind, "infra");
  assert.equal(grouped.affectedThreadCount, 8);
  assert.equal(grouped.collapsedQuestionIds.length, 8);
  assert.equal(grouped.threadKeys.length, 8);
  assert.ok(grouped.affectedProjects.includes("BB Recorder"));
  assert.ok(grouped.affectedProjects.includes("openAGI"));
  assert.match(grouped.headline, /8 threads/);
  assert.match(grouped.summary, /BB Recorder/);

  // activeSummary.needsYou counts: #10325 + suggestion + 1 grouped bwrap card = 3 (NOT 11 and NOT fyi)
  assert.equal(deck.activeSummary.needsYou, 3);
});

test("FleetSupervisor auto-reaps settled-PR ghosts, >48h prompt/triage/agent-card ghosts, transient 400 model-error stuck cards, and populates canonical project 1:1 on state.questions and state.cards", (t) => {
  const dataDir = makeTempDir(t);
  let nowMs = Date.parse("2026-12-11T06:00:00Z");
  const sup = new FleetSupervisor({
    dataDir,
    deps: { now: () => nowMs }
  });

  for (const proj of ORG_PROJECTS) {
    sup.upsertProject(proj);
  }

  // Ghost 1: Open ready/agent-ask/stuck questions whose PRs subsequently merge/close
  const ghostReady = sup.store.upsertQuestion({
    dedupeKey: "ready:buildbetter-app/buildbetter#10325:abc",
    kind: "ready",
    prRef: "buildbetter-app/buildbetter#10325",
    threadKey: "paseo:local.t1",
    title: "BuildBetter #10325 ready to merge",
    body: "CI green on #10325",
    options: ["Merge PR", "Later"]
  });
  const ghostAsk = sup.store.upsertQuestion({
    dedupeKey: "ask:bb-10325",
    kind: "agent-ask",
    prRef: "BuildBetter-App/BuildBetter#10325",
    mergeAsk: true,
    threadKey: "paseo:local.t2",
    title: "Should I merge #10325?",
    body: "PR #10325 is ready to merge.",
    options: ["Approve", "Later"]
  });
  const ghostClosedStuck = sup.store.upsertQuestion({
    dedupeKey: "stuck:bb-9001",
    kind: "stuck",
    prRef: "BuildBetter-App/BuildBetter#9001",
    threadKey: "paseo:local.t3",
    title: "Stuck on #9001",
    body: "Waiting on checks for #9001",
    options: ["Keep going", "Stop"]
  });

  // Record PR #10325 as MERGED in terminalPrs and PR #9001 as CLOSED in lastPrs after questions were opened
  sup.store.recordTerminalPr("BuildBetter-App/BuildBetter#10325", {
    state: "MERGED",
    mergedAt: "2026-12-10T20:00:00Z",
    title: "Merged PR #10325"
  });
  sup.lastPrs.set("BuildBetter-App/BuildBetter#9001", {
    ref: "BuildBetter-App/BuildBetter#9001",
    state: "CLOSED",
    closedAt: "2026-12-10T21:00:00Z"
  });

  // Ghost 2: 3-day-old Dec 8 CodexMcpElicitation prompt & PR #325 triage ghost (>48h idle)
  const oldIso = "2026-12-08T04:00:00Z";
  const oldPrompt = sup.store.upsertQuestion({
    dedupeKey: "prompt:elicitation-old",
    kind: "prompt",
    threadKey: "paseo:local.old-prompt",
    title: "Allow CodexMcpElicitation?",
    body: "Approve MCP elicitation step?",
    options: ["Allow", "Deny"],
    agentAskedAt: oldIso
  });

  const oldTriage = sup.store.upsertQuestion({
    dedupeKey: "triage:pr-325",
    kind: "triage",
    threadKey: "paseo:local.old-triage",
    title: "Triage PR #325",
    body: "Needs triage decision on PR #325",
    options: ["Approve", "Skip"],
    agentAskedAt: oldIso
  });

  const oldCard = sup.store.upsertQuestion({
    dedupeKey: "card:old-1",
    kind: "agent-card",
    threadKey: "paseo:local.old-card",
    title: "Old choice card",
    body: "Pick an option",
    options: ["Option 1", "Option 2"],
    agentAskedAt: oldIso
  });

  sup.lastThreads.set("paseo:local.old-prompt", {
    key: "paseo:local.old-prompt",
    title: "Old elicitation thread",
    agentStatus: "idle",
    lastAgentAt: "2026-12-08T04:05:00Z",
    lastActivityAt: "2026-12-08T04:05:00Z"
  });
  sup.lastThreads.set("paseo:local.old-triage", {
    key: "paseo:local.old-triage",
    title: "PR #325 thread",
    agentStatus: "idle",
    lastAgentAt: "2026-12-09T10:00:00Z" // moved on without pending prompt
  });

  // Ghost 3: Stuck "Keep going / Stop" card caused by 400 unknown provider for model
  const modelErrStuck = sup.store.upsertQuestion({
    dedupeKey: "stuck:model-400",
    kind: "stuck",
    threadKey: "paseo:local.model-400",
    title: "Session stuck after retries",
    body: "API Error: 400 unknown provider for model claude-opus-5-5",
    options: ["keep going", "stop"]
  });
  assert.equal(isTransientModelErrorStuckQuestion(modelErrStuck), true);

  // Live valid question with project: null on an openAGI thread about Paid Ads attribution
  sup.lastThreads.set("paseo:local.ads-live", {
    key: "paseo:local.ads-live",
    title: "Paid Ads attribution tuning",
    repo: "spshulem/openAGI",
    workspace: "openAGI",
    agentStatus: "idle",
    lastAgentAt: "2026-12-11T05:30:00Z"
  });
  const liveAdsQ = sup.store.upsertQuestion({
    dedupeKey: "ask:paid-ads-live",
    kind: "agent-ask",
    threadKey: "paseo:local.ads-live",
    project: null,
    title: "Paid Ads attribution: approve new campaign budget split?",
    body: "Confirm switching Meta Ads vs Google Ads budget split.",
    options: ["Approve", "Hold"],
    agentAskedAt: "2026-12-11T05:30:00Z"
  });

  // Fresh (<48h) prompt stays open
  sup.lastThreads.set("paseo:local.fresh-prompt", {
    key: "paseo:local.fresh-prompt",
    title: "BB Recorder release",
    repo: "BuildBetter-App/bb-recorder",
    agentStatus: "waiting",
    lastAgentAt: "2026-12-11T05:45:00Z"
  });
  const freshPrompt = sup.store.upsertQuestion({
    dedupeKey: "prompt:fresh-1",
    kind: "prompt",
    threadKey: "paseo:local.fresh-prompt",
    project: null,
    title: "Allow xcodebuild archive?",
    body: "Run archive script in bb-recorder.",
    options: ["Allow", "Deny"],
    agentAskedAt: "2026-12-11T05:45:00Z"
  });

  // Scan-time ghost reaping closes all 7 ghosts cleanly
  const reaped = sup.reapGhostQuestions({ prs: sup.lastPrs, byKey: sup.lastThreads, now: nowMs });
  assert.equal(reaped.length, 7, `expected 7 ghosts reaped, got ${reaped.length}`);

  const state = sup.getState();

  // All 7 ghosts must be automatically closed/reaped
  const openIds = new Set(sup.store.openQuestions().map((q) => q.id));
  for (const ghostId of [ghostReady.id, ghostAsk.id, ghostClosedStuck.id, oldPrompt.id, oldTriage.id, oldCard.id, modelErrStuck.id]) {
    assert.equal(openIds.has(ghostId), false, `ghost ${ghostId} should no longer be open`);
    assert.equal(state.questions.some((q) => q.id === ghostId), false, `ghost ${ghostId} must not be in state.questions`);
    assert.equal(state.cards.some((c) => c.questionId === ghostId), false, `ghost ${ghostId} must not be in state.cards`);
  }

  // Live questions remain open and have canonical project populated 1:1 with state.cards
  const stateAdsQ = state.questions.find((q) => q.id === liveAdsQ.id);
  const stateAdsCard = state.cards.find((c) => c.questionId === liveAdsQ.id);
  assert.ok(stateAdsQ && stateAdsCard);
  assert.equal(stateAdsQ.project, "Paid Ads");
  assert.equal(stateAdsCard.project, "Paid Ads");

  const stateFreshQ = state.questions.find((q) => q.id === freshPrompt.id);
  const stateFreshCard = state.cards.find((c) => c.questionId === freshPrompt.id);
  assert.ok(stateFreshQ && stateFreshCard);
  assert.equal(stateFreshQ.project, "BB Recorder");
  assert.equal(stateFreshCard.project, "BB Recorder");

  // 100% of state.questions have non-null project agreeing 1:1 with state.cards
  for (const q of state.questions) {
    assert.ok(q.project && q.project !== null, `question ${q.id} must have non-null project`);
    const card = state.cards.find((c) => c.questionId === q.id);
    if (card) assert.equal(q.project, card.project, `question ${q.id} project must match card project 1:1`);
  }
});

test("handoff-watch uses configurable ownerName defaulting to 'the owner' and reliably fires stall_nudge + report_stalled even on null lastAgentAt, transferred threads, or blocked delivery", async (t) => {
  // 1. Configurable ownerName defaulting to "the owner"
  const defaultPrompt = buildStrategicIterationPrompt({
    projectName: "SEO Growth",
    charter: { approvalGates: ["Publishing to prod"] },
    kind: "continuous_iteration"
  });
  assert.equal(/Spencer/i.test(defaultPrompt), false, "default prompt must not hardcode Spencer");
  assert.match(defaultPrompt, /never cross without the owner\)/);
  assert.match(defaultPrompt, /without the owner's explicit sign-off/);
  assert.match(defaultPrompt, /exact decision for the owner\./);

  const defaultBlockerPrompt = buildStrategicIterationPrompt({
    projectName: "BB Recorder",
    charter: { approvalGates: ["App Store submission"] },
    kind: "exhaust_workarounds"
  });
  assert.equal(/Spencer/i.test(defaultBlockerPrompt), false, "blocker prompt must not hardcode Spencer");
  assert.match(defaultBlockerPrompt, /Only escalate to the owner if you hit a hard owner gate/);

  const customOwnerPrompt = buildStrategicIterationPrompt({
    projectName: "SEO Growth",
    charter: { approvalGates: ["Publishing to prod"] },
    kind: "continuous_iteration",
    ownerName: "Alex"
  });
  assert.match(customOwnerPrompt, /without Alex\)/);
  assert.match(customOwnerPrompt, /without Alex's explicit sign-off/);
  assert.match(customOwnerPrompt, /exact decision for Alex\./);

  // 2. evaluateHandoffWatch transitions idle/null-lastAgentAt and wedged-running watches cleanly
  const dir = makeTempDir(t, "openagi-hw-stall-");
  let nowMs = Date.parse("2026-12-10T10:00:00Z");
  const hwStore = new HandoffWatchStore({ dir, now: () => nowMs });
  const wNull = hwStore.register({
    threadKey: "paseo:local.null-agent-at",
    projectName: "Paid Ads",
    ownerGoal: "Audit ROAS by campaign",
    baselineLastAgentAt: null,
    now: nowMs
  });

  // Idle thread with lastAgentAt: null -> stall_nudge at 25m
  const d1 = evaluateHandoffWatch({
    watch: hwStore.get(wNull.id),
    thread: { key: "coding:transferred-1", agentStatus: "idle", lastAgentAt: null, lastAgentText: "" },
    now: nowMs + STALL_NUDGE_AFTER_MS
  });
  assert.equal(d1.action, "stall_nudge");

  // Running thread with zero activity for >= STALL_REPORT_MS (wedged turn) -> stall_nudge
  const dWedged = evaluateHandoffWatch({
    watch: hwStore.get(wNull.id),
    thread: { key: "paseo:local.null-agent-at", agentStatus: "running", lastAgentAt: null, lastActivityAt: "2026-12-10T09:50:00Z" },
    now: nowMs + STALL_REPORT_MS + 5 * 60_000
  });
  assert.equal(dWedged.action, "stall_nudge");

  // 3. FleetSupervisor.reconcileHandoffWatches:
  //    (a) Stale knownThreads entry with agentStatus:"running" must NOT shadow live transferred coding thread
  //    (b) Even when stall_nudge delivery returns status:"blocked", stallNudges & lastNudgeAt still advance so it escalates to report_stalled!
  const supDir = makeTempDir(t, "openagi-sup-stall-");
  let supNow = Date.parse("2026-12-10T10:00:00Z");
  const sup = new FleetSupervisor({
    dataDir: supDir,
    deps: { now: () => supNow }
  });

  const sentTargets = [];
  const postedReports = [];
  sup._deliverOwnerMessage = async (k, text) => {
    sentTargets.push({ key: k, text });
    if (k === "paseo:local.dead-thread") {
      return { delivery: { status: "blocked", route: null, detail: "session unreachable" } };
    }
    return { delivery: { status: "sent", route: "test-stub" } };
  };
  sup.postSupervisorChatUpdate = async (content, opts) => {
    postedReports.push({ content, opts });
    return { posted: true };
  };

  // Watch A: transferred thread shadowed by stale knownThreads ("running")
  const watchTransferred = sup.handoffWatches.register({
    threadKey: "paseo:local.orig-1",
    projectName: "Strictly",
    ownerGoal: "Ship Strictly login fix",
    baselineLastAgentAt: null,
    now: supNow
  });
  sup.knownThreads.set("paseo:local.orig-1", {
    key: "paseo:local.orig-1",
    agentStatus: "running",
    lastActivityAt: new Date(supNow + 10 * 60_000).toISOString()
  });
  const liveTransferred = {
    key: "coding:chat_transferred_1",
    agentStatus: "idle",
    lastAgentAt: null,
    meta: { aliases: ["paseo:local.orig-1"] }
  };

  // Watch B: dead/unreachable thread whose stall_nudge returns status: "blocked"
  const watchBlocked = sup.handoffWatches.register({
    threadKey: "paseo:local.dead-thread",
    projectName: "BB Recorder",
    ownerGoal: "Check TestFlight status",
    baselineLastAgentAt: null,
    now: supNow
  });

  // Advance 30 minutes -> both watches must fire stall_nudge and increment stallNudges to 1
  supNow += 30 * 60_000;
  const outNudge = await sup.reconcileHandoffWatches(new Map([
    [liveTransferred.key, liveTransferred],
    ["paseo:local.dead-thread", { key: "paseo:local.dead-thread", agentStatus: "idle", lastAgentAt: null }]
  ]));
  assert.equal(outNudge.length, 2);
  assert.equal(sentTargets.some((s) => s.key === "coding:chat_transferred_1"), true, "stall_nudge must route to live transferred thread key");
  assert.equal(sup.handoffWatches.get(watchTransferred.id).stallNudges, 1);
  assert.ok(sup.handoffWatches.get(watchTransferred.id).lastNudgeAt);
  assert.equal(sup.handoffWatches.get(watchBlocked.id).stallNudges, 1, "blocked stall_nudge must still advance stallNudges so it escalates");
  assert.ok(sup.handoffWatches.get(watchBlocked.id).lastNudgeAt);
  assert.equal(sup.handoffWatches.get(watchBlocked.id).lastNudgeStatus, "blocked");

  // Advance another 25 minutes (55m total) -> both escalate to report_stalled and close out of active watches
  supNow += 25 * 60_000;
  const outStalled = await sup.reconcileHandoffWatches(new Map([
    [liveTransferred.key, liveTransferred],
    ["paseo:local.dead-thread", { key: "paseo:local.dead-thread", agentStatus: "idle", lastAgentAt: null }]
  ]));
  assert.equal(outStalled.length, 2);
  assert.ok(outStalled.every((o) => o.action === "report_stalled"));
  assert.equal(postedReports.length, 2);
  assert.equal(sup.handoffWatches.listActive().length, 0);
});

test("coordinator resolveSmartModelForTask records lightweight wom-rank telemetry to store/actions.jsonl and never fails when store is omitted", (t) => {
  const dir = makeTempDir(t, "openagi-wom-tel-");
  const store = new FleetStore({ dir });

  const snapshot = {
    version: 1,
    fetchedAt: Date.parse("2026-12-11T05:00:00Z"),
    models: {
      "anthropic/claude-opus-5-5": {
        benchmarks: [{ benchmark: "terminal-bench", score: 62, harness: "claude-code", resultDate: "2026-11-10" }],
        reviewsByTask: {
          all: { reviews: 10, reporters: 5, invitedGroups: 3, overall: 3.9, behaviors: {}, traitRates: {} }
        }
      },
      "anthropic/claude-fable-5-2": {
        benchmarks: [{ benchmark: "terminal-bench", score: 76, harness: "claude-code", resultDate: "2026-11-12" }],
        reviewsByTask: {
          all: { reviews: 12, reporters: 6, invitedGroups: 3, overall: 4.8, behaviors: {}, traitRates: {} }
        }
      }
    }
  };

  let callbackEvent = null;
  const chosenWithStore = resolveSmartModelForTask({
    provider: "claude",
    prompt: "Debug root cause of race condition in auth middleware",
    title: "Auth race condition investigation",
    preferences: { wordOfModelEnabled: true, smartModelRouting: false, defaultModels: { claude: "claude-opus-5-5" } },
    availableModels: ["claude-opus-5-5", "claude-fable-5-2"],
    wordOfModelSnapshot: snapshot,
    store,
    threadKey: "coding:chat_wom_1",
    onWordOfModelRank: (ev) => { callbackEvent = ev; }
  });

  assert.equal(chosenWithStore, "claude-fable-5-2");
  assert.ok(callbackEvent);
  assert.equal(callbackEvent.baseline, "claude-opus-5-5");
  assert.equal(callbackEvent.chosen, "claude-fable-5-2");
  assert.equal(callbackEvent.reordered, true);
  assert.equal(callbackEvent.usedEvidence, true);

  const actions = store.actions(20);
  const womAction = actions.find((a) => a.playbook === "wom-rank");
  assert.ok(womAction, "store.actions() should include wom-rank telemetry entry");
  assert.equal(womAction.status, "ok");
  assert.equal(womAction.threadKey, "coding:chat_wom_1");
  assert.match(womAction.reason, /claude-opus-5-5 -> claude-fable-5-2/);

  // Verify actions.jsonl persisted on disk
  const jsonlPath = path.join(dir, "actions.jsonl");
  assert.equal(fs.existsSync(jsonlPath), true);
  assert.match(fs.readFileSync(jsonlPath, "utf8"), /"playbook":"wom-rank"/);

  // Must not throw or fail when store is omitted
  const chosenNoStore = resolveSmartModelForTask({
    provider: "claude",
    prompt: "Debug root cause of race condition in auth middleware",
    title: "Auth race condition investigation",
    preferences: { wordOfModelEnabled: true, smartModelRouting: false, defaultModels: { claude: "claude-opus-5-5" } },
    availableModels: ["claude-opus-5-5", "claude-fable-5-2"],
    wordOfModelSnapshot: snapshot
  });
  assert.equal(chosenNoStore, "claude-fable-5-2");
});
