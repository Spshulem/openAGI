import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import {
  DEFAULT_CLOSEOUT_CHECKS,
  applyPreferencePatch,
  defaultPreferences,
  isHardRedLineAction,
  normalizePreferences,
  resolveCloseoutChecklist
} from "../src/fleet/preferences.js";
import {
  archiveSessions,
  buildCloseoutPrompt,
  classifyCloseoutReply,
  evaluateCloseoutForThread,
  listCleanupCandidates,
  requestSessionCloseout
} from "../src/fleet/cleanup.js";
import { findReusablePaseoSession, readChatTranscript, startPaseoSession } from "../src/fleet/coordinator.js";
import { dispatchManagerGoal } from "../src/fleet/themes.js";
import { searchFleet } from "../src/fleet/search.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createFleetCapability } from "../src/fleet/remote.js";
import { fleetStatus, registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { SkillRegistry } from "../src/skills.js";
import {
  extractActionTargetBinding,
  intentCovers,
  matchesActionTargetBinding
} from "../src/owner-authority.js";

function tmpDir(prefix = "openagi-cleanup-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockSupervisor(dir, { threads = [], prs = [], activeWorkItems = [], selfSessionIds = [] } = {}) {
  const store = new FleetStore({ dir });
  const nowMs = Date.parse("2026-12-04T12:00:00Z");
  const knownThreads = new Map(threads.map((t) => [t.key, { ...t }]));
  const lastThreads = new Map(threads.map((t) => [t.key, { ...t }]));
  const sentMessages = [];
  const archivedKeys = new Set();
  const unarchivedKeys = new Set();

  store.recordSnapshot({
    at: new Date(nowMs).toISOString(),
    threads: threads.map((t) => ({
      key: t.key,
      kind: t.kind ?? "paseo",
      workspace: t.workspace ?? "openAGI",
      project: t.project ?? t.workspace ?? "openAGI",
      title: t.title ?? t.key,
      repo: t.repo ?? "Spshulem/openAGI",
      branch: t.branch ?? null,
      prRefs: t.prRefs ?? [],
      agentStatus: t.agentStatus ?? "idle",
      state: t.state ?? "idle",
      live: t.agentStatus === "running",
      archived: Boolean(t.archived),
      excluded: t.excluded ?? null,
      lastActivityAt: t.lastActivityAt ?? new Date(nowMs - 30 * 60_000).toISOString(),
      meta: t.meta ?? {}
    })),
    prs
  });

  let activeWorkSaves = 0;
  const activeWork = {
    state: { items: activeWorkItems },
    _save() { activeWorkSaves += 1; }
  };

  const supervisor = {
    store,
    config: {
      enabled: true,
      selfSessionIds,
      paseo: { enabled: true, url: "ws://127.0.0.1:6767/ws", timeoutMs: 5000 }
    },
    knownThreads,
    lastThreads,
    activeWork,
    now: () => nowMs,
    emitFleet() {},
    recordDiscoveredThread(thread) {
      if (thread?.key) {
        knownThreads.set(thread.key, { ...thread });
        lastThreads.set(thread.key, { ...thread });
      }
      return thread;
    },
    getState() {
      return {
        mode: store.mode ?? "propose",
        snapshot: store.snapshot,
        questions: store.openQuestions(),
        actions: store.actions(50),
        preferences: store.preferences(),
        createdSessions: store.createdSessions(),
        cards: []
      };
    },
    updatePreferences(patch) {
      const next = applyPreferencePatch(store.preferences(), patch, { now: nowMs });
      return store.savePreferences(next);
    },
    async sendOwnerMessage(key, message, opts = {}) {
      sentMessages.push({ key, message, opts });
      return { ok: true, delivery: { status: "sent", route: "paseo-send", detail: "delivered" } };
    },
    async archiveThread(key, { confirmed = false } = {}) {
      if (!confirmed) return { ok: false, status: "confirmation_required", detail: "Confirm first." };
      archivedKeys.add(key);
      const t = knownThreads.get(key);
      if (t) {
        t.archived = true;
        lastThreads.set(key, { ...t });
      }
      return { ok: true, status: "archived_session", threadKey: key, detail: "Archived in Paseo." };
    },
    async unarchiveThread(key) {
      unarchivedKeys.add(key);
      const t = knownThreads.get(key);
      if (t) {
        t.archived = false;
        lastThreads.set(key, { ...t });
      }
      return { ok: true, status: "unarchived_session", threadKey: key, detail: "Restored in Paseo." };
    },
    async listCleanupCandidates(options) {
      return listCleanupCandidates(supervisor, options);
    },
    async requestSessionCloseout(options) {
      return requestSessionCloseout(supervisor, options);
    },
    async archiveSessions(options) {
      return archiveSessions(supervisor, options);
    },
    sentMessages,
    archivedKeys,
    unarchivedKeys,
    getActiveWorkSaves: () => activeWorkSaves
  };
  return supervisor;
}

test("customizable sessionCleanup preferences merge, add, remove, replace, and redact close-out checks", () => {
  const base = defaultPreferences();
  assert.equal(base.sessionCleanup.suggestCleanup, true);
  assert.deepEqual(base.sessionCleanup.closeoutChecks, []);
  assert.deepEqual(resolveCloseoutChecklist(base), [...DEFAULT_CLOSEOUT_CHECKS]);

  // Open-source defaults never hardcode any proprietary MCP or team service names.
  for (const check of DEFAULT_CLOSEOUT_CHECKS) {
    assert.doesNotMatch(check, /buildbetter|zeroshot/i);
  }

  // Additive custom check (e.g. a team-specific MCP upload requirement configured per workspace).
  const added = applyPreferencePatch(base, {
    sessionCleanup: {
      addCloseoutChecks: [
        "Verify this coding session has been uploaded via our team archive MCP before archiving."
      ]
    }
  });
  const checklist = resolveCloseoutChecklist(added);
  assert.equal(checklist.length, DEFAULT_CLOSEOUT_CHECKS.length + 1);
  assert.match(checklist.at(-1), /team archive MCP/i);

  // Removing by substring works without touching other checks.
  const removed = applyPreferencePatch(added, {
    sessionCleanup: { removeCloseoutChecks: ["team archive MCP"] }
  });
  assert.deepEqual(removed.sessionCleanup.closeoutChecks, []);

  // replaceDefaultChecks replaces defaults only when custom checks are non-empty.
  const replaced = normalizePreferences({
    sessionCleanup: {
      suggestCleanup: false,
      replaceDefaultChecks: true,
      closeoutChecks: ["Custom check A", "Custom check B"]
    }
  });
  assert.equal(replaced.sessionCleanup.suggestCleanup, false);
  assert.deepEqual(resolveCloseoutChecklist(replaced), ["Custom check A", "Custom check B"]);
});

test("FleetStore persists createdSessions and closeoutChecks across reload", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new FleetStore({ dir });
  store.markSessionCreated("paseo:srv_1.a1", {
    source: "supervisor-start",
    workspace: "openAGI",
    project: "openAGI",
    title: "Fix sidebar badge"
  });
  store.recordCloseoutRequest("paseo:srv_1.a1", {
    checklist: ["Check 1", "Custom check 2"],
    extraChecks: ["Custom check 2"]
  });
  store.recordCloseoutVerdict("paseo:srv_1.a1", {
    status: "ready_to_archive",
    replySnippet: "Everything verified. CLOSEOUT_STATUS: READY_TO_ARCHIVE"
  });

  const reloaded = new FleetStore({ dir });
  assert.equal(reloaded.isSupervisorCreatedSession("paseo:srv_1.a1"), true);
  assert.equal(reloaded.isSupervisorCreatedSession("paseo:srv_1.other"), false);
  assert.equal(reloaded.createdSessionMeta("paseo:srv_1.a1")?.source, "supervisor-start");
  assert.equal(reloaded.closeoutStatus("paseo:srv_1.a1")?.status, "ready_to_archive");
  assert.deepEqual(reloaded.closeoutStatus("paseo:srv_1.a1")?.checklist, ["Check 1", "Custom check 2"]);
});

test("classifyCloseoutReply is fail-closed on caveats and honors last explicit marker", () => {
  assert.equal(
    classifyCloseoutReply("1. PR merged.\n2. All checks complete.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE").status,
    "ready_to_archive"
  );
  assert.equal(
    classifyCloseoutReply("PR is merged, but artifact is not uploaded yet.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE").status,
    "has_remaining_work"
  );
  assert.equal(
    classifyCloseoutReply("Quoted CLOSEOUT_STATUS: READY_TO_ARCHIVE from prompt.\nStill pending tests.\nCLOSEOUT_STATUS: NOT_READY").status,
    "has_remaining_work"
  );
  assert.equal(
    classifyCloseoutReply("Thanks, I looked at the files.").status,
    "has_remaining_work"
  );
  assert.equal(
    classifyCloseoutReply("Everything is merged and complete, ready to archive!").status,
    "ready_to_archive"
  );
});

