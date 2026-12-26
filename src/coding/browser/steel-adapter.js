// Optional Self-Hosted Steel CDP Adapter (B4.6).
//
// Strictly routes through OpenAGI's BrowserSessionBroker:
// - NEVER uses Steel Cloud Managed (*.steel.dev).
// - NEVER permits /creds or /creds:ro volume mounts.
// - NEVER exposes raw :9223 CDP ports externally (loopback-only by default).
// - Enforces identical BrowserPage policy (including agent document.cookie block)
//   and supports deterministic test injection without Docker.

import { CdpBrowserEngine, assertAgentExpressionSafe } from "./cdp-engine.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export class SteelAdapterError extends Error {
  constructor(code, message, { status = 403 } = {}) {
    super(message);
    this.name = "SteelAdapterError";
    this.code = code;
    this.status = status;
  }
}

export function isPrivateLanHost(hostname) {
  const h = String(hostname ?? "").toLowerCase().replace(/^\[|\]$/g, "");
  if (LOOPBACK_HOSTS.has(h)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(h)) return true; // Tailscale CGNAT
  return false;
}

/**
 * Rewrites a loopback CDP WebSocket URL returned by a containerized Steel
 * instance (e.g. `ws://localhost:3000/` when mapped to `127.0.0.1:3010`) so
 * it connects to the host/port of `baseUrl` while preserving path & query.
 */
export function rewriteSteelCdpUrl(rawCdpUrl, baseUrl) {
  if (!rawCdpUrl || !baseUrl) return rawCdpUrl;
  let cdpParsed;
  let baseParsed;
  try {
    cdpParsed = new URL(String(rawCdpUrl));
    baseParsed = new URL(String(baseUrl));
  } catch {
    return rawCdpUrl;
  }
  const cdpHost = cdpParsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(cdpHost)) return rawCdpUrl;
  cdpParsed.protocol = baseParsed.protocol === "https:" ? "wss:" : "ws:";
  cdpParsed.hostname = baseParsed.hostname;
  cdpParsed.port = baseParsed.port;
  return cdpParsed.href;
}

export function validateSteelConfig({
  baseUrl = "http://127.0.0.1:3120",
  cdpUrl = null,
  dockerVolumes = [],
  exposeRawCdp = false,
  cdpBindHost = "127.0.0.1",
  allowPrivateLan = false
} = {}) {
  if (exposeRawCdp === true) {
    throw new SteelAdapterError(
      "raw_cdp_port_exposure_forbidden",
      "Exposing Steel raw CDP port (:9223) outside OpenAGI BrowserSessionBroker is forbidden.",
      { status: 403 }
    );
  }
  const bindHost = String(cdpBindHost ?? "127.0.0.1").trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(bindHost)) {
    throw new SteelAdapterError(
      "raw_cdp_port_exposure_forbidden",
      `Steel CDP bind host '${bindHost}' must be loopback-only behind BrowserSessionBroker.`,
      { status: 403 }
    );
  }
  if (Array.isArray(dockerVolumes)) {
    for (const mount of dockerVolumes) {
      const text = String(mount ?? "").toLowerCase();
      if (/(?:^|[:/])creds(?:$|[:/])/.test(text) || text.includes("/creds")) {
        throw new SteelAdapterError(
          "steel_creds_mount_forbidden",
          "Mounting /creds or /creds:ro into a Steel browser container is strictly forbidden.",
          { status: 403 }
        );
      }
    }
  }

  const checkEndpoint = (raw, label) => {
    if (!raw) return null;
    let parsed;
    try {
      parsed = new URL(String(raw));
    } catch {
      throw new SteelAdapterError("invalid_steel_endpoint", `Invalid Steel ${label} URL.`, { status: 400 });
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "steel.dev" || host.endsWith(".steel.dev")) {
      throw new SteelAdapterError(
        "steel_cloud_forbidden",
        "Steel Cloud Managed endpoints are forbidden; only self-hosted loopback Steel containers are permitted.",
        { status: 403 }
      );
    }
    const allowed = allowPrivateLan ? isPrivateLanHost(host) : LOOPBACK_HOSTS.has(host);
    if (!allowed) {
      throw new SteelAdapterError(
        "steel_endpoint_not_loopback",
        `Steel ${label} host '${host}' must be loopback (127.0.0.1/localhost).`,
        { status: 403 }
      );
    }
    return parsed;
  };

  const parsedBase = checkEndpoint(baseUrl, "API");
  const parsedCdp = cdpUrl ? checkEndpoint(cdpUrl, "CDP") : null;
  return { baseUrl: parsedBase.origin, cdpUrl: parsedCdp ? parsedCdp.href : null };
}

