// Persistent Owner Requests Ledger.
//
// Tracks every substantive owner request sent to the Supervisor
// (`devices:supervisor:main`), pairs it with the immediate Supervisor reply,
// links it to live projects/PRs/threads/#needs-you questions, flags failed or
// unconfirmed handoffs as `waiting_on_you`, and persists explicit owner status
// overrides (`done` / `dismissed` / `reopen`) in `${dataDir}/fleet/requests-ledger.json`.

import path from "node:path";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { clampText, parsePrRef, prUrlForRef, redactSecrets, shortHash } from "./contracts.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const CAPTURED_MAX = 250;
const OVERRIDES_MAX = 500;

export const REQUEST_STATUS_VALUES = Object.freeze([
  "done",
  "dismissed",
  "reopen",
  "open",
  "waiting_on_you",
  "moving_forward"
]);

const NOISE_ONLY_RE = /^(?:yes|no|y|n|ok|okay|k|yep|yup|nope|sure|thanks|thank you|thx|got it|sounds good|continue|keep going|go ahead|try again|try now|retry|retry please|do it|ship it|approve|approved|cancel|stop|nevermind|never mind|get this moving|you can do both[\w\s']{0,30})(?:\s+\d{1,6})?[.!?]*$/i;
const SCHEDULED_OR_SYSTEM_PREFIX_RE = /^(?:\[(?:scheduled|cron|proactive|system)\b|morning portfolio brief\b|midday portfolio brief\b|evening portfolio brief\b|daily 11-category\b|daily portfolio\b|weekly portfolio\b|give me a concise live portfolio status brief\b)/i;
const FAILED_HANDOFF_RE = /\b(?:couldn'?t\s+complete|could\s+not\s+complete|not\s+delivered|didn'?t\s+confirm\s+a?\s*handoff|did\s+not\s+confirm\s+a?\s*handoff|awaiting\s+confirmation|couldn'?t\s+find|could\s+not\s+find|model\s+provider\s+is\s+unavailable|provider\s+is\s+unavailable|unavailable\s+right\s+now|failed\s+to\s+deliver|unable\s+to\s+reach|handoff\s+blocked|follow[- ]?through\s+is\s+blocked|not\s+sent|queued\s+for\s+later|spawn\s+e2big|timed\s+out)\b/i;
const REPLY_NEEDS_OWNER_RE = /\b(?:waiting\s+on\s+you|needs?\s+your|confirm\s+whether|which\s+option|please\s+confirm|approval\s+(?:needed|required)|reply\s+with|let\s+me\s+know\s+(?:which|if|whether))\b/i;
const REPLY_SHIPPED_RE = /\b(?:merged|shipped|live\s+on|deployed|landed|completed\s+cleanly|now\s+live|is\s+live)\b/i;
const REPLY_HANDED_OFF_RE = /\b(?:sent\s+to|delivered\s+to|nudged|dispatched\s+to|handed\s+off\s+to|queued\s+(?:on|behind|to)|routed\s+to|followed\s+up\s+(?:with|on)|restarted\s+the)\b/i;
const PURE_STATUS_QUERY_RE = /^(?:(?:so|hey|and|also|ok|okay),?\s+)*(?:what(?:'s| is)\s+(?:the\s+)?(?:status|update|state|latest)\b|where\s+(?:are\s+we|does\s+.*?\s+stand|is\s+.*?\s+at)\b|any\s+update\s+on\b|how(?:'s| is)\s+.*?\s+(?:going|looking|doing)\??$|can\s+you\s+(?:give\s+me\s+an?\s+update|check\s+(?:the\s+)?status|tell\s+me\s+(?:the\s+)?status)\b|did\s+.*?\s+(?:finish|ship|merge|land|deploy|pass|succeed)\b|is\s+.*?\s+(?:done|live|merged|shipped|deployed|ready|fixed)\b|have\s+we\s+(?:shipped|merged|deployed|fixed)\b|[\w\s,/&-]{2,40}\s+update\??$)/i;
const IMPERATIVE_ACTION_RE = /\b(?:fix|build|create|implement|add|remove|delete|deploy|ship|merge|send|tell|ask|nudge|ping|rewrite|update\s+the|push|open\s+a?\s*pr|spin\s+up|start|run|make\s+sure\s+it|get\s+this|please\s+(?:do|fix|build|send|update|add|push|merge|deploy))\b/i;

const GITHUB_PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)\b/i;
const EXPLICIT_PR_REF_RE = /\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)#(\d{1,7})\b/;
const BARE_PR_NUM_RE = /\b(?:pr\s*#?|#)(\d{2,7})\b/i;
const THREAD_KEY_IN_TEXT_RE = /\b((?:paseo|coding|conductor|codex|claude):[A-Za-z0-9_.:-]{3,120})\b/;

const STOP_WORDS = new Set([
  "this", "that", "with", "from", "have", "what", "when", "where", "which", "about",
  "please", "make", "sure", "into", "your", "them", "they", "their", "there", "here",
  "then", "than", "just", "also", "need", "needs", "want", "check", "update", "updates", "status",
  "still", "should", "would", "could", "after", "before", "being", "been", "were", "will",
  "does", "doing", "done", "over", "only", "some", "more", "most", "very", "like", "know",
  "found", "find", "session", "sessions", "agent", "agents", "thread", "threads", "work", "working",
  "thing", "things", "stuff", "right", "going", "already", "actually", "really", "maybe",
  "looks", "look", "show", "showing", "tell", "told", "asked", "asking", "give", "getting",
  "project", "projects", "issue", "issues", "change", "changes", "build", "today", "yesterday",
  "message", "messages", "chat", "chats", "reply", "open", "closed", "active", "latest", "current"
]);

function toMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function stripContextBlock(raw) {
  const text = String(raw ?? "");
  return text.replace(/\[context\][\s\S]*?\[\/context\]\s*/gi, "").trim();
}

function messageText(msg) {
  if (!msg || typeof msg !== "object") return "";
  const raw = typeof msg.content === "string"
    ? msg.content
    : (typeof msg.text === "string" ? msg.text : "");
  return stripContextBlock(raw);
}

function messageTimestampIso(msg) {
  const raw = msg?.createdAt ?? msg?.timestamp ?? msg?.at ?? null;
  const ms = toMs(raw);
  return ms !== null ? new Date(ms).toISOString() : null;
}

function normalizeForDedup(text) {
  return String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

export function isSubstantiveOwnerRequest(msg, cleanedText = null) {
  if (!msg || msg.role !== "user") return false;
  if (msg.metadata?.scheduled === true || msg.metadata?.proactive === true) return false;
  const origin = String(msg.metadata?.origin ?? "").toLowerCase();
  if (origin === "cron" || origin === "autopilot" || origin === "scheduled" || origin === "system") return false;
  const text = cleanedText !== null ? cleanedText : messageText(msg);
  if (!text) return false;
  if (SCHEDULED_OR_SYSTEM_PREFIX_RE.test(text)) return false;
  if (NOISE_ONLY_RE.test(text)) return false;
  const hasPrOrQuestion = /#\d+/.test(text) || text.includes("?");
  if (text.length < 18 && !hasPrOrQuestion) return false;
  return true;
}

function summarizeRequest(text) {
  const withoutQuote = String(text ?? "").replace(/^\s*\[Replying to:[\s\S]*?\]\s*/i, "").trim();
  const lines = withoutQuote
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]+|\d+[.)])\s*/, "").trim())
    .filter(Boolean);
  const first = lines[0] ?? withoutQuote;
  return clampText(redactSecrets(first.replace(/\s+/g, " ")), 110);
}

