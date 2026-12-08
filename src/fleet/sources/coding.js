// Transfer-aware Fleet source for native OpenAGI `direct_owned` coding chats
// and exact deduplication of transferred Paseo sessions.

import path from "node:path";
import { unwrapAntigravityPluginSessionId } from "../../coding/importers/paseo.js";
import { canonicalizeProjectName, isGarbageProjectName, isJunkProjectName, normalizeProjectAlias } from "../project-normalize.js";

export { canonicalizeProjectName, isGarbageProjectName, normalizeProjectAlias };

function extractPaseoAgentId(ref) {
  const s = String(ref ?? "").trim();
  if (!s) return null;
  const dot = s.lastIndexOf(".");
  if (dot >= 0 && dot < s.length - 1) return s.slice(dot + 1).trim();
  return s;
}

function addNativeSessionIds(set, rawProvider, rawSessionId) {
  const sid = String(rawSessionId ?? "").trim();
  if (!sid) return;
  const unwrapped = sid.startsWith("plugin:") ? unwrapAntigravityPluginSessionId(sid) : sid;
  const cleanId = unwrapped || sid;
  const prov = String(rawProvider ?? "").trim().toLowerCase();
  const normProv = prov === "agy" ? "antigravity" : (prov === "claude-code" ? "claude" : prov);

  set.add(cleanId);
  if (sid !== cleanId) set.add(sid);
  if (normProv && ["claude", "codex", "antigravity"].includes(normProv)) {
    set.add(`${normProv}:${cleanId}`);
    if (normProv === "antigravity") set.add(`agy:${cleanId}`);
  }
}

export function getTransferredPaseoRefs(codingStore) {
  const externalRefs = new Set();
  const agentIds = new Set();
  const nativeSessionIds = new Set();
  const byPaseoRef = new Map();

  if (!codingStore || typeof codingStore !== "object") {
    return { externalRefs, agentIds, nativeSessionIds, byPaseoRef };
  }

  let chats = [];
  try {
    chats = typeof codingStore.listAllChats === "function"
      ? codingStore.listAllChats({ includeArchived: true })
      : (typeof codingStore.listChats === "function" ? codingStore.listChats({ includeArchived: true, limit: 5000 }) : []);
  } catch {
    chats = [];
  }

  for (const chat of Array.isArray(chats) ? chats : []) {
    if (!chat || typeof chat !== "object") continue;
    const isTransferred = chat.executionState === "direct_owned"
      || chat.executionBinding?.transferredFrom === "paseo";
    if (!isTransferred) continue;

    const recordPaseoRef = (rawRef) => {
      const ref = String(rawRef ?? "").trim();
      if (!ref) return;
      externalRefs.add(ref);
      byPaseoRef.set(ref, chat.chatId);
      const agentId = extractPaseoAgentId(ref);
      if (agentId) {
        agentIds.add(agentId);
        byPaseoRef.set(agentId, chat.chatId);
      }
    };

    if (chat.executionBinding?.transferredExternalRef) {
      recordPaseoRef(chat.executionBinding.transferredExternalRef);
    }

    for (const prov of Array.isArray(chat.provenance) ? chat.provenance : []) {
      if (!prov || typeof prov !== "object") continue;
      const kind = String(prov.sourceKind ?? "").trim().toLowerCase();
      if (kind === "paseo" && prov.externalId) {
        recordPaseoRef(prov.externalId);
      } else if (["claude", "codex", "antigravity", "agy"].includes(kind) && prov.externalId) {
        addNativeSessionIds(nativeSessionIds, kind, prov.externalId);
      }
    }

    if (chat.metadata?.paseoAgentId) {
      const srv = String(chat.metadata?.paseoServerId || "local").trim();
      const rawAgent = String(chat.metadata.paseoAgentId).trim();
      if (rawAgent) {
        agentIds.add(rawAgent);
        byPaseoRef.set(rawAgent, chat.chatId);
        const fullRef = rawAgent.includes(".") ? rawAgent : `${srv}.${rawAgent}`;
        if (!externalRefs.has(fullRef)) {
          // Only synthesize fullRef if no canonical paseo ref was recorded yet.
          const hasAnyForAgent = [...externalRefs].some((r) => extractPaseoAgentId(r) === rawAgent);
          if (!hasAnyForAgent) {
            externalRefs.add(fullRef);
            byPaseoRef.set(fullRef, chat.chatId);
          }
        }
      }
    }

    const effectiveProvider = chat.executionBinding?.provider ?? chat.metadata?.provider ?? chat.provider ?? null;
    if (chat.executionBinding?.nativeSessionId) {
      addNativeSessionIds(nativeSessionIds, effectiveProvider, chat.executionBinding.nativeSessionId);
    }
    if (chat.metadata?.nativeSessionId) {
      addNativeSessionIds(nativeSessionIds, effectiveProvider, chat.metadata.nativeSessionId);
    }
    if (chat.metadata?.nativeHandle) {
      addNativeSessionIds(nativeSessionIds, effectiveProvider, chat.metadata.nativeHandle);
    }
  }

  return { externalRefs, agentIds, nativeSessionIds, byPaseoRef };
}

