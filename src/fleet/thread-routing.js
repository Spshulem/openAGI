// Unified thread routing & main-channel detail splitting helpers.
//
// 1. `splitMainAndThreadDetail`: keeps the main Supervisor homepage scannable
//    while tucking deep supporting context into a linked `inThreadOnly` child
//    message under the same `threadRootId`.
// 2. `matchOwnerMessageToRequestThread`: matches follow-up owner questions in
//    the main Supervisor channel (e.g. "what's the status of the BB recorder?")
//    to an existing Request/Thread with high confidence and strict guardrails.

export const THREAD_DETAIL_DELIMITER_RE = /^[ \t]*---THREAD_DETAIL---[ \t]*$/m;
const THREAD_DETAIL_DELIMITER_GLOBAL_RE = /^[ \t]*---THREAD_DETAIL---[ \t]*$/gm;

const PR_REF_RE = /(?:^|[\s(\[])((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d{1,7})(?=$|[\s).,!?\]])/g;
const THREAD_KEY_RE = /\b((?:paseo|coding|codex|claude):[A-Za-z0-9_.:-]{6,160})\b/g;

const SHORT_ACK_OR_PICK_RE = /^(?:yes|no|yep|yup|nope|ok|okay|sure|thanks|thank you|got it|go ahead|do it|proceed|continue|skip|cancel|approve|approved|dismiss|done|retry|refresh|all|\d+|yes\s+\d+|no\s+\d+|approve\s+\d+|cancel\s+\d+)[.!?\s]*$/i;
const BROAD_PORTFOLIO_RE = /\b(?:all\s+projects|every\s+project|everything|audit\s+all|full\s+audit|daily\s+brief|morning\s+brief|evening\s+brief|portfolio\s+overview|all\s+open\s+prs|all\s+requests)\b/i;
const STATUS_OR_FOLLOWUP_RE = /\b(?:status|update|progress|where\s+is|where's|how\s+is|how's|did\b|has\b|is\b.+\b(?:done|ready|merged|shipped|live|published|blocked|stuck)|what's\s+happening|whats\s+happening|follow\s*up|check\s+(?:on|in))\b/i;

const STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her",
  "was", "one", "our", "out", "day", "get", "has", "him", "his", "how", "its",
  "may", "new", "now", "old", "see", "two", "way", "who", "boy", "did", "let",
  "put", "say", "she", "too", "use", "any", "ask", "got", "run", "try", "yet",
  "what", "whats", "when", "where", "wheres", "which", "while", "with", "from",
  "that", "this", "have", "been", "were", "will", "would", "could", "should",
  "there", "their", "they", "them", "your", "mine", "ours", "about", "status",
  "update", "check", "please", "open", "thread", "project", "projects", "agent",
  "agents", "supervisor", "send", "make", "fix", "work", "working", "done",
  "latest", "current", "right", "today", "week", "going", "still", "need",
  "needs", "show", "tell", "give", "into", "some", "more", "just", "like",
  "want", "know", "look", "also", "then", "than", "very", "here", "does",
  "dont", "cant", "wont", "isnt", "arent", "back", "over", "down", "good",
  "help", "keep", "next", "only", "real", "same", "take", "that", "time",
  "very", "yeah", "okay", "sure", "thing", "things", "stuff", "issue", "problem",
  "build", "merge", "merged", "ship", "shipped", "deploy", "deployed", "ready",
  "blocked", "stuck", "progress", "follow", "again", "start", "finish", "review"
]);

const SHORT_DOMAIN_TOKENS = new Set([
  "bb", "qa", "pr", "ui", "ux", "ci", "cd", "lb", "ai", "ml", "db", "os",
  "ios", "mac", "seo", "ads", "sdk", "api", "dpa", "msa", "nda", "sow", "soc",
  "bob", "g2", "sql", "sso", "cdn", "dns", "aws", "gcp", "pdf", "sla"
]);

const GENERIC_LONG_TOKENS = new Set([
  "request", "requests", "message", "messages", "session", "sessions", "thread",
  "threads", "change", "changes", "feature", "features", "button", "buttons",
  "screen", "screens", "settings", "service", "system", "version", "release",
  "branch", "commit", "config", "default", "support", "missing", "broken",
  "failed", "failure", "running", "waiting", "pending", "active", "closed",
  "already", "always", "before", "after", "should", "without", "through",
  "between", "around", "because", "though", "really", "actually", "getting",
  "looking", "checking", "sending", "making", "fixing", "moving", "started",
  "finished", "updated", "checked", "summary", "details", "context", "general",
  "question", "answer", "answers", "option", "options", "decision", "approval"
]);

