// Fast (<500ms), bounded, zero-secret-leakage harness & environment auto-discovery.
// Inspects all 6 coding harnesses (Paseo, Codex, Claude Code, Conductor,
// Antigravity, OpenCode), local CLI/Ollama providers, and paired remote nodes.
// NEVER reads contents of secret files (.env*, auth.json, credentials.json,
// daemon-keypair.json, antigravity-oauth-token, *.key, *.pem) — only checks
// file existence/stat metadata and bounded counts!

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findCliBinary } from "../../cli-subscription-providers.js";
import { openReadOnlyDb } from "../../fleet/contracts.js";
import { isBinaryOnPath } from "./codex.js";

function existsSyncSafe(targetPath) {
  if (!targetPath || typeof targetPath !== "string") return false;
  try {
    return fs.existsSync(targetPath);
  } catch {
    return false;
  }
}

function isDirSyncSafe(targetPath) {
  if (!targetPath || typeof targetPath !== "string") return false;
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function readDirBounded(dirPath, maxEntries = 2000) {
  if (!dirPath) return [];
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries.length > maxEntries ? entries.slice(0, maxEntries) : entries;
  } catch {
    return [];
  }
}

function countFilesBounded(rootDir, { predicate, maxDepth = 3, maxVisited = 2000 } = {}) {
  let count = 0;
  let visited = 0;
  const walk = (dir, depth) => {
    if (depth > maxDepth || visited >= maxVisited) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= maxVisited) return;
      visited += 1;
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && (!predicate || predicate(entry.name))) {
        count += 1;
      }
    }
  };
  if (isDirSyncSafe(rootDir)) walk(rootDir, 0);
  return count;
}

