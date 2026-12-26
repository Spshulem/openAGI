// Structured BoB-style reply spans (PR 4).
// Validates quoted lines/bullets/paragraphs against the parent message stored
// in the SAME conversation/thread, builds rich model context (full quoted text
// + up to 2,000 chars of surrounding context), and supports safe serialization
// across history and queued turns.

export const MAX_REPLY_SPANS = 10;
export const MAX_REPLY_SPAN_TEXT = 600;
export const MAX_REPLY_SPAN_ANSWER = 1000;
export const MAX_REPLY_SPAN_BLOCK_PATH = 120;
export const MAX_REPLY_SPAN_SURROUNDING = 2000;

const SAFE_ID_RE = /^[\w:.-]{1,200}$/;
const SAFE_BLOCK_PATH_RE = /^[a-z0-9:_-]+(?:\/[a-z0-9:_-]+)*$/i;

export function normalizeReplyMatchText(raw) {
  return String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/^[>\s]*#{1,6}\s+/gm, "")
    .replace(/^[>\s]*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^>\s*/gm, "")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function sanitizeReplySpanShape(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Each reply span must be an object." };
  }
  const messageId = typeof raw.messageId === "string" ? raw.messageId.trim() : "";
  if (!SAFE_ID_RE.test(messageId)) {
    return { error: "replySpans[].messageId must be a valid message id." };
  }
  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  if (!text) {
    return { error: "replySpans[].text must be non-empty." };
  }
  if (text.length > MAX_REPLY_SPAN_TEXT) {
    return { error: `replySpans[].text must be at most ${MAX_REPLY_SPAN_TEXT} characters.` };
  }
  let blockPath = null;
  if (raw.blockPath !== undefined && raw.blockPath !== null && raw.blockPath !== "") {
    if (typeof raw.blockPath !== "string" || raw.blockPath.length > MAX_REPLY_SPAN_BLOCK_PATH || !SAFE_BLOCK_PATH_RE.test(raw.blockPath)) {
      return { error: "replySpans[].blockPath is invalid." };
    }
    blockPath = raw.blockPath;
  }
  let itemNumber = null;
  if (raw.itemNumber !== undefined && raw.itemNumber !== null) {
    const n = Number(raw.itemNumber);
    if (!Number.isInteger(n) || n < 1 || n > 9999) {
      return { error: "replySpans[].itemNumber must be a positive integer." };
    }
    itemNumber = n;
  }
  let answer = null;
  if (raw.answer !== undefined && raw.answer !== null) {
    if (typeof raw.answer !== "string") {
      return { error: "replySpans[].answer must be a string." };
    }
    if (raw.answer.length > MAX_REPLY_SPAN_ANSWER) {
      return { error: `replySpans[].answer must be at most ${MAX_REPLY_SPAN_ANSWER} characters.` };
    }
    const trimmed = raw.answer.trim();
    if (trimmed) answer = trimmed;
  }
  let questionId = null;
  if (raw.questionId !== undefined && raw.questionId !== null && raw.questionId !== "") {
    if (typeof raw.questionId !== "string" || !SAFE_ID_RE.test(raw.questionId.trim())) {
      return { error: "replySpans[].questionId must be a valid id." };
    }
    questionId = raw.questionId.trim();
  }
  let itemId = null;
  if (raw.itemId !== undefined && raw.itemId !== null && raw.itemId !== "") {
    if (typeof raw.itemId !== "string" || !SAFE_ID_RE.test(raw.itemId.trim())) {
      return { error: "replySpans[].itemId must be a valid id." };
    }
    itemId = raw.itemId.trim();
  }
  return {
    span: {
      messageId,
      ...(blockPath ? { blockPath } : {}),
      ...(itemNumber !== null ? { itemNumber } : {}),
      text,
      ...(answer !== null ? { answer } : {}),
      ...(questionId ? { questionId } : {}),
      ...(itemId ? { itemId } : {})
    }
  };
}

