import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodingStore } from "../src/coding/store.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import {
  computeSearchRankingAdjustment,
  rankCombinedSearchResults,
  searchFleet
} from "../src/fleet/search.js";
import {
  cleanTranscriptMessageText,
  isSystemPreambleUserMessage,
  listCodingFleetThreads,
  sanitizeConversationMessages
} from "../src/fleet/sources/coding.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

const NOW_ISO = "2026-12-10T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ago = (ms) => new Date(NOW_MS - ms).toISOString();

test("computeSearchRankingAdjustment enforces active-first, recency, archived, and stale-sleeping weights", () => {
  assert.equal(
    computeSearchRankingAdjustment({ state: "running", live: true, lastActivityAt: ago(2 * HOUR_MS) }, NOW_MS),
    9.0
  );
  assert.equal(
    computeSearchRankingAdjustment({ state: "needs-human", live: false, lastActivityAt: ago(2 * DAY_MS) }, NOW_MS),
    7.0
  );
  assert.equal(
    computeSearchRankingAdjustment({ state: "waiting-ci", live: false, lastActivityAt: ago(5 * DAY_MS) }, NOW_MS),
    5.8
  );
  // Idle coding chat with live:true (not archived) must NOT receive the +5.0 active boost.
  assert.equal(
    computeSearchRankingAdjustment({ state: "idle", agentStatus: "idle", live: true, lastActivityAt: ago(16 * DAY_MS) }, NOW_MS),
    -1.5
  );
  // 26-day-old archived chat receives both archived (-5.0) and stale (>14d: -1.5).
  assert.equal(
    computeSearchRankingAdjustment({ state: "archived", archived: true, live: false, lastActivityAt: ago(26 * DAY_MS) }, NOW_MS),
    -6.5
  );
  // Running or needs-human thread >14d old is NOT penalized by the -1.5 stale penalty.
  assert.equal(
    computeSearchRankingAdjustment({ state: "needs-human", live: false, lastActivityAt: ago(20 * DAY_MS) }, NOW_MS),
    5.0
  );
});

test("rankCombinedSearchResults ranks today active chat above 16d sleeping and 26d archived threads", () => {
  const rows = [
    {
      key: "paseo:local.archived-26d",
      title: "openagi supervisor probe",
      project: "openAGI",
      workspace: "openAGI",
      state: "archived",
      archived: true,
      live: false,
      lastActivityAt: ago(26 * DAY_MS),
      snippet: "openagi supervisor probe complete",
      score: 16
    },
    {
      key: "paseo:local.sleeping-16d",
      title: "openagi supervisor probe",
      project: "openAGI",
      workspace: "openAGI",
      state: "sleeping",
      live: false,
      lastActivityAt: ago(16 * DAY_MS),
      snippet: "openagi supervisor probe idle",
      score: 14
    },
    {
      key: "paseo:local.active-today",
      title: "openagi supervisor probe",
      project: "openAGI",
      workspace: "openAGI",
      state: "running",
      live: true,
      lastActivityAt: ago(30 * 60 * 1000),
      snippet: "openagi supervisor probe running",
      score: 10
    }
  ];

  const ranked = rankCombinedSearchResults(rows, "openagi supervisor probe", { now: NOW_MS });
  assert.equal(ranked[0].key, "paseo:local.active-today");
  // Sleeping (16d) beats archived (26d) and both trail today's active chat;
  // sleeping + archived share the same normalized title & project so only the single best collapsible row survives.
  assert.equal(ranked.length, 2);
  assert.equal(ranked[1].key, "paseo:local.sleeping-16d");
});

