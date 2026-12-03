import { STOPPED_TEXT } from "./message-turns.js";
const PUBLIC_FAILURES = Object.freeze({
  "image-input-unsupported": "This model cannot view images. Choose a vision-capable model in Model settings, then send the images again.",
  budget: "Daily budget exceeded",
  "provider-auth": "The model provider needs attention. Check its API key in Settings.",
  "provider-config": "This key belongs to OpenRouter. Set a Responses-compatible base URL and its model in setup, or use an OpenAI API key.",
  "provider-region": "The model provider does not support requests from your region. Choose a provider available in your region in Settings.",
  "provider-rate-limit": "The model provider is temporarily rate-limited. Try again shortly.",
  "provider-timeout": "The model provider timed out. Check its connection and try again.",
  "provider-empty-response": "The model returned no answer after retrying. Please try again.",
  "provider-unavailable": "The model provider is unavailable. Check its connection and try again.",
  // A server-side or connection failure that is normally brief (5xx, an
  // overloaded model, a dropped stream), still failing after the bounded
  // retries in model-provider.js. Not the owner's connection.
  "provider-transient": "The model provider had a temporary failure and didn't recover after retrying. Try again shortly.",
  "device-model-download-required": "Download Gemini Nano in Chat options before using the phone agent.",
  "device-model-downloading": "Gemini Nano is still downloading. Open Chat options to see its progress.",
  "device-model-unsupported": "The on-device model isn't available on this phone. Check for system updates or choose another model in Chat options.",
  "device-model-foreground-required": "Keep OpenAGI open and your phone unlocked while Gemini Nano replies.",
  "device-model-busy": "Gemini Nano is busy. Wait a moment and try again with OpenAGI open.",
  "device-model-quota": "Android has temporarily limited Gemini Nano's battery usage. Try again later or choose another model.",
  "device-model-system-update": "Gemini Nano needs an Android or Google AICore update. Check for updates, then reopen OpenAGI.",
  "device-model-storage": "Gemini Nano needs more free storage on this phone. Free up space, then check the model in Chat options.",
  "device-model-input-limit": "This conversation is too long for the on-device model. Start a new chat or send a shorter message.",
  "device-model-rejected": "Gemini Nano couldn't answer that message. Try rephrasing it.",
  "device-model-unavailable": "The phone's on-device model isn't ready. Check it in Chat options and keep OpenAGI open while it replies.",
  "device-model-timeout": "The phone's on-device model took too long to reply. Keep OpenAGI open and try again.",
  "input-limit": "This request exceeds the configured input limit. Shorten your message, or increase OPENAGI_MAX_INPUT_TOKENS in your .env file and restart the daemon.",
  "agent-error": "The agent couldn't complete that request. Check the local daemon log for details.",
  // Not a fault: the owner stopped the reply to send something else first.
  // An action that was already running may have finished; none is undone.
  stopped: STOPPED_TEXT,
  // Taken out of the hub's conversation queue (by any device) before it ran.
  removed: "Removed from the queue before it ran. Nothing was sent to the agent.",
  "sender-unpaired": "Not run: the device that sent this was unpaired before its turn came."
});

const loggedFailures = new WeakSet();