export function isPaseoThreadTransferred(thread, refs) {
  if (!thread || thread.kind !== "paseo" || !refs) return false;

  const key = String(thread.key ?? "").trim();
  const keyRef = key.startsWith("paseo:") ? key.slice("paseo:".length).trim() : "";
  if (keyRef && refs.externalRefs?.has(keyRef)) return true;

  const threadId = String(thread.id ?? "").trim();
  const serverId = String(thread.meta?.serverId ?? "").trim();
  if (serverId && threadId && refs.externalRefs?.has(`${serverId}.${threadId}`)) return true;
  if (threadId && refs.externalRefs?.has(threadId)) return true;

  const agentIdFromKey = extractPaseoAgentId(keyRef);
  if (agentIdFromKey && refs.agentIds?.has(agentIdFromKey)) return true;
  const agentIdFromId = extractPaseoAgentId(threadId);
  if (agentIdFromId && refs.agentIds?.has(agentIdFromId)) return true;

  const checkAlias = (rawAlias) => {
    const str = String(rawAlias ?? "").trim();
    if (!str) return false;
    if (refs.nativeSessionIds?.has(str)) return true;
    if (str.startsWith("plugin:")) {
      const unwrapped = unwrapAntigravityPluginSessionId(str);
      if (unwrapped && (refs.nativeSessionIds?.has(unwrapped) || refs.nativeSessionIds?.has(`antigravity:${unwrapped}`))) {
        return true;
      }
    }
    const colon = str.indexOf(":");
    if (colon > 0 && colon < str.length - 1) {
      const kind = str.slice(0, colon).trim().toLowerCase();
      let rest = str.slice(colon + 1).trim();
      if (rest.startsWith("plugin:")) {
        rest = unwrapAntigravityPluginSessionId(rest) ?? rest;
      }
      if (rest && refs.nativeSessionIds?.has(rest)) return true;
      if (kind === "agy" && rest && refs.nativeSessionIds?.has(`antigravity:${rest}`)) return true;
    }
    return false;
  };

  for (const alias of Array.isArray(thread.meta?.aliases) ? thread.meta.aliases : []) {
    if (checkAlias(alias)) return true;
  }
  const sessionId = thread.meta?.sessionId ?? thread.meta?.persistenceSessionId ?? null;
  if (sessionId && checkAlias(sessionId)) return true;

  return false;
}

