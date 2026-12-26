// Persistent multiplexed Paseo stream bridge (@getpaseo/client@0.18.1).
// Subscribes to live agent_stream deltas and pendingPermissions on an online
// Paseo host and projects them into OpenAGI's canonical CodingStore,
// CodingApprovalStore, and SSE event bus without one-shot reconnect thrash.

import crypto from "node:crypto";
import { isLocalPaseoUrl } from "../fleet/sources/paseo.js";
import { nowIso } from "../utils.js";
import { FailoverError } from "./failover.js";
import { paseoTimelineEventIdToken } from "./importers/paseo.js";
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
        if (byNum.size < 2 && lines.length === 1) {
          const re = /(?:^|[\s;,])(?:Q(?:uestion)?\s*)?(\d+)\s*[.):-]\s*/gi;
          const matches = [];
          let m;
          while ((m = re.exec(answerText)) !== null) {
            matches.push({ num: Number(m[1]), end: m.index + m[0].length, start: m.index });
          }
          if (matches.length >= 2) {
            for (let i = 0; i < matches.length; i += 1) {
              const cur = matches[i];
              const nextStart = i + 1 < matches.length ? matches[i + 1].start : answerText.length;
              const val = answerText.slice(cur.end, nextStart).replace(/^[\s;,-]+|[\s;,-]+$/g, "").trim();
              if (val) byNum.set(cur.num, val);
            }
          }
        }
        const semiSegments = byNum.size === 0 && lines.length === 1
          ? answerText.split(/\s*;\s*/).map((s) => s.trim()).filter(Boolean)
          : [];
        const useLinePosition = byNum.size === 0 && lines.length === questions.length;
        const useSemiPosition = byNum.size === 0 && semiSegments.length === questions.length;
        const useUniversalRecommended = byNum.size === 0
          && !useLinePosition
          && !useSemiPosition
          && /^(?:yes(?:\s+to\s+all)?|all\s+(?:yes|recommended|defaults?|good)|(?:go\s+with|use|pick)\s+(?:all\s+)?(?:the\s+)?recommended|recommended(?:\s+for\s+all)?|approve\s+all|proceed\s+with\s+recommended)\b/i.test(answerText);
        const pickRecommended = (q) => {
          const opts = Array.isArray(q?.options) ? q.options : [];
          for (const opt of opts) {
            const label = String(typeof opt === "string" ? opt : (opt?.label ?? "")).trim();
            if (label && /\(recommended\)|\brecommended\b/i.test(label)) return label;
          }
          const first = String(typeof opts[0] === "string" ? opts[0] : (opts[0]?.label ?? "")).trim();
          return first || answerText;
        };
        for (let idx = 0; idx < questions.length; idx += 1) {
          const q = questions[idx];
          const key = String(q?.header || `Question ${idx + 1}`);
          const specific = byNum.get(idx + 1)
            ?? (useLinePosition ? lines[idx] : null)
            ?? (useSemiPosition ? semiSegments[idx] : null)
            ?? (useUniversalRecommended ? pickRecommended(q) : null);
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

const TOOL_STEP_ITEM_TYPES = new Set([
  "tool_call",
  "tool_use",
  "tool_step",
  "command_execution",
  "file_change",
  "mcp_tool_call"
]);

function stripUrlQueryAndAuth(raw) {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return raw;
  }
}