function summarizeReply(text) {
  const clean = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(" — ");
  return clean ? clampText(redactSecrets(clean), 280) : null;
}

function escapeRe(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesToken(haystack, token) {
  const clean = String(token ?? "").trim();
  if (!clean || clean.length < 2) return false;
  try {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRe(clean)}(?:$|[^a-z0-9])`, "i");
    return re.test(haystack);
  } catch {
    return haystack.toLowerCase().includes(clean.toLowerCase());
  }
}

function collectProjects(portfolio, state) {
  const byId = new Map();
  const add = (proj) => {
    if (!proj || typeof proj !== "object") return;
    const name = String(proj.name ?? "").trim();
    if (!name || name.toLowerCase() === "general") return;
    const id = String(proj.id ?? name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (!id || id === "general") return;
    const existing = byId.get(id);
    const matchers = new Set([...(existing?.matchers ?? [])]);
    matchers.add(name);
    matchers.add(id);
    if (typeof proj.repo === "string" && proj.repo.includes("/")) {
      matchers.add(proj.repo.trim());
      matchers.add(proj.repo.trim().split("/").pop());
    }
    for (const m of Array.isArray(proj.matchers) ? proj.matchers : []) {
      if (typeof m === "string" && m.trim()) {
        matchers.add(m.trim());
        if (m.includes("/")) matchers.add(m.trim().split("/").pop());
      }
    }
    byId.set(id, {
      id,
      name: existing?.name || name,
      pinned: Boolean(existing?.pinned || proj.pinned === true),
      repo: existing?.repo || (typeof proj.repo === "string" && proj.repo.includes("/") ? proj.repo.trim() : null),
      matchers: [...matchers].sort((a, b) => b.length - a.length)
    });
  };
  for (const p of Array.isArray(state?.organization?.projects) ? state.organization.projects : []) add(p);
  for (const p of Array.isArray(portfolio?.projects) ? portfolio.projects : []) add(p);
  return [...byId.values()].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.name.length - a.name.length;
  });
}

function collectKnownRepos(projects, threads) {
  const repos = new Set();
  for (const p of projects) {
    if (p.repo && p.repo.includes("/")) repos.add(p.repo);
    for (const m of p.matchers ?? []) {
      if (/^[^/\s]+\/[^/\s]+$/.test(m)) repos.add(m);
    }
  }
  for (const t of threads) {
    if (typeof t?.repo === "string" && t.repo.includes("/")) repos.add(t.repo.trim());
    const parsed = parsePrRef(t?.pr?.ref);
    if (parsed?.repo) repos.add(parsed.repo);
  }
  return [...repos];
}

function resolveRepoLeaf(leafOrFull, knownRepos) {
  const clean = String(leafOrFull ?? "").trim();
  if (!clean) return null;
  if (clean.includes("/")) return clean;
  const lower = clean.toLowerCase();
  const matched = knownRepos.find((r) => r.split("/").pop().toLowerCase() === lower);
  return matched ?? clean;
}

function extractPrFromText(text, knownRepos, projectRepo = null) {
  const str = String(text ?? "");
  const urlMatch = str.match(GITHUB_PR_URL_RE);
  if (urlMatch) {
    const ref = `${urlMatch[1]}#${urlMatch[2]}`;
    return { prRef: ref, prUrl: urlMatch[0], prNumber: Number(urlMatch[2]) };
  }
  const explicitMatch = str.match(EXPLICIT_PR_REF_RE);
  if (explicitMatch) {
    const resolvedRepo = resolveRepoLeaf(explicitMatch[1], knownRepos);
    const ref = `${resolvedRepo}#${explicitMatch[2]}`;
    return {
      prRef: ref,
      prUrl: resolvedRepo.includes("/") ? prUrlForRef(ref) : null,
      prNumber: Number(explicitMatch[2])
    };
  }
  const bareMatch = str.match(BARE_PR_NUM_RE);
  if (bareMatch && projectRepo && projectRepo.includes("/")) {
    const ref = `${projectRepo}#${bareMatch[1]}`;
    return { prRef: ref, prUrl: prUrlForRef(ref), prNumber: Number(bareMatch[1]) };
  }
  if (bareMatch) {
    return { prRef: null, prUrl: null, prNumber: Number(bareMatch[1]) };
  }
  return { prRef: null, prUrl: null, prNumber: null };
}

