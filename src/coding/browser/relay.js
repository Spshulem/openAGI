// Authenticated WebSocket screencast + touch/keyboard relay for live browser
// takeover & Private Login Mode (Slice 5B B4.5).
//
// Route: /coding/api/browser/sessions/:id/stream
// Mirrors src/voice/relay.js auth & upgrade conventions:
// - Accepts subprotocol ["openagi-browser", <token>] OR Authorization: Bearer <token>
//   OR openagi_token cookie (for authenticated Web/Mac browsers), authenticating
//   owner token, owner-proxy token, or paired mobile phone token.
// - Never writes private login input/passwords/cookies to logs.

import crypto from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";
import { MOBILE_PLATFORM } from "../../mobile-node.js";
import { isPrivateLanHost } from "./steel-adapter.js";

export const BROWSER_RELAY_PROTOCOL = "openagi-browser";
export const BROWSER_STREAM_RE = /^\/coding\/api\/browser\/sessions\/(bsess_[A-Za-z0-9_-]{4,80})\/stream$/;
const MAX_PAYLOAD = 256 * 1024;
const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function parseCookie(cookieHeader, name) {
  const raw = String(cookieHeader ?? "");
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

function extractToken(req) {
  const protocols = String(req.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (protocols.length === 2 && protocols[0] === BROWSER_RELAY_PROTOCOL) {
    return { token: protocols[1], via: "subprotocol" };
  }
  const auth = String(req.headers.authorization ?? "");
  if (auth.toLowerCase().startsWith("bearer ")) {
    return { token: auth.slice(7).trim(), via: "bearer" };
  }
  const cookieTok = parseCookie(req.headers.cookie, "openagi_token");
  if (cookieTok) {
    return { token: cookieTok, via: "cookie" };
  }
  return { token: null, via: null };
}

function authenticateClient(req, { nodeRegistry, ownerToken }) {
  const { token, via } = extractToken(req);
  if (!ownerToken) {
    const remote = req.socket?.remoteAddress ?? "";
    if (LOOPBACK_ADDRS.has(remote)) {
      return { kind: "owner", actor: "owner", device: "web", nodeId: null, token: null, via: "local" };
    }
    return null;
  }
  if (!token) return null;
  if (safeEqual(token, ownerToken)) {
    return { kind: "owner", actor: "owner", device: "mac", nodeId: null, token, via };
  }
  const ownerProxy = nodeRegistry?.enrollmentForOwnerProxyToken?.(token);
  if (ownerProxy?.nodeId) {
    return { kind: "owner", actor: "owner", device: ownerProxy.name ?? "mac", nodeId: ownerProxy.nodeId, token, via: "owner-proxy" };
  }
  const enrollment = nodeRegistry?.enrollmentForToken?.(token);
  if (enrollment?.nodeId && enrollment.platform === MOBILE_PLATFORM) {
    return { kind: "phone", actor: "owner", device: enrollment.name ?? "iphone", nodeId: enrollment.nodeId, token, via: "mobile" };
  }
  return null;
}

export function validateUpstreamBrowserUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!isPrivateLanHost(parsed.hostname)) return null;
  return parsed.origin;
}

