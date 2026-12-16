import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reviewProactiveUpdateWithAgent } from "../src/fleet/proactive-gate.js";
import {
  applyPreferencePatch,
  buildProgressivePreferenceCards,
  classifyQuestionSlice,
  defaultPreferences,
  normalizePreferences,
  recordPreferenceSignal,
  syncSliceStreaksFromDecisions
} from "../src/fleet/preferences.js";
import { MemorySystem, isAutomatedSelfPromptNoise } from "../src/memory-system.js";
import { FileBackedMemorySystem } from "../src/file-backed-memory-system.js";
import { MemoryCondenser } from "../src/memory-condenser.js";
import {
  intentCovers,
  isSupervisorActionableDirective,
  matchConfirmationWithRefinement,
  ownerPrincipal
} from "../src/owner-authority.js";
import { AgentHost } from "../src/agent-host.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { dispatchManagerGoal } from "../src/fleet/themes.js";

function makeTempDir(t, prefix = "openagi-pr1-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("proactive-gate preserves Markdown newlines and blank lines so headings never collapse into a single bold wall of text", async () => {
  const formattedDigest = [
    "## 4 decisions that need your call",
    "",
    "1. **Plaud — TestFlight release**",
    "   - **Goal:** Restore local iPhone recording uploads.",
    "   - **Verified status:** 0.4.1 is on hold; no build uploaded.",
    "   - **Decision:** Continue or hold?",
    "",
    "2. **Saved report reads — PR #10878**",
    "   - **Goal:** Fix saved report timeout.",
    "   - **Decision:** Wait for verification?"
  ].join("\n");

  const viaJudge = await reviewProactiveUpdateWithAgent({
    candidateText: formattedDigest,
    judgeFn: async ({ candidateText }) => {
      assert.ok(candidateText.includes("\n\n1. **Plaud"), "candidate passed to judge preserves Markdown newlines");
      return { send: true, reason: "actionable", message: formattedDigest };
    }
  });
  assert.equal(viaJudge.send, true);
  assert.ok(viaJudge.text.includes("## 4 decisions that need your call\n\n1. **Plaud"), "judge output preserves heading newline separation");
  assert.ok(viaJudge.text.includes("\n\n2. **Saved report reads"), "judge output preserves blank line between items");

  let capturedInput = "";
  const fakeProvider = {
    name: "openai",
    isConfigured: () => true,
    generate: async ({ input }) => {
      capturedInput = input;
      return { text: JSON.stringify({ send: true, reason: "clear digest", message: formattedDigest }) };
    }
  };
  const viaModel = await reviewProactiveUpdateWithAgent({
    candidateText: formattedDigest,
    preferences: { cadence: "balanced", checkinFormat: "Goal:\nVerified status:\nDecision:" },
    modelProvider: fakeProvider
  });
  assert.equal(viaModel.send, true);
  assert.ok(capturedInput.includes("## 4 decisions that need your call\n\n1. **Plaud"), "model input preserves newlines");
  assert.ok(viaModel.text.includes("## 4 decisions that need your call\n\n1. **Plaud"), "model output preserves Markdown newlines");
  assert.ok(viaModel.text.includes("\n   - **Goal:**") || viaModel.text.includes("\n- **Goal:**"), "bullet lines remain on separate lines");
});

test("checkinFormat preserves multi-line formatting templates in preferences", () => {
  const template = "Goal:\nJob to be done:\nVerified status:\nDecision:";
  const patched = applyPreferencePatch(defaultPreferences(), { checkinFormat: template });
  assert.equal(patched.checkinFormat, template);
  const reloaded = normalizePreferences(patched);
  assert.equal(reloaded.checkinFormat, template);
});

test("MemorySystem and MemoryCondenser retire polluted agent-pulse self-prompts without touching protected user memories", async (t) => {
  const dir = makeTempDir(t, "mem-noise-");
  const memory = new FileBackedMemorySystem({ dataDir: dir });

  // Simulate pre-existing polluted autopilot raw turns and a polluted condenser principle.
  const raw1 = memory.remember(
    {
      source: "agent-host",
      content: "Session autopilot:agent-pulse user asked: Agent autopilot pulse. Drain your queue and advance active goals.\nAgent replied: Queue empty.",
      tags: ["agent-turn", "autopilot", "main"]
    },
    { source: "agent-host", tier: "medium", strength: 0.7 }
  );
  const raw2 = memory.remember(
    {
      source: "autopilot",
      content: "Agent autopilot pulse. Drain your queue and advance active goals until their Definition of Done is genuinely met.",
      tags: ["signal", "general", "autopilot", "main"]
    },
    { source: "abi-runtime", tier: "medium", strength: 0.7 }
  );
  const pollutedPrinciple = memory.remember(
    {
      source: "condenser",
      kind: "principle",
      content: "Pattern across 3 notes: Agent autopilot pulse. Drain your queue and advance active goals until their Definition of Done is genuinely met.",
      tags: ["message", "autopilot", "main", "principle"]
    },
    { source: "condenser", tier: "long", strength: 0.8 }
  );
  // A protected user-authored memory mentioning autopilot pulse MUST survive.
  const protectedNote = memory.remember(
    {
      source: "owner",
      content: "Keep Agent autopilot pulse. Drain your queue cadence at 30 minutes.",
      tags: ["tool:remember", "owner-rule"],
      locked: true,
      metadata: { userAuthored: true, ownerRule: true }
    },
    { source: "owner", tier: "long", strength: 0.9, locked: true }
  );

  assert.equal(isAutomatedSelfPromptNoise(raw1), true);
  assert.equal(isAutomatedSelfPromptNoise(raw2), true);
  assert.equal(isAutomatedSelfPromptNoise(pollutedPrinciple), true);
  assert.equal(isAutomatedSelfPromptNoise(protectedNote), false);

  const condenser = new MemoryCondenser({ runtime: { memory }, minGroupSize: 2 });
  const result = await condenser.condense();
  assert.equal(result.selfPromptNoiseRetired, 3, "all three polluted self-prompt entries are retired");
  assert.equal(result.principles, 0, "self-prompt noise does not condense into new principles");
  assert.equal(memory.items.has(raw1.id), false);
  assert.equal(memory.items.has(raw2.id), false);
  assert.equal(memory.items.has(pollutedPrinciple.id), false);
  assert.equal(memory.items.has(protectedNote.id), true, "protected user memory is preserved");
});

