// Unified coding importer orchestrator for Paseo, Codex, Claude Code, Conductor,
// Antigravity, and OpenCode.
// Provides:
//   - discoverLocalSources(): zero-content source availability & counts
//   - previewImport(): dry-run inventory with dedup, classification & privacy report
//   - runImport(): 3-tier cross-source dedup, resumable byte-offset watermarks,
//                  idempotent event/artifact upserts, and durable ImportJob tracking.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonFile, writeJsonAtomic } from "../../file-utils.js";
import { redactCodingText } from "../redact.js";
import { createCanonicalId, normalizeProjectSlug, provenanceKey } from "../store.js";
import { scanPaseoSource, unwrapAntigravityPluginSessionId } from "./paseo.js";
import { classifyCodexExecutability, codexSessionExistsSync, discoverCodexWriterLocksSync, findCodexRolloutPathSync, isBinaryOnPath, parseCodexRolloutChunk, scanCodexSource } from "./codex.js";
import { classifyClaudeExecutability, claudeSessionExistsSync, findClaudeTranscriptPathSync, parseClaudeTranscriptChunk, readLiveClaudePeers, scanClaudeSource } from "./claude.js";
import { scanConductorSource } from "./conductor.js";
import { findAntigravityTranscriptPathSync, parseAntigravityTranscriptChunk, scanAntigravitySource } from "./antigravity.js";
import { scanOpencodeSource } from "./opencode.js";
import { importCursorSessions, scanCursorSource } from "./cursor.js";
export { discoverCodingHarnesses } from "./discover.js";
export { importCursorSessions, scanCursorSource } from "./cursor.js";

export const SUPPORTED_SOURCES = Object.freeze(["paseo", "codex", "claude", "conductor", "antigravity", "opencode", "cursor"]);

// A paired display reads the main's coding store. Walking local histories on
// its HTTP thread builds an unused second store and can starve even /health.
// Keep imports on standalone installations and on actual coding/fleet hosts.
export function shouldAutoImportHistory({ paired, codingNode, fleetHost, enabled, disabled }) {
  if (disabled || enabled === false) return false;
  return enabled === true || !paired || codingNode || fleetHost;
}

export const IMPORTERS = Object.freeze({
  paseo: scanPaseoSource,
  codex: scanCodexSource,
  claude: scanClaudeSource,
  conductor: scanConductorSource,
  antigravity: scanAntigravitySource,
  opencode: scanOpencodeSource,
  cursor: scanCursorSource
});

function normalizeSources(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return [...SUPPORTED_SOURCES];
  const valid = sources.map((s) => String(s).trim().toLowerCase()).filter((s) => SUPPORTED_SOURCES.includes(s));
  return valid.length ? [...new Set(valid)] : [...SUPPORTED_SOURCES];
}

export function candidateMatchesSelection(candidate, selection = {}) {
  if (selection.includeArchived === false && candidate.archivedAt) return false;
  if (selection.since) {
    const sinceMs = Date.parse(selection.since);
    const updatedMs = Date.parse(candidate.updatedAt ?? "");
    if (Number.isFinite(sinceMs) && Number.isFinite(updatedMs) && updatedMs < sinceMs) return false;
  }
  if (Array.isArray(selection.projects) && selection.projects.length > 0) {
    const allowed = new Set(selection.projects.map((p) => normalizeProjectSlug(p)));
    const projSlug = normalizeProjectSlug(candidate.project?.repoSlug ?? candidate.project?.name ?? "");
    const projNameSlug = normalizeProjectSlug(candidate.project?.name ?? "");
    if (!allowed.has(projSlug) && !allowed.has(projNameSlug)) return false;
  }
  return true;
}

// Order Paseo first so Tier-1 alias matching establishes Paseo as primary writer
// before standalone Codex/Claude/Conductor records backfill transcripts into the same chat.
function sortCandidatesForDedup(candidates) {
  const rank = (kind) => (
    kind === "paseo" ? 0
      : kind === "conductor" ? 1
        : kind === "codex" ? 2
          : kind === "claude" ? 3
            : kind === "antigravity" ? 4
              : kind === "opencode" ? 5
                : kind === "cursor" ? 6
                  : 7
  );
  return [...candidates].sort((a, b) => rank(a.sourceKind) - rank(b.sourceKind));
}

function expandLocalCandidateKeys(c, { fallbackLocalHost = true } = {}) {
  const keys = [];
  const seen = new Set();
  const add = (kind, host, extId) => {
    if (!kind || !host || !extId) return;
    const k = provenanceKey(kind, host, extId);
    if (!seen.has(k)) {
      seen.add(k);
      keys.push(k);
    }
  };
  const hostIds = fallbackLocalHost && c.hostNodeId && c.hostNodeId !== "local"
    ? [c.hostNodeId, "local"]
    : [c.hostNodeId];
  for (const host of hostIds) {
    add(c.sourceKind, host, c.externalId);
    if (c.sourceKind === "paseo" && c.rawAgentId) {
      add("paseo", host, `${host}.${c.rawAgentId}`);
      add("paseo", host, `local.${c.rawAgentId}`);
    }
    for (const a of c.aliases ?? []) {
      add(a.sourceKind, host, a.externalId);
    }
  }
  return keys;
}

