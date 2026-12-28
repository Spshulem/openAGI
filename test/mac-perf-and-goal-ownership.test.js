import assert from "node:assert/strict";
import test from "node:test";
import { buildCanonicalPortfolio } from "../src/fleet/portfolio.js";
import { buildChiefOfStaffBriefPrompt } from "../src/fleet/brief.js";
import { DEFAULT_SUPERVISOR_SKILLS } from "../src/supervisor-skills.js";
import { AbiRuntime } from "../src/abi-runtime.js";
import { classifyThread } from "../src/fleet/classify.js";
import { isTransientModelErrorStuckQuestion } from "../src/fleet/supervisor.js";
import { listCodingFleetThreads } from "../src/fleet/sources/coding.js";
import { CodingStore } from "../src/coding/store.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("only pure routing failures replace legacy generic unblock cards", () => {
  const chat = { chatId: "b", executionState: "direct_owned", status: "idle", metadata: {} };
  const ev = { seq: 7, type: "message", role: "assistant", text: "API Error: 400 unknown provider for model claude-opus-5-5", ts: "2026-12-12T20:01:00Z" };
  const read = () => listCodingFleetThreads({ listAllChats: () => [chat], readEvents: () => ({ events: [ev] }) })[0];
  const card = { threadKey: "coding:b", kind: "stuck", playbook: "unblock-snag", meta: { ownerBlocker: "true", blockerKind: "env-or-tool-snag" } };
  assert.equal(classifyThread(read()).infraKind, "model-limit");
  assert.equal(isTransientModelErrorStuckQuestion(card, read()), true);
  ev.text = "API Error: 503 auth_unavailable: no auth available (providers=claude)";
  assert.equal(isTransientModelErrorStuckQuestion(card, read()), true);
  assert.equal(isTransientModelErrorStuckQuestion({ ...card, mergeAsk:true }, read()), false);
  ev.text += "\nShould I grant access?";
  assert.equal(isTransientModelErrorStuckQuestion(card, read()), false);
});

test("Claude API failure enters infrastructure recovery but does not follow the chat onto Codex", () => {
  const text = "API Error: 503 auth_unavailable: no auth available (providers=claude)";
  const chat = { chatId: "a", executionState: "direct_owned", status: "idle", lastMessagePreview: text, metadata: {} };
  const ev = { seq: 9, type: "message", role: "assistant", text, ts: "2026-12-12T20:01:00Z" };
  const read = () => listCodingFleetThreads({ listAllChats: () => [chat], readEvents: () => ({ events: [ev] }) })[0];
  assert.equal(classifyThread(read()).infraKind, "provider-auth");
  assert.equal(classifyThread({ ...read(), archived: true }).reason, "archived");
  chat.metadata.failoverThroughSeq = ev.seq;
  assert.equal(read().error, undefined);
  assert.equal(classifyThread(read()).reason, "no-repo");
  assert.equal(read().lastAgentText, "");
  ev.seq++;
  assert.equal(read().error.kind, "provider-auth");
});

test("only the latest terminal native failure enters fleet recovery, never the active runner", () => {
  const events = [{ type: "message", role: "assistant", text: "I'll check.", ts: "2026-12-11T20:00:00Z" }];
  const store = {
    listAllChats: () => [{ chatId: "a", executionState: "direct_owned", status: "idle" }],
    readEvents: () => ({ events })
  };
  for (const type of ["message", "error"]) {
    events.push({ type, role: "assistant", text: "[System Error] 503 Service Unavailable: auth_not_found", ts: "2026-12-11T20:01:00Z" });
    const [failed] = listCodingFleetThreads(store);
    assert.equal(failed.agentStatus, "error");
    assert.equal(failed.error.kind, "provider-auth");
    assert.equal(listCodingFleetThreads(store, { activeTurnChatIds: ["a"] })[0].error, undefined);
    events.push({ type: "message", role: "assistant", text: "Recovered from 503: auth_not_found.", ts: "2026-12-11T20:02:00Z" });
    assert.equal(listCodingFleetThreads(store)[0].error, undefined);
  }
});

