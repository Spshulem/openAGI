import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DIR_MODE, FILE_MODE, ensureDir, readJsonFile, writeJsonAtomic } from "./file-utils.js";

export const MEDIA_ID_RE = /^med_[a-f0-9]{16,32}$/;

const MIME_TO_EXT = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif"
});

const EXT_TO_MIME = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
});

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  "keychains",
  "secrets",
  "credentials"
]);

const SENSITIVE_BASENAMES = new Set([
  ".env",
  "shadow",
  "passwd",
  "sudoers",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "secrets",
  "credentials"
]);

function normalizeMimeType(value) {
  if (typeof value !== "string") return null;
  const clean = value.split(";")[0].trim().toLowerCase();
  if (clean === "image/jpg") return "image/jpeg";
  return Object.hasOwn(MIME_TO_EXT, clean) ? clean : null;
}

export function detectImageMimeType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 3) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a or GIF89a
  if (
    buffer.length >= 6
    && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38
    && (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61
  ) {
    return "image/gif";
  }
  // WEBP: RIFF....WEBP
  if (
    buffer.length >= 12
    && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function isSensitivePath(targetPath) {
  const normalized = String(targetPath ?? "").replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  if (
    lower === "/etc/shadow"
    || lower === "/etc/passwd"
    || lower === "/etc/sudoers"
    || lower.startsWith("/etc/shadow/")
    || lower.startsWith("/etc/passwd/")
    || lower.startsWith("/proc/")
    || lower.startsWith("/sys/")
  ) {
    return true;
  }
  const segments = normalized.split("/").filter(Boolean);
  for (const seg of segments) {
    const segLower = seg.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(segLower)) return true;
  }
  const base = (segments.at(-1) ?? "").toLowerCase();
  if (!base) return true;
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) return true;
  if (base.startsWith("secrets.") || base.startsWith("credentials.")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12") || base.endsWith(".pfx")) return true;
  return false;
}

function cleanString(value, maxLen) {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const trimmed = value.replace(/[\x00-\x1f\x7f]/g, " ").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

function cleanPositiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function writeBufferAtomic(filePath, buffer, mode = FILE_MODE) {
  ensureDir(path.dirname(filePath), DIR_MODE);
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tempPath, buffer, { mode });
  try {
    const fd = fs.openSync(tempPath, "r+");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
    throw err;
  }
}

function publicMeta(entry) {
  return {
    id: entry.id,
    url: entry.url,
    mimeType: entry.mimeType,
    label: entry.label ?? null,
    kind: entry.kind ?? "screenshot",
    pairGroupId: entry.pairGroupId ?? null,
    sourceUrl: entry.sourceUrl ?? null,
    width: entry.width ?? null,
    height: entry.height ?? null,
    bytes: entry.bytes,
    createdAt: entry.createdAt
  };
}

export class MediaStore {
  constructor({
    dataDir = null,
    maxItems = 250,
    maxTotalBytes = 250 * 1024 * 1024,
    maxFileBytes = 8 * 1024 * 1024
  } = {}) {
    this.dataDir = typeof dataDir === "string" && dataDir.trim() ? dataDir.trim() : null;
    this.mediaDir = this.dataDir ? path.join(this.dataDir, "media") : null;
    this.indexPath = this.mediaDir ? path.join(this.mediaDir, "index.json") : null;
    this.maxItems = Number.isSafeInteger(maxItems) && maxItems > 0 ? maxItems : 250;
    this.maxTotalBytes = Number.isSafeInteger(maxTotalBytes) && maxTotalBytes > 0 ? maxTotalBytes : 250 * 1024 * 1024;
    this.maxFileBytes = Number.isSafeInteger(maxFileBytes) && maxFileBytes > 0 ? maxFileBytes : 8 * 1024 * 1024;
    this.items = new Map();
    this.buffers = new Map();
    this._seq = 0;

    if (this.mediaDir) {
      ensureDir(this.mediaDir, DIR_MODE);
      this._loadIndex();
    }
  }

  _filePathFor(id, ext) {
    return this.mediaDir ? path.join(this.mediaDir, `${id}.${ext}`) : null;
  }

  _loadIndex() {
    if (!this.indexPath) return;
    const raw = readJsonFile(this.indexPath, null);
    const list = Array.isArray(raw?.items) ? raw.items : Array.isArray(raw) ? raw : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      if (typeof item.id !== "string" || !MEDIA_ID_RE.test(item.id)) continue;
      const mimeType = normalizeMimeType(item.mimeType);
      if (!mimeType) continue;
      const ext = MIME_TO_EXT[mimeType];
      const filePath = this._filePathFor(item.id, ext);
      if (!filePath || !fs.existsSync(filePath)) continue;
      const bytes = Number.isSafeInteger(item.bytes) && item.bytes > 0 ? item.bytes : fs.statSync(filePath).size;
      const seq = ++this._seq;
      const entry = {
        id: item.id,
        url: `/api/media/${item.id}`,
        mimeType,
        ext,
        label: cleanString(item.label, 200),
        kind: cleanString(item.kind, 40) ?? "screenshot",
        pairGroupId: cleanString(item.pairGroupId, 80),
        sourceUrl: cleanString(item.sourceUrl, 1000),
        width: cleanPositiveInt(item.width),
        height: cleanPositiveInt(item.height),
        bytes,
        createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
        _seq: seq,
        _lastAccessSeq: Number.isSafeInteger(item._lastAccessSeq) ? item._lastAccessSeq : seq
      };
      this.items.set(entry.id, entry);
      if (entry._lastAccessSeq > this._seq) this._seq = entry._lastAccessSeq;
    }
  }

  _persistIndex() {
    if (!this.indexPath) return;
    const serialized = [...this.items.values()].map((entry) => ({
      ...publicMeta(entry),
      _lastAccessSeq: entry._lastAccessSeq
    }));
    writeJsonAtomic(this.indexPath, { version: 1, items: serialized }, FILE_MODE);
  }

  _totalBytes() {
    let sum = 0;
    for (const entry of this.items.values()) sum += entry.bytes;
    return sum;
  }

  _evictIfNeeded(protectedId = null) {
    let evicted = false;
    while (this.items.size > this.maxItems || this._totalBytes() > this.maxTotalBytes) {
      let oldest = null;
      for (const entry of this.items.values()) {
        if (entry.id === protectedId) continue;
        if (!oldest || entry._lastAccessSeq < oldest._lastAccessSeq) {
          oldest = entry;
        }
      }
      if (!oldest) break;
      this.items.delete(oldest.id);
      this.buffers.delete(oldest.id);
      if (this.mediaDir) {
        const filePath = this._filePathFor(oldest.id, oldest.ext);
        try { if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
      evicted = true;
    }
    return evicted;
  }

  saveBuffer({
    buffer,
    mimeType = null,
    label = null,
    kind = "screenshot",
    pairGroupId = null,
    sourceUrl = null,
    width = null,
    height = null
  } = {}) {
    const buf = Buffer.isBuffer(buffer)
      ? buffer
      : buffer instanceof Uint8Array
        ? Buffer.from(buffer)
        : null;
    if (!buf || buf.length === 0) {
      throw new Error("Media buffer must be a non-empty Buffer.");
    }
    if (buf.length > this.maxFileBytes) {
      throw new Error(`Media file exceeds maximum size of ${this.maxFileBytes} bytes (${buf.length} bytes).`);
    }

    const requestedMime = mimeType !== null && mimeType !== undefined ? normalizeMimeType(mimeType) : null;
    if (mimeType !== null && mimeType !== undefined && !requestedMime) {
      throw new Error(`Unsupported media MIME type: ${String(mimeType)}`);
    }
    const detectedMime = detectImageMimeType(buf);
    if (!detectedMime) {
      throw new Error("Unsupported or invalid image data (magic bytes did not match PNG, JPEG, WebP, or GIF).");
    }
    if (requestedMime && requestedMime !== detectedMime) {
      throw new Error(`Media MIME type mismatch: declared ${requestedMime}, detected ${detectedMime}.`);
    }

    const finalMime = detectedMime;
    const ext = MIME_TO_EXT[finalMime];
    const id = `med_${crypto.randomBytes(12).toString("hex")}`;
    const seq = ++this._seq;
    const entry = {
      id,
      url: `/api/media/${id}`,
      mimeType: finalMime,
      ext,
      label: cleanString(label, 200),
      kind: cleanString(kind, 40) ?? "screenshot",
      pairGroupId: cleanString(pairGroupId, 80),
      sourceUrl: cleanString(sourceUrl, 1000),
      width: cleanPositiveInt(width),
      height: cleanPositiveInt(height),
      bytes: buf.length,
      createdAt: new Date().toISOString(),
      _seq: seq,
      _lastAccessSeq: seq
    };

    if (this.mediaDir) {
      const targetPath = this._filePathFor(id, ext);
      writeBufferAtomic(targetPath, buf, FILE_MODE);
    } else {
      this.buffers.set(id, Buffer.from(buf));
    }

    this.items.set(id, entry);
    this._evictIfNeeded(id);
    this._persistIndex();
    return publicMeta(entry);
  }

  saveFile(filePath, { label = null, kind = "asset", pairGroupId = null, sourceUrl = null } = {}) {
    if (typeof filePath !== "string" || !filePath.trim()) {
      throw new Error("filePath must be a non-empty string.");
    }
    const resolved = path.resolve(filePath.trim());
    if (isSensitivePath(resolved)) {
      throw new Error("Access to sensitive path is blocked.");
    }
    let realPath;
    try {
      realPath = fs.realpathSync(resolved);
    } catch (err) {
      if (err?.code === "ENOENT") throw new Error(`Image file not found: ${resolved}`);
      throw err;
    }
    if (isSensitivePath(realPath)) {
      throw new Error("Access to sensitive path is blocked.");
    }

    const ext = path.extname(realPath).toLowerCase();
    const extMime = Object.hasOwn(EXT_TO_MIME, ext) ? EXT_TO_MIME[ext] : null;
    if (ext && !extMime) {
      throw new Error(`Unsupported image file extension: ${ext}`);
    }

    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      throw new Error("Target path is not a regular file.");
    }
    if (stat.size <= 0) {
      throw new Error("Image file is empty.");
    }
    if (stat.size > this.maxFileBytes) {
      throw new Error(`Image file exceeds maximum size of ${this.maxFileBytes} bytes (${stat.size} bytes).`);
    }

    const buffer = fs.readFileSync(realPath);
    const detectedMime = detectImageMimeType(buffer);
    if (!detectedMime) {
      throw new Error("File is not a valid PNG, JPEG, WebP, or GIF image.");
    }
    if (extMime && extMime !== detectedMime) {
      throw new Error(`Image file extension (${ext}) does not match file contents (${detectedMime}).`);
    }

    return this.saveBuffer({
      buffer,
      mimeType: detectedMime,
      label: label ?? path.basename(realPath),
      kind,
      pairGroupId,
      sourceUrl
    });
  }

  get(id) {
    if (typeof id !== "string" || !MEDIA_ID_RE.test(id)) return null;
    const entry = this.items.get(id);
    if (!entry) return null;

    let buffer;
    if (this.mediaDir) {
      const filePath = this._filePathFor(entry.id, entry.ext);
      try {
        buffer = fs.readFileSync(filePath);
      } catch (err) {
        if (err?.code === "ENOENT") {
          this.items.delete(id);
          this._persistIndex();
          return null;
        }
        throw err;
      }
    } else {
      buffer = this.buffers.get(id) ?? null;
      if (!buffer) return null;
    }

    entry._lastAccessSeq = ++this._seq;
    return { meta: publicMeta(entry), buffer };
  }

  getMeta(id) {
    if (typeof id !== "string" || !MEDIA_ID_RE.test(id)) return null;
    const entry = this.items.get(id);
    return entry ? publicMeta(entry) : null;
  }

  list({ limit = 50 } = {}) {
    const cap = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, this.maxItems) : 50;
    return [...this.items.values()]
      .sort((a, b) => b._seq - a._seq)
      .slice(0, cap)
      .map(publicMeta);
  }

  delete(id) {
    if (typeof id !== "string" || !MEDIA_ID_RE.test(id)) return false;
    const entry = this.items.get(id);
    if (!entry) return false;
    this.items.delete(id);
    this.buffers.delete(id);
    if (this.mediaDir) {
      const filePath = this._filePathFor(entry.id, entry.ext);
      try { if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* ignore */ }
      this._persistIndex();
    }
    return true;
  }
}
