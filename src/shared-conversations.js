import { imageHistoryPreview } from "./message-attachments.js";
import { createHash, randomUUID } from "node:crypto";
import { lifelogState, moments } from "./conversation-lifelog.js";
import { sanitizeDispatchedAgents } from "./dispatched-agents.js";
import { MEDIA_ID_RE } from "./media-store.js";
import { sanitizeStoredReplySpans } from "./reply-spans.js";

const HUB_MEDIA_URL_RE = /^\/api\/media\/(med_[a-f0-9]{16,32})(?:\?mt=[A-Za-z0-9._-]+)?$/;
const SAFE_MEDIA_MIME_RE = /^(?:image\/(png|jpeg|webp|gif)|video\/(mp4|quicktime|webm|x-m4v)|text\/html)$/i;
const SAFE_MEDIA_TYPES = new Set(["image", "video", "html"]);
const MAX_VISUAL_MEDIA = 12;

function sanitizeVisualMediaUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (HUB_MEDIA_URL_RE.test(trimmed)) return trimmed;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  return parsed.href;
}

export function normalizeVisualMedia(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const url = sanitizeVisualMediaUrl(item.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const hubMatch = HUB_MEDIA_URL_RE.exec(url);
    const id = typeof item.id === "string" && MEDIA_ID_RE.test(item.id.trim())
      ? item.id.trim()
      : (typeof item.mediaId === "string" && MEDIA_ID_RE.test(item.mediaId.trim())
          ? item.mediaId.trim()
          : (hubMatch ? hubMatch[1] : null));
    const label = typeof item.label === "string" && item.label.trim()
      ? item.label.trim().slice(0, 200)
      : null;
    const kind = typeof item.kind === "string" && item.kind.trim()
      ? item.kind.trim().slice(0, 40)
      : null;
    const pairGroupId = typeof item.pairGroupId === "string" && item.pairGroupId.trim()
      ? item.pairGroupId.trim().slice(0, 80)
      : null;
    const rawMimeFull = typeof item.mimeType === "string" ? item.mimeType.trim().toLowerCase() : "";
    const rawMimeBase = rawMimeFull.split(";")[0].trim();
    const mimeType = SAFE_MEDIA_MIME_RE.test(rawMimeBase)
      ? (rawMimeBase === "text/html" && rawMimeFull.includes("charset=utf-8") ? "text/html; charset=utf-8" : rawMimeBase)
      : null;
    const rawMediaType = typeof item.mediaType === "string" ? item.mediaType.trim().toLowerCase() : "";
    const mediaType = SAFE_MEDIA_TYPES.has(rawMediaType) ? rawMediaType : null;
    const tailscaleUrl = sanitizeVisualMediaUrl(item.tailscaleUrl);
    const previewUrl = sanitizeVisualMediaUrl(item.previewUrl);
    const byteSize = Number.isSafeInteger(item.byteSize) && item.byteSize >= 0
      ? item.byteSize
      : (Number.isSafeInteger(item.bytes) && item.bytes >= 0 ? item.bytes : null);
    out.push({
      ...(id ? { id } : {}),
      url,
      ...(mediaType ? { mediaType } : {}),
      ...(tailscaleUrl ? { tailscaleUrl } : {}),
      ...(previewUrl ? { previewUrl } : {}),
      ...(byteSize !== null ? { byteSize } : {}),
      ...(label ? { label } : {}),
      ...(kind ? { kind } : {}),
      ...(pairGroupId ? { pairGroupId } : {}),
      ...(mimeType ? { mimeType } : {})
    });
    if (out.length >= MAX_VISUAL_MEDIA) break;
  }
  return out;
}

const MAX_DECISION_CARDS = 6;
const DECISION_CARD_KINDS = new Set(["before_after", "approval", "choice", "visual_compare", "secret_request"]);
const DECISION_BADGE_TONES = new Set(["good", "warn", "danger", "neutral"]);
const DECISION_OPTION_STYLES = new Set(["primary", "secondary", "destructive"]);
const RESOLVED_DECISION_STATUSES = new Set(["approved", "canceled", "denied", "completed", "superseded", "failed", "expired", "answered", "closed"]);
const APPROVAL_CARD_ID_RE = /^approval-(\d{1,6})$/;
const APPROVAL_OPTION_YES_RE = /\byes\s+(\d{1,6})\b/i;
const STALE_STATUS_BADGE_RE = /^(?:not yet run|moved\s*[—–-]\s*re-confirm)$/i;
const CODE_BADGE_RE = /^code\s+\d{1,6}$/i;

function approvalCodeForCard(card) {
  const idMatch = APPROVAL_CARD_ID_RE.exec(String(card?.id ?? "").trim());
  if (idMatch) return idMatch[1];
  for (const opt of card?.options ?? []) {
    const optMatch = APPROVAL_OPTION_YES_RE.exec(String(opt?.reply ?? ""));
    if (optMatch) return optMatch[1];
  }
  return null;
}

