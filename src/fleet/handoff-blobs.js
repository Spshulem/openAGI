// Files and long text the owner hands to one coding chat, kept on the fleet
// computer by content (sha256) until they are uploaded to that chat's Paseo
// host. Nothing here reads a path the owner names: bytes arrive only through
// an explicit upload (the owner's paired device, or the owner's own message
// turned into a text artifact), chunk by chunk, and a blob is usable only once
// its bytes match the sha256 the sender declared.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_HANDOFF_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_HANDOFF_FILES = 8;
// What one handoff carries at most: the owner's files plus the file a long
// text becomes (which is not one of the owner's eight).
export const MAX_HANDOFF_REFS = MAX_HANDOFF_FILES + 1;
// Raw bytes per chunk: base64 of this stays well under the 256 KB link
// between the main and the fleet computer.
export const MAX_HANDOFF_CHUNK_BYTES = 160 * 1024;
// Owner text above this goes to the chat as a lossless file, with a short
// pointer message saying so. Below it, the text is the message itself.
export const INLINE_TEXT_MAX = 16_000;
// The longest owner text accepted at all (a book chapter, not a corpus).
export const MAX_OWNER_TEXT = 400_000;
const KEEP_MS = 14 * 24 * 60 * 60_000;
// The whole store's ceiling on the fleet computer. A new upload past it is
// refused with a clear reason; nothing already accepted is evicted early.
export const MAX_STORE_BYTES = 1024 * 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;

export function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

// A display name only: never a path. The upload keeps it as the file's name
// on the target host, so it must be a plain, short basename.
export function cleanHandoffFileName(name) {
  const raw = typeof name === "string" ? name.normalize("NFC").trim() : "";
  if (!raw || raw.length > 160) throw new Error("Give the file a name of 1-160 characters.");
  if (/[/\\\x00-\x1f\x7f]/.test(raw) || raw === "." || raw === ".." || raw.startsWith(".")) {
    throw new Error("A file name cannot contain a path, control characters, or start with a dot.");
  }
  return raw;
}

export function cleanMimeType(value) {
  const mime = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime) && mime.length <= 100 ? mime : "application/octet-stream";
}

export function isBlobId(value) {
  return typeof value === "string" && SHA256.test(value);
}

export class HandoffBlobStore {
  constructor({ dir, now = () => Date.now(), maxBytes = MAX_STORE_BYTES } = {}) {
    if (!dir) throw new Error("HandoffBlobStore needs a directory.");
    this.dir = dir;
    this.now = now;
    this.maxBytes = maxBytes;
    this.blobDir = path.join(dir, "blobs");
    this.partDir = path.join(dir, "partial");
    this.uploadDir = path.join(dir, "uploads");
  }