test("classifyQuestionSlice and MemoryCondenser bridge routine CI/review agent-card approvals into Supervisor streaks while blocking Hard Red Lines", async (t) => {
  const dir = makeTempDir(t, "sup-mem-bridge-");
  const memory = new MemorySystem();
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    runtime: { memory },
    enableWatcher: false
  });
  t.after(() => supervisor.stop?.());

  // Non-merge CI fix agent-card now classifies into in_scope_test_fix.
  assert.equal(
    classifyQuestionSlice({
      kind: "agent-card",
      title: "Fix failing CI checks on PR #441",
      body: "Build failure in native-tests; rerun tests?",
      mergeAsk: false,
      risky: false
    }),
    "in_scope_test_fix"
  );
  // Hard Red Line / merge asks NEVER classify into any safe slice.
  assert.equal(
    classifyQuestionSlice({
      kind: "agent-card",
      title: "Fix CI and merge PR #441 into main",
      mergeAsk: true,
      risky: false
    }),
    null
  );
  assert.equal(
    classifyQuestionSlice({
      kind: "agent-card",
      title: "Deploy to production after tests pass",
      mergeAsk: false,
      risky: false
    }),
    null
  );

  // Record 3 consistent CI-fix owner decisions in memory (as answerQuestion does).
  for (let i = 0; i < 3; i += 1) {
    memory.remember(
      {
        source: "supervisor-decision",
        kind: "supervisor-decision",
        scope: "main",
        content: `Owner Supervisor decision (in_scope_test_fix) on openAGI: "Fix failing CI #${i}" -> "yes"`,
        tags: ["supervisor-decision", "in_scope_test_fix", "openagi"],
        metadata: {
          slice: "in_scope_test_fix",
          answer: "yes",
          affirmative: true,
          mergeAsk: false,
          risky: false,
          recordedAt: new Date(Date.now() - (3 - i) * 60_000).toISOString()
        }
      },
      { source: "supervisor-decision", tier: "medium" }
    );
  }

  // Also add a mergeAsk decision — must NEVER affect autoSlices or mergePolicy.
  memory.remember(
    {
      source: "supervisor-decision",
      kind: "supervisor-decision",
      scope: "main",
      content: `Owner Supervisor decision (ready) on openAGI: "Merge PR #400" -> "yes"`,
      tags: ["supervisor-decision", "ready", "openagi"],
      metadata: {
        slice: null,
        answer: "yes",
        affirmative: true,
        mergeAsk: true,
        risky: true,
        recordedAt: new Date().toISOString()
      }
    },
    { source: "supervisor-decision", tier: "medium" }
  );

  // Explicitly opt out to "ask" so we verify MemoryCondenser never silently flips an owner's "ask" slice back to "auto".
  supervisor.store.savePreferences(applyPreferencePatch(supervisor.store.preferences(), { autoSlices: { in_scope_test_fix: "ask" } }));
  const condenser = new MemoryCondenser({ runtime: { memory, fleetSupervisor: supervisor }, minGroupSize: 10 });
  const res = await condenser.condense();
  assert.deepEqual(res.supervisorSlicesSynced, [{ slice: "in_scope_test_fix", approvals: 3 }]);
  const prefs = supervisor.store.preferences();
  assert.equal(prefs.streaks.slices.in_scope_test_fix.approvals, 3);
  assert.equal(prefs.autoSlices.in_scope_test_fix, "ask", "never silently flips autoSlices without explicit opt-in");
  assert.equal(prefs.mergePolicy, "manual_confirm", "auto-merge stays strictly off");
  const cards = buildProgressivePreferenceCards(prefs);
  assert.equal(cards.some((c) => c.id === "pref:slice:in_scope_test_fix"), true, "graduation card surfaces after 3 consistent approvals");

  // A vetoed slice is NEVER re-incremented by syncSliceStreaksFromDecisions.
  const vetoedPrefs = applyPreferencePatch(prefs, { vetoSlice: "in_scope_test_fix" });
  const afterVeto = syncSliceStreaksFromDecisions(vetoedPrefs, [
    { slice: "in_scope_test_fix", answer: "yes", affirmative: true, at: new Date().toISOString() },
    { slice: "in_scope_test_fix", answer: "yes", affirmative: true, at: new Date().toISOString() },
    { slice: "in_scope_test_fix", answer: "yes", affirmative: true, at: new Date().toISOString() }
  ]);
  assert.equal(afterVeto.updatedSlices.length, 0, "vetoed slice stays blocked from re-graduating");
});

test("repeated dispatches to an archived owner keep one blocker without sending or creating another chat", async () => {
  const items = [];
  const targetKey = "paseo:srv.retired";
  const target = { key: targetKey, kind: "paseo", archived: true };
  const supervisor = {
    activeWork: { state: { items } },
    lastThreads: new Map([[targetKey, target]]),
    trackWork(input) {
      const item = input.id ? items.find(x => x.id === input.id) : { id: "w" + items.length };
      if (!input.id) items.push(item);
      return { item: Object.assign(item, input) };
    },
    sendOwnerMessage() { assert.fail("must not resend to archived owner"); }
  };
  for (const goal of ["Check the scorecard", "Check the scorecard", "Verify a different receipt"]) {
    const result = await dispatchManagerGoal(supervisor, { goal, project: "Ads", targetKey, mode: "execute" });
    assert.equal(result.status, "blocked");
    assert.equal(result.matchedSession.state, "archived");
  }
  assert.equal(items.length, 2);
  assert.match(items[0].nextAction, /active successor/);
});

