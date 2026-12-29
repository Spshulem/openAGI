// BrowserSessionBroker (Slice 5A B4.1 / B4.2):
// Single-writer fencing lease & Private Login Blindfold for Unified Coding Workspace.
//
// Control states:
//   agent_control | human_control | human_private_login | revoked
//
// Hard invariants:
// - Integrates WriterLeaseManager (src/coding/leases.js) with monotonic fencingToken.
// - During `human_private_login`, ALL agent input (click, type, fill, evaluate,
//   navigate, upload, pressKey, scroll) AND observation (snapshot, screenshot, logs)
//   fail closed with `423 human_private_login_active`.
// - Zero keystrokes, passwords, OTPs, cookies, or query strings written to audit
//   logs or event streams during Private Login.
// - Handback bumps fencingToken and emits `{ op: "private_login_completed", origin, title }`
//   stripping query strings, hash fragments, OAuth code/state, and Set-Cookie.
// - Refuses mail.google.com / Gmail browser cookie scraping for Bob (`403 gmail_oauth_required`).

import crypto from "node:crypto";
import path from "node:path";
import { assertBrowserNotUsedForGmail } from "../auth-broker.js";
import { WriterLeaseManager } from "../leases.js";
import { redactCodingText, stripSecretFields } from "../redact.js";
import { CdpBrowserEngine, assertAgentExpressionSafe } from "./cdp-engine.js";
import { PreviewProxy, validateLoopbackPreviewUrl } from "./preview-proxy.js";
import { BrowserProfileVault, normalizeOrigin } from "./profiles.js";

export const CONTROL_MODES = Object.freeze([
  "agent_control",
  "human_control",
  "human_private_login",
  "revoked"
]);

const AGENT_INPUT_OPS = new Set([
  "click",
  "type",
  "fill",
  "evaluate",
  "navigate",
  "upload",
  "pressKey",
  "scroll",
  "touch"
]);

const AGENT_OBSERVE_OPS = new Set([
  "snapshot",
  "screenshot",
  "logs"
]);

export class BrowserBrokerError extends Error {
  constructor(code, message, { status = 400, details = null } = {}) {
    super(message);
    this.name = "BrowserBrokerError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function sanitizeHandbackTarget(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { origin: null, pathname: null };
  }
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return { origin: null, pathname: null };
    }
    return {
      origin: u.origin,
      pathname: u.pathname || "/"
    };
  } catch {
    return { origin: null, pathname: null };
  }
}

function leaseKeyFor(sessionId) {
  return `browser:${sessionId}`;
}

export class BrowserSessionBroker {
  constructor({
    dataDir,
    leaseManager = null,
    vault = null,
    engine = null,
    steelAdapter = null,
    defaultEngine = "cdp",
    previewProxy = null,
    onEvent = null,
    now = () => Date.now()
  } = {}) {
    if (!dataDir) throw new Error("BrowserSessionBroker requires dataDir.");
    this.dataDir = dataDir;
    this.now = now;
    this.leaseManager = leaseManager ?? new WriterLeaseManager({ dir: path.join(dataDir, "coding", "leases"), now });
    this.vault = vault ?? new BrowserProfileVault({ dataDir, now });
    // Prefer a real Chromium/CDP session so OAuth, JavaScript applications,
    // screencast input, and Private Login behave like a browser. CdpBrowserEngine
    // retains its deterministic HTTP driver as the fallback when this host has
    // no browser binary (including CI).
    this.engine = engine ?? new CdpBrowserEngine();
    this.steelAdapter = steelAdapter;
    this.defaultEngine = defaultEngine;
    this.previewProxy = previewProxy ?? new PreviewProxy();
    this.onEvent = onEvent;
    this.sessions = new Map(); // sessionId -> internal session record
  }

  _rotateLease(session, holderKind) {
    const key = leaseKeyFor(session.sessionId);
    if (session.lease) {
      this.leaseManager.release({ chatId: key, leaseId: session.lease.leaseId });
    }
    const nextLease = this.leaseManager.acquire({
      chatId: key,
      holderKind,
      hostNodeId: session.hostNodeId ?? "local",
      requestId: `breq_${crypto.randomUUID()}`
    });
    session.lease = nextLease;
    session.fencingToken = nextLease.fencingToken;
    return nextLease;
  }

