import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildDecisionView, stripEmphasis } from "../src/fleet/decision-view.js";
import { buildSupervisorCard, buildSupervisorDeck } from "../src/fleet/cards.js";
import { deriveProjectStatus, inferSessionTheme } from "../src/fleet/themes.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

function makeTempDir(t, prefix = "openagi-pr3-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("an open owner question wins over running sessions in the project status badge", () => {
  assert.deepEqual(
    deriveProjectStatus({ needsYouCount: 1, running: 3 }),
    { status: "needs-you", statusLabel: "Needs You (1)" }
  );
  assert.deepEqual(
    deriveProjectStatus({ needsYouCount: 0, running: 3 }),
    { status: "active", statusLabel: "Active (3 running)" }
  );
});

test("stripEmphasis removes orphaned leading/trailing bold markers while keeping path globs intact", () => {
  assert.equal(stripEmphasis("** Four read-only audits ran against current main."), "Four read-only audits ran against current main.");
  assert.equal(stripEmphasis("** Five calls: D1: placement; D2: pricing"), "Five calls: D1: placement; D2: pricing");
  assert.equal(stripEmphasis("Line one **\n** Line two"), "Line one\nLine two");
  assert.equal(stripEmphasis("Run rm -rf **/build and inspect /tmp/__cache__"), "Run rm -rf **/build and inspect /tmp/__cache__");
});

test("buildDecisionView surfaces concrete D1..D5 items inline when recommendation says 'approve all five stated recommendations'", () => {
  const view = buildDecisionView({
    ctx: {
      goal: "Scope Gmail management skill and Loop",
      decision: "** Five calls: D1: where the feature lives; D2: pricing model; D3: whether to start Google gmail.modify verification now; D4: retention defaults; D5: whether to approve a staff test mailbox for staging QA.",
      status: "** Spec written at docs/specs/manage-my-gmail.md."
    },
    options: ["Approve recommendations", "Change scope or pricing"],
    recommendation: "Approve recommendations: approve all five stated recommendations, including general BoB scope and verification now.",
    agentTexts: [
      "Five calls: D1: where the feature lives (General BoB); D2: pricing model (included in Pro); D3: start Google gmail.modify verification now; D4: 30-day retention defaults; D5: approve a staff test mailbox for staging QA."
    ]
  });
  assert.ok(!String(view.decision.question).includes("**"), "orphaned ** stripped from decision question");
  assert.ok(Array.isArray(view.recommendation.items) && view.recommendation.items.length === 5, "all 5 concrete recommendations extracted");
  assert.match(view.recommendation.why, /D1:/);
  assert.match(view.recommendation.why, /D5:/);
});

test("buildSupervisorDeck deduplicates actionable Needs You cards sharing the same canonical prRef and adds Fix CI on CI-failing non-ready cards", () => {
  const now = Date.now();
  const q1 = {
    id: "fq_dup_1",
    status: "open",
    kind: "ready",
    mergeAsk: true,
    threadKey: "paseo:srv.a",
    prRef: "buildbetter-app/buildbetter#10878",
    title: "Saved report reads — PR #10878 ready",
    body: "PR #10878 is ready to review.",
    options: ["Merge PR", "Later"],
    createdAt: new Date(now - 60_000).toISOString()
  };
  const q2 = {
    id: "fq_dup_2",
    status: "open",
    kind: "agent-ask",
    threadKey: "paseo:srv.b",
    prRef: "buildbetter-app/buildbetter#10878",
    title: "Saved report reads — PR #10878 follow-up",
    body: "Should we proceed on PR #10878?",
    options: ["Continue", "Later"],
    createdAt: new Date(now - 120_000).toISOString()
  };
  const qFailing = {
    id: "fq_fail_ci",
    status: "open",
    kind: "agent-ask",
    threadKey: "paseo:srv.rec",
    prRef: "buildbetter-app/buildbetter#10535",
    title: "Authorize the production release",
    body: "PR #10535 is draft and CI is failing.",
    options: ["Hold release", "Authorize QA path"],
    createdAt: new Date(now - 30_000).toISOString()
  };
  const prsByKey = new Map([
    ["buildbetter-app/buildbetter#10878", { ref: "buildbetter-app/buildbetter#10878", state: "OPEN", ci: { state: "SUCCESS" }, mergeState: "CLEAN" }],
    ["buildbetter-app/buildbetter#10535", { ref: "buildbetter-app/buildbetter#10535", state: "OPEN", isDraft: true, ci: { state: "FAILURE" }, mergeState: "BLOCKED" }]
  ]);

  const deck = buildSupervisorDeck(
    { questions: [q1, q2, qFailing], actions: [], snapshot: { threads: [] } },
    { prsByKey, now }
  );
  const cardsFor10878 = deck.cards.filter((c) => c.prRef === "buildbetter-app/buildbetter#10878");
  assert.equal(cardsFor10878.length, 1, "duplicate actionable cards for the same canonical prRef collapse to one");

  const failingCard = buildSupervisorCard(qFailing, { prsByKey, now });
  const allActions = [failingCard.primaryAction, failingCard.secondaryAction, ...(failingCard.extraActions ?? [])].filter(Boolean);
  assert.equal(allActions.some((a) => a.op === "fix_ci"), true, "CI-failing non-ready card exposes a 1-click Have agent fix CI action");
});

