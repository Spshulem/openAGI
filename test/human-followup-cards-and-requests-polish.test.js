import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { formatHumanFollowUpUpdate, stripTableAndPlumbing, truncateAtSentence } from "../src/fleet/human-update.js";
import { FleetStore } from "../src/fleet/store.js";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { buildOwnerRequestsLedger, isSyntheticAgentDispatchNoise } from "../src/fleet/requests-ledger.js";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-polish-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("formatHumanFollowUpUpdate preserves full Markdown preview links and screenshot links without mid-link slicing", () => {
  const rawDetail = [
    "Opened draft PR #409 for the homepage headline A/B test.",
    "Preview:",
    "- [Control](https://buildbetter-preview.vercel.app/?variant=control)",
    "- [Agent variant](https://buildbetter-preview.vercel.app/?variant=agent)",
    "- [Desktop & mobile screenshots](https://github.com/buildbetter-app/bb-website/pull/409#issuecomment-123456)"
  ].join("\n");

  const cleaned = stripTableAndPlumbing(rawDetail);
  assert.match(cleaned, /\[Control\]\(https:\/\/buildbetter-preview\.vercel\.app\/\?variant=control\)/);
  assert.match(cleaned, /\[Agent variant\]\(https:\/\/buildbetter-preview\.vercel\.app\/\?variant=agent\)/);

  const formatted = formatHumanFollowUpUpdate({
    label: "bb-website #409",
    outcomeKind: "completed",
    prRef: "buildbetter-app/bb-website#409",
    detail: rawDetail
  });
  assert.match(formatted, /\[Control\]\(https:\/\/buildbetter-preview\.vercel\.app\/\?variant=control\)/);
  assert.match(formatted, /\[Agent variant\]\(https:\/\/buildbetter-preview\.vercel\.app\/\?variant=agent\)/);
  assert.match(formatted, /\[Desktop & mobile screenshots\]\(https:\/\/github\.com\/buildbetter-app\/bb-website\/pull\/409#issuecomment-123456\)/);
  assert.doesNotMatch(formatted, /\[Agent…/);

  // Explicit small budget still never slices inside a Markdown link
  const tight = truncateAtSentence("Preview: [Control](https://example.com/control) and [Agent variant](https://example.com/agent-very-long-preview-link)", 56);
  assert.doesNotMatch(tight, /\[Agent[^)]*…/);
});

test("FleetStore and buildSupervisorCard strip dangling ** markdown and keep full 5-item recommendation without mid-word clipping", (t) => {
  const store = new FleetStore({ dir: tempDir(t) });
  const rawRec =
    "1. Same deal:** it matches his one-deal story note and costs nothing in audio. " +
    "2. No line:** it avoids an unconfirmed claim. " +
    "3. Keep the order:** it is done and coherent. " +
    "4. Skip the beat:** no spend. " +
    "5. Keep the stand-in for now:** it avoids delaying the private cut while waiting on a real quote.";

  const saved = store.upsertQuestion({
    dedupeKey: "ask:sales-video:test",
    kind: "agent-ask",
    threadKey: "paseo:srv.sales",
    title: "Sales video workspace: choose final edits",
    body: "Five choices remain on the private cut.",
    options: ["same deal; no claim; keep order", "skip hand-off; keep stand-in", "open thread"],
    reviewBrief: {
      context: "Finalize the **Sales Spencer v3** video cut.",
      whatChanged: "75.3s private cut passed QA.",
      decision: "Choose the five remaining edits.",
      recommendation: rawRec,
      deterministic: true
    }
  });

  assert.doesNotMatch(saved.reviewBrief.recommendation, /\*\*/);
  assert.match(saved.reviewBrief.recommendation, /waiting on a real quote\.$/);
  assert.doesNotMatch(saved.reviewBrief.context, /\*\*/);

  const card = buildSupervisorCard(saved, { now: Date.now() });
  const renderedRec = card?.decisionView?.recommendation?.why ?? "";
  assert.doesNotMatch(renderedRec, /\*\*/);
  assert.doesNotMatch(renderedRec, /\bit…$/);
});

test("requests-ledger filters new synthetic agent prompts, ignores '(no action needed from you)', and formats clean titles/replies", () => {
  assert.equal(isSyntheticAgentDispatchNoise("create a fresh branch `perf/knowledge-bounded-list-and-tree-roots` off origin/main in your worktree."), true);
  assert.equal(isSyntheticAgentDispatchNoise("ANSWER: Authorize the test-only fix, reverify, and merge when clear."), true);
  assert.equal(isSyntheticAgentDispatchNoise("Use the buildbetter-staging MCP find-tools tool to search for knowledge pages."), true);

  const now = Date.parse("2026-12-22T05:00:00.000Z");
  const ledger = buildOwnerRequestsLedger({
    messages: [
      {
        id: "m1",
        role: "user",
        content: "so can you please fix the seperate canvas documents permission issue?",
        createdAt: new Date(now - 600_000).toISOString()
      },
      {
        id: "a1",
        role: "assistant",
        content: "---\n**In progress (no action needed from you):**\nTestFlight 0.0.5 is uploading and waiting on your review later only if needed.",
        createdAt: new Date(now - 540_000).toISOString(),
        metadata: { replyToMessageId: "m1" }
      }
    ],
    now
  });

  assert.equal(ledger.items.length, 1);
  const item = ledger.items[0];
  assert.notEqual(item.stage, "waiting_on_you");
  assert.doesNotMatch(item.summary, /^so can you/i);
  assert.match(item.summary, /separate canvas documents/i);
  assert.match(item.summary, /^[A-Z]/);
  assert.doesNotMatch(item.lastReply ?? "", /---|—\s*—|\*\*/);
  assert.match(item.lastReply ?? "", /In progress \(no action needed from you\)/);
});
