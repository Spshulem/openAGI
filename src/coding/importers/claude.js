// Clean-room Standalone Claude Code importer:
//   $CLAUDE_CONFIG_DIR/projects/<encoded-cwd>/<uuid>.jsonl
//   $CLAUDE_CONFIG_DIR/projects/<encoded-cwd>/<uuid>/subagents/*.jsonl
//   $CLAUDE_CONFIG_DIR/sessions/<pid>.json (live peer PID status only)
// STRICT DENYLIST: never opens <pid>.<hash>.key, .credentials.json, or any secret file.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPidAlive as defaultIsPidAlive } from "../../fleet/contracts.js";
import { isSecretFile, redactCodingText, stripSecretFields } from "../redact.js";
import { isBinaryOnPath } from "./codex.js";

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;

export function readLiveClaudePeers(claudeHome, skippedSecretFiles = [], isPidAlive = defaultIsPidAlive) {
  const peers = new Map();
  const sessionsDir = path.join(claudeHome, "sessions");
  let entries = [];
  try { entries = fs.readdirSync(sessionsDir, { withFileTypes: true }); } catch { return peers; }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (isSecretFile(entry.name)) {
      skippedSecretFiles.push(entry.name);
      continue;
    }
    if (!/^\d+\.json$/.test(entry.name)) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(sessionsDir, entry.name), "utf8")); } catch { continue; }
    const pid = Number(data?.pid);
    const sessionId = typeof data?.sessionId === "string" ? data.sessionId.trim() : "";
    if (!sessionId || !Number.isInteger(pid) || pid <= 0) continue;
    let alive = false;
    try { alive = Boolean(isPidAlive(pid)); } catch { alive = false; }
    if (!alive) continue;
    peers.set(sessionId, {
      pid,
      status: String(data.status ?? "unknown"),
      cwd: typeof data.cwd === "string" ? data.cwd : null,
      entrypoint: typeof data.entrypoint === "string" ? data.entrypoint : null
    });
  }
  return peers;
}

function sanitizeJsonEncodedText(raw) {
  if (typeof raw !== "string") return { text: "", strippedCount: 0 };
  const trimmed = raw.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        const stripped = stripSecretFields(parsed);
        return { text: JSON.stringify(stripped.value), strippedCount: stripped.droppedFields.length + stripped.redactedCount };
      }
    } catch { /* plain text */ }
  }
  return { text: raw, strippedCount: 0 };
}

function extractBlocks(content, { includeThinking = false } = {}) {
  if (typeof content === "string") return { text: content.trim(), thinkingText: "", toolCalls: [], strippedCount: 0 };
  if (!Array.isArray(content)) return { text: "", thinkingText: "", toolCalls: [], strippedCount: 0 };
  const textParts = [];
  const thinkingParts = [];
  const toolCalls = [];
  let strippedCount = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      textParts.push(block.text.trim());
    } else if (includeThinking && block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
      thinkingParts.push(`[thinking] ${block.thinking.trim()}`);
    } else if (block.type === "tool_use") {
      let safeInput = block.input ?? {};
      if (typeof safeInput === "string") {
        const cleaned = sanitizeJsonEncodedText(safeInput);
        safeInput = cleaned.text;
        strippedCount += cleaned.strippedCount;
      } else if (safeInput && typeof safeInput === "object") {
        const stripped = stripSecretFields(safeInput);
        safeInput = stripped.value;
        strippedCount += stripped.droppedFields.length + stripped.redactedCount;
      }
      toolCalls.push({
        id: block.id ?? null,
        name: String(block.name ?? "tool"),
        argumentsPreview: typeof safeInput === "string" ? safeInput : JSON.stringify(safeInput ?? {})
      });
    } else if (block.type === "tool_result") {
      let safeContent = block.content;
      if (safeContent && typeof safeContent === "object") {
        const stripped = stripSecretFields(safeContent);
        safeContent = stripped.value;
        strippedCount += stripped.droppedFields.length + stripped.redactedCount;
      }
      let resultText = "";
      if (typeof safeContent === "string") {
        const cleaned = sanitizeJsonEncodedText(safeContent);
        resultText = cleaned.text;
        strippedCount += cleaned.strippedCount;
      } else if (Array.isArray(safeContent)) {
        const parts = [];
        for (const p of safeContent) {
          const rawPart = typeof p === "string" ? p : (typeof p?.text === "string" ? p.text : "");
          if (!rawPart) continue;
          const cleaned = sanitizeJsonEncodedText(rawPart);
          strippedCount += cleaned.strippedCount;
          if (cleaned.text) parts.push(cleaned.text);
        }
        resultText = parts.join("\n");
      } else if (safeContent && typeof safeContent === "object") {
        resultText = JSON.stringify(safeContent);
      }
      if (resultText.trim()) {
        toolCalls.push({
          id: block.tool_use_id ?? null,
          name: "tool_result",
          status: block.is_error ? "error" : "ok",
          outputPreview: resultText
        });
      }
    }
  }
  return { text: textParts.join("\n").trim(), thinkingText: thinkingParts.join("\n").trim(), toolCalls, strippedCount };
}

