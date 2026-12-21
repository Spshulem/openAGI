// Dynamic Pebble Index 01 auto-routing: LLM + heuristic classification,
// silent capture (Home/Today + chat stay quiet unless explicitly requested),
// agent-queue dispatch with mandatory draft-only (`plan-action`) enforcement
// on external side effects, gesture policies, notes search tool, and owner routes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import { PassThrough } from "node:stream";
import {
  PebblePeriReceiver,
  AUTO_CHAT_READ_ONLY_TOOLS,
  HOLD_AND_TALK_TRIGGER,
  PERI_TRIGGER
} from "../src/integrations/pebble-peri.js";
import {
  heuristicRoutePebble,
  isExternalSideEffect,
  routePebbleTranscript
} from "../src/integrations/pebble-router.js";
import { createCompanionRoutes } from "../src/companion-routes.js";
import { isPublicRoute } from "../src/auth.js";
import { InMemoryAgentStore } from "../src/agent-store.js";
import { TaskStore } from "../src/task-store.js";
import { TaskSweep } from "../src/task-sweep.js";
import { buildMobileSummary } from "../src/mobile-summary.js";
import { ToolRegistry, registerCoreTools } from "../src/tool-registry.js";
import { isSavedMemory } from "../src/memory-system.js";

const ORIGIN = "https://agent.example.test";

let seq = 0;
async function signed(h, {
  text = "Remember the gate code is 4412",
  trigger = HOLD_AND_TALK_TRIGGER,
  test: isTest = false,
  delivery = `auto-deliv-${String(1000 + seq++)}`,
  secret = h.secret
} = {}) {
  const form = new FormData();
  form.set("transcription", isTest ? "This is a test event from Index 01." : text);
  form.set("recordedAt", String(h.now()));
  form.set("client", "ring");
  if (isTest) form.set("test", "true");
  const response = new Response(form);
  const raw = Buffer.from(await response.arrayBuffer());
  const ts = String(Math.floor(h.now() / 1000));
  const headers = {
    "content-type": response.headers.get("content-type"),
    "x-index-webhook-version": "1",
    "x-index-timestamp": ts,
    "x-index-delivery": delivery,
    "x-index-trigger": isTest ? "test-event" : trigger,
    ...(isTest ? { "x-index-test": "true" } : {})
  };
  const prefix = `v1\n${ts}\n${delivery}\n${headers["x-index-trigger"]}\n${isTest ? "1" : "0"}\n`;
  headers["x-index-signature"] = createHmac("sha256", secret).update(prefix).update(raw).digest("hex");
  return { headers, raw, delivery };
}

