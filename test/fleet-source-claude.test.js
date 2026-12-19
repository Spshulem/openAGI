import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { listClaudeThreads, readLivePeers } from "../src/fleet/sources/claude.js";

const NOW = Date.parse("2026-09-26T08:00:00.000Z");
const MIN = 60_000;
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-claude-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function makeConfig(home, overrides = {}) {
  return resolveFleetConfig({}, { home, ...overrides });
}

// Row builders mirror real ~/.claude/projects transcript entries.
function rowsFor(id, cwd, { entrypoint = "cli", branch = "spencer/feature", sidechain = false } = {}) {
  let seq = 0;
  const base = (extra) => ({
    parentUuid: null, isSidechain: sidechain, userType: "external", entrypoint, cwd, sessionId: id,
    version: "2.1.280", gitBranch: branch, uuid: `u-${seq += 1}`, ...extra
  });
  const assistant = (content, at, stop) => base({
    type: "assistant", timestamp: at,
    message: { id: `m-${seq}`, model: "claude-opus-5-5", role: "assistant", type: "message", stop_reason: stop, content }
  });
  return {
    prompt: (text, at, extra = {}) => base({
      type: "user", timestamp: at, promptSource: "typed", origin: { kind: "human" },
      message: { role: "user", content: text }, ...extra
    }),
    text: (text, at, stop = "end_turn") => assistant([{ type: "text", text }], at, stop),
    tool: (name, toolId, input, at) => assistant([{ type: "tool_use", id: toolId, name, input }], at, "tool_use"),
    result: (toolId, text, at, toolUseResult) => base({
      type: "user", timestamp: at, sourceToolAssistantUUID: "a", toolUseResult,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: text }] }
    }),
    apiError: (text, at, error = "rate_limit", status = 429) => base({
      type: "assistant", timestamp: at, isApiErrorMessage: true, error, apiErrorStatus: status,
      message: { id: `m-${seq}`, model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence", content: [{ type: "text", text }] }
    }),
    sysApiError: (formatted, at) => base({
      type: "system", subtype: "api_error", level: "error", timestamp: at,
      error: { message: formatted, formatted, status: 529 }, retryInMs: 1000, retryAttempt: 1, maxRetries: 10
    }),
    stopHook: (at) => base({ type: "system", subtype: "stop_hook_summary", timestamp: at }),
    taskNotification: (taskId, at) => base({
      type: "user", timestamp: at, promptSource: "system", turnOrigin: "task_notification", origin: { kind: "task-notification" },
      message: { role: "user", content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>` }
    }),
    // A Workflow tool report, as written on 2026-09-26: the status says
    // completed even when every agent failed.
    workflowReport: (taskId, failures, at, { done = 0 } = {}) => base({
      type: "user", timestamp: at, promptSource: "system", turnOrigin: "task_notification", origin: { kind: "task-notification" },
      message: { role: "user", content: [
        "<task-notification>", `<task-id>${taskId}</task-id>`, "<status>completed</status>",
        `<summary>Dynamic workflow "Build" completed</summary>`, '<result>{"built":[]}</result>',
        failures.length ? `<failures>${failures.join("\n")}</failures>` : "",
        `<usage><agent_count>${failures.length + done}</agent_count><agents_done>${done}</agents_done><agents_error>${failures.length}</agents_error></usage>`,
        "</task-notification>"
      ].filter(Boolean).join("\n") }
    }),
    peer: (text, at) => base({
      type: "user", timestamp: at, promptSource: "system", turnOrigin: "peer",
      origin: { kind: "peer", name: "remote-dev-d4", body: text },
      message: { role: "user", content: `Another Claude session sent a message:\n${text}` }
    }),
    meta: (text, at) => base({ type: "user", timestamp: at, isMeta: true, message: { role: "user", content: text } }),
    prLink: (repo, number, at) => ({
      type: "pr-link", sessionId: id, prNumber: number, prUrl: `https://github.com/${repo}/pull/${number}`, prRepository: repo, timestamp: at
    }),
    aiTitle: (title) => ({ type: "ai-title", aiTitle: title, sessionId: id }),
    customTitle: (title) => ({ type: "custom-title", customTitle: title, sessionId: id }),
    // Five finished exchanges so a thread clears the "too-short" filter.
    history: (startAgoMs) => {
      const out = [];
      for (let i = 0; i < 5; i += 1) {
        out.push(base({
          type: "user", timestamp: iso(startAgoMs - i * 2000), promptSource: "typed", origin: { kind: "human" },
          message: { role: "user", content: `step ${i}` }
        }));
        out.push(assistant([{ type: "text", text: `did step ${i}` }], iso(startAgoMs - i * 2000 - 1000), "end_turn"));
      }
      return out;
    }
  };
}

