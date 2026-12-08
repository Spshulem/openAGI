import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readThreadConversation } from "../src/fleet/conversation.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { CodingStore } from "../src/coding/store.js";
import { previewImport, runImport, syncChatFromLocalTranscript } from "../src/coding/importers/index.js";
import { SUPERVISOR_PREFIX, shortHash } from "../src/fleet/contracts.js";

test("readThreadConversation prefers liveRead for Paseo threads over stale cached snapshot", async () => {
  const thread = {
    key: "paseo:srv1.agent1",
    kind: "paseo",
    id: "agent1",
    meta: {
      conversation: [
        { role: "assistant", text: "Stale message from 32h ago", at: "2026-12-07T07:16:00Z" }
      ]
    }
  };
  let liveCalled = 0;
  const result = await readThreadConversation(thread, { paths: {} }, {
    liveRead: async () => {
      liveCalled += 1;
      return [
        { role: "assistant", text: "Stale message from 32h ago", at: "2026-12-07T07:16:00Z" },
        { role: "user", text: "what is the owner wording?", at: "2026-12-08T14:56:17Z", actor: "You" },
        { role: "assistant", text: "Before switching: their dictionary still applies.", at: "2026-12-08T14:57:00Z" }
      ];
    }
  });
  assert.equal(liveCalled, 1);
  assert.equal(result.messages.length, 3);
  assert.equal(result.messages[1].role, "user");
  assert.equal(result.messages[1].text, "what is the owner wording?");
  assert.equal(result.messages[1].actor, "You");
  assert.equal(result.messages[2].text, "Before switching: their dictionary still applies.");
});

test("readThreadConversation falls back to cached Paseo snapshot when liveRead fails", async () => {
  const thread = {
    key: "paseo:srv1.agent1",
    kind: "paseo",
    id: "agent1",
    meta: {
      conversation: [
        { role: "assistant", text: "Cached fallback reply", at: "2026-12-07T07:16:00Z" }
      ]
    }
  };
  const result = await readThreadConversation(thread, { paths: {} }, {
    liveRead: async () => { throw new Error("host unreachable"); }
  });
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].text, "Cached fallback reply");
});

