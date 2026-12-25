// Node 22 HTTP server wrapper around the stateless OpenAGI push relay (relay.js).
// Zero npm dependencies: talks to APNs over node:http2 (required by Apple) and
// serves the same /v1/health, /v1/register, /v1/send, /v1/unregister contract.
//
// Never logs request bodies, headers, tokens, or passes.

import http from "node:http";
import http2 from "node:http2";
import { pathToFileURL } from "node:url";
import { handle } from "./relay.js";

const APNS_ORIGIN_RE = /^(https:\/\/[^/]+\.push\.apple\.com(?::\d+)?)\//;
const APNS_TIMEOUT_MS = 10_000;
const MAX_READ_BYTES = 16 * 1024;
const LIMIT_WINDOW_MS = 60_000;
const SEND_LIMIT = 30;
const REGISTER_LIMIT = 5;
const PRUNE_EVERY_MS = 5 * 60_000;

function createInMemoryRateLimiter(limit, windowMs = LIMIT_WINDOW_MS) {
  const buckets = new Map();
  let lastPrune = Date.now();
  return {
    async limit({ key }) {
      const now = Date.now();
      if (now - lastPrune >= PRUNE_EVERY_MS) {
        lastPrune = now;
        for (const [k, entry] of buckets) {
          if (now >= entry.resetAt) buckets.delete(k);
        }
      }
      const id = String(key ?? "");
      let entry = buckets.get(id);
      if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + windowMs };
        buckets.set(id, entry);
      }
      entry.count += 1;
      return { success: entry.count <= limit };
    },
  };
}

function createInMemoryRevokedStore() {
  const store = new Map();
  let lastPrune = Date.now();
  const prune = (now) => {
    if (now - lastPrune < PRUNE_EVERY_MS) return;
    lastPrune = now;
    for (const [k, expMs] of store) {
      if (now >= expMs) store.delete(k);
    }
  };
  return {
    async get(key) {
      const now = Date.now();
      prune(now);
      const expMs = store.get(key);
      if (expMs === undefined) return null;
      if (now >= expMs) {
        store.delete(key);
        return null;
      }
      return "1";
    },
    async put(key, _value, { expirationTtl = 60 } = {}) {
      const now = Date.now();
      prune(now);
      const ttlMs = Math.max(1, Number(expirationTtl) || 60) * 1000;
      store.set(key, now + ttlMs);
    },
  };
}

export function createApnsHttp2Fetch(fallbackFetch = globalThis.fetch) {
  const sessions = new Map();

  const dropSession = (origin, session) => {
    if (sessions.get(origin) === session) sessions.delete(origin);
    if (session && !session.destroyed && !session.closed) {
      try { session.close(); } catch { /* ignore */ }
    }
  };

  const getSession = (origin) => {
    const existing = sessions.get(origin);
    if (existing && !existing.destroyed && !existing.closed) return existing;
    const session = http2.connect(origin);
    session.on("goaway", () => dropSession(origin, session));
    session.on("close", () => dropSession(origin, session));
    session.on("error", () => dropSession(origin, session));
    sessions.set(origin, session);
    return session;
  };

  const h2Fetch = async (url, init = {}) => {
    const strUrl = String(url);
    const match = APNS_ORIGIN_RE.exec(strUrl);
    if (!match) return fallbackFetch(url, init);

    const origin = match[1];
    const parsed = new URL(strUrl);
    const method = String(init.method || "GET").toUpperCase();
    const h2Headers = {
      ":method": method,
      ":path": `${parsed.pathname}${parsed.search}`,
    };
    if (init.headers) {
      const entries = init.headers instanceof Headers
        ? init.headers.entries()
        : Object.entries(init.headers);
      for (const [k, v] of entries) {
        if (v !== undefined && v !== null) h2Headers[k.toLowerCase()] = String(v);
      }
    }
    const body = init.body !== undefined && init.body !== null ? Buffer.from(String(init.body), "utf8") : null;

    return await new Promise((resolve, reject) => {
      let session;
      try {
        session = getSession(origin);
      } catch (err) {
        reject(err);
        return;
      }
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        fn(val);
      };
      let req;
      try {
        req = session.request(h2Headers);
      } catch (err) {
        dropSession(origin, session);
        done(reject, err);
        return;
      }
      req.setTimeout(APNS_TIMEOUT_MS, () => {
        req.close(http2.constants.NGHTTP2_CANCEL);
        done(reject, new Error("APNs HTTP/2 request timed out"));
      });
      let status = 0;
      const respHeaders = new Headers();
      const chunks = [];
      req.on("response", (headers) => {
        status = Number(headers[":status"]) || 0;
        for (const [k, v] of Object.entries(headers)) {
          if (k.startsWith(":") || v === undefined) continue;
          respHeaders.set(k, Array.isArray(v) ? v.join(", ") : String(v));
        }
      });
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        done(resolve, {
          status,
          ok: status >= 200 && status < 300,
          headers: respHeaders,
          text: async () => text,
        });
      });
      req.on("error", (err) => {
        dropSession(origin, session);
        done(reject, err);
      });
      if (body && body.length > 0) req.end(body);
      else req.end();
    });
  };

  h2Fetch.closeAll = () => {
    for (const [origin, session] of sessions) dropSession(origin, session);
  };
  return h2Fetch;
}

