// Clean-room Paseo importer (compatible with upstream Paseo v0.18.1 disk layout
// & optional RPC timeline hydration). Strictly read-only against $PASEO_HOME.
// Never opens daemon-keypair.json; always drops launchEnv and secret fields.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repoFromRemote } from "../../fleet/contracts.js";
import { isSecretFile, redactCodingText, stripSecretFields } from "../redact.js";
import { provenanceKey } from "../store.js";
import { findAntigravityTranscriptPathSync, parseAntigravityTranscriptChunk } from "./antigravity.js";
import { findClaudeTranscriptPathSync, parseClaudeTranscriptChunk } from "./claude.js";
import { compressedCodexTail, findCodexRolloutPathSync, parseCodexRolloutChunk } from "./codex.js";

function normalizePaseoRepoSlug(projectKey) {
  const raw = typeof projectKey === "string" ? projectKey.trim() : "";
  if (!raw) return null;
  const cleaned = redactCodingText(raw).text;
  const withoutPrefix = cleaned.replace(/^remote:/i, "").trim();
  const fromRemote = repoFromRemote(withoutPrefix)
    ?? repoFromRemote(withoutPrefix.includes("://") || withoutPrefix.startsWith("git@") ? withoutPrefix : `https://${withoutPrefix}`);
  if (fromRemote) return fromRemote;
  const slashMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(withoutPrefix);
  if (slashMatch) return slashMatch[1];
  return cleaned;
}

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;

export function unwrapAntigravityPluginSessionId(rawSessionId) {
  const s = String(rawSessionId ?? "").trim();
  if (!s.startsWith("plugin:")) return null;
  try {
    const parsed = JSON.parse(s.slice("plugin:".length));
    const convId = parsed?.data?.conversationId
      ?? parsed?.data?.sessionId
      ?? parsed?.data?.threadId
      ?? parsed?.conversationId
      ?? parsed?.sessionId
      ?? null;
    return typeof convId === "string" && convId.trim() ? convId.trim() : null;
  } catch {
    return null;
  }
}

export function extractPaseoAliases(record) {
  const aliases = [];
  const seen = new Set();
  const push = (sourceKind, externalId) => {
    const kind = String(sourceKind ?? "").trim().toLowerCase();
    const id = String(externalId ?? "").trim();
    if (!kind || !id) return;
    const key = `${kind}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    aliases.push({ sourceKind: kind, externalId: id });
  };

  // Prioritize the active persistence/runtime session before historical
  // migration aliases so fallback hydration reads the live provider transcript.
  const rawProvider = String(record?.provider ?? record?.persistence?.provider ?? record?.runtimeInfo?.provider ?? "").toLowerCase();
  const candidates = [record?.persistence?.sessionId, record?.runtimeInfo?.sessionId].filter(Boolean);
  for (const rawId of candidates) {
    if (rawProvider === "antigravity" || rawProvider === "agy" || String(rawId).startsWith("plugin:")) {
      const unwrapped = unwrapAntigravityPluginSessionId(rawId);
      if (unwrapped) push("antigravity", unwrapped);
      else if (rawProvider === "antigravity" || rawProvider === "agy") push("antigravity", rawId);
    } else if (["codex", "claude", "opencode"].includes(rawProvider)) {
      push(rawProvider, rawId);
    }
  }

  const labels = record?.labels && typeof record.labels === "object" ? record.labels : {};
  const migSrc = labels["migration.source"];
  const migId = labels["migration.sourceId"];
  if (["codex", "claude", "conductor", "antigravity", "opencode"].includes(String(migSrc ?? "").toLowerCase()) && migId) {
    push(migSrc, migId);
  }
  return aliases;
}

function extractPrRefs(text, extraUrls = []) {
  const refs = [];
  const addFrom = (str) => {
    for (const m of String(str ?? "").matchAll(PR_URL_RE)) {
      const ref = `${m[1]}#${m[2]}`;
      if (!refs.includes(ref)) refs.push(ref);
    }
  };
  for (const url of extraUrls) addFrom(url);
  addFrom(text);
  return refs;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function sortPaseoTimelineRows(rows) {
  if (!Array.isArray(rows) || rows.length <= 1) return Array.isArray(rows) ? rows : [];
  return rows
    .map((row, index) => {
      const item = row?.item ?? row;
      const rawSeq = row?.seqStart ?? item?.seqStart ?? row?.seq ?? item?.seq;
      const numSeq = (rawSeq !== undefined && rawSeq !== null && rawSeq !== "") ? Number(rawSeq) : NaN;
      const hasSeq = Number.isFinite(numSeq);
      const rawTs = row?.timestamp ?? item?.timestamp ?? row?.at ?? item?.at ?? "";
      const tsMs = Date.parse(String(rawTs));
      const hasTs = Number.isFinite(tsMs);
      return { row, index, hasSeq, numSeq, hasTs, tsMs };
    })
    .sort((a, b) => {
      if (a.hasSeq && b.hasSeq && a.numSeq !== b.numSeq) return a.numSeq - b.numSeq;
      if (a.hasTs && b.hasTs && a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
      return a.index - b.index;
    })
    .map((entry) => entry.row);
}

export function paseoTimelineEventIdToken(row, item = row?.item ?? row) {
  const seqStart = row?.seqStart ?? item?.seqStart ?? row?.seq ?? item?.seq;
  const seqEnd = row?.seqEnd ?? item?.seqEnd;
  const seqToken = seqStart !== undefined && seqStart !== null
    ? (seqEnd !== undefined && seqEnd !== null && seqEnd !== seqStart ? `seq:${seqStart}-${seqEnd}` : `seq:${seqStart}`)
    : null;
  const candidate = row?.id
    ?? item?.id
    ?? item?.clientMessageId
    ?? row?.clientMessageId
    ?? item?.messageId
    ?? row?.messageId
    ?? seqToken;
  if (candidate !== undefined && candidate !== null && String(candidate).trim() !== "") {
    return String(candidate);
  }
  return null;
}

const MAX_SWITCHED_TIMELINE_ROWS = 2000;

function redactObjectStrings(value) {
  if (typeof value === "string") return redactCodingText(value).text;
  if (Array.isArray(value)) return value.map((item) => redactObjectStrings(item));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactObjectStrings(v);
    }
    return out;
  }
  return value;
}

