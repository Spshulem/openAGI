// Persistent multiplexed Paseo stream bridge (@getpaseo/client@0.18.1).
// Subscribes to live agent_stream deltas and pendingPermissions on an online
// Paseo host and projects them into OpenAGI's canonical CodingStore,
// CodingApprovalStore, and SSE event bus without one-shot reconnect thrash.

import { isLocalPaseoUrl } from "../fleet/sources/paseo.js";
import { nowIso } from "../utils.js";
import { FailoverError } from "./failover.js";
import { StreamingSecretRedactor, redactCodingText } from "./redact.js";
import { WriteRouteRefusedError } from "./write-router.js";

function validatePaseoEndpoint(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl ?? "ws://127.0.0.1:6767/ws");
  } catch {
    throw new Error("Invalid Paseo endpoint");
  }
  if (!["ws:", "wss:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("Invalid Paseo endpoint");
  }
  if (parsed.protocol === "ws:" && !isLocalPaseoUrl(parsed.href)) {
    throw new Error("Remote Paseo endpoints require wss");
  }
  return parsed.href;
}

export function buildPaseoPermissionResponse(perm, { decision, answer } = {}) {
  const cleanDecision = String(decision ?? "").trim();
  const cleanAnswer = typeof answer === "string" ? answer.trim() : answer;

  if (perm?.kind === "question") {
    if (/^(?:deny|denied|reject|cancel|no)$/i.test(cleanDecision) && !cleanAnswer) {
      return { behavior: "deny" };
    }
    const questions = Array.isArray(perm?.input?.questions)
      ? perm.input.questions
      : (Array.isArray(perm?.questions) ? perm.questions : []);
    let answers = {};
    if (cleanAnswer && typeof cleanAnswer === "object" && !Array.isArray(cleanAnswer)) {
      if (questions.length > 0) {
        for (let idx = 0; idx < questions.length; idx += 1) {
          const key = String(questions[idx]?.header || `Question ${idx + 1}`);
          const val = cleanAnswer[key];
          if (typeof val !== "string" || !val.trim()) {
            const err = new Error(
              `This prompt has ${questions.length} questions; provide an explicit answer for every question (missing "${key}").`
            );
            err.code = "incomplete_question_answers";
            err.status = 400;
            throw err;
          }
          answers[key] = val.trim();
        }
      } else {
        answers = cleanAnswer;
      }
    } else {
      const answerText = String(cleanAnswer ?? cleanDecision ?? "").trim();
      if (questions.length === 1) {
        if (!answerText) {
          const err = new Error("An answer is required for this question.");
          err.code = "incomplete_question_answers";
          err.status = 400;
          throw err;
        }
        const key = String(questions[0]?.header || "Question 1");
        answers[key] = answerText;
      } else if (questions.length > 1) {
        const lines = answerText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const byNum = new Map();
        for (const l of lines) {
          const m = /^(?:Q(?:uestion)?\s*)?(\d+)\s*[.):-]\s*(.+)$/i.exec(l);
          if (m) byNum.set(Number(m[1]), m[2].trim());
        }
        const useLinePosition = byNum.size === 0 && lines.length === questions.length;
        for (let idx = 0; idx < questions.length; idx += 1) {
          const q = questions[idx];
          const key = String(q?.header || `Question ${idx + 1}`);
          const specific = byNum.get(idx + 1) ?? (useLinePosition ? lines[idx] : null);
          if (!specific) {
            const err = new Error(
              `This prompt has ${questions.length} questions; reply with numbered answers (1: ..., 2: ...) so every question is answered.`
            );
            err.code = "incomplete_question_answers";
            err.status = 400;
            throw err;
          }
          answers[key] = specific;
        }
      } else {
        answers.answer = answerText;
      }
    }
    return { behavior: "allow", updatedInput: { answers } };
  }

  const actions = Array.isArray(perm?.actions) ? perm.actions : [];
  const matchTarget = (String(cleanAnswer || cleanDecision)).toLowerCase();
  const matchedAction = actions.find((a) => {
    const idLower = String(a?.id ?? "").trim().toLowerCase();
    const labelLower = String(a?.label ?? "").trim().toLowerCase();
    return Boolean(matchTarget) && (idLower === matchTarget || labelLower === matchTarget);
  });
  const isAllow = matchedAction
    ? matchedAction.behavior !== "deny"
    : /^(?:allow|approve|approved|accept|yes|proceed|go ahead|ok|okay)$/i.test(cleanDecision);

  if (isAllow) {
    const allowAction = matchedAction ?? actions.find((a) => a?.behavior === "allow");
    return {
      behavior: "allow",
      ...(allowAction?.id ? { selectedActionId: String(allowAction.id) } : {})
    };
  }
  const denyAction = matchedAction ?? actions.find((a) => a?.behavior === "deny");
  const denyMessage = typeof cleanAnswer === "string" && cleanAnswer ? cleanAnswer : undefined;
  return {
    behavior: "deny",
    ...(denyAction?.id ? { selectedActionId: String(denyAction.id) } : {}),
    ...(denyMessage ? { message: denyMessage } : {})
  };
}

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
    this.activeProvisioningCount = 0;
    this.preCreateFrames = new Map();
    this.provisioningSuccessors = new Map();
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
    const safeUrl = validatePaseoEndpoint(url);
    this.connecting = (async () => {
      const factory = this.clientFactory ?? (await import("@getpaseo/client")).createPaseoClient;
      this.client = factory({ url: safeUrl, password, reconnect: { enabled: true }, connectTimeoutMs: 5000 });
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
    if (!chatId) {
      if (this.provisioningSuccessors.has(externalId)) {
        const buf = this.provisioningSuccessors.get(externalId);
        if (buf.length < 500) buf.push(frame);
        return { handled: "buffered", externalId };
      }
      if (this.activeProvisioningCount > 0) {
        let buf = this.preCreateFrames.get(externalId);
        if (!buf) {
          buf = [];
          this.preCreateFrames.set(externalId, buf);
        }
        if (buf.length < 500) buf.push(frame);
        return { handled: "buffered", externalId };
      }
      return null;
    }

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
      const latestChat = this.store.getChat(chatId);
      const currentBinding = latestChat?.executionBinding ?? null;
      if (
        !latestChat
        || currentBinding?.runner !== "paseo"
        || currentBinding?.externalRef !== externalId
      ) {
        return { handled: "ignored_retired_binding", chatId, externalId };
      }
      const perm = frame.permission;
      const rawQuestions = Array.isArray(perm.input?.questions)
        ? perm.input.questions
        : (Array.isArray(perm.questions) ? perm.questions : []);
      const questions = rawQuestions
        .filter((q) => q && typeof q === "object")
        .slice(0, 8)
        .map((q, idx) => ({
          header: redactCodingText(String(q.header || `Question ${idx + 1}`)).text.slice(0, 80),
          question: redactCodingText(String(q.question || q.prompt || q.text || "")).text.slice(0, 400),
          options: Array.isArray(q.options)
            ? q.options.slice(0, 8).map((opt) => (
                typeof opt === "string"
                  ? { label: redactCodingText(opt).text.slice(0, 120) }
                  : {
                      label: redactCodingText(String(opt?.label ?? opt?.value ?? "")).text.slice(0, 120),
                      ...(opt?.description ? { description: redactCodingText(String(opt.description)).text.slice(0, 240) } : {})
                    }
              )).filter((o) => o.label)
            : [],
          multiSelect: Boolean(q.multiSelect)
        }));
      const defaultTitle = perm.title
        ?? perm.name
        ?? (questions[0]?.question || questions[0]?.header || "Tool permission requested");
      const cardOptions = Array.isArray(perm.actions) && perm.actions.length > 0
        ? perm.actions.map((a) => a.label)
        : (questions.length === 1 && questions[0].options.length > 0
            ? questions[0].options.map((o) => o.label)
            : ["Approve", "Deny"]);
      const card = this.approvalStore.raise({
        approvalId: `apr_paseo_${perm.id}`,
        chatId,
        sourceKind: "paseo",
        kind: perm.kind ?? "tool",
        title: redactCodingText(defaultTitle).text,
        command: perm.command ?? perm.input?.command ? redactCodingText(perm.command ?? perm.input?.command).text : null,
        filePath: perm.filePath ?? perm.input?.file_path ? redactCodingText(perm.filePath ?? perm.input?.file_path).text : null,
        options: cardOptions,
        ...(questions.length > 0 ? { questions } : {}),
        onResolve: async ({ decision, answer }) => {
          const latestChat = this.store.getChat(chatId);
          const expectedRef = `${this.serverId}.${agentId}`;
          const currentBinding = latestChat?.executionBinding ?? null;
          if (
            !latestChat
            || currentBinding?.runner !== "paseo"
            || currentBinding?.externalRef !== expectedRef
          ) {
            const err = new Error(`Approval belongs to retired execution binding ${expectedRef}; current binding is ${currentBinding?.runner ?? "none"}/${currentBinding?.externalRef ?? "none"}.`);
            err.code = "approval_binding_retired";
            err.status = 409;
            throw err;
          }
          const response = buildPaseoPermissionResponse(perm, { decision, answer });
          const api = this.client?.agents ?? this.client;
          if (!this.client || !this.connected) {
            throw new Error("Paseo stream client is not connected; cannot deliver permission response.");
          }
          if (typeof api?.respondToPermissionAndWait === "function") {
            await api.respondToPermissionAndWait(agentId, perm.id, response, 10_000);
            return { behavior: response.behavior };
          }
          if (typeof api?.respondToPermission === "function") {
            await api.respondToPermission(agentId, perm.id, response);
            return { behavior: response.behavior };
          }
          if (typeof api?.respondPermission === "function") {
            await api.respondPermission(agentId, perm.id, response);
            return { behavior: response.behavior };
          }
          const agentRef = typeof this.client?.agents?.ref === "function"
            ? this.client.agents.ref(agentId)
            : (typeof this.client?.agent === "function" ? this.client.agent(agentId) : null);
          if (typeof agentRef?.respondToPermission === "function") {
            await agentRef.respondToPermission({ requestId: perm.id, response });
            return { behavior: response.behavior };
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
        if (typeof this.client.agents?.ref === "function") {
          const handle = this.client.agents.ref(agentId);
          if (typeof handle?.send === "function") {
            const sendOpts = {
              activeTurnBehavior,
              ...(requestId ? { messageId: requestId } : {})
            };
            const res = await handle.send(text, sendOpts);
            return { receipt: res ?? { accepted: true, agentId }, replyText: res?.replyText ?? res?.text ?? null };
          }
        }
        if (typeof this.client.agents?.sendPrompt === "function") {
          const res = await this.client.agents.sendPrompt(agentId, {
            prompt: text,
            clientMessageId: requestId,
            activeTurnBehavior
          });
          return { receipt: res, replyText: res?.replyText ?? null };
        }
        throw new Error("Paseo client does not support agents.ref(id).send or agents.sendPrompt.");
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
      if (targetRunner !== "paseo") {
        throw new FailoverError(
          "failover_target_runner_unsupported",
          400,
          `Paseo bridge can only provision 'paseo' successors (got '${targetRunner}').`
        );
      }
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
        this.activeProvisioningCount += 1;
        let created;
        try {
          created = await this.client.agents.create({
            config: { provider: providerSpec },
            cwd: workspace?.cwd ?? undefined,
            title: chat.title,
            prompt: brief ? `Continuing prior context:\n${brief}` : undefined
          });
        } finally {
          this.activeProvisioningCount = Math.max(0, this.activeProvisioningCount - 1);
        }
        const newId = created?.id ?? created?.agentId ?? null;
        if (!newId) {
          if (this.activeProvisioningCount === 0) this.preCreateFrames.clear();
          return null;
        }
        const externalRef = `${this.serverId}.${newId}`;
        const earlyFrames = this.preCreateFrames.get(externalRef) ?? [];
        this.preCreateFrames.delete(externalRef);
        if (this.activeProvisioningCount === 0) this.preCreateFrames.clear();
        this.provisioningSuccessors.set(externalRef, earlyFrames);
        return { externalRef, mode: "linked_live" };
      },
      commitSuccessor: async ({ successorBinding }) => {
        const externalRef = successorBinding?.externalRef ?? null;
        if (!externalRef) return;
        const buffered = this.provisioningSuccessors.get(externalRef);
        this.provisioningSuccessors.delete(externalRef);
        if (!Array.isArray(buffered) || buffered.length === 0) return;
        for (const frame of buffered) {
          await this.handleStreamFrame(frame);
        }
      },
      cleanupSuccessor: async ({ chat, successorBinding }) => {
        const externalRef = successorBinding?.externalRef ?? null;
        if (externalRef) this.provisioningSuccessors.delete(externalRef);
        if (!successorBinding?.runner) return;
        if (successorBinding.runner !== "paseo") return;
        if (!this.connected || typeof this.client?.agents?.interrupt !== "function") return;
        const agentId = this._extractAgentId({ ...chat, executionBinding: successorBinding });
        if (agentId) await this.client.agents.interrupt(agentId);
      }
    };
  }

  async close() {
    this.connected = false;
    this.streamRedactors.clear();
    this.activeProvisioningCount = 0;
    this.preCreateFrames.clear();
    this.provisioningSuccessors.clear();
    try { this.unsubscribe?.(); } catch { /* ignore */ }
    this.unsubscribe = null;
    try { await this.client?.close?.(); } catch { /* ignore */ }
    this.client = null;
  }
}
