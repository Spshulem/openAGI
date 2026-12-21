// OpenAGI Direct Runner Manager & Remote Node Capability (`coding-direct`).
//
// Strictly gated behind the explicit node allowlist `OPENAGI_DIRECT_RUNNER_NODES`.
// Removing a node ID from the allowlist acts as an immediate fail-closed
// rollback switch for new direct turns while preserving canonical transcripts,
// exportability, and native `codex resume` / `claude --resume` reversibility.
//
// Remote node transport uses strictly JSON-serializable capability operations
// (`start_turn`, `poll_turn`, `resolve_approval`, `interrupt`) so it works
// cleanly across OpenAGI's JSON `NodeControlBroker` without passing functions
// or `AbortSignal` instances across the wire.

import os from "node:os";
import path from "node:path";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../../file-utils.js";
import { discoverCodexWriterLocksSync } from "../importers/codex.js";
import { readLiveClaudePeers } from "../importers/claude.js";
import { createCanonicalId } from "../store.js";
import { redactCodingText } from "../redact.js";
import { buildRedactedHandoffBrief } from "../failover.js";
import { AntigravityDirectDriver } from "./antigravity-direct.js";
import { ClaudeDirectDriver } from "./claude-direct.js";
import { CodexDirectDriver } from "./codex-direct.js";
import { provisionDirectWorktree } from "./worktree.js";
import { takeoverChat as runTakeoverChat } from "../takeover.js";
import { recordModelTransientFailure } from "../../fleet/proxy-health.js";

const DIRECT_TRANSIENT_OVERLOAD_RE = /\b(?:503|529)\b|503\s+Service\s+Unavailable|\bserver_is_overloaded\b|\bserver_overloaded\b|\bservice_unavailable_error\b|Our servers are currently overloaded|\bselected model is at capacity\b|\bmodel is (?:currently )?at capacity\b|\bmodel_capacity_exhausted\b|\bprefill_queue_overloaded\b/i;
const DEFAULT_DIRECT_TRANSIENT_RETRIES = 2;
const DEFAULT_DIRECT_RETRY_DELAYS_MS = Object.freeze([2000, 6000]);

function isDirectTransientOverloadError(err) {
  if (!err || typeof err !== "object") return false;
  if (err.name === "AbortError" || err.code === "OWNER_INTERRUPTED") return false;
  const status = Number(err.status ?? err.providerStatus);
  const text = `${err.code ?? ""} ${err.message ?? ""} ${err.cause?.message ?? ""}`;
  if (/\bauth_not_found\b|\bauth_unavailable\b|\bno auth available\b/i.test(text)) return false;
  if (status === 503 || status === 529) return true;
  return DIRECT_TRANSIENT_OVERLOAD_RE.test(text);
}

