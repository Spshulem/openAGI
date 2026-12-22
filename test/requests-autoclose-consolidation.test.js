import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildOwnerRequestsLedger, RequestsLedgerStore } from "../src/fleet/requests-ledger.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";

test("Project inference uses organization.projectAliases + matchers + aliases without multi-project digest hijacking, and infers clean themes", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z");
  const org = {
    projectAliases: {
      "growth-seo": "AI-SEO",
      "bb-rec": "BB Recorder"
    },
    projects: [
      { id: "youtube-videos", name: "YouTube / Videos", pinned: true, matchers: ["YouTube", "Videos", "explainer", "shorts"] },
      { id: "ai-seo", name: "AI-SEO", pinned: true, repo: "Spshulem/ai-seo", matchers: ["AI-SEO", "SEO", "AppFolio"] },
      { id: "openagi", name: "openAGI", pinned: true, repo: "Spshulem/openAGI", matchers: ["openAGI", "Supervisor"] },
      { id: "bb-recorder", name: "BB Recorder", pinned: true, repo: "buildbetter-app/bb-recorder", matchers: ["BB Recorder", "bb-recorder", "Recorder"] },
      { id: "loopit", name: "Loopit", pinned: true, repo: "buildbetter-app/buildbetter", matchers: ["Loopit", "call privacy"], aliases: ["LoopIt"] },
      { id: "brex", name: "Brex", pinned: true, repo: "buildbetter-app/buildbetter", matchers: ["Brex"] },
      { id: "stayvista", name: "StayVista", pinned: true, repo: "buildbetter-app/buildbetter", matchers: ["StayVista"] },
      { id: "amplemarket", name: "Amplemarket", pinned: true, matchers: ["Amplemarket", "outbound"] },
      { id: "paid-ads", name: "Paid Ads", pinned: true, matchers: ["Paid Ads", "Google Ads", "Meta Ads"] }
    ],
    threadAssignments: {
      "paseo:s1.assigned_brex": { project: "Brex", theme: "Enterprise Onboarding" }
    }
  };

  const messages = [
    // AI-SEO mentioned first even though YouTube appears later -> MUST be AI-SEO, NOT YouTube / Videos!
    { id: "u1", role: "user", createdAt: "2026-12-08T01:00:00.000Z", content: "AI-SEO & Blogs — audit every 2 days and publish posts; also note YouTube shorts later" },
    { id: "a1", role: "assistant", createdAt: "2026-12-08T01:01:00.000Z", metadata: { replyToMessageId: "u1" }, content: "Handed off to AI-SEO session." },

    // openAGI sticky header request
    { id: "u2", role: "user", createdAt: "2026-12-08T04:00:00.000Z", content: "shouldnt this sidebar be sticky at the top of openagi?" },
    { id: "a2", role: "assistant", createdAt: "2026-12-08T04:01:00.000Z", metadata: { replyToMessageId: "u2" }, content: "Yes, the pinned section should stay sticky at the top." },

    // Alias via projectAliases ("growth-seo" -> AI-SEO)
    { id: "u3", role: "user", createdAt: "2026-12-08T09:00:00.000Z", content: "Audit the growth-seo sitemap rankings before launch" },
    { id: "a3", role: "assistant", createdAt: "2026-12-08T09:01:00.000Z", metadata: { replyToMessageId: "u3" }, content: "Dispatched to SEO worker." },

    // BB Recorder + LoopIt + StayVista + Amplemarket + YouTube + Paid Ads
    { id: "u4", role: "user", createdAt: "2026-12-08T13:00:00.000Z", content: "Check BB Recorder iOS audio capture crash on TestFlight" },
    { id: "a4", role: "assistant", createdAt: "2026-12-08T13:01:00.000Z", metadata: { replyToMessageId: "u4" }, content: "Sent to BB Recorder session." },

    { id: "u5", role: "user", createdAt: "2026-12-08T17:00:00.000Z", content: "Fix LoopIt call privacy rules for shared recordings" },
    { id: "a5", role: "assistant", createdAt: "2026-12-08T17:01:00.000Z", metadata: { replyToMessageId: "u5" }, content: "Routed to Loopit session." },

    { id: "u6", role: "user", createdAt: "2026-12-08T21:00:00.000Z", content: "Investigate StayVista transcript drop on long calls" },
    { id: "a6", role: "assistant", createdAt: "2026-12-08T21:01:00.000Z", metadata: { replyToMessageId: "u6" }, content: "Dispatched to StayVista session." },

    { id: "u7", role: "user", createdAt: "2026-12-09T01:00:00.000Z", content: "Pause the Amplemarket outbound sequence for Q4" },
    { id: "a7", role: "assistant", createdAt: "2026-12-09T01:01:00.000Z", metadata: { replyToMessageId: "u7" }, content: "Handed off to Amplemarket worker." },

    { id: "u8", role: "user", createdAt: "2026-12-09T05:00:00.000Z", content: "Cut a fresh YouTube explainer clip for the pricing launch" },
    { id: "a8", role: "assistant", createdAt: "2026-12-09T05:01:00.000Z", metadata: { replyToMessageId: "u8" }, content: "Sent to video editor session." },

    { id: "u9", role: "user", createdAt: "2026-12-09T09:00:00.000Z", content: "Rebalance Paid Ads Google Ads spend across brand keywords" },
    { id: "a9", role: "assistant", createdAt: "2026-12-09T09:01:00.000Z", metadata: { replyToMessageId: "u9" }, content: "Handed off to Paid Ads agent." },

    // Thread assignment gives project Brex + custom theme "Enterprise Onboarding"
    { id: "u10", role: "user", createdAt: "2026-12-09T13:00:00.000Z", content: "Push paseo:s1.assigned_brex to finish the security review" },
    { id: "a10", role: "assistant", createdAt: "2026-12-09T13:01:00.000Z", metadata: { replyToMessageId: "u10" }, content: "Nudged paseo:s1.assigned_brex." },

    // Multi-project digest reply MUST NOT hijack a general question to YouTube / Videos!
    { id: "u11", role: "user", createdAt: "2026-12-09T17:00:00.000Z", content: "what are all of the projects i told you about?" },
    { id: "a11", role: "assistant", createdAt: "2026-12-09T17:01:00.000Z", metadata: { replyToMessageId: "u11" }, content: "You are tracking AI-SEO, Brex, Loopit, StayVista, BB Recorder, Paid Ads, and YouTube / Videos." }
  ];

  const ledger = buildOwnerRequestsLedger({
    messages,
    state: {
      organization: org,
      snapshot: {
        threads: [
          { key: "paseo:s1.assigned_brex", title: "Security review checklist", repo: "buildbetter-app/buildbetter", state: "running" }
        ]
      }
    },
    now
  });

  const byMsg = (id) => ledger.items.find((r) => r.messageId === id);
  assert.equal(byMsg("u1").project, "AI-SEO");
  assert.equal(byMsg("u1").theme, "Search, SEO & Citations");
  assert.equal(byMsg("u2").project, "openAGI");
  assert.equal(byMsg("u2").theme, "UI, UX & Frontend");
  assert.equal(byMsg("u3").project, "AI-SEO");
  assert.equal(byMsg("u4").project, "BB Recorder");
  assert.equal(byMsg("u5").project, "Loopit");
  assert.equal(byMsg("u6").project, "StayVista");
  assert.equal(byMsg("u7").project, "Amplemarket");
  assert.equal(byMsg("u8").project, "YouTube / Videos");
  assert.equal(byMsg("u9").project, "Paid Ads");
  assert.equal(byMsg("u10").project, "Brex");
  assert.equal(byMsg("u10").theme, "Enterprise Onboarding");

  const digest = byMsg("u11");
  assert.equal(digest.project, "General", "multi-project digest reply must NOT hijack to YouTube / Videos");
  assert.equal(digest.theme, null, "generic requests must fall back to theme=null, never 'General & Standalone'");
  assert.equal(digest.stage, "done");
  assert.equal(digest.closedBy, "auto_answered");

  // Every item never uses noisy "General & Standalone"
  for (const item of ledger.items) {
    assert.notEqual(item.theme, "General & Standalone");
  }
  assert.ok(Array.isArray(ledger.byProject) && ledger.byProject.length >= 9);
  assert.equal(ledger.byProject.at(-1).id, "general", "General sorts last in byProject");
});

