// Scoped Browser Profile Vault & immutable secret-scrubbed audit log
// (<dataDir>/coding/browser-profiles/<profileId>/, 0700 dirs / 0600 files).
//
// Enforces:
// - Default ephemeral_qa contexts have zero cookies from saved profiles and wipe on close.
// - Opt-in owner_authorized profiles are scoped strictly by ownerId, projectId,
//   allowedOrigins[], eligibleAgents[], and TTL.
// - Bulk profile/credential imports (Chrome/Safari/Keychain) are explicitly forbidden.
// - Revoke & Logout closes active contexts immediately, deletes userDataDir from disk,
//   and fails closed with 404 profile_revoked on any subsequent attach/reuse.

import fs from "node:fs";
import path from "node:path";
import {
  DIR_MODE,
  FILE_MODE,
  appendJsonLine,
  chmodOwnerOnly,
  ensureDir,
  readJsonFile,
  writeJsonAtomic
} from "../../file-utils.js";
import { redactCodingText, stripSecretFields } from "../redact.js";

export const DEFAULT_PROFILE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PROFILE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const SENSITIVE_AUDIT_KEY_RE = /^(?:password|passwd|otp|totp|mfa|code|cookie|cookies|set-cookie|setcookie|token|access_token|refresh_token|accesstoken|refreshtoken|secret|authorization|keystrokes?|inputvalue|rawtext|credentials?|storagestate)$/i;

export class BrowserProfileError extends Error {
  constructor(code, message, { status = 400, details = null } = {}) {
    super(message);
    this.name = "BrowserProfileError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function isValidProfileId(profileId) {
  if (typeof profileId !== "string") return false;
  if (!PROFILE_ID_RE.test(profileId)) return false;
  if (profileId.includes("..")) return false;
  return true;
}

export function normalizeOrigin(urlOrOrigin) {
  if (typeof urlOrOrigin !== "string" || !urlOrOrigin.trim()) {
    throw new BrowserProfileError("invalid_origin", "Origin must be a non-empty http(s) URL.", { status: 400 });
  }
  let parsed;
  try {
    parsed = new URL(urlOrOrigin.trim());
  } catch {
    throw new BrowserProfileError("invalid_origin", `Invalid origin URL: ${urlOrOrigin}`, { status: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BrowserProfileError("invalid_origin", "Only http: and https: origins are permitted.", { status: 400 });
  }
  if (parsed.username || parsed.password) {
    throw new BrowserProfileError("invalid_origin", "Origins must not contain embedded credentials.", { status: 400 });
  }
  return parsed.origin.toLowerCase();
}

export function sanitizeUrlForAudit(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    // Strip query string, hash fragment, and embedded credentials unconditionally.
    return `${u.origin}${u.pathname}`;
  } catch {
    return null;
  }
}

export function scrubAuditEntry(entry) {
  const walk = (val, depth = 0) => {
    if (val == null) return val;
    if (depth > 8) return "[REDACTED:DEPTH_LIMIT]";
    if (typeof val === "string") {
      return redactCodingText(val).text;
    }
    if (Array.isArray(val)) return val.map((item) => walk(item, depth + 1));
    if (typeof val !== "object") return val;
    const out = {};
    for (const [key, raw] of Object.entries(val)) {
      if (SENSITIVE_AUDIT_KEY_RE.test(key)) continue;
      if (key === "url" && typeof raw === "string") {
        out.url = sanitizeUrlForAudit(raw);
        continue;
      }
      out[key] = walk(raw, depth + 1);
    }
    return out;
  };
  const preScrubbed = walk(entry, 0);
  return stripSecretFields(preScrubbed).value;
}

export class BrowserProfileVault {
  constructor({ dataDir, now = () => Date.now() } = {}) {
    if (!dataDir) throw new Error("BrowserProfileVault requires dataDir.");
    this.dataDir = dataDir;
    this.now = now;
    this.vaultDir = path.join(dataDir, "coding", "browser-profiles");
    this.ephemeralRoot = path.join(this.vaultDir, ".ephemeral");
    this.auditPath = path.join(this.vaultDir, "browser-audit.jsonl");
    this._activeClosers = new Map(); // profileId -> Set<() => Promise<void> | void>
    ensureDir(this.vaultDir, DIR_MODE);
    chmodOwnerOnly(this.vaultDir, DIR_MODE);
  }

  _profileDir(profileId) {
    if (!isValidProfileId(profileId)) {
      throw new BrowserProfileError("invalid_profile_id", `Invalid profileId '${profileId}'.`, { status: 400 });
    }
    return path.join(this.vaultDir, profileId);
  }

  _manifestPath(profileId) {
    return path.join(this._profileDir(profileId), "manifest.json");
  }

  _userDataDir(profileId) {
    return path.join(this._profileDir(profileId), "user-data");
  }

  ephemeralUserDataDir(sessionId) {
    const safe = String(sessionId ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safe) throw new BrowserProfileError("invalid_session_id", "Invalid sessionId for ephemeral context.", { status: 400 });
    const dir = path.join(this.ephemeralRoot, safe);
    ensureDir(this.ephemeralRoot, DIR_MODE);
    ensureDir(dir, DIR_MODE);
    chmodOwnerOnly(dir, DIR_MODE);
    return dir;
  }

  wipeEphemeralDir(sessionId) {
    const safe = String(sessionId ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safe) return false;
    const dir = path.join(this.ephemeralRoot, safe);
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        return true;
      }
    } catch {
      // Best-effort cleanup
    }
    return false;
  }

