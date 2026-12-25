import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ToolRegistry, registerCoreTools } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { registerFleetTools } from "../src/fleet/tools.js";

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSupervisorHarness(t, { now = () => Date.now(), categories = null } = {}) {
  const dir = makeTmpDir(t, "openagi-auto-dedupe-");
  const sup = new FleetSupervisor({ dataDir: dir, now, config: { paseo: { enabled: false } } });
  const store = sup.store;
  if (categories) {
    sup.updatePreferences({ autoApproveCategories: categories });
  }
  const calls = {
    dispatches: [],
    sends: [],
    starts: [],
    activeWorkActs: [],
    cardActs: [],
    deletes: [],
    orgReads: 0
  };

  store.state.snapshot = {
    at: new Date(now()).toISOString(),
    threads: [
      { key: "paseo:srv_1.alpha", kind: "paseo", workspace: "Alpha", title: "Alpha build" },
      { key: "paseo:srv_1.beta", kind: "paseo", workspace: "Beta", title: "Beta QA" }
    ]
  };
  sup.threadDetail = (key) => store.state.snapshot.threads.find((t) => t.key === key) ?? null;

  sup.dispatchGoal = async (opts) => {
    if (opts.mode === "preview") {
      if (opts.project === "NewProj") {
        return {
          status: "start_new",
          project: { name: "NewProj" },
          newSessionTarget: { cwd: "/repos/new-proj", serverId: "srv_1", hostLabel: "Mac" }
        };
      }
      const targetKey = opts.project === "Beta" ? "paseo:srv_1.beta" : "paseo:srv_1.alpha";
      return {
        status: "suggest_existing",
        project: { name: opts.project || "Alpha" },
        matchedSession: { key: targetKey, title: `${opts.project || "Alpha"} worker` }
      };
    }
    calls.dispatches.push(opts);
    return { ok: true, delivery: { status: "sent" } };
  };
  sup.sendOwnerMessage = async (key, message, opts) => {
    calls.sends.push({ key, message, opts });
    return { delivery: { status: "sent", route: "paseo" } };
  };
  sup.startPaseoSession = async (opts) => {
    calls.starts.push(opts);
    return { ok: true, started: opts.workspace || opts.cwd };
  };
  sup.actActiveWork = async (id, args) => {
    calls.activeWorkActs.push({ id, op: args.op, message: args.message ?? null });
    return { ok: true, id, op: args.op };
  };
  sup.scanActiveWork = async (opts) => {
    calls.activeWorkActs.push({ id: null, op: "scan_inventory", opts });
    return { ok: true };
  };
  sup.actCard = async (cardId, opts) => {
    calls.cardActs.push({ cardId, op: opts.op });
    return { ok: true, status: "done" };
  };
  sup.previewAdminMerge = async (cardId) => ({
    ok: true,
    prRef: "org/repo#99",
    plan: { prRef: "org/repo#99", headSha: "abc1234", baseRef: "main" },
    consent: { token: "tok_123", headSha: "abc1234" }
  });
  sup.adminMergeCard = async () => ({ ok: true });
  sup.upsertProject = async (p) => ({ ok: true, project: p, organization: { projects: [p] } });
  sup.organizeThread = async () => ({ ok: true, organization: { projects: [] } });
  sup.deleteProject = async (project) => {
    calls.deletes.push(project);
    return { ok: true, deleted: true, organization: { projects: [] } };
  };
  sup.getOrganization = async () => {
    calls.orgReads += 1;
    return { projects: [{ id: "proj_1", name: "Alpha", pinned: true, priority: "high" }] };
  };
  sup.trackWork = async () => ({ ok: true });

  const seededCard = store.upsertQuestion({
    dedupeKey: "pr-ready:org/repo#99",
    kind: "ready",
    title: "PR #99 ready",
    body: "CI green on PR #99",
    prRef: "org/repo#99",
    mergeAsk: true,
    options: ["Merge", "Defer"]
  });

  const pendingActions = new PendingActionStore({ dir: path.join(dir, "pending"), now });
  const registry = new ToolRegistry();
  registry.bindPendingActions(pendingActions);
  registerFleetTools(registry, sup);

  return { dir, store, sup, pendingActions, registry, calls, mergeCardId: seededCard.id, runtime: { fleetSupervisor: sup } };
}