export function attachCodingBrowserRelay({
  getBroker,
  nodeRegistry = null,
  getAuthToken = () => null,
  upstream = null,
  idleMs = 300_000,
  heartbeatMs = 15_000
} = {}) {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_PAYLOAD,
    handleProtocols: (protocols) => (protocols.has(BROWSER_RELAY_PROTOCOL) ? BROWSER_RELAY_PROTOCOL : false)
  });
  const active = new Set();
  let closing = false;

  const match = (pathname) => BROWSER_STREAM_RE.test(String(pathname ?? ""));

  const resolveUpstream = () => {
    const cfg = typeof upstream === "function" ? upstream() : upstream;
    if (!cfg?.baseUrl) return null;
    const origin = validateUpstreamBrowserUrl(cfg.baseUrl);
    if (!origin) return null;
    return { origin, token: cfg.token ? String(cfg.token) : null };
  };

  const upgrade = (req, socket, head) => {
    const deny = (status) => {
      if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    let url;
    try { url = new URL(req.url, "http://localhost"); } catch { return deny(400); }
    const m = BROWSER_STREAM_RE.exec(url.pathname);
    if (!m) return deny(404);
    if (closing || req.method !== "GET") return deny(503);

    const auth = authenticateClient(req, { nodeRegistry, ownerToken: getAuthToken() });
    if (!auth) return deny(403);

    const sessionId = m[1];
    const upstreamCfg = resolveUpstream();
    if (upstreamCfg) {
      const wsBase = upstreamCfg.origin.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
      const wsUrl = `${wsBase}/coding/api/browser/sessions/${encodeURIComponent(sessionId)}/stream`;
      const headers = {};
      if (upstreamCfg.token) headers.Authorization = `Bearer ${upstreamCfg.token}`;
      const protocols = String(req.headers["sec-websocket-protocol"] ?? "")
        .split(",").map((v) => v.trim()).filter(Boolean);
      const clientRequestedBrowserProto = protocols.includes(BROWSER_RELAY_PROTOCOL);
      let upstreamWs;
      try {
        upstreamWs = clientRequestedBrowserProto
          ? new WebSocket(wsUrl, [BROWSER_RELAY_PROTOCOL], { headers })
          : new WebSocket(wsUrl, { headers });
      } catch {
        return deny(502);
      }
      try {
        wss.handleUpgrade(req, socket, head, (ws) => {
          attachProxyClient(ws, upstreamWs, { sessionId, auth });
        });
      } catch {
        try { upstreamWs.close(); } catch { /* ignore */ }
        socket.destroy();
      }
      return;
    }

    const broker = typeof getBroker === "function" ? getBroker() : getBroker;
    const session = broker?.getSession?.(sessionId);
    if (!session || session.controlMode === "revoked") return deny(404);

    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        attachClient(ws, { broker, sessionId, auth });
      });
    } catch {
      socket.destroy();
    }
  };

  function stillAuthorized(auth) {
    const ownerToken = getAuthToken();
    if (!ownerToken) return auth.via === "local";
    if (auth.via === "owner-proxy") return Boolean(nodeRegistry?.authenticateOwnerProxy?.(auth.nodeId, auth.token));
    if (auth.via === "mobile") return Boolean(nodeRegistry?.authenticate?.(auth.nodeId, auth.token));
    return safeEqual(auth.token, ownerToken);
  }

  function attachProxyClient(clientWs, upstreamWs, { sessionId, auth }) {
    let closed = false;
    let lastActivity = Date.now();
    let alive = true;
    const pendingToUpstream = [];

    const cleanup = (code = 1000, reason = "closed") => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      active.delete(conn);
      pendingToUpstream.length = 0;
      const safeReason = String(reason).slice(0, 120);
      if (clientWs.readyState === WebSocket.OPEN) {
        try { clientWs.close(code, safeReason); } catch { clientWs.terminate(); }
      } else {
        try { clientWs.terminate(); } catch { /* ignore */ }
      }
      if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
        try { upstreamWs.close(1000, safeReason); } catch { upstreamWs.terminate(); }
      }
    };

    const conn = { close: cleanup, sessionId, device: `${auth.device} (proxied)` };
    active.add(conn);

    upstreamWs.on("open", () => {
      while (pendingToUpstream.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
        const { data, isBinary } = pendingToUpstream.shift();
        try { upstreamWs.send(data, { binary: isBinary }); } catch { break; }
      }
    });
    upstreamWs.on("message", (data, isBinary) => {
      if (closed || clientWs.readyState !== WebSocket.OPEN) return;
      lastActivity = Date.now();
      try { clientWs.send(data, { binary: isBinary }); } catch { cleanup(1011, "downstream_send_failed"); }
    });
    upstreamWs.on("close", (code, reason) => cleanup(code >= 1000 && code < 5000 ? code : 1000, reason?.toString() || "upstream_closed"));
    upstreamWs.on("error", () => cleanup(1011, "upstream_error"));

    clientWs.on("pong", () => { alive = true; });
    clientWs.on("message", (data, isBinary) => {
      if (closed) return;
      lastActivity = Date.now();
      if (upstreamWs.readyState === WebSocket.OPEN) {
        try { upstreamWs.send(data, { binary: isBinary }); } catch { cleanup(1011, "upstream_send_failed"); }
      } else if (upstreamWs.readyState === WebSocket.CONNECTING && pendingToUpstream.length < 64) {
        pendingToUpstream.push({ data, isBinary });
      }
    });
    clientWs.on("close", () => cleanup(1000, "client_closed"));
    clientWs.on("error", () => cleanup(1011, "socket_error"));

    const timer = setInterval(() => {
      if (!stillAuthorized(auth)) { cleanup(1008, "auth_revoked"); return; }
      if (Date.now() - lastActivity >= idleMs) { cleanup(4001, "idle_timeout"); return; }
      if (!alive) { cleanup(1011, "heartbeat_lost"); return; }
      alive = false;
      try { clientWs.ping(); } catch { cleanup(1011, "ping_failed"); }
    }, Math.min(heartbeatMs, idleMs));
    timer.unref?.();
  }

  function attachClient(ws, { broker, sessionId, auth }) {
    let closed = false;
    let unsubscribe = null;
    let lastActivity = Date.now();
    let alive = true;

    const sendJson = (obj) => {
      if (closed || ws.readyState !== 1) return;
      try { ws.send(JSON.stringify(obj)); } catch { /* ignore */ }
    };

    const cleanup = (code = 1000, reason = "closed") => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      active.delete(conn);
      try { unsubscribe?.(); } catch { /* ignore */ }
      unsubscribe = null;
      if (ws.readyState === 1) {
        try { ws.close(code, String(reason).slice(0, 120)); } catch { ws.terminate(); }
      } else {
        ws.terminate();
      }
    };

    const conn = { close: cleanup, sessionId, device: auth.device };
    active.add(conn);

    // Send initial state and subscribe to screencast + state updates.
    const current = broker.getSession(sessionId);
    sendJson({ type: "session", session: current });

    Promise.resolve(broker.subscribe(sessionId, (event) => {
      sendJson(event);
      if (event?.type === "revoked") {
        cleanup(4004, "session_revoked");
      }
    }))
      .then((unsub) => {
        if (closed) unsub?.();
        else unsubscribe = unsub;
      })
      .catch(() => cleanup(4004, "subscribe_failed"));

    ws.on("pong", () => { alive = true; });
    ws.on("close", () => cleanup(1000, "client_closed"));
    ws.on("error", () => cleanup(1011, "socket_error"));

    ws.on("message", async (raw) => {
      if (closed) return;
      lastActivity = Date.now();
      let msg;
      try { msg = JSON.parse(String(raw)); } catch {
        sendJson({ type: "error", code: "invalid_json", message: "Control message must be JSON." });
        return;
      }
      if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
      try {
        switch (msg.type) {
          case "takeover": {
            const session = await broker.takeover(sessionId, { actor: auth.actor, device: auth.device });
            sendJson({ type: "ack", op: "takeover", session });
            break;
          }
          case "private_login": {
            const session = await broker.startPrivateLogin(sessionId, { actor: auth.actor, device: auth.device });
            sendJson({ type: "ack", op: "private_login", session });
            break;
          }
          case "handback": {
            const res = await broker.handback(sessionId, { actor: auth.actor, device: auth.device });
            sendJson({ type: "ack", op: "handback", ...res });
            break;
          }
          case "input": {
            const res = await broker.humanInput(sessionId, msg, { actor: auth.actor, device: auth.device });
            sendJson({ type: "ack", op: "input", result: res });
            break;
          }
          case "close": {
            await broker.closeSession(sessionId, { actor: auth.actor, reason: "ws_close" });
            cleanup(1000, "session_closed");
            break;
          }
          default:
            sendJson({ type: "error", code: "unknown_type", message: `Unknown browser stream message '${msg.type}'.` });
        }
      } catch (err) {
        sendJson({
          type: "error",
          code: err?.code ?? "broker_error",
          status: err?.status ?? 400,
          message: String(err?.message ?? "Browser action failed.").slice(0, 200)
        });
      }
    });

    const timer = setInterval(() => {
      if (!stillAuthorized(auth)) { cleanup(1008, "auth_revoked"); return; }
      if (Date.now() - lastActivity >= idleMs) { cleanup(4001, "idle_timeout"); return; }
      if (!alive) { cleanup(1011, "heartbeat_lost"); return; }
      alive = false;
      try { ws.ping(); } catch { cleanup(1011, "ping_failed"); }
    }, Math.min(heartbeatMs, idleMs));
    timer.unref?.();
  }

  return {
    match,
    upgrade,
    active: () => [...active].map((c) => ({ sessionId: c.sessionId, device: c.device })),
    close() {
      closing = true;
      for (const conn of [...active]) conn.close(1001, "shutdown");
      wss.close();
    }
  };
}
