import test from "node:test";
import assert from "node:assert/strict";
import { classifyAgentFailure, isTransientProviderError } from "../src/agent-failure.js";
import { OpenAIResponsesProvider, AnthropicProvider, providerHttpError, providerRequest } from "../src/model-provider.js";
import { ChatGPTPlanError } from "../src/chatgpt-provider.js";
import { createHubProactiveGuard, ownerCommandAwaitingAnswer } from "../src/fleet/proactive-gate.js";

// 2026-12-03 ~06:28Z: the Supervisor chat ran a fleet handoff for #10523
// (delivered), then the next model call failed and the owner saw only "The
// model provider is unavailable", followed by an unrelated Sales notice.

// ---- classification -------------------------------------------------------

test("transient provider failures are told apart from auth, limits, timeouts and the owner's stop", () => {
  const status = (code) => Object.assign(new Error(`OpenAI request failed with ${code}`), { status: code });
  for (const code of [429, 500, 502, 503, 504, 529]) assert.equal(isTransientProviderError(status(code)), true, String(code));
  for (const code of [400, 401, 403, 404]) assert.equal(isTransientProviderError(status(code)), false, String(code));
  assert.equal(isTransientProviderError(Object.assign(new Error("insufficient_quota"), { status: 429, upstreamType: "insufficient_quota" })), false);
  assert.equal(isTransientProviderError(new Error("OpenAI response stream ended before a terminal response.")), true);
  assert.equal(isTransientProviderError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } })), true);
  assert.equal(isTransientProviderError(Object.assign(new Error("boom"), { upstreamType: "overloaded_error" })), true);
  assert.equal(isTransientProviderError(Object.assign(new Error("aborted"), { name: "AbortError" })), false);
  assert.equal(isTransientProviderError(new Error("request timed out")), false, "a timeout already waited its full time");
  assert.equal(isTransientProviderError(new ChatGPTPlanError("chatgpt-unavailable", "briefly unavailable")), true);
  assert.equal(isTransientProviderError(new ChatGPTPlanError("chatgpt-plan-limit", "limit", { status: 429 })), false);
});

test("public failure codes: retried-out transient errors and ChatGPT plan codes are named correctly", () => {
  assert.equal(classifyAgentFailure(Object.assign(new Error("Bad gateway"), { status: 502 })).code, "provider-transient");
  assert.equal(classifyAgentFailure(new Error("OpenAI response stream ended before a terminal response.")).code, "provider-transient");
  assert.equal(classifyAgentFailure(new ChatGPTPlanError("chatgpt-unavailable", "ChatGPT plan usage is briefly unavailable. Try again in a minute.", { status: 503 })).code, "provider-transient");
  assert.equal(classifyAgentFailure(new ChatGPTPlanError("chatgpt-request-failed", "ChatGPT plan request failed (502)", { status: 502 })).code, "provider-transient");
  assert.equal(classifyAgentFailure(new ChatGPTPlanError("chatgpt-plan-limit", "limit", { status: 429 })).code, "provider-rate-limit");
  assert.equal(classifyAgentFailure(new ChatGPTPlanError("chatgpt-signed-out", "signed out", { status: 401 })).code, "provider-auth");
  assert.equal(classifyAgentFailure(Object.assign(new Error("Incorrect API key"), { status: 401 })).code, "provider-auth");
  assert.equal(classifyAgentFailure(new Error("provider unavailable")).code, "provider-unavailable", "unchanged for an untyped outage");
  assert.equal(classifyAgentFailure(new Error("request timed out")).code, "provider-timeout");
});

// ---- bounded retry ----------------------------------------------------------

test("providerRequest retries a transient failure at most three times, then gives up with the attempt count", async () => {
  let calls = 0;
  const progress = [];
  const ok = await providerRequest(async () => { calls += 1; if (calls < 3) throw providerHttpError("OpenAI", 503, {}); return "done"; },
    { delays: [0, 0, 0], onProgress: (e) => progress.push(e), beforeRetry: () => progress.push({ stage: "reset" }) });
  assert.equal(ok, "done");
  assert.equal(calls, 3);
  assert.deepEqual(progress.filter((e) => e.stage === "model-retry").map((e) => e.attempt), [1, 2]);
  assert.equal(progress.filter((e) => e.stage === "reset").length, 2, "a retried stream restarts its visible text");

  calls = 0;
  await assert.rejects(providerRequest(async () => { calls += 1; throw providerHttpError("OpenAI", 502, {}); }, { delays: [0, 0, 0] }),
    (error) => error.openagiProviderAttempts === 4);
  assert.equal(calls, 4);
});