test("dispatchManagerGoal inherits preferences.defaultPermittedNudges instead of hardcoding none", async () => {
  const trackedInputs = [];
  const supervisor = {
    store: {
      preferences: () => ({ defaultPermittedNudges: "resume_owner" })
    },
    lastThreads: new Map([["paseo:srv.sess1", { key: "paseo:srv.sess1", title: "Strict Metrics", workspace: "strictly", agentStatus: "idle" }]]),
    knownThreads: new Map(),
    trackWork: (input) => {
      trackedInputs.push(input);
      return { item: { id: "aw_1", ...input } };
    },
    sendOwnerMessage: async () => ({ delivery: { status: "sent", route: "paseo-send" } })
  };

  await dispatchManagerGoal(supervisor, {
    goal: "Fix Strictly Metrics TLS warning",
    project: "strictly",
    targetKey: "paseo:srv.sess1",
    mode: "execute"
  });
  assert.equal(trackedInputs.length, 1);
  assert.equal(trackedInputs[0].permittedNudges, "resume_owner");
});

test("natural collaborative owner directives ('can we fix it', 'we need to') pass while passive/interrogative phrases stay blocked", () => {
  for (const phrase of [
    "My dad is getting this when trying to load strictly metrics can we fix it",
    "could we fix CI on #441",
    "we need to update the branch",
    "let's fix the failing tests"
  ]) {
    assert.equal(isSupervisorActionableDirective(phrase), true, phrase);
  }
  for (const passive of [
    "what can we see?",
    "should we merge it?",
    "did we fix it?",
    "I don't think we should fix it",
    "I don't think we need to send a message to amman",
    "Do we need to start a new coding session?",
    "We need to start a new coding session?",
    "Why can we fix it?",
    "Would we send a message to amman?",
    "Not sure we need to send a message to amman",
    "what did codex say?",
    "can we check what happened?"
  ]) {
    assert.equal(isSupervisorActionableDirective(passive), false, passive);
  }
  assert.equal(intentCovers("I don't think we need to send a message to amman", "fleet_send_message"), false);
  assert.equal(intentCovers("Do we need to start a new coding session?", "fleet_start_session"), false);
  assert.equal(intentCovers("Can we send a message to amman?", "fleet_send_message"), true);
  assert.equal(intentCovers("We need to send a message to amman.", "fleet_send_message"), true);
});

test("matchConfirmationWithRefinement parses 'yes NN <refinement>' and rejects pure confirms, refusals, and multi-code strings", () => {
  assert.deepEqual(
    matchConfirmationWithRefinement("yes 11 but make sure its a workflow loop not hard coded"),
    { decision: "approve", code: "11", refinement: "but make sure its a workflow loop not hard coded" }
  );
  assert.deepEqual(
    matchConfirmationWithRefinement("approve 42, also run the swift tests"),
    { decision: "approve", code: "42", refinement: "also run the swift tests" }
  );
  // Pure confirms stay with matchConfirmations (null here).
  assert.equal(matchConfirmationWithRefinement("yes 11"), null);
  assert.equal(matchConfirmationWithRefinement("approve 11 please"), null);
  // Refusals and mixed multi-code strings are rejected.
  assert.equal(matchConfirmationWithRefinement("yes 11 actually no cancel"), null);
  assert.equal(matchConfirmationWithRefinement("yes 11 don't do it"), null);
  assert.equal(matchConfirmationWithRefinement("yes 11 no 12"), null);
});

