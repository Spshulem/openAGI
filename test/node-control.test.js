import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { Readable } from "node:stream";
import { createNodeControlWorker, NodeControlBroker, sanitizeNodeCapabilities, matchNodeSelector } from "../src/node-control.js";
import { readJsonMaybeGzipLimited } from "../src/hosted-interface.js";
import { NodeRegistry } from "../src/node-registry.js";

const capability = () => [{
  id: "computer-use",
  ready: true,
  operations: ["session.start", "session.end", "screenshot", "list_apps", "activate_app", "click", "click_element", "drag", "move", "type", "paste", "set_value", "select_text", "secondary_action", "key", "scroll", "scroll_element"],
  checkedAt: new Date().toISOString()
}];

test("oversized and stalled result uploads do not strand later replies or repeat work", { timeout: 5000 }, async t => {
  const ids = ["stalled", "too-big", "proxy-limit", "later"];
  const runs = [];
  const delivered = new Map();
  const allDelivered = Promise.withResolvers();
  const laterStarted = Promise.withResolvers();
  let attempt = 0;
  const worker = createNodeControlWorker({
    remote: "https://main.example.test", token: "scoped", nodeId: "node-a",
    capabilities: async () => [], retryMs: 1,
    execute: async ({ id }) => {
      runs.push(id);
      if (id === "later") laterStarted.resolve();
      return id === "too-big" ? "x".repeat(12 * 1024 * 1024 - 8) : id;
    },
    fetchImpl: async (url, { signal, body }) => {
      if (url.endsWith("/poll")) {
        if (!ids.length) return new Promise((_, reject) => signal.addEventListener("abort", reject));
        return Response.json({ command: {
          id: ids.shift(), nodeId: "node-a", operation: "request",
          expiresAt: new Date(Date.now() + 30000).toISOString()
        } });
      }
      const envelope = JSON.parse(body);
      if (envelope.commandId === "stalled" && ++attempt === 1) {
        await laterStarted.promise;
        throw new Error("upload stalled");
      }
      if (envelope.commandId === "proxy-limit" && !envelope.error) return new Response(null, { status: 413 });
      delivered.set(envelope.commandId, envelope.error ?? envelope.result);
      if (delivered.size === 4) allDelivered.resolve();
      return Response.json({ ok: true });
    }
  });
  t.after(() => worker.stop());
  worker.start();
  await allDelivered.promise;
  assert.deepEqual(runs, ["stalled", "too-big", "proxy-limit", "later"]);
  assert.deepEqual([...delivered], [
    ["too-big", "node-result-too-large"], ["proxy-limit", "node-result-too-large"],
    ["later", "later"], ["stalled", "stalled"]
  ]);
});

test("capability advertisements discard endpoint, token, and executable fields", () => {
  const out = sanitizeNodeCapabilities([{
    ...capability()[0],
    url: "http://metadata.internal",
    token: "secret",
    command: "rm",
    operations: ["screenshot", "../escape", "click"]
  }]);
  assert.deepEqual(out[0].operations, ["screenshot", "click"]);
  assert.equal("url" in out[0], false);
  assert.equal("token" in out[0], false);
  assert.equal("command" in out[0], false);
});

test("capability advertisements preserve only literal readiness booleans", () => {
  const [current, malformed] = sanitizeNodeCapabilities([
    { ...capability()[0], screenshotReady: false, inputReady: true },
    { id: "legacy", ready: true, operations: ["screenshot"], screenshotReady: "yes", inputReady: 1 }
  ]);
  assert.equal(current.screenshotReady, false);
  assert.equal(current.inputReady, true);
  assert.equal("screenshotReady" in malformed, false);
  assert.equal("inputReady" in malformed, false);
});

