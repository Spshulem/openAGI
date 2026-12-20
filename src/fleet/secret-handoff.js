// Out-of-band secret handoff from the authenticated owner to a Paseo coding session.
//
// Lets the owner hand API keys, tokens, or env vars to one of their coding agents
// directly from Supervisor chat without touching their laptop AND without copying
// raw secret values into the coding agent's chat transcript or leaving them on
// disk in Supervisor's chat history, memory, or pending-action journals:
//   1. Verifies every secret value originated in an authenticated owner message
//      in this Supervisor session (blocks prompt-injection exfiltration of host
//      or MCP secrets).
//   2. Stores pending values ONLY in a bounded, short-lived, in-memory-only
//      ephemeral vault (never persisted to pending-actions journals or blob stores).
//   3. Uploads a POSIX single-quoted .env file directly to the target session's
//      Paseo host via `api.uploadFile`, then sends a zero-secret pointer message
//      pinned to that exact session (`exactThread: true`) telling the agent to
//      `chmod 600`, `source`, run the task, and `rm -f` the file.
//   4. Scrubs the delivered secret values out of Supervisor's persisted session
//      messages, memory snapshot/journal, and the current turn's reply/outcome.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { clampText, isSelfThread, parsePaseoThreadKey, redactSecrets, SUPERVISOR_PREFIX } from "./contracts.js";
import { hostApi, withPaseo } from "./sources/paseo.js";
import { readJsonFile, safeFilename, writeJsonAtomic, writeTextAtomic } from "../file-utils.js";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_SECRETS_PER_HANDOFF = 10;
const MAX_SECRET_VALUE_BYTES = 16_384;
const MAX_INSTRUCTION_CHARS = 3_500;
const EPHEMERAL_VAULT_MAX = 64;
const EPHEMERAL_VAULT_TTL_MS = 15 * 60_000;
const OWNER_HISTORY_LOOKBACK = 25;

export function escapePosixSingleQuoted(value) {
  return String(value ?? "").replace(/'/g, "'\\''");
}

export function normalizeSecretEntries(input = {}) {
  const rawList = [];
  if (Array.isArray(input?.secrets) && input.secrets.length > 0) {
    for (const item of input.secrets) rawList.push(item);
  } else if (input?.envName !== undefined || input?.value !== undefined) {
    rawList.push({ envName: input.envName, value: input.value });
  }
  if (rawList.length === 0) {
    throw new Error("Provide at least one secret (`envName` + `value`, or `secrets: [{ envName, value }]`).");
  }
  if (rawList.length > MAX_SECRETS_PER_HANDOFF) {
    throw new Error(`At most ${MAX_SECRETS_PER_HANDOFF} secrets may be delivered per call.`);
  }
  const seen = new Set();
  const normalized = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Each secret entry must be an object with `envName` and `value`.");
    }
    const envName = typeof item.envName === "string" ? item.envName.trim() : "";
    if (!ENV_NAME_RE.test(envName)) {
      throw new Error(`Invalid envName "${clampText(envName || "(empty)", 40)}". Use a POSIX environment variable name like NUANCE_LABS_API_KEY.`);
    }
    if (seen.has(envName)) {
      throw new Error(`Duplicate secret envName "${envName}".`);
    }
    if (typeof item.value !== "string" || item.value.length === 0) {
      throw new Error(`Secret value for ${envName} must be a non-empty string.`);
    }
    if (item.value.includes("\0")) {
      throw new Error(`Secret value for ${envName} cannot contain NUL bytes.`);
    }
    if (Buffer.byteLength(item.value, "utf8") > MAX_SECRET_VALUE_BYTES) {
      throw new Error(`Secret value for ${envName} exceeds the ${MAX_SECRET_VALUE_BYTES}-byte limit.`);
    }
    seen.add(envName);
    normalized.push({ envName, value: item.value });
  }
  return normalized;
}