const APPROVAL_LINE_RE = /(?:^|\n)[^\n]*(?:\byes\s+\d{1,5}\b|\bno\s+\d{1,5}\b|\bhow to answer\s*:|\breply\s+["“]?(?:\d|yes|no))/i;
const DAY_MS = 24 * 60 * 60 * 1000;

function extractPrRefs(text) {
  const out = new Set();
  const s = String(text ?? "");
  let m;
  PR_REF_RE.lastIndex = 0;
  while ((m = PR_REF_RE.exec(s)) !== null) {
    out.add(m[1].toLowerCase());
    const numOnly = m[1].match(/#\d+$/)?.[0];
    if (numOnly) out.add(numOnly);
  }
  return out;
}

function extractThreadKeys(text) {
  const out = new Set();
  const s = String(text ?? "");
  let m;
  THREAD_KEY_RE.lastIndex = 0;
  while ((m = THREAD_KEY_RE.exec(s)) !== null) {
    out.add(m[1]);
  }
  return out;
}

function tokenizeDistinctive(text) {
  const cleaned = String(text ?? "")
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9_/-]+/g, " ");
  const out = new Set();
  for (const raw of cleaned.split(/\s+/)) {
    const token = raw.replace(/^[_/-]+|[_/-]+$/g, "");
    if (!token) continue;
    // Also split camel/slash/hyphen segments so "bb-recorder" matches "bb" & "recorder".
    const parts = token.includes("/") || token.includes("-") || token.includes("_")
      ? [token, ...token.split(/[/_-]+/)]
      : [token];
    for (const part of parts) {
      if (!part) continue;
      if (part.length === 2 || part.length === 3) {
        if (SHORT_DOMAIN_TOKENS.has(part)) out.add(part);
        continue;
      }
      if (part.length < 4 || STOPWORDS.has(part) || /^\d+$/.test(part)) continue;
      out.add(part);
    }
  }
  return out;
}

function hasStrongSingleToken(token) {
  return token.length >= 6 && !STOPWORDS.has(token) && !GENERIC_LONG_TOKENS.has(token);
}

function splitParagraphsPreservingFences(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let current = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (!inFence && !line.trim()) {
      if (current.length) {
        blocks.push(current.join("\n").trim());
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length) {
    blocks.push(current.join("\n").trim());
  }
  return blocks.filter(Boolean);
}

/**
 * Splits a Supervisor reply or proactive update into a crisp main-feed body
 * and optional deeper supporting context tucked inside the message's thread.
 */
export function splitMainAndThreadDetail(rawText, { autoSplitProactive = false, maxMainChars = 480 } = {}) {
  const text = String(rawText ?? "").replace(/\r\n/g, "\n").trim();
  if (!text) return { mainText: "", detailText: null };

  const delimiterMatch = THREAD_DETAIL_DELIMITER_RE.exec(text);
  if (delimiterMatch) {
    const before = text.slice(0, delimiterMatch.index).trim();
    const after = text
      .slice(delimiterMatch.index + delimiterMatch[0].length)
      .replace(THREAD_DETAIL_DELIMITER_GLOBAL_RE, "")
      .trim();
    if (before && after) {
      return { mainText: before, detailText: after };
    }
    return {
      mainText: text.replace(THREAD_DETAIL_DELIMITER_GLOBAL_RE, "").trim(),
      detailText: null
    };
  }

  if (!autoSplitProactive || text.length <= maxMainChars) {
    return { mainText: text, detailText: null };
  }

  const blocks = splitParagraphsPreservingFences(text);
  if (blocks.length < 2) {
    return { mainText: text, detailText: null };
  }

  // Keep the leading 1-2 short blocks within budget on the main feed.
  const mainBlocks = [];
  let charTotal = 0;
  for (let i = 0; i < blocks.length && mainBlocks.length < 2; i += 1) {
    const block = blocks[i];
    if (i === 0) {
      mainBlocks.push(block);
      charTotal += block.length;
      continue;
    }
    if (charTotal + 2 + block.length <= maxMainChars) {
      mainBlocks.push(block);
      charTotal += 2 + block.length;
    } else {
      break;
    }
  }

  // Preserve any explicit approval / "How to answer" lines on the main feed so
  // the owner never misses a decision prompt tucked in the thread.
  const included = new Set(mainBlocks);
  const trailingActionBlocks = [];
  for (const block of blocks) {
    if (included.has(block)) continue;
    if (APPROVAL_LINE_RE.test(block) && block.length <= 280) {
      trailingActionBlocks.push(block);
    }
  }
  const combinedMain = [...mainBlocks, ...trailingActionBlocks].join("\n\n").trim();
  if (!combinedMain || combinedMain.length > maxMainChars + 280) {
    return { mainText: text, detailText: null };
  }
  // Only split when the thread holds materially more context than the summary.
  if (text.length < combinedMain.length + 100) {
    return { mainText: text, detailText: null };
  }
  return {
    mainText: combinedMain,
    detailText: text
  };
}

/**
 * Matches a main-channel owner follow-up message against recent/open Requests
 * so the conversation stays automatically threaded to the right Request root.
 */
export function matchOwnerMessageToRequestThread({
  text,
  requests = [],
  focusedCardId = null,
  focusedThreadKey = null,
  now = Date.now()
} = {}) {
  const raw = String(text ?? "").trim();
  if (!raw || raw.length < 6 || !Array.isArray(requests) || requests.length === 0) {
    return null;
  }
  if (SHORT_ACK_OR_PICK_RE.test(raw) || BROAD_PORTFOLIO_RE.test(raw)) {
    return null;
  }

  const nowMs = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const maxClosedAgeMs = 14 * DAY_MS;
  const queryPrs = extractPrRefs(raw);
  const queryThreadKeys = extractThreadKeys(raw);
  if (focusedThreadKey) queryThreadKeys.add(String(focusedThreadKey).trim());
  const queryTokens = tokenizeDistinctive(raw);
  const isStatusQuery = STATUS_OR_FOLLOWUP_RE.test(raw);
  const hasExplicitFocus = Boolean((focusedCardId && String(focusedCardId).trim()) || (focusedThreadKey && String(focusedThreadKey).trim()));

  const scored = [];
  const seenRoots = new Set();

  for (const req of requests) {
    if (!req || typeof req !== "object") continue;
    const rootMessageId = typeof req.rootMessageId === "string" && req.rootMessageId.trim()
      ? req.rootMessageId.trim()
      : (typeof req.messageId === "string" && req.messageId.trim() ? req.messageId.trim() : null);
    if (!rootMessageId || !/^[\w-]{1,200}$/.test(rootMessageId)) continue;

    const stage = String(req.stage ?? req.status ?? "").toLowerCase();
    const isDone = stage === "done" || stage === "dismissed" || stage === "closed";
    const isDismissed = stage === "dismissed" || req.status === "dismissed";
    const updatedMs = Date.parse(req.updatedAt ?? req.createdAt ?? "");
    const recentEnough = !Number.isFinite(updatedMs) || (nowMs - updatedMs) <= maxClosedAgeMs;

    const reqPrs = extractPrRefs(req.prRef ?? "");
    let prHit = false;
    for (const pr of queryPrs) {
      if (reqPrs.has(pr)) {
        prHit = true;
        break;
      }
    }
    const reqThreadKey = typeof req.threadKey === "string" ? req.threadKey.trim() : "";
    const threadKeyHit = Boolean(reqThreadKey && queryThreadKeys.has(reqThreadKey));
    const cardHit = Boolean(focusedCardId && req.questionId && String(req.questionId) === String(focusedCardId));

    // Skip dismissed requests unless directly referenced by PR / threadKey / card.
    if (isDismissed && !prHit && !threadKeyHit && !cardHit) continue;
    // Skip old closed requests unless directly referenced.
    if (isDone && !recentEnough && !prHit && !threadKeyHit && !cardHit) continue;
    // Never hijack explicit card/thread focus with a weaker keyword guess.
    if (hasExplicitFocus && !threadKeyHit && !cardHit && !prHit) continue;

    let score = 0;
    let reason = null;
    if (prHit) {
      score = 100;
      reason = "pr";
    } else if (threadKeyHit || cardHit) {
      score = 95;
      reason = threadKeyHit ? "thread_key" : "question";
    } else {
      const candidateText = [
        req.summary,
        req.latestSummary,
        req.project && req.project !== "General" ? req.project : "",
        req.theme,
        req.prRef,
        req.threadTitle
      ].filter(Boolean).join(" ");
      const reqTokens = tokenizeDistinctive(candidateText);
      const projTokens = req.project && req.project !== "General" ? tokenizeDistinctive(req.project) : new Set();

      const matched = [];
      let projectMatch = false;
      for (const t of queryTokens) {
        if (reqTokens.has(t)) {
          matched.push(t);
          if (projTokens.has(t)) projectMatch = true;
        }
      }

      if (matched.length >= 2) {
        score = 40 + 15 * matched.length;
        if (isStatusQuery) score += 10;
        if (!isDone) score += 8;
        if (projectMatch) score += 10;
        reason = "keywords";
      } else if (matched.length === 1 && isStatusQuery && hasStrongSingleToken(matched[0])) {
        score = 52 + (!isDone ? 6 : 0) + (projectMatch ? 8 : 0);
        reason = "keyword_status";
      }
    }

    if (score >= 55) {
      // Deduplicate exact same root keeping highest score.
      if (seenRoots.has(rootMessageId)) {
        const existing = scored.find((item) => item.rootMessageId === rootMessageId);
        if (existing && score > existing.score) {
          existing.score = score;
          existing.reason = reason;
          existing.req = req;
        }
        continue;
      }
      seenRoots.add(rootMessageId);
      scored.push({ rootMessageId, score, reason, req, updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0 });
    }
  }

  if (scored.length === 0) return null;
  scored.sort((a, b) => (b.score - a.score) || (b.updatedMs - a.updatedMs));
  const best = scored[0];
  const second = scored[1] ?? null;
  if (second && (best.score - second.score) < 12) {
    return null;
  }

  return {
    rootMessageId: best.rootMessageId,
    requestId: best.req.id ?? null,
    title: typeof best.req.summary === "string" && best.req.summary.trim()
      ? best.req.summary.trim().slice(0, 120)
      : null,
    project: typeof best.req.project === "string" && best.req.project.trim()
      ? best.req.project.trim()
      : null,
    threadKey: typeof best.req.threadKey === "string" && best.req.threadKey.trim()
      ? best.req.threadKey.trim()
      : null,
    score: best.score,
    reason: best.reason
  };
}
