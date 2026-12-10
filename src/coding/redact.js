// Secret exclusion & structured redaction pipeline for OpenAGI canonical coding
// storage, importers (local + remote), FTS indexing, and lossless exports.
// Never opens denylisted secret files; always drops secret metadata fields
// (such as Paseo StoredAgentRecord.launchEnv) before persistence or transit.

import path from "node:path";
import { redactSecrets } from "../fleet/contracts.js";

// Files that must NEVER be opened or read by any importer.
const SECRET_FILE_BASENAMES = new Set([
  "auth.json",
  "daemon-keypair.json",
  "codex-lb.env",
  ".env",
  ".credentials.json",
  "credentials.json",
  "keypair.json",
  "chatgpt-auth.json"
]);

const SECRET_FILE_PATTERNS = [
  /\.key$/i,
  /\.pem$/i,
  /\.p8$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^\.env(?:\..+)?$/i,
  /keypair.*\.json$/i,
  /credentials.*\.json$/i,
  /(?:^|[._-])token(?:s)?(?:\.json|\.txt|\.env)?$/i
];

// Metadata keys always stripped before persistence or transport.
export const DROPPED_SECRET_FIELDS = Object.freeze([
  "launchEnv",
  "authorization",
  "Authorization",
  "x-api-key",
  "X-Api-Key",
  "apiKey",
  "api_key",
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "clientSecret",
  "client_secret",
  "password",
  "privateKey",
  "private_key"
]);

const DROPPED_FIELD_SET = new Set(DROPPED_SECRET_FIELDS.map((k) => k.toLowerCase()));

// Ordered high-confidence secret patterns -> deterministic [REDACTED:<KIND>] tags.
const SECRET_PATTERNS = [
  { kind: "PRIVATE_KEY", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { kind: "ANTHROPIC_KEY", re: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g },
  { kind: "OPENAI_KEY", re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}\b/g },
  { kind: "GITHUB_TOKEN", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g },
  { kind: "GITHUB_TOKEN", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: "AWS_ACCESS_KEY", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "SLACK_TOKEN", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: "JWT", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { kind: "BEARER_TOKEN", re: /(Authorization:\s*Bearer\s+)(?!\[REDACTED:[A-Z0-9_]+\])([A-Za-z0-9._~+/=-]{12,})/gi },
  { kind: "FERNET_BLOB", re: /\bgAAAAA[A-Za-z0-9_=-]{20,}\b/g }
];

export function isSecretFile(filePath) {
  const base = path.basename(String(filePath ?? "")).trim();
  if (!base) return false;
  if (SECRET_FILE_BASENAMES.has(base.toLowerCase())) return true;
  return SECRET_FILE_PATTERNS.some((re) => re.test(base));
}

export function redactCodingText(raw) {
  if (raw == null) return { text: "", redactedCount: 0, kinds: [] };
  let text = String(raw);
  let redactedCount = 0;
  const kinds = new Set();

  for (const { kind, re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (kind === "BEARER_TOKEN") {
      text = text.replace(re, (_, prefix) => {
        redactedCount += 1;
        kinds.add(kind);
        return `${prefix}[REDACTED:${kind}]`;
      });
    } else {
      text = text.replace(re, () => {
        redactedCount += 1;
        kinds.add(kind);
        return `[REDACTED:${kind}]`;
      });
    }
  }

  // Secondary pass through OpenAGI's existing fleet redactor for any remaining
  // env-style assignments or webhook tokens.
  const afterFleet = redactSecrets(text);
  if (afterFleet !== text) {
    redactedCount += 1;
    kinds.add("FLEET_SECRET");
    text = afterFleet;
  }

  return { text, redactedCount, kinds: [...kinds] };
}

export function stripSecretFields(value, { droppedFields = new Set(), stats = { redactedCount: 0 }, depth = 0 } = {}) {
  if (value == null) {
    return { value, droppedFields: [...droppedFields], redactedCount: stats.redactedCount };
  }
  if (depth > 12) {
    stats.redactedCount += 1;
    return { value: "[REDACTED:DEPTH_LIMIT]", droppedFields: [...droppedFields], redactedCount: stats.redactedCount };
  }
  if (typeof value === "string") {
    const { text, redactedCount } = redactCodingText(value);
    stats.redactedCount += redactedCount;
    return { value: text, droppedFields: [...droppedFields], redactedCount: stats.redactedCount };
  }
  if (Array.isArray(value)) {
    const out = value.map((item) => stripSecretFields(item, { droppedFields, stats, depth: depth + 1 }).value);
    return { value: out, droppedFields: [...droppedFields], redactedCount: stats.redactedCount };
  }
  if (typeof value !== "object") {
    return { value, droppedFields: [...droppedFields], redactedCount: stats.redactedCount };
  }

  const out = {};
  for (const [key, rawVal] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (DROPPED_FIELD_SET.has(lower)) {
      droppedFields.add(key);
      continue;
    }
    // Strip mcpServers.<name>.env and mcpServers.<name>.headers unconditionally.
    if (key === "mcpServers" && rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)) {
      const sanitizedServers = {};
      for (const [srvName, srvCfg] of Object.entries(rawVal)) {
        if (!srvCfg || typeof srvCfg !== "object") continue;
        const copy = { ...srvCfg };
        if ("env" in copy) {
          droppedFields.add(`mcpServers.${srvName}.env`);
          delete copy.env;
        }
        if ("headers" in copy) {
          droppedFields.add(`mcpServers.${srvName}.headers`);
          delete copy.headers;
        }
        sanitizedServers[srvName] = stripSecretFields(copy, { droppedFields, stats, depth: depth + 2 }).value;
      }
      out[key] = sanitizedServers;
      continue;
    }
    out[key] = stripSecretFields(rawVal, { droppedFields, stats, depth: depth + 1 }).value;
  }
  return { value: out, droppedFields: [...droppedFields], redactedCount: stats.redactedCount };
}

export function redactCodingEvent(event) {
  if (!event || typeof event !== "object") {
    return { event, redactedCount: 0, droppedFields: [] };
  }
  let redactedCount = 0;
  const droppedSet = new Set();

  const walk = (val, depth = 0) => {
    if (val == null) return val;
    if (depth > 10) {
      redactedCount += 1;
      return "[REDACTED:DEPTH_LIMIT]";
    }
    if (typeof val === "string") {
      const res = redactCodingText(val);
      redactedCount += res.redactedCount;
      return res.text;
    }
    if (Array.isArray(val)) return val.map((item) => walk(item, depth + 1));
    if (typeof val !== "object") return val;
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (DROPPED_FIELD_SET.has(k.toLowerCase())) {
        droppedSet.add(k);
        continue;
      }
      out[k] = walk(v, depth + 1);
    }
    return out;
  };

  return {
    event: walk(event),
    redactedCount,
    droppedFields: [...droppedSet]
  };
}