test("FleetSupervisor.threadConversation surfaces owner-sent [OpenAGI supervisor] messages and queued owner messages while hiding boilerplate nudges", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-owner-post-"));
  try {
    const sup = new FleetSupervisor({
      dataDir: tmpDir,
      config: { enabled: true, paseo: { enabled: true } }
    });
    const threadKey = "paseo:srv1.agent-stayvista";
    const thread = {
      key: threadKey,
      kind: "paseo",
      id: "agent-stayvista",
      title: "StayVista",
      agentStatus: "idle",
      meta: {
        provider: "claude",
        conversation: [{ role: "assistant", text: "Old cached reply", at: "2026-12-07T07:16:00Z" }]
      }
    };
    sup.lastThreads.set(threadKey, thread);
    sup.knownThreads.set(threadKey, thread);

    const sentRaw = `${SUPERVISOR_PREFIX} what is the owner wording?`;
    sup.store.recordAction({
      threadKey,
      playbook: "owner-message",
      status: "sent",
      route: "paseo-send",
      messageHash: shortHash(sentRaw),
      detail: "Paseo message and turn confirmed"
    });
    sup.store.enqueueOwnerMessage({
      threadKey,
      message: "do we have an answer here?",
      source: "owner-message"
    });

    sup.readChatTranscript = async () => ({
      key: threadKey,
      messages: [
        { role: "assistant", text: "Old cached reply", at: "2026-12-07T07:16:00Z" },
        { role: "supervisor", text: `${SUPERVISOR_PREFIX} Continue`, at: "2026-12-08T10:00:00Z" },
        { role: "supervisor", text: sentRaw, at: "2026-12-08T14:56:17Z" },
        { role: "assistant", text: "Here is the owner wording.", at: "2026-12-08T14:57:00Z" }
      ]
    });

    const conv = await sup.threadConversation(threadKey);
    assert.ok(conv);
    assert.deepEqual(
      conv.messages.map((m) => ({ role: m.role, actor: m.actor, text: m.text })),
      [
        { role: "assistant", actor: "claude via Paseo", text: "Old cached reply" },
        { role: "user", actor: "You", text: "what is the owner wording?" },
        { role: "assistant", actor: "claude via Paseo", text: "Here is the owner wording." },
        { role: "user", actor: "You · Queued", text: "do we have an answer here?" }
      ]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("GET /fleet/api/threads/:key re-reads threadDetail after live threadConversation updates status", async () => {
  let status = "idle";
  const route = createFleetRoute({
    supervisor: {
      getState: () => ({}),
      threadDetail: () => ({ key: "paseo:srv1.a1", kind: "paseo", agentStatus: status }),
      threadConversation: async () => {
        status = "running";
        return { messages: [{ id: "m1", role: "user", text: "hi", at: "2026-12-08T15:00:00Z" }] };
      }
    }
  });
  const res = await route("GET", "/fleet/api/threads/paseo%3Asrv1.a1", new URL("http://localhost/fleet/api/threads/paseo%3Asrv1.a1"));
  assert.equal(res.status, 200);
  assert.equal(res.body.thread.agentStatus, "running");
  assert.equal(res.body.thread.conversation.messages.length, 1);
});

test("runImport deduplicates local vs node-UUID hostNodeId for Paseo + Antigravity and syncChatFromLocalTranscript tails new bytes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "coding-local-dedup-"));
  try {
    const dataDir = path.join(tmpDir, "openagi");
    const paseoHome = path.join(tmpDir, "paseo");
    const agyDir = path.join(tmpDir, "antigravity");
    const convId = "conv-dedup-1111";
    const agentId = "agent-dedup-2222";

    fs.mkdirSync(path.join(paseoHome, "agents", "proj"), { recursive: true });
    fs.writeFileSync(path.join(paseoHome, "agents", "proj", `${agentId}.json`), JSON.stringify({
      id: agentId,
      title: "Dedup Probe Chat",
      provider: "antigravity",
      cwd: tmpDir,
      updatedAt: "2026-12-08T15:00:00Z",
      persistence: { provider: "antigravity", sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: convId } })}` }
    }));

    const logsDir = path.join(agyDir, "brain", convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, "transcript.jsonl");
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ type: "USER_INPUT", content: "First prompt", timestamp: "2026-12-08T09:45:00Z" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", response: "First answer", timestamp: "2026-12-08T09:46:00Z" })
    ].join("\n") + "\n");

    const store = new CodingStore({ dataDir });
    // 1. Initial import under hostNodeId: "local"
    const job1 = await runImport({
      store,
      hostNodeId: "local",
      sources: ["paseo"],
      roots: { paseoHome, antigravityDir: agyDir }
    });
    assert.equal(job1.counts.newChats, 1);
    const [chat] = store.listChats({ includeArchived: true });
    assert.ok(chat);

    // 2. Append new messages to Antigravity transcript
    fs.appendFileSync(transcriptPath, [
      JSON.stringify({ type: "USER_INPUT", content: "Second prompt after cutover", timestamp: "2026-12-08T15:05:00Z" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", response: "Second live answer", timestamp: "2026-12-08T15:06:00Z" })
    ].join("\n") + "\n");

    // 3. Re-import under real node UUID — MUST update existing chat, NOT create a duplicate!
    const preview = await previewImport({
      store,
      hostNodeId: "91d9b066-6fb7-44d0-a358-f081472cdea2",
      sources: ["paseo"],
      roots: { paseoHome, antigravityDir: agyDir }
    });
    assert.equal(preview.counts.newChats, 0);
    assert.equal(preview.counts.updatedChats, 1);

    const job2 = await runImport({
      store,
      hostNodeId: "91d9b066-6fb7-44d0-a358-f081472cdea2",
      sources: ["paseo"],
      roots: { paseoHome, antigravityDir: agyDir }
    });
    assert.equal(job2.counts.newChats, 0);
    assert.equal(job2.counts.updatedChats + job2.counts.dedupedAliases, 1);
    assert.equal(store.listChats({ includeArchived: true }).length, 1);

    // 4. Append a 3rd turn and verify O(tail) syncChatFromLocalTranscript picks it up immediately
    fs.appendFileSync(transcriptPath, JSON.stringify({
      type: "USER_INPUT",
      content: "Third live tail message",
      timestamp: "2026-12-08T15:10:00Z"
    }) + "\n");
    const tailRes = await syncChatFromLocalTranscript(store, chat.chatId, {
      roots: { antigravityDir: agyDir }
    });
    assert.equal(tailRes.synced, true);
    assert.ok(tailRes.eventsAppended >= 1);
    const events = store.readEvents(chat.chatId, { limit: 20 }).events;
    assert.ok(events.some((e) => e.text === "Third live tail message"));
    await store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
