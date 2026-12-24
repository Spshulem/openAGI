// Master Coordinator capabilities for FleetSupervisor:
//   - listWorkspaces: cross-host workspace/project inventory + overlap detection
//   - readChatTranscript: deep on-demand transcript reader (including sleeping Paseo chats)
//   - inspectRepoStatus: live GitHub PRs, CI rollups, recent merges, releases + session cross-ref
//   - startPaseoSession: spawns a new Paseo coding session in the right workspace & host
//   - batchActCards: rapid multi-card triage with per-card safety preflight

import { githubThrottle, throttledGh } from "./github-throttle.js";
import { workCheckDue } from "./work-check.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  SUPERVISOR_PREFIX,
  clampText,
  codexExecBarred,
  isSelfThread,
  openChatFor,
  parsePaseoThreadKey,
  parsePrRef,
  redactSecrets,
  runCommand
} from "./contracts.js";
import { chooseRoute } from "./policy.js";
import { readThreadConversation } from "./conversation.js";
import { normalizePaseoImages, parseModelVersionScore, readHostModelUsageCounts, resolveDefaultPaseoModeId, selectBestPaseoModel, titlesMatchForFailover } from "./paseo-delivery.js";
import { enforceCreatedPaseoSessionSettings } from "./paseo-settings.js";
import { appendStandingRulesToPrompt, ownerStandingRules } from "../owner-guidance.js";
import { collectArchiveThreads } from "./search.js";
import { hostApi, isLocalPaseoUrl, paseoThread, withPaseo } from "./sources/paseo.js";
import { listCodingFleetThreads } from "./sources/coding.js";
import { readWorkbenchTranscript } from "./sources/workbench.js";
import { createCanonicalId } from "../coding/store.js";
import { AGENT_LOCATIONS, DEFAULT_PASEO_MODELS, PASEO_EFFORT_LEVELS, ROUTINE_PASEO_MODELS } from "./preferences.js";
import { canonicalizeProjectName, extractProjectFromCwd, isJunkProjectName, normalizeProjectAlias } from "./project-normalize.js";
import { pickHealthyProviderAndModel, probeProxyAvailableProviders } from "./proxy-health.js";
import { readExhaustedLoadBalancerProviders } from "./lb-status.js";
import { pickPriorityEntry, priorityModelFor, priorityModelMap, rankProvidersForSelection } from "./provider-priority.js";
import { getCachedWordOfModelSnapshot, inferTaskType, rankCandidatesWithWordOfModel, taskProvider } from "./word-of-model.js";
import { frontierCatalogModels, latestCatalogModel } from "../model-upgrades.js";

const OPAQUE_ID_RE = /^(?:paseo chat|wks_[0-9a-f]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{6,}|[0-9a-f]{12,64}|(?=[0-9a-f]*\d)[0-9a-f]{4,11})$/i;
const REPO_SLUG_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/;

function cleanName(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || OPAQUE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function deriveProjectInfo({ cwd = null, workspace = null, projectName = null, repo = null, prRefs = [] } = {}) {
  const resolvedRepo = (typeof repo === "string" && REPO_SLUG_RE.test(repo.trim()) ? repo.trim() : null)
    ?? parsePrRef(prRefs?.[0])?.repo
    ?? null;
  const rawCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim().replace(/\/+$/, "") : null;
  const ws = cleanName(workspace);
  const explicitProj = projectName && !/imported[-_ ]history/i.test(String(projectName))
    ? cleanName(projectName)
    : null;

  let project = null;
  let worktree = null;
  const migrated = Boolean(rawCwd && rawCwd.includes("/paseo/migrated/"));

  if (rawCwd) {
    const wtMatch = /\/(?:\.paseo|paseo)\/worktrees\/([^/]+)\/([^/]+)/.exec(rawCwd);
    const condWsMatch = /\/conductor\/workspaces\/([^/]+)\/([^/]+)/.exec(rawCwd);
    const condDotMatch = /\/([^/]+)\/\.conductor\/([^/]+)/.exec(rawCwd);
    const condRepoMatch = /\/conductor\/repos\/([^/]+)/.exec(rawCwd);
    const codexWtMatch = /\/codex-worktrees\/[0-9a-f]+\/([^/]+)/i.exec(rawCwd);
    const devMatch = /(?:\/Users\/[^/]+|\/home\/[^/]+)\/(?:Dev|Developer|Code|Projects|Repos)\/([^/]+)/i.exec(rawCwd);
    if (wtMatch) {
      project = wtMatch[1];
      worktree = wtMatch[2];
    } else if (condWsMatch) {
      project = condWsMatch[1];
      worktree = condWsMatch[2];
    } else if (condDotMatch) {
      project = condDotMatch[1];
      worktree = condDotMatch[2];
    } else if (condRepoMatch) {
      project = condRepoMatch[1];
    } else if (codexWtMatch) {
      project = codexWtMatch[1];
    } else if (devMatch) {
      project = devMatch[1];
    } else if (!/\/imported[-_ ]history(?:\/|$)/i.test(rawCwd) && !/\/codex-worktrees\/[0-9a-f]+$/i.test(rawCwd)) {
      const base = path.basename(rawCwd);
      if (base && base !== "." && base !== "/" && !OPAQUE_ID_RE.test(base) && !/^\d{3,6}$/.test(base)) {
        project = base;
      }
    }
  }

  if (!project && explicitProj && !/^\d{3,6}$/.test(explicitProj)) {
    project = explicitProj;
  }

  const repoShort = resolvedRepo ? (resolvedRepo.split("/")[1] ?? null) : null;
  if (repoShort) {
    if (!project || project.toLowerCase() !== repoShort.toLowerCase()) {
      project = repoShort;
    }
  }
  if (!project && ws) {
    project = ws;
  }

  const label = project || ws || "unknown";
  return {
    key: label.toLowerCase(),
    name: label,
    worktree: worktree || (ws && ws.toLowerCase() !== label.toLowerCase() ? ws : null),
    repo: resolvedRepo,
    cwd: rawCwd,
    migrated
  };
}

function scoreWorkspaceTarget({ cwd, migrated, worktree, status, updatedAt }) {
  if (!cwd) return -1000;
  let score = 0;
  if (!migrated) score += 40;
  if (!worktree && !cwd.includes("/.conductor/") && !cwd.includes("/worktrees/")) score += 20;
  if (status === "running") score += 10;
  else if (status === "idle") score += 6;
  const ts = Date.parse(updatedAt ?? "") || 0;
  score += Math.min(10, Math.max(0, ts / 1e12));
  return score;
}

function isThreadArchived(thread) {
  return Boolean(
    thread?.archived
    || thread?.archivedAt
    || thread?.state === "archived"
    || thread?.agentStatus === "archived"
    || thread?.excluded === "archived"
  );
}

export function evaluateSessionRoutability(thread, supervisor = null) {
  if (!thread || !thread.key) {
    return { state: "archived", archived: true, blockedOnPermission: false, wakeable: false };
  }
  const effectiveSelfConfig = supervisor?.config
    ? { ...supervisor.config, selfSessionIds: [...(supervisor.config.selfSessionIds ?? []), ...(supervisor?.store?.selfSessions?.() ?? [])] }
    : null;
  if (thread.excluded === "self" || thread.excluded === "paseo-migrated" || (effectiveSelfConfig && isSelfThread(thread, effectiveSelfConfig))) {
    return { state: "archived", archived: true, blockedOnPermission: false, wakeable: false };
  }
  const archived = isThreadArchived(thread);
  const state = archived ? "archived" : normalizeSessionState(thread);
  const blockedOnPermission = Boolean(
    thread.meta?.pendingPermission || thread.meta?.pendingCard || thread.meta?.blockedOnOwner || thread.meta?.prompt
  );
  const wakeable = state !== "archived"
    && thread.wakeable !== false
    && (thread.kind === "paseo"
      ? true
      : !codexExecBarred(thread)
        && Boolean(chooseRoute(thread, "propose", supervisor?.lastDelivery ?? { mode: "cli", ready: null })));
  return { state, archived, blockedOnPermission, wakeable };
}

function normalizeSessionState(thread) {
  if (isThreadArchived(thread)) return "archived";
  const raw = thread?.agentStatus ?? thread?.state ?? "unknown";
  if (thread?.excluded === "closed" || raw === "closed") return "sleeping";
  if (raw === "waiting" || thread?.meta?.blockedOnOwner) return "waiting";
  if (raw === "error" || thread?.error) return "error";
  if (raw === "running") return "running";
  if (raw === "idle") {
    if (thread?.kind === "claude" && thread?.live?.status === "busy") return "running";
    return "idle";
  }
  if (thread?.live === true || thread?.live?.status === "busy" || thread?.live?.status === "running") {
    return "running";
  }
  return String(raw || "idle");
}

function mergeDiscoveredIntoKnown(supervisor, thread) {
  if (!thread?.key || typeof supervisor?.recordDiscoveredThread !== "function") return thread;
  return supervisor.recordDiscoveredThread(thread);
}

// Collapses legacy Codex/Claude/Conductor/Antigravity rows that are already
// represented by a Paseo session (either via `excluded === "paseo-migrated"`
// or matching `meta.aliases`) so coordinator session counts, host ownership,
// PR links, and overlap warnings never double-count one physical session.
function collapseMigratedThreads(threads) {
  const list = [...threads].filter((t) => t?.key);
  const paseoByKey = new Map();
  const aliasOwnerKey = new Map();

  for (const t of list) {
    if (t.kind !== "paseo") continue;
    const copy = {
      ...t,
      prRefs: [...(t.prRefs ?? [])],
      meta: { ...(t.meta ?? {}), aliases: [...(t.meta?.aliases ?? [])] }
    };
    paseoByKey.set(copy.key, copy);
    for (const alias of copy.meta.aliases) {
      if (alias) aliasOwnerKey.set(alias, copy.key);
    }
  }

  const out = [];
  for (const t of list) {
    if (t.kind === "paseo") continue;
    const ownerKey = aliasOwnerKey.get(t.key)
      ?? (t.claudeSessionId ? aliasOwnerKey.get(`claude:${t.claudeSessionId}`) : null)
      ?? (t.meta?.claudeKey ? aliasOwnerKey.get(t.meta.claudeKey) : null)
      ?? null;
    if (ownerKey && paseoByKey.has(ownerKey)) {
      const owner = paseoByKey.get(ownerKey);
      owner.prRefs = [...new Set([...(owner.prRefs ?? []), ...(t.prRefs ?? [])])];
      owner.repo = owner.repo ?? t.repo ?? null;
      if (!owner.branch && t.branch && owner.meta?.isLocalHost !== false) {
        owner.branch = t.branch;
      }
      if (!owner.meta.aliases.includes(t.key)) owner.meta.aliases.push(t.key);
      continue;
    }
    if (t.excluded === "paseo-migrated") continue;
    out.push(t);
  }

  return [...paseoByKey.values(), ...out];
}

const PASEO_PROJECTS_CACHE_TTL_MS = 10 * 60_000;
const paseoProjectsByHostCache = new Map();

function parsePaseoProjectRepo(projectKey) {
  const m = /^remote:github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(String(projectKey ?? "").trim());
  return m ? m[1] : null;
}

async function raceTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), ms);
        timer.unref?.();
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function loadPaseoProjectsMap(api, serverId, { useCache = true } = {}) {
  if (typeof api?.projects?.list !== "function") return new Map();
  const now = Date.now();
  const cached = useCache ? paseoProjectsByHostCache.get(serverId) : null;
  if (cached && now - cached.at < PASEO_PROJECTS_CACHE_TTL_MS) {
    return cached.map;
  }
  const fetchPromise = (async () => {
    const res = await api.projects.list();
    const list = res?.projects ?? res?.entries ?? [];
    const map = new Map();
    for (const prj of Array.isArray(list) ? list : []) {
      if (!prj?.projectId) continue;
      if (prj.projectKind === "non_git" && /imported history/i.test(String(prj.projectDisplayName ?? ""))) {
        continue;
      }
      map.set(prj.projectId, {
        projectId: prj.projectId,
        projectKey: prj.projectKey ?? null,
        repo: parsePaseoProjectRepo(prj.projectKey),
        displayName: cleanName(prj.projectCustomName || prj.projectDisplayName) ?? null,
        rootPath: typeof prj.projectRootPath === "string" && prj.projectRootPath.trim() ? prj.projectRootPath.trim() : null
      });
    }
    if (useCache) paseoProjectsByHostCache.set(serverId, { at: Date.now(), map });
    return map;
  })();

  try {
    return await raceTimeout(fetchPromise, 5_000);
  } catch {
    // Let slow initial cold scan populate cache in background if still running, fall back to stale cache or empty map now.
    fetchPromise.catch(() => {});
    return cached?.map ?? new Map();
  }
}

async function fetchPaseoHostInventory(config, { includeArchived = false, factory } = {}) {
  if (!config?.paseo?.enabled) return { hosts: [], threads: [], emptyWorkspaces: [] };
  const inventoryConfig = {
    ...config,
    paseo: { ...config.paseo, timeoutMs: Math.max(config.paseo?.timeoutMs ?? 30_000, 30_000) }
  };
  const selfIsLocal = isLocalPaseoUrl(inventoryConfig.paseo?.url);
  const useProjectCache = !factory;
  return withPaseo(inventoryConfig, async (client, signal) => {
    const directory = await client.hosts.list();
    const selfId = directory?.self?.serverId ?? "local";
    const selfLabel = directory?.self?.label || directory?.self?.hostname || "local";
    const hostEntries = [
      { serverId: selfId, label: selfLabel, status: "online" },
      ...(directory?.hosts ?? [])
        .filter((h) => h?.serverId && h.enabled && h.status === "online" && h.serverId !== selfId)
        .map((h) => ({ serverId: h.serverId, label: h.label || h.hostname || h.serverId, status: "online" }))
    ];

    const perHost = await Promise.all(hostEntries.map(async (host) => {
      signal.throwIfAborted();
      const hostThreads = [];
      const hostEmptyWorkspaces = [];
      let api;
      try {
        api = await hostApi(client, host.serverId, directory);
      } catch {
        return { hostThreads, hostEmptyWorkspaces };
      }

      const [projectsById, workspacesById] = await Promise.all([
        loadPaseoProjectsMap(api, host.serverId, { useCache: useProjectCache }),
        (async () => {
          const map = new Map();
          if (typeof api?.workspaces?.list !== "function") return map;
          try {
            const wsRes = await raceTimeout(api.workspaces.list({ page: { limit: 200 } }), 20_000);
            for (const ws of wsRes?.entries ?? []) {
              if (!ws?.id) continue;
              const labels = Array.isArray(ws.labels)
                ? ws.labels.filter((l) => typeof l === "string" && l.trim()).map((l) => l.trim())
                : [];
              const dir = ws.workspaceDirectory ?? ws.directory ?? ws.projectRootPath ?? null;
              const projName = cleanName(ws.projectCustomName || ws.projectDisplayName) ?? null;
              if (ws.projectKind === "non_git" && /imported history/i.test(String(ws.projectDisplayName ?? ""))) {
                continue;
              }
              map.set(ws.id, {
                id: ws.id,
                projectId: ws.projectId ?? null,
                projectName: projName,
                projectRootPath: typeof ws.projectRootPath === "string" && ws.projectRootPath.trim() ? ws.projectRootPath.trim() : null,
                name: cleanName(ws.title || ws.name) ?? null,
                directory: typeof dir === "string" && dir.trim() ? dir.trim() : null,
                archivedAt: ws.archivingAt ?? ws.archivedAt ?? null,
                labels
              });
            }
          } catch { /* workspaces.list is optional across daemon builds */ }
          return map;
        })()
      ]);

      for (const ws of workspacesById.values()) {
        if (ws.archivedAt && !includeArchived) continue;
        if (/imported history/i.test(String(ws.projectName ?? "")) && !(ws.labels?.length > 0)) continue;
        const prj = ws.projectId ? projectsById.get(ws.projectId) : null;
        const wsDir = ws.projectRootPath ?? prj?.rootPath ?? ws.directory ?? null;
        if (!wsDir) continue;
        hostEmptyWorkspaces.push({
          serverId: host.serverId,
          hostLabel: host.label,
          cwd: wsDir,
          workspace: ws.name ?? null,
          projectName: prj?.displayName ?? ws.projectName ?? null,
          repo: prj?.repo ?? null,
          labels: ws.labels
        });
      }

      for (const prj of projectsById.values()) {
        if (!prj.rootPath) continue;
        hostEmptyWorkspaces.push({
          serverId: host.serverId,
          hostLabel: host.label,
          cwd: prj.rootPath,
          workspace: prj.displayName ?? null,
          projectName: prj.displayName ?? null,
          repo: prj.repo ?? null,
          labels: []
        });
      }

      let cursor;
      const seen = new Set();
      for (let page = 0; page < 8; page += 1) {
        signal.throwIfAborted();
        const res = await api.agents.list({
          filter: { includeArchived: Boolean(includeArchived), includeBackground: true },
          sort: [{ key: "updated_at", direction: "desc" }],
          page: { limit: 100, ...(cursor ? { cursor } : {}) }
        });
        for (const entry of res?.entries ?? []) {
          const agent = entry?.agent ?? entry;
          if (!agent?.id) continue;
          if (!includeArchived && agent.archivedAt) continue;
          const row = paseoThread(agent, host.serverId, [], true);
          const wsMeta = agent.workspaceId ? workspacesById.get(agent.workspaceId) : null;
          const prjMeta = wsMeta?.projectId ? projectsById.get(wsMeta.projectId) : null;
          if (!row.repo && prjMeta?.repo) row.repo = prjMeta.repo;
          if (!row.workspace && wsMeta?.name) row.workspace = clampText(wsMeta.name, 80);
          row.meta.hostLabel = host.label;
          row.meta.rawStatus = agent.status ?? "idle";
          row.meta.isLocalHost = Boolean(selfIsLocal && host.serverId === selfId);
          row.meta.paseoWorkspaceName = wsMeta?.name ?? null;
          row.meta.paseoProjectName = prjMeta?.displayName ?? wsMeta?.projectName ?? null;
          row.meta.paseoLabels = wsMeta?.labels ?? [];
          row.meta.paseoProjectRoot = prjMeta?.rootPath ?? wsMeta?.projectRootPath ?? null;
          hostThreads.push(row);
        }
        if (!res?.pageInfo?.hasMore) break;
        cursor = res.pageInfo.nextCursor;
        if (!cursor || seen.has(cursor)) break;
        seen.add(cursor);
      }
      return { hostThreads, hostEmptyWorkspaces };
    }));

    return {
      hosts: hostEntries,
      threads: perHost.flatMap((h) => h.hostThreads),
      emptyWorkspaces: perHost.flatMap((h) => h.hostEmptyWorkspaces)
    };
  }, factory);
}

export async function listWorkspaces(supervisor, { query = "", includeArchived = false, limit = 30, maxSessionsPerWorkspace = null, preferCache = false, live = null, liveTimeoutMs = undefined, factory } = {}) {
  const effectiveLiveTimeoutMs = liveTimeoutMs === undefined
    ? Math.min(60_000, Math.max(30_000, Number(supervisor?.config?.paseo?.timeoutMs) || 30_000))
    : liveTimeoutMs;
  const maxWorkspaces = Math.min(60, Math.max(1, Number(limit) || 30));
  const byKey = new Map();
  const hostLabels = new Map();

  for (const [k, t] of supervisor?.knownThreads ?? []) {
    if (k && t && (includeArchived || !isThreadArchived(t))) byKey.set(k, t);
  }
  for (const [k, t] of supervisor?.lastThreads ?? []) {
    if (k && t && (includeArchived || !isThreadArchived(t))) byKey.set(k, t);
  }

  const scopeKey = includeArchived ? "archived" : "active";
  const cachedByScope = supervisor?._cachedWorkspaceInventoryByScope ?? null;
  const cachedInv = cachedByScope?.[scopeKey] ?? null;
  let emptyWorkspaces = Array.isArray(cachedInv?.emptyWorkspaces)
    ? [...cachedInv.emptyWorkspaces]
    : [];
  for (const [serverId, label] of cachedInv?.hostLabels ?? []) {
    hostLabels.set(serverId, label);
  }
  const sourceErrors = {};
  const WORKSPACE_INVENTORY_TTL_MS = 10 * 60_000;
  const invStale = !cachedInv || (Date.now() - Number(cachedInv.at ?? 0)) > WORKSPACE_INVENTORY_TTL_MS;
  const runLiveInventoryFetch = async () => {
    const fetchPromise = fetchPaseoHostInventory(supervisor.config, { includeArchived, factory });
    let liveData;
    if (Number.isFinite(effectiveLiveTimeoutMs) && effectiveLiveTimeoutMs > 0) {
      let timer = null;
      try {
        liveData = await Promise.race([
          fetchPromise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Paseo workspace inventory timed out")), effectiveLiveTimeoutMs);
            timer.unref?.();
          })
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      fetchPromise.catch(() => {});
    } else {
      liveData = await fetchPromise;
    }
    const nextEmpty = liveData.emptyWorkspaces ?? [];
    const nextLabels = new Map();
    for (const h of liveData.hosts ?? []) nextLabels.set(h.serverId, h.label);
    if (supervisor && typeof supervisor === "object") {
      supervisor._cachedWorkspaceInventoryByScope ??= {};
      supervisor._cachedWorkspaceInventoryByScope[scopeKey] = {
        at: Date.now(),
        emptyWorkspaces: [...nextEmpty],
        hostLabels: [...nextLabels.entries()]
      };
    }
    for (const fresh of liveData.threads ?? []) {
      const merged = mergeDiscoveredIntoKnown(supervisor, fresh);
      byKey.set(fresh.key, merged);
    }
    return { emptyWorkspaces: nextEmpty, hostLabels: nextLabels };
  };

  const shouldFetchLive = live === true || (live !== false && (!preferCache || byKey.size === 0));
  if (supervisor?.config?.paseo?.enabled && shouldFetchLive) {
    try {
      const refreshed = await runLiveInventoryFetch();
      emptyWorkspaces = refreshed.emptyWorkspaces;
      for (const [sid, lbl] of refreshed.hostLabels) hostLabels.set(sid, lbl);
    } catch (error) {
      // Degrade to the cached scan threads when Paseo is unreachable or
      // answers badly, and say so (the reply and the daemon log).
      sourceErrors.paseo = clampText(redactSecrets(String(error?.message ?? error ?? "Paseo unavailable")), 200);
      supervisor?.noteSourceError?.("paseo", error, "workspaces");
    }
  } else if (supervisor?.config?.paseo?.enabled && live !== false && preferCache && invStale) {
    supervisor._workspaceInventoryRefreshPromises ??= {};
    if (!supervisor._workspaceInventoryRefreshPromises[scopeKey]) {
      // Non-blocking background refresh scoped by includeArchived so 0-agent
      // workspaces populate without stalling UI reads or leaking archived entries.
      const bgPromise = runLiveInventoryFetch()
        .catch(() => {})
        .finally(() => {
          if (supervisor._workspaceInventoryRefreshPromises?.[scopeKey] === bgPromise) {
            supervisor._workspaceInventoryRefreshPromises[scopeKey] = null;
          }
        });
      supervisor._workspaceInventoryRefreshPromises[scopeKey] = bgPromise;
    }
  }

  const state = supervisor?.getState?.() ?? {};
  const cardPrByThread = new Map();
  for (const c of state.cards ?? []) {
    if (c?.threadKey && c?.prRef) cardPrByThread.set(c.threadKey, c.prRef);
  }

  const groups = new Map();
  const ensureGroup = (info) => {
    const normalizedKey = String(info.key ?? "").trim().toLowerCase() || "general";
    let group = groups.get(normalizedKey);
    if (!group) {
      group = {
        id: normalizedKey,
        name: info.name,
        repo: info.repo ?? null,
        counts: { running: 0, idle: 0, sleeping: 0, archived: 0, total: 0 },
        hostsMap: new Map(),
        prSessions: new Map(),
        activeCwdSessions: new Map(),
        candidates: [],
        sessions: []
      };
      groups.set(normalizedKey, group);
    } else if (!group.repo && info.repo) {
      group.repo = info.repo;
    }
    return group;
  };

  const repoByRootPath = new Map();
  const knownRepoByCompactName = new Map();
  const noteKnownRepo = (slug) => {
    if (!slug || !REPO_SLUG_RE.test(slug)) return;
    const short = slug.split("/")[1] ?? "";
    const compact = short.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (compact) knownRepoByCompactName.set(compact, slug);
  };
  for (const ws of emptyWorkspaces) {
    if (ws.repo) {
      noteKnownRepo(ws.repo);
      if (ws.cwd) repoByRootPath.set(`${ws.serverId}:${ws.cwd.replace(/\/+$/, "")}`, ws.repo);
    }
  }
  for (const t of byKey.values()) {
    const tRepo = t?.repo ?? parsePrRef(t?.prRefs?.[0])?.repo ?? null;
    if (tRepo) {
      noteKnownRepo(tRepo);
      const tCwd = (t?.meta?.paseoProjectRoot || t?.meta?.paseoCwd || t?.cwd || "").replace(/\/+$/, "");
      const tSrv = t?.meta?.serverId ?? (t?.kind === "paseo" ? parsePaseoThreadKey(t.key)?.serverId : null) ?? "local";
      if (tCwd) repoByRootPath.set(`${tSrv}:${tCwd}`, tRepo);
    }
  }
  const inferRepoFromLabels = (labels) => {
    for (const raw of labels ?? []) {
      const slash = String(raw ?? "").indexOf("/");
      if (slash <= 0) continue;
      const compact = String(raw).slice(0, slash).toLowerCase().replace(/[^a-z0-9]/g, "");
      if (compact && knownRepoByCompactName.has(compact)) return knownRepoByCompactName.get(compact);
    }
    return null;
  };
  const lookupRootRepo = (serverId, cwd) => {
    if (!cwd) return null;
    const norm = cwd.replace(/\/+$/, "");
    const direct = repoByRootPath.get(`${serverId}:${norm}`);
    if (direct) return direct;
    for (const [k, r] of repoByRootPath) {
      if (k.startsWith(`${serverId}:`) && norm.startsWith(`${k.slice(serverId.length + 1)}/`)) {
        return r;
      }
    }
    return null;
  };

  for (const ws of emptyWorkspaces) {
    const inferredRepo = ws.repo ?? lookupRootRepo(ws.serverId, ws.cwd) ?? inferRepoFromLabels(ws.labels);
    const info = deriveProjectInfo({ cwd: ws.cwd, workspace: ws.workspace, projectName: ws.projectName, repo: inferredRepo });
    if (info.key === "unknown") continue;
    const group = ensureGroup(info);
    const wsScore = scoreWorkspaceTarget({ cwd: ws.cwd, migrated: info.migrated, worktree: info.worktree, status: "idle", updatedAt: null });
    group.candidates.push({
      serverId: ws.serverId,
      hostLabel: ws.hostLabel,
      cwd: ws.cwd,
      score: wsScore
    });
    const hostBucket = group.hostsMap.get(ws.serverId) ?? {
      serverId: ws.serverId,
      label: ws.hostLabel,
      count: 0,
      activeCount: 0,
      preferredCwd: ws.cwd,
      preferredPaseoCwd: ws.cwd,
      isPaseo: true,
      bestScore: wsScore,
      bestPaseoScore: wsScore
    };
    hostBucket.isPaseo = true;
    if (wsScore > (hostBucket.bestScore ?? -Infinity)) {
      hostBucket.bestScore = wsScore;
      hostBucket.preferredCwd = ws.cwd;
    }
    if (wsScore > (hostBucket.bestPaseoScore ?? -Infinity)) {
      hostBucket.bestPaseoScore = wsScore;
      hostBucket.preferredPaseoCwd = ws.cwd;
    }
    group.hostsMap.set(ws.serverId, hostBucket);
  }

  const effectiveSelfConfig = supervisor?.config
    ? { ...supervisor.config, selfSessionIds: [...(supervisor.config.selfSessionIds ?? []), ...(supervisor?.store?.selfSessions?.() ?? [])] }
    : null;
  let countedSessions = 0;

  for (const thread of collapseMigratedThreads(byKey.values())) {
    if (!thread?.key) continue;
    if (thread.excluded === "self" || (effectiveSelfConfig && isSelfThread(thread, effectiveSelfConfig))) continue;
    const cwd = thread.meta?.paseoCwd ?? thread.cwd ?? null;
    const serverId = thread.meta?.serverId ?? (thread.kind === "paseo" ? parsePaseoThreadKey(thread.key)?.serverId : null) ?? "local";
    const cardRefs = [thread.key, ...(thread.meta?.aliases ?? [])]
      .map((k) => cardPrByThread.get(k))
      .filter(Boolean);
    const prRefs = [...new Set([
      ...(thread.prRefs ?? []),
      ...cardRefs
    ].filter(Boolean))];
    const resolvedRepo = thread.repo
      ?? lookupRootRepo(serverId, thread.meta?.paseoProjectRoot || cwd)
      ?? inferRepoFromLabels(thread.meta?.paseoLabels);
    const info = deriveProjectInfo({
      cwd,
      workspace: thread.workspace,
      projectName: thread.meta?.paseoProjectName ?? null,
      repo: resolvedRepo,
      prRefs
    });
    const group = ensureGroup(info);

    const sessionState = normalizeSessionState(thread);
    countedSessions += 1;
    group.counts.total += 1;
    if (sessionState === "archived") group.counts.archived += 1;
    else if (sessionState === "sleeping") group.counts.sleeping += 1;
    else if (sessionState === "running" || sessionState === "waiting") group.counts.running += 1;
    else group.counts.idle += 1;

    const hostLabel = thread.meta?.hostLabel ?? hostLabels.get(serverId) ?? serverId;

    if (cwd && thread.kind === "paseo") {
      const candidateScore = scoreWorkspaceTarget({
        cwd,
        migrated: info.migrated,
        worktree: info.worktree,
        status: sessionState,
        updatedAt: thread.lastActivityAt
      });
      group.candidates.push({ serverId, hostLabel, cwd, score: candidateScore });
    }

    const hostEntry = group.hostsMap.get(serverId) ?? {
      serverId,
      label: hostLabel,
      count: 0,
      activeCount: 0,
      preferredCwd: cwd ?? null,
      preferredPaseoCwd: thread.kind === "paseo" ? (cwd ?? null) : null,
      isPaseo: thread.kind === "paseo",
      bestScore: -Infinity,
      bestPaseoScore: -Infinity
    };
    if (thread.kind === "paseo") hostEntry.isPaseo = true;
    hostEntry.count += 1;
    if (sessionState === "running" || sessionState === "waiting" || sessionState === "idle") {
      hostEntry.activeCount = (hostEntry.activeCount ?? 0) + 1;
    }
    if (cwd) {
      const sc = scoreWorkspaceTarget({ cwd, migrated: info.migrated, worktree: info.worktree, status: sessionState, updatedAt: thread.lastActivityAt });
      if (sc > (hostEntry.bestScore ?? -Infinity)) {
        hostEntry.bestScore = sc;
        hostEntry.preferredCwd = cwd;
      }
      if (thread.kind === "paseo" && sc > (hostEntry.bestPaseoScore ?? -Infinity)) {
        hostEntry.bestPaseoScore = sc;
        hostEntry.preferredPaseoCwd = cwd;
      }
    }
    group.hostsMap.set(serverId, hostEntry);

    if (sessionState !== "archived") {
      for (const ref of prRefs) {
        const list = group.prSessions.get(ref) ?? [];
        list.push({ key: thread.key, title: thread.title, state: sessionState, host: hostLabel });
        group.prSessions.set(ref, list);
      }
      if (cwd && sessionState === "running") {
        const cwdKey = `${serverId}:${cwd}`;
        const list = group.activeCwdSessions.get(cwdKey) ?? [];
        list.push({ key: thread.key, title: thread.title, state: sessionState, host: hostLabel, cwd });
        group.activeCwdSessions.set(cwdKey, list);
      }
    }

    const { blockedOnPermission, wakeable: hasRoute } = evaluateSessionRoutability(thread, supervisor);

    group.sessions.push({
      key: thread.key,
      kind: thread.kind,
      title: clampText(redactSecrets(thread.title || thread.workspace || thread.key), 120),
      workspace: info.worktree ?? cleanName(thread.workspace) ?? null,
      workspaceId: thread.meta?.workspaceId ?? null,
      paseoLabels: Array.isArray(thread.meta?.paseoLabels) ? thread.meta.paseoLabels.slice(0, 6) : [],
      cwd,
      serverId: thread.kind === "paseo" ? serverId : null,
      host: hostLabel,
      provider: thread.meta?.provider ?? thread.kind,
      state: sessionState,
      wakeable: hasRoute,
      blockedOnPermission,
      prRefs: prRefs.slice(0, 4),
      lastActivityAt: thread.lastActivityAt ?? null,
      snippet: clampText(redactSecrets(thread.lastAgentText || thread.reason || ""), 220) || null,
      openChat: thread.openChat ?? openChatFor(thread)
    });
  }

  const needle = String(query ?? "").trim().toLowerCase();
  const workspaces = [];

  for (const group of groups.values()) {
    group.sessions.sort((a, b) => {
      const rank = (s) => (s.state === "running" || s.state === "waiting" ? 0 : s.state === "error" ? 1 : s.state === "idle" ? 2 : s.state === "sleeping" ? 3 : 4);
      return rank(a) - rank(b) || String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? ""));
    });

    if (needle) {
      const groupMatch = group.name.toLowerCase().includes(needle)
        || String(group.repo ?? "").toLowerCase().includes(needle)
        || [...group.hostsMap.values()].some((h) => String(h.preferredCwd ?? "").toLowerCase().includes(needle) || String(h.label ?? "").toLowerCase().includes(needle));
      const matchingSessions = groupMatch
        ? group.sessions
        : group.sessions.filter((s) =>
            s.title.toLowerCase().includes(needle)
            || String(s.cwd ?? "").toLowerCase().includes(needle)
            || String(s.workspace ?? "").toLowerCase().includes(needle)
            || s.prRefs.some((r) => r.toLowerCase().includes(needle))
          );
      if (!groupMatch && matchingSessions.length === 0) continue;
      if (!groupMatch) group.sessions = matchingSessions;
    }

    group.candidates.sort((a, b) => b.score - a.score);
    const bestTarget = group.candidates[0] ?? null;

    const overlaps = [];
    for (const [prRef, list] of group.prSessions) {
      if (list.length >= 2) {
        overlaps.push({
          kind: "same_pr",
          target: prRef,
          detail: `${list.length} sessions reference ${prRef}`,
          sessions: list.slice(0, 5)
        });
      }
    }
    for (const [, list] of group.activeCwdSessions) {
      const running = list.filter((s) => s.state === "running");
      if (running.length >= 2) {
        const dirName = path.basename(running[0].cwd) || running[0].cwd;
        overlaps.push({
          kind: "concurrent_cwd",
          target: running[0].cwd,
          detail: `${running.length} running chats are editing ${dirName} simultaneously`,
          sessions: running.slice(0, 5)
        });
      }
    }

    const perWorkspaceSessions = Number.isInteger(maxSessionsPerWorkspace) && maxSessionsPerWorkspace > 0
      ? Math.min(200, maxSessionsPerWorkspace)
      : (needle ? 25 : 8);
    workspaces.push({
      id: group.id,
      name: group.name,
      repo: group.repo,
      counts: group.counts,
      defaultTarget: bestTarget
        ? { serverId: bestTarget.serverId, hostLabel: bestTarget.hostLabel, cwd: bestTarget.cwd }
        : null,
      hosts: [...group.hostsMap.values()].map(({ bestScore: _b, bestPaseoScore: _bp, ...h }) => h),
      referencedPrs: [...group.prSessions.keys()].slice(0, 12),
      overlaps,
      recentChats: group.sessions.slice(0, perWorkspaceSessions),
      latestActivityAt: group.sessions[0]?.lastActivityAt ?? null
    });
  }

  workspaces.sort((a, b) =>
    (b.counts.running - a.counts.running)
    || (b.overlaps.length - a.overlaps.length)
    || (b.counts.idle - a.counts.idle)
    || String(b.latestActivityAt ?? "").localeCompare(String(a.latestActivityAt ?? ""))
    || a.name.localeCompare(b.name)
  );

  const filteredSessionsCount = needle
    ? workspaces.reduce((sum, w) => sum + (w.counts?.total ?? 0), 0)
    : countedSessions;

  return {
    scannedAt: new Date().toISOString(),
    query: needle || null,
    totalWorkspaces: workspaces.length,
    totalSessions: filteredSessionsCount,
    workspaces: workspaces.slice(0, maxWorkspaces),
    ...(Object.keys(sourceErrors).length ? { sourceErrors } : {})
  };
}

