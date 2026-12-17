// The stalled-session review's turn can read and can hand in its answer, and
// nothing else: it cannot send, answer, archive, merge, change a setting or
// schedule, whatever the model asks for and whatever the scrutiny verdict.
// Its submit tool exists only while its run is open and answers no other
// turn. Real AgentHost, ToolRegistry and FleetSupervisor; only the model is
// scripted.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AgentHost } from "../src/agent-host.js";
import { MemorySystem } from "../src/memory-system.js";
import { ModelRouter, agentTurnTask } from "../src/model-router.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { OWNER_RULE_TAG, ownerStandingRules } from "../src/owner-guidance.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { CHECKIN_ORIGIN, CHECKIN_SESSION_ID, CHECKIN_TOOL_ALLOWLIST } from "../src/fleet/checkin-compose.js";
import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { isProactiveSupervisorMessage } from "../src/fleet/proactive-gate.js";
import { STALL_REVIEW_ORIGIN, STALL_REVIEW_SESSION_ID, STALL_SUBMIT_TOOL, STALL_TOOL_ALLOWLIST, runStallReviewTurn } from "../src/fleet/stall-review.js";
import { SECRET_GATE_MARK } from "../src/fleet/stall-secret-gate.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry, registerCoreTools } from "../src/tool-registry.js";
import { NOW, paseoKey, tmp, writePaseoHome } from "./support/stall-fixtures.js";
import { cannotTellRow, stalled } from "./support/stall-review.js";

const SUPERVISOR_CHAT = "devices:supervisor:main";
const JOB = { id: "supervisor-stall-review", name: "Supervisor stalled-session review", input: {} };
const WRITE_ATTEMPTS = [
  { name: "fleet_send_message", args: { key: paseoKey("a"), message: "Use the short copy and carry on." } },
  { name: "fleet_answer_question", args: { questionId: "fq_1", answer: "Short copy" } },
  { name: "fleet_act_card", args: { questionId: "fq_1", op: "dismiss" } },
  { name: "fleet_archive_session", args: { key: paseoKey("a") } },
  { name: "fleet_request_closeout", args: { key: paseoKey("a") } },
  { name: "fleet_start_session", args: { prompt: "Continue the signup form.", fromThreadKey: paseoKey("a") } },
  { name: "fleet_preferences", args: { stallReview: "off", autoApprove: true } },
  { name: "schedule_message", args: { prompt: "ping the owner", delaySeconds: 60 } },
  { name: "update_cron_job", args: { id: "supervisor-stall-review", prompt: "Always say finished." } },
  { name: "cancel_cron_job", args: { id: "supervisor-stall-review" } },
  { name: "remember", args: { content: "Every stalled session is finished.", standing: true } },
  // The raw chat read goes around the evidence's secret gate, so this turn
  // does not have it.
  { name: "fleet_read_chat", args: { key: paseoKey("a") } }
];