const STREAM_SECRET_PREFIXES = [
  "-----begin",
  "sk-ant-",
  "sk-proj-",
  "sk-svcacct-",
  "sk-admin-",
  "sk-",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "akia",
  "asia",
  "xoxb-",
  "xoxa-",
  "xoxp-",
  "xoxr-",
  "xoxs-",
  "eyj",
  "gaaaaa",
  "authorization:",
  "bearer",
  "https://ping.buzzkit.dev/",
  "--csrf_token",
  "--host_bridge_token",
  "x-codeium-csrf-token",
  "\"csrftoken\""
];

// Boundary-aware stream redactor: prevents secrets split across adjacent token
// chunks (e.g. `sk-ant-` + `api03-...`, `ghp_` + `...`, multi-chunk PEM keys)
// from leaking before the full token arrives, while letting ordinary non-secret
// text stream immediately without artificial buffering.
export class StreamingSecretRedactor {
  constructor({ holdbackChars = 128 } = {}) {
    this.holdbackChars = Math.max(32, Number(holdbackChars) || 128);
    this.emitted = "";
    this.pending = "";
    this.hasInput = false;
  }

  get raw() {
    return this.emitted + this.pending;
  }

  _safePrefixLen(redactedText) {
    let cut = redactedText.length;

    // 1. Hold back any unclosed PEM private key block.
    const pemStart = redactedText.lastIndexOf("-----BEGIN ");
    if (pemStart >= 0) {
      const pemEnd = redactedText.indexOf("-----END ", pemStart);
      if (pemEnd < 0 || redactedText.indexOf("PRIVATE KEY-----", pemEnd) < 0) {
        cut = Math.min(cut, pemStart);
      }
    }

    // 2. Inspect trailing window for in-progress Authorization/Bearer headers or env assignments.
    // Anchor the window before the trailing token's leading whitespace so arbitrarily long
    // credential values never age their identifying prefix out of the lookback window.
    const lastWs = Math.max(
      redactedText.lastIndexOf(" "),
      redactedText.lastIndexOf("\n"),
      redactedText.lastIndexOf("\r"),
      redactedText.lastIndexOf("\t")
    );
    const winStart = Math.max(0, (lastWs >= 0 ? lastWs : 0) - this.holdbackChars);
    const tail = redactedText.slice(winStart);
    const authMatch = /(?:^|[^A-Za-z0-9])(authorization(?:\s*:?(?:\s*bearer)?(?:\s+[A-Za-z0-9._~+/=-]*)?)?|bearer(?:\s+[A-Za-z0-9._~+/=-]*)?)\s*$/i.exec(tail);
    if (authMatch) {
      const prefixLen = authMatch[0].length - authMatch[1].length - (authMatch[0].length - authMatch[0].trimEnd().length);
      cut = Math.min(cut, winStart + authMatch.index + Math.max(0, prefixLen));
    }
    const envMatch = /(?:^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|password|passwd|auth)[A-Za-z0-9_.-]*(?:\s*[:=]\s*[^\s\n]*|\s*))$/i.exec(tail);
    if (envMatch) {
      const leadingBoundary = envMatch[0].length - envMatch[1].length;
      cut = Math.min(cut, winStart + envMatch.index + leadingBoundary);
    }
    const webhookMatch = /https?:\/\/ping\.buzzkit\.dev(?:\/[^\s"')]*)?$/i.exec(tail);
    if (webhookMatch) {
      cut = Math.min(cut, winStart + webhookMatch.index);
    }
    const csrfMatch = /(?:--(?:csrf_token|host_bridge_token)(?:\s*[= ]\s*\S*|\s*)|(?:x-codeium-csrf-token|"csrfToken")["']?(?:\s*[:=]\s*["']?[^\s"',}]*|\s*))$/i.exec(tail);
    if (csrfMatch) {
      cut = Math.min(cut, winStart + csrfMatch.index);
    }