export async function syncChatFromLocalTranscript(store, chatId, {
  roots = {},
  includeThinking = false
} = {}) {
  if (!store || !chatId) return { synced: false, eventsAppended: 0 };
  const chat = store.getChat?.(chatId);
  if (!chat) return { synced: false, eventsAppended: 0 };

  const home = os.homedir();
  const codexHome = roots.codexHome ?? (process.env.CODEX_HOME || path.join(home, ".codex"));
  const claudeHome = roots.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"));
  const antigravityDir = roots.antigravityDir ?? (process.env.ANTIGRAVITY_DIR || process.env.ANTIGRAVITY_HOME || path.join(home, ".gemini", "antigravity-cli"));

  // Build ordered candidate native handles from binding + provenance.
  const handles = [];
  const seenHandle = new Set();
  const pushHandle = (rawKind, rawId, host) => {
    const kind = String(rawKind ?? "").trim().toLowerCase() === "agy"
      ? "antigravity"
      : String(rawKind ?? "").trim().toLowerCase() === "claude-code"
        ? "claude"
        : String(rawKind ?? "").trim().toLowerCase();
    const rawStr = String(rawId ?? "").trim();
    const id = rawStr.startsWith("plugin:") ? (unwrapAntigravityPluginSessionId(rawStr) ?? rawStr) : rawStr;
    if (!["antigravity", "claude", "codex"].includes(kind) || !id) return;
    const key = `${kind}:${id}`;
    if (seenHandle.has(key)) return;
    seenHandle.add(key);
    handles.push({ kind, id, host: host || chat.hostNodeId || "local" });
  };
  if (chat.executionBinding?.nativeSessionId) {
    pushHandle(chat.executionBinding?.provider ?? chat.provider, chat.executionBinding.nativeSessionId, chat.executionBinding.hostNodeId ?? chat.hostNodeId);
  }
  if (chat.metadata?.nativeSessionId) {
    pushHandle(chat.metadata?.provider ?? chat.provider, chat.metadata.nativeSessionId, chat.hostNodeId);
  }
  if (chat.metadata?.nativeHandle) {
    pushHandle(chat.metadata?.provider ?? chat.provider, chat.metadata.nativeHandle, chat.hostNodeId);
  }
  for (const prov of Array.isArray(chat.provenance) ? chat.provenance : []) {
    if (prov?.sourceKind && prov?.externalId) {
      pushHandle(prov.sourceKind, prov.externalId, prov.hostNodeId ?? chat.hostNodeId);
    }
  }

  let target = null;
  for (const h of handles) {
    let filePath = null;
    if (h.kind === "antigravity") filePath = findAntigravityTranscriptPathSync(antigravityDir, h.id);
    else if (h.kind === "claude") filePath = findClaudeTranscriptPathSync(claudeHome, h.id);
    else if (h.kind === "codex") filePath = findCodexRolloutPathSync(codexHome, h.id);
    if (filePath) {
      target = { ...h, filePath };
      break;
    }
  }
  if (!target) return { synced: false, eventsAppended: 0 };

  let stat;
  try {
    stat = fs.statSync(target.filePath);
  } catch {
    return { synced: false, eventsAppended: 0 };
  }

  const wmKey = provenanceKey(target.kind, target.host, target.id);
  const altWmKey = target.host !== "local" ? provenanceKey(target.kind, "local", target.id) : null;
  const paseoProv = (chat.provenance ?? []).find((p) => p?.sourceKind === "paseo" && p?.externalId);
  const paseoWmKey = paseoProv ? provenanceKey("paseo", paseoProv.hostNodeId ?? chat.hostNodeId ?? "local", paseoProv.externalId) : null;
  const prevWm = store.getWatermark?.(wmKey)
    ?? (altWmKey ? store.getWatermark?.(altWmKey) : null)
    ?? (paseoWmKey ? store.getWatermark?.(paseoWmKey) : null)
    ?? null;
  const prevOffset = Number(prevWm?.byteOffset ?? 0) || 0;
  const prevInode = prevWm?.inode ?? null;
  if (prevWm && prevInode && Number(prevInode) === Number(stat.ino) && stat.size === prevOffset) {
    return { synced: true, eventsAppended: 0, unchanged: true };
  }

  let parsed = null;
  if (target.kind === "antigravity") {
    parsed = parseAntigravityTranscriptChunk(target.filePath, {
      startByteOffset: prevOffset,
      expectedInode: prevInode,
      sessionId: target.id,
      includeThinking
    });
  } else if (target.kind === "claude") {
    parsed = parseClaudeTranscriptChunk(target.filePath, {
      startByteOffset: prevOffset,
      expectedInode: prevInode,
      sessionId: target.id,
      includeThinking
    });
  } else if (target.kind === "codex") {
    parsed = parseCodexRolloutChunk(target.filePath, {
      startByteOffset: prevOffset,
      expectedInode: prevInode,
      sessionId: target.id
    });
  }

  const loadedEvents = parsed?.events ?? [];
  let eventsAppended = 0;
  if (loadedEvents.length > 0) {
    const provId = provenanceKey(target.kind, target.host, target.id);
    const appendLoop = async () => {
      for (const ev of loadedEvents) {
        const res = await store.appendEvent(chatId, {
          ...ev,
          provenanceId: ev.provenanceId ?? provId
        }, { dedupe: true });
        if (res?.appended) eventsAppended += 1;
      }
    };
    if (typeof store.runInBatch === "function") {
      await store.runInBatch(appendLoop);
    } else {
      await appendLoop();
    }
  }

  if (typeof parsed?.nextByteOffset === "number" && typeof store.saveWatermark === "function") {
    store.saveWatermark(wmKey, {
      hostNodeId: target.host,
      sourceKind: target.kind,
      externalId: target.id,
      filePath: target.filePath,
      inode: parsed.inode ?? Number(stat.ino) ?? 0,
      byteOffset: parsed.nextByteOffset
    });
  }

  return { synced: true, eventsAppended, nextByteOffset: parsed?.nextByteOffset ?? prevOffset };
}

function heuristicKeyFor(candidate) {
  const prompt = String(candidate.firstUserPrompt ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!prompt || prompt.length < 8) return null;
  const repoOrProj = normalizeProjectSlug(candidate.project?.repoSlug ?? candidate.project?.name ?? "");
  const branch = String(candidate.workspace?.branch ?? "").trim().toLowerCase();
  const promptHash = crypto.createHash("sha256").update(prompt).digest("hex").slice(0, 16);
  return `${repoOrProj}|${branch}|${promptHash}`;
}