function parseSwitchedTimelineRows(paseoHome, agentId, { serverId, provider, updatedAt, startRowOffset = 0 } = {}) {
  if (!paseoHome || !agentId) return { events: [], redactedTokens: 0, totalRows: 0 };
  const safeId = String(agentId).trim();
  if (!safeId || safeId.includes("..") || safeId.includes("/") || safeId.includes("\\")) {
    return { events: [], redactedTokens: 0, totalRows: 0 };
  }
  const switchedPath = path.join(paseoHome, "switched-timelines", `${safeId}.json`);
  if (!fs.existsSync(switchedPath)) return { events: [], redactedTokens: 0, totalRows: 0 };
  const data = readJsonSafe(switchedPath);
  if (!data || !Array.isArray(data.rows)) return { events: [], redactedTokens: 0, totalRows: 0 };

  const start = Math.max(0, Number(startRowOffset) || 0);
  const rows = sortPaseoTimelineRows(data.rows.slice(start, start + MAX_SWITCHED_TIMELINE_ROWS));
  const events = [];
  let localRedacted = 0;
  const fallbackCounts = new Map();

  for (const row of rows) {
    const item = row?.item ?? row;
    if (!item || typeof item !== "object") continue;
    const type = item.type;
    if (type !== "user_message" && type !== "assistant_message" && type !== "error") continue;
    const role = type === "user_message" ? "user" : type === "assistant_message" ? "assistant" : "system";
    const rawText = String(item.text ?? item.message ?? "");
    const red = redactCodingText(rawText);
    localRedacted += red.redactedCount;
    const ts = row.timestamp ?? item.timestamp ?? updatedAt;
    let eventIdToken = paseoTimelineEventIdToken(row, item);
    if (eventIdToken === undefined || eventIdToken === null || String(eventIdToken).trim() === "") {
      const digest = crypto.createHash("sha256")
        .update(`${type}\0${ts ?? ""}\0${red.text}`)
        .digest("hex")
        .slice(0, 16);
      const dupIndex = (fallbackCounts.get(digest) ?? 0) + 1;
      fallbackCounts.set(digest, dupIndex);
      eventIdToken = dupIndex > 1 ? `h:${digest}:${dupIndex}` : `h:${digest}`;
    }
    events.push({
      type: type === "error" ? "error" : "message",
      role,
      text: red.text,
      executedBy: `linked:paseo:${provider ?? "agent"}`,
      sourceEventKey: `paseo:${serverId}.${safeId}:switched:${eventIdToken}`,
      ts
    });
  }

  return {
    events,
    redactedTokens: localRedacted,
    totalRows: data.rows.length
  };
}

