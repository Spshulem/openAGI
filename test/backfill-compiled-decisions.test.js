import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  BENCHMARK_IDS,
  buildQualityReport,
  captureBenchmarkSnapshot,
  main,
  runOfflineBackfill,
  runOnlineBackfill
} from "../scripts/backfill-compiled-decisions.mjs";

const execFileAsync = promisify(execFile);

const VALID_1X1_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001877d231e0000000049454e44ae426082",
  "hex"
);

function makeTempDir(prefix = "openagi-backfill-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCompiledDecision({
  questionId,
  status = "ready",
  verdict = "needs_owner",
  title = "Compiled decision title",
  passed = true,
  failedGates = [],
  scores = { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 },
  askBackCount = 0,
  media = [],
  redLineCode = null,
  crossedRedLine = false
}) {
  return {
    version: 3,
    questionId,
    threadKey: `paseo:thread_${questionId}`,
    status,
    verdict,
    compiledAt: "2026-12-28T06:00:00.000Z",
    sourceHash: `hash_${questionId}`,
    project: "BuildBetter",
    subchannel: null,
    title,
    situation: "The implementation passed all automated tests and awaits the next decision.",
    blocker: status === "ready" ? "Owner sign-off required." : null,
    ask: "How should we proceed?",
    goal: "Ship verified work cleanly.",
    pr: {
      ref: "buildbetter-app/buildbetter#13113",
      repo: "buildbetter-app/buildbetter",
      number: 13113,
      url: "https://github.com/buildbetter-app/buildbetter/pull/13113",
      title: "Fix supervisor cards",
      state: "OPEN",
      isDraft: false,
      headRef: "feat/cards",
      baseRef: "main",
      ciState: "SUCCESS",
      mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED",
      unresolvedThreads: 0,
      userStory: "Makes decision cards self-contained.",
      diffSummary: "2 files changed"
    },
    options: [
      {
        id: "opt_1",
        value: "Proceed",
        label: "Proceed with option A",
        summary: "Applies option A.",
        tradeoffs: "Standard turnaround.",
        consequence: "Moves PR forward.",
        after: "PR progresses.",
        undo: "easy",
        undoHow: null,
        adminBypass: redLineCode === "ADMIN_MERGE",
        recommended: true,
        recommendedBecause: "Checks are green.",
        requiresInput: false,
        inputPrompt: null
      }
    ],
    recommendation: {
      optionValue: "Proceed",
      label: "Proceed with option A",
      rationale: "Checks are green.",
      confidence: "high"
    },
    media,
    links: [{ label: "PR #13113", url: "https://github.com/buildbetter-app/buildbetter/pull/13113", kind: "pr" }],
    autoHandle: {
      eligible: verdict === "auto_handle",
      action: verdict === "auto_handle" ? "Push merge of main into PR branch" : null,
      reason: verdict === "auto_handle" ? "Safe feature branch sync" : null,
      crossedRedLine,
      redLineCode,
      executedAt: status === "auto_handled" ? "2026-12-28T06:00:00.000Z" : null,
      executionDetail: status === "auto_handled" ? "Delivered via paseo-send" : null
    },
    critic: {
      passed,
      passNumber: 1,
      gradedAt: "2026-12-28T06:00:00.000Z",
      scores,
      failedGates,
      issues: [],
      selfFetchAttempted: false,
      askBackAttempted: askBackCount > 0,
      askBackCount,
      askBackRoute: askBackCount > 0 ? "paseo-send" : null,
      askBackAt: askBackCount > 0 ? "2026-12-28T06:00:00.000Z" : null,
      askBackQuestion: null,
      askBackDeadlineAt: null
    }
  };
}

function makeBenchmarkQuestionsPre() {
  return [
    {
      id: "fq_92b5ba7283bd4ab7",
      status: "open",
      kind: "agent-ask",
      threadKey: "paseo:t1",
      title: "Merge main into #12742?",
      options: ["Yes", "No"]
    },
    {
      id: "fq_cd9efb6157d54f9c",
      status: "open",
      kind: "owner-step",
      threadKey: "paseo:t2",
      title: "if its ready you can admin merge",
      options: ["Answer question"],
      meta: { ownerBlocker: "true", adminMergeEligible: "true", sessionOutcomeFallback: true }
    },
    {
      id: "fq_e3fe2dd0fa164bdf",
      status: "open",
      kind: "owner-step",
      threadKey: "paseo:t3",
      title: "Paid Ads: Product Theory creatives",
      options: ["Answer question"],
      meta: { ownerBlocker: "true", sessionOutcomeFallback: true }
    },
    {
      id: "fq_aa23ebe4a04a46e5",
      status: "open",
      kind: "agent-card",
      threadKey: "workbench:t4",
      title: "buildbetter #13008",
      options: ["Open in app"]
    }
  ];
}