function readNodeRequestBody(req, maxBytes = MAX_READ_BYTES) {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body.subarray(0, maxBytes));
    if (typeof req.body === "string") return Promise.resolve(Buffer.from(req.body, "utf8").subarray(0, maxBytes));
    if (req.body instanceof Uint8Array) return Promise.resolve(Buffer.from(req.body).subarray(0, maxBytes));
    return Promise.resolve(Buffer.from(JSON.stringify(req.body), "utf8").subarray(0, maxBytes));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        resolve(Buffer.concat(chunks).subarray(0, maxBytes));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function clientIp(req) {
  for (const key of ["fly-client-ip", "x-vercel-forwarded-for", "x-forwarded-for", "x-real-ip"]) {
    const val = req.headers?.[key];
    if (typeof val === "string" && val.trim()) return val.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function resolveRequestUrl(rawUrl) {
  const parsed = new URL(rawUrl || "/", "http://localhost");
  if (parsed.pathname === "/api/relay" && parsed.searchParams.has("__path")) {
    const rewritten = parsed.searchParams.get("__path") || "/";
    parsed.searchParams.delete("__path");
    const cleanPath = rewritten.startsWith("/") ? rewritten : `/${rewritten}`;
    const qs = parsed.searchParams.toString();
    return `http://localhost${cleanPath}${qs ? `?${qs}` : ""}`;
  }
  return parsed.toString();
}

export function createNodeRelayHandler({
  env = process.env,
  apnsFetch = null,
} = {}) {
  const prevFetch = globalThis.fetch;
  let installedH2Fetch = null;
  if (typeof apnsFetch === "function") {
    globalThis.fetch = apnsFetch;
  } else {
    installedH2Fetch = createApnsHttp2Fetch(prevFetch);
    globalThis.fetch = installedH2Fetch;
  }

  const relayEnv = {
    APNS_KEY_P8: env.APNS_KEY_P8,
    APNS_KEY_ID: env.APNS_KEY_ID,
    APNS_TEAM_ID: env.APNS_TEAM_ID,
    PASS_KEY: env.PASS_KEY,
    BUNDLE_ID: env.BUNDLE_ID,
    SEND_LIMITER: env.SEND_LIMITER ?? createInMemoryRateLimiter(SEND_LIMIT),
    REGISTER_LIMITER: env.REGISTER_LIMITER ?? createInMemoryRateLimiter(REGISTER_LIMIT),
    REVOKED: env.REVOKED ?? createInMemoryRevokedStore(),
  };

  const handler = async (req, res) => {
    try {
      const method = String(req.method || "GET").toUpperCase();
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers || {})) {
        if (v === undefined) continue;
        headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
      }
      headers.set("cf-connecting-ip", clientIp(req));
      const hasBody = method !== "GET" && method !== "HEAD";
      const body = hasBody ? await readNodeRequestBody(req) : undefined;
      const webReq = new Request(resolveRequestUrl(req.url), {
        method,
        headers,
        ...(hasBody ? { body } : {}),
      });
      const webRes = await handle(webReq, relayEnv);
      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const out = Buffer.from(await webRes.arrayBuffer());
      res.end(out);
    } catch {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify({ error: "internal" }));
    }
  };

  const close = () => {
    installedH2Fetch?.closeAll?.();
    if (globalThis.fetch === installedH2Fetch || globalThis.fetch === apnsFetch) {
      globalThis.fetch = prevFetch;
    }
  };

  return { handler, relayEnv, close };
}

export function createNodeRelayServer({
  env = process.env,
  port = Number(process.env.PORT) || 8080,
  host = "0.0.0.0",
  apnsFetch = null,
} = {}) {
  const { handler, relayEnv, close: closeHandler } = createNodeRelayHandler({ env, apnsFetch });
  const server = http.createServer(handler);

  const start = () => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server.address()));
  });

  const close = () => new Promise((resolve) => {
    closeHandler();
    server.close(() => resolve());
  });

  return { server, relayEnv, start, close };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const { start, close } = createNodeRelayServer();
  start()
    .then((addr) => {
      const boundPort = typeof addr === "object" && addr ? addr.port : Number(process.env.PORT) || 8080;
      console.log(`openagi-push listening on :${boundPort}`);
    })
    .catch((err) => {
      console.error("openagi-push failed to start:", err?.message || String(err));
      process.exit(1);
    });
  const shutdown = () => {
    close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
