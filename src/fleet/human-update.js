// Human-first formatting helpers for proactive Supervisor chat updates.
// Strips internal IDs, robotic labels, horizontal rules, and flattened
// Markdown tables, and truncates cleanly at sentence/word boundaries so
// updates read like a crisp chief of staff instead of a raw tool receipt.

import { clampText, clampTextLines, redactSecrets } from "./contracts.js";

const INTERNAL_ID_RE = /\s*\(?(?:\bpaseo:srv_[^\s)`]+|\bcoding:[^\s)`]+|\bfq_[a-z0-9_-]+|\bact_[a-z0-9_-]+|\bchat_[a-z0-9_-]+|\bapr_[a-z0-9_-]+|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)?/gi;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const HORIZONTAL_RULE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const INLINE_TABLE_CHUNK_RE = /(?:\|[^\n|]{0,120}){2,}\|?\s*\|\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?(?:\s*\|[^\n]*)*$/gm;

/**
 * Remove Markdown tables, horizontal rules, code fences, and opaque internal
 * IDs from raw agent text while keeping plain prose and PR references intact.
 */
export function stripTableAndPlumbing(raw) {
  let text = redactSecrets(String(raw ?? "")).replace(/\r\n/g, "\n");
  if (!text.trim()) return "";

  const withoutFences = text.replace(/```[\s\S]*?```/g, "").trim();
  if (!withoutFences) {
    return "See the session transcript for details.";
  }
  text = withoutFences;

  // Strip flattened single-line table dumps (e.g. "| Col | Col | |---|---| | val |...")
  text = text.replace(INLINE_TABLE_CHUNK_RE, "");

  // Also drop trailing unclosed flattened pipe sequences ("| Platform | Creative | ...")
  text = text.replace(/\s+\|[^|\n]+\|[^|\n]+\|[\s\S]*$/g, (match) => {
    const pipeCount = (match.match(/\|/g) ?? []).length;
    return pipeCount >= 3 ? "" : match;
  });

  const keptLines = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (HORIZONTAL_RULE_RE.test(trimmed)) continue;
    if (TABLE_SEPARATOR_RE.test(trimmed)) continue;
    if (TABLE_ROW_RE.test(trimmed)) continue;
    // Strip leading stray "---" separators left behind by single-line agent replies
    const cleanedLine = trimmed
      .replace(/^(?:---|\*\*\*)\s+/, "")
      .replace(INTERNAL_ID_RE, "")
      .replace(/\s+\(\s*\)/g, "")
      .replace(/`{2,}/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (!cleanedLine) continue;
    if (/^\|/.test(cleanedLine) && (cleanedLine.match(/\|/g) ?? []).length >= 2) continue;
    keptLines.push(cleanedLine);
  }

  let joined = "";
  for (let i = 0; i < keptLines.length; i += 1) {
    const line = keptLines[i];
    if (i === 0) {
      joined = line;
      continue;
    }
    const isBulletOrLinkLine = /^(?:[-*•]\s+|\d+[.)]\s+|preview\b|screenshots?\b)/i.test(line)
      || /\[[^\]]+\]\(https?:\/\/[^)\s]+\)/i.test(line)
      || /^https?:\/\//i.test(line);
    joined += isBulletOrLinkLine ? `\n${line}` : ` ${line}`;
  }

  return joined
    .replace(/\s*—\s*—\s*/g, " — ")
    .replace(/(?:^|\s)---\s+/g, " ")
    .replace(/\s+\|\s*$/g, "")
    .replace(/[ \t]+([.,;!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Truncate prose cleanly at a sentence ending when possible, otherwise at a
 * word boundary with an ellipsis (never cutting mid-word or inside a Markdown
 * link / bare URL). Preserves explicit newlines when bullets or links exist.
 */
export function truncateAtSentence(raw, maxChars = 340) {
  const limit = Math.max(40, Number(maxChars) || 340);
  const text = String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
  if (!text || text.length <= limit) return text;

  const linkSpanAt = (index) => {
    const linkRe = /\[[^\]]*\]\(https?:\/\/[^)\s]*\)|https?:\/\/\S+/gi;
    let match;
    while ((match = linkRe.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (start < index && index < end) return { start, end };
    }
    return null;
  };

  // Prefer keeping a link/URL intact if it straddles `limit` and ends reasonably close.
  const straddling = linkSpanAt(limit);
  let effectiveLimit = limit;
  if (straddling) {
    if (straddling.end <= limit + 140) {
      effectiveLimit = straddling.end;
      if (effectiveLimit >= text.length) return text;
    } else {
      const beforeLink = text.slice(0, straddling.start).replace(/[,;:\-–—\s]+$/, "").trim();
      if (beforeLink) return `${beforeLink}…`;
    }
  }

  const slice = text.slice(0, effectiveLimit);
  // If we preserved a full link right up to effectiveLimit, return it cleanly without chopping.
  if (straddling && effectiveLimit === straddling.end) {
    return `${slice.replace(/[,;:\-–—\s]+$/, "")}${effectiveLimit < text.length ? "…" : ""}`;
  }

  const minSentencePos = Math.floor(effectiveLimit * 0.45);
  let bestEnd = -1;
  const endRe = /[.!?](?=\s|$)/g;
  let m;
  while ((m = endRe.exec(slice)) !== null) {
    if (m.index + 1 >= minSentencePos && !linkSpanAt(m.index + 1)) {
      bestEnd = m.index + 1;
    }
  }
  if (bestEnd > 0) {
    return slice.slice(0, bestEnd).trim();
  }

  const wordBudget = effectiveLimit - 1;
  const wordSlice = text.slice(0, wordBudget);
  const lastSpace = Math.max(wordSlice.lastIndexOf(" "), wordSlice.lastIndexOf("\n"));
  let cutIndex = lastSpace >= Math.floor(wordBudget * 0.5) ? lastSpace : wordBudget;
  const cutStraddle = linkSpanAt(cutIndex);
  if (cutStraddle) cutIndex = cutStraddle.start;
  const cutRaw = text.slice(0, cutIndex)
    .replace(/[,;:\-–—\s]+$/, "")
    // Strip dangling bold/italic/code markers or orphan numbered list openers (e.g. "**1.")
    .replace(/\s*(?:\*{1,2}|_{1,2}|`)\s*(?:\d+\.?)?$/, "")
    .replace(/[,;:\-–—\s]+$/, "");
  const boldCount = (cutRaw.match(/\*\*/g) ?? []).length;
  const cut = boldCount % 2 === 1 ? cutRaw.replace(/\*\*$/, "").trimEnd() : cutRaw;
  const finalCut = cut.replace(/\*\*([^*]*)$/, "$1").trimEnd();
  return `${finalCut || cutRaw}…`;
}

