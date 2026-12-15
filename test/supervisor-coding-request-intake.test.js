import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FleetSupervisor } from "../src/fleet/supervisor.js";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-intake-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Requests intake includes owner turns from canonical coding chats", () => {
  const chatId = "chat_01a00000-0000-7000-8000-000000000001";
  const events = [
    {
      eventId: "evt-owner",
      type: "message",
      role: "user",
      text: "Upload the sales video and record the external receipt.",
      ts: "2026-12-15T10:00:00.000Z"
    },
    {
      eventId: "evt-reply",
      type: "message",
      role: "assistant",
      text: "The upload is still blocked; no receipt exists yet.",
      ts: "2026-12-15T10:01:00.000Z"
    }
  ];
  const codingStore = {
    listAllChats: () => [{ chatId, lastSeq: events.length, executionState: "linked_live" }],
    readAllEvents: (id) => id === chatId ? events : []
  };
  const supervisor = new FleetSupervisor({
    dataDir: tempDir({ after() {} }),
    runtime: { codingStore },
    config: { paseo: { enabled: false } },
    deps: { getSupervisorChatMessages: () => [] }
  });

  const messages = supervisor.getSupervisorChatMessages();
  assert.equal(messages.filter((message) => message.role === "user").length, 1);
  assert.equal(messages[0].metadata.authority.kind, "owner");
  assert.equal(messages[0].id, "evt-owner");

  const ledger = supervisor.getRequests({ now: Date.parse("2026-12-15T12:00:00.000Z"), windowDays: 30 });
  assert.equal(ledger.items.length, 1);
  assert.equal(ledger.items[0].rootMessageId, "evt-owner");
  assert.equal(ledger.items[0].threadKey, null);
  assert.match(ledger.items[0].lastReply, /no receipt/i);
});

test("coding intake cache refreshes only when the chat sequence changes", () => {
  const chatId = "chat_01a00000-0000-7000-8000-000000000002";
  const events = [{
    eventId: "evt-owner",
    type: "message",
    role: "user",
    text: "Verify the recorder release build.",
    ts: "2026-12-15T10:00:00.000Z"
  }];
  let reads = 0;
  const codingStore = {
    listAllChats: () => [{ chatId, lastSeq: events.length }],
    readAllEvents: () => { reads += 1; return events; }
  };
  const supervisor = new FleetSupervisor({
    dataDir: tempDir({ after() {} }),
    runtime: { codingStore },
    deps: { getSupervisorChatMessages: () => [] }
  });

  supervisor.getSupervisorChatMessages();
  supervisor.getSupervisorChatMessages();
  assert.equal(reads, 1);
  events.push({
    eventId: "evt-reply",
    type: "message",
    role: "assistant",
    text: "The result is pending verification.",
    ts: "2026-12-15T10:01:00.000Z"
  });
  codingStore.listAllChats = () => [{ chatId, lastSeq: events.length }];
  supervisor.getSupervisorChatMessages();
  assert.equal(reads, 2);
});
