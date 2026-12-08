// Clean-room Conductor importer (non-destructive, strictly read-only).
// Discovers Conductor workspaces & sessions from:
//   - ~/conductor/workspaces/<repo>/<workspace> (configurable via conductorWorkspacesDir)
//   - ~/.conductor (configurable via conductorDir)
//   - conductor.db SQLite catalog & session_messages (read-only)
// Links any matching Claude Code or Codex transcripts for full conversation history
// and cross-source Tier-1 deduplication against Paseo, Codex, and Claude Code.
// STRICT DENYLIST: never opens .env*, *.key, *.pem, credentials*, auth.json, or any secret file;
// strips secret metadata fields and redacts secrets via src/coding/redact.js.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openReadOnlyDb, repoFromRemote } from "../../fleet/contracts.js";
import { isSecretFile, redactCodingText, stripSecretFields } from "../redact.js";
import { provenanceKey } from "../store.js";
import { findClaudeTranscriptPathSync, parseClaudeTranscriptChunk } from "./claude.js";
import { findCodexRolloutPathSync, parseCodexRolloutChunk } from "./codex.js";

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const IGNORED_DIRS = new Set([".git", "node_modules", ".next", ".turbo", "dist", "build", ".venv", "__pycache__"]);

function normalizePathKey(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  let resolved = path.resolve(trimmed);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // Keep path.resolve when directory no longer exists on disk.
  }
  return resolved.length > 1 && resolved.endsWith(path.sep) ? resolved.slice(0, -1) : resolved;
}

function dbTimeToIso(value, fallback = null) {
  const text = String(value ?? "").trim();
  if (!text) return fallback;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(text)) {
    const ms = Date.parse(`${text.replace(" ", "T")}Z`);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  const ms = Date.parse(text);
  if (Number.isFinite(ms)) return new Date(ms).toISOString();
  return fallback;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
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

function recordSecretFilesInDir(dirPath, skippedSecretFiles) {
  if (!dirPath) return;
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isFile() && isSecretFile(entry.name)) {
      skippedSecretFiles.add(entry.name);
    }
  }
}

export function readGitWorkspaceMeta(workspacePath) {
  const out = { branch: null, repoSlug: null, worktreeRoot: workspacePath || null, redactedTokens: 0 };
  if (!workspacePath) return out;
  const dotGit = path.join(workspacePath, ".git");
  let gitDir = null;
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else if (st.isFile()) {
      const pointer = fs.readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/im.exec(pointer);
      if (match?.[1]) {
        gitDir = path.resolve(workspacePath, match[1].trim());
      }
    }
  } catch {
    return out;
  }
  if (!gitDir) return out;

  try {
    const headRaw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(headRaw);
    if (refMatch?.[1]) {
      const red = redactCodingText(refMatch[1].trim());
      out.branch = red.text;
      out.redactedTokens += red.redactedCount;
    }
  } catch { /* ignore */ }

  let configDir = gitDir;
  try {
    const commonRaw = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    if (commonRaw) configDir = path.resolve(gitDir, commonRaw);
  } catch { /* ignore */ }

  for (const candidateConfig of [path.join(gitDir, "config"), path.join(configDir, "config")]) {
    try {
      const cfg = fs.readFileSync(candidateConfig, "utf8");
      const originSection = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(cfg);
      if (originSection?.[1]) {
        const urlMatch = /^\s*url\s*=\s*(.+)$/m.exec(originSection[1]);
        if (urlMatch?.[1]) {
          const slug = repoFromRemote(urlMatch[1].trim());
          if (slug) {
            out.repoSlug = slug;
            break;
          }
        }
      }
    } catch { /* ignore */ }
  }
  return out;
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

export function parseConductorDbMessages(db, sessionId, { includeThinking = false, updatedAt = null } = {}) {
  const events = [];
  const prRefs = [];
  let firstUserPrompt = null;
  let redactedTokens = 0;

  let cols;
  try {
    cols = new Set(db.prepare("PRAGMA table_info(session_messages)").all().map((c) => c.name));
  } catch {
    return { events, prRefs, firstUserPrompt, redactedTokens };
  }
  if (!cols.has("session_id") || !cols.has("role") || !cols.has("content")) {
    return { events, prRefs, firstUserPrompt, redactedTokens };
  }

  const selectCols = [
    "rowid AS row_id",
    "role",
    "content",
    cols.has("created_at") ? "created_at" : "NULL AS created_at",
    cols.has("sent_at") ? "sent_at" : "NULL AS sent_at",
    cols.has("cancelled_at") ? "cancelled_at" : "NULL AS cancelled_at"
  ];
  const orderBy = cols.has("sent_at") ? "ORDER BY sent_at, rowid" : "ORDER BY rowid";
  let rows = [];
  try {
    rows = db.prepare(`SELECT ${selectCols.join(", ")} FROM session_messages WHERE session_id = ? ${orderBy}`).all(sessionId);
  } catch {
    return { events, prRefs, firstUserPrompt, redactedTokens };
  }

  for (const row of rows) {
    if (row.cancelled_at) continue;
    const ts = dbTimeToIso(row.created_at ?? row.sent_at, updatedAt) ?? new Date().toISOString();
    const baseKey = `conductor:${sessionId}:row:${row.row_id}`;

    if (row.role === "user") {
      const rawText = String(row.content ?? "").trim();
      if (!rawText) continue;
      for (const ref of extractPrRefs(rawText)) {
        if (!prRefs.includes(ref)) prRefs.push(ref);
      }
      const red = redactCodingText(rawText);
      redactedTokens += red.redactedCount;
      if (!firstUserPrompt && red.text) firstUserPrompt = red.text;
      events.push({
        type: "message",
        role: "user",
        text: red.text,
        executedBy: "linked:conductor",
        sourceEventKey: baseKey,
        ts
      });
      continue;
    }

    let ev = null;
    try {
      ev = JSON.parse(String(row.content ?? ""));
    } catch {
      const plain = String(row.content ?? "").trim();
      if (!plain) continue;
      const red = redactCodingText(plain);
      redactedTokens += red.redactedCount;
      events.push({
        type: "message",
        role: "assistant",
        text: red.text,
        executedBy: "linked:conductor",
        sourceEventKey: baseKey,
        ts
      });
      continue;
    }
    if (!ev || typeof ev !== "object") continue;

    if (ev.type === "error") {
      const red = redactCodingText(String(ev.content ?? ev.message ?? "Session error"));
      redactedTokens += red.redactedCount;
      events.push({
        type: "error",
        role: "system",
        text: red.text,
        executedBy: "linked:conductor",
        sourceEventKey: baseKey,
        ts
      });
      continue;
    }

    if (ev.type === "assistant" || ev.type === "user") {
      const content = ev.message?.content ?? ev.content;
      const textParts = [];
      const thinkingParts = [];
      const toolCalls = [];
      if (typeof content === "string" && content.trim()) {
        textParts.push(content.trim());
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
            textParts.push(block.text.trim());
          } else if (includeThinking && block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
            thinkingParts.push(`[thinking] ${block.thinking.trim()}`);
          } else if (block.type === "tool_use") {
            const clean = sanitizeToolValue(block.input ?? {});
            redactedTokens += clean.strippedCount;
            const red = redactCodingText(clean.text);
            redactedTokens += red.redactedCount;
            toolCalls.push({
              id: block.id ?? null,
              name: String(block.name ?? "tool"),
              argumentsPreview: red.text.slice(0, 1000)
            });
          } else if (block.type === "tool_result") {
            const clean = sanitizeToolValue(block.content ?? "");
            redactedTokens += clean.strippedCount;
            const red = redactCodingText(clean.text);
            redactedTokens += red.redactedCount;
            for (const ref of extractPrRefs(red.text)) {
              if (!prRefs.includes(ref)) prRefs.push(ref);
            }
            if (red.text.trim()) {
              toolCalls.push({
                id: block.tool_use_id ?? null,
                name: "tool_result",
                status: block.is_error ? "error" : "ok",
                outputPreview: red.text.slice(0, 1000)
              });
            }
          }
        }
      }

      if (thinkingParts.length) {
        const thinkRed = redactCodingText(thinkingParts.join("\n"));
        redactedTokens += thinkRed.redactedCount;
        events.push({
          type: "thinking",
          role: ev.type,
          text: thinkRed.text,
          executedBy: "linked:conductor",
          sourceEventKey: `${baseKey}:thinking`,
          ts
        });
      }

      const rawCombined = textParts.join("\n").trim();
      if (!rawCombined && toolCalls.length === 0) continue;
      for (const ref of extractPrRefs(rawCombined)) {
        if (!prRefs.includes(ref)) prRefs.push(ref);
      }
      const red = redactCodingText(rawCombined);
      redactedTokens += red.redactedCount;
      events.push({
        type: red.text ? "message" : "tool_call",
        role: ev.type,
        text: red.text || `Tool: ${toolCalls.map((t) => t.name).join(", ")}`,
        ...(toolCalls.length ? { toolCalls } : {}),
        executedBy: "linked:conductor",
        sourceEventKey: baseKey,
        ts
      });
    }
  }

  return { events, prRefs, firstUserPrompt, redactedTokens };
}