export function __stripDanglingTruncateTestOnly(text, maxChars) {
  return truncateAtSentence(text, maxChars);
}

/**
 * Produce a clean human-readable session/workstream label free of raw IDs.
 */
export function cleanSessionLabel(rawLabel, fallback = "Workstream", maxChars = 72) {
  let label = redactSecrets(String(rawLabel ?? ""))
    .replace(INTERNAL_ID_RE, "")
    .replace(/\s+/g, " ")
    .replace(/^[—–\-:\s]+|[—–\-:\s]+$/g, "")
    .trim();
  if (!label) return fallback;
  if (label.length <= maxChars) return label;
  const wordSlice = label.slice(0, maxChars - 1);
  const lastSpace = wordSlice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.5) ? wordSlice.slice(0, lastSpace) : wordSlice;
  return cut.replace(/[,;:\-–—\s]+$/, "").trim() || fallback;
}

/**
 * Clean, guaranteed-readable fallback message for post-send follow-through
 * updates. Contains zero robotic prefixes, zero raw session/card IDs, and
 * zero flattened Markdown tables.
 */
export function formatHumanFollowUpUpdate({
  label,
  outcomeKind = "completed",
  detail = "",
  prRef = null,
  activeGoal = null,
  openQ = null
} = {}) {
  const cleanLabel = cleanSessionLabel(label, activeGoal?.project || "Workstream");
  const cleanPr = typeof prRef === "string" && prRef.trim() ? prRef.trim() : null;
  const cleanedDetail = stripTableAndPlumbing(detail);
  const detailSaysMerged = /\bmerged\b/i.test(cleanedDetail);
  const mentionsPr = Boolean(
    cleanPr && (
      cleanedDetail.toLowerCase().includes(cleanPr.toLowerCase())
      || new RegExp(`#\\s*${cleanPr.split("#")[1] ?? ""}\\b`).test(cleanedDetail)
    )
  );

  let headline;
  if (outcomeKind === "error") {
    headline = `**${cleanLabel} — hit a snag**`;
  } else if (outcomeKind === "blocked") {
    headline = `**${cleanLabel} — needs you**`;
  } else if (outcomeKind === "unverified") {
    headline = `**${cleanLabel} — update**`;
  } else if (cleanPr && !detailSaysMerged) {
    headline = `**${cleanLabel} (${cleanPr}) — ready**`;
  } else {
    headline = `**${cleanLabel} — done**`;
  }

  const hasLinks = /\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/\S+/i.test(cleanedDetail);
  let body = truncateAtSentence(cleanedDetail || "Finished its latest turn.", hasLinks ? 650 : 340);
  if (cleanPr && !mentionsPr && !headline.includes(cleanPr)) {
    body = `${body} (PR: ${cleanPr})`;
  }

  const lines = [headline, "", body];

  if (openQ) {
    const opts = (Array.isArray(openQ.options) ? openQ.options : [])
      .map((o) => String(o ?? "").trim())
      .filter((o) => o && o.toLowerCase() !== "dismiss");
    if (opts.length > 0) {
      lines.push("", `**How to answer:** Reply with your choice (${opts.join(" / ")}) or tap it in **Needs You**.`);
    } else {
      lines.push("", "**How to answer:** Reply here or check **Needs You**.");
    }
  } else if (outcomeKind === "blocked" || outcomeKind === "error") {
    lines.push("", "**How to answer:** Reply here with how you want to handle it (or tell me to retry).");
  } else if (cleanPr && outcomeKind === "completed" && !detailSaysMerged) {
    lines.push("", `**Next:** Reply **"merge ${cleanPr}"** if you want me to merge it.`);
  }

  return lines.join("\n");
}

