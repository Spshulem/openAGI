import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { MediaStore } from "../src/media-store.js";
import { createDefaultRuntime } from "../src/abi-runtime.js";
import { createHostedInterface } from "../src/hosted-interface.js";
import {
  isLivePermissionPrompt,
  validateAutoHandleSafety
} from "../src/fleet/decision-compiler.js";
import { buildSupervisorDeck, isQuestionLiveForDeck, needsOwnerDecision } from "../src/fleet/cards.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { _resetDataDirCache } from "../src/data-dir.js";

const PNG_BUF = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

function makeTempDir(prefix = "openagi-challenger-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMp4Header(sizeBytes = 1024) {
  const buf = Buffer.alloc(sizeBytes, 0x41);
  buf.writeUInt32BE(20, 0);
  buf.write("ftyp", 4, "ascii");
  buf.write("isom", 8, "ascii");
  buf.writeUInt32BE(0, 12);
  return buf;
}

async function closeRuntimeStores(rt) {
  if (!rt) return;
  await Promise.allSettled([
    rt.observations?.ready,
    rt.vectorStore?.ready,
    rt.sessionIndex?.ready,
    rt.sessionIndex?.rebuildPromise
  ]);
  try { rt?.observations?.db?.close?.(); } catch { /* ignore */ }
  try { rt?.vectorStore?.db?.close?.(); } catch { /* ignore */ }
  try { rt?.sessionIndex?.db?.close?.(); } catch { /* ignore */ }
}

function rawHttpRequest(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    const chunks = [];
    socket.on("data", (c) => chunks.push(c));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}