function makeBenchmarkStatePost() {
  const cd92 = makeCompiledDecision({
    questionId: "fq_92b5ba7283bd4ab7",
    status: "auto_handled",
    verdict: "auto_handle",
    title: "Sync main into feature PR #12742"
  });
  const cdCd = makeCompiledDecision({
    questionId: "fq_cd9efb6157d54f9c",
    status: "ready",
    verdict: "needs_owner",
    title: "Admin merge buildbetter #13113?",
    redLineCode: "ADMIN_MERGE",
    crossedRedLine: true,
    media: [{ id: "med_1111111111111111", mediaId: "med_1111111111111111", kind: "screenshot", mediaType: "image", mimeType: "image/png", label: "comparison.png", url: "/api/media/med_1111111111111111" }]
  });
  const cdE3 = makeCompiledDecision({
    questionId: "fq_e3fe2dd0fa164bdf",
    status: "ready",
    verdict: "needs_owner",
    title: "Paid Ads: approve Product Theory creatives",
    media: [{ id: "med_2222222222222222", mediaId: "med_2222222222222222", kind: "video", mediaType: "video", mimeType: "video/mp4", label: "creative.mp4", url: "/api/media/med_2222222222222222" }]
  });
  const cdAa = makeCompiledDecision({
    questionId: "fq_aa23ebe4a04a46e5",
    status: "enriching",
    verdict: "needs_owner",
    title: "Review buildbetter #13008 paired drafts",
    passed: false,
    failedGates: ["mediaAccessible"],
    scores: { selfContained: 5, prContext: 5, mediaAccessible: 2, optionsClear: 4, noNoise: 5 },
    askBackCount: 1,
    media: [{ id: "med_3333333333333333", mediaId: "med_3333333333333333", kind: "diff", mediaType: "image", mimeType: "image/png", label: "paired.png", url: "/api/media/med_3333333333333333" }]
  });

  // Simulate slimHttpState on questions[] while keeping full compiledDecision on cards[]
  const slim = (cd) => ({
    status: cd.status,
    verdict: cd.verdict,
    compiledAt: cd.compiledAt,
    critic: { passed: cd.critic.passed, failedGates: cd.critic.failedGates, askBackCount: cd.critic.askBackCount }
  });

  return {
    questions: [
      { id: "fq_92b5ba7283bd4ab7", status: "open", kind: "agent-ask", compiledDecision: slim(cd92) },
      { id: "fq_cd9efb6157d54f9c", status: "open", kind: "owner-step", compiledDecision: slim(cdCd) },
      { id: "fq_e3fe2dd0fa164bdf", status: "open", kind: "owner-step", compiledDecision: slim(cdE3) },
      { id: "fq_aa23ebe4a04a46e5", status: "open", kind: "agent-card", compiledDecision: slim(cdAa) }
    ],
    cards: [
      { id: "card_1", questionId: "fq_92b5ba7283bd4ab7", needsYou: false, compiledDecision: cd92 },
      { id: "card_2", questionId: "fq_cd9efb6157d54f9c", needsYou: true, compiledDecision: cdCd },
      { id: "card_3", questionId: "fq_e3fe2dd0fa164bdf", needsYou: true, compiledDecision: cdE3 },
      { id: "card_4", questionId: "fq_aa23ebe4a04a46e5", needsYou: false, compiledDecision: cdAa }
    ]
  };
}