export async function readChatTranscript(supervisor, { key, limit = 20, requireLive = false, factory } = {}) {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey) throw new Error("Pass a session key (e.g. paseo:<serverId>.<agentId> or workbench:<sessionId>).");
  const maxMessages = Math.min(60, Math.max(1, Number(limit) || 20));
  let paseoLiveFallback = false;

  if (cleanKey.startsWith("workbench:")) {
    return await readWorkbenchTranscript(supervisor?.config, cleanKey, {
      limit: maxMessages,
      client: supervisor?.runtime?.workbench ?? null
    });
  }

  if (cleanKey.startsWith("paseo:")) {
    if (!supervisor?.config?.paseo?.enabled) {
      if (requireLive) throw new Error("Paseo integration is not enabled to verify live chat state.");
      paseoLiveFallback = true;
    } else {
      const parsed = parsePaseoThreadKey(cleanKey);
      if (!parsed) throw new Error(`Invalid Paseo thread key "${clampText(cleanKey, 120)}".`);
      try {
        const paseoTimeoutCap = requireLive ? 15_000 : 12_000;
        const readCfg = {
          ...supervisor.config,
          paseo: { ...supervisor.config.paseo, timeoutMs: Math.min(supervisor.config.paseo.timeoutMs ?? paseoTimeoutCap, paseoTimeoutCap) }
        };
        return await withPaseo(readCfg, async (client, signal) => {
          const directory = await client.hosts.list();
          const api = await hostApi(client, parsed.serverId, directory);
          const ref = api.agents.ref(parsed.agentId);
          const history = await ref.timeline.refetch({
            direction: "tail",
            limit: Math.min(160, Math.max(40, maxMessages * 4))
          });
          signal.throwIfAborted();
          if (history?.error) throw new Error(String(history.error));
          const agent = history?.agent ?? ref.current() ?? { id: parsed.agentId, status: "idle" };
          const entries = Array.isArray(history?.entries) ? history.entries : [];
          const freshThread = paseoThread(agent, parsed.serverId, entries, true);
          mergeDiscoveredIntoKnown(supervisor, freshThread);

          const messages = entries
            .filter((e) => ["user_message", "assistant_message", "error"].includes(e?.item?.type))
            .slice(-maxMessages)
            .map((e) => {
              if (e.item.type === "error") {
                return {
                  role: "error",
                  text: clampText(redactSecrets(String(e.item.message ?? "")), 1200),
                  at: e.timestamp ?? null
                };
              }
              const rawText = String(e.item.text ?? "");
              const isSup = e.item.type === "user_message" && rawText.startsWith(SUPERVISOR_PREFIX);
              return {
                role: isSup ? "supervisor" : e.item.type === "user_message" ? "user" : "assistant",
                text: redactSecrets(rawText).slice(-3000),
                at: e.timestamp ?? null
              };
            });

          const effectiveStatus = agent.archivedAt
            ? "archived"
            : (freshThread.agentStatus && freshThread.agentStatus !== "unknown"
                ? freshThread.agentStatus
                : (agent.status ?? "idle"));

          return {
            key: cleanKey,
            kind: "paseo",
            title: freshThread.title,
            workspace: freshThread.workspace,
            repo: freshThread.repo,
            prRefs: freshThread.prRefs ?? [],
            serverId: parsed.serverId,
            cwd: agent.cwd ?? null,
            status: effectiveStatus,
            agentStatus: freshThread.agentStatus ?? effectiveStatus,
            archived: Boolean(agent.archivedAt),
            wakeable: !agent.archivedAt,
            live: true,
            fresh: true,
            requiresAttention: agent.requiresAttention === true,
            pendingProviderHandoff: Boolean(agent.pendingProviderHandoff),
            pendingCard: freshThread.meta?.pendingCard ?? null,
            pendingPermission: freshThread.meta?.pendingPermission ?? null,
            messageCount: messages.length,
            messages,
            openChat: openChatFor(freshThread)
          };
        }, factory);
      } catch (err) {
        if (requireLive) {
          throw new Error(`Could not read live Paseo chat "${clampText(cleanKey, 120)}": ${clampText(err?.message ?? String(err), 160)}`);
        }
        // Fall back to local/cached transcript (or session-index) if host is temporarily offline.
        paseoLiveFallback = true;
        const fallback = supervisor?.lastThreads?.get(cleanKey) ?? supervisor?.knownThreads?.get(cleanKey) ?? null;
        if (!fallback) {
          const indexed = typeof supervisor?.sessionIndex?.getSession === "function"
            ? await supervisor.sessionIndex.getSession(cleanKey).catch(() => null)
            : (typeof supervisor?.sessionIndex?.getSessionSync === "function"
              ? supervisor.sessionIndex.getSessionSync(cleanKey)
              : null);
          if (indexed) {
            const messages = [];
            if (indexed.description) {
              messages.push({ role: "assistant", text: clampText(redactSecrets(String(indexed.description)), 1800), at: indexed.lastActivityAt ?? null });
            }
            if (indexed.transcriptExcerpt) {
              messages.push({ role: "assistant", text: clampText(redactSecrets(String(indexed.transcriptExcerpt)), 2400), at: indexed.lastActivityAt ?? null });
            }
            return {
              key: cleanKey,
              kind: indexed.kind ?? "paseo",
              title: indexed.title ?? cleanKey,
              workspace: indexed.workspace ?? null,
              repo: indexed.repo ?? null,
              prRefs: Array.isArray(indexed.prRefs) ? indexed.prRefs : [],
              serverId: parsed.serverId,
              cwd: null,
              status: indexed.status ?? "idle",
              agentStatus: indexed.status ?? "idle",
              archived: Boolean(indexed.archived),
              wakeable: !indexed.archived,
              live: false,
              fresh: false,
              fallbackSource: "session-index",
              transcriptPath: indexed.transcriptPath ?? indexed.meta?.file ?? null,
              deliverables: Array.isArray(indexed.deliverables) ? indexed.deliverables : [],
              messageCount: messages.length,
              messages,
              openChat: indexed.openChat ?? null
            };
          }
          throw new Error(`Could not read Paseo chat "${clampText(cleanKey, 120)}": ${clampText(err?.message ?? String(err), 160)}`);
        }
      }
    }
  }

  let thread = supervisor?.lastThreads?.get(cleanKey) ?? supervisor?.knownThreads?.get(cleanKey) ?? null;
  if (!thread && cleanKey.startsWith("antigravity:")) {
    const cid = cleanKey.slice("antigravity:".length);
    const archives = await collectArchiveThreads({
      query: cid,
      homeDir: supervisor?.config?.paths?.home ?? os.homedir(),
      includeRemotePaseoHosts: Boolean(supervisor?.config?.paseo?.enabled)
    });
    thread = archives.get(cleanKey) ?? null;
    if (thread) mergeDiscoveredIntoKnown(supervisor, thread);
  }
  if (!thread) {
    if (requireLive) throw new Error("No current session status available for this transcript.");
    const conv = await supervisor?.threadConversation?.(cleanKey);
    if (!conv) throw new Error(`No session found with key "${clampText(cleanKey, 120)}". Call fleet_workspaces or fleet_search first.`);
    return {
      key: cleanKey,
      kind: cleanKey.split(":")[0] || "unknown",
      title: cleanKey,
      status: "idle",
      prRefs: [],
      messageCount: (conv.messages ?? []).slice(-maxMessages).length,
      messages: (conv.messages ?? []).slice(-maxMessages).map((m) => ({
        role: m.role,
        text: redactSecrets(String(m.text ?? "")).slice(-3000),
        at: m.at ?? null
      }))
    };
  }

  let liveThread = thread;
  if (requireLive) {
    liveThread = await supervisor.refreshThread?.(thread);
    if (!liveThread || liveThread.key !== cleanKey || liveThread.kind !== thread.kind || liveThread.writerLocked) {
      throw new Error("The source session could not be refreshed.");
    }
  }
  const codingStore = liveThread.kind === "coding"
    ? supervisor.runtime?.codingStore ?? supervisor.runtime?.getCodingStore?.() : null;
  if (requireLive && liveThread.kind === "coding" && !codingStore?.readEvents) {
    throw new Error("Current coding transcript unavailable.");
  }
  const conv = await readThreadConversation(liveThread, supervisor.config, {
    codingStore, requireLive
  });
  if (requireLive && (conv?.unavailableReason || conv?.queuedTurns?.length || !conv?.messages?.length)) {
    throw new Error("Current transcript unavailable or a turn is queued.");
  }
  const messages = (conv?.messages ?? []).slice(-maxMessages).map((m) => ({
    role: m.role,
    text: redactSecrets(String(m.text ?? "")).slice(-3000),
    at: m.at ?? null
  }));
  return {
    key: cleanKey,
    kind: thread.kind,
    title: thread.title ?? cleanKey,
    workspace: thread.workspace ?? null,
    repo: thread.repo ?? null,
    prRefs: thread.prRefs ?? [],
    cwd: thread.meta?.paseoCwd ?? thread.cwd ?? null,
    status: normalizeSessionState(liveThread),
    ...(requireLive ? {
      fresh: true,
      requiresAttention: Boolean(liveThread.requiresAttention || liveThread.meta?.blockedOnOwner),
      pendingPermission: Boolean(liveThread.meta?.pendingPermission),
      pendingCard: Boolean(liveThread.meta?.pendingCard),
      pendingProviderHandoff: Boolean(liveThread.meta?.pendingProviderHandoff)
    } : {}),
    wakeable: !isThreadArchived(thread),
    ...(paseoLiveFallback ? { live: false, fresh: false } : {}),
    messageCount: messages.length,
    messages,
    openChat: thread.openChat ?? openChatFor(thread)
  };
}

function parseGitRemoteRepo(remoteUrl) {
  const raw = String(remoteUrl ?? "").trim().replace(/\.git$/i, "");
  const httpsMatch = /github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(raw);
  return httpsMatch ? httpsMatch[1] : null;
}

const ROLLUP_FAILED_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const ROLLUP_FAILED_STATES = new Set(["FAILURE", "ERROR"]);
const ROLLUP_PENDING_STATUSES = new Set(["IN_PROGRESS", "QUEUED", "WAITING", "PENDING", "REQUESTED"]);
const ROLLUP_PENDING_STATES = new Set(["PENDING", "EXPECTED"]);

function summarizeStatusRollup(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) {
    return { ciState: "NONE", failingChecks: [], pendingChecks: [] };
  }
  const failing = [];
  const pending = [];
  for (const item of rollup) {
    const label = String(item?.name || item?.context || "check").trim();
    const status = String(item?.status ?? "").toUpperCase();
    const conclusion = String(item?.conclusion ?? "").toUpperCase();
    const state = String(item?.state ?? "").toUpperCase();
    if (ROLLUP_FAILED_CONCLUSIONS.has(conclusion) || ROLLUP_FAILED_STATES.has(state)) {
      failing.push(label);
    } else if ((status && status !== "COMPLETED" && ROLLUP_PENDING_STATUSES.has(status)) || ROLLUP_PENDING_STATES.has(state) || ROLLUP_PENDING_STATES.has(conclusion)) {
      pending.push(label);
    }
  }
  const ciState = failing.length > 0 ? "FAILURE" : pending.length > 0 ? "PENDING" : "SUCCESS";
  return {
    ciState,
    failingChecks: [...new Set(failing)].slice(0, 6),
    pendingChecks: [...new Set(pending)].slice(0, 6)
  };
}

async function resolveRepoSlug(supervisor, { repo, workspace, runImpl, ghBin, factory }) {
  const rawRepo = typeof repo === "string" ? repo.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/+$/, "") : "";
  if (REPO_SLUG_RE.test(rawRepo)) return rawRepo;

  const targetName = (rawRepo || String(workspace ?? "").trim()).toLowerCase();
  if (!targetName) throw new Error("Provide repo ('owner/name') or workspace name (e.g. 'bb-recorder').");

  const mergedThreadMap = new Map([
    ...(supervisor?.knownThreads ?? []),
    ...(supervisor?.lastThreads ?? [])
  ]);
  const allThreads = collapseMigratedThreads(mergedThreadMap.values());
  const state = supervisor?.getState?.() ?? {};
  const candidateRepos = new Map();
  const noteRepo = (slug) => {
    if (!slug || !REPO_SLUG_RE.test(slug)) return;
    candidateRepos.set(slug, (candidateRepos.get(slug) ?? 0) + 1);
  };

  for (const t of allThreads) {
    const info = deriveProjectInfo({ cwd: t?.meta?.paseoCwd ?? t?.cwd, workspace: t?.workspace, repo: t?.repo, prRefs: t?.prRefs });
    if (info.key === targetName || String(t?.workspace ?? "").toLowerCase() === targetName) {
      noteRepo(info.repo);
      for (const ref of t?.prRefs ?? []) noteRepo(parsePrRef(ref)?.repo);
    }
    const directRepo = t?.repo ?? parsePrRef(t?.prRefs?.[0])?.repo ?? null;
    if (directRepo && directRepo.split("/")[1]?.toLowerCase() === targetName) {
      noteRepo(directRepo);
    }
  }
  for (const c of state.cards ?? []) {
    const cRepo = c?.repo ?? parsePrRef(c?.prRef)?.repo ?? null;
    if (cRepo && (cRepo.split("/")[1]?.toLowerCase() === targetName || String(c?.workspace ?? "").toLowerCase() === targetName)) {
      noteRepo(cRepo);
    }
  }

  if (candidateRepos.size > 0) {
    return [...candidateRepos.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }

  // Probe local checkout git remote ONLY for paths verified to belong to this computer.
  let localPaseoServerId;
  const resolveLocalPaseoServerId = async () => {
    if (localPaseoServerId !== undefined) return localPaseoServerId;
    if (!supervisor?.config?.paseo?.enabled || !isLocalPaseoUrl(supervisor.config.paseo?.url)) {
      localPaseoServerId = null;
      return null;
    }
    try {
      const probeCfg = {
        ...supervisor.config,
        paseo: { ...supervisor.config.paseo, timeoutMs: Math.min(supervisor.config.paseo.timeoutMs ?? 5000, 5000) }
      };
      localPaseoServerId = await withPaseo(probeCfg, async (client) => (await client.hosts.list())?.self?.serverId ?? null, factory);
    } catch {
      localPaseoServerId = null;
    }
    return localPaseoServerId;
  };

  for (const t of allThreads) {
    const cwd = t?.kind === "paseo" ? (t?.meta?.paseoCwd ?? null) : (t?.cwd ?? null);
    if (!cwd) continue;
    const info = deriveProjectInfo({ cwd, workspace: t?.workspace });
    if (info.key !== targetName) continue;

    let ownedLocally = t?.kind !== "paseo";
    if (t?.kind === "paseo") {
      if (t.meta?.isLocalHost === true) {
        ownedLocally = true;
      } else if (t.meta?.isLocalHost === false) {
        ownedLocally = false;
      } else if (t.meta?.serverId) {
        const selfId = await resolveLocalPaseoServerId();
        ownedLocally = Boolean(selfId && t.meta.serverId === selfId);
      }
    }
    if (!ownedLocally) continue;

    try {
      if (fs.existsSync(cwd)) {
        const gitRes = await runImpl("git", ["-C", cwd, "remote", "get-url", "origin"], { timeoutMs: 4000 });
        if (gitRes.code === 0) {
          const parsed = parseGitRemoteRepo(gitRes.stdout);
          if (parsed) return parsed;
        }
      }
    } catch { /* ignore */ }
  }

  // Generic GitHub CLI lookup across authenticated orgs/user.
  const searchRes = await runImpl(
    ghBin,
    ["search", "repos", targetName, "--limit", "8", "--json", "fullName,updatedAt"],
    { timeoutMs: 10_000 }
  );
  if (searchRes.code === 0 && searchRes.stdout) {
    try {
      const items = JSON.parse(searchRes.stdout);
      if (Array.isArray(items) && items.length > 0) {
        const exact = items
          .filter((it) => String(it?.fullName ?? "").split("/")[1]?.toLowerCase() === targetName)
          .sort((a, b) => String(b?.updatedAt ?? "").localeCompare(String(a?.updatedAt ?? "")));
        if (exact[0]?.fullName) return exact[0].fullName;
      }
    } catch { /* ignore */ }
  }

  throw new Error(`Could not resolve GitHub owner/repo for "${clampText(rawRepo || workspace, 80)}". Pass repo as "owner/name".`);
}