test("Only in-scope evidence, an informational answer, or the owner closes a request", () => {
  const now = Date.parse("2026-12-10T18:00:00.000Z");

  const messages = [
    // 1. Bare #8812 resolves via state.terminalPrs -> auto_pr_merged
    { id: "u_term", role: "user", createdAt: "2026-12-09T10:00:00.000Z", content: "Make sure PR #8812 lands cleanly for billing" },
    { id: "a_term", role: "assistant", createdAt: "2026-12-09T10:01:00.000Z", metadata: { replyToMessageId: "u_term" }, content: "Tracking #8812 now." },

    // 2. Active Work verified done -> auto_active_work
    { id: "u_aw", role: "user", createdAt: "2026-12-09T11:00:00.000Z", content: "Ship the quarterly enterprise scorecard exporter for Brex" },
    { id: "a_aw", role: "assistant", createdAt: "2026-12-09T11:01:00.000Z", metadata: { replyToMessageId: "u_aw" }, content: "Routed to scorecard session." },

    // 3. Direct shipped/completed reply (non-running thread) -> auto_shipped
    { id: "u_shipped", role: "user", createdAt: "2026-12-09T12:00:00.000Z", content: "Close out the stale DNS CNAME entries on staging" },
    { id: "a_shipped", role: "assistant", createdAt: "2026-12-09T12:01:00.000Z", metadata: { replyToMessageId: "u_shipped" }, content: "All set — updated and verified the staging DNS entries. DNS readback returned the new staging record and no stale aliases." },

    // 4. Negated completion reply ("not merged yet") -> MUST stay moving_forward!
    { id: "u_not_shipped", role: "user", createdAt: "2026-12-09T12:30:00.000Z", content: "Verify the webhook retry backoff rollout on production" },
    { id: "a_not_shipped", role: "assistant", createdAt: "2026-12-09T12:31:00.000Z", metadata: { replyToMessageId: "u_not_shipped" }, content: "Not merged yet — waiting on staging soak tests." },

    // 5. A completed thread alone is not acceptance
    { id: "u_th_done", role: "user", createdAt: "2026-12-09T13:00:00.000Z", content: "Clean up sidebar icons in paseo:s1.icons_done" },
    { id: "a_th_done", role: "assistant", createdAt: "2026-12-09T13:01:00.000Z", metadata: { replyToMessageId: "u_th_done" }, content: "Tracked on paseo:s1.icons_done." },

    // 6. Broadened info queries with bare nouns ("build", "fix", "merge", "deploy") -> auto_answered
    { id: "u_q1", role: "user", createdAt: "2026-12-09T14:00:00.000Z", content: "Did the build fix merge?" },
    { id: "a_q1", role: "assistant", createdAt: "2026-12-09T14:01:00.000Z", metadata: { replyToMessageId: "u_q1" }, content: "Yes, it landed on main twenty minutes ago." },

    { id: "u_q2", role: "user", createdAt: "2026-12-09T14:10:00.000Z", content: "Why did the deploy fail earlier today?" },
    { id: "a_q2", role: "assistant", createdAt: "2026-12-09T14:11:00.000Z", metadata: { replyToMessageId: "u_q2" }, content: "The npm registry returned a transient 503 during install." },

    { id: "u_q3", role: "user", createdAt: "2026-12-09T14:20:00.000Z", content: "read through your chat history?" },
    { id: "a_q3", role: "assistant", createdAt: "2026-12-09T14:21:00.000Z", metadata: { replyToMessageId: "u_q3" }, content: "Yes, I reviewed the full chat history and session index." },

    // 7. Polite optional offer MUST NOT trigger waiting_on_you!
    { id: "u_polite", role: "user", createdAt: "2026-12-09T15:00:00.000Z", content: "what's next to review for today?" },
    { id: "a_polite", role: "assistant", createdAt: "2026-12-09T15:01:00.000Z", metadata: { replyToMessageId: "u_polite" }, content: "Nothing waiting on you right now — let me know if you'd like me to queue a fresh scan. Feel free to ask anytime." },

    // 8. Resolved #needs-you question clears waiting_on_you!
    { id: "u_res_q", role: "user", createdAt: "2026-12-09T16:00:00.000Z", content: "Push paseo:s1.resolved_q forward on the OAuth callback" },
    { id: "a_res_q", role: "assistant", createdAt: "2026-12-09T16:01:00.000Z", metadata: { replyToMessageId: "u_res_q" }, content: "Waiting on you to approve the OAuth redirect URI in paseo:s1.resolved_q." },

    // 9. Idle work stays open until verified
    { id: "u_stale", role: "user", createdAt: "2026-12-05T10:00:00.000Z", content: "Tidy up legacy cron logs in paseo:s1.stale_idle" },
    { id: "a_stale", role: "assistant", createdAt: "2026-12-05T10:01:00.000Z", metadata: { replyToMessageId: "u_stale" }, content: "Sent to paseo:s1.stale_idle." },

    // 10. A later result in the same chat does not substitute for verifying a separate request
    { id: "u_sup_old", role: "user", createdAt: "2026-12-05T12:00:00.000Z", content: "Check the nightly backfill job in paseo:s1.sup_thread" },
    { id: "a_sup_old", role: "assistant", createdAt: "2026-12-05T12:01:00.000Z", metadata: { replyToMessageId: "u_sup_old" }, content: "Handed off to paseo:s1.sup_thread." },
    { id: "u_sup_new", role: "user", createdAt: "2026-12-09T17:00:00.000Z", content: "Finalize the nightly backfill job in paseo:s1.sup_thread" },
    { id: "a_sup_new", role: "assistant", createdAt: "2026-12-09T17:01:00.000Z", metadata: { replyToMessageId: "u_sup_new" }, content: "All set — verified the nightly backfill job by checking its output. The nightly backfill job returned no missing rows." }
  ];

  const state = {
    organization: {
      projects: [{ id: "brex", name: "Brex", pinned: true, matchers: ["Brex"] }]
    },
    terminalPrs: {
      "buildbetter-app/buildbetter#8812": { state: "MERGED", verifiedAt: "2026-12-09T10:30:00.000Z" }
    },
    snapshot: {
      threads: [
        { key: "paseo:s1.icons_done", title: "Sidebar icons", repo: "Spshulem/openAGI", state: "completed", lastActivityAt: "2026-12-09T13:15:00.000Z" },
        { key: "paseo:s1.resolved_q", title: "OAuth callback", repo: "Spshulem/openAGI", state: "running", lastActivityAt: "2026-12-10T17:50:00.000Z" },
        { key: "paseo:s1.stale_idle", title: "Legacy cron logs", repo: "Spshulem/openAGI", state: "idle", lastActivityAt: "2026-12-05T11:00:00.000Z" },
        { key: "paseo:s1.sup_thread", title: "Nightly backfill job", repo: "Spshulem/openAGI", state: "idle", lastActivityAt: "2026-12-09T17:05:00.000Z" }
      ]
    },
    questions: [
      {
        id: "q_resolved_oauth",
        status: "resolved",
        threadKey: "paseo:s1.resolved_q",
        resolvedAt: "2026-12-09T16:30:00.000Z",
        title: "Approve OAuth redirect URI?"
      }
    ]
  };

  const activeWork = {
    items: [
      {
        id: "aw_brex_scorecard",
        project: "Brex",
        theme: "Executive Reporting",
        goal: "Ship the quarterly enterprise scorecard exporter for Brex",
        state: "done",
        outcomeVerified: true,
        verifiedOutcome: "Scorecard exporter live in prod"
      }
    ]
  };

  const ledger = buildOwnerRequestsLedger({ messages, state, activeWork, now });
  const byMsg = (id) => ledger.items.find((r) => r.messageId === id);

  assert.equal(byMsg("u_term").prRef, "buildbetter-app/buildbetter#8812");
  assert.equal(byMsg("u_term").stage, "done");
  assert.equal(byMsg("u_term").closedBy, "auto_pr_merged");

  assert.equal(byMsg("u_aw").stage, "done");
  assert.equal(byMsg("u_aw").closedBy, "auto_active_work");
  assert.equal(byMsg("u_aw").theme, "Executive Reporting");

  assert.equal(byMsg("u_shipped").stage, "done");
  assert.equal(byMsg("u_shipped").closedBy, "auto_shipped");

  assert.equal(byMsg("u_not_shipped").stage, "moving_forward");
  assert.equal(byMsg("u_not_shipped").closedBy, null);

  assert.equal(byMsg("u_th_done").stage, "moving_forward");
  assert.equal(byMsg("u_th_done").closedBy, null);

  assert.equal(byMsg("u_q1").stage, "done");
  assert.equal(byMsg("u_q1").closedBy, "auto_answered");
  assert.equal(byMsg("u_q2").stage, "done");
  assert.equal(byMsg("u_q2").closedBy, "auto_answered");
  assert.equal(byMsg("u_q3").stage, "done");
  assert.equal(byMsg("u_q3").closedBy, "auto_answered");

  assert.equal(byMsg("u_polite").stage, "done");
  assert.equal(byMsg("u_polite").closedBy, "auto_answered");

  assert.equal(byMsg("u_res_q").stage, "moving_forward", "resolved #needs-you question clears waiting_on_you");
  assert.equal(byMsg("u_res_q").questionId, null);

  assert.equal(byMsg("u_stale").stage, "moving_forward");
  assert.equal(byMsg("u_stale").closedBy, null);

  assert.equal(byMsg("u_sup_old").stage, "moving_forward");
  assert.equal(byMsg("u_sup_old").closedBy, null);
  assert.equal(byMsg("u_sup_new").stage, "done");
  assert.equal(byMsg("u_sup_new").closedBy, "auto_shipped");

  assert.equal(ledger.counts.autoClosed, 8);

  // Manual reopen override MUST beat every auto-closure rule!
  const termId = byMsg("u_term").id;
  const awId = byMsg("u_aw").id;
  const staleId = byMsg("u_stale").id;
  const reopenedLedger = buildOwnerRequestsLedger({
    messages,
    state,
    activeWork,
    overrides: {
      [termId]: { status: "reopen", note: "Need hotfix follow-up", updatedAt: "2026-12-10T17:00:00.000Z" },
      [awId]: { status: "reopen", note: "Export column missing", updatedAt: "2026-12-10T17:05:00.000Z" },
      [staleId]: { status: "reopen", note: "Still verifying logs", updatedAt: "2026-12-10T17:10:00.000Z" }
    },
    now
  });
  for (const id of [termId, awId, staleId]) {
    const item = reopenedLedger.items.find((r) => r.id === id);
    assert.equal(item.stage, "waiting_on_you", `reopen override must beat auto-close for ${id}`);
    assert.equal(item.closedBy, null);
    assert.equal(item.ownerOverride.status, "reopen");
  }
});