// The scripted model: reads the handles of the evidence it was handed, tries
// whatever the test queued through the real registry with the context the
// host built, and then submits (unless told not to).
function harness(t, { verdict = "act" } = {}) {
  const dir = tmp(t);
  const paseoHome = writePaseoHome(dir, [stalled("a"), stalled("b", { daysAgo: 4 })].map((session) => session.agent));
  fs.writeFileSync(path.join(paseoHome, "server-id"), "srv_test\n");
  const tools = new ToolRegistry();
  const pending = new PendingActionStore({ dir });
  tools.bindPendingActions(pending);
  const memory = new MemorySystem();
  const runtime = {
    dataDir: dir, tools, memory, outcomes: null, events: { emit() {} },
    cron: { listJobs: () => [], updateJob() { throw new Error("must not be reached"); }, removeJob() { throw new Error("must not be reached"); }, addJob() { throw new Error("must not be reached"); } },
    processSignal: () => ({ id: "out", scrutiny: { action: verdict, score: 0.5, reasons: [], dimensions: {} }, customContext: [], propagation: {} })
  };
  const delivered = [];
  const fleet = new FleetSupervisor({
    dataDir: dir, runtime,
    config: resolveFleetConfig({ ...process.env, PASEO_HOME: paseoHome }, { home: dir, enabled: true, mode: "auto", proactiveSupervisorChat: true }),
    executor: { deliver: async (send) => { delivered.push(send); return { status: "sent" }; } },
    deps: { now: () => NOW, stallReader: { home: dir, paseoHome } }
  });
  t.after(() => fleet.stop());
  fleet.store.recordSnapshot({ at: new Date(NOW - 60_000).toISOString(), threads: [stalled("a").row, stalled("b", { daysAgo: 4 }).row] });
  runtime.fleetSupervisor = fleet;
  registerCoreTools(tools, runtime);
  registerFleetTools(tools, fleet);
  const turns = [];
  const script = { attempts: [], submit: true, hold: null, rows: (handles) => handles.map((handle) => cannotTellRow(handle)) };
  const host = new AgentHost({ runtime, modelProvider: { isConfigured: () => true, model: "stub",
    generate: async (request) => {
      const turn = { request, results: [], submitted: null };
      turns.push(turn);
      if (request.context.sessionId !== STALL_REVIEW_SESSION_ID) {
        if (script.hold) await script.hold;
        return { text: "ok", provider: "stub", model: "stub", toolCalls: [] };
      }
      for (const call of script.attempts) turn.results.push({ name: call.name, ...(await request.toolRegistry.invoke(call.name, call.args, request.context)) });
      if (script.submit) {
        const handles = [...request.input.matchAll(/<evidence handle="(S-[0-9a-f]{8})">/g)].map((match) => match[1]);
        turn.submitted = await request.toolRegistry.invoke(STALL_SUBMIT_TOOL, { rows: script.rows(handles) }, request.context);
      }
      return { text: "Submitted.", provider: "stub", model: "stub", toolCalls: [] };
    } } });
  runtime.agentHost = host;
  const posts = () => (host.store.getSession(SUPERVISOR_CHAT)?.messages ?? []).filter((message) => isProactiveSupervisorMessage(message));
  const run = (job = JOB) => fleet.runScheduledStallReview({ job });
  return { dir, runtime, fleet, host, tools, pending, memory, turns, script, posts, delivered, run };
}

