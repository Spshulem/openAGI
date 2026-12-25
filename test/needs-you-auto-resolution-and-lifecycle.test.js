import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isSupervisorActionableDirective, ownerPrincipal } from "../src/owner-authority.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ToolRegistry } from "../src/tool-registry.js";
import {
  OwnerPrecedentStore,
  isSafeReadOnlyCommand,
  isSafeWorkspaceFileChange
} from "../src/fleet/precedent-memory.js";
import { createPaseoSource, paseoThread } from "../src/fleet/sources/paseo.js";
import { classifyThread } from "../src/fleet/classify.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { createDecisionsKeepAliveGate } from "../src/fleet/decisions-gate.js";
import { FleetStore } from "../src/fleet/store.js";
import { ActiveWorkManager } from "../src/fleet/active-work.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { reviewQuestions } from "../src/fleet/review.js";
import { reconcileOrphanedDecisions } from "../src/fleet/portfolio.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { buildSessionLifecycleAudit, classifySessionLifecycle } from "../src/fleet/session-lifecycle.js";

test("natural owner triage directives and non-destructive card dismiss never ask for spoken 'yes NN'", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yes-nn-fix-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(isSupervisorActionableDirective("43 things waitingf for me please do what you can on thsioe"), true);
  assert.equal(isSupervisorActionableDirective("clear finished notices"), true);
  assert.equal(isSupervisorActionableDirective("recheck the open PRs and archive done ones"), true);
  assert.equal(isSupervisorActionableDirective("what's going on?"), false, "passive status queries remain blocked on untrusted turns");

  const pendingActions = new PendingActionStore({ dir: path.join(dir, "pending") });
  const registry = new ToolRegistry();
  registry.bindPendingActions(pendingActions);
  let dismissedCard = null;
  let sentMsg = null;
  registry.register({
    name: "fleet_act_card",
    source: "fleet",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    handler: async (args) => { dismissedCard = args.cardId; return { ok: true }; }
  });
  registry.register({
    name: "fleet_send_message",
    source: "fleet",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    handler: async (args) => { sentMsg = args.message; return { ok: true }; }
  });

  const owner = ownerPrincipal("owner");
  // 1. Even on a tainted turn with a bare follow-up prompt, reversible card dismiss runs directly (no "yes NN").
  const dismissRes = await registry.invoke("fleet_act_card", { cardId: "fq_stale_371", op: "dismiss" }, {
    sessionId: "devices:supervisor:main",
    __owner: owner,
    __turn: { untrusted: true, intent: "yes 69", isSupervisorThread: true, supervisorAutoApprove: true }
  });
  assert.equal(dismissRes.ok, true);
  assert.equal(dismissRes.result?.status, undefined);
  assert.equal(dismissedCard, "fq_stale_371");

  // 2. Natural owner directive with typos executes fleet_send_message directly when supervisorAutoApprove is on.
  const sendRes = await registry.invoke("fleet_send_message", { key: "paseo:srv.1", message: "Recheck status" }, {
    sessionId: "devices:supervisor:main",
    __owner: owner,
    __turn: {
      untrusted: true,
      intent: "43 things waitingf for me please do what you can on thsioe",
      isSupervisorThread: true,
      supervisorAutoApprove: true
    }
  });
  assert.equal(sendRes.ok, true);
  assert.equal(sentMsg, "Recheck status");

  // 3. Preference mutations via fleet_act_card still require explicit intent/confirmation (never bypassed as bookkeeping).
  const prefRes = await registry.invoke("fleet_act_card", { cardId: "pref:autoApprove", op: "preference" }, {
    sessionId: "devices:supervisor:main",
    __owner: owner,
    __turn: { untrusted: true, intent: "what's new?", isSupervisorThread: true, supervisorAutoApprove: true }
  });
  assert.equal(prefRes.result?.status, "awaiting_owner_confirmation");

  // 4. Natural spoken audit + delegated follow-up executes routine fleet_send_message directly
  // without asking for "Say 'yes NN'", while Hard Red Lines (merge) still require confirmation.
  const delegatedIntent =
    "Can you do a complete audit of all active sessions, like the 150 sessions, it looks like? " +
    "And let's also look through all the ones waiting for me, and let's... " +
    "Any of them that you can take care of and move forward or which ones are still active, which ones still need me.";
  sentMsg = null;
  const delegatedSend = await registry.invoke("fleet_send_message", {
    key: "paseo:srv.zeroshot",
    message: "Check the Mac's receipt mismatch counts before patching.",
    queue: true
  }, {
    sessionId: "devices:supervisor:main",
    __owner: owner,
    __turn: {
      untrusted: true,
      intent: delegatedIntent,
      isSupervisorThread: true,
      supervisorAutoApprove: true,
      autoApproveCategories: { session_messaging: "auto", card_triage: "auto" }
    }
  });
  assert.equal(delegatedSend.ok, true);
  assert.equal(delegatedSend.result?.status, undefined);
  assert.equal(sentMsg, "Check the Mac's receipt mismatch counts before patching.");

  const mergeRes = await registry.invoke("fleet_act_card", { cardId: "fq_pr_111", op: "merge" }, {
    sessionId: "devices:supervisor:main",
    __owner: owner,
    __turn: {
      untrusted: true,
      intent: delegatedIntent,
      isSupervisorThread: true,
      supervisorAutoApprove: true,
      autoApproveCategories: { session_messaging: "auto", card_triage: "auto" }
    }
  });
  assert.equal(mergeRes.result?.status, "awaiting_owner_confirmation");

  // 5. Conditional/deferred approval and quoted directives still require explicit confirmation.
  for (const blockedIntent of [
    "Move them forward only if I approve",
    "Move them forward, but not yet",
    'What does "please do anything you can" mean?',
    "The ones you can handle are already being handled by Alice. I only need a status update."
  ]) {
    sentMsg = null;
    const blockedSend = await registry.invoke("fleet_send_message", {
      key: "paseo:srv.zeroshot",
      message: "Check the Mac's receipt mismatch counts before patching.",
      queue: true
    }, {
      sessionId: "devices:supervisor:main",
      __owner: owner,
      __turn: {
        untrusted: true,
        intent: blockedIntent,
        isSupervisorThread: true,
        supervisorAutoApprove: true,
        autoApproveCategories: { session_messaging: "auto", card_triage: "auto" }
      }
    });
    assert.equal(blockedSend.result?.status, "awaiting_owner_confirmation", blockedIntent);
    assert.equal(sentMsg, null, blockedIntent);
  }
});

