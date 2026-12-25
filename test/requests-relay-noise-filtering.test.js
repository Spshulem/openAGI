import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FleetSupervisor } from "../src/fleet/supervisor.js";
import {
  isNonSubstantiveCapturedNoise,
  isSubstantiveOwnerRequest,
  isSyntheticAgentDispatchNoise,
  RequestsLedgerStore
} from "../src/fleet/requests-ledger.js";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-relay-noise-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const NOW = Date.parse("2026-12-21T22:00:00.000Z");

test("noise filters reject agent relays, Paseo XML, skill prompts, Supervisor echoes, and shell pastes while preserving real requests", () => {
  const syntheticSamples = [
    "run its certificate after #12397's finishes. </agent-response> <paseo-message kind=\"agent-notification\" message-id=\"abc\">",
    "<chat-history-summary> Chat history from this Paseo conversation before switching from claude to codex.",
    "<command-name>/model</command-name> <command-message>model</command-message>",
    "<local-command-stdout>ok</local-command-stdout>",
    "Another Claude session sent a message: <cross-session-message from=\"uds:/run/user/1000/cc-socks/123.sock\">",
    "Orchestrator: #12406 merged as 445f59f58cf.",
    "From the orchestrator (1f4e962a): #12371 is merged as b1bcdd53.",
    "Coordinator: please rebase onto main.",
    "From W5 agent. W5 and W6 staging check: done.",
    "W5 report: the hidden Save and continue fix is PR #12515.",
    "W7: the deadline log line is added to #12523.",
    "W2/W5/W6 agent, please confirm staging web.",
    "Agent 9c383b3a-60d8-4c99-98ac-ac686b25d202 (BoB W7) errored.",
    "Could not observe child agent c0312733-1503-454b-a132-3cce37e5a8a8 on host srv_123.",
    "Read-only status check for Spencer (do not edit or merge).",
    "Read-only investigation for Spencer: check why the worker stalled.",
    "Read-only check only — DO NOT modify Integrate.co's workspace.",
    "Owner (Spencer) request: Supervisor chat is failing.",
    "Owner directive for Loopit: pause staging sends.",
    "Spencer approved a fresh read-only sign-in for BuildBetter.",
    "Spencer asked: \"Status of all of our ads?\"",
    "Continue Spencer's Slack Marketplace demo and resubmission prep.",
    "Continue the interrupted Loopit privacy-access task in this same session.",
    "New follow-up task (authorized by Spencer): Ship the KnowledgeSourceImportDialog fix.",
    "Base directory for this skill: /home/dev/buildbetter/.claude/skills/check-logs",
    "First read these files carefully before writing code: - `/tmp/bob_90pct_gap_scope.md`",
    "Read the file /home/dev/buildbetter/tmp/adversarial-reviews/prompt-codex.md and perform review.",
    "Reply with the word READY only.",
    "Run `/home/dev/bin/bb-merge-check --pr 11311`.",
    "Verify `pwd`, `git branch --show-current` (ensure you are on main).",
    "Check /tmp/w5w-cert3.log for the #12377 certificate.",
    "[BuildBot1 verifier — interim update] passing.",
    "[Image: source: /tmp/claude-1000/-home-dev-conductor-repos-bb-recorder/images/shot.png]",
    "Answers to your questions: Complete the Google passkey prompt.",
    "Ack. #12512 stays held.",
    "FIX IN #12521 (payload)",
    "Fix-main #12399 had to repair main after our merges.",
    "Fix 1/4 (invented company) is ready: #12409.",
    "#12371 (W6 member cards), rebased onto main.",
    "#12420 ready: head b0aa53fae40ec0b896d88837eef6a488b2c.",
    "#12517 updated with the no-report deep-dive fix.",
    "The no-queue fallback PR is ready for review: #12381.",
    "Send #12377 when its certificate passes.",
    "Push to `origin fix/qa-success-close-loop-releases-gaps`.",
    "merge the post-#10520 `origin/main` cleanly.",
    "shooby@Spencers-MacBook-Pro-4 ~ % grep -Fq 'AAAAC3Nza' ~/.ssh/authorized_keys",
    "You are the on-call monitor for a Linux build host, check queue depth.",
    "Confirm with 'gh pr view 123 -R acme/app' before closing.",
    "Start with mcp__demo_staging__readme, list_skills and summarize.",
    "Show the repository, skill name and useful content prompt.",
    "This is the migrated Codex automation \"Daily sales call digest\".",
    "You are an independent evaluator for repo-local AI-agent skill candidates.",
    "You are generating repo-local AI-agent skill proposals for acme/app."
  ];

  for (const sample of syntheticSamples) {
    assert.equal(isSyntheticAgentDispatchNoise(sample), true, `expected synthetic noise: ${sample}`);
    assert.equal(isNonSubstantiveCapturedNoise(sample), true, `expected captured noise: ${sample}`);
    assert.equal(isSubstantiveOwnerRequest({ id: "m1", role: "user", content: sample }), false, `expected non-substantive: ${sample}`);
  }

  const nonSubstantiveOnlySamples = [
    "Give me a concise live portfolio status brief (16 pinned, 28 running).",
    "yes 77, yes 70, yes 15",
    "continue",
    "sounds good"
  ];
  for (const sample of nonSubstantiveOnlySamples) {
    assert.equal(isNonSubstantiveCapturedNoise(sample), true, `expected non-substantive captured noise: ${sample}`);
  }

  const realSamples = [
    "Upload the sales video and record the external receipt.",
    "What's the status of the collection sharing stuff going to prod?",
    "/goal okay lets fix amplitude and get that to prod and write a final update to Juan",
    "Fix the upload validation bug.",
    "Check why the Strictly lead came through without a cell number and report back.",
    "For Paul's stuff, double check our latest app. I think we did a fix for this in our latest version.",
    "Is there a reason why I had to reauthenticate my Gmail today?"
  ];
  for (const sample of realSamples) {
    assert.equal(isSyntheticAgentDispatchNoise(sample), false, `false positive synthetic noise: ${sample}`);
    assert.equal(isNonSubstantiveCapturedNoise(sample), false, `false positive captured noise: ${sample}`);
    assert.equal(isSubstantiveOwnerRequest({ id: "m2", role: "user", content: sample }), true, `false negative real request: ${sample}`);
  }
});

