// Clean-room Antigravity CLI/IDE importer (strictly read-only).
// Scans Antigravity conversation directories (~/.gemini/antigravity-cli/brain/*/,
// ~/.gemini/antigravity/brain/*/, configurable via antigravityDir) plus optional
// read-only conversation_summaries.db metadata.
// Reads .system_generated/logs/transcript.jsonl incrementally via byte-offset
// watermarks, strips secret metadata fields, redacts secrets, and skips all
// denylisted secret files (.env*, *.key, *.pem, credentials, oauth tokens).
// Emits cross-source aliases so Paseo-hosted Antigravity agents dedup cleanly.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openReadOnlyDb } from "../../fleet/contracts.js";
import { isSecretFile, redactCodingText, stripSecretFields } from "../redact.js";
import { readGitWorkspaceMeta } from "./conductor.js";

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const USER_REQUEST_TAG_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const EXTRA_SECRET_NAMES = new Set(["antigravity-oauth-token"]);

function isAntigravitySecretFile(fileName) {
  const base = path.basename(String(fileName ?? "")).trim();
  if (!base) return false;
  if (EXTRA_SECRET_NAMES.has(base.toLowerCase())) return true;
  return isSecretFile(base);
}

function recordSecretFilesInDir(dirPath, skippedSecretFiles) {
  if (!dirPath) return;
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isFile() && isAntigravitySecretFile(entry.name)) {
      skippedSecretFiles.add(entry.name);
    }
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function toIsoTime(raw, fallback = null) {
  if (raw == null || raw === "") return fallback;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return fallback;
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  const str = String(raw).trim();
  if (!str) return fallback;
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const n = Number(str);
    if (Number.isFinite(n) && n > 0) {
      return new Date(n < 1e12 ? n * 1000 : n).toISOString();
    }
  }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(str)) {
    const ms = Date.parse(`${str.replace(" ", "T")}Z`);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function cleanAntigravityUserText(raw) {
  const str = String(raw ?? "").trim();
  if (!str) return "";
  const tagged = USER_REQUEST_TAG_RE.exec(str);
  if (tagged?.[1] && tagged[1].trim()) return tagged[1].trim();
  return str;
}

function extractPrRefs(text) {
  const refs = [];
  for (const m of String(text ?? "").matchAll(PR_URL_RE)) {
    const ref = `${m[1]}#${m[2]}`;
    if (!refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

function normalizeWorkspaceUri(raw) {
  const str = String(raw ?? "").trim();
  if (!str) return null;
  if (str.startsWith("file://")) {
    try {
      return decodeURIComponent(new URL(str).pathname);
    } catch {
      return str.replace(/^file:\/\//, "");
    }
  }
  return str;
}

function parseWorkspaceUris(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map(normalizeWorkspaceUri).filter(Boolean);
  }
  const str = String(raw).trim();
  if (!str) return [];
  if (str.startsWith("[")) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) return parsed.map(normalizeWorkspaceUri).filter(Boolean);
    } catch { /* fall through */ }
  }
  return str.split(/[\n,]/).map(normalizeWorkspaceUri).filter(Boolean);
}

function unwrapPluginConversationId(raw) {
  const str = String(raw ?? "").trim();
  if (!str.startsWith("plugin:")) return null;
  try {
    const parsed = JSON.parse(str.slice("plugin:".length));
    const convId = parsed?.data?.conversationId ?? parsed?.data?.threadId ?? parsed?.conversationId ?? null;
    return typeof convId === "string" && convId.trim() ? convId.trim() : null;
  } catch {
    return null;
  }
}

function sanitizeToolValue(raw) {
  if (raw == null) return { text: "", strippedCount: 0 };
  if (typeof raw === "string") {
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
  if (typeof raw === "object") {
    const stripped = stripSecretFields(raw);
    return { text: JSON.stringify(stripped.value), strippedCount: stripped.droppedFields.length + stripped.redactedCount };
  }
  return { text: String(raw), strippedCount: 0 };
}

function extractTextContent(raw) {
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === "string" ? item : typeof item?.text === "string" ? item.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (raw && typeof raw === "object") {
    if (typeof raw.text === "string") return raw.text.trim();
    if (typeof raw.message === "string") return raw.message.trim();
  }
  return "";
}

export function findAntigravityTranscriptPathSync(antigravityDir, conversationId) {
  if (!antigravityDir || !conversationId) return null;
  const id = String(conversationId).trim();
  if (!id || id.includes("..") || id.includes("/") || id.includes("\\")) return null;
  const candidates = [
    path.join(antigravityDir, "brain", id, ".system_generated", "logs", "transcript.jsonl"),
    path.join(antigravityDir, "brain", id, "transcript.jsonl"),
    path.join(antigravityDir, id, ".system_generated", "logs", "transcript.jsonl"),
    path.join(antigravityDir, id, "transcript.jsonl")
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* ignore */ }
  }
  return null;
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

export function parseAntigravityTranscriptChunk(
  filePath,
  { startByteOffset = 0, expectedInode = null, sessionId, includeThinking = false, maxBytes = DEFAULT_MAX_TRANSCRIPT_BYTES, fromHead = false } = {}
) {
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
  const meta = {
    cwd: null,
    model: null,
    title: null,
    firstUserPrompt: null,
    createdAt: null,
    updatedAt: null
  };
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
    const line = buf.subarray(pos, lineEnd).toString("utf8").trim();
    pos = nextPos;
    lineIdx += 1;

    if (!line) {
      committedByteOffset = safeOffset + pos;
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      if (isTrailingFragment) break;
      committedByteOffset = safeOffset + pos;
      continue;
    }
    committedByteOffset = safeOffset + pos;
    if (!obj || typeof obj !== "object") continue;

    const ts = toIsoTime(obj.created_at ?? obj.timestamp ?? obj.ts ?? obj.createdAt, null) ?? new Date(stat.mtimeMs).toISOString();
    if (!meta.createdAt) meta.createdAt = ts;
    meta.updatedAt = ts;

    if (!meta.cwd && typeof (obj.cwd ?? obj.workspace ?? obj.workspacePath) === "string") {
      meta.cwd = normalizeWorkspaceUri(obj.cwd ?? obj.workspace ?? obj.workspacePath);
    }
    if (!meta.model && typeof (obj.model ?? obj.model_name) === "string") {
      meta.model = String(obj.model ?? obj.model_name).trim();
    }
    if (!meta.title && typeof obj.title === "string" && obj.title.trim()) {
      meta.title = redactCodingText(obj.title.trim()).text;
    }

    const typeUpper = String(obj.type ?? "").trim().toUpperCase();
    const sourceUpper = String(obj.source ?? "").trim().toUpperCase();
    const roleLower = String(obj.role ?? "").trim().toLowerCase();
    const statusUpper = String(obj.status ?? "").trim().toUpperCase();
    const stepToken = obj.step_index != null
      ? `step:${obj.step_index}`
      : (obj.id ?? obj.uuid ?? `off:${curOffset}:${lineIdx}`);
    const baseKey = `antigravity:${sessionId}:${stepToken}`;

    // Skip pure internal scaffolding steps unless they carry an error.
    if (
      (typeUpper === "CONVERSATION_HISTORY" || typeUpper === "CHECKPOINT" || typeUpper === "EPHEMERAL_MESSAGE")
      && statusUpper !== "ERROR"
    ) {
      continue;
    }

    const isUser = typeUpper === "USER_INPUT" || sourceUpper === "USER_EXPLICIT" || roleLower === "user";
    const isError = typeUpper === "ERROR" || statusUpper === "ERROR" || roleLower === "error";
    const isAssistant = typeUpper === "PLANNER_RESPONSE" || sourceUpper === "MODEL" || roleLower === "assistant";

    if (isUser) {
      const rawText = cleanAntigravityUserText(extractTextContent(obj.content ?? obj.text ?? obj.message));
      if (!rawText) continue;
      for (const ref of extractPrRefs(rawText)) {
        if (!prRefs.includes(ref)) prRefs.push(ref);
      }
      const red = redactCodingText(rawText);
      redactedTokens += red.redactedCount;
      if (!meta.firstUserPrompt && red.text) meta.firstUserPrompt = red.text;
      events.push({
        type: "message",
        role: "user",
        text: red.text,
        executedBy: "linked:antigravity",
        sourceEventKey: baseKey,
        ts
      });
      continue;
    }

    if (isError) {
      const rawErr = extractTextContent(obj.error ?? obj.content ?? obj.message ?? "Antigravity step error");
      const red = redactCodingText(rawErr);
      redactedTokens += red.redactedCount;
      events.push({
        type: "error",
        role: "system",
        text: red.text,
        executedBy: "linked:antigravity",
        sourceEventKey: baseKey,
        ts
      });
      continue;
    }

    if (isAssistant) {
      const rawThinking = typeof (obj.thinking ?? obj.thought) === "string" ? String(obj.thinking ?? obj.thought).trim() : "";
      if (includeThinking && rawThinking) {
        const thinkRed = redactCodingText(`[thinking] ${rawThinking}`);
        redactedTokens += thinkRed.redactedCount;
        events.push({
          type: "thinking",
          role: "assistant",
          text: thinkRed.text,
          executedBy: "linked:antigravity",
          sourceEventKey: `${baseKey}:thinking`,
          ts
        });
      }

      const toolCalls = [];
      const rawToolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : Array.isArray(obj.toolCalls) ? obj.toolCalls : [];
      for (const tc of rawToolCalls) {
        if (!tc || typeof tc !== "object") continue;
        const cleanArgs = sanitizeToolValue(tc.arguments ?? tc.args ?? tc.input ?? {});
        redactedTokens += cleanArgs.strippedCount;
        const redArgs = redactCodingText(cleanArgs.text);
        redactedTokens += redArgs.redactedCount;
        toolCalls.push({
          id: tc.id ?? null,
          name: String(tc.name ?? tc.tool ?? "tool"),
          argumentsPreview: redArgs.text.slice(0, 1000)
        });
      }

      const rawText = extractTextContent(obj.content ?? obj.text ?? obj.message);
      // Tool execution steps (e.g. LIST_DIRECTORY, RUN_COMMAND, VIEW_FILE) emit structured tool output.
      const isToolStep = Boolean(typeUpper && typeUpper !== "PLANNER_RESPONSE" && roleLower !== "assistant" && sourceUpper === "MODEL");
      if (isToolStep) {
        const cleanOut = sanitizeToolValue(rawText);
        redactedTokens += cleanOut.strippedCount;
        const redOut = redactCodingText(cleanOut.text);
        redactedTokens += redOut.redactedCount;
        for (const ref of extractPrRefs(redOut.text)) {
          if (!prRefs.includes(ref)) prRefs.push(ref);
        }
        const toolName = typeUpper.toLowerCase();
        events.push({
          type: "tool_call",
          role: "assistant",
          text: `Tool: ${toolName}`,
          toolCalls: [{
            id: obj.tool_call_id ?? null,
            name: toolName,
            status: statusUpper === "ERROR" ? "error" : "ok",
            outputPreview: redOut.text.slice(0, 1000)
          }],
          executedBy: "linked:antigravity",
          sourceEventKey: baseKey,
          ts
        });
        continue;
      }

      if (!rawText && toolCalls.length === 0) continue;
      for (const ref of extractPrRefs(rawText)) {
        if (!prRefs.includes(ref)) prRefs.push(ref);
      }
      const red = redactCodingText(rawText);
      redactedTokens += red.redactedCount;
      events.push({
        type: red.text ? "message" : "tool_call",
        role: "assistant",
        text: red.text || `Tool: ${toolCalls.map((t) => t.name).join(", ")}`,
        ...(toolCalls.length ? { toolCalls } : {}),
        executedBy: "linked:antigravity",
        sourceEventKey: baseKey,
        ts
      });
    }
  }

  return {
    events,
    prRefs,
    meta,
    redactedTokens,
    nextByteOffset: committedByteOffset,
    inode: currentInode
  };
}

function peekAntigravityHeader(filePath, stat) {
  const maxBytes = Math.min(Number(stat?.size ?? 0) || 0, 65_536);
  const meta = { cwd: null, model: null, title: null, firstUserPrompt: null, createdAt: null, prRefs: [], redactedTokens: 0 };
  if (maxBytes <= 0) return meta;
  const fd = fs.openSync(filePath, "r");
  let text = "";
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    text = buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== "object") continue;
    const ts = toIsoTime(obj.created_at ?? obj.timestamp ?? obj.ts ?? obj.createdAt, null);
    if (!meta.createdAt && ts) meta.createdAt = ts;
    if (!meta.cwd && typeof (obj.cwd ?? obj.workspace ?? obj.workspacePath) === "string") {
      meta.cwd = normalizeWorkspaceUri(obj.cwd ?? obj.workspace ?? obj.workspacePath);
    }
    if (!meta.model && typeof (obj.model ?? obj.model_name) === "string") {
      meta.model = String(obj.model ?? obj.model_name).trim();
    }
    if (!meta.title && typeof obj.title === "string" && obj.title.trim()) {
      const red = redactCodingText(obj.title.trim());
      meta.title = red.text;
      meta.redactedTokens += red.redactedCount;
    }
    const typeUpper = String(obj.type ?? "").toUpperCase();
    const sourceUpper = String(obj.source ?? "").toUpperCase();
    const roleLower = String(obj.role ?? "").toLowerCase();
    if (!meta.firstUserPrompt && (typeUpper === "USER_INPUT" || sourceUpper === "USER_EXPLICIT" || roleLower === "user")) {
      const raw = cleanAntigravityUserText(extractTextContent(obj.content ?? obj.text ?? obj.message));
      if (raw) {
        for (const ref of extractPrRefs(raw)) {
          if (!meta.prRefs.includes(ref)) meta.prRefs.push(ref);
        }
        const red = redactCodingText(raw);
        meta.firstUserPrompt = red.text;
        meta.redactedTokens += red.redactedCount;
      }
    }
    if (meta.firstUserPrompt && meta.createdAt && meta.cwd) break;
  }
  return meta;
}

