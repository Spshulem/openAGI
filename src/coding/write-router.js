// Single-writer CodingWriteRouter: every live turn to a canonical coding chat
// passes through here. Performs fail-closed external writer preflight (Codex
// locks, codexAppOwned/codexExecBarred, Claude peer/Conductor, Paseo ownership,
// host reachability) and enforces monotonic WriterLeaseManager fencing tokens.

import fs from "node:fs";
import { createHash } from "node:crypto";
import { CONDUCTOR_CODEX_ORIGINATOR, codexAppOwned, codexExecBarred } from "../fleet/contracts.js";
import { isModelUnavailableError, isProviderEnvOrConfigError, pickHealthyProviderAndModel, probeProxyAvailableProviders } from "../fleet/proxy-health.js";
import { buildRedactedHandoffBrief } from "./failover.js";
import { normalizePriorityProvider, planSwitchBack } from "../fleet/provider-priority.js";
import { LeaseConflictError } from "./leases.js";
import { StreamingSecretRedactor, redactCodingText, stripSecretFields } from "./redact.js";
import { provenanceKey } from "./store.js";
import { sourceTurn } from "./source-turn.js";

function workspaceForChat(store, chat) {
  return chat?.workspaceId
    ? store.listWorkspaces().find((w) => w.workspaceId === chat.workspaceId) ?? null
    : null;
}

function directTarget(chat, workspace) {
  const binding = chat?.executionBinding;
  // The runner prefers the workspace directory, which can change without
  // changing either the workspace ID or the binding.
  const cwd = workspace?.cwd ?? binding?.cwd;
  return createHash("sha256").update(JSON.stringify([chat?.workspaceId, chat?.executionState,
    binding?.runner, binding?.hostNodeId ?? chat?.hostNodeId, chat?.provider, binding?.provider,
    binding?.nativeSessionId ?? chat?.metadata?.nativeSessionId ?? binding?.externalRef, binding?.cwd, cwd])).digest("hex");
}

function assertDeferredTarget(chat, workspace, expected) {
  if (expected && (expected !== directTarget(chat, workspace) || chat?.archivedAt || chat?.status === "closed")) {
    throw new WriteRouteRefusedError("target_changed", "The destination changed while queued. Review this message before sending.");
  }
}

function checkExternalTurn(chat) {
  const source = sourceTurn(chat);
  if (!source?.fresh) return;
  if (!source.sameWriter) {
    throw new WriteRouteRefusedError("writer_locked", "Paseo is active on a different session. Check the handoff before sending.");
  }
  throw new WriteRouteRefusedError("source_turn_active", "Waiting for the current Paseo turn to finish.");
}

export class WriteRouteRefusedError extends Error {
  constructor(code, message, { status = 409, retryable = false, detail = null } = {}) {
    super(message);
    this.name = "WriteRouteRefusedError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.detail = detail;
  }
}

export class CodingWriteRouter {
  constructor({
    store,
    leaseManager,
    runners = {},
    isHostOnline = () => true,
    readCodexWriterLocks = () => new Set(),
    readClaudeLivePeers = () => new Map(),
    isDirectory = (dir) => { try { return Boolean(dir && fs.statSync(dir).isDirectory()); } catch { return false; } },
    onEvent = () => {},
    env = process.env,
    fetchImpl = globalThis.fetch,
    autoFailoverOnModelUnavailable = true,
    onTurnSettled = null,
    getPreferences = null,
    readExhaustedProviders = null
  } = {}) {
    if (!store) throw new Error("CodingWriteRouter requires store.");
    if (!leaseManager) throw new Error("CodingWriteRouter requires leaseManager.");
    this.store = store;
    this.leaseManager = leaseManager;
    this.runners = new Map(Object.entries(runners));
    this.isHostOnline = isHostOnline;
    this.readCodexWriterLocks = readCodexWriterLocks;
    this.readClaudeLivePeers = readClaudeLivePeers;
    this.isDirectory = isDirectory;
    this.onEvent = onEvent;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.autoFailoverOnModelUnavailable = autoFailoverOnModelUnavailable !== false;
    this.onTurnSettled = typeof onTurnSettled === "function" ? onTurnSettled : null;
    // Provider priority (preferences.providerPriority) and live quota state.
    this.getPreferences = typeof getPreferences === "function" ? getPreferences : () => null;
    this.readExhaustedProviders = typeof readExhaustedProviders === "function" ? readExhaustedProviders : null;
    this.inFlightRequests = new Map();
  }

  registerRunner(name, runner) {
    this.runners.set(String(name).toLowerCase(), runner);
  }

