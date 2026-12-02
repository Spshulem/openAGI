// Paired remote-node chunked coding import capability + hub-side pull client.
// Secret file denylisting and text/field redaction happen ON THE SOURCE NODE
// before any payload crosses the network. Every chunk carries a SHA-256 digest
// and resumable watermark cursor so crashes/disconnects resume with 0 duplicates.

import crypto from "node:crypto";
import { createCanonicalId, provenanceKey } from "./store.js";
import { discoverLocalSources, previewImport } from "./importers/index.js";
import { scanPaseoSource } from "./importers/paseo.js";
import { scanCodexSource } from "./importers/codex.js";
import { scanClaudeSource } from "./importers/claude.js";
import { redactCodingEvent } from "./redact.js";

export const CODING_IMPORT_CAPABILITY_ID = "coding-import";
export const MAX_REMOTE_CHUNK_BYTES = 512_000;

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function normalizeChunkPayload(items) {
  return items.map((item) => ({
    ...item,
    events: (item.events ?? []).map((ev) => redactCodingEvent(ev).event)
  }));
}

export function createCodingImportCapability({
  hostNodeId = "remote",
  roots = {},
  timelineFetcher = null,
  writerLocks = undefined,
  codexBinaryAvailable = true,
  claudeBinaryAvailable = true,
  isPidAlive = undefined,
  isDirectory = undefined
} = {}) {
  // Active bounded pull sessions keyed by jobId so repeated pull_chunk calls
  // stream deterministic, already-redacted records with resumable offsets.
  const sessions = new Map();

  async function buildSession({ jobId, sources, selection, watermarks = {} }) {
    const activeSources = Array.isArray(sources) && sources.length ? sources : ["paseo", "codex", "claude"];
    const sinceMs = selection?.since ? (Date.parse(selection.since) || 0) : 0;
    const includeArchived = selection?.includeArchived !== false;
    const scans = [];
    if (activeSources.includes("paseo")) {
      scans.push(await scanPaseoSource({
        paseoHome: roots.paseoHome,
        hostNodeId,
        serverId: roots.paseoServerId ?? hostNodeId,
        timelineFetcher,
        includeArchived,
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
        sinceMs,
        claudeBinaryAvailable,
        isPidAlive,
        isDirectory
      }));
    }

    const privacy = { skippedSecretFiles: [], droppedFields: [], redactedTokens: 0 };
    const flatRecords = [];
    for (const scan of scans) {
      privacy.skippedSecretFiles.push(...(scan.skippedSecretFiles ?? []));
      privacy.droppedFields.push(...(scan.droppedFields ?? []));
      privacy.redactedTokens += scan.redactedTokens ?? 0;

      for (const c of scan.candidates) {
        const wmKey = provenanceKey(c.sourceKind, hostNodeId, c.externalId);
        const startByteOffset = Number(watermarks?.[wmKey]?.byteOffset ?? 0) || 0;
        const loaded = await c.loadEvents({ startByteOffset });
        privacy.redactedTokens += loaded?.redactedTokens ?? 0;

        // Flatten into event slices so even a single huge chat streams across
        // bounded chunks safely.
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

        if (events.length === 0) {
          flatRecords.push({
            metadata,
            events: [],
            artifacts: loaded?.artifacts ?? [],
            watermark
          });
        } else {
          // Split large event arrays into small sub-batches for chunking.
          const BATCH = 50;
          for (let i = 0; i < events.length; i += BATCH) {
            const isLast = i + BATCH >= events.length;
            flatRecords.push({
              metadata,
              events: events.slice(i, i + BATCH),
              artifacts: isLast ? (loaded?.artifacts ?? []) : [],
              watermark: isLast ? watermark : null
            });
          }
        }
      }
    }

    const session = {
      jobId: jobId ?? createCanonicalId("imp"),
      records: flatRecords,
      privacy: {
        skippedSecretFiles: [...new Set(privacy.skippedSecretFiles)].sort(),
        droppedFields: [...new Set(privacy.droppedFields)].sort(),
        redactedTokens: privacy.redactedTokens
      }
    };
    sessions.set(session.jobId, session);
    return session;
  }

  return {
    async health() {
      return {
        capability: {
          id: CODING_IMPORT_CAPABILITY_ID,
          ready: true,
          operations: ["discover", "preview", "pull_chunk", "verify_resumable"],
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
          roots,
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
          roots,
          timelineFetcher,
          writerLocks,
          codexBinaryAvailable,
          claudeBinaryAvailable,
          isPidAlive,
          isDirectory
        });
      }
      if (operation === "pull_chunk") {
        const maxBytes = Math.max(1024, Math.min(MAX_REMOTE_CHUNK_BYTES, Number(payload.maxBytes) || MAX_REMOTE_CHUNK_BYTES));
        let session = payload.jobId ? sessions.get(payload.jobId) : null;
        if (!session) {
          session = await buildSession({
            jobId: payload.jobId,
            sources: payload.sources,
            selection: payload.selection,
            watermarks: payload.watermarks
          });
        }

        const startIdx = Math.max(0, Number(payload.cursor ?? 0) || 0);
        const items = [];
        let bytes = 0;
        let idx = startIdx;
        while (idx < session.records.length) {
          const rec = session.records[idx];
          const size = Buffer.byteLength(JSON.stringify(rec), "utf8");
          if (items.length > 0 && bytes + size > maxBytes) break;
          items.push(rec);
          bytes += size;
          idx += 1;
        }

        const safeItems = normalizeChunkPayload(items);
        const serialized = JSON.stringify(safeItems);
        const hasMore = idx < session.records.length;
        if (!hasMore) sessions.delete(session.jobId);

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
      if (operation === "verify_resumable") {
        const refs = Array.isArray(payload.externalRefs) ? payload.externalRefs : [];
        return {
          hostNodeId,
          results: refs.map((ref) => ({
            externalId: ref.externalId,
            sourceKind: ref.sourceKind,
            checkedAt: new Date().toISOString(),
            codexBinaryAvailable,
            claudeBinaryAvailable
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
  sources = ["paseo", "codex", "claude"],
  selection = {},
  maxChunkBytes = MAX_REMOTE_CHUNK_BYTES,
  jobId = null,
  abortAfterChunks = Infinity
} = {}) {
  if (!store) throw new Error("pullRemoteImport requires a CodingStore.");
  if (typeof dispatch !== "function") throw new Error("pullRemoteImport requires a node dispatch function.");
  if (!hostNodeId) throw new Error("pullRemoteImport requires hostNodeId.");

  // Gather existing watermarks for this remote host so incremental imports only
  // pull newly appended bytes.
  const watermarks = {};
  for (const [k, wm] of store.watermarks.entries()) {
    if (wm?.hostNodeId === hostNodeId) watermarks[k] = wm;
  }

  let activeJobId = jobId ?? createCanonicalId("imp");
  let cursor = 0;
  let chunksPulled = 0;
  let eventsAppended = 0;
  let eventsDeduped = 0;
  let newChats = 0;
  let dedupedAliases = 0;
  let lastPrivacy = { skippedSecretFiles: [], droppedFields: [], redactedTokens: 0 };

  store.saveImportJob({
    jobId: activeJobId,
    hostNodeId,
    sources,
    selection,
    status: "running",
    chunksPulled: 0
  });

  while (chunksPulled < abortAfterChunks) {
    const chunk = await dispatch(hostNodeId, CODING_IMPORT_CAPABILITY_ID, "pull_chunk", {
      jobId: activeJobId,
      sources,
      selection,
      watermarks,
      cursor,
      maxBytes: maxChunkBytes
    });

    const expectedHash = sha256Hex(JSON.stringify(chunk.items ?? []));
    if (chunk.chunkSha256 !== expectedHash) {
      throw new Error(`Remote import chunk checksum mismatch on host ${hostNodeId}`);
    }

    activeJobId = chunk.jobId ?? activeJobId;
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

      const project = store.upsertProject({
        repoSlug: m.project?.repoSlug ?? null,
        name: m.project?.name ?? "General",
        rootPath: m.project?.rootPath ?? null,
        hostNodeId
      });
      const workspace = m.workspace?.cwd || m.workspace?.externalWorkspaceId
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
            prRefs: m.prRefs ?? []
          })
        : null;

      if (!chatId) {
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
          updatedAt: m.updatedAt
        });
        chatId = created.chatId;
        for (const alias of m.aliases ?? []) {
          store.provenanceMap.set(provenanceKey(alias.sourceKind, hostNodeId, alias.externalId), chatId);
        }
        store._saveProvenanceMap();
        newChats += 1;
      } else {
        const existing = store.getChat(chatId);
        const alreadyHas = (existing.provenance ?? []).some(
          (p) => provenanceKey(p.sourceKind, p.hostNodeId ?? existing.hostNodeId, p.externalId) === primaryKey
        );
        if (!alreadyHas) {
          dedupedAliases += 1;
          store.linkProvenance(chatId, {
            sourceKind: m.sourceKind,
            hostNodeId,
            externalId: m.externalId,
            role: existing.executionBinding?.runner === "paseo" ? "transcript_backfill" : "primary_writer"
          });
        }
      }

      for (const ev of item.events ?? []) {
        const res = await store.appendEvent(chatId, { ...ev, provenanceId: primaryKey }, { dedupe: true });
        if (res.appended) eventsAppended += 1;
        else if (res.deduped) eventsDeduped += 1;
      }
      for (const art of item.artifacts ?? []) {
        store.writeArtifact(chatId, art.name, art.content);
      }
      if (item.watermark?.key) {
        store.saveWatermark(item.watermark.key, item.watermark);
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
}