test("RequestsLedgerStore purges captured synthetic relays and briefs even when new items are empty, preserving overridden rows", (t) => {
  const dataDir = tempDir(t);
  const store = new RequestsLedgerStore({ dataDir });
  const filePath = path.join(dataDir, "fleet", "requests-ledger.json");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const ts = new Date(NOW - 3600_000).toISOString();
  fs.writeFileSync(filePath, JSON.stringify({
    version: 1,
    retired: [],
    overrides: {
      req_keep_override: { status: "waiting_on_you", note: "Keep explicitly", updatedBy: "owner", updatedAt: ts }
    },
    captured: {
      req_orch: { id: "req_orch", summary: "Orchestrator: #12406 merged.", text: "Orchestrator: #12406 merged.", stage: "moving_forward", status: "moving_forward", createdAt: ts, updatedAt: ts },
      req_brief: { id: "req_brief", summary: "Give me a concise live portfolio status brief (16 pinned)", text: "Give me a concise live portfolio status brief (16 pinned)", stage: "moving_forward", status: "moving_forward", createdAt: ts, updatedAt: ts },
      req_confirm: { id: "req_confirm", summary: "yes 77, yes 70, yes 15", text: "yes 77, yes 70, yes 15", stage: "moving_forward", status: "retrying", createdAt: ts, updatedAt: ts },
      req_keep_override: { id: "req_keep_override", summary: "Orchestrator: keep me", text: "Orchestrator: keep me", stage: "waiting_on_you", status: "waiting_on_you", createdAt: ts, updatedAt: ts }
    }
  }, null, 2));

  const res = store.reconcile({ messages: [], now: NOW });
  assert.deepEqual(res.items.map((r) => r.id), ["req_keep_override"]);

  // Explicit empty recordCaptured() must also purge unoverridden noise from disk.
  store.recordCaptured([]);
  const onDisk = JSON.parse(fs.readFileSync(filePath, "utf8"));
  assert.deepEqual(Object.keys(onDisk.captured), ["req_keep_override"]);
});

