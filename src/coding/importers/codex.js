// Clean-room Standalone Codex importer (~/.codex/state_5.sqlite +
// ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl). Strictly read-only.
// Enforces OpenAGI single-writer safety rules (codexAppOwned, codexExecBarred,
// writerLocked, CONDUCTOR_CODEX_ORIGINATOR) when classifying verified_resumable
// vs history_only. Never opens auth.json or codex-lb.env.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONDUCTOR_CODEX_ORIGINATOR, codexAppOwned, codexExecBarred, isPidAlive as defaultIsPidAlive, openReadOnlyDb, repoFromRemote } from "../../fleet/contracts.js";
import { cleanCodexUserText } from "../../fleet/sources/codex.js";
import { isSecretFile, redactCodingText, stripSecretFields } from "../redact.js";

function sanitizeToolPayloadText(rawPayload) {
  if (typeof rawPayload === "string") {
    const trimmed = rawPayload.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") {
          const stripped = stripSecretFields(parsed);
          return { text: JSON.stringify(stripped.value), strippedCount: stripped.droppedFields.length + stripped.redactedCount };
        }
      } catch { /* keep raw text for redactCodingText */ }
    }
    return { text: rawPayload, strippedCount: 0 };
  }
  if (rawPayload && typeof rawPayload === "object") {
    const stripped = stripSecretFields(rawPayload);
    return { text: JSON.stringify(stripped.value), strippedCount: stripped.droppedFields.length + stripped.redactedCount };
  }
  return { text: JSON.stringify(rawPayload ?? {}), strippedCount: 0 };
}

// Synchronously inspect `<codexHome>/thread-writer-locks/<id>.lock` matching
// `src/fleet/sources/codex.js:readWriterLocks`: if a lock file is present and
// `lsof` confirms an alive holder (or `lsof` cannot answer), treat it as locked.
export function discoverCodexWriterLocksSync(
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  ids = null,
  { isPidAlive = defaultIsPidAlive } = {}
) {
  const locked = new Set();
  if (!codexHome) return locked;
  const dir = path.join(codexHome, "thread-writer-locks");
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return locked; }
  const wanted = ids ? new Set(ids) : null;
  const files = names
    .filter((name) => name.endsWith(".lock") && (!wanted || wanted.has(name.slice(0, -5))))
    .map((name) => path.join(dir, name));
  if (files.length === 0) return locked;

  let stdout = null;
  let lsofOk = false;
  try {
    stdout = execFileSync("lsof", ["-F", "pn", "--", ...files], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"]
    });
    lsofOk = true;
  } catch (err) {
    // lsof exits 1 when no process holds any of the queried files (not an error).
    if (err && err.status === 1) {
      stdout = String(err.stdout ?? "");
      lsofOk = true;
    }
  }
  if (!lsofOk) {
    for (const file of files) locked.add(path.basename(file, ".lock"));
    return locked;
  }
  let pid = null;
  for (const line of String(stdout ?? "").split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && Number.isFinite(pid) && isPidAlive(pid)) {
      locked.add(path.basename(line.slice(1), ".lock"));
    }
  }
  return locked;
}

function parseCatalogTimestampMs(raw) {
  if (raw == null || raw === "") return 0;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const str = String(raw).trim();
  if (!str) return 0;
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const n = Number(str);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? parsed : 0;
}

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const ROLLOUT_ID_RE = /rollout-[^-]+-[^-]+-[^-]+-[^-]+-[^-]+-(.+)\.jsonl$/;

export function isBinaryOnPath(binName, envPath = process.env.PATH ?? "") {
  const name = String(binName ?? "").trim();
  if (!name) return false;
  const isExecutable = (filePath) => {
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) return false;
      if (process.platform === "win32") return true;
      fs.accessSync(filePath, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (path.isAbsolute(name)) return isExecutable(name);
  const dirs = String(envPath ?? "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      if (isExecutable(path.join(dir, `${name}${ext}`))) return true;
    }
  }
  return false;
}

function extractSessionIdFromFilename(filename) {
  const base = path.basename(filename, ".jsonl");
  const m = ROLLOUT_ID_RE.exec(path.basename(filename));
  if (m?.[1]) return m[1];
  const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(base);
  if (uuidMatch) return uuidMatch[1];
  return base;
}

