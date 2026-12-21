// Generic text-intake auto-router (`POST /intake`) + `resultSummary` & `reportBack`
// completion delivery tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { TextIntakeRouter } from "../src/integrations/text-intake.js";
import { createCompanionRoutes } from "../src/companion-routes.js";
import { checkAuth, checkOrigin, isPublicRoute } from "../src/auth.js";
import { InMemoryAgentStore } from "../src/agent-store.js";
import { TaskStore } from "../src/task-store.js";
import { TaskSweep } from "../src/task-sweep.js";
import { buildMobileSummary } from "../src/mobile-summary.js";
import { ToolRegistry, registerCoreTools, registerPebbleNotesTool } from "../src/tool-registry.js";
import { AbiRuntime } from "../src/abi-runtime.js";

function makeIntakeHarness(t, { llmReply = null, pulseEnabled = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "text-intake-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new InMemoryAgentStore();
  const memories = [];
  const turns = [];
  const pulseRuns = [];
  const emittedEvents = [];

  const modelProvider = llmReply
    ? {
        isConfigured: () => true,
        async generate(req) {
          const out = typeof llmReply === "function" ? await llmReply(req) : llmReply;
          return { text: typeof out === "string" ? out : JSON.stringify(out) };
        }
      }
    : null;

  const agentHost = {
    store,
    modelProvider,
    async handleMessage(input, options) {
      turns.push({ input, options });
      store.appendMessage(input.sessionId, { role: "user", content: input.text, metadata: input.metadata });
      const reply = `Reply to: ${input.text}`;
      store.appendMessage(input.sessionId, { role: "assistant", content: reply, metadata: { thread: "agent" } });
      return { reply };
    }
  };

  const jobs = new Map([["agent-pulse", { id: "agent-pulse", enabled: pulseEnabled, task: "autopilot" }]]);
  const runtime = {
    dataDir: dir,
    agentHost,
    memory: {
      remember(item, context) {
        const saved = { id: `mem-${memories.length + 1}`, ...item };
        memories.push({ item: saved, context });
        return saved;
      }
    },
    events: {
      emit(name, payload) { emittedEvents.push({ name, payload }); }
    },
    cron: {
      jobs,
      runJobNow(handler, jobId, opts) {
        pulseRuns.push({ jobId, opts });
        return { started: true, runId: `run-${pulseRuns.length}`, promise: Promise.resolve() };
      }
    },
    runJobTask: async () => ({ ok: true })
  };

  const tasks = new TaskStore({ dataDir: dir, runtime });
  runtime.tasks = tasks;

  let clock = Date.parse("2026-12-20T20:00:00Z");
  const intake = new TextIntakeRouter({
    dir: path.join(dir, "intake"),
    runtime,
    getAgentHost: () => agentHost,
    now: () => clock
  });
  runtime.textIntake = intake;

  return {
    dir, store, tasks, memories, turns, pulseRuns, emittedEvents,
    runtime, agentHost, intake,
    now: () => clock
  };
}

async function callCompanion(handler, { method = "POST", pathname = "/intake", headers = {}, body = null } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.url = pathname;
  req.headers = { host: "agent.example.test", ...headers };
  req.socket = { encrypted: true, remoteAddress: "127.0.0.1" };
  if (body !== null) {
    req.end(typeof body === "string" ? body : JSON.stringify(body));
  } else {
    req.end();
  }
  const chunks = [];
  const resHeaders = {};
  let statusCode = 0;
  const res = {
    setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
    writeHead(status, h = {}) {
      statusCode = status;
      for (const [k, v] of Object.entries(h)) resHeaders[k.toLowerCase()] = v;
    },
    end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); }
  };
  const handled = await handler(req, res, new URL(`https://agent.example.test${pathname}`));
  const raw = Buffer.concat(chunks).toString("utf8");
  return { handled, status: statusCode, headers: resHeaders, body: raw ? JSON.parse(raw) : null };
}

test("POST /intake is strictly owner-authenticated and CSRF-checked (never public)", () => {
  assert.equal(isPublicRoute("/intake"), false);
  assert.equal(isPublicRoute("/intake/routes"), false);
  assert.equal(isPublicRoute("/intake/notes"), false);

  const noAuth = checkAuth({ headers: {} }, new URL("https://agent.example.test/intake"), "secret-token");
  assert.equal(noAuth.ok, false);
  const bearerAuth = checkAuth(
    { headers: { authorization: "Bearer secret-token" } },
    new URL("https://agent.example.test/intake"),
    "secret-token"
  );
  assert.equal(bearerAuth.ok, true);

  const crossOrigin = checkOrigin({
    method: "POST",
    headers: { host: "agent.example.test", origin: "https://evil.example" }
  });
  assert.equal(crossOrigin.ok, false);
});