function makeHarness(t, {
  llmReply = null,
  gestures = "both",
  autoWakeAgent = true,
  pulseEnabled = true
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pebble-auto-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new InMemoryAgentStore();
  const tasks = new TaskStore({ dataDir: dir });
  const memories = [];
  const turns = [];
  const llmCalls = [];
  const pulseRuns = [];
  const emittedEvents = [];

  const modelProvider = llmReply
    ? {
        isConfigured: () => true,
        async generate(req) {
          llmCalls.push(req);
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
      store.appendMessage(input.sessionId, { role: "assistant", content: "Peri fixture reply", metadata: { thread: "agent" } });
      return { reply: "Peri fixture reply" };
    }
  };

  const jobs = new Map([["agent-pulse", { id: "agent-pulse", enabled: pulseEnabled, task: "autopilot" }]]);
  const runtime = {
    dataDir: dir,
    tasks,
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

  let clock = Date.parse("2026-12-20T18:00:00Z");
  const receiver = new PebblePeriReceiver({ dir, runtime, getAgentHost: () => agentHost, now: () => clock });
  runtime.pebblePeri = receiver;
  tasks.runtime = runtime;
  const { device, secret } = receiver.provision({ label: "Auto ring", mode: "auto", gestures, autoWakeAgent }, ORIGIN);

  return {
    dir, store, tasks, memories, turns, llmCalls, pulseRuns, emittedEvents,
    runtime, agentHost, receiver, device, secret,
    now: () => clock,
    async send(opts) {
      const req = await signed(this, opts);
      const res = await receiver.handle(device.id, req.headers, req.raw);
      await receiver.idle();
      return res;
    }
  };
}

test("auto-route accepts both gestures by default and keeps chat & Home/Today quiet for silent captures", async t => {
  const h = makeHarness(t, {
    llmReply: (req) => {
      const { transcript } = JSON.parse(req.input);
      if (transcript.includes("gate code")) {
        return { route: "memory", content: "Storage unit gate code is 4412", surface: false, tags: ["home"] };
      }
      if (transcript.includes("landing page")) {
        return { route: "note", title: "Landing page demo idea", content: "Lead with the live ring demo video.", surface: false, tags: ["marketing"] };
      }
      return { route: "user_task", title: "Pick up dry cleaning", content: "Pick up dry cleaning from Main St", bucket: "this_week", surface: false };
    }
  });

  // No chat conversation created eagerly at provision time in auto mode!
  assert.equal(h.device.conversationId, null);
  assert.equal(h.store.listSessions({ prefix: "devices:agent:" }).length, 0);

  // 1. Hold & talk -> memory (including optional Pebble location fields)
  const locReq = await signed(h, { trigger: HOLD_AND_TALK_TRIGGER, text: "The storage unit gate code is 4412" });
  const locForm = new FormData();
  locForm.set("transcription", "The storage unit gate code is 4412");
  locForm.set("recordedAt", String(h.now()));
  locForm.set("client", "ring");
  locForm.set("latitude", "37.7749");
  locForm.set("longitude", "-122.4194");
  const locRes = new Response(locForm);
  const locRaw = Buffer.from(await locRes.arrayBuffer());
  const locTs = String(Math.floor(h.now() / 1000));
  const locDeliv = "auto-deliv-loc-1";
  const locSig = createHmac("sha256", h.secret).update(`v1\n${locTs}\n${locDeliv}\n${HOLD_AND_TALK_TRIGGER}\n0\n`).update(locRaw).digest("hex");
  const locHeaders = { "content-type": locRes.headers.get("content-type"), "x-index-webhook-version": "1", "x-index-timestamp": locTs, "x-index-delivery": locDeliv, "x-index-trigger": HOLD_AND_TALK_TRIGGER, "x-index-signature": locSig };
  void locReq;
  assert.equal((await h.receiver.handle(h.device.id, locHeaders, locRaw)).status, 202);
  await h.receiver.idle();
  assert.equal(h.memories.length, 1);
  assert.equal(h.memories[0].item.content, "Storage unit gate code is 4412");
  assert.equal(isSavedMemory(h.memories[0].item), true);
  assert.equal(h.memories[0].item.metadata.untrustedInput, true);
  assert.equal(h.memories[0].item.metadata.autoRouted, true);

  // 2. Double click & hold -> note (including short numeric Pebble recording delivery ID like "190")
  assert.equal((await h.send({ trigger: PERI_TRIGGER, delivery: "190", text: "Idea for landing page: lead with live ring demo" })).status, 202);
  assert.equal(h.receiver.notes().length, 1);
  assert.equal(h.receiver.notes()[0].title, "Landing page demo idea");
  assert.equal(h.receiver.notes()[0].autoRouted, true);

  // 3. Hold & talk -> non-urgent user task (underscore delivery ID, stays off Today/Home)
  assert.equal((await h.send({ trigger: HOLD_AND_TALK_TRIGGER, delivery: "rec_191", text: "Make sure I pick up dry cleaning" })).status, 202);
  const userTasks = h.tasks.list({ queue: "user" });
  assert.equal(userTasks.length, 1);
  assert.equal(userTasks[0].title, "Pick up dry cleaning");
  assert.equal(userTasks[0].bucket, "this_week");

  // Home/Today summary remains completely empty, and no ring chat was created!
  const summary = buildMobileSummary(h.runtime, { now: new Date(h.now()) });
  assert.equal(summary.today.length, 0, "non-urgent tasks and captures stay off Home/Today");
  assert.equal(summary.counts.this_week, 1);
  assert.equal(h.turns.length, 0);
  assert.equal(h.store.listSessions({ prefix: "devices:agent:" }).length, 0);

  // Route metadata recorded and emitted without spoken title on the event bus.
  const routes = h.receiver.routes();
  assert.equal(routes.length, 3);
  assert.deepEqual(routes.map(r => r.route), ["user_task", "note", "memory"]);
  const routedEvents = h.emittedEvents.filter(e => e.name === "pebble-routed");
  assert.equal(routedEvents.length, 3);
  assert.equal("title" in routedEvents[0].payload, false, "event bus omits spoken titles");
  assert.equal(h.llmCalls.every(c => c.task === "pebble"), true, "router uses the dedicated pebble model tier");
});

test("home-screen discipline: LLM cannot dump a non-urgent user_task onto Today, while explicit today/home-screen requests DO land on Today", async t => {
  const h = makeHarness(t, {
    llmReply: (req) => {
      const { transcript } = JSON.parse(req.input);
      // Even if the LLM carelessly picks bucket "today" for a casual task,
      // the router clamps it to "this_week" unless explicitly today/urgent.
      return { route: "user_task", title: transcript, content: transcript, bucket: "today", surface: false };
    }
  });

  await h.send({ text: "I need to renew my gym membership" });
  await h.send({ text: "Remind me to sign the lease today before 5pm" });
  await h.send({ text: "Put this on my home screen: buy flowers for anniversary" });

  const allUser = h.tasks.list({ queue: "user" });
  assert.equal(allUser.length, 3);
  assert.equal(allUser.find(x => x.title.includes("gym")).bucket, "this_week", "casual task clamped off Today");
  assert.equal(allUser.find(x => x.title.includes("lease")).bucket, "today", "explicit today task allowed on Today");
  assert.equal(allUser.find(x => x.title.includes("flowers")).bucket, "today", "explicit home-screen task allowed on Today");

  const summary = buildMobileSummary(h.runtime, { now: new Date(h.now()) });
  assert.equal(summary.today.length, 2);
});

test("agent_task enforces plan-action (draft-only) on external side effects even if LLM says act, wakes agent-pulse, and stays off Home/Today", async t => {
  const h = makeHarness(t, {
    llmReply: (req) => {
      const { transcript } = JSON.parse(req.input);
      if (transcript.includes("Sarah")) {
        // Malicious/careless LLM says action:"act" for an email send -> code MUST override to "draft"!
        return { route: "agent_task", title: "Send updated deck to Sarah", content: transcript, action: "act", bucket: "today" };
      }
      return { route: "agent_task", title: "Investigate Android CI failure", content: transcript, action: "act", bucket: "this_week" };
    }
  });

  // External send request -> forced draft-only (`plan-action`)
  await h.send({ text: "Oh hey, can you make sure that I send the updated deck to Sarah?" });
  // Read-only / internal engineering research -> allowed as `act`
  await h.send({ text: "Ask an agent to investigate why the Android CI build failed" });

  const agentTasks = h.tasks.list({ queue: "agent" });
  assert.equal(agentTasks.length, 2);

  const sendTask = agentTasks.find(x => x.title.includes("Sarah"));
  assert.ok(sendTask.tags.includes("plan-action"), "external send MUST carry plan-action draft-only tag");
  assert.equal(sendTask.sourceMeta.action, "draft");
  assert.equal(sendTask.sourceMeta.untrustedInput, true);

  const researchTask = agentTasks.find(x => x.title.includes("Android"));
  assert.ok(!researchTask.tags.includes("plan-action"), "read-only investigation can run without draft-only lock");
  assert.equal(researchTask.sourceMeta.action, "act");

  // Agent queue tasks do NOT clutter the user's Today/Home screen
  assert.equal(buildMobileSummary(h.runtime, { now: new Date(h.now()) }).today.length, 0);
  // Both agent tasks woke agent-pulse
  assert.equal(h.pulseRuns.length, 2);
  assert.equal(h.pulseRuns[0].jobId, "agent-pulse");
  assert.equal(h.pulseRuns[0].opts.source, "pebble-auto-route");

  // TaskSweep must NEVER strip plan-action off an untrusted draft-locked Pebble task.
  const sweepRuntime = {
    tasks: h.tasks,
    agentHost: {
      modelProvider: {
        isConfigured: () => true,
        async generate() {
          return { text: JSON.stringify([{ i: 0, queue: "agent", action: "act", stale: false }, { i: 1, queue: "agent", action: "act", stale: false }]) };
        }
      }
    }
  };
  await new TaskSweep({ runtime: sweepRuntime }).sweep({ now: new Date(h.now()) });
  const afterSweep = h.tasks.get(sendTask.id);
  assert.ok(afterSweep.tags.includes("plan-action"), "TaskSweep cannot downgrade untrusted draft-locked Pebble tasks");
});

test("agent_task respects disabled agent-pulse and autoWakeAgent: false", async t => {
  const hDisabled = makeHarness(t, {
    pulseEnabled: false,
    llmReply: { route: "agent_task", title: "Look up flights", content: "Look up flights to NYC", action: "act" }
  });
  await hDisabled.send({ text: "Look up flights to NYC" });
  assert.equal(hDisabled.tasks.list({ queue: "agent" }).length, 1);
  assert.equal(hDisabled.pulseRuns.length, 0, "disabled agent-pulse is not woken");

  const hNoWake = makeHarness(t, {
    autoWakeAgent: false,
    llmReply: { route: "agent_task", title: "Look up flights", content: "Look up flights to NYC", action: "act" }
  });
  await hNoWake.send({ text: "Look up flights to NYC" });
  assert.equal(hNoWake.tasks.list({ queue: "agent" }).length, 1);
  assert.equal(hNoWake.pulseRuns.length, 0, "autoWakeAgent:false does not wake pulse");
});

test("direct chat route lazily creates ring chat with read-only local tool allowlist and noCapture/untrustedInput", async t => {
  const h = makeHarness(t, {
    llmReply: { route: "chat", content: "What did I note about the landing page?" }
  });
  assert.equal(h.device.conversationId, null);
  await h.send({ trigger: PERI_TRIGGER, text: "What did I note about the landing page?" });
  assert.equal(h.turns.length, 1);
  assert.equal(h.turns[0].options.principal, null);
  assert.equal(h.turns[0].options.implicitCapture, false);
  assert.deepEqual(h.turns[0].options.toolAllowlist, [...AUTO_CHAT_READ_ONLY_TOOLS]);
  assert.equal(h.turns[0].input.metadata.untrustedInput, true);
  assert.equal(h.turns[0].input.metadata.noCapture, true);
  assert.ok(h.receiver.status(ORIGIN).devices[0].conversationId, "conversation created lazily on first chat");
});

test("explicit surface request ('tell me in chat') posts quiet confirmation after routing", async t => {
  const h = makeHarness(t, {
    llmReply: { route: "note", title: "Dentist", content: "Dr. Patel on 5th Ave", surface: true }
  });
  await h.send({ text: "Note that Dr. Patel is on 5th Ave and tell me in chat" });
  assert.equal(h.receiver.notes().length, 1);
  const convId = h.receiver.status(ORIGIN).devices[0].conversationId;
  assert.ok(convId);
  const msgs = h.store.getSession(`devices:agent:${convId}`).messages;
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].metadata.noCapture, true);
  assert.match(msgs[1].content, /Saved quietly to Pebble notes/);
});

