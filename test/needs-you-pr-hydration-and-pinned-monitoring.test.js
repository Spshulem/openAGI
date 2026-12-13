import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isSuppressedByQuietCadence, isSuppressedFromProactiveChat } from "../src/fleet/preferences.js";
import { isQuestionLiveForDeck } from "../src/fleet/cards.js";
import { extractCodingPrRefs, listCodingFleetThreads } from "../src/fleet/sources/coding.js";
import { buildFleetHierarchy } from "../src/fleet/themes.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { CodexDirectDriver } from "../src/coding/direct-runner/codex-direct.js";

test("isSuppressedByQuietCadence never hides real agent-ask or unblock-snag questions while suppressing routine idle-report check-ins", () => {
  const quiet = { cadence: "quiet_until_ready" };
  assert.equal(isSuppressedByQuietCadence({ kind: "agent-ask", playbook: "idle-report" }, quiet), false);
  assert.equal(isSuppressedByQuietCadence({ kind: "stuck", playbook: "unblock-snag" }, quiet), false);
  assert.equal(isSuppressedByQuietCadence({ kind: "session-error", playbook: "idle-report" }, quiet), false);
  assert.equal(isSuppressedByQuietCadence({ kind: "stuck", playbook: "idle-report" }, quiet), true);
  assert.equal(isSuppressedByQuietCadence({ kind: "suggestion", playbook: "idle-report" }, quiet), true);
  assert.equal(isSuppressedByQuietCadence({ kind: "idle-report", playbook: "idle-report" }, quiet), true);
});

test("isSuppressedFromProactiveChat lets pinned/high-priority project escalations through under quiet_until_ready", () => {
  const quiet = { cadence: "quiet_until_ready" };
  assert.equal(isSuppressedFromProactiveChat({ kind: "agent-ask" }, quiet), true);
  assert.equal(isSuppressedFromProactiveChat({ kind: "agent-ask", pinnedProject: true }, quiet), false);
  assert.equal(isSuppressedFromProactiveChat({ kind: "stuck", priority: "asap" }, quiet), false);
  assert.equal(isSuppressedFromProactiveChat({ kind: "session-error", meta: { pinnedProject: true } }, quiet), false);
  assert.equal(isSuppressedFromProactiveChat({ kind: "agent-ask", pinnedProject: true }, { cadence: "off" }), true);
});

test("isQuestionLiveForDeck retires closed PR asks and pre-merge asks on merged PRs while keeping post-merge QA asks", () => {
  assert.equal(
    isQuestionLiveForDeck(
      { status: "open", kind: "agent-ask", prRef: "org/repo#10", title: "org/repo #10: confirm merge?" },
      { pr: { state: "MERGED", mergedAt: "2026-12-09T08:00:00Z" } },
      {}
    ),
    false
  );
  assert.equal(
    isQuestionLiveForDeck(
      { status: "open", kind: "agent-ask", prRef: "org/repo#11", title: "org/repo #11: check edge case", createdAt: "2026-12-09T07:00:00Z" },
      { pr: { state: "MERGED", mergedAt: "2026-12-09T08:00:00Z" } },
      {}
    ),
    false
  );
  assert.equal(
    isQuestionLiveForDeck(
      { status: "open", kind: "agent-ask", prRef: "org/repo#12", title: "org/repo #12: anything" },
      { pr: { state: "CLOSED" } },
      {}
    ),
    false
  );
  // Post-merge deploy/QA ask raised AFTER merge stays live.
  assert.equal(
    isQuestionLiveForDeck(
      { status: "open", kind: "agent-ask", prRef: "org/repo#13", title: "org/repo #13: deploy to prod?", createdAt: "2026-12-09T09:00:00Z" },
      { pr: { state: "MERGED", mergedAt: "2026-12-09T08:00:00Z" } },
      {}
    ),
    true
  );
});

test("listCodingFleetThreads extracts PR refs from messages/title and strips bogus host repo slugs", () => {
  const refs = extractCodingPrRefs(
    [
      "Opened https://github.com/buildbetter-app/buildbetter/pull/11557 and fixed PR #11564",
      "Also check spshulem/ai-seo#20"
    ],
    "buildbetter-app/buildbetter"
  );
  assert.deepEqual(refs, [
    "buildbetter-app/buildbetter#11557",
    "buildbetter-app/buildbetter#11564",
    "spshulem/ai-seo#20"
  ]);

  const fakeStore = {
    listAllChats: () => [
      {
        chatId: "chat-1",
        title: "Fix StayVista transcript gap",
        executionState: "direct_owned",
        projectId: "p1",
        workspaceId: "w1",
        branch: "fix/stayvista-transcript",
        updatedAt: "2026-12-09T10:00:00Z",
        executionBinding: { provider: "codex", cwd: "/repo/bb" }
      },
      {
        chatId: "chat-2",
        title: "Host-slug chat",
        executionState: "direct_owned",
        projectId: "p2",
        updatedAt: "2026-12-09T10:00:00Z",
        executionBinding: { provider: "codex", cwd: "/tmp/foo" }
      }
    ],
    listProjects: () => [
      { projectId: "p1", name: "BuildBetter", repoSlug: "buildbetter-app/buildbetter" },
      { projectId: "p2", name: "Antigravity", repoSlug: "host:srv_4x2cr:/home/dev/foo" }
    ],
    listWorkspaces: () => [
      { workspaceId: "w1", displayName: "BuildBetter", cwd: "/repo/bb", branch: "fix/stayvista-transcript" }
    ],
    readEvents: (chatId) => ({
      events: chatId === "chat-1"
        ? [{ type: "message", role: "assistant", text: "I opened PR #11564 (https://github.com/buildbetter-app/buildbetter/pull/11564).", ts: "2026-12-09T10:00:00Z" }]
        : []
    })
  };
  const threads = listCodingFleetThreads(fakeStore);
  assert.equal(threads.length, 2);
  assert.deepEqual(threads[0].prRefs, ["buildbetter-app/buildbetter#11564"]);
  assert.deepEqual(threads[0].createdPrRefs, ["buildbetter-app/buildbetter#11564"]);
  assert.equal(threads[1].repo, null, "non-owner/repo host slug must not be treated as GitHub repo");
});

