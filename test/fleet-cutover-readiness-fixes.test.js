import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildSupervisorCard, deriveCardProject, isInputSeekingActionLabel } from "../src/fleet/cards.js";
import { buildDecisionView } from "../src/fleet/decision-view.js";
import { REVIEW_SYSTEM_PROMPT } from "../src/fleet/review.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { CodingStore } from "../src/coding/store.js";
import { listCodingFleetThreads } from "../src/fleet/sources/coding.js";
import { buildFleetHierarchy, canonicalizeProjectName, isGarbageProjectName } from "../src/fleet/themes.js";
import { FleetSessionIndex } from "../src/fleet/session-index.js";
import { collectArchiveThreads } from "../src/fleet/search.js";

// ============================================================================
// Fix 1: Input-seeking / placeholder #needs-you actions & route guardrails
// ============================================================================

test("isInputSeekingActionLabel accurately classifies meta-verb placeholders vs concrete choices", () => {
  const placeholders = [
    "Choose a domain",
    "Choose target environment",
    "Pick a branch",
    "Select provider",
    "Name Studio owner",
    "name Studio owner",
    "Identify TikTok owner",
    "identify TikTok owner",
    "Provide API key",
    "provide API key",
    "Enter URL",
    "enter URL",
    "Specify target",
    "specify target",
    "Supply credentials",
    "Share staging link",
    "Tell me the owner",
    "Give rollout date",
    "Explain expected behavior",
    "Describe acceptance criteria",
    "Clarify scope",
    "Answer question",
    "Decide target domain"
  ];
  for (const label of placeholders) {
    assert.equal(isInputSeekingActionLabel(label), true, `expected placeholder label "${label}" to require input`);
  }

  const concrete = [
    "Approve both",
    "Approve merge",
    "Defer both",
    "Merge #11295",
    "Merge now",
    "Wait",
    "Wait for CI",
    "Hold",
    "Skip",
    "Yes",
    "No",
    "Enable in production",
    "Keep disabled",
    "Review #449",
    "Exclude mobile PRs",
    "Check PR",
    "Fix CI",
    "Retry",
    "Install on iPhone and Watch",
    "Open thread",
    "Open chat",
    "Fix iPhone issues",
    "Start desktop/web verification",
    "Close iPhone scope",
    "Authorize workaround",
    "Decide later",
    "Later",
    "Dismiss"
  ];
  for (const label of concrete) {
    assert.equal(isInputSeekingActionLabel(label), false, `expected concrete label "${label}" NOT to require input`);
  }
});

test("buildSupervisorCard and buildDecisionView attach requiresInput, inputPrompt, and inputPlaceholder on placeholder actions", () => {
  const question = {
    id: "fq_domain_1",
    kind: "agent-ask",
    status: "open",
    threadKey: "paseo:srv1.a1",
    title: "Choose custom domain for BuildBetter portal?",
    body: "DNS setup is blocked until you choose which custom domain should serve the customer portal.",
    askContext: "Need the exact domain hostname (e.g. portal.buildbetter.app) to generate TLS certs.",
    options: ["Choose a domain", "Name Studio owner", "Defer both"],
    createdAt: "2026-12-08T10:00:00.000Z"
  };

  const card = buildSupervisorCard(question, {
    now: Date.parse("2026-12-08T10:05:00.000Z")
  });

  assert.equal(card.primaryAction.op, "answer");
  assert.equal(card.primaryAction.requiresInput, true);
  assert.ok(card.primaryAction.inputPrompt && card.primaryAction.inputPrompt.length > 10);
  assert.match(card.primaryAction.inputPrompt, /domain/i);
  assert.equal(card.primaryAction.inputPlaceholder, "e.g. app.example.com");

  assert.equal(card.secondaryAction.op, "answer");
  assert.equal(card.secondaryAction.requiresInput, true);
  assert.equal(card.secondaryAction.inputPlaceholder, "Name or @handle…");

  const deferBtn = card.extraActions.find((a) => a.value === "Defer both");
  assert.ok(deferBtn, "Defer both should be in extraActions");
  assert.equal(deferBtn.requiresInput, undefined);

  // Also verify buildDecisionView annotates its options directly.
  const view = buildDecisionView({
    ctx: { decision: "Pick the hostname for the new portal." },
    options: ["Choose a domain", "Wait for CI"]
  });
  assert.equal(view.decision.options[0].requiresInput, true);
  assert.ok(view.decision.options[0].inputPrompt);
  assert.equal(view.decision.options[0].inputPlaceholder, "e.g. app.example.com");
  assert.equal(view.decision.options[1].requiresInput, undefined);
});

