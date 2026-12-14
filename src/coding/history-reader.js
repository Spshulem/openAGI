import path from "node:path";
import { readJsonFile } from "../file-utils.js";
import { readThreadConversation } from "../fleet/conversation.js";
import { sanitizeConversationMessages } from "../fleet/sources/coding.js";
import { redactSecrets } from "../fleet/contracts.js";
import { CodingStore, isValidChatId } from "./store.js";

// This reader never constructs a store: constructor recovery and index writes
// belong to the sole writer. The input is a canonical ID, never a path.
export async function readHistoryPage(dataDir, command, localNodeId = "local") {
  if (command?.capability !== "coding-history" || command.operation !== "page") {
    throw new Error("unsupported history request");
  }
  const { key, limit, before } = command.payload ?? {};
  const id = typeof key === "string" && key.startsWith("coding:") ? key.slice(7) : null;
  if (!isValidChatId(id) || !Number.isInteger(limit) || limit < 1 || limit > 200 ||
      (before != null && !/^(?:seq:)?\d{1,15}$/.test(before))) {
    throw new Error("invalid history page");
  }
  const dir = path.join(dataDir, "coding");
  const root = path.join(dir, "chats", id);
  const chat = readJsonFile(path.join(root, "meta.json"), null);
  if (chat?.chatId !== id || chat.archivedAt || !["local", localNodeId].includes(chat.hostNodeId) ||
      chat.executionState !== "direct_owned") return {};
  const codingStore = {
    dir,
    getChat: () => chat,
    readEvents: (_, options) => CodingStore.readEventPage(path.join(root, "events.jsonl"), options)
  };
  const conversation = await readThreadConversation({ key, id, kind: "coding" }, {}, { codingStore, limit, before });
  const messages = sanitizeConversationMessages(conversation.messages);
  if (!messages.length) return {};
  const lastAgent = messages.findLast(m => m.role === "assistant");
  const lastOwner = messages.findLast(m => m.role === "user");
  const excerpt = m => m ? { text: m.text.slice(-1600), at: m.at } : null;
  if (!before) {
    const queue = readJsonFile(path.join(dir, "queues", id + ".json"), null);
    const seen = new Set(messages.map(m => m.text.trim()));
    for (const item of (queue?.items ?? []).slice(-30)) {
      if (!["queued", "dispatching", "held", "waiting_for_host", "failed_recoverable", "failed_terminal"].includes(item.status)) continue;
      const text = redactSecrets(String(item.text ?? "")).trim().slice(0, 16000);
      if (!text || seen.has(text) || !item.requestId) continue;
      seen.add(text);
      const status = item.status.startsWith("failed") ? "Send failed" : item.status === "dispatching" ? "Sending" : "Queued";
      messages.push({ id: "coding-queue:" + item.requestId, role: "user", actor: "You · " + status,
        at: item.updatedAt ?? item.createdAt, text });
    }
  }
  return {
    key, kind: "coding", title: redactSecrets(chat.title ?? ""), agentStatus: chat.status,
    lastAgentMessage: excerpt(lastAgent), lastOwnerMessage: excerpt(lastOwner),
    lastOwnerAt: lastOwner?.at, lastActivityAt: chat.updatedAt,
    conversation: { ...conversation, messages }
  };
}