test("PendingActionStore keeps un-TTL'd queue actions pending without clock expiry, while honoring explicit expiresAt", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pending-ttl-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const augMs = Date.parse("2026-08-16T06:20:41.000Z");
  const decMs = Date.parse("2026-12-04T19:30:00.000Z");

  // Un-TTL'd queue actions stay pending for live-state checks on approve;
  // only records with an explicit expiresAt in the past expire on the clock.
  fs.writeFileSync(path.join(dir, "snapshot.json"), JSON.stringify({
    version: 1,
    writtenAt: new Date(augMs).toISOString(),
    actions: [{
      id: "act_unttld",
      toolName: "start_computer_use_session",
      args: {},
      context: { sessionId: "autopilot:agent-pulse" },
      summary: "No-clock-expiry card",
      mode: "queue",
      status: "pending",
      createdAt: new Date(augMs).toISOString(),
      raisedAt: new Date(augMs).toISOString(),
      expiresAt: null
    }, {
      id: "act_explicit_ttl",
      toolName: "start_computer_use_session",
      args: {},
      context: { sessionId: "autopilot:agent-pulse" },
      summary: "Explicit TTL card",
      mode: "queue",
      status: "pending",
      createdAt: new Date(augMs).toISOString(),
      raisedAt: new Date(augMs).toISOString(),
      expiresAt: new Date(augMs + 60_000).toISOString()
    }]
  }));

  const store = new PendingActionStore({ dir, now: () => decMs });
  assert.equal(store.get("act_unttld")?.status, "pending");
  assert.equal(store.get("act_explicit_ttl")?.status, "expired");

  // Newly enqueued queue actions default to no clock expiry unless explicit ttlMs is given.
  const fresh = store.enqueue({ toolName: "start_computer_use_session", args: {}, context: {}, summary: "Fresh", mode: "queue" });
  assert.equal(fresh.expiresAt, null);
  assert.equal(fresh.noClockExpiry, true);
});

