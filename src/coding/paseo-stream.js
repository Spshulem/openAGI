// Persistent multiplexed Paseo stream bridge (@getpaseo/client@0.18.1).
// Subscribes to live agent_stream deltas and pendingPermissions on an online
// Paseo host and projects them into OpenAGI's canonical CodingStore,
// CodingApprovalStore, and SSE event bus without one-shot reconnect thrash.

import { nowIso } from "../utils.js";
import { FailoverError } from "./failover.js";
import { StreamingSecretRedactor, redactCodingText } from "./redact.js";
import { WriteRouteRefusedError } from "./write-router.js";

export class PaseoStreamBridge {
  constructor({
    store,
    approvalStore,
    hostNodeId = "local",
    serverId = "local",
    url = null,
    password = null,
    clientFactory = null,
    onEvent = () => {}
  } = {}) {
    this.store = store;
    this.approvalStore = approvalStore;
    this.hostNodeId = hostNodeId;
    this.serverId = serverId;
    this.defaultUrl = url;
    this.defaultPassword = password;
    this.clientFactory = clientFactory;
    this.onEvent = onEvent;
    this.client = null;
    this.connected = false;
    this.connecting = null;
    this.unsubscribe = null;
    this.streamRedactors = new Map();
  }

  canHandleChat(chat) {
    const chatHost = chat?.executionBinding?.hostNodeId ?? chat?.hostNodeId ?? "local";
    const hostMatches = chatHost === this.hostNodeId || chatHost === "local";
    if (!hostMatches) return false;
    const rawRef = String(chat?.executionBinding?.externalRef ?? "");
    const dotIdx = rawRef.indexOf(".");
    if (dotIdx > 0) {
      const refServerId = rawRef.slice(0, dotIdx);
      if (refServerId !== this.serverId) return false;
    }
    return true;
  }

  _extractAgentId(chat) {
    if (!this.canHandleChat(chat)) {
      const chatHost = chat?.executionBinding?.hostNodeId ?? chat?.hostNodeId ?? "local";
      throw new WriteRouteRefusedError(
        "paseo_host_mismatch",
        `Paseo bridge for host '${this.hostNodeId}' (server '${this.serverId}') cannot route chat bound to '${chatHost}' (${chat?.executionBinding?.externalRef ?? "unbound"}).`,
        { status: 501 }
      );
    }
    const rawRef = String(chat?.executionBinding?.externalRef ?? "");
    return rawRef.includes(".") ? rawRef.split(".").slice(1).join(".") : rawRef;
  }