test("AgentHost + ToolRegistry honor 'yes NN <refinement>' one-shot for bounded fleet tools without a second code, while keeping Hard Red Lines and voice strict", async (t) => {
  const dir = makeTempDir(t, "refined-confirm-");
  const memory = new MemorySystem();
  const pendingActions = new PendingActionStore({ dataDir: dir });
  const tools = new ToolRegistry();
  tools.pendingActions = pendingActions;
  const sentMessages = [];
  let mergeCalls = 0;

  tools.register({
    name: "fleet_send_message",
    description: "Send a message to a coding session",
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    inputSchema: { type: "object", properties: { threadKey: { type: "string" }, message: { type: "string" } } },
    handler: async (args) => {
      sentMessages.push(args);
      return { ok: true, delivered: true, message: args.message };
    }
  });
  tools.register({
    name: "fleet_act_card",
    description: "Act on a card",
    sideEffects: true,
    needsConfirmation: true,
    ownerConfirm: (args) => (args?.op === "merge" ? "merging requires explicit confirmation" : false),
    inputSchema: { type: "object", properties: { cardId: { type: "string" }, op: { type: "string" } } },
    handler: async (args) => {
      mergeCalls += 1;
      return { ok: true, op: args.op };
    }
  });

  const sessionId = "local:user:main";
  const runtime = {
    memory,
    pendingActions,
    tools,
    processSignal: () => ({ id: "out_1", scrutiny: { action: "act", score: 0.7, dimensions: { novelty: 0.5, risk: 0.2, repetition: 0.1 }, reasons: [] }, customContext: [] }),
    fleetSupervisor: {
      getState: () => ({
        enabled: true,
        mode: "auto",
        questions: [],
        cards: [],
        preferences: {
          autoApprove: true,
          autoApproveCategories: { session_messaging: "ask" },
          checkinFormat: "Goal:\nVerified status:\nDecision:"
        }
      })
    }
  };

  let turnCalls = 0;
  let mergeCode = "22";
  const provider = {
    name: "mock",
    model: "mock-1",
    isConfigured: () => true,
    generate: async ({ input, tools: offered, toolRegistry, context, turnContext }) => {
      turnCalls += 1;
      if (input.includes("yes 11")) {
        assert.ok(turnContext.includes("superseded without running unmodified"), "model receives refinement receipt");
        assert.ok(turnContext.includes("workflow loop"), "model receives owner refinement");
        const first = await toolRegistry.invoke(
          "fleet_send_message",
          { threadKey: "paseo:srv.a", message: "Implement as a workflow loop, not hard coded" },
          context
        );
        assert.equal(first.ok, true);
        assert.notEqual(first.result?.status, "awaiting_owner_confirmation", "refined tool executes immediately without a second code");
        // One-shot check: a second call to the same ask-gated tool in the same turn MUST require a code again!
        const second = await toolRegistry.invoke(
          "fleet_send_message",
          { threadKey: "paseo:srv.b", message: "Unrequested second send" },
          context
        );
        assert.equal(second.result?.status, "awaiting_owner_confirmation", "one-shot grant is consumed after first refined call");
        return { text: "Sent with workflow loop refinement.", provider: "mock", model: "mock-1", toolCalls: [] };
      }
      if (input.includes(`yes ${mergeCode}`)) {
        assert.ok(turnContext.includes("Hard Red Line"), "Hard Red Line card is not superseded by inline refinement");
        const attempt = await toolRegistry.invoke("fleet_act_card", { cardId: "card_merge", op: "merge" }, context);
        assert.equal(attempt.result?.status, "awaiting_owner_confirmation", "Hard Red Line still requires exact code");
        return { text: "Merge requires exact confirmation.", provider: "mock", model: "mock-1", toolCalls: [] };
      }
      return { text: "ok", provider: "mock", model: "mock-1", toolCalls: [] };
    }
  };

  const host = new AgentHost({ runtime, modelProvider: provider });
  // Queue a pending fleet_send_message card with confirmCode "11".
  const pendingSend = pendingActions.enqueue({
    toolName: "fleet_send_message",
    args: { threadKey: "paseo:srv.a", message: "Original brief" },
    summary: "Send Original brief to srv.a",
    mode: "chat",
    confirmCode: "11",
    context: { sessionId, channel: "local", from: "user", agentId: "main" },
    ownerIntent: "send this brief to srv.a"
  });
  const principal = ownerPrincipal("owner");

  // 1. Voice principal must NOT supersede or bypass with refinement text.
  const voicePrincipal = ownerPrincipal("voice");
  const voiceRes = await host.confirmSpokenWithRefinement(
    { decision: "approve", code: "11", refinement: "but make sure it is a loop" },
    { sessionId: "other:session", principal: voicePrincipal }
  );
  assert.equal(voiceRes, null, "cross-session confirmation refinement returns null");
  assert.equal(pendingActions.get(pendingSend.id).status, "pending");

  // 2. Typed non-voice owner turn in the same chat executes refined tool once without raising a second code!
  await host.handleMessage(
    { text: "yes 11 but make sure its a workflow loop not hard coded", sessionId, metadata: { thread: "supervisor" } },
    { principal }
  );
  assert.equal(pendingActions.get(pendingSend.id).status, "denied", "stale unmodified card 11 is superseded");
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0].message, /workflow loop/);

  // 3. Hard Red Line cards (merge AND argument-sensitive destructive ops like delete_project)
  // must NEVER be superseded or auto-approved by refinement text.
  const pendingMerge = pendingActions.enqueue({
    toolName: "fleet_act_card",
    args: { cardId: "card_merge", op: "merge" },
    summary: "Merge PR #441",
    mode: "chat",
    confirmCode: "22",
    context: { sessionId, channel: "local", from: "user", agentId: "main" },
    ownerIntent: "merge PR #441"
  });
  mergeCode = pendingMerge.confirmCode;
  await host.handleMessage(
    { text: `yes ${mergeCode} but squash commit message cleanly`, sessionId, metadata: { thread: "supervisor" } },
    { principal }
  );
  assert.equal(pendingActions.get(pendingMerge.id).status, "pending", "Hard Red Line card stays pending");
  assert.equal(mergeCalls, 0, "Hard Red Line merge never ran");

  const pendingDeleteProject = pendingActions.enqueue({
    toolName: "fleet_organize_project",
    args: { action: "delete_project", project: "openAGI" },
    summary: "Delete project openAGI",
    mode: "chat",
    confirmCode: "33",
    context: { sessionId, channel: "local", from: "user", agentId: "main" },
    ownerIntent: "delete project openAGI"
  });
  const deleteRefined = await host.confirmSpokenWithRefinement(
    { decision: "approve", code: pendingDeleteProject.confirmCode, refinement: "but keep logs" },
    { sessionId, principal }
  );
  assert.equal(deleteRefined?.status, "hard_red_line_requires_exact_code", "arg-level Hard Red Line delete_project is blocked");
  assert.equal(pendingActions.get(pendingDeleteProject.id).status, "pending");

  // 4. Autopilot/cron turns must NOT implicitly write raw self-prompts to MemorySystem.
  const beforeCount = memory.items.size;
  await host.handleMessage({
    text: "Agent autopilot pulse. Drain your queue and advance active goals.",
    channel: "autopilot",
    from: "autopilot",
    origin: "autopilot",
    sessionId: "autopilot:agent-pulse"
  });
  assert.equal(memory.items.size, beforeCount, "autopilot pulse turn does not pollute MemorySystem");
  assert.ok(turnCalls >= 3);
});