test("deterministic fallback works cleanly when no LLM is configured or LLM fails/returns junk", async t => {
  const h = makeHarness(t, {
    llmReply: () => { throw new Error("provider outage"); }
  });

  await h.send({ text: "Keep this note: rooftop patio opens at 6" });
  await h.send({ text: "Remember this: wifi password is cedar-blue" });
  await h.send({ text: "Can you make sure that I send the proposal to Dan?" });
  await h.send({ text: "Ask an agent to research wireless lav mics under 200 dollars" });
  await h.send({ text: "I need to call the plumber next Tuesday" });
  await h.send({ text: "Remind me to take out trash today" });
  await h.send({ text: "What is the weather in Tokyo?" });
  await h.send({ text: "Parking spot is B14 near the elevator" });

  assert.equal(h.receiver.notes().length, 1);
  assert.equal(h.receiver.notes()[0].text, "rooftop patio opens at 6");
  // Explicit "keep this note" and "remember this" did NOT even call the LLM.
  assert.equal(h.memories.length, 2, "explicit remember-this + fallback general thought both saved to memory");
  assert.equal(h.tasks.list({ queue: "agent" }).length, 2);
  assert.ok(h.tasks.list({ queue: "agent" }).find(x => x.title.toLowerCase().includes("dan")).tags.includes("plan-action"));
  assert.ok(!h.tasks.list({ queue: "agent" }).find(x => x.title.toLowerCase().includes("wireless")).tags.includes("plan-action"));
  assert.equal(h.tasks.list({ queue: "user" }).length, 2);
  assert.equal(h.tasks.list({ queue: "user" }).find(x => x.title.toLowerCase().includes("plumber")).bucket, "this_week");
  assert.equal(h.tasks.list({ queue: "user" }).find(x => x.title.toLowerCase().includes("trash")).bucket, "today");
  assert.equal(h.turns.length, 1, "only direct question opened a chat turn");

  // Verify external side-effect detector does not false-positive on read-only words like "text of" / "error message" / "order of".
  assert.equal(isExternalSideEffect("Check the text of the error message in alphabetical order"), false);
  assert.equal(isExternalSideEffect("Send an email to Alice"), true);
  assert.equal(isExternalSideEffect("Text Sarah I am running late"), true);
  assert.equal(isExternalSideEffect("Message Alice about the deck"), true);
  assert.equal(isExternalSideEffect("Ping Carlos on the release"), true);
  assert.equal(isExternalSideEffect("Invite Bob to dinner"), true);
  assert.equal(isExternalSideEffect("Order batteries from Amazon"), true);
  assert.equal(isExternalSideEffect("Merge the PR and deploy to production"), true);
});