export function formatSecretEnvFile(secrets) {
  const entries = normalizeSecretEntries({ secrets });
  const lines = [
    "# Ephemeral owner-provided secret handoff (delete after use)"
  ];
  for (const { envName, value } of entries) {
    lines.push(`export ${envName}='${escapePosixSingleQuoted(value)}'`);
  }
  return `${lines.join("\n")}\n`;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function secretAppearsInOwnerText(haystack, value) {
  if (typeof haystack !== "string" || !haystack || typeof value !== "string" || !value) return false;
  if (value.length >= 8) {
    return haystack.includes(value);
  }
  // For short values (<8 chars), require delimiter boundaries so trivial substrings
  // inside ordinary words never pass provenance verification.
  const boundaryRe = new RegExp(`(?:^|[\\s=:'"\`(\\[{,;])${escapeRegExp(value)}(?:$|[\\s'"\`)\\]},;.!?])`);
  return boundaryRe.test(haystack);
}

export function verifyOwnerSecretsProvenance({ secrets, currentOwnerText = "", sessionMessages = [] } = {}) {
  const entries = normalizeSecretEntries({ secrets });
  const ownerTexts = [];
  if (typeof currentOwnerText === "string" && currentOwnerText.length > 0) {
    ownerTexts.push(currentOwnerText);
  }
  const recentOwnerMessages = (Array.isArray(sessionMessages) ? sessionMessages : [])
    .filter((m) => m && m.role === "user" && m.metadata?.authority?.kind === "owner" && typeof m.content === "string" && m.content.length > 0)
    .slice(-OWNER_HISTORY_LOOKBACK);
  for (const msg of recentOwnerMessages) {
    ownerTexts.push(msg.content);
  }
  for (const entry of entries) {
    const matched = ownerTexts.some((txt) => secretAppearsInOwnerText(txt, entry.value));
    if (!matched) {
      throw new Error(
        `Refused: secret for ${entry.envName} was not provided by the authenticated owner in this chat. Only secrets the owner explicitly supplied in this conversation can be handed off.`
      );
    }
  }
  return true;
}

function applySecretReplacement(text, secrets = [], makeReplacement) {
  const variants = [];
  for (const s of Array.isArray(secrets) ? secrets : []) {
    if (!s || typeof s.value !== "string" || !s.value.length || typeof s.envName !== "string" || !s.envName.trim()) continue;
    const replacement = makeReplacement(s.envName.trim());
    variants.push({ needle: s.value, replacement });
    if (/[\r\n\t]| {2,}/.test(s.value)) {
      const collapsed = s.value.replace(/\s+/g, " ").trim();
      if (collapsed && collapsed !== s.value && collapsed.length >= 8) {
        variants.push({ needle: collapsed, replacement });
      }
    }
  }
  variants.sort((a, b) => b.needle.length - a.needle.length);
  if (variants.length === 0) return text;
  let out = text;
  for (const { needle, replacement } of variants) {
    if (needle.length >= 8) {
      if (!out.includes(needle)) continue;
      out = out.split(needle).join(replacement);
    } else {
      const re = new RegExp(`(^|[\\s=:'"\`(\\[{,;])(${escapeRegExp(needle)})(?=$|[\\s'"\`)\\]},;.!?])`, "g");
      out = out.replace(re, `$1${replacement}`);
    }
  }
  return out;
}

export function scrubSecretsFromText(text, secrets = []) {
  if (typeof text !== "string" || !text) return text;
  return applySecretReplacement(text, secrets, (envName) => `[secret handed off as ${envName} — scrubbed]`);
}

export function replaceSecretValuesWithEnvRef(text, secrets = []) {
  if (typeof text !== "string" || !text) return "";
  return applySecretReplacement(text, secrets, (envName) => `$${envName}`);
}

function scrubObjectStrings(value, entries) {
  if (typeof value === "string") return scrubSecretsFromText(value, entries);
  if (Array.isArray(value)) return value.map((item) => scrubObjectStrings(item, entries));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubObjectStrings(v, entries);
    return out;
  }
  return value;
}

function scrubToolCallsArguments(toolCalls, entries) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return { nextToolCalls: toolCalls, changed: false };
  let changed = false;
  const nextToolCalls = toolCalls.map((call) => {
    if (!call || typeof call !== "object" || call.arguments === undefined) return call;
    const nextArgs = scrubObjectStrings(call.arguments, entries);
    if (JSON.stringify(nextArgs) !== JSON.stringify(call.arguments)) {
      changed = true;
      return { ...call, arguments: nextArgs };
    }
    return call;
  });
  return { nextToolCalls, changed };
}

function scrubSessionMessagesArray(messages, entries) {
  let scrubbedCount = 0;
  const nextMessages = (Array.isArray(messages) ? messages : []).map((msg) => {
    if (!msg || typeof msg !== "object") return msg;
    const nextContent = typeof msg.content === "string" ? scrubSecretsFromText(msg.content, entries) : msg.content;
    const tc = scrubToolCallsArguments(msg.metadata?.toolCalls, entries);
    if (nextContent !== msg.content || tc.changed) {
      scrubbedCount += 1;
      return {
        ...msg,
        content: nextContent,
        ...(tc.changed ? { metadata: { ...msg.metadata, toolCalls: tc.nextToolCalls } } : {})
      };
    }
    return msg;
  });
  return { nextMessages, scrubbedCount };
}

