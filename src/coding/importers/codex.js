// Clean-room Standalone Codex importer (~/.codex/state_5.sqlite +
// ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl). Strictly read-only.
// Enforces OpenAGI single-writer safety rules (codexAppOwned, codexExecBarred,
// writerLocked, CONDUCTOR_CODEX_ORIGINATOR) when classifying verified_resumable
// vs history_only. Never opens auth.json or codex-lb.env.

import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { CONDUCTOR_CODEX_ORIGINATOR, codexAppOwned, codexExecBarred, isPidAlive as defaultIsPidAlive, openReadOnlyDb, repoFromRemote } from "../../fleet/contracts.js";
import { cleanCodexUserText } from "../../fleet/sources/codex.js";
import { isSecretFile, redactCodingText, stripSecretFields } from "../redact.js";

const execFileAsync = promisify(execFile);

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

function scanLinuxProcLocksByInode(files, { isPidAlive = defaultIsPidAlive } = {}) {
  const locked = new Set();
  let raw;
  try { raw = fs.readFileSync("/proc/locks", "utf8"); } catch { return locked; }
  const inoToId = new Map();
  for (const file of files) {
    try {
      const st = fs.statSync(file);
      if (st?.ino) inoToId.set(String(st.ino), path.basename(file, ".lock"));
    } catch { /* ignore vanished lock file */ }
  }
  if (inoToId.size === 0) return locked;
  for (const line of raw.split("\n")) {
    // Format: "992: FLOCK  ADVISORY  WRITE 427443 fc:01:201296915 0 EOF"
    const m = /^\s*\d+:\s+\S+\s+\S+\s+\S+\s+(\d+)\s+[^:\s]+:[^:\s]+:(\d+)\b/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ino = m[2];
    const id = inoToId.get(ino);
    if (id && Number.isFinite(pid) && isPidAlive(pid)) {
      locked.add(id);
    }
  }
  return locked;
}

function scanLinuxProcWriterLocks(dir, files, wantedSet, { isPidAlive = defaultIsPidAlive } = {}) {
  // 1. World-readable /proc/locks detects live flock()/fcntl() holders (e.g.
  //    Paseo's codex app-server) even inside systemd PrivateTmp / NoNewPrivileges.
  const locked = scanLinuxProcLocksByInode(files, { isPidAlive });
  // 2. Also inspect accessible /proc/<pid>/fd symlinks so open-fd-only holders
  //    (same-process tests or non-flock holders) are caught too.
  const dirPrefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
  const myUid = typeof process.getuid === "function" ? process.getuid() : null;
  let entries;
  try { entries = fs.readdirSync("/proc"); } catch { return locked; }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isFinite(pid)) continue;
    if (myUid !== null) {
      try { if (fs.statSync(`/proc/${name}`).uid !== myUid) continue; } catch { continue; }
    }
    let fds;
    try { fds = fs.readdirSync(`/proc/${name}/fd`); } catch { continue; }
    for (const fd of fds) {
      let target;
      try { target = fs.readlinkSync(`/proc/${name}/fd/${fd}`); } catch { continue; }
      if (!target.startsWith(dirPrefix) || !target.endsWith(".lock")) continue;
      const id = path.basename(target, ".lock");
      if (wantedSet && !wantedSet.has(id)) continue;
      if (isPidAlive(pid)) locked.add(id);
    }
  }
  return locked;
}

// Synchronously inspect `<codexHome>/thread-writer-locks/<id>.lock` matching
// `src/fleet/sources/codex.js:readWriterLocks`: on Linux uses `/proc/locks`
// (world-readable inside systemd sandboxes) + `/proc/<pid>/fd` (zero `lsof`
// dependency); on macOS/other platforms uses `lsof`.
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

  if (process.platform === "linux") {
    const procLocks = scanLinuxProcWriterLocks(dir, files, wanted, { isPidAlive });
    if (procLocks) return procLocks;
  }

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

// Async counterpart for live write preflight. The sync implementation must
// remain available to importers and direct-runner checks, but walking every
// `/proc/<pid>/fd` entry synchronously can starve the hosted HTTP server when
// many queues recover together. `find` performs the same read-only symlink
// match outside the Node event loop; the final PID check remains in-process.
export async function discoverCodexWriterLocks(
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  ids = null,
  { isPidAlive = defaultIsPidAlive } = {}
) {
  if (process.platform !== "linux") return discoverCodexWriterLocksSync(codexHome, ids, { isPidAlive });
  const locked = new Set();
  if (!codexHome) return locked;
  const dir = path.join(codexHome, "thread-writer-locks");
  let names;
  try { names = await fs.promises.readdir(dir); } catch { return locked; }
  const wanted = ids ? new Set(ids) : null;
  const files = names
    .filter((name) => name.endsWith(".lock") && (!wanted || wanted.has(name.slice(0, -5))))
    .map((name) => path.join(dir, name));
  if (files.length === 0) return locked;

  for (const id of scanLinuxProcLocksByInode(files, { isPidAlive })) locked.add(id);

  let stdout = "";
  try {
    const result = await execFileAsync("find", [
      "/proc", "-mindepth", "3", "-maxdepth", "3", "-type", "l",
      "-lname", `${dir}/*.lock`, "-printf", "%p\\0%l\\0"
    ], { encoding: "utf8", timeout: 5_000, maxBuffer: 8 * 1024 * 1024 });
    stdout = String(result.stdout ?? "");
  } catch (error) {
    // find returns non-zero for unreadable proc entries, but its stdout still
    // contains matches from accessible processes. Keep those matches; only a
    // missing tool, timeout, or empty output is inconclusive.
    stdout = String(error?.stdout ?? "");
    if (!stdout) return locked;
  }
  const parts = stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const procPath = parts[i];
    const target = parts[i + 1];
    const match = /^\/proc\/(\d+)\/fd\/\d+$/.exec(procPath);
    if (!match || !target.startsWith(`${dir}${path.sep}`) || !target.endsWith(".lock")) continue;
    const id = path.basename(target, ".lock");
    if (wanted && !wanted.has(id)) continue;
    const pid = Number(match[1]);
    if (Number.isFinite(pid) && isPidAlive(pid)) locked.add(id);
  }
  return locked;
}

