// Persistent multiplexed Paseo stream bridge (@getpaseo/client@0.18.1).
// Subscribes to live agent_stream deltas and pendingPermissions on an online
// Paseo host and projects them into OpenAGI's canonical CodingStore,
// CodingApprovalStore, and SSE event bus without one-shot reconnect thrash.

import { nowIso } from "../utils.js";

export class PaseoStreamBridge {
  constructor({
    store,
    approvalStore,
    hostNodeId = "local",
    serverId = "local",
    clientFactory = null,
    onEvent = () => {}
  } = {}) {
    this.store = store;
    this.approvalStore = approvalStore;
    this.hostNodeId = hostNodeId;
    this.serverId = serverId;
    this.clientFactory = clientFactory;
    this.onEvent = onEvent;
    this.client = null;
    this.connected = false;
    this.unsubscribe = null;
  }

  async connect({ url = "ws://127.0.0.1:6767/ws", password = null } = {}) {
    if (this.connected) return;
    const factory = this.clientFactory ?? (await import("@getpaseo/client")).createPaseoClient;
    this.client = factory({ url, password, reconnect: { enabled: true }, connectTimeoutMs: 5000 });
    await this.client.connect();
    this.connected = true;

    if (typeof this.client.onStream === "function") {
      this.unsubscribe = this.client.onStream((frame) => {
        this.handleStreamFrame(frame).catch(() => {});
      });
    }
  }

  async handleStreamFrame(frame) {
    if (!frame || typeof frame !== "object") return null;
    const agentId = frame.agentId ?? frame.agent?.id;
    if (!agentId) return null;

    const externalId = `${this.serverId}.${agentId}`;
    const chatId = this.store.resolveProvenance("paseo", this.hostNodeId, externalId);
    if (!chatId) return null;

    if (frame.type === "delta" || frame.type === "assistant_delta") {
      this.onEvent("coding-event", {
        chatId,
        type: "delta",
        role: "assistant",
        text: String(frame.text ?? frame.delta ?? ""),
        executedBy: "linked:paseo",
        ts: frame.timestamp ?? nowIso()
      });
      return { handled: "delta", chatId };
    }

    if (frame.type === "assistant_message" && typeof frame.text === "string") {
      const res = await this.store.appendEvent(chatId, {
        type: "message",
        role: "assistant",
        text: frame.text,
        executedBy: "linked:paseo",
        sourceEventKey: `paseo:${externalId}:${frame.messageId ?? frame.id ?? Date.now()}`,
        ts: frame.timestamp ?? nowIso()
      }, { dedupe: true });
      this.onEvent("coding-event", { chatId, type: "message", event: res.event ?? null });
      return { handled: "message", chatId };
    }

    if (frame.type === "permission_request" && frame.permission) {
      const perm = frame.permission;
      const card = this.approvalStore.raise({
        approvalId: `apr_paseo_${perm.id}`,
        chatId,
        sourceKind: "paseo",
        kind: perm.kind ?? "tool",
        title: perm.title ?? perm.name ?? "Tool permission requested",
        command: perm.command ?? perm.input?.command ?? null,
        filePath: perm.filePath ?? perm.input?.file_path ?? null,
        options: Array.isArray(perm.actions) ? perm.actions.map((a) => a.label) : ["Approve", "Deny"],
        onResolve: async ({ decision, answer }) => {
          if (typeof this.client?.agents?.respondPermission === "function") {
            await this.client.agents.respondPermission(agentId, perm.id, { decision, answer });
          }
        }
      });
      return { handled: "permission", chatId, approvalId: card.approvalId };
    }

    return null;
  }

  // Adapter matching CodingWriteRouter's runner interface for linked_live Paseo chats.
  asWriteRunner() {
    return {
      sendTurn: async ({ chat, requestId, text, activeTurnBehavior = "queue" }) => {
        if (!this.client || !this.connected) {
          throw new Error("Paseo stream client is not connected.");
        }
        const rawRef = String(chat.executionBinding?.externalRef ?? "");
        const agentId = rawRef.includes(".") ? rawRef.split(".").slice(1).join(".") : rawRef;
        const res = await this.client.agents.sendPrompt(agentId, {
          prompt: text,
          clientMessageId: requestId,
          activeTurnBehavior
        });
        return { receipt: res, replyText: res?.replyText ?? null };
      },
      interruptTurn: async ({ chat }) => {
        if (!this.client || !this.connected) return;
        const rawRef = String(chat.executionBinding?.externalRef ?? "");
        const agentId = rawRef.includes(".") ? rawRef.split(".").slice(1).join(".") : rawRef;
        if (typeof this.client.agents?.interrupt === "function") {
          await this.client.agents.interrupt(agentId);
        }
      }
    };
  }

  async close() {
    this.connected = false;
    try { this.unsubscribe?.(); } catch { /* ignore */ }
    this.unsubscribe = null;
    try { await this.client?.close?.(); } catch { /* ignore */ }
    this.client = null;
  }
}