test("end-to-end cleanup flow: candidates, custom closeout prompt, GitHub PR truth override, checklist drift, post-closeout activity, archive & restore", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const nowMs = Date.parse("2026-12-04T12:00:00Z");
  const mergedKey = "paseo:srv_1.sup_merged";
  const openPrKey = "paseo:srv_1.open_pr";
  const runningKey = "paseo:srv_1.running_1";
  const selfKey = "paseo:srv_1.self_sup";

  const sup = makeMockSupervisor(dir, {
    selfSessionIds: ["self_sup"],
    threads: [
      {
        key: mergedKey,
        kind: "paseo",
        id: "sup_merged",
        workspace: "openAGI",
        project: "openAGI",
        title: "Ship formatting fix #442",
        prRefs: ["Spshulem/openAGI#442"],
        agentStatus: "idle",
        state: "done",
        lastActivityAt: new Date(nowMs - 45 * 60_000).toISOString(),
        meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
      },
      {
        key: openPrKey,
        kind: "paseo",
        id: "open_pr",
        workspace: "openAGI",
        project: "openAGI",
        title: "Work on open PR #499",
        prRefs: ["Spshulem/openAGI#499"],
        agentStatus: "idle",
        state: "pr-not-ready",
        lastActivityAt: new Date(nowMs - 30 * 60_000).toISOString(),
        meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
      },
      {
        key: runningKey,
        kind: "paseo",
        id: "running_1",
        workspace: "openAGI",
        project: "openAGI",
        title: "Actively running chat",
        agentStatus: "running",
        state: "running",
        lastActivityAt: new Date(nowMs - 1 * 60_000).toISOString(),
        meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
      },
      {
        key: selfKey,
        kind: "paseo",
        id: "self_sup",
        workspace: "openAGI",
        project: "openAGI",
        title: "Supervisor self",
        agentStatus: "idle",
        excluded: "self",
        lastActivityAt: new Date(nowMs - 120 * 60_000).toISOString(),
        meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
      }
    ],
    prs: [
      { ref: "Spshulem/openAGI#442", state: "MERGED", mergedAt: new Date(nowMs - 60 * 60_000).toISOString() },
      { ref: "Spshulem/openAGI#499", state: "OPEN" }
    ],
    activeWorkItems: [
      { id: "aw_442", project: "openAGI", goal: "Ship #442", state: "done", outcomeVerified: true, owner: { threadKey: mergedKey }, archivedAt: null }
    ]
  });

  sup.store.markSessionCreated(mergedKey, { source: "supervisor-start", workspace: "openAGI", title: "Ship formatting fix #442" });
  sup.updatePreferences({
    sessionCleanup: {
      addCloseoutChecks: ["Verify session transcript was uploaded to workspace archive MCP."]
    }
  });

  // 1. Cleanup candidates exclude running, self, and open-PR chats by default.
  const initial = await sup.listCleanupCandidates({ onlyCreatedBySupervisor: true });
  assert.equal(initial.candidates.length, 1);
  assert.equal(initial.candidates[0].key, mergedKey);
  assert.equal(initial.candidates[0].createdBySupervisor, true);
  assert.equal(initial.candidates[0].closeout.status, "not_checked");
  assert.equal(initial.customChecksConfigured, true);

  // Archiving before close-out is blocked when requireCloseout=true.
  const preArchive = await sup.archiveSessions({ keys: [mergedKey], confirmed: true });
  assert.equal(preArchive.ok, false);
  assert.equal(preArchive.results[0].status, "blocked_needs_closeout");

  // 2. Request close-out sends prompt with both default and custom checks.
  const reqRes = await sup.requestSessionCloseout({ keys: [mergedKey, runningKey, selfKey] });
  assert.equal(reqRes.requestedCount, 1);
  assert.equal(reqRes.results.find((r) => r.key === runningKey).status, "skipped_running");
  assert.equal(reqRes.results.find((r) => r.key === selfKey).status, "blocked_self");
  assert.equal(sup.sentMessages.length, 1);
  assert.match(sup.sentMessages[0].message, /workspace archive MCP/i);
  assert.match(sup.sentMessages[0].message, /CLOSEOUT_STATUS: READY_TO_ARCHIVE/);

  // 3. Simulate agent replying READY_TO_ARCHIVE after requestedAt.
  const mergedThread = sup.knownThreads.get(mergedKey);
  mergedThread.lastAgentAt = new Date(nowMs + 30_000).toISOString();
  mergedThread.lastAgentText = "PR #442 merged, uploaded to workspace archive MCP.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE";
  sup.lastThreads.set(mergedKey, { ...mergedThread });

  const afterReply = await sup.listCleanupCandidates();
  assert.equal(afterReply.candidates[0].closeout.status, "ready_to_archive");

  // 4. Checklist drift: adding another custom check invalidates the earlier READY verdict!
  sup.updatePreferences({
    sessionCleanup: {
      addCloseoutChecks: ["Confirm release notes were updated."]
    }
  });
  const afterDrift = await sup.archiveSessions({ keys: [mergedKey], confirmed: true });
  assert.equal(afterDrift.ok, false);
  assert.equal(afterDrift.results[0].status, "blocked_needs_closeout");
  assert.equal(afterDrift.results[0].staleReason, "checklist_updated");

  // Remove the extra check and re-verify ready; also test post-closeout new user activity invalidation!
  sup.updatePreferences({
    sessionCleanup: { removeCloseoutChecks: ["release notes"] }
  });
  const staleCheck = evaluateCloseoutForThread(
    {
      ...mergedThread,
      lastUserAt: new Date(nowMs + 120_000).toISOString(),
      lastUserText: "Actually start working on a new feature now",
      lastAgentAt: new Date(nowMs + 180_000).toISOString(),
      lastAgentText: "All checks are complete and ready to archive"
    },
    sup.store,
    { requiredChecklist: resolveCloseoutChecklist(sup.store.preferences()), nowMs: nowMs + 200_000 }
  );
  assert.equal(staleCheck.status, "not_checked");
  assert.equal(staleCheck.staleReason, "new_activity_after_closeout");

  // 5. Untrusted agent claiming READY_TO_ARCHIVE while live GitHub PR is OPEN is blocked!
  sup.store.recordCloseoutRequest(openPrKey, { checklist: resolveCloseoutChecklist(sup.store.preferences()), at: nowMs });
  const openThread = sup.knownThreads.get(openPrKey);
  openThread.lastAgentAt = new Date(nowMs + 20_000).toISOString();
  openThread.lastAgentText = "All merged! CLOSEOUT_STATUS: READY_TO_ARCHIVE";
  sup.lastThreads.set(openPrKey, { ...openThread });
  const openEval = evaluateCloseoutForThread(openThread, sup.store, {
    livePrStates: [{ ref: "Spshulem/openAGI#499", state: "OPEN" }],
    requiredChecklist: resolveCloseoutChecklist(sup.store.preferences()),
    nowMs: nowMs + 25_000
  });
  assert.equal(openEval.status, "has_remaining_work");
  assert.equal(openEval.mismatch, "open_pr_remains");

  // 6. Self session is NEVER archivable, even with force=true!
  const selfArchive = await sup.archiveSessions({ keys: [selfKey], force: true, confirmed: true });
  assert.equal(selfArchive.ok, false);
  assert.equal(selfArchive.results[0].status, "blocked_self");

  // 7. Archive verified merged session, sync Active Work archivedAt, then restore with action='unarchive'
  //    and confirm linked Active Work archivedAt is cleared and persisted.
  const savesBeforeArchive = sup.getActiveWorkSaves();
  const archived = await sup.archiveSessions({ keys: [mergedKey], confirmed: true });
  assert.equal(archived.ok, true);
  assert.equal(archived.succeededCount, 1);
  assert.equal(sup.archivedKeys.has(mergedKey), true);
  assert.ok(sup.activeWork.state.items[0].archivedAt);
  assert.equal(sup.getActiveWorkSaves(), savesBeforeArchive + 1);

  const restored = await sup.archiveSessions({ keys: [mergedKey], action: "unarchive", confirmed: true });
  assert.equal(restored.ok, true);
  assert.equal(sup.unarchivedKeys.has(mergedKey), true);
  assert.equal(sup.store.closeoutStatus(mergedKey), null);
  assert.equal(sup.activeWork.state.items[0].archivedAt, null);
  assert.equal(sup.getActiveWorkSaves(), savesBeforeArchive + 2);
});

