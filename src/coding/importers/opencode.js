// Clean-room OpenCode importer (strictly read-only).
// Scans OpenCode data directories (~/.local/share/opencode/, ~/.opencode/,
// configurable via opencodeDir) supporting both OpenCode SQLite databases
// (opencode.db / data.db) and JSON storage layouts (storage/session/,
// storage/message/, storage/part/, sessions/).
// STRICT DENYLIST: never opens .env*, *.key, *.pem, auth.json, credentials*,
// or any secret file; strips secret fields and redacts secrets via redact.js.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openReadOnlyDb } from "../../fleet/contracts.js";
import { isSecretFile, redactCodingText, stripSecretFields } from "../redact.js";
import { readGitWorkspaceMeta } from "./conductor.js";

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;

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

function extractPrRefs(text) {
  const refs = [];
  for (const m of String(text ?? "").matchAll(PR_URL_RE)) {
    const ref = `${m[1]}#${m[2]}`;
    if (!refs.includes(ref)) refs.push(ref);
  }
  return refs;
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

function parseOpencodeParts(parts, { includeThinking = false } = {}) {
  const textParts = [];
  const thinkingParts = [];
  const toolCalls = [];
  let redactedTokens = 0;

  for (const rawPart of parts ?? []) {
    if (!rawPart) continue;
    let part = rawPart;
    if (typeof part === "string") {
      try { part = JSON.parse(part); } catch {
        if (part.trim()) textParts.push(part.trim());
        continue;
      }
    }
    if (!part || typeof part !== "object") continue;
    const type = String(part.type ?? "").toLowerCase();
    if (type === "text" || (!type && typeof part.text === "string")) {
      const t = String(part.text ?? part.content ?? "").trim();
      if (t) textParts.push(t);
    } else if ((type === "reasoning" || type === "thinking") && includeThinking) {
      const t = String(part.text ?? part.reasoning ?? part.thinking ?? "").trim();
      if (t) thinkingParts.push(`[thinking] ${t}`);
    } else if (type === "tool" || type === "tool-invocation" || type === "tool_use") {
      const toolName = String(part.tool ?? part.name ?? part.toolName ?? "tool");
      const inputVal = part.state?.input ?? part.input ?? part.args ?? part.arguments ?? {};
      const cleanIn = sanitizeToolValue(inputVal);
      redactedTokens += cleanIn.strippedCount;
      const redIn = redactCodingText(cleanIn.text);
      redactedTokens += redIn.redactedCount;

      const outputVal = part.state?.output ?? part.output ?? part.result ?? null;
      let outputPreview = null;
      if (outputVal != null) {
        const cleanOut = sanitizeToolValue(outputVal);
        redactedTokens += cleanOut.strippedCount;
        const redOut = redactCodingText(cleanOut.text);
        redactedTokens += redOut.redactedCount;
        outputPreview = redOut.text.slice(0, 1000);
      }

      toolCalls.push({
        id: part.callID ?? part.id ?? null,
        name: toolName,
        ...(part.state?.status ? { status: String(part.state.status) } : {}),
        argumentsPreview: redIn.text.slice(0, 1000),
        ...(outputPreview ? { outputPreview } : {})
      });
    }
  }

  return {
    text: textParts.join("\n").trim(),
    thinkingText: thinkingParts.join("\n").trim(),
    toolCalls,
    redactedTokens
  };
}

function normalizeOpencodeMessages(rawMessages, sessionId, { includeThinking = false, updatedAt = null } = {}) {
  const events = [];
  const prRefs = [];
  let firstUserPrompt = null;
  let model = null;
  let redactedTokens = 0;

  for (let i = 0; i < (rawMessages ?? []).length; i += 1) {
    const raw = rawMessages[i];
    if (!raw || typeof raw !== "object") continue;

    let data = raw;
    if (typeof raw.data === "string") {
      try {
        const parsed = JSON.parse(raw.data);
        if (parsed && typeof parsed === "object") {
          data = { ...raw, ...parsed };
        }
      } catch { /* keep raw */ }
    } else if (raw.data && typeof raw.data === "object") {
      data = { ...raw, ...raw.data };
    }

    const roleRaw = String(data.role ?? data.type ?? "").toLowerCase();
    const role = roleRaw === "user" ? "user" : roleRaw === "assistant" ? "assistant" : roleRaw === "error" ? "system" : null;
    if (!role) continue;

    if (!model) {
      const m = data.modelID ?? data.model?.modelID ?? (typeof data.model === "string" ? data.model : null);
      if (typeof m === "string" && m.trim()) model = m.trim();
    }

    const ts = toIsoTime(
      data.time?.created ?? data.time_created ?? data.createdAt ?? data.created_at ?? data.timestamp ?? data.ts,
      updatedAt
    ) ?? new Date().toISOString();
    const msgId = String(data.id ?? data.messageId ?? `idx:${i}`);
    const baseKey = `opencode:${sessionId}:${msgId}`;

    let text = "";
    let thinkingText = "";
    let toolCalls = [];

    if (Array.isArray(data.parts) && data.parts.length > 0) {
      const parsed = parseOpencodeParts(data.parts, { includeThinking });
      text = parsed.text;
      thinkingText = parsed.thinkingText;
      toolCalls = parsed.toolCalls;
      redactedTokens += parsed.redactedTokens;
    } else if (Array.isArray(data.content)) {
      const parsed = parseOpencodeParts(data.content, { includeThinking });
      text = parsed.text;
      thinkingText = parsed.thinkingText;
      toolCalls = parsed.toolCalls;
      redactedTokens += parsed.redactedTokens;
    } else {
      text = String(data.text ?? data.content ?? data.message ?? "").trim();
    }

    if (thinkingText) {
      const thinkRed = redactCodingText(thinkingText);
      redactedTokens += thinkRed.redactedCount;
      events.push({
        type: "thinking",
        role,
        text: thinkRed.text,
        executedBy: "linked:opencode",
        sourceEventKey: `${baseKey}:thinking`,
        ts
      });
    }

    if (!text && toolCalls.length === 0) continue;
    for (const ref of extractPrRefs(text)) {
      if (!prRefs.includes(ref)) prRefs.push(ref);
    }
    const red = redactCodingText(text);
    redactedTokens += red.redactedCount;
    if (role === "user" && !firstUserPrompt && red.text) firstUserPrompt = red.text;

    events.push({
      type: roleRaw === "error" ? "error" : (red.text ? "message" : "tool_call"),
      role,
      text: red.text || `Tool: ${toolCalls.map((t) => t.name).join(", ")}`,
      ...(toolCalls.length ? { toolCalls } : {}),
      executedBy: "linked:opencode",
      sourceEventKey: baseKey,
      ts
    });
  }

  return { events, prRefs, firstUserPrompt, model, redactedTokens };
}

function buildOpencodeAliases(record, hostNodeId) {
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
  if (!record || typeof record !== "object") return aliases;
  if (record.paseoAgentId) {
    const srv = record.paseoServerId ?? hostNodeId;
    const raw = String(record.paseoAgentId).trim();
    push("paseo", raw.includes(".") ? raw : `${srv}.${raw}`);
  }
  if (record.codexSessionId) push("codex", record.codexSessionId);
  if (record.claudeSessionId) push("claude", record.claudeSessionId);
  return aliases;
}

async function scanOpencodeSqlite(dbPath, { hostNodeId, includeArchived, includeThinking, sinceMs, droppedFields }) {
  const items = [];
  let redactedTokens = 0;
  const db = await openReadOnlyDb(dbPath);
  if (!db) return { items, redactedTokens };

  try {
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name))
    );
    const sessionTable = tables.has("session") ? "session" : tables.has("sessions") ? "sessions" : null;
    if (!sessionTable) return { items, redactedTokens };

    const msgTable = tables.has("message") ? "message" : tables.has("messages") ? "messages" : null;
    const partTable = tables.has("part") ? "part" : tables.has("parts") ? "parts" : null;
    const projTable = tables.has("project") ? "project" : tables.has("projects") ? "projects" : null;

    const projectsById = new Map();
    if (projTable) {
      try {
        for (const p of db.prepare(`SELECT * FROM ${projTable}`).all()) {
          const stripped = stripSecretFields(p);
          for (const f of stripped.droppedFields) droppedFields.add(f);
          redactedTokens += stripped.redactedCount;
          if (stripped.value?.id) projectsById.set(String(stripped.value.id), stripped.value);
        }
      } catch { /* ignore */ }
    }

    const sessionRows = db.prepare(`SELECT * FROM ${sessionTable}`).all();
    for (const rawRow of sessionRows) {
      const stripped = stripSecretFields(rawRow);
      for (const f of stripped.droppedFields) droppedFields.add(f);
      redactedTokens += stripped.redactedCount;
      const row = stripped.value;
      const sessionId = String(row?.id ?? row?.session_id ?? "").trim();
      if (!sessionId) continue;

      const updatedAt = toIsoTime(row.time_updated ?? row.updated_at ?? row.updatedAt ?? row.time_created ?? row.created_at, new Date().toISOString());
      const createdAt = toIsoTime(row.time_created ?? row.created_at ?? row.createdAt, updatedAt);
      const archivedAt = row.time_archived || row.archived_at || row.archivedAt
        ? toIsoTime(row.time_archived ?? row.archived_at ?? row.archivedAt, updatedAt)
        : null;

      const updatedMs = Date.parse(updatedAt) || 0;
      if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;
      if (!includeArchived && archivedAt) continue;

      const proj = row.project_id ? projectsById.get(String(row.project_id)) : null;
      const cwd = row.directory ?? row.cwd ?? proj?.worktree ?? proj?.directory ?? null;
      const gitMeta = cwd && fs.existsSync(cwd) ? readGitWorkspaceMeta(cwd) : { branch: null, repoSlug: null, worktreeRoot: cwd, redactedTokens: 0 };
      redactedTokens += gitMeta.redactedTokens;

      let previewFirstPrompt = null;
      let previewPrRefs = [];
      let previewModel = row.model ?? null;
      const loadSqliteMessages = async () => {
        if (!msgTable) return { events: [], prRefs: [], firstUserPrompt: null, model: null, redactedTokens: 0 };
        const roDb = await openReadOnlyDb(dbPath);
        if (!roDb) return { events: [], prRefs: [], firstUserPrompt: null, model: null, redactedTokens: 0 };
        try {
          const msgCols = new Set(roDb.prepare(`PRAGMA table_info(${msgTable})`).all().map((c) => c.name));
          const orderCol = msgCols.has("time_created") ? "time_created" : msgCols.has("created_at") ? "created_at" : "rowid";
          const msgRows = roDb.prepare(`SELECT * FROM ${msgTable} WHERE session_id = ? ORDER BY ${orderCol}, rowid`).all(sessionId);

          const partsByMsg = new Map();
          if (partTable) {
            try {
              const partCols = new Set(roDb.prepare(`PRAGMA table_info(${partTable})`).all().map((c) => c.name));
              if (partCols.has("session_id")) {
                const partOrder = partCols.has("time_created") ? "time_created" : "rowid";
                const partRows = roDb.prepare(`SELECT * FROM ${partTable} WHERE session_id = ? ORDER BY ${partOrder}, rowid`).all(sessionId);
                for (const pr of partRows) {
                  const mid = String(pr.message_id ?? "");
                  if (!mid) continue;
                  let parsedPart = pr;
                  if (typeof pr.data === "string") {
                    try { parsedPart = { ...pr, ...JSON.parse(pr.data) }; } catch { /* ignore */ }
                  }
                  if (!partsByMsg.has(mid)) partsByMsg.set(mid, []);
                  partsByMsg.get(mid).push(parsedPart);
                }
              }
            } catch { /* ignore */ }
          }

          const combined = msgRows.map((m) => {
            const attached = partsByMsg.get(String(m.id ?? ""));
            return attached ? { ...m, parts: attached } : m;
          });
          return normalizeOpencodeMessages(combined, sessionId, { includeThinking, updatedAt });
        } finally {
          try { roDb.close(); } catch { /* ignore */ }
        }
      };

      // Quick preview pass to extract firstUserPrompt, model, prRefs
      const preview = await loadSqliteMessages();
      previewFirstPrompt = preview.firstUserPrompt;
      previewPrRefs = preview.prRefs;
      if (preview.model) previewModel = preview.model;
      redactedTokens += preview.redactedTokens;

      const rawTitle = (typeof row.title === "string" && row.title.trim())
        ? row.title.trim()
        : (previewFirstPrompt ? previewFirstPrompt.slice(0, 80) : `OpenCode ${sessionId.slice(0, 10)}`);
      const titleRed = redactCodingText(rawTitle);
      redactedTokens += titleRed.redactedCount;

      const rawProjName = proj?.name
        ?? (gitMeta.repoSlug ? path.basename(gitMeta.repoSlug) : null)
        ?? (cwd ? path.basename(cwd) : "General");
      const projRed = redactCodingText(String(rawProjName));
      redactedTokens += projRed.redactedCount;

      items.push({
        sourceKind: "opencode",
        hostNodeId,
        externalId: sessionId,
        sourcePath: dbPath,
        aliases: buildOpencodeAliases(row, hostNodeId),
        title: titleRed.text,
        firstUserPrompt: previewFirstPrompt,
        project: {
          name: projRed.text,
          repoSlug: gitMeta.repoSlug ?? null,
          rootPath: cwd ?? null
        },
        workspace: {
          externalWorkspaceId: cwd ? `opencode:${cwd}` : null,
          cwd: cwd ?? null,
          worktreeRoot: gitMeta.worktreeRoot ?? cwd ?? null,
          kind: "local_checkout",
          branch: gitMeta.branch ?? null,
          baseBranch: null,
          displayName: cwd ? path.basename(cwd) : null
        },
        provider: "opencode",
        model: previewModel,
        status: archivedAt ? "archived" : "idle",
        archivedAt,
        executionState: "history_only",
        historyOnlyReason: archivedAt ? "archived" : "opencode_hosted",
        executionBinding: {
          mode: "history_only",
          runner: "opencode",
          hostNodeId,
          externalRef: sessionId
        },
        prRefs: previewPrRefs,
        createdAt,
        updatedAt,
        estimatedBytes: Math.max(512, preview.events.length * 256),
        metadata: {
          opencodeHosted: true,
          ...(row.parent_id ? { parentSessionId: row.parent_id } : {})
        },
        loadEvents: async () => {
          const parsed = await loadSqliteMessages();
          return { events: parsed.events, redactedTokens: parsed.redactedTokens };
        }
      });
    }
  } catch {
    // Non-fatal SQLite read error
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }

  return { items, redactedTokens };
}

