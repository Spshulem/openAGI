import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildCanonicalPortfolio } from "../src/fleet/portfolio.js";
import { buildOwnerRequestsLedger, isSubstantiveOwnerRequest, isSyntheticAgentDispatchNoise, RequestsLedgerStore } from "../src/fleet/requests-ledger.js";
import { buildDecisionView } from "../src/fleet/decision-view.js";
import { buildSupervisorDeck } from "../src/fleet/cards.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createFleetCapability } from "../src/fleet/remote.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";
import { ClaudeCliProvider, CodexCliProvider } from "../src/cli-subscription-providers.js";
import { providerReasoningEffortSupport } from "../src/session-reasoning-effort.js";
import { createDurableRuntime } from "../src/abi-runtime.js";
import { createHostedInterface } from "../src/hosted-interface.js";

test("owner confirmation followed by a subscription failure does not claim a working handoff", () => {
  const now = Date.now();
  const messages = [
    ["user", "Investigate why the report preview is blank and fix it."],
    ["assistant", "Please confirm whether you want me to start the agent now."],
    ["user", "go ahead"],
    ["assistant", "I couldn't complete that request: Codex subscription limit reached. Retry when your plan resets."]
  ].map(([role, content], i) => ({ id: "turn" + i, role, content,
    createdAt: new Date(now - (4 - i) * 60000).toISOString(),
    metadata: role === "assistant" ? { replyToMessageId: "turn" + (i - 1) } : {} }));
  const [item] = buildOwnerRequestsLedger({ messages, now, state: { snapshot: { threads: [] }, questions: [] } }).items;
  assert.equal(item.ownerConfirmedAfter, true);
  assert.equal(item.handoffConfirmed, false);
  assert.match(item.statusReason, /^Handoff failed .*subscription limit/);
  assert.equal(item.readyToVerify, false);
  assert.equal(item.status, "retrying");
});

test("owner confirmations and consolidation stay inside the originating conversation", () => {
  const messages = [
    { id: "a-request", role: "user", content: "Deploy the Alpha application.", createdAt: "2026-12-16T00:00:00Z", metadata: { chatId: "chat-a" } },
    { id: "a-prompt", role: "assistant", content: "Please confirm whether you want me to start the agent now.", createdAt: "2026-12-16T00:01:00Z", metadata: { replyToMessageId: "a-request", chatId: "chat-a" } },
    { id: "b-request", role: "user", content: "Deploy the Beta application.", createdAt: "2026-12-16T00:02:00Z", metadata: { chatId: "chat-b" } },
    { id: "b-prompt", role: "assistant", content: "Please confirm whether you want me to start the agent now.", createdAt: "2026-12-16T00:03:00Z", metadata: { replyToMessageId: "b-request", chatId: "chat-b" } },
    { id: "a-confirm", role: "user", content: "go ahead", createdAt: "2026-12-16T00:04:00Z", metadata: { chatId: "chat-a" } }
  ];
  const ledger = buildOwnerRequestsLedger({ messages, now: Date.parse("2026-12-16T01:00:00Z") });
  assert.equal(ledger.items.length, 2);
  assert.equal(ledger.items.find(item => item.messageId === "a-request").ownerConfirmedAfter, true);
  assert.equal(ledger.items.find(item => item.messageId === "b-request").ownerConfirmedAfter ?? false, false);
});

test("Portfolio: blocked excludes idle-no-pr, populates blockedItems & waitingCiItems, and enforces strict 3-stage model", () => {
  const now = Date.parse("2026-12-10T01:00:00.000Z");

  // 20 historical idle-no-pr threads plus real blockers & active threads
  const idleThreads = Array.from({ length: 20 }, (_, idx) => ({
    key: `paseo:s1.idle_${idx}`,
    title: `Old chat ${idx}`,
    repo: "buildbetter-app/buildbetter",
    state: "idle-no-pr",
    reason: "idle without PR",
    lastActivityAt: new Date(now - (idx + 1) * 3_600_000).toISOString()
  }));

  const portfolio = buildCanonicalPortfolio({
    now,
    muted: { "paseo:s1.muted_pr": "2026-12-20T00:00:00.000Z" },
    organization: {
      projects: [
        { id: "buildbetter", name: "BuildBetter", pinned: true, priority: "asap", approvedDone: false },
        { id: "vocaleo", name: "Vocaleo", pinned: true, priority: "high", approvedDone: false },
        { id: "shipped-proj", name: "Shipped-Proj", pinned: true, priority: "normal", approvedDone: true },
        { id: "restarted-proj", name: "Restarted-Proj", pinned: false, priority: "normal", approvedDone: true },
        { id: "unpinned-idle", name: "Unpinned-Idle", pinned: false, priority: "normal", approvedDone: false }
      ],
      projectAliases: {},
      threadAssignments: {}
    },
    snapshot: {
      at: new Date(now).toISOString(),
      threads: [
        ...idleThreads,
        {
          key: "paseo:s1.ci_red",
          title: "Fix billing sync",
          repo: "buildbetter-app/buildbetter",
          state: "pr-not-ready",
          reason: "CI checks failing on build",
          pr: { ref: "buildbetter-app/buildbetter#458", number: 458, state: "OPEN", ci: { state: "FAILURE" }, url: "https://github.com/buildbetter-app/buildbetter/pull/458" },
          lastActivityAt: "2026-12-10T00:50:00.000Z"
        },
        {
          key: "paseo:s1.conflict",
          title: "Merge conflicts PR",
          repo: "buildbetter-app/buildbetter",
          state: "pr-not-ready",
          reason: "merge conflicts with main",
          pr: { ref: "buildbetter-app/buildbetter#459", number: 459, state: "OPEN", ci: { state: "SUCCESS" } },
          lastActivityAt: "2026-12-10T00:55:00.000Z"
        },
        {
          key: "paseo:s1.muted_pr",
          title: "Muted PR not ready",
          repo: "buildbetter-app/buildbetter",
          state: "pr-not-ready",
          reason: "draft",
          pr: { ref: "buildbetter-app/buildbetter#460", number: 460, state: "OPEN" },
          lastActivityAt: "2026-12-10T00:58:00.000Z"
        },
        {
          key: "paseo:s1.stopped",
          title: "Stopped worker",
          repo: "buildbetter-app/buildbetter",
          state: "stopped",
          reason: "interrupted mid-turn",
          lastActivityAt: "2026-12-10T00:40:00.000Z"
        },
        {
          key: "paseo:s1.infra",
          title: "Infra rate limited",
          repo: "buildbetter-app/buildbetter",
          state: "infra-blocked",
          reason: "503 auth_not_found",
          lastActivityAt: "2026-12-10T00:59:00.000Z"
        },
        {
          key: "paseo:s1.wait_ci",
          title: "Waiting CI on Hub",
          repo: "Spshulem/openAGI",
          state: "waiting-ci",
          pr: { ref: "Spshulem/openAGI#900", number: 900, state: "OPEN", ci: { state: "PENDING" } },
          lastActivityAt: "2026-12-10T00:45:00.000Z"
        },
        {
          key: "paseo:s1.restarted_run",
          title: "New follow-up task",
          repo: "buildbetter-app/restarted-proj",
          state: "running",
          lastActivityAt: "2026-12-10T00:55:00.000Z"
        }
      ]
    }
  });

  const bb = portfolio.projects.find((p) => p.id === "buildbetter");
  assert.ok(bb);
  // 20 idle-no-pr + 1 muted pr-not-ready + routine pr-not-ready + auto-recovering stopped MUST NOT inflate blocked
  assert.equal(bb.counts.blocked, 1, "counts only genuine unmuted infra-blocked/error/exhausted blockers");
  assert.equal(bb.counts.prNotReady, 2, "tracks unmuted routine pr-not-ready separately");
  assert.equal(bb.counts.agentWork, 3, "tracks routine pr-not-ready and auto-recovering stopped in agentWork");
  assert.equal(bb.blockedItems.length, 1);
  assert.equal(bb.blockedItems[0].threadKey, "paseo:s1.infra");
  assert.equal(bb.blockedItems[0].remediationStatus, "needs_owner");
  assert.equal(bb.stage, "waiting_on_you");

  // Pinned with no active agents and approvedDone=false -> honest idle stage (NOT waiting_on_you!)
  const vocaleo = portfolio.projects.find((p) => p.id === "vocaleo");
  assert.equal(vocaleo.stage, "idle");
  assert.equal(vocaleo.stageReason, "Quiet — no active work or pending decisions");
  assert.equal(vocaleo.approvedDone, false);

  // approvedDone=true with 0 active/waiting/needsYou/blocked -> done!
  const shipped = portfolio.projects.find((p) => p.id === "shipped-proj");
  assert.equal(shipped.stage, "done");
  assert.equal(shipped.approvedDone, true);
  assert.match(shipped.stageReason, /Confirmed 100% done/i);

  // approvedDone=true BUT has active running thread -> moving_forward (not done!)
  const restarted = portfolio.projects.find((p) => p.id === "restarted-proj");
  assert.equal(restarted.stage, "moving_forward");
  assert.equal(restarted.approvedDone, true);

  // waiting-ci project -> moving_forward with waitingCiItems populated
  const openagi = portfolio.projects.find((p) => p.id === "openagi");
  assert.equal(openagi.stage, "moving_forward");
  assert.equal(openagi.waitingCiItems.length, 1);
  assert.equal(openagi.waitingCiItems[0].prRef, "Spshulem/openAGI#900");
  assert.equal(openagi.waitingCiItems[0].ciState, "PENDING");
  assert.equal(openagi.waitingCiItems[0].prUrl, "https://github.com/Spshulem/openAGI/pull/900");

  // Unpinned empty project with 0 active work, 0 open PRs, 0 needsYou, 0 blocked settles into "idle"
  const unpinned = portfolio.projects.find((p) => p.id === "unpinned-idle");
  assert.equal(unpinned.stage, "idle");
  assert.equal(unpinned.stageReason, "Quiet — no active work or pending decisions");

  // Totals include honest 4-stage counters
  assert.equal(portfolio.totals.blocked, 1);
  assert.equal(portfolio.totals.waitingOnYou, 1); // buildbetter
  assert.equal(portfolio.totals.movingForward, 2); // openagi, restarted-proj
  assert.equal(portfolio.totals.idle, 2); // vocaleo, unpinned-idle
  assert.equal(portfolio.totals.done, 1); // shipped-proj
  assert.equal(portfolio.totals.pinned, 3); // buildbetter, vocaleo, shipped-proj
});