  createProfile({
    profileId,
    ownerId = "owner",
    projectId,
    allowedOrigins,
    eligibleAgents = [],
    ttlMs = DEFAULT_PROFILE_TTL_MS,
    label = null,
    actor = "owner",
    importFromChrome = false,
    importFromSafari = false,
    sourceProfileDir = null,
    bulkImport = false
  } = {}) {
    if (importFromChrome || importFromSafari || sourceProfileDir || bulkImport) {
      throw new BrowserProfileError(
        "bulk_import_forbidden",
        "Bulk browser profile or keychain imports are forbidden. Sign in interactively via Private Login Mode.",
        { status: 403 }
      );
    }
    if (!isValidProfileId(profileId)) {
      throw new BrowserProfileError("invalid_profile_id", "profileId must be 1-80 alphanumeric/._- characters.", { status: 400 });
    }
    if (typeof projectId !== "string" || !projectId.trim()) {
      throw new BrowserProfileError("project_id_required", "owner_authorized profiles require an explicit projectId.", { status: 400 });
    }
    if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) {
      throw new BrowserProfileError("allowed_origins_required", "owner_authorized profiles require at least one allowedOrigin.", { status: 400 });
    }
    const normalizedOrigins = [...new Set(allowedOrigins.map((o) => normalizeOrigin(o)))];
    const normalizedAgents = Array.isArray(eligibleAgents)
      ? [...new Set(eligibleAgents.map((a) => String(a ?? "").trim()).filter(Boolean))]
      : [];
    const safeTtlMs = Math.max(60_000, Number(ttlMs) || DEFAULT_PROFILE_TTL_MS);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const profileDir = this._profileDir(profileId);
    const userDataDir = this._userDataDir(profileId);
    ensureDir(profileDir, DIR_MODE);
    chmodOwnerOnly(profileDir, DIR_MODE);
    ensureDir(userDataDir, DIR_MODE);
    chmodOwnerOnly(userDataDir, DIR_MODE);

    const manifest = {
      version: 1,
      profileId,
      kind: "owner_authorized",
      label: typeof label === "string" && label.trim() ? label.trim().slice(0, 120) : profileId,
      ownerId: String(ownerId || "owner"),
      projectId: projectId.trim(),
      allowedOrigins: normalizedOrigins,
      eligibleAgents: normalizedAgents,
      status: "active",
      ttlMs: safeTtlMs,
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt: new Date(nowMs + safeTtlMs).toISOString(),
      revokedAt: null,
      loggedOutAt: null,
      wiped: false,
      userDataDir
    };