  _ensure() {
    for (const d of [this.blobDir, this.partDir, this.uploadDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  _metaPath(id) { return path.join(this.blobDir, `${id}.json`); }
  _dataPath(id) { return path.join(this.blobDir, id); }

  // One chunk of a declared file. Chunks arrive in order; a chunk already
  // received (a retry after a lost reply) is accepted again without change,
  // so an upload can always be resumed from `received`.
  putChunk({ sha256, name, mimeType, size, offset, data } = {}) {
    if (!isBlobId(sha256)) throw new Error("Pass the file's sha256 as 64 lowercase hex characters.");
    const fileName = cleanHandoffFileName(name);
    const total = Number(size);
    if (!Number.isSafeInteger(total) || total < 0 || total > MAX_HANDOFF_FILE_BYTES) {
      throw new Error(`A handed-off file can be at most ${Math.round(MAX_HANDOFF_FILE_BYTES / 1024 / 1024)} MB.`);
    }
    const at = Number(offset);
    if (!Number.isSafeInteger(at) || at < 0 || at > total) throw new Error("Bad chunk offset.");
    if (typeof data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error("Chunk data must be base64.");
    const chunk = Buffer.from(data, "base64");
    if (chunk.length > MAX_HANDOFF_CHUNK_BYTES) throw new Error(`Send chunks of at most ${MAX_HANDOFF_CHUNK_BYTES} bytes.`);
    if (at + chunk.length > total) throw new Error("Chunk runs past the declared file size.");
    this._ensure();
    // A new upload reserves its whole declared size before its first byte,
    // so uploads in flight together can never pass the store's ceiling.
    const reservation = path.join(this.partDir, `${sha256}.size`);
    if (!this.has(sha256) && !fs.existsSync(reservation)) {
      this._reserve(total);
      fs.writeFileSync(reservation, String(total), { mode: 0o600 });
    } else if (fs.existsSync(reservation) && Number(fs.readFileSync(reservation, "utf8")) !== total) {
      throw new Error("This file's declared size changed mid-upload; restart the upload.");
    }
    if (this.has(sha256)) {
      // Accepted again: it counts as new for retention, so the next prune
      // cannot drop it between this "complete" and the send that uses it.
      this._touch(sha256);
      return { status: "complete", id: sha256, received: total, ...this.describe(sha256) };
    }
    const part = path.join(this.partDir, sha256);
    const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    if (at > have) throw new Error(`Chunk starts at ${at} but only ${have} bytes are here; resume from ${have}.`);
    if (at < have) {
      // A resent chunk must match what is already stored.
      const fd = fs.openSync(part, "r");
      try {
        const len = Math.min(chunk.length, have - at);
        const existing = Buffer.alloc(len);
        fs.readSync(fd, existing, 0, len, at);
        if (!existing.equals(chunk.subarray(0, len))) throw new Error("This chunk differs from the bytes already received; restart the upload.");
      } finally { fs.closeSync(fd); }
      const tail = chunk.subarray(have - at);
      if (tail.length) fs.appendFileSync(part, tail, { mode: 0o600 });
    } else if (chunk.length) {
      fs.appendFileSync(part, chunk, { mode: 0o600 });
    } else if (!fs.existsSync(part)) {
      fs.writeFileSync(part, Buffer.alloc(0), { mode: 0o600 });
    }
    const received = fs.statSync(part).size;
    if (received < total) return { status: "partial", id: sha256, received };
    const bytes = fs.readFileSync(part);
    const actual = sha256Hex(bytes);
    if (actual !== sha256) {
      fs.rmSync(part, { force: true });
      fs.rmSync(reservation, { force: true });
      throw new Error("The received bytes do not match the declared sha256; nothing was kept. Upload the file again.");
    }
    // The reservation becomes the blob itself: release it as the blob lands.
    fs.rmSync(part, { force: true });
    fs.rmSync(reservation, { force: true });
    this._commit(sha256, bytes, { name: fileName, mimeType: cleanMimeType(mimeType) });
    return { status: "complete", id: sha256, received: total, ...this.describe(sha256) };
  }

  // Bytes the fleet computer already holds (the owner's own text): stored
  // whole, by content.
  putBytes(bytes, { name, mimeType } = {}) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (buf.length > MAX_HANDOFF_FILE_BYTES) throw new Error("Too large to hand off.");
    const id = sha256Hex(buf);
    this._ensure();
    if (!this.has(id)) {
      const meta = { name: cleanHandoffFileName(name), mimeType: cleanMimeType(mimeType) };
      this._reserve(buf.length);
      this._commit(id, buf, meta);
    } else {
      this._touch(id);
    }
    return { id, ...this.describe(id) };
  }

  _commit(id, bytes, meta) {
    const tmp = `${this._dataPath(id)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.renameSync(tmp, this._dataPath(id));
    const metaTmp = `${this._metaPath(id)}.${process.pid}.tmp`;
    fs.writeFileSync(metaTmp, JSON.stringify({ id, size: bytes.length, ...meta, storedAt: new Date(this.now()).toISOString() }), { mode: 0o600 });
    fs.renameSync(metaTmp, this._metaPath(id));
    this.prune();
  }

  // Stored blobs plus the full declared size of every upload in flight (a
  // partial file counts at its reserved size, not at what has arrived).
  usedBytes() {
    let sum = 0;
    let names = [];
    try { names = fs.readdirSync(this.blobDir); } catch { names = []; }
    for (const n of names) { if (!n.endsWith(".json")) { try { sum += fs.statSync(path.join(this.blobDir, n)).size; } catch { /* gone */ } } }
    try { names = fs.readdirSync(this.partDir); } catch { names = []; }
    for (const n of names) {
      if (!n.endsWith(".size")) continue;
      const declared = Number(fs.readFileSync(path.join(this.partDir, n), "utf8"));
      if (Number.isFinite(declared) && declared > 0) sum += declared;
    }
    return sum;
  }

  // Room for `bytes` more, after dropping expired files; refused, never
  // evicting anything still in use.
  _reserve(bytes) {
    if (this.usedBytes() + bytes <= this.maxBytes) return;
    this.prune();
    if (this.usedBytes() + bytes > this.maxBytes) {
      throw new Error("The fleet computer's handoff store is full (1 GB of files from the last two weeks); nothing was kept. Try again later or send a smaller file.");
    }
  }

  _touch(id) {
    const at = new Date(this.now());
    for (const p of [this._dataPath(id), this._metaPath(id)]) {
      try { fs.utimesSync(p, at, at); } catch { /* gone: has() will say so */ }
    }
  }

  has(id) {
    return isBlobId(id) && fs.existsSync(this._dataPath(id)) && fs.existsSync(this._metaPath(id));
  }

  describe(id) {
    if (!this.has(id)) return null;
    const meta = JSON.parse(fs.readFileSync(this._metaPath(id), "utf8"));
    return { name: meta.name, mimeType: meta.mimeType, size: meta.size };
  }

  // The bytes, re-checked against their id: a damaged blob is never sent.
  read(id) {
    if (!this.has(id)) return null;
    const bytes = fs.readFileSync(this._dataPath(id));
    if (sha256Hex(bytes) !== id) return null;
    return { bytes, ...this.describe(id) };
  }

  // Where a blob already went on a given Paseo host, so a retry reuses that
  // upload instead of uploading (and announcing) it twice.
  _uploadKey(serverId, id, name) {
    return sha256Hex(Buffer.from(JSON.stringify([String(serverId ?? ""), id, name]))).slice(0, 40);
  }

  uploadReceipt(serverId, id, name) {
    const file = path.join(this.uploadDir, `${this._uploadKey(serverId, id, name)}.json`);
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
  }

  recordUpload(serverId, id, name, receipt) {
    this._ensure();
    const file = path.join(this.uploadDir, `${this._uploadKey(serverId, id, name)}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ serverId, id, name, ...receipt, at: new Date(this.now()).toISOString() }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  prune() {
    const cutoff = this.now() - KEEP_MS;
    for (const d of [this.blobDir, this.partDir, this.uploadDir]) {
      let names = [];
      try { names = fs.readdirSync(d); } catch { continue; }
      for (const n of names) {
        const p = path.join(d, n);
        try { if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true }); } catch { /* ignore */ }
      }
    }
  }
}

// Owner text longer than a chat message should carry: the text itself goes
// as a Markdown file, byte for byte, and the message says exactly that.
export function longTextFileName(bytes) {
  return `owner-message-${sha256Hex(bytes).slice(0, 12)}.md`;
}

// Which files ride with a send, by content only, in order: the same on the
// main and on the fleet computer, whatever names each side filled in.
export function filesFingerprint(files) {
  if (!Array.isArray(files) || !files.length) return null;
  return sha256Hex(Buffer.from(files.map((f) => String(f?.id ?? "")).join("\n"))).slice(0, 16);
}

// The file a long owner text became: its name is derived from its own bytes,
// so it cannot be confused with a file the owner picked.
export function isLongTextRef(ref) {
  const m = /^owner-message-([0-9a-f]{12})\.md$/.exec(String(ref?.name ?? ""));
  return Boolean(m && isBlobId(ref?.id) && ref.id.startsWith(m[1]));
}

export function longTextPointer(text, id) {
  return `The owner's full message is ${text.length.toLocaleString("en-US")} characters, longer than one chat message, so it is attached as a file instead of being split or shortened. Read the attached file in full: it is the complete text, byte for byte (sha256 ${id}). Nothing else in this message replaces it.`;
}

export function longTextArtifact(store, text) {
  const bytes = Buffer.from(text, "utf8");
  const name = longTextFileName(bytes);
  const blob = store.putBytes(bytes, { name, mimeType: "text/markdown" });
  // Always the name derived from these bytes: if the same text was stored
  // before as a file the owner picked (brief.txt), the reused blob keeps that
  // first name, and the reference would then count as a picked file when the
  // handoff is prepared again (a resume), over the file limit.
  return { message: longTextPointer(text, blob.id), file: { id: blob.id, name } };
}

// Upload bytes to a fleet computer chunk by chunk through `putChunk` (a
// route call), resuming from what it reports. Returns the file reference.
export async function uploadInChunks(putChunk, bytes, { name, mimeType }) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const sha256 = sha256Hex(buf);
  let offset = 0;
  for (let guard = 0; guard < Math.ceil(buf.length / MAX_HANDOFF_CHUNK_BYTES) + 4; guard += 1) {
    const chunk = buf.subarray(offset, offset + MAX_HANDOFF_CHUNK_BYTES);
    const res = await putChunk({ sha256, name, mimeType, size: buf.length, offset, data: chunk.toString("base64") });
    if (res?.status === "complete") return { id: sha256, name };
    const received = Number(res?.received);
    if (!Number.isSafeInteger(received) || received <= offset) throw new Error("The fleet computer stopped accepting the file; nothing was sent.");
    offset = received;
  }
  throw new Error("The file upload did not complete; nothing was sent.");
}

// The lines appended to the message once the files are on the chat's host.
export function attachmentManifest(uploaded) {
  if (!uploaded.length) return "";
  const lines = uploaded.map((f) => `- ${f.name}: ${f.size} bytes, sha256 ${f.id}\n  ${f.path}`);
  return `\n\n---\nAttached by the owner (uploaded to this machine by the Supervisor; check with \`sha256sum\`):\n${lines.join("\n")}`;
}