test("safe read-only multiline, git merge-base, kubectl get, and in-workspace CodexFileChange auto-approve while blocking Hard Red Lines", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prec-perm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Multiline read-only commands pass ONLY when every line is strictly read-only.
  assert.equal(isSafeReadOnlyCommand("rg -n \"foo\" src/\nsed -n '1,40p' README.md"), true);
  assert.equal(isSafeReadOnlyCommand("rg -n \"foo\" src/\nrm -rf /tmp/bad"), false);
  assert.equal(isSafeReadOnlyCommand("git merge-base HEAD origin/main && git describe --tags --abbrev=0"), true);
  assert.equal(isSafeReadOnlyCommand("kubectl -n prod get pods -o wide && kubectl logs deploy/api --tail 50"), true);
  assert.equal(isSafeReadOnlyCommand("kubectl --context production get configmap -n app-prod -o name | head -30"), true);
  assert.equal(isSafeReadOnlyCommand("kubectl cluster-info"), true);
  assert.equal(isSafeReadOnlyCommand("kubectl top pods -n app-prod"), true);
  assert.equal(isSafeReadOnlyCommand("kubectl cluster-info dump --output-directory=/tmp/cluster-dump"), false);
  assert.equal(isSafeReadOnlyCommand("kubectl -n prod get secret api-creds"), false);
  assert.equal(isSafeReadOnlyCommand("kubectl -n prod get secrets"), false);
  assert.equal(isSafeReadOnlyCommand("kubectl -n prod get all"), false);
  assert.equal(isSafeReadOnlyCommand("kubectl -n prod logs -f deploy/api"), false);
  assert.equal(isSafeReadOnlyCommand("kubectl -n prod delete pod api-123"), false);
  assert.equal(isSafeReadOnlyCommand("kubectl -n prod apply -f deploy.yaml"), false);
  assert.equal(isSafeReadOnlyCommand("command -v ci-verify || true; ls -l /home/dev/bin/ci-verify 2>/dev/null || true"), true);
  assert.equal(isSafeReadOnlyCommand("command rm -rf /tmp/foo"), false);
  assert.equal(isSafeReadOnlyCommand("git tag -a v0.0.99 -m release"), false);
  assert.equal(isSafeReadOnlyCommand("git tag --sort=refname v1.2.3"), false);
  assert.equal(isSafeReadOnlyCommand("git tag v1.2.3"), false);
  assert.equal(isSafeReadOnlyCommand("git tag"), true);
  assert.equal(isSafeReadOnlyCommand("git tag -l 'v0.0.*'"), true);
  assert.equal(isSafeReadOnlyCommand("git tag --list --sort=-v:refname 'v0.0.*'"), true);
  assert.equal(isSafeReadOnlyCommand("date -u +%Y-%m-%dT%H:%M:%SZ"), true);
  assert.equal(isSafeReadOnlyCommand("date -Iseconds"), true);
  assert.equal(isSafeReadOnlyCommand("date -s 20300101"), false);
  assert.equal(isSafeReadOnlyCommand("date --set='2030-01-01'"), false);
  assert.equal(isSafeReadOnlyCommand("date 010100002030"), false);

  // In-workspace file edits: safe docs/tests/worktree pass, sensitive/dotfile/escaping paths fail.
  const wtThread = { branch: "feat/check", meta: { paseoCwd: "/work/worktrees/app/feature-check" } };
  assert.equal(isSafeWorkspaceFileChange({ name: "CodexFileChange", filePath: "docs/verification/2026-12-04-check.md" }, wtThread), true);
  assert.equal(isSafeWorkspaceFileChange({ name: "CodexFileChange", filePath: "/work/worktrees/app/feature-check/src/foo.js" }, wtThread), true);
  assert.equal(isSafeWorkspaceFileChange({ name: "CodexFileChange", filePath: ".github/workflows/ci.yml" }, wtThread), false);
  assert.equal(isSafeWorkspaceFileChange({ name: "CodexFileChange", filePath: "docs/a.md", filePathTruncated: true }, wtThread), false);
  assert.equal(isSafeWorkspaceFileChange({ name: "CodexFileChange", filePath: ".env.production" }, wtThread), false);
  assert.equal(isSafeWorkspaceFileChange({ name: "CodexFileChange", filePath: "../../etc/passwd" }, wtThread), false);
  assert.equal(isSafeWorkspaceFileChange({ name: "CodexFileChange", filePath: "/etc/hosts" }, wtThread), false);

  const store = new OwnerPrecedentStore({ dir });
  // Read-only kubectl get inside a production-release session must NOT be falsely blocked by lastAgentText prose.
  const k8sMatch = await store.evaluateCandidate({
    question: { kind: "prompt", title: "Coordinate release: allow CodexBash?", body: "Run `kubectl get pods -n staging`", options: ["Allow", "Deny", "later"] },
    thread: {
      key: "paseo:srv.1",
      lastAgentText: "Preparing to deploy to production and release v2 after checking pod status.",
      meta: { pendingPermission: { name: "CodexBash", rawCommand: "kubectl get pods -n staging" } }
    }
  });
  assert.equal(k8sMatch.matched, true);
  assert.equal(k8sMatch.precedentId, "prec_readonly_bash");

  // Hard Red Line command (`gh pr merge 7`) stays strictly blocked!
  const mergeBlocked = await store.evaluateCandidate({
    question: { kind: "prompt", title: "Feature PR: allow CodexBash?", body: "Run `gh pr merge 7 --merge`", options: ["Allow", "Deny", "later"] },
    thread: {
      key: "paseo:srv.2",
      meta: { pendingPermission: { name: "CodexBash", rawCommand: "gh pr merge 7 --merge" } }
    }
  });
  assert.equal(mergeBlocked.matched, false);
  assert.equal(mergeBlocked.hardRedLine?.id, "pr_merge");

  // Safe CodexFileChange in docs/ auto-approves via prec_workspace_file_change.
  const docEditMatch = await store.evaluateCandidate({
    question: { kind: "prompt", title: "Docs update: allow CodexFileChange?", body: "Modify `docs/verification/2026-12-04-check.md`", options: ["Allow", "Deny", "later"] },
    thread: {
      key: "paseo:srv.3",
      meta: { paseoCwd: "/work/worktrees/app/feature-check", pendingPermission: { name: "CodexFileChange", filePath: "docs/verification/2026-12-04-check.md" } }
    }
  });
  assert.equal(docEditMatch.matched, true);
  assert.equal(docEditMatch.precedentId, "prec_workspace_file_change");
});

