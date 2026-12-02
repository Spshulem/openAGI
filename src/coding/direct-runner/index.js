// OpenAGI Direct Runner Manager & Remote Node Capability (`coding-direct`).
//
// Strictly gated behind the explicit node allowlist `OPENAGI_DIRECT_RUNNER_NODES`.
// Removing a node ID from the allowlist acts as an immediate fail-closed
// rollback switch for new direct turns while preserving canonical transcripts,
// exportability, and native `codex resume` / `claude --resume` reversibility.

import { createCanonicalId } from "../store.js";
import { redactCodingText } from "../redact.js";
import { ClaudeDirectDriver } from "./claude-direct.js";
import { CodexDirectDriver } from "./codex-direct.js";
import { provisionDirectWorktree } from "./worktree.js";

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
  return new Set(
    String(raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

export class DirectRunnerManager {
  constructor({
    store,
    approvalStore = null,
    dataDir,
    codexDriver = null,
    claudeDriver = null,
    getAllowedNodes = () => parseDirectRunnerAllowlist(),
    localHostNodeId = () => "local",
    nodeDispatch = null,
    onEvent = () => {}
  } = {}) {
    if (!store) throw new Error("DirectRunnerManager requires store.");
    this.store = store;
    this.approvalStore = approvalStore;
    this.dataDir = dataDir;
    this.codexDriver = codexDriver ?? new CodexDirectDriver();
    this.claudeDriver = claudeDriver ?? new ClaudeDirectDriver();
    this.getAllowedNodes = getAllowedNodes;
    this.localHostNodeId = localHostNodeId;
    this.nodeDispatch = nodeDispatch;
    this.onEvent = onEvent;
    this.activeTurns = new Map();
  }

  allowedNodes() {
    const raw = typeof this.getAllowedNodes === "function" ? this.getAllowedNodes() : this.getAllowedNodes;
    return raw instanceof Set ? new Set(raw) : parseDirectRunnerAllowlist(raw);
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
      activeTurnChatIds: [...this.activeTurns.keys()]
    };
  }

  _driverFor(provider) {
    const p = String(provider ?? "codex").toLowerCase();
    if (p === "claude" || p === "claude-code") return { provider: "claude", driver: this.claudeDriver };
    if (p === "codex") return { provider: "codex", driver: this.codexDriver };
    throw new DirectRunnerError("unsupported_direct_provider", 400, `Unsupported direct runner provider: ${provider}`);
  }

  async _bridgeApproval(chatId, provider, req) {
    if (!this.approvalStore) return { decision: "deny" };
    return new Promise((resolve) => {
      this.approvalStore.raise({
        chatId,
        sourceKind: `direct:${provider}`,
        kind: req.kind ?? "tool",
        title: req.title ?? `${provider} tool approval`,
        command: req.command ?? null,
        filePath: req.filePath ?? null,
        diffPreview: req.diffPreview ?? null,
        options: req.options ?? ["approve", "deny"],
        readOnlyExternal: false,
        onResolve: async ({ decision, answer }) => {
          resolve({ decision, answer });
        }
      });
    });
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
    const localId = typeof this.localHostNodeId === "function" ? this.localHostNodeId() : String(this.localHostNodeId);
    const targetHost = hostNodeId || localId;
    this.assertNodeAllowed(targetHost);
    const { provider: cleanProvider } = this._driverFor(provider);

    const peerPaths = this.store.listWorkspaces().map((w) => w.cwd).filter(Boolean);
    const isRemote = targetHost !== localId && targetHost !== "local";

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
    onDelta = null
  } = {}) {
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

    const safeUserText = redactCodingText(String(text ?? "")).text;
    const localId = typeof this.localHostNodeId === "function" ? this.localHostNodeId() : String(this.localHostNodeId);
    const isRemote = hostNodeId !== localId && hostNodeId !== "local";

    const deltas = [];
    const emitDelta = (d) => {
      deltas.push(d.delta);
      onDelta?.(d.delta);
      this.onEvent("coding-event", {
        op: "delta",
        chatId: latestChat.chatId,
        requestId,
        delta: d.delta,
        text: d.text,
        runner: "direct"
      });
    };

    const onApproval = (req) => this._bridgeApproval(latestChat.chatId, provider, req);

    this.activeTurns.set(latestChat.chatId, { provider, hostNodeId, requestId });
    let result;
    try {
      if (isRemote && typeof this.nodeDispatch === "function") {
        result = await this.nodeDispatch(hostNodeId, CODING_DIRECT_CAPABILITY_ID, "run_turn", {
          chatId: latestChat.chatId,
          provider,
          cwd,
          text: safeUserText,
          model: binding.model ?? latestChat.model ?? null,
          nativeSessionId: binding.nativeSessionId ?? null,
          requestId,
          signal,
          onDelta: emitDelta,
          onApproval
        });
      } else {
        result = await driver.runTurn({
          chatId: latestChat.chatId,
          cwd,
          text: safeUserText,
          threadId: binding.nativeSessionId ?? null,
          sessionId: binding.nativeSessionId ?? null,
          model: binding.model ?? latestChat.model ?? null,
          signal,
          onDelta: emitDelta,
          onApproval
        });
      }
    } finally {
      this.activeTurns.delete(latestChat.chatId);
    }

    const replyText = redactCodingText(String(result?.text ?? "")).text;
    const nativeSessionId = result?.nativeSessionId ?? binding.nativeSessionId ?? null;
    const resumeCommand = result?.resumeCommand
      ?? (nativeSessionId ? (provider === "claude" ? `claude --resume ${nativeSessionId}` : `codex resume ${nativeSessionId}`) : null);

    const existingProv = Array.isArray(latestChat.provenance) ? [...latestChat.provenance] : [];
    if (nativeSessionId && !existingProv.some((p) => p.sourceKind === provider && p.externalId === nativeSessionId)) {
      existingProv.push({
        sourceKind: provider,
        hostNodeId,
        externalId: nativeSessionId,
        role: "native_resume_handle"
      });
      this.store.linkProvenance(latestChat.chatId, {
        sourceKind: provider,
        hostNodeId,
        externalId: nativeSessionId,
        role: "native_resume_handle"
      });
    }

    this.store.updateChat(latestChat.chatId, {
      executionBinding: {
        ...binding,
        nativeSessionId,
        resumeCommand
      },
      provenance: existingProv,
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
      deltas,
      nativeSessionId,
      resumeCommand,
      interrupted: result?.interrupted === true
    };
  }

  interrupt(chatId) {
    this.codexDriver.interrupt(chatId);
    this.claudeDriver.interrupt(chatId);
  }

  asWriteRunner() {
    return {
      preflight: (chat) => {
        const hostNodeId = chat?.executionBinding?.hostNodeId ?? chat?.hostNodeId ?? "local";
        this.assertNodeAllowed(hostNodeId);
      },
      sendTurn: (args) => this.sendTurn(args),
      interrupt: (chatId) => this.interrupt(chatId)
    };
  }
}

export function createCodingDirectCapability({
  hostNodeId = "remote",
  dataDir,
  codexDriver = null,
  claudeDriver = null,
  getAllowedNodes = () => parseDirectRunnerAllowlist()
} = {}) {
  const codex = codexDriver ?? new CodexDirectDriver();
  const claude = claudeDriver ?? new ClaudeDirectDriver();
  const isAllowed = () => {
    const raw = typeof getAllowedNodes === "function" ? getAllowedNodes() : getAllowedNodes;
    const set = raw instanceof Set ? raw : parseDirectRunnerAllowlist(raw);
    return set.has(hostNodeId) || set.has("*");
  };

  return {
    async health() {
      return {
        capability: {
          id: CODING_DIRECT_CAPABILITY_ID,
          ready: isAllowed(),
          operations: ["status", "provision_worktree", "run_turn", "interrupt"],
          detail: isAllowed()
            ? "Isolated OpenAGI direct coding runner (allowlisted pilot node)."
            : "Direct coding runner disabled (node not in OPENAGI_DIRECT_RUNNER_NODES)."
        }
      };
    },
    async invoke(operation, payload = {}) {
      if (operation === "status") {
        return { hostNodeId, enabled: isAllowed() };
      }
      if (!isAllowed()) {
        throw new DirectRunnerError(
          "direct_runner_not_allowed",
          403,
          `Direct runner is disabled on node "${hostNodeId}".`
        );
      }
      if (operation === "provision_worktree") {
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
      if (operation === "run_turn") {
        const driver = String(payload.provider ?? "codex").toLowerCase() === "claude" ? claude : codex;
        return driver.runTurn({
          chatId: payload.chatId,
          cwd: payload.cwd,
          text: payload.text,
          threadId: payload.nativeSessionId ?? null,
          sessionId: payload.nativeSessionId ?? null,
          model: payload.model ?? null,
          signal: payload.signal ?? null,
          onDelta: payload.onDelta ?? (() => {}),
          onApproval: payload.onApproval ?? null
        });
      }
      if (operation === "interrupt") {
        codex.interrupt(payload.chatId);
        claude.interrupt(payload.chatId);
        return { ok: true, chatId: payload.chatId };
      }
      throw new Error(`Unsupported coding-direct operation: ${operation}`);
    }
  };
}