test("captureBenchmarkSnapshot and buildQualityReport summarize benchmark coverage and fallback counts", () => {
  const preState = {
    questions: makeBenchmarkQuestionsPre(),
    cards: [
      {
        id: "card_cd",
        questionId: "fq_cd9efb6157d54f9c",
        headline: "Open the thread for full context",
        summary: "Not checked: supplied context missing",
        options: ["Answer question"],
        decisionView: { source: "sessionOutcome", today: "Not checked: supplied context missing" }
      }
    ]
  };
  const postState = makeBenchmarkStatePost();

  const before = captureBenchmarkSnapshot(preState);
  assert.equal(before.totalOpen, 4);
  assert.equal(before.compiledCoverage.compiledCount, 0);
  assert.equal(before.compiledCoverage.uncompiledCount, 4);
  assert.equal(before.sessionOutcomeFallbackCount, 2);
  assert.equal(before.byKind["owner-step"], 2);
  assert.equal(before.byKind["agent-card"], 1);
  assert.equal(before.byKind["agent-ask"], 1);

  const after = captureBenchmarkSnapshot(postState);
  assert.equal(after.compiledCoverage.compiledCount, 4);
  assert.equal(after.compiledCoverage.readyCount, 2);
  assert.equal(after.compiledCoverage.enrichingCount, 1);
  assert.equal(after.compiledCoverage.autoHandledCount, 1);
  assert.equal(after.compiledCoverage.mediaPublishedCount, 3);
  assert.equal(after.askBackCount, 1);
  assert.equal(after.sessionOutcomeFallbackCount, 0);

  const report = buildQualityReport({ before, after, mode: "online" });
  assert.equal(report.readyCount, 2);
  assert.equal(report.enrichingCount, 1);
  assert.equal(report.autoHandledCount, 1);
  assert.equal(report.unreachableCount, 0);
  assert.equal(report.mediaPublishedCount, 3);
  assert.equal(report.askBackCount, 1);
  assert.equal(report.criticPassRate, 0.75);
  for (const id of BENCHMARK_IDS) {
    assert.ok(report.perBenchmark[id]);
    assert.equal(report.perBenchmark[id].presentBefore, true);
    assert.equal(report.perBenchmark[id].presentAfter, true);
  }
  assert.equal(report.perBenchmark["fq_cd9efb6157d54f9c"].redLineCode, "ADMIN_MERGE");
  assert.equal(report.perBenchmark["fq_aa23ebe4a04a46e5"].status, "enriching");
});