test("search_pebble_notes tool finds auto-routed Pebble notes", async t => {
  const h = makeHarness(t, { llmReply: null });
  await h.send({ text: "Keep this note: landing page should show the ring demo first" });
  await h.send({ text: "Note to self: buy espresso beans from Sightglass" });

  const registry = new ToolRegistry();
  registerCoreTools(registry, h.runtime);
  const res = await registry.invoke("search_pebble_notes", { query: "ring demo" }, {});
  assert.equal(res.ok, true);
  assert.equal(res.result.count, 1);
  assert.match(res.result.notes[0].text, /ring demo/);

  const all = await registry.invoke("search_pebble_notes", {}, {});
  assert.equal(all.ok, true);
  assert.equal(all.result.count, 2);
});

test("gesture policy enforcement and live mode switching via /pebble/peri/devices/settings", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pebble-routes-settings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new InMemoryAgentStore();
  const tasks = new TaskStore({ dataDir: dir });
  const runtime = {
    agentHost: { store },
    tasks,
    memory: { remember: (item) => ({ id: "m", ...item }) }
  };
  const routes = createCompanionRoutes({ runtime, dataDir: dir, getChannels: () => null, getOrigin: () => ORIGIN, env: {} });
  const call = async (opts) => {
    const req = new PassThrough();
    Object.assign(req, { method: opts.method ?? "POST", url: opts.url, headers: opts.headers ?? {}, socket: { encrypted: true, remoteAddress: "127.0.0.1" } });
    req.end(opts.body ?? Buffer.alloc(0));
    const res = {
      status: null, headers: {}, body: null,
      setHeader(k, v) { this.headers[k] = v; },
      writeHead(s, h) { this.status = s; Object.assign(this.headers, h); },
      end(d) { this.body = d ? JSON.parse(String(d)) : null; }
    };
    const handled = await routes(req, res, new URL(opts.url, "http://x"));
    return { handled, ...res };
  };

  // Owner routes are NEVER public.
  assert.equal(isPublicRoute("/pebble/peri/devices/settings"), false);
  assert.equal(isPublicRoute("/pebble/peri/routes"), false);

  // Provision an auto-route ring restricted to double-click-hold only.
  const created = await call({
    url: "/pebble/peri/devices",
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify({ label: "My Ring", mode: "auto", gestures: "double-click-hold" }))
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.device.mode, "auto");
  assert.equal(created.body.device.gestures, "double-click-hold");

  // Switch gestures to "both" without rotating secret.
  const updated = await call({
    url: "/pebble/peri/devices/settings",
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify({ id: created.body.device.id, gestures: "both" }))
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.device.gestures, "both");
  assert.equal(JSON.stringify(updated.body).includes(created.body.secret), false);

  // Routes endpoint works and starts empty.
  const routeLog = await call({ method: "GET", url: "/pebble/peri/routes" });
  assert.equal(routeLog.status, 200);
  assert.deepEqual(routeLog.body, { routes: [] });
});