  hasRunner(chat) {
    const runnerKey = String(chat?.executionBinding?.runner ?? chat?.provider ?? "").toLowerCase();
    const runner = this.runners.get(runnerKey);
    if (!runner || typeof runner.sendTurn !== "function") return false;
    if (typeof runner.canHandle === "function" && !runner.canHandle(chat)) return false;
    return true;
  }

  async preflight(chat, { deferredTarget = null } = {}) {
    const workspace = workspaceForChat(this.store, chat);
    assertDeferredTarget(chat, workspace, deferredTarget);
    checkExternalTurn(chat);
    if (!chat) {
      throw new WriteRouteRefusedError("chat_not_found", "Chat not found.", { status: 404 });
    }
    if (chat.executionState === "history_only") {
      throw new WriteRouteRefusedError(
        "history_only",
        "Chat is read-only imported history; verify resume or start a follow-up chat.",
        { status: 409, detail: chat.historyOnlyReason ?? "unverified" }
      );
    }

    const hostNodeId = chat.executionBinding?.hostNodeId ?? chat.hostNodeId ?? "local";
    if (!this.isHostOnline(hostNodeId)) {
      throw new WriteRouteRefusedError(
        "host_offline",
        `Host ${hostNodeId} is currently offline; turn held safely in hub queue.`,
        { status: 503, retryable: true }
      );
    }

    const runnerKey = String(chat.executionBinding?.runner ?? chat.provider ?? "").toLowerCase();
    const externalRef = chat.executionBinding?.externalRef ?? null;
    if (runnerKey === "codex") {
      const locks = await this.readCodexWriterLocks(hostNodeId);
      if (locks instanceof Set ? locks.has(externalRef) : Boolean(locks?.[externalRef])) {
        throw new WriteRouteRefusedError("writer_locked", "Codex session is locked by another writer.", { status: 409 });
      }
      const shape = { kind: "codex", meta: chat.metadata ?? {} };
      if (chat.metadata?.originator === CONDUCTOR_CODEX_ORIGINATOR) {
        throw new WriteRouteRefusedError("writer_locked", "Conductor-owned Codex thread cannot be resumed directly.", { status: 409 });
      }
      if (codexAppOwned(shape) || codexExecBarred(shape)) {
        throw new WriteRouteRefusedError("writer_locked", "Codex CLI ownership is unverified or app-owned.", { status: 409 });
      }
      if (workspace?.cwd && !(await this.isDirectory(workspace.cwd, hostNodeId))) {
        throw new WriteRouteRefusedError("cwd_missing", "Workspace directory no longer exists on host.", { status: 409 });
      }
    }

    if (runnerKey === "claude") {
      if (chat.metadata?.conductorHosted === true || chat.metadata?.entrypoint === "sdk-ts") {
        throw new WriteRouteRefusedError("writer_locked", "Conductor-hosted Claude session cannot be resumed directly.", { status: 409 });
      }
      const peers = await this.readClaudeLivePeers(hostNodeId);
      if (chat.executionState === "verified_resumable" && peers instanceof Map && peers.has(externalRef)) {
        throw new WriteRouteRefusedError("writer_locked", "A live Claude process already holds this session; use peer-relay.", { status: 409 });
      }
    }

    if (runnerKey === "direct") {
      // Direct runner must never collide with an external writer lock or live
      // Claude peer on the same native session id.
      const nativeId = chat.executionBinding?.nativeSessionId ?? chat.metadata?.nativeSessionId ?? externalRef;
      const directProvider = String(chat.provider ?? "").toLowerCase();
      if (nativeId && directProvider !== "claude") {
        const locks = await this.readCodexWriterLocks(hostNodeId);
        if (locks instanceof Set ? locks.has(nativeId) : Boolean(locks?.[nativeId])) {
          throw new WriteRouteRefusedError("writer_locked", "External writer active on native session; waiting for this writer to finish.", { retryable: true, detail: { target: directTarget(chat, workspace) } });
        }
      }
      if (nativeId && directProvider === "claude") {
        const peers = await this.readClaudeLivePeers(hostNodeId);
        const peerActive = peers instanceof Map
          ? peers.has(nativeId)
          : (peers instanceof Set ? peers.has(nativeId) : Boolean(peers?.[nativeId]));
        if (peerActive) {
          throw new WriteRouteRefusedError("writer_locked", "External Claude process active on native session; waiting for this writer to finish.", { retryable: true, detail: { target: directTarget(chat, workspace) } });
        }
      }
    }

    const runner = this.runners.get(runnerKey);
    if (!runner || typeof runner.sendTurn !== "function") {
      throw new WriteRouteRefusedError(
        "runner_unavailable",
        `No live runner registered for '${runnerKey || "unknown"}'.`,
        { status: 501 }
      );
    }
    if (typeof runner.canHandle === "function" && !runner.canHandle(chat)) {
      throw new WriteRouteRefusedError(
        "runner_host_mismatch",
        `Live runner '${runnerKey}' cannot target host '${hostNodeId}' (${externalRef ?? "unbound"}).`,
        { status: 501 }
      );
    }
    if (typeof runner.preflight === "function") {
      try {
        await runner.preflight(chat);
      } catch (error) {
        if (runnerKey !== "direct" || error?.code !== "codex_sandbox_unavailable" || error.promptSubmitted !== false) throw error;
        throw new WriteRouteRefusedError(error.code, error.message + " Waiting for host recovery.", {
          status: 503, retryable: true, detail: { target: directTarget(chat, workspace) }
        });
      }
    }
    return { runnerKey, runner, hostNodeId, workspace };
  }

