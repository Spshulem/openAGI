// One file an agent linked in its chat, read from the computer that chat runs
// on, so the owner's Mac can open a report that lives on the fleet computer
// (for example `[Open the teardown](/home/dev/.../index.html)`).
//
// Only files inside the chat's own workspace (its cwd, worktree, or project
// root) or Paseo's attachment folder are served. Nothing here lists or
// searches the disk, symlinks are resolved before the containment check,
// credential files and VCS/secret folders are refused, and one file is capped
// so it fits a single node result.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const THREAD_FILE_MAX_BYTES = 8 * 1024 * 1024;

const MIME_TYPES = Object.freeze({
  ".html": "text/html", ".htm": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
  ".json": "application/json", ".md": "text/markdown", ".markdown": "text/markdown", ".txt": "text/plain",
  ".csv": "text/csv", ".vtt": "text/vtt", ".srt": "text/plain", ".log": "text/plain", ".xml": "application/xml",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".heic": "image/heic", ".pdf": "application/pdf", ".zip": "application/zip",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav",
  ".m4a": "audio/mp4", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf"
});

// Folders that hold credentials or repository internals, anywhere in the path.
const BLOCKED_DIRS = new Set([".git", ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config", ".openagi", ".claude", ".codex"]);
// File names that are credentials whatever folder they are in.
const BLOCKED_FILE = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|keystore|jks))$/i;

export function threadFileMimeType(filePath) {
  return MIME_TYPES[path.extname(String(filePath ?? "")).toLowerCase()] ?? "application/octet-stream";
}

function cleanRoot(value, home) {
  if (typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim();
  const expanded = raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
  if (!path.isAbsolute(expanded)) return null;
  const normalized = path.resolve(expanded);
  // A cwd of "/" or the home folder itself would expose the whole disk.
  if (normalized === path.parse(normalized).root || normalized === path.resolve(home)) return null;
  return normalized;
}

function codingChatForThread(codingStore, threadKey) {
  const key = String(threadKey ?? "").trim();
  if (key.startsWith("coding:")) return codingStore?.getChat?.(key.slice("coding:".length).trim()) ?? null;
  if (key.startsWith("paseo:")) {
    const rest = key.slice("paseo:".length);
    const dot = rest.indexOf(".");
    const agentId = dot > 0 ? rest.slice(dot + 1) : "";
    if (!agentId) return null;
    const chats = codingStore?.listAllChats?.({ includeArchived: true })
      ?? codingStore?.listChats?.({ includeArchived: true, limit: 1000 }) ?? [];
    return chats.find((chat) => chat?.metadata?.paseoAgentId === agentId
      || String(chat?.executionBinding?.externalRef ?? "").endsWith(`.${agentId}`)) ?? null;
  }
  return null;
}

// The folders one thread may serve files from.
export function threadFileRoots({ codingStore, threadKey, threadCwd = null, home = os.homedir() } = {}) {
  const roots = [];
  const add = (value) => {
    const root = cleanRoot(value, home);
    if (root && !roots.includes(root)) roots.push(root);
  };
  add(threadCwd);
  const chat = codingChatForThread(codingStore, threadKey);
  if (chat) {
    add(chat.metadata?.cwd);
    add(chat.executionBinding?.cwd);
    const workspace = chat.workspaceId ? codingStore?.workspaces?.get?.(chat.workspaceId) : null;
    add(workspace?.cwd);
    add(workspace?.worktreeRoot);
    add(workspace?.path);
    const project = chat.projectId ? codingStore?.projects?.get?.(chat.projectId) : null;
    add(project?.rootPath);
  }
  if (roots.length || chat) add(path.join(home, ".paseo", "paseo-attachments"));
  return roots;
}

function fail(status, detail) {
  return { ok: false, status, detail };
}

export function readThreadFile({ roots = [], requestedPath, home = os.homedir(), maxBytes = THREAD_FILE_MAX_BYTES } = {}) {
  const raw = typeof requestedPath === "string" ? requestedPath.trim() : "";
  if (!raw || raw.length > 4096 || raw.includes("\0")) return fail("invalid", "Name one file path.");
  let expanded = raw;
  if (/^file:\/\//i.test(expanded)) {
    try { expanded = new URL(expanded).pathname; expanded = decodeURIComponent(expanded); } catch { return fail("invalid", "That file link is malformed."); }
  }
  if (expanded.startsWith("~/")) expanded = path.join(home, expanded.slice(2));
  if (!path.isAbsolute(expanded)) return fail("invalid", "Give the file's full path.");
  if (!roots.length) return fail("forbidden", "This chat has no workspace folder on this computer to open files from.");

  let real;
  try { real = fs.realpathSync(expanded); } catch { return fail("not-found", `${path.basename(expanded)} is not on this computer.`); }
  const realRoots = roots.map((root) => { try { return fs.realpathSync(root); } catch { return null; } }).filter(Boolean);
  const root = realRoots.find((r) => real === r || real.startsWith(r + path.sep));
  if (!root || real === root) return fail("forbidden", `${path.basename(expanded)} is outside this chat's workspace.`);
  const segments = path.relative(root, real).split(path.sep);
  if (segments.slice(0, -1).some((s) => BLOCKED_DIRS.has(s.toLowerCase())) || BLOCKED_FILE.test(segments.at(-1))) {
    return fail("forbidden", `${path.basename(real)} may hold credentials, so it is not sent off this computer.`);
  }
  let stat;
  try { stat = fs.statSync(real); } catch { return fail("not-found", `${path.basename(real)} is not on this computer.`); }
  if (!stat.isFile()) return fail("invalid", `${path.basename(real)} is not a file.`);
  if (stat.size > maxBytes) {
    return { ...fail("too-large", `${path.basename(real)} is ${formatBytes(stat.size)}; files over ${formatBytes(maxBytes)} must be copied from that computer.`), size: stat.size };
  }
  const content = fs.readFileSync(real);
  return {
    ok: true,
    name: path.basename(real),
    path: real,
    size: content.length,
    mimeType: threadFileMimeType(real),
    contentBase64: content.toString("base64")
  };
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

export const THREAD_FILE_HTTP_STATUS = Object.freeze({ invalid: 400, forbidden: 403, "not-found": 404, "too-large": 413, unavailable: 503 });