test("paseoThread detects mid-tool interruptions as aborted/stopped and decisions-gate receives initial_goal + interrupted_mid_work", async () => {
  const agent = {
    id: "09fca5b0-edb6-44a3-adc0-110902193d91",
    title: "Transcript pipeline gaps + open investigations",
    status: "closed",
    provider: "claude",
    cwd: "/work/webapp",
    updatedAt: "2026-11-30T06:56:16.044Z",
    lastUserMessageAt: "2026-11-30T05:46:51.826Z"
  };
  const entries = [
    { timestamp: "2026-11-30T04:48:33.000Z", item: { type: "user_message", text: "Investigate recording pipeline issues; summary update due Fri 4 Dec." } },
    { timestamp: "2026-11-30T05:46:51.826Z", item: { type: "user_message", text: "I'm logged in on the browser so you are unblocked." } },
    { timestamp: "2026-11-30T06:11:09.774Z", item: { type: "assistant_message", text: "Saving a note about the login path, since it unblocked this session." } },
    { timestamp: "2026-11-30T06:56:16.044Z", item: { type: "user_message", text: "[Request interrupted by user for tool use]" } }
  ];
  const thread = paseoThread(agent, "srv_local", entries, true, { sleepingActive: true });
  assert.equal(thread.agentStatus, "aborted");
  assert.equal(thread.meta.interruptedTool, true);
  assert.equal(thread.meta.abortReason, "interrupted");
  assert.match(thread.meta.firstUserText, /recording pipeline issues/);
  assert.match(thread.lastUserText, /logged in on the browser/, "interrupted marker must not overwrite owner's lastUserText");

  const config = resolveFleetConfig({});
  const classified = classifyThread(thread, { now: Date.parse("2026-11-30T08:00:00Z"), config });
  assert.equal(classified.state, "stopped");
  assert.equal(classified.reason, "turn interrupted mid-work");

  // Verify decisions-gate payload carries initial_goal and interrupted_mid_work.
  let capturedInput = null;
  const gate = createDecisionsKeepAliveGate({
    config: { decisions: { enabled: true, apiKey: "test-key" } },
    env: { OPENAI_API_KEY: "test-key" },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      capturedInput = typeof body.input === "string" ? JSON.parse(body.input) : body.input;
      return {
        ok: true,
        json: async () => ({
          answers: [
            { name: "c0_keep_alive", probability: 0.91 },
            { name: "c0_needs_owner", probability: 0.05 }
          ]
        })
      };
    }
  });
  const verdicts = await gate.evaluateBatch([{ thread, decision: { playbook: "idle-report", message: "Continue" }, classified }]);
  assert.equal(verdicts.get(thread.key)?.action, "send");
  assert.equal(capturedInput.candidates[0].interrupted_mid_work, true);
  assert.match(capturedInput.candidates[0].initial_goal, /recording pipeline issues/);

  // Verify createPaseoSource preserves rejected-tool interruptions before filtering tool events from cache.
  const rejectedAgent = {
    id: "tool-reject-1",
    title: "Tool rejection scan",
    status: "idle",
    provider: "claude",
    cwd: "/work/webapp",
    updatedAt: "2026-12-04T19:00:00.000Z",
    lastUserMessageAt: "2026-12-04T18:50:00.000Z"
  };
  const rejectedTimeline = [
    { timestamp: "2026-12-04T18:50:00.000Z", item: { type: "user_message", text: "Check deployment health" } },
    { timestamp: "2026-12-04T18:55:00.000Z", item: { type: "assistant_message", text: "Checking now." } },
    { timestamp: "2026-12-04T19:00:00.000Z", item: { type: "tool_result", status: "rejected", text: "Tool call rejected by user" } }
  ];
  const fakeFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_local" }, hosts: [] }) },
    agents: {
      list: async () => ({ entries: [{ agent: rejectedAgent }], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({
        timeline: { refetch: async () => ({ agent: rejectedAgent, entries: rejectedTimeline }) }
      })
    }
  });
  const listPaseo = createPaseoSource({ factory: fakeFactory });
  const scanned = await listPaseo(resolveFleetConfig({ OPENAGI_FLEET_PASEO: "1" }));
  assert.equal(scanned.length, 1);
  assert.equal(scanned[0].agentStatus, "aborted");
  assert.equal(scanned[0].meta.interruptedTool, true);
});