function peekTranscriptHeaderMeta(filePath, kind, stat) {
  const maxBytes = Math.min(Number(stat?.size ?? 0) || 0, 65_536);
  if (maxBytes <= 0) return null;
  const fd = fs.openSync(filePath, "r");
  let text = "";
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    text = buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  const meta = { cwd: null, branch: null, repoSlug: null, model: null, firstUserPrompt: null, createdAt: null };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== "object") continue;
    const ts = obj.timestamp ?? obj.ts ?? null;
    if (!meta.createdAt && ts) meta.createdAt = String(ts);
    if (kind === "claude") {
      if (obj.cwd && !meta.cwd) meta.cwd = String(obj.cwd);
      if (obj.gitBranch && !meta.branch) meta.branch = redactCodingText(String(obj.gitBranch)).text;
      const msg = obj.message ?? obj;
      if (msg?.model && !meta.model) meta.model = String(msg.model);
      if (obj.type === "user" && !meta.firstUserPrompt) {
        const raw = typeof msg?.content === "string"
          ? msg.content
          : Array.isArray(msg?.content)
            ? msg.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n")
            : "";
        if (raw.trim()) meta.firstUserPrompt = redactCodingText(raw.trim()).text;
      }
      if (meta.cwd && meta.firstUserPrompt) break;
    } else {
      const payload = obj.payload ?? obj;
      if (obj.type === "session_meta" && payload && typeof payload === "object") {
        if (payload.cwd && !meta.cwd) meta.cwd = String(payload.cwd);
        if (payload.git?.branch && !meta.branch) meta.branch = redactCodingText(String(payload.git.branch)).text;
        if (payload.git?.repository_url && !meta.repoSlug) meta.repoSlug = repoFromRemote(payload.git.repository_url);
        if (payload.model && !meta.model) meta.model = String(payload.model);
      } else if (obj.type === "turn_context" && payload && typeof payload === "object") {
        if (payload.cwd && !meta.cwd) meta.cwd = String(payload.cwd);
        if (payload.git?.branch && !meta.branch) meta.branch = redactCodingText(String(payload.git.branch)).text;
        if (payload.model && !meta.model) meta.model = String(payload.model);
      }
      if (meta.cwd && (meta.branch || meta.repoSlug)) break;
    }
  }
  return meta.cwd ? meta : null;
}

function buildTranscriptCwdIndex({ claudeHome, codexHome, targetCwds = null, skippedSecretFiles }) {
  const byCwd = new Map();
  const addMatch = (cwd, entry) => {
    const key = normalizePathKey(cwd);
    if (!key) return;
    if (targetCwds && !targetCwds.has(key)) return;
    if (!byCwd.has(key)) byCwd.set(key, []);
    byCwd.get(key).push(entry);
  };

  // Index Claude transcripts by cwd (read-only, secret-denylisted, bounded header peek).
  if (claudeHome && fs.existsSync(claudeHome)) {
    const projectsDir = path.join(claudeHome, "projects");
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
          skippedSecretFiles.add(entry.name);
          continue;
        }
        if (!entry.name.endsWith(".jsonl")) continue;
        const filePath = path.join(dirPath, entry.name);
        let stat;
        try { stat = fs.statSync(filePath); } catch { continue; }
        const sessionId = entry.name.slice(0, -".jsonl".length);
        try {
          const headerMeta = peekTranscriptHeaderMeta(filePath, "claude", stat);
          const normCwd = normalizePathKey(headerMeta?.cwd);
          if (!normCwd || (targetCwds && !targetCwds.has(normCwd))) continue;
          const peek = stat.size <= 64 * 1024 * 1024
            ? parseClaudeTranscriptChunk(filePath, { startByteOffset: 0, sessionId })
            : { meta: headerMeta, prRefs: [] };
          addMatch(peek.meta?.cwd ?? headerMeta.cwd, {
            sourceKind: "claude",
            externalId: sessionId,
            filePath,
            meta: peek.meta ?? headerMeta,
            prRefs: peek.prRefs ?? [],
            mtimeMs: stat.mtimeMs,
            size: stat.size
          });
        } catch { /* ignore corrupt jsonl */ }
      }
    }
  }

  // Index Codex rollouts by cwd (read-only, secret-denylisted, bounded header peek).
  if (codexHome && fs.existsSync(codexHome)) {
    const sessionsDir = path.join(codexHome, "sessions");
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
          skippedSecretFiles.add(entry.name);
          continue;
        }
        if (!entry.name.endsWith(".jsonl") || !entry.name.startsWith("rollout-")) continue;
        let stat;
        try { stat = fs.statSync(full); } catch { continue; }
        const base = path.basename(entry.name, ".jsonl");
        const m = /rollout-[^-]+-[^-]+-[^-]+-[^-]+-[^-]+-(.+)\.jsonl$/.exec(entry.name);
        const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(base);
        const sessionId = m?.[1] ?? uuidMatch?.[1] ?? base;
        try {
          const headerMeta = peekTranscriptHeaderMeta(full, "codex", stat);
          const normCwd = normalizePathKey(headerMeta?.cwd);
          if (!normCwd || (targetCwds && !targetCwds.has(normCwd))) continue;
          const peek = stat.size <= 64 * 1024 * 1024
            ? parseCodexRolloutChunk(full, { startByteOffset: 0, sessionId })
            : { meta: headerMeta, prRefs: [] };
          addMatch(peek.meta?.cwd ?? headerMeta.cwd, {
            sourceKind: "codex",
            externalId: sessionId,
            filePath: full,
            meta: peek.meta ?? headerMeta,
            prRefs: peek.prRefs ?? [],
            mtimeMs: stat.mtimeMs,
            size: stat.size
          });
        } catch { /* ignore corrupt jsonl */ }
      }
    };
    if (fs.existsSync(sessionsDir)) walk(sessionsDir);
  }

  return byCwd;
}