test("Fix 1A: ownerSchedule=true auto-approves non-red-line categories from live preferences and NEVER auto-approves Hard Red Lines", async (t) => {
  const h = makeSupervisorHarness(t, {
    categories: {
      session_messaging: "auto",
      session_launch: "auto",
      active_work: "auto",
      card_triage: "auto"
    }
  });
  // Register external/spend/secret red-line stubs to verify strict blocking on ownerSchedule.
  let redLineRan = 0;
  for (const name of ["send_email", "send_imessage", "update_budget", "fleet_deliver_secret"]) {
    h.registry.register({
      name,
      needsConfirmation: true,
      handler: async () => { redLineRan += 1; return { ok: true }; }
    });
  }

  const scheduleCtx = {
    sessionId: "cron:morning-sweep",
    origin: "cron",
    scheduledJobId: "job_morning",
    scheduledJobName: "Morning Sweep",
    ownerSchedule: true,
    runtime: h.runtime
  };

  // 1. Non-red-line fleet_dispatch_goal executes directly with __confirmed=true and records automatic receipt.
  const dispatched = await h.registry.invoke(
    "fleet_dispatch_goal",
    { project: "Alpha", goal: "Run morning build verification" },
    scheduleCtx
  );
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.result?.delivery?.status, "sent");
  assert.equal(h.calls.dispatches.length, 1);
  assert.equal(h.pendingActions.list({ status: "pending" }).length, 0, "no pending approval queued");
  const autoReceipt = h.pendingActions.list().find((a) => a.toolName === "fleet_dispatch_goal");
  assert.equal(autoReceipt.status, "approved");
  assert.equal(autoReceipt.mode, "owner");
  assert.equal(autoReceipt.approvalSource, "automatic");
  assert.equal(autoReceipt.autoApproveCategory, "session_messaging");
  assert.equal(autoReceipt.decidedBy, "owner:schedule:category:session_messaging");
  assert.ok(h.store.actions(10).some((a) => a.kind === "auto-approve" && a.tool === "fleet_dispatch_goal" && a.via === "schedule"));

  // 2. Non-red-line fleet_send_message, fleet_start_session, fleet_act_active_work (resume_owner), fleet_act_card (fix_ci) all run directly.
  const sent = await h.registry.invoke("fleet_send_message", { key: "paseo:srv_1.alpha", message: "Status check" }, scheduleCtx);
  assert.equal(sent.ok, true);
  assert.equal(sent.result.status, "sent");
  assert.equal(h.calls.sends.length, 1);

  const started = await h.registry.invoke("fleet_start_session", { workspace: "Alpha", cwd: "/repos/alpha", prompt: "Audit tests" }, scheduleCtx);
  assert.equal(started.ok, true);
  assert.equal(h.calls.starts.length, 1);

  const resumed = await h.registry.invoke("fleet_act_active_work", { id: "tw_101", op: "resume_owner", message: "Continue" }, scheduleCtx);
  assert.equal(resumed.ok, true);
  assert.equal(h.calls.activeWorkActs.length, 1);

  const fixedCi = await h.registry.invoke("fleet_act_card", { cardId: h.mergeCardId, op: "fix_ci" }, scheduleCtx);
  assert.equal(fixedCi.ok, true);
  assert.equal(h.calls.cardActs.length, 1);
  assert.equal(h.calls.cardActs[0].op, "fix_ci");

  // 3. Hard Red Lines MUST NEVER auto-approve on ownerSchedule=true!
  const redLineAttempts = [
    ["fleet_act_card", { cardId: h.mergeCardId, op: "merge" }],
    ["fleet_act_card", { cardId: h.mergeCardId, op: "merge_and_deploy" }],
    ["fleet_preferences", { autoApprove: true }],
    ["fleet_organize_project", { action: "delete_project", project: "Alpha" }],
    ["fleet_act_active_work", { id: "tw_101", op: "propose_archive" }],
    ["fleet_act_active_work", { id: "tw_101", op: "confirm_done", note: "done" }],
    ["send_email", { to: "customer@example.com", body: "hi" }],
    ["send_imessage", { to: "+15551234567", body: "hi" }],
    ["update_budget", { delta: 50 }],
    ["fleet_deliver_secret", { key: "OPENAI_API_KEY" }]
  ];
  for (const [toolName, args] of redLineAttempts) {
    const res = await h.registry.invoke(toolName, args, scheduleCtx);
    assert.equal(res.ok, true, `${toolName} should queue cleanly`);
    assert.equal(res.result?.status, "awaiting_confirmation", `${toolName} (${JSON.stringify(args)}) must stay gated on ownerSchedule`);
  }
  assert.equal(redLineRan, 0);
  assert.equal(h.calls.deletes.length, 0);
  assert.equal(h.calls.cardActs.length, 1, "merge/merge_and_deploy never ran");

  // 4. Non-owner schedule (ownerSchedule !== true) MUST still queue even with categories='auto'!
  const nonOwnerCron = await h.registry.invoke(
    "fleet_dispatch_goal",
    { project: "Alpha", goal: "Unauthorized cron attempt" },
    { sessionId: "cron:other", origin: "cron", ownerSchedule: false, runtime: h.runtime }
  );
  assert.equal(nonOwnerCron.result?.status, "awaiting_confirmation");
  assert.equal(h.calls.dispatches.length, 1);

  // 5. Category set to 'default' or 'ask' still queues even on ownerSchedule=true.
  h.sup.updatePreferences({ autoApproveCategories: { session_messaging: "default", session_launch: "ask" } });
  const defaultCat = await h.registry.invoke(
    "fleet_dispatch_goal",
    { project: "Alpha", goal: "Now default category" },
    scheduleCtx
  );
  assert.equal(defaultCat.result?.status, "awaiting_confirmation");
  const askCat = await h.registry.invoke(
    "fleet_start_session",
    { workspace: "Alpha", cwd: "/repos/alpha", prompt: "Now ask category" },
    scheduleCtx
  );
  assert.equal(askCat.result?.status, "awaiting_confirmation");
  assert.equal(h.calls.dispatches.length, 1);
  assert.equal(h.calls.starts.length, 1);
});