test("refreshRepoOpenPrs cross-links branch PRs and buildFleetHierarchy computes live status across >8 pinned projects", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-pinned-pr-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const openPrs = [
    {
      ref: "buildbetter-app/buildbetter#11564",
      repo: "buildbetter-app/buildbetter",
      number: 11564,
      title: "fix(signals): StayVista transcript correction",
      url: "https://github.com/buildbetter-app/buildbetter/pull/11564",
      headRef: "fix/stayvista-transcript",
      headOid: "abc123",
      state: "OPEN",
      isDraft: false,
      mergeState: "CLEAN",
      updatedAt: "2026-12-09T10:00:00Z"
    }
  ];

  const sup = new FleetSupervisor({
    dataDir: dir,
    deps: {
      listOpenPrsForRepo: async (repo) => (repo === "buildbetter-app/buildbetter" ? openPrs : [])
    }
  });

  // Pin 12 projects to prove there is no 8-project cap.
  const names = [
    "BuildBetter", "BoB", "Sales", "AI-SEO", "Brex", "Loopit",
    "StayVista", "BB Recorder", "Paid Ads", "Amplemarket", "Strictly", "Personal Apps"
  ];
  for (const name of names) {
    sup.store.upsertProject({
      name,
      pinned: true,
      priority: name === "Brex" || name === "Loopit" ? "asap" : "high",
      ...(name === "BuildBetter" ? { repo: "buildbetter-app/buildbetter" } : {}),
      ...(name === "StayVista" ? { matchers: ["StayVista", "stayvista"] } : {})
    });
  }

  const inScope = [
    {
      key: "coding:chat-sv",
      kind: "coding",
      title: "StayVista transcript fix",
      repo: "buildbetter-app/buildbetter",
      branch: "fix/stayvista-transcript",
      prRefs: [],
      agentStatus: "idle",
      lastActivityAt: "2026-12-09T03:00:00Z"
    }
  ];
  await sup.refreshRepoOpenPrs(inScope, { bins: { gh: "gh" } }, async () => ({ code: 0, stdout: "[]" }));
  assert.deepEqual(inScope[0].prRefs, ["buildbetter-app/buildbetter#11564"]);

  sup.lastPrReads.set("buildbetter-app/buildbetter#11564", {
    ref: "buildbetter-app/buildbetter#11564",
    state: "OPEN",
    ci: { state: "FAILURE" },
    url: "https://github.com/buildbetter-app/buildbetter/pull/11564",
    title: "fix(signals): StayVista transcript correction"
  });

  const hierarchy = await buildFleetHierarchy(sup, { includeArchived: false });
  const pinnedInHierarchy = hierarchy.projects.filter((p) => p.pinned === true);
  assert.equal(pinnedInHierarchy.length, 12, "all 12 pinned projects must appear with zero 8-project cap");

  const stayVista = hierarchy.projects.find((p) => p.name === "StayVista");
  assert.ok(stayVista, "StayVista project present");
  assert.equal(stayVista.prSummary.open, 1, "StayVista matched open PR from repoOpenPrs via matcher");
  assert.equal(stayVista.prSummary.ciFailing, 1);
  assert.equal(stayVista.status, "ci-failing");
  assert.match(stayVista.statusLabel, /CI Failing/i);
});

test("CodexDirectDriver auto-recovers from invalid paginated history lineage via thread/start with handoff", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-codex-lineage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeBin = path.join(dir, "fake-codex");
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
if (process.argv[2] === "sandbox") {
  process.exit(process.argv.slice(3).join(" ") === "-- /usr/bin/true" ? 0 : 1);
}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "thread/resume") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "invalid paginated history lineage for thread" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { threadId: "thr_recovered_99" } }) + "\\n");
  } else if (msg.method === "turn/start") {
    const promptText = msg.params?.input?.[0]?.text ?? "";
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_1" } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: promptText.includes("Auto-Recovery") ? "RECOVERED_OK" : "NO_HANDOFF" } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn_1", status: "completed" } } }) + "\\n");
  }
});
`,
    { mode: 0o755 }
  );

  const driver = new CodexDirectDriver({ binary: fakeBin });
  const seenSessionIds = [];
  const res = await driver.runTurn({
    chatId: "chat-lineage-1",
    cwd: dir,
    text: "Continue fixing Loopit",
    threadId: "thr_broken_old",
    onSession: (tid) => seenSessionIds.push(tid)
  });

  assert.equal(res.nativeSessionId, "thr_recovered_99");
  assert.equal(res.text, "RECOVERED_OK");
  assert.ok(seenSessionIds.includes("thr_recovered_99"), "new threadId must be reported for persistence");
});