export function reconcileLiveDecisionCards(decisionCards, pendingApprovalsMeta, pendingActionsStore, fleetStore = null, fleetState = null) {
  const hasPendingStore = Boolean(pendingActionsStore && typeof pendingActionsStore.get === "function");
  const hasFleetStore = Boolean(fleetStore && typeof fleetStore.question === "function");
  const fleetAuthoritative = Boolean(
    fleetState
    && typeof fleetState === "object"
    && fleetState.questionsAuthoritative !== false
    && (Array.isArray(fleetState.cards) || Array.isArray(fleetState.questions))
  );
  if (!Array.isArray(decisionCards) || decisionCards.length === 0 || (!hasPendingStore && !hasFleetStore && !fleetAuthoritative)) {
    return decisionCards;
  }
  const byCode = new Map();
  for (const meta of Array.isArray(pendingApprovalsMeta) ? pendingApprovalsMeta : []) {
    const code = meta?.code != null ? String(meta.code).trim() : "";
    if (code && typeof meta?.id === "string" && meta.id) {
      byCode.set(code, meta);
    }
  }

  const openQuestionIds = new Set();
  const closedQuestionsById = new Map();
  const openCardIds = new Set();
  const openThreadKeys = new Set();
  if (fleetAuthoritative) {
    for (const q of Array.isArray(fleetState.questions) ? fleetState.questions : []) {
      if (!q?.id) continue;
      if (q.status === "open" || q.needsYou === true) {
        openQuestionIds.add(String(q.id));
        if (q.threadKey) openThreadKeys.add(String(q.threadKey));
        for (const tk of Array.isArray(q.threadKeys) ? q.threadKeys : []) {
          if (tk) openThreadKeys.add(String(tk));
        }
      } else {
        closedQuestionsById.set(String(q.id), String(q.status ?? "closed"));
      }
    }
    for (const c of Array.isArray(fleetState.cards) ? fleetState.cards : []) {
      if (!c) continue;
      if (c.needsYou === false) continue;
      if (c.id) openCardIds.add(String(c.id));
      if (c.questionId) openQuestionIds.add(String(c.questionId));
      if (c.threadKey) openThreadKeys.add(String(c.threadKey));
      for (const tk of Array.isArray(c.threadKeys) ? c.threadKeys : []) {
        if (tk) openThreadKeys.add(String(tk));
      }
    }
  }

  const applyResolved = (card, resolvedStatus, liveBadge) => {
    let replaced = false;
    const nextBadges = (Array.isArray(card.badges) ? card.badges : []).map((badge) => {
      if (STALE_STATUS_BADGE_RE.test(String(badge?.label ?? "").trim())) {
        replaced = true;
        return liveBadge;
      }
      if (CODE_BADGE_RE.test(String(badge?.label ?? "").trim()) && badge?.tone === "warn") {
        return { ...badge, tone: "neutral" };
      }
      return badge;
    });
    if (!replaced && nextBadges.length < 4) nextBadges.push(liveBadge);
    const { options: _droppedOptions, ...rest } = card;
    return { ...rest, badges: nextBadges.slice(0, 4), resolvedStatus };
  };

  return decisionCards.map((card) => {
    if (!card || card.resolvedStatus) return card;
    const cardId = typeof card.id === "string" ? card.id.trim() : "";
    if (card.questionId) {
      if (hasFleetStore) {
        const q = fleetStore.question(card.questionId);
        if (!q || q.status !== "open") {
          const resolvedStatus = q?.status === "answered" ? "answered" : q?.status === "dismissed" ? "dismissed" : "closed";
          const liveBadge = resolvedStatus === "answered"
            ? { label: "Answered", tone: "good" }
            : resolvedStatus === "dismissed"
              ? { label: "Dismissed", tone: "neutral" }
              : { label: "Closed", tone: "neutral" };
          return applyResolved(card, resolvedStatus, liveBadge);
        }
      } else if (fleetAuthoritative && !openQuestionIds.has(String(card.questionId))) {
        const qStatus = closedQuestionsById.get(String(card.questionId));
        const resolvedStatus = qStatus === "answered" ? "answered" : qStatus === "dismissed" ? "dismissed" : "closed";
        const liveBadge = resolvedStatus === "answered"
          ? { label: "Answered", tone: "good" }
          : resolvedStatus === "dismissed"
            ? { label: "Dismissed", tone: "neutral" }
            : { label: "Handled", tone: "neutral" };
        return applyResolved(card, resolvedStatus, liveBadge);
      }
    } else if (
      fleetAuthoritative
      && Array.isArray(fleetState.cards)
      && (cardId.startsWith("syn-") || cardId.startsWith("ac-") || cardId.startsWith("q-"))
    ) {
      const tk = typeof card.targetThreadKey === "string" ? card.targetThreadKey.trim() : "";
      if (!openCardIds.has(cardId) && (!tk || !openThreadKeys.has(tk))) {
        return applyResolved(card, "closed", { label: "Handled", tone: "neutral" });
      }
    }
    if (!hasPendingStore || byCode.size === 0) return card;
    const code = approvalCodeForCard(card);
    if (!code) return card;
    const meta = byCode.get(code);
    if (!meta) return card;
    const action = pendingActionsStore.get(meta.id) ?? null;
    let resolvedStatus;
    let liveBadge;
    if (!action) {
      resolvedStatus = "closed";
      liveBadge = { label: "Closed", tone: "neutral" };
    } else if (action.status === "pending") {
      return card;
    } else if (action.status === "approved" && action.error != null) {
      resolvedStatus = "failed";
      liveBadge = { label: "Failed", tone: "danger" };
    } else if (action.status === "approved") {
      resolvedStatus = "approved";
      liveBadge = { label: "Approved", tone: "good" };
    } else if (action.status === "denied" && /^superseded\b/i.test(String(action.error ?? ""))) {
      resolvedStatus = "completed";
      liveBadge = { label: "Completed", tone: "good" };
    } else if (action.status === "denied") {
      resolvedStatus = "canceled";
      liveBadge = { label: "Canceled", tone: "neutral" };
    } else if (action.status === "expired") {
      resolvedStatus = "expired";
      liveBadge = { label: "Expired", tone: "neutral" };
    } else if (action.status === "executing") {
      resolvedStatus = "approved";
      liveBadge = { label: "Running…", tone: "neutral" };
    } else {
      resolvedStatus = "closed";
      liveBadge = { label: "Closed", tone: "neutral" };
    }
    return applyResolved(card, resolvedStatus, liveBadge);
  });
}

function normalizeComparisonSide(raw, fallbackLabel) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const label = typeof raw.label === "string" && raw.label.trim()
    ? raw.label.trim().slice(0, 60)
    : fallbackLabel;
  const points = Array.isArray(raw.points)
    ? raw.points
        .filter((p) => typeof p === "string" && p.trim())
        .map((p) => p.trim().slice(0, 160))
        .slice(0, 5)
    : [];
  if (points.length === 0) return null;
  return { label, points };
}

function shortCardHash(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, 12);
}

