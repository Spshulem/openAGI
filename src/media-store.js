import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DIR_MODE, FILE_MODE, ensureDir, readJsonFile, writeJsonAtomic } from "./file-utils.js";

export const MEDIA_ID_RE = /^med_[a-f0-9]{16,32}$/;

const DEFAULT_MAX_IMAGE_OR_HTML_BYTES = 15 * 1024 * 1024; // 15 MiB
const DEFAULT_MAX_VIDEO_BYTES = 100 * 1024 * 1024; // 100 MiB
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024; // 512 MiB
const DEFAULT_MAX_IMAGE_TOTAL_BYTES = 64 * 1024 * 1024; // 64 MiB reserved image quota
const STREAM_CHUNK_BYTES = 64 * 1024;

const MIME_TO_EXT = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/x-m4v": "m4v",
  "video/webm": "webm",
  "text/html; charset=utf-8": "html",
  "text/markdown; charset=utf-8": "md",
  "application/pdf": "pdf"
});

const EXT_TO_MIME = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".webm": "video/webm",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".pdf": "application/pdf"
});

const ISO_BMFF_VIDEO_MIMES = new Set(["video/mp4", "video/quicktime", "video/x-m4v"]);
const HTML_TAG_SANITY_RE = /<(?:!doctype|html|head|body|script|div)(?=[\s>/])/i;
// eslint-disable-next-line no-control-regex
const HTML_BINARY_CONTROL_RE = /[\x00-\x08\x0e-\x1f\x7f]/;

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
  if (clean === "text/html") return "text/html; charset=utf-8";
  if (clean === "text/markdown") return "text/markdown; charset=utf-8";
  if (clean === "application/pdf") return "application/pdf";
  return Object.hasOwn(MIME_TO_EXT, clean) ? clean : null;
}

export function mediaTypeForMime(mimeType) {
  const normalized = normalizeMimeType(mimeType);
  if (!normalized) return null;
  if (normalized.startsWith("video/")) return "video";
  if (normalized.startsWith("text/html")) return "html";
  if (normalized.startsWith("text/markdown") || normalized === "application/pdf") return "document";
  return "image";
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

export function detectVideoMimeType(buffer, { expectedExt = null, expectedMime = null } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  // WebM / EBML: 1A 45 DF A3
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return "video/webm";
  }
  // ISO BMFF (MP4 / MOV / M4V): "ftyp" box at offset 4
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const extMime = expectedExt && Object.hasOwn(EXT_TO_MIME, expectedExt) ? EXT_TO_MIME[expectedExt] : null;
    if (extMime && ISO_BMFF_VIDEO_MIMES.has(extMime)) return extMime;
    const reqMime = expectedMime ? normalizeMimeType(expectedMime) : null;
    if (reqMime && ISO_BMFF_VIDEO_MIMES.has(reqMime)) return reqMime;
    const majorBrand = buffer.subarray(8, 12).toString("ascii");
    if (majorBrand === "qt  ") return "video/quicktime";
    if (majorBrand.startsWith("M4V")) return "video/x-m4v";
    return "video/mp4";
  }
  return null;
}

function validateHtmlBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  if (buffer.includes(0x00)) return false;
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return false;
  }
  if (HTML_BINARY_CONTROL_RE.test(text)) return false;
  return HTML_TAG_SANITY_RE.test(text);
}

export function detectMediaMimeType(buffer, { expectedExt = null, expectedMime = null } = {}) {
  const imageMime = detectImageMimeType(buffer);
  if (imageMime) return imageMime;
  const videoMime = detectVideoMimeType(buffer, { expectedExt, expectedMime });
  if (videoMime) return videoMime;
  const extMime = expectedExt && Object.hasOwn(EXT_TO_MIME, expectedExt) ? EXT_TO_MIME[expectedExt] : null;
  const reqMime = expectedMime ? normalizeMimeType(expectedMime) : null;
  if (extMime === "text/html; charset=utf-8" || reqMime === "text/html; charset=utf-8") {
    return validateHtmlBuffer(buffer) ? "text/html; charset=utf-8" : null;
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
    mediaType: entry.mediaType ?? mediaTypeForMime(entry.mimeType),
    label: entry.label ?? null,
    kind: entry.kind ?? "screenshot",
    pairGroupId: entry.pairGroupId ?? null,
    sourceUrl: entry.sourceUrl ?? null,
    width: entry.width ?? null,
    height: entry.height ?? null,
    bytes: entry.bytes,
    sha256: entry.sha256 ?? null,
    createdAt: entry.createdAt
  };
}

