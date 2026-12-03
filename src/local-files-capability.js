// A paired computer's explicit, owner-approved file handoff ("local-files").
// The main can ask it about ONE named path the owner chose, and only under
// the roots this computer shares (by default ~/Downloads, ~/Desktop,
// ~/Documents; OPENAGI_HANDOFF_ROOTS overrides, OPENAGI_HANDOFF_FILES=0
// turns it off). Nothing here browses, searches or lists the disk.
//
//   inspect {path}                 what the path is: file or folder, how many
//                                  files and bytes would go, what is skipped,
//                                  and a fingerprint of every file's path,
//                                  size and content
//   pack    {path, expect}         the same walk again, refused unless the bytes
//                                  it packs match the fingerprint the owner
//                                  approved (`expect`); a folder becomes one
//                                  POSIX tar, a file stays itself. Each pack
//                                  gets its own archive handle.
//   read    {archiveId, offset, length}  one chunk (base64) of a packed archive
//   discard {archiveId}            drop that pack once the fleet computer has it
//
// Symlinks are never followed (the path itself is resolved and must stay
// inside a root), dotfiles and dot-folders are skipped, and so is anything
// that is not a regular file.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_HANDOFF_FILE_BYTES, cleanHandoffFileName } from "./fleet/handoff-blobs.js";

export const LOCAL_FILES_CAPABILITY = "local-files";
// What the fleet computer accepts as one handed-off file. The archive a
// folder becomes (tar headers and padding included) must fit it, so a path
// that could never arrive is refused at inspect, before the owner is asked.
export const LOCAL_FILES_MAX_BYTES = MAX_HANDOFF_FILE_BYTES;
export const LOCAL_FILES_MAX_FILES = 5_000;
export const LOCAL_FILES_CHUNK_BYTES = 160 * 1024;
const OUTBOX_KEEP_MS = 24 * 60 * 60_000;

export function sharedRoots(env = process.env, home = os.homedir()) {
  if (["0", "false", "off", "no"].includes(String(env.OPENAGI_HANDOFF_FILES ?? "").toLowerCase())) return [];
  const configured = typeof env.OPENAGI_HANDOFF_ROOTS === "string" && env.OPENAGI_HANDOFF_ROOTS.trim()
    ? env.OPENAGI_HANDOFF_ROOTS.split(path.delimiter).map((p) => p.trim()).filter(Boolean)
    : ["Downloads", "Desktop", "Documents"].map((d) => path.join(home, d));
  return configured.map((p) => (p.startsWith("~/") ? path.join(home, p.slice(2)) : p)).filter((p) => path.isAbsolute(p));
}

function realRoots(roots) {
  return roots.map((root) => { try { return fs.realpathSync(root); } catch { return null; } }).filter(Boolean);
}

// The owner's path, resolved, inside a shared root, or a refusal that says why.
export function resolveSharedPath(rawPath, { roots, home = os.homedir() }) {
  const raw = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!raw) throw new Error("Name the file or folder to hand off.");
  const expanded = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
  if (!path.isAbsolute(expanded)) throw new Error("Give the full path (for example ~/Downloads/Pull).");
  let real;
  try { real = fs.realpathSync(expanded); } catch { throw new Error(`Nothing at ${raw.slice(0, 200)} on this computer.`); }
  const inside = realRoots(roots).find((root) => real === root || real.startsWith(root + path.sep));
  if (!inside) {
    throw new Error(`${raw.slice(0, 200)} is outside the folders this computer shares (${roots.map((r) => homeRelative(r, home)).join(", ") || "none"}).`);
  }
  if (real === inside) throw new Error("Pick a folder or file inside the shared folder, not the shared folder itself.");
  const rel = path.relative(inside, real);
  if (rel.split(path.sep).some((part) => part.startsWith("."))) throw new Error("Hidden files and folders are not handed off.");
  return { real, root: inside };
}