test("rehydrated captured rows close stale >72h unthreaded zombies and answered status queries while keeping artifact & linked asks open", (t) => {
  const dataDir = tempDir(t);
  const store = new RequestsLedgerStore({ dataDir });
  const oldTs = new Date(NOW - 10 * 86_400_000).toISOString();
  const replyTs = new Date(NOW - 10 * 86_400_000 + 60_000).toISOString();

  store.recordCaptured([
    {
      id: "req_zombie",
      text: "Check the typography spacing on the dashboard footer.",
      summary: "Check the typography spacing on the dashboard footer.",
      stage: "moving_forward",
      status: "retrying",
      handoffConfirmed: false,
      createdAt: oldTs,
      updatedAt: oldTs,
      scopeUpdatedAt: oldTs
    },
    {
      id: "req_status_answered",
      text: "ads and seo update?",
      summary: "ads and seo update?",
      lastReply: "Here is the current ads and SEO summary as of Dec 10.",
      stage: "moving_forward",
      status: "moving_forward",
      handoffConfirmed: true,
      createdAt: oldTs,
      updatedAt: replyTs,
      scopeUpdatedAt: oldTs
    },
    {
      id: "req_artifact",
      text: "Upload the demo video and record the external receipt.",
      summary: "Upload the demo video and record the external receipt.",
      stage: "moving_forward",
      status: "moving_forward",
      handoffConfirmed: false,
      createdAt: oldTs,
      updatedAt: oldTs,
      scopeUpdatedAt: oldTs
    },
    {
      id: "req_linked",
      text: "Check the exporter cursor backlog.",
      summary: "Check the exporter cursor backlog.",
      threadKey: "paseo:host.export",
      stage: "moving_forward",
      status: "moving_forward",
      handoffConfirmed: true,
      createdAt: oldTs,
      updatedAt: oldTs,
      scopeUpdatedAt: oldTs
    }
  ]);

  const { items } = new RequestsLedgerStore({ dataDir }).reconcile({ messages: [], now: NOW });
  const byId = new Map(items.map((r) => [r.id, r]));

  assert.equal(byId.get("req_zombie").stage, "stalled");
  assert.equal(byId.get("req_zombie").closedBy, null);
  assert.ok(byId.get("req_zombie").receipt?.blocker?.what, "stalled request must name its blocker");

  assert.equal(byId.get("req_status_answered").stage, "done");
  assert.equal(byId.get("req_status_answered").closedBy, "auto_answered");

  assert.notEqual(byId.get("req_artifact").stage, "done");
  assert.notEqual(byId.get("req_linked").stage, "done");
});

