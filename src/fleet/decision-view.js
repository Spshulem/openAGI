// The Needs You decision contract every client renders, in this order:
//   1. Goal: the owner's goal or user story, in plain language.
//   2. Status: what is done, what is blocked, what is unverified, and the
//      facts for each PR involved.
//   3. Decision: the exact choice, each option with its consequence, admin
//      bypass labelled plainly.
//   4. Recommendation: which option and why.
// Anything the source does not state is labelled unknown, never invented.
// Built only from the card's verified decision context and the agent's own
// words: no raw Markdown tables, internal routing or IDs reach the owner.

const BRACKET_LABEL_RE = /\[\s*\d+\s*\.[^\]]{0,60}\]\s*/g;
const SECTION_PREFIX_RE = /^\s*(?:recommend(?:ation|ed)?|decision|goal|status)\s*:\s*/i;
// Instructions about which agent or session should do the work, and the
// internal identifiers that come with them, are routing, not the goal.
const ROUTING_RE = /\b(?:route|routed|routing|re-?route|hand(?:ed|ing)?\s+(?:it\s+)?off|delegate[ds]?)\b[^.;]*\b(?:owner|agent|session|workspace|thread|chat)\b|\bif\s+viable\b|\bpaseo\b|\b(?:srv|wks|fq|msg)_[\w-]{4,}|\b(?:session|thread)\s+[0-9a-f]{8}(?:-[0-9a-f]{4}){0,4}\b|\bimported-history\b/i;
const UNVERIFIED_RE = /\b(?:not\s+(?:yet\s+)?(?:verified|checked|tested|confirmed|run|deployed|done|configured)|unverified|untested|still\s+(?:running|queued|pending|in\s+progress)|(?:verification|ci|checks?|tests?|run|qa)\s+(?:is\s+|are\s+|remains?\s+)?(?:still\s+)?(?:running|queued|pending|in\s+progress|unavailable|missing|incomplete|skipped)|(?:preview|callback|staging|prod(?:uction)?)\s+(?:access|callback|qa|verification)\s+(?:is\s+|remains?\s+)?(?:unavailable|missing|pending)|hasn'?t\s+(?:picked|run|been\s+(?:verified|checked))|no\s+(?:ci|checks?|status|production\s+deploy(?:ment)?)\s+(?:runs?\s+|or\s+\w+\s+\w+\s+)?(?:has\s+|have\s+|was\s+|were\s+)?(?:shown|reported|appeared|done|completed|run)|i\s+didn['’]?t\s+(?:query|run|check|test|verify)|no\s+changes?\s+(?:have\s+been|were)\s+made|no\s+(?:platform\s+upload|ad\s+launch|spend|release)\s+(?:has\s+been|was|exists))\b/i;
const BLOCKED_RE = /\b(?:blocked|blocker|needs?\s+(?:your|an?|the|one|1)\b|requires?\b|still\s+(?:requires?|needs?|lacks?)|waiting\s+(?:on|for)|can(?:no|')t\s+(?:proceed|merge|approve|continue)|lacks?\b|remains?\s+unavailable|access\s+is\s+missing|explicitly\s+stopped\s+before|execution\s+is\s+paused|paused\s+on\b|submissions?\s+(?:are|is)\s+closed|no\s+external\s+message|will\s+(?:not|never)\s+be\s+sent\s+without|won['’]t\s+send\s+without|without\s+your\s+(?:ok|approval)|approve\s+a\s+fresh|make\s+[^.]{0,60}\bdeclaration|sign-in,\s*about\s+\d+|reply\s+also\s+requests)\b/i;
const BYPASS_RE = /\b(?:admin(?:istrator)?\s+(?:rights|override|merge|bypass|privileges)|bypass(?:ing)?|override\s+(?:the\s+)?(?:required\s+)?review|over\s+(?:the\s+)?required\s+review|without\s+(?:the\s+)?(?:required\s+)?(?:review|approval)|skip(?:ping)?\s+(?:the\s+)?(?:required\s+)?review)\b/i;
const MERGE_RE = /\bmerge\b/i;
// A failed check or error is a blocker, never completed work; "no failing
// checks" is not a failure.
const FAILED_RE = /\b(?:fail(?:s|ed|ing|ure|ures)?|errored|errors?|broken|regress(?:ed|ion)|rejected|crash(?:ed|es|ing)?|timed\s*out)\b/i;
const NOT_FAILED_RE = /\b(?:no|zero|0|without|none)\s+(?:other\s+|new\s+|more\s+)?(?:failing|failures?|errors?|failed|regressions?)\b|\bnot\s+(?:fail|failing|broken)\b/i;
const isFailure = (s) => FAILED_RE.test(s) && !NOT_FAILED_RE.test(s);
// Words that reject what follows ("do not merge now", "rather than merging").
const NEGATION_RE = /\b(?:do\s+not|don'?t|does\s+not|should\s+not|shouldn'?t|not|never|avoid|instead\s+of|rather\s+than|against)\b[^.;!?]*/gi;

// A status icon that is the whole value says something: it becomes a word.
// An icon beside its own text is only decoration and is dropped.
// Markdown emphasis pairs only: "**word**" anywhere a word starts, and
// "__word__" set off by spaces or punctuation. Lone or path-embedded
// markers ("rm -rf **/build", "/tmp/__cache__") are command text.
export function stripEmphasis(text) {
  return asText(text)
    // Convert inline markdown links `[label](https://...)` to plain readable
    // `label` so Status/Goal prose never renders raw `[...](https://...)` syntax
    // (the URL itself is extracted into clickable `evidence` links).
    .replace(/(?<!!)\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)>"']+)\)/g, "$1")
    .replace(/\*\*(?=\S)([^*\n]*?\S)\*\*(?!\*)/g, "$1")
    .replace(/(^|[\s(])__(?=[^\s_])([^_\n]*?[^\s_])__(?=$|[\s.,;:!?)])/gm, "$1$2")
    // Orphaned bold markers left behind when a titled bullet or heading is
    // split across sentences ("** Five calls: D1: ..."), while keeping path
    // globs like "**/build" intact (those have "/" immediately after "**").
    .replace(/(^|\n)\*\*[ \t]+(?=\S)/g, "$1")
    .replace(/([ \t])\*\*[ \t]+(?=\S)/g, "$1")
    .replace(/(?<=\S)[ \t]+\*\*(?=[ \t]*(?:$|\n))/g, "");
}