test("REVIEW_SYSTEM_PROMPT warns against emitting bare meta-verb placeholder buttons", () => {
  assert.match(REVIEW_SYSTEM_PROMPT, /Choose a domain/i);
  assert.match(REVIEW_SYSTEM_PROMPT, /concrete/i);
});

test("fleet routes reject bare placeholder labels with 400 custom_input_required while allowing concrete choices and replies", async () => {
  const answeredCalls = [];
  const actCalls = [];
  const openQuestion = {
    id: "fq_domain_route",
    kind: "agent-ask",
    status: "open",
    threadKey: "paseo:srv1.domain",
    title: "Custom domain for portal?",
    body: "Which hostname should serve the portal?",
    askContext: "Waiting for custom domain hostname.",
    options: ["Choose a domain", "Approve both", "Wait"],
    canReply: true,
    createdAt: "2026-12-08T10:00:00.000Z"
  };
  const card = buildSupervisorCard(openQuestion, { now: Date.parse("2026-12-08T10:05:00.000Z") });
  const suggestionQuestion = {
    id: "fq_sugg_1",
    kind: "suggestion",
    status: "open",
    title: "Which workflow should we automate?",
    body: "Clarify which workflow to target.",
    options: ["Answer question", "Review plan"],
    canReply: false
  };

  const supervisor = {
    getState: () => ({
      mode: "auto",
      questions: [openQuestion, suggestionQuestion],
      snoozedQuestions: [],
      cards: [card],
      actions: [],
      snapshot: { threads: [] }
    }),
    answerQuestion: async (id, answer, opts) => {
      answeredCalls.push({ id, answer, opts });
      return { question: { id, status: "answered", answer }, delivery: { status: "sent", detail: "ok" } };
    },
    replyQuestion: async (id, reply) => {
      answeredCalls.push({ id, reply });
      return { question: { id, status: "answered", answer: reply }, delivery: { status: "sent", detail: "ok" } };
    },
    actCard: async (id, payload) => {
      actCalls.push({ id, payload });
      return { ok: true, kind: payload.op === "reply" ? "reply" : "answer", status: "sent", delivery: { status: "sent", detail: "ok" } };
    }
  };
  const route = createFleetRoute({ supervisor });
  const post = (pathname, body) => route("POST", pathname, new URL(`http://localhost${pathname}`), async () => body);

  // 1. POST /fleet/api/questions/:id/answer with bare placeholder -> 400 custom_input_required
  const qAnsPlaceholder = await post("/fleet/api/questions/fq_domain_route/answer", { answer: "Choose a domain" });
  assert.equal(qAnsPlaceholder.status, 400);
  assert.equal(qAnsPlaceholder.body.ok, false);
  assert.equal(qAnsPlaceholder.body.code, "custom_input_required");
  assert.match(qAnsPlaceholder.body.error, /specific answer/i);
  assert.ok(qAnsPlaceholder.body.inputPrompt);
  assert.equal(answeredCalls.length, 0);

  // 2. POST /fleet/api/questions/:id with bare placeholder -> 400 custom_input_required
  const qPlaceholder = await post("/fleet/api/questions/fq_domain_route", { answer: "Choose a domain" });
  assert.equal(qPlaceholder.status, 400);
  assert.equal(qPlaceholder.body.code, "custom_input_required");
  assert.equal(answeredCalls.length, 0);

  // 3. POST /fleet/api/cards/:id/act with op="primary" (Choose a domain) -> 400 custom_input_required
  const cardPrimary = await post("/fleet/api/cards/fq_domain_route/act", { op: "primary" });
  assert.equal(cardPrimary.status, 400);
  assert.equal(cardPrimary.body.ok, false);
  assert.equal(cardPrimary.body.code, "custom_input_required");
  assert.ok(cardPrimary.body.inputPrompt);
  assert.equal(actCalls.length, 0);

  // 4. POST /fleet/api/cards/:id/act with op="answer", value="Choose a domain" -> 400 custom_input_required
  const cardAns = await post("/fleet/api/cards/fq_domain_route/act", { op: "answer", value: "Choose a domain" });
  assert.equal(cardAns.status, 400);
  assert.equal(cardAns.body.code, "custom_input_required");
  assert.equal(actCalls.length, 0);

  // 5. Suggestion "Answer question" without clarification -> 400 custom_input_required; WITH clarification -> 200
  const suggBlank = await post("/fleet/api/questions/fq_sugg_1/answer", { answer: "Answer question" });
  assert.equal(suggBlank.status, 400);
  assert.equal(suggBlank.body.code, "custom_input_required");
  const suggWithText = await post("/fleet/api/questions/fq_sugg_1/answer", { answer: "Answer question", clarification: "Automate weekly triage" });
  assert.equal(suggWithText.status, 200);
  assert.equal(answeredCalls.length, 1);

  // 6. Concrete choices & typed replies succeed normally
  const cardConcrete = await post("/fleet/api/cards/fq_domain_route/act", { op: "secondary" });
  assert.equal(cardConcrete.status, 200);
  const cardReply = await post("/fleet/api/cards/fq_domain_route/act", { op: "reply", value: "Use portal.buildbetter.app" });
  assert.equal(cardReply.status, 200);
  const qConcrete = await post("/fleet/api/questions/fq_domain_route/answer", { answer: "Wait" });
  assert.equal(qConcrete.status, 200);
  assert.equal(actCalls.length, 2);
});

