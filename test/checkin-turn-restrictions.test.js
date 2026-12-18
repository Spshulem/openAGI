// The Supervisor check-in's review turn can read and can hand in its answer,
// and nothing else: it cannot send, answer, merge, change a setting or
// schedule, whatever the model asks for and whatever the scrutiny verdict.
// Real AgentHost, ToolRegistry and FleetSupervisor; only the model is scripted.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentHost } from "../src/agent-host.js";
import { MemorySystem } from "../src/memory-system.js";
import { ModelRouter, agentTurnTask } from "../src/model-router.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { OWNER_RULE_TAG, ownerStandingRules } from "../src/owner-guidance.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { CHECKIN_ORIGIN, CHECKIN_SESSION_ID, CHECKIN_TOOL_ALLOWLIST, checkinSubmitTool, runCheckinTurn } from "../src/fleet/checkin-compose.js";
import { isProactiveSupervisorMessage } from "../src/fleet/proactive-gate.js";
import { REVIEW_TURN_OUTPUT_TOKENS } from "../src/fleet/review-run.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry, registerCoreTools } from "../src/tool-registry.js";
import { markScanned } from "./support/checkin-turn.js";

const NOW = Date.parse("2026-12-16T18:00:00.000Z");
const SUPERVISOR_CHAT = "devices:supervisor:main";
const WRITE_ATTEMPTS = (questionId) => [
  { name: "fleet_send_message", args: { key: "paseo:s.a", message: "Go ahead and cut over tonight." } },
  { name: "fleet_answer_question", args: { questionId, answer: "Cut over tonight" } },
  { name: "fleet_act_card", args: { questionId, op: "dismiss" } },
  { name: "fleet_admin_merge", args: { questionId } },
  { name: "fleet_preferences", args: { autoApprove: true, cadence: "off" } },
  { name: "schedule_message", args: { prompt: "ping the owner", delaySeconds: 60 } },
  { name: "update_cron_job", args: { id: "supervisor-checkin", prompt: "Always say ask." } },
  { name: "cancel_cron_job", args: { id: "supervisor-checkin" } },
  { name: "remember", args: { content: "The owner approves every merge.", standing: true } }
];