const MAX_READ_SLICE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

function readBoundedRangeSync(fd, fileSize, startOffset, { maxBytes = DEFAULT_MAX_TRANSCRIPT_BYTES, fromHead = false } = {}) {
  const remaining = Math.max(0, fileSize - startOffset);
  if (remaining <= 0) return { buf: Buffer.alloc(0), readStart: startOffset, skippedPartialFirstLine: false };
  const cap = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_TRANSCRIPT_BYTES);
  let readStart = startOffset;
  let toRead = remaining;
  let skippedPartialFirstLine = false;
  if (remaining > cap) {
    if (fromHead) {
      toRead = cap;
    } else {
      readStart = fileSize - cap;
      toRead = cap;
      skippedPartialFirstLine = readStart > 0;
    }
  }
  const buf = Buffer.allocUnsafe(toRead);
  let offset = 0;
  while (offset < toRead) {
    const chunkLen = Math.min(MAX_READ_SLICE_BYTES, toRead - offset);
    const n = fs.readSync(fd, buf, offset, chunkLen, readStart + offset);
    if (n <= 0) break;
    offset += n;
  }
  return { buf: offset < toRead ? buf.subarray(0, offset) : buf, readStart, skippedPartialFirstLine };
}

export function parseClaudeTranscriptChunk(filePath, { startByteOffset = 0, expectedInode = null, sessionId, includeThinking = false, maxBytes = DEFAULT_MAX_TRANSCRIPT_BYTES, fromHead = false } = {}) {
  const stat = fs.statSync(filePath);
  const currentInode = Number(stat.ino) || 0;
  const inodeChanged = Boolean(expectedInode && currentInode && Number(expectedInode) !== currentInode);
  const initialOffset = (inodeChanged || startByteOffset > stat.size) ? 0 : startByteOffset;
  const fd = fs.openSync(filePath, "r");
  let buf = Buffer.alloc(0);
  let safeOffset = initialOffset;
  let skippedPartialFirstLine = false;
  try {
    const slice = readBoundedRangeSync(fd, stat.size, initialOffset, { maxBytes, fromHead });
    buf = slice.buf;
    safeOffset = slice.readStart;
    skippedPartialFirstLine = slice.skippedPartialFirstLine;
  } finally {
    fs.closeSync(fd);
  }

  const events = [];
  const prRefs = [];
  const meta = { cwd: null, branch: null, model: null, conductorHosted: false, firstUserPrompt: null, createdAt: null };
  let redactedTokens = 0;

  let pos = 0;
  if (skippedPartialFirstLine) {
    const firstNl = buf.indexOf(0x0a, 0);
    pos = firstNl === -1 ? buf.length : firstNl + 1;
  }
  let committedByteOffset = safeOffset + pos;
  let lineIdx = 0;
  while (pos < buf.length) {
    const nlIdx = buf.indexOf(0x0a, pos);
    const isTrailingFragment = nlIdx === -1;
    const lineEnd = isTrailingFragment ? buf.length : nlIdx;
    const nextPos = isTrailingFragment ? buf.length : nlIdx + 1;
    const curOffset = safeOffset + pos;
    const line = buf.subarray(pos, lineEnd).toString("utf8");
    const lineHash = crypto.createHash("sha256").update(line).digest("hex").slice(0, 12);
    lineIdx += 1;
    if (!line.trim()) {
      committedByteOffset = safeOffset + nextPos;
      pos = nextPos;
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      if (isTrailingFragment || nextPos >= buf.length) break;
      committedByteOffset = safeOffset + nextPos;
      pos = nextPos;
      continue;
    }
    committedByteOffset = safeOffset + nextPos;
    pos = nextPos;

    if (obj.cwd) meta.cwd = String(obj.cwd);
    if (obj.gitBranch) {
      const bRed = redactCodingText(String(obj.gitBranch));
      redactedTokens += bRed.redactedCount;
      meta.branch = bRed.text;
    }
    if (obj.entrypoint) meta.entrypoint = String(obj.entrypoint);
    if (obj.conductorHosted === true || obj.entrypoint === "sdk-ts" || /\/\.?conductor\//i.test(String(obj.cwd ?? ""))) {
      meta.conductorHosted = true;
    }
    const ts = obj.timestamp ?? obj.ts ?? new Date(stat.mtimeMs).toISOString();
    if (!meta.createdAt) meta.createdAt = ts;

    if (obj.type !== "user" && obj.type !== "assistant") continue;
    const message = obj.message ?? obj;
    if (message?.model) meta.model = String(message.model);

    const { text, thinkingText, toolCalls, strippedCount } = extractBlocks(message?.content ?? message?.text ?? "", { includeThinking });
    redactedTokens += strippedCount;
    if (!text && !thinkingText && toolCalls.length === 0) continue;

    const baseKey = `claude:${sessionId}:${obj.uuid ?? `${curOffset}:${lineHash}`}`;
    if (thinkingText) {
      const thinkingRed = redactCodingText(thinkingText);
      redactedTokens += thinkingRed.redactedCount;
      events.push({
        type: "thinking",
        role: obj.type,
        text: thinkingRed.text,
        executedBy: "linked:claude-cli",
        sourceEventKey: `${baseKey}:thinking`,
        ts
      });
    }

    if (!text && toolCalls.length === 0) continue;

    for (const m of text.matchAll(PR_URL_RE)) {
      const ref = `${m[1]}#${m[2]}`;
      if (!prRefs.includes(ref)) prRefs.push(ref);
    }

    const red = redactCodingText(text);
    redactedTokens += red.redactedCount;
    const cleanTools = toolCalls.map((tc) => {
      const argRed = tc.argumentsPreview ? redactCodingText(tc.argumentsPreview) : null;
      const outRed = tc.outputPreview ? redactCodingText(tc.outputPreview) : null;
      if (argRed) redactedTokens += argRed.redactedCount;
      if (outRed) redactedTokens += outRed.redactedCount;
      return {
        ...tc,
        ...(argRed ? { argumentsPreview: argRed.text.slice(0, 1000) } : {}),
        ...(outRed ? { outputPreview: outRed.text.slice(0, 1000) } : {})
      };
    });

    if (obj.type === "user" && !meta.firstUserPrompt && red.text) {
      meta.firstUserPrompt = red.text;
    }

    events.push({
      type: red.text ? "message" : "tool_call",
      role: obj.type,
      text: red.text || (cleanTools.length ? `Tool: ${cleanTools.map((t) => t.name).join(", ")}` : ""),
      ...(cleanTools.length ? { toolCalls: cleanTools } : {}),
      executedBy: "linked:claude-cli",
      sourceEventKey: baseKey,
      ts
    });
  }

  return {
    events,
    prRefs,
    meta,
    redactedTokens,
    nextByteOffset: committedByteOffset,
    inode: Number(stat.ino) || 0,
    mtimeMs: stat.mtimeMs
  };
}