test("startPaseoSession reuses matching PR, topic, sleeping, and context sessions while keeping distinct tasks separate", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const nowMs = Date.parse("2026-12-04T12:00:00Z");
  const loginKey = "paseo:srv_1.login_chat";
  const sleepingPrKey = "paseo:srv_1.pr442_sleep";
  const genericContextKey = "paseo:srv_1.generic_probe";

  const sup = makeMockSupervisor(dir, {
    threads: [
      {
        key: loginKey,
        kind: "paseo",
        id: "login_chat",
        workspace: "mobile-app",
        project: "mobile-app",
        title: "Fix Android production login",
        agentStatus: "idle",
        lastActivityAt: new Date(nowMs - 10 * 60_000).toISOString(),
        meta: { serverId: "srv_1", paseoCwd: "/home/dev/mobile-app" }
      },
      {
        key: sleepingPrKey,
        kind: "paseo",
        id: "pr442_sleep",
        workspace: "openAGI",
        project: "openAGI",
        title: "Supervisor memory audit",
        prRefs: ["Spshulem/openAGI#442"],
        agentStatus: "idle",
        lastActivityAt: new Date(nowMs - 60 * 60_000).toISOString(),
        meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI", paseoClosed: true }
      },
      {
        key: genericContextKey,
        kind: "paseo",
        id: "generic_probe",
        workspace: "openAGI",
        project: "openAGI",
        title: "openagi probe",
        agentStatus: "idle",
        lastUserText: "Investigate sparkle appcast notarization stapling pipeline",
        lastAgentText: "Checked sparkle appcast notarization stapling script",
        lastActivityAt: new Date(nowMs - 20 * 60_000).toISOString(),
        meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
      }
    ]
  });

  // 1. Reuses sleeping Paseo session matching PR #442 even without "Continue" phrasing!
  const prHit = findReusablePaseoSession(sup, {
    serverId: "srv_1",
    cwd: "/home/dev/openAGI",
    workspaceLabel: "openAGI",
    title: "Re-run CI on #442",
    prompt: "Check failing tests on PR #442"
  });
  assert.equal(prHit?.thread?.key, sleepingPrKey);
  assert.match(prHit?.reason ?? "", /PR #442/);

  // 2. Does NOT reuse #442 chat when request explicitly targets a different PR #500!
  const diffPrHit = findReusablePaseoSession(sup, {
    serverId: "srv_1",
    cwd: "/home/dev/openAGI",
    workspaceLabel: "openAGI",
    title: "Supervisor memory audit #500",
    prompt: "Check PR #500"
  });
  assert.equal(diffPrHit, null);

  // 3. Reuses existing session on strong topic coverage ("Android production login")...
  const topicHit = findReusablePaseoSession(sup, {
    serverId: "srv_1",
    cwd: "/home/dev/mobile-app",
    workspaceLabel: "mobile-app",
    title: "Android production login timeout",
    prompt: "Update Android production login error handling"
  });
  assert.equal(topicHit?.thread?.key, loginKey);

  // 4. ...while keeping genuinely distinct work ("Android production checkout") separate!
  const distinctHit = findReusablePaseoSession(sup, {
    serverId: "srv_1",
    cwd: "/home/dev/mobile-app",
    workspaceLabel: "mobile-app",
    title: "Fix Android production checkout",
    prompt: "Fix Android production checkout crash"
  });
  assert.equal(distinctHit, null);

  // 5. Reuses generic-titled session via deep conversation context overlap!
  const contextHit = findReusablePaseoSession(sup, {
    serverId: "srv_1",
    cwd: "/home/dev/openAGI",
    workspaceLabel: "openAGI",
    title: "Sparkle notarization",
    prompt: "Debug sparkle appcast notarization stapling failure"
  });
  assert.equal(contextHit?.thread?.key, genericContextKey);

  // 6. startPaseoSession actually routes to the matched session instead of calling api.agents.create,
  // and forceNew: true creates a new session tagged with openagi.created_by=supervisor!
  let createCalls = [];
  const hostObj = {
    providers: {
      waitForReady: async () => ({
        entries: [{ provider: "codex", status: "ready", models: [{ id: "gpt-6.2-sol", default: true }] }]
      })
    },
    agents: {
      create: async (opts) => {
        createCalls.push(opts);
        return {
          id: "created_new_1",
          current: () => ({
            id: "created_new_1",
            status: "running",
            cwd: opts.cwd,
            title: opts.title,
            provider: "codex",
            model: "gpt-6.2-sol",
            labels: opts.labels
          })
        };
      },
      ref: () => ({ refresh: async () => {}, current: () => null })
    }
  };
  const mockFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => ({ self: { serverId: "srv_1" }, hosts: [] }),
      client: () => hostObj
    },
    ...hostObj
  });

  const reused = await startPaseoSession(sup, {
    serverId: "srv_1",
    cwd: "/home/dev/openAGI",
    workspace: "openAGI",
    prompt: "Fix CI check on PR #442",
    factory: mockFactory
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.key, sleepingPrKey);
  assert.equal(createCalls.length, 0);

  const forced = await startPaseoSession(sup, {
    serverId: "srv_1",
    cwd: "/home/dev/openAGI",
    workspace: "openAGI",
    title: "Fresh parallel audit",
    prompt: "Run a fresh parallel audit on PR #442",
    forceNew: true,
    factory: mockFactory
  });
  assert.equal(forced.status, "started");
  assert.equal(forced.createdBySupervisor, true);
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].labels?.["openagi.created_by"], "supervisor");
  assert.equal(sup.store.isSupervisorCreatedSession("paseo:srv_1.created_new_1"), true);

  // searchFleet surfaces createdBySupervisor and reusable signals!
  const searchRes = searchFleet(sup.getState(), { query: "Fresh parallel audit", natural: true }, sup.knownThreads);
  const hit = searchRes.results.find((r) => r.key === "paseo:srv_1.created_new_1");
  assert.ok(hit);
  assert.equal(hit.createdBySupervisor, true);
  assert.equal(hit.reusable, true);
});

test("dispatchManagerGoal recalls generic-titled session via BM25 search instead of spawning a duplicate", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const nowMs = Date.parse("2026-12-04T12:00:00Z");
  const genericKey = "paseo:srv_1.generic_telemetry";
  const sup = makeMockSupervisor(dir, {
    threads: [
      {
        key: genericKey,
        kind: "paseo",
        id: "generic_telemetry",
        workspace: "openAGI",
        project: "openAGI",
        title: "openagi scratch",
        agentStatus: "idle",
        lastUserText: "Implement clickhouse telemetry ingestion pipeline",
        lastAgentText: "Clickhouse telemetry ingestion batcher is wired and tested",
        lastActivityAt: new Date(nowMs - 25 * 60_000).toISOString(),
        meta: {
          serverId: "srv_1",
          paseoCwd: "/home/dev/openAGI",
          conversation: [
            { role: "user", text: "Implement clickhouse telemetry ingestion pipeline" },
            { role: "assistant", text: "Clickhouse telemetry ingestion batcher is wired and tested" }
          ]
        }
      }
    ]
  });
  sup.trackWork = (item) => ({ item: { id: "aw_1", ...item } });

  const mockFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ hosts: [{ serverId: "srv_1", online: true }] }) },
    host: () => ({
      projects: { list: async () => ({ projects: [] }) },
      workspaces: { list: async () => ({ workspaces: [{ id: "ws_1", path: "/home/dev/openAGI", name: "openAGI" }] }) },
      agents: {
        list: async () => ({
          agents: [{
            id: "generic_telemetry",
            title: "openagi scratch",
            cwd: "/home/dev/openAGI",
            status: "idle",
            updatedAt: new Date(nowMs - 25 * 60_000).toISOString()
          }]
        }),
        ref: () => ({ timeline: async () => ({ entries: [] }) })
      }
    })
  });

  const preview = await dispatchManagerGoal(sup, {
    project: "openAGI",
    goal: "Follow up on the clickhouse telemetry ingestion pipeline",
    mode: "preview",
    factory: mockFactory
  });
  assert.equal(preview.status, "suggest_existing");
  assert.equal(preview.matchedSession?.key, genericKey);
});