test("inferSessionTheme blocks cross-project Paseo label bleed into another project's sidebar", () => {
  const bled = inferSessionTheme(
    { paseoLabels: ["BuildBetter/Smart Tags"], title: "OpenAGI Supervisor audit" },
    "openAGI"
  );
  assert.notEqual(bled.name, "BuildBetter · Smart Tags", "BuildBetter label must not bleed into #openAGI");
  assert.equal(bled.name, "AI Agents & Supervisor");

  const sameProj = inferSessionTheme(
    { paseoLabels: ["BuildBetter/Smart Tags"], title: "Anything" },
    "buildbetter"
  );
  assert.equal(sameProj.name, "Smart Tags");
});

test("POST /fleet/api/send with questionId transitions open non-prompt card immediately while keeping permission prompts intact", async (t) => {
  const dir = makeTempDir(t, "routes-send-q-");
  const supervisor = new FleetSupervisor({ dataDir: dir, enableWatcher: false });
  t.after(() => supervisor.stop?.());

  const openAsk = supervisor.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv.t1:1",
    kind: "agent-ask",
    threadKey: "paseo:srv.t1",
    title: "Authorize QA path or hold?",
    body: "Waiting for guidance",
    options: ["Hold release", "Authorize QA path"]
  });
  const openPrompt = supervisor.store.upsertQuestion({
    dedupeKey: "prompt:paseo:srv.t1:2",
    kind: "prompt",
    threadKey: "paseo:srv.t1",
    title: "Run rm -rf?",
    body: "Permission prompt",
    options: ["allow", "deny"]
  });
  supervisor.sendOwnerMessage = async () => ({ delivery: { status: "sent", route: "paseo-send", detail: "Delivered" } });

  const handler = createFleetRoute({ supervisor });
  const callSend = async (payload) => {
    const out = await handler(
      "POST",
      "/fleet/api/send",
      new URL("http://localhost/fleet/api/send"),
      async () => payload
    );
    return { status: out.status, json: typeof out.body === "string" ? JSON.parse(out.body) : out.body };
  };

  // Replying with openAsk's questionId closes it immediately upon delivery.
  const res1 = await callSend({ threadKey: "paseo:srv.t1", message: "Fix CI on #10535 first", questionId: openAsk.id });
  assert.equal(res1.status, 200);
  assert.equal(supervisor.store.question(openAsk.id)?.status, "answered", "non-prompt question transitions out of Needs You on direct send");

  // Replying with a permission prompt's questionId MUST NOT clear the permission prompt!
  const res2 = await callSend({ threadKey: "paseo:srv.t1", message: "just checking", questionId: openPrompt.id });
  assert.equal(res2.status, 200);
  assert.equal(supervisor.store.question(openPrompt.id)?.status, "open", "permission prompt cannot be cleared by plain text send");
});