function collectConductorJsonRecords(dirPath, skippedSecretFiles, droppedFields) {
  const sessions = [];
  const workspaces = [];
  let redactedTokens = 0;

  if (!dirPath || !fs.existsSync(dirPath)) {
    return { sessions, workspaces, redactedTokens };
  }

  const visit = (dir, depth = 0) => {
    if (depth > 3) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        // Don't recurse into checked-out repo workspaces during metadata JSON sweep.
        if (depth === 0 && entry.name === "workspaces") continue;
        visit(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isSecretFile(entry.name)) {
        skippedSecretFiles.add(entry.name);
        continue;
      }
      if (!entry.name.endsWith(".json")) continue;
      const raw = readJsonSafe(full);
      if (!raw || typeof raw !== "object") continue;

      const stripped = stripSecretFields(raw);
      for (const f of stripped.droppedFields) droppedFields.add(f);
      redactedTokens += stripped.redactedCount;
      const clean = stripped.value;

      const pushItem = (obj) => {
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
        const looksLikeSession = Boolean(
          obj.sessionId || obj.claudeSessionId || obj.claude_session_id
          || obj.codexSessionId || obj.codex_session_id
          || Array.isArray(obj.messages) || Array.isArray(obj.events)
          || path.basename(dir).toLowerCase() === "sessions"
        );
        const looksLikeWorkspace = Boolean(
          obj.workspaceId || obj.workspace_id || obj.local_id || obj.workspacePath || obj.workspace_path || obj.cwd
        );
        if (looksLikeSession) {
          sessions.push({ record: obj, sourcePath: full });
        } else if (looksLikeWorkspace) {
          workspaces.push({ record: obj, sourcePath: full });
        }
      };

      if (Array.isArray(clean)) {
        for (const item of clean) pushItem(item);
      } else {
        if (Array.isArray(clean.sessions)) {
          for (const s of clean.sessions) sessions.push({ record: s, sourcePath: full });
        }
        if (Array.isArray(clean.workspaces)) {
          for (const w of clean.workspaces) workspaces.push({ record: w, sourcePath: full });
        }
        if (!Array.isArray(clean.sessions) && !Array.isArray(clean.workspaces)) {
          pushItem(clean);
        }
      }
    }
  };

  visit(dirPath, 0);
  return { sessions, workspaces, redactedTokens };
}

function discoverWorkspaceDirectories(workspacesRoot, skippedSecretFiles) {
  const discovered = [];
  if (!workspacesRoot || !fs.existsSync(workspacesRoot)) return discovered;
  recordSecretFilesInDir(workspacesRoot, skippedSecretFiles);

  let topEntries = [];
  try { topEntries = fs.readdirSync(workspacesRoot, { withFileTypes: true }); } catch { return discovered; }

  for (const top of topEntries) {
    if (!top.isDirectory() || top.name.startsWith(".") || IGNORED_DIRS.has(top.name)) continue;
    const topPath = path.join(workspacesRoot, top.name);
    recordSecretFilesInDir(topPath, skippedSecretFiles);

    // Depth-1 workspace (direct git worktree or has .conductor/conductor.json)
    const isDirectWorkspace = fs.existsSync(path.join(topPath, ".git"))
      || fs.existsSync(path.join(topPath, ".conductor"))
      || fs.existsSync(path.join(topPath, "conductor.json"));
    if (isDirectWorkspace) {
      discovered.push({ repoHint: null, workspaceName: top.name, workspacePath: topPath });
      continue;
    }

    // Depth-2 workspace: ~/conductor/workspaces/<repo>/<workspace>
    let subEntries = [];
    try { subEntries = fs.readdirSync(topPath, { withFileTypes: true }); } catch { continue; }
    for (const sub of subEntries) {
      if (!sub.isDirectory() || sub.name.startsWith(".") || IGNORED_DIRS.has(sub.name)) continue;
      const wsPath = path.join(topPath, sub.name);
      recordSecretFilesInDir(wsPath, skippedSecretFiles);
      discovered.push({ repoHint: top.name, workspaceName: sub.name, workspacePath: wsPath });
    }
  }
  return discovered;
}

