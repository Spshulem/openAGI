// HTTP route handler for /coding/api/* — Canonical Coding Workspace endpoints
// (Slice 1 store/importers/export + Slice 3 live controls: queue receipts,
// single-writer leases, idempotent approvals, read-only diff, and failover).

import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { resolveDataDir } from "../data-dir.js";
import { CodingAuthBrokerError } from "./auth-broker.js";
import { BrowserBrokerError } from "./browser/broker.js";
import { BrowserEngineError } from "./browser/cdp-engine.js";
import { PreviewProxyError } from "./browser/preview-proxy.js";
import { BrowserProfileError } from "./browser/profiles.js";
import { SteelAdapterError } from "./browser/steel-adapter.js";
import { DirectRunnerError } from "./direct-runner/index.js";
import { DirectWorktreeError } from "./direct-runner/worktree.js";
import { exportCodingBundle } from "./export.js";
import { FailoverError, failoverCodingChat } from "./failover.js";
import { CODING_DIFF_CAPABILITY_ID, readWorktreeDiff } from "./git-diff.js";
import { SUPPORTED_SOURCES, discoverCodingHarnesses, previewImport, reconcileRemotePreviewWithStore, runImport, verifyChatResumable } from "./importers/index.js";
import { LeaseConflictError } from "./leases.js";
import { CodingQueueError } from "./queue.js";
import { redactCodingText } from "./redact.js";
import { CODING_IMPORT_CAPABILITY_ID, pullRemoteImport } from "./remote-import.js";
import { isValidChatId } from "./store.js";
import { batchPaseoTakeover, buildMigrationAudit, takeoverChat } from "./takeover.js";
import { WriteRouteRefusedError } from "./write-router.js";

const PREFIX = "/coding/api/";

const ok = (body, status = 200) => ({ status, body });
const fail = (status, error, extra = {}) => ({ status, body: { error, ...extra } });

function buildHighlightedSnippet(rawText, terms, maxLen = 200) {
  const safe = redactCodingText(String(rawText ?? "")).text.replace(/\s+/g, " ").trim();
  if (!safe) return "";
  const lower = safe.toLowerCase();
  let firstIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (firstIdx === -1 || idx < firstIdx)) firstIdx = idx;
  }
  if (firstIdx < 0 || safe.length <= maxLen) {
    return safe.length > maxLen ? `${safe.slice(0, maxLen - 1)}…` : safe;
  }
  const start = Math.max(0, firstIdx - 48);
  const end = Math.min(safe.length, start + maxLen - 2);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < safe.length ? "…" : "";
  return `${prefix}${safe.slice(start, end)}${suffix}`;
}

async function searchSupervisorAndFleet({ query, supervisorStore, supervisorSessionIndex = null, fleetSupervisor, limit = 25 }) {
  const q = String(query ?? "").trim();
  if (!q) return [];
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const hits = [];

  // 1. Shared Supervisor conversations in AgentHost SessionStore.
  const supStore = typeof supervisorStore === "function" ? supervisorStore() : supervisorStore;
  if (supStore && typeof supStore.listSessions === "function" && typeof supStore.getSession === "function") {
    try {
      const sessions = supStore.listSessions({ prefix: "devices:supervisor:" });
      const supIdx = typeof supervisorSessionIndex?.search === "function" ? supervisorSessionIndex : null;
      let usedIndex = false;
      if (supIdx) {
        try {
          const idxHits = (await supIdx.search(q, { limit, sessionPrefix: "devices:supervisor:" })) ?? [];
          if (idxHits.length > 0) {
            usedIndex = true;
            const summaryById = new Map(sessions.map((s) => [s.id, s]));
            for (const h of idxHits) {
              const sid = String(h.sessionId ?? h.session_id ?? "");
              if (!sid.startsWith("devices:supervisor:")) continue;
              const convId = sid.replace(/^devices:supervisor:/, "") || "main";
              const summary = summaryById.get(sid);
              const rawTitle = (typeof summary?.metadata?.title === "string" && summary.metadata.title.trim())
                ? summary.metadata.title.trim()
                : (convId === "main" ? "Supervisor" : `Supervisor · ${convId.slice(0, 8)}`);
              const title = redactCodingText(rawTitle).text;
              const at = h.ts ?? h.createdAt ?? summary?.updatedAt ?? null;
              hits.push({
                sourceKind: "supervisor",
                chatId: null,
                threadKey: sid,
                conversationId: convId,
                messageId: h.messageId ?? null,
                title,
                project: "Supervisor",
                snippet: redactCodingText(String(h.snippet ?? "")).text,
                role: h.role ?? "assistant",
                at,
                ts: at
              });
            }
          }
        } catch { /* fall through to store scan if index query unavailable */ }
      }
      if (!usedIndex) {
        for (const summary of sessions) {
          const session = supStore.getSession(summary.id);
          if (!session || !Array.isArray(session.messages)) continue;
          const convId = summary.id.replace(/^devices:supervisor:/, "") || "main";
          const rawTitle = (typeof session.metadata?.title === "string" && session.metadata.title.trim())
            ? session.metadata.title.trim()
            : (convId === "main" ? "Supervisor" : `Supervisor · ${convId.slice(0, 8)}`);
          const title = redactCodingText(rawTitle).text;
          for (const msg of session.messages) {
            if (!msg || !["user", "assistant"].includes(msg.role) || typeof msg.content !== "string") continue;
            const lower = msg.content.toLowerCase();
            if (!terms.every((t) => lower.includes(t))) continue;
            const at = msg.createdAt ?? session.updatedAt ?? null;
            hits.push({
              sourceKind: "supervisor",
              chatId: null,
              threadKey: summary.id,
              conversationId: convId,
              messageId: msg.id ?? null,
              title,
              project: "Supervisor",
              snippet: buildHighlightedSnippet(msg.content, terms),
              role: msg.role,
              at,
              ts: at
            });
          }
        }
      }
    } catch { /* non-fatal */ }
  }

  // 2. Fleet Supervisor snapshot threads & recent transcripts.
  const fleet = typeof fleetSupervisor === "function" ? fleetSupervisor() : fleetSupervisor;
  if (fleet) {
    try {
      const state = typeof fleet.getState === "function" ? fleet.getState() : fleet.state;
      const threads = state?.snapshot?.threads ?? [];
      for (const thread of Array.isArray(threads) ? threads : []) {
        if (!thread || typeof thread !== "object") continue;
        const threadKey = String(thread.key ?? thread.threadKey ?? "").trim();
        if (!threadKey) continue;
        const title = redactCodingText(String(thread.title ?? thread.name ?? threadKey)).text;
        const project = redactCodingText(String(thread.project ?? thread.workspace ?? "General")).text;
        const textPool = [
          title,
          thread.summary ?? "",
          thread.lastMessage ?? "",
          thread.lastAssistantMessage ?? "",
          ...(Array.isArray(thread.recentMessages)
            ? thread.recentMessages.map((m) => (typeof m === "string" ? m : String(m?.text ?? m?.content ?? "")))
            : [])
        ].filter(Boolean);
        const matchedText = textPool.find((chunk) => {
          const lower = String(chunk).toLowerCase();
          return terms.every((t) => lower.includes(t));
        }) ?? (terms.every((t) => textPool.join(" ").toLowerCase().includes(t)) ? textPool.join(" · ") : null);
        if (!matchedText) continue;
        const at = thread.updatedAt ?? thread.lastActivityAt ?? state?.snapshot?.at ?? null;
        hits.push({
          sourceKind: "fleet",
          chatId: null,
          threadKey,
          title,
          project,
          snippet: buildHighlightedSnippet(matchedText, terms),
          role: "assistant",
          at,
          ts: at
        });
      }
    } catch { /* non-fatal */ }
  }

  hits.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
  return hits.slice(0, limit);
}