test("Portfolio: blockedItems and waitingCiItems cap at 12 and POST /fleet/api/projects toggles pinned & approvedDone persistently", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-portfolio-toggle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.parse("2026-12-10T01:00:00.000Z");
  const manyBlocked = Array.from({ length: 15 }, (_, i) => ({
    key: `paseo:s1.b_${i}`,
    title: `Blocked ${i}`,
    repo: "Spshulem/openAGI",
    state: "infra-blocked",
    lastActivityAt: new Date(now - i * 60_000).toISOString()
  }));
  const manyCi = Array.from({ length: 15 }, (_, i) => ({
    key: `paseo:s1.ci_${i}`,
    title: `CI ${i}`,
    repo: "Spshulem/openAGI",
    state: "waiting-ci",
    lastActivityAt: new Date(now - i * 60_000).toISOString()
  }));
  const capped = buildCanonicalPortfolio({
    now,
    snapshot: { at: new Date(now).toISOString(), threads: [...manyBlocked, ...manyCi] }
  });
  assert.equal(capped.projects[0].blockedItems.length, 12);
  assert.equal(capped.projects[0].waitingCiItems.length, 12);
  assert.equal(capped.projects[0].blockedItems[0].threadKey, "paseo:s1.b_0");

  // Persistence of pinned & approvedDone via POST /fleet/api/projects
  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } } });
  const route = createFleetRoute({ supervisor: sup, dataDir: dir });

  const post1 = await route(
    "POST",
    "/fleet/api/projects",
    new URL("http://127.0.0.1/fleet/api/projects"),
    async () => ({ name: "Vocaleo", pinned: true, approvedDone: true, priority: "high" })
  );
  assert.equal(post1.status, 200);
  assert.equal(post1.body.project.pinned, true);
  assert.equal(post1.body.project.approvedDone, true);

  const port1 = await route("GET", "/fleet/api/portfolio", new URL("http://127.0.0.1/fleet/api/portfolio"), async () => ({}));
  assert.equal(port1.status, 200);
  const voc1 = port1.body.projects.find((p) => p.id === "vocaleo");
  assert.equal(voc1.pinned, true);
  assert.equal(voc1.approvedDone, true);
  assert.equal(voc1.stage, "done");

  // Reopen (approvedDone: false) and unpin (pinned: false)
  const post2 = await route(
    "POST",
    "/fleet/api/projects",
    new URL("http://127.0.0.1/fleet/api/projects"),
    async () => ({ name: "Vocaleo", pinned: false, approvedDone: false })
  );
  assert.equal(post2.status, 200);
  assert.equal(post2.body.project.pinned, false);
  assert.equal(post2.body.project.approvedDone, false);

  // Reload from disk with a brand new FleetStore to verify persistence
  const reloadedStore = new FleetStore({ dir: path.join(dir, "fleet") });
  const saved = reloadedStore.organization().projects.find((p) => p.id === "vocaleo");
  assert.ok(saved);
  assert.equal(saved.pinned, false);
  assert.equal(saved.approvedDone, false);
});