test("review.js allows closing stale idle-report cards on merged PRs and portfolio.js skips self/merged threads", async () => {
  const verdicts = await reviewQuestions({
    questions: [{
      id: "fq_merged_371",
      kind: "agent-ask",
      playbook: "idle-report",
      title: "website #371: Needs your decision",
      body: "Continue?",
      prRef: "acme/website#371",
      createdAt: "2026-12-04T19:42:22.443Z"
    }],
    contextFor: () => ({
      prs: [{ ref: "acme/website#371", state: "MERGED", mergedAt: "2026-12-03T12:00:00.000Z" }],
      threads: [{ key: "paseo:srv.1", lastAgentAt: "2026-12-03T11:55:00.000Z", lastUser: { at: "2026-12-03T11:00:00.000Z" } }]
    }),
    runModel: async () => ({
      reviews: [{
        id: "fq_merged_371",
        decision: "close",
        category: "stale",
        reason: "PR #371 merged on 2026-12-03 and no new work was asked afterwards."
      }]
    })
  });
  assert.equal(verdicts.find((v) => v.id === "fq_merged_371")?.decision, "close");

  // portfolio.js reconcileOrphanedDecisions must skip merged PR threads and self threads.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "portfolio-reconcile-"));
  try {
    let clockMs = Date.parse("2026-12-03T10:00:00Z");
    const store = new FleetStore({ dir: tmpDir, now: () => clockMs });
    store.state.snapshot = {
      threads: [
        {
          key: "paseo:srv.self",
          title: "Fleet Supervisor",
          state: "needs-human",
          lastAgentAt: "2026-12-04T19:00:00Z",
          pr: { ref: "acme/app#434", state: "MERGED", mergedAt: "2026-12-02T21:13:00Z" }
        },
        {
          key: "paseo:srv.merged",
          title: "Old feature",
          state: "needs-human",
          lastAgentAt: "2026-12-02T20:00:00Z",
          pr: { ref: "acme/app#434", state: "MERGED", mergedAt: "2026-12-02T21:13:00Z" }
        }
      ]
    };
    const res = reconcileOrphanedDecisions({ store, config: { selfSessionIds: ["paseo:srv.self"] } }, { now: Date.parse("2026-12-04T20:00:00Z") });
    assert.equal(res.surfaced.length, 0);

    // If owner returned to a previously failed-over source session AFTER the
    // failover timestamp and the agent asks a new question, reconcile MUST still surface it.
    store.recordProviderFailover("paseo:srv.resumed-src", {
      newKey: "paseo:srv.cont",
      failureSig: "sig"
    });
    clockMs = Date.parse("2026-12-04T20:00:00Z");
    store.state.snapshot = {
      threads: [
        {
          key: "paseo:srv.resumed-src",
          title: "Resumed source session",
          state: "needs-human",
          lastOwnerAt: "2026-12-04T12:00:00Z",
          lastAgentAt: "2026-12-04T12:05:00Z",
          lastAgentText: "Should I proceed with option A or B?"
        }
      ]
    };
    const resumedRes = reconcileOrphanedDecisions({ store, config: {} }, { now: clockMs });
    assert.equal(resumedRes.surfaced.length, 1, "resumed failed-over source session with post-failover owner message must surface new decisions");

    // When a terminal PR lacks mergedAt/closedAt, reconciliation must NOT suppress a fresh agent question.
    store.state.snapshot = {
      threads: [
        {
          key: "paseo:srv.unknown-close-ts",
          title: "Reused chat with unknown PR close time",
          state: "needs-human",
          lastAgentAt: "2026-12-04T19:00:00Z",
          lastAgentText: "Need your decision on next step.",
          pr: { ref: "acme/app#500", state: "MERGED", mergedAt: null, closedAt: null }
        }
      ]
    };
    const unknownTsRes = reconcileOrphanedDecisions({ store, config: {} }, { now: clockMs });
    assert.equal(unknownTsRes.surfaced.length, 1, "terminal PR without closure timestamp must not suppress unanswered decisions");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("dead failed-over source sessions never reopen limit cards after mute expiry", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-limit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-04T19:00:00.000Z");
  const config = resolveFleetConfig({ OPENAGI_FLEET_PASEO: "1", OPENAGI_FLEET_PASEO_ONLY: "1" }, { dir });
  const deadThread = {
    key: "paseo:srv.dead-claude",
    kind: "paseo",
    id: "dead-claude",
    title: "Web App #18",
    repo: "acme/web-app",
    agentStatus: "error",
    error: { kind: "model-limit", text: "claude-opus-5-5 unavailable" },
    lastActivityAt: "2026-12-03T19:51:00.000Z",
    lastUserAt: "2026-12-03T19:00:00.000Z",
    lastAgentAt: "2026-12-03T19:50:00.000Z",
    lastAgentText: "Stopped on unavailable model.",
    prRefs: [],
    meta: { serverId: "srv", provider: "claude", historyKnown: true }
  };
  const sup = new FleetSupervisor({
    config,
    now: () => nowMs,
    skip: { github: true, bb3: true, lb: true, storage: true },
    deps: {
      listPaseoThreads: async () => [deadThread],
      deliver: async () => ({ status: "sent", route: "paseo-send" })
    }
  });
  // Record an existing failover from 18h ago (12h mute already expired!) and an already-open stale limit card.
  sup.store.recordProviderFailover("paseo:srv.dead-claude", { newKey: "paseo:srv.live-codex", failureSig: "sig1", at: "2026-12-04T01:42:00.000Z" });
  const staleLimit = sup.store.upsertQuestion({
    dedupeKey: "limit:paseo:srv.dead-claude",
    kind: "limit",
    threadKey: "paseo:srv.dead-claude",
    title: "Web App #18: claude-opus-5-5 unavailable. Switch model?",
    body: "Switch model?",
    options: ["switched", "wait"]
  });
  assert.equal(staleLimit.status, "open");

  await sup.tick("test");
  assert.equal(sup.store.question(staleLimit.id)?.status, "resolved", "stale limit card on failed-over thread must auto-close");
  assert.equal(sup.store.openQuestions().filter((q) => q.kind === "limit").length, 0, "no new limit card may reopen for failed-over thread");
});

test("session lifecycle audit classifies every unarchived session with zero purgatory and respects standing_project tags", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lifecycle-audit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-04T20:00:00.000Z");
  const store = new FleetStore({ dir, now: () => nowMs });
  store.setSessionTag("paseo:srv.ongoing", "standing_project", { note: "Main OpenAGI coordinator chat" });
  store.recordProviderFailover("paseo:srv.dead-src", { newKey: "paseo:srv.live-cont", failureSig: "s1", at: "2026-12-04T02:00:00.000Z" });
  store.upsertQuestion({
    dedupeKey: "ask:paseo:srv.needs-me",
    kind: "agent-ask",
    threadKey: "paseo:srv.needs-me",
    title: "Choose OAuth scope",
    body: "Pick scope A or B",
    options: ["Scope A", "Scope B"]
  });

  const allDiscoveredThreads = new Map([
    ["paseo:srv.running", { key: "paseo:srv.running", title: "Active PR", agentStatus: "running", lastActivityAt: "2026-12-04T19:59:00Z", meta: { serverId: "srv" } }],
    ["paseo:srv.needs-me", { key: "paseo:srv.needs-me", title: "OAuth decision", agentStatus: "idle", lastActivityAt: "2026-12-04T18:00:00Z", meta: { serverId: "srv" } }],
    ["paseo:srv.ready-pr", { key: "paseo:srv.ready-pr", title: "Green PR", agentStatus: "idle", state: "ready-needs-human", pr: { ref: "org/repo#1", state: "OPEN", ci: { state: "SUCCESS" }, mergeable: "MERGEABLE", mergeState: "CLEAN", reviewDecision: "APPROVED", unresolvedThreads: 0 }, lastActivityAt: "2026-12-04T17:00:00Z", meta: { serverId: "srv" } }],
    ["paseo:srv.ongoing", { key: "paseo:srv.ongoing", title: "OpenAGI Ongoing Chat", agentStatus: "idle", lastActivityAt: "2026-11-15T10:00:00Z", meta: { serverId: "srv" } }],
    ["paseo:srv.interrupted", { key: "paseo:srv.interrupted", title: "Investigation thread", agentStatus: "aborted", lastActivityAt: "2026-12-02T10:00:00Z", meta: { serverId: "srv", interruptedTool: true } }],
    ["paseo:srv.dead-src", { key: "paseo:srv.dead-src", title: "Old Claude", agentStatus: "error", lastActivityAt: "2026-12-03T19:00:00Z", meta: { serverId: "srv" } }],
    ["paseo:srv.dormant-20d", { key: "paseo:srv.dormant-20d", title: "Old 20d sleeping chat", agentStatus: "idle", lastActivityAt: "2026-11-14T10:00:00Z", meta: { serverId: "srv", paseoClosed: true } }]
  ]);

  const audit = buildSessionLifecycleAudit({
    store,
    allDiscoveredThreads,
    knownThreads: new Map(),
    lastThreads: new Map(),
    lastPrReads: new Map(),
    lastPrs: new Map(),
    activeWork: { getActiveWork: () => ({ items: [] }) },
    config: {},
    now: () => nowMs
  });

  assert.equal(audit.totalUnarchived, 7);
  assert.equal(audit.purgatory, 0);
  assert.equal(audit.counts.active, 1);
  assert.equal(audit.counts.needs_you, 1);
  assert.equal(audit.counts.ready_to_merge, 1);
  assert.equal(audit.counts.standing_project, 1);
  assert.equal(audit.counts.stalled_needs_nudge, 1);
  assert.equal(audit.counts.ready_to_archive, 2);

  // Verify sessionTags persist across FleetStore reload!
  const reloadedStore = new FleetStore({ dir, now: () => nowMs });
  assert.equal(reloadedStore.sessionTagFor("paseo:srv.ongoing")?.tag, "standing_project");
  assert.equal(reloadedStore.sessionTagFor("paseo:srv.ongoing")?.note, "Main OpenAGI coordinator chat");

  // Verify standalone classifySessionLifecycle respects clearing a tag, Active Work `state`, and open draft PRs.
  store.setSessionTag("paseo:srv.ongoing", null);
  assert.equal(store.sessionTagFor("paseo:srv.ongoing"), null);
  const reclass = classifySessionLifecycle(allDiscoveredThreads.get("paseo:srv.ongoing"), { now: nowMs });
  assert.equal(reclass.status, "ready_to_archive");
  const dormantWithActiveGoal = classifySessionLifecycle(allDiscoveredThreads.get("paseo:srv.dormant-20d"), {
    activeGoal: { state: "active", outcomeVerified: false, goal: "Ship billing fix" },
    now: nowMs
  });
  assert.equal(dormantWithActiveGoal.status, "stalled_needs_nudge");
  const dormantWithDraftPr = classifySessionLifecycle(allDiscoveredThreads.get("paseo:srv.dormant-20d"), {
    pr: { ref: "acme/app#425", state: "OPEN", isDraft: true },
    now: nowMs
  });
  assert.equal(dormantWithDraftPr.status, "stalled_needs_nudge");
  assert.match(dormantWithDraftPr.reason, /open draft PR/i);

  // Open green PR with CHANGES_REQUESTED or unknown mergeability must NOT be ready_to_merge.
  const changesRequestedPr = classifySessionLifecycle(
    { key: "paseo:srv.cr", title: "PR with changes requested", agentStatus: "idle", lastActivityAt: "2026-12-04T19:00:00Z" },
    {
      pr: { ref: "acme/app#99", state: "OPEN", isDraft: false, ci: { state: "SUCCESS" }, mergeable: "MERGEABLE", mergeState: "BLOCKED", reviewDecision: "CHANGES_REQUESTED", unresolvedThreads: 0 },
      now: nowMs
    }
  );
  assert.equal(changesRequestedPr.status, "stalled_needs_nudge");
  assert.match(changesRequestedPr.reason, /changes requested/i);

  const cleanGreenPr = classifySessionLifecycle(
    { key: "paseo:srv.clean", title: "Ready green PR", agentStatus: "idle", lastActivityAt: "2026-12-04T19:00:00Z" },
    {
      pr: { ref: "acme/app#100", state: "OPEN", isDraft: false, ci: { state: "SUCCESS" }, mergeable: "MERGEABLE", mergeState: "CLEAN", reviewDecision: "APPROVED", unresolvedThreads: 0 },
      now: nowMs
    }
  );
  assert.equal(cleanGreenPr.status, "ready_to_merge");

  // Stale close-out verdict invalidated by newer user activity must NOT recommend archive!
  const closeoutStore = new FleetStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "closeout-reval-")), now: () => nowMs });
  t.after(() => fs.rmSync(closeoutStore.dir, { recursive: true, force: true }));
  closeoutStore.recordCloseoutRequest("paseo:srv.reused", {
    checklist: ["Uncommitted changes"],
    at: Date.parse("2026-12-04T15:00:00Z")
  });
  closeoutStore.recordCloseoutVerdict("paseo:srv.reused", {
    status: "ready_to_archive",
    repliedAt: "2026-12-04T15:05:00Z",
    replySnippet: "CLOSEOUT_STATUS: READY_TO_ARCHIVE",
    at: Date.parse("2026-12-04T15:05:00Z")
  });
  const reusedAfterCloseout = new Map([
    ["paseo:srv.reused", {
      key: "paseo:srv.reused",
      title: "Reused session after closeout",
      agentStatus: "idle",
      lastUserAt: "2026-12-04T18:00:00Z",
      lastAgentAt: "2026-12-04T18:10:00Z",
      lastActivityAt: "2026-12-04T18:10:00Z",
      meta: { serverId: "srv" }
    }]
  ]);
  const revalAudit = buildSessionLifecycleAudit({
    store: closeoutStore,
    allDiscoveredThreads: reusedAfterCloseout,
    knownThreads: new Map(),
    lastThreads: new Map(),
    lastPrReads: new Map(),
    lastPrs: new Map(),
    activeWork: { getActiveWork: () => ({ items: [] }) },
    config: {},
    now: () => nowMs
  });
  assert.equal(revalAudit.counts.ready_to_archive, 0, "new work after closeout must invalidate stored ready_to_archive verdict");
  assert.equal(revalAudit.counts.stalled_needs_nudge, 1);

  // Snoozed standing Active Work goal on a 20d dormant session must remain `standing_project`, never `ready_to_archive`!
  const awDir = fs.mkdtempSync(path.join(os.tmpdir(), "aw-snoozed-standing-"));
  t.after(() => fs.rmSync(awDir, { recursive: true, force: true }));
  const awStore = new FleetStore({ dir: awDir, now: () => nowMs });
  const aw = new ActiveWorkManager({ dir: awDir, store: awStore, now: () => nowMs });
  const standing = aw.trackWork({
    project: "Infra",
    kind: "standing",
    goal: "Keep disk usage healthy",
    threadKey: "paseo:srv.dormant-20d"
  });
  await aw.actOnWork(standing.item.id, { op: "snooze", snoozeHours: 24 });
  assert.equal(aw.getActiveWork({ limit: 50 }).items.length, 0, "default getActiveWork omits snoozed item");
  assert.equal(aw.getActiveWork({ includeSnoozed: true, limit: 50 }).items.length, 1, "includeSnoozed exposes snoozed standing item");
  const snoozedAudit = buildSessionLifecycleAudit({
    store: awStore,
    allDiscoveredThreads: new Map([["paseo:srv.dormant-20d", allDiscoveredThreads.get("paseo:srv.dormant-20d")]]),
    knownThreads: new Map(),
    lastThreads: new Map(),
    lastPrReads: new Map(),
    lastPrs: new Map(),
    activeWork: aw,
    config: {},
    now: () => nowMs
  });
  assert.equal(snoozedAudit.counts.standing_project, 1, "snoozed standing goal keeps dormant session in standing_project");
  assert.equal(snoozedAudit.counts.ready_to_archive, 0);

  // Dormant session with prRefs: [mergedRef, openDraftRef] or [mergedRef, unknownRef] must NOT recommend archive!
  const multiPrThread = {
    key: "paseo:srv.multi-pr",
    title: "Multi-PR session",
    agentStatus: "idle",
    lastActivityAt: "2026-11-10T10:00:00Z",
    prRefs: ["acme/app#10", "acme/app#11"],
    meta: { serverId: "srv", paseoClosed: true }
  };
  const multiPrAudit = buildSessionLifecycleAudit({
    store: awStore,
    allDiscoveredThreads: new Map([["paseo:srv.multi-pr", multiPrThread]]),
    knownThreads: new Map(),
    lastThreads: new Map(),
    lastPrReads: new Map([
      ["acme/app#10", { ref: "acme/app#10", state: "MERGED", mergedAt: "2026-11-10T12:00:00Z" }],
      ["acme/app#11", { ref: "acme/app#11", state: "OPEN", isDraft: true }]
    ]),
    lastPrs: new Map(),
    activeWork: { getActiveWork: () => ({ items: [] }) },
    config: {},
    now: () => nowMs
  });
  assert.equal(multiPrAudit.counts.ready_to_archive, 0, "secondary open draft PR blocks archive recommendation");
  assert.equal(multiPrAudit.counts.stalled_needs_nudge, 1);
  assert.equal(multiPrAudit.sessions[0]?.prRef, "acme/app#11");

  const unknownPrAudit = buildSessionLifecycleAudit({
    store: awStore,
    allDiscoveredThreads: new Map([["paseo:srv.multi-pr", multiPrThread]]),
    knownThreads: new Map(),
    lastThreads: new Map(),
    lastPrReads: new Map([
      ["acme/app#10", { ref: "acme/app#10", state: "MERGED", mergedAt: "2026-11-10T12:00:00Z" }]
    ]),
    lastPrs: new Map(),
    activeWork: { getActiveWork: () => ({ items: [] }) },
    config: {},
    now: () => nowMs
  });
  assert.equal(unknownPrAudit.counts.ready_to_archive, 0, "unverified secondary PR state blocks archive recommendation");
  assert.equal(unknownPrAudit.counts.stalled_needs_nudge, 1);

  // Over 200 tracked standing goals (up to 400 backing store capacity) must still protect dormant sessions!
  const bigAwDir = fs.mkdtempSync(path.join(os.tmpdir(), "aw-201-standing-"));
  t.after(() => fs.rmSync(bigAwDir, { recursive: true, force: true }));
  const bigAwStore = new FleetStore({ dir: bigAwDir, now: () => nowMs });
  const bigAw = new ActiveWorkManager({ dir: bigAwDir, store: bigAwStore, now: () => nowMs });
  for (let i = 0; i < 201; i += 1) {
    bigAw.state.items.push({
      id: `aw_standing_${i}`,
      kind: "standing",
      project: `Proj${i}`,
      goal: `Standing responsibility ${i}`,
      state: "active",
      outcomeVerified: false,
      archivedAt: null,
      owner: { threadKey: i === 200 ? "paseo:srv.dormant-20d" : `paseo:srv.other-${i}` }
    });
  }
  const bigAudit = buildSessionLifecycleAudit({
    store: bigAwStore,
    allDiscoveredThreads: new Map([["paseo:srv.dormant-20d", allDiscoveredThreads.get("paseo:srv.dormant-20d")]]),
    knownThreads: new Map(),
    lastThreads: new Map(),
    lastPrReads: new Map(),
    lastPrs: new Map(),
    activeWork: bigAw,
    config: {},
    now: () => nowMs
  });
  assert.equal(bigAudit.counts.standing_project, 1, "201st standing goal beyond 200-item presentation cap still protects dormant session");
  assert.equal(bigAudit.counts.ready_to_archive, 0);

  // Persisted partial lastPrReads (stripped of gates/unresolvedThreads/codexReview/qa) must NOT declare ready_to_merge.
  const partialStore = new FleetStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "partial-pr-")), now: () => nowMs });
  t.after(() => fs.rmSync(partialStore.dir, { recursive: true, force: true }));
  partialStore.state.lastPrReads = {
    "acme/app#777": {
      ref: "acme/app#777",
      state: "OPEN",
      isDraft: false,
      ci: { state: "SUCCESS" },
      mergeable: "MERGEABLE",
      mergeState: "CLEAN",
      reviewDecision: "APPROVED"
    }
  };
  const partialPrAudit = buildSessionLifecycleAudit({
    store: partialStore,
    allDiscoveredThreads: new Map([["paseo:srv.partial-pr", {
      key: "paseo:srv.partial-pr",
      title: "Dormant open PR after restart",
      agentStatus: "idle",
      lastActivityAt: "2026-11-10T10:00:00Z",
      prRefs: ["acme/app#777"],
      meta: { serverId: "srv", paseoClosed: true }
    }]]),
    knownThreads: new Map(),
    lastThreads: new Map(),
    lastPrReads: new Map(),
    lastPrs: new Map(),
    activeWork: { getActiveWork: () => ({ items: [] }) },
    config: {},
    now: () => nowMs
  });
  assert.equal(partialPrAudit.counts.ready_to_merge, 0, "persisted partial PR record must not claim ready_to_merge");
  assert.equal(partialPrAudit.counts.stalled_needs_nudge, 1);
});