export function scrubSecretsFromSession(agentStore, sessionId, secrets = []) {
  if (!agentStore || typeof agentStore.getSession !== "function" || typeof agentStore.saveSession !== "function" || !sessionId) {
    return { scrubbed: false, scrubbedMessagesCount: 0, scrubbedArchiveChunksCount: 0 };
  }
  const entries = (Array.isArray(secrets) ? secrets : []).filter((s) => s && typeof s.value === "string" && s.value.length > 0);
  if (entries.length === 0) return { scrubbed: false, scrubbedMessagesCount: 0, scrubbedArchiveChunksCount: 0 };
  const session = agentStore.getSession(sessionId);
  let scrubbedMessagesCount = 0;
  if (session && Array.isArray(session.messages) && session.messages.length > 0) {
    const active = scrubSessionMessagesArray(session.messages, entries);
    if (active.scrubbedCount > 0) {
      scrubbedMessagesCount += active.scrubbedCount;
      agentStore.saveSession({ ...session, messages: active.nextMessages });
    }
  }
  let scrubbedArchiveChunksCount = 0;
  if (typeof agentStore.archivesDir === "string" && agentStore.archivesDir) {
    const archiveDir = path.join(agentStore.archivesDir, `${safeFilename(sessionId)}.history`);
    if (fs.existsSync(archiveDir)) {
      try {
        for (const entry of fs.readdirSync(archiveDir)) {
          if (!entry.endsWith(".json")) continue;
          const filePath = path.join(archiveDir, entry);
          const chunk = readJsonFile(filePath, null);
          if (chunk?.sessionId !== sessionId || !Array.isArray(chunk.messages)) continue;
          const archived = scrubSessionMessagesArray(chunk.messages, entries);
          if (archived.scrubbedCount > 0) {
            writeJsonAtomic(filePath, { ...chunk, messages: archived.nextMessages });
            scrubbedMessagesCount += archived.scrubbedCount;
            scrubbedArchiveChunksCount += 1;
          }
        }
      } catch { /* best-effort archive chunk scrub */ }
    }
  }
  return { scrubbed: scrubbedMessagesCount > 0, scrubbedMessagesCount, scrubbedArchiveChunksCount };
}

export function scrubSecretsFromVectorStore(vectorStore, secrets = [], { scrubbedIds = null } = {}) {
  if (!vectorStore || typeof vectorStore.delete !== "function") {
    return { scrubbed: false, scrubbedVectorsCount: 0 };
  }
  const entries = (Array.isArray(secrets) ? secrets : []).filter((s) => s && typeof s.value === "string" && s.value.length > 0);
  if (entries.length === 0) return { scrubbed: false, scrubbedVectorsCount: 0 };
  let scrubbedVectorsCount = 0;
  const deletedKeys = new Set();
  const deleteKey = (namespace, id) => {
    const k = `${namespace}:${id}`;
    if (deletedKeys.has(k)) return;
    deletedKeys.add(k);
    const hadPending = Boolean(vectorStore.pendingWrites instanceof Map && vectorStore.pendingWrites.has(k));
    const removed = vectorStore.delete(namespace, id);
    if (removed || hadPending) scrubbedVectorsCount += 1;
  };
  if (scrubbedIds) {
    for (const id of scrubbedIds) {
      if (typeof id !== "string" || !id) continue;
      deleteKey("principle", id);
      deleteKey("memory", id);
    }
  }
  if (vectorStore.entries instanceof Map) {
    for (const entry of [...vectorStore.entries.values()]) {
      if (!entry || !["principle", "memory"].includes(entry.namespace)) continue;
      const textHit = typeof entry.text === "string" && scrubSecretsFromText(entry.text, entries) !== entry.text;
      const payloadTitle = typeof entry.payload?.title === "string" ? entry.payload.title : "";
      const payloadHit = Boolean(payloadTitle && scrubSecretsFromText(payloadTitle, entries) !== payloadTitle);
      if (textHit || payloadHit) {
        deleteKey(entry.namespace, entry.id);
      }
    }
  }
  return { scrubbed: scrubbedVectorsCount > 0, scrubbedVectorsCount };
}

export function scrubSecretsFromMemory(memory, sessionId, secrets = [], { vectorStore = null } = {}) {
  if (!memory || !sessionId) return { scrubbed: false, scrubbedItemsCount: 0, scrubbedIds: [], scrubbedVectorsCount: 0 };
  const entries = (Array.isArray(secrets) ? secrets : []).filter((s) => s && typeof s.value === "string" && s.value.length > 0);
  if (entries.length === 0) return { scrubbed: false, scrubbedItemsCount: 0, scrubbedIds: [], scrubbedVectorsCount: 0 };
  let scrubbedItemsCount = 0;
  const scrubbedIds = new Set();
  if (memory.items instanceof Map) {
    for (const item of memory.items.values()) {
      if (!item || typeof item.content !== "string") continue;
      if (item.metadata?.sessionId && item.metadata.sessionId !== sessionId) continue;
      const nextContent = scrubSecretsFromText(item.content, entries);
      if (nextContent !== item.content) {
        item.content = nextContent;
        if (typeof item.id === "string" && item.id) scrubbedIds.add(item.id);
        scrubbedItemsCount += 1;
      }
    }
    if (scrubbedItemsCount > 0 && typeof memory.saveSnapshot === "function") {
      try { memory.saveSnapshot(); } catch { /* best-effort snapshot scrub */ }
    }
  }
  if (typeof memory.eventsPath === "string" && memory.eventsPath && fs.existsSync(memory.eventsPath)) {
    try {
      const lines = fs.readFileSync(memory.eventsPath, "utf8").split("\n");
      let changed = false;
      const nextLines = lines.map((line) => {
        if (!line.trim()) return line;
        try {
          const parsed = JSON.parse(line);
          const itemSessionId = parsed?.payload?.item?.metadata?.sessionId ?? null;
          if (itemSessionId && itemSessionId !== sessionId) return line;
          let lineChanged = false;
          if (typeof parsed?.payload?.item?.content === "string") {
            const next = scrubSecretsFromText(parsed.payload.item.content, entries);
            if (next !== parsed.payload.item.content) {
              parsed.payload.item.content = next;
              if (typeof parsed.payload.item.id === "string" && parsed.payload.item.id) scrubbedIds.add(parsed.payload.item.id);
              lineChanged = true;
            }
          }
          if (typeof parsed?.payload?.content === "string") {
            const next = scrubSecretsFromText(parsed.payload.content, entries);
            if (next !== parsed.payload.content) {
              parsed.payload.content = next;
              lineChanged = true;
            }
          }
          if (!lineChanged) return line;
          changed = true;
          return JSON.stringify(parsed);
        } catch {
          return line;
        }
      });
      if (changed) {
        writeTextAtomic(memory.eventsPath, nextLines.join("\n"));
        if (scrubbedItemsCount === 0) scrubbedItemsCount = 1;
      }
    } catch { /* best-effort event log scrub */ }
  }
  const vecRes = vectorStore
    ? scrubSecretsFromVectorStore(vectorStore, entries, { scrubbedIds })
    : { scrubbed: false, scrubbedVectorsCount: 0 };
  return {
    scrubbed: scrubbedItemsCount > 0 || vecRes.scrubbed,
    scrubbedItemsCount,
    scrubbedIds: [...scrubbedIds],
    scrubbedVectorsCount: vecRes.scrubbedVectorsCount
  };
}