    writeJsonAtomic(this._manifestPath(profileId), manifest, FILE_MODE);
    this.appendAudit({
      op: "profile_created",
      profileId,
      ownerId: manifest.ownerId,
      projectId: manifest.projectId,
      allowedOrigins: manifest.allowedOrigins,
      eligibleAgents: manifest.eligibleAgents,
      actor
    });
    return this._publicManifest(manifest);
  }

  _publicManifest(manifest) {
    if (!manifest) return null;
    return {
      profileId: manifest.profileId,
      kind: manifest.kind,
      label: manifest.label,
      ownerId: manifest.ownerId,
      projectId: manifest.projectId,
      allowedOrigins: [...(manifest.allowedOrigins ?? [])],
      eligibleAgents: [...(manifest.eligibleAgents ?? [])],
      status: manifest.status,
      ttlMs: manifest.ttlMs,
      createdAt: manifest.createdAt,
      updatedAt: manifest.updatedAt,
      expiresAt: manifest.expiresAt,
      revokedAt: manifest.revokedAt ?? null,
      loggedOutAt: manifest.loggedOutAt ?? null,
      wiped: Boolean(manifest.wiped),
      userDataDirExists: Boolean(manifest.userDataDir && fs.existsSync(manifest.userDataDir))
    };
  }

  _readManifest(profileId) {
    if (!isValidProfileId(profileId)) return null;
    return readJsonFile(this._manifestPath(profileId), null);
  }

  getProfile(profileId) {
    const manifest = this._readManifest(profileId);
    return manifest ? this._publicManifest(manifest) : null;
  }

  getProfileUserDataDir(profileId) {
    const manifest = this._readManifest(profileId);
    if (!manifest) return null;
    return manifest.userDataDir ?? this._userDataDir(profileId);
  }

  listProfiles({ projectId = null, origin = null, includeRevoked = true } = {}) {
    if (!fs.existsSync(this.vaultDir)) return [];
    const normalizedOrigin = origin ? normalizeOrigin(origin) : null;
    const out = [];
    let entries = [];
    try {
      entries = fs.readdirSync(this.vaultDir, { withFileTypes: true });
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (!isValidProfileId(entry.name)) continue;
      const manifest = this._readManifest(entry.name);
      if (!manifest) continue;
      if (projectId && manifest.projectId !== projectId) continue;
      if (normalizedOrigin && !(manifest.allowedOrigins ?? []).includes(normalizedOrigin)) continue;
      if (!includeRevoked && manifest.status !== "active") continue;
      out.push(this._publicManifest(manifest));
    }
    out.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
    return out;
  }

  findMatchingProfile({ ownerId = "owner", projectId = null, agentId = null, origin = null } = {}) {
    const normalizedOrigin = origin ? normalizeOrigin(origin) : null;
    const nowMs = this.now();
    const candidates = this.listProfiles({ projectId: projectId || null, origin: normalizedOrigin, includeRevoked: false });
    for (const prof of candidates) {
      if (prof.status !== "active" || prof.wiped) continue;
      if (prof.expiresAt && Date.parse(prof.expiresAt) <= nowMs) continue;
      if (ownerId && prof.ownerId && prof.ownerId !== ownerId) continue;
      if (projectId && prof.projectId !== projectId) continue;
      if (normalizedOrigin && !(prof.allowedOrigins ?? []).includes(normalizedOrigin)) continue;
      const eligible = Array.isArray(prof.eligibleAgents) ? prof.eligibleAgents : [];
      if (agentId && agentId !== "owner" && eligible.length > 0 && !eligible.includes(agentId)) continue;
      return prof;
    }
    return null;
  }

  touchOrUpsertProfile({
    profileId,
    ownerId = "owner",
    projectId,
    allowedOrigins,
    eligibleAgents = [],
    ttlMs = DEFAULT_PROFILE_TTL_MS,
    label = null,
    actor = "owner"
  } = {}) {
    const existing = this._readManifest(profileId);
    if (
      existing
      && existing.status === "active"
      && !existing.wiped
      && existing.ownerId === String(ownerId || "owner")
      && existing.projectId === String(projectId || "").trim()
    ) {
      const normalizedOrigins = Array.isArray(allowedOrigins)
        ? allowedOrigins.map((o) => normalizeOrigin(o))
        : [];
      const normalizedAgents = Array.isArray(eligibleAgents)
        ? eligibleAgents.map((a) => String(a ?? "").trim()).filter(Boolean)
        : [];
      const safeTtlMs = Math.max(60_000, Number(ttlMs) || DEFAULT_PROFILE_TTL_MS);
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      existing.allowedOrigins = [...new Set([...(existing.allowedOrigins ?? []), ...normalizedOrigins])];
      existing.eligibleAgents = [...new Set([...(existing.eligibleAgents ?? []), ...normalizedAgents])];
      if (typeof label === "string" && label.trim()) existing.label = label.trim().slice(0, 120);
      existing.ttlMs = safeTtlMs;
      existing.updatedAt = nowIso;
      existing.expiresAt = new Date(nowMs + safeTtlMs).toISOString();
      const userDataDir = existing.userDataDir ?? this._userDataDir(profileId);
      ensureDir(userDataDir, DIR_MODE);
      chmodOwnerOnly(userDataDir, DIR_MODE);
      writeJsonAtomic(this._manifestPath(profileId), existing, FILE_MODE);
      this.appendAudit({
        op: "profile_refreshed",
        profileId,
        ownerId: existing.ownerId,
        projectId: existing.projectId,
        allowedOrigins: existing.allowedOrigins,
        eligibleAgents: existing.eligibleAgents,
        actor
      });
      return this._publicManifest(existing);
    }
    return this.createProfile({
      profileId,
      ownerId,
      projectId,
      allowedOrigins,
      eligibleAgents,
      ttlMs,
      label,
      actor
    });
  }

  authorizeAccess({ profileId, ownerId = "owner", projectId = null, agentId = null, origin = null } = {}) {
    const manifest = this._readManifest(profileId);
    if (!manifest) {
      throw new BrowserProfileError("profile_not_found", `Browser profile '${profileId}' was not found.`, { status: 404 });
    }
    if (manifest.status === "revoked" || manifest.status === "logged_out" || manifest.wiped) {
      throw new BrowserProfileError("profile_revoked", `Browser profile '${profileId}' has been revoked.`, { status: 404 });
    }
    if (manifest.expiresAt && Date.parse(manifest.expiresAt) <= this.now()) {
      throw new BrowserProfileError("profile_expired", `Browser profile '${profileId}' has expired.`, { status: 403 });
    }
    if (ownerId && manifest.ownerId && manifest.ownerId !== ownerId) {
      throw new BrowserProfileError("profile_scope_denied", `Profile '${profileId}' belongs to a different owner.`, { status: 403 });
    }
    if (!projectId || manifest.projectId !== projectId) {
      throw new BrowserProfileError(
        "profile_scope_denied",
        `Profile '${profileId}' is scoped to project '${manifest.projectId}', not '${projectId ?? "none"}'.`,
        { status: 403 }
      );
    }
    if (agentId && agentId !== "owner") {
      const eligible = Array.isArray(manifest.eligibleAgents) ? manifest.eligibleAgents : [];
      if (!eligible.includes(agentId)) {
        throw new BrowserProfileError(
          "profile_scope_denied",
          `Agent '${agentId}' is not in eligibleAgents for profile '${profileId}'.`,
          { status: 403 }
        );
      }
    }
    if (origin) {
      const normalized = normalizeOrigin(origin);
      if (!(manifest.allowedOrigins ?? []).includes(normalized)) {
        throw new BrowserProfileError(
          "profile_scope_denied",
          `Origin '${normalized}' is not in allowedOrigins for profile '${profileId}'.`,
          { status: 403 }
        );
      }
    }
    const userDataDir = manifest.userDataDir ?? this._userDataDir(profileId);
    ensureDir(userDataDir, DIR_MODE);
    chmodOwnerOnly(userDataDir, DIR_MODE);
    return {
      allowed: true,
      profile: this._publicManifest(manifest),
      userDataDir
    };
  }

  checkOriginAllowed(profileId, urlOrOrigin) {
    const manifest = this._readManifest(profileId);
    if (!manifest) {
      throw new BrowserProfileError("profile_not_found", `Browser profile '${profileId}' was not found.`, { status: 404 });
    }
    if (manifest.status !== "active" || manifest.wiped) {
      throw new BrowserProfileError("profile_revoked", `Browser profile '${profileId}' has been revoked.`, { status: 404 });
    }
    const normalized = normalizeOrigin(urlOrOrigin);
    if (!(manifest.allowedOrigins ?? []).includes(normalized)) {
      throw new BrowserProfileError(
        "profile_scope_denied",
        `Navigation to '${normalized}' refused: not in allowedOrigins for profile '${profileId}'.`,
        { status: 403 }
      );
    }
    return normalized;
  }

  registerActiveContext(profileId, closeFn) {
    if (!profileId || typeof closeFn !== "function") return;
    let set = this._activeClosers.get(profileId);
    if (!set) {
      set = new Set();
      this._activeClosers.set(profileId, set);
    }
    set.add(closeFn);
  }

  unregisterActiveContext(profileId, closeFn) {
    const set = this._activeClosers.get(profileId);
    if (!set) return;
    set.delete(closeFn);
    if (set.size === 0) this._activeClosers.delete(profileId);
  }

  async _closeActiveContexts(profileId, reason) {
    const set = this._activeClosers.get(profileId);
    if (!set || set.size === 0) return 0;
    const closers = [...set];
    this._activeClosers.delete(profileId);
    let closed = 0;
    for (const fn of closers) {
      try {
        await fn(reason);
        closed += 1;
      } catch {
        // Best-effort close
      }
    }
    return closed;
  }

  async revokeProfile(profileId, { actor = "owner", reason = "owner_revoked" } = {}) {
    const manifest = this._readManifest(profileId);
    if (!manifest) {
      throw new BrowserProfileError("profile_not_found", `Browser profile '${profileId}' was not found.`, { status: 404 });
    }
    const closedContexts = await this._closeActiveContexts(profileId, "profile_revoked");
    const nowIso = new Date(this.now()).toISOString();
    manifest.status = "revoked";
    manifest.revokedAt = manifest.revokedAt ?? nowIso;
    manifest.updatedAt = nowIso;
    writeJsonAtomic(this._manifestPath(profileId), manifest, FILE_MODE);
    this.appendAudit({
      op: "profile_revoked",
      profileId,
      projectId: manifest.projectId,
      actor,
      reason,
      closedContexts
    });
    return {
      ok: true,
      profile: this._publicManifest(manifest),
      closedContexts
    };
  }

  async logoutProfile(profileId, { actor = "owner", reason = "owner_logout_wipe" } = {}) {
    const manifest = this._readManifest(profileId);
    if (!manifest) {
      throw new BrowserProfileError("profile_not_found", `Browser profile '${profileId}' was not found.`, { status: 404 });
    }
    const closedContexts = await this._closeActiveContexts(profileId, "profile_logged_out");
    const userDataDir = manifest.userDataDir ?? this._userDataDir(profileId);
    let deletedUserData = false;
    if (userDataDir && fs.existsSync(userDataDir)) {
      fs.rmSync(userDataDir, { recursive: true, force: true });
      deletedUserData = !fs.existsSync(userDataDir);
    }
    const nowIso = new Date(this.now()).toISOString();
    manifest.status = "revoked";
    manifest.revokedAt = manifest.revokedAt ?? nowIso;
    manifest.loggedOutAt = nowIso;
    manifest.wiped = true;
    manifest.updatedAt = nowIso;
    writeJsonAtomic(this._manifestPath(profileId), manifest, FILE_MODE);
    this.appendAudit({
      op: "profile_logged_out",
      profileId,
      projectId: manifest.projectId,
      actor,
      reason,
      closedContexts,
      deletedUserData
    });
    return {
      ok: true,
      profile: this._publicManifest(manifest),
      closedContexts,
      deletedUserData
    };
  }

  appendAudit(entry) {
    const record = scrubAuditEntry({
      ts: new Date(this.now()).toISOString(),
      ...entry
    });
    appendJsonLine(this.auditPath, record, FILE_MODE);
    return record;
  }

  readAudit({ limit = 200, sessionId = null, profileId = null } = {}) {
    if (!fs.existsSync(this.auditPath)) return [];
    let raw = "";
    try {
      raw = fs.readFileSync(this.auditPath, "utf8");
    } catch {
      return [];
    }
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const parsed = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (sessionId && obj.sessionId !== sessionId) continue;
        if (profileId && obj.profileId !== profileId) continue;
        parsed.push(obj);
      } catch {
        // Skip malformed line
      }
    }
    const max = Math.max(1, Math.min(2000, Number(limit) || 200));
    return parsed.slice(-max);
  }
}
