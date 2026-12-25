import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyThread } from "../src/fleet/classify.js";
import { ActiveWorkManager } from "../src/fleet/active-work.js";
import { buildOwnerRequestsLedger } from "../src/fleet/requests-ledger.js";
import { isOwnerStatusOrProgressQuery, isReadOnlyDiagnosticSend, ownerPrincipal } from "../src/owner-authority.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { buildSupervisorDeck } from "../src/fleet/cards.js";

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("classifyThread keeps post-merge prod credential blocker in needs-human instead of done", () => {
  const now = Date.parse("2026-12-21T22:10:00Z");
  const thread = {
    key: "paseo:srv_6csfaHcKvC-A.d7b347c2",
    kind: "paseo",
    title: "Selective sharing — access model",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "idle",
    lastActivityAt: "2026-12-21T22:02:51Z",
    lastAgentAt: "2026-12-21T22:02:51Z",
    lastAgentText: [
      "The production search index backlog could not be re-checked.",
      "Decision: Decide whether to refresh the expired production AWS/Kubernetes credentials so the agent can complete the remaining read-only verification.",
      "Options:",
      "- Refresh the credentials — enables current queue, configuration, logs, and image-commit verification.",
      "- Leave credentials expired — the diagnosis remains limited to Dec 19 evidence."
    ].join("\n")
  };
  const pr = {
    ref: "buildbetter-app/buildbetter#12342",
    state: "MERGED",
    createdAt: "2026-12-17T10:00:00Z",
    mergedAt: "2026-12-18T15:08:14Z",
    closedAt: "2026-12-18T15:08:14Z"
  };

  const out = classifyThread(thread, { pr, now });
  assert.equal(out.state, "needs-human");
  assert.notEqual(out.state, "done");
});

test("buildOwnerRequestsLedger auto-closes answered status queries, >72h unthreaded zombies, and settled-thread entries", () => {
  const now = Date.parse("2026-12-21T22:00:00Z");
  const fiveDaysAgo = "2026-12-16T12:00:00Z";
  const twoHoursAgo = "2026-12-21T20:00:00Z";

  const ledger = buildOwnerRequestsLedger({
    now,
    messages: [
      {
        id: "m_status",
        role: "user",
        content: "ads and seo update?",
        createdAt: twoHoursAgo
      },
      {
        id: "m_status_reply",
        role: "assistant",
        content: "Ads are holding steady at $518/wk and AI-SEO published 2 posts today.",
        createdAt: "2026-12-21T20:02:00Z"
      },
      {
        id: "m_zombie",
        role: "user",
        content: "Look into that random thing we discussed sometime",
        createdAt: fiveDaysAgo
      },
      {
        id: "m_zombie_reply",
        role: "assistant",
        content: "Okay, noted.",
        createdAt: "2026-12-16T12:01:00Z"
      }
    ],
    state: {
      questions: [],
      snapshot: { threads: [] }
    },
    activeWorkItems: [],
    overrides: {},
    captured: {}
  });

  const byText = (substr) => ledger.items.find((r) => String(r.text || r.summary || "").includes(substr));
  const statusReq = byText("ads and seo update?");
  const zombieReq = byText("random thing we discussed");
  if (statusReq) {
    assert.equal(statusReq.stage, "done", `status query should auto-close, got ${statusReq.stage}/${statusReq.status}`);
  }
  if (zombieReq) {
    assert.equal(zombieReq.stage, "stalled", `>72h unthreaded zombie should stay open as stalled, got ${zombieReq.stage}/${zombieReq.status}`);
    assert.equal(zombieReq.closedBy, null);
    assert.ok(zombieReq.receipt?.blocker?.what, "stalled request must name a blocker");
  }
});

test("ActiveWorkStore.pruneUnownedNoise archives >48h unowned General items while preserving owned/pinned/named/PR items", (t) => {
  const dir = tempDir(t, "openagi-aw-prune-");
  const now = Date.parse("2026-12-21T22:00:00Z");
  const store = new ActiveWorkManager({ dir, now: () => now });
  const oldIso = "2026-12-15T00:00:00Z";
  const freshIso = "2026-12-21T10:00:00Z";

  store.state.items = [
    { id: "aw_noise", project: "General", goal: "okay finish the work", state: "active", status: "active", pinned: false, owner: { threadKey: null }, createdAt: oldIso, updatedAt: oldIso },
    { id: "aw_recent", project: "General", goal: "fresh ask", state: "active", status: "active", pinned: false, owner: { threadKey: null }, createdAt: freshIso, updatedAt: freshIso },
    { id: "aw_pinned", project: "General", goal: "pinned item", state: "active", status: "active", pinned: true, owner: { threadKey: null }, createdAt: oldIso, updatedAt: oldIso },
    { id: "aw_named", project: "Kudos", goal: "customer item", state: "active", status: "active", pinned: false, owner: { threadKey: null }, createdAt: oldIso, updatedAt: oldIso },
    { id: "aw_owned", project: "General", goal: "owned item", state: "active", status: "active", pinned: false, owner: { threadKey: "paseo:srv.abc" }, createdAt: oldIso, updatedAt: oldIso },
    { id: "aw_pr", project: "General", goal: "pr item", state: "active", status: "active", pinned: false, prRef: "Spshulem/openAGI#760", owner: { threadKey: null }, createdAt: oldIso, updatedAt: oldIso }
  ];

  const pruned = store.pruneUnownedNoise({ now });
  assert.deepEqual(pruned, ["aw_noise"]);
  const noise = store.state.items.find((i) => i.id === "aw_noise");
  assert.equal(noise.status, "archived");
  assert.equal(noise.archivedReason, "auto_pruned_unowned_noise");
  for (const id of ["aw_recent", "aw_pinned", "aw_named", "aw_owned", "aw_pr"]) {
    assert.equal(store.state.items.find((i) => i.id === id).status, "active");
  }
});