function clampCardText(raw, max) {
  const cleaned = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned || !max || cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * Formats proactive Supervisor messages into readable paragraphs instead of
 * one unbroken wall of text, and strips third-person self-referential lines
 * telling the owner to "loop him/her/them in".
 */
export function formatProactiveStructure(textBody) {
  let out = String(textBody ?? "").replace(/\r\n?/g, "\n").trim();
  if (!out) return out;
  // Strip hallucinated third-person self-referential sentences ("Since it's Spencer's call, you may want to loop him in.").
  out = out.replace(/[ \t]*Since it['’]s [A-Z][a-z]+(?: [A-Z][a-z]+)?['’]s call,\s*you may want to loop (?:him|her|them) in\.?/gi, "");
  // Separate leading bold headline from inline prose on the same line.
  out = out.replace(/^(\*\*[^*\n]{4,140}\*\*)[ \t]+(?=\S)/, "$1\n\n");
  // Break inline **Decision:** / **Next:** / **How to answer:** onto their own paragraphs.
  out = out.replace(/([^\n])[ \t]+(\*\*(?:Decision|Next|How to answer):\*\*)/gi, "$1\n\n$2");
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Fallback synthesizer for proactive and interactive Supervisor messages that
 * ask the owner to pick between numbered choices (1./2./3.) or quoted options
 * after "How to answer:" without already carrying structured decisionCards.
 */
export function synthesizeDecisionCardsFromProactiveText(textBody, { messageId = null, targetThreadKey = null } = {}) {
  const raw = formatProactiveStructure(textBody);
  if (!raw) return [];

  // 0) Multi-question blocks with bulleted/indented sub-options (e.g.
  //    "1. **Which replacement should I use?**\n- 1) Staging (recommended)\n- 2) ...").
  const lines = raw.split("\n");
  const blocks = [];
  let current = null;
  for (const line of lines) {
    const qMatch = /^\s*(?:\d+[.)]\s*\*\*([^*\n]{3,160}?)\*\*|\*\*Question\s+\d+:\*\*\s*([^\n]{3,160}?))(?:\s|$)/i.exec(line);
    if (qMatch) {
      if (current) blocks.push(current);
      const qTitle = (qMatch[1] ?? qMatch[2] ?? "").replace(/\*{1,2}/g, "").trim();
      current = qTitle ? { title: qTitle, options: [] } : null;
      continue;
    }
    if (!current) continue;
    if (/^\s*\*\*(?:how\s+to\s+answer|next|decision|note)\s*:/i.test(line) || /^\s*(?:reply\s+with|pick\s+an\s+option)/i.test(line)) {
      blocks.push(current);
      current = null;
      continue;
    }
    const optMatch = /^\s*(?:[-*•]\s*)?\d+[.)]\s+(.+?)\s*$/.exec(line);
    if (optMatch) {
      const optText = optMatch[1].replace(/\*{1,2}/g, "").replace(/\s+/g, " ").trim();
      if (optText) current.options.push(optText);
    }
  }
  if (current) blocks.push(current);
  const validBlocks = blocks.filter((b) => b.options.length >= 2).slice(0, 4);
  if (
    validBlocks.length >= 2
    || (validBlocks.length === 1 && /\b(?:how\s+to\s+answer\s*:|reply\s+with\s+your\s+choice|pick\s+an\s+option)\b/i.test(raw))
  ) {
    const multiCards = validBlocks.map((block, idx) => {
      const recIdx = block.options.findIndex((o) => /\brecommended\b/i.test(o));
      const primaryIdx = recIdx >= 0 ? recIdx : 0;
      const options = block.options.slice(0, 5).map((opt, oi) => {
        let cleanLabel = opt;
        if (cleanLabel.length > 56) {
          const parenIdx = cleanLabel.indexOf(" (");
          if (parenIdx >= 8) cleanLabel = cleanLabel.slice(0, parenIdx).trim();
        }
        return {
          label: clampCardText(`${oi + 1}. ${cleanLabel}`, 60),
          reply: validBlocks.length > 1 ? `Question ${idx + 1}: ${oi + 1}` : String(oi + 1),
          style: oi === primaryIdx ? "primary" : "secondary"
        };
      });
      const title = validBlocks.length > 1
        ? `Q${idx + 1}: ${clampCardText(block.title, 95)}`
        : clampCardText(block.title, 120);
      return {
        id: `syn-${shortCardHash(`${messageId ?? ""}:q${idx}:${block.title}`)}`,
        title,
        kind: "choice",
        ...(targetThreadKey ? { targetThreadKey } : {}),
        options
      };
    });
    const normalizedMulti = normalizeDecisionCards(multiCards);
    if (normalizedMulti.length > 0) return normalizedMulti;
  }

  if (!/\bhow\s+to\s+answer\s*:/i.test(raw)) return [];
  const boldHead = /^\s*\*\*([^*\n]{3,120}?)\*\*/.exec(raw);
  const lineHead = /^\s*\*{0,2}([^\n*]{3,120}?)\*{0,2}(?:\n|$)/.exec(raw);
  const title = clampCardText((boldHead?.[1] ?? lineHead?.[1] ?? "Choose an option").trim(), 120);
  const options = [];

  // 1) Numbered list items: "1. Option A\n2. Option B\n3. Option C"
  const numberedMatches = [...raw.matchAll(/(?:^|\n)\s*(\d+)\.\s+([^\n]{2,100})/g)];
  if (numberedMatches.length >= 2 && numberedMatches.length <= 5) {
    for (let i = 0; i < numberedMatches.length; i += 1) {
      const num = numberedMatches[i][1];
      const text = numberedMatches[i][2].replace(/\*{1,2}/g, "").trim();
      if (!text) continue;
      options.push({
        label: clampCardText(`${num}. ${text}`, 60),
        reply: num,
        style: i === 0 ? "primary" : "secondary"
      });
    }
  }

  // 2) Quoted reply options inside the "**How to answer:**" line (double, curly, single, or backtick quotes).
  if (options.length < 2) {
    options.length = 0;
    const howLine = /(?:\*{0,2})how\s+to\s+answer\s*:(?:\*{0,2})([^\n]+)/i.exec(raw)?.[1] ?? "";
    const quoted = [];
    const quoteRe = /"([^"\n]{1,60})"|“([^”\n]{1,60})”|`([^`\n]{1,60})`|(?<![A-Za-z0-9])'([^'\n]{1,60})'(?![A-Za-z0-9])/g;
    const rawMatches = [];
    let m;
    while ((m = quoteRe.exec(howLine)) !== null) {
      const val = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").trim();
      if (!val || quoted.includes(val)) continue;
      quoted.push(val);
      rawMatches.push({ val, end: quoteRe.lastIndex });
      if (quoted.length >= 5) break;
    }
    if (quoted.length >= 2) {
      for (let i = 0; i < rawMatches.length; i += 1) {
        const { val, end } = rawMatches[i];
        let label = clampCardText(val, 60);
        if (/^[1-5a-e]$/i.test(val)) {
          const nextStart = i + 1 < rawMatches.length ? howLine.indexOf(rawMatches[i + 1].val, end) : howLine.length;
          const tailSlice = howLine.slice(end, nextStart > end ? nextStart : howLine.length);
          const cleanedTail = tailSlice
            .replace(/^\s*[,;:.]?\s*/, "")
            .replace(/\s*(?:,\s*or|\bor|;|\.)\s*["“'`]?\s*$/i, "")
            .replace(/\s*\.\s*.*$/, "")
            .replace(/^(?:to|if\s+you['’]d\s+rather|if\s+you\s+want\s+to|if\s+you\s+prefer\s+to|for)\s+/i, "")
            .replace(/\*{1,2}/g, "")
            .replace(/\s+/g, " ")
            .trim();
          if (cleanedTail.length >= 4) {
            const desc = cleanedTail[0].toUpperCase() + cleanedTail.slice(1);
            label = clampCardText(`${val}. ${desc}`, 60);
          }
        }
        options.push({
          label,
          reply: val,
          style: i === 0 ? "primary" : "secondary"
        });
      }
    }
  }

  if (options.length < 2) return [];
  return normalizeDecisionCards([{
    id: `syn-${shortCardHash(`${messageId ?? ""}:${title}`)}`,
    title,
    kind: "choice",
    ...(targetThreadKey ? { targetThreadKey } : {}),
    options
  }]);
}

function sanitizeCompiledDecisionOption(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const label = typeof o.label === "string" ? o.label.trim().slice(0, 200) : "";
  const replyRaw = typeof o.reply === "string" && o.reply.trim()
    ? o.reply
    : (typeof o.value === "string" ? o.value : "");
  const reply = replyRaw.trim().slice(0, 500);
  if (!label || !reply) return null;
  const st = String(o.style ?? "").trim().toLowerCase();
  const out = {
    label,
    reply,
    style: DECISION_OPTION_STYLES.has(st) ? st : "secondary"
  };
  if (typeof o.id === "string" && o.id.trim()) out.id = o.id.trim().slice(0, 120);
  if (typeof o.value === "string" && o.value.trim()) out.value = o.value.trim().slice(0, 500);
  for (const field of ["summary", "tradeoffs", "consequence", "after", "undoHow", "recommendedBecause", "inputPrompt"]) {
    if (typeof o[field] === "string" && o[field].trim()) out[field] = o[field].trim().slice(0, 4000);
  }
  if (["easy", "hard", "impossible"].includes(o.undo)) out.undo = o.undo;
  if (typeof o.adminBypass === "boolean") out.adminBypass = o.adminBypass;
  if (typeof o.recommended === "boolean") out.recommended = o.recommended;
  if (typeof o.requiresInput === "boolean") out.requiresInput = o.requiresInput;
  return out;
}

function sanitizeCompiledDecision(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const status = ["ready", "enriching", "auto_handled", "unreachable"].includes(raw.status) ? raw.status : null;
  const verdict = ["needs_owner", "auto_handle", "duplicate_or_resolved"].includes(raw.verdict) ? raw.verdict : null;
  if (!status && !verdict && typeof raw.title !== "string" && typeof raw.ask !== "string") return null;
  const copyStr = (v, max = 8000) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const out = {
    ...(Number.isSafeInteger(raw.version) ? { version: raw.version } : {}),
    ...(copyStr(raw.questionId, 120) ? { questionId: copyStr(raw.questionId, 120) } : {}),
    ...(copyStr(raw.threadKey, 200) ? { threadKey: copyStr(raw.threadKey, 200) } : {}),
    ...(status ? { status } : {}),
    ...(verdict ? { verdict } : {}),
    ...(copyStr(raw.compiledAt, 64) ? { compiledAt: copyStr(raw.compiledAt, 64) } : {}),
    ...(copyStr(raw.sourceHash, 128) ? { sourceHash: copyStr(raw.sourceHash, 128) } : {}),
    ...(copyStr(raw.project, 200) ? { project: copyStr(raw.project, 200) } : {}),
    ...(copyStr(raw.subchannel, 200) ? { subchannel: copyStr(raw.subchannel, 200) } : {}),
    ...(copyStr(raw.title, 300) ? { title: copyStr(raw.title, 300) } : {}),
    ...(copyStr(raw.situation, 16000) ? { situation: copyStr(raw.situation, 16000) } : {}),
    ...(copyStr(raw.blocker, 8000) ? { blocker: copyStr(raw.blocker, 8000) } : {}),
    ...(copyStr(raw.ask, 4000) ? { ask: copyStr(raw.ask, 4000) } : {}),
    ...(copyStr(raw.goal, 4000) ? { goal: copyStr(raw.goal, 4000) } : {})
  };
  if (raw.pr && typeof raw.pr === "object" && !Array.isArray(raw.pr)) {
    const prUrl = sanitizeVisualMediaUrl(raw.pr.url);
    out.pr = {
      ...(copyStr(raw.pr.ref, 200) ? { ref: copyStr(raw.pr.ref, 200) } : {}),
      ...(copyStr(raw.pr.repo, 200) ? { repo: copyStr(raw.pr.repo, 200) } : {}),
      ...(Number.isSafeInteger(raw.pr.number) ? { number: raw.pr.number } : {}),
      ...(prUrl ? { url: prUrl } : {}),
      ...(copyStr(raw.pr.title, 500) ? { title: copyStr(raw.pr.title, 500) } : {}),
      ...(copyStr(raw.pr.state, 40) ? { state: copyStr(raw.pr.state, 40) } : {}),
      ...(typeof raw.pr.isDraft === "boolean" ? { isDraft: raw.pr.isDraft } : {}),
      ...(copyStr(raw.pr.headRef, 200) ? { headRef: copyStr(raw.pr.headRef, 200) } : {}),
      ...(copyStr(raw.pr.baseRef, 200) ? { baseRef: copyStr(raw.pr.baseRef, 200) } : {}),
      ...(copyStr(raw.pr.ciState, 60) ? { ciState: copyStr(raw.pr.ciState, 60) } : {}),
      ...(copyStr(raw.pr.mergeStateStatus, 60) ? { mergeStateStatus: copyStr(raw.pr.mergeStateStatus, 60) } : {}),
      ...(copyStr(raw.pr.reviewDecision, 60) ? { reviewDecision: copyStr(raw.pr.reviewDecision, 60) } : {}),
      ...(Number.isSafeInteger(raw.pr.unresolvedThreads) ? { unresolvedThreads: raw.pr.unresolvedThreads } : {}),
      ...(copyStr(raw.pr.userStory, 8000) ? { userStory: copyStr(raw.pr.userStory, 8000) } : {}),
      ...(copyStr(raw.pr.diffSummary, 8000) ? { diffSummary: copyStr(raw.pr.diffSummary, 8000) } : {})
    };
  }
  if (Array.isArray(raw.options)) {
    out.options = raw.options.map(sanitizeCompiledDecisionOption).filter(Boolean).slice(0, 8);
  }
  if (raw.recommendation && typeof raw.recommendation === "object" && !Array.isArray(raw.recommendation)) {
    out.recommendation = {
      optionValue: copyStr(raw.recommendation.optionValue, 500),
      label: copyStr(raw.recommendation.label, 200),
      rationale: copyStr(raw.recommendation.rationale, 4000),
      confidence: ["high", "medium", "low", "none"].includes(raw.recommendation.confidence)
        ? raw.recommendation.confidence
        : "none"
    };
  }
  if (Array.isArray(raw.media)) {
    out.media = normalizeVisualMedia(raw.media);
  }
  if (Array.isArray(raw.links)) {
    out.links = raw.links
      .filter((l) => l && typeof l === "object" && typeof l.url === "string")
      .map((l) => {
        const cleanUrl = sanitizeVisualMediaUrl(l.url);
        if (!cleanUrl) return null;
        return {
          label: copyStr(l.label, 200) ?? cleanUrl,
          url: cleanUrl,
          kind: ["pr", "preview", "tailscale", "repo", "other"].includes(l.kind) ? l.kind : "other"
        };
      })
      .filter(Boolean)
      .slice(0, 12);
  }
  if (raw.autoHandle && typeof raw.autoHandle === "object" && !Array.isArray(raw.autoHandle)) {
    out.autoHandle = {
      eligible: raw.autoHandle.eligible === true,
      action: copyStr(raw.autoHandle.action, 2000),
      reason: copyStr(raw.autoHandle.reason, 2000),
      crossedRedLine: raw.autoHandle.crossedRedLine === true,
      redLineCode: copyStr(raw.autoHandle.redLineCode, 80),
      executedAt: copyStr(raw.autoHandle.executedAt, 64),
      executionDetail: copyStr(raw.autoHandle.executionDetail, 2000)
    };
  }
  if (raw.critic && typeof raw.critic === "object" && !Array.isArray(raw.critic)) {
    out.critic = raw.critic;
  }
  return out;
}

export function normalizeDecisionCards(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < raw.length && out.length < MAX_DECISION_CARDS; i += 1) {
    const card = raw[i];
    if (!card || typeof card !== "object" || Array.isArray(card)) continue;
    const title = typeof card.title === "string" ? card.title.trim().slice(0, 240) : "";
    if (!title) continue;
    const rawId = typeof card.id === "string" && /^[\w.:-]{1,80}$/.test(card.id.trim())
      ? card.id.trim()
      : `dc_${out.length + 1}`;
    const id = seen.has(rawId) ? `dc_${out.length + 1}` : rawId;
    seen.add(id);
    const rawKind = typeof card.kind === "string" ? card.kind.trim().toLowerCase() : "";
    const kind = DECISION_CARD_KINDS.has(rawKind) ? rawKind : "choice";
    const summary = typeof card.summary === "string" && card.summary.trim()
      ? card.summary.trim().slice(0, 4000)
      : null;
    const before = normalizeComparisonSide(card.before, "Before");
    const after = normalizeComparisonSide(card.after, "After");
    const badges = Array.isArray(card.badges)
      ? card.badges
          .filter((b) => b && typeof b === "object" && typeof b.label === "string" && b.label.trim())
          .map((b) => ({
            label: b.label.trim().slice(0, 60),
            tone: DECISION_BADGE_TONES.has(String(b.tone ?? "").trim().toLowerCase())
              ? String(b.tone).trim().toLowerCase()
              : "neutral"
          }))
          .slice(0, 6)
      : [];
    const recommendation = typeof card.recommendation === "string" && card.recommendation.trim()
      ? card.recommendation.trim().slice(0, 4000)
      : null;
    const media = normalizeVisualMedia(card.media);
    const targetThreadKey = typeof card.targetThreadKey === "string" && card.targetThreadKey.trim()
      ? card.targetThreadKey.trim().slice(0, 200)
      : null;
    const questionId = typeof card.questionId === "string" && card.questionId.trim()
      ? card.questionId.trim().slice(0, 120)
      : null;
    const envName = typeof card.envName === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(card.envName.trim())
      ? card.envName.trim()
      : null;
    const options = Array.isArray(card.options)
      ? card.options
          .map(sanitizeCompiledDecisionOption)
          .filter(Boolean)
          .slice(0, 8)
      : [];
    const compiledDecision = sanitizeCompiledDecision(card.compiledDecision);
    const rawResolved = typeof card.resolvedStatus === "string" ? card.resolvedStatus.trim().toLowerCase() : "";
    const resolvedStatus = RESOLVED_DECISION_STATUSES.has(rawResolved) ? rawResolved : null;
    out.push({
      id,
      title,
      ...(summary ? { summary } : {}),
      kind,
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
      ...(badges.length ? { badges } : {}),
      ...(recommendation ? { recommendation } : {}),
      ...(media.length ? { media } : {}),
      ...(targetThreadKey ? { targetThreadKey } : {}),
      ...(questionId ? { questionId } : {}),
      ...(envName ? { envName } : {}),
      ...(options.length ? { options } : {}),
      ...(compiledDecision ? { compiledDecision } : {}),
      ...(resolvedStatus ? { resolvedStatus } : {})
    });
  }
  return out;
}

// One conversation per thread for every paired device (phones and G2s). The
// session ids are fixed and never derived from anything a client sends, so a
// device can join the shared thread but can never address the owner's own
// dashboard chat or inherit a computer-use lease approved there.
export const SHARED_THREADS = Object.freeze(["agent", "supervisor"]);
const CONVERSATION_ID = /^(?:main|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const DEVICE_SESSION = /^devices:(agent|supervisor):(main|[0-9a-f-]{36})$/;
const WEB_SESSION = /^local:browser(?:-[^:\x00]{1,180})?:main$/;
const HISTORY_PATH = /^\/conversations\/(agent|supervisor)\/messages$/;
const INTERRUPT_PATH = /^\/conversations\/(agent|supervisor)\/interrupt$/;
const TURNS_PATH = /^\/conversations\/(agent|supervisor)\/turns$/;
const MESSAGE_ID = /^[\w-]{1,200}$/;

// Same { code, status } shape as G2ChannelError so both transports can map it.
export class SharedConversationError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = "SharedConversationError";
    this.code = code;
    this.status = status;
  }
}
const fail = (code, status, message) => new SharedConversationError(code, status, message);

export function isSharedThread(value) { return SHARED_THREADS.includes(value); }
export function sharedSessionId(thread, conversationId = "main") {
  if (!isSharedThread(thread)) throw fail("invalid_thread", 400, "thread must be \"agent\" or \"supervisor\".");
  if (!CONVERSATION_ID.test(conversationId)) throw fail("invalid_conversation", 400, "Choose a valid conversation.");
  return `devices:${thread}:${conversationId}`;
}
export function sharedThreadForSession(sessionId) { return DEVICE_SESSION.exec(sessionId)?.[1] ?? null; }
export function sharedConversationForSession(sessionId) { return DEVICE_SESSION.exec(sessionId)?.[2] ?? null; }
export function sharedHistoryThread(pathname) { return HISTORY_PATH.exec(String(pathname ?? ""))?.[1] ?? null; }
export function sharedInterruptThread(pathname) { return INTERRUPT_PATH.exec(String(pathname ?? ""))?.[1] ?? null; }
export function sharedTurnsThread(pathname) { return TURNS_PATH.exec(String(pathname ?? ""))?.[1] ?? null; }
// /conversations/:thread/queue[/:requestId[/send-now|/run-parallel]] (conversation-queue.js).
const QUEUE_PATH = /^\/conversations\/(agent|supervisor)\/queue(?:\/([A-Za-z0-9_-]{8,128})(\/send-now|\/run-parallel)?)?$/;
export function sharedQueueRoute(pathname) {
  const match = QUEUE_PATH.exec(String(pathname ?? ""));
  return match ? {
    thread: match[1],
    requestId: match[2] ?? null,
    sendNow: match[3] === "/send-now",
    runParallel: match[3] === "/run-parallel"
  } : null;
}

// Paired owner phones can read human-visible web chat, but never address its
// session on /message. Continuing makes a separate shared-device session;
// authority, tool calls, approvals and computer-use leases are not copied.
function webID(sessionId) { return `web-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`; }
function webSessions(store) { return store.listSessions({ prefix: "local:browser" }).filter(s => WEB_SESSION.test(s.id)); }
function visibleSessionID(store, thread, conversationId) {
  if (typeof conversationId === "string" && /^web-[a-f0-9]{32}$/.test(conversationId) && thread === "agent") {
    const found = webSessions(store).find(s => webID(s.id) === conversationId);
    if (!found) throw fail("unknown_conversation", 404, "That conversation is no longer available.");
    return found.id;
  }
  return sharedSessionId(thread, conversationId);
}

export function sharedConversations(store) {
  const sessions = [
    ...SHARED_THREADS.map(thread => ({ id: sharedSessionId(thread), thread, conversationId: "main" })),
    ...store.listSessions({ prefix: "devices:" }).flatMap(s => {
      const match = DEVICE_SESSION.exec(s.id);
      return match && match[2] !== "main" && CONVERSATION_ID.test(match[2])
        ? [{ id: s.id, thread: match[1], conversationId: match[2] }] : [];
    }),
    ...webSessions(store).map(s => ({ id: s.id, thread: "agent", conversationId: webID(s.id), readOnly: true }))
  ];
  return { conversations: sessions.map(item => {
    const session = store.getSession(item.id);
    const messages = session.messages.filter(m => ["user", "assistant"].includes(m.role) && typeof m.content === "string");
    return { id: item.conversationId, thread: item.thread, readOnly: item.readOnly === true,
      title: (typeof session.metadata?.title === "string" && session.metadata.title.trim() ? session.metadata.title.trim().slice(0, 80) : null)
        || messages.find(m => m.role === "user")?.content.slice(0, 80) || (item.conversationId === "main" ? `Shared ${item.thread} chat` : "New chat"),
      preview: messages.at(-1)?.content.slice(0, 180) || "Start a conversation",
      updatedAt: session.updatedAt, messageCount: messages.length };
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
}

export function createSharedConversation(store, { thread, sourceId } = {}) {
  if (!isSharedThread(thread)) throw fail("invalid_thread", 400, "Choose Agent or Supervisor.");
  const source = sourceId === undefined ? null : store.getSession(visibleSessionID(store, thread, sourceId));
  const id = randomUUID();
  const sessionId = sharedSessionId(thread, id);
  store.saveSession({ id: sessionId, createdAt: new Date().toISOString(), messages: [], metadata: { thread } });
  for (const message of (source?.messages ?? []).filter(m => ["user", "assistant"].includes(m.role) && typeof m.content === "string").slice(-50)) {
    store.appendMessage(sessionId, { role: message.role, content: message.content,
      metadata: { thread, copied: true, ...(message.role === "user" && message.metadata?.attachments?.length ? { attachments: message.metadata.attachments } : {}),
        // Copying a chat doesn't lift a capture restriction (e.g. Pebble ring
        // input stays out of skill mining).
        ...(message.metadata?.noCapture === true ? { noCapture: true } : {}) } });
  }
  return sharedConversations(store).conversations.find(c => c.id === id);
}

// Same projection as the G2 history view: user and assistant text, plus the
// names of the tools a reply used and whether each worked (so a client can
// show "Used fleet status, web search" under it). Never tool arguments, tool
// results or other private metadata. Oldest-first; `before` pages
// toward older messages and `nextBefore` is the cursor for the next page.
function resolveCanonicalThreadRoots(messages) {
  const byId = new Map();
  for (const m of messages) {
    if (m && typeof m.id === "string") byId.set(m.id, m);
  }
  const cleanId = (v) => (typeof v === "string" && MESSAGE_ID.test(v.trim()) ? v.trim() : null);
  const rootById = new Map();
  const rootByRequestId = new Map();

  const resolveRoot = (m) => {
    if (!m || typeof m.id !== "string") return null;
    if (rootById.has(m.id)) return rootById.get(m.id);
    const initial = cleanId(m.metadata?.threadRootId) ?? cleanId(m.metadata?.replyToMessageId);
    if (!initial && m.role !== "user") {
      const reqId = typeof m.metadata?.requestId === "string" ? m.metadata.requestId.trim() : "";
      if (reqId && rootByRequestId.has(reqId)) {
        const mapped = rootByRequestId.get(reqId);
        rootById.set(m.id, mapped);
        return mapped;
      }
    }
    if (!initial) {
      rootById.set(m.id, m.id);
      return m.id;
    }
    let cursor = initial;
    const visited = new Set([m.id]);
    while (byId.has(cursor) && !visited.has(cursor)) {
      visited.add(cursor);
      const cached = rootById.get(cursor);
      if (cached && cached !== cursor) {
        cursor = cached;
        continue;
      }
      const parent = byId.get(cursor);
      const grandRoot = cleanId(parent.metadata?.threadRootId);
      if (grandRoot && grandRoot !== cursor) {
        cursor = grandRoot;
        continue;
      }
      const grandParent = cleanId(parent.metadata?.replyToMessageId);
      if (grandParent && grandParent !== cursor) {
        cursor = grandParent;
        continue;
      }
      if (parent.role !== "user") {
        const parentReqId = typeof parent.metadata?.requestId === "string" ? parent.metadata.requestId.trim() : "";
        const mappedRoot = parentReqId ? rootByRequestId.get(parentReqId) : null;
        if (mappedRoot && mappedRoot !== cursor) {
          cursor = mappedRoot;
          continue;
        }
      }
      break;
    }
    rootById.set(m.id, cursor);
    return cursor;
  };

  // Pass 1: user messages record requestId -> rootId for threaded user turns.
  for (const m of messages) {
    if (m?.role !== "user") continue;
    const root = resolveRoot(m);
    const reqId = typeof m.metadata?.requestId === "string" ? m.metadata.requestId.trim() : "";
    if (root && root !== m.id && reqId) {
      rootByRequestId.set(reqId, root);
    }
  }
  // Pass 2: resolve every message and build per-root rollup stats.
  const rollups = new Map();
  for (const m of messages) {
    if (!m || typeof m.id !== "string") continue;
    const root = resolveRoot(m);
    if (!root || root === m.id) continue;
    const prev = rollups.get(root) ?? { replyCount: 0, lastReplyAt: null, lastReplyPreview: null, hasDetail: false };
    prev.replyCount += 1;
    if (typeof m.createdAt === "string" && m.createdAt.trim()) {
      prev.lastReplyAt = m.createdAt.trim();
    }
    if (typeof m.content === "string" && m.content.trim()) {
      prev.lastReplyPreview = m.content.trim().replace(/\s+/g, " ").slice(0, 120);
    }
    if (m.metadata?.threadDetail === true) {
      prev.hasDetail = true;
    }
    rollups.set(root, prev);
  }
  return { rootById, rollups };
}

export function sharedThreadHistory(store, thread, { before, limit, conversationId = "main", threadRootId = null, liveTurns = null, queue = null, pendingActions = null, fleetStore = null, fleetState = null } = {}) {
  if (!store?.getSession) throw fail("history_unavailable", 503, "Main history is not configured.");
  const sessionId = visibleSessionID(store, thread, conversationId);
  const size = limit === undefined || limit === null ? (threadRootId ? 100 : 50) : limit;
  if (!Number.isSafeInteger(size) || size < 1 || size > 100) throw fail("invalid_history", 400, "limit must be 1 to 100.");
  if (before !== undefined && before !== null && (typeof before !== "string" || !MESSAGE_ID.test(before)))
    throw fail("invalid_history", 400, "before must be a message id.");
  if (threadRootId !== undefined && threadRootId !== null && (typeof threadRootId !== "string" || !MESSAGE_ID.test(threadRootId)))
    throw fail("invalid_history", 400, "threadRootId must be a valid message id.");
  const isVisible = m => ["user", "assistant"].includes(m?.role) && typeof m.content === "string" && typeof m.id === "string";
  const session = store.getSession(sessionId);
  let visible = session.messages.filter(isVisible);
  if (threadRootId) {
    if (session.metadata?.historyArchived === true && typeof store.archivedMessages === "function") {
      const active = new Set(visible.map(m => m.id));
      const archived = store.archivedMessages(sessionId).filter(m => isVisible(m) && !active.has(m.id));
      visible = [...archived, ...visible];
    }
    const { rootById, rollups } = resolveCanonicalThreadRoots(visible);
    const canonicalRoot = rootById.get(threadRootId) ?? threadRootId;
    const threadVisible = visible.filter(m => m.id === canonicalRoot || m.id === threadRootId || rootById.get(m.id) === canonicalRoot);
    let end = before ? threadVisible.findIndex(m => m.id === before) : threadVisible.length;
    if (end < 0) throw fail("unknown_message", 404, "That message is no longer in this thread's history.");
    const start = Math.max(0, end - size);
    return {
      thread,
      threadRootId: canonicalRoot,
      messages: threadVisible.slice(start, end).map((m) => projectMessage(m, { pendingActions, fleetStore, fleetState, threadMeta: rollups.get(m.id) ?? null })),
      nextBefore: start > 0 ? threadVisible[start].id : null
    };
  }
  let end = before ? visible.findIndex(m => m.id === before) : visible.length;
  // Older turns rotate into the store's archive; read it only when this page
  // reaches past the active tail, then page through it the same way.
  if ((end < 0 || end - size <= 0) && session.metadata?.historyArchived === true && typeof store.archivedMessages === "function") {
    const active = new Set(visible.map(m => m.id));
    const archived = store.archivedMessages(sessionId).filter(m => isVisible(m) && !active.has(m.id));
    visible = [...archived, ...visible];
    end = before ? visible.findIndex(m => m.id === before) : visible.length;
  }
  if (end < 0) throw fail("unknown_message", 404, "That message is no longer in this thread's history.");
  const start = Math.max(0, end - size);
  const { rollups } = resolveCanonicalThreadRoots(visible);
  return {
    thread,
    messages: visible.slice(start, end).map((m) => projectMessage(m, { pendingActions, fleetStore, fleetState, threadMeta: rollups.get(m.id) ?? null })),
    nextBefore: start > 0 ? visible[start].id : null,
    // Turns still running here with no client attached (the phone that sent
    // one was backgrounded or lost its stream): "still working", not gone.
    // Only the latest page can contain them.
    ...(before || !liveTurns ? {} : { inFlight: liveTurns.list(sessionId) }),
    // The hub's queue for this conversation, in order, so every device shows
    // the same waiting messages (conversation-queue.js). Newest page only.
    ...(before || !queue ? {} : { queue: queue.snapshot(sessionId) })
  };
}

// What this hub keeps of a check-in's metadata beyond its kind and decision
// keys. A paired node asks before it writes a check-in with a model: only a
// hub that keeps "composedBy" can keep such a check-in out of what the
// owner's next bare "yes" is read as answering.
export const CHECKIN_MARKS_KEPT = Object.freeze(["composedBy"]);

export function appendSharedThreadMessages(
  store,
  thread,
  { conversationId = "main", messages = [], sourceName = null, sourceNodeId = null } = {}
) {
  if (!store?.getSession || !store?.appendMessage) {
    throw fail("history_unavailable", 503, "Main history is not configured.");
  }
  const sessionId = sharedSessionId(thread, conversationId);
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 20) {
    throw fail("invalid_messages", 400, "messages must contain 1 to 20 items.");
  }
  const normalized = [];
  for (const item of messages) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw fail("invalid_messages", 400, "Each message must be an object.");
    }
    const role = item.role;
    if (role !== "user" && role !== "assistant") {
      throw fail("invalid_messages", 400, "Message role must be user or assistant.");
    }
    const rawText = typeof item.text === "string" ? item.text : typeof item.content === "string" ? item.content : "";
    const text = rawText.trim().slice(0, 64000);
    if (!text) throw fail("invalid_messages", 400, "Message text is required.");
    let id = null;
    if (item.id !== undefined && item.id !== null) {
      if (typeof item.id !== "string" || !MESSAGE_ID.test(item.id)) {
        throw fail("invalid_messages", 400, "Message id is invalid.");
      }
      id = item.id;
    }
    const at = typeof item.at === "string" && item.at.trim() ? item.at.trim().slice(0, 64) : null;
    const itemSourceName = typeof item.sourceName === "string" ? item.sourceName : sourceName;
    const itemSourceNodeId = typeof item.sourceNodeId === "string" ? item.sourceNodeId : sourceNodeId;
    const proactive = role === "assistant" && item.proactive === true;
    const proactiveMeta = proactive && item.proactiveMeta && typeof item.proactiveMeta === "object" && !Array.isArray(item.proactiveMeta)
      ? {
          ...(typeof item.proactiveMeta.kind === "string" ? { kind: item.proactiveMeta.kind.slice(0, 80) } : {}),
          ...(Array.isArray(item.proactiveMeta.decisionKeys)
            ? { decisionKeys: item.proactiveMeta.decisionKeys.filter((k) => typeof k === "string").slice(0, 12).map((k) => k.slice(0, 160)) }
            : {}),
          // Who worded a check-in: the next owner turn reads it to decide
          // whether a bare "yes" may count as assent to this message.
          ...(["agent", "template"].includes(item.proactiveMeta.composedBy) ? { composedBy: item.proactiveMeta.composedBy } : {}),
          ...(item.proactiveMeta.agentReviewed === true ? { agentReviewed: true } : {})
        }
      : null;
    const brief = item.portfolioBrief;
    const portfolioBrief = thread === "supervisor" && role === "assistant" && !proactive
      && typeof brief?.scheduledJobId === "string" && MESSAGE_ID.test(brief.scheduledJobId)
      ? {
          kind: "portfolio_brief",
          scheduledJobId: brief.scheduledJobId,
          ...(typeof brief.scheduledJobName === "string" ? { scheduledJobName: brief.scheduledJobName.slice(0, 120) } : {}),
          ...(brief.stoppedAtProviderFailure ? { stoppedAtProviderFailure: true } : {})
        } : null;
    const dispatchedAgents = role === "assistant" ? sanitizeDispatchedAgents(item.dispatchedAgents) : [];
    const media = role === "assistant" ? normalizeVisualMedia(item.media) : [];
    const decisionCards = role === "assistant" ? normalizeDecisionCards(item.decisionCards) : [];
    const replyToMessageId = typeof item.replyToMessageId === "string" && MESSAGE_ID.test(item.replyToMessageId.trim())
      ? item.replyToMessageId.trim()
      : null;
    const threadRootId = typeof item.threadRootId === "string" && MESSAGE_ID.test(item.threadRootId.trim())
      ? item.threadRootId.trim()
      : null;
    const replyToText = typeof item.replyToText === "string" && item.replyToText.trim()
      ? item.replyToText.trim().replace(/\s+/g, " ").slice(0, 160)
      : null;
    const replySpans = sanitizeStoredReplySpans(item.replySpans);
    const inThreadOnly = item.inThreadOnly === true;
    const threadDetail = role === "assistant" && item.threadDetail === true;
    const autoLinkedThread = item.autoLinkedThread === true;
    const threadTitle = typeof item.threadTitle === "string" && item.threadTitle.trim()
      ? item.threadTitle.trim().slice(0, 120)
      : null;
    const threadRequestId = typeof item.threadRequestId === "string" && item.threadRequestId.trim()
      ? item.threadRequestId.trim().slice(0, 120)
      : null;
    normalized.push({ id, role, text, at, sourceName: itemSourceName, sourceNodeId: itemSourceNodeId, proactive, proactiveMeta, portfolioBrief, dispatchedAgents, media, decisionCards, replyToMessageId, threadRootId, replyToText, replySpans, inThreadOnly, threadDetail, autoLinkedThread, threadTitle, threadRequestId });
  }
  const existingSession = store.getSession(sessionId);
  const existingIds = new Set((existingSession?.messages ?? []).map((m) => m?.id).filter(Boolean));
  if (existingSession?.metadata?.historyArchived === true && typeof store.archivedMessages === "function") {
    for (const m of store.archivedMessages(sessionId)) {
      if (m?.id) existingIds.add(m.id);
    }
  }
  const appended = [];
  for (const entry of normalized) {
    if (entry.id && existingIds.has(entry.id)) continue;
    const updated = store.appendMessage(sessionId, {
      ...(entry.id ? { id: entry.id } : {}),
      role: entry.role,
      content: entry.text,
      ...(entry.at ? { createdAt: entry.at } : {}),
      metadata: {
        thread,
        ...(entry.proactive ? { proactive: true, ...(entry.proactiveMeta ? { proactiveMeta: entry.proactiveMeta } : {}) } : {}),
        ...(entry.portfolioBrief ?? {}),
        ...(entry.role === "assistant" && entry.dispatchedAgents?.length ? { dispatchedAgents: entry.dispatchedAgents } : {}),
        ...(entry.role === "assistant" && entry.media?.length ? { media: entry.media } : {}),
        ...(entry.role === "assistant" && entry.decisionCards?.length ? { decisionCards: entry.decisionCards } : {}),
        ...(entry.replyToMessageId ? { replyToMessageId: entry.replyToMessageId } : {}),
        ...(entry.threadRootId ? { threadRootId: entry.threadRootId } : {}),
        ...(entry.replyToText ? { replyToText: entry.replyToText } : {}),
        ...(entry.replySpans?.length ? { replySpans: entry.replySpans } : {}),
        ...(entry.inThreadOnly ? { inThreadOnly: true } : {}),
        ...(entry.threadDetail ? { threadDetail: true } : {}),
        ...(entry.autoLinkedThread ? { autoLinkedThread: true } : {}),
        ...(entry.threadTitle ? { threadTitle: entry.threadTitle } : {}),
        ...(entry.threadRequestId ? { threadRequestId: entry.threadRequestId } : {}),
        ...(entry.role === "user" && typeof entry.sourceName === "string" && entry.sourceName.trim()
          ? { sourceName: entry.sourceName.trim().slice(0, 80) }
          : {}),
        ...(entry.role === "user" && typeof entry.sourceNodeId === "string" && entry.sourceNodeId.trim()
          ? { sourceNodeId: entry.sourceNodeId.trim().slice(0, 120) }
          : {})
      }
    });
    const stored = updated?.messages?.at(-1);
    if (stored) {
      if (stored.id) existingIds.add(stored.id);
      appended.push(projectMessage(stored));
    }
  }
  return { ok: true, thread, conversationId, appended };
}

function projectMessage(m, { pendingActions = null, fleetStore = null, fleetState = null, threadMeta = null } = {}) {
  const user = m.role === "user";
  const media = !user && Array.isArray(m.metadata?.media) && m.metadata.media.length
    ? normalizeVisualMedia(m.metadata.media)
    : [];
  const rawDecisionCards = !user && Array.isArray(m.metadata?.decisionCards) && m.metadata.decisionCards.length
    ? normalizeDecisionCards(m.metadata.decisionCards)
    : [];
  const decisionCards = rawDecisionCards.length
    ? reconcileLiveDecisionCards(rawDecisionCards, m.metadata?.pendingApprovals, pendingActions, fleetStore, fleetState)
    : [];
  return {
    id: m.id, role: m.role, text: m.content.slice(0, 64000), at: m.createdAt,
    sourceNodeId: user && typeof m.metadata?.sourceNodeId === "string" ? m.metadata.sourceNodeId : null,
    sourceName: user && typeof m.metadata?.sourceName === "string" ? m.metadata.sourceName : null,
    ...(user && m.metadata?.attachments?.length ? { attachments: imageHistoryPreview(m.metadata.attachments) } : {}),
    ...(media.length ? { media } : {}),
    ...(decisionCards.length ? { decisionCards } : {}),
    // The turn this line belongs to: a client matches its own send and the
    // reply to it by this, never by text.
    ...(typeof m.metadata?.requestId === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(m.metadata.requestId) ? { requestId: m.metadata.requestId } : {}),
    ...(m.metadata?.parallelLane === true ? { parallelLane: true } : {}),
    ...(typeof m.metadata?.replyToMessageId === "string" && MESSAGE_ID.test(m.metadata.replyToMessageId.trim())
      ? { replyToMessageId: m.metadata.replyToMessageId.trim() } : {}),
    ...(typeof m.metadata?.threadRootId === "string" && MESSAGE_ID.test(m.metadata.threadRootId.trim())
      ? { threadRootId: m.metadata.threadRootId.trim() } : {}),
    ...(typeof m.metadata?.replyToText === "string" && m.metadata.replyToText.trim()
      ? { replyToText: m.metadata.replyToText.trim().slice(0, 160) } : {}),
    ...(Array.isArray(m.metadata?.replySpans) && m.metadata.replySpans.length > 0
      ? { replySpans: sanitizeStoredReplySpans(m.metadata.replySpans) } : {}),
    ...(m.metadata?.inThreadOnly === true ? { inThreadOnly: true } : {}),
    ...(m.metadata?.threadDetail === true ? { threadDetail: true } : {}),
    ...(m.metadata?.autoLinkedThread === true ? { autoLinkedThread: true } : {}),
    ...(typeof m.metadata?.threadTitle === "string" && m.metadata.threadTitle.trim()
      ? { threadTitle: m.metadata.threadTitle.trim().slice(0, 120) } : {}),
    ...(typeof m.metadata?.threadRequestId === "string" && m.metadata.threadRequestId.trim()
      ? { threadRequestId: m.metadata.threadRequestId.trim().slice(0, 120) } : {}),
    ...(threadMeta && threadMeta.replyCount > 0 ? {
      threadReplyCount: threadMeta.replyCount,
      ...(threadMeta.lastReplyAt ? { threadLastReplyAt: threadMeta.lastReplyAt } : {}),
      ...(threadMeta.lastReplyPreview ? { threadLastReplyPreview: threadMeta.lastReplyPreview } : {}),
      ...(threadMeta.hasDetail ? { threadHasDetail: true } : {})
    } : {}),
    ...(!user && m.metadata?.status === "failed" ? {
      status: "failed",
      ...(typeof m.metadata?.code === "string" && m.metadata.code.trim() ? { errorCode: m.metadata.code.trim() } : {})
    } : {}),
    ...(!user ? projectTools(m.metadata?.toolCalls, m.metadata?.pendingApprovals) : {}),
    ...(!user ? projectDispatchedAgents(m.metadata?.dispatchedAgents ?? m.dispatchedAgents) : {})
  };
}

function projectDispatchedAgents(rawList) {
  const agents = sanitizeDispatchedAgents(rawList);
  return agents.length ? { dispatchedAgents: agents } : {};
}

// A reply's tool use, names and outcome only: never arguments or results.
// `approval`: the call queued an approval for the owner instead of running,
// so it is never shown as done. Replies stored since the flag existed mark
// each held call; an older reply (no call carries the flag) is read from its
// pendingApprovals: as many calls of that tool as it lists, latest first, so
// a call of the same tool that ran is not relabelled.
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,80}$/;
const MAX_TOOLS = 40;
function projectTools(calls, pendingApprovals) {
  if (!Array.isArray(calls)) return {};
  const named = calls.filter(c => typeof c?.name === "string" && TOOL_NAME.test(c.name)).slice(0, MAX_TOOLS);
  const flagged = calls.some(c => c && typeof c === "object" && "approval" in c);
  const held = new Set();
  if (!flagged && Array.isArray(pendingApprovals)) {
    const owed = new Map();
    for (const p of pendingApprovals) if (typeof p?.toolName === "string") owed.set(p.toolName, (owed.get(p.toolName) ?? 0) + 1);
    for (let i = named.length - 1; i >= 0; i--) {
      const left = owed.get(named[i].name) ?? 0;
      if (left > 0 && named[i].ok === true) { held.add(i); owed.set(named[i].name, left - 1); }
    }
  }
  const tools = named.map((c, i) => (c.approval === true || held.has(i))
    ? { name: c.name, ok: false, approval: true }
    : { name: c.name, ok: c.ok === true });
  return tools.length ? { tools } : {};
}