export function iconsToWords(text) {
  return asText(text)
    .replace(/(^|[\s|(:])[✅✔☑]\uFE0F?(?=\s*(?:$|[|,;.)]))/gmu, "$1passed")
    .replace(/(^|[\s|(:])[❌✖✗]\uFE0F?(?=\s*(?:$|[|,;.)]))/gmu, "$1failed")
    .replace(/(^|[\s|(:])⚠\uFE0F?(?=\s*(?:$|[|,;.)]))/gmu, "$1warning")
    .replace(/[✅✔☑❌✖✗⚠]\uFE0F?\s*/gu, "");
}
const GENERIC_REC_RE = /\bif the caveats above look right\b|\bpick another option\b|\breply below\b|\bopen details\b|^\s*(?:recommend:\s*)?session finished\b|^\s*(?:recommend:\s*)?review the latest context on\b|\bto\s+move\s+forward\s+now,\s+or\b|\bto\s+take\s+the\s+alternative\s+path\b|\bto\s+unblock\s+and\s+continue\s+this\s+task\b/i;
const WAITS_FOR_REVIEW_RE = /\b(?:wait|after\s+(?:review|approval)|once\s+(?:reviewed|approved)|when\s+(?:reviewed|approved)|teammate|reviewer|stop\s+at)\b/i;
const STOP_WORDS = new Set(["the", "and", "for", "with", "both", "then", "now", "this", "that", "them", "its", "all", "a", "an", "to", "of", "on", "or", "it"]);

function asText(value) {
  return typeof value === "string" ? value : "";
}

function sentenceCase(text) {
  const t = String(text ?? "").trim();
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}

function clamp(text, max) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:]+$/, "")}…`;
}

// "| PR | Certificate | … |" tables become one plain fact list per row.
export function markdownTableRows(text) {
  const lines = asText(text).split(/\n/);
  const rows = [];
  let header = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!/^\|.*\|$/.test(line)) { header = null; continue; }
    const cells = line.slice(1, -1).split("|").map((c) => iconsToWords(stripEmphasis(c).replace(/`/g, "")).trim());
    if (cells.every((c) => /^:?-{2,}:?$/.test(c) || c === "")) continue;
    if (!header) { header = cells; continue; }
    rows.push(Object.fromEntries(cells.map((c, i) => [header[i] || `Column ${i + 1}`, c])));
  }
  return rows;
}

// One flat line per table row ("#8685 reports flag consolidation —
// Certificate: passed; Conflicts: none"), so a table never prints as pipes.
function tableToSentences(text) {
  const out = [];
  let buffer = [];
  const flush = () => {
    if (!buffer.length) return;
    for (const row of markdownTableRows(buffer.join("\n"))) {
      const entries = Object.entries(row).filter(([, v]) => v);
      if (!entries.length) continue;
      const [[, first], ...rest] = entries;
      out.push(`${first} — ${rest.map(([k, v]) => `${k}: ${v}`).join("; ")}`);
    }
    buffer = [];
  };
  for (const raw of asText(text).split(/\n/)) {
    if (/^\s*\|.*\|\s*$/.test(raw)) { buffer.push(raw); continue; }
    flush();
    out.push(raw);
  }
  flush();
  return out.join("\n");
}

const INTERNAL_SUPERVISOR_STATUS_RE = /^(?:guarded:|supervisor(?:\s+review)?\s*:\s*guarded:|review\s+said:|pinned\s+by\s+the\s+owner|no\s+related\s+thread\s+names)/i;
const FLATTENED_TABLE_RESIDUE_RE = /\|\s*(?:Pass|Fail(?:ed)?|Refused|Skipped|Pending|Blocked)\b[\s;]*(?:\||$)|(?:\bResult:\s*(?:Pass|Fail|Refused)\b.*){2,}/i;
const TRUNCATED_FRAGMENT_RE = /^(?:…|\.\.\.)|["“][^"”]{0,20}(?:…|\.\.\.)$/;
const INTERNAL_ID_REPLY_RE = /\b(?:supervisor|agent|session|thread)\s+[0-9a-f]{7,12}\b|\b(?:srv|wks|fq|tw)_[A-Za-z0-9_-]{4,}\b/i;