test("credential-only nodes are listable for owner revocation without exposing token hashes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-enrollment-list-"));
  const registry = new NodeRegistry({ dir });
  registry.enroll("g2-direct", "t".repeat(43), {
    name: "Direct G2",
    platform: "even_g2",
    capabilities: [{ id: "g2-voice-input", ready: true, operations: ["ask"] }]
  });
  const [enrollment] = registry.listEnrollments();
  assert.equal(enrollment.nodeId, "g2-direct");
  assert.equal(enrollment.name, "Direct G2");
  assert.equal("tokenHash" in enrollment, false);
  assert.equal(JSON.stringify(enrollment).includes("t".repeat(43)), false);
  assert.equal(registry.list().length, 0);
  assert.equal(registry.touchEnrollment("g2-direct", { now: 1_000 }), true);
  assert.equal(registry.list({ now: 1_000 })[0].status, "online");
});

test("broker dispatches only to the selected ready node and rejects mismatched results", async () => {
  const broker = new NodeControlBroker({ commandTimeoutMs: 1_000 });
  broker.advertise("node-a", capability());
  broker.advertise("node-b", capability());
  assert.equal(broker.resolve("computer-use"), null, "multiple eligible nodes require an explicit selector");
  assert.equal(broker.resolve("computer-use", { nodeId: "node-a" })?.nodeId, "node-a");
  const pending = broker.dispatch("node-a", "computer-use", "screenshot", { leaseId: "l" });
  const command = await broker.poll("node-a", capability(), { timeoutMs: 10 });
  assert.equal(command.nodeId, "node-a");
  assert.equal(await broker.poll("node-b", capability(), { timeoutMs: 1 }), null);
  assert.equal(broker.deliver("node-b", command.id, { result: { stolen: true } }), false);
  assert.equal(broker.deliver("node-a", command.id, { result: { ok: true } }), true);
  assert.deepEqual(await pending, { ok: true });
  assert.equal(broker.deliver("node-a", command.id, { result: { duplicate: true } }), true,
    "a lost result ACK can be retried without replaying the command");
  assert.equal(broker.deliver("node-b", command.id, { result: { duplicate: true } }), false,
    "a settled command remains bound to its original node");
  const rejectedPending = broker.dispatch("node-a", "computer-use", "screenshot", { leaseId: "l" });
  const rejectedCommand = await broker.poll("node-a", capability(), { timeoutMs: 10 });
  assert.equal(broker.deliver("node-a", rejectedCommand.id, {
    error: "node-capability-command-rejected"
  }), true);
  await assert.rejects(rejectedPending, (error) => (
    error.nodeAcknowledged === true && error.nodeSequenceConsumed !== true
  ));
  broker.close();
});

test("broker keeps session revocation available when computer input readiness drops", async () => {
  const broker = new NodeControlBroker({ commandTimeoutMs: 1_000 });
  const blocked = [{
    id: "computer-use",
    ready: false,
    operations: ["session.end", "screenshot"],
    detail: "screen locked"
  }];
  broker.advertise("node-locked", blocked);
  await assert.rejects(
    broker.dispatch("node-locked", "computer-use", "screenshot", {}),
    /not ready/
  );
  const pending = broker.dispatch("node-locked", "computer-use", "session.end", { leaseId: "lease-one" });
  const command = await broker.poll("node-locked", blocked, { timeoutMs: 10 });
  assert.equal(command.operation, "session.end");
  broker.deliver("node-locked", command.id, { result: { ok: true } });
  assert.deepEqual(await pending, { ok: true });
  broker.close();
});

test("broker rejects the oldest command instead of stranding it when a node queue is full", async () => {
  const broker = new NodeControlBroker({ commandTimeoutMs: 60_000 });
  broker.advertise("node-a", capability());
  const outcomes = Array.from({ length: 21 }, (_, index) => (
    broker.dispatch("node-a", "computer-use", "screenshot", { index })
      .then(() => "resolved", (error) => error.message)
  ));
  assert.match(await outcomes[0], /queue is full/);
  broker.close();
  await Promise.all(outcomes);
});

