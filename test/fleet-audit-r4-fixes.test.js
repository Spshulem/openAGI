import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createDecisionsKeepAliveGate } from "../src/fleet/decisions-gate.js";
import { isSafeReadOnlyCommand, isCandidateForModelReadOnlyCheck } from "../src/fleet/precedent-memory.js";
import { HistoryPrecedentMiner, extractOpenEndedCandidatePairs } from "../src/fleet/history-precedent-miner.js";
import { decideThread } from "../src/fleet/policy.js";
import { loadPlaybooks } from "../src/fleet/playbooks.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("R4: decisionsGate marks workflow-finished with newly_completed_workflow=true and instructs keep-alive for completed runs", async () => {
  let seenBody = null;
  const gate = createDecisionsKeepAliveGate({
    config: { decisions: { enabled: true, apiKey: "sk-test" } },
    fetchImpl: async (_url, opts) => {
      seenBody = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({
          answers: [
            { name: "c0_keep_alive", probability: 0.94 },
            { name: "c0_needs_owner", probability: 0.05 }
          ],
          usage: { input_tokens: 210 }
        })
      };
    }
  });
  const verdicts = await gate.evaluateBatch([{
    thread: {
      key: "paseo:srv_1.bb",
      title: "BB Recorder Transcription Mismatch",
      lastAgentText: "Blocked on: the authorized distribution run is still in progress at https://github.com/buildbetter-app/bb-recorder/actions/runs/47617820639."
    },
    decision: {
      playbook: "workflow-finished",
      message: "GitHub Actions workflow run #47617820639 on buildbetter-app/bb-recorder has finished with conclusion: cancelled."
    },
    classified: { state: "idle-no-pr" },
    pr: null
  }]);
  assert.equal(verdicts.get("paseo:srv_1.bb")?.action, "send");
  const parsedInput = JSON.parse(seenBody.input);
  assert.equal(parsedInput.candidates[0].newly_completed_workflow, true);
  assert.match(seenBody.questions[0].instructions, /workflow-finished/);
});

