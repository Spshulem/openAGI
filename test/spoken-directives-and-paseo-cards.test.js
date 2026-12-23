import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isSupervisorActionableDirective, ownerPrincipal } from "../src/owner-authority.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { shouldHoldForContext } from "../src/fleet/decision-context.js";
import { FleetStore } from "../src/fleet/store.js";
import { decideThread } from "../src/fleet/policy.js";
import { REWRITE_ONLY_KINDS } from "../src/fleet/proactive-gate.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-spoken-paseo-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("spoken dictation directives with fillers like 'like' auto-authorize fleet_send_message under session_messaging=auto while passive questions and vetoes stay gated", async () => {
  const dictatedPrompt =
    "Any blog post that we did not create should not be on our blog. I only want that reference there. " +
    "So like remove any we shouldn't have any duplicate so anything only the stuff that we've generated should be on our blog " +
    "and then anything That they were previously had can be on the guides or whatever is owned by Squarespace. " +
    "So let's like deduplicate that stuff. And then can we do like a performance? Like I'm looking at a report that someone sent " +
    "and they're claiming that our performance went up by like 25% over November. And I'm curious how much is that attributed to the guides?";

  assert.equal(isSupervisorActionableDirective(dictatedPrompt), true);

  // Additional spoken cleanup / report forms
  assert.equal(isSupervisorActionableDirective("Let's kind of consolidate those duplicate pages."), true);
  assert.equal(isSupervisorActionableDirective("Can you do like a quick performance report?"), true);
  assert.equal(isSupervisorActionableDirective("Those migrated posts should not be on our blog."), true);
  assert.equal(isSupervisorActionableDirective("I only want generated posts shown there."), true);

  // Passive questions & vetoes MUST stay false
  assert.equal(isSupervisorActionableDirective("what did the Strictly Explora agent say?"), false);
  assert.equal(isSupervisorActionableDirective("is anything actually working on their side?"), false);
  assert.equal(isSupervisorActionableDirective("don't touch the blog, just list duplicates"), false);
  assert.equal(isSupervisorActionableDirective("no, wait until I review it"), false);
  assert.equal(isSupervisorActionableDirective("can you list the posts on our blog?"), false);

  // End-to-end ToolRegistry gate under read-tainted turn with session_messaging: "auto"
  const sent = [];
  const pendingActions = new PendingActionStore();
  const registry = new ToolRegistry();
  registry.pendingActions = pendingActions;
  registry.register({
    name: "fleet_send_message",
    source: "fleet",
    needsConfirmation: true,
    sideEffects: true,
    supervisorAutoApprove: true,
    summarize: (args) => `Send to ${args.targetKey}`,
    handler: async (args) => {
      sent.push(args);
      return { ok: true, status: "sent" };
    }
  });

  const baseCtx = {
    sessionId: "devices:supervisor:main",
    __owner: ownerPrincipal("owner"),
    runtime: {
      fleetSupervisor: {
        store: {
          preferences: () => ({
            autoApprove: true,
            autoApproveCategories: { session_messaging: "auto" }
          })
        }
      }
    }
  };

  // Dictated directive runs immediately without awaiting_owner_confirmation
  const allowed = await registry.invoke(
    "fleet_send_message",
    { targetKey: "paseo:srv_YPz.explora", message: "Dedupe migrated blog posts into a PR and run a November performance report." },
    { ...baseCtx, __turn: { intent: dictatedPrompt, untrusted: true, isSupervisorThread: true, supervisorAutoApprove: true } }
  );
  assert.equal(allowed.ok, true);
  assert.equal(allowed.result.status, "sent");
  assert.equal(sent.length, 1);

  // Vetoed prompt stays gated
  const blocked = await registry.invoke(
    "fleet_send_message",
    { targetKey: "paseo:srv_YPz.explora", message: "Dedupe blog posts." },
    { ...baseCtx, __turn: { intent: "don't touch the blog, just list duplicates", untrusted: true, isSupervisorThread: true, supervisorAutoApprove: true } }
  );
  assert.equal(blocked.ok, true);
  assert.equal(blocked.result.status, "awaiting_owner_confirmation");
  assert.equal(sent.length, 1);
});