test("Back-to-back follow-up consolidation folds living request threads, resolves earlier replyNeedsOwner, guards distinct PRs/threads, and persists overrides across folded IDs", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-req-consolidate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.parse("2026-12-10T18:00:00.000Z");
  const state = {
    organization: {
      projects: [
        { id: "loopit", name: "Loopit", pinned: true, repo: "buildbetter-app/buildbetter", matchers: ["Loopit"] },
        { id: "openagi", name: "openAGI", pinned: true, repo: "Spshulem/openAGI", matchers: ["openAGI"] }
      ]
    },
    snapshot: {
      threads: [
        { key: "paseo:s1.loopit_priv", title: "Loopit call privacy", repo: "buildbetter-app/buildbetter", state: "running", pr: { ref: "buildbetter-app/buildbetter#11800", state: "OPEN" } },
        { key: "paseo:s1.openagi_nav", title: "openAGI sticky nav", repo: "Spshulem/openAGI", state: "running", pr: { ref: "Spshulem/openAGI#700", state: "OPEN" } },
        { key: "paseo:s1.openagi_other", title: "openAGI push notifications", repo: "Spshulem/openAGI", state: "running", pr: { ref: "Spshulem/openAGI#701", state: "OPEN" } }
      ]
    }
  };

  const messages = [
    // Thread A (Loopit): starts waiting_on_you, then substantive follow-up resolves replyNeedsOwner, then status check stays moving_forward (not falsely auto_answered!)
    { id: "u_loop_1", role: "user", createdAt: "2026-12-10T10:00:00.000Z", content: "Fix Loopit call privacy permissions on buildbetter-app/buildbetter#11800" },
    { id: "a_loop_1", role: "assistant", createdAt: "2026-12-10T10:01:00.000Z", metadata: { replyToMessageId: "u_loop_1" }, content: "Please confirm whether private calls should stay hidden from workspace admins." },

    { id: "u_loop_2", role: "user", createdAt: "2026-12-10T10:20:00.000Z", content: "Regarding my earlier request on Loopit call privacy: yes keep private calls hidden from admins too" },
    { id: "a_loop_2", role: "assistant", createdAt: "2026-12-10T10:21:00.000Z", metadata: { replyToMessageId: "u_loop_2" }, content: "Delivered to paseo:s1.loopit_priv — agent is implementing the admin check now." },

    { id: "u_loop_3", role: "user", createdAt: "2026-12-10T11:30:00.000Z", content: "Give me a quick concrete status update on: Fix Loopit call privacy permissions (buildbetter-app/buildbetter#11800)" },
    { id: "a_loop_3", role: "assistant", createdAt: "2026-12-10T11:31:00.000Z", metadata: { replyToMessageId: "u_loop_3" }, content: "CI is still running on #11800 after the latest push." },

    // Thread B & C (openAGI): 10 minutes apart on SAME project BUT different explicit PRs (#700 vs #701) -> MUST NOT FOLD!
    { id: "u_pr700", role: "user", createdAt: "2026-12-10T12:00:00.000Z", content: "Fix sticky header in openAGI PR Spshulem/openAGI#700" },
    { id: "a_pr700", role: "assistant", createdAt: "2026-12-10T12:01:00.000Z", metadata: { replyToMessageId: "u_pr700" }, content: "Sent to paseo:s1.openagi_nav." },

    { id: "u_pr701", role: "user", createdAt: "2026-12-10T12:10:00.000Z", content: "Fix push notification sound in openAGI PR Spshulem/openAGI#701" },
    { id: "a_pr701", role: "assistant", createdAt: "2026-12-10T12:11:00.000Z", metadata: { replyToMessageId: "u_pr701" }, content: "Sent to paseo:s1.openagi_other." },

    // Thread D (openAGI back-to-back burst within 90 min, no conflicting PR/thread) -> FOLDS!
    { id: "u_burst_1", role: "user", createdAt: "2026-12-10T15:00:00.000Z", content: "Polish the openAGI dark mode contrast on request cards" },
    { id: "a_burst_1", role: "assistant", createdAt: "2026-12-10T15:01:00.000Z", metadata: { replyToMessageId: "u_burst_1" }, content: "Looking at dark mode contrast tokens now." },

    { id: "u_burst_2", role: "user", createdAt: "2026-12-10T15:25:00.000Z", content: "Also bump the openAGI card badge border opacity so it pops" },
    { id: "a_burst_2", role: "assistant", createdAt: "2026-12-10T15:26:00.000Z", metadata: { replyToMessageId: "u_burst_2" }, content: "All set — verified dark mode contrast and badge border opacity. The dark mode contrast and badge border opacity checks passed." }
  ];

  const ledger = buildOwnerRequestsLedger({ messages, state, now });
  assert.equal(ledger.items.length, 4, "7 user turns consolidate cleanly into 4 living request threads");
  assert.equal(ledger.counts.turnsConsolidated, 3);

  const loopit = ledger.items.find((r) => r.rootMessageId === "u_loop_1");
  assert.ok(loopit);
  assert.equal(loopit.turnCount, 3);
  assert.equal(loopit.mergedIds.length, 3);
  assert.equal(loopit.messageId, "u_loop_3");
  assert.equal(loopit.turns.length, 3);
  assert.match(loopit.latestSummary, /quick concrete status update/i);
  assert.equal(loopit.stage, "moving_forward", "follow-up B resolved A's replyNeedsOwner, and status check C did NOT falsely auto-close ongoing PR work");
  assert.equal(loopit.closedBy, null);

  // Distinct PRs on same project stay separate
  assert.ok(ledger.items.find((r) => r.prRef === "Spshulem/openAGI#700"));
  assert.ok(ledger.items.find((r) => r.prRef === "Spshulem/openAGI#701"));

  // Back-to-back burst folds and closes cleanly when final turn ships
  const burst = ledger.items.find((r) => r.rootMessageId === "u_burst_1");
  assert.ok(burst);
  assert.equal(burst.turnCount, 2);
  assert.equal(burst.stage, "done");
  assert.equal(burst.closedBy, "auto_shipped");

  // Store persists status override cleanly when applied to a FOLDED child ID!
  const store = new RequestsLedgerStore({ dataDir: dir });
  store.recordCaptured(ledger.items);
  const childId = loopit.mergedIds[2];
  assert.notEqual(childId, loopit.id);
  store.setStatus(childId, { status: "done", note: "Closed via child ID", now: now + 1000 });

  const afterChildClose = buildOwnerRequestsLedger({
    messages,
    state,
    overrides: store.getOverrides(),
    now: now + 2000
  });
  const loopitAfter = afterChildClose.items.find((r) => r.id === loopit.id);
  assert.equal(loopitAfter.stage, "done");
  assert.equal(loopitAfter.closedBy, "owner_override");
  assert.equal(loopitAfter.statusReason, "Closed via child ID");
});

