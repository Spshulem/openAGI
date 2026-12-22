// Transfer-aware Fleet source for native OpenAGI `direct_owned` coding chats
// and exact deduplication of transferred Paseo sessions.

import path from "node:path";
import { unwrapAntigravityPluginSessionId } from "../../coding/importers/paseo.js";
import { parsePrRef, prRefKey, redactSecrets } from "../contracts.js";
import { classifyErrorText, isWorkerFailure } from "../errors.js";
import { isServiceTurn, isTrivialFollowup } from "../goal-contract.js";
import { cleanCodexUserText, userInputKind } from "./codex.js";
import { canonicalizeProjectName, isGarbageProjectName, isJunkProjectName, normalizeProjectAlias } from "../project-normalize.js";

export { canonicalizeProjectName, isGarbageProjectName, normalizeProjectAlias };

const VALID_GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PR_URL_OR_SLUG_RE = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,7})\b|(?:^|[\s([{"'`])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,7})\b/gi;
const SHORTHAND_PR_RE = /\b(?:PR|pull\s+request|merge|opened|created|branch|fixes?\s+PR)\s*#(\d{1,7})\b/gi;
const CREATED_PR_RE = /\b(?:opened|created|submitted|pushed)\b[^.\n]{0,80}(?:github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,7})\b|(?:PR|pull\s+request)\s*#(\d{1,7})\b)/gi;

const SOURCE_AGENT_TITLE_ATTR_RE = /(?:^|\s)source-agent-title\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const AGENTS_MD_PREAMBLE_HEADER_RE = /^#\s*AGENTS\.md\s+instructions(?:\s+for\b[^\n]*)?(?:\r?\n|$)/i;
const SYSTEM_PREAMBLE_TAG_RE = /<(?:INSTRUCTIONS|environment_context|user_instructions|permissions\s+instructions|collaboration_mode|skills_instructions|app-context|turn_aborted)\b[^>]*>[\s\S]*?(?:<\/(?:INSTRUCTIONS|environment_context|user_instructions|permissions\s+instructions|collaboration_mode|skills_instructions|app-context|turn_aborted)>|$)/gi;

function decodeBasicXmlEntities(text) {
  return String(text ?? "")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function extractSourceAgentTitle(attrs) {
  const match = SOURCE_AGENT_TITLE_ATTR_RE.exec(String(attrs ?? ""));
  const raw = match?.[1] ?? match?.[2] ?? "";
  return decodeBasicXmlEntities(raw).replace(/\s+/g, " ").trim();
}

export function cleanTranscriptMessageText(raw) {
  let text = String(raw ?? "")
    .replace(/<oai-mem-citation\b[\s\S]*?(?:<\/oai-mem-citation>|$)/gi, "")
    .replace(/<(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)\b[\s\S]*?(?:<\/(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)>|$)/gi, "");

  text = text.replace(/<paseo-system\b([^>]*)>([\s\S]*?)(?:<\/paseo-system>|$)/gi, (_full, attrs, inner) => {
    let title = extractSourceAgentTitle(attrs);
    const unwrapped = String(inner ?? "").replace(/<agent-response\b([^>]*)>([\s\S]*?)(?:<\/agent-response>|$)/gi, (_m, rAttrs, rInner) => {
      if (!title) title = extractSourceAgentTitle(rAttrs);
      return String(rInner ?? "").trim();
    }).trim();
    if (!unwrapped) return "";
    return title ? `From agent "${title}":\n${unwrapped}` : unwrapped;
  });

  text = text.replace(/<agent-response\b([^>]*)>([\s\S]*?)(?:<\/agent-response>|$)/gi, (_full, attrs, inner) => {
    const title = extractSourceAgentTitle(attrs);
    const unwrapped = String(inner ?? "").trim();
    if (!unwrapped) return "";
    return title ? `From agent "${title}":\n${unwrapped}` : unwrapped;
  });

  return text.replace(/\n{3,}/g, "\n\n").trim();
}

export function isSystemPreambleUserMessage(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return true;
  const hasAgentsHeader = AGENTS_MD_PREAMBLE_HEADER_RE.test(text);
  const startsWithInstructions = /^<INSTRUCTIONS\b/i.test(text);
  if (!hasAgentsHeader && !startsWithInstructions) return false;
  const remainder = text
    .replace(AGENTS_MD_PREAMBLE_HEADER_RE, "")
    .replace(SYSTEM_PREAMBLE_TAG_RE, "")
    .trim();
  return remainder.length === 0;
}

function isPrefixDuplicateAssistant(prevNorm, currNorm) {
  if (!prevNorm || !currNorm) return false;
  if (currNorm.length > prevNorm.length && currNorm.startsWith(prevNorm)) {
    if (prevNorm.length >= 12) return true;
    const nextChar = currNorm[prevNorm.length];
    return !nextChar || /[\s.,:;!?\-\u2014\u2013()[\]"'`/]/.test(nextChar);
  }
  const stripped = prevNorm.replace(/(?:\.{3}|\u2026)\s*$/, "").trim();
  if (stripped.length >= 12 && stripped.length < prevNorm.length && currNorm.length > stripped.length && currNorm.startsWith(stripped)) {
    return true;
  }
  return false;
}

export function sanitizeConversationMessages(messages = []) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m.text !== "string") continue;
    if (m.role === "user" && isSystemPreambleUserMessage(m.text)) continue;
    const cleaned = cleanTranscriptMessageText(m.text);
    if (!cleaned) continue;
    if (m.role === "user" && isSystemPreambleUserMessage(cleaned)) continue;
    const norm = cleaned.replace(/\s+/g, " ").trim();
    const prev = out.at(-1);
    if (prev && prev.role === m.role) {
      if (prev._norm === norm) {
        prev.at = m.at ?? prev.at;
        continue;
      }
      if (m.role === "assistant" && isPrefixDuplicateAssistant(prev._norm, norm)) {
        out[out.length - 1] = {
          ...prev,
          ...m,
          text: cleaned,
          at: m.at ?? prev.at,
          actor: m.actor ?? prev.actor,
          _norm: norm
        };
        continue;
      }
    }
    out.push({ ...m, text: cleaned, _norm: norm });
  }
  return out.map(({ _norm: _ignored, ...rest }) => rest);
}

export function extractCodingPrRefs(texts = [], fallbackRepo = null) {
  const validFallback = VALID_GITHUB_REPO_RE.test(String(fallbackRepo ?? "").trim())
    ? String(fallbackRepo).trim()
    : null;
  const refs = [];
  const seen = new Set();
  const addRef = (rawRepo, rawNum) => {
    const num = Number(rawNum);
    if (!Number.isInteger(num) || num <= 0) return;
    const repo = String(rawRepo ?? "").trim();
    if (!VALID_GITHUB_REPO_RE.test(repo)) return;
    const key = prRefKey(repo, num);
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(key);
  };
  for (const raw of texts) {
    const text = String(raw ?? "");
    if (!text) continue;
    for (const m of text.matchAll(PR_URL_OR_SLUG_RE)) {
      if (m[1] && m[2]) addRef(m[1], m[2]);
      else if (m[3] && m[4]) addRef(m[3], m[4]);
    }
    if (validFallback) {
      for (const m of text.matchAll(SHORTHAND_PR_RE)) {
        if (m[1]) addRef(validFallback, m[1]);
      }
    }
    if (refs.length >= 8) break;
  }
  return refs.slice(0, 8);
}

function extractCreatedCodingPrRefs(texts = [], fallbackRepo = null) {
  const validFallback = VALID_GITHUB_REPO_RE.test(String(fallbackRepo ?? "").trim())
    ? String(fallbackRepo).trim()
    : null;
  const refs = [];
  const seen = new Set();
  for (const raw of texts) {
    const text = String(raw ?? "");
    if (!text) continue;
    for (const m of text.matchAll(CREATED_PR_RE)) {
      const repo = m[1] || validFallback;
      const num = Number(m[2] || m[3]);
      if (!repo || !VALID_GITHUB_REPO_RE.test(repo) || !Number.isInteger(num) || num <= 0) continue;
      const key = prRefKey(repo, num);
      if (!seen.has(key)) {
        seen.add(key);
        refs.push(key);
      }
    }
    if (refs.length >= 4) break;
  }
  return refs;
}

function extractPaseoAgentId(ref) {
  const s = String(ref ?? "").trim();
  if (!s) return null;
  const dot = s.lastIndexOf(".");
  if (dot >= 0 && dot < s.length - 1) return s.slice(dot + 1).trim();
  return s;
}

function addNativeSessionIds(set, rawProvider, rawSessionId) {
  const sid = String(rawSessionId ?? "").trim();
  if (!sid) return;
  const unwrapped = sid.startsWith("plugin:") ? unwrapAntigravityPluginSessionId(sid) : sid;
  const cleanId = unwrapped || sid;
  const prov = String(rawProvider ?? "").trim().toLowerCase();
  const normProv = prov === "agy" ? "antigravity" : (prov === "claude-code" ? "claude" : prov);

  set.add(cleanId);
  if (sid !== cleanId) set.add(sid);
  if (normProv && ["claude", "codex", "antigravity"].includes(normProv)) {
    set.add(`${normProv}:${cleanId}`);
    if (normProv === "antigravity") set.add(`agy:${cleanId}`);
  }
}

export function getTransferredPaseoRefs(codingStore) {
  const externalRefs = new Set();
  const agentIds = new Set();
  const nativeSessionIds = new Set();
  const byPaseoRef = new Map();

  if (!codingStore || typeof codingStore !== "object") {
    return { externalRefs, agentIds, nativeSessionIds, byPaseoRef };
  }

  let chats = [];
  try {
    chats = typeof codingStore.listAllChats === "function"
      ? codingStore.listAllChats({ includeArchived: true })
      : (typeof codingStore.listChats === "function" ? codingStore.listChats({ includeArchived: true, limit: 5000 }) : []);
  } catch {
    chats = [];
  }

  for (const chat of Array.isArray(chats) ? chats : []) {
    if (!chat || typeof chat !== "object") continue;
    const isTransferred = chat.executionState === "direct_owned"
      || chat.executionBinding?.transferredFrom === "paseo";
    if (!isTransferred) continue;

    const recordPaseoRef = (rawRef) => {
      const ref = String(rawRef ?? "").trim();
      if (!ref) return;
      externalRefs.add(ref);
      byPaseoRef.set(ref, chat.chatId);
      const agentId = extractPaseoAgentId(ref);
      if (agentId) {
        agentIds.add(agentId);
        byPaseoRef.set(agentId, chat.chatId);
      }
    };

    if (chat.executionBinding?.transferredExternalRef) {
      recordPaseoRef(chat.executionBinding.transferredExternalRef);
    }

    for (const prov of Array.isArray(chat.provenance) ? chat.provenance : []) {
      if (!prov || typeof prov !== "object") continue;
      const kind = String(prov.sourceKind ?? "").trim().toLowerCase();
      if (kind === "paseo" && prov.externalId) {
        recordPaseoRef(prov.externalId);
      } else if (["claude", "codex", "antigravity", "agy"].includes(kind) && prov.externalId) {
        addNativeSessionIds(nativeSessionIds, kind, prov.externalId);
      }
    }

    if (chat.metadata?.paseoAgentId) {
      const srv = String(chat.metadata?.paseoServerId || "local").trim();
      const rawAgent = String(chat.metadata.paseoAgentId).trim();
      if (rawAgent) {
        agentIds.add(rawAgent);
        byPaseoRef.set(rawAgent, chat.chatId);
        const fullRef = rawAgent.includes(".") ? rawAgent : `${srv}.${rawAgent}`;
        if (!externalRefs.has(fullRef)) {
          // Only synthesize fullRef if no canonical paseo ref was recorded yet.
          const hasAnyForAgent = [...externalRefs].some((r) => extractPaseoAgentId(r) === rawAgent);
          if (!hasAnyForAgent) {
            externalRefs.add(fullRef);
            byPaseoRef.set(fullRef, chat.chatId);
          }
        }
      }
    }

    const effectiveProvider = chat.executionBinding?.provider ?? chat.metadata?.provider ?? chat.provider ?? null;
    if (chat.executionBinding?.nativeSessionId) {
      addNativeSessionIds(nativeSessionIds, effectiveProvider, chat.executionBinding.nativeSessionId);
    }
    if (chat.metadata?.nativeSessionId) {
      addNativeSessionIds(nativeSessionIds, effectiveProvider, chat.metadata.nativeSessionId);
    }
    if (chat.metadata?.nativeHandle) {
      addNativeSessionIds(nativeSessionIds, effectiveProvider, chat.metadata.nativeHandle);
    }
  }

  return { externalRefs, agentIds, nativeSessionIds, byPaseoRef };
}

export function isPaseoThreadTransferred(thread, refs) {
  if (!thread || thread.kind !== "paseo" || !refs) return false;

  const key = String(thread.key ?? "").trim();
  const keyRef = key.startsWith("paseo:") ? key.slice("paseo:".length).trim() : "";
  if (keyRef && refs.externalRefs?.has(keyRef)) return true;

  const threadId = String(thread.id ?? "").trim();
  const serverId = String(thread.meta?.serverId ?? "").trim();
  if (serverId && threadId && refs.externalRefs?.has(`${serverId}.${threadId}`)) return true;
  if (threadId && refs.externalRefs?.has(threadId)) return true;

  const agentIdFromKey = extractPaseoAgentId(keyRef);
  if (agentIdFromKey && refs.agentIds?.has(agentIdFromKey)) return true;
  const agentIdFromId = extractPaseoAgentId(threadId);
  if (agentIdFromId && refs.agentIds?.has(agentIdFromId)) return true;

  const checkAlias = (rawAlias) => {
    const str = String(rawAlias ?? "").trim();
    if (!str) return false;
    if (refs.nativeSessionIds?.has(str)) return true;
    if (str.startsWith("plugin:")) {
      const unwrapped = unwrapAntigravityPluginSessionId(str);
      if (unwrapped && (refs.nativeSessionIds?.has(unwrapped) || refs.nativeSessionIds?.has(`antigravity:${unwrapped}`))) {
        return true;
      }
    }
    const colon = str.indexOf(":");
    if (colon > 0 && colon < str.length - 1) {
      const kind = str.slice(0, colon).trim().toLowerCase();
      let rest = str.slice(colon + 1).trim();
      if (rest.startsWith("plugin:")) {
        rest = unwrapAntigravityPluginSessionId(rest) ?? rest;
      }
      if (rest && refs.nativeSessionIds?.has(rest)) return true;
      if (kind === "agy" && rest && refs.nativeSessionIds?.has(`antigravity:${rest}`)) return true;
    }
    return false;
  };

  for (const alias of Array.isArray(thread.meta?.aliases) ? thread.meta.aliases : []) {
    if (checkAlias(alias)) return true;
  }
  const sessionId = thread.meta?.sessionId ?? thread.meta?.persistenceSessionId ?? null;
  if (sessionId && checkAlias(sessionId)) return true;

  return false;
}

// Canonical owner-intake text for coding chats.  The Fleet request ledger is
// sourced from the Supervisor conversation too, but coding/Paseo chats are
// also owner-authenticated input.  Keep this parser in the coding source so
// every intake path applies the same service-envelope and card-reply rules.
export function ownerRequestText(raw, { includeReplies = false } = {}) {
  let text = String(raw ?? "").trim();
  if (text.startsWith("Context from earlier turns in this chat.")) {
    const marker = "Current user message follows:";
    const at = text.lastIndexOf(marker);
    if (at < 0) return "";
    text = text.slice(at + marker.length).trim();
  }
  // Desktop context can precede the owner's text. Strip only the leading
  // context blocks before checking for service messages or card replies.
  const contextBlock = /^<(environment_context|in-app-browser-context)\b[^>]*>[\s\S]*?<\/\1>\s*/i;
  while (contextBlock.test(text)) text = text.replace(contextBlock, "");
  if (isSystemPreambleUserMessage(text) || isServiceTurn(text)) return "";
  const kind = userInputKind(text);
  if (kind === "reply" && includeReplies) {
    try {
      const answers = JSON.parse(text.slice(text.indexOf(">") + 1, text.lastIndexOf("<")))
        .map(row => row?.answer).filter(value => typeof value === "string" && value.trim());
      return answers.length ? "Answers to your questions: " + redactSecrets(answers.join("\n")) : "";
    } catch { return ""; }
  }
  if (kind !== "owner") return "";
  const clean = cleanCodexUserText(text);
  return isServiceTurn(clean) ? "" : clean;
}

function originalAssignment(event) {
  const text = ownerRequestText(event.text);
  return isTrivialFollowup(text) ? "" : redactSecrets(text).slice(0, 4000);
}

export async function recoverOwnerHistory(store, thread) {
  const events = await store.readScopeHistory(thread.id, thread.meta.scopeThroughSeq);
  if (!events) return false;
  const turns = [];
  let initial = "";
  for (const event of events) {
    if (!initial) initial = originalAssignment(event);
    const text = ownerRequestText(event.text, { includeReplies: true });
    if (text) turns.push({ role: "user", text: redactSecrets(text), at: event.ts ?? event.at });
  }
  if (!initial) return false;
  Object.assign(thread.meta, { initialOwnerPrompt: initial, ownerHistoryTruncated: false,
    ownerHistoryRecovered: true, ownerScopeTurns: turns });
  return true;
}

export function listCodingFleetThreads(
  codingStore,
  { includeArchived = false, activeTurnChatIds = new Set(), approvalStore = null } = {}
) {
  if (!codingStore || typeof codingStore !== "object") return [];

  let chats = [];
  try {
    chats = typeof codingStore.listAllChats === "function"
      ? codingStore.listAllChats({ includeArchived })
      : (typeof codingStore.listChats === "function" ? codingStore.listChats({ includeArchived, limit: 5000 }) : []);
  } catch {
    return [];
  }

  const projectsById = new Map();
  try {
    for (const p of codingStore.listProjects?.({ includeArchived: true }) ?? []) {
      if (p?.projectId) projectsById.set(p.projectId, p);
    }
  } catch { /* non-fatal */ }

  const workspacesById = new Map();
  try {
    for (const w of codingStore.listWorkspaces?.() ?? []) {
      if (w?.workspaceId) workspacesById.set(w.workspaceId, w);
    }
  } catch { /* non-fatal */ }

  const activeSet = activeTurnChatIds instanceof Set
    ? activeTurnChatIds
    : new Set(Array.isArray(activeTurnChatIds) ? activeTurnChatIds : []);

  const pendingApprovalsByChat = new Map();
  if (approvalStore && typeof approvalStore.list === "function") {
    try {
      for (const card of approvalStore.list({ status: "pending" }) ?? []) {
        if (!card?.chatId || !card?.approvalId) continue;
        const prev = pendingApprovalsByChat.get(card.chatId);
        const cardTs = Date.parse(card.updatedAt ?? card.createdAt ?? "") || 0;
        const prevTs = prev ? (Date.parse(prev.updatedAt ?? prev.createdAt ?? "") || 0) : -1;
        if (!prev || cardTs >= prevTs) {
          pendingApprovalsByChat.set(card.chatId, card);
        }
      }
    } catch { /* non-fatal */ }
  }

  const threads = [];
  for (const chat of Array.isArray(chats) ? chats : []) {
    if (!chat || chat.executionState !== "direct_owned") continue;
    if (!includeArchived && chat.archivedAt) continue;

    const project = chat.projectId ? (projectsById.get(chat.projectId) ?? null) : null;
    const workspace = chat.workspaceId ? (workspacesById.get(chat.workspaceId) ?? null) : null;
    const cwd = workspace?.cwd ?? chat.executionBinding?.cwd ?? chat.metadata?.cwd ?? null;
    const rawRepo = project?.repoSlug ?? chat.metadata?.repo ?? null;
    const repo = VALID_GITHUB_REPO_RE.test(String(rawRepo ?? "").trim()) ? String(rawRepo).trim() : null;
    const canonicalProject = canonicalizeProjectName({
      project: project?.name ?? null,
      repo,
      workspace: workspace?.displayName ?? null,
      cwd,
      fallback: "General"
    });
    const rawWorkspaceName = typeof workspace?.displayName === "string" ? workspace.displayName.trim() : "";
    const workspaceName = rawWorkspaceName && !isJunkProjectName(rawWorkspaceName)
      ? normalizeProjectAlias(rawWorkspaceName)
      : canonicalProject;
    const branch = chat.branch ?? workspace?.branch ?? null;

    let lastUserText = "";
    let lastUserAt = null;
    let lastAgentText = "";
    let lastAgentFull = "";
    let lastAgentPreviewOnly = false;
    let lastAgentAt = null;
    let terminalError = null;
    const recentTexts = [];
    const assistantTexts = [];
    let ownerHistoryTruncated = false;
    let serviceTurnSeen = false;
    const ownerScopeTurns = [];

    try {
      const page = codingStore.readEvents?.(chat.chatId, { limit: 30 });
      const tail = page?.events ?? [];
      ownerHistoryTruncated = page?.hasMore === true;
      for (const ev of tail) {
        // A provider handoff keeps the original transcript. Never charge the
        // new provider with a previous runner's terminal error or nudge on it.
        if (Number.isSafeInteger(ev?.seq) && ev.seq <= (chat.metadata?.failoverThroughSeq ?? -1)
            && (ev.type === "error" || (ev.role === "assistant" && isWorkerFailure(ev.text)))) {
          terminalError = null;
          lastAgentText = lastAgentFull = "";
          lastAgentAt = null;
          continue;
        }
        if (ev?.type === "error" && ev.text) {
          terminalError = { text: ev.text, at: ev.ts ?? ev.at,
            rejectedSeq: ev.executedBy === "openagi:direct-auth" ? ev.seq : null };
          continue;
        }
        if (!ev || ev.type !== "message" || !ev.text) continue;
        if (ev.role === "user" || ev.role === "assistant") {
          terminalError = ev.role === "assistant" && isWorkerFailure(ev.text)
            ? { text: ev.text, at: ev.ts ?? ev.at } : null;
        }
        if (ev.role === "user" && isServiceTurn(ev.text)) serviceTurnSeen = true;
        if (ev.role === "user" && isSystemPreambleUserMessage(ev.text)) continue;
        // The display formatter unwraps agent notifications. Don't let it
        // silently turn a notification without a title into an owner order.
        const display = cleanTranscriptMessageText(ev.text);
        const owner = ev.role === "user" ? ownerRequestText(ev.text, { includeReplies: true }) : "";
        if (owner) ownerScopeTurns.push({ role: "user", text: redactSecrets(owner), at: ev.ts ?? ev.at });
        const cleanText = ev.role !== "user" ? display : owner || (isServiceTurn(display) ? display : "");
        if (!cleanText) continue;
        if (ev.role === "user" && isSystemPreambleUserMessage(cleanText)) continue;
        recentTexts.push(cleanText);
        if (ev.role === "user") {
          lastUserText = cleanText;
          lastUserAt = ev.ts ?? ev.at ?? lastUserAt;
        } else if (ev.role === "assistant") {
          assistantTexts.push(cleanText);
          lastAgentFull = cleanText;
          lastAgentText = cleanText.length > 300 ? `${cleanText.slice(0, 299)}…` : cleanText;
          lastAgentAt = ev.ts ?? ev.at ?? lastAgentAt;
        }
      }
    } catch { /* non-fatal */ }

    if (!lastAgentText && !lastUserText && chat.lastMessagePreview && !isWorkerFailure(chat.lastMessagePreview)) {
      const cleanPreview = isSystemPreambleUserMessage(chat.lastMessagePreview)
        ? ""
        : cleanTranscriptMessageText(chat.lastMessagePreview);
      if (cleanPreview) {
        lastAgentText = cleanPreview;
        lastAgentFull = cleanPreview;
        lastAgentPreviewOnly = true;
        lastAgentAt = chat.updatedAt ?? chat.createdAt ?? null;
        recentTexts.push(cleanPreview);
      }
    }

    const explicitPrRefs = [
      ...(Array.isArray(chat.prRefs) ? chat.prRefs : []),
      ...(Array.isArray(chat.metadata?.prRefs) ? chat.metadata.prRefs : [])
    ].filter((r) => parsePrRef(r));
    const scannedPrRefs = extractCodingPrRefs(
      [...recentTexts.reverse(), chat.title ?? ""],
      repo
    );
    const prRefs = [...new Set([...explicitPrRefs, ...scannedPrRefs])].slice(0, 8);
    const createdPrRefs = extractCreatedCodingPrRefs(assistantTexts.reverse(), repo);

    const latestMessageAt = [lastAgentAt, lastUserAt, terminalError?.at]
      .filter((ts) => typeof ts === "string" && ts && Number.isFinite(Date.parse(ts)))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
    // Prefer real conversation activity timestamps over chat.updatedAt, because
    // importing historical Paseo sessions updates chat.updatedAt to import time
    // and would otherwise make months-old chats look freshly active.
    const lastActivityAt = latestMessageAt
      ?? chat.lastEventAt
      ?? chat.metadata?.lastActivityAt
      ?? (chat.executionBinding?.transferredFrom ? (chat.createdAt ?? chat.updatedAt) : (chat.updatedAt ?? chat.createdAt))
      ?? null;
    // Never let an imported or crashed chat with stale `status: "running"` and
    // NO live runner in `activeSet` impersonate a running agent forever (which
    // blinds the Supervisor from nudging stalled threads).
    const lastActivityMs = lastActivityAt ? Date.parse(lastActivityAt) : NaN;
    const staleRunningGhost = !activeSet.has(chat.chatId)
      && chat.status === "running"
      && Number.isFinite(lastActivityMs)
      && (Date.now() - lastActivityMs) > 30 * 60_000;
    const isRunning = activeSet.has(chat.chatId) || (chat.status === "running" && !staleRunningGhost);
    // Surface the failure on the single owned chat, never the transferred copy.
    const error = !isRunning && !chat.archivedAt && chat.status !== "closed" && terminalError
      ? { ...(classifyErrorText(terminalError.text, new Date(terminalError.at)) ?? { kind: "other" }),
          ...(terminalError.rejectedSeq ? { rejectedSeq: terminalError.rejectedSeq } : {}),
          at: terminalError.at, text: redactSecrets(terminalError.text).slice(0, 800) }
      : null;

    const liveApproval = isRunning ? (pendingApprovalsByChat.get(chat.chatId) ?? null) : null;
    const rawApprovalQuestions = liveApproval?.kind === "question" && Array.isArray(liveApproval?.questions)
      ? liveApproval.questions.filter((q) => q && typeof q === "object" && (q.question || q.header))
      : [];
    const pendingCard = rawApprovalQuestions.length > 0
      ? {
          app: "coding",
          cardId: liveApproval.approvalId,
          requestId: liveApproval.approvalId,
          at: liveApproval.createdAt ?? null,
          count: rawApprovalQuestions.length,
          items: rawApprovalQuestions.map((q, idx) => ({
            index: idx,
            itemId: `${liveApproval.approvalId}:${String(q.id || idx)}`,
            header: q.header ?? null,
            question: String(q.question || q.header || "Question").trim(),
            options: Array.isArray(q.options)
              ? q.options.map((opt) => (typeof opt === "string" ? opt : opt?.label ?? opt?.value ?? "")).filter(Boolean)
              : [],
            multiSelect: Boolean(q.multiSelect),
            freeText: true,
            at: liveApproval.createdAt ?? null
          }))
        }
      : null;
    const pendingPermission = !pendingCard && liveApproval
      ? {
          id: liveApproval.approvalId,
          kind: liveApproval.kind ?? "command",
          name: liveApproval.kind === "file_change" ? "file edit" : (liveApproval.kind ?? "command"),
          title: liveApproval.title ?? "Permission requested",
          command: liveApproval.command ?? null,
          rawCommand: liveApproval.command ?? null,
          filePath: liveApproval.filePath ?? null,
          description: liveApproval.title ?? null,
          actions: [{ label: "Allow" }, { label: "Deny" }],
          sourceKind: liveApproval.sourceKind ?? "direct"
        }
      : null;

    threads.push({
      key: `coding:${chat.chatId}`,
      kind: "coding",
      id: chat.chatId,
      title: chat.title || "OpenAGI chat",
      workspace: workspaceName,
      project: canonicalProject,
      repo,
      branch,
      cwd,
      agentStatus: pendingCard ? "waiting" : isRunning ? "running" : error ? "error" : "idle",
      ...(error ? { error } : {}),
      live: !chat.archivedAt,
      archived: Boolean(chat.archivedAt),
      prRefs,
      ...(createdPrRefs.length ? { createdPrRefs } : {}),
      lastUserText,
      lastUserAt,
      lastAgentText,
      lastAgentFull,
      ...(lastAgentPreviewOnly ? { lastAgentPreviewOnly } : {}),
      lastAgentAt,
      lastActivityAt,
      meta: {
        ownerHistoryTruncated, serviceTurnSeen, ownerScopeTurns, scopeThroughSeq: chat.lastSeq,
        initialOwnerPrompt: codingStore.firstOwnerPrompt?.(chat.chatId, originalAssignment) || undefined,
        transferredFrom: chat.executionBinding?.transferredFrom ?? null,
        transferredAt: chat.executionBinding?.transferredAt ?? null,
        chatId: chat.chatId,
        provider: chat.executionBinding?.provider ?? chat.provider ?? null,
        cwd,
        model: chat.executionBinding?.model ?? chat.model ?? null,
        codingModeId: chat.executionBinding?.modeId ?? chat.metadata?.modeId ?? null,
        ...(pendingCard
          ? { blockedOnOwner: true, pendingCard }
          : (pendingPermission ? { blockedOnOwner: true, pendingPermission } : {})),
        nativeSessionId: chat.executionBinding?.nativeSessionId ?? null,
        resumeCommand: chat.executionBinding?.resumeCommand ?? null,
        hostNodeId: chat.executionBinding?.hostNodeId ?? chat.hostNodeId ?? "local",
        transferredFrom: chat.executionBinding?.transferredFrom ?? null,
        transferredExternalRef: chat.executionBinding?.transferredExternalRef ?? null
      }
    });
  }

  return threads;
}