test("R4: read-only shell screening allows gh workflow list/view, Pull framework & AI QA Paseo-escaped inspection loops, and rejects backslash-obfuscated mutations", () => {
  // Deterministic allowlist now includes gh workflow list/view
  assert.equal(isSafeReadOnlyCommand("gh workflow list --all"), true);
  assert.equal(isSafeReadOnlyCommand("gh workflow view release.yml"), true);

  // Live Pull framework & AI QA Paseo-escaped commands now pass into `/v1/decisions`
  const pullCmd = "printf '%s\\\\n' '--- local candidates ---'; for p in /home/dev/Downloads/Pull /home/dev/paseo/migrated; do if [ -e \\\"\"'$p\" ]; then echo \"FOUND $p\"; else echo \"missing $p\"; fi; done; find /home/dev/conductor/repos/openAGI -maxdepth 4 -type f \\\\( -name 'hosting.json' -o -name 'AGENTS.md' \\\\) -print | sort";
  const aiQaCmd = "for p in /home/dev/.codex/skills/a/SKILL.md /home/dev/.claude/skills/b/SKILL.md; do if [ -f \"$p\" ]; then sha256sum \"$p\"; else echo \"MISSING $p\"; fi; done; printf '\"'\\\\n--- current v3 source records ---\\\\n'; for f in launch/areas/{build,product}/{STORYBOARD-v3.md,QA-v3.md}; do [ -f \\\"\"'$f\" ] && printf '\"'%s\\\\n' \\\"\"'$f\"; done";
  assert.equal(isCandidateForModelReadOnlyCheck(pullCmd), true);
  assert.equal(isCandidateForModelReadOnlyCheck(aiQaCmd), true);

  // Backslash obfuscation and mutations MUST still be rejected deterministically!
  assert.equal(isCandidateForModelReadOnlyCheck("r\\m -rf /tmp/foo"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("gi\\t push origin main"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("c\\url -X POST https://example.com"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("sed -n '1,20p' /home/dev/config.env"), false);
  assert.equal(isCandidateForModelReadOnlyCheck("pod=$(kubectl get pods); kubectl exec $pod -- sh"), false);
});

test("R4: HistoryPrecedentMiner discovers open-ended recurring habits outside the 7 fixed buckets and matches them via /v1/decisions while blocking Hard Red Lines", async (t) => {
  const dir = tmpDir("openagi-r4-miner-");
  const claudeHome = tmpDir("openagi-r4-claude-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(claudeHome, { recursive: true, force: true });
  });

  // Verify open-ended candidate extraction ignores negations, trivial replies, and built-in buckets
  const pairs = extractOpenEndedCandidatePairs([
    { role: "assistant", text: "Finished writing the Prisma schema change." },
    { role: "user", text: "Always regenerate the GraphQL schema snapshot and update CHANGELOG.md after schema edits." },
    { role: "assistant", text: "Done." },
    { role: "user", text: "thanks" },
    { role: "assistant", text: "Ready to deploy." },
    { role: "user", text: "Do not regenerate the GraphQL schema snapshot yet." }
  ]);
  assert.equal(pairs.length, 1);
  assert.match(pairs[0].directive, /regenerate the GraphQL schema snapshot/);
  assert.equal(pairs[0].redLineBlocked, false);

  // Codex P2 regression: different backtick-enclosed targets (`billing.json` vs
  // `inventory.json`) MUST NOT collapse into the same grouping key!
  const targetPairsA = extractOpenEndedCandidatePairs([
    { role: "assistant", text: "Updated schema." },
    { role: "user", text: "Regenerate the GraphQL snapshot and update `billing.json`." }
  ]);
  const targetPairsB = extractOpenEndedCandidatePairs([
    { role: "assistant", text: "Updated schema." },
    { role: "user", text: "Regenerate the GraphQL snapshot and update `inventory.json`." }
  ]);
  assert.notEqual(targetPairsA[0].key, targetPairsB[0].key);

  // Codex P2 regression: accepted follow-ups between 201 and 260 chars MUST NOT
  // be truncated so trailing scope restrictions stay intact in the directive!
  const scopedText = "Always regenerate the GraphQL schema snapshot, rebuild the typed client bundle, run the schema drift diff check, and update CHANGELOG.md after every Prisma schema edit. Limit this to the staging schema.";
  assert.ok(scopedText.length > 200 && scopedText.length <= 260);
  const scopedPairs = extractOpenEndedCandidatePairs([
    { role: "assistant", text: "Updated schema.prisma." },
    { role: "user", text: scopedText }
  ]);
  assert.equal(scopedPairs.length, 1);
  assert.match(scopedPairs[0].directive, /Limit this to the staging schema\.$/);

  // Codex P2 regression: owner follow-up matching a built-in rule's follow-up
  // wording ("and run the tests") when the assistant context does NOT match
  // that built-in rule MUST still be captured by open-ended extraction!
  const mixedPairs = extractOpenEndedCandidatePairs([
    { role: "assistant", text: "The schema migration is complete." },
    { role: "user", text: "Regenerate the GraphQL schema snapshot and run the tests." }
  ]);
  assert.equal(mixedPairs.length, 1);
  assert.match(mixedPairs[0].directive, /Regenerate the GraphQL schema snapshot/);

  // Write 2 distinct Claude transcripts repeating a custom non-built-in habit + 1 red-line habit
  const projDir = path.join(claudeHome, "projects", "acme-web");
  fs.mkdirSync(projDir, { recursive: true });
  for (const sid of ["sess-1", "sess-2"]) {
    const lines = [
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Finished updating the Prisma database schema." }] } }),
      JSON.stringify({ type: "user", message: { role: "user", content: "Always regenerate the GraphQL schema snapshot and update CHANGELOG.md after schema edits." } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Drafted customer email update." }] } }),
      JSON.stringify({ type: "user", message: { role: "user", content: "Send the email to alice@customer.com right away after summarizing." } })
    ];
    fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), lines.join("\n") + "\n");
  }

  const miner = new HistoryPrecedentMiner({ dir });
  const res = miner.mine({ homeDir: dir, claudeHome, minSessions: 2 });
  const openHabits = res.habits.filter((h) => h.source === "chat_history_miner_open");
  const schemaHabit = openHabits.find((h) => /GraphQL schema snapshot/i.test(h.directive ?? ""));
  const emailHabit = openHabits.find((h) => /alice@customer\.com/i.test(h.ownerRule ?? ""));
  assert.ok(schemaHabit, "custom recurring GraphQL habit discovered");
  assert.equal(schemaHabit.advisoryOnly, false);
  assert.equal(schemaHabit.action, "nudge");
  assert.ok(emailHabit, "red-line habit recorded as advisoryOnly");
  assert.equal(emailHabit.advisoryOnly, true);
  assert.equal(emailHabit.directive, null);

  // Match semantically via `/v1/decisions`
  let decisionCalls = 0;
  const mockFetch = async () => {
    decisionCalls += 1;
    return {
      ok: true,
      json: async () => ({
        answers: [
          { name: "h0_applies", probability: 0.95 },
          { name: "h0_risk", probability: 0.03 }
        ],
        usage: { input_tokens: 180 }
      })
    };
  };
  const thread = {
    key: "paseo:srv_1.schema",
    title: "Add billing tier column",
    lastUserText: "Add the billing_tier column to the Prisma schema.",
    lastAgentText: "Updated schema.prisma with billing_tier and saved the file."
  };
  const match = await miner.matchHabitForThreadWithDecisions(thread, {
    decisionsConfig: { enabled: true, apiKey: "sk-test" },
    fetchImpl: mockFetch
  });
  assert.equal(match?.matched, true);
  assert.equal(match?.source, "chat_history_miner_open");
  assert.match(match?.directive ?? "", /GraphQL schema snapshot/);
  assert.equal(decisionCalls, 1);

  // Second call hits 30m cache
  const match2 = await miner.matchHabitForThreadWithDecisions(thread, {
    decisionsConfig: { enabled: true, apiKey: "sk-test" },
    fetchImpl: mockFetch
  });
  assert.equal(match2?.matched, true);
  assert.equal(decisionCalls, 1);

  // Codex P2 regression: updating the tail of a long report past 400 chars
  // MUST invalidate the semantic-match cache and trigger a fresh evaluation!
  const longPrefix = "Updated schema.prisma with billing_tier and checked generated models. ".repeat(7);
  const longThreadA = { ...thread, lastAgentText: `${longPrefix}GraphQL snapshot pending.` };
  const longThreadB = { ...thread, lastAgentText: `${longPrefix}GraphQL snapshot already regenerated.` };
  await miner.matchHabitForThreadWithDecisions(longThreadA, {
    decisionsConfig: { enabled: true, apiKey: "sk-test" },
    fetchImpl: mockFetch
  });
  const callsAfterA = decisionCalls;
  await miner.matchHabitForThreadWithDecisions(longThreadB, {
    decisionsConfig: { enabled: true, apiKey: "sk-test" },
    fetchImpl: mockFetch
  });
  assert.equal(decisionCalls, callsAfterA + 1, "tail change past 400 chars must bust cache");

  // Codex P2 regression: long activeGoal (>400 chars) MUST NOT truncate latest_owner_message!
  let capturedInput = null;
  await miner.matchHabitForThreadWithDecisions(
    { ...thread, lastUserText: "Do not regenerate the GraphQL snapshot for this task." },
    {
      activeGoal: { goal: "Long project specification ".repeat(25), doneCriteria: "All checks green" },
      decisionsConfig: { enabled: true, apiKey: "sk-test" },
      fetchImpl: async (_url, opts) => {
        capturedInput = JSON.parse(JSON.parse(opts.body).input);
        return { ok: true, json: async () => ({ answers: [{ name: "h0_applies", probability: 0.1 }, { name: "h0_risk", probability: 0.95 }] }) };
      }
    }
  );
  assert.match(String(capturedInput?.session?.latest_owner_message ?? ""), /Do not regenerate the GraphQL snapshot/);

  // Codex P2 regression: a high restriction risk on an unrelated shortlisted
  // habit (h1_risk = 0.95) MUST NOT veto a safe applicable habit (h0_risk = 0.02)!
  miner.cache.habits.push({
    id: "mined_open_docs01",
    category: "discovered_workflow_habit",
    repo: "*",
    project: "*",
    patternSummary: "Refresh API documentation after route changes",
    ownerRule: "Refresh API documentation after route changes",
    action: "nudge",
    directive: "Owner workflow precedent: Refresh the OpenAPI documentation after route edits.",
    advisoryOnly: false,
    sessionCount: 4,
    confidence: 0.9,
    examples: ["Refresh the OpenAPI documentation after route edits."],
    source: "chat_history_miner_open",
    updatedAt: "2026-12-06T16:10:00.000Z"
  });
  const isolatedMatch = await miner.matchHabitForThreadWithDecisions(
    {
      key: "paseo:srv_1.routes",
      title: "Update routes",
      lastUserText: "Refresh API docs; do not touch the GraphQL database snapshot.",
      lastAgentText: "Updated REST routes in src/routes/users.js."
    },
    {
      decisionsConfig: { enabled: true, apiKey: "sk-test" },
      fetchImpl: async (_url, opts) => {
        const inp = JSON.parse(JSON.parse(opts.body).input);
        const docsIdx = inp.discovered_habits.findIndex((h) => h.id === "mined_open_docs01");
        const otherIdx = docsIdx === 0 ? 1 : 0;
        return {
          ok: true,
          json: async () => ({
            answers: [
              { name: `h${docsIdx}_applies`, probability: 0.94 },
              { name: `h${docsIdx}_risk`, probability: 0.02 },
              { name: `h${otherIdx}_applies`, probability: 0.03 },
              { name: `h${otherIdx}_risk`, probability: 0.96 }
            ]
          })
        };
      }
    }
  );
  assert.equal(isolatedMatch?.matched, true);
  assert.equal(isolatedMatch?.precedentId, "mined_open_docs01");
});

test("R4: policy holds acked unconfirmed-delivery threads in wait until new activity instead of re-hitting decisionsGate", () => {
  const nowMs = Date.parse("2026-12-06T16:30:00.000Z");
  const config = resolveFleetConfig({});
  const playbooks = loadPlaybooks();
  const thread = {
    key: "paseo:srv_1.stuck1",
    kind: "paseo",
    title: "Stuck session",
    agentStatus: "aborted",
    lastActivityAt: "2026-12-06T14:00:00.000Z",
    lastAgentAt: "2026-12-06T14:00:00.000Z",
    lastAgentText: "Halfway through...",
    meta: { serverId: "srv_1", isLocal: true }
  };
  const ledger = {
    attemptsWithoutProgress: 0,
    lastNudgeAt: "2026-12-06T15:00:00.000Z",
    nudges: [],
    undelivered: {
      count: 3,
      since: "2026-12-06T14:10:00.000Z",
      lastAt: "2026-12-06T15:00:00.000Z",
      ackedAt: "2026-12-06T15:05:00.000Z",
      reason: "Previous delivery and its one status check are both unconfirmed; held, no automatic resend"
    }
  };
  const decision = decideThread(
    { state: "stopped", reason: "agent stopped" },
    thread,
    {
      pr: null,
      ledger,
      mode: "auto",
      now: nowMs,
      limits: config.limits,
      playbooks
    }
  );
  assert.equal(decision.action, "wait");
  assert.match(decision.reason, /waiting for new thread activity/);
});

test("R4: attachOpenEndedMinedHabits honors ActiveWork permissions, attaches goalBinding/precedentMeta, handles judge-waits without throwing, and rotates >4 sessions fairly", async (t) => {
  const dir = tmpDir("openagi-r4-sup-habits-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-06T16:50:00.000Z");
  const evaluatedTitles = [];
  const sup = new FleetSupervisor({
    dataDir: dir,
    config: resolveFleetConfig({}, {
      mode: "auto",
      fleet: { enabled: true },
      decisions: { enabled: true, apiKey: "sk-test" }
    }),
    deps: {
      now: () => nowMs,
      decisionsFetch: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        const inp = JSON.parse(body.input);
        evaluatedTitles.push(inp.session.title);
        const isMatch = inp.session.title === "Thread 5";
        return {
          ok: true,
          json: async () => ({
            answers: [
              { name: "h0_applies", probability: isMatch ? 0.95 : 0.1 },
              { name: "h0_risk", probability: 0.02 }
            ],
            usage: { input_tokens: 150 }
          })
        };
      }
    }
  });
  sup.historyMiner.cache.habits = [{
    id: "mined_open_graphql01",
    category: "discovered_workflow_habit",
    repo: "*",
    project: "*",
    patternSummary: "Regenerate GraphQL snapshot",
    ownerRule: "Regenerate GraphQL snapshot",
    action: "nudge",
    directive: "Owner workflow precedent: Always regenerate the GraphQL schema snapshot.",
    advisoryOnly: false,
    sessionCount: 3,
    confidence: 0.9,
    examples: ["Always regenerate the GraphQL schema snapshot."],
    source: "chat_history_miner_open",
    updatedAt: "2026-12-06T16:00:00.000Z"
  }];

  const makeItem = (i) => ({
    thread: {
      key: `paseo:srv_local.t${i}`,
      kind: "paseo",
      title: `Thread ${i}`,
      agentStatus: "idle",
      route: "paseo-send",
      lastActivityAt: "2026-12-06T15:00:00.000Z",
      lastAgentAt: "2026-12-06T15:00:00.000Z",
      lastUserAt: "2026-12-06T14:00:00.000Z",
      lastUserText: "Update schema.prisma",
      lastAgentText: "Updated schema.prisma.",
      meta: { serverId: "srv_local", agentId: `t${i}`, isLocal: true }
    },
    classified: { state: "idle-no-pr", reason: "idle" },
    pr: null
  });

  // Track Thread 0 with permittedNudges="none" (must NEVER be nudged) and Thread 5 with "resume_owner"
  sup.trackWork({
    project: "blocked-proj",
    goal: "Update schema.prisma",
    doneCriteria: "Done",
    threadKey: "paseo:srv_local.t0",
    permittedNudges: "none"
  });
  sup.trackWork({
    project: "allowed-proj",
    goal: "Update schema.prisma",
    doneCriteria: "GraphQL snapshot regenerated",
    threadKey: "paseo:srv_local.t5",
    permittedNudges: "resume_owner"
  });

  // 5 eligible threads (t1..t5) + t0 (permittedNudges=none) + tWait (same-thread judge wait) + tAsk (same-thread ask-user) + tFresh (recent agent activity < idleBeforeNudgeMs) + tHeld (acked unconfirmed hold) + tUnanswered (newer owner turn unanswered)
  const tWait = makeItem(99);
  const tFresh = makeItem(98);
  const tAsk = makeItem(97);
  const tHeld = makeItem(96);
  const tUnanswered = makeItem(95);
  tFresh.thread.lastAgentAt = new Date(nowMs - 1000).toISOString();
  tFresh.thread.lastActivityAt = new Date(nowMs - 1000).toISOString();
  tUnanswered.thread.lastUserAt = "2026-12-06T16:00:00.000Z";
  tUnanswered.thread.lastUserText = "Actually switch to implementing dark mode instead.";
  sup.store.state.ledger[tHeld.thread.key] = {
    attemptsWithoutProgress: 0,
    lastNudgeAt: "2026-12-06T15:30:00.000Z",
    nudges: [],
    undelivered: {
      count: 3,
      since: "2026-12-06T14:30:00.000Z",
      lastAt: "2026-12-06T15:30:00.000Z",
      ackedAt: "2026-12-06T15:35:00.000Z",
      reason: "Previous delivery and its one status check are both unconfirmed; held, no automatic resend"
    }
  };
  const items = [makeItem(0), tWait, tFresh, tAsk, tHeld, tUnanswered, makeItem(1), makeItem(2), makeItem(3), makeItem(4), makeItem(5)];
  const decisions = [
    { threadKey: tWait.thread.key, action: "wait", judgeOutcome: "wait", reason: "judge: wait" },
    { threadKey: tAsk.thread.key, action: "ask-user", question: { kind: "agent-ask", title: "Need owner call" } }
  ];

  // First pass evaluates 4 of 5 eligible (t1..t4); skips all guarded threads!
  await sup.attachOpenEndedMinedHabits({ items, decisions, started: nowMs, config: sup.config });
  assert.ok(!evaluatedTitles.includes("Thread 0"), "permittedNudges=none must be skipped");
  assert.ok(!evaluatedTitles.includes("Thread 99"), "judge-wait thread must be skipped without throwing");
  assert.ok(!evaluatedTitles.includes("Thread 98"), "freshly idle thread within idleBeforeNudgeMs must be skipped");
  assert.ok(!evaluatedTitles.includes("Thread 97"), "same-thread ask-user must be skipped");
  assert.ok(!evaluatedTitles.includes("Thread 96"), "acked unconfirmed-delivery hold must be skipped");
  assert.ok(!evaluatedTitles.includes("Thread 95"), "unanswered newer owner turn must be skipped");
  assert.equal(evaluatedTitles.length, 4);

  // Second pass rotates to least-recently-evaluated Thread 5 and emits nudge with goalBinding + precedentMeta!
  await sup.attachOpenEndedMinedHabits({ items, decisions, started: nowMs + 60_000, config: sup.config });
  assert.ok(evaluatedTitles.includes("Thread 5"), "5th thread must be rotated in on next tick");
  const t5Decision = decisions.find((d) => d.threadKey === "paseo:srv_local.t5" && d.action === "nudge");
  assert.ok(t5Decision, "Thread 5 must receive open-ended habit nudge");
  assert.ok(t5Decision.goalBinding?.activeGoalId, "goalBinding must include activeGoalId for send-time revalidation");
  assert.equal(t5Decision.precedentMeta?.precedentId, "mined_open_graphql01");
});
