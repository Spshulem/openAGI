// Canonical OpenAGI coding workspace store.
// Owns stable projectId / workspaceId / chatId (UUIDv7) identities, append-only
// canonical events.jsonl transcripts, provenance mappings, import watermarks,
// and a rebuildable SQLite FTS5 search index (with JSONL fallback).
// All state defaults through resolveDataDir() with owner-only permissions.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDataDir } from "../data-dir.js";
import { appendJsonLine, chmodOwnerOnly, ensureDir, readJsonFile, safeFilename, writeJsonAtomic } from "../file-utils.js";
import { nowIso } from "../utils.js";
import { redactCodingEvent, redactCodingText, stripSecretFields } from "./redact.js";

export const EXECUTION_STATES = Object.freeze(["history_only", "linked_live", "verified_resumable", "direct_owned"]);
export const SOURCE_KINDS = Object.freeze(["paseo", "codex", "claude", "antigravity", "conductor", "opencode", "direct"]);

const SNIPPET_CAP = 200;
const CHAT_ID_RE = /^chat_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let lastV7Ms = 0;
let lastV7Seq = 0;

export function generateUuidV7(nowMs = Date.now()) {
  let ts = Math.max(0, Math.floor(nowMs));
  if (ts <= lastV7Ms) {
    lastV7Seq += 1;
    if (lastV7Seq > 0x0fff) {
      ts = lastV7Ms + 1;
      lastV7Seq = 0;
    } else {
      ts = lastV7Ms;
    }
  } else {
    lastV7Ms = ts;
    lastV7Seq = 0;
  }

  const bytes = crypto.randomBytes(16);
  // 48-bit big-endian unix epoch ms
  bytes[0] = (ts / 0x10000000000) & 0xff;
  bytes[1] = (ts / 0x100000000) & 0xff;
  bytes[2] = (ts >>> 24) & 0xff;
  bytes[3] = (ts >>> 16) & 0xff;
  bytes[4] = (ts >>> 8) & 0xff;
  bytes[5] = ts & 0xff;
  // version 7 + 12-bit monotonic seq
  bytes[6] = 0x70 | ((lastV7Seq >>> 8) & 0x0f);
  bytes[7] = lastV7Seq & 0xff;
  // RFC 9562 variant 10xx
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createCanonicalId(prefix, nowMs = Date.now()) {
  return `${prefix}_${generateUuidV7(nowMs)}`;
}

export function isValidChatId(value) {
  return typeof value === "string" && CHAT_ID_RE.test(value);
}

export function provenanceKey(sourceKind, hostNodeId, externalId) {
  return `${String(sourceKind ?? "").trim().toLowerCase()}|${String(hostNodeId ?? "local").trim()}|${String(externalId ?? "").trim()}`;
}

export function normalizeProjectSlug(raw) {
  const clean = String(raw ?? "").trim().replace(/^#/, "");
  if (!clean) return "general";
  return clean.toLowerCase().replace(/[^a-z0-9/_-]+/g, "-").replace(/^-+|-+$/g, "") || "general";
}

function capSnippet(text) {
  const s = String(text ?? "");
  return s.length > SNIPPET_CAP ? `${s.slice(0, SNIPPET_CAP - 1)}…` : s;
}

function chmodDirOwnerOnly(dirPath) {
  ensureDir(dirPath);
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch { /* ignore on non-POSIX */ }
}

let sqlite3Module = null;
async function loadSqlite() {
  if (sqlite3Module !== null) return sqlite3Module;
  try {
    sqlite3Module = await import("node:sqlite");
    return sqlite3Module;
  } catch {
    sqlite3Module = false;
    return false;
  }
}

// Older runners sometimes persisted a worker's completion as the resume
// handle. Only restore a directly owned coordinator when both local rollout
// headers and both existing mappings agree. Never infer ownership by title.
function coordinatorHandle(chat, sessions, provenance) {
  const binding = chat.executionBinding;
  if (chat.executionState !== "direct_owned" || binding?.runner !== "direct"
    || binding.provider !== "codex" || !binding.nativeSessionId
    || chat.metadata?.nativeSessionId !== binding.nativeSessionId
    || chat.metadata?.failoverSuccessorRef || chat.metadata?.failoverRetiredRefs?.length
    || !Array.isArray(chat.provenance)) return null;
  const links = chat.provenance.filter(p => p.sourceKind === "codex"
    && p.hostNodeId === binding.hostNodeId && p.sourcePath
    && provenance.get(provenanceKey("codex", p.hostNodeId, p.externalId)) === chat.chatId);
  if (links.length < 2) return null;
  function header(id) {
    const file = links.find(p => p.externalId === id)?.sourcePath;
    if (!file || !/^[0-9a-f-]{36}$/i.test(id) || !path.basename(file).endsWith("-" + id + ".jsonl")) return null;
    const real = fs.realpathSync(file);
    if (!real.startsWith(fs.realpathSync(sessions) + path.sep) || !fs.statSync(real).isFile()) return null;
    const fd = fs.openSync(real, "r");
    try {
      const buf = Buffer.alloc(65536);
      const len = fs.readSync(fd, buf, 0, buf.length, 0);
      const row = JSON.parse(buf.toString("utf8", 0, len).split("\n", 1)[0]);
      return row.type === "session_meta" && row.payload?.id === id ? row.payload : null;
    } finally { fs.closeSync(fd); }
  }
  const child = header(binding.nativeSessionId);
  const spawn = child?.source?.subagent?.thread_spawn;
  if (spawn?.depth !== 1 || !spawn.parent_thread_id) return null;
  const parent = header(spawn.parent_thread_id);
  if (!parent?.cwd || parent.cwd !== child.cwd || parent.source?.subagent) return null;
  return { nativeSessionId: parent.id, resumeCommand: "codex resume " + parent.id };
}

export class CodingStore {
  constructor(options = {}) {
    this.dir = options.dir ?? path.join(options.dataDir ?? resolveDataDir(), "coding");
    this.chatsDir = path.join(this.dir, "chats");
    this.indexesDir = path.join(this.dir, "indexes");
    this.importsDir = path.join(this.dir, "imports");
    this.leasesDir = path.join(this.dir, "leases");

    chmodDirOwnerOnly(this.dir);
    chmodDirOwnerOnly(this.chatsDir);
    chmodDirOwnerOnly(this.indexesDir);
    chmodDirOwnerOnly(this.importsDir);
    chmodDirOwnerOnly(this.leasesDir);

    this.projectsPath = path.join(this.dir, "projects.json");
    this.workspacesPath = path.join(this.dir, "workspaces.json");
    this.provenancePath = path.join(this.indexesDir, "provenance-map.json");
    this.jobsPath = path.join(this.importsDir, "jobs.json");
    this.watermarksPath = path.join(this.importsDir, "watermarks.json");
    this.dbPath = path.join(this.indexesDir, "coding-fts.db");
    this.fallbackIndexPath = path.join(this.indexesDir, "coding-fts.jsonl");

    this.projects = new Map();
    this.workspaces = new Map();
    this.provenanceMap = new Map();
    this.jobs = new Map();
    this.watermarks = new Map();
    this.chatsCache = new Map();
    this.eventDedupCache = new Map();
    this.chatsNeedingMetaReconcile = new Set();
    this.chatsNeedingIndexReconcile = new Set();
    this._batchDepth = 0;
    this._batchDirtyChats = new Set();
    this._batchEventBuffers = new Map();
    this._batchInSqliteTx = false;
    this._insertEventStmt = null;
    this._deferProvenanceSave = false;
    this._provenanceDirty = false;

    this._loadRegistries(options.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"));

    this.db = null;
    this.fallback = false;
    this.closed = false;
    this.ready = this._initIndex();
  }

  _loadRegistries(codexHome) {
    const proj = readJsonFile(this.projectsPath, { version: 1, projects: [] });
    for (const p of proj?.projects ?? []) {
      if (p?.projectId) this.projects.set(p.projectId, p);
    }
    const wks = readJsonFile(this.workspacesPath, { version: 1, workspaces: [] });
    for (const w of wks?.workspaces ?? []) {
      if (w?.workspaceId) this.workspaces.set(w.workspaceId, w);
    }
    const prov = readJsonFile(this.provenancePath, { version: 1, entries: {} });
    for (const [k, chatId] of Object.entries(prov?.entries ?? {})) {
      if (k && typeof chatId === "string") this.provenanceMap.set(k, chatId);
    }
    const jobs = readJsonFile(this.jobsPath, { version: 1, jobs: [] });
    for (const j of jobs?.jobs ?? []) {
      if (j?.jobId) this.jobs.set(j.jobId, j);
    }
    const wms = readJsonFile(this.watermarksPath, { version: 1, entries: {} });
    for (const [k, wm] of Object.entries(wms?.entries ?? {})) {
      if (k && wm) this.watermarks.set(k, wm);
    }
    // Load chat metadata index into memory for fast listing & lookups.
    let entries = [];
    try { entries = fs.readdirSync(this.chatsDir, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const meta = readJsonFile(path.join(this.chatsDir, entry.name, "meta.json"), null);
      if (meta?.chatId) {
        this.chatsCache.set(meta.chatId, meta);
        this._reconcileChatMetaFromLog(meta);
      }
    }
    // Reconcile any missing provenance mappings from persisted chat metadata
    // (for example, if a crash happened between writing meta.json and saving
    // provenance-map.json) while preserving all authoritative mappings already present.
    let provenanceRecovered = false;
    const loadedChats = [...this.chatsCache.values()].sort((a, b) =>
      String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? ""))
      || String(a.chatId).localeCompare(String(b.chatId))
    );
    for (const meta of loadedChats) {
      for (const p of Array.isArray(meta.provenance) ? meta.provenance : []) {
        if (!p?.sourceKind || !p?.externalId) continue;
        const key = provenanceKey(p.sourceKind, p.hostNodeId ?? meta.hostNodeId ?? "local", p.externalId);
        if (!this.provenanceMap.has(key)) {
          this.provenanceMap.set(key, meta.chatId);
          provenanceRecovered = true;
        }
      }
    }
    if (provenanceRecovered) {
      try { this._saveProvenanceMap(); } catch { /* best-effort startup repair */ }
    }
    for (const chat of loadedChats) {
      try {
        const parent = coordinatorHandle(chat, path.join(codexHome, "sessions"), this.provenanceMap);
        if (!parent) continue;
        this.updateChat(chat.chatId, {
          executionBinding: { ...chat.executionBinding, ...parent },
          metadata: { ...chat.metadata, ...parent }
        }, { preserveUpdatedAt: true });
      } catch { /* Missing or incomplete local rollouts leave the original binding intact. */ }
    }
  }

  _repairEventsLogTail(eventsPath) {
    if (!fs.existsSync(eventsPath)) return false;
    let buf;
    try { buf = fs.readFileSync(eventsPath); } catch { return false; }
    if (buf.length === 0) return false;

    let tailNeedsRepair = buf[buf.length - 1] !== 0x0a;
    if (!tailNeedsRepair) {
      let end = buf.length - 1;
      while (end > 0 && (buf[end - 1] === 0x0a || buf[end - 1] === 0x0d)) end -= 1;
      const prevNl = end > 0 ? buf.lastIndexOf(0x0a, end - 1) : -1;
      const lastLine = buf.subarray(prevNl + 1, end).toString("utf8").trim();
      if (lastLine) {
        try { JSON.parse(lastLine); } catch { tailNeedsRepair = true; }
      }
    }
    if (!tailNeedsRepair) return false;

    let pos = 0;
    let lastValidEnd = 0;
    let lastValidHasNewline = false;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      const lineEnd = nl === -1 ? buf.length : nl;
      const nextPos = nl === -1 ? buf.length : nl + 1;
      const lineStr = buf.subarray(pos, lineEnd).toString("utf8").trim();
      if (lineStr) {
        try {
          JSON.parse(lineStr);
          lastValidEnd = lineEnd;
          lastValidHasNewline = nl !== -1;
        } catch {
          // Malformed or truncated line; do not advance lastValidEnd.
        }
      }
      pos = nextPos;
    }

    if (lastValidEnd === 0) {
      fs.truncateSync(eventsPath, 0);
    } else if (lastValidHasNewline) {
      fs.truncateSync(eventsPath, lastValidEnd + 1);
    } else {
      fs.truncateSync(eventsPath, lastValidEnd);
      fs.appendFileSync(eventsPath, "\n", { mode: 0o600 });
    }
    return true;
  }

  _ensureCleanEventsTail(eventsPath) {
    let fd = null;
    try {
      const stat = fs.statSync(eventsPath);
      if (stat.size === 0) return;
      fd = fs.openSync(eventsPath, "r");
      const lastByte = Buffer.allocUnsafe(1);
      fs.readSync(fd, lastByte, 0, 1, stat.size - 1);
      fs.closeSync(fd);
      fd = null;
      if (lastByte[0] !== 0x0a) {
        this._repairEventsLogTail(eventsPath);
      }
    } catch {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  _reconcileChatMetaFromLog(chat) {
    if (!chat?.chatId) return chat;
    const eventsPath = this._chatEventsPath(chat.chatId);
    if (!fs.existsSync(eventsPath)) return chat;
    this._repairEventsLogTail(eventsPath);
    let raw = "";
    try { raw = fs.readFileSync(eventsPath, "utf8"); } catch { return chat; }
    let maxSeq = 0;
    let count = 0;
    let latestPreview = null;
    let latestTs = null;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        count += 1;
        const seq = Number(ev.seq);
        if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
        if (ev.text && (ev.role === "user" || ev.role === "assistant")) {
          latestPreview = capSnippet(ev.text);
        }
        if (ev.ts && (!latestTs || String(ev.ts) > String(latestTs))) {
          latestTs = ev.ts;
        }
      } catch { /* ignore truncated line */ }
    }
    const targetSeq = Math.max(maxSeq, count);
    let dirty = false;
    if (targetSeq > (chat.lastSeq ?? 0)) {
      chat.lastSeq = targetSeq;
      dirty = true;
    }
    if (count > (chat.eventCount ?? 0)) {
      chat.eventCount = count;
      dirty = true;
    }
    if (latestPreview && !chat.lastMessagePreview) {
      chat.lastMessagePreview = latestPreview;
      dirty = true;
    }
    if (latestTs && String(latestTs) > String(chat.updatedAt ?? "")) {
      chat.updatedAt = latestTs;
      dirty = true;
    }
    if (dirty) {
      this._writeChatMeta(chat);
    }
    return chat;
  }

  _hasCanonicalEvents() {
    for (const chat of this.chatsCache.values()) {
      if ((chat.eventCount ?? 0) > 0 || fs.existsSync(this._chatEventsPath(chat.chatId))) {
        return true;
      }
    }
    return false;
  }

  _backfillSqliteIndexSync() {
    if (!this.db || this.fallback) return 0;
    this.db.exec("DELETE FROM coding_events;");
    this.db.exec("BEGIN;");
    try {
      const stmt = this.db.prepare(`
        INSERT INTO coding_events (event_id, chat_id, project_id, host_node_id, source_kind, archived, ts, role, text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      let count = 0;
      for (const chat of this.chatsCache.values()) {
        const archivedVal = chat.archivedAt ? "1" : "0";
        const events = this.readAllEvents(chat.chatId);
        for (const ev of events) {
          const indexedText = this._searchableEventText(ev);
          if (!indexedText) continue;
          stmt.run(
            ev.eventId,
            chat.chatId,
            chat.projectId ?? "",
            chat.hostNodeId ?? "local",
            this._eventSourceKind(chat, ev),
            archivedVal,
            ev.ts ?? nowIso(),
            ev.role ?? "user",
            indexedText
          );
          count += 1;
        }
      }
      this.db.exec("COMMIT;");
      return count;
    } catch (err) {
      try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  }

  _backfillFallbackIndexSync() {
    fs.rmSync(this.fallbackIndexPath, { force: true });
    let count = 0;
    for (const chat of this.chatsCache.values()) {
      const archivedVal = chat.archivedAt ? "1" : "0";
      const events = this.readAllEvents(chat.chatId);
      for (const ev of events) {
        const indexedText = this._searchableEventText(ev);
        if (!indexedText) continue;
        appendJsonLine(this.fallbackIndexPath, {
          eventId: ev.eventId,
          chatId: chat.chatId,
          projectId: chat.projectId ?? "",
          hostNodeId: chat.hostNodeId ?? "local",
          sourceKind: this._eventSourceKind(chat, ev),
          archived: archivedVal,
          ts: ev.ts ?? nowIso(),
          role: ev.role ?? "user",
          text: indexedText
        }, 0o600);
        count += 1;
      }
    }
    return count;
  }

  _reconcileMissingSqliteIndexRowsSync(onlyChatId = null) {
    if (!this.db || this.fallback) return 0;
    const indexedIds = new Set(
      (onlyChatId
        ? this.db.prepare("SELECT event_id FROM coding_events WHERE chat_id = ?").all(onlyChatId)
        : this.db.prepare("SELECT event_id FROM coding_events").all()
      ).map((r) => r.event_id)
    );
    const chats = onlyChatId
      ? (this.chatsCache.has(onlyChatId) ? [this.chatsCache.get(onlyChatId)] : [])
      : [...this.chatsCache.values()];
    const toInsert = [];
    for (const chat of chats) {
      const archivedVal = chat.archivedAt ? "1" : "0";
      for (const ev of this.readAllEvents(chat.chatId)) {
        const indexedText = this._searchableEventText(ev);
        if (!ev?.eventId || !indexedText) continue;
        if (indexedIds.has(ev.eventId)) continue;
        toInsert.push({ chat, archivedVal, ev, indexedText });
        indexedIds.add(ev.eventId);
      }
    }
    if (toInsert.length === 0) return 0;
    this.db.exec("BEGIN;");
    try {
      const stmt = this.db.prepare(`
        INSERT INTO coding_events (event_id, chat_id, project_id, host_node_id, source_kind, archived, ts, role, text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const { chat, archivedVal, ev, indexedText } of toInsert) {
        stmt.run(
          ev.eventId,
          chat.chatId,
          chat.projectId ?? "",
          chat.hostNodeId ?? "local",
          this._eventSourceKind(chat, ev),
          archivedVal,
          ev.ts ?? nowIso(),
          ev.role ?? "user",
          indexedText
        );
      }
      this.db.exec("COMMIT;");
      return toInsert.length;
    } catch (err) {
      try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  }

  _reconcileMissingFallbackIndexRowsSync(onlyChatId = null) {
    const indexedIds = new Set();
    if (fs.existsSync(this.fallbackIndexPath)) {
      const validLines = [];
      let hadMalformed = false;
      try {
        const raw = fs.readFileSync(this.fallbackIndexPath, "utf8");
        for (const line of raw.split("\n")) {
          if (!line.trim()) continue;
          try {
            const row = JSON.parse(line);
            if (row && typeof row === "object" && row.eventId) {
              indexedIds.add(row.eventId);
              validLines.push(line);
            } else {
              hadMalformed = true;
            }
          } catch {
            hadMalformed = true;
          }
        }
        if (hadMalformed || (raw.length > 0 && !raw.endsWith("\n"))) {
          const repaired = validLines.length > 0 ? `${validLines.join("\n")}\n` : "";
          fs.writeFileSync(this.fallbackIndexPath, repaired, { mode: 0o600 });
        }
      } catch { /* ignore */ }
    }
    const chats = onlyChatId
      ? (this.chatsCache.has(onlyChatId) ? [this.chatsCache.get(onlyChatId)] : [])
      : [...this.chatsCache.values()];
    let count = 0;
    for (const chat of chats) {
      const archivedVal = chat.archivedAt ? "1" : "0";
      for (const ev of this.readAllEvents(chat.chatId)) {
        const indexedText = this._searchableEventText(ev);
        if (!ev?.eventId || !indexedText) continue;
        if (indexedIds.has(ev.eventId)) continue;
        appendJsonLine(this.fallbackIndexPath, {
          eventId: ev.eventId,
          chatId: chat.chatId,
          projectId: chat.projectId ?? "",
          hostNodeId: chat.hostNodeId ?? "local",
          sourceKind: this._eventSourceKind(chat, ev),
          archived: archivedVal,
          ts: ev.ts ?? nowIso(),
          role: ev.role ?? "user",
          text: indexedText
        }, 0o600);
        indexedIds.add(ev.eventId);
        count += 1;
      }
    }
    return count;
  }

  _reconcileChatIndexRowsSync(chatId) {
    if (this.closed) return 0;
    if (this.db && !this.fallback) {
      return this._reconcileMissingSqliteIndexRowsSync(chatId);
    }
    return this._reconcileMissingFallbackIndexRowsSync(chatId);
  }

  async _initIndex() {
    const sqlite = await loadSqlite();
    if (!sqlite) {
      this.fallback = true;
      if (this._hasCanonicalEvents()) {
        this._reconcileMissingFallbackIndexRowsSync();
      }
      return;
    }
    try {
      this.db = new sqlite.DatabaseSync(this.dbPath);
      chmodOwnerOnly(this.dbPath);
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS coding_events USING fts5(
          event_id UNINDEXED,
          chat_id UNINDEXED,
          project_id UNINDEXED,
          host_node_id UNINDEXED,
          source_kind UNINDEXED,
          archived UNINDEXED,
          ts UNINDEXED,
          role UNINDEXED,
          text,
          tokenize='porter unicode61'
        );
      `);
      if (this._hasCanonicalEvents()) {
        this._reconcileMissingSqliteIndexRowsSync();
      }
    } catch {
      this.db = null;
      this.fallback = true;
      if (this._hasCanonicalEvents()) {
        this._reconcileMissingFallbackIndexRowsSync();
      }
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.ready.catch(() => {});
    if (this.db) {
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
    }
  }

  _saveProjects() {
    writeJsonAtomic(this.projectsPath, {
      version: 1,
      updatedAt: nowIso(),
      projects: [...this.projects.values()].sort((a, b) => a.name.localeCompare(b.name))
    }, 0o600);
  }

  _saveWorkspaces() {
    writeJsonAtomic(this.workspacesPath, {
      version: 1,
      updatedAt: nowIso(),
      workspaces: [...this.workspaces.values()].sort((a, b) => String(a.workspaceId).localeCompare(String(b.workspaceId)))
    }, 0o600);
  }

  _saveProvenanceMap() {
    if (this._deferProvenanceSave) {
      this._provenanceDirty = true;
      return;
    }
    writeJsonAtomic(this.provenancePath, {
      version: 1,
      updatedAt: nowIso(),
      entries: Object.fromEntries(this.provenanceMap.entries())
    }, 0o600);
    this._provenanceDirty = false;
  }

  flushProvenanceMap() {
    this._deferProvenanceSave = false;
    if (this._provenanceDirty) {
      this._saveProvenanceMap();
    }
  }

  _saveJobs() {
    writeJsonAtomic(this.jobsPath, {
      version: 1,
      updatedAt: nowIso(),
      jobs: [...this.jobs.values()].sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""))).slice(0, 100)
    }, 0o600);
  }

  _saveWatermarks() {
    if (this._deferWatermarksSave) {
      this._watermarksDirty = true;
      return;
    }
    writeJsonAtomic(this.watermarksPath, {
      version: 1,
      updatedAt: nowIso(),
      entries: Object.fromEntries(this.watermarks.entries())
    }, 0o600);
    this._watermarksDirty = false;
  }

  flushWatermarks() {
    this._deferWatermarksSave = false;
    if (this._watermarksDirty) {
      this._saveWatermarks();
    }
  }

  // ---------- Projects & Workspaces ----------

  upsertProject({ projectId = null, repoSlug = null, name, rootPath = null, hostNodeId = null, aliases = [] } = {}) {
    const cleanRepo = typeof repoSlug === "string" && repoSlug.trim() ? redactCodingText(repoSlug.trim()).text : null;
    const cleanName = redactCodingText(String(name ?? cleanRepo?.split("/").pop() ?? "General").trim() || "General").text;
    const cleanRoot = typeof rootPath === "string" && rootPath.trim()
      ? rootPath.trim().replace(/[\\/]+$/, "") || rootPath.trim()
      : null;
    const rootKey = cleanRoot ? `${hostNodeId ?? "local"}:${cleanRoot}` : null;
    let slug = normalizeProjectSlug(cleanRepo ?? cleanName);

    let existing = projectId ? this.projects.get(projectId) : null;
    if (!existing && cleanRepo) {
      existing = [...this.projects.values()].find((p) => p.repoSlug && p.repoSlug.toLowerCase() === cleanRepo.toLowerCase()) ?? null;
    }
    if (!existing && rootKey) {
      existing = [...this.projects.values()].find((p) => Array.isArray(p.roots) && p.roots.includes(rootKey)) ?? null;
    }
    // Only fall back to bare display-name slug when there is neither a remote repoSlug
    // nor a concrete rootPath (otherwise distinct local repos sharing a basename like
    // `/clients/one/api` and `/clients/two/api` would wrongly collapse into one project).
    if (!existing && !cleanRepo && !rootKey) {
      existing = [...this.projects.values()].find((p) => !p.repoSlug && (!p.roots || p.roots.length === 0) && p.slug === slug) ?? null;
    }
    if (!existing && rootKey) {
      const slugTaken = [...this.projects.values()].some((p) => p.slug === slug);
      if (slugTaken) {
        const suffix = crypto.createHash("sha256").update(rootKey).digest("hex").slice(0, 6);
        slug = `${slug}-${suffix}`;
      }
    }

    const now = nowIso();
    const record = existing ? {
      ...existing,
      repoSlug: existing.repoSlug ?? cleanRepo,
      name: /[A-Z]/.test(cleanName) && !/[A-Z]/.test(existing.name) ? cleanName : existing.name,
      roots: mergeUnique(existing.roots ?? [], rootKey ? [rootKey] : []),
      aliases: mergeUnique(existing.aliases ?? [], aliases),
      updatedAt: now
    } : {
      projectId: projectId ?? createCanonicalId("prj"),
      slug,
      name: cleanName,
      repoSlug: cleanRepo,
      roots: rootKey ? [rootKey] : [],
      aliases: mergeUnique([], aliases),
      createdAt: now,
      updatedAt: now
    };
    this.projects.set(record.projectId, record);
    this._saveProjects();
    return record;
  }

  listProjects({ includeArchived = false } = {}) {
    const countsByProject = new Map();
    for (const chat of this.chatsCache.values()) {
      if (!includeArchived && chat.archivedAt) continue;
      const entry = countsByProject.get(chat.projectId) ?? { total: 0, active: 0, archived: 0, waiting: 0, lastActivityAt: null };
      entry.total += 1;
      if (chat.archivedAt) entry.archived += 1;
      else entry.active += 1;
      if (chat.status === "waiting") entry.waiting += 1;
      if (!entry.lastActivityAt || String(chat.updatedAt ?? "") > entry.lastActivityAt) {
        entry.lastActivityAt = chat.updatedAt ?? chat.createdAt ?? null;
      }
      countsByProject.set(chat.projectId, entry);
    }

    return [...this.projects.values()]
      .map((project) => ({
        ...project,
        stats: countsByProject.get(project.projectId) ?? { total: 0, active: 0, archived: 0, waiting: 0, lastActivityAt: null }
      }))
      .sort((a, b) => String(b.stats.lastActivityAt ?? b.updatedAt ?? "").localeCompare(String(a.stats.lastActivityAt ?? a.updatedAt ?? "")));
  }

  findWorkspace({ hostNodeId = "local", cwd = null, externalWorkspaceId = null } = {}) {
    const cleanHost = String(hostNodeId || "local").trim();
    const cleanCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim() : null;
    if (externalWorkspaceId) {
      const byExt = [...this.workspaces.values()].find(
        (w) => w.hostNodeId === cleanHost && w.externalWorkspaceId === externalWorkspaceId
      );
      if (byExt) return byExt;
    }
    if (cleanCwd) {
      return [...this.workspaces.values()].find(
        (w) => w.hostNodeId === cleanHost && w.cwd === cleanCwd
      ) ?? null;
    }
    return null;
  }

  resolveSharedWorkspaceOwner({ hostNodeId = "local", cwd = null, externalWorkspaceId = null, excludeChatId = null } = {}) {
    const existingWs = this.findWorkspace({ hostNodeId, cwd, externalWorkspaceId });
    if (!existingWs?.projectId) return null;
    const project = this.projects.get(existingWs.projectId) ?? null;
    if (!project) return null;
    const ownedByOtherChat = [...this.chatsCache.values()].some(
      (other) => other.workspaceId === existingWs.workspaceId
        && other.projectId === existingWs.projectId
        && (!excludeChatId || other.chatId !== excludeChatId)
    );
    return ownedByOtherChat ? { workspace: existingWs, project } : null;
  }

  upsertWorkspace({
    workspaceId = null,
    projectId,
    hostNodeId = "local",
    cwd,
    worktreeRoot = null,
    kind = "local_checkout",
    branch = null,
    baseBranch = null,
    displayName = null,
    externalWorkspaceId = null,
    prRefs = [],
    reparentForChatId = null
  } = {}) {
    const cleanHost = String(hostNodeId || "local").trim();
    const cleanCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim() : null;
    const safeBranch = typeof branch === "string" ? redactCodingText(branch).text : branch;
    const safeBaseBranch = typeof baseBranch === "string" ? redactCodingText(baseBranch).text : baseBranch;
    const safeDisplayName = typeof displayName === "string" ? redactCodingText(displayName).text : displayName;
    let existing = workspaceId ? this.workspaces.get(workspaceId) : null;
    if (!existing) {
      existing = this.findWorkspace({ hostNodeId: cleanHost, cwd: cleanCwd, externalWorkspaceId });
    }

    let resolvedProjectId = projectId ?? existing?.projectId ?? null;
    if (existing && resolvedProjectId && existing.projectId && resolvedProjectId !== existing.projectId) {
      const referencedByOtherChat = [...this.chatsCache.values()].some(
        (c) => c.workspaceId === existing.workspaceId
          && c.projectId === existing.projectId
          && (!reparentForChatId || c.chatId !== reparentForChatId)
      );
      if (referencedByOtherChat) {
        resolvedProjectId = existing.projectId;
      }
    }

    const now = nowIso();
    const record = existing ? {
      ...existing,
      projectId: resolvedProjectId,
      cwd: cleanCwd ?? existing.cwd,
      worktreeRoot: worktreeRoot ?? existing.worktreeRoot,
      kind: kind ?? existing.kind,
      branch: safeBranch ?? existing.branch,
      baseBranch: safeBaseBranch ?? existing.baseBranch,
      displayName: safeDisplayName ?? existing.displayName,
      externalWorkspaceId: externalWorkspaceId ?? existing.externalWorkspaceId,
      prRefs: mergeUnique(existing.prRefs ?? [], prRefs),
      updatedAt: now
    } : {
      workspaceId: workspaceId ?? createCanonicalId("wks"),
      projectId: resolvedProjectId,
      hostNodeId: cleanHost,
      cwd: cleanCwd,
      worktreeRoot,
      kind,
      branch: safeBranch,
      baseBranch: safeBaseBranch,
      displayName: safeDisplayName ?? (safeBranch || (cleanCwd ? path.basename(cleanCwd) : "Workspace")),
      externalWorkspaceId,
      prRefs: mergeUnique([], prRefs),
      createdAt: now,
      updatedAt: now
    };
    this.workspaces.set(record.workspaceId, record);
    this._saveWorkspaces();
    return record;
  }

  listWorkspaces({ projectId = null, hostNodeId = null } = {}) {
    return [...this.workspaces.values()].filter((w) => {
      if (projectId && w.projectId !== projectId) return false;
      if (hostNodeId && w.hostNodeId !== hostNodeId) return false;
      return true;
    });
  }

  // ---------- Chats & Provenance ----------

  _chatDir(chatId) {
    return path.join(this.chatsDir, safeFilename(chatId));
  }

  _chatMetaPath(chatId) {
    return path.join(this._chatDir(chatId), "meta.json");
  }

  _chatEventsPath(chatId) {
    return path.join(this._chatDir(chatId), "events.jsonl");
  }

  _chatDedupMatchesPath(chatId) {
    return path.join(this._chatDir(chatId), "dedup-matches.json");
  }

  _chatArtifactsDir(chatId) {
    return path.join(this._chatDir(chatId), "artifacts");
  }

  resolveProvenance(sourceKind, hostNodeId, externalId) {
    if (!sourceKind || !externalId) return null;
    return this.provenanceMap.get(provenanceKey(sourceKind, hostNodeId, externalId)) ?? null;
  }

  linkProvenance(chatId, link, { preserveUpdatedAt = true } = {}) {
    const chat = this.getChat(chatId);
    if (!chat) return null;
    const key = provenanceKey(link.sourceKind, link.hostNodeId, link.externalId);
    const { value: safeLink } = stripSecretFields(link);
    const list = Array.isArray(chat.provenance) ? [...chat.provenance] : [];
    const idx = list.findIndex((p) => provenanceKey(p.sourceKind, p.hostNodeId, p.externalId) === key);
    const mergedLink = {
      ...(idx >= 0 ? list[idx] : {}),
      ...safeLink,
      importedAt: safeLink.importedAt ?? nowIso()
    };
    if (idx >= 0) list[idx] = mergedLink;
    else list.push(mergedLink);

    chat.provenance = list;
    if (!preserveUpdatedAt) {
      chat.updatedAt = nowIso();
    }
    this._writeChatMeta(chat);
    this.provenanceMap.set(key, chatId);
    this._saveProvenanceMap();
    return chat;
  }

  createChat({
    chatId = null,
    projectId,
    workspaceId = null,
    hostNodeId = "local",
    title = "Untitled chat",
    executionState = "history_only",
    historyOnlyReason = null,
    executionBinding = null,
    provenance = [],
    prRefs = [],
    branch = null,
    model = null,
    provider = null,
    status = "idle",
    archivedAt = null,
    createdAt = null,
    updatedAt = null,
    possibleDuplicateOf = null,
    metadata = {}
  } = {}) {
    if (!EXECUTION_STATES.includes(executionState)) {
      throw new Error(`Invalid executionState: ${executionState}`);
    }
    const id = chatId && isValidChatId(chatId) ? chatId : createCanonicalId("chat");
    const { text: cleanTitle } = redactCodingText(title || "Untitled chat");
    const { value: cleanMeta } = stripSecretFields(metadata ?? {});
    const { value: cleanBinding } = stripSecretFields(executionBinding ?? {
      mode: executionState,
      runner: provider ?? "unknown",
      hostNodeId: String(hostNodeId || "local"),
      externalRef: null
    });
    const cleanProvenance = (provenance ?? []).map((p) => stripSecretFields(p).value);
    const now = nowIso();

    const record = {
      schemaVersion: 1,
      chatId: id,
      projectId,
      workspaceId,
      hostNodeId: String(hostNodeId || "local"),
      title: cleanTitle.slice(0, 200),
      executionState,
      historyOnlyReason: executionState === "history_only" ? (historyOnlyReason ?? "unverified") : null,
      executionBinding: cleanBinding,
      provenance: cleanProvenance,
      prRefs: mergeUnique([], prRefs),
      branch: typeof branch === "string" ? redactCodingText(branch).text : null,
      provider: provider ?? null,
      model: model ?? null,
      status,
      archivedAt: archivedAt ?? null,
      possibleDuplicateOf: possibleDuplicateOf ?? null,
      eventCount: 0,
      lastSeq: 0,
      lastMessagePreview: "",
      createdAt: createdAt ?? now,
      updatedAt: updatedAt ?? createdAt ?? now,
      metadata: cleanMeta
    };

    chmodDirOwnerOnly(this._chatDir(id));
    chmodDirOwnerOnly(this._chatArtifactsDir(id));
    this._writeChatMeta(record);

    for (const link of cleanProvenance) {
      if (link?.sourceKind && link?.externalId) {
        this.provenanceMap.set(provenanceKey(link.sourceKind, link.hostNodeId ?? record.hostNodeId, link.externalId), id);
      }
    }
    this._saveProvenanceMap();
    return record;
  }

  _writeChatMeta(meta) {
    chmodDirOwnerOnly(this._chatDir(meta.chatId));
    writeJsonAtomic(this._chatMetaPath(meta.chatId), meta, 0o600);
    this.chatsCache.set(meta.chatId, meta);
  }

  getChat(chatId) {
    if (!chatId) return null;
    if (this.chatsCache.has(chatId)) return { ...this.chatsCache.get(chatId) };
    const meta = readJsonFile(this._chatMetaPath(chatId), null);
    if (meta?.chatId) {
      this.chatsCache.set(meta.chatId, meta);
      return { ...meta };
    }
    return null;
  }

  updateChat(chatId, patch = {}, { preserveUpdatedAt = false } = {}) {
    const existing = this.getChat(chatId);
    if (!existing) return null;
    const { value: cleanPatch } = stripSecretFields(patch);
    if (cleanPatch.executionState && !EXECUTION_STATES.includes(cleanPatch.executionState)) {
      throw new Error(`Invalid executionState: ${cleanPatch.executionState}`);
    }
    const next = {
      ...existing,
      ...cleanPatch,
      chatId: existing.chatId,
      prRefs: mergeUnique(existing.prRefs ?? [], cleanPatch.prRefs ?? []),
      updatedAt: cleanPatch.updatedAt ?? (preserveUpdatedAt ? existing.updatedAt : nowIso())
    };
    if (typeof cleanPatch.title === "string") {
      next.title = redactCodingText(cleanPatch.title).text.slice(0, 200);
    }
    this._writeChatMeta(next);
    if (Boolean(existing.archivedAt) !== Boolean(next.archivedAt) || existing.projectId !== next.projectId) {
      this._syncChatArchiveInIndex(next);
    }
    return next;
  }

  _syncChatArchiveInIndex(chat) {
    if (!chat?.chatId || this.closed) return;
    const archivedVal = chat.archivedAt ? "1" : "0";
    if (this.db && !this.fallback) {
      try {
        const events = this.readAllEvents(chat.chatId);
        this.db.exec("BEGIN;");
        try {
          this.db.prepare("DELETE FROM coding_events WHERE chat_id = ?").run(chat.chatId);
          const stmt = this.db.prepare(`
            INSERT INTO coding_events (event_id, chat_id, project_id, host_node_id, source_kind, archived, ts, role, text)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const ev of events) {
            const indexedText = this._searchableEventText(ev);
            if (!indexedText) continue;
            stmt.run(
              ev.eventId,
              chat.chatId,
              chat.projectId ?? "",
              chat.hostNodeId ?? "local",
              this._eventSourceKind(chat, ev),
              archivedVal,
              ev.ts ?? nowIso(),
              ev.role ?? "system",
              indexedText
            );
          }
          this.db.exec("COMMIT;");
        } catch (err) {
          try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
          throw err;
        }
      } catch { /* best-effort; search also cross-checks chatsCache */ }
    } else if (fs.existsSync(this.fallbackIndexPath)) {
      try {
        const lines = fs.readFileSync(this.fallbackIndexPath, "utf8").split("\n").filter(Boolean);
        const updated = lines.map((line) => {
          try {
            const row = JSON.parse(line);
            if (row.chatId === chat.chatId) {
              row.archived = archivedVal;
              row.projectId = chat.projectId ?? "";
            }
            return JSON.stringify(row);
          } catch { return line; }
        });
        fs.writeFileSync(this.fallbackIndexPath, updated.join("\n") + (updated.length ? "\n" : ""), { mode: 0o600 });
      } catch { /* ignore */ }
    }
  }

  listChats({ projectId = null, hostNodeId = null, sourceKind = null, executionState = null, includeArchived = false, limit = 200 } = {}) {
    const out = [];
    for (const chat of this.chatsCache.values()) {
      if (!includeArchived && chat.archivedAt) continue;
      if (projectId && chat.projectId !== projectId) continue;
      if (hostNodeId && chat.hostNodeId !== hostNodeId) continue;
      if (executionState && chat.executionState !== executionState) continue;
      if (sourceKind) {
        const matchesSource = chat.executionBinding?.runner === sourceKind
          || (chat.provenance ?? []).some((p) => p.sourceKind === sourceKind);
        if (!matchesSource) continue;
      }
      out.push({ ...chat });
    }
    return out
      .sort((a, b) => String(b.updatedAt ?? b.createdAt ?? "").localeCompare(String(a.updatedAt ?? a.createdAt ?? "")))
      .slice(0, Math.max(1, Math.min(1000, Number(limit) || 200)));
  }

  listAllChats({ includeArchived = true } = {}) {
    return [...this.chatsCache.values()]
      .filter((c) => includeArchived || !c.archivedAt)
      .map((c) => ({ ...c }))
      .sort((a, b) => String(b.updatedAt ?? b.createdAt ?? "").localeCompare(String(a.updatedAt ?? a.createdAt ?? "")));
  }

  // ---------- Events, Artifacts & FTS5 ----------

  _eventSourceBucket(ev) {
    if (typeof ev?.sourceChannel === "string" && ev.sourceChannel) {
      return ev.sourceChannel;
    }
    if (typeof ev?.provenanceId === "string" && ev.provenanceId) {
      return ev.provenanceId.split("|")[0];
    }
    if (typeof ev?.sourceEventKey === "string" && ev.sourceEventKey.includes(":")) {
      return ev.sourceEventKey.split(":")[0];
    }
    return String(ev?.executedBy ?? "unknown");
  }

  _getOrCreateFingerprintEntry(contentFingerprints, fp) {
    let entry = contentFingerprints.get(fp);
    if (!entry) {
      entry = { bySource: new Map(), matchedBySource: new Map() };
      contentFingerprints.set(fp, entry);
    }
    return entry;
  }

  _persistDedupMatches(chatId, contentFingerprints, matchedDirectKeys = null, directAllowances = null) {
    const matches = {};
    for (const [fp, entry] of contentFingerprints.entries()) {
      if (!entry.matchedBySource || entry.matchedBySource.size === 0) continue;
      const bySrc = {};
      for (const [src, keySet] of entry.matchedBySource.entries()) {
        if (keySet.size > 0) bySrc[src] = [...keySet];
      }
      if (Object.keys(bySrc).length > 0) matches[fp] = bySrc;
    }
    const directMatches = {};
    if (matchedDirectKeys) {
      for (const [dk, matchMap] of matchedDirectKeys.entries()) {
        if (matchMap && matchMap.size > 0) {
          directMatches[dk] = Object.fromEntries(matchMap.entries());
        }
      }
    }
    const allowances = {};
    if (directAllowances) {
      for (const [dk, slotMap] of directAllowances.entries()) {
        if (slotMap && slotMap.size > 0) {
          allowances[dk] = [...slotMap.entries()].map(([keyId, tsMs]) => ({
            keyId,
            ...(Number.isFinite(tsMs) ? { tsMs } : {})
          }));
        }
      }
    }
    const filePath = this._chatDedupMatchesPath(chatId);
    writeJsonAtomic(filePath, {
      version: 1,
      matches,
      directMatches,
      ...(Object.keys(allowances).length > 0 ? { directAllowances: allowances } : {})
    });
    chmodOwnerOnly(filePath);
  }

  recordDirectReconciliation(chatId, { provider, role = "user", text = "", toolCalls = null, sourceEventKey = null, ts = null } = {}) {
    const prov = String(provider ?? "").trim().toLowerCase();
    if (!chatId || !prov) return false;
    const safeText = redactCodingText(String(text ?? "")).text;
    const normText = safeText.replace(/\s+/g, " ").trim();
    const toolSig = Array.isArray(toolCalls) && toolCalls.length > 0 ? JSON.stringify(toolCalls) : "";
    if (!normText && !toolSig) return false;
    const th = crypto.createHash("sha256").update(`${normText}\0${toolSig}`).digest("hex").slice(0, 24);
    const dk = `${prov}:${String(role || "user")}:${th}`;
    const entry = this._existingEventKeys(chatId);
    let slotMap = entry.directAllowances.get(dk);
    if (!slotMap) {
      slotMap = new Map();
      entry.directAllowances.set(dk, slotMap);
    }
    const keyId = String(sourceEventKey || `direct:${prov}:${role}:${slotMap.size}`);
    if (slotMap.has(keyId)) return false;
    const parsedTs = ts != null ? Date.parse(ts) : NaN;
    const tsMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
    slotMap.set(keyId, tsMs);
    let slots = entry.directSlots.get(dk);
    if (!slots) {
      slots = [];
      entry.directSlots.set(dk, slots);
    }
    slots.push({ keyId, tsMs });
    this._persistDedupMatches(chatId, entry.contentFingerprints, entry.matchedDirectKeys, entry.directAllowances);
    return true;
  }

  _existingEventKeys(chatId) {
    const cached = this.eventDedupCache.get(chatId);
    if (cached) return cached;
    const keys = new Set();
    const contentFingerprints = new Map();
    const directSlots = new Map();
    const nativeSlots = new Map();
    const matchedDirectKeys = new Map();
    const directAllowances = new Map();
    const addSlot = (dk, keyId, tsMs) => {
      let slots = directSlots.get(dk);
      if (!slots) {
        slots = [];
        directSlots.set(dk, slots);
      }
      if (!slots.some((s) => s.keyId === keyId)) {
        slots.push({ keyId, tsMs });
      }
    };
    const addNativeSlot = (dk, keyId, sourceBucket, tsMs) => {
      let slots = nativeSlots.get(dk);
      if (!slots) {
        slots = [];
        nativeSlots.set(dk, slots);
      }
      if (!slots.some((s) => s.keyId === keyId)) {
        slots.push({ keyId, sourceBucket, tsMs });
      }
    };
    const file = this._chatEventsPath(chatId);
    let raw = null;
    try { raw = fs.readFileSync(file, "utf8"); } catch { /* no log yet */ }
    if (raw) {
      let lineIdx = 0;
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        lineIdx += 1;
        try {
          const ev = JSON.parse(line);
          if (ev.sourceEventKey) keys.add(ev.sourceEventKey);
          if (ev.contentFingerprint) {
            const fpEntry = this._getOrCreateFingerprintEntry(contentFingerprints, ev.contentFingerprint);
            const src = this._eventSourceBucket(ev);
            fpEntry.bySource.set(src, (fpEntry.bySource.get(src) ?? 0) + 1);
          }
          if (ev.type === "message" && typeof ev.sourceChannel === "string" && ev.sourceChannel.startsWith("direct:")) {
            const provider = ev.sourceChannel.slice("direct:".length);
            // Direct records already stored under their native provider key
            // (e.g. `claude:<sessionId>:<uuid>`) deduplicate via the exact-key
            // fast path and must not inflate text-based reconciliation counts.
            const hasNativeProviderKey = typeof ev.sourceEventKey === "string" && ev.sourceEventKey.startsWith(`${provider}:`);
            if (!hasNativeProviderKey) {
              const normText = String(ev.text ?? "").replace(/\s+/g, " ").trim();
              const toolSig = Array.isArray(ev.toolCalls) && ev.toolCalls.length > 0 ? JSON.stringify(ev.toolCalls) : "";
              const th = crypto.createHash("sha256").update(`${normText}\0${toolSig}`).digest("hex").slice(0, 24);
              const dk = `${provider}:${ev.role ?? "assistant"}:${th}`;
              const slotKey = ev.sourceEventKey ?? `log:${dk}:${lineIdx}`;
              const evTsMs = Date.parse(ev.ts ?? ev.at ?? "");
              addSlot(dk, slotKey, Number.isFinite(evTsMs) ? evTsMs : NaN);
            }
          } else if (ev.type === "message") {
            const evProvider = typeof ev.sourceChannel === "string" && ev.sourceChannel.includes(":")
              ? ev.sourceChannel.split(":")[0]
              : (typeof ev.sourceEventKey === "string" && ev.sourceEventKey.includes(":")
                  ? ev.sourceEventKey.split(":")[0]
                  : null);
            if (evProvider && evProvider !== "direct" && evProvider !== "openagi") {
              const normText = String(ev.text ?? "").replace(/\s+/g, " ").trim();
              const toolSig = Array.isArray(ev.toolCalls) && ev.toolCalls.length > 0 ? JSON.stringify(ev.toolCalls) : "";
              if (normText || toolSig) {
                const th = crypto.createHash("sha256").update(`${normText}\0${toolSig}`).digest("hex").slice(0, 24);
                const dk = `${evProvider}:${ev.role ?? "assistant"}:${th}`;
                const slotKey = ev.sourceEventKey ?? `nlog:${dk}:${lineIdx}`;
                const evTsMs = Date.parse(ev.ts ?? ev.at ?? "");
                addNativeSlot(dk, slotKey, this._eventSourceBucket(ev), Number.isFinite(evTsMs) ? evTsMs : NaN);
              }
            }
          }
        } catch { /* skip malformed */ }
      }
    }
    const persistedMatches = readJsonFile(this._chatDedupMatchesPath(chatId), null);
    if (persistedMatches?.matches && typeof persistedMatches.matches === "object") {
      for (const [fp, bySrc] of Object.entries(persistedMatches.matches)) {
        if (!bySrc || typeof bySrc !== "object") continue;
        const fpEntry = this._getOrCreateFingerprintEntry(contentFingerprints, fp);
        for (const [src, keyList] of Object.entries(bySrc)) {
          if (!Array.isArray(keyList) || keyList.length === 0) continue;
          let set = fpEntry.matchedBySource.get(src);
          if (!set) {
            set = new Set();
            fpEntry.matchedBySource.set(src, set);
          }
          for (const k of keyList) {
            if (typeof k === "string" && k) set.add(k);
          }
        }
      }
    }
    if (persistedMatches?.directMatches && typeof persistedMatches.directMatches === "object") {
      for (const [dk, entryVal] of Object.entries(persistedMatches.directMatches)) {
        if (!entryVal) continue;
        let matchMap = matchedDirectKeys.get(dk);
        if (!matchMap) {
          matchMap = new Map();
          matchedDirectKeys.set(dk, matchMap);
        }
        if (Array.isArray(entryVal)) {
          for (let i = 0; i < entryVal.length; i += 1) {
            const k = entryVal[i];
            if (typeof k === "string" && k) matchMap.set(k, `legacy:${i}`);
          }
        } else if (typeof entryVal === "object") {
          for (const [nativeKey, slotKey] of Object.entries(entryVal)) {
            if (typeof nativeKey === "string" && nativeKey && typeof slotKey === "string" && slotKey) {
              matchMap.set(nativeKey, slotKey);
            }
          }
        }
      }
    }
    if (persistedMatches?.directAllowances && typeof persistedMatches.directAllowances === "object") {
      for (const [dk, keyList] of Object.entries(persistedMatches.directAllowances)) {
        if (!Array.isArray(keyList) || keyList.length === 0) continue;
        let slotMap = directAllowances.get(dk);
        if (!slotMap) {
          slotMap = new Map();
          directAllowances.set(dk, slotMap);
        }
        for (const item of keyList) {
          if (typeof item === "string" && item) {
            slotMap.set(item, NaN);
            addSlot(dk, item, NaN);
          } else if (item && typeof item === "object" && typeof item.keyId === "string" && item.keyId) {
            const tsMs = Number.isFinite(item.tsMs) ? item.tsMs : NaN;
            slotMap.set(item.keyId, tsMs);
            addSlot(dk, item.keyId, tsMs);
          }
        }
      }
    }
    const entry = { keys, contentFingerprints, directSlots, nativeSlots, matchedDirectKeys, directAllowances };
    this.eventDedupCache.set(chatId, entry);
    return entry;
  }

  _recordEventInDedupCache(chatId, record) {
    const cached = this.eventDedupCache.get(chatId);
    if (!cached) return;
    if (record.sourceEventKey) cached.keys.add(record.sourceEventKey);
    if (record.contentFingerprint) {
      const fpEntry = this._getOrCreateFingerprintEntry(cached.contentFingerprints, record.contentFingerprint);
      const src = this._eventSourceBucket(record);
      fpEntry.bySource.set(src, (fpEntry.bySource.get(src) ?? 0) + 1);
    }
    if (record.type === "message" && typeof record.sourceChannel === "string" && record.sourceChannel.startsWith("direct:")) {
      const provider = record.sourceChannel.slice("direct:".length);
      const hasNativeProviderKey = typeof record.sourceEventKey === "string" && record.sourceEventKey.startsWith(`${provider}:`);
      if (!hasNativeProviderKey) {
        const normText = String(record.text ?? "").replace(/\s+/g, " ").trim();
        const toolSig = Array.isArray(record.toolCalls) && record.toolCalls.length > 0 ? JSON.stringify(record.toolCalls) : "";
        const th = crypto.createHash("sha256").update(`${normText}\0${toolSig}`).digest("hex").slice(0, 24);
        const dk = `${provider}:${record.role ?? "assistant"}:${th}`;
        let slots = cached.directSlots.get(dk);
        if (!slots) {
          slots = [];
          cached.directSlots.set(dk, slots);
        }
        const slotKey = record.sourceEventKey ?? `mem:${dk}:${slots.length}`;
        if (!slots.some((s) => s.keyId === slotKey)) {
          const evTsMs = Date.parse(record.ts ?? record.at ?? "");
          slots.push({ keyId: slotKey, tsMs: Number.isFinite(evTsMs) ? evTsMs : NaN });
        }
      }
    } else if (record.type === "message") {
      const evProvider = typeof record.sourceChannel === "string" && record.sourceChannel.includes(":")
        ? record.sourceChannel.split(":")[0]
        : (typeof record.sourceEventKey === "string" && record.sourceEventKey.includes(":")
            ? record.sourceEventKey.split(":")[0]
            : null);
      if (evProvider && evProvider !== "direct" && evProvider !== "openagi") {
        const normText = String(record.text ?? "").replace(/\s+/g, " ").trim();
        const toolSig = Array.isArray(record.toolCalls) && record.toolCalls.length > 0 ? JSON.stringify(record.toolCalls) : "";
        if (normText || toolSig) {
          const th = crypto.createHash("sha256").update(`${normText}\0${toolSig}`).digest("hex").slice(0, 24);
          const dk = `${evProvider}:${record.role ?? "assistant"}:${th}`;
          let slots = cached.nativeSlots.get(dk);
          if (!slots) {
            slots = [];
            cached.nativeSlots.set(dk, slots);
          }
          const slotKey = record.sourceEventKey ?? `nmem:${dk}:${slots.length}`;
          if (!slots.some((s) => s.keyId === slotKey)) {
            const evTsMs = Date.parse(record.ts ?? record.at ?? "");
            slots.push({ keyId: slotKey, sourceBucket: this._eventSourceBucket(record), tsMs: Number.isFinite(evTsMs) ? evTsMs : NaN });
          }
        }
      }
    }
  }

  async appendEvent(chatId, rawEvent, { dedupe = true, turnStartedAt = null } = {}) {
    await this.ready;
    const chat = this.getChat(chatId);
    if (!chat) throw new Error(`Unknown chatId: ${chatId}`);

    const { event: cleanEvent, redactedCount, droppedFields } = redactCodingEvent(rawEvent);
    const role = String(cleanEvent.role ?? "system");
    const text = typeof cleanEvent.text === "string" ? cleanEvent.text : "";
    const ts = cleanEvent.ts ?? cleanEvent.at ?? nowIso();
    const normText = text.replace(/\s+/g, " ").trim();
    const toolSig = Array.isArray(cleanEvent.toolCalls) && cleanEvent.toolCalls.length > 0
      ? JSON.stringify(cleanEvent.toolCalls)
      : "";
    // 5-second bucketed content fingerprint prevents cross-source overlapping
    // transcript lines (e.g., Paseo RPC + Codex JSONL) from duplicating, while
    // preserving distinct same-source events and distinct tool payloads.
    const bucketSec = Number.isFinite(Date.parse(ts)) ? Math.floor(Date.parse(ts) / 5000) : 0;
    const textHash = crypto.createHash("sha256").update(`${normText}\0${toolSig}`).digest("hex").slice(0, 24);
    const contentFingerprint = cleanEvent.type === "message" && (normText || toolSig)
      ? `${role}:${bucketSec}:${textHash}`
      : null;

    if (dedupe && (cleanEvent.sourceEventKey || contentFingerprint)) {
      const { keys, contentFingerprints, directSlots, nativeSlots, matchedDirectKeys, directAllowances } = this._existingEventKeys(chatId);
      if (cleanEvent.sourceEventKey && keys.has(cleanEvent.sourceEventKey)) {
        if (this.chatsNeedingMetaReconcile.has(chatId)) {
          this._reconcileChatMetaFromLog(chat);
          this.chatsNeedingMetaReconcile.delete(chatId);
        }
        if (normText && this.chatsNeedingIndexReconcile.has(chatId)) {
          this._reconcileChatIndexRowsSync(chatId);
          this.chatsNeedingIndexReconcile.delete(chatId);
        }
        return { appended: false, deduped: true, redactedCount, droppedFields };
      }
      if (contentFingerprint) {
        const incomingSource = this._eventSourceBucket(cleanEvent);
        // Reconcile native provider transcript imports (codex/claude) against
        // direct-runner messages in the same chat within a turn-correlated
        // timestamp window so streaming/startup skew dedupes cleanly without
        // ever consuming an earlier native CLI turn's identical message.
        const incomingProvider = typeof cleanEvent.sourceChannel === "string" && cleanEvent.sourceChannel.includes(":")
          ? cleanEvent.sourceChannel.split(":")[0]
          : (typeof cleanEvent.sourceEventKey === "string" && cleanEvent.sourceEventKey.includes(":")
              ? cleanEvent.sourceEventKey.split(":")[0]
              : null);
        const isNativeReconcilable = Boolean(
          cleanEvent.type === "message"
          && incomingProvider
          && incomingProvider !== "direct"
          && incomingProvider !== "openagi"
          && (!cleanEvent.sourceChannel || !cleanEvent.sourceChannel.startsWith("direct:"))
        );
        const dk = isNativeReconcilable ? `${incomingProvider}:${role}:${textHash}` : null;
        // Symmetric reconciliation for direct-runner messages completing AFTER
        // their native counterpart was already imported in-flight: reconcile
        // against the unconsumed native event within [turnStartedAt - 2s, max + 15m]
        // without appending a duplicate or creating an unused direct slot.
        const isDirectReconcilable = Boolean(
          cleanEvent.type === "message"
          && typeof cleanEvent.sourceChannel === "string"
          && cleanEvent.sourceChannel.startsWith("direct:")
          && !(typeof cleanEvent.sourceEventKey === "string" && cleanEvent.sourceEventKey.startsWith(`${cleanEvent.sourceChannel.slice("direct:".length)}:`))
        );
        if (isDirectReconcilable) {
          const directProvider = cleanEvent.sourceChannel.slice("direct:".length);
          const dkDirect = `${directProvider}:${role}:${textHash}`;
          const nSlots = nativeSlots.get(dkDirect);
          if (nSlots && nSlots.length > 0) {
            const incomingTsMs = Date.parse(ts);
            const parsedStart = turnStartedAt != null ? Date.parse(turnStartedAt) : NaN;
            const anchorStartMs = Number.isFinite(parsedStart) ? parsedStart : incomingTsMs;
            const minTsMs = Number.isFinite(anchorStartMs) && Number.isFinite(incomingTsMs)
              ? Math.min(anchorStartMs, incomingTsMs) - 2_000
              : (Number.isFinite(anchorStartMs) ? anchorStartMs - 2_000 : NaN);
            const maxTsMs = Number.isFinite(anchorStartMs) && Number.isFinite(incomingTsMs)
              ? Math.max(anchorStartMs, incomingTsMs) + 15 * 60_000
              : (Number.isFinite(incomingTsMs) ? incomingTsMs + 15 * 60_000 : NaN);
            let bestNative = null;
            let bestDist = Infinity;
            for (const nSlot of nSlots) {
              const bucketKey = `${directProvider}|${nSlot.sourceBucket}|${role}|${textHash}`;
              if (matchedDirectKeys.get(bucketKey)?.has(nSlot.keyId)) continue;
              if (Number.isFinite(nSlot.tsMs) && Number.isFinite(minTsMs) && Number.isFinite(maxTsMs)) {
                if (nSlot.tsMs < minTsMs || nSlot.tsMs > maxTsMs) continue;
                const dist = Number.isFinite(incomingTsMs) ? Math.abs(nSlot.tsMs - incomingTsMs) : 0;
                if (dist < bestDist) {
                  bestDist = dist;
                  bestNative = nSlot;
                }
              } else if (!bestNative) {
                bestNative = nSlot;
              }
            }
            if (bestNative) {
              const bucketKey = `${directProvider}|${bestNative.sourceBucket}|${role}|${textHash}`;
              let matchedMap = matchedDirectKeys.get(bucketKey);
              if (!matchedMap) {
                matchedMap = new Map();
                matchedDirectKeys.set(bucketKey, matchedMap);
              }
              const directKeyId = cleanEvent.sourceEventKey ?? `direct:${directProvider}:${role}:${ts}`;
              matchedMap.set(bestNative.keyId, directKeyId);
              this._persistDedupMatches(chatId, contentFingerprints, matchedDirectKeys, directAllowances);
              if (this.chatsNeedingMetaReconcile.has(chatId)) {
                this._reconcileChatMetaFromLog(chat);
                this.chatsNeedingMetaReconcile.delete(chatId);
              }
              if (normText && this.chatsNeedingIndexReconcile.has(chatId)) {
                this._reconcileChatIndexRowsSync(chatId);
                this.chatsNeedingIndexReconcile.delete(chatId);
              }
              return { appended: false, deduped: true, redactedCount, droppedFields };
            }
          }
        }
        if (isNativeReconcilable) {
          const slots = directSlots.get(dk);
          if (slots && slots.length > 0) {
            const matchBucketKey = `${incomingProvider}|${incomingSource}|${role}|${textHash}`;
            let matchedMap = matchedDirectKeys.get(matchBucketKey);
            if (!matchedMap) {
              matchedMap = new Map();
              matchedDirectKeys.set(matchBucketKey, matchedMap);
            }
            const keyId = cleanEvent.sourceEventKey ?? `${ts}:${matchedMap.size}`;
            const alreadyMatched = matchedMap.has(keyId);
            let matchedSlot = null;
            if (!alreadyMatched) {
              const usedSlotKeys = new Set(matchedMap.values());
              const incomingTsMs = Date.parse(ts);
              const preSkewMs = role === "user" ? 2_000 : 15 * 60_000;
              const postSkewMs = 15 * 60_000;
              let bestDist = Infinity;
              for (const slot of slots) {
                if (usedSlotKeys.has(slot.keyId)) continue;
                if (Number.isFinite(incomingTsMs) && Number.isFinite(slot.tsMs)) {
                  if (incomingTsMs < slot.tsMs - preSkewMs || incomingTsMs > slot.tsMs + postSkewMs) {
                    continue;
                  }
                  const dist = Math.abs(incomingTsMs - slot.tsMs);
                  if (dist < bestDist) {
                    bestDist = dist;
                    matchedSlot = slot;
                  }
                } else if (!matchedSlot) {
                  matchedSlot = slot;
                }
              }
            }
            if (alreadyMatched || matchedSlot) {
              if (!alreadyMatched && matchedSlot) {
                matchedMap.set(keyId, matchedSlot.keyId);
                this._persistDedupMatches(chatId, contentFingerprints, matchedDirectKeys, directAllowances);
              }
              if (this.chatsNeedingMetaReconcile.has(chatId)) {
                this._reconcileChatMetaFromLog(chat);
                this.chatsNeedingMetaReconcile.delete(chatId);
              }
              if (normText && this.chatsNeedingIndexReconcile.has(chatId)) {
                this._reconcileChatIndexRowsSync(chatId);
                this.chatsNeedingIndexReconcile.delete(chatId);
              }
              return { appended: false, deduped: true, redactedCount, droppedFields };
            }
          }
        }
        // Check current and adjacent 5-second buckets with one-to-one cross-source
        // matching so cross-source imports straddling a 5s boundary deduplicate
        // without consuming multiple distinct messages from another source.
        // Exclude `direct:<provider>` <-> `<provider>[:*]` pairs (and `openagi`
        // when confirmed in directAllowances) because those pairs are reconciled
        // exclusively by the symmetric `matchedDirectKeys` paths above.
        const excludedDirectSource = isNativeReconcilable ? `direct:${incomingProvider}` : null;
        const excludedNativeProvider = (typeof cleanEvent.sourceChannel === "string" && cleanEvent.sourceChannel.startsWith("direct:"))
          ? cleanEvent.sourceChannel.slice("direct:".length)
          : null;
        const excludeOpenagiDirectAllowance = Boolean(dk && (directAllowances.get(dk)?.size ?? 0) > 0);
        const isExcludedDirectBucket = (src) => src === excludedDirectSource
          || (excludeOpenagiDirectAllowance && src === "openagi")
          || (Boolean(excludedNativeProvider) && (src === excludedNativeProvider || src.startsWith(`${excludedNativeProvider}:`)));
        const candidateFps = [
          contentFingerprint,
          `${role}:${bucketSec - 1}:${textHash}`,
          `${role}:${bucketSec + 1}:${textHash}`
        ];
        let suppress = false;
        let recordedNewMatch = false;
        if (!cleanEvent.sourceEventKey) {
          for (const fp of candidateFps) {
            const fpEntry = contentFingerprints.get(fp);
            if (!fpEntry) continue;
            for (const [src, count] of fpEntry.bySource.entries()) {
              if (count > 0 && !isExcludedDirectBucket(src)) {
                suppress = true;
                break;
              }
            }
            if (suppress) break;
          }
        } else {
          for (const fp of candidateFps) {
            const fpEntry = contentFingerprints.get(fp);
            if (fpEntry?.matchedBySource.get(incomingSource)?.has(cleanEvent.sourceEventKey)) {
              suppress = true;
              break;
            }
          }
          if (!suppress) {
            for (const fp of candidateFps) {
              const fpEntry = contentFingerprints.get(fp);
              if (!fpEntry) continue;
              let otherSourceCount = 0;
              for (const [src, count] of fpEntry.bySource.entries()) {
                if (src !== incomingSource && !isExcludedDirectBucket(src)) otherSourceCount += count;
              }
              let matchedSet = fpEntry.matchedBySource.get(incomingSource);
              const alreadyMatchedCount = matchedSet ? matchedSet.size : 0;
              if (alreadyMatchedCount < otherSourceCount) {
                suppress = true;
                if (!matchedSet) {
                  matchedSet = new Set();
                  fpEntry.matchedBySource.set(incomingSource, matchedSet);
                }
                matchedSet.add(cleanEvent.sourceEventKey);
                recordedNewMatch = true;
                break;
              }
            }
          }
        }
        if (suppress) {
          if (recordedNewMatch) {
            this._persistDedupMatches(chatId, contentFingerprints, matchedDirectKeys, directAllowances);
          }
          if (this.chatsNeedingMetaReconcile.has(chatId)) {
            this._reconcileChatMetaFromLog(chat);
            this.chatsNeedingMetaReconcile.delete(chatId);
          }
          if (normText && this.chatsNeedingIndexReconcile.has(chatId)) {
            this._reconcileChatIndexRowsSync(chatId);
            this.chatsNeedingIndexReconcile.delete(chatId);
          }
          return { appended: false, deduped: true, redactedCount, droppedFields };
        }
      }
    }

    const seq = (chat.lastSeq ?? 0) + 1;
    const record = {
      eventId: cleanEvent.eventId ?? createCanonicalId("evt"),
      chatId,
      seq,
      type: cleanEvent.type ?? "message",
      role,
      text,
      turnId: cleanEvent.turnId ?? null,
      executedBy: cleanEvent.executedBy ?? null,
      provenanceId: cleanEvent.provenanceId ?? null,
      ...(cleanEvent.sourceChannel ? { sourceChannel: cleanEvent.sourceChannel } : {}),
      sourceEventKey: cleanEvent.sourceEventKey ?? null,
      contentFingerprint,
      toolCalls: Array.isArray(cleanEvent.toolCalls) ? cleanEvent.toolCalls : undefined,
      artifacts: Array.isArray(cleanEvent.artifacts) ? cleanEvent.artifacts : undefined,
      ts,
      redactedCount
    };

    const eventsPath = this._chatEventsPath(chatId);
    if (this._batchDepth > 0) {
      let buf = this._batchEventBuffers.get(eventsPath);
      if (!buf) {
        buf = [];
        this._batchEventBuffers.set(eventsPath, buf);
      }
      buf.push(`${JSON.stringify(record)}\n`);
    } else {
      this._ensureCleanEventsTail(eventsPath);
      appendJsonLine(eventsPath, record, 0o600);
    }
    this._recordEventInDedupCache(chatId, record);
    this.chatsNeedingMetaReconcile.add(chatId);
    chat.lastSeq = seq;
    chat.eventCount = (chat.eventCount ?? 0) + 1;
    if (text && (role === "user" || role === "assistant")) {
      chat.lastMessagePreview = capSnippet(text);
    }
    if (String(ts) > String(chat.updatedAt ?? "")) {
      chat.updatedAt = ts;
    }
    if (this._batchDepth > 0) {
      this.chatsCache.set(chat.chatId, chat);
      this._batchDirtyChats.add(chat.chatId);
    } else {
      this._writeChatMeta(chat);
      this.chatsNeedingMetaReconcile.delete(chatId);
    }

    if (this._searchableEventText(record)) {
      this.chatsNeedingIndexReconcile.add(chatId);
      await this._indexEventRow(chat, record);
      if (this._batchDepth === 0) {
        this.chatsNeedingIndexReconcile.delete(chatId);
      }
    }

    return { appended: true, event: record, redactedCount, droppedFields };
  }

  async runInBatch(fn) {
    await this.ready;
    this._batchDepth += 1;
    let startedTx = false;
    if (this._batchDepth === 1 && this.db && !this.fallback && !this._batchInSqliteTx) {
      try {
        this.db.exec("BEGIN;");
        this._batchInSqliteTx = true;
        startedTx = true;
      } catch {
        this._batchInSqliteTx = false;
      }
    }
    try {
      const result = await fn();
      if (this._batchDepth === 1) {
        for (const [evPath, lines] of this._batchEventBuffers.entries()) {
          if (!lines.length) continue;
          ensureDir(path.dirname(evPath));
          this._ensureCleanEventsTail(evPath);
          const fd = fs.openSync(evPath, "a", 0o600);
          try {
            fs.writeSync(fd, lines.join(""));
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        }
        this._batchEventBuffers.clear();
        if (startedTx && this._batchInSqliteTx) {
          this.db.exec("COMMIT;");
          this._batchInSqliteTx = false;
        }
        for (const cid of this._batchDirtyChats) {
          const c = this.chatsCache.get(cid);
          if (c) this._writeChatMeta(c);
          this.chatsNeedingMetaReconcile.delete(cid);
          this.chatsNeedingIndexReconcile.delete(cid);
        }
        this._batchDirtyChats.clear();
      }
      return result;
    } catch (err) {
      if (this._batchDepth === 1) {
        this._batchEventBuffers.clear();
        if (startedTx && this._batchInSqliteTx) {
          try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
          this._batchInSqliteTx = false;
        }
        for (const cid of this._batchDirtyChats) {
          const c = this.chatsCache.get(cid);
          if (c) {
            try { this._writeChatMeta(c); } catch { /* ignore */ }
          }
        }
        this._batchDirtyChats.clear();
      }
      throw err;
    } finally {
      this._batchDepth = Math.max(0, this._batchDepth - 1);
    }
  }

  writeArtifact(chatId, artifactName, content) {
    const chat = this.getChat(chatId);
    if (!chat) throw new Error(`Unknown chatId: ${chatId}`);
    const dir = this._chatArtifactsDir(chatId);
    chmodDirOwnerOnly(dir);
    const safeName = safeFilename(artifactName || createCanonicalId("art"));
    const target = path.join(dir, safeName);
    let finalContent = content;
    // Preserve previously imported events (such as thinking blocks) when refreshing
    // structured subagent transcript artifacts with narrower options (e.g. includeThinking: false).
    if (
      finalContent
      && typeof finalContent === "object"
      && !Array.isArray(finalContent)
      && Array.isArray(finalContent.events)
      && fs.existsSync(target)
    ) {
      const prev = readJsonFile(target, null);
      if (prev && typeof prev === "object" && Array.isArray(prev.events) && prev.events.length > 0) {
        const incomingKeys = new Set(
          finalContent.events
            .map((e) => e?.sourceEventKey)
            .filter((k) => typeof k === "string" && k.length > 0)
        );
        const retained = prev.events.filter(
          (e) => e && typeof e === "object" && e.type === "thinking"
            && (!e.sourceEventKey || !incomingKeys.has(e.sourceEventKey))
        );
        if (retained.length > 0) {
          const mergedEvents = [...retained, ...finalContent.events].sort((a, b) => {
            const ta = String(a?.ts ?? "");
            const tb = String(b?.ts ?? "");
            if (ta !== tb) return ta.localeCompare(tb);
            if (a?.type === "thinking" && b?.type !== "thinking") return -1;
            if (a?.type !== "thinking" && b?.type === "thinking") return 1;
            return 0;
          });
          finalContent = {
            ...finalContent,
            eventCount: mergedEvents.length,
            events: mergedEvents
          };
        }
      }
    }
    const payload = typeof finalContent === "string"
      ? redactCodingText(finalContent).text
      : JSON.stringify(stripSecretFields(finalContent).value, null, 2);
    fs.writeFileSync(target, payload, { mode: 0o600 });
    return { name: safeName, path: target, bytes: Buffer.byteLength(payload, "utf8") };
  }

  // A fleet scan normally reads just the latest events. Find the original
  // assignment separately, without parsing a multi-megabyte transcript on
  // every tick. Only cache a confirmed match in the append-only prefix.
  firstOwnerPrompt(chatId, select) {
    const file = this._chatEventsPath(chatId);
    this.ownerPrompts ??= new Map();
    let fd;
    try {
      const { ino, size, mtimeMs } = fs.statSync(file);
      const cached = this.ownerPrompts.get(chatId);
      if (cached?.ino === ino && cached.select === select &&
          (cached.prompt && size > cached.size || size === cached.size && mtimeMs === cached.mtimeMs)) return cached.prompt;
      fd = fs.openSync(file, "r");
      const buf = Buffer.allocUnsafe(Math.min(size, 128 * 1024));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const lines = buf.subarray(0, n).toString("utf8").split("\n");
      if (n < size) lines.pop();
      let prompt = "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type !== "message" || event.role !== "user") continue;
        prompt = select(event);
        if (prompt) break;
      }
      if (this.ownerPrompts.size >= 5000) this.ownerPrompts.delete(this.ownerPrompts.keys().next().value);
      this.ownerPrompts.set(chatId, { ino, size, mtimeMs, select, prompt });
      return prompt;
    } catch {
      return "";
    } finally {
      if (fd != null) fs.closeSync(fd);
    }
  }

  // Cold-path contract repair only. Never clear an owner hold from a
  // partial, rewritten or concurrently growing history.
  async readScopeHistory(chatId, lastSeq) {
    const file = this._chatEventsPath(chatId);
    try {
      const before = await fs.promises.stat(file);
      if (before.size > 12 * 1024 * 1024 || !Number.isSafeInteger(lastSeq)) return null;
      const lines = (await fs.promises.readFile(file, "utf8")).trimEnd().split("\n");
      if (lines.length !== lastSeq) return null;
      const users = [];
      for (let i = 0; i < lines.length; i++) {
        const event = JSON.parse(lines[i]);
        if (event.seq !== i + 1) return null;
        if (event.type === "message" && event.role === "user") users.push(event);
        if (i % 256 === 255) await new Promise(resolve => setImmediate(resolve));
      }
      const after = await fs.promises.stat(file);
      return before.ino === after.ino && before.mtimeMs === after.mtimeMs && before.size === after.size
        && this.getChat(chatId)?.lastSeq === lastSeq ? users : null;
    } catch { return null; }
  }

  readEvents(chatId, { beforeSeq = null, afterSeq = null, limit = 100 } = {}) {
    return CodingStore.readEventPage(this._chatEventsPath(chatId), { beforeSeq, afterSeq, limit });
  }

  // Read-only history workers must not open a second writable store or its indexes.
  static readEventPage(file, { beforeSeq = null, afterSeq = null, limit = 100 } = {}) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 100));

    // Fast tail-first chunked reader for the common latest-messages load path:
    // reads from the end of events.jsonl in doubling chunks (starting at 256KB)
    // until cap + 1 valid JSONL events are parsed or start-of-file is reached.
    if (afterSeq == null) {
      let fd = null;
      try {
        fd = fs.openSync(file, "r");
        const size = fs.fstatSync(fd).size;
        if (size <= 0) {
          return { events: [], hasMore: false, oldestSeq: null, newestSeq: null };
        }
        let chunkSize = 256 * 1024;
        let offset = size;
        let carryBuf = Buffer.alloc(0);
        const blocks = [];
        let totalParsed = 0;

        while (offset > 0 && totalParsed < cap + 1) {
          const readLen = Math.min(offset, chunkSize);
          const readStart = offset - readLen;
          const chunkBuf = Buffer.allocUnsafe(readLen);
          let bytesRead = 0;
          while (bytesRead < readLen) {
            const n = fs.readSync(fd, chunkBuf, bytesRead, readLen - bytesRead, readStart + bytesRead);
            if (n <= 0) break;
            bytesRead += n;
          }
          const slice = bytesRead < readLen ? chunkBuf.subarray(0, bytesRead) : chunkBuf;
          const combined = carryBuf.length > 0 ? Buffer.concat([slice, carryBuf]) : slice;

          let completeBuf;
          if (readStart > 0) {
            const firstNl = combined.indexOf(0x0a);
            if (firstNl === -1) {
              carryBuf = combined;
              offset = readStart;
              chunkSize = Math.min(chunkSize * 2, 16 * 1024 * 1024);
              continue;
            }
            carryBuf = combined.subarray(0, firstNl);
            completeBuf = combined.subarray(firstNl + 1);
          } else {
            carryBuf = Buffer.alloc(0);
            completeBuf = combined;
          }

          const blockEvents = [];
          for (const line of completeBuf.toString("utf8").split("\n")) {
            if (!line.trim()) continue;
            try {
              const event = JSON.parse(line);
              if (!Number.isInteger(beforeSeq) || event.seq < beforeSeq) blockEvents.push(event);
            } catch { /* skip corrupt */ }
          }
          if (blockEvents.length > 0) {
            blocks.push(blockEvents);
            totalParsed += blockEvents.length;
          }
          offset = readStart;
          if (totalParsed < cap + 1) {
            chunkSize = Math.min(chunkSize * 2, 16 * 1024 * 1024);
          }
        }

        const tail = [];
        for (let i = blocks.length - 1; i >= 0; i -= 1) {
          for (const ev of blocks[i]) tail.push(ev);
        }
        const hasMore = tail.length > cap;
        const events = tail.slice(-cap);
        return {
          events,
          hasMore,
          oldestSeq: events[0]?.seq ?? null,
          newestSeq: events.at(-1)?.seq ?? null
        };
      } catch {
        return { events: [], hasMore: false, oldestSeq: null, newestSeq: null };
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
      }
    }

    let raw;
    try { raw = fs.readFileSync(file, "utf8"); } catch { return { events: [], hasMore: false, oldestSeq: null, newestSeq: null }; }
    const all = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try { all.push(JSON.parse(line)); } catch { /* skip corrupt */ }
    }
    let filtered = all;
    if (Number.isInteger(beforeSeq)) filtered = filtered.filter((e) => e.seq < beforeSeq);
    if (Number.isInteger(afterSeq)) filtered = filtered.filter((e) => e.seq > afterSeq);
    const hasMore = filtered.length > cap;
    const events = Number.isInteger(afterSeq) ? filtered.slice(0, cap) : filtered.slice(-cap);
    return {
      events,
      hasMore,
      oldestSeq: events[0]?.seq ?? null,
      newestSeq: events.at(-1)?.seq ?? null
    };
  }

  readAllEvents(chatId) {
    const file = this._chatEventsPath(chatId);
    let raw;
    try { raw = fs.readFileSync(file, "utf8"); } catch { return []; }
    const all = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try { all.push(JSON.parse(line)); } catch { /* skip corrupt */ }
    }
    return all;
  }

  _eventSourceKind(chat, ev) {
    if (typeof ev?.provenanceId === "string" && ev.provenanceId.includes("|")) {
      const kind = ev.provenanceId.split("|")[0].trim();
      if (kind) return kind;
    }
    if (typeof ev?.sourceEventKey === "string" && ev.sourceEventKey.includes(":")) {
      const kind = ev.sourceEventKey.split(":")[0].trim();
      if (kind) return kind;
    }
    return chat.executionBinding?.runner ?? chat.provenance?.[0]?.sourceKind ?? chat.provider ?? "unknown";
  }

  _searchableEventText(ev) {
    const parts = [];
    const baseText = typeof ev?.text === "string" ? ev.text.trim() : "";
    if (baseText) parts.push(baseText);
    if (Array.isArray(ev?.toolCalls)) {
      for (const tc of ev.toolCalls) {
        if (!tc || typeof tc !== "object") continue;
        if (typeof tc.name === "string" && tc.name.trim() && !baseText.includes(tc.name.trim())) {
          parts.push(tc.name.trim());
        }
        if (typeof tc.argumentsPreview === "string" && tc.argumentsPreview.trim() && !baseText.includes(tc.argumentsPreview.trim())) {
          parts.push(tc.argumentsPreview.trim());
        }
        if (typeof tc.outputPreview === "string" && tc.outputPreview.trim() && !baseText.includes(tc.outputPreview.trim())) {
          parts.push(tc.outputPreview.trim());
        }
      }
    }
    return parts.join("\n").trim();
  }

  async _indexEventRow(chat, ev) {
    await this.ready;
    const indexedText = this._searchableEventText(ev);
    if (!indexedText) return;
    const sourceKind = this._eventSourceKind(chat, ev);
    const row = {
      eventId: ev.eventId,
      chatId: chat.chatId,
      projectId: chat.projectId ?? "",
      hostNodeId: chat.hostNodeId ?? "local",
      sourceKind,
      archived: chat.archivedAt ? "1" : "0",
      ts: ev.ts ?? nowIso(),
      role: ev.role ?? "user",
      text: indexedText
    };
    if (this.fallback || !this.db) {
      appendJsonLine(this.fallbackIndexPath, row, 0o600);
      return;
    }
    if (!this._insertEventStmt) {
      this._insertEventStmt = this.db.prepare(`
        INSERT INTO coding_events (event_id, chat_id, project_id, host_node_id, source_kind, archived, ts, role, text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
    }
    this._insertEventStmt.run(row.eventId, row.chatId, row.projectId, row.hostNodeId, row.sourceKind, row.archived, row.ts, row.role, row.text);
  }

  async rebuildIndexFromEvents() {
    await this.ready;
    if (this.db && !this.fallback) {
      this.db.exec("DELETE FROM coding_events;");
      this.db.exec("BEGIN;");
      try {
        let count = 0;
        for (const chat of this.chatsCache.values()) {
          const events = this.readAllEvents(chat.chatId);
          for (const ev of events) {
            if (!this._searchableEventText(ev)) continue;
            await this._indexEventRow(chat, ev);
            count += 1;
          }
        }
        this.db.exec("COMMIT;");
        return { indexed: count, mode: "sqlite" };
      } catch (err) {
        this.db.exec("ROLLBACK;");
        throw err;
      }
    }
    fs.rmSync(this.fallbackIndexPath, { force: true });
    let count = 0;
    for (const chat of this.chatsCache.values()) {
      const events = this.readAllEvents(chat.chatId);
      for (const ev of events) {
        if (!this._searchableEventText(ev)) continue;
        await this._indexEventRow(chat, ev);
        count += 1;
      }
    }
    return { indexed: count, mode: "fallback-jsonl" };
  }

  async search(query, { projectId = null, hostNodeId = null, sourceKind = null, includeArchived = true, limit = 25 } = {}) {
    await this.ready;
    const q = String(query ?? "").trim();
    if (!q) return [];
    const cap = Math.max(1, Math.min(100, Number(limit) || 25));

    const eventHits = this._searchEventHits(q, { projectId, hostNodeId, sourceKind, includeArchived, cap });
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const metaHits = [];
    for (const chat of this.chatsCache.values()) {
      if (!chat) continue;
      const isArchived = Boolean(chat.archivedAt);
      if (projectId && chat.projectId !== projectId) continue;
      if (hostNodeId && chat.hostNodeId !== hostNodeId) continue;
      if (sourceKind && chat.sourceKind !== sourceKind) continue;
      if (!includeArchived && isArchived) continue;
      const proj = this.projects.get(chat.projectId);
      const haystack = [
        chat.title,
        chat.branch,
        chat.cwd,
        chat.workspace,
        chat.metadata?.workspaceTitle,
        chat.metadata?.workspaceName,
        chat.lastMessagePreview,
        proj?.name,
        proj?.repoSlug
      ].filter(Boolean).join(" ").toLowerCase();
      if (terms.length > 0 && terms.every((t) => haystack.includes(t))) {
        metaHits.push({
          eventId: `meta:${chat.chatId}`,
          chatId: chat.chatId,
          projectId: chat.projectId ?? null,
          hostNodeId: chat.hostNodeId ?? null,
          sourceKind: chat.sourceKind ?? "coding",
          archived: isArchived,
          ts: chat.lastEventAt ?? chat.updatedAt ?? chat.createdAt ?? null,
          role: "assistant",
          snippet: capSnippet([chat.title, chat.branch, chat.lastMessagePreview].filter(Boolean).join(" · "))
        });
      }
    }

    if (metaHits.length === 0) return eventHits;
    const seenChatIds = new Set(eventHits.map((h) => h.chatId));
    const combined = [
      ...eventHits,
      ...metaHits.filter((h) => !seenChatIds.has(h.chatId))
    ];
    return combined
      .sort((a, b) => String(b.ts ?? "").localeCompare(String(a.ts ?? "")))
      .slice(0, cap);
  }

  _searchEventHits(q, { projectId, hostNodeId, sourceKind, includeArchived, cap }) {
    if (this.fallback || !this.db) {
      const rows = [];
      try {
        const raw = fs.readFileSync(this.fallbackIndexPath, "utf8");
        for (const line of raw.split("\n")) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === "object") rows.push(parsed);
          } catch {
            // Isolate malformed lines so one interrupted append cannot disable search.
          }
        }
      } catch {
        // Metadata remains available even when the event index is missing.
      }
      const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
      return rows
        .filter((r) => {
          const curChat = this.chatsCache.get(r.chatId);
          const isArchived = curChat ? Boolean(curChat.archivedAt) : r.archived === "1";
          if (projectId && r.projectId !== projectId) return false;
          if (hostNodeId && r.hostNodeId !== hostNodeId) return false;
          if (sourceKind && r.sourceKind !== sourceKind) return false;
          if (!includeArchived && isArchived) return false;
          const lower = String(r.text ?? "").toLowerCase();
          return terms.every((t) => lower.includes(t));
        })
        .sort((a, b) => String(b.ts ?? "").localeCompare(String(a.ts ?? "")))
        .slice(0, cap)
        .map((r) => {
          const curChat = this.chatsCache.get(r.chatId);
          const isArchived = curChat ? Boolean(curChat.archivedAt) : r.archived === "1";
          return {
            eventId: r.eventId,
            chatId: r.chatId,
            projectId: r.projectId,
            hostNodeId: r.hostNodeId,
            sourceKind: r.sourceKind,
            archived: isArchived,
            ts: r.ts,
            role: r.role,
            snippet: capSnippet(r.text)
          };
        });
    }

    const matchExpr = q.split(/\s+/).filter(Boolean)
      .map((term) => `"${term.replace(/"/g, '""')}"`)
      .join(" ");
    const where = ["coding_events MATCH ?"];
    const params = [matchExpr];
    if (projectId) { where.push("project_id = ?"); params.push(projectId); }
    if (hostNodeId) { where.push("host_node_id = ?"); params.push(hostNodeId); }
    if (sourceKind) { where.push("source_kind = ?"); params.push(sourceKind); }
    if (!includeArchived) { where.push("archived = '0'"); }
    params.push(cap);

    const rows = this.db.prepare(`
      SELECT event_id, chat_id, project_id, host_node_id, source_kind, archived, ts, role, snippet
      FROM (
        SELECT event_id, chat_id, project_id, host_node_id, source_kind, archived, ts, role,
               snippet(coding_events, 8, '<mark>', '</mark>', '…', 14) AS snippet,
               bm25(coding_events) AS score
        FROM coding_events
        WHERE ${where.join(" AND ")}
        ORDER BY score ASC
        LIMIT ?
      )
      ORDER BY ts DESC
      LIMIT ?
    `).all(...params.slice(0, -1), Math.max(cap * 4, 100), cap);

    return rows
      .filter((r) => {
        const curChat = this.chatsCache.get(r.chat_id);
        const isArchived = curChat ? Boolean(curChat.archivedAt) : r.archived === "1";
        return includeArchived || !isArchived;
      })
      .map((r) => {
        const curChat = this.chatsCache.get(r.chat_id);
        const isArchived = curChat ? Boolean(curChat.archivedAt) : r.archived === "1";
        return {
          eventId: r.event_id,
          chatId: r.chat_id,
          projectId: r.project_id,
          hostNodeId: r.host_node_id,
          sourceKind: r.source_kind,
          archived: isArchived,
          ts: r.ts,
          role: r.role,
          snippet: capSnippet(r.snippet)
        };
      });

  }

  // ---------- Import Jobs & Watermarks ----------

  getWatermark(key) {
    return this.watermarks.get(key) ?? null;
  }

  saveWatermark(key, watermark) {
    this.watermarks.set(key, { ...watermark, updatedAt: nowIso() });
    this._saveWatermarks();
  }

  saveImportJob(job) {
    const record = {
      ...job,
      jobId: job.jobId ?? createCanonicalId("imp"),
      updatedAt: nowIso(),
      createdAt: job.createdAt ?? nowIso()
    };
    this.jobs.set(record.jobId, record);
    this._saveJobs();
    return record;
  }

  getImportJob(jobId) {
    return this.jobs.get(jobId) ?? null;
  }

  listImportJobs() {
    return [...this.jobs.values()].sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
  }
}

function mergeUnique(existing, additions) {
  const out = [...(existing ?? [])];
  for (const item of additions ?? []) {
    if (item && !out.includes(item)) out.push(item);
  }
  return out;
}