function inferProject(text, replyText, projects, matchedThread = null, prRef = null) {
  // 1. Check pinned projects in request text, then reply text
  for (const p of projects) {
    if (!p.pinned) continue;
    if (p.matchers.some((m) => matchesToken(text, m))) return p;
  }
  for (const p of projects) {
    if (!p.pinned) continue;
    if (p.matchers.some((m) => matchesToken(replyText, m))) return p;
  }
  // 2. Check non-pinned projects in request text, then reply text
  for (const p of projects) {
    if (p.pinned) continue;
    if (p.matchers.some((m) => matchesToken(text, m))) return p;
  }
  for (const p of projects) {
    if (p.pinned) continue;
    if (p.matchers.some((m) => matchesToken(replyText, m))) return p;
  }
  // 3. Match via PR repo or thread repo
  const prRepo = prRef && prRef.includes("#") ? prRef.split("#")[0].toLowerCase() : null;
  const threadRepo = typeof matchedThread?.repo === "string" ? matchedThread.repo.trim().toLowerCase() : null;
  const candidateRepo = prRepo || threadRepo;
  if (candidateRepo) {
    const leaf = candidateRepo.includes("/") ? candidateRepo.split("/").pop() : candidateRepo;
    const byRepo = projects.find((p) => (
      (p.repo && p.repo.toLowerCase() === candidateRepo)
      || p.id === leaf
      || p.matchers.some((m) => m.toLowerCase() === candidateRepo || m.toLowerCase() === leaf)
    ));
    if (byRepo) return byRepo;
    return { id: leaf, name: leaf, repo: candidateRepo.includes("/") ? candidateRepo : null };
  }
  return null;
}