function scrubOutcomeRecordTextFields(outcome, entries) {
  if (!outcome || typeof outcome !== "object" || !outcome.metadata || typeof outcome.metadata !== "object") {
    return { next: outcome, changed: false };
  }
  let changed = false;
  const nextMetadata = { ...outcome.metadata };
  for (const field of ["signalSummary", "resolutionNote", "groundedDetail"]) {
    if (typeof nextMetadata[field] === "string") {
      const nextVal = scrubSecretsFromText(nextMetadata[field], entries);
      if (nextVal !== nextMetadata[field]) {
        nextMetadata[field] = nextVal;
        changed = true;
      }
    }
  }
  return changed ? { next: { ...outcome, metadata: nextMetadata }, changed: true } : { next: outcome, changed: false };
}

export function scrubSecretsFromOutcomes(outcomes, sessionId, secrets = []) {
  if (!outcomes || !sessionId) return { scrubbed: false, scrubbedOutcomesCount: 0 };
  const entries = (Array.isArray(secrets) ? secrets : []).filter((s) => s && typeof s.value === "string" && s.value.length > 0);
  if (entries.length === 0) return { scrubbed: false, scrubbedOutcomesCount: 0 };
  let scrubbedOutcomesCount = 0;
  if (outcomes.outcomes instanceof Map) {
    for (const [id, outcome] of outcomes.outcomes.entries()) {
      if (!outcome || typeof outcome !== "object") continue;
      if (outcome.sessionId !== sessionId) continue;
      const { next, changed } = scrubOutcomeRecordTextFields(outcome, entries);
      if (changed) {
        outcomes.outcomes.set(id, next);
        scrubbedOutcomesCount += 1;
      }
    }
    if (scrubbedOutcomesCount > 0 && typeof outcomes.persist === "function") {
      try { outcomes.persist(); } catch { /* best-effort snapshot scrub */ }
    }
  }
  if (typeof outcomes.eventsPath === "string" && outcomes.eventsPath && fs.existsSync(outcomes.eventsPath)) {
    try {
      const lines = fs.readFileSync(outcomes.eventsPath, "utf8").split("\n");
      let changed = false;
      const nextLines = lines.map((line) => {
        if (!line.trim()) return line;
        try {
          const parsed = JSON.parse(line);
          if (parsed?.outcome?.sessionId !== sessionId) return line;
          const res = scrubOutcomeRecordTextFields(parsed.outcome, entries);
          if (!res.changed) return line;
          changed = true;
          return JSON.stringify({ ...parsed, outcome: res.next });
        } catch {
          return line;
        }
      });
      if (changed) {
        writeTextAtomic(outcomes.eventsPath, nextLines.join("\n"));
        if (scrubbedOutcomesCount === 0) scrubbedOutcomesCount = 1;
      }
    } catch { /* best-effort events log scrub */ }
  }
  return { scrubbed: scrubbedOutcomesCount > 0, scrubbedOutcomesCount };
}

function scrubTaskRecordTextFields(record, entries) {
  if (!record || typeof record !== "object") return { next: record, changed: false };
  let changed = false;
  const next = { ...record };
  for (const field of ["title", "description"]) {
    if (typeof next[field] === "string") {
      const scrubbedVal = scrubSecretsFromText(next[field], entries);
      if (scrubbedVal !== next[field]) {
        next[field] = scrubbedVal;
        changed = true;
      }
    }
  }
  if (next.sourceMeta && typeof next.sourceMeta === "object" && typeof next.sourceMeta.snippet === "string") {
    const scrubbedSnippet = scrubSecretsFromText(next.sourceMeta.snippet, entries);
    if (scrubbedSnippet !== next.sourceMeta.snippet) {
      next.sourceMeta = { ...next.sourceMeta, snippet: scrubbedSnippet };
      changed = true;
    }
  }
  return changed ? { next, changed: true } : { next: record, changed: false };
}