async function readSummaryCatalog(dbPath, droppedFields) {
  const summaries = new Map();
  let redactedTokens = 0;
  if (!dbPath || !fs.existsSync(dbPath)) return { summaries, redactedTokens };
  const db = await openReadOnlyDb(dbPath);
  if (!db) return { summaries, redactedTokens };
  try {
    const cols = new Set(db.prepare("PRAGMA table_info(conversation_summaries)").all().map((c) => c.name));
    if (!cols.has("conversation_id")) return { summaries, redactedTokens };
    const selectCols = [
      "conversation_id",
      cols.has("title") ? "title" : "'' AS title",
      cols.has("preview") ? "preview" : "'' AS preview",
      cols.has("last_modified_time") ? "last_modified_time" : "NULL AS last_modified_time",
      cols.has("workspace_uris") ? "workspace_uris" : "'' AS workspace_uris",
      cols.has("status") ? "status" : "'' AS status",
      cols.has("source") ? "source" : "'' AS source",
      cols.has("project_id") ? "project_id" : "'' AS project_id",
      cols.has("parent_conversation_id") ? "parent_conversation_id" : "'' AS parent_conversation_id",
      cols.has("killed") ? "killed" : "0 AS killed"
    ];
    const rows = db.prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries`).all();
    for (const row of rows) {
      const id = String(row.conversation_id ?? "").trim();
      if (!id) continue;
      const stripped = stripSecretFields(row);
      for (const f of stripped.droppedFields) droppedFields.add(f);
      redactedTokens += stripped.redactedCount;
      summaries.set(id, stripped.value);
    }
  } catch {
    // Non-fatal: continue scanning brain directories.
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
  return { summaries, redactedTokens };
}

function readConversationMeta(convDir, skippedSecretFiles, droppedFields) {
  let meta = null;
  let metaPath = null;
  let redactedTokens = 0;
  recordSecretFilesInDir(convDir, skippedSecretFiles);
  recordSecretFilesInDir(path.join(convDir, ".system_generated"), skippedSecretFiles);
  recordSecretFilesInDir(path.join(convDir, ".system_generated", "logs"), skippedSecretFiles);

  const candidates = [
    path.join(convDir, "metadata.json"),
    path.join(convDir, "conversation.json"),
    path.join(convDir, "session.json")
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    if (isAntigravitySecretFile(path.basename(file))) {
      skippedSecretFiles.add(path.basename(file));
      continue;
    }
    const raw = readJsonSafe(file);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const stripped = stripSecretFields(raw);
    for (const f of stripped.droppedFields) droppedFields.add(f);
    redactedTokens += stripped.redactedCount;
    meta = { ...(meta ?? {}), ...(stripped.value ?? {}) };
    metaPath ??= file;
  }
  return { meta, metaPath, redactedTokens };
}

function parseInlineMessages(messages, sessionId, updatedAt) {
  const events = [];
  const prRefs = [];
  let firstUserPrompt = null;
  let redactedTokens = 0;
  if (!Array.isArray(messages)) return { events, prRefs, firstUserPrompt, redactedTokens };
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const roleRaw = String(msg.role ?? msg.type ?? "").toLowerCase();
    const role = roleRaw === "user" || roleRaw === "user_input"
      ? "user"
      : roleRaw === "assistant" || roleRaw === "planner_response"
        ? "assistant"
        : roleRaw === "error"
          ? "system"
          : null;
    if (!role) continue;
    const rawText = role === "user"
      ? cleanAntigravityUserText(extractTextContent(msg.content ?? msg.text ?? msg.message))
      : extractTextContent(msg.content ?? msg.text ?? msg.message);
    if (!rawText) continue;
    for (const ref of extractPrRefs(rawText)) {
      if (!prRefs.includes(ref)) prRefs.push(ref);
    }
    const red = redactCodingText(rawText);
    redactedTokens += red.redactedCount;
    if (role === "user" && !firstUserPrompt && red.text) firstUserPrompt = red.text;
    const ts = toIsoTime(msg.created_at ?? msg.timestamp ?? msg.ts ?? msg.createdAt, updatedAt) ?? new Date().toISOString();
    const token = msg.id ?? msg.step_index ?? `idx:${i}:${crypto.createHash("sha256").update(rawText).digest("hex").slice(0, 12)}`;
    events.push({
      type: roleRaw === "error" ? "error" : "message",
      role,
      text: red.text,
      executedBy: "linked:antigravity",
      sourceEventKey: `antigravity:${sessionId}:${token}`,
      ts
    });
  }
  return { events, prRefs, firstUserPrompt, redactedTokens };
}

function buildCrossSourceAliases(meta, conversationId, hostNodeId) {
  const aliases = [];
  const seen = new Set();
  const push = (sourceKind, externalId) => {
    const kind = String(sourceKind ?? "").trim().toLowerCase();
    const id = String(externalId ?? "").trim();
    if (!kind || !id || (kind === "antigravity" && id === conversationId)) return;
    const key = `${kind}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    aliases.push({ sourceKind: kind, externalId: id });
  };

  if (!meta || typeof meta !== "object") return aliases;
  const paseoAgentId = meta.paseoAgentId ?? meta.paseo_agent_id ?? meta.paseo?.agentId ?? null;
  const paseoServerId = meta.paseoServerId ?? meta.paseo_server_id ?? meta.paseo?.serverId ?? hostNodeId;
  if (paseoAgentId) {
    const raw = String(paseoAgentId).trim();
    push("paseo", raw.includes(".") ? raw : `${paseoServerId}.${raw}`);
  }
  const pluginId = unwrapPluginConversationId(meta.pluginSessionId ?? meta.sessionId ?? "");
  if (pluginId) push("antigravity", pluginId);
  if (meta.externalConversationId) push("antigravity", meta.externalConversationId);
  if (meta.conversationId && String(meta.conversationId).trim() !== conversationId) {
    push("antigravity", meta.conversationId);
  }
  return aliases;
}