export class SteelCdpAdapter {
  constructor({
    baseUrl = "http://127.0.0.1:3120",
    cdpUrl = null,
    dockerVolumes = [],
    exposeRawCdp = false,
    cdpBindHost = "127.0.0.1",
    allowPrivateLan = false,
    fetchImpl = globalThis.fetch,
    cdpEngine = null,
    cdpFactory = null
  } = {}) {
    this.config = { baseUrl, cdpUrl, dockerVolumes, exposeRawCdp, cdpBindHost, allowPrivateLan };
    const validated = validateSteelConfig(this.config);
    this.baseUrl = validated.baseUrl;
    this.cdpUrl = validated.cdpUrl;
    this.fetchImpl = fetchImpl;
    this.cdpEngine = cdpEngine ?? new CdpBrowserEngine();
    this.cdpFactory = cdpFactory;
  }

  async launchSession({ sessionId, kind = "ephemeral_qa", userDataDir = null, initialUrl = null, viewport = { width: 1280, height: 800 } } = {}) {
    validateSteelConfig(this.config);

    let targetCdpUrl = this.cdpUrl;
    let steelSessionId = null;

    if (!targetCdpUrl) {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          // Ephemeral QA sessions must never persist state in Steel container cache.
          persistProfile: kind === "owner_authorized",
          dimensions: viewport
        })
      });
      if (!res.ok) {
        throw new SteelAdapterError("steel_session_create_failed", `Self-hosted Steel returned HTTP ${res.status}.`, { status: 502 });
      }
      const data = await res.json();
      steelSessionId = data?.id ?? null;
      targetCdpUrl = data?.websocketUrl || data?.cdpUrl || null;
      if (!targetCdpUrl) {
        throw new SteelAdapterError("steel_cdp_url_missing", "Self-hosted Steel did not return a websocketUrl.", { status: 502 });
      }
      targetCdpUrl = rewriteSteelCdpUrl(targetCdpUrl, this.baseUrl);
    }

    // Re-validate the returned CDP endpoint so a misconfigured container can never redirect to cloud/external hosts.
    validateSteelConfig({ ...this.config, cdpUrl: targetCdpUrl });

    const releaseSteelSession = async () => {
      if (!steelSessionId) return;
      try {
        await this.fetchImpl(`${this.baseUrl}/v1/sessions/${encodeURIComponent(steelSessionId)}/release`, { method: "POST" });
      } catch { /* ignore */ }
    };

    const page = typeof this.cdpFactory === "function"
      ? await this.cdpFactory({ wsUrl: targetCdpUrl, sessionId, kind, userDataDir, initialUrl, viewport, onCloseCleanup: releaseSteelSession })
      : await this.cdpEngine.attachToCdpEndpoint(targetCdpUrl, { initialUrl, userDataDir, viewport, onCloseCleanup: releaseSteelSession });

    // Wrap page so callers never see raw CDP endpoints and agent evaluate() always enforces policy.
    return {
      ...page,
      engineKind: "steel-cdp",
      async evaluate(params) {
        if ((params?.mode ?? "agent") === "agent") {
          assertAgentExpressionSafe(params?.expression);
        }
        return page.evaluate(params);
      },
      async close() {
        try { await page.close?.(); } finally { await releaseSteelSession(); }
      }
    };
  }
}