  async sendTurn({ chatId, requestId, text, senderDevice = "mac", activeTurnBehavior = "queue", signal = null, deferredTarget = null } = {}) {
    const inflightKey = chatId && requestId ? `${chatId}\0${requestId}` : null;
    if (inflightKey && this.inFlightRequests.has(inflightKey)) {
      return await this.inFlightRequests.get(inflightKey);
    }
    const work = this._executeTurn({ chatId, requestId, text, senderDevice, activeTurnBehavior, signal, deferredTarget });
    if (inflightKey) this.inFlightRequests.set(inflightKey, work);
    try {
      return await work;
    } finally {
      if (inflightKey && this.inFlightRequests.get(inflightKey) === work) {
        this.inFlightRequests.delete(inflightKey);
      }
    }
  }

  async _readExhausted() {
    if (!this.readExhaustedProviders) return [];
    try {
      const list = await this.readExhaustedProviders();
      return Array.isArray(list) ? list : (list instanceof Set ? [...list] : []);
    } catch {
      return [];
    }
  }

  // Switch-back at a turn boundary: a native chat that was moved down the
  // provider priority list returns to a higher provider once that provider is
  // no longer exhausted (after the minimum dwell). Explicitly chosen providers
  // (no failover/switch history) are never moved. Returns the context brief to
  // prepend to the runner prompt when the chat moved, else null.
  async _maybeSwitchBack(chat, requestId) {
    if (this.env?.OPENAGI_DIRECT_CODEX_CHATGPT_ONLY === "1") return null;
    if (chat?.executionBinding?.runner !== "direct" || chat.executionState !== "direct_owned" || chat.archivedAt) return null;
    const meta = chat.metadata ?? {};
    if (!meta.failoverFromProvider && !meta.providerSwitchedAt) return null;
    const preferences = this.getPreferences();
    if (!preferences) return null;
    const switchedAtMs = Date.parse(meta.providerSwitchedAt ?? "");
    const { target } = planSwitchBack({
      preferences,
      currentProvider: chat.provider,
      unavailable: await this._readExhausted(),
      switchedAtMs: Number.isFinite(switchedAtMs) ? switchedAtMs : null
    });
    if (!target) return null;
    const fromProvider = normalizePriorityProvider(chat.provider) ?? String(chat.provider ?? "");
    const fromModel = String(chat.model ?? chat.executionBinding?.model ?? "").trim() || null;
    const brief = buildRedactedHandoffBrief(this.store, chat.chatId ?? chat.id);
    const id = chat.chatId ?? chat.id;
    await this.store.appendEvent(id, {
      type: "failover_handoff",
      role: "system",
      text: `Switched back in-place from ${fromProvider}/${fromModel || "unknown"} to ${target.provider}/${target.model}: the higher-priority provider has capacity again.`,
      executedBy: "openagi:provider-priority",
      sourceEventKey: `openagi:${id}:${requestId}:switch-back`
    }, { dedupe: true });
    this.store.updateChat(id, {
      provider: target.provider,
      model: target.model,
      executionBinding: {
        ...(chat.executionBinding ?? {}),
        kind: "direct_runner",
        mode: "direct_owned",
        runner: "direct",
        provider: target.provider,
        model: target.model,
        externalRef: id,
        nativeSessionId: null,
        resumeCommand: null
      },
      metadata: {
        ...meta,
        provider: target.provider,
        model: target.model,
        nativeSessionId: null,
        resumeCommand: null,
        failoverFromProvider: fromProvider,
        failoverFromModel: fromModel,
        providerSwitchedAt: new Date().toISOString()
      }
    });
    this.onEvent("coding-event", { op: "failover", chatId: id, requestId, fromProvider, fromModel, toProvider: target.provider, toModel: target.model, switchBack: true });
    return { brief, fromProvider, fromModel, toProvider: target.provider, toModel: target.model };
  }