test("rankCombinedSearchResults and searchFleet preserve recency order and collapse duplicate sleeping/idle/done/archived titles while keeping distinct live threads", () => {
  const rows = [
    // 6 duplicate sleeping/idle/done/archived rows with identical normalized (title, project)
    {
      key: "paseo:local.dup-1",
      title: "Supervisor: Paseo session settings",
      project: "openAGI",
      state: "sleeping",
      live: false,
      lastActivityAt: ago(16 * DAY_MS),
      snippet: "settings audit"
    },
    {
      key: "paseo:local.dup-2",
      title: "  supervisor:  paseo session settings ",
      project: "OpenAGI",
      state: "idle",
      live: false,
      lastActivityAt: ago(2 * HOUR_MS),
      snippet: "settings audit newest"
    },
    {
      key: "paseo:local.dup-3",
      title: "Supervisor: Paseo session settings",
      project: "openAGI",
      state: "done",
      live: false,
      lastActivityAt: ago(4 * DAY_MS),
      snippet: "settings audit"
    },
    {
      key: "paseo:local.dup-4",
      title: "Supervisor: Paseo session settings",
      project: "openAGI",
      state: "archived",
      archived: true,
      live: false,
      lastActivityAt: ago(26 * DAY_MS),
      snippet: "settings audit"
    },
    {
      key: "paseo:local.dup-5",
      title: "Supervisor: Paseo session settings",
      project: "openAGI",
      state: "sleeping",
      live: false,
      lastActivityAt: ago(9 * DAY_MS),
      snippet: "settings audit"
    },
    {
      key: "paseo:local.dup-6",
      title: "Supervisor: Paseo session settings",
      project: "openAGI",
      state: "idle",
      live: false,
      lastActivityAt: ago(20 * DAY_MS),
      snippet: "settings audit"
    },
    // Two distinct live running / needs-human threads with the exact same title & project must BOTH stay!
    {
      key: "paseo:local.live-running",
      title: "Supervisor: Paseo session settings",
      project: "openAGI",
      state: "running",
      live: true,
      lastActivityAt: ago(10 * 60 * 1000),
      snippet: "settings audit live"
    },
    {
      key: "paseo:local.live-needs-human",
      title: "Supervisor: Paseo session settings",
      project: "openAGI",
      state: "needs-human",
      live: false,
      lastActivityAt: ago(20 * 60 * 1000),
      snippet: "settings audit approval needed"
    },
    // Same title in a DIFFERENT project must NOT collapse into openAGI
    {
      key: "paseo:local.other-project",
      title: "Supervisor: Paseo session settings",
      project: "buildbetter",
      state: "sleeping",
      live: false,
      lastActivityAt: ago(5 * DAY_MS),
      snippet: "settings audit buildbetter"
    }
  ];

  const ranked = rankCombinedSearchResults(rows, "Paseo session settings", { now: NOW_MS });
  const keys = ranked.map((r) => r.key);
  assert.deepEqual(keys.slice(0, 2), ["paseo:local.live-running", "paseo:local.live-needs-human"]);
  assert.ok(keys.includes("paseo:local.dup-2"), "keeps the single highest-ranked/most-recent collapsible row");
  assert.ok(keys.includes("paseo:local.other-project"), "keeps same title in a different project");
  for (const dropped of ["paseo:local.dup-1", "paseo:local.dup-3", "paseo:local.dup-4", "paseo:local.dup-5", "paseo:local.dup-6"]) {
    assert.ok(!keys.includes(dropped), `expected duplicate collapsible row ${dropped} to be collapsed`);
  }
  assert.equal(ranked.length, 4);

  // Verify searchFleet also applies active-first, recency, and duplicate collapsing.
  const searchRes = searchFleet(
    {
      snapshot: {
        at: NOW_ISO,
        threads: rows.map((r) => ({ ...r, kind: "paseo", lastAgentText: r.snippet }))
      },
      questions: []
    },
    { query: "Paseo session settings", limit: 20, now: NOW_MS }
  );
  const fleetKeys = searchRes.results.map((r) => r.key);
  assert.deepEqual(fleetKeys.slice(0, 2), ["paseo:local.live-running", "paseo:local.live-needs-human"]);
  assert.ok(fleetKeys.includes("paseo:local.dup-2"));
  assert.ok(fleetKeys.includes("paseo:local.other-project"));
  assert.equal(searchRes.results.length, 4);
  assert.equal(searchRes.total, 4);
});

test("supervisor.searchThreads ranks active today thread above older sleeping/archived threads and collapses duplicates", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-search-rank-sup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sup = new FleetSupervisor({
    dataDir: dir,
    now: () => NOW_MS,
    config: { paseo: { enabled: false } }
  });

  sup.store.recordSnapshot({
    at: NOW_ISO,
    counts: { threads: 5, inScope: 5 },
    threads: [
      {
        key: "paseo:local.arch",
        kind: "paseo",
        title: "openagi supervisor probe",
        project: "openAGI",
        workspace: "openAGI",
        state: "archived",
        archived: true,
        live: false,
        lastActivityAt: ago(26 * DAY_MS),
        lastAgentText: "openagi supervisor probe archived"
      },
      {
        key: "paseo:local.sleep-old",
        kind: "paseo",
        title: "openagi supervisor probe",
        project: "openAGI",
        workspace: "openAGI",
        state: "sleeping",
        live: false,
        lastActivityAt: ago(16 * DAY_MS),
        lastAgentText: "openagi supervisor probe sleeping old"
      },
      {
        key: "paseo:local.sleep-dup",
        kind: "paseo",
        title: "openagi supervisor probe",
        project: "openAGI",
        workspace: "openAGI",
        state: "idle",
        live: false,
        lastActivityAt: ago(18 * DAY_MS),
        lastAgentText: "openagi supervisor probe sleeping dup"
      },
      {
        key: "paseo:local.today",
        kind: "paseo",
        title: "openagi supervisor probe",
        project: "openAGI",
        workspace: "openAGI",
        state: "running",
        live: true,
        lastActivityAt: ago(15 * 60 * 1000),
        lastAgentText: "openagi supervisor probe running today"
      }
    ],
    sourceErrors: {}
  });

  const res = await sup.searchThreads({ query: "openagi supervisor probe", limit: 10, includeDisk: false });
  assert.equal(res.results[0]?.key, "paseo:local.today");
  assert.equal(res.results.length, 2, "duplicate sleeping/archived rows with identical (title, project) collapse to 1");
  assert.equal(res.results[1]?.key, "paseo:local.sleep-old");
});