export function listCodingFleetThreads(
  codingStore,
  { includeArchived = false, activeTurnChatIds = new Set() } = {}
) {
  if (!codingStore || typeof codingStore !== "object") return [];

  let chats = [];
  try {
    chats = typeof codingStore.listAllChats === "function"
      ? codingStore.listAllChats({ includeArchived })
      : (typeof codingStore.listChats === "function" ? codingStore.listChats({ includeArchived, limit: 5000 }) : []);
  } catch {
    return [];
  }

  const projectsById = new Map();
  try {
    for (const p of codingStore.listProjects?.({ includeArchived: true }) ?? []) {
      if (p?.projectId) projectsById.set(p.projectId, p);
    }
  } catch { /* non-fatal */ }

  const workspacesById = new Map();
  try {
    for (const w of codingStore.listWorkspaces?.() ?? []) {
      if (w?.workspaceId) workspacesById.set(w.workspaceId, w);
    }
  } catch { /* non-fatal */ }

  const activeSet = activeTurnChatIds instanceof Set
    ? activeTurnChatIds
    : new Set(Array.isArray(activeTurnChatIds) ? activeTurnChatIds : []);

  const threads = [];
  for (const chat of Array.isArray(chats) ? chats : []) {
    if (!chat || chat.executionState !== "direct_owned") continue;
    if (!includeArchived && chat.archivedAt) continue;

    const project = chat.projectId ? (projectsById.get(chat.projectId) ?? null) : null;
    const workspace = chat.workspaceId ? (workspacesById.get(chat.workspaceId) ?? null) : null;
    const cwd = workspace?.cwd ?? chat.executionBinding?.cwd ?? chat.metadata?.cwd ?? null;
    const repo = project?.repoSlug ?? null;
    const canonicalProject = canonicalizeProjectName({
      project: project?.name ?? null,
      repo,
      workspace: workspace?.displayName ?? null,
      cwd,
      fallback: "General"
    });
    const rawWorkspaceName = typeof workspace?.displayName === "string" ? workspace.displayName.trim() : "";
    const workspaceName = rawWorkspaceName && !isJunkProjectName(rawWorkspaceName)
      ? normalizeProjectAlias(rawWorkspaceName)
      : canonicalProject;
    const branch = chat.branch ?? workspace?.branch ?? null;

    let lastUserText = "";
    let lastUserAt = null;
    let lastAgentText = "";
    let lastAgentFull = "";
    let lastAgentAt = null;

    try {
      const tail = codingStore.readEvents?.(chat.chatId, { limit: 12 })?.events ?? [];
      for (const ev of tail) {
        if (!ev || ev.type !== "message" || !ev.text) continue;
        if (ev.role === "user") {
          lastUserText = ev.text;
          lastUserAt = ev.ts ?? ev.at ?? lastUserAt;
        } else if (ev.role === "assistant") {
          lastAgentFull = ev.text;
          lastAgentText = ev.text.length > 300 ? `${ev.text.slice(0, 299)}…` : ev.text;
          lastAgentAt = ev.ts ?? ev.at ?? lastAgentAt;
        }
      }
    } catch { /* non-fatal */ }

    if (!lastAgentText && !lastUserText && chat.lastMessagePreview) {
      lastAgentText = chat.lastMessagePreview;
      lastAgentFull = chat.lastMessagePreview;
      lastAgentAt = chat.updatedAt ?? chat.createdAt ?? null;
    }

    const isRunning = activeSet.has(chat.chatId) || chat.status === "running";
    const latestMessageAt = [lastAgentAt, lastUserAt]
      .filter((ts) => typeof ts === "string" && ts && Number.isFinite(Date.parse(ts)))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
    // Prefer real conversation activity timestamps over chat.updatedAt, because
    // importing historical Paseo sessions updates chat.updatedAt to import time
    // and would otherwise make months-old chats look freshly active.
    const lastActivityAt = latestMessageAt
      ?? chat.lastEventAt
      ?? chat.metadata?.lastActivityAt
      ?? (chat.executionBinding?.transferredFrom ? (chat.createdAt ?? chat.updatedAt) : (chat.updatedAt ?? chat.createdAt))
      ?? null;

    threads.push({
      key: `coding:${chat.chatId}`,
      kind: "coding",
      id: chat.chatId,
      title: chat.title || "OpenAGI chat",
      workspace: workspaceName,
      project: canonicalProject,
      repo,
      branch,
      cwd,
      agentStatus: isRunning ? "running" : "idle",
      live: !chat.archivedAt,
      archived: Boolean(chat.archivedAt),
      prRefs: Array.isArray(chat.prRefs) ? [...chat.prRefs] : [],
      lastUserText,
      lastUserAt,
      lastAgentText,
      lastAgentFull,
      lastAgentAt,
      lastActivityAt,
      meta: {
        transferredFrom: chat.executionBinding?.transferredFrom ?? null,
        transferredAt: chat.executionBinding?.transferredAt ?? null,
        chatId: chat.chatId,
        provider: chat.executionBinding?.provider ?? chat.provider ?? null,
        cwd,
        model: chat.executionBinding?.model ?? chat.model ?? null,
        nativeSessionId: chat.executionBinding?.nativeSessionId ?? null,
        resumeCommand: chat.executionBinding?.resumeCommand ?? null,
        hostNodeId: chat.executionBinding?.hostNodeId ?? chat.hostNodeId ?? "local",
        transferredFrom: chat.executionBinding?.transferredFrom ?? null,
        transferredExternalRef: chat.executionBinding?.transferredExternalRef ?? null
      }
    });
  }

  return threads;
}
