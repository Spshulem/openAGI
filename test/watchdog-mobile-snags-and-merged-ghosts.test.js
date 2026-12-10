import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { classifyThread } from "../src/fleet/classify.js";
import { decideThread } from "../src/fleet/policy.js";
import { loadPlaybooks, BUNDLED_PLAYBOOKS_DIR } from "../src/fleet/playbooks.js";
import { DEFAULT_SNAG_MAX_AGE_MS, diagnoseAgentBlocker } from "../src/fleet/watchdog.js";
import {
  buildSupervisorDeck,
  extractExplicitQuestionPrRef,
  isQuestionLiveForDeck
} from "../src/fleet/cards.js";
import {
  isExternallyMergedCompleteWithoutDeployAsk,
  isNonDeployPrTitle
} from "../src/fleet/goal-contract.js";
import { FleetSupervisor, settledAsk } from "../src/fleet/supervisor.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function makeTempDir(t, prefix = "openagi-watchdog-fix-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeIdleThread({ now, ageMs = 30 * MIN, text, title = "Mobile release task", key = "paseo:srv_1.mobile_1" }) {
  const at = new Date(now - ageMs).toISOString();
  return {
    key,
    kind: "paseo",
    id: key.split(".").pop(),
    title,
    repo: "buildbetter-app/bb-recorder",
    branch: "release/mobile-qa",
    prLookedUp: true,
    prRefs: [],
    agentStatus: "idle",
    lastUserAt: new Date(now - ageMs - 15 * MIN).toISOString(),
    lastUserText: "Build and smoke-test the mobile release",
    lastAgentAt: at,
    lastActivityAt: at,
    lastAgentText: text,
    lastAgentTail: text,
    lastAgentFull: text,
    meta: { serverId: "srv_1" }
  };
}

test("physical device / ADB / wireless debugging wall classifies as owner-wall (needs-human) and honors resolved-after suppression", () => {
  const now = Date.parse("2026-12-10T01:00:00.000Z");
  const cfg = resolveFleetConfig({});
  const playbooks = loadPlaybooks({ bundledDir: BUNDLED_PLAYBOOKS_DIR });

  const adbBlockedTexts = [
    "All unit tests passed. Couldn't discover the phone over adb; enable wireless debugging and reconnect the phone.",
    "Galaxy Fold is offline over adb and not discovered; phone is the only thing blocking on-device QA.",
    "Running adb install failed with: error: no devices/emulators found.",
    "adb device unauthorized while trying to launch the smoke suite on Android.",
    "Blocked because adb cannot reach wireless debugging on the test handset."
  ];

  for (const text of adbBlockedTexts) {
    const thread = makeIdleThread({ now, text, title: "Android Galaxy Fold QA" });
    const diag = diagnoseAgentBlocker(thread, { now, limits: cfg.limits });
    assert.equal(diag?.kind, "owner-wall", `expected owner-wall for: ${text}`);
    assert.equal(diag?.subkind, "physical-device", `expected physical-device subkind for: ${text}`);
    assert.equal(diag?.resolution, "ask-owner");
    assert.equal(diag?.topic, "device");
    assert.equal(diag?.snagLabel, "physical device connection wall");
    assert.deepEqual(diag?.options, ["Reconnected — retry", "Skip device QA", "Later"]);
    assert.equal(diag?.ownerBlocker, true);

    const classified = classifyThread(thread, { now, config: cfg });
    assert.equal(classified.state, "needs-human");
    assert.equal(classified.ask?.topic, "device");
    assert.equal(classified.ask?.blockerKind, "physical-device");
    assert.equal(classified.ask?.ownerBlocker, true);

    const decision = decideThread(classified, thread, { playbooks, config: cfg, mode: "auto", now });
    assert.equal(decision.action, "ask-user");
    assert.deepEqual(decision.question.options, ["Reconnected — retry", "Skip device QA", "Later"]);
    assert.match(decision.question.title, /physical device connection/i);
  }

  // Conditional future mention of reconnecting must NOT falsely resolve the blocker
  const conditionalThread = makeIdleThread({
    now,
    text: "Couldn't discover the phone over adb. Once reconnected, I will run the smoke test."
  });
  assert.equal(diagnoseAgentBlocker(conditionalThread, { now, limits: cfg.limits })?.subkind, "physical-device");

  // Resolved-after statements must suppress the physical-device blocker cleanly (no agent-snag fallback either)
  const resolvedTexts = [
    "Couldn't discover the phone over adb on the first pass. Reconnected and smoke test passed.",
    "Failed to connect to the phone over adb initially. Device discovered and adb connected cleanly.",
    "Galaxy Fold was offline over adb; phone is back online and on-device smoke test passed."
  ];
  for (const text of resolvedTexts) {
    const thread = makeIdleThread({ now, text });
    assert.equal(diagnoseAgentBlocker(thread, { now, limits: cfg.limits }), null, `expected null after resolution for: ${text}`);
  }
});