test("live interactive agent-card and prompt cards are never held by gateDecisionContext or shouldHoldForContext", async (t) => {
  const ctx = { askType: "decision", complete: false, missing: ["progress", "blocked"] };
  const now = Date.parse("2026-12-22T00:15:30.000Z");
  const req = { at: "2026-12-22T00:15:26.000Z", sent: true, missing: ["progress", "blocked"] };

  assert.equal(shouldHoldForContext({ kind: "agent-card", contextRequest: req }, ctx, now), false);
  assert.equal(shouldHoldForContext({ kind: "prompt", contextRequest: req }, ctx, now), false);
  assert.equal(shouldHoldForContext({ kind: "agent-ask", meta: { paseoPermissionId: "permission-123" }, contextRequest: req }, ctx, now), false);
  // Non-card agent-ask with incomplete context still holds when a context request was sent.
  assert.equal(shouldHoldForContext({ kind: "agent-ask", contextRequest: req }, ctx, now), true);

  const supervisor = new FleetSupervisor({
    dataDir: tempDir(t),
    config: { paseo: { enabled: false } },
    deps: { getSupervisorChatMessages: () => [] }
  });
  const gated = await supervisor.gateDecisionContext(
    {
      id: "fq_card_1",
      kind: "agent-card",
      threadKey: "paseo:srv.5c7b45cd",
      title: "Run where (2 open)",
      body: "Where should I run Steel?",
      options: ["My MacBook (Recommended)", "buildbot3", "Dismiss"],
      meta: { app: "paseo", paseoPermissionId: "permission-31a2" }
    },
    { byKey: new Map(), budgetLeft: 2, started: now }
  );
  assert.equal(gated.hold, false);
  assert.equal(gated.sent, false);
});

test("cardIntent and FleetStore preserve all structured multi-choice questions and options without clipping", (t) => {
  const now = Date.parse("2026-12-22T00:15:00.000Z");
  const thread = {
    key: "paseo:srv.5c7b45cd",
    kind: "paseo",
    title: "Kudos integration questions & call reply",
    repo: "buildbetter-app/docs",
    agentStatus: "waiting",
    lastActivityAt: new Date(now).toISOString(),
    meta: {
      pendingCard: {
        app: "paseo",
        cardId: "permission-31a2",
        requestId: "permission-31a2",
        at: new Date(now).toISOString(),
        items: [
          {
            itemId: "permission-31a2:0",
            header: "Run where",
            question: "Where should I run the Steel browser and impersonate.sh?",
            options: ["My MacBook (Recommended)", "buildbot3", "Another SSH host"],
            multiSelect: false,
            freeText: true,
            at: new Date(now).toISOString()
          },
          {
            itemId: "permission-31a2:1",
            header: "Sign-in",
            question: "Should I use the same sign-in as before (Melanie in Kudos production)?",
            options: ["Same as before (Recommended)", "Different account"],
            multiSelect: false,
            freeText: true,
            at: new Date(now).toISOString()
          }
        ]
      }
    }
  };
  const decision = decideThread(
    { state: "needs-human", reason: "agent asks: question card", ask: { topic: "decision", card: thread.meta.pendingCard } },
    thread,
    { now, mode: "auto" }
  );
  assert.equal(decision.question.kind, "agent-card");
  assert.match(decision.question.body, /Where should I run the Steel browser/);
  assert.match(decision.question.body, /Sign-in: Should I use the same sign-in as before/);
  assert.match(decision.question.body, /1\. Same as before \(Recommended\)/);
  assert.match(decision.question.body, /2\. Different account/);
  assert.equal(decision.question.meta.items.length, 2);

  // Store must persist meta.items as structured objects and keep paseoPermissionId + projectPriority even with >12 keys
  const store = new FleetStore({ dir: tempDir(t) });
  const saved = store.upsertQuestion({
    ...decision.question,
    meta: {
      ...decision.question.meta,
      extra1: "a",
      extra2: "b",
      extra3: "c",
      projectPriority: "high"
    }
  });
  assert.equal(Array.isArray(saved.meta.items), true);
  assert.equal(saved.meta.items.length, 2);
  assert.equal(saved.meta.items[1].question, "Should I use the same sign-in as before (Melanie in Kudos production)?");
  assert.deepEqual(saved.meta.items[1].options, ["Same as before (Recommended)", "Different account"]);
  assert.equal(saved.meta.paseoPermissionId, "permission-31a2");
  assert.equal(saved.meta.projectPriority, "high");
});