export function scrubSecretsFromTasks(taskStore, sessionId, secrets = []) {
  if (!taskStore || !sessionId) return { scrubbed: false, scrubbedTasksCount: 0 };
  const entries = (Array.isArray(secrets) ? secrets : []).filter((s) => s && typeof s.value === "string" && s.value.length > 0);
  if (entries.length === 0) return { scrubbed: false, scrubbedTasksCount: 0 };
  let scrubbedTasksCount = 0;
  const sessionTaskIds = new Set();
  if (taskStore.tasks instanceof Map) {
    for (const [id, task] of taskStore.tasks.entries()) {
      if (!task || typeof task !== "object") continue;
      if (task.sourceMeta?.sessionId !== sessionId) continue;
      sessionTaskIds.add(id);
      const { next, changed } = scrubTaskRecordTextFields(task, entries);
      if (changed) {
        taskStore.tasks.set(id, next);
        scrubbedTasksCount += 1;
      }
    }
    if (scrubbedTasksCount > 0 && typeof taskStore.snapshot === "function") {
      try { taskStore.snapshot(); } catch { /* best-effort snapshot scrub */ }
    }
  }
  if (typeof taskStore.taskDir === "string" && taskStore.taskDir && fs.existsSync(taskStore.taskDir)) {
    for (const fileName of ["user.jsonl", "agent.jsonl"]) {
      const logPath = path.join(taskStore.taskDir, fileName);
      if (!fs.existsSync(logPath)) continue;
      try {
        const lines = fs.readFileSync(logPath, "utf8").split("\n");
        let changed = false;
        const nextLines = lines.map((line) => {
          if (!line.trim()) return line;
          try {
            const parsed = JSON.parse(line);
            if (parsed?.task?.sourceMeta?.sessionId === sessionId && parsed.task.id) {
              sessionTaskIds.add(parsed.task.id);
            }
            let lineChanged = false;
            let nextParsed = parsed;
            if (parsed?.task && parsed.task.sourceMeta?.sessionId === sessionId) {
              const res = scrubTaskRecordTextFields(parsed.task, entries);
              if (res.changed) {
                nextParsed = { ...nextParsed, task: res.next };
                lineChanged = true;
              }
            }
            if (parsed?.patch && (parsed.patch.sourceMeta?.sessionId === sessionId || (parsed.id && sessionTaskIds.has(parsed.id)))) {
              const res = scrubTaskRecordTextFields(parsed.patch, entries);
              if (res.changed) {
                nextParsed = { ...nextParsed, patch: res.next };
                lineChanged = true;
              }
            }
            if (!lineChanged) return line;
            changed = true;
            return JSON.stringify(nextParsed);
          } catch {
            return line;
          }
        });
        if (changed) {
          writeTextAtomic(logPath, nextLines.join("\n"));
          if (scrubbedTasksCount === 0) scrubbedTasksCount = 1;
        }
      } catch { /* best-effort task log scrub */ }
    }
  }
  return { scrubbed: scrubbedTasksCount > 0, scrubbedTasksCount };
}

export class EphemeralSecretVault {
  constructor({ now = () => Date.now(), ttlMs = EPHEMERAL_VAULT_TTL_MS, maxEntries = EPHEMERAL_VAULT_MAX } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    // Per-process ephemeral HMAC key for approval dedupe without persisting raw or
    // offline-crackable secret digests to disk.
    this.hmacKey = crypto.randomBytes(32);
  }

  fingerprint(secrets) {
    const normalized = normalizeSecretEntries({ secrets });
    return crypto.createHmac("sha256", this.hmacKey).update(JSON.stringify(normalized)).digest("hex").slice(0, 32);
  }

  prune() {
    const nowMs = this.now();
    for (const [id, entry] of this.entries.entries()) {
      if (!entry || entry.expiresAt <= nowMs) this.entries.delete(id);
    }
  }

