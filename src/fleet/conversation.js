import { scheduledRunLabel } from "../scheduled-message.js";
// Owner-only context for a thread already present in the fleet. Reads stay
// bounded and use source paths/IDs from the scan, never from the caller.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { SUPERVISOR_PREFIX, openReadOnlyDb, parseJsonLines, readTail, redactSecrets, toIso } from "./contracts.js";
import { cleanCodexUserText, userInputKind } from "./sources/codex.js";
import { isOwnerText } from "./sources/claude.js";
import { readWorkbenchTranscript } from "./sources/workbench.js";
import { findAntigravityTranscriptPathSync } from "../coding/importers/antigravity.js";
import { unwrapAntigravityPluginSessionId } from "../coding/importers/paseo.js";
import { readJsonFile, safeFilename } from "../file-utils.js";

const READ_BYTES = 1024 * 1024;
const MAX_MESSAGES = 80;
const MAX_LIMIT = 200;
const MAX_TEXT = 16_000;
const MAX_TOTAL = 120_000;
const LIVE_READ_TIMEOUT_MS = 4_000;
const LINKED_CACHE_TTL_MS = 60_000;
const LINKED_CACHE_MISS_REVALIDATE_MS = 2_000;
const LINKED_CACHE_MAX_HOMES = 4;
const LINKED_CACHE_MAX_ENTRIES = 10_000;

const USER_REQUEST_TAG_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SAFE_ID_RE = /^[A-Za-z0-9_.-]+$/;

const linkedTranscriptCache = new Map();

export function clearLinkedTranscriptCache() {
  linkedTranscriptCache.clear();
}

