// HTTP route handler for /coding/api/* — Canonical Coding Workspace endpoints.
// Keeps owner-only export isolated from paired-phone routes; enforces 409
// fail-closed reply guard on history_only chats.

import path from "node:path";
import { resolveDataDir } from "../data-dir.js";
import { exportCodingBundle } from "./export.js";
import { previewImport, reconcileRemotePreviewWithStore, runImport, verifyChatResumable } from "./importers/index.js";
import { CODING_IMPORT_CAPABILITY_ID, pullRemoteImport } from "./remote-import.js";
import { isValidChatId } from "./store.js";

const PREFIX = "/coding/api/";

const ok = (body, status = 200) => ({ status, body });
const fail = (status, error, extra = {}) => ({ status, body: { error, ...extra } });

export function createCodingRoute({
  store,
  dataDir = null,
  nodeDispatch = null,
  localHostNodeId = () => "local",
  importerOptions = () => ({})
} = {}) {
  return async function codingRoute(method, pathname, url, readBody, { actor = "owner" } = {}) {
    if (!pathname.startsWith(PREFIX)) return null;
    if (!store) return fail(503, "Coding workspace store is unavailable.");

    const parts = pathname.slice(PREFIX.length).split("/").filter(Boolean);

    try {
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

      // /coding/api/chats/:chatId[...]
      if (parts[0] === "chats" && (parts.length === 2 || parts.length === 3)) {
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
          return ok({ chat, project, workspace });
        }

        if (parts[2] === "events") {
          if (method !== "GET") return fail(405, "Use GET.");
          const beforeRaw = url?.searchParams?.get("beforeSeq");
          const afterRaw = url?.searchParams?.get("afterSeq");
          const beforeSeq = beforeRaw != null && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : null;
          const afterSeq = afterRaw != null && /^\d+$/.test(afterRaw) ? Number(afterRaw) : null;
          const limit = Number(url?.searchParams?.get("limit") ?? 100);
          const result = store.readEvents(chatId, { beforeSeq, afterSeq, limit });
          return ok({ chatId, ...result });
        }

        if (parts[2] === "verify-resumable") {
          if (method !== "POST") return fail(405, "Use POST.");
          const localId = typeof localHostNodeId === "function" ? localHostNodeId() : String(localHostNodeId);
          const chatHost = chat.executionBinding?.hostNodeId ?? chat.hostNodeId ?? localId;
          const isRemote = Boolean(chatHost && chatHost !== "local" && chatHost !== localId);
          if (isRemote) {
            if (typeof nodeDispatch !== "function") {
              return fail(503, "Remote node dispatch is unavailable for verify-resumable.");
            }
            const workspace = chat.workspaceId
              ? store.listWorkspaces().find((w) => w.workspaceId === chat.workspaceId) ?? null
              : null;
            const runner = chat.executionBinding?.runner ?? chat.provider;
            const matchingProv = (chat.provenance ?? []).find((p) => p.sourceKind === runner && p.sourcePath);
            const verdict = await nodeDispatch(chatHost, CODING_IMPORT_CAPABILITY_ID, "verify_resumable", {
              chat: {
                runner,
                externalRef: chat.executionBinding?.externalRef ?? null,
                sourcePath: matchingProv?.sourcePath ?? null,
                cwd: workspace?.cwd ?? null,
                archived: Boolean(chat.archivedAt),
                metadata: chat.metadata ?? {}
              }
            });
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

        if (parts[2] === "reply") {
          if (method !== "POST") return fail(405, "Use POST.");
          if (chat.executionState === "history_only") {
            return fail(409, "history_only", {
              reason: chat.historyOnlyReason ?? "unverified",
              detail: "This chat is an imported read-only archive. Verify Resume or Start a Follow-Up Chat."
            });
          }
          // Live write routing lands in Slice 3 (Write Router + Fencing Leases).
          return fail(501, "live_write_router_pending", {
            detail: "Live coding-chat write routing is enabled in Phase 2."
          });
        }
      }

      // GET /coding/api/search
      if (parts.length === 1 && parts[0] === "search") {
        if (method !== "GET") return fail(405, "Use GET.");
        const query = url?.searchParams?.get("query") ?? "";
        const projectId = url?.searchParams?.get("projectId") || null;
        const hostNodeId = url?.searchParams?.get("hostNodeId") || null;
        const sourceKind = url?.searchParams?.get("sourceKind") || null;
        const includeArchived = url?.searchParams?.get("includeArchived") !== "0"
          && url?.searchParams?.get("includeArchived") !== "false";
        const limit = Number(url?.searchParams?.get("limit") ?? 25);
        const hits = await store.search(query, { projectId, hostNodeId, sourceKind, includeArchived, limit });
        return ok({ query, hits });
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
          if (isRemote) {
            if (typeof nodeDispatch !== "function") return fail(503, "Remote node dispatch is unavailable.");
            const rawPreview = await nodeDispatch(hostNodeId, CODING_IMPORT_CAPABILITY_ID, "preview", {
              sources: body.sources,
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
          if (isRemote) {
            if (typeof nodeDispatch !== "function") return fail(503, "Remote node dispatch is unavailable.");
            const job = await pullRemoteImport({
              store,
              dispatch: nodeDispatch,
              hostNodeId,
              sources: body.sources,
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
      return fail(500, String(err?.message ?? err ?? "Coding API error").slice(0, 240));
    }
  };
}