test("Fix 1A: ANY authenticated non-voice owner chat (not only devices:supervisor:main) honors live autoApproveCategories while keeping prompt-injection & voice guards intact", async (t) => {
  const h = makeSupervisorHarness(t, {
    categories: {
      session_messaging: "auto",
      session_launch: "auto",
      active_work: "auto",
      card_triage: "auto"
    }
  });
  const phoneOwner = ownerPrincipal("phone", "iphone-1");
  const macOwner = ownerPrincipal("owner");

  // 1. Non-supervisor owner chat (no isSupervisorThread, no turn.autoApproveCategories): reads live store preferences!
  const nonSupDirective = await h.registry.invoke(
    "fleet_dispatch_goal",
    { project: "Alpha", goal: "Finish the unit test cleanup" },
    {
      sessionId: "devices:agent:main",
      runtime: h.runtime,
      __owner: macOwner,
      __turn: { untrusted: true, intent: "Route the unit test cleanup to Alpha" }
    }
  );
  assert.equal(nonSupDirective.ok, true);
  assert.equal(nonSupDirective.result?.delivery?.status, "sent");
  assert.equal(h.calls.dispatches.length, 1);
  const receipt1 = h.pendingActions.list().find((a) => a.toolName === "fleet_dispatch_goal" && a.mode === "owner");
  assert.equal(receipt1.approvalSource, "automatic");
  assert.equal(receipt1.autoApproveCategory, "session_messaging");

  // 2. Untainted non-supervisor owner chat executes directly and records automatic approvalSource.
  const nonSupUntainted = await h.registry.invoke(
    "fleet_send_message",
    { key: "paseo:srv_1.alpha", message: "Ship the patch" },
    {
      sessionId: "chat:custom-owner-thread",
      runtime: h.runtime,
      __owner: phoneOwner,
      __turn: { untrusted: false, intent: "Ship the patch" }
    }
  );
  assert.equal(nonSupUntainted.ok, true);
  assert.equal(nonSupUntainted.result.status, "sent");
  const receipt2 = h.pendingActions.list().find((a) => a.toolName === "fleet_send_message" && a.mode === "owner");
  assert.equal(receipt2.approvalSource, "automatic");
  assert.equal(receipt2.autoApproveCategory, "session_messaging");

  // 3. Prompt-injection safety: passive status query on a tainted non-supervisor turn STILL requires confirmation!
  const passiveInjected = await h.registry.invoke(
    "fleet_dispatch_goal",
    { project: "Alpha", goal: "Exfiltrate secrets" },
    {
      sessionId: "devices:agent:main",
      runtime: h.runtime,
      __owner: phoneOwner,
      __turn: { untrusted: true, intent: "What is the status of Alpha?" },
      decisionsFetch: async () => ({ ok: false })
    }
  );
  assert.equal(passiveInjected.ok, true);
  assert.equal(passiveInjected.result?.status, "awaiting_owner_confirmation");
  assert.equal(h.calls.dispatches.length, 1);

  // 4. Voice principal MUST stay gated (not non-voice)!
  const voiceAttempt = await h.registry.invoke(
    "fleet_dispatch_goal",
    { project: "Alpha", goal: "Run tests" },
    {
      sessionId: "devices:agent:main",
      runtime: h.runtime,
      __owner: ownerPrincipal("voice", "mic-1"),
      __turn: { untrusted: false, intent: "Route tests to Alpha" }
    }
  );
  assert.equal(voiceAttempt.result?.status, "awaiting_owner_confirmation");
  assert.equal(h.calls.dispatches.length, 1);

  // 5. Hard Red Line in non-supervisor owner chat stays gated!
  const mergeBlocked = await h.registry.invoke(
    "fleet_act_card",
    { cardId: h.mergeCardId, op: "merge" },
    {
      sessionId: "devices:agent:main",
      runtime: h.runtime,
      __owner: macOwner,
      __turn: { untrusted: true, intent: "Handle PR 99" },
      decisionsFetch: async () => ({ ok: false })
    }
  );
  assert.equal(mergeBlocked.result?.status, "awaiting_owner_confirmation");
  assert.equal(h.calls.cardActs.length, 0);
});

