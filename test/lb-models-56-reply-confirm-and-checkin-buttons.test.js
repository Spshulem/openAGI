import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeProxyAvailableProviders, pickHealthyProviderAndModel, clearProxyHealthCache } from "../src/fleet/proxy-health.js";
import { BudgetGuard } from "../src/budget-guard.js";
import { synthesizeDecisionCardsFromProactiveText } from "../src/fleet/supervisor.js";
import { __stripDanglingTruncateTestOnly } from "../src/fleet/human-update.js";
import { assistantProposedActionOrQuestion, isConversationalAssentOrChoice, ownerPrincipal } from "../src/owner-authority.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { resolveRepliedAssistantMessage } from "../src/agent-host.js";

test("Claude Opus 5.6 and Sonnet 5.6 have pricing and rank above 5.5 in proxy-health", async (t) => {
  clearProxyHealthCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-bg-56-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const guard = new BudgetGuard({ storePath: path.join(dir, "usage.json"), ledger: { record: () => {} } });
  assert.equal(guard.priceFor("claude-opus-5-6").in, 4);
  assert.equal(guard.priceFor("claude-sonnet-5-6").in, 3);

  let calls = 0;
  const env = { ANTHROPIC_BASE_URL: "http://127.0.0.1:8318", ANTHROPIC_AUTH_TOKEN: "test-tok" };
  const health = await probeProxyAvailableProviders({
    env,
    forceRefresh: true,
    fetchImpl: async () => {
      calls += 1;
      // Simulate one transient network failure then success (retry-once)
      if (calls === 1) throw new Error("socket hang up");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: "claude-opus-5-5", owned_by: "anthropic" },
            { id: "claude-sonnet-5-5", owned_by: "anthropic" },
            { id: "claude-sonnet-5-6", owned_by: "anthropic" },
            { id: "claude-opus-5-6", owned_by: "anthropic" }
          ]
        })
      };
    }
  });
  assert.equal(calls, 2);
  assert.equal(health.checked, true);
  assert.ok(health.providerModels.claude.includes("claude-opus-5-6"));
  assert.ok(health.providerModels.claude.includes("claude-sonnet-5-6"));

  // When claude-opus-5-5 is excluded (no preferredModel bonus), baseRank picks 5-6 ahead of sonnet-5-6 and sonnet-5-5.
  const pick = pickHealthyProviderAndModel({
    failedProvider: "claude",
    failedModel: "claude-opus-5-5",
    proxyHealth: health,
    preferences: null,
    allowedProviders: ["claude"],
    forceCrossProvider: false
  });
  assert.equal(pick.model, "claude-opus-5-6");

  // Also verify explicit claude-opus-5-6 preference wins cleanly.
  const pickPref = pickHealthyProviderAndModel({
    failedProvider: "codex",
    failedModel: "gpt-6.3-astra",
    proxyHealth: health,
    preferences: { providerPriority: [{ provider: "claude", model: "claude-opus-5-6" }] },
    allowedProviders: ["claude"],
    forceCrossProvider: true
  });
  assert.equal(pickPref.model, "claude-opus-5-6");
});

test("synthesizeDecisionCardsFromProactiveText builds clickable 1/2/3 buttons from Scale Wave-style prompts", () => {
  const scaleWaveText = [
    "**Scale Wave PR 1 (unlimited streaming import & sync) — needs your pick**",
    "Codex found a display bug. Codex recommends a separate UI follow-up.",
    "1. Accept a separate UI follow-up and settle the scope question here",
    "2. Keep the PR unmerged until the UI owner fixes it",
    "3. Authorize a narrow picker fix plus browser QA in this PR",
    "**How to answer:** Reply \"1\", \"2\" or \"3\" (1 is the recommendation), or tap your choice in Needs You."
  ].join("\n");
  const cards = synthesizeDecisionCardsFromProactiveText(scaleWaveText, { messageId: "msg_sw_1", targetThreadKey: "paseo:srv_1.sw" });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].options.length, 3);
  assert.equal(cards[0].options[0].reply, "1");
  assert.equal(cards[0].options[0].style, "primary");
  assert.equal(cards[0].options[1].reply, "2");
  assert.equal(cards[0].options[2].reply, "3");

  // Also works with quoted choices when there is no numbered list
  const bobText = [
    "**Bob unified chat experience — blocked on your call**",
    "Paused on starting BoB tasks.",
    "**How to answer:** Reply \"yes, start them\" to kick off, or \"no, keep them off\" to leave them disabled."
  ].join("\n");
  const bobCards = synthesizeDecisionCardsFromProactiveText(bobText, { messageId: "msg_bob_1" });
  assert.equal(bobCards.length, 1);
  assert.deepEqual(bobCards[0].options.map((o) => o.reply), ["yes, start them", "no, keep them off"]);
});