test("authority, red-line guards, target binding, HTTP routes, remote capability, tools, and optional session-cleanup skill", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Owner authority & Hard Red Line enforcement.
  assert.equal(intentCovers("clean up finished chats", "fleet_archive_session"), true);
  assert.equal(intentCovers("archive those merged sessions", "fleet_archive_session"), true);
  assert.equal(intentCovers("run close-out check on finished chats", "fleet_request_closeout"), true);
  assert.equal(intentCovers("what is the status of openAGI?", "fleet_archive_session"), false);

  assert.equal(isHardRedLineAction("fleet_archive_session", { action: "archive", force: true }), true);
  assert.equal(isHardRedLineAction("fleet_archive_session", { action: "archive", requireCloseout: false }), true);
  assert.equal(isHardRedLineAction("fleet_archive_session", { action: "archive", force: false, requireCloseout: true }), false);
  assert.equal(isHardRedLineAction("fleet_archive_session", { action: "unarchive" }), false);

  // Target binding prevents escalating safe archive into force/skip-closeout or swapping keys.
  const binding = extractActionTargetBinding("fleet_archive_session", {
    keys: ["paseo:srv_1.a1"],
    action: "archive",
    force: false,
    requireCloseout: true
  });
  assert.equal(matchesActionTargetBinding(binding, "fleet_archive_session", {
    keys: ["paseo:srv_1.a1"],
    action: "archive",
    force: false,
    requireCloseout: true
  }), true);
  assert.equal(matchesActionTargetBinding(binding, "fleet_archive_session", {
    keys: ["paseo:srv_1.a1"],
    action: "archive",
    force: true,
    requireCloseout: true
  }), false);
  assert.equal(matchesActionTargetBinding(binding, "fleet_archive_session", {
    keys: ["paseo:srv_1.a1"],
    action: "archive",
    force: false,
    requireCloseout: false
  }), false);
  assert.equal(matchesActionTargetBinding(binding, "fleet_archive_session", {
    keys: ["paseo:srv_1.other"],
    action: "archive",
    force: false,
    requireCloseout: true
  }), false);

  // 2. Tools registration & fleetStatus cleanupSummary.
  const sup = makeMockSupervisor(dir, {
    threads: [{
      key: "paseo:srv_1.done1",
      kind: "paseo",
      id: "done1",
      workspace: "openAGI",
      title: "Done PR #442",
      prRefs: ["Spshulem/openAGI#442"],
      agentStatus: "idle",
      state: "done",
      meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
    }],
    prs: [{ ref: "Spshulem/openAGI#442", state: "MERGED" }]
  });
  sup.store.markSessionCreated("paseo:srv_1.done1", { source: "supervisor-start", workspace: "openAGI" });
  sup.cleanupSummary = () => ({ candidates: 1, supervisorCreated: 1, readyToArchive: 0, awaitingCloseout: 0, suggestCleanup: true });

  const status = fleetStatus(sup);
  assert.equal(status.cleanupSummary?.candidates, 1);
  assert.equal(status.cleanupSummary?.supervisorCreated, 1);

  const registry = new ToolRegistry();
  registerFleetTools(registry, sup);
  assert.equal(registry.has("fleet_cleanup_candidates"), true);
  assert.equal(registry.has("fleet_request_closeout"), true);
  assert.equal(registry.has("fleet_archive_session"), true);

  // 3. HTTP route & remote capability allowlist parity.
  const cap = createFleetCapability(sup);
  const candRes = await cap.invoke("request", {
    method: "GET",
    path: "/fleet/api/cleanup/candidates",
    body: { onlyCreatedBySupervisor: true }
  });
  assert.equal(candRes.response.status, 200);
  assert.equal(candRes.response.body.candidates.length, 1);

  const closeRes = await cap.invoke("request", {
    method: "POST",
    path: "/fleet/api/cleanup/closeout",
    body: { keys: ["paseo:srv_1.done1"] }
  });
  assert.equal(closeRes.response.status, 200);
  assert.equal(closeRes.response.body.result.requestedCount, 1);

  const unconfirmedArch = await cap.invoke("request", {
    method: "POST",
    path: "/fleet/api/cleanup/archive",
    body: { keys: ["paseo:srv_1.done1"], confirmed: false }
  });
  assert.equal(unconfirmedArch.response.status, 409);

  // 4. Optional bundled skill loads cleanly and can be overridden in user skills dir.
  const bundledDir = path.resolve("examples/skills");
  const userSkillsDir = path.join(dir, "skills");
  const skills = new SkillRegistry({ dirs: [bundledDir, userSkillsDir] });
  assert.equal(skills.has("session-cleanup"), true);
  assert.doesNotMatch(skills.skills.get("session-cleanup").body, /buildbetter|zeroshot/i);

  fs.mkdirSync(path.join(userSkillsDir, "session-cleanup"), { recursive: true });
  fs.writeFileSync(
    path.join(userSkillsDir, "session-cleanup", "SKILL.md"),
    "---\nname: session-cleanup\ndescription: Custom team cleanup\n---\n\nAlways verify team MCP upload first.\n"
  );
  skills.reload();
  assert.match(skills.skills.get("session-cleanup").body, /team MCP upload/i);
});

test("Codex #449 fixes: negated checklist confirmations pass, full 10-custom + extraChecks persist, and archive refreshes verified sessions live", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Negated confirmations of the default checklist ("No unpushed commits or uncommitted changes. No remaining work.")
  //    must classify as ready_to_archive, while unnegated caveats still fail closed.
  assert.equal(
    classifyCloseoutReply("All changes merged. No unpushed commits or uncommitted changes. No remaining work. Nothing left to do.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE").status,
    "ready_to_archive"
  );
  assert.equal(
    classifyCloseoutReply("All changes merged with 0 remaining tasks and without any unpushed local commits.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE").status,
    "ready_to_archive"
  );
  assert.equal(
    classifyCloseoutReply("No, there are unpushed commits remaining.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE").status,
    "has_remaining_work"
  );
  assert.equal(
    classifyCloseoutReply("PR merged, but uncommitted changes remain locally.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE").status,
    "has_remaining_work"
  );

  // 2. When 10 saved custom checks are configured (14 base items with defaults), one-off extraChecks
  //    are preserved end-to-end through resolveCloseoutChecklist and FleetStore persistence!
  const tenCustom = Array.from({ length: 10 }, (_, i) => `Custom workspace requirement ${i + 1}`);
  const prefs = normalizePreferences({ sessionCleanup: { closeoutChecks: tenCustom } });
  const extraChecks = ["One-off release upload check", "One-off changelog confirmation"];
  const combined = resolveCloseoutChecklist(prefs, extraChecks);
  assert.equal(combined.length, DEFAULT_CLOSEOUT_CHECKS.length + 10 + 2);
  assert.ok(combined.includes("One-off release upload check"));
  assert.ok(combined.includes("One-off changelog confirmation"));

  const store = new FleetStore({ dir });
  store.recordCloseoutRequest("paseo:srv_1.full_list", { checklist: combined, extraChecks });
  const reloaded = new FleetStore({ dir });
  assert.equal(reloaded.closeoutStatus("paseo:srv_1.full_list")?.checklist?.length, combined.length);
  assert.ok(reloaded.closeoutStatus("paseo:srv_1.full_list")?.checklist?.includes("One-off release upload check"));

  // 3. archiveSessions refreshes ALREADY-VERIFIED sessions live before checking running status & close-out validity!
  const nowMs = Date.parse("2026-12-04T12:00:00Z");
  const verifiedKey = "paseo:srv_1.verified_stale";
  const sup = makeMockSupervisor(dir, {
    threads: [{
      key: verifiedKey,
      kind: "paseo",
      id: "verified_stale",
      workspace: "openAGI",
      title: "Verified chat that later received new work",
      agentStatus: "idle",
      state: "done",
      lastActivityAt: new Date(nowMs - 10 * 60_000).toISOString(),
      meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
    }]
  });
  const baseChecklist = resolveCloseoutChecklist(sup.store.preferences());
  sup.store.recordCloseoutRequest(verifiedKey, { checklist: baseChecklist, at: nowMs - 120_000 });
  sup.store.recordCloseoutVerdict(verifiedKey, {
    status: "ready_to_archive",
    repliedAt: nowMs - 90_000,
    replySnippet: "CLOSEOUT_STATUS: READY_TO_ARCHIVE",
    at: nowMs - 85_000
  });

  // Case A: live readChatTranscript shows the session is now actively running a new turn!
  sup.readChatTranscript = async () => ({
    key: verifiedKey,
    status: "running",
    messages: [
      { role: "supervisor", text: "[OpenAGI supervisor] Owner says: Also patch the retry backoff", at: new Date(nowMs - 20_000).toISOString() }
    ]
  });
  const blockedRunning = await sup.archiveSessions({ keys: [verifiedKey], confirmed: true });
  assert.equal(blockedRunning.ok, false);
  assert.equal(blockedRunning.results[0].status, "blocked_running");
  assert.equal(sup.archivedKeys.has(verifiedKey), false);

  // Case B: live readChatTranscript shows the session finished a NEW user/supervisor turn (now idle again),
  //         which MUST invalidate the stale prior READY verdict!
  sup.readChatTranscript = async () => ({
    key: verifiedKey,
    status: "idle",
    messages: [
      { role: "supervisor", text: "[OpenAGI supervisor] Owner says: Also patch the retry backoff", at: new Date(nowMs - 20_000).toISOString() },
      { role: "assistant", text: "Patched retry backoff and pushed.", at: new Date(nowMs - 5_000).toISOString() }
    ]
  });
  const blockedNewWork = await sup.archiveSessions({ keys: [verifiedKey], confirmed: true });
  assert.equal(blockedNewWork.ok, false);
  assert.equal(blockedNewWork.results[0].status, "blocked_needs_closeout");
  assert.equal(blockedNewWork.results[0].staleReason, "new_activity_after_closeout");
  assert.equal(sup.archivedKeys.has(verifiedKey), false);
});