test("Requests Ledger: backfills substantive requests, filters noise, deduplicates retries, links PRs/threads/questions, and persists status overrides", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-req-ledger-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.parse("2026-12-10T02:00:00.000Z");
  const messages = [
    // Old message outside 14-day window -> excluded
    { id: "m_old", role: "user", content: "Please audit our pricing page SEO tags across all locales", createdAt: "2026-11-10T10:00:00.000Z" },
    { id: "m_old_r", role: "assistant", content: "Done auditing.", createdAt: "2026-11-10T10:01:00.000Z" },
    // Pure noise -> excluded
    { id: "m_noise_1", role: "user", content: "yes 41", createdAt: "2026-12-09T10:00:00.000Z" },
    { id: "m_noise_2", role: "user", content: "continue", createdAt: "2026-12-09T10:01:00.000Z" },
    { id: "m_noise_3", role: "user", content: "try again", createdAt: "2026-12-09T10:02:00.000Z" },
    { id: "m_noise_4", role: "user", content: "[Scheduled] Morning check", createdAt: "2026-12-09T10:03:00.000Z" },
    { id: "m_noise_5", role: "user", content: "Morning Portfolio Brief — summarize everything", createdAt: "2026-12-09T10:04:00.000Z" },
    { id: "m_noise_6", role: "user", content: "Daily 11-category digest", createdAt: "2026-12-09T10:05:00.000Z" },
    { id: "m_noise_7", role: "user", content: "sounds good", createdAt: "2026-12-09T10:06:00.000Z" },
    // Short substantive request with PR ref -> KEPT
    { id: "m_short_pr", role: "user", content: "Merge #10603?", createdAt: "2026-12-09T11:00:00.000Z" },
    { id: "m_short_pr_r", role: "assistant", content: "Merged and live on production for buildbetter-app/buildbetter#10603.", createdAt: "2026-12-09T11:02:00.000Z" },
    // 3 consecutive retries of the same message -> collapsed into 1 keeping latest attempt & reply
    { id: "m_retry_1", role: "user", content: "1. approve the posts for Vocaleo launch and schedule them", createdAt: "2026-12-09T12:00:00.000Z" },
    { id: "m_retry_1_r", role: "assistant", content: "The model provider is unavailable right now.", createdAt: "2026-12-09T12:00:10.000Z" },
    { id: "m_retry_2", role: "user", content: "1. approve the posts for Vocaleo launch and schedule them", createdAt: "2026-12-09T12:05:00.000Z" },
    { id: "m_retry_2_r", role: "assistant", content: "The model provider is unavailable right now.", createdAt: "2026-12-09T12:05:10.000Z" },
    { id: "m_retry_3", role: "user", content: "1. approve the posts for Vocaleo launch and schedule them", createdAt: "2026-12-09T12:10:00.000Z" },
    { id: "m_retry_3_r", role: "assistant", content: "Couldn't complete the handoff — not delivered to Vocaleo social session.", createdAt: "2026-12-09T12:11:00.000Z" },
    // Active running thread with confirmed handoff -> moving_forward
    { id: "m_running", role: "user", content: "Have the OpenAGI Hub session wire up the new portfolio endpoint", createdAt: "2026-12-09T14:00:00.000Z" },
    { id: "m_running_r", role: "assistant", content: "Sent to paseo:s1.hub_v2 — agent is running tests now.", createdAt: "2026-12-09T14:01:00.000Z" },
    // Linked to open #needs-you question -> waiting_on_you with questionId
    { id: "m_q", role: "user", content: "Check on buildbetter#10700 billing migration status", createdAt: "2026-12-09T15:00:00.000Z" },
    { id: "m_q_r", role: "assistant", content: "Checked buildbetter-app/buildbetter#10700 in paseo:s1.billing.", createdAt: "2026-12-09T15:01:00.000Z" }
  ];

  const sup = new FleetSupervisor({ dataDir: dir, deps: { now: () => now }, config: { paseo: { enabled: false } } });
  sup.upsertProject({ name: "Vocaleo", pinned: true, priority: "asap" });
  sup.upsertProject({ name: "BuildBetter", pinned: true, priority: "high", matchers: ["buildbetter-app/buildbetter"] });
  sup.upsertProject({ name: "OpenAGI", pinned: true, priority: "high", matchers: ["Spshulem/openAGI"] });
  sup.store.recordSnapshot({
    at: new Date(now).toISOString(),
    threads: [
      {
        key: "paseo:s1.shipped",
        title: "BuildBetter launch PR",
        repo: "buildbetter-app/buildbetter",
        state: "done",
        pr: { ref: "buildbetter-app/buildbetter#10603", state: "MERGED", mergedAt: "2026-12-09T11:01:00.000Z" }
      },
      {
        key: "paseo:s1.hub_v2",
        title: "OpenAGI Hub v2 portfolio",
        repo: "Spshulem/openAGI",
        state: "running",
        lastActivityAt: "2026-12-10T01:55:00.000Z"
      },
      {
        key: "paseo:s1.billing",
        title: "Billing migration",
        repo: "buildbetter-app/buildbetter",
        state: "needs-human",
        pr: { ref: "buildbetter-app/buildbetter#10700", state: "OPEN" }
      }
    ]
  });
  const qBilling = sup.store.upsertQuestion({
    dedupeKey: "ask:billing:10700",
    kind: "agent-ask",
    threadKey: "paseo:s1.billing",
    prRef: "buildbetter-app/buildbetter#10700",
    title: "Confirm billing backfill window",
    body: "Should we backfill 30d or 90d?",
    options: ["30d", "90d"]
  });

  const route = createFleetRoute({
    supervisor: sup,
    dataDir: dir,
    getSupervisorChatMessages: () => messages
  });

  const res = await route("GET", "/fleet/api/requests", new URL("http://127.0.0.1/fleet/api/requests"), async () => ({}));
  assert.equal(res.status, 200);
  const { items, counts } = res.body;
  assert.equal(items.length, 4, "14d window + noise filter + retry dedup yields 4 substantive requests");
  assert.equal(counts.total, 4);

  const shippedItem = items.find((i) => i.messageId === "m_short_pr");
  assert.ok(shippedItem);
  assert.equal(shippedItem.prRef, "buildbetter-app/buildbetter#10603");
  assert.equal(shippedItem.prUrl, "https://github.com/buildbetter-app/buildbetter/pull/10603");
  assert.equal(shippedItem.stage, "done");
  assert.equal(shippedItem.status, "done");

  const retryItem = items.find((i) => i.messageId === "m_retry_3");
  assert.ok(retryItem, "consecutive retries must collapse keeping latest attempt messageId");
  assert.equal(retryItem.attempts, 3);
  assert.equal(retryItem.project, "Vocaleo");
  assert.equal(retryItem.handoffConfirmed, false);
  assert.equal(retryItem.stage, "moving_forward");
  assert.equal(retryItem.status, "retrying");

  const runningItem = items.find((i) => i.messageId === "m_running");
  assert.ok(runningItem);
  assert.equal(runningItem.threadKey, "paseo:s1.hub_v2");
  assert.equal(runningItem.project, "OpenAGI");
  assert.equal(runningItem.stage, "moving_forward");
  assert.equal(runningItem.handoffConfirmed, true);

  const qItem = items.find((i) => i.messageId === "m_q");
  assert.ok(qItem);
  assert.equal(qItem.prRef, "buildbetter-app/buildbetter#10700");
  assert.equal(qItem.threadKey, "paseo:s1.billing");
  assert.equal(qItem.questionId, qBilling.id);
  assert.equal(qItem.stage, "waiting_on_you");

  // Filter by status=retrying (and backwards-compatible status=blocked)
  const retryingOnly = await route(
    "GET",
    "/fleet/api/requests",
    new URL("http://127.0.0.1/fleet/api/requests?status=retrying"),
    async () => ({})
  );
  assert.equal(retryingOnly.status, 200);
  assert.equal(retryingOnly.body.items.length, 1);
  assert.equal(retryingOnly.body.items[0].id, retryItem.id);

  const blockedOnly = await route(
    "GET",
    "/fleet/api/requests",
    new URL("http://127.0.0.1/fleet/api/requests?status=blocked"),
    async () => ({})
  );
  assert.equal(blockedOnly.status, 200);
  assert.equal(blockedOnly.body.items.length, 1);
  assert.equal(blockedOnly.body.items[0].id, retryItem.id);

  // Mark retryItem done via POST /fleet/api/requests/:id/status
  const markDone = await route(
    "POST",
    `/fleet/api/requests/${retryItem.id}/status`,
    new URL(`http://127.0.0.1/fleet/api/requests/${retryItem.id}/status`),
    async () => ({ status: "done", note: "Approved manually" })
  );
  assert.equal(markDone.status, 200);
  assert.equal(markDone.body.ok, true);
  assert.equal(markDone.body.override.status, "done");

  // Verify persisted on disk in ${dir}/fleet/requests-ledger.json and survives fresh route
  const ledgerFile = path.join(dir, "fleet", "requests-ledger.json");
  assert.equal(fs.existsSync(ledgerFile), true);

  const freshRoute = createFleetRoute({
    supervisor: sup,
    dataDir: dir,
    getSupervisorChatMessages: () => messages
  });
  const afterDone = await freshRoute("GET", "/fleet/api/requests", new URL("http://127.0.0.1/fleet/api/requests"), async () => ({}));
  const updatedRetry = afterDone.body.items.find((i) => i.id === retryItem.id);
  assert.equal(updatedRetry.stage, "done");
  assert.equal(updatedRetry.status, "done");
  assert.equal(updatedRetry.statusReason, "Approved manually");

  // Reopen it
  const reopenRes = await freshRoute(
    "POST",
    `/fleet/api/requests/${retryItem.id}/status`,
    new URL(`http://127.0.0.1/fleet/api/requests/${retryItem.id}/status`),
    async () => ({ status: "reopen" })
  );
  assert.equal(reopenRes.status, 200);
  const afterReopen = await freshRoute("GET", "/fleet/api/requests", new URL("http://127.0.0.1/fleet/api/requests"), async () => ({}));
  assert.equal(afterReopen.body.items.find((i) => i.id === retryItem.id).stage, "waiting_on_you");

  // Remote capability forwards /fleet/api/requests and status updates cleanly
  sup.deps.getSupervisorChatMessages = () => messages;
  const cap = createFleetCapability(sup);
  const remoteGet = await cap.invoke("request", { method: "GET", path: "/fleet/api/requests", body: { limit: 10 } });
  assert.equal(remoteGet.response.status, 200);
  assert.equal(remoteGet.response.body.items.length, 4);

  // Mobile node allowlist permits requests endpoints
  assert.equal(isMobileRouteAllowed("GET", "/fleet/api/requests"), true);
  assert.equal(isMobileRouteAllowed("POST", `/fleet/api/requests/${retryItem.id}/status`), true);
});

test("hosted Requests reads the persisted ledger without walking coding transcripts", async () => {
  let fastArgs = null;
  const supervisor = {
    getRequestsFast(args) {
      fastArgs = args;
      return { at: "2026-12-17T00:00:00.000Z", windowDays: args.windowDays, counts: { total: 0 }, byProject: {}, items: [] };
    },
    getState() { throw new Error("the hosted fast path must not build the full state here"); }
  };
  const route = createFleetRoute({ supervisor, runtime: {} });
  const result = await route(
    "GET",
    "/fleet/api/requests",
    new URL("http://127.0.0.1/fleet/api/requests?limit=10&status=blocked&project=OpenAGI&windowDays=90"),
    async () => ({})
  );
  assert.equal(result.status, 200);
  assert.deepEqual(fastArgs, { limit: 10, status: "blocked", project: "OpenAGI", windowDays: 90, filterByWindow: true });
});