test("agent_question_card is rewrite-only (guaranteed delivery) and newly surfaced Paseo agent-card posts once to Supervisor chat", async (t) => {
  assert.equal(REWRITE_ONLY_KINDS.has("agent_question_card"), true);

  const dataDir = tempDir(t);
  const posted = [];
  const dedupeSeen = new Set();
  const now = Date.parse("2026-12-22T00:20:00.000Z");
  const waitingThread = {
    key: "paseo:srv.5c7b45cd",
    kind: "paseo",
    id: "5c7b45cd",
    title: "Kudos integration questions & call reply",
    repo: "buildbetter-app/docs",
    agentStatus: "waiting",
    lastActivityAt: new Date(now).toISOString(),
    lastAgentAt: new Date(now).toISOString(),
    lastAgentText: "Waiting for your answer.",
    prRefs: [],
    openTasks: [],
    meta: {
      serverId: "srv",
      pendingCard: {
        app: "paseo",
        cardId: "perm-1",
        requestId: "perm-1",
        at: new Date(now).toISOString(),
        items: [
          { itemId: "perm-1:0", header: "Run where", question: "Where should I run Steel?", options: ["My MacBook (Recommended)", "buildbot3"], multiSelect: false, freeText: true, at: new Date(now).toISOString() },
          { itemId: "perm-1:1", header: "Sign-in", question: "Use same sign-in?", options: ["Same as before", "Different"], multiSelect: false, freeText: true, at: new Date(now).toISOString() }
        ]
      }
    }
  };
  const supervisor = new FleetSupervisor({
    dataDir,
    config: { mode: "auto", paseo: { enabled: true }, review: { enabled: false } },
    deps: {
      now: () => now,
      getSupervisorChatMessages: () => [],
      listCodexThreads: async () => [],
      listClaudeThreads: async () => [],
      listConductorThreads: async () => [],
      listAntigravityThreads: async () => [],
      listPaseoThreads: async () => [waitingThread],
      listWorkbenchThreads: async () => [],
      readCodexLbErrors: async () => [],
      findLocalHeavyVerification: async () => [],
      probeBuildBot3: async () => null,
      checkLb: async () => null,
      fetchPrStates: async () => new Map(),
      fetchPrProbes: async () => new Map(),
      fetchPrStateLite: async () => null,
      listOpenPrsForRepo: async () => [],
      executor: {
        deliver: async () => ({ status: "sent", route: "paseo-send", detail: "ok" }),
        probe: async () => ({ mode: "paseo", ready: true, detail: "ok", apps: {} })
      }
    }
  });
  supervisor.postSupervisorChatUpdate = async (content, opts = {}) => {
    if (opts.dedupeKey && dedupeSeen.has(opts.dedupeKey)) {
      return { posted: false, deduped: true };
    }
    if (opts.dedupeKey) dedupeSeen.add(opts.dedupeKey);
    posted.push({ content, opts });
    return { posted: true };
  };

  await supervisor.tick({ now });
  await supervisor.tick({ now: now + 30_000 });

  assert.equal(posted.length, 1, `expected exactly 1 deduped chat post, got ${posted.length}`);
  assert.equal(posted[0].opts.metadata.kind, "agent_question_card");
  assert.match(posted[0].content, /Kudos integration questions/);
  assert.match(posted[0].content, /\*\*Question 1:\*\* Where should I run Steel\?/);
  assert.match(posted[0].content, /\*\*Question 2:\*\* Use same sign-in\?/);
  assert.match(posted[0].content, /My MacBook \(Recommended\)/);
  assert.match(posted[0].content, /Same as before/);
  assert.match(posted[0].content, /Pick an option below/);
  assert.equal(Array.isArray(posted[0].opts.metadata.decisionCards), true);
  assert.equal(posted[0].opts.metadata.decisionCards.length, 2);
  assert.deepEqual(
    posted[0].opts.metadata.decisionCards[0].options.map((o) => o.reply),
    ["Question 1: 1", "Question 1: 2"]
  );
  assert.equal(posted[0].opts.metadata.decisionCards[0].options[0].style, "primary");
  assert.deepEqual(
    posted[0].opts.metadata.decisionCards[1].options.map((o) => o.reply),
    ["Question 2: 1", "Question 2: 2"]
  );
});