test("Codex #449 Round 2 fixes: unknown PR state blocks safe archive, mixed-clause remaining work fails closed, and explicit workspace/host boundaries are preserved during reuse", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Mixed confirmation + remaining-work clauses fail closed, while clean multi-statement negations pass.
  assert.equal(
    classifyCloseoutReply("No unpushed commits but remaining work includes uploading the release artifact. CLOSEOUT_STATUS: READY_TO_ARCHIVE").status,
    "has_remaining_work"
  );
  assert.equal(
    classifyCloseoutReply("No unpushed commits and remaining work includes uploading the release artifact. CLOSEOUT_STATUS: READY_TO_ARCHIVE").status,
    "has_remaining_work"
  );
  assert.equal(
    classifyCloseoutReply("No unpushed commits, there are uncommitted changes locally. CLOSEOUT_STATUS: READY_TO_ARCHIVE").status,
    "has_remaining_work"
  );
  assert.equal(
    classifyCloseoutReply("No unpushed commits or uncommitted changes. Remaining work: none. Nothing else is left to do.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE").status,
    "ready_to_archive"
  );

  // 2. Tracked PR with UNKNOWN state (absent from GitHub snapshot) blocks safe archive and candidate readiness,
  //    unless the owner explicitly passes force=true.
  const nowMs = Date.parse("2026-12-04T12:00:00Z");
  const unknownPrKey = "paseo:srv_1.unread_pr";
  const supUnknown = makeMockSupervisor(dir, {
    threads: [{
      key: unknownPrKey,
      kind: "paseo",
      id: "unread_pr",
      workspace: "openAGI",
      title: "Fix PR #777",
      prRefs: ["Spshulem/openAGI#777"],
      agentStatus: "idle",
      state: "done",
      lastActivityAt: new Date(nowMs - 30 * 60_000).toISOString(),
      meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
    }],
    prs: [] // GitHub snapshot does not include #777 -> UNKNOWN state!
  });
  supUnknown.store.markSessionCreated(unknownPrKey, { source: "supervisor-start", workspace: "openAGI" });
  const baseChecklist = resolveCloseoutChecklist(supUnknown.store.preferences());
  supUnknown.store.recordCloseoutRequest(unknownPrKey, { checklist: baseChecklist, at: nowMs - 120_000 });
  supUnknown.store.recordCloseoutVerdict(unknownPrKey, {
    status: "ready_to_archive",
    repliedAt: nowMs - 90_000,
    replySnippet: "PR #777 merged. CLOSEOUT_STATUS: READY_TO_ARCHIVE",
    at: nowMs - 85_000
  });

  // Excluded from default cleanup candidates and status summary while PR state is UNKNOWN.
  const defaultCands = await supUnknown.listCleanupCandidates();
  assert.equal(defaultCands.candidates.length, 0);
  const includedCands = await supUnknown.listCleanupCandidates({ includeOpenPrs: true });
  assert.equal(includedCands.candidates.length, 1);
  assert.equal(includedCands.candidates[0].closeout.status, "has_remaining_work");
  assert.equal(includedCands.candidates[0].closeout.mismatch, "pr_state_unknown");

  // Ordinary confirmed archive (force: false) MUST block on UNKNOWN PR state!
  const blockedUnknown = await supUnknown.archiveSessions({ keys: [unknownPrKey], confirmed: true });
  assert.equal(blockedUnknown.ok, false);
  assert.equal(blockedUnknown.results[0].status, "blocked_unknown_pr");
  assert.deepEqual(blockedUnknown.results[0].unknownPrs, ["Spshulem/openAGI#777"]);
  assert.equal(supUnknown.archivedKeys.has(unknownPrKey), false);

  // Explicit force=true still overrides when confirmed by the owner.
  const forcedUnknown = await supUnknown.archiveSessions({ keys: [unknownPrKey], force: true, confirmed: true });
  assert.equal(forcedUnknown.ok, true);
  assert.equal(supUnknown.archivedKeys.has(unknownPrKey), true);

  // 3. Explicit host/cwd boundaries and repository identity prevent cross-repo/cross-host basename collisions!
  const otherOrgKey = "paseo:other_host.web_123";
  const sameHostOtherOrgKey = "paseo:requested.other_web_123";
  const sameRepoWorktreeKey = "paseo:requested.my_web_wt";
  const supScope = makeMockSupervisor(dir, {
    threads: [
      {
        key: otherOrgKey,
        kind: "paseo",
        id: "web_123",
        workspace: "web",
        project: "web",
        repo: "other-org/web",
        title: "Fix PR #123",
        prRefs: ["other-org/web#123"],
        agentStatus: "idle",
        lastActivityAt: new Date(nowMs - 5 * 60_000).toISOString(),
        meta: { serverId: "other_host", paseoCwd: "/srv/other-org/web" }
      },
      {
        key: sameHostOtherOrgKey,
        kind: "paseo",
        id: "other_web_123",
        workspace: "web",
        project: "web",
        repo: "other-org/web",
        title: "Fix PR #123",
        prRefs: ["other-org/web#123"],
        agentStatus: "idle",
        lastActivityAt: new Date(nowMs - 6 * 60_000).toISOString(),
        meta: { serverId: "requested", paseoCwd: "/srv/other-org/web" }
      },
      {
        key: sameRepoWorktreeKey,
        kind: "paseo",
        id: "my_web_wt",
        workspace: "web",
        project: "web",
        repo: "my-org/web",
        title: "Fix PR #456",
        prRefs: ["my-org/web#456"],
        agentStatus: "idle",
        lastActivityAt: new Date(nowMs - 7 * 60_000).toISOString(),
        meta: { serverId: "requested", paseoCwd: "/srv/my-org/web-wt" }
      }
    ]
  });

  // Explicit serverId + cwd MUST NOT reuse other-org/web on another host or different directory!
  const collisionHit = findReusablePaseoSession(supScope, {
    serverId: "requested",
    cwd: "/srv/my-org/web",
    prompt: "Fix PR #123"
  });
  assert.equal(collisionHit, null);

  // Even same-repo worktree is NOT reused when caller explicitly pinned cwd="/srv/my-org/web"!
  const pinnedCwdHit = findReusablePaseoSession(supScope, {
    serverId: "requested",
    cwd: "/srv/my-org/web",
    repo: "my-org/web",
    explicitServerId: true,
    explicitCwd: true,
    prompt: "Fix PR #456"
  });
  assert.equal(pinnedCwdHit, null);

  // When cwd is NOT explicitly pinned (e.g. resolved from workspace name with verified owner/repo),
  // a verified same-repo worktree session IS safely reused, while other-org/web is STILL rejected!
  const verifiedRepoHit = findReusablePaseoSession(supScope, {
    serverId: "requested",
    cwd: "/srv/my-org/web",
    repo: "my-org/web",
    explicitServerId: true,
    explicitCwd: false,
    prompt: "Fix PR #456"
  });
  assert.equal(verifiedRepoHit?.thread?.key, sameRepoWorktreeKey);

  const crossOrgUnpinnedHit = findReusablePaseoSession(supScope, {
    serverId: "requested",
    cwd: "/srv/my-org/web",
    repo: "my-org/web",
    explicitServerId: false,
    explicitCwd: false,
    prompt: "Fix PR #123"
  });
  assert.equal(crossOrgUnpinnedHit, null);

  // End-to-end startPaseoSession with explicit serverId + cwd creates a new session in /srv/my-org/web
  // instead of hijacking other-org/web#123!
  const createdCalls = [];
  const scopeHostObj = {
    providers: {
      waitForReady: async () => ({
        entries: [{ provider: "codex", status: "ready", models: [{ id: "gpt-6.2-sol", default: true }] }]
      })
    },
    agents: {
      create: async (opts) => {
        createdCalls.push(opts);
        return {
          id: "my_web_new_1",
          current: () => ({
            id: "my_web_new_1",
            status: "running",
            cwd: opts.cwd,
            title: opts.title,
            provider: "codex",
            model: "gpt-6.2-sol",
            labels: opts.labels
          })
        };
      },
      ref: () => ({ refresh: async () => {}, current: () => null })
    }
  };
  const scopeFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => ({ self: { serverId: "requested" }, hosts: [] }),
      client: () => scopeHostObj
    },
    ...scopeHostObj
  });

  const started = await startPaseoSession(supScope, {
    serverId: "requested",
    cwd: "/srv/my-org/web",
    prompt: "Fix PR #123",
    factory: scopeFactory
  });
  assert.equal(started.status, "started");
  assert.equal(started.reused, undefined);
  assert.equal(createdCalls.length, 1);
  assert.equal(createdCalls[0].cwd, "/srv/my-org/web");
  assert.equal(supScope.sentMessages.length, 0);
});