function readArrayLengthSafe(jsonPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

async function querySqliteCount(dbPath, sql) {
  if (!existsSyncSafe(dbPath)) return null;
  const db = await openReadOnlyDb(dbPath);
  if (!db) return null;
  try {
    const row = db.prepare(sql).get();
    const val = Number(row?.cnt ?? Object.values(row ?? {})[0] ?? 0);
    return Number.isFinite(val) ? val : 0;
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

function checkBin(name, { isBinaryAvailable, env, homeDir }) {
  if (typeof isBinaryAvailable === "function") return Boolean(isBinaryAvailable(name));
  return Boolean(findCliBinary(name, { env, homeDir }) || isBinaryOnPath(name, env?.PATH ?? ""));
}

async function discoverPaseo({ paseoHome, binCheck, maxScanEntries }) {
  const dirExists = isDirSyncSafe(paseoHome);
  const binPresent = binCheck("paseo");
  const installed = dirExists || binPresent;
  const authenticated = dirExists && (
    existsSyncSafe(path.join(paseoHome, "daemon-keypair.json"))
    || existsSyncSafe(path.join(paseoHome, "config.json"))
    || isDirSyncSafe(path.join(paseoHome, "agents"))
  );
  const sessionCount = dirExists
    ? countFilesBounded(path.join(paseoHome, "agents"), {
        predicate: (name) => name.endsWith(".json"),
        maxDepth: 2,
        maxVisited: maxScanEntries
      })
    : 0;
  const workspaceCount = dirExists
    ? (readArrayLengthSafe(path.join(paseoHome, "projects", "workspaces.json"))
      || readArrayLengthSafe(path.join(paseoHome, "projects", "projects.json")))
    : 0;

  return {
    id: "paseo",
    name: "Paseo",
    installed,
    authenticated,
    sessionCount,
    workspaceCount,
    path: paseoHome
  };
}

async function discoverCodex({ codexHome, env, homeDir, binCheck, maxScanEntries }) {
  const dirExists = isDirSyncSafe(codexHome);
  const binPresent = binCheck("codex");
  const installed = dirExists || binPresent;
  const authenticated = Boolean(
    (dirExists && (
      existsSyncSafe(path.join(codexHome, "auth.json"))
      || existsSyncSafe(path.join(codexHome, "config.toml"))
    ))
    || isDirSyncSafe(path.join(homeDir, ".ccodex"))
    || (typeof env?.OPENAI_API_KEY === "string" && env.OPENAI_API_KEY.trim().length > 0)
  );

  let sessionCount = 0;
  let workspaceCount = 0;
  if (dirExists) {
    const dbPath = path.join(codexHome, "state_5.sqlite");
    const dbSessions = await querySqliteCount(dbPath, "SELECT COUNT(*) AS cnt FROM threads");
    if (dbSessions !== null) {
      sessionCount = dbSessions;
      const dbWs = await querySqliteCount(dbPath, "SELECT COUNT(DISTINCT cwd) AS cnt FROM threads WHERE cwd IS NOT NULL AND cwd != ''");
      workspaceCount = dbWs ?? 0;
    } else {
      sessionCount = countFilesBounded(path.join(codexHome, "sessions"), {
        predicate: (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"),
        maxDepth: 4,
        maxVisited: maxScanEntries
      });
    }
  }

  return {
    id: "codex",
    name: "Codex",
    installed,
    authenticated,
    sessionCount,
    workspaceCount,
    path: codexHome
  };
}

async function discoverClaude({ claudeHome, env, binCheck, maxScanEntries }) {
  const dirExists = isDirSyncSafe(claudeHome);
  const binPresent = binCheck("claude");
  const installed = dirExists || binPresent;

  let workspaceCount = 0;
  let sessionCount = 0;
  if (dirExists) {
    const projDir = path.join(claudeHome, "projects");
    const projDirs = readDirBounded(projDir, maxScanEntries).filter((e) => e.isDirectory() && !e.name.startsWith("."));
    workspaceCount = projDirs.length;
    let remaining = maxScanEntries;
    for (const d of projDirs) {
      if (remaining <= 0) break;
      const files = readDirBounded(path.join(projDir, d.name), remaining);
      remaining -= files.length;
      for (const f of files) {
        if (f.isFile() && f.name.endsWith(".jsonl")) sessionCount += 1;
      }
    }
  }

  const authenticated = Boolean(
    (dirExists && (
      existsSyncSafe(path.join(claudeHome, ".credentials.json"))
      || existsSyncSafe(path.join(claudeHome, "credentials.json"))
      || existsSyncSafe(path.join(claudeHome, "settings.json"))
      || sessionCount > 0
    ))
    || (typeof env?.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY.trim().length > 0)
  );

  return {
    id: "claude",
    name: "Claude Code",
    installed,
    authenticated,
    sessionCount,
    workspaceCount,
    path: claudeHome
  };
}

async function discoverConductor({ conductorDir, conductorWorkspacesDir, conductorDb, maxScanEntries }) {
  const dirExists = isDirSyncSafe(conductorDir);
  const wsDirExists = isDirSyncSafe(conductorWorkspacesDir);
  const dbExists = existsSyncSafe(conductorDb);
  const appExists = process.platform === "darwin" && existsSyncSafe("/Applications/Conductor.app");
  const installed = dirExists || wsDirExists || dbExists || appExists;

  let sessionCount = 0;
  let workspaceCount = 0;

  if (dbExists) {
    const dbSessions = await querySqliteCount(conductorDb, "SELECT COUNT(*) AS cnt FROM sessions");
    const dbWs = await querySqliteCount(conductorDb, "SELECT COUNT(*) AS cnt FROM workspaces");
    if (dbSessions !== null) sessionCount = dbSessions;
    if (dbWs !== null) workspaceCount = dbWs;
  }

  if (workspaceCount === 0 && wsDirExists) {
    const top = readDirBounded(conductorWorkspacesDir, 200).filter((e) => e.isDirectory() && !e.name.startsWith("."));
    for (const t of top) {
      const tp = path.join(conductorWorkspacesDir, t.name);
      if (existsSyncSafe(path.join(tp, ".git")) || existsSyncSafe(path.join(tp, ".conductor"))) {
        workspaceCount += 1;
      } else {
        const subs = readDirBounded(tp, 100).filter((e) => e.isDirectory() && !e.name.startsWith("."));
        workspaceCount += subs.length;
      }
    }
  }

  if (sessionCount === 0 && dirExists) {
    sessionCount = countFilesBounded(path.join(conductorDir, "sessions"), {
      predicate: (name) => name.endsWith(".json"),
      maxDepth: 2,
      maxVisited: maxScanEntries
    });
    if (sessionCount === 0 && workspaceCount > 0) sessionCount = workspaceCount;
  }

  const authenticated = Boolean(dbExists || sessionCount > 0 || workspaceCount > 0);
  const displayPath = dirExists ? conductorDir : (wsDirExists ? conductorWorkspacesDir : (dbExists ? conductorDb : conductorDir));

  return {
    id: "conductor",
    name: "Conductor",
    installed,
    authenticated,
    sessionCount,
    workspaceCount,
    path: displayPath
  };
}

async function discoverAntigravity({ antigravityDir, homeDir, binCheck, maxScanEntries }) {
  const cliRoot = antigravityDir;
  const ideRoot = path.join(homeDir, ".gemini", "antigravity");
  const cliExists = isDirSyncSafe(cliRoot);
  const ideExists = cliRoot !== ideRoot && isDirSyncSafe(ideRoot);
  const activeRoot = cliExists ? cliRoot : (ideExists ? ideRoot : cliRoot);
  const binPresent = binCheck("agy") || binCheck("antigravity");
  const installed = cliExists || ideExists || binPresent;

  const dbPath = activeRoot ? path.join(activeRoot, "conversation_summaries.db") : null;
  const dbExists = existsSyncSafe(dbPath);

  let sessionCount = 0;
  let workspaceCount = 0;

  if (dbExists) {
    const dbSessions = await querySqliteCount(dbPath, "SELECT COUNT(*) AS cnt FROM conversation_summaries");
    if (dbSessions !== null) sessionCount = dbSessions;
    const dbWs = await querySqliteCount(
      dbPath,
      "SELECT COUNT(DISTINCT workspace_uris) AS cnt FROM conversation_summaries WHERE workspace_uris IS NOT NULL AND workspace_uris != '' AND workspace_uris != '[]'"
    );
    if (dbWs !== null) workspaceCount = dbWs;
  } else if (activeRoot && isDirSyncSafe(activeRoot)) {
    const brainDir = isDirSyncSafe(path.join(activeRoot, "brain"))
      ? path.join(activeRoot, "brain")
      : activeRoot;
    try {
      const names = fs.readdirSync(brainDir);
      sessionCount = Math.min(names.length, maxScanEntries);
    } catch {
      sessionCount = 0;
    }
  }

  const authenticated = Boolean(
    (activeRoot && (
      existsSyncSafe(path.join(activeRoot, "antigravity-oauth-token"))
      || dbExists
      || sessionCount > 0
    ))
  );

  return {
    id: "antigravity",
    name: "Antigravity",
    installed,
    authenticated,
    sessionCount,
    workspaceCount,
    path: activeRoot
  };
}

async function discoverOpencode({ opencodeDir, homeDir, binCheck, maxScanEntries }) {
  const primaryRoot = opencodeDir;
  const altRoot = path.join(homeDir, ".opencode");
  const primaryExists = isDirSyncSafe(primaryRoot);
  const altExists = primaryRoot !== altRoot && isDirSyncSafe(altRoot);
  const activeRoot = primaryExists ? primaryRoot : (altExists ? altRoot : primaryRoot);
  const binPresent = binCheck("opencode");
  const installed = primaryExists || altExists || binPresent;

  let sessionCount = 0;
  let workspaceCount = 0;
  let dbFound = false;

  if (activeRoot && isDirSyncSafe(activeRoot)) {
    for (const dbName of ["opencode.db", path.join("storage", "opencode.db"), "data.db"]) {
      const dbPath = path.join(activeRoot, dbName);
      if (!existsSyncSafe(dbPath)) continue;
      dbFound = true;
      const cnt = (await querySqliteCount(dbPath, "SELECT COUNT(*) AS cnt FROM session"))
        ?? (await querySqliteCount(dbPath, "SELECT COUNT(*) AS cnt FROM sessions"));
      if (cnt !== null) sessionCount = cnt;
      const wsCnt = (await querySqliteCount(dbPath, "SELECT COUNT(DISTINCT directory) AS cnt FROM session WHERE directory IS NOT NULL AND directory != ''"))
        ?? (await querySqliteCount(dbPath, "SELECT COUNT(*) AS cnt FROM project"));
      if (wsCnt !== null) workspaceCount = wsCnt;
      break;
    }

    if (sessionCount === 0) {
      const storageSessions = countFilesBounded(path.join(activeRoot, "storage", "session"), {
        predicate: (name) => name.endsWith(".json"),
        maxDepth: 3,
        maxVisited: maxScanEntries
      });
      const flatSessions = countFilesBounded(path.join(activeRoot, "sessions"), {
        predicate: (name) => name.endsWith(".json") && name !== "messages.json",
        maxDepth: 3,
        maxVisited: maxScanEntries
      });
      sessionCount = storageSessions + flatSessions;
    }
    if (workspaceCount === 0) {
      workspaceCount = countFilesBounded(path.join(activeRoot, "storage", "project"), {
        predicate: (name) => name.endsWith(".json"),
        maxDepth: 2,
        maxVisited: maxScanEntries
      });
    }
  }

  const authenticated = Boolean(
    activeRoot && (
      existsSyncSafe(path.join(activeRoot, "auth.json"))
      || dbFound
      || sessionCount > 0
    )
  );

  return {
    id: "opencode",
    name: "OpenCode",
    installed,
    authenticated,
    sessionCount,
    workspaceCount,
    path: activeRoot
  };
}

async function discoverCursor({ cursorDir, cursorAppSupportDir, binCheck, maxScanEntries }) {
  const dirExists = isDirSyncSafe(cursorDir);
  const appSupportExists = isDirSyncSafe(cursorAppSupportDir);
  const activeRoot = dirExists ? cursorDir : (appSupportExists ? cursorAppSupportDir : cursorDir);
  const binPresent = binCheck("cursor") || binCheck("cursor-agent");
  const installed = dirExists || appSupportExists || binPresent;

  let sessionCount = 0;
  let workspaceCount = 0;

  if (dirExists) {
    const chatsCount = countFilesBounded(path.join(cursorDir, "chats"), {
      predicate: (name) => name.endsWith(".json") || name.endsWith(".jsonl") || name.endsWith(".db"),
      maxDepth: 3,
      maxVisited: maxScanEntries
    });
    const projDir = path.join(cursorDir, "projects");
    const projDirs = readDirBounded(projDir, maxScanEntries).filter((e) => e.isDirectory() && !e.name.startsWith("."));
    workspaceCount = projDirs.length;
    const projSessions = countFilesBounded(projDir, {
      predicate: (name) => name.endsWith(".jsonl") || name.endsWith(".json"),
      maxDepth: 3,
      maxVisited: maxScanEntries
    });
    sessionCount = chatsCount + projSessions;
  }

  if (workspaceCount === 0 && appSupportExists) {
    const wsStorage = path.join(cursorAppSupportDir, "User", "workspaceStorage");
    workspaceCount = readDirBounded(wsStorage, maxScanEntries).filter((e) => e.isDirectory() && !e.name.startsWith(".")).length;
  }

  const authenticated = Boolean(
    (dirExists && (
      existsSyncSafe(path.join(cursorDir, "cli-config.json"))
      || existsSyncSafe(path.join(cursorDir, "auth.json"))
      || sessionCount > 0
    ))
    || (appSupportExists && (
      existsSyncSafe(path.join(cursorAppSupportDir, "User", "globalStorage", "state.vscdb"))
      || existsSyncSafe(path.join(cursorAppSupportDir, "User", "globalStorage", "storage.json"))
      || workspaceCount > 0
    ))
  );

  return {
    id: "cursor",
    name: "Cursor",
    installed,
    authenticated,
    sessionCount,
    workspaceCount,
    path: activeRoot
  };
}

function sanitizeRemoteNodes(nodeRegistry, explicitRemoteNodes) {
  if (Array.isArray(explicitRemoteNodes)) {
    return explicitRemoteNodes.map((n) => ({
      nodeId: String(n?.nodeId ?? ""),
      name: String(n?.name ?? n?.nodeId ?? "Remote Node"),
      status: String(n?.status ?? "unknown"),
      platform: n?.platform ?? null,
      capabilities: Array.isArray(n?.capabilities)
        ? n.capabilities.map((c) => (typeof c === "string" ? c : c?.id)).filter(Boolean)
        : [],
      lastSeenAt: n?.lastSeenAt ?? null
    })).filter((n) => n.nodeId);
  }
  if (!nodeRegistry) return [];

  const byId = new Map();
  try {
    for (const entry of nodeRegistry.list?.() ?? []) {
      if (!entry?.nodeId) continue;
      byId.set(entry.nodeId, {
        nodeId: entry.nodeId,
        name: entry.name ?? entry.nodeId,
        status: entry.status ?? "unknown",
        platform: entry.platform ?? null,
        capabilities: Array.isArray(entry.capabilities)
          ? entry.capabilities.map((c) => (typeof c === "string" ? c : c?.id)).filter(Boolean)
          : [],
        lastSeenAt: entry.lastSeenAt ?? null
      });
    }
    for (const enr of nodeRegistry.listEnrollments?.() ?? []) {
      if (!enr?.nodeId || byId.has(enr.nodeId)) continue;
      byId.set(enr.nodeId, {
        nodeId: enr.nodeId,
        name: enr.name ?? enr.nodeId,
        status: "offline",
        platform: enr.platform ?? null,
        capabilities: Array.isArray(enr.capabilities)
          ? enr.capabilities.map((c) => (typeof c === "string" ? c : c?.id)).filter(Boolean)
          : [],
        lastSeenAt: null
      });
    }
  } catch { /* non-fatal */ }

  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function discoverCodingHarnesses({
  roots = {},
  env = process.env,
  homeDir = os.homedir(),
  nodeRegistry = null,
  remoteNodes = null,
  isBinaryAvailable = null,
  maxScanEntries = 2000
} = {}) {
  const paseoHome = roots.paseoHome ?? (env?.PASEO_HOME || path.join(homeDir, ".paseo"));
  const codexHome = roots.codexHome ?? (env?.CODEX_HOME || path.join(homeDir, ".codex"));
  const claudeHome = roots.claudeHome ?? (env?.CLAUDE_CONFIG_DIR || path.join(homeDir, ".claude"));
  const conductorDir = roots.conductorDir ?? (env?.CONDUCTOR_HOME || path.join(homeDir, ".conductor"));
  const conductorWorkspacesDir = roots.conductorWorkspacesDir
    ?? (roots.conductorDir ? path.join(roots.conductorDir, "workspaces") : (env?.CONDUCTOR_WORKSPACES_DIR || path.join(homeDir, "conductor", "workspaces")));
  const conductorDb = roots.conductorDb
    ?? (roots.conductorDir
      ? path.join(roots.conductorDir, "conductor.db")
      : (env?.CONDUCTOR_DB || path.join(homeDir, "Library", "Application Support", "com.conductor.app", "conductor.db")));
  const antigravityDir = roots.antigravityDir ?? (env?.ANTIGRAVITY_HOME || path.join(homeDir, ".gemini", "antigravity-cli"));
  const opencodeDir = roots.opencodeDir ?? (env?.OPENCODE_HOME || path.join(homeDir, ".local", "share", "opencode"));
  const cursorDir = roots.cursorDir ?? (env?.CURSOR_HOME || path.join(homeDir, ".cursor"));
  const cursorAppSupportDir = roots.cursorAppSupportDir ?? path.join(homeDir, "Library", "Application Support", "Cursor");

  const binCheck = (name) => checkBin(name, { isBinaryAvailable, env, homeDir });

  const [paseo, codex, claude, conductor, antigravity, opencode, cursor] = await Promise.all([
    discoverPaseo({ paseoHome, binCheck, maxScanEntries }),
    discoverCodex({ codexHome, env, homeDir, binCheck, maxScanEntries }),
    discoverClaude({ claudeHome, env, binCheck, maxScanEntries }),
    discoverConductor({ conductorDir, conductorWorkspacesDir, conductorDb, maxScanEntries }),
    discoverAntigravity({ antigravityDir, homeDir, binCheck, maxScanEntries }),
    discoverOpencode({ opencodeDir, homeDir, binCheck, maxScanEntries }),
    discoverCursor({ cursorDir, cursorAppSupportDir, binCheck, maxScanEntries })
  ]);

  const providers = [
    {
      id: "claude-cli",
      name: "Claude CLI",
      ready: Boolean(binCheck("claude") && (isDirSyncSafe(claudeHome) || claude.authenticated))
    },
    {
      id: "codex-cli",
      name: "Codex CLI",
      ready: Boolean(binCheck("codex") && codex.authenticated)
    },
    {
      id: "local",
      name: "Ollama / Local",
      ready: Boolean(
        binCheck("ollama")
        || (typeof env?.OPENAGI_LOCAL_MODEL === "string" && env.OPENAGI_LOCAL_MODEL.trim().length > 0)
        || (typeof env?.OPENAGI_LOCAL_BASE_URL === "string" && env.OPENAGI_LOCAL_BASE_URL.trim().length > 0)
        || (typeof env?.OLLAMA_HOST === "string" && env.OLLAMA_HOST.trim().length > 0)
      )
    }
  ];

  return {
    ok: true,
    harnesses: [paseo, codex, claude, conductor, antigravity, opencode, cursor],
    providers,
    remoteNodes: sanitizeRemoteNodes(nodeRegistry, remoteNodes),
    discoveredAt: new Date().toISOString()
  };
}