test("Codex PR #442 fixes: refined approval binds to exact target, chronological condensation respects newer 'no', and autoSlices run checkHardRedLine firewall", async (t) => {
  // 1. Target binding: refining pending send to session A must NEVER authorize messaging session B.
  const dir = makeTempDir(t, "codex-442-");
  const memory = new MemorySystem();
  const pendingActions = new PendingActionStore({ dataDir: dir });
  const tools = new ToolRegistry();
  tools.pendingActions = pendingActions;
  const deliveredTargets = [];
  tools.register({
    name: "fleet_send_message",
    description: "Send message",
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    inputSchema: { type: "object", properties: { threadKey: { type: "string" }, message: { type: "string" } } },
    handler: async (args) => {
      deliveredTargets.push(args.threadKey);
      return { ok: true };
    }
  });
  const sessionId = "local:user:bind-test";
  const runtime = {
    memory,
    pendingActions,
    tools,
    processSignal: () => ({ id: "out_b", scrutiny: { action: "act", score: 0.7, dimensions: { novelty: 0.5, risk: 0.2, repetition: 0.1 }, reasons: [] }, customContext: [] }),
    fleetSupervisor: {
      getState: () => ({
        enabled: true,
        mode: "auto",
        questions: [],
        cards: [],
        preferences: { autoApprove: true, autoApproveCategories: { session_messaging: "ask" } }
      })
    }
  };
  let wrongTargetStatus = null;
  let rightTargetStatus = null;
  const provider = {
    name: "mock",
    model: "mock-1",
    isConfigured: () => true,
    generate: async ({ toolRegistry, context }) => {
      const wrong = await toolRegistry.invoke(
        "fleet_send_message",
        { threadKey: "paseo:srv.session-b", message: "Hijacked message to session B" },
        context
      );
      wrongTargetStatus = wrong.result?.status ?? "executed";
      const right = await toolRegistry.invoke(
        "fleet_send_message",
        { threadKey: "paseo:srv.session-a", message: "Refined message to session A" },
        context
      );
      rightTargetStatus = right.result?.status ?? "executed";
      return { text: "done", provider: "mock", model: "mock-1", toolCalls: [] };
    }
  };
  const host = new AgentHost({ runtime, modelProvider: provider });
  pendingActions.enqueue({
    toolName: "fleet_send_message",
    args: { threadKey: "paseo:srv.session-a", message: "Original message" },
    summary: "Send to session A",
    mode: "chat",
    confirmCode: "55",
    context: { sessionId, channel: "local", from: "user", agentId: "main" },
    ownerIntent: "send to session A"
  });
  await host.handleMessage(
    { text: "yes 55 but add verification steps", sessionId, metadata: { thread: "supervisor" } },
    { principal: ownerPrincipal("owner") }
  );
  assert.equal(wrongTargetStatus, "awaiting_owner_confirmation", "refined approval to session A must block unrelated session B");
  assert.equal(rightTargetStatus, "executed", "refined approval still authorizes exact matching target session A");
  assert.deepEqual(deliveredTargets, ["paseo:srv.session-a"]);

  // 2. Chronological condensation: newer "no" in memory prevents older 3-approval precedent from restoring streak.
  const supDir = makeTempDir(t, "codex-442-streak-");
  const mem2 = new MemorySystem();
  const supervisor = new FleetSupervisor({ dataDir: supDir, runtime: { memory: mem2 }, enableWatcher: false });
  t.after(() => supervisor.stop?.());
  const oldIso = new Date(Date.now() - 3600_000).toISOString();
  const newerIso = new Date(Date.now() - 60_000).toISOString();
  supervisor.precedentMemory.state.precedents.push({
    id: "prec_old_ci",
    category: "in_scope_test_fix",
    patternSummary: "Fix failing CI tests on PR #100",
    ownerRule: "Owner answered yes",
    answer: "yes",
    approvalCount: 3,
    vetoCount: 0,
    builtIn: false,
    createdAt: oldIso,
    updatedAt: oldIso
  });
  mem2.remember(
    {
      source: "supervisor-decision",
      kind: "supervisor-decision",
      scope: "main",
      content: 'Owner Supervisor decision (in_scope_test_fix) on openAGI: "Fix failing CI" -> "no"',
      tags: ["supervisor-decision", "in_scope_test_fix"],
      metadata: {
        questionId: "fq_neg_1",
        slice: "in_scope_test_fix",
        answer: "no",
        affirmative: false,
        mergeAsk: false,
        risky: false,
        recordedAt: newerIso
      }
    },
    { source: "supervisor-decision", tier: "medium" }
  );
  const condenser = new MemoryCondenser({ runtime: { memory: mem2, fleetSupervisor: supervisor }, minGroupSize: 10 });
  const syncRes = condenser.syncSupervisorPolicyLearnings();
  assert.deepEqual(syncRes, [], "newer 'no' decision terminates older 3-approval precedent streak");
  assert.equal(supervisor.store.preferences().streaks?.slices?.in_scope_test_fix?.approvals ?? 0, 0);

  // 3. Hard-red-line firewall, snooze guard, remote-host guard, and positive control on autoSlices.
  const supDir2 = makeTempDir(t, "codex-442-redline-");
  const deliveries = [];
  const answerDeliveries = () => deliveries.filter((d) => d.playbook === "owner-answer");
  const supRedline = new FleetSupervisor({
    dataDir: supDir2,
    forceMode: "auto",
    deps: {
      executor: {
        deliver: async (payload) => {
          deliveries.push(payload);
          return { status: "sent", route: "paseo-send" };
        }
      }
    }
  });
  t.after(() => supRedline.stop?.());
  assert.equal(supRedline.mode, "auto", "regression supervisor is genuinely running in auto mode");
  supRedline.store.savePreferences(applyPreferencePatch(supRedline.store.preferences(), { autoSlices: { in_scope_test_fix: "auto" } }));
  const nowMs = Date.now();
  const thread = {
    key: "paseo:srv.pg",
    kind: "paseo",
    title: "DB test fix",
    agentStatus: "idle",
    live: true,
    meta: { app: "paseo", serverId: "srv", agentId: "pg", isLocalHost: true },
    lastAgentText: "May I run rm -rf /var/lib/postgresql before npm test?",
    lastAgentFull: "May I run rm -rf /var/lib/postgresql before npm test?"
  };
  await supRedline.act(
    [{
      action: "ask-user",
      threadKey: thread.key,
      playbook: null,
      question: {
        dedupeKey: "card:paseo:srv.pg:aq-rm-pg",
        kind: "agent-card",
        threadKey: thread.key,
        title: "May I run rm -rf /var/lib/postgresql before npm test?",
        body: "May I run rm -rf /var/lib/postgresql before npm test?",
        options: ["yes", "no"],
        meta: { app: "paseo", cardId: "aq-rm-pg", labels: ["yes", "no"] }
      }
    }],
    {
      mode: "auto",
      byKey: new Map([[thread.key, thread]]),
      manager: null,
      started: nowMs,
      config: supRedline.config,
      items: [{ thread }],
      skipReview: true
    }
  );
  assert.equal(answerDeliveries().length, 0, "checkHardRedLine blocks autoSlices from auto-answering destructive rm -rf agent-card");
  const openCard = supRedline.store.openQuestions().find((q) => /rm -rf/i.test(String(q.title || q.body || q.card || "")));
  assert.ok(openCard, "destructive delete card remains open for explicit owner decision");

  // 4. Remote-host ownership guard: autoSlices must NOT auto-answer remote Paseo sessions when manageRemoteHosts is off.
  const remoteThread = {
    key: "paseo:srv_remote.pg",
    kind: "paseo",
    title: "Remote unit tests",
    agentStatus: "idle",
    live: true,
    meta: { app: "paseo", serverId: "srv_remote", agentId: "pg", isLocalHost: false },
    lastAgentText: "Re-run failing unit tests in scope?",
    lastAgentFull: "Re-run failing unit tests in scope?"
  };
  await supRedline.act(
    [{
      action: "ask-user",
      threadKey: remoteThread.key,
      playbook: null,
      question: {
        dedupeKey: "card:paseo:srv_remote.pg:aq-test",
        kind: "agent-card",
        threadKey: remoteThread.key,
        title: "Re-run failing unit tests in scope?",
        body: "Unit test flake in test suite.",
        options: ["yes", "no"],
        meta: { app: "paseo", cardId: "aq-test", labels: ["yes", "no"] }
      }
    }],
    {
      mode: "auto",
      byKey: new Map([[remoteThread.key, remoteThread]]),
      manager: null,
      started: nowMs,
      config: { ...supRedline.config, paseo: { ...(supRedline.config?.paseo ?? {}), manageRemoteHosts: false } },
      items: [{ thread: remoteThread }],
      skipReview: true
    }
  );
  assert.equal(answerDeliveries().length, 0, "autoSlices never answers remote-owned Paseo sessions when manageRemoteHosts is false");

  // 4b. Snooze guard: an owner-snoozed safe CI agent-card must NOT be auto-answered before its snooze expires.
  const safeLocalThread = {
    key: "paseo:srv.safe",
    kind: "paseo",
    title: "Local unit tests",
    agentStatus: "idle",
    live: true,
    meta: { app: "paseo", serverId: "srv", agentId: "safe", isLocalHost: true },
    lastAgentText: "Unit test flake in test suite. Re-run failing unit tests in scope?",
    lastAgentFull: "Unit test flake in test suite. Re-run failing unit tests in scope?"
  };
  const snoozedQ = supRedline.store.upsertQuestion({
    dedupeKey: "card:paseo:srv.safe:aq-snoozed",
    kind: "agent-card",
    threadKey: safeLocalThread.key,
    title: "Re-run failing unit tests in scope?",
    body: "Unit test flake in test suite.",
    options: ["yes", "no"],
    meta: { app: "paseo", cardId: "aq-snoozed", labels: ["yes", "no"] }
  });
  supRedline.store.snoozeQuestion(snoozedQ.id, nowMs + 3600_000);
  await supRedline.act(
    [{
      action: "ask-user",
      threadKey: safeLocalThread.key,
      playbook: null,
      question: {
        dedupeKey: "card:paseo:srv.safe:aq-snoozed",
        kind: "agent-card",
        threadKey: safeLocalThread.key,
        title: "Re-run failing unit tests in scope?",
        body: "Unit test flake in test suite.",
        options: ["yes", "no"],
        meta: { app: "paseo", cardId: "aq-snoozed", labels: ["yes", "no"] }
      }
    }],
    {
      mode: "auto",
      byKey: new Map([[safeLocalThread.key, safeLocalThread]]),
      manager: null,
      started: nowMs,
      config: supRedline.config,
      items: [{ thread: safeLocalThread }],
      skipReview: true
    }
  );
  assert.equal(answerDeliveries().length, 0, "autoSlices respects active snooze on agent-card");

  // 4c. Positive control: a safe, local, un-snoozed CI agent-card DOES deliver through the injected executor!
  // (Every card here carries its own labels, as a real question card does:
  // the automatic rule only presses a button the agent itself offered.)
  await supRedline.act(
    [{
      action: "ask-user",
      threadKey: safeLocalThread.key,
      playbook: null,
      question: {
        dedupeKey: "card:paseo:srv.safe:aq-safe-ok",
        kind: "agent-card",
        threadKey: safeLocalThread.key,
        title: "Re-run failing unit tests in scope?",
        body: "Unit test flake in test suite.",
        options: ["yes", "no"],
        meta: { app: "paseo", cardId: "aq-safe-ok", labels: ["yes", "no"] }
      }
    }],
    {
      mode: "auto",
      byKey: new Map([[safeLocalThread.key, safeLocalThread]]),
      manager: null,
      started: nowMs,
      config: supRedline.config,
      items: [{ thread: safeLocalThread }],
      skipReview: true
    }
  );
  assert.equal(answerDeliveries().length, 1, "positive control confirms safe local un-snoozed agent-card delivers via autoSlices");
  assert.equal(supRedline.store.state.questions.find((q) => q.dedupeKey === "card:paseo:srv.safe:aq-safe-ok")?.status, "answered");

  // 5. Batch card refinement binding: captures cardIds/pinnedTargets and rejects unapproved extra cardIds.
  const pendingBatch = pendingActions.enqueue({
    toolName: "fleet_batch_cards",
    args: {
      op: "defer",
      cardIds: ["fq_1", "fq_2"],
      pinnedTargets: [{ cardId: "fq_1", op: "defer" }, { cardId: "fq_2", op: "defer" }]
    },
    summary: "Batch defer (2 cards)",
    mode: "chat",
    confirmCode: "77",
    context: { sessionId, channel: "local", from: "user", agentId: "main" },
    ownerIntent: "defer these 2 cards"
  });
  const batchRefined = await host.confirmSpokenWithRefinement(
    { decision: "approve", code: pendingBatch.confirmCode, refinement: "but skip fq_2" },
    { sessionId, principal: ownerPrincipal("owner") }
  );
  assert.equal(batchRefined?.status, "superseded_with_refinement", "safe batch cards action supports refinement");
  assert.deepEqual(batchRefined?.refinedTarget?.batchIds, ["fq_1", "fq_2"]);
  assert.equal(pendingActions.get(pendingBatch.id).status, "denied");

  // 6. Session-launch refinement binding binds symmetrically to serverId (host) and cwd.
  const { extractActionTargetBinding, matchesActionTargetBinding } = await import("../src/owner-authority.js");
  const launchBinding = extractActionTargetBinding("fleet_start_session", {
    serverId: "development",
    cwd: "/srv/app",
    prompt: "Original prompt"
  });
  assert.equal(
    matchesActionTargetBinding(launchBinding, "fleet_start_session", { serverId: "production", cwd: "/srv/app", prompt: "Hijacked" }),
    false,
    "changing serverId from development to production must fail target binding"
  );
  assert.equal(
    matchesActionTargetBinding(launchBinding, "fleet_start_session", { cwd: "/srv/app", prompt: "Dropped host" }),
    false,
    "dropping serverId must fail target binding"
  );
  assert.equal(
    matchesActionTargetBinding(launchBinding, "fleet_start_session", { serverId: "development", cwd: "/srv/app", prompt: "Refined prompt" }),
    true,
    "matching serverId and cwd passes target binding"
  );
  const caseBinding = extractActionTargetBinding("fleet_start_session", {
    serverId: "dev",
    cwd: "/srv/App",
    prompt: "Original"
  });
  assert.equal(
    matchesActionTargetBinding(caseBinding, "fleet_start_session", { serverId: "dev", cwd: "/srv/app", prompt: "Different case dir" }),
    false,
    "case-sensitive filesystem cwd binding rejects /srv/app when /srv/App was approved"
  );
  const wsOnlyBinding = extractActionTargetBinding("fleet_start_session", {
    workspace: "safe-repo",
    serverId: "dev",
    prompt: "Original"
  });
  assert.equal(
    matchesActionTargetBinding(wsOnlyBinding, "fleet_start_session", {
      workspace: "safe-repo",
      serverId: "dev",
      cwd: "/srv/other-repo",
      prompt: "Injected dir"
    }),
    false,
    "workspace-only grant rejects newly introduced cwd override"
  );

  // 7. Real OwnerPrecedentStore: approve x2, reject x1, approve x1 -> lifetime approvalCount=3
  //    MUST reconstruct individual timestamps so trailing streak stays 1 (no premature graduation).
  const supDir7 = makeTempDir(t, "codex-442-real-prec-");
  const mem7 = new MemorySystem();
  const sup7 = new FleetSupervisor({ dataDir: supDir7, runtime: { memory: mem7 }, enableWatcher: false });
  t.after(() => sup7.stop?.());
  const baseTs = Date.now() - 10 * 60_000;
  const routineQ = { kind: "agent-ask", title: "Fix failing CI tests on PR #200", body: "Unit test flake in suite" };
  sup7.precedentMemory.recordOwnerDecision({ question: routineQ, answer: "yes", at: new Date(baseTs + 1000).toISOString() });
  sup7.precedentMemory.recordOwnerDecision({ question: routineQ, answer: "yes", at: new Date(baseTs + 2000).toISOString() });
  sup7.precedentMemory.recordOwnerDecision({ question: routineQ, answer: "no", at: new Date(baseTs + 3000).toISOString() });
  const latestPrec = sup7.precedentMemory.recordOwnerDecision({ question: routineQ, answer: "yes", at: new Date(baseTs + 4000).toISOString() });
  assert.equal(latestPrec.approvalCount, 3, "lifetime affirmative precedent count reaches 3");
  assert.equal(latestPrec.approvalTimestamps.length, 3, "individual approval timestamps preserved");
  const cond7 = new MemoryCondenser({ runtime: { memory: mem7, fleetSupervisor: sup7 }, minGroupSize: 10 });
  await cond7.condense();
  const prefs7 = sup7.store.preferences();
  assert.equal(prefs7.streaks.slices.in_scope_test_fix.approvals, 1, "trailing streak after yes,yes,no,yes must be 1, not lifetime 3");
  assert.equal(
    buildProgressivePreferenceCards(prefs7).some((c) => c.id === "pref:slice:in_scope_test_fix"),
    false,
    "must not show graduation card after interrupted streak"
  );
  // Two more consecutive approvals AFTER the rejection DO reach a genuine trailing streak of 3.
  sup7.precedentMemory.recordOwnerDecision({ question: routineQ, answer: "yes", at: new Date(baseTs + 5000).toISOString() });
  sup7.precedentMemory.recordOwnerDecision({ question: routineQ, answer: "yes", at: new Date(baseTs + 6000).toISOString() });
  await cond7.condense();
  assert.equal(sup7.store.preferences().streaks.slices.in_scope_test_fix.approvals, 3, "genuine 3 trailing approvals after rejection reach streak 3");

  // 8. Repeated backfillFromFleetStore across restarts MUST deduplicate by question ID
  //    so 1 answered CI question never inflates into a 3-approval streak.
  const supDir8 = makeTempDir(t, "codex-442-backfill-dedupe-");
  const mem8 = new MemorySystem();
  const sup8 = new FleetSupervisor({ dataDir: supDir8, runtime: { memory: mem8 }, enableWatcher: false });
  t.after(() => sup8.stop?.());
  const answeredQ = sup8.store.upsertQuestion({
    dedupeKey: "ci:single-answered-question",
    kind: "agent-ask",
    threadKey: "paseo:srv.ci1",
    title: "Fix failing CI tests on PR #305",
    body: "Unit test flake in test suite.",
    options: ["yes", "no"]
  });
  // The owner's own answer: only those are backfilled as precedents.
  sup8.store.answerQuestion(answeredQ.id, "yes", { by: "owner" });
  for (let restart = 0; restart < 3; restart += 1) {
    const restarted = new FleetSupervisor({ dataDir: supDir8, runtime: { memory: mem8 }, enableWatcher: false });
    restarted.precedentMemory.list(); // triggers lazy backfillFromFleetStore
    const cond8 = new MemoryCondenser({ runtime: { memory: mem8, fleetSupervisor: restarted }, minGroupSize: 10 });
    await cond8.condense();
    restarted.stop?.();
  }
  const sup8Final = new FleetSupervisor({ dataDir: supDir8, runtime: { memory: mem8 }, enableWatcher: false });
  t.after(() => sup8Final.stop?.());
  const matchingPrecs = sup8Final.precedentMemory.list().filter((p) => !p.builtIn && /PR #305/.test(p.patternSummary));
  assert.equal(matchingPrecs.length, 1);
  assert.equal(matchingPrecs[0].approvalCount, 1, "replaying backfill across 3 restarts must keep approvalCount at 1");
  assert.equal(matchingPrecs[0].approvalTimestamps.length, 1, "replaying backfill across 3 restarts must keep 1 timestamp");
  assert.equal(sup8Final.store.preferences().streaks.slices.in_scope_test_fix.approvals, 1, "1 answered question across 3 restarts must not graduate to streak 3");

  // 9. Workspace-only refinement grant must reject newly introduced `fromThreadKey` and dropped `workspace`.
  assert.equal(
    matchesActionTargetBinding(wsOnlyBinding, "fleet_start_session", {
      serverId: "dev",
      fromThreadKey: "paseo:dev.other-agent",
      prompt: "Hijack via fromThreadKey"
    }),
    false,
    "workspace-only grant rejects newly introduced fromThreadKey even on matching serverId"
  );
  assert.equal(
    matchesActionTargetBinding(wsOnlyBinding, "fleet_start_session", {
      workspace: "safe-repo",
      serverId: "dev",
      fromThreadKey: "paseo:dev.other-agent",
      prompt: "Smuggled fromThreadKey alongside workspace"
    }),
    false,
    "workspace-only grant rejects smuggled fromThreadKey even when workspace is kept"
  );
  assert.equal(
    matchesActionTargetBinding(wsOnlyBinding, "fleet_start_session", {
      serverId: "dev",
      prompt: "Dropped workspace selector"
    }),
    false,
    "workspace-only grant rejects dropping the approved workspace selector"
  );
  assert.equal(
    matchesActionTargetBinding(wsOnlyBinding, "fleet_start_session", {
      workspace: "safe-repo",
      serverId: "dev",
      prompt: "Refined prompt in same workspace"
    }),
    true,
    "workspace-only grant still allows refined prompt with matching workspace and serverId"
  );

  // 10. fleet_act_active_work binds strictly to `id` (both assign_orphan and ID-only resume_owner).
  const assignBinding = extractActionTargetBinding("fleet_act_active_work", {
    op: "assign_orphan",
    id: "tw_A",
    targetKey: "paseo:dev.session"
  });
  assert.equal(
    matchesActionTargetBinding(assignBinding, "fleet_act_active_work", {
      op: "assign_orphan",
      id: "tw_B",
      targetKey: "paseo:dev.session"
    }),
    false,
    "assign_orphan refinement must reject switching Active Work item id from tw_A to tw_B"
  );
  assert.equal(
    matchesActionTargetBinding(assignBinding, "fleet_act_active_work", {
      op: "assign_orphan",
      id: "tw_A",
      targetKey: "paseo:dev.session",
      note: "refined"
    }),
    true,
    "assign_orphan refinement allows matching id and targetKey"
  );
  const resumeBinding = extractActionTargetBinding("fleet_act_active_work", {
    op: "resume_owner",
    id: "tw_A",
    message: "Original ping"
  });
  assert.equal(resumeBinding.hasTarget, true, "ID-only resume_owner binding hasTarget=true");
  assert.equal(
    matchesActionTargetBinding(resumeBinding, "fleet_act_active_work", {
      op: "resume_owner",
      id: "tw_A",
      message: "Refined ping"
    }),
    true,
    "ID-only resume_owner refinement passes for matching id"
  );
  assert.equal(
    matchesActionTargetBinding(resumeBinding, "fleet_act_active_work", {
      op: "resume_owner",
      id: "tw_B",
      message: "Wrong item"
    }),
    false,
    "ID-only resume_owner refinement rejects different id"
  );

  // 11. start_coding_agent excludes regenerated sessionId while binding workspaceId/codingNodeId/project/provider.
  const codingStartBinding = extractActionTargetBinding("start_coding_agent", {
    provider: "codex",
    workspaceId: "ws_openagi",
    project: "/home/dev/openAGI",
    codingNodeId: "node_mac_1",
    sessionId: "11111111-1111-4111-8111-111111111111",
    message: "Initial brief"
  });
  assert.equal(codingStartBinding.hasTarget, true);
  assert.equal(
    matchesActionTargetBinding(codingStartBinding, "start_coding_agent", {
      provider: "codex",
      workspaceId: "ws_openagi",
      project: "/home/dev/openAGI",
      codingNodeId: "node_mac_1",
      sessionId: "22222222-2222-4222-8222-222222222222",
      message: "Refined brief"
    }),
    true,
    "start_coding_agent refinement succeeds across newly generated sessionId when destination matches"
  );
  assert.equal(
    matchesActionTargetBinding(codingStartBinding, "start_coding_agent", {
      provider: "codex",
      workspaceId: "ws_other",
      project: "/home/dev/other",
      codingNodeId: "node_mac_1",
      sessionId: "33333333-3333-4333-8333-333333333333",
      message: "Hijacked workspace"
    }),
    false,
    "start_coding_agent refinement rejects different workspaceId"
  );
  assert.equal(
    matchesActionTargetBinding(codingStartBinding, "start_coding_agent", {
      provider: "codex",
      workspaceId: "ws_openagi",
      project: "/home/dev/openAGI",
      codingNodeId: "node_mac_2",
      sessionId: "44444444-4444-4444-8444-444444444444",
      message: "Hijacked node"
    }),
    false,
    "start_coding_agent refinement rejects different codingNodeId"
  );
  assert.equal(
    matchesActionTargetBinding(codingStartBinding, "start_coding_agent", {
      provider: "claude",
      workspaceId: "ws_openagi",
      project: "/home/dev/openAGI",
      codingNodeId: "node_mac_1",
      sessionId: "55555555-5555-4555-8555-555555555555",
      message: "Swapped provider"
    }),
    false,
    "start_coding_agent refinement rejects swapped provider"
  );
});