// Provider and tool errors are remote input. Reduce them to a small, stable
// public taxonomy before they reach chat history, HTTP responses, or browser
// events; the detailed diagnostic belongs only in the daemon's local log.
export function classifyAgentFailure(error) {
  if (error?.code === "SENDER_UNPAIRED") return { code: "sender-unpaired", message: PUBLIC_FAILURES["sender-unpaired"] };
  if (error?.code === "QUEUE_REMOVED") return { code: "removed", message: PUBLIC_FAILURES.removed };
  if (error?.code === "OWNER_INTERRUPTED") return { code: "stopped", message: PUBLIC_FAILURES.stopped };
  if (error?.code === "IMAGE_INPUT_UNSUPPORTED") return { code: "image-input-unsupported", message: PUBLIC_FAILURES["image-input-unsupported"] };
  const code = safeErrorField(error, "code");
  const name = safeErrorField(error, "name");
  const message = safeErrorMessage(error);
  const detail = `${code} ${name} ${message}`;

  if (code.startsWith("device-model-") && Object.hasOwn(PUBLIC_FAILURES, code)) {
    return { code, message: PUBLIC_FAILURES[code] };
  }

  if (code === "INPUT_CONTEXT_TOO_LARGE") return { code: "input-limit", message: PUBLIC_FAILURES["input-limit"] };
  // ChatGPT plan errors carry their own stable codes (chatgpt-provider.js).
  if (code === "chatgpt-signed-out" || code === "chatgpt-not-eligible") return { code: "provider-auth", message: PUBLIC_FAILURES["provider-auth"] };
  if (code === "chatgpt-plan-limit") return { code: "provider-rate-limit", message: PUBLIC_FAILURES["provider-rate-limit"] };
  if (code === "PROVIDER_CONFIG_MISMATCH") return { code: "provider-config", message: PUBLIC_FAILURES["provider-config"] };
  if (/unsupported_country_region_territory|country,? region,? or territory not supported|(?:country|region|territory).{0,40}(?:not supported|unsupported)/i.test(detail)) {
    return { code: "provider-region", message: PUBLIC_FAILURES["provider-region"] };
  }
  if (code === "BUDGET_EXCEEDED" || /\b(?:daily )?budget\b|spend cap/i.test(detail)) {
    return { code: "budget", message: PUBLIC_FAILURES.budget };
  }
  if (/\b(?:401|403)\b|api[_ -]?key|credential|authentication|unauthori[sz]ed|forbidden/i.test(detail)) {
    return { code: "provider-auth", message: PUBLIC_FAILURES["provider-auth"] };
  }
  if (/\b(?:429|rate limit|too many requests|insufficient_quota)\b/i.test(detail)) {
    return { code: "provider-rate-limit", message: PUBLIC_FAILURES["provider-rate-limit"] };
  }
  if (/AbortError|TimeoutError|timed? out|absolute timeout|idle timeout|ETIMEDOUT/i.test(detail)) {
    return { code: "provider-timeout", message: PUBLIC_FAILURES["provider-timeout"] };
  }
  if (code === "EMPTY_MODEL_RESPONSE" || /empty final response|returned no answer/i.test(detail)) {
    return { code: "provider-empty-response", message: PUBLIC_FAILURES["provider-empty-response"] };
  }
  if (isTransientProviderError(error)) {
    return { code: "provider-transient", message: PUBLIC_FAILURES["provider-transient"] };
  }
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|UND_ERR_[A-Z_]+)\b|network|fetch failed|provider unavailable|request failed with 5\d\d|stream (?:ended|was unavailable)/i.test(detail)) {
    return { code: "provider-unavailable", message: PUBLIC_FAILURES["provider-unavailable"] };
  }
  return { code: "agent-error", message: PUBLIC_FAILURES["agent-error"] };
}