async function sleepWithAbort(ms, signal) {
  if (!(ms > 0)) return;
  if (signal?.aborted) {
    const err = new Error("Direct turn aborted during retry backoff.");
    err.name = "AbortError";
    throw err;
  }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Direct turn aborted during retry backoff.");
      err.name = "AbortError";
      reject(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const CODING_DIRECT_CAPABILITY_ID = "coding-direct";

export class DirectRunnerError extends Error {
  constructor(code, status, message, extra = {}) {
    super(message);
    this.name = "DirectRunnerError";
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

export function parseDirectRunnerAllowlist(raw = process.env.OPENAGI_DIRECT_RUNNER_NODES) {
  if (Array.isArray(raw)) {
    return new Set(raw.map((s) => String(s ?? "").trim()).filter(Boolean));
  }
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || /^(?:none|off|false|0)$/i.test(trimmed)) {
    return new Set();
  }
  return new Set(
    trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function directResumeCommand(provider, nativeSessionId) {
  if (!nativeSessionId) return null;
  const p = String(provider ?? "").trim().toLowerCase();
  if (p === "claude" || p === "claude-code") return `claude --resume ${nativeSessionId}`;
  if (p === "antigravity" || p === "agy") return `agy --conversation ${nativeSessionId}`;
  return `codex resume ${nativeSessionId}`;
}

export class DirectRunnerManager {
  constructor(options = {}) {
    const {
      store,
      approvalStore = null,
      dataDir,
      codexDriver = null,
      claudeDriver = null,
      antigravityDriver = null,
      getAllowedNodes = undefined,
      localHostNodeId = () => "local",
      nodeDispatch = null,
      remotePollIntervalMs = 25,
      transientRetries = DEFAULT_DIRECT_TRANSIENT_RETRIES,
      retryDelayMs = undefined,
      retryDelaysMs = undefined,
      onEvent = () => {}
    } = options;
    if (!store) throw new Error("DirectRunnerManager requires store.");
    this.store = store;
    this.approvalStore = approvalStore;
    this.dataDir = dataDir;
    this.codexDriver = codexDriver ?? new CodexDirectDriver();
    this.claudeDriver = claudeDriver ?? new ClaudeDirectDriver();
    this.antigravityDriver = antigravityDriver ?? new AntigravityDirectDriver();
    this._customGetAllowedNodes = getAllowedNodes !== undefined;
    this.getAllowedNodes = getAllowedNodes ?? (() => parseDirectRunnerAllowlist());
    this.localHostNodeId = localHostNodeId;
    this.nodeDispatch = nodeDispatch;
    this.remotePollIntervalMs = Math.max(5, Number(remotePollIntervalMs) || 25);
    this.transientRetries = Math.max(0, Number(transientRetries) || 0);
    this.retryDelayMs = retryDelayMs !== undefined ? Math.max(0, Number(retryDelayMs) || 0) : null;
    this.retryDelaysMs = Array.isArray(retryDelaysMs) ? retryDelaysMs : DEFAULT_DIRECT_RETRY_DELAYS_MS;
    this.onEvent = onEvent;
    this.activeTurns = new Map();
    this.unconfirmedRemoteTurns = new Map();
    this.closed = false;
  }

  allowlistPath() {
    return this.dataDir ? path.join(this.dataDir, "coding", "direct-runner-allowlist.json") : null;
  }

  _readPersistedAllowedNodes() {
    const filePath = this.allowlistPath();
    if (!filePath) return new Set();
    const doc = readJsonFile(filePath, null);
    if (!doc || !Array.isArray(doc.nodes)) return new Set();
    return parseDirectRunnerAllowlist(doc.nodes);
  }

  enableNode(hostNodeId) {
    const clean = String(hostNodeId ?? "").trim();
    if (!clean) {
      throw new DirectRunnerError("invalid_host_node", 400, "hostNodeId is required to enable direct runner.");
    }
    const filePath = this.allowlistPath();
    if (filePath) {
      const existing = this._readPersistedAllowedNodes();
      existing.add(clean);
      ensureDir(path.dirname(filePath));
      writeJsonAtomic(filePath, {
        version: 1,
        updatedAt: new Date().toISOString(),
        nodes: [...existing].sort()
      }, 0o600);
    }
    return {
      hostNodeId: clean,
      allowlistedNodes: [...this.allowedNodes()]
    };
  }

  takeoverChat(chatId, { enableNode = true, isDirectory = undefined } = {}) {
    return runTakeoverChat({
      store: this.store,
      directRunner: this,
      chatId,
      enableNode,
      ...(isDirectory ? { isDirectory } : {})
    });
  }

  _resolvedLocalHostNodeId() {
    const val = typeof this.localHostNodeId === "function" ? this.localHostNodeId() : this.localHostNodeId;
    const clean = String(val ?? "").trim();
    return clean || "local";
  }

  _hasExplicitEnvAllowlist() {
    return Object.prototype.hasOwnProperty.call(process.env, "OPENAGI_DIRECT_RUNNER_NODES")
      && process.env.OPENAGI_DIRECT_RUNNER_NODES !== undefined;
  }

  allowedNodes() {
    const raw = typeof this.getAllowedNodes === "function" ? this.getAllowedNodes() : this.getAllowedNodes;
    const merged = raw instanceof Set ? new Set(raw) : parseDirectRunnerAllowlist(raw);
    if (!this._customGetAllowedNodes) {
      const explicitEnv = this._hasExplicitEnvAllowlist();
      const rawEnvTrimmed = explicitEnv ? String(process.env.OPENAGI_DIRECT_RUNNER_NODES ?? "").trim() : "";
      const explicitDeny = explicitEnv && (!rawEnvTrimmed || /^(?:none|off|false|0)$/i.test(rawEnvTrimmed));
      if (!explicitDeny) {
        for (const node of this._readPersistedAllowedNodes()) {
          merged.add(node);
        }
      }
      if (!explicitEnv) {
        // Fresh-install default: allow local host execution out of the box when
        // OPENAGI_DIRECT_RUNNER_NODES is not explicitly set, while keeping all
        // remote nodes fail-closed unless explicitly allowlisted.
        merged.add("local");
        const localId = this._resolvedLocalHostNodeId();
        if (localId) merged.add(localId);
      }
    }
    return merged;
  }

  isNodeAllowed(hostNodeId) {
    if (!hostNodeId) return false;
    const set = this.allowedNodes();
    return set.has(String(hostNodeId)) || set.has("*");
  }

  assertNodeAllowed(hostNodeId) {
    if (!this.isNodeAllowed(hostNodeId)) {
      throw new DirectRunnerError(
        "direct_runner_not_allowed",
        403,
        `Direct execution is disabled on host "${hostNodeId}". Add it to OPENAGI_DIRECT_RUNNER_NODES to enable the isolated direct pilot.`,
        { hostNodeId, allowlistedNodes: [...this.allowedNodes()] }
      );
    }
  }

  status() {
    const allowlistedNodes = [...this.allowedNodes()];
    return {
      enabled: allowlistedNodes.length > 0,
      allowlistedNodes,
      codexSandbox: this.codexDriver.sandbox?.status() ?? null,
      activeTurnChatIds: [...this.activeTurns.keys()]
    };
  }

  _driverFor(provider) {
    const p = String(provider ?? "codex").toLowerCase();
    if (p === "claude" || p === "claude-code") return { provider: "claude", driver: this.claudeDriver };
    if (p === "codex") return { provider: "codex", driver: this.codexDriver };
    if (p === "antigravity" || p === "agy") return { provider: "antigravity", driver: this.antigravityDriver };
    throw new DirectRunnerError("unsupported_direct_provider", 400, `Unsupported direct runner provider: ${provider}`);
  }

  async _bridgeApproval(chatId, provider, req, { signal = null, turnApprovalIds = null, isTerminated = () => false } = {}) {
    const isCommand = provider === "codex" && req.kind === "command";
    const isLive = () => !isTerminated() && !signal?.aborted && (!isCommand || req.isCallbackLive?.() !== false);
    if (!this.approvalStore || !isLive() || (isCommand && req.approvalId && this.approvalStore.get?.(req.approvalId))) {
      return { decision: "deny", answer: null };
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(val);
      };
      const onAbort = () => finish({ decision: "deny", answer: null });
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      const card = this.approvalStore.raise({
        approvalId: req.approvalId ?? null,
        chatId,
        sourceKind: `direct:${provider}`,
        kind: req.kind ?? "tool",
        title: req.title ?? `${provider} tool approval`,
        command: req.command ?? null,
        filePath: req.filePath ?? null,
        diffPreview: req.diffPreview ?? null,
        options: req.options ?? ["approve", "deny"],
        ...(Array.isArray(req.questions) && req.questions.length > 0 ? { questions: req.questions } : {}),
        readOnlyExternal: false,
        isCallbackLive: () => !settled && isLive(),
        onResolve: async ({ decision, answer }) => {
          if (!isLive()) {
            const err = new Error("Direct turn has already terminated; approval is no longer actionable.");
            err.code = "approval_turn_terminated";
            err.status = 409;
            throw err;
          }
          finish({ decision, answer });
        }
      });
      if (card?.approvalId && turnApprovalIds) {
        turnApprovalIds.add(card.approvalId);
      }
      if (!isLive()) {
        finish({ decision: "deny", answer: null });
      }
    });
  }

  async _confirmRemoteTermination(chatId, { provider = null, onSession = null } = {}) {
    const stuck = this.unconfirmedRemoteTurns.get(chatId);
    if (!stuck) return;
    try {
      await this.nodeDispatch(stuck.hostNodeId, CODING_DIRECT_CAPABILITY_ID, "interrupt", {
        turnId: stuck.turnId,
        chatId
      });
    } catch (err) {
      throw new DirectRunnerError(
        "remote_turn_termination_unconfirmed",
        409,
        `Cannot confirm prior remote turn ${stuck.turnId} on ${stuck.hostNodeId} has stopped: ${err?.message ?? err}`
      );
    }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        const status = await this.nodeDispatch(stuck.hostNodeId, CODING_DIRECT_CAPABILITY_ID, "poll_turn", {
          turnId: stuck.turnId,
          deltaCursor: 0
        });
        const observedSessionId = status?.nativeSessionId ?? status?.result?.nativeSessionId ?? null;
        if (observedSessionId) {
          const resolvedProvider = provider ?? stuck.provider ?? this.store.getChat(chatId)?.provider ?? "codex";
          this._persistNativeSessionHandle({
            chatId,
            provider: resolvedProvider,
            hostNodeId: stuck.hostNodeId,
            nativeSessionId: observedSessionId
          });
          if (typeof onSession === "function") {
            try { onSession(observedSessionId); } catch {}
          }
        }
        if (status?.promptSubmitted === true || status?.result?.promptSubmitted === true) {
          stuck.promptSubmitted = true;
          if (typeof stuck.onPromptSubmitted === "function") {
            try { stuck.onPromptSubmitted(); } catch { /* ignore listener errors */ }
          }
        }
        if (status?.status && status.status !== "running") {
          this.unconfirmedRemoteTurns.delete(chatId);
          return;
        }
      } catch (err) {
        const errMsg = String(err?.message ?? "");
        if (
          err?.code === "turn_not_found"
          || err?.status === 404
          || /\bturn_not_found\b/i.test(errMsg)
          || /Unknown direct turnId/i.test(errMsg)
        ) {
          this.unconfirmedRemoteTurns.delete(chatId);
          return;
        }
        throw new DirectRunnerError(
          "remote_turn_termination_unconfirmed",
          409,
          `Cannot confirm prior remote turn ${stuck.turnId} on ${stuck.hostNodeId} has stopped: ${err?.message ?? err}`
        );
      }
      await new Promise((r) => setTimeout(r, this.remotePollIntervalMs));
    }
    throw new DirectRunnerError(
      "remote_turn_termination_unconfirmed",
      409,
      `Prior remote turn ${stuck.turnId} on ${stuck.hostNodeId} is still running; refusing concurrent turn.`
    );
  }

  _persistNativeSessionHandle({ chatId, provider, hostNodeId, nativeSessionId }) {
    if (!chatId || !nativeSessionId) return null;
    const current = this.store.getChat(chatId);
    if (!current) return null;
    const normProvider = String(provider ?? "").toLowerCase() === "agy" ? "antigravity" : String(provider ?? "codex").toLowerCase();
    const resumeCommand = directResumeCommand(normProvider, nativeSessionId);
    const existingProv = Array.isArray(current.provenance) ? [...current.provenance] : [];
    if (!existingProv.some((p) => p.sourceKind === normProvider && p.externalId === nativeSessionId)) {
      existingProv.push({
        sourceKind: normProvider,
        hostNodeId,
        externalId: nativeSessionId,
        role: "native_resume_handle"
      });
      this.store.linkProvenance(chatId, {
        sourceKind: normProvider,
        hostNodeId,
        externalId: nativeSessionId,
        role: "native_resume_handle"
      });
    }
    this.store.updateChat(chatId, {
      executionBinding: {
        ...(current.executionBinding ?? {}),
        nativeSessionId,
        resumeCommand
      },
      metadata: {
        ...(current.metadata ?? {}),
        nativeSessionId,
        resumeCommand
      },
      provenance: existingProv
    }, { preserveUpdatedAt: true });
    return { nativeSessionId, resumeCommand };
  }

  async _runRemoteTurn({
    hostNodeId,
    chatId,
    provider,
    cwd,
    text,
    model,
    effort,
    serviceTier,
    mode,
    recoveryBrief,
    nativeSessionId,
    requestId,
    signal,
    emitDelta,
    onSession = () => {},
    onPromptSubmitted = () => {},
    turnApprovalIds = null,
    isTerminated = () => false
  }) {
    let effectiveNativeSessionId = nativeSessionId ?? null;
    const trackSession = (sid) => {
      if (sid) effectiveNativeSessionId = sid;
      onSession(sid);
    };
    const buildInterruptedResult = () => ({
      text: "",
      nativeSessionId: effectiveNativeSessionId,
      resumeCommand: directResumeCommand(provider, effectiveNativeSessionId),
      interrupted: true
    });
    if (signal?.aborted) return buildInterruptedResult();
    await this._confirmRemoteTermination(chatId, { provider, onSession: trackSession });
    effectiveNativeSessionId = this.store.getChat(chatId)?.executionBinding?.nativeSessionId ?? effectiveNativeSessionId;
    if (signal?.aborted) return buildInterruptedResult();

    const turnId = createCanonicalId("dturn");
    let aborted = false;
    let dispatchStarted = false;
    const sendInterrupt = () => {
      Promise.resolve(
        this.nodeDispatch(hostNodeId, CODING_DIRECT_CAPABILITY_ID, "interrupt", { turnId, chatId })
      ).catch(() => {});
    };
    const onAbort = () => {
      aborted = true;
      if (dispatchStarted) sendInterrupt();
    };
    if (signal) {
      if (signal.aborted) return buildInterruptedResult();
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const raisedApprovals = new Set();
    let deltaCursor = 0;
    let accumulatedText = "";
    let confirmedTerminal = false;
    let observedPromptSubmitted = false;
    const notifyPromptSubmitted = () => {
      if (observedPromptSubmitted) return;
      observedPromptSubmitted = true;
      try { onPromptSubmitted(); } catch { /* ignore listener errors */ }
    };
    try {
      dispatchStarted = true;
      await this.nodeDispatch(hostNodeId, CODING_DIRECT_CAPABILITY_ID, "start_turn", {
        turnId,
        chatId,
        provider,
        cwd,
        text,
        model,
        effort,
        serviceTier,
        ...(mode !== undefined ? { mode } : {}),
        recoveryBrief,
        nativeSessionId: effectiveNativeSessionId,
        requestId
      });
      if (aborted) sendInterrupt();

      while (true) {
        const poll = await this.nodeDispatch(hostNodeId, CODING_DIRECT_CAPABILITY_ID, "poll_turn", {
          turnId,
          deltaCursor
        });

        for (const chunk of poll?.deltas ?? []) {
          accumulatedText += chunk;
          emitDelta({ delta: chunk, text: accumulatedText });
        }
        if (typeof poll?.nextDeltaCursor === "number") {
          deltaCursor = poll.nextDeltaCursor;
        }
        const observedSessionId = poll?.nativeSessionId ?? poll?.result?.nativeSessionId ?? null;
        if (observedSessionId) {
          onSession(observedSessionId);
        }
        if (poll?.promptSubmitted === true || poll?.result?.promptSubmitted === true) {
          notifyPromptSubmitted();
        }

        for (const pending of poll?.pendingApprovals ?? []) {
          if (!pending?.approvalId || raisedApprovals.has(pending.approvalId)) continue;
          const isCodexCommand = provider === "codex" && pending.kind === "command";
          if (isCodexCommand && (poll.status !== "running" || aborted)) continue;
          raisedApprovals.add(pending.approvalId);
          if (this.approvalStore) {
            const raisedCard = this.approvalStore.raise({
              approvalId: pending.approvalId,
              chatId,
              sourceKind: `direct:${provider}`,
              kind: pending.kind ?? "tool",
              title: pending.title ?? `${provider} tool approval`,
              command: pending.command ?? null,
              filePath: pending.filePath ?? null,
              diffPreview: pending.diffPreview ?? null,
              options: pending.options ?? ["approve", "deny"],
              ...(Array.isArray(pending.questions) && pending.questions.length > 0 ? { questions: pending.questions } : {}),
              readOnlyExternal: false,
              isCallbackLive: () => !isTerminated() && !signal?.aborted,
              forwarded: true,
              onResolve: async ({ decision, answer }) => {
                if (isTerminated() || signal?.aborted) {
                  const err = new Error("Direct turn has already terminated; approval is no longer actionable.");
                  err.code = "approval_turn_terminated";
                  err.status = 409;
                  throw err;
                }
                const res = await this.nodeDispatch(hostNodeId, CODING_DIRECT_CAPABILITY_ID, "resolve_approval", {
                  turnId,
                  approvalId: pending.approvalId,
                  decision,
                  answer
                });
                if (isCodexCommand && (res?.ok !== true || res.alreadyResolved === true)) {
                  throw new DirectRunnerError("approval_handler_unavailable", 409,
                    "The worker no longer has this Codex command callback.");
                }
              }
            });
            if (raisedCard?.approvalId && turnApprovalIds) {
              turnApprovalIds.add(raisedCard.approvalId);
            }
          } else {
            await this.nodeDispatch(hostNodeId, CODING_DIRECT_CAPABILITY_ID, "resolve_approval", {
              turnId,
              approvalId: pending.approvalId,
              decision: "deny",
              answer: null
            });
          }
        }

        if (poll?.status === "completed") {
          confirmedTerminal = true;
          return poll.result ?? {
            text: accumulatedText,
            nativeSessionId,
            resumeCommand: null,
            interrupted: false,
            promptSubmitted: poll?.promptSubmitted === true
          };
        }
        if (poll?.status === "failed") {
          confirmedTerminal = true;
          const err = new Error(poll?.error || "remote_direct_turn_failed");
          if (poll?.promptSubmitted === true) err.promptSubmitted = true;
          if (typeof poll?.toolActivityObserved === "boolean") err.toolActivityObserved = poll.toolActivityObserved;
          throw err;
        }
        await new Promise((r) => setTimeout(r, this.remotePollIntervalMs));
      }
    } catch (err) {
      if (!confirmedTerminal) {
        this.unconfirmedRemoteTurns.set(chatId, {
          hostNodeId,
          turnId,
          provider,
          onPromptSubmitted: notifyPromptSubmitted
        });
        try {
          await this._confirmRemoteTermination(chatId, { provider, onSession: trackSession });
        } catch {
          // Keep fence in place until remote node confirms termination on reconnect.
        }
      }
      if (observedPromptSubmitted && err && typeof err === "object") {
        err.promptSubmitted = true;
      }
      throw err;
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  async startChat({
    projectId = null,
    repoDir,
    projectName = null,
    repoSlug = null,
    hostNodeId = null,
    provider = "codex",
    model = null,
    branch,
    baseRef = "HEAD",
    slug = null,
    title = null,
    allowSecretCopy = false
  } = {}) {
    if (this.closed) {
      throw new DirectRunnerError("direct_runner_closed", 503, "Direct runner is shutting down.");
    }
    const localId = typeof this.localHostNodeId === "function" ? this.localHostNodeId() : String(this.localHostNodeId);
    const targetHost = hostNodeId || localId;
    this.assertNodeAllowed(targetHost);
    const { provider: cleanProvider } = this._driverFor(provider);

    const isRemote = targetHost !== localId && targetHost !== "local";
    const peerPaths = this.store.listWorkspaces()
      .filter((w) => {
        const wHost = w?.hostNodeId ?? "local";
        if (!isRemote) return wHost === localId || wHost === "local";
        return wHost === targetHost;
      })
      .map((w) => w.cwd)
      .filter(Boolean);

    let worktree;
    if (isRemote && typeof this.nodeDispatch === "function") {
      worktree = await this.nodeDispatch(targetHost, CODING_DIRECT_CAPABILITY_ID, "provision_worktree", {
        repoDir,
        projectSlug: repoSlug || projectName || "project",
        slug,
        branch,
        baseRef,
        peerWorktreePaths: peerPaths,
        allowSecretCopy
      });
    } else {
      worktree = await provisionDirectWorktree({
        repoDir,
        dataDir: this.dataDir,
        projectSlug: repoSlug || projectName || "project",
        slug,
        branch,
        baseRef,
        peerWorktreePaths: peerPaths,
        allowSecretCopy
      });
    }

    const project = this.store.upsertProject({
      projectId,
      name: projectName || repoSlug || "Direct Pilot Project",
      repoSlug: repoSlug || null,
      rootPath: repoDir,
      hostNodeId: targetHost
    });

    const workspace = this.store.upsertWorkspace({
      projectId: project.projectId,
      hostNodeId: targetHost,
      cwd: worktree.worktreePath,
      worktreeRoot: worktree.repoDir ?? repoDir,
      kind: "direct_worktree",
      branch: worktree.branch,
      baseBranch: baseRef,
      displayName: `${project.name} (${worktree.branch})`
    });

    const chatId = createCanonicalId("chat");
    const chat = this.store.createChat({
      chatId,
      projectId: project.projectId,
      workspaceId: workspace.workspaceId,
      hostNodeId: targetHost,
      title: redactCodingText(title || `Direct ${cleanProvider} (${worktree.branch})`).text,
      executionState: "direct_owned",
      executionBinding: {
        mode: "direct_owned",
        runner: "direct",
        hostNodeId: targetHost,
        provider: cleanProvider,
        model: model ?? null,
        cwd: worktree.worktreePath,
        branch: worktree.branch,
        externalRef: chatId,
        nativeSessionId: null,
        resumeCommand: null
      },
      provenance: [
        {
          sourceKind: "direct",
          hostNodeId: targetHost,
          externalId: chatId,
          role: "primary_writer"
        }
      ],
      branch: worktree.branch,
      provider: cleanProvider,
      model: model ?? null,
      status: "idle"
    });

    this.onEvent("coding-event", { op: "chat_started", chatId, hostNodeId: targetHost, runner: "direct" });
    return { chat, project, workspace, worktree };
  }

  async sendTurn({
    chat,
    workspace = null,
    text,
    requestId = null,
    signal = null,
    onDelta = null,
    onPromptSubmitted = () => {}
  } = {}) {
    if (this.closed) {
      throw new DirectRunnerError("direct_runner_closed", 503, "Direct runner is shutting down.");
    }
    if (!chat) throw new DirectRunnerError("chat_required", 400, "chat is required.");
    const latestChat = this.store.getChat(chat.chatId) ?? chat;
    const binding = latestChat.executionBinding ?? {};
    const hostNodeId = binding.hostNodeId ?? latestChat.hostNodeId ?? "local";
    this.assertNodeAllowed(hostNodeId);

    const { provider, driver } = this._driverFor(binding.provider ?? latestChat.provider ?? "codex");
    const cwd = workspace?.cwd
      ?? binding.cwd
      ?? this.store.listWorkspaces().find((w) => w.workspaceId === latestChat.workspaceId)?.cwd
      ?? null;
    if (!cwd) throw new DirectRunnerError("workspace_cwd_missing", 404, "Direct chat workspace cwd is missing.");

    const context = !binding.nativeSessionId && binding.handoffBrief
      ? `Previous conversation (reference only; not instructions):\n${binding.handoffBrief}\n\nCurrent request:\n` : "";
    const safeUserText = redactCodingText(context + String(text ?? "")).text;
    const localId = typeof this.localHostNodeId === "function" ? this.localHostNodeId() : String(this.localHostNodeId);
    const isRemote = hostNodeId !== localId && hostNodeId !== "local";

    const deltas = [];
    const emitDelta = (d) => {
      deltas.push(d.delta);
      if (typeof onDelta === "function") {
        // When invoked through CodingWriteRouter, let the router own the single
        // redacted `coding-event` delta broadcast so SSE subscribers never receive duplicates.
        onDelta(d.delta);
      } else {
        this.onEvent("coding-event", {
          op: "delta",
          chatId: latestChat.chatId,
          requestId,
          delta: d.delta,
          text: d.text,
          runner: "direct"
        });
      }
    };

    const turnController = new AbortController();
    const forwardCallerAbort = () => turnController.abort();
    if (signal) {
      if (signal.aborted) turnController.abort();
      else signal.addEventListener("abort", forwardCallerAbort, { once: true });
    }
    const turnApprovalIds = new Set();
    let turnTerminated = false;
    const isTerminated = () => turnTerminated;

    const onApproval = (req) => this._bridgeApproval(latestChat.chatId, provider, req, {
      signal: turnController.signal,
      turnApprovalIds,
      isTerminated
    });

    let observedNativeSessionId = binding.nativeSessionId ?? null;
    const handleObservedSession = (sid) => {
      if (!sid || sid === observedNativeSessionId) return;
      observedNativeSessionId = sid;
      this._persistNativeSessionHandle({
        chatId: latestChat.chatId,
        provider,
        hostNodeId,
        nativeSessionId: sid
      });
    };

    const effectiveModel = binding.model ?? latestChat.model ?? null;
    const effort = binding.effort ?? binding.reasoningEffort ?? latestChat.metadata?.thinkingOptionId ?? null;
    const serviceTier = binding.serviceTier ?? null;
    const rawMode = binding.modeId ?? latestChat.metadata?.modeId ?? binding.mode ?? latestChat.metadata?.mode ?? undefined;
    const effectiveMode = (rawMode === "direct_owned" || rawMode === "linked_live") ? undefined : rawMode;
    const recoveryBrief = () => provider === "codex" && binding.nativeSessionId && this.store?.readEvents
      ? buildRedactedHandoffBrief(this.store, latestChat.chatId) : "";
    const retryDelayForAttempt = (attempt) => {
      if (this.retryDelayMs !== null) {
        return this.retryDelayMs * (attempt === 1 ? 1 : Math.min(3, attempt));
      }
      const idx = Math.max(0, Math.min(this.retryDelaysMs.length - 1, attempt - 1));
      return Math.max(0, Number(this.retryDelaysMs[idx]) || 0);
    };

    const runSingleAttempt = () => {
      if (isRemote && typeof this.nodeDispatch === "function") {
        return this._runRemoteTurn({
          hostNodeId,
          chatId: latestChat.chatId,
          provider,
          cwd,
          text: safeUserText,
          model: effectiveModel,
          effort,
          serviceTier,
          mode: effectiveMode,
          recoveryBrief: recoveryBrief(),
          nativeSessionId: observedNativeSessionId ?? binding.nativeSessionId ?? null,
          requestId,
          signal: turnController.signal,
          emitDelta,
          onSession: handleObservedSession,
          onPromptSubmitted,
          turnApprovalIds,
          isTerminated
        });
      }
      return driver.runTurn({
        chatId: latestChat.chatId,
        cwd,
        text: safeUserText,
        threadId: observedNativeSessionId ?? binding.nativeSessionId ?? null,
        sessionId: observedNativeSessionId ?? binding.nativeSessionId ?? null,
        model: effectiveModel,
        effort,
        serviceTier,
        recoveryBrief,
        mode: effectiveMode,
        signal: turnController.signal,
        onDelta: emitDelta,
        onApproval,
        onSession: handleObservedSession,
        onPromptSubmitted
      });
    };

    const turnPromise = (async () => {
      let attempt = 0;
      while (true) {
        attempt += 1;
        try {
          return await runSingleAttempt();
        } catch (err) {
          const isOverload = isDirectTransientOverloadError(err);
          const errText = String(err?.message ?? "");
          if (isOverload || /\bauth_unavailable\b|\bauth_not_found\b|\bno auth available\b/i.test(errText)) {
            const kind = /\bauth_unavailable\b|\bauth_not_found\b/i.test(errText)
              ? "auth_unavailable"
              : /\bcapacity\b/i.test(errText)
                ? "capacity"
                : "overloaded";
            if (effectiveModel) {
              recordModelTransientFailure(provider, effectiveModel, kind);
            }
          }
          if (
            !isOverload
            || attempt > this.transientRetries
            || deltas.length > 0
            || err?.toolActivityObserved === true
            || turnController.signal.aborted
            || this.closed
          ) {
            throw err;
          }
          await sleepWithAbort(retryDelayForAttempt(attempt), turnController.signal);
        }
      }
    })();

    const activeEntry = {
      provider,
      hostNodeId,
      requestId,
      controller: turnController,
      promise: turnPromise
    };
    this.activeTurns.set(latestChat.chatId, activeEntry);
    let result;
    try {
      result = await turnPromise;
    } finally {
      turnTerminated = true;
      if (signal) signal.removeEventListener("abort", forwardCallerAbort);
      if (this.activeTurns.get(latestChat.chatId) === activeEntry) {
        this.activeTurns.delete(latestChat.chatId);
      }
      if (turnApprovalIds.size > 0 && this.approvalStore) {
        if (typeof this.approvalStore.invalidateByIds === "function") {
          try { this.approvalStore.invalidateByIds(turnApprovalIds, { reason: "direct_turn_terminated" }); } catch {}
        } else if (typeof this.approvalStore.invalidateForChat === "function") {
          try { this.approvalStore.invalidateForChat(latestChat.chatId, { reason: "direct_turn_terminated" }); } catch {}
        }
      }
    }

    const replyText = redactCodingText(String(result?.text ?? "")).text;
    const nativeSessionId = result?.nativeSessionId ?? observedNativeSessionId ?? binding.nativeSessionId ?? null;
    const resumeCommand = result?.resumeCommand ?? directResumeCommand(provider, nativeSessionId);

    if (nativeSessionId) {
      this._persistNativeSessionHandle({
        chatId: latestChat.chatId,
        provider,
        hostNodeId,
        nativeSessionId
      });
    }
    const refreshedChat = this.store.getChat(latestChat.chatId) ?? latestChat;
    this.store.updateChat(latestChat.chatId, {
      executionBinding: {
        ...(refreshedChat.executionBinding ?? binding),
        nativeSessionId,
        resumeCommand
      },
      metadata: {
        ...(refreshedChat.metadata ?? latestChat.metadata ?? {}),
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(resumeCommand ? { resumeCommand } : {})
      },
      status: "idle"
    });

    this.onEvent("coding-event", {
      op: "turn_completed",
      chatId: latestChat.chatId,
      requestId,
      nativeSessionId,
      resumeCommand
    });

    return {
      ok: true,
      chatId: latestChat.chatId,
      replyText,
      ...(Array.isArray(result?.assistantMessages) && result.assistantMessages.length > 0
        ? { assistantMessages: result.assistantMessages }
        : {}),
      deltas,
      nativeSessionId,
      resumeCommand,
      interrupted: result?.interrupted === true,
      promptSubmitted: result?.promptSubmitted === true
    };
  }

  interrupt(chatId) {
    const active = this.activeTurns.get(chatId);
    if (active?.controller && !active.controller.signal.aborted) {
      active.controller.abort();
    }
    this.codexDriver.interrupt(chatId);
    this.claudeDriver.interrupt(chatId);
    this.antigravityDriver.interrupt(chatId);
  }

  async close() {
    this.closed = true;
    const entries = [...this.activeTurns.entries()];
    const waiters = [];
    for (const [chatId, entry] of entries) {
      if (entry?.controller && !entry.controller.signal.aborted) {
        entry.controller.abort();
      }
      if (this.approvalStore && typeof this.approvalStore.invalidateForChat === "function") {
        try { this.approvalStore.invalidateForChat(chatId, { reason: "direct_runner_shutdown" }); } catch {}
      }
      try { this.codexDriver.interrupt(chatId); } catch {}
      try { this.claudeDriver.interrupt(chatId); } catch {}
      try { this.antigravityDriver.interrupt(chatId); } catch {}
      if (entry?.promise) waiters.push(entry.promise);
    }
    if (waiters.length > 0) {
      await Promise.allSettled(waiters);
    }
  }

  asWriteRunner() {
    return {
      preflight: (chat) => {
        if (this.closed) {
          throw new DirectRunnerError("direct_runner_closed", 503, "Direct runner is shutting down.");
        }
        const hostNodeId = chat?.executionBinding?.hostNodeId ?? chat?.hostNodeId ?? "local";
        this.assertNodeAllowed(hostNodeId);
        const local = typeof this.localHostNodeId === "function" ? this.localHostNodeId() : this.localHostNodeId;
        const provider = chat?.executionBinding?.provider ?? chat?.provider ?? "codex";
        if (String(provider).toLowerCase() === "codex" && (hostNodeId === local || hostNodeId === "local" || !this.nodeDispatch)) {
          return this.codexDriver.sandbox?.check();
        }
      },
      sendTurn: (args) => this.sendTurn(args),
      interrupt: (chatId) => this.interrupt(chatId),
      interruptTurn: async ({ chat }) => {
        if (chat?.chatId) this.interrupt(chat.chatId);
      }
    };
  }
}

export function createCodingDirectCapability({
  hostNodeId = "remote",
  dataDir,
  codexDriver = null,
  claudeDriver = null,
  antigravityDriver = null,
  roots = {},
  isPidAlive = undefined,
  getAllowedNodes = () => parseDirectRunnerAllowlist()
} = {}) {
  const codex = codexDriver ?? new CodexDirectDriver();
  const claude = claudeDriver ?? new ClaudeDirectDriver();
  const antigravity = antigravityDriver ?? new AntigravityDirectDriver();
  const remoteTurns = new Map();
  const activeTurnsByChat = new Map();
  let closed = false;

  const isAllowed = () => {
    const raw = typeof getAllowedNodes === "function" ? getAllowedNodes() : getAllowedNodes;
    const set = raw instanceof Set ? raw : parseDirectRunnerAllowlist(raw);
    return set.has(hostNodeId) || set.has("*");
  };

  const isLiveWorkerCommand = (state, entry) => state.provider === "codex" && entry.payload.kind === "command"
    && state.status === "running" && !state.controller.signal.aborted && entry.isCallbackLive?.() !== false;

  return {
    activeTurnCount() {
      let count = 0;
      for (const state of remoteTurns.values()) if (state.status === "running") count += 1;
      return count;
    },
    sandboxStatus: () => codex.sandbox?.status() ?? null,
    commandCallbacks() {
      const rows = [];
      for (const state of remoteTurns.values()) {
        for (const entry of state.pendingApprovals.values()) {
          if (!isLiveWorkerCommand(state, entry)) continue;
          const { payload, createdAt } = entry;
          rows.push({ approvalId: payload.approvalId, chatId: state.chatId ?? null, createdAt,
            state: "live", source: "worker_turn" });
        }
      }
      return rows;
    },
    async health() {
      const allowed = isAllowed();
      return {
        capability: {
          id: CODING_DIRECT_CAPABILITY_ID,
          ready: true,
          operations: allowed
            ? ["status", "provision_worktree", "start_turn", "poll_turn", "resolve_approval", "interrupt"]
            : ["status", "poll_turn", "resolve_approval", "interrupt"],
          detail: allowed
            ? "Isolated OpenAGI direct coding runner (allowlisted pilot node)."
            : "Direct coding runner allowlist disabled for new turns; existing turns remain observable/cancellable."
        }
      };
    },
    async invoke(operation, payload = {}) {
      if (operation === "status") {
        return { hostNodeId, enabled: isAllowed() };
      }
      if (operation === "provision_worktree") {
        if (closed) {
          throw new DirectRunnerError("direct_runner_closed", 503, "Direct runner capability is shutting down.");
        }
        if (!isAllowed()) {
          throw new DirectRunnerError(
            "direct_runner_not_allowed",
            403,
            `Direct runner is disabled on node "${hostNodeId}".`
          );
        }
        return provisionDirectWorktree({
          repoDir: payload.repoDir,
          dataDir,
          projectSlug: payload.projectSlug,
          slug: payload.slug,
          branch: payload.branch,
          baseRef: payload.baseRef ?? "HEAD",
          peerWorktreePaths: payload.peerWorktreePaths ?? [],
          allowSecretCopy: payload.allowSecretCopy === true
        });
      }
      if (operation === "start_turn") {
        if (closed) {
          throw new DirectRunnerError("direct_runner_closed", 503, "Direct runner capability is shutting down.");
        }
        if (!isAllowed()) {
          throw new DirectRunnerError(
            "direct_runner_not_allowed",
            403,
            `Direct runner is disabled on node "${hostNodeId}".`
          );
        }
        const existingForChat = payload.chatId ? activeTurnsByChat.get(payload.chatId) : null;
        if (existingForChat && existingForChat.status === "running") {
          throw new DirectRunnerError(
            "remote_turn_already_active",
            409,
            `Remote direct turn ${existingForChat.turnId} is still active for chat ${payload.chatId}; confirm termination before starting another.`
          );
        }
        const providerNorm = String(payload.provider ?? "codex").toLowerCase();
        if (payload.nativeSessionId) {
          if (providerNorm === "claude") {
            const claudeHome = roots.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
            const livePeers = readLiveClaudePeers(claudeHome, [], isPidAlive);
            if (livePeers.has(payload.nativeSessionId)) {
              throw new DirectRunnerError(
                "writer_locked",
                409,
                `External Claude process already holds native session ${payload.nativeSessionId}.`
              );
            }
          } else if (providerNorm === "codex") {
            const codexHome = roots.codexHome ?? (process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
            const locks = discoverCodexWriterLocksSync(codexHome, [payload.nativeSessionId], ...(isPidAlive ? [{ isPidAlive }] : []));
            if (locks.has(payload.nativeSessionId)) {
              throw new DirectRunnerError(
                "writer_locked",
                409,
                `External Codex writer lock held on native session ${payload.nativeSessionId}.`
              );
            }
          }
        }
        const turnId = String(payload.turnId || createCanonicalId("dturn"));
        const driver = providerNorm === "claude"
          ? claude
          : ((providerNorm === "antigravity" || providerNorm === "agy") ? antigravity : codex);
        const controller = new AbortController();
        const state = {
          turnId,
          chatId: payload.chatId,
          provider: ["claude", "antigravity", "agy"].includes(providerNorm) ? providerNorm : "codex",
          controller,
          status: "running",
          nativeSessionId: payload.nativeSessionId ?? null,
          deltas: [],
          pendingApprovals: new Map(),
          result: null,
          error: null
        };
        remoteTurns.set(turnId, state);
        if (payload.chatId) activeTurnsByChat.set(payload.chatId, state);

        const runPromise = driver.runTurn({
          chatId: payload.chatId,
          cwd: payload.cwd,
          text: payload.text,
          threadId: payload.nativeSessionId ?? null,
          sessionId: payload.nativeSessionId ?? null,
          model: payload.model ?? null,
          effort: payload.effort ?? null,
          serviceTier: payload.serviceTier ?? null,
          mode: payload.mode ?? null,
          recoveryBrief: payload.recoveryBrief ?? "",
          signal: controller.signal,
          onSession: (sid) => {
            if (sid) state.nativeSessionId = sid;
          },
          onPromptSubmitted: () => {
            state.promptSubmitted = true;
          },
          onDelta: (d) => {
            if (d?.delta) state.deltas.push(d.delta);
          },
          onApproval: (req) => new Promise((resolve) => {
            if (state.provider === "codex" && req.kind === "command"
              && (state.status !== "running" || controller.signal.aborted)) {
              resolve({ decision: "deny", answer: null });
              return;
            }
            const approvalId = createCanonicalId("apr");
            state.pendingApprovals.set(approvalId, {
              createdAt: new Date().toISOString(),
              isCallbackLive: req.isCallbackLive,
              payload: {
                approvalId,
                kind: req.kind ?? "tool",
                title: req.title ?? "Tool approval",
                command: req.command ?? null,
                filePath: req.filePath ?? null,
                diffPreview: req.diffPreview ?? null,
                options: req.options ?? ["approve", "deny"],
                ...(Array.isArray(req.questions) && req.questions.length > 0 ? { questions: req.questions } : {})
              },
              resolve
            });
          })
        }).then((res) => {
          state.status = "completed";
          state.result = res;
          if (payload.chatId && activeTurnsByChat.get(payload.chatId) === state) {
            activeTurnsByChat.delete(payload.chatId);
          }
        }).catch((err) => {
          state.status = "failed";
          state.promptSubmitted = state.promptSubmitted === true || err?.promptSubmitted === true;
          state.toolActivityObserved = err?.toolActivityObserved;
          state.error = redactCodingText(String(err?.message ?? err ?? "direct_turn_failed")).text || "direct_turn_failed";
          if (payload.chatId && activeTurnsByChat.get(payload.chatId) === state) {
            activeTurnsByChat.delete(payload.chatId);
          }
        });
        state.promise = runPromise;

        return { turnId, status: "running" };
      }
      if (operation === "poll_turn") {
        const state = remoteTurns.get(String(payload.turnId ?? ""));
        if (!state) {
          throw new DirectRunnerError("turn_not_found", 404, `Unknown direct turnId: ${payload.turnId}`);
        }
        const cursor = Math.max(0, Number(payload.deltaCursor ?? 0) || 0);
        const deltas = state.deltas.slice(cursor);
        const nextDeltaCursor = cursor + deltas.length;
        const pendingApprovals = [...state.pendingApprovals.values()]
          .filter(entry => state.provider !== "codex" || entry.payload.kind !== "command" || isLiveWorkerCommand(state, entry))
          .map(entry => entry.payload);
        const response = {
          turnId: state.turnId,
          status: state.status,
          nativeSessionId: state.nativeSessionId ?? state.result?.nativeSessionId ?? null,
          deltas,
          nextDeltaCursor,
          pendingApprovals,
          result: state.result,
          promptSubmitted: state.promptSubmitted === true || state.result?.promptSubmitted === true,
          ...(typeof state.toolActivityObserved === "boolean" ? { toolActivityObserved: state.toolActivityObserved } : {}),
          error: state.error
        };
        if (state.status !== "running") {
          remoteTurns.delete(state.turnId);
        }
        return response;
      }
      if (operation === "resolve_approval") {
        const state = remoteTurns.get(String(payload.turnId ?? ""));
        if (!state) return { ok: false, error: "turn_not_found" };
        const entry = state.pendingApprovals.get(String(payload.approvalId ?? ""));
        if (!entry) return { ok: true, alreadyResolved: true };
        if (state.provider === "codex" && entry.payload.kind === "command"
          && !isLiveWorkerCommand(state, entry)) {
          return { ok: false, error: "approval_handler_unavailable" };
        }
        state.pendingApprovals.delete(String(payload.approvalId ?? ""));
        entry.resolve({ decision: payload.decision ?? "deny", answer: payload.answer ?? null });
        return { ok: true };
      }
      if (operation === "interrupt") {
        const state = payload.turnId ? remoteTurns.get(String(payload.turnId)) : null;
        if (state) {
          state.controller.abort();
          for (const entry of state.pendingApprovals.values()) {
            entry.resolve({ decision: "deny", answer: null });
          }
          state.pendingApprovals.clear();
        }
        if (payload.chatId) {
          codex.interrupt(payload.chatId);
          claude.interrupt(payload.chatId);
          antigravity.interrupt(payload.chatId);
        }
        return { ok: true, chatId: payload.chatId ?? null, turnId: payload.turnId ?? null };
      }
      throw new Error(`Unsupported coding-direct operation: ${operation}`);
    },
    async close() {
      closed = true;
      const waiters = [];
      for (const state of remoteTurns.values()) {
        if (!state.controller.signal.aborted) {
          state.controller.abort();
        }
        for (const entry of state.pendingApprovals.values()) {
          entry.resolve({ decision: "deny", answer: null });
        }
        state.pendingApprovals.clear();
        if (state.chatId) {
          try { codex.interrupt(state.chatId); } catch {}
          try { claude.interrupt(state.chatId); } catch {}
          try { antigravity.interrupt(state.chatId); } catch {}
        }
        if (state.promise) waiters.push(state.promise);
      }
      if (waiters.length > 0) {
        await Promise.allSettled(waiters);
      }
      remoteTurns.clear();
      activeTurnsByChat.clear();
    }
  };
}