test("sanitizeConversationMessages collapses adjacent duplicate and prefix-streaming assistant messages, unwraps XML, and strips AGENTS.md preambles", () => {
  const input = [
    {
      role: "user",
      at: ago(60_000),
      text: "# AGENTS.md instructions for /home/dev/openAGI\n\n<INSTRUCTIONS>\nAlways run tests before shipping.\n</INSTRUCTIONS>\n\n<environment_context>\n<cwd>/home/dev/openAGI</cwd>\n</environment_context>"
    },
    {
      role: "user",
      at: ago(55_000),
      text: "Please audit the side-by-side screenshots."
    },
    {
      role: "assistant",
      at: ago(50_000),
      text: "Those side-by-side screenshots make every gap unmistakable. I'm auditing four"
    },
    {
      role: "assistant",
      at: ago(49_000),
      text: "Those side-by-side screenshots make every gap unmistakable. I'm auditing four root causes in parallel."
    },
    {
      role: "assistant",
      at: ago(48_000),
      text: "Those side-by-side screenshots make every gap unmistakable. I'm auditing four   root causes in parallel."
    },
    {
      role: "assistant",
      at: ago(45_000),
      text: "Confirmed both root causes"
    },
    {
      role: "assistant",
      at: ago(44_000),
      text: "Confirmed both root causes cleanly:\n1. Hub search ranking\n2. Transcript hygiene"
    },
    {
      role: "user",
      at: ago(40_000),
      text: '<paseo-system version="1" event="agent-reply" source-agent-id="ag-1" source-agent-title="macOS Search Fixer">\n<agent-response>\nUpdated the search palette and verified builds.\n</agent-response>\n</paseo-system>'
    },
    {
      role: "assistant",
      at: ago(35_000),
      text: "<agent-response>Wrapped standalone reply.</agent-response>"
    },
    // Short unrelated messages must NOT be falsely collapsed ("No" vs "Notes on the PR:")
    {
      role: "assistant",
      at: ago(30_000),
      text: "No"
    },
    {
      role: "assistant",
      at: ago(29_000),
      text: "Notes on the PR:\nEverything is green."
    }
  ];

  const cleaned = sanitizeConversationMessages(input);
  assert.deepEqual(
    cleaned.map((m) => ({ role: m.role, text: m.text })),
    [
      { role: "user", text: "Please audit the side-by-side screenshots." },
      {
        role: "assistant",
        text: "Those side-by-side screenshots make every gap unmistakable. I'm auditing four root causes in parallel."
      },
      {
        role: "assistant",
        text: "Confirmed both root causes cleanly:\n1. Hub search ranking\n2. Transcript hygiene"
      },
      {
        role: "user",
        text: 'From agent "macOS Search Fixer":\nUpdated the search palette and verified builds.'
      },
      { role: "assistant", text: "Wrapped standalone reply." },
      { role: "assistant", text: "No" },
      { role: "assistant", text: "Notes on the PR:\nEverything is green." }
    ]
  );

  // XML without source-agent-title unwraps cleanly without a header prefix.
  assert.equal(
    cleanTranscriptMessageText('<paseo-system version="1" type="handoff"><agent-response>Clean inner text</agent-response></paseo-system>'),
    "Clean inner text"
  );
  // Real owner prompt containing AGENTS.md mention or trailing real owner text is NOT filtered out.
  assert.equal(isSystemPreambleUserMessage("Can you update AGENTS.md instructions for this repo?"), false);
  assert.equal(
    isSystemPreambleUserMessage("# AGENTS.md instructions for /repo\n<INSTRUCTIONS>\nRule 1\n</INSTRUCTIONS>\n\nNow fix the bug."),
    false
  );
  assert.equal(
    isSystemPreambleUserMessage("# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nRule 1\n</INSTRUCTIONS>"),
    true
  );
});