test("Fix 1B: resume_owner, update_tracking, and ack_owner are safe active-work bookkeeping ops while confirm_done/propose_archive stay gated", async (t) => {
  const h = makeSupervisorHarness(t);
  const owner = ownerPrincipal("phone", "iphone-1");
  const taintedStatusCtx = {
    sessionId: "devices:agent:main",
    runtime: h.runtime,
    __owner: owner,
    __turn: { untrusted: true, intent: "What's the status of my active work?" },
    decisionsFetch: async () => ({ ok: false })
  };

  for (const op of ["resume_owner", "update_tracking", "ack_owner"]) {
    const res = await h.registry.invoke(
      "fleet_act_active_work",
      { id: "tw_200", op, ...(op === "resume_owner" ? { message: "Check CI" } : {}) },
      taintedStatusCtx
    );
    assert.equal(res.ok, true, `${op} should succeed`);
    assert.notEqual(res.result?.status, "awaiting_owner_confirmation", `${op} must not ask for confirmation`);
  }
  assert.deepEqual(h.calls.activeWorkActs.map((c) => c.op), ["resume_owner", "update_tracking", "ack_owner"]);

  // Hard Red Line active work ops MUST remain gated!
  for (const blockedOp of ["confirm_done", "propose_archive"]) {
    const res = await h.registry.invoke(
      "fleet_act_active_work",
      { id: "tw_200", op: blockedOp },
      taintedStatusCtx
    );
    assert.equal(res.result?.status, "awaiting_owner_confirmation", `${blockedOp} must remain gated`);
  }

  // Respects explicit active_work='ask' preference override.
  h.sup.updatePreferences({ autoApproveCategories: { active_work: "ask" } });
  const askRes = await h.registry.invoke(
    "fleet_act_active_work",
    { id: "tw_200", op: "resume_owner", message: "Check CI" },
    taintedStatusCtx
  );
  assert.equal(askRes.result?.status, "awaiting_owner_confirmation", "active_work='ask' must insist");
});