function writeTranscript(home, cwd, id, rows, mtimeMs) {
  const slug = cwd ? cwd.replace(/[/.]/g, "-") : "-nocwd";
  const dir = path.join(home, ".claude", "projects", slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  return file;
}

function writePeer(home, entry) {
  const dir = path.join(home, ".claude", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${entry.pid}.json`), JSON.stringify({
    kind: "interactive", peerProtocol: 1, messagingSocketPath: `/tmp/cc-socks/${entry.pid}.sock`, ...entry
  }));
}

const byId = (threads) => Object.fromEntries(threads.map((thread) => [thread.id, thread]));

test("idle thread carries PR links, title, texts, and git context", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/bbapp";
  const r = rowsFor("idle-1", cwd);
  const file = writeTranscript(home, cwd, "idle-1", [
    r.customTitle("Fix the upload link"),
    ...r.history(60 * MIN),
    r.prLink("buildbetter-app/buildbetter", 6800, iso(40 * MIN)),
    r.prompt("merge main and get CI green", iso(30 * MIN)),
    r.tool("Bash", "t1", { command: "git merge origin/main" }, iso(29 * MIN)),
    r.result("t1", "merged", iso(29 * MIN)),
    r.prLink("buildbetter-app/buildbetter", 6868, iso(28 * MIN)),
    r.text("CI is green on abc1234. PR is ready.", iso(27 * MIN)),
    r.stopHook(iso(27 * MIN)),
    r.aiTitle("Upload link fix")
  ], NOW - 27 * MIN);

  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.equal(thread.key, "claude:idle-1");
  assert.equal(thread.kind, "claude");
  assert.equal(thread.claudeSessionId, "idle-1");
  assert.equal(thread.agentStatus, "idle");
  assert.equal(thread.title, "Fix the upload link");
  assert.equal(thread.cwd, cwd);
  assert.equal(thread.branch, "spencer/feature");
  assert.equal(thread.repo, "buildbetter-app/buildbetter");
  assert.deepEqual(thread.prRefs, ["buildbetter-app/buildbetter#6868", "buildbetter-app/buildbetter#6800"]);
  assert.equal(thread.lastAgentText, "CI is green on abc1234. PR is ready.");
  assert.equal(thread.lastAgentAt, iso(27 * MIN));
  assert.equal(thread.lastUserText, "merge main and get CI green");
  assert.equal(thread.lastUserAt, iso(30 * MIN));
  assert.equal(thread.lastActivityAt, iso(27 * MIN));
  assert.equal(thread.error, null);
  assert.deepEqual(thread.openTasks, []);
  assert.equal(thread.live, null);
  assert.equal(thread.writerLocked, false);
  assert.equal(thread.archived, false);
  assert.equal(thread.excluded, null);
  assert.equal(thread.workspace, null);
  assert.equal(thread.meta.file, file);
  assert.equal(thread.meta.model, "claude-opus-5-5");
  assert.equal(thread.meta.conductorHosted, false);
  assert.equal(thread.meta.turnStartedAt, iso(30 * MIN));
});

test("unfinished turns are running when recent and stalled when quiet", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  for (const [id, agoMs] of [["run-1", 2 * MIN], ["stall-1", 40 * MIN]]) {
    const r = rowsFor(id, cwd);
    writeTranscript(home, cwd, id, [
      ...r.history(90 * MIN),
      r.prompt("keep going", iso(agoMs + MIN)),
      r.tool("Bash", "t1", { command: "gh pr checks 1 --watch" }, iso(agoMs))
    ], NOW - agoMs);
  }
  const threads = byId(await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false }));
  assert.equal(threads["run-1"].agentStatus, "running");
  assert.equal(threads["stall-1"].agentStatus, "stalled");
});

test("a busy live peer counts as running even when the file is quiet", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("busy-1", cwd);
  writeTranscript(home, cwd, "busy-1", [
    ...r.history(90 * MIN),
    r.prompt("watch CI", iso(41 * MIN)),
    r.tool("Bash", "t1", { command: "gh pr checks 1 --watch" }, iso(40 * MIN))
  ], NOW - 40 * MIN);
  writePeer(home, { pid: 4242, sessionId: "busy-1", cwd, name: "repo-4a", status: "busy", entrypoint: "cli", updatedAt: NOW });
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: (pid) => pid === 4242 });
  assert.equal(thread.agentStatus, "running");
  assert.deepEqual(thread.live, { peerName: "repo-4a", pid: 4242, status: "busy" });
});

test("API error turns classify the infra error and reset time", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("limit-1", cwd);
  writeTranscript(home, cwd, "limit-1", [
    ...r.history(90 * MIN),
    r.prompt("continue", iso(20 * MIN)),
    r.apiError("You've hit your session limit · resets 12am (America/Los_Angeles)", iso(20 * MIN))
  ], NOW - 20 * MIN);
  const r2 = rowsFor("over-1", cwd);
  writeTranscript(home, cwd, "over-1", [
    ...r2.history(90 * MIN),
    r2.prompt("continue", iso(20 * MIN)),
    r2.apiError("API Error: 529 Overloaded. This is a server-side issue", iso(20 * MIN), "server_error", 529)
  ], NOW - 20 * MIN);

  const threads = byId(await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false }));
  const limited = threads["limit-1"];
  assert.equal(limited.agentStatus, "error");
  assert.equal(limited.error.kind, "session-limit");
  assert.ok(limited.error.resetAt, "reset time parsed");
  assert.match(limited.error.text, /session limit/);
  // The synthetic error text is not real agent output.
  assert.equal(limited.lastAgentText, "did step 4");
  assert.equal(threads["over-1"].error.kind, "overloaded");
});

test("a successful reply after an API error clears the error", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("recovered-1", cwd);
  writeTranscript(home, cwd, "recovered-1", [
    ...r.history(90 * MIN),
    r.apiError("API Error: 529 Overloaded", iso(30 * MIN), "server_error", 529),
    r.prompt("continue", iso(25 * MIN)),
    r.text("Back on it. Done.", iso(24 * MIN))
  ], NOW - 24 * MIN);
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.equal(thread.agentStatus, "idle");
  assert.equal(thread.error, null);
});

test("a stalled turn keeps the last retrying API error", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("retry-1", cwd);
  writeTranscript(home, cwd, "retry-1", [
    ...r.history(90 * MIN),
    r.prompt("continue", iso(40 * MIN)),
    r.sysApiError("Connection dropped (ECONNRESET)", iso(39 * MIN))
  ], NOW - 39 * MIN);
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.equal(thread.agentStatus, "stalled");
  assert.equal(thread.error.kind, "network");
});

test("an interrupted turn is aborted", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("abort-1", cwd);
  writeTranscript(home, cwd, "abort-1", [
    ...r.history(90 * MIN),
    r.prompt("run the tests", iso(30 * MIN)),
    r.tool("Bash", "t1", { command: "npm test" }, iso(29 * MIN)),
    r.prompt("[Request interrupted by user for tool use]", iso(28 * MIN), { origin: undefined })
  ], NOW - 28 * MIN);
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.equal(thread.agentStatus, "aborted");
  assert.equal(thread.meta.abortReason, "interrupted");
  assert.equal(thread.lastUserText, "run the tests");
});

test("an ended turn with an open background task on a live peer is waiting", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("wait-1", cwd);
  const rows = [
    ...r.history(90 * MIN),
    r.prompt("run bb-quick", iso(30 * MIN)),
    r.tool("Bash", "t1", { command: "bb-quick", description: "Run bb-quick on candidate", run_in_background: true }, iso(29 * MIN)),
    r.result("t1", "Command running in background with ID: bg1.", iso(29 * MIN), { backgroundTaskId: "bg1" }),
    r.tool("Bash", "t2", { command: "sleep 1", description: "Short wait", run_in_background: true }, iso(28 * MIN)),
    r.result("t2", "Command running in background with ID: bg2.", iso(28 * MIN), { backgroundTaskId: "bg2" }),
    r.text("bb-quick is running; I will report when it finishes.", iso(27 * MIN)),
    r.taskNotification("bg2", iso(26 * MIN)),
    r.text("Short wait done; bb-quick still running.", iso(25 * MIN))
  ];
  writeTranscript(home, cwd, "wait-1", rows, NOW - 25 * MIN);
  writePeer(home, { pid: 77, sessionId: "wait-1", cwd, name: "repo-77", status: "idle", entrypoint: "cli", updatedAt: NOW });

  const [live] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: (pid) => pid === 77 });
  assert.equal(live.agentStatus, "waiting");
  assert.deepEqual(live.openTasks, [{ id: "bg1", description: "Run bb-quick on candidate", kind: "local_bash", startedAt: iso(29 * MIN) }]);
  // The task notification is not the owner typing.
  assert.equal(live.lastUserText, "run bb-quick");

  const [dead] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.equal(dead.agentStatus, "idle");
  assert.deepEqual(dead.openTasks, []);
});

test("queued notifications and TaskStop close background tasks", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("closed-1", cwd);
  const started = (n, at) => [
    r.tool("Bash", `t${n}`, { command: "x", description: `task ${n}`, run_in_background: true }, at),
    r.result(`t${n}`, `Command running in background with ID: bg${n}.`, at, { backgroundTaskId: `bg${n}` })
  ];
  const notice = (n) => `<task-notification>\n<task-id>bg${n}</task-id>\n<status>completed</status>\n</task-notification>`;
  writeTranscript(home, cwd, "closed-1", [
    ...r.history(90 * MIN),
    r.prompt("run the checks", iso(40 * MIN)),
    ...started(1, iso(39 * MIN)),
    ...started(2, iso(38 * MIN)),
    ...started(3, iso(37 * MIN)),
    ...started(4, iso(36 * MIN)),
    { type: "queue-operation", operation: "enqueue", timestamp: iso(35 * MIN), sessionId: "closed-1", content: notice(1) },
    { type: "attachment", timestamp: iso(34 * MIN), sessionId: "closed-1", cwd, attachment: { type: "queued_command", prompt: notice(2), commandMode: "task-notification" } },
    r.tool("TaskStop", "t9", { task_id: "bg3" }, iso(33 * MIN)),
    r.result("t9", "stopped", iso(33 * MIN)),
    r.text("Checks kicked off.", iso(32 * MIN))
  ], NOW - 32 * MIN);
  writePeer(home, { pid: 88, sessionId: "closed-1", cwd, name: "repo-88", status: "idle", entrypoint: "cli", updatedAt: NOW });
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: (pid) => pid === 88 });
  assert.deepEqual(thread.openTasks.map((task) => task.id), ["bg4"]);
  assert.equal(thread.agentStatus, "waiting");
});

test("peer, meta, and command rows are not owner text", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("peer-1", cwd);
  writeTranscript(home, cwd, "peer-1", [
    ...r.history(90 * MIN),
    r.prompt("ship it", iso(50 * MIN)),
    r.text("Shipped.", iso(49 * MIN)),
    r.peer("BuildBot3 is back up", iso(20 * MIN)),
    r.meta("<local-command-caveat>Caveat: generated</local-command-caveat>", iso(19 * MIN)),
    r.prompt("<command-name>/login</command-name>", iso(18 * MIN)),
    r.text("Retrying bb-quick.", iso(17 * MIN)),
    r.prompt("[OpenAGI supervisor] Ready to merge?", iso(16 * MIN), { promptSource: "sdk", origin: undefined }),
    r.text("Not yet.", iso(15 * MIN))
  ], NOW - 15 * MIN);
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.equal(thread.lastUserText, "ship it");
  assert.equal(thread.lastUserAt, iso(50 * MIN));
  assert.equal(thread.lastAgentText, "Not yet.");
  assert.equal(thread.meta.turnStartedAt, iso(16 * MIN));
  assert.equal(thread.meta.lastSupervisorAt, iso(16 * MIN));
});

test("exclusions: sidechain, relay, tmp, self, too-short, no-repo", async (t) => {
  const home = makeHome(t);
  const repo = "/Users/x/Dev/repo";
  const config = makeConfig(home, { selfSessionIds: ["self-1"] });
  const cases = [
    ["side-1", repo, { sidechain: true }],
    ["relay-1", config.paths.relayCwd, {}],
    ["tmp-1", "/private/tmp/scratch", {}],
    ["self-1", repo, {}],
    ["nobranch-1", "/Users/x/notes", { branch: "" }]
  ];
  for (const [id, cwd, options] of cases) {
    const r = rowsFor(id, cwd, options);
    writeTranscript(home, cwd, id, [...r.history(30 * MIN)], NOW - 20 * MIN);
  }
  const short = rowsFor("short-1", repo);
  writeTranscript(home, repo, "short-1", [short.prompt("hi", iso(21 * MIN)), short.text("hello", iso(20 * MIN))], NOW - 20 * MIN);
  const noCwd = rowsFor("nocwd-1", undefined);
  writeTranscript(home, null, "nocwd-1", [...noCwd.history(30 * MIN)], NOW - 20 * MIN);

  const threads = byId(await listClaudeThreads(config, { now: NOW, isPidAlive: () => false }));
  assert.equal(threads["side-1"].excluded, "sidechain");
  assert.equal(threads["relay-1"].excluded, "relay");
  assert.equal(threads["tmp-1"].excluded, "tmp");
  assert.equal(threads["self-1"].excluded, "self");
  assert.equal(threads["short-1"].excluded, "too-short");
  assert.equal(threads["nobranch-1"].excluded, "no-repo");
  assert.equal(threads["nocwd-1"].excluded, "no-repo");
});

// The G2 display opens Claude chats in ~/Dev/g2 with this prompt; they are
// the supervisor's own, whatever their history.
test("a transcript opened with the supervisor display prompt is the supervisor's own", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/g2";
  const display = rowsFor("display-1", cwd, { branch: "main" });
  writeTranscript(home, cwd, "display-1", [display.prompt("You are the Agent Supervisor display. Reply with exactly: Claude supervisor connected.", iso(31 * MIN)),
    display.text("Claude supervisor connected.", iso(30 * MIN)), ...display.history(29 * MIN)], NOW - 20 * MIN);
  const work = rowsFor("work-1", cwd);
  writeTranscript(home, cwd, "work-1", [work.prompt("Do you have access to all of my sessions?", iso(31 * MIN)), ...work.history(29 * MIN)], NOW - 20 * MIN);
  const threads = byId(await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false }));
  assert.equal(threads["display-1"].excluded, "self");
  assert.equal(threads["work-1"].excluded, null);
});

// A long-running display chat: its opening prompt falls out of the bounded
// tail, and the tail's earliest prompt is an ordinary later one. It is still
// the supervisor's own, read from the transcript's head once per session.
test("a display transcript stays excluded once its opening prompt is out of the tail", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/g2";
  const display = rowsFor("display-2", cwd, { branch: "main" });
  const filler = [];
  for (let i = 0; i < 40; i += 1) {
    filler.push(display.prompt(`status ${i} ${"x".repeat(200)}`, iso(60 * MIN - i * 1000)), display.text(`ok ${i} ${"y".repeat(200)}`, iso(60 * MIN - i * 1000 - 500)));
  }
  writeTranscript(home, cwd, "display-2", [display.prompt("You are the Agent Supervisor display. Reply with exactly: Claude supervisor connected.", iso(61 * MIN)),
    display.text("Claude supervisor connected.", iso(61 * MIN - 500)), ...filler, ...display.history(29 * MIN)], NOW - 20 * MIN);
  const cache = new Map();
  const read = async () => byId(await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false, tailBytes: 8 * 1024, firstPrompts: cache }))["display-2"];
  assert.equal((await read()).excluded, "self");
  assert.match(cache.get("display-2"), /Agent Supervisor display/);
  assert.equal((await read()).excluded, "self", "the cached opening prompt still excludes it");
});

test("Conductor-hosted transcripts are flagged", async (t) => {
  const home = makeHome(t);
  for (const [id, cwd, entrypoint] of [
    ["c-1", "/Users/x/conductor/workspaces/openAGI/amman", "cli"],
    ["c-2", "/Users/x/Dev/bbapp/.conductor/madrid", "cli"],
    ["c-3", "/Volumes/Xtra/codex-worktrees/ab12/bbapp", "sdk-ts"],
    ["c-4", "/Users/x/Dev/repo", "cli"]
  ]) {
    const r = rowsFor(id, cwd, { entrypoint });
    writeTranscript(home, cwd, id, r.history(30 * MIN), NOW - 20 * MIN);
  }
  const threads = byId(await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false }));
  assert.equal(threads["c-1"].meta.conductorHosted, true);
  assert.equal(threads["c-2"].meta.conductorHosted, true);
  assert.equal(threads["c-3"].meta.conductorHosted, true);
  assert.equal(threads["c-3"].meta.entrypoint, "sdk-ts");
  assert.equal(threads["c-4"].meta.conductorHosted, false);
});

test("lookback and maxThreads keep only the newest recent transcripts", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const ages = { "new-1": 5 * MIN, "new-2": 10 * MIN, "new-3": 15 * MIN, "old-1": 50 * 60 * MIN };
  for (const [id, ago] of Object.entries(ages)) {
    const r = rowsFor(id, cwd);
    writeTranscript(home, cwd, id, r.history(ago + 20 * MIN), NOW - ago);
  }
  const all = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.deepEqual(all.map((thread) => thread.id), ["new-1", "new-2", "new-3"]);
  const capped = await listClaudeThreads(makeConfig(home, { limits: { maxThreads: 2 } }), { now: NOW, isPidAlive: () => false });
  assert.deepEqual(capped.map((thread) => thread.id), ["new-1", "new-2"]);
  const only = ["new-3", "old-1", "missing", "new-3"];
  const refresh = await listClaudeThreads(makeConfig(home, { limits: { maxThreads: 2 } }), { now: NOW, peers: new Map(), only });
  assert.deepEqual(refresh.map(t => t.id), ["new-3"], "exact refresh bypasses the cap but retains the lookback");
  assert.deepEqual(await listClaudeThreads(makeConfig(home), { now: NOW, only: [] }), []);
});

test("excluded transcripts do not use up the maxThreads budget", async (t) => {
  const home = makeHome(t);
  const ages = { "tmp-1": [5 * MIN, "/tmp/scratch"], "tmp-2": [10 * MIN, "/tmp/scratch"], "real-1": [60 * MIN, "/Users/x/Dev/repo"], "real-2": [70 * MIN, "/Users/x/Dev/repo"], "real-3": [80 * MIN, "/Users/x/Dev/repo"] };
  for (const [id, [ago, cwd]] of Object.entries(ages)) writeTranscript(home, cwd, id, rowsFor(id, cwd).history(ago + 20 * MIN), NOW - ago);
  const threads = await listClaudeThreads(makeConfig(home, { limits: { maxThreads: 2 } }), { now: NOW, isPidAlive: () => false });
  assert.deepEqual(threads.map((thread) => thread.id), ["tmp-1", "tmp-2", "real-1", "real-2"]);
  assert.deepEqual(threads.filter((thread) => thread.excluded).map((thread) => thread.excluded), ["tmp", "tmp"]);
});

test("only the tail is read and agent text is redacted and clamped", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("tail-1", cwd);
  const secret = ["sk", "ant", "api03", "abcdefghijklmnop".repeat(4)].join("-");
  writeTranscript(home, cwd, "tail-1", [
    r.prLink("o/old", 1, iso(80 * MIN)),
    r.prompt("x".repeat(20_000), iso(79 * MIN)),
    ...r.history(60 * MIN),
    r.text(`token ${secret} ${"y".repeat(2000)}`, iso(20 * MIN))
  ], NOW - 20 * MIN);
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false, tailBytes: 8 * 1024 });
  assert.deepEqual(thread.prRefs, []);
  assert.doesNotMatch(thread.lastAgentText, /abcdefghijklmnop/);
  assert.ok(thread.lastAgentText.length <= 600);
});

test("missing or corrupt data degrades instead of throwing", async (t) => {
  const home = makeHome(t);
  assert.deepEqual(await listClaudeThreads(makeConfig(home), { now: NOW }), []);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("corrupt-1", cwd);
  const file = writeTranscript(home, cwd, "corrupt-1", r.history(30 * MIN), NOW - 20 * MIN);
  fs.appendFileSync(file, "{not json\n");
  fs.utimesSync(file, (NOW - 20 * MIN) / 1000, (NOW - 20 * MIN) / 1000);
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.equal(thread.agentStatus, "idle");
  assert.deepEqual(await listClaudeThreads(null), []);
});

test("readLivePeers keeps alive pids, skips key files, newest entry wins", (t) => {
  const home = makeHome(t);
  writePeer(home, { pid: 10, sessionId: "s-1", cwd: "/a", name: "a-10", status: "idle", entrypoint: "sdk-ts", updatedAt: 100 });
  writePeer(home, { pid: 11, sessionId: "s-1", cwd: "/a", name: "a-11", status: "busy", entrypoint: "sdk-ts", updatedAt: 200 });
  writePeer(home, { pid: 12, sessionId: "s-2", cwd: "/b", name: "b-12", status: "idle", entrypoint: "cli", updatedAt: 100 });
  writePeer(home, { pid: 13, sessionId: "s-3", cwd: "/c", name: "c-13", status: "waiting", entrypoint: "cli", waitingFor: "permission prompt", updatedAt: 100 });
  const dir = path.join(home, ".claude", "sessions");
  fs.writeFileSync(path.join(dir, "14.json"), "{broken");
  fs.writeFileSync(path.join(dir, "10.abcdef123456.key"), "SECRET");

  const peers = readLivePeers(makeConfig(home), { isPidAlive: (pid) => pid !== 12 });
  assert.deepEqual([...peers.keys()].sort(), ["s-1", "s-3"]);
  assert.deepEqual(peers.get("s-1"), { peerName: "a-11", pid: 11, status: "busy", cwd: "/a", entrypoint: "sdk-ts", waitingFor: null, startedAt: null });
  assert.equal(peers.get("s-3").waitingFor, "permission prompt");
  assert.equal(readLivePeers(makeConfig(makeHome(t))).size, 0);
});

// Rows Claude appends on session load or exit, after the last real turn.
const metadataTail = (id, at) => [
  { type: "last-prompt", lastPrompt: "ship it", sessionId: id },
  { type: "cost-state", sessionId: id, costUsd: 1.5 },
  { type: "queue-operation", operation: "remove", timestamp: at, sessionId: id },
  { type: "attachment", timestamp: at, sessionId: id, attachment: { type: "deferred_tools_delta" } }
];

test("activity and the lookback come from the last turn row, not metadata writes", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const dormant = rowsFor("dormant-1", cwd);
  writeTranscript(home, cwd, "dormant-1", [...dormant.history(15 * 24 * 60 * MIN), ...metadataTail("dormant-1", iso(5 * MIN))], NOW - 5 * MIN);
  const recent = rowsFor("recent-1", cwd);
  writeTranscript(home, cwd, "recent-1", [...recent.history(3 * 60 * MIN), ...metadataTail("recent-1", iso(5 * MIN))], NOW - 5 * MIN);
  // No timestamped turn row in the tail: the file time is all there is.
  writeTranscript(home, cwd, "bare-1", metadataTail("bare-1", undefined), NOW - 7 * MIN);

  const threads = byId(await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false }));
  assert.equal(threads["dormant-1"], undefined, "a thread idle for 15 days is outside the 48 h lookback");
  assert.equal(threads["recent-1"].lastActivityAt, iso(3 * 60 * MIN - 9000));
  assert.equal(threads["bare-1"].lastActivityAt, iso(7 * MIN));
});

test("an interrupted turn exposes when the owner stopped it", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("stop-1", cwd);
  writeTranscript(home, cwd, "stop-1", [
    ...r.history(90 * MIN),
    r.prompt("run the tests", iso(30 * MIN)),
    r.tool("Bash", "t1", { command: "npm test" }, iso(29 * MIN)),
    r.prompt("[Request interrupted by user for tool use]", iso(29 * MIN - 20_000), { origin: undefined }),
    ...metadataTail("stop-1", iso(MIN))
  ], NOW - MIN);
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.equal(thread.agentStatus, "aborted");
  assert.equal(thread.meta.abortedAt, iso(29 * MIN - 20_000));
  assert.equal(thread.lastActivityAt, iso(29 * MIN - 20_000));

  const r2 = rowsFor("go-1", cwd);
  writeTranscript(home, cwd, "go-1", [...r2.history(90 * MIN)], NOW - 80 * MIN);
  const threads = byId(await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false }));
  assert.equal(threads["go-1"].meta.abortedAt, null);
});

test("a live peer on a permission prompt is waiting on the owner, not stalled", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  for (const [id, pid, status, waitingFor] of [["prompt-1", 301, "waiting", "permission prompt"], ["dialog-1", 302, "idle", "dialog"], ["plain-1", 303, "idle", null]]) {
    const r = rowsFor(id, cwd);
    writeTranscript(home, cwd, id, [
      ...r.history(26 * 60 * MIN),
      r.prompt("deploy the fix", iso(24 * 60 * MIN + MIN)),
      r.tool("Bash", "t1", { command: "rm -rf build" }, iso(24 * 60 * MIN))
    ], NOW - 24 * 60 * MIN);
    writePeer(home, { pid, sessionId: id, cwd, name: `${id}-p`, status, entrypoint: "cli", updatedAt: NOW, ...(waitingFor ? { waitingFor } : {}) });
  }
  const threads = byId(await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: (pid) => pid > 300 }));
  assert.equal(threads["prompt-1"].agentStatus, "waiting");
  assert.equal(threads["prompt-1"].meta.blockedOnOwner, true);
  assert.equal(threads["prompt-1"].meta.waitingFor, "permission prompt");
  assert.equal(threads["prompt-1"].error, null);
  assert.equal(threads["dialog-1"].agentStatus, "waiting");
  assert.equal(threads["dialog-1"].meta.blockedOnOwner, true);
  assert.equal(threads["plain-1"].agentStatus, "stalled");
  assert.equal(threads["plain-1"].meta.blockedOnOwner, false);
});

test("background tasks started before the live process are dead", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/repo";
  const r = rowsFor("restart-1", cwd);
  const started = (n, at) => [
    r.tool("Bash", `t${n}`, { command: "x", description: `task ${n}`, run_in_background: true }, at),
    r.result(`t${n}`, `Command running in background with ID: bg${n}.`, at, { backgroundTaskId: `bg${n}` })
  ];
  writeTranscript(home, cwd, "restart-1", [
    ...r.history(90 * MIN),
    r.prompt("run the full verify", iso(50 * MIN)),
    ...started(1, iso(49 * MIN)),
    r.text("Full verify running.", iso(48 * MIN)),
    r.prompt("continue", iso(25 * MIN)),
    ...started(2, iso(24 * MIN)),
    r.text("Full verify restarted.", iso(23 * MIN))
  ], NOW - 23 * MIN);
  // The process restarted 30 min ago; ps lstart is written in UTC.
  writePeer(home, {
    pid: 91, sessionId: "restart-1", cwd, name: "repo-91", status: "idle", entrypoint: "cli", updatedAt: NOW,
    startedAt: NOW - 30 * MIN + 4000, procStart: "Sat Sep 26 07:30:00 2026"
  });
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: (pid) => pid === 91 });
  assert.deepEqual(thread.openTasks.map((task) => task.id), ["bg2"]);
  assert.equal(thread.agentStatus, "waiting");
});

test("readLivePeers reports the process start time", (t) => {
  const home = makeHome(t);
  writePeer(home, { pid: 21, sessionId: "a", status: "idle", startedAt: NOW - 30 * MIN + 4000, procStart: "Sat Sep 26 07:30:00 2026" });
  // A procStart that disagrees with startedAt (another time zone) is ignored.
  writePeer(home, { pid: 22, sessionId: "b", status: "idle", startedAt: NOW - 30 * MIN + 4000, procStart: "Sat Sep 26 00:30:00 2026" });
  writePeer(home, { pid: 23, sessionId: "c", status: "idle", startedAt: NOW - 30 * MIN });
  writePeer(home, { pid: 24, sessionId: "d", status: "idle" });
  const peers = readLivePeers(makeConfig(home), { isPidAlive: () => true });
  assert.equal(peers.get("a").startedAt, iso(30 * MIN));
  assert.equal(peers.get("b").startedAt, iso(30 * MIN - 4000));
  assert.equal(peers.get("c").startedAt, iso(30 * MIN));
  assert.equal(peers.get("d").startedAt, null);
});

test("an unreadable projects dir is a source failure; a missing one is empty", async (t) => {
  const home = makeHome(t);
  assert.deepEqual(await listClaudeThreads(makeConfig(home), { now: NOW }), []);
  // A file where the directory should be makes readdir fail with ENOTDIR.
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "projects"), "");
  await assert.rejects(listClaudeThreads(makeConfig(home), { now: NOW }));
});

test("many newer excluded transcripts never hide an older in-scope one", async (t) => {
  const home = makeHome(t);
  for (let i = 0; i < 12; i += 1) {
    const id = `tmp-${i}`;
    writeTranscript(home, "/tmp/scratch", id, rowsFor(id, "/tmp/scratch").history(i * MIN + 20 * MIN), NOW - i * MIN);
  }
  const cwd = "/Users/x/Dev/repo";
  writeTranscript(home, cwd, "real-old", rowsFor("real-old", cwd).history(120 * MIN), NOW - 100 * MIN);
  const threads = await listClaudeThreads(makeConfig(home, { limits: { maxThreads: 1 } }), { now: NOW, isPidAlive: () => false });
  assert.ok(threads.some((thread) => thread.id === "real-old" && !thread.excluded));
});

// Bug 5: an untitled transcript is named after its folder, never the owner's
// last message or the session id.
test("an untitled thread is titled with its folder", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/g2";
  const id = "4396b7d2-da42-42e4-97b0-aca39b2d9a45";
  const r = rowsFor(id, cwd);
  writeTranscript(home, cwd, id, [
    ...r.history(60 * MIN),
    r.prompt("ship the mobile build to the distiller", iso(30 * MIN)),
    r.text("Distiller still runs the old build. Want me to redeploy it?", iso(27 * MIN))
  ], NOW - 27 * MIN);
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.equal(thread.title, "g2");
  assert.equal(thread.lastUserText, "ship the mobile build to the distiller");
});

test("an answer the agent sent back to a relay with SendMessage is read as its reply", async (t) => {
  // A supervisor relay exits once it delivers: the agent's SendMessage back
  // fails (ENOENT /tmp/cc-socks/...), but its words are still its reply.
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/bbapp";
  const r = rowsFor("relay-1", cwd);
  const answer = "PR #7317 is ready on our side; main's red Testing CI is the only blocker.";
  writeTranscript(home, cwd, "relay-1", [
    ...r.history(60 * MIN),
    r.peer("[OpenAGI supervisor] Ready to merge?", iso(20 * MIN)),
    r.tool("SendMessage", "s1", { to: "uds:/tmp/cc-socks/48713.sock", summary: "status", message: answer }, iso(19 * MIN)),
    r.result("s1", "{\"success\":false,\"message\":\"ENOENT\"}", iso(19 * MIN))
  ], NOW - 19 * MIN);
  const [thread] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.equal(thread.lastAgentFull, answer);
  assert.equal(thread.lastAgentFullAt, iso(19 * MIN));
  // A preamble in the same message is not the answer it relayed.
  const mixed = { ...r.tool("SendMessage", "s2", { to: "uds:/tmp/cc-socks/48713.sock", summary: "status", message: answer }, iso(18 * MIN)) };
  mixed.message = { ...mixed.message, content: [{ type: "text", text: "I'll send the status now." }, ...mixed.message.content] };
  writeTranscript(home, cwd, "relay-1", [...r.history(60 * MIN), r.peer("[OpenAGI supervisor] Ready to merge?", iso(20 * MIN)), mixed], NOW - 18 * MIN);
  const [again] = await listClaudeThreads(makeConfig(home), { now: NOW, isPidAlive: () => false });
  assert.equal(again.lastAgentFull, answer);
});

test("a workflow whose agents all hit the session limit makes the stopped session a session limit", async (t) => {
  const home = makeHome(t);
  const cwd = "/Users/x/Dev/openAGI";
  const limit = (name) => `[${name}] failed: You've hit your session limit · resets 2:50am (America/Los_Angeles)`;
  const write = (id, tail, mtimeAgo = 20 * MIN) => {
    const r = rowsFor(id, cwd);
    writeTranscript(home, cwd, id, [...r.history(120 * MIN), ...tail(r)], NOW - mtimeAgo);
  };
  // (a) The main agent still answers after the report (another model's cap): idle.
  write("replied", (r) => [r.prompt("build it", iso(60 * MIN)), r.tool("Workflow", "toolu_w", {}, iso(59 * MIN)),
    r.workflowReport("w1", [limit("build:app"), limit("build:core")], iso(30 * MIN)), r.text("The workflow failed on the session limit.", iso(29 * MIN))]);
  // (b) The report is the last row: the turn never ran, so it stalls.
  write("last", (r) => [r.prompt("build it", iso(60 * MIN)), r.tool("Workflow", "toolu_w", {}, iso(59 * MIN)),
    r.workflowReport("w1", [limit("verify")], iso(30 * MIN))]);
  // (c) The main agent reads the journal, then reports the cap: still limited.
  write("checked", (r) => [r.prompt("build it", iso(60 * MIN)), r.tool("Workflow", "toolu_w", {}, iso(59 * MIN)),
    r.workflowReport("w1", [limit("build")], iso(32 * MIN)), r.tool("Bash", "b1", { command: "cat journal.jsonl" }, iso(31 * MIN)),
    r.result("b1", "failed", iso(30 * MIN)), r.text("Every agent hit the session limit; I will resume after it resets.", iso(29 * MIN))]);
  // (d) A new workflow after the report moves on.
  write("relaunched", (r) => [r.prompt("build it", iso(60 * MIN)), r.workflowReport("w1", [limit("build")], iso(40 * MIN)),
    r.tool("Workflow", "toolu_w2", {}, iso(39 * MIN)), r.result("toolu_w2", "launched", iso(38 * MIN)), r.text("Relaunched; the session limit had reset.", iso(37 * MIN))]);
  // One agent finished, or a failure that is not a limit: nothing to wait for.
  write("partial", (r) => [r.prompt("build it", iso(60 * MIN)), r.workflowReport("w1", [limit("a")], iso(30 * MIN), { done: 1 }), r.text("Partly done.", iso(29 * MIN))]);
  write("mixed", (r) => [r.prompt("build it", iso(60 * MIN)), r.workflowReport("w1", [limit("a"), "[b] failed: tests are red"], iso(30 * MIN)), r.text("One broke.", iso(29 * MIN))]);
  // A later clean report, or a new prompt, clears it.
  write("cleared", (r) => [r.prompt("build it", iso(60 * MIN)), r.workflowReport("w1", [limit("a")], iso(40 * MIN)),
    r.workflowReport("w2", [], iso(30 * MIN), { done: 2 }), r.text("All built.", iso(29 * MIN))]);
  write("resumed", (r) => [r.prompt("build it", iso(60 * MIN)), r.workflowReport("w1", [limit("a")], iso(40 * MIN)),
    r.prompt("[OpenAGI supervisor] The limit reset; resume.", iso(32 * MIN), { promptSource: "system" }), r.text("Resumed and finished.", iso(29 * MIN))]);
  const threads = byId(await listClaudeThreads(makeConfig(home), { now: NOW, peers: new Map() }));
  for (const id of ["replied", "last", "checked"]) {
    const error = threads[id].error;
    assert.equal(error?.kind, "session-limit", id);
    assert.ok(Date.parse(error.resetAt) > Date.parse(iso(30 * MIN)), `${id}: reset after the report`);
    assert.match(error.text, /hit your session limit/);
  }
  assert.equal(threads.replied.agentStatus, "idle");
  assert.equal(threads.last.agentStatus, "stalled");
  for (const id of ["partial", "mixed", "cleared", "resumed", "relaunched"]) assert.equal(threads[id].error, null, id);
});


test("peer and system resumes and real work clear stale workflow limits", async (t) => {
  const home = makeHome(t);
  const cwd = "/work/app";
  const failure = "[build] failed: You've hit your session limit · resets 2:50am (America/Los_Angeles)";
  const tails = {
    peer: (r) => [r.peer("[OpenAGI supervisor] Continue after reset.", iso(20 * MIN)), r.text("Finished.", iso(19 * MIN))],
    system: (r) => [r.prompt("System wrapper\n[OpenAGI supervisor] Continue.", iso(20 * MIN), { promptSource: "system", turnOrigin: "system" }), r.text("Finished.", iso(19 * MIN))],
    worked: (r) => [r.tool("Bash", "b1", { command: "echo done" }, iso(20 * MIN)), r.result("b1", "done", iso(19 * MIN)), r.text("Pushed the PR.", iso(18 * MIN))],
    finished: (r) => [r.text("Completed inline and pushed the PR.", iso(20 * MIN))]
  };
  for (const [id, tail] of Object.entries(tails)) {
    const r = rowsFor(id, cwd);
    writeTranscript(home, cwd, id, [...r.history(120 * MIN), r.workflowReport("w1", [failure], iso(30 * MIN)), ...tail(r)], NOW - 18 * MIN);
  }
  const threads = byId(await listClaudeThreads(makeConfig(home), { now: NOW, peers: new Map() }));
  for (const id of Object.keys(tails)) assert.equal(threads[id].error, null, id);
  assert.equal(threads.peer.meta.lastSupervisorAt, iso(20 * MIN));
  assert.equal(threads.system.meta.lastSupervisorAt, iso(20 * MIN));
});

test("marks Paseo-owned Claude transcripts (respawn prompt or mcp__paseo) so mergeThreads excludes them", async (t) => {
  const home = makeHome(t);
  const cwd = "/work/app";
  const rRespawn = rowsFor("paseo-respawn", cwd);
  writeTranscript(home, cwd, "paseo-respawn", [
    rRespawn.prompt('[OpenAGI supervisor] Continuing sleeping session "PR #472" on claude/claude-opus-5-5: fix CI.', iso(20 * MIN)),
    rRespawn.text("Working on it.", iso(19 * MIN))
  ], NOW - 18 * MIN);
  const rMcp = rowsFor("paseo-mcp", cwd);
  writeTranscript(home, cwd, "paseo-mcp", [
    rMcp.prompt("Check the status", iso(20 * MIN)),
    rMcp.tool("mcp__paseo__list_agents", "t1", {}, iso(19 * MIN)),
    rMcp.result("t1", "[]", iso(18 * MIN))
  ], NOW - 17 * MIN);
  const rPlain = rowsFor("plain-cli", cwd);
  writeTranscript(home, cwd, "plain-cli", [
    rPlain.prompt("Normal standalone Claude CLI turn", iso(20 * MIN)),
    rPlain.text("Done.", iso(19 * MIN))
  ], NOW - 16 * MIN);

  const threads = byId(await listClaudeThreads(makeConfig(home), { now: NOW, peers: new Map() }));
  assert.equal(threads["paseo-respawn"].meta.paseoOwned, true);
  assert.equal(threads["paseo-mcp"].meta.paseoOwned, true);
  assert.equal(threads["plain-cli"].meta.paseoOwned, undefined);
});