test("providerRequest never retries auth, quota, bad requests or a stopped turn", async () => {
  for (const status of [400, 401, 403, 404]) {
    let calls = 0;
    await assert.rejects(providerRequest(async () => { calls += 1; throw providerHttpError("OpenAI", status, {}); }, { delays: [0, 0, 0] }));
    assert.equal(calls, 1, `status ${status}`);
  }
  {
    let calls = 0;
    await assert.rejects(providerRequest(async () => { calls += 1; throw providerHttpError("OpenAI", 429, { error: { code: "insufficient_quota", message: "You exceeded your current quota" } }); }, { delays: [0, 0, 0] }));
    assert.equal(calls, 1, "429 insufficient_quota is not retried");
  }
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(providerRequest(async () => { calls += 1; controller.abort(); throw providerHttpError("OpenAI", 503, {}); }, { delays: [0, 0, 0], signal: controller.signal }));
  assert.equal(calls, 1);
});

// ---- the tool loop --------------------------------------------------------

function handoffRegistry(sideEffects) {
  return {
    invoke: async (name, args) => { sideEffects.push({ name, args }); return { ok: true, result: { status: "delivered", actionId: "fa_29c1", detail: "Paseo message and turn confirmed" } }; },
    toOpenAITools: () => [{ type: "function", name: "fleet_handoff", description: "", parameters: {} }],
    toAnthropicTools: () => [{ name: "fleet_handoff", description: "", input_schema: { type: "object", properties: {} } }],
    get: () => null
  };
}

function openaiProvider(script) {
  const provider = new OpenAIResponsesProvider({ apiKey: "test-key", maxToolHops: 3, providerRetryDelaysMs: [0, 0, 0] });
  let n = 0;
  provider.postResponses = async () => script(++n);
  return provider;
}

test("OpenAI loop: a 503 after the handoff ran is retried and the turn finishes; the handoff runs once", async () => {
  const sideEffects = [];
  const provider = openaiProvider((n) => {
    if (n === 1) return { id: "r1", output: [{ type: "function_call", call_id: "c1", name: "fleet_handoff", arguments: '{"pr":"#10523"}' }] };
    if (n < 4) throw providerHttpError("OpenAI", 503, { error: { message: "The server had an error while processing your request." } });
    return { id: "r4", output_text: "Sent #10523 to its owner; QA follows the merge." };
  });
  const result = await provider.generate({ input: "get it verified merged then qa'd and tested", messages: [], toolRegistry: handoffRegistry(sideEffects), agent: { id: "main", name: "main" } });
  assert.equal(result.text, "Sent #10523 to its owner; QA follows the merge.");
  assert.equal(sideEffects.length, 1);
});

test("OpenAI loop: when the provider stays down after the handoff ran, the reply is its receipt, not a bare error", async () => {
  const sideEffects = [];
  const provider = openaiProvider((n) => {
    if (n === 1) return { id: "r1", output: [{ type: "function_call", call_id: "c1", name: "fleet_handoff", arguments: '{"pr":"#10523"}' }] };
    throw new Error("OpenAI response stream ended before a terminal response.");
  });
  const result = await provider.generate({ input: "get it verified merged then qa'd and tested", messages: [], toolRegistry: handoffRegistry(sideEffects), agent: { id: "main", name: "main" } });
  assert.equal(sideEffects.length, 1, "the handoff is never replayed");
  assert.equal(result.stoppedAtProviderFailure, "provider-transient");
  assert.match(result.text, /model provider failed before I could finish this reply/);
  assert.match(result.text, /tried 4 times/);
  assert.match(result.text, /fleet_handoff \(ok\)/);
  assert.match(result.text, /do not repeat successful side effects/);
  assert.match(result.text, /fa_29c1/);
  assert.match(result.text, /Say "continue"/);
});

