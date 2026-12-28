import http from "node:http";
import https from "node:https";
import { pinnedRemoteOrigin } from "./node-control.js";
import { isMobileRouteAllowed } from "./mobile-node.js";
import { resolveFleetRequestActor } from "./fleet/routes.js";
import { isFleetCapabilityRequest } from "./fleet/remote.js";

// A paired worker has its own stores for its local capabilities. They are
// never a fallback for the main's workspace. Forward the client's credential
// unchanged: the main, not the worker, decides what that client may access.
export function isMainDataRoute(method, pathname, searchParams = null) {
  // Reconnect is a main-owned operation. A worker forwards the node's
  // already-scoped operational credential unchanged; it never substitutes a
  // main owner token or a local workspace credential.
  if (method === "POST" && pathname === "/nodes/reconnect/request") return true;
  if (method === "GET" && (pathname === "/nodes/reconnect/requests"
    || /^\/nodes\/reconnect\/requests\/[a-f0-9-]{36}$/.test(pathname))) return true;
  if (method === "POST" && /^\/nodes\/reconnect\/requests\/[a-f0-9-]{36}\/(approve|deny|ack)$/.test(pathname)) return true;
  if (method === "POST" && pathname === "/nodes/enroll/exchange") return true;
  // Glasses enroll on main. A worker only relays the owner's request for a code.
  if (method === "POST" && pathname === G2_CODE_ROUTE) return true;
  // Inbox rows, their destinations/actions, and cleanup must share one store.
  // This is routing only: main still checks the unchanged credential and may
  // refuse these owner-only endpoints. Other cron jobs stay worker-local.
  if (method === "GET" && (["/review-queue", "/drafts", "/proactive/suggestions"].includes(pathname)
    || (pathname === "/channels" && searchParams?.get("source") === "main")
    || /^\/proactive\/suggestions\/[^/]+\/outcome$/.test(pathname)
    || (searchParams?.get("source") === "main" && /^\/cron\/runs\/[^/]+$/.test(pathname)))) return true;
  if (method === "PATCH" && /^\/drafts\/[^/]+$/.test(pathname)) return true;
  if (method === "POST" && (pathname === "/cron/backlog-triage/run"
    || pathname === "/coding/api/export"
    || /^\/drafts\/[^/]+\/(approve|discard|stop-asking|send)$/.test(pathname)
    || /^\/proactive\/suggestions\/[^/]+\/(accept|reject|dismiss)$/.test(pathname))) return true;
  // Every /fleet/api/* request belongs to main's FleetSupervisor. A paired
  // worker must never fall through to its own stale local fleet state.json on
  // any /fleet/api/* endpoint (main still enforces auth, actor, and scope on
  // the forwarded credential).
  if (typeof pathname === "string"
    && pathname.startsWith("/fleet/api/")
    && !pathname.includes("..")
    && !pathname.includes("//")) {
    return true;
  }
  // Main authenticates the phone and selects the configured fleet computer.
  // Hardware capabilities still belong to this worker.
  return isMobileRouteAllowed(method, pathname)
    && pathname !== "/nodes/speech-token";
}

function failure(res, status, error, message) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error, message }));
}

const G2_CODE_ROUTE = "/nodes/g2/enrollment-code";

function g2CodeNotAuthorized(res, origin) {
  failure(res, 403, "main_not_authorized",
    `Your main (${origin}) has not authorized this computer to request glasses codes. Pair this computer again with the main owner's pairing token: OPENAGI_REMOTE_TOKEN=… openagi pair ${origin}`);
}

export function mainDataTimeout(method, pathname, timeoutMs = 15_000) {
  if (pathname === "/message") return Math.max(timeoutMs, 300_000);
  if (/^\/workspace\/integrations\/(linear|buildbetter)\/sync$/.test(pathname)) return Math.max(timeoutMs, 600_000);
  if (pathname === "/settings/models/test") return Math.max(timeoutMs, 90_000);
  if (pathname.startsWith("/coding/api/import/") || pathname === "/coding/api/export") return Math.max(timeoutMs, 180_000);
  if (pathname.startsWith("/fleet/api/")) {
    const delivering = /^\/fleet\/api\/(send|click|route|cards\/[^/]+\/(?:act|admin-merge)|apps\/[^/]+\/[^/]+|questions\/[^/]+(?:\/answer)?|actions\/[^/]+\/send|threads\/[^/]+\/push|decisions\/backfill|decisions\/[^/]+\/recompile)$/;
    return Math.max(timeoutMs, method === "POST" && delivering.test(pathname) ? 300_000 : 120_000);
  }
  return timeoutMs;
}