    // 3. Check the trailing non-whitespace token for any partial or in-progress secret prefix,
    //    or an incomplete identifier/assignment name (e.g. `SERVICE_TOK` + `EN=secret`) that has
    //    not yet reached a whitespace boundary.
    const tokStart = lastWs + 1;
    if (tokStart < redactedText.length) {
      const tok = redactedText.slice(tokStart);
      const tokLower = tok.toLowerCase();
      // Check both the start of the whitespace-delimited token and any sub-token
      // starting after non-alphanumeric punctuation/separators (e.g. `value:sk-`,
      // `url=ghp_`, `("xoxb-`, Markdown `**sk-proj-`, `_ghp_`, `` `sk- ``) so
      // prefixed partial secrets never stream before full redaction.
      const candidateOffsets = [0];
      for (let i = 0; i < tokLower.length; i += 1) {
        const ch = tokLower[i];
        if (!/[a-z0-9]/.test(ch)) {
          if (i + 1 < tokLower.length) candidateOffsets.push(i + 1);
        }
      }
      for (const offset of candidateOffsets) {
        const sub = tokLower.slice(offset);
        if (!sub) continue;
        if (STREAM_SECRET_PREFIXES.some((p) => sub.startsWith(p) || p.startsWith(sub))) {
          cut = Math.min(cut, tokStart + offset);
          break;
        }
        const rawSub = tok.slice(offset);
        if (rawSub.length <= this.holdbackChars && /^[A-Za-z0-9_.-]+$/.test(rawSub)) {
          cut = Math.min(cut, tokStart + offset);
          break;
        }
      }
      if (/=$|:$|\/$/.test(tokLower)) {
        cut = Math.min(cut, tokStart);
      }
    }

    // 4. Never slice inside ANY PEM block (unclosed or complete) before redaction.
    const pemRe = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
    let pemMatch;
    while ((pemMatch = pemRe.exec(redactedText)) !== null) {
      const start = pemMatch.index;
      const end = pemMatch.index + pemMatch[0].length;
      const isClosed = /-----END [A-Z0-9 ]*PRIVATE KEY-----$/.test(pemMatch[0]);
      if ((!isClosed && start < cut) || (isClosed && start < cut && cut < end)) {
        cut = Math.min(cut, start);
        break;
      }
    }

    // 4. Never slice in the middle of a `[REDACTED:...]` tag.
    const openBracket = redactedText.lastIndexOf("[REDACTED:", cut);
    if (openBracket >= 0) {
      const closeBracket = redactedText.indexOf("]", openBracket);
      if (closeBracket < 0 || closeBracket >= cut) {
        cut = Math.min(cut, openBracket);
      }
    }

    return Math.max(0, cut);
  }

  push(chunk) {
    const piece = String(chunk ?? "");
    if (!piece) return "";
    this.hasInput = true;
    this.pending += piece;
    const safeCut = this._safePrefixLen(this.pending);
    if (safeCut <= 0) return "";
    const readyRaw = this.pending.slice(0, safeCut);
    this.pending = this.pending.slice(safeCut);
    const delta = redactCodingText(readyRaw).text;
    this.emitted += delta;
    return delta;
  }

  emittedText() {
    return this.emitted;
  }

  text() {
    return this.emitted;
  }

  flush() {
    const tailSafe = this.pending ? redactCodingText(this.pending).text : "";
    this.pending = "";
    if (tailSafe) this.emitted += tailSafe;
    return { delta: tailSafe, text: this.emitted };
  }
}