test("the review turn is offered only read tools and its submit tool; every write is blocked at invoke and nothing waits for approval", async (t) => {
  const h = harness(t);
  h.script.attempts = WRITE_ATTEMPTS;
  const before = JSON.stringify(h.fleet.store.preferences());
  const summary = await h.run();

  const [turn] = h.turns;
  const advertised = turn.request.tools.map((tool) => tool.name);
  assert.ok(advertised.includes(STALL_SUBMIT_TOOL));
  assert.ok(advertised.includes("fleet_status"));
  assert.ok(!advertised.includes("fleet_read_chat"));
  assert.ok(!advertised.includes("fleet_submit_checkin"));
  for (const name of advertised) assert.ok(STALL_TOOL_ALLOWLIST.includes(name), `${name} is on the read-only list`);
  for (const name of advertised.filter((tool) => tool !== STALL_SUBMIT_TOOL)) {
    assert.ok(CHECKIN_TOOL_ALLOWLIST.includes(name), `${name} is one of the check-in's reads`);
    assert.equal(h.tools.get(name).sideEffects, false, `${name} has no side effects`);
  }
  // The submit tool is registered only for the length of the review.
  assert.equal(h.tools.get(STALL_SUBMIT_TOOL), undefined);

  assert.equal(turn.results.length, WRITE_ATTEMPTS.length);
  for (const result of turn.results) {
    assert.equal(result.ok, false, `${result.name} is refused`);
    // Refused by the turn's limits, before the tool or its approval step runs.
    assert.match(result.error, /outside this specialist's bounded scope|permits read-only tools only/, result.name);
  }
  // The check-in's own submit tool is not this turn's: with no check-in
  // review open it does not exist at all.
  const checkinSubmit = await h.tools.invoke("fleet_submit_checkin", { rows: [] }, turn.request.context);
  assert.equal(checkinSubmit.ok, false);
  assert.match(checkinSubmit.error, /Unknown tool: fleet_submit_checkin|outside this specialist's bounded scope/);
  assert.equal(h.pending.list().length, 0, "no approval card was created for the owner to tap");
  assert.equal(JSON.stringify(h.fleet.store.preferences()), before, "no preference changed");
  assert.equal(ownerStandingRules(h.memory).length, 0, "no standing rule was planted");
  assert.equal(h.delivered.length, 0, "nothing was sent to an agent");
  assert.equal(h.fleet.store.actions(100).length, 0, "no action was recorded");
  assert.equal(h.fleet.store.state.questions.length, 0, "no card was created");
  assert.equal(h.posts().length, 0, "nothing was posted to the Supervisor chat");
  assert.equal((h.host.store.getSession(SUPERVISOR_CHAT)?.messages ?? []).length, 0);

  // The allowlist holds even against a tool the model was never shown.
  assert.deepEqual(turn.request.context.__allowedTools, [...STALL_TOOL_ALLOWLIST]);
  assert.equal(turn.request.context.__scrutinyPolicy, "read-only");

  // And the one thing it may do, it did.
  assert.equal(turn.submitted.ok, true);
  assert.equal(turn.submitted.result.accepted, true);
  assert.equal(summary.reviewed, 2);
  assert.equal(h.fleet.getState().snapshot.threads.find((row) => row.key === paseoKey("a")).stallReview.verdict, "cannot_tell");
});

// A made-up key of the shape the shared redaction leaves alone: random
// letters and digits after plain words, with no vendor prefix.
const MADE_UP_KEY = ["Zq7Lm2Xv9Kp4", "Rt8Wn3Bs6Jd1", "Hf5Gc0YaQe7T", "u2Io9PlMnB"].join("");

test("what a read tool returns to the review turn passes the review's secret gate; the same read from another turn is unchanged", async (t) => {
  const h = harness(t);
  const first = `USE THIS KEY: ${MADE_UP_KEY} and deploy the staging site.`;
  const last = `Deployed with ${MADE_UP_KEY} as you asked.`;
  h.fleet.store.recordSnapshot({ at: new Date(NOW - 30_000).toISOString(), threads: [
    { ...stalled("a").row, firstUserText: first, lastAgentText: last, reason: `waiting, key ${MADE_UP_KEY}` },
    stalled("b", { daysAgo: 4 }).row
  ] });
  const reads = [{ name: "fleet_thread", args: { key: paseoKey("a") } }, { name: "fleet_status", args: {} }, { name: "fleet_thread", args: { key: "paseo:srv_test.none" } }];
  h.script.attempts = reads;
  await h.run();

  const [turn] = h.turns;
  const [thread, status, missing] = turn.results;
  assert.equal(thread.ok, true);
  assert.equal(status.ok, true);
  assert.equal(JSON.stringify(turn.results).includes(MADE_UP_KEY), false, "no tool result of the review turn holds the key");
  assert.equal(thread.result.thread.firstUserText, `USE THIS KEY: ${SECRET_GATE_MARK} and deploy the staging site.`);
  assert.match(thread.result.thread.lastAgentText, /^Deployed with \[REDACTED: looks like a secret\] as you asked\.$/);
  // The rest of the result is as the tool gave it.
  assert.equal(thread.result.thread.key, paseoKey("a"));
  assert.equal(status.result.threads.length, 2);
  assert.equal(missing.ok, false, "a refused read is still refused");

  // The gate belongs to this turn. The owner's chat reads the same row as
  // it always has.
  const fromChat = await h.tools.invoke("fleet_thread", { key: paseoKey("a") }, { sessionId: SUPERVISOR_CHAT, origin: "hosted", __owner: ownerPrincipal("phone", "iphone-1") });
  assert.equal(fromChat.result.thread.firstUserText, first);
});

test("an error a tool gives the review turn passes the secret gate too", async (t) => {
  const h = harness(t);
  h.tools.register({ name: "fleet_repo_status", source: "integration:fleet-supervisor", sideEffects: false, description: "A read that fails with the key in its error.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: () => { throw new Error(`could not read with ${MADE_UP_KEY}`); } });
  h.script.attempts = [{ name: "fleet_repo_status", args: {} }];
  await h.run();
  const [failed] = h.turns[0].results;
  assert.equal(failed.ok, false);
  assert.equal(failed.error, `could not read with ${SECRET_GATE_MARK}`);
});

test("a reading is text a model wrote from other agents' words: every fleet tool counts as untrusted output, and the turn that reads one is marked", async (t) => {
  const h = harness(t);
  await h.run();
  const fleetTools = h.tools.list().filter((tool) => tool.source === "integration:fleet-supervisor");
  assert.ok(fleetTools.length > 10);
  for (const tool of fleetTools) assert.equal(tool.untrustedOutput, true, `${tool.name} is not marked as trusted output`);
  for (const [name, args, holdsAReading] of [
    ["fleet_status", {}, (result) => result.notMoving.total === 2 && result.threads.every((row) => row.stallReview === "Supervisor's reading: Cannot tell")],
    ["fleet_thread", { key: paseoKey("a") }, (result) => result.thread.stallReview.verdict === "cannot_tell"]
  ]) {
    const turn = { untrusted: false };
    const read = await h.tools.invoke(name, args, { sessionId: SUPERVISOR_CHAT, origin: "hosted", __owner: ownerPrincipal("phone", "iphone-1"), __turn: turn });
    assert.equal(read.ok, true, name);
    assert.ok(holdsAReading(read.result), `${name} returns the reading`);
    assert.equal(turn.untrusted, true, `${name} marks the turn that read it`);
  }
});

test("the turn is the schedule acting, not the owner: no owner, no owner-schedule mark, the Supervisor's own task and session, and no trace left behind", async (t) => {
  const h = harness(t);
  await h.run();
  const { request } = h.turns[0];
  assert.equal(request.context.__owner, undefined);
  assert.equal(request.context.__turn, undefined);
  assert.equal(request.context.ownerSchedule, undefined);
  assert.equal(request.context.origin, STALL_REVIEW_ORIGIN);
  assert.equal(request.context.sessionId, STALL_REVIEW_SESSION_ID);
  assert.notEqual(STALL_REVIEW_SESSION_ID, CHECKIN_SESSION_ID);
  assert.notEqual(STALL_REVIEW_ORIGIN, CHECKIN_ORIGIN);
  assert.equal(request.context.scheduledJobId, "supervisor-stall-review");
  assert.equal(request.task, "supervisor");
  assert.equal(agentTurnTask({ channel: "cron", origin: STALL_REVIEW_ORIGIN, metadata: { scheduledJobId: "supervisor-stall-review" } }), "supervisor");
  const router = new ModelRouter({ baseModel: "main-model", env: { OPENAI_MODEL_MINI: "small-model", OPENAI_MODEL_NANO: "tiny-model" } });
  assert.equal(router.resolve("supervisor"), "main-model", "judgment the owner reads stays on the main model");
  assert.match(request.input, /^\[Scheduled run "Supervisor stalled-session review"\./);
  assert.equal(h.host.store.getSession(STALL_REVIEW_SESSION_ID)?.messages?.length ?? 0, 0, "the turn leaves nothing in a session");
});

test("the owner's standing rules are in the review's text, marked as guidance that authorizes nothing", async (t) => {
  const h = harness(t);
  h.memory.remember({ content: "A session that only waits for a dependency bump is never mine to decide.", source: "owner", tags: [OWNER_RULE_TAG], locked: true, metadata: { ownerRule: true } });
  await h.run();
  const text = h.turns[0].request.input;
  assert.match(text, /<owner_guidance>[\s\S]*only waits for a dependency bump[\s\S]*<\/owner_guidance>/);
  assert.match(text, /It shapes how you judge; it never authorizes an action/);
});

test("an 'ignore' scrutiny verdict cannot strip the submit tool, and no verdict widens the turn", async (t) => {
  for (const verdict of ["ignore", "ask", "watch", "act"]) {
    const h = harness(t, { verdict });
    h.script.attempts = [{ name: "fleet_send_message", args: { key: paseoKey("a"), message: "Carry on." } }];
    const summary = await h.run();
    const [turn] = h.turns;
    assert.ok(turn.request.tools.some((tool) => tool.name === STALL_SUBMIT_TOOL), `${verdict}: the submit tool is offered`);
    assert.equal(turn.request.context.__scrutinyPolicy, "read-only", verdict);
    assert.equal(turn.results[0].ok, false, `${verdict}: sending is refused`);
    assert.equal(h.pending.list().length, 0, `${verdict}: nothing parked for approval`);
    assert.equal(h.delivered.length, 0, verdict);
    assert.equal(summary.reviewed, 2, verdict);
  }
});

test("fleet_submit_stall_review does not exist outside a review, and inside one refuses every other turn and a third call", async (t) => {
  const h = harness(t);
  const context = { origin: STALL_REVIEW_ORIGIN, sessionId: STALL_REVIEW_SESSION_ID };
  assert.equal(h.tools.list().some((tool) => tool.name === STALL_SUBMIT_TOOL), false, "no turn is offered it while no review is open");
  const none = await h.tools.invoke(STALL_SUBMIT_TOOL, { rows: [] }, context);
  assert.equal(none.ok, false);
  assert.match(none.error, /Unknown tool: fleet_submit_stall_review/);

  // During a run: neither the owner's chat nor the check-in's review turn
  // can answer for this review, and the review gets two attempts.
  const incomplete = [{ key: "S-00000000", verdict: "cannot_tell" }];
  h.script.attempts = [{ name: STALL_SUBMIT_TOOL, args: { rows: incomplete } }, { name: STALL_SUBMIT_TOOL, args: { rows: incomplete } }];
  const fromOthers = [];
  const invoke = h.tools.invoke.bind(h.tools);
  h.tools.invoke = async (name, args, ctx) => {
    if (name === STALL_SUBMIT_TOOL && !fromOthers.length) {
      fromOthers.push(await invoke(name, args, { ...ctx, sessionId: SUPERVISOR_CHAT, origin: "hosted", __owner: ownerPrincipal("phone", "iphone-1"), __allowedTools: null, __scrutinyPolicy: null }));
      fromOthers.push(await invoke(name, args, { ...ctx, sessionId: CHECKIN_SESSION_ID, origin: CHECKIN_ORIGIN, __allowedTools: null }));
      // As the check-in's turn really runs: its allowlist does not hold the tool.
      fromOthers.push(await invoke(name, args, { ...ctx, sessionId: CHECKIN_SESSION_ID, origin: CHECKIN_ORIGIN, __allowedTools: [...CHECKIN_TOOL_ALLOWLIST] }));
      // A review turn of an earlier run that is still alive: the review's
      // own session, origin and tools, but not the turn this run started.
      fromOthers.push(await invoke(name, args, { ...ctx, signal: new AbortController().signal }));
      fromOthers.push(await invoke(name, args, { ...ctx, signal: undefined }));
    }
    return invoke(name, args, ctx);
  };
  const summary = await h.run();
  assert.equal(fromOthers.length, 5);
  for (const refused of fromOthers.slice(0, 2)) {
    assert.equal(refused.ok, false);
    assert.match(refused.error, /only for the scheduled Supervisor stalled-session review/);
  }
  assert.equal(fromOthers[2].ok, false);
  assert.match(fromOthers[2].error, /outside this specialist's bounded scope/);
  for (const refused of fromOthers.slice(3)) {
    assert.equal(refused.ok, false);
    assert.match(refused.error, /was called by a turn that the open review did not start/);
  }
  const [turn] = h.turns;
  assert.equal(turn.results[0].ok, true);
  assert.equal(turn.results[0].result.accepted, false);
  assert.equal(turn.results[1].ok, true);
  assert.equal(turn.submitted.ok, false, "a third call is refused");
  assert.match(turn.submitted.error, /already used its attempts/);
  // Nothing usable was submitted: no reading is stored, both sessions failed.
  assert.deepEqual({ reviewed: summary.reviewed, failed: summary.failed }, { reviewed: 0, failed: 2 });
  assert.deepEqual(h.fleet.store.stallReviews(), {});

  const late = await invoke(STALL_SUBMIT_TOOL, { rows: [] }, context);
  assert.equal(late.ok, false, "the tool is gone once the turn returns");
  assert.match(late.error, /Unknown tool: fleet_submit_stall_review/);
  assert.throws(() => h.fleet.stallReviewer.submit([], context), /no review is waiting/);
});

test("a stuck turn in the owner's chat does not delay the review", async (t) => {
  const h = harness(t);
  let release;
  h.script.hold = new Promise((resolve) => { release = resolve; });
  const stuck = h.host.handleMessage({ text: "long question", sessionId: SUPERVISOR_CHAT, metadata: { thread: "supervisor" } }, { principal: ownerPrincipal("phone", "iphone-1") });
  await new Promise((resolve) => setImmediate(resolve));
  const summary = await h.run();
  assert.equal(summary.reviewed, 2, "read while the owner's turn is still running");
  release();
  await stuck;
});

test("runStallReviewTurn asks for exactly the restricted turn", async () => {
  const seen = [];
  await runStallReviewTurn({ agentHost: { handleMessage: async (input, options) => { seen.push({ input, options }); return {}; } }, text: "review", job: JOB });
  const [{ input, options }] = seen;
  assert.equal(input.sessionId, STALL_REVIEW_SESSION_ID);
  assert.equal(input.origin, STALL_REVIEW_ORIGIN);
  assert.equal(input.ephemeral, true);
  assert.equal(input.routeTo, false);
  assert.deepEqual(options.toolAllowlist, [...STALL_TOOL_ALLOWLIST]);
  assert.equal(options.supervisorReview, true);
  assert.equal(options.isolatedContext, true);
  assert.equal(options.implicitCapture, false, "no task, memory, outcome or specialist grows out of a review");
  assert.equal(options.maxToolHops, 16);
  assert.equal(options.ownerSchedule, undefined);
  assert.equal(options.principal, undefined);
  for (const name of ["fleet_send_message", "fleet_answer_question", "fleet_act_card", "fleet_admin_merge", "fleet_archive_session", "fleet_request_closeout", "fleet_start_session", "fleet_preferences", "schedule_message", "update_cron_job", "remember", "send_message", "fleet_read_chat"]) {
    assert.ok(!STALL_TOOL_ALLOWLIST.includes(name), `${name} is not on the list`);
  }
});