test("pinned project with explicit unmet goal and 0 running agents is flagged in overduePinnedGoals", () => {
  const now = Date.parse("2026-12-11T20:00:00Z");
  const snapshot = {
    at: new Date(now).toISOString(),
    threads: []
  };
  const organization = {
    projects: [
      {
        name: "SIWC",
        pinned: true,
        priority: "high",
        goal: "Sign in with ChatGPT integration (#11122)",
        matchers: ["SIWC", "Sign in with ChatGPT"]
      },
      {
        name: "BB Recorder",
        pinned: true,
        priority: "high",
        goal: "Cut new BB Recorder release & submit to App Store",
        matchers: ["bb-recorder", "BB Recorder"]
      },
      {
        name: "Quiet Unconfigured",
        pinned: true,
        priority: "normal",
        matchers: ["quiet-unconfigured"]
      }
    ]
  };

  const pf = buildCanonicalPortfolio({
    snapshot,
    openQuestions: [],
    organization,
    activeWork: [],
    now
  });

  const siwc = pf.projects.find((p) => p.name === "SIWC");
  assert.ok(siwc);
  assert.equal(siwc.stage, "idle", "preserves existing stage enum compatibility");
  assert.equal(siwc.goalStatus, "unmet_inactive");
  assert.equal(siwc.needsFollowUp, true);
  assert.match(siwc.unmetGoalSummary, /Unmet goal \(0 agents running\): Sign in with ChatGPT/);

  const quiet = pf.projects.find((p) => p.name === "Quiet Unconfigured");
  assert.ok(quiet);
  assert.equal(quiet.goalStatus, "no_goal");
  assert.equal(quiet.needsFollowUp, false);

  assert.equal(pf.summary.overduePinnedGoalCount, 2);
  assert.deepEqual(
    pf.summary.overduePinnedGoals.map((g) => g.name).sort(),
    ["BB Recorder", "SIWC"]
  );
});

test("Chief-of-Staff brief prompt and supervisor skills enforce overdue P0/P1 goals, visual before/afters, preconditions, and history checks", () => {
  const prompt = buildChiefOfStaffBriefPrompt({
    cadence: "morning",
    pinnedProjects: ["SIWC", "BB Recorder", "Paid Ads"],
    totalProjects: 18
  });
  assert.match(prompt, /Dropped-Ball Check \(P0\/P1 Unmet Goals\)/);
  assert.match(prompt, /summary\.overduePinnedGoals/);
  assert.match(prompt, /End-to-End Outcome Standard/);
  assert.match(prompt, /Check Chat History Before Labeling Unknown/);

  const briefing = DEFAULT_SUPERVISOR_SKILLS.find((s) => s.name === "supervisor-briefing");
  const strategic = DEFAULT_SUPERVISOR_SKILLS.find((s) => s.name === "supervisor-strategic-management");
  assert.match(briefing.instructions, /Unified Brief Contract/);
  assert.match(briefing.instructions, /MANDATORY for UI, website, comparison page, landing page, video, HTML, or ad creative PRs/);
  assert.match(briefing.instructions, /overduePinnedGoals/);
  assert.match(strategic.instructions, /NEVER treat PR merge as the finish line/);
  assert.match(strategic.instructions, /explicit owner precondition/);
  assert.match(strategic.instructions, /unrecognized/);
});