async function scanSelectedSources({
  sinceBySource = {},
  hostNodeId = "local",
  sources = undefined,
  selection = {},
  roots = {},
  timelineFetcher = null,
  writerLocks = undefined,
  codexBinaryAvailable = undefined,
  claudeBinaryAvailable = undefined,
  isPidAlive = undefined,
  isDirectory = undefined
} = {}) {
  const activeSources = normalizeSources(sources);
  const defaultSince = selection.since ? (Date.parse(selection.since) || 0) : 0;
  const includeArchived = selection.includeArchived !== false;
  const includeSubagents = selection.includeSubagents !== false;
  const includeThinking = selection.includeThinking === true;

  const home = os.homedir();
  const scans = [];

  if (activeSources.includes("paseo")) {
    scans.push(await scanPaseoSource({
      paseoHome: roots.paseoHome ?? (process.env.PASEO_HOME || path.join(home, ".paseo")),
      codexHome: roots.codexHome ?? (process.env.CODEX_HOME || path.join(home, ".codex")),
      claudeHome: roots.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude")),
      antigravityDir: roots.antigravityDir ?? (process.env.ANTIGRAVITY_DIR || process.env.ANTIGRAVITY_HOME || path.join(home, ".gemini", "antigravity-cli")),
      hostNodeId,
      serverId: roots.paseoServerId ?? hostNodeId,
      timelineFetcher,
      includeArchived,
      includeThinking,
      sinceMs: sinceBySource.paseo ?? defaultSince
    }));
  }
  if (activeSources.includes("codex")) {
    scans.push(await scanCodexSource({
      codexHome: roots.codexHome ?? (process.env.CODEX_HOME || path.join(home, ".codex")),
      hostNodeId,
      includeArchived,
      sinceMs: sinceBySource.codex ?? defaultSince,
      writerLocks,
      codexBinaryAvailable,
      isDirectory
    }));
  }
  if (activeSources.includes("claude")) {
    scans.push(await scanClaudeSource({
      claudeHome: roots.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude")),
      hostNodeId,
      sinceMs: sinceBySource.claude ?? defaultSince,
      includeSubagents,
      includeThinking,
      claudeBinaryAvailable,
      isPidAlive,
      isDirectory
    }));
  }
  if (activeSources.includes("conductor")) {
    const hasExplicitOtherRoots = Boolean(
      roots.paseoHome || roots.codexHome || roots.claudeHome
      || roots.antigravityDir || roots.opencodeDir
      || roots.cursorDir || roots.cursorAppSupportDir
    );
    const hasConductorRoot = roots.conductorDir !== undefined || roots.conductorWorkspacesDir !== undefined || roots.conductorDb !== undefined;
    const conductorExplicitlyRequested = Array.isArray(sources) && sources.map((s) => String(s).trim().toLowerCase()).includes("conductor");
    const isolateConductor = hasExplicitOtherRoots && !hasConductorRoot && !conductorExplicitlyRequested;
    scans.push(await scanConductorSource({
      ...(isolateConductor
        ? { conductorDir: null, conductorWorkspacesDir: null, conductorDb: null }
        : {
            ...(roots.conductorDir !== undefined ? { conductorDir: roots.conductorDir } : {}),
            ...(roots.conductorWorkspacesDir !== undefined ? { conductorWorkspacesDir: roots.conductorWorkspacesDir } : {}),
            ...(roots.conductorDb !== undefined ? { conductorDb: roots.conductorDb } : {})
          }),
      codexHome: roots.codexHome ?? (process.env.CODEX_HOME || path.join(home, ".codex")),
      claudeHome: roots.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude")),
      hostNodeId,
      includeArchived,
      includeThinking,
      sinceMs: sinceBySource.conductor ?? defaultSince
    }));
  }
  if (activeSources.includes("antigravity")) {
    const hasExplicitOtherRoots = Boolean(
      roots.paseoHome || roots.codexHome || roots.claudeHome
      || roots.conductorDir || roots.conductorWorkspacesDir || roots.conductorDb
      || roots.opencodeDir || roots.cursorDir || roots.cursorAppSupportDir
    );
    const hasAntigravityRoot = roots.antigravityDir !== undefined;
    const antigravityExplicitlyRequested = Array.isArray(sources) && sources.map((s) => String(s).trim().toLowerCase()).includes("antigravity");
    const isolateAntigravity = hasExplicitOtherRoots && !hasAntigravityRoot && !antigravityExplicitlyRequested;
    scans.push(await scanAntigravitySource({
      ...(isolateAntigravity
        ? { antigravityDir: null }
        : (roots.antigravityDir !== undefined ? { antigravityDir: roots.antigravityDir } : {})),
      hostNodeId,
      includeArchived,
      includeThinking,
      sinceMs: sinceBySource.antigravity ?? defaultSince
    }));
  }
  if (activeSources.includes("opencode")) {
    const hasExplicitOtherRoots = Boolean(
      roots.paseoHome || roots.codexHome || roots.claudeHome
      || roots.conductorDir || roots.conductorWorkspacesDir || roots.conductorDb
      || roots.antigravityDir || roots.cursorDir || roots.cursorAppSupportDir
    );
    const hasOpencodeRoot = roots.opencodeDir !== undefined;
    const opencodeExplicitlyRequested = Array.isArray(sources) && sources.map((s) => String(s).trim().toLowerCase()).includes("opencode");
    const isolateOpencode = hasExplicitOtherRoots && !hasOpencodeRoot && !opencodeExplicitlyRequested;
    scans.push(await scanOpencodeSource({
      ...(isolateOpencode
        ? { opencodeDir: null }
        : (roots.opencodeDir !== undefined ? { opencodeDir: roots.opencodeDir } : {})),
      hostNodeId,
      includeArchived,
      includeThinking,
      sinceMs: sinceBySource.opencode ?? defaultSince
    }));
  }
  if (activeSources.includes("cursor")) {
    const hasExplicitOtherRoots = Boolean(
      roots.paseoHome || roots.codexHome || roots.claudeHome
      || roots.conductorDir || roots.conductorWorkspacesDir || roots.conductorDb
      || roots.antigravityDir || roots.opencodeDir
    );
    const hasCursorRoot = roots.cursorDir !== undefined || roots.cursorAppSupportDir !== undefined;
    const cursorExplicitlyRequested = Array.isArray(sources) && sources.map((s) => String(s).trim().toLowerCase()).includes("cursor");
    const isolateCursor = hasExplicitOtherRoots && !hasCursorRoot && !cursorExplicitlyRequested;
    scans.push(await IMPORTERS.cursor({
      ...(isolateCursor
        ? { cursorDir: null, cursorAppSupportDir: null }
        : {
            ...(roots.cursorDir !== undefined ? { cursorDir: roots.cursorDir } : {}),
            ...(roots.cursorAppSupportDir !== undefined ? { cursorAppSupportDir: roots.cursorAppSupportDir } : {})
          }),
      hostNodeId,
      includeArchived,
      includeThinking,
      sinceMs: sinceBySource.cursor ?? defaultSince
    }));
  }

  const allCandidates = [];
  const skippedSecretFiles = new Set();
  const droppedFields = new Set();
  let redactedTokens = 0;
  const sourceStatus = {};

  for (const scan of scans) {
    sourceStatus[scan.sourceKind] = {
      available: scan.available,
      discoveredCount: scan.candidates.length
    };
    for (const f of scan.skippedSecretFiles ?? []) skippedSecretFiles.add(f);
    for (const f of scan.droppedFields ?? []) droppedFields.add(f);
    redactedTokens += scan.redactedTokens ?? 0;
    for (const c of scan.candidates) {
      if (candidateMatchesSelection(c, selection)) allCandidates.push(c);
    }
  }

  return {
    candidates: sortCandidatesForDedup(allCandidates),
    sourceStatus,
    privacy: {
      skippedSecretFiles: [...skippedSecretFiles].sort(),
      droppedFields: [...droppedFields].sort(),
      redactedTokens
    }
  };
}

export async function discoverLocalSources(options = {}) {
  const result = await scanSelectedSources(options);
  return {
    hostNodeId: options.hostNodeId ?? "local",
    sources: result.sourceStatus,
    totalCandidates: result.candidates.length,
    privacy: result.privacy
  };
}