function collectJsonFiles(dirPath, skippedSecretFiles, maxDepth = 3, depth = 0) {
  const out = [];
  if (!dirPath || depth > maxDepth) return out;
  let entries = [];
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".")) continue;
      out.push(...collectJsonFiles(full, skippedSecretFiles, maxDepth, depth + 1));
      continue;
    }
    if (!entry.isFile()) continue;
    if (isSecretFile(entry.name)) {
      skippedSecretFiles.add(entry.name);
      continue;
    }
    if (entry.name.endsWith(".json")) out.push(full);
  }
  return out;
}

function scanOpencodeJsonStorage(rootDir, { hostNodeId, includeArchived, includeThinking, sinceMs, skippedSecretFiles, droppedFields }) {
  const items = [];
  let redactedTokens = 0;

  const storageDir = path.join(rootDir, "storage");
  const projectsById = new Map();
  const projectDir = path.join(storageDir, "project");
  if (fs.existsSync(projectDir)) {
    for (const file of collectJsonFiles(projectDir, skippedSecretFiles, 2)) {
      const raw = readJsonSafe(file);
      if (!raw || typeof raw !== "object") continue;
      const stripped = stripSecretFields(raw);
      for (const f of stripped.droppedFields) droppedFields.add(f);
      redactedTokens += stripped.redactedCount;
      if (stripped.value?.id) projectsById.set(String(stripped.value.id), stripped.value);
    }
  }

  const sessionFiles = [
    ...collectJsonFiles(path.join(storageDir, "session"), skippedSecretFiles, 3),
    ...collectJsonFiles(path.join(rootDir, "sessions"), skippedSecretFiles, 3)
  ];

  const loadPartsForMessage = (msgId) => {
    const partDir = path.join(storageDir, "part", msgId);
    if (!fs.existsSync(partDir)) return [];
    const files = collectJsonFiles(partDir, skippedSecretFiles, 1).sort();
    const parts = [];
    for (const f of files) {
      const raw = readJsonSafe(f);
      if (!raw || typeof raw !== "object") continue;
      const stripped = stripSecretFields(raw);
      for (const field of stripped.droppedFields) droppedFields.add(field);
      redactedTokens += stripped.redactedCount;
      parts.push(stripped.value);
    }
    return parts;
  };

  const loadJsonMessages = (sessionId, sessionFile, inlineMessages) => {
    if (Array.isArray(inlineMessages) && inlineMessages.length > 0) {
      return inlineMessages;
    }
    const msgDir = path.join(storageDir, "message", sessionId);
    if (fs.existsSync(msgDir)) {
      const files = collectJsonFiles(msgDir, skippedSecretFiles, 1).sort();
      const loaded = [];
      for (const f of files) {
        const raw = readJsonSafe(f);
        if (!raw || typeof raw !== "object") continue;
        const stripped = stripSecretFields(raw);
        for (const field of stripped.droppedFields) droppedFields.add(field);
        redactedTokens += stripped.redactedCount;
        const val = stripped.value;
        const mid = String(val.id ?? path.basename(f, ".json"));
        const parts = Array.isArray(val.parts) && val.parts.length ? val.parts : loadPartsForMessage(mid);
        loaded.push(parts.length ? { ...val, parts } : val);
      }
      loaded.sort((a, b) => {
        const ta = Number(a.time?.created ?? a.createdAt ?? 0) || 0;
        const tb = Number(b.time?.created ?? b.createdAt ?? 0) || 0;
        return ta - tb;
      });
      return loaded;
    }
    const siblingMessages = path.join(path.dirname(sessionFile), "messages.json");
    if (fs.existsSync(siblingMessages) && !isSecretFile(path.basename(siblingMessages))) {
      const raw = readJsonSafe(siblingMessages);
      if (Array.isArray(raw)) {
        const stripped = stripSecretFields(raw);
        for (const field of stripped.droppedFields) droppedFields.add(field);
        redactedTokens += stripped.redactedCount;
        return stripped.value;
      }
    }
    return [];
  };

  for (const file of sessionFiles) {
    if (path.basename(file) === "messages.json") continue;
    const raw = readJsonSafe(file);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const stripped = stripSecretFields(raw);
    for (const f of stripped.droppedFields) droppedFields.add(f);
    redactedTokens += stripped.redactedCount;
    const rec = stripped.value;

    const sessionId = String(rec.id ?? rec.sessionId ?? path.basename(file, ".json")).trim();
    if (!sessionId) continue;

    let stat = null;
    try { stat = fs.statSync(file); } catch { stat = null; }
    const fallbackIso = stat ? new Date(stat.mtimeMs).toISOString() : new Date().toISOString();
    const updatedAt = toIsoTime(rec.time?.updated ?? rec.updatedAt ?? rec.updated_at ?? rec.time?.created ?? rec.createdAt, fallbackIso);
    const createdAt = toIsoTime(rec.time?.created ?? rec.createdAt ?? rec.created_at, updatedAt);
    const archivedAt = rec.time?.archived ?? rec.archivedAt ?? rec.archived_at
      ? toIsoTime(rec.time?.archived ?? rec.archivedAt ?? rec.archived_at, updatedAt)
      : null;

    const updatedMs = Date.parse(updatedAt) || 0;
    if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;
    if (!includeArchived && archivedAt) continue;

    const proj = rec.projectID ?? rec.projectId ?? rec.project_id
      ? projectsById.get(String(rec.projectID ?? rec.projectId ?? rec.project_id))
      : null;
    const cwd = rec.directory ?? rec.cwd ?? proj?.worktree ?? proj?.directory ?? null;
    const gitMeta = cwd && fs.existsSync(cwd) ? readGitWorkspaceMeta(cwd) : { branch: null, repoSlug: null, worktreeRoot: cwd, redactedTokens: 0 };
    redactedTokens += gitMeta.redactedTokens;

    const rawMsgs = loadJsonMessages(sessionId, file, rec.messages);
    const parsedPreview = normalizeOpencodeMessages(rawMsgs, sessionId, { includeThinking, updatedAt });
    redactedTokens += parsedPreview.redactedTokens;

    const rawTitle = (typeof rec.title === "string" && rec.title.trim())
      ? rec.title.trim()
      : (parsedPreview.firstUserPrompt ? parsedPreview.firstUserPrompt.slice(0, 80) : `OpenCode ${sessionId.slice(0, 10)}`);
    const titleRed = redactCodingText(rawTitle);
    redactedTokens += titleRed.redactedCount;

    const rawProjName = rec.project ?? proj?.name
      ?? (gitMeta.repoSlug ? path.basename(gitMeta.repoSlug) : null)
      ?? (cwd ? path.basename(cwd) : "General");
    const projRed = redactCodingText(String(rawProjName));
    redactedTokens += projRed.redactedCount;

    items.push({
      sourceKind: "opencode",
      hostNodeId,
      externalId: sessionId,
      sourcePath: file,
      aliases: buildOpencodeAliases(rec, hostNodeId),
      title: titleRed.text,
      firstUserPrompt: parsedPreview.firstUserPrompt,
      project: {
        name: projRed.text,
        repoSlug: gitMeta.repoSlug ?? rec.repoSlug ?? null,
        rootPath: cwd ?? null
      },
      workspace: {
        externalWorkspaceId: cwd ? `opencode:${cwd}` : null,
        cwd: cwd ?? null,
        worktreeRoot: gitMeta.worktreeRoot ?? cwd ?? null,
        kind: "local_checkout",
        branch: rec.branch ? redactCodingText(String(rec.branch)).text : (gitMeta.branch ?? null),
        baseBranch: null,
        displayName: cwd ? path.basename(cwd) : null
      },
      provider: "opencode",
      model: rec.model ?? parsedPreview.model ?? null,
      status: archivedAt ? "archived" : "idle",
      archivedAt,
      executionState: "history_only",
      historyOnlyReason: archivedAt ? "archived" : "opencode_hosted",
      executionBinding: {
        mode: "history_only",
        runner: "opencode",
        hostNodeId,
        externalRef: sessionId
      },
      prRefs: parsedPreview.prRefs,
      createdAt,
      updatedAt,
      estimatedBytes: Math.max(Number(stat?.size ?? 0) || 512, parsedPreview.events.length * 256),
      metadata: {
        opencodeHosted: true,
        ...(rec.parentID ?? rec.parentId ? { parentSessionId: rec.parentID ?? rec.parentId } : {})
      },
      loadEvents: async () => {
        const msgs = loadJsonMessages(sessionId, file, rec.messages);
        const parsed = normalizeOpencodeMessages(msgs, sessionId, { includeThinking, updatedAt });
        return { events: parsed.events, redactedTokens: parsed.redactedTokens };
      }
    });
  }

  return { items, redactedTokens };
}