// Queue drains often start together after a daemon restart. The Linux
// descriptor fallback above is intentionally synchronous because importers
// and direct-runner checks also use it, so coalesce concurrent whole-home
// reads at the async write-router boundary. Targeted reads still bypass the
// coalescer for one-off direct-runner checks.
export function createCodexWriterLockReader({ discover = discoverCodexWriterLocks } = {}) {
  const inFlightByHome = new Map();
  return (codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), ids = null, options = {}) => {
    if (ids !== null && ids !== undefined) {
      return Promise.resolve().then(() => discover(codexHome, ids, options));
    }
    const key = String(codexHome ?? "");
    const inFlight = inFlightByHome.get(key);
    if (inFlight) return inFlight;
    const next = Promise.resolve()
      .then(() => discover(codexHome, null, options))
      .finally(() => { if (inFlightByHome.get(key) === next) inFlightByHome.delete(key); });
    inFlightByHome.set(key, next);
    return next;
  };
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

function walkRolloutFiles(sessionsDir, skippedSecretFiles, compressed = null) {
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
      } else if (compressed && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl.zst")) {
        compressed.set(extractSessionIdFromFilename(entry.name.slice(0, -4)), full);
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

export function parseCodexRolloutChunk(filePath, { startByteOffset = 0, expectedInode = null, sessionId, maxBytes = DEFAULT_MAX_TRANSCRIPT_BYTES, fromHead = false } = {}) {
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

  return parseRolloutBytes({ buf, safeOffset, skippedPartialFirstLine, sessionId, stat });
}

function parseRolloutBytes({ buf, safeOffset, skippedPartialFirstLine, sessionId, stat }) {
  const events = [];
  const prRefs = [];
  const meta = { cwd: null, branch: null, repoSlug: null, model: null, originator: null, source: null, firstUserPrompt: null };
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

const CODEX_ROLLOUT_CACHE = new Map();
const CODEX_ROLLOUT_CACHE_TTL_MS = 30_000;

export function findCodexRolloutPathSync(codexHome, sessionId, knownSourcePath = null) {
  if (knownSourcePath) {
    try {
      if (fs.statSync(knownSourcePath).isFile()) return knownSourcePath;
    } catch { /* fall through to sessions scan */ }
  }
  if (!sessionId || !codexHome) return null;
  const now = Date.now();
  let entry = CODEX_ROLLOUT_CACHE.get(codexHome);
  if (!entry || now - entry.at > CODEX_ROLLOUT_CACHE_TTL_MS) {
    const sessionsDir = path.join(codexHome, "sessions");
    const compressed = new Map();
    const files = walkRolloutFiles(sessionsDir, [], compressed);
    const byId = new Map();
    for (const f of files) {
      const sid = extractSessionIdFromFilename(f);
      if (sid && !byId.has(sid)) byId.set(sid, f);
    }
    entry = { at: now, byId, compressed };
    CODEX_ROLLOUT_CACHE.set(codexHome, entry);
  }
  const hit = entry.byId.get(sessionId) ?? null;
  if (hit && fs.existsSync(hit)) return hit;
  return null;
}

// History only: a compressed log is not evidence of a resumable session.
// Keep one bounded tail in memory and preserve uncompressed event offsets.
export async function compressedCodexTail(codexHome, sessionId, { startByteOffset, expectedInode } = {}) {
  if (!zlib.createZstdDecompress || findCodexRolloutPathSync(codexHome, sessionId)) return null;
  const file = CODEX_ROLLOUT_CACHE.get(codexHome)?.compressed?.get(sessionId);
  if (!file) return null;
  const stat = fs.statSync(file);
  if (stat.ino === expectedInode && stat.size === startByteOffset) return { events: [], nextByteOffset: stat.size, inode: stat.ino, redactedTokens: 0 };
  const cap = DEFAULT_MAX_TRANSCRIPT_BYTES;
  const ring = Buffer.alloc(cap);
  let total = 0;
  await pipeline(fs.createReadStream(file), zlib.createZstdDecompress({ chunkSize: 128 * 1024 }), async chunks => {
    for await (const chunk of chunks) {
      if (total + chunk.length > 4 * 1024 ** 3) throw new Error("Codex archive exceeds history read budget");
      const offset = total % cap;
      const written = chunk.copy(ring, offset);
      if (written < chunk.length) chunk.copy(ring, 0, written);
      total += chunk.length;
    }
  });
  const end = total % cap;
  const buf = total <= cap ? ring.subarray(0, total) : Buffer.concat([ring.subarray(end), ring.subarray(0, end)]);
  const parsed = parseRolloutBytes({ buf, safeOffset: total - buf.length, skippedPartialFirstLine: total > cap, sessionId, stat });
  return { ...parsed, nextByteOffset: stat.size };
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

    // Peek metadata from rollout head (64KB max) only when SQLite catalog is missing fields.
    const needsPeek = Boolean(rolloutPath) && (!row?.cwd || !(row?.title || row?.name) || !row?.originator);
    const peek = needsPeek
      ? parseCodexRolloutChunk(rolloutPath, { startByteOffset: 0, sessionId: id, maxBytes: 65536, fromHead: true })
      : null;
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
