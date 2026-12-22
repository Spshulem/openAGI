import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { buildSupervisorCard, extractSignInMeta } from "../src/fleet/cards.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { FleetStore } from "../src/fleet/store.js";
import { isSafeReadOnlyCommand } from "../src/coding/direct-runner/codex-direct.js";

test("RemoteFleetSupervisor.answerWithCustomText posts customAnswer to the fleet API", async () => {
  const remote = new RemoteFleetSupervisor({ url: "http://127.0.0.1:43210", token: "tok" });
  const calls = [];
  remote.request = async (method, reqPath, body) => {
    calls.push({ method, reqPath, body });
    return {
      ok: true,
      question: { id: "fq_123", status: "answered" },
      delivery: { status: "sent", detail: "Delivered" }
    };
  };
  const res = await remote.answerWithCustomText("fq_123", "Check Studio access for @buildbetterai");
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].reqPath, "/fleet/api/questions/fq_123");
  assert.equal(calls[0].body.customAnswer, "Check Studio access for @buildbetterai");
});

test("work-blocker cards preserve threadKey, replace duplicate Dismiss with Ask Supervisor to fix, and avoid duplicate recommendation", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-wb-test-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({ dataDir, config: { paseo: { enabled: false } } });
  sup.activeWork.trackWork({
    goal: "Recover and complete the owner's sales and success video upload request across CUES v2 and Sales v3 sessions without truncating the goal summary.",
    theme: "Sales and success video",
    project: "BuildBetter",
    state: "blocked",
    pinned: true,
    urgency: "high",
    owner: { kind: "human", threadKey: "paseo:srv_abc.123" },
    blocker: "CUES v2 has no verified BuildBetter @buildbetterai Studio access; Sales v3 was rejected twice by YouTube.",
    nextAction: "Reconcile the exact intended video and authorized destination."
  });
  sup.syncWorkBlockers();
  const [wb] = sup.store.openQuestions().filter((q) => q.kind === "work-blocker");
  assert.ok(wb, "expected work-blocker question");
  assert.equal(wb.threadKey, "paseo:srv_abc.123");
  assert.deepEqual(wb.options, ["Ask Supervisor to fix", "Later"]);
  assert.equal(wb.reviewBrief.recommendation, null);

  const card = buildSupervisorCard(wb, { actions: [] });
  assert.equal(card.primaryAction.label, "Ask Supervisor to fix");
  assert.equal(card.secondaryAction.label, "Later");
  assert.ok(card.signIn, "expected signIn metadata for YouTube Studio");
  assert.equal(card.signIn.url, "https://studio.youtube.com");
  assert.equal(card.signIn.label, "Open YouTube Studio");
});

test("extractSignInMeta detects YouTube Studio and App Store Connect", () => {
  const yt = extractSignInMeta({
    title: "CUES v2 has no verified BuildBetter @buildbetterai Studio access",
    body: "Cannot upload video without YouTube Studio sign-in."
  });
  assert.equal(yt.url, "https://studio.youtube.com");
  assert.equal(yt.label, "Open YouTube Studio");

  const asc = extractSignInMeta({
    title: "BB Recorder iOS waiting in App Store Connect",
    body: "Sign in to App Store Connect to answer export compliance."
  });
  assert.equal(asc.url, "https://appstoreconnect.apple.com");
  assert.equal(asc.label, "Open App Store Connect");
});

test("store.recordReview keeps up to 600 chars of reviewBrief.context", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-ctx-clamp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FleetStore({ dir });
  const q = store.upsertQuestion({
    dedupeKey: "ask:ctx-test",
    kind: "agent-ask",
    title: "Long goal context test",
    body: "Body",
    options: ["Yes", "No"]
  });
  const longGoal = "A".repeat(420);
  store.recordReview(q.id, {
    brief: { context: longGoal },
    reason: "kept"
  });
  const updated = store.question(q.id);
  assert.equal(updated.reviewBrief.context.length, 420);
});

test("isSafeReadOnlyCommand allows only strict read-only identity/status checks", () => {
  assert.equal(isSafeReadOnlyCommand("/bin/bash -lc 'gh api user --jq .login'"), true);
  assert.equal(isSafeReadOnlyCommand("gh api user --jq .login"), true);
  assert.equal(isSafeReadOnlyCommand("bash -lc 'gh auth status'"), true);
  assert.equal(isSafeReadOnlyCommand("git status --short"), true);
  assert.equal(isSafeReadOnlyCommand("git branch --show-current"), true);
  assert.equal(isSafeReadOnlyCommand("git rev-parse --short HEAD"), true);
  assert.equal(isSafeReadOnlyCommand("pwd"), true);
  assert.equal(isSafeReadOnlyCommand("whoami"), true);
  assert.equal(isSafeReadOnlyCommand("which node"), true);

  // Must reject chained, redirected, subshell, or mutating commands
  assert.equal(isSafeReadOnlyCommand("/bin/bash -lc 'gh api user && rm -rf /'"), false);
  assert.equal(isSafeReadOnlyCommand("gh api user | jq .login"), false);
  assert.equal(isSafeReadOnlyCommand("gh api user > /tmp/out"), false);
  assert.equal(isSafeReadOnlyCommand("gh api user; whoami"), false);
  assert.equal(isSafeReadOnlyCommand("gh pr merge 123"), false);
  assert.equal(isSafeReadOnlyCommand("git push origin main"), false);
  assert.equal(isSafeReadOnlyCommand("rm -rf build"), false);
  assert.equal(isSafeReadOnlyCommand("$(whoami)"), false);
  assert.equal(isSafeReadOnlyCommand(""), false);
});