export async function scanPaseoSource({
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"),
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
  antigravityDir = process.env.ANTIGRAVITY_DIR || process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), ".gemini", "antigravity-cli"),
  hostNodeId = "local",
  serverId = "local",
  timelineFetcher = null,
  includeArchived = true,
  includeThinking = false,
  sinceMs = 0
} = {}) {
  const skippedSecretFiles = [];
  const droppedFields = new Set();
  let redactedTokens = 0;

  if (!paseoHome || !fs.existsSync(paseoHome)) {
    return { sourceKind: "paseo", available: false, candidates: [], skippedSecretFiles, droppedFields: [], redactedTokens: 0 };
  }

  // Record any denylisted secret files we deliberately refuse to open.
  try {
    for (const entry of fs.readdirSync(paseoHome, { withFileTypes: true })) {
      if (entry.isFile() && isSecretFile(entry.name)) {
        skippedSecretFiles.push(entry.name);
      }
    }
  } catch { /* ignore */ }

  const projectsFile = path.join(paseoHome, "projects", "projects.json");
  const workspacesFile = path.join(paseoHome, "projects", "workspaces.json");
  const projectsById = new Map();
  const workspacesById = new Map();

  const rawProjects = readJsonSafe(projectsFile);
  if (Array.isArray(rawProjects)) {
    for (const p of rawProjects) {
      if (p?.projectId) projectsById.set(String(p.projectId), p);
    }
  }
  const rawWorkspaces = readJsonSafe(workspacesFile);
  if (Array.isArray(rawWorkspaces)) {
    for (const w of rawWorkspaces) {
      if (w?.workspaceId) workspacesById.set(String(w.workspaceId), w);
    }
  }

  const agentsDir = path.join(paseoHome, "agents");
  const candidates = [];

  const walkAgents = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkAgents(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isSecretFile(entry.name)) {
        skippedSecretFiles.push(entry.name);
        continue;
      }
      if (!entry.name.endsWith(".json")) continue;
      const raw = readJsonSafe(full);
      if (!raw || typeof raw !== "object" || !raw.id) continue;

      const updatedAt = raw.updatedAt ?? raw.lastActivityAt ?? raw.createdAt ?? new Date().toISOString();
      const updatedMs = Date.parse(updatedAt) || 0;
      if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;
      if (!includeArchived && raw.archivedAt) continue;

      const { value: sanitized, droppedFields: dropped } = stripSecretFields(raw);
      for (const f of dropped) droppedFields.add(f);

      const ws = sanitized.workspaceId ? (workspacesById.get(String(sanitized.workspaceId)) ?? null) : null;
      const prj = ws?.projectId ? (projectsById.get(String(ws.projectId)) ?? null) : null;
      const aliases = extractPaseoAliases(sanitized);

      const titleRedacted = redactCodingText(sanitized.title ?? ws?.title ?? ws?.displayName ?? `Paseo ${sanitized.id}`);
      redactedTokens += titleRedacted.redactedCount;

      const rawProjectName = prj?.customName ?? prj?.displayName ?? (sanitized.cwd ? path.basename(sanitized.cwd) : "General");
      const projectNameRed = redactCodingText(String(rawProjectName));
      redactedTokens += projectNameRed.redactedCount;

      const rawDisplayName = ws?.title ?? ws?.displayName ?? null;
      const displayNameRed = rawDisplayName != null ? redactCodingText(String(rawDisplayName)) : null;
      if (displayNameRed) redactedTokens += displayNameRed.redactedCount;

      const rawBranch = ws?.branch ?? null;
      const branchRed = rawBranch != null ? redactCodingText(String(rawBranch)) : null;
      if (branchRed) redactedTokens += branchRed.redactedCount;

      const rawBaseBranch = ws?.baseBranch ?? null;
      const baseBranchRed = rawBaseBranch != null ? redactCodingText(String(rawBaseBranch)) : null;
      if (baseBranchRed) redactedTokens += baseBranchRed.redactedCount;

      const prRefs = extractPrRefs("", [ws?.autoArchivedChangeRequestUrl]);

      const archivedAt = sanitized.archivedAt ?? null;
      const executionState = archivedAt ? "history_only" : "linked_live";
      const pendingProviderHandoff = sanitized.pendingProviderHandoff != null
        ? redactObjectStrings(stripSecretFields(sanitized.pendingProviderHandoff).value)
        : null;
      const runtimeMetadata = {
        nativeHandle: sanitized.persistence?.nativeHandle ?? sanitized.persistence?.sessionId ?? null,
        provider: sanitized.provider ?? sanitized.persistence?.provider ?? sanitized.runtimeInfo?.provider ?? null,
        modeId: sanitized.persistence?.metadata?.modeId ?? sanitized.lastModeId ?? null,
        thinkingOptionId: sanitized.persistence?.metadata?.thinkingOptionId ?? null,
        lastStatus: sanitized.lastStatus ?? null,
        requiresAttention: Boolean(sanitized.requiresAttention),
        ...(pendingProviderHandoff != null ? { pendingProviderHandoff } : {}),
        paseoAgentId: sanitized.id,
        paseoServerId: serverId,
        cwd: sanitized.cwd ?? ws?.cwd ?? null
      };

      candidates.push({
        sourceKind: "paseo",
        hostNodeId,
        externalId: `${serverId}.${sanitized.id}`,
        rawAgentId: sanitized.id,
        serverId,
        sourcePath: full,
        aliases,
        title: titleRedacted.text,
        project: {
          name: projectNameRed.text,
          repoSlug: normalizePaseoRepoSlug(prj?.projectKey ?? prj?.repoSlug ?? null),
          rootPath: prj?.rootPath ?? ws?.mainRepoRoot ?? sanitized.cwd ?? null
        },
        workspace: {
          externalWorkspaceId: ws?.workspaceId ?? sanitized.workspaceId ?? null,
          cwd: sanitized.cwd ?? ws?.cwd ?? null,
          worktreeRoot: ws?.worktreeRoot ?? null,
          kind: ws?.kind ?? "local_checkout",
          branch: branchRed ? branchRed.text : null,
          baseBranch: baseBranchRed ? baseBranchRed.text : null,
          displayName: displayNameRed ? displayNameRed.text : null
        },
        provider: sanitized.provider ?? "paseo",
        model: sanitized.config?.model ?? sanitized.runtimeInfo?.model ?? null,
        status: archivedAt ? "archived" : (sanitized.lastStatus ?? "idle"),
        archivedAt,
        executionState,
        historyOnlyReason: archivedAt ? "paseo_archived" : null,
        executionBinding: {
          mode: executionState,
          runner: "paseo",
          hostNodeId,
          externalRef: `${serverId}.${sanitized.id}`
        },
        metadata: runtimeMetadata,
        prRefs,
        createdAt: sanitized.createdAt ?? updatedAt,
        updatedAt,
        estimatedBytes: fs.statSync(full).size,
        loadEvents: async ({ startByteOffset = 0, expectedInode = null } = {}) => {
          // Paseo v0.18.1 treats agent-timelines/ as obsolete: hydrate from
          // live Paseo RPC when available; otherwise fall back directly to the
          // aliased local Codex/Claude/Antigravity transcript and/or Paseo's
          // switched-timelines/<agentId>.json so Paseo-only imports populate
          // canonical history (Tier-1 sourceEventKey dedup prevents duplicates).
          if (typeof timelineFetcher !== "function") {
            let providerResult = null;
            for (const alias of aliases) {
              if (alias.sourceKind === "codex" && alias.externalId) {
                const rolloutPath = findCodexRolloutPathSync(codexHome, alias.externalId);
                const compressed = rolloutPath ? null : await compressedCodexTail(codexHome, alias.externalId, {
                  startByteOffset, expectedInode
                }).catch(() => null);
                if (rolloutPath || compressed) {
                  const parsed = compressed ?? parseCodexRolloutChunk(rolloutPath, {
                    startByteOffset,
                    expectedInode,
                    sessionId: alias.externalId
                  });
                  const codexProvId = provenanceKey("codex", hostNodeId, alias.externalId);
                  providerResult = {
                    events: parsed.events.map((ev) => ({ ...ev, provenanceId: ev.provenanceId ?? codexProvId })),
                    redactedTokens: parsed.redactedTokens,
                    nextByteOffset: parsed.nextByteOffset,
                    inode: parsed.inode,
                    providerFallback: "codex"
                  };
                  break;
                }
              }
              if (alias.sourceKind === "claude" && alias.externalId) {
                const claudePath = findClaudeTranscriptPathSync(claudeHome, alias.externalId);
                if (claudePath) {
                  const parsed = parseClaudeTranscriptChunk(claudePath, {
                    startByteOffset,
                    expectedInode,
                    sessionId: alias.externalId,
                    includeThinking
                  });
                  const claudeProvId = provenanceKey("claude", hostNodeId, alias.externalId);
                  providerResult = {
                    events: parsed.events.map((ev) => ({ ...ev, provenanceId: ev.provenanceId ?? claudeProvId })),
                    redactedTokens: parsed.redactedTokens,
                    nextByteOffset: parsed.nextByteOffset,
                    inode: parsed.inode,
                    providerFallback: "claude"
                  };
                  break;
                }
              }
              if (alias.sourceKind === "antigravity" && alias.externalId) {
                const agyPath = findAntigravityTranscriptPathSync(antigravityDir, alias.externalId);
                if (agyPath) {
                  const parsed = parseAntigravityTranscriptChunk(agyPath, {
                    startByteOffset,
                    expectedInode,
                    sessionId: alias.externalId,
                    includeThinking
                  });
                  const agyProvId = provenanceKey("antigravity", hostNodeId, alias.externalId);
                  providerResult = {
                    events: parsed.events.map((ev) => ({ ...ev, provenanceId: ev.provenanceId ?? agyProvId })),
                    redactedTokens: parsed.redactedTokens,
                    nextByteOffset: parsed.nextByteOffset,
                    inode: parsed.inode,
                    providerFallback: "antigravity"
                  };
                  break;
                }
              }
            }

            if (providerResult && providerResult.events.length > 0) {
              if (startByteOffset === 0) {
                const switched = parseSwitchedTimelineRows(paseoHome, sanitized.id, {
                  serverId,
                  provider: sanitized.provider ?? "agent",
                  updatedAt
                });
                if (switched.events.length > 0) {
                  const seenKeys = new Set(providerResult.events.map((e) => e.sourceEventKey).filter(Boolean));
                  const merged = [...switched.events.filter((e) => !e.sourceEventKey || !seenKeys.has(e.sourceEventKey)), ...providerResult.events];
                  return {
                    ...providerResult,
                    events: merged,
                    redactedTokens: (providerResult.redactedTokens ?? 0) + switched.redactedTokens
                  };
                }
              }
              return providerResult;
            }

            const switched = parseSwitchedTimelineRows(paseoHome, sanitized.id, {
              serverId,
              provider: sanitized.provider ?? "agent",
              updatedAt,
              startRowOffset: providerResult ? 0 : startByteOffset
            });
            if (switched.events.length > 0) {
              return {
                events: switched.events,
                redactedTokens: (providerResult?.redactedTokens ?? 0) + switched.redactedTokens,
                ...(providerResult ? { nextByteOffset: providerResult.nextByteOffset, inode: providerResult.inode, providerFallback: providerResult.providerFallback } : {})
              };
            }
            return providerResult ?? { events: [], redactedTokens: 0 };
          }
          const rows = sortPaseoTimelineRows(await timelineFetcher({ serverId, agentId: sanitized.id, record: sanitized }));
          const events = [];
          let localRedacted = 0;
          const fallbackCounts = new Map();
          for (const row of rows) {
            const item = row?.item ?? row;
            if (!item || typeof item !== "object") continue;
            const type = item.type;
            if (type !== "user_message" && type !== "assistant_message" && type !== "error") continue;
            const role = type === "user_message" ? "user" : type === "assistant_message" ? "assistant" : "system";
            const rawText = String(item.text ?? item.message ?? "");
            const red = redactCodingText(rawText);
            localRedacted += red.redactedCount;
            const ts = row.timestamp ?? item.timestamp ?? updatedAt;
            let eventIdToken = paseoTimelineEventIdToken(row, item);
            if (eventIdToken === undefined || eventIdToken === null || String(eventIdToken).trim() === "") {
              const digest = crypto.createHash("sha256")
                .update(`${type}\0${ts ?? ""}\0${red.text}`)
                .digest("hex")
                .slice(0, 16);
              const dupIndex = (fallbackCounts.get(digest) ?? 0) + 1;
              fallbackCounts.set(digest, dupIndex);
              eventIdToken = dupIndex > 1 ? `h:${digest}:${dupIndex}` : `h:${digest}`;
            }
            events.push({
              type: type === "error" ? "error" : "message",
              role,
              text: red.text,
              executedBy: `linked:paseo:${sanitized.provider ?? "agent"}`,
              sourceEventKey: `paseo:${serverId}.${sanitized.id}:${eventIdToken}`,
              ts
            });
          }
          return { events, redactedTokens: localRedacted };
        }
      });
    }
  };

  if (fs.existsSync(agentsDir)) walkAgents(agentsDir);

  return {
    sourceKind: "paseo",
    available: true,
    candidates,
    skippedSecretFiles,
    droppedFields: [...droppedFields],
    redactedTokens
  };
}