export async function previewImport({ store = null, ...options } = {}) {
  const hostNodeId = options.hostNodeId ?? "local";
  const scanned = await scanSelectedSources(options);
  const jobId = createCanonicalId("imp");

  // Simulate Tier-1 alias collapse + Tier-2 heuristic detection without writing.
  const aliasToLogical = new Map();
  const heuristicToLogical = new Map();
  const logicalChats = new Map();

  if (store) {
    for (const chat of store.listChats({ includeArchived: true, limit: 10000 })) {
      for (const link of chat.provenance ?? []) {
        if (link?.sourceKind && link?.externalId) {
          aliasToLogical.set(provenanceKey(link.sourceKind, link.hostNodeId ?? chat.hostNodeId, link.externalId), chat.chatId);
        }
      }
    }
    if (store.provenanceMap instanceof Map) {
      for (const [key, cid] of store.provenanceMap.entries()) {
        if (key && cid && !aliasToLogical.has(key)) {
          aliasToLogical.set(key, cid);
        }
      }
    }
  }

  const counts = {
    newChats: 0,
    updatedChats: 0,
    dedupedAliases: 0,
    possibleDuplicates: 0,
    archived: 0,
    linkedLive: 0,
    verifiedResumable: 0,
    historyOnly: 0
  };
  const bySource = {};
  const byProject = {};
  const previewItems = [];
  let estimatedBytes = 0;

  for (const c of scanned.candidates) {
    bySource[c.sourceKind] = (bySource[c.sourceKind] ?? 0) + 1;
    estimatedBytes += c.estimatedBytes ?? 0;

    const primaryKey = provenanceKey(c.sourceKind, c.hostNodeId, c.externalId);
    const allAliasKeys = expandLocalCandidateKeys(c, { fallbackLocalHost: true });

    let matchedLogicalId = null;
    for (const k of allAliasKeys) {
      if (aliasToLogical.has(k)) {
        matchedLogicalId = aliasToLogical.get(k);
        break;
      }
    }

    if (matchedLogicalId) {
      for (const k of allAliasKeys) aliasToLogical.set(k, matchedLogicalId);
      if (logicalChats.has(matchedLogicalId)) {
        counts.dedupedAliases += 1;
      } else {
        counts.updatedChats += 1;
        logicalChats.set(matchedLogicalId, { existing: true, candidate: c });
      }
      previewItems.push({
        externalId: c.externalId,
        sourceKind: c.sourceKind,
        aliases: (c.aliases ?? []).map((a) => ({ sourceKind: a.sourceKind, externalId: a.externalId })),
        title: c.title,
        project: c.project?.name ?? "General",
        executionState: c.executionState,
        historyOnlyReason: c.historyOnlyReason ?? null,
        archived: Boolean(c.archivedAt),
        action: logicalChats.get(matchedLogicalId)?.existing ? "update_existing" : "dedup_merge_provenance",
        mergedInto: matchedLogicalId
      });
      continue;
    }

    const hKey = heuristicKeyFor(c);
    let possibleDuplicateOf = null;
    if (hKey && heuristicToLogical.has(hKey)) {
      const prior = heuristicToLogical.get(hKey);
      const deltaMs = Math.abs((Date.parse(c.createdAt ?? "") || 0) - prior.createdMs);
      if (deltaMs <= 120_000) {
        possibleDuplicateOf = prior.id;
        counts.possibleDuplicates += 1;
      }
    }

    const tempLogicalId = `new:${c.sourceKind}:${c.externalId}`;
    for (const k of allAliasKeys) aliasToLogical.set(k, tempLogicalId);
    if (hKey && !heuristicToLogical.has(hKey)) {
      heuristicToLogical.set(hKey, { id: tempLogicalId, createdMs: Date.parse(c.createdAt ?? "") || 0 });
    }
    logicalChats.set(tempLogicalId, { existing: false, candidate: c });

    counts.newChats += 1;
    if (c.archivedAt) counts.archived += 1;
    if (c.executionState === "linked_live") counts.linkedLive += 1;
    else if (c.executionState === "verified_resumable") counts.verifiedResumable += 1;
    else counts.historyOnly += 1;

    const projName = c.project?.repoSlug ?? c.project?.name ?? "General";
    byProject[projName] = (byProject[projName] ?? 0) + 1;

    previewItems.push({
      externalId: c.externalId,
      sourceKind: c.sourceKind,
      aliases: (c.aliases ?? []).map((a) => ({ sourceKind: a.sourceKind, externalId: a.externalId })),
      title: c.title,
      project: projName,
      executionState: c.executionState,
      historyOnlyReason: c.historyOnlyReason ?? null,
      archived: Boolean(c.archivedAt),
      action: "create_new",
      ...(possibleDuplicateOf ? { possibleDuplicateOf } : {})
    });
  }

  return {
    jobId,
    hostNodeId,
    sources: scanned.sourceStatus,
    counts,
    bySource,
    byProject,
    privacy: scanned.privacy,
    estimatedBytes,
    items: previewItems
  };
}

export function reconcileRemotePreviewWithStore(preview, { store, hostNodeId } = {}) {
  if (!preview || !store || !Array.isArray(preview.items)) return preview;
  const effectiveHost = hostNodeId ?? preview.hostNodeId ?? "remote";
  const aliasToLogical = new Map();
  for (const chat of store.listChats({ includeArchived: true, limit: 10000 })) {
    for (const link of chat.provenance ?? []) {
      if (link?.sourceKind && link?.externalId) {
        aliasToLogical.set(provenanceKey(link.sourceKind, link.hostNodeId ?? chat.hostNodeId, link.externalId), chat.chatId);
      }
    }
  }
  if (store.provenanceMap instanceof Map) {
    for (const [key, cid] of store.provenanceMap.entries()) {
      if (key && cid && !aliasToLogical.has(key)) {
        aliasToLogical.set(key, cid);
      }
    }
  }

  const logicalChats = new Map();
  const counts = {
    newChats: 0,
    updatedChats: 0,
    dedupedAliases: 0,
    possibleDuplicates: 0,
    archived: 0,
    linkedLive: 0,
    verifiedResumable: 0,
    historyOnly: 0
  };
  const byProject = {};
  const reconciledItems = [];

  for (const item of preview.items) {
    const primaryKey = provenanceKey(item.sourceKind, effectiveHost, item.externalId);
    const allAliasKeys = [
      primaryKey,
      ...(Array.isArray(item.aliases) ? item.aliases : [])
        .filter((a) => a?.sourceKind && a?.externalId)
        .map((a) => provenanceKey(a.sourceKind, effectiveHost, a.externalId))
    ];
    let matchedLogicalId = null;
    for (const k of allAliasKeys) {
      if (aliasToLogical.has(k)) {
        matchedLogicalId = aliasToLogical.get(k);
        break;
      }
    }
    if (!matchedLogicalId && item.mergedInto && aliasToLogical.has(item.mergedInto)) {
      matchedLogicalId = aliasToLogical.get(item.mergedInto);
    }

    if (matchedLogicalId) {
      for (const k of allAliasKeys) aliasToLogical.set(k, matchedLogicalId);
      if (item.mergedInto) aliasToLogical.set(item.mergedInto, matchedLogicalId);
      if (logicalChats.has(matchedLogicalId)) {
        counts.dedupedAliases += 1;
      } else {
        counts.updatedChats += 1;
        logicalChats.set(matchedLogicalId, { existing: true });
      }
      reconciledItems.push({
        ...item,
        action: logicalChats.get(matchedLogicalId)?.existing ? "update_existing" : "dedup_merge_provenance",
        mergedInto: matchedLogicalId
      });
      continue;
    }

    const tempLogicalId = `new:${item.sourceKind}:${item.externalId}`;
    for (const k of allAliasKeys) aliasToLogical.set(k, tempLogicalId);
    aliasToLogical.set(tempLogicalId, tempLogicalId);
    logicalChats.set(tempLogicalId, { existing: false });

    counts.newChats += 1;
    if (item.possibleDuplicateOf) counts.possibleDuplicates += 1;
    if (item.archived) counts.archived += 1;
    if (item.executionState === "linked_live") counts.linkedLive += 1;
    else if (item.executionState === "verified_resumable") counts.verifiedResumable += 1;
    else counts.historyOnly += 1;
    const projName = item.project ?? "General";
    byProject[projName] = (byProject[projName] ?? 0) + 1;
    reconciledItems.push({
      ...item,
      action: "create_new"
    });
  }

  return {
    ...preview,
    hostNodeId: effectiveHost,
    counts,
    byProject,
    items: reconciledItems
  };
}