// fleetHost: this computer runs the FleetSupervisor that main reaches over the
// node control channel (OPENAGI_FLEET_SUPERVISOR=1 without OPENAGI_FLEET_NODE).
export function routeMainData(req, res, url, { pairing, identity, ownerAuthenticated, ownerBearerAuthenticated = false,
  localActor = null, allowInsecureRemote = false, timeoutMs = 15_000, fleetHost = false, localMediaStore = null } = {}) {
  if (!pairing?.remote || !isMainDataRoute(req.method, url.pathname, url.searchParams)) return false;
  // Local browser broker hosted on a fleetHost (e.g. Distiller -> BuildBot3):
  // when main proxies /coding/api/browser/* with this host's own owner bearer
  // token, handle it locally instead of looping back to main or refusing worker-only-node.
  if (fleetHost && ownerBearerAuthenticated && url.pathname.startsWith("/coding/api/browser/")) return false;
  const isMediaRoute = url.pathname.startsWith("/api/media/");
  if (isMediaRoute && localMediaStore) {
    const mediaId = url.pathname.slice("/api/media/".length);
    if (typeof localMediaStore.getMeta === "function" && localMediaStore.getMeta(mediaId)) {
      return false;
    }
  }
  if (req.headers["x-openagi-main-hop"]) {
    failure(res, 508, "main-routing-loop", "This worker's main connection loops back to another worker.");
    return true;
  }
  const exchange = req.method === "POST" && url.pathname === "/nodes/enroll/exchange";
  const g2Code = req.method === "POST" && url.pathname === G2_CODE_ROUTE;
  const hasMediaAccessToken = isMediaRoute && (req.method === "GET" || req.method === "HEAD") && url.searchParams.has("mt");
  const incomingToken = req.headers.authorization;
  const incomingID = req.headers["x-openagi-node-id"];
  const forwardIncoming = !ownerBearerAuthenticated && typeof incomingToken === "string" && incomingToken.startsWith("Bearer ") && typeof incomingID === "string";
  const workerOnly = pairing.workerOnly === true;
  if (workerOnly && !forwardIncoming && !exchange && !hasMediaAccessToken) {
    // Paired without owner authority: nothing this computer holds may act
    // as the owner on main, including a not-yet-erased pairing secret.
    // Main reaches this computer's own FleetSupervisor over the control
    // channel, so the same requests are answered here, by that instance.
    if (fleetHost && isFleetCapabilityRequest(req.method, url.pathname)) return false;
    if (ownerAuthenticated) {
      failure(res, 403, "worker-only-node", "This computer is paired worker-only, so it cannot act for you on the main. Open the main's dashboard instead.");
    } else {
      failure(res, 401, "unauthorized", "A paired client credential is required.");
    }
    return true;
  }
  let origin;
  try { origin = pinnedRemoteOrigin(pairing.remote, { allowInsecureRemote }); }
  catch {
    failure(res, 502, "main-unavailable", "The paired main's address needs attention. Local data has not been substituted.");
    return true;
  }
  const headers = { "x-openagi-main-hop": "1" };
  if (typeof req.headers["content-type"] === "string") {
    headers["content-type"] = req.headers["content-type"];
  } else if (req.method !== "GET" && req.method !== "HEAD") {
    headers["content-type"] = "application/json";
  }
  if (forwardIncoming) {
    headers.authorization = incomingToken;
    headers["x-openagi-node-id"] = incomingID;
  } else if (ownerAuthenticated && !exchange) {
    // The local owner's token is NOT authority on main. Use only the saved
    // upstream enrollment, preserving every restriction main places on it.
    const scoped = pairing.nodeEnrollmentConfirmed === true && pairing.ownerProxyToken;
    const token = scoped || pairing.token;
    if (g2Code && !scoped) {
      g2CodeNotAuthorized(res, origin);
      return true;
    }
    if (!token) {
      failure(res, 502, "main-pairing-required", "This worker needs owner authorization from main. Run `openagi reconnect` on this Mac and approve the request from an already paired owner phone; phone pairing and saved work are kept.");
      return true;
    }
    if (token) headers.authorization = `Bearer ${token}`;
    if (scoped) headers["x-openagi-node-id"] = identity?.nodeId;
    // Preserve who initiated the local request so main does not silently upgrade
    // local session/agent/curl calls to "owner" via this worker's ownerProxyToken.
    const resolvedActor = localActor ?? resolveFleetRequestActor(req, {
      ownerTokenAuthenticated: Boolean(ownerBearerAuthenticated),
      cookieAuthenticated: Boolean(
        ownerAuthenticated
        && !ownerBearerAuthenticated
        && !url.searchParams.get("token")
        && req.headers.cookie
      ),
      hasQueryToken: Boolean(url.searchParams.get("token")),
      authEnabled: true
    });
    if (resolvedActor?.by && resolvedActor.by !== "owner") {
      if (resolvedActor.by.startsWith("agent:") && typeof req.headers["x-openagi-agent-id"] === "string") {
        headers["x-openagi-agent-id"] = req.headers["x-openagi-agent-id"];
      } else if (resolvedActor.by.startsWith("session:") && typeof req.headers["x-openagi-session"] === "string") {
        headers["x-openagi-session"] = req.headers["x-openagi-session"];
      } else {
        headers["x-openagi-forwarded-actor"] = resolvedActor.by;
      }
    } else if (typeof req.headers["x-openagi-client"] === "string") {
      headers["x-openagi-client"] = req.headers["x-openagi-client"];
    }
  } else if (!exchange && !hasMediaAccessToken) {
    failure(res, 401, "unauthorized", "A paired client credential is required.");
    return true;
  }
  const passthroughHeaders = forwardIncoming
    ? ["accept", "accept-encoding", "if-none-match", "range", "if-range", "last-event-id", "x-openagi-timezone", "x-openagi-agent-id", "x-openagi-session", "x-openagi-client"]
    : ["accept", "accept-encoding", "if-none-match", "range", "if-range", "last-event-id", "x-openagi-timezone"];
  for (const key of passthroughHeaders) {
    if (typeof req.headers[key] === "string") headers[key] = req.headers[key];
  }
  const query = new URLSearchParams(url.searchParams);
  // Dashboard query tokens are local authority, just like its cookie. Only
  // the deliberate upstream credential above may leave this worker.
  query.delete("token");
  const target = new URL(url.pathname + (query.size ? `?${query}` : ""), origin);
  const transport = target.protocol === "https:" ? https : http;
  const upstream = transport.request(target, { method: req.method, headers }, (response) => {
    // SSE is deliberately quiet between events. Once its headers arrive,
    // don't turn that idle time into a false main-disconnected error.
    if (url.pathname === "/events") upstream.setTimeout(0);
    // Do not redirect credentials, copy cookies, or hide failed upstream
    // authorization behind an empty local store. Keep the existing pairing
    // intact so a worker misconfiguration cannot revoke a valid phone.
    if (g2Code && [401, 403].includes(response.statusCode)) {
      response.resume();
      g2CodeNotAuthorized(res, origin);
      return;
    }
    if (!exchange && !(hasMediaAccessToken && !forwardIncoming && !ownerAuthenticated) && [401, 403].includes(response.statusCode)) {
      response.resume();
      failure(res, 502, "main-pairing-required", workerOnly
        ? "Main refused this request. This computer is paired worker-only; connect to the main directly."
        : "This worker is still connected at the node level, but main workspace authorization is missing. Run `openagi reconnect` and approve it from an already paired owner phone; your current pairing is kept.");
      return;
    }
    if (response.statusCode >= 300 && response.statusCode < 400 && response.statusCode !== 304) {
      response.resume();
      failure(res, 502, "main-unavailable", "The main redirected this request. Check its configured address.");
      return;
    }
    const responseHeaders = { "x-openagi-data-source": "main" };
    const copyKeys = response.statusCode === 304
      ? ["content-type", "cache-control", "etag", "vary"]
      : [
          "content-type",
          "content-range",
          "accept-ranges",
          "cache-control",
          "etag",
          "vary",
          "content-encoding",
          "content-length",
          "content-security-policy",
          "x-content-type-options"
        ];
    for (const key of copyKeys) {
      if (response.headers[key]) responseHeaders[key] = response.headers[key];
    }
    res.writeHead(response.statusCode, responseHeaders);
    response.on("error", () => res.destroy());
    response.pipe(res);
  });
  upstream.setTimeout(mainDataTimeout(req.method, url.pathname, timeoutMs),
    () => upstream.destroy(new Error("main timeout")));
  upstream.on("error", () => (g2Code
    ? failure(res, 502, "main_offline", `Couldn't reach your main at ${origin}. Check that it is on and reachable from this computer, then try again. No code was created.`)
    : failure(res, 502, "main-unavailable", "Couldn't reach the main agent. Your worker's local data has not been substituted.")));
  res.on("close", () => upstream.destroy());
  req.on("aborted", () => upstream.destroy());
  req.on("error", () => upstream.destroy());
  let bytes = 0;
  req.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > 6 * 1024 * 1024) {
      req.unpipe(upstream);
      failure(res, 413, "request-too-large", "This request is too large.");
      upstream.destroy();
    }
  });
  req.pipe(upstream);
  return true;
}