test("ClaudeCliProvider & CodexCliProvider expose reasoningEffortSupport and honor per-turn effort", async () => {
  const claudeRuns = [];
  const claude = new ClaudeCliProvider({
    bin: "/usr/bin/claude",
    model: "claude-opus-5-5",
    env: {},
    run: async (_bin, args) => {
      claudeRuns.push(args);
      return { code: 0, stdout: JSON.stringify({ subtype: "success", structured_output: { reply: "ok", tool_calls: [] } }) };
    }
  });
  const claudeSupport = providerReasoningEffortSupport(claude);
  assert.equal(claudeSupport.supported, true);
  assert.deepEqual(claudeSupport.options, ["low", "medium", "high", "xhigh"]);
  await claude.generate({ input: "think deeply", reasoningEffort: "xhigh" });
  const eIdx = claudeRuns[0].indexOf("--effort");
  assert.ok(eIdx >= 0, "ClaudeCliProvider passes --effort when valid reasoningEffort is given");
  assert.equal(claudeRuns[0][eIdx + 1], "xhigh");
  await claude.generate({ input: "default turn" });
  assert.equal(claudeRuns[1].includes("--effort"), false, "no --effort when unset");

  const haiku = new ClaudeCliProvider({ bin: "/usr/bin/claude", model: "claude-haiku-4-5", env: {} });
  assert.equal(providerReasoningEffortSupport(haiku).supported, false);

  const codex = new CodexCliProvider({ bin: "/usr/bin/codex", model: "gpt-5.4", env: {} });
  const codexSupport = providerReasoningEffortSupport(codex);
  assert.equal(codexSupport.supported, true);
  assert.deepEqual(codexSupport.options, ["low", "medium", "high", "xhigh"]);
});

test("HTTP API GET/POST /conversations/supervisor/reasoning-effort persists on devices:supervisor:main and is mobile-allowed", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-effort-http-"));
  const OWNER = "test-owner-effort-token";

  const runtime = createDurableRuntime({ dataDir: dir, fleet: false, registerDefaults: false, integrations: false, skills: false, autoConnectMcp: false });
  await runtime.observations?.init?.().catch(() => {});
  await runtime.sessionIndex?.ready?.catch?.(() => {});
  runtime.agentHost.modelProvider = new CodexCliProvider({ bin: "/usr/bin/codex", model: "gpt-5.4", env: {} });

  const hosted = createHostedInterface(runtime, {
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    authToken: OWNER,
    tickerMs: 0,
    nodeControlEnabled: false
  });
  const { url: baseUrl } = await hosted.listen();
  const authHeaders = { authorization: `Bearer ${OWNER}`, "content-type": "application/json" };
  t.after(async () => {
    await hosted.close();
    await runtime.close?.();
    for (const store of [runtime?.observations, runtime?.vectorStore, runtime?.sessionIndex]) store?.db?.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. GET returns support & default state
  const r0 = await fetch(`${baseUrl}/conversations/supervisor/reasoning-effort`, { headers: authHeaders });
  assert.equal(r0.status, 200);
  const j0 = await r0.json();
  assert.equal(j0.sessionId, "devices:supervisor:main");
  assert.equal(j0.supported, true);
  assert.deepEqual(j0.options, ["low", "medium", "high", "xhigh"]);
  assert.equal(j0.sessionOverride, null);

  // 2. POST sets xhigh, high, medium, low and persists on devices:supervisor:main
  for (const level of ["xhigh", "high", "medium", "low"]) {
    const rSet = await fetch(`${baseUrl}/conversations/supervisor/reasoning-effort`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ effort: level })
    });
    assert.equal(rSet.status, 200);
    const jSet = await rSet.json();
    assert.equal(jSet.sessionOverride, level);
    assert.equal(jSet.effective, level);
    assert.equal(runtime.agentHost.store.getSession("devices:supervisor:main").metadata?.reasoningEffort?.effort, level);
  }

  // Verify persistence across a fresh runtime reload from disk
  await fetch(`${baseUrl}/conversations/supervisor/reasoning-effort`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ effort: "xhigh" })
  });
  const reloadedRuntime = createDurableRuntime({ dataDir: dir, fleet: false, registerDefaults: false, integrations: false, skills: false, autoConnectMcp: false });
  await reloadedRuntime.observations?.init?.().catch(() => {});
  await reloadedRuntime.sessionIndex?.ready?.catch?.(() => {});
  assert.equal(reloadedRuntime.agentHost.store.getSession("devices:supervisor:main").metadata?.reasoningEffort?.effort, "xhigh");
  await reloadedRuntime.close?.();
  for (const store of [reloadedRuntime?.observations, reloadedRuntime?.vectorStore, reloadedRuntime?.sessionIndex]) store?.db?.close?.();

  // 3. Invalid effort returns 400
  const rBad = await fetch(`${baseUrl}/conversations/supervisor/reasoning-effort`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ effort: "galactic" })
  });
  assert.equal(rBad.status, 400);

  // 4. Reset via null clears override
  const rReset = await fetch(`${baseUrl}/conversations/supervisor/reasoning-effort`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ effort: null })
  });
  assert.equal(rReset.status, 200);
  const jReset = await rReset.json();
  assert.equal(jReset.sessionOverride, null);
  assert.equal(runtime.agentHost.store.getSession("devices:supervisor:main").metadata?.reasoningEffort, undefined);

  // 5. Mobile allowlist includes both GET and POST
  assert.equal(isMobileRouteAllowed("GET", "/conversations/supervisor/reasoning-effort"), true);
  assert.equal(isMobileRouteAllowed("POST", "/conversations/supervisor/reasoning-effort"), true);

  // 6. Owning-Agent-First Routing Guard present in Supervisor system instructions
  runtime.tools.register({ name: "fleet_workspaces", description: "stub", parameters: { type: "object", properties: {} }, handler: async () => ({}) });
  const instructions = runtime.agentHost.instructionsForAgent({ name: "Supervisor" });
  assert.match(instructions, /Owning-Agent-First Routing Guard/i);
  assert.match(instructions, /NEVER improvise feature lists, launch copy/i);
});

test("Portfolio: monorepo matchers route Loopit/BoB/Sales/StayVista and cross-workspace PRs without letting dedicated repos steal openAGI threads", () => {
  const now = Date.parse("2026-12-10T02:30:00.000Z");
  const portfolio = buildCanonicalPortfolio({
    now,
    organization: {
      projects: [
        { name: "BuildBetter", pinned: true, priority: "high", repo: "buildbetter-app/buildbetter", matchers: ["BuildBetter"] },
        { name: "openAGI", pinned: true, priority: "high", repo: "Spshulem/openAGI", matchers: ["openAGI", "Supervisor"] },
        { name: "AI-SEO", pinned: true, priority: "high", repo: "Spshulem/ai-seo", matchers: ["AI-SEO", "SEO", "AppFolio"] },
        { name: "bb-website", pinned: true, priority: "high", repo: "buildbetter-app/bb-website", matchers: ["bb-website", "website"] },
        { name: "Loopit", pinned: true, priority: "high", repo: "buildbetter-app/buildbetter", matchers: ["Loopit"] },
        { name: "BoB", pinned: true, priority: "high", repo: "buildbetter-app/buildbetter", matchers: ["BoB"] },
        { name: "StayVista", pinned: true, priority: "high", repo: "buildbetter-app/buildbetter", matchers: ["StayVista"] },
        { name: "Page Index", pinned: true, priority: "high", matchers: ["Page Index", "PageIndex"] }
      ]
    },
    snapshot: {
      at: "2026-12-10T02:29:00.000Z",
      threads: [
        { key: "paseo:s1.loopit", title: "Fix Loopit call privacy access", repo: "buildbetter-app/buildbetter", state: "running", lastActivityAt: "2026-12-10T02:20:00.000Z" },
        { key: "paseo:s1.bob", title: "BoB citation click fix", repo: "buildbetter-app/buildbetter", state: "waiting-ci", pr: { ref: "buildbetter-app/buildbetter#11459", number: 11459, state: "OPEN", ci: { state: "PENDING" } } },
        { key: "paseo:s1.stayvista", title: "StayVista transcript gap", repo: "buildbetter-app/buildbetter", state: "running" },
        { key: "paseo:s1.cross_seo", title: "Fix canonical tags", repo: "Spshulem/openAGI", state: "infra-blocked", reason: "CI failed", pr: { ref: "Spshulem/ai-seo#18", number: 18, state: "OPEN", ci: { state: "FAILURE" } } },
        { key: "paseo:s1.openagi_web", title: "Diagnose stale Needs You for website PRs", repo: "Spshulem/openAGI", state: "running" }
      ]
    },
    activeWorkItems: [
      { id: "aw_appfolio", project: "AppFolio", goal: "Audit AppFolio lifecycle pages", state: "active" }
    ]
  });

  assert.equal(portfolio.projects.find((p) => p.id === "loopit").counts.running, 1);
  assert.equal(portfolio.projects.find((p) => p.id === "bob").counts.waitingCi, 1);
  assert.equal(portfolio.projects.find((p) => p.id === "stayvista").counts.running, 1);
  const aiSeo = portfolio.projects.find((p) => p.id === "ai-seo");
  assert.equal(aiSeo.counts.blocked, 1);
  assert.equal(aiSeo.counts.activeWork, 1);
  assert.equal(portfolio.projects.find((p) => p.id === "openagi").counts.running, 1);
  assert.equal(portfolio.projects.find((p) => p.id === "bb-website").counts.total, 0);
  const pageIndex = portfolio.projects.find((p) => p.id === "page-index");
  assert.equal(pageIndex.stage, "idle");
  assert.equal(pageIndex.stageReason, "Quiet — no active work or pending decisions");
});