export async function scanAntigravitySource({
  antigravityDir = undefined,
  hostNodeId = "local",
  includeArchived = true,
  includeThinking = false,
  sinceMs = 0,
  maxConversations = 2000
} = {}) {
  const home = os.homedir();
  const skippedSecretFiles = new Set();
  const droppedFields = new Set();
  let redactedTokens = 0;

  if (antigravityDir === null) {
    return {
      sourceKind: "antigravity",
      available: false,
      candidates: [],
      skippedSecretFiles: [],
      droppedFields: [],
      redactedTokens: 0
    };
  }

  const candidateRoots = [];
  if (typeof antigravityDir === "string" && antigravityDir.trim()) {
    candidateRoots.push(antigravityDir.trim());
  } else {
    const envHome = process.env.ANTIGRAVITY_HOME?.trim();
    if (envHome) candidateRoots.push(envHome);
    const cliRoot = path.join(home, ".gemini", "antigravity-cli");
    const ideRoot = path.join(home, ".gemini", "antigravity");
    if (!candidateRoots.includes(cliRoot)) candidateRoots.push(cliRoot);
    if (!candidateRoots.includes(ideRoot)) candidateRoots.push(ideRoot);
  }

  const existingRoots = candidateRoots.filter((dir) => {
    try { return Boolean(dir && fs.statSync(dir).isDirectory()); } catch { return false; }
  });

  if (existingRoots.length === 0) {
    return {
      sourceKind: "antigravity",
      available: false,
      candidates: [],
      skippedSecretFiles: [],
      droppedFields: [],
      redactedTokens: 0
    };
  }

  const candidates = [];
  const seenConversationIds = new Set();
  const cap = Math.max(1, Number(maxConversations) || 2000);

  for (const rootDir of existingRoots) {
    recordSecretFilesInDir(rootDir, skippedSecretFiles);

    const dbPath = path.join(rootDir, "conversation_summaries.db");
    const catalog = await readSummaryCatalog(dbPath, droppedFields);
    redactedTokens += catalog.redactedTokens;

    const brainDir = fs.existsSync(path.join(rootDir, "brain"))
      ? path.join(rootDir, "brain")
      : rootDir;
    if (brainDir !== rootDir) recordSecretFilesInDir(brainDir, skippedSecretFiles);

    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      entries = [];
    }

    let scannedCount = 0;
    for (const entry of entries) {
      if (scannedCount >= cap) break;
      if (entry.isFile()) {
        if (isAntigravitySecretFile(entry.name)) skippedSecretFiles.add(entry.name);
        continue;
      }
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (brainDir === rootDir && ["bin", "builtin", "cache", "crashes", "implicit", "log", "mcp", "presence", "skills", "updater", "annotations", "conversations"].includes(entry.name)) {
        continue;
      }

      const conversationId = entry.name;
      if (seenConversationIds.has(conversationId)) continue;

      const convDir = path.join(brainDir, conversationId);
      const transcriptPath = findAntigravityTranscriptPathSync(rootDir, conversationId);
      const summary = catalog.summaries.get(conversationId) ?? null;
      const localMeta = readConversationMeta(convDir, skippedSecretFiles, droppedFields);
      redactedTokens += localMeta.redactedTokens;

      if (!transcriptPath && !localMeta.meta && !summary) continue;

      let transcriptStat = null;
      if (transcriptPath) {
        try { transcriptStat = fs.statSync(transcriptPath); } catch { transcriptStat = null; }
      }
      let dirStat = null;
      try { dirStat = fs.statSync(convDir); } catch { dirStat = null; }

      const updatedAt = toIsoTime(
        localMeta.meta?.updatedAt ?? localMeta.meta?.lastModifiedTime ?? summary?.last_modified_time,
        transcriptStat ? new Date(transcriptStat.mtimeMs).toISOString()
          : (dirStat ? new Date(dirStat.mtimeMs).toISOString() : new Date().toISOString())
      );
      const updatedMs = Date.parse(updatedAt) || 0;
      if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;

      const archivedAt = localMeta.meta?.archivedAt
        ? toIsoTime(localMeta.meta.archivedAt, updatedAt)
        : (localMeta.meta?.archived === true || Number(summary?.killed) === 1 ? updatedAt : null);
      if (!includeArchived && archivedAt) continue;

      const header = transcriptPath && transcriptStat ? peekAntigravityHeader(transcriptPath, transcriptStat) : null;
      if (header) redactedTokens += header.redactedTokens;

      const inlineParsed = !transcriptPath && Array.isArray(localMeta.meta?.messages)
        ? parseInlineMessages(localMeta.meta.messages, conversationId, updatedAt)
        : null;
      if (inlineParsed) redactedTokens += inlineParsed.redactedTokens;

      const workspaceUris = [
        ...parseWorkspaceUris(localMeta.meta?.workspaceUris ?? localMeta.meta?.workspace_uris),
        ...parseWorkspaceUris(summary?.workspace_uris)
      ];
      const cwd = normalizeWorkspaceUri(
        localMeta.meta?.cwd ?? localMeta.meta?.workspacePath ?? localMeta.meta?.workspace ?? header?.cwd ?? workspaceUris[0] ?? null
      );
      const gitMeta = cwd && fs.existsSync(cwd) ? readGitWorkspaceMeta(cwd) : { branch: null, repoSlug: null, worktreeRoot: cwd, redactedTokens: 0 };
      redactedTokens += gitMeta.redactedTokens;

      const firstUserPrompt = header?.firstUserPrompt
        ?? inlineParsed?.firstUserPrompt
        ?? (typeof localMeta.meta?.firstUserPrompt === "string" ? redactCodingText(localMeta.meta.firstUserPrompt).text : null)
        ?? (typeof summary?.preview === "string" && summary.preview.trim() ? redactCodingText(summary.preview.trim()).text : null);

      const rawTitle = localMeta.meta?.title
        ?? (summary?.title && String(summary.title).trim() ? summary.title : null)
        ?? header?.title
        ?? (firstUserPrompt ? firstUserPrompt.slice(0, 80) : null)
        ?? `Antigravity ${conversationId.slice(0, 8)}`;
      const titleRed = redactCodingText(String(rawTitle));
      redactedTokens += titleRed.redactedCount;

      const rawProjectName = localMeta.meta?.project
        ?? (summary?.project_id && String(summary.project_id).trim() ? summary.project_id : null)
        ?? (gitMeta.repoSlug ? path.basename(gitMeta.repoSlug) : null)
        ?? (cwd ? path.basename(cwd) : "General");
      const projectRed = redactCodingText(String(rawProjectName));
      redactedTokens += projectRed.redactedCount;

      const rawBranch = localMeta.meta?.branch ?? gitMeta.branch ?? null;
      const branchRed = rawBranch ? redactCodingText(String(rawBranch)) : null;
      if (branchRed) redactedTokens += branchRed.redactedCount;

      const aliases = buildCrossSourceAliases(localMeta.meta, conversationId, hostNodeId);
      const createdAt = toIsoTime(
        localMeta.meta?.createdAt ?? header?.createdAt,
        updatedAt
      );

      const prRefs = [...new Set([
        ...(header?.prRefs ?? []),
        ...(inlineParsed?.prRefs ?? [])
      ])];

      seenConversationIds.add(conversationId);
      scannedCount += 1;

      candidates.push({
        sourceKind: "antigravity",
        hostNodeId,
        externalId: conversationId,
        sourcePath: transcriptPath ?? localMeta.metaPath ?? convDir,
        aliases,
        title: titleRed.text,
        firstUserPrompt,
        project: {
          name: projectRed.text,
          repoSlug: gitMeta.repoSlug ?? localMeta.meta?.repoSlug ?? null,
          rootPath: cwd ?? null
        },
        workspace: {
          externalWorkspaceId: cwd ? `antigravity:${cwd}` : null,
          cwd: cwd ?? null,
          worktreeRoot: gitMeta.worktreeRoot ?? cwd ?? null,
          kind: "local_checkout",
          branch: branchRed ? branchRed.text : null,
          baseBranch: null,
          displayName: cwd ? path.basename(cwd) : null
        },
        provider: "antigravity",
        model: localMeta.meta?.model ?? header?.model ?? null,
        status: archivedAt ? "archived" : (String(summary?.status ?? localMeta.meta?.status ?? "idle").toLowerCase() || "idle"),
        archivedAt,
        executionState: "history_only",
        historyOnlyReason: archivedAt ? "archived" : "antigravity_hosted",
        executionBinding: {
          mode: "history_only",
          runner: "antigravity",
          hostNodeId,
          externalRef: conversationId
        },
        prRefs,
        createdAt,
        updatedAt,
        estimatedBytes: Number(transcriptStat?.size ?? 0) || 512,
        metadata: {
          antigravityHosted: true,
          ...(summary?.parent_conversation_id ? { parentConversationId: summary.parent_conversation_id } : {})
        },
        loadEvents: async ({ startByteOffset = 0, expectedInode = null } = {}) => {
          if (transcriptPath && fs.existsSync(transcriptPath)) {
            const parsed = parseAntigravityTranscriptChunk(transcriptPath, {
              startByteOffset,
              expectedInode,
              sessionId: conversationId,
              includeThinking
            });
            return {
              events: parsed.events,
              redactedTokens: parsed.redactedTokens,
              nextByteOffset: parsed.nextByteOffset,
              inode: parsed.inode
            };
          }
          if (Array.isArray(localMeta.meta?.messages) && localMeta.meta.messages.length > 0) {
            const parsed = parseInlineMessages(localMeta.meta.messages, conversationId, updatedAt);
            return { events: parsed.events, redactedTokens: parsed.redactedTokens };
          }
          if (summary?.preview && String(summary.preview).trim()) {
            const red = redactCodingText(String(summary.preview).trim());
            return {
              events: [{
                type: "message",
                role: "user",
                text: red.text,
                executedBy: "linked:antigravity",
                sourceEventKey: `antigravity:${conversationId}:summary-preview`,
                ts: createdAt
              }],
              redactedTokens: red.redactedCount
            };
          }
          return { events: [], redactedTokens: 0 };
        }
      });
    }
  }

  return {
    sourceKind: "antigravity",
    available: true,
    candidates,
    skippedSecretFiles: [...skippedSecretFiles].sort(),
    droppedFields: [...droppedFields].sort(),
    redactedTokens
  };
}
