// Decision-ready context: the one standard every owner ask is held to, whether
// it reaches the owner as a Needs You card, an outreach/phone notification, a
// scheduled Supervisor check-in, or an Active Work follow-up.
//
// Each ask must say, in plain English and from recorded evidence only:
//   1. the owner's original goal and what this project/item is,
//   2. what the owner assigned the agent to do,
//   3. what has been verified or tried, what changed, and what is blocked and
//      why the agent cannot proceed alone,
//   4. the exact decision now, the meaningful options with consequences, and
//      the recommendation.
//
// Nothing here invents a part. A part that cannot be recovered from the source
// chat, the PR, the tracked goal, or the owning agent's own reply is reported in
// `missing`, so the caller can ask the owning agent for it before surfacing the
// ask, or label the gap honestly if the agent cannot be reached.

import { iconsToWords, stripEmphasis, stripHandoffPreamble } from "./decision-view.js";
import { isServiceTurn } from "./goal-contract.js";
import { SUPERVISOR_PREFIX, clampText, parsePrRef, redactSecrets } from "./contracts.js";

const WORD_CHAR_RE = (() => {
  try { return new RegExp(String.raw`[\p{L}\p{N}]`, "u"); }
  catch { return /[A-Za-z0-9\u0080-\uFFFF]/u; }
})();

// How long a new ask is held back while its owning agent supplies missing
// context. After this it surfaces anyway, with the gaps named, so nothing is
// lost because an agent never answered.
export const CONTEXT_REQUEST_WAIT_MS = 2 * 60 * 60 * 1000;

