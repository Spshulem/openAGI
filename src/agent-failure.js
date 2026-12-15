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
  const causeCode = safeErrorField(error?.cause, "code");
  const causeName = safeErrorField(error?.cause, "name");
  const causeMessage = safeErrorMessage(error?.cause);
  const detail = `${code} ${name} ${message} ${causeCode} ${causeName} ${causeMessage}`;

  if (code.startsWith("device-model-") && Object.hasOwn(PUBLIC_FAILURES, code)) {
    return { code, message: PUBLIC_FAILURES[code] };
  }

  if (code === "INPUT_CONTEXT_TOO_LARGE") return { code: "input-limit", message: PUBLIC_FAILURES["input-limit"] };
  if (code === "claude-login-required") return {
    code: "provider-auth",
    message: "The OpenAGI hub couldn't verify its Claude subscription. Check Claude CLI sign-in on the hub."
  };
  if (code === "claude-plan-limit") return {
    code: "provider-rate-limit", message: "Claude subscription limit reached. Check the account reset time on the hub."
  };
  if (code === "CLI_NOT_INSTALLED") return {
    code: "provider-unavailable", message: "The selected CLI was not found on the OpenAGI hub. Check its installation and executable path."
  };
  // ChatGPT plan errors carry their own stable codes (chatgpt-provider.js).
  if (code === "codex-login-required") return { code: "provider-auth", message: "Install Codex and run 'codex login' with ChatGPT on the OpenAGI hub." };
  if (code === "codex-plan-limit") return { code: "provider-rate-limit", message: "Codex subscription limit reached. Retry when your plan resets." };
  if (code === "chatgpt-signed-out" || code === "chatgpt-not-eligible") return { code: "provider-auth", message: "Sign in with ChatGPT on the OpenAGI hub and check your plan access." };
  if (code === "chatgpt-plan-limit") return { code: "provider-rate-limit", message: withDiagnosticHint(PUBLIC_FAILURES["provider-rate-limit"], error) };
  if (code === "PROVIDER_CONFIG_MISMATCH") return { code: "provider-config", message: PUBLIC_FAILURES["provider-config"] };
  if (/unsupported_country_region_territory|country,? region,? or territory not supported|(?:country|region|territory).{0,40}(?:not supported|unsupported)/i.test(detail)) {
    return { code: "provider-region", message: PUBLIC_FAILURES["provider-region"] };
  }
  if (code === "BUDGET_EXCEEDED" || /\b(?:daily )?budget\b|spend cap/i.test(detail)) {
    return {
      code: "budget",
      message: formatBudgetFailureMessage(PUBLIC_FAILURES.budget, `${message} ${causeMessage}`)
    };
  }
  const status = Number(error?.status ?? error?.providerStatus);
  if (status === 401 || status === 403 || /\b(?:401|403)\b|api[_ -]?key|credential|authentication|unauthori[sz]ed|forbidden/i.test(detail)) {
    return { code: "provider-auth", message: PUBLIC_FAILURES["provider-auth"] };
  }
  if (status === 429 || /\b(?:429|rate limit|too many requests|insufficient_quota)\b/i.test(detail)) {
    return { code: "provider-rate-limit", message: withDiagnosticHint(PUBLIC_FAILURES["provider-rate-limit"], error) };
  }
  if (/AbortError|TimeoutError|timed? out|absolute timeout|idle timeout|ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT/i.test(detail)) {
    return { code: "provider-timeout", message: withDiagnosticHint(PUBLIC_FAILURES["provider-timeout"], error) };
  }
  if (code === "EMPTY_MODEL_RESPONSE" || /empty final response|returned no answer|(?:Claude|Codex) CLI returned no structured response/i.test(detail)) {
    return { code: "provider-empty-response", message: PUBLIC_FAILURES["provider-empty-response"] };
  }
  if (isTransientProviderError(error)) {
    return { code: "provider-transient", message: withDiagnosticHint(PUBLIC_FAILURES["provider-transient"], error) };
  }
  if (PROVIDER_MODEL_UNAVAILABLE_TEXT.test(detail)) {
    return { code: "provider-unavailable", message: withDiagnosticHint(PUBLIC_FAILURES["provider-unavailable"], error) };
  }
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|UND_ERR_[A-Z_]+)\b|network|fetch failed|provider unavailable|request failed with 5\d\d|stream (?:ended|was unavailable)/i.test(detail)) {
    return { code: "provider-unavailable", message: withDiagnosticHint(PUBLIC_FAILURES["provider-unavailable"], error) };
  }
  return { code: "agent-error", message: withDiagnosticHint(PUBLIC_FAILURES["agent-error"], error) };
}

