// A finished turn is not evidence that its goal is finished. Use the
// current turn, never a previous ask or a PR shared with another session.
import { asksOwner, blockedOnSection } from "./classify.js";
import { clampText, parsePaseoThreadKey, parsePrRef, prUrlForRef, redactSecrets } from "./contracts.js";

export const DEVICE_RETRY = "Done, retry";
export const DEVICE_MESSAGE = "I completed the device step. Check the device connection again and retry the blocked verification. Report the result. This is not approval to merge, deploy or release.";

const receipt = /^(?:(?:everything|task|session|work|sweep|turn|all)\s+)?(?:done|finished|complete[d]?|got it|ok|success)(?: successfully| cleanly)?[.!;,\s]*(?:(?:no (?:further )?action|nothing)(?: is)? (?:needed|required|waits on you)[.!\s]*)?$/i;
const sweep = /\bsweep\s+g\d+\b/i;
const waiting = /^(?:blocked|waiting|needs-human|infra-blocked|stalled|local-verify|stopped)(?:[-_ ]|$)/i;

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
  const text = redactSecrets(String(latestTurn(source) || latestTurn(row) || question.originalMessage || question.body || ""))
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "").replace(/\*\*/g, "").trim();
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
  const blocker = detail.findLast(line => /\b(?:blocked|waiting|missing|not (?:in|listed|visible)|cannot|unable)\b/i.test(line));
  const result = clampText(detail.filter(line => line !== ask && !deviceStep(line)).join(" "), 180);
  if (blocked) {
    const decision = step || ask || blocker || classified?.reason || source?.reason || result || "Check the session for the outstanding step.";
    const fact = clampText(blocker || decision, 240);
    return { kind: owner ? "blocker" : "waiting", headline, owner, device: Boolean(step),
      summary: clampText([result, verdict].filter(Boolean).join(" · ") || decision, 320),
      fact, decision: clampText(decision, 320), recommendation: step || (owner ? "Reply to the session with your decision." : "Check progress in the session."),
      options: step ? [DEVICE_RETRY] : owner ? ["Answer question"] : [],
      primary: step ? { op: "answer", label: DEVICE_RETRY, value: DEVICE_RETRY }
        : { op: "open_chat", label: owner ? "Reply in chat" : "Open Chat", value: "open thread" } };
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