test("Codex #449 Round 3 fixes: BM25 recall rejects conflicting repos, transcript hydration preserves activeTurn running state, and PR URLs/qualified refs guard contextual reuse", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-04T12:00:00Z");

  // 1. BM25 recall in dispatchManagerGoal MUST reject a session whose verified canonical repo
  //    conflicts with targetProject.repo even when its workspace label collides ("api").
  const acmeSeedKey = "paseo:srv_1.acme_seed";
  const foreignKey = "paseo:srv_1.other_website_chat";
  const supBm25 = makeMockSupervisor(dir, {
    threads: [
      {
        key: acmeSeedKey,
        kind: "paseo",
        id: "acme_seed",
        workspace: "api",
        project: "api",
        repo: "acme/api",
        title: "acme api setup",
        lastUserText: "Bootstrap acme api health route",
        lastAgentText: "Bootstrapped acme api health route",
        lastActivityAt: new Date(nowMs - 60 * 60_000).toISOString(),
        meta: { serverId: "srv_1", paseoCwd: "/srv/acme/api" }
      },
      {
        key: foreignKey,
        kind: "paseo",
        id: "other_website_chat",
        workspace: "api",
        project: "api",
        repo: "other/website",
        title: "billing webhook idempotency handler",
        lastUserText: "Implement billing webhook idempotency handler for stripe invoices",
        lastAgentText: "Implemented billing webhook idempotency handler in other/website",
        lastActivityAt: new Date(nowMs - 15 * 60_000).toISOString(),
        meta: { serverId: "srv_1", paseoCwd: "/srv/other/website" }
      }
    ]
  });
  const bm25Host = {
    projects: {
      list: async () => ({
        projects: [
          { projectId: "prj_api", projectDisplayName: "api", projectRootPath: "/srv/acme/api", projectKey: "remote:github.com/acme/api" },
          { projectId: "prj_web", projectDisplayName: "website", projectRootPath: "/srv/other/website", projectKey: "remote:github.com/other/website" }
        ]
      })
    },
    workspaces: {
      list: async () => ({
        entries: [
          { id: "ws_api", projectId: "prj_api", projectDisplayName: "api", projectRootPath: "/srv/acme/api", name: "api" },
          { id: "ws_web", projectId: "prj_web", projectDisplayName: "website", projectRootPath: "/srv/other/website", name: "api" }
        ]
      })
    },
    agents: {
      list: async () => ({
        entries: [
          {
            id: "acme_seed",
            workspaceId: "ws_api",
            title: "acme api setup",
            cwd: "/srv/acme/api",
            status: "idle",
            updatedAt: new Date(nowMs - 60 * 60_000).toISOString()
          },
          {
            id: "other_website_chat",
            workspaceId: "ws_web",
            title: "billing webhook idempotency handler",
            cwd: "/srv/other/website",
            status: "idle",
            updatedAt: new Date(nowMs - 15 * 60_000).toISOString()
          }
        ]
      }),
      ref: () => ({ timeline: async () => ({ entries: [] }) })
    }
  };
  const bm25Factory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_1" }, hosts: [] }), client: () => bm25Host },
    ...bm25Host
  });
  const preview = await dispatchManagerGoal(supBm25, {
    project: "api",
    goal: "Follow up on billing webhook idempotency handler for stripe invoices",
    mode: "preview",
    factory: bm25Factory
  });
  assert.notEqual(preview.matchedSession?.key, foreignKey);
  assert.equal(preview.status, "suggest_new");

  // 2. End-to-end hydration through real readChatTranscript when Paseo reports status="idle"
  //    alongside a non-null activeTurn MUST preserve normalized running state and block archiving!
  const activeTurnKey = "paseo:srv_1.active_turn_chat";
  const supHydrate = makeMockSupervisor(dir, {
    threads: [{
      key: activeTurnKey,
      kind: "paseo",
      id: "active_turn_chat",
      workspace: "openAGI",
      title: "Verified chat now running activeTurn",
      agentStatus: "idle",
      state: "done",
      lastActivityAt: new Date(nowMs - 10 * 60_000).toISOString(),
      meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
    }]
  });
  const baseChecklist = resolveCloseoutChecklist(supHydrate.store.preferences());
  supHydrate.store.recordCloseoutRequest(activeTurnKey, { checklist: baseChecklist, at: nowMs - 120_000 });
  supHydrate.store.recordCloseoutVerdict(activeTurnKey, {
    status: "ready_to_archive",
    repliedAt: nowMs - 90_000,
    replySnippet: "All complete. CLOSEOUT_STATUS: READY_TO_ARCHIVE",
    at: nowMs - 85_000
  });
  const activeTurnFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_1" }, hosts: [] }) },
    agents: {
      ref: () => ({
        refresh: async () => {},
        current: () => ({
          id: "active_turn_chat",
          title: "Verified chat now running activeTurn",
          cwd: "/home/dev/openAGI",
          status: "idle",
          activeTurn: { id: "turn_live_1", startedAt: new Date(nowMs - 5_000).toISOString() },
          updatedAt: new Date(nowMs - 5_000).toISOString()
        }),
        timeline: {
          refetch: async () => ({
            agent: {
              id: "active_turn_chat",
              title: "Verified chat now running activeTurn",
              cwd: "/home/dev/openAGI",
              status: "idle",
              activeTurn: { id: "turn_live_1", startedAt: new Date(nowMs - 5_000).toISOString() },
              updatedAt: new Date(nowMs - 5_000).toISOString()
            },
            entries: [
              { timestamp: new Date(nowMs - 90_000).toISOString(), item: { type: "assistant_message", text: "All complete. CLOSEOUT_STATUS: READY_TO_ARCHIVE" } }
            ]
          })
        }
      })
    }
  });
  supHydrate.readChatTranscript = (opts) => readChatTranscript(supHydrate, { ...opts, factory: activeTurnFactory });

  const transcript = await supHydrate.readChatTranscript({ key: activeTurnKey, limit: 8 });
  assert.equal(transcript.status, "running");
  assert.equal(transcript.agentStatus, "running");

  const blockedActiveTurn = await supHydrate.archiveSessions({ keys: [activeTurnKey], confirmed: true });
  assert.equal(blockedActiveTurn.ok, false);
  assert.equal(blockedActiveTurn.results[0].status, "blocked_running");
  assert.equal(supHydrate.archivedKeys.has(activeTurnKey), false);

  // Even if a custom/remote transcript stub returns raw status="idle" while refreshedKnown
  // carries normalized agentStatus="running", archiveSessions STILL preserves running and blocks!
  supHydrate.readChatTranscript = async () => {
    supHydrate.lastThreads.set(activeTurnKey, {
      ...supHydrate.lastThreads.get(activeTurnKey),
      agentStatus: "running",
      meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI", settings: { busy: true } }
    });
    return { key: activeTurnKey, status: "idle", messages: [] };
  };
  const blockedRawDowngrade = await supHydrate.archiveSessions({ keys: [activeTurnKey], confirmed: true });
  assert.equal(blockedRawDowngrade.ok, false);
  assert.equal(blockedRawDowngrade.results[0].status, "blocked_running");

  // 3. GitHub PR URLs and canonical owner/repo#123 refs MUST enforce the distinct-PR guard
  //    before contextual topic reuse runs!
  const pr456Key = "paseo:srv_1.checkout_456";
  const supPrUrl = makeMockSupervisor(dir, {
    threads: [{
      key: pr456Key,
      kind: "paseo",
      id: "checkout_456",
      workspace: "api",
      project: "api",
      repo: "acme/api",
      title: "Fix flaky checkout validation retries",
      prRefs: ["acme/api#456"],
      agentStatus: "idle",
      lastActivityAt: new Date(nowMs - 10 * 60_000).toISOString(),
      meta: { serverId: "srv_1", paseoCwd: "/srv/acme/api" }
    }]
  });

  // Different PR supplied as a GitHub URL -> MUST NOT reuse PR #456's session!
  assert.equal(
    findReusablePaseoSession(supPrUrl, {
      serverId: "srv_1",
      cwd: "/srv/acme/api",
      prompt: "Fix flaky checkout validation retries on https://github.com/acme/api/pull/123"
    }),
    null
  );
  // Different PR supplied as canonical owner/repo#123 -> MUST NOT reuse PR #456's session!
  assert.equal(
    findReusablePaseoSession(supPrUrl, {
      serverId: "srv_1",
      cwd: "/srv/acme/api",
      prompt: "Fix flaky checkout validation retries on acme/api#123"
    }),
    null
  );
  // Same PR number in a DIFFERENT repo -> MUST NOT reuse acme/api#456!
  assert.equal(
    findReusablePaseoSession(supPrUrl, {
      serverId: "srv_1",
      cwd: "/srv/acme/api",
      prompt: "Fix flaky checkout validation retries on https://github.com/other/api/pull/456"
    }),
    null
  );
  // Matching PR supplied as a GitHub URL -> DOES reuse PR #456's session!
  const matchingUrlHit = findReusablePaseoSession(supPrUrl, {
    serverId: "srv_1",
    cwd: "/srv/acme/api",
    prompt: "Check CI on https://github.com/acme/api/pull/456"
  });
  assert.equal(matchingUrlHit?.thread?.key, pr456Key);
});