// One store has one shared provenance and watermark transaction. Never let a
// periodic sync interleave with a manual import while either yields to the UI.
const importing = new WeakSet();

export async function runImport(options = {}) {
  const { store } = options;
  if (!store) throw new Error("runImport requires a CodingStore.");
  if (importing.has(store)) {
    throw Object.assign(new Error("An import is already running."), { code: "import_busy", status: 409 });
  }
  importing.add(store);
  try { return await importIntoStore(options); }
  finally { importing.delete(store); }
}

// Checkpoint scan *starts*, not finishes: a source may change during the scan.
// New sources retain the old 20-minute lookback. Previously seen sources catch
// up after downtime with overlap, without crawling unbounded private history.
export async function syncCodingHistory({ store, hostNodeId = "local", sources, roots, now = Date.now() }) {
  const active = SUPPORTED_SOURCES.filter(source => sources?.includes(source));
  if (!active.length || importing.has(store)) return null;
  const file = path.join(store.dir, "history-sync.json");
  const previous = readJsonFile(file, null, { quarantine: false });
  const cursors = previous?.version === 1 && previous.hostNodeId === hostNodeId ? { ...previous.cursors } : {};
  const sinceBySource = {};
  let initialize = false;
  for (const source of active) {
    const cursor = cursors[source];
    if (!Number.isSafeInteger(cursor) || cursor <= 0 || cursor > now) {
      cursors[source] = now - 15 * 60_000;
      initialize = true;
    }
    sinceBySource[source] = Math.max(0, now - 9 * 86_400_000, cursors[source] - 5 * 60_000);
  }
  const persist = () => writeJsonAtomic(file, { version: 1, hostNodeId, cursors });
  if (initialize) persist(); // A failed first scan must retry the same window.
  const since = new Date(Math.min(...Object.values(sinceBySource))).toISOString();
  const job = await runImport({
    store, hostNodeId, sources: active, roots, sinceBySource,
    selection: { since, includeArchived: false, includeSubagents: false }
  });
  for (const source of active) {
    if (job.sourceStatus?.[source]?.available === true) cursors[source] = now;
  }
  persist();
  return job;
}

