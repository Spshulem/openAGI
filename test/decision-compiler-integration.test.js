import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSupervisorCard, buildSupervisorDeck, isQuestionLiveForDeck } from "../src/fleet/cards.js";
import { classifyThread } from "../src/fleet/classify.js";
import { classifyOpenPr } from "../src/fleet/pr-audit.js";
import { chooseAskBackRoute } from "../src/fleet/policy.js";
import { createExecutor } from "../src/fleet/executor.js";
import { deliverPaseo } from "../src/fleet/paseo-delivery.js";
import { buildCanonicalPortfolio } from "../src/fleet/portfolio.js";
import { isFleetCapabilityRequest } from "../src/fleet/remote.js";
import { createFleetRoute, slimHttpState } from "../src/fleet/routes.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor, SELF_FINDING_KINDS, settledAsk } from "../src/fleet/supervisor.js";
import { fleetPage } from "../src/fleet/page.js";

function makeTempDir(prefix = "openagi-m1c-int-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCompiled({
  questionId = "fq_1",
  threadKey = "paseo:srv_1.t1",
  status = "ready",
  verdict = "needs_owner",
  sourceHash = "hash_1",
  title = "Choose layout option",
  situation = "Verified implementation and visual preview are ready.",
  ask = "Which layout option should ship?",
  passed = true,
  failedGates = [],
  askBackAt = null,
  askBackDeadlineAt = null,
  askBackCount = 0,
  autoHandle = null
} = {}) {
  return {
    version: 3,
    questionId,
    threadKey,
    status,
    verdict,
    compiledAt: "2026-12-28T05:10:00.000Z",
    sourceHash,
    project: "BuildBetter",
    subchannel: null,
    title,
    situation,
    blocker: "Waiting on owner pick.",
    ask,
    goal: "Ship verified UI change.",
    pr: null,
    options: [
      {
        id: "opt_1",
        value: "Option A",
        label: "Option A",
        summary: "Selects Option A.",
        tradeoffs: "Faster turnaround.",
        consequence: "Applies Option A.",
        after: "Option A is live on branch.",
        undo: "easy",
        undoHow: null,
        adminBypass: false,
        recommended: true,
        recommendedBecause: "Cleanest UX",
        requiresInput: false,
        inputPrompt: null
      },
      {
        id: "opt_2",
        value: "Option B",
        label: "Option B",
        summary: "Selects Option B.",
        tradeoffs: "More conservative.",
        consequence: "Applies Option B.",
        after: "Option B is live on branch.",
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
      optionValue: "Option A",
      label: "Option A",
      rationale: "Verified cleanly.",
      confidence: "high"
    },
    media: [
      {
        id: "med_1",
        mediaId: "med_aaaaaaaaaaaaaaaa",
        kind: "screenshot",
        mediaType: "image",
        mimeType: "image/png",
        label: "Preview screenshot",
        url: "/api/media/med_aaaaaaaaaaaaaaaa",
        tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_aaaaaaaaaaaaaaaa",
        previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_aaaaaaaaaaaaaaaa?mt=999.sig",
        localPathHash: "1234567890ab",
        byteSize: 1024,
        pairGroupId: null
      }
    ],
    links: [{ label: "Tailscale Preview", url: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_aaaaaaaaaaaaaaaa?mt=999.sig", kind: "tailscale" }],
    autoHandle: autoHandle ?? {
      eligible: false,
      action: null,
      reason: null,
      crossedRedLine: false,
      redLineCode: null,
      executedAt: null,
      executionDetail: null
    },
    critic: {
      passed,
      passNumber: 1,
      gradedAt: "2026-12-28T05:10:00.000Z",
      scores: {
        selfContained: passed ? 5 : 2,
        prContext: 5,
        mediaAccessible: passed ? 5 : 2,
        optionsClear: 5,
        noNoise: 5
      },
      failedGates,
      issues: failedGates.length ? [`Failed: ${failedGates.join(",")}`] : [],
      selfFetchAttempted: false,
      askBackAttempted: Boolean(askBackAt),
      askBackCount,
      askBackRoute: askBackAt ? "paseo-send" : null,
      askBackAt,
      askBackQuestion: askBackAt ? "Please fix link" : null,
      askBackDeadlineAt
    }
  };
}

test("zero sessionOutcome() or applyOutcome() calls remain in cards.js or supervisor.js, and bypasses are removed", () => {
  const cardsSrc = fs.readFileSync(path.resolve("src/fleet/cards.js"), "utf8");
  const supSrc = fs.readFileSync(path.resolve("src/fleet/supervisor.js"), "utf8");

  assert.equal(/\bsessionOutcome\s*\(/.test(cardsSrc), false, "cards.js must never call sessionOutcome()");
  assert.equal(/\bapplyOutcome\s*\(/.test(cardsSrc), false, "cards.js must never call applyOutcome()");
  assert.equal(/\bsessionOutcome\s*\(/.test(supSrc), false, "supervisor.js must never call sessionOutcome()");
  assert.equal(/\bapplyOutcome\s*\(/.test(supSrc), false, "supervisor.js must never call applyOutcome()");
  assert.equal(SELF_FINDING_KINDS.has("agent-card"), true, "agent-card kept in SELF_FINDING_KINDS so legacy review.js never stale-closes it");
  assert.equal(SELF_FINDING_KINDS.has("completed"), false, "completed removed from SELF_FINDING_KINDS");
  assert.equal(/CHECKIN_DIGEST_MAX|CHECKIN_PER_DECISION/.test(supSrc), false, "truncation constants removed from supervisor.js");
});

test("classifyThread and auditOpenPrs replace terse 'UI QA missing' with actionable phrasing", async () => {
  const cls = classifyThread(
    { key: "paseo:srv_1.qa", kind: "paseo", agentStatus: "idle", lastAgentText: "waiting on checks" },
    {
      pr: {
        ref: "acme/app#42",
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeState: "CLEAN",
        ci: { state: "SUCCESS" },
        qa: { required: true, freshOnHead: false }
      }
    }
  );
  assert.ok(cls.readiness.blockers.includes("Current head commit has no verified UI QA / visual preview yet"));
  assert.ok(!cls.readiness.blockers.includes("UI QA missing"));

  const item = classifyOpenPr({
    ref: "acme/app#42",
    repo: "acme/app",
    number: 42,
    title: "Add UI preview",
    state: "OPEN",
    isDraft: false,
    ciState: "SUCCESS",
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    qa: { required: true, freshOnHead: false },
    headRef: "feat/ui",
    baseRef: "main",
    updatedAt: "2026-12-28T00:00:00.000Z",
    ageDays: 1
  });
  assert.match(item.reason, /Current head commit has no verified UI QA \/ visual preview yet/);
});

test("enriching cards stay hidden from Inbox/Deck/Portfolio and protected from premature close until reply recompiles to ready", async () => {
  const dir = makeTempDir();
  try {
    const nowMs = Date.parse("2026-12-28T05:00:00.000Z");
    const askBackAt = "2026-12-28T04:59:00.000Z";
    const askBackDeadlineAt = "2026-12-28T05:14:00.000Z";
    const store = new FleetStore({ dir: path.join(dir, "fleet"), now: () => nowMs });

    const q = store.upsertQuestion({
      dedupeKey: "card:paseo:srv_1.c13008:item_1",
      kind: "agent-card",
      threadKey: "paseo:srv_1.c13008",
      prRef: "buildbetter-app/buildbetter#13008",
      title: "Threads paired preview",
      body: "Choose layout. See [All 35 drafts]( )",
      options: ["open thread"],
      agentAskedAt: "2026-12-28T04:55:00.000Z",
      meta: { paseoPermissionId: "req_card_13008", cardId: "card_13008" }
    });

    const enrichingCompiled = makeCompiled({
      questionId: q.id,
      threadKey: "paseo:srv_1.c13008",
      status: "enriching",
      verdict: "needs_owner",
      passed: false,
      failedGates: ["mediaAccessible"],
      askBackAt,
      askBackDeadlineAt,
      askBackCount: 1
    });
    store.recordCompiledDecision(q.id, enrichingCompiled);

    const openQ = store.question(q.id);
    const runningRow = {
      key: "paseo:srv_1.c13008",
      kind: "paseo",
      agentStatus: "running",
      lastAgentAt: "2026-12-28T04:56:00.000Z",
      lastUserAt: "2026-12-28T04:59:05.000Z",
      lastUserText: "[Clarification] Please fix broken link"
    };

    // 1. isQuestionLiveForDeck does NOT suppress enriching ask-back even while agentStatus === "running"
    assert.equal(isQuestionLiveForDeck(openQ, runningRow, {}), true);

    // 2. settledAsk does NOT prematurely close enriching question before askBackDeadlineAt
    assert.equal(
      settledAsk(openQ, {
        thread: { ...runningRow, lastAgentAt: "2026-12-28T04:59:30.000Z", lastAgentText: "Checking link now..." },
        now: nowMs
      }),
      null
    );

    // 3. buildSupervisorDeck hides enriching from Inbox (needsYou: false & activeSummary.needsYou === 0)
    const deck = buildSupervisorDeck({ questions: [openQ], snapshot: { threads: [runningRow] } }, { now: nowMs });
    const card = deck.cards.find((c) => c.questionId === q.id);
    assert.ok(card);
    assert.equal(card.needsYou, false);
    assert.equal(deck.activeSummary.needsYou, 0);

    // 4. buildCanonicalPortfolio skips enriching card AND does not treat thread as settled
    const portfolio = buildCanonicalPortfolio({
      snapshot: { threads: [{ ...runningRow, state: "needs-human", title: "Threads draft picker" }] },
      openQuestions: [openQ],
      allQuestions: [openQ],
      now: nowMs
    });
    const bucket = portfolio.projects.find((p) => p.openQuestions.length > 0 || p.orphanedDecisions.length > 0);
    assert.equal(bucket, undefined, "enriching question must be hidden from portfolio openQuestions & not orphaned");

    // 5. Supervisor gateDecisionContext holds enriching agent-card (even with meta.paseoPermissionId)
    const sup = new FleetSupervisor({ dataDir: dir, now: () => nowMs });
    const gate = await sup.gateDecisionContext(openQ, { byKey: new Map([[runningRow.key, runningRow]]) });
    assert.equal(gate.hold, true);

    // 6. When agent replies (lastAgentAt > askBackAt), upsertQuestion invalidates sourceHash
    store.upsertQuestion({
      dedupeKey: "card:paseo:srv_1.c13008:item_1",
      kind: "agent-card",
      threadKey: "paseo:srv_1.c13008",
      title: "Threads paired preview",
      body: "Choose layout. Updated preview attached.",
      agentAskedAt: "2026-12-28T05:02:00.000Z"
    });
    const invalidated = store.question(q.id);
    assert.equal(invalidated.compiledDecision.sourceHash, "");

    // 7. Recompile transitions to ready & needsYou: true
    const readyCompiled = makeCompiled({
      questionId: q.id,
      threadKey: "paseo:srv_1.c13008",
      status: "ready",
      verdict: "needs_owner",
      passed: true,
      failedGates: [],
      askBackAt,
      askBackDeadlineAt,
      askBackCount: 1
    });
    store.recordCompiledDecision(q.id, readyCompiled);
    const deckReady = buildSupervisorDeck({ questions: [store.question(q.id)], snapshot: { threads: [runningRow] } }, { now: nowMs });
    const readyCard = deckReady.cards.find((c) => c.questionId === q.id);
    assert.equal(readyCard.needsYou, true);
    assert.equal(readyCard.answerIn, "here");
    assert.equal(deckReady.activeSummary.needsYou, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("genuine permission prompts stay immediately visible in gateDecisionContext and never receive ask-back", async () => {
  const dir = makeTempDir();
  try {
    const sup = new FleetSupervisor({
      dataDir: dir,
      config: { enabled: true, review: { enabled: false } },
      deps: {
        now: () => Date.parse("2026-12-28T05:00:00.000Z"),
        compileModel: async () => { throw new Error("should not compile live permission prompt"); }
      }
    });
    const permQ = sup.store.upsertQuestion({
      dedupeKey: "perm:paseo:srv_1.p1:perm_1",
      kind: "prompt",
      threadKey: "paseo:srv_1.p1",
      title: "Allow Bash command?",
      body: "Run git status",
      options: ["Allow", "Deny"],
      meta: { cardId: "permission-perm_1", paseoPermissionId: "perm_1" }
    });
    const gate = await sup.gateDecisionContext(permQ, { byKey: new Map() });
    assert.equal(gate.hold, false);
    assert.equal(gate.sent, false);

    // scheduleDecisionCompilation skips live permission prompts
    const scheduled = sup.scheduleDecisionCompilation();
    assert.equal(scheduled, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("all 5 ask-back transports bypass computer-use & non-permission blockedOnOwner holds while holding behind pendingPermission", async () => {
  const dir = makeTempDir();
  try {
    const store = new FleetStore({ dir: path.join(dir, "fleet") });

    // 1. Policy chooseAskBackRoute selects all 5 transports even under delivery: "computer-use"
    assert.equal(chooseAskBackRoute({ key: "paseo:srv_1.a", kind: "paseo" }, { mode: "computer-use", ready: false }), "paseo-send");
    assert.equal(chooseAskBackRoute({ key: "coding:chat_1", kind: "coding" }, { mode: "computer-use", ready: false }), "coding-send");
    assert.equal(chooseAskBackRoute({ key: "workbench:wb_1", kind: "workbench" }, { mode: "computer-use", ready: false }), "workbench-send");
    assert.equal(chooseAskBackRoute({ key: "antigravity:ag_1", kind: "antigravity" }, { mode: "computer-use", ready: false }), "antigravity-send");
    assert.equal(chooseAskBackRoute({ key: "conductor:c_1", kind: "conductor", live: { peerName: "peer-1", pid: 1234 } }, { mode: "computer-use", ready: false }), "peer-relay");

    // 2. Executor delivers across all 5 transports under delivery: "computer-use" and non-permission blockedOnOwner: true
    const calls = [];
    const agShim = path.join(dir, "agentapi");
    fs.writeFileSync(agShim, "#!/bin/sh\necho '{}'\n", { mode: 0o755 });
    const executor = createExecutor({
      config: {
        delivery: "computer-use",
        backgroundRoutes: [],
        bins: { claude: "claude", agentapi: agShim },
        paths: { relayCwd: dir },
        limits: { uiLockWaitMs: 1000, uiKillGraceMs: 100 }
      },
      store,
      paseoDelivery: async ({ thread, text }) => { calls.push(["paseo-send", thread.key, text]); return { status: "sent", route: "paseo-send", detail: "ok" }; },
      codingDelivery: async ({ thread, text, ownerChoice, expectedPermissionId }) => {
        assert.equal(ownerChoice, null);
        assert.equal(expectedPermissionId, null);
        calls.push(["coding-send", thread.key, text]);
        return { status: "sent", route: "coding-send", detail: "ok" };
      },
      workbenchDelivery: async ({ thread, text, ownerChoice }) => {
        assert.equal(ownerChoice, null);
        calls.push(["workbench-send", thread.key, text]);
        return { status: "sent", route: "workbench-send", detail: "ok" };
      },
      refreshThread: async (t) => ({ ...t }),
      findLanguageServer: async () => ({ address: "127.0.0.1:9999", csrfToken: "tok" }),
      run: async (_cmd, args) => {
        calls.push(["run", args[0], args.join(" ")]);
        return { code: 0, stdout: args[0] === "-p" ? "DONE" : "{}", stderr: "", timedOut: false };
      }
    });

    const nonPermThreads = [
      { key: "paseo:srv_1.a", kind: "paseo", id: "a", agentStatus: "idle", meta: { blockedOnOwner: true, pendingCard: { cardId: "c1" } } },
      { key: "coding:chat_1", kind: "coding", id: "chat_1", agentStatus: "idle", meta: { blockedOnOwner: true, pendingCard: { cardId: "c2" } } },
      { key: "workbench:wb_1", kind: "workbench", id: "wb_1", agentStatus: "idle", meta: { blockedOnOwner: true, pendingCard: { inboxId: "wb1" } } },
      { key: "antigravity:ag_1", kind: "antigravity", id: "ag_1", agentStatus: "idle", meta: { blockedOnOwner: true } },
      { key: "conductor:c_1", kind: "conductor", id: "c_1", agentStatus: "idle", live: { peerName: "peer-1", pid: 4321 }, meta: { blockedOnOwner: true } }
    ];

    for (const thread of nonPermThreads) {
      const route = chooseAskBackRoute(thread, { mode: "computer-use", ready: false });
      const res = await executor.deliver({ thread, route, message: "Clarify broken link", playbook: "compiler-ask-back" });
      assert.equal(res.status, "sent", `expected sent for ${route}, got ${res.status}: ${res.detail}`);
    }
    assert.equal(calls.length, 5);

    // 3. Genuine pendingPermission blocks ask-back cleanly with HELD_BEHIND_PERMISSION
    const permThread = {
      key: "antigravity:ag_perm",
      kind: "antigravity",
      id: "ag_perm",
      agentStatus: "idle",
      meta: { blockedOnOwner: true, pendingPermission: { id: "perm_99", name: "Bash" } }
    };
    const heldRes = await executor.deliver({
      thread: permThread,
      route: "antigravity-send",
      message: "Clarify",
      playbook: "compiler-ask-back"
    });
    assert.equal(heldRes.status, "blocked");
    assert.match(heldRes.detail, /HELD_BEHIND_PERMISSION/);

    // 4. deliverPaseo allows ask-back when pendingPermissions only has kind === "question", blocks on tool permission
    const makePaseoFactory = (pendingPermissions) => () => ({
      async connect() {},
      async close() {},
      hosts: { async list() { return { self: { serverId: "srv_1" }, hosts: [] }; } },
      agents: {
        ref() {
          let state = {
            id: "a1",
            status: "idle",
            cwd: dir,
            updatedAt: "t1",
            requiresAttention: true,
            attentionReason: "async_question",
            pendingPermissions
          };
          const entries = [];
          return {
            current: () => state,
            async refresh() { return state; },
            timeline: {
              async refetch() { return { agent: state, entries, epoch: "1", endCursor: { seq: entries.length + 1 } }; }
            },
            async send(sentText, opts) {
              const messageId = opts?.messageId ?? "m1";
              entries.push(
                { seq: 2, turnId: "turn_2", item: { type: "user_message", text: sentText, clientMessageId: messageId } },
                { seq: 3, turnId: "turn_2", item: { type: "assistant_message", text: "Got it, updating now." } }
              );
              return { clientMessageId: messageId, turnId: "turn_2" };
            }
          };
        }
      }
    });

    const paseoQuestionAllowed = await deliverPaseo({
      config: { paseo: { enabled: true, timeoutMs: 2000 }, limits: {} },
      thread: { key: "paseo:srv_1.q", id: "a1", kind: "paseo", meta: { serverId: "srv_1", paseoCwd: dir, updatedAt: "t1" } },
      text: "[OpenAGI supervisor] Clarify link",
      store,
      base: { playbook: "compiler-ask-back", messageHash: "h0" },
      factory: makePaseoFactory([{ id: "perm_q", kind: "question", name: "AskUserQuestion" }])
    });
    assert.equal(paseoQuestionAllowed.status, "sent");

    const paseoToolBlocked = await deliverPaseo({
      config: { paseo: { enabled: true, timeoutMs: 2000 }, limits: {} },
      thread: { key: "paseo:srv_1.tool", id: "a1", kind: "paseo", meta: { serverId: "srv_1", paseoCwd: dir, updatedAt: "t1" } },
      text: "[OpenAGI supervisor] Clarify link",
      store,
      base: { playbook: "compiler-ask-back", messageHash: "h1" },
      factory: makePaseoFactory([{ id: "perm_bash", kind: "tool", name: "Bash" }])
    });
    assert.equal(paseoToolBlocked.status, "blocked");
    assert.match(paseoToolBlocked.detail, /HELD_BEHIND_PERMISSION/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Supervisor wires DecisionCompiler with runtime.mediaPublisher + SSE, executes safe auto_handle in auto mode, and exposes backfill/recompile/slimHttpState", async () => {
  const dir = makeTempDir();
  try {
    const events = new EventEmitter();
    const emitted = [];
    events.on("compiled_decision_updated", (p) => emitted.push(["compiled_decision_updated", p]));
    events.on("brief_updated", (p) => emitted.push(["brief_updated", p]));

    const publishedFiles = [];
    const mediaPublisher = {
      publishLocalFile(filePath, opts = {}) {
        publishedFiles.push({ filePath, opts });
        return {
          mediaId: "med_1234567890abcdef",
          url: "/api/media/med_1234567890abcdef",
          tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1234567890abcdef",
          previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1234567890abcdef?mt=999.sig",
          mediaType: "image",
          mimeType: "image/png",
          byteSize: 128
        };
      },
      buildUrls(id) {
        return { mediaId: id, url: `/api/media/${id}`, tailscaleUrl: null, previewUrl: null };
      }
    };

    const previewPng = path.join(dir, "preview.png");
    fs.writeFileSync(previewPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const deliveredAuto = [];
    let compileCallCount = 0;
    const sup = new FleetSupervisor({
      dataDir: dir,
      runtime: { events, mediaPublisher },
      config: { enabled: true, mode: "auto", review: { enabled: true } },
      deps: {
        now: () => Date.parse("2026-12-28T05:20:00.000Z"),
        executor: {
          async deliver({ thread, route, message, playbook }) {
            deliveredAuto.push({ key: thread?.key, route, message, playbook });
            return { status: "sent", route: route || "paseo-send", detail: "Delivered" };
          }
        },
        compileModel: async ({ question }) => {
          compileCallCount += 1;
          if (question.id === qAuto.id) {
            return {
              verdict: "auto_handle",
              project: "BuildBetter",
              title: "Merge main into feature PR #12742",
              situation: "687 checks passed; merging main into feature branch #12742 releases nothing.",
              blocker: null,
              ask: "May I merge main into #12742?",
              goal: "Keep branch up to date",
              options: [
                {
                  value: "Yes, merge main into #12742",
                  label: "Merge main into feature branch",
                  summary: "Syncs branch with main.",
                  tradeoffs: "None; routine branch sync.",
                  consequence: "Branch #12742 updates with main.",
                  after: "Feature branch has latest main commits.",
                  undo: "easy",
                  adminBypass: false,
                  recommended: true,
                  requiresInput: false
                }
              ],
              recommendation: {
                optionValue: "Yes, merge main into #12742",
                label: "Merge main into feature branch",
                rationale: "Routine sync into feature PR branch.",
                confidence: "high"
              },
              autoHandle: {
                eligible: true,
                action: "Yes, go ahead and merge main into feature PR #12742.",
                reason: "Safe branch sync into feature PR with passing checks.",
                crossedRedLine: false
              }
            };
          }
          return {
            verdict: "needs_owner",
            project: "BuildBetter",
            title: "Approve Threads draft comparison",
            situation: "Paired comparison screenshot was generated and verified cleanly.",
            blocker: "Needs design call on card spacing.",
            ask: "Which spacing variant should ship?",
            goal: "Ship Threads draft picker",
            options: [
              {
                value: "Compact spacing",
                label: "Compact spacing",
                summary: "Uses compact spacing.",
                tradeoffs: "Fits more rows above the fold.",
                consequence: "Applies compact spacing.",
                after: "Compact spacing is active.",
                undo: "easy",
                adminBypass: false,
                recommended: true,
                requiresInput: false
              },
              {
                value: "Relaxed spacing",
                label: "Relaxed spacing",
                summary: "Uses relaxed spacing.",
                tradeoffs: "More whitespace.",
                consequence: "Applies relaxed spacing.",
                after: "Relaxed spacing is active.",
                undo: "easy",
                adminBypass: false,
                recommended: false,
                requiresInput: false
              }
            ],
            recommendation: {
              optionValue: "Compact spacing",
              label: "Compact spacing",
              rationale: "Matches existing feed density.",
              confidence: "high"
            },
            autoHandle: { eligible: false, crossedRedLine: false }
          };
        },
        criticModel: async () => ({
          passed: true,
          scores: { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 },
          failedGates: [],
          issues: []
        })
      }
    });

    sup.lastPrs.set("acme/app#12742", {
      ref: "acme/app#12742",
      repo: "acme/app",
      number: 12742,
      title: "Feature PR #12742",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeState: "CLEAN",
      ciState: "SUCCESS",
      ci: { state: "SUCCESS" },
      url: "https://github.com/acme/app/pull/12742"
    });
    sup.lastThreads.set("paseo:srv_1.auto", {
      key: "paseo:srv_1.auto",
      kind: "paseo",
      id: "auto",
      prRefs: ["acme/app#12742"],
      agentStatus: "idle",
      lastAgentText: "May I merge main into #12742?"
    });
    sup.lastThreads.set("paseo:srv_1.owner", {
      key: "paseo:srv_1.owner",
      kind: "paseo",
      id: "owner",
      agentStatus: "idle",
      lastAgentText: `See ${previewPng} for the paired comparison.`
    });

    const qAuto = sup.store.upsertQuestion({
      dedupeKey: "ask:paseo:srv_1.auto:1",
      kind: "agent-ask",
      threadKey: "paseo:srv_1.auto",
      prRef: "acme/app#12742",
      title: "Merge main into #12742?",
      body: "May I push the merge of main to #12742 now?",
      options: ["Yes", "No"]
    });
    const qOwner = sup.store.upsertQuestion({
      dedupeKey: "card:paseo:srv_1.owner:1",
      kind: "owner-step",
      threadKey: "paseo:srv_1.owner",
      title: "Threads comparison",
      body: `Please review ${previewPng}`,
      options: ["Answer question"],
      meta: { ownerBlocker: "true" }
    });

    // Test routes + slimHttpState + remote.js THREAD_ROUTE
    assert.equal(isFleetCapabilityRequest("POST", "/fleet/api/decisions/backfill"), true);
    assert.equal(isFleetCapabilityRequest("GET", "/fleet/api/decisions/backfill/bf_123456"), true);
    assert.equal(isFleetCapabilityRequest("POST", `/fleet/api/decisions/${qOwner.id}/recompile`), true);

    const route = createFleetRoute({ supervisor: sup, dataDir: dir });

    // Async backfill returns 202 and polls to completion
    const asyncStart = await route("POST", "/fleet/api/decisions/backfill", new URL("http://localhost/fleet/api/decisions/backfill?async=true"), async () => ({}));
    assert.equal(asyncStart.status, 202);
    assert.ok(asyncStart.body.jobId);

    // Concurrent backfill hits 409 single-flight lock while running (or check lock directly when in flight)
    let jobStatus = null;
    for (let i = 0; i < 20; i += 1) {
      const poll = await route("GET", `/fleet/api/decisions/backfill/${asyncStart.body.jobId}`, new URL(`http://localhost/fleet/api/decisions/backfill/${asyncStart.body.jobId}`), async () => ({}));
      assert.equal(poll.status, 200);
      jobStatus = poll.body;
      if (jobStatus.status === "completed") break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(jobStatus.status, "completed");
    assert.equal(jobStatus.report.totalOpen, 2);
    assert.equal(jobStatus.report.after.autoHandledCount, 1);
    assert.equal(jobStatus.report.after.readyCount, 1);
    assert.equal(publishedFiles.length, 1);
    assert.equal(deliveredAuto.length, 1);
    assert.equal(deliveredAuto[0].playbook, "auto-handle");
    assert.equal(sup.store.question(qAuto.id).status, "answered");
    assert.ok(emitted.some(([ev]) => ev === "compiled_decision_updated"));
    assert.ok(emitted.some(([ev]) => ev === "brief_updated"));

    // Verify single-flight 409 lock when a slow backfill is active
    const origBackfill = sup.backfillCompiledDecisions.bind(sup);
    let releaseSlow;
    sup.backfillCompiledDecisions = () => new Promise((resolve) => {
      releaseSlow = () => resolve({ totalOpen: 0, before: {}, after: {}, items: [] });
    });
    const slowStart = await route("POST", "/fleet/api/decisions/backfill", new URL("http://localhost/fleet/api/decisions/backfill?async=true"), async () => ({}));
    assert.equal(slowStart.status, 202);
    const conflict = await route("POST", "/fleet/api/decisions/backfill", new URL("http://localhost/fleet/api/decisions/backfill"), async () => ({}));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "backfill_in_progress");
    releaseSlow();
    await new Promise((r) => setTimeout(r, 10));
    sup.backfillCompiledDecisions = origBackfill;

    // Recompile single question route
    const prevCalls = compileCallCount;
    const recompileRes = await route("POST", `/fleet/api/decisions/${qOwner.id}/recompile`, new URL(`http://localhost/fleet/api/decisions/${qOwner.id}/recompile`), async () => ({}));
    assert.equal(recompileRes.status, 200);
    assert.equal(recompileRes.body.ok, true);
    assert.equal(compileCallCount, prevCalls + 1);

    // slimHttpState preserves card.compiledDecision and lightweight question.compiledDecision
    const slim = slimHttpState(sup.getState());
    const slimCard = slim.cards.find((c) => c.questionId === qOwner.id);
    const slimQ = slim.questions.find((q) => q.id === qOwner.id);
    assert.ok(slimCard.compiledDecision.situation);
    assert.equal(slimCard.compiledDecision.options.length, 2);
    assert.equal(slimQ.compiledDecision.status, "ready");
    assert.equal(slimQ.compiledDecision.critic.passed, true);
    assert.equal(slimQ.compiledDecision.situation, undefined);

    // page.js template renders compiledDecision options and unlocks agent-card from appOnly inApp check
    assert.match(fleetPage, /compiledForQuestion/);
    assert.match(fleetPage, /hasCompiledOptions/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Compiled option clicking & delivery via /cards/:id/act and /questions/:id, observe/propose auto_handle deferral, backfill ids/dryRun/executeAutoHandle, and githubReader wiring", async () => {
  const dir = makeTempDir();
  try {
    const delivered = [];
    const fetchedRefs = [];
    const branchLookups = [];
    const events = new EventEmitter();
    const emitted = [];
    events.on("compiled_decision_updated", (p) => emitted.push(["compiled_decision_updated", p]));
    events.on("brief_updated", (p) => emitted.push(["brief_updated", p]));

    const sup = new FleetSupervisor({
      dataDir: dir,
      runtime: { events },
      config: { enabled: true, mode: "observe", review: { enabled: true }, bins: { gh: "gh" } },
      deps: {
        now: () => Date.parse("2026-12-28T06:00:00.000Z"),
        fetchPrStates: async (refs) => {
          fetchedRefs.push(...refs);
          return new Map(refs.map((ref) => [ref, {
            ref,
            repo: "acme/app",
            number: 55,
            title: "Compiled PR #55",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeState: "CLEAN",
            ciState: "SUCCESS",
            ci: { state: "SUCCESS" },
            url: "https://github.com/acme/app/pull/55"
          }]));
        },
        findPrForBranch: async (repo, branch) => {
          branchLookups.push({ repo, branch });
          return "acme/app#55";
        },
        executor: {
          async deliver({ thread, route, message, playbook }) {
            delivered.push({ key: thread?.key, route, message, playbook });
            return { status: "sent", route: route || "paseo-send", detail: "Delivered" };
          }
        },
        compileModel: async ({ question }) => {
          if (question.dedupeKey.includes(":auto:")) {
            return {
              verdict: "auto_handle",
              project: "BuildBetter",
              title: "Sync routine branch",
              situation: "PR #55 checks all pass.",
              blocker: null,
              ask: "Sync branch?",
              goal: "Keep branch green",
              options: [{
                value: "Sync branch",
                label: "Sync branch",
                summary: "Safe sync.",
                tradeoffs: "None.",
                consequence: "Branch updated.",
                after: "Latest main merged.",
                undo: "easy",
                adminBypass: false,
                recommended: true,
                requiresInput: false
              }],
              recommendation: { optionValue: "Sync branch", label: "Sync branch", rationale: "Routine sync.", confidence: "high" },
              autoHandle: { eligible: true, action: "Proceed with branch sync.", reason: "Routine sync.", crossedRedLine: false }
            };
          }
          return {
            verdict: "needs_owner",
            project: "BuildBetter",
            title: "Pick deployment strategy",
            situation: "Canary metrics on staging look healthy.",
            blocker: "Needs owner rollout choice.",
            ask: "Which rollout strategy should we use?",
            goal: "Ship safely",
            options: [
              {
                value: "rollout_canary_10_percent",
                label: "Canary 10%",
                summary: "Routes 10% traffic to canary.",
                tradeoffs: "Slower rollout.",
                consequence: "Applies 10% canary split.",
                after: "10% traffic on canary.",
                undo: "easy",
                adminBypass: false,
                recommended: true,
                requiresInput: false
              },
              {
                value: "rollout_full_100_percent",
                label: "Full 100%",
                summary: "Routes 100% traffic immediately.",
                tradeoffs: "Higher blast radius.",
                consequence: "Applies full rollout.",
                after: "All traffic on new build.",
                undo: "easy",
                adminBypass: false,
                recommended: false,
                requiresInput: false
              }
            ],
            recommendation: { optionValue: "rollout_canary_10_percent", label: "Canary 10%", rationale: "Safer initial rollout.", confidence: "high" },
            autoHandle: { eligible: false, crossedRedLine: false }
          };
        },
        criticModel: async () => ({ passed: true, scores: { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 }, failedGates: [], issues: [] })
      }
    });

    sup.lastThreads.set("paseo:srv_1.owner_step", { key: "paseo:srv_1.owner_step", kind: "paseo", id: "owner_step", repo: "acme/app", branch: "feat/canary", agentStatus: "idle", lastAgentText: "Waiting for choice." });
    sup.lastThreads.set("paseo:srv_1.agent_card", { key: "paseo:srv_1.agent_card", kind: "paseo", id: "agent_card", agentStatus: "idle", lastAgentText: "Waiting for rollout pick." });
    sup.lastThreads.set("paseo:srv_1.auto_q", { key: "paseo:srv_1.auto_q", kind: "paseo", id: "auto_q", agentStatus: "idle", lastAgentText: "May I sync branch?" });

    const qOwnerStep = sup.store.upsertQuestion({
      dedupeKey: "card:paseo:srv_1.owner_step:1",
      kind: "owner-step",
      threadKey: "paseo:srv_1.owner_step",
      title: "Rollout choice",
      body: "Pick strategy",
      options: ["Answer question"],
      meta: { ownerBlocker: "true" }
    });
    const qAgentCard = sup.store.upsertQuestion({
      dedupeKey: "card:paseo:srv_1.agent_card:1",
      kind: "agent-card",
      threadKey: "paseo:srv_1.agent_card",
      title: "Rollout card",
      body: "Pick strategy",
      options: ["Open in app"],
      meta: { app: "codex", cardId: "c_1", paseoPermissionId: "c_1" }
    });
    const qAutoMode = sup.store.upsertQuestion({
      dedupeKey: "ask:paseo:srv_1.auto_q:auto:1",
      kind: "agent-ask",
      threadKey: "paseo:srv_1.auto_q",
      prRef: "acme/app#55",
      title: "Sync branch on #55?",
      body: "May I sync main into #55?",
      options: ["Yes", "No"]
    });

    const route = createFleetRoute({ supervisor: sup, dataDir: dir });

    // 1. dryRun=true with ids filter leaves store, actions, and SSE completely untouched
    const dryRes = await route("POST", "/fleet/api/decisions/backfill", new URL("http://localhost/fleet/api/decisions/backfill"), async () => ({
      ids: [qOwnerStep.id],
      dryRun: true
    }));
    assert.equal(dryRes.status, 200);
    assert.equal(dryRes.body.report.totalOpen, 1);
    assert.equal(dryRes.body.report.dryRun, true);
    assert.equal(dryRes.body.report.after.readyCount, 1);
    assert.equal(sup.store.question(qOwnerStep.id).compiledDecision, undefined);
    assert.equal(emitted.length, 0);
    // Verify githubReader.findPrForBranch was wired through _buildCompilerDeps
    assert.ok(branchLookups.some((b) => b.repo === "acme/app" && b.branch === "feat/canary"));

    // 2. executeAutoHandle=false (and observe mode) saves compiled auto_handle as ready with executedAt=null
    const noExecRes = await route("POST", "/fleet/api/decisions/backfill", new URL("http://localhost/fleet/api/decisions/backfill"), async () => ({
      ids: [qAutoMode.id],
      executeAutoHandle: false
    }));
    assert.equal(noExecRes.status, 200);
    const savedAuto = sup.store.question(qAutoMode.id);
    assert.equal(savedAuto.status, "open");
    assert.equal(savedAuto.compiledDecision.status, "ready");
    assert.equal(savedAuto.compiledDecision.autoHandle.executedAt, null);
    assert.equal(delivered.length, 0);
    assert.ok(fetchedRefs.includes("acme/app#55"));

    // Even in auto mode, executeAutoHandle=false suppresses execution
    sup.store.setMode("auto");
    const autoSuppressed = await route("POST", "/fleet/api/decisions/backfill", new URL("http://localhost/fleet/api/decisions/backfill"), async () => ({
      ids: [qAutoMode.id],
      force: true,
      executeAutoHandle: false
    }));
    assert.equal(autoSuppressed.status, 200);
    assert.equal(sup.store.question(qAutoMode.id).compiledDecision.status, "ready");
    assert.equal(sup.store.question(qAutoMode.id).compiledDecision.autoHandle.executedAt, null);
    assert.equal(delivered.length, 0);

    // 3. Compile owner-step and agent-card via backfill with ids
    const compileTargets = await route("POST", "/fleet/api/decisions/backfill", new URL("http://localhost/fleet/api/decisions/backfill"), async () => ({
      ids: [qOwnerStep.id, qAgentCard.id],
      concurrency: 2
    }));
    assert.equal(compileTargets.status, 200);
    assert.equal(compileTargets.body.report.totalOpen, 2);
    assert.equal(compileTargets.body.report.after.readyCount, 2);

    // 4. Click compiled option via POST /fleet/api/cards/:id/act on owner-step
    const actRes = await route("POST", `/fleet/api/cards/${qOwnerStep.id}/act`, new URL(`http://localhost/fleet/api/cards/${qOwnerStep.id}/act`), async () => ({
      op: "primary"
    }));
    assert.equal(actRes.status, 200);
    assert.equal(actRes.body.result.ok, true);
    assert.equal(actRes.body.result.delivery.status, "sent");
    assert.equal(sup.store.question(qOwnerStep.id).status, "answered");
    assert.ok(delivered.some((d) => d.key === "paseo:srv_1.owner_step" && d.message.includes("rollout_canary_10_percent")));

    // 5. Click compiled option by label (where opt.value !== opt.label) via POST /fleet/api/questions/:id on agent-card
    const qRes = await route("POST", `/fleet/api/questions/${qAgentCard.id}`, new URL(`http://localhost/fleet/api/questions/${qAgentCard.id}`), async () => ({
      answer: "Full 100%"
    }));
    assert.equal(qRes.status, 200);
    assert.equal(qRes.body.delivery.status, "sent");
    assert.equal(sup.store.question(qAgentCard.id).status, "answered");
    assert.ok(delivered.some((d) => d.key === "paseo:srv_1.agent_card" && d.message.includes("rollout_full_100_percent")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Restart recovery: store.getThread synthesizes/enriches Paseo serverId+id, deliverPaseo guards missing thread.meta, and compiler falls back to contextSnapshot.recentMessages", async () => {
  const dir = makeTempDir();
  try {
    const store = new FleetStore({ dir: path.join(dir, "fleet") });

    // 1. store.getThread synthesizes Paseo thread even when snapshot.threads has no entry
    const synthesized = store.getThread("paseo:srv_abc.agent-1");
    assert.equal(synthesized.key, "paseo:srv_abc.agent-1");
    assert.equal(synthesized.kind, "paseo");
    assert.equal(synthesized.id, "agent-1");
    assert.equal(synthesized.meta.serverId, "srv_abc");

    // 2. store.getThread enriches existing snapshot.threads entry that lacks meta/id/kind
    store.recordSnapshot({
      reason: "test",
      started: 1000,
      finished: 1010,
      mode: "auto",
      threads: [{ key: "paseo:srv_abc.agent-2", agentStatus: "idle" }],
      inScope: [],
      items: [],
      decisions: [],
      infra: {},
      sourceErrors: {},
      manager: null
    });
    const enriched = store.getThread("paseo:srv_abc.agent-2");
    assert.equal(enriched.kind, "paseo");
    assert.equal(enriched.id, "agent-2");
    assert.equal(enriched.meta.serverId, "srv_abc");

    // 3. deliverPaseo with missing thread.meta and missing thread.id never throws and uses parsed serverId/agentId
    const usedHosts = [];
    const usedAgents = [];
    const factory = () => ({
      async connect() {},
      async close() {},
      hosts: {
        async list() {
          return { self: { serverId: "srv_abc" }, hosts: [] };
        }
      },
      agents: {
        ref(agentId) {
          usedAgents.push(agentId);
          const state = {
            id: agentId,
            status: "idle",
            cwd: dir,
            updatedAt: "t1",
            requiresAttention: true,
            attentionReason: "async_question",
            pendingPermissions: []
          };
          const entries = [];
          return {
            current: () => state,
            async refresh() { return state; },
            timeline: {
              async refetch() { return { agent: state, entries, epoch: "1", endCursor: { seq: entries.length + 1 } }; }
            },
            async send(sentText, opts) {
              usedHosts.push("srv_abc");
              const messageId = opts?.messageId ?? "m1";
              entries.push(
                { seq: 2, turnId: "turn_2", item: { type: "user_message", text: sentText, clientMessageId: messageId } },
                { seq: 3, turnId: "turn_2", item: { type: "assistant_message", text: "Received." } }
              );
              return { clientMessageId: messageId, turnId: "turn_2" };
            }
          };
        }
      }
    });

    const deliveryRes = await deliverPaseo({
      config: { paseo: { enabled: true, timeoutMs: 2000 }, limits: {} },
      thread: { key: "paseo:srv_abc.agent-1", kind: "paseo", agentStatus: "idle" },
      text: "[OpenAGI supervisor] Clarify decision",
      store,
      base: { playbook: "compiler-ask-back", messageHash: "h_nometa" },
      factory
    });
    assert.equal(deliveryRes.status, "sent");
    assert.deepEqual(usedAgents, ["agent-1"]);
    assert.equal(usedHosts.length, 1);

    // 4. Supervisor backfill before lastThreads is populated compiles using store.getThread + contextSnapshot.recentMessages
    const snapPng = path.join(dir, "restart-snap.png");
    fs.writeFileSync(snapPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const published = [];
    let observedTurns = [];
    const sup = new FleetSupervisor({
      dataDir: dir,
      runtime: {
        mediaPublisher: {
          publishLocalFile(filePath) {
            published.push(filePath);
            return {
              mediaId: "med_abcdef1234567890",
              url: "/api/media/med_abcdef1234567890",
              tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_abcdef1234567890",
              previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_abcdef1234567890?mt=999.sig",
              mediaType: "image",
              mimeType: "image/png",
              byteSize: 64
            };
          },
          buildUrls(id) { return { mediaId: id, url: `/api/media/${id}`, tailscaleUrl: null, previewUrl: null }; }
        }
      },
      config: { enabled: true, mode: "observe", review: { enabled: true }, paseo: { enabled: false } },
      deps: {
        compileModel: async ({ evidence }) => {
          observedTurns = evidence?.turns ?? [];
          return {
            verdict: "needs_owner",
            project: "OpenAGI",
            title: "Review restart screenshot",
            situation: "Restart snapshot loaded from contextSnapshot.",
            blocker: "Needs visual approval.",
            ask: "Approve screenshot?",
            goal: "Verify UI",
            options: [{
              value: "Approve",
              label: "Approve",
              summary: "Approves.",
              tradeoffs: "None.",
              consequence: "Continues.",
              after: "Done.",
              undo: "easy",
              adminBypass: false,
              recommended: true,
              requiresInput: false
            }],
            recommendation: { optionValue: "Approve", label: "Approve", rationale: "Clean.", confidence: "high" },
            autoHandle: { eligible: false, crossedRedLine: false }
          };
        },
        criticModel: async () => ({ passed: true, scores: { selfContained: 5, prContext: 5, mediaAccessible: 5, optionsClear: 5, noNoise: 5 }, failedGates: [], issues: [] })
      }
    });
    const qRestart = sup.store.upsertQuestion({
      dedupeKey: "card:paseo:srv_abc.agent-9:1",
      kind: "owner-step",
      threadKey: "paseo:srv_abc.agent-9",
      title: "Review restart screenshot",
      body: "Waiting for approval.",
      options: ["Answer question"],
      contextSnapshot: {
        recentMessages: [
          { role: "assistant", text: `Preview captured at ${snapPng}`, at: "2026-12-28T08:00:00.000Z" }
        ]
      }
    });
    assert.equal(sup.lastThreads.size, 0);
    const report = await sup.backfillCompiledDecisions({ ids: [qRestart.id], force: true });
    assert.equal(report.after.readyCount, 1);
    assert.equal(published.length, 1);
    assert.ok(observedTurns.some((t) => t.text.includes("Preview captured at")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