/**
 * Assemble a redacted, newline-preserving source context string (up to 2400
 * chars) for the hub LLM rewriter so table takeaways and full verdicts survive
 * into the crisp human summary without mid-sentence clipping.
 */
export function buildHumanRewriteContext({
  label,
  outcomeKind = "completed",
  prRef = null,
  activeGoal = null,
  openQ = null,
  rawDetail = ""
} = {}) {
  const cleanLabel = cleanSessionLabel(label, activeGoal?.project || "Workstream");
  const lines = [
    `Workstream: ${cleanLabel}`,
    `Outcome: ${outcomeKind}`
  ];
  if (prRef) lines.push(`PR: ${prRef}`);
  if (activeGoal?.goal) lines.push(`Goal: ${clampText(redactSecrets(activeGoal.goal), 200)}`);
  if (openQ?.title) {
    const opts = (Array.isArray(openQ.options) ? openQ.options : [])
      .map((o) => String(o ?? "").trim())
      .filter((o) => o && o.toLowerCase() !== "dismiss");
    lines.push(`Open decision: ${clampText(redactSecrets(openQ.title), 220)}${opts.length ? ` (options: ${opts.join(" / ")})` : ""}`);
  }
  const detailText = clampTextLines(redactSecrets(String(rawDetail ?? "").trim()), 2000);
  if (detailText) {
    lines.push("", "Agent reply / details:", detailText);
  }
  return clampTextLines(lines.join("\n"), 2400);
}