test("Requests Ledger: exposes counts.open, correlates parallel replies, filters brief buttons, and marks clean status answers done", () => {
  const now = Date.parse("2026-12-10T02:30:00.000Z");
  const messages = [
    { id: "u_brief", role: "user", createdAt: "2026-12-10T01:00:00.000Z", content: "Give me a concise live portfolio status brief across all pinned projects." },
    { id: "a_brief", role: "assistant", createdAt: "2026-12-10T01:00:10.000Z", metadata: { replyToMessageId: "u_brief" }, content: "Here is your brief." },
    { id: "u_p1", role: "user", createdAt: "2026-12-10T01:10:00.000Z", content: "what is the status of the bb recorder mobile release?" },
    { id: "u_p2", role: "user", createdAt: "2026-12-10T01:10:05.000Z", content: "Check on Red Bull PR #10469 and confirm where it stands" },
    { id: "a_p2", role: "assistant", createdAt: "2026-12-10T01:10:20.000Z", metadata: { replyToMessageId: "u_p2" }, content: "PR #10469 is still open and awaiting your review." },
    { id: "a_p1", role: "assistant", createdAt: "2026-12-10T01:10:25.000Z", metadata: { replyToMessageId: "u_p1" }, content: "BB Recorder — iOS: Blocked before TestFlight on Dec 6 archive cancellation." },
    { id: "u_q", role: "user", createdAt: "2026-12-10T01:20:00.000Z", content: "ads and seo update?" },
    { id: "a_q", role: "assistant", createdAt: "2026-12-10T01:20:15.000Z", metadata: { replyToMessageId: "u_q" }, content: "Ads and SEO workers are both running on schedule." }
  ];

  const ledger = buildOwnerRequestsLedger({
    messages,
    now,
    state: {
      snapshot: {
        threads: [
          { key: "paseo:s1.old_web", title: "Old bb-website recorder archive fix", repo: "buildbetter-app/bb-website", state: "done", pr: { ref: "buildbetter-app/bb-website#376", state: "MERGED" } }
        ]
      }
    }
  });

  assert.equal(ledger.counts.total, 3);
  assert.equal(ledger.counts.open, ledger.counts.waitingOnYou + ledger.counts.movingForward);

  const rec = ledger.items.find((r) => r.messageId === "u_p1");
  assert.ok(rec);
  assert.equal(rec.stage, "done");
  assert.equal(rec.status, "done");
  assert.equal(rec.handoffConfirmed, true);
  assert.equal(rec.prRef, null);
  assert.match(rec.lastReply, /Blocked before TestFlight/i);

  const redBull = ledger.items.find((r) => r.messageId === "u_p2");
  assert.ok(redBull);
  assert.equal(redBull.handoffConfirmed, true);
  assert.equal(redBull.stage, "waiting_on_you");

  const adsSeo = ledger.items.find((r) => r.messageId === "u_q");
  assert.ok(adsSeo);
  assert.equal(adsSeo.stage, "done");
});

test("Cross-repo PR #376 in AI-SEO request resolves to fleet buildbetter-app/bb-website#376 and not Spshulem/ai-seo#376", () => {
  const now = Date.parse("2026-12-10T03:00:00.000Z");
  const messages = [
    {
      id: "u_cross_pr",
      role: "user",
      createdAt: "2026-12-10T02:40:00.000Z",
      content: "For AI-SEO, make sure PR #376 updates the canonical landing copy before launch"
    },
    {
      id: "a_cross_pr",
      role: "assistant",
      createdAt: "2026-12-10T02:41:00.000Z",
      metadata: { replyToMessageId: "u_cross_pr" },
      content: "Checking PR #376 status and coordinating with the website owner."
    },
    {
      id: "u_unknown_pr",
      role: "user",
      createdAt: "2026-12-10T02:42:00.000Z",
      content: "For AI-SEO, review PR #9991 before we publish"
    },
    {
      id: "a_unknown_pr",
      role: "assistant",
      createdAt: "2026-12-10T02:43:00.000Z",
      metadata: { replyToMessageId: "u_unknown_pr" },
      content: "Queued on AI-SEO reviewer."
    },
    {
      id: "u_ambig_pr",
      role: "user",
      createdAt: "2026-12-10T02:44:00.000Z",
      content: "For AI-SEO, check PR #42 metadata updates"
    },
    {
      id: "a_ambig_pr",
      role: "assistant",
      createdAt: "2026-12-10T02:45:00.000Z",
      metadata: { replyToMessageId: "u_ambig_pr" },
      content: "Handed off to AI-SEO session."
    }
  ];

  const ledger = buildOwnerRequestsLedger({
    messages,
    now,
    portfolio: {
      projects: [
        {
          id: "ai-seo",
          name: "AI-SEO",
          pinned: true,
          repo: "Spshulem/ai-seo",
          matchers: ["AI-SEO", "Spshulem/ai-seo"],
          openPrs: [{ ref: "Spshulem/ai-seo#42", number: 42, repo: "Spshulem/ai-seo", state: "OPEN" }]
        },
        {
          id: "bb-website",
          name: "bb-website",
          pinned: true,
          repo: "buildbetter-app/bb-website",
          matchers: ["bb-website", "buildbetter-app/bb-website"],
          openPrs: [{ ref: "buildbetter-app/bb-website#376", number: 376, repo: "buildbetter-app/bb-website", state: "OPEN" }]
        }
      ]
    },
    state: {
      snapshot: {
        threads: [
          {
            key: "paseo:s1.other42",
            title: "Other repo PR 42",
            repo: "buildbetter-app/bb-website",
            state: "running",
            pr: { ref: "buildbetter-app/bb-website#42", state: "OPEN" }
          }
        ]
      }
    }
  });

  const cross = ledger.items.find((r) => r.messageId === "u_cross_pr");
  assert.ok(cross);
  assert.equal(cross.project, "AI-SEO");
  assert.equal(cross.prRef, "buildbetter-app/bb-website#376");
  assert.equal(cross.prUrl, "https://github.com/buildbetter-app/bb-website/pull/376");

  // Unknown PR number still falls back to projectRepo
  const unknown = ledger.items.find((r) => r.messageId === "u_unknown_pr");
  assert.ok(unknown);
  assert.equal(unknown.prRef, "Spshulem/ai-seo#9991");
  assert.equal(unknown.prUrl, "https://github.com/Spshulem/ai-seo/pull/9991");

  // Multiple fleet PRs with same number resolve to projectRepo when it matches one of them
  const ambig = ledger.items.find((r) => r.messageId === "u_ambig_pr");
  assert.ok(ambig);
  assert.equal(ambig.prRef, "Spshulem/ai-seo#42");
  assert.equal(ambig.prUrl, "https://github.com/Spshulem/ai-seo/pull/42");
});