const TRANSIENT_PROVIDER_STATUSES = new Set([429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);
const TRANSIENT_PROVIDER_TEXT = /fetch failed|socket hang up|other side closed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EPIPE|EAI_AGAIN|UND_ERR_[A-Z_]+|stream ended before|stream was unavailable|overloaded|server_is_overloaded|service_unavailable_error|auth_unavailable|server_error|internal server error|bad gateway|service unavailable|gateway time-?out|temporarily unavailable/i;
const PROVIDER_MODEL_UNAVAILABLE_TEXT = /\bunknown provider for model\b|\bmodel_not_found\b|\bauth_not_found\b|\bno auth available\b|\bno available accounts\b|\ball accounts (?:are )?(?:disabled|exhausted|unavailable)\b|\bprovider (?:is )?(?:disabled|unavailable)\b|\bmodel\s+[`"']?[A-Za-z0-9._:/-]{2,64}[`"']?\s+(?:is\s+)?(?:not\s+(?:found|available|supported)|does not exist|unavailable)/i;
const TURN_LEVEL_TIMEOUT_TEXT = /exceeded its (?:absolute|idle) timeout/i;
const NON_RETRYABLE_QUOTA_TEXT = /insufficient_quota|billing_hard_limit|quota_exceeded/i;

// A model-provider failure that a short, bounded retry can fix: a 5xx or an
// overloaded model, transient 429 rate limits (excluding hard quota/plan limits),
// undici connect/headers/body timeouts, DNS/socket failures, or a stream cut
// before its terminal event. Never: an owner stop, auth, hard quota/plan limits,
// input limits, budget, or a turn-level AbortError / absolute or idle timeout
// (the turn has already waited its full timeout; a retry would double it).
export function isTransientProviderError(error) {
  if (!error || typeof error !== "object") return false;
  if (["BUDGET_EXCEEDED", "codex-plan-limit", "codex-login-required", "claude-plan-limit", "claude-login-required"].includes(error.code)) return false;
  if (error.name === "AbortError" || error.code === "OWNER_INTERRUPTED") return false;
  if (error.code === "chatgpt-plan-limit" || error.code === "chatgpt-signed-out" || error.code === "chatgpt-not-eligible") return false;
  if (error.code === "chatgpt-unavailable") return true;

  const text = `${safeErrorField(error, "code")} ${safeErrorField(error.cause, "code")} ${safeErrorField(error, "upstreamType")} ${safeErrorMessage(error)} ${safeErrorMessage(error.cause)}`;
  if (TURN_LEVEL_TIMEOUT_TEXT.test(text)) return false;

  const status = Number(error.status ?? error.providerStatus);
  if (Number.isFinite(status) && status > 0) {
    if (status === 429 && NON_RETRYABLE_QUOTA_TEXT.test(text)) return false;
    return TRANSIENT_PROVIDER_STATUSES.has(status);
  }
  if (typeof error.code === "string" && error.code.startsWith("chatgpt-")) return false;
  if (error.name === "TimeoutError" || error.code === "TimeoutError") return false;
  return TRANSIENT_PROVIDER_TEXT.test(text);
}

function formatBudgetDollar(raw) {
  const numeric = Number(String(raw ?? "").replace(/,/g, ""));
  if (!Number.isFinite(numeric)) return `$${raw}`;
  if (numeric > 0 && numeric < 0.01) return `$${numeric.toFixed(4)}`;
  return `$${numeric.toFixed(2)}`;
}

function formatBudgetFailureMessage(baseMessage, detail) {
  const match = /\$(\d[\d,]*(?:\.\d+)?)\s*(?:\/|\bof\b)\s*\$(\d[\d,]*(?:\.\d+)?)/i.exec(String(detail ?? ""));
  if (!match) return baseMessage;
  const spent = formatBudgetDollar(match[1]);
  const limit = formatBudgetDollar(match[2]);
  return `${baseMessage} (${spent} / ${limit}). Add budget for today or raise your daily limit to continue.`;
}

function safeProviderTag(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!raw) return "";
  const cleaned = raw.replace(/[^a-z0-9._-]/g, "").slice(0, 32);
  return cleaned;
}

function safeCauseCodeTag(error) {
  for (const candidate of [safeErrorField(error?.cause, "code"), safeErrorField(error, "code")]) {
    const trimmed = candidate.trim();
    if (/^[A-Z][A-Z0-9_]{2,40}$/.test(trimmed)) return trimmed;
  }
  return "";
}

function withDiagnosticHint(baseMessage, error) {
  if (!error || typeof error !== "object") return baseMessage;
  const parts = [];
  const provider = safeProviderTag(error.openagiProvider ?? error.provider);
  if (provider) parts.push(provider);
  const status = Number(error.status ?? error.providerStatus);
  if (Number.isFinite(status) && status > 0) {
    parts.push(`HTTP ${Math.trunc(status)}`);
  } else {
    const causeCode = safeCauseCodeTag(error);
    if (causeCode) parts.push(causeCode);
  }
  const attempts = Number(error.openagiProviderAttempts);
  if (Number.isInteger(attempts) && attempts > 1) {
    parts.push(`${attempts} attempts`);
  }
  if (parts.length === 0) return baseMessage;
  const hint = redactFailureDiagnostic(parts.join(", ")).slice(0, 120);
  return hint ? `${baseMessage} (${hint})` : baseMessage;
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
  const provider = boundedString(context.provider, 80);
  const model = boundedString(context.model, 120);
  const record = {
    at: new Date().toISOString(),
    event: "agent-turn-failed",
    level: "error",
    component: "agent",
    code: failure.code,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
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

export function safeErrorDiagnostic(error) {
  const parts = [];
  try {
    if (typeof error?.stack === "string" && error.stack) {
      parts.push(error.stack);
    } else {
      const msg = safeErrorMessage(error);
      if (msg) parts.push(msg);
    }
    const code = safeErrorField(error, "code");
    if (code && !parts.join(" ").includes(code)) parts.push(`code=${code}`);
    const status = Number(error?.status ?? error?.providerStatus);
    if (Number.isFinite(status) && status > 0) parts.push(`status=${Math.trunc(status)}`);
    let cause = error?.cause;
    let depth = 0;
    while (cause && depth < 3) {
      const causeCode = safeErrorField(cause, "code");
      const causeMessage = safeErrorMessage(cause);
      const causeParts = [causeCode ? `code=${causeCode}` : "", causeMessage].filter(Boolean);
      if (causeParts.length > 0) parts.push(`cause: ${causeParts.join(" ")}`);
      cause = cause?.cause;
      depth += 1;
    }
  } catch { /* fall through */ }
  return parts.join(" | ");
}

function boundedString(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
