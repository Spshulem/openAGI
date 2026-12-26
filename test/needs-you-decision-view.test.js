// The Needs You decision contract: every card carries a decisionView with
// goal, status, decision and recommendation, and its buttons and replies
// agree with it. Fixtures are synthetic; the first mirrors a live card
// (two flag PRs, admin-merge question) that printed a raw table, showed
// internal routing in its goal, offered "merge both" as the primary button
// while recommending waiting, and prefilled a bypass reply.

import assert from "node:assert/strict";
import test from "node:test";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { buildDecisionView, cleanDecisionProse, isAdminBypassOption, matchRecommendedOption } from "../src/fleet/decision-view.js";

const NOW = Date.parse("2026-11-26T16:00:00Z");
const TABLE_SUMMARY = [
  "Both flag PRs are now merge-ready, apart from the required review:",
  "",
  "| PR | Certificate | Conflicts | Threads | Blocker |",
  "|---|---|---|---|---|",
  "| **#1201** reports flag consolidation | ✅ passed | none | 0 | 1 approving review |",
  "| **#1202** integrations flag consolidation | ✅ passed | none | 5/5 resolved | 1 approving review |",
  "",
  "GitHub shows no other failing checks on either. The post-merge verification on main is still pending.",
  "",
  "Decision needed: should I merge #1201 and #1202 over the required review with your admin rights (they're your PRs, so you can't approve them yourself), or leave them for a teammate's review?"
].join("\n");

function regressionQuestion() {
  return {
    id: "fq_regression",
    dedupeKey: "ask:paseo:srv_test.0000:abc",
    threadKey: "paseo:srv_test.00000000-0000-0000-0000-000000000001",
    kind: "agent-ask",
    mergeAsk: true,
    status: "open",
    title: "example #1201/#1202: merge or wait?",
    body: "Decision needed: should I merge #1201 and #1202 over the required review with your admin rights, or leave them for a teammate's review?",
    options: ["merge both", "wait for teammate review"],
    askContext: TABLE_SUMMARY,
    reviewedAt: "2026-11-26T15:55:00Z",
    reviewBrief: {
      context: "[1. Agent Goal] Merge the reports and integrations flag-consolidation PRs after verification, while respecting the required independent approval.",
      summary: "[2. Where It Is & 3. What to Know] #1201 and #1202 are green, conflict-free, and have no failing checks. Both still require one approving review.",
      decision: "[3. Decision] Choose whether to use admin rights to merge both without the required teammate approval, or wait for an independent review.",
      recommendation: "Recommend: Wait for teammate review on both PRs, then merge.",
      suggestedReplies: ["Wait for teammate review on #1201 and #1202", "Merge both with admin rights now"]
    },
    contextSnapshot: {
      threadTitle: "Sales v1 PR review",
      paseoCwd: "/home/dev/.paseo/imported-history",
      agentSummary: TABLE_SUMMARY,
      recentMessages: [
        { role: "user", text: "Finish the Sales flag consolidation PRs and get them merged once verified" },
        { role: "assistant", text: TABLE_SUMMARY, at: "2026-11-26T15:50:27Z" }
      ]
    }
  };
}

const userFacing = (card) => JSON.stringify({
  view: card.decisionView,
  brief: card.brief,
  recommendation: card.recommendation,
  actions: [card.primaryAction, card.secondaryAction, ...(card.extraActions ?? [])],
  replies: card.suggestedReplies
});