  async _executeTurn({ chatId, requestId, text, senderDevice = "mac", activeTurnBehavior = "queue", signal = null, deferredTarget = null } = {}) {
    const revalidateDeferredTarget = (currentChat) => {
      if (!deferredTarget) return;
      const latest = currentChat === undefined ? this.store.getChat(chatId) : currentChat;
      assertDeferredTarget(latest, workspaceForChat(this.store, latest), deferredTarget);
    };
    let chat = this.store.getChat(chatId);
    let { runnerKey, runner, hostNodeId, workspace } = await this.preflight(chat, { deferredTarget });

    const lease = this.leaseManager.acquire({
      chatId,
      holderKind: `${chat.executionState}:${runnerKey}`,
      hostNodeId,
      requestId
    });
    if (lease?.reentrant) {
      throw new LeaseConflictError(
        "lease_held",
        `Writer lease for chat ${chatId} is already active for request ${requestId}.`,
        { holder: lease, retryable: true }
      );
    }

    const turnController = new AbortController();
    const forwardCallerAbort = () => turnController.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) turnController.abort(signal.reason);
      else signal.addEventListener("abort", forwardCallerAbort, { once: true });
    }

    let leaseLostError = null;
    let leaseInterruptPromise = null;
    let leaseInterruptError = null;
    const ttlMs = Math.max(1000, Number(this.leaseManager.defaultTtlMs) || 600_000);
    const renewEveryMs = Math.max(25, Math.floor(ttlMs / 4));
    const renewTimer = setInterval(() => {
      try {
        this.leaseManager.renew({ chatId, leaseId: lease.leaseId, ttlMs });
      } catch (err) {
        leaseLostError = err;
        clearInterval(renewTimer);
        if (typeof runner.interruptTurn === "function") {
          leaseInterruptPromise = Promise.resolve()
            .then(() => runner.interruptTurn({ chat }))
            .then((res) => {
              if (res && res.ok === false) {
                throw new Error(`interruption_failed: ${res.reason ?? "unconfirmed"}`);
              }
            })
            .catch((iErr) => {
              leaseInterruptError = iErr instanceof Error ? iErr : new Error(String(iErr));
            });
        } else if (typeof runner.interrupt === "function") {
          leaseInterruptPromise = Promise.resolve()
            .then(() => runner.interrupt(chatId))
            .catch((iErr) => {
              leaseInterruptError = iErr instanceof Error ? iErr : new Error(String(iErr));
            });
        }
        turnController.abort(err);
      }
    }, renewEveryMs);
    renewTimer.unref?.();

    try {
      // Revalidate binding AFTER acquiring write authority so a failover that
      // completed during async preflight never dispatches to a parked predecessor.
      const freshChat = this.store.getChat(chatId);
      revalidateDeferredTarget(freshChat);
      if (!freshChat) {
        throw new WriteRouteRefusedError("chat_not_found", `Unknown chatId: ${chatId}`, { status: 404 });
      }
      const bindingChanged = JSON.stringify(freshChat.executionBinding ?? null) !== JSON.stringify(chat.executionBinding ?? null)
        || freshChat.executionState !== chat.executionState
        || freshChat.workspaceId !== chat.workspaceId;
      if (bindingChanged) {
        chat = freshChat;
        ({ runnerKey, runner, hostNodeId, workspace } = await this.preflight(chat, { deferredTarget }));
      }
      checkExternalTurn(freshChat);
      let runnerText = text;
      const switchedBack = await this._maybeSwitchBack(chat, requestId);
      if (switchedBack) {
        chat = this.store.getChat(chatId) ?? chat;
        if (switchedBack.brief) {
          runnerText = `[Context before switching back from ${switchedBack.fromProvider}/${switchedBack.fromModel || "previous model"} to ${switchedBack.toProvider}/${switchedBack.toModel}]\n${switchedBack.brief}\n\n[Continue user request]\n${text}`;
        }
      }
      let userProviderNorm = String(
        chat.provider
        ?? (typeof chat.executionBinding?.externalRef === "string" && chat.executionBinding.externalRef.startsWith("direct:")
            ? chat.executionBinding.externalRef.split(":")[1]
            : "")
      ).toLowerCase();
      const userEventKey = `openagi:${chatId}:${requestId}:user`;
      // Record the user prompt in canonical history without granting a direct
      // native-reconciliation allowance yet; only confirmed submissions become
      // eligible so pre-submit failures (e.g., auth/init errors) cannot suppress
      // later identical native messages.
      const userAppended = await this.store.appendEvent(chatId, {
        type: "message",
        role: "user",
        text,
        executedBy: `${chat.executionState}:${runnerKey}`,
        sourceEventKey: userEventKey
      }, { dedupe: true });
      const turnStartedAt = userAppended?.event?.ts ?? new Date().toISOString();

      if (turnController.signal.aborted) {
        const err = new Error("Turn cancelled before runner dispatch.");
        err.code = "turn_cancelled";
        throw err;
      }
      if (leaseLostError) throw leaseLostError;
      this.leaseManager.assertValid({ chatId, fencingToken: lease.fencingToken });
      // Workspace edits don't need the writer lease and could have landed while
      // the user event was written. Check once more before starting the runner.
      revalidateDeferredTarget();

      const deltaRedactor = new StreamingSecretRedactor();
      let lastDeltaShape = "string";
      let emittedSubstantiveDelta = false;
      const noteEmittedDelta = (chunk) => {
        const textChunk = typeof chunk === "string" ? chunk.trim() : "";
        if (!textChunk) return;
        // Claude CLI emits an `assistant` text delta containing the API error
        // string right before rejecting with `is_error: true`. Do not treat a
        // pure model-unavailable error banner as substantive output that blocks
        // single-turn automatic provider failover.
        if (!isModelUnavailableError(textChunk)) {
          emittedSubstantiveDelta = true;
        }
      };
      const emitSafeDelta = (rawDelta) => {
        if (typeof rawDelta === "string") {
          noteEmittedDelta(rawDelta);
          lastDeltaShape = "string";
          const safe = deltaRedactor.push(rawDelta);
          if (safe) this.onEvent("coding-event", { op: "delta", chatId, requestId, delta: safe });
          return;
        }
        if (rawDelta && typeof rawDelta === "object") {
          if (typeof rawDelta.delta === "string") {
            noteEmittedDelta(rawDelta.delta);
            lastDeltaShape = "delta_obj";
            const safe = deltaRedactor.push(rawDelta.delta);
            if (safe) {
              const sanitized = stripSecretFields(rawDelta).value;
              this.onEvent("coding-event", {
                op: "delta",
                chatId,
                requestId,
                delta: {
                  ...sanitized,
                  delta: safe,
                  ...(typeof rawDelta.text === "string" ? { text: deltaRedactor.emittedText() } : {})
                }
              });
            }
            return;
          }
          if (typeof rawDelta.text === "string") {
            noteEmittedDelta(rawDelta.text);
            lastDeltaShape = "text_obj";
            const safe = deltaRedactor.push(rawDelta.text);
            if (safe) {
              const sanitized = stripSecretFields(rawDelta).value;
              this.onEvent("coding-event", { op: "delta", chatId, requestId, delta: { ...sanitized, text: safe } });
            }
            return;
          }
          emittedSubstantiveDelta = true;
          this.onEvent("coding-event", { op: "delta", chatId, requestId, delta: stripSecretFields(rawDelta).value });
        }
      };

      let userReconciliationRecorded = false;
      const markUserPromptSubmitted = () => {
        if (userReconciliationRecorded) return;
        userReconciliationRecorded = true;
        if (runnerKey === "direct" && userProviderNorm) {
          this.store.recordDirectReconciliation?.(chatId, {
            provider: userProviderNorm,
            role: "user",
            text,
            sourceEventKey: userEventKey,
            ts: userAppended?.event?.ts ?? new Date().toISOString()
          });
        }
      };

      const invokeRunnerTurn = (turnChat, turnText) => runner.sendTurn({
        chat: turnChat,
        workspace,
        requestId,
        text: turnText,
        senderDevice,
        activeTurnBehavior,
        fencingToken: lease.fencingToken,
        signal: turnController.signal,
        onPromptSubmitted: markUserPromptSubmitted,
        onDelta: (delta) => {
          if (leaseLostError) throw leaseLostError;
          this.leaseManager.assertValid({ chatId, fencingToken: lease.fencingToken });
          emitSafeDelta(delta);
        }
      });

      let result;
      try {
        result = await invokeRunnerTurn(chat, runnerText);
      } catch (err) {
        // A failed turn hook wakes the supervisor but isn't part of the
        // transcript it scans. Record a narrow provider rejection only when
        // the driver observed no tool activity. Omit the upstream response,
        // which can contain account details.
        if (runnerKey === "direct" && this.autoFailoverOnModelUnavailable
          && this.env?.OPENAGI_DIRECT_CODEX_CHATGPT_ONLY === "1"
          && chat.provider === "claude" && !emittedSubstantiveDelta && err?.toolActivityObserved === false
          && !turnController.signal.aborted && !leaseLostError
          && /^(?:API Error:\s*)?503\s+(?:Service Unavailable:\s*)?auth_(?:unavailable|not_found):\s*no auth available\s*\(providers=claude[,)]/i.test(err?.message ?? "")) {
          this.leaseManager.assertValid({ chatId, fencingToken: lease.fencingToken });
          await this.store.appendEvent(chatId, {
            type: "error", role: "system", executedBy: "openagi:direct-auth",
            text: "503 auth_unavailable: no auth available (providers=claude)",
            sourceEventKey: `openagi:${chatId}:${requestId}:auth-rejected`
          }, { dedupe: true });
        }
        const providerConfigErr = isProviderEnvOrConfigError(err?.message);
        if (
          runnerKey === "direct"
          && this.autoFailoverOnModelUnavailable
          && this.env?.OPENAGI_DIRECT_CODEX_CHATGPT_ONLY !== "1"
          && !emittedSubstantiveDelta && err?.toolActivityObserved !== true
          && !turnController.signal.aborted
          && !leaseLostError
          && (isModelUnavailableError(err?.message) || providerConfigErr)
        ) {
          const proxyHealth = await probeProxyAvailableProviders({
            env: this.env,
            fetchImpl: this.fetchImpl
          });
          const fromProvider = String(chat.provider ?? "").trim().toLowerCase() || null;
          const fromModel = String(chat.model ?? chat.executionBinding?.model ?? "").trim() || null;
          const picked = pickHealthyProviderAndModel({
            failedProvider: fromProvider,
            failedModel: fromModel,
            proxyHealth,
            preferences: this.getPreferences(),
            forceCrossProvider: providerConfigErr,
            exhaustedProviders: await this._readExhausted()
          });
          if (picked) {
            let retryText = text;
            if (picked.sameProvider) {
              await this.store.appendEvent(chatId, {
                type: "failover_handoff",
                role: "system",
                text: `Auto-switched unavailable model ${fromModel || "unknown"} to ${picked.model} on ${picked.provider}.`,
                executedBy: "openagi:auto-failover",
                sourceEventKey: `openagi:${chatId}:${requestId}:auto-failover`
              }, { dedupe: true });
              this.store.updateChat(chatId, {
                model: picked.model,
                executionBinding: {
                  ...(chat.executionBinding ?? {}),
                  model: picked.model
                },
                metadata: {
                  ...(chat.metadata ?? {}),
                  model: picked.model
                }
              });
            } else {
              const brief = buildRedactedHandoffBrief(this.store, chatId);
              await this.store.appendEvent(chatId, {
                type: "failover_handoff",
                role: "system",
                text: `Auto-failed over in-place from ${fromProvider || "unknown"}/${fromModel || "unknown"} to ${picked.provider}/${picked.model} because the previous provider/model was unavailable.`,
                executedBy: "openagi:auto-failover",
                sourceEventKey: `openagi:${chatId}:${requestId}:auto-failover`
              }, { dedupe: true });
              this.store.updateChat(chatId, {
                executionState: "direct_owned",
                historyOnlyReason: null,
                provider: picked.provider,
                model: picked.model,
                executionBinding: {
                  ...(chat.executionBinding ?? {}),
                  kind: "direct_runner",
                  mode: "direct_owned",
                  runner: "direct",
                  provider: picked.provider,
                  model: picked.model,
                  externalRef: chatId,
                  nativeSessionId: null,
                  resumeCommand: null
                },
                metadata: {
                  ...(chat.metadata ?? {}),
                  provider: picked.provider,
                  model: picked.model,
                  nativeSessionId: null,
                  resumeCommand: null,
                  failoverFromProvider: fromProvider,
                  failoverFromModel: fromModel,
                  providerSwitchedAt: new Date().toISOString()
                }
              });
              if (brief) {
                retryText = `[Context before automatic provider failover from ${fromProvider || "previous provider"}/${fromModel || "previous model"} to ${picked.provider}/${picked.model}]\n${brief}\n\n[Continue user request]\n${text}`;
              }
            }
            userProviderNorm = String(picked.provider ?? userProviderNorm).toLowerCase();
            this.onEvent("coding-event", {
              op: "failover",
              chatId,
              requestId,
              fromProvider,
              fromModel,
              toProvider: picked.provider,
              toModel: picked.model
            });
            chat = this.store.getChat(chatId) ?? chat;
            if (leaseLostError) throw leaseLostError;
            this.leaseManager.assertValid({ chatId, fencingToken: lease.fencingToken });
            try {
              result = await invokeRunnerTurn(chat, retryText);
            } catch (retryErr) {
              if (retryErr?.promptSubmitted === true) {
                markUserPromptSubmitted();
              }
              throw retryErr;
            }
          } else {
            if (err?.promptSubmitted === true) {
              markUserPromptSubmitted();
            }
            throw err;
          }
        } else {
          if (err?.promptSubmitted === true) {
            markUserPromptSubmitted();
          }
          throw err;
        }
      }

      if (result?.promptSubmitted === true) {
        markUserPromptSubmitted();
      }

      if (leaseLostError) throw leaseLostError;
      this.leaseManager.assertValid({ chatId, fencingToken: lease.fencingToken });

      const flushedDelta = deltaRedactor.flush();
      if (flushedDelta.delta) {
        const finalPayload = lastDeltaShape === "delta_obj"
          ? { delta: flushedDelta.delta, text: flushedDelta.text }
          : (lastDeltaShape === "text_obj" ? { text: flushedDelta.delta } : flushedDelta.delta);
        this.onEvent("coding-event", { op: "delta", chatId, requestId, delta: finalPayload });
      }

      if (Array.isArray(result?.assistantMessages) && result.assistantMessages.length > 0) {
        const providerNorm = String(chat.provider ?? runnerKey ?? "").toLowerCase();
        const nativeSid = result.nativeSessionId ?? chat.executionBinding?.nativeSessionId ?? null;
        const provId = nativeSid && providerNorm ? provenanceKey(providerNorm, hostNodeId, nativeSid) : null;
        for (let idx = 0; idx < result.assistantMessages.length; idx += 1) {
          const msg = result.assistantMessages[idx];
          const msgText = typeof msg?.text === "string" ? msg.text.trim() : "";
          const msgTools = Array.isArray(msg?.toolCalls) && msg.toolCalls.length > 0 ? msg.toolCalls : null;
          if (!msgText && !msgTools) continue;
          const nativeKey = providerNorm === "claude" && nativeSid && msg.uuid
            ? `claude:${nativeSid}:${msg.uuid}`
            : `openagi:${chatId}:${requestId}:assistant:${idx}`;
          const mergedTools = msgTools ?? (idx === result.assistantMessages.length - 1 && Array.isArray(result.toolCalls) ? result.toolCalls : null);
          await this.store.appendEvent(chatId, {
            type: msgText ? "message" : "tool_call",
            role: "assistant",
            text: msgText || (mergedTools ? `Tool: ${mergedTools.map((t) => t.name).join(", ")}` : ""),
            executedBy: `${chat.executionState}:${runnerKey}`,
            ...(runnerKey === "direct" && providerNorm ? { sourceChannel: `direct:${providerNorm}` } : {}),
            ...(provId ? { provenanceId: provId } : {}),
            sourceEventKey: nativeKey,
            ...(msg.ts ? { ts: msg.ts } : {}),
            ...(mergedTools ? { toolCalls: mergedTools } : {})
          }, { dedupe: true, turnStartedAt });
        }
      } else if (result?.replyText) {
        const providerNorm = String(chat.provider ?? runnerKey ?? "").toLowerCase();
        const nativeSid = result.nativeSessionId ?? chat.executionBinding?.nativeSessionId ?? null;
        const provId = nativeSid && providerNorm ? provenanceKey(providerNorm, hostNodeId, nativeSid) : null;
        await this.store.appendEvent(chatId, {
          type: "message",
          role: "assistant",
          text: result.replyText,
          executedBy: `${chat.executionState}:${runnerKey}`,
          ...(runnerKey === "direct" && providerNorm ? { sourceChannel: `direct:${providerNorm}` } : {}),
          ...(provId ? { provenanceId: provId } : {}),
          sourceEventKey: `openagi:${chatId}:${requestId}:assistant`,
          ...(Array.isArray(result.toolCalls) ? { toolCalls: result.toolCalls } : {})
        }, { dedupe: true, turnStartedAt });
      }

      const safeResult = result && typeof result === "object"
        ? stripSecretFields(result).value
        : (typeof result === "string" ? redactCodingText(result).text : result);

      const finalReplyText = (() => {
        if (typeof result?.replyText === "string" && result.replyText.trim()) return result.replyText.trim();
        if (Array.isArray(result?.assistantMessages) && result.assistantMessages.length > 0) {
          for (let i = result.assistantMessages.length - 1; i >= 0; i -= 1) {
            const t = typeof result.assistantMessages[i]?.text === "string" ? result.assistantMessages[i].text.trim() : "";
            if (t) return t;
          }
        }
        return "";
      })();
      const replyHasSystemError = /\[System Error\]/i.test(finalReplyText) || isModelUnavailableError(finalReplyText);
      const settledChat = this.store.getChat(chatId) ?? chat;
      // A first turn creates the native session. Only advance this queue's
      // pin if today's stored target differs by exactly that returned ID.
      let assignedTarget = null;
      if (deferredTarget && runnerKey === "direct" && !chat.executionBinding?.nativeSessionId
          && !chat.metadata?.nativeSessionId && !result?.interrupted && !replyHasSystemError
          && typeof result?.nativeSessionId === "string" && result.nativeSessionId
          && settledChat.executionBinding?.nativeSessionId === result.nativeSessionId
          && deferredTarget === directTarget(chat, workspace)) {
        const expected = directTarget({ ...chat, executionBinding: {
          ...chat.executionBinding, nativeSessionId: result.nativeSessionId
        } }, workspace);
        if (expected === directTarget(settledChat, workspaceForChat(this.store, settledChat))) assignedTarget = expected;
      }
      const settledEvent = {
        chatId,
        threadKey: `coding:${chatId}`,
        requestId,
        runner: runnerKey,
        provider: String(settledChat?.provider ?? chat?.provider ?? "").trim().toLowerCase() || null,
        model: String(settledChat?.model ?? settledChat?.executionBinding?.model ?? chat?.model ?? "").trim() || null,
        status: replyHasSystemError ? "failed" : "completed",
        ...(replyHasSystemError ? { error: finalReplyText.slice(0, 400) } : {}),
        replyPreview: finalReplyText.slice(0, 400),
        settledAt: new Date().toISOString()
      };
      this.onEvent("coding-event", { op: "turn_settled", ...settledEvent });
      if (this.onTurnSettled) {
        Promise.resolve(this.onTurnSettled(settledEvent)).catch(() => {});
      }

      return {
        ok: true,
        chatId,
        requestId,
        fencingToken: lease.fencingToken,
        runner: runnerKey,
        ...(assignedTarget ? { assignedTarget } : {}),
        result: safeResult
      };
    } catch (err) {
      if (leaseInterruptPromise) {
        await leaseInterruptPromise;
      }
      if (leaseLostError) {
        if (leaseInterruptError && typeof leaseLostError === "object") {
          leaseLostError.interruptionFailed = true;
          leaseLostError.interruptionError = leaseInterruptError;
        }
        throw leaseLostError;
      }
      if (err instanceof LeaseConflictError || err instanceof WriteRouteRefusedError) throw err;
      if (err?.code !== "turn_cancelled" && !turnController.signal.aborted) {
        const failedChat = this.store.getChat(chatId) ?? chat;
        const failedEvent = {
          chatId,
          threadKey: `coding:${chatId}`,
          requestId,
          runner: runnerKey,
          provider: String(failedChat?.provider ?? chat?.provider ?? "").trim().toLowerCase() || null,
          model: String(failedChat?.model ?? failedChat?.executionBinding?.model ?? chat?.model ?? "").trim() || null,
          status: "failed",
          error: redactCodingText(String(err?.message ?? err ?? "turn_failed")).text.slice(0, 400),
          settledAt: new Date().toISOString()
        };
        this.onEvent("coding-event", { op: "turn_settled", ...failedEvent });
        if (this.onTurnSettled) {
          Promise.resolve(this.onTurnSettled(failedEvent)).catch(() => {});
        }
      }
      throw err;
    } finally {
      clearInterval(renewTimer);
      if (signal) signal.removeEventListener("abort", forwardCallerAbort);
      if (leaseInterruptPromise) {
        await leaseInterruptPromise;
      }
      this.leaseManager.release({ chatId, leaseId: lease.leaseId });
    }
  }

  async interruptActiveTurn(chatId) {
    const chat = this.store.getChat(chatId);
    if (!chat) return { ok: false, reason: "not_found" };
    const runnerKey = String(chat.executionBinding?.runner ?? chat.provider ?? "").toLowerCase();
    const runner = this.runners.get(runnerKey);
    if (typeof runner?.interruptTurn === "function") {
      await runner.interruptTurn({ chat });
      return { ok: true };
    }
    return { ok: false, reason: "interrupt_unsupported" };
  }
}