test("OpenAI loop: a provider failure before any tool ran still fails the turn (nothing to report)", async () => {
  const provider = openaiProvider(() => { throw providerHttpError("OpenAI", 503, {}); });
  await assert.rejects(provider.generate({ input: "hi", messages: [], toolRegistry: handoffRegistry([]), agent: { id: "main", name: "main" } }),
    (error) => classifyAgentFailure(error).code === "provider-transient" && error.openagiProviderAttempts === 4);
});

test("OpenAI loop: an auth failure after a tool ran is not retried; the receipt still comes back", async () => {
  const sideEffects = [];
  let calls = 0;
  const provider = openaiProvider((n) => {
    calls = n;
    if (n === 1) return { id: "r1", output: [{ type: "function_call", call_id: "c1", name: "fleet_handoff", arguments: "{}" }] };
    throw providerHttpError("OpenAI", 401, { error: { message: "Incorrect API key provided" } });
  });
  const result = await provider.generate({ input: "x", messages: [], toolRegistry: handoffRegistry(sideEffects), agent: { id: "main", name: "main" } });
  assert.equal(calls, 2, "401 is not retried");
  assert.equal(result.stoppedAtProviderFailure, "provider-auth");
  assert.equal(sideEffects.length, 1);
});

test("Anthropic loop: same recovery for an overloaded model after a tool ran", async () => {
  const sideEffects = [];
  const provider = new AnthropicProvider({ apiKey: "test-key", maxToolHops: 3, providerRetryDelaysMs: [0, 0, 0] });
  let n = 0;
  provider.postMessages = async () => {
    n += 1;
    if (n === 1) return { id: "m1", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "fleet_handoff", input: { pr: "#10523" } }] };
    if (n === 2) throw providerHttpError("Anthropic", 529, { error: { type: "overloaded_error", message: "Overloaded" } });
    return { id: "m3", stop_reason: "end_turn", content: [{ type: "text", text: "Handed #10523 to its owner." }] };
  };
  const result = await provider.generate({ input: "x", messages: [], toolRegistry: handoffRegistry(sideEffects), agent: { id: "main", name: "main" } });
  assert.equal(result.text, "Handed #10523 to its owner.");
  assert.equal(sideEffects.length, 1);
});

// ---- proactive notices never stand in for the owner's command result ------

const at = (iso) => Date.parse(iso);

test("ownerCommandAwaitingAnswer: unanswered or failed owner command holds; a real answer or time lifts it", () => {
  const owner = { role: "user", content: "get it verified merged then qa'd and tested", createdAt: "2026-12-03T06:27:30Z" };
  const failed = { role: "assistant", content: "I couldn't complete that request: …", createdAt: "2026-12-03T06:28:10Z", metadata: { status: "failed", code: "provider-unavailable" } };
  const sales = { role: "assistant", content: "**Post-send verification — Sales …**", createdAt: "2026-12-03T06:28:41Z", metadata: { proactive: true } };
  const nowMs = at("2026-12-03T06:28:41Z");
  assert.equal(ownerCommandAwaitingAnswer([owner], { nowMs }), true, "no answer yet");
  assert.equal(ownerCommandAwaitingAnswer([owner, failed], { nowMs }), true, "a failed turn is not an answer");
  assert.equal(ownerCommandAwaitingAnswer([owner, failed, sales], { nowMs }), true, "a proactive notice is not an answer");
  assert.equal(ownerCommandAwaitingAnswer([owner, { role: "assistant", content: "Sent.", createdAt: "2026-12-03T06:28:20Z" }], { nowMs }), false);
  assert.equal(ownerCommandAwaitingAnswer([owner, failed], { nowMs: at("2026-12-03T06:38:00Z") }), false, "held at most 10 minutes");
  assert.equal(ownerCommandAwaitingAnswer([], { nowMs }), false);
});

