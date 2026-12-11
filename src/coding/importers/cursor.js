// Clean-room Cursor importer (strictly read-only, bounded).
// Reads Cursor workspace storage (`workspaceStorage/*/workspace.json` +
// `state.vscdb` composer/aichat entries via Node's built-in `node:sqlite`,
// optionally hydrating split bubbles from `globalStorage/state.vscdb`) as well
// as `~/.cursor/chats/*` and `~/.cursor/projects/*` JSON/JSONL files.
// Gracefully skips missing, locked, or corrupted databases.
// Always imports conversations as `history_only` (`source: "cursor"`).
// STRICT DENYLIST: never opens `.env*`, `*.key`, `*.pem`, `auth.json`,
// `cli-config.json`, `credentials*`, or any secret file; strips secret fields
// and redacts secrets via redact.js.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openImmutableDb, openReadOnlyDb } from "../../fleet/contracts.js";
import { isSecretFile, redactCodingText, stripSecretFields } from "../redact.js";
import { readGitWorkspaceMeta } from "./conductor.js";

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const CURSOR_CONFIG_FILES = new Set(["cli-config.json", "auth.json", "storage.json", "settings.json"]);
const DEFAULT_MAX_WORKSPACES = 200;
const DEFAULT_MAX_SESSIONS_PER_WORKSPACE = 100;
const DEFAULT_MAX_FILES = 300;
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB per JSON/JSONL file

function isDirSafe(dirPath) {
  if (!dirPath) return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function readDirBounded(dirPath, limit = 500) {
  if (!dirPath) return [];
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true }).slice(0, limit);
  } catch {
    return [];
  }
}

function recordSecretFilesInDir(dirPath, skippedSecretFiles) {
  for (const entry of readDirBounded(dirPath, 200)) {
    if (entry.isFile() && isSecretFile(entry.name)) {
      skippedSecretFiles.add(entry.name);
    }
  }
}