test("truncateAtSentence strips dangling bold/numbered openers like '**1.'", () => {
  const src = "All five items are with agents, and I already have the root cause for item 1: email Send from the iPhone/Mac app is broken. Nothing has been merged, deployed or sent; the CAS draft is still waiting for Spencer's review. **1. Extra details follow here**";
  const out = __stripDanglingTruncateTestOnly(src, 218);
  assert.doesNotMatch(out, /\*\*1\.?…$/);
  assert.doesNotMatch(out, /\*\*…$/);
});

test("direct thread-reply pick '1' to proactive pick card skips yes-NN double confirmation for fleet_send_message", async () => {
  const pickPrompt = [
    "**Scale Wave PR 1 — needs your pick**",
    "1. Accept a separate UI follow-up",
    "2. Keep PR unmerged",
    "**How to answer:** Reply \"1\" or \"2\" (1 is the recommendation)."
  ].join("\n");
  assert.equal(assistantProposedActionOrQuestion(pickPrompt), true);
  assert.equal(isConversationalAssentOrChoice("1", pickPrompt), true);

  let sent = 0;
  const reg = new ToolRegistry();
  reg.register({
    name: "fleet_send_message",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    parameters: { type: "object", properties: { key: { type: "string" }, message: { type: "string" } }, required: ["key", "message"] },
    summarize: (args) => `Send to ${args.key}: ${args.message}`,
    handler: async () => {
      sent += 1;
      return { ok: true, status: "sent" };
    }
  });
  const turn = {
    intent: "1",
    isSupervisorThread: true,
    supervisorAutoApprove: true,
    modelCheckinPending: true,
    repliedToAssistant: true,
    previousAssistantText: pickPrompt
  };
  const res = await reg.invoke(
    "fleet_send_message",
    { key: "paseo:srv_1.sw", message: "Option 1 accepted — leave the picker alone and document the bug." },
    { __owner: { via: "desktop", id: "owner" }, __turn: turn }
  );
  assert.equal(res.ok, true);
  assert.equal(res.awaiting_confirmation, undefined);
  assert.equal(sent, 1);
});

test("resolveRepliedAssistantMessage falls back to archived assistant parentMsg and ignores non-assistant parents", () => {
  const archivedPick = {
    id: "msg_dec21",
    role: "assistant",
    content: "**Staging deploy of #12134 — blocked, needs your pick**\n**How to answer:** Reply \"1\" to merge, or \"2\" to hold."
  };
  assert.equal(resolveRepliedAssistantMessage([], "msg_dec21", archivedPick), archivedPick);
  assert.equal(resolveRepliedAssistantMessage([], "msg_dec21", { id: "msg_dec21", role: "user", content: "1" }), null);
  const activeNewer = { id: "msg_dec21", role: "assistant", content: "active copy" };
  assert.equal(resolveRepliedAssistantMessage([activeNewer], "msg_dec21", archivedPick), activeNewer);
  assert.equal(resolveRepliedAssistantMessage([activeNewer], null, archivedPick), null);
});

