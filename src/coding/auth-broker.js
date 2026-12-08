// OAuth / API Credential Broker & Browser Credential Separation (Slice 5A B4.4).
//
// Enforces strict separation between:
// 1. Browser Profile Vault (web UI QA/preview state only)
// 2. OAuth / API Credential Broker (official Google OAuth tokens for Bob Gmail, etc.)
//
// Guarantees:
// - Per-agent / per-project OAuth scope grants (e.g. Bob -> official Gmail scopes only).
// - Real Google OAuth token revocation via GoogleClient.revoke() on disconnect.
// - Explicit guard refusing browser-cookie scraping or opening mail.google.com for Bob.
// - Zero raw refresh/access tokens in tool outputs, errors, or audit logs.

import path from "node:path";
import { FILE_MODE, appendJsonLine, ensureDir, readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { redactCodingText, stripSecretFields } from "./redact.js";

export const GOOGLE_TOOL_SCOPE_MAP = Object.freeze({
  gmail_search: "gmail.readonly",
  gmail_read: "gmail.readonly",
  gmail_create_draft: "gmail.compose",
  gmail_send_message: "gmail.send",
  google_calendar_events: "calendar.events",
  google_calendar_create_event: "calendar.events"
});

export const GMAIL_BLOCKED_HOSTS = Object.freeze([
  "mail.google.com",
  "inbox.google.com"
]);

export class CodingAuthBrokerError extends Error {
  constructor(code, message, { status = 403 } = {}) {
    super(message);
    this.name = "CodingAuthBrokerError";
    this.code = code;
    this.status = status;
  }
}

export function normalizeGoogleScopeName(scope) {
  const raw = String(scope ?? "").trim();
  const prefix = "https://www.googleapis.com/auth/";
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

export function assertBrowserNotUsedForGmail({ agentId = null, url = null, origin = null, expression = null } = {}) {
  const isBob = typeof agentId === "string" && agentId.trim().toLowerCase() === "bob";
  const isNonOwnerAgent = Boolean(agentId && String(agentId).trim().toLowerCase() !== "owner");

  const checkUrl = (candidate) => {
    if (typeof candidate !== "string" || !candidate.trim()) return;
    let parsed;
    try {
      parsed = new URL(candidate.trim());
    } catch {
      return;
    }
    const host = parsed.hostname.toLowerCase();
    const isGmailHost = GMAIL_BLOCKED_HOSTS.includes(host)
      || (host === "accounts.google.com" && (parsed.searchParams.get("service") === "mail" || /mail\.google\.com/i.test(parsed.searchParams.get("continue") || "")));
    if (isGmailHost && (isBob || isNonOwnerAgent || !agentId)) {
      throw new CodingAuthBrokerError(
        "gmail_oauth_required",
        "Gmail access via browser sessions or cookie scraping is forbidden. Use OpenAGI's official Gmail OAuth integration (/integrations/google/connect).",
        { status: 403 }
      );
    }
  };

  checkUrl(url);
  checkUrl(origin);

  if (typeof expression === "string" && /mail\.google\.com|gmail.*cookie|cookie.*gmail/i.test(expression)) {
    throw new CodingAuthBrokerError(
      "gmail_oauth_required",
      "Scraping Gmail browser cookies is forbidden. Use OpenAGI's official Gmail OAuth integration.",
      { status: 403 }
    );
  }
}

function scrubValue(value, secretValues = []) {
  const cleanSecrets = secretValues.filter((s) => typeof s === "string" && s.length >= 6);
  const maskLiterals = (val, depth = 0) => {
    if (val == null) return val;
    if (depth > 12) return "[REDACTED:DEPTH_LIMIT]";
    if (typeof val === "string") {
      let text = redactCodingText(val).text;
      for (const secret of cleanSecrets) {
        if (text.includes(secret)) {
          text = text.split(secret).join("[REDACTED:OAUTH_TOKEN]");
        }
      }
      return text;
    }
    if (Array.isArray(val)) return val.map((item) => maskLiterals(item, depth + 1));
    if (typeof val !== "object") return val;
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = maskLiterals(v, depth + 1);
    }
    return out;
  };
  return stripSecretFields(maskLiterals(value)).value;
}

export class CodingAuthBroker {
  constructor({ dataDir, now = () => Date.now() } = {}) {
    if (!dataDir) throw new Error("CodingAuthBroker requires dataDir.");
    this.dataDir = dataDir;
    this.now = now;
    this.dir = path.join(dataDir, "coding");
    this.grantsPath = path.join(this.dir, "auth-grants.json");
    this.auditPath = path.join(this.dir, "auth-audit.jsonl");
    ensureDir(this.dir);
    const saved = readJsonFile(this.grantsPath, { version: 1, googleDisconnected: false, grants: {} });
    this.googleDisconnected = Boolean(saved?.googleDisconnected);
    this.grants = new Map(Object.entries(saved?.grants ?? {}));
  }

  _key(provider, agentId, projectId = "*") {
    return `${String(provider).toLowerCase()}:${String(agentId).toLowerCase()}:${String(projectId || "*")}`;
  }

  _save() {
    writeJsonAtomic(this.grantsPath, {
      version: 1,
      googleDisconnected: this.googleDisconnected,
      updatedAt: new Date(this.now()).toISOString(),
      grants: Object.fromEntries(this.grants.entries())
    }, FILE_MODE);
  }

  _audit(entry, secretValues = []) {
    const record = scrubValue({
      ts: new Date(this.now()).toISOString(),
      ...entry
    }, secretValues);
    appendJsonLine(this.auditPath, record, FILE_MODE);
    return record;
  }

  grantScopes({ agentId, projectId = "*", provider = "google", scopes = [], actor = "owner" } = {}) {
    if (!agentId || typeof agentId !== "string") {
      throw new CodingAuthBrokerError("invalid_agent_id", "grantScopes requires agentId.", { status: 400 });
    }
    const normalizedScopes = [...new Set((scopes ?? []).map(normalizeGoogleScopeName).filter(Boolean))];
    if (normalizedScopes.length === 0) {
      throw new CodingAuthBrokerError("scopes_required", "grantScopes requires at least one scope.", { status: 400 });
    }
    const key = this._key(provider, agentId, projectId);
    const grant = {
      provider: String(provider).toLowerCase(),
      agentId: String(agentId).trim(),
      projectId: String(projectId || "*"),
      scopes: normalizedScopes,
      grantedBy: actor,
      grantedAt: new Date(this.now()).toISOString(),
      revokedAt: null
    };
    this.grants.set(key, grant);
    if (grant.provider === "google") this.googleDisconnected = false;
    this._save();
    this._audit({
      op: "oauth_scope_granted",
      provider: grant.provider,
      agentId: grant.agentId,
      projectId: grant.projectId,
      scopes: grant.scopes,
      actor
    });
    return { ...grant };
  }

  revokeAgentGrant({ agentId, projectId = "*", provider = "google", actor = "owner" } = {}) {
    const key = this._key(provider, agentId, projectId);
    const existing = this.grants.get(key);
    if (!existing) return { ok: false, revoked: false };
    this.grants.delete(key);
    this._save();
    this._audit({
      op: "oauth_scope_revoked",
      provider: existing.provider,
      agentId: existing.agentId,
      projectId: existing.projectId,
      actor
    });
    return { ok: true, revoked: true };
  }

  listGrants({ agentId = null, provider = null } = {}) {
    const out = [];
    for (const grant of this.grants.values()) {
      if (agentId && grant.agentId.toLowerCase() !== String(agentId).toLowerCase()) continue;
      if (provider && grant.provider !== String(provider).toLowerCase()) continue;
      out.push({ ...grant, scopes: [...grant.scopes] });
    }
    return out;
  }

  authorizeTool({ agentId, projectId = "*", toolName, googleClient = null } = {}) {
    const requiredScope = GOOGLE_TOOL_SCOPE_MAP[toolName];
    if (!requiredScope) {
      throw new CodingAuthBrokerError("unknown_google_tool", `Unknown Google tool '${toolName}'.`, { status: 400 });
    }
    if (this.googleDisconnected || (googleClient && !googleClient.status?.().configured)) {
      throw new CodingAuthBrokerError(
        "oauth_disconnected",
        "Google OAuth is disconnected or revoked. Reconnect via OpenAGI Connections.",
        { status: 401 }
      );
    }
    const specific = this.grants.get(this._key("google", agentId, projectId));
    const wildcard = this.grants.get(this._key("google", agentId, "*"));
    const grant = specific ?? wildcard;
    if (!grant || !grant.scopes.includes(requiredScope)) {
      throw new CodingAuthBrokerError(
        "oauth_scope_denied",
        `Agent '${agentId}' lacks OAuth scope '${requiredScope}' for project '${projectId}'.`,
        { status: 403 }
      );
    }
    return { authorized: true, requiredScope, grant: { ...grant } };
  }

  async invokeGoogleTool({ agentId, projectId = "*", toolName, args = {}, googleClient, registry, context = {} } = {}) {
    const auth = this.authorizeTool({ agentId, projectId, toolName, googleClient });
    const secretValues = [
      googleClient?.env?.GOOGLE_REFRESH_TOKEN,
      googleClient?.env?.GOOGLE_CLIENT_SECRET,
      googleClient?.access?.value
    ].filter(Boolean);

    const rawResult = await registry.invoke(toolName, args, context);
    // Capture any refreshed access token too so it can never leak into outputs or logs.
    if (googleClient?.access?.value) secretValues.push(googleClient.access.value);

    const sanitized = scrubValue(rawResult, secretValues);
    this._audit({
      op: "oauth_tool_invoked",
      provider: "google",
      agentId,
      projectId,
      toolName,
      scope: auth.requiredScope,
      ok: Boolean(sanitized?.ok)
    }, secretValues);
    return sanitized;
  }

  onGoogleDisconnected({ actor = "owner", revoked = false } = {}) {
    this.googleDisconnected = true;
    for (const [key, grant] of [...this.grants.entries()]) {
      if (grant.provider === "google") {
        this.grants.delete(key);
      }
    }
    this._save();
    this._audit({
      op: "google_oauth_disconnected",
      provider: "google",
      actor,
      revoked: Boolean(revoked)
    });
  }

  async disconnectGoogle({ googleClient, actor = "owner", clearCredentials = null } = {}) {
    const secretValues = [
      googleClient?.env?.GOOGLE_REFRESH_TOKEN,
      googleClient?.env?.GOOGLE_CLIENT_SECRET,
      googleClient?.access?.value
    ].filter(Boolean);

    const result = googleClient?.revoke
      ? await googleClient.revoke({ clearCredentials })
      : { disconnected: true, revoked: false };

    this.onGoogleDisconnected({ actor, revoked: Boolean(result?.revoked) });
    return scrubValue(result, secretValues);
  }
}