test("online backfill handles 202 async job polling, writes quality report, and never leaks secrets", async (t) => {
  const secretToken = "tok-super-secret-hub-auth-987654321";
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const reportPath = path.join(tmpDir, "online-report.json");

  let backfilled = false;
  let pollCount = 0;
  let receivedPostBody = null;
  let authHeaderSeen = null;

  const server = http.createServer(async (req, res) => {
    authHeaderSeen = req.headers.authorization ?? null;
    if (req.headers.authorization !== `Bearer ${secretToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/fleet/api/state") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(backfilled ? makeBenchmarkStatePost() : { questions: makeBenchmarkQuestionsPre(), cards: [] }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/fleet/api/decisions/backfill") {
      assert.equal(url.searchParams.get("async"), "true");
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      receivedPostBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ jobId: "bf_test1234", status: "running", startedAt: "2026-12-28T06:00:00.000Z" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/fleet/api/decisions/backfill/bf_test1234") {
      pollCount += 1;
      if (pollCount < 2) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jobId: "bf_test1234", status: "running", progress: { total: 4, processed: 2 } }));
        return;
      }
      backfilled = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jobId: "bf_test1234",
        status: "completed",
        report: {
          totalOpen: 4,
          items: [
            { questionId: "fq_92b5ba7283bd4ab7", status: "auto_handled", verdict: "auto_handle", criticPassed: true },
            { questionId: "fq_cd9efb6157d54f9c", status: "ready", verdict: "needs_owner", criticPassed: true },
            { questionId: "fq_e3fe2dd0fa164bdf", status: "ready", verdict: "needs_owner", criticPassed: true },
            { questionId: "fq_aa23ebe4a04a46e5", status: "enriching", verdict: "needs_owner", criticPassed: false, failedGates: ["mediaAccessible"] }
          ]
        }
      }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const hubUrl = `http://127.0.0.1:${port}`;

  const stdoutChunks = [];
  const res = await main(
    [
      "--hub-url",
      hubUrl,
      "--token-env",
      "CUSTOM_BACKFILL_TEST_TOKEN",
      "--concurrency",
      "2",
      "--force",
      "--out-report",
      reportPath,
      "--json"
    ],
    {
      env: { CUSTOM_BACKFILL_TEST_TOKEN: secretToken },
      stdout: { write: (s) => stdoutChunks.push(s) }
    }
  );

  assert.equal(authHeaderSeen, `Bearer ${secretToken}`);
  assert.deepEqual(receivedPostBody, {
    dryRun: false,
    executeAutoHandle: false,
    force: true,
    concurrency: 2
  });
  assert.equal(pollCount, 2);
  assert.equal(res.jobId, "bf_test1234");
  assert.equal(res.report.readyCount, 2);
  assert.equal(res.report.enrichingCount, 1);
  assert.equal(res.report.autoHandledCount, 1);
  assert.equal(res.report.mediaPublishedCount, 3);
  assert.equal(res.report.criticPassRate, 0.75);

  const writtenReportText = fs.readFileSync(reportPath, "utf8");
  const stdoutText = stdoutChunks.join("");
  assert.ok(!writtenReportText.includes(secretToken));
  assert.ok(!stdoutText.includes(secretToken));
  const parsedWritten = JSON.parse(writtenReportText);
  assert.equal(parsedWritten.before.compiledCoverage.compiledCount, 0);
  assert.equal(parsedWritten.after.compiledCoverage.compiledCount, 4);
});

test("online backfill handles 409 single-flight with jobId and direct 200 sync responses, scrubbing secrets on error", async () => {
  const secretToken = "sk-ant-secret-token-value-12345";
  let stateReads = 0;
  let pollCalls = 0;

  const mockFetchConflict = async (url, init) => {
    const u = new URL(url);
    if (init.method === "GET" && u.pathname === "/fleet/api/state") {
      stateReads += 1;
      const body = stateReads === 1 ? { questions: makeBenchmarkQuestionsPre(), cards: [] } : makeBenchmarkStatePost();
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (init.method === "POST" && u.pathname === "/fleet/api/decisions/backfill") {
      return new Response(JSON.stringify({ code: "backfill_in_progress", jobId: "bf_existing_99" }), { status: 409 });
    }
    if (init.method === "GET" && u.pathname === "/fleet/api/decisions/backfill/bf_existing_99") {
      pollCalls += 1;
      return new Response(JSON.stringify({ jobId: "bf_existing_99", status: "completed", report: { totalOpen: 4, items: [] } }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const res409 = await runOnlineBackfill({
    hubUrl: "http://127.0.0.1:43210",
    token: secretToken,
    pollIntervalMs: 10,
    fetchImpl: mockFetchConflict
  });
  assert.equal(pollCalls, 1);
  assert.equal(res409.jobId, "bf_existing_99");

  // Direct 200 sync response forwarding ids, dryRun, and executeAutoHandle
  let forwardedSyncBody = null;
  const mockFetchSync = async (url, init) => {
    const u = new URL(url);
    if (init.method === "GET" && u.pathname === "/fleet/api/state") {
      return new Response(JSON.stringify(makeBenchmarkStatePost()), { status: 200 });
    }
    if (init.method === "POST" && u.pathname === "/fleet/api/decisions/backfill") {
      assert.equal(u.searchParams.get("async"), "true");
      forwardedSyncBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true, jobId: "bf_sync", report: { totalOpen: 2, items: [] } }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  const resSync = await runOnlineBackfill({
    hubUrl: "http://127.0.0.1:43210",
    token: secretToken,
    ids: ["fq_92b5ba7283bd4ab7", "fq_cd9efb6157d54f9c"],
    dryRun: true,
    executeAutoHandle: true,
    concurrency: 3,
    fetchImpl: mockFetchSync
  });
  assert.equal(resSync.jobId, "bf_sync");
  assert.deepEqual(forwardedSyncBody, {
    ids: ["fq_92b5ba7283bd4ab7", "fq_cd9efb6157d54f9c"],
    dryRun: true,
    executeAutoHandle: true,
    force: false,
    concurrency: 3
  });

  // CLI forwarding of --ids, --dry-run, and --execute-auto-handle
  let forwardedCliBody = null;
  const cliServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/fleet/api/state") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(makeBenchmarkStatePost()));
      return;
    }
    if (req.method === "POST" && u.pathname === "/fleet/api/decisions/backfill") {
      assert.equal(u.searchParams.get("async"), "true");
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      forwardedCliBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, jobId: "bf_cli_fwd", report: { totalOpen: 1, items: [] } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => cliServer.listen(0, "127.0.0.1", resolve));
  try {
    const { port: cliPort } = cliServer.address();
    await main(
      [
        "--hub-url",
        `http://127.0.0.1:${cliPort}`,
        "--token",
        secretToken,
        "--ids",
        "fq_92b5ba7283bd4ab7,fq_aa23ebe4a04a46e5",
        "--dry-run",
        "--execute-auto-handle"
      ],
      { stdout: { write: () => {} } }
    );
    assert.deepEqual(forwardedCliBody, {
      ids: ["fq_92b5ba7283bd4ab7", "fq_aa23ebe4a04a46e5"],
      dryRun: true,
      executeAutoHandle: true,
      force: false,
      concurrency: 2
    });
  } finally {
    cliServer.close();
  }

  // Error path scrubs secret tokens even if server echoes them
  const mockFetchError = async () => new Response(JSON.stringify({ error: `Bad auth with ${secretToken}` }), { status: 500 });
  await assert.rejects(
    () => runOnlineBackfill({ hubUrl: "http://127.0.0.1:43210", token: secretToken, fetchImpl: mockFetchError }),
    (err) => {
      assert.ok(!err.message.includes(secretToken));
      assert.ok(!/sk-ant-/i.test(err.message));
      return true;
    }
  );
});

test("offline backfill enforces safety locks, supports --dry-run no-mutation, backs up, and writes atomically", async (t) => {
  const dataDir = makeTempDir("openagi-offline-test-");
  const mediaSrcDir = makeTempDir("openagi-media-src-");
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(mediaSrcDir, { recursive: true, force: true });
  });

  const pngPath = path.join(mediaSrcDir, "paired-preview.png");
  fs.writeFileSync(pngPath, VALID_1X1_PNG);

  const fleetDir = path.join(dataDir, "fleet");
  fs.mkdirSync(fleetDir, { recursive: true, mode: 0o700 });
  const statePath = path.join(fleetDir, "state.json");

  const initialState = {
    version: 1,
    savedAt: "2026-12-28T05:00:00.000Z",
    mode: "observe",
    snapshot: {
      at: "2026-12-28T05:00:00.000Z",
      threads: [
        {
          key: "paseo:t1",
          kind: "paseo",
          workspace: "buildbetter",
          repo: "buildbetter-app/buildbetter",
          lastAgentAt: "2026-12-28T04:59:00.000Z"
        },
        {
          key: "paseo:t2",
          kind: "paseo",
          workspace: "buildbetter",
          repo: "buildbetter-app/buildbetter",
          lastAgentAt: "2026-12-28T04:59:00.000Z"
        }
      ]
    },
    questions: [
      {
        id: "fq_cd9efb6157d54f9c",
        dedupeKey: "owner-step:t2",
        kind: "owner-step",
        status: "open",
        threadKey: "paseo:t2",
        prRef: "buildbetter-app/buildbetter#13113",
        title: "if its ready you can admin merge",
        body: `Screenshot saved at ${pngPath}`,
        options: ["Answer question"],
        meta: { ownerBlocker: "true", adminMergeEligible: "true", sessionOutcomeFallback: true },
        createdAt: "2026-12-28T04:50:00.000Z",
        updatedAt: "2026-12-28T04:50:00.000Z"
      },
      {
        id: "fq_e3fe2dd0fa164bdf",
        dedupeKey: "owner-step:t1",
        kind: "owner-step",
        status: "open",
        threadKey: "paseo:t1",
        title: "Paid Ads: Product Theory creatives",
        body: "Review creative batch before launch.",
        options: ["Answer question"],
        meta: { ownerBlocker: "true", sessionOutcomeFallback: true },
        createdAt: "2026-12-28T04:51:00.000Z",
        updatedAt: "2026-12-28T04:51:00.000Z"
      }
    ],
    actions: [],
    ledger: {}
  };
  const initialJson = `${JSON.stringify(initialState, null, 2)}\n`;
  fs.writeFileSync(statePath, initialJson, { mode: 0o600 });

  const stubCompileModel = async ({ evidence }) => ({
    verdict: "needs_owner",
    project: "BuildBetter",
    subchannel: null,
    title: evidence.questionId === "fq_cd9efb6157d54f9c"
      ? "Admin merge buildbetter #13113?"
      : "Approve Paid Ads Product Theory creatives?",
    situation: "Agent completed verification and prepared preview artifacts for review.",
    blocker: "Requires explicit owner decision.",
    ask: "Which option should we take?",
    goal: "Ship safely.",
    prUserStory: "Adds supervisor decision cards.",
    prDiffSummary: "3 files changed",
    options: [
      {
        id: "opt_1",
        value: evidence.questionId === "fq_cd9efb6157d54f9c" ? "Admin merge #13113" : "Approve creatives",
        label: evidence.questionId === "fq_cd9efb6157d54f9c" ? "Admin merge #13113" : "Approve creatives",
        summary: "Executes primary option.",
        tradeoffs: "Faster delivery with review bypass.",
        consequence: "Moves forward immediately.",
        after: "Change lands.",
        undo: "impossible",
        adminBypass: evidence.questionId === "fq_cd9efb6157d54f9c",
        recommended: true,
        recommendedBecause: "Verified locally.",
        requiresInput: false
      },
      {
        id: "opt_2",
        value: "Hold",
        label: "Wait for review",
        summary: "Pauses until explicit follow-up.",
        tradeoffs: "Zero risk, slower turnaround.",
        consequence: "Keeps branch untouched.",
        after: "Branch stays open.",
        undo: "easy",
        adminBypass: false,
        recommended: false,
        requiresInput: false
      }
    ],
    recommendation: {
      optionValue: evidence.questionId === "fq_cd9efb6157d54f9c" ? "Admin merge #13113" : "Approve creatives",
      label: evidence.questionId === "fq_cd9efb6157d54f9c" ? "Admin merge #13113" : "Approve creatives",
      rationale: "Verification is complete.",
      confidence: "high"
    }
  });

  const stubCriticModel = async ({ criticPayload }) => {
    const title = String(criticPayload?.compiledDecision?.title ?? "");
    if (/Product Theory/i.test(title)) {
      return {
        passed: false,
        scores: { selfContained: 3, prContext: 5, mediaAccessible: 5, optionsClear: 4, noNoise: 5 },
        failedGates: ["selfContained"],
        issues: ["Missing creative preview URL"]
      };
    }
    return {
      passed: true,
      scores: { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 },
      failedGates: [],
      issues: []
    };
  };

  const stubGithubReader = {
    async getPr(ref) {
      return {
        ref,
        repo: "buildbetter-app/buildbetter",
        number: 13113,
        url: "https://github.com/buildbetter-app/buildbetter/pull/13113",
        title: "Supervisor decision compiler",
        state: "OPEN",
        isDraft: false,
        headRef: "feat/compiler",
        baseRef: "main",
        ciState: "SUCCESS",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        unresolvedThreads: 0,
        body: "Implements decision compiler."
      };
    }
  };

  // 1. Active lock blocks non-dry-run mutation
  const pidFile = path.join(dataDir, "daemon.pid");
  fs.writeFileSync(pidFile, String(process.pid));
  await assert.rejects(
    () => runOfflineBackfill({
      dataDir,
      compileModel: stubCompileModel,
      criticModel: stubCriticModel,
      githubReader: stubGithubReader
    }),
    /Active process lock/i
  );

  // 2. --dry-run succeeds even with lock present and NEVER mutates state.json or creates backup/media
  const dryReportPath = path.join(dataDir, "dry-report.json");
  const dryRes = await runOfflineBackfill({
    dataDir,
    dryRun: true,
    noAskBack: true,
    concurrency: 2,
    outReport: dryReportPath,
    compileModel: stubCompileModel,
    criticModel: stubCriticModel,
    githubReader: stubGithubReader
  });
  assert.equal(dryRes.mutated, false);
  assert.equal(dryRes.backupPath, null);
  assert.equal(fs.readFileSync(statePath, "utf8"), initialJson);
  assert.equal(fs.existsSync(path.join(dataDir, "media")), false);
  assert.equal(dryRes.report.dryRun, true);
  assert.equal(dryRes.report.readyCount, 1);
  assert.equal(dryRes.report.unreachableCount, 1);
  assert.equal(dryRes.report.mediaPublishedCount, 1);

  fs.unlinkSync(pidFile);

  // 3. --require-stopped refuses when service is reported active
  await assert.rejects(
    () => runOfflineBackfill({
      dataDir,
      requireStopped: true,
      isServiceActive: () => true,
      compileModel: stubCompileModel,
      criticModel: stubCriticModel,
      githubReader: stubGithubReader
    }),
    /--require-stopped/i
  );

  // 4. Real offline backfill with --ids, --no-ask-back, backup + atomic write
  let askBackCalled = false;
  const offlineReportPath = path.join(dataDir, "offline-report.json");
  const liveRes = await runOfflineBackfill({
    dataDir,
    ids: ["fq_cd9efb6157d54f9c"],
    requireStopped: true,
    isServiceActive: () => false,
    concurrency: 2,
    noAskBack: true,
    outReport: offlineReportPath,
    compileModel: stubCompileModel,
    criticModel: stubCriticModel,
    githubReader: stubGithubReader,
    deliverAskBack: async () => {
      askBackCalled = true;
      return { ok: true, status: "sent" };
    }
  });

  assert.equal(askBackCalled, false);
  assert.equal(liveRes.mutated, true);
  assert.ok(liveRes.backupPath && fs.existsSync(liveRes.backupPath));
  assert.equal(fs.readFileSync(liveRes.backupPath, "utf8"), initialJson);
  assert.equal(fs.existsSync(`${statePath}.tmp`), false);
  assert.equal(fs.existsSync(path.join(fleetDir, "backfill.lock")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "media")), true);

  const mutatedState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const compiledQ = mutatedState.questions.find((q) => q.id === "fq_cd9efb6157d54f9c");
  const untouchedQ = mutatedState.questions.find((q) => q.id === "fq_e3fe2dd0fa164bdf");
  assert.equal(compiledQ.compiledDecision.status, "ready");
  assert.equal(compiledQ.compiledDecision.autoHandle.redLineCode, "ADMIN_MERGE");
  assert.equal(compiledQ.compiledDecision.media.length, 1);
  assert.match(compiledQ.compiledDecision.media[0].url, /^\/api\/media\/med_[a-f0-9]+$/);
  assert.equal(untouchedQ.compiledDecision, undefined);

  const writtenOfflineReport = JSON.parse(fs.readFileSync(offlineReportPath, "utf8"));
  assert.equal(writtenOfflineReport.mode, "offline");
  assert.equal(writtenOfflineReport.readyCount, 1);
  assert.equal(writtenOfflineReport.mediaPublishedCount, 1);
  assert.equal(writtenOfflineReport.perBenchmark["fq_cd9efb6157d54f9c"].criticPassed, true);
});

test("offline auto_handle cards do not execute under --dry-run or when --execute-auto-handle is unset", async (t) => {
  const dataDir = makeTempDir("openagi-offline-autohandle-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const fleetDir = path.join(dataDir, "fleet");
  fs.mkdirSync(fleetDir, { recursive: true, mode: 0o700 });
  const statePath = path.join(fleetDir, "state.json");

  const initialState = {
    version: 1,
    savedAt: "2026-12-28T05:00:00.000Z",
    mode: "auto",
    snapshot: {
      at: "2026-12-28T05:00:00.000Z",
      threads: [
        {
          key: "paseo:t12742",
          kind: "paseo",
          workspace: "buildbetter",
          repo: "buildbetter-app/buildbetter",
          lastAgentAt: "2026-12-28T04:59:00.000Z"
        }
      ]
    },
    questions: [
      {
        id: "fq_92b5ba7283bd4ab7",
        dedupeKey: "agent-ask:t12742",
        kind: "agent-ask",
        status: "open",
        threadKey: "paseo:t12742",
        prRef: "buildbetter-app/buildbetter#12742",
        title: "may I push the merge of main to #12742 now?",
        body: "687 checks passed. It merges and releases nothing.",
        options: ["Yes, push merge of main", "Wait"],
        createdAt: "2026-12-28T04:50:00.000Z",
        updatedAt: "2026-12-28T04:50:00.000Z"
      }
    ],
    actions: [],
    ledger: {}
  };
  const initialJson = `${JSON.stringify(initialState, null, 2)}\n`;
  fs.writeFileSync(statePath, initialJson, { mode: 0o600 });

  const stubAutoHandleCompile = async () => ({
    verdict: "auto_handle",
    project: "BuildBetter",
    subchannel: null,
    title: "Push merge of main into PR #12742",
    situation: "687 checks passed on feature PR #12742; merging main into the feature branch releases nothing.",
    blocker: null,
    ask: "Should the agent push the merge of main into #12742?",
    goal: "Keep PR #12742 up to date.",
    prUserStory: "Feature PR #12742 updates.",
    prDiffSummary: "1 file changed",
    options: [
      {
        id: "opt_1",
        value: "Yes, push merge of main into #12742",
        label: "Push merge of main into #12742",
        summary: "Syncs main into feature PR branch.",
        tradeoffs: "No production impact.",
        consequence: "Branch becomes up to date.",
        after: "PR #12742 stays open and synced.",
        undo: "easy",
        adminBypass: false,
        recommended: true,
        recommendedBecause: "Routine sync with passing checks.",
        requiresInput: false
      }
    ],
    recommendation: {
      optionValue: "Yes, push merge of main into #12742",
      label: "Push merge of main into #12742",
      rationale: "Merges and releases nothing.",
      confidence: "high"
    },
    autoHandle: {
      eligible: true,
      action: "Push the merge of main into PR #12742 now.",
      reason: "Routine sync of main into feature branch with passing checks.",
      crossedRedLine: false
    }
  });

  const stubPassingCritic = async () => ({
    passed: true,
    scores: { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 },
    failedGates: [],
    issues: []
  });

  const stubPrReader = {
    async getPr(ref) {
      return {
        ref,
        repo: "buildbetter-app/buildbetter",
        number: 12742,
        url: "https://github.com/buildbetter-app/buildbetter/pull/12742",
        title: "Feature PR 12742",
        state: "OPEN",
        isDraft: false,
        headRef: "feat/12742",
        baseRef: "main",
        ciState: "SUCCESS",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        unresolvedThreads: 0,
        body: "Feature work."
      };
    }
  };

  let executorCalls = 0;
  let askBackCalls = 0;

  // 1. Offline --dry-run (even if executeAutoHandle=true) must NOT execute or mutate state.json
  const dryAutoRes = await runOfflineBackfill({
    dataDir,
    dryRun: true,
    executeAutoHandle: true,
    compileModel: stubAutoHandleCompile,
    criticModel: stubPassingCritic,
    githubReader: stubPrReader,
    deliverAskBack: async () => {
      askBackCalls += 1;
      return { ok: true, status: "sent" };
    },
    executeAutoHandleFn: async () => {
      executorCalls += 1;
      return { executed: true, detail: "Executed" };
    }
  });
  assert.equal(executorCalls, 0);
  assert.equal(askBackCalls, 0);
  assert.equal(dryAutoRes.mutated, false);
  assert.equal(fs.readFileSync(statePath, "utf8"), initialJson);
  assert.equal(dryAutoRes.report.readyCount, 1);
  assert.equal(dryAutoRes.report.autoHandledCount, 0);
  assert.equal(dryAutoRes.report.backfill.items[0].verdict, "auto_handle");

  // 2. Non-dry-run with executeAutoHandle unset must NOT execute auto_handle
  const noExecRes = await runOfflineBackfill({
    dataDir,
    executeAutoHandle: false,
    noAskBack: true,
    compileModel: stubAutoHandleCompile,
    criticModel: stubPassingCritic,
    githubReader: stubPrReader,
    deliverAskBack: async () => {
      askBackCalls += 1;
      return { ok: true, status: "sent" };
    },
    executeAutoHandleFn: async () => {
      executorCalls += 1;
      return { executed: true, detail: "Executed" };
    }
  });
  assert.equal(executorCalls, 0);
  assert.equal(askBackCalls, 0);
  assert.equal(noExecRes.mutated, true);
  assert.equal(noExecRes.report.readyCount, 1);
  assert.equal(noExecRes.report.autoHandledCount, 0);
  const stateAfterNoExec = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const qNoExec = stateAfterNoExec.questions.find((q) => q.id === "fq_92b5ba7283bd4ab7");
  assert.equal(qNoExec.status, "open");
  assert.equal(qNoExec.compiledDecision.status, "ready");
  assert.equal(qNoExec.compiledDecision.verdict, "auto_handle");
  assert.equal(qNoExec.compiledDecision.autoHandle.executedAt, null);
  assert.equal(qNoExec.compiledDecision.autoHandle.executionDetail, "executeAutoHandle disabled");

  // 3. Non-dry-run with executeAutoHandle=true executes cleanly
  const execRes = await runOfflineBackfill({
    dataDir,
    executeAutoHandle: true,
    force: true,
    noAskBack: true,
    compileModel: stubAutoHandleCompile,
    criticModel: stubPassingCritic,
    githubReader: stubPrReader,
    executeAutoHandleFn: async () => {
      executorCalls += 1;
      return { executed: true, detail: "Delivered auto-handle action" };
    }
  });
  assert.equal(executorCalls, 1);
  assert.equal(execRes.mutated, true);
  assert.equal(execRes.report.autoHandledCount, 1);
  const stateAfterExec = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const qExec = stateAfterExec.questions.find((q) => q.id === "fq_92b5ba7283bd4ab7");
  assert.equal(qExec.status, "answered");
  assert.equal(qExec.compiledDecision.status, "auto_handled");
  assert.ok(qExec.compiledDecision.autoHandle.executedAt);
  assert.equal(qExec.compiledDecision.autoHandle.executionDetail, "Delivered auto-handle action");
});

test("CLI execution does not leak secret tokens to stdout or stderr", async (t) => {
  const secretToken = "cli-secret-token-xyz-998877";
  const tmpDir = makeTempDir("openagi-cli-test-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const server = http.createServer((req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `upstream exploded with ${secretToken}` }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const scriptPath = path.resolve("scripts/backfill-compiled-decisions.mjs");
  let failed = false;
  try {
    await execFileAsync(
      process.execPath,
      [
        "--import",
        path.resolve("test/support/hermetic-env.js"),
        scriptPath,
        "--hub-url",
        `http://127.0.0.1:${port}`,
        "--token",
        secretToken
      ],
      { env: { ...process.env } }
    );
  } catch (err) {
    failed = true;
    assert.ok(!String(err.stdout ?? "").includes(secretToken));
    assert.ok(!String(err.stderr ?? "").includes(secretToken));
    assert.match(String(err.stderr ?? ""), /\[REDACTED\]/);
  }
  assert.equal(failed, true);
});