  async connect({ url = this.defaultUrl ?? "ws://127.0.0.1:6767/ws", password = this.defaultPassword ?? null } = {}) {
    if (this.connected) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const factory = this.clientFactory ?? (await import("@getpaseo/client")).createPaseoClient;
      this.client = factory({ url, password, reconnect: { enabled: true }, connectTimeoutMs: 5000 });
      await this.client.connect();
      this.connected = true;

      if (typeof this.client.onStream === "function") {
        this.unsubscribe = this.client.onStream((frame) => {
          this.handleStreamFrame(frame).catch(() => {});
        });
      }
    })();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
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
      let redactor = this.streamRedactors.get(chatId);
      if (!redactor) {
        redactor = new StreamingSecretRedactor();
        this.streamRedactors.set(chatId, redactor);
      }
      const safeDelta = redactor.push(String(frame.text ?? frame.delta ?? ""));
      if (safeDelta) {
        this.onEvent("coding-event", {
          chatId,
          type: "delta",
          role: "assistant",
          text: safeDelta,
          executedBy: "linked:paseo",
          ts: frame.timestamp ?? nowIso()
        });
      }
      return { handled: "delta", chatId };
    }

    if (frame.type === "assistant_message" && typeof frame.text === "string") {
      const redactor = this.streamRedactors.get(chatId);
      if (redactor) {
        const flushed = redactor.flush();
        this.streamRedactors.delete(chatId);
        if (flushed.delta) {
          this.onEvent("coding-event", {
            chatId,
            type: "delta",
            role: "assistant",
            text: flushed.delta,
            executedBy: "linked:paseo",
            ts: frame.timestamp ?? nowIso()
          });
        }
      }
      const safeText = redactCodingText(frame.text).text;
      const res = await this.store.appendEvent(chatId, {
        type: "message",
        role: "assistant",
        text: safeText,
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
        title: redactCodingText(perm.title ?? perm.name ?? "Tool permission requested").text,
        command: perm.command ?? perm.input?.command ? redactCodingText(perm.command ?? perm.input?.command).text : null,
        filePath: perm.filePath ?? perm.input?.file_path ? redactCodingText(perm.filePath ?? perm.input?.file_path).text : null,
        options: Array.isArray(perm.actions) ? perm.actions.map((a) => a.label) : ["Approve", "Deny"],
        onResolve: async ({ decision, answer }) => {
          const response = { decision, answer };
          const api = this.client?.agents ?? this.client;
          if (!this.client || !this.connected) {
            throw new Error("Paseo stream client is not connected; cannot deliver permission response.");
          }
          if (typeof api?.respondToPermissionAndWait === "function") {
            await api.respondToPermissionAndWait(agentId, perm.id, response, 10_000);
            return;
          }
          if (typeof api?.respondToPermission === "function") {
            await api.respondToPermission(agentId, perm.id, response);
            return;
          }
          if (typeof api?.respondPermission === "function") {
            await api.respondPermission(agentId, perm.id, response);
            return;
          }
          const agentRef = typeof this.client?.agent === "function" ? this.client.agent(agentId) : null;
          if (typeof agentRef?.respondToPermission === "function") {
            await agentRef.respondToPermission({ requestId: perm.id, response });
            return;
          }
          throw new Error("Paseo client does not support respondToPermission RPC.");
        }
      });
      return { handled: "permission", chatId, approvalId: card.approvalId };
    }

    return null;
  }

  // Adapter matching CodingWriteRouter's runner interface for linked_live Paseo chats.
  asWriteRunner() {
    return {
      canHandle: (chat) => this.canHandleChat(chat),
      sendTurn: async ({ chat, requestId, text, activeTurnBehavior = "queue" }) => {
        const agentId = this._extractAgentId(chat);
        if (!this.connected && this.defaultUrl) {
          await this.connect({ url: this.defaultUrl, password: this.defaultPassword });
        }
        if (!this.client || !this.connected) {
          throw new Error("Paseo stream client is not connected.");
        }
        const res = await this.client.agents.sendPrompt(agentId, {
          prompt: text,
          clientMessageId: requestId,
          activeTurnBehavior
        });
        return { receipt: res, replyText: res?.replyText ?? null };
      },
      interruptTurn: async ({ chat }) => {
        if (!this.canHandleChat(chat)) {
          throw new Error("paseo_interrupt_host_mismatch: Paseo bridge cannot interrupt a chat on another host.");
        }
        if (!this.connected && this.defaultUrl) {
          await this.connect({ url: this.defaultUrl, password: this.defaultPassword });
        }
        if (!this.client || !this.connected) {
          throw new Error("paseo_interrupt_unavailable: Paseo stream client is not connected.");
        }
        if (typeof this.client.agents?.interrupt !== "function") {
          throw new Error("paseo_interrupt_unsupported: Paseo client does not support agents.interrupt.");
        }
        const agentId = this._extractAgentId(chat);
        await this.client.agents.interrupt(agentId);
      }
    };
  }

  createFailoverCallbacks() {
    const assertTargetHostMatches = (targetRunner, hostNodeId) => {
      if (targetRunner !== "paseo") return;
      const targetHost = hostNodeId ?? this.hostNodeId ?? "local";
      if (targetHost !== this.hostNodeId && targetHost !== "local") {
        throw new FailoverError(
          "failover_target_host_mismatch",
          501,
          `Paseo bridge for host '${this.hostNodeId}' cannot provision successor on host '${targetHost}'.`
        );
      }
    };
    return {
      validateTarget: async ({ targetRunner, hostNodeId }) => {
        assertTargetHostMatches(targetRunner, hostNodeId);
      },
      parkOldWriter: async ({ chat, oldBinding }) => {
        if (!oldBinding?.runner) return;
        if (oldBinding.runner !== "paseo") {
          throw new FailoverError(
            "failover_park_unsupported",
            409,
            `Cannot safely park predecessor runner '${oldBinding.runner}' through Paseo bridge; stop the active session before failing over.`
          );
        }
        if (!this.canHandleChat({ ...chat, executionBinding: oldBinding })) {
          throw new FailoverError(
            "failover_park_host_mismatch",
            501,
            `Paseo bridge for '${this.hostNodeId}' cannot park predecessor on host '${oldBinding.hostNodeId ?? chat?.hostNodeId ?? "unknown"}'.`
          );
        }
        if (!this.connected && this.defaultUrl) {
          await this.connect({ url: this.defaultUrl, password: this.defaultPassword });
        }
        if (!this.connected || typeof this.client?.agents?.interrupt !== "function") {
          throw new FailoverError(
            "failover_park_unavailable",
            503,
            "Paseo interrupt RPC is unavailable; original session was left unchanged."
          );
        }
        const agentId = this._extractAgentId({ ...chat, executionBinding: oldBinding });
        if (!agentId) {
          throw new FailoverError("failover_park_invalid_ref", 409, "Predecessor Paseo binding lacks an agent ID.");
        }
        await this.client.agents.interrupt(agentId);
      },
      createSuccessor: async ({ chat, targetRunner, targetProvider, targetModel, hostNodeId, brief }) => {
        if (targetRunner !== "paseo") return null;
        assertTargetHostMatches(targetRunner, hostNodeId);
        if (!this.connected && this.defaultUrl) {
          await this.connect({ url: this.defaultUrl, password: this.defaultPassword });
        }
        if (!this.connected || typeof this.client?.agents?.create !== "function") return null;
        const workspace = chat.workspaceId
          ? this.store.listWorkspaces().find((w) => w.workspaceId === chat.workspaceId)
          : null;
        const providerSpec = targetModel ? `${targetProvider}/${targetModel}` : targetProvider;
        const created = await this.client.agents.create({
          config: { provider: providerSpec },
          cwd: workspace?.cwd ?? undefined,
          title: chat.title,
          prompt: brief ? `Continuing prior context:\n${brief}` : undefined
        });
        const newId = created?.id ?? created?.agentId ?? null;
        if (!newId) return null;
        return { externalRef: `${this.serverId}.${newId}`, mode: "linked_live" };
      }
    };
  }

  async close() {
    this.connected = false;
    this.streamRedactors.clear();
    try { this.unsubscribe?.(); } catch { /* ignore */ }
    this.unsubscribe = null;
    try { await this.client?.close?.(); } catch { /* ignore */ }
    this.client = null;
  }
}