export function validateReplySpans(replySpans, sessionMessages = []) {
  if (replySpans === undefined || replySpans === null) {
    return { ok: true, spans: [] };
  }
  if (!Array.isArray(replySpans)) {
    return { ok: false, error: "replySpans must be an array." };
  }
  if (replySpans.length > MAX_REPLY_SPANS) {
    return { ok: false, error: `replySpans supports at most ${MAX_REPLY_SPANS} quoted items per message.` };
  }
  if (replySpans.length === 0) {
    return { ok: true, spans: [] };
  }
  const byId = new Map();
  for (const msg of Array.isArray(sessionMessages) ? sessionMessages : []) {
    if (msg?.id) byId.set(String(msg.id), msg);
  }
  const spans = [];
  for (const raw of replySpans) {
    const shaped = sanitizeReplySpanShape(raw);
    if (shaped.error) return { ok: false, error: shaped.error };
    const span = shaped.span;
    const parent = byId.get(span.messageId);
    if (!parent) {
      return { ok: false, error: `Referenced message ${span.messageId} was not found in this thread.` };
    }
    const parentText = typeof parent.content === "string"
      ? parent.content
      : (typeof parent.text === "string" ? parent.text : "");
    const normParent = normalizeReplyMatchText(parentText);
    const normQuote = normalizeReplyMatchText(span.text);
    if (!normQuote || !normParent.includes(normQuote)) {
      return { ok: false, error: `Quoted text does not match message ${span.messageId}.` };
    }
    spans.push(span);
  }
  return { ok: true, spans };
}

export function sanitizeStoredReplySpans(rawSpans) {
  if (!Array.isArray(rawSpans) || rawSpans.length === 0) return [];
  const out = [];
  for (const raw of rawSpans.slice(0, MAX_REPLY_SPANS)) {
    const shaped = sanitizeReplySpanShape(raw);
    if (!shaped.error) out.push(shaped.span);
  }
  return out;
}

export function buildReplySpanContext(spans, messagesById, { scrub = (s) => s } = {}) {
  const cleanSpans = sanitizeStoredReplySpans(spans);
  if (!cleanSpans.length) return "";
  const sections = [];
  for (const span of cleanSpans) {
    const parent = messagesById.get(span.messageId);
    const rawParent = typeof parent?.content === "string"
      ? parent.content
      : (typeof parent?.text === "string" ? parent.text : "");
    let surrounding = "";
    if (rawParent) {
      const idx = rawParent.toLowerCase().indexOf(span.text.toLowerCase());
      const normIdx = idx >= 0
        ? idx
        : rawParent.toLowerCase().indexOf(span.text.slice(0, Math.min(28, span.text.length)).toLowerCase());
      if (rawParent.length <= MAX_REPLY_SPAN_SURROUNDING) {
        surrounding = rawParent;
      } else if (normIdx >= 0) {
        const half = Math.floor((MAX_REPLY_SPAN_SURROUNDING - span.text.length) / 2);
        const start = Math.max(0, normIdx - Math.max(200, half));
        const end = Math.min(rawParent.length, start + MAX_REPLY_SPAN_SURROUNDING);
        const prefix = start > 0 ? "…" : "";
        const suffix = end < rawParent.length ? "…" : "";
        surrounding = `${prefix}${rawParent.slice(start, end)}${suffix}`;
      } else {
        surrounding = `${rawParent.slice(0, MAX_REPLY_SPAN_SURROUNDING)}…`;
      }
    }
    const label = span.itemNumber ? `item ${span.itemNumber}` : "quoted line";
    const lines = [
      `[Owner replied to ${label} in message ${span.messageId}]`,
      `Quoted text: ${scrub(span.text)}`
    ];
    if (span.answer) lines.push(`Owner answer: ${scrub(span.answer)}`);
    if (surrounding) lines.push(`Surrounding message context:\n${scrub(surrounding)}`);
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}

export function groupStructuredReplySpanAnswers(spans) {
  const byQuestion = new Map();
  for (const span of sanitizeStoredReplySpans(spans)) {
    if (!span.questionId || !span.itemId || !span.answer) continue;
    let list = byQuestion.get(span.questionId);
    if (!list) {
      list = [];
      byQuestion.set(span.questionId, list);
    }
    list.push({
      id: span.itemId,
      value: span.answer,
      text: span.answer
    });
  }
  return byQuestion;
}
