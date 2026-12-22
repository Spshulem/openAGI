// A finished turn is not evidence that its goal is finished. Use the
// current turn, never a previous ask or a PR shared with another session.
import { asksOwner, blockedOnSection } from "./classify.js";
import { clampText, parsePaseoThreadKey, parsePrRef, prUrlForRef, redactSecrets } from "./contracts.js";

export const DEVICE_RETRY = "Done, retry";
export const DEVICE_MESSAGE = "I completed the device step. Check the device connection again and retry the blocked verification. Report the result. This is not approval to merge, deploy or release.";

const receipt = /^(?:(?:everything|task|session|work|sweep|turn|all)\s+)?(?:done|finished|complete[d]?|got it|ok|success)(?: successfully| cleanly)?[.!;,\s]*(?:(?:no (?:further )?action|nothing)(?: is)? (?:needed|required|waits on you)[.!\s]*)?$/i;
const sweep = /\bsweep\s+g\d+\b/i;
const waiting = /^(?:blocked|waiting|needs-human|infra-blocked|stalled|local-verify|stopped)(?:[-_ ]|$)/i;
const PR_GATE_REASON_RE = /\b(?:full run|ci red|ci running|merge conflicts?|branch behind|review required|verification[- ]certificate|missing check|no ci on head)\b/i;
const SIGN_IN_CODE_WAIT_RE = /\b(?:aws|sso|sign[- ]?in\s+code|fresh\s+code|at\s+your\s+mac|approve\s+as|load\s+a\s+fresh\s+code|generate\s+a\s+(?:new|fresh|fourth|\w+)\s+(?:code|sign[- ]?in))\b/i;