function readJsonSafe(filePath, maxBytes = DEFAULT_MAX_FILE_BYTES) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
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
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function extractPrRefs(text) {
  const refs = [];
  for (const m of String(text ?? "").matchAll(PR_URL_RE)) {
    const ref = `${m[1]}#${m[2]}`;
    if (!refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

function decodeWorkspaceUri(rawUri) {
  const str = String(rawUri ?? "").trim();
  if (!str) return null;
  if (str.startsWith("file://")) {
    try {
      const url = new URL(str);
      let decoded = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(decoded)) decoded = decoded.slice(1);
      return decoded || null;
    } catch {
      return decodeURIComponent(str.replace(/^file:\/\//, "")) || null;
    }
  }
  if (path.isAbsolute(str)) return str;
  return null;
}

function resolveWorkspaceCwd(wsDir) {
  const wsJsonPath = path.join(wsDir, "workspace.json");
  const wsJson = readJsonSafe(wsJsonPath, 256 * 1024);
  if (!wsJson || typeof wsJson !== "object") return null;
  const candidate = wsJson.folder ?? wsJson.workspace ?? wsJson.path ?? null;
  if (typeof candidate === "string") return decodeWorkspaceUri(candidate);
  if (candidate && typeof candidate === "object" && typeof candidate.uri === "string") {
    return decodeWorkspaceUri(candidate.uri);
  }
  return null;
}

async function openCursorDbReadOnly(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let db = await openReadOnlyDb(dbPath);
  if (!db) {
    db = await openImmutableDb(dbPath);
  }
  return db;
}

function readItemTableMap(db, keys) {
  const out = new Map();
  if (!db || !Array.isArray(keys) || keys.length === 0) return out;
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ItemTable'").get();
    if (!hasTable) return out;
    const placeholders = keys.map(() => "?").join(", ");
    const rows = db.prepare(`SELECT key, value FROM ItemTable WHERE key IN (${placeholders})`).all(...keys);
    for (const row of rows) {
      if (!row?.key) continue;
      let val = row.value;
      if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
        val = Buffer.from(val).toString("utf8");
      }
      if (typeof val === "string") {
        try {
          out.set(String(row.key), JSON.parse(val));
        } catch { /* ignore malformed JSON */ }
      }
    }
  } catch {
    // Non-fatal SQLite error
  }
  return out;
}

function readGlobalCursorComposer(globalDb, composerId) {
  if (!globalDb || !composerId) return null;
  try {
    const hasTable = globalDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cursorDiskKV'").get();
    if (!hasTable) return null;
    const row = globalDb.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${composerId}`);
    if (!row?.value) return null;
    const rawStr = (row.value instanceof Uint8Array || Buffer.isBuffer(row.value))
      ? Buffer.from(row.value).toString("utf8")
      : String(row.value);
    const parsed = JSON.parse(rawStr);
    if (!parsed || typeof parsed !== "object") return null;

    // Hydrate split bubble entries when headers-only references exist
    if ((!Array.isArray(parsed.conversation) || parsed.conversation.length === 0)
      && Array.isArray(parsed.fullConversationHeadersOnly)
      && parsed.fullConversationHeadersOnly.length > 0) {
      const hydrated = [];
      const stmt = globalDb.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
      for (const hdr of parsed.fullConversationHeadersOnly.slice(0, 200)) {
        const bid = hdr?.bubbleId ?? hdr?.id;
        if (!bid) continue;
        const bRow = stmt.get(`bubbleId:${composerId}:${bid}`);
        if (!bRow?.value) continue;
        try {
          const bStr = (bRow.value instanceof Uint8Array || Buffer.isBuffer(bRow.value))
            ? Buffer.from(bRow.value).toString("utf8")
            : String(bRow.value);
          const bObj = JSON.parse(bStr);
          if (bObj && typeof bObj === "object") hydrated.push(bObj);
        } catch { /* skip corrupt bubble */ }
      }
      if (hydrated.length > 0) {
        return { ...parsed, conversation: hydrated };
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

function extractTextFromBubble(rawBubble) {
  if (!rawBubble || typeof rawBubble !== "object") return "";
  for (const field of [rawBubble.text, rawBubble.rawText, rawBubble.content, rawBubble.message, rawBubble.initText]) {
    if (typeof field === "string" && field.trim()) return field.trim();
  }
  if (Array.isArray(rawBubble.content)) {
    const parts = [];
    for (const part of rawBubble.content) {
      if (typeof part === "string" && part.trim()) parts.push(part.trim());
      else if (part && typeof part === "object" && typeof part.text === "string" && part.text.trim()) {
        parts.push(part.text.trim());
      }
    }
    if (parts.length > 0) return parts.join("\n").trim();
  }
  return "";
}

function inferCursorRole(rawMsg) {
  if (!rawMsg || typeof rawMsg !== "object") return null;
  if (typeof rawMsg.type === "number") {
    if (rawMsg.type === 1) return "user";
    if (rawMsg.type === 2) return "assistant";
  }
  const r = String(rawMsg.role ?? rawMsg.type ?? rawMsg.sender ?? "").trim().toLowerCase();
  if (r === "user" || r === "human") return "user";
  if (r === "assistant" || r === "ai" || r === "model" || r === "bot") return "assistant";
  if (r === "system" || r === "error") return "system";
  return null;
}

function normalizeCursorMessages(rawMessages, sessionId, { updatedAt = null, droppedFields = new Set() } = {}) {
  const events = [];
  const prRefs = [];
  let firstUserPrompt = null;
  let model = null;
  let redactedTokens = 0;

  for (let i = 0; i < (rawMessages ?? []).length; i += 1) {
    const raw = rawMessages[i];
    if (!raw || typeof raw !== "object") continue;
    const stripped = stripSecretFields(raw);
    for (const f of stripped.droppedFields) droppedFields.add(f);
    redactedTokens += stripped.redactedCount;
    const msg = stripped.value;

    const role = inferCursorRole(msg);
    if (!role) continue;

    if (!model) {
      const m = msg.modelType ?? msg.model ?? msg.modelName ?? msg.modelInfo?.modelName ?? null;
      if (typeof m === "string" && m.trim()) model = m.trim();
    }

    const text = extractTextFromBubble(msg);
    if (!text) continue;

    for (const ref of extractPrRefs(text)) {
      if (!prRefs.includes(ref)) prRefs.push(ref);
    }

    const red = redactCodingText(text);
    redactedTokens += red.redactedCount;
    if (role === "user" && !firstUserPrompt && red.text) firstUserPrompt = red.text;

    const msgId = String(msg.bubbleId ?? msg.id ?? msg.messageId ?? `idx:${i}`);
    const ts = toIsoTime(
      msg.timestamp ?? msg.createdAt ?? msg.created_at ?? msg.time ?? msg.ts,
      updatedAt
    ) ?? new Date().toISOString();

    events.push({
      type: String(msg.role ?? msg.type ?? "").toLowerCase() === "error" ? "error" : "message",
      role,
      text: red.text,
      executedBy: "linked:cursor",
      sourceEventKey: `cursor:${sessionId}:${msgId}`,
      ts
    });
  }

  return { events, prRefs, firstUserPrompt, model, redactedTokens };
}

function buildCursorCandidate({
  sessionId,
  sourcePath,
  hostNodeId,
  title,
  cwd,
  wsHash = null,
  model = null,
  archivedAt = null,
  createdAt,
  updatedAt,
  parsed,
  extraMeta = {}
}) {
  const gitMeta = cwd && fs.existsSync(cwd)
    ? readGitWorkspaceMeta(cwd)
    : { branch: null, repoSlug: null, worktreeRoot: cwd, redactedTokens: 0 };

  const rawTitle = (typeof title === "string" && title.trim())
    ? title.trim()
    : (parsed.firstUserPrompt ? parsed.firstUserPrompt.slice(0, 80) : `Cursor ${sessionId.slice(0, 10)}`);
  const titleRed = redactCodingText(rawTitle);

  const rawProjName = (gitMeta.repoSlug ? path.basename(gitMeta.repoSlug) : null)
    ?? (cwd ? path.basename(cwd) : "General");
  const projRed = redactCodingText(String(rawProjName));

  const redactedTokens = (parsed.redactedTokens ?? 0) + gitMeta.redactedTokens + titleRed.redactedCount + projRed.redactedCount;
  const eventsSnapshot = parsed.events;

  return {
    redactedTokens,
    candidate: {
      sourceKind: "cursor",
      hostNodeId,
      externalId: sessionId,
      sourcePath,
      aliases: [],
      title: titleRed.text,
      firstUserPrompt: parsed.firstUserPrompt,
      project: {
        name: projRed.text,
        repoSlug: gitMeta.repoSlug ?? null,
        rootPath: cwd ?? null
      },
      workspace: {
        externalWorkspaceId: cwd ? `cursor:${cwd}` : (wsHash ? `cursor:ws:${wsHash}` : null),
        cwd: cwd ?? null,
        worktreeRoot: gitMeta.worktreeRoot ?? cwd ?? null,
        kind: "local_checkout",
        branch: gitMeta.branch ?? null,
        baseBranch: null,
        displayName: cwd ? path.basename(cwd) : null
      },
      provider: "cursor",
      model: model ?? parsed.model ?? null,
      status: archivedAt ? "archived" : "idle",
      archivedAt,
      executionState: "history_only",
      historyOnlyReason: archivedAt ? "archived" : "cursor_hosted",
      executionBinding: {
        mode: "history_only",
        runner: "cursor",
        hostNodeId,
        externalRef: sessionId
      },
      prRefs: parsed.prRefs,
      createdAt,
      updatedAt,
      estimatedBytes: Math.max(512, eventsSnapshot.length * 256),
      metadata: {
        source: "cursor",
        cursorHosted: true,
        ...(wsHash ? { cursorWorkspaceHash: wsHash } : {}),
        ...extraMeta
      },
      loadEvents: async () => ({
        events: eventsSnapshot,
        redactedTokens: 0
      })
    }
  };
}

async function scanWorkspaceStorageRoot(appSupportDir, {
  hostNodeId,
  includeArchived,
  sinceMs,
  maxWorkspaces,
  maxSessionsPerWorkspace,
  skippedSecretFiles,
  droppedFields
}) {
  const items = [];
  let redactedTokens = 0;

  const wsStorageDir = path.join(appSupportDir, "User", "workspaceStorage");
  if (!isDirSafe(wsStorageDir)) return { foundDir: false, items, redactedTokens };

  const globalVscdbPath = path.join(appSupportDir, "User", "globalStorage", "state.vscdb");
  const globalDb = await openCursorDbReadOnly(globalVscdbPath);

  try {
    const wsEntries = readDirBounded(wsStorageDir, maxWorkspaces).filter((e) => e.isDirectory() && !e.name.startsWith("."));
    for (const wsEntry of wsEntries) {
      const wsHash = wsEntry.name;
      const wsDir = path.join(wsStorageDir, wsHash);
      recordSecretFilesInDir(wsDir, skippedSecretFiles);

      const cwd = resolveWorkspaceCwd(wsDir);
      const vscdbPath = path.join(wsDir, "state.vscdb");
      if (!fs.existsSync(vscdbPath)) continue;

      let vscdbStat = null;
      try { vscdbStat = fs.statSync(vscdbPath); } catch { vscdbStat = null; }
      const fallbackIso = vscdbStat ? new Date(vscdbStat.mtimeMs).toISOString() : new Date().toISOString();

      const db = await openCursorDbReadOnly(vscdbPath);
      if (!db) continue;

      let workspaceSessionCount = 0;
      try {
        const kv = readItemTableMap(db, [
          "composer.composerData",
          "workbench.panel.aichat.view.aichat.chatdata"
        ]);

        // 1. Composer sessions (`composer.composerData`)
        const composerData = kv.get("composer.composerData");
        const allComposers = Array.isArray(composerData?.allComposers) ? composerData.allComposers : [];
        for (const rawComp of allComposers) {
          if (workspaceSessionCount >= maxSessionsPerWorkspace) break;
          if (!rawComp || typeof rawComp !== "object") continue;

          const stripped = stripSecretFields(rawComp);
          for (const f of stripped.droppedFields) droppedFields.add(f);
          redactedTokens += stripped.redactedCount;
          let comp = stripped.value;

          const composerId = String(comp.composerId ?? comp.id ?? "").trim();
          if (!composerId) continue;

          // Hydrate from globalStorage cursorDiskKV if workspace entry lacks conversation array
          let rawConversation = Array.isArray(comp.conversation) && comp.conversation.length > 0
            ? comp.conversation
            : (Array.isArray(comp.messages) ? comp.messages : []);
          if (rawConversation.length === 0 && globalDb) {
            const hydrated = readGlobalCursorComposer(globalDb, composerId);
            if (hydrated && Array.isArray(hydrated.conversation) && hydrated.conversation.length > 0) {
              rawConversation = hydrated.conversation;
              comp = { ...comp, ...hydrated };
            }
          }
          if (rawConversation.length === 0 && typeof comp.text === "string" && comp.text.trim()) {
            rawConversation = [{ role: "user", text: comp.text.trim(), timestamp: comp.createdAt ?? comp.lastUpdatedAt }];
          }
          if (rawConversation.length === 0) continue;

          const updatedAt = toIsoTime(comp.lastUpdatedAt ?? comp.updatedAt ?? comp.createdAt, fallbackIso);
          const createdAt = toIsoTime(comp.createdAt, updatedAt);
          const archivedAt = (comp.isArchived || comp.archivedAt)
            ? toIsoTime(comp.archivedAt, updatedAt)
            : null;
          const updatedMs = Date.parse(updatedAt) || 0;
          if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;
          if (!includeArchived && archivedAt) continue;

          const parsed = normalizeCursorMessages(rawConversation, `composer:${composerId}`, { updatedAt, droppedFields });
          if (parsed.events.length === 0) continue;

          const built = buildCursorCandidate({
            sessionId: `composer:${composerId}`,
            sourcePath: vscdbPath,
            hostNodeId,
            title: comp.name ?? comp.title ?? null,
            cwd,
            wsHash,
            model: comp.modelConfig?.modelName ?? comp.model ?? null,
            archivedAt,
            createdAt,
            updatedAt,
            parsed,
            extraMeta: { cursorKind: "composer" }
          });
          redactedTokens += built.redactedTokens;
          items.push(built.candidate);
          workspaceSessionCount += 1;
        }

        // 2. Classic AI Chat tabs (`workbench.panel.aichat.view.aichat.chatdata`)
        const chatData = kv.get("workbench.panel.aichat.view.aichat.chatdata");
        const tabs = Array.isArray(chatData?.tabs) ? chatData.tabs : [];
        for (const rawTab of tabs) {
          if (workspaceSessionCount >= maxSessionsPerWorkspace) break;
          if (!rawTab || typeof rawTab !== "object") continue;

          const stripped = stripSecretFields(rawTab);
          for (const f of stripped.droppedFields) droppedFields.add(f);
          redactedTokens += stripped.redactedCount;
          const tab = stripped.value;

          const tabId = String(tab.tabId ?? tab.id ?? "").trim();
          if (!tabId) continue;
          const bubbles = Array.isArray(tab.bubbles) ? tab.bubbles : [];
          if (bubbles.length === 0) continue;

          const updatedAt = toIsoTime(tab.lastSendTime ?? tab.updatedAt ?? tab.createdAt, fallbackIso);
          const createdAt = toIsoTime(tab.createdAt ?? tab.lastSendTime, updatedAt);
          const archivedAt = tab.archivedAt ? toIsoTime(tab.archivedAt, updatedAt) : null;
          const updatedMs = Date.parse(updatedAt) || 0;
          if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;
          if (!includeArchived && archivedAt) continue;

          const parsed = normalizeCursorMessages(bubbles, `aichat:${tabId}`, { updatedAt, droppedFields });
          if (parsed.events.length === 0) continue;

          const built = buildCursorCandidate({
            sessionId: `aichat:${tabId}`,
            sourcePath: vscdbPath,
            hostNodeId,
            title: tab.chatTitle ?? tab.title ?? null,
            cwd,
            wsHash,
            model: tab.model ?? null,
            archivedAt,
            createdAt,
            updatedAt,
            parsed,
            extraMeta: { cursorKind: "aichat" }
          });
          redactedTokens += built.redactedTokens;
          items.push(built.candidate);
          workspaceSessionCount += 1;
        }
      } finally {
        try { db.close(); } catch { /* ignore */ }
      }
    }
  } finally {
    if (globalDb) {
      try { globalDb.close(); } catch { /* ignore */ }
    }
  }

  return { foundDir: true, items, redactedTokens };
}

function collectCursorJsonFiles(dirPath, skippedSecretFiles, maxFiles = DEFAULT_MAX_FILES, maxDepth = 3, depth = 0, acc = []) {
  if (!dirPath || depth > maxDepth || acc.length >= maxFiles) return acc;
  for (const entry of readDirBounded(dirPath, 200)) {
    if (acc.length >= maxFiles) break;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".")) continue;
      collectCursorJsonFiles(full, skippedSecretFiles, maxFiles, maxDepth, depth + 1, acc);
      continue;
    }
    if (!entry.isFile()) continue;
    if (isSecretFile(entry.name)) {
      skippedSecretFiles.add(entry.name);
      continue;
    }
    if (CURSOR_CONFIG_FILES.has(entry.name.toLowerCase())) continue;
    if (entry.name.endsWith(".json") || entry.name.endsWith(".jsonl")) {
      acc.push(full);
    }
  }
  return acc;
}

function parseCursorJsonl(filePath, maxBytes = DEFAULT_MAX_FILE_BYTES) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return [];
    const lines = fs.readFileSync(filePath, "utf8").split("\n");
    const rows = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === "object") rows.push(obj);
      } catch { /* skip malformed line */ }
    }
    return rows;
  } catch {
    return [];
  }
}

function scanCursorDotDir(cursorDir, {
  hostNodeId,
  includeArchived,
  sinceMs,
  skippedSecretFiles,
  droppedFields
}) {
  const items = [];
  let redactedTokens = 0;

  if (!isDirSafe(cursorDir)) return { items, redactedTokens };
  recordSecretFilesInDir(cursorDir, skippedSecretFiles);

  const files = [
    ...collectCursorJsonFiles(path.join(cursorDir, "chats"), skippedSecretFiles, DEFAULT_MAX_FILES, 3),
    ...collectCursorJsonFiles(path.join(cursorDir, "projects"), skippedSecretFiles, DEFAULT_MAX_FILES, 3)
  ].slice(0, DEFAULT_MAX_FILES);

  for (const file of files) {
    let stat = null;
    try { stat = fs.statSync(file); } catch { continue; }
    const fallbackIso = new Date(stat.mtimeMs).toISOString();

    if (file.endsWith(".jsonl")) {
      const rows = parseCursorJsonl(file);
      if (rows.length === 0) continue;
      const sessionId = `cli:${path.basename(file, ".jsonl")}`;
      const cwd = rows.find((r) => typeof r.cwd === "string")?.cwd ?? null;
      const parsed = normalizeCursorMessages(rows, sessionId, { updatedAt: fallbackIso, droppedFields });
      if (parsed.events.length === 0) continue;
      const updatedAt = parsed.events.at(-1)?.ts ?? fallbackIso;
      const createdAt = parsed.events[0]?.ts ?? updatedAt;
      const updatedMs = Date.parse(updatedAt) || 0;
      if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;

      const built = buildCursorCandidate({
        sessionId,
        sourcePath: file,
        hostNodeId,
        title: null,
        cwd,
        archivedAt: null,
        createdAt,
        updatedAt,
        parsed,
        extraMeta: { cursorKind: "cli" }
      });
      redactedTokens += built.redactedTokens;
      items.push(built.candidate);
      continue;
    }

    const raw = readJsonSafe(file);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const stripped = stripSecretFields(raw);
    for (const f of stripped.droppedFields) droppedFields.add(f);
    redactedTokens += stripped.redactedCount;
    const rec = stripped.value;

    const rawMsgs = Array.isArray(rec.messages)
      ? rec.messages
      : (Array.isArray(rec.conversation) ? rec.conversation : (Array.isArray(rec.bubbles) ? rec.bubbles : []));
    if (rawMsgs.length === 0) continue;

    const sessionId = `cli:${String(rec.id ?? rec.sessionId ?? rec.chatId ?? path.basename(file, ".json")).trim()}`;
    const updatedAt = toIsoTime(rec.updatedAt ?? rec.lastUpdatedAt ?? rec.createdAt, fallbackIso);
    const createdAt = toIsoTime(rec.createdAt, updatedAt);
    const archivedAt = rec.archivedAt ? toIsoTime(rec.archivedAt, updatedAt) : null;
    const updatedMs = Date.parse(updatedAt) || 0;
    if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;
    if (!includeArchived && archivedAt) continue;

    const parsed = normalizeCursorMessages(rawMsgs, sessionId, { updatedAt, droppedFields });
    if (parsed.events.length === 0) continue;

    const built = buildCursorCandidate({
      sessionId,
      sourcePath: file,
      hostNodeId,
      title: rec.title ?? rec.name ?? null,
      cwd: rec.cwd ?? rec.workspace ?? null,
      model: rec.model ?? null,
      archivedAt,
      createdAt,
      updatedAt,
      parsed,
      extraMeta: { cursorKind: "cli" }
    });
    redactedTokens += built.redactedTokens;
    items.push(built.candidate);
  }

  return { items, redactedTokens };
}

export async function scanCursorSource({
  cursorDir = undefined,
  cursorAppSupportDir = undefined,
  hostNodeId = "local",
  includeArchived = true,
  includeThinking: _includeThinking = false,
  sinceMs = 0,
  maxWorkspaces = DEFAULT_MAX_WORKSPACES,
  maxSessionsPerWorkspace = DEFAULT_MAX_SESSIONS_PER_WORKSPACE
} = {}) {
  const home = os.homedir();
  const skippedSecretFiles = new Set();
  const droppedFields = new Set();
  let redactedTokens = 0;

  if (cursorDir === null && cursorAppSupportDir === null) {
    return {
      sourceKind: "cursor",
      available: false,
      candidates: [],
      skippedSecretFiles: [],
      droppedFields: [],
      redactedTokens: 0
    };
  }

  const dotRoots = [];
  if (typeof cursorDir === "string" && cursorDir.trim()) {
    dotRoots.push(cursorDir.trim());
  } else if (cursorDir !== null) {
    const envHome = process.env.CURSOR_HOME?.trim();
    if (envHome) dotRoots.push(envHome);
    const defaultDot = path.join(home, ".cursor");
    if (!dotRoots.includes(defaultDot)) dotRoots.push(defaultDot);
  }

  const appSupportRoots = [];
  if (typeof cursorAppSupportDir === "string" && cursorAppSupportDir.trim()) {
    appSupportRoots.push(cursorAppSupportDir.trim());
  } else if (cursorAppSupportDir !== null) {
    const macAppSupport = path.join(home, "Library", "Application Support", "Cursor");
    const linuxConfig = path.join(home, ".config", "Cursor");
    appSupportRoots.push(macAppSupport);
    if (!appSupportRoots.includes(linuxConfig)) appSupportRoots.push(linuxConfig);
  }
  // Also check if cursorDir itself contains `User/workspaceStorage` (convenient in tests/custom roots)
  for (const d of dotRoots) {
    if (isDirSafe(path.join(d, "User", "workspaceStorage")) && !appSupportRoots.includes(d)) {
      appSupportRoots.push(d);
    }
  }

  const existingDotRoots = dotRoots.filter((d) => isDirSafe(d));
  const existingAppRoots = appSupportRoots.filter((d) => isDirSafe(d));

  if (existingDotRoots.length === 0 && existingAppRoots.length === 0) {
    return {
      sourceKind: "cursor",
      available: false,
      candidates: [],
      skippedSecretFiles: [],
      droppedFields: [],
      redactedTokens: 0
    };
  }

  const candidates = [];
  const seenIds = new Set();
  const pushUnique = (cand) => {
    if (!cand?.externalId || seenIds.has(cand.externalId)) return;
    seenIds.add(cand.externalId);
    candidates.push(cand);
  };

  for (const appRoot of existingAppRoots) {
    recordSecretFilesInDir(appRoot, skippedSecretFiles);
    const wsRes = await scanWorkspaceStorageRoot(appRoot, {
      hostNodeId,
      includeArchived,
      sinceMs,
      maxWorkspaces,
      maxSessionsPerWorkspace,
      skippedSecretFiles,
      droppedFields
    });
    redactedTokens += wsRes.redactedTokens;
    for (const item of wsRes.items) pushUnique(item);
  }

  for (const dotRoot of existingDotRoots) {
    const dotRes = scanCursorDotDir(dotRoot, {
      hostNodeId,
      includeArchived,
      sinceMs,
      skippedSecretFiles,
      droppedFields
    });
    redactedTokens += dotRes.redactedTokens;
    for (const item of dotRes.items) pushUnique(item);
  }

  return {
    sourceKind: "cursor",
    available: true,
    candidates,
    skippedSecretFiles: [...skippedSecretFiles].sort(),
    droppedFields: [...droppedFields].sort(),
    redactedTokens
  };
}

export async function importCursorSessions({
  store,
  cursorDir = undefined,
  cursorAppSupportDir = undefined,
  hostNodeId = "local",
  includeArchived = true,
  sinceMs = 0,
  maxWorkspaces = DEFAULT_MAX_WORKSPACES,
  maxSessionsPerWorkspace = DEFAULT_MAX_SESSIONS_PER_WORKSPACE
} = {}) {
  if (!store) throw new Error("importCursorSessions requires a CodingStore.");

  const scanned = await scanCursorSource({
    cursorDir,
    cursorAppSupportDir,
    hostNodeId,
    includeArchived,
    sinceMs,
    maxWorkspaces,
    maxSessionsPerWorkspace
  });

  let newChats = 0;
  let updatedChats = 0;
  let eventsAppended = 0;
  let eventsDeduped = 0;
  let redactedTokens = scanned.redactedTokens ?? 0;
  const chatIds = [];

  for (const c of scanned.candidates) {
    let chatId = store.resolveProvenance("cursor", c.hostNodeId, c.externalId);
    let chat = chatId ? store.getChat(chatId) : null;
    if (!chat) chatId = null;

    if (chatId) {
      chat = store.updateChat(chatId, {
        title: c.title,
        prRefs: c.prRefs ?? [],
        executionState: "history_only",
        historyOnlyReason: c.historyOnlyReason,
        metadata: {
          ...(chat.metadata ?? {}),
          ...(c.metadata ?? {}),
          source: "cursor"
        },
        ...(c.updatedAt && String(c.updatedAt) > String(chat.updatedAt ?? "") ? { updatedAt: c.updatedAt } : {})
      }, { preserveUpdatedAt: true });
      updatedChats += 1;
    } else {
      const project = store.upsertProject({
        repoSlug: c.project?.repoSlug ?? null,
        name: c.project?.name ?? "General",
        rootPath: c.project?.rootPath ?? null,
        hostNodeId: c.hostNodeId
      });
      const workspace = (c.workspace?.cwd || c.workspace?.externalWorkspaceId)
        ? store.upsertWorkspace({
            projectId: project.projectId,
            hostNodeId: c.hostNodeId,
            cwd: c.workspace.cwd ?? null,
            worktreeRoot: c.workspace.worktreeRoot ?? null,
            kind: c.workspace.kind ?? "local_checkout",
            branch: c.workspace.branch ?? null,
            displayName: c.workspace.displayName ?? null,
            externalWorkspaceId: c.workspace.externalWorkspaceId ?? null,
            prRefs: c.prRefs ?? []
          })
        : null;
      chat = store.createChat({
        projectId: project.projectId,
        workspaceId: workspace?.workspaceId ?? null,
        hostNodeId: c.hostNodeId,
        title: c.title,
        executionState: "history_only",
        historyOnlyReason: c.historyOnlyReason,
        executionBinding: c.executionBinding,
        provenance: [
          {
            sourceKind: "cursor",
            hostNodeId: c.hostNodeId,
            externalId: c.externalId,
            sourcePath: c.sourcePath ?? null,
            role: "primary_writer"
          }
        ],
        prRefs: c.prRefs ?? [],
        branch: c.workspace?.branch ?? null,
        provider: "cursor",
        model: c.model,
        status: c.status,
        archivedAt: c.archivedAt,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        metadata: {
          ...(c.metadata ?? {}),
          source: "cursor"
        }
      });
      newChats += 1;
    }

    chatIds.push(chat.chatId);
    const loaded = await c.loadEvents();
    redactedTokens += loaded?.redactedTokens ?? 0;
    for (const ev of loaded?.events ?? []) {
      const res = await store.appendEvent(chat.chatId, ev, { dedupe: true });
      redactedTokens += res?.redactedCount ?? 0;
      if (res?.appended) eventsAppended += 1;
      else if (res?.deduped) eventsDeduped += 1;
    }
  }

  return {
    ok: true,
    source: "cursor",
    available: scanned.available,
    counts: {
      discovered: scanned.candidates.length,
      newChats,
      updatedChats,
      eventsAppended,
      eventsDeduped
    },
    privacy: {
      skippedSecretFiles: scanned.skippedSecretFiles,
      droppedFields: scanned.droppedFields,
      redactedTokens
    },
    chatIds
  };
}