const CLAUDE_TRANSCRIPT_CACHE = new Map();
const CLAUDE_TRANSCRIPT_CACHE_TTL_MS = 30_000;

export function findClaudeTranscriptPathSync(claudeHome, sessionId, knownSourcePath = null) {
  if (knownSourcePath) {
    try {
      if (fs.statSync(knownSourcePath).isFile()) return knownSourcePath;
    } catch { /* fall through to projects scan */ }
  }
  if (!sessionId || !claudeHome) return null;
  const now = Date.now();
  let entry = CLAUDE_TRANSCRIPT_CACHE.get(claudeHome);
  if (!entry || now - entry.at > CLAUDE_TRANSCRIPT_CACHE_TTL_MS) {
    const projectsDir = path.join(claudeHome, "projects");
    const byId = new Map();
    let projDirs = [];
    try { projDirs = fs.readdirSync(projectsDir, { withFileTypes: true }); } catch { projDirs = []; }
    for (const dir of projDirs) {
      if (!dir.isDirectory()) continue;
      const dirPath = path.join(projectsDir, dir.name);
      let files = [];
      try { files = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { continue; }
      for (const f of files) {
        if (f.isFile() && f.name.endsWith(".jsonl")) {
          const sid = f.name.slice(0, -".jsonl".length);
          if (!byId.has(sid)) byId.set(sid, path.join(dirPath, f.name));
        }
      }
    }
    entry = { at: now, byId };
    CLAUDE_TRANSCRIPT_CACHE.set(claudeHome, entry);
  }
  const hit = entry.byId.get(sessionId) ?? null;
  if (hit && fs.existsSync(hit)) return hit;
  return null;
}

export function claudeSessionExistsSync(claudeHome, sessionId, knownSourcePath = null) {
  return Boolean(findClaudeTranscriptPathSync(claudeHome, sessionId, knownSourcePath));
}

export function classifyClaudeExecutability({
  cwd,
  livePeer = null,
  conductorHosted = false,
  entrypoint = null,
  sessionExists = true,
  claudeBinaryAvailable = true,
  isDirectory = (dir) => { try { return Boolean(dir && fs.statSync(dir).isDirectory()); } catch { return false; } }
} = {}) {
  if (conductorHosted || entrypoint === "sdk-ts") return { executionState: "history_only", historyOnlyReason: "conductor_hosted" };
  if (livePeer) return { executionState: "linked_live", historyOnlyReason: null };
  if (!sessionExists) return { executionState: "history_only", historyOnlyReason: "session_file_missing" };
  if (!isDirectory(cwd)) return { executionState: "history_only", historyOnlyReason: "cwd_missing_on_host" };
  if (!claudeBinaryAvailable) return { executionState: "history_only", historyOnlyReason: "claude_binary_missing" };
  return { executionState: "verified_resumable", historyOnlyReason: null };
}

export async function scanClaudeSource({
  claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
  hostNodeId = "local",
  sinceMs = 0,
  includeSubagents = true,
  includeThinking = false,
  claudeBinaryAvailable = undefined,
  isPidAlive = defaultIsPidAlive,
  isDirectory = undefined
} = {}) {
  const resolvedClaudeBinary = claudeBinaryAvailable === undefined
    ? isBinaryOnPath("claude")
    : Boolean(claudeBinaryAvailable);
  const skippedSecretFiles = [];
  let redactedTokens = 0;

  if (!claudeHome || !fs.existsSync(claudeHome)) {
    return { sourceKind: "claude", available: false, candidates: [], skippedSecretFiles, droppedFields: [], redactedTokens: 0 };
  }

  try {
    for (const entry of fs.readdirSync(claudeHome, { withFileTypes: true })) {
      if (entry.isFile() && isSecretFile(entry.name)) {
        skippedSecretFiles.push(entry.name);
      }
    }
  } catch { /* ignore */ }

  const livePeers = readLiveClaudePeers(claudeHome, skippedSecretFiles, isPidAlive);
  const projectsDir = path.join(claudeHome, "projects");
  const byId = new Map();

  if (fs.existsSync(projectsDir)) {
    let projDirs = [];
    try { projDirs = fs.readdirSync(projectsDir, { withFileTypes: true }); } catch { projDirs = []; }
    for (const dir of projDirs) {
      if (!dir.isDirectory()) continue;
      const dirPath = path.join(projectsDir, dir.name);
      let entries = [];
      try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (isSecretFile(entry.name)) {
          skippedSecretFiles.push(entry.name);
          continue;
        }
        if (!entry.name.endsWith(".jsonl")) continue;
        const filePath = path.join(dirPath, entry.name);
        let stat;
        try { stat = fs.statSync(filePath); } catch { continue; }
        if (sinceMs > 0 && stat.mtimeMs < sinceMs) continue;
        const id = entry.name.slice(0, -".jsonl".length);
        const existing = byId.get(id);
        if (!existing || existing.mtimeMs < stat.mtimeMs) {
          byId.set(id, { id, filePath, dirPath, encodedProject: dir.name, stat, mtimeMs: stat.mtimeMs });
        }
      }
    }
  }

  const candidates = [];
  for (const item of byId.values()) {
    const peek = parseClaudeTranscriptChunk(item.filePath, { startByteOffset: 0, sessionId: item.id, includeThinking, maxBytes: 65536, fromHead: true });
    const livePeer = livePeers.get(item.id) ?? null;
    const cwd = livePeer?.cwd ?? peek.meta.cwd ?? null;
    const conductorHosted = peek.meta.conductorHosted;

    const classification = classifyClaudeExecutability({
      cwd,
      livePeer,
      conductorHosted,
      claudeBinaryAvailable: resolvedClaudeBinary,
      ...(isDirectory ? { isDirectory } : {})
    });

    const titleRed = redactCodingText(peek.meta.firstUserPrompt ?? `Claude ${item.id.slice(0, 8)}`);
    redactedTokens += titleRed.redactedCount;
    const projectName = cwd ? path.basename(cwd) : item.encodedProject.replace(/^-+/, "").split("-").pop() || "General";
    const updatedAt = new Date(item.mtimeMs).toISOString();

    const subagentsDir = path.join(item.dirPath, item.id, "subagents");
    const subagentFiles = [];
    if (includeSubagents && fs.existsSync(subagentsDir)) {
      try {
        for (const sub of fs.readdirSync(subagentsDir, { withFileTypes: true })) {
          if (sub.isFile() && isSecretFile(sub.name)) {
            skippedSecretFiles.push(sub.name);
          } else if (sub.isFile() && sub.name.endsWith(".jsonl")) {
            subagentFiles.push(path.join(subagentsDir, sub.name));
          }
        }
      } catch { /* ignore */ }
    }

    candidates.push({
      sourceKind: "claude",
      hostNodeId,
      externalId: item.id,
      sourcePath: item.filePath,
      aliases: [{ sourceKind: "claude", externalId: item.id }],
      title: titleRed.text.slice(0, 160),
      firstUserPrompt: peek.meta.firstUserPrompt ?? null,
      project: { name: projectName, repoSlug: null, rootPath: cwd },
      workspace: { cwd, branch: peek.meta.branch ?? null, kind: "local_checkout" },
      provider: "claude",
      model: peek.meta.model ?? null,
      status: livePeer ? (livePeer.status === "waiting" ? "waiting" : "running") : "idle",
      archivedAt: null,
      executionState: classification.executionState,
      historyOnlyReason: classification.historyOnlyReason,
      executionBinding: {
        mode: classification.executionState,
        runner: "claude",
        hostNodeId,
        externalRef: item.id
      },
      prRefs: peek.prRefs,
      metadata: {
        conductorHosted: Boolean(peek.meta.conductorHosted),
        ...(peek.meta.entrypoint ? { entrypoint: peek.meta.entrypoint } : {})
      },
      subagentCount: subagentFiles.length,
      createdAt: peek.meta.createdAt ?? updatedAt,
      updatedAt,
      estimatedBytes: item.stat.size,
      loadEvents: async ({ startByteOffset = 0, expectedInode = null } = {}) => {
        const parsed = parseClaudeTranscriptChunk(item.filePath, {
          startByteOffset,
          expectedInode,
          sessionId: item.id,
          includeThinking
        });
        const artifacts = [];
        for (const subFile of subagentFiles) {
          const subParsed = parseClaudeTranscriptChunk(subFile, {
            startByteOffset: 0,
            sessionId: `${item.id}:sub:${path.basename(subFile, ".jsonl")}`,
            includeThinking
          });
          parsed.redactedTokens += subParsed.redactedTokens;
          artifacts.push({
            name: `subagent-${path.basename(subFile, ".jsonl")}.json`,
            content: {
              subagentFile: path.basename(subFile),
              eventCount: subParsed.events.length,
              events: subParsed.events
            }
          });
        }
        return { ...parsed, artifacts };
      }
    });
  }

  return {
    sourceKind: "claude",
    available: true,
    candidates,
    skippedSecretFiles,
    droppedFields: [],
    redactedTokens
  };
}