test("POST /intake routes all 5 lanes in sync mode, clamps non-urgent Today, locks external sends, and dedupes idempotencyKey", async (t) => {
  const h = makeIntakeHarness(t, {
    llmReply: (req) => {
      const { transcript } = JSON.parse(req.input);
      const lower = transcript.toLowerCase();
      if (lower.includes("wifi")) return { route: "memory", content: "Office guest wifi is cedar-99", surface: false };
      if (lower.includes("brainstorm")) return { route: "note", title: "Q1 launch brainstorm", content: "Ship video walkthrough first", surface: false };
      if (lower.includes("passport")) return { route: "user_task", title: "Renew passport", content: transcript, bucket: "today", surface: false };
      if (lower.includes("sarah")) return { route: "agent_task", title: "Send Q3 deck to Sarah", content: transcript, action: "act", bucket: "today" };
      if (lower.includes("aiseo")) return { route: "agent_task", title: "Check status of AISEO", content: transcript, action: "act", reportBack: true, bucket: "today" };
      return { route: "chat", content: transcript, surface: true };
    }
  });

  const handler = createCompanionRoutes({
    runtime: h.runtime,
    dataDir: h.dir,
    getChannels: () => ({ agentHost: h.agentHost }),
    getOrigin: () => "https://agent.example.test",
    textIntake: h.intake
  });

  // 1. Memory (silent)
  const rMem = await callCompanion(handler, {
    pathname: "/intake",
    body: { text: "The office guest wifi is cedar-99", source: "ios-shortcut", idempotencyKey: "sc-1" }
  });
  assert.equal(rMem.status, 200);
  assert.equal(rMem.body.route, "memory");
  assert.equal(rMem.body.surfaced, false);
  assert.equal(h.memories.length, 1);

  // Idempotent retry returns duplicate:true without creating a second memory.
  const rMemDup = await callCompanion(handler, {
    pathname: "/intake",
    body: { text: "The office guest wifi is cedar-99", source: "ios-shortcut", idempotencyKey: "sc-1" }
  });
  assert.equal(rMemDup.status, 200);
  assert.equal(rMemDup.body.duplicate, true);
  assert.equal(rMemDup.body.intakeId, rMem.body.intakeId);
  assert.equal(rMemDup.body.targetId, rMem.body.targetId);
  assert.equal(h.memories.length, 1);

  // 2. Note (silent, searchable via search_pebble_notes and GET /intake/notes)
  const rNote = await callCompanion(handler, {
    pathname: "/intake",
    body: { text: "Brainstorm for Q1 launch: ship video walkthrough first", source: "raycast" }
  });
  assert.equal(rNote.status, 200);
  assert.equal(rNote.body.route, "note");
  const rNotesList = await callCompanion(handler, { method: "GET", pathname: "/intake/notes?q=walkthrough" });
  assert.equal(rNotesList.status, 200);
  assert.equal(rNotesList.body.notes.length, 1);

  const registry = new ToolRegistry();
  registerPebbleNotesTool(registry, h.runtime);
  const searchRes = await registry.invoke("search_pebble_notes", { query: "walkthrough" });
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.result.count, 1);
  assert.equal(searchRes.result.notes[0].source, "raycast");

  // 3. Casual user_task: clamped off Today even though LLM returned bucket:"today"
  const rUser = await callCompanion(handler, {
    pathname: "/intake",
    body: { text: "Remind me to renew my passport", source: "cli" }
  });
  assert.equal(rUser.status, 200);
  assert.equal(rUser.body.route, "user_task");
  assert.equal(rUser.body.bucket, "this_week");
  assert.equal(buildMobileSummary(h.runtime, { now: new Date(h.now()) }).today.length, 0);

  // 4. External side-effect agent_task: forced draft-only (`plan-action`), reportBack false, protected from TaskSweep
  const rSend = await callCompanion(handler, {
    pathname: "/intake",
    body: { text: "Can you make sure we send the Q3 deck to Sarah?", source: "ios-shortcut" }
  });
  assert.equal(rSend.status, 200);
  assert.equal(rSend.body.route, "agent_task");
  assert.equal(rSend.body.action, "draft");
  assert.equal(rSend.body.reportBack, false);
  const sendTask = h.tasks.get(rSend.body.targetId);
  assert.ok(sendTask.tags.includes("plan-action"));

  await new TaskSweep({
    runtime: {
      tasks: h.tasks,
      agentHost: {
        modelProvider: {
          isConfigured: () => true,
          async generate() { return { text: JSON.stringify([{ i: 0, queue: "agent", action: "act", stale: false }]) }; }
        }
      }
    }
  }).sweep({ now: new Date(h.now()) });
  assert.ok(h.tasks.get(sendTask.id).tags.includes("plan-action"), "TaskSweep cannot strip plan-action from auto-routed draft task");

  // 5. Read-only question agent_task -> reportBack:true -> completion delivers answer to source chat once!
  const rQ = await callCompanion(handler, {
    pathname: "/intake",
    body: { text: "What's the status of our AISEO?", source: "ios-shortcut", sourceLabel: "iPhone Action Button" }
  });
  assert.equal(rQ.status, 200);
  assert.equal(rQ.body.route, "agent_task");
  assert.equal(rQ.body.action, "act");
  assert.equal(rQ.body.reportBack, true);
  assert.equal(h.pulseRuns.length, 2);
  assert.equal(h.pulseRuns[1].opts.source, "text-intake");
  assert.equal(h.store.listSessions({ prefix: "devices:agent:" }).length, 0, "no chat created while queued");

  const coreRegistry = new ToolRegistry();
  registerCoreTools(coreRegistry, h.runtime);
  const doneRes = await coreRegistry.invoke("complete_task", {
    id: rQ.body.targetId,
    summary: "AISEO published 14 pages this week; organic impressions are up 28%."
  });
  assert.equal(doneRes.ok, true);
  await h.intake.idle();

  const completedTask = h.tasks.get(rQ.body.targetId);
  assert.equal(completedTask.resultSummary, "AISEO published 14 pages this week; organic impressions are up 28%.");
  assert.ok(completedTask.sourceMeta.reportedBackAt);
  const convId = completedTask.sourceMeta.reportedBackConversationId;
  assert.ok(convId);
  const msgs = h.store.getSession(`devices:agent:${convId}`).messages;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, "assistant");
  assert.match(msgs[0].content, /Check status of AISEO/);
  assert.match(msgs[0].content, /organic impressions are up 28%/);

  // Calling deliverTaskResult again must be idempotent (no duplicate message).
  const secondDeliver = await h.intake.deliverTaskResult(h.tasks.get(rQ.body.targetId));
  assert.equal(secondDeliver, false);
  assert.equal(h.store.getSession(`devices:agent:${convId}`).messages.length, 1);

  // 6. Direct chat returns immediate reply in sync mode.
  const rChat = await callCompanion(handler, {
    pathname: "/intake",
    body: { text: "Did you get this?", source: "cli" }
  });
  assert.equal(rChat.status, 200);
  assert.equal(rChat.body.route, "chat");
  assert.equal(rChat.body.reply, "Reply to: Did you get this?");

  // 7. Route activity endpoint omits nothing unexpectedly, while event bus omits spoken titles.
  const rRoutes = await callCompanion(handler, { method: "GET", pathname: "/intake/routes" });
  assert.equal(rRoutes.status, 200);
  assert.equal(rRoutes.body.routes.length, 6);
  const routedEvent = h.emittedEvents.find((e) => e.name === "intake-routed");
  assert.ok(routedEvent);
  assert.equal("title" in routedEvent.payload, false, "event bus omits spoken titles");
});