test("AbiRuntime.deliverScheduledResult skips duplicate mirror when reply is already persisted in devices:supervisor:main", async () => {
  const localPersistenceFlags = [];
  const persistedReply = "# Paid Ads Daily Decision Brief";
  const fakeRuntime = {
    agentHost: {
      store: {
        getSession(id) {
          if (id === "devices:supervisor:main") {
            return { messages: [{ role: "assistant", content: persistedReply }] };
          }
          return null;
        }
      }
    },
    fleet: {
      postSupervisorChatUpdate: async (_, options) => {
        localPersistenceFlags.push(options.alreadyPersistedLocally);
        return { ok: true };
      }
    },
    noticeScheduledRun: () => {}
  };

  // Already saved in devices:supervisor:main -> must NOT post a duplicate mirror.
  await AbiRuntime.prototype.deliverScheduledResult.call(
    fakeRuntime,
    { id: "job_cadence_paid_ads", name: "Paid Ads Daily Check", input: { sessionId: "devices:supervisor:main", project: "Paid Ads" } },
    { reply: persistedReply }
  );
  assert.deepEqual(localPersistenceFlags, [true], "must not duplicate messages already persisted in devices:supervisor:main");

  // Separate session (cron:job_other) -> MUST mirror into devices:supervisor:main.
  await AbiRuntime.prototype.deliverScheduledResult.call(
    fakeRuntime,
    { id: "job_other", name: "Separate Session Routine", input: { sessionId: "cron:job_other", project: "AI-SEO" } },
    { reply: "## AI-SEO update" }
  );
  assert.deepEqual(localPersistenceFlags, [true, false], "separate-session scheduled checks must still surface into Supervisor chat");
});

test("classifyThread treats dropped scheduled check timers as promised work", () => {
  const res = classifyThread({
    key: "paseo:srv.bob1",
    kind: "paseo",
    title: "Bob — unified chat & native mobile",
    agentStatus: "idle",
    prLookedUp: true,
    lastAgentText: "verify-nx-graph.yml run 48746126023 (bb4e5427d69, verify (staging)) is still running. Scheduling an 8-minute check before cutting staging/v1.338.0-rc.0.",
    lastActivityAt: "2026-12-11T08:49:53Z"
  });
  assert.equal(res.idle?.promised, true, "dropped scheduled check must be detected as promised work so Supervisor nudges it");
});

test("listCodingFleetThreads clears stale running ghosts with no active runner after 30 minutes", () => {
  const staleIso = new Date(Date.now() - 4 * 60 * 60_000).toISOString();
  const fakeStore = {
    listProjects: () => [{ projectId: "prj_bb", name: "BuildBetter", repoSlug: "buildbetter-app/buildbetter" }],
    listChats: () => [{
      chatId: "chat_stale_bob",
      projectId: "prj_bb",
      executionState: "direct_owned",
      title: "I want you to use the Build Better Staging MCP to pull all A",
      status: "running",
      branch: "bugfix/bob-thread-record-evidence-scope",
      updatedAt: staleIso,
      lastEventAt: staleIso
    }],
    readEvents: () => ({ events: [{ type: "message", role: "assistant", text: "Scheduling an 8-minute check before cutting staging/v1.338.0-rc.0.", ts: staleIso }] })
  };
  const threads = listCodingFleetThreads(fakeStore, { activeTurnChatIds: new Set() });
  assert.equal(threads.length, 1);
  assert.equal(threads[0].agentStatus, "idle", "stale running ghost with no live runner must become idle so Supervisor can nudge it");
});

test("CodingStore.search matches multi-term queries spanning chat branch/workspace and title (e.g. bob mcp)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-search-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new CodingStore({ dir });
  await store.ready;
  const project = store.upsertProject({ name: "BuildBetter", repoSlug: "buildbetter-app/buildbetter" });
  const chat = store.createChat({
    projectId: project.projectId,
    title: "I want you to use the Build Better Staging MCP to pull all A",
    branch: "bugfix/bob-thread-record-evidence-scope"
  });
  const hits = await store.search("bob mcp", { includeArchived: true, limit: 10 });
  assert.ok(hits.some((h) => h.chatId === chat.chatId), "bob mcp must match chat spanning branch (bob) and title (MCP)");
});