export async function scanOpencodeSource({
  opencodeDir = undefined,
  hostNodeId = "local",
  includeArchived = true,
  includeThinking = false,
  sinceMs = 0
} = {}) {
  const home = os.homedir();
  const skippedSecretFiles = new Set();
  const droppedFields = new Set();
  let redactedTokens = 0;

  if (opencodeDir === null) {
    return {
      sourceKind: "opencode",
      available: false,
      candidates: [],
      skippedSecretFiles: [],
      droppedFields: [],
      redactedTokens: 0
    };
  }

  const candidateRoots = [];
  if (typeof opencodeDir === "string" && opencodeDir.trim()) {
    candidateRoots.push(opencodeDir.trim());
  } else {
    const envHome = process.env.OPENCODE_HOME?.trim();
    if (envHome) candidateRoots.push(envHome);
    const xdgRoot = path.join(home, ".local", "share", "opencode");
    const dotRoot = path.join(home, ".opencode");
    if (!candidateRoots.includes(xdgRoot)) candidateRoots.push(xdgRoot);
    if (!candidateRoots.includes(dotRoot)) candidateRoots.push(dotRoot);
  }

  const existingRoots = candidateRoots.filter((dir) => {
    try { return Boolean(dir && fs.statSync(dir).isDirectory()); } catch { return false; }
  });

  if (existingRoots.length === 0) {
    return {
      sourceKind: "opencode",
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

  for (const rootDir of existingRoots) {
    recordSecretFilesInDir(rootDir, skippedSecretFiles);
    recordSecretFilesInDir(path.join(rootDir, "storage"), skippedSecretFiles);

    // 1. Read-only SQLite databases if present.
    const dbCandidates = [
      path.join(rootDir, "opencode.db"),
      path.join(rootDir, "storage", "opencode.db"),
      path.join(rootDir, "data.db")
    ];
    for (const dbPath of dbCandidates) {
      if (!fs.existsSync(dbPath)) continue;
      const res = await scanOpencodeSqlite(dbPath, {
        hostNodeId,
        includeArchived,
        includeThinking,
        sinceMs,
        droppedFields
      });
      redactedTokens += res.redactedTokens;
      for (const item of res.items) pushUnique(item);
    }

    // 2. JSON storage directory trees.
    const jsonRes = scanOpencodeJsonStorage(rootDir, {
      hostNodeId,
      includeArchived,
      includeThinking,
      sinceMs,
      skippedSecretFiles,
      droppedFields
    });
    redactedTokens += jsonRes.redactedTokens;
    for (const item of jsonRes.items) pushUnique(item);
  }

  return {
    sourceKind: "opencode",
    available: true,
    candidates,
    skippedSecretFiles: [...skippedSecretFiles].sort(),
    droppedFields: [...droppedFields].sort(),
    redactedTokens
  };
}
