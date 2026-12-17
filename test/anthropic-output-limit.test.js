// A reply the Anthropic provider gets back cut off at the output limit while
// writing a tool call: the call is not run as though it were whole, and the
// model is told so it can send it again. A turn may ask for more room to
// answer, and the provider offers only the tools the turn was given.
import assert from "node:assert/strict";
import test from "node:test";
import { AnthropicProvider, MAX_TURN_OUTPUT_TOKENS, turnOutputTokens } from "../src/model-provider.js";

function sse(events) {
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

// One streamed reply: optional complete tool calls, then a last tool call
// whose input stops after `partial`, and the stop reason given.
function streamedReply(id, { complete = [], last = null, partial = "", stopReason = "max_tokens", text = null } = {}) {
  const events = [{ type: "message_start", message: { id, type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 10, output_tokens: 0 } } }];
  let index = 0;
  if (text !== null) {
    events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
    events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
    events.push({ type: "content_block_stop", index });
    index += 1;
  }
  for (const call of complete) {
    events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } });
    events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: call.raw ?? JSON.stringify(call.input) } });
    events.push({ type: "content_block_stop", index });
    index += 1;
  }
  if (last) {
    events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: last.id, name: last.name, input: {} } });
    if (partial) events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: partial } });
    events.push({ type: "content_block_stop", index });
  }
  events.push({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 4096 } });
  events.push({ type: "message_stop" });
  return sse(events);
}