test("canceled Xcode archive, No space left on device, and runner snags classify as agent-snag (stopped)", () => {
  const now = Date.parse("2026-12-10T01:00:00.000Z");
  const cfg = resolveFleetConfig({});
  const playbooks = loadPlaybooks({ bundledDir: BUNDLED_PLAYBOOKS_DIR });

  const snagTexts = [
    "The BB Recorder iOS build was canceled during Xcode selection before it could create an archive.",
    "Archive export hit an error: No space left on device on the build host.",
    "Archive failed during signing; need to rerun the archive on a healthy host.",
    "xcodebuild archive exited with status 65 and failed.",
    "macOS build runner unavailable during the archive job."
  ];

  for (const text of snagTexts) {
    const thread = makeIdleThread({ now, text, title: "BB Recorder iOS Release" });
    const diag = diagnoseAgentBlocker(thread, { now, limits: cfg.limits });
    assert.equal(diag?.kind, "agent-snag", `expected agent-snag for: ${text}`);
    assert.equal(diag?.resolution, "auto-nudge");
    assert.equal(diag?.playbook, "unblock-snag");

    const classified = classifyThread(thread, { now, config: cfg });
    assert.equal(classified.state, "stopped", `expected stopped state for: ${text}`);
    assert.equal(classified.snag?.kind, "agent-snag");

    const decision = decideThread(classified, thread, { playbooks, config: cfg, mode: "auto", now });
    assert.equal(decision.action, "nudge");
    assert.equal(decision.playbook, "unblock-snag");
  }
});

test("3-day-old non-PR snags remain diagnosed (7-day default window) while explicit snagMaxAgeMs override is respected", () => {
  const now = Date.parse("2026-12-10T01:00:00.000Z");
  const cfg = resolveFleetConfig({});
  assert.equal(DEFAULT_SNAG_MAX_AGE_MS, 7 * DAY);
  assert.equal(cfg.limits.snagMaxAgeMs, 7 * DAY);

  // 3-day-old canceled iOS archive (e.g. Dec 6 -> Dec 9/10) must NOT silently expire into idle-no-pr
  const threeDayArchive = makeIdleThread({
    now,
    ageMs: 3 * DAY,
    title: "BB Recorder iOS build",
    text: "The build was canceled during Xcode selection before it could create an archive."
  });
  const classifiedArchive = classifyThread(threeDayArchive, { now, config: cfg });
  assert.equal(classifiedArchive.state, "stopped");
  assert.equal(classifiedArchive.snag?.kind, "agent-snag");

  // 4-day-old Galaxy Fold ADB wall must still surface as needs-human
  const fourDayAdb = makeIdleThread({
    now,
    ageMs: 4 * DAY,
    title: "Android Galaxy Fold QA",
    text: "Couldn't discover the phone over adb; reconnect the phone to finish QA."
  });
  const classifiedAdb = classifyThread(fourDayAdb, { now, config: cfg });
  assert.equal(classifiedAdb.state, "needs-human");
  assert.equal(classifiedAdb.ask?.blockerKind, "physical-device");

  // 8-day-old snag (> 7d) expires cleanly
  const eightDayArchive = makeIdleThread({
    now,
    ageMs: 8 * DAY,
    text: "The build was canceled during Xcode selection before it could create an archive."
  });
  assert.equal(diagnoseAgentBlocker(eightDayArchive, { now, limits: cfg.limits }), null);
  assert.equal(classifyThread(eightDayArchive, { now, config: cfg }).state, "idle-no-pr");

  // Explicit 24h override still expires a 25h snag
  const twentyFiveHourSnag = makeIdleThread({
    now,
    ageMs: 25 * HOUR,
    text: "No space left on device while building the iOS archive."
  });
  assert.equal(diagnoseAgentBlocker(twentyFiveHourSnag, { now, limits: { snagMaxAgeMs: 24 * HOUR } }), null);
});