test("history-unavailable sessions remain audit-pending and cannot become stuck nudges", () => {
  const result = classifySessionLifecycle({
    key: "paseo:srv.pending",
    excluded: "history-unavailable",
    agentStatus: "idle",
    meta: { historyKnown: false },
    lastActivityAt: "2020-01-01T00:00:00Z"
  });
  assert.deepEqual(result, {
    status: "audit_pending",
    reason: "timeline hydration pending; no automatic action",
    recommendedAction: "hydrate"
  });
});

test("Auto tick auto-approves already-open safe CodexBash prompts and filters passive wait-only cards", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-perm-tick-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-04T20:00:00.000Z");
  const config = resolveFleetConfig({ OPENAGI_FLEET_PASEO: "1", OPENAGI_FLEET_PASEO_ONLY: "1", OPENAGI_FLEET_MODE: "auto" }, { dir });
  const permThread = {
    key: "paseo:srv.k8s-check",
    kind: "paseo",
    id: "k8s-check",
    title: "Release check",
    repo: "acme/app",
    agentStatus: "waiting",
    lastActivityAt: "2026-12-04T19:55:00.000Z",
    lastUserAt: "2026-12-04T19:40:00.000Z",
    lastAgentAt: "2026-12-04T19:55:00.000Z",
    lastAgentText: "Checking pods before production release.",
    prRefs: [],
    meta: {
      serverId: "srv",
      provider: "codex",
      historyKnown: true,
      blockedOnOwner: true,
      pendingPermission: {
        id: "perm-123",
        kind: "tool",
        name: "CodexBash",
        title: "Run command: kubectl get pods -n app-prod",
        rawCommand: "kubectl --context production get pods -n app-prod -o name | head -30",
        command: "kubectl --context production get pods -n app-prod -o name | head -30",
        actions: [{ id: "allow", label: "Allow", behavior: "allow" }, { id: "deny", label: "Deny", behavior: "deny" }]
      }
    }
  };
  const deliveries = [];
  const sup = new FleetSupervisor({
    config,
    now: () => nowMs,
    skip: { github: true, bb3: true, lb: true, storage: true },
    deps: {
      listPaseoThreads: async () => [permThread]
    }
  });
  sup.executor.deliver = async (req) => {
    deliveries.push(req);
    return { status: "sent", route: "paseo-send" };
  };
  sup.setMode("auto");
  // Pre-seed an already-open prompt card (simulating a card opened before our fix)
  const existingPermQ = sup.store.upsertQuestion({
    dedupeKey: `prompt:${permThread.key}:perm-123`,
    kind: "prompt",
    threadKey: permThread.key,
    title: "Release check: allow CodexBash?",
    body: "Run `kubectl --context production get pods -n app-prod -o name | head -30`",
    options: ["Allow", "Deny", "later"],
    meta: { paseoPermissionId: "perm-123" }
  });
  // Also pre-seed a passive wait-only card with zero owner action.
  const passiveWait = sup.store.upsertQuestion({
    dedupeKey: "ask:paseo:srv.vendor-wait",
    kind: "agent-ask",
    threadKey: "paseo:srv.vendor-wait",
    title: "Workspace: wait for vendor support",
    body: "Vendor support hasn't replied yet.",
    options: ["wait for vendor support", "open thread"]
  });

  await sup.tick("test");
  assert.equal(sup.store.question(existingPermQ.id)?.status, "answered", "safe read-only kubectl prompt must auto-approve on Auto tick");
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].ownerChoice, "Allow");
  assert.equal(deliveries[0].expectedPermissionId, "perm-123");
  assert.equal(sup.store.question(passiveWait.id)?.status, "resolved", "passive wait-only card must auto-close");

  // Test HTTP routes `/fleet/api/sessions/lifecycle` and `/fleet/api/sessions/tag` end-to-end.
  const fleetRoute = createFleetRoute({ supervisor: sup, dataDir: dir });
  const tagRes = await fleetRoute(
    "POST",
    "/fleet/api/sessions/tag",
    new URL("http://localhost/fleet/api/sessions/tag"),
    async () => ({ key: permThread.key, tag: "standing_project", note: "Long-lived ops thread" })
  );
  assert.equal(tagRes.status, 200);
  assert.equal(tagRes.body?.tag?.tag, "standing_project");

  const auditRes = await fleetRoute(
    "GET",
    "/fleet/api/sessions/lifecycle",
    new URL("http://localhost/fleet/api/sessions/lifecycle?limit=20"),
    async () => null
  );
  assert.equal(auditRes.status, 200);
  assert.equal(auditRes.body?.purgatory, 0);
  assert.equal(auditRes.body?.totalUnarchived, 1);
  assert.equal(auditRes.body?.counts?.standing_project, 1);
});
