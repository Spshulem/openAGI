// A single agent ask that carries several independent questions ("1. Reviewers:
// who approves …? 2. Certificates: which host …?") is shown as those
// questions, each with its own choices or free text, recommendation and what
// it unblocks — never as one canned "Answer all questions" / "Approve
// recommended choices" answer. Answers are sent to the agent as plain text,
// partial answers allowed; nothing here approves a merge, deploy or
// permission request.

import crypto from "node:crypto";

export const MAX_QUESTION_ITEMS = 20;

// Blanket answers a reviewer may attach to a multi-question ask. They hide
// the questions and could read as approval, so they are never offered.
export const GROUP_OPTION_RE = /^\s*(?:answer\s+(?:all|every|each)(?:\s+(?:the|of\s+the))?\s+questions?|approve\s+(?:all\s+)?(?:the\s+)?recommend(?:ed|ations?)(?:\s+(?:choices|options|answers))?|accept\s+(?:all\s+)?(?:the\s+)?recommend(?:ed|ations?)(?:\s+choices)?|approve\s+all|resolve\s+all\s+(?:release\s+)?decisions)\s*$/i;

const ITEM_START_RE = /^\s*(?:[-*•]\s*)?(\d{1,2})[.)]\s+(.*)$/;
const LABEL_RE = /^\*\*([^*]{2,80}?)\s*:?\s*\*\*\s*:?\s*(.*)$|^([A-Z][^:?.!]{1,60}):\s+(.*)$/;
const YES_NO_RE = /^(?:should|shall|is|are|do|does|did|can|could|may|will|would|must|has|have)\b/i;
const IMPERATIVE_YES_NO_RE = /^(?:deploy|merge|publish|ship|release|send|push|delete|remove|drop|create|add|run|start|stop|approve|close|open|update|retry|restart|keep|use|enable|disable|switch|allow|proceed|continue|confirm|submit|apply|install|upgrade|migrate|revert|rollback|post|share|trigger|re-?run|rebuild|archive|unblock|pin|unpin|reset|clear)\b/i;
const LEAD_IN_BOILERPLATE_RE = /^(?:nothing\s+has\s+merged\s+yet\.?|original\s+questions?(?:,\s*unchanged)?:?|questions?:?|decisions?\s+needed:?|please\s+answer:?|to\s+proceed:?)$/i;
const UNCHANGED_QUESTIONS_LEAD_IN_RE = /(?:^|\b)(?:the\s+)?(?:other|remaining|following|same|original|open|pending)\s+(?:(?:\w+\s+){0,3})?(?:questions?|items?|decisions?|approvals?)\s+(?:are|remain)(?:\s+still)?\s+(?:unchanged|open|waiting|unanswered)[:.\s]*$/i;
const PR_TOKEN_RE = /(?:([a-z0-9_.-]+\/[a-z0-9_.-]+))?#(\d{2,6})\b/gi;
const PR_CONVENTIONAL_PREFIX_RE = /^(?:fix|feat|chore|refactor|docs|test|ci|perf|build|style|revert)(?:\([^)]+\))?!?\s*:\s*/i;
const PR_BOILERPLATE_SENTENCE_RE = /^(?:based\s+on\s+main\b|stacked\s+on\b|follow[- ]?ups?\s+to\b|each\s+gap\s+is\s+already\s+on\s+main\b|requested\s+by\b|relates\s+to\b|closes\s+#|fixes\s+#)/i;
const EXPLICIT_ACTION_ASK_RE = /\b(?:merge|deploy|release|publish|ship|upload|push|approve|dismiss|delete|clear|send)\b/i;
const AFFIRMATIVE_ANSWER_RE = /^(?:yes|y|yeah|yep|yup|ok|okay|sure|approved?|go(?:\s+ahead)?|do\s+it|proceed|confirmed?|merge|deploy|release|ship|send)\b/i;
const RECOMMEND_RE = /\b(?:recommend(?:s|ed|ation)?|suggests?|prefers?|leans?\s+(?:toward|to))\b/i;
const UNBLOCKS_RE = /\b(?:unblocks?|blocks?|blocker\s+for|blocking|needed\s+(?:for|before)|required\s+(?:for|before)|so\s+(?:that\s+)?[^.?!]{3,60}\s+can|until\s+(?:this|then)|before\s+[^.?!]{3,60}\s+can)\b/i;

export function isBoilerplateLeadIn(text) {
  const cleaned = clean(text, 240);
  if (!cleaned) return true;
  if (LEAD_IN_BOILERPLATE_RE.test(cleaned)) return true;
  if (UNCHANGED_QUESTIONS_LEAD_IN_RE.test(cleaned)) return true;
  if (cleaned.length <= 80 && /:\s*$/.test(cleaned)) return true;
  return false;
}

function clean(text, max = 400) {
  const t = String(text ?? "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

function sentences(text) {
  return String(text ?? "").split(/(?<=[.?!])\s+(?=[A-Z0-9"'(#*])/).map((s) => s.trim()).filter(Boolean);
}

function stableId(index, label, question) {
  const basis = `${String(label || question).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80)}`;
  return `q${index}-${crypto.createHash("sha1").update(basis).digest("hex").slice(0, 8)}`;
}

// "restart it, or move it to another model" -> two choices; a yes/no or
// imperative action question ("Merge PR #4?", "Deploy #5...?") -> Yes / No;
// anything else is answered in words.
export function inferChoices(question) {
  const all = sentences(question);
  const asks = all.filter((s) => /\?\s*$/.test(s));
  // The asking sentence; an item phrased as a plain instruction ("restart
  // it, or move it to another model.") is still a choice between the two.
  const last = (asks[asks.length - 1] ?? all.find((s) => /,?\s+or\s+/i.test(s)) ?? "").replace(/^.*?:\s*/, "");
  const split = /^(.*\S),?\s+or\s+([^,;?]{2,60}?)\s*[?.!]?\s*$/i.exec(last);
  if (split && !/^(?:who|which|what|where|when|how)\b/i.test(last)) {
    const before = split[1];
    const b = split[2].trim();
    // The first alternative is the phrase parallel to the second: what
    // follows the last "be / is / are / to / whether / either / :" (or the
    // whole clause when short).
    const marker = /(?:^|\s)(?:be|is|are|to|whether|either|use|keep|choose)\s+(?!.*\s(?:be|is|are|to|whether|either|use|keep|choose)\s)(.+)$/i.exec(before);
    let a = (marker ? marker[1] : before).replace(/^(?:should\s+(?:i|we|they|it)\s+|do\s+(?:i|we)\s+)/i, "").replace(/[,;]\s*$/, "").trim();
    if (a.split(/\s+/).length > 8 && !a.includes(",")) a = "";
    // "PostgreSQL, MySQL, or SQLite": each alternative is its own choice;
    // a list that doesn't split cleanly is answered in words.
    const alternatives = [...a.split(/\s*,\s*/), b].map((x) => x.trim()).filter(Boolean);
    if (alternatives.length > 2) {
      const short = alternatives.every((x) => x.split(/\s+/).length <= 6);
      const distinct = new Set(alternatives.map((x) => x.toLowerCase())).size === alternatives.length;
      return short && distinct && alternatives.length <= 4 ? alternatives.map(sentenceCase) : [];
    }
    // "billed at 520 or 630 per hour": the value after the last preposition
    // is the parallel of the second value, and a unit after that value
    // ("per hour") belongs to both.
    const shared = /^(?:.*\s)?(?:at|to|for|in|by|on|from|of|with|around|about)\s+(\S+)$/i.exec(a);
    const bParts = /^(\S+)\s+(.+)$/.exec(b);
    if (shared && bParts && isValue(shared[1]) && isValue(bParts[1]) && bParts[2].split(/\s+/).length <= 4) {
      return [sentenceCase(`${shared[1]} ${bParts[2]}`), sentenceCase(b)];
    }
    if (a && b && a.toLowerCase() !== b.toLowerCase() && b.split(/\s+/).length <= 8) return [sentenceCase(a), sentenceCase(b)];
  }
  if (asks.length && asks.every((s) => {
    const stripped = s.replace(/^.*?:\s*/, "").trim();
    return (YES_NO_RE.test(stripped) || IMPERATIVE_YES_NO_RE.test(stripped)) && !/,?\s+or\s+/i.test(stripped);
  })) return ["Yes", "No"];
  return [];
}

// A numeric value (520, $630, 1.5k, 20%): only parallel values share a
// unit; ordinary words ("on Monday or postpone until Friday") never do.
function isValue(t) {
  return /^[$€£]?\d[\d.,]*[kKmM%]?$/.test(String(t ?? ""));
}

function sentenceCase(s) {
  const t = String(s ?? "").trim();
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}

// Numbered questions in an agent message, in their original order. Only a
// list with at least two items that ask something counts; the last such
// list wins (the agent's current questions, not an earlier recap).
export function extractQuestionItems(text) {
  let source = String(text ?? "").replace(/\r/g, "");
  // "Decide whether to (1) publish ... and (2) send .... Answer yes or
  // no to each." A numbered plan or an either/or is not independent consent.
  const independent = /\bwhether to\s+(\(1\)\s+.{1,1600}?)\s*[.?]\s*(?:please\s+)?(?:answer|reply)\s+yes or no (?:to|for) each\b/i.exec(source);
  if (independent) {
    const parts = [...independent[1].matchAll(/\((\d{1,2})\)\s+(.+?)(?=\s+\(\d{1,2}\)\s+|$)/g)];
    if (parts.length >= 2 && parts.every(([_, n, body], i) =>
      Number(n) === i + 1 && body.length < 375 && !/\bor\s*$/i.test(body))) {
      source = parts.map(([, n, body]) =>
        n + ". Should I " + body.replace(/(?:,?\s+and|,)\s*$/i, "") + "?").join("\n");
    }
  }
  const lines = source.split("\n");
  const lists = [];
  let current = null;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const m = ITEM_START_RE.exec(line);
    if (m) {
      const n = Number(m[1]);
      if (!current || n !== current.items.at(-1).index + 1) {
        if (n !== 1) { current = null; continue; }
        current = { startLine: lineIdx, items: [] };
        lists.push(current);
      }
      current.items.push({ index: n, body: m[2] });
    } else if (current && line.trim() && !/^\s*#{1,6}\s/.test(line) && !/^[A-Z][A-Za-z ]{2,40}:\s*$/.test(line.trim())) {
      // A wrapped or indented continuation of the current item.
      if (/^\s+\S/.test(line) || !/^[A-Z][^.]{0,40}:\s/.test(line.trim())) current.items.at(-1).body += ` ${line.trim()}`;
      else current = null;
    } else if (current && !line.trim()) {
      // A blank line may sit between items; a following non-item ends it.
    }
  }
  const asking = lists.filter((entry) => entry.items.length >= 2 && entry.items.filter((it) => /\?/.test(it.body)).length >= 2);
  const picked = asking.at(-1);
  if (!picked) return [];
  const list = picked.items;
  // Extract concise lead-in context from lines immediately before the list
  // when they carry real prose (not boilerplate headers).
  const leadInLines = [];
  for (let i = picked.startLine - 1; i >= 0 && leadInLines.length < 3; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      if (leadInLines.length > 0) break;
      continue;
    }
    if (/^\s*#{1,6}\s/.test(trimmed)) break;
    // Strip trailing boilerplate sentence fragments on a combined line
    // like "Nothing has merged yet. Original questions, unchanged:".
    const nonBoilerplate = sentences(trimmed)
      .filter((s) => !isBoilerplateLeadIn(s.trim()))
      .join(" ")
      .trim();
    if (!nonBoilerplate || isBoilerplateLeadIn(nonBoilerplate)) continue;
    leadInLines.unshift(nonBoilerplate);
  }
  const rawLeadIn = clean(leadInLines.join(" "), 220);
  const leadInContext = rawLeadIn.length >= 20 && !isBoilerplateLeadIn(rawLeadIn) ? rawLeadIn : null;
  // More than the walkthrough can show: the list is marked truncated so
  // answering the shown questions never closes the ask.
  const truncated = list.length > MAX_QUESTION_ITEMS;
  const out = list.slice(0, MAX_QUESTION_ITEMS).map((it) => {
    const raw = it.body.trim();
    // A bold prefix is a label only when question text follows it; a fully
    // bolded question ("**Should we add Redis?**") is the question itself.
    const lm0 = LABEL_RE.exec(raw);
    const lm = lm0 && String(lm0[2] ?? lm0[4] ?? "").trim() ? lm0 : null;
    const label = lm ? clean(lm[1] ?? lm[3], 80).replace(/:$/, "") : null;
    const rest = lm ? (lm[2] ?? lm[4] ?? "") : raw;
    const parts = sentences(rest);
    const questionParts = parts.filter((s) => /\?/.test(s));
    const question = clean(questionParts.length ? questionParts.join(" ") : rest, 400);
    const recommendation = clean(parts.find((s) => RECOMMEND_RE.test(s) && !/\?\s*$/.test(s)) ?? "", 240) || null;
    const unblocks = clean(parts.find((s) => UNBLOCKS_RE.test(s) && !/\?\s*$/.test(s) && s !== recommendation) ?? "", 240) || null;
    const ownContext = clean(parts.filter((s) => !/\?/.test(s) && s !== recommendation && s !== unblocks).join(" "), 300) || null;
    const qPrefix = question.toLowerCase().slice(0, 30);
    const context = ownContext || (leadInContext && (!qPrefix || !leadInContext.toLowerCase().includes(qPrefix)) ? leadInContext : null);
    return {
      itemId: stableId(it.index, label, question),
      index: it.index,
      label,
      question,
      context,
      choices: inferChoices(clean(rest, 1000)),
      freeText: true,
      recommendation,
      unblocks
    };
  });
  if (truncated) Object.defineProperty(out, "truncated", { value: list.length, enumerable: false });
  return out;
}

// The fullest numbered list among the agent's own texts (a saved excerpt is
// often clipped at the front).
export function questionItemsFor(texts = []) {
  let best = [];
  for (const text of texts) {
    if (typeof text !== "string" || !text) continue;
    const items = extractQuestionItems(text);
    if (items.length > best.length || (items.length === best.length && items.truncated && !best.truncated)) best = items;
  }
  return best;
}

// The agent's own headline decision (its DECISION CONTEXT block), when it is
// not one of the numbered questions, is the first item: it must not be
// hidden behind the list.
// Distinctive terms: numbers, and words of 4+ letters that aren't filler.
const FILLER = new Set(["should", "would", "could", "will", "with", "that", "this", "they", "them", "then", "than", "from", "into", "only", "still", "stay", "keep", "make", "have", "been", "being", "were", "what", "which", "when", "where", "while", "your", "ours", "their", "about", "after", "before", "other", "every", "each", "both", "either", "neither", "more", "less", "some", "per", "hour"]);
function distinctive(text) {
  return new Set(String(text ?? "").toLowerCase().match(/[a-z]{4,}|\d[\d.,]*/g)?.filter((w) => !FILLER.has(w)).map((w) => w.replace(/(?:ed|es|s)$/, "")) ?? []);
}

// The headline is only a combination of the numbered questions: at least
// two of its options each combine choices from two or more questions, and
// every question is covered by some option. Sharing a topic is not enough.
function combinesItems(question, options, items) {
  if (!Array.isArray(items) || items.length < 2) return false;
  const optionTerms = (Array.isArray(options) ? options : []).map((o) => distinctive(o?.label ?? o)).filter((t) => t.size);
  if (optionTerms.length < 2) return false;
  const itemTerms = items.map((it) => (Array.isArray(it.choices) ? it.choices : []).map((c) => distinctive(c)).filter((t) => t.size));
  if (itemTerms.some((choices) => !choices.length)) return false;
  const matches = (opt, choice) => [...choice].some((w) => opt.has(w));
  const itemsInOption = (opt) => itemTerms.filter((choices) => choices.some((c) => matches(opt, c))).length;
  const combined = optionTerms.filter((opt) => itemsInOption(opt) >= 2).length;
  const everyItemCovered = itemTerms.every((choices) => optionTerms.some((opt) => choices.some((c) => matches(opt, c))));
  return combined >= 2 && everyItemCovered;
}

export function mainDecisionItem(ctx, items = []) {
  const question = clean(ctx?.decision ?? "", 400);
  // A headline decision without listed options is still asked, in words.
  if (!ctx?.agentSupplied || !question) return null;
  const key = (t) => String(t ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 60);
  if (items.some((it) => key(it.question) && (key(it.question).includes(key(question).slice(0, 40)) || key(question).includes(key(it.question).slice(0, 40))))) return null;
  // A headline that only combines the numbered questions ("520 or 630
  // credits/hour; report credits charged or waived") repeats them: the
  // separate questions, each answerable on its own, are what is shown.
  if (combinesItems(question, ctx.options, items)) return null;
  return {
    itemId: `main-${crypto.createHash("sha1").update(key(question)).digest("hex").slice(0, 8)}`,
    index: 0,
    label: "Main decision",
    question,
    context: null,
    // Never the card's blanket or navigation options.
    choices: (Array.isArray(ctx.options) ? ctx.options : []).map((o) => clean(o?.label ?? o, 80))
      .filter((o) => o && !GROUP_OPTION_RE.test(o) && !/^(?:open thread|dismiss|later)$/i.test(o)).slice(0, 4),
    freeText: true,
    recommendation: clean(String(ctx.recommendation ?? "").replace(/^recommend(?:ation)?:\s*/i, ""), 240) || null,
    unblocks: clean(ctx.blocked ?? "", 240) || null
  };
}

export const ITEM_STATUSES = new Set(["unanswered", "skipped", "queued", "delivered", "failed"]);

// Items with their saved answer state, and a summary for the card.
export function withItemState(items, itemAnswers = {}, { totalQuestions = null } = {}) {
  const out = items.map((item) => {
    const saved = itemAnswers?.[item.itemId] ?? null;
    const status = saved && ITEM_STATUSES.has(saved.status) ? saved.status : "unanswered";
    return {
      ...item,
      state: {
        status,
        answer: typeof saved?.answer === "string" ? saved.answer : null,
        at: saved?.at ?? null,
        detail: saved?.detail ?? null
      }
    };
  });
  const count = (s) => out.filter((i) => i.state.status === s).length;
  const summary = {
    total: out.length,
    unanswered: count("unanswered"),
    skipped: count("skipped"),
    queued: count("queued"),
    delivered: count("delivered"),
    failed: count("failed")
  };
  summary.open = summary.unanswered + summary.skipped + summary.failed;
  if (Number.isFinite(totalQuestions) && totalQuestions > out.length) {
    summary.truncated = true;
    summary.totalQuestions = totalQuestions;
  }
  return { items: out, summary };
}

// The owner's own words, as typed: trimmed and bounded, control characters
// removed, line breaks, indentation and backticks kept.
export function ownerAnswerText(value, max = 1200) {
  const t = String(value ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/^\s*\n|\s+$/g, "");
  return t.length > max ? t.slice(0, max) : t;
}

function stripMarkdownInline(text) {
  return String(text ?? "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanPrTitleForContext(rawTitle) {
  const stripped = stripMarkdownInline(rawTitle).replace(PR_CONVENTIONAL_PREFIX_RE, "").trim();
  return clean(stripped ? sentenceCase(stripped) : stripMarkdownInline(rawTitle), 100);
}

function extractPrWhyForContext(pr, cleanTitle) {
  const raw = String(pr?.bodySummary ?? pr?.body ?? "").replace(/\r/g, "");
  if (!raw.trim()) return null;
  const titleWords = distinctive(cleanTitle);
  const candidates = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || /^#{1,6}\s+/.test(trimmed)) continue;
    const withoutBullet = trimmed.replace(/^(?:[-*•]\s+|\d{1,2}[.)]\s+)/, "");
    const plain = stripMarkdownInline(withoutBullet);
    if (!plain) continue;
    for (const s of sentences(plain)) {
      const st = s.trim();
      if (st.length < 20) continue;
      if (PR_BOILERPLATE_SENTENCE_RE.test(st)) continue;
      const stWords = distinctive(st);
      if (titleWords.size > 0 && stWords.size > 0) {
        const overlap = [...stWords].filter((w) => titleWords.has(w)).length;
        if (overlap / Math.max(stWords.size, 1) >= 0.85) continue;
      }
      candidates.push(st);
    }
  }
  const best = candidates[0] ?? null;
  return best ? clean(best, 120) : null;
}

function buildPrCatalogIndex(prCatalog) {
  const byRef = new Map();
  const byNumber = new Map();
  if (!prCatalog) return { byRef, byNumber };
  const entries = prCatalog instanceof Map
    ? [...prCatalog.entries()]
    : Array.isArray(prCatalog)
      ? prCatalog.map((v) => [v?.ref ?? null, v])
      : (typeof prCatalog === "object" ? Object.entries(prCatalog) : []);
  const seenInNumber = new Map();
  for (const [key, pr] of entries) {
    if (!pr || typeof pr !== "object") continue;
    const refRaw = typeof pr.ref === "string" && pr.ref.includes("#")
      ? pr.ref
      : (typeof key === "string" && key.includes("#") ? key : null);
    const refLower = refRaw ? refRaw.trim().toLowerCase() : null;
    if (refLower && !byRef.has(refLower)) byRef.set(refLower, pr);
    const numMatch = refRaw ? /#(\d+)$/.exec(refRaw) : null;
    const num = Number.isFinite(Number(pr.number)) ? String(Number(pr.number)) : (numMatch ? numMatch[1] : null);
    if (!num) continue;
    if (!byNumber.has(num)) {
      byNumber.set(num, []);
      seenInNumber.set(num, new Set());
    }
    const dedupeKey = refLower ?? `${num}:${String(pr.title ?? "").toLowerCase()}`;
    if (!seenInNumber.get(num).has(dedupeKey)) {
      seenInNumber.get(num).add(dedupeKey);
      byNumber.get(num).push(pr);
    }
  }
  return { byRef, byNumber };
}

function clampLinesPreservingBullets(text, max) {
  if (text.length <= max) return text;
  const out = [];
  let len = 0;
  for (const line of text.split("\n")) {
    const nextLen = len + (out.length ? 1 : 0) + line.length;
    if (nextLen > max) {
      if (!out.length) return clean(line, max);
      break;
    }
    out.push(line);
    len = nextLen;
  }
  return out.join("\n");
}

// Enrich question items that reference bare PR numbers (#12651, #12640, ...)
// with plain-English PR titles, [DRAFT] flags, and 1-sentence Why summaries.
export function enrichQuestionItemsWithPrContext(items, prCatalog, { defaultRepo = null } = {}) {
  if (!Array.isArray(items) || !items.length) return Array.isArray(items) ? items : [];
  const { byRef, byNumber } = buildPrCatalogIndex(prCatalog);
  const defaultRepoLower = typeof defaultRepo === "string" && defaultRepo.trim() ? defaultRepo.trim().toLowerCase() : null;
  return items.map((item) => {
    const baseContext = item?.context && !isBoilerplateLeadIn(item.context) ? item.context : null;
    const scanText = [item?.label, item?.question].filter(Boolean).join(" ");
    const seenNums = new Set();
    const resolved = [];
    PR_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = PR_TOKEN_RE.exec(scanText)) !== null) {
      const explicitRepo = m[1] ? m[1].toLowerCase() : null;
      const num = m[2];
      const key = explicitRepo ? `${explicitRepo}#${num}` : num;
      if (seenNums.has(key)) continue;
      seenNums.add(key);
      let pr = null;
      if (explicitRepo) {
        pr = byRef.get(`${explicitRepo}#${num}`) ?? null;
      } else {
        if (defaultRepoLower) pr = byRef.get(`${defaultRepoLower}#${num}`) ?? null;
        if (!pr) {
          const matches = byNumber.get(num) ?? [];
          if (matches.length === 1) pr = matches[0];
        }
      }
      if (pr && (pr.title || pr.bodySummary || pr.body)) resolved.push({ num, pr });
    }
    if (!resolved.length) {
      return baseContext === item?.context ? item : { ...item, context: baseContext };
    }
    const maxBullets = 5;
    const shown = resolved.slice(0, maxBullets);
    const bullets = shown.map(({ num, pr }) => {
      const isDraft = pr.isDraft === true || pr.draft === true;
      const title = cleanPrTitleForContext(pr.title || `PR #${num}`);
      const why = extractPrWhyForContext(pr, title);
      return clean(`#${num}${isDraft ? " [DRAFT]" : ""}: ${title}${why ? ` — ${why}` : ""}`, 170);
    });
    if (resolved.length > maxBullets) {
      bullets.push(`(+${resolved.length - maxBullets} more)`);
    }
    const prSummary = clampLinesPreservingBullets(bullets.join("\n"), 850);
    if (!baseContext) return { ...item, context: prSummary };
    const firstTitle = cleanPrTitleForContext(shown[0].pr.title || "").toLowerCase().slice(0, 24);
    if (firstTitle && baseContext.toLowerCase().includes(firstTitle)) {
      return baseContext === item?.context ? item : { ...item, context: baseContext };
    }
    const merged = clampLinesPreservingBullets(`${baseContext}\n${prSummary}`, 950);
    return { ...item, context: merged };
  });
}

export const ANSWERS_ONLY_NOTE = "These are answers to your questions only. They do not approve any merge, deploy, permission or other action; ask for those separately.";
export const SCOPED_ANSWERS_NOTE = "These answers apply only to the numbered items answered above. Do not take any other merge, deploy, permission or external action not explicitly approved above.";

// One plain-text reply to the agent: each answered question by number and
// label, skipped ones named as still open. A group or recommended answer is
// never sent on the owner's behalf: only the words the owner chose.
export function composeItemsReply(items, { answers = [], skipped = [] } = {}) {
  const byId = new Map(items.map((i) => [i.itemId, i]));
  const lines = [];
  const answered = [];
  let hasExplicitApproval = false;
  for (const entry of answers) {
    const item = byId.get(entry?.itemId);
    const text = ownerAnswerText(entry?.answer);
    if (!item || !text || GROUP_OPTION_RE.test(text)) continue;
    answered.push(item.itemId);
    const isExplicitApproval = EXPLICIT_ACTION_ASK_RE.test(String(item.question ?? "")) && AFFIRMATIVE_ANSWER_RE.test(text);
    if (isExplicitApproval) hasExplicitApproval = true;
    const head = `${item.index ? `${item.index}.` : ""}${item.label ? `${item.index ? " " : ""}${item.label}:` : ""}`;
    // A multi-line answer (code, config) is sent exactly as typed, on its
    // own lines below the question it answers.
    const lineBody = !text.includes("\n") && isExplicitApproval && item.question
      ? `${clean(item.question, 160)} — ${text}`
      : text;
    lines.push(text.includes("\n") ? `${head}\n${text}` : `${head}${head ? " " : ""}${lineBody}`);
  }
  const skippedItems = skipped.map((id) => byId.get(id)).filter(Boolean).filter((i) => !answered.includes(i.itemId));
  if (!lines.length && !skippedItems.length) return null;
  const parts = [];
  if (lines.length) parts.push(`Answers to your questions (${lines.length} of ${items.length}):`, ...lines);
  if (skippedItems.length) {
    parts.push("", `Not answered yet (still open, I'll come back to them): ${skippedItems.map((i) => `${i.index}${i.label ? ` ${i.label}` : ""}`).join(", ")}.`);
  }
  parts.push("", hasExplicitApproval ? SCOPED_ANSWERS_NOTE : ANSWERS_ONLY_NOTE);
  return { text: parts.join("\n"), answered, skipped: skippedItems.map((i) => i.itemId) };
}