// ============================================================================
// Fix 2: Canonical Project Tracking & Garbage Project Filtering
// ============================================================================

test("canonical project normalization unifies aliases/casing and rejects leaked chat titles", async (t) => {
  const garbageNames = [
    "[OpenAGI supervisor] Automatic provider failover: continuing",
    "Scope Segment and Amplitude",
    "Feedback portal & boards",
    "Provider connection checks",
    "Agent infrastructure — scaling"
  ];
  for (const name of garbageNames) {
    assert.equal(isGarbageProjectName(name), true, `expected "${name}" to be rejected as garbage project name`);
  }

  for (const valid of ["openAGI", "BuildBetter", "AI-SEO", "new-service", "acme/buildbetter", "Defense Chronicles", "Loopit"]) {
    assert.equal(isGarbageProjectName(valid), false, `expected "${valid}" to remain a valid project name`);
  }

  assert.equal(canonicalizeProjectName({ project: "openagi" }), "openAGI");
  assert.equal(canonicalizeProjectName({ project: "openAGI" }), "openAGI");
  assert.equal(canonicalizeProjectName({ project: "bbapp" }), "BuildBetter");
  assert.equal(canonicalizeProjectName({ project: "buildbetter" }), "BuildBetter");
  assert.equal(canonicalizeProjectName({ project: "ai-seo" }), "AI-SEO");
  assert.equal(canonicalizeProjectName({ project: "my-custom-repo" }), "my-custom-repo");
  assert.equal(
    canonicalizeProjectName({ project: "[OpenAGI supervisor] Automatic provider failover: continuing", cwd: "/home/dev/openagi" }),
    "openAGI"
  );
  assert.equal(
    canonicalizeProjectName({ project: "Scope Segment and Amplitude", repo: "buildbetter-app/buildbetter" }),
    "BuildBetter"
  );
  assert.equal(
    canonicalizeProjectName({ workspace: "Feedback portal & boards" }),
    "General"
  );

  // deriveCardProject unifies aliases & rejects garbage workspace strings
  assert.equal(deriveCardProject({ workspace: "openagi" }), "openAGI");
  assert.equal(deriveCardProject({ workspace: "bbapp" }), "BuildBetter");
  assert.equal(deriveCardProject({ repo: "buildbetter-app/buildbetter" }), "BuildBetter");
  assert.equal(deriveCardProject({ workspace: "Agent infrastructure — scaling", cwd: "/home/dev/openAGI" }), "openAGI");
  assert.equal(deriveCardProject({ workspace: "Provider connection checks" }), "general");

  // listCodingFleetThreads normalizes project/workspace and strips garbage displayNames
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-proj-norm-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = new CodingStore({ dataDir: tmp });
  t.after(() => store.close());

  const pOpenLower = store.upsertProject({ name: "openagi", repoSlug: "Spshulem/openAGI", rootPath: "/home/dev/openAGI" });
  const wsLeak = store.upsertWorkspace({
    projectId: pOpenLower.projectId,
    cwd: "/home/dev/openAGI",
    branch: "main",
    displayName: "[OpenAGI supervisor] Automatic provider failover: continuing"
  });
  store.createChat({
    projectId: pOpenLower.projectId,
    workspaceId: wsLeak.workspaceId,
    title: "Failover test",
    executionState: "direct_owned",
    provider: "codex"
  });

  const pBbapp = store.upsertProject({ name: "bbapp", repoSlug: null, rootPath: "/Users/dev/Dev/bbapp" });
  const wsBbapp = store.upsertWorkspace({
    projectId: pBbapp.projectId,
    cwd: "/Users/dev/Dev/bbapp",
    branch: "main",
    displayName: "bbapp"
  });
  store.createChat({
    projectId: pBbapp.projectId,
    workspaceId: wsBbapp.workspaceId,
    title: "BBApp work",
    executionState: "direct_owned",
    provider: "claude"
  });

  const pGarbageOnly = store.upsertProject({ name: "Scope Segment and Amplitude", repoSlug: null, rootPath: "/tmp" });
  const wsGarbageOnly = store.upsertWorkspace({
    projectId: pGarbageOnly.projectId,
    cwd: "/tmp",
    branch: "main",
    displayName: "Feedback portal & boards"
  });
  store.createChat({
    projectId: pGarbageOnly.projectId,
    workspaceId: wsGarbageOnly.workspaceId,
    title: "Scope chat",
    executionState: "direct_owned",
    provider: "claude"
  });

  const threads = listCodingFleetThreads(store);
  assert.equal(threads.length, 3);
  const byTitle = new Map(threads.map((th) => [th.title, th]));
  assert.equal(byTitle.get("Failover test").project, "openAGI");
  assert.equal(byTitle.get("Failover test").workspace, "openAGI");
  assert.equal(byTitle.get("BBApp work").project, "BuildBetter");
  assert.equal(byTitle.get("BBApp work").workspace, "BuildBetter");
  assert.equal(byTitle.get("Scope chat").project, "General");
  assert.equal(byTitle.get("Scope chat").workspace, "General");

  // buildFleetHierarchy collapses openagi/openAGI + bbapp/buildbetter and filters garbage top-level project names
  const knownThreads = new Map([
    ["paseo:s1.1", { key: "paseo:s1.1", kind: "paseo", title: "T1", workspace: "openagi", cwd: "/home/dev/openagi", agentStatus: "idle", lastActivityAt: "2026-12-08T10:00:00Z" }],
    ["paseo:s1.2", { key: "paseo:s1.2", kind: "paseo", title: "T2", workspace: "openAGI", cwd: "/home/dev/openAGI", agentStatus: "idle", lastActivityAt: "2026-12-08T10:01:00Z" }],
    ["paseo:s1.3", { key: "paseo:s1.3", kind: "paseo", title: "T3", workspace: "bbapp", cwd: "/Users/dev/Dev/bbapp", agentStatus: "idle", lastActivityAt: "2026-12-08T10:02:00Z" }],
    ["paseo:s1.4", { key: "paseo:s1.4", kind: "paseo", title: "T4", workspace: "buildbetter", repo: "buildbetter-app/buildbetter", agentStatus: "idle", lastActivityAt: "2026-12-08T10:03:00Z" }],
    ["paseo:s1.5", { key: "paseo:s1.5", kind: "paseo", title: "T5", workspace: "Agent infrastructure — scaling", agentStatus: "idle", lastActivityAt: "2026-12-08T10:04:00Z" }]
  ]);
  const mockSupervisor = {
    config: { paseo: { enabled: false } },
    knownThreads,
    lastThreads: knownThreads,
    getState: () => ({ cards: [], snapshot: { threads: [...knownThreads.values()] } }),
    store: { organization: () => ({ projects: [], threadAssignments: {} }) },
    noteSourceError: () => {}
  };
  const hierarchy = await buildFleetHierarchy(mockSupervisor, { limit: 40 });
  const names = hierarchy.projects.map((p) => p.name);
  assert.ok(names.includes("openAGI"), `expected openAGI in ${JSON.stringify(names)}`);
  assert.ok(names.includes("BuildBetter"), `expected BuildBetter in ${JSON.stringify(names)}`);
  assert.equal(names.filter((n) => n.toLowerCase() === "openagi").length, 1);
  assert.equal(names.filter((n) => ["bbapp", "buildbetter"].includes(n.toLowerCase())).length, 1);
  assert.equal(names.includes("Agent infrastructure — scaling"), false);
  assert.equal(hierarchy.projects.find((p) => p.name === "openAGI").counts.total, 2);
  assert.equal(hierarchy.projects.find((p) => p.name === "BuildBetter").counts.total, 2);
});