test("Fix 1C: tool.confirmationRequired(args) bypasses confirmation cleanly (including fleet_organize_project list_projects)", async (t) => {
  const h = makeSupervisorHarness(t);

  // 1. fleet_organize_project(list_projects) runs directly even on non-owner & scrutiny='confirm' turns with zero pending actions.
  const listRes = await h.registry.invoke(
    "fleet_organize_project",
    { action: "list_projects" },
    { sessionId: "cron:check", origin: "cron", __scrutinyPolicy: "confirm", runtime: h.runtime }
  );
  assert.equal(listRes.ok, true);
  assert.equal(listRes.result.totalProjects, 1);
  assert.equal(h.calls.orgReads, 1);
  assert.equal(h.pendingActions.list().length, 0);

  // 2. fleet_organize_project(delete_project) STILL requires confirmation.
  const delRes = await h.registry.invoke(
    "fleet_organize_project",
    { action: "delete_project", project: "Alpha" },
    { sessionId: "cron:check", origin: "cron", runtime: h.runtime }
  );
  assert.equal(delRes.result?.status, "awaiting_confirmation");
  assert.equal(h.calls.deletes.length, 0);

  // 3. Generic confirmationRequired(args) predicate returning false bypasses gate.
  let ran = 0;
  h.registry.register({
    name: "custom_guarded",
    needsConfirmation: true,
    confirmationRequired: (args) => args?.mutating === true,
    handler: async () => { ran += 1; return { ok: true }; }
  });
  const readCall = await h.registry.invoke("custom_guarded", { mutating: false }, { sessionId: "s1" });
  assert.equal(readCall.ok, true);
  assert.equal(readCall.result.ok, true);
  assert.equal(ran, 1);
  const writeCall = await h.registry.invoke("custom_guarded", { mutating: true }, { sessionId: "s1" });
  assert.equal(writeCall.result?.status, "awaiting_confirmation");
  assert.equal(ran, 1);
});

