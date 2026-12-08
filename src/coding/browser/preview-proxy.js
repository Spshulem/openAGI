// Owner-authenticated loopback Preview Proxy for local dev servers.
//
// Strictly restricts proxying to loopback origins (127.0.0.1 / localhost / [::1])
// so Mac, Web, and iPhone clients can view local previews through OpenAGI's
// authenticated hub without opening SSRF to LAN/cloud/metadata hosts or leaking
// OpenAGI hub credentials to the previewed dev server.

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length"
]);

export class PreviewProxyError extends Error {
  constructor(code, message, { status = 403 } = {}) {
    super(message);
    this.name = "PreviewProxyError";
    this.code = code;
    this.status = status;
  }
}

export function validateLoopbackPreviewUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new PreviewProxyError("invalid_preview_url", "Preview URL must be a non-empty http(s) loopback URL.", { status: 400 });
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new PreviewProxyError("invalid_preview_url", `Invalid preview URL: ${rawUrl}`, { status: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PreviewProxyError("loopback_only_preview", "Preview proxy permits only http: and https: loopback targets.", { status: 403 });
  }
  if (parsed.username || parsed.password) {
    throw new PreviewProxyError("loopback_only_preview", "Preview URL must not embed credentials.", { status: 403 });
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(host)) {
    throw new PreviewProxyError(
      "loopback_only_preview",
      `Preview proxy refused non-loopback host '${host}'. Only 127.0.0.1, localhost, and ::1 are allowed.`,
      { status: 403 }
    );
  }
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new PreviewProxyError("invalid_preview_url", "Invalid loopback preview port.", { status: 400 });
    }
  }
  return parsed;
}

export class PreviewProxy {
  constructor({ fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async forward({
    targetOrigin,
    subPath = "/",
    search = "",
    method = "GET",
    headers = {},
    privateLoginActive = false
  } = {}) {
    const allowedMethod = String(method || "GET").toUpperCase();
    if (!["GET", "HEAD"].includes(allowedMethod)) {
      throw new PreviewProxyError("method_not_allowed", "Preview proxy supports GET and HEAD.", { status: 405 });
    }
    const base = validateLoopbackPreviewUrl(targetOrigin);
    const cleanPath = String(subPath || "/");
    if (cleanPath.includes("..") || cleanPath.includes("\\")) {
      throw new PreviewProxyError("invalid_preview_path", "Path traversal is not permitted in preview proxy.", { status: 400 });
    }
    const normalizedPath = cleanPath.startsWith("/") ? cleanPath : `/${cleanPath}`;
    const target = new URL(`${normalizedPath}${search || ""}`, base.origin);
    // Double-check resolved target is still on the exact same loopback origin.
    if (target.origin !== base.origin) {
      throw new PreviewProxyError("loopback_only_preview", "Preview target escaped loopback origin.", { status: 403 });
    }

    // Never forward OpenAGI hub auth credentials or cookies to local dev servers.
    const outHeaders = {};
    for (const [k, v] of Object.entries(headers ?? {})) {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower)) continue;
      if (lower === "authorization" || lower === "cookie" || lower.startsWith("x-openagi-")) continue;
      if (typeof v === "string") outHeaders[k] = v;
    }

    const upstream = await this.fetchImpl(target.href, {
      method: allowedMethod,
      headers: outHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(this.timeoutMs)
    });

    const respHeaders = {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    };
    const contentType = upstream.headers.get("content-type");
    if (contentType) respHeaders["content-type"] = contentType;
    const location = upstream.headers.get("location");
    if (location) {
      // Only preserve relative or same-origin redirects; never leak external redirect targets.
      try {
        const locUrl = new URL(location, base.origin);
        if (locUrl.origin === base.origin) {
          respHeaders.location = `${locUrl.pathname}${locUrl.search}`;
        }
      } catch { /* drop invalid location */ }
    }
    if (!privateLoginActive) {
      // Never forward upstream Set-Cookie into the hub's authenticated origin.
    }

    const rawBody = allowedMethod === "HEAD" ? Buffer.alloc(0) : Buffer.from(await upstream.arrayBuffer());
    return {
      status: upstream.status,
      headers: respHeaders,
      rawBody
    };
  }
}