export class MediaStore {
  constructor({
    dataDir = null,
    mediaDir = null,
    hmacKeyPath = null,
    maxItems = 250,
    maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
    maxImageTotalBytes = DEFAULT_MAX_IMAGE_TOTAL_BYTES,
    maxVideoTotalBytes = null,
    maxFileBytes = DEFAULT_MAX_IMAGE_OR_HTML_BYTES,
    maxVideoFileBytes = DEFAULT_MAX_VIDEO_BYTES
  } = {}) {
    const cleanDataDir = typeof dataDir === "string" && dataDir.trim() ? dataDir.trim() : null;
    const cleanMediaDir = typeof mediaDir === "string" && mediaDir.trim() ? mediaDir.trim() : null;
    this.mediaDir = cleanMediaDir ?? (cleanDataDir ? path.join(cleanDataDir, "media") : null);
    this.dataDir = cleanDataDir ?? (this.mediaDir ? path.dirname(this.mediaDir) : null);
    this.indexPath = this.mediaDir ? path.join(this.mediaDir, "index.json") : null;
    this.hmacKeyPath = typeof hmacKeyPath === "string" && hmacKeyPath.trim()
      ? hmacKeyPath.trim()
      : (this.dataDir ? path.join(this.dataDir, "media-hmac.key") : null);
    this.maxItems = Number.isSafeInteger(maxItems) && maxItems > 0 ? maxItems : 250;
    this.maxTotalBytes = Number.isSafeInteger(maxTotalBytes) && maxTotalBytes > 0
      ? maxTotalBytes
      : DEFAULT_MAX_TOTAL_BYTES;
    this.maxImageTotalBytes = Number.isSafeInteger(maxImageTotalBytes) && maxImageTotalBytes > 0
      ? maxImageTotalBytes
      : DEFAULT_MAX_IMAGE_TOTAL_BYTES;
    this.maxVideoTotalBytes = Number.isSafeInteger(maxVideoTotalBytes) && maxVideoTotalBytes > 0
      ? maxVideoTotalBytes
      : (this.maxTotalBytes > this.maxImageTotalBytes
          ? this.maxTotalBytes - this.maxImageTotalBytes
          : this.maxTotalBytes);
    this.maxFileBytes = Number.isSafeInteger(maxFileBytes) && maxFileBytes > 0
      ? maxFileBytes
      : DEFAULT_MAX_IMAGE_OR_HTML_BYTES;
    this.maxVideoFileBytes = Number.isSafeInteger(maxVideoFileBytes) && maxVideoFileBytes > 0
      ? maxVideoFileBytes
      : DEFAULT_MAX_VIDEO_BYTES;
    this.items = new Map();
    this.bySha256 = new Map();
    this.buffers = new Map();
    this._seq = 0;
    this._hmacKey = null;

    if (this.mediaDir) {
      ensureDir(this.mediaDir, DIR_MODE);
      this._loadIndex();
    }
  }

  _filePathFor(id, ext) {
    return this.mediaDir ? path.join(this.mediaDir, `${id}.${ext}`) : null;
  }

  _maxBytesForMediaType(mediaType) {
    return mediaType === "video" ? this.maxVideoFileBytes : this.maxFileBytes;
  }