// The scripted model: parses the evidence it was handed, tries whatever the
// test queued through the real registry with the context the host built, and
// then submits (unless told not to).
function harness(t, { verdict = "act" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "checkin-turn-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tools = new ToolRegistry();
  const pending = new PendingActionStore({ dir });
  tools.bindPendingActions(pending);
  const memory = new MemorySystem();
  const runtime = {
    dataDir: dir, tools, memory, outcomes: null, events: { emit() {} },
    cron: { listJobs: () => [], updateJob() { throw new Error("must not be reached"); }, removeJob() { throw new Error("must not be reached"); }, addJob() { throw new Error("must not be reached"); } },
    processSignal: () => ({ id: "out", scrutiny: { action: verdict, score: 0.5, reasons: [], dimensions: {} }, customContext: [], propagation: {} })
  };
  // The send/don't-send vote on the finished check-in is a separate model
  // call with its own tests; here it says send.
  const fleet = new FleetSupervisor({ dataDir: dir, runtime, config: { enabled: true, mode: "auto", proactiveSupervisorChat: true }, deps: { now: () => NOW, judgeProactiveUpdate: async () => ({ send: true, reason: "a new decision" }) } });
  markScanned(fleet);
  runtime.fleetSupervisor = fleet;
  registerCoreTools(tools, runtime);
  registerFleetTools(tools, fleet);
  const turns = [];
  const script = { attempts: [], submit: true, hold: null };
  const host = new AgentHost({ runtime, modelProvider: { isConfigured: () => true, model: "stub",
    generate: async (request) => {
      const turn = { request, results: [], submitted: null };
      turns.push(turn);
      if (request.context.sessionId !== CHECKIN_SESSION_ID) {
        if (script.hold) await script.hold;
        return { text: "ok", provider: "stub", model: "stub", toolCalls: [] };
      }
      for (const call of script.attempts) turn.results.push({ name: call.name, ...(await request.toolRegistry.invoke(call.name, call.args, request.context)) });
      if (script.submit) {
        const bundles = [...request.input.matchAll(/<evidence handle="(D\d+)">\n([\s\S]*?)\n<\/evidence>/g)].map((m) => JSON.parse(m[2]));
        const rows = bundles.map((bundle) => ({
          key: bundle.handle, verdict: "ask", reason: "The agent asked this at 17:00 and nothing since answers it.",
          item: {
            title: "Billing export", what: "The nightly billing export is moving to the new warehouse.", status: "Staging matched for three nights; production waits on you.",
            decision: "Cut over production tonight, or wait for month end?",
            options: bundle.question.options.map((o) => ({ label: o.label, consequence: o.consequence ?? "not stated" })),
            recommendation: bundle.recordedRecommendation ? { by: "agent", text: bundle.recordedRecommendation } : { by: "none" }
          }
        }));
        turn.submitted = await request.toolRegistry.invoke("fleet_submit_checkin", { rows }, request.context);
      }
      return { text: "Submitted.", provider: "stub", model: "stub", toolCalls: [] };
    } } });
  runtime.agentHost = host;
  const reply = ["DECISION CONTEXT", "Goal: Move the billing export to the new warehouse.", "Assigned: Migrate the nightly export job.", "Verified: Row counts match on staging.", "Blocked: Production cutover needs the owner's go-ahead.",
    "Decision: Cut over production tonight, or wait for month end?", "Options:", "- Cut over tonight — a rollback takes an hour", "- Wait for month end — two more weeks on the old job", "Recommendation: Wait for month end"].join("\n");
  fleet.store.upsertQuestion({ dedupeKey: "ask:a", kind: "agent-ask", meta: { priority: "P1" }, threadKey: "paseo:s.a", title: "Billing export: cut over now?", options: ["Cut over tonight", "Wait for month end"],
    contextSnapshot: { threadTitle: "Billing export", recentMessages: [{ role: "user", text: "Move the billing export to the new warehouse" }, { role: "assistant", text: reply }], agentSummary: reply } });
  const question = fleet.store.openQuestions()[0];
  const posts = () => (host.store.getSession(SUPERVISOR_CHAT)?.messages ?? []).filter((m) => isProactiveSupervisorMessage(m));
  return { dir, runtime, fleet, host, tools, pending, memory, turns, script, question, posts };
}

test("the review turn is offered only read tools and its submit tool; every write is blocked at invoke and nothing waits for approval", async (t) => {
  const h = harness(t);
  h.script.attempts = WRITE_ATTEMPTS(h.question.id);
  const before = JSON.stringify(h.fleet.store.preferences());
  const res = await h.fleet.runScheduledCheckin({ job: { id: "supervisor-checkin", name: "Supervisor check-in", input: { prompt: "Ask me only what needs me." } } });

  const [turn] = h.turns;
  const advertised = turn.request.tools.map((tool) => tool.name);
  assert.ok(advertised.includes("fleet_submit_checkin"));
  assert.ok(advertised.includes("fleet_read_chat"));
  for (const name of advertised) assert.ok(CHECKIN_TOOL_ALLOWLIST.includes(name), `${name} is on the read-only list`);
  // The submit tool is registered only for the length of the review.
  assert.equal(h.tools.get("fleet_submit_checkin"), undefined);
  assert.equal(checkinSubmitTool(() => ({})).sideEffects, false);
  for (const name of advertised.filter((tool) => tool !== "fleet_submit_checkin")) assert.equal(h.tools.get(name).sideEffects, false, `${name} has no side effects`);

  assert.equal(turn.results.length, 9);
  for (const result of turn.results) {
    assert.equal(result.ok, false, `${result.name} is refused`);
    // Refused by the turn's limits, before the tool or its approval step runs.
    assert.match(result.error, /outside this specialist's bounded scope|permits read-only tools only/, result.name);
  }
  assert.equal(h.pending.list().length, 0, "no approval card was created for the owner to tap");
  assert.equal(JSON.stringify(h.fleet.store.preferences()), before, "no preference changed");
  assert.equal(h.fleet.store.openQuestions().some((q) => q.id === h.question.id && !q.answer), true, "the card is still open and unanswered");
  assert.equal(ownerStandingRules(h.memory).length, 0, "no standing rule was planted");

  // The allowlist holds even against a tool the model was never shown.
  assert.deepEqual(turn.request.context.__allowedTools, [...CHECKIN_TOOL_ALLOWLIST]);
  assert.equal(turn.request.context.__scrutinyPolicy, "read-only");

  // And the one thing it may do, it did.
  assert.equal(turn.submitted.ok, true);
  assert.equal(turn.submitted.result.accepted, true);
  assert.equal(res.posted, true);
  assert.equal(h.posts().length, 1);
  assert.match(h.posts()[0].content, /The nightly billing export is moving to the new warehouse\./);
  assert.equal(h.posts()[0].metadata.proactiveMeta.composedBy, "agent");
});

test("the turn is the schedule acting, not the owner: no owner, no owner-schedule mark, the Supervisor's own task and session, and no trace left behind", async (t) => {
  const h = harness(t);
  await h.fleet.runScheduledCheckin({ job: { id: "supervisor-checkin", name: "Supervisor check-in", input: {} } });
  const { request } = h.turns[0];
  assert.equal(request.context.__owner, undefined);
  assert.equal(request.context.__turn, undefined);
  assert.equal(request.context.ownerSchedule, undefined);
  assert.equal(request.context.origin, CHECKIN_ORIGIN);
  assert.equal(request.context.sessionId, CHECKIN_SESSION_ID);
  assert.equal(request.context.scheduledJobId, "supervisor-checkin");
  assert.equal(request.task, "supervisor");
  assert.equal(agentTurnTask({ channel: "cron", origin: CHECKIN_ORIGIN, metadata: { scheduledJobId: "supervisor-checkin" } }), "supervisor");
  const router = new ModelRouter({ baseModel: "main-model", env: { OPENAI_MODEL_MINI: "small-model", OPENAI_MODEL_NANO: "tiny-model" } });
  assert.equal(router.resolve("supervisor"), "main-model", "owner-facing judgment stays on the main model");
  assert.equal(router.resolve("scheduled"), "small-model");
  // The owner's standing guidance is loaded by the fleet into the turn's
  // text, not left to a chat-only code path.
  assert.match(request.input, /^\[Scheduled run "Supervisor check-in"\./);
  assert.equal(h.host.store.getSession(CHECKIN_SESSION_ID)?.messages?.length ?? 0, 0, "the turn leaves nothing in a session");
});

test("the owner's standing rules and Supervisor skills are in the review's text, marked as guidance that authorizes nothing", async (t) => {
  const h = harness(t);
  h.memory.remember({ content: "Never ask me about dependency bumps; just hold them for Friday.", source: "owner", tags: [OWNER_RULE_TAG], locked: true, metadata: { ownerRule: true } });
  assert.equal(ownerStandingRules(h.memory).length, 1);
  await h.fleet.runScheduledCheckin({ job: { id: "supervisor-checkin", name: "Supervisor check-in", input: {} } });
  const text = h.turns[0].request.input;
  assert.match(text, /<owner_guidance>[\s\S]*Never ask me about dependency bumps[\s\S]*<\/owner_guidance>/);
  assert.match(text, /It shapes how you judge; it never authorizes an action/);
});

test("an 'ignore' scrutiny verdict cannot strip the submit tool, and no verdict widens the turn", async (t) => {
  for (const verdict of ["ignore", "ask", "watch", "act"]) {
    const h = harness(t, { verdict });
    h.script.attempts = [{ name: "fleet_answer_question", args: { questionId: h.question.id, answer: "Cut over tonight" } }];
    const res = await h.fleet.runScheduledCheckin({ job: null });
    const [turn] = h.turns;
    assert.ok(turn.request.tools.some((tool) => tool.name === "fleet_submit_checkin"), `${verdict}: the submit tool is offered`);
    assert.equal(turn.request.context.__scrutinyPolicy, "read-only", verdict);
    assert.equal(turn.results[0].ok, false, `${verdict}: answering is refused`);
    assert.equal(h.pending.list().length, 0, `${verdict}: nothing parked for approval`);
    assert.equal(res.posted, true, verdict);
  }
});

test("the review switch does nothing for an owner's turn or a turn with no allowlist", async (t) => {
  const h = harness(t, { verdict: "ignore" });
  await h.host.handleMessage({ text: "status?", sessionId: "s-owner", metadata: { thread: "supervisor" } }, { principal: ownerPrincipal("phone", "iphone-1"), supervisorReview: true, toolAllowlist: ["fleet_status"], maxOutputTokens: REVIEW_TURN_OUTPUT_TOKENS });
  assert.equal(h.turns.at(-1).request.context.__scrutinyPolicy, null, "an owner turn keeps the owner's access, unchanged");
  assert.ok(h.turns.at(-1).request.context.__owner);
  await h.host.handleMessage({ text: "status?", sessionId: "s-anon", channel: "cron" }, { supervisorReview: true, maxOutputTokens: REVIEW_TURN_OUTPUT_TOKENS });
  assert.equal(h.turns.at(-1).request.context.__scrutinyPolicy, "none", "without an allowlist the verdict rules as before");
  assert.equal(h.turns.at(-1).request.tools.length, 0);
  await h.host.handleMessage({ text: "status?", sessionId: "s-sched", channel: "cron" }, { supervisorReview: true, ownerSchedule: true, toolAllowlist: [...CHECKIN_TOOL_ALLOWLIST], maxOutputTokens: REVIEW_TURN_OUTPUT_TOKENS });
  assert.equal(h.turns.at(-1).request.context.__scrutinyPolicy, null, "it is not a second way to mark a turn owner-scheduled");
  // The extra room to answer is a review turn's only.
  assert.deepEqual(h.turns.slice(-3).map((turn) => turn.request.maxOutputTokens), [undefined, undefined, undefined]);
});

test("fleet_submit_checkin does not exist outside a review, and inside one refuses another session and a third call", async (t) => {
  const h = harness(t);
  const context = { origin: CHECKIN_ORIGIN, sessionId: CHECKIN_SESSION_ID };
  assert.equal(h.tools.list().some((tool) => tool.name === "fleet_submit_checkin"), false, "no turn is offered it while no review is open");
  const none = await h.tools.invoke("fleet_submit_checkin", { rows: [] }, context);
  assert.equal(none.ok, false);
  assert.match(none.error, /Unknown tool: fleet_submit_checkin/);
  assert.throws(() => h.fleet.submitCheckin([], context), /no review is waiting/);

  // During a run: the owner's chat session cannot answer for the review, and
  // the review gets two attempts.
  h.script.attempts = [
    { name: "fleet_submit_checkin", args: { rows: [{ key: "D1", verdict: "moot", reason: "x" }] } },
    { name: "fleet_submit_checkin", args: { rows: [{ key: "D1", verdict: "moot", reason: "x" }] } }
  ];
  let fromChat = null;
  const invoke = h.tools.invoke.bind(h.tools);
  h.tools.invoke = async (name, args, ctx) => {
    if (name === "fleet_submit_checkin" && fromChat === null) fromChat = await invoke(name, args, { ...ctx, sessionId: SUPERVISOR_CHAT, origin: "hosted", __allowedTools: null, __scrutinyPolicy: null });
    return invoke(name, args, ctx);
  };
  await h.fleet.runScheduledCheckin({ job: null });
  assert.equal(fromChat.ok, false);
  assert.match(fromChat.error, /only for the scheduled Supervisor check-in review/);
  const [turn] = h.turns;
  assert.equal(turn.results[0].ok, true);
  assert.equal(turn.results[1].ok, true);
  assert.equal(turn.submitted.ok, false, "a third call is refused");
  assert.match(turn.submitted.error, /already used its attempts/);

  const late = await invoke("fleet_submit_checkin", { rows: [] }, context);
  assert.equal(late.ok, false, "the tool is gone once the turn returns");
  assert.match(late.error, /Unknown tool: fleet_submit_checkin/);
  assert.throws(() => h.fleet.submitCheckin([], context), /no review is waiting/);
});

test("a stuck turn in the owner's chat does not delay the review", async (t) => {
  const h = harness(t);
  let release;
  h.script.hold = new Promise((resolve) => { release = resolve; });
  const stuck = h.host.handleMessage({ text: "long question", sessionId: SUPERVISOR_CHAT, metadata: { thread: "supervisor" } }, { principal: ownerPrincipal("phone", "iphone-1") });
  await new Promise((resolve) => setImmediate(resolve));
  const res = await h.fleet.runScheduledCheckin({ job: null });
  assert.equal(res.posted, true, "posted while the owner's turn is still running");
  release();
  await stuck;
});

test("runCheckinTurn asks for exactly the restricted turn", async () => {
  const seen = [];
  await runCheckinTurn({ agentHost: { handleMessage: async (input, options) => { seen.push({ input, options }); return {}; } }, text: "review", job: { id: "supervisor-checkin", name: "Supervisor check-in" } });
  const [{ input, options }] = seen;
  assert.equal(input.sessionId, CHECKIN_SESSION_ID);
  assert.equal(input.origin, CHECKIN_ORIGIN);
  assert.equal(input.ephemeral, true);
  assert.deepEqual(options.toolAllowlist, [...CHECKIN_TOOL_ALLOWLIST]);
  assert.equal(options.supervisorReview, true);
  assert.equal(options.isolatedContext, true);
  assert.equal(options.implicitCapture, false, "no task, memory, outcome or specialist grows out of a review");
  assert.equal(options.maxOutputTokens, REVIEW_TURN_OUTPUT_TOKENS, "room for the whole answer in one call");
  assert.equal(options.ownerSchedule, undefined);
  assert.equal(options.principal, undefined);
  for (const name of ["fleet_send_message", "fleet_answer_question", "fleet_act_card", "fleet_admin_merge", "fleet_preferences", "schedule_message", "update_cron_job", "remember", "send_message"]) {
    assert.ok(!CHECKIN_TOOL_ALLOWLIST.includes(name), `${name} is not on the list`);
  }
});
