// Paired remote-node chunked coding import capability + hub-side pull client.
// Secret file denylisting and text/field redaction happen ON THE SOURCE NODE
// before any payload crosses the network. Every chunk carries a SHA-256 digest
// and resumable watermark cursor so crashes/disconnects resume with 0 duplicates.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCanonicalId, provenanceKey } from "./store.js";
import { SUPPORTED_SOURCES, candidateMatchesSelection, discoverLocalSources, previewImport } from "./importers/index.js";
import { scanPaseoSource } from "./importers/paseo.js";
import { classifyCodexExecutability, codexSessionExistsSync, discoverCodexWriterLocksSync, isBinaryOnPath, scanCodexSource } from "./importers/codex.js";
import { classifyClaudeExecutability, claudeSessionExistsSync, readLiveClaudePeers, scanClaudeSource } from "./importers/claude.js";
import { scanConductorSource } from "./importers/conductor.js";
import { scanAntigravitySource } from "./importers/antigravity.js";
import { scanOpencodeSource } from "./importers/opencode.js";
import { redactCodingEvent, redactCodingText, stripSecretFields } from "./redact.js";

export const CODING_IMPORT_CAPABILITY_ID = "coding-import";
export const MAX_REMOTE_CHUNK_BYTES = 512_000;

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function byteSize(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function fitTextToBytes(text, maxUtf8Bytes) {
  const str = String(text ?? "");
  if (Buffer.byteLength(str, "utf8") <= maxUtf8Bytes) return str;
  const suffix = "…[truncated_for_remote_chunk]";
  const budget = Math.max(64, maxUtf8Bytes - Buffer.byteLength(suffix, "utf8"));
  let end = Math.min(str.length, budget);
  while (end > 0 && Buffer.byteLength(str.slice(0, end), "utf8") > budget) {
    end = Math.floor(end * 0.85);
  }
  return str.slice(0, Math.max(0, end)) + suffix;
}

function splitJsonStringForBudget(raw, chunkBudget) {
  const slices = [];
  let offset = 0;
  while (offset < raw.length) {
    let end = Math.min(raw.length, offset + chunkBudget);
    // Budget using JSON.stringify(slice) byte length so escaped quotes, backslashes,
    // and newlines inside the fragment envelope never exceed the advertised chunk bound.
    while (end > offset + 1 && Buffer.byteLength(JSON.stringify(raw.slice(offset, end)), "utf8") > chunkBudget) {
      const actual = Buffer.byteLength(JSON.stringify(raw.slice(offset, end)), "utf8");
      const ratio = Math.min(0.85, (chunkBudget / Math.max(actual, 1)) * 0.95);
      end = offset + Math.max(1, Math.floor((end - offset) * ratio));
    }
    if (end > offset && end < raw.length) {
      const code = raw.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= offset) end = offset + 1;
    slices.push(raw.slice(offset, end));
    offset = end;
  }
  return slices;
}

function splitEventForBudget(ev, maxEventBytes) {
  const clean = redactCodingEvent(ev).event;
  if (byteSize(clean) <= maxEventBytes) return [clean];
  // Transfer oversized events as explicit fragment envelopes and reassemble
  // losslessly on the hub before canonical persistence (never duplicating toolCalls
  // or splitting one logical message into multiple canonical events).
  const serialized = JSON.stringify(clean);
  const fragmentId = `evf_${sha256Hex(serialized).slice(0, 16)}`;
  const overhead = byteSize({ __eventFragment: true, fragmentId, chunkIndex: 999, chunkCount: 999, content: "" }) + 64;
  const chunkBudget = Math.max(256, maxEventBytes - overhead);
  const slices = splitJsonStringForBudget(serialized, chunkBudget);
  return slices.map((content, chunkIndex) => ({
    __eventFragment: true,
    fragmentId,
    chunkIndex,
    chunkCount: slices.length,
    content
  }));
}

function splitArtifactForBudget(art, maxArtifactBytes) {
  const name = String(art?.name ?? "artifact");
  const isJson = typeof art?.content !== "string";
  const rawContent = isJson
    ? JSON.stringify(stripSecretFields(art?.content ?? "").value)
    : redactCodingText(art.content).text;
  const candidate = { name, content: rawContent, isJson };
  if (byteSize(candidate) <= maxArtifactBytes) return [candidate];

  const overhead = byteSize({ name, content: "", isJson, chunkIndex: 999, chunkCount: 999 }) + 64;
  const chunkBudget = Math.max(256, maxArtifactBytes - overhead);
  const slices = splitJsonStringForBudget(rawContent, chunkBudget);
  return slices.map((content, chunkIndex) => ({
    name,
    content,
    isJson,
    chunkIndex,
    chunkCount: slices.length
  }));
}

function buildByteBoundedRecords({ metadata, events, artifacts, watermark, maxRecordBytes }) {
  const safeMax = Math.max(2048, maxRecordBytes);
  const metaOverhead = byteSize({ metadata, events: [], artifacts: [], watermark }) + 128;
  const payloadBudget = Math.max(1024, safeMax - metaOverhead);

  const expandedEvents = [];
  for (const ev of events ?? []) {
    expandedEvents.push(...splitEventForBudget(ev, payloadBudget));
  }
  const expandedArtifacts = [];
  for (const art of artifacts ?? []) {
    expandedArtifacts.push(...splitArtifactForBudget(art, payloadBudget));
  }

  const records = [];
  let curEvents = [];
  let curBytes = metaOverhead;

  for (const ev of expandedEvents) {
    const evBytes = byteSize(ev) + 2;
    if (curEvents.length > 0 && curBytes + evBytes > safeMax) {
      records.push({ metadata, events: curEvents, artifacts: [], watermark: null });
      curEvents = [];
      curBytes = metaOverhead;
    }
    curEvents.push(ev);
    curBytes += evBytes;
  }
  if (curEvents.length > 0) {
    records.push({ metadata, events: curEvents, artifacts: [], watermark: null });
  }

  let curArts = [];
  let curArtBytes = metaOverhead;
  for (const art of expandedArtifacts) {
    const artBytes = byteSize(art) + 2;
    if (curArts.length > 0 && curArtBytes + artBytes > safeMax) {
      records.push({ metadata, events: [], artifacts: curArts, watermark: null });
      curArts = [];
      curArtBytes = metaOverhead;
    }
    curArts.push(art);
    curArtBytes += artBytes;
  }
  if (curArts.length > 0) {
    records.push({ metadata, events: [], artifacts: curArts, watermark: null });
  }

  if (records.length === 0) {
    records.push({ metadata, events: [], artifacts: [], watermark });
  } else {
    records[records.length - 1].watermark = watermark;
  }
  return records;
}

function normalizeChunkPayload(items) {
  return items.map((item) => ({
    ...item,
    events: (item.events ?? []).map((ev) => (ev?.__eventFragment ? ev : redactCodingEvent(ev).event))
  }));
}

export function createCodingImportCapability({
  hostNodeId = "remote",
  roots = {},
  timelineFetcher = null,
  writerLocks = undefined,
  codexBinaryAvailable = undefined,
  claudeBinaryAvailable = undefined,
  isPidAlive = undefined,
  isDirectory = undefined,
  sessionTtlMs = 10 * 60_000,
  maxSessions = 4,
  maxStagedWatermarks = 16,
  now = () => Date.now()
} = {}) {
  // Active bounded pull sessions keyed by jobId so repeated pull_chunk calls
  // stream deterministic, already-redacted records with resumable offsets,
  // while expiring idle snapshots and capping memory on abandoned pulls.
  const sessions = new Map();
  const stagedWatermarks = new Map();
  const ttlMs = Math.max(1000, Number(sessionTtlMs) || 10 * 60_000);
  const sessionCap = Math.max(1, Number(maxSessions) || 4);
  const stagedCap = Math.max(1, Number(maxStagedWatermarks) || 16);
  const pruneState = () => {
    const cutoff = now() - ttlMs;
    for (const [k, s] of sessions.entries()) {
      if ((s.lastAccessedAt ?? 0) <= cutoff) sessions.delete(k);
    }
    for (const [k, w] of stagedWatermarks.entries()) {
      if ((w.lastAccessedAt ?? 0) <= cutoff) stagedWatermarks.delete(k);
    }
    while (sessions.size > sessionCap) {
      const oldestKey = sessions.keys().next().value;
      sessions.delete(oldestKey);
    }
    while (stagedWatermarks.size > stagedCap) {
      const oldestKey = stagedWatermarks.keys().next().value;
      stagedWatermarks.delete(oldestKey);
    }
  };
  const resolveCodexBin = () => (codexBinaryAvailable === undefined ? isBinaryOnPath("codex") : Boolean(codexBinaryAvailable));
  const resolveClaudeBin = () => (claudeBinaryAvailable === undefined ? isBinaryOnPath("claude") : Boolean(claudeBinaryAvailable));

  async function buildSession({ jobId, sources, selection, watermarks = {}, maxRecordBytes = MAX_REMOTE_CHUNK_BYTES }) {
    const activeSources = Array.isArray(sources) && sources.length ? sources : [...SUPPORTED_SOURCES];
    const sinceMs = selection?.since ? (Date.parse(selection.since) || 0) : 0;
    const includeArchived = selection?.includeArchived !== false;
    const scans = [];
    if (activeSources.includes("paseo")) {
      scans.push(await scanPaseoSource({
        paseoHome: roots.paseoHome,
        codexHome: roots.codexHome,
        claudeHome: roots.claudeHome,
        hostNodeId,
        serverId: roots.paseoServerId ?? hostNodeId,
        timelineFetcher,
        includeArchived,
        includeThinking: selection?.includeThinking === true,
        sinceMs
      }));
    }
    if (activeSources.includes("codex")) {
      scans.push(await scanCodexSource({
        codexHome: roots.codexHome,
        hostNodeId,
        includeArchived,
        sinceMs,
        writerLocks,
        codexBinaryAvailable,
        isDirectory
      }));
    }
    if (activeSources.includes("claude")) {
      scans.push(await scanClaudeSource({
        claudeHome: roots.claudeHome,
        hostNodeId,
        includeSubagents: selection?.includeSubagents !== false,
        includeThinking: selection?.includeThinking === true,
        sinceMs,
        claudeBinaryAvailable,
        isPidAlive,
        isDirectory
      }));
    }
    if (activeSources.includes("conductor")) {
      const hasExplicitOtherRoots = Boolean(roots.paseoHome || roots.codexHome || roots.claudeHome || roots.antigravityDir || roots.opencodeDir);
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
        codexHome: roots.codexHome,
        claudeHome: roots.claudeHome,
        hostNodeId,
        includeArchived,
        includeThinking: selection?.includeThinking === true,
        sinceMs
      }));
    }
    if (activeSources.includes("antigravity")) {
      const hasExplicitOtherRoots = Boolean(
        roots.paseoHome || roots.codexHome || roots.claudeHome
        || roots.conductorDir || roots.conductorWorkspacesDir || roots.conductorDb
        || roots.opencodeDir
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
        includeThinking: selection?.includeThinking === true,
        sinceMs
      }));
    }
    if (activeSources.includes("opencode")) {
      const hasExplicitOtherRoots = Boolean(
        roots.paseoHome || roots.codexHome || roots.claudeHome
        || roots.conductorDir || roots.conductorWorkspacesDir || roots.conductorDb
        || roots.antigravityDir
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
        includeThinking: selection?.includeThinking === true,
        sinceMs
      }));
    }

    const privacy = { skippedSecretFiles: [], droppedFields: [], redactedTokens: 0 };
    const flatRecords = [];
    for (const scan of scans) {
      privacy.skippedSecretFiles.push(...(scan.skippedSecretFiles ?? []));
      privacy.droppedFields.push(...(scan.droppedFields ?? []));
      privacy.redactedTokens += scan.redactedTokens ?? 0;

      for (const c of scan.candidates) {
        if (!candidateMatchesSelection(c, selection)) continue;
        const wmKey = provenanceKey(c.sourceKind, hostNodeId, c.externalId);
        const startByteOffset = Number(watermarks?.[wmKey]?.byteOffset ?? 0) || 0;
        const expectedInode = watermarks?.[wmKey]?.inode ?? null;
        const loaded = await c.loadEvents({ startByteOffset, expectedInode });
        privacy.redactedTokens += loaded?.redactedTokens ?? 0;

        // Flatten into byte-bounded records so even oversized chats, messages,
        // or artifacts stay strictly inside `maxBytes` and the node transport cap.
        const events = loaded?.events ?? [];
        const metadata = {
          sourceKind: c.sourceKind,
          hostNodeId,
          externalId: c.externalId,
          aliases: c.aliases ?? [],
          title: c.title,
          project: c.project,
          workspace: c.workspace,
          provider: c.provider,
          model: c.model,
          status: c.status,
          archivedAt: c.archivedAt,
          executionState: c.executionState,
          historyOnlyReason: c.historyOnlyReason,
          executionBinding: c.executionBinding,
          prRefs: c.prRefs ?? [],
          metadata: c.metadata ?? {},
          createdAt: c.createdAt,
          updatedAt: c.updatedAt
        };
        const watermark = typeof loaded?.nextByteOffset === "number"
          ? {
              key: wmKey,
              hostNodeId,
              sourceKind: c.sourceKind,
              externalId: c.externalId,
              inode: loaded.inode ?? 0,
              byteOffset: loaded.nextByteOffset
            }
          : null;

        flatRecords.push(...buildByteBoundedRecords({
          metadata,
          events,
          artifacts: loaded?.artifacts ?? [],
          watermark,
          maxRecordBytes
        }));
      }
    }

    const session = {
      jobId: jobId ?? createCanonicalId("imp"),
      records: flatRecords,
      lastAccessedAt: now(),
      privacy: {
        skippedSecretFiles: [...new Set(privacy.skippedSecretFiles)].sort(),
        droppedFields: [...new Set(privacy.droppedFields)].sort(),
        redactedTokens: privacy.redactedTokens
      }
    };
    sessions.delete(session.jobId);
    sessions.set(session.jobId, session);
    pruneState();
    return session;
  }

  return {
    get activeSessionCount() {
      pruneState();
      return sessions.size;
    },
    async health() {
      return {
        capability: {
          id: CODING_IMPORT_CAPABILITY_ID,
          ready: true,
          operations: ["discover", "preview", "set_watermarks", "pull_chunk", "verify_resumable", "check_writer_locks"],
          detail: "Read-only redacted coding history importer for paired hosts."
        }
      };
    },

    async invoke(operation, payload = {}) {
      if (operation === "discover") {
        return discoverLocalSources({
          hostNodeId,
          sources: payload.sources,
          selection: payload.selection,
          roots: { ...roots, paseoServerId: roots.paseoServerId ?? hostNodeId },
          timelineFetcher,
          writerLocks,
          codexBinaryAvailable,
          claudeBinaryAvailable,
          isPidAlive,
          isDirectory
        });
      }
      if (operation === "preview") {
        return previewImport({
          hostNodeId,
          sources: payload.sources,
          selection: payload.selection,
          roots: { ...roots, paseoServerId: roots.paseoServerId ?? hostNodeId },
          timelineFetcher,
          writerLocks,
          codexBinaryAvailable,
          claudeBinaryAvailable,
          isPidAlive,
          isDirectory
        });
      }
      if (operation === "set_watermarks") {
        pruneState();
        const jid = String(payload.jobId ?? "").trim();
        if (!jid) throw new Error("set_watermarks requires jobId");
        const existing = stagedWatermarks.get(jid)?.watermarks ?? {};
        const incoming = payload.watermarks && typeof payload.watermarks === "object" ? payload.watermarks : {};
        const merged = { ...existing, ...incoming };
        stagedWatermarks.delete(jid);
        stagedWatermarks.set(jid, { watermarks: merged, lastAccessedAt: now() });
        pruneState();
        return { jobId: jid, count: Object.keys(merged).length };
      }
      if (operation === "pull_chunk") {
        pruneState();
        const maxBytes = Math.max(2048, Math.min(MAX_REMOTE_CHUNK_BYTES, Number(payload.maxBytes) || MAX_REMOTE_CHUNK_BYTES));
        const startIdx = Math.max(0, Number(payload.cursor ?? 0) || 0);
        let session = payload.jobId ? sessions.get(payload.jobId) : null;
        if (session) {
          session.lastAccessedAt = now();
          sessions.delete(session.jobId);
          sessions.set(session.jobId, session);
        } else {
          if (startIdx > 0) {
            const err = new Error("import_snapshot_expired: remote import snapshot expired; restart pull from committed watermarks");
            err.code = "import_snapshot_expired";
            err.status = 409;
            throw err;
          }
          const staged = payload.jobId ? (stagedWatermarks.get(payload.jobId)?.watermarks ?? {}) : {};
          const mergedWatermarks = { ...staged, ...(payload.watermarks ?? {}) };
          session = await buildSession({
            jobId: payload.jobId,
            sources: payload.sources,
            selection: payload.selection,
            watermarks: mergedWatermarks,
            maxRecordBytes: Math.max(2048, maxBytes - 512)
          });
        }

        const items = [];
        let bytes = 2; // JSON array brackets
        let idx = startIdx;
        while (idx < session.records.length) {
          const rec = session.records[idx];
          const size = byteSize(rec) + (items.length > 0 ? 1 : 0);
          if (items.length > 0 && bytes + size > maxBytes) break;
          items.push(rec);
          bytes += size;
          idx += 1;
        }

        const safeItems = normalizeChunkPayload(items);
        const serialized = JSON.stringify(safeItems);
        const hasMore = idx < session.records.length;
        if (!hasMore) {
          sessions.delete(session.jobId);
          stagedWatermarks.delete(session.jobId);
        }

        return {
          jobId: session.jobId,
          hostNodeId,
          cursor: startIdx,
          nextCursor: hasMore ? idx : null,
          hasMore,
          chunkSha256: sha256Hex(serialized),
          items: safeItems,
          privacy: session.privacy
        };
      }
      if (operation === "check_writer_locks") {
        const resolvedCodexHome = roots.codexHome ?? (process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
        const resolvedClaudeHome = roots.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
        const codexLocks = writerLocks !== undefined
          ? (writerLocks instanceof Set ? [...writerLocks] : Object.keys(writerLocks ?? {}).filter((k) => writerLocks[k]))
          : [...discoverCodexWriterLocksSync(resolvedCodexHome, Array.isArray(payload.codexIds) ? payload.codexIds : null)];
        const claudePeers = readLiveClaudePeers(resolvedClaudeHome, [], isPidAlive);
        const checkDir = isDirectory ?? ((dir) => {
          try { return Boolean(dir && fs.statSync(dir).isDirectory()); } catch { return false; }
        });
        const cwdExists = payload.cwd !== undefined
          ? (typeof payload.cwd === "string" && payload.cwd.trim() ? Boolean(checkDir(payload.cwd)) : false)
          : null;
        return {
          hostNodeId,
          codexLocks,
          claudePeers: Object.fromEntries(claudePeers.entries()),
          ...(cwdExists !== null ? { cwdExists } : {})
        };
      }
      if (operation === "verify_resumable") {
        const checkedAt = new Date().toISOString();
        const classifyOne = (target) => {
          const runner = String(target?.runner ?? target?.sourceKind ?? target?.provider ?? "").toLowerCase();
          const cwd = target?.cwd ?? null;
          const archived = Boolean(target?.archived);
          const extId = target?.externalId ?? target?.externalRef ?? null;
          const meta = target?.metadata ?? {};
          if (runner === "conductor") {
            return {
              executionState: "history_only",
              historyOnlyReason: archived ? "archived" : "conductor_hosted"
            };
          }
          if (runner === "antigravity") {
            return {
              executionState: "history_only",
              historyOnlyReason: archived ? "archived" : "antigravity_hosted"
            };
          }
          if (runner === "opencode") {
            return {
              executionState: "history_only",
              historyOnlyReason: archived ? "archived" : "opencode_hosted"
            };
          }
          if (runner === "paseo") {
            return archived
              ? { executionState: "history_only", historyOnlyReason: "paseo_archived" }
              : { executionState: "linked_live", historyOnlyReason: null };
          }
          if (runner === "direct") {
            if (archived) return { executionState: "history_only", historyOnlyReason: "archived" };
            const checkDir = isDirectory ?? ((dir) => {
              try { return Boolean(dir && fs.statSync(dir).isDirectory()); } catch { return false; }
            });
            if (!checkDir(cwd)) return { executionState: "history_only", historyOnlyReason: "cwd_missing_on_host" };
            const directProvider = String(target?.provider ?? meta.provider ?? "codex").toLowerCase();
            if (directProvider === "claude" && !resolveClaudeBin()) {
              return { executionState: "history_only", historyOnlyReason: "claude_binary_missing" };
            }
            if (directProvider !== "claude" && !resolveCodexBin()) {
              return { executionState: "history_only", historyOnlyReason: "codex_binary_missing" };
            }
            return { executionState: "direct_owned", historyOnlyReason: null };
          }
          if (runner === "codex") {
            const resolvedCodexHome = roots.codexHome ?? (process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
            const effectiveLocks = writerLocks !== undefined
              ? writerLocks
              : discoverCodexWriterLocksSync(
                  resolvedCodexHome,
                  extId ? [extId] : null
                );
            const sessionExists = codexSessionExistsSync(resolvedCodexHome, extId, target?.sourcePath ?? null);
            return classifyCodexExecutability({
              cwd,
              archived,
              writerLocked: effectiveLocks instanceof Set ? effectiveLocks.has(extId) : Boolean(effectiveLocks?.[extId]),
              originator: meta.originator ?? null,
              source: meta.source ?? null,
              threadSource: meta.threadSource ?? null,
              sessionExists,
              codexBinaryAvailable: resolveCodexBin(),
              ...(isDirectory ? { isDirectory } : {})
            });
          }
          if (runner === "claude") {
            const resolvedClaudeHome = roots.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
            const livePeers = readLiveClaudePeers(resolvedClaudeHome, [], isPidAlive);
            const livePeer = extId ? (livePeers.get(extId) ?? null) : null;
            const sessionExists = claudeSessionExistsSync(resolvedClaudeHome, extId, target?.sourcePath ?? null);
            const entrypoint = meta.entrypoint ?? null;
            return classifyClaudeExecutability({
              cwd,
              livePeer,
              conductorHosted: (meta.conductorHosted !== undefined
                ? Boolean(meta.conductorHosted)
                : /\/\.?conductor\//i.test(String(cwd ?? "")))
                || entrypoint === "sdk-ts",
              entrypoint,
              sessionExists,
              claudeBinaryAvailable: resolveClaudeBin(),
              ...(isDirectory ? { isDirectory } : {})
            });
          }
          return { executionState: "history_only", historyOnlyReason: "unsupported_runner" };
        };

        if (payload.chat || payload.runner || payload.provider) {
          const target = payload.chat ?? payload;
          const verdict = classifyOne(target);
          return {
            hostNodeId,
            checkedAt,
            ...verdict,
            codexBinaryAvailable: resolveCodexBin(),
            claudeBinaryAvailable: resolveClaudeBin()
          };
        }
        const refs = Array.isArray(payload.externalRefs) ? payload.externalRefs : [];
        return {
          hostNodeId,
          results: refs.map((ref) => ({
            externalId: ref.externalId,
            sourceKind: ref.sourceKind,
            checkedAt,
            ...classifyOne(ref),
            codexBinaryAvailable: resolveCodexBin(),
            claudeBinaryAvailable: resolveClaudeBin()
          }))
        };
      }
      throw new Error(`Unsupported coding-import operation: ${operation}`);
    }
  };
}

export async function pullRemoteImport({
  store,
  dispatch,
  hostNodeId,
  sources = [...SUPPORTED_SOURCES],
  selection = {},
  maxChunkBytes = MAX_REMOTE_CHUNK_BYTES,
  jobId = null,
  abortAfterChunks = Infinity
} = {}) {
  if (!store) throw new Error("pullRemoteImport requires a CodingStore.");
  if (typeof dispatch !== "function") throw new Error("pullRemoteImport requires a node dispatch function.");
  if (!hostNodeId) throw new Error("pullRemoteImport requires hostNodeId.");

  // Gather compact watermarks scoped to the requested sources so outbound node
  // commands stay strictly beneath the 256 KiB NodeControlBroker transport cap.
  const activeSourceSet = new Set(Array.isArray(sources) && sources.length ? sources : [...SUPPORTED_SOURCES]);
  const includeThinking = selection?.includeThinking === true;
  const MAX_WATERMARK_BATCH_BYTES = 64_000;
  const buildFilteredWatermarks = () => {
    const out = {};
    for (const [k, wm] of store.watermarks.entries()) {
      if (wm?.hostNodeId !== hostNodeId) continue;
      const wmSource = wm?.sourceKind ?? String(k).split("|")[0];
      if (!activeSourceSet.has(wmSource)) continue;
      const prevByteOffset = Number(wm.byteOffset ?? 0) || 0;
      const prevThinkingCovered = wm?.thinkingCoveredByteOffset != null
        ? (Number(wm.thinkingCoveredByteOffset) || 0)
        : (wm?.includeThinking === true ? prevByteOffset : 0);
      const tracksThinking = wmSource === "claude" || wm?.thinkingCoveredByteOffset != null;
      const needsThinkingBackfill = tracksThinking
        && includeThinking
        && prevThinkingCovered < prevByteOffset;
      out[k] = {
        byteOffset: needsThinkingBackfill ? Math.min(prevByteOffset, prevThinkingCovered) : prevByteOffset,
        inode: Number(wm.inode ?? 0) || 0
      };
    }
    return out;
  };

  let activeJobId = jobId ?? createCanonicalId("imp");
  const prepareWatermarksForSession = async (targetJobId) => {
    const filtered = buildFilteredWatermarks();
    if (byteSize(filtered) <= MAX_WATERMARK_BATCH_BYTES) return filtered;
    // Stage watermarks in bounded batches via `set_watermarks` before pulling chunks.
    let batch = {};
    let batchBytes = 2;
    for (const [k, v] of Object.entries(filtered)) {
      const entryBytes = byteSize({ [k]: v });
      if (Object.keys(batch).length > 0 && batchBytes + entryBytes > MAX_WATERMARK_BATCH_BYTES) {
        await dispatch(hostNodeId, CODING_IMPORT_CAPABILITY_ID, "set_watermarks", {
          jobId: targetJobId,
          watermarks: batch
        });
        batch = {};
        batchBytes = 2;
      }
      batch[k] = v;
      batchBytes += entryBytes;
    }
    if (Object.keys(batch).length > 0) {
      await dispatch(hostNodeId, CODING_IMPORT_CAPABILITY_ID, "set_watermarks", {
        jobId: targetJobId,
        watermarks: batch
      });
    }
    return {};
  };

  let inlineWatermarks = await prepareWatermarksForSession(activeJobId);
  let snapshotJobId = activeJobId;
  let sendWatermarksNext = true;
  let snapshotRestarts = 0;
  const MAX_SNAPSHOT_RESTARTS = 3;

  let cursor = 0;
  let chunksPulled = 0;
  let eventsAppended = 0;
  let eventsDeduped = 0;
  let newChats = 0;
  let dedupedAliases = 0;
  let lastPrivacy = { skippedSecretFiles: [], droppedFields: [], redactedTokens: 0 };
  const pendingArtifacts = new Map();
  const pendingEventFragments = new Map();

  store.saveImportJob({
    jobId: activeJobId,
    hostNodeId,
    sources,
    selection,
    status: "running",
    chunksPulled: 0
  });

  try {
  while (chunksPulled < abortAfterChunks) {
    let chunk;
    try {
      chunk = await dispatch(hostNodeId, CODING_IMPORT_CAPABILITY_ID, "pull_chunk", {
        jobId: snapshotJobId,
        sources,
        selection,
        watermarks: sendWatermarksNext ? inlineWatermarks : {},
        cursor,
        maxBytes: maxChunkBytes
      });
      sendWatermarksNext = false;
    } catch (pullErr) {
      const isExpired = pullErr?.code === "import_snapshot_expired"
        || /import_snapshot_expired/i.test(String(pullErr?.message ?? ""));
      if (isExpired && cursor > 0 && snapshotRestarts < MAX_SNAPSHOT_RESTARTS) {
        snapshotRestarts += 1;
        cursor = 0;
        pendingArtifacts.clear();
        pendingEventFragments.clear();
        snapshotJobId = createCanonicalId("imp");
        inlineWatermarks = await prepareWatermarksForSession(snapshotJobId);
        sendWatermarksNext = true;
        continue;
      }
      throw pullErr;
    }

    const expectedHash = sha256Hex(JSON.stringify(chunk.items ?? []));
    if (chunk.chunkSha256 !== expectedHash) {
      throw new Error(`Remote import chunk checksum mismatch on host ${hostNodeId}`);
    }

    snapshotJobId = chunk.jobId ?? snapshotJobId;
    if (chunk.privacy) lastPrivacy = chunk.privacy;

    for (const item of chunk.items ?? []) {
      const m = item.metadata;
      const primaryKey = provenanceKey(m.sourceKind, hostNodeId, m.externalId);
      const aliasKeys = [
        primaryKey,
        ...(m.aliases ?? []).map((a) => provenanceKey(a.sourceKind, hostNodeId, a.externalId))
      ];

      let chatId = null;
      for (const k of aliasKeys) {
        const [kind, host, extId] = k.split("|");
        const found = store.resolveProvenance(kind, host, extId);
        if (found) { chatId = found; break; }
      }

      const existing = chatId ? store.getChat(chatId) : null;
      if (!existing) chatId = null;

      let project = null;
      let workspace = null;
      const upsertOwnership = () => {
        const sharedOwner = (m.workspace?.cwd || m.workspace?.externalWorkspaceId)
          ? store.resolveSharedWorkspaceOwner?.({
              hostNodeId,
              cwd: m.workspace.cwd ?? null,
              externalWorkspaceId: m.workspace.externalWorkspaceId ?? null,
              excludeChatId: chatId
            }) ?? null
          : null;

        project = sharedOwner?.project ?? store.upsertProject({
          repoSlug: m.project?.repoSlug ?? null,
          name: m.project?.name ?? "General",
          rootPath: m.project?.rootPath ?? null,
          hostNodeId
        });
        workspace = m.workspace?.cwd || m.workspace?.externalWorkspaceId
          ? store.upsertWorkspace({
              projectId: project.projectId,
              hostNodeId,
              cwd: m.workspace.cwd ?? null,
              worktreeRoot: m.workspace.worktreeRoot ?? null,
              kind: m.workspace.kind ?? "local_checkout",
              branch: m.workspace.branch ?? null,
              baseBranch: m.workspace.baseBranch ?? null,
              displayName: m.workspace.displayName ?? null,
              externalWorkspaceId: m.workspace.externalWorkspaceId ?? null,
              prRefs: m.prRefs ?? [],
              reparentForChatId: chatId
            })
          : null;
      };

      if (!chatId) {
        upsertOwnership();
        const created = store.createChat({
          projectId: project.projectId,
          workspaceId: workspace?.workspaceId ?? null,
          hostNodeId,
          title: m.title,
          executionState: m.executionState,
          historyOnlyReason: m.historyOnlyReason,
          executionBinding: m.executionBinding,
          provenance: [{ sourceKind: m.sourceKind, hostNodeId, externalId: m.externalId, role: "primary_writer" }],
          prRefs: m.prRefs ?? [],
          branch: m.workspace?.branch ?? null,
          provider: m.provider,
          model: m.model,
          status: m.status,
          archivedAt: m.archivedAt,
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
          metadata: m.metadata ?? {}
        });
        chatId = created.chatId;
        for (const alias of m.aliases ?? []) {
          store.provenanceMap.set(provenanceKey(alias.sourceKind, hostNodeId, alias.externalId), chatId);
        }
        store._saveProvenanceMap();
        newChats += 1;
      } else {
        const alreadyHas = (existing.provenance ?? []).some(
          (p) => provenanceKey(p.sourceKind, p.hostNodeId ?? existing.hostNodeId, p.externalId) === primaryKey
        );
        const retiredRefs = Array.isArray(existing.metadata?.failoverRetiredRefs) ? existing.metadata.failoverRetiredRefs : [];
        const isRetiredPredecessor = retiredRefs.includes(primaryKey)
          || (Boolean(existing.metadata?.failoverSuccessorRef)
            && existing.executionBinding?.runner === m.sourceKind
            && existing.executionBinding?.externalRef
            && existing.executionBinding.externalRef !== m.externalId);
        const existingPrimaryRunner = existing.executionBinding?.runner
          ?? (existing.provenance ?? []).find((p) => p.role === "primary_writer")?.sourceKind
          ?? null;
        const isSecondaryBackfill = isRetiredPredecessor
          || (existing.executionBinding?.runner === "paseo"
            && existing.executionState === "linked_live"
            && m.sourceKind !== "paseo");
        const isPrimarySource = !isRetiredPredecessor
          && (m.sourceKind === "paseo" || !existingPrimaryRunner || m.sourceKind === existingPrimaryRunner);

        if (!isSecondaryBackfill && isPrimarySource) {
          upsertOwnership();
        }

        if (!alreadyHas) {
          dedupedAliases += 1;
          store.linkProvenance(chatId, {
            sourceKind: m.sourceKind,
            hostNodeId,
            externalId: m.externalId,
            role: isSecondaryBackfill ? "transcript_backfill" : "primary_writer"
          });
        }
        if (Array.isArray(m.aliases) && m.aliases.length > 0) {
          let addedAlias = false;
          for (const alias of m.aliases) {
            if (!alias?.sourceKind || !alias?.externalId) continue;
            const aliasKey = provenanceKey(alias.sourceKind, hostNodeId, alias.externalId);
            if (!store.provenanceMap.has(aliasKey)) {
              store.provenanceMap.set(aliasKey, chatId);
              addedAlias = true;
            }
          }
          if (addedAlias) store._saveProvenanceMap();
        }
        const mergedMetadata = {
          ...(existing.metadata ?? {}),
          ...(m.metadata ?? {})
        };
        const patch = {
          prRefs: m.prRefs ?? [],
          ...(Object.keys(mergedMetadata).length ? { metadata: mergedMetadata } : {}),
          ...(m.workspace?.branch && !existing.branch ? { branch: m.workspace.branch } : {}),
          ...(m.model && !existing.model ? { model: m.model } : {})
        };
        if (!isSecondaryBackfill && isPrimarySource) {
          patch.executionState = m.executionState;
          patch.historyOnlyReason = m.historyOnlyReason;
          patch.executionBinding = m.executionBinding;
          if (typeof m.title === "string" && m.title.trim()) patch.title = m.title;
          if (project?.projectId) patch.projectId = project.projectId;
          if (workspace?.workspaceId) patch.workspaceId = workspace.workspaceId;
          if (m.workspace?.branch) patch.branch = m.workspace.branch;
          if (m.model) patch.model = m.model;
          if (m.status !== undefined) patch.status = m.status;
          if (m.archivedAt !== undefined) patch.archivedAt = m.archivedAt;
          if (m.workspace?.branch) patch.branch = m.workspace.branch;
          if (m.model) patch.model = m.model;
        }
        if (m.updatedAt && String(m.updatedAt) > String(existing.updatedAt ?? "")) {
          patch.updatedAt = m.updatedAt;
        }
        store.updateChat(chatId, patch, { preserveUpdatedAt: true });
      }

      for (const ev of item.events ?? []) {
        let readyEvent = ev;
        if (ev?.__eventFragment && Number.isInteger(ev.chunkCount) && ev.chunkCount > 1 && Number.isInteger(ev.chunkIndex)) {
          const fKey = `${chatId}\0${ev.fragmentId}`;
          let entry = pendingEventFragments.get(fKey);
          if (!entry || entry.chunkCount !== ev.chunkCount) {
            entry = { chunkCount: ev.chunkCount, parts: new Array(ev.chunkCount), received: 0 };
            pendingEventFragments.set(fKey, entry);
          }
          if (entry.parts[ev.chunkIndex] === undefined) {
            entry.parts[ev.chunkIndex] = String(ev.content ?? "");
            entry.received += 1;
          }
          if (entry.received < entry.chunkCount) {
            continue;
          }
          const fullJson = entry.parts.join("");
          pendingEventFragments.delete(fKey);
          try {
            readyEvent = JSON.parse(fullJson);
          } catch {
            continue;
          }
        }
        const res = await store.appendEvent(chatId, { ...readyEvent, provenanceId: readyEvent.provenanceId ?? primaryKey }, { dedupe: true });
        if (res.appended) eventsAppended += 1;
        else if (res.deduped) eventsDeduped += 1;
      }
      for (const art of item.artifacts ?? []) {
        if (Number.isInteger(art.chunkCount) && art.chunkCount > 1 && Number.isInteger(art.chunkIndex)) {
          const key = `${chatId}\0${art.name}`;
          let entry = pendingArtifacts.get(key);
          if (!entry || entry.chunkCount !== art.chunkCount) {
            entry = { chunkCount: art.chunkCount, isJson: Boolean(art.isJson), parts: new Array(art.chunkCount), received: 0 };
            pendingArtifacts.set(key, entry);
          }
          if (entry.parts[art.chunkIndex] === undefined) {
            entry.parts[art.chunkIndex] = String(art.content ?? "");
            entry.received += 1;
          }
          if (entry.received >= entry.chunkCount) {
            const fullRaw = entry.parts.join("");
            pendingArtifacts.delete(key);
            let finalContent = fullRaw;
            if (entry.isJson) {
              try { finalContent = JSON.parse(fullRaw); } catch { finalContent = fullRaw; }
            }
            store.writeArtifact(chatId, art.name, finalContent);
          }
        } else {
          let finalContent = art.content;
          if (art.isJson && typeof finalContent === "string") {
            try { finalContent = JSON.parse(finalContent); } catch { /* keep string */ }
          }
          store.writeArtifact(chatId, art.name, finalContent);
        }
      }
      if (item.watermark?.key) {
        const prevWm = store.getWatermark(item.watermark.key);
        const nextByteOffset = Number(item.watermark.byteOffset ?? 0) || 0;
        const prevByteOffset = Number(prevWm?.byteOffset ?? 0) || 0;
        const prevThinkingCovered = prevWm?.thinkingCoveredByteOffset != null
          ? (Number(prevWm.thinkingCoveredByteOffset) || 0)
          : (prevWm?.includeThinking === true ? prevByteOffset : 0);
        const inodeChanged = Boolean(prevWm?.inode && item.watermark.inode && Number(prevWm.inode) !== Number(item.watermark.inode));
        const baseThinkingCovered = inodeChanged ? 0 : Math.min(prevThinkingCovered, nextByteOffset);
        const nextThinkingCovered = includeThinking ? nextByteOffset : baseThinkingCovered;
        const tracksThinking = m.sourceKind === "claude"
          || prevWm?.thinkingCoveredByteOffset != null
          || (m.sourceKind === "paseo" && (m.aliases ?? []).some((a) => a.sourceKind === "claude"));
        store.saveWatermark(item.watermark.key, {
          ...item.watermark,
          ...(tracksThinking
            ? {
                includeThinking: nextThinkingCovered >= nextByteOffset,
                thinkingCoveredByteOffset: nextThinkingCovered
              }
            : {})
        });
      }
    }

    chunksPulled += 1;
    if (!chunk.hasMore || chunk.nextCursor == null) {
      return store.saveImportJob({
        jobId: activeJobId,
        hostNodeId,
        sources,
        selection,
        status: "completed",
        chunksPulled,
        counts: { newChats, dedupedAliases, eventsAppended, eventsDeduped },
        privacy: lastPrivacy
      });
    }
    cursor = chunk.nextCursor;
  }

  return store.saveImportJob({
    jobId: activeJobId,
    hostNodeId,
    sources,
    selection,
    status: "paused",
    resumeCursor: cursor,
    chunksPulled,
    counts: { newChats, dedupedAliases, eventsAppended, eventsDeduped },
    privacy: lastPrivacy
  });
  } catch (err) {
    store.saveImportJob({
      jobId: activeJobId,
      hostNodeId,
      sources,
      selection,
      status: "failed",
      error: redactCodingText(String(err?.message ?? err ?? "remote_import_failed")).text,
      resumeCursor: cursor,
      chunksPulled,
      counts: { newChats, dedupedAliases, eventsAppended, eventsDeduped },
      privacy: lastPrivacy
    });
    throw err;
  }
}
