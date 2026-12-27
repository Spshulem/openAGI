import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PaseoLiveHub,
  parsePaseoThreadKey,
  translatePaseoLiveTimelineEvent
} from "../src/fleet/paseo-live-stream.js";
import { deliverPaseo } from "../src/fleet/paseo-delivery.js";
import { paseoThread } from "../src/fleet/sources/paseo.js";

test("parsePaseoThreadKey splits serverId and agentId", () => {
  assert.deepEqual(
    parsePaseoThreadKey("paseo:srv_YPz-2GSDPtzJ.7b5d4232-1e1b-491e-81a9-0d4ef7d01df5"),
    { serverId: "srv_YPz-2GSDPtzJ", agentId: "7b5d4232-1e1b-491e-81a9-0d4ef7d01df5" }
  );
  assert.equal(parsePaseoThreadKey("coding:abc"), null);
  assert.equal(parsePaseoThreadKey("paseo:no-dot"), null);
});

test("translatePaseoLiveTimelineEvent emits state, thinking, tool_step, delta, and message", () => {
  assert.equal(
    translatePaseoLiveTimelineEvent({ event: { type: "turn_started", turnId: "t1" } })[0].event,
    "state"
  );
  assert.deepEqual(
    translatePaseoLiveTimelineEvent({ event: { type: "timeline", item: { type: "thinking", text: "Checking styles" } } })[0].data.text,
    "Checking styles"
  );
  const tool = translatePaseoLiveTimelineEvent({
    event: { type: "timeline", item: { type: "tool_call", callId: "c1", name: "shell", input: { command: "git status" }, status: "running" } }
  })[0];
  assert.equal(tool.event, "tool_step");
  assert.equal(tool.data.callId, "c1");
  assert.equal(tool.data.toolName, "shell");
  assert.equal(tool.data.status, "running");

  const delta = translatePaseoLiveTimelineEvent({
    event: { type: "timeline", item: { type: "assistant_delta", text: "Hello " } }
  })[0];
  assert.equal(delta.event, "delta");
  assert.equal(delta.data.text, "Hello ");

  const msg = translatePaseoLiveTimelineEvent({
    event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "Done!" } }
  })[0];
  assert.equal(msg.event, "message");
  assert.equal(msg.data.message.role, "assistant");
  assert.equal(msg.data.message.text, "Done!");
});

test("PaseoLiveHub buffers events and resolves pollEvents immediately on arrival", async () => {
  let pushEvent;
  let aborted = false;
  const hub = new PaseoLiveHub({
    idleTtlMs: 2_000,
    subscribeFn: async ({ signal, onEvent }) => {
      pushEvent = onEvent;
      await new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        }, { once: true });
      });
    }
  });
  const pollPromise = hub.pollEvents("paseo:srv1.agent1", { after: 0, waitMs: 5_000, coalesceMs: 10 });
  await new Promise((r) => setTimeout(r, 15));
  pushEvent("thinking", { text: "Planning", ts: new Date().toISOString() });
  pushEvent("tool_step", { toolName: "shell", target: "npm test", status: "running", callId: "c1" });
  const res = await pollPromise;
  assert.equal(res.cursor, 2);
  assert.equal(res.events.length, 2);
  assert.equal(res.events[0].event, "thinking");
  assert.equal(res.events[1].event, "tool_step");

  const next = await hub.pollEvents("paseo:srv1.agent1", { after: 2, waitMs: 0 });
  assert.equal(next.events.length, 0);
  hub.close();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(aborted, true);
});

test("deliverPaseo fastAck returns immediately after ref.send without waiting 15s", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-fast-ack-"));
  try {
    let timelineCalls = 0;
    let sendCalls = 0;
    const fakeAgent = {
      id: "agent-1",
      status: "idle",
      updatedAt: "2026-12-27T00:00:00.000Z",
      cwd: "/workspace/repo",
      workspaceId: "workspace",
      pendingPermissions: []
    };
    const fakeRef = {
      refresh: async () => {},
      current: () => fakeAgent,
      send: async () => {
        sendCalls += 1;
        return { messageId: "msg-1" };
      },
      timeline: {
        refetch: async () => {
          timelineCalls += 1;
          return { agent: fakeAgent, entries: [], epoch: "e1", endCursor: { seq: 1 } };
        }
      }
    };
    const factory = () => ({
      connect: async () => {},
      close: async () => {},
      hosts: { list: async () => ({ self: { serverId: "srv1" }, hosts: [] }) },
      agents: { ref: () => fakeRef }
    });
    const t0 = Date.now();
    const res = await deliverPaseo({
      config: { paseo: { enabled: true } },
      thread: paseoThread(fakeAgent, "srv1"),
      text: "Hello agent",
      store: { dir },
      actionId: "act-1",
      base: { playbook: "owner-message", messageHash: "hash1" },
      fastAck: true,
      factory
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, "sent");
    assert.equal(res.fastAck, true);
    assert.equal(sendCalls, 1);
    assert.equal(timelineCalls, 1, "fastAck should not block polling the timeline for 15s");
    assert.ok(elapsed < 2_000, `Expected fast return, got ${elapsed}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
