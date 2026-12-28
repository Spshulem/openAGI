// @deprecated Legacy deterministic outcome parser retained only for backward-compatible
// direct unit test imports (`test/fleet-decision-v2.test.js`). Production code in
// `src/fleet/cards.js` and `src/fleet/supervisor.js` MUST NOT call `sessionOutcome()`
// or `applyOutcome()`; all open user-facing cards compile via `src/fleet/decision-compiler.js`
// (`CompiledDecision` v3).
//
// A finished turn is not evidence that its goal is finished. Use the
// current turn, never a previous ask or a PR shared with another session.
import { asksOwner, blockedOnSection } from "./classify.js";
import { clampText, parsePaseoThreadKey, parsePrRef, prUrlForRef, redactSecrets } from "./contracts.js";
import { classifyOptionEffects, computeOptionUndo } from "./decision-view.js";

export const DEVICE_RETRY = "Done, retry";
export const DEVICE_MESSAGE = "I completed the device step. Check the device connection again and retry the blocked verification. Report the result. This is not approval to merge, deploy or release.";

const receipt = /^(?:(?:everything|task|session|work|sweep|turn|all)\s+)?(?:done|finished|complete[d]?|got it|ok|success)(?: successfully| cleanly)?[.!;,\s]*(?:(?:no (?:further )?action|nothing)(?: is)? (?:needed|required|waits on you)[.!\s]*)?$/i;
const sweep = /\bsweep\s+g\d+\b/i;
const waiting = /^(?:blocked|waiting|needs-human|infra-blocked|stalled|local-verify|stopped)(?:[-_ ]|$)/i;
const PR_GATE_REASON_RE = /\b(?:full run|ci red|ci running|merge conflicts?|branch behind|review required|verification[- ]certificate|missing check|no ci on head)\b/i;
const SIGN_IN_CODE_WAIT_RE = /\b(?:aws|sso|sign[- ]?in\s+code|fresh\s+code|at\s+your\s+mac|approve\s+as|load\s+a\s+fresh\s+code|generate\s+a\s+(?:new|fresh|fourth|\w+)\s+(?:code|sign[- ]?in))\b/i;
const CHARTER_PREAMBLE_RE = /^(?:own|you are|this is an intentional|continue owning|act as)\b/i;
const OWNER_DECISION_LINE_RE = /\b(?:next owner decision|owner decision is|ready for (?:\w+['’]s )?(?:review|script\/board lock|lock|approval|sign[- ]?off)|still needs? [^.!?\n]{3,140}\b(?:approval|decision|confirmation|sign[- ]?off))\b/i;
const APPROVAL_DECISION_RE = /\b(?:lock|approve|confirm|go ahead|sign[- ]?off)\b/i;

function cleanMarkdownTables(raw) {
  const lines = String(raw ?? "").split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    // Skip table separator rows (|---|---|).
    if (/^\|?[\s:]*-{2,}[\s:|-]*\|?$/.test(trimmed)) continue;
    // Detect pipe-delimited table rows.
    if (/^\|.*\|$/.test(trimmed)) {
      const cells = trimmed.slice(1, -1).split("|").map((c) => c.trim()).filter(Boolean);
      if (!cells.length) continue;
      // Skip header row immediately followed by a separator row.
      const nextTrimmed = (lines[i + 1] ?? "").trim();
      if (/^\|?[\s:]*-{2,}[\s:|-]*\|?$/.test(nextTrimmed)) continue;
      // Convert data rows cleanly to "Key: value · value".
      if (cells.length >= 2) {
        out.push(`${cells[0]}: ${cells.slice(1).join(" · ")}`);
      } else {
        out.push(cells[0]);
      }
      continue;
    }
    out.push(lines[i]);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function chooseHeadline(goal, title) {
  const cleanGoal = String(goal?.goal ?? "").replace(/\s+/g, " ").trim();
  const cleanTitle = String(title ?? "").replace(/\s+/g, " ").trim();
  const isConciseGoal = cleanGoal.length > 0
    && cleanGoal.length <= 90
    && !CHARTER_PREAMBLE_RE.test(cleanGoal)
    && !/\.\s+[A-Z]/.test(cleanGoal);
  const opaqueTitle = !cleanTitle || /^(?:paseo chat|session update|untitled|new chat)$/i.test(cleanTitle);
  const chosen = (isConciseGoal || opaqueTitle) ? (cleanGoal || cleanTitle) : (cleanTitle || cleanGoal);
  return clampText(redactSecrets(chosen || "Session update"), 140);
}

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

export function sessionOutcome(question, { thread, row, pr, goal, classified, verified = false, now = Date.now() } = {}) {
  const source = thread ?? row;
  const title = String(source?.title || question.contextSnapshot?.threadTitle || question.title || "")
    .replace(/^finished:\s*|:?\s+finished[.!]?$/gi, "").trim();
  const headline = chooseHeadline(goal, title);
  const rawText = redactSecrets(String(latestTurn(source) || latestTurn(row) || question.originalMessage || question.body || ""))
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "").replace(/\*\*/g, "").trim();
  const text = cleanMarkdownTables(stripLeadingFragment(rawText));
  const states = [classified?.state, thread?.agentStatus, thread?.state, row?.agentStatus, row?.state, goal?.state];
  if (states.includes("running") || Date.parse(source?.lastUserAt) > Date.parse(source?.lastAgentAt)) return null;

  const step = deviceStep(text);
  const section = blockedOnSection(text);
  const lines = text.split(/(?<=[.!?])\s+|\n+/).map(s => s.trim()).filter(Boolean);
  const explicitDecisionLine = lines.findLast(line => OWNER_DECISION_LINE_RE.test(line));
  const ask = classified?.ask?.text || section?.owner?.at(-1)?.text || lines.findLast(line => asksOwner(line)) || explicitDecisionLine;
  const owner = Boolean(step || ask || verified || source?.meta?.blockedOnOwner || states.includes("needs-human") || states.includes("blocked_on_owner"));
  const prClosedOrMerged = ["MERGED", "CLOSED"].includes(pr?.state);
  const prRefNum = pr?.ref ? /#(\d+)$/.exec(String(pr.ref))?.[1] : null;
  const askPrNums = ask ? [...String(ask).matchAll(/(?:\bPR\s*|#)(\d{1,7})\b/gi)].map((m) => m[1]) : [];
  const askTargetsOtherPr = Boolean(prRefNum && askPrNums.length > 0 && !askPrNums.includes(prRefNum));
  const mergeAskOnClosedPr = prClosedOrMerged && !askTargetsOtherPr && ask
    && /^\s*(?:ready\s+to\s+merge\b[^?]*\??$|merge\s+(?:this|it|now|pr\s*#?\d+)?\s*\?$|should\s+(?:i|we)\s+merge\b)/i.test(String(ask))
    && !/\b(?:deploy|release|prod(?:uction)?|publish|after\s+merge)\b/i.test(String(ask));
  const blocked = !mergeAskOnClosedPr && (owner || states.some(state => waiting.test(state)) || section?.items?.length
    || /\b(?:still blocked|blocked (?:on|by)|blocked:|waiting (?:on|for))\s/i.test(text));
  const isSignInCodeWaitEarly = SIGN_IN_CODE_WAIT_RE.test(text);
  // Don't emit an owner-blocker card for stale or unverified non-questions with zero actionable ask.
  const agentAtMs = Date.parse(source?.lastAgentAt || question?.updatedAt || question?.createdAt || "");
  const staleNoAsk = Number.isFinite(agentAtMs) && (now - agentAtMs) > 48 * 3600_000;
  if (owner && !step && !isSignInCodeWaitEarly && !ask && !/\?/.test(text) && staleNoAsk) {
    return null;
  }
  if (owner && !step && !isSignInCodeWaitEarly && !ask && !/\?/.test(text) && !/\b(?:send|approve|authorize|permission|sign[- ]?in|passkey|captcha)\b/i.test(text) && !verified) {
    return null;
  }
  const candidate = question.prRef || pr?.ref;
  const ref = parsePrRef(candidate) ? candidate : null;
  const verdict = prVerdict(pr);
  const detail = lines.filter(line => !receipt.test(line) && !/^\s*(?:sweep g\d+.*finished|no action needed)[.!]*$/i.test(line));
  const blocker = detail.findLast(line => /\b(?:blocked|waiting|missing|not (?:in|listed|visible)|cannot|can't|won't|unable|expired|without (?:production|prod) access)\b/i.test(line));
  // Keep summary (context/status) distinct from the extracted ask/decision line when other context exists.
  const contextLines = detail.filter(line => line !== ask && !deviceStep(line));
  const result = clampSentences((contextLines.length ? contextLines : detail.filter(line => !deviceStep(line))).join(" "), 300);
  if (blocked) {
    const ciPassing = ["SUCCESS"].includes(pr?.ci?.state ?? pr?.ciState);
    const rawReason = String(classified?.reason ?? "").trim();
    const usableReason = rawReason && !(PR_GATE_REASON_RE.test(rawReason) && (ask || blocker || detail.length > 0 || (ciPassing && /missing|red|fail/i.test(rawReason))))
      ? rawReason
      : null;
    const isSignInCodeWait = owner && !step && SIGN_IN_CODE_WAIT_RE.test(text);
    const hasConcreteAsk = Boolean(ask || step);
    const isApprovalDecision = Boolean(owner && !step && !isSignInCodeWait && ask && APPROVAL_DECISION_RE.test(ask) && !/\?\s*$/.test(ask));
    const decision = step || ask || blocker || usableReason || source?.reason || result || "Check the session for the outstanding step.";
    const fact = clampSentences(blocker || (isSignInCodeWait ? "Needs a fresh sign-in code when you're at your Mac." : null) || decision, 260);
    const cleanAskClause = ask
      ? clampSentences(ask.replace(/^(?:the\s+)?next\s+owner\s+decision\s+is\s+(?:to\s+)?/i, "").replace(/[.?!]+$/, ""), 180)
      : null;
    const recommendation = step
      || (isSignInCodeWait ? "Tell the agent when you're at your Mac so it can generate a fresh sign-in code." : null)
      || (isApprovalDecision && cleanAskClause ? `${cleanAskClause[0].toUpperCase()}${cleanAskClause.slice(1)}, or reply with changes.` : null)
      || (owner ? (hasConcreteAsk && cleanAskClause ? `Reply to answer: ${cleanAskClause}` : "Open the thread for full context and reply if anything needs your input.") : "Check progress in the session.");
    const options = step ? [DEVICE_RETRY]
      : isSignInCodeWait ? ["I'm at my Mac — send fresh code", "Wait until later"]
      : isApprovalDecision ? ["Approve & proceed", "Hold / give feedback"]
      : (owner && hasConcreteAsk) ? ["Answer question"]
      : [];
    const primary = step ? { op: "answer", label: DEVICE_RETRY, value: DEVICE_RETRY }
      : isSignInCodeWait ? { op: "answer", label: "I'm at my Mac — send fresh code", value: "I'm at my Mac — send fresh code" }
      : isApprovalDecision ? { op: "answer", label: "Approve & proceed", value: "Approve & proceed" }
      : { op: "open_chat", label: (owner && hasConcreteAsk) ? "Reply in chat" : "Open Chat", value: "open thread" };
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
  // Never bury a fresh affirmative merge-ready report for a DIFFERENT open PR inside an older merged PR's completed card.
  const otherOpenPrMatch = /\b#(\d{3,7})\b([^.!?\n]{0,80})\bready\s+for\s+(?:your\s+)?merge\b([^.!?\n]{0,50})/i.exec(text);
  const otherPrAffirmative = Boolean(otherOpenPrMatch
    && !/\b(?:not|isn'?t|aren'?t|was|were|no\s+longer|never|already|merged|closed|blocked|until|before|if|whether)\b/i.test(otherOpenPrMatch[2])
    && !/\b(?:but\s+is\s+now\s+closed|now\s+closed|already\s+merged|merged|not\s+yet)\b/i.test(otherOpenPrMatch[3]));
  const refNum = ref ? /#(\d+)$/.exec(ref)?.[1] : null;
  if (prClosedOrMerged && otherPrAffirmative && otherOpenPrMatch[1] !== refNum) {
    return { kind: "blocker", owner: true, headline: `PR #${otherOpenPrMatch[1]} is ready for your merge`, device: false,
      summary: clampSentences(result || text, 360), fact: `PR #${otherOpenPrMatch[1]} is open and ready for your merge decision.`,
      decision: `Review and merge PR #${otherOpenPrMatch[1]}?`, recommendation: `Open PR #${otherOpenPrMatch[1]} to review and approve the merge.`,
      options: ["Answer question"], primary: { op: "open_chat", label: "Reply in chat", value: "open thread" } };
  }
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
  const cleanOptions = Array.isArray(options)
    ? options.filter((o) => typeof o === "string" && o.trim() && !/^(?:got it|answer question|open thread|dismiss|later)$/i.test(o.trim()))
    : [];
  // Build a fresh v2 decisionView from the verified outcome (never carrying over stale "Got it" completion text).
  const nextDecisionView = owner
    ? {
        version: 2,
        kind: outcome.device ? "hands_on" : (cleanOptions.length ? "choose" : "approve"),
        ask: decision || headline,
        today: summary || fact || null,
        heldUp: headline || null,
        goal: { title: headline || null, text: summary || null, unknown: !summary },
        status: {
          done: [],
          blocked: fact ? [fact] : [],
          unverified: [],
          prs: card?.prRef ? [{ ref: card.prRef, title: null, facts: [] }] : [],
          unknown: !fact && !card?.prRef
        },
        decision: {
          question: decision || headline,
          options: cleanOptions.map((label) => {
            const isHold = /^(?:hold|wait|later)\b/i.test(label);
            const effects = (outcome.device || isHold)
              ? []
              : classifyOptionEffects(`${label} ${decision || ""}`, "answer", false);
            const undo = outcome.device || isHold
              ? "easy"
              : (effects.length ? computeOptionUndo(effects) : null);
            const undoHow = undo === "easy"
              ? "Reply to redirect the agent"
              : (undo === "hard" && effects.includes("merge") ? "Revert the merge commit" : null);
            return {
              value: label,
              label,
              consequence: outcome.device ? "Tells the agent the device is ready so it retries verification." : null,
              after: outcome.device ? "The agent checks the device connection again and retries the blocked step." : null,
              tradeoff: null,
              undo,
              undoHow,
              notChecked: null,
              recommendedBecause: null,
              effects,
              adminBypass: false,
              recommended: false
            };
          }),
          unknown: !decision
        },
        recommendation: {
          option: null,
          label: null,
          why: recommendation || null,
          unknown: !recommendation
        },
        unknowns: [],
        evidence: Array.isArray(card?.decisionView?.evidence) ? card.decisionView.evidence : []
      }
    : null;
  return {
    ...card, kind, kindLabel: owner ? "Needs you" : kind === "waiting" ? "Waiting" : "Result",
    headline, decisionHeadline: headline, decisionFact: fact, summary, recommendation,
    needsYou: owner, ownerBlocker: owner, askType: owner ? "decision" : "fyi",
    brief: { context: headline, currentState: summary, decision },
    decisionView: nextDecisionView, decisionAction: primary, primaryAction: primary,
    decisionContext: null,
    questionItems: undefined, questionItemsSummary: undefined,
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