test("hub guard: a post-send verification notice is deferred (not dropped) while the owner's command is unanswered", async () => {
  let messages = [
    { role: "user", content: "get it verified merged then qa'd and tested", createdAt: "2026-12-03T06:27:30Z" },
    { role: "assistant", content: "I couldn't complete that request: The model provider is unavailable.", createdAt: "2026-12-03T06:28:10Z", metadata: { status: "failed" } }
  ];
  const guard = createHubProactiveGuard({ getRecentMessages: () => messages, now: () => at("2026-12-03T06:28:41Z") });
  const text = "**Post-send verification — Sales — QA and production release follow-up finished its turn without completing the tracked goal**";
  const held = await guard.evaluate({ text, kind: "follow_through_verification", alreadyAgentReviewed: true });
  assert.equal(held.send, false);
  assert.equal(held.deferred, true);
  assert.equal(held.reason, "owner_command_pending");
  messages = [...messages, { role: "assistant", content: "Handed #10523 to its owner (delivered).", createdAt: "2026-12-03T06:29:00Z" }];
  const sent = await guard.evaluate({ text, kind: "follow_through_verification", alreadyAgentReviewed: true });
  assert.notEqual(sent.reason, "owner_command_pending");
});

test("reconcileFollowThroughWatches keeps watch open when notice is deferred and resolves once delivered", async (t) => {
  const { FleetSupervisor } = await import("../src/fleet/supervisor.js");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ftw-defer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let messages = [
    { role: "user", content: "get it verified merged", createdAt: "2026-12-03T06:27:30Z" }
  ];
  const sessionStore = {
    getSession: () => ({ id: "devices:supervisor:main", messages }),
    appendMessage: (_id, msg) => {
      messages = [...messages, { ...msg, createdAt: "2026-12-03T06:29:10Z" }];
      return { id: "devices:supervisor:main", messages };
    }
  };
  const guard = createHubProactiveGuard({ getRecentMessages: () => messages, now: () => at("2026-12-03T06:28:41Z") });
  const supervisor = new FleetSupervisor({
    dataDir: dir,
    runtime: { agentHost: { store: sessionStore }, hubProactiveGuard: guard },
    now: () => at("2026-12-03T06:28:41Z"),
    enableWatcher: false
  });
  t.after(() => supervisor.stop?.());

  const thread = {
    key: "paseo:srv.sales",
    title: "Sales follow-up",
    agentStatus: "error",
    lastAgentAt: "2026-12-03T06:28:30Z",
    error: { text: "Provider error" }
  };
  supervisor.registerFollowThroughWatch(thread, "Check QA", { source: "owner-send" });
  assert.equal(supervisor.store.openFollowThroughWatches().length, 1);

  // While owner command is pending, the notice is deferred AND the watch stays open.
  const first = await supervisor.reconcileFollowThroughWatches({
    byKey: new Map([[thread.key, thread]]),
    items: [{ thread, classified: { state: "stopped" } }],
    started: at("2026-12-03T06:28:41Z")
  });
  assert.equal(first.length, 0, "deferred watch is not resolved yet");
  assert.equal(supervisor.store.openFollowThroughWatches().length, 1, "watch remains open for later retry");

  // Once the owner command receives an answer, the next scan delivers the notice and resolves the watch.
  messages = [...messages, { role: "assistant", content: "Handed off.", createdAt: "2026-12-03T06:29:00Z" }];
  const second = await supervisor.reconcileFollowThroughWatches({
    byKey: new Map([[thread.key, thread]]),
    items: [{ thread, classified: { state: "stopped" } }],
    started: at("2026-12-03T06:29:05Z")
  });
  assert.equal(second.length, 1, "watch resolves once notice is delivered");
  assert.equal(supervisor.store.openFollowThroughWatches().length, 0);
  assert.ok(messages.some((m) => String(m.content ?? m.text ?? "").includes("Post-send verification")));
});