// Plain owner-facing prose: no review-template labels ("[1. Agent Goal]"),
// no table pipes, no Markdown emphasis, no internal routing sentences.
export function cleanDecisionProse(text, { max = 600, dropRouting = true, keepLines = false } = {}) {
  // Only real table structure is residue: a row framed by pipes ("| PR |
  // CI |") or a separator ("|---|"), or flattened inline pipe-table rows.
  // Shell operators ("npm test || rm …", "a | b") are command text and stay.
  const residue = (s) => /^\s*\|.*\|\s*\.?\s*$/.test(s)
    || /\|\s*:?-{3,}:?\s*\|/.test(s)
    || /^\s*:?-{3,}(?:\s+:?-{3,})*\s*\.?\s*$/.test(s)
    || FLATTENED_TABLE_RESIDUE_RE.test(s);
  const rawBaseRaw = tableToSentences(iconsToWords(asText(text)))
    .replace(BRACKET_LABEL_RE, "")
    .split(/(`[^`]*`)/)
    // Code spans are literal; elsewhere only real emphasis pairs are removed
    // ("**word**", " __word__ "), never "__cache__" in a path or "**/build".
    .map((part) => (part.startsWith("`") && part.endsWith("`") && part.length > 1 ? part.slice(1, -1) : stripEmphasis(part)))
    .join("");
  // Keep exact paths on permission commands (dropRouting: false); shorten raw
  // server paths in owner-facing Status/Goal/Blocked prose.
  const rawBase = dropRouting
    ? rawBaseRaw
        .replace(/\/(?:home|Users|var|tmp|etc)\/[\w./-]*\/([\w.-]+\.\w{1,8})\b/g, "the saved file ($1)")
        .replace(/\/(?:home|Users|var|tmp|etc)\/[\w./-]{3,}/g, "the workspace folder")
    : rawBaseRaw;
  // Drop a broken leading mid-word slice ("…eal can be tested" / "...he previewed")
  // cleanly up to the next sentence or line boundary.
  const base = /^(?:…|\.\.\.)\s*[a-z]/.test(rawBase)
    ? (() => {
        const rest = rawBase.replace(/^(?:…|\.\.\.)+/, "");
        const m = /[.!?]\s+(?=[A-Z#(])|\n+/.exec(rest);
        return m ? rest.slice(m.index + m[0].length) : "";
      })()
    : rawBase;
  if (keepLines) {
    // Line structure ("Options:\n- Rotate key") is kept for clients that
    // render it; each line is cleaned on its own.
    const lines = base.split(/\n/).map((line) => {
      const bullet = /^\s*[-*•]\s+/.exec(line)?.[0] ?? "";
      const body = splitSentences(line.slice(bullet.length))
        .filter((s) => !residue(s) && !TRUNCATED_FRAGMENT_RE.test(s) && (!dropRouting || !ROUTING_RE.test(s)))
        .join(" ")
        .replace(/[ \t]+/g, " ")
        .trim();
      return body ? `${bullet ? "- " : ""}${body}` : (line.trim() ? null : "");
    }).filter((l) => l !== null);
    const out = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    return out ? (out.length > max ? `${out.slice(0, max - 1).trimEnd()}…` : out) : null;
  }
  // A table already flattened onto one line upstream leaves only pipe and
  // dash residue: that fragment is dropped, never shown.
  const t = splitSentences(base.replace(/^\s*[-*•]\s+/gm, ""))
    .filter((s) => !residue(s) && !TRUNCATED_FRAGMENT_RE.test(s) && (!dropRouting || !ROUTING_RE.test(s)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return t ? clamp(t, max) : null;
}

function splitSentences(text) {
  return asText(text)
    .split(/\n+|(?<=[.!?])\s+(?=(?:[A-Z#(]|\d+[.)]\s+\S))/)
    .map((s) => s.replace(/\s+\d+[.)]\s*$/, "").trim())
    .filter(Boolean);
}

const PR_REF_RE = /#(\d{1,7})\b/;
const QUALIFIED_PR_RE = /(?:\b([\w.-]+\/[\w.-]+))?#(\d{1,7})\b/;

// Per-PR facts recovered from the agent's tables and the card's PR context.
function prFacts({ texts = [], prContext = null, prRef = null, knownPrRefs = [] }) {
  // Keyed by the repository-qualified reference when the source gives one
  // (acme/api#123 and acme/web#123 are two PRs); a bare #123 joins the one
  // qualified PR with that number, if there is exactly one.
  const byRef = new Map();
  const refOf = (text) => {
    const m = QUALIFIED_PR_RE.exec(String(text ?? ""));
    return m ? (m[1] ? `${m[1]}#${m[2]}` : `#${m[2]}`) : null;
  };
  const fleetByBare = new Map();
  for (const raw of knownPrRefs ?? []) {
    const m = QUALIFIED_PR_RE.exec(String(raw ?? ""));
    if (!m || !m[1]) continue;
    const bareKey = `#${m[2]}`;
    const qualifiedRef = `${m[1]}#${m[2]}`;
    const lower = qualifiedRef.toLowerCase();
    let set = fleetByBare.get(bareKey);
    if (!set) {
      set = new Set();
      fleetByBare.set(bareKey, set);
    }
    let exists = false;
    for (const existing of set) {
      if (existing.toLowerCase() === lower) {
        exists = true;
        break;
      }
    }
    if (!exists) set.add(qualifiedRef);
  }
  // One value per PR and column: sources are read oldest to newest (saved
  // snapshot, ask, live agent message, then live PR state), so a newer
  // value replaces an older one instead of sitting beside it.
  const add = (ref, title, facts) => {
    if (!ref) return;
    const entry = byRef.get(ref) ?? { ref, title: null, facts: new Map() };
    if (title && !entry.title) entry.title = clamp(title, 120);
    for (const [column, value] of facts) if (column && value) entry.facts.set(column, value);
    byRef.set(ref, entry);
  };
  for (const text of texts) {
    for (const row of markdownTableRows(text)) {
      const entries = Object.entries(row);
      const refCell = entries.find(([, v]) => PR_REF_RE.test(v));
      if (!refCell) continue;
      const ref = refOf(refCell[1]);
      const title = refCell[1].replace(QUALIFIED_PR_RE, "").replace(/^\W+|\W+$/g, "").trim() || null;
      const facts = entries
        .filter(([k]) => k !== refCell[0])
        .filter(([, v]) => v && !/^[-—–]$/.test(v))
        .map(([k, v]) => [k, v]);
      add(ref, title, facts);
    }
  }
  if (prContext && (prContext.ref || prRef)) {
    const ref = refOf(prContext.ref ?? prRef);
    if (ref) {
      const facts = [];
      if (prContext.ciState) facts.push(["CI", String(prContext.ciState).toLowerCase()]);
      if (prContext.mergeState) facts.push(["Merge state", String(prContext.mergeState).toLowerCase()]);
      add(ref, prContext.title ?? null, facts);
    }
  }
  for (const [key, entry] of [...byRef]) {
    if (!key.startsWith("#")) continue;
    const qualified = [...byRef.keys()].filter((k) => !k.startsWith("#") && k.endsWith(key));
    if (qualified.length === 1) {
      const target = byRef.get(qualified[0]);
      if (entry.title && !target.title) target.title = entry.title;
      for (const [column, value] of entry.facts) if (!target.facts.has(column)) target.facts.set(column, value);
      byRef.delete(key);
    } else if (qualified.length === 0) {
      const fleetCandidates = fleetByBare.get(key);
      if (fleetCandidates && fleetCandidates.size === 1) {
        entry.ref = [...fleetCandidates][0];
      }
    }
  }
  return [...byRef.values()].slice(0, 6).map((entry) => ({
    ...entry,
    facts: [...entry.facts].map(([column, value]) => `${column}: ${value}`)
  }));
}