test("decision-view and cards qualify bare cross-repo #376 via fleet knownPrRefs instead of workspace repo", () => {
  const view = buildDecisionView({
    ctx: {
      goal: "Publish updated SEO landing page",
      decision: "Approve PR #376 for deploy?"
    },
    options: ["Approve", "Wait"],
    agentTexts: [
      "| PR | CI | Status |\n|---|---|---|\n| #376 QA landing page | passed | Ready |"
    ],
    knownPrRefs: ["buildbetter-app/bb-website#376", "Spshulem/ai-seo#18"]
  });
  assert.equal(view.status.prs.length, 1);
  assert.equal(view.status.prs[0].ref, "buildbetter-app/bb-website#376");

  // Ambiguous fleet refs for the same number stay bare instead of guessing
  const ambigView = buildDecisionView({
    ctx: { goal: "Check PR #42", decision: "Merge?" },
    options: ["Merge", "Wait"],
    agentTexts: ["| PR | CI |\n|---|---|\n| #42 | passed |"],
    knownPrRefs: ["buildbetter-app/bb-website#42", "Spshulem/ai-seo#42"]
  });
  assert.equal(ambigView.status.prs[0].ref, "#42");

  // End-to-end through buildSupervisorDeck: an AI-SEO thread card mentioning bare #376
  // qualifies to buildbetter-app/bb-website#376 from snapshot.threads.
  const deck = buildSupervisorDeck({
    snapshot: {
      threads: [
        {
          key: "paseo:s1.aiseo",
          title: "AI-SEO landing review",
          repo: "Spshulem/ai-seo",
          state: "needs-human",
          lastAgentFull: "| PR | CI |\n|---|---|\n| #376 Landing overhaul | passed |\n\nApprove deploy for PR #376?"
        },
        {
          key: "paseo:s1.bbweb",
          title: "bb-website overhaul",
          repo: "buildbetter-app/bb-website",
          state: "running",
          pr: { ref: "buildbetter-app/bb-website#376", state: "OPEN", title: "QA landing overhaul" }
        }
      ]
    },
    questions: [
      {
        id: "q_cross_376",
        kind: "agent-ask",
        status: "open",
        threadKey: "paseo:s1.aiseo",
        title: "Approve PR #376 landing page deploy?",
        body: "PR #376 has passing CI and is ready to ship.",
        options: ["Approve", "Wait"],
        createdAt: "2026-12-10T02:50:00.000Z"
      }
    ]
  });

  const card = deck.cards.find((c) => c.questionId === "q_cross_376");
  assert.ok(card);
  assert.equal(card.prRef, "buildbetter-app/bb-website#376");
  assert.equal(card.prUrl, "https://github.com/buildbetter-app/bb-website/pull/376");
  assert.ok(card.decisionView.status.prs.some((p) => p.ref === "buildbetter-app/bb-website#376"));
});