test("AgentHost and runScheduledPrompt propagate stoppedAtProviderFailure and retain paused one-shot job", async () => {
  const { AgentHost } = await import("../src/agent-host.js");
  const { AbiRuntime } = await import("../src/abi-runtime.js");

  const provider = {
    name: "openai",
    model: "gpt-6.2-sol",
    isConfigured: () => true,
    generate: async () => ({
      provider: "openai",
      model: "gpt-6.2-sol",
      id: null,
      toolCalls: [{ name: "fleet_handoff", arguments: {}, result: { ok: true, result: { delivered: true } } }],
      stoppedAtProviderFailure: "provider-transient",
      text: "Partial receipts delivered."
    })
  };
  const runtime = {
    processSignal: () => ({ id: "out_1", scrutiny: { action: "act", score: 0.7, dimensions: { novelty: 0.5, risk: 0.2, repetition: 0.1 }, reasons: [] }, customContext: [] })
  };
  const host = new AgentHost({ runtime, modelProvider: provider });
  const turn = await host.handleMessage({ text: "Run scheduled check", channel: "cron", origin: "cron" });
  assert.equal(turn.stoppedAtProviderFailure, "provider-transient");

  const removed = [];
  const enabledChanges = [];
  const notices = [];
  const delivered = [];
  const fakeRuntime = Object.create(AbiRuntime.prototype);
  fakeRuntime.agentHost = host;
  fakeRuntime.cron = {
    enableJob: (id, flag) => enabledChanges.push([id, flag]),
    removeJob: (id) => removed.push(id)
  };
  fakeRuntime.deliverScheduledResult = async (job, res) => delivered.push({ jobId: job.id, res });
  fakeRuntime.noticeScheduledRun = (job, msg) => notices.push({ jobId: job.id, msg });

  const scheduledOut = await fakeRuntime.runScheduledPrompt({
    id: "job_oneshot_1",
    name: "One-shot check",
    input: { oneShot: true, prompt: "Do the check" }
  });
  assert.equal(scheduledOut.stoppedAtProviderFailure, "provider-transient");
  assert.deepEqual(enabledChanges, [["job_oneshot_1", false]], "one-shot is paused before running");
  assert.equal(delivered.length, 1, "partial receipts are still delivered");
  assert.equal(removed.length, 0, "unfinished one-shot job is retained paused for inspection instead of deleted");
  assert.equal(notices.length, 1);
});

test("AgentHost shows concise partial-stop summary to user while preserving full JSON receipts for model continuation", async () => {
  const { AgentHost } = await import("../src/agent-host.js");
  const seenMessages = [];
  let turnNum = 0;
  const sideEffects = [];
  const rawProvider = openaiProvider((n) => {
    if (n === 1) return { id: "r1", output: [{ type: "function_call", call_id: "c1", name: "fleet_handoff", arguments: '{"pr":"#10523"}' }] };
    throw new Error("OpenAI response stream ended before a terminal response.");
  });
  const provider = {
    name: "openai",
    model: "gpt-6.2-sol",
    isConfigured: () => true,
    generate: async (opts) => {
      turnNum += 1;
      seenMessages.push(opts.messages);
      if (turnNum === 1) {
        return rawProvider.generate({
          input: opts.input,
          messages: opts.messages,
          toolRegistry: handoffRegistry(sideEffects),
          agent: { id: "main", name: "main" }
        });
      }
      return { provider: "openai", model: "gpt-6.2-sol", id: "r2", toolCalls: [], text: "Continued cleanly without repeating handoff." };
    }
  };
  const runtime = {
    processSignal: () => ({ id: "out_1", scrutiny: { action: "act", score: 0.7, dimensions: { novelty: 0.5, risk: 0.2, repetition: 0.1 }, reasons: [] }, customContext: [] })
  };
  const host = new AgentHost({ runtime, modelProvider: provider });
  const first = await host.handleMessage({ text: "route #10523", channel: "desktop", sessionId: "sess_partial_clean" });
  assert.equal(first.stoppedAtProviderFailure, "provider-transient");
  assert.match(first.reply, /Done so far: fleet_handoff \(ok\)/);
  assert.match(first.reply, /Say "continue"/);
  assert.doesNotMatch(first.reply, /Completed tool progress/, "raw JSON receipt dump must not clutter user-facing chat bubble");
  assert.doesNotMatch(first.reply, /"tool":"fleet_handoff"/, "raw JSON must stay out of user-facing reply");

  const second = await host.handleMessage({ text: "continue", channel: "desktop", sessionId: "sess_partial_clean" });
  assert.equal(second.reply, "Continued cleanly without repeating handoff.");
  const priorAssistant = seenMessages[1].find((m) => m.role === "assistant");
  assert.match(priorAssistant.content, /Completed tool progress/, "model continuation history still receives full bounded receipts");
  assert.match(priorAssistant.content, /fa_29c1/, "model continuation history retains exact receipt ID");
});
