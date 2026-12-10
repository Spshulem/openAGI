import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildCanonicalPortfolio } from "../src/fleet/portfolio.js";
import { buildOwnerRequestsLedger, RequestsLedgerStore } from "../src/fleet/requests-ledger.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createFleetCapability } from "../src/fleet/remote.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";
import { ClaudeCliProvider, CodexCliProvider } from "../src/cli-subscription-providers.js";
import { providerReasoningEffortSupport } from "../src/session-reasoning-effort.js";
import { createDurableRuntime } from "../src/abi-runtime.js";
import { createHostedInterface } from "../src/hosted-interface.js";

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
  // 20 idle-no-pr + 1 muted pr-not-ready MUST NOT be counted as blocked/stalled
  assert.equal(bb.counts.blocked, 4, "counts only infra-blocked, stopped, and unmuted pr-not-ready");
  assert.equal(bb.counts.stalled, 4, "stalled also excludes idle-no-pr");
  assert.equal(bb.blockedItems.length, 4);
  // Newest-first ordering
  assert.equal(bb.blockedItems[0].threadKey, "paseo:s1.infra");
  assert.equal(bb.blockedItems[1].threadKey, "paseo:s1.conflict");
  assert.equal(bb.blockedItems[2].threadKey, "paseo:s1.ci_red");
  assert.equal(bb.blockedItems[3].threadKey, "paseo:s1.stopped");
  assert.match(bb.blockedItems[1].recommendedAction, /Rebase PR #459 onto main/i);
  assert.match(bb.blockedItems[2].recommendedAction, /Fix failing CI checks on PR #458/i);
  assert.equal(bb.blockedItems[2].prUrl, "https://github.com/buildbetter-app/buildbetter/pull/458");
  assert.match(bb.blockedItems[3].recommendedAction, /Unblock or retry the stopped session/i);
  assert.equal(bb.stage, "waiting_on_you");

  // Pinned with no active agents and approvedDone=false -> waiting_on_you with explicit non-"quiet" reason
  const vocaleo = portfolio.projects.find((p) => p.id === "vocaleo");
  assert.equal(vocaleo.stage, "waiting_on_you");
  assert.equal(vocaleo.stageReason, "No active agent — needs direction or confirm 100% done");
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

  // Unpinned empty project with 0 active work, 0 open PRs, 0 needsYou, 0 blocked settles into "done"
  // so historical unpinned repos never inflate the Waiting on You counter.
  const unpinned = portfolio.projects.find((p) => p.id === "unpinned-idle");
  assert.equal(unpinned.stage, "done");
  assert.match(unpinned.stageReason, /No active work/i);

  // Totals include new 3-stage counters
  assert.equal(portfolio.totals.blocked, 4);
  assert.equal(portfolio.totals.waitingOnYou, 2); // buildbetter, vocaleo
  assert.equal(portfolio.totals.movingForward, 2); // openagi, restarted-proj
  assert.equal(portfolio.totals.done, 2); // shipped-proj, unpinned-idle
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
    state: "stopped",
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
    { id: "m_short_pr", role: "user", content: "Ship #10603?", createdAt: "2026-12-09T11:00:00.000Z" },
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

  const sup = new FleetSupervisor({ dataDir: dir, now: () => now, config: { paseo: { enabled: false } } });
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
  assert.equal(retryItem.stage, "waiting_on_you");
  assert.equal(retryItem.status, "blocked");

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

  // Filter by status=blocked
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
        { key: "paseo:s1.cross_seo", title: "Fix canonical tags", repo: "Spshulem/openAGI", state: "stopped", reason: "CI failed", pr: { ref: "Spshulem/ai-seo#18", number: 18, state: "OPEN", ci: { state: "FAILURE" } } },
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
  assert.equal(pageIndex.stage, "waiting_on_you");
  assert.doesNotMatch(pageIndex.headline, /quiet/i);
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
