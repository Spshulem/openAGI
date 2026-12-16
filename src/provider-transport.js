function isPrivateOrTailscaleIpv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  return false;
}

// True when a provider base URL points at a local/private/Tailscale proxy
// (such as cli-proxy-api on 127.0.0.1 or 100.64.0.0/10) rather than a metered
// public vendor API endpoint.
export function isUnmeteredProxyBaseUrl(baseUrl) {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (host.startsWith("::ffff:") && isPrivateOrTailscaleIpv4(host.slice(7))) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
  return isPrivateOrTailscaleIpv4(host);
}

// Resolve the same endpoint and credential for discovery, selection and inference.
// Never infer a public API route or pass a pool token to a public endpoint.
export function providerTransport(provider, env = process.env, override) {
  const codex = provider === "openai";
  const direct = override ?? (codex ? env.OPENAI_BASE_URL : env.ANTHROPIC_BASE_URL);
  const other = codex ? env.ANTHROPIC_BASE_URL : env.OPENAI_BASE_URL;
  const shared = !direct && isUnmeteredProxyBaseUrl(other)
    && (env.CODEX_LB_API_KEY || env.ANTHROPIC_AUTH_TOKEN || (codex && env.OPENAI_API_KEY));
  const root = String(direct || (shared && other) ||
    (codex ? "https://api.openai.com/v1" : "https://api.anthropic.com/v1")).trim().replace(/\/+$/, "");
  const proxy = isUnmeteredProxyBaseUrl(root);
  const baseUrl = (!codex || (proxy && new URL(root).pathname === "/")) && !/\/v\d+$/i.test(root)
    ? root + "/v1" : root;
  const directKey = codex ? env.OPENAI_API_KEY : env.ANTHROPIC_API_KEY;
  const ownToken = codex ? env.CODEX_LB_API_KEY : env.ANTHROPIC_AUTH_TOKEN;
  const otherToken = codex ? env.ANTHROPIC_AUTH_TOKEN : env.CODEX_LB_API_KEY;
  const samePool = !other || root.replace(/\/v1$/, "") === other.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
  const apiKey = proxy ? ownToken || (samePool && otherToken) || directKey : directKey;
  return { baseUrl, apiKey, proxy };
}

// The predicate service is a separate API. A compatibility key must never
// fall through to OpenAI's public /decisions endpoint. Only the keep-alive
// classifier has a private Responses implementation, never owner consent.
export function decisionsKey(settings, env = process.env) {
  const key = String(settings?.apiKey ?? env?.OPENAGI_DECISIONS_API_KEY ?? env?.OPENAI_API_KEY ?? "").trim();
  if (!key) return "";
  const base = env?.OPENAI_BASE_URL?.trim();
  if (key === env?.CODEX_LB_API_KEY || key === env?.ANTHROPIC_AUTH_TOKEN) return "";
  if (key === env?.OPENAI_API_KEY && (providerTransport("openai", env).proxy || (base && !/^https:\/\/api\.openai\.com(?:\/v1)?\/?$/i.test(base)))) return "";
  return key;
}

export function privateKeepAlive(env) {
  const route = providerTransport("openai", env);
  if (!route.proxy || !route.apiKey || env.OPENAGI_DECISIONS_URL || env.OPENAGI_DECISIONS_API_KEY) return null;
  return { baseUrl: route.baseUrl, apiKey: route.apiKey };
}