async function importIntoStore({
  sinceBySource,
  store,
  hostNodeId = "local",
  sources = undefined,
  selection = {},
  roots = {},
  timelineFetcher = null,
  writerLocks = undefined,
  codexBinaryAvailable = undefined,
  claudeBinaryAvailable = undefined,
  isPidAlive = undefined,
  isDirectory = undefined,
  jobId = null
} = {}) {
  const job = store.saveImportJob({
    jobId: jobId ?? createCanonicalId("imp"),
    hostNodeId,
    sources: normalizeSources(sources),
    selection,
    status: "running",
    processedCount: 0,
    totalCount: 0
  });

  const heuristicIndex = new Map();
  let newChats = 0;
  let updatedChats = 0;
  let dedupedAliases = 0;
  let eventsAppended = 0;
  let eventsDeduped = 0;
  let artifactsWritten = 0;
  let redactedTokens = 0;
  const touchedChatIds = new Set();
  const includeThinking = selection.includeThinking === true;
  let scanned = null;

  try {
  scanned = await scanSelectedSources({
    sinceBySource,
    hostNodeId,
    sources,
    selection,
    roots,
    timelineFetcher,
    writerLocks,
    codexBinaryAvailable,
    claudeBinaryAvailable,
    isPidAlive,
    isDirectory
  });

  job.totalCount = scanned.candidates.length;
  redactedTokens = scanned.privacy.redactedTokens;

  const hadDeferFlag = Boolean(store._deferProvenanceSave);
  if (typeof store.flushProvenanceMap === "function") store._deferProvenanceSave = true;
  const hadDeferWatermarks = Boolean(store._deferWatermarksSave);
  if (typeof store.flushWatermarks === "function") store._deferWatermarksSave = true;
  try {
  let yieldCounter = 0;
  for (const c of scanned.candidates) {
    // Yield cooperatively between candidates so large imports never block /health or live UI requests.
    if (yieldCounter > 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    yieldCounter += 1;
    const primaryKey = provenanceKey(c.sourceKind, c.hostNodeId, c.externalId);
    const aliasKeys = expandLocalCandidateKeys(c, { fallbackLocalHost: true });

    // Tier-1 lookup: exact external provenance match in CodingStore.
    let chatId = null;
    for (const k of aliasKeys) {
      const [kind, host, extId] = k.split("|");
      const found = store.resolveProvenance(kind, host, extId);
      if (found) {
        chatId = found;
        break;
      }
    }

    let chat = chatId ? store.getChat(chatId) : null;
    if (!chat) chatId = null;

    let project = null;
    let workspace = null;
    const upsertOwnership = () => {
      const sharedOwner = (c.workspace?.cwd || c.workspace?.externalWorkspaceId)
        ? store.resolveSharedWorkspaceOwner?.({
            hostNodeId: c.hostNodeId,
            cwd: c.workspace.cwd ?? null,
            externalWorkspaceId: c.workspace.externalWorkspaceId ?? null,
            excludeChatId: chatId
          }) ?? null
        : null;

      project = sharedOwner?.project ?? store.upsertProject({
        repoSlug: c.project?.repoSlug ?? null,
        name: c.project?.name ?? "General",
        rootPath: c.project?.rootPath ?? null,
        hostNodeId: c.hostNodeId
      });

      workspace = c.workspace?.cwd || c.workspace?.externalWorkspaceId
        ? store.upsertWorkspace({
            projectId: project.projectId,
            hostNodeId: c.hostNodeId,
            cwd: c.workspace.cwd ?? null,
            worktreeRoot: c.workspace.worktreeRoot ?? null,
            kind: c.workspace.kind ?? "local_checkout",
            branch: c.workspace.branch ?? null,
            baseBranch: c.workspace.baseBranch ?? null,
            displayName: c.workspace.displayName ?? null,
            externalWorkspaceId: c.workspace.externalWorkspaceId ?? null,
            prRefs: c.prRefs ?? [],
            reparentForChatId: chatId
          })
        : null;
    };

    if (chatId) {
      const alreadyHasSameSource = (chat.provenance ?? []).some(
        (p) => provenanceKey(p.sourceKind, p.hostNodeId ?? chat.hostNodeId, p.externalId) === primaryKey
      );
      if (alreadyHasSameSource) {
        updatedChats += 1;
      } else {
        dedupedAliases += 1;
      }

      // Execution binding precedence:
      // 1. After a failover, retired predecessor handles must NEVER overwrite the
      //    authoritative successor binding (treat them as transcript_backfill).
      // 2. Paseo linked_live stays primary writer when a standalone Codex/Claude
      //    transcript backfills into the same chat.
      // 3. Re-imports from the active primary source refresh lifecycle state and
      //    project/workspace ownership; secondary backfills must NOT create stray
      //    projects or reparent an existing workspace.
      const retiredRefs = Array.isArray(chat.metadata?.failoverRetiredRefs) ? chat.metadata.failoverRetiredRefs : [];
      const isRetiredPredecessor = retiredRefs.includes(primaryKey)
        || (Boolean(chat.metadata?.failoverSuccessorRef)
          && chat.executionBinding?.runner === c.sourceKind
          && chat.executionBinding?.externalRef
          && chat.executionBinding.externalRef !== c.externalId);
      const existingPrimaryRunner = chat.executionBinding?.runner
        ?? (chat.provenance ?? []).find((p) => p.role === "primary_writer")?.sourceKind
        ?? null;
      const isSecondaryBackfill = isRetiredPredecessor
        || (chat.executionState === "direct_owned" && c.sourceKind !== "direct")
        || (chat.executionBinding?.runner === "paseo"
          && chat.executionState === "linked_live"
          && c.sourceKind !== "paseo");
      const isPrimarySource = !isRetiredPredecessor
        && !(chat.executionState === "direct_owned" && c.sourceKind !== "direct")
        && (c.sourceKind === "paseo" || !existingPrimaryRunner || c.sourceKind === existingPrimaryRunner);
      const role = isSecondaryBackfill ? "transcript_backfill" : "primary_writer";

      if (!isSecondaryBackfill && isPrimarySource) {
        upsertOwnership();
      }

      store.linkProvenance(chatId, {
        sourceKind: c.sourceKind,
        hostNodeId: c.hostNodeId,
        externalId: c.externalId,
        sourcePath: c.sourcePath ?? null,
        role
      });

      // Also register all secondary aliases extracted from this source.
      for (const alias of c.aliases ?? []) {
        const aKey = provenanceKey(alias.sourceKind, c.hostNodeId, alias.externalId);
        if (!store.resolveProvenance(alias.sourceKind, c.hostNodeId, alias.externalId)) {
          store.provenanceMap.set(aKey, chatId);
        }
      }
      store._saveProvenanceMap();

      const mergedMetadata = {
        ...(chat.metadata ?? {}),
        ...(c.metadata ?? {})
      };
      const patch = {
        prRefs: c.prRefs ?? [],
        ...(Object.keys(mergedMetadata).length ? { metadata: mergedMetadata } : {}),
        ...(c.workspace?.branch && !chat.branch ? { branch: c.workspace.branch } : {}),
        ...(c.model && !chat.model ? { model: c.model } : {})
      };
      if (!isSecondaryBackfill && isPrimarySource) {
        patch.executionState = c.executionState;
        patch.historyOnlyReason = c.historyOnlyReason;
        patch.executionBinding = c.executionBinding;
        if (typeof c.title === "string" && c.title.trim()) patch.title = c.title;
        if (project?.projectId) patch.projectId = project.projectId;
        if (workspace?.workspaceId) patch.workspaceId = workspace.workspaceId;
        if (c.workspace?.branch) patch.branch = c.workspace.branch;
        if (c.model) patch.model = c.model;
        if (c.status !== undefined) patch.status = c.status;
        if (c.archivedAt !== undefined) patch.archivedAt = c.archivedAt;
        if (c.workspace?.branch) patch.branch = c.workspace.branch;
        if (c.model) patch.model = c.model;
      }
      if (c.updatedAt && String(c.updatedAt) > String(chat.updatedAt ?? "")) {
        patch.updatedAt = c.updatedAt;
      }
      chat = store.updateChat(chatId, patch, { preserveUpdatedAt: true });
    } else {
      upsertOwnership();
      // Tier-2 heuristic candidate detection (flag only, never silent destructive merge).
      const hKey = heuristicKeyFor(c);
      let possibleDuplicateOf = null;
      if (hKey && heuristicIndex.has(hKey)) {
        const prior = heuristicIndex.get(hKey);
        if (Math.abs((Date.parse(c.createdAt ?? "") || 0) - prior.createdMs) <= 120_000) {
          possibleDuplicateOf = prior.chatId;
        }
      }

      const initialProvenance = [
        {
          sourceKind: c.sourceKind,
          hostNodeId: c.hostNodeId,
          externalId: c.externalId,
          sourcePath: c.sourcePath ?? null,
          role: "primary_writer"
        }
      ];

      chat = store.createChat({
        projectId: project.projectId,
        workspaceId: workspace?.workspaceId ?? null,
        hostNodeId: c.hostNodeId,
        title: c.title,
        executionState: c.executionState,
        historyOnlyReason: c.historyOnlyReason,
        executionBinding: c.executionBinding,
        provenance: initialProvenance,
        prRefs: c.prRefs ?? [],
        branch: c.workspace?.branch ?? null,
        provider: c.provider,
        model: c.model,
        status: c.status,
        archivedAt: c.archivedAt,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        possibleDuplicateOf,
        metadata: c.metadata ?? {}
      });

      // Index all extracted cross-source aliases (e.g. Paseo -> Codex/Claude/Antigravity)
      // in provenance-map.json so subsequent standalone records collapse into this chatId.
      for (const alias of c.aliases ?? []) {
        store.provenanceMap.set(provenanceKey(alias.sourceKind, c.hostNodeId, alias.externalId), chat.chatId);
      }
      store._saveProvenanceMap();

      if (hKey && !heuristicIndex.has(hKey)) {
        heuristicIndex.set(hKey, { chatId: chat.chatId, createdMs: Date.parse(c.createdAt ?? "") || 0 });
      }
      newChats += 1;
    }

    touchedChatIds.add(chat.chatId);

    // Resumable incremental event load via watermark (validate inode so replaced files restart from 0,
    // and rewind Claude watermarks to thinkingCoveredByteOffset when includeThinking is enabled and
    // prior thinking coverage fell behind the saved byteOffset).
    const wmKey = primaryKey;
    const prevWm = store.getWatermark(wmKey);
    const prevByteOffset = Number(prevWm?.byteOffset ?? 0) || 0;
    const prevThinkingCovered = prevWm?.thinkingCoveredByteOffset != null
      ? (Number(prevWm.thinkingCoveredByteOffset) || 0)
      : (prevWm?.includeThinking === true ? prevByteOffset : 0);
    const tracksThinkingBefore = c.sourceKind === "claude"
      || prevWm?.thinkingCoveredByteOffset != null
      || ((c.sourceKind === "paseo" || c.sourceKind === "conductor") && (c.aliases ?? []).some((a) => a.sourceKind === "claude"));
    const needsThinkingBackfill = tracksThinkingBefore
      && includeThinking
      && prevThinkingCovered < prevByteOffset;
    const startByteOffset = needsThinkingBackfill
      ? Math.min(prevByteOffset, prevThinkingCovered)
      : prevByteOffset;
    const expectedInode = prevWm?.inode ?? null;

    const loaded = await c.loadEvents({ startByteOffset, expectedInode });
    redactedTokens += loaded?.redactedTokens ?? 0;

    const loadedEvents = loaded?.events ?? [];
    if (loadedEvents.length > 0) {
      const appendLoop = async () => {
        for (const ev of loadedEvents) {
          const res = await store.appendEvent(chat.chatId, {
            ...ev,
            provenanceId: ev.provenanceId ?? primaryKey
          }, { dedupe: true });
          redactedTokens += res.redactedCount ?? 0;
          if (res.appended) eventsAppended += 1;
          else if (res.deduped) eventsDeduped += 1;
        }
      };
      if (typeof store.runInBatch === "function") {
        await store.runInBatch(appendLoop);
      } else {
        await appendLoop();
      }
    }

    for (const art of loaded?.artifacts ?? []) {
      store.writeArtifact(chat.chatId, art.name, art.content);
      artifactsWritten += 1;
    }

    if (typeof loaded?.nextByteOffset === "number") {
      const nextByteOffset = loaded.nextByteOffset;
      const inodeChanged = Boolean(expectedInode && loaded.inode && Number(expectedInode) !== Number(loaded.inode));
      const baseThinkingCovered = inodeChanged ? 0 : Math.min(prevThinkingCovered, nextByteOffset);
      const nextThinkingCovered = includeThinking ? nextByteOffset : baseThinkingCovered;
      const tracksThinking = c.sourceKind === "claude" || loaded?.providerFallback === "claude" || prevWm?.thinkingCoveredByteOffset != null;
      store.saveWatermark(wmKey, {
        hostNodeId: c.hostNodeId,
        sourceKind: c.sourceKind,
        externalId: c.externalId,
        filePath: c.sourcePath ?? null,
        inode: loaded.inode ?? 0,
        byteOffset: nextByteOffset,
        ...(tracksThinking
          ? {
              includeThinking: nextThinkingCovered >= nextByteOffset,
              thinkingCoveredByteOffset: nextThinkingCovered
            }
          : {})
      });
    }

    job.processedCount += 1;
  }
  } finally {
    if (!hadDeferFlag && typeof store.flushProvenanceMap === "function") {
      store.flushProvenanceMap();
    }
    if (!hadDeferWatermarks && typeof store.flushWatermarks === "function") {
      store.flushWatermarks();
    }
  }

  const finishedJob = store.saveImportJob({
    ...job,
    sourceStatus: scanned.sourceStatus,
    status: "completed",
    counts: {
      newChats,
      updatedChats,
      dedupedAliases,
      eventsAppended,
      eventsDeduped,
      artifactsWritten
    },
    privacy: {
      ...scanned.privacy,
      redactedTokens
    },
    chatIds: [...touchedChatIds]
  });

  return finishedJob;
  } catch (err) {
    store.saveImportJob({
      ...job,
      status: "failed",
      error: redactCodingText(String(err?.message ?? err ?? "import_failed")).text,
      counts: {
        newChats,
        updatedChats,
        dedupedAliases,
        eventsAppended,
        eventsDeduped,
        artifactsWritten
      },
      ...(scanned?.privacy ? { privacy: { ...scanned.privacy, redactedTokens } } : {}),
      chatIds: [...touchedChatIds]
    });
    throw err;
  }
}

export function verifyChatResumable({
  store,
  chatId,
  writerLocks = undefined,
  codexHome = undefined,
  claudeHome = undefined,
  codexBinaryAvailable = undefined,
  claudeBinaryAvailable = undefined,
  isPidAlive = undefined,
  isDirectory = (dir) => { try { return Boolean(dir && fs.statSync(dir).isDirectory()); } catch { return false; } }
} = {}) {
  const chat = store.getChat(chatId);
  if (!chat) return null;
  const workspace = chat.workspaceId ? store.listWorkspaces().find((w) => w.workspaceId === chat.workspaceId) : null;
  const cwd = workspace?.cwd ?? null;
  const runner = chat.executionBinding?.runner ?? chat.provider;

  if (runner === "conductor") {
    return store.updateChat(chatId, {
      executionState: "history_only",
      historyOnlyReason: chat.archivedAt ? "archived" : "conductor_hosted",
      executionBinding: { ...(chat.executionBinding ?? {}), mode: "history_only", runner: "conductor" },
      metadata: { ...(chat.metadata ?? {}), conductorHosted: true }
    }, { preserveUpdatedAt: true });
  }
  if (runner === "antigravity") {
    return store.updateChat(chatId, {
      executionState: "history_only",
      historyOnlyReason: chat.archivedAt ? "archived" : "antigravity_hosted",
      executionBinding: { ...(chat.executionBinding ?? {}), mode: "history_only", runner: "antigravity" },
      metadata: { ...(chat.metadata ?? {}), antigravityHosted: true }
    }, { preserveUpdatedAt: true });
  }
  if (runner === "opencode") {
    return store.updateChat(chatId, {
      executionState: "history_only",
      historyOnlyReason: chat.archivedAt ? "archived" : "opencode_hosted",
      executionBinding: { ...(chat.executionBinding ?? {}), mode: "history_only", runner: "opencode" },
      metadata: { ...(chat.metadata ?? {}), opencodeHosted: true }
    }, { preserveUpdatedAt: true });
  }
  if (runner === "cursor") {
    return store.updateChat(chatId, {
      executionState: "history_only",
      historyOnlyReason: chat.archivedAt ? "archived" : "cursor_hosted",
      executionBinding: { ...(chat.executionBinding ?? {}), mode: "history_only", runner: "cursor" },
      metadata: { ...(chat.metadata ?? {}), source: "cursor", cursorHosted: true }
    }, { preserveUpdatedAt: true });
  }
  if (runner === "paseo") {
    if (chat.archivedAt) {
      return store.updateChat(chatId, { executionState: "history_only", historyOnlyReason: "paseo_archived" }, { preserveUpdatedAt: true });
    }
    return store.updateChat(chatId, { executionState: "linked_live", historyOnlyReason: null }, { preserveUpdatedAt: true });
  }
  if (runner === "direct") {
    if (chat.archivedAt) {
      return store.updateChat(chatId, { executionState: "history_only", historyOnlyReason: "archived" }, { preserveUpdatedAt: true });
    }
    if (!isDirectory(cwd)) {
      return store.updateChat(chatId, { executionState: "history_only", historyOnlyReason: "cwd_missing_on_host" }, { preserveUpdatedAt: true });
    }
    const directProvider = String(chat.executionBinding?.provider ?? chat.provider ?? "codex").toLowerCase();
    if (directProvider === "claude" && claudeBinaryAvailable === false) {
      return store.updateChat(chatId, { executionState: "history_only", historyOnlyReason: "claude_binary_missing" }, { preserveUpdatedAt: true });
    }
    if (directProvider !== "claude" && codexBinaryAvailable === false) {
      return store.updateChat(chatId, { executionState: "history_only", historyOnlyReason: "codex_binary_missing" }, { preserveUpdatedAt: true });
    }
    return store.updateChat(chatId, {
      executionState: "direct_owned",
      historyOnlyReason: null,
      executionBinding: { ...(chat.executionBinding ?? {}), mode: "direct_owned" }
    }, { preserveUpdatedAt: true });
  }
  if (runner === "codex") {
    const extId = chat.executionBinding?.externalRef;
    const prov = (chat.provenance ?? []).find((p) => p.sourceKind === "codex" && p.sourcePath);
    let originator = chat.metadata?.originator ?? null;
    let source = chat.metadata?.source ?? null;
    const threadSource = chat.metadata?.threadSource ?? null;
    if (!originator && !source && !threadSource) {
      if (prov?.sourcePath && fs.existsSync(prov.sourcePath)) {
        try {
          const peek = parseCodexRolloutChunk(prov.sourcePath, { startByteOffset: 0, sessionId: extId ?? chatId });
          originator = peek?.meta?.originator ?? null;
          source = peek?.meta?.source ?? null;
        } catch { /* fail closed */ }
      }
    }
    const resolvedCodexHome = codexHome ?? (process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
    const effectiveLocks = writerLocks !== undefined
      ? writerLocks
      : discoverCodexWriterLocksSync(resolvedCodexHome, extId ? [extId] : null);
    const sessionExists = codexSessionExistsSync(resolvedCodexHome, extId, prov?.sourcePath ?? null);
    const resolvedCodexBin = codexBinaryAvailable === undefined ? isBinaryOnPath("codex") : Boolean(codexBinaryAvailable);
    const res = classifyCodexExecutability({
      cwd,
      archived: Boolean(chat.archivedAt),
      writerLocked: effectiveLocks instanceof Set ? effectiveLocks.has(extId) : Boolean(effectiveLocks?.[extId]),
      originator,
      source,
      threadSource,
      sessionExists,
      codexBinaryAvailable: resolvedCodexBin,
      isDirectory
    });
    return store.updateChat(chatId, {
      executionState: res.executionState,
      historyOnlyReason: res.historyOnlyReason,
      executionBinding: { ...chat.executionBinding, mode: res.executionState },
      metadata: { ...(chat.metadata ?? {}), originator, source, threadSource }
    }, { preserveUpdatedAt: true });
  }
  if (runner === "claude") {
    const extId = chat.executionBinding?.externalRef ?? null;
    const prov = (chat.provenance ?? []).find((p) => p.sourceKind === "claude" && p.sourcePath);
    let entrypoint = chat.metadata?.entrypoint ?? null;
    let conductorHosted = chat.metadata?.conductorHosted;
    if (conductorHosted === undefined || (!conductorHosted && !entrypoint)) {
      if (prov?.sourcePath && fs.existsSync(prov.sourcePath)) {
        try {
          const peek = parseClaudeTranscriptChunk(prov.sourcePath, { startByteOffset: 0, sessionId: extId ?? chatId });
          if (peek?.meta?.entrypoint && !entrypoint) entrypoint = peek.meta.entrypoint;
          if (peek?.meta?.conductorHosted) conductorHosted = true;
        } catch { /* fall through */ }
      }
      if (conductorHosted === undefined) {
        conductorHosted = entrypoint === "sdk-ts" || /\/\.?conductor\//i.test(String(cwd ?? ""));
      }
    }
    const resolvedClaudeHome = claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
    const livePeers = readLiveClaudePeers(resolvedClaudeHome, [], isPidAlive);
    const livePeer = extId ? (livePeers.get(extId) ?? null) : null;
    const sessionExists = claudeSessionExistsSync(resolvedClaudeHome, extId, prov?.sourcePath ?? null);
    const resolvedClaudeBin = claudeBinaryAvailable === undefined ? isBinaryOnPath("claude") : Boolean(claudeBinaryAvailable);
    const effectiveConductorHosted = Boolean(conductorHosted) || entrypoint === "sdk-ts";
    const res = classifyClaudeExecutability({
      cwd,
      livePeer,
      conductorHosted: effectiveConductorHosted,
      entrypoint,
      sessionExists,
      claudeBinaryAvailable: resolvedClaudeBin,
      isDirectory
    });
    return store.updateChat(chatId, {
      executionState: res.executionState,
      historyOnlyReason: res.historyOnlyReason,
      executionBinding: { ...chat.executionBinding, mode: res.executionState },
      metadata: {
        ...(chat.metadata ?? {}),
        conductorHosted: effectiveConductorHosted,
        ...(entrypoint ? { entrypoint } : {})
      }
    }, { preserveUpdatedAt: true });
  }
  return chat;
}