test("POST /intake supports async mode (202), untrusted_device trust, explicit preferRoute safety, and strict validation", async (t) => {
  const h = makeIntakeHarness(t);
  const handler = createCompanionRoutes({
    runtime: h.runtime,
    dataDir: h.dir,
    getChannels: () => ({ agentHost: h.agentHost }),
    getOrigin: () => "https://agent.example.test",
    textIntake: h.intake
  });

  // Validation errors
  assert.equal((await callCompanion(handler, { body: { text: "   " } })).status, 422);
  assert.equal((await callCompanion(handler, { body: { text: "x".repeat(8001) } })).status, 413);
  assert.equal((await callCompanion(handler, { body: { text: "ok", mode: "bogus" } })).status, 400);
  assert.equal((await callCompanion(handler, { body: { text: "ok", trust: "root" } })).status, 400);
  assert.equal((await callCompanion(handler, { body: { text: "ok", replyTarget: { kind: "conversation", id: "../evil" } } })).status, 400);
  assert.equal((await callCompanion(handler, { method: "GET", pathname: "/intake" })).status, 405);

  // Async mode returns 202 immediately and dispatches in background with untrusted_device markers
  const asyncRes = await callCompanion(handler, {
    body: {
      text: "Send an email to Alex about tomorrow",
      source: "webhook-proxy",
      mode: "async",
      trust: "untrusted_device",
      preferRoute: "agent_task",
      idempotencyKey: "async-1"
    }
  });
  assert.equal(asyncRes.status, 202);
  assert.equal(asyncRes.body.accepted, true);
  assert.ok(asyncRes.body.intakeId);
  await h.intake.idle();

  const tasks = h.tasks.list({ queue: "agent" });
  assert.equal(tasks.length, 1);
  assert.ok(tasks[0].tags.includes("plan-action"), "preferRoute:agent_task still enforces draft-only on external send");
  assert.equal(tasks[0].sourceMeta.untrustedInput, true);
  assert.equal(tasks[0].sourceMeta.reportBack, false);
});