function walkRolloutFiles(sessionsDir, skippedSecretFiles) {
  const files = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isSecretFile(entry.name)) {
        skippedSecretFiles.push(entry.name);
        continue;
      }
      if (entry.name.endsWith(".jsonl") && entry.name.startsWith("rollout-")) {
        files.push(full);
      }
    }
  };
  if (fs.existsSync(sessionsDir)) walk(sessionsDir);
  return files;
}

async function readStateCatalog(codexHome) {
  const dbPath = path.join(codexHome, "state_5.sqlite");
  const byId = new Map();
  if (!fs.existsSync(dbPath)) return byId;
  let db = null;
  try {
    db = await openReadOnlyDb(dbPath);
    if (!db) return byId;
    const cols = new Set(db.prepare("PRAGMA table_info(threads)").all().map((c) => c.name));
    const wanted = [
      "id", "rollout_path", "updated_at", "updated_at_ms", "source", "model_provider", "cwd", "title", "name",
      "archived", "git_branch", "git_origin_url", "model", "thread_source", "originator"
    ].filter((c) => cols.has(c));
    if (!wanted.includes("id")) return byId;
    const rows = db.prepare(`SELECT ${wanted.join(", ")} FROM threads`).all();
    for (const row of rows) {
      if (row?.id) byId.set(String(row.id), row);
    }
  } catch {
    // Degrade gracefully to rollout JSONL scan.
  } finally {
    try { db?.close?.(); } catch { /* ignore */ }
  }
  return byId;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof part.text === "string") return part.text;
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