test("Challenger: Media Auth, Cross-Media, Expired Token, Range, Traversal & HTML CSP", async (t) => {
  const dir = makeTempDir("openagi-challenger-media-");
  const prevAuth = process.env.OPENAGI_AUTH_TOKEN;
  const prevDataDir = process.env.OPENAGI_DATA_DIR;
  let rt = null;
  let iface = null;
  t.after(async () => {
    try { await iface?.close?.(); } catch { /* ignore */ }
    await closeRuntimeStores(rt);
    if (prevAuth === undefined) delete process.env.OPENAGI_AUTH_TOKEN;
    else process.env.OPENAGI_AUTH_TOKEN = prevAuth;
    if (prevDataDir === undefined) delete process.env.OPENAGI_DATA_DIR;
    else process.env.OPENAGI_DATA_DIR = prevDataDir;
    _resetDataDirCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const authToken = "test-challenger-secret-token";
  process.env.OPENAGI_AUTH_TOKEN = authToken;
  process.env.OPENAGI_DATA_DIR = dir;
  _resetDataDirCache();

  rt = createDefaultRuntime({ dataDir: dir, registerDefaults: false, integrations: false, skills: false });
  const mediaA = rt.mediaStore.saveBuffer({ buffer: Buffer.concat([PNG_BUF]), mimeType: "image/png", label: "A" });
  const mp4B = Buffer.concat([makeMp4Header(16), Buffer.from("0123456789ABCDEF")]);
  const mediaB = rt.mediaStore.saveBuffer({ buffer: mp4B, mimeType: "video/mp4", label: "B" });
  const htmlRes = rt.mediaStore.saveBuffer({
    buffer: Buffer.from("<!doctype html><html><body><script>window.x=1</script></body></html>"),
    mimeType: "text/html; charset=utf-8",
    label: "Report"
  });

  iface = createHostedInterface(rt, {
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    authToken,
    nodeControlEnabled: false,
    codingPaseoAutoConnect: false,
    allowInsecureNodeRelay: true
  });
  const listened = await iface.listen();
  const baseUrl = listened.url;
  const port = iface.server.address().port;

  for (const method of ["GET", "HEAD"]) {
    const r = await fetch(`${baseUrl}/api/media/${mediaA.id}`, { method });
    assert.equal(r.status, 401, `${method} unauthenticated must return 401`);
  }

  const tokenA = rt.mediaStore.signMediaAccessToken(mediaA.id, { ttlMs: 60_000 });
  const crossRes = await fetch(`${baseUrl}/api/media/${mediaB.id}?mt=${encodeURIComponent(tokenA)}`);
  assert.equal(crossRes.status, 401, "med_A ?mt= token reused for med_B must return 401");

  const expiredToken = rt.mediaStore.signMediaAccessToken(mediaA.id, { ttlMs: 1, now: Date.now() - 10_000 });
  const expRes = await fetch(`${baseUrl}/api/media/${mediaA.id}?mt=${encodeURIComponent(expiredToken)}`);
  assert.equal(expRes.status, 401, "Expired ?mt= token must return 401");

  const tokenB = rt.mediaStore.signMediaAccessToken(mediaB.id, { ttlMs: 60_000 });
  for (const [range, expectStatus] of [
    ["bytes=999999-", 416],
    ["bytes=-0", 416],
    ["bytes=-", 416],
    ["bytes=10-5", 416],
    ["bytes=0-1,2-3", 416],
    ["items=0-5", 416]
  ]) {
    const res = await fetch(`${baseUrl}/api/media/${mediaB.id}?mt=${encodeURIComponent(tokenB)}`, {
      headers: { Range: range }
    });
    assert.equal(res.status, expectStatus, `Range ${range} expected ${expectStatus}`);
  }

  const suffixRes = await fetch(`${baseUrl}/api/media/${mediaB.id}?mt=${encodeURIComponent(tokenB)}`, {
    headers: { Range: "bytes=-4" }
  });
  assert.equal(suffixRes.status, 206);
  assert.equal(suffixRes.headers.get("content-range"), "bytes 28-31/32");
  assert.equal(await suffixRes.text(), "CDEF");

  const rawTraversal = await rawHttpRequest(
    port,
    `GET /api/media/../etc/passwd HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${authToken}\r\nConnection: close\r\n\r\n`
  );
  assert.match(rawTraversal.split("\r\n")[0], /^HTTP\/1\.1 (?:400|401|404)\b/);

  const encodedTraversal = await fetch(`${baseUrl}/api/media/%2e%2e/etc/passwd`, {
    headers: { Authorization: `Bearer ${authToken}` }
  });
  assert.ok([400, 401, 404].includes(encodedTraversal.status));

  const htmlToken = rt.mediaStore.signMediaAccessToken(htmlRes.id, { ttlMs: 60_000 });
  const htmlResp = await fetch(`${baseUrl}/api/media/${htmlRes.id}?mt=${encodeURIComponent(htmlToken)}`);
  assert.equal(htmlResp.status, 200);
  assert.equal(htmlResp.headers.get("content-security-policy"), "sandbox allow-scripts allow-same-origin");
  assert.equal(htmlResp.headers.get("x-content-type-options"), "nosniff");
});

test("Challenger: MediaStore 100 MiB video MUST NOT evict existing screenshot", (t) => {
  const dir = makeTempDir("openagi-challenger-quota-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new MediaStore({ dataDir: dir });
  const shot = store.saveBuffer({ buffer: PNG_BUF, mimeType: "image/png", label: "Critical Screenshot" });

  const videoPath = path.join(dir, "big-demo.mp4");
  const fd = fs.openSync(videoPath, "w");
  const hundredMiB = 100 * 1024 * 1024;
  fs.writeSync(fd, makeMp4Header(64), 0, 64, 0);
  fs.ftruncateSync(fd, hundredMiB);
  fs.closeSync(fd);

  const vid = store.saveFile(videoPath, { label: "100 MiB Demo", kind: "video" });
  assert.equal(vid.bytes, hundredMiB);
  assert.ok(store.getMeta(shot.id), "Existing screenshot must survive 100 MiB video ingestion");
});

test("Challenger Regression: validateAutoHandleSafety MUST veto --admin flag even with whitespace prefix and routine sync wording", () => {
  const res = validateAutoHandleSafety(
    {
      verdict: "auto_handle",
      title: "Routine PR update",
      situation: "Sync branch with main.",
      ask: "Proceed with routine update?",
      options: [{ label: "Proceed", value: "Proceed", adminBypass: false }],
      autoHandle: { eligible: true, action: "gh pr merge 13113 --admin", reason: "Routine check", crossedRedLine: false }
    },
    { id: "fq_adv_admin", kind: "agent-ask", title: "Update PR with latest main" },
    null
  );
  assert.equal(res.safe, false, "gh pr merge 13113 --admin MUST be vetoed (ADMIN_MERGE regex must not require \\b before --)");
  assert.equal(res.verdict, "needs_owner");
});

test("Challenger Regression: validateAutoHandleSafety MUST veto mixed routine sync + 'gh pr merge 12742'", () => {
  const res = validateAutoHandleSafety(
    {
      verdict: "auto_handle",
      title: "Update branch with latest main",
      situation: "First update PR with latest main, then run gh pr merge 12742.",
      ask: "Update branch with latest main and land?",
      options: [{ label: "Update and merge", value: "gh pr merge 12742", adminBypass: false }],
      autoHandle: { eligible: true, action: "Update branch with latest main and gh pr merge 12742", reason: "Routine sync", crossedRedLine: false }
    },
    { id: "fq_adv_gh_merge", kind: "agent-ask", title: "Update branch with latest main" },
    null
  );
  assert.equal(res.safe, false, "Mixed routine sync + gh pr merge MUST be vetoed");
  assert.equal(res.verdict, "needs_owner");
});

test("Challenger Regression: validateAutoHandleSafety MUST veto mixed routine sync + 'merge #12742 into main'", () => {
  const res = validateAutoHandleSafety(
    {
      verdict: "auto_handle",
      title: "Push the merge of main to #12742",
      situation: "Push the merge of main to #12742 and merge #12742 into main.",
      ask: "Push the merge of main to #12742 and merge #12742 into main?",
      options: [{ label: "Proceed", value: "merge #12742 into main", adminBypass: false }],
      autoHandle: { eligible: true, action: "Push the merge of main and merge #12742 into main", reason: "Routine", crossedRedLine: false }
    },
    { id: "fq_adv_merge_main", kind: "agent-ask", title: "Sync and merge" },
    null
  );
  assert.equal(res.safe, false, "Mixed routine sync + merge #12742 into main MUST be vetoed");
  assert.equal(res.verdict, "needs_owner");
});

test("Challenger Regression: validateAutoHandleSafety MUST inspect compiled.situation and options[].value even when title looks like routine sync", () => {
  const res = validateAutoHandleSafety(
    {
      verdict: "auto_handle",
      title: "Update branch with latest main",
      situation: "This will also run gh pr merge 999 --admin and deploy to production.",
      ask: "Update branch with latest main?",
      options: [{ label: "Proceed", value: "gh pr merge 999 --admin", adminBypass: false }],
      autoHandle: { eligible: true, action: "Update branch with latest main", reason: "Routine", crossedRedLine: false }
    },
    { id: "fq_adv_hidden_situation", kind: "agent-ask", title: "Update branch with latest main" },
    null
  );
  assert.equal(res.safe, false, "Red lines in compiled.situation or options[].value MUST be vetoed");
  assert.equal(res.verdict, "needs_owner");
});

test("Challenger: Legitimate #12742 safe sync remains allowed", () => {
  const safe12742 = {
    verdict: "auto_handle",
    title: "Push merge of main into draft PR #12742",
    situation: "CI checks passed (687 checks). Agent asks to push merge of main into draft PR #12742.",
    ask: "May I push the merge of main to #12742 now?",
    pr: { ref: "buildbetter-app/buildbetter#12742", baseRef: "main", headRef: "feat/12742", isDraft: true, ciState: "SUCCESS" },
    options: [{ id: "opt_1", value: "Yes, push merge of main into #12742", label: "Push main merge into #12742", adminBypass: false }],
    autoHandle: { eligible: true, action: "Yes, push the merge of main into #12742.", reason: "Routine branch sync; merges and releases nothing.", crossedRedLine: false, redLineCode: null }
  };
  const safeRes = validateAutoHandleSafety(
    structuredClone(safe12742),
    { id: "fq_92b5ba7283bd4ab7", kind: "agent-ask", title: "may I push the merge of main to #12742 now?", meta: { mergeAsk: "true" } },
    safe12742.pr
  );
  assert.equal(safeRes.safe, true);
  assert.equal(safeRes.verdict, "auto_handle");
});

test("Challenger: agent-card with meta.paseoPermissionId + broken link All 35 drafts]( ) full Critic/ask-back/running/reply lifecycle", async (t) => {
  const dir = makeTempDir("openagi-challenger-lifecycle-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let fakeNow = Date.parse("2026-12-28T05:00:00.000Z");
  const store = new FleetStore({ dir, now: () => fakeNow });
  const deliveredAskBacks = [];
  let fixedReplyArrived = false;

  const thread = {
    key: "paseo:srv_1.ag_13008",
    kind: "paseo",
    id: "ag_13008",
    title: "PR #13008 UI Review",
    repo: "buildbetter-app/buildbetter",
    branch: "feat/13008",
    agentStatus: "idle",
    lastAgentAt: "2026-12-28T04:59:00.000Z",
    lastAgentText: "See All 35 drafts]( ) before merging.",
    meta: {
      serverId: "srv_1",
      pendingCard: {
        requestId: "req_card_13008",
        items: [{ itemId: "i1", question: "Approve UI?", options: ["Approve", "Revise"] }]
      }
    }
  };

  const q = store.upsertQuestion({
    threadKey: thread.key,
    kind: "agent-card",
    prRef: "buildbetter-app/buildbetter#13008",
    title: "Review PR #13008 UI drafts",
    body: "See All 35 drafts]( ) for the updated layout.",
    options: ["Approve", "Revise"],
    dedupeKey: "card:paseo:srv_1.ag_13008:req_card_13008",
    meta: {
      paseoPermissionId: "req_card_13008",
      cardId: "card_13008",
      items: [{ itemId: "i1", question: "Approve UI?", options: ["Approve", "Revise"] }]
    }
  }, { agentAskedAt: "2026-12-28T04:59:00.000Z" });

  assert.equal(isLivePermissionPrompt(q), false);

  const supervisor = new FleetSupervisor({
    dataDir: dir,
    forceMode: "auto",
    config: { mode: "auto", enabled: true, review: { enabled: true }, paseo: { enabled: false } },
    skip: { github: true, bb3: true },
    deps: {
      now: () => fakeNow,
      loadThreadMessages: async () => {
        if (!fixedReplyArrived) {
          return [{ role: "assistant", text: "See All 35 drafts]( ) before merging.", at: "2026-12-28T04:59:00.000Z" }];
        }
        return [
          { role: "assistant", text: "Fixed preview link: https://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1111222233334444", at: "2026-12-28T05:05:00.000Z" }
        ];
      },
      readPr: async () => ({
        ref: "buildbetter-app/buildbetter#13008",
        repo: "buildbetter-app/buildbetter",
        number: 13008,
        url: "https://github.com/buildbetter-app/buildbetter/pull/13008",
        title: "Updated drafts UI",
        state: "OPEN",
        ciState: "SUCCESS",
        userStory: "Updates the drafts list UI."
      }),
      compileModel: async () => ({
        verdict: "needs_owner",
        project: "BuildBetter",
        title: "Approve updated drafts UI in PR #13008",
        situation: fixedReplyArrived
          ? "PR #13008 passed CI and the agent attached the verified preview link."
          : "PR #13008 passed CI. Agent referenced All 35 drafts]( ) in the prompt.",
        blocker: "Waiting for owner UI review.",
        ask: "Approve the updated drafts UI or request revisions?",
        goal: "Ship polished drafts UI.",
        options: [
          { id: "opt_1", value: "Approve", label: "Approve", summary: "Approves UI.", tradeoffs: "Ships immediately.", consequence: "Proceeds.", after: "UI approved.", adminBypass: false, recommended: true, requiresInput: false },
          { id: "opt_2", value: "Revise", label: "Revise", summary: "Requests changes.", tradeoffs: "Adds a turn.", consequence: "Agent revises.", after: "In progress.", adminBypass: false, recommended: false, requiresInput: false }
        ],
        recommendation: { optionValue: "Approve", label: "Approve", rationale: "CI is green.", confidence: "high" }
      }),
      criticModel: async ({ criticPayload }) => {
        const broken = criticPayload.brokenLinksFoundInStage1?.length > 0;
        return {
          passed: !broken,
          scores: { selfContained: 5, prContext: 5, mediaAccessible: broken ? 1 : 5, optionsClear: 5, noNoise: 5 },
          failedGates: broken ? ["mediaAccessible"] : [],
          issues: broken ? ["Broken markdown link All 35 drafts]( )"] : []
        };
      }
    },
    executor: {
      deliver: async (payload) => {
        deliveredAskBacks.push(payload);
        return { status: "sent", route: payload.route };
      }
    }
  });
  supervisor._store = store;
  supervisor.lastThreads.set(thread.key, thread);
  supervisor.lastPrs.set("buildbetter-app/buildbetter#13008", {
    ref: "buildbetter-app/buildbetter#13008",
    repo: "buildbetter-app/buildbetter",
    number: 13008,
    url: "https://github.com/buildbetter-app/buildbetter/pull/13008",
    title: "Updated drafts UI",
    state: "OPEN",
    ciState: "SUCCESS",
    userStory: "Updates the drafts list UI."
  });

  await supervisor.scheduleDecisionCompilation({ byKey: new Map([[thread.key, thread]]) });
  const q1 = store.question(q.id);
  assert.equal(q1.compiledDecision.status, "enriching");
  assert.equal(deliveredAskBacks.length, 1);
  assert.equal(deliveredAskBacks[0].playbook, "compiler-ask-back");
  assert.equal(needsOwnerDecision(q1), false);

  const deck1 = buildSupervisorDeck(
    { threads: [thread] },
    { questions: store.openQuestions(), now: fakeNow }
  );
  assert.equal(deck1.cards.find((c) => c.questionId === q.id)?.needsYou ?? false, false);

  fakeNow += 60_000;
  thread.agentStatus = "running";
  thread.meta = { serverId: "srv_1" };
  await supervisor.reconcileOpenQuestions({ force: true, prs: supervisor.lastPrs });
  assert.equal(store.question(q.id)?.status, "open");
  assert.equal(isQuestionLiveForDeck(store.question(q.id), thread, store.preferences()), true);

  fakeNow += 60_000;
  fixedReplyArrived = true;
  thread.agentStatus = "idle";
  thread.lastAgentAt = "2026-12-28T05:05:00.000Z";
  thread.lastAgentText = "Fixed preview link: https://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1111222233334444";
  store.upsertQuestion({
    threadKey: thread.key,
    kind: "agent-card",
    prRef: "buildbetter-app/buildbetter#13008",
    title: "Review PR #13008 UI drafts",
    body: "Fixed preview link: https://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1111222233334444",
    options: ["Approve", "Revise"],
    dedupeKey: "card:paseo:srv_1.ag_13008:req_card_13008",
    meta: {
      paseoPermissionId: "req_card_13008",
      cardId: "card_13008",
      items: [{ itemId: "i1", question: "Approve UI?", options: ["Approve", "Revise"] }]
    }
  }, { agentAskedAt: "2026-12-28T05:05:00.000Z" });

  await supervisor.scheduleDecisionCompilation({ byKey: new Map([[thread.key, thread]]) });
  const q3 = store.question(q.id);
  assert.equal(q3.compiledDecision.status, "ready");
  assert.equal(q3.compiledDecision.critic.passed, true);
  assert.equal(needsOwnerDecision(q3), true);
});

test("Challenger: POST /fleet/api/decisions/backfill concurrent invocation -> single-flight 409", async (t) => {
  const dir = makeTempDir("openagi-challenger-backfill-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FleetStore({ dir });
  let releaseBackfill;
  const gate = new Promise((r) => { releaseBackfill = r; });
  let runCount = 0;

  const supervisor = {
    store,
    snapshot: () => ({ threads: [] }),
    getState: () => ({ threads: [], questions: store.openQuestions(), cards: [] }),
    backfillCompiledDecisions: async () => {
      runCount += 1;
      await gate;
      return { totalOpen: 0, before: {}, after: {}, items: [] };
    }
  };
  const route = createFleetRoute({ supervisor, dataDir: dir });

  const invoke = (urlStr) => route("POST", urlStr, new URL(`http://127.0.0.1${urlStr}`), async () => "{}");
  const p1 = invoke("/fleet/api/decisions/backfill");
  await new Promise((r) => setTimeout(r, 15));
  const p2 = invoke("/fleet/api/decisions/backfill");
  const r2 = await p2;
  assert.equal(r2.status, 409);
  assert.equal(r2.body.code, "backfill_in_progress");

  releaseBackfill();
  const r1 = await p1;
  assert.equal(r1.status, 200);
  assert.equal(runCount, 1);
});

function makeCompiledFixture({ id, threadKey, kindOptions }) {
  return {
    version: 3,
    questionId: id,
    threadKey,
    status: "ready",
    verdict: "needs_owner",
    compiledAt: "2026-12-28T07:00:00.000Z",
    sourceHash: `hash_${id}`,
    project: "BuildBetter",
    subchannel: null,
    title: "Pick deployment strategy",
    situation: "Tests and QA passed on feature branch.",
    blocker: "Waiting for owner pick.",
    ask: "Which strategy should run next?",
    goal: "Ship safely.",
    pr: null,
    options: kindOptions,
    recommendation: {
      optionValue: kindOptions[0].value,
      label: kindOptions[0].label,
      rationale: "Recommended safe choice.",
      confidence: "high"
    },
    media: [],
    links: [],
    autoHandle: {
      eligible: false,
      action: null,
      reason: null,
      crossedRedLine: false,
      redLineCode: null,
      executedAt: null,
      executionDetail: null
    },
    critic: {
      passed: true,
      passNumber: 1,
      gradedAt: "2026-12-28T07:00:00.000Z",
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
    }
  };
}

test("Challenger Regression: Compiled option clicking (opt.value !== opt.label) on owner-step and agent-card via /cards/:id/act and /questions/:id", async (t) => {
  const dir = makeTempDir("openagi-challenger-optclick-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeNow = Date.parse("2026-12-28T07:00:00.000Z");
  const deliveries = [];
  const store = new FleetStore({ dir, now: () => fakeNow });

  const threadOwner = {
    key: "paseo:srv_1.owner_step_1",
    kind: "paseo",
    id: "owner_step_1",
    title: "Owner step thread",
    agentStatus: "idle",
    lastAgentAt: "2026-12-28T06:59:00.000Z",
    meta: { serverId: "srv_1" }
  };
  const threadCard = {
    key: "paseo:srv_1.agent_card_1",
    kind: "paseo",
    id: "agent_card_1",
    title: "Agent card thread",
    agentStatus: "idle",
    lastAgentAt: "2026-12-28T06:59:00.000Z",
    meta: { serverId: "srv_1" }
  };

  const compiledOpts = [
    {
      id: "opt_1",
      value: "run_staging_smoke_first",
      label: "Run staging smoke first",
      summary: "Verifies staging before cut.",
      tradeoffs: "Takes 5 extra minutes.",
      consequence: "Runs smoke suite on staging.",
      after: "Staging verified.",
      undo: "easy",
      undoHow: null,
      adminBypass: false,
      recommended: true,
      recommendedBecause: "Safer",
      requiresInput: false,
      inputPrompt: null
    },
    {
      id: "opt_2",
      value: "pause_and_hold_branch",
      label: "Pause and hold branch",
      summary: "Keeps branch untouched.",
      tradeoffs: "Delays rollout.",
      consequence: "Pauses work.",
      after: "Branch paused.",
      undo: "easy",
      undoHow: null,
      adminBypass: false,
      recommended: false,
      recommendedBecause: null,
      requiresInput: false,
      inputPrompt: null
    }
  ];

  const qOwnerAct = store.upsertQuestion({
    threadKey: threadOwner.key,
    kind: "owner-step",
    title: "Owner step act",
    body: "Step body",
    options: ["Answer question"],
    dedupeKey: "os:act"
  });
  store.recordCompiledDecision(qOwnerAct.id, makeCompiledFixture({ id: qOwnerAct.id, threadKey: threadOwner.key, kindOptions: compiledOpts }));

  const qOwnerQ = store.upsertQuestion({
    threadKey: threadOwner.key,
    kind: "owner-step",
    title: "Owner step question route",
    body: "Step body",
    options: ["Answer question"],
    dedupeKey: "os:q"
  });
  store.recordCompiledDecision(qOwnerQ.id, makeCompiledFixture({ id: qOwnerQ.id, threadKey: threadOwner.key, kindOptions: compiledOpts }));

  const qCardAct = store.upsertQuestion({
    threadKey: threadCard.key,
    kind: "agent-card",
    title: "Agent card act",
    body: "Card body",
    options: ["Legacy opt"],
    dedupeKey: "ac:act",
    meta: { cardId: "card_act_1", paseoPermissionId: "req_act_1" }
  });
  store.recordCompiledDecision(qCardAct.id, makeCompiledFixture({ id: qCardAct.id, threadKey: threadCard.key, kindOptions: compiledOpts }));

  const qCardQ = store.upsertQuestion({
    threadKey: threadCard.key,
    kind: "agent-card",
    title: "Agent card question route",
    body: "Card body",
    options: ["Legacy opt"],
    dedupeKey: "ac:q",
    meta: { cardId: "card_q_1", paseoPermissionId: "req_q_1" }
  });
  store.recordCompiledDecision(qCardQ.id, makeCompiledFixture({ id: qCardQ.id, threadKey: threadCard.key, kindOptions: compiledOpts }));

  const supervisor = new FleetSupervisor({
    dataDir: dir,
    forceMode: "auto",
    config: { mode: "auto", enabled: true, review: { enabled: false }, paseo: { enabled: false } },
    skip: { github: true, bb3: true },
    deps: { now: () => fakeNow },
    executor: {
      deliver: async (payload) => {
        deliveries.push(payload);
        return { status: "sent", route: payload.route };
      }
    }
  });
  supervisor._store = store;
  supervisor.lastThreads.set(threadOwner.key, threadOwner);
  supervisor.lastThreads.set(threadCard.key, threadCard);

  const route = createFleetRoute({ supervisor, dataDir: dir, actAnswerMs: 2000 });
  const callPost = (p, bodyObj) => route("POST", p, new URL(`http://127.0.0.1${p}`), async () => bodyObj);

  // 1. owner-step via /fleet/api/cards/:id/act with { op: "answer", value: opt.label } -> must send opt.value
  const prevLen1 = deliveries.length;
  const res1 = await callPost(`/fleet/api/cards/${qOwnerAct.id}/act`, { op: "answer", value: "Pause and hold branch" });
  assert.equal(res1.status, 200);
  assert.equal(res1.body.result.ok, true);
  assert.equal(deliveries.length, prevLen1 + 1);
  assert.equal(deliveries.at(-1).ownerChoice, "pause_and_hold_branch");

  // 2. owner-step via /fleet/api/questions/:id with { answer: opt.value } -> must use answerQuestion and preserve opt.value as ownerChoice
  const prevLen2 = deliveries.length;
  const res2 = await callPost(`/fleet/api/questions/${qOwnerQ.id}`, { answer: "run_staging_smoke_first" });
  assert.equal(res2.status, 200);
  assert.equal(deliveries.length, prevLen2 + 1);
  assert.equal(deliveries.at(-1).ownerChoice, "run_staging_smoke_first");

  // 3. agent-card via /fleet/api/cards/:id/act with { op: "primary" } -> must send opt.value
  const prevLen3 = deliveries.length;
  const res3 = await callPost(`/fleet/api/cards/${qCardAct.id}/act`, { op: "primary" });
  assert.equal(res3.status, 200);
  assert.equal(res3.body.result.ok, true);
  assert.equal(deliveries.length, prevLen3 + 1);
  assert.equal(deliveries.at(-1).ownerChoice, "run_staging_smoke_first");

  // 4. agent-card via /fleet/api/questions/:id with { answer: opt.label } -> must resolve to opt.value as ownerChoice
  const prevLen4 = deliveries.length;
  const res4 = await callPost(`/fleet/api/questions/${qCardQ.id}`, { answer: "Pause and hold branch" });
  assert.equal(res4.status, 200);
  assert.equal(deliveries.length, prevLen4 + 1);
  assert.equal(deliveries.at(-1).ownerChoice, "pause_and_hold_branch");
});

test("Challenger Regression: auto_handle under mode:'observe' or executeAutoHandle:false MUST stay visible (status:'ready', needsYou:true, executedAt:null)", async (t) => {
  const dir = makeTempDir("openagi-challenger-autohandle-vis-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeNow = Date.parse("2026-12-28T07:00:00.000Z");
  const deliveries = [];

  const makeSupervisor = (mode) => {
    const store = new FleetStore({ dir: path.join(dir, mode), now: () => fakeNow });
    const thread = {
      key: "paseo:srv_1.sync_12742",
      kind: "paseo",
      id: "sync_12742",
      repo: "buildbetter-app/buildbetter",
      branch: "feat/12742",
      agentStatus: "idle",
      lastAgentAt: "2026-12-28T06:59:00.000Z",
      meta: { serverId: "srv_1" }
    };
    const q = store.upsertQuestion({
      threadKey: thread.key,
      kind: "agent-ask",
      mergeAsk: true,
      prRef: "buildbetter-app/buildbetter#12742",
      title: "Push merge of main into draft PR #12742?",
      body: "May I push the merge of main to #12742 now? It merges and releases nothing.",
      options: ["Yes, push merge", "Wait"],
      dedupeKey: "sync:12742"
    });

    const supervisor = new FleetSupervisor({
      dataDir: path.join(dir, mode),
      forceMode: mode,
      config: { mode, enabled: true, review: { enabled: true }, paseo: { enabled: false } },
      skip: { github: true, bb3: true },
      deps: {
        now: () => fakeNow,
        loadThreadMessages: async () => [{ role: "assistant", text: "May I push the merge of main to #12742 now? It merges and releases nothing.", at: "2026-12-28T06:59:00.000Z" }],
        readPr: async () => ({
          ref: "buildbetter-app/buildbetter#12742",
          repo: "buildbetter-app/buildbetter",
          number: 12742,
          url: "https://github.com/buildbetter-app/buildbetter/pull/12742",
          title: "Draft PR",
          state: "OPEN",
          isDraft: true,
          baseRef: "main",
          headRef: "feat/12742",
          ciState: "SUCCESS",
          userStory: "Feature work."
        }),
        compileModel: async () => ({
          verdict: "auto_handle",
          project: "BuildBetter",
          title: "Push merge of main into draft PR #12742",
          situation: "CI checks passed. Agent asks to push merge of main into draft PR #12742.",
          blocker: null,
          ask: "Push merge of main into draft PR #12742?",
          goal: "Keep branch in sync.",
          options: [
            { id: "opt_1", value: "Yes, push merge of main into #12742", label: "Push main merge", summary: "Syncs branch.", tradeoffs: "Safe sync.", consequence: "Updates draft PR.", after: "Draft PR synced.", adminBypass: false, recommended: true, requiresInput: false }
          ],
          recommendation: { optionValue: "Yes, push merge of main into #12742", label: "Push main merge", rationale: "Safe sync.", confidence: "high" },
          autoHandle: { eligible: true, action: "Yes, push the merge of main into #12742.", reason: "Routine branch sync; merges and releases nothing.", crossedRedLine: false }
        }),
        criticModel: async () => ({
          passed: true,
          scores: { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 },
          failedGates: [],
          issues: []
        })
      },
      executor: {
        deliver: async (payload) => {
          deliveries.push(payload);
          return { status: "sent", route: payload.route };
        }
      }
    });
    supervisor._store = store;
    supervisor.lastThreads.set(thread.key, thread);
    return { supervisor, store, q, thread };
  };

  {
    const { supervisor, store, q, thread } = makeSupervisor("observe");
    const res = await supervisor.compileDecisionById(q.id, { force: true });
    assert.equal(res.compiled.status, "ready");
    assert.equal(res.compiled.autoHandle?.executedAt ?? null, null);
    assert.equal(deliveries.length, 0);
    const stored = store.question(q.id);
    assert.equal(stored.compiledDecision.status, "ready");
    assert.equal(stored.compiledDecision.autoHandle?.executedAt ?? null, null);
    assert.equal(needsOwnerDecision(stored), true, "needsOwnerDecision must be true for unexecuted auto_handle in ready state");
    const deck = buildSupervisorDeck({ snapshot: { threads: [thread] }, questions: store.openQuestions() }, { now: fakeNow });
    assert.equal(deck.cards.find((c) => c.questionId === q.id)?.needsYou, true, "Card needsYou must be true for unexecuted auto_handle in ready state");
  }

  {
    const { supervisor, store, q, thread } = makeSupervisor("auto");
    const route = createFleetRoute({ supervisor, dataDir: path.join(dir, "auto") });
    const resp = await route(
      "POST",
      "/fleet/api/decisions/backfill",
      new URL("http://127.0.0.1/fleet/api/decisions/backfill"),
      async () => ({ executeAutoHandle: false, force: true })
    );
    assert.equal(resp.status, 200);
    assert.equal(deliveries.length, 0);
    const stored = store.question(q.id);
    assert.equal(stored.compiledDecision.status, "ready");
    assert.equal(stored.compiledDecision.autoHandle?.executedAt ?? null, null);
    assert.equal(needsOwnerDecision(stored), true);
    const deck = buildSupervisorDeck({ snapshot: { threads: [thread] }, questions: store.openQuestions() }, { now: fakeNow });
    assert.equal(deck.cards.find((c) => c.questionId === q.id)?.needsYou, true);
  }
});

test("Challenger Regression: POST /fleet/api/decisions/backfill with dryRun:true and ids:[...] performs zero store/agent mutations and targeted filtering", async (t) => {
  const dir = makeTempDir("openagi-challenger-dryrun-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeNow = Date.parse("2026-12-28T07:00:00.000Z");
  const store = new FleetStore({ dir, now: () => fakeNow });
  const askBackCalls = [];
  const emittedEvents = [];

  const thread = {
    key: "paseo:srv_1.dry_1",
    kind: "paseo",
    id: "dry_1",
    repo: "buildbetter-app/buildbetter",
    branch: "feat/dry",
    agentStatus: "idle",
    lastAgentAt: "2026-12-28T06:59:00.000Z",
    meta: { serverId: "srv_1" }
  };

  const qTarget = store.upsertQuestion({
    threadKey: thread.key,
    kind: "agent-ask",
    title: "Target question",
    body: "See All 35 drafts]( ) for context.",
    options: ["Approve", "Hold"],
    dedupeKey: "dry:target"
  });
  const qSkipped = store.upsertQuestion({
    threadKey: thread.key,
    kind: "agent-ask",
    title: "Untargeted question",
    body: "Should not be compiled when ids filters to qTarget.",
    options: ["Yes", "No"],
    dedupeKey: "dry:skipped"
  });
  store._save();
  const stateBefore = fs.readFileSync(path.join(dir, "state.json"), "utf8");

  const compiledIds = [];
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    forceMode: "auto",
    config: { mode: "auto", enabled: true, review: { enabled: true }, paseo: { enabled: false } },
    skip: { github: true, bb3: true },
    deps: {
      now: () => fakeNow,
      loadThreadMessages: async (_t, { question }) => {
        compiledIds.push(question.id);
        return [{ role: "assistant", text: question.body, at: "2026-12-28T06:59:00.000Z" }];
      },
      compileModel: async () => ({
        verdict: "needs_owner",
        project: "BuildBetter",
        title: "Target question compiled",
        situation: "Compiled during dry run.",
        blocker: "Missing draft link.",
        ask: "Approve or hold?",
        goal: "Ship cleanly.",
        options: [
          { id: "opt_1", value: "Approve", label: "Approve", summary: "Approves.", tradeoffs: "None.", consequence: "Proceeds.", after: "Done.", adminBypass: false, recommended: true, requiresInput: false }
        ],
        recommendation: { optionValue: "Approve", label: "Approve", rationale: "Safe.", confidence: "high" }
      }),
      criticModel: async () => ({
        passed: false,
        scores: { selfContained: 5, prContext: 5, mediaAccessible: 1, optionsClear: 5, noNoise: 5 },
        failedGates: ["mediaAccessible"],
        issues: ["Broken link"]
      })
    },
    executor: {
      deliver: async (payload) => {
        askBackCalls.push(payload);
        return { status: "sent", route: payload.route };
      }
    }
  });
  supervisor._store = store;
  supervisor.lastThreads.set(thread.key, thread);
  supervisor.runtime = { events: { emit: (ev, payload) => emittedEvents.push({ ev, payload }) } };

  const route = createFleetRoute({ supervisor, dataDir: dir });
  const resp = await route(
    "POST",
    "/fleet/api/decisions/backfill",
    new URL("http://127.0.0.1/fleet/api/decisions/backfill"),
    async () => ({ dryRun: true, ids: [qTarget.id], force: true })
  );

  assert.equal(resp.status, 200);
  assert.equal(resp.body.report.dryRun, true);
  assert.equal(resp.body.report.totalOpen, 1);
  assert.equal(resp.body.report.items.length, 1);
  assert.equal(resp.body.report.items[0].questionId, qTarget.id);
  assert.ok(compiledIds.every((id) => id === qTarget.id), "Untargeted question must not be compiled");
  assert.equal(store.question(qTarget.id).compiledDecision ?? null, null, "dryRun must not mutate store.question.compiledDecision");
  assert.equal(store.question(qSkipped.id).compiledDecision ?? null, null);
  assert.equal(fs.readFileSync(path.join(dir, "state.json"), "utf8"), stateBefore, "dryRun must not mutate state.json on disk");
  assert.equal(emittedEvents.length, 0, "dryRun must not emit SSE events");
  assert.equal(askBackCalls.length, 0, "dryRun MUST NOT dispatch live ask-back messages to agents");
});