function readWorkspaceLocalMeta(wsPath, skippedSecretFiles, droppedFields) {
  let meta = null;
  let metaPath = null;
  let redactedTokens = 0;

  const dotConductor = path.join(wsPath, ".conductor");
  if (fs.existsSync(dotConductor)) {
    recordSecretFilesInDir(dotConductor, skippedSecretFiles);
  }

  const candidates = [
    path.join(dotConductor, "session.json"),
    path.join(dotConductor, "workspace.json"),
    path.join(dotConductor, "metadata.json"),
    path.join(wsPath, "conductor.json")
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    if (isSecretFile(path.basename(file))) {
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
    const role = roleRaw === "user" ? "user" : roleRaw === "assistant" ? "assistant" : roleRaw === "error" ? "system" : null;
    if (!role) continue;
    const rawText = String(msg.text ?? msg.content ?? msg.message ?? "").trim();
    if (!rawText) continue;
    for (const ref of extractPrRefs(rawText)) {
      if (!prRefs.includes(ref)) prRefs.push(ref);
    }
    const red = redactCodingText(rawText);
    redactedTokens += red.redactedCount;
    if (role === "user" && !firstUserPrompt && red.text) firstUserPrompt = red.text;
    const ts = dbTimeToIso(msg.timestamp ?? msg.ts ?? msg.createdAt, updatedAt) ?? new Date().toISOString();
    const idToken = msg.id ?? msg.uuid ?? `idx:${i}:${crypto.createHash("sha256").update(rawText).digest("hex").slice(0, 12)}`;
    events.push({
      type: roleRaw === "error" ? "error" : "message",
      role,
      text: red.text,
      executedBy: "linked:conductor",
      sourceEventKey: `conductor:${sessionId}:${idToken}`,
      ts
    });
  }
  return { events, prRefs, firstUserPrompt, redactedTokens };
}

export async function scanConductorSource({
  conductorDir = undefined,
  conductorWorkspacesDir = undefined,
  conductorDb = undefined,
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
  hostNodeId = "local",
  includeArchived = true,
  includeThinking = false,
  sinceMs = 0
} = {}) {
  const home = os.homedir();
  const skippedSecretFiles = new Set();
  const droppedFields = new Set();
  let redactedTokens = 0;

  const usingDefaultConductorDir = conductorDir === undefined;
  const resolvedConductorDir = conductorDir === null
    ? null
    : (conductorDir ?? (process.env.CONDUCTOR_HOME || path.join(home, ".conductor")));

  const workspaceRoots = [];
  if (conductorWorkspacesDir !== null) {
    if (typeof conductorWorkspacesDir === "string" && conductorWorkspacesDir.trim()) {
      workspaceRoots.push(conductorWorkspacesDir.trim());
    } else if (!usingDefaultConductorDir && resolvedConductorDir) {
      workspaceRoots.push(path.join(resolvedConductorDir, "workspaces"));
    } else if (usingDefaultConductorDir) {
      workspaceRoots.push(process.env.CONDUCTOR_WORKSPACES_DIR || path.join(home, "conductor", "workspaces"));
    }
  }
  if (resolvedConductorDir && usingDefaultConductorDir) {
    const nested = path.join(resolvedConductorDir, "workspaces");
    if (!workspaceRoots.includes(nested)) workspaceRoots.push(nested);
  }

  const dbCandidates = [];
  if (conductorDb !== null) {
    if (typeof conductorDb === "string" && conductorDb.trim()) {
      dbCandidates.push(conductorDb.trim());
    } else {
      if (resolvedConductorDir) dbCandidates.push(path.join(resolvedConductorDir, "conductor.db"));
      if (usingDefaultConductorDir) {
        const defaultDb = process.env.CONDUCTOR_DB
          || path.join(home, "Library", "Application Support", "com.conductor.app", "conductor.db");
        if (!dbCandidates.includes(defaultDb)) dbCandidates.push(defaultDb);
      }
    }
  }

  const existingConductorDir = Boolean(resolvedConductorDir && fs.existsSync(resolvedConductorDir));
  const existingWorkspaceRoots = workspaceRoots.filter((dir) => dir && fs.existsSync(dir));
  const existingDbPath = dbCandidates.find((file) => file && fs.existsSync(file)) ?? null;

  if (!existingConductorDir && existingWorkspaceRoots.length === 0 && !existingDbPath) {
    return {
      sourceKind: "conductor",
      available: false,
      candidates: [],
      skippedSecretFiles: [],
      droppedFields: [],
      redactedTokens: 0
    };
  }

  if (existingConductorDir) {
    recordSecretFilesInDir(resolvedConductorDir, skippedSecretFiles);
  }

  // Collect records from all 3 sources and deduplicate cleanly before emitting candidates.
  const candidates = [];
  const seenExternalIds = new Set();
  const seenProviderSessionKeys = new Set();
  const coveredWorkspacePaths = new Set();

  const pushCandidate = (cand) => {
    if (!cand?.externalId || seenExternalIds.has(cand.externalId)) return;
    seenExternalIds.add(cand.externalId);
    for (const alias of cand.aliases ?? []) {
      if (alias?.sourceKind && alias?.externalId) {
        seenProviderSessionKeys.add(`${alias.sourceKind}:${alias.externalId}`);
      }
    }
    const normCwd = normalizePathKey(cand.workspace?.cwd);
    if (normCwd) coveredWorkspacePaths.add(normCwd);
    candidates.push(cand);
  };

  const makeTranscriptLoader = ({ dbPath = null, dbSessionId = null, inlineMessages = null, claudeSessionId = null, codexSessionId = null, updatedAt = null }) => {
    return async ({ startByteOffset = 0, expectedInode = null } = {}) => {
      if (dbPath && dbSessionId && fs.existsSync(dbPath)) {
        const db = await openReadOnlyDb(dbPath);
        if (db) {
          try {
            const parsedDb = parseConductorDbMessages(db, dbSessionId, { includeThinking, updatedAt });
            if (parsedDb.events.length > 0) {
              return { events: parsedDb.events, redactedTokens: parsedDb.redactedTokens };
            }
          } finally {
            try { db.close(); } catch { /* ignore */ }
          }
        }
      }
      if (Array.isArray(inlineMessages) && inlineMessages.length > 0) {
        const parsedInline = parseInlineMessages(inlineMessages, dbSessionId ?? "inline", updatedAt);
        return { events: parsedInline.events, redactedTokens: parsedInline.redactedTokens };
      }
      if (claudeSessionId && claudeHome) {
        const claudePath = findClaudeTranscriptPathSync(claudeHome, claudeSessionId);
        if (claudePath) {
          const parsed = parseClaudeTranscriptChunk(claudePath, {
            startByteOffset,
            expectedInode,
            sessionId: claudeSessionId,
            includeThinking
          });
          const claudeProvId = provenanceKey("claude", hostNodeId, claudeSessionId);
          return {
            events: parsed.events.map((ev) => ({ ...ev, provenanceId: ev.provenanceId ?? claudeProvId })),
            redactedTokens: parsed.redactedTokens,
            nextByteOffset: parsed.nextByteOffset,
            inode: parsed.inode,
            providerFallback: "claude"
          };
        }
      }
      if (codexSessionId && codexHome) {
        const rolloutPath = findCodexRolloutPathSync(codexHome, codexSessionId);
        if (rolloutPath) {
          const parsed = parseCodexRolloutChunk(rolloutPath, {
            startByteOffset,
            expectedInode,
            sessionId: codexSessionId
          });
          const codexProvId = provenanceKey("codex", hostNodeId, codexSessionId);
          return {
            events: parsed.events.map((ev) => ({ ...ev, provenanceId: ev.provenanceId ?? codexProvId })),
            redactedTokens: parsed.redactedTokens,
            nextByteOffset: parsed.nextByteOffset,
            inode: parsed.inode,
            providerFallback: "codex"
          };
        }
      }
      return { events: [], redactedTokens: 0 };
    };
  };

  // --- Source A: Read-only conductor.db SQLite catalog ---
  if (existingDbPath) {
    const db = await openReadOnlyDb(existingDbPath);
    if (db) {
      try {
        const sCols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((c) => c.name));
        const wCols = new Set(db.prepare("PRAGMA table_info(workspaces)").all().map((c) => c.name));
        const rCols = new Set(db.prepare("PRAGMA table_info(repos)").all().map((c) => c.name));

        if (sCols.has("id")) {
          const select = [
            "s.id AS id",
            sCols.has("status") ? "s.status AS status" : "NULL AS status",
            sCols.has("claude_session_id") ? "s.claude_session_id AS claude_session_id" : "NULL AS claude_session_id",
            sCols.has("codex_session_id") ? "s.codex_session_id AS codex_session_id" : "NULL AS codex_session_id",
            sCols.has("title") ? "s.title AS title" : "NULL AS title",
            sCols.has("model") ? "s.model AS model" : "NULL AS model",
            sCols.has("created_at") ? "s.created_at AS created_at" : "NULL AS created_at",
            sCols.has("updated_at") ? "s.updated_at AS updated_at" : "NULL AS updated_at",
            sCols.has("archived_at") ? "s.archived_at AS archived_at" : "NULL AS archived_at",
            sCols.has("is_hidden") ? "COALESCE(s.is_hidden, 0) AS is_hidden" : "0 AS is_hidden"
          ];
          let joinClause = "";
          if (sCols.has("workspace_id") && wCols.has("local_id")) {
            joinClause += " LEFT JOIN workspaces w ON w.local_id = s.workspace_id";
            select.push(
              "w.local_id AS workspace_local_id",
              wCols.has("directory_name") ? "w.directory_name AS directory_name" : "NULL AS directory_name",
              wCols.has("branch") ? "w.branch AS branch" : "NULL AS branch",
              wCols.has("base_branch") ? "w.base_branch AS base_branch" : "NULL AS base_branch",
              wCols.has("workspace_path") ? "w.workspace_path AS workspace_path" : "NULL AS workspace_path",
              wCols.has("state") ? "w.state AS workspace_state" : "NULL AS workspace_state",
              wCols.has("pr_title") ? "w.pr_title AS pr_title" : "NULL AS pr_title"
            );
            if (wCols.has("repository_id") && rCols.has("id")) {
              joinClause += " LEFT JOIN repos r ON r.id = w.repository_id";
              select.push(
                rCols.has("remote_url") ? "r.remote_url AS remote_url" : "NULL AS remote_url",
                rCols.has("root_path") ? "r.root_path AS repo_root_path" : "NULL AS repo_root_path",
                rCols.has("name") ? "r.name AS repo_name" : "NULL AS repo_name"
              );
            }
          }

          const rows = db.prepare(`SELECT ${select.join(", ")} FROM sessions s${joinClause}`).all();
          const dbSize = (() => { try { return fs.statSync(existingDbPath).size; } catch { return 0; } })();
          for (const row of rows) {
            if (row.is_hidden) continue;
            const sessionId = String(row.id ?? "").trim();
            if (!sessionId) continue;
            const isArchived = Boolean(row.archived_at) || String(row.workspace_state ?? "").toLowerCase() === "archived";
            if (!includeArchived && isArchived) continue;

            const updatedAt = dbTimeToIso(row.updated_at ?? row.created_at) ?? new Date().toISOString();
            const updatedMs = Date.parse(updatedAt) || 0;
            if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;

            const cwd = row.workspace_path ? String(row.workspace_path) : null;
            const gitMeta = cwd && fs.existsSync(cwd) ? readGitWorkspaceMeta(cwd) : { branch: null, repoSlug: null, redactedTokens: 0 };
            redactedTokens += gitMeta.redactedTokens;

            const parsedPreview = parseConductorDbMessages(db, sessionId, { includeThinking: false, updatedAt });
            redactedTokens += parsedPreview.redactedTokens;

            const claudeId = row.claude_session_id ? String(row.claude_session_id).trim() : null;
            const codexId = row.codex_session_id ? String(row.codex_session_id).trim() : null;
            const aliases = [{ sourceKind: "conductor", externalId: sessionId }];
            if (claudeId) aliases.push({ sourceKind: "claude", externalId: claudeId });
            if (codexId) aliases.push({ sourceKind: "codex", externalId: codexId });

            const rawTitle = (row.title && row.title !== "Untitled" ? row.title : null)
              ?? row.pr_title
              ?? parsedPreview.firstUserPrompt
              ?? row.directory_name
              ?? `Conductor ${sessionId.slice(0, 8)}`;
            const titleRed = redactCodingText(String(rawTitle));
            redactedTokens += titleRed.redactedCount;

            const repoSlug = (row.remote_url ? repoFromRemote(row.remote_url) : null) ?? gitMeta.repoSlug ?? null;
            const rawProjName = row.repo_name
              ?? (repoSlug ? repoSlug.split("/").pop() : null)
              ?? (row.repo_root_path ? path.basename(row.repo_root_path) : null)
              ?? (cwd ? path.basename(path.dirname(cwd)) : null)
              ?? "General";
            const projRed = redactCodingText(String(rawProjName));
            redactedTokens += projRed.redactedCount;

            const rawBranch = row.branch ?? gitMeta.branch ?? null;
            const branchRed = rawBranch ? redactCodingText(String(rawBranch)) : null;
            if (branchRed) redactedTokens += branchRed.redactedCount;

            const rawBaseBranch = row.base_branch ?? null;
            const baseBranchRed = rawBaseBranch ? redactCodingText(String(rawBaseBranch)) : null;
            if (baseBranchRed) redactedTokens += baseBranchRed.redactedCount;

            const rawDisplay = row.directory_name ?? (cwd ? path.basename(cwd) : null);
            const displayRed = rawDisplay ? redactCodingText(String(rawDisplay)) : null;
            if (displayRed) redactedTokens += displayRed.redactedCount;

            const archivedAt = isArchived ? (dbTimeToIso(row.archived_at) ?? updatedAt) : null;
            const provider = codexId && !claudeId ? "codex" : "claude";

            pushCandidate({
              sourceKind: "conductor",
              hostNodeId,
              externalId: sessionId,
              sourcePath: existingDbPath,
              aliases,
              title: titleRed.text.slice(0, 160),
              firstUserPrompt: parsedPreview.firstUserPrompt ?? null,
              project: {
                name: projRed.text,
                repoSlug,
                rootPath: row.repo_root_path ?? cwd ?? null
              },
              workspace: {
                externalWorkspaceId: row.workspace_local_id ? String(row.workspace_local_id) : null,
                cwd,
                worktreeRoot: cwd,
                kind: "worktree",
                branch: branchRed ? branchRed.text : null,
                baseBranch: baseBranchRed ? baseBranchRed.text : null,
                displayName: displayRed ? displayRed.text : null
              },
              provider,
              model: row.model ? String(row.model) : null,
              status: isArchived ? "archived" : (row.status === "working" ? "running" : row.status === "waiting" ? "waiting" : "idle"),
              archivedAt,
              executionState: "history_only",
              historyOnlyReason: isArchived ? "archived" : "conductor_hosted",
              executionBinding: {
                mode: "history_only",
                runner: "conductor",
                hostNodeId,
                externalRef: sessionId
              },
              prRefs: parsedPreview.prRefs,
              metadata: {
                conductorHosted: true,
                conductorSessionId: sessionId,
                ...(row.workspace_local_id ? { conductorWorkspaceId: String(row.workspace_local_id) } : {})
              },
              createdAt: dbTimeToIso(row.created_at) ?? updatedAt,
              updatedAt,
              estimatedBytes: Math.min(dbSize, 65_536),
              loadEvents: makeTranscriptLoader({
                dbPath: existingDbPath,
                dbSessionId: sessionId,
                claudeSessionId: claudeId,
                codexSessionId: codexId,
                updatedAt
              })
            });
          }
        }
      } catch {
        // Degrade gracefully if conductor.db has unexpected schema or is unreadable.
      } finally {
        try { db.close(); } catch { /* ignore */ }
      }
    }
  }

  // --- Source B: ~/.conductor JSON metadata files ---
  const jsonRecords = existingConductorDir
    ? collectConductorJsonRecords(resolvedConductorDir, skippedSecretFiles, droppedFields)
    : { sessions: [], workspaces: [], redactedTokens: 0 };
  redactedTokens += jsonRecords.redactedTokens;

  const jsonWorkspacesById = new Map();
  for (const { record } of jsonRecords.workspaces) {
    const wsId = String(record.workspaceId ?? record.workspace_id ?? record.local_id ?? record.id ?? "").trim();
    if (wsId) jsonWorkspacesById.set(wsId, record);
  }

  for (const { record, sourcePath } of jsonRecords.sessions) {
    const sessionId = String(record.sessionId ?? record.session_id ?? record.id ?? "").trim();
    if (!sessionId) continue;

    const wsRef = record.workspaceId ?? record.workspace_id ? jsonWorkspacesById.get(String(record.workspaceId ?? record.workspace_id)) : null;
    const archivedAt = record.archivedAt ?? record.archived_at ?? wsRef?.archivedAt ?? null;
    if (!includeArchived && archivedAt) continue;

    let statSize = 0;
    let statMtimeIso = new Date().toISOString();
    try {
      const st = fs.statSync(sourcePath);
      statSize = st.size;
      statMtimeIso = new Date(st.mtimeMs).toISOString();
    } catch { /* ignore */ }

    const updatedAt = dbTimeToIso(record.updatedAt ?? record.updated_at ?? record.lastActivityAt ?? record.createdAt, statMtimeIso);
    const updatedMs = Date.parse(updatedAt) || 0;
    if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;

    const cwd = record.cwd ?? record.workspacePath ?? record.workspace_path ?? wsRef?.cwd ?? wsRef?.workspacePath ?? wsRef?.path ?? null;
    const gitMeta = cwd && fs.existsSync(cwd) ? readGitWorkspaceMeta(cwd) : { branch: null, repoSlug: null, redactedTokens: 0 };
    redactedTokens += gitMeta.redactedTokens;

    const claudeId = String(record.claudeSessionId ?? record.claude_session_id ?? "").trim() || null;
    const codexId = String(record.codexSessionId ?? record.codex_session_id ?? "").trim() || null;
    const aliases = [{ sourceKind: "conductor", externalId: sessionId }];
    if (claudeId) aliases.push({ sourceKind: "claude", externalId: claudeId });
    if (codexId) aliases.push({ sourceKind: "codex", externalId: codexId });

    const inlineMessages = Array.isArray(record.messages) ? record.messages : (Array.isArray(record.events) ? record.events : null);
    const inlinePreview = inlineMessages ? parseInlineMessages(inlineMessages, sessionId, updatedAt) : null;
    if (inlinePreview) redactedTokens += inlinePreview.redactedTokens;

    const rawTitle = record.title ?? record.name ?? inlinePreview?.firstUserPrompt ?? wsRef?.displayName ?? wsRef?.name ?? `Conductor ${sessionId.slice(0, 8)}`;
    const titleRed = redactCodingText(String(rawTitle));
    redactedTokens += titleRed.redactedCount;

    const repoSlug = (record.repoSlug ?? wsRef?.repoSlug ?? null)
      ?? (record.remoteUrl || wsRef?.remoteUrl ? repoFromRemote(record.remoteUrl ?? wsRef?.remoteUrl) : null)
      ?? gitMeta.repoSlug
      ?? null;
    const rawProjName = record.projectName ?? wsRef?.projectName
      ?? (repoSlug ? repoSlug.split("/").pop() : null)
      ?? (cwd ? path.basename(path.dirname(cwd)) : null)
      ?? "General";
    const projRed = redactCodingText(String(rawProjName));
    redactedTokens += projRed.redactedCount;

    const rawBranch = record.branch ?? wsRef?.branch ?? gitMeta.branch ?? null;
    const branchRed = rawBranch ? redactCodingText(String(rawBranch)) : null;
    if (branchRed) redactedTokens += branchRed.redactedCount;

    const rawBaseBranch = record.baseBranch ?? record.base_branch ?? wsRef?.baseBranch ?? null;
    const baseBranchRed = rawBaseBranch ? redactCodingText(String(rawBaseBranch)) : null;
    if (baseBranchRed) redactedTokens += baseBranchRed.redactedCount;

    const rawDisplay = record.workspaceName ?? wsRef?.displayName ?? wsRef?.name ?? (cwd ? path.basename(cwd) : null);
    const displayRed = rawDisplay ? redactCodingText(String(rawDisplay)) : null;
    if (displayRed) redactedTokens += displayRed.redactedCount;

    const provider = String(record.provider ?? (codexId && !claudeId ? "codex" : claudeId ? "claude" : "conductor")).toLowerCase();

    pushCandidate({
      sourceKind: "conductor",
      hostNodeId,
      externalId: sessionId,
      sourcePath,
      aliases,
      title: titleRed.text.slice(0, 160),
      firstUserPrompt: inlinePreview?.firstUserPrompt ?? null,
      project: {
        name: projRed.text,
        repoSlug,
        rootPath: record.repoRoot ?? wsRef?.rootPath ?? cwd ?? null
      },
      workspace: {
        externalWorkspaceId: record.workspaceId ?? record.workspace_id ?? wsRef?.workspaceId ?? wsRef?.id ?? null,
        cwd,
        worktreeRoot: cwd,
        kind: "worktree",
        branch: branchRed ? branchRed.text : null,
        baseBranch: baseBranchRed ? baseBranchRed.text : null,
        displayName: displayRed ? displayRed.text : null
      },
      provider,
      model: record.model ? String(record.model) : null,
      status: archivedAt ? "archived" : String(record.status ?? "idle"),
      archivedAt,
      executionState: "history_only",
      historyOnlyReason: archivedAt ? "archived" : "conductor_hosted",
      executionBinding: {
        mode: "history_only",
        runner: "conductor",
        hostNodeId,
        externalRef: sessionId
      },
      prRefs: inlinePreview?.prRefs ?? [],
      metadata: {
        conductorHosted: true,
        conductorSessionId: sessionId,
        ...(record.workspaceId || wsRef?.workspaceId ? { conductorWorkspaceId: String(record.workspaceId ?? wsRef?.workspaceId) } : {})
      },
      createdAt: dbTimeToIso(record.createdAt ?? record.created_at, updatedAt),
      updatedAt,
      estimatedBytes: statSize,
      loadEvents: makeTranscriptLoader({
        dbSessionId: sessionId,
        inlineMessages,
        claudeSessionId: claudeId,
        codexSessionId: codexId,
        updatedAt
      })
    });
  }

  // --- Source C: ~/conductor/workspaces directory tree + linked Claude/Codex transcripts ---
  const discoveredDirs = [];
  const seenWsDirKeys = new Set();
  for (const wsRoot of existingWorkspaceRoots) {
    for (const entry of discoverWorkspaceDirectories(wsRoot, skippedSecretFiles)) {
      const key = normalizePathKey(entry.workspacePath);
      if (!key || seenWsDirKeys.has(key)) continue;
      seenWsDirKeys.add(key);
      discoveredDirs.push(entry);
    }
  }
  // Also include standalone workspace JSON records from ~/.conductor that have a cwd.
  for (const { record, sourcePath } of jsonRecords.workspaces) {
    const cwd = record.cwd ?? record.workspacePath ?? record.workspace_path ?? record.path ?? null;
    const key = normalizePathKey(cwd);
    if (!key || seenWsDirKeys.has(key)) continue;
    seenWsDirKeys.add(key);
    discoveredDirs.push({
      repoHint: record.projectName ?? record.repoName ?? null,
      workspaceName: record.displayName ?? record.name ?? path.basename(cwd),
      workspacePath: cwd,
      jsonMeta: record,
      jsonSourcePath: sourcePath
    });
  }

  const transcriptIndex = discoveredDirs.length > 0
    ? buildTranscriptCwdIndex({ claudeHome, codexHome, targetCwds: seenWsDirKeys, skippedSecretFiles })
    : new Map();

  for (const ws of discoveredDirs) {
    const normWsPath = normalizePathKey(ws.workspacePath);
    const localMetaRes = fs.existsSync(ws.workspacePath)
      ? readWorkspaceLocalMeta(ws.workspacePath, skippedSecretFiles, droppedFields)
      : { meta: null, metaPath: null, redactedTokens: 0 };
    redactedTokens += localMetaRes.redactedTokens;

    const mergedMeta = { ...(ws.jsonMeta ?? {}), ...(localMetaRes.meta ?? {}) };
    const gitMeta = fs.existsSync(ws.workspacePath)
      ? readGitWorkspaceMeta(ws.workspacePath)
      : { branch: null, repoSlug: null, redactedTokens: 0 };
    redactedTokens += gitMeta.redactedTokens;

    const repoSlug = (mergedMeta.repoSlug ?? null)
      ?? (mergedMeta.remoteUrl ? repoFromRemote(mergedMeta.remoteUrl) : null)
      ?? gitMeta.repoSlug
      ?? null;
    const rawProjectName = mergedMeta.projectName
      ?? (repoSlug ? repoSlug.split("/").pop() : null)
      ?? ws.repoHint
      ?? path.basename(path.dirname(ws.workspacePath))
      ?? "General";
    const projRed = redactCodingText(String(rawProjectName));
    redactedTokens += projRed.redactedCount;

    const rawBranch = mergedMeta.branch ?? gitMeta.branch ?? null;
    const branchRed = rawBranch ? redactCodingText(String(rawBranch)) : null;
    if (branchRed) redactedTokens += branchRed.redactedCount;

    const rawBaseBranch = mergedMeta.baseBranch ?? mergedMeta.base_branch ?? null;
    const baseBranchRed = rawBaseBranch ? redactCodingText(String(rawBaseBranch)) : null;
    if (baseBranchRed) redactedTokens += baseBranchRed.redactedCount;

    const rawDisplay = mergedMeta.displayName ?? mergedMeta.name ?? ws.workspaceName;
    const displayRed = redactCodingText(String(rawDisplay));
    redactedTokens += displayRed.redactedCount;

    const wsSlug = ws.repoHint ? `${ws.repoHint}/${ws.workspaceName}` : ws.workspaceName;
    const wsStat = (() => { try { return fs.statSync(ws.workspacePath); } catch { return null; } })();
    const wsUpdatedAt = dbTimeToIso(
      mergedMeta.updatedAt ?? mergedMeta.updated_at,
      wsStat ? new Date(wsStat.mtimeMs).toISOString() : new Date().toISOString()
    );
    const archivedAt = mergedMeta.archivedAt ?? mergedMeta.archived_at ?? null;
    if (!includeArchived && archivedAt) continue;

    // Gather linked Claude/Codex transcripts for this workspace (by explicit ID or cwd match).
    const linkedTranscripts = [];
    const seenLinked = new Set();
    const explicitClaudeId = String(mergedMeta.claudeSessionId ?? mergedMeta.claude_session_id ?? "").trim();
    const explicitCodexId = String(mergedMeta.codexSessionId ?? mergedMeta.codex_session_id ?? "").trim();
    if (explicitClaudeId && claudeHome) {
      const p = findClaudeTranscriptPathSync(claudeHome, explicitClaudeId);
      if (p && !seenLinked.has(`claude:${explicitClaudeId}`)) {
        seenLinked.add(`claude:${explicitClaudeId}`);
        const st = (() => { try { return fs.statSync(p); } catch { return null; } })();
        const peek = parseClaudeTranscriptChunk(p, { startByteOffset: 0, sessionId: explicitClaudeId });
        linkedTranscripts.push({ sourceKind: "claude", externalId: explicitClaudeId, filePath: p, meta: peek.meta, prRefs: peek.prRefs, mtimeMs: st?.mtimeMs ?? 0, size: st?.size ?? 0 });
      }
    }
    if (explicitCodexId && codexHome) {
      const p = findCodexRolloutPathSync(codexHome, explicitCodexId);
      if (p && !seenLinked.has(`codex:${explicitCodexId}`)) {
        seenLinked.add(`codex:${explicitCodexId}`);
        const st = (() => { try { return fs.statSync(p); } catch { return null; } })();
        const peek = parseCodexRolloutChunk(p, { startByteOffset: 0, sessionId: explicitCodexId });
        linkedTranscripts.push({ sourceKind: "codex", externalId: explicitCodexId, filePath: p, meta: peek.meta, prRefs: peek.prRefs, mtimeMs: st?.mtimeMs ?? 0, size: st?.size ?? 0 });
      }
    }
    for (const matched of transcriptIndex.get(normWsPath) ?? []) {
      const k = `${matched.sourceKind}:${matched.externalId}`;
      if (!seenLinked.has(k)) {
        seenLinked.add(k);
        linkedTranscripts.push(matched);
      }
    }

    if (linkedTranscripts.length > 0) {
      for (const tr of linkedTranscripts) {
        const provKey = `${tr.sourceKind}:${tr.externalId}`;
        if (seenProviderSessionKeys.has(provKey)) continue;
        const trUpdatedMs = tr.mtimeMs || Date.parse(wsUpdatedAt) || 0;
        if (sinceMs > 0 && trUpdatedMs > 0 && trUpdatedMs < sinceMs) continue;
        const trUpdatedAt = trUpdatedMs > 0 ? new Date(trUpdatedMs).toISOString() : wsUpdatedAt;

        const rawTitle = mergedMeta.title ?? tr.meta?.firstUserPrompt ?? `${displayRed.text} (${tr.sourceKind})`;
        const titleRed = redactCodingText(String(rawTitle));
        redactedTokens += titleRed.redactedCount;

        const externalId = mergedMeta.sessionId
          ? String(mergedMeta.sessionId)
          : `ws:${wsSlug}:${tr.sourceKind}:${tr.externalId}`;
        const trBranch = branchRed?.text ?? tr.meta?.branch ?? null;

        pushCandidate({
          sourceKind: "conductor",
          hostNodeId,
          externalId,
          sourcePath: localMetaRes.metaPath ?? ws.jsonSourcePath ?? tr.filePath,
          aliases: [
            { sourceKind: "conductor", externalId },
            { sourceKind: tr.sourceKind, externalId: tr.externalId }
          ],
          title: titleRed.text.slice(0, 160),
          firstUserPrompt: tr.meta?.firstUserPrompt ?? null,
          project: {
            name: projRed.text,
            repoSlug: repoSlug ?? tr.meta?.repoSlug ?? null,
            rootPath: ws.workspacePath
          },
          workspace: {
            externalWorkspaceId: mergedMeta.workspaceId ?? `conductor:${wsSlug}`,
            cwd: ws.workspacePath,
            worktreeRoot: ws.workspacePath,
            kind: "worktree",
            branch: trBranch,
            baseBranch: baseBranchRed ? baseBranchRed.text : null,
            displayName: displayRed.text
          },
          provider: tr.sourceKind,
          model: tr.meta?.model ?? mergedMeta.model ?? null,
          status: archivedAt ? "archived" : "idle",
          archivedAt,
          executionState: "history_only",
          historyOnlyReason: archivedAt ? "archived" : "conductor_hosted",
          executionBinding: {
            mode: "history_only",
            runner: "conductor",
            hostNodeId,
            externalRef: externalId
          },
          prRefs: tr.prRefs ?? [],
          metadata: {
            conductorHosted: true,
            conductorWorkspaceName: ws.workspaceName,
            conductorWorkspaceId: String(mergedMeta.workspaceId ?? `conductor:${wsSlug}`),
            linkedProvider: tr.sourceKind,
            linkedSessionId: tr.externalId
          },
          createdAt: tr.meta?.createdAt ?? trUpdatedAt,
          updatedAt: trUpdatedAt,
          estimatedBytes: tr.size || 0,
          loadEvents: makeTranscriptLoader({
            claudeSessionId: tr.sourceKind === "claude" ? tr.externalId : null,
            codexSessionId: tr.sourceKind === "codex" ? tr.externalId : null,
            updatedAt: trUpdatedAt
          })
        });
      }
      continue;
    }

    // No transcript linked yet and not already covered by DB/JSON session: emit workspace metadata record.
    if (normWsPath && coveredWorkspacePaths.has(normWsPath)) continue;
    const wsUpdatedMs = Date.parse(wsUpdatedAt) || 0;
    if (sinceMs > 0 && wsUpdatedMs > 0 && wsUpdatedMs < sinceMs) continue;

    const inlineMessages = Array.isArray(mergedMeta.messages) ? mergedMeta.messages : null;
    const externalId = String(mergedMeta.sessionId ?? mergedMeta.id ?? `ws:${wsSlug}`);
    const inlinePreview = inlineMessages ? parseInlineMessages(inlineMessages, externalId, wsUpdatedAt) : null;
    if (inlinePreview) redactedTokens += inlinePreview.redactedTokens;

    const rawTitle = mergedMeta.title ?? inlinePreview?.firstUserPrompt ?? `${projRed.text} · ${displayRed.text}`;
    const titleRed = redactCodingText(String(rawTitle));
    redactedTokens += titleRed.redactedCount;

    pushCandidate({
      sourceKind: "conductor",
      hostNodeId,
      externalId,
      sourcePath: localMetaRes.metaPath ?? ws.jsonSourcePath ?? ws.workspacePath,
      aliases: [{ sourceKind: "conductor", externalId }],
      title: titleRed.text.slice(0, 160),
      firstUserPrompt: inlinePreview?.firstUserPrompt ?? null,
      project: {
        name: projRed.text,
        repoSlug,
        rootPath: ws.workspacePath
      },
      workspace: {
        externalWorkspaceId: String(mergedMeta.workspaceId ?? `conductor:${wsSlug}`),
        cwd: ws.workspacePath,
        worktreeRoot: ws.workspacePath,
        kind: "worktree",
        branch: branchRed ? branchRed.text : null,
        baseBranch: baseBranchRed ? baseBranchRed.text : null,
        displayName: displayRed.text
      },
      provider: String(mergedMeta.provider ?? "conductor"),
      model: mergedMeta.model ? String(mergedMeta.model) : null,
      status: archivedAt ? "archived" : "idle",
      archivedAt,
      executionState: "history_only",
      historyOnlyReason: archivedAt ? "archived" : "conductor_hosted",
      executionBinding: {
        mode: "history_only",
        runner: "conductor",
        hostNodeId,
        externalRef: externalId
      },
      prRefs: inlinePreview?.prRefs ?? [],
      metadata: {
        conductorHosted: true,
        conductorWorkspaceName: ws.workspaceName,
        conductorWorkspaceId: String(mergedMeta.workspaceId ?? `conductor:${wsSlug}`)
      },
      createdAt: dbTimeToIso(mergedMeta.createdAt ?? mergedMeta.created_at, wsUpdatedAt),
      updatedAt: wsUpdatedAt,
      estimatedBytes: localMetaRes.metaPath ? (() => { try { return fs.statSync(localMetaRes.metaPath).size; } catch { return 0; } })() : 0,
      loadEvents: makeTranscriptLoader({
        dbSessionId: externalId,
        inlineMessages,
        updatedAt: wsUpdatedAt
      })
    });
  }

  return {
    sourceKind: "conductor",
    available: true,
    candidates,
    skippedSecretFiles: [...skippedSecretFiles].sort(),
    droppedFields: [...droppedFields].sort(),
    redactedTokens
  };
}