function distinctiveWords(text) {
  const words = String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
  return [...new Set(words)];
}

function prMatches(refA, refB, prNum = null) {
  if (refA && refB) {
    const a = String(refA).toLowerCase();
    const b = String(refB).toLowerCase();
    if (a === b) return true;
    const aLeaf = a.includes("/") ? a.split("/").pop() : a;
    const bLeaf = b.includes("/") ? b.split("/").pop() : b;
    if (aLeaf === bLeaf) return true;
  }
  if (prNum && refB) {
    const num = Number(String(refB).split("#").pop());
    if (Number.isFinite(num) && num === prNum) return true;
  }
  return false;
}

function findMatchedThread({ text, replyText, prRef, prNumber, project, threads, threadsByKey, activeWorkItems }) {
  // 1. Explicit threadKey mentioned in reply or request
  const fromReply = String(replyText ?? "").match(THREAD_KEY_IN_TEXT_RE);
  const fromReq = String(text ?? "").match(THREAD_KEY_IN_TEXT_RE);
  const explicitKey = fromReply?.[1] ?? fromReq?.[1] ?? null;
  if (explicitKey) {
    const found = threadsByKey.get(explicitKey);
    if (found) return { thread: found, quality: "explicit" };
    return { thread: { key: explicitKey, title: explicitKey, state: null }, quality: "explicit" };
  }

  // 2. Match by PR ref / number
  if (prRef || prNumber) {
    const byPr = threads.find((t) => {
      const tRefs = [t.pr?.ref, ...(Array.isArray(t.prRefs) ? t.prRefs : [])].filter(Boolean);
      return tRefs.some((ref) => prMatches(prRef, ref, prNumber));
    });
    if (byPr) return { thread: byPr, quality: "pr" };
  }

  // 3. Match via Active Work items
  const reqWords = distinctiveWords(text);
  if (activeWorkItems.length > 0 && reqWords.length > 0) {
    let bestAw = null;
    let bestScore = 0;
    for (const aw of activeWorkItems) {
      const ownerKey = aw?.owner?.threadKey ?? aw?.ownerThreadKey ?? null;
      if (!ownerKey) continue;
      if (prRef && aw.prRef && prMatches(prRef, aw.prRef, prNumber)) {
        bestAw = ownerKey;
        bestScore = 100;
        break;
      }
      const goalText = `${aw.goal ?? ""} ${aw.project ?? ""}`.toLowerCase();
      const hits = reqWords.filter((w) => goalText.includes(w)).length;
      if (hits >= 2 && hits > bestScore) {
        bestScore = hits;
        bestAw = ownerKey;
      }
    }
    if (bestAw) {
      return {
        thread: threadsByKey.get(bestAw) ?? { key: bestAw, title: bestAw, state: null },
        quality: "active_work"
      };
    }
  }

  // 4. Strong topic overlap on live threads (preferring same project; never cross-contaminating repos on weak 2-word overlap)
  if (reqWords.length >= 2) {
    let best = null;
    let bestScore = 0;
    const reqRepoLower = project?.repo ? String(project.repo).toLowerCase() : null;
    for (const t of threads) {
      if (!t?.key || !t.title) continue;
      const titleLower = String(t.title).toLowerCase();
      const hits = reqWords.filter((w) => titleLower.includes(w)).length;
      if (hits < 2) continue;
      const threadRepoLower = String(t.repo ?? "").toLowerCase();
      const sameProject = Boolean(project && (
        (reqRepoLower && threadRepoLower === reqRepoLower)
        || threadRepoLower.includes(project.id)
        || String(t.workspace ?? "").toLowerCase().includes(project.id)
      ));
      // If request belongs to a known repo and candidate thread is from a different repo, require >= 3 strong hits
      if (reqRepoLower && threadRepoLower && threadRepoLower !== reqRepoLower && hits < 3) continue;
      let score = hits * 10;
      if (sameProject) score += 8;
      if (t.state === "running" || t.state === "waiting-ci" || t.state === "needs-human") score += 2;
      if (score > bestScore) {
        bestScore = score;
        best = t;
      }
    }
    if (best) return { thread: best, quality: "topic" };
  }
  return { thread: null, quality: null };
}