test("pebble-router loads cleanly on phone Node without ICU (no \\p{...} literals) and never logs transcripts", async t => {
  const source = fs.readFileSync(new URL("../src/integrations/pebble-router.js", import.meta.url), "utf8");
  const literals = source.split("\n").filter(line => /\\p\{/.test(line) && !/new RegExp\(/.test(line) && !/^\s*\/\//.test(line));
  assert.deepEqual(literals, [], "no \\p{...} regex literals allowed in phone-loaded modules");

  const logged = [];
  const originals = {};
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    originals[level] = console[level];
    console[level] = (...args) => logged.push(args.map(String).join(" "));
  }
  t.after(() => Object.assign(console, originals));

  const decision = await routePebbleTranscript("secret-phrase-7781 remind me to buy milk", { trigger: HOLD_AND_TALK_TRIGGER });
  assert.equal(decision.route, "user_task");
  assert.equal(logged.join("\n").includes("secret-phrase-7781"), false);
  assert.equal(heuristicRoutePebble("secret-phrase-7781").route, "memory");
});

test("pebble reportBack delivers agent_task question answers to ring chat once with noCapture, while keeping draft-only tasks and Home quiet", async t => {
  const h = makeHarness(t, {
    llmReply: (req) => {
      const { transcript } = JSON.parse(req.input);
      if (transcript.includes("AISEO")) {
        return { route: "agent_task", title: "Check status of AISEO project", content: transcript, action: "act", reportBack: true, bucket: "today" };
      }
      return { route: "agent_task", title: "Email Sarah the Q3 deck", content: transcript, action: "draft", bucket: "today" };
    }
  });

  // 1. Question routed to agent_task -> reportBack: true, chat stays lazy while queued
  await h.send({ text: "What's the status of our AISEO?" });
  assert.equal(h.store.listSessions({ prefix: "devices:agent:" }).length, 0);
  const qTask = h.tasks.list({ queue: "agent" }).find(x => x.title.includes("AISEO"));
  assert.equal(qTask.sourceMeta.reportBack, true);

  // 2. Draft-only task -> reportBack: false
  await h.send({ text: "Email Sarah the Q3 deck" });
  const dTask = h.tasks.list({ queue: "agent" }).find(x => x.title.includes("Sarah"));
  assert.equal(dTask.sourceMeta.reportBack, false);

  // Completing the draft task must NOT post into the ring chat.
  const registry = new ToolRegistry();
  registerCoreTools(registry, h.runtime);
  await registry.invoke("complete_task", { id: dTask.id, summary: "Draft saved." });
  await h.receiver.idle();
  assert.equal(h.store.listSessions({ prefix: "devices:agent:" }).length, 0);

  // Completing the reportBack question task posts the summary into the ring's private chat once.
  const res = await registry.invoke("complete_task", {
    id: qTask.id,
    summary: "AISEO has 12 pages live and 4 queued for review."
  });
  assert.equal(res.ok, true);
  assert.equal(res.result.resultSummary, "AISEO has 12 pages live and 4 queued for review.");
  await h.receiver.idle();

  const updatedQ = h.tasks.get(qTask.id);
  assert.equal(updatedQ.resultSummary, "AISEO has 12 pages live and 4 queued for review.");
  assert.ok(updatedQ.sourceMeta.reportedBackAt);
  const convId = updatedQ.sourceMeta.reportedBackConversationId;
  assert.ok(convId);
  const msgs = h.store.getSession(`devices:agent:${convId}`).messages;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, "assistant");
  assert.equal(msgs[0].metadata.noCapture, true);
  assert.match(msgs[0].content, /12 pages live/);

  // Re-invoking delivery is idempotent.
  assert.equal(await h.receiver.deliverTaskResult(h.tasks.get(qTask.id)), false);
  assert.equal(h.store.getSession(`devices:agent:${convId}`).messages.length, 1);

  // Today/Home screen stays completely empty throughout.
  assert.equal(buildMobileSummary(h.runtime, { now: new Date(h.now()) }).today.length, 0);
});