function normalizeWords(text) {
  return asText(text).toLowerCase().replace(/[^a-z0-9#\s]/g, " ").split(/\s+/).filter((w) => w && !STOP_WORDS.has(w));
}

// The option the recommendation names: an exact phrase first, then a clear
// word match. A tie names no option rather than guessing.
export function matchRecommendedOption(recommendation, options) {
  // What the recommendation rejects ("do not merge now") never counts as
  // what it recommends; an ambiguous match names no option.
  const rec = asText(recommendation).toLowerCase().replace(NEGATION_RE, " ");
  if (!rec.trim() || !Array.isArray(options) || !options.length) return null;
  const phrase = options.filter((o) => {
    const label = asText(o.label ?? o).toLowerCase().trim();
    return label.length >= 3 && new RegExp(`(?:^|[^a-z0-9])${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9])`).test(rec);
  });
  if (phrase.length === 1) return phrase[0];
  if (phrase.length > 1) {
    // When the recommendation explicitly leads with one specific option followed
    // by a delimiter (e.g. "both — narrow selection and report partial results",
    // NOT an ambiguous choice like "Merge or wait"), prefer that leading option.
    const trimmedRec = rec.replace(/^\s*(?:recommend(?:ed|ation)?\s*:\s*)?/i, "").trim();
    const leading = phrase.filter((o) => {
      const label = asText(o.label ?? o).toLowerCase().trim();
      return label.length >= 3 && new RegExp(`^["'“”]?${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'“”]?\\s*(?:—|–|:|\\.|;)`).test(trimmedRec);
    });
    if (leading.length === 1) return leading[0];
    return null;
  }
  const recWords = new Set(normalizeWords(rec));
  const scored = options.map((o) => {
    const words = normalizeWords(o.label ?? o);
    const hit = words.filter((w) => recWords.has(w)).length;
    return { o, score: words.length ? hit / words.length : 0 };
  }).filter((s) => s.score >= 0.75).sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  if (scored.length > 1 && scored[0].score === scored[1].score) return null;
  return scored[0].o;
}

// Merging over a required review with admin rights, said plainly.
export function isAdminBypassOption(label, decisionText = "") {
  const l = asText(label);
  if (BYPASS_RE.test(l)) return true;
  return MERGE_RE.test(l) && !WAITS_FOR_REVIEW_RE.test(l) && BYPASS_RE.test(asText(decisionText));
}

export const ADMIN_BYPASS_NOTE = "Admin bypass: merges without the required review";

// Detects open-ended / meta-verb placeholder action labels that ask the owner
// to supply information instead of naming a concrete choice (e.g. "Choose a
// domain", "Name Studio owner", "Identify TikTok owner", "Provide API key",
// "Answer question", "I'll provide a local file path"). Concrete action choices
// ("Approve both", "Merge #11295", "Wait for CI", "Review #449", "Open thread")
// always return false.
const INPUT_SEEKING_EXACT_RE = /^(?:answer(?:\s+(?:the\s+|this\s+)?questions?)?|reply(?:\s+(?:below|here|with\s+(?:your\s+)?(?:answer|details?|instructions?|guidance|choice|value)))?|type(?:\s+(?:your\s+)?(?:answer|response|reply|value|here))?|custom(?:\s+(?:answer|reply|input|value))?|other)$/i;
const INPUT_SEEKING_META_VERB_RE = /^(?:choose|pick|select|name|identify|provide|enter|specify|supply|share|tell|give|explain|describe|clarify|decide)\b(?:\s+(.+))?$/i;
const INPUT_SEEKING_FIRST_PERSON_RE = /^(?:i['’]ll|i\s+will|let\s+me)\s+(?:provide|share|give|send|paste|enter|upload|supply|specify|name|type)\b/i;
const INPUT_SEEKING_DEFER_EXCEPTION_RE = /^decide\s+(?:later|tomorrow|next\s+\w+)$/i;

export function isInputSeekingActionLabel(label) {
  const clean = asText(label)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.…?:!]+$/, "")
    .trim();
  if (!clean) return false;
  if (INPUT_SEEKING_DEFER_EXCEPTION_RE.test(clean)) return false;
  if (INPUT_SEEKING_EXACT_RE.test(clean)) return true;
  if (INPUT_SEEKING_FIRST_PERSON_RE.test(clean)) return true;
  return INPUT_SEEKING_META_VERB_RE.test(clean);
}

export function buildInputPlaceholderForAction(label) {
  const clean = asText(label).trim();
  if (/\b(?:file\s+path|local\s+file|local\s+path|path)\b/i.test(clean)) return "e.g. ~/Movies/clip.mp4 or /path/to/file";
  if (/\bdomain\b/i.test(clean)) return "e.g. app.example.com";
  if (/\b(?:url|link|endpoint)\b/i.test(clean)) return "https://…";
  if (/\b(?:owner|reviewer|assignee|contact|person|lead)\b/i.test(clean)) return "Name or @handle…";
  if (/\bbranch\b/i.test(clean)) return "e.g. main or feature/…";
  if (/\bemail\b/i.test(clean)) return "name@company.com";
  if (/\b(?:key|token|secret|password|credential)\b/i.test(clean)) return "Enter value…";
  return "Type your answer…";
}

export function stripHandoffPreamble(text) {
  const raw = asText(text).trim();
  if (!raw) return "";
  let cleaned = raw
    // Drop trailing internal handoff checklists ("### Start here (do NOT redo...) ...").
    .replace(/\s*#{2,}\s*Start\s+here\b[\s\S]*$/i, "")
    .replace(/\s*Read\s+[\w./-]+\.md\b[\s\S]*$/i, "")
    .trim();
  // Rewrite "You are taking over the <X> production from paused Claude agent (...)"
  // into plain owner-facing "<X> production".
  const takeoverMatch = /^You\s+are\s+taking\s+over\s+(?:the\s+)?(.+?)\s+from\s+(?:a\s+|the\s+)?(?:paused|previous|old|rate-limited)\s+(?:Claude|Codex|OpenAI|Anthropic|Paseo|agent)\b[^.]*\.?/i.exec(cleaned);
  if (takeoverMatch?.[1]) {
    const rest = cleaned.slice(takeoverMatch[0].length).trim();
    cleaned = rest ? `${takeoverMatch[1].trim()}. ${rest}` : takeoverMatch[1].trim();
  }
  return cleaned.replace(/\s+/g, " ").trim();
}

export function buildInputPromptForAction(label, { headline = null, decisionQuestion = null, decisionFact = null, askContext = null } = {}) {
  const head = cleanDecisionProse(headline, { max: 140, dropRouting: false });
  const detail = cleanDecisionProse(decisionQuestion, { max: 220, dropRouting: false })
    || cleanDecisionProse(decisionFact, { max: 220, dropRouting: false })
    || cleanDecisionProse(askContext, { max: 220, dropRouting: false });
  if (head && detail) {
    const headLower = head.toLowerCase();
    const detailLower = detail.toLowerCase();
    if (detailLower.includes(headLower.slice(0, Math.min(28, headLower.length)))) return clamp(detail, 260);
    if (headLower.includes(detailLower.slice(0, Math.min(28, detailLower.length)))) return clamp(head, 260);
    return clamp(`${head} — ${detail}`, 280);
  }
  if (head) return clamp(head, 240);
  if (detail) return clamp(detail, 240);
  const cleanLabel = sentenceCase(asText(label).trim());
  return cleanLabel ? `Provide your answer for: ${cleanLabel}` : "Type your answer for this decision.";
}

const MULTI_REC_REF_RE = /\b(?:all\s+(?:\d+|two|three|four|five|six|seven|eight)|stated\s+recommendations?|each\s+recommendation|following\s+recommendations?)\b/i;

function extractConcreteRecommendationItems(agentTexts = [], recText = "") {
  if (!recText || !MULTI_REC_REF_RE.test(recText)) return [];
  if (/\bD1\s*:/i.test(recText) && /\bD2\s*:/i.test(recText)) return [];
  const items = [];
  const seen = new Set();
  for (const raw of [...agentTexts].reverse()) {
    const cleaned = stripEmphasis(asText(raw));
    // Preserve embedded periods (decimals like "0.5 hours", dotted identifiers
    // like "gmail.modify", filenames/domains) while still ending at sentence
    // periods (followed by whitespace or end-of-string), semicolons, newlines,
    // or the next D<n> item marker.
    const dMatches = [...cleaned.matchAll(/\b(D\d)\s*[:—–-]\s*((?:(?!\bD\d\s*[:—–-])(?:\.(?=\S)|[^;\n.])){4,180})/gi)];
    if (dMatches.length >= 2) {
      for (const m of dMatches.slice(0, 6)) {
        const value = m[2].trim().replace(/[.]+$/, "");
        const label = `${m[1].toUpperCase()}: ${clamp(value, 110)}`;
        const key = m[1].toUpperCase();
        if (!seen.has(key)) { seen.add(key); items.push(label); }
      }
      if (items.length >= 2) return items;
    }
    const numMatches = [...cleaned.matchAll(/(?:^|\n)\s*(?:[-*•]\s*)?(\d+)\.\s+([^\n]{6,140})/g)];
    if (numMatches.length >= 2) {
      for (const m of numMatches.slice(0, 6)) {
        const key = m[1];
        if (!seen.has(key)) { seen.add(key); items.push(`${m[1]}. ${clamp(m[2].trim(), 90)}`); }
      }
      if (items.length >= 2) return items;
    }
  }
  return items;
}

export function buildDecisionView({ ctx = null, options = [], recommendation = null, prContext = null, prRef = null, agentTexts = [], statusTexts = agentTexts, itemName = null, knownPrRefs = [] } = {}) {
  const unknowns = [];

  // 1. Goal.
  const prTitleClean = cleanDecisionProse(prContext?.title, { max: 140 });
  const prNumLabel = (() => {
    const m = QUALIFIED_PR_RE.exec(String(prContext?.ref ?? prRef ?? ""));
    return m ? `PR #${m[2]}` : null;
  })();
  const rawGoalText = cleanDecisionProse(stripHandoffPreamble(ctx?.goal), { max: 900 })
    || cleanDecisionProse(stripHandoffPreamble(ctx?.assignment), { max: 900 })
    || (prTitleClean ? `${prNumLabel ? `${prNumLabel}: ` : ""}${prTitleClean}` : null);
  const goalMentionsPr = Boolean(prNumLabel && new RegExp(`#${prNumLabel.replace(/^PR #/, "")}\\b`).test(rawGoalText ?? ""));
  const prSuffix = prTitleClean
    ? (prNumLabel && !goalMentionsPr ? `${prNumLabel}: ${prTitleClean}` : prTitleClean)
    : null;
  const goalText = rawGoalText && prSuffix && !rawGoalText.toLowerCase().includes(prTitleClean.toLowerCase().slice(0, 24))
    ? clamp(`${rawGoalText.replace(/[.!?]+$/, "")} (${prSuffix}).`, 900)
    : rawGoalText;
  const name = cleanDecisionProse(ctx?.itemName || itemName, { max: 140 });
  const goal = { title: name || null, text: goalText || null, unknown: !goalText };
  if (!goalText) unknowns.push("Goal: not stated in the source");

  // 2. Status: done, blocked, unverified, per-PR facts.
  const statusSentences = [ctx?.verified, ctx?.changed, ctx?.status]
    .flatMap((t) => splitSentences(cleanDecisionProse(t, { max: 1200 })))
    .filter(s => !/^Supervisor review:/i.test(s))
    .map((s) => s.replace(/^(?:Supervisor review|Verified|Changed|Agent's latest update)\s*:\s*/i, "").replace(/^At \d{4}-\d{2}-\d{2}T[\d:]+Z,\s*/, ""))
    .filter((s) => !INTERNAL_SUPERVISOR_STATUS_RE.test(s) && !TRUNCATED_FRAGMENT_RE.test(s))
    .map(sentenceCase)
    .filter((s) => s.length > 3);
  const seen = new Set();
  const uniq = (list) => list.filter((s) => {
    const k = s.toLowerCase().slice(0, 60);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // What is still unverified is often only in the agent's latest message.
  // Newest first (the live message, then the ask, then the saved summary).
  const agentSentences = [...statusTexts].reverse()
    .flatMap((t) => splitSentences(cleanDecisionProse(t, { max: 4000 })))
    .filter((s) => !/\?\s*$/.test(s));
  

  const prs = prFacts({ texts: statusTexts, prContext, prRef, knownPrRefs });
  // A PR's table row is shown once, as that PR's facts.
  const isPrRow = (s) => prs.some((p) => [p.ref, `#${p.ref.split("#")[1]}`].some((r) => s.startsWith(`${r} `) || s.startsWith(`${r}:`)) && /:\s/.test(s));
  const isDanglingOrOptionNote = (s) => /:\s*$/.test(s.trim()) || /^decision\s+\d+\s*,/i.test(s.trim());
  const blockedList = uniq([
    ...(ctx?.blocked ? splitSentences(cleanDecisionProse(ctx.blocked, { max: 400 })) : []),
    ...statusSentences.filter((s) => (BLOCKED_RE.test(s) || isFailure(s)) && !UNVERIFIED_RE.test(s) && !isPrRow(s))
  ].filter((s) => s && !isDanglingOrOptionNote(s))).slice(0, 3);
  const unverified = uniq([...statusSentences, ...agentSentences].filter((s) => UNVERIFIED_RE.test(s) && !isPrRow(s))).slice(0, 3);
  const mereVerdict = /^(?:(?:the )?(?:PR|pull request|change|work)\s*(?:#\d+)?\s*(?:is )?)?(?:ready (?:for (?:review|merge)|to merge)|(?:all |the )*(?:requested )?(?:tasks?|work|steps?) (?:are |is |have been )?(?:complete[d]?|done))(?:[.!]| (?:because|as|since) .*(?:complete[d]?|done)[.!]?)?$/i;
  const doneRaw = uniq(statusSentences.filter((s) => !/\?$/.test(s) && !mereVerdict.test(s)
    && !isDanglingOrOptionNote(s) && !UNVERIFIED_RE.test(s) && !BLOCKED_RE.test(s) && !isFailure(s) && !isPrRow(s)));
  // Always tell the owner WHAT is changing when a PR title/summary is known
  // and isn't already described in `done` (prevents "Deploy & QA?" with zero
  // clue what the PR actually changes).
  const done = [...doneRaw];
  if (prTitleClean) {
    const titleWords = prTitleClean.toLowerCase().slice(0, 24);
    const alreadyDescribesChanges = done.some((s) => s.toLowerCase().includes(titleWords));
    if (!alreadyDescribesChanges) {
      const summaryLine = cleanDecisionProse(prContext?.bodySummary, { max: 160 });
      const changeSummary = summaryLine && !summaryLine.toLowerCase().includes(titleWords)
        ? `Changes (${prNumLabel ?? "PR"}): ${prTitleClean} — ${summaryLine}`
        : `Changes (${prNumLabel ?? "PR"}): ${prTitleClean}`;
      done.unshift(changeSummary);
    }
  }
  // 3. Decision: exact choice, each option with its consequence.
  // The decision is shown as the source states it: a permission prompt's
  // command and paths are the decision, not routing.
  const question = cleanDecisionProse(ctx?.decision, { max: 1400, dropRouting: false });

  // When explicit status fields are empty, salvage up to 2 concrete factual
  // sentences from the owning agent's prose (excluding the question itself)
  // so cards show real context instead of leaving Status empty.
  if (!done.length && !blockedList.length && !prs.length) {
    const qPrefix = (question ?? "").toLowerCase().slice(0, 36);
    const salvaged = uniq([...agentSentences]
      .filter((s) => s.length >= 16 && s.length <= 320)
      .filter((s) => !INTERNAL_SUPERVISOR_STATUS_RE.test(s) && !TRUNCATED_FRAGMENT_RE.test(s) && !isDanglingOrOptionNote(s) && !isPrRow(s))
      .filter((s) => !UNVERIFIED_RE.test(s) && !mereVerdict.test(s))
      .filter((s) => !qPrefix || !s.toLowerCase().startsWith(qPrefix)))
      .slice(0, 2);
    for (const s of salvaged) {
      if (BLOCKED_RE.test(s) || isFailure(s)) {
        if (blockedList.length < 3) blockedList.push(s);
      } else {
        done.push(s);
      }
    }
  }
  const doneCapped = done.slice(0, 4);
  const status = {
    done: doneCapped.map((s) => clamp(s, 600)),
    blocked: blockedList.map((s) => clamp(s, 600)),
    unverified: unverified.map((s) => clamp(s, 600)),
    prs,
    unknown: !doneCapped.length && !blockedList.length && !unverified.length && !prs.length
  };
  if (!doneCapped.length) unknowns.push("Done: nothing confirmed as done in the source");
  const decisionText = [ctx?.decision, ...agentTexts].map(asText).join(" ");
  const ctxOptions = Array.isArray(ctx?.options) ? ctx.options : [];
  const rawOptions = (options.length ? options : ctxOptions.map((o) => o.label))
    .filter((o) => typeof o === "string" && !["dismiss", "open thread", "later"].includes(o.toLowerCase()));
  // Supervisor boilerplate ("'Merge now' if the caveats above look right",
  // "reply below with your call") is not a recommendation.
  const rawRec = asText(recommendation);
  const recText = GENERIC_REC_RE.test(rawRec) ? null : cleanDecisionProse(rawRec.replace(SECTION_PREFIX_RE, "").replace(/^Recommend:\s*/i, ""), { max: 400, dropRouting: false });
  const viewOptions = rawOptions.map((value) => {
    const fromCtx = ctxOptions.find((o) => asText(o.label).toLowerCase() === value.toLowerCase());
    const adminBypass = isAdminBypassOption(value, decisionText);
    const prTarget = prNumLabel ? `${prContext?.isDraft ? "draft " : ""}${prNumLabel}` : "this work";
    const fallbackConsequence = /^(?:wait|hold(?: off)?)$/i.test(value.trim())
      ? `Keeps ${prTarget} paused with no changes or merge until you decide or checks are green.`
      : (/^(?:go ahead|proceed|continue)$/i.test(value.trim())
        ? `Instructs the agent to move forward on ${prTarget} now.`
        : null);
    const consequence = cleanDecisionProse(fromCtx?.consequence, { max: 240, dropRouting: false })
      || (adminBypass ? ADMIN_BYPASS_NOTE : fallbackConsequence);
    const label = sentenceCase(fromCtx?.label || value);
    const requiresInput = isInputSeekingActionLabel(value) || isInputSeekingActionLabel(label);
    return {
      value,
      label,
      consequence,
      adminBypass,
      recommended: false,
      ...(requiresInput ? {
        requiresInput: true,
        inputPrompt: buildInputPromptForAction(label, {
          headline: name || goalText,
          decisionQuestion: question,
          askContext: agentTexts.at(-1) ?? null
        }),
        inputPlaceholder: buildInputPlaceholderForAction(label)
      } : {})
    };
  });
  const recommendedOption = matchRecommendedOption(recText, viewOptions);
  if (recommendedOption) recommendedOption.recommended = true;
  const decision = { question: question || null, options: viewOptions, unknown: !question || !viewOptions.length };
  if (!question) unknowns.push("Decision: the exact choice is not stated in the source");
  if (viewOptions.length && viewOptions.every((o) => !o.consequence)) unknowns.push("Consequences: not stated for any option");

  // 4. Recommendation: which option and why.
  const baseWhy = recText && recommendedOption
    ? (recText.toLowerCase().replace(/[.!]+$/, "") === recommendedOption.label.toLowerCase() ? null : recText)
    : recText;
  const recItems = extractConcreteRecommendationItems([ctx?.decision, ctx?.status, ...agentTexts], recText || "");
  const why = baseWhy && recItems.length >= 2
    ? clamp(`${baseWhy.replace(/[.!?]+$/, "")} — ${recItems.join("; ")}.`, 520)
    : baseWhy;
  const rec = {
    option: recommendedOption?.value ?? null,
    label: recommendedOption?.label ?? null,
    why: why || null,
    ...(recItems.length >= 2 ? { items: recItems } : {}),
    unknown: !recText
  };
  if (!recText) unknowns.push("Recommendation: none given");
  else if (!recommendedOption) unknowns.push("Recommendation: does not name one of the options");

  const evidence = [];
  const seenEvidenceUrls = new Set();
  const pushEvidence = (url, label) => {
    if (evidence.length >= 6 || typeof url !== "string") return;
    const cleanUrl = url.trim().replace(/[.,;:!?)]+$/, "");
    if (!/^https?:\/\//.test(cleanUrl) || seenEvidenceUrls.has(cleanUrl)) return;
    seenEvidenceUrls.add(cleanUrl);
    evidence.push({ label: cleanDecisionProse(label, { max: 80, dropRouting: false }) || "Source", url: cleanUrl });
  };
  for (const s of (Array.isArray(ctx?.sources) ? ctx.sources : [])) {
    pushEvidence(s?.url, s?.label);
  }
  // Surface clickable preview/deploy/Tailscale/screenshot links from status &
  // agent text into Evidence (since raw markdown links are stripped from Status prose).
  const tailscaleEvidenceLabel = (rawUrl) => {
    const clean = String(rawUrl ?? "").split(/[?#]/)[0];
    const base = clean.split("/").filter(Boolean).pop() ?? "";
    if (VIDEO_URL_EXT_RE.test(rawUrl)) return base ? `Watch ${base} (Tailscale)` : "Watch video (Tailscale)";
    if (AUDIO_URL_EXT_RE.test(rawUrl)) return base ? `Listen to ${base} (Tailscale)` : "Listen to audio (Tailscale)";
    if (IMAGE_URL_EXT_RE.test(rawUrl)) return base ? `View ${base} (Tailscale)` : "View image (Tailscale)";
    return "Tailscale preview";
  };
  for (const raw of [...agentTexts, ctx?.verified, ctx?.changed, ctx?.status]) {
    const str = asText(raw);
    if (!str) continue;
    for (const m of str.matchAll(/(?<!!)\[([^\]\n]{1,80})\]\((https?:\/\/[^\s)>"']+)\)/g)) {
      pushEvidence(m[2], m[1]);
    }
    for (const m of str.matchAll(/https:\/\/[a-z0-9-]+\.(?:vercel\.app|buildbetter\.app|buildbetter\.internal)(?:\/[^\s)>"'`]*)?/gi)) {
      pushEvidence(m[0], /vercel\.app/i.test(m[0]) ? "Vercel preview" : "Live preview");
    }
    for (const m of str.matchAll(/https?:\/\/(?:[a-z0-9.-]+\.ts\.net|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?::\d+)?(?:\/[^\s)>"'`]*)?/gi)) {
      pushEvidence(m[0], tailscaleEvidenceLabel(m[0]));
    }
  }

  const media = extractDecisionMedia({ texts: [...agentTexts, ctx?.verified, ctx?.changed, ctx?.status], sources: evidence });

  return { version: 1, goal, status, decision, recommendation: rec, unknowns, evidence, ...(media.length ? { media } : {}) };
}

const IMAGE_URL_EXT_RE = /\.(?:png|jpe?g|webp|gif)(?:[?#].*)?$/i;
const VIDEO_URL_EXT_RE = /\.(?:mp4|mov|webm|m4v)(?:[?#].*)?$/i;
const AUDIO_URL_EXT_RE = /\.(?:mp3|wav|m4a|ogg|aac)(?:[?#].*)?$/i;
const HUB_MEDIA_PATH_RE = /^\/api\/media\/med_[a-f0-9]{16,32}$/i;
const GITHUB_ATTACHMENT_URL_RE = /^https:\/\/(?:github\.com\/user-attachments\/assets\/|private-user-images\.githubusercontent\.com\/)/i;

function isSupportedDecisionMediaUrl(url) {
  if (!url) return false;
  if (HUB_MEDIA_PATH_RE.test(url)) return true;
  if (!/^https?:\/\//i.test(url)) return false;
  return IMAGE_URL_EXT_RE.test(url) || VIDEO_URL_EXT_RE.test(url) || AUDIO_URL_EXT_RE.test(url) || GITHUB_ATTACHMENT_URL_RE.test(url);
}

function classifyMediaKind(label, url) {
  const hay = `${label ?? ""} ${url ?? ""}`;
  if (/\bbefore\b|before[-_]|[-_]before\./i.test(hay)) return "before";
  if (/\bafter\b|after[-_]|[-_]after\./i.test(hay)) return "after";
  if (/\bdiff\b/i.test(hay)) return "diff";
  if (VIDEO_URL_EXT_RE.test(String(url ?? ""))) return "video";
  if (AUDIO_URL_EXT_RE.test(String(url ?? ""))) return "audio";
  return "screenshot";
}

function extractDecisionMedia({ texts = [], sources = [] } = {}) {
  const found = [];
  const seen = new Set();
  const push = (rawUrl, rawLabel = null) => {
    if (found.length >= 6) return;
    const url = String(rawUrl ?? "").trim().replace(/[.,;:!?]+$/, "");
    if (!isSupportedDecisionMediaUrl(url) || seen.has(url)) return;
    seen.add(url);
    const cleanedLabel = cleanDecisionProse(rawLabel, { max: 60, dropRouting: false });
    const kind = classifyMediaKind(cleanedLabel, url);
    const defaultLabel = kind === "before" ? "Before" : kind === "after" ? "After" : kind === "diff" ? "Diff" : kind === "video" ? "Video" : "Screenshot";
    found.push({
      id: `media_${found.length + 1}`,
      kind,
      label: cleanedLabel || defaultLabel,
      url,
      pairGroupId: null
    });
  };

  for (const raw of texts) {
    const str = asText(raw);
    if (!str) continue;
    for (const m of str.matchAll(/!?\[([^\]]{1,80})\]\(((?:https?:\/\/|\/api\/media\/)[^\s)>"']+)\)/g)) {
      push(m[2], m[1]);
    }
    for (const m of str.matchAll(/https?:\/\/[^\s)>"'`]+/g)) {
      push(m[0], null);
    }
    for (const m of str.matchAll(/\/api\/media\/med_[a-f0-9]{16,32}\b/gi)) {
      push(m[0], null);
    }
  }
  for (const src of sources) {
    push(src?.url, src?.label);
  }

  // Pair Before + After items in order and surface paired items first so UI renders them side-by-side.
  const befores = found.filter((item) => item.kind === "before");
  const afters = found.filter((item) => item.kind === "after");
  const pairCount = Math.min(befores.length, afters.length);
  const paired = [];
  const pairedSet = new Set();
  for (let i = 0; i < pairCount; i += 1) {
    const groupId = `before-after-${i + 1}`;
    befores[i].pairGroupId = groupId;
    afters[i].pairGroupId = groupId;
    paired.push(befores[i], afters[i]);
    pairedSet.add(befores[i]);
    pairedSet.add(afters[i]);
  }
  return [...paired, ...found.filter((item) => !pairedSet.has(item))];
}

// The card's action buttons follow the decision view: the recommended option
// is primary and marked, admin bypass is labelled, no option appears twice.
export function alignActionsWithDecisionView(view, { primaryAction, secondaryAction, extraActions = [] }, inputContext = {}) {
  const answerOps = new Set(["answer"]);
  const all = [primaryAction, secondaryAction, ...extraActions].filter(Boolean);
  const byValue = new Map();
  const unique = [];
  for (const action of all) {
    // Exact identity: "delete Feature" and "delete feature" are different
    // answers (branches, paths and arguments are case-sensitive).
    const key = `${action.op}:${String(action.value ?? action.label ?? "").trim()}`;
    const labelKey = `label:${action.op}:${String(action.label ?? "").trim()}`;
    if (byValue.has(key) || byValue.has(labelKey)) continue;
    byValue.set(key, true);
    byValue.set(labelKey, true);
    unique.push({ ...action });
  }
  const optionOps = new Set(["answer", "snooze", "later"]);
  const optionFor = (action) => (optionOps.has(action.op)
    ? (view?.decision?.options?.find((o) => o.value === String(action.value ?? "") || o.label.toLowerCase() === String(action.label ?? "").toLowerCase())
      ?? (() => {
        const loose = view?.decision?.options?.filter((o) =>
          o.value.toLowerCase() === String(action.value ?? "").toLowerCase()
          || (action.op === "snooze" && /^(?:wait|hold|later)$/i.test(o.value))
        ) ?? [];
        return loose.length === 1 ? loose[0] : null;
      })())
    : null);
  for (const action of unique) {
    const opt = optionFor(action);
    if (opt) {
      if (opt.recommended) action.recommended = true;
      if (opt.adminBypass) {
        action.adminBypass = true;
        if (!/admin bypass/i.test(action.label)) action.label = `${action.label} (admin bypass)`;
      }
    }
    if (answerOps.has(action.op) && (opt?.requiresInput || isInputSeekingActionLabel(action.value) || isInputSeekingActionLabel(action.label))) {
      action.requiresInput = true;
      action.inputPrompt = buildInputPromptForAction(action.label || action.value, {
        headline: inputContext.headline ?? view?.goal?.title ?? null,
        decisionQuestion: inputContext.decisionQuestion ?? view?.decision?.question ?? null,
        decisionFact: inputContext.decisionFact ?? null,
        askContext: inputContext.askContext ?? null
      });
      action.inputPlaceholder = action.inputPlaceholder || opt?.inputPlaceholder || buildInputPlaceholderForAction(action.label || action.value);
    }
  }
  const recIndex = unique.findIndex((a) => a.recommended);
  if (recIndex > 0) unique.unshift(unique.splice(recIndex, 1)[0]);
  // Without a recommendation, a bypass is never the default button.
  if (recIndex < 0 && unique[0]?.adminBypass) {
    const safe = unique.findIndex((a) => a.op === "answer" && !a.adminBypass);
    if (safe > 0) unique.unshift(unique.splice(safe, 1)[0]);
  }
  const [first = null, second = null, ...rest] = unique;
  return { primaryAction: first, secondaryAction: second, extraActions: rest };
}

// Suggested replies are typing shortcuts, never a second copy of the option
// buttons, never a prefilled admin bypass, and never leaking internal IDs or
// blanket approvals when the decision itself is unknown.
export function cleanSuggestedReplies(replies, view) {
  const optionWords = (view?.decision?.options ?? []).map((o) => normalizeWords(o.value).join(" "));
  const activePrNums = new Set(
    (view?.status?.prs ?? [])
      .map((p) => /#(\d{1,7})\b/.exec(String(p?.ref ?? ""))?.[1])
      .filter(Boolean)
  );
  return (Array.isArray(replies) ? replies : []).filter((reply) => {
    const text = asText(reply);
    if (!text.trim()) return false;
    if (INTERNAL_ID_REPLY_RE.test(text)) return false;
    if (BYPASS_RE.test(text) || (MERGE_RE.test(text) && /\badmin\b/i.test(text))) return false;
    // Never suggest opening a thread for an unrelated/stale PR not on this card.
    const openPrMatch = /^\s*open\s+(?:the\s+)?[^\n]{0,60}#(\d{1,7})\s+thread\b/i.exec(text);
    if (openPrMatch && activePrNums.size > 0 && !activePrNums.has(openPrMatch[1])) return false;
    // A blanket approval ("Approved — finish all remaining…") is never offered
    // on an admin-bypass card or when the decision itself is unknown.
    if (/^\s*(?:approved?|yes|go ahead|proceed|ship it)\b/i.test(text) && (view?.decision?.unknown || (view?.decision?.options ?? []).some((o) => o.adminBypass))) return false;
    // "Proceed with the recommended option" only when an option is recommended.
    if (/\brecommend(?:ed|ation)\b/i.test(text) && !view?.recommendation?.option) return false;
    const words = normalizeWords(text).join(" ");
    return !optionWords.some((o) => o && (words === o || words.startsWith(`${o} `) && words.split(" ").length - o.split(" ").length <= 3));
  });
}