function isPrMerged(prRef, matchedThread, state) {
  if (String(matchedThread?.pr?.state ?? "").toUpperCase() === "MERGED") return true;
  if (!prRef) return false;
  const term = state?.terminalPrs;
  if (term && typeof term === "object") {
    const lower = String(prRef).toLowerCase();
    for (const [k, v] of Object.entries(term)) {
      if (String(k).toLowerCase() === lower && String(v?.state ?? "").toUpperCase() === "MERGED") {
        return true;
      }
    }
  }
  return false;
}

function normalizeOverrideStatus(raw) {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (clean === "reopened") return "reopen";
  return REQUEST_STATUS_VALUES.includes(clean) ? clean : null;
}

export function buildOwnerRequestsLedger({
  messages = [],
  state = null,
  portfolio = null,
  activeWork = null,
  overrides = {},
  limit = 80,
  statusFilter = null,
  windowDays = 14,
  now = Date.now()
} = {}) {
  const nowMs = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const days = Math.max(1, Math.min(90, Number(windowDays) || 14));
  const cutoffMs = nowMs - days * DAY_MS;

  const projects = collectProjects(portfolio, state);
  const threads = [];
  const threadsByKey = new Map();
  const addThread = (t) => {
    if (!t?.key || t.excluded) return;
    if (!threadsByKey.has(t.key)) {
      threadsByKey.set(t.key, t);
      threads.push(t);
    }
  };
  for (const t of Array.isArray(state?.snapshot?.threads) ? state.snapshot.threads : []) addThread(t);
  for (const p of Array.isArray(portfolio?.projects) ? portfolio.projects : []) {
    for (const t of Array.isArray(p?.threads) ? p.threads : []) addThread(t);
  }
  const knownRepos = collectKnownRepos(projects, threads);

  const openQuestions = [];
  const seenQ = new Set();
  const addQ = (q) => {
    if (!q?.id || seenQ.has(q.id)) return;
    if (q.status && q.status !== "open") return;
    seenQ.add(q.id);
    openQuestions.push(q);
  };
  for (const q of Array.isArray(state?.questions) ? state.questions : []) addQ(q);
  for (const p of Array.isArray(portfolio?.projects) ? portfolio.projects : []) {
    for (const q of Array.isArray(p?.openQuestions) ? p.openQuestions : []) addQ(q);
  }

  const activeWorkItems = [
    ...(Array.isArray(activeWork?.items) ? activeWork.items : (Array.isArray(activeWork) ? activeWork : [])),
    ...(Array.isArray(portfolio?.projects) ? portfolio.projects.flatMap((p) => p.activeWork ?? []) : [])
  ];

  // Pair each substantive owner request with its matching Supervisor reply
  // (preferring explicit replyToMessageId / requestId correlation so parallel
  // turns never cross-contaminate replies or PR numbers), collapsing consecutive
  // retry copies of the exact same message.
  const rawList = Array.isArray(messages) ? messages : [];
  const usedReplyIndices = new Set();
  const paired = [];
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const msg = rawList[idx];
    if (!msg || msg.role !== "user") continue;
    const cleaned = messageText(msg);
    const tsIso = messageTimestampIso(msg);
    const tsMs = toMs(tsIso);
    if (tsMs !== null && tsMs < cutoffMs) continue;
    if (!isSubstantiveOwnerRequest(msg, cleaned)) continue;

    const msgId = msg.id ?? null;
    const msgReqId = msg.requestId ?? msg.metadata?.requestId ?? null;
    const replyParts = [];
    let replyAt = null;

    // Pass 1: exact reply correlation across nearby messages (handles parallel lanes!)
    if (msgId || msgReqId) {
      for (let k = idx + 1; k < Math.min(rawList.length, idx + 12); k += 1) {
        const cand = rawList[k];
        if (!cand || cand.role !== "assistant") continue;
        const replyTo = cand.metadata?.replyToMessageId ?? cand.metadata?.inReplyTo ?? cand.replyToMessageId ?? null;
        const candReqId = cand.requestId ?? cand.metadata?.requestId ?? null;
        const exactMatch = (msgId && replyTo && replyTo === msgId) || (msgReqId && candReqId && candReqId === msgReqId);
        if (exactMatch) {
          const rText = messageText(cand);
          if (rText) {
            replyParts.push(rText);
            replyAt = messageTimestampIso(cand) ?? replyAt;
            usedReplyIndices.add(k);
          }
        }
      }
    }

    // Pass 2: fallback to immediate assistant replies before the next user turn
    // (skipping any reply explicitly correlated to a DIFFERENT user message)
    if (!replyParts.length) {
      for (let k = idx + 1; k < rawList.length && rawList[k]?.role !== "user"; k += 1) {
        if (usedReplyIndices.has(k)) continue;
        const cand = rawList[k];
        if (!cand || cand.role !== "assistant") continue;
        const replyTo = cand.metadata?.replyToMessageId ?? cand.metadata?.inReplyTo ?? cand.replyToMessageId ?? null;
        if (replyTo && msgId && replyTo !== msgId) continue;
        const rText = messageText(cand);
        if (rText) {
          replyParts.push(rText);
          replyAt = messageTimestampIso(cand) ?? replyAt;
          usedReplyIndices.add(k);
        }
      }
    }

    const normalizedText = normalizeForDedup(cleaned);
    const replyText = replyParts.join("\n\n");
    const entry = {
      messageId: msgId,
      createdAt: tsIso ?? new Date(nowMs).toISOString(),
      updatedAt: replyAt ?? tsIso ?? new Date(nowMs).toISOString(),
      text: cleaned,
      normalizedText,
      replyText,
      replyAt,
      attempts: 1
    };

    const prev = paired[paired.length - 1];
    if (prev && prev.normalizedText === normalizedText) {
      // Collapse consecutive retry into 1 request keeping latest attempt & reply
      paired[paired.length - 1] = {
        ...entry,
        attempts: prev.attempts + 1
      };
    } else {
      paired.push(entry);
    }
  }

  const overrideMap = overrides && typeof overrides === "object" ? overrides : {};

  const derived = paired.map((entry) => {
    const idSeed = entry.messageId || `${entry.createdAt}|${entry.normalizedText}`;
    const id = `req_${shortHash(String(idSeed))}`;

    // Initial project guess (before thread match) to help resolve bare PR #N
    const initialProj = inferProject(entry.text, entry.replyText, projects, null, null);
    const prFromReq = extractPrFromText(entry.text, knownRepos, initialProj?.repo ?? null);
    const prFromReply = extractPrFromText(entry.replyText, knownRepos, initialProj?.repo ?? null);
    let prRef = prFromReq.prRef ?? prFromReply.prRef ?? null;
    let prUrl = prFromReq.prUrl ?? prFromReply.prUrl ?? null;
    const prNumber = prFromReq.prNumber ?? prFromReply.prNumber ?? null;

    const threadMatch = findMatchedThread({
      text: entry.text,
      replyText: entry.replyText,
      prRef,
      prNumber,
      project: initialProj,
      threads,
      threadsByKey,
      activeWorkItems
    });
    const matchedThread = threadMatch.thread;
    const matchQuality = threadMatch.quality;

    // Only inherit a thread's PR ref when matched explicitly/by PR/by active work,
    // or when a topic-matched thread has an OPEN PR (never attach an unrelated MERGED PR via topic guess).
    const matchedPrState = String(matchedThread?.pr?.state ?? "").toUpperCase();
    const allowThreadPrInherit = matchQuality !== "topic" || matchedPrState === "OPEN" || matchedPrState === "";
    if (!prRef && matchedThread?.pr?.ref && allowThreadPrInherit) {
      prRef = matchedThread.pr.ref;
      prUrl = matchedThread.pr.url ?? prUrlForRef(prRef);
    } else if (prRef && !prUrl && prRef.includes("/")) {
      prUrl = prUrlForRef(prRef);
    }

    const finalProj = inferProject(entry.text, entry.replyText, projects, matchedThread, prRef);
    const project = finalProj?.name ?? "General";
    const threadKey = matchedThread?.key ?? null;
    const threadTitle = matchedThread?.title ? clampText(redactSecrets(matchedThread.title), 120) : null;

    const matchedQuestion = openQuestions.find((q) => {
      if (threadKey && (q.threadKey === threadKey || (Array.isArray(q.threadKeys) && q.threadKeys.includes(threadKey)))) {
        return true;
      }
      if (prRef && q.prRef && prMatches(prRef, q.prRef, prNumber)) return true;
      return false;
    }) ?? null;
    const questionId = matchedQuestion?.id ?? null;

    const hasReply = Boolean(entry.replyText && entry.replyText.trim());
    const handoffConfirmed = hasReply && !FAILED_HANDOFF_RE.test(entry.replyText);

    const override = overrideMap[id] ?? null;
    const overrideStatus = override ? normalizeOverrideStatus(override.status) : null;

    let stage;
    let status;
    let statusReason;

    const strippedText = entry.text.replace(/^\[Replying to:\s*[^\]]*\]\s*/i, "").trim();
    const isPureStatusQuery = PURE_STATUS_QUERY_RE.test(strippedText) && !IMPERATIVE_ACTION_RE.test(strippedText);

    if (overrideStatus === "done") {
      stage = "done";
      status = "done";
      statusReason = override.note ? clampText(redactSecrets(override.note), 160) : "Marked done by owner";
    } else if (overrideStatus === "dismissed") {
      stage = "done";
      status = "dismissed";
      statusReason = override.note ? clampText(redactSecrets(override.note), 160) : "Dismissed by owner";
    } else if (overrideStatus === "moving_forward") {
      stage = "moving_forward";
      status = "moving_forward";
      statusReason = override.note ? clampText(redactSecrets(override.note), 160) : "Marked moving forward by owner";
    } else if (overrideStatus === "waiting_on_you" || overrideStatus === "open" || overrideStatus === "reopen") {
      stage = "waiting_on_you";
      status = "waiting_on_you";
      statusReason = override.note ? clampText(redactSecrets(override.note), 160) : "Reopened by owner — needs follow-through";
    } else if (isPrMerged(prRef, matchedThread, state) && REPLY_SHIPPED_RE.test(entry.replyText)) {
      stage = "done";
      status = "done";
      statusReason = "Linked PR merged and confirmed shipped";
    } else if (questionId) {
      stage = "waiting_on_you";
      status = "waiting_on_you";
      statusReason = "Open #needs-you decision waiting on your answer";
    } else if (!handoffConfirmed) {
      stage = "waiting_on_you";
      status = "blocked";
      statusReason = hasReply
        ? "Handoff failed or unconfirmed — retry or direct Supervisor"
        : "No Supervisor reply recorded — retry or verify";
    } else if (REPLY_NEEDS_OWNER_RE.test(entry.replyText)) {
      stage = "waiting_on_you";
      status = "waiting_on_you";
      statusReason = "Supervisor reply is waiting on your input or confirmation";
    } else if (isPureStatusQuery) {
      stage = "done";
      status = "done";
      statusReason = "Status question answered by Supervisor";
    } else if (matchedThread?.state === "running" || matchedThread?.state === "waiting-ci") {
      stage = "moving_forward";
      status = "moving_forward";
      statusReason = matchedThread.state === "waiting-ci"
        ? "Linked session is waiting on CI"
        : "Linked session is actively running";
    } else if (matchedThread?.state === "infra-blocked" || matchedThread?.state === "stopped" || matchedThread?.state === "pr-not-ready") {
      stage = "waiting_on_you";
      status = "blocked";
      statusReason = clampText(redactSecrets(matchedThread.reason || "Linked session is blocked"), 140);
    } else if (REPLY_HANDED_OFF_RE.test(entry.replyText)) {
      stage = "moving_forward";
      status = "moving_forward";
      statusReason = "Handed off to owning agent — in progress";
    } else {
      stage = "waiting_on_you";
      status = "waiting_on_you";
      statusReason = "Awaiting follow-through verification — confirm done or nudge";
    }

    return {
      id,
      messageId: entry.messageId,
      createdAt: entry.createdAt,
      updatedAt: override?.updatedAt && (toMs(override.updatedAt) ?? 0) > (toMs(entry.updatedAt) ?? 0)
        ? override.updatedAt
        : entry.updatedAt,
      text: clampText(redactSecrets(entry.text), 1200),
      summary: summarizeRequest(entry.text),
      project,
      prRef,
      prUrl,
      threadKey,
      threadTitle,
      questionId,
      handoffConfirmed,
      attempts: entry.attempts,
      stage,
      status,
      statusReason,
      lastReply: summarizeReply(entry.replyText),
      ...(overrideStatus ? { ownerOverride: { status: overrideStatus, updatedAt: override.updatedAt ?? null, note: override.note ?? null } } : {})
    };
  });

  // Sort newest-first
  derived.sort((a, b) => (toMs(b.updatedAt) ?? toMs(b.createdAt) ?? 0) - (toMs(a.updatedAt) ?? toMs(a.createdAt) ?? 0));

  const waitingOnYouCount = derived.filter((r) => r.stage === "waiting_on_you").length;
  const movingForwardCount = derived.filter((r) => r.stage === "moving_forward").length;
  const counts = {
    total: derived.length,
    open: waitingOnYouCount + movingForwardCount,
    waitingOnYou: waitingOnYouCount,
    movingForward: movingForwardCount,
    done: derived.filter((r) => r.stage === "done" && r.status !== "dismissed").length,
    dismissed: derived.filter((r) => r.status === "dismissed").length,
    blocked: derived.filter((r) => r.status === "blocked").length
  };

  const normFilter = typeof statusFilter === "string" && statusFilter.trim()
    ? statusFilter.trim().toLowerCase()
    : null;
  const filtered = normFilter && normFilter !== "all"
    ? derived.filter((r) => {
        if (normFilter === "open" || normFilter === "active") return r.stage !== "done";
        return r.stage === normFilter || r.status === normFilter;
      })
    : derived;

  const maxItems = Math.max(1, Math.min(200, Number(limit) || 80));

  return {
    at: new Date(nowMs).toISOString(),
    windowDays: days,
    counts,
    items: filtered.slice(0, maxItems)
  };
}

