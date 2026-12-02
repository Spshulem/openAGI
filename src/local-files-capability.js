// A paired computer's explicit, owner-approved file handoff ("local-files").
// The main can ask it about ONE named path the owner chose, and only under
// the roots this computer shares (by default ~/Downloads, ~/Desktop,
// ~/Documents; OPENAGI_HANDOFF_ROOTS overrides, OPENAGI_HANDOFF_FILES=0
// turns it off). Nothing here browses, searches or lists the disk.
//
//   inspect {path}                 what the path is: file or folder, how many
//                                  files and bytes would go, what is skipped
//   pack    {path, expect}         the same walk again, refused if it changed
//                                  since the owner approved `expect`; a folder
//                                  becomes one POSIX tar, a file stays itself
//   read    {archiveId, offset, length}  one chunk (base64) of a packed archive
//   discard {archiveId}            drop it once the fleet computer has it
//
// Symlinks are never followed (the path itself is resolved and must stay
// inside a root), dotfiles and dot-folders are skipped, and so is anything
// that is not a regular file.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LOCAL_FILES_CAPABILITY = "local-files";
export const LOCAL_FILES_MAX_BYTES = 200 * 1024 * 1024;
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
    throw new Error(`${raw.slice(0, 200)} is outside the folders this computer shares (${roots.map((r) => r.replace(home, "~")).join(", ") || "none"}).`);
  }
  if (real === inside) throw new Error("Pick a folder or file inside the shared folder, not the shared folder itself.");
  const rel = path.relative(inside, real);
  if (rel.split(path.sep).some((part) => part.startsWith("."))) throw new Error("Hidden files and folders are not handed off.");
  return { real, root: inside };
}

// Every regular, non-hidden file under `real`, without following links.
export function walkShared(real, { maxFiles = LOCAL_FILES_MAX_FILES, maxBytes = LOCAL_FILES_MAX_BYTES } = {}) {
  const top = fs.lstatSync(real);
  const files = [];
  const skipped = { hidden: 0, links: 0, other: 0 };
  let bytes = 0;
  const add = (abs, rel, stat) => {
    files.push({ abs, rel, size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 });
    bytes += stat.size;
    if (files.length > maxFiles) throw new Error(`More than ${maxFiles} files; hand off a smaller folder.`);
    if (bytes > maxBytes) throw new Error(`More than ${Math.round(maxBytes / 1024 / 1024)} MB; hand off a smaller folder.`);
  };
  if (top.isFile()) {
    add(real, path.basename(real), top);
    return { kind: "file", name: path.basename(real), files, bytes, skipped };
  }
  if (!top.isDirectory()) throw new Error("Only a regular file or a folder can be handed off.");
  const visit = (dir, relDir) => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      if (name.startsWith(".")) { skipped.hidden += 1; continue; }
      const abs = path.join(dir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) { skipped.links += 1; continue; }
      if (stat.isDirectory()) { visit(abs, rel); continue; }
      if (!stat.isFile()) { skipped.other += 1; continue; }
      add(abs, rel, stat);
    }
  };
  visit(real, "");
  return { kind: "folder", name: path.basename(real), files, bytes, skipped };
}

// --- a minimal POSIX (pax/ustar) tar writer: regular files only ----------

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

// Writes `entries` ({abs, rel, size, mtimeMs, mode}) under `prefix/` to
// `out`; returns the archive's sha256 and size.
export function writeTar(out, prefix, entries) {
  const fd = fs.openSync(out, "w", 0o600);
  const hash = crypto.createHash("sha256");
  let size = 0;
  const put = (buf) => { if (!buf.length) return; fs.writeSync(fd, buf); hash.update(buf); size += buf.length; };
  try {
    for (const entry of entries) {
      const name = `${prefix}/${entry.rel}`;
      if (Buffer.byteLength(name) > 100 || /[^\x20-\x7e]/.test(name)) {
        const pax = Buffer.from(paxRecord("path", name), "utf8");
        put(header("PaxHeader", pax.length, 0o644, entry.mtimeMs / 1000, "x"));
        put(pax);
        put(padding(pax.length));
      }
      const shortName = Buffer.byteLength(name) > 100 || /[^\x20-\x7e]/.test(name) ? `pax/${crypto.createHash("sha256").update(name).digest("hex").slice(0, 40)}` : name;
      const bytes = fs.readFileSync(entry.abs);
      if (bytes.length !== entry.size) throw new Error(`${entry.rel} changed while it was being packed; try again.`);
      put(header(shortName, bytes.length, entry.mode || 0o644, entry.mtimeMs / 1000));
      put(bytes);
      put(padding(bytes.length));
    }
    put(Buffer.alloc(1024, 0));
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hash.digest("hex"), size };
}

export function createLocalFilesCapability({ env = process.env, home = os.homedir(), outboxDir, roots = null } = {}) {
  if (!outboxDir) throw new Error("local-files needs an outbox directory.");
  const shared = () => roots ?? sharedRoots(env, home);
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
        detail: list.length ? `Hands off owner-approved files under ${list.map((r) => r.replace(home, "~")).join(", ")}` : "File handoff is off on this computer"
      } };
    },
    async invoke(operation, payload = {}) {
      if (operation === "inspect") {
        const { real } = resolveSharedPath(payload.path, { roots: shared(), home });
        const walk = walkShared(real);
        return { kind: walk.kind, name: walk.name, path: real.replace(home, "~"), files: walk.files.length, bytes: walk.bytes, skipped: walk.skipped };
      }
      if (operation === "pack") {
        const { real } = resolveSharedPath(payload.path, { roots: shared(), home });
        const walk = walkShared(real);
        const expect = payload.expect ?? {};
        if (Number.isInteger(expect.files) && Number.isInteger(expect.bytes)
          && (expect.files !== walk.files.length || expect.bytes !== walk.bytes)) {
          throw new Error(`${walk.name} changed since it was approved (now ${walk.files.length} files, ${walk.bytes} bytes); approve it again.`);
        }
        fs.mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
        prune();
        const tmp = path.join(outboxDir, `pack-${crypto.randomUUID()}.tmp`);
        let id;
        let size;
        let name;
        let mimeType;
        if (walk.kind === "file") {
          const bytes = fs.readFileSync(real);
          fs.writeFileSync(tmp, bytes, { mode: 0o600 });
          id = crypto.createHash("sha256").update(bytes).digest("hex");
          size = bytes.length;
          name = walk.name;
          mimeType = "application/octet-stream";
        } else {
          ({ sha256: id, size } = writeTar(tmp, walk.name, walk.files));
          name = `${walk.name}.tar`;
          mimeType = "application/x-tar";
        }
        fs.renameSync(tmp, archivePath(id));
        fs.writeFileSync(metaPath(id), JSON.stringify({ name, size }), { mode: 0o600 });
        return { archiveId: id, name, mimeType, size, files: walk.files.length, bytes: walk.bytes, kind: walk.kind, skipped: walk.skipped };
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