test("worker pins the remote origin, refuses redirects, and sends only generic execution errors", async () => {
  assert.throws(() => createNodeControlWorker({
    remote: "https://user:secret@example.test/path?token=x",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => [],
    execute: async () => ({})
  }), /without credentials, path, query, or fragment/);
  assert.throws(() => createNodeControlWorker({
    remote: "http://main.example.test",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => [],
    execute: async () => ({})
  }), /requires HTTPS/);
  assert.doesNotThrow(() => createNodeControlWorker({
    remote: "http://relay.example.test",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => [],
    execute: async () => ({}),
    allowInsecureRemote: true
  }), "plain HTTP outside loopback requires an explicit encrypted-tunnel assertion");

  let finishResult;
  const resultSent = new Promise((resolve) => { finishResult = resolve; });
  let polls = 0;
  let resultAttempts = 0;
  let executions = 0;
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, "manual");
    if (url.endsWith("/nodes/control/result")) {
      resultAttempts += 1;
      if (resultAttempts === 1) throw new Error("response lost after execution");
      finishResult(JSON.parse(options.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    polls += 1;
    if (polls === 1) {
      return new Response(JSON.stringify({
        command: {
          id: "ncmd_one",
          nodeId: "node-a",
          capability: "imessage-search",
          operation: "search",
          payload: { query: "hello" },
          expiresAt: new Date(Date.now() + 5_000).toISOString()
        }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return await new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("stopped"), { name: "AbortError" })), { once: true });
    });
  };
  const worker = createNodeControlWorker({
    remote: "https://main.example.test",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => [{ id: "imessage-search", ready: true, operations: ["search"] }],
    execute: async () => {
      executions += 1;
      throw Object.assign(new Error("private result details must not cross the relay"), {
        nodeSequenceConsumed: true
      });
    },
    fetchImpl,
    pollMs: 50,
    retryMs: 1
  });
  worker.start();
  const sent = await resultSent;
  assert.equal(sent.error, "node-capability-command-failed");
  assert.equal(JSON.stringify(sent).includes("private result details"), false);
  assert.equal(executions, 1, "result delivery retry must not execute the command twice");
  assert.equal(resultAttempts, 2);
  await worker.stop();
});

test("worker stop aborts a poll that stalled after response headers", async () => {
  let pollSignal;
  let markBodyRead;
  const bodyRead = new Promise((resolve) => { markBodyRead = resolve; });
  const fetchImpl = async (url, options) => {
    assert.match(url, /\/nodes\/control\/poll$/);
    pollSignal = options.signal;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader() {
          return {
            read() {
              markBodyRead();
              return new Promise((resolve, reject) => {
                const abort = () => reject(Object.assign(new Error("stopped"), { name: "AbortError" }));
                if (options.signal.aborted) abort();
                else options.signal.addEventListener("abort", abort, { once: true });
              });
            },
            cancel: async () => {}
          };
        }
      }
    };
  };
  const worker = createNodeControlWorker({
    remote: "https://main.example.test",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => capability(),
    execute: async () => ({}),
    fetchImpl,
    pollMs: 50,
    retryMs: 1
  });
  worker.start();
  await bodyRead;
  let timeout;
  try {
    await Promise.race([
      worker.stop(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("worker stop hung on the response body")), 500);
      })
    ]);
  } finally {
    clearTimeout(timeout);
  }
  assert.equal(pollSignal.aborted, true);
});