test("Requests Ledger filters multi-confirmation replies, strips [Replying to: ...] cleanly, and populates suggestedActions", () => {
  // Multi-confirmation noise replies must all be filtered out
  for (const noise of [
    "yes 77, yes 70, yes 15",
    "yes 41 and yes 42",
    "ok 12, 13",
    "approve 5, skip 8",
    "no 3",
    "done 1, dismiss 2, and skip 4."
  ]) {
    assert.equal(
      isSubstantiveOwnerRequest({ role: "user", content: noise }),
      false,
      `expected multi-confirmation reply to be filtered: ${noise}`
    );
  }
  assert.equal(isSubstantiveOwnerRequest({ role: "user", content: "Merge #10603?" }), true);

  const now = Date.parse("2026-12-10T03:00:00.000Z");
  const messages = [
    { id: "m_multi_1", role: "user", createdAt: "2026-12-10T02:00:00.000Z", content: "yes 77, yes 70, yes 15" },
    { id: "m_multi_2", role: "user", createdAt: "2026-12-10T02:01:00.000Z", content: "yes 41 and yes 42" },
    { id: "m_multi_3", role: "user", createdAt: "2026-12-10T02:02:00.000Z", content: "ok 12, 13" },
    { id: "m_multi_4", role: "user", createdAt: "2026-12-10T02:03:00.000Z", content: "approve 5, skip 8" },
    { id: "m_multi_5", role: "user", createdAt: "2026-12-10T02:04:00.000Z", content: "no 3" },
    // 1. Multi-line / quoted [Replying to: "..."] with follow-up text after wrapper -> waiting_on_you (nudge + ask_update)
    {
      id: "m_reply_body",
      role: "user",
      createdAt: "2026-12-10T02:10:00.000Z",
      content: '[Replying to: "## BuildBetter — [QA] Agent page overhaul\n- **Status:** I found the \\"likely\\" root cause"]\nPush the QA overhaul fix to staging and verify the screenshots'
    },
    {
      id: "a_reply_body",
      role: "assistant",
      createdAt: "2026-12-10T02:11:00.000Z",
      metadata: { replyToMessageId: "m_reply_body" },
      content: "Noted — let me know which staging URL you want tested first."
    },
    // 2. [Replying to: "..."] with nothing remaining after stripping -> clean "Follow-up on: ..." + blocked (retry)
    //    (distinct topic so it stays separate from m_reply_body and tests the wrapper-only summary shape)
    {
      id: "m_reply_only",
      role: "user",
      createdAt: "2026-12-10T02:15:00.000Z",
      content: '[Replying to: "## Vocaleo — Onboarding copy polish - **Status:** Draft ready for review..."]'
    },
    {
      id: "a_reply_only",
      role: "assistant",
      createdAt: "2026-12-10T02:16:00.000Z",
      metadata: { replyToMessageId: "m_reply_only" },
      content: "Couldn't complete the handoff — model provider is unavailable right now."
    },
    // 3. Open #needs-you question -> review_decision + ask_update
    {
      id: "m_open_q",
      role: "user",
      createdAt: "2026-12-10T02:20:00.000Z",
      content: "Make sure buildbetter-app/buildbetter#11200 ships after QA review"
    },
    {
      id: "a_open_q",
      role: "assistant",
      createdAt: "2026-12-10T02:21:00.000Z",
      metadata: { replyToMessageId: "m_open_q" },
      content: "Sent to paseo:s1.qa11200 for final checks."
    },
    // 4. Moving forward -> ask_update
    {
      id: "m_moving",
      role: "user",
      createdAt: "2026-12-10T02:25:00.000Z",
      content: "Implement the new retry actions in openAGI Hub requests ledger"
    },
    {
      id: "a_moving",
      role: "assistant",
      createdAt: "2026-12-10T02:26:00.000Z",
      metadata: { replyToMessageId: "m_moving" },
      content: "Handed off to paseo:s1.openagi_req — running now."
    },
    // 5. Done request -> empty suggestedActions
    {
      id: "m_done_q",
      role: "user",
      createdAt: "2026-12-10T02:30:00.000Z",
      content: "what is the status of the mobile release pipeline?"
    },
    {
      id: "a_done_q",
      role: "assistant",
      createdAt: "2026-12-10T02:31:00.000Z",
      metadata: { replyToMessageId: "m_done_q" },
      content: "The mobile release pipeline is green on main."
    }
  ];

  const ledger = buildOwnerRequestsLedger({
    messages,
    now,
    state: {
      snapshot: {
        threads: [
          {
            key: "paseo:s1.qa11200",
            title: "QA review PR 11200",
            repo: "buildbetter-app/buildbetter",
            state: "needs-human",
            pr: { ref: "buildbetter-app/buildbetter#11200", state: "OPEN" }
          },
          {
            key: "paseo:s1.openagi_req",
            title: "Requests ledger actions",
            repo: "Spshulem/openAGI",
            state: "running"
          }
        ]
      },
      questions: [
        {
          id: "q_11200",
          status: "open",
          threadKey: "paseo:s1.qa11200",
          prRef: "buildbetter-app/buildbetter#11200",
          title: "Approve #11200?"
        }
      ]
    }
  });

  // All 5 multi-confirmation replies filtered out -> only 5 substantive items remain
  assert.equal(ledger.items.length, 5);

  // [Replying to: ...] with body strips prefix cleanly
  const replyBody = ledger.items.find((r) => r.messageId === "m_reply_body");
  assert.ok(replyBody);
  assert.equal(replyBody.summary, "Push the QA overhaul fix to staging and verify the screenshots");
  assert.doesNotMatch(replyBody.summary, /\[Replying to:/i);
  assert.equal(replyBody.stage, "waiting_on_you");
  assert.equal(replyBody.suggestedActions[0].id, "nudge");
  assert.equal(replyBody.suggestedActions[0].kind, "nudge");
  assert.equal(replyBody.suggestedActions[0].label, "Nudge Supervisor");
  assert.match(replyBody.suggestedActions[0].prompt, /Check progress on my earlier request/i);
  assert.equal(replyBody.suggestedActions[1].id, "ask_update");
  assert.equal(replyBody.suggestedActions[1].kind, "nudge");
  assert.equal(replyBody.suggestedActions[1].label, "Ask for Status");

  // [Replying to: ...] with nothing left falls back to clean "Follow-up on: <inner topic>"
  const replyOnly = ledger.items.find((r) => r.messageId === "m_reply_only");
  assert.ok(replyOnly);
  assert.match(replyOnly.summary, /^Follow-up on: Vocaleo — Onboarding copy polish/i);
  assert.doesNotMatch(replyOnly.summary, /\[Replying to:|##|\*\*/);
  assert.equal(replyOnly.stage, "moving_forward");
  assert.equal(replyOnly.status, "retrying");
  assert.equal(replyOnly.suggestedActions[0].id, "retry");
  assert.equal(replyOnly.suggestedActions[0].kind, "retry");
  assert.equal(replyOnly.suggestedActions[0].label, "Retry Handoff");
  assert.match(replyOnly.suggestedActions[0].prompt, /Retry and follow through on my earlier request/i);
  assert.equal(replyOnly.suggestedActions[1].id, "ask_update");

  // Open #needs-you question -> review_decision primary action
  const openQ = ledger.items.find((r) => r.messageId === "m_open_q");
  assert.ok(openQ);
  assert.equal(openQ.questionId, "q_11200");
  assert.equal(openQ.suggestedActions[0].id, "review");
  assert.equal(openQ.suggestedActions[0].kind, "review_decision");
  assert.equal(openQ.suggestedActions[0].label, "Review Decision");
  assert.equal(openQ.suggestedActions[0].prompt, null);
  assert.equal(openQ.suggestedActions[1].id, "ask_update");

  // Moving forward -> ask_update action
  const moving = ledger.items.find((r) => r.messageId === "m_moving");
  assert.ok(moving);
  assert.equal(moving.stage, "moving_forward");
  assert.ok(moving.suggestedActions.some((a) => a.id === "ask_update" && a.kind === "nudge"));

  // Done -> empty suggestedActions array
  const doneItem = ledger.items.find((r) => r.messageId === "m_done_q");
  assert.ok(doneItem);
  assert.equal(doneItem.stage, "done");
  assert.deepEqual(doneItem.suggestedActions, []);
});

test("Requests Ledger never attaches unrelated PR chips via weak topic match or multi-PR digest replies", () => {
  const now = Date.parse("2026-12-10T04:50:00.000Z");
  const ledger = buildOwnerRequestsLedger({
    messages: [
      {
        id: "m-multi-req",
        role: "user",
        content: "There's 66 requests that are waiting for me. Can you go through them and see which ones you can take care of?",
        createdAt: "2026-12-10T04:39:00.000Z"
      },
      {
        id: "m-multi-reply",
        role: "assistant",
        content: "I couldn't complete that request: The agent couldn't complete that request.",
        createdAt: "2026-12-10T04:39:30.000Z"
      },
      {
        id: "m-crm-req",
        role: "user",
        content: "What is the status of the CRM stuff that we have? And what's missing in the scope there?",
        createdAt: "2026-12-10T04:40:00.000Z"
      },
      {
        id: "m-crm-reply",
        role: "assistant",
        content: "Active PRs include buildbetter-app/bb-website#380 and buildbetter-app/buildbetter#11022 — checking CRM scope now.",
        createdAt: "2026-12-10T04:41:00.000Z"
      }
    ],
    state: {
      threads: [
        {
          key: "paseo:t-website-376",
          title: "Waiting requests review on website",
          repo: "buildbetter-app/bb-website",
          state: "waiting-ci",
          pr: { ref: "buildbetter-app/bb-website#376", state: "OPEN", url: "https://github.com/buildbetter-app/bb-website/pull/376" }
        },
        {
          key: "paseo:t-crm-380",
          title: "CRM status scope copy update",
          repo: "buildbetter-app/bb-website",
          state: "waiting-ci",
          pr: { ref: "buildbetter-app/bb-website#380", state: "OPEN", url: "https://github.com/buildbetter-app/bb-website/pull/380" }
        }
      ],
      questions: []
    },
    now
  });

  const multi = ledger.items.find((r) => r.summary.includes("66 requests"));
  assert.ok(multi, "expected 66-requests item");
  assert.equal(multi.prRef, null, "weak topic overlap must NOT attach unrelated open PR bb-website#376");

  const crm = ledger.items.find((r) => r.summary.includes("CRM stuff"));
  assert.ok(crm, "expected CRM status item");
  assert.equal(crm.prRef, null, "multi-PR digest reply + weak topic overlap must NOT attach bb-website#380");
});

test("Requests Ledger: non-inverted stages, 'yes 261' confirmation follow-up, readyToVerify, and default limit=250", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-req-noninv-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.parse("2026-12-10T06:00:00.000Z");
  const messages = [
    // 1. Owner asked something -> Supervisor asked "Say 'yes 261'" -> Owner replied "yes 261" -> Supervisor confirmed delivery
    //    MUST move out of waiting_on_you into moving_forward!
    {
      id: "u_cred",
      role: "user",
      createdAt: "2026-12-10T03:00:00.000Z",
      content: "idk the username and pass per say — check our vault and hand it to the staging setup agent"
    },
    {
      id: "a_cred",
      role: "assistant",
      createdAt: "2026-12-10T03:00:20.000Z",
      metadata: { replyToMessageId: "u_cred" },
      content: "Awaiting confirmation — Say 'yes 261' to send this handoff via coding-send to coding:staging_setup."
    },
    {
      id: "u_cred_confirm",
      role: "user",
      createdAt: "2026-12-10T03:02:00.000Z",
      content: "yes 261"
    },
    {
      id: "a_cred_confirm",
      role: "assistant",
      createdAt: "2026-12-10T03:02:15.000Z",
      metadata: { replyToMessageId: "u_cred_confirm" },
      content: "Delivered via coding-send to coding:staging_setup."
    },
    // 2. Unconfirmed code prompt ("Say 'yes 305'") with only a mismatched "yes 999" later -> MUST stay in waiting_on_you!
    {
      id: "u_unconfirmed",
      role: "user",
      createdAt: "2026-12-10T03:10:00.000Z",
      content: "Rotate the staging API keys and restart the worker pool"
    },
    {
      id: "a_unconfirmed",
      role: "assistant",
      createdAt: "2026-12-10T03:10:15.000Z",
      metadata: { replyToMessageId: "u_unconfirmed" },
      content: "Please confirm before rotating keys — Say 'yes 305' to proceed."
    },
    {
      id: "u_wrong_code",
      role: "user",
      createdAt: "2026-12-10T03:12:00.000Z",
      content: "yes 999"
    },
    // 3. Generic confirmation ("go ahead") within 2 hours moves a non-coded prompt to moving_forward
    {
      id: "u_generic_prompt",
      role: "user",
      createdAt: "2026-12-10T03:20:00.000Z",
      content: "Rebuild the macOS DMG with the latest overlay chat fix"
    },
    {
      id: "a_generic_prompt",
      role: "assistant",
      createdAt: "2026-12-10T03:20:20.000Z",
      metadata: { replyToMessageId: "u_generic_prompt" },
      content: "Please confirm whether you want me to kick off the signed DMG build now."
    },
    {
      id: "u_generic_yes",
      role: "user",
      createdAt: "2026-12-10T03:25:00.000Z",
      content: "go ahead"
    },
    // 4. Failed handoff -> moving_forward (status: retrying), NOT waiting_on_you
    {
      id: "u_failed",
      role: "user",
      createdAt: "2026-12-10T03:30:00.000Z",
      content: "fix why its rejecting the setup token on onboarding"
    },
    {
      id: "a_failed",
      role: "assistant",
      createdAt: "2026-12-10T03:30:10.000Z",
      metadata: { replyToMessageId: "u_failed" },
      content: "Couldn't complete the handoff — model provider is unavailable right now."
    },
    // 5. Agent snagged (stopped / infra-blocked) -> moving_forward (status: unblocking), NOT waiting_on_you
    {
      id: "u_snagged",
      role: "user",
      createdAt: "2026-12-10T03:40:00.000Z",
      content: "why am i getting this error on paseo:s1.auth_snag during login?"
    },
    {
      id: "a_snagged",
      role: "assistant",
      createdAt: "2026-12-10T03:40:20.000Z",
      metadata: { replyToMessageId: "u_snagged" },
      content: "Checking paseo:s1.auth_snag right now."
    },
    // 6. Default follow-through on an idle/completed thread -> moving_forward with readyToVerify: true
    {
      id: "u_idle_verify",
      role: "user",
      createdAt: "2026-12-10T03:50:00.000Z",
      content: "Clean up the sidebar spacing in paseo:s1.sidebar_done"
    },
    {
      id: "a_idle_verify",
      role: "assistant",
      createdAt: "2026-12-10T03:50:20.000Z",
      metadata: { replyToMessageId: "u_idle_verify" },
      content: "Tracked on paseo:s1.sidebar_done."
    },
    // 7. Default follow-through with no thread and non-shipped reply -> moving_forward with readyToVerify: false
    {
      id: "u_plain_followup",
      role: "user",
      createdAt: "2026-12-10T04:00:00.000Z",
      content: "Audit all broken links in the marketing footer before Friday"
    },
    {
      id: "a_plain_followup",
      role: "assistant",
      createdAt: "2026-12-10T04:00:20.000Z",
      metadata: { replyToMessageId: "u_plain_followup" },
      content: "Got it — taking a look at the marketing footer audit."
    }
  ];

  const ledger = buildOwnerRequestsLedger({
    messages,
    now,
    state: {
      snapshot: {
        threads: [
          {
            key: "paseo:s1.auth_snag",
            title: "Login auth error investigation",
            repo: "buildbetter-app/buildbetter",
            state: "infra-blocked",
            reason: "503 upstream timeout"
          },
          {
            key: "paseo:s1.sidebar_done",
            title: "Sidebar spacing cleanup",
            repo: "Spshulem/openAGI",
            state: "idle"
          }
        ]
      },
      questions: []
    }
  });

  // Only u_unconfirmed should be in waiting_on_you!
  assert.equal(ledger.counts.waitingOnYou, 1);

  const cred = ledger.items.find((r) => r.messageId === "u_cred");
  assert.ok(cred);
  assert.equal(cred.stage, "moving_forward", "'yes 261' confirmation moves request into moving_forward");
  assert.equal(cred.status, "moving_forward");
  assert.equal(cred.handoffConfirmed, true);
  assert.equal(cred.ownerConfirmedAfter, true);
  assert.match(cred.statusReason, /Confirmed by you/i);
  assert.match(cred.lastReply, /coding-send/i);

  const unconfirmed = ledger.items.find((r) => r.messageId === "u_unconfirmed");
  assert.ok(unconfirmed);
  assert.equal(unconfirmed.stage, "waiting_on_you", "mismatched 'yes 999' must not confirm 'yes 305'");
  assert.equal(unconfirmed.readyToVerify, false);

  const genericConfirmed = ledger.items.find((r) => r.messageId === "u_generic_prompt");
  assert.ok(genericConfirmed);
  assert.equal(genericConfirmed.stage, "moving_forward", "generic 'go ahead' within 2h confirms prompt");
  assert.equal(genericConfirmed.ownerConfirmedAfter, true);

  const failed = ledger.items.find((r) => r.messageId === "u_failed");
  assert.ok(failed);
  assert.equal(failed.stage, "moving_forward");
  assert.equal(failed.status, "retrying");
  assert.equal(failed.handoffConfirmed, false);
  assert.equal(failed.readyToVerify, false);
  assert.match(failed.statusReason, /needs retry/i);

  const snagged = ledger.items.find((r) => r.messageId === "u_snagged");
  assert.ok(snagged);
  assert.equal(snagged.stage, "moving_forward");
  assert.equal(snagged.status, "unblocking");
  assert.equal(snagged.readyToVerify, false);
  assert.match(snagged.statusReason, /Agent snagged — Supervisor unblocking/i);

  const idleVerify = ledger.items.find((r) => r.messageId === "u_idle_verify");
  assert.ok(idleVerify);
  assert.equal(idleVerify.stage, "moving_forward");
  assert.equal(idleVerify.status, "moving_forward");
  assert.equal(idleVerify.readyToVerify, true, "completed/idle thread sets readyToVerify=true");
  assert.match(idleVerify.statusReason, /Waiting on agent follow-through/i);

  const plainFollowup = ledger.items.find((r) => r.messageId === "u_plain_followup");
  assert.ok(plainFollowup);
  assert.equal(plainFollowup.stage, "moving_forward");
  assert.equal(plainFollowup.readyToVerify, false);

  // Default limit = 250 (and route allows up to 400) so 7-14 days of requests are not cut off at 80
  const manyMessages = [];
  for (let i = 0; i < 140; i += 1) {
    const ts = new Date(now - (140 - i) * 3_600_000).toISOString(); // spans ~5.8 days
    manyMessages.push(
      { id: `u_many_${i}`, role: "user", createdAt: ts, content: `Investigate customer workflow ticket number ${1000 + i} end to end` },
      { id: `a_many_${i}`, role: "assistant", createdAt: ts, metadata: { replyToMessageId: `u_many_${i}` }, content: `Handed off to workflow agent for ticket ${1000 + i}.` }
    );
  }
  const defaultLedger = buildOwnerRequestsLedger({ messages: manyMessages, now });
  assert.equal(defaultLedger.items.length, 140, "default limit=250 returns all 140 requests across ~6 days instead of capping at 80");

  const sup = new FleetSupervisor({ dataDir: dir, deps: { now: () => now }, config: { paseo: { enabled: false } } });
  const route = createFleetRoute({ supervisor: sup, dataDir: dir, getSupervisorChatMessages: () => manyMessages });
  const routeDefault = await route("GET", "/fleet/api/requests", new URL("http://127.0.0.1/fleet/api/requests"), async () => ({}));
  assert.equal(routeDefault.status, 200);
  assert.equal(routeDefault.body.items.length, 140, "GET /fleet/api/requests defaults to limit=250");

  const routeMax = await route("GET", "/fleet/api/requests", new URL("http://127.0.0.1/fleet/api/requests?limit=400"), async () => ({}));
  assert.equal(routeMax.status, 200);
  const routeTooHigh = await route("GET", "/fleet/api/requests", new URL("http://127.0.0.1/fleet/api/requests?limit=401"), async () => ({}));
  assert.equal(routeTooHigh.status, 400);
});

test("RequestsLedger evicts pre-existing synthetic agent-dispatch and interruption noise while preserving real owner requests", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-noise-evict-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-20T21:00:00.000Z");
  const at = new Date(now - 60_000).toISOString();

  const noiseSamples = [
    ["req_noise_1", "UPDATE FROM SPENCER: You are explicitly authorized to squash-merge PR #12456 now."],
    ["req_noise_2", "You are building **Autonomy Wave PR 3** on branch feature/docs-reader."],
    ["req_noise_3", "[Request interrupted by user for tool use]"],
    ["req_noise_4", "[Image: original 1440x16000, displayed at 180x2000. Multiply coordinates by 8.00]"],
    ["req_noise_5", "Paseo change request update for https://github.com/spshulem/openagi/pull/671 Checks passed"]
  ];
  for (const [, text] of noiseSamples) {
    assert.equal(isSyntheticAgentDispatchNoise(text), true, `expected noise: ${text}`);
  }
  const realText = "Check why the Strictly lead came through without a cell number and report back.";
  assert.equal(isSyntheticAgentDispatchNoise(realText), false);

  const ledgerFile = path.join(dir, "fleet", "requests-ledger.json");
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  const captured = {};
  for (const [id, text] of [...noiseSamples, ["req_real_1", realText]]) {
    captured[id] = {
      id,
      rootMessageId: `evt_${id}`,
      messageId: `evt_${id}`,
      createdAt: at,
      updatedAt: at,
      text,
      summary: text.slice(0, 80),
      stage: "moving_forward",
      status: "moving_forward"
    };
  }
  fs.writeFileSync(ledgerFile, JSON.stringify({ version: 1, overrides: {}, captured }));

  const store = new RequestsLedgerStore({ dataDir: dir });
  const result = store.reconcile({ messages: [], state: {}, now, windowDays: 7 });
  assert.deepEqual(result.items.map((x) => x.id), ["req_real_1"]);

  // recordCaptured skips new noise rows and prunes pre-existing unoverridden noise from disk
  store.recordCaptured([
    {
      id: "req_noise_6",
      rootMessageId: "evt_noise_6",
      messageId: "evt_noise_6",
      createdAt: at,
      updatedAt: at,
      text: "Merge command: gh pr merge 123 --squash",
      summary: "Merge command: gh pr merge 123 --squash",
      stage: "moving_forward",
      status: "moving_forward"
    }
  ]);
  const persisted = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
  assert.deepEqual(Object.keys(persisted.captured), ["req_real_1"]);
});