test("TaskStore persists resultSummary across snapshot and JSONL replay, and runAutopilot falls back to turn reply when complete_task omits summary", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-summary-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store1 = new TaskStore({ dataDir: dir });
  const created = store1.add({ title: "Research competitor pricing" }, { source: "cli", queue: "agent" });
  const completed = store1.complete(created.id, "agent", {
    byAgent: true,
    resultSummary: "Competitor A starts at $49/mo; Competitor B is usage-based."
  });
  assert.equal(completed.resultSummary, "Competitor A starts at $49/mo; Competitor B is usage-based.");

  // Reload from snapshot
  const fromSnap = new TaskStore({ dataDir: dir });
  assert.equal(fromSnap.get(created.id).resultSummary, "Competitor A starts at $49/mo; Competitor B is usage-based.");

  // Reload from JSONL replay (delete snapshot.json)
  fs.rmSync(path.join(dir, "tasks", "snapshot.json"));
  const fromJournal = new TaskStore({ dataDir: dir });
  assert.equal(fromJournal.get(created.id).resultSummary, "Competitor A starts at $49/mo; Competitor B is usage-based.");

  // Autopilot fallback: if agent calls complete_task WITHOUT summary, runAutopilot captures its reply text and delivers reportBack
  const h = makeIntakeHarness(t, {
    llmReply: { route: "agent_task", title: "Check AISEO rankings", content: "Check AISEO rankings", action: "act", reportBack: true }
  });
  const sub = await h.intake.submit({ text: "What are our AISEO rankings?", source: "cli" });
  const taskId = sub.body.targetId;

  const autoAgentHost = {
    store: h.store,
    async handleMessage() {
      // Simulate an autopilot model that completes the task WITHOUT passing `summary`
      h.tasks.complete(taskId, "agent", { byAgent: true });
      return { reply: "AISEO ranks #3 for 'ai meeting notes' and #5 for 'product insights'." };
    }
  };
  h.intake.getAgentHost = () => autoAgentHost;

  const fakeRuntime = {
    agentHost: autoAgentHost,
    tasks: h.tasks,
    textIntake: h.intake,
    pebblePeri: null
  };
  await AbiRuntime.prototype.runAutopilot.call(fakeRuntime, {
    id: "agent-pulse",
    name: "Agent autopilot",
    input: { prompt: "Drain queue", requireQueuedWork: true }
  });

  const finalTask = h.tasks.get(taskId);
  assert.equal(finalTask.resultSummary, "AISEO ranks #3 for 'ai meeting notes' and #5 for 'product insights'.");
  assert.ok(finalTask.sourceMeta.reportedBackAt);
  const convId = finalTask.sourceMeta.reportedBackConversationId;
  const msgs = h.store.getSession(`devices:agent:${convId}`).messages;
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].content, /ranks #3/);
});

test("phone runtime safety: text-intake.js and pebble-router.js contain no \\p{} regex literals", () => {
  for (const rel of ["src/integrations/text-intake.js", "src/integrations/pebble-router.js", "src/integrations/pebble-peri.js"]) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    const literals = src.match(/\/(?:\\.|[^/\\\n])+\/[a-z]*u[a-z]*/g) ?? [];
    for (const lit of literals) {
      assert.doesNotMatch(lit, /\\p\{/, `${rel} must not contain static \\p{} regex literal: ${lit}`);
    }
  }
});