test("regression: the flag-PR admin-merge card follows the decision contract", () => {
  const card = buildSupervisorCard(regressionQuestion(), {
    now: NOW,
    activeGoalResolver: () => ({ goal: "Finish the remaining Sales call-type admission work. Route to the existing Sales v1 PR review owner if viable (imported from paseo session 6755d49b)." })
  });
  const view = card.decisionView;
  assert.equal(view.version, 1);

  // No raw Markdown tables, internal routing or IDs anywhere the owner reads.
  const text = userFacing(card);
  assert.doesNotMatch(text, /\|\s*---|\|\s*PR\s*\||---\s*---/, "no table pipes");
  assert.doesNotMatch(text, /\[\d\.\s/, "no review-template labels");
  assert.doesNotMatch(text, /paseo|srv_|wks_|imported-history|6755d49b|if viable/i, "no internal routing");
  assert.doesNotMatch(view.goal.text ?? "", /route|owner/i);

  // Status: per-PR facts from the table, blockers, and what is unverified.
  assert.deepEqual(view.status.prs.map((p) => p.ref), ["#1201", "#1202"]);
  assert.ok(view.status.prs[1].facts.includes("Threads: 5/5 resolved"));
  assert.ok(view.status.prs[0].facts.includes("Blocker: 1 approving review"));
  assert.ok(view.status.blocked.some((s) => /approval/.test(s)));
  const statusLines = [...view.status.done, ...view.status.blocked, ...view.status.unverified];
  assert.ok(statusLines.every((s) => !/^#120[12] .*Certificate/.test(s)), "a PR's table row is shown once, as its facts");
  assert.doesNotMatch(JSON.stringify(view), /✅/);
  assert.ok(view.status.unverified.some((s) => /still pending/.test(s)));

  // Decision and recommendation agree with the buttons.
  const merge = view.decision.options.find((o) => o.value === "merge both");
  const wait = view.decision.options.find((o) => o.value === "wait for teammate review");
  assert.equal(merge.adminBypass, true);
  assert.match(merge.consequence, /Admin bypass: merges without the required review/);
  assert.equal(wait.recommended, true);
  assert.equal(merge.recommended, false);
  assert.equal(view.recommendation.option, "wait for teammate review");
  assert.equal(card.primaryAction.value, "wait for teammate review", "primary button is the recommended option");
  assert.equal(card.primaryAction.recommended, true);
  assert.equal(card.decisionAction.value, "wait for teammate review");
  assert.match(card.secondaryAction.label, /admin bypass/i, "bypass is labelled plainly");

  // No duplicated action rows, no prefilled bypass reply.
  const labels = [card.primaryAction, card.secondaryAction, ...card.extraActions].map((a) => a.label.toLowerCase());
  assert.equal(new Set(labels).size, labels.length, `duplicate actions: ${labels.join(", ")}`);
  assert.ok(card.suggestedReplies.every((r) => !/admin|bypass|merge both/i.test(r)), `replies: ${card.suggestedReplies.join(" / ")}`);
});

test("a sparse card states every unknown instead of inventing it", () => {
  const card = buildSupervisorCard({ id: "fq_sparse", kind: "agent-ask", status: "open", title: "Needs your decision", options: [] }, { now: NOW });
  const view = card.decisionView;
  assert.equal(view.goal.unknown, true);
  assert.equal(view.decision.unknown, true);
  assert.equal(view.recommendation.unknown, true);
  assert.equal(view.recommendation.option, null);
  for (const part of ["Goal", "Decision", "Recommendation"]) {
    assert.ok(view.unknowns.some((u) => u.startsWith(part)), `${part} labelled unknown: ${view.unknowns.join(" | ")}`);
  }
});

test("an older card without a recommendation never defaults to the admin bypass", () => {
  const card = buildSupervisorCard({
    id: "fq_old", kind: "agent-ask", status: "open", threadKey: "paseo:s.old",
    title: "Merge #77 over the required review?",
    body: "Should I merge #77 over the required review with your admin rights, or wait for review?",
    options: ["merge now", "wait for review"],
    contextSnapshot: { recentMessages: [{ role: "user", text: "Ship the release notes fix" }, { role: "assistant", text: "CI is green on #77. Should I merge #77 over the required review with your admin rights, or wait for review?" }] }
  }, { now: NOW });
  assert.equal(card.decisionView.recommendation.option, null);
  assert.equal(card.primaryAction.value, "wait for review", "a bypass is never the default without a recommendation");
  assert.equal(card.primaryAction.recommended, undefined, "nothing is styled as recommended");
  assert.match(card.secondaryAction.label, /admin bypass/i);
  assert.ok(card.suggestedReplies.every((r) => !/recommended/i.test(r)), "no reply points at a recommendation that isn't there");
  assert.ok(card.suggestedReplies.every((r) => !/^approved/i.test(r)), `no blanket approval next to a bypass option: ${card.suggestedReplies.join(" / ")}`);
});

test("helpers: table rows become facts, recommendation ties name no option, bypass needs a merge", () => {
  assert.equal(cleanDecisionProse("| A | B |\n|---|---|\n| #5 x | ok |"), "#5 x — B: ok");
  assert.equal(cleanDecisionProse("[1. Agent Goal] Ship it. Route to the existing review owner if viable."), "Ship it.");
  assert.equal(matchRecommendedOption("Recommend: wait for teammate review, then merge", [{ label: "Merge both" }, { label: "Wait for teammate review" }]).label, "Wait for teammate review");
  assert.equal(matchRecommendedOption("Recommend: do both", [{ label: "Option A" }, { label: "Option B" }]), null);
  assert.equal(isAdminBypassOption("merge both", "merge over the required review with admin rights"), true);
  assert.equal(isAdminBypassOption("wait for teammate review", "merge over the required review with admin rights"), false);
  assert.equal(isAdminBypassOption("deploy now", "merge over the required review with admin rights"), false);
  const view = buildDecisionView({ ctx: null, options: ["yes", "no"] });
  assert.equal(view.decision.options.length, 2);
  assert.ok(view.unknowns.includes("Consequences: not stated for any option"));
});

// PR #391 review findings (Codex), each reproduced through buildSupervisorCard.
test("review: transcript secrets never reach the decision view", () => {
  const token = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";
  const card = buildSupervisorCard({
    id: "fq_secret", kind: "agent-ask", status: "open", threadKey: "paseo:s.secret",
    title: "Deploy or hold?", options: ["deploy", "hold"],
    askContext: `Deployment is not verified with token ${token}.\n\n| PR | Token |\n|---|---|\n| #5 x | ${token} |`,
    contextSnapshot: { agentSummary: `Deployment is not verified with token ${token}. Deploy or hold?`, recentMessages: [{ role: "user", text: "Ship it" }, { role: "assistant", text: `Deployment is not verified with token ${token}. Deploy or hold?` }] }
  }, { now: NOW });
  assert.doesNotMatch(JSON.stringify(card.decisionView), /ghp_[A-Za-z0-9]{20,}/);
});

test("review: an option the recommendation rejects is never the recommended one", () => {
  const card = buildSupervisorCard({
    id: "fq_neg", kind: "agent-ask", status: "open", threadKey: "paseo:s.neg", mergeAsk: true,
    title: "Merge #9 over the required review?", options: ["merge now", "wait"],
    reviewedAt: "2026-11-26T15:00:00Z",
    reviewBrief: { decision: "Merge #9 now over the required review, or wait?", recommendation: "Wait; do not merge now without the required review." },
    contextSnapshot: { recentMessages: [{ role: "user", text: "Land #9" }, { role: "assistant", text: "CI is green on #9. Should I merge now over the required review with admin rights, or wait?" }] }
  }, { now: NOW });
  assert.equal(card.decisionView.recommendation.option, "wait");
  assert.notEqual(card.primaryAction.value, "merge now");
  assert.ok(!card.decisionView.decision.options.find((o) => o.value === "merge now").recommended);
  assert.equal(matchRecommendedOption("Merge or wait — either works", [{ label: "merge" }, { label: "wait" }]), null, "ambiguous names no option");
});

test("review: a permission prompt keeps its command and paths", () => {
  const card = buildSupervisorCard({
    id: "fq_perm", kind: "prompt", status: "open", threadKey: "paseo:s.perm",
    title: "Allow rm -rf /tmp/build-output?", body: "Allow rm -rf /tmp/build-output?", options: ["allow", "deny"],
    meta: { command: "rm -rf /tmp/build-output" },
    contextSnapshot: { recentMessages: [{ role: "user", text: "Clean the build output" }, { role: "assistant", text: "I need to run rm -rf /tmp/build-output to clean the build." }] }
  }, { now: NOW });
  const text = JSON.stringify(card.decisionView.decision) + JSON.stringify(card.decisionView.recommendation);
  assert.ok(card.decisionContext.decision, "the context has a decision");
  assert.match(String(card.decisionView.decision.question), /\/tmp\/build-output/, `decision: ${text}`);
});

test("review: failing CI is blocked, not done; icon-only table cells keep their meaning", () => {
  const card = buildSupervisorCard({
    id: "fq_ci", kind: "agent-ask", status: "open", threadKey: "paseo:s.ci",
    title: "Fix forward or revert #77?", options: ["fix forward", "revert"],
    askContext: "| PR | CI |\n|---|---|\n| #123 search | ✅ |\n| #124 index | ❌ |\n\nFix forward or revert #77?",
    contextSnapshot: { pr: { ref: "acme/app#77", ciState: "FAILURE" }, agentSummary: "| PR | CI |\n|---|---|\n| #123 search | ✅ |\n| #124 index | ❌ |\n\nFix forward or revert #77?", recentMessages: [{ role: "user", text: "Fix the indexer" }, { role: "assistant", text: "Fix forward or revert #77?" }] }
  }, { now: NOW });
  const view = card.decisionView;
  assert.ok(view.status.done.every((s) => !/fail/i.test(s)), `done: ${view.status.done.join(" | ")}`);
  const ci = Object.fromEntries(view.status.prs.map((p) => [p.ref, p.facts]));
  assert.deepEqual(ci["#123"], ["CI: passed"]);
  assert.deepEqual(ci["#124"], ["CI: failed"]);
});

test("review: shell operators in a permission command are not table residue", () => {
  const card = buildSupervisorCard({
    id: "fq_perm2", kind: "prompt", status: "open", threadKey: "paseo:s.perm2",
    title: "Allow npm test || rm -rf /tmp/build-output?", body: "Allow npm test || rm -rf /tmp/build-output?", options: ["allow", "deny"],
    meta: { command: "npm test || rm -rf /tmp/build-output" },
    contextSnapshot: { recentMessages: [{ role: "user", text: "Run the tests" }, { role: "assistant", text: "I need to run npm test || rm -rf /tmp/build-output." }] }
  }, { now: NOW });
  assert.match(String(card.decisionView.decision.question), /npm test \|\| rm -rf \/tmp\/build-output/);
  assert.equal(cleanDecisionProse("Run cat a.log | grep err | wc -l now."), "Run cat a.log | grep err | wc -l now.");
});

test("review: same-numbered PRs in different repositories stay separate", () => {
  const table = "| PR | CI |\n|---|---|\n| acme/api#123 | passed |\n| acme/web#123 | failed |\n\nWhich to ship?";
  const card = buildSupervisorCard({
    id: "fq_repos", kind: "agent-ask", status: "open", threadKey: "paseo:s.repos",
    title: "Ship api or web?", options: ["ship api", "ship web"], askContext: table,
    contextSnapshot: { agentSummary: table, recentMessages: [{ role: "user", text: "Ship the fix" }, { role: "assistant", text: table }] }
  }, { now: NOW });
  const prs = Object.fromEntries(card.decisionView.status.prs.map((p) => [p.ref, p.facts]));
  assert.deepEqual(prs["acme/api#123"], ["CI: passed"]);
  assert.deepEqual(prs["acme/web#123"], ["CI: failed"]);
});

test("review: a newer PR fact replaces an older one; live PR state wins", () => {
  const card = buildSupervisorCard({
    id: "fq_fresh", kind: "agent-ask", status: "open", threadKey: "paseo:s.fresh",
    title: "Merge #123?", options: ["merge", "wait"],
    askContext: "| PR | CI |\n|---|---|\n| acme/app#123 | pending |\n\nMerge #123?",
    contextSnapshot: { agentSummary: "| PR | CI | Threads |\n|---|---|---|\n| acme/app#123 | pending | 2 open |", recentMessages: [{ role: "user", text: "Land #123" }, { role: "assistant", text: "Merge #123?" }] }
  }, { now: NOW, threadsByKey: new Map([["paseo:s.fresh", { key: "paseo:s.fresh", lastAgentFull: "| PR | CI |\n|---|---|\n| acme/app#123 | passed |\n\nMerge #123?" }]]) });
  const pr = card.decisionView.status.prs.find((p) => p.ref === "acme/app#123");
  assert.deepEqual(pr.facts, ["CI: passed", "Threads: 2 open"], "one value per column, newest first wins");
});

test("review: a grouped question never takes a member's transcript into its status", () => {
  const memberTable = "| PR | CI |\n|---|---|\n| acme/app#900 | failed |\n\nCapacity again.";
  const card = buildSupervisorCard({
    id: "fq_group", kind: "deliver", status: "open", dedupeKey: "limit:group:capacity",
    title: "2 sessions stopped at capacity", options: ["retry", "wait"],
    threadKeys: ["paseo:s.m1", "paseo:s.m2"]
  }, { now: NOW, threadsByKey: new Map([["paseo:s.m1", { key: "paseo:s.m1", lastAgentFull: memberTable }]]) });
  assert.equal(card.decisionView.status.prs.length, 0);
  assert.doesNotMatch(JSON.stringify(card.decisionView), /#900/);
});

test("review: answers that differ only in case are both kept", () => {
  const card = buildSupervisorCard({
    id: "fq_case", kind: "agent-ask", status: "open", threadKey: "paseo:s.case",
    title: "Which branch should I delete?", options: ["delete Feature", "delete feature"],
    contextSnapshot: { recentMessages: [{ role: "user", text: "Clean up the branches" }, { role: "assistant", text: "Two branches differ only in case. Which branch should I delete?" }] }
  }, { now: NOW });
  const values = [card.primaryAction, card.secondaryAction, ...card.extraActions].filter((a) => a.op === "answer").map((a) => a.value);
  assert.deepEqual(values.sort(), ["delete Feature", "delete feature"].sort());
});

test("review: the live message's unverified work is reported", () => {
  const progress = Array.from({ length: 14 }, (_, i) => `Step ${i + 1} of the release checklist finished cleanly with every artifact uploaded and signed by the release key.`).join(" ");
  const live = `${progress} Production deployment is not verified. Ship or hold?`;
  const card = buildSupervisorCard({
    id: "fq_live", kind: "agent-ask", status: "open", threadKey: "paseo:s.live",
    title: "Ship or hold?", options: ["ship", "hold"], askContext: "Ship or hold?",
    contextSnapshot: { agentSummary: "Release prep started.", recentMessages: [{ role: "user", text: "Cut the release" }, { role: "assistant", text: "Ship or hold?" }] }
  }, { now: NOW, threadsByKey: new Map([["paseo:s.live", { key: "paseo:s.live", lastAgentFull: live }]]) });
  assert.ok(card.decisionView.status.unverified.some((s) => /Production deployment is not verified/.test(s)), JSON.stringify(card.decisionView.status));
});

test("review: a permission command's underscores and globs are shown exactly", () => {
  for (const command of ["rm -rf /tmp/__cache__", "rm -rf **/build"]) {
    const card = buildSupervisorCard({
      id: "fq_lit", kind: "prompt", status: "open", threadKey: "paseo:s.lit",
      title: `Allow ${command}?`, body: `Allow ${command}?`, options: ["allow", "deny"], meta: { command },
      contextSnapshot: { recentMessages: [{ role: "user", text: "Clean up" }, { role: "assistant", text: `I need to run ${command}.` }] }
    }, { now: NOW });
    const shown = JSON.stringify(card.decisionView.decision);
    assert.ok(shown.includes(command), `${command} shown exactly: ${shown}`);
  }
  assert.equal(cleanDecisionProse("**#1201** reports a __bold__ change"), "#1201 reports a bold change");
});

test("review: single-digit PR numbers keep their facts", () => {
  const table = "| PR | CI |\n|---|---|\n| acme/api#1 | passed |\n| acme/web#2 | failed |\n\nShip which?";
  const card = buildSupervisorCard({
    id: "fq_small", kind: "agent-ask", status: "open", threadKey: "paseo:s.small",
    title: "Ship api or web?", options: ["ship api", "ship web"], askContext: table,
    contextSnapshot: { agentSummary: table, recentMessages: [{ role: "user", text: "Ship" }, { role: "assistant", text: table }] }
  }, { now: NOW });
  const prs = Object.fromEntries(card.decisionView.status.prs.map((p) => [p.ref, p.facts]));
  assert.deepEqual(prs["acme/api#1"], ["CI: passed"]);
  assert.deepEqual(prs["acme/web#2"], ["CI: failed"]);
});

test("decision view extracts paired before/after screenshots into media without breaking text-only cards", () => {
  const msg = "Visual QA captured: ![Before](https://example.com/shots/nav-before.png) and ![After](https://example.com/shots/nav-after.png) plus https://example.com/shots/extra.webp. Approve deploy?";
  const card = buildSupervisorCard({
    id: "fq_media", kind: "agent-ask", status: "open", threadKey: "paseo:s.media",
    title: "Approve deploy?", options: ["Deploy & QA", "Hold deploy"], askContext: msg,
    contextSnapshot: { agentSummary: msg, recentMessages: [{ role: "user", text: "Fix nav" }, { role: "assistant", text: msg }] }
  }, { now: NOW });
  assert.equal(card.decisionView.media?.length, 3);
  assert.equal(card.decisionView.media[0].kind, "before");
  assert.equal(card.decisionView.media[1].kind, "after");
  assert.equal(card.decisionView.media[0].pairGroupId, "before-after-1");
  assert.equal(card.decisionView.media[1].pairGroupId, "before-after-1");
  assert.equal(card.decisionView.media[2].kind, "screenshot");
  assert.equal(card.decisionView.media[2].pairGroupId, null);

  const plainCard = buildSupervisorCard({
    id: "fq_nomedia", kind: "agent-ask", status: "open", threadKey: "paseo:s.nomedia",
    title: "Ship?", options: ["ship", "hold"], askContext: "Ship?"
  }, { now: NOW });
  assert.equal(plainCard.decisionView.media, undefined);
});


test("deploy clarity: strips raw markdown links, moves unavailable QA out of green Done, surfaces PR changes & Vercel links, and blocks bogus deploy_approval when goal says no separate deployment", async () => {
  const { goalExcludesSeparateDeploy, evaluateGoalCompletion } = await import("../src/fleet/goal-contract.js");

  // 1. Raw markdown links stripped from Status, unavailable/not-done statements go to Unverified (never green Done),
  //    PR title + summary surfaced as Changes, and Vercel preview URLs extracted into Evidence.
  const view = buildDecisionView({
    ctx: {
      itemName: "bb-website · ChatGPT Ads",
      goal: "Complete self-QA and conditionally merge buildbetter-app/bb-website#349 only; no separate deployment.",
      status: "PR #349 merged with Vercel checks passing. No production deployment or ad configuration was done; protected preview callback QA remains unavailable because Vercel CLI/SSO access is missing. Last known (Dec 4): PR #349 is merged: [buildbetter-app/bb-website#349](https://github.com/buildbetter-app/bb-website/pull/349) Live at https://bb-website-5ya98jcno-buildbetter.vercel.app.",
      decision: "Choose whether to deploy PR #349 now or hold.",
      options: [{ label: "Deploy & QA", consequence: "Deploys PR #349." }, { label: "Hold deploy", consequence: "Holds deploy." }]
    },
    options: ["Deploy & QA", "Hold deploy"],
    recommendation: "Deploy & QA",
    prContext: {
      ref: "buildbetter-app/bb-website#349",
      title: "feat: forward signup attribution through auth",
      bodySummary: "Keep the existing consent gate and forward utm_*, gclid, and use_case as bb_* through Keycloak redirect_uri."
    },
    prRef: "buildbetter-app/bb-website#349"
  });

  // Never render literal markdown links `[label](https://...)` in Status bullets
  for (const s of [...view.status.done, ...view.status.blocked, ...view.status.unverified]) {
    assert.equal(/\]\(https?:\/\//.test(s), false, `raw markdown link leaked into Status: ${s}`);
  }
  // Never put "No production deployment ... remains unavailable" in green Done
  assert.equal(view.status.done.some((s) => /no production deployment|remains unavailable/i.test(s)), false);
  assert.ok(view.status.unverified.some((s) => /remains unavailable|no production deployment/i.test(s)), "unavailable QA/deploy must land in unverified");
  assert.equal(view.unknowns.some((u) => /Unverified:/i.test(u)), false, "must not contradict itself with 'Unverified: not stated'");
  // Must clearly tell the owner WHAT PR #349 actually changes
  assert.ok(view.status.done.some((s) => /Changes \(PR #349\): feat: forward signup attribution through auth/i.test(s)));
  // Must surface clickable links in Evidence (including Vercel preview)
  assert.ok(view.evidence.some((e) => e.url.includes("github.com/buildbetter-app/bb-website/pull/349")));
  assert.ok(view.evidence.some((e) => e.url.includes("bb-website-5ya98jcno-buildbetter.vercel.app")));

  // 2. Goal saying "no separate deployment" or "merge #349 only" must NOT emit a deploy_approval gate.
  assert.equal(goalExcludesSeparateDeploy("Complete self-QA and conditionally merge buildbetter-app/bb-website#349 only; no separate deployment."), true);
  assert.equal(goalExcludesSeparateDeploy("Merge PR #100 and deploy to production with full QA."), false);

  const verdict = evaluateGoalCompletion(
    {
      threadKey: "paseo:srv_1.bb349",
      title: "ChatGPT Ads",
      repo: "buildbetter-app/bb-website",
      prRef: "buildbetter-app/bb-website#349",
      goal: "Complete self-QA and conditionally merge buildbetter-app/bb-website#349 only, as explicitly approved by Spencer when ready; no separate deployment.",
      workflowKind: "ship_and_qa",
      requiresShipping: true,
      requiresDeploy: true,
      requiresProdDeploy: false,
      deployAuthorized: false,
      milestones: []
    },
    {
      thread: {
        key: "paseo:srv_1.bb349",
        kind: "paseo",
        agentStatus: "idle",
        lastAgentFull: "PR #349 merged with merge commit e56d9662 and 13/13 attribution tests passing."
      },
      pr: { ref: "buildbetter-app/bb-website#349", state: "MERGED", mergedAt: "2026-12-04T00:21:02Z" }
    }
  );
  assert.notEqual(verdict.ownerGate, "deploy_approval", "goal with 'no separate deployment' must never trigger deploy_approval");
});

test("decision view surfaces Tailscale video/audio URLs in evidence & media and cleans trailing list numbers", () => {
  const view = buildDecisionView({
    ctx: {
      goal: "Peerfighter build 11 review",
      status: "It hasn't run on a real iPhone yet. 3. OK to delete unused files? Watch https://mac.tailfc2f1c.ts.net:8791/flight11/reel.mp4 and listen to http://100.90.12.34:8791/boss-theme.m4a",
      decision: "Ship build 11?"
    },
    options: ["Ship", "Hold"],
    recommendation: "Watch reel first"
  });

  // No dangling "3." at the end of unverified sentences
  assert.ok(view.status.unverified.some((s) => /real iPhone yet\.?$/i.test(s)), JSON.stringify(view.status.unverified));
  assert.equal(view.status.unverified.some((s) => /\b3\.\s*$/.test(s)), false, JSON.stringify(view.status.unverified));

  // Tailscale video and audio links surface in evidence with clear labels
  assert.ok(
    view.evidence.some((e) => e.url === "https://mac.tailfc2f1c.ts.net:8791/flight11/reel.mp4" && e.label === "Watch reel.mp4 (Tailscale)"),
    JSON.stringify(view.evidence)
  );
  assert.ok(
    view.evidence.some((e) => e.url === "http://100.90.12.34:8791/boss-theme.m4a" && e.label === "Listen to boss-theme.m4a (Tailscale)"),
    JSON.stringify(view.evidence)
  );

  // And both are classified cleanly in media
  assert.ok(view.media?.some((m) => m.kind === "video" && m.url.endsWith("/reel.mp4")), JSON.stringify(view.media));
  assert.ok(view.media?.some((m) => m.kind === "audio" && m.url.endsWith("/boss-theme.m4a")), JSON.stringify(view.media));
});

test("buildDecisionView rejects tautological recommendations, strips handoff preambles, salvages agent status, and flags first-person input promises", () => {
  const view = buildDecisionView({
    ctx: {
      goal: "You are taking over the 2026 Year in Review — BuildBetter Rewind Announcement Video production from paused Claude agent (which hit a Claude rate-limit cooldown right after Spencer approved its plan). ### Start here (do NOT redo finished research) Read launch/year-in-review-2026/PLAN.md",
      decision: "BoB meeting clip path or URL"
    },
    options: ["I’ll provide a local file path", "I’ll provide a private URL"],
    recommendation: 'Recommend: "I’ll provide a local file path" to move forward now, or "I’ll provide a private URL" to take the alternative path.',
    agentTexts: [
      "The native fix has passed 21 simulator tests. The saved lookup didn't identify an authenticated delivery record. BoB meeting clip path or URL?"
    ]
  });

  // Handoff preamble stripped from goal
  assert.equal(view.goal.unknown, false);
  assert.equal(view.goal.text.includes("You are taking over"), false, view.goal.text);
  assert.equal(view.goal.text.includes("Start here"), false, view.goal.text);
  assert.equal(view.goal.text.includes("PLAN.md"), false, view.goal.text);
  assert.ok(view.goal.text.includes("2026 Year in Review"), view.goal.text);

  // Tautological recommendation filtered out
  assert.equal(view.recommendation.unknown, true, JSON.stringify(view.recommendation));
  assert.equal(view.recommendation.why, null);

  // Salvaged status sentences populated instead of empty unknown status
  assert.equal(view.status.unknown, false, JSON.stringify(view.status));
  assert.ok(view.status.done.some((s) => s.includes("21 simulator tests")), JSON.stringify(view.status));

  // First-person input promises open the composer with a helpful placeholder
  assert.equal(view.decision.options[0].requiresInput, true);
  assert.match(view.decision.options[0].inputPlaceholder, /clip\.mp4|path/i);
  assert.equal(view.decision.options[1].requiresInput, true);
  assert.match(view.decision.options[1].inputPlaceholder, /https/i);
});