test("Codex #449 Round 4 fixes: prefer complete reply on equal timestamps and block safe archiving with queued owner instructions", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-04T12:00:00Z");

  // 1. Long reply (>900 chars) where lastAgentText only keeps the tail ("CLOSEOUT_STATUS: READY_TO_ARCHIVE")
  //    while meta.conversation / hydrated messages hold the complete reply beginning with a caveat
  //    at the exact same timestamp MUST prefer the complete copy and classify as has_remaining_work!
  const longKey = "paseo:srv_1.long_reply";
  const replyAtIso = new Date(nowMs - 60_000).toISOString();
  const filler = "Verified unit tests and merged PR cleanly. ".repeat(35);
  const fullReply = `Still pending release artifact upload.\n${filler}\nCLOSEOUT_STATUS: READY_TO_ARCHIVE`;
  const truncatedTail = fullReply.slice(-900);
  assert.doesNotMatch(truncatedTail, /Still pending release artifact upload/i);

  const supLong = makeMockSupervisor(dir, {
    threads: [{
      key: longKey,
      kind: "paseo",
      id: "long_reply",
      workspace: "openAGI",
      title: "Long reply close-out",
      agentStatus: "idle",
      state: "done",
      lastAgentAt: replyAtIso,
      lastAgentText: truncatedTail,
      lastActivityAt: replyAtIso,
      meta: {
        serverId: "srv_1",
        paseoCwd: "/home/dev/openAGI",
        conversation: [
          { role: "assistant", at: replyAtIso, text: fullReply }
        ]
      }
    }]
  });
  const baseChecklist = resolveCloseoutChecklist(supLong.store.preferences());
  supLong.store.recordCloseoutRequest(longKey, { checklist: baseChecklist, at: nowMs - 120_000 });

  const evalLong = evaluateCloseoutForThread(supLong.knownThreads.get(longKey), supLong.store, {
    requiredChecklist: baseChecklist,
    nowMs
  });
  assert.equal(evalLong.status, "has_remaining_work");

  // Also verify same-timestamp hydration downgrade: if a prior READY verdict was cached from a
  // truncated snapshot before hydration, hydrating the fuller text at the same timestamp downgrades it!
  const hydrateKey = "paseo:srv_1.long_hydrate";
  const supHydrateLong = makeMockSupervisor(dir, {
    threads: [{
      key: hydrateKey,
      kind: "paseo",
      id: "long_hydrate",
      workspace: "openAGI",
      title: "Hydrated long reply",
      agentStatus: "idle",
      state: "done",
      lastAgentAt: replyAtIso,
      lastAgentText: truncatedTail,
      lastActivityAt: replyAtIso,
      meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
    }]
  });
  supHydrateLong.store.recordCloseoutRequest(hydrateKey, { checklist: baseChecklist, at: nowMs - 120_000 });
  supHydrateLong.store.recordCloseoutVerdict(hydrateKey, {
    status: "ready_to_archive",
    repliedAt: replyAtIso,
    replySnippet: truncatedTail,
    at: nowMs - 50_000
  });
  supHydrateLong.readChatTranscript = async () => ({
    key: hydrateKey,
    status: "idle",
    messages: [{ role: "assistant", at: replyAtIso, text: fullReply }]
  });
  const blockedLong = await supHydrateLong.archiveSessions({ keys: [hydrateKey], confirmed: true });
  assert.equal(blockedLong.ok, false);
  assert.equal(blockedLong.results[0].status, "blocked_remaining_work");
  assert.equal(supHydrateLong.archivedKeys.has(hydrateKey), false);

  // 2. Queued owner follow-up instructions pending drain MUST exclude the session from cleanup
  //    candidates and block non-forced archiveSessions with blocked_queued_owner_messages!
  const queuedKey = "paseo:srv_1.queued_owner_work";
  const supQueued = makeMockSupervisor(dir, {
    threads: [{
      key: queuedKey,
      kind: "paseo",
      id: "queued_owner_work",
      workspace: "openAGI",
      title: "Chat with queued follow-up",
      agentStatus: "idle",
      state: "done",
      lastAgentAt: replyAtIso,
      lastAgentText: "Everything done.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE",
      lastActivityAt: replyAtIso,
      meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
    }]
  });
  supQueued.store.markSessionCreated(queuedKey, { source: "supervisor-start", workspace: "openAGI" });
  supQueued.store.recordCloseoutRequest(queuedKey, { checklist: baseChecklist, at: nowMs - 120_000 });
  supQueued.store.recordCloseoutVerdict(queuedKey, {
    status: "ready_to_archive",
    repliedAt: replyAtIso,
    replySnippet: "Everything done. CLOSEOUT_STATUS: READY_TO_ARCHIVE",
    at: nowMs - 50_000
  });
  supQueued.store.enqueueOwnerMessage({
    threadKey: queuedKey,
    message: "Before finishing, also backport the fix to the v1.2 branch."
  });

  const candsWithQueue = await supQueued.listCleanupCandidates();
  assert.equal(candsWithQueue.candidates.length, 0);

  const blockedQueued = await supQueued.archiveSessions({ keys: [queuedKey], confirmed: true });
  assert.equal(blockedQueued.ok, false);
  assert.equal(blockedQueued.results[0].status, "blocked_queued_owner_messages");
  assert.equal(blockedQueued.results[0].queuedCount, 1);
  assert.equal(supQueued.archivedKeys.has(queuedKey), false);

  // Explicit force=true still overrides when confirmed by the owner.
  const forcedQueued = await supQueued.archiveSessions({ keys: [queuedKey], force: true, confirmed: true });
  assert.equal(forcedQueued.ok, true);
  assert.equal(supQueued.archivedKeys.has(queuedKey), true);
});

test("Codex #449 Round 5 fixes: reject negated readiness statements, pin close-out sends to exactThread, and recognize tail-truncated >3000-char close-out prompts", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-04T12:00:00Z");

  // 1. Negated readiness statements without a status marker MUST fail closed (has_remaining_work).
  assert.equal(
    classifyCloseoutReply("The deployment has not been verified, so this chat is not safe to archive.").status,
    "has_remaining_work"
  );
  assert.equal(
    classifyCloseoutReply("I do not think this session is safe to archive yet.").status,
    "has_remaining_work"
  );
  assert.equal(
    classifyCloseoutReply("Not all checks are complete.").status,
    "has_remaining_work"
  );
  assert.equal(
    classifyCloseoutReply("This chat isn't ready to be archived.").status,
    "has_remaining_work"
  );
  assert.equal(
    classifyCloseoutReply("There are no unpushed commits and this chat is safe to archive.").status,
    "ready_to_archive"
  );

  // 2. requestSessionCloseout passes exactThread: true and reports blocked_replaced (never recording
  //    close-out under the old key when delivery is blocked due to provider-failover replacement).
  const oldKey = "paseo:srv_1.old_failed";
  const replacementKey = "paseo:srv_1.new_replacement";
  const supPin = makeMockSupervisor(dir, {
    threads: [{
      key: oldKey,
      kind: "paseo",
      id: "old_failed",
      workspace: "openAGI",
      title: "Failed-over session",
      agentStatus: "error",
      state: "error",
      meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
    }]
  });
  let observedOpts = null;
  supPin.sendOwnerMessage = async (_key, _msg, opts = {}) => {
    observedOpts = opts;
    if (opts.exactThread) {
      return {
        delivery: {
          status: "blocked",
          route: null,
          replacedBy: replacementKey,
          detail: `replaced by ${replacementKey}`
        }
      };
    }
    return { delivery: { status: "queued", route: "paseo-queue", redirectedFrom: oldKey } };
  };
  const pinRes = await supPin.requestSessionCloseout({ keys: [oldKey] });
  assert.equal(observedOpts?.exactThread, true);
  assert.equal(pinRes.ok, false);
  assert.equal(pinRes.requestedCount, 0);
  assert.equal(pinRes.results[0].status, "blocked_replaced");
  assert.equal(pinRes.results[0].replacedBy, replacementKey);
  assert.equal(supPin.store.closeoutStatus(oldKey), null);

  // 3. Long customized close-out prompt (>3,000 chars) truncated via .slice(-3000) in readChatTranscript
  //    and delivered >10s after requestedAt is STILL recognized as the close-out prompt (NOT new work)!
  const longCheckKey = "paseo:srv_1.long_checklist";
  const longChecks = Array.from({ length: 16 }, (_, i) => `Custom verification step #${i + 1}: ${"confirm live state and deployment artifacts ".repeat(4)}`);
  const fullLongPrompt = buildCloseoutPrompt({ checklist: longChecks, sessionTitle: "Long checklist chat" });
  assert.ok(fullLongPrompt.length > 3100);
  const truncatedPrompt = fullLongPrompt.slice(-3000);
  assert.doesNotMatch(truncatedPrompt, /Close-out check before archiving this chat/i);

  const reqAtMs = nowMs - 120_000;
  const replyAtIsoLong = new Date(reqAtMs + 50_000).toISOString();
  const supLongPrompt = makeMockSupervisor(dir, {
    threads: [{
      key: longCheckKey,
      kind: "paseo",
      id: "long_checklist",
      workspace: "openAGI",
      title: "Long checklist chat",
      agentStatus: "idle",
      state: "done",
      lastActivityAt: replyAtIsoLong,
      meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
    }]
  });
  supLongPrompt.store.recordCloseoutRequest(longCheckKey, { checklist: longChecks, at: reqAtMs });
  const evalLongPrompt = evaluateCloseoutForThread(
    supLongPrompt.knownThreads.get(longCheckKey),
    supLongPrompt.store,
    {
      requiredChecklist: longChecks,
      extraMessages: [
        // Delivered 35s after reqAtMs (>10s skew window) and tail-truncated to 3,000 chars!
        { role: "supervisor", at: new Date(reqAtMs + 35_000).toISOString(), text: truncatedPrompt },
        { role: "assistant", at: replyAtIsoLong, text: "All 16 items verified.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE" }
      ],
      nowMs
    }
  );
  assert.equal(evalLongPrompt.status, "ready_to_archive");
  assert.equal(evalLongPrompt.repliedAt, replyAtIsoLong);
  assert.equal(evalLongPrompt.staleReason, null);
});