// Tells subscribers which shared thread changed after each stored message
// (the user turn, then the reply or its failure record), whatever transport
// wrote it. Wraps the one store instance; the returned function unwraps it.
export function observeSharedThreads(store, onUpdate) {
  if (typeof store?.appendMessage !== "function") return () => {};
  const original = store.appendMessage;
  const wrapped = function appendMessage(sessionId, message) {
    const session = original.call(this, sessionId, message);
    const thread = sharedThreadForSession(sessionId);
    if (thread) {
      try { onUpdate({ thread, conversationId: sharedConversationForSession(sessionId), messageId: session?.messages?.at(-1)?.id ?? null }); } catch { /* a listener never fails a turn */ }
    }
    return session;
  };
  store.appendMessage = wrapped;
  return () => { if (store.appendMessage === wrapped) store.appendMessage = original; };
}

export function parseLifelogMomentsQuery(params) {
  const date = params.get("date") || null, query = params.get("query") ?? "", rawLimit = params.get("limit");
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail("invalid_date", 400, "date must be YYYY-MM-DD.");
  if (query.length > 200) throw fail("invalid_query", 400, "Search is limited to 200 characters.");
  const limit = rawLimit === null ? 50 : /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : NaN;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw fail("invalid_limit", 400, "limit must be 1 to 100.");
  return { date, query, limit };
}