test("Routes share supervisor.requestsLedger, find owners of completed work, emit requests-updated, and Supervisor tools fleet_requests & fleet_update_request work end-to-end", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-req-tools-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.parse("2026-12-10T18:00:00.000Z");
  const messages = [
    { id: "u_t1", role: "user", createdAt: "2026-12-10T16:00:00.000Z", content: "Deploy the Brex enterprise CSV export worker" },
    { id: "a_t1", role: "assistant", createdAt: "2026-12-10T16:01:00.000Z", metadata: { replyToMessageId: "u_t1" }, content: "Handed off to Brex export session." },
    { id: "u_t2", role: "user", createdAt: "2026-12-10T16:30:00.000Z", content: "Fix openAGI sidebar unread count badge" },
    { id: "a_t2", role: "assistant", createdAt: "2026-12-10T16:31:00.000Z", metadata: { replyToMessageId: "u_t2" }, content: "Handed off to openAGI UI session." }
  ];

  const sup = new FleetSupervisor({
    dataDir: dir,
    deps: { now: () => now },
    config: { paseo: { enabled: false } }
  });
  sup.deps.getSupervisorChatMessages = () => messages;
  sup.upsertProject({ name: "Brex", pinned: true, matchers: ["Brex"] });
  sup.upsertProject({ name: "openAGI", pinned: true, matchers: ["openAGI"] });

  const emitted = [];
  const origEmit = sup.emitFleet.bind(sup);
  sup.emitFleet = (evt, payload) => {
    emitted.push(evt);
    return origEmit(evt, payload);
  };

  // An owner must remain identifiable even after they finish the work.
  const tracked = sup.activeWork.trackWork({
    project: "Brex", kind: "standing", goal: messages[0].content, originalAsk: messages[0].content,
    threadKey: "coding:export-worker"
  });
  await sup.activeWork.actOnWork(tracked.item.id, { op: "confirm_done" });
  assert.equal(sup.getActiveWork().items.length, 0);
  const route = createFleetRoute({
    supervisor: sup,
    dataDir: dir,
    getSupervisorChatMessages: () => messages
  });
  const getRes = await route("GET", "/fleet/api/requests", new URL("http://127.0.0.1/fleet/api/requests?project=Brex"), async () => ({}));
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.items[0].threadKey, "coding:export-worker");
  assert.equal(getRes.body.items.length, 1);
  assert.equal(getRes.body.items[0].project, "Brex");

  const brexReqId = getRes.body.items[0].id;
  const postRes = await route(
    "POST",
    `/fleet/api/requests/${brexReqId}/status`,
    new URL(`http://127.0.0.1/fleet/api/requests/${brexReqId}/status`),
    async () => ({ status: "done", note: "Shipped via route" })
  );
  assert.equal(postRes.status, 200);
  assert.ok(emitted.includes("requests-updated"), "POST /fleet/api/requests/:id/status emits requests-updated");
  assert.equal(sup.requestsLedger.getOverrides()[brexReqId]?.status, "done", "route shares supervisor.requestsLedger");

  // Register unified Supervisor tool: fleet_requests (list + update within 128-tool cap)
  const registry = new ToolRegistry();
  registry.bindPendingActions(new PendingActionStore({ dir: path.join(dir, "pending") }));
  registerFleetTools(registry, sup);

  const reqTool = registry.get("fleet_requests");
  assert.ok(reqTool);
  assert.equal(reqTool.needsConfirmation, true);
  assert.equal(reqTool.sideEffects, false);
  assert.equal(reqTool.sideEffectsFor({ action: "list" }), false);
  assert.equal(reqTool.sideEffectsFor({ action: "update" }), true);
  assert.equal(reqTool.confirmationRequired({ action: "list" }), false);
  assert.equal(reqTool.confirmationRequired({ action: "update" }), true);
  assert.equal(reqTool.supervisorAutoApprove, true);

  // fleet_requests filters by status=open (should only show openAGI since Brex was marked done)
  const listOpen = await registry.invoke("fleet_requests", { action: "list", status: "open" });
  assert.equal(listOpen.ok, true);
  assert.equal(registry.pendingActions.list({ status: "pending" }).length, 0, "read-only listing creates no approval card");
  assert.equal(listOpen.result.items.length, 1);
  assert.equal(listOpen.result.items[0].project, "openAGI");

  const openAgiReqId = listOpen.result.items[0].id;
  const updRes = await registry.invoke(
    "fleet_requests",
    { action: "update", id: openAgiReqId, status: "done", note: "Verified badge fix live" },
    { __confirmed: true, __owner: { verified: true, via: "owner" } }
  );
  assert.equal(updRes.ok, true);
  assert.equal(updRes.result.ok, true);
  assert.equal(updRes.result.override.status, "done");

  const listAfter = await registry.invoke("fleet_requests", { action: "list", status: "open" });
  assert.equal(listAfter.ok, true);
  assert.equal(listAfter.result.items.length, 0);

  // Unregister cleanly when supervisor is null
  registerFleetTools(registry, null);
  assert.equal(registry.has("fleet_requests"), false);
});