  _emitEvent(payload) {
    try {
      this.onEvent?.("coding-browser", stripSecretFields(payload).value);
    } catch {
      // Never fail broker operations due to event listener errors
    }
  }

  _broadcast(session, message) {
    for (const listener of session.subscribers) {
      try {
        listener(message);
      } catch {
        // Ignore broken viewer callbacks
      }
    }
  }

  _publicSession(session, { includePrivateUrl = false } = {}) {
    if (!session) return null;
    const hideUrl = session.controlMode === "human_private_login" && !includePrivateUrl;
    const sanitized = sanitizeHandbackTarget(session.currentUrl);
    return {
      sessionId: session.sessionId,
      chatId: session.chatId,
      projectId: session.projectId,
      ownerId: session.ownerId,
      agentId: session.agentId,
      profileKind: session.profileKind,
      profileId: session.profileId,
      engineKind: session.engineKind,
      controlMode: session.controlMode,
      fencingToken: session.fencingToken,
      origin: sanitized.origin,
      url: hideUrl ? (sanitized.origin ?? "about:blank") : (sanitized.origin ? `${sanitized.origin}${sanitized.pathname}` : session.currentUrl),
      title: hideUrl ? "Private Login Active" : session.currentTitle,
      previewOrigin: session.previewOrigin,
      previewPath: session.previewOrigin ? `/coding/api/browser/preview/${session.sessionId}/` : null,
      streamPath: `/coding/api/browser/sessions/${session.sessionId}/stream`,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      revokedAt: session.revokedAt ?? null
    };
  }