const finalText = (id = "msg_final") => sse([
  { type: "message_start", message: { id, type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Submitted." } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
  { type: "message_stop" }
]);

const REGISTRY_TOOLS = ["read_a", "submit_rows", "write_b"].map((name) => ({ name, description: name, input_schema: { type: "object" } }));

function harness(responses, options = {}) {
  const bodies = [];
  const invoked = [];
  const provider = new AnthropicProvider({
    apiKey: "test",
    model: "claude-test",
    maxToolHops: 4,
    ...options,
    fetchImpl: async (_url, request) => {
      bodies.push(JSON.parse(request.body));
      const next = responses.shift();
      if (!next) throw new Error("no more scripted replies");
      return typeof next === "function" ? next() : next;
    }
  });
  const toolRegistry = {
    toAnthropicTools: () => REGISTRY_TOOLS,
    invoke: async (name, args) => {
      invoked.push([name, args]);
      return { ok: true, result: { accepted: Object.keys(args ?? {}).length > 0 } };
    }
  };
  return { provider, bodies, invoked, toolRegistry };
}

const toolResults = (body) => body.messages.at(-1).content.filter((block) => block.type === "tool_result");

for (const [label, partial] of [["with no input at all", ""], ["with its input cut off mid-way", '{"rows":[{"key":"S-1","verdict":"ne']]) {
  test(`a streamed tool call cut off at the output limit ${label} is not run; the model is told and its resent call runs`, async () => {
    const h = harness([
      streamedReply("msg_cut", { last: { id: "call_1", name: "submit_rows" }, partial }),
      streamedReply("msg_whole", { complete: [{ id: "call_2", name: "submit_rows", input: { rows: [{ key: "S-1" }] } }], stopReason: "tool_use" }),
      finalText()
    ]);
    const result = await h.provider.generate({ input: "review", agent: { name: "Agent" }, toolRegistry: h.toolRegistry, onTextDelta: () => {} });

    assert.equal(result.text, "Submitted.");
    assert.deepEqual(h.invoked, [["submit_rows", { rows: [{ key: "S-1" }] }]], "only the whole call ran");
    assert.equal(result.toolCalls.length, 1);
    const [refused] = toolResults(h.bodies[1]);
    assert.equal(refused.tool_use_id, "call_1");
    assert.equal(refused.is_error, true);
    assert.match(JSON.parse(refused.content).error, /^Not run: your reply reached the output limit of 4096 tokens while writing this submit_rows call, so its input was cut off\. Send the call again/);
    // The cut-off call is answered in the conversation the model sees next,
    // as every tool_use must be.
    assert.equal(h.bodies[1].messages.at(-2).content.at(-1).id, "call_1");
  });
}

test("the same cut-off reply without streaming is not run either", async () => {
  const replies = [
    { id: "msg_cut", content: [{ type: "tool_use", id: "call_1", name: "submit_rows", input: {} }], stop_reason: "max_tokens", usage: { input_tokens: 10, output_tokens: 4096 } },
    { id: "msg_done", content: [{ type: "text", text: "I could not finish." }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } }
  ].map((json) => () => new Response(JSON.stringify(json), { headers: { "content-type": "application/json" } }));
  const h = harness(replies);
  const result = await h.provider.generate({ input: "review", agent: { name: "Agent" }, toolRegistry: h.toolRegistry });
  assert.equal(result.text, "I could not finish.");
  assert.deepEqual(h.invoked, []);
  assert.equal(toolResults(h.bodies[1])[0].is_error, true);
});

test("a call cut off by the context window is not run either, and says so", async () => {
  const h = harness([
    streamedReply("msg_cut", { last: { id: "call_1", name: "submit_rows" }, partial: '{"rows":[', stopReason: "model_context_window_exceeded" }),
    finalText()
  ]);
  await h.provider.generate({ input: "review", agent: { name: "Agent" }, toolRegistry: h.toolRegistry, onTextDelta: () => {} });
  assert.deepEqual(h.invoked, []);
  const [refused] = toolResults(h.bodies[1]);
  assert.equal(refused.is_error, true);
  assert.match(JSON.parse(refused.content).error, /^Not run: your reply reached the model's context window while writing this submit_rows call/);
});

test("a refusal stops a reply anywhere, so none of its calls run, the whole ones included", async () => {
  const h = harness([
    streamedReply("msg_refused", {
      complete: [{ id: "call_1", name: "read_a", input: { key: "S-1" } }], last: { id: "call_2", name: "submit_rows" }, partial: '{"rows":[', stopReason: "refusal"
    }),
    finalText()
  ]);
  await h.provider.generate({ input: "review", agent: { name: "Agent" }, toolRegistry: h.toolRegistry, onTextDelta: () => {} });
  assert.deepEqual(h.invoked, []);
  const results = toolResults(h.bodies[1]);
  assert.deepEqual(results.map((block) => [block.tool_use_id, block.is_error]), [["call_1", true], ["call_2", true]]);
  assert.match(JSON.parse(results[0].content).error, /^Not run: your reply was stopped by the provider's safety check before it finished/);

  const replies = [
    { id: "msg_refused", content: [{ type: "tool_use", id: "call_1", name: "submit_rows", input: { rows: [] } }], stop_reason: "refusal", usage: { input_tokens: 10, output_tokens: 5 } },
    { id: "msg_done", content: [{ type: "text", text: "Stopped." }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 } }
  ].map((json) => () => new Response(JSON.stringify(json), { headers: { "content-type": "application/json" } }));
  const plain = harness(replies);
  await plain.provider.generate({ input: "review", agent: { name: "Agent" }, toolRegistry: plain.toolRegistry });
  assert.deepEqual(plain.invoked, [], "not even a call whose input parses");
});

test("whole calls before the cut-off one in the same reply still run", async () => {
  const h = harness([
    streamedReply("msg_cut", { complete: [{ id: "call_1", name: "read_a", input: { key: "S-1" } }], last: { id: "call_2", name: "submit_rows" }, partial: '{"rows":[' }),
    finalText()
  ]);
  await h.provider.generate({ input: "review", agent: { name: "Agent" }, toolRegistry: h.toolRegistry, onTextDelta: () => {} });
  assert.deepEqual(h.invoked, [["read_a", { key: "S-1" }]]);
  const results = toolResults(h.bodies[1]);
  assert.deepEqual(results.map((block) => [block.tool_use_id, block.is_error]), [["call_1", false], ["call_2", true]]);
});

test("a tool call that stopped for any other reason runs as before, and broken tool JSON that was not cut off is still an error", async () => {
  const whole = harness([
    streamedReply("msg_whole", { complete: [{ id: "call_1", name: "submit_rows", input: { rows: [] } }], stopReason: "tool_use" }),
    finalText()
  ]);
  await whole.provider.generate({ input: "review", agent: { name: "Agent" }, toolRegistry: whole.toolRegistry, onTextDelta: () => {} });
  assert.deepEqual(whole.invoked, [["submit_rows", { rows: [] }]]);

  const broken = harness([streamedReply("msg_broken", { last: { id: "call_1", name: "submit_rows" }, partial: '{"rows":[', stopReason: "tool_use" })]);
  await assert.rejects(
    broken.provider.generate({ input: "review", agent: { name: "Agent" }, toolRegistry: broken.toolRegistry, onTextDelta: () => {} }),
    /Anthropic streamed invalid tool input\./
  );
  assert.deepEqual(broken.invoked, []);

  // At the limit, broken JSON in an earlier call was not cut off by it.
  const earlier = harness([streamedReply("msg_two", {
    complete: [{ id: "call_1", name: "read_a", raw: '{"key":' }], last: { id: "call_2", name: "submit_rows" }, partial: "{"
  })]);
  await assert.rejects(
    earlier.provider.generate({ input: "review", agent: { name: "Agent" }, toolRegistry: earlier.toolRegistry, onTextDelta: () => {} }),
    /Anthropic streamed invalid tool input\./
  );
  assert.deepEqual(earlier.invoked, []);
});

test("a turn may ask for more room to answer, on every request it makes; other turns keep the provider's default", async () => {
  const roomy = harness([
    streamedReply("msg_1", { complete: [{ id: "call_1", name: "read_a", input: { key: "S-1" } }], stopReason: "tool_use" }),
    finalText()
  ]);
  await roomy.provider.generate({ input: "review", agent: { name: "Agent" }, toolRegistry: roomy.toolRegistry, maxOutputTokens: 16_000, onTextDelta: () => {} });
  assert.deepEqual(roomy.bodies.map((body) => body.max_tokens), [16_000, 16_000]);

  // The answer written after the last allowed hop gets the same room.
  const lastHop = harness([
    streamedReply("msg_1", { complete: [{ id: "call_1", name: "read_a", input: { key: "S-1" } }], stopReason: "tool_use" }),
    finalText()
  ], { maxToolHops: 1 });
  await lastHop.provider.generate({ input: "review", agent: { name: "Agent" }, toolRegistry: lastHop.toolRegistry, maxOutputTokens: 16_000, onTextDelta: () => {} });
  assert.equal(lastHop.bodies.length, 2);
  assert.equal(lastHop.bodies[1].tools, undefined, "the final answer is the no-tools request");
  assert.deepEqual(lastHop.bodies.map((body) => body.max_tokens), [16_000, 16_000]);

  const plain = harness([finalText()]);
  await plain.provider.generate({ input: "hi", agent: { name: "Agent" }, toolRegistry: plain.toolRegistry, onTextDelta: () => {} });
  assert.equal(plain.bodies[0].max_tokens, 4096);

  const configured = harness([finalText()], { maxTokens: 8192 });
  await configured.provider.generate({ input: "hi", agent: { name: "Agent" }, toolRegistry: configured.toolRegistry, maxOutputTokens: 2000, onTextDelta: () => {} });
  assert.equal(configured.bodies[0].max_tokens, 8192, "never less than the provider's own limit");

  const large = harness([finalText()], { maxTokens: 40_000 });
  await large.provider.generate({ input: "hi", agent: { name: "Agent" }, toolRegistry: large.toolRegistry, maxOutputTokens: 50_000, onTextDelta: () => {} });
  assert.equal(large.bodies[0].max_tokens, 40_000, "a provider limit above the turn ceiling is kept");
  assert.equal(turnOutputTokens(50_000, 40_000), 40_000);

  assert.equal(turnOutputTokens(undefined, 4096), 4096);
  assert.equal(turnOutputTokens("lots", 4096), 4096);
  assert.equal(turnOutputTokens(-5, 4096), 4096);
  assert.equal(turnOutputTokens(1e9, 4096), MAX_TURN_OUTPUT_TOKENS);
  assert.equal(turnOutputTokens(16_000, undefined), 16_000);
});

test("the provider offers only the tools the turn was given, in the registry's order; with no list it offers the registry as before", async () => {
  const limited = harness([finalText()]);
  await limited.provider.generate({
    input: "review", agent: { name: "Agent" }, toolRegistry: limited.toolRegistry, onTextDelta: () => {},
    tools: [{ type: "function", name: "submit_rows" }, { type: "function", name: "read_a" }, { type: "function", name: "not_registered" }]
  });
  assert.deepEqual(limited.bodies[0].tools.map((tool) => tool.name), ["read_a", "submit_rows"]);
  assert.deepEqual(limited.bodies[0].tools[0], REGISTRY_TOOLS[0], "each offered tool is the registry's own definition");

  for (const tools of [undefined, null, []]) {
    const all = harness([finalText()]);
    await all.provider.generate({ input: "hi", agent: { name: "Agent" }, toolRegistry: all.toolRegistry, onTextDelta: () => {}, tools });
    assert.deepEqual(all.bodies[0].tools.map((tool) => tool.name), ["read_a", "submit_rows", "write_b"], String(tools));
  }
});