test("GET /fleet/api/threads/:key cleans coding: and paseo: transcripts end-to-end and listCodingFleetThreads skips system preambles", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-transcript-hygiene-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const codingStore = new CodingStore({ dataDir: path.join(dir, "coding") });
  const proj = codingStore.upsertProject({ name: "openAGI", rootPath: "/home/dev/openAGI" });
  const ws = codingStore.upsertWorkspace({ projectId: proj.projectId, path: "/home/dev/openAGI", hostNodeId: "local" });
  const chat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: ws.workspaceId,
    hostNodeId: "local",
    title: "Transcript Hygiene Coding Chat",
    executionState: "direct_owned"
  });

  await codingStore.appendEvent(chat.chatId, {
    type: "message",
    role: "user",
    text: "# AGENTS.md instructions for /home/dev/openAGI\n\n<INSTRUCTIONS>\nRepository rules here.\n</INSTRUCTIONS>"
  });
  await codingStore.appendEvent(chat.chatId, {
    type: "message",
    role: "user",
    text: '<paseo-system version="1" source-agent-title="iOS Worker"><agent-response>Check chat readability.</agent-response></paseo-system>'
  });
  await codingStore.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Confirmed both root causes"
  });
  await codingStore.appendEvent(chat.chatId, {
    type: "message",
    role: "assistant",
    text: "Confirmed both root causes cleanly: search ranking and prefix duplicates."
  });

  const listed = listCodingFleetThreads(codingStore);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].lastUserText, 'From agent "iOS Worker":\nCheck chat readability.');
  assert.equal(listed[0].lastAgentFull, "Confirmed both root causes cleanly: search ranking and prefix duplicates.");

  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { codingStore },
    config: { paseo: { enabled: false } }
  });
  const codingKey = `coding:${chat.chatId}`;
  const paseoKey = "paseo:local.agent-hygiene";
  sup.lastThreads.set(codingKey, listed[0]);
  sup.lastThreads.set(paseoKey, {
    key: paseoKey,
    kind: "paseo",
    id: "agent-hygiene",
    title: "Paseo Hygiene Chat",
    state: "idle",
    agentStatus: "idle",
    live: false,
    lastUserText: "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>ignored</INSTRUCTIONS>",
    lastUserAt: ago(60_000),
    lastAgentFull: '<paseo-system version="1" source-agent-title="Subagent"><agent-response>Done</agent-response></paseo-system>',
    lastAgentAt: ago(30_000),
    meta: {
      provider: "codex",
      conversation: [
        {
          role: "user",
          text: "# AGENTS.md instructions for /home/dev/openAGI\n\n<INSTRUCTIONS>\nDo not show this.\n</INSTRUCTIONS>",
          at: ago(90_000)
        },
        { role: "user", text: "Fix the transcript duplicates.", at: ago(80_000) },
        {
          role: "assistant",
          text: "Those side-by-side screenshots make every gap unmistakable. I'm auditing four",
          at: ago(70_000)
        },
        {
          role: "assistant",
          text: "Those side-by-side screenshots make every gap unmistakable. I'm auditing four root causes now.",
          at: ago(65_000)
        }
      ]
    }
  });

  const route = createFleetRoute({ supervisor: sup });

  const codingRes = await route(
    "GET",
    `/fleet/api/threads/${encodeURIComponent(codingKey)}`,
    new URL(`http://localhost/fleet/api/threads/${encodeURIComponent(codingKey)}`),
    async () => ({})
  );
  assert.equal(codingRes.status, 200);
  const codingMsgs = codingRes.body.thread.conversation.messages;
  assert.deepEqual(
    codingMsgs.map((m) => ({ role: m.role, text: m.text })),
    [
      { role: "user", text: 'From agent "iOS Worker":\nCheck chat readability.' },
      { role: "assistant", text: "Confirmed both root causes cleanly: search ranking and prefix duplicates." }
    ]
  );

  const paseoRes = await route(
    "GET",
    `/fleet/api/threads/${encodeURIComponent(paseoKey)}`,
    new URL(`http://localhost/fleet/api/threads/${encodeURIComponent(paseoKey)}`),
    async () => ({})
  );
  assert.equal(paseoRes.status, 200);
  const paseoMsgs = paseoRes.body.thread.conversation.messages;
  assert.deepEqual(
    paseoMsgs.map((m) => ({ role: m.role, text: m.text })),
    [
      { role: "user", text: "Fix the transcript duplicates." },
      {
        role: "assistant",
        text: "Those side-by-side screenshots make every gap unmistakable. I'm auditing four root causes now."
      }
    ]
  );
  assert.equal(paseoRes.body.thread.lastOwnerMessage, null);
  assert.equal(paseoRes.body.thread.lastAgentMessage.text, 'From agent "Subagent": Done');
});