  _requireSession(sessionId, { allowRevoked = false } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new BrowserBrokerError("session_not_found", `Browser session '${sessionId}' was not found.`, { status: 404 });
    }
    if (!allowRevoked && session.controlMode === "revoked") {
      throw new BrowserBrokerError("session_revoked", `Browser session '${sessionId}' has been revoked or closed.`, { status: 404 });
    }
    return session;
  }

  listSessions({ chatId = null, projectId = null, includeRevoked = false } = {}) {
    const out = [];
    for (const s of this.sessions.values()) {
      if (chatId && s.chatId !== chatId) continue;
      if (projectId && s.projectId !== projectId) continue;
      if (!includeRevoked && s.controlMode === "revoked") continue;
      out.push(this._publicSession(s));
    }
    return out;
  }

  getSession(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? this._publicSession(s) : null;
  }

  async openSession({
    chatId = null,
    projectId = null,
    ownerId = "owner",
    agentId = null,
    profileId = null,
    autoReuseProfile = false,
    initialUrl = null,
    previewOrigin = null,
    engine = this.defaultEngine,
    viewport = { width: 1280, height: 800 },
    hostNodeId = "local",
    actor = "owner"
  } = {}) {
    // 1. Bob Gmail Guard — explicitly refuse mail.google.com / Gmail cookie scraping.
    assertBrowserNotUsedForGmail({ agentId, url: initialUrl, origin: previewOrigin });

    // 2. Preview loopback validation if previewOrigin is provided.
    let validatedPreviewOrigin = null;
    if (previewOrigin) {
      validatedPreviewOrigin = validateLoopbackPreviewUrl(previewOrigin).origin;
    } else if (initialUrl) {
      try {
        validatedPreviewOrigin = validateLoopbackPreviewUrl(initialUrl).origin;
      } catch {
        validatedPreviewOrigin = null;
      }
    }

    const sessionId = `bsess_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

    // 3. Profile resolution: default ephemeral_qa vs explicit or opt-in autoReuseProfile owner_authorized.
    let effectiveProfileId = profileId ?? null;
    if (!effectiveProfileId && autoReuseProfile === true && projectId && initialUrl) {
      const origin = sanitizeHandbackTarget(initialUrl).origin;
      const match = origin ? this.vault.findMatchingProfile({ ownerId, projectId, agentId, origin }) : null;
      if (match?.profileId) {
        effectiveProfileId = match.profileId;
      }
    }
    let profileKind = "ephemeral_qa";
    let userDataDir = null;
    if (effectiveProfileId) {
      const origin = initialUrl ? normalizeOrigin(initialUrl) : null;
      const auth = this.vault.authorizeAccess({
        profileId: effectiveProfileId,
        ownerId,
        projectId,
        agentId,
        origin
      });
      profileKind = "owner_authorized";
      userDataDir = auth.userDataDir;
    } else {
      userDataDir = this.vault.ephemeralUserDataDir(sessionId);
    }

    // 4. Select engine (local CDP primary vs optional self-hosted Steel CDP adapter).
    let targetEngine = this.engine;
    if (engine === "steel") {
      if (!this.steelAdapter) {
        throw new BrowserBrokerError("steel_adapter_unavailable", "Self-hosted Steel CDP adapter is not configured.", { status: 503 });
      }
      targetEngine = this.steelAdapter;
    }

    const page = await targetEngine.launchSession({
      sessionId,
      kind: profileKind,
      userDataDir,
      initialUrl,
      viewport
    });
    const pageState = await page.getState();

    const nowIso = new Date(this.now()).toISOString();
    const session = {
      sessionId,
      chatId,
      projectId,
      ownerId,
      agentId,
      profileKind,
      profileId: effectiveProfileId,
      userDataDir,
      ephemeralUserDataDir: profileKind === "ephemeral_qa",
      engineKind: page.engineKind ?? engine,
      controlMode: "agent_control",
      lease: null,
      fencingToken: 0,
      hostNodeId,
      currentUrl: pageState?.url || initialUrl || "about:blank",
      currentTitle: pageState?.title || "",
      previewOrigin: validatedPreviewOrigin,
      page,
      subscribers: new Set(),
      screencastActive: false,
      lastFrame: null,
      profileCloser: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      revokedAt: null
    };

    this._rotateLease(session, "browser:agent_control");
    this.sessions.set(sessionId, session);

    if (effectiveProfileId) {
      const closer = async (reason) => {
        await this._revokeSessionInternal(session, { actor: "vault", reason: reason || "profile_revoked" });
      };
      session.profileCloser = closer;
      this.vault.registerActiveContext(effectiveProfileId, closer);
    }

    this.vault.appendAudit({
      op: effectiveProfileId ? "profile_reused" : "session_opened",
      sessionId,
      chatId,
      projectId,
      agentId,
      profileKind,
      profileId: effectiveProfileId,
      origin: sanitizeHandbackTarget(session.currentUrl).origin,
      controlMode: session.controlMode,
      fencingToken: session.fencingToken,
      actor
    });

    const pub = this._publicSession(session);
    this._emitEvent({ op: "session_opened", ...pub });
    return pub;
  }

  async takeover(sessionId, { actor = "owner", device = "web" } = {}) {
    const session = this._requireSession(sessionId);
    session.controlMode = "human_control";
    this._rotateLease(session, "browser:human_control");
    session.updatedAt = new Date(this.now()).toISOString();

    this.vault.appendAudit({
      op: "human_takeover",
      sessionId,
      chatId: session.chatId,
      profileId: session.profileId,
      actor,
      device,
      fencingToken: session.fencingToken
    });

    const pub = this._publicSession(session);
    this._broadcast(session, { type: "state", session: pub });
    this._emitEvent({ op: "human_takeover", sessionId, chatId: session.chatId, fencingToken: session.fencingToken, device });
    return pub;
  }

  async startPrivateLogin(sessionId, { actor = "owner", device = "iphone" } = {}) {
    const session = this._requireSession(sessionId);
    session.controlMode = "human_private_login";
    this._rotateLease(session, "browser:human_private_login");
    session.updatedAt = new Date(this.now()).toISOString();

    // Never log full URLs or secrets when entering Private Login Mode.
    this.vault.appendAudit({
      op: "private_login_started",
      sessionId,
      chatId: session.chatId,
      profileId: session.profileId,
      origin: sanitizeHandbackTarget(session.currentUrl).origin,
      actor,
      device,
      fencingToken: session.fencingToken
    });

    const pub = this._publicSession(session);
    this._broadcast(session, { type: "state", session: pub });
    this._emitEvent({
      op: "private_login_started",
      sessionId,
      chatId: session.chatId,
      origin: sanitizeHandbackTarget(session.currentUrl).origin,
      fencingToken: session.fencingToken
    });
    return pub;
  }

  async handback(sessionId, { actor = "owner", device = "iphone", persistProfile = true } = {}) {
    const session = this._requireSession(sessionId);
    const wasPrivateLogin = session.controlMode === "human_private_login";
    session.controlMode = "agent_control";
    session.lastFrame = null;
    this._rotateLease(session, "browser:agent_control");
    const pageState = await session.page.getState();
    session.currentUrl = pageState?.url || session.currentUrl;
    session.currentTitle = pageState?.title || session.currentTitle;
    session.updatedAt = new Date(this.now()).toISOString();

    // Sanitized handback: strip query strings, hash fragments, OAuth code/state, and Set-Cookie.
    const sanitized = sanitizeHandbackTarget(session.currentUrl);
    const safeTitle = redactCodingText(session.currentTitle || "").text;

    // Auto-persist Private Login sessions into a scoped owner_authorized profile (30d TTL)
    // so logins survive session close and daemon restarts while keeping the original
    // .ephemeral directory flag intact so closing still wipes temp files.
    let savedProfileId = null;
    if (wasPrivateLogin && persistProfile !== false && session.projectId && sanitized.origin) {
      let gmailBlocked = false;
      try {
        assertBrowserNotUsedForGmail({ agentId: session.agentId, url: session.currentUrl, origin: sanitized.origin });
      } catch {
        gmailBlocked = true;
      }
      if (!gmailBlocked) {
        try {
          const slug = (val, maxLen) => String(val ?? "")
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, "-")
            .replace(/\.{2,}/g, ".")
            .replace(/^-+|-+$/g, "")
            .slice(0, maxLen) || "default";
          const host = new URL(sanitized.origin).host;
          const targetProfileId = session.profileId || `auto-${slug(session.projectId, 28)}-${slug(host, 36)}`;
          const eligibleAgents = [...new Set([session.agentId, "codex", "claude", "antigravity"].filter(Boolean))];
          const profile = this.vault.touchOrUpsertProfile({
            profileId: targetProfileId,
            ownerId: session.ownerId,
            projectId: session.projectId,
            allowedOrigins: [sanitized.origin],
            eligibleAgents,
            label: `${session.projectId} (${host})`,
            actor
          });
          const targetDir = this.vault.getProfileUserDataDir(profile.profileId);
          if (typeof session.page.exportStateTo === "function") {
            await session.page.exportStateTo(targetDir, { allowedOrigins: profile.allowedOrigins });
          }
          if (session.profileId && session.profileCloser && session.profileId !== profile.profileId) {
            this.vault.unregisterActiveContext(session.profileId, session.profileCloser);
            session.profileCloser = null;
          }
          session.profileId = profile.profileId;
          session.profileKind = "owner_authorized";
          if (!session.profileCloser) {
            const closer = async (reason) => {
              await this._revokeSessionInternal(session, { actor: "vault", reason: reason || "profile_revoked" });
            };
            session.profileCloser = closer;
            this.vault.registerActiveContext(profile.profileId, closer);
          }
          savedProfileId = profile.profileId;
          this.vault.appendAudit({
            op: "profile_auto_saved_on_handback",
            sessionId,
            chatId: session.chatId,
            profileId: profile.profileId,
            projectId: profile.projectId,
            allowedOrigins: profile.allowedOrigins,
            actor,
            device
          });
        } catch {
          // Non-fatal: handback must still complete even if auto-save fails.
        }
      }
    }

    const handbackEvent = {
      op: wasPrivateLogin ? "private_login_completed" : "handback_completed",
      sessionId,
      chatId: session.chatId,
      origin: sanitized.origin,
      title: safeTitle,
      fencingToken: session.fencingToken,
      ...(savedProfileId ? { savedProfileId } : {})
    };

    this.vault.appendAudit({
      ...handbackEvent,
      profileId: session.profileId,
      actor,
      device
    });

    const pub = this._publicSession(session);
    this._broadcast(session, { type: "state", session: pub, event: handbackEvent });
    this._emitEvent(handbackEvent);
    return { session: pub, event: handbackEvent, ...(savedProfileId ? { savedProfileId } : {}) };
  }

  async humanInput(sessionId, input = {}, { actor = "owner", device = "iphone" } = {}) {
    const session = this._requireSession(sessionId);
    if (session.controlMode !== "human_control" && session.controlMode !== "human_private_login") {
      throw new BrowserBrokerError(
        "human_control_required",
        "Take Control or start Private Login before sending direct human input.",
        { status: 409 }
      );
    }
    const op = String(input.op ?? "").trim();
    if (!op) throw new BrowserBrokerError("invalid_input_op", "Human input requires an op.", { status: 400 });

    if (op === "navigate") {
      if (session.profileId) {
        this.vault.checkOriginAllowed(session.profileId, input.url);
      }
    }

    let result;
    switch (op) {
      case "navigate":
        result = await session.page.navigate(input.url);
        break;
      case "click":
        result = await session.page.click(input);
        break;
      case "touch":
        result = await session.page.touch(input);
        break;
      case "fill":
        result = await session.page.fill(input);
        break;
      case "type":
        result = await session.page.type(input);
        break;
      case "pressKey":
        result = await session.page.pressKey(input);
        break;
      case "scroll":
        result = await session.page.scroll(input);
        break;
      default:
        throw new BrowserBrokerError("unsupported_input_op", `Unsupported human input op '${op}'.`, { status: 400 });
    }

    const pageState = await session.page.getState();
    session.currentUrl = pageState?.url || session.currentUrl;
    session.currentTitle = pageState?.title || session.currentTitle;
    session.updatedAt = new Date(this.now()).toISOString();

    // HARD INVARIANT: During human_private_login, zero keystrokes, passwords, OTPs,
    // form values, or query strings may be written to audit logs or events!
    if (session.controlMode !== "human_private_login") {
      this.vault.appendAudit({
        op: "human_input",
        inputOp: op,
        sessionId,
        actor,
        device,
        origin: sanitizeHandbackTarget(session.currentUrl).origin
      });
    }

    return {
      ok: true,
      op,
      controlMode: session.controlMode,
      origin: sanitizeHandbackTarget(session.currentUrl).origin,
      title: session.controlMode === "human_private_login" ? "Private Login Active" : session.currentTitle,
      ...(op === "navigate" && result?.status ? { status: result.status } : {})
    };
  }

  async agentAction(sessionId, { op, params = {}, agentId = null, fencingToken = null } = {}) {
    const session = this._requireSession(sessionId);
    const effectiveAgent = agentId ?? session.agentId;

    // 1. HARD PRIVATE LOGIN BLINDFOLD — block ALL input AND observation ops with 423.
    if (session.controlMode === "human_private_login") {
      throw new BrowserBrokerError(
        "human_private_login_active",
        `Agent browser operation '${op}' refused while human Private Login Mode is active.`,
        { status: 423 }
      );
    }

    // 2. Human Control lease gate — block agent actions while owner holds control.
    if (session.controlMode === "human_control") {
      throw new BrowserBrokerError(
        "human_control_active",
        `Agent browser operation '${op}' refused while owner holds interactive control.`,
        { status: 423 }
      );
    }

    // 3. Monotonic fencing token check when caller supplies one.
    if (fencingToken != null) {
      this.leaseManager.assertValid({ chatId: leaseKeyFor(sessionId), fencingToken });
    }

    if (!AGENT_INPUT_OPS.has(op) && !AGENT_OBSERVE_OPS.has(op)) {
      throw new BrowserBrokerError("unsupported_browser_op", `Unsupported agent browser op '${op}'.`, { status: 400 });
    }

    // 4. Bob Gmail Guard & origin scope enforcement.
    if (op === "navigate") {
      assertBrowserNotUsedForGmail({ agentId: effectiveAgent, url: params?.url });
      if (session.profileId) {
        this.vault.checkOriginAllowed(session.profileId, params?.url);
      }
    }
    if (op === "evaluate") {
      assertBrowserNotUsedForGmail({ agentId: effectiveAgent, expression: params?.expression });
      assertAgentExpressionSafe(params?.expression);
    }

    // 5. Re-verify profile is not revoked before acting on an owner_authorized session.
    if (session.profileId) {
      const prof = this.vault.getProfile(session.profileId);
      if (!prof || prof.status !== "active" || prof.wiped) {
        throw new BrowserBrokerError("profile_revoked", `Profile '${session.profileId}' has been revoked.`, { status: 404 });
      }
    }

    let raw;
    switch (op) {
      case "navigate":
        raw = await session.page.navigate(params.url);
        break;
      case "snapshot":
        raw = await session.page.snapshot();
        break;
      case "screenshot":
        raw = await session.page.screenshot();
        break;
      case "logs":
        raw = await session.page.logs();
        break;
      case "click":
        raw = await session.page.click(params);
        break;
      case "touch":
        raw = await session.page.touch(params);
        break;
      case "fill":
        raw = await session.page.fill(params);
        break;
      case "type":
        raw = await session.page.type(params);
        break;
      case "pressKey":
        raw = await session.page.pressKey(params);
        break;
      case "scroll":
        raw = await session.page.scroll(params);
        break;
      case "upload":
        raw = await session.page.upload(params);
        break;
      case "evaluate":
        raw = await session.page.evaluate({ expression: params.expression, mode: "agent" });
        break;
      default:
        throw new BrowserBrokerError("unsupported_browser_op", `Unsupported op '${op}'.`, { status: 400 });
    }

    const pageState = await session.page.getState();
    session.currentUrl = pageState?.url || session.currentUrl;
    session.currentTitle = pageState?.title || session.currentTitle;
    session.updatedAt = new Date(this.now()).toISOString();

    this.vault.appendAudit({
      op: `agent_${op}`,
      sessionId,
      chatId: session.chatId,
      agentId: effectiveAgent,
      profileId: session.profileId,
      origin: sanitizeHandbackTarget(session.currentUrl).origin,
      fencingToken: session.fencingToken
    });

    if (op === "screenshot") {
      return {
        mimeType: raw.mimeType,
        dataBase64: raw.dataBase64,
        width: raw.width,
        height: raw.height,
        fencingToken: session.fencingToken
      };
    }
    return {
      ...stripSecretFields(raw).value,
      fencingToken: session.fencingToken
    };
  }

  async saveSessionAsProfile(sessionId, {
    profileId,
    projectId,
    allowedOrigins,
    eligibleAgents = [],
    ttlMs,
    label = null,
    ownerId = "owner",
    actor = "owner"
  } = {}) {
    const session = this._requireSession(sessionId);
    const effectiveProjectId = projectId || session.projectId;
    const currentOrigin = sanitizeHandbackTarget(session.currentUrl).origin;
    const origins = Array.isArray(allowedOrigins) && allowedOrigins.length > 0
      ? allowedOrigins
      : (currentOrigin ? [currentOrigin] : []);

    const profile = this.vault.createProfile({
      profileId,
      ownerId,
      projectId: effectiveProjectId,
      allowedOrigins: origins,
      eligibleAgents,
      ttlMs,
      label,
      actor
    });

    const targetDir = this.vault.getProfileUserDataDir(profile.profileId);
    if (typeof session.page.exportStateTo === "function") {
      await session.page.exportStateTo(targetDir, { allowedOrigins: profile.allowedOrigins });
    }

    // Bind current session to the saved profile so Revoke/Logout closes it immediately.
    if (session.profileId && session.profileCloser) {
      this.vault.unregisterActiveContext(session.profileId, session.profileCloser);
    }
    session.profileId = profile.profileId;
    session.profileKind = "owner_authorized";
    const closer = async (reason) => {
      await this._revokeSessionInternal(session, { actor: "vault", reason: reason || "profile_revoked" });
    };
    session.profileCloser = closer;
    this.vault.registerActiveContext(profile.profileId, closer);

    this.vault.appendAudit({
      op: "profile_saved_from_session",
      sessionId,
      profileId: profile.profileId,
      projectId: profile.projectId,
      allowedOrigins: profile.allowedOrigins,
      eligibleAgents: profile.eligibleAgents,
      actor
    });

    return { profile, session: this._publicSession(session) };
  }

  async proxyPreview(sessionId, { subPath = "/", search = "", method = "GET", headers = {} } = {}) {
    const session = this._requireSession(sessionId);
    const targetOrigin = session.previewOrigin || sanitizeHandbackTarget(session.currentUrl).origin;
    if (!targetOrigin) {
      throw new BrowserBrokerError("preview_origin_unavailable", "Session has no loopback preview origin.", { status: 404 });
    }
    return this.previewProxy.forward({
      targetOrigin,
      subPath,
      search,
      method,
      headers,
      privateLoginActive: session.controlMode === "human_private_login"
    });
  }

  async subscribe(sessionId, listener) {
    const session = this._requireSession(sessionId);
    session.subscribers.add(listener);
    if (!session.screencastActive && typeof session.page.startScreencast === "function") {
      session.screencastActive = true;
      await session.page.startScreencast((frame) => {
        const msg = {
          type: "frame",
          mimeType: frame.mimeType,
          dataBase64: frame.dataBase64,
          width: frame.width,
          height: frame.height,
          ts: frame.ts ?? Date.now()
        };
        session.lastFrame = msg;
        // Frames go ONLY to authenticated owner/phone WS subscribers, never to agent buffers.
        this._broadcast(session, msg);
      });
    } else if (session.lastFrame) {
      try { listener(session.lastFrame); } catch { /* ignore */ }
    } else if (typeof session.page.screenshot === "function") {
      try {
        const shot = await session.page.screenshot();
        const msg = {
          type: "frame",
          mimeType: shot.mimeType,
          dataBase64: shot.dataBase64,
          width: shot.width,
          height: shot.height,
          ts: Date.now()
        };
        session.lastFrame = msg;
        listener(msg);
      } catch { /* ignore */ }
    }
    return () => {
      session.subscribers.delete(listener);
      if (session.subscribers.size === 0 && session.screencastActive) {
        session.screencastActive = false;
        session.page.stopScreencast?.().catch?.(() => {});
      }
    };
  }

  async _revokeSessionInternal(session, { actor = "owner", reason = "revoked" } = {}) {
    if (!session || session.controlMode === "revoked") return;
    session.controlMode = "revoked";
    session.lastFrame = null;
    session.revokedAt = new Date(this.now()).toISOString();
    session.updatedAt = session.revokedAt;

    if (session.profileId && session.profileCloser) {
      this.vault.unregisterActiveContext(session.profileId, session.profileCloser);
      session.profileCloser = null;
    }
    if (session.lease) {
      this.leaseManager.release({ chatId: leaseKeyFor(session.sessionId), leaseId: session.lease.leaseId });
      session.lease = null;
    }
    try { await session.page.close?.(); } catch { /* ignore */ }
    if (session.ephemeralUserDataDir || session.profileKind === "ephemeral_qa") {
      this.vault.wipeEphemeralDir(session.sessionId);
    }

    const pub = this._publicSession(session);
    this._broadcast(session, { type: "revoked", reason, session: pub });
    session.subscribers.clear();

    this.vault.appendAudit({
      op: "session_closed",
      sessionId: session.sessionId,
      chatId: session.chatId,
      profileId: session.profileId,
      profileKind: session.profileKind,
      actor,
      reason
    });
  }

  async closeSession(sessionId, { actor = "owner", reason = "closed" } = {}) {
    const session = this._requireSession(sessionId, { allowRevoked: true });
    await this._revokeSessionInternal(session, { actor, reason });
    return { ok: true, session: this._publicSession(session) };
  }

  async close() {
    for (const session of [...this.sessions.values()]) {
      await this._revokeSessionInternal(session, { actor: "system", reason: "shutdown" });
    }
  }
}