export async function inspectRepoStatus(supervisor, { repo = null, workspace = null, limit = 15, run = null, factory = null } = {}) {
  const rawRun = run ?? supervisor?.deps?.run ?? runCommand;
  const throttle = supervisor?.githubThrottle ?? githubThrottle;
  // An owner's read: it waits only for a real limit, not a low background
  // budget, and shares a read already in flight.
  const runImpl = (bin, args, options) => throttledGh(rawRun, bin, args, options, { throttle, background: false, caller: "repo-status" });
  const ghBin = supervisor?.config?.bins?.gh ?? "gh";
  const maxOpen = Math.min(30, Math.max(1, Number(limit) || 15));
  const held = throttle.blocking({ background: false });
  if (held) throw new Error(`GitHub not queried: ${held.message} This is GitHub's limit, not the fleet computer being offline.`);
  const resolvedRepo = await resolveRepoSlug(supervisor, { repo, workspace, runImpl, ghBin, factory });

  const [openRes, mergedRes, releaseRes] = await Promise.all([
    runImpl(
      ghBin,
      [
        "pr", "list", "--repo", resolvedRepo, "--state", "open", "--limit", String(maxOpen),
        "--json", "number,title,headRefName,baseRefName,isDraft,mergeStateStatus,reviewDecision,statusCheckRollup,updatedAt,url"
      ],
      { timeoutMs: 15_000 }
    ),
    runImpl(
      ghBin,
      [
        "pr", "list", "--repo", resolvedRepo, "--state", "merged", "--limit", "10",
        "--json", "number,title,headRefName,mergedAt,url"
      ],
      { timeoutMs: 12_000 }
    ),
    runImpl(
      ghBin,
      [
        "release", "list", "--repo", resolvedRepo, "--limit", "5",
        "--json", "tagName,name,publishedAt,isDraft,isPrerelease"
      ],
      { timeoutMs: 10_000 }
    ).catch(() => ({ code: 1, stdout: "[]", stderr: "" }))
  ]);

  if (openRes.throttled) {
    throw new Error(`GitHub not queried: ${openRes.cooldown?.message ?? clampText(redactSecrets(openRes.stderr || "GitHub rate limit"), 200)} This is GitHub's limit, not the fleet computer being offline.`);
  }
  if (openRes.code !== 0) {
    throw new Error(`GitHub PR query failed for ${resolvedRepo}: ${clampText(redactSecrets(openRes.stderr || openRes.stdout || "gh error"), 200)}`);
  }

  let rawOpen = [];
  let rawMerged = [];
  let rawReleases = [];
  try { rawOpen = JSON.parse(openRes.stdout || "[]"); } catch { rawOpen = []; }
  try { if (mergedRes.code === 0) rawMerged = JSON.parse(mergedRes.stdout || "[]"); } catch { rawMerged = []; }
  try { if (releaseRes.code === 0) rawReleases = JSON.parse(releaseRes.stdout || "[]"); } catch { rawReleases = []; }

  // Open/merged list endpoints do not include a tracked PR that was closed
  // without merging. Reconcile a small bounded set of cached Active Work/PR
  // refs with the authoritative single-PR endpoint so an obsolete orphan
  // cannot remain OPEN forever.
  const trackedRefs = new Map();
  const addTrackedRef = (ref) => {
    const parsed = parsePrRef(ref);
    if (parsed?.repo?.toLowerCase() === resolvedRepo.toLowerCase()) {
      const canonicalRef = `${resolvedRepo}#${parsed.number}`;
      trackedRefs.set(canonicalRef, {
        number: parsed.number,
        reconciledAt: supervisor?.lastPrs?.get?.(canonicalRef)?.reconciledAt ?? null
      });
    }
  };
  for (const ref of supervisor?.lastPrs?.keys?.() ?? []) addTrackedRef(ref);
  for (const thread of [...(supervisor?.knownThreads ?? []), ...(supervisor?.lastThreads ?? [])].map(([, value]) => value)) {
    for (const ref of thread?.prRefs ?? []) addTrackedRef(ref);
  }
  const dueNumbers = new Set();
  const now = supervisor?.now?.() ?? Date.now();
  for (const item of supervisor?.activeWork?.state?.items ?? []) {
    addTrackedRef(item?.prRef);
    if (!workCheckDue(item, now)) continue;
    const pr = parsePrRef(item.prRef);
    if (pr?.repo.toLowerCase() === resolvedRepo.toLowerCase()) dueNumbers.add(pr.number);
  }
  const represented = new Set([
    ...(Array.isArray(rawOpen) ? rawOpen : []).map((pr) => `${resolvedRepo}#${pr.number}`),
    ...(Array.isArray(rawMerged) ? rawMerged : []).map((pr) => `${resolvedRepo}#${pr.number}`)
  ]);
  const trackedPrs = [];
  const backlog = [...trackedRefs.entries()]
    .filter(([ref]) => !represented.has(ref))
    .sort(([, a], [, b]) => (Date.parse(a.reconciledAt ?? "") || 0) - (Date.parse(b.reconciledAt ?? "") || 0));
  // A goal's deadline needs its own PR read. Give due checks up to half
  // the existing budget so a failing lookup cannot starve ordinary reads.
  const due = backlog.filter(([, pr]) => dueNumbers.has(pr.number)).slice(0, 4);
  const trackedCandidates = [...due, ...backlog.filter(entry => !due.includes(entry))].slice(0, 8);
  await Promise.all(trackedCandidates.map(async ([ref, number]) => {
    try {
      const viewed = await runImpl(
        ghBin,
        ["pr", "view", String(number.number), "--repo", resolvedRepo,
          "--json", "number,title,state,headRefName,baseRefName,isDraft,mergeStateStatus,reviewDecision,statusCheckRollup,updatedAt,closedAt,mergedAt,url,headRefOid"],
        { timeoutMs: 12_000 }
      );
      if (viewed.code !== 0) return;
      const pr = JSON.parse(viewed.stdout || "{}");
      const rollup = summarizeStatusRollup(pr.statusCheckRollup);
      const reconciledAt = new Date().toISOString();
      trackedPrs.push({
        number: number.number,
        ref,
        title: clampText(redactSecrets(String(pr.title ?? "")), 160),
        url: pr.url ?? null,
        state: String(pr.state ?? "").toUpperCase() || null,
        headRef: pr.headRefName ?? null,
        baseRef: pr.baseRefName ?? null,
        headOid: pr.headRefOid ?? null,
        isDraft: Boolean(pr.isDraft),
        mergeState: pr.mergeStateStatus ?? null,
        reviewDecision: pr.reviewDecision ?? null,
        ciState: rollup.ciState,
        failingChecks: rollup.failingChecks,
        pendingChecks: rollup.pendingChecks,
        updatedAt: pr.updatedAt ?? null,
        closedAt: pr.closedAt ?? null,
        mergedAt: pr.mergedAt ?? null,
        reconciledAt
      });
      const cached = supervisor?.lastPrs?.get?.(ref);
      if (cached) supervisor.lastPrs.set(ref, { ...cached, reconciledAt });
    } catch { /* a stale/missing ref is left unchanged */ }
  }));

  const allThreads = collapseMigratedThreads(
    new Map([
      ...(supervisor?.knownThreads ?? []),
      ...(supervisor?.lastThreads ?? [])
    ]).values()
  );

  const matchSessionsForPr = (prRef, headRef) => {
    const linked = [];
    for (const t of allThreads) {
      if (!t?.key || isThreadArchived(t)) continue;
      const refs = t.prRefs ?? [];
      const samePr = refs.includes(prRef);
      const threadRepo = t.repo ?? parsePrRef(refs[0])?.repo ?? null;
      const sameBranch = Boolean(
        headRef &&
        t.branch &&
        t.branch === headRef &&
        threadRepo &&
        threadRepo.toLowerCase() === resolvedRepo.toLowerCase()
      );
      if (!samePr && !sameBranch) continue;
      linked.push({
        key: t.key,
        title: clampText(redactSecrets(t.title || t.workspace || t.key), 100),
        state: normalizeSessionState(t),
        serverId: t.meta?.serverId ?? null
      });
    }
    return linked;
  };

  const openPrs = (Array.isArray(rawOpen) ? rawOpen : []).map((pr) => {
    const ref = `${resolvedRepo}#${pr.number}`;
    const rollup = summarizeStatusRollup(pr.statusCheckRollup);
    const linkedSessions = matchSessionsForPr(ref, pr.headRefName);
    const activeOwners = linkedSessions.filter((s) => ["running", "waiting", "idle"].includes(s.state));
    return {
      number: pr.number,
      ref,
      title: clampText(redactSecrets(String(pr.title ?? "")), 160),
      url: pr.url ?? null,
      headRef: pr.headRefName ?? null,
      baseRef: pr.baseRefName ?? null,
      isDraft: Boolean(pr.isDraft),
      mergeState: pr.mergeStateStatus ?? null,
      reviewDecision: pr.reviewDecision ?? null,
      ciState: rollup.ciState,
      failingChecks: rollup.failingChecks,
      pendingChecks: rollup.pendingChecks,
      updatedAt: pr.updatedAt ?? null,
      linkedSessions: linkedSessions.slice(0, 6),
      orphaned: !pr.isDraft && activeOwners.length === 0,
      overlapping: linkedSessions.length >= 2
    };
  });

  const recentlyMerged = (Array.isArray(rawMerged) ? rawMerged : []).map((pr) => ({
    number: pr.number,
    ref: `${resolvedRepo}#${pr.number}`,
    title: clampText(redactSecrets(String(pr.title ?? "")), 160),
    headRef: pr.headRefName ?? null,
    mergedAt: pr.mergedAt ?? null,
    url: pr.url ?? null
  }));

  const releases = (Array.isArray(rawReleases) ? rawReleases : []).map((rel) => ({
    tag: rel.tagName ?? null,
    name: clampText(redactSecrets(String(rel.name || rel.tagName || "")), 120),
    publishedAt: rel.publishedAt ?? null,
    isDraft: Boolean(rel.isDraft),
    isPrerelease: Boolean(rel.isPrerelease)
  }));

  return {
    repo: resolvedRepo,
    checkedAt: new Date().toISOString(),
    summary: {
      openCount: openPrs.length,
      greenReadyCount: openPrs.filter((p) => !p.isDraft && p.ciState === "SUCCESS" && p.mergeState !== "DIRTY").length,
      ciFailingCount: openPrs.filter((p) => p.ciState === "FAILURE").length,
      draftCount: openPrs.filter((p) => p.isDraft).length,
      orphanedCount: openPrs.filter((p) => p.orphaned).length,
      overlappingPrCount: openPrs.filter((p) => p.overlapping).length
    },
    openPrs,
    trackedPrs,
    recentlyMerged,
    releases
  };
}