test("coding-chat intake skips archived chats, filters relay turns, folds follow-ups, and splits new /goal turns", (t) => {
  const activeChat = "chat_01a00000-0000-7000-8000-000000000010";
  const archivedChat = "chat_01a00000-0000-7000-8000-000000000011";
  const activeEvents = [
    { eventId: "e1", type: "message", role: "user", text: "Help me set up Tailscale access to MacBook Pro 3.", ts: "2026-12-19T10:00:00.000Z" },
    { eventId: "e2", type: "message", role: "user", text: "Orchestrator: ignore this relay message.", ts: "2026-12-19T10:01:00.000Z" },
    { eventId: "e3", type: "message", role: "user", text: "Read-only check for Spencer: verify port 22.", ts: "2026-12-19T10:02:00.000Z" },
    { eventId: "e4", type: "message", role: "user", text: "Can you try again using my local IP address instead?", ts: "2026-12-19T10:03:00.000Z" },
    { eventId: "e5", type: "message", role: "user", text: "Now check whether Thunderbolt bridge is enabled too.", ts: "2026-12-19T10:04:00.000Z" },
    { eventId: "e6", type: "message", role: "user", text: "/goal Train the new supervisor routing model and benchmark it.", ts: "2026-12-19T10:10:00.000Z" }
  ];
  const archivedEvents = [
    { eventId: "a1", type: "message", role: "user", text: "Archived request that must not reappear.", ts: "2026-12-10T10:00:00.000Z" }
  ];
  const codingStore = {
    listAllChats: ({ includeArchived } = {}) => includeArchived
      ? [{ chatId: activeChat, lastSeq: 6 }, { chatId: archivedChat, lastSeq: 1, archived: true }]
      : [{ chatId: activeChat, lastSeq: 6 }],
    readAllEvents: (id) => id === activeChat ? activeEvents : archivedEvents
  };
  const supervisor = new FleetSupervisor({
    dataDir: tempDir(t),
    runtime: { codingStore },
    config: { paseo: { enabled: false } },
    deps: { getSupervisorChatMessages: () => [] }
  });

  const msgs = supervisor.getSupervisorChatMessages();
  assert.deepEqual(msgs.map((m) => m.id), ["e1", "e4", "e5", "e6"]);
  assert.equal(msgs[1].replyToMessageId, "e1");
  assert.equal(msgs[2].replyToMessageId, "e1");
  assert.equal(msgs[3].replyToMessageId, undefined);

  const ledger = supervisor.getRequests({ now: Date.parse("2026-12-19T12:00:00.000Z"), windowDays: 30 });
  assert.equal(ledger.items.length, 2);
  const tailscale = ledger.items.find((r) => /Tailscale/i.test(r.text));
  const goal = ledger.items.find((r) => /supervisor routing model/i.test(r.text));
  assert.ok(tailscale);
  assert.ok(goal);
  assert.ok(tailscale.turnCount >= 2);
});

test("expanded Codex review, coordinator, and PR-sweep noise filters reject remaining live patterns and avoid bogus post- PR refs", () => {
  const moreSynthetic = [
    "The following is the Codex agent history added since your last approval assessment. Continue the same review.",
    "New verification/merge task (authorized by Spencer): PR #12506 (`bugfix/fix-main-scout`).",
    "New desktop-app issue from Spencer (BB Recorder main desktop app). Three items, diagnose first.",
    "Read only; no edits, agents, network or staging calls. Inspect local source via git show origin/main.",
    "Read-only recovery task. Inspect the retained workspace.",
    "Read-only staging QA request from the BoB Canvas owner agent.",
    "Safe private recovery task. Inspect launch/areas/sales in this workspace.",
    "IMPORTANT from coordinator — do NOT skip browser QA or merge without real screenshot QA evidence.",
    "IMPORTANT — Codex finished `b37a04f` right after you queried GraphQL.",
    "Coordination only: I am verifying bb CLI onboarding against staging from main.",
    "Follow-up from agent 2d469261: please do not ship #12204 to TestFlight on its own.",
    "Release coordinator (273046e6): the staging verify for the Canvas merge failed.",
    "You are the PR sweep orchestrator for ALL open PRs in the buildbetter-app GitHub org.",
    "First read /home/dev/pr-sweep/BRIEF.md and follow it exactly.",
    "BoB list payload: PR #12521 is ready for your checks.",
    "W7 (BoB sets up every product area): current staging QA status.",
    "Run only your /v3/rest/bob/thread/queue and web /bob tray smoke checks.",
    "Check CI result for TitansRTS PR #3 run 50748710680 (background task bolwap8so) and write the final sweep.",
    "Review path: <Fast Path | Owner Review, per docs/processes/review-operating-agreement.md>",
    "Update/add tests in packages/domain/knowledge-source and real-Postgres packages/domain/knowledge.",
    "merge post-#10520 origin/main into fix/qa-success-close-loop-releases-gaps.",
    "Fix: PR #12271, https://github.com/buildbetter-app/buildbetter/pull/12271",
    "Yes, this session cut staging/v1.348.0-rc.0 (sales-12257-12268-12269).",
    "Goal (from Spencer, owner, 2026-12-16, about the BoB mobile app): approval cards read as alarming.",
    "Reply with the single word OK.",
    "Fix the 1 remaining Codex P2 thread on PR #12093.",
    "Fix the final Codex P1 finding on PR #12093.",
    "Almost there — PR #12098 just merged into `origin/main`.",
    "Resetting finished cleanly to `09f4e80622d`.",
    "# Workflow authoring reference",
    "amp_71c83a6bb49a40d149b0"
  ];
  for (const sample of moreSynthetic) {
    assert.equal(isSyntheticAgentDispatchNoise(sample), true, `expected synthetic noise: ${sample}`);
    assert.equal(isNonSubstantiveCapturedNoise(sample), true, `expected captured noise: ${sample}`);
  }
  assert.equal(isNonSubstantiveCapturedNoise("status?"), true);
  assert.equal(isNonSubstantiveCapturedNoise("status"), true);
});