export function summarizePaseoToolStep(item) {
  if (!item || typeof item !== "object") return null;
  const type = String(item.type ?? "").toLowerCase();
  if (!TOOL_STEP_ITEM_TYPES.has(type)) return null;
  const rawName = item.toolName ?? item.name ?? item.tool ?? type;
  const toolName = String(rawName ?? "tool").trim().slice(0, 64) || "tool";
  const input = (item.input && typeof item.input === "object") ? item.input : ((item.arguments && typeof item.arguments === "object") ? item.arguments : {});
  let rawTarget = "";
  for (const cand of [
    item.filePath, item.path, item.file,
    input.filePath, input.file_path, input.path, input.file,
    item.command, input.command, input.cmd,
    item.pattern, input.pattern,
    item.query, input.query,
    item.url, input.url
  ]) {
    if (typeof cand === "string" && cand.trim()) {
      rawTarget = cand.trim();
      break;
    }
  }
  if (/^https?:\/\//i.test(rawTarget)) {
    rawTarget = stripUrlQueryAndAuth(rawTarget);
  }
  const firstLine = rawTarget.split(/\r?\n/, 1)[0] ?? "";
  const cappedTarget = firstLine.length > 140 ? `${firstLine.slice(0, 140)}…` : firstLine;
  const target = cappedTarget ? redactCodingText(cappedTarget).text : "";
  const rawStatus = String(item.status ?? item.state ?? "").toLowerCase();
  const status = rawStatus === "error" || rawStatus === "failed" || item.isError === true || item.error
    ? "failed"
    : (rawStatus === "completed" || rawStatus === "done" || rawStatus === "success" || rawStatus === "succeeded" || item.result !== undefined)
      ? "completed"
      : "running";
  const callId = item.callId ?? item.toolCallId ?? item.id ?? null;
  return {
    toolName,
    target,
    status,
    callId: callId !== null && callId !== undefined ? String(callId).slice(0, 96) : null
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
    this.closeEpoch = 0;
    this.reconnectTimer = null;
    this.unsubscribe = null;
    this.agentUpdateUnsub = null;
    this.agentsListSubscription = null;
    this.permissionEventsObservation = null;
    this.permissionEventsUnsub = null;
    this.timelineSubscriptions = new Map();
    this.activeTurnWaiters = new Map();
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

  _translateTimelineEvent(agentId, payload) {
    if (!payload || typeof payload !== "object") return null;
    const resolvedAgentId = payload.agentId ?? agentId;
    const ev = payload.event;
    if (!ev || typeof ev !== "object") return null;
    const ts = payload.timestamp ?? ev.timestamp ?? nowIso();
    if (ev.type === "timeline" && ev.item && typeof ev.item === "object") {
      const item = ev.item;
      const idToken = paseoTimelineEventIdToken(payload, item) ?? paseoTimelineEventIdToken(ev, item);
      if (item.type === "user_message" && typeof item.text === "string") {
        const clientMessageId = item.clientMessageId ?? ev.clientMessageId ?? payload.clientMessageId ?? item.messageId ?? null;
        return {
          agentId: resolvedAgentId,
          type: "user_message",
          text: item.text,
          ...(idToken ? { messageId: idToken } : {}),
          clientMessageId,
          timestamp: ts
        };
      }
      if (item.type === "assistant_message" && typeof item.text === "string") {
        return {
          agentId: resolvedAgentId,
          type: "assistant_message",
          text: item.text,
          ...(idToken ? { messageId: idToken } : {}),
          timestamp: ts
        };
      }
      if ((item.type === "assistant_delta" || item.type === "delta") && typeof (item.text ?? item.delta) === "string") {
        return {
          agentId: resolvedAgentId,
          type: "delta",
          text: item.text ?? item.delta,
          timestamp: ts
        };
      }
      const toolSummary = summarizePaseoToolStep(item);
      if (toolSummary) {
        return {
          agentId: resolvedAgentId,
          type: "tool_step",
          ...toolSummary,
          timestamp: ts
        };
      }
      return null;
    }
    if (ev.type === "permission_requested" && ev.request) {
      return {
        agentId: resolvedAgentId,
        type: "permission_request",
        permission: ev.request,
        timestamp: ts
      };
    }
    if (ev.type === "permission_resolved" && ev.requestId) {
      return {
        agentId: resolvedAgentId,
        type: "permission_resolved",
        requestId: ev.requestId,
        timestamp: ts
      };
    }
    if ((ev.type === "delta" || ev.type === "assistant_delta") && typeof (ev.text ?? ev.delta) === "string") {
      return {
        agentId: resolvedAgentId,
        type: "delta",
        text: ev.text ?? ev.delta,
        timestamp: ts
      };
    }
    if (ev.type === "assistant_message" && typeof ev.text === "string") {
      const idToken = paseoTimelineEventIdToken(payload, ev);
      return {
        agentId: resolvedAgentId,
        type: "assistant_message",
        text: ev.text,
        ...(idToken ? { messageId: idToken } : {}),
        timestamp: ts
      };
    }
    const topTool = summarizePaseoToolStep(ev);
    if (topTool) {
      return {
        agentId: resolvedAgentId,
        type: "tool_step",
        ...topTool,
        timestamp: ts
      };
    }
    return null;
  }

  _handleTimelineLifecycle(agentId, payload) {
    if (!payload || typeof payload !== "object") return;
    const resolvedAgentId = payload.agentId ?? agentId;
    const waiters = this.activeTurnWaiters.get(resolvedAgentId);
    if (!waiters || waiters.size === 0) return;
    const ev = payload.event;
    if (!ev || typeof ev !== "object") return;

    if (ev.type === "timeline" && ev.item?.type === "user_message") {
      const msgId = ev.item.clientMessageId ?? ev.item.messageId ?? null;
      if (msgId) {
        for (const w of waiters) {
          if (w.requestId && w.requestId === msgId) {
            w.correlated = true;
            if (ev.turnId) {
              w.turnId = ev.turnId;
              w.turnIds.add(ev.turnId);
            }
          }
        }
      }
      return;
    }

    if (ev.type === "turn_started") {
      if (ev.turnId) {
        for (const w of waiters) {
          if (w.turnIds.has(ev.turnId)) {
            w.correlated = true;
            w.turnId = ev.turnId;
          }
        }
      }
      return;
    }

    // Require positive correlation to the submitted message/turn before settling
    // a waiter so an already-running predecessor turn's completion or failure
    // never prematurely resolves a newly queued request.
    const matchingWaiters = () => {
      const matched = [];
      for (const w of waiters) {
        const matchesTurnId = Boolean(ev.turnId && w.turnIds.has(ev.turnId));
        const matchesCorrelatedWithoutTurnId = Boolean(w.correlated && !w.turnId);
        if (matchesTurnId || matchesCorrelatedWithoutTurnId) {
          matched.push(w);
        }
      }
      return matched;
    };

    if (ev.type === "turn_completed") {
      for (const w of matchingWaiters()) {
        w.resolve({
          receipt: { accepted: true, agentId: resolvedAgentId, ...(ev.turnId ?? w.turnId ? { turnId: ev.turnId ?? w.turnId } : {}) },
          replyText: null
        });
      }
      return;
    }

    if (ev.type === "turn_failed") {
      const msg = redactCodingText(String(ev.error || ev.code || "paseo_turn_failed")).text || "paseo_turn_failed";
      for (const w of matchingWaiters()) {
        w.reject(new Error(msg));
      }
      return;
    }

    if (ev.type === "turn_canceled") {
      const msg = redactCodingText(String(ev.reason || "paseo_turn_canceled")).text || "paseo_turn_canceled";
      const err = new Error(msg);
      err.code = "paseo_turn_canceled";
      for (const w of matchingWaiters()) {
        w.reject(err);
      }
    }
  }

  async _ensureAgentTimelineSubscription(agentId, { strict = false } = {}) {
    if (!agentId || !this.connected || !this.client) return;
    const existing = this.timelineSubscriptions.get(agentId);
    if (existing) {
      if (existing.ready) {
        try {
          await existing.ready;
        } catch (err) {
          this.timelineSubscriptions.delete(agentId);
          if (strict) throw err;
        }
      }
      return;
    }
    const handle = typeof this.client.agents?.ref === "function" ? this.client.agents.ref(agentId) : null;
    if (typeof handle?.timeline?.subscribe !== "function") return;
    const sub = handle.timeline.subscribe((payload) => {
      this._handleTimelineLifecycle(agentId, payload);
      const frame = this._translateTimelineEvent(agentId, payload);
      if (frame) this.handleStreamFrame(frame).catch(() => {});
    });
    const ready = sub?.ready && typeof sub.ready.then === "function" ? sub.ready : null;
    this.timelineSubscriptions.set(agentId, { sub, ready });
    if (ready) {
      try {
        await ready;
      } catch (err) {
        this.timelineSubscriptions.delete(agentId);
        try {
          if (typeof sub?.release === "function") await sub.release();
          else if (typeof sub === "function") sub();
        } catch { /* ignore */ }
        if (strict) throw err;
      }
    }
  }

  async _releaseAgentTimelineSubscription(agentId) {
    const entry = this.timelineSubscriptions.get(agentId);
    if (!entry) return;
    this.timelineSubscriptions.delete(agentId);
    try {
      if (typeof entry.sub?.release === "function") await entry.sub.release();
      else if (typeof entry.sub === "function") entry.sub();
    } catch { /* ignore */ }
  }

  _reconcilePendingPermissions(agentId, pendingPermissions, { reason = "provider_permission_cleared" } = {}) {
    if (!agentId || !Array.isArray(pendingPermissions)) return [];
    const externalId = `${this.serverId}.${agentId}`;
    const chatId = this.store?.resolveProvenance?.("paseo", this.hostNodeId, externalId);
    if (!chatId) return [];
    const latestChat = this.store?.getChat?.(chatId);
    const currentBinding = latestChat?.executionBinding ?? null;
    if (
      !latestChat
      || currentBinding?.runner !== "paseo"
      || currentBinding?.externalRef !== externalId
    ) {
      return [];
    }
    const activeIds = new Set(
      pendingPermissions
        .filter((perm) => perm && perm.id)
        .map((perm) => `apr_paseo_${perm.id}`)
    );
    const pendingCards = this.approvalStore?.list?.({ chatId, status: "pending" }) ?? [];
    const staleIds = pendingCards
      .filter((card) => card.sourceKind === "paseo" && card.approvalId.startsWith("apr_paseo_") && !activeIds.has(card.approvalId))
      .map((card) => card.approvalId);
    if (staleIds.length === 0) return [];
    if (typeof this.approvalStore?.invalidateByIds === "function") {
      return this.approvalStore.invalidateByIds(staleIds, { reason });
    }
    return [];
  }

  _handleAgentSnapshot(agent) {
    if (!agent || typeof agent !== "object" || !agent.id) return;
    const externalId = `${this.serverId}.${agent.id}`;
    const isBound = Boolean(this.store?.resolveProvenance?.("paseo", this.hostNodeId, externalId));
    const isProvisioning = this.provisioningSuccessors.has(externalId) || this.activeProvisioningCount > 0;
    const hasPendingPermissions = Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0;
    if (isBound || isProvisioning || (!agent.archivedAt && (agent.status === "running" || hasPendingPermissions))) {
      this._ensureAgentTimelineSubscription(agent.id).catch(() => {});
    }
    if (Array.isArray(agent.pendingPermissions)) {
      for (const perm of agent.pendingPermissions) {
        if (!perm || !perm.id) continue;
        this.handleStreamFrame({
          agentId: agent.id,
          type: "permission_request",
          permission: perm
        }).catch(() => {});
      }
      this._reconcilePendingPermissions(agent.id, agent.pendingPermissions);
    }
  }

  async _stopOrReloadAgent(agentId, { mode = "reload" } = {}) {
    const handle = typeof this.client?.agents?.ref === "function" ? this.client.agents.ref(agentId) : null;
    if (mode === "archive" && typeof handle?.archive === "function") {
      await handle.archive();
      this._reconcilePendingPermissions(agentId, [], { reason: "provider_agent_archived" });
      return { method: "archive", status: "archived" };
    }
    if (typeof handle?.reload === "function") {
      const refreshed = await handle.reload();
      if (refreshed?.agent) {
        this._handleAgentSnapshot(refreshed.agent);
      }
      const status = refreshed?.agent?.status ?? handle.status ?? null;
      if (status === "running" || status === "initializing") {
        const err = new Error(`Paseo agent '${agentId}' remained '${status}' after reload.`);
        err.code = "paseo_interrupt_still_running";
        throw err;
      }
      return { method: "reload", status: status ?? "idle" };
    }
    if (mode === "park" && typeof handle?.archive === "function") {
      await handle.archive();
      this._reconcilePendingPermissions(agentId, [], { reason: "provider_agent_archived" });
      return { method: "archive", status: "archived" };
    }
    if (typeof this.client?.agents?.interrupt === "function") {
      await this.client.agents.interrupt(agentId);
      return { method: "interrupt", status: "interrupted" };
    }
    return null;
  }

  async connect({ url = this.defaultUrl ?? "ws://127.0.0.1:6767/ws", password = this.defaultPassword ?? null } = {}) {
    if (this.connected) return;
    if (this.connecting) return this.connecting;
    const safeUrl = validatePaseoEndpoint(url);
    const epoch = this.closeEpoch;
    this.connecting = (async () => {
      const factory = this.clientFactory ?? (await import("@getpaseo/client")).createPaseoClient;
      if (this.closeEpoch !== epoch) return;
      const client = factory({ url: safeUrl, password, reconnect: { enabled: true }, connectTimeoutMs: 5000 });
      this.client = client;
      try {
        await client.connect();
      } catch (err) {
        if (this.client === client) this.client = null;
        try { await client.close?.(); } catch { /* ignore */ }
        throw err;
      }
      if (this.closeEpoch !== epoch) {
        if (this.client === client) this.client = null;
        try { await client.close?.(); } catch { /* ignore */ }
        return;
      }
      this.connected = true;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      if (typeof client.onStream === "function") {
        this.unsubscribe = client.onStream((frame) => {
          this.handleStreamFrame(frame).catch(() => {});
        });
      }

      if (typeof client.observeEvents === "function") {
        const obs = client.observeEvents(["agent_permission_request", "agent_permission_resolved"]);
        this.permissionEventsObservation = obs;
        if (typeof obs?.subscribe === "function") {
          this.permissionEventsUnsub = obs.subscribe({
            snapshot: () => {},
            update: (message) => {
              if (message?.type === "agent_permission_request" && message.payload?.agentId && message.payload?.request) {
                this.handleStreamFrame({
                  agentId: message.payload.agentId,
                  type: "permission_request",
                  permission: message.payload.request
                }).catch(() => {});
              } else if (message?.type === "agent_permission_resolved" && message.payload?.agentId && message.payload?.requestId) {
                this.handleStreamFrame({
                  agentId: message.payload.agentId,
                  type: "permission_resolved",
                  requestId: message.payload.requestId
                }).catch(() => {});
              }
            }
          });
        }
        if (obs?.ready && typeof obs.ready.then === "function") {
          await obs.ready.catch(() => {});
        }
        if (this.closeEpoch !== epoch) return;
      }

      if (typeof client.agents?.subscribe === "function") {
        this.agentUpdateUnsub = client.agents.subscribe((update) => {
          if (update?.kind === "upsert" && update.agent) {
            this._handleAgentSnapshot(update.agent);
          } else if (update?.kind === "remove" && update.agentId) {
            this._reconcilePendingPermissions(update.agentId, [], { reason: "provider_agent_removed" });
            this._releaseAgentTimelineSubscription(update.agentId).catch(() => {});
          }
        });
      }

      if (typeof client.agents?.list === "function") {
        try {
          const listed = await client.agents.list({ subscribe: {} });
          if (this.closeEpoch !== epoch) {
            try { await listed?.subscription?.release?.(); } catch { /* ignore */ }
            return;
          }
          this.agentsListSubscription = listed?.subscription ?? null;
          for (const entry of listed?.entries ?? []) {
            this._handleAgentSnapshot(entry?.agent ?? entry);
          }
        } catch {
          // Allow connection to proceed even if directory listing fails transiently.
        }
      }

      if (this.closeEpoch !== epoch) return;
      for (const chat of this.store?.listChats?.({ includeArchived: false }) ?? []) {
        if (this.closeEpoch !== epoch) return;
        if (chat?.executionBinding?.runner === "paseo" && this.canHandleChat(chat)) {
          const agentId = this._extractAgentId(chat);
          if (agentId) await this._ensureAgentTimelineSubscription(agentId);
        }
      }
    })();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  startAutoConnect({
    url = this.defaultUrl ?? "ws://127.0.0.1:6767/ws",
    password = this.defaultPassword ?? null,
    retryDelayMs = 3000,
    maxRetryDelayMs = 30000
  } = {}) {
    if (this.connected) return;
    const epoch = this.closeEpoch;
    let delay = Math.max(25, Number(retryDelayMs) || 3000);
    const maxDelay = Math.max(delay, Number(maxRetryDelayMs) || 30000);
    const attempt = () => {
      if (this.closeEpoch !== epoch || this.connected) return;
      this.connect({ url, password }).catch(() => {
        if (this.closeEpoch !== epoch || this.connected) return;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        const nextDelay = delay;
        delay = Math.min(maxDelay, Math.round(delay * 1.5));
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          attempt();
        }, nextDelay);
        this.reconnectTimer.unref?.();
      });
    };
    attempt();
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
          threadKey: `coding:${chatId}`,
          externalId,
          type: "delta",
          role: "assistant",
          text: safeDelta,
          executedBy: "linked:paseo",
          ts: frame.timestamp ?? nowIso()
        });
      }
      return { handled: "delta", chatId };
    }

    if (frame.type === "tool_step") {
      const toolName = String(frame.toolName ?? "tool").trim().slice(0, 64) || "tool";
      const target = frame.target ? redactCodingText(String(frame.target).split(/\r?\n/, 1)[0].slice(0, 140)).text : "";
      const status = frame.status === "completed" || frame.status === "failed" ? frame.status : "running";
      const callId = frame.callId ? String(frame.callId).slice(0, 96) : null;
      this.onEvent("coding-event", {
        chatId,
        threadKey: `coding:${chatId}`,
        externalId,
        type: "tool_step",
        toolName,
        target,
        status,
        callId,
        executedBy: "linked:paseo",
        ts: frame.timestamp ?? nowIso()
      });
      return { handled: "tool_step", chatId, toolName, status };
    }

    if (frame.type === "user_message" && typeof frame.text === "string") {
      const safeText = redactCodingText(frame.text).text;
      const clientMessageId = frame.clientMessageId ?? frame.messageId ?? null;
      if (clientMessageId) {
        const openagiKey = `openagi:${chatId}:${clientMessageId}:user`;
        const existingKeys = this.store?._existingEventKeys?.(chatId)?.keys;
        if (existingKeys?.has(openagiKey)) {
          return { handled: "user_message_deduped", chatId };
        }
      }
      const ts = frame.timestamp ?? nowIso();
      const idToken = frame.messageId ?? frame.id ?? `h:${crypto.createHash("sha256").update(`user\0${ts}\0${safeText}`).digest("hex").slice(0, 16)}`;
      const res = await this.store.appendEvent(chatId, {
        type: "message",
        role: "user",
        text: safeText,
        executedBy: "linked:paseo",
        sourceEventKey: `paseo:${externalId}:${idToken}`,
        ts
      }, { dedupe: true });
      if (res.appended) {
        this.onEvent("coding-event", { chatId, threadKey: `coding:${chatId}`, externalId, type: "message", event: res.event ?? null });
      }
      return { handled: res.appended ? "user_message" : "user_message_deduped", chatId };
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
      this.onEvent("coding-event", { chatId, threadKey: `coding:${chatId}`, externalId, type: "message", event: res.event ?? null });
      return { handled: "message", chatId };
    }

    if (frame.type === "permission_resolved" && frame.requestId) {
      const approvalId = `apr_paseo_${frame.requestId}`;
      if (typeof this.approvalStore?.invalidateByIds === "function") {
        this.approvalStore.invalidateByIds([approvalId], { reason: "provider_permission_resolved" });
      }
      return { handled: "permission_resolved", chatId, approvalId };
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
      sendTurn: async ({ chat, requestId, text, activeTurnBehavior = "queue", signal = null }) => {
        const agentId = this._extractAgentId(chat);
        if (signal?.aborted) {
          const err = new Error("Turn aborted before Paseo dispatch.");
          err.name = "AbortError";
          throw err;
        }
        if (!this.connected && this.defaultUrl) {
          await this.connect({ url: this.defaultUrl, password: this.defaultPassword });
        }
        if (!this.client || !this.connected) {
          throw new Error("Paseo stream client is not connected.");
        }
        const agentHandle = typeof this.client.agents?.ref === "function" ? this.client.agents.ref(agentId) : null;
        const hasWaitForFinish = typeof agentHandle?.waitForFinish === "function";
        await this._ensureAgentTimelineSubscription(agentId, { strict: !hasWaitForFinish });
        // Recheck cancellation after connect/subscription readiness so an abort
        // during async setup never dispatches a cancelled request to Paseo.
        if (signal?.aborted) {
          const err = new Error("Turn aborted before Paseo dispatch.");
          err.name = "AbortError";
          throw err;
        }
        if (agentHandle) {
          const handle = agentHandle;
          if (typeof handle?.send === "function") {
            const sendOpts = {
              activeTurnBehavior,
              ...(requestId ? { messageId: requestId } : {})
            };
            const canWait = this.timelineSubscriptions.has(agentId) || typeof handle.waitForFinish === "function";
            let waiter = null;
            if (canWait) {
              let resolveFn;
              let rejectFn;
              const promise = new Promise((resolve, reject) => {
                resolveFn = resolve;
                rejectFn = reject;
              });
              // Prevent unhandled rejection if waiter settles before being awaited
              promise.catch(() => {});
              const cleanupWaiter = () => {
                const set = this.activeTurnWaiters.get(agentId);
                if (set) {
                  set.delete(waiter);
                  if (set.size === 0) this.activeTurnWaiters.delete(agentId);
                }
                if (signal && onAbort) {
                  signal.removeEventListener("abort", onAbort);
                }
              };
              const onAbort = () => {
                const err = new Error("Paseo turn aborted.");
                err.name = "AbortError";
                waiter.reject(err);
              };
              waiter = {
                requestId: requestId ?? null,
                correlated: false,
                turnId: null,
                turnIds: new Set(requestId ? [`acp:${requestId}`] : []),
                settled: false,
                promise,
                resolve: (value) => {
                  if (waiter.settled) return;
                  waiter.settled = true;
                  cleanupWaiter();
                  resolveFn(value);
                },
                reject: (err) => {
                  if (waiter.settled) return;
                  waiter.settled = true;
                  cleanupWaiter();
                  rejectFn(err);
                }
              };
              if (!this.activeTurnWaiters.has(agentId)) {
                this.activeTurnWaiters.set(agentId, new Set());
              }
              this.activeTurnWaiters.get(agentId).add(waiter);
              if (signal) {
                if (signal.aborted) {
                  onAbort();
                  return await waiter.promise;
                }
                signal.addEventListener("abort", onAbort, { once: true });
              }
            }

            if (signal?.aborted) {
              const err = new Error("Turn aborted before Paseo dispatch.");
              err.name = "AbortError";
              if (waiter) waiter.reject(err);
              throw err;
            }
            let res;
            try {
              res = await handle.send(text, sendOpts);
            } catch (err) {
              if (waiter) waiter.reject(err);
              throw err;
            }
            if (waiter && res && typeof res === "object" && typeof res.turnId === "string" && res.turnId) {
              waiter.correlated = true;
              waiter.turnId = res.turnId;
              waiter.turnIds.add(res.turnId);
            }
            if (res && (typeof res.replyText === "string" || typeof res.text === "string" || res.completed === true)) {
              if (waiter) {
                waiter.resolve({ receipt: res, replyText: res.replyText ?? res.text ?? null });
              }
              return { receipt: res, replyText: res.replyText ?? res.text ?? null };
            }
            if (!waiter) {
              return { receipt: res ?? { accepted: true, agentId }, replyText: null };
            }
            if (typeof handle.waitForFinish === "function" && !waiter.settled) {
              (async () => {
                while (!waiter.settled && this.connected) {
                  try {
                    const wf = await handle.waitForFinish();
                    if (waiter.settled) return;
                    if (wf?.status === "permission") {
                      await new Promise((r) => {
                        const t = setTimeout(r, 50);
                        t.unref?.();
                      });
                      continue;
                    }
                    if (wf?.status === "idle") {
                      waiter.resolve({
                        receipt: { accepted: true, agentId, ...(waiter.turnId ? { turnId: waiter.turnId } : {}) },
                        replyText: null
                      });
                      return;
                    }
                    if (wf?.status === "error") {
                      const errText = redactCodingText(String(wf.error || wf.final?.lastError?.message || "paseo_turn_failed")).text || "paseo_turn_failed";
                      waiter.reject(new Error(errText));
                      return;
                    }
                    if (wf?.status === "timeout") {
                      waiter.reject(new Error("paseo_turn_timeout"));
                      return;
                    }
                    return;
                  } catch (err) {
                    waiter.reject(err);
                    return;
                  }
                }
              })();
            }
            return await waiter.promise;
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
        const agentId = this._extractAgentId(chat);
        const stopped = await this._stopOrReloadAgent(agentId, { mode: "reload" });
        if (!stopped) {
          throw new Error("paseo_interrupt_unsupported: Paseo client does not support agents.ref(id).reload or agents.interrupt.");
        }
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
        if (!this.connected || !this.client) {
          throw new FailoverError(
            "failover_park_unavailable",
            503,
            "Paseo client is disconnected; original session was left unchanged."
          );
        }
        const agentId = this._extractAgentId({ ...chat, executionBinding: oldBinding });
        if (!agentId) {
          throw new FailoverError("failover_park_invalid_ref", 409, "Predecessor Paseo binding lacks an agent ID.");
        }
        let stopped;
        try {
          stopped = await this._stopOrReloadAgent(agentId, { mode: "park" });
        } catch (err) {
          if (err?.code === "paseo_interrupt_still_running") {
            throw new FailoverError("failover_park_still_running", 409, err.message);
          }
          throw err;
        }
        if (!stopped) {
          throw new FailoverError(
            "failover_park_unavailable",
            503,
            "Paseo stop/reload RPC is unavailable; original session was left unchanged."
          );
        }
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
        await this._ensureAgentTimelineSubscription(newId);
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
        const agentId = this._extractAgentId({ ...chat, executionBinding: successorBinding });
        if (agentId) await this._releaseAgentTimelineSubscription(agentId);
        if (!this.connected || !this.client || !agentId) return;
        await this._stopOrReloadAgent(agentId, { mode: "archive" });
      }
    };
  }

  async _teardownSubscriptionsAndClient() {
    try { this.unsubscribe?.(); } catch { /* ignore */ }
    this.unsubscribe = null;
    try { this.agentUpdateUnsub?.(); } catch { /* ignore */ }
    this.agentUpdateUnsub = null;
    try { this.permissionEventsUnsub?.(); } catch { /* ignore */ }
    this.permissionEventsUnsub = null;
    const obs = this.permissionEventsObservation;
    this.permissionEventsObservation = null;
    try { await obs?.release?.(); } catch { /* ignore */ }
    const listSub = this.agentsListSubscription;
    this.agentsListSubscription = null;
    try { await listSub?.release?.(); } catch { /* ignore */ }
    const timelineIds = [...this.timelineSubscriptions.keys()];
    for (const aid of timelineIds) {
      await this._releaseAgentTimelineSubscription(aid);
    }
    const client = this.client;
    this.client = null;
    try { await client?.close?.(); } catch { /* ignore */ }
  }

  async close() {
    this.closeEpoch += 1;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const pendingConnect = this.connecting;
    this.streamRedactors.clear();
    this.activeProvisioningCount = 0;
    this.preCreateFrames.clear();
    this.provisioningSuccessors.clear();
    for (const waiters of this.activeTurnWaiters.values()) {
      for (const w of [...waiters]) {
        w.reject(new Error("paseo_bridge_closed"));
      }
    }
    this.activeTurnWaiters.clear();
    await this._teardownSubscriptionsAndClient();
    if (pendingConnect) {
      try { await pendingConnect; } catch { /* ignore */ }
      await this._teardownSubscriptionsAndClient();
    }
  }
}