// ============================================================================
// Fix 3: Event-loop responsiveness in session-index.js and search.js
// ============================================================================

test("FleetSessionIndex yields to the event loop across batched indexThreads and refreshLocalTranscripts writes", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-yield-idx-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-yield-home-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const index = new FleetSessionIndex({ dir, forceHash: true });
  t.after(() => index.close());

  // 1. indexThreads with 80 threads must yield multiple times so concurrent timers/health checks run.
  const threads = Array.from({ length: 80 }, (_, i) => ({
    key: `paseo:srv.yield_${i}`,
    kind: "paseo",
    id: `yield_${i}`,
    title: `Batch thread ${i} for eventloop responsiveness`,
    repo: "Spshulem/openAGI",
    state: "idle",
    lastActivityAt: new Date(Date.UTC(2026, 11, 8, 10, 0, i)).toISOString(),
    lastAgentText: `Processed batch item ${i} cleanly.`
  }));

  let indexTicks = 0;
  let runningIndex = true;
  const pumpIndex = () => {
    if (!runningIndex) return;
    indexTicks += 1;
    setImmediate(pumpIndex);
  };
  setImmediate(pumpIndex);
  const idxRes = await index.indexThreads(threads, { embedBudget: 0 });
  runningIndex = false;

  assert.equal(idxRes.scanned, 80);
  assert.equal(idxRes.updated, 80);
  assert.ok(indexTicks >= 4, `expected event loop to yield >= 4 times during 80-thread indexThreads, got ${indexTicks}`);

  // 2. refreshLocalTranscripts with 35 local transcript files must yield between files & SQLite chunks.
  const claudeDir = path.join(home, ".claude", "projects", "-tmp-yield-proj");
  fs.mkdirSync(claudeDir, { recursive: true });
  for (let i = 0; i < 35; i += 1) {
    const sid = `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    fs.writeFileSync(
      path.join(claudeDir, `${sid}.jsonl`),
      [
        JSON.stringify({ type: "user", message: { content: `Investigate loopit_yield_probe_${i} performance` } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `Resolved loopit_yield_probe_${i} bottleneck.` }] } })
      ].join("\n") + "\n"
    );
  }

  let refreshTicks = 0;
  let runningRefresh = true;
  const pumpRefresh = () => {
    if (!runningRefresh) return;
    refreshTicks += 1;
    setImmediate(pumpRefresh);
  };
  setImmediate(pumpRefresh);
  const scanRes = await index.refreshLocalTranscripts({ homeDir: home, force: true, embedBudget: 0 });
  runningRefresh = false;

  assert.equal(scanRes.scanned, 35);
  assert.equal(scanRes.updated, 35);
  assert.ok(refreshTicks >= 10, `expected event loop to yield >= 10 times during 35-file refreshLocalTranscripts, got ${refreshTicks}`);

  // Verify indexed transcript is searchable via searchHybrid (including on-demand transcript_excerpt hydration!)
  const found = await index.searchHybrid("loopit_yield_probe_17", { limit: 5 });
  assert.equal(found.results.length >= 1, true);
  assert.match(found.results[0].snippet, /loopit_yield_probe_17/i);
});

test("collectArchiveThreads yields during Claude transcript scanning and supports fast-path skip + time budget", async (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-search-yield-"));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

  const claudeDir = path.join(fakeHome, ".claude", "projects", "-tmp-loopit");
  fs.mkdirSync(claudeDir, { recursive: true });
  for (let i = 0; i < 15; i += 1) {
    const sid = `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    fs.writeFileSync(
      path.join(claudeDir, `${sid}.jsonl`),
      JSON.stringify({
        type: "assistant",
        message: { content: i === 7 ? "Investigated Loopit call privacy token." : `Routine note ${i}` }
      }) + "\n"
    );
  }

  // 1. Normal scan yields to the event loop across files and finds the match.
  let ticks = 0;
  let active = true;
  const pump = () => {
    if (!active) return;
    ticks += 1;
    setImmediate(pump);
  };
  setImmediate(pump);
  const found = await collectArchiveThreads({ query: "Loopit", homeDir: fakeHome });
  active = false;
  assert.equal(found.size, 1);
  assert.ok(ticks >= 5, `expected collectArchiveThreads to yield >= 5 times while scanning 15 files, got ${ticks}`);

  // 2. skipRecentClaudeScan fast-path skips brute-force Claude JSONL scan cleanly.
  const skipped = await collectArchiveThreads({
    query: "Loopit",
    homeDir: fakeHome,
    skipRecentClaudeScan: true
  });
  assert.equal(skipped.size, 0);
});