test("reconcile avoids bogus post- PR refs and auto-closes >72h unthreaded rows whose PR is no longer open in live fleet", (t) => {
  const dataDir = tempDir(t);
  const store = new RequestsLedgerStore({ dataDir });
  const oldTs = new Date(NOW - 5 * 86_400_000).toISOString();

  store.recordCaptured([
    {
      id: "req_stale_pr",
      text: "Check the typography on the settings panel for org/app#111.",
      summary: "Check the typography on the settings panel for org/app#111.",
      prRef: "org/app#111",
      stage: "moving_forward",
      status: "moving_forward",
      handoffConfirmed: true,
      createdAt: oldTs,
      updatedAt: oldTs,
      scopeUpdatedAt: oldTs
    },
    {
      id: "req_open_pr",
      text: "Finish the billing export cleanup for org/app#999.",
      summary: "Finish the billing export cleanup for org/app#999.",
      prRef: "org/app#999",
      stage: "moving_forward",
      status: "moving_forward",
      handoffConfirmed: true,
      createdAt: oldTs,
      updatedAt: oldTs,
      scopeUpdatedAt: oldTs
    },
    {
      id: "req_bogus_post",
      text: "Double check the post-#10520 follow-up behavior on the dashboard.",
      summary: "Double check the post-#10520 follow-up behavior on the dashboard.",
      stage: "moving_forward",
      status: "moving_forward",
      handoffConfirmed: false,
      createdAt: new Date(NOW - 3600_000).toISOString(),
      updatedAt: new Date(NOW - 3600_000).toISOString(),
      scopeUpdatedAt: new Date(NOW - 3600_000).toISOString()
    }
  ]);

  const state = {
    snapshot: {
      threads: [
        { key: "paseo:host.live", state: "running", pr: { ref: "org/app#999", state: "OPEN" } }
      ]
    }
  };
  const { items } = new RequestsLedgerStore({ dataDir }).reconcile({ messages: [], state, now: NOW });
  const byId = new Map(items.map((r) => [r.id, r]));

  assert.equal(byId.get("req_stale_pr").stage, "stalled");
  assert.equal(byId.get("req_stale_pr").closedBy, null);
  assert.ok(byId.get("req_stale_pr").receipt?.blocker?.what, "stalled request must name its blocker");
  assert.notEqual(byId.get("req_open_pr").stage, "done");
  assert.notEqual(byId.get("req_bogus_post").prRef, "post-#10520");
});