export class RequestsLedgerStore {
  constructor({ dataDir = null, filePath = null } = {}) {
    if (filePath) {
      this.filePath = filePath;
    } else if (dataDir) {
      const base = path.basename(dataDir) === "fleet" ? dataDir : path.join(dataDir, "fleet");
      this.filePath = path.join(base, "requests-ledger.json");
    } else {
      this.filePath = null;
    }
    this._memory = { version: 1, overrides: {}, captured: {} };
  }

  _read() {
    if (!this.filePath) return this._memory;
    const raw = readJsonFile(this.filePath, null);
    if (!raw || typeof raw !== "object") {
      return { version: 1, overrides: {}, captured: {} };
    }
    return {
      version: 1,
      overrides: raw.overrides && typeof raw.overrides === "object" && !Array.isArray(raw.overrides) ? { ...raw.overrides } : {},
      captured: raw.captured && typeof raw.captured === "object" && !Array.isArray(raw.captured) ? { ...raw.captured } : {}
    };
  }

  _write(doc) {
    this._memory = doc;
    if (!this.filePath) return;
    ensureDir(path.dirname(this.filePath));
    writeJsonAtomic(this.filePath, doc);
  }

  getOverrides() {
    return this._read().overrides;
  }

  setStatus(id, { status, note = null, updatedBy = "owner", now = Date.now() } = {}) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) throw new Error("Request id is required.");
    const normStatus = normalizeOverrideStatus(status);
    if (!normStatus) {
      throw new Error(`Invalid status "${String(status ?? "").slice(0, 40)}". Use one of: ${REQUEST_STATUS_VALUES.join(", ")}.`);
    }
    const doc = this._read();
    const nowIso = new Date(typeof now === "number" ? now : Date.now()).toISOString();
    const entry = {
      status: normStatus,
      note: typeof note === "string" && note.trim() ? clampText(redactSecrets(note.trim()), 200) : null,
      updatedBy: clampText(String(updatedBy ?? "owner"), 60),
      updatedAt: nowIso
    };
    doc.overrides[cleanId] = entry;
    const keys = Object.keys(doc.overrides);
    if (keys.length > OVERRIDES_MAX) {
      keys
        .sort((a, b) => String(doc.overrides[a]?.updatedAt ?? "").localeCompare(String(doc.overrides[b]?.updatedAt ?? "")))
        .slice(0, keys.length - OVERRIDES_MAX)
        .forEach((k) => delete doc.overrides[k]);
    }
    this._write(doc);
    return { id: cleanId, ...entry };
  }

  recordCaptured(items = []) {
    if (!Array.isArray(items) || items.length === 0) return;
    const doc = this._read();
    let changed = false;
    for (const item of items) {
      if (!item?.id) continue;
      const next = {
        id: item.id,
        messageId: item.messageId ?? null,
        summary: item.summary ?? null,
        project: item.project ?? "General",
        prRef: item.prRef ?? null,
        threadKey: item.threadKey ?? null,
        stage: item.stage ?? null,
        status: item.status ?? null,
        createdAt: item.createdAt ?? null,
        updatedAt: item.updatedAt ?? null
      };
      const prev = doc.captured[item.id];
      if (!prev || prev.updatedAt !== next.updatedAt || prev.stage !== next.stage || prev.status !== next.status || prev.project !== next.project) {
        doc.captured[item.id] = next;
        changed = true;
      }
    }
    if (!changed) return;
    const keys = Object.keys(doc.captured);
    if (keys.length > CAPTURED_MAX) {
      keys
        .sort((a, b) => String(doc.captured[a]?.updatedAt ?? "").localeCompare(String(doc.captured[b]?.updatedAt ?? "")))
        .slice(0, keys.length - CAPTURED_MAX)
        .forEach((k) => delete doc.captured[k]);
    }
    try { this._write(doc); } catch { /* persistence of captured metadata is best-effort */ }
  }
}