function withReadTimeout(promise, ms = LIVE_READ_TIMEOUT_MS, label = "transcript read") {
  const limitMs = Number.isFinite(ms) && ms > 0 ? ms : LIVE_READ_TIMEOUT_MS;
  let timer = null;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${limitMs}ms`)), limitMs);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => ["text", "Text", "output_text"].includes(part?.type) && typeof part.text === "string")
    .map((part) => part.text).join("\n");
}

export function questionText(input) {
  const questions = Array.isArray(input?.questions) ? input.questions : [];
  return questions.filter((q) => q && typeof (q.question ?? q.title) === "string").map((q) => [q.question ?? q.title,
    ...(Array.isArray(q.options) ? q.options : []).map((o) => typeof o === "string" ? o : o?.label)
      .filter((label) => typeof label === "string" && label.trim()).map((label) => `• ${label}`)]
    .join("\n")).join("\n\n");
}

function claudeQuestionText(content) {
  return (Array.isArray(content) ? content : []).filter((block) => block?.type === "tool_use" && /(?:^|__)AskUserQuestion$/.test(block.name ?? ""))
    .map((block) => questionText(block.input)).filter(Boolean).join("\n\n");
}

function claudeAssistantText(content) {
  const blocks = Array.isArray(content) ? content : [];
  // Only a reply sent to a session socket is owner-visible. Other tool
  // inputs, including messages to subagents, stay out of the conversation.
  const relayed = blocks.find((block) => block?.type === "tool_use" && block.name === "SendMessage" && /^uds:/.test(String(block.input?.to ?? ""))
    && typeof block.input?.message === "string")?.input.message.trim();
  return [relayed || textOf(content), claudeQuestionText(content)].filter(Boolean).join("\n\n");
}

function append(messages, role, text, at) {
  if (typeof text !== "string" || !text.trim()) return;
  const clean = redactSecrets(text).trim();
  const previous = messages.at(-1);
  // A rollout records a reply as a response item, an agent event, and a
  // task_complete. Do not display that same reply three times.
  if (previous?.role === role && previous.text === clean) return;
  messages.push({ role, text: clean, at: toIso(at) });
}

function appendCodexUser(messages, text, at) {
  if (["owner", "reply", "schedule"].includes(userInputKind(text))) append(messages, "user", cleanCodexUserText(text), at);
}

export function codexConversation(text) {
  const messages = [];
  for (const row of parseJsonLines(text)) {
    const p = row.payload ?? {};
    if (row.type === "event_msg") {
      if (p.type === "user_message") appendCodexUser(messages, p.message, row.timestamp);
      else if (p.type === "agent_message" && p.delivery !== "async") append(messages, "assistant", p.message, row.timestamp);
      else if (p.type === "task_complete") append(messages, "assistant", p.last_agent_message, row.timestamp);
      else if (p.type === "item_completed") {
        const item = p.item ?? {};
        if (item.type === "AgentMessage" && item.delivery !== "async") append(messages, "assistant", textOf(item.content), row.timestamp);
        else if (item.type === "UserMessage") appendCodexUser(messages, textOf(item.content), row.timestamp);
      }
    } else if (row.type === "response_item") {
      // User response_items are injected system/environment context.
      if (p.type === "message" && p.role === "assistant") append(messages, "assistant", textOf(p.content), row.timestamp);
      else if (p.type === "function_call" && /(?:^|__)request_user_input(?:_async)?$/.test(p.name ?? "")) {
        try {
          const args = typeof p.arguments === "string" ? JSON.parse(p.arguments) : p.arguments;
          append(messages, "assistant", questionText(args), row.timestamp);
        } catch { /* Incomplete tool arguments are not a message. */ }
      }
    }
  }
  return messages;
}

export function claudeConversation(text) {
  const messages = [];
  for (const row of parseJsonLines(text)) {
    if (row.type === "assistant") append(messages, "assistant", claudeAssistantText(row.message?.content), row.timestamp);
    else if (row.type === "user" && !row.isMeta && !row.isCompactSummary) {
      const text = textOf(row.message?.content).trim();
      if (text && (isOwnerText(row, text) || scheduledRunLabel(text))) append(messages, "user", text, row.timestamp);
    }
  }
  return messages;
}

function antigravityTextOf(raw) {
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof item.text === "string") {
          if (!item.type || ["text", "Text", "output_text", "input_text"].includes(item.type)) return item.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (raw && typeof raw === "object") {
    if (typeof raw.text === "string") return raw.text.trim();
    if (typeof raw.message === "string") return raw.message.trim();
  }
  return "";
}

function cleanAntigravityUserText(raw) {
  const str = String(raw ?? "").trim();
  if (!str) return "";
  const tagged = USER_REQUEST_TAG_RE.exec(str);
  if (tagged?.[1] && tagged[1].trim()) return tagged[1].trim();
  return str;
}

function antigravityTimestamp(row) {
  const raw = row?.created_at ?? row?.timestamp ?? row?.ts ?? row?.createdAt;
  if (raw == null || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return toIso(raw < 1e12 ? raw * 1000 : raw);
  }
  const str = String(raw).trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(str)) {
    return toIso(`${str.replace(" ", "T")}Z`);
  }
  return toIso(str);
}

export function antigravityConversation(text) {
  const messages = [];
  for (const row of parseJsonLines(text)) {
    if (!row || typeof row !== "object") continue;
    const typeUpper = String(row.type ?? "").trim().toUpperCase();
    const sourceUpper = String(row.source ?? "").trim().toUpperCase();
    const roleLower = String(row.role ?? "").trim().toLowerCase();
    if (["CONVERSATION_HISTORY", "CHECKPOINT", "EPHEMERAL_MESSAGE", "SYSTEM_MESSAGE", "GENERIC"].includes(typeUpper)) {
      continue;
    }
    const at = antigravityTimestamp(row);
    const isUser = typeUpper === "USER_INPUT" || sourceUpper === "USER_EXPLICIT" || roleLower === "user";
    if (isUser) {
      const cleaned = cleanAntigravityUserText(antigravityTextOf(row.content ?? row.text ?? row.message));
      if (cleaned && !cleaned.startsWith(SUPERVISOR_PREFIX)) {
        append(messages, "user", cleaned, at);
      }
      continue;
    }
    const isAssistant = typeUpper === "PLANNER_RESPONSE" || roleLower === "assistant" || (sourceUpper === "MODEL" && !typeUpper);
    if (isAssistant) {
      const cleaned = antigravityTextOf(row.modified_response ?? row.response ?? row.content ?? row.text ?? row.message);
      if (cleaned) append(messages, "assistant", cleaned, at);
    }
  }
  return messages;
}

function computeMessageEntry(message, index) {
  const rawText = typeof message?.text === "string" ? message.text : String(message?.text ?? "");
  const text = rawText.slice(0, MAX_TEXT);
  const id = createHash("sha256").update(`${index}\0${message.role}\0${message.at}\0${text}`).digest("hex").slice(0, 24);
  return { text, textTruncated: text.length < rawText.length, id };
}

export function boundConversation(messages, truncated = false, unavailableReason = null, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const rawLimit = options?.limit;
  const effectiveLimit = rawLimit !== undefined && rawLimit !== null && Number.isFinite(Number(rawLimit))
    ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(rawLimit))))
    : MAX_MESSAGES;
  const before = typeof options?.before === "string" && options.before.trim() ? options.before.trim() : null;

  let startIdx = list.length - 1;
  if (before) {
    let cursorIdx = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = computeMessageEntry(list[i], i);
      if (entry.id === before || list[i]?.id === before) {
        cursorIdx = i;
        break;
      }
    }
    if (cursorIdx === -1) {
      return {
        messages: [],
        truncated: Boolean(truncated),
        hasOlder: false,
        oldestMessageId: null,
        totalCount: list.length,
        unavailableReason
      };
    }
    startIdx = cursorIdx - 1;
  }

  const selected = [];
  let total = 0;
  let hitByteLimit = false;
  let anyTextTruncated = false;
  let firstSelectedIdx = -1;
  for (let i = startIdx; i >= 0 && selected.length < effectiveLimit; i--) {
    const message = list[i];
    const entry = computeMessageEntry(message, i);
    if (total + entry.text.length > MAX_TOTAL) { hitByteLimit = true; break; }
    total += entry.text.length;
    if (entry.textTruncated) anyTextTruncated = true;
    firstSelectedIdx = i;
    const label = message.role === "user" && scheduledRunLabel(entry.text);
    selected.unshift(label
      ? { ...message, text: label, actor: "Scheduler", id: entry.id }
      : { ...message, text: entry.text, id: entry.id });
  }

  const hasOlder = selected.length > 0 && firstSelectedIdx > 0;
  const oldestMessageId = selected[0]?.id ?? null;
  const outTruncated = Boolean(truncated || anyTextTruncated || hitByteLimit || hasOlder);
  return {
    messages: selected,
    truncated: outTruncated,
    hasOlder,
    oldestMessageId,
    totalCount: list.length,
    unavailableReason
  };
}

function lastExchange(thread, reason, pageOpts = {}) {
  const messages = [];
  append(messages, "user", thread.lastUserText, thread.lastUserAt);
  append(messages, "assistant", thread.lastAgentFull || thread.lastAgentText, thread.lastAgentFullAt || thread.lastAgentAt);
  return boundConversation(messages, true, reason, pageOpts);
}

function getHomeCache(home) {
  let entry = linkedTranscriptCache.get(home);
  if (!entry) {
    if (linkedTranscriptCache.size >= LINKED_CACHE_MAX_HOMES) {
      const oldestKey = linkedTranscriptCache.keys().next().value;
      if (oldestKey !== undefined) linkedTranscriptCache.delete(oldestKey);
    }
    entry = { claude: null, codex: null, antigravity: null };
    linkedTranscriptCache.set(home, entry);
  }
  return entry;
}

function buildClaudeIndex(home) {
  const byId = new Map();
  const projectsRoot = path.join(home, ".claude", "projects");
  try {
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const projDir = path.join(projectsRoot, entry.name);
      let files = [];
      try { files = fs.readdirSync(projDir); } catch { continue; }
      for (const fn of files) {
        if (!fn.endsWith(".jsonl")) continue;
        const id = fn.slice(0, -6);
        if (id && !byId.has(id)) {
          byId.set(id, path.join(projDir, fn));
          if (byId.size >= LINKED_CACHE_MAX_ENTRIES) return { builtAt: Date.now(), byId };
        }
      }
    }
  } catch { /* ignore */ }
  return { builtAt: Date.now(), byId };
}

function buildCodexIndex(home) {
  const byId = new Map();
  const files = [];
  const sessionsRoot = path.join(home, ".codex", "sessions");
  try {
    for (const y of fs.readdirSync(sessionsRoot)) {
      const yDir = path.join(sessionsRoot, y);
      let months = [];
      try { months = fs.readdirSync(yDir); } catch { continue; }
      for (const m of months) {
        const mDir = path.join(yDir, m);
        let days = [];
        try { days = fs.readdirSync(mDir); } catch { continue; }
        for (const d of days) {
          const dDir = path.join(mDir, d);
          let names = [];
          try { names = fs.readdirSync(dDir); } catch { continue; }
          for (const fn of names) {
            if (!fn.endsWith(".jsonl")) continue;
            const full = path.join(dDir, fn);
            files.push([fn, full]);
            const stem = fn.slice(0, -6);
            if (stem && !byId.has(stem)) byId.set(stem, full);
            const uuids = fn.match(UUID_RE);
            if (uuids) {
              for (const u of uuids) {
                if (!byId.has(u)) byId.set(u, full);
              }
            }
            if (files.length >= LINKED_CACHE_MAX_ENTRIES) return { builtAt: Date.now(), byId, files };
          }
        }
      }
    }
  } catch { /* ignore */ }
  return { builtAt: Date.now(), byId, files };
}

function lookupClaudeTranscript(home, id, cwd) {
  if (cwd) {
    const slug = cwd.replace(/[^A-Za-z0-9_-]/g, "-");
    const direct = path.join(home, ".claude", "projects", slug, `${id}.jsonl`);
    if (fs.existsSync(direct)) return direct;
  }
  const cache = getHomeCache(home);
  const now = Date.now();
  if (!cache.claude || now - cache.claude.builtAt >= LINKED_CACHE_TTL_MS) {
    cache.claude = buildClaudeIndex(home);
  }
  let hit = cache.claude.byId.get(id) ?? null;
  if (hit && fs.existsSync(hit)) return hit;
  if (hit) cache.claude.byId.delete(id);
  if (now - cache.claude.builtAt >= LINKED_CACHE_MISS_REVALIDATE_MS) {
    cache.claude = buildClaudeIndex(home);
    hit = cache.claude.byId.get(id) ?? null;
    if (hit && fs.existsSync(hit)) return hit;
  }
  return null;
}

function lookupCodexTranscript(home, id) {
  const cache = getHomeCache(home);
  const now = Date.now();
  const findInIndex = (index) => {
    const exact = index.byId.get(id);
    if (exact) return exact;
    for (const [fn, full] of index.files) {
      if (fn.includes(id)) return full;
    }
    return null;
  };
  if (!cache.codex || now - cache.codex.builtAt >= LINKED_CACHE_TTL_MS) {
    cache.codex = buildCodexIndex(home);
  }
  let hit = findInIndex(cache.codex);
  if (hit && fs.existsSync(hit)) return hit;
  if (hit) cache.codex.byId.delete(id);
  if (now - cache.codex.builtAt >= LINKED_CACHE_MISS_REVALIDATE_MS) {
    cache.codex = buildCodexIndex(home);
    hit = findInIndex(cache.codex);
    if (hit && fs.existsSync(hit)) return hit;
  }
  return null;
}

function antigravityRoots(home, config) {
  const roots = [];
  const push = (dir) => {
    const clean = typeof dir === "string" ? dir.trim() : "";
    if (clean && !roots.includes(clean)) roots.push(clean);
  };
  push(config?.paths?.antigravityHome);
  if (!config?.paths?.home && process.env.ANTIGRAVITY_HOME?.trim()) {
    push(process.env.ANTIGRAVITY_HOME.trim());
  }
  push(path.join(home, ".gemini", "antigravity-cli"));
  push(path.join(home, ".gemini", "antigravity"));
  return roots;
}

function lookupAntigravityTranscript(home, id, config) {
  const roots = antigravityRoots(home, config);
  const cacheKey = `${roots.join("\0")}\0${id}`;
  const cache = getHomeCache(home);
  const now = Date.now();
  if (!cache.antigravity || now - cache.antigravity.builtAt >= LINKED_CACHE_TTL_MS) {
    cache.antigravity = { builtAt: now, byKey: new Map() };
  }
  const cached = cache.antigravity.byKey.get(cacheKey);
  if (cached && fs.existsSync(cached)) return cached;
  if (cached) cache.antigravity.byKey.delete(cacheKey);
  for (const root of roots) {
    const found = findAntigravityTranscriptPathSync(root, id);
    if (found) {
      if (cache.antigravity.byKey.size >= LINKED_CACHE_MAX_ENTRIES) {
        cache.antigravity.byKey.delete(cache.antigravity.byKey.keys().next().value);
      }
      cache.antigravity.byKey.set(cacheKey, found);
      return found;
    }
  }
  return null;
}

function parseLinkedAlias(rawAlias) {
  const str = String(rawAlias ?? "").trim();
  if (!str) return null;
  if (str.startsWith("plugin:")) {
    const unwrapped = unwrapAntigravityPluginSessionId(str);
    if (unwrapped && SAFE_ID_RE.test(unwrapped) && !unwrapped.includes("..")) {
      return { kind: "antigravity", id: unwrapped };
    }
    return null;
  }
  const sep = str.indexOf(":");
  if (sep <= 0) return null;
  let kind = str.slice(0, sep).trim().toLowerCase();
  let id = str.slice(sep + 1).trim();
  if (kind === "agy") kind = "antigravity";
  if (kind === "antigravity" && id.startsWith("plugin:")) {
    const unwrapped = unwrapAntigravityPluginSessionId(id);
    if (!unwrapped) return null;
    id = unwrapped;
  }
  if (!id || !SAFE_ID_RE.test(id) || id.includes("..")) return null;
  return { kind, id };
}

function collectThreadAliases(thread) {
  const rawList = [];
  if (Array.isArray(thread?.meta?.aliases)) rawList.push(...thread.meta.aliases);
  const provider = String(thread?.meta?.provider ?? "").trim().toLowerCase();
  const sessionId = thread?.meta?.sessionId ?? thread?.meta?.persistenceSessionId ?? null;
  if (sessionId) {
    if (String(sessionId).trim().startsWith("plugin:")) rawList.push(String(sessionId).trim());
    else if (provider) rawList.push(`${provider}:${sessionId}`);
  }
  if (thread?.kind === "antigravity" && thread?.id) {
    rawList.push(`antigravity:${thread.id}`);
  }
  const parsed = [];
  const seen = new Set();
  for (const raw of rawList) {
    const item = parseLinkedAlias(raw);
    if (!item) continue;
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push(item);
  }
  return parsed;
}

export function findLinkedTranscript(thread, config) {
  const home = config?.paths?.home || os.homedir();
  const aliases = collectThreadAliases(thread);
  const cwd = typeof thread?.meta?.paseoCwd === "string" ? thread.meta.paseoCwd.trim() : "";
  for (const { kind, id } of aliases) {
    if (kind === "claude") {
      const file = lookupClaudeTranscript(home, id, cwd);
      if (file) return { kind: "claude", file };
    } else if (kind === "codex") {
      const file = lookupCodexTranscript(home, id);
      if (file) return { kind: "codex", file };
    } else if (kind === "antigravity") {
      const file = lookupAntigravityTranscript(home, id, config);
      if (file) return { kind: "antigravity", file };
    }
  }
  return null;
}

function parseTranscriptByKind(kind, text) {
  if (kind === "codex") return codexConversation(text);
  if (kind === "claude") return claudeConversation(text);
  if (kind === "antigravity") return antigravityConversation(text);
  return [];
}

function readCodingStoreConversation(thread, codingStore) {
  if (!codingStore || typeof codingStore !== "object") return [];
  const candidates = [];
  const push = (sourceKind, externalId) => {
    const k = String(sourceKind ?? "").trim().toLowerCase();
    const id = String(externalId ?? "").trim();
    if (k && id) candidates.push([k, id]);
  };
  if (thread?.kind === "paseo") {
    const keyExt = String(thread.key ?? "").startsWith("paseo:")
      ? String(thread.key).slice("paseo:".length).trim()
      : "";
    if (keyExt) push("paseo", keyExt);
    if (thread.meta?.serverId && thread.id) push("paseo", `${thread.meta.serverId}.${thread.id}`);
    if (thread.id) push("paseo", thread.id);
  } else if (thread?.kind && thread?.id) {
    push(thread.kind, thread.id);
  }
  for (const alias of collectThreadAliases(thread)) {
    push(alias.kind, alias.id);
  }

  let chatId = null;
  const hostCandidates = [...new Set(["local", thread?.meta?.serverId].filter(Boolean))];
  if (typeof codingStore.resolveProvenance === "function") {
    for (const [kind, extId] of candidates) {
      for (const host of hostCandidates) {
        chatId = codingStore.resolveProvenance(kind, host, extId);
        if (chatId) break;
      }
      if (chatId) break;
    }
  }
  if (!chatId && codingStore.provenanceMap instanceof Map) {
    for (const [kind, extId] of candidates) {
      const prefix = `${kind}|`;
      const suffix = `|${extId}`;
      for (const [provKey, mappedChatId] of codingStore.provenanceMap.entries()) {
        if (provKey.startsWith(prefix) && provKey.endsWith(suffix)) {
          chatId = mappedChatId;
          break;
        }
      }
      if (chatId) break;
    }
  }
  if (!chatId) return [];

  let events = [];
  try {
    if (typeof codingStore.readAllEvents === "function") {
      events = codingStore.readAllEvents(chatId);
    } else if (typeof codingStore.readEvents === "function") {
      events = codingStore.readEvents(chatId, { limit: 500 })?.events ?? [];
    }
  } catch {
    return [];
  }
  const messages = [];
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || ev.type !== "message") continue;
    if (ev.role !== "user" && ev.role !== "assistant") continue;
    append(messages, ev.role, ev.text, ev.ts ?? ev.at);
  }
  return messages;
}

const PENDING_CODING_QUEUE_STATUSES = new Set(["waiting_for_host", "queued", "editing"]);

function readCodingQueuedTurns(codingStore, chatId, options = {}) {
  if (!chatId) return [];
  let rawItems = [];
  try {
    if (typeof options?.codingQueue?.list === "function") {
      rawItems = options.codingQueue.list(chatId);
    } else {
      const codingRoot = typeof codingStore?.dir === "string" && codingStore.dir.trim()
        ? codingStore.dir.trim()
        : null;
      if (!codingRoot) return [];
      const queuePath = path.join(codingRoot, "queues", `${safeFilename(chatId)}.json`);
      const saved = readJsonFile(queuePath, null);
      if (Array.isArray(saved?.items)) rawItems = saved.items;
    }
  } catch {
    return [];
  }
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
  const queued = [];
  for (const item of rawItems) {
    if (!item || !PENDING_CODING_QUEUE_STATUSES.has(item.status)) continue;
    const text = typeof item.text === "string" ? redactSecrets(item.text).trim().slice(0, MAX_TEXT) : "";
    const error = typeof item.error === "string" && item.error.trim()
      ? redactSecrets(item.error).trim().slice(0, 500)
      : null;
    queued.push({
      requestId: typeof item.requestId === "string" ? item.requestId : null,
      status: item.status,
      text,
      error,
      createdAt: toIso(item.createdAt),
      updatedAt: toIso(item.updatedAt ?? item.createdAt)
    });
  }
  return queued;
}

function codingQueueUnavailableReason(queuedTurns) {
  if (!Array.isArray(queuedTurns) || queuedTurns.length === 0) return null;
  const primary = queuedTurns.find((t) => t.status === "waiting_for_host" && t.error)
    ?? queuedTurns.find((t) => t.error);
  const detail = primary?.error
    ? primary.error
    : queuedTurns.some((t) => t.status === "waiting_for_host")
      ? "Host is currently offline; turn held safely in hub queue."
      : "Turn held safely in hub queue awaiting dispatch.";
  return `${queuedTurns.length} turn(s) queued — ${detail}`;
}

export async function readThreadConversation(thread, config, options = {}) {
  const pageOpts = {
    ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    ...(options?.before !== undefined ? { before: options.before } : {})
  };
  const timeoutMs = options?.timeoutMs ?? LIVE_READ_TIMEOUT_MS;

  if (thread.kind === "coding") {
    const codingStore = options?.codingStore ?? null;
    const chatId = thread.meta?.chatId
      ?? thread.id
      ?? (String(thread.key ?? "").startsWith("coding:") ? String(thread.key).slice("coding:".length).trim() : null);
    if (codingStore && chatId && typeof codingStore.readEvents === "function") {
      const rawLimit = options?.limit;
      const effectiveLimit = rawLimit !== undefined && rawLimit !== null && Number.isFinite(Number(rawLimit))
        ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(rawLimit))))
        : MAX_MESSAGES;
      let beforeSeq = null;
      const beforeRaw = typeof options?.before === "string" ? options.before.trim() : "";
      if (beforeRaw) {
        const seqMatch = /^(?:seq:)?(\d+)$/.exec(beforeRaw);
        if (seqMatch) beforeSeq = Number(seqMatch[1]);
      }

      const chunkLimit = Math.min(400, Math.max(120, effectiveLimit * 6));
      const mapped = [];
      let anyTextTruncated = false;
      let cursorBeforeSeq = Number.isInteger(beforeSeq) ? beforeSeq : null;
      let hasMoreEvents = false;
      for (let pass = 0; pass < 4; pass++) {
        const page = codingStore.readEvents(chatId, {
          limit: chunkLimit,
          ...(Number.isInteger(cursorBeforeSeq) ? { beforeSeq: cursorBeforeSeq } : {})
        });
        const rawEvents = Array.isArray(page?.events) ? page.events : [];
        hasMoreEvents = Boolean(page?.hasMore);
        if (!rawEvents.length) break;
        const passMapped = [];
        for (const ev of rawEvents) {
          if (!ev || (ev.type !== "message" && ev.type !== "error")) continue;
          if (ev.role !== "user" && ev.role !== "assistant" && ev.type !== "error") continue;
          const rawText = typeof ev.text === "string" ? ev.text : "";
          if (!rawText.trim()) continue;
          const clean = redactSecrets(rawText).trim();
          const text = clean.slice(0, MAX_TEXT);
          if (text.length < clean.length) anyTextTruncated = true;
          passMapped.push({
            id: Number.isInteger(ev.seq) ? `seq:${ev.seq}` : String(ev.eventId ?? `idx:${pass}:${passMapped.length}`),
            ...(Number.isInteger(ev.seq) ? { seq: ev.seq } : {}),
            ...(ev.sourceEventKey ? { _sourceEventKey: String(ev.sourceEventKey) } : {}),
            role: options?.requireLive && ev.type === "error" ? "error" : ev.role === "user" ? "user" : "assistant",
            text,
            at: toIso(ev.ts ?? ev.at)
          });
        }
        if (passMapped.length) {
          mapped.unshift(...passMapped);
        }
        if (mapped.length >= effectiveLimit || !hasMoreEvents) break;
        const firstSeq = rawEvents[0]?.seq;
        if (!Number.isInteger(firstSeq) || (cursorBeforeSeq !== null && firstSeq >= cursorBeforeSeq)) break;
        cursorBeforeSeq = firstSeq;
      }

      // Dedupe identical persisted rows within a 60s window while keeping strict ascending seq order.
      const seenKeys = new Set();
      const recentNorm = [];
      const deduped = [];
      const ordered = mapped.every((m) => Number.isInteger(m.seq))
        ? [...mapped].sort((a, b) => a.seq - b.seq)
        : mapped;
      for (const msg of ordered) {
        if (msg._sourceEventKey) {
          if (seenKeys.has(msg._sourceEventKey)) continue;
          seenKeys.add(msg._sourceEventKey);
        }
        const norm = String(msg.text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
        const tsMs = Date.parse(msg.at ?? "");
        const dup = norm && recentNorm.some((prev) =>
          prev.role === msg.role
          && prev.norm === norm
          && (Number.isFinite(tsMs) && Number.isFinite(prev.tsMs) ? Math.abs(tsMs - prev.tsMs) <= 60_000 : false)
        );
        if (dup) continue;
        if (norm) recentNorm.push({ role: msg.role, norm, tsMs });
        const { _sourceEventKey, ...cleanMsg } = msg;
        deduped.push(cleanMsg);
      }
      const selected = deduped.length > effectiveLimit ? deduped.slice(-effectiveLimit) : deduped;
      const slicedExtra = deduped.length > effectiveLimit;
      const hasOlder = Boolean(hasMoreEvents || slicedExtra);
      const chatMeta = typeof codingStore.getChat === "function" ? codingStore.getChat(chatId) : null;
      const totalCount = Math.max(Number(chatMeta?.eventCount ?? 0) || 0, selected.length);
      const queuedTurns = readCodingQueuedTurns(codingStore, chatId, options);
      const unavailableReason = selected.length === 0 && queuedTurns.length > 0
        ? codingQueueUnavailableReason(queuedTurns)
        : null;

      return {
        messages: selected,
        truncated: Boolean(hasOlder || anyTextTruncated),
        hasOlder,
        oldestMessageId: selected[0]?.id ?? null,
        totalCount,
        unavailableReason,
        ...(queuedTurns.length > 0 ? { queuedTurns } : {})
      };
    }
    if (options?.requireLive) throw new Error("Current coding transcript unavailable.");
    const fallbackQueuedTurns = readCodingQueuedTurns(codingStore, chatId, options);
    if (thread.lastUserText || thread.lastAgentFull || thread.lastAgentText) {
      const result = lastExchange(thread, null, pageOpts);
      return fallbackQueuedTurns.length > 0 ? { ...result, queuedTurns: fallbackQueuedTurns } : result;
    }
    const unavailableReason = fallbackQueuedTurns.length > 0
      ? codingQueueUnavailableReason(fallbackQueuedTurns)
      : null;
    const empty = boundConversation([], false, unavailableReason, pageOpts);
    return fallbackQueuedTurns.length > 0 ? { ...empty, queuedTurns: fallbackQueuedTurns } : empty;
  }
  if (thread.kind === "workbench") {
    const conv = thread.meta?.conversation ?? [];
    if (conv.length) return boundConversation(conv, false, null, pageOpts);
    try {
      const liveLimit = Math.max(40, Math.min(MAX_LIMIT, Number(options?.limit) || 40));
      const live = await withReadTimeout(
        readWorkbenchTranscript(config, thread.id ?? thread.key, {
          limit: liveLimit,
          client: options?.workbenchClient ?? null
        }),
        timeoutMs,
        "workbench transcript"
      );
      if (live?.messages?.length) {
        return boundConversation(live.messages.map((m) => ({
          role: m.role === "assistant" ? "assistant" : "user",
          text: m.text,
          at: m.at
        })), false, null, pageOpts);
      }
    } catch { /* fall back to lastExchange */ }
    return lastExchange(thread, "Workbench transcript not yet loaded.", pageOpts);
  }
  if (thread.kind === "paseo") {
    const conv = Array.isArray(thread.meta?.conversation) ? thread.meta.conversation : [];
    // Prefer a live Paseo timeline read when fetching the latest window (no `before` cursor)
    // so messages the owner just sent and replies just produced appear immediately instead
    // of staying stuck on the cached scan snapshot. Fall back cleanly on timeout/error.
    if (typeof options?.liveRead === "function" && !options?.before) {
      try {
        const liveTimeoutMs = Math.min(timeoutMs, 6_000);
        const live = await withReadTimeout(options.liveRead(), liveTimeoutMs, "paseo transcript");
        const liveRaw = Array.isArray(live) ? live : Array.isArray(live?.messages) ? live.messages : [];
        const liveMessages = [];
        for (const m of liveRaw) {
          if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
          const prevLen = liveMessages.length;
          append(liveMessages, m.role, m.text, m.at ?? m.ts);
          if (liveMessages.length > prevLen && typeof m.actor === "string" && m.actor.trim()) {
            liveMessages[liveMessages.length - 1].actor = m.actor.trim();
          }
        }
        if (liveMessages.length) return boundConversation(liveMessages, true, null, pageOpts);
      } catch { /* timeout or RPC error: fall back immediately to local/cached transcript */ }
    }
    const linked = findLinkedTranscript(thread, config);
    const directFile = !linked && typeof thread.meta?.file === "string" && thread.meta.file.trim()
      ? thread.meta.file.trim()
      : null;
    const providerHint = String(thread.meta?.provider ?? "").toLowerCase();
    const directKind = ["codex", "claude", "antigravity"].includes(providerHint)
      ? providerHint
      : providerHint === "agy"
        ? "antigravity"
        : directFile?.includes(`${path.sep}.codex${path.sep}`)
          ? "codex"
          : directFile?.includes(`${path.sep}.claude${path.sep}`)
            ? "claude"
            : directFile && (directFile.includes(`${path.sep}.gemini${path.sep}antigravity`) || directFile.endsWith("transcript.jsonl"))
              ? "antigravity"
              : null;
    const resolved = linked || (directFile && directKind && fs.existsSync(directFile) ? { kind: directKind, file: directFile } : null);
    if (resolved) {
      try {
        const text = readTail(resolved.file, READ_BYTES);
        const messages = parseTranscriptByKind(resolved.kind, text);
        if (messages.length && (conv.length === 0 || messages.length > conv.length)) {
          return boundConversation(messages, fs.statSync(resolved.file).size > READ_BYTES, null, pageOpts);
        }
      } catch { /* fall through to cached/store/live */ }
    }
    if (conv.length) return boundConversation(conv, true, null, pageOpts);
    const storeMessages = readCodingStoreConversation(thread, options?.codingStore);
    if (storeMessages.length) return boundConversation(storeMessages, false, null, pageOpts);
    if (typeof options?.liveRead === "function") {
      try {
        const live = await withReadTimeout(options.liveRead(), timeoutMs, "paseo transcript");
        const liveRaw = Array.isArray(live) ? live : Array.isArray(live?.messages) ? live.messages : [];
        const liveMessages = [];
        for (const m of liveRaw) {
          if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
          const prevLen = liveMessages.length;
          append(liveMessages, m.role, m.text, m.at ?? m.ts);
          if (liveMessages.length > prevLen && typeof m.actor === "string" && m.actor.trim()) {
            liveMessages[liveMessages.length - 1].actor = m.actor.trim();
          }
        }
        if (liveMessages.length) return boundConversation(liveMessages, true, null, pageOpts);
      } catch { /* timeout or RPC error: fall back immediately */ }
    }
    if (thread.lastUserText || thread.lastAgentFull || thread.lastAgentText) {
      return lastExchange(thread, null, pageOpts);
    }
    return boundConversation([], true, null, pageOpts);
  }
  if (thread.kind === "antigravity") {
    const directFile = typeof thread.meta?.file === "string" && thread.meta.file.trim().endsWith(".jsonl")
      ? thread.meta.file.trim()
      : null;
    const resolved = (directFile && fs.existsSync(directFile))
      ? { kind: "antigravity", file: directFile }
      : findLinkedTranscript(thread, config);
    if (resolved) {
      try {
        const text = readTail(resolved.file, READ_BYTES);
        const messages = parseTranscriptByKind(resolved.kind, text);
        if (messages.length) return boundConversation(messages, fs.statSync(resolved.file).size > READ_BYTES, null, pageOpts);
      } catch { /* fall through */ }
    }
    const storeMessages = readCodingStoreConversation(thread, options?.codingStore);
    if (storeMessages.length) return boundConversation(storeMessages, false, null, pageOpts);
  }
  if (["codex", "claude"].includes(thread.kind) && thread.meta?.file) {
    const file = thread.meta.file;
    const text = readTail(file, READ_BYTES);
    const messages = thread.kind === "codex" ? codexConversation(text) : claudeConversation(text);
    if (messages.length) return boundConversation(messages, fs.statSync(file).size > READ_BYTES, null, pageOpts);
  } else if (thread.kind === "conductor") {
    const db = await openReadOnlyDb(config.paths.conductorDb);
    if (db) {
      try {
        const rows = db.prepare(`SELECT role, content, created_at, sent_at, cancelled_at, sender_session_id, sender_api_key_name
          FROM session_messages WHERE session_id = ? ORDER BY sent_at DESC, rowid DESC LIMIT 1000`).all(thread.id).reverse();
        const messages = [];
        for (const row of rows) {
          if (row.cancelled_at) continue;
          const at = row.sent_at ?? row.created_at;
          if (row.role === "user" && !row.sender_session_id && !row.sender_api_key_name) {
            const text = String(row.content ?? "").trim();
            if (!text.startsWith(SUPERVISOR_PREFIX)) append(messages, "user", text, at);
          }
          else if (row.role === "assistant") {
            try {
              const event = JSON.parse(row.content);
              if (event.type === "assistant") append(messages, "assistant", event.parent_tool_use_id
                ? claudeQuestionText(event.message?.content) : claudeAssistantText(event.message?.content), at);
            } catch { /* Tool and partial stream rows are not messages. */ }
          }
        }
        if (messages.length) return boundConversation(messages, rows.length === 1000, null, pageOpts);
      } finally { db.close(); }
    }
  }
  return lastExchange(thread, "This host can only provide the latest exchange for this thread.", pageOpts);
}

export function unavailableConversation(thread, pageOpts = {}) {
  return lastExchange(thread, "The conversation history couldn’t be read on the connected host. Showing the last exchange from its scan.", pageOpts);
}
