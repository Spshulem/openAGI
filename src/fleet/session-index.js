// Persistent structured session audit index + hybrid lexical (SQLite FTS5) &
// semantic (embedding cosine) search over all coding agent sessions (Paseo,
// Codex, Claude Code, Conductor, Antigravity), with a Paseo-inspired
// mtime-cached local transcript indexer for Tier 2 deep fallback.
//
// File-backed at <dataDir>/fleet/session-index.db (with safe in-memory/JSON
// fallback when node:sqlite is unavailable). Every persisted field passes
// through redactSecrets() and the DB file is owner-only (0600).

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { chmodOwnerOnly, ensureDir, readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { cosine, createEmbedder, HashBagEmbedder } from "../embeddings.js";
import { nowIso } from "../utils.js";
import { clampText, openChatFor, parsePaseoThreadKey, redactSecrets } from "./contracts.js";
import { isOwnerText } from "./sources/claude.js";
import { cleanCodexUserText, userInputKind } from "./sources/codex.js";
import { isTrivialFollowup } from "./goal-contract.js";

const TRANSCRIPT_WINDOW_BYTES = 2 * 1024 * 1024; // Bounded tail window like Paseo deep search
const MAX_TRANSCRIPT_MESSAGES = 48;
const MAX_TRANSCRIPT_EXCERPT_CHARS = 8000;
const MAX_LOCAL_FILES_DEFAULT = 600;
const LOCAL_SCAN_COOLDOWN_MS = 60_000;
const REMOTE_EMBED_BACKOFF_MS = 2 * 60_000;
const SEARCH_EMBED_TIMEOUT_MS = 2_000;
const QUERY_EMBED_CACHE_MAX_ENTRIES = 512;
const QUERY_EMBED_CACHE_TTL_MS = 30 * 60_000;
const INDEX_WRITE_BATCH_SIZE = 16;
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

function raceWithTimeout(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("embedding timeout")), timeoutMs);
    timer.unref?.();
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

const TASK_TYPE_RULES = [
  ["bugfix", /\b(?:fix(?:ed|es|ing)?|bug(?:fix)?|crash(?:es|ing)?|broken|regress(?:ion)?|error|fail(?:ed|ing|ure)?|hotfix|patch)\b/i],
  ["feature", /\b(?:feat(?:ure)?|add(?:ed|ing)?|implement(?:ed|ing)?|support|build(?:ing)?|create(?:d|ing)?|new\s+(?:endpoint|ui|view|tool|mode|toggle))\b/i],
  ["review", /\b(?:review(?:s|ed|ing)?|codex|pr\s+feedback|review\s+threads?|comments?|address\s+(?:feedback|findings?))\b/i],
  ["release", /\b(?:release|deploy(?:ed|ing|ment)?|testflight|publish(?:ed|ing)?|version|bump|tag\s+v?\d|rollout|ship(?:ped|ping)?)\b/i],
  ["infra", /\b(?:ci\/cd|github\s+actions|workflow|docker|k8s|kubernetes|terraform|pulumi|eks|aws|tailscale|systemd|nginx|ssl|cert(?:ificate)?|infra(?:structure)?)\b/i],
  ["test", /\b(?:tests?|unit\s+test|e2e|playwright|vitest|jest|xctest|swift\s+test|coverage|flaky|spec)\b/i],
  ["refactor", /\b(?:refactor(?:ed|ing)?|clean\s*up|cleanup|dedup(?:e|licate)?|simplify|reorganize|rename|extract)\b/i],
  ["migration", /\b(?:migrat(?:e|ed|ing|ion)|backfill|schema|upgrade|port(?:ed|ing)?)\b/i],
  ["research", /\b(?:audit|investigat(?:e|ed|ing|ion)|analy(?:ze|sis)|explore|research|plan(?:ning)?|design\s+doc|rfc|benchmark)\b/i],
  ["docs", /\b(?:docs?|documentation|readme|changelog|guide|onboarding)\b/i]
];

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "to", "for", "of", "in", "on", "at", "by", "with", "from", "into",
  "is", "are", "was", "were", "be", "been", "being", "it", "its", "this", "that", "these", "those",
  "hey", "hi", "please", "can", "could", "would", "you", "we", "i", "my", "our", "me",
  "find", "search", "check", "look", "show", "tell", "which", "what", "where", "who", "when", "how",
  "chat", "thread", "session", "sessions", "agent", "agents", "worked", "working", "work", "thing",
  "stuff", "did", "does", "done", "has", "have", "had", "about", "there", "some", "any"
]);

// High-frequency git/workflow verbs that frequently collide with real topic
// names (e.g. "PULL framework" vs "git pull" / "Pull staging QA bugs").
const GENERIC_WORKFLOW_TERMS = new Set([
  "pull", "push", "branch", "pr", "prs", "commit", "merge", "merged", "fix", "fixed",
  "test", "tests", "status", "update", "review", "deploy", "staging", "prod", "main",
  "latest", "copy", "history", "continue", "resume", "open", "read", "only"
]);

// Bounded optimal string alignment (Damerau-Levenshtein) distance for typo
// recovery (e.g. "nyduer" -> "snyder" = distance 2). Returns maxDist + 1 early.
function editDistanceAtMost(a, b, maxDist) {
  if (a === b) return 0;
  const al = a.length;
  const bl = b.length;
  if (Math.abs(al - bl) > maxDist) return maxDist + 1;
  const dp = Array.from({ length: al + 1 }, () => new Int16Array(bl + 1));
  for (let i = 0; i <= al; i += 1) dp[i][0] = i;
  for (let j = 0; j <= bl; j += 1) dp[0][j] = j;
  for (let i = 1; i <= al; i += 1) {
    let rowMin = maxDist + 1;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= bl; j += 1) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[al][bl];
}

function hasSharedBigram(a, b) {
  if (a.length < 2 || b.length < 2) return false;
  const grams = new Set();
  for (let i = 0; i < a.length - 1; i += 1) grams.add(a.slice(i, i + 2));
  for (let i = 0; i < b.length - 1; i += 1) {
    if (grams.has(b.slice(i, i + 2))) return true;
  }
  return false;
}

const require = createRequire(import.meta.url);
let sqliteModule = null;
function loadSqliteSync() {
  if (sqliteModule !== null) return sqliteModule || null;
  try {
    sqliteModule = require("node:sqlite");
    return sqliteModule;
  } catch {
    sqliteModule = false;
    return null;
  }
}