test("already-merged implement_and_verify, CI/chore deploy_approval, and externally-merged deploy_approval goal-gate cards auto-resolve", (t) => {
  assert.equal(isNonDeployPrTitle("chore(ci): retire Testing CI workflows and gates"), true);
  assert.equal(isNonDeployPrTitle("ci: tighten cache key"), true);
  assert.equal(isNonDeployPrTitle("docs: update deployment runbook"), true);
  assert.equal(isNonDeployPrTitle("test: add watchdog coverage"), true);
  assert.equal(isNonDeployPrTitle("fix(chat): canvas"), false);
  assert.equal(isNonDeployPrTitle("chore: production deploy config"), false);

  assert.equal(
    isExternallyMergedCompleteWithoutDeployAsk("#445 is complete and was merged externally; I did not merge it."),
    true
  );
  assert.equal(
    isExternallyMergedCompleteWithoutDeployAsk("#445 was merged externally. Should I deploy and run Mac QA?"),
    false
  );

  const dir = makeTempDir(t, "openagi-merged-goal-gates-");
  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } }, enableWatcher: false });
  t.after(() => sup.stop?.());

  // Seed merged PRs
  sup.lastPrReads.set("buildbetter-app/buildbetter#10376", {
    ref: "buildbetter-app/buildbetter#10376",
    number: 10376,
    state: "MERGED",
    title: "chore(ci): retire Testing CI workflows and gates",
    mergedAt: "2026-12-09T12:00:00.000Z"
  });
  sup.lastPrReads.set("Spshulem/openAGI#445", {
    ref: "Spshulem/openAGI#445",
    number: 445,
    state: "MERGED",
    title: "fix(fleet): recover watchdog snags",
    mergedAt: "2026-12-09T15:00:00.000Z"
  });
  sup.lastPrReads.set("buildbetter-app/buildbetter#10422", {
    ref: "buildbetter-app/buildbetter#10422",
    number: 10422,
    state: "MERGED",
    title: "fix(chat): canvas",
    mergedAt: "2026-12-09T16:00:00.000Z"
  });

  // 1. implement_and_verify goal-gate on MERGED PR #10376
  const qImpl = sup.store.upsertQuestion({
    dedupeKey: "goal-gate:paseo:s1.ci:implement_and_verify:deadbeef",
    kind: "agent-ask",
    threadKey: "paseo:s1.ci",
    prRef: "buildbetter-app/buildbetter#10376",
    title: "buildbetter #10376: approve deployment?",
    body: "Blocked on: approval needed.",
    options: ["Unblocked — resume", "open thread"],
    meta: { goalContractId: "paseo:s1.ci", ownerGate: "implement_and_verify" }
  });

  // 2. deploy_approval goal-gate on MERGED chore(ci) PR #10376
  const qCiDeploy = sup.store.upsertQuestion({
    dedupeKey: "goal-gate:paseo:s1.ci2:deploy_approval:cafe1234",
    kind: "agent-ask",
    threadKey: "paseo:s1.ci2",
    prRef: "buildbetter-app/buildbetter#10376",
    title: "buildbetter #10376: deploy to production?",
    body: "PR merged. Ready to deploy?",
    options: ["Deploy to production & QA", "Hold deploy"],
    meta: { goalContractId: "paseo:s1.ci2", ownerGate: "deploy_approval" }
  });

  // 3. deploy_approval goal-gate on MERGED openAGI #445 where agent reported external merge completion
  sup.lastThreads.set("paseo:s1.oa445", {
    key: "paseo:s1.oa445",
    repo: "Spshulem/openAGI",
    title: "openAGI #445",
    lastAgentText: "#445 is complete and was merged externally; I did not merge it.",
    lastAgentFull: "#445 is complete and was merged externally; I did not merge it."
  });
  const qExtMerged = sup.store.upsertQuestion({
    dedupeKey: "goal-gate:paseo:s1.oa445:deploy_approval:abcd5678",
    kind: "agent-ask",
    threadKey: "paseo:s1.oa445",
    prRef: "Spshulem/openAGI#445",
    title: "openagi #445: deploy and run Mac QA?",
    body: "PR merged. Ready to deploy and run Mac QA?",
    options: ["Deploy & QA", "Hold deploy"],
    meta: { goalContractId: "paseo:s1.oa445", ownerGate: "deploy_approval" }
  });

  // 4. Legitimate deploy_approval goal-gate on a MERGED feature PR asking to deploy MUST stay open!
  sup.lastThreads.set("paseo:s1.realdeploy", {
    key: "paseo:s1.realdeploy",
    repo: "buildbetter-app/buildbetter",
    title: "Canvas fix",
    lastAgentText: "PR #10422 is merged. Ready to deploy to production?",
    lastAgentFull: "PR #10422 is merged. Ready to deploy to production?"
  });
  const qRealDeploy = sup.store.upsertQuestion({
    dedupeKey: "goal-gate:paseo:s1.realdeploy:deploy_approval:9999aaaa",
    kind: "agent-ask",
    threadKey: "paseo:s1.realdeploy",
    prRef: "buildbetter-app/buildbetter#10422",
    title: "buildbetter #10422: deploy to production?",
    body: "PR merged. Ready to deploy to production?",
    options: ["Deploy to production & QA", "Hold deploy"],
    meta: { goalContractId: "paseo:s1.realdeploy", ownerGate: "deploy_approval" }
  });

  // Deck filter (isQuestionLiveForDeck) suppresses the 3 ghosts and keeps the real deploy ask
  assert.equal(
    isQuestionLiveForDeck(qImpl, { pr: { state: "MERGED", title: "chore(ci): retire Testing CI workflows and gates" } }, {}),
    false
  );
  assert.equal(
    isQuestionLiveForDeck(qCiDeploy, { pr: { state: "MERGED", title: "chore(ci): retire Testing CI workflows and gates" } }, {}),
    false
  );
  assert.equal(
    isQuestionLiveForDeck(
      qExtMerged,
      {
        pr: { state: "MERGED", title: "fix(fleet): recover watchdog snags" },
        lastAgentText: "#445 is complete and was merged externally; I did not merge it."
      },
      {}
    ),
    false
  );
  assert.equal(
    isQuestionLiveForDeck(
      qRealDeploy,
      {
        pr: { state: "MERGED", title: "fix(chat): canvas" },
        lastAgentText: "PR #10422 is merged. Ready to deploy to production?"
      },
      {}
    ),
    true
  );

  // settledAsk also settles the 3 ghosts even when askedAt > mergedAt
  const mergedPr10376 = sup.lastPrReads.get("buildbetter-app/buildbetter#10376");
  const mergedPr445 = sup.lastPrReads.get("Spshulem/openAGI#445");
  assert.ok(settledAsk({ ...qImpl, createdAt: "2026-12-09T18:00:00.000Z" }, { pr: mergedPr10376 }));
  assert.ok(settledAsk({ ...qCiDeploy, createdAt: "2026-12-09T18:00:00.000Z" }, { pr: mergedPr10376 }));
  assert.ok(settledAsk(
    { ...qExtMerged, createdAt: "2026-12-09T18:00:00.000Z" },
    { pr: mergedPr445, thread: sup.lastThreads.get("paseo:s1.oa445") }
  ));

  // isStaleGoalGateQuestion flags all 3 ghosts and keeps qRealDeploy fresh
  assert.equal(sup.isStaleGoalGateQuestion(qImpl, "paseo:s1.ci"), true);
  assert.equal(sup.isStaleGoalGateQuestion(qCiDeploy, "paseo:s1.ci2"), true);
  assert.equal(sup.isStaleGoalGateQuestion(qExtMerged, "paseo:s1.oa445"), true);
  assert.equal(sup.isStaleGoalGateQuestion(qRealDeploy, "paseo:s1.realdeploy"), false);

  // settleMergedMergeCards resolves all 3 ghosts while leaving qRealDeploy open
  sup.settleMergedMergeCards();
  const remaining = sup.store.openQuestions().map((q) => q.id);
  assert.deepEqual(remaining, [qRealDeploy.id]);
});