export function parseCodexRolloutChunk(filePath, { startByteOffset = 0, expectedInode = null, sessionId } = {}) {
  const stat = fs.statSync(filePath);
  const currentInode = Number(stat.ino) || 0;
  const inodeChanged = Boolean(expectedInode && currentInode && Number(expectedInode) !== currentInode);
  const safeOffset = (inodeChanged || startByteOffset > stat.size) ? 0 : startByteOffset;
  const fd = fs.openSync(filePath, "r");
  let buf = Buffer.alloc(0);
  try {
    const len = stat.size - safeOffset;
    if (len > 0) {
      buf = Buffer.allocUnsafe(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, safeOffset);
      if (bytesRead < len) buf = buf.subarray(0, bytesRead);
    }
  } finally {
    fs.closeSync(fd);
  }

  const events = [];
  const prRefs = [];
  const meta = { cwd: null, branch: null, repoSlug: null, model: null, originator: null, source: null, firstUserPrompt: null };
  let redactedTokens = 0;
  // Collapse mirrored Codex record pairs (`response_item` + `event_msg`) that
  // describe the same message while keeping distinct same-kind messages intact.
  const seenMirrors = new Map();
  const isMirroredDuplicate = (recordKind, role, text, ts) => {
    const bucket = Number.isFinite(Date.parse(ts)) ? Math.floor(Date.parse(ts) / 5000) : 0;
    const norm = String(text ?? "").replace(/\s+/g, " ").trim();
    const key = `${role}:${bucket}:${norm}`;
    const existing = seenMirrors.get(key);
    if (existing && !existing.has(recordKind)) {
      existing.add(recordKind);
      return true;
    }
    if (!existing) seenMirrors.set(key, new Set([recordKind]));
    return false;
  };

  let pos = 0;
  let committedByteOffset = safeOffset;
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

    const ts = obj.timestamp ?? obj.ts ?? new Date(stat.mtimeMs).toISOString();
    const payload = obj.payload ?? obj;

    if (obj.type === "session_meta" && payload && typeof payload === "object") {
      if (payload.cwd) meta.cwd ??= String(payload.cwd);
      if (payload.git?.branch) {
        const bRed = redactCodingText(String(payload.git.branch));
        redactedTokens += bRed.redactedCount;
        meta.branch ??= bRed.text;
      }
      if (payload.git?.repository_url) meta.repoSlug ??= repoFromRemote(payload.git.repository_url);
      if (payload.originator) meta.originator ??= String(payload.originator);
      if (payload.source) meta.source ??= String(payload.source);
      if (payload.model) meta.model ??= String(payload.model);
      continue;
    }
    if (obj.type === "turn_context" && payload && typeof payload === "object") {
      if (payload.cwd) meta.cwd = String(payload.cwd);
      if (payload.git?.branch) {
        const bRed = redactCodingText(String(payload.git.branch));
        redactedTokens += bRed.redactedCount;
        meta.branch = bRed.text;
      }
      if (payload.model) meta.model = String(payload.model);
      continue;
    }

    // Response items (messages & tool calls)
    if (obj.type === "response_item" || obj.type === "message" || payload?.type === "message") {
      const roleRaw = payload.role ?? obj.role;
      if (roleRaw === "user" || roleRaw === "assistant") {
        let text = extractTextFromContent(payload.content ?? payload.text ?? "");
        if (roleRaw === "user") text = cleanCodexUserText(text);
        if (!text) continue;
        for (const m of text.matchAll(PR_URL_RE)) {
          const ref = `${m[1]}#${m[2]}`;
          if (!prRefs.includes(ref)) prRefs.push(ref);
        }
        const red = redactCodingText(text);
        redactedTokens += red.redactedCount;
        if (roleRaw === "user" && !meta.firstUserPrompt) meta.firstUserPrompt = red.text;
        if (isMirroredDuplicate("response_item", roleRaw, red.text, ts)) continue;
        events.push({
          type: "message",
          role: roleRaw,
          text: red.text,
          executedBy: "linked:codex-cli",
          sourceChannel: "codex:response_item",
          sourceEventKey: `codex:${sessionId}:${curOffset}:${lineHash}`,
          ts
        });
      } else if (payload?.type === "function_call" || payload?.type === "custom_tool_call") {
        const callId = payload.call_id ?? payload.id ?? null;
        const name = String(payload.name ?? "tool");
        const rawPayload = payload.type === "custom_tool_call"
          ? (payload.input !== undefined ? payload.input : payload.arguments)
          : payload.arguments;
        const { text: argText, strippedCount } = sanitizeToolPayloadText(rawPayload);
        for (const m of argText.matchAll(PR_URL_RE)) {
          const ref = `${m[1]}#${m[2]}`;
          if (!prRefs.includes(ref)) prRefs.push(ref);
        }
        const red = redactCodingText(argText);
        redactedTokens += red.redactedCount + strippedCount;
        events.push({
          type: "tool_call",
          role: "assistant",
          text: `Tool: ${name}`,
          toolCalls: [{
            ...(callId ? { callId: String(callId) } : {}),
            name,
            argumentsPreview: red.text.slice(0, 2000)
          }],
          executedBy: "linked:codex-cli",
          sourceEventKey: `codex:${sessionId}:${curOffset}:${lineHash}`,
          ts
        });
      } else if (payload?.type === "function_call_output" || payload?.type === "custom_tool_call_output") {
        const callId = payload.call_id ?? payload.id ?? null;
        const rawOutput = payload.output !== undefined ? payload.output : payload.result;
        const { text: outText, strippedCount } = sanitizeToolPayloadText(rawOutput);
        for (const m of outText.matchAll(PR_URL_RE)) {
          const ref = `${m[1]}#${m[2]}`;
          if (!prRefs.includes(ref)) prRefs.push(ref);
        }
        const red = redactCodingText(outText);
        redactedTokens += red.redactedCount + strippedCount;
        const preview = red.text.slice(0, 2000);
        if (preview) {
          events.push({
            type: "tool_result",
            role: "tool",
            text: preview,
            toolCalls: [{
              ...(callId ? { callId: String(callId) } : {}),
              outputPreview: preview
            }],
            executedBy: "linked:codex-cli",
            sourceEventKey: `codex:${sessionId}:${curOffset}:${lineHash}`,
            ts
          });
        }
      }
      continue;
    }

    if (obj.type === "event_msg" && payload && typeof payload === "object") {
      if (payload.type === "user_message" && typeof payload.message === "string") {
        const cleaned = cleanCodexUserText(payload.message);
        if (!cleaned) continue;
        const red = redactCodingText(cleaned);
        redactedTokens += red.redactedCount;
        if (!meta.firstUserPrompt) meta.firstUserPrompt = red.text;
        if (isMirroredDuplicate("event_msg", "user", red.text, ts)) continue;
        events.push({
          type: "message",
          role: "user",
          text: red.text,
          executedBy: "linked:codex-cli",
          sourceChannel: "codex:event_msg",
          sourceEventKey: `codex:${sessionId}:${curOffset}:${lineHash}`,
          ts
        });
      } else if (payload.type === "agent_message" && typeof payload.message === "string") {
        const red = redactCodingText(payload.message);
        redactedTokens += red.redactedCount;
        if (isMirroredDuplicate("event_msg", "assistant", red.text, ts)) continue;
        events.push({
          type: "message",
          role: "assistant",
          text: red.text,
          executedBy: "linked:codex-cli",
          sourceChannel: "codex:event_msg",
          sourceEventKey: `codex:${sessionId}:${curOffset}:${lineHash}`,
          ts
        });
      }
    }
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

export function findCodexRolloutPathSync(codexHome, sessionId, knownSourcePath = null) {
  if (knownSourcePath) {
    try {
      if (fs.statSync(knownSourcePath).isFile()) return knownSourcePath;
    } catch { /* fall through to sessions scan */ }
  }
  if (!sessionId || !codexHome) return null;
  const sessionsDir = path.join(codexHome, "sessions");
  const files = walkRolloutFiles(sessionsDir, []);
  return files.find((f) => extractSessionIdFromFilename(f) === sessionId) ?? null;
}

export function codexSessionExistsSync(codexHome, sessionId, knownSourcePath = null) {
  return Boolean(findCodexRolloutPathSync(codexHome, sessionId, knownSourcePath));
}

export function classifyCodexExecutability({
  cwd,
  archived = false,
  writerLocked = false,
  originator = null,
  source = null,
  threadSource = null,
  sessionExists = true,
  codexBinaryAvailable = true,
  isDirectory = (dir) => { try { return Boolean(dir && fs.statSync(dir).isDirectory()); } catch { return false; } }
} = {}) {
  if (archived) return { executionState: "history_only", historyOnlyReason: "archived" };
  if (writerLocked) return { executionState: "history_only", historyOnlyReason: "writer_locked" };
  const threadShape = {
    kind: "codex",
    meta: { originator, source, threadSource }
  };
  if (originator === CONDUCTOR_CODEX_ORIGINATOR) {
    return { executionState: "history_only", historyOnlyReason: "conductor_owned" };
  }
  if (codexAppOwned(threadShape)) {
    return { executionState: "history_only", historyOnlyReason: "codex_app_owned" };
  }
  if (codexExecBarred(threadShape)) {
    return { executionState: "history_only", historyOnlyReason: "codex_cli_ownership_unverified" };
  }
  if (!sessionExists) {
    return { executionState: "history_only", historyOnlyReason: "session_file_missing" };
  }
  if (!isDirectory(cwd)) {
    return { executionState: "history_only", historyOnlyReason: "cwd_missing_on_host" };
  }
  if (!codexBinaryAvailable) {
    return { executionState: "history_only", historyOnlyReason: "codex_binary_missing" };
  }
  return { executionState: "verified_resumable", historyOnlyReason: null };
}

export async function scanCodexSource({
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  hostNodeId = "local",
  includeArchived = true,
  sinceMs = 0,
  writerLocks = undefined,
  codexBinaryAvailable = undefined,
  isDirectory = undefined
} = {}) {
  const resolvedCodexBinary = codexBinaryAvailable === undefined
    ? isBinaryOnPath("codex")
    : Boolean(codexBinaryAvailable);
  const skippedSecretFiles = [];
  let redactedTokens = 0;

  if (!codexHome || !fs.existsSync(codexHome)) {
    return { sourceKind: "codex", available: false, candidates: [], skippedSecretFiles, droppedFields: [], redactedTokens: 0 };
  }

  try {
    for (const entry of fs.readdirSync(codexHome, { withFileTypes: true })) {
      if (entry.isFile() && isSecretFile(entry.name)) {
        skippedSecretFiles.push(entry.name);
      }
    }
  } catch { /* ignore */ }

  const catalogById = await readStateCatalog(codexHome);
  const rolloutFiles = walkRolloutFiles(path.join(codexHome, "sessions"), skippedSecretFiles);
  const byId = new Map();

  for (const filePath of rolloutFiles) {
    const id = extractSessionIdFromFilename(filePath);
    byId.set(id, { id, rolloutPath: filePath, row: catalogById.get(id) ?? null });
  }
  for (const [id, row] of catalogById.entries()) {
    if (!byId.has(id)) {
      byId.set(id, { id, rolloutPath: row.rollout_path && fs.existsSync(row.rollout_path) ? row.rollout_path : null, row });
    }
  }

  const effectiveLocks = writerLocks !== undefined
    ? writerLocks
    : discoverCodexWriterLocksSync(codexHome, [...byId.keys()]);

  const candidates = [];
  for (const { id, rolloutPath, row } of byId.values()) {
    const stat = rolloutPath ? (() => { try { return fs.statSync(rolloutPath); } catch { return null; } })() : null;
    const updatedMs = parseCatalogTimestampMs(row?.updated_at_ms) || parseCatalogTimestampMs(row?.updated_at) || stat?.mtimeMs || 0;
    if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;
    const archived = Boolean(row?.archived);
    if (!includeArchived && archived) continue;

    // Peek metadata from rollout if not present in SQLite catalog.
    const peek = rolloutPath ? parseCodexRolloutChunk(rolloutPath, { startByteOffset: 0, sessionId: id }) : null;
    if (peek?.redactedTokens) redactedTokens += peek.redactedTokens;
    const cwd = row?.cwd ?? peek?.meta?.cwd ?? null;
    const rawBranch = row?.git_branch ?? peek?.meta?.branch ?? null;
    const branchRed = rawBranch != null ? redactCodingText(String(rawBranch)) : null;
    if (branchRed) redactedTokens += branchRed.redactedCount;
    const branch = branchRed ? branchRed.text : null;
    const repoSlug = (row?.git_origin_url ? repoFromRemote(row.git_origin_url) : null) ?? peek?.meta?.repoSlug ?? null;
    const originator = row?.originator ?? peek?.meta?.originator ?? null;
    const source = row?.source ?? peek?.meta?.source ?? null;
    const threadSource = row?.thread_source ?? null;
    const model = row?.model ?? peek?.meta?.model ?? null;

    const rawTitle = row?.title ?? row?.name ?? peek?.meta?.firstUserPrompt ?? `Codex ${id.slice(0, 8)}`;
    const titleRed = redactCodingText(rawTitle);
    redactedTokens += titleRed.redactedCount;

    const writerLocked = effectiveLocks instanceof Set ? effectiveLocks.has(id) : Boolean(effectiveLocks?.[id]);
    const classification = classifyCodexExecutability({
      cwd,
      archived,
      writerLocked,
      originator,
      source,
      threadSource,
      sessionExists: Boolean(rolloutPath && fs.existsSync(rolloutPath)),
      codexBinaryAvailable: resolvedCodexBinary,
      ...(isDirectory ? { isDirectory } : {})
    });

    const projectName = repoSlug ? repoSlug.split("/").pop() : (cwd ? path.basename(cwd) : "General");
    const updatedAt = updatedMs > 0 ? new Date(updatedMs).toISOString() : new Date().toISOString();

    candidates.push({
      sourceKind: "codex",
      hostNodeId,
      externalId: id,
      sourcePath: rolloutPath,
      aliases: [{ sourceKind: "codex", externalId: id }],
      title: titleRed.text.slice(0, 160),
      firstUserPrompt: peek?.meta?.firstUserPrompt ?? null,
      project: { name: projectName, repoSlug, rootPath: cwd },
      workspace: { cwd, branch, kind: "local_checkout" },
      provider: "codex",
      model,
      status: archived ? "archived" : "idle",
      archivedAt: archived ? updatedAt : null,
      executionState: classification.executionState,
      historyOnlyReason: classification.historyOnlyReason,
      executionBinding: {
        mode: classification.executionState,
        runner: "codex",
        hostNodeId,
        externalRef: id
      },
      prRefs: peek?.prRefs ?? [],
      metadata: {
        originator,
        source,
        threadSource
      },
      createdAt: stat?.birthtimeMs ? new Date(stat.birthtimeMs).toISOString() : updatedAt,
      updatedAt,
      estimatedBytes: stat?.size ?? 0,
      loadEvents: async ({ startByteOffset = 0, expectedInode = null } = {}) => {
        if (!rolloutPath || !fs.existsSync(rolloutPath)) {
          return { events: [], redactedTokens: 0, nextByteOffset: startByteOffset, inode: 0 };
        }
        return parseCodexRolloutChunk(rolloutPath, { startByteOffset, expectedInode, sessionId: id });
      }
    });
  }

  return {
    sourceKind: "codex",
    available: true,
    candidates,
    skippedSecretFiles,
    droppedFields: [],
    redactedTokens
  };
}