const TRANSIENT_PROVIDER_STATUSES = new Set([500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);
const TRANSIENT_PROVIDER_TEXT = /fetch failed|socket hang up|other side closed|ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN|UND_ERR_[A-Z_]+|stream ended before|stream was unavailable|overloaded|server_error|internal server error|bad gateway|service unavailable|gateway time-?out|temporarily unavailable/i;

// A model-provider failure that a short, bounded retry can fix: a 5xx or an
// overloaded model, a connection reset or refused, or a stream cut before
// its terminal event. Never: an owner stop, auth, quota or rate limits,
// input limits, budget, or a timeout (the turn has already waited its full
// timeout; a retry would double it).
export function isTransientProviderError(error) {
  if (!error || typeof error !== "object") return false;
  if (error.name === "AbortError" || error.code === "OWNER_INTERRUPTED") return false;
  const status = Number(error.status ?? error.providerStatus);
  if (Number.isFinite(status) && status > 0) return TRANSIENT_PROVIDER_STATUSES.has(status);
  if (error.code === "chatgpt-unavailable") return true;
  if (typeof error.code === "string" && error.code.startsWith("chatgpt-")) return false;
  const text = `${safeErrorField(error, "code")} ${safeErrorField(error.cause, "code")} ${safeErrorField(error, "upstreamType")} ${safeErrorMessage(error)}`;
  if (/TimeoutError|timed? ?out/i.test(text)) return false;
  return TRANSIENT_PROVIDER_TEXT.test(text);
}

export function publicAgentFailure(error, sessionId = null, requestId = null) {
  const failure = classifyAgentFailure(error);
  return {
    code: failure.code,
    error: failure.message,
    sessionId: boundedString(sessionId, 500) || null,
    ...(requestId ? { requestId } : {})
  };
}

export function logAgentFailure(error, context = {}) {
  if (error && (typeof error === "object" || typeof error === "function")) {
    if (loggedFailures.has(error)) return;
    loggedFailures.add(error);
  }

  const failure = classifyAgentFailure(error);
  // The owner stopping a reply is not a fault: one line, no stack.
  if (failure.code === "stopped" || failure.code === "removed") {
    const note = { at: new Date().toISOString(), event: "agent-turn-interrupted", level: "info", component: "agent",
      sessionId: boundedString(context.sessionId, 500) || null, requestId: boundedString(context.requestId, 200) || null };
    try { process.stderr.write(`[openagi] ${JSON.stringify(note)}\n`); } catch { /* diagnostics are best-effort */ }
    return;
  }
  const diagnostic = redactFailureDiagnostic(safeErrorDiagnostic(error)).slice(0, 16_000);
  const record = {
    at: new Date().toISOString(),
    event: "agent-turn-failed",
    level: "error",
    component: "agent",
    code: failure.code,
    sessionId: boundedString(context.sessionId, 500) || null,
    requestId: boundedString(context.requestId, 200) || null,
    diagnostic: diagnostic || "Unknown agent error"
  };
  try { process.stderr.write(`[openagi] ${JSON.stringify(record)}\n`); } catch { /* diagnostics are best-effort */ }
}

export function redactFailureDiagnostic(value) {
  return String(value ?? "")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/\b(?:sk|sk-ant|xox[baprs])-?[A-Za-z0-9_-]{8,}\b/gi, "[REDACTED]")
    .replace(/\b(?:ghp|github_pat)_[A-Za-z0-9_]{8,}\b/gi, "[REDACTED]")
    .replace(/([?&](?:api[_-]?key|key|token|secret|password|access_token)=)[^&#\s]+/gi, "$1[REDACTED]")
    .replace(/\b((?:OPENAI|ANTHROPIC|OPENAGI)_[A-Z0-9_]*(?:KEY|TOKEN)|API[_-]?KEY)\s*[=:]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    // Preserve a useful origin while dropping URL userinfo, paths and query
    // material supplied by a remote/compatible provider.
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (raw) => {
      try {
        const parsed = new URL(raw);
        return `${parsed.protocol}//${parsed.host}/[REDACTED]`;
      } catch {
        return "[REDACTED_URL]";
      }
    })
    .replace(/\bfile:\/\/\/[^\s)]+/gi, "file:///[LOCAL_PATH]")
    .replace(/(^|[\s(])\/(?:Users|home|private|var|tmp|opt|Volumes)\/[^\s):]+/gm, "$1[LOCAL_PATH]")
    .replace(/\b[A-Za-z]:\\(?:Users|Temp|Windows)\\[^\s):]+/g, "[LOCAL_PATH]");
}

function safeErrorField(error, key) {
  try { return typeof error?.[key] === "string" ? error[key].slice(0, 500) : ""; } catch { return ""; }
}

function safeErrorMessage(error) {
  try {
    if (typeof error?.message === "string") return error.message.slice(0, 16_000);
    if (typeof error === "string") return error.slice(0, 16_000);
  } catch { /* fall through */ }
  return "";
}

function safeErrorDiagnostic(error) {
  try {
    if (typeof error?.stack === "string" && error.stack) return error.stack;
  } catch { /* fall through */ }
  return safeErrorMessage(error);
}

function boundedString(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