test("Codex PR #444 fixes: permission prompts stay exempt from PR dedupe, queued direct replies link questionId before send, and embedded periods survive recommendation extraction", async (t) => {
  // 1. Source kind='prompt' MUST NEVER be collapsed by canonical prRef dedupe.
  const now = Date.now();
  const qReady = {
    id: "fq_ready_pr1",
    status: "open",
    kind: "ready",
    mergeAsk: true,
    threadKey: "paseo:srv.a",
    prRef: "acme/repo#1",
    title: "PR #1 ready",
    body: "Ready to merge",
    options: ["Merge PR", "Later"],
    createdAt: new Date(now - 30_000).toISOString()
  };
  const qPerm = {
    id: "fq_perm_pr1",
    status: "open",
    kind: "prompt",
    threadKey: "paseo:srv.b",
    prRef: "acme/repo#1",
    title: "Allow running npm test?",
    body: "Permission prompt on second thread for same PR",
    options: ["Allow", "Deny"],
    createdAt: new Date(now - 10_000).toISOString()
  };
  const prsByKey = new Map([["acme/repo#1", { ref: "acme/repo#1", state: "OPEN", ci: { state: "SUCCESS" }, mergeState: "CLEAN" }]]);
  const deck = buildSupervisorDeck({ questions: [qReady, qPerm], actions: [], snapshot: { threads: [] } }, { prsByKey, now });
  assert.equal(deck.cards.some((c) => c.id === qReady.id), true, "ready card kept");
  assert.equal(deck.cards.some((c) => c.id === qPerm.id), true, "source kind=prompt permission card is exempt from PR dedupe");

  // 2. POST /fleet/api/send passes questionId & questionAnswer into sendOwnerMessage BEFORE delivery (for queued recovery).
  const dir = makeTempDir(t, "routes-send-link-");
  const supervisor = new FleetSupervisor({ dataDir: dir, enableWatcher: false });
  t.after(() => supervisor.stop?.());
  const openAsk = supervisor.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv.q:1",
    kind: "agent-ask",
    threadKey: "paseo:srv.q",
    title: "Proceed with staging rollout?",
    body: "Waiting",
    options: ["Proceed", "Hold"]
  });
  let receivedOpts = null;
  supervisor.sendOwnerMessage = async (_key, _msg, opts) => {
    receivedOpts = opts;
    return { delivery: { status: "queued", route: "paseo-queue", detail: "Queued behind active turn" } };
  };
  const handler = createFleetRoute({ supervisor });
  const res = await handler(
    "POST",
    "/fleet/api/send",
    new URL("http://localhost/fleet/api/send"),
    async () => ({ threadKey: "paseo:srv.q", message: "Proceed after checks pass", questionId: openAsk.id })
  );
  assert.equal(res.status, 200);
  assert.equal(receivedOpts?.questionId, openAsk.id, "sendOwnerMessage receives questionId before queueing");
  assert.equal(receivedOpts?.questionAnswer, "Proceed after checks pass", "sendOwnerMessage receives questionAnswer before queueing");
  assert.equal(supervisor.store.question(openAsk.id)?.status, "answered");

  // 3. Embedded periods (decimals, dotted scopes) stay intact in extracted recommendation items.
  const view = buildDecisionView({
    ctx: { goal: "Configure Gmail verification", decision: "Approve D1 and D2" },
    options: ["Approve recommendations", "Hold"],
    recommendation: "Approve recommendations: approve all stated recommendations.",
    agentTexts: [
      "D1: Set token lifetime to 0.5 hours; D2: Do not request gmail.modify until verification is approved."
    ]
  });
  assert.ok(view.recommendation.items.some((s) => s.includes("0.5 hours")), `expected 0.5 hours intact, got ${JSON.stringify(view.recommendation.items)}`);
  assert.ok(view.recommendation.items.some((s) => s.includes("gmail.modify until verification is approved")), `expected gmail.modify intact, got ${JSON.stringify(view.recommendation.items)}`);

  // 4. Background delivery failure (delivery.done resolving false via codex-exec/claude-resume) reopens the linked question.
  const dirBg = makeTempDir(t, "routes-send-bg-fail-");
  let resolveBgDone;
  const bgDone = new Promise((resolve) => { resolveBgDone = resolve; });
  const supBg = new FleetSupervisor({
    dataDir: dirBg,
    enableWatcher: false,
    executor: {
      deliver: async () => ({ status: "sent", route: "codex-exec", detail: "spawned", done: bgDone })
    }
  });
  supBg.lastDelivery = { mode: "cli" };
  t.after(() => supBg.stop?.());
  const codexThread = {
    key: "codex:bg-fail-1",
    kind: "codex",
    id: "bg-fail-1",
    title: "Background reply failure test",
    cwd: dirBg,
    agentStatus: "idle",
    live: false,
    meta: { source: "cli" }
  };
  supBg.lastThreads.set(codexThread.key, codexThread);
  supBg.knownThreads.set(codexThread.key, codexThread);
  const bgAsk = supBg.store.upsertQuestion({
    dedupeKey: "ask:codex:bg-fail-1:1",
    kind: "agent-ask",
    threadKey: codexThread.key,
    title: "Proceed with schema migration?",
    body: "Waiting for guidance",
    options: ["Proceed", "Hold"]
  });
  const bgHandler = createFleetRoute({ supervisor: supBg });
  const bgRes = await bgHandler(
    "POST",
    "/fleet/api/send",
    new URL("http://localhost/fleet/api/send"),
    async () => ({ threadKey: codexThread.key, message: "Proceed with dry run first", questionId: bgAsk.id })
  );
  assert.equal(bgRes.status, 200);
  assert.equal(supBg.store.question(bgAsk.id)?.status, "answered", "closes optimistically while background send runs");
  resolveBgDone(false);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(supBg.store.question(bgAsk.id)?.status, "open", "failed background delivery reopens the linked question");

  // 5. Offline-host HandoffQueue holds keep the linked question open instead of closing without recovery linkage.
  const dirOff = makeTempDir(t, "routes-send-offline-");
  const supOff = new FleetSupervisor({ dataDir: dirOff, enableWatcher: false });
  t.after(() => supOff.stop?.());
  const offAsk = supOff.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv.off:1",
    kind: "agent-ask",
    threadKey: "paseo:srv.off",
    title: "Deploy once host reconnects?",
    body: "Waiting",
    options: ["Proceed", "Hold"]
  });
  supOff.sendOwnerMessage = async () => ({
    delivery: {
      status: "queued",
      route: "paseo-send",
      handoffKey: "hk_offline_1",
      detail: "held: Paseo host srv is offline. Not delivered yet."
    }
  });
  const offHandler = createFleetRoute({ supervisor: supOff });
  const offRes = await offHandler(
    "POST",
    "/fleet/api/send",
    new URL("http://localhost/fleet/api/send"),
    async () => ({ threadKey: "paseo:srv.off", message: "Proceed", idempotencyKey: "idem_1", questionId: offAsk.id })
  );
  assert.equal(offRes.status, 200);
  assert.equal(supOff.store.question(offAsk.id)?.status, "open", "offline-host handoff hold keeps linked question open");
});