test("Codex #449 Round 6 fix: require successful live refresh before safe archiving", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-04T12:00:00Z");
  const replyAtIso = new Date(nowMs - 60_000).toISOString();
  const chatKey = "paseo:srv_1.offline_refresh";

  const sup = makeMockSupervisor(dir, {
    threads: [{
      key: chatKey,
      kind: "paseo",
      id: "offline_refresh",
      workspace: "openAGI",
      title: "Previously verified chat whose timeline read fails",
      agentStatus: "idle",
      state: "done",
      lastAgentAt: replyAtIso,
      lastAgentText: "All done.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE",
      lastActivityAt: replyAtIso,
      meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
    }]
  });
  const baseChecklist = resolveCloseoutChecklist(sup.store.preferences());
  sup.store.recordCloseoutRequest(chatKey, { checklist: baseChecklist, at: nowMs - 120_000 });
  sup.store.recordCloseoutVerdict(chatKey, {
    status: "ready_to_archive",
    repliedAt: replyAtIso,
    replySnippet: "All done. CLOSEOUT_STATUS: READY_TO_ARCHIVE",
    at: nowMs - 55_000
  });

  // Real readChatTranscript when live timeline retrieval fails:
  // - non-strict read returns cached fallback marked live: false / fresh: false
  // - strict archiveSessions (requireLive: true) MUST block safe archiving!
  const failingFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_1" }, hosts: [] }) },
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => { throw new Error("host temporarily unreachable"); }
        }
      })
    }
  });
  sup.readChatTranscript = (opts) => readChatTranscript(sup, { ...opts, factory: failingFactory });

  const cachedFallback = await sup.readChatTranscript({ key: chatKey, limit: 8 });
  assert.equal(cachedFallback.live, false);
  assert.equal(cachedFallback.fresh, false);

  const blockedFail = await sup.archiveSessions({ keys: [chatKey], confirmed: true });
  assert.equal(blockedFail.ok, false);
  assert.equal(blockedFail.results[0].status, "blocked_refresh_failed");
  assert.equal(sup.archivedKeys.has(chatKey), false);

  // Even if a wrapper ignores requireLive and returns cached data with live: false,
  // archiveSessions STILL fails closed!
  sup.readChatTranscript = async () => ({ key: chatKey, status: "idle", live: false, fresh: false, messages: [] });
  const blockedStale = await sup.archiveSessions({ keys: [chatKey], confirmed: true });
  assert.equal(blockedStale.ok, false);
  assert.equal(blockedStale.results[0].status, "blocked_refresh_failed");
  assert.equal(sup.archivedKeys.has(chatKey), false);

  // Explicit force=true still overrides when confirmed by the owner.
  const forced = await sup.archiveSessions({ keys: [chatKey], force: true, confirmed: true });
  assert.equal(forced.ok, true);
  assert.equal(sup.archivedKeys.has(chatKey), true);
});

test("Codex #449 Round 7 fix: live running/waiting state takes precedence over cached paseoClosed sleeping marker", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-04T12:00:00Z");
  const wokeKey = "paseo:srv_1.woken_from_sleep";

  const sup = makeMockSupervisor(dir, {
    threads: [{
      key: wokeKey,
      kind: "paseo",
      id: "woken_from_sleep",
      workspace: "openAGI",
      title: "Previously sleeping session that woke up",
      agentStatus: "idle",
      state: "idle",
      lastActivityAt: new Date(nowMs - 30 * 60_000).toISOString(),
      meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI", paseoClosed: true }
    }]
  });
  // Use real FleetSupervisor.prototype.recordDiscoveredThread cache merge semantics!
  sup.recordDiscoveredThread = FleetSupervisor.prototype.recordDiscoveredThread.bind(sup);

  const wakingFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_1" }, hosts: [] }) },
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => ({
            agent: {
              id: "woken_from_sleep",
              title: "Previously sleeping session that woke up",
              cwd: "/home/dev/openAGI",
              status: "running",
              activeTurn: { id: "turn_woke_1", startedAt: new Date(nowMs - 3_000).toISOString() },
              updatedAt: new Date(nowMs - 3_000).toISOString()
            },
            entries: [
              { timestamp: new Date(nowMs - 4_000).toISOString(), item: { type: "user_message", text: "Resume work" } }
            ]
          })
        }
      })
    }
  });
  sup.readChatTranscript = (opts) => readChatTranscript(sup, { ...opts, factory: wakingFactory });

  // Even when requireCloseout=false is explicitly waived, non-forced archive MUST STILL block
  // on the running guard rather than seeing the stale paseoClosed sleeping flag!
  const blockedWoken = await sup.archiveSessions({
    keys: [wokeKey],
    requireCloseout: false,
    force: false,
    confirmed: true
  });
  assert.equal(blockedWoken.ok, false);
  assert.equal(blockedWoken.results[0].status, "blocked_running");
  assert.equal(sup.archivedKeys.has(wokeKey), false);
  assert.equal(sup.knownThreads.get(wokeKey)?.meta?.paseoClosed, undefined);
});

test("Codex #449 Round 8 fix: live hydration clears resolved pendingPermission and pendingCard prompts so verified idle sessions can archive", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-04T12:00:00Z");
  const replyAtIso = new Date(nowMs - 30_000).toISOString();
  const resolvedKey = "paseo:srv_1.resolved_prompt_chat";

  const sup = makeMockSupervisor(dir, {
    threads: [{
      key: resolvedKey,
      kind: "paseo",
      id: "resolved_prompt_chat",
      workspace: "openAGI",
      title: "Session whose permission prompt was resolved",
      agentStatus: "waiting",
      state: "waiting",
      lastActivityAt: new Date(nowMs - 10 * 60_000).toISOString(),
      meta: {
        serverId: "srv_1",
        paseoCwd: "/home/dev/openAGI",
        blockedOnOwner: true,
        pendingPermission: { id: "perm_1", kind: "tool", title: "Run npm test" },
        pendingCard: { id: "card_1", kind: "question", title: "Confirm deploy" }
      }
    }]
  });
  sup.recordDiscoveredThread = FleetSupervisor.prototype.recordDiscoveredThread.bind(sup);
  const baseChecklist = resolveCloseoutChecklist(sup.store.preferences());
  sup.store.recordCloseoutRequest(resolvedKey, { checklist: baseChecklist, at: nowMs - 120_000 });

  const resolvedFactory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_1" }, hosts: [] }) },
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => ({
            agent: {
              id: "resolved_prompt_chat",
              title: "Session whose permission prompt was resolved",
              cwd: "/home/dev/openAGI",
              status: "idle",
              pendingPermissions: [],
              updatedAt: replyAtIso
            },
            entries: [
              { timestamp: replyAtIso, item: { type: "assistant_message", text: "All checks verified.\nCLOSEOUT_STATUS: READY_TO_ARCHIVE" } }
            ]
          })
        }
      })
    }
  });
  sup.readChatTranscript = (opts) => readChatTranscript(sup, { ...opts, factory: resolvedFactory });

  const archRes = await sup.archiveSessions({ keys: [resolvedKey], force: false, confirmed: true });
  assert.equal(archRes.ok, true);
  assert.equal(archRes.results[0].status, "archived_session");
  assert.equal(sup.archivedKeys.has(resolvedKey), true);
  assert.equal(sup.knownThreads.get(resolvedKey)?.meta?.pendingPermission, undefined);
  assert.equal(sup.knownThreads.get(resolvedKey)?.meta?.pendingCard, undefined);
  assert.equal(sup.knownThreads.get(resolvedKey)?.meta?.blockedOnOwner, false);
});

test("dispatchManagerGoal rejects a cross-project titled thread (AI SEO) when dispatching an openAGI bug", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.now();
  const aiSeoKey = "paseo:srv_1.aiseo_chat";
  const sup = makeMockSupervisor(dir, {
    threads: [
      {
        key: aiSeoKey,
        kind: "paseo",
        id: "aiseo_chat",
        workspace: "openAGI",
        repo: "Spshulem/openAGI",
        title: "Execute the approved AI SEO measurement follow-up and report back",
        agentStatus: "idle",
        state: "idle-no-pr",
        lastActivityAt: new Date(nowMs - 10 * 60_000).toISOString(),
        lastAgentText: "Supervisor blank screen chat view report follow-up",
        meta: { serverId: "srv_1", paseoCwd: "/home/dev/openAGI" }
      },
      {
        key: "paseo:srv_1.aiseo_proj_seed",
        kind: "paseo",
        id: "aiseo_proj_seed",
        workspace: "AI-SEO",
        repo: "buildbetter-app/ai-seo",
        title: "AI-SEO weekly tracker",
        agentStatus: "idle",
        state: "idle-no-pr",
        lastActivityAt: new Date(nowMs - 20 * 60_000).toISOString(),
        meta: { serverId: "srv_1", paseoCwd: "/home/dev/ai-seo" }
      }
    ]
  });
  const fakeHost = {
    agents: {
      list: async () => ({ entries: [] }),
      ref: () => ({ timeline: async () => ({ entries: [] }) })
    }
  };
  const factory = () => ({
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_1" }, hosts: [] }), client: () => fakeHost },
    ...fakeHost
  });

  const preview = await dispatchManagerGoal(sup, {
    project: "openAGI",
    goal: "Bug in the OpenAGI Mac app Supervisor chat view showing a blank black screen on open",
    mode: "preview",
    factory
  });
  assert.notEqual(preview.matchedSession?.key, aiSeoKey);
  assert.equal(preview.status, "suggest_new");
});