// Every regular, non-hidden file under `real`, without following links.
// A folder also lists its directories (the folder itself first, then each
// non-hidden subfolder, empty or not) in `entries`, in walk order with the
// files, so the archive keeps the approved tree.
export function walkShared(real, { maxFiles = LOCAL_FILES_MAX_FILES, maxBytes = LOCAL_FILES_MAX_BYTES } = {}) {
  const top = fs.lstatSync(real);
  const files = [];
  const entries = [];
  const skipped = { hidden: 0, links: 0, other: 0 };
  let bytes = 0;
  const add = (abs, rel, stat) => {
    const entry = { abs, rel, size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 };
    files.push(entry);
    entries.push(entry);
    bytes += stat.size;
    if (entries.length > maxFiles) throw new Error(`More than ${maxFiles} files and folders; hand off a smaller folder.`);
    if (bytes > maxBytes) throw new Error(`More than ${Math.round(maxBytes / 1024 / 1024)} MB; hand off a smaller folder.`);
  };
  if (top.isFile()) {
    add(real, path.basename(real), top);
    return { kind: "file", name: path.basename(real), files, entries, bytes, skipped };
  }
  if (!top.isDirectory()) throw new Error("Only a regular file or a folder can be handed off.");
  const visit = (dir, relDir, stat) => {
    entries.push({ dir: true, abs: dir, rel: relDir, size: 0, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 });
    if (entries.length > maxFiles) throw new Error(`More than ${maxFiles} files and folders; hand off a smaller folder.`);
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      if (name.startsWith(".")) { skipped.hidden += 1; continue; }
      const abs = path.join(dir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) { skipped.links += 1; continue; }
      if (stat.isDirectory()) { visit(abs, rel, stat); continue; }
      if (!stat.isFile()) { skipped.other += 1; continue; }
      add(abs, rel, stat);
    }
  };
  visit(real, "", top);
  return { kind: "folder", name: path.basename(real), files, entries, bytes, skipped };
}

// --- a minimal POSIX (pax/ustar) tar writer: folders and regular files ---

// A tar member's path: "Pull/" for the folder itself, "Pull/sub/" for a
// subfolder, "Pull/sub/a.md" for a file.
function memberName(prefix, entry) {
  if (!entry.dir) return `${prefix}/${entry.rel}`;
  return entry.rel ? `${prefix}/${entry.rel}/` : `${prefix}/`;
}