function stripLeadingFragment(raw) {
  const s = String(raw ?? "").trim();
  if (!/^(?:\u2026|\.{3})/.test(s)) return s;
  const body = s.replace(/^(?:\u2026|\.{3})\s*/, "");
  // If the leading fragment starts mid-word or lowercase, advance to the next
  // sentence or paragraph boundary when one exists.
  const para = body.indexOf("\n\n");
  if (para >= 0 && para + 2 < body.length) return body.slice(para + 2).trim();
  const sent = /[.!?]\s+(?=[A-Z0-9*"'`(])/.exec(body);
  if (sent && sent.index + sent[0].length < body.length) {
    return body.slice(sent.index + sent[0].length).trim();
  }
  return body.trim();
}

function clampSentences(raw, max) {
  const cleaned = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned || !max || cleaned.length <= max) return cleaned;
  const slice = cleaned.slice(0, max - 1);
  const minSentencePos = Math.floor(max * 0.4);
  let bestEnd = -1;
  const endRe = /[.!?](?=\s|$)/g;
  let m;
  while ((m = endRe.exec(slice)) !== null) {
    if (m.index + 1 >= minSentencePos) bestEnd = m.index + 1;
  }
  if (bestEnd > 0) return slice.slice(0, bestEnd).trim();
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(max * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\-–—\s]+$/, "")}…`;
}

export function latestTurn(source) {
  const newerPreview = Date.parse(source?.lastAgentFullAt) < Date.parse(source?.lastAgentAt);
  return (!newerPreview && source?.lastAgentFull) || source?.lastAgentText || "";
}

export function deviceStep(text) {
  if (!/wireless debugging|phone|device|fold|tablet/i.test(text)) return null;
  const sentences = text.split(/(?<=[.!?])\s+|\n+/);
  const instruction = sentences.findLast(s => /\bwireless debugging\b/i.test(s)
    && /\b(?:re-?enable|needs? (?:wireless debugging )?re-?enabled|enable|turn (?:it )?on|toggle|switch on|off|disabled|needs? to be (?:re-?)?enabled)\b/i.test(s)
    && !/\b(?:already|now enabled|no longer|do not|don't|was re-enabled)\b/i.test(s));
  if (!instruction) {
    const physical = sentences.findLast(s => /\b(?:please|you (?:must|need to)|owner (?:step|action):)\s*(?:reconnect|connect|unlock|plug in|pair)\b.*\b(?:phone|device|fold|tablet|iphone)\b/i.test(s));
    return physical ? clampText(redactSecrets(physical), 200) : null;
  }
  const device = /\bfold\b/i.test(text) ? "the Fold" : "the Android device";
  return "On " + device + ", open Developer options and turn Wireless debugging on. Then tap Done, retry.";
}

function prVerdict(pr) {
  const state = ["MERGED", "CLOSED"].includes(pr?.state) ? pr.state.toLowerCase() : null;
  const ci = { SUCCESS: "CI passed", FAILURE: "CI failed", ERROR: "CI failed", PENDING: "CI pending",
    IN_PROGRESS: "CI running", QUEUED: "CI queued" }[pr?.ci?.state ?? pr?.ciState];
  return [state, ci].filter(Boolean).join(" · ");
}

export function sessionOutcome(question, { thread, row, pr, goal, classified, verified = false } = {}) {
  const source = thread ?? row;
  const title = String(source?.title || question.contextSnapshot?.threadTitle || question.title || "")
    .replace(/^finished:\s*|:?\s+finished[.!]?$/gi, "").trim();
  const headline = clampText(redactSecrets(goal?.goal || title || "Session update"), 140);
  const rawText = redactSecrets(String(latestTurn(source) || latestTurn(row) || question.originalMessage || question.body || ""))
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "").replace(/\*\*/g, "").trim();
  const text = stripLeadingFragment(rawText);
  const states = [classified?.state, thread?.agentStatus, thread?.state, row?.agentStatus, row?.state, goal?.state];
  if (states.includes("running") || Date.parse(source?.lastUserAt) > Date.parse(source?.lastAgentAt)) return null;

  const step = deviceStep(text);
  const section = blockedOnSection(text);
  const lines = text.split(/(?<=[.!?])\s+|\n+/).map(s => s.trim()).filter(Boolean);
  const ask = classified?.ask?.text || section?.owner?.at(-1)?.text || lines.findLast(line => asksOwner(line));
  const owner = Boolean(step || ask || verified || source?.meta?.blockedOnOwner || states.includes("needs-human") || states.includes("blocked_on_owner"));
  const blocked = owner || states.some(state => waiting.test(state)) || section?.items?.length
    || /\b(?:still blocked|blocked (?:on|by)|blocked:|waiting (?:on|for))\s/i.test(text);
  const candidate = question.prRef || pr?.ref;
  const ref = parsePrRef(candidate) ? candidate : null;
  const verdict = prVerdict(pr);
  const detail = lines.filter(line => !receipt.test(line) && !/^\s*(?:sweep g\d+.*finished|no action needed)[.!]*$/i.test(line));
  const blocker = detail.findLast(line => /\b(?:blocked|waiting|missing|not (?:in|listed|visible)|cannot|can't|won't|unable|expired|without (?:production|prod) access)\b/i.test(line));
  const result = clampSentences(detail.filter(line => line !== ask && !deviceStep(line)).join(" "), 300);
  if (blocked) {
    const ciPassing = ["SUCCESS"].includes(pr?.ci?.state ?? pr?.ciState);
    const rawReason = String(classified?.reason ?? "").trim();
    const usableReason = rawReason && !(PR_GATE_REASON_RE.test(rawReason) && (ask || blocker || detail.length > 0 || (ciPassing && /missing|red|fail/i.test(rawReason))))
      ? rawReason
      : null;
    const isSignInCodeWait = owner && !step && SIGN_IN_CODE_WAIT_RE.test(text);
    const decision = step || ask || blocker || usableReason || source?.reason || result || "Check the session for the outstanding step.";
    const fact = clampSentences(blocker || (isSignInCodeWait ? "Needs a fresh sign-in code when you're at your Mac." : null) || decision, 260);
    const recommendation = step
      || (isSignInCodeWait ? "Tell the agent when you're at your Mac so it can generate a fresh sign-in code." : null)
      || (owner ? (ask ? `Reply to answer: ${clampSentences(ask, 180)}` : "Open the thread to respond with what the agent needs.") : "Check progress in the session.");
    const options = step ? [DEVICE_RETRY]
      : isSignInCodeWait ? ["I'm at my Mac — send fresh code", "Wait until later"]
      : owner ? ["Answer question"]
      : [];
    const primary = step ? { op: "answer", label: DEVICE_RETRY, value: DEVICE_RETRY }
      : isSignInCodeWait ? { op: "answer", label: "I'm at my Mac — send fresh code", value: "I'm at my Mac — send fresh code" }
      : { op: "open_chat", label: owner ? "Reply in chat" : "Open Chat", value: "open thread" };
    return { kind: owner ? "blocker" : "waiting", headline, owner, device: Boolean(step),
      summary: clampSentences([result, verdict].filter(Boolean).join(" · ") || decision, 360),
      fact, decision: clampSentences(decision, 320), recommendation,
      options,
      primary };
  }

  // An acknowledgement by itself is not an outcome. A PR with a verified
  // verdict is useful even when the final agent message is just "Done".
  if ((!result || receipt.test(text)) && !(ref && verdict)) return null;
  if (!ref && (!parsePaseoThreadKey(question.threadKey) || source?.archived)) return null;
  const summary = [result, ref, verdict].filter(Boolean).join(" · ");
  return { kind: "completed", owner: false, headline, summary, fact: summary,
    sweep: sweep.test(title) || sweep.test(question.title ?? ""),
    decision: "No owner action required.", recommendation: ref ? "Open the pull request to review the result." : "Archive the finished chat in Paseo.",
    options: [], primary: ref ? { op: "open_pr", label: "Open PR", value: prUrlForRef(ref) }
      : { op: "archive_session", label: "Archive Chat…", value: "archive_session", destructive: true } };
}

// The same projection drives native question rows and the card deck. Do
// not let the generic option aligner turn a historic "Got it" into a button.
export function applyOutcome(card, outcome) {
  const { kind, owner, headline, summary, fact, decision, recommendation, primary, options } = outcome;
  return {
    ...card, kind, kindLabel: owner ? "Needs you" : kind === "waiting" ? "Waiting" : "Result",
    headline, decisionHeadline: headline, decisionFact: fact, summary, recommendation,
    needsYou: owner, ownerBlocker: owner, askType: owner ? "decision" : "fyi",
    brief: { context: headline, currentState: summary, decision },
    decisionView: null, decisionAction: primary, primaryAction: primary,
    decisionContext: null, questionItems: undefined, questionItemsSummary: undefined,
    extraActions: kind === "completed" && primary.op !== "archive_session" ? card.extraActions : [],
    secondaryAction: { op: "dismiss", label: "Dismiss", value: "dismiss", destructive: false },
    options, suggestedReplies: [], canReply: Boolean(card.threadKey),
    ...(outcome.sweep ? { sweepResult: true } : {})
  };
}

// Keep the first real question ID for routing. Archive closes only these
// notices, never archives a session or dispatches to the entire group.
export function groupSweepResults(cards) {
  const sweeps = cards.filter(c => c.sweepResult && c.kind === "completed" && !c.needsYou);
  if (sweeps.length < 2) return cards;
  const first = sweeps[0];
  const lines = sweeps.map(c => {
    const label = c.prRef || c.headline;
    const verdict = c.summary.replace(" · " + label, "").replace(label + " · ", "").replace(/^PR #\d+:\s*/i, "").replace(/^\s*·\s*|\s*·\s*$/g, "").replace(/\s*·\s*·\s*/g, " · ");
    const link = c.prRef ? "[" + label + "](" + prUrlForRef(c.prRef) + ")" : label;
    return "- " + link + " — " + verdict.replace(/\. · /g, " · ");
  });
  const headline = "Sweep results · " + sweeps.length + " sessions";
  const summary = lines.join("\n");
  const archive = { op: "dismiss", label: "Archive summary", value: "dismiss" };
  const digest = { ...first, headline, decisionHeadline: headline, summary, decisionFact: null,
    brief: { currentState: summary, decision: "No owner action required." },
    recommendation: "Review the results, then archive the summary.",
    threadKey: null, threadKeys: [], sessionTitle: null, decisionSource: null, labels: [], timeline: [],
    collapsedQuestionIds: sweeps.map(c => c.questionId), prRef: null, prUrl: null, prNumber: null,
    prContext: null, ciState: null, headSha: null, mergeState: null, openChat: null, canReply: false,
    primaryAction: archive, decisionAction: archive, secondaryAction: null, extraActions: [],
    agentSummary: null, originalMessage: null, recentMessages: [], resources: [] };
  return cards.flatMap(c => c === first ? [digest] : sweeps.includes(c) ? [] : [c]);
}