export function createCodingRoute({
  store,
  leaseManager = null,
  writeRouter = null,
  chatQueue = null,
  approvalStore = null,
  directRunner = null,
  browserBroker = null,
  authBroker = null,
  dataDir = null,
  cronJobsPath = null,
  nodeDispatch = null,
  nodeRegistry = null,
  supervisorStore = null,
  supervisorSessionIndex = null,
  fleetSupervisor = null,
  localHostNodeId = () => "local",
  importerOptions = () => ({}),
  failoverCallbacks = () => ({})
} = {}) {
  const resolveCronJobsPath = () => cronJobsPath ?? path.join(dataDir ?? resolveDataDir(), "cron", "jobs.json");
  const resolvePaseoHome = (opts = {}) => opts?.roots?.paseoHome
    ?? opts?.env?.PASEO_HOME
    ?? process.env.PASEO_HOME
    ?? path.join(opts?.homeDir ?? os.homedir(), ".paseo");
  // Importers use the synchronous queue primitive. Native submissions also
  // wait for the owner's controls to reach the authoritative supervisor.
  const submit = (...args) => chatQueue.submit ? chatQueue.submit(...args) : chatQueue.enqueue(...args);
  const revise = (...args) => chatQueue.revise ? chatQueue.revise(...args) : chatQueue.edit(...args);
  return async function codingRoute(method, pathname, url, readBody, { actor = "owner", principal = null, headers = {} } = {}) {
    if (!pathname.startsWith(PREFIX)) return null;
    if (!store) return fail(503, "Coding workspace store is unavailable.");

    const parts = pathname.slice(PREFIX.length).split("/").filter(Boolean);

    try {
      // GET /coding/api/discover
      if (parts.length === 1 && parts[0] === "discover") {
        if (method !== "GET") return fail(405, "Use GET.");
        const opts = importerOptions();
        const registry = typeof nodeRegistry === "function" ? nodeRegistry() : nodeRegistry;
        const discovered = await discoverCodingHarnesses({
          roots: opts.roots ?? {},
          env: opts.env ?? process.env,
          homeDir: opts.homeDir,
          nodeRegistry: registry,
          remoteNodes: opts.remoteNodes ?? null,
          isBinaryAvailable: opts.isBinaryAvailable ?? null
        });
        return ok(discovered);
      }

      // GET /coding/api/projects
      if (parts.length === 1 && parts[0] === "projects") {
        if (method !== "GET") return fail(405, "Use GET.");
        const includeArchived = url?.searchParams?.get("includeArchived") === "1"
          || url?.searchParams?.get("includeArchived") === "true";
        return ok({ projects: store.listProjects({ includeArchived }) });
      }

      // GET /coding/api/workspaces
      if (parts.length === 1 && parts[0] === "workspaces") {
        if (method !== "GET") return fail(405, "Use GET.");
        const projectId = url?.searchParams?.get("projectId") || null;
        const hostNodeId = url?.searchParams?.get("hostNodeId") || null;
        return ok({ workspaces: store.listWorkspaces({ projectId, hostNodeId }) });
      }

      // GET /coding/api/leases
      if (parts.length === 1 && parts[0] === "leases") {
        if (method !== "GET") return fail(405, "Use GET.");
        return ok({ leases: leaseManager?.listActive?.() ?? [] });
      }

      // GET /coding/api/approvals & POST /coding/api/approvals/:approvalId/resolve
      if (parts[0] === "approvals") {
        if (!approvalStore) return fail(503, "Approval store is unavailable.");
        if (parts.length === 1) {
          if (method !== "GET") return fail(405, "Use GET.");
          const chatId = url?.searchParams?.get("chatId") || null;
          const status = url?.searchParams?.get("status") || null;
          return ok({ approvals: approvalStore.list({ chatId, status, projectCommandCallbacks: true }) });
        }
        if (parts.length === 3 && parts[2] === "resolve") {
          if (method !== "POST") return fail(405, "Use POST.");
          const approvalId = decodeURIComponent(parts[1]);
          const body = (await readBody?.()) ?? {};
          if (typeof body.decision !== "string" || !body.decision.trim()) return fail(400, "An explicit decision is required.");
          const res = await approvalStore.resolve(approvalId, {
            decision: body.decision,
            answer: body.answer ?? null,
            decidedBy: body.decidedBy ?? actor ?? "owner",
            expectedRevision: body.expectedRevision ?? null
          });
          if (!res.ok) return fail(res.status ?? 409, res.error ?? "approval_failed", res);
          return ok(res);
        }
      }

      // GET /coding/api/chats
      if (parts.length === 1 && parts[0] === "chats") {
        if (method !== "GET") return fail(405, "Use GET.");
        const projectId = url?.searchParams?.get("projectId") || null;
        const hostNodeId = url?.searchParams?.get("hostNodeId") || null;
        const sourceKind = url?.searchParams?.get("sourceKind") || null;
        const executionState = url?.searchParams?.get("executionState") || null;
        const includeArchived = url?.searchParams?.get("includeArchived") === "1"
          || url?.searchParams?.get("includeArchived") === "true";
        const limit = Number(url?.searchParams?.get("limit") ?? 200);
        return ok({
          chats: store.listChats({ projectId, hostNodeId, sourceKind, executionState, includeArchived, limit })
        });
      }

      // GET /coding/api/direct/status
      if (parts.length === 2 && parts[0] === "direct" && parts[1] === "status") {
        if (method !== "GET") return fail(405, "Use GET.");
        return ok({ direct: directRunner?.status?.() ?? { enabled: false, allowlistedNodes: [], activeTurnChatIds: [] } });
      }

      // GET /coding/api/migration-audit
      if (parts.length === 1 && parts[0] === "migration-audit") {
        if (method !== "GET") return fail(405, "Use GET.");
        const opts = importerOptions();
        const fleet = typeof fleetSupervisor === "function" ? fleetSupervisor() : fleetSupervisor;
        const audit = buildMigrationAudit({
          store,
          directRunner,
          fleetSupervisor: fleet,
          paseoHome: resolvePaseoHome(opts),
          cronJobsPath: resolveCronJobsPath()
        });
        return ok(audit);
      }

      // POST /coding/api/paseo/takeover
      if (parts.length === 2 && parts[0] === "paseo" && parts[1] === "takeover") {
        if (method !== "POST") return fail(405, "Use POST.");
        const body = (await readBody?.()) ?? {};
        const opts = importerOptions();
        const localId = typeof localHostNodeId === "function" ? localHostNodeId() : String(localHostNodeId);
        const fleet = typeof fleetSupervisor === "function" ? fleetSupervisor() : fleetSupervisor;
        const res = batchPaseoTakeover({
          store,
          directRunner,
          chatQueue,
          fleetSupervisor: fleet,
          paseoHome: typeof body.paseoHome === "string" && body.paseoHome.trim() ? body.paseoHome.trim() : resolvePaseoHome(opts),
          cronJobsPath: resolveCronJobsPath(),
          hostNodeId: body.hostNodeId ?? localId,
          localHostNodeId: localId,
          includeSchedules: body.includeSchedules !== false,
          enableDirectRunner: body.enableDirectRunner !== false,
          ...(opts.isDirectory ? { isDirectory: opts.isDirectory } : {})
        });
        return ok(res);
      }

      // POST /coding/api/chats/start (Direct-run pilot chat in isolated worktree)
      if (parts.length === 2 && parts[0] === "chats" && parts[1] === "start") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (!directRunner) return fail(503, "Direct runner is unavailable.");
        const body = (await readBody?.()) ?? {};
        const started = await directRunner.startChat({
          projectId: body.projectId ?? null,
          repoDir: body.repoDir,
          projectName: body.projectName ?? null,
          repoSlug: body.repoSlug ?? null,
          hostNodeId: body.hostNodeId ?? null,
          provider: body.provider ?? "codex",
          model: body.model ?? null,
          branch: body.branch,
          baseRef: body.baseRef ?? "HEAD",
          slug: body.slug ?? null,
          title: body.title ?? null,
          allowSecretCopy: body.allowSecretCopy === true
        });
        let receipt = null;
        if (typeof body.prompt === "string" && body.prompt.trim() && chatQueue) {
          const requestId = body.requestId ?? `req_${crypto.randomUUID()}`;
          const enq = await submit(started.chat.chatId, {
            requestId,
            text: body.prompt,
            senderDevice: body.senderDevice ?? actor ?? "mac",
            senderPrincipal: principal,
            ownerInstruction: actor === "owner" && Boolean(principal)
          });
          if (body.wait === true) {
            await chatQueue.drain(started.chat.chatId);
            receipt = chatQueue.list(started.chat.chatId).find((i) => i.requestId === requestId) ?? enq.receipt;
          } else {
            chatQueue.drain(started.chat.chatId).catch(() => {});
            receipt = enq.receipt;
          }
        }
        return ok({ ...started, receipt }, 201);
      }

      // /coding/api/chats/:chatId[...]
      if (parts[0] === "chats" && parts.length >= 2) {
        const chatId = decodeURIComponent(parts[1]);
        if (!isValidChatId(chatId)) return fail(400, "Invalid canonical chatId.");
        const chat = store.getChat(chatId);
        if (!chat) return fail(404, "Chat not found.");

        if (parts.length === 2) {
          if (method !== "GET") return fail(405, "Use GET.");
          const project = store.listProjects({ includeArchived: true }).find((p) => p.projectId === chat.projectId) ?? null;
          const workspace = chat.workspaceId
            ? store.listWorkspaces().find((w) => w.workspaceId === chat.workspaceId) ?? null
            : null;
          return ok({
            chat,
            project,
            workspace,
            lease: leaseManager?.get?.(chatId) ?? null,
            queue: chatQueue?.list?.(chatId) ?? [],
            approvals: approvalStore?.list?.({ chatId, status: "pending", projectCommandCallbacks: true }) ?? []
          });
        }

        if (parts.length === 3 && parts[2] === "events") {
          if (method !== "GET") return fail(405, "Use GET.");
          const beforeRaw = url?.searchParams?.get("beforeSeq");
          const afterRaw = url?.searchParams?.get("afterSeq");
          const beforeSeq = beforeRaw != null && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : null;
          const afterSeq = afterRaw != null && /^\d+$/.test(afterRaw) ? Number(afterRaw) : null;
          const limit = Number(url?.searchParams?.get("limit") ?? 100);
          const result = store.readEvents(chatId, { beforeSeq, afterSeq, limit });
          return ok({ chatId, ...result });
        }

        if (parts.length === 3 && parts[2] === "verify-resumable") {
          if (method !== "POST") return fail(405, "Use POST.");
          const localId = typeof localHostNodeId === "function" ? localHostNodeId() : String(localHostNodeId);
          const chatHost = chat.executionBinding?.hostNodeId ?? chat.hostNodeId ?? localId;
          const isRemote = Boolean(chatHost && chatHost !== "local" && chatHost !== localId);
          if (isRemote) {
            if (typeof nodeDispatch !== "function") {
              return ok({
                chat,
                resumable: false,
                remoteOffline: true,
                hostNodeId: chatHost,
                code: "remote_node_offline",
                detail: `Remote host "${chatHost}" is offline; showing cached chat history.`
              });
            }
            const workspace = chat.workspaceId
              ? store.listWorkspaces().find((w) => w.workspaceId === chat.workspaceId) ?? null
              : null;
            const runner = chat.executionBinding?.runner ?? chat.provider;
            const matchingProv = (chat.provenance ?? []).find((p) => p.sourceKind === runner && p.sourcePath);
            let verdict;
            try {
              verdict = await nodeDispatch(chatHost, CODING_IMPORT_CAPABILITY_ID, "verify_resumable", {
                chat: {
                  runner,
                  provider: chat.executionBinding?.provider ?? chat.provider ?? null,
                  externalRef: chat.executionBinding?.externalRef ?? null,
                  sourcePath: matchingProv?.sourcePath ?? null,
                  cwd: workspace?.cwd ?? null,
                  archived: Boolean(chat.archivedAt),
                  metadata: chat.metadata ?? {}
                }
              });
            } catch (err) {
              const status = Number(err?.status ?? 0);
              const msg = String(err?.message ?? "");
              if (status === 503 || status === 502 || status === 504 || /offline|not connected|unavailable|ECONNREFUSED|unreachable|node.*not.*found/i.test(msg)) {
                return ok({
                  chat,
                  resumable: false,
                  remoteOffline: true,
                  hostNodeId: chatHost,
                  code: "remote_node_offline",
                  detail: `Remote host "${chatHost}" is offline; showing cached chat history.`
                });
              }
              throw err;
            }
            if (verdict?.historyOnlyReason === "unsupported_runner" && chat.executionState === "direct_owned") {
              return ok({ chat });
            }
            const updated = store.updateChat(chatId, {
              executionState: verdict?.executionState ?? "history_only",
              historyOnlyReason: verdict?.historyOnlyReason ?? null,
              executionBinding: {
                ...(chat.executionBinding ?? {}),
                mode: verdict?.executionState ?? "history_only"
              }
            }, { preserveUpdatedAt: true });
            return ok({ chat: updated });
          }
          const opts = importerOptions();
          const updated = verifyChatResumable({
            store,
            chatId,
            writerLocks: opts.writerLocks,
            codexHome: opts.roots?.codexHome,
            claudeHome: opts.roots?.claudeHome,
            codexBinaryAvailable: opts.codexBinaryAvailable,
            claudeBinaryAvailable: opts.claudeBinaryAvailable,
            ...(opts.isPidAlive ? { isPidAlive: opts.isPidAlive } : {}),
            ...(opts.isDirectory ? { isDirectory: opts.isDirectory } : {})
          });
          return ok({ chat: updated });
        }

        // GET /coding/api/chats/:chatId/diff
        if (parts.length === 3 && parts[2] === "diff") {
          if (method !== "GET") return fail(405, "Use GET.");
          const workspace = chat.workspaceId
            ? store.listWorkspaces().find((w) => w.workspaceId === chat.workspaceId) ?? null
            : null;
          if (!workspace?.cwd) return fail(404, "workspace_cwd_unavailable");
          const localId = typeof localHostNodeId === "function" ? localHostNodeId() : String(localHostNodeId);
          const hostNodeId = chat.executionBinding?.hostNodeId ?? chat.hostNodeId ?? localId;
          if (hostNodeId !== localId && hostNodeId !== "local") {
            if (typeof nodeDispatch !== "function") {
              return fail(503, `Remote host "${hostNodeId}" is currently offline; live diff is unavailable.`, {
                code: "remote_node_offline",
                hostNodeId,
                remoteOffline: true
              });
            }
            let diff;
            try {
              diff = await nodeDispatch(hostNodeId, CODING_DIFF_CAPABILITY_ID, "diff", { cwd: workspace.cwd });
            } catch (err) {
              const status = Number(err?.status ?? 0);
              const msg = String(err?.message ?? "");
              if (status === 503 || status === 502 || status === 504 || /offline|not connected|unavailable|ECONNREFUSED|unreachable|node.*not.*found/i.test(msg)) {
                return fail(503, `Remote host "${hostNodeId}" is currently offline; live diff is unavailable.`, {
                  code: "remote_node_offline",
                  hostNodeId,
                  remoteOffline: true
                });
              }
              throw err;
            }
            return ok({ chatId, ...diff });
          }
          const diff = await readWorktreeDiff({ cwd: workspace.cwd });
          return ok({ chatId, hostNodeId, ...diff });
        }

        // POST /coding/api/chats/:chatId/takeover
        if (parts.length === 3 && parts[2] === "takeover") {
          if (method !== "POST") return fail(405, "Use POST.");
          const body = (await readBody?.()) ?? {};
          const opts = importerOptions();
          const res = directRunner && typeof directRunner.takeoverChat === "function"
            ? directRunner.takeoverChat(chatId, {
                enableNode: body.enableNode !== false,
                ...(opts.isDirectory ? { isDirectory: opts.isDirectory } : {})
              })
            : takeoverChat({
                store,
                directRunner,
                chatId,
                enableNode: body.enableNode !== false,
                ...(opts.isDirectory ? { isDirectory: opts.isDirectory } : {})
              });
          return ok({
            ok: true,
            chat: res.chat,
            nativeSessionId: res.nativeSessionId,
            resumeCommand: res.resumeCommand,
            ...(res.alreadyDirect ? { alreadyDirect: true } : {})
          });
        }

        // POST /coding/api/chats/:chatId/failover
        if (parts.length === 3 && parts[2] === "failover") {
          if (method !== "POST") return fail(405, "Use POST.");
          if (!leaseManager) return fail(503, "Lease manager is unavailable.");
          const body = (await readBody?.()) ?? {};
          const targetRunner = typeof body.targetRunner === "string" && body.targetRunner.trim() ? body.targetRunner.trim() : "paseo";
          const targetProvider = typeof body.targetProvider === "string" && body.targetProvider.trim() ? body.targetProvider.trim() : "claude";
          const cbs = failoverCallbacks();
          const res = await failoverCodingChat({
            store,
            leaseManager,
            approvalStore,
            chatId,
            targetRunner,
            targetProvider,
            targetModel: body.targetModel ?? null,
            targetHostNodeId: body.targetHostNodeId ?? null,
            reason: body.reason ?? "owner_failover",
            ...cbs
          });
          if (chatQueue) chatQueue.drain(chatId).catch(() => {});
          return ok(res);
        }

        // /coding/api/chats/:chatId/queue[/:requestId[/send-now]]
        if (parts[2] === "queue") {
          if (!chatQueue) return fail(503, "Coding chat queue is unavailable.");
          if (parts.length === 3) {
            if (method === "GET") return ok({ chatId, items: chatQueue.list(chatId) });
            if (method === "POST") {
              if (chat.executionState === "history_only") {
                return fail(409, "history_only", { reason: chat.historyOnlyReason ?? "unverified" });
              }
              if (writeRouter && typeof writeRouter.hasRunner === "function" && !writeRouter.hasRunner(chat)) {
                return fail(501, "runner_unavailable", {
                  detail: `No live runner registered for '${chat.executionBinding?.runner ?? chat.provider ?? "unknown"}'.`
                });
              }
              const body = (await readBody?.()) ?? {};
              const requestId = body.requestId ?? `req_${crypto.randomUUID()}`;
              const enq = await submit(chatId, {
                requestId,
                text: body.text,
                senderDevice: body.senderDevice ?? actor ?? "mac",
                senderPrincipal: principal,
                ownerInstruction: actor === "owner" && Boolean(principal),
                sendNow: body.sendNow === true
              });
              let receipt = enq.receipt;
              if (body.sendNow === true && !enq.deduped && receipt.status !== "cancelled") {
                const updated = await chatQueue.sendNow(chatId, requestId);
                receipt = chatQueue.list(chatId).find((i) => i.requestId === requestId) ?? updated;
              }
              if (body.autoDrain !== false) {
                chatQueue.drain(chatId).catch(() => {});
              }
              return ok({ ...enq, receipt }, enq.deduped ? 200 : 202);
            }
            return fail(405, "Use GET or POST.");
          }
          if (parts.length === 4) {
            const requestId = decodeURIComponent(parts[3]);
            if (method === "PATCH") {
              const body = (await readBody?.()) ?? {};
              if (body.hold === true) {
                return ok({ item: chatQueue.holdForEdit(chatId, requestId, { editorDevice: body.editorDevice ?? actor ?? "mac" }) });
              }
              const edited = await revise(chatId, requestId, {
                text: body.text,
                expectedRevision: body.expectedRevision,
                ownerInstruction: actor === "owner" && Boolean(principal),
                ...(principal ? { senderPrincipal: principal } : {})
              });
              if (body.autoDrain !== false) chatQueue.drain(chatId).catch(() => {});
              return ok({ item: edited });
            }
            if (method === "DELETE") {
              const body = (await readBody?.()) ?? {};
              const removed = chatQueue.remove(chatId, requestId, { expectedRevision: body.expectedRevision ?? null });
              if (body.autoDrain !== false) chatQueue.drain(chatId).catch(() => {});
              return ok({ item: removed });
            }
            return fail(405, "Use PATCH or DELETE.");
          }
          if (parts.length === 5 && parts[4] === "send-now") {
            if (method !== "POST") return fail(405, "Use POST.");
            const requestId = decodeURIComponent(parts[3]);
            const item = await chatQueue.sendNow(chatId, requestId);
            chatQueue.drain(chatId).catch(() => {});
            return ok({ item });
          }
        }

        // POST /coding/api/chats/:chatId/reply
        if (parts.length === 3 && parts[2] === "reply") {
          if (method !== "POST") return fail(405, "Use POST.");
          if (chat.executionState === "history_only") {
            return fail(409, "history_only", {
              reason: chat.historyOnlyReason ?? "unverified",
              detail: "This chat is an imported read-only archive. Verify Resume or Start a Follow-Up Chat."
            });
          }
          const body = (await readBody?.()) ?? {};
          if (writeRouter && typeof writeRouter.hasRunner === "function" && !writeRouter.hasRunner(chat)) {
            return fail(501, "runner_unavailable", {
              detail: `No live runner registered for '${chat.executionBinding?.runner ?? chat.provider ?? "unknown"}'.`
            });
          }
          if (chatQueue) {
            const requestId = body.requestId ?? `req_${crypto.randomUUID()}`;
            const enq = await submit(chatId, {
              requestId,
              text: body.text,
              senderDevice: body.senderDevice ?? actor ?? "mac",
              senderPrincipal: principal,
              ownerInstruction: actor === "owner" && Boolean(principal),
              sendNow: body.sendNow === true
            });
            let receipt = enq.receipt;
            if (body.sendNow === true && !enq.deduped && receipt.status !== "cancelled") {
              const updated = await chatQueue.sendNow(chatId, requestId);
              receipt = chatQueue.list(chatId).find((i) => i.requestId === requestId) ?? updated;
            }
            if (body.wait === true) {
              await chatQueue.drain(chatId);
              const updated = chatQueue.list(chatId).find((i) => i.requestId === requestId) ?? receipt;
              return ok({ receipt: updated, deduped: enq.deduped });
            }
            chatQueue.drain(chatId).catch(() => {});
            return ok({ ...enq, receipt }, 202);
          }
          if (writeRouter) {
            const res = await writeRouter.sendTurn({
              chatId,
              requestId: body.requestId ?? `req_${crypto.randomUUID()}`,
              text: body.text,
              senderDevice: body.senderDevice ?? actor ?? "mac"
            });
            return ok(res);
          }
          return fail(501, "live_write_router_pending");
        }
      }

      // GET /coding/api/search
      if (parts.length === 1 && parts[0] === "search") {
        if (method !== "GET") return fail(405, "Use GET.");
        const query = url?.searchParams?.get("query") ?? url?.searchParams?.get("q") ?? "";
        const projectId = url?.searchParams?.get("projectId") || null;
        const hostNodeId = url?.searchParams?.get("hostNodeId") || null;
        const sourceKind = url?.searchParams?.get("sourceKind") || null;
        const includeArchived = url?.searchParams?.get("includeArchived") !== "0"
          && url?.searchParams?.get("includeArchived") !== "false";
        const includeSupervisorParam = url?.searchParams?.get("includeSupervisor");
        const includeSupervisor = includeSupervisorParam === null
          ? (!sourceKind || sourceKind === "supervisor" || sourceKind === "fleet")
          : (includeSupervisorParam !== "0" && includeSupervisorParam !== "false");
        const limit = Math.max(1, Math.min(100, Number(url?.searchParams?.get("limit") ?? 25) || 25));

        const projectsById = new Map(
          (store.listProjects?.({ includeArchived: true }) ?? []).map((p) => [p.projectId, p])
        );

        let codingHits = [];
        if (sourceKind !== "supervisor" && sourceKind !== "fleet") {
          const rawHits = await store.search(query, { projectId, hostNodeId, sourceKind, includeArchived, limit });
          codingHits = rawHits.map((h) => {
            const chat = store.getChat?.(h.chatId) ?? null;
            const proj = (chat?.projectId ? projectsById.get(chat.projectId) : null)
              ?? (h.projectId ? projectsById.get(h.projectId) : null);
            return {
              ...h,
              title: chat?.title ?? null,
              project: proj?.name ?? proj?.repoSlug ?? "General",
              at: h.ts ?? null
            };
          });
        }

        let supervisorHits = [];
        if (includeSupervisor && !projectId && !hostNodeId) {
          const rawSup = await searchSupervisorAndFleet({
            query,
            supervisorStore,
            supervisorSessionIndex: typeof supervisorSessionIndex === "function"
              ? supervisorSessionIndex()
              : (supervisorSessionIndex ?? null),
            fleetSupervisor,
            limit
          });
          supervisorHits = sourceKind === "supervisor" || sourceKind === "fleet"
            ? rawSup.filter((h) => h.sourceKind === sourceKind)
            : rawSup;
        }

        const codingCap = Math.min(codingHits.length, limit - Math.min(supervisorHits.length, Math.floor(limit / 2)));
        const supCap = limit - codingCap;
        const merged = [
          ...codingHits.slice(0, codingCap),
          ...supervisorHits.slice(0, supCap)
        ]
          .sort((a, b) => String(b.at ?? b.ts ?? "").localeCompare(String(a.at ?? a.ts ?? "")))
          .slice(0, limit);
        return ok({ query, hits: merged });
      }

      // /coding/api/import/{preview,run,jobs}
      if (parts[0] === "import" && parts.length === 2) {
        if (parts[1] === "jobs") {
          if (method !== "GET") return fail(405, "Use GET.");
          return ok({ jobs: store.listImportJobs() });
        }
        if (method !== "POST") return fail(405, "Use POST.");
        const body = (await readBody?.()) ?? {};
        const localId = typeof localHostNodeId === "function" ? localHostNodeId() : String(localHostNodeId);
        const requestedHost = typeof body.hostNodeId === "string" && body.hostNodeId.trim()
          ? body.hostNodeId.trim()
          : localId;
        const hostNodeId = requestedHost === "local" ? localId : requestedHost;
        const isRemote = hostNodeId !== localId;
        const opts = importerOptions();

        if (parts[1] === "preview") {
          const requestedSources = Array.isArray(body.sources) && body.sources.length ? body.sources : [...SUPPORTED_SOURCES];
          if (isRemote) {
            if (typeof nodeDispatch !== "function") return fail(503, "Remote node dispatch is unavailable.");
            const rawPreview = await nodeDispatch(hostNodeId, CODING_IMPORT_CAPABILITY_ID, "preview", {
              sources: requestedSources,
              selection: body.selection
            });
            const preview = reconcileRemotePreviewWithStore(rawPreview, { store, hostNodeId });
            return ok({ preview });
          }
          const preview = await previewImport({
            store,
            hostNodeId,
            sources: body.sources,
            selection: body.selection,
            ...opts
          });
          return ok({ preview });
        }

        if (parts[1] === "run") {
          const requestedSources = Array.isArray(body.sources) && body.sources.length ? body.sources : [...SUPPORTED_SOURCES];
          if (isRemote) {
            if (typeof nodeDispatch !== "function") return fail(503, "Remote node dispatch is unavailable.");
            const job = await pullRemoteImport({
              store,
              dispatch: nodeDispatch,
              hostNodeId,
              sources: requestedSources,
              selection: body.selection,
              jobId: body.jobId ?? null
            });
            return ok({ job });
          }
          const job = await runImport({
            store,
            hostNodeId,
            sources: body.sources,
            selection: body.selection,
            jobId: body.jobId ?? null,
            ...opts
          });
          return ok({ job });
        }
      }

      // /coding/api/browser/* (Slice 5: Browser Preview Proxy, Takeover, Private Login, Profile Vault & Audit)
      if (parts[0] === "browser") {
        if (!browserBroker) return fail(503, "Coding browser broker is unavailable.");

        // GET /coding/api/browser/audit
        if (parts.length === 2 && parts[1] === "audit") {
          if (method !== "GET") return fail(405, "Use GET.");
          const limit = Number(url?.searchParams?.get("limit") ?? 200);
          const sessionId = url?.searchParams?.get("sessionId") || null;
          const profileId = url?.searchParams?.get("profileId") || null;
          return ok({ entries: browserBroker.vault.readAudit({ limit, sessionId, profileId }) });
        }

        // GET/POST /coding/api/browser/profiles & POST /coding/api/browser/profiles/:id/{revoke,logout}
        if (parts[1] === "profiles") {
          if (parts.length === 2) {
            if (method === "GET") {
              const projectId = url?.searchParams?.get("projectId") || null;
              const origin = url?.searchParams?.get("origin") || null;
              const includeRevoked = url?.searchParams?.get("includeRevoked") !== "0"
                && url?.searchParams?.get("includeRevoked") !== "false";
              return ok({ profiles: browserBroker.vault.listProfiles({ projectId, origin, includeRevoked }) });
            }
            if (method === "POST") {
              const body = (await readBody?.()) ?? {};
              const profile = browserBroker.vault.createProfile({
                ...body,
                ownerId: body.ownerId ?? "owner",
                actor
              });
              return ok({ profile }, 201);
            }
            return fail(405, "Use GET or POST.");
          }
          if (parts.length === 4 && (parts[3] === "revoke" || parts[3] === "logout")) {
            if (method !== "POST") return fail(405, "Use POST.");
            const profileId = decodeURIComponent(parts[2]);
            const body = (await readBody?.()) ?? {};
            const res = parts[3] === "revoke"
              ? await browserBroker.vault.revokeProfile(profileId, { actor, reason: body.reason ?? "owner_revoked" })
              : await browserBroker.vault.logoutProfile(profileId, { actor, reason: body.reason ?? "owner_logout_wipe" });
            return ok(res);
          }
        }

        // GET/POST /coding/api/browser/sessions & /coding/api/browser/sessions/:id[/{takeover,private-login,handback,input,act,save-profile,close}]
        if (parts[1] === "sessions") {
          if (parts.length === 2) {
            if (method === "GET") {
              const chatId = url?.searchParams?.get("chatId") || null;
              const projectId = url?.searchParams?.get("projectId") || null;
              const includeRevoked = url?.searchParams?.get("includeRevoked") === "1"
                || url?.searchParams?.get("includeRevoked") === "true";
              return ok({ sessions: browserBroker.listSessions({ chatId, projectId, includeRevoked }) });
            }
            if (method === "POST") {
              const body = (await readBody?.()) ?? {};
              const session = await browserBroker.openSession({
                ...body,
                autoReuseProfile: body.autoReuseProfile === true
                  || body.reuseSavedProfile === true
                  || (principal?.via === "phone" && body.ephemeral !== true),
                actor,
                hostNodeId: body.hostNodeId ?? (typeof localHostNodeId === "function" ? localHostNodeId() : String(localHostNodeId))
              });
              return ok({ session }, 201);
            }
            return fail(405, "Use GET or POST.");
          }
          if (parts.length >= 3) {
            const sessionId = decodeURIComponent(parts[2]);
            if (parts.length === 3) {
              if (method !== "GET") return fail(405, "Use GET.");
              const session = browserBroker.getSession(sessionId);
              if (!session) return fail(404, "session_not_found");
              return ok({ session });
            }
            if (parts.length === 4) {
              if (method !== "POST") return fail(405, "Use POST.");
              const action = parts[3];
              const body = (await readBody?.()) ?? {};
              const device = body.device ?? (principal?.via === "phone" ? "iphone" : "web");
              if (action === "takeover") {
                const session = await browserBroker.takeover(sessionId, { actor, device });
                return ok({ session });
              }
              if (action === "private-login") {
                const session = await browserBroker.startPrivateLogin(sessionId, { actor, device });
                return ok({ session });
              }
              if (action === "handback") {
                const res = await browserBroker.handback(sessionId, { actor, device, persistProfile: body.persistProfile });
                return ok(res);
              }
              if (action === "input") {
                const res = await browserBroker.humanInput(sessionId, body, { actor, device });
                return ok(res);
              }
              if (action === "act") {
                const res = await browserBroker.agentAction(sessionId, body);
                return ok(res);
              }
              if (action === "save-profile") {
                const res = await browserBroker.saveSessionAsProfile(sessionId, { ...body, actor });
                return ok(res, 201);
              }
              if (action === "close") {
                const res = await browserBroker.closeSession(sessionId, { actor, reason: body.reason ?? "owner_closed" });
                return ok(res);
              }
            }
          }
        }

        // GET /coding/api/browser/preview/:id/*
        if (parts[1] === "preview" && parts.length >= 3) {
          if (method !== "GET" && method !== "HEAD") return fail(405, "Use GET or HEAD.");
          const sessionId = decodeURIComponent(parts[2]);
          const prefix = `/coding/api/browser/preview/${parts[2]}`;
          const subPath = pathname.length > prefix.length ? pathname.slice(prefix.length) : "/";
          const proxied = await browserBroker.proxyPreview(sessionId, {
            subPath: subPath || "/",
            search: url?.search ?? "",
            method,
            headers
          });
          return { status: proxied.status, headers: proxied.headers, rawBody: proxied.rawBody };
        }

        // Optional OAuth grant listing for inspection
        if (parts.length === 2 && parts[1] === "auth-grants" && authBroker) {
          if (method !== "GET") return fail(405, "Use GET.");
          return ok({ grants: authBroker.listGrants() });
        }
      }

      // POST /coding/api/export (owner-only lossless export bundle)
      if (parts.length === 1 && parts[0] === "export") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (actor !== "owner") return fail(403, "Export is owner-only.");
        const body = (await readBody?.()) ?? {};
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const baseExports = path.join(dataDir ?? resolveDataDir(), "coding-exports");
        const outDir = path.join(baseExports, `export-${stamp}`);
        const bundle = exportCodingBundle({
          store,
          outDir,
          projectIds: Array.isArray(body.projectIds) ? body.projectIds : null,
          chatIds: Array.isArray(body.chatIds) ? body.chatIds : null,
          includeArchived: body.includeArchived !== false,
          redact: body.redact !== false
        });
        return ok({ outDir: bundle.outDir, manifestPath: bundle.manifestPath, manifest: bundle.manifest });
      }

      return fail(404, "Unknown coding API route.");
    } catch (err) {
      if (
        err instanceof CodingQueueError
        || err instanceof LeaseConflictError
        || err instanceof WriteRouteRefusedError
        || err instanceof FailoverError
        || err instanceof DirectRunnerError
        || err instanceof DirectWorktreeError
        || err instanceof BrowserBrokerError
        || err instanceof BrowserProfileError
        || err instanceof BrowserEngineError
        || err instanceof PreviewProxyError
        || err instanceof SteelAdapterError
        || err instanceof CodingAuthBrokerError
      ) {
        return fail(err.status ?? 409, err.code ?? "conflict", { detail: err.message });
      }
      if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) {
        return fail(err.status, err.code ?? "bad_request", { detail: err.message });
      }
      return fail(500, String(err?.message ?? err ?? "Coding API error").slice(0, 240));
    }
  };
}