function octal(value, width) {
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

function header(name, size, mode, mtime, type = "0") {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write(octal(mode, 8), 100, 8, "ascii");
  h.write(octal(0, 8), 108, 8, "ascii");
  h.write(octal(0, 8), 116, 8, "ascii");
  h.write(octal(size, 12), 124, 12, "ascii");
  h.write(octal(Math.max(0, Math.floor(mtime)), 12), 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii");
  h.write(type, 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return h;
}

function padding(size) {
  const rest = size % 512;
  return rest ? Buffer.alloc(512 - rest, 0) : Buffer.alloc(0);
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return `${len}${body}`;
}

function needsPax(name) {
  return Buffer.byteLength(name) > 100 || /[^\x20-\x7e]/.test(name);
}

function padded(size) {
  return Math.ceil(size / 512) * 512;
}

// The exact size writeTar produces for these entries: what actually has to
// fit the fleet computer's per-file limit.
export function tarArchiveSize(prefix, entries) {
  let size = 1024;
  for (const entry of entries) {
    const name = memberName(prefix, entry);
    if (needsPax(name)) size += 512 + padded(Buffer.byteLength(paxRecord("path", name), "utf8"));
    size += 512 + padded(entry.size);
  }
  return size;
}

// One digest over what goes: the kind, the name, and every file's relative
// path, size and content hash, in walk order. Inspect computes it for the
// owner's approval; pack recomputes it from the very bytes it writes.
export function handoffFingerprint(kind, name, records) {
  const hash = crypto.createHash("sha256");
  hash.update(`${kind}\0${name}\n`);
  for (const r of records) hash.update(`${r.rel}\0${r.size}\0${r.sha256}\n`);
  return hash.digest("hex");
}

function contentRecords(files) {
  return files.map((entry) => {
    if (entry.dir) return { rel: `${entry.rel}/`, size: 0, sha256: "dir" };
    const bytes = fs.readFileSync(entry.abs);
    return { rel: entry.rel, size: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
  });
}

// Writes `entries` ({abs, rel, size, mtimeMs, mode}) under `prefix/` to
// `out`; returns the archive's sha256 and size, and a record (path, size,
// content hash) of each file exactly as it was written.
export function writeTar(out, prefix, entries) {
  const fd = fs.openSync(out, "w", 0o600);
  const hash = crypto.createHash("sha256");
  const records = [];
  let size = 0;
  const put = (buf) => { if (!buf.length) return; fs.writeSync(fd, buf); hash.update(buf); size += buf.length; };
  try {
    for (const entry of entries) {
      const name = memberName(prefix, entry);
      if (needsPax(name)) {
        const pax = Buffer.from(paxRecord("path", name), "utf8");
        put(header("PaxHeader", pax.length, 0o644, entry.mtimeMs / 1000, "x"));
        put(pax);
        put(padding(pax.length));
      }
      const shortName = needsPax(name) ? `pax/${crypto.createHash("sha256").update(name).digest("hex").slice(0, 40)}${entry.dir ? "/" : ""}` : name;
      if (entry.dir) {
        records.push({ rel: `${entry.rel}/`, size: 0, sha256: "dir" });
        put(header(shortName, 0, entry.mode || 0o755, entry.mtimeMs / 1000, "5"));
        continue;
      }
      const bytes = fs.readFileSync(entry.abs);
      if (bytes.length !== entry.size) throw new Error(`${entry.rel} changed while it was being packed; try again.`);
      records.push({ rel: entry.rel, size: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
      put(header(shortName, bytes.length, entry.mode || 0o644, entry.mtimeMs / 1000));
      put(bytes);
      put(padding(bytes.length));
    }
    put(Buffer.alloc(1024, 0));
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hash.digest("hex"), size, records };
}

// The name the archive is uploaded under: the folder's name plus ".tar",
// or the file's own name, within the handoff store's rules (1-160
// characters, no control characters or path, no leading dot). A longer
// name keeps its start and extension and gets a short hash of the full
// name, so the owner approves a handoff that can actually finish, under
// the name it will have.
export function handoffUploadName(kind, name) {
  const suffix = kind === "file" ? "" : ".tar";
  let base = String(name ?? "").normalize("NFC").replace(/[\x00-\x1f\x7f/\\]/g, "_").replace(/^\.+/, "").trim() || "handoff";
  if ((base + suffix).length > 160) {
    const tag = "-" + crypto.createHash("sha256").update(String(name ?? "")).digest("hex").slice(0, 8);
    const ext = kind === "file" ? path.extname(base).slice(0, 16) : "";
    const stem = ext ? base.slice(0, -ext.length) : base;
    base = stem.slice(0, 160 - suffix.length - ext.length - tag.length) + tag + ext;
  }
  return cleanHandoffFileName(base + suffix);
}

// "~/Downloads/Pull" for a path inside the home folder only; any other path
// (a shared root beside it, like /home/owner-shared) stays absolute, so it
// resolves to the same place when it comes back for pack.
export function homeRelative(absolute, home) {
  const value = String(absolute ?? "");
  const base = String(home ?? "").replace(/[\\/]+$/, "");
  if (!base) return value;
  if (value === base) return "~";
  return value.startsWith(base + path.sep) ? `~${value.slice(base.length)}` : value;
}

function tooLarge(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB packed is more than the ${Math.round(LOCAL_FILES_MAX_BYTES / 1024 / 1024)} MB one handoff carries; hand off a smaller folder.`;
}

export function createLocalFilesCapability({ env = process.env, home = os.homedir(), outboxDir, roots = null } = {}) {
  if (!outboxDir) throw new Error("local-files needs an outbox directory.");
  const shared = () => roots ?? sharedRoots(env, home);
  // Archive handles are random per pack, never the content hash: two
  // handoffs of the same unchanged folder each own their copy, so one
  // finishing (and discarding) never pulls the other's bytes away.
  const archivePath = (id) => path.join(outboxDir, `${id}.bin`);
  const metaPath = (id) => path.join(outboxDir, `${id}.json`);
  const prune = () => {
    let names = [];
    try { names = fs.readdirSync(outboxDir); } catch { return; }
    for (const name of names) {
      const p = path.join(outboxDir, name);
      try { if (Date.now() - fs.statSync(p).mtimeMs > OUTBOX_KEEP_MS) fs.rmSync(p, { force: true }); } catch { /* gone */ }
    }
  };
  return {
    async health() {
      const list = shared();
      return { capability: {
        id: LOCAL_FILES_CAPABILITY,
        ready: list.length > 0,
        operations: ["inspect", "pack", "read", "discard"],
        detail: list.length ? `Hands off owner-approved files under ${list.map((r) => homeRelative(r, home)).join(", ")}` : "File handoff is off on this computer"
      } };
    },
    async invoke(operation, payload = {}) {
      if (operation === "inspect") {
        const { real } = resolveSharedPath(payload.path, { roots: shared(), home });
        const walk = walkShared(real);
        const archiveBytes = walk.kind === "file" ? walk.bytes : tarArchiveSize(walk.name, walk.entries);
        if (archiveBytes > LOCAL_FILES_MAX_BYTES) throw new Error(tooLarge(archiveBytes));
        const fingerprint = handoffFingerprint(walk.kind, walk.name, contentRecords(walk.kind === "file" ? walk.files : walk.entries));
        // Checked here, before any approval: an approved handoff must be able to finish.
        const uploadName = handoffUploadName(walk.kind, walk.name);
        return { kind: walk.kind, name: walk.name, uploadName, path: homeRelative(real, home), files: walk.files.length, bytes: walk.bytes, archiveBytes, fingerprint, skipped: walk.skipped };
      }
      if (operation === "pack") {
        const { real } = resolveSharedPath(payload.path, { roots: shared(), home });
        const expect = payload.expect ?? {};
        // Only what the owner approved: its fingerprint is required, and is
        // checked against the bytes actually packed, not a second stat.
        if (typeof expect.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(expect.fingerprint)) {
          throw new Error("Pack needs the approved fingerprint from inspect; approve the handoff again.");
        }
        const walk = walkShared(real);
        if ((Number.isInteger(expect.files) && expect.files !== walk.files.length) || (Number.isInteger(expect.bytes) && expect.bytes !== walk.bytes)) {
          throw new Error(`${walk.name} changed since it was approved (now ${walk.files.length} files, ${walk.bytes} bytes); approve it again.`);
        }
        const archiveBytes = walk.kind === "file" ? walk.bytes : tarArchiveSize(walk.name, walk.entries);
        if (archiveBytes > LOCAL_FILES_MAX_BYTES) throw new Error(tooLarge(archiveBytes));
        fs.mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
        prune();
        const id = crypto.randomBytes(32).toString("hex");
        const tmp = path.join(outboxDir, `pack-${id}.tmp`);
        let sha256;
        let size;
        let name;
        let mimeType;
        let records;
        try {
          if (walk.kind === "file") {
            const bytes = fs.readFileSync(real);
            fs.writeFileSync(tmp, bytes, { mode: 0o600 });
            sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
            size = bytes.length;
            records = [{ rel: walk.files[0].rel, size, sha256 }];
            name = handoffUploadName("file", walk.name);
            mimeType = "application/octet-stream";
          } else {
            ({ sha256, size, records } = writeTar(tmp, walk.name, walk.entries));
            name = handoffUploadName("folder", walk.name);
            mimeType = "application/x-tar";
          }
          if (handoffFingerprint(walk.kind, walk.name, records) !== expect.fingerprint) {
            throw new Error(`${walk.name} changed since it was approved (its contents differ); approve it again.`);
          }
          if (size > LOCAL_FILES_MAX_BYTES) throw new Error(tooLarge(size));
          fs.renameSync(tmp, archivePath(id));
        } catch (error) {
          fs.rmSync(tmp, { force: true });
          throw error;
        }
        fs.writeFileSync(metaPath(id), JSON.stringify({ name, size, sha256 }), { mode: 0o600 });
        return { archiveId: id, sha256, name, mimeType, size, files: walk.files.length, bytes: walk.bytes, kind: walk.kind, skipped: walk.skipped };
      }
      if (operation === "read") {
        const id = String(payload.archiveId ?? "");
        if (!/^[0-9a-f]{64}$/.test(id) || !fs.existsSync(archivePath(id))) throw new Error("That packed handoff is gone; pack it again.");
        const offset = Number(payload.offset);
        const length = Math.min(Number(payload.length) || LOCAL_FILES_CHUNK_BYTES, LOCAL_FILES_CHUNK_BYTES);
        const total = fs.statSync(archivePath(id)).size;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > total) throw new Error("Bad offset.");
        const fd = fs.openSync(archivePath(id), "r");
        try {
          const buf = Buffer.alloc(Math.min(length, total - offset));
          fs.readSync(fd, buf, 0, buf.length, offset);
          return { archiveId: id, offset, size: total, data: buf.toString("base64") };
        } finally { fs.closeSync(fd); }
      }
      if (operation === "discard") {
        const id = String(payload.archiveId ?? "");
        if (/^[0-9a-f]{64}$/.test(id)) { fs.rmSync(archivePath(id), { force: true }); fs.rmSync(metaPath(id), { force: true }); }
        return { discarded: true };
      }
      throw new Error(`Unsupported local-files operation: ${String(operation).slice(0, 40)}`);
    }
  };
}