function normalizeText(text) {
  const raw = String(text ?? "");
  const decomposed = typeof raw.normalize === "function" ? raw.normalize("NFKD") : raw;
  return decomposed.replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function cleanLine(text, maxLen = 280) {
  const clean = redactSecrets(String(text ?? ""))
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clampText(clean, maxLen);
}

function extractInformativeTerms(query) {
  const rawTokens = normalizeText(query)
    .split(/[^a-z0-9_./#-]+/)
    .map((t) => t.replace(/^[./#-]+|[./#-]+$/g, ""))
    .filter((t) => t.length >= 2);
  const informative = [...new Set(rawTokens.filter((t) => !STOP_WORDS.has(t)))];
  return informative.length > 0 ? informative : [...new Set(rawTokens)];
}

function sanitizeFtsToken(token) {
  const clean = String(token ?? "").replace(/[^a-zA-Z0-9_-]+/g, "").trim();
  return clean.length >= 2 ? clean : "";
}

function buildFtsQuery(terms, { operator = "AND" } = {}) {
  const tokens = [...new Set(terms.flatMap((t) => String(t).split(/[./#:_-]+/)).map(sanitizeFtsToken).filter(Boolean))].slice(0, 12);
  if (tokens.length === 0) return "";
  return tokens.map((t) => (t.length >= 4 ? `"${t}"*` : `"${t}"`)).join(` ${operator} `);
}

function inferTaskTypes(parts = []) {
  const combined = parts.filter(Boolean).join(" ");
  if (!combined) return [];
  const matched = [];
  for (const [label, re] of TASK_TYPE_RULES) {
    if (re.test(combined)) matched.push(label);
  }
  return matched.slice(0, 4);
}

function isLiveTurnActive(live) {
  if (live === true) return true;
  if (live && typeof live === "object") {
    const s = String(live.status ?? "").trim().toLowerCase();
    return s === "busy" || s === "running" || s === "working";
  }
  return false;
}

function normalizeLifecycleStatus(thread) {
  const state = String(thread?.state ?? thread?.agentStatus ?? "").trim().toLowerCase();
  if (thread?.archived || state === "archived") return "archived";
  if (state === "ready_to_merge" || state === "ready-needs-human" || state === "merge_ready") return "ready_to_merge";
  if (state === "needs_human" || state === "needs-human" || state === "waiting" || state === "blocked") return "needs_human";
  if (state === "done" || state === "closed" || state === "completed") return "done";
  if (state === "running" || state === "working") return "running";
  if (state === "idle") return "idle";
  if (isLiveTurnActive(thread?.live)) return "running";
  return "idle";
}

export function toSearchState(status) {
  switch (status) {
    case "ready_to_merge": return "ready-needs-human";
    case "needs_human": return "needs-human";
    default: return status || "idle";
  }
}

function matchesExactPr(recPrRefs, queryPrRefs, prNumberToken) {
  const normalizedRefs = (recPrRefs ?? []).map((r) => String(r ?? "").trim().toLowerCase()).filter(Boolean);
  if (normalizedRefs.length === 0) return false;
  if (queryPrRefs.length > 0) {
    return queryPrRefs.some((qRef) => normalizedRefs.includes(qRef));
  }
  if (prNumberToken) {
    const suffix = prNumberToken.toLowerCase();
    return normalizedRefs.some((r) => r === suffix || r.endsWith(suffix));
  }
  return false;
}

function descriptionContentHash(text) {
  return crypto.createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 16);
}

function embedderIdentity(embedder) {
  const base = String(embedder?.name ?? "hash-bag").trim() || "hash-bag";
  const model = typeof embedder?.model === "string" && embedder.model.trim() ? embedder.model.trim() : null;
  const dim = Number.isInteger(embedder?.dim) && embedder.dim > 0 ? embedder.dim : null;
  const parts = [base];
  if (model) parts.push(model);
  if (dim) parts.push(`d${dim}`);
  return parts.join(":");
}

function extractPrRefsFromText(text) {
  const found = new Set();
  const raw = String(text ?? "");
  for (const m of raw.matchAll(/https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g)) {
    found.add(`${m[1]}#${m[2]}`);
  }
  for (const m of raw.matchAll(/(?<![A-Za-z0-9_./:-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/g)) {
    found.add(`${m[1]}#${m[2]}`);
  }
  return [...found].slice(0, 10);
}

// A disk index can retain a checkout's previous PR long after the native
// reader has stopped associating it with this session. Index-only history
// still works; a current native read needs corroboration for extra refs.
export function indexedPrEvidence(row, source) {
  const refs = Array.isArray(row?.prRefs) ? row.prRefs : [];
  if (!refs.length || !row.transcriptPath || !/^(codex|claude):/.test(row.key)
      || !Array.isArray(source?.prRefs)) return { refs, uncertain: false };
  const evidence = new Set([...source.prRefs, source.pr?.ref,
    ...extractPrRefsFromText(row.transcriptExcerpt)].filter(Boolean).map(ref => String(ref).toLowerCase()));
  const supported = refs.filter(ref => evidence.has(String(ref).toLowerCase()));
  return { refs: supported, uncertain: supported.length !== refs.length };
}

function extractDeliverables(thread, { cards = [], transcriptExcerpt = "" } = {}) {
  const deliverables = [];
  const seen = new Set();
  const push = (item) => {
    const clean = cleanLine(item, 140);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    deliverables.push(clean);
  };

  const prRefs = [...new Set([
    thread?.pr?.ref,
    ...(Array.isArray(thread?.prRefs) ? thread.prRefs : []),
    ...cards.map((c) => c?.prRef ?? c?.prContext?.ref).filter(Boolean),
    ...extractPrRefsFromText(`${thread?.lastAgentText ?? ""} ${thread?.lastAgentFull ?? ""} ${transcriptExcerpt.slice(-4000)}`)
  ].filter(Boolean))];

  for (const ref of prRefs.slice(0, 6)) {
    const prState = thread?.pr?.ref === ref && thread?.pr?.state ? ` (${String(thread.pr.state).toLowerCase()})` : "";
    const prTitle = thread?.pr?.ref === ref && thread?.pr?.title ? ` ${cleanLine(thread.pr.title, 70)}` : "";
    push(`PR ${ref}${prState}${prTitle}`);
  }
  if (thread?.branch && !["main", "master", "HEAD"].includes(thread.branch)) {
    push(`Branch ${thread.branch}`);
  }
  const tagMatches = `${thread?.title ?? ""} ${thread?.lastAgentText ?? ""}`.match(/\bv\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?\b/g) ?? [];
  for (const tag of [...new Set(tagMatches)].slice(0, 2)) {
    push(`Release ${tag}`);
  }
  return deliverables.slice(0, 8);
}

function firstOwnerPrompt(thread, preservedInitialPrompt = "") {
  const anchor = [thread?.meta?.initialOwnerPrompt, preservedInitialPrompt].find(t => !isTrivialFollowup(t));
  if (anchor) return cleanLine(anchor, 240);
  if (thread?.meta?.ownerHistoryTruncated) return "";
  const convo = Array.isArray(thread?.meta?.conversation) ? thread.meta.conversation : [];
  const firstUser = convo.find((m) => m && ["user", "owner"].includes(String(m.role ?? "").toLowerCase()) && typeof m.text === "string" && !isTrivialFollowup(m.text));
  if (firstUser) return cleanLine(firstUser.text, 240);
  if (!isTrivialFollowup(thread?.lastUserText)) return cleanLine(thread.lastUserText, 240);
  if (!isTrivialFollowup(thread?.lastOwnerText)) return cleanLine(thread.lastOwnerText, 240);
  return "";
}

function lastAssistantTakeaway(thread) {
  const convo = Array.isArray(thread?.meta?.conversation) ? thread.meta.conversation : [];
  for (let i = convo.length - 1; i >= 0; i -= 1) {
    const m = convo[i];
    if (m && ["assistant", "agent"].includes(String(m.role ?? "").toLowerCase()) && typeof m.text === "string" && m.text.trim()) {
      return cleanLine(m.text, 260);
    }
  }
  if (thread?.lastAgentText) return cleanLine(thread.lastAgentText, 260);
  if (thread?.lastAgentFull) return cleanLine(thread.lastAgentFull.slice(-600), 260);
  return "";
}

// Deterministic, fast, secret-redacted per-session audit card summarizing
// job-to-be-done, goal, task types, current status, outcome, and deliverables.
export function auditSessionRecord(thread, { cards = [], activeWork = [], transcriptExcerpt = "", preservedInitialPrompt = "" } = {}) {
  const key = String(thread?.key ?? "").trim();
  const title = cleanLine(thread?.title || thread?.workspace || key, 180);
  const matchingCards = (cards ?? []).filter(
    (c) => c && c.kind !== "preference" && (c.threadKey === key || c.threadKeys?.includes?.(key))
  );
  const matchingWork = (activeWork ?? []).filter(
    (w) => w && (w.owner?.threadKey === key || w.threadKey === key || w.threadKeys?.includes?.(key))
  );
  const status = normalizeLifecycleStatus(thread);
  const prTitle = cleanLine(thread?.pr?.title || matchingCards.find((c) => c.prContext?.title)?.prContext?.title || "", 180);
  const activeGoal = cleanLine(matchingWork[0]?.goal || matchingWork[0]?.title || "", 220);
  const ownerAsk = firstOwnerPrompt(thread, preservedInitialPrompt);
  const assistantSummary = cleanLine(
    matchingCards[0]?.agentSummary || matchingCards[0]?.summary || lastAssistantTakeaway(thread),
    280
  );

  const jobToBeDone = ownerAsk || activeGoal || prTitle || title;
  const goal = activeGoal || prTitle || title;
  const deliverables = extractDeliverables(thread, { cards: matchingCards, transcriptExcerpt });
  const taskTypes = inferTaskTypes([
    title,
    jobToBeDone,
    goal,
    thread?.branch,
    prTitle,
    assistantSummary
  ]);

  let outcome = "";
  if (thread?.pr?.state && String(thread.pr.state).toUpperCase() === "MERGED") {
    outcome = `Merged ${thread.pr.ref}${prTitle ? ` (${prTitle})` : ""}`;
  } else if (status === "ready_to_merge") {
    outcome = matchingCards[0]?.headline
      ? cleanLine(matchingCards[0].headline, 220)
      : `Ready for review/merge${thread?.pr?.ref ? ` (${thread.pr.ref})` : ""}`;
  } else if (status === "needs_human" && matchingCards[0]?.headline) {
    outcome = cleanLine(`Waiting on owner: ${matchingCards[0].headline}`, 240);
  } else if (assistantSummary) {
    outcome = assistantSummary;
  } else if (status === "running") {
    outcome = "Actively running";
  } else if (status === "archived" || status === "done") {
    outcome = "Completed / archived";
  } else {
    outcome = "Idle";
  }

  const prRefs = [...new Set([
    thread?.pr?.ref,
    ...(Array.isArray(thread?.prRefs) ? thread.prRefs : []),
    ...matchingCards.map((c) => c?.prRef ?? c?.prContext?.ref).filter(Boolean),
    ...extractPrRefsFromText(transcriptExcerpt.slice(-4000))
  ].filter(Boolean))].slice(0, 10);

  const repo = thread?.repo ?? matchingCards[0]?.repo ?? (prRefs[0]?.includes("#") ? prRefs[0].split("#")[0] : null);
  const workspace = thread?.workspace ?? matchingCards[0]?.workspace ?? null;
  const branch = thread?.branch ?? matchingCards[0]?.branch ?? null;
  const provider = thread?.meta?.provider ?? thread?.provider ?? thread?.kind ?? "unknown";
  const kind = thread?.kind ?? (key.includes(":") ? key.split(":")[0] : "unknown");
  const lastActivityAt = thread?.lastActivityAt ?? matchingCards[0]?.noticedAt ?? null;
  const archived = Boolean(thread?.archived || status === "archived");
  const live = Boolean(status === "running" || (isLiveTurnActive(thread?.live) && !archived));

  const descParts = [
    `Title: ${title}`,
    jobToBeDone && jobToBeDone !== title ? `Job: ${jobToBeDone}` : "",
    goal && goal !== title && goal !== jobToBeDone ? `Goal: ${goal}` : "",
    taskTypes.length > 0 ? `Tasks: ${taskTypes.join(", ")}` : "",
    `Status: ${status}`,
    outcome ? `Outcome: ${outcome}` : "",
    deliverables.length > 0 ? `Deliverables: ${deliverables.join("; ")}` : "",
    repo ? `Repo: ${repo}` : "",
    workspace ? `Workspace: ${workspace}` : "",
    branch ? `Branch: ${branch}` : ""
  ].filter(Boolean);
  const description = clampText(redactSecrets(descParts.join(" | ")), 1600);

  const convoText = Array.isArray(thread?.meta?.conversation)
    ? thread.meta.conversation
      .slice(-24)
      .map((m) => (typeof m?.text === "string" ? m.text.trim() : ""))
      .filter(Boolean)
      .join("\n")
    : "";
  const combinedExcerpt = redactSecrets(
    [transcriptExcerpt, convoText, thread?.lastAgentFull || thread?.lastAgentText || "", thread?.lastUserText || thread?.lastOwnerText || ""]
      .filter(Boolean)
      .join("\n")
  ).slice(-MAX_TRANSCRIPT_EXCERPT_CHARS);

  const openChat = thread?.openChat ?? openChatFor(thread) ?? null;
  const aliases = Array.isArray(thread?.meta?.aliases)
    ? [...new Set(thread.meta.aliases.filter((a) => typeof a === "string" && a.trim()).map((a) => a.trim()))].slice(0, 8)
    : [];
  const primaryPrRef = thread?.pr?.ref || prRefs[0] || null;
  const primaryPrState = thread?.pr?.state ? String(thread.pr.state).trim().toUpperCase() : null;
  const initialOwnerPrompt = cleanLine([thread?.meta?.initialOwnerPrompt, preservedInitialPrompt].find(t => !isTrivialFollowup(t)) || "", 240);
  const meta = {
    source: thread?.source ?? thread?.meta?.source ?? kind,
    host: thread?.host ?? thread?.meta?.host ?? null,
    project: thread?.project ?? thread?.meta?.project ?? null,
    serverId: thread?.meta?.serverId ?? null,
    createdBySupervisor: Boolean(thread?.createdBySupervisor || thread?.meta?.createdBySupervisor),
    ...(aliases.length ? { aliases } : {}),
    ...(primaryPrRef ? { prRef: primaryPrRef } : {}),
    ...(primaryPrState ? { prState: primaryPrState } : {}),
    ...(initialOwnerPrompt ? { initialOwnerPrompt } : {}),
    ...(thread?.meta?.conductorWorkspaceId ? { conductorWorkspaceId: thread.meta.conductorWorkspaceId } : {}),
    ...(thread?.meta?.conductorSessionId ? { conductorSessionId: thread.meta.conductorSessionId } : {}),
    ...(thread?.meta?.conductorHost ? { conductorHost: thread.meta.conductorHost } : {}),
    ...(thread?.meta?.originator ? { originator: thread.meta.originator } : {}),
    ...(thread?.meta?.paseoCwd ? { paseoCwd: thread.meta.paseoCwd } : {}),
    ...(thread?.meta?.file ? { file: thread.meta.file } : {}),
    ...(thread?.app ?? thread?.meta?.app ? { app: thread?.app ?? thread?.meta?.app } : {})
  };

  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify({
      title,
      repo,
      workspace,
      branch,
      prRefs,
      status,
      live,
      archived,
      lastActivityAt,
      jobToBeDone,
      goal,
      taskTypes,
      outcome,
      deliverables,
      openChat,
      meta,
      excerptLen: combinedExcerpt.length,
      excerptTail: combinedExcerpt.slice(-240)
    }))
    .digest("hex")
    .slice(0, 24);

  return {
    key,
    fingerprint,
    kind,
    provider,
    title,
    repo,
    workspace,
    branch,
    prRefs,
    prTitle: prTitle || null,
    status,
    live,
    archived,
    lastActivityAt,
    jobToBeDone,
    goal,
    taskTypes,
    outcome,
    deliverables,
    description,
    transcriptExcerpt: combinedExcerpt,
    openChat,
    meta
  };
}

// Extract human-readable user/assistant messages from Claude / Codex / Paseo JSONL
// lines (inspired by Paseo's conversation-search server/messages.ts), preserving
// the initial user prompt even when a long session exceeds MAX_TRANSCRIPT_MESSAGES.
export function extractTranscriptParts(rawText, { isMarkdown = false } = {}) {
  if (!rawText) return { initialUserPrompt: "", messages: [], lastMessage: "", lastAssistantMessage: "" };
  if (isMarkdown) {
    const entries = [];
    const re = /^## (User|Assistant)\s*$/gm;
    const matches = [...String(rawText).matchAll(re)];
    for (let i = 0; i < matches.length; i += 1) {
      const role = matches[i][1].toLowerCase();
      const start = matches[i].index + matches[i][0].length;
      const end = i + 1 < matches.length ? matches[i + 1].index : String(rawText).length;
      const clean = redactSecrets(String(rawText).slice(start, end).trim()).slice(0, 2000);
      if (clean && entries.at(-1)?.text !== clean) entries.push({ role, text: clean });
    }
    const initialUserPrompt = entries.find((e) => e.role === "user" && !isTrivialFollowup(e.text))?.text ?? "";
    const lastAssistantMessage = entries.findLast((e) => e.role === "assistant")?.text ?? "";
    const recent = entries.slice(-MAX_TRANSCRIPT_MESSAGES).map((e) => e.text);
    return { initialUserPrompt, messages: recent, lastMessage: recent.at(-1) ?? "", lastAssistantMessage };
  }
  const entries = [];
  for (const line of String(rawText).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    let content = null;
    let role = null;
    let isClaudeUser = false;
    if (obj.type === "assistant" && obj.message) {
      role = "assistant";
      content = obj.message.content;
    } else if (obj.type === "user" && obj.message) {
      // Match claudeConversation() in src/fleet/conversation.js: skip meta/compact-summary rows.
      if (obj.isMeta || obj.isCompactSummary) continue;
      role = "user";
      isClaudeUser = true;
      content = obj.message.content;
    } else if (obj.type === "response_item" && obj.payload?.type === "message" && obj.payload.role === "assistant") {
      // Match src/fleet/sources/codex.js: response_item user rows carry injected
      // AGENTS.md / environment context, so only event_msg rows count as Codex owner input.
      role = "assistant";
      content = obj.payload.content;
    } else if (obj.type === "event_msg" && ["user_message", "agent_message"].includes(obj.payload?.type ?? "")) {
      // Match codexConversation() & src/fleet/sources/codex.js: async agent_message rows are question cards, not replies.
      if (obj.payload.type === "agent_message" && obj.payload.delivery === "async") continue;
      role = obj.payload.type === "user_message" ? "user" : "assistant";
      content = obj.payload.message;
    } else if (obj.type === "event_msg" && obj.payload?.type === "task_complete" && typeof obj.payload?.last_agent_message === "string") {
      // Match codexConversation() & src/fleet/sources/codex.js: final reply may live on task_complete.
      role = "assistant";
      content = obj.payload.last_agent_message;
    } else if (obj.type === "event_msg" && obj.payload?.type === "item_completed" && obj.payload?.item) {
      if (obj.payload.item.type === "UserMessage") {
        role = "user";
        content = obj.payload.item.content;
      } else if (obj.payload.item.type === "AgentMessage" && obj.payload.item.delivery !== "async") {
        role = "assistant";
        content = obj.payload.item.content;
      }
    }
    let text = "";
    if (typeof content === "string") {
      text = content.trim();
    } else if (Array.isArray(content)) {
      // Match claudeAssistantText() in src/fleet/conversation.js: include owner-visible
      // SendMessage tool_use replies addressed to a uds: session socket (never subagents).
      const relayed = obj.type === "assistant"
        ? content.find(
          (part) => part?.type === "tool_use"
            && part.name === "SendMessage"
            && /^uds:/.test(String(part.input?.to ?? ""))
            && typeof part.input?.message === "string"
        )?.input.message.trim()
        : "";
      const plain = content
        .filter((part) => typeof part?.text === "string" && ["text", "Text", "input_text", "output_text", undefined].includes(part.type))
        .map((part) => part.text.trim())
        .filter(Boolean)
        .join("\n");
      text = relayed || plain;
    }
    if (!text) continue;
    if (role === "user") {
      if (isClaudeUser) {
        if (!isOwnerText(obj, text)) continue;
      } else {
        if (userInputKind(text) !== "owner") continue;
        text = cleanCodexUserText(text);
        if (!text) continue;
      }
    }
    const clean = redactSecrets(text).slice(0, 2000);
    if (entries.at(-1)?.text !== clean) entries.push({ role: role ?? "assistant", text: clean });
  }
  const initialUserPrompt = entries.find((e) => e.role === "user" && !isTrivialFollowup(e.text))?.text ?? "";
  const lastAssistantMessage = entries.findLast((e) => e.role === "assistant")?.text ?? "";
  const recent = entries.slice(-MAX_TRANSCRIPT_MESSAGES).map((e) => e.text);
  return { initialUserPrompt, messages: recent, lastMessage: recent.at(-1) ?? "", lastAssistantMessage };
}

export function extractTranscriptMessages(rawText, options = {}) {
  return extractTranscriptParts(rawText, options).messages;
}

function readBoundedTail(filePath, maxBytes = TRANSCRIPT_WINDOW_BYTES) {
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return { text: "", headText: "", truncated: false, mtimeMs: stat.mtimeMs, size: stat.size };
    if (stat.size <= maxBytes) {
      const full = fs.readFileSync(filePath, "utf8");
      return { text: full, headText: full, truncated: false, mtimeMs: stat.mtimeMs, size: stat.size };
    }
    fd = fs.openSync(filePath, "r");
    // Read head (first 128 KB for initial user prompt/goal) + tail (recent outcome/deliverables).
    const headLen = Math.min(131_072, Math.floor(maxBytes / 4));
    const tailLen = maxBytes - headLen;
    const headBuf = Buffer.alloc(headLen);
    const tailBuf = Buffer.alloc(tailLen);
    const hRead = fs.readSync(fd, headBuf, 0, headLen, 0);
    const tRead = fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, stat.size - tailLen));
    const headStr = headBuf.subarray(0, hRead).toString("utf8");
    const tailStr = tailBuf.subarray(0, tRead).toString("utf8");
    const firstNl = tailStr.indexOf("\n");
    const alignedTail = firstNl >= 0 ? tailStr.slice(firstNl + 1) : tailStr;
    return {
      text: `${headStr}\n${alignedTail}`,
      headText: headStr,
      truncated: true,
      mtimeMs: stat.mtimeMs,
      size: stat.size
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

async function collectLocalTranscriptFilesAsync(homeDir, maxFiles = MAX_LOCAL_FILES_DEFAULT, { isClosed = () => false } = {}) {
  const roots = [
    { dir: path.join(homeDir, ".codex", "sessions"), provider: "codex", archived: false },
    { dir: path.join(homeDir, ".codex", "archived_sessions"), provider: "codex", archived: true },
    { dir: path.join(homeDir, ".claude", "projects"), provider: "claude", archived: false }
  ];
  const files = [];
  let opsSinceYield = 0;
  const maybeYield = async () => {
    opsSinceYield += 1;
    if (opsSinceYield >= 32) {
      opsSinceYield = 0;
      await yieldToEventLoop();
    }
  };
  const walk = async (dirPath, provider, archived, depth = 0) => {
    if (depth > 6 || isClosed()) return;
    let entries;
    try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (isClosed()) return;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        // Match src/fleet/sources/claude.js: only enumerate top-level project transcripts
        // (~/.claude/projects/<slug>/*.jsonl), never nested <session-id>/subagents/*.jsonl workers.
        if (provider === "claude" && (depth >= 1 || entry.name === "subagents")) continue;
        await maybeYield();
        await walk(full, provider, archived, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const match = entry.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
        const sessionId = match ? match[1] : entry.name.slice(0, -6);
        try {
          const st = fs.statSync(full);
          if (st.size > 0) {
            files.push({ filePath: full, sessionId, provider, archived, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch { /* ignore */ }
        await maybeYield();
      }
    }
  };
  for (const r of roots) {
    if (isClosed()) break;
    await walk(r.dir, r.provider, r.archived, 0);
  }
  files.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (Number(a.archived) - Number(b.archived)) || (b.size - a.size));
  const deduped = [];
  const seenIds = new Set();
  for (const f of files) {
    const idKey = `${f.provider}:${f.sessionId}`;
    if (seenIds.has(idKey)) continue;
    seenIds.add(idKey);
    deduped.push(f);
    if (deduped.length >= maxFiles) break;
  }
  return deduped;
}

function extractMatchSnippet(record, terms) {
  const haystacks = [
    record.outcome,
    record.jobToBeDone,
    record.description,
    record.transcriptExcerpt
  ].filter(Boolean);
  for (const source of haystacks) {
    const lower = normalizeText(source);
    let bestIdx = -1;
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx >= 0 && (bestIdx === -1 || idx < bestIdx)) bestIdx = idx;
    }
    if (bestIdx >= 0) {
      const start = Math.max(0, bestIdx - 80);
      const raw = source.slice(start, start + 260).replace(/\s+/g, " ").trim();
      return `${start > 0 ? "…" : ""}${raw}${start + 260 < source.length ? "…" : ""}`;
    }
  }
  return cleanLine(record.outcome || record.jobToBeDone || record.description, 240);
}

export class FleetSessionIndex {
  constructor(options = {}) {
    this.dir = options.dir;
    this.dbPath = path.join(this.dir, "session-index.db");
    this.fallbackPath = path.join(this.dir, "session-index.json");
    this.embedder = options.embedder ?? createEmbedder({
      budgetGuard: options.budgetGuard ?? null,
      forceHash: options.forceHash === true
    });
    this.hashFallback = new HashBagEmbedder();
    this.db = null;
    this.fallback = false;
    this.memoryRows = new Map();
    this.memoryEmbeddings = new Map();
    this.lastLocalScanAt = 0;
    this.remoteEmbedBackoffUntil = 0;
    this.queryEmbedCacheMaxEntries = Math.max(1, Number(options.queryEmbedCacheMaxEntries) || QUERY_EMBED_CACHE_MAX_ENTRIES);
    this.queryEmbedCacheTtlMs = Math.max(1_000, Number(options.queryEmbedCacheTtlMs) || QUERY_EMBED_CACHE_TTL_MS);
    this._queryEmbedCache = new Map();
    this.queryEmbedCacheStats = { hits: 0, misses: 0 };
    this.closed = false;
    ensureDir(this.dir);
    this._initSync();
    this.ready = Promise.resolve();
  }

  _initSync() {
    const sqlite = loadSqliteSync();
    if (!sqlite) {
      this.fallback = true;
      this._loadFallback();
      return;
    }
    try {
      this.db = new sqlite.DatabaseSync(this.dbPath);
      chmodOwnerOnly(this.dbPath);
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          key TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          kind TEXT NOT NULL,
          provider TEXT NOT NULL,
          title TEXT NOT NULL,
          repo TEXT,
          workspace TEXT,
          branch TEXT,
          pr_refs_json TEXT NOT NULL DEFAULT '[]',
          pr_title TEXT,
          status TEXT NOT NULL,
          live INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0,
          last_activity_at TEXT,
          job_to_be_done TEXT NOT NULL DEFAULT '',
          goal TEXT NOT NULL DEFAULT '',
          task_types_json TEXT NOT NULL DEFAULT '[]',
          outcome TEXT NOT NULL DEFAULT '',
          deliverables_json TEXT NOT NULL DEFAULT '[]',
          description TEXT NOT NULL DEFAULT '',
          transcript_excerpt TEXT NOT NULL DEFAULT '',
          transcript_path TEXT,
          transcript_mtime_ms REAL,
          transcript_size INTEGER,
          open_chat_json TEXT,
          meta_json TEXT NOT NULL DEFAULT '{}',
          indexed_at TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
          key UNINDEXED,
          title,
          job_to_be_done,
          goal,
          task_types,
          outcome,
          deliverables,
          repo,
          workspace,
          branch,
          pr_refs,
          description,
          transcript_excerpt,
          tokenize='porter unicode61'
        );
        CREATE TABLE IF NOT EXISTS session_embeddings (
          key TEXT PRIMARY KEY,
          embedder_name TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          vector_json TEXT NOT NULL,
          vector_blob BLOB,
          updated_at TEXT NOT NULL
        );
      `);
      // Safe migration for existing session-index.db files created before vector_blob.
      try {
        const cols = this.db.prepare(`PRAGMA table_info(session_embeddings)`).all();
        if (!cols.some((c) => c.name === "vector_blob")) {
          this.db.exec(`ALTER TABLE session_embeddings ADD COLUMN vector_blob BLOB`);
        }
      } catch { /* non-fatal; falls back to vector_json */ }
    } catch {
      this.db = null;
      this.fallback = true;
      this._loadFallback();
    }
  }

  _loadFallback() {
    const snap = readJsonFile(this.fallbackPath, { rows: [], embeddings: [] });
    for (const r of snap.rows ?? []) if (r?.key) this.memoryRows.set(r.key, r);
    for (const e of snap.embeddings ?? []) if (e?.key) this.memoryEmbeddings.set(e.key, e);
  }

  _persistFallback() {
    writeJsonAtomic(this.fallbackPath, {
      version: 1,
      updatedAt: nowIso(),
      rows: [...this.memoryRows.values()],
      embeddings: [...this.memoryEmbeddings.values()]
    }, 0o600);
  }

  close() {
    this.closed = true;
    this._queryEmbedCache.clear();
    this._searchCorpusCache = null;
    if (this.db) {
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
    }
  }

  _getCachedQueryEmbedding(embedderId, cleanQuery) {
    const key = `${embedderId}::${cleanQuery.toLowerCase()}`;
    const entry = this._queryEmbedCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > this.queryEmbedCacheTtlMs) {
      this._queryEmbedCache.delete(key);
      return null;
    }
    this._queryEmbedCache.delete(key);
    this._queryEmbedCache.set(key, entry);
    this.queryEmbedCacheStats.hits += 1;
    return entry.vector;
  }

  _setCachedQueryEmbedding(embedderId, cleanQuery, vector) {
    if (!Array.isArray(vector) || vector.length === 0) return;
    const key = `${embedderId}::${cleanQuery.toLowerCase()}`;
    if (this._queryEmbedCache.has(key)) this._queryEmbedCache.delete(key);
    this._queryEmbedCache.set(key, { vector, at: Date.now() });
    while (this._queryEmbedCache.size > this.queryEmbedCacheMaxEntries) {
      const oldestKey = this._queryEmbedCache.keys().next().value;
      if (oldestKey === undefined) break;
      this._queryEmbedCache.delete(oldestKey);
    }
  }

  _rowFromDb(row) {
    if (!row) return null;
    const parseJson = (raw, fallback) => {
      try { return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
    };
    return {
      key: row.key,
      fingerprint: row.fingerprint,
      kind: row.kind,
      provider: row.provider,
      title: row.title,
      repo: row.repo ?? null,
      workspace: row.workspace ?? null,
      branch: row.branch ?? null,
      prRefs: parseJson(row.pr_refs_json, []),
      prTitle: row.pr_title ?? null,
      status: row.status,
      live: Boolean(row.live),
      archived: Boolean(row.archived),
      lastActivityAt: row.last_activity_at ?? null,
      jobToBeDone: row.job_to_be_done ?? "",
      goal: row.goal ?? "",
      taskTypes: parseJson(row.task_types_json, []),
      outcome: row.outcome ?? "",
      deliverables: parseJson(row.deliverables_json, []),
      description: row.description ?? "",
      transcriptExcerpt: row.transcript_excerpt ?? "",
      transcriptPath: row.transcript_path ?? null,
      transcriptMtimeMs: row.transcript_mtime_ms ?? null,
      transcriptSize: row.transcript_size ?? null,
      openChat: parseJson(row.open_chat_json, null),
      meta: parseJson(row.meta_json, {}),
      indexedAt: row.indexed_at ?? null
    };
  }

  // What searchHybrid reads on every call in SQLite mode: every session row
  // (parsed, without its transcript excerpt) and every stored embedding
  // (its vector parsed). A scan searches a dozen times or more, and each
  // search parsed all of them again (thousands of rows and vectors). Kept
  // until the database changes: total_changes() counts this connection's
  // writes, PRAGMA data_version moves when another connection commits; when
  // either cannot be read the corpus is read afresh. Shared and read-only.
  // The vectors and content hashes are parsed once for both views (with and
  // without archived sessions), and a row parsed for one view is the same
  // object in the other: one copy in memory, whichever view is read first.
  _searchCorpus(includeArchived) {
    let version = null;
    try {
      const own = this.db.prepare("SELECT total_changes() AS n").get()?.n;
      const other = this.db.prepare("PRAGMA data_version").get()?.data_version;
      if (own !== undefined && other !== undefined) version = `${own}:${other}`;
    } catch { version = null; }
    let shared = this._searchCorpusCache;
    if (!(version !== null && shared && shared.db === this.db && shared.version === version)) {
      shared = { db: this.db, version, views: new Map(), embeddings: null, contentHashes: new Map() };
      this._searchCorpusCache = version !== null ? shared : null;
    }
    const cacheKey = includeArchived ? "all" : "unarchived";
    const kept = shared.views.get(cacheKey);
    if (kept) return kept;
    const rowsByKey = new Map();
    const otherView = shared.views.get(includeArchived ? "unarchived" : "all");
    if (!includeArchived && otherView) {
      // archived is 0 or 1 (setArchived, upsert): the rows WHERE archived = 0
      // are the unarchived ones of the full view, in the same (rowid) order.
      for (const [key, parsed] of otherView.rowsByKey) if (!parsed.archived) rowsByKey.set(key, parsed);
    } else {
      // Omit transcript_excerpt during full metadata scan so multi-hundred-MB
      // session-index.db files don't deserialize every transcript into memory;
      // excerpts are loaded on demand only for matched candidateKeys.
      const metaRows = this.db.prepare(`
        SELECT
          key, fingerprint, kind, provider, title, repo, workspace, branch,
          pr_refs_json, pr_title, status, live, archived, last_activity_at,
          job_to_be_done, goal, task_types_json, outcome, deliverables_json,
          description, transcript_path, transcript_mtime_ms, transcript_size,
          open_chat_json, meta_json, indexed_at
        FROM sessions
        ${includeArchived ? "" : "WHERE archived = 0"}
      `).all();
      for (const row of metaRows) {
        // A row the other view parsed from the same database is the same.
        const parsed = otherView?.rowsByKey.get(row.key) ?? this._rowFromDb(row);
        if (!includeArchived && parsed.archived) continue;
        rowsByKey.set(parsed.key, parsed);
      }
    }
    if (!shared.embeddings) {
      const embeddings = [];
      for (const row of this.db.prepare(`SELECT key, embedder_name, content_hash, vector_json, vector_blob FROM session_embeddings`).all()) {
        // Prefer zero-copy Float32Array binary BLOB when present; fall back to JSON for legacy rows.
        let vector = null;
        if (row.vector_blob && row.vector_blob.byteLength > 0 && row.vector_blob.byteLength % 4 === 0) {
          const view = row.vector_blob;
          const aligned = (view.byteOffset % 4 === 0)
            ? new Float32Array(view.buffer, view.byteOffset, view.byteLength / 4)
            : new Float32Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
          vector = aligned;
        } else {
          try { vector = row.vector_json ? JSON.parse(row.vector_json) : null; } catch { vector = null; }
        }
        embeddings.push({ key: row.key, embedder_name: row.embedder_name, content_hash: row.content_hash, vector });
      }
      shared.embeddings = embeddings;
    }
    const { contentHashes } = shared;
    const corpus = {
      db: this.db,
      version,
      rowsByKey,
      embeddings: shared.embeddings,
      contentHashOf: (rec) => {
        let hash = contentHashes.get(rec.key);
        if (hash === undefined) {
          hash = descriptionContentHash(rec.description || rec.title);
          contentHashes.set(rec.key, hash);
        }
        return hash;
      }
    };
    if (version !== null) shared.views.set(cacheKey, corpus);
    return corpus;
  }

  setArchived(key, archived) {
    if (!key || this.closed) return false;
    const isArchived = Boolean(archived);
    const nowIso = new Date().toISOString();
    if (this.fallback || !this.db) {
      const existing = this.memoryRows.get(key);
      if (!existing) return false;
      const meta = { ...(existing.meta ?? {}) };
      if (isArchived && existing.status && existing.status !== "archived") {
        meta.unarchivedStatus = existing.status;
      }
      const nextStatus = isArchived ? "archived" : (meta.unarchivedStatus || (existing.status === "archived" ? "idle" : existing.status) || "idle");
      if (!isArchived) delete meta.unarchivedStatus;
      this.memoryRows.set(key, {
        ...existing,
        archived: isArchived,
        status: nextStatus,
        live: isArchived ? false : existing.live,
        meta,
        indexedAt: nowIso
      });
      this._persistFallback();
      return true;
    }
    const row = this.db.prepare(`SELECT status, live, meta_json FROM sessions WHERE key = ?`).get(key);
    if (!row) return false;
    let meta = {};
    try { meta = JSON.parse(row.meta_json || "{}") || {}; } catch { meta = {}; }
    if (isArchived && row.status && row.status !== "archived") {
      meta.unarchivedStatus = row.status;
    }
    const nextStatus = isArchived ? "archived" : (meta.unarchivedStatus || (row.status === "archived" ? "idle" : row.status) || "idle");
    if (!isArchived) delete meta.unarchivedStatus;
    const nextLive = isArchived ? 0 : Number(row.live ?? 0);
    this.db.prepare(`
      UPDATE sessions
      SET archived = ?, status = ?, live = ?, meta_json = ?, indexed_at = ?
      WHERE key = ?
    `).run(isArchived ? 1 : 0, nextStatus, nextLive, JSON.stringify(meta), nowIso, key);
    this._syncSearchCorpusVersionAfterArchive(key, isArchived, nextStatus, nextLive, meta, nowIso);
    return true;
  }

  _syncSearchCorpusVersionAfterArchive(key, isArchived, nextStatus, nextLive, meta, nowIso) {
    const shared = this._searchCorpusCache;
    if (!shared || shared.db !== this.db) return;
    try {
      const own = this.db.prepare("SELECT total_changes() AS n").get()?.n;
      const other = this.db.prepare("PRAGMA data_version").get()?.data_version;
      if (own === undefined || other === undefined) {
        this._searchCorpusCache = null;
        return;
      }
      const allView = shared.views.get("all");
      const unarchivedView = shared.views.get("unarchived");
      const existing = allView?.rowsByKey.get(key) ?? unarchivedView?.rowsByKey.get(key);
      if (existing) {
        const updated = { ...existing, archived: isArchived, status: nextStatus, live: Boolean(nextLive), meta, indexedAt: nowIso };
        if (allView) allView.rowsByKey.set(key, updated);
        if (unarchivedView) {
          if (isArchived) unarchivedView.rowsByKey.delete(key);
          else unarchivedView.rowsByKey.set(key, updated);
        }
        shared.version = `${own}:${other}`;
      } else if (!isArchived && unarchivedView) {
        // Unarchiving a row not yet in the cached unarchived view: invalidate so the next query reloads it from SQLite.
        this._searchCorpusCache = null;
      } else {
        shared.version = `${own}:${other}`;
      }
    } catch {
      this._searchCorpusCache = null;
    }
  }

  _syncSearchCorpusAfterUpsert(record, { finalPath, finalMtime, finalSize, ts }) {
    const shared = this._searchCorpusCache;
    if (!shared || shared.db !== this.db) return;
    try {
      const own = this.db.prepare("SELECT total_changes() AS n").get()?.n;
      const other = this.db.prepare("PRAGMA data_version").get()?.data_version;
      if (own === undefined || other === undefined) {
        this._searchCorpusCache = null;
        return;
      }
      const parsed = {
        key: record.key,
        fingerprint: record.fingerprint,
        kind: record.kind,
        provider: record.provider,
        title: record.title,
        repo: record.repo ?? "",
        workspace: record.workspace ?? "",
        branch: record.branch ?? "",
        prRefs: record.prRefs ?? [],
        prTitle: record.prTitle ?? null,
        status: record.status,
        live: Boolean(record.live),
        archived: Boolean(record.archived),
        lastActivityAt: record.lastActivityAt ?? null,
        jobToBeDone: record.jobToBeDone ?? "",
        goal: record.goal ?? "",
        taskTypes: record.taskTypes ?? [],
        outcome: record.outcome ?? "",
        deliverables: record.deliverables ?? [],
        description: record.description ?? "",
        transcriptPath: finalPath ?? null,
        transcriptMtimeMs: finalMtime ?? null,
        transcriptSize: finalSize ?? null,
        openChat: record.openChat ?? null,
        meta: record.meta ?? {},
        indexedAt: ts
      };
      const allView = shared.views.get("all");
      const unarchivedView = shared.views.get("unarchived");
      if (allView) allView.rowsByKey.set(parsed.key, parsed);
      if (unarchivedView) {
        if (parsed.archived) unarchivedView.rowsByKey.delete(parsed.key);
        else unarchivedView.rowsByKey.set(parsed.key, parsed);
      }
      shared.contentHashes.delete(parsed.key);
      shared.version = `${own}:${other}`;
    } catch {
      this._searchCorpusCache = null;
    }
  }

  _evictSearchCorpusKey(key) {
    const shared = this._searchCorpusCache;
    if (!shared || shared.db !== this.db) return;
    try {
      const own = this.db.prepare("SELECT total_changes() AS n").get()?.n;
      const other = this.db.prepare("PRAGMA data_version").get()?.data_version;
      if (own === undefined || other === undefined) {
        this._searchCorpusCache = null;
        return;
      }
      for (const view of shared.views.values()) view.rowsByKey.delete(key);
      if (Array.isArray(shared.embeddings)) {
        shared.embeddings = shared.embeddings.filter((e) => e.key !== key);
        for (const view of shared.views.values()) view.embeddings = shared.embeddings;
      }
      shared.contentHashes.delete(key);
      shared.version = `${own}:${other}`;
    } catch {
      this._searchCorpusCache = null;
    }
  }

  async stats() {
    await this.ready;
    const embedder = embedderIdentity(this.embedder ?? this.hashFallback);
    if (this.closed) return { total: 0, embedded: 0, withTranscript: 0, embedder, backend: "closed" };
    if (this.fallback || !this.db) {
      const rows = [...this.memoryRows.values()];
      return {
        total: rows.length,
        embedded: this.memoryEmbeddings.size,
        withTranscript: rows.filter((r) => r.transcriptExcerpt?.length > 0).length,
        lastLocalScanAt: this.lastLocalScanAt ? new Date(this.lastLocalScanAt).toISOString() : null,
        embedder,
        backend: "json"
      };
    }
    const row = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN length(transcript_excerpt) > 0 THEN 1 ELSE 0 END) AS with_transcript,
        MAX(indexed_at) AS last_indexed_at
      FROM sessions
    `).get();
    const emb = this.db.prepare(`SELECT COUNT(*) AS embedded FROM session_embeddings`).get();
    return {
      total: Number(row?.total ?? 0),
      embedded: Number(emb?.embedded ?? 0),
      withTranscript: Number(row?.with_transcript ?? 0),
      lastIndexedAt: row?.last_indexed_at ?? null,
      lastLocalScanAt: this.lastLocalScanAt ? new Date(this.lastLocalScanAt).toISOString() : null,
      embedder,
      backend: "sqlite"
    };
  }

  getSessionSync(key) {
    if (!key || this.closed) return null;
    if (this.fallback || !this.db) return this.memoryRows.get(key) ?? null;
    return this._rowFromDb(this.db.prepare(`SELECT * FROM sessions WHERE key = ?`).get(key));
  }

  listSessionsSync({ includeArchived = false } = {}) {
    if (this.closed) return [];
    if (this.fallback || !this.db) {
      return [...this.memoryRows.values()].filter((row) => row && (includeArchived || !row.archived));
    }
    const sql = includeArchived
      ? `SELECT * FROM sessions`
      : `SELECT * FROM sessions WHERE archived = 0`;
    return this.db.prepare(sql).all().map((row) => this._rowFromDb(row)).filter(Boolean);
  }

  // What the Analytics report reads of each session active since a time: no
  // transcript or description text (most of the database), except to check the
  // references of a session that names several PRs.
  sessionFactsSince(sinceIso, sourceOf = () => null) {
    if (this.closed) return [];
    const facts = (row) => ({ key: row.key, kind: row.kind, provider: row.provider, title: row.title, repo: row.repo, workspace: row.workspace,
      status: row.status, archived: row.archived, lastActivityAt: row.lastActivityAt, openChat: row.openChat, meta: row.meta ?? {},
      prRefs: indexedPrEvidence(row, sourceOf(row.key)).refs });
    if (this.fallback || !this.db) return [...this.memoryRows.values()].filter((row) => row?.lastActivityAt >= sinceIso).map(facts);
    return this.db.prepare(`SELECT key, kind, provider, title, repo, workspace, status, archived, last_activity_at, open_chat_json, meta_json, pr_refs_json, transcript_path,
      CASE WHEN pr_refs_json LIKE '%,%' THEN transcript_excerpt END AS transcript_excerpt FROM sessions WHERE last_activity_at >= ?`).all(sinceIso).map((row) => facts(this._rowFromDb(row)));
  }

  async getSession(key) {
    await this.ready;
    return this.getSessionSync(key);
  }

  _mergeTranscriptExcerpt(prevExcerpt, nextExcerpt, { fromDisk = false } = {}) {
    const prev = String(prevExcerpt ?? "");
    const next = String(nextExcerpt ?? "");
    if (fromDisk) return next || prev;
    if (!prev) return next;
    if (!next) return prev;
    if (prev.includes(next)) return prev;
    if (next.includes(prev)) return next;
    // Preserve deep disk-derived transcript content while appending fresh live updates.
    return `${prev}\n${next}`.slice(-MAX_TRANSCRIPT_EXCERPT_CHARS);
  }

  _upsertRowSync(record, { transcriptPath = null, transcriptMtimeMs = null, transcriptSize = null } = {}) {
    const ts = nowIso();
    const fromDisk = Boolean(transcriptPath);
    if (this.fallback || !this.db) {
      const prev = this.memoryRows.get(record.key);
      const mergedExcerpt = this._mergeTranscriptExcerpt(prev?.transcriptExcerpt, record.transcriptExcerpt, { fromDisk });
      if (prev && prev.fingerprint === record.fingerprint
          && mergedExcerpt === (prev.transcriptExcerpt ?? "")
          && (!transcriptPath || (prev.transcriptPath === transcriptPath && prev.transcriptMtimeMs === transcriptMtimeMs && prev.transcriptSize === transcriptSize))) {
        return false;
      }
      this.memoryRows.set(record.key, {
        ...record,
        transcriptExcerpt: mergedExcerpt,
        transcriptPath: transcriptPath ?? prev?.transcriptPath ?? null,
        transcriptMtimeMs: transcriptMtimeMs ?? prev?.transcriptMtimeMs ?? null,
        transcriptSize: transcriptSize ?? prev?.transcriptSize ?? null,
        indexedAt: ts
      });
      return true;
    }
    const prev = this.db.prepare(`SELECT fingerprint, transcript_path, transcript_mtime_ms, transcript_size, transcript_excerpt FROM sessions WHERE key = ?`).get(record.key);
    const finalExcerpt = this._mergeTranscriptExcerpt(prev?.transcript_excerpt, record.transcriptExcerpt, { fromDisk });
    if (prev && prev.fingerprint === record.fingerprint
        && finalExcerpt === prev.transcript_excerpt
        && (!transcriptPath || (prev.transcript_path === transcriptPath && prev.transcript_mtime_ms === transcriptMtimeMs && prev.transcript_size === transcriptSize))) {
      return false;
    }
    const finalPath = transcriptPath ?? prev?.transcript_path ?? null;
    const finalMtime = transcriptMtimeMs ?? prev?.transcript_mtime_ms ?? null;
    const finalSize = transcriptSize ?? prev?.transcript_size ?? null;

    this.db.prepare(`
      INSERT INTO sessions (
        key, fingerprint, kind, provider, title, repo, workspace, branch,
        pr_refs_json, pr_title, status, live, archived, last_activity_at,
        job_to_be_done, goal, task_types_json, outcome, deliverables_json,
        description, transcript_excerpt, transcript_path, transcript_mtime_ms,
        transcript_size, open_chat_json, meta_json, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        fingerprint = excluded.fingerprint,
        kind = excluded.kind,
        provider = excluded.provider,
        title = excluded.title,
        repo = excluded.repo,
        workspace = excluded.workspace,
        branch = excluded.branch,
        pr_refs_json = excluded.pr_refs_json,
        pr_title = excluded.pr_title,
        status = excluded.status,
        live = excluded.live,
        archived = excluded.archived,
        last_activity_at = excluded.last_activity_at,
        job_to_be_done = excluded.job_to_be_done,
        goal = excluded.goal,
        task_types_json = excluded.task_types_json,
        outcome = excluded.outcome,
        deliverables_json = excluded.deliverables_json,
        description = excluded.description,
        transcript_excerpt = excluded.transcript_excerpt,
        transcript_path = excluded.transcript_path,
        transcript_mtime_ms = excluded.transcript_mtime_ms,
        transcript_size = excluded.transcript_size,
        open_chat_json = excluded.open_chat_json,
        meta_json = excluded.meta_json,
        indexed_at = excluded.indexed_at
    `).run(
      record.key,
      record.fingerprint,
      record.kind,
      record.provider,
      record.title,
      record.repo,
      record.workspace,
      record.branch,
      JSON.stringify(record.prRefs ?? []),
      record.prTitle ?? null,
      record.status,
      record.live ? 1 : 0,
      record.archived ? 1 : 0,
      record.lastActivityAt ?? null,
      record.jobToBeDone,
      record.goal,
      JSON.stringify(record.taskTypes ?? []),
      record.outcome,
      JSON.stringify(record.deliverables ?? []),
      record.description,
      finalExcerpt,
      finalPath,
      finalMtime,
      finalSize,
      record.openChat ? JSON.stringify(record.openChat) : null,
      JSON.stringify(record.meta ?? {}),
      ts
    );

    this.db.prepare(`DELETE FROM sessions_fts WHERE key = ?`).run(record.key);
    this.db.prepare(`
      INSERT INTO sessions_fts (
        key, title, job_to_be_done, goal, task_types, outcome, deliverables,
        repo, workspace, branch, pr_refs, description, transcript_excerpt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.key,
      record.title,
      record.jobToBeDone,
      record.goal,
      (record.taskTypes ?? []).join(" "),
      record.outcome,
      (record.deliverables ?? []).join(" "),
      record.repo ?? "",
      record.workspace ?? "",
      record.branch ?? "",
      (record.prRefs ?? []).join(" "),
      record.description,
      finalExcerpt
    );
    this._syncSearchCorpusAfterUpsert(record, { finalPath, finalMtime, finalSize, ts });
    return true;
  }

  async _ensureEmbeddings(records, { embedBudget = 40, includePersistedMissing = true, embedTimeoutMs = null } = {}) {
    if (this.closed || embedBudget <= 0) return 0;
    const configuredEmbedder = this.embedder ?? this.hashFallback;
    const isRemote = configuredEmbedder !== this.hashFallback && configuredEmbedder?.name !== "hash";
    const inBackoff = isRemote && Date.now() < this.remoteEmbedBackoffUntil;
    const activeEmbedder = inBackoff ? this.hashFallback : configuredEmbedder;
    const embedderName = embedderIdentity(activeEmbedder);

    const existing = new Map();
    if (this.fallback || !this.db) {
      for (const [k, v] of this.memoryEmbeddings) existing.set(k, v);
    } else {
      for (const row of this.db.prepare(`SELECT key, embedder_name, content_hash FROM session_embeddings`).all()) {
        existing.set(row.key, row);
      }
    }

    const needed = [];
    const queuedKeys = new Set();
    const consider = (key, text) => {
      if (needed.length >= embedBudget || !key || !text || queuedKeys.has(key)) return;
      const hash = descriptionContentHash(text);
      const prev = existing.get(key);
      if (prev && prev.embedder_name === embedderName && prev.content_hash === hash) return;
      queuedKeys.add(key);
      needed.push({ key, text, hash });
    };
    for (const rec of records ?? []) {
      consider(rec.key, rec.description || rec.title);
    }
    // Backfill persisted sessions that were skipped in an earlier budget-capped batch
    // even when their transcript files haven't changed since last scan.
    if (includePersistedMissing && needed.length < embedBudget) {
      if (this.fallback || !this.db) {
        for (const row of this.memoryRows.values()) {
          if (needed.length >= embedBudget) break;
          consider(row.key, row.description || row.title);
        }
      } else {
        const persisted = this.db.prepare(`
          SELECT key, title, description FROM sessions
          ORDER BY COALESCE(last_activity_at, indexed_at) DESC
        `).all();
        for (const row of persisted) {
          if (needed.length >= embedBudget) break;
          consider(row.key, row.description || row.title);
        }
      }
    }
    if (needed.length === 0) return 0;

    let usedEmbedderName = embedderName;
    let vectors = null;
    try {
      vectors = await raceWithTimeout(activeEmbedder.embedMany(needed.map((n) => n.text)), embedTimeoutMs);
    } catch {
      // Never block indexing if remote embeddings fail or time out; enter backoff and fall back to local hash embeddings.
      if (isRemote && !inBackoff) this.remoteEmbedBackoffUntil = Date.now() + REMOTE_EMBED_BACKOFF_MS;
      usedEmbedderName = embedderIdentity(this.hashFallback);
      vectors = await this.hashFallback.embedMany(needed.map((n) => n.text));
    }
    if (!Array.isArray(vectors) || vectors.length !== needed.length || this.closed) return 0;

    const ts = nowIso();
    if (this.fallback || !this.db) {
      for (let i = 0; i < needed.length; i += 1) {
        this.memoryEmbeddings.set(needed[i].key, {
          key: needed[i].key,
          embedder_name: usedEmbedderName,
          content_hash: needed[i].hash,
          vector: vectors[i],
          updated_at: ts
        });
      }
      this._persistFallback();
      return needed.length;
    }

    const stmt = this.db.prepare(`
      INSERT INTO session_embeddings (key, embedder_name, content_hash, vector_json, vector_blob, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        embedder_name = excluded.embedder_name,
        content_hash = excluded.content_hash,
        vector_json = excluded.vector_json,
        vector_blob = excluded.vector_blob,
        updated_at = excluded.updated_at
    `);
    for (let offset = 0; offset < needed.length; offset += INDEX_WRITE_BATCH_SIZE) {
      if (this.closed || !this.db) break;
      const end = Math.min(needed.length, offset + INDEX_WRITE_BATCH_SIZE);
      this.db.exec("BEGIN");
      try {
        for (let i = offset; i < end; i += 1) {
          const f32 = new Float32Array(vectors[i]);
          const blob = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
          // Store compact binary BLOB; leave vector_json empty string for new rows to avoid 4x JSON bloat.
          stmt.run(needed[i].key, usedEmbedderName, needed[i].hash, "", blob, ts);
        }
        this.db.exec("COMMIT");
        // Keep in-memory corpus cache warm incrementally rather than wiping all parsed rows/vectors.
        if (this._searchCorpusCache && this._searchCorpusCache.db === this.db) {
          try {
            const own = this.db.prepare("SELECT total_changes() AS n").get()?.n;
            const other = this.db.prepare("PRAGMA data_version").get()?.data_version;
            if (own !== undefined && other !== undefined) {
              this._searchCorpusCache.version = `${own}:${other}`;
              if (this._searchCorpusCache.embeddings) {
                const embByKey = new Map(this._searchCorpusCache.embeddings.map((e, idx) => [e.key, idx]));
                for (let i = offset; i < end; i += 1) {
                  const rec = {
                    key: needed[i].key,
                    embedder_name: usedEmbedderName,
                    content_hash: needed[i].hash,
                    vector: new Float32Array(vectors[i])
                  };
                  const existingIdx = embByKey.get(rec.key);
                  if (existingIdx !== undefined) this._searchCorpusCache.embeddings[existingIdx] = rec;
                  else this._searchCorpusCache.embeddings.push(rec);
                }
              }
            }
          } catch { /* fallback to full reload */ }
        }
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
      if (end < needed.length) await yieldToEventLoop();
    }
    return needed.length;
  }

  async indexThreads(threadsIterable, { cards = [], activeWork = [], embedBudget = 40 } = {}) {
    await this.ready;
    if (this.closed) return { scanned: 0, updated: 0, embedded: 0 };
    const list = threadsIterable instanceof Map
      ? [...threadsIterable.values()]
      : Array.isArray(threadsIterable)
        ? threadsIterable
        : [...(threadsIterable ?? [])];

    const readRow = (k) => (this.fallback || !this.db
      ? this.memoryRows.get(k)
      : this._rowFromDb(this.db.prepare(`SELECT * FROM sessions WHERE key = ?`).get(k)));
    const records = [];
    for (let i = 0; i < list.length; i += 1) {
      if (this.closed) return { scanned: records.length, updated: 0, embedded: 0 };
      const thread = list[i];
      if (!thread?.key) continue;
      const existing = readRow(thread.key);
      const preservedInitialPrompt = existing?.meta?.initialOwnerPrompt || "";
      const mergedThread = existing?.meta?.aliases?.length && !thread?.meta?.aliases?.length
        ? { ...thread, meta: { ...(thread.meta ?? {}), aliases: existing.meta.aliases } }
        : thread;
      records.push(auditSessionRecord(mergedThread, { cards, activeWork, preservedInitialPrompt }));
      if ((i + 1) % INDEX_WRITE_BATCH_SIZE === 0 && i + 1 < list.length) {
        await yieldToEventLoop();
      }
    }

    let updated = 0;
    if (this.fallback || !this.db) {
      for (let i = 0; i < records.length; i += 1) {
        if (this.closed) break;
        if (this._upsertRowSync(records[i])) updated += 1;
        if ((i + 1) % INDEX_WRITE_BATCH_SIZE === 0 && i + 1 < records.length) {
          await yieldToEventLoop();
        }
      }
      if (updated > 0 && !this.closed) this._persistFallback();
    } else if (records.length > 0) {
      // Chunk SQLite + FTS5 writes into small transactions and yield between
      // batches so large scans never starve /health or HTTP requests.
      for (let offset = 0; offset < records.length; offset += INDEX_WRITE_BATCH_SIZE) {
        if (this.closed || !this.db) break;
        const batch = records.slice(offset, offset + INDEX_WRITE_BATCH_SIZE);
        this.db.exec("BEGIN");
        try {
          for (const rec of batch) {
            if (this._upsertRowSync(rec)) updated += 1;
          }
          this.db.exec("COMMIT");
        } catch (err) {
          try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
          this._searchCorpusCache = null;
          throw err;
        }
        if (offset + INDEX_WRITE_BATCH_SIZE < records.length) {
          await yieldToEventLoop();
        }
      }
    }

    if (this.closed) return { scanned: records.length, updated, embedded: 0 };
    const embedded = await this._ensureEmbeddings(records, { embedBudget });
    return { scanned: records.length, updated, embedded };
  }

  // Paseo-inspired mtime-cached local transcript scanner: indexes ~/.codex/sessions,
  // ~/.codex/archived_sessions, and ~/.claude/projects incrementally without
  // re-reading unchanged files, yielding between files and batching FTS5 writes
  // so Node's event loop stays responsive.
  async refreshLocalTranscripts({ homeDir = os.homedir(), paseoByNativeId = new Map(), maxFiles = MAX_LOCAL_FILES_DEFAULT, force = false, embedBudget = 25 } = {}) {
    await this.ready;
    if (this.closed) return { scanned: 0, updated: 0, skippedCached: 0, embedded: 0 };
    const now = Date.now();
    if (!force && this.lastLocalScanAt && now - this.lastLocalScanAt < LOCAL_SCAN_COOLDOWN_MS) {
      return { scanned: 0, updated: 0, skippedCached: 0, embedded: 0, cached: true };
    }
    const files = await collectLocalTranscriptFilesAsync(homeDir, maxFiles, { isClosed: () => this.closed });
    if (this.closed) return { scanned: 0, updated: 0, skippedCached: 0, embedded: 0 };
    const cachedMeta = new Map();
    const persistedPaseoByNativeKey = new Map();
    if (this.fallback || !this.db) {
      for (const row of this.memoryRows.values()) {
        if (row.transcriptPath) {
          cachedMeta.set(row.transcriptPath, { key: row.key, mtimeMs: row.transcriptMtimeMs, size: row.transcriptSize });
        }
        if (row.key?.startsWith("paseo:")) {
          for (const alias of row.meta?.aliases ?? []) {
            if (typeof alias === "string" && alias.trim()) persistedPaseoByNativeKey.set(alias.trim(), row.key);
          }
        }
      }
    } else {
      for (const row of this.db.prepare(`SELECT key, transcript_path, transcript_mtime_ms, transcript_size, meta_json FROM sessions`).all()) {
        if (row.transcript_path) {
          cachedMeta.set(row.transcript_path, { key: row.key, mtimeMs: row.transcript_mtime_ms, size: row.transcript_size });
        }
        if (row.key?.startsWith("paseo:")) {
          let parsedMeta = {};
          try { parsedMeta = JSON.parse(row.meta_json || "{}"); } catch { parsedMeta = {}; }
          for (const alias of parsedMeta?.aliases ?? []) {
            if (typeof alias === "string" && alias.trim()) persistedPaseoByNativeKey.set(alias.trim(), row.key);
          }
        }
      }
    }

    let updated = 0;
    let skippedCached = 0;
    let fallbackDirty = false;
    const touchedRecords = [];
    const deleteObsoleteKeySync = (oldKey) => {
      if (!oldKey) return;
      if (this.fallback || !this.db) {
        this.memoryRows.delete(oldKey);
        this.memoryEmbeddings.delete(oldKey);
        fallbackDirty = true;
      } else {
        this.db.prepare(`DELETE FROM sessions WHERE key = ?`).run(oldKey);
        this.db.prepare(`DELETE FROM sessions_fts WHERE key = ?`).run(oldKey);
        this.db.prepare(`DELETE FROM session_embeddings WHERE key = ?`).run(oldKey);
        this._evictSearchCorpusKey(oldKey);
      }
    };
    const writeRecord = (rec, fileMeta, obsoleteKeys = []) => {
      for (const oldKey of obsoleteKeys) {
        if (oldKey && oldKey !== rec.key) deleteObsoleteKeySync(oldKey);
      }
      if (this._upsertRowSync(rec, fileMeta)) {
        updated += 1;
        fallbackDirty = true;
      }
      touchedRecords.push(rec);
    };
    const flushBatch = async (batch) => {
      if (!batch.length || this.closed) return;
      if (this.fallback || !this.db) {
        for (const item of batch) writeRecord(item.record, item.fileMeta, item.obsoleteKeys);
      } else {
        this.db.exec("BEGIN");
        try {
          for (const item of batch) writeRecord(item.record, item.fileMeta, item.obsoleteKeys);
          this.db.exec("COMMIT");
        } catch (err) {
          try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
          this._searchCorpusCache = null;
          throw err;
        }
      }
      batch.length = 0;
      await yieldToEventLoop();
    };

    const readRow = (k) => (this.fallback || !this.db
      ? this.memoryRows.get(k)
      : this._rowFromDb(this.db.prepare(`SELECT * FROM sessions WHERE key = ?`).get(k)));

    // Deduplicate local transcripts by resolved owning key (e.g. a migrated Paseo
    // session exposing both migration.sourceId and persistence.sessionId). Because
    // `files` is already sorted newest-first (non-archived before archived), the
    // first file per resolved key is the canonical current transcript; sibling
    // aliases contribute only their alias keys / obsolete native row cleanup so an
    // older migrated transcript can never overwrite the current outcome or cause
    // consecutive scans to alternate.
    const groupsByKey = new Map();
    for (const file of files) {
      const linked = paseoByNativeId.get(file.sessionId) ?? null;
      const nativeKey = `${file.provider}:${file.sessionId}`;
      const prev = cachedMeta.get(file.filePath);
      const preservedPaseoKey = !linked
        ? ((prev?.key && prev.key.startsWith("paseo:")) ? prev.key : (persistedPaseoByNativeKey.get(nativeKey) ?? null))
        : null;
      const key = linked ? `paseo:${linked.serverId}.${linked.id}` : (preservedPaseoKey || nativeKey);
      const existingGroup = groupsByKey.get(key);
      if (!existingGroup) {
        groupsByKey.set(key, {
          key,
          primary: { file, linked, nativeKey, prev, preservedPaseoKey },
          siblingNativeKeys: [nativeKey],
          siblingPrevKeys: prev?.key && prev.key !== key ? [prev.key] : []
        });
      } else {
        if (!existingGroup.siblingNativeKeys.includes(nativeKey)) existingGroup.siblingNativeKeys.push(nativeKey);
        if (prev?.key && prev.key !== key && !existingGroup.siblingPrevKeys.includes(prev.key)) {
          existingGroup.siblingPrevKeys.push(prev.key);
        }
      }
    }

    const pendingWrites = [];
    let skippedSinceYield = 0;
    for (const group of groupsByKey.values()) {
      if (this.closed) break;
      const { key, siblingNativeKeys, siblingPrevKeys } = group;
      const { file, linked, nativeKey, prev, preservedPaseoKey } = group.primary;
      const prevRow = readRow(key);
      const siblingOldRows = [...new Set([...siblingPrevKeys, ...(linked ? siblingNativeKeys : [])])]
        .filter((k) => k && k !== key)
        .map((k) => readRow(k))
        .filter(Boolean);
      const existingAliases = new Set(Array.isArray(prevRow?.meta?.aliases) ? prevRow.meta.aliases : []);
      const missingAlias = siblingNativeKeys.some((ak) => !existingAliases.has(ak));
      if (
        prev
        && prev.key === key
        && prev.mtimeMs === file.mtimeMs
        && prev.size === file.size
        && siblingOldRows.length === 0
        && !missingAlias
      ) {
        skippedCached += 1;
        skippedSinceYield += 1;
        if (skippedSinceYield >= INDEX_WRITE_BATCH_SIZE * 2) {
          skippedSinceYield = 0;
          await yieldToEventLoop();
        }
        continue;
      }
      const sample = readBoundedTail(file.filePath);
      if (!sample?.text) {
        await yieldToEventLoop();
        continue;
      }
      const { initialUserPrompt, messages, lastAssistantMessage } = extractTranscriptParts(sample.text);
      if (messages.length === 0 && !initialUserPrompt) continue;
      const oldRow = siblingOldRows[0] ?? null;
      const existingInitialPrompt = [prevRow?.meta?.initialOwnerPrompt, oldRow?.meta?.initialOwnerPrompt].find(t => !isTrivialFollowup(t)) || "";
      const headUserPrompt = sample.truncated && sample.headText
        ? extractTranscriptParts(sample.headText).initialUserPrompt
        : "";
      const firstMsg = (sample.truncated
        ? (headUserPrompt || existingInitialPrompt)
        : (initialUserPrompt || existingInitialPrompt)) || "";
      const lastAgentMsg = lastAssistantMessage || "";
      const recentJoined = messages.join("\n");
      let excerpt;
      if (firstMsg && !recentJoined.includes(firstMsg)) {
        const tailBudget = Math.max(1000, MAX_TRANSCRIPT_EXCERPT_CHARS - firstMsg.length - 1);
        excerpt = `${firstMsg}\n${recentJoined.slice(-tailBudget)}`.slice(0, MAX_TRANSCRIPT_EXCERPT_CHARS);
      } else {
        excerpt = recentJoined.slice(-MAX_TRANSCRIPT_EXCERPT_CHARS);
      }
      const prRefs = extractPrRefsFromText(sample.text);
      const obsoleteKeys = [...new Set([
        ...siblingPrevKeys,
        ...siblingOldRows.map((r) => r.key)
      ])].filter((k) => k && k !== key);
      const prevPrRef = prevRow?.meta?.prRef || oldRow?.meta?.prRef || prevRow?.prRefs?.[0] || oldRow?.prRefs?.[0] || null;
      const prevPrTitle = prevRow?.prTitle || oldRow?.prTitle || null;
      const inferPrState = (row) => {
        if (row?.meta?.prState) return String(row.meta.prState).trim().toUpperCase();
        if (/^Merged\s+\S+#\d+/i.test(row?.outcome ?? "") || (row?.deliverables ?? []).some((d) => /\(merged\)/i.test(d))) {
          return "MERGED";
        }
        return null;
      };
      const prevPrState = inferPrState(prevRow) || inferPrState(oldRow) || null;
      const mergedPrRefs = [...new Set([
        ...(prevPrState === "MERGED" && prevPrRef ? [prevPrRef] : []),
        ...prRefs,
        ...(prevRow?.prRefs ?? []),
        ...siblingOldRows.flatMap((r) => r.prRefs ?? [])
      ])].slice(0, 10);
      const reconstructedPrRef = (prevPrState || prevPrTitle) ? (prevPrRef || mergedPrRefs[0] || null) : null;
      const reconstructedPr = reconstructedPrRef
        ? {
          ref: reconstructedPrRef,
          ...(prevPrTitle ? { title: prevPrTitle } : {}),
          ...(prevPrState ? { state: prevPrState } : {})
        }
        : null;
      const isArchived = Boolean(linked?.archived || file.archived);
      const linkedStatus = linked?.status ? normalizeLifecycleStatus({ state: linked.status, archived: linked.archived }) : null;
      const rawExistingStatus = prevRow?.status || oldRow?.status || null;
      const existingStatus = !isArchived && rawExistingStatus === "archived" ? null : rawExistingStatus;
      const preservedClassified = new Set(["ready_to_merge", "needs_human", "done"]);
      const resolvedState = isArchived
        ? "archived"
        : (linkedStatus && linkedStatus !== "idle"
          ? linkedStatus
          : (existingStatus && preservedClassified.has(existingStatus)
            ? existingStatus
            : (linkedStatus || existingStatus || "idle")));
      const fileActivityIso = new Date(file.mtimeMs).toISOString();
      const newestActivityAt = [linked?.updatedAt, prevRow?.lastActivityAt, oldRow?.lastActivityAt, fileActivityIso]
        .filter(Boolean)
        .reduce((best, candidate) => {
          const ms = Date.parse(candidate);
          if (!Number.isFinite(ms)) return best;
          if (!best || ms > best.ms) return { ms, iso: new Date(ms).toISOString() };
          return best;
        }, null)?.iso ?? fileActivityIso;
      const parsedPreserved = !linked && preservedPaseoKey ? parsePaseoThreadKey(preservedPaseoKey) : null;
      const thread = {
        key,
        kind: (linked || parsedPreserved) ? "paseo" : (prevRow?.kind || oldRow?.kind || file.provider),
        id: linked ? linked.id : (parsedPreserved ? parsedPreserved.agentId : file.sessionId),
        title: linked?.title || prevRow?.title || oldRow?.title || cleanLine(firstMsg, 110) || `${file.provider} session ${file.sessionId.slice(0, 8)}`,
        workspace: linked?.workspaceName || prevRow?.workspace || oldRow?.workspace || (linked?.cwd ? path.basename(linked.cwd) : null),
        repo: prRefs[0]?.split("#")[0] ?? prevRow?.repo ?? oldRow?.repo ?? null,
        branch: prevRow?.branch ?? oldRow?.branch ?? null,
        pr: reconstructedPr,
        prRefs: mergedPrRefs,
        state: resolvedState,
        live: resolvedState === "running",
        archived: isArchived,
        lastActivityAt: newestActivityAt,
        lastUserText: firstMsg,
        lastOwnerText: firstMsg,
        lastAgentText: lastAgentMsg,
        lastAgentFull: excerpt,
        openChat: prevRow?.openChat ?? null,
        meta: {
          ...(linked ? {} : (oldRow?.meta ?? {})),
          ...(prevRow?.meta ?? {}),
          provider: linked?.provider || prevRow?.provider || oldRow?.provider || file.provider,
          serverId: linked?.serverId ?? parsedPreserved?.serverId ?? prevRow?.meta?.serverId ?? oldRow?.meta?.serverId ?? null,
          file: file.filePath,
          ...(firstMsg ? { initialOwnerPrompt: cleanLine(firstMsg, 240) } : {}),
          aliases: [...new Set([
            ...siblingNativeKeys,
            ...(Array.isArray(prevRow?.meta?.aliases) ? prevRow.meta.aliases : []),
            ...siblingOldRows.flatMap((r) => (Array.isArray(r.meta?.aliases) ? r.meta.aliases : []))
          ])].slice(0, 8)
        }
      };
      const record = auditSessionRecord(thread, {
        transcriptExcerpt: excerpt,
        preservedInitialPrompt: firstMsg ? cleanLine(firstMsg, 240) : ""
      });
      pendingWrites.push({
        record,
        fileMeta: { transcriptPath: file.filePath, transcriptMtimeMs: sample.mtimeMs, transcriptSize: sample.size },
        obsoleteKeys
      });
      if (pendingWrites.length >= INDEX_WRITE_BATCH_SIZE) {
        await flushBatch(pendingWrites);
      } else {
        // Yield after every disk transcript read + parse so /health and HTTP
        // routes remain responsive even during large initial scans.
        await yieldToEventLoop();
      }
    }

    if (pendingWrites.length > 0 && !this.closed) {
      await flushBatch(pendingWrites);
    }
    if ((this.fallback || !this.db) && fallbackDirty && !this.closed) {
      this._persistFallback();
    }

    if (this.closed) return { scanned: files.length, updated, skippedCached, embedded: 0 };
    this.lastLocalScanAt = now;
    const embedded = await this._ensureEmbeddings(touchedRecords, { embedBudget });
    return { scanned: files.length, updated, skippedCached, embedded };
  }

  async searchHybrid(query, { limit = 15, includeArchived = true, minSemanticScore = 0.24, embedTimeoutMs = SEARCH_EMBED_TIMEOUT_MS } = {}) {
    await this.ready;
    const started = Date.now();
    const cleanQuery = String(query ?? "").trim();
    if (!cleanQuery || this.closed) {
      return { query: cleanQuery, results: [], total: 0, tier: "index", confident: false, elapsedMs: 0 };
    }

    const terms = extractInformativeTerms(cleanQuery);
    const qLower = normalizeText(cleanQuery);
    const queryPrRefs = extractPrRefsFromText(cleanQuery).map((r) => r.toLowerCase());
    const prNumberMatch = cleanQuery.match(/(?:^|\s|#|pr\s*#?)(\d{2,6})\b/i);
    const prNumberToken = prNumberMatch ? `#${prNumberMatch[1]}` : null;

    // 1. Lexical FTS5 retrieval (AND-first, then OR fallback for natural-language queries).
    const ftsRanks = new Map();
    const allRowsByKey = new Map();
    // SQLite: the parsed rows and vectors, shared with other searches until
    // the database changes (_searchCorpus). Never modified here.
    let corpus = null;
    if (this.fallback || !this.db) {
      for (const row of this.memoryRows.values()) {
        if (!includeArchived && row.archived) continue;
        allRowsByKey.set(row.key, row);
        const hay = normalizeText(`${row.title} ${row.description} ${row.transcriptExcerpt}`);
        let hits = 0;
        for (const t of terms) if (hay.includes(t)) hits += 1;
        if (hits > 0) ftsRanks.set(row.key, { rank: 1, lexicalScore: hits / Math.max(1, terms.length), exact: hay.includes(qLower) });
      }
    } else {
      corpus = this._searchCorpus(includeArchived);
      for (const [key, parsed] of corpus.rowsByKey) allRowsByKey.set(key, parsed);

      const runFts = (ftsExpr) => {
        if (!ftsExpr) return [];
        try {
          return this.db.prepare(`
            SELECT sessions_fts.key, bm25(sessions_fts, 0.0, 4.0, 3.0, 2.5, 2.0, 2.5, 3.0, 2.0, 2.0, 2.0, 3.5, 2.0, 1.0) AS rank_score
            FROM sessions_fts
            JOIN sessions ON sessions.key = sessions_fts.key
            WHERE sessions_fts MATCH ?
              ${includeArchived ? "" : "AND sessions.archived = 0"}
            ORDER BY rank_score ASC
            LIMIT ?
          `).all(ftsExpr, Math.max(limit * 4, 40));
        } catch {
          return [];
        }
      };

      let ftsHits = runFts(buildFtsQuery(terms, { operator: "AND" }));
      if (ftsHits.length < Math.min(limit, 5) && terms.length > 1) {
        const orHits = runFts(buildFtsQuery(terms, { operator: "OR" }));
        const seen = new Set(ftsHits.map((h) => h.key));
        for (const h of orHits) if (!seen.has(h.key)) ftsHits.push(h);
      }
      ftsHits.forEach((hit, idx) => {
        if (!allRowsByKey.has(hit.key)) return;
        const bm25Mag = Math.abs(Number(hit.rank_score) || 0);
        ftsRanks.set(hit.key, {
          rank: idx + 1,
          bm25: bm25Mag,
          lexicalScore: Math.min(1, 0.35 + bm25Mag / (bm25Mag + 6))
        });
      });
    }

    // 2. Semantic cosine retrieval over indexed description embeddings.
    const semanticScores = new Map();
    const activeEmbedder = this.embedder ?? this.hashFallback;
    const preferredName = embedderIdentity(activeEmbedder);
    const hashName = embedderIdentity(this.hashFallback);
    let storedEmbeddings = [];
    if (allRowsByKey.size > 0) {
      if (this.fallback || !this.db) {
        storedEmbeddings = [...this.memoryEmbeddings.values()];
      } else {
        storedEmbeddings = corpus.embeddings;
      }
    }

    const byEmbedder = new Map();
    for (const row of storedEmbeddings) {
      const rec = allRowsByKey.get(row.key);
      if (!rec) continue;
      const expectedHash = corpus ? corpus.contentHashOf(rec) : descriptionContentHash(rec.description || rec.title);
      if (row.content_hash !== expectedHash) continue;
      if (!byEmbedder.has(row.embedder_name)) byEmbedder.set(row.embedder_name, []);
      byEmbedder.get(row.embedder_name).push(row);
    }

    let queryVecPreferred = null;
    const isRemoteQueryEmbed = activeEmbedder !== this.hashFallback && activeEmbedder?.name !== "hash";
    if (byEmbedder.has(preferredName)) {
      const cached = this._getCachedQueryEmbedding(preferredName, cleanQuery);
      if (cached) {
        queryVecPreferred = cached;
      } else if (!isRemoteQueryEmbed || Date.now() >= this.remoteEmbedBackoffUntil) {
        this.queryEmbedCacheStats.misses += 1;
        try {
          queryVecPreferred = await raceWithTimeout(activeEmbedder.embed(cleanQuery), isRemoteQueryEmbed ? embedTimeoutMs : null);
          if (Array.isArray(queryVecPreferred) && queryVecPreferred.length > 0) {
            this._setCachedQueryEmbedding(preferredName, cleanQuery, queryVecPreferred);
          }
        } catch {
          if (isRemoteQueryEmbed) this.remoteEmbedBackoffUntil = Date.now() + REMOTE_EMBED_BACKOFF_MS;
          queryVecPreferred = null;
        }
      }
    }
    let queryVecHash = null;
    if (byEmbedder.has(hashName) || byEmbedder.has(this.hashFallback.name) || !queryVecPreferred) {
      queryVecHash = await this.hashFallback.embed(cleanQuery);
    }

    const semanticRanked = [];
    const scoredKeys = new Set();
    for (const [embName, rows] of byEmbedder.entries()) {
      const qVec = embName === preferredName && queryVecPreferred ? queryVecPreferred
        : (embName === hashName || embName === this.hashFallback.name) ? queryVecHash
        : null;
      if (!qVec) continue;
      for (const row of rows) {
        let vec = row.vector;
        if (!vec && row.vector_json) {
          try { vec = JSON.parse(row.vector_json); } catch { continue; }
        }
        if (!(Array.isArray(vec) || ArrayBuffer.isView(vec)) || vec.length !== qVec.length) continue;
        scoredKeys.add(row.key);
        const sim = cosine(qVec, vec);
        if (sim >= minSemanticScore) {
          semanticRanked.push({ key: row.key, sim, embedder: embName });
        }
      }
    }
    // Also compute lightweight local hash similarity for any indexed row not yet embedded with a compatible vector.
    if (queryVecHash && allRowsByKey.size <= 1500) {
      let unembeddedCount = 0;
      for (const [key, rec] of allRowsByKey) {
        if (scoredKeys.has(key)) continue;
        const vec = await this.hashFallback.embed(rec.description || rec.title);
        const sim = cosine(queryVecHash, vec);
        if (sim >= minSemanticScore) {
          semanticRanked.push({ key, sim, embedder: hashName });
        }
        unembeddedCount += 1;
        if (unembeddedCount % 64 === 0) await yieldToEventLoop();
      }
    }
    semanticRanked.sort((a, b) => b.sim - a.sim);
    semanticRanked.forEach((item, idx) => {
      const prev = semanticScores.get(item.key);
      if (!prev || item.sim > prev.sim) {
        semanticScores.set(item.key, { rank: idx + 1, sim: item.sim, embedder: item.embedder });
      }
    });

    // 3. Hybrid fusion (Reciprocal Rank Fusion + field-exact boosts + live/recency tie-break).
    const distinctiveTerms = terms.filter((t) => !GENERIC_WORKFLOW_TERMS.has(t));
    const hasMixedSpecificity = distinctiveTerms.length > 0 && distinctiveTerms.length < terms.length;
    const candidateKeys = new Set([...ftsRanks.keys(), ...semanticScores.keys()]);
    // Also catch exact PR number / ref hits even if FTS tokenized punctuation differently.
    if (queryPrRefs.length > 0 || prNumberToken) {
      for (const [key, rec] of allRowsByKey) {
        if (matchesExactPr(rec.prRefs, queryPrRefs, prNumberToken)) {
          candidateKeys.add(key);
        }
      }
    }

    // Bounded typo/fuzzy fallback for distinctive terms (e.g. "nyduer" -> "snyder")
    // when FTS AND returned few matches or any distinctive token lacked exact hits.
    const fuzzyScores = new Map();
    const fuzzyQueryTerms = distinctiveTerms.filter((t) => t.length >= 4 && /^[a-z]+$/.test(t));
    if (fuzzyQueryTerms.length > 0 && allRowsByKey.size <= 2500) {
      const missingDistinctive = fuzzyQueryTerms.filter((t) => {
        let exactRows = 0;
        for (const k of ftsRanks.keys()) {
          const rec = allRowsByKey.get(k);
          if (!rec) continue;
          const hay = normalizeText(`${rec.title} ${rec.description} ${rec.goal} ${rec.outcome}`);
          if (hay.includes(t)) {
            exactRows += 1;
            if (exactRows >= 2) return false;
          }
        }
        return true;
      });
      if (ftsRanks.size < 3 || missingDistinctive.length > 0) {
        const targets = missingDistinctive.length > 0 ? missingDistinctive : fuzzyQueryTerms;
        for (const [key, rec] of allRowsByKey) {
          const hay = normalizeText(`${rec.title} ${rec.workspace ?? ""} ${rec.description ?? ""} ${rec.goal ?? ""} ${rec.outcome ?? ""}`);
          const words = [...new Set(hay.split(/[^a-z]+/).filter((w) => w.length >= 4))];
          if (!words.length) continue;
          let matchedFuzzy = 0;
          let bestDist = 3;
          for (const qt of targets) {
            const maxDist = qt.length >= 6 ? 2 : 1;
            for (const w of words) {
              if (Math.abs(w.length - qt.length) > maxDist) continue;
              if (w === qt) continue;
              if (!hasSharedBigram(qt, w)) continue;
              const d = editDistanceAtMost(qt, w, maxDist);
              if (d <= maxDist) {
                matchedFuzzy += 1;
                if (d < bestDist) bestDist = d;
                break;
              }
            }
          }
          if (matchedFuzzy > 0) {
            candidateKeys.add(key);
            fuzzyScores.set(key, { matchedFuzzy, bestDist });
          }
        }
      }
    }

    // Hydrate transcript_excerpt on demand only for matched candidateKeys in
    // SQLite mode, on this search's own copy of the row (the shared corpus
    // row stays without it).
    if (!this.fallback && this.db && candidateKeys.size > 0) {
      const stmt = this.db.prepare(`SELECT transcript_excerpt FROM sessions WHERE key = ?`);
      for (const key of candidateKeys) {
        const rec = allRowsByKey.get(key);
        if (!rec || rec.transcriptExcerpt) continue;
        const row = stmt.get(key);
        if (row?.transcript_excerpt) allRowsByKey.set(key, { ...rec, transcriptExcerpt: row.transcript_excerpt });
      }
    }

    const scored = [];
    for (const key of candidateKeys) {
      const rec = allRowsByKey.get(key);
      if (!rec) continue;
      const fts = ftsRanks.get(key) ?? null;
      const sem = semanticScores.get(key) ?? null;
      const signals = [];
      let score = 0;

      if (fts) {
        signals.push("fts");
        score += 1.0 / (25 + fts.rank) * 40 + (fts.lexicalScore ?? 0.4) * 3.0;
      }
      if (sem) {
        const isOpenAi = sem.embedder === "openai" || String(sem.embedder).startsWith("openai:");
        signals.push(isOpenAi ? "semantic_openai" : "semantic");
        const semWeight = isOpenAi ? 5.5 : 3.2;
        score += (1.0 / (25 + sem.rank) * 30) + sem.sim * semWeight;
      }

      const titleLower = normalizeText(rec.title);
      const descLower = normalizeText(rec.description);
      const prLower = (rec.prRefs ?? []).join(" ").toLowerCase();
      const branchLower = normalizeText(rec.branch);

      let termCoverage = 0;
      let distinctiveHits = 0;
      let genericHits = 0;
      if (terms.length > 0) {
        let weightedHits = 0;
        let totalWeight = 0;
        const searchable = `${titleLower} ${descLower} ${prLower} ${branchLower} ${normalizeText(rec.goal)} ${normalizeText(rec.outcome)}`;
        for (const t of terms) {
          const isGeneric = hasMixedSpecificity && GENERIC_WORKFLOW_TERMS.has(t);
          const weight = isGeneric ? 0.45 : (hasMixedSpecificity ? 2.0 : 1.0);
          totalWeight += weight;
          if (searchable.includes(t)) {
            weightedHits += weight;
            if (isGeneric) genericHits += 1;
            else distinctiveHits += 1;
          }
        }
        const fuzzy = fuzzyScores.get(key) ?? null;
        if (fuzzy) {
          signals.push("fuzzy_term");
          const fuzzyBoost = fuzzy.bestDist === 1 ? 2.4 : 1.8;
          score += fuzzy.matchedFuzzy * fuzzyBoost;
          distinctiveHits += fuzzy.matchedFuzzy;
          weightedHits += fuzzy.matchedFuzzy * (hasMixedSpecificity ? 1.4 : 0.8);
        }
        termCoverage = Math.min(1, weightedHits / Math.max(1, totalWeight));
        score += termCoverage * 2.5;
        if (hasMixedSpecificity) {
          if (distinctiveHits > 0 && genericHits > 0) {
            score += 2.0; // e.g. "pull" + "framework" / "rob"
          } else if (distinctiveHits === 0 && genericHits > 0 && !sem?.sim) {
            score *= 0.45; // down-rank bare "git pull" / "pull staging" noise
          }
        }
      }

      let exactHit = false;
      if (matchesExactPr(rec.prRefs, queryPrRefs, prNumberToken)) {
        signals.push("exact_pr");
        score += 6.0;
        exactHit = true;
      }
      if (qLower.length >= 3 && (titleLower.includes(qLower) || branchLower.includes(qLower))) {
        signals.push("exact_title");
        score += 4.5;
        exactHit = true;
      }
      if (rec.live) score += 0.35;
      if (!rec.archived && !["done", "archived"].includes(rec.status)) score += 0.25;

      if (score <= 0) continue;
      scored.push({
        key: rec.key,
        kind: rec.kind,
        provider: rec.provider,
        title: rec.title,
        workspace: rec.workspace,
        repo: rec.repo,
        branch: rec.branch,
        prRef: rec.prRefs?.[0] ?? null,
        prTitle: rec.prTitle ?? null,
        state: toSearchState(rec.status),
        live: rec.live,
        archived: rec.archived,
        lastActivityAt: rec.lastActivityAt,
        snippet: extractMatchSnippet(rec, terms),
        transcriptPath: rec.transcriptPath ?? rec.meta?.file ?? null,
        openChat: rec.openChat,
        source: rec.meta?.source ?? rec.kind,
        host: rec.meta?.host ?? null,
        project: rec.meta?.project ?? null,
        createdBySupervisor: Boolean(rec.meta?.createdBySupervisor),
        audit: {
          jobToBeDone: rec.jobToBeDone,
          goal: rec.goal,
          taskTypes: rec.taskTypes,
          status: rec.status,
          outcome: rec.outcome,
          deliverables: rec.deliverables
        },
        matchTier: "index",
        matchSignals: signals,
        score: Number(score.toFixed(3)),
        _exactHit: exactHit,
        _termCoverage: termCoverage,
        _semSim: sem?.sim ?? 0,
        _hasFts: Boolean(fts)
      });
    }

    scored.sort(
      (a, b) =>
        b.score - a.score
        || String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? ""))
        || a.key.localeCompare(b.key)
    );

    const top = scored[0] ?? null;
    const confident = Boolean(
      top && (
        top._exactHit
        || (top._hasFts && top._termCoverage >= 0.5 && top.score >= 3.5)
        || (top._semSim >= 0.55 && top.score >= 3.2)
      )
    );

    // Copies: a caller changing a result never reaches the shared corpus rows.
    const results = scored.slice(0, limit).map(({ _exactHit, _termCoverage, _semSim, _hasFts, ...rest }) => rest);
    return {
      query: cleanQuery,
      results: corpus ? structuredClone(results) : results,
      total: scored.length,
      tier: "index",
      confident,
      indexedCount: allRowsByKey.size,
      embedder: preferredName,
      elapsedMs: Date.now() - started
    };
  }
}