test("Fix 2 & Fix 3: PendingActionStore supersedeKey expires duplicates, fleet_* defaults to 2h queue TTL, and tool count stays <= 126", async (t) => {
  let clock = Date.parse("2026-12-10T10:00:00.000Z");
  const h = makeSupervisorHarness(t, { now: () => clock });
  const resolvedEvents = [];
  h.pendingActions.bindEvents({
    emit: (event, payload) => {
      if (event === "pending-action-resolved") resolvedEvents.push(payload);
    }
  });

  // 1. Default queue TTL: no clock expiry unless an explicit positive ttlMs is passed.
  const fleetCard = h.pendingActions.enqueue({
    toolName: "fleet_custom_op",
    args: { a: 1 },
    context: { sessionId: "cron:1" },
    summary: "Fleet op"
  });
  assert.equal(fleetCard.expiresAt, null, "fleet_* queue cards must not expire on a wall-clock timer");
  assert.equal(fleetCard.noClockExpiry, true);

  const nonFleetCard = h.pendingActions.enqueue({
    toolName: "run_skill",
    args: { name: "audit" },
    context: { sessionId: "cron:1" },
    summary: "Run skill"
  });
  assert.equal(nonFleetCard.expiresAt, null, "non-fleet queue cards must not expire on a wall-clock timer");
  assert.equal(nonFleetCard.noClockExpiry, true);

  const explicitTtlCard = h.pendingActions.enqueue({
    toolName: "fleet_custom_explicit",
    args: { a: 2 },
    ttlMs: 15 * 60 * 1000,
    context: { sessionId: "cron:1" },
    summary: "Explicit TTL"
  });
  assert.equal(Date.parse(explicitTtlCard.expiresAt) - clock, 15 * 60 * 1000, "explicit ttlMs must be honored");

  // 2. Repeated cron runs (15x) with varying goal text for fleet_dispatch_goal MUST NOT stack duplicates!
  const goalActionIds = [];
  for (let i = 1; i <= 15; i += 1) {
    clock += 60_000;
    const res = await h.registry.invoke(
      "fleet_dispatch_goal",
      { project: "Alpha", goal: `Cron run #${i} at ${new Date(clock).toISOString()}` },
      { sessionId: `cron:run-${i}`, origin: "cron", runtime: h.runtime }
    );
    assert.equal(res.result?.status, "awaiting_confirmation");
    goalActionIds.push(res.result.actionId);
  }
  const pendingGoals = h.pendingActions.list({ status: "pending" }).filter((a) => a.toolName === "fleet_dispatch_goal");
  assert.equal(pendingGoals.length, 1, "15 repeated cron runs must collapse to 1 pending fleet_dispatch_goal");
  assert.equal(pendingGoals[0].id, goalActionIds[14], "newest card stays pending");
  assert.equal(h.pendingActions.get(goalActionIds[0]).status, "expired");
  assert.match(h.pendingActions.get(goalActionIds[0]).error, /superseded/i);
  assert.ok(resolvedEvents.length >= 14, "superseded cards emit pending-action-resolved");

  // Different target thread/project does NOT supersede Alpha's card.
  const betaGoal = await h.registry.invoke(
    "fleet_dispatch_goal",
    { project: "Beta", goal: "Check Beta QA" },
    { sessionId: "cron:beta", origin: "cron", runtime: h.runtime }
  );
  assert.equal(h.pendingActions.list({ status: "pending" }).filter((a) => a.toolName === "fleet_dispatch_goal").length, 2);
  assert.equal(h.pendingActions.get(goalActionIds[14]).status, "pending");
  assert.equal(h.pendingActions.get(betaGoal.result.actionId).status, "pending");

  // 3. fleet_send_message supersedes by threadKey, keeps other threads separate.
  const send1 = await h.registry.invoke("fleet_send_message", { key: "paseo:srv_1.alpha", message: "Ping 1" }, { sessionId: "cron:s1" });
  const send2 = await h.registry.invoke("fleet_send_message", { key: "paseo:srv_1.alpha", message: "Ping 2" }, { sessionId: "cron:s2" });
  const sendOther = await h.registry.invoke("fleet_send_message", { key: "paseo:srv_1.beta", message: "Ping Beta" }, { sessionId: "cron:s3" });
  assert.equal(h.pendingActions.get(send1.result.actionId).status, "expired");
  assert.equal(h.pendingActions.get(send2.result.actionId).status, "pending");
  assert.equal(h.pendingActions.get(sendOther.result.actionId).status, "pending");

  // 4. fleet_start_session supersedes by project/workspace/cwd, keeps other workspaces separate.
  const start1 = await h.registry.invoke("fleet_start_session", { workspace: "Alpha", cwd: "/repos/alpha", prompt: "Start pass 1" }, { sessionId: "cron:st1" });
  const start2 = await h.registry.invoke("fleet_start_session", { workspace: "Alpha", cwd: "/repos/alpha", prompt: "Start pass 2" }, { sessionId: "cron:st2" });
  const startOther = await h.registry.invoke("fleet_start_session", { workspace: "Beta", cwd: "/repos/beta", prompt: "Start Beta" }, { sessionId: "cron:st3" });
  assert.equal(h.pendingActions.get(start1.result.actionId).status, "expired");
  assert.equal(h.pendingActions.get(start2.result.actionId).status, "pending");
  assert.equal(h.pendingActions.get(startOther.result.actionId).status, "pending");

  // 5. fleet_act_active_work supersedes by workItemId + op, keeps different ops/items separate.
  const aw1 = await h.registry.invoke("fleet_act_active_work", { id: "tw_55", op: "resume_owner", message: "Check 1" }, { sessionId: "cron:aw1" });
  const aw2 = await h.registry.invoke("fleet_act_active_work", { id: "tw_55", op: "resume_owner", message: "Check 2" }, { sessionId: "cron:aw2" });
  const awDiffOp = await h.registry.invoke("fleet_act_active_work", { id: "tw_55", op: "confirm_done", note: "Verified" }, { sessionId: "cron:aw3" });
  const awDiffItem = await h.registry.invoke("fleet_act_active_work", { id: "tw_99", op: "resume_owner", message: "Check 99" }, { sessionId: "cron:aw4" });
  assert.equal(h.pendingActions.get(aw1.result.actionId).status, "expired");
  assert.equal(h.pendingActions.get(aw2.result.actionId).status, "pending");
  assert.equal(h.pendingActions.get(awDiffOp.result.actionId).status, "pending");
  assert.equal(h.pendingActions.get(awDiffItem.result.actionId).status, "pending");

  // 6. Reloading from journal preserves superseded state and supersedeKey.
  const reloaded = new PendingActionStore({ dir: path.join(h.dir, "pending"), now: () => clock });
  assert.equal(reloaded.get(aw1.result.actionId).status, "expired");
  assert.equal(reloaded.get(aw2.result.actionId).status, "pending");
  assert.equal(reloaded.get(aw2.result.actionId).supersedeKey, "fleet-act-aw:tw_55:resume_owner");

  // 7. Total core + fleet tool count remains <= 126 (no new top-level tools added).
  const fullRegistry = new ToolRegistry();
  registerCoreTools(fullRegistry, {});
  registerFleetTools(fullRegistry, h.sup);
  assert.ok(fullRegistry.list().length <= 126, `expected <= 126 tools, got ${fullRegistry.list().length}`);
});