// Generated reports are delivery copies, never a source that can make a
// new decision or supply missing evidence for an existing one.
export function isDecisionRecap(text) {
  return /^\s*(?:[*#]+\s*)?(?:(?:scheduled check\s*[—-]\s*)?(?:\w+\s+)?portfolio brief|supervisor check-in)\b/i.test(String(text ?? ""));
}

const CLOSED_OR_NO_ACTION_RE = /\b(?:the\s+goal\s+is\s+already\s+closed|goal\s+is\s+(?:already\s+)?closed|did\s+no\s+new\s+work\s+this\s+turn|no\s+new\s+work\s+this\s+turn|no\s+owner\s+action\s+(?:is\s+)?required|nothing\s+left\s+to\s+do|already\s+shipped\s+and\s+verified)\b/i;
const ALREADY_MERGED_RE = /\balready\s+merged\s+into\s+(?:main|master)\b/i;
const MERGE_DECISION_RE = /\b(?:merge|land)\b/i;
const POST_MERGE_ACTION_RE = /\b(?:deploy|release|roll\s*out|publish|ship\s+to\s+prod|production|staging|restart|upgrade|verify\s+live|submit\s+for\s+review)\b/i;

// Filters out contradictory zombie asks where the owning session's latest
// message explicitly states the goal is already closed/done/merged while an
// old question still asks for a decision. Preserves legitimate post-merge
// follow-up decisions (e.g. "PR is already merged into main. May I deploy to prod?").
export function isClosedOrContradictoryDecision(question, thread = null, ctx = null) {
  if (!question || question.kind === "ready" || question.mergeAsk) return false;
  // A newer report can describe another assignment in the same chat.
  // A bound ask must be settled by its own evidence or lifecycle.
  if (question.originalMessage && question.agentAskedAt && thread?.lastAgentAt && thread.lastAgentAt !== question.agentAskedAt) return false;
  const recentAssistant = Array.isArray(thread?.meta?.conversation)
    ? thread.meta.conversation.findLast((m) => m?.role === "assistant")?.text ?? ""
    : "";
  const probe = [
    thread?.lastAgentText,
    recentAssistant,
    ctx?.status
  ].filter((text) => text && !isDecisionRecap(text)).join("\n");
  if (!probe) return false;
  if (CLOSED_OR_NO_ACTION_RE.test(probe)) {
    // Closing an earlier job in a mixed progress report doesn't answer a
    // separately sourced approval. Match the ask to this report, not a
    // stale question from the same thread or a generated status.
    const latest = thread?.lastAgentFull || thread?.lastAgentText || recentAssistant;
    if (question.kind === "agent-ask" && latest && !isDecisionRecap(latest)) {
      const sentences = latest.match(/[^.!?\n]+[.!?]?/g) ?? [];
      const pending = sentences.some(s => !CLOSED_OR_NO_ACTION_RE.test(s) &&
        (/\b(?:should|shall|may|can|could|would|will|do|are|which|what|how)\b[^?]*\?/i.test(s) ||
          /\b(?:please (?:approve|confirm|choose)|(?:need|requires?|waiting (?:on|for)) your (?:approval|decision|confirmation))\b/i.test(s)) &&
        [question.originalMessage, question.body, question.title].some(t => t &&
          (sourceLine(t).includes(sourceLine(s)) || sameAskEvidence(s, t))));
      if (pending) return false;
    }
    return true;
  }
  if (ALREADY_MERGED_RE.test(probe)) {
    const decisionText = [question.title, question.body, ctx?.decision].filter(Boolean).join(" ");
    if (MERGE_DECISION_RE.test(decisionText) && !POST_MERGE_ACTION_RE.test(decisionText)) {
      return true;
    }
  }
  return false;
}

function sourceLine(text) {
  return typeof text === "string" ? text.replace(/^…/, "").replace(/\s+/g, " ").trim().toLowerCase() : "";
}

function sameAskEvidence(text, ...anchors) {
  const candidate = sourceLine(text);
  return anchors.some(anchor => {
    const key = sourceLine(anchor);
    return key.length >= 10 && candidate.includes(key);
  });
}

function savedAskSummary(question) {
  const snapshot = question?.contextSnapshot;
  const summary = snapshot?.agentSummary;
  if (!summary || isDecisionRecap(summary)) return null;
  const askedAt = question.agentAskedAt;
  if (askedAt && snapshot.lastAgentAt) return snapshot.lastAgentAt === askedAt ? summary : null;
  // Older records did not stamp their transcript. The stored ask tail
  // identifies a fuller saved copy without trusting the last live turn.
  return sameAskEvidence(summary, question.originalMessage, question.askContext) ? summary : null;
}

// Bind evidence to the question, not the last turn we happened to scan.
// Older stores kept only a tail; never label it as a complete message.
export function decisionSource(question, thread = null, max = 12000) {
  if (!question?.threadKey || question.threadKeys?.length > 1) return null;
  let value = question.originalMessage;
  let excerpt = question.originalMessageTruncated === true;
  if ((!value || excerpt) && ["agent-ask", "agent-card"].includes(question.kind)) {
    const at = question.agentAskedAt;
    const snapshot = question.contextSnapshot;
    const matchedThread = at && thread?.key === question.threadKey ? thread : null;
    const sameTurn = matchedThread && matchedThread.lastAgentAt === at;
    const exact = sameTurn && !thread.lastAgentPreviewOnly && thread.lastAgentFull?.trim();
    const saved = savedAskSummary(question);
    const turns = [matchedThread?.meta?.conversation, snapshot?.recentMessages]
      .filter(Array.isArray).flat().filter(m => at && m?.role === "assistant" && m.at === at);
    const fragments = [value, question.askContext, saved, sameTurn && thread.lastAgentText, ...turns.map(m => m.text)]
      .filter((s) => typeof s === "string" && s.trim() && !isDecisionRecap(s));
    value = exact || fragments.sort((a, b) => b.length - a.length)[0];
    excerpt = !exact;
  }
  if (typeof value !== "string" || !value.trim() || isDecisionRecap(value)) return null;
  const clean = redactSecrets(value).trim();
  if (clean.length > max) {
    const head = Math.floor(max * 0.6);
    return { originalMessage: clean.slice(0, head) + "\n[…]\n" + clean.slice(-(max - head - 5)), originalMessageTruncated: true };
  }
  return { originalMessage: clean, originalMessageTruncated: excerpt };
}

// Keep the text that made the ask. A reply to a delivered context request
// may fill gaps, but later updates and recaps must not change its subject.
export function decisionTranscript(question, thread, origin, messages = []) {
  const clean = messages.filter((m) => !isDecisionRecap(m?.text) && !m?.proactive && !m?.metadata?.proactive);
  const rawLatest = thread?.key === question?.threadKey ? thread?.lastAgentFull ?? thread?.lastAgentText ?? null : null;
  const latest = rawLatest && !isDecisionRecap(rawLatest) ? rawLatest : null;
  const snapshot = question?.contextSnapshot;
  const snapshotText = snapshot?.agentSummary && !isDecisionRecap(snapshot.agentSummary) ? snapshot.agentSummary : null;
  const askedAt = Date.parse(question?.agentAskedAt ?? "");
  const latestAt = Date.parse(thread?.lastAgentAt ?? "");
  const hasBinding = Number.isFinite(askedAt) || Boolean(question?.originalMessage);
  const sameTurn = Number.isFinite(askedAt) && askedAt === latestAt;
  const currentFacts = sameTurn || (!hasBinding && (!origin || sameAskEvidence(latest, question.title, question.body, question.askContext)))
    ? latest : null;
  const savedSource = savedAskSummary(question);
  const savedFacts = hasBinding ? savedSource : snapshotText;
  const requestAt = Date.parse(question?.contextRequest?.at ?? "");
  const requestSent = question?.contextRequest?.sent === true && requestAt >= askedAt && latestAt > requestAt;
  const laterOwnerTurn = clean.some((m) => m?.role === "user" && Date.parse(m.at ?? "") >= requestAt
    && !SUPERVISOR_MSG_RE.test(m.text ?? ""));
  const supplement = requestSent && !laterOwnerTurn && parseAgentSuppliedContext(latest) ? latest : null;
  const summary = origin?.originalMessage ?? savedSource ?? (!hasBinding ? currentFacts ?? snapshotText : null);
  const bound = hasBinding || origin ? clean.filter((m) =>
    m?.role === "user" && (!Number.isFinite(askedAt) || Date.parse(m.at ?? "") <= askedAt || !m.at)
  ) : clean;
  if (summary && (hasBinding || origin)) bound.push({ role: "assistant", at: question.agentAskedAt, text: summary });
  return {
    messages: bound,
    summary,
    supplement,
    // Preserve defaults and choices from the ask; subsequently confirmed
    // progress is a separate input to the status panel.
    statusTexts: [savedFacts, origin?.originalMessage ?? question?.askContext, supplement, currentFacts],
    itemTexts: [origin?.originalMessage, savedSource, sameTurn && latest, question?.askContext, question?.body]
  };
}

// A workspace's last PR is not evidence for a different task. Never turn
// other PR mentions into new action targets, even when there's only one.
export function conflictsWithDecisionSource(question, ref, origin) {
  const pr = parsePrRef(ref);
  if (!pr || !origin || !["agent-ask", "agent-card"].includes(question.kind)) return false;
  const source = origin.originalMessage;
  // Issue references share the #number syntax. Only a PR link or an
  // explicit PR / delivery context can contradict the bound merge target.
  const refs = [...source.matchAll(/(?:github\.com\/([\w.-]+\/[\w.-]+)\/pull\/|(?:([\w.-]+\/[\w.-]+))?#)(\d+)\b/gi)]
    .filter(match => {
      if (match[1]) return true;
      const prefix = source.slice(Math.max(0, match.index - 180), match.index);
      return /\b(?:prs?|pull requests?|merge|deploy|hosted qa for)\s*:?\s*(?:#\d+\s*(?:,|and|&)\s*)*$/i.test(prefix)
        || /^\s+(?:is\s+)?(?:ready to merge|merged|awaiting review)\b/i.test(source.slice(match.index + match[0].length));
    });
  if (refs.some(([, urlRepo, repo, n]) => Number(n) === Number(pr.number)
    && (urlRepo ?? repo ?? pr.repo).toLowerCase() === pr.repo.toLowerCase())) return false;
  if (refs.length && !origin.originalMessageTruncated) return true;
  return /\b(?:deal stage|sales stage|move (?:the )?.{1,80} deal from .{1,50} to |pending suggestion.{1,50}deal|refund (?:the )?\$\d)/i.test(source)
    && !/\b(?:merge|pull request|deploy|PR)\b/i.test(source);
}

export function withoutConflictingPr(question, origin) {
  const label = question.title?.replace(/^[^:]*#\d+\s*:\s*/, "");
  const title = label && !/#\d+|\b(?:merge|deploy)\b/i.test(label) ? label : "Check the agent’s report";
  return { ...question, title, body: origin.originalMessage, options: [], prRef: null,
    askedHead: null, mergeAsk: false, reviewBrief: null, reviewReason: null };
}

// The labeled block the owning agent is asked to reply with.
export const AGENT_CONTEXT_MARKER = "DECISION CONTEXT";

const NON_DECISION_OPTIONS = new Set(["dismiss", "later", "open thread", "opened", "wait", "skip", "check pr", "view chat"]);
const TRIVIAL_USER_MSG_RE = /^(?:\[openagi supervisor\]|continue\b|resume(?:\s+working)?\.?$|yes\.?$|no\.?$|ok(?:ay)?\.?$|go ahead\.?$|proceed\.?$|status\??$|what(?:'s| is) the status\??$|done\.?$|got it\.?$|allow\.?$|keep going\.?$)/i;
const SUPERVISOR_MSG_RE = /^\s*(?:\[openagi supervisor\]|openagi supervisor:|DECISION CONTEXT REQUEST)/i;

// Internal identifiers the owner should never have to read: Fleet question and
// action ids, tracked-work ids, outreach/message ids, raw thread keys and UUIDs.
const INTERNAL_ID_RES = [
  /`?\b(?:fq|fa|ftw|tw|awa|out|msg_sup(?:_delta)?|msg|fb|fix)_[A-Za-z0-9]{6,}\b`?/g,
  /`?\b(?:sess|session|agent|thr|thread|run|wt|worktree)_[A-Za-z0-9_]{3,}\b`?/g,
  /`?\b(?:sess|session|agent|thr|thread|wks|wt|worktree)-[0-9a-f]{6,}\b`?/gi,
  /`?\bFQ[-_ ]?\d{1,6}\b`?/g,
  /`?\b(?:paseo|git|wt|conductor|codex|claude|cursor|devices|antigravity|bb3|proc):[^\s,;)`'"\]]{3,}`?/g,
  /`?\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`?/gi,
  /`?\bwks_[0-9a-f]{6,}\b`?/gi
];

// The internal identifiers found in a text, for callers that must refuse
// one rather than silently remove it.
export function findInternalIds(text) {
  const raw = String(text ?? "");
  return INTERNAL_ID_RES.flatMap((re) => raw.match(re) ?? []);
}

export function stripInternalIds(text) {
  let out = String(text ?? "");
  for (const re of INTERNAL_ID_RES) out = out.replace(re, "");
  return out
    .replace(/\((?:id|ids|session|question|ref|key)?[\s:,]*\)/gi, "")
    .replace(/\s+([,.;:])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^\s*(?:[-—:·]\s*)+/, "")
    .replace(/\s*·\s*:/g, ":")
    .trim();
}

function prose(value, max = 400) {
  const raw = String(value ?? "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<\/?[a-z_-]+[^>]*>/gi, "")
    .replace(/\r/g, "")
    // Emphasis pairs only: "__cache__" in a path or "rm -rf **/build" is
    // command text the owner must see unchanged.
    .replace(/[\s\S]*/, (all) => stripEmphasis(all))
    .replace(/(^|\s)\*\*(?=\S)|(?<=\S)\*\*(?=\s|$|[:.,;?!])/g, "$1")
    .replace(/\n{2,}/g, "\n")
    .trim();
  const cleaned = stripInternalIds(redactSecrets(raw)).replace(/\n/g, " ").replace(/\s{2,}/g, " ").trim();
  return cleaned ? clampText(cleaned, max) : null;
}

function prLabel(ref) {
  const parsed = parsePrRef(ref);
  return parsed ? `PR #${parsed.number}` : null;
}

function prUrlFor(ref, url = null) {
  if (typeof url === "string" && /^https?:\/\//.test(url)) return url;
  const parsed = parsePrRef(ref);
  return parsed ? `https://github.com/${parsed.repo}/pull/${parsed.number}` : null;
}

// The owning agent's labeled reply to a context request, read from its latest
// message. Labels are matched loosely; an unlabeled reply supplies nothing.
const NO_DECISION_RE = /^\W*(?:not\s+set\b|none\b(?!\s+of\b)|n\/a\b|nothing\s+(?:to\s+decide|(?:is\s+)?needed|pending)\b|no\s+(?:explicit\s+|owner\s+|new\s+)?(?:question|decision|options?|recommendation|choice)s?\b|there\s+(?:is|are)\s+no\s+(?:question|decision|options?)\b|i\s+(?:did\s+not|didn't)\s+ask\b)/i;
// "None — keep the current setup" is a choice with its consequence, not a
// statement that there is nothing to choose.
const LABELED_CHOICE_RE = /^\W*[^—–:]{1,60}?\s*(?:—|–|:|\s-\s|→|=>)\s*\S/;
const statesNoDecision = (text) => NO_DECISION_RE.test(text) && !LABELED_CHOICE_RE.test(text);

export function parseAgentSuppliedContext(text) {
  const raw = String(text ?? "");
  const at = raw.toUpperCase().lastIndexOf(AGENT_CONTEXT_MARKER);
  if (at === -1) return null;
  const block = raw.slice(at + AGENT_CONTEXT_MARKER.length).replace(/^[\s:*#-]+/, "");
  // Whole-label matches only: "Option one all regions — because…" is an
  // option line, not an "Options:" header.
  const labels = {
    goal: /^(?:original\s+)?goal$|^what\s+this\s+is$|^project$/i,
    assignment: /^assign(?:ed|ment)$|^you\s+asked(?:\s+me)?(?:\s+to)?$|^task$/i,
    verified: /^verified$|^tried$|^tested$/i,
    changed: /^changed$|^what\s+changed$/i,
    blocked: /^blocked(?:\s+on|\s+because)?$|^why\s+(?:i|the agent)\s+can(?:no|')t(?:\s+proceed)?(?:\s+alone)?$|^can(?:no|')t\s+proceed(?:\s+alone)?$/i,
    decision: /^decision$|^question$/i,
    options: /^options?$/i,
    recommendation: /^recommend(?:ation|ed)?$/i
  };
  const out = {};
  let current = null;
  let afterBlank = false;
  // Set once the recommendation's own paragraph has ended.
  let pastRecommendation = false;
  for (const line of block.split(/\n/)) {
    // The block ends where the agent restates its earlier questions.
    if (/^\s*(?:\*\*)?(?:original\s+questions?|restating|to\s+restate|my\s+(?:original\s+)?question)\b/i.test(line)) break;
    const trimmed = line.replace(/^\s*(?:[-*•]|\d+[.)])?\s*\**/, "").trim();
    if (!trimmed) { afterBlank = true; continue; }
    const m = /^([A-Za-z][A-Za-z /']{1,40}?)\**\s*[:\-—]\s*(.*)$/.exec(trimmed);
    const field = m ? Object.keys(labels).find((name) => labels[name].test(m[1].trim())) : null;
    // A recommendation that has its text ends at a blank line: an unlabeled
    // paragraph after it is the agent talking again (often its question
    // restated), not more recommendation. A heading with its text on the
    // next paragraph has none yet, and labeled parts written after the
    // recommendation are still read.
    if (!field && afterBlank && current === "recommendation" && WORD_CHAR_RE.test(out.recommendation ?? "")) {
      current = null;
      pastRecommendation = true;
    }
    afterBlank = false;
    if (field) {
      // The first value in the block wins: an agent that restates its
      // original ask afterwards ("Blocked on: …") must not overwrite it,
      // and options listed again in a restated question are not added twice.
      if (out[field] !== undefined && (field !== "options" || pastRecommendation)) { current = null; continue; }
      current = field;
      if (field === "options") {
        out.options = out.options ?? [];
        if (m[2].trim()) out.options.push(m[2].trim());
      } else {
        out[field] = m[2].trim();
      }
      continue;
    }
    if (current === "options") {
      out.options.push(trimmed);
    } else if (current) {
      out[current] = `${out[current]} ${trimmed}`.trim();
    }
  }
  // An agent stating there is no decision ("Not set by me", "No options
  // were offered", "None") has supplied nothing to decide.
  for (const field of ["decision", "recommendation"]) {
    if (out[field] && statesNoDecision(out[field])) delete out[field];
  }
  const parsedOptions = (out.options ?? [])
    .filter((entry) => !statesNoDecision(entry))
    .map((entry) => {
      const parts = /^(.{1,80}?)(?:\s+(?:—|–|-|→|=>)|\s*:)\s+(.+)$/.exec(entry);
      return parts
        ? { label: prose(parts[1], 140), consequence: prose(parts[2], 400) }
        : { label: prose(entry, 240), consequence: null };
    })
    .filter((opt) => opt.label);
  const labelCounts = new Map();
  for (const opt of parsedOptions) {
    const k = opt.label.toLowerCase();
    labelCounts.set(k, (labelCounts.get(k) ?? 0) + 1);
  }
  const options = parsedOptions.map((opt) => {
    if ((labelCounts.get(opt.label.toLowerCase()) ?? 0) > 1 && opt.consequence) {
      return { label: prose(`${opt.label}: ${opt.consequence}`, 180) ?? opt.label, consequence: null };
    }
    return opt;
  });
  const result = {
    goal: prose(out.goal, 600),
    assignment: prose(out.assignment, 600),
    verified: prose(out.verified, 600),
    changed: prose(out.changed, 600),
    blocked: prose(out.blocked, 600),
    decision: prose(out.decision, 600),
    options,
    recommendation: prose(out.recommendation, 600)
  };
  return Object.values(result).some((v) => (Array.isArray(v) ? v.length : Boolean(v))) ? result : null;
}

// Only the agent's latest message counts: a block from earlier in the chat
// may describe an older ask, and must never label a newer, different one.
// The block also has to name the same decision when the ask has options.
function latestAgentContext(messages, agentSummary) {
  const latest = [...(messages ?? [])].reverse().find((m) => m?.role !== "user")?.text ?? null;
  // Message windows keep only a message's tail; the fuller agent summary is
  // used when it is the same latest message.
  const tail = String(latest ?? "").trim().slice(-80);
  const sameFuller = agentSummary && (!latest || (tail && String(agentSummary).trim().endsWith(tail))) ? agentSummary : null;
  // Only the latest message counts, so an older block can't describe a newer
  // ask. Option labels are not required to match the question's: agents
  // word them differently, and rejecting on that discarded every real reply
  // (live 2026-11-23), which kept re-requesting the same context.
  return parseAgentSuppliedContext(latest) ?? parseAgentSuppliedContext(sameFuller);
}

export function isDecisionBoilerplate(text) {
  return isServiceTurn(text) || /^(?:remaining open milestones:|keep progressing every safe in-scope step)/i.test(String(text ?? "").trim());
}

const DEFAULT_DONE_CRITERIA_RE = /^(?:Complete all in-scope work and verification until ready for owner review\/sign-off\.?|Owner evidence confirms the requested outcome and the owner check is verified\.?)$/i;
const GENERIC_GOAL_PHRASE_RE = /^(?:(?:please\s+)?(?:finish(?:\s+(?:work|this|it|up))?|resolve\s+(?:pr\s+)?comments?|address\s+(?:pr\s+|review\s+)?comments?|fix\s+(?:ci|tests?|build|lint)|check\s+(?:status|ci|pr)|recheck|push(?:\s+fix)?|merge(?:\s+pr)?|continue|keep\s+going|resume|work\s+on\s+this|rerun\s+this|status\??))[\s.!?,:;]*$/i;

export function isLowSignalGoal(text, { sessionTitle = null, project = null } = {}) {
  const cleaned = prose(text, 600);
  if (!cleaned) return true;
  if (isDecisionBoilerplate(cleaned) || TRIVIAL_USER_MSG_RE.test(cleaned) || GENERIC_GOAL_PHRASE_RE.test(cleaned)) {
    return true;
  }
  // Casual waiting/status questions (including common typos like "sow hatws waiting on me?").
  if (/^(?:so\s+|sow\s+|hey\s+|ok(?:ay)?\s+)?(?:what(?:'?s|\s+is|\s+are|\s+ws)|hatws|whats|anything)\s+(?:waiting\s+on\s+me|left\s+for\s+me|needs?\s+(?:me|my\s+call)|blocked|open|pending|the\s+status|going\s+on)\s*\??$/i.test(cleaned)) {
    return true;
  }
  if (/^any\s+updates?\s*\??$/i.test(cleaned)) return true;
  // PR-comment @mention openers are review replies, not product goals.
  if (/^@[a-z0-9_-]{2,39}[,:\s]/i.test(cleaned)) return true;
  // Bare URL-dominated exploratory prompts ("what kinda stuff can we add ... https://...").
  if (/^what\s+kinda?\s+stuff\b.*https?:\/\//i.test(cleaned)) return true;
  const withoutUrls = cleaned.replace(/https?:\/\/\S+/gi, "").replace(/\s+/g, " ").trim();
  if (/https?:\/\//i.test(cleaned) && withoutUrls.length < 20) return true;
  const title = prose(sessionTitle, 160);
  const proj = prose(project, 80);
  const combinedLabel = [proj, title].filter(Boolean).join(" · ");
  if (title && (similar(cleaned, title) || (combinedLabel && similar(cleaned, combinedLabel)))) {
    return true;
  }
  // Strip a leading "<project> · <sessionTitle>." prefix and check if only a generic phrase remains.
  for (const prefix of [combinedLabel, title].filter(Boolean)) {
    if (cleaned.toLowerCase().startsWith(prefix.toLowerCase())) {
      const rest = cleaned.slice(prefix.length).replace(/^[\s.·:\-–—]+/, "").trim();
      if (!rest || GENERIC_GOAL_PHRASE_RE.test(rest) || TRIVIAL_USER_MSG_RE.test(rest)) return true;
    }
  }
  return false;
}

function sourceRequest(messages) {
  const userMsgs = (messages ?? [])
    .filter((m) => m && m.role === "user" && typeof m.text === "string")
    .map((m) => m.text.trim())
    .filter((text) => text && !TRIVIAL_USER_MSG_RE.test(text) && !SUPERVISOR_MSG_RE.test(text) && !isDecisionBoilerplate(text));
  if (!userMsgs.length) return { first: null, latest: null };
  const first = userMsgs.find((text) => text.length >= 28) ?? userMsgs[0];
  const latest = userMsgs[userMsgs.length - 1];
  return { first: prose(first, 600), latest: latest !== first ? prose(latest, 600) : null };
}

// The agent's own words for why it stopped, e.g. "Single owner action: run
// sudo xcodebuild -license accept". Read from its latest message only.
const BLOCKER_SENTENCE_RE = /\b(?:blocked|cannot|can't|can not|unable to|lacks\s+[`'"']?[a-z0-9-]+:[A-Z]|blocker\s+is\s+authorization|no\s+authorized\s+(?:apply|deploy|access)|operator(?:\s+or\s+ci\s+role)?\s+must|shared\s+pulumi|main\s+is\s+(?:red|broken|failing)|requires? (?:sudo|admin|your|owner|spencer|credentials?|approval)|needs? (?:your|owner|spencer|sudo|admin|credentials?|approval)|owner action|only you|waiting (?:on|for) (?:you|your|spencer|owner))\b/i;
// Card state lines that only restate "waiting for you" carry no reason.
const GENERIC_STATE_RE = /^(?:Paused at a decision checkpoint|Blocked at an external\/environment gate)/i;

// ---- "Situation" / current state context ---------------------------------

const STATUS_NOISE_RE = /^(?:-{2,}|\*{2,}|!\[|\[image\]|supervisor review:|not recoverable|agent's latest update:)/i;
const LAST_KNOWN_MS = 24 * 60 * 60 * 1000;

function tokens(text) {
  return new Set(String(text ?? "").toLowerCase().replace(/[^a-z0-9@#.\s]/g, " ").split(/\s+/).filter((w) => w.length > 2));
}

// Two sentences saying the same thing ("Google still blocks the channel…"
// and "Google still reports … permission…") count as one.
function similar(a, b) {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return false;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared += 1;
  // Against the longer sentence: sharing a few words (a PR number, a
  // project name) with the decision is not a repeat.
  return shared / Math.max(ta.size, tb.size) >= 0.6;
}

function withoutChoiceLists(text) {
  const lines = String(text ?? "").replace(/\r/g, "").split("\n");
  const isItem = (l) => /^\s*(?:[-*•]|\d+[.)])\s+/.test(l);
  const out = [];
  let inChoices = false;
  for (const line of lines) {
    if (isItem(line)) {
      if (inChoices) continue;
      if (/^\s*\d+[.)]\s+/.test(line) && /\?/.test(line)) continue;
      out.push(line);
      continue;
    }
    inChoices = Boolean(line.trim()) && CHOICE_HEADER_RE.test(line) && !RESULT_HEADER_RE.test(line);
    if (!line.trim()) inChoices = false;
    out.push(line);
  }
  return out.join("\n");
}

function statusSentences(text) {
  // Only the decision's own choice lists are left out of "where it stands":
  // bullets right after a line asking for a choice, and numbered items that
  // ask something. Other bullets (test results, failures) are status.
  // Table rows are status in plain words, never pipes: one line per PR row,
  // each value named by its column.
  let header = null;
  const prose_ = withoutChoiceLists(text)
    .split(/\n/)
    .flatMap((line) => {
      if (!/^\s*\|.*\|\s*$/.test(line)) { header = null; return [line]; }
      const cells = line.trim().slice(1, -1).split("|").map((c) => iconsToWords(stripEmphasis(c).replace(/`/g, "")).trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c) || !c)) return [];
      if (!header) { header = cells; return []; }
      if (!/#\d{1,7}\b/.test(cells[0] ?? "")) return [];
      const facts = cells.slice(1).map((c, i) => (c ? `${header[i + 1] || "Value"}: ${c}` : null)).filter(Boolean);
      return [`${cells[0]}: ${facts.join(", ")}.`];
    })
    .join("\n");
  return splitSentences(stripEmphasis(prose_.replace(/^-{2,}\s*/gm, "")).replace(/`/g, ""))
    .map((t) => t.replace(/^[-*•]\s+/, "").trim())
    // A clipped excerpt starts mid-sentence ("…eady say"); a lead-in ends in
    // ":" ("Decisions I need from you:"). Neither is a status.
    .filter((t) => t.length >= 6 && !/^…/.test(t) && !/:$/.test(t) && !/^\d+[.)]\s/.test(t))
    .filter((t) => !STATUS_NOISE_RE.test(t) && !/^\[?openagi supervisor\]?/i.test(t));
}

function messageMs(message) {
  const ms = Date.parse(message?.at ?? "");
  return Number.isFinite(ms) ? ms : null;
}

function isSubstantive(message) {
  const text = String(message?.text ?? "").trim();
  if (!text || /^!\[[^\]]*\]\([^)]*\)\s*$/.test(text)) return false;
  if (message?.role === "user" && (TRIVIAL_USER_MSG_RE.test(text) || SUPERVISOR_MSG_RE.test(text))) return false;
  return true;
}

function shortDate(ms) {
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

// Builds the status from the newest evidence: the agent's latest update, or
// the owner's newer update the agent has not answered yet. A blocker from
// before the newest update is "last known" and left to the details.
function buildStatus({ recentMessages, supplied, fallbacks, avoid, nowMs }) {
  const msgs = (recentMessages ?? []).filter(isSubstantive);
  const lastAgent = [...msgs].reverse().find((m) => m.role !== "user") ?? null;
  const lastUser = [...msgs].reverse().find((m) => m.role === "user") ?? null;
  const agentMs = messageMs(lastAgent);
  const userMs = messageMs(lastUser);
  const ownerNewer = lastUser && (agentMs === null ? !lastAgent : userMs !== null && userMs > agentMs);

  let picked = [];
  let atMs = null;
  if (supplied && (supplied.changed || supplied.blocked)) {
    picked = [supplied.changed, supplied.blocked].filter(Boolean).flatMap(statusSentences);
    atMs = agentMs;
  } else if (ownerNewer) {
    const said = statusSentences(lastUser.text)[0];
    picked = said ? [`You said: ${said.replace(/[.!]?$/, ".")} The agent hasn't replied yet.`] : [];
    atMs = userMs;
  } else if (lastAgent) {
    picked = statusSentences(lastAgent.text).filter((t) => !/\?$/.test(t));
    atMs = agentMs;
  }
  if (!picked.length) picked = fallbacks.filter(Boolean).flatMap(statusSentences);

  const out = [];
  for (const sentence of picked) {
    if (avoid.some((a) => a && similar(sentence, a))) continue;
    if (out.some((kept) => similar(sentence, kept))) continue;
    out.push(/[.!?…:)]$/.test(sentence) ? sentence : `${sentence}.`);
    if (out.length === 3) break;
  }
  if (!out.length) return null;
  let text = clampText(out.join(" "), 480);
  if (atMs !== null && Number.isFinite(nowMs) && nowMs - atMs > LAST_KNOWN_MS) {
    text = `Last known (${shortDate(atMs)}): ${text}`;
  }
  return text;
}

// Asks that carry no decision of their own ("needs your call. Answer?").
const GENERIC_ASK_RE = /^(?:answer\??|proceed\??|continue\??|yes\s+or\s+no\??|approve\??|confirm\??|question \d+.*|.{0,60}needs your (?:call|decision|input)\.?\s*(?:answer\?)?|.{0,40}\bAnswer\?)$/i;

export function isGenericAsk(text) {
  return GENERIC_ASK_RE.test(String(text ?? "").trim());
}

function splitSentences(text) {
  return String(text ?? "").replace(/\r/g, "").split(/(?<=[.!?])\s+|\n+/).map((t) => t.trim()).filter(Boolean);
}

function latestAgentText(agentSummary, messages) {
  return [...(messages ?? [])].reverse().find((m) => m?.role !== "user")?.text ?? agentSummary ?? "";
}

function agentBlockerSentence(agentSummary, messages) {
  const hit = splitSentences(latestAgentText(agentSummary, messages)).reverse().find((t) => BLOCKER_SENTENCE_RE.test(t) && t.length >= 12);
  return hit ? prose(hit, 600) : null;
}

// The decision an agent names without asking a question, e.g. "Blocked on:
// your decision on server port and iOS build" -> "Your decision on server
// port and iOS build."
const NAMED_DECISION_RE = /\byour (decision|call|approval|go-ahead|sign-off|choice) (on|for|to|about|between) ([^.;\n]{4,160})/i;

// Only a decision still pending counts ("Blocked on: your decision on X",
// "still needs your approval for Y"); "I applied your decision on X" is
// past work and must not replace the current ask.
const PENDING_RE = /\b(?:blocked|need(?:s|ed)?|waiting|wait on|still|pending|before|requires?|until)\b/i;
const PAST_RE = /\b(?:applied|used|made|took|followed|got|per|thanks for|as you (?:asked|decided)|implemented|did)\b[^.]{0,20}\byour (?:decision|call|choice|approval|go-ahead|sign-off)\b/i;

function agentNamedDecision(agentSummary, messages) {
  const sentences = splitSentences(String(latestAgentText(agentSummary, messages)).replace(/[*`]/g, "")).reverse();
  for (const sentence of sentences) {
    const m = NAMED_DECISION_RE.exec(sentence);
    if (!m || PAST_RE.test(sentence) || !PENDING_RE.test(sentence)) continue;
    return prose(`Your ${m[1].toLowerCase()} ${m[2].toLowerCase()} ${m[3].trim()}.`, 220);
  }
  return null;
}

// Choices the agent listed as a short bullet list ("- port 9803 first"),
// used only when the question itself carries no options. Only a list that
// directly follows a line asking for a choice counts: bullets after
// "Verified:" or other results are never decision options.
const CHOICE_HEADER_RE = /\?\s*\**\s*$|\b(?:options?|choices?|pick(?: one)?|choose|either|which (?:one|way))\b|\byour (?:decision|call|choice|approval|go-ahead|sign-off)\b/i;
const RESULT_HEADER_RE = /^\s*\**\s*(?:verified|tested|checked|done|completed|changed|passed|results?|what (?:changed|i did))\b/i;

function agentListedOptions(agentSummary, messages) {
  const lines = String(latestAgentText(agentSummary, messages)).replace(/\r/g, "").split("\n");
  const bullet = (l) => /^\s*(?:[-*•]|\d+[.)])\s+(.{2,80})$/.exec(l)?.[1]?.replace(/[*`]/g, "").trim() ?? null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.trim() || bullet(line)) continue;
    if (RESULT_HEADER_RE.test(line) || !CHOICE_HEADER_RE.test(line)) continue;
    const found = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j].trim()) { if (found.length) break; continue; }
      const b = bullet(lines[j]);
      if (!b) break;
      found.push(b);
    }
    if (found.length >= 2 && found.length <= 5) return found;
  }
  return [];
}

// Related sub-decisions the agent numbered ("1. The video: … 2. App Home:
// …"), with each option placed under the one it belongs to. Only when every
// sub-decision gets at least one option and every option fits one.
function groupedDecisions(agentSummary, messages, options) {
  const items = [];
  for (const line of String(latestAgentText(agentSummary, messages)).replace(/\r/g, "").split("\n")) {
    const m = /^\s*(\d+)[.)]\s+\**([^:*\n]{2,40}?)\**\s*:\**\s*(.+)$/.exec(line.replace(/`/g, ""));
    if (m) items.push({ label: m[2].trim(), text: `${m[2]} ${m[3]}` });
  }
  if (items.length < 2 || options.length < 2) return null;
  const placed = items.map(() => []);
  for (const opt of options) {
    const words = [...tokens(opt.label)];
    const scores = items.map((it) => { const t = tokens(it.text); return words.filter((w) => t.has(w)).length; });
    const best = Math.max(...scores);
    if (best === 0 || scores.filter((x) => x === best).length > 1) return null;
    placed[scores.indexOf(best)].push(opt);
  }
  if (placed.some((p) => !p.length)) return null;
  return items.map((it, i) => ({ label: it.label, options: placed[i] }));
}

// A single action only the owner can take ("Single owner action: On
// BuildBot2, run sudo xcodebuild -license accept."). It is a decision with
// two real outcomes: do it (the agent continues) or not now.
// Affirmative only: a line that starts "Owner action:" (optionally
// "Single owner action:"). "No owner action required" or an action already
// done is not a decision.
const OWNER_ACTION_LINE_RE = /^\s*(?:[-*•]\s*)?(?:single\s+)?owner\s+action\s*:\s*(.{6,200})$/im;
const NOT_NEEDED_RE = /\b(?:no|not|none)\b[^.]{0,30}\b(?:required|needed|necessary)\b|\b(?:already|was)\s+(?:done|completed|handled|applied)\b/i;

function agentOwnerAction(agentSummary, messages) {
  const text = stripEmphasis(String(latestAgentText(agentSummary, messages)));
  const m = OWNER_ACTION_LINE_RE.exec(text);
  if (!m || NOT_NEEDED_RE.test(m[1])) return null;
  return prose(m[1], 200);
}

// The agent's own question, e.g. "Rotate the key, or hold?".
function agentQuestionSentence(agentSummary, messages) {
  const hit = splitSentences(latestAgentText(agentSummary, messages)).reverse().find((t) => /\?$/.test(t) && t.length >= 8 && !GENERIC_ASK_RE.test(t));
  return hit ? prose(hit.replace(/^[-*•]\s*/, ""), 600) : null;
}

function prUserStory(body) {
  const raw = String(body ?? "");
  const m = /(?:^|\n)##+\s*(?:User\s+story|Why|Goal|Problem|Context|Summary)\s*\n+([\s\S]*?)(?=\n##+\s|$)/i.exec(raw);
  if (m?.[1]) {
    const cleaned = prose(m[1], 600);
    if (cleaned && !GENERIC_GOAL_PHRASE_RE.test(cleaned)) return cleaned;
  }
  // Fall back to the first substantive paragraph when a PR body lacks standard headings.
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, "");
  for (const para of withoutComments.split(/\n\s*\n/)) {
    const trimmed = para.trim();
    if (!trimmed || /^#{1,6}\s/.test(trimmed) || /^[-*]\s*\[[ xX]\]/.test(trimmed)) continue;
    const cleaned = prose(trimmed, 600);
    if (cleaned && cleaned.length >= 24 && !GENERIC_GOAL_PHRASE_RE.test(cleaned) && !isDecisionBoilerplate(cleaned)) {
      return cleaned;
    }
  }
  return null;
}

export function realDecisionOptions(options) {
  return (Array.isArray(options) ? options : [])
    .map((o) => String(o ?? "").trim())
    .filter((o) => o && !NON_DECISION_OPTIONS.has(o.toLowerCase()));
}

// The Supervisor's own follow-through, reported to the owner but not
// waiting on an answer: no reply leaves the safe default in place.
// - stuck: nudges made no progress, or a goal continuation hit its repeat
//   cap; with no answer the Supervisor sends no more ("keep going" resumes).
//   A held provider failover is the exception: the Supervisor would not
//   decide it, and the chat stays stopped until someone does.
// - deliver: sends keep failing, and none of them can have landed (the chat
//   was busy, closed or unreachable): the Supervisor resumes sending on its
//   own after a backoff (store.retryUndelivered). A send that may have
//   landed (no confirmed turn, Paseo unsure) is the owner's: resending could
//   duplicate it, so sends stay stopped until the owner answers.
// A verified owner blocker still waits on the owner.
export function isSupervisorFollowThrough(question, { kind = question?.kind ?? null } = {}) {
  if (kind === "deliver") {
    // Set from every member's ledger when stored (withDeliveryCertainty):
    // "false" only when the Supervisor will resume every member itself.
    // Without it (stored before), the owner's: it may have landed.
    return question?.meta?.deliveryUncertain === "false";
  }
  if (kind !== "stuck") return false;
  return !isFailoverHold(question);
}

export function isFailoverHold(question) {
  return Boolean(question?.meta?.failoverHeld) || String(question?.dedupeKey ?? "").startsWith("failover-blocked:");
}

// FYIs and session errors are not decisions: they never count as "waiting on
// you" and never trigger a decision notification.
// Only generated recovery checkpoints: a retry budget is not proof that
// a person can fix the problem. Recognize older rows which copied the
// ownerBlocker flag from the playbook, without overriding an actual gate.
export function isInternalCheckpoint(q) {
  if (!q || q.risky || q.mergeAsk || q.meta?.ownerGate || q.meta?.wall ||
      q.meta?.cardId || q.meta?.redLine || isFailoverHold(q) || q.originalMessage ||
      (q.meta?.items?.length ?? 0) > 0) return false;
  const key = String(q.dedupeKey ?? "");
  if (q.kind === "ready") {
    return !q.ownerBlocker && !q.meta?.ownerBlocker && key.startsWith("ready:") &&
      Boolean(q.prRef) && /: CI green, 0 open threads, review required\.$/i.test(q.body ?? "") &&
      q.options?.length === 2 && q.options[0] === "approved" && q.options[1] === "later";
  }
  return q.kind === "stuck" && key.startsWith("stuck:") && key.includes(":unblock-snag:") &&
    ["env-or-tool-snag", "ci-or-test-snag", "permission-or-sandbox-snag"].includes(q.meta?.blockerKind) &&
    q.options?.length === 2 && q.options[0] === "keep going" && q.options[1] === "stop" &&
    !/\b(?:agent: blocked on|owner approval|owner action|requires? (?:an? )?(?:operator|admin)|sign in|log in)\b/i.test(q.body ?? "");
}

export function classifyAsk(question) {
  if (isInternalCheckpoint(question)) return "fyi";
  const kind = String(question?.kind ?? "").toLowerCase();
  if (kind === "completed") return "fyi";
  if (kind === "session-error") return "session_error";
  // "Nudges can't get through" is the Supervisor's own delivery recovery
  // (retry, failover, waiting out a quota) only while every member's sends
  // delivered nothing (meta.deliveryUncertain "false": the Supervisor
  // resumes them itself); then it is shown with session errors and never
  // pushed. A send that may have landed waits on the owner: a decision,
  // announced like one.
  if (kind === "deliver" && !question?.threadKey && question?.meta?.deliveryUncertain === "false") return "session_error";
  // The Supervisor's own follow-through ("nudges made no progress", a
  // continuation cap): an update, not a decision, so it is not pushed or
  // counted as one (Needs You agrees: cards.needsOwnerDecision). A held
  // failover, or a verified owner blocker, still is.
  const ownerBlocker = question?.meta?.ownerBlocker === true
    || question?.meta?.ownerBlocker === "true"
    || question?.meta?.wall === true
    || question?.meta?.wall === "true"
    || question?.ownerBlocker === true;
  if (kind === "stuck" && isSupervisorFollowThrough(question) && !ownerBlocker) return "fyi";
  return "decision";
}

export function classifyPermissionScope(rawCommand, cwd = null) {
  const cmd = String(rawCommand ?? "").trim().replace(/^Run\s+`([^`]+)`$/i, "$1").trim();
  const folder = cwd ? String(cwd).split("/").filter(Boolean).slice(-2).join("/") : null;
  if (!cmd) {
    return { isHighRisk: false, scopeLabel: "Workspace tool step", blastRadius: "Runs one tool action in the agent's workspace." };
  }
  if (/\bkubectl\b/i.test(cmd) && /\bprod(?:uction)?\b/i.test(cmd)) {
    const isExec = /\bexec\b/i.test(cmd);
    const isEnvNamesOnly = isExec && /\benv\b/.test(cmd) && /\bcut\s+-d=\s+-f1\b/.test(cmd);
    if (isEnvNamesOnly) {
      return {
        isHighRisk: true,
        scopeLabel: "Production cluster (env variable names only)",
        blastRadius: "Connects to a live production Kubernetes pod to list environment variable names (strips values with `cut -d= -f1`). Verify before allowing."
      };
    }
    return {
      isHighRisk: true,
      scopeLabel: "Production Kubernetes cluster",
      blastRadius: isExec
        ? "Executes a command inside a live production Kubernetes pod. Verify the exact command before allowing."
        : "Reads from the live production Kubernetes cluster."
    };
  }
  if (/\bgh\s+workflow\s+run\b/i.test(cmd)) {
    const ref = /--ref\s+([^\s]+)/i.exec(cmd)?.[1] || "default branch";
    return {
      isHighRisk: true,
      scopeLabel: `GitHub Actions dispatch (${ref})`,
      blastRadius: `Starts a remote CI workflow run on ${ref}; does not merge code or deploy to production by itself.`
    };
  }
  if (/\b(?:git\s+push\b[^;\n]*(?:--force|-f)|gh\s+pr\s+merge\b|terraform\s+(?:apply|destroy)|pulumi\s+(?:up|destroy)|helm\s+(?:upgrade|install|uninstall))\b/i.test(cmd)) {
    return {
      isHighRisk: true,
      scopeLabel: "Remote write / deploy / merge",
      blastRadius: "Modifies remote repo or infrastructure state. Review the exact command before allowing."
    };
  }
  if (/\brm\s+-rf\s+\/tmp\//i.test(cmd) && /\bgit\s+worktree\s+add\b/i.test(cmd)) {
    return {
      isHighRisk: false,
      scopeLabel: "Isolated /tmp git worktree",
      blastRadius: `Resets only a temporary folder under /tmp and checks out a clean branch worktree${folder ? ` from ${folder}` : ""}; does not alter your main checkout or production.`
    };
  }
  if (
    (/\bplaywright\b/i.test(cmd) && /--list\b/i.test(cmd))
    || (/\bcurl\b/i.test(cmd) && !/\s(?:-X|--request)\s+(?:POST|PUT|PATCH|DELETE)\b/i.test(cmd) && !/\s(?:-d|--data)\b/i.test(cmd))
    || (/\bgit\s+(?:fetch|status|log|diff|tag|branch\s+--list)\b/i.test(cmd) && !/\b(?:push|merge|rebase|reset|checkout)\b/i.test(cmd))
    || (/\bgh\s+(?:release|pr|run|issue)\s+(?:list|view|checks)\b/i.test(cmd) && !/\b(?:merge|close|create|delete|edit|rerun)\b/i.test(cmd))
    || (/\/proc\/|\bps\s+|\breadlink\b/i.test(cmd) && !/\bkill\b/i.test(cmd))
    || /\b(?:nx\s+run\s+\S+:typecheck|tsc\s+--noEmit|pnpm\s+typecheck|pnpm\s+check:[a-z0-9_-]+)\b/i.test(cmd)
    || (/\brg\b|\bgrep\b|\bcat\b|\bhead\b|\btail\b|\bls\b/i.test(cmd) && !/\b(?:rm|mv|cp|chmod|chown|kill|push|merge|deploy|apply)\b/i.test(cmd))
  ) {
    return {
      isHighRisk: false,
      scopeLabel: "Read-only inspection",
      blastRadius: `Read-only check${folder ? ` in ${folder}` : ""}; changes no code, commits, or deployments.`
    };
  }
  return {
    isHighRisk: false,
    scopeLabel: folder ? `Local workspace (${folder})` : "Local workspace shell",
    blastRadius: `Runs inside the agent's local workspace${folder ? ` (${folder})` : ""}; does not push or deploy to production.`
  };
}

export function describeCommandPlainEnglish(rawCommand) {
  const cmd = String(rawCommand ?? "").trim().replace(/^Run\s+`([^`]+)`$/i, "$1").trim();
  if (!cmd) return "Runs the requested step and continues.";
  if (/\.env\b/i.test(cmd) && /redacted/i.test(cmd)) {
    return "Reads variable names from .env with secret values redacted (read-only; changes nothing and deploys nothing).";
  }
  if (/\bkubectl\b/i.test(cmd)) {
    const isProd = /\bprod(?:uction)?\b/i.test(cmd);
    if (/\bexec\b/i.test(cmd)) {
      if (/\benv\b/.test(cmd) && /\bcut\s+-d=\s+-f1\b/.test(cmd)) {
        return isProd
          ? "Lists only environment variable names (values stripped) inside a live production Kubernetes pod — review before allowing."
          : "Lists environment variable names (values stripped) inside a Kubernetes pod.";
      }
      return isProd
        ? "Runs a command inside a live production Kubernetes pod — review the exact command in Evidence before allowing."
        : "Runs a command inside a Kubernetes pod — check Evidence before allowing.";
    }
    if (/\b(?:get|describe|logs)\b/i.test(cmd)) {
      return `Reads ${isProd ? "production " : ""}Kubernetes status/logs (read-only; changes nothing).`;
    }
  }
  const wf = /\bgh\s+workflow\s+run\s+([^\s]+)/i.exec(cmd);
  if (wf) {
    const ref = /--ref\s+([^\s]+)/i.exec(cmd)?.[1];
    return `Triggers the GitHub Actions workflow "${wf[1]}"${ref ? ` on ${ref}` : ""} remotely.`;
  }
  if (/\b(?:nx\s+run\s+\S+:typecheck|tsc\s+--noEmit|pnpm\s+typecheck)\b/i.test(cmd)) {
    return "Runs TypeScript typechecking locally (read-only; changes nothing).";
  }
  if (/\bpnpm\s+check:[a-z0-9_-]+/i.test(cmd)) {
    return "Runs a local validation check in the repo (read-only; changes nothing).";
  }
  if (/\bplaywright\b/i.test(cmd) && /--list\b/i.test(cmd)) {
    return "Lists available Playwright tests without running or modifying anything (read-only).";
  }
  if (/\bplaywright\b/i.test(cmd) && /\btest\b/i.test(cmd)) {
    return "Runs targeted Playwright end-to-end tests against the configured test environment.";
  }
  if (/\bcurl\b/i.test(cmd) && !/\s(?:-X|--request)\s+(?:POST|PUT|PATCH|DELETE)\b/i.test(cmd) && !/\s(?:-d|--data)\b/i.test(cmd)) {
    return /\bhealth\b/i.test(cmd)
      ? "Checks live health endpoints with a read-only HTTP GET request (changes nothing)."
      : "Fetches a URL with a read-only HTTP GET check (changes nothing).";
  }
  if (/\bgit\s+fetch\b/i.test(cmd) && /\bgh\s+release\s+list\b/i.test(cmd)) {
    return "Fetches latest git refs/tags and inspects existing GitHub releases (read-only; changes nothing).";
  }
  if (/\bgit\s+fetch\b/i.test(cmd) && !/\b(?:push|merge|rebase|reset|checkout)\b/i.test(cmd)) {
    return "Fetches latest git refs from origin without modifying working files (read-only).";
  }
  if (/\/proc\/|\bps\s+|\breadlink\b/i.test(cmd) && !/\bkill\b/i.test(cmd)) {
    return "Inspects running local processes (read-only; changes nothing).";
  }
  if (/\brm\s+-rf\s+\/tmp\//i.test(cmd) && /\bgit\s+worktree\s+add\b/i.test(cmd)) {
    return "Resets a temporary folder in /tmp and creates a fresh git worktree there.";
  }
  if (/\brg\b|\bgrep\b/i.test(cmd) && !/\b(?:rm|mv|cp|git\s+push|deploy|kubectl)\b/i.test(cmd)) {
    return "Searches local files or logs to inspect current state (read-only; changes nothing).";
  }
  if (/\b(?:npm|pnpm|yarn|pytest|cargo|swift)\s+test\b/i.test(cmd)) {
    return cmd.length <= 36 && !/[|;&><$`\n]/.test(cmd)
      ? `The agent runs \`${cmd}\` locally in the workspace.`
      : "Runs automated tests locally in the workspace.";
  }
  if (cmd.length <= 36 && !/[|;&><$`\n]/.test(cmd)) {
    return `The agent runs \`${cmd}\` and continues.`;
  }
  return "Runs the workspace shell command shown in Evidence and continues.";
}

function summarizeBundledItems(contextText) {
  const raw = String(contextText ?? "");
  if (!raw) return null;
  const paren = /approve all(?: three| \w+)?[^(\n]{0,40}\(([^)]{15,260})\)/i.exec(raw);
  if (paren?.[1]) return clampText(paren[1].replace(/\s+/g, " ").trim(), 200);
  const numbered = [...raw.matchAll(/\(\d\)\s+([^.;\n]{8,90})/g)].map((m) => m[1].trim()).slice(0, 3);
  if (numbered.length >= 2) return clampText(numbered.join("; "), 200);
  return null;
}

const OPTION_CONSEQUENCES = [
  [/^(?:merged|approved|merge(?:\s+now)?|merge(?:\s+pr)?|approve\s*(?:&|and)\s*merge)$/i, (c) => `${c.prName ?? "The PR"} merges into the base branch. Deploying is a separate step.`],
  [/^approve$/i, (c) => (c.isMerge ? `${c.prName ?? "The PR"} merges into the base branch. Deploying is a separate step.` : null)],
  [/^merge (?:&|and) deploy$/i, (c) => `${c.prName ?? "The PR"} merges and then deploys.`],
  [/^(?:approve deployment|deploy(?: &| and)? qa|authorize(?: the)?(?: production)? release)$/i, (c) => `Deploys ${c.prName ?? "this merged change"} and runs post-deploy verification checks.`],
  [/^(?:hold (?:for qa|deploy(?:ment)?)|wait for verification)$/i, () => "Keeps the change merged without deploying anything yet; this stays open and the agent stays paused."],
  [/^(?:hold\s+all(?:\s+changes)?|wait\s+for\s+.+|no,?\s*keep\s+.+|keep\s+.+)$/i, () => "Leaves current behavior unchanged; the agent stays paused without modifying anything."],
  [/^(?:approve all(?: three| \w+)?|authorize both)$/i, (c) => {
    const items = summarizeBundledItems(c.contextText);
    return items ? `Approves all bundled actions: ${items}.` : null;
  }],
  [/^complete\s+captcha/i, () => "Tells the agent you completed the CAPTCHA so it resumes sign-in and verification."],
  [/^resume$/i, () => "Resumes automatic Supervisor follow-ups on this paused session."],
  [/^mute(?:\s+(\d+h))?$/i, (_c, m) => `Mutes Supervisor nudges on this session${m?.[1] ? ` for ${m[1]}` : ""}; work stays paused.`],
  [/^start\s+fresh\s+session$/i, () => "Starts a new coding session with the queued instructions instead of retrying the blocked chat."],
  [/^not\s+now$/i, () => "Leaves this unchanged for now; you can revisit it later."],
  [/^never$/i, () => "Permanently dismisses this suggestion so it will not be asked again."],
  [/^review\s+plan$/i, () => "Asks the agent to show the concrete plan before changing anything."],
  [/^answer\s+question$/i, () => "Opens a reply so you can send your answer directly to the agent."],
  [/^allow\s*&\s*full\s+access$/i, (c) => {
    const what = c.command ? describeCommandPlainEnglish(c.command) : "Approves this step";
    return `${what} Also switches this agent to Full Access so it stops asking on routine shell commands.`;
  }],
  [/^(?:allow|yes, allow|approve)$/i, (c) => {
    if (!c.command) return "The agent takes the requested step and continues.";
    const what = describeCommandPlainEnglish(c.command);
    const scope = classifyPermissionScope(c.command, c.cwd);
    if (scope.isHighRisk && !what.toLowerCase().includes("review")) {
      return `${what} Scope: ${scope.scopeLabel}.`;
    }
    return what;
  }],
  [/^yes$/i, (c) => (c.decisionSummary
    ? `Approves the proposed action (${clampText(c.decisionSummary, 140)}).`
    : "Approves the agent's proposal so it proceeds.")],
  [/^(?:go ahead|proceed|continue)$/i, (c) => {
    const target = c.prName ? `${c.isDraft ? "draft " : ""}${c.prName}` : "the proposed next step";
    const summary = c.decisionSummary ? ` (${clampText(c.decisionSummary, 100)})` : "";
    return `Instructs the agent to move forward on ${target}${summary} now.`;
  }],
  [/^(?:unblocked\s*[—–-]\s*resume|unblocked)$/i, (c) => `Tells the agent the blocker on ${c.prName ?? "this task"} is cleared so it resumes work.`],
  [/^(?:deny|no)$/i, () => "The agent skips that step and stays paused until it hears how else to proceed."],
  [/^(?:later|wait|hold(?: off)?)$/i, (c) => {
    const target = c.prName ? `${c.isDraft ? "draft " : ""}${c.prName}` : "this work";
    return `Nothing changes now — keeps ${target} paused; this stays open until you decide or checks are ready.`;
  }],
  [/^snooze$/i, () => "Nothing changes now; this goal is out of view until the snooze ends, then comes back."],
  [/^(?:skip|dismiss)$/i, () => "This ask closes without an answer; the agent is not told to continue."],
  [/^resume (?:existing )?owner$/i, (c) => `${c.ownerName ? `${c.ownerName} is` : "The owning session is"} sent back to finish the remaining work.`],
  [/^confirm done$/i, () => "The goal is marked verified complete and stops being tracked."],
  [/^assign orphan$/i, () => "A session is assigned to own this open work again."],
  [/^propose archive$/i, () => "The finished session is proposed for archiving (you confirm before anything is archived)."],
  [/^switch to fast$/i, () => "Switches this Codex session from Ultrafast to Fast (priority) and retries it."],
  [/^(?:fix|retry|rebase)/i, (c) => (c.isMerge || c.prName
    ? "The owning session is sent back to do this before anything merges."
    : "Sends the agent back to execute this scoped fix.")],
  [/^(?:added|done|opened)$/i, () => "Tells the Supervisor you handled it, so it retries the stuck sessions."]
];

function optionConsequence(label, ctx) {
  for (const [re, fn] of OPTION_CONSEQUENCES) {
    const m = re.exec(label);
    if (!m) continue;
    const text = fn(ctx, m);
    if (text) return text;
  }
  return null;
}

const GENERIC_SOURCE_SKIP_RE = /^(?:merge(?:d)?|approve(?:d)?|allow|deny|yes|no|wait|hold|later|resume|mute(?:\s+\d+h)?|skip|dismiss|continue|proceed|go ahead|done|not now|never|retry|answer question|review plan)$/i;
const CONSEQUENCE_STOPWORDS = new Set(["the", "and", "for", "with", "this", "that", "from", "into", "your", "our", "you", "are", "was", "were", "have", "has", "will", "would", "only", "now", "all", "can", "may", "not", "yes", "let", "say", "tell", "tick", "send", "make", "about", "first", "second", "third", "then", "also", "when", "what", "which"]);

function sanitizePathsForConsequence(text) {
  return String(text ?? "")
    .replace(/`?(?:\/(?:home|Users|var|tmp|etc)\/[\w./-]*\/([\w.-]+\.\w{1,8}))`?/g, "the saved file ($1)")
    .replace(/`?(?:\/(?:home|Users|var|tmp|etc)\/[\w./-]{3,})`?/g, "the workspace folder");
}

function parseSourceBlocks(contextText) {
  const raw = String(contextText ?? "").replace(/\r/g, "");
  if (!raw.trim()) return [];
  const blocks = [];
  let cur = null;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    const numMatch = /^(?:[-*•]\s+)?(\d+)[.)]\s+(.+)$/.exec(trimmed);
    if (numMatch) {
      if (cur) blocks.push(cur);
      cur = { num: numMatch[1], text: numMatch[2].trim() };
      continue;
    }
    if (cur && trimmed && !/^(?:Nothing else needs you|Recommend(?:ation)?\s*:)/i.test(trimmed)) {
      cur.text += " " + trimmed;
    } else if (cur && !trimmed) {
      blocks.push(cur);
      cur = null;
    }
  }
  if (cur) blocks.push(cur);
  // Also recognize explicit inline "Decision 1, yes: ..." lines.
  for (const m of raw.matchAll(/\bDecision\s+(\d+)\s*,\s*yes:\s*([^.\n]+(?:\.[^.\n]+)?)/gi)) {
    blocks.push({ num: `D${m[1]}`, text: m[2].trim() });
  }
  return blocks;
}

function cleanMatchedBlockEffect(blockText) {
  let clean = sanitizePathsForConsequence(stripEmphasis(String(blockText ?? "")).replace(/`/g, "")).replace(/\s+/g, " ").trim();
  if (!clean) return null;
  // Extract optional bold-style lead title (e.g. "AWS sign-in, about 2 minutes. Say ...")
  const sents = splitSentences(clean).map((s) => s.trim()).filter(Boolean);
  const useful = sents.filter((s) => !/^(?:Say\s+["“']|Either\s+tell\s+me\s+["“']|Read\s+it\s+and\s+say|I\s+won'?t\s+send\s+it\s+without)/i.test(s));
  const picked = (useful.length ? useful : sents).slice(0, 2).join(" ");
  return clampText(picked, 200);
}

function matchBlockForPart(part, blocks) {
  const cleanPart = String(part ?? "").trim();
  if (!cleanPart || !blocks.length) return null;
  const partLower = cleanPart.toLowerCase();
  const partStem = partLower.replace(/\s+(?:only|it|now|first|later)$/i, "").trim();

  // 1. Exact quoted trigger match ("say 'ready'", "say 'send'", "tell me 'tick it'").
  for (const b of blocks) {
    const quotes = [...b.text.matchAll(/["“'`]([^"”'`]{2,32})["”'`]/g)].map((m) => m[1].trim().toLowerCase());
    if (quotes.some((q) => q === partLower || (partStem.length >= 3 && q === partStem) || q.startsWith(partLower) || (partStem.length >= 4 && q.startsWith(partStem)))) {
      return cleanMatchedBlockEffect(b.text);
    }
  }

  // 2. Token overlap scoring across substantive words.
  // Skip pure question blocks (asking "will you X? Or Y?" with no quoted trigger)
  // so a sub-decision question is never echoed back as its own option's consequence.
  const partWords = partLower
    .replace(/[^a-z0-9#\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !CONSEQUENCE_STOPWORDS.has(w));
  if (!partWords.length) return null;
  let best = null;
  let bestScore = 0;
  for (const b of blocks) {
    if (b.text.includes("?")) continue;
    const bLower = b.text.toLowerCase();
    let score = 0;
    let distinctiveHit = false;
    for (const w of partWords) {
      if (new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(bLower)) {
        score += 1;
        if (w.length >= 5) distinctiveHit = true;
      }
    }
    if ((score >= 2 || (score === 1 && distinctiveHit)) && score > bestScore) {
      bestScore = score;
      best = b;
    }
  }
  return best ? cleanMatchedBlockEffect(best.text) : null;
}

export function extractOptionConsequenceFromSource(label, contextText) {
  const rawLabel = String(label ?? "").trim();
  if (!rawLabel || GENERIC_SOURCE_SKIP_RE.test(rawLabel) || !contextText) return null;
  const blocks = parseSourceBlocks(contextText);
  if (!blocks.length) return null;
  const parts = rawLabel.includes(";")
    ? rawLabel.split(";").map((p) => p.trim()).filter(Boolean)
    : [rawLabel];
  const matched = [];
  const seen = new Set();
  for (const part of parts) {
    const effect = matchBlockForPart(part, blocks);
    if (!effect) continue;
    const key = effect.toLowerCase().slice(0, 48);
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push(effect);
  }
  if (!matched.length) return null;
  if (parts.length > 1 && matched.length > 1) {
    const joined = matched.map((m, i) => `(${i + 1}) ${clampText(m.replace(/[.]+$/, ""), 90)}`).join("; ");
    return clampText(`Authorizes: ${joined}.`, 240);
  }
  return clampText(matched[0], 220);
}

export function humanOption(label) {
  const raw = String(label ?? "").trim();
  return raw ? raw[0].toUpperCase() + raw.slice(1) : raw;
}

// Builds the four-part context from whatever the caller can see. Inputs are
// all optional; the result says which parts are still missing.

// Slices the tail of a long transcript without starting mid-word or mid-sentence
// (prevents chopped fragments like "Eal can be tested..." or "...he previewed").
function cleanTailSlice(text, maxChars = 800) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  let tail = raw.length > maxChars ? raw.slice(-maxChars) : raw;
  const wasClipped = raw.length > maxChars || /^(?:…|\.\.\.)/.test(tail);
  if (wasClipped) {
    tail = tail.replace(/^(?:…|\.\.\.)+/, "");
    const newlineIdx = tail.indexOf("\n");
    const sentenceMatch = /[.!?]\s+(?=[A-Z#*`(\[])/.exec(tail);
    const snapIdx = sentenceMatch
      ? (newlineIdx >= 0 && newlineIdx < sentenceMatch.index ? newlineIdx + 1 : sentenceMatch.index + sentenceMatch[0].length)
      : (newlineIdx >= 0 && newlineIdx < 240 ? newlineIdx + 1 : -1);
    if (snapIdx > 0 && tail.length - snapIdx >= 40) {
      tail = tail.slice(snapIdx).trim();
    } else if (/^[a-z]/.test(tail)) {
      const nextSpace = tail.search(/\s+/);
      if (nextSpace > 0 && tail.length - nextSpace >= 40) tail = tail.slice(nextSpace).trim();
    }
  }
  return tail;
}

// Recovers a concrete agent offer or waiting-on decision sentence from the
// latest assistant turn only (never resurfacing an older already-answered
// offer from earlier in the conversation) when an ask has generic Yes/No
// options and no structured DECISION line.
function agentOfferOrWaitSentence(agentSummary, recentMessages = []) {
  const latest = String(latestAgentText(agentSummary, recentMessages) ?? "").trim();
  if (!latest) return null;
  const cleaned = cleanTailSlice(latest, 1200);
  const sentences = splitSentences(cleaned);
  const offer = sentences.find((s) => /\b(?:i['’]?ll|we\s+can|want\s+me\s+to|should\s+(?:i|we))\b[^.!?\n]{4,180}\b(?:if\s+you\s+want|if\s+you['’]?d\s+like|follow[- ]?up|pr\b|retry|run\b|proceed)/i.test(s));
  if (offer) return prose(offer, 600);
  const waiting = sentences.find((s) => /\b(?:still\s+waiting\s+on|waiting\s+(?:on|for)\s+(?:you|the\s+owner|[A-Z][a-z]{2,20})\s+for)\b[^.!?\n]{8,220}/i.test(s));
  if (waiting) return prose(waiting, 600);
  return null;
}

export function buildDecisionContext({
  question = {},
  itemName = null,
  project = null,
  sessionTitle = null,
  prMeta = null,
  recentMessages = [],
  agentSummary = null,
  contextSupplement = null,
  activeGoal = null,
  openChat = null,
  currentState = null,
  recommendation = null,
  reviewBrief = null,
  permission = null,
  followUp = null,
  contextRequest = null,
  now = Date.now()
} = {}) {
  const askType = followUp ? "decision" : classifyAsk(question);
  const originalContext = latestAgentContext(recentMessages, agentSummary);
  const supplement = parseAgentSuppliedContext(contextSupplement);
  const supplied = supplement ? Object.fromEntries(Object.entries(supplement).map(([key, value]) => [
    key, (key === "options" ? originalContext?.[key]?.length : originalContext?.[key]) ? originalContext[key] : value
  ])) : originalContext;
  const req = sourceRequest(recentMessages);
  const prRef = prMeta?.ref ?? question?.prRef ?? followUp?.prRef ?? null;
  const prName = prLabel(prRef);
  const prTitle = prose(prMeta?.title, 140);

  const projectName = prose(project, 60);
  const titleName = prose(sessionTitle, 90);
  const name = prose(itemName, 120)
    || (projectName && titleName && titleName.toLowerCase().includes(projectName.toLowerCase())
      ? titleName
      : [projectName, titleName].filter(Boolean).join(" · "))
    || (prName && prTitle ? `${prName}: ${prTitle}` : prName)
    || prose(followUp?.project, 80)
    || null;

  // 1. Goal + what this is.
  const rawGoalFromTracked = activeGoal?.goal && !isDecisionBoilerplate(activeGoal.goal)
    ? prose(stripHandoffPreamble(activeGoal.goal), 900) : null;
  const lowSignalTrackedGoal = rawGoalFromTracked
    ? isLowSignalGoal(rawGoalFromTracked, { sessionTitle, project })
    : false;
  const goalFromTracked = lowSignalTrackedGoal ? null : rawGoalFromTracked;
  const rawStoryFromPr = prUserStory(prMeta?.rawBody ?? prMeta?.bodySummary);
  const storyFromPr = rawStoryFromPr && !/^@[a-z0-9_-]{2,39}[,:\s]/i.test(rawStoryFromPr.trim()) ? rawStoryFromPr : null;
  const substantiveFirstReq = req.first && !isLowSignalGoal(req.first, { sessionTitle, project }) ? prose(stripHandoffPreamble(req.first), 900) : null;
  const substantiveReviewContext = reviewBrief?.context && !/^you asked/i.test(String(reviewBrief.context)) && !isDecisionBoilerplate(reviewBrief.context) && !isLowSignalGoal(reviewBrief.context, { sessionTitle, project })
    ? prose(stripHandoffPreamble(reviewBrief.context), 900)
    : null;
  const prGoalLine = prName && prTitle && !isLowSignalGoal(prTitle) ? `${prName}: ${prTitle}` : null;
  const operationalFallbackGoal = ["stuck", "owner-step", "deliver", "suggestion", "work-blocker"].includes(String(question?.kind ?? ""))
    ? (prGoalLine
        || (project && sessionTitle ? `${project}: ${sessionTitle}` : null)
        || (question?.body && !/^(?:needs your (?:decision|approval)|answer question)\.?$/i.test(String(question.body).trim()) ? prose(question.body, 220) : null)
        || (question?.title && !/^(?:needs your (?:decision|approval)|answer question)\.?$/i.test(String(question.title).trim()) ? prose(question.title, 200) : null)
        || null)
    : null;
  const goal = supplied?.goal
    || goalFromTracked
    || substantiveReviewContext
    || storyFromPr
    || substantiveFirstReq
    || prGoalLine
    || rawGoalFromTracked
    || req.first
    || (prName && prTitle ? `${prName}: ${prTitle}` : null)
    || operationalFallbackGoal
    || null;

  // 2. What the owner assigned the agent.
  const cleanDoneCriteria = activeGoal?.doneCriteria && !DEFAULT_DONE_CRITERIA_RE.test(String(activeGoal.doneCriteria).trim())
    ? prose(activeGoal.doneCriteria, 160)
    : null;
  const trackedAssignment = activeGoal
    ? [activeGoal.nextAction ? prose(activeGoal.nextAction, 200) : null, cleanDoneCriteria ? `done when ${cleanDoneCriteria}` : null].filter(Boolean).join("; ")
    : null;
  const assignment = supplied?.assignment
    || (req.first && req.first !== goal ? req.first : null)
    || trackedAssignment
    || (req.first && req.first === goal ? (req.latest ? `${req.first} Latest direction: ${req.latest}` : req.first) : null)
    || null;

  // 3. Verified / tried / changed / blocked.
  const verified = [];
  if (supplied?.verified) verified.push(supplied.verified);
  const ci = prMeta?.ciState ?? null;
  if (prName && ci) {
    if (ci === "SUCCESS") verified.push(`CI is green on ${prName}.`);
    else if (ci === "FAILURE" || ci === "ERROR") {
      const failing = (prMeta?.failingChecks ?? []).slice(0, 2).join(", ");
      verified.push(`CI is failing on ${prName}${failing ? ` (${failing})` : ""}.`);
    } else if (ci === "PENDING" || ci === "IN_PROGRESS") verified.push(`CI is still running on ${prName}.`);
  }
  if (Array.isArray(prMeta?.gates) && prMeta.gates.length) {
    verified.push(`Gates: ${prMeta.gates.map((g) => `${g.label} ${String(g.state ?? "unknown").toLowerCase()}`).join(", ")}.`);
  }
  // Triage reasons belong in the timeline, never in verified progress.
  for (const link of (followUp?.evidenceLinks ?? []).filter((l) => l?.verified).slice(0, 2)) {
    verified.push(`${prose(link.label ?? link.kind, 60)} verified${link.state ? ` (${String(link.state).toLowerCase()})` : ""}.`);
  }
  const changedParts = [];
  if (supplied?.changed) changedParts.push(supplied.changed);
  if (prName && prTitle) {
    const stat = Number.isFinite(prMeta?.additions) && Number.isFinite(prMeta?.deletions) ? ` (+${prMeta.additions}/-${prMeta.deletions})` : "";
    const draftLabel = prMeta?.isDraft ? "Draft " : "";
    changedParts.push(`${draftLabel}${prName} "${prTitle}"${stat}.`);
  }
  if (reviewBrief?.whatChanged) changedParts.push(prose(reviewBrief.whatChanged, 600));
  else if (followUp?.lastMeaningfulProgress?.summary) changedParts.push(`Last progress: ${prose(followUp.lastMeaningfulProgress.summary, 600)}`);
  else if (agentSummary && !supplied) {
    const cleanUpdate = cleanTailSlice(agentSummary, 800);
    if (cleanUpdate) changedParts.push({ agentUpdate: cleanUpdate });
  }

  let blocked = supplied?.blocked ?? null;
  if (!blocked) {
    const kind = String(question?.kind ?? "");
    if (followUp?.whySurfaced) blocked = prose(followUp.whySurfaced, 600);
    else if (kind === "prompt") {
      const permDesc = permission?.description ? prose(permission.description, 220) : null;
      const permScope = permission?.command ? classifyPermissionScope(permission.command, permission?.cwd ?? null) : null;
      const permPlain = permission?.command ? describeCommandPlainEnglish(permission.command) : null;
      const parts = [];
      if (permDesc) parts.push(`Why: ${permDesc}`);
      if (permPlain) parts.push(`What it does: ${permPlain}`);
      if (permScope?.blastRadius && (!permPlain || !permPlain.toLowerCase().includes("read-only") || permScope.isHighRisk)) {
        parts.push(`Scope: ${permScope.blastRadius}`);
      }
      if (parts.length) {
        blocked = parts.join(" ");
      } else {
        blocked = permission?.command
          ? `It needs permission to run \`${clampText(permission.command, 100)}\`. Agents cannot grant their own tool permissions.`
          : "It is waiting for a tool permission. Agents cannot grant their own permissions.";
      }
    } else if (kind === "ready" || question?.mergeAsk) {
      blocked = `Merging needs your approval because you review every merge${ci && ci !== "SUCCESS" ? `, and CI is ${String(ci).toLowerCase()}` : ""}.`;
    } else if (reviewBrief?.currentState) blocked = prose(reviewBrief.currentState, 600);
    else if (agentBlockerSentence(agentSummary, recentMessages)) blocked = agentBlockerSentence(agentSummary, recentMessages);
    else if (currentState && !GENERIC_STATE_RE.test(currentState)) blocked = prose(currentState, 600);
  }

  // 4. Decision, options with consequences, recommendation.
  const items = Array.isArray(question?.meta?.items) ? question.meta.items : [];
  const activeItem = items.find((it) => String(it?.itemId ?? "") === String(question?.meta?.itemId ?? "")) ?? items[0] ?? null;
  const askedLine = prose(String(question?.card || question?.body || "").split(/\n/).find((l) => /\?\s*$/.test(l.trim())), 600);
  const titleLine = prose(question?.title, 200);
  const hasGenericOrNoOptions = !(Array.isArray(question?.options) && question.options.some(
    (opt) => !/^(?:yes|no|approve|decline|confirm|cancel|proceed|continue|hold|wait|dismiss|later|skip|open\s+thread|view\s+chat)$/i.test(String(opt ?? "").trim())
  ));
  const decision = supplied?.decision
    || (activeItem?.question ? prose(activeItem.question, 600) : null)
    || (followUp?.verificationQuestion ? prose(followUp.verificationQuestion, 600) : null)
    || ((question?.reviewedAt || reviewBrief?.deterministic === true) && reviewBrief?.decision ? prose(reviewBrief.decision, 600) : null)
    || (askedLine && !GENERIC_ASK_RE.test(askedLine) ? askedLine : null)
    || agentQuestionSentence(agentSummary, recentMessages)
    // A clear, non-generic question title outranks a recovered phrase.
    || (titleLine && !GENERIC_ASK_RE.test(titleLine) && /\?\s*$/.test(titleLine) ? titleLine : null)
    || agentNamedDecision(agentSummary, recentMessages)
    || (agentOwnerAction(agentSummary, recentMessages) ? `Do this yourself: ${agentOwnerAction(agentSummary, recentMessages)}` : null)
    || (titleLine && !GENERIC_ASK_RE.test(titleLine) ? titleLine : null)
    || (hasGenericOrNoOptions ? agentOfferOrWaitSentence(agentSummary, recentMessages) : null)
    || null;

  // What changed, without repeating the blocker or the question verbatim.
  const changed = changedParts.map((part) => {
    if (typeof part === "string") return part;
    const used = [blocked, decision].filter(Boolean).map((t) => t.slice(0, 40).toLowerCase());
    const rest = splitSentences(part.agentUpdate)
      .filter((sentence) => !used.some((u) => prose(sentence, 400)?.toLowerCase().startsWith(u.slice(0, 30))))
      .filter((sentence) => !/\?\s*$/.test(sentence))
      .join(" ");
    return rest ? `Agent's latest update: ${prose(rest, 600)}` : null;
  }).filter(Boolean).join(" ") || null;

  // One short "where it stands": the newest evidence, without repeating the
  // goal or the decision; the full verified/changed/blocked stay as details.
  const status = buildStatus({
    recentMessages,
    supplied,
    // Without agent messages: what the work actually changed first (a PR's
    // summary), then a real blocker, then verification, never review notes.
    fallbacks: [
      followUp?.whySurfaced,
      followUp?.lastMeaningfulProgress?.summary,
      changed ? changed.replace(/^Agent's latest update:\s*/i, "") : null,
      blocked && !/^(?:It is waiting|It needs permission|Merging needs)/.test(blocked) ? blocked : null,
      ...verified,
      blocked
    ],
    avoid: [goal, decision, assignment],
    nowMs: Number(now)
  });

  const consequenceCtx = {
    prName: prName ?? null,
    prTitle: prTitle ?? null,
    isDraft: Boolean(prMeta?.isDraft),
    decisionSummary: decision ? prose(decision, 140) : null,
    command: permission?.command ?? null,
    cwd: permission?.cwd ?? null,
    ownerName: prose(followUp?.owner?.label, 60),
    isMerge: String(question?.kind ?? "") === "ready" || Boolean(question?.mergeAsk),
    contextText: [question?.originalMessage, question?.body, agentSummary, ...(recentMessages ?? []).map((m) => m?.text ?? "")].filter(Boolean).join("\n")
  };
  const briefOptionConsequences = new Map(
    (Array.isArray(reviewBrief?.optionConsequences) ? reviewBrief.optionConsequences : [])
      .filter((entry) => entry && typeof entry.option === "string" && typeof entry.consequence === "string" && entry.consequence.trim())
      .map((entry) => [entry.option.trim().toLowerCase(), prose(entry.consequence, 240)])
  );
  const lookupConsequence = (optLabel, inline = null) => {
    const key = String(optLabel ?? "").trim().toLowerCase();
    return briefOptionConsequences.get(key)
      ?? supplied?.options?.find((o) => o.label.toLowerCase() === key)?.consequence
      ?? inline
      ?? extractOptionConsequenceFromSource(optLabel, consequenceCtx.contextText)
      ?? optionConsequence(optLabel, consequenceCtx)
      ?? null;
  };
  let options;
  // Whose options these are. The agent's own: its context block, its card,
  // a choice list it wrote, or labels found word for word in its message.
  // Anything else was worded by the Supervisor (review labels, defaults).
  let optionsSource = "supervisor";
  const originalOptions = question?.originalMessage && !originalContext?.options?.length
    ? realDecisionOptions(question.options).filter((o) => !/^(?:approve|hold|yes|no|proceed|stop|answer question|got it)$/i.test(o)) : [];
  if (supplied?.options?.length && !originalOptions.length) {
    options = supplied.options.map((opt) => ({ label: opt.label, consequence: lookupConsequence(opt.label, opt.consequence) }));
    optionsSource = "agent";
  } else if (followUp?.choices?.length) {
    options = followUp.choices.map((c) => ({ label: c.label, consequence: lookupConsequence(c.label) }));
  } else {
    const fromQuestion = activeItem?.options?.length ? activeItem.options : realDecisionOptions(question?.options);
    const raw = fromQuestion.length ? fromQuestion : agentListedOptions(agentSummary, recentMessages);
    const agentWords = [question?.originalMessage, latestAgentText(agentSummary, recentMessages)].filter(Boolean).join("\n").toLowerCase();
    if (raw.length && (activeItem?.options?.length || !fromQuestion.length
      || raw.every((opt) => agentWords.includes(String(opt).trim().toLowerCase())))) optionsSource = "agent";
    options = raw.map((opt) => {
      const text = String(opt).replace(/^\d+[.)]\s*/, "");
      const parts = /^(.{1,80}?)\s+(?:—|–|:|→)\s+(.+)$/.exec(text);
      const label = humanOption(parts ? parts[1] : text);
      return { label: prose(label, 160), consequence: lookupConsequence(label, parts ? prose(parts[2], 220) : null) };
    });
  }
  options = options.filter((o) => o.label);
  const groups = options.length ? groupedDecisions(agentSummary, recentMessages, options) : null;
  if (!options.length && decision && /^Do this yourself:/.test(decision)) {
    options = [
      { label: "Done", consequence: "The agent continues once you have done it." },
      { label: "Not now", consequence: "It stays blocked; nothing changes." }
    ];
    optionsSource = "supervisor";
  }
  const sourceRecommendation = question?.originalMessage?.match(/^\s*(?:[-*]\s*)?\**(?:my )?recommendation\**[: —-]+\s*(.+)$/im)?.[1];
  const recordedRecommendation = originalContext?.recommendation || prose(sourceRecommendation, 600) || supplied?.recommendation;
  const rec = recordedRecommendation
    || prose(recommendation, 600)
    || ((question?.reviewedAt || reviewBrief?.deterministic === true) && reviewBrief?.recommendation
      ? prose(String(reviewBrief.recommendation).replace(/Inspect the error details or retry in Paseo\.?/i, "Retry the session or inspect the error details in chat."), 600)
      : null)
    || null;

  const sources = [];
  const prUrl = prUrlFor(prRef, prMeta?.url);
  if (prUrl) sources.push({ label: prName && prTitle ? `${prName}: ${clampText(prTitle, 60)}` : (prName ?? "Pull request"), url: prUrl });
  if (openChat?.url && /^(?:https?|paseo|conductor|cursor|vscode|codex|claude):/.test(openChat.url)) {
    sources.push({ label: prose(openChat.label, 80) || name || "Source chat", url: openChat.url });
  }
  for (const link of followUp?.evidenceLinks ?? []) {
    if (sources.length >= 4) break;
    if (typeof link?.url === "string" && /^https?:\/\//.test(link.url) && !sources.some((s) => s.url === link.url)) {
      sources.push({ label: prose(link.label ?? link.kind, 60) || "Evidence", url: link.url });
    }
  }
  const visualProofText = [question?.body, agentSummary, ...(recentMessages ?? []).slice(-3).map((m) => m?.text ?? "")].filter(Boolean).join("\n");
  for (const m of visualProofText.matchAll(/https?:\/\/[^\s)>"'`]+/g)) {
    if (sources.length >= 5) break;
    const url = m[0].replace(/[.,;:!?]+$/, "");
    if (!/(?:\.(?:png|jpe?g|webp|gif)\b|\/reports\/|app-staging\.|preview|staging-qa)/i.test(url)) continue;
    if (sources.some((s) => s.url === url)) continue;
    const label = /\.(?:png|jpe?g|webp|gif)\b/i.test(url) ? "Screenshot" : "Preview / visual proof";
    sources.push({ label, url });
  }

  const progress = verified.length || changed ? true : false;
  const missing = [];
  if (!goal) missing.push("goal");
  if (!assignment) missing.push("assignment");
  if (!progress) missing.push("progress");
  if (!blocked) missing.push("blocked");
  if (!decision || !options.length) missing.push("decision");
  if (askType === "decision" && !supplied && hasOpaqueReferenceWithoutExplanation({ decision, blocked, goal, assignment, options })) {
    missing.push("plain_context");
  }

  return {
    askType,
    itemName: name,
    goal,
    assignment,
    verified: verified.length ? verified.join(" ") : null,
    changed,
    blocked,
    status,
    groups,
    details: [verified.length ? `Verified: ${verified.join(" ")}` : null, changed ? `Changed: ${changed}` : null, blocked ? `Blocked: ${blocked}` : null].filter(Boolean).join("\n") || null,
    decision,
    options,
    optionsSource: options.length ? optionsSource : null,
    recommendation: rec,
    recommendationSource: recordedRecommendation ? "agent" : rec ? "supervisor" : null,
    sources,
    missing,
    complete: askType !== "decision" || missing.length === 0,
    agentSupplied: Boolean(supplied),
    contextRequested: Boolean(contextRequest?.at && contextRequest?.sent)
  };
}

// Detects asks that reference an opaque form/workspace/account/ID (e.g.,
// "grant access to Default form 998171" or "grant Default workspace access")
// without explaining in plain English what that resource is, who needs access,
// and how it connects to the goal.
const OPAQUE_RESOURCE_ASK_RE = /\b(?:(?:give|grant|provide|share|enable|open|sign\s+in\s+to|log\s+in\s+to|authenticate(?:\s+to|\s+with)?|connect)\s+(?:access\s+to\s+)?)?(?:(?:default|internal|admin|prod(?:uction)?|staging)\s+(?:form|workspace|account|org|portal|dashboard|tenant|env(?:ironment)?)(?:\s+#?\d{3,})?|(?:form|ticket|account|workspace|org|project|workflow|board|table|funnel)\s+#?\d{3,}|workspace\s+access)\b/i;
const EXPLAINED_RESOURCE_RE = /\b(?:is\s+(?:a|an|the|our|[a-z0-9_-]+'s)\s+[a-z][a-z0-9 -]{4,}|inbound\s+(?:booking|demo|lead|signup|routing)|lead[- ]routing|demo[- ]booking|booking[- ]to[- ]crm\s+form|crm\s+form|marketing\s+form|billing\s+portal|which\s+(?:handles|tracks|owns|routes|stores|captures|connects))\b|\([^)]{12,120}\)/i;

export function hasOpaqueReferenceWithoutExplanation({ decision = "", blocked = "", goal = "", assignment = "", options = [] } = {}) {
  const askText = [
    String(decision ?? ""),
    String(blocked ?? ""),
    ...(Array.isArray(options) ? options.map((o) => `${o?.label ?? ""} ${o?.consequence ?? ""}`) : [])
  ].join(" ");
  if (!OPAQUE_RESOURCE_ASK_RE.test(askText)) return false;
  const fullText = [askText, String(goal ?? ""), String(assignment ?? "")].join(" ");
  return !EXPLAINED_RESOURCE_RE.test(fullText);
}

const PART_LABELS = {
  goal: "your original goal",
  assignment: "what you assigned the agent",
  progress: "what was verified or changed",
  blocked: "why the agent can't proceed alone",
  decision: "the options for this decision",
  plain_context: "plain-English explanation of any referenced tool, form, workspace, or ID (what it is, who/what needs access or action, why it serves the goal, and which agent is asking)"
};

// Whole sentences that fit the budget, in order; "" when not even the first
// does. A sentence is never cut: the caller says the part is long instead.
function shortenAtSentence(text, budget) {
  let out = "";
  for (const sentence of splitSentences(text)) {
    const next = out ? `${out} ${sentence}` : sentence;
    if (next.length > budget) break;
    out = next;
  }
  return out;
}

const LONG_PART = "(long; open the source to read it)";

// Shares a character budget between parts, in priority order. A part that
// fits its share is kept whole and its unused room passes to the others.
function shortenParts(parts, budget) {
  const shares = parts.reduce((sum, part) => sum + (part.text ? part.share : 0), 0) || 1;
  const allot = parts.map((part) => (part.text ? Math.floor((budget * part.share) / shares) : 0));
  const out = parts.map(() => null);
  let spare = 0;
  parts.forEach((part, i) => {
    if (!part.text || part.text.length > allot[i]) return;
    out[i] = part.text;
    spare += allot[i] - part.text.length;
  });
  parts.forEach((part, i) => {
    if (out[i] !== null) return;
    if (!part.text) { out[i] = ""; return; }
    const cap = allot[i] + spare;
    out[i] = shortenAtSentence(part.text, cap) || (LONG_PART.length <= cap ? LONG_PART : "");
    spare = cap - out[i].length;
  });
  return out;
}

function isCompiledDecisionPayload(value) {
  return Boolean(
    value
    && typeof value === "object"
    && (value.version === 3 || typeof value.situation === "string")
    && typeof value.ask === "string"
  );
}

function renderCompiledProse(cd, { markdown = false } = {}) {
  if (!cd || typeof cd !== "object") return "";
  if (cd.status === "enriching" || cd.status === "auto_handled") return "";
  const b = (s) => (markdown ? `**${s}**` : s);
  const lines = [];
  if (cd.goal) lines.push(`1. ${b("Goal:")} ${cd.goal}`);
  if (cd.situation) lines.push(`2. ${b("Situation:")} ${cd.situation}`);
  if (cd.blocker) lines.push(`3. ${b("Blocker:")} ${cd.blocker}`);
  if (cd.pr) {
    const prHead = [
      cd.pr.title ? `${cd.pr.ref}: ${cd.pr.title}` : cd.pr.ref,
      cd.pr.state,
      cd.pr.ciState ? `CI ${cd.pr.ciState}` : null
    ].filter(Boolean).join(" · ");
    const prLink = cd.pr.url ? (markdown ? `[${prHead}](${cd.pr.url})` : `${prHead} (${cd.pr.url})`) : prHead;
    lines.push(`${b("PR:")} ${prLink}${cd.pr.userStory ? ` — ${cd.pr.userStory}` : ""}`);
  }
  const opts = (Array.isArray(cd.options) ? cd.options : [])
    .map((o) => {
      const detail = [o.summary, o.tradeoffs ? `Tradeoffs: ${o.tradeoffs}` : null, o.consequence && o.consequence !== o.summary ? `Effect: ${o.consequence}` : null, o.after && o.after !== o.consequence ? `After: ${o.after}` : null, o.undo ? `Undo: ${o.undo}` : null].filter(Boolean).join("; ");
      return `${o.label}${detail ? ` (${detail})` : ""}`;
    })
    .join("; ");
  const rec = cd.recommendation?.label
    ? `Recommendation: ${cd.recommendation.label}${cd.recommendation.rationale ? ` — ${cd.recommendation.rationale}` : ""}`
    : (cd.recommendation?.rationale ? `Recommendation: ${cd.recommendation.rationale}` : null);
  const askParts = [cd.ask, opts ? `Options: ${opts}.` : null, rec].filter(Boolean).join(" ");
  if (askParts) lines.push(`4. ${b("Decision now:")} ${askParts}`);
  for (const m of Array.isArray(cd.media) ? cd.media : []) {
    if (!m?.url) continue;
    const label = m.label || "Attachment";
    const target = m.previewUrl || m.tailscaleUrl || m.url;
    if (m.mediaType === "video") {
      lines.push(markdown ? `[Watch video](${target}) (${label})` : `Watch video (${label}): ${target}`);
    } else if (m.mediaType === "html") {
      lines.push(markdown ? `[Open HTML preview](${target}) (${label})` : `Open HTML preview (${label}): ${target}`);
    } else {
      lines.push(markdown ? `![${label}](${m.url})` : `${label}: ${target}`);
    }
  }
  if (Array.isArray(cd.links) && cd.links.length > 0) {
    lines.push(markdown
      ? `Sources: ${cd.links.map((s) => `[${s.label}](${s.url})`).join(" · ")}`
      : `Sources: ${cd.links.map((s) => `${s.label} ${s.url}`).join(" · ")}`);
  }
  return lines.join("\n");
}

// Plain-English rendering. `markdown` adds bold labels and links; the plain
// form is for outreach summaries and phone pushes.
export function renderDecisionContext(ctx, { markdown = false, compact = false, maxChars = null, preserveDecision = false, compiled = false, unified = false, checkin = false } = {}) {
  if (!ctx) return "";
  const compiledDecision = isCompiledDecisionPayload(ctx)
    ? ctx
    : (isCompiledDecisionPayload(ctx.compiledDecision) ? ctx.compiledDecision : null);
  if (compiledDecision) {
    return renderCompiledProse(compiledDecision, { markdown });
  }
  const useCleanSituation = compiled === true || unified === true || checkin === true;
  const b = (s) => (markdown ? `**${s}**` : s);
  const name = ctx.itemName ?? "";
  // A title that already ends its sentence ("…re…") takes no second mark.
  const nameLead = name ? `${name}${/[.!?…]$/.test(name) ? "" : "."} ` : "";
  const labels = {
    goal: `1. ${b("Goal:")} ${nameLead}`,
    assignment: `2. ${b("You asked the agent to:")} `,
    status: `3. ${b(useCleanSituation ? "Situation:" : "Where it stands:")} `
  };
  // Only what is known is shown: an empty part is left out rather than
  // filled with "not recoverable" boilerplate (ctx.missing still records it).
  const headLines = (texts, { nameLine = true } = {}) => [
    texts.goal || (nameLine && name) ? `${labels.goal}${texts.goal}`.trimEnd() : null,
    texts.assignment ? `${labels.assignment}${texts.assignment}` : null,
    texts.status ? `${labels.status}${texts.status}` : null
  ].filter(Boolean);
  // A goal that only repeats the item's name is the name printed twice.
  const goal = ctx.goal && !(name && similar(ctx.goal, name)) ? ctx.goal : "";
  const assignment = ctx.assignment && !similar(ctx.assignment, ctx.goal ?? "") ? ctx.assignment : "";
  const status = ctx.status ?? "";

  const tailLines = [];
  const optText = (o) => `${o.label}${o.consequence ? ` (${o.consequence.replace(/\.$/, "")})` : ""}`;
  const opts = ctx.groups?.length
    ? ctx.groups.map((g, i) => `(${i + 1}) ${g.label}: ${g.options.map(optText).join(" or ")}`).join(" ")
    : ctx.options.map(optText).join("; ");
  const rec = ctx.recommendation ? (/^recommend/i.test(ctx.recommendation) ? ctx.recommendation : `Recommendation: ${ctx.recommendation}`) : null;
  // Tradeoffs are shown when the source states them, and said to be missing
  // otherwise, never invented. Only options the agent itself wrote are the
  // agent's omission.
  const noTradeoffs = ctx.options.length > 0 && !ctx.options.some((o) => o.consequence);
  const tradeoffs = noTradeoffs ? (ctx.optionsSource === "agent" ? "Tradeoffs: not stated by the agent." : "Tradeoffs: not stated.") : null;
  const four = [ctx.decision, opts ? `Options: ${opts.replace(/\.$/, "")}.` : null, tradeoffs, rec].filter(Boolean).join(" ");
  if (four) tailLines.push(`4. ${b("Decision now:")} ${four}`);
  if (ctx.sources.length) {
    tailLines.push(markdown
      ? `Sources: ${ctx.sources.map((s) => `[${s.label}](${s.url})`).join(" · ")}`
      : `Sources: ${ctx.sources.map((s) => `${s.label} ${s.url}`).join(" · ")}`);
  }
  if (useCleanSituation) {
    return [...headLines({ goal, assignment, status }), ...tailLines].join("\n");
  }
  // A long "Where it stands" keeps its leading whole sentences: one cut in
  // the middle reads as a broken message.
  const compactStatus = !compact || status.length <= 220
    ? status
    : shortenAtSentence(status, 220) || splitSentences(status)[0] || status;
  const full = [...headLines({ goal, assignment, status: compactStatus }), ...tailLines].join("\n");
  if (!(Number.isFinite(maxChars) && maxChars > 0) || full.length <= maxChars) return full;

  // Over budget: the decision, options and recommendation (part 4) always
  // fit, because they are what the owner acts on. Parts 1-3 share what is
  // left, each on its own line and ending on a whole sentence. "Where it
  // stands" gets half and is the last line given up.
  const tail = tailLines.join("\n");
  const room = maxChars - tail.length - (tail ? 1 : 0);
  for (const kept of [["status", "goal", "assignment"], ["status", "goal"], ["status"]]) {
    const nameLine = kept.includes("goal");
    const want = { goal: nameLine ? goal : "", assignment: kept.includes("assignment") ? assignment : "", status };
    const shown = Object.keys(labels).filter((key) => want[key] || (key === "goal" && nameLine && name));
    if (!shown.length) break;
    const budget = room - shown.reduce((sum, key) => sum + labels[key].length, 0) - (shown.length - 1);
    if (budget < 0) continue;
    const [shortStatus, shortGoal, shortAssignment] = shortenParts([
      { text: want.status, share: 2 }, { text: want.goal, share: 1 }, { text: want.assignment, share: 1 }
    ], budget);
    if ((want.status && !shortStatus) || (want.assignment && !shortAssignment)) continue;
    return [...headLines({ goal: shortGoal, assignment: shortAssignment, status: shortStatus }, { nameLine }), ...tailLines].join("\n");
  }
  // The decision and its options must never be cut: a caller that needs
  // them whole gets null and shows the decision in full or defers it.
  return preserveDecision ? null : clampText(tail, maxChars);
}

// Text for compact copies (outreach, glasses, phone feeds): the four parts
// when the goal or assignment was recovered; otherwise the ask's own words,
// rather than a page of "not recoverable" lines. Gaps stay on the card.
export function decisionSummary(ctx, fallbackText, { maxChars = 1400 } = {}) {
  if (ctx && (ctx.goal || ctx.assignment)) return renderDecisionContext(ctx, { maxChars });
  return clampText(stripInternalIds(fallbackText ?? ""), maxChars);
}

// The message sent to the owning agent when an ask is missing context. It asks
// for facts the agent already has, in a block the Supervisor can parse, and
// says plainly that nothing is approved by this message.
export function buildContextRequestMessage(ctx, { ownerName = null } = {}) {
  const owner = String(ownerName ?? "").trim() || "the owner";
  const ownerPossessive = owner === "the owner" ? "the owner's" : `${owner}'s`;
  const needed = ctx.missing.map((part) => `- ${PART_LABELS[part]}`).join("\n");
  return [
    `${SUPERVISOR_PREFIX} Before your question goes to ${owner}, it needs context so ${owner} can decide without opening this chat.`,
    `Missing:\n${needed}`,
    "Reply with only facts from this chat and your own verification, in this exact block (no new work, no new question):",
    `${AGENT_CONTEXT_MARKER}`,
    `Goal: <${ownerPossessive} original goal, and what this project/item is>`,
    `Assigned: <what ${owner} asked you to do>`,
    "Verified: <what you verified or tried>",
    "Changed: <what changed>",
    "Blocked: <what is blocked and why you cannot proceed alone — explain any tool, form number, workspace, or account ID in plain English: '<X> is <what it is>; we need <access/action> for <who/what> because <goal> on <this agent/project>'>",
    `Decision: <the exact decision ${owner} needs to make, self-contained in plain English with zero unexplained IDs or jargon>`,
    "Options:",
    "- <option> — <consequence>",
    "Recommendation: <your recommendation and why>",
    `Then end your reply with a line "Original question:" followed by your original question and its options unchanged, so it stays open for ${owner}.`,
    `This is not an approval of anything pending. Keep waiting for ${ownerPossessive} answer.`
  ].join("\n");
}

// Whether a new ask should stay out of the owner's view while its owning agent
// fills in the gaps. Already-surfaced asks are never pulled back: they are
// reworked in place instead.
export function shouldHoldForContext(question, ctx, nowMs = Date.now()) {
  if (!ctx || ctx.askType !== "decision" || ctx.complete) return false;
  if (question?.outreachId || question?.pushedAt || ["asap", "high"].includes(question?.meta?.projectPriority)) return false;
  if (question?.kind === "agent-card" || question?.kind === "prompt" || question?.meta?.paseoPermissionId) {
    return false;
  }
  // Direct owner walls (access/blocker/deploy walls) may trigger non-blocking
  // plain-English context enrichment, but must never be hidden from Needs You.
  const isDirectWall = question?.meta?.wall === "true"
    || question?.meta?.wall === true
    || question?.meta?.ownerBlocker === true
    || question?.meta?.ownerBlocker === "true";
  if (isDirectWall && String(question?.body ?? "").trim()) return false;
  const req = question?.contextRequest;
  if (!req?.at || req.sent !== true) return false;
  const at = Date.parse(req.at);
  return Number.isFinite(at) && nowMs - at < CONTEXT_REQUEST_WAIT_MS;
}

// Derives context for a stored question from its persisted snapshot, for
// callers that do not have a live card (notifications, check-ins).
// The name of a grouped question: how many sessions and which, never one
// member standing in for the whole group.
export function groupItemName(question, lookup = () => null) {
  const keys = Array.isArray(question?.threadKeys) ? question.threadKeys : [];
  if (!keys.length) return null;
  const titles = keys.map((k) => prose(lookup(k)?.title, 40)).filter(Boolean);
  const head = `${keys.length} session${keys.length === 1 ? "" : "s"}`;
  return clampText(titles.length ? `${head}: ${titles.slice(0, 3).join(", ")}${keys.length > 3 ? ", …" : ""}` : head, 120);
}

export function decisionContextFromQuestion(question, { activeGoal = null, thread = null, recommendation = null, now = Date.now(), itemName = null } = {}) {
  const origin = decisionSource(question, thread);
  const snap = question?.contextSnapshot && typeof question.contextSnapshot === "object" ? question.contextSnapshot : {};
  const conflict = conflictsWithDecisionSource(question, question?.prRef ?? snap.pr?.ref, origin);
  if (conflict) {
    question = withoutConflictingPr(question, origin);
    activeGoal = null;
    recommendation = null;
  }
  const pr = !conflict && snap.pr && typeof snap.pr === "object" && (!question?.prRef || question.prRef === snap.pr.ref) ? snap.pr : null;
  const messages = Array.isArray(thread?.meta?.conversation) && thread.meta.conversation.length
    ? thread.meta.conversation.slice(-6)
    : (Array.isArray(snap.recentMessages) && snap.recentMessages.length
        ? snap.recentMessages
        : (snap.lastUserText ? [{ role: "user", text: snap.lastUserText }] : []));
  const transcript = decisionTranscript(question, thread, origin, messages);
  const openChat = question?.openChat?.url ? question.openChat : null;
  const perm = thread?.meta?.pendingPermission;
  const permCmd = perm?.input?.command ?? perm?.command ?? null;
  const grouped = !question?.threadKey && Array.isArray(question?.threadKeys) && question.threadKeys.length > 0;
  return buildDecisionContext({
    question,
    itemName: itemName ?? (grouped ? groupItemName(question) : null),
    project: question?.project ?? null,
    sessionTitle: thread?.title ?? snap.threadTitle ?? snap.workspace ?? null,
    prMeta: pr ? { ...pr, rawBody: pr.bodySummary, failingChecks: pr.failingChecks ?? [] } : (question?.prRef ? { ref: question.prRef } : null),
    recentMessages: transcript.messages,
    agentSummary: transcript.summary,
    contextSupplement: transcript.supplement,
    activeGoal,
    openChat,
    recommendation,
    reviewBrief: (question?.reviewedAt || question?.reviewBrief?.deterministic === true) ? question.reviewBrief : null,
    permission: permCmd ? { command: String(permCmd) } : null,
    contextRequest: question?.contextRequest ?? null,
    now
  });
}