function tokenizeMatchQuery(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

const COMPLEX_EFFORT_PROMPT_RE = /\b(?:architect(?:ure|ural)?|root[- ]?cause|security\s+audit|audit|migrat(?:e|ion)|multi[- ]?pr|refactor|investigat(?:e|ion)|reliability\s+incident|deep\s+dive|spec\b|system\s+design|race\s+condition|deadlock)\b/i;

export function isComplexTaskPrompt(prompt = "", title = "") {
  const combined = [title, prompt].filter(Boolean).join("\n");
  if (!combined.trim()) return false;
  return COMPLEX_EFFORT_PROMPT_RE.test(combined);
}

function wordOfModelHarnessForProvider(provider) {
  const prov = String(provider ?? "").trim().toLowerCase();
  if (prov === "claude") return "claude-code";
  if (prov === "codex") return "codex";
  if (prov === "antigravity" || prov === "gemini") return "gemini-cli";
  return null;
}

function isNonCodingCandidateModel(modelId) {
  return /(?:^|[-_/])(?:image|auto-review|embedding|whisper|tts|audio|realtime)(?:$|[-_/])/i.test(String(modelId ?? ""));
}

function isExpensiveFlagshipCandidate(modelId, provider, flagshipModel) {
  const m = String(modelId ?? "").trim().toLowerCase();
  if (!m) return false;
  if (flagshipModel && m === String(flagshipModel).trim().toLowerCase()) return true;
  if (provider === "claude") return /\bopus\b|opus[-.]?\d/i.test(m);
  if (provider === "codex") return /\bpro\b|gpt-6\.2/i.test(m);
  return false;
}

// Older catalogs still advertise the retired family alias alongside real pins.
const RETIRED_OPUS_5 = /^(?:anthropic\/|claude\/)?(?:claude[- /]?)?opus[- ]?5$/i;

function availableOpus5(models) {
  const releases = (Array.isArray(models) ? models : [])
    .filter((m) => m?.isSelectable !== false)
    .map((m) => String(m?.id ?? m).trim())
    .filter((id) => /^claude-opus-5-(?:[5-9]|\d{2})$/.test(id));
  return latestCatalogModel("anthropic", releases);
}

export function resolveSmartModelForTask({
  provider,
  explicitModel = null,
  prompt = "",
  title = "",
  effort = null,
  preferences = null,
  availableModels = null,
  wordOfModelSnapshot = null,
  dataDir = null,
  store = null,
  onWordOfModelRank = null,
  threadKey = null
} = {}) {
  const cleanExplicit = typeof explicitModel === "string" && explicitModel.trim()
    ? clampText(explicitModel.trim(), 120)
    : null;
  const prov = String(provider ?? "").trim().toLowerCase() || "claude";
  if (cleanExplicit) {
    return prov === "claude" && RETIRED_OPUS_5.test(cleanExplicit)
      ? availableOpus5(availableModels) ?? DEFAULT_PASEO_MODELS.claude
      : cleanExplicit;
  }

  // Only the requested family may use this policy. Provider pins and
  // unavailable providers are resolved by the caller before ranking.
  if (prov === taskProvider(prompt, title)) {
    const target = DEFAULT_PASEO_MODELS[prov];
    if (!availableModels?.length || availableModels.some((m) => (m?.id ?? m) === target)) return target;
  }
  const prefModel = typeof preferences?.defaultModels?.[prov] === "string" && preferences.defaultModels[prov].trim()
    ? clampText(preferences.defaultModels[prov].trim(), 120)
    : null;
  const flagshipModel = prefModel ?? DEFAULT_PASEO_MODELS[prov] ?? DEFAULT_PASEO_MODELS.claude;

  const explicitEffort = normalizeEffortId(effort);
  const isComplexTier = preferences?.smartModelRouting === false
    || explicitEffort === "xhigh"
    || explicitEffort === "max"
    || isComplexTaskPrompt(prompt, title);

  const requestedBaseline = isComplexTier || prov === "claude"
    ? flagshipModel
    : (ROUTINE_PASEO_MODELS[prov] ?? flagshipModel);

  // An old host can advertise only 5.5. Do not inject a newer model
  // into its candidates just because it is now the install default.
  const usableAvailable = (Array.isArray(availableModels) ? availableModels : [])
    .map((m) => (typeof m === "string" ? m.trim() : String(m?.id ?? "").trim()))
    .filter((m) => m && !isNonCodingCandidateModel(m) && !RETIRED_OPUS_5.test(m));
  const baseline = usableAvailable.length && !usableAvailable.includes(requestedBaseline)
    ? usableAvailable[0] : requestedBaseline;

  const envDisabled = ["0", "false", "off", "no"].includes(String(process.env.OPENAGI_WORD_OF_MODEL ?? "").trim().toLowerCase());
  const wordOfModelEnabled = typeof preferences?.wordOfModelEnabled === "boolean"
    ? preferences.wordOfModelEnabled
    : !envDisabled;

  if (!wordOfModelEnabled || !Array.isArray(availableModels) || availableModels.length <= 1) {
    return baseline;
  }

  const snapshot = wordOfModelSnapshot ?? (dataDir ? getCachedWordOfModelSnapshot(dataDir) : null);
  if (!snapshot || !snapshot.models || Object.keys(snapshot.models).length === 0) {
    return baseline;
  }

  const candidates = [baseline, ...usableAvailable.filter((m) => m.toLowerCase() !== baseline.toLowerCase())];
  if (candidates.length <= 1) return baseline;

  const taskType = inferTaskType(prompt, title);
  const harness = wordOfModelHarnessForProvider(prov);
  const emitWomTelemetry = (ranking, pool, chosenModel, tier) => {
    const chosen = chosenModel ?? baseline;
    const reordered = chosen.toLowerCase() !== baseline.toLowerCase();
    if (!ranking?.usedEvidence && !reordered) return;
    const topEntry = ranking?.ranked?.[0] ?? null;
    const payload = {
      provider: prov,
      taskType,
      harness,
      tier,
      baseline,
      chosen,
      reordered,
      usedEvidence: Boolean(ranking?.usedEvidence),
      candidateCount: pool.length,
      topScore: Number.isFinite(topEntry?.score) ? topEntry.score : null,
      candidates: pool.slice(0, 6)
    };
    try {
      if (typeof onWordOfModelRank === "function") {
        onWordOfModelRank(payload);
      }
    } catch { /* telemetry callback never affects model selection */ }
    try {
      if (typeof store?.recordAction === "function") {
        store.recordAction({
          kind: "routing",
          playbook: "wom-rank",
          threadKey: threadKey ?? null,
          route: prov,
          status: "ok",
          reason: clampText(
            `WoM ranked ${prov} (${taskType}, ${pool.length} candidates): ${baseline} -> ${chosen}${reordered ? " [reordered]" : " [confirmed]"}`,
            240
          ),
          detail: JSON.stringify(payload)
        });
      }
    } catch { /* telemetry recording never breaks routing */ }
  };

  const fullRanking = rankCandidatesWithWordOfModel({
    candidates,
    provider: prov,
    taskType,
    harness,
    snapshot
  });

  if (isComplexTier) {
    const chosen = fullRanking.best ?? baseline;
    emitWomTelemetry(fullRanking, candidates, chosen, "complex");
    return chosen;
  }

  // Routine-tier guardrail: do not randomly jump to expensive flagship models
  // unless the routine baseline has a verified severe regression (e.g. false_done_claim >= 0.3).
  const baselineEval = fullRanking.ranked.find((r) => r.candidate.toLowerCase() === baseline.toLowerCase());
  if (baselineEval?.severeRegression === true) {
    const chosen = fullRanking.best ?? baseline;
    emitWomTelemetry(fullRanking, candidates, chosen, "regression-override");
    return chosen;
  }

  const sameTierCandidates = candidates.filter(
    (m, idx) => idx === 0 || !isExpensiveFlagshipCandidate(m, prov, flagshipModel)
  );
  if (sameTierCandidates.length <= 1) {
    return baseline;
  }

  const sameTierRanking = rankCandidatesWithWordOfModel({
    candidates: sameTierCandidates,
    provider: prov,
    taskType,
    harness,
    snapshot
  });
  const chosen = sameTierRanking.best ?? baseline;
  emitWomTelemetry(sameTierRanking, sameTierCandidates, chosen, "routine");
  return chosen;
}

const NEGATED_RULE_CLAUSE_RE = /\b(?:never|don['’]?t|do\s+not|not|no|avoid|stop|forbid|prohibit|disable|ban|without|instead\s+of|rather\s+than)\b/i;

function extractOwnerRuleEffort(ownerRules = []) {
  for (const rule of Array.isArray(ownerRules) ? ownerRules : []) {
    const text = String(typeof rule === "string" ? rule : (rule?.content ?? "")).trim();
    if (!text) continue;
    const clauses = text.split(/[.!?;\n,]+/).map((c) => c.trim()).filter(Boolean);
    for (const clause of clauses) {
      if (NEGATED_RULE_CLAUSE_RE.test(clause)) continue;
      if (/\b(?:extra[- ]?high|xhigh)\b[^.!?\n]{0,40}\b(?:effort|thinking|reasoning|default)\b|\b(?:effort|thinking|reasoning)\b[^.!?\n]{0,40}\b(?:extra[- ]?high|xhigh)\b/i.test(clause)) {
        return "xhigh";
      }
      if (/\b(?:max(?:imum)?)\b[^.!?\n]{0,40}\b(?:effort|thinking|reasoning)\b|\b(?:effort|thinking|reasoning)\b[^.!?\n]{0,40}\b(?:max(?:imum)?)\b/i.test(clause)) {
        return "max";
      }
      if (/\b(?:high)\b[^.!?\n]{0,40}\b(?:effort|thinking|reasoning|default)\b|\b(?:effort|thinking|reasoning)\b[^.!?\n]{0,40}\b(?:high)\b/i.test(clause)) {
        return "high";
      }
    }
  }
  return null;
}

export function resolveEffectiveSessionEffort({
  effort = null,
  prompt = "",
  title = "",
  preferences = null,
  ownerRules = []
} = {}) {
  const explicit = normalizeEffortId(effort);
  if (explicit) return explicit;
  const fromRule = extractOwnerRuleEffort(ownerRules);
  if (fromRule) return fromRule;
  const complex = isComplexTaskPrompt(prompt, title);
  const prefEffort = normalizeEffortId(preferences?.defaultEffort) ?? "high";
  if (preferences?.smartModelRouting === true && !complex) {
    return prefEffort === "low" ? "low" : "medium";
  }
  if (prefEffort === "high" && complex) {
    return "xhigh";
  }
  return prefEffort;
}

function normalizeEffortId(raw) {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (!clean) return null;
  if (clean === "med") return "medium";
  if (clean === "extra high" || clean === "extra-high") return "xhigh";
  if (clean === "maximum") return "max";
  return clean;
}

function matchThinkingOptionId(modelObj, effort) {
  const norm = normalizeEffortId(effort);
  if (!norm) return null;
  const opts = Array.isArray(modelObj?.thinkingOptions) ? modelObj.thinkingOptions : [];
  if (opts.length === 0) return norm;
  const aliases = norm === "max" ? ["max", "xhigh", "high"]
    : norm === "xhigh" ? ["xhigh", "max", "high"]
      : norm === "high" ? ["high", "xhigh", "max"]
        : [norm];
  for (const candidate of aliases) {
    const exact = opts.find((o) => String(o?.id ?? "").toLowerCase() === candidate
      || String(o?.label ?? "").toLowerCase() === candidate);
    if (exact?.id) return exact.id;
  }
  const fuzzy = opts.find((o) => {
    const hay = `${o?.id ?? ""} ${o?.label ?? ""}`.toLowerCase();
    return aliases.some((a) => hay.includes(a));
  });
  return fuzzy?.id ?? norm;
}

// Providers whose quota is exhausted right now (lb-status), so a new chat starts
// on the first provider in `providerPriority` that still has capacity. Fails open.
async function readUnavailableProviders(supervisor) {
  const read = supervisor?.deps?.readExhaustedProviders
    ?? (process.env.NODE_TEST_CONTEXT ? null : () => readExhaustedLoadBalancerProviders());
  if (typeof read !== "function") return [];
  try {
    const list = await read();
    return Array.isArray(list) ? list : (list instanceof Set ? [...list] : []);
  } catch {
    return [];
  }
}

export async function resolvePaseoAgentConfig(api, cwd, {
  provider = null,
  model = null,
  effort = null,
  prompt = "",
  title = "",
  modeId = null,
  preferences = null,
  ownerRules = [],
  dataDir = null,
  wordOfModelSnapshot = null,
  store = null,
  exhaustedProviders = [],
  liveCatalogModels = null
} = {}) {
  const effectiveEffort = resolveEffectiveSessionEffort({ effort, prompt, title, preferences, ownerRules });
  const rawProv = typeof provider === "string" && provider.trim().toLowerCase() !== "auto" ? provider.trim() : "";
  const rawModel = typeof model === "string" ? model.trim() : "";
  const KNOWN_PROVIDERS = new Set(["codex", "claude", "antigravity", "opencode", "gemini", "cursor"]);
  // New chats start on the first provider in `providerPriority` that is not out of quota.
  const prefDefaultProvider = pickPriorityEntry(preferences, { unavailable: exhaustedProviders })?.provider ?? "claude";
  const prefPermissionMode = String(preferences?.defaultPermissionMode ?? "bypass").toLowerCase();
  const prefDefaultModels = { ...priorityModelMap(preferences) };
  if (liveCatalogModels && typeof liveCatalogModels === "object") {
    for (const [prov, liveId] of Object.entries(liveCatalogModels)) {
      if (typeof liveId === "string" && liveId.trim()) {
        const cur = prefDefaultModels[prov];
        if (!cur || parseModelVersionScore(liveId, prov) > parseModelVersionScore(cur, prov)) {
          prefDefaultModels[prov] = liveId.trim();
        }
      }
    }
  }

  let explicitFamily = null;
  let modelQuery = rawModel || null;
  if (rawProv.includes("/")) {
    const slashIdx = rawProv.indexOf("/");
    explicitFamily = rawProv.slice(0, slashIdx).trim().toLowerCase() || null;
    modelQuery = modelQuery ?? (rawProv.slice(slashIdx + 1).trim() || null);
  } else if (rawProv) {
    const lowerProv = rawProv.toLowerCase();
    if (KNOWN_PROVIDERS.has(lowerProv)) {
      explicitFamily = lowerProv;
    } else if (!modelQuery) {
      modelQuery = rawProv;
    }
  }

  // A requested model also names its provider family. Keep that family first
  // while resolving against the live catalog, so an unavailable Claude alias
  // cannot silently fall through to the preferred Codex entry.
  const modelFamily = modelQuery && /claude|opus|sonnet|haiku/i.test(modelQuery) ? "claude"
    : modelQuery && /gpt|sol|astra|codex/i.test(modelQuery) ? "codex"
      : modelQuery && /gemini/i.test(modelQuery) ? "antigravity" : null;
  const taskFamily = !modelQuery ? taskProvider(prompt, title) : null;
  const selectionFamily = explicitFamily ?? modelFamily
    ?? (taskFamily && !exhaustedProviders.includes(taskFamily) ? taskFamily : null);

  let snap = null;
  if (typeof api?.providers?.waitForReady === "function") {
    try { snap = await api.providers.waitForReady({ cwd, timeoutMs: 8000 }); } catch { snap = null; }
  }
  if (!snap && typeof api?.providers?.snapshot === "function") {
    try { snap = await api.providers.snapshot({ cwd }); } catch { snap = null; }
  }

  const entries = Array.isArray(snap?.entries) ? snap.entries.filter((e) => e?.status === "ready") : [];
  if (entries.length > 0) {
    const providerRank = rankProvidersForSelection(preferences, { unavailable: exhaustedProviders });
    const primaryDefault = providerRank[0] ?? "claude";
    const secondaryDefault = providerRank[1] ?? (primaryDefault === "claude" ? "codex" : "claude");
    const orderedEntries = selectionFamily
      ? [
          ...entries.filter((e) => String(e.provider ?? "").toLowerCase() === selectionFamily),
          ...entries.filter((e) => String(e.provider ?? "").toLowerCase() !== selectionFamily)
        ]
      : [
          ...entries.filter((e) => String(e.provider ?? "").toLowerCase() === primaryDefault),
          ...entries.filter((e) => String(e.provider ?? "").toLowerCase() === secondaryDefault),
          ...entries.filter((e) => ![primaryDefault, secondaryDefault].includes(String(e.provider ?? "").toLowerCase()))
        ];

    if (selectionFamily === "claude" && RETIRED_OPUS_5.test(modelQuery)) {
      const claude = entries.find((e) => e.provider === "claude");
      if (!claude) throw new Error("Requested provider claude is unavailable on this host.");
      modelQuery = availableOpus5(claude.models);
    }
    // Versioned Opus requests must not fuzzy-match a different release.
    const pinnedOpus = modelQuery?.match(/^(?:claude[- ]?)?opus[- ]?(\d+)[.-](\d+)$/i);
    if (pinnedOpus) {
      const exact = `claude-opus-${pinnedOpus[1]}-${pinnedOpus[2]}`;
      const family = entries.find((e) => e.provider === (selectionFamily ?? "claude"));
      if (!family || (family.models?.length && !family.models.some((m) => m.id === exact && m.isSelectable !== false))) {
        throw new Error('Requested model ' + exact + ' is unavailable on this host.');
      }
      modelQuery = exact;
    }
    let matchedModel = null;
    if (modelQuery) {
      const qLower = modelQuery.toLowerCase();
      const qTokens = tokenizeMatchQuery(modelQuery);
      let bestMatch = null;
      let bestScore = 0;

      for (const entry of orderedEntries) {
        if (pinnedOpus && entry.provider !== selectionFamily) continue;
        const famMatchBonus = explicitFamily && String(entry.provider ?? "").toLowerCase() === explicitFamily ? 2 : 0;
        for (const m of entry.models ?? []) {
          const mid = String(m?.id ?? "").trim();
          const mlabel = String(m?.label ?? "").trim();
          if (!mid || m.isSelectable === false || (pinnedOpus && mid !== modelQuery)) continue;
          if (entry.provider === "claude" && RETIRED_OPUS_5.test(mid)) continue;
          const midLower = mid.toLowerCase();
          const labelLower = mlabel.toLowerCase();
          if (midLower === qLower || labelLower === qLower) {
            bestMatch = { entry, model: m };
            bestScore = 100 + famMatchBonus;
            break;
          }
          const hayTokens = tokenizeMatchQuery(`${mid} ${mlabel} ${entry.provider ?? ""}`);
          if (qTokens.length > 0 && qTokens.every((t) => hayTokens.includes(t) || midLower.includes(t) || labelLower.includes(t))) {
            // An unversioned query prefers the newest flagship release dynamically.
            const verScore = parseModelVersionScore(mid, entry.provider);
            const score = verScore + qTokens.length + famMatchBonus;
            if (score > bestScore) {
              bestScore = score;
              bestMatch = { entry, model: m };
            }
          }
        }
        if (bestScore >= 100 && bestScore < 1000) break;
      }

      matchedModel = bestMatch;
      if (bestMatch) {
        const thinkingOptionId = matchThinkingOptionId(bestMatch.model, effectiveEffort);
        const resolvedModeId = resolveDefaultPaseoModeId(bestMatch.entry, {
          permissionMode: prefPermissionMode,
          explicitModeId: modeId
        });
        return {
          provider: `${bestMatch.entry.provider}/${bestMatch.model.id}`,
          model: bestMatch.model.id,
          ...(thinkingOptionId ? { thinkingOptionId } : {}),
          ...(resolvedModeId ? { modeId: resolvedModeId } : {})
        };
      }
    }

    const picked = (selectionFamily
      ? entries.find((e) => String(e.provider ?? "").toLowerCase() === selectionFamily)
      : null)
      ?? orderedEntries[0];
    const pickedProviderLower = String(picked?.provider ?? "").toLowerCase();
    const usageCounts = await readHostModelUsageCounts(api);
    const availableModelIds = (picked?.models ?? [])
      .map((m) => String(m?.id ?? "").trim())
      .filter(Boolean);
    const paseoRoutingPrefs = {
      ...(preferences ?? {}),
      defaultModels: prefDefaultModels,
      smartModelRouting: preferences?.smartModelRouting === true
    };
    const smartPreferred = !modelQuery
      ? resolveSmartModelForTask({
          provider: pickedProviderLower,
          explicitModel: null,
          prompt,
          title,
          effort,
          preferences: paseoRoutingPrefs,
          availableModels: availableModelIds,
          wordOfModelSnapshot,
          dataDir,
          store
        })
      : null;
    const pickedModel = selectBestPaseoModel(picked, {
      usageCounts,
      preferredModelId: smartPreferred ?? prefDefaultModels?.[pickedProviderLower] ?? null,
      allowOlderPreferred: Boolean(smartPreferred)
    });
    const catalogHasModels = entries.some((entry) => Array.isArray(entry?.models) && entry.models.length > 0);
    if (picked?.provider && (pickedModel?.id || (modelQuery && !catalogHasModels))) {
      // If the live provider catalog answered, an explicit but unsupported
      // alias is replaced by the best supported model on that provider.
      const chosenModelId = matchedModel?.entry === picked && modelQuery
        ? modelQuery
        : (pickedModel?.id ?? modelQuery);
      const thinkingOptionId = matchThinkingOptionId(pickedModel, effectiveEffort);
      const resolvedModeId = resolveDefaultPaseoModeId(picked, {
        permissionMode: prefPermissionMode,
        explicitModeId: modeId
      });
      return {
        provider: `${picked.provider}/${chosenModelId}`,
        model: chosenModelId,
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(resolvedModeId ? { modeId: resolvedModeId } : {})
      };
    }
  }

  // Discovery failed: an explicit provider wins, then the family the
  // requested model names, then the configured default provider, so a
  // Claude model is never paired with Codex (or an Antigravity default lost).
  const BUILTIN_DEFAULT_MODELS = priorityModelMap(null);
  const fallbackModelFamily = !modelQuery ? null
    : /claude|opus|sonnet|haiku/i.test(modelQuery) ? "claude"
      : /gpt|sol|astra|codex/i.test(modelQuery) ? "codex"
        : /gemini/i.test(modelQuery) ? (["gemini", "antigravity"].includes(prefDefaultProvider) ? prefDefaultProvider : "antigravity")
          : null;
  const fallbackFamily = selectionFamily
    || fallbackModelFamily
    || (KNOWN_PROVIDERS.has(prefDefaultProvider) ? prefDefaultProvider : "claude");
  const defaultFallbackModel = resolveSmartModelForTask({
    provider: fallbackFamily, explicitModel: modelQuery, prompt, title, effort,
    preferences: { ...preferences, defaultModels: prefDefaultModels, smartModelRouting: preferences?.smartModelRouting === true }
  }) ?? BUILTIN_DEFAULT_MODELS[fallbackFamily];
  const fallbackSpec = defaultFallbackModel ? `${fallbackFamily}/${defaultFallbackModel}` : (rawProv || fallbackFamily);
  const thinkingOptionId = normalizeEffortId(effectiveEffort);
  const resolvedModeId = resolveDefaultPaseoModeId(
    { provider: fallbackFamily },
    { permissionMode: prefPermissionMode, explicitModeId: modeId }
  );
  return {
    provider: fallbackSpec,
    ...(defaultFallbackModel ? { model: defaultFallbackModel } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
    ...(resolvedModeId ? { modeId: resolvedModeId } : {})
  };
}

const REUSE_STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "onto", "about",
  "your", "our", "their", "have", "has", "had", "will", "would", "could", "should",
  "please", "fix", "add", "update", "check", "make", "build", "implement", "work",
  "continue", "continuing", "resume", "resuming", "follow", "followup", "session",
  "chat", "chats", "agent", "agents", "paseo", "codex", "claude", "antigravity",
  "project", "workspace", "repo", "repository", "branch", "issue", "bug", "feature",
  "code", "task", "tasks", "help", "need", "needs", "want", "start", "new", "open",
  "run", "get", "set", "use", "can", "let", "lets", "also", "just", "now", "here",
  "there", "still", "more", "some", "all", "any", "not", "but", "are", "was", "were",
  "crash", "error", "errors", "failure", "failing", "failed", "broken", "problem",
  "debug", "investigate", "diagnose", "diagnosis", "verify", "handle", "handling"
]);

function extractPrRefs(text) {
  const raw = String(text ?? "");
  const numbers = new Set();
  const repos = new Set();
  const qualified = new Set();

  for (const m of raw.matchAll(/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/(\d{1,6})\b/gi)) {
    const repo = m[1].toLowerCase();
    const num = m[2];
    numbers.add(num);
    repos.add(repo);
    qualified.add(`${repo}#${num}`);
  }
  for (const m of raw.matchAll(/(?:^|[\s([{"'`,;])([a-z0-9_.-]+\/[a-z0-9_.-]+)#(\d{1,6})\b/gi)) {
    const repo = m[1].toLowerCase();
    const num = m[2];
    numbers.add(num);
    repos.add(repo);
    qualified.add(`${repo}#${num}`);
  }
  for (const m of raw.matchAll(/(?:^|[\s([{"'`,;/])(?:(?:pr|pull\s+request)\s*#?(\d{1,6})|#(\d{2,6}))\b/gi)) {
    const num = m[1] || m[2];
    if (num) numbers.add(num);
  }
  return { numbers, repos, qualified };
}

function extractPrNumbers(text) {
  return extractPrRefs(text).numbers;
}

function reuseDomainTokens(text, excludeWords = new Set()) {
  const out = new Set();
  for (const tok of tokenizeMatchQuery(text)) {
    if (tok.length < 3 || /^\d+$/.test(tok)) continue;
    if (REUSE_STOP_WORDS.has(tok) || excludeWords.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

function normalizeRepoSlug(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  const match = cleaned.match(/^([a-z0-9_.-]+\/[a-z0-9_.-]+)$/i);
  return match ? match[1].toLowerCase() : null;
}

function threadRepoSlug(thread) {
  const direct = normalizeRepoSlug(thread?.repo ?? thread?.meta?.repo ?? null);
  if (direct) return direct;
  const refRepos = new Set();
  for (const ref of Array.isArray(thread?.prRefs) ? thread.prRefs : []) {
    const slug = normalizeRepoSlug(String(ref ?? "").split("#")[0]);
    if (slug) refRepos.add(slug);
  }
  return refRepos.size === 1 ? [...refRepos][0] : null;
}

function sameWorkspaceOrProject(thread, {
  serverId = null,
  cwd = null,
  repo = null,
  explicitServerId = false,
  explicitCwd = false,
  localNodeId = null,
  isKnownRemoteServer = false
}) {
  const tServerId = typeof thread?.meta?.serverId === "string" && thread.meta.serverId.trim()
    ? thread.meta.serverId.trim()
    : (typeof thread?.meta?.hostNodeId === "string" && thread.meta.hostNodeId.trim()
      ? thread.meta.hostNodeId.trim()
      : null);
  const tCwd = String(thread?.meta?.paseoCwd ?? thread?.cwd ?? "").trim().replace(/\/+$/, "");
  const targetRepo = normalizeRepoSlug(repo);
  const tRepo = threadRepoSlug(thread);
  const isLocalId = (id) => Boolean(id && (id === "local" || (localNodeId && id === localNodeId)));
  const hostsEqual = (a, b) => Boolean(a && b && (a === b || (isLocalId(a) && isLocalId(b))));
  const isLocalCodingCrossRuntime = Boolean(
    thread?.kind === "coding"
    && (!tServerId || isLocalId(tServerId))
    && !isKnownRemoteServer
  );
  const isLocalPaseoCrossRuntime = Boolean(
    thread?.kind === "paseo"
    && !explicitServerId
    && thread?.meta?.isLocalHost !== false
    && (!serverId || isLocalId(serverId))
  );

  // Preserve explicit host/directory boundaries requested by the caller.
  if (explicitServerId && serverId && !hostsEqual(tServerId, serverId) && !isLocalCodingCrossRuntime) {
    return { match: false, exactCwd: false };
  }
  if (explicitCwd && cwd && tCwd !== cwd) {
    return { match: false, exactCwd: false };
  }

  // Never cross verified repository boundaries even if directory basenames collide.
  if (targetRepo && tRepo && targetRepo !== tRepo) {
    return { match: false, exactCwd: false };
  }

  const exactCwd = Boolean(
    cwd
    && tCwd === cwd
    && (
      (serverId && hostsEqual(tServerId, serverId))
      || isLocalCodingCrossRuntime
      || isLocalPaseoCrossRuntime
    )
  );
  if (exactCwd) return { match: true, exactCwd: true };

  // Cross-workspace/worktree reuse is allowed ONLY when neither explicit cwd/host
  // constraint was violated AND both sides have a verified matching owner/repo slug.
  if (!explicitCwd && targetRepo && tRepo && targetRepo === tRepo) {
    return { match: true, exactCwd: false };
  }

  return { match: false, exactCwd: false };
}

const SESSION_LAUNCH_TTL_MS = 10 * 60_000;
const AMBIGUOUS_TIMEOUT_RECONCILE_TTL_MS = 5 * 60_000;
const AMBIGUOUS_LAUNCH_ERROR_RE = /\b(?:timed?\s*out|timeout|abort(?:ed)?|econnreset|etimedout|epipe|socket|network|hang\s*up|closed|disconnected|unavailable|50[234])\b/i;

function getSessionLaunchTracking(supervisor, now = Date.now()) {
  if (!supervisor || typeof supervisor !== "object") return null;
  if (!Array.isArray(supervisor._inFlightSessionLaunches)) {
    supervisor._inFlightSessionLaunches = [];
  }
  if (!Array.isArray(supervisor._recentSessionLaunches)) {
    supervisor._recentSessionLaunches = [];
  }
  const cutoff = now - SESSION_LAUNCH_TTL_MS;
  for (let i = supervisor._inFlightSessionLaunches.length - 1; i >= 0; i -= 1) {
    if ((supervisor._inFlightSessionLaunches[i]?.at ?? 0) < cutoff) {
      supervisor._inFlightSessionLaunches.splice(i, 1);
    }
  }
  for (let i = supervisor._recentSessionLaunches.length - 1; i >= 0; i -= 1) {
    if ((supervisor._recentSessionLaunches[i]?.at ?? 0) < cutoff) {
      supervisor._recentSessionLaunches.splice(i, 1);
    }
  }
  return {
    inFlight: supervisor._inFlightSessionLaunches,
    recent: supervisor._recentSessionLaunches
  };
}

export function buildLaunchDescriptor({
  cwd = null,
  repo = null,
  projectName = null,
  workspaceLabel = null,
  title = null,
  prompt = "",
  serverId = null
} = {}) {
  const normCwd = typeof cwd === "string" && cwd.trim() ? (cwd.trim().replace(/\/+$/, "") || "/") : null;
  const normRepo = normalizeRepoSlug(repo);
  const derivedName = normCwd ? deriveProjectInfo({ cwd: normCwd }).name : null;
  const normProject = (typeof projectName === "string" && projectName.trim() ? projectName.trim() : null)
    ?? (typeof workspaceLabel === "string" && workspaceLabel.trim() ? workspaceLabel.trim() : null)
    ?? derivedName
    ?? null;
  const cleanTitle = typeof title === "string" && title.trim() ? title.trim() : null;
  const cleanPrompt = typeof prompt === "string" ? prompt.trim() : "";
  const excludeWords = new Set([
    ...tokenizeMatchQuery(workspaceLabel || ""),
    ...tokenizeMatchQuery(normProject || ""),
    ...tokenizeMatchQuery(derivedName || "")
  ]);
  const combined = `${cleanTitle ?? ""} ${cleanPrompt}`;
  return {
    cwd: normCwd,
    repo: normRepo,
    projectName: normProject,
    title: cleanTitle,
    prompt: cleanPrompt,
    topicTokens: reuseDomainTokens(combined, excludeWords),
    prNums: extractPrNumbers(combined),
    serverId: typeof serverId === "string" && serverId.trim() ? serverId.trim() : null
  };
}

export function launchMatchesRequest(entry, req) {
  if (!entry || !req) return false;
  if (entry.repo && req.repo && entry.repo !== req.repo) return false;
  const sameCwd = Boolean(entry.cwd && req.cwd && entry.cwd === req.cwd);
  const sameRepo = Boolean(entry.repo && req.repo && entry.repo === req.repo);
  if (!sameCwd && !sameRepo) return false;

  const entryPrs = entry.prNums instanceof Set ? entry.prNums : new Set();
  const reqPrs = req.prNums instanceof Set ? req.prNums : new Set();
  const sharedPr = [...reqPrs].some((num) => entryPrs.has(num));
  if (entryPrs.size > 0 && reqPrs.size > 0 && !sharedPr) return false;
  if (sharedPr) return true;

  const normTitle = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const entryNormTitle = normTitle(entry.title);
  const reqNormTitle = normTitle(req.title);
  if (entryNormTitle && reqNormTitle && entryNormTitle === reqNormTitle) return true;

  const entryTokens = entry.topicTokens instanceof Set ? entry.topicTokens : new Set();
  const reqTokens = req.topicTokens instanceof Set ? req.topicTokens : new Set();
  const sharedCount = [...reqTokens].filter((tok) => entryTokens.has(tok)).length;
  const minSize = Math.min(entryTokens.size, reqTokens.size);
  const containment = minSize > 0 ? sharedCount / minSize : 0;
  return sharedCount >= 2 && containment >= 0.5;
}

function recordRecentSessionLaunch(supervisor, entry) {
  const tracking = getSessionLaunchTracking(supervisor);
  if (!tracking || !entry) return;
  tracking.recent.push({
    ...entry,
    at: Number.isFinite(entry.at) ? entry.at : Date.now()
  });
}

function findMatchingInFlightLaunch(supervisor, launchDesc) {
  const tracking = getSessionLaunchTracking(supervisor);
  if (!tracking) return null;
  return tracking.inFlight.find((entry) => launchMatchesRequest(entry, launchDesc)) ?? null;
}

function findMatchingAmbiguousLaunch(supervisor, launchDesc, now = Date.now()) {
  const tracking = getSessionLaunchTracking(supervisor, now);
  if (!tracking) return null;
  for (let i = tracking.recent.length - 1; i >= 0; i -= 1) {
    const entry = tracking.recent[i];
    if (entry?.status !== "ambiguous_timeout") continue;
    if ((now - (entry.at ?? 0)) > AMBIGUOUS_TIMEOUT_RECONCILE_TTL_MS) continue;
    if (launchMatchesRequest(entry, launchDesc)) return entry;
  }
  return null;
}

function scoreReconcileCandidate(candThread, rawAgent, launchDesc, ambiguousEntry) {
  const excludeWords = new Set([
    ...tokenizeMatchQuery(launchDesc.projectName || ""),
    ...tokenizeMatchQuery(ambiguousEntry.projectName || ""),
    ...(launchDesc.cwd ? tokenizeMatchQuery(deriveProjectInfo({ cwd: launchDesc.cwd }).name || "") : [])
  ]);
  const candText = [
    rawAgent?.title,
    rawAgent?.prompt,
    rawAgent?.lastUserText,
    candThread?.title,
    candThread?.lastUserText,
    candThread?.branch
  ].filter(Boolean).join(" ");
  const candPrs = extractPrNumbers(candText);
  const targetPrs = new Set([...(launchDesc.prNums ?? []), ...(ambiguousEntry.prNums ?? [])]);
  const sharedPr = [...targetPrs].some((num) => candPrs.has(num));
  if (targetPrs.size > 0 && candPrs.size > 0 && !sharedPr) return -1;
  if (sharedPr) return 100;

  const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const candNormTitle = norm(candThread?.title ?? rawAgent?.title ?? "");
  if (candNormTitle && (candNormTitle === norm(launchDesc.title) || candNormTitle === norm(ambiguousEntry.title))) {
    return 95;
  }

  const candTokens = reuseDomainTokens(candText, excludeWords);
  const reqShared = [...(launchDesc.topicTokens ?? [])].filter((tok) => candTokens.has(tok)).length;
  const ambShared = [...(ambiguousEntry.topicTokens ?? [])].filter((tok) => candTokens.has(tok)).length;
  const bestShared = Math.max(reqShared, ambShared);
  if (bestShared >= 2) return 50 + bestShared;

  const createdBySup = rawAgent?.labels?.["openagi.created_by"] === "supervisor"
    || candThread?.meta?.createdBySupervisor === true
    || candThread?.meta?.agentLabels?.["openagi.created_by"] === "supervisor";
  if (createdBySup && bestShared >= 1) return 35 + bestShared;
  if (createdBySup && candTokens.size === 0) return 20;
  return -1;
}

export async function reconcileRecentAmbiguousLaunch(supervisor, launchDesc, {
  codingStore = null,
  factory = null
} = {}) {
  const ambiguousEntry = findMatchingAmbiguousLaunch(supervisor, launchDesc);
  if (!ambiguousEntry) return null;
  const cutoffMs = (ambiguousEntry.startedAt ?? ambiguousEntry.at) - 15_000;

  // 1. Check codingStore first for a newly created native coding:* chat matching this request.
  if (codingStore) {
    try {
      const codingThreads = listCodingFleetThreads(codingStore, { includeArchived: false });
      let bestCoding = null;
      let bestScore = -1;
      for (const ct of codingThreads) {
        if (!ct?.key) continue;
        const ctCwd = typeof ct.cwd === "string" ? ct.cwd.trim().replace(/\/+$/, "") : "";
        const ctRepo = threadRepoSlug(ct);
        const sameCwd = Boolean(launchDesc.cwd && ctCwd && ctCwd === launchDesc.cwd);
        const sameRepo = Boolean(launchDesc.repo && ctRepo && ctRepo === launchDesc.repo);
        if (!sameCwd && !sameRepo) continue;
        const ts = Date.parse(ct.lastActivityAt ?? ct.lastUserAt ?? "") || 0;
        if (ts > 0 && ts < cutoffMs) continue;
        const score = scoreReconcileCandidate(ct, null, launchDesc, ambiguousEntry);
        if (score > bestScore) {
          bestScore = score;
          bestCoding = ct;
        }
      }
      if (bestCoding && bestScore > 0) {
        mergeDiscoveredIntoKnown(supervisor, bestCoding);
        ambiguousEntry.status = "reconciled";
        ambiguousEntry.reconciledKey = bestCoding.key;
        return bestCoding;
      }
    } catch { /* best-effort codingStore reconciliation */ }
  }

  // 2. Probe the timed-out Paseo host for any agent created during the timed-out RPC window.
  if (supervisor?.config?.paseo?.enabled) {
    const effectiveFactory = factory ?? supervisor?.deps?.paseoFactory;
    const probeServerId = ambiguousEntry.serverId ?? launchDesc.serverId ?? null;
    const probeCfg = {
      ...supervisor.config,
      paseo: { ...supervisor.config.paseo, timeoutMs: Math.min(supervisor.config.paseo.timeoutMs ?? 8_000, 8_000) }
    };
    try {
      const foundThread = await raceTimeout(
        withPaseo(probeCfg, async (client, signal) => {
          const directory = await client.hosts.list();
          const targetServerId = probeServerId ?? directory?.self?.serverId ?? "local";
          const api = await hostApi(client, targetServerId, directory);
          signal.throwIfAborted();
          const res = await api.agents.list({
            filter: { includeArchived: false, includeBackground: true },
            sort: [{ key: "updated_at", direction: "desc" }],
            page: { limit: 25 }
          });
          const entries = Array.isArray(res?.entries) ? res.entries : [];
          let bestThread = null;
          let bestScore = -1;
          for (const item of entries) {
            const agent = item?.agent ?? item;
            if (!agent?.id || agent.archivedAt) continue;
            const agentCwd = typeof agent.cwd === "string" ? agent.cwd.trim().replace(/\/+$/, "") : "";
            if (launchDesc.cwd && agentCwd !== launchDesc.cwd) continue;
            const ts = Date.parse(agent.createdAt ?? agent.updatedAt ?? "") || 0;
            if (ts > 0 && ts < cutoffMs) continue;
            const candThread = paseoThread(agent, targetServerId, [], true);
            const score = scoreReconcileCandidate(candThread, agent, launchDesc, ambiguousEntry);
            if (score > bestScore) {
              bestScore = score;
              bestThread = candThread;
            }
          }
          return bestScore > 0 ? bestThread : null;
        }, effectiveFactory),
        8_000
      );
      if (foundThread) {
        mergeDiscoveredIntoKnown(supervisor, foundThread);
        ambiguousEntry.status = "reconciled";
        ambiguousEntry.reconciledKey = foundThread.key;
        return foundThread;
      }
    } catch { /* best-effort live reconciliation */ }
  }

  return null;
}

async function runTrackedSessionLaunch(supervisor, launchDesc, skipReuse, fn) {
  const tracking = !skipReuse ? getSessionLaunchTracking(supervisor) : null;
  if (!tracking) return fn();
  const launchPromise = Promise.resolve().then(fn);
  launchPromise.catch(() => {});
  const inFlightEntry = {
    ...launchDesc,
    at: Date.now(),
    promise: launchPromise
  };
  tracking.inFlight.push(inFlightEntry);
  try {
    return await launchPromise;
  } finally {
    const idx = tracking.inFlight.indexOf(inFlightEntry);
    if (idx >= 0) tracking.inFlight.splice(idx, 1);
  }
}

function buildReconciledSessionResult(foundThread, {
  workspaceLabel = null,
  resolvedCwd = null,
  resolvedServerId = null,
  inferredWorkspace = false
} = {}) {
  const foundRuntime = foundThread.kind === "coding" ? "openagi" : "paseo";
  return {
    ok: true,
    created: false,
    sent: true,
    runtime: foundRuntime,
    location: foundRuntime,
    status: "reused_existing",
    reused: true,
    reconciled: true,
    reusedReason: "reconciled session created during prior timed-out launch",
    key: foundThread.key,
    threadKey: foundThread.key,
    ...(foundThread.kind === "coding"
      ? { chatId: foundThread.id }
      : { agentId: foundThread.id ?? parsePaseoThreadKey(foundThread.key)?.agentId ?? null }),
    hostNodeId: foundThread.meta?.hostNodeId ?? foundThread.meta?.serverId ?? resolvedServerId,
    serverId: foundThread.meta?.serverId ?? foundThread.meta?.hostNodeId ?? resolvedServerId,
    title: foundThread.title,
    workspace: workspaceLabel ?? foundThread.workspace ?? (resolvedCwd ? deriveProjectInfo({ cwd: resolvedCwd }).name : null),
    inferredWorkspace,
    cwd: foundThread.meta?.paseoCwd ?? foundThread.cwd ?? resolvedCwd,
    provider: foundThread.meta?.provider ?? null,
    model: foundThread.meta?.model ?? null,
    openChat: openChatFor(foundThread)
  };
}

export function findReusableSession(
  supervisor,
  {
    serverId = null,
    cwd = null,
    workspaceLabel = null,
    repo = null,
    explicitServerId,
    explicitCwd,
    title = null,
    prompt = "",
    fromThreadKey = null,
    kinds = ["paseo"],
    codingStore = null,
    localNodeId = null
  } = {}
) {
  const allowedKinds = new Set(Array.isArray(kinds) && kinds.length > 0 ? kinds : ["paseo"]);
  const normServerId = typeof serverId === "string" && serverId.trim() ? serverId.trim() : null;
  const normCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim().replace(/\/+$/, "") : null;
  const strictServerId = explicitServerId === undefined ? Boolean(normServerId) : Boolean(explicitServerId);
  const strictCwd = explicitCwd === undefined ? Boolean(normCwd) : Boolean(explicitCwd);
  const derivedProject = normCwd ? deriveProjectInfo({ cwd: normCwd }).name : null;
  const cleanTitle = typeof title === "string" && title.trim() ? title.trim() : null;
  const cleanPrompt = typeof prompt === "string" ? prompt.trim() : "";
  const cleanFromKey = typeof fromThreadKey === "string" && fromThreadKey.trim() ? fromThreadKey.trim() : null;

  const continueLike = /^(?:continu(?:e|ing)|resum(?:e|ing)|failover|recover\s+idle)\b|\bafter\s+failover\b/i.test(cleanTitle || "")
    || /^(?:continu(?:e|ing)|resum(?:e|ing))\s+(?:the\s+|this\s+|where\s+|work\b|active\s+work\b|pr\s*#?\d+|https?:\/\/github\.com\/[^\s]+\/pull\/\d+|[a-z0-9_.-]+\/[a-z0-9_.-]+#\d+)/i.test(cleanPrompt);
  const reqPrRefs = extractPrRefs(`${cleanTitle ?? ""} ${cleanPrompt}`);
  const reqPrNums = reqPrRefs.numbers;
  const exactNorm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

  const excludeWords = new Set([
    ...tokenizeMatchQuery(workspaceLabel || ""),
    ...tokenizeMatchQuery(derivedProject || "")
  ]);
  const reqTokens = reuseDomainTokens(`${cleanTitle ?? ""} ${cleanPrompt}`, excludeWords);

  // Map Active Work goals by owning threadKey so context-rich sessions with generic
  // titles still match relevant follow-up requests.
  const awGoalsByKey = new Map();
  const awItems = Array.isArray(supervisor?.activeWork?.state?.items) ? supervisor.activeWork.state.items : [];
  for (const aw of awItems) {
    if (!aw || ["cancelled", "archived"].includes(String(aw.state ?? "").toLowerCase())) continue;
    const key = aw.owner?.threadKey ?? aw.threadKey ?? null;
    if (!key) continue;
    const text = [aw.goal, aw.theme, aw.prRef].filter(Boolean).join(" ");
    awGoalsByKey.set(key, `${awGoalsByKey.get(key) ?? ""} ${text}`.trim());
  }

  const knownPool = new Map();
  const snapThreads = supervisor?.store?.snapshot?.threads ?? supervisor?.getState?.()?.snapshot?.threads ?? [];
  for (const row of Array.isArray(snapThreads) ? snapThreads : []) {
    if (row?.key) knownPool.set(row.key, row);
  }
  for (const [k, v] of supervisor?.knownThreads ?? []) if (k && v) knownPool.set(k, v);
  for (const [k, v] of supervisor?.lastThreads ?? []) if (k && v) knownPool.set(k, v);
  if (allowedKinds.has("coding") && codingStore) {
    try {
      for (const ct of listCodingFleetThreads(codingStore, { includeArchived: false })) {
        if (ct?.key) knownPool.set(ct.key, ct);
      }
    } catch { /* best-effort coding thread scan */ }
  }
  const launchTracking = getSessionLaunchTracking(supervisor);
  for (const recent of launchTracking?.recent ?? []) {
    if (recent?.status === "created" && recent?.thread?.key && !knownPool.has(recent.thread.key)) {
      knownPool.set(recent.thread.key, recent.thread);
    }
  }

  const isKnownRemoteServer = Boolean(
    normServerId
    && [...knownPool.values()].some((row) => row?.kind === "paseo" && row?.meta?.serverId === normServerId && row?.meta?.isLocalHost === false)
  );

  // Resolve verified canonical owner/repo when available (never guessed by directory basename).
  let targetRepo = normalizeRepoSlug(repo) ?? normalizeRepoSlug(workspaceLabel);
  if (!targetRepo && normServerId && normCwd) {
    const exactRepos = new Set();
    for (const row of knownPool.values()) {
      const rServer = typeof row?.meta?.serverId === "string"
        ? row.meta.serverId.trim()
        : (typeof row?.meta?.hostNodeId === "string" ? row.meta.hostNodeId.trim() : null);
      const rCwd = String(row?.meta?.paseoCwd ?? row?.cwd ?? "").trim().replace(/\/+$/, "");
      if (rServer === normServerId && rCwd === normCwd) {
        const slug = threadRepoSlug(row);
        if (slug) exactRepos.add(slug);
      }
    }
    if (exactRepos.size === 1) targetRepo = [...exactRepos][0];
  }

  const scored = [];
  for (const t of knownPool.values()) {
    if (!t?.key || !allowedKinds.has(t.kind)) continue;
    const routability = evaluateSessionRoutability(t, supervisor);
    if (routability.archived || !routability.wakeable) continue;
    if (routability.state === "error") continue;

    const scope = sameWorkspaceOrProject(t, {
      serverId: normServerId,
      cwd: normCwd,
      repo: targetRepo,
      explicitServerId: strictServerId,
      explicitCwd: strictCwd,
      localNodeId,
      isKnownRemoteServer
    });
    if (!scope.match) continue;

    const tPrExtracted = extractPrRefs([t.title, t.branch, ...(t.prRefs ?? [])].filter(Boolean).join(" "));
    const tPrNums = tPrExtracted.numbers;
    const tCanonicalRepo = threadRepoSlug(t);
    // Never reuse a session whose verified repo conflicts with an explicit repo-qualified PR in the prompt.
    if (reqPrRefs.repos.size > 0 && tCanonicalRepo && !reqPrRefs.repos.has(tCanonicalRepo)) continue;
    const sharedPrs = [...reqPrNums].filter((num) => tPrNums.has(num));
    // Never reuse a chat pinned to a different PR when the request explicitly names another PR.
    if (reqPrNums.size > 0 && tPrNums.size > 0 && sharedPrs.length === 0) continue;

    const exactTitleMatch = Boolean(cleanTitle && t.title && exactNorm(cleanTitle) === exactNorm(t.title));
    const fuzzyTitleMatch = Boolean(continueLike && cleanTitle && t.title && titlesMatchForFailover(cleanTitle, t.title));
    const promptTitleMatch = Boolean(continueLike && t.title && titlesMatchForFailover(cleanTitle || cleanPrompt.slice(0, 90), t.title));
    const sameSourceLive = Boolean(continueLike && cleanFromKey && t.key === cleanFromKey);

    let matchScore = 0;
    let matchReason = null;

    if (sharedPrs.length > 0 && (reqPrNums.size === 1 || sharedPrs.length === reqPrNums.size || continueLike) && (scope.exactCwd || scope.match)) {
      matchScore = 0.95;
      matchReason = `matched PR #${sharedPrs[0]}`;
    } else if (exactTitleMatch && scope.exactCwd) {
      matchScore = 0.92;
      matchReason = "matched session title";
    } else if (scope.exactCwd && (fuzzyTitleMatch || promptTitleMatch || sameSourceLive)) {
      matchScore = 0.85;
      matchReason = "matched continuation target";
    } else if (!routability.blockedOnPermission && routability.state !== "waiting" && reqTokens.size >= 2 && !(cleanFromKey && !continueLike && t.key === cleanFromKey)) {
      // Contextual reuse: match sessions in the same workspace/project whose title,
      // branch, Active Work goal, or recent conversation clearly covers this topic,
      // while keeping distinct leaf features (e.g. "Android production checkout" vs
      // "Android production login") in separate chats.
      const candTitleTokens = reuseDomainTokens([t.title, t.branch].filter(Boolean).join(" "), excludeWords);
      const reqTitleTokens = reuseDomainTokens(cleanTitle || "", excludeWords);
      const reqTitleShared = [...reqTitleTokens].filter((tok) => candTitleTokens.has(tok)).length;
      const titleShared = [...reqTokens].filter((tok) => candTitleTokens.has(tok)).length;
      const titleMin = Math.min(reqTokens.size, candTitleTokens.size);
      const titleUnion = new Set([...reqTokens, ...candTitleTokens]).size;
      const titleContainment = titleMin > 0 ? titleShared / titleMin : 0;
      const titleJaccard = titleUnion > 0 ? titleShared / titleUnion : 0;

      const titleTopicMatch = candTitleTokens.size >= 2 && titleShared >= 2 && (
        (titleContainment >= 0.75 && (titleJaccard >= 0.45 || titleShared >= 3 || (candTitleTokens.size === 2 && reqTitleShared >= 2)))
        || (titleShared >= 3 && (titleContainment >= 0.5 || titleJaccard >= 0.35))
      );

      if (titleTopicMatch) {
        matchScore = Math.min(0.84, 0.55 + titleContainment * 0.2 + titleJaccard * 0.15);
        matchReason = `matched existing session topic (${titleShared} shared terms)`;
      } else {
        const recentConvText = Array.isArray(t.meta?.conversation)
          ? t.meta.conversation.slice(-6).map((m) => m?.text ?? "").join(" ")
          : "";
        const candFullTokens = reuseDomainTokens([
          t.title,
          t.branch,
          t.lastUserText,
          t.lastAgentText,
          recentConvText,
          awGoalsByKey.get(t.key)
        ].filter(Boolean).join(" "), excludeWords);
        const fullShared = [...reqTokens].filter((tok) => candFullTokens.has(tok)).length;
        const fullMin = Math.min(reqTokens.size, candFullTokens.size);
        const fullContainment = fullMin > 0 ? fullShared / fullMin : 0;
        if (fullShared >= 3 && fullContainment >= 0.55 && (scope.exactCwd || fullShared >= 4)) {
          matchScore = Math.min(0.8, 0.5 + fullContainment * 0.25);
          matchReason = `matched existing session context (${fullShared} shared terms)`;
        }
      }
    }

    if (matchScore <= 0) continue;
    // Wait-blocked sessions only qualify for explicit PR / exact title / continuation matches.
    if ((routability.blockedOnPermission || routability.state === "waiting") && matchScore < 0.85) continue;

    const stateRank = routability.state === "running" ? 0
      : routability.state === "idle" ? 1
      : routability.state === "sleeping" ? 2
      : 3;
    scored.push({
      thread: t,
      score: matchScore + (scope.exactCwd ? 0.05 : 0),
      stateRank,
      reason: matchReason
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score
      || a.stateRank - b.stateRank
      || String(b.thread.lastActivityAt ?? "").localeCompare(String(a.thread.lastActivityAt ?? ""))
  );
  return scored[0] ?? null;
}

export function findReusablePaseoSession(supervisor, options = {}) {
  return findReusableSession(supervisor, { ...options, kinds: ["paseo"] });
}

const NATIVE_PROVIDERS = new Set(["claude", "codex", "antigravity"]);

export function resolveCodingDeps(supervisor, { create = false } = {}) {
  const deps = supervisor?.deps ?? {};
  const rt = supervisor?.runtime ?? {};
  const codingStore = deps.codingStore
    ?? supervisor?.codingStore
    ?? rt.codingStore
    ?? (typeof deps.getCodingStore === "function" ? deps.getCodingStore({ create }) : null)
    ?? (typeof rt.getCodingStore === "function" ? rt.getCodingStore({ create }) : null)
    ?? null;
  const codingDirectRunner = deps.codingDirectRunner
    ?? supervisor?.codingDirectRunner
    ?? rt.codingDirectRunner
    ?? (typeof deps.getCodingDirectRunner === "function" ? deps.getCodingDirectRunner({ create }) : null)
    ?? (typeof rt.getCodingDirectRunner === "function" ? rt.getCodingDirectRunner({ create }) : null)
    ?? null;
  const codingWriteRouter = deps.codingWriteRouter
    ?? supervisor?.codingWriteRouter
    ?? rt.codingWriteRouter
    ?? (typeof deps.getCodingWriteRouter === "function" ? deps.getCodingWriteRouter({ create }) : null)
    ?? (typeof rt.getCodingWriteRouter === "function" ? rt.getCodingWriteRouter({ create }) : null)
    ?? null;
  const codingChatQueue = deps.codingChatQueue
    ?? supervisor?.codingChatQueue
    ?? rt.codingChatQueue
    ?? (typeof deps.getCodingChatQueue === "function" ? deps.getCodingChatQueue({ create }) : null)
    ?? (typeof rt.getCodingChatQueue === "function" ? rt.getCodingChatQueue({ create }) : null)
    ?? null;
  const localNodeId = (typeof deps.getLocalNodeId === "function" ? deps.getLocalNodeId() : null)
    ?? deps.localNodeId
    ?? (typeof rt.getLocalNodeId === "function" ? rt.getLocalNodeId() : null)
    ?? rt.localNodeId
    ?? "local";
  return { codingStore, codingDirectRunner, codingWriteRouter, codingChatQueue, localNodeId };
}

export function canSpawnNativeCodingSession(supervisor, { probeCreate = false } = {}) {
  const resolved = resolveCodingDeps(supervisor, { create: probeCreate });
  if (resolved.codingStore && (resolved.codingChatQueue || resolved.codingWriteRouter)) {
    return true;
  }
  if (!probeCreate) {
    const deps = supervisor?.deps ?? {};
    const rt = supervisor?.runtime ?? {};
    const hasStore = Boolean(
      deps.codingStore || supervisor?.codingStore || rt.codingStore
      || typeof deps.getCodingStore === "function" || typeof rt.getCodingStore === "function"
    );
    const hasQueueOrRouter = Boolean(
      deps.codingChatQueue || supervisor?.codingChatQueue || rt.codingChatQueue
      || deps.codingWriteRouter || supervisor?.codingWriteRouter || rt.codingWriteRouter
      || typeof deps.getCodingChatQueue === "function" || typeof rt.getCodingChatQueue === "function"
      || typeof deps.getCodingWriteRouter === "function" || typeof rt.getCodingWriteRouter === "function"
    );
    return hasStore && hasQueueOrRouter;
  }
  return false;
}

export function normalizeRequestedAgentLocation(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new Error("location must be 'openagi', 'paseo', or 'auto'.");
  }
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  if (clean === "openagi" || clean === "paseo" || clean === "auto") return clean;
  throw new Error(`Invalid agent location "${clampText(clean, 40)}". Use 'openagi', 'paseo', or 'auto'.`);
}

export function resolveSessionSpawnLocation(supervisor, { location = null, runtime = null, probeCreate = true } = {}) {
  const requested = normalizeRequestedAgentLocation(location ?? runtime);
  if (requested === "paseo") return "paseo";
  if (requested === "openagi") return "openagi";
  const ownerPreferences = supervisor?.store?.preferences?.() ?? supervisor?.getState?.()?.preferences ?? null;
  const rawPref = typeof ownerPreferences?.defaultAgentLocation === "string"
    ? ownerPreferences.defaultAgentLocation.trim().toLowerCase()
    : "openagi";
  const prefLocation = AGENT_LOCATIONS.includes(rawPref) ? rawPref : "openagi";
  if (prefLocation === "openagi" && canSpawnNativeCodingSession(supervisor, { probeCreate })) {
    return "openagi";
  }
  return "paseo";
}

function normalizeNativeProvider(raw) {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (!clean || clean === "auto") return null;
  if (clean === "claude" || clean === "claude-code" || clean === "anthropic") return "claude";
  if (clean === "codex" || clean === "openai" || clean === "gpt") return "codex";
  if (clean === "antigravity" || clean === "agy" || clean === "gemini" || clean === "google") return "antigravity";
  return null;
}

function inferProviderFromModelName(rawModel) {
  const m = String(rawModel ?? "").trim().toLowerCase();
  if (!m) return null;
  if (/claude|opus|sonnet|haiku/.test(m)) return "claude";
  if (/gemini|carbon|argon|antigravity/.test(m)) return "antigravity";
  if (/gpt|codex|\bo[134]\b|sol/.test(m)) return "codex";
  return null;
}

export function resolveNativeAgentSettings({
  exhaustedProviders = [],
  provider = null,
  model = null,
  effort = null,
  modeId = null,
  prompt = "",
  title = "",
  preferences = null,
  ownerRules = [],
  availableModels = null,
  wordOfModelSnapshot = null,
  dataDir = null,
  store = null
} = {}) {
  const rawProvStr = typeof provider === "string" ? provider.trim() : "";
  let rawProvPart = rawProvStr;
  let inlineModel = null;
  if (rawProvStr.includes("/")) {
    const slash = rawProvStr.indexOf("/");
    rawProvPart = rawProvStr.slice(0, slash).trim();
    inlineModel = rawProvStr.slice(slash + 1).trim() || null;
  }
  const explicitModel = typeof model === "string" && model.trim() ? clampText(model.trim(), 120) : inlineModel;
  const explicitProv = normalizeNativeProvider(rawProvPart);
  if (rawProvPart && rawProvPart.toLowerCase() !== "auto" && !explicitProv) {
    throw new Error(`Unsupported OpenAGI native provider "${clampText(rawProvPart, 40)}". Use 'claude', 'codex', or 'antigravity'.`);
  }
  const prefProv = normalizeNativeProvider(pickPriorityEntry(preferences, { unavailable: exhaustedProviders })?.provider);
  const modelInferredProv = explicitModel ? inferProviderFromModelName(explicitModel) : null;
  const taskFamily = !explicitModel ? taskProvider(prompt, title) : null;
  const resolvedProvider = explicitProv
    ?? modelInferredProv
    ?? (taskFamily && !exhaustedProviders.includes(taskFamily) ? taskFamily : null)
    ?? (prefProv && NATIVE_PROVIDERS.has(prefProv) ? prefProv : "claude");

  const resolvedModel = resolveSmartModelForTask({
    provider: resolvedProvider,
    explicitModel,
    prompt,
    title,
    effort,
    preferences,
    availableModels,
    wordOfModelSnapshot,
    dataDir,
    store
  });

  const validEfforts = new Set(["minimal", ...PASEO_EFFORT_LEVELS]);
  const computedEffort = resolveEffectiveSessionEffort({
    effort,
    prompt,
    title,
    preferences,
    ownerRules
  });
  const resolvedEffort = (computedEffort && validEfforts.has(computedEffort))
    ? computedEffort
    : "medium";

  const resolvedModeId = typeof modeId === "string" && modeId.trim()
    ? clampText(modeId.trim(), 60)
    : "accept-edits";

  return {
    provider: resolvedProvider,
    model: resolvedModel,
    effort: resolvedEffort,
    modeId: resolvedModeId
  };
}

function normalizeProjectKey(value, customAliases = null) {
  const aliased = normalizeProjectAlias(value, customAliases);
  return String(aliased || value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function stripRootKeyPrefix(rawRoot) {
  const s = String(rawRoot ?? "").trim();
  if (!s) return null;
  const colonIdx = s.indexOf(":");
  if (colonIdx > 0 && s[colonIdx + 1] === "/") {
    return s.slice(colonIdx + 1).replace(/\/+$/, "") || "/";
  }
  return s.replace(/\/+$/, "") || null;
}

function scoreCodingWorkspaceCwd(ws, targetHost, localNodeId) {
  const cwd = String(ws?.cwd ?? "").trim();
  if (!cwd) return -1000;
  let score = 0;
  const isLocal = (id) => Boolean(id && (id === "local" || (localNodeId && id === localNodeId)));
  if (ws.hostNodeId === targetHost || (isLocal(ws.hostNodeId) && isLocal(targetHost))) score += 30;
  if (ws.kind !== "direct_worktree" && !cwd.includes("/worktrees/") && !cwd.includes("/.conductor/")) score += 25;
  if (!cwd.includes("/paseo/migrated/") && !/\/imported[- ]history(?:\/|$)/i.test(cwd)) score += 20;
  const ts = Date.parse(ws.updatedAt ?? ws.createdAt ?? "") || 0;
  score += Math.min(10, Math.max(0, ts / 1e12));
  return score;
}

async function resolveNativeTarget(supervisor, codingStore, {
  cwd = null,
  fromThreadKey = null,
  workspace = null,
  project = null,
  prompt = "",
  title = null,
  hostNodeId = null,
  localNodeId = "local",
  factory = null
} = {}) {
  const customAliases = typeof supervisor?.store?.projectAliases === "function"
    ? supervisor.store.projectAliases()
    : null;
  const cleanFromKey = typeof fromThreadKey === "string" && fromThreadKey.trim() ? fromThreadKey.trim() : null;
  const callerExplicitCwd = typeof cwd === "string" && cwd.trim()
    ? (cwd.trim().replace(/\/+$/, "") || "/")
    : null;
  let resolvedCwd = callerExplicitCwd;
  let resolvedRepo = null;
  let fromHostNodeId = null;
  let workspaceLabel = cleanName(workspace) ?? cleanName(project);
  let inferredWorkspace = false;

  // 1. fromThreadKey fallback (supports both coding:* and paseo:* / legacy threads)
  if (cleanFromKey && (!resolvedCwd || !workspaceLabel || !fromHostNodeId)) {
    const cached = supervisor?.lastThreads?.get?.(cleanFromKey)
      ?? supervisor?.knownThreads?.get?.(cleanFromKey)
      ?? null;
    if (cached) {
      const cachedCwd = typeof (cached?.meta?.paseoCwd ?? cached?.cwd) === "string"
        ? String(cached?.meta?.paseoCwd ?? cached?.cwd).trim().replace(/\/+$/, "")
        : null;
      if (!resolvedCwd && cachedCwd) resolvedCwd = cachedCwd;
      if (!resolvedRepo) resolvedRepo = threadRepoSlug(cached);
      if (!workspaceLabel) workspaceLabel = cleanName(cached?.project ?? cached?.workspace ?? cached?.title ?? null);
      if (!fromHostNodeId && typeof cached?.meta?.hostNodeId === "string" && cached.meta.hostNodeId.trim()) {
        fromHostNodeId = cached.meta.hostNodeId.trim();
      }
    }
    if (cleanFromKey.startsWith("coding:") && codingStore) {
      const refChatId = cleanFromKey.slice("coding:".length).trim();
      const refChat = refChatId && typeof codingStore.getChat === "function" ? codingStore.getChat(refChatId) : null;
      if (refChat) {
        const refWs = refChat.workspaceId && typeof codingStore.listWorkspaces === "function"
          ? codingStore.listWorkspaces().find((w) => w.workspaceId === refChat.workspaceId) ?? null
          : null;
        const refProj = refChat.projectId && typeof codingStore.listProjects === "function"
          ? codingStore.listProjects({ includeArchived: true }).find((p) => p.projectId === refChat.projectId) ?? null
          : null;
        const refCwd = refWs?.cwd ?? refChat.executionBinding?.cwd ?? refChat.metadata?.cwd ?? null;
        if (!resolvedCwd && typeof refCwd === "string" && refCwd.trim()) {
          resolvedCwd = refCwd.trim().replace(/\/+$/, "") || "/";
        }
        if (!resolvedRepo && refProj?.repoSlug) resolvedRepo = normalizeRepoSlug(refProj.repoSlug);
        if (!workspaceLabel && refProj?.name) workspaceLabel = cleanName(refProj.name);
        if (!fromHostNodeId) {
          fromHostNodeId = refChat.executionBinding?.hostNodeId ?? refChat.hostNodeId ?? null;
        }
      }
    }
  }

  const targetHostForScore = hostNodeId || fromHostNodeId || localNodeId || "local";

  // 2. CodingStore project / workspace catalog matching (case-insensitive + canonical aliases)
  if (!resolvedCwd && codingStore) {
    const projects = typeof codingStore.listProjects === "function"
      ? codingStore.listProjects({ includeArchived: true })
      : [];
    const workspaces = typeof codingStore.listWorkspaces === "function"
      ? codingStore.listWorkspaces()
      : [];
    const pickBestCwdForProject = (proj) => {
      const projWs = workspaces
        .filter((w) => w.projectId === proj.projectId && w.cwd)
        .sort((a, b) => scoreCodingWorkspaceCwd(b, targetHostForScore, localNodeId) - scoreCodingWorkspaceCwd(a, targetHostForScore, localNodeId));
      if (projWs[0]?.cwd) return projWs[0].cwd.replace(/\/+$/, "") || "/";
      for (const root of Array.isArray(proj.roots) ? proj.roots : []) {
        const cleaned = stripRootKeyPrefix(root);
        if (cleaned) return cleaned;
      }
      return null;
    };

    const needleRaw = workspaceLabel || "";
    if (needleRaw) {
      const needleKey = normalizeProjectKey(needleRaw, customAliases);
      const needleLower = needleRaw.toLowerCase();
      const projectMatches = (p) => {
        const names = [
          p.name,
          p.slug,
          p.repoSlug,
          p.repoSlug ? String(p.repoSlug).split("/").pop() : null,
          ...(Array.isArray(p.aliases) ? p.aliases : [])
        ].filter(Boolean);
        return names.some((n) => {
          const k = normalizeProjectKey(n, customAliases);
          return (needleKey && k && k === needleKey) || String(n).toLowerCase() === needleLower;
        });
      };
      const projectPartial = (p) => {
        const names = [p.name, p.slug, p.repoSlug, ...(Array.isArray(p.aliases) ? p.aliases : [])].filter(Boolean);
        return names.some((n) => String(n).toLowerCase().includes(needleLower)
          || (needleKey && normalizeProjectKey(n, customAliases).includes(needleKey)));
      };

      const matchedProj = projects.find((p) => projectMatches(p) && Boolean(pickBestCwdForProject(p)))
        ?? projects.find((p) => projectPartial(p) && Boolean(pickBestCwdForProject(p)));
      if (matchedProj) {
        resolvedCwd = pickBestCwdForProject(matchedProj);
        resolvedRepo ??= normalizeRepoSlug(matchedProj.repoSlug);
        workspaceLabel = matchedProj.name || workspaceLabel;
      } else {
        const matchedWs = workspaces
          .filter((w) => w.cwd)
          .sort((a, b) => scoreCodingWorkspaceCwd(b, targetHostForScore, localNodeId) - scoreCodingWorkspaceCwd(a, targetHostForScore, localNodeId))
          .find((w) => {
            const cands = [w.displayName, path.basename(w.cwd), extractProjectFromCwd(w.cwd)].filter(Boolean);
            return cands.some((c) => {
              const k = normalizeProjectKey(c, customAliases);
              return (needleKey && k && k === needleKey) || String(c).toLowerCase().includes(needleLower);
            });
          });
        if (matchedWs?.cwd) {
          resolvedCwd = matchedWs.cwd.replace(/\/+$/, "") || "/";
          const wsProj = matchedWs.projectId ? projects.find((p) => p.projectId === matchedWs.projectId) : null;
          if (wsProj?.repoSlug) resolvedRepo ??= normalizeRepoSlug(wsProj.repoSlug);
          if (wsProj?.name) workspaceLabel = wsProj.name;
        }
      }
    } else if (projects.length > 0) {
      const promptHay = `${title ?? ""} ${prompt}`.toLowerCase();
      const promptTokens = new Set(tokenizeMatchQuery(promptHay));
      const matchedFromPrompt = projects.find((p) => {
        if (!pickBestCwdForProject(p)) return false;
        const cands = [p.name, p.slug, p.repoSlug ? String(p.repoSlug).split("/").pop() : null, ...(p.aliases ?? [])].filter(Boolean);
        return cands.some((c) => {
          const toks = tokenizeMatchQuery(c);
          return toks.length > 0 && toks.every((tok) => promptTokens.has(tok));
        });
      });
      if (matchedFromPrompt) {
        resolvedCwd = pickBestCwdForProject(matchedFromPrompt);
        resolvedRepo ??= normalizeRepoSlug(matchedFromPrompt.repoSlug);
        workspaceLabel = matchedFromPrompt.name;
        inferredWorkspace = true;
      }
    }
  }

  // 3. Paseo / known threads catalog fallback
  if (!resolvedCwd) {
    const needleRaw = workspaceLabel || "";
    const needleKey = needleRaw ? normalizeProjectKey(needleRaw, customAliases) : "";
    const knownThreads = [
      ...(supervisor?.lastThreads?.values?.() ?? []),
      ...(supervisor?.knownThreads?.values?.() ?? [])
    ];
    if (needleKey) {
      const matchedThread = knownThreads.find((t) => {
        const tCwd = String(t?.meta?.paseoCwd ?? t?.cwd ?? "").trim();
        if (!tCwd) return false;
        const cands = [t.project, t.workspace, t.repo ? String(t.repo).split("/").pop() : null, extractProjectFromCwd(tCwd)].filter(Boolean);
        return cands.some((c) => normalizeProjectKey(c, customAliases) === needleKey);
      });
      if (matchedThread) {
        resolvedCwd = String(matchedThread.meta?.paseoCwd ?? matchedThread.cwd).trim().replace(/\/+$/, "") || "/";
        resolvedRepo ??= threadRepoSlug(matchedThread);
        workspaceLabel = matchedThread.project ?? matchedThread.workspace ?? workspaceLabel;
      }
    }
    if (!resolvedCwd && supervisor?.config?.paseo?.enabled) {
      try {
        const inv = await listWorkspaces(supervisor, {
          query: workspaceLabel || "",
          includeArchived: true,
          limit: 60,
          preferCache: true,
          factory
        });
        const wsList = Array.isArray(inv?.workspaces) ? inv.workspaces : [];
        const matchedWs = needleKey
          ? (wsList.find((w) => w?.defaultTarget?.cwd && (normalizeProjectKey(w.name, customAliases) === needleKey || normalizeProjectKey(w.id, customAliases) === needleKey || (w.repo && normalizeProjectKey(String(w.repo).split("/").pop(), customAliases) === needleKey)))
            ?? wsList.find((w) => w?.defaultTarget?.cwd && w.name.toLowerCase().includes(needleRaw.toLowerCase())))
          : null;
        if (matchedWs?.defaultTarget?.cwd) {
          resolvedCwd = matchedWs.defaultTarget.cwd.replace(/\/+$/, "") || "/";
          resolvedRepo ??= normalizeRepoSlug(matchedWs.repo);
          workspaceLabel ??= matchedWs.name;
        }
      } catch { /* Paseo offline is non-fatal for native OpenAGI spawn */ }
    }
  }

  // 4. Supervisor defaultCwd -> process.cwd()
  if (!resolvedCwd) {
    const configCwd = typeof supervisor?.config?.paths?.defaultCwd === "string" && supervisor.config.paths.defaultCwd.trim()
      ? supervisor.config.paths.defaultCwd.trim().replace(/\/+$/, "") || "/"
      : null;
    resolvedCwd = configCwd || process.cwd();
  }

  const derived = deriveProjectInfo({
    cwd: resolvedCwd,
    workspace: workspaceLabel,
    projectName: project || workspaceLabel,
    repo: resolvedRepo
  });
  const canonicalProject = canonicalizeProjectName({
    project: project || workspaceLabel || derived.name,
    repo: resolvedRepo ?? derived.repo,
    workspace: workspaceLabel,
    cwd: resolvedCwd,
    aliases: customAliases,
    fallback: "General"
  });
  const finalWorkspace = workspaceLabel && !isJunkProjectName(workspaceLabel)
    ? normalizeProjectAlias(workspaceLabel, customAliases)
    : canonicalProject;

  return {
    cwd: resolvedCwd,
    repo: resolvedRepo ?? derived.repo ?? null,
    projectName: canonicalProject,
    workspaceLabel: finalWorkspace,
    inferredWorkspace,
    fromHostNodeId
  };
}

const CONTEXT_DOC_EXTS = new Set([".md", ".txt", ".csv", ".tsv", ".pdf", ".json", ".yaml", ".yml", ".docx"]);
const ABS_PATH_RE = /(?:^|[\s"'`(])(\/(?:Users|home|Volumes|opt|srv|var|tmp)\/[^\s"'`),;:<>]+?)(?=[.,;:!?)]?(?:[\s"'`),;:]|$))/g;

function formatBytesHuman(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${n} B`;
}

function discoverMentionedKnowledgeDocs(promptText, { extraPaths = [], maxFiles = 12 } = {}) {
  const homeDir = path.resolve(os.homedir());
  const candidateDirs = new Set();
  const explicitFiles = new Set();

  const inspectCandidate = (rawPath) => {
    const cleaned = String(rawPath ?? "").trim().replace(/[.,;:!?)]+$/, "");
    if (!cleaned || !cleaned.startsWith("/")) return;
    let resolved;
    try { resolved = path.resolve(cleaned); } catch { return; }
    if (resolved === "/" || resolved === homeDir) return;
    try {
      const st = fs.statSync(resolved);
      if (st.isDirectory()) {
        // Avoid walking huge generic roots like ~/Downloads or ~/Dev directly.
        if (resolved === path.join(homeDir, "Downloads") || resolved === path.join(homeDir, "Desktop") || resolved === path.join(homeDir, "Documents")) return;
        candidateDirs.add(resolved);
      } else if (st.isFile() && CONTEXT_DOC_EXTS.has(path.extname(resolved).toLowerCase())) {
        explicitFiles.add(resolved);
      }
    } catch { /* path may exist only on a remote host */ }
  };

  let match;
  ABS_PATH_RE.lastIndex = 0;
  const text = String(promptText ?? "");
  while ((match = ABS_PATH_RE.exec(text)) !== null) {
    inspectCandidate(match[1]);
  }
  for (const extra of Array.isArray(extraPaths) ? extraPaths : []) {
    inspectCandidate(extra);
  }

  const found = [];
  const seen = new Set();
  for (const fp of explicitFiles) {
    if (seen.has(fp)) continue;
    seen.add(fp);
    try {
      const st = fs.statSync(fp);
      found.push({ path: fp, size: st.size, mtimeMs: st.mtimeMs });
    } catch { /* skip unreadable */ }
  }
  for (const dir of candidateDirs) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const dirFiles = [];
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!CONTEXT_DOC_EXTS.has(ext)) continue;
        const fp = path.join(dir, entry.name);
        if (seen.has(fp)) continue;
        try {
          const st = fs.statSync(fp);
          dirFiles.push({ path: fp, size: st.size, mtimeMs: st.mtimeMs });
        } catch { /* skip unreadable */ }
      }
      dirFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of dirFiles) {
        seen.add(item.path);
        found.push(item);
      }
    } catch { /* skip unreadable dir */ }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxFiles).map((item) => ({
    path: item.path,
    label: `${item.path} (${formatBytesHuman(item.size)})`
  }));
}

function readRelevantMemorySnippets(memory, queryText, { limit = 3 } = {}) {
  const q = String(queryText ?? "").trim();
  if (!memory || !q) return [];
  try {
    let raw = null;
    if (typeof memory.recall === "function") {
      raw = memory.recall(q, { limit: limit + 3 });
    } else if (typeof memory.search === "function") {
      raw = memory.search(q, { limit: limit + 3 });
    }
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : (Array.isArray(raw?.hits) ? raw.hits : []));
    const snippets = [];
    for (const entry of list) {
      const item = entry?.item ?? entry;
      if (!item) continue;
      if (Array.isArray(item.tags) && item.tags.some((t) => String(t).toLowerCase() === "owner-rule")) continue;
      const score = Number(entry?.score ?? 1);
      if (Number.isFinite(score) && score < 0.35) continue;
      const text = clampText(redactSecrets(String(item.content ?? item.text ?? "").trim()), 260);
      if (!text) continue;
      snippets.push(text);
      if (snippets.length >= limit) break;
    }
    return snippets;
  } catch {
    return [];
  }
}

async function getIndexedSessionRecord(supervisor, key) {
  if (!key || !supervisor?.sessionIndex) return null;
  try {
    if (typeof supervisor.sessionIndex.getSession === "function") {
      return await supervisor.sessionIndex.getSession(key);
    }
    if (typeof supervisor.sessionIndex.getSessionSync === "function") {
      return supervisor.sessionIndex.getSessionSync(key);
    }
  } catch { /* best-effort */ }
  return null;
}

async function buildForkContextHandoff(supervisor, fromThreadKey, {
  maxTurns = 8,
  factory = null,
  codingStore = null,
  prompt = "",
  cwd = null,
  isFork = true
} = {}) {
  const cleanFromKey = typeof fromThreadKey === "string" && fromThreadKey.trim() ? fromThreadKey.trim() : null;
  if (!cleanFromKey) return null;
  const cached = supervisor?.lastThreads?.get?.(cleanFromKey)
    ?? supervisor?.knownThreads?.get?.(cleanFromKey)
    ?? null;
  const indexedRec = await getIndexedSessionRecord(supervisor, cleanFromKey);
  const chatId = cleanFromKey.startsWith("coding:") ? cleanFromKey.slice("coding:".length).trim() : null;
  const parentChat = chatId && typeof codingStore?.getChat === "function"
    ? codingStore.getChat(chatId)
    : null;
  const parentTitle = clampText(
    redactSecrets(String(cached?.title || indexedRec?.title || parentChat?.title || cleanFromKey)),
    120
  );
  const parentRepo = threadRepoSlug(cached) ?? indexedRec?.repo ?? parentChat?.repo ?? null;
  const parentBranch = cached?.branch ?? indexedRec?.branch ?? parentChat?.branch ?? null;
  const parentPrRefs = Array.isArray(cached?.prRefs) && cached.prRefs.length
    ? cached.prRefs.slice(0, 6)
    : (Array.isArray(indexedRec?.prRefs) && indexedRec.prRefs.length
      ? indexedRec.prRefs.slice(0, 6)
      : (cached?.pr?.ref ? [cached.pr.ref] : []));
  const inheritedProvider = cached?.meta?.provider ?? indexedRec?.provider ?? parentChat?.executionBinding?.provider ?? parentChat?.provider ?? null;
  const inheritedModel = cached?.meta?.model ?? parentChat?.executionBinding?.model ?? parentChat?.model ?? null;
  const inheritedEffort = cached?.meta?.effort ?? cached?.meta?.thinkingOptionId ?? parentChat?.executionBinding?.effort ?? parentChat?.metadata?.thinkingOptionId ?? null;
  const transcriptPath = indexedRec?.transcriptPath ?? indexedRec?.meta?.file ?? cached?.meta?.file ?? null;
  const deliverables = Array.isArray(indexedRec?.deliverables) ? indexedRec.deliverables.filter(Boolean).slice(0, 8) : [];

  const limit = Math.max(1, Math.min(20, Number(maxTurns) || 8));
  let messages = [];
  let transcriptFallbackUsed = false;
  try {
    const tr = await readChatTranscript(supervisor, { key: cleanFromKey, limit, factory });
    if (Array.isArray(tr?.messages)) messages = tr.messages;
    if (tr?.fallbackSource === "session-index") transcriptFallbackUsed = true;
  } catch {
    transcriptFallbackUsed = true;
  }

  const excerpts = [];
  for (const m of messages.slice(-limit)) {
    const text = clampText(redactSecrets(String(m?.text ?? "").trim()), 600);
    if (!text) continue;
    const roleLabel = String(m?.role ?? "agent").toLowerCase() === "user"
      ? "USER"
      : (String(m?.role ?? "").toLowerCase() === "supervisor" ? "SUPERVISOR" : "AGENT");
    excerpts.push(`${roleLabel}: ${text}`);
  }
  if (excerpts.length === 0) {
    if (cached?.lastUserText) {
      excerpts.push(`USER: ${clampText(redactSecrets(String(cached.lastUserText).trim()), 600)}`);
    }
    const lastAgent = cached?.lastAgentFull || cached?.lastAgentText || "";
    if (lastAgent) {
      excerpts.push(`AGENT: ${clampText(redactSecrets(String(lastAgent).trim()), 1200)}`);
    }
  }
  if (excerpts.length === 0 && indexedRec) {
    const idxParts = [
      indexedRec.goal ? `Goal: ${clampText(redactSecrets(String(indexedRec.goal)), 300)}` : null,
      indexedRec.outcome ? `Outcome: ${clampText(redactSecrets(String(indexedRec.outcome)), 500)}` : null,
      indexedRec.description ? `Summary: ${clampText(redactSecrets(String(indexedRec.description)), 600)}` : null,
      indexedRec.transcriptExcerpt ? `Excerpt: ${clampText(redactSecrets(String(indexedRec.transcriptExcerpt)), 900)}` : null
    ].filter(Boolean);
    if (idxParts.length > 0) {
      transcriptFallbackUsed = true;
      excerpts.push(idxParts.join("\n"));
    }
  }

  const listedDocs = discoverMentionedKnowledgeDocs(prompt, {
    extraPaths: [...deliverables, ...(cwd ? [] : [])]
  });
  const memorySnippets = readRelevantMemorySnippets(
    supervisor?.runtime?.memory ?? null,
    `${parentTitle} ${String(prompt ?? "").slice(0, 240)}`
  );

  const metaParts = [];
  if (parentRepo) metaParts.push(`repo=${parentRepo}`);
  if (parentBranch) metaParts.push(`branch=${parentBranch}`);
  if (parentPrRefs.length) metaParts.push(`PRs=${parentPrRefs.join(", ")}`);
  const intro = [
    isFork
      ? `[Forked from session "${parentTitle}" (${cleanFromKey})]`
      : `[Continued with prior context from session "${parentTitle}" (${cleanFromKey})]`,
    ...(metaParts.length ? [`Context: ${metaParts.join(", ")}`] : []),
    ...(transcriptPath ? [`Prior chat transcript file: ${transcriptPath}`] : []),
    ...(deliverables.length ? [`Prior deliverables: ${deliverables.map((d) => clampText(redactSecrets(String(d)), 160)).join("; ")}`] : []),
    isFork
      ? "Carry forward the relevant decisions and technical context below while working in parallel on the new task without disturbing the parent session's active turn or branch:"
      : "Build directly on the prior chat context, transcript, and docs below instead of starting from scratch:"
  ].join("\n");

  const extraSections = [];
  if (listedDocs.length > 0) {
    extraSections.push(
      `Relevant prior docs & files (read these before doing fresh research):\n${listedDocs.map((d) => `- ${d.label}`).join("\n")}`
    );
  }
  if (memorySnippets.length > 0) {
    extraSections.push(
      `Relevant memory notes:\n${memorySnippets.map((s) => `- ${s}`).join("\n")}`
    );
  }

  const suffix = isFork ? "\n\n---\nNew parallel task:" : "\n\n---\nCurrent task:";
  const extraText = extraSections.length > 0 ? `\n\n${extraSections.join("\n\n")}` : "";
  const maxBody = Math.max(0, 6500 - intro.length - extraText.length - suffix.length - 4);
  let body = excerpts.join("\n\n");
  if (body.length > maxBody) {
    body = `...(earlier turns omitted)\n\n${body.slice(-Math.max(0, maxBody - 28))}`;
  }
  const header = `${intro}${body ? `\n\n${body}` : ""}${extraText}${suffix}`;
  return {
    header,
    carriedTurns: excerpts.length,
    transcriptPath,
    transcriptFallbackUsed,
    listedDocs: listedDocs.map((d) => d.path),
    parentTitle,
    parentRepo,
    parentBranch,
    parentPrRefs,
    inheritedProvider,
    inheritedModel,
    inheritedEffort
  };
}

async function buildRelatedContextPack(supervisor, {
  prompt = "",
  title = "",
  cwd = null,
  workspace = null
} = {}) {
  const query = `${title ?? ""} ${String(prompt ?? "").slice(0, 240)}`.trim();
  const relatedThreads = [];
  const extraDocPaths = [];

  if (query && typeof supervisor?.sessionIndex?.searchHybrid === "function") {
    try {
      const res = await supervisor.sessionIndex.searchHybrid(query, {
        limit: 3,
        includeArchived: true,
        embedTimeoutMs: 1_500
      });
      for (const hit of Array.isArray(res?.results) ? res.results : []) {
        if (!hit?.key || Number(hit.score ?? 0) < 4.0) continue;
        relatedThreads.push({
          key: hit.key,
          title: clampText(redactSecrets(String(hit.title || hit.key)), 100),
          status: hit.state ?? hit.audit?.status ?? "unknown",
          transcriptPath: hit.transcriptPath ?? null,
          outcome: hit.audit?.outcome ? clampText(redactSecrets(String(hit.audit.outcome)), 240) : null,
          deliverables: Array.isArray(hit.audit?.deliverables) ? hit.audit.deliverables.slice(0, 4) : []
        });
        if (Array.isArray(hit.audit?.deliverables)) {
          for (const d of hit.audit.deliverables.slice(0, 4)) extraDocPaths.push(d);
        }
      }
    } catch { /* best-effort context enrichment */ }
  }

  const listedDocs = discoverMentionedKnowledgeDocs(prompt, { extraPaths: extraDocPaths });
  const memorySnippets = readRelevantMemorySnippets(
    supervisor?.runtime?.memory ?? null,
    query || String(workspace ?? "")
  );

  if (!relatedThreads.length && !listedDocs.length && !memorySnippets.length) {
    return null;
  }

  const sections = ["[Related Prior Context & Docs]"];
  if (relatedThreads.length > 0) {
    const lines = relatedThreads.map((t) => {
      const bits = [`- "${t.title}" (${t.key}, ${t.status})`];
      if (t.transcriptPath) bits.push(`transcript: ${t.transcriptPath}`);
      if (t.outcome) bits.push(`outcome: ${t.outcome}`);
      return bits.join(" | ");
    });
    sections.push(`Related prior sessions:\n${lines.join("\n")}`);
  }
  if (listedDocs.length > 0) {
    sections.push(
      `Relevant prior docs & files (read these before doing fresh research):\n${listedDocs.map((d) => `- ${d.label}`).join("\n")}`
    );
  }
  if (memorySnippets.length > 0) {
    sections.push(`Relevant memory notes:\n${memorySnippets.map((s) => `- ${s}`).join("\n")}`);
  }
  const header = clampText(`${sections.join("\n\n")}\n\n---\nCurrent task:`, 4200);
  return {
    header,
    relatedThreads: relatedThreads.map((t) => ({ key: t.key, title: t.title, transcriptPath: t.transcriptPath })),
    listedDocs: listedDocs.map((d) => d.path)
  };
}

export async function forkSession(supervisor, fromThreadKey, options = {}) {
  return startSession(supervisor, {
    ...options,
    fromThreadKey,
    fork: true,
    forceNew: true
  });
}

export async function startNativeCodingSession(supervisor, {
  workspace = null,
  fromThreadKey = null,
  cwd = null,
  project = null,
  title = null,
  prompt = "",
  provider = null,
  model = null,
  effort = null,
  modeId = null,
  images = null,
  hostNodeId = null,
  serverId = null,
  isolatedWorktree = undefined,
  fork = false,
  inheritContext = undefined,
  forkContextTurns = 8,
  allowDuplicate = false,
  forceNew = false,
  factory = null
} = {}) {
  const cleanPrompt = typeof prompt === "string" ? prompt.trim() : "";
  if (!cleanPrompt || cleanPrompt.length > 4000) {
    throw new Error("Prompt must be 1-4000 characters.");
  }
  const cleanFromKey = typeof fromThreadKey === "string" && fromThreadKey.trim() ? fromThreadKey.trim() : null;
  if (fork === true && !cleanFromKey) {
    throw new Error("fromThreadKey is required when fork is true.");
  }
  const {
    codingStore,
    codingDirectRunner,
    codingWriteRouter,
    codingChatQueue,
    localNodeId
  } = resolveCodingDeps(supervisor, { create: true });

  if (!codingStore || (!codingChatQueue && !codingWriteRouter)) {
    throw new Error("OpenAGI native coding runner is not available on this supervisor runtime.");
  }

  const normalizedImages = normalizePaseoImages(images);
  const routingPrompt = normalizedImages.length ? "Visual QA\n" + cleanPrompt : cleanPrompt;
  const cleanTitle = typeof title === "string" && title.trim() ? clampText(title.trim(), 100) : null;
  const shouldInherit = inheritContext !== false;
  const forkCtx = fork === true || (cleanFromKey && shouldInherit)
    ? await buildForkContextHandoff(supervisor, cleanFromKey, {
        maxTurns: forkContextTurns,
        factory,
        codingStore,
        prompt: cleanPrompt,
        cwd,
        isFork: fork === true
      })
    : null;
  const relatedPack = !forkCtx && shouldInherit
    ? await buildRelatedContextPack(supervisor, { prompt: cleanPrompt, title: cleanTitle, cwd, workspace })
    : null;
  const effectiveProvider = provider ?? (fork === true ? forkCtx?.inheritedProvider : null) ?? null;
  const effectiveModel = model ?? (fork === true ? forkCtx?.inheritedModel : null) ?? null;
  const effectiveEffort = effort ?? (fork === true ? forkCtx?.inheritedEffort : null) ?? null;
  const contextHeader = forkCtx?.header ?? relatedPack?.header ?? null;
  const initialPrompt = appendStandingRulesToPrompt(
    contextHeader ? `${contextHeader}\n${cleanPrompt}` : cleanPrompt,
    supervisor?.runtime?.memory ?? null
  );
  const callerExplicitCwd = typeof cwd === "string" && cwd.trim() ? (cwd.trim().replace(/\/+$/, "") || "/") : null;
  const ownerPreferences = supervisor?.store?.preferences?.() ?? supervisor?.getState?.()?.preferences ?? null;
  const explicitHostNodeId = typeof hostNodeId === "string" && hostNodeId.trim()
    ? hostNodeId.trim()
    : (typeof serverId === "string" && serverId.trim() ? serverId.trim() : null);

  const target = await resolveNativeTarget(supervisor, codingStore, {
    cwd: callerExplicitCwd,
    fromThreadKey: cleanFromKey,
    workspace,
    project,
    prompt: cleanPrompt,
    title: cleanTitle,
    hostNodeId: explicitHostNodeId,
    localNodeId,
    factory
  });

  const resolvedCwd = target.cwd;
  const prefHost = typeof ownerPreferences?.defaultAgentHost === "string" && ownerPreferences.defaultAgentHost.trim()
    ? ownerPreferences.defaultAgentHost.trim()
    : null;
  const requestedHost = explicitHostNodeId ?? target.fromHostNodeId ?? prefHost ?? localNodeId ?? "local";
  // The two daemons have independent IDs. Never guess that a remote
  // Paseo host is local, even if its workspace path also exists here.
  const resolvedHostNodeId = requestedHost === supervisor?.config?.paseo?.localServerId
    ? localNodeId ?? "local" : requestedHost;
  const resolvedRepo = target.repo;
  const projectName = target.projectName;
  const workspaceLabel = target.workspaceLabel;

  // Duplicate-session reuse check across both native coding:* threads and active threads.
  const skipReuse = allowDuplicate === true || forceNew === true || fork === true;
  const launchDesc = buildLaunchDescriptor({
    cwd: resolvedCwd,
    repo: resolvedRepo,
    projectName,
    workspaceLabel,
    title: cleanTitle,
    prompt: cleanPrompt,
    serverId: resolvedHostNodeId
  });
  if (!skipReuse) {
    const reuseHit = findReusableSession(supervisor, {
      serverId: resolvedHostNodeId,
      cwd: resolvedCwd,
      workspaceLabel,
      repo: resolvedRepo,
      explicitServerId: Boolean(explicitHostNodeId),
      explicitCwd: Boolean(callerExplicitCwd || cleanFromKey),
      title: cleanTitle,
      prompt: cleanPrompt,
      fromThreadKey: cleanFromKey,
      kinds: ["coding", "paseo"],
      codingStore,
      localNodeId
    });
    const liveExisting = reuseHit?.thread ?? null;
    if (liveExisting) {
      const reuseReason = reuseHit?.reason || "matched existing session";
      let sent = null;
      if (typeof supervisor?.sendOwnerMessage === "function") {
        sent = await supervisor.sendOwnerMessage(liveExisting.key, cleanPrompt, {
          queue: true,
          ...(normalizedImages.length ? { images: normalizedImages } : {})
        });
      } else if (liveExisting.kind === "coding" && codingChatQueue && typeof codingChatQueue.enqueue === "function") {
        const reqId = `sup_${Date.now()}_${randomUUID().slice(0, 8)}`;
        codingChatQueue.enqueue(liveExisting.id, {
          requestId: reqId,
          text: cleanPrompt,
          senderDevice: "supervisor",
          sendNow: true,
          ...(normalizedImages.length ? { images: normalizedImages } : {})
        });
        if (typeof codingChatQueue.drain === "function") {
          codingChatQueue.drain(liveExisting.id).catch(() => {});
        }
        sent = { delivery: { status: "sent", route: "openagi-native-queue", requestId: reqId } };
      }
      const deliveryStatus = sent?.delivery?.status ?? "blocked";
      const alreadyDelivered = sent?.delivery?.duplicate === true;
      const existingRuntime = liveExisting.kind === "coding" ? "openagi" : "paseo";
      if (deliveryStatus === "sent" || deliveryStatus === "queued" || alreadyDelivered) {
        supervisor?.store?.recordAction?.({
          kind: "session-reuse",
          playbook: "owner-reuse-session",
          threadKey: liveExisting.key,
          route: sent?.delivery?.route ?? (existingRuntime === "openagi" ? "openagi-native-queue" : "paseo-send"),
          status: alreadyDelivered ? "reused" : deliveryStatus,
          by: "owner",
          reason: clampText(`reused existing session "${liveExisting.title}" (${reuseReason}) instead of creating a duplicate`, 240)
        });
        return {
          ok: true,
          created: false,
          sent: true,
          runtime: existingRuntime,
          location: existingRuntime,
          status: deliveryStatus === "queued" ? "queued_existing" : "reused_existing",
          reused: true,
          reusedReason: reuseReason,
          ...(alreadyDelivered ? { duplicate: true } : {}),
          key: liveExisting.key,
          threadKey: liveExisting.key,
          ...(liveExisting.kind === "coding" ? { chatId: liveExisting.id } : { agentId: liveExisting.id ?? parsePaseoThreadKey(liveExisting.key)?.agentId ?? null }),
          hostNodeId: liveExisting.meta?.hostNodeId ?? liveExisting.meta?.serverId ?? resolvedHostNodeId,
          serverId: liveExisting.meta?.serverId ?? liveExisting.meta?.hostNodeId ?? resolvedHostNodeId,
          title: liveExisting.title,
          workspace: workspaceLabel ?? liveExisting.workspace ?? deriveProjectInfo({ cwd: resolvedCwd }).name,
          inferredWorkspace: target.inferredWorkspace,
          cwd: liveExisting.meta?.paseoCwd ?? liveExisting.cwd ?? resolvedCwd,
          provider: liveExisting.meta?.provider ?? null,
          model: liveExisting.meta?.model ?? null,
          delivery: sent?.delivery ?? null,
          openChat: openChatFor(liveExisting)
        };
      }
      return {
        ok: false,
        created: false,
        sent: false,
        runtime: existingRuntime,
        location: existingRuntime,
        status: "blocked",
        reused: true,
        reusedReason: reuseReason,
        key: liveExisting.key,
        threadKey: liveExisting.key,
        ...(liveExisting.kind === "coding" ? { chatId: liveExisting.id } : { agentId: liveExisting.id ?? parsePaseoThreadKey(liveExisting.key)?.agentId ?? null }),
        hostNodeId: liveExisting.meta?.hostNodeId ?? liveExisting.meta?.serverId ?? resolvedHostNodeId,
        serverId: liveExisting.meta?.serverId ?? liveExisting.meta?.hostNodeId ?? resolvedHostNodeId,
        title: liveExisting.title,
        workspace: workspaceLabel ?? liveExisting.workspace ?? deriveProjectInfo({ cwd: resolvedCwd }).name,
        inferredWorkspace: target.inferredWorkspace,
        cwd: liveExisting.meta?.paseoCwd ?? liveExisting.cwd ?? resolvedCwd,
        provider: liveExisting.meta?.provider ?? null,
        model: liveExisting.meta?.model ?? null,
        delivery: sent?.delivery ?? { status: "blocked", route: null, detail: "Existing session blocked delivery; no duplicate session created." },
        openChat: openChatFor(liveExisting)
      };
    }

    const inFlight = findMatchingInFlightLaunch(supervisor, launchDesc);
    if (inFlight) {
      try {
        const joinedRes = await inFlight.promise;
        if (joinedRes && (joinedRes.key || joinedRes.threadKey)) {
          return {
            ...joinedRes,
            ok: joinedRes.ok !== false,
            created: false,
            reused: true,
            duplicate: true,
            status: "reused_existing",
            reusedReason: "joined in-flight session launch for the same request"
          };
        }
      } catch {
        // Prior launch failed (e.g. timed out); proceed to ambiguous-timeout reconciliation below.
      }
    }
  }

  return runTrackedSessionLaunch(supervisor, launchDesc, skipReuse, async () => {
    if (!skipReuse && findMatchingAmbiguousLaunch(supervisor, launchDesc)) {
      const reconciledThread = await reconcileRecentAmbiguousLaunch(supervisor, launchDesc, {
        codingStore,
        factory
      });
      if (reconciledThread) {
        supervisor?.store?.recordAction?.({
          kind: "session-reuse",
          playbook: "owner-reuse-session",
          threadKey: reconciledThread.key,
          route: reconciledThread.kind === "coding" ? "openagi-reconcile" : "paseo-reconcile",
          status: "reused",
          by: "owner",
          reason: clampText(`reconciled session "${reconciledThread.title}" created during prior timed-out launch`, 240)
        });
        return buildReconciledSessionResult(reconciledThread, {
          workspaceLabel,
          resolvedCwd,
          resolvedServerId: resolvedHostNodeId,
          inferredWorkspace: target.inferredWorkspace
        });
      }
    }

    const ownerRules = ownerStandingRules(supervisor?.runtime?.memory ?? null);
    const wordOfModelDataDir = supervisor?.dataDir ?? null;
    const wordOfModelSnapshot = supervisor?.deps?.wordOfModelSnapshot ?? null;
    let agentSettings = resolveNativeAgentSettings({
      exhaustedProviders: await readUnavailableProviders(supervisor),
      provider: effectiveProvider,
      model: effectiveModel,
      effort: effectiveEffort,
      modeId,
      prompt: routingPrompt,
      title: cleanTitle ?? "",
      preferences: ownerPreferences,
      ownerRules,
      wordOfModelSnapshot,
      dataDir: wordOfModelDataDir,
      store: supervisor?.store ?? null
    });

    const rawProvInput = typeof effectiveProvider === "string" ? effectiveProvider.trim() : "";
    const hasInlineModel = rawProvInput.includes("/") && Boolean(rawProvInput.slice(rawProvInput.indexOf("/") + 1).trim());
    const hasExplicitModel = Boolean((typeof effectiveModel === "string" && effectiveModel.trim()) || hasInlineModel);
    const hasExplicitProviderOrModel = Boolean(
      (rawProvInput && rawProvInput.toLowerCase() !== "auto")
      || hasExplicitModel
    );
    let proxyHealth = null;
    if ((supervisor?.deps?.env ?? process.env).OPENAGI_DIRECT_CODEX_CHATGPT_ONLY === "1" && !hasExplicitProviderOrModel) {
      agentSettings = { ...agentSettings, provider: "codex", model: priorityModelFor(ownerPreferences, "codex") };
    }
    if (!hasExplicitModel) {
      try {
        proxyHealth = await probeProxyAvailableProviders({
          env: supervisor?.deps?.env ?? process.env,
          fetchImpl: supervisor?.deps?.fetchImpl ?? globalThis.fetch
        });
        if (!hasExplicitProviderOrModel && proxyHealth?.checked && !proxyHealth.availableProviders.has(agentSettings.provider)) {
          const picked = pickHealthyProviderAndModel({
            failedProvider: agentSettings.provider,
            failedModel: agentSettings.model,
            proxyHealth,
            preferences: ownerPreferences
          });
          if (picked?.provider && picked?.model) {
            agentSettings = {
              ...agentSettings,
              provider: picked.provider,
              model: picked.model
            };
          }
        }
        const liveProviderModels = proxyHealth?.checked
          ? (proxyHealth.providerModels?.[agentSettings.provider] ?? null)
          : null;
        if (Array.isArray(liveProviderModels) && liveProviderModels.length > 0) {
          const activeSnapshot = wordOfModelSnapshot ?? (wordOfModelDataDir ? getCachedWordOfModelSnapshot(wordOfModelDataDir) : null);
          const catalogProvider = agentSettings.provider === "codex" ? "openai" : agentSettings.provider === "claude" ? "anthropic" : null;
          const frontier = catalogProvider ? frontierCatalogModels(catalogProvider, liveProviderModels) : [];
          const liveDefault = catalogProvider ? latestCatalogModel(catalogProvider, frontier) : null;
          const policyMatch = taskProvider(routingPrompt, cleanTitle) === agentSettings.provider
            && liveProviderModels.some((m) => (m?.id ?? m) === agentSettings.model);
          let liveModel = policyMatch ? agentSettings.model : liveDefault;
          if (!policyMatch && activeSnapshot?.models && Object.keys(activeSnapshot.models).length > 0 && ownerPreferences?.wordOfModelEnabled !== false) {
            liveModel = resolveSmartModelForTask({
              provider: agentSettings.provider,
              explicitModel: null,
              prompt: routingPrompt,
              title: cleanTitle ?? "",
              effort,
              preferences: ownerPreferences,
              availableModels: liveProviderModels,
              wordOfModelSnapshot: activeSnapshot,
              dataDir: wordOfModelDataDir,
              store: supervisor?.store ?? null
            }) ?? liveDefault;
          }
          if (liveModel) {
            agentSettings = {
              ...agentSettings,
              model: liveModel
            };
          }
        }
      } catch { /* proxy health probe is best-effort */ }
    }

    // Ensure local host is allowed in DirectRunnerManager before enqueueing.
    const isLocalHost = !resolvedHostNodeId || resolvedHostNodeId === "local" || resolvedHostNodeId === localNodeId;
    if (isLocalHost && codingDirectRunner) {
      try {
        const allowed = typeof codingDirectRunner.isNodeAllowed === "function"
          ? codingDirectRunner.isNodeAllowed(resolvedHostNodeId)
          : true;
        if (!allowed && typeof codingDirectRunner.enableNode === "function") {
          codingDirectRunner.enableNode(resolvedHostNodeId);
        }
      } catch { /* non-fatal if allowlist is managed externally */ }
    }

    const chatTitle = cleanTitle ?? (forkCtx ? `Fork: ${forkCtx.parentTitle}` : `${workspaceLabel || path.basename(resolvedCwd) || "OpenAGI"} (${agentSettings.provider})`);
    let chat = null;
    let effectiveCwd = resolvedCwd;
    let usedIsolatedWorktree = false;
    let worktreeFallbackReason = null;
    const nowIso = new Date().toISOString();
    const forkedFrom = fork === true && forkCtx ? {
      threadKey: cleanFromKey,
      title: forkCtx.parentTitle,
      repo: resolvedRepo ?? forkCtx.parentRepo ?? null,
      branch: forkCtx.parentBranch ?? null,
      prRefs: forkCtx.parentPrRefs ?? [],
      carriedTurns: forkCtx.carriedTurns ?? 0,
      at: nowIso
    } : null;
    const shouldIsolate = isolatedWorktree === true || (fork === true && isolatedWorktree !== false);

    if (shouldIsolate && codingDirectRunner && typeof codingDirectRunner.startChat === "function") {
      try {
        const started = await codingDirectRunner.startChat({
          hostNodeId: resolvedHostNodeId,
          repoDir: resolvedCwd,
          projectName,
          repoSlug: resolvedRepo,
          provider: agentSettings.provider,
          model: agentSettings.model,
          title: chatTitle
        });
        chat = started.chat;
        effectiveCwd = started.workspace?.cwd ?? chat?.executionBinding?.cwd ?? resolvedCwd;
        usedIsolatedWorktree = true;
        if (chat && typeof codingStore.updateChat === "function") {
          chat = codingStore.updateChat(chat.chatId, {
            executionBinding: {
              ...(chat.executionBinding ?? {}),
              kind: "direct_runner",
              runner: "direct",
              provider: agentSettings.provider,
              model: agentSettings.model,
              effort: agentSettings.effort,
              mode: agentSettings.modeId,
              modeId: agentSettings.modeId,
              cwd: effectiveCwd,
              hostNodeId: resolvedHostNodeId
            },
            ...(forkedFrom ? {
              provenance: [
                ...(Array.isArray(chat.provenance) ? chat.provenance : []),
                { sourceKind: "fork", externalId: cleanFromKey, role: "fork_parent" }
              ]
            } : {}),
            metadata: {
              ...(chat.metadata ?? {}),
              createdBy: "supervisor",
              modeId: agentSettings.modeId,
              thinkingOptionId: agentSettings.effort,
              ...(forkedFrom ? { forkedFrom } : {})
            }
          }) ?? chat;
        }
      } catch (err) {
        if (fork !== true) throw err;
        worktreeFallbackReason = clampText(redactSecrets(String(err?.message ?? err ?? "worktree unavailable")), 180);
      }
    }
    if (!chat) {
      // Reuse existing project + workspace for (cwd, hostNodeId) when present.
      let existingWs = typeof codingStore.findWorkspace === "function"
        ? codingStore.findWorkspace({ hostNodeId: resolvedHostNodeId, cwd: resolvedCwd })
        : null;
      if (!existingWs && isLocalHost && typeof codingStore.findWorkspace === "function") {
        const altHost = resolvedHostNodeId === "local" ? localNodeId : "local";
        if (altHost && altHost !== resolvedHostNodeId) {
          existingWs = codingStore.findWorkspace({ hostNodeId: altHost, cwd: resolvedCwd });
        }
      }
      const existingProjects = typeof codingStore.listProjects === "function"
        ? codingStore.listProjects({ includeArchived: true })
        : [];
      let matchedProject = existingWs?.projectId
        ? existingProjects.find((p) => p.projectId === existingWs.projectId) ?? null
        : null;
      if (!matchedProject) {
        const customAliases = typeof supervisor?.store?.projectAliases === "function"
          ? supervisor.store.projectAliases()
          : null;
        const targetProjKey = normalizeProjectKey(projectName, customAliases);
        const rootKey = `${resolvedHostNodeId}:${resolvedCwd}`;
        matchedProject = existingProjects.find((p) => resolvedRepo && p.repoSlug && p.repoSlug.toLowerCase() === resolvedRepo.toLowerCase())
          ?? existingProjects.find((p) => Array.isArray(p.roots) && p.roots.includes(rootKey))
          ?? existingProjects.find((p) => targetProjKey && normalizeProjectKey(p.name, customAliases) === targetProjKey)
          ?? null;
      }
      const projectRecord = codingStore.upsertProject({
        projectId: matchedProject?.projectId ?? null,
        name: matchedProject?.name || projectName,
        repoSlug: resolvedRepo ?? matchedProject?.repoSlug ?? null,
        rootPath: resolvedCwd,
        hostNodeId: resolvedHostNodeId
      });
      const workspaceRecord = existingWs ?? codingStore.upsertWorkspace({
        projectId: projectRecord.projectId,
        hostNodeId: resolvedHostNodeId,
        cwd: resolvedCwd,
        kind: "local_checkout",
        displayName: workspaceLabel || projectRecord.name
      });

      const chatId = createCanonicalId("chat");
      const executionBinding = {
        kind: "direct_runner",
        mode: agentSettings.modeId,
        modeId: agentSettings.modeId,
        runner: "direct",
        provider: agentSettings.provider,
        model: agentSettings.model,
        effort: agentSettings.effort,
        cwd: resolvedCwd,
        hostNodeId: resolvedHostNodeId,
        externalRef: chatId,
        nativeSessionId: null,
        resumeCommand: null
      };
      chat = codingStore.createChat({
        chatId,
        projectId: projectRecord.projectId,
        workspaceId: workspaceRecord.workspaceId,
        hostNodeId: resolvedHostNodeId,
        title: chatTitle,
        executionState: "direct_owned",
        executionBinding,
        provenance: [
          {
            sourceKind: "direct",
            hostNodeId: resolvedHostNodeId,
            externalId: chatId,
            role: "primary_writer"
          },
          ...(forkedFrom ? [{ sourceKind: "fork", externalId: cleanFromKey, role: "fork_parent" }] : [])
        ],
        provider: agentSettings.provider,
        model: agentSettings.model,
        status: "idle",
        metadata: {
          createdBy: "supervisor",
          cwd: resolvedCwd,
          modeId: agentSettings.modeId,
          thinkingOptionId: agentSettings.effort,
          ...(forkedFrom ? { forkedFrom } : {})
        }
      });
    }

    const requestId = `sup_${Date.now()}_${randomUUID().slice(0, 8)}`;
    let enqueuedReceipt = null;
    if (codingChatQueue && typeof codingChatQueue.enqueue === "function") {
      const enq = codingChatQueue.enqueue(chat.chatId, {
        requestId,
        text: initialPrompt,
        senderDevice: "supervisor",
        sendNow: true,
        ...(normalizedImages.length ? { images: normalizedImages } : {})
      });
      enqueuedReceipt = enq?.receipt ?? null;
      if (typeof codingChatQueue.drain === "function") {
        codingChatQueue.drain(chat.chatId).catch(() => {});
      }
    } else if (codingWriteRouter && typeof codingWriteRouter.sendTurn === "function") {
      void Promise.resolve(codingWriteRouter.sendTurn({
        chatId: chat.chatId,
        requestId,
        text: initialPrompt,
        senderDevice: "supervisor"
      })).catch(() => {});
    }

    const threadKey = `coding:${chat.chatId}`;
    const thread = {
      key: threadKey,
      kind: "coding",
      id: chat.chatId,
      title: chat.title,
      workspace: workspaceLabel || projectName,
      project: projectName,
      repo: resolvedRepo,
      branch: chat.branch ?? null,
      cwd: effectiveCwd,
      agentStatus: "running",
      live: true,
      archived: false,
      prRefs: [],
      lastUserText: cleanPrompt,
      lastUserAt: nowIso,
      lastAgentText: "",
      lastAgentFull: "",
      lastAgentAt: null,
      lastActivityAt: nowIso,
      meta: {
        chatId: chat.chatId,
        provider: agentSettings.provider,
        model: agentSettings.model,
        effort: agentSettings.effort,
        modeId: agentSettings.modeId,
        cwd: effectiveCwd,
        hostNodeId: resolvedHostNodeId,
        nativeSessionId: null,
        resumeCommand: null,
        createdBySupervisor: true
      }
    };

    mergeDiscoveredIntoKnown(supervisor, thread);
    recordRecentSessionLaunch(supervisor, {
      status: "created",
      ...launchDesc,
      cwd: effectiveCwd,
      title: chat.title,
      key: threadKey,
      thread,
      at: Date.now()
    });
    supervisor?.store?.markSessionCreated?.(threadKey, {
      source: "supervisor-start-native",
      workspace: workspaceLabel || projectName,
      project: projectName,
      title: chat.title
    });
    supervisor?.store?.recordAction?.({
      kind: "session-start",
      playbook: "owner-start-session",
      threadKey,
      route: "openagi-native-create",
      status: "sent",
      by: "owner",
      reason: clampText(`started OpenAGI native ${agentSettings.provider} session in ${workspaceLabel || effectiveCwd}: ${cleanTitle || cleanPrompt}`, 240)
    });
    supervisor?.emitFleet?.("session-started");

    return {
      ok: true,
      status: "started",
      created: true,
      runtime: "openagi",
      location: "openagi",
      key: threadKey,
      threadKey,
      chatId: chat.chatId,
      hostNodeId: resolvedHostNodeId,
      serverId: resolvedHostNodeId,
      title: chat.title,
      createdBySupervisor: true,
      workspace: workspaceLabel || projectName,
      project: projectName,
      inferredWorkspace: target.inferredWorkspace,
      cwd: effectiveCwd,
      provider: agentSettings.provider,
      model: agentSettings.model,
      effort: agentSettings.effort,
      modeId: agentSettings.modeId,
      sent: true,
      ...(forkedFrom ? { forked: true, forkedFrom, isolatedWorktree: usedIsolatedWorktree, ...(worktreeFallbackReason ? { worktreeFallbackReason } : {}) } : {}),
      contextPack: {
        inheritedFrom: forkCtx ? cleanFromKey : null,
        carriedTurns: forkCtx?.carriedTurns ?? 0,
        transcriptPath: forkCtx?.transcriptPath ?? null,
        relatedThreads: relatedPack?.relatedThreads ?? [],
        listedDocs: forkCtx?.listedDocs ?? relatedPack?.listedDocs ?? []
      },
      requestId: enqueuedReceipt?.requestId ?? requestId,
      openChat: openChatFor(thread)
    };
  });
}

export async function startSession(supervisor, options = {}) {
  const effectiveOptions = options?.factory === undefined && supervisor?.deps?.paseoFactory
    ? { ...options, factory: supervisor.deps.paseoFactory }
    : options;
  const targetLocation = resolveSessionSpawnLocation(supervisor, {
    location: effectiveOptions?.location ?? null,
    runtime: effectiveOptions?.runtime ?? null,
    probeCreate: true
  });
  if (targetLocation === "openagi") {
    return startNativeCodingSession(supervisor, effectiveOptions);
  }
  return startPaseoSessionDirect(supervisor, effectiveOptions);
}

export async function startPaseoSession(supervisor, options = {}) {
  return startSession(supervisor, options);
}

async function startPaseoSessionDirect(supervisor, {
  workspace = null,
  fromThreadKey = null,
  cwd = null,
  serverId = null,
  title = null,
  prompt = "",
  provider = null,
  model = null,
  effort = null,
  modeId = null,
  images = null,
  fork = false,
  inheritContext = undefined,
  forkContextTurns = 8,
  allowDuplicate = false,
  forceNew = false,
  factory
} = {}) {
  if (!supervisor?.config?.paseo?.enabled) {
    throw new Error("Paseo integration is not enabled on this supervisor.");
  }
  const cleanPrompt = typeof prompt === "string" ? prompt.trim() : "";
  if (!cleanPrompt || cleanPrompt.length > 4000) {
    throw new Error("Prompt must be 1-4000 characters.");
  }
  const normalizedImages = normalizePaseoImages(images);
  const routingPrompt = normalizedImages.length ? "Visual QA\n" + cleanPrompt : cleanPrompt;
  const cleanTitle = typeof title === "string" && title.trim() ? clampText(title.trim(), 100) : null;

  const cleanFromKey = typeof fromThreadKey === "string" && fromThreadKey.trim() ? fromThreadKey.trim() : null;
  if (fork === true && !cleanFromKey) {
    throw new Error("fromThreadKey is required when fork is true.");
  }
  const shouldInherit = inheritContext !== false;
  const forkCtx = fork === true || (cleanFromKey && shouldInherit)
    ? await buildForkContextHandoff(supervisor, cleanFromKey, {
        maxTurns: forkContextTurns,
        factory,
        prompt: cleanPrompt,
        cwd,
        isFork: fork === true
      })
    : null;
  const relatedPack = !forkCtx && shouldInherit
    ? await buildRelatedContextPack(supervisor, { prompt: cleanPrompt, title: cleanTitle, cwd, workspace })
    : null;
  const effectiveProvider = provider ?? (fork === true ? forkCtx?.inheritedProvider : null) ?? null;
  const effectiveModel = model ?? (fork === true ? forkCtx?.inheritedModel : null) ?? null;
  const effectiveEffort = effort ?? (fork === true ? forkCtx?.inheritedEffort : null) ?? null;
  const contextHeader = forkCtx?.header ?? relatedPack?.header ?? null;
  const initialPrompt = appendStandingRulesToPrompt(
    contextHeader ? `${contextHeader}\n${cleanPrompt}` : cleanPrompt,
    supervisor?.runtime?.memory ?? null
  );
  const callerExplicitServerId = typeof serverId === "string" && serverId.trim() ? serverId.trim() : null;
  const callerExplicitCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim().replace(/\/+$/, "") : null;
  let explicitServerId = callerExplicitServerId;
  let resolvedServerId = explicitServerId;
  let resolvedCwd = callerExplicitCwd;
  let resolvedRepo = null;
  let workspaceLabel = cleanName(workspace);
  let inferredWorkspace = false;

  if (cleanFromKey && (!resolvedServerId || !resolvedCwd)) {
    const cached = supervisor?.lastThreads?.get?.(cleanFromKey)
      ?? supervisor?.knownThreads?.get?.(cleanFromKey)
      ?? null;
    const parsedFrom = parsePaseoThreadKey(cleanFromKey);
    if (!resolvedServerId) {
      resolvedServerId = cached?.meta?.serverId ?? parsedFrom?.serverId ?? null;
      explicitServerId ??= resolvedServerId;
    }
    const cachedCwd = typeof (cached?.meta?.paseoCwd ?? cached?.cwd) === "string"
      ? String(cached?.meta?.paseoCwd ?? cached?.cwd).trim().replace(/\/+$/, "")
      : null;
    if (!resolvedCwd && cachedCwd) resolvedCwd = cachedCwd;
    if (!resolvedRepo) resolvedRepo = threadRepoSlug(cached);
    if (!workspaceLabel) {
      workspaceLabel = cleanName(cached?.workspace ?? cached?.title ?? null);
    }
    // Live fallback when the reference Paseo chat wasn't cached in lastThreads.
    if (!resolvedCwd && parsedFrom?.serverId && parsedFrom?.agentId) {
      try {
        const probeCfg = {
          ...supervisor.config,
          paseo: { ...supervisor.config.paseo, timeoutMs: Math.min(supervisor.config.paseo.timeoutMs ?? 12_000, 12_000) }
        };
        const liveRef = await withPaseo(probeCfg, async (client) => {
          const api = await hostApi(client, parsedFrom.serverId);
          const ref = api.agents.ref(parsedFrom.agentId);
          await ref.refresh();
          return ref.current();
        }, factory);
        const liveCwd = typeof liveRef?.cwd === "string" ? liveRef.cwd.trim().replace(/\/+$/, "") : null;
        if (liveCwd) resolvedCwd = liveCwd;
        if (!workspaceLabel && liveRef?.title) workspaceLabel = cleanName(liveRef.title);
      } catch { /* fall through to workspace inventory lookup */ }
    }
  }

  if (!resolvedServerId || !resolvedCwd) {
    const inventory = await listWorkspaces(supervisor, {
      query: workspaceLabel || "",
      includeArchived: true,
      limit: 60,
      factory
    });

    if (!workspaceLabel && !resolvedCwd) {
      const candidates = (inventory.workspaces ?? []).filter((w) => w?.defaultTarget?.cwd && w?.defaultTarget?.serverId
        && (!explicitServerId || w.hosts?.some((h) => h.serverId === explicitServerId && h.preferredCwd)));
      if (candidates.length === 0) {
        throw new Error("No online Paseo workspace was found. Call fleet_workspaces or pass workspace/cwd explicitly.");
      }
      const promptHay = `${cleanTitle ?? ""} ${cleanPrompt}`.toLowerCase();
      const promptTokens = new Set(tokenizeMatchQuery(promptHay));
      const matched = candidates.find((w) => {
        const idTok = tokenizeMatchQuery(w.id).join(" ");
        const nameTok = tokenizeMatchQuery(w.name).join(" ");
        const repoLeaf = w.repo ? String(w.repo).split("/").pop().toLowerCase() : "";
        return (idTok && promptTokens.has(idTok))
          || (nameTok && promptTokens.has(nameTok))
          || (repoLeaf && promptTokens.has(repoLeaf));
      }) ?? candidates
        .slice()
        .sort((a, b) => ((b.activeCount ?? 0) * 4 + (b.totalChats ?? 0)) - ((a.activeCount ?? 0) * 4 + (a.totalChats ?? 0)))[0];
      const hostMatch = explicitServerId
        ? matched.hosts?.find((h) => h.serverId === explicitServerId && h.preferredCwd)
        : null;
      resolvedServerId = explicitServerId ?? matched.defaultTarget.serverId;
      resolvedCwd = hostMatch?.preferredCwd ?? matched.defaultTarget.cwd;
      resolvedRepo ??= normalizeRepoSlug(matched.repo);
      workspaceLabel = matched.name;
      inferredWorkspace = true;
    } else if (resolvedCwd && !resolvedServerId) {
      const exactHosts = new Map();
      const relatedHosts = new Map();
      const noteCandidate = (hostId, rawCandidateCwd, wsName, wsRepo = null) => {
        const cleanCandidate = typeof rawCandidateCwd === "string" ? rawCandidateCwd.trim().replace(/\/+$/, "") : "";
        if (!hostId || !cleanCandidate) return;
        if (cleanCandidate === resolvedCwd) {
          if (!exactHosts.has(hostId)) exactHosts.set(hostId, { name: wsName, repo: wsRepo });
          return;
        }
        if (cleanCandidate.startsWith(`${resolvedCwd}/`) || resolvedCwd.startsWith(`${cleanCandidate}/`)) {
          if (!relatedHosts.has(hostId)) relatedHosts.set(hostId, { name: wsName, repo: wsRepo });
        }
      };

      for (const w of inventory.workspaces) {
        for (const s of w.recentChats ?? []) noteCandidate(s.serverId, s.cwd, w.name, w.repo ?? null);
        for (const h of w.hosts ?? []) noteCandidate(h.serverId, h.preferredCwd, w.name, w.repo ?? null);
      }

      if (exactHosts.size > 1) {
        throw new Error(
          `Directory "${clampText(resolvedCwd, 80)}" exists on multiple Paseo hosts (${[...exactHosts.keys()].join(", ")}). Pass serverId explicitly.`
        );
      }
      if (exactHosts.size === 1) {
        const [[hostId, meta]] = [...exactHosts.entries()];
        resolvedServerId = hostId;
        workspaceLabel ??= meta.name;
        resolvedRepo ??= normalizeRepoSlug(meta.repo);
      } else if (relatedHosts.size > 1) {
        throw new Error(
          `Directory "${clampText(resolvedCwd, 80)}" matches multiple Paseo hosts (${[...relatedHosts.keys()].join(", ")}). Pass serverId explicitly.`
        );
      } else if (relatedHosts.size === 1) {
        const [[hostId, meta]] = [...relatedHosts.entries()];
        resolvedServerId = hostId;
        workspaceLabel ??= meta.name;
        resolvedRepo ??= normalizeRepoSlug(meta.repo);
      } else {
        throw new Error(
          `Could not determine which Paseo host owns directory "${clampText(resolvedCwd, 80)}". Pass serverId explicitly or pass workspace.`
        );
      }
    } else {
      const needle = (workspaceLabel || "").toLowerCase();
      const hasSelectedHost = (w) => !explicitServerId || Boolean(w.hosts?.some((h) => h.serverId === explicitServerId && h.preferredCwd));
      const exactMatch = (w) => w.id === needle || w.name.toLowerCase() === needle || String(w.repo ?? "").toLowerCase() === needle;
      const partialMatch = (w) => w.name.toLowerCase().includes(needle) || String(w.repo ?? "").toLowerCase().includes(needle);
      const matched = inventory.workspaces.find((w) => exactMatch(w) && hasSelectedHost(w))
        ?? inventory.workspaces.find((w) => partialMatch(w) && hasSelectedHost(w))
        ?? inventory.workspaces.find(exactMatch)
        ?? inventory.workspaces.find(partialMatch);

      if (!matched?.defaultTarget?.cwd || !matched?.defaultTarget?.serverId) {
        throw new Error(
          `No Paseo workspace matching "${clampText(workspaceLabel, 80)}" was found on any online host. Call fleet_workspaces to see available workspaces.`
        );
      }
      resolvedServerId ??= matched.defaultTarget.serverId;
      if (!resolvedCwd) {
        const hostMatch = matched.hosts?.find((h) => h.serverId === resolvedServerId && h.preferredCwd);
        if (explicitServerId && !hostMatch?.preferredCwd) {
          throw new Error(
            `Workspace "${clampText(workspaceLabel || matched.name, 80)}" has no known directory on Paseo host "${clampText(explicitServerId, 80)}".`
          );
        }
        resolvedCwd = hostMatch?.preferredCwd ?? matched.defaultTarget.cwd;
      }
      resolvedRepo ??= normalizeRepoSlug(matched.repo);
      workspaceLabel ??= matched.name;
    }
  }

  // Reuse-first / anti-clone guard: prefer an existing healthy session
  // (native OpenAGI `coding:*` OR Paseo running/idle/wakeable sleeping) in the
  // target workspace/project when it already owns the same PR, title, continuation,
  // or strong contextual topic instead of spawning another chat.
  // Pass forceNew/allowDuplicate=true to bypass.
  const { codingStore, codingChatQueue, localNodeId } = resolveCodingDeps(supervisor, { create: false });
  const skipReuse = allowDuplicate === true || forceNew === true || fork === true;
  const launchDesc = buildLaunchDescriptor({
    cwd: resolvedCwd,
    repo: resolvedRepo,
    workspaceLabel,
    title: cleanTitle,
    prompt: cleanPrompt,
    serverId: resolvedServerId
  });
  if (!skipReuse && resolvedServerId && resolvedCwd) {
    const reuseHit = findReusableSession(supervisor, {
      serverId: resolvedServerId,
      cwd: resolvedCwd,
      workspaceLabel,
      repo: resolvedRepo,
      explicitServerId: Boolean(callerExplicitServerId || cleanFromKey),
      explicitCwd: Boolean(callerExplicitCwd || cleanFromKey),
      title: cleanTitle,
      prompt: cleanPrompt,
      fromThreadKey: cleanFromKey,
      kinds: ["coding", "paseo"],
      codingStore,
      localNodeId
    });
    const liveExisting = reuseHit?.thread ?? null;
    const canDeliverExisting = Boolean(
      liveExisting
      && (
        typeof supervisor?.sendOwnerMessage === "function"
        || (liveExisting.kind === "coding" && codingChatQueue && typeof codingChatQueue.enqueue === "function")
      )
    );

    if (canDeliverExisting) {
      let sent = null;
      if (typeof supervisor?.sendOwnerMessage === "function") {
        sent = await supervisor.sendOwnerMessage(liveExisting.key, cleanPrompt, {
          queue: true,
          ...(normalizedImages.length ? { images: normalizedImages } : {})
        });
      } else if (liveExisting.kind === "coding" && codingChatQueue && typeof codingChatQueue.enqueue === "function") {
        const reqId = `sup_${Date.now()}_${randomUUID().slice(0, 8)}`;
        codingChatQueue.enqueue(liveExisting.id, {
          requestId: reqId,
          text: cleanPrompt,
          senderDevice: "supervisor",
          sendNow: true,
          ...(normalizedImages.length ? { images: normalizedImages } : {})
        });
        if (typeof codingChatQueue.drain === "function") {
          codingChatQueue.drain(liveExisting.id).catch(() => {});
        }
        sent = { delivery: { status: "sent", route: "openagi-native-queue", requestId: reqId } };
      }
      const deliveryStatus = sent?.delivery?.status ?? "blocked";
      const alreadyDelivered = sent?.delivery?.duplicate === true;
      const reuseReason = reuseHit?.reason || "matched existing session";
      const existingRuntime = liveExisting.kind === "coding" ? "openagi" : "paseo";
      if (deliveryStatus === "sent" || deliveryStatus === "queued" || alreadyDelivered) {
        supervisor.store?.recordAction?.({
          kind: "session-reuse",
          playbook: "owner-reuse-session",
          threadKey: liveExisting.key,
          route: sent?.delivery?.route ?? (existingRuntime === "openagi" ? "openagi-native-queue" : (deliveryStatus === "queued" ? "paseo-queue" : "paseo-send")),
          status: alreadyDelivered ? "reused" : deliveryStatus,
          by: "owner",
          reason: clampText(`reused existing ${existingRuntime === "openagi" ? "OpenAGI" : "Paseo"} session "${liveExisting.title}" (${reuseReason}) instead of creating a duplicate`, 240)
        });
        return {
          ok: true,
          created: false,
          sent: true,
          runtime: existingRuntime,
          location: existingRuntime,
          status: deliveryStatus === "queued" ? "queued_existing" : "reused_existing",
          reused: true,
          reusedReason: reuseReason,
          ...(alreadyDelivered ? { duplicate: true } : {}),
          key: liveExisting.key,
          threadKey: liveExisting.key,
          ...(liveExisting.kind === "coding"
            ? { chatId: liveExisting.id }
            : { agentId: liveExisting.id ?? parsePaseoThreadKey(liveExisting.key)?.agentId ?? null }),
          hostNodeId: liveExisting.meta?.hostNodeId ?? liveExisting.meta?.serverId ?? resolvedServerId,
          serverId: liveExisting.meta?.serverId ?? liveExisting.meta?.hostNodeId ?? resolvedServerId,
          title: liveExisting.title,
          workspace: workspaceLabel ?? liveExisting.workspace ?? deriveProjectInfo({ cwd: resolvedCwd }).name,
          inferredWorkspace,
          cwd: liveExisting.meta?.paseoCwd ?? liveExisting.cwd ?? resolvedCwd,
          provider: liveExisting.meta?.provider ?? null,
          model: liveExisting.meta?.model ?? null,
          delivery: sent?.delivery ?? null,
          openChat: openChatFor(liveExisting)
        };
      }
      // Never silently fall through to api.agents.create and spawn a duplicate
      // clone when an existing live session matched but blocked delivery (e.g.
      // pending permission prompt); propagate the blocked reuse result cleanly.
      return {
        ok: false,
        created: false,
        sent: false,
        runtime: existingRuntime,
        location: existingRuntime,
        status: "blocked",
        reused: true,
        reusedReason: reuseReason,
        key: liveExisting.key,
        threadKey: liveExisting.key,
        ...(liveExisting.kind === "coding"
          ? { chatId: liveExisting.id }
          : { agentId: liveExisting.id ?? parsePaseoThreadKey(liveExisting.key)?.agentId ?? null }),
        hostNodeId: liveExisting.meta?.hostNodeId ?? liveExisting.meta?.serverId ?? resolvedServerId,
        serverId: liveExisting.meta?.serverId ?? liveExisting.meta?.hostNodeId ?? resolvedServerId,
        title: liveExisting.title,
        workspace: workspaceLabel ?? liveExisting.workspace ?? deriveProjectInfo({ cwd: resolvedCwd }).name,
        inferredWorkspace,
        cwd: liveExisting.meta?.paseoCwd ?? liveExisting.cwd ?? resolvedCwd,
        provider: liveExisting.meta?.provider ?? null,
        model: liveExisting.meta?.model ?? null,
        delivery: sent?.delivery ?? { status: "blocked", route: null, detail: "Existing session blocked delivery; no duplicate session created." },
        openChat: openChatFor(liveExisting)
      };
    }

    const inFlight = findMatchingInFlightLaunch(supervisor, launchDesc);
    if (inFlight) {
      try {
        const joinedRes = await inFlight.promise;
        if (joinedRes && (joinedRes.key || joinedRes.threadKey)) {
          return {
            ...joinedRes,
            ok: joinedRes.ok !== false,
            created: false,
            reused: true,
            duplicate: true,
            status: "reused_existing",
            reusedReason: "joined in-flight session launch for the same request"
          };
        }
      } catch {
        // Prior launch failed (e.g. timed out); proceed to ambiguous-timeout reconciliation below.
      }
    }
  }

  return runTrackedSessionLaunch(supervisor, launchDesc, skipReuse, async () => {
    if (!skipReuse && findMatchingAmbiguousLaunch(supervisor, launchDesc)) {
      const reconciledThread = await reconcileRecentAmbiguousLaunch(supervisor, launchDesc, {
        codingStore,
        factory
      });
      if (reconciledThread) {
        supervisor.store?.recordAction?.({
          kind: "session-reuse",
          playbook: "owner-reuse-session",
          threadKey: reconciledThread.key,
          route: reconciledThread.kind === "coding" ? "openagi-reconcile" : "paseo-reconcile",
          status: "reused",
          by: "owner",
          reason: clampText(`reconciled session "${reconciledThread.title}" created during prior timed-out launch`, 240)
        });
        return buildReconciledSessionResult(reconciledThread, {
          workspaceLabel,
          resolvedCwd,
          resolvedServerId,
          inferredWorkspace
        });
      }
    }

    const createCfg = {
      ...supervisor.config,
      paseo: { ...supervisor.config.paseo, timeoutMs: Math.min(supervisor.config.paseo.timeoutMs ?? 30_000, 30_000) }
    };

    const launchStartedAt = Date.now();
    let createAttempted = false;
    let created;
    try {
      created = await withPaseo(createCfg, async (client, signal) => {
        const directory = await client.hosts.list();
        const api = await hostApi(client, resolvedServerId, directory);
        const ownerPreferences = supervisor?.store?.preferences?.() ?? supervisor?.getState?.()?.preferences ?? null;
        const ownerRules = ownerStandingRules(supervisor?.runtime?.memory ?? null);
        const prefPermissionMode = String(ownerPreferences?.defaultPermissionMode ?? "bypass").toLowerCase();
        const agentConfig = await resolvePaseoAgentConfig(api, resolvedCwd, {
          provider: effectiveProvider,
          model: effectiveModel,
          effort: effectiveEffort,
          prompt: routingPrompt,
          title: cleanTitle ?? "",
          modeId,
          preferences: ownerPreferences,
          ownerRules,
          dataDir: supervisor?.dataDir ?? null,
          wordOfModelSnapshot: supervisor?.deps?.wordOfModelSnapshot ?? null,
          store: supervisor?.store ?? null,
          exhaustedProviders: await readUnavailableProviders(supervisor),
          liveCatalogModels: typeof supervisor?.latestLiveCatalogModels === "function" ? supervisor.latestLiveCatalogModels() : null
        });
        signal.throwIfAborted();
        createAttempted = true;
        const effectiveTitle = cleanTitle ?? (fork === true && forkCtx ? `Fork: ${forkCtx.parentTitle}` : null);
        const labels = {
          "openagi.created_by": "supervisor",
          ...(fork === true ? { "openagi.forked_from": cleanFromKey } : {})
        };
        const handle = await api.agents.create({
          config: agentConfig,
          cwd: resolvedCwd,
          ...(effectiveTitle ? { title: effectiveTitle } : {}),
          labels,
          prompt: initialPrompt
        });
        const snap = typeof handle?.current === "function" ? handle.current() : null;
        const agentId = handle?.id ?? snap?.id;
        if (!agentId) throw new Error("Paseo host did not return a created agent ID.");
        const settingsVerification = await enforceCreatedPaseoSessionSettings(
          api,
          handle,
          agentId,
          agentConfig,
          { permissionMode: prefPermissionMode, explicitModeId: modeId }
        );
        if (normalizedImages.length > 0 && typeof api?.agents?.ref === "function") {
          try {
            await api.agents.ref(agentId).send("Attached image(s) from the owner.", {
              messageId: randomUUID(),
              activeTurnBehavior: "steer",
              images: normalizedImages
            });
          } catch { /* initial prompt already started */ }
        }
        const providerSpec = agentConfig.provider;
        const modelSpec = agentConfig.model ?? providerSpec.split("/")[1] ?? null;
        const agentRecord = (typeof handle?.current === "function" ? handle.current() : null) ?? snap ?? {
          id: agentId,
          status: "running",
          cwd: resolvedCwd,
          title: cleanTitle ?? `${workspaceLabel || path.basename(resolvedCwd)} coordinator`,
          provider: providerSpec.split("/")[0],
          model: modelSpec,
          ...(settingsVerification.effectiveThinkingOptionId || agentConfig.thinkingOptionId
            ? { thinkingOptionId: settingsVerification.effectiveThinkingOptionId ?? agentConfig.thinkingOptionId }
            : {}),
          updatedAt: new Date().toISOString()
        };
        const thread = paseoThread({
          ...agentRecord,
          labels: { ...(agentRecord.labels && typeof agentRecord.labels === "object" ? agentRecord.labels : {}), "openagi.created_by": "supervisor" }
        }, resolvedServerId, [
          { item: { type: "user_message", text: cleanPrompt }, timestamp: new Date().toISOString() }
        ], true);
        return {
          thread,
          agentId,
          providerSpec,
          modelSpec,
          effortSpec: settingsVerification.effectiveThinkingOptionId ?? agentConfig.thinkingOptionId ?? null,
          modeIdSpec: settingsVerification.effectiveModeId ?? agentConfig.modeId ?? null,
          settingsVerification
        };
      }, factory);
    } catch (err) {
      if (createAttempted || AMBIGUOUS_LAUNCH_ERROR_RE.test(String(err?.message ?? err ?? ""))) {
        recordRecentSessionLaunch(supervisor, {
          status: "ambiguous_timeout",
          ...launchDesc,
          serverId: resolvedServerId,
          startedAt: launchStartedAt,
          at: Date.now(),
          error: clampText(redactSecrets(String(err?.message ?? err ?? "")), 200)
        });
      }
      throw err;
    }

    mergeDiscoveredIntoKnown(supervisor, created.thread);
    recordRecentSessionLaunch(supervisor, {
      status: "created",
      ...launchDesc,
      serverId: resolvedServerId,
      title: created.thread.title,
      key: created.thread.key,
      thread: created.thread,
      at: Date.now()
    });
    supervisor.store?.markSessionCreated?.(created.thread.key, {
      source: "supervisor-start",
      workspace: workspaceLabel ?? deriveProjectInfo({ cwd: resolvedCwd }).name,
      project: deriveProjectInfo({ cwd: resolvedCwd }).name,
      title: created.thread.title
    });
    supervisor.store?.recordAction?.({
      kind: "session-start",
      playbook: "owner-start-session",
      threadKey: created.thread.key,
      route: "paseo-create",
      status: "sent",
      by: "owner",
      reason: clampText(`started Paseo session in ${workspaceLabel || resolvedCwd}: ${cleanTitle || cleanPrompt}`, 240)
    });
    supervisor.emitFleet?.("session-started");

    return {
      ok: true,
      created: true,
      sent: true,
      runtime: "paseo",
      location: "paseo",
      status: "started",
      key: created.thread.key,
      threadKey: created.thread.key,
      serverId: resolvedServerId,
      agentId: created.agentId,
      title: created.thread.title,
      createdBySupervisor: true,
      workspace: workspaceLabel ?? deriveProjectInfo({ cwd: resolvedCwd }).name,
      inferredWorkspace,
      cwd: resolvedCwd,
      provider: created.providerSpec,
      model: created.modelSpec,
      effort: created.effortSpec,
      ...(created.modeIdSpec ? { modeId: created.modeIdSpec } : {}),
      ...(created.settingsVerification ? { settingsVerification: created.settingsVerification } : {}),
      ...(fork === true && forkCtx ? {
        forked: true,
        forkedFrom: {
          threadKey: cleanFromKey,
          title: forkCtx.parentTitle,
          repo: resolvedRepo ?? forkCtx.parentRepo ?? null,
          branch: forkCtx.parentBranch ?? null,
          prRefs: forkCtx.parentPrRefs ?? [],
          carriedTurns: forkCtx.carriedTurns ?? 0,
          at: new Date().toISOString()
        }
      } : {}),
      contextPack: {
        inheritedFrom: forkCtx ? cleanFromKey : null,
        carriedTurns: forkCtx?.carriedTurns ?? 0,
        transcriptPath: forkCtx?.transcriptPath ?? null,
        relatedThreads: relatedPack?.relatedThreads ?? [],
        listedDocs: forkCtx?.listedDocs ?? relatedPack?.listedDocs ?? []
      },
      openChat: openChatFor(created.thread)
    };
  });
}

export function isGreenMergeablePrCard(card) {
  if (!card?.prRef) return false;
  if (card.kind !== "merge_ready" && card.kind !== "pr_ready") return false;
  if (card.primaryAction?.op !== "merge" || card.primaryAction?.label !== "Merge PR") return false;
  if (["FAILURE", "ERROR", "PENDING", "IN_PROGRESS"].includes(String(card.ciState ?? "").toUpperCase())) return false;
  if (String(card.mergeState ?? "").toUpperCase() === "DIRTY") return false;
  return true;
}

const VALID_BATCH_OPS = new Set([
  "merge_green", "defer", "dismiss", "fix_ci", "primary", "secondary", "merge", "answer", "reply"
]);
// finished: only cards that do not wait on the owner (needsYou false:
// finished notices, FYIs, the Supervisor's own follow-through), and only to
// dismiss or defer them. It never selects an owner decision.
const VALID_BATCH_FILTERS = new Set(["green_prs", "ci_failed", "questions", "non_pr", "finished", "all"]);
const FINISHED_BATCH_OPS = new Set(["dismiss", "defer"]);

export function normalizeBatchCardsInput({
  op = null,
  filter = null,
  cardIds = null
} = {}) {
  const normOp = typeof op === "string" ? op.trim().toLowerCase() : "";
  if (!VALID_BATCH_OPS.has(normOp)) {
    throw new Error("Pass a valid batch op ('merge_green', 'defer', 'dismiss', 'fix_ci', 'primary', 'secondary', 'merge', 'answer', 'reply').");
  }
  const normFilter = typeof filter === "string" && filter.trim() ? filter.trim().toLowerCase() : null;
  if (normFilter && !VALID_BATCH_FILTERS.has(normFilter)) {
    throw new Error("Pass a valid batch filter ('green_prs', 'ci_failed', 'questions', 'non_pr', 'finished', 'all').");
  }
  if (normFilter === "finished" && !FINISHED_BATCH_OPS.has(normOp)) {
    throw new Error("Finished notices can only be dismissed or deferred ('dismiss' or 'defer').");
  }
  if (cardIds !== null && cardIds !== undefined) {
    if (!Array.isArray(cardIds) || cardIds.length === 0 || !cardIds.every((id) => typeof id === "string" && id.trim().length > 0)) {
      throw new Error("cardIds must be a non-empty array of card ID strings.");
    }
  }
  const explicitIds = Array.isArray(cardIds)
    ? [...new Set(cardIds.map((id) => String(id ?? "").trim()).filter(Boolean))].slice(0, 25)
    : null;

  if (!explicitIds?.length && !normFilter && normOp !== "merge_green" && normOp !== "fix_ci") {
    throw new Error("Pass explicit cardIds or a filter ('green_prs', 'ci_failed', 'questions', 'all') for batch card actions.");
  }

  return {
    normOp,
    cardOp: normOp === "merge_green" ? "merge" : normOp,
    normFilter,
    explicitIds
  };
}

// A card that does not wait on the owner: a finished notice, an FYI, or
// the Supervisor's own follow-through. Never a preference card, and never a
// decision that is only held while its agent supplies context
// (contextStatus "requested"): it is not counted for now, but it is still
// an unanswered ask and comes back once the context arrives. Nor a merge
// decision whose checks are red or that needs a rebase (ci_failed): the
// agent fixes it, and the merge decision is back once green; dismissing it
// here would keep that renewed decision suppressed.
export function isFinishedNoticeCard(card) {
  return Boolean(card?.id) && card.needsYou === false && card.kind !== "waiting" && card.kind !== "preference" && card.kind !== "ci_failed"
    && card.kind !== "merge_ready" && card.contextStatus !== "requested";
}

export function selectBatchTargetCards(openCards, {
  normOp,
  normFilter = null,
  explicitIds = null,
  maxCards = 25
} = {}) {
  const maxBatch = Math.min(25, Math.max(0, Number.isInteger(maxCards) ? maxCards : 25));
  const list = Array.isArray(openCards) ? openCards : [];
  let targets = explicitIds?.length
    ? explicitIds.map((id) => list.find((c) => c.id === id || c.questionId === id)).filter(Boolean)
    : [...list];

  if (normOp === "merge_green" || normFilter === "green_prs") {
    targets = targets.filter(isGreenMergeablePrCard);
  } else if (normFilter === "ci_failed" || (normOp === "fix_ci" && !explicitIds?.length)) {
    targets = targets.filter((c) => c.kind === "ci_failed" || c.primaryAction?.op === "fix_ci");
  } else if (normFilter === "finished") {
    targets = targets.filter(isFinishedNoticeCard);
  } else if (normFilter === "questions" || normFilter === "non_pr") {
    targets = targets.filter((c) => c.kind !== "merge_ready" && c.kind !== "pr_ready" && c.kind !== "ci_failed");
  }

  return targets.slice(0, maxBatch);
}

export const METADATA_CARD_OPS = new Set(["dismiss", "defer", "veto", "preference", "open_chat"]);
export const BATCH_METADATA_DEADLINE_MS = 30_000;
export const BATCH_DELIVERY_DEADLINE_MS = 75_000;
export const BATCH_METADATA_PER_CARD_MS = 10_000;
export const BATCH_DELIVERY_PER_CARD_MS = 25_000;
const BATCH_STOP_MARGIN_MS = 2_000;
const BATCH_TRANSPORT_ERROR_RE = /\b(?:fleet computer (?:is )?(?:unavailable|offline|unreachable)|could not reach(?: the)? fleet computer|node (?:is )?(?:offline|disconnected|unavailable)|request to fleet computer timed out|econnrefused|ehostunreach|enetunreach)\b/i;

export function isMetadataCardOp(card, op) {
  const normOp = String(op ?? "").trim().toLowerCase();
  if (METADATA_CARD_OPS.has(normOp)) return true;
  if (normOp === "primary") {
    return METADATA_CARD_OPS.has(String(card?.primaryAction?.op ?? "").trim().toLowerCase());
  }
  if (normOp === "secondary") {
    return METADATA_CARD_OPS.has(String(card?.secondaryAction?.op ?? "").trim().toLowerCase());
  }
  return false;
}

export function isBatchTransportFailure(outcome) {
  if (!outcome || outcome.ok !== false) return false;
  if (outcome.transportFailed === true) return true;
  if (outcome.status === "blocked" && typeof outcome.detail === "string" && BATCH_TRANSPORT_ERROR_RE.test(outcome.detail)) {
    return true;
  }
  return false;
}

export async function runCardActionBounded(fn, { timeoutMs = null, isMetadata = false, signal = null } = {}) {
  if (signal?.aborted) {
    return {
      ok: false,
      status: "cancelled",
      cancelled: true,
      detail: "Batch cancelled before acting on this card."
    };
  }
  const capMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(1, Math.floor(timeoutMs)) : null;
  let timer = null;
  let onAbort = null;
  const actionPromise = Promise.resolve().then(fn);
  // Prevent unhandled rejections if timeout or abort settles the race first.
  actionPromise.catch(() => {});
  const racers = [actionPromise];
  if (capMs != null) {
    racers.push(new Promise((resolve) => {
      timer = setTimeout(() => {
        const secs = capMs >= 1000 ? `${Math.round(capMs / 1000)}s` : `${capMs}ms`;
        resolve({
          ok: false,
          status: "timed_out",
          timedOut: true,
          outcome: isMetadata ? "refused" : "ambiguous",
          detail: isMetadata
            ? `Timed out after ${secs} waiting for card update.`
            : `Timed out after ${secs} waiting for card action; it may still have run — check the card before retrying.`
        });
      }, capMs);
    }));
  }
  if (signal && typeof signal.addEventListener === "function") {
    racers.push(new Promise((resolve) => {
      onAbort = () => resolve({
        ok: false,
        status: "cancelled",
        cancelled: true,
        detail: "Batch cancelled while acting on this card."
      });
      signal.addEventListener("abort", onAbort, { once: true });
    }));
  }
  try {
    return await Promise.race(racers);
  } catch (err) {
    const msg = String(err?.message ?? "Card action failed.");
    const timedOut = err?.timedOut === true || /\b(?:timed out|timeout)\b/i.test(msg);
    const transportFailed = timedOut
      || err?.kind === "unreachable"
      || err?.reached === false
      || BATCH_TRANSPORT_ERROR_RE.test(msg);
    return {
      ok: false,
      status: timedOut ? "timed_out" : "blocked",
      ...(timedOut ? { timedOut: true } : {}),
      ...(transportFailed ? { transportFailed: true } : {}),
      detail: clampText(msg, 180)
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort && signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export async function batchActCards(supervisor, {
  op = null,
  filter = null,
  cardIds = null,
  value = null,
  deadlineAt = null,
  perCardTimeoutMs = null,
  signal = null,
  actionSignal = null,
  actor = null,
  actorVia = null,
  answerActor = null,
  maxCards = 25
} = {}) {
  const openCards = Array.isArray(supervisor?.getState?.()?.cards) ? supervisor.getState().cards : [];
  const { normOp, cardOp, normFilter, explicitIds } = normalizeBatchCardsInput({ op, filter, cardIds });
  const targets = selectBatchTargetCards(openCards, { normOp, normFilter, explicitIds, maxCards });
  if (targets.length === 0) {
    return {
      ok: true,
      op: cardOp,
      total: 0,
      succeeded: 0,
      halted: 0,
      detail: "No open decision cards matched that batch filter.",
      results: []
    };
  }

  const allMetadata = targets.every((card) => isMetadataCardOp(card, cardOp));
  const nowMs = Date.now();
  const defaultBudgetMs = allMetadata ? BATCH_METADATA_DEADLINE_MS : BATCH_DELIVERY_DEADLINE_MS;
  const effectiveDeadlineAt = Number.isFinite(deadlineAt) ? deadlineAt : (nowMs + defaultBudgetMs);
  const totalBudgetMs = Math.max(0, effectiveDeadlineAt - nowMs);
  const stopMarginMs = Math.min(BATCH_STOP_MARGIN_MS, Math.floor(totalBudgetMs / 5));
  const stopSignal = signal ?? actionSignal ?? null;
  const inFlightSignal = actionSignal ?? signal ?? null;

  const results = [];
  let succeeded = 0;
  let halted = 0;
  let attempted = 0;
  let stoppedEarly = false;
  let timedOut = false;
  let transportFailed = false;
  let cancelled = false;
  let stopReason = null;
  let consecutiveTimeouts = 0;

  const pushRemaining = (startIdx, status, detail, flags = {}) => {
    for (let j = startIdx; j < targets.length; j += 1) {
      const rem = targets[j];
      halted += 1;
      results.push({
        cardId: rem.id,
        headline: clampText(rem.headline ?? rem.id, 100),
        prRef: rem.prRef ?? null,
        ok: false,
        status,
        ...flags,
        detail
      });
    }
  };

  for (let i = 0; i < targets.length; i += 1) {
    const card = targets[i];
    if (stopSignal?.aborted) {
      stoppedEarly = true;
      cancelled = true;
      stopReason = "Batch cancelled before completing remaining cards.";
      pushRemaining(i, "cancelled", "Batch cancelled before acting on this card.", { cancelled: true });
      break;
    }
    const remainingMs = effectiveDeadlineAt - Date.now();
    if (remainingMs <= 0 || (i > 0 && remainingMs <= stopMarginMs)) {
      stoppedEarly = true;
      timedOut = true;
      stopReason = "Batch time budget reached before completing remaining cards; retry remaining cards separately.";
      pushRemaining(i, "timed_out", "Batch time budget reached before acting on this card.", { timedOut: true });
      break;
    }

    const cardIsMetadata = isMetadataCardOp(card, cardOp);
    const defaultCardCap = cardIsMetadata ? BATCH_METADATA_PER_CARD_MS : BATCH_DELIVERY_PER_CARD_MS;
    const configuredCap = Number.isFinite(perCardTimeoutMs) && perCardTimeoutMs > 0 ? perCardTimeoutMs : defaultCardCap;
    const cardCapMs = Math.max(1, Math.min(configuredCap, remainingMs));
    const cardDeadlineAt = Date.now() + cardCapMs;

    attempted += 1;
    const outcome = await runCardActionBounded(
      () => supervisor.actCard(card.id, {
        op: cardOp,
        ...(value != null ? { value } : {}),
        ...(actor ? { actor } : {}),
        ...(actorVia ? { actorVia } : {}),
        ...(answerActor ? { answerActor } : {}),
        ...(inFlightSignal ? { signal: inFlightSignal } : {}),
        deadlineAt: cardDeadlineAt
      }),
      { timeoutMs: cardCapMs, isMetadata: cardIsMetadata, signal: inFlightSignal }
    );
    const itemOk = Boolean(outcome && outcome.ok !== false);
    const itemTimedOut = outcome?.timedOut === true || outcome?.status === "timed_out";
    const itemCancelled = outcome?.cancelled === true || outcome?.status === "cancelled";
    const itemTransportFailed = isBatchTransportFailure(outcome);
    if (itemOk) succeeded += 1;
    else halted += 1;
    results.push({
      cardId: card.id,
      threadKey: card.threadKey ?? null,
      headline: clampText(card.headline ?? card.id, 100),
      prRef: card.prRef ?? null,
      ok: itemOk,
      status: outcome?.status ?? (outcome ? "done" : "closed"),
      ...(itemTimedOut ? { timedOut: true } : {}),
      ...(itemTransportFailed ? { transportFailed: true } : {}),
      ...(itemCancelled ? { cancelled: true } : {}),
      ...(outcome?.outcome ? { outcome: outcome.outcome } : {}),
      detail: clampText(outcome?.detail ?? "", 180) || null
    });

    const hasMore = i + 1 < targets.length;
    if (itemCancelled || stopSignal?.aborted) {
      cancelled = true;
      if (hasMore) {
        stoppedEarly = true;
        stopReason = "Batch cancelled before completing remaining cards.";
        pushRemaining(i + 1, "cancelled", "Batch cancelled before acting on this card.", { cancelled: true });
      }
      break;
    }
    if (itemTransportFailed) {
      transportFailed = true;
      if (itemTimedOut) timedOut = true;
      if (hasMore) {
        stoppedEarly = true;
        stopReason = clampText(outcome?.detail || "Fleet computer timed out or could not be reached.", 160);
        pushRemaining(i + 1, "skipped", "Stopped batch early because the fleet computer timed out or could not be reached.", { transportFailed: true });
      }
      break;
    }
    if (itemTimedOut) {
      timedOut = true;
      consecutiveTimeouts += 1;
      if (hasMore && (cardIsMetadata || consecutiveTimeouts >= 2)) {
        stoppedEarly = true;
        stopReason = "Stopped batch early after card action timeout; retry remaining cards individually.";
        pushRemaining(i + 1, "skipped", "Stopped batch early after an earlier card timed out.", { timedOut: true });
        break;
      }
    } else {
      consecutiveTimeouts = 0;
    }
  }

  return {
    ok: halted === 0 && !stoppedEarly,
    op: cardOp,
    total: targets.length,
    succeeded,
    halted,
    ...(stoppedEarly ? { stoppedEarly: true } : {}),
    ...(timedOut ? { timedOut: true } : {}),
    ...(transportFailed ? { transportFailed: true } : {}),
    ...(cancelled ? { cancelled: true } : {}),
    detail: stoppedEarly && stopReason
      ? `Stopped early after ${attempted}/${targets.length} card${targets.length === 1 ? "" : "s"} (${succeeded} succeeded, ${halted} halted): ${stopReason}`
      : `Processed ${targets.length} card${targets.length === 1 ? "" : "s"}: ${succeeded} succeeded${halted ? `, ${halted} halted` : ""}.`,
    results
  };
}