test("AI-SEO #18 resolves prRef case-insensitively and buildSupervisorDeck suppresses redundant stuck card on same PR", (t) => {
  // Case-insensitive leaf resolution, including when knownRepos contains case-variant duplicates
  assert.equal(
    extractExplicitQuestionPrRef(
      { title: "AI-SEO #18: merge feedback-board SEO draft?", body: "" },
      null,
      { knownRepos: ["spshulem/ai-seo", "Spshulem/ai-seo", "Spshulem/openAGI"] }
    ),
    "spshulem/ai-seo#18"
  );

  // FleetSupervisor.inferQuestionPrRef resolves AI-SEO #18 when knownRepos comes from open questions
  const dir = makeTempDir(t, "openagi-aiseo-18-");
  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } }, enableWatcher: false });
  t.after(() => sup.stop?.());
  sup.store.upsertQuestion({
    dedupeKey: "stuck:paseo:s1.seo_stuck:18",
    kind: "stuck",
    threadKey: "paseo:s1.seo_stuck",
    prRef: "spshulem/ai-seo#18",
    title: "#18 stuck. no CI on head. Help?",
    body: "3 nudges, no progress.",
    options: ["keep going", "stop"]
  });
  const askQ = {
    id: "fq_f0775ff0433247bc",
    status: "open",
    kind: "agent-ask",
    threadKey: "paseo:s1.seo_ask",
    prRef: null,
    title: "AI-SEO #18: merge feedback-board SEO draft?",
    body: "Ready for your decision on merging the feedback-board SEO draft.",
    options: ["Merge draft", "Hold"],
    createdAt: "2026-12-09T18:00:00.000Z"
  };
  assert.equal(sup.inferQuestionPrRef(askQ, null), "spshulem/ai-seo#18");

  // buildSupervisorDeck infers prRef on fq_f0775ff0433247bc AND suppresses redundant stuck card fq_cc4b11e105634f03
  const stuckQ = {
    id: "fq_cc4b11e105634f03",
    status: "open",
    kind: "stuck",
    threadKey: "paseo:s1.seo_stuck",
    prRef: "spshulem/ai-seo#18",
    title: "#18 stuck. no CI on head. Help?",
    body: "3 nudges, no progress. Left: no CI on head.",
    options: ["keep going", "stop"],
    meta: { ownerBlocker: "true" },
    createdAt: "2026-12-09T19:00:00.000Z" // newer than askQ, still must be suppressed by richer askQ!
  };
  const prsByKey = new Map([
    ["spshulem/ai-seo#18", { ref: "spshulem/ai-seo#18", state: "OPEN", isDraft: true, ci: { state: "FAILURE" }, mergeState: "CLEAN" }]
  ]);
  const deck = buildSupervisorDeck(
    {
      snapshot: {
        threads: [
          { key: "paseo:s1.seo_ask", title: "Feedback-board SEO", state: "needs-human" },
          { key: "paseo:s1.seo_stuck", repo: "spshulem/ai-seo", title: "Feedback-board SEO PR #18", state: "stopped" }
        ]
      },
      questions: [stuckQ, askQ],
      actions: []
    },
    { prsByKey }
  );

  const aiSeoCards = deck.cards.filter((c) => c.needsYou !== false && String(c.prRef ?? "").toLowerCase() === "spshulem/ai-seo#18");
  assert.equal(aiSeoCards.length, 1, "AI-SEO #18 must appear only once in #needs-you");
  assert.equal(aiSeoCards[0].questionId, "fq_f0775ff0433247bc", "richer agent-ask card must win over redundant stuck card");
  assert.equal(aiSeoCards[0].prRef, "spshulem/ai-seo#18");
  assert.ok(aiSeoCards[0].threadKeys.includes("paseo:s1.seo_ask"));
  assert.ok(aiSeoCards[0].threadKeys.includes("paseo:s1.seo_stuck"), "stuck card's threadKey should be merged onto the richer card");
  assert.ok(aiSeoCards[0].collapsedQuestionIds.includes("fq_cc4b11e105634f03"));
});