// Read-only moments across every enrolled G2, newest first. Reads the
// proactive store's retained segments without adding an entry for a device
// that never captured anything (G2Proactive.node() would); the
// date filter uses each device's own configured time zone, like the owner view.
export function lifelogMoments(proactive, devices, { date = null, query = "", limit = 50 } = {}) {
  proactive.prune();
  const needle = query.toLowerCase(), result = [];
  for (const device of devices) {
    const n = proactive.nodes?.[createHash("sha256").update(device.nodeId).digest("hex")];
    if (!n?.segments?.length) continue;
    const labels = lifelogState(n).labels;
    const day = date ? new Intl.DateTimeFormat("en-CA", { timeZone: n.settings?.timeZone || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }) : null;
    for (const m of moments(n)) {
      if (day && day.format(m.at) !== date) continue;
      const lines = m.segments.map(s => (labels[s.speakerKey] ? `${labels[s.speakerKey]}: ${s.text}` : s.text));
      if (needle && ![m.title, ...m.topics, ...lines].join(" ").toLowerCase().includes(needle)) continue;
      result.push({ id: m.id, nodeId: device.nodeId, deviceName: device.name || "Even G2",
        at: new Date(m.at).toISOString(), endAt: new Date(m.endAt).toISOString(), title: m.title,
        summary: m.review?.summary || null, transcript: lines.join("\n").slice(0, 16000) });
    }
  }
  return { moments: result.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit) };
}