test("synthesizeDecisionCardsFromProactiveText enriches bare numeric quoted replies with inline descriptions", () => {
  const prompt = [
    "**Staging deploy of #12134 — blocked, needs your pick** Main's verification is failing, which is what's holding up the deploy. One failure is a test I added in #12134: it still expects the button label \"Add server\", but #11293 renamed it to \"Add and test\". Fix-main PR #12482 only updates that expected label.",
    "**How to answer:** Reply \"1\" to have it merged once checks are green (recommended), or \"2\" if you'd rather merge it yourself."
  ].join("\n");
  const cards = synthesizeDecisionCardsFromProactiveText(prompt, { messageId: "msg_12134" });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].options.length, 2);
  assert.deepEqual(cards[0].options.map((o) => o.reply), ["1", "2"]);
  assert.match(cards[0].options[0].label, /^1\. Have it merged once checks are green/);
  assert.match(cards[0].options[1].label, /^2\. Merge it yourself$/);
});

test("direct thread reply to non-destructive agent-card skips yes-NN confirmation while merge/deploy stays gated", async () => {
  const slackPrompt = [
    "**Fix Slack marketplace submission** has 2 questions waiting on you:",
    "**Question 1:** Which supported replacement should I use?",
    "- 1) Use Staging as the replacement (recommended)",
    "- 2) Restore and use Testing",
    "**Question 2:** May I prepare the Staging PR?",
    "- 1) Yes, prepare the Staging code/config change",
    "- 2) No, only report the blocker",
    "Pick an option below, reply here, or tap it in Needs You."
  ].join("\n");

  let acted = 0;
  let queued = 0;
  const reg = new ToolRegistry();
  reg.bindPendingActions({
    enqueue: ({ toolName, summary }) => {
      queued += 1;
      return { id: `pa_${queued}`, toolName, summary, confirmCode: String(70 + queued) };
    },
    recordOwnerApproved: ({ toolName, summary }) => ({ action: { id: `own_${acted + 1}`, toolName, summary } }),
    list: () => [],
    decide: () => {}
  });
  reg.register({
    name: "fleet_act_card",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    parameters: {
      type: "object",
      properties: { cardId: { type: "string" }, op: { type: "string" }, value: { type: "string" } },
      required: ["cardId"]
    },
    summarize: (args) => `${args.op} on ${args.cardId}: ${args.value ?? ""}`,
    handler: async () => {
      acted += 1;
      return { ok: true, status: "done" };
    }
  });

  // Safe non-merge/non-deploy direct answer runs immediately without confirmation code
  const prevEnv = process.env.OPENAGI_DECISIONS_OWNER_INTENT;
  process.env.OPENAGI_DECISIONS_OWNER_INTENT = "off";
  try {
    const safeRes = await reg.invoke(
      "fleet_act_card",
      { cardId: "fq_12446", op: "answer", value: "Question 1: 1 — use Staging. Question 2: 1 — prepare PR." },
      {
        __owner: ownerPrincipal("owner"),
        __turn: {
          intent: "staging, yes",
          untrusted: true,
          isSupervisorThread: true,
          supervisorAutoApprove: true,
          modelCheckinPending: true,
          repliedToAssistant: true,
          previousAssistantText: slackPrompt
        }
      }
    );
    assert.equal(safeRes.ok, true);
    assert.equal(safeRes.result?.status, "done");
    assert.equal(acted, 1);

    // Merge/deploy answer MUST still require explicit confirmation code
    const mergeRes = await reg.invoke(
      "fleet_act_card",
      { cardId: "fq_12446", op: "answer", value: "Question 1: 1 — merge and deploy to production." },
      {
        __owner: ownerPrincipal("owner"),
        __turn: {
          intent: "staging, yes",
          untrusted: true,
          isSupervisorThread: true,
          supervisorAutoApprove: true,
          modelCheckinPending: true,
          repliedToAssistant: true,
          previousAssistantText: slackPrompt
        }
      }
    );
    assert.equal(mergeRes.result?.status, "awaiting_owner_confirmation");
    assert.equal(acted, 1);
    assert.equal(queued, 1);
  } finally {
    if (prevEnv === undefined) delete process.env.OPENAGI_DECISIONS_OWNER_INTENT;
    else process.env.OPENAGI_DECISIONS_OWNER_INTENT = prevEnv;
  }
});