test("worker keeps polling so session stop can overtake and cancel an in-flight action", async () => {
  const broker = new NodeControlBroker({ commandTimeoutMs: 2_000 });
  const advertised = capability();
  let releaseAction;
  let markActionStarted;
  let markEndStarted;
  const actionStarted = new Promise((resolve) => { markActionStarted = resolve; });
  const endStarted = new Promise((resolve) => { markEndStarted = resolve; });
  const actionGate = new Promise((resolve) => { releaseAction = resolve; });
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith("/nodes/control/poll")) {
      const command = await broker.poll(body.nodeId, body.capabilities, {
        timeoutMs: 50,
        signal: options.signal
      });
      return new Response(JSON.stringify({ command }), { status: 200 });
    }
    const accepted = broker.deliver(body.nodeId, body.commandId, {
      result: body.result,
      error: body.error
    });
    return new Response(JSON.stringify({ ok: accepted }), { status: accepted ? 200 : 409 });
  };
  const worker = createNodeControlWorker({
    remote: "https://main.example.test",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => advertised,
    execute: async (command) => {
      if (command.operation === "click") {
        markActionStarted();
        await actionGate;
        return { late: true };
      }
      if (command.operation === "session.end") {
        markEndStarted();
        releaseAction();
        return { ok: true };
      }
      return {};
    },
    fetchImpl,
    pollMs: 50,
    retryMs: 1
  });
  worker.start();
  while (!broker.resolve("computer-use", { nodeId: "node-a" })) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  const pendingAction = broker.dispatch(
    "node-a", "computer-use", "click", {}, { sessionId: "session-one" }
  ).catch((error) => error);
  await actionStarted;
  assert.deepEqual(broker.cancelSession("session-one"), { cancelled: 1, delivered: 1 });
  const cancelled = await pendingAction;
  assert.equal(cancelled.nodeSequenceConsumed, true);

  const pendingEnd = broker.dispatch(
    "node-a", "computer-use", "session.end", {}, { sessionId: "session-one" }
  );
  await endStarted;
  assert.deepEqual(await pendingEnd, { ok: true });
  await worker.stop();
  broker.close();
});

test("a saturated worker reserves a poll for revocation and does not run more ordinary work", async () => {
  const broker = new NodeControlBroker({ commandTimeoutMs: 5_000 });
  const advertised = capability();
  const releases = new Map();
  const started = new Set();
  let sawRevocationsOnly = false;
  let markEndStarted;
  const endStarted = new Promise((resolve) => { markEndStarted = resolve; });

  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith("/nodes/control/poll")) {
      if (body.revocationsOnly === true) sawRevocationsOnly = true;
      const command = await broker.poll(body.nodeId, body.capabilities, {
        timeoutMs: body.timeoutMs,
        revocationsOnly: body.revocationsOnly === true,
        signal: options.signal
      });
      return new Response(JSON.stringify({ command }), { status: 200 });
    }
    const accepted = broker.deliver(body.nodeId, body.commandId, {
      result: body.result,
      error: body.error
    });
    return new Response(JSON.stringify({ ok: accepted }), { status: accepted ? 200 : 409 });
  };

  const worker = createNodeControlWorker({
    remote: "https://main.example.test",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => advertised,
    execute: async (command) => {
      if (command.operation === "session.end") {
        markEndStarted();
        releases.get(command.sessionId)?.();
        return { ok: true };
      }
      started.add(command.sessionId);
      await new Promise((resolve) => { releases.set(command.sessionId, resolve); });
      return { ok: true };
    },
    fetchImpl,
    pollMs: 50,
    retryMs: 1
  });
  worker.start();
  while (!broker.resolve("computer-use", { nodeId: "node-a" })) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  const ordinary = Array.from({ length: 16 }, (_, index) => broker.dispatch(
    "node-a",
    "computer-use",
    "click",
    {},
    { sessionId: `session-${index}` }
  ).catch((error) => error));
  while (started.size < 16) await new Promise((resolve) => setTimeout(resolve, 1));

  assert.deepEqual(broker.cancelSession("session-0"), { cancelled: 1, delivered: 1 });
  const pendingEnd = broker.dispatch(
    "node-a",
    "computer-use",
    "session.end",
    {},
    { sessionId: "session-0", timeoutMs: 1_000 }
  );
  await endStarted;
  assert.equal(sawRevocationsOnly, true, "the seventeenth ordinary slot must be reserved for Stop");
  assert.deepEqual(await pendingEnd, { ok: true });

  for (const release of releases.values()) release();
  await Promise.all(ordinary);
  await worker.stop();
  broker.close();
});