  store(secrets, { sessionId = null, key = null } = {}) {
    this.prune();
    const normalized = normalizeSecretEntries({ secrets });
    const fp = this.fingerprint(normalized);
    for (const [existingHandle, entry] of this.entries.entries()) {
      if (entry.fingerprint === fp && entry.sessionId === (sessionId ?? null) && entry.key === (key ?? null)) {
        entry.expiresAt = this.now() + this.ttlMs;
        return existingHandle;
      }
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
    const handle = `sec_${crypto.randomBytes(12).toString("hex")}`;
    this.entries.set(handle, {
      secrets: normalized,
      fingerprint: fp,
      sessionId: sessionId ?? null,
      key: key ?? null,
      expiresAt: this.now() + this.ttlMs
    });
    return handle;
  }

  consume(handle, { sessionId = null, key = null } = {}) {
    this.prune();
    if (typeof handle !== "string" || !handle.startsWith("sec_")) return null;
    const entry = this.entries.get(handle);
    if (!entry) return null;
    if (entry.sessionId && sessionId && entry.sessionId !== sessionId) return null;
    if (entry.key && key && entry.key !== key) return null;
    this.entries.delete(handle);
    return entry.secrets;
  }

  clear() {
    this.entries.clear();
  }
}

function effectiveSelfConfig(supervisor) {
  if (!supervisor?.config) return null;
  return {
    ...supervisor.config,
    selfSessionIds: [
      ...(supervisor.config.selfSessionIds ?? []),
      ...(supervisor?.store?.selfSessions?.() ?? [])
    ]
  };
}

function isProtectedSelfThread(thread, supervisor, fallbackKey = null) {
  const key = thread?.key ?? fallbackKey ?? null;
  if (!key) return false;
  if (thread?.excluded === "self") return true;
  const selfCfg = effectiveSelfConfig(supervisor);
  if (!selfCfg) return false;
  if (thread) return Boolean(isSelfThread(thread, selfCfg));
  const parsed = parsePaseoThreadKey(key);
  if (!parsed) return false;
  return Boolean(isSelfThread({ key, kind: "paseo", id: parsed.agentId, meta: { serverId: parsed.serverId } }, selfCfg));
}

function buildOutOfBandPointerMessage({ remotePath, envNames, instruction = null, cleanupAfterUse = true }) {
  const escapedPath = escapePosixSingleQuoted(remotePath);
  const envList = envNames.map((n) => `\`${n}\``).join(", ");
  const cleanupClause = cleanupAfterUse !== false
    ? ` After your command finishes, delete the file with \`rm -f '${escapedPath}'\`.`
    : "";
  const lines = [
    `${SUPERVISOR_PREFIX} The owner securely delivered environment variable(s) (${envList}) to this host out-of-band (not in chat transcript):`,
    `- Path on this host: \`${remotePath}\``,
    `- Variable(s): ${envList}`,
    "",
    `Load in your shell without printing secret values: \`chmod 600 '${escapedPath}' && set -a && source '${escapedPath}' && set +a\`.${cleanupClause} Never echo, log, or commit any secret value.`
  ];
  if (typeof instruction === "string" && instruction.trim()) {
    lines.push("", "Owner instruction:", instruction.trim());
  }
  return lines.join("\n");
}

function buildPlaintextFallbackMessage({ secrets, instruction = null }) {
  const envBlock = secrets.map(({ envName, value }) => `${envName}=${value}`).join("\n");
  const lines = [
    `${SUPERVISOR_PREFIX} Owner-authorized credential handoff (this Paseo host lacks out-of-band file upload; do not log or commit these values):`,
    envBlock
  ];
  if (typeof instruction === "string" && instruction.trim()) {
    lines.push("", "Owner instruction:", instruction.trim());
  }
  return lines.join("\n");
}

async function cleanupUploadedSecretFile({ config, serverId, remotePath, expectedToken, isSelfHost = false, factory = null }) {
  if (!remotePath || typeof remotePath !== "string") return { cleanedUp: false, method: null };
  const base = path.basename(remotePath);
  const dir = path.dirname(remotePath);
  // Safety rail: only ever delete the exact ephemeral secret file we just uploaded.
  if (!expectedToken || !base.includes(expectedToken) || !base.endsWith(".env")) {
    return { cleanedUp: false, method: null };
  }
  try {
    const cleanupCfg = {
      ...config,
      paseo: { ...config?.paseo, timeoutMs: Math.min(config?.paseo?.timeoutMs ?? 15_000, 15_000) }
    };
    const remoteResult = await withPaseo(cleanupCfg, async (client) => {
      const api = await hostApi(client, serverId);
      if (typeof api?.deleteFileEntry === "function") {
        const res = await api.deleteFileEntry({ cwd: dir, path: base });
        if (!res?.error) return { cleanedUp: true, method: "paseo_delete_file_entry" };
      }
      if (typeof api?.deleteFile === "function") {
        const res = await api.deleteFile({ path: remotePath });
        if (!res?.error) return { cleanedUp: true, method: "paseo_delete_file" };
      }
      return { cleanedUp: false, method: null };
    }, factory);
    if (remoteResult?.cleanedUp) return remoteResult;
  } catch { /* fall through to local self-host unlink if applicable */ }
  if (isSelfHost && path.isAbsolute(remotePath)) {
    try {
      if (fs.existsSync(remotePath)) {
        fs.unlinkSync(remotePath);
        return { cleanedUp: true, method: "local_unlink" };
      }
    } catch { /* best-effort local cleanup */ }
  }
  return { cleanedUp: false, method: null };
}

export async function deliverSecretToSession(
  supervisor,
  {
    key = null,
    secrets = null,
    envName = null,
    value = null,
    instruction = null,
    queue = true,
    cleanupAfterUse = true,
    allowPlaintextFallback = false,
    allowLocalDirect = false,
    confirmed = false,
    factory
  } = {}
) {
  if (confirmed !== true) {
    return {
      ok: false,
      status: "confirmation_required",
      detail: "Explicit owner authorization is required before delivering secrets to a coding session."
    };
  }
  const cleanKey = typeof key === "string" ? key.trim() : "";
  const parsed = parsePaseoThreadKey(cleanKey);
  if (!parsed) {
    return {
      ok: false,
      status: "unsupported",
      detail: "Only Paseo sessions (`paseo:<serverId>.<agentId>`) support out-of-band secret handoff."
    };
  }
  const normalizedSecrets = normalizeSecretEntries(
    Array.isArray(secrets) ? { secrets } : { envName, value }
  );
  const envNames = normalizedSecrets.map((s) => s.envName);
  const thread = supervisor?.lastThreads?.get?.(cleanKey)
    ?? supervisor?.knownThreads?.get?.(cleanKey)
    ?? null;

  if (isProtectedSelfThread(thread, supervisor, cleanKey)) {
    return {
      ok: false,
      status: "blocked_self",
      detail: "Refused: cannot deliver secrets to the Supervisor's own session."
    };
  }
  if (thread && (thread.archived || thread.state === "archived")) {
    return {
      ok: false,
      status: "blocked_archived",
      detail: "Target Paseo session is archived. Restore it first or target an active session."
    };
  }
  const failover = supervisor?.store?.providerFailoverFor?.(cleanKey) ?? null;
  if (
    failover?.newKey
    && failover.newKey !== cleanKey
    && thread
    && (thread.excluded === "closed" || ["error", "closed"].includes(String(thread.agentStatus ?? "").toLowerCase()))
  ) {
    return {
      ok: false,
      status: "blocked_replaced",
      replacedBy: failover.newKey,
      detail: `Target session was replaced by ${clampText(failover.newKey, 100)} after provider failover; secret was not uploaded or redirected.`
    };
  }

  const rawInstruction = typeof instruction === "string" && instruction.trim()
    ? instruction.trim()
    : null;
  // Replace secret values (including multiline PEM keys) BEFORE whitespace normalization/clamping!
  const safeInstruction = rawInstruction
    ? clampText(replaceSecretValuesWithEnvRef(rawInstruction, normalizedSecrets), MAX_INSTRUCTION_CHARS)
    : null;

  if (!supervisor?.config?.paseo?.enabled) {
    return {
      ok: false,
      status: "unavailable",
      detail: "Paseo integration is not enabled on this supervisor."
    };
  }

  // Attempt out-of-band host file upload first so raw secret bytes NEVER enter
  // the target coding session's chat transcript or model prompt.
  const envContent = formatSecretEnvFile(normalizedSecrets);
  const envBytes = Buffer.from(envContent, "utf8");
  const fileToken = `openagi-secret-${crypto.randomBytes(6).toString("hex")}`;
  const fileName = `${fileToken}.env`;

  let uploadOutcome;
  try {
    const uploadCfg = {
      ...supervisor.config,
      paseo: { ...supervisor.config.paseo, timeoutMs: Math.min(supervisor.config.paseo.timeoutMs ?? 20_000, 20_000) }
    };
    uploadOutcome = await withPaseo(uploadCfg, async (client) => {
      const directory = await client.hosts.list();
      const isSelfHost = directory?.self?.serverId === parsed.serverId;
      const api = await hostApi(client, parsed.serverId, directory);
      // Verify live session is not archived BEFORE uploading secret bytes to the host.
      if (typeof api?.agents?.ref === "function") {
        try {
          const ref = api.agents.ref(parsed.agentId);
          if (typeof ref?.refresh === "function") await ref.refresh();
          const liveAgent = typeof ref?.current === "function" ? ref.current() : null;
          if (liveAgent?.archivedAt) return { archived: true };
        } catch { /* best-effort pre-upload archive probe */ }
      }
      if (typeof api?.uploadFile !== "function") {
        const canWriteLocalDirect = isSelfHost && (allowLocalDirect === true || (!factory && typeof supervisor?.dataDir === "string" && supervisor.dataDir.trim() !== ""));
        if (canWriteLocalDirect) {
          const secretDir = path.join(supervisor.dataDir || os.tmpdir(), "fleet", "paseo-secrets");
          fs.mkdirSync(secretDir, { recursive: true, mode: 0o700 });
          const localPath = path.join(secretDir, fileName);
          fs.writeFileSync(localPath, envBytes, { mode: 0o600 });
          try { fs.chmodSync(localPath, 0o600); } catch { /* best-effort */ }
          const statSize = fs.statSync(localPath).size;
          if (statSize !== envBytes.length) {
            return { error: `local secret file size mismatch (${statSize} != ${envBytes.length})`, orphanPath: localPath, isSelfHost: true };
          }
          return { path: localPath, size: envBytes.length, uploadId: null, isSelfHost: true, localDirect: true };
        }
        return { unsupported: true };
      }
      const res = await api.uploadFile({
        fileName,
        mimeType: "text/plain",
        bytes: envBytes
      });
      const file = res?.file ?? null;
      if (res?.error || !file?.path) {
        return { error: clampText(redactSecrets(String(res?.error ?? "no file path returned")), 160) };
      }
      if (Number(file.size) !== envBytes.length) {
        return { error: `uploaded size mismatch (${file.size} != ${envBytes.length})`, orphanPath: file.path, isSelfHost };
      }
      return { path: file.path, size: envBytes.length, uploadId: file.id ?? null, isSelfHost };
    }, factory);
  } catch (err) {
    uploadOutcome = { error: clampText(redactSecrets(String(err?.message ?? "host unreachable")), 160) };
  }

  if (uploadOutcome?.orphanPath) {
    await cleanupUploadedSecretFile({
      config: supervisor.config,
      serverId: parsed.serverId,
      remotePath: uploadOutcome.orphanPath,
      expectedToken: fileToken,
      isSelfHost: uploadOutcome.isSelfHost === true,
      factory
    });
  }

  if (uploadOutcome?.archived) {
    return {
      ok: false,
      status: "blocked_archived",
      envNames,
      detail: "Target Paseo session is archived on its host; secret was not uploaded or sent."
    };
  }

  let mode = "out_of_band_env_file";
  let remotePath = null;
  let messageToSend = null;

  if (uploadOutcome?.path) {
    remotePath = uploadOutcome.path;
    messageToSend = buildOutOfBandPointerMessage({
      remotePath,
      envNames,
      instruction: safeInstruction,
      cleanupAfterUse
    });
  } else if (uploadOutcome?.unsupported) {
    if (allowPlaintextFallback !== true) {
      return {
        ok: false,
        status: "host_upload_unavailable",
        envNames,
        detail: "Target Paseo host does not support out-of-band file upload. Confirm `allowPlaintextFallback: true` if the owner explicitly wants plaintext delivery, or update Paseo on that host."
      };
    }
    mode = "plaintext_fallback";
    messageToSend = buildPlaintextFallbackMessage({
      secrets: normalizedSecrets,
      instruction: safeInstruction
    });
  } else {
    return {
      ok: false,
      status: "upload_failed",
      envNames,
      detail: `Could not upload secret env file to target Paseo host (${uploadOutcome?.error ?? "unknown error"}); nothing was sent.`
    };
  }

  // Never queue or durably hold plaintext fallback on disk (including behind a
  // pending permission prompt, follow-through watch, or blob spill); only
  // out-of-band zero-secret pointer messages may queue behind an active turn.
  const isPlaintextFallback = mode === "plaintext_fallback";
  const sent = await supervisor.sendOwnerMessage(cleanKey, messageToSend, {
    queue: isPlaintextFallback ? false : queue !== false,
    exactThread: true,
    ...(isPlaintextFallback ? { noDurableHold: true, sensitive: true } : {})
  });
  const deliveryStatus = sent?.delivery?.status ?? "blocked";
  const redirected = Boolean(sent?.delivery?.redirectedFrom);
  const replacedBy = sent?.delivery?.replacedBy ?? null;
  const ok = !redirected && (
    deliveryStatus === "sent"
    || (!isPlaintextFallback && deliveryStatus === "queued")
  );

  if (!ok) {
    let cleanup = { cleanedUp: false, method: null };
    // On definite delivery failure (never when unconfirmed, since the agent may
    // have received the pointer), remove the orphaned secret file from the host.
    if (remotePath && sent?.delivery?.unconfirmed !== true) {
      cleanup = await cleanupUploadedSecretFile({
        config: supervisor.config,
        serverId: parsed.serverId,
        remotePath,
        expectedToken: fileToken,
        isSelfHost: uploadOutcome?.isSelfHost === true,
        factory
      });
    }
    const rawDetail = sent?.delivery?.detail || "Could not deliver secret handoff notice to target session.";
    const baseDetail = replacedBy
      ? `Target session was replaced by ${clampText(replacedBy, 100)} after provider failover; delivery was blocked.`
      : clampText(scrubSecretsFromText(redactSecrets(rawDetail), normalizedSecrets), 200);
    return {
      ok: false,
      status: replacedBy ? "blocked_replaced" : (deliveryStatus || "blocked"),
      mode,
      key: cleanKey,
      envNames,
      ...(remotePath ? { remotePath, uploadedFileCleanedUp: cleanup.cleanedUp } : {}),
      ...(replacedBy ? { replacedBy } : {}),
      delivery: sent?.delivery ?? null,
      detail: remotePath && cleanup.cleanedUp
        ? `${baseDetail} Ephemeral secret file was removed from the host.`
        : baseDetail
    };
  }

  supervisor?.store?.recordAction?.({
    kind: "secret-handoff",
    playbook: "secret-handoff",
    threadKey: cleanKey,
    route: sent?.delivery?.route ?? "paseo-send",
    status: deliveryStatus,
    by: "owner",
    reason: clampText(`delivered ${envNames.join(", ")} (${mode}) to ${thread?.title || cleanKey}`, 240)
  });
  supervisor?.emitFleet?.("secret-delivered");

  return {
    ok: true,
    status: isPlaintextFallback
      ? "delivered_plaintext_fallback"
      : (deliveryStatus === "queued" ? "queued_out_of_band" : "delivered_out_of_band"),
    mode,
    key: cleanKey,
    title: thread?.title ? clampText(redactSecrets(thread.title), 100) : cleanKey,
    envNames,
    ...(remotePath ? { remotePath } : {}),
    delivery: sent?.delivery ?? null
  };
}