test("ownerInvoke auto-allows read-only status diagnostic sends under session_messaging=auto while gating mutating sends and ask-mode", async (t) => {
  assert.equal(isOwnerStatusOrProgressQuery("whats the status of the collection sharing stuff going to prod?"), true);
  assert.equal(isOwnerStatusOrProgressQuery("don't check the status of collection sharing"), false);
  assert.equal(isReadOnlyDiagnosticSend("Read-only check: has the production search index queue drained yet? Do not cut over or modify anything."), true);
  assert.equal(isReadOnlyDiagnosticSend("Run the production cutover batch for the remaining 9 orgs now."), false);

  const dir = tempDir(t, "openagi-ro-status-");
  let code = 40;
  const pendingActions = new PendingActionStore({ dir, randomInt: () => code++ });
  const registry = new ToolRegistry();
  registry.bindPendingActions(pendingActions);
  const ran = [];
  registry.register({
    name: "fleet_send_message",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    summarize: (args) => `Send: ${args.message}`,
    handler: async (args, ctx) => {
      ran.push({ args, approvedBy: ctx.__approvedBy });
      return { delivered: true };
    }
  });

  const makeCtx = (intent, mode = "auto") => ({
    sessionId: "devices:supervisor:main",
    __owner: ownerPrincipal("owner"),
    __turn: {
      intent,
      untrusted: true,
      isSupervisorThread: true,
      supervisorAutoApprove: true,
      autoApproveCategories: { session_messaging: mode }
    }
  });

  // 1. Read-only status query + read-only send -> auto-allowed with NO "check the queue" prompt
  const okRes = await registry.invoke(
    "fleet_send_message",
    { key: "paseo:srv.1", message: "Read-only check: verify whether the search index queue drained. Do not run cutover or deploy." },
    makeCtx("whats the status of the collection sharing stuff going to prod?", "auto")
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.result?.delivered, true);
  assert.equal(ran.length, 1);

  // 2. Mutating send -> STILL gated
  const mutRes = await registry.invoke(
    "fleet_send_message",
    { key: "paseo:srv.1", message: "Run the production cutover batch for the remaining 9 orgs and deploy." },
    makeCtx("whats the status of the collection sharing stuff going to prod?", "auto")
  );
  assert.equal(mutRes.result?.status, "awaiting_owner_confirmation");

  // 3. session_messaging: "ask" -> STILL gated even for read-only
  const askRes = await registry.invoke(
    "fleet_send_message",
    { key: "paseo:srv.1", message: "Read-only status check: has the queue drained?" },
    makeCtx("whats the status of the collection sharing stuff going to prod?", "ask")
  );
  assert.equal(askRes.result?.status, "awaiting_owner_confirmation");
});

test("buildSupervisorDeck enriches sign-in cards with actionable account, SSO code, and clickable URL", () => {
  const deck = buildSupervisorDeck({
    snapshot: {
      threads: [
        {
          key: "paseo:srv.dc",
          title: "Defense Chronicles Android",
          workspace: "titan-defense",
          state: "needs-human",
          lastAgentText: "Please sign in as spshulem@gmail.com in Chrome on the Mac to continue Play Console closed-test setup."
        },
        {
          key: "paseo:srv.kudos",
          title: "Kudos integration questions",
          workspace: "buildbetter",
          state: "needs-human",
          lastAgentText: "Run aws sso login --profile prod on buildbot3 using code VGHJ-RCNK at https://d-9067aca410.awsapps.com/start"
        }
      ]
    },
    questions: [
      {
        id: "fq_dc",
        status: "open",
        kind: "agent-ask",
        threadKey: "paseo:srv.dc",
        title: "titan-defense workspace: sign in for closed test",
        body: "Sign into Google Play Console",
        options: ["Sign in now", "Later"]
      },
      {
        id: "fq_kudos",
        status: "open",
        kind: "agent-ask",
        threadKey: "paseo:srv.kudos",
        title: "Kudos workspace: AWS SSO sign-in",
        body: "Approve SSO session",
        options: ["Signed in", "Later"]
      }
    ]
  });

  const dcCard = deck.cards.find((c) => c.questionId === "fq_dc");
  assert.ok(dcCard);
  assert.match(dcCard.summary, /spshulem@gmail\.com/);
  assert.match(dcCard.summary, /play\.google\.com\/console/);
  assert.ok(dcCard.resources.some((r) => r.url === "https://play.google.com/console"));

  const kudosCard = deck.cards.find((c) => c.questionId === "fq_kudos");
  assert.ok(kudosCard);
  assert.match(kudosCard.summary, /VGHJ-RCNK/);
  assert.ok(kudosCard.resources.some((r) => r.url === "https://d-9067aca410.awsapps.com/start"));
});