  _getHmacKey() {
    if (this._hmacKey) return this._hmacKey;
    if (!this.hmacKeyPath) {
      this._hmacKey = crypto.randomBytes(32);
      return this._hmacKey;
    }
    const parseKey = (raw) => {
      if (raw.length === 32) return raw;
      const trimmed = raw.toString("utf8").trim();
      if (/^[a-f0-9]{64}$/i.test(trimmed)) return Buffer.from(trimmed, "hex");
      return crypto.createHash("sha256").update(raw).digest();
    };
    try {
      const existing = fs.readFileSync(this.hmacKeyPath);
      if (existing.length > 0) {
        this._hmacKey = parseKey(existing);
        return this._hmacKey;
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    ensureDir(path.dirname(this.hmacKeyPath), DIR_MODE);
    const key = crypto.randomBytes(32);
    try {
      const fd = fs.openSync(this.hmacKeyPath, "wx", FILE_MODE);
      try {
        fs.writeSync(fd, key);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this._hmacKey = key;
      return key;
    } catch (err) {
      if (err?.code === "EEXIST") {
        this._hmacKey = parseKey(fs.readFileSync(this.hmacKeyPath));
        return this._hmacKey;
      }
      throw err;
    }
  }

  signMediaAccessToken(mediaId, { ttlMs = 7 * 24 * 3600_000, now = Date.now() } = {}) {
    if (typeof mediaId !== "string" || !MEDIA_ID_RE.test(mediaId)) {
      throw new Error("Invalid mediaId for access token.");
    }
    const ttl = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : 7 * 24 * 3600_000;
    const expMs = Math.floor(now + ttl);
    const sig = crypto
      .createHmac("sha256", this._getHmacKey())
      .update(`${mediaId}:${expMs}`)
      .digest("hex");
    return `${expMs}.${sig}`;
  }

  verifyMediaAccessToken(mediaId, token, now = Date.now()) {
    if (typeof mediaId !== "string" || !MEDIA_ID_RE.test(mediaId)) return false;
    if (typeof token !== "string") return false;
    const match = /^(\d{1,16})\.([a-f0-9]{64})$/i.exec(token.trim());
    if (!match) return false;
    const expMs = Number(match[1]);
    if (!Number.isSafeInteger(expMs) || now > expMs) return false;
    const expected = crypto
      .createHmac("sha256", this._getHmacKey())
      .update(`${mediaId}:${expMs}`)
      .digest();
    const actual = Buffer.from(match[2], "hex");
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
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
      const sha256 = typeof item.sha256 === "string" && /^[a-f0-9]{64}$/i.test(item.sha256)
        ? item.sha256.toLowerCase()
        : null;
      const seq = ++this._seq;
      const entry = {
        id: item.id,
        url: `/api/media/${item.id}`,
        mimeType,
        mediaType: mediaTypeForMime(mimeType),
        ext,
        label: cleanString(item.label, 200),
        kind: cleanString(item.kind, 40) ?? "screenshot",
        pairGroupId: cleanString(item.pairGroupId, 80),
        sourceUrl: cleanString(item.sourceUrl, 1000),
        width: cleanPositiveInt(item.width),
        height: cleanPositiveInt(item.height),
        bytes,
        sha256,
        createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
        _seq: seq,
        _lastAccessSeq: Number.isSafeInteger(item._lastAccessSeq) ? item._lastAccessSeq : seq
      };
      this.items.set(entry.id, entry);
      if (sha256 && !this.bySha256.has(sha256)) this.bySha256.set(sha256, entry.id);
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

  _totalBytes(mediaType = null) {
    let sum = 0;
    for (const entry of this.items.values()) {
      if (mediaType && entry.mediaType !== mediaType) continue;
      sum += entry.bytes;
    }
    return sum;
  }

  _deleteEntry(entry) {
    if (!entry) return;
    this.items.delete(entry.id);
    this.buffers.delete(entry.id);
    if (entry.sha256 && this.bySha256.get(entry.sha256) === entry.id) {
      this.bySha256.delete(entry.sha256);
      for (const candidate of this.items.values()) {
        if (candidate.sha256 === entry.sha256) {
          this.bySha256.set(entry.sha256, candidate.id);
          break;
        }
      }
    }
    if (this.mediaDir) {
      const filePath = this._filePathFor(entry.id, entry.ext);
      try { if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* ignore */ }
    }
  }

  _pickOldest(protectedId, predicate = null) {
    let oldest = null;
    for (const entry of this.items.values()) {
      if (entry.id === protectedId) continue;
      if (predicate && !predicate(entry)) continue;
      if (!oldest || entry._lastAccessSeq < oldest._lastAccessSeq) {
        oldest = entry;
      }
    }
    return oldest;
  }

  _evictIfNeeded(protectedId = null) {
    let evicted = false;
    while (this.items.size > this.maxItems) {
      const oldest = this._pickOldest(protectedId);
      if (!oldest) break;
      this._deleteEntry(oldest);
      evicted = true;
    }
    // Enforce partitioned quotas when total budget exceeds image quota so large videos do not evict screenshots.
    if (this.maxTotalBytes > this.maxImageTotalBytes) {
      while (this._totalBytes("video") > this.maxVideoTotalBytes) {
        const oldestVideo = this._pickOldest(protectedId, (e) => e.mediaType === "video");
        if (!oldestVideo) break;
        this._deleteEntry(oldestVideo);
        evicted = true;
      }
      while (this._totalBytes("image") > this.maxImageTotalBytes) {
        const oldestImage = this._pickOldest(protectedId, (e) => e.mediaType === "image");
        if (!oldestImage) break;
        this._deleteEntry(oldestImage);
        evicted = true;
      }
    }
    while (this._totalBytes() > this.maxTotalBytes) {
      let oldest = null;
      if (this.maxTotalBytes > this.maxImageTotalBytes && this._totalBytes("image") <= this.maxImageTotalBytes) {
        oldest = this._pickOldest(protectedId, (e) => e.mediaType !== "image");
      }
      if (!oldest) oldest = this._pickOldest(protectedId);
      if (!oldest) break;
      this._deleteEntry(oldest);
      evicted = true;
    }
    return evicted;
  }

  _findExistingBySha256(sha256) {
    if (!sha256) return null;
    const existingId = this.bySha256.get(sha256);
    if (!existingId) return null;
    const existing = this.items.get(existingId);
    if (!existing) {
      this.bySha256.delete(sha256);
      return null;
    }
    if (this.mediaDir) {
      const existingPath = this._filePathFor(existing.id, existing.ext);
      if (!existingPath || !fs.existsSync(existingPath)) {
        this._deleteEntry(existing);
        return null;
      }
    } else if (!this.buffers.has(existing.id)) {
      this._deleteEntry(existing);
      return null;
    }
    return existing;
  }

  saveBuffer({
    buffer,
    mimeType = null,
    label = null,
    kind = "screenshot",
    pairGroupId = null,
    sourceUrl = null,
    width = null,
    height = null,
    dedupe = false
  } = {}) {
    const buf = Buffer.isBuffer(buffer)
      ? buffer
      : buffer instanceof Uint8Array
        ? Buffer.from(buffer)
        : null;
    if (!buf || buf.length === 0) {
      throw new Error("Media buffer must be a non-empty Buffer.");
    }

    const requestedMime = mimeType !== null && mimeType !== undefined ? normalizeMimeType(mimeType) : null;
    if (mimeType !== null && mimeType !== undefined && !requestedMime) {
      throw new Error(`Unsupported media MIME type: ${String(mimeType)}`);
    }
    const detectedMime = detectMediaMimeType(buf, { expectedMime: requestedMime });
    if (!detectedMime) {
      throw new Error("Unsupported or invalid media data (magic bytes/content did not match supported image, video, or HTML formats).");
    }
    if (requestedMime && requestedMime !== detectedMime) {
      throw new Error(`Media MIME type mismatch: declared ${requestedMime}, detected ${detectedMime}.`);
    }

    const mediaType = mediaTypeForMime(detectedMime);
    const maxBytes = this._maxBytesForMediaType(mediaType);
    if (buf.length > maxBytes) {
      throw new Error(`Media file exceeds maximum size of ${maxBytes} bytes (${buf.length} bytes).`);
    }

    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    if (dedupe) {
      const existing = this._findExistingBySha256(sha256);
      if (existing) {
        existing._lastAccessSeq = ++this._seq;
        this._persistIndex();
        return publicMeta(existing);
      }
    }

    const finalMime = detectedMime;
    const ext = MIME_TO_EXT[finalMime];
    const id = `med_${crypto.randomBytes(12).toString("hex")}`;
    const seq = ++this._seq;
    const entry = {
      id,
      url: `/api/media/${id}`,
      mimeType: finalMime,
      mediaType,
      ext,
      label: cleanString(label, 200),
      kind: cleanString(kind, 40) ?? "screenshot",
      pairGroupId: cleanString(pairGroupId, 80),
      sourceUrl: cleanString(sourceUrl, 1000),
      width: cleanPositiveInt(width),
      height: cleanPositiveInt(height),
      bytes: buf.length,
      sha256,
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
    if (!this.bySha256.has(sha256)) this.bySha256.set(sha256, id);
    this._evictIfNeeded(id);
    this._persistIndex();
    return publicMeta(entry);
  }

  saveFile(filePath, { label = null, kind = "asset", pairGroupId = null, sourceUrl = null, dedupe = true } = {}) {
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
      if (err?.code === "ENOENT") throw new Error(`Media file not found: ${resolved}`);
      throw err;
    }
    if (isSensitivePath(realPath)) {
      throw new Error("Access to sensitive path is blocked.");
    }

    const ext = path.extname(realPath).toLowerCase();
    const extMime = Object.hasOwn(EXT_TO_MIME, ext) ? EXT_TO_MIME[ext] : null;
    if (ext && !extMime) {
      throw new Error(`Unsupported media file extension: ${ext}`);
    }

    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      throw new Error("Target path is not a regular file.");
    }
    if (stat.size <= 0) {
      throw new Error("Media file is empty.");
    }

    const srcFd = fs.openSync(realPath, "r");
    let tempPath = null;
    let tempFd = null;
    try {
      const headerLen = Math.min(64, stat.size);
      const headerBuf = Buffer.allocUnsafe(headerLen);
      let headerRead = 0;
      while (headerRead < headerLen) {
        const n = fs.readSync(srcFd, headerBuf, headerRead, headerLen - headerRead, headerRead);
        if (n <= 0) break;
        headerRead += n;
      }
      const head = headerRead === headerLen ? headerBuf : headerBuf.subarray(0, headerRead);

      let detectedMime;
      if (extMime === "text/html; charset=utf-8") {
        // Reject image/video/NUL binary payloads disguised with .html/.htm immediately from the 64-byte header.
        if (detectImageMimeType(head) || detectVideoMimeType(head) || head.includes(0x00)) {
          throw new Error("File is not valid UTF-8 HTML markup.");
        }
        detectedMime = "text/html; charset=utf-8";
      } else if (extMime === "text/markdown; charset=utf-8") {
        if (detectImageMimeType(head) || detectVideoMimeType(head) || head.includes(0x00)) {
          throw new Error("File is not valid UTF-8 Markdown text.");
        }
        detectedMime = "text/markdown; charset=utf-8";
      } else if (extMime === "application/pdf") {
        if (head.length < 5 || head.subarray(0, 5).toString("ascii") !== "%PDF-") {
          throw new Error("File is not a valid PDF document.");
        }
        detectedMime = "application/pdf";
      } else {
        detectedMime = detectImageMimeType(head) ?? detectVideoMimeType(head, { expectedExt: ext });
        if (!detectedMime) {
          throw new Error("File is not a valid supported image, video, HTML, or document artifact.");
        }
        if (extMime && extMime !== detectedMime) {
          throw new Error(`Media file extension (${ext}) does not match file contents (${detectedMime}).`);
        }
      }

      const mediaType = mediaTypeForMime(detectedMime);
      const maxBytes = this._maxBytesForMediaType(mediaType);
      if (stat.size > maxBytes) {
        throw new Error(`Media file exceeds maximum size of ${maxBytes} bytes (${stat.size} bytes).`);
      }

      const id = `med_${crypto.randomBytes(12).toString("hex")}`;
      const outExt = MIME_TO_EXT[detectedMime];
      const hash = crypto.createHash("sha256");
      const chunkBuf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, stat.size));
      const textDecoder = (detectedMime === "text/html; charset=utf-8" || detectedMime === "text/markdown; charset=utf-8")
        ? new TextDecoder("utf-8", { fatal: true })
        : null;
      const requireHtmlTag = detectedMime === "text/html; charset=utf-8";
      let htmlTagSeen = false;
      let htmlTail = "";
      const memChunks = this.mediaDir ? null : [];

      if (this.mediaDir) {
        ensureDir(this.mediaDir, DIR_MODE);
        const targetPath = this._filePathFor(id, outExt);
        tempPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
        tempFd = fs.openSync(tempPath, "wx+", FILE_MODE);
      }

      let offset = 0;
      while (offset < stat.size) {
        const bytesRead = fs.readSync(srcFd, chunkBuf, 0, chunkBuf.length, offset);
        if (bytesRead <= 0) break;
        const slice = bytesRead === chunkBuf.length ? chunkBuf : chunkBuf.subarray(0, bytesRead);
        if (textDecoder) {
          if (slice.includes(0x00)) {
            throw new Error(requireHtmlTag ? "HTML file contains binary NUL bytes." : "Markdown file contains binary NUL bytes.");
          }
          let decoded;
          try {
            decoded = textDecoder.decode(slice, { stream: true });
          } catch {
            throw new Error(requireHtmlTag ? "HTML file is not valid UTF-8 text." : "Markdown file is not valid UTF-8 text.");
          }
          if (HTML_BINARY_CONTROL_RE.test(decoded)) {
            throw new Error(requireHtmlTag ? "HTML file contains binary control bytes." : "Markdown file contains binary control bytes.");
          }
          if (requireHtmlTag && !htmlTagSeen) {
            const windowStr = htmlTail + decoded;
            if (HTML_TAG_SANITY_RE.test(windowStr)) {
              htmlTagSeen = true;
            } else {
              htmlTail = windowStr.slice(-24);
            }
          }
        }
        hash.update(slice);
        if (tempFd !== null) {
          let written = 0;
          while (written < slice.length) {
            written += fs.writeSync(tempFd, slice, written, slice.length - written);
          }
        } else {
          memChunks.push(Buffer.from(slice));
        }
        offset += bytesRead;
      }

      if (textDecoder) {
        let flushed;
        try {
          flushed = textDecoder.decode();
        } catch {
          throw new Error(requireHtmlTag ? "HTML file is not valid UTF-8 text." : "Markdown file is not valid UTF-8 text.");
        }
        if (HTML_BINARY_CONTROL_RE.test(flushed)) {
          throw new Error(requireHtmlTag ? "HTML file contains binary control bytes." : "Markdown file contains binary control bytes.");
        }
        if (requireHtmlTag && !htmlTagSeen && !HTML_TAG_SANITY_RE.test(htmlTail + flushed)) {
          throw new Error("HTML file does not contain recognizable HTML tags.");
        }
      }

      const sha256 = hash.digest("hex");
      if (dedupe) {
        const existing = this._findExistingBySha256(sha256);
        if (existing) {
          if (tempFd !== null) {
            fs.closeSync(tempFd);
            tempFd = null;
          }
          if (tempPath) {
            try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
            tempPath = null;
          }
          existing._lastAccessSeq = ++this._seq;
          this._persistIndex();
          return publicMeta(existing);
        }
      }

      const seq = ++this._seq;
      const entry = {
        id,
        url: `/api/media/${id}`,
        mimeType: detectedMime,
        mediaType,
        ext: outExt,
        label: cleanString(label ?? path.basename(realPath), 200),
        kind: cleanString(kind, 40) ?? "asset",
        pairGroupId: cleanString(pairGroupId, 80),
        sourceUrl: cleanString(sourceUrl, 1000),
        width: null,
        height: null,
        bytes: offset,
        sha256,
        createdAt: new Date().toISOString(),
        _seq: seq,
        _lastAccessSeq: seq
      };

      if (tempFd !== null) {
        fs.fsyncSync(tempFd);
        fs.closeSync(tempFd);
        tempFd = null;
        fs.renameSync(tempPath, this._filePathFor(id, outExt));
        tempPath = null;
      } else {
        this.buffers.set(id, Buffer.concat(memChunks));
      }

      this.items.set(id, entry);
      if (!this.bySha256.has(sha256)) this.bySha256.set(sha256, id);
      this._evictIfNeeded(id);
      this._persistIndex();
      return publicMeta(entry);
    } catch (err) {
      if (tempFd !== null) {
        try { fs.closeSync(tempFd); } catch { /* ignore */ }
      }
      if (tempPath) {
        try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
      }
      throw err;
    } finally {
      try { fs.closeSync(srcFd); } catch { /* ignore */ }
    }
  }

  getStreamMeta(id) {
    if (typeof id !== "string" || !MEDIA_ID_RE.test(id)) return null;
    const entry = this.items.get(id);
    if (!entry) return null;
    if (this.mediaDir) {
      const filePath = this._filePathFor(entry.id, entry.ext);
      if (!filePath || !fs.existsSync(filePath)) {
        this._deleteEntry(entry);
        this._persistIndex();
        return null;
      }
      entry._lastAccessSeq = ++this._seq;
      return { filePath, meta: publicMeta(entry) };
    }
    const buffer = this.buffers.get(id) ?? null;
    if (!buffer) {
      this._deleteEntry(entry);
      return null;
    }
    entry._lastAccessSeq = ++this._seq;
    return { filePath: null, buffer, meta: publicMeta(entry) };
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
          this._deleteEntry(entry);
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
    this._deleteEntry(entry);
    if (this.mediaDir) {
      this._persistIndex();
    }
    return true;
  }
}