test("the reserved revocation lane stays bounded when session end execution blocks", async () => {
  let pollCount = 0;
  let endExecutions = 0;
  const releases = [];
  const fetchImpl = async (url) => {
    if (url.endsWith("/nodes/control/poll")) {
      pollCount += 1;
      return new Response(JSON.stringify({
        command: {
          id: `end-${pollCount}`,
          nodeId: "node-a",
          capability: "computer-use",
          operation: "session.end",
          payload: { leaseId: `lease-${pollCount}` },
          sessionId: `session-${pollCount}`,
          expiresAt: new Date(Date.now() + 10_000).toISOString()
        }
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const worker = createNodeControlWorker({
    remote: "https://main.example.test",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => capability(),
    execute: async () => {
      endExecutions += 1;
      await new Promise((resolve) => { releases.push(resolve); });
      return { ok: true };
    },
    fetchImpl,
    pollMs: 10,
    retryMs: 1
  });
  worker.start();
  while (endExecutions < 1) await new Promise((resolve) => setTimeout(resolve, 1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(endExecutions, 1);
  assert.equal(pollCount, 1, "no second Stop is accepted while the reserved lane is occupied");
  releases[0]();
  while (endExecutions < 2) await new Promise((resolve) => setTimeout(resolve, 1));
  const stopping = worker.stop();
  releases[1]();
  await stopping;
});

test("worker stop remains bounded when a revocation executor ignores cancellation", async () => {
  let started = false;
  let polls = 0;
  const worker = createNodeControlWorker({
    remote: "https://main.example.test",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => capability(),
    execute: async () => {
      started = true;
      await new Promise(() => {});
    },
    fetchImpl: async (url) => {
      if (url.endsWith("/nodes/control/poll")) {
        polls += 1;
        return new Response(JSON.stringify({
          command: polls === 1 ? {
            id: "end-stuck",
            nodeId: "node-a",
            capability: "computer-use",
            operation: "session.end",
            payload: { leaseId: "lease-stuck" },
            sessionId: "session-stuck",
            expiresAt: new Date(Date.now() + 10_000).toISOString()
          } : null
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    pollMs: 10,
    retryMs: 1
  });
  worker.start();
  while (!started) await new Promise((resolve) => setTimeout(resolve, 1));
  const before = Date.now();
  await worker.stop();
  assert.ok(Date.now() - before < 1_500, "stop must not wait forever on an uncooperative executor");
});

test("worker stop does not start a new poll after a delayed capability probe settles", async () => {
  let releaseCapabilities;
  let markCapabilitiesStarted;
  const capabilitiesStarted = new Promise((resolve) => { markCapabilitiesStarted = resolve; });
  const capabilitiesGate = new Promise((resolve) => { releaseCapabilities = resolve; });
  let fetchCalls = 0;
  const worker = createNodeControlWorker({
    remote: "https://main.example.test",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => {
      markCapabilitiesStarted();
      await capabilitiesGate;
      return capability();
    },
    execute: async () => ({}),
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ command: null }), { status: 200 });
    },
    pollMs: 20_000,
    retryMs: 1
  });
  worker.start();
  await capabilitiesStarted;
  const stopping = worker.stop();
  releaseCapabilities();
  await stopping;
  assert.equal(fetchCalls, 0, "shutdown must not launch a poll after its abort sweep");
});

test("an undelivered revocation survives its caller timeout and stays ahead of ordinary work", async () => {
  const broker = new NodeControlBroker({ commandTimeoutMs: 10 });
  broker.advertise("node-a", capability());
  const ordinary = broker.dispatch(
    "node-a", "computer-use", "click", {}, { timeoutMs: 1_000 }
  ).catch((error) => error);
  await assert.rejects(
    broker.dispatch(
      "node-a", "computer-use", "session.end", { leaseId: "lease-one" }, { timeoutMs: 10 }
    ),
    /timed out/
  );

  const revocation = await broker.poll("node-a", capability(), { timeoutMs: 10 });
  assert.equal(revocation.operation, "session.end", "revocation stays queued and is delivered first");
  assert.equal(broker.deliver("node-a", revocation.id, { result: { ok: true } }), true,
    "a detached revocation result is idempotently acknowledged");
  const next = await broker.poll("node-a", capability(), { timeoutMs: 10 });
  assert.equal(next.operation, "click");
  broker.deliver("node-a", next.id, { result: { ok: true } });
  assert.deepEqual(await ordinary, { ok: true });
  broker.close();
});

test("a delivered revocation is replayed after a lost response until its result is acknowledged", async () => {
  const broker = new NodeControlBroker({ commandTimeoutMs: 10 });
  broker.advertise("node-a", capability());
  const pendingEnd = broker.dispatch(
    "node-a", "computer-use", "session.end", { leaseId: "lease-one" }, { timeoutMs: 10 }
  );
  const firstDelivery = await broker.poll("node-a", capability(), { timeoutMs: 10 });
  assert.equal(firstDelivery.operation, "session.end");
  await assert.rejects(pendingEnd, /timed out/);

  const replay = await broker.poll("node-a", capability(), { timeoutMs: 10 });
  assert.equal(replay.id, firstDelivery.id, "reconnect receives the same idempotent revocation command");
  assert.equal(broker.deliver("node-a", replay.id, { result: { ok: true } }), true);
  assert.equal(await broker.poll("node-a", capability(), { timeoutMs: 10 }), null,
    "the authenticated ACK removes the retained revocation");
  broker.close();
});

test("timed-out queued commands are removed and can never execute later", async () => {
  const broker = new NodeControlBroker({ commandTimeoutMs: 10 });
  broker.advertise("node-a", capability());
  await assert.rejects(
    broker.dispatch("node-a", "computer-use", "click", { leaseId: "l" }),
    /timed out/
  );
  assert.equal(await broker.poll("node-a", capability(), { timeoutMs: 1 }), null);
  broker.close();
});

test("node enrollment stores only a hash and binds authentication to node id", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-node-auth-"));
  const registry = new NodeRegistry({ dir });
  const token = "a".repeat(43);
  assert.deepEqual(registry.enroll("node-a", token, {
    platform: "even_g2",
    name: "Test G2",
    capabilities: [{ id: "g2-voice-input", ready: true, operations: ["ask"], token: "discard-me" }]
  }), { created: true });
  assert.equal(registry.authenticate("node-a", token), true);
  assert.deepEqual(registry.enrollmentForToken(token), registry.enrollment("node-a"));
  assert.equal(registry.enrollmentForToken("wrong"), null);
  assert.equal(registry.authenticate("node-b", token), false);
  assert.equal(registry.authenticate("node-a", "wrong"), false);
  assert.deepEqual(registry.enroll("node-a", token), { created: false }, "a lost enrollment response is safe to retry");
  assert.throws(() => registry.enroll("node-a", "b".repeat(43)), /already enrolled/);
  assert.deepEqual(registry.enrollment("node-a"), {
    nodeId: "node-a",
    createdAt: registry.enrollment("node-a").createdAt,
    platform: "even_g2",
    name: "Test G2",
    capabilities: [{
      id: "g2-voice-input",
      ready: true,
      operations: ["ask"],
      detail: null,
      checkedAt: null
    }]
  });
  const persisted = fs.readFileSync(path.join(dir, "registry.json"), "utf8");
  assert.equal(persisted.includes(token), false, "scoped node token is hashed at rest");
  assert.equal(persisted.includes("discard-me"), false, "node enrollment metadata is capability-sanitized");
  assert.equal(registry.revoke("node-a"), true);
  assert.equal(registry.authenticate("node-a", token), false);
  assert.deepEqual(registry.enroll("node-a", "b".repeat(43)), { created: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("dispatch says which of three things is wrong: not connected, not advertised, or not ready", async () => {
  let now = Date.parse("2026-10-03T12:00:00.000Z");
  const broker = new NodeControlBroker({ now: () => now });
  await assert.rejects(broker.dispatch("never-seen", "coding-supervisor", "list", {}), /selected node is not connected \(no poll in 90 s\)/);
  broker.advertise("mac", [{ id: "computer-use", ready: true, operations: ["screenshot"] }]);
  await assert.rejects(broker.dispatch("mac", "coding-supervisor", "list", {}), /selected node does not advertise coding-supervisor/);
  broker.advertise("mac", [{ id: "coding-supervisor", ready: false, operations: ["list"], detail: "No coding workspaces chosen" }]);
  await assert.rejects(broker.dispatch("mac", "coding-supervisor", "list", {}), /selected node capability is not ready: No coding workspaces chosen/);
  assert.equal(broker.lastSeen("mac").online, true);
  now += 91_000;
  await assert.rejects(broker.dispatch("mac", "coding-supervisor", "list", {}), /not connected \(no poll in 90 s\)/);
  assert.deepEqual({ online: broker.lastSeen("mac").online, seenAt: broker.lastSeen("mac").seenAt }, { online: false, seenAt: "2026-10-03T12:00:00.000Z" });
  assert.equal(broker.lastSeen("never-seen"), null);
});

test("a long poll that returns empty at once backs off instead of spinning", async () => {
  let polls = 0;
  const worker = createNodeControlWorker({
    remote: "https://main.example", token: "t".repeat(43), nodeId: "mac", capabilities: async () => [],
    execute: async () => ({}), retryMs: 1_000,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/nodes/control/poll")) polls += 1;
      return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), body: null, text: async () => "{}", json: async () => ({}),
        arrayBuffer: async () => new TextEncoder().encode("{}").buffer };
    }
  });
  worker.start();
  await new Promise((resolve) => setTimeout(resolve, 600));
  await worker.stop();
  assert.ok(polls >= 1 && polls <= 4, `polled ${polls} times in 600 ms`);
});

test("a loose node name picks a node only when exactly one ready node matches", () => {
  const pro = { nodeId: "6f1c", name: "Spencers-MacBook-Pro" };
  const studio = { nodeId: "9a2e", name: "Studio Mac" };
  const nodes = [pro, studio];
  assert.equal(matchNodeSelector(nodes, "6F1C"), pro, "exact id");
  assert.equal(matchNodeSelector(nodes, "studio mac"), studio, "exact name");
  assert.equal(matchNodeSelector(nodes, "MacBook"), pro);
  assert.equal(matchNodeSelector(nodes, "my macbook pro"), pro);
  assert.equal(matchNodeSelector(nodes, "Spencer's MacBook"), pro);
  assert.equal(matchNodeSelector(nodes, "studio"), studio);
  assert.equal(matchNodeSelector(nodes, "mac"), null, "two match: never the first");
  assert.equal(matchNodeSelector(nodes, "my computer"), null);
  assert.equal(matchNodeSelector(nodes, "imac"), null);
  assert.equal(matchNodeSelector(nodes, null), null, "no selector with two nodes");
  assert.equal(matchNodeSelector([pro], null), pro);
});

test("dual-lane result uploader delivers small replies immediately while a large upload is stalled", { timeout: 5000 }, async (t) => {
  const ids = ["large-state", "small-reply"];
  const releaseLarge = Promise.withResolvers();
  const largeStarted = Promise.withResolvers();
  const smallDelivered = Promise.withResolvers();
  const deliveredOrder = [];

  const worker = createNodeControlWorker({
    remote: "https://main.example.test",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => [],
    retryMs: 5,
    execute: async ({ id }) => (id === "large-state" ? "A".repeat(300 * 1024) : "ok"),
    fetchImpl: async (url, { signal, body }) => {
      if (url.endsWith("/poll")) {
        if (!ids.length) return new Promise((_, reject) => signal.addEventListener("abort", reject));
        return Response.json({
          command: {
            id: ids.shift(),
            nodeId: "node-a",
            operation: "request",
            expiresAt: new Date(Date.now() + 30_000).toISOString()
          }
        });
      }
      const env = JSON.parse(body);
      if (env.commandId === "large-state") {
        largeStarted.resolve();
        await releaseLarge.promise;
        deliveredOrder.push("large-state");
        return Response.json({ ok: true });
      }
      deliveredOrder.push(env.commandId);
      smallDelivered.resolve();
      return Response.json({ ok: true });
    }
  });
  t.after(() => worker.stop());
  worker.start();

  await largeStarted.promise;
  await smallDelivered.promise;
  assert.deepEqual(deliveredOrder, ["small-reply"]);
  releaseLarge.resolve();
});

test("worker negotiates gzip for >=4KB results, leaves small results plain, and falls back on HTTP 415", { timeout: 5000 }, async (t) => {
  const ids = ["small", "big-gzip", "fallback-415", "after-415"];
  const seen = [];
  const runs = [];
  const done = Promise.withResolvers();
  let rejected415 = false;

  const worker = createNodeControlWorker({
    remote: "https://main.example.test",
    token: "scoped",
    nodeId: "node-a",
    capabilities: async () => [],
    retryMs: 5,
    execute: async ({ id }) => {
      runs.push(id);
      return id === "small" ? "tiny" : "z".repeat(6 * 1024);
    },
    fetchImpl: async (url, { signal, body, headers }) => {
      if (url.endsWith("/poll")) {
        if (!ids.length) return new Promise((_, reject) => signal.addEventListener("abort", reject));
        return Response.json({
          acceptsGzip: true,
          command: {
            id: ids.shift(),
            nodeId: "node-a",
            operation: "request",
            expiresAt: new Date(Date.now() + 30_000).toISOString()
          }
        });
      }
      const enc = headers?.["content-encoding"] ?? null;
      const decoded = enc === "gzip"
        ? JSON.parse(zlib.gunzipSync(Buffer.from(body)).toString("utf8"))
        : JSON.parse(body);
      if (decoded.commandId === "fallback-415" && enc === "gzip" && !rejected415) {
        rejected415 = true;
        return new Response(null, { status: 415 });
      }
      seen.push({ id: decoded.commandId, enc, len: decoded.result.length });
      if (seen.length === 4) done.resolve();
      return Response.json({ ok: true });
    }
  });
  t.after(() => worker.stop());
  worker.start();
  await done.promise;

  assert.deepEqual(runs, ["small", "big-gzip", "fallback-415", "after-415"]);
  assert.deepEqual(seen, [
    { id: "small", enc: null, len: 4 },
    { id: "big-gzip", enc: "gzip", len: 6144 },
    { id: "fallback-415", enc: null, len: 6144 },
    { id: "after-415", enc: null, len: 6144 }
  ]);
});

test("readJsonMaybeGzipLimited decodes gzip, rejects zip bombs over maxBytes, and rejects unsupported encodings", async () => {
  const mkReq = (buf, encoding = null) => {
    const req = Readable.from([buf]);
    req.headers = encoding ? { "content-encoding": encoding } : {};
    return req;
  };

  // Uncompressed JSON
  const plain = await readJsonMaybeGzipLimited(mkReq(Buffer.from('{"ok":true}')), 1024);
  assert.deepEqual(plain, { ok: true });

  // Valid gzip JSON
  const payload = { nodeId: "n1", commandId: "c1", result: "x".repeat(5000) };
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload)));
  const decoded = await readJsonMaybeGzipLimited(mkReq(gz, "gzip"), 10_000);
  assert.deepEqual(decoded, payload);

  // Zip bomb: tiny compressed size, decompressed exceeds maxBytes
  assert.ok(gz.length < 1000, `expected small compressed size, got ${gz.length}`);
  await assert.rejects(
    () => readJsonMaybeGzipLimited(mkReq(gz, "gzip"), 1000),
    /request body too large/
  );

  // Unsupported content-encoding
  await assert.rejects(
    () => readJsonMaybeGzipLimited(mkReq(Buffer.from("{}"), "br"), "br"),
    (err) => err?.code === "unsupported_encoding"
  );
});
