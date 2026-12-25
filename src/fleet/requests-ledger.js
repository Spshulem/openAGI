// Persistent Owner Requests Ledger.
//
// Tracks every substantive owner request sent to the Supervisor
// (`devices:supervisor:main`), pairs it with the immediate Supervisor reply,
// consolidates back-to-back follow-up turns into living request threads,
// links them to live projects/themes/PRs/threads/Active Work/#needs-you
// questions, auto-closes completed/shipped/answered requests while always
// honoring explicit owner overrides (`done` / `dismissed` / `reopen`),
// and persists overrides in `${dataDir}/fleet/requests-ledger.json`.

import fs from "node:fs";
import path from "node:path";
import { ensureDir, readJsonFile, writeTextAtomic } from "../file-utils.js";
import { BoundedMemo, memoized } from "./bounded-memo.js";
import { clampText, parsePrRef, prUrlForRef, redactSecrets, requiresRecordingProof, shortHash } from "./contracts.js";
import { DEFAULT_PROJECT_ALIASES, normalizeProjectAlias } from "./project-normalize.js";
import { inferSessionTheme } from "./themes.js";
import { directiveReason } from "./owner-directives.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const CONFIRM_WINDOW_MS = 2 * HOUR_MS;
const CONSOLIDATE_REPLY_WINDOW_MS = 24 * HOUR_MS;
const CONSOLIDATE_PR_WINDOW_MS = 72 * HOUR_MS;
const CONSOLIDATE_THREAD_WINDOW_MS = 48 * HOUR_MS;
const CONSOLIDATE_BURST_SHORT_MS = 90 * 60 * 1000;
const CONSOLIDATE_BURST_LONG_MS = 6 * HOUR_MS;
const CAPTURED_MAX = 400;
const OVERRIDES_MAX = 500;
const MAX_TURNS_SAVED = 5;

export const REQUEST_STATUS_VALUES = Object.freeze([
  "done",
  "dismissed",
  "reopen",
  "open",
  "waiting_on_you",
  "moving_forward",
  "stalled",
  "not_a_request"
]);

export const SILENT_CLOSE_REASONS = Object.freeze([
  "auto_reconciled_stale",
  "auto_thread_settled",
  "auto_thread_done",
  "auto_superseded",
  "auto_verified_stale"
]);
const SILENT_CLOSE_REASON_SET = new Set(SILENT_CLOSE_REASONS);

function buildRequestReceipt({
  createdAt = null,
  threadKey = null,
  threadTitle = null,
  matchedThread = null,
  matchedActiveWork = null,
  stage = "moving_forward",
  status = "moving_forward",
  statusReason = null,
  deliveryUncertain = false,
  acceptanceEvidence = null,
  nextCheckAt = null
} = {}) {
  const threadState = String(matchedThread?.state ?? "").toLowerCase();
  let lastProof = null;
  if (acceptanceEvidence?.kind === "pr_merge" && acceptanceEvidence.ref) {
    lastProof = `PR ${acceptanceEvidence.ref} merged`;
  } else if (acceptanceEvidence?.kind === "verified_goal") {
    lastProof = matchedActiveWork?.verifiedOutcome
      ? clampText(redactSecrets(matchedActiveWork.verifiedOutcome), 180)
      : "Active Work goal verified";
  } else if (acceptanceEvidence?.kind === "reported_verification") {
    lastProof = clampText(redactSecrets(acceptanceEvidence.summary ?? "Verified directly"), 180);
  }
  let who = "nobody";
  let what = null;
  if (stage === "done" || stage === "closed_without_proof" || stage === "not_a_request") {
    who = "nobody";
    what = null;
  } else if (stage === "waiting_on_you") {
    who = "owner";
    what = statusReason ? clampText(redactSecrets(statusReason), 180) : "Waiting on your answer";
  } else if (deliveryUncertain || status === "retrying") {
    who = "supervisor";
    what = statusReason ? clampText(redactSecrets(statusReason), 180) : "Supervisor needs to retry or verify handoff";
  } else if (stage === "stalled") {
    who = threadKey ? "agent" : "supervisor";
    what = statusReason ? clampText(redactSecrets(statusReason), 180) : "Stalled — needs follow-up or close-out";
  } else if (status === "unblocking") {
    who = threadKey ? "agent" : "supervisor";
    what = statusReason ? clampText(redactSecrets(statusReason), 180) : "Unblocking snag";
  } else if (threadState === "running" || threadState === "waiting-ci") {
    who = "nobody";
    what = null;
  } else {
    who = threadKey ? "agent" : "supervisor";
    what = statusReason ? clampText(redactSecrets(statusReason), 180) : null;
  }
  return {
    heardAt: createdAt ?? null,
    handedTo: threadKey ? (threadTitle || threadKey) : null,
    lastProof,
    blocker: { who, what },
    nextCheckAt: nextCheckAt ?? null
  };
}

const NOISE_ONLY_RE = /^(?:yes|no|y|n|ok|okay|k|yep|yup|nope|sure|thanks|thank you|thx|got it|sounds good|continue|keep going|go ahead|try again|try now|retry|retry please|do it|ship it|approve|approved|cancel|stop|nevermind|never mind|get this moving|you can do both[\w\s']{0,30})(?:\s+\d{1,6})?[.!?]*$/i;
const CONFIRM_VERB_PART = "(?:yes|no|y|n|ok|okay|k|yep|yup|nope|approve|approved|skip|skipped|done|dismiss|dismissed)";
const MULTI_CONFIRM_REPLY_RE = new RegExp(
  `^${CONFIRM_VERB_PART}[ \\t]+\\d{1,6}(?:(?:[ \\t]*(?:,|;|\\r?\\n|\\band\\b|&)[ \\t]*)+(?:${CONFIRM_VERB_PART}[ \\t]+)?\\d{1,6})*[.!?]*$`,
  "i"
);
const SCHEDULED_OR_SYSTEM_PREFIX_RE = /^(?:\[(?:scheduled|cron|proactive|system)\b|morning portfolio brief\b|midday portfolio brief\b|evening portfolio brief\b|daily 11-category\b|daily portfolio\b|weekly portfolio\b|give me a concise live portfolio status brief\b|audit all pinned and active projects\b)/i;
const NON_OWNER_RELAY_RE = /^(?:UPDATE\s+FROM\s+SPENCER:|STATUS\s+NOTE:|You\s+are\s+working\s+in\s+isolated\s+worktree\b|You\s+are\s+building\b|Merge\s+command:|Open\s+PR\s+using\b|\[OpenAGI\b|Previous\s+conversation\s*\(reference\s+only|DECISION\s+CONTEXT\b|Answers\s+to\s+your\s+questions:\s*Loopit)/i;
const SYNTHETIC_ENVELOPE_NOISE_RE = /(?:<paseo-message\b|<\/agent-response>|<chat-history-summary>|<command-name>|<local-command-|<cross-session-message\b)/i;
export const SYNTHETIC_AGENT_DISPATCH_NOISE_RE = /^(?:\[Request\s+interrupted\s+by\s+user\b|\[Image:\s*(?:original\s+\d+x\d+|source:\s*\/)|UPDATE\s+FROM\s+SPENCER:|STATUS\s+NOTE:|You\s+are\s+(?:working|building|finishing|implementing|reviewing|fixing|auditing|testing|helping|generating\s+repo-local\s+AI-agent)\b|You\s+are\s+(?:the\s+(?:PR\s+sweep\s+orchestrator|on-call\s+monitor\s+for)|an\s+independent\s+evaluator\s+for)\b|This\s+is\s+the\s+migrated\s+Codex\s+automation\b|Confirm\s+with\s+['"`]?gh\s+pr\s+view\b|Start\s+with\s+mcp__[A-Za-z0-9_.-]+\b|Show\s+the\s+repository,\s+skill\s+name\s+and\s+useful\s+content\b|Merge\s+command:|Open\s+PR\s+using\b|\[OpenAGI\b|Previous\s+conversation\s*\(reference\s+only|DECISION\s+CONTEXT\b|Paseo\s+change\s+request\s+update\s+for\b|Another\s+Claude\s+session\s+sent\s+a\s+message:|\[BuildBot\d+\s+verifier\b|Base\s+directory\s+for\s+this\s+skill:|First\s+read\s+(?:these\s+files\s+carefully|\/home\/dev\/)|Read\s+the\s+file\s+\/|Reply\s+with\s+the\s+(?:single\s+)?word\s+|Run\s+(?:`?\/home\/dev\/bin\/bb-|only\s+your\s+\/)|Verify\s+`?pwd`?,\s+`?git\s+branch\b|Check\s+(?:\/tmp\/|CI\s+result\s+for\s+.*\(background\s+task\b)|Orchestrator:|From\s+the\s+orchestrator\b|Coordinator:|Release\s+coordinator\s*\([0-9a-f-]{6,}\):|IMPORTANT\s*(?:from\s+coordinator|[—–-]\s*Codex\b)|Coordination\s+only:|Follow-up\s+from\s+agent\s+[0-9a-f-]{6,}\b|From\s+W\d+\s+agent\b|W\d+(?:\/W\d+)*\b(?:\s+(?:agent|report|role|staging|share|channel|empty-reply|check|fix|pr)\b|[:—–-]|\s*\([^)]+\):)|Agent\s+[0-9a-f-]{8,}\b|Could\s+not\s+observe\s+child\s+agent\b|The\s+following\s+is\s+the\s+Codex\s+agent\s+history\b|Owner\s+(?:\(Spencer\)\s*)?(?:request|directive|update|clarification|question|decision|note|message|instruction)\b|Read[- ]only(?:\s+(?:check|status\s+check|investigation|audit|visual\s+QA|verification|recovery|staging\s+QA)|;)|Safe\s+private\s+recovery\s+task\b|Spencer\s+(?:approved|asked|confirmed|said|requested|wants|directed)\b|Continue\s+(?:Spencer['’]s|the\s+interrupted)\b|New\s+(?:verification\/merge|desktop-app|follow-up)\s+(?:task|issue)\b|Goal\s*\(from\s+Spencer,\s*owner\b|Answers\s+to\s+your\s+questions:|ANSWER:\s+|Use\s+the\s+[A-Za-z0-9_.-]+\s+MCP\s+|create\s+a\s+fresh\s+branch\s+`?[^\s`]+`?\s+off\s+origin\/main\b|Ack\.|FIX\s+IN\s+#\d+|Fix:\s*PR\s+#\d+,\s*https:\/\/|Fix-main\s+#\d+|Fix\s+\d+\/\d+\b|Fix\s+the\s+(?:1\s+remaining|final)\s+Codex\s+P\d+\b|#\d+\s+(?:\([^)]+\),?\s*rebased|ready:|updated\s+with\b|is\s+ready\b)|BoB\s+list\s+payload:\s*PR\s+#\d+|The\s+no-queue\s+fallback\s+PR\s+is\s+ready|Almost\s+there\s+[—–-]\s*PR\s+#\d+\s+just\s+merged\b|Resetting\s+finished\s+cleanly\s+to\s+|Send\s+#\d+\s+when\s+its\s+certificate|Push\s+to\s+`?origin\s+|merge\s+(?:the\s+)?post-#\d+(?:\s+origin\/main\b)?|Review\s+path:\s*<|Update\/add\s+tests\s+in\s+packages\/|Yes,\s+this\s+session\s+cut\s+staging\/|#\s+Workflow\s+authoring\s+reference\b|amp_[0-9a-f]{12,}$|[a-z0-9._-]+@[A-Za-z0-9._-]+\s+[^\n]*[%$#]\s+)/i;

export function isSyntheticAgentDispatchNoise(text) {
  const s = String(text ?? "").trim();
  return Boolean(s && (SYNTHETIC_AGENT_DISPATCH_NOISE_RE.test(s) || SYNTHETIC_ENVELOPE_NOISE_RE.test(s)));
}

export function isNonSubstantiveCapturedNoise(text) {
  const s = String(text ?? "").trim();
  if (!s) return false;
  return isSyntheticAgentDispatchNoise(s)
    || SCHEDULED_OR_SYSTEM_PREFIX_RE.test(s)
    || MULTI_CONFIRM_REPLY_RE.test(s)
    || NOISE_ONLY_RE.test(s)
    || /^status\??$/i.test(s)
    || /^(?:your\s+session\s+was\s+upgraded\s+to\b|your\s+response\s+above\s+was\s+cut\s+off\s+mid[- ]?stream\b|your\s+previous\s+turn\s+exited\s+with\s+code\b)/i.test(s)
    || /^(?:what(?:'s|s|\s+is)?\s+(?:left|next|the\s+status)(?:\s+or\s+(?:left|next))?)\??$/i.test(s)
    || /^(?:yes,?\s+)?(?:finish|continue|resume|keep\s+going)(?:\s+the\s+work)?[.!?]*$/i.test(s)
    || /^(?:how\s+come|why)\s+(?:it['’]?s|is\s+it)\s+stopping\b/i.test(s);
}

function isCapturedNoiseRow(row) {
  if (!row || typeof row !== "object") return false;
  if (isNonSubstantiveCapturedNoise(row.text ?? row.summary ?? "")) return true;
  if (Array.isArray(row.scopeTurns) && row.scopeTurns.length === 1) {
    return isNonSubstantiveCapturedNoise(row.scopeTurns[0]?.text ?? "");
  }
  return false;
}
const FAILED_HANDOFF_RE = /\b(?:couldn'?t\s+complete|could\s+not\s+complete|not\s+delivered|didn'?t\s+confirm\s+a?\s*handoff|did\s+not\s+confirm\s+a?\s*handoff|awaiting\s+confirmation|couldn'?t\s+find|could\s+not\s+find|model\s+provider\s+(?:is\s+unavailable|failed)|provider\s+is\s+unavailable|unavailable\s+right\s+now|failed\s+to\s+deliver|unable\s+to\s+reach|handoff\s+blocked|follow[- ]?through\s+is\s+blocked|not\s+sent|queued\s+for\s+later|spawn\s+e2big|timed\s+out)\b/i;

// Genuine blocking owner asks — excludes polite optional offers ("let me know if you'd like", "feel free to", "if you want me to")
// and negated phrases ("nothing waiting on you", "can't confirm whether", "don't reply 'yes 77'").
const REPLY_NEEDS_OWNER_BLOCKING_RE = /\b(?:(?<!(?:not|nothing|no\s+longer|isn'?t|aren'?t|neither)\s+)waiting\s+on\s+you|needs?\s+your\s+(?:approval|decision|input|confirmation|review|sign[- ]?off|answer|choice|ok|okay|call|go[- ]?ahead)|awaiting\s+your|(?:please\s+|can\s+you\s+|need\s+you\s+to\s+)confirm\s+whether|\bconfirm\s+whether\s+you\b|which\s+option|please\s+confirm|approval\s+(?:needed|required)|let\s+me\s+know\s+(?:which|whether)|(?<!(?:don'?t|do\s+not|no\s+need\s+to)\s+)(?:say|reply(?:\s+with)?|type)\s+['"`]?(?:yes|approve)\s+\d{2,4}['"`]?)\b/i;
const REPLY_POLITE_OFFER_RE = /\b(?:let\s+me\s+know\s+if\s+you(?:'d|\s+would)?\s+(?:like|want|prefer)|feel\s+free\s+to|if\s+you(?:'d|\s+would)?\s+(?:like|want)\s+me\s+to|happy\s+to\s+\w+\s+if\s+you\s+want)\b/i;
const REPLY_NO_ACTION_NEEDED_RE = /\b(?:no\s+action\s+(?:needed|required)\s+from\s+you|nothing\s+(?:needed|required)\s+from\s+you|no\s+input\s+needed\s+from\s+you)\b/i;
const REPLY_CONFIRM_CODE_RE = /(?<!(?:don'?t|do\s+not|no\s+need\s+to)\s+)\b(?:(?:say|reply(?:\s+with)?|type)\s+['"`]?(?:yes|approve|ok)\s+(\d{2,4})['"`]?|(?:yes|approve|confirm)\s+(\d{2,4}))\b/gi;
const OWNER_CONFIRM_MSG_RE = /^(?:(?:yes|y|ok|okay|k|yep|yup|sure|approve|approved|go\s+ahead|do\s+it|ship\s+it|proceed|send\s+it|sounds\s+good|confirmed?)(?:\s+\d{1,6})?(?:(?:\s*(?:,|;|\band\b|&)\s*)(?:(?:yes|y|ok|okay|approve|approved|skip)\s+)?\d{1,6})*)[.!?]*$/i;
const OWNER_AFFIRM_WORD_RE = /\b(?:yes|y|ok|okay|k|yep|yup|sure|approve|approved|go\s+ahead|do\s+it|ship\s+it|proceed|send(?:\s+it)?|confirmed?)\b/i;

const REPLY_SHIPPED_RE = /\b(?:merged|shipped|live\s+on|deployed|landed|completed\s+cleanly|now\s+live|is\s+live)\b/i;
const REPLY_COMPLETED_DIRECTLY_RE = /\b(?:all\s+set|done\s*[—–-]|updated\s+and\s+verified|marked\s+(?:as\s+)?done|closed(?:\s+out)?|resolved|already\s+live|fixed\s+and\s+pushed|pushed\s+and\s+merged|is\s+done\b|are\s+(?:all\s+)?done\b|now\s+closed|took\s+it\s+off|removed\s+from\s+the\s+active|set\s+up\s+(?:a|the)\s+daily|configured\s+and\s+(?:active|live|running)|completed\s+cleanly)\b/i;
const REPLY_NEGATED_COMPLETION_RE = /\b(?:not|isn'?t|aren'?t|hasn'?t|haven'?t|never|still\s+not|yet\s+to\s+be|not\s+yet|still\s+open|pending\s+merge|before\s+it\s+can\s+be)\s+(?:be\s+)?(?:merged|shipped|deployed|landed|live|done|closed|resolved|fixed|completed|all\s+set)\b/i;
const REPLY_HANDED_OFF_RE = /\b(?:sent\s+to|delivered\s+to|nudged|dispatched\s+to|handed\s+off\s+to|queued\s+(?:on|behind|to)|routed\s+(?:to|your\s+instructions\s+to)|followed\s+up\s+(?:with|on)|restarted\s+the)\b/i;
const REPLY_IN_PROGRESS_RE = /^(?:\s*(?:checking|i'?m\s+checking|looking\s+into|i'?m\s+looking\s+into|investigating|running\s+a\s+check|pulling\s+up|fetching)\b)/i;

const INFO_OR_STATUS_QUERY_RE = /^(?:(?:so|hey|and|also|ok|okay|quick\s+question),?\s+)*(?:what(?:'?s|\s+is)\s+(?:the\s+)?(?:status|update|state|latest|next\s+to\s+review|left|missing|the\s+deal|going\s+on|happening|blocking|holding)\b|what\s+(?:happened|are\s+all\s+(?:of\s+)?the\s+projects|needs?\s+me|do\s+you\s+see|did\s+.*?\s+(?:do|say|find|change))\b|where\s+(?:are\s+we|does\s+.*?\s+stand|is\s+.*?\s+at|did\s+.*?\s+go)\b|why\s+(?:new\s+agent|this|that|is|are|did|was|were|do|does|am\s+i|aren'?t|isn'?t|didn'?t|won'?t|can'?t|would|\d+\s+things)\b|any\s+update\s+on\b|status\s+(?:on|of)\b|how(?:'?s|\s+is)\s+.*?\s+(?:going|looking|doing|standing)\??$|how\s+(?:are\s+we\s+ranking|many|much)\b|(?:can|could)\s+you\s+(?:give\s+me\s+(?:a\s+quick\s+concrete\s+status\s+update|an?\s+update)|check\b|tell\s+me\b|show\s+me\b|explain\b|read\s+through\b|go\s+through\b|see\s+(?:if|which|what)\b)|give\s+me\s+a\s+quick\s+concrete\s+status\s+update\s+on\b|read\s+through\s+yo(?:ur|ru)\s+chat\s+history\??|did\s+.*?\s+(?:finish|ship|merge|land|deploy|pass|succeed|fail|work|run)\b|is\s+.*?\s+(?:safe|done|live|merged|shipped|deployed|ready|fixed|working|running|connected)\b|are\s+(?:we|you|they|there)\s+(?:connected|still|moved|doing|using|running|ready|done|live)\b|which\s+(?:pr|prs|branch|branches|ones|agents?|sessions?|projects?)\b|have\s+we\s+(?:shipped|merged|deployed|fixed|moved)\b|out\s+of\s+the\s+\d+\s+things\b|[\w\s,/&-]{2,40}\s+update\??$)/i;

// Only match imperative action verbs at clause start or after "can/could/would you [please]"
// so bare nouns like "build", "fix", "merge", "deploy" inside a question
// ("Did the build fix merge?", "Why did the deploy fail?") do NOT falsely trigger imperative mode.
const INDEPENDENT_ASK_RE = /^(?:(?:and\s+)?(?:also|separately|independently)[:,]?\s+)?(?:(?:(?:can|could|would)\s+you|please)\s+)*(?:fix|build|create|implement|add|remove|delete|deploy|ship|merge|send|tell|nudge|ping|rewrite|push|open|start|run|update|verify|review|investigate|check|audit|explain|publish|submit|install|confirm|show|what|why|how|where|is|did)\b/i;
const SCOPE_CORRECTION_RE = /^(?:(?:actually|correction|clarification|to clarify|not quite|instead)\b|(?:please\s+)?(?:do\s+not|don['’]t|no|only|never|keep|limit|restrict|skip)\s+)/i;
const OUTSTANDING_REPLY_RE = /\b(?:still (?:need|pending|open|waiting|blocked|remaining|failing)|not (?:yet |been )?(?:verified|tested|deployed|sent|delivered|fixed|resolved|complete|working|live)|(?:plan|intend|will|going) to|next step|awaiting\b|remaining work|(?:tests?|checks?) failed|pending (?:verification|approval|deploy|qa|tests?)|waiting (?:for|on)|queued)\b/i;
const DIRECT_RESULT_RE = /\b(?:read[- ]?back|returned|responded|observed|measured|confirmed (?:that|by|against)|checked (?:that|against)|passed|successfully (?:retrieved|reproduced)|verified (?:that|by|against)|(?:all|\d+)\s+(?:tests?|checks?|cases?)\s+(?:passed|green)|http\s+\d{3})\b|https:\/\/\S+|\b[0-9a-f]{7,40}\b/i;
const DIRECT_VERIFICATION_RE = /\b(?:verified|validated|confirmed|tested|passed|observed|reproduced|read back)\b/i;
const NO_NEW_EFFECT_RE = /\b(?:unconfirmed|not (?:yet )?confirmed|could(?:n['’]t| not) confirm|did(?:n['’]t| not) confirm|may have (?:been )?(?:sent|received|delivered)|timed out|timeout)\b/i;
const MERGE_ONLY_ASK_RE = /^(?:(?:(?:can|could|would)\s+you|please|go\s+ahead\s+and|make\s+sure)\s+)*(?:(?:merge|land)\b[^\n]*|(?:the\s+)?(?:pr\s*)?(?:[\w.-]+(?:\/[\w.-]+)?)?#\d+\s+(?:merges?|lands?)\b[^\n]*)[.!?]*$/i;
const MERGE_PLUS_RE = /[\n;]|\b(?:and|then|also|after|before|until|verify|check|tests?|deploy|qa|ship|rollout|release|install|send|follow[- ]?up)\b/i;
const EVIDENCE_RULES = [
  [/\b(?:deploy|ship|roll\s*out|rollout|go live|live in)\b/i, /\b(?:deployed|shipped|rolled out|(?:is|now) live)\b/i],
  [/\b(?:qa|tests?|end[- ]to[- ]end|smoke check)\b/i, /\b(?:passed|passing|all green|verified (?:in|on|against)|qa verified)\b/i],
  [/\b(?:send|email|deliver|notify)\b/i, /\b(?:sent|emailed|delivered|notified)\b/i],
  [/\b(?:install|upgrade)\b/i, /\b(?:installed|upgraded|installation verified)\b/i],
  [/\b(?:publish|submit)\b/i, /\b(?:published|submitted|waiting for review)\b/i]
];
const IMPERATIVE_ACTION_RE = /(?:(?:^|[.!?\n;]\s*)(?:(?:please|go\s+ahead\s+and)\s+)?(?:fix|build|create|implement|add|remove|delete|deploy|ship|merge|send|tell|nudge|ping|rewrite|push|open\s+a?\s*pr|spin\s+up|start|run|update|make\s+sure|get\s+this|have\s+the)\b|\b(?:can|could|would)\s+you\s+(?:please\s+)?(?:fix|build|create|implement|add|remove|delete|deploy|ship|merge|send|tell|nudge|ping|rewrite|push|open\s+a?\s*pr|spin\s+up|start|run|update|make\s+sure)\b)/i;

const EXPLICIT_FOLLOWUP_PREFIX_RE = /^\s*(?:Regarding\s+my\s+earlier\s+request\b|(?:\[#[^\]]+\]\s*)?Re:\s*|(?:Retry\s+and\s+follow\s+through\s+on|Check\s+progress\s+on)\s+my\s+earlier\s+request\b|Give\s+me\s+a\s+quick\s+concrete\s+status\s+update\s+on:|\[Replying\s+to:)/i;
const STATUS_CHECK_FOLLOWUP_RE = /^\s*(?:Give\s+me\s+a\s+quick\s+concrete\s+status\s+update\s+on:|Check\s+progress\s+on\s+my\s+earlier\s+request\b)/i;

const GITHUB_PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)\b/i;
const EXPLICIT_PR_REF_RE = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|[A-Za-z0-9][A-Za-z0-9_.-]*[A-Za-z0-9])#(\d{1,7})\b/;
const BARE_PR_NUM_RE = /(?:\bpr\s*#?|(?<![\w.-])#)(\d{1,7})\b/i;
const EXPLICIT_TICKET_NUM_RE = /\b(?:ticket|issue|case|bug)\s*(?:number|no\.?|#)?\s*(\d{2,8})\b/i;
const THREAD_KEY_IN_TEXT_RE = /\b((?:paseo|coding|conductor|codex|claude):[A-Za-z0-9_.:-]{3,120})\b/;

const ACTIVE_THREAD_STATES = new Set(["running", "waiting-ci", "needs-human", "ready-needs-human", "infra-blocked", "stopped", "pr-not-ready"]);


const STOP_WORDS = new Set([
  "this", "that", "with", "from", "have", "what", "when", "where", "which", "about",
  "please", "make", "sure", "into", "your", "them", "they", "their", "there", "here",
  "then", "than", "just", "also", "need", "needs", "want", "check", "update", "updates", "status",
  "still", "should", "would", "could", "after", "before", "being", "been", "were", "will",
  "does", "doing", "done", "over", "only", "some", "more", "most", "very", "like", "know",
  "found", "find", "session", "sessions", "agent", "agents", "thread", "threads", "work", "working",
  "thing", "things", "stuff", "right", "going", "already", "actually", "really", "maybe",
  "looks", "look", "show", "showing", "tell", "told", "asked", "asking", "give", "getting",
  "project", "projects", "issue", "issues", "change", "changes", "build", "today", "yesterday",
  "message", "messages", "chat", "chats", "reply", "open", "closed", "active", "latest", "current",
  "earlier", "request", "quick", "concrete", "progress", "retry", "follow", "through", "regarding"
]);

function toMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function slugify(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function stripContextBlock(raw) {
  const text = String(raw ?? "");
  return text.replace(/\[context\][\s\S]*?\[\/context\]\s*/gi, "").trim();
}

function messageText(msg) {
  if (!msg || typeof msg !== "object") return "";
  const raw = typeof msg.content === "string"
    ? msg.content
    : (typeof msg.text === "string" ? msg.text : "");
  return stripContextBlock(raw);
}

function messageTimestampIso(msg) {
  const raw = msg?.createdAt ?? msg?.timestamp ?? msg?.at ?? null;
  const ms = toMs(raw);
  return ms !== null ? new Date(ms).toISOString() : null;
}

function normalizeForDedup(text) {
  return String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

// Exact scope identity compares a request with every Active Work goal and
// original ask, millions of times per build on a large fleet. Normalise each
// distinct string once.
const SCOPE_KEY_MEMO = new BoundedMemo({ maxEntries: 20_000, maxChars: 6_000_000 });
const REQUEST_SCOPE_KEY_MEMO = new BoundedMemo({ maxEntries: 20_000, maxChars: 6_000_000 });

function scopeKey(value) {
  return memoized(SCOPE_KEY_MEMO, String(value ?? ""), raw => normalizeForDedup(raw).replace(/[.!?]+$/, ""));
}

// The request side drops a leading "[Replying to: ...]" quote first.
function requestScopeKey(text) {
  return memoized(REQUEST_SCOPE_KEY_MEMO, String(text ?? ""), raw => scopeKey(stripReplyingToPrefix(raw).text));
}

export function isSubstantiveOwnerRequest(msg, cleanedText = null) {
  if (!msg || msg.role !== "user") return false;
  if (msg.metadata?.noCapture === true) return false;
  if (msg.metadata?.scheduled === true || msg.metadata?.proactive === true) return false;
  const origin = String(msg.metadata?.origin ?? "").toLowerCase();
  if (origin === "cron" || origin === "autopilot" || origin === "scheduled" || origin === "system") return false;
  const text = cleanedText !== null ? cleanedText : messageText(msg);
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  // Credential delivery has a separate provenance and scrub lifecycle.
  if (/\b(?:password|passcode|verification code|one.time code|private key|api key|this key|access token)\s*(?:is\s+|[:=]\s*|\s+)(?=\S{6,})(?=\S*[\d_+/=-])\S+/i.test(trimmed)) return false;
  if (SCHEDULED_OR_SYSTEM_PREFIX_RE.test(trimmed)) return false;
  if (NON_OWNER_RELAY_RE.test(trimmed)) return false;
  if (isSyntheticAgentDispatchNoise(trimmed)) return false;
  if (NOISE_ONLY_RE.test(trimmed)) return false;
  if (MULTI_CONFIRM_REPLY_RE.test(trimmed)) return false;
  const hasPrOrQuestion = /#\d+/.test(trimmed) || trimmed.includes("?");
  if (trimmed.length < 18 && !hasPrOrQuestion && !(
    SCOPE_CORRECTION_RE.test(trimmed) && /\b(?:deploy|ship|merge|push|send|publish|tests?|staging|local|production|prod|read[- ]only)\b/i.test(trimmed)
  )) return false;
  return true;
}

function cleanInnerReplyTopic(raw) {
  const lines = String(raw ?? "")
    .replace(/^["“”'\s]+|["“”'\s]+$/g, "")
    .split(/\r?\n/)
    .map((line) => line
      .replace(/^\s*#{1,6}\s+/, "")
      .replace(/^\s*(?:[-*•]+|\d+[.)])\s*/, "")
      .replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/g, "$1")
      .replace(/(^|\s)__(?=\S)([^_\n]*?\S)__(?=$|\s|[.,;:!?)])/g, "$1$2")
      .replace(/`/g, "")
      .replace(/\s+/g, " ")
      .trim())
    .filter(Boolean);
  return lines[0] ?? "";
}

function stripReplyingToPrefix(text) {
  let rest = String(text ?? "");
  let inner = null;
  while (/^\s*\[Replying to:/i.test(rest)) {
    const quoted = /^\s*\[Replying to:\s*"([\s\S]*?)"\]\s*/i.exec(rest);
    if (quoted) {
      if (inner === null) inner = quoted[1];
      rest = rest.slice(quoted[0].length);
      continue;
    }
    const bracketed = /^\s*\[Replying to:\s*([^\]]*)\]\s*/i.exec(rest);
    if (bracketed) {
      if (inner === null) inner = bracketed[1];
      rest = rest.slice(bracketed[0].length);
      continue;
    }
    const unterminated = /^\s*\[Replying to:\s*([\s\S]*)$/i.exec(rest);
    if (unterminated) {
      if (inner === null) inner = unterminated[1];
      rest = "";
    }
    break;
  }
  return {
    text: rest.trim(),
    replyTopic: inner !== null ? cleanInnerReplyTopic(inner) : null
  };
}

const REQUEST_DICTATION_TYPOS = [
  [/\bseperate\b/gi, "separate"],
  [/\bamplitdue\b/gi, "Amplitude"],
  [/\bmdoel\b/gi, "model"],
  [/\bmachien\b/gi, "machine"]
];

function summarizeRequest(text) {
  const { text: withoutQuote, replyTopic } = stripReplyingToPrefix(text);
  const lines = withoutQuote
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]+|\d+[.)])\s*/, "").trim())
    .filter(Boolean);
  let first = (lines[0] || (replyTopic ? `Follow-up on: ${replyTopic}` : withoutQuote))
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\*{2,}/g, "")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  for (const [re, replacement] of REQUEST_DICTATION_TYPOS) {
    first = first.replace(re, replacement);
  }
  const stripped = first
    .replace(/^(?:(?:so|okay|ok|hey|well|and|also|um|uh|like|please|just|actually|basically),?\s+)+/i, "")
    .replace(/^(?:can|could|would)\s+you\s+(?:please\s+)?/i, "")
    .replace(/^(?:i\s+want\s+you\s+to|i\s+need\s+you\s+to|let['’]?s|lets)\s+/i, "")
    .trim();
  if (stripped.length >= 12) {
    first = stripped;
  }
  if (first && /^[a-z]/.test(first) && !/^\/[a-z]/i.test(first)) {
    first = first[0].toUpperCase() + first.slice(1);
  }
  return clampText(redactSecrets(first), 110);
}

function summarizeReply(text) {
  const clean = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(?:-{3,}|\*{3,}|_{3,})$/.test(l))
    .map((l) => l
      .replace(/^(?:---|\*\*\*)\s*/, "")
      .replace(/\*\*([^*\n]+)\*\*/g, "$1")
      .replace(/\*{2,}/g, "")
      .replace(/`([^`\n]+)`/g, "$1")
      .trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(" — ")
    .replace(/(?:\s*—\s*){2,}/g, " — ")
    .replace(/^(?:—\s*)+|(?:\s*—)+$/g, "")
    .trim();
  return clean ? clampText(redactSecrets(clean), 280) : null;
}

function escapeRe(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Project matchers are a small fixed set, so compile each one once. The
// pattern has no g or y flag, so exec() keeps no state between calls.
const TOKEN_RE_CACHE = new Map();
const TOKEN_RE_CACHE_MAX = 5000;

function tokenMatchRe(clean) {
  let re = TOKEN_RE_CACHE.get(clean);
  if (re === undefined) {
    re = new RegExp(`(?:^|[^a-z0-9])(${escapeRe(clean)})(?:$|[^a-z0-9])`, "i");
    if (TOKEN_RE_CACHE.size >= TOKEN_RE_CACHE_MAX) TOKEN_RE_CACHE.delete(TOKEN_RE_CACHE.keys().next().value);
    TOKEN_RE_CACHE.set(clean, re);
  }
  return re;
}

function findTokenMatchIndex(haystack, token) {
  const clean = String(token ?? "").trim();
  if (!clean || clean.length < 2 || !haystack) return -1;
  try {
    const re = tokenMatchRe(clean);
    const m = re.exec(haystack);
    if (!m) return -1;
    const offset = m[0].toLowerCase().indexOf(m[1].toLowerCase());
    return m.index + (offset >= 0 ? offset : 0);
  } catch {
    return haystack.toLowerCase().indexOf(clean.toLowerCase());
  }
}

function mergedProjectAliasesMap(portfolio, state) {
  const out = { ...DEFAULT_PROJECT_ALIASES };
  const addObj = (obj) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof k === "string" && k.trim() && typeof v === "string" && v.trim()) {
        out[k.trim().toLowerCase()] = v.trim();
      }
    }
  };
  addObj(portfolio?.projectAliases);
  addObj(state?.organization?.projectAliases);
  return out;
}

function addMatcherVariants(set, raw) {
  const clean = String(raw ?? "").trim();
  if (!clean || clean.length < 2) return;
  set.add(clean);
  if (clean.includes("/") && !/\s/.test(clean)) {
    const leaf = clean.split("/").pop();
    if (leaf && leaf.length >= 2) set.add(leaf);
  } else if (/\s+\/\s+/.test(clean)) {
    for (const part of clean.split(/\s*\/\s*/)) {
      const p = part.trim();
      if (p.length >= 3) set.add(p);
    }
  }
  if (clean.includes("-") && !clean.includes("/")) {
    const spaced = clean.replace(/-/g, " ").replace(/\s+/g, " ").trim();
    if (spaced.length >= 3) set.add(spaced);
    const compact = clean.replace(/-/g, "");
    if (compact.length >= 5) set.add(compact);
  }
  if (clean.includes(" ") && !clean.includes("/")) {
    const words = clean.split(/\s+/).filter(Boolean);
    if (words.length === 2 && words.every((w) => w.length >= 2)) {
      const compact = words.join("");
      if (compact.length >= 6) set.add(compact);
      const hyphen = words.join("-");
      if (hyphen.length >= 4) set.add(hyphen);
    }
  }
}

// Returns a fresh list for each build. Project detection caches what it
// worked out about a list by the list's identity (projectListInfo), so
// neither the list nor its projects' matchers, ids or pinning may be changed
// once it is in use: build a new list instead.
function collectProjects(portfolio, state) {
  const aliasesMap = mergedProjectAliasesMap(portfolio, state);
  const byId = new Map();
  const add = (proj) => {
    if (!proj || typeof proj !== "object") return;
    const rawName = String(proj.name ?? "").trim();
    if (!rawName || rawName.toLowerCase() === "general") return;
    const normalized = normalizeProjectAlias(rawName, aliasesMap) || rawName;
    // Preserve explicit project casing (e.g. "OpenAGI" vs "openAGI") when configured directly on the project.
    const name = normalized.toLowerCase() === rawName.toLowerCase() ? rawName : normalized;
    const id = slugify(proj.id ?? name);
    if (!id || id === "general") return;
    const existing = byId.get(id);
    const matchers = new Set([...(existing?.matchers ?? [])]);
    const exactMatchers = new Set([...(existing?.exactMatchers ?? [])]);
    addMatcherVariants(matchers, name);
    addMatcherVariants(exactMatchers, name);
    if (rawName.toLowerCase() !== name.toLowerCase()) {
      addMatcherVariants(matchers, rawName);
      addMatcherVariants(exactMatchers, rawName);
    }
    matchers.add(id);
    exactMatchers.add(id);
    if (typeof proj.repo === "string" && proj.repo.includes("/")) {
      const repoTrim = proj.repo.trim();
      matchers.add(repoTrim);
      exactMatchers.add(repoTrim);
      const leaf = repoTrim.split("/").pop();
      if (leaf && leaf.length >= 2) {
        matchers.add(leaf);
        exactMatchers.add(leaf);
      }
    }
    for (const m of Array.isArray(proj.matchers) ? proj.matchers : []) {
      if (typeof m === "string" && m.trim()) {
        addMatcherVariants(matchers, m);
        if (m.trim().length >= 5 || m.includes("/") || m.includes("-")) {
          exactMatchers.add(m.trim());
        }
      }
    }
    for (const a of Array.isArray(proj.aliases) ? proj.aliases : []) {
      if (typeof a === "string" && a.trim()) {
        addMatcherVariants(matchers, a);
        addMatcherVariants(exactMatchers, a);
      }
    }
    byId.set(id, {
      id,
      name: existing?.name || name,
      pinned: Boolean(existing?.pinned || proj.pinned === true),
      repo: existing?.repo || (typeof proj.repo === "string" && proj.repo.includes("/") ? proj.repo.trim() : null),
      matchers: [...matchers].sort((a, b) => b.length - a.length),
      exactMatchers: [...exactMatchers]
    });
  };
  for (const p of Array.isArray(state?.organization?.projects) ? state.organization.projects : []) add(p);
  for (const p of Array.isArray(portfolio?.projects) ? portfolio.projects : []) add(p);

  // Attach projectAliases keys onto their target project's matchers (and ensure canonical targets exist).
  for (const [alias, canonical] of Object.entries(aliasesMap)) {
    const canonId = slugify(canonical);
    if (!canonId || canonId === "general") continue;
    const target = byId.get(canonId);
    if (target) {
      const mSet = new Set(target.matchers);
      const eSet = new Set(target.exactMatchers);
      addMatcherVariants(mSet, alias);
      addMatcherVariants(eSet, alias);
      target.matchers = [...mSet].sort((a, b) => b.length - a.length);
      target.exactMatchers = [...eSet];
    }
  }

  return [...byId.values()].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.name.length - a.name.length;
  });
}

function collectKnownPrsByNumber({ threads = [], portfolio = null, state = null } = {}) {
  const byNumber = new Map();
  const addRef = (rawRef) => {
    const parsed = parsePrRef(rawRef);
    if (!parsed?.repo || !parsed.repo.includes("/") || !Number.isFinite(parsed.number)) return;
    const canonical = `${parsed.repo}#${parsed.number}`;
    const lower = canonical.toLowerCase();
    let set = byNumber.get(parsed.number);
    if (!set) {
      set = new Set();
      byNumber.set(parsed.number, set);
    }
    for (const existing of set) {
      if (existing.toLowerCase() === lower) return;
    }
    set.add(canonical);
  };
  for (const t of threads) {
    addRef(t?.pr?.ref);
    if (Array.isArray(t?.prRefs)) {
      for (const ref of t.prRefs) addRef(ref);
    }
  }
  for (const p of Array.isArray(portfolio?.projects) ? portfolio.projects : []) {
    for (const pr of Array.isArray(p?.openPrs) ? p.openPrs : []) {
      if (typeof pr === "string") addRef(pr);
      else addRef(pr?.ref ?? pr?.prRef ?? (pr?.repo && pr?.number ? `${pr.repo}#${pr.number}` : null));
    }
    for (const q of Array.isArray(p?.openQuestions) ? p.openQuestions : []) {
      addRef(q?.prRef);
    }
  }
  for (const q of Array.isArray(state?.questions) ? state.questions : []) {
    addRef(q?.prRef);
    addRef(q?.contextSnapshot?.pr?.ref);
  }
  // Index terminalPrs so bare #N still resolves to merged PRs after they leave openPrs!
  if (state?.terminalPrs && typeof state.terminalPrs === "object") {
    for (const ref of Object.keys(state.terminalPrs)) {
      addRef(ref);
    }
  }
  return byNumber;
}

function collectOpenPrRefSet({ threads = [], portfolio = null } = {}) {
  const openSet = new Set();
  const add = (ref) => {
    const parsed = parsePrRef(ref);
    if (parsed?.repo && Number.isFinite(parsed.number)) {
      openSet.add(`${parsed.repo}#${parsed.number}`.toLowerCase());
    }
  };
  for (const t of threads) {
    if (t?.pr?.ref && String(t.pr.state ?? "OPEN").toUpperCase() === "OPEN") {
      add(t.pr.ref);
    }
  }
  for (const p of Array.isArray(portfolio?.projects) ? portfolio.projects : []) {
    for (const pr of Array.isArray(p?.openPrs) ? p.openPrs : []) {
      if (typeof pr === "string") add(pr);
      else if (String(pr?.state ?? "OPEN").toUpperCase() === "OPEN") {
        add(pr?.ref ?? pr?.prRef ?? (pr?.repo && pr?.number ? `${pr.repo}#${pr.number}` : null));
      }
    }
  }
  return openSet;
}

function collectKnownRepos(projects, threads, knownPrsByNumber = null) {
  const repos = new Set();
  for (const p of projects) {
    if (p.repo && p.repo.includes("/")) repos.add(p.repo);
    for (const m of p.matchers ?? []) {
      if (/^[^/\s]+\/[^/\s]+$/.test(m)) repos.add(m);
    }
  }
  for (const t of threads) {
    if (typeof t?.repo === "string" && t.repo.includes("/")) repos.add(t.repo.trim());
    const parsed = parsePrRef(t?.pr?.ref);
    if (parsed?.repo) repos.add(parsed.repo);
  }
  if (knownPrsByNumber instanceof Map) {
    for (const refs of knownPrsByNumber.values()) {
      for (const ref of refs) {
        const parsed = parsePrRef(ref);
        if (parsed?.repo) repos.add(parsed.repo);
      }
    }
  }
  return [...repos];
}

function resolveRepoLeaf(leafOrFull, knownRepos) {
  const clean = String(leafOrFull ?? "").trim();
  if (!clean) return null;
  if (clean.includes("/")) return clean;
  const lower = clean.toLowerCase();
  const matched = knownRepos.find((r) => r.split("/").pop().toLowerCase() === lower);
  return matched ?? clean;
}

function countDistinctPrNumbers(text) {
  const s = String(text ?? "");
  if (!s) return 0;
  const nums = new Set();
  for (const m of s.matchAll(/https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d+)/gi)) {
    nums.add(Number(m[1]));
  }
  for (const m of s.matchAll(/\b(?:[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+#(\d{2,6})\b/g)) {
    nums.add(Number(m[1]));
  }
  for (const m of s.matchAll(/\b(?:pr|pull request)\s*#?(\d{2,6})\b/gi)) {
    nums.add(Number(m[1]));
  }
  return nums.size;
}

function extractPrFromText(text, knownRepos, projectRepo = null, knownPrsByNumber = null) {
  const str = String(text ?? "");
  const urlMatch = str.match(GITHUB_PR_URL_RE);
  if (urlMatch) {
    const ref = `${urlMatch[1]}#${urlMatch[2]}`;
    return { prRef: ref, prUrl: urlMatch[0], prNumber: Number(urlMatch[2]), fromFallback: false };
  }
  for (const explicitMatch of str.matchAll(new RegExp(EXPLICIT_PR_REF_RE.source, "g"))) {
    const prefix = explicitMatch[1];
    if (!prefix.includes("/") && /^(?:pr|pull|issue|bug|ticket|no|num|number)$/i.test(prefix)) continue;
    const resolvedRepo = resolveRepoLeaf(prefix, knownRepos);
    const ref = `${resolvedRepo}#${explicitMatch[2]}`;
    return {
      prRef: ref,
      prUrl: resolvedRepo.includes("/") ? prUrlForRef(ref) : null,
      prNumber: Number(explicitMatch[2]),
      fromFallback: false
    };
  }
  const bareMatch = str.match(BARE_PR_NUM_RE);
  if (bareMatch) {
    const num = Number(bareMatch[1]);
    const candidates = knownPrsByNumber instanceof Map ? [...(knownPrsByNumber.get(num) ?? [])] : [];
    if (candidates.length === 1) {
      const ref = candidates[0];
      return { prRef: ref, prUrl: prUrlForRef(ref), prNumber: num, fromFallback: false };
    }
    if (candidates.length > 1 && projectRepo && projectRepo.includes("/")) {
      const projLower = projectRepo.toLowerCase();
      const matched = candidates.find((ref) => ref.split("#")[0].toLowerCase() === projLower);
      if (matched) {
        return { prRef: matched, prUrl: prUrlForRef(matched), prNumber: num, fromFallback: false };
      }
    }
    if (candidates.length === 0 && projectRepo && projectRepo.includes("/")) {
      const ref = `${projectRepo}#${bareMatch[1]}`;
      return { prRef: ref, prUrl: prUrlForRef(ref), prNumber: num, fromFallback: true };
    }
    return { prRef: null, prUrl: null, prNumber: num, fromFallback: false };
  }
  return { prRef: null, prUrl: null, prNumber: null, fromFallback: false };
}

// Project detection runs every matcher of every project over the same owner
// turns, reply lines, titles and replies on every build. What one project's
// matchers find in a text depends only on that text and those matchers, so it
// is kept per text. Which project wins is still decided on every call from the
// caller's own list, because pinning and list order break ties and the
// portfolio order changes between scans.
const PROJECT_HITS_MEMO = new BoundedMemo({ maxEntries: 40_000, maxChars: 10_000_000 });
// Small ids for project sets and orders, so a cached entry can be checked
// against the current list with one comparison. Ids are never reused, so
// clearing the map only makes older entries miss.
const PROJECT_LIST_IDS = new Map();
let nextProjectListId = 1;
const projectListInfoByList = new WeakMap();

function projectListId(signature) {
  let id = PROJECT_LIST_IDS.get(signature);
  if (id === undefined) {
    if (PROJECT_LIST_IDS.size >= 256) PROJECT_LIST_IDS.clear();
    id = nextProjectListId;
    nextProjectListId += 1;
    PROJECT_LIST_IDS.set(signature, id);
  }
  return id;
}

// keys[i] identifies what can match for projects[i]: its matchers and exact
// matchers. setId names the set of those regardless of order; orderId also
// covers order, ids and pinning, which decide ties. The list comes from
// collectProjects() for one build and is not changed after that.
function projectListInfo(projects) {
  let info = projectListInfoByList.get(projects);
  if (!info) {
    const keys = projects.map(p => JSON.stringify([[...(p.matchers ?? [])].sort(), [...(p.exactMatchers ?? [])].sort()]));
    info = {
      keys,
      setId: projectListId(JSON.stringify(["set", [...keys].sort()])),
      orderId: projectListId(JSON.stringify(["order", projects.map((p, i) => [p.id, p.pinned, keys[i]])]))
    };
    projectListInfoByList.set(projects, info);
  }
  return info;
}

// Matcher hits for each project key in one text: null when no project is
// named, else a Map from project key to its earliest index, longest matcher,
// whether an exact matcher hit, and how many matchers hit.
function projectHitsInText(str, projects, info) {
  let hits = null;
  const seen = new Set();
  for (let i = 0; i < projects.length; i += 1) {
    const key = info.keys[i];
    if (seen.has(key)) continue;
    seen.add(key);
    const p = projects[i];
    let earliestIdx = Infinity;
    let bestMatcherLen = 0;
    let exactNameHit = false;
    let matchCount = 0;
    const exactSet = new Set((p.exactMatchers ?? []).map((x) => x.toLowerCase()));
    for (const m of p.matchers ?? []) {
      const idx = findTokenMatchIndex(str, m);
      if (idx < 0) continue;
      matchCount += 1;
      if (idx < earliestIdx) earliestIdx = idx;
      if (m.length > bestMatcherLen) bestMatcherLen = m.length;
      if (exactSet.has(m.toLowerCase())) exactNameHit = true;
    }
    if (matchCount > 0) {
      hits ??= new Map();
      hits.set(key, { earliestIdx, bestMatcherLen, exactNameHit, matchCount });
    }
  }
  return hits;
}

function cachedProjectHits(str, projects, info) {
  const cached = PROJECT_HITS_MEMO.get(str);
  if (cached !== undefined && cached.setId === info.setId) return cached.hits;
  return PROJECT_HITS_MEMO.set(str, { setId: info.setId, hits: projectHitsInText(str, projects, info) }).hits;
}

// The projects a text names, best first, in the same order the full matcher
// scan produced: hits are collected in list order, then sorted.
function rankProjectHits(hitsByKey, projects, info) {
  if (!hitsByKey) return [];
  const hits = [];
  for (let i = 0; i < projects.length; i += 1) {
    const stats = hitsByKey.get(info.keys[i]);
    if (stats) hits.push({ proj: projects[i], ...stats });
  }
  hits.sort(compareProjectHits);
  return hits;
}

function compareProjectHits(a, b) {
  // When two projects match at the same/overlapping position (e.g. "SEO" vs "AI-SEO", "Videos" vs "YouTube / Videos"),
  // prefer pinned, longer matcher, exact name hit.
  if (Math.abs(a.earliestIdx - b.earliestIdx) <= 4) {
    if (a.proj.pinned !== b.proj.pinned) return a.proj.pinned ? -1 : 1;
    if (a.bestMatcherLen !== b.bestMatcherLen) return b.bestMatcherLen - a.bestMatcherLen;
    if (a.exactNameHit !== b.exactNameHit) return a.exactNameHit ? -1 : 1;
    return b.matchCount - a.matchCount;
  }
  // If umbrella monorepo "BuildBetter" appears right next to a specific pinned sub-project in the opening line
  // (e.g. "## BuildBetter — BoB email incident" or "BuildBetter AI-SEO"), prefer the specific sub-project.
  if (a.proj.id === "buildbetter" && b.proj.pinned && b.earliestIdx < 100 && a.earliestIdx < 40) return 1;
  if (b.proj.id === "buildbetter" && a.proj.pinned && a.earliestIdx < 100 && b.earliestIdx < 40) return -1;
  // Prefer pinned project when both appear in the opening clause (< 90 chars) and one isn't pinned
  if (a.earliestIdx < 90 && b.earliestIdx < 90 && a.proj.pinned !== b.proj.pinned) {
    return a.proj.pinned ? -1 : 1;
  }
  // Otherwise earliest mention in the text wins!
  if (a.earliestIdx !== b.earliestIdx) return a.earliestIdx - b.earliestIdx;
  if (a.proj.pinned !== b.proj.pinned) return a.proj.pinned ? -1 : 1;
  return b.bestMatcherLen - a.bestMatcherLen;
}

// `cache: false` is for one-off texts (a growing prefix of a long message)
// that would only crowd useful entries out of the memo.
function findBestProjectInText(haystack, projects, { maxDistinctProjects = Infinity, cache = true } = {}) {
  const str = String(haystack ?? "").trim();
  if (!str || !projects.length) return null;
  const info = projectListInfo(projects);
  const hitsByKey = cache ? cachedProjectHits(str, projects, info) : projectHitsInText(str, projects, info);
  if (!hitsByKey) return null;
  const hits = rankProjectHits(hitsByKey, projects, info);
  if (!hits.length) return null;
  if (hits.length > maxDistinctProjects) return null;
  return hits[0].proj;
}

// Require a second self-contained ask and an explicit separation cue or
// distinct targets. "Merge and deploy" remains one outcome; "also, fix
// Project B" becomes a separate request with the same source message ID.
// The result depends only on the text and the project list (including its
// order, which breaks ties between projects), so it is kept per text for that
// list. The array is frozen because later builds share it.
const SPLIT_MEMO = new BoundedMemo({ maxEntries: 10_000, maxChars: 6_000_000 });

function splitOwnerRequests(text, projects) {
  const { orderId } = projectListInfo(projects);
  const cached = SPLIT_MEMO.get(text);
  if (cached !== undefined && cached.orderId === orderId) return cached.parts;
  return SPLIT_MEMO.set(text, { orderId, parts: Object.freeze(splitOwnerRequestsUncached(text, projects)) }).parts;
}

function splitOwnerRequestsUncached(text, projects) {
  if (EXPLICIT_FOLLOWUP_PREFIX_RE.test(text) || SCOPE_CORRECTION_RE.test(text)) return [text];
  const parts = text.replace(/^(\s*\d+)\.[ \t]+(?=\S)/gm, "$1) ").split(/\r?\n|;\s*|(?<=[.!?])\s+(?=[A-Za-z])|,?\s+(?=(?:and\s+)?(?:separately|independently|also)[:,]?\s+)|\s+and\s+(?=(?:(?:please|can you)\s+)?(?:fix|build|create|implement|add|remove|deploy|ship|merge|send|run|update|verify|investigate|check|audit|publish|submit|explain)\b)/i);
  const result = [];
  let current = "";
  let currentWasListItem = false;
  const sharedScope = [];
  // `current` grows part by part, so each value of it is seen once: keep it
  // out of the shared memos (cache: false).
  const targetFor = (value, cache) => ({
    project: findBestProjectInText(value, projects, { cache })?.id,
    ref: value.match(GITHUB_PR_URL_RE)?.slice(1).join("#") ?? value.match(EXPLICIT_PR_REF_RE)?.[0] ?? value.match(BARE_PR_NUM_RE)?.[1],
    thread: value.match(THREAD_KEY_IN_TEXT_RE)?.[1]
  });
  const isAsk = (value, cache) => INDEPENDENT_ASK_RE.test(value)
    || (INDEPENDENT_ASK_RE.test(value.slice(value.indexOf(":") + 1).trim())
      && Boolean(findBestProjectInText(value.split(":")[0], projects, { cache })));
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const listMarker = /^(?:[-*•]|\d+[.)])\s+/;
    const listItem = listMarker.test(trimmed);
    const ask = trimmed.replace(listMarker, "");
    if (/^(?:for (?:both|all)(?: (?:tasks|requests|projects))?|applies to (?:both|all))[:,]/i.test(ask)) {
      sharedScope.push(ask);
      continue;
    }
    // The checks below have no side effects, so they run in the order that
    // skips the costly ones (project and word scans of the whole message so
    // far) unless every cheaper condition already holds.
    const independentListPair = () => {
      if (!listItem || !currentWasListItem
        || /^(?:(?:please|also)\s+)*(?:run|check|verify|confirm|merge|deploy|ship|open (?:a|the) pr)\b/i.test(ask)) return false;
      const currentWords = scopeWordsOf(current);
      return currentWords.length >= 2 && scopeWords(ask).length >= 2
        && overlapCount(currentWords, scopeWords(ask)) === 0;
    };
    const targetsDiffer = () => {
      const a = targetFor(current, false);
      const b = targetFor(ask, true);
      return ["project", "ref", "thread"].some((key) => a[key] && b[key] && a[key].toLowerCase() !== b[key].toLowerCase());
    };
    // Spoken dictation often switches products without a list or a
    // second imperative: "And then for X, the goal is to ...".
    const spokenGoal = /^(?:and\s+)?(?:then\s+)?for\s+(?:the\s+)?[^,.\n]{2,65},\s*(?:i think\s+)?(?:the goal (?:here )?is (?:to )?|(?:let['’]s|we (?:should|need to))\s+)\S/i.test(ask);
    const separate = () => spokenGoal || /^(?:and\s+)?(?:separately|independently)\b/i.test(ask)
      || independentListPair()
      || targetsDiffer();
    if (current && result.length < 15 && (spokenGoal || isAsk(ask, true))
      && (isAsk(current, false) || /[?:—–]/.test(current) || (spokenGoal && /\b(?:allow|please|run|send|build|fix|verify|audit)\b/i.test(current))) && separate()) {
      result.push(current);
      current = ask.replace(/^(?:and\s+)?(?:separately|independently|also)[:,]?\s+/i, "");
      currentWasListItem = listItem;
    } else {
      if (!current) currentWasListItem = listItem;
      current = current ? `${current}\n${trimmed}` : ask;
    }
  }
  if (current) result.push(current);
  // Preserve the actual original wording and punctuation for unsplit asks.
  return result.length > 1 ? result.map(part => [part, ...sharedScope].join("\n")) : [text];
}

function splitReplyForAsk(replyText, ask, siblings, projects) {
  if (!replyText || siblings.length < 2) return replyText;
  const ownProject = findBestProjectInText(ask, projects)?.id;
  const otherProjects = new Set(siblings.filter((part) => part !== ask)
    .map((part) => findBestProjectInText(part, projects)?.id).filter(Boolean));
  const tokens = distinctiveWords(ask).filter(word => !siblings.some(part => part !== ask && distinctiveWords(part).includes(word)));
  return replyText.split(/\r?\n|(?<=[.!?])\s+/).filter((line) => {
    const project = findBestProjectInText(line, projects)?.id;
    if (project && otherProjects.has(project) && project !== ownProject) return false;
    if (ownProject && project === ownProject && !otherProjects.has(project)) return true;
    return overlapCount(tokens, distinctiveWords(line)) >= 2;
  }).join("\n");
}

function exactScopeMatches(text, item) {
  const scope = requestScopeKey(text);
  return Boolean(scope && (scopeKey(item?.originalAsk) === scope || scopeKey(item?.goal) === scope));
}

// Index Active Work rows by the scope key of their original ask and goal, once
// per build, so "every row whose scope exactly matches this request" is one
// lookup instead of a pass over every row. Each list keeps the rows in their
// original order and holds a row once, so it equals
// rows.filter(item => exactScopeMatches(text, item)). Lists are shared:
// callers must copy before sorting.
const NO_ROWS = Object.freeze([]);

function indexActiveWorkByScope(activeWorkItems) {
  const byScope = new Map();
  const add = (key, item) => {
    const rows = byScope.get(key);
    if (rows) rows.push(item);
    else byScope.set(key, [item]);
  };
  for (const item of activeWorkItems) {
    const askKey = scopeKey(item?.originalAsk);
    const goalKey = scopeKey(item?.goal);
    if (askKey) add(askKey, item);
    if (goalKey && goalKey !== askKey) add(goalKey, item);
  }
  return byScope;
}

function exactScopeRows(scopeIndex, text) {
  const scope = requestScopeKey(text);
  return (scope && scopeIndex.get(scope)) || NO_ROWS;
}

// For each word, which of the given texts contain it as a substring, worked
// out once per word for one build. Matching asks this for every request
// against every Active Work goal and thread title, and the same words recur
// across requests. Returns, per text, how many of the words it holds, exactly
// as texts[i].includes(word) would count them (null texts never count).
//
// Request words are runs of [a-z0-9_-] at least four long, so any place one
// occurs inside a text lies inside a maximal run of those characters there.
// The texts are therefore indexed by their runs, and the runs by their
// four-character pieces: only runs holding the word's rarest piece are
// checked with includes(). Any other word falls back to a plain scan.
const INDEXED_WORD_RE = /^[a-z0-9_-]{4,}$/;

function substringHitCounter(texts) {
  const runIds = new Map();
  const runs = [];
  const runTexts = [];
  for (let i = 0; i < texts.length; i += 1) {
    if (typeof texts[i] !== "string") continue;
    for (const run of new Set(texts[i].match(/[a-z0-9_-]{4,}/g) ?? [])) {
      let id = runIds.get(run);
      if (id === undefined) {
        id = runs.length;
        runIds.set(run, id);
        runs.push(run);
        runTexts.push([]);
      }
      runTexts[id].push(i);
    }
  }
  const runsByPiece = new Map();
  for (let id = 0; id < runs.length; id += 1) {
    const run = runs[id];
    const pieces = new Set();
    for (let k = 0; k + 4 <= run.length; k += 1) pieces.add(run.slice(k, k + 4));
    for (const piece of pieces) {
      const list = runsByPiece.get(piece);
      if (list) list.push(id);
      else runsByPiece.set(piece, [id]);
    }
  }
  const textsHolding = (word) => {
    if (typeof word !== "string" || !INDEXED_WORD_RE.test(word)) {
      const hits = [];
      for (let i = 0; i < texts.length; i += 1) {
        if (typeof texts[i] === "string" && texts[i].includes(word)) hits.push(i);
      }
      return hits;
    }
    let candidates = null;
    for (let k = 0; k + 4 <= word.length; k += 1) {
      const list = runsByPiece.get(word.slice(k, k + 4));
      if (!list) return [];
      if (!candidates || list.length < candidates.length) candidates = list;
    }
    const hits = new Set();
    for (const id of candidates) {
      if (runs[id].includes(word)) for (const i of runTexts[id]) hits.add(i);
    }
    return [...hits];
  };
  const hitsByWord = new Map();
  return (words) => {
    const counts = new Int32Array(texts.length);
    for (const word of words) {
      let hits = hitsByWord.get(word);
      if (!hits) {
        hits = textsHolding(word);
        hitsByWord.set(word, hits);
      }
      for (const i of hits) counts[i] += 1;
    }
    return counts;
  };
}

// A PR ref as prMatches compares it.
function prRefForms(ref) {
  const lower = String(ref).toLowerCase();
  const slash = lower.includes("/");
  return { lower, slash, leaf: slash ? lower.split("/").pop() : lower };
}

// For each entry of list, the PR refs refsOf(entry) gives, indexed once per
// build by their lower-case form and their leaf. Returns, for a ref, the
// positions of the entries holding at least one ref that
// prMatches(ref, theirRef) accepts (both set), ascending and each once:
// what a pass over every entry comparing every ref would find. Matching asks
// this for every request, against every Active Work row and thread.
function prRefMatcher(list, refsOf) {
  const byLower = new Map();
  const byLeaf = new Map();
  const add = (map, key, value) => {
    const entries = map.get(key);
    if (entries) entries.push(value);
    else map.set(key, [value]);
  };
  for (let i = 0; i < list.length; i += 1) {
    for (const ref of refsOf(list[i])) {
      if (!ref) continue;
      const { lower, slash, leaf } = prRefForms(ref);
      add(byLower, lower, i);
      add(byLeaf, leaf, { position: i, slash });
    }
  }
  const found = new Map();
  return (ref) => {
    const known = found.get(ref);
    if (known) return known;
    const { lower, slash, leaf } = prRefForms(ref);
    const hits = new Set(byLower.get(lower) ?? NO_ROWS);
    // Equal leaves match unless both refs name a repo.
    for (const entry of byLeaf.get(leaf) ?? NO_ROWS) if (!(slash && entry.slash)) hits.add(entry.position);
    const positions = Object.freeze([...hits].sort((a, b) => a - b));
    found.set(ref, positions);
    return positions;
  };
}

// Per-build lookups for matching requests to Active Work and threads. Built
// from the exact arrays the matchers walk, so positions line up.
function buildMatchIndex({ activeWorkItems, threads }) {
  const byOwner = new Map();
  for (const aw of activeWorkItems) {
    if (!aw) continue;
    const ownerKey = aw.owner?.threadKey ?? aw.ownerThreadKey ?? null;
    if (ownerKey === null) continue;
    const rows = byOwner.get(ownerKey);
    if (rows) rows.push(aw);
    else byOwner.set(ownerKey, [aw]);
  }
  const projectSlugs = new Map();
  let slugAliases = null;
  return {
    scope: indexActiveWorkByScope(activeWorkItems),
    activeWorkWordHits: substringHitCounter(Array.from(activeWorkItems, aw => (aw?.goal
      ? `${aw.goal ?? ""} ${aw.theme ?? ""}`.toLowerCase()
      : null))),
    threadTitleWordHits: substringHitCounter(Array.from(threads, t => (t?.key && t.title
      ? String(t.title).toLowerCase()
      : null))),
    // Rows whose own PR or a PR evidence link matches (findMatchedActiveWork).
    activeWorkWithPr: prRefMatcher(activeWorkItems, aw => (aw
      ? [aw.prRef, ...(Array.isArray(aw.evidenceLinks) ? aw.evidenceLinks.filter(l => l?.kind === "pr").map(l => l.ref) : [])]
      : NO_ROWS)),
    // Rows by the thread that owns them, in their original order. Shared:
    // callers must copy before sorting.
    activeWorkOwnedBy: (threadKey) => byOwner.get(threadKey) ?? NO_ROWS,
    // Threads whose PR or listed PRs match (findMatchedThread).
    threadsWithPr: prRefMatcher(threads, t => [t?.pr?.ref, ...(Array.isArray(t?.prRefs) ? t.prRefs : [])]),
    // An Active Work row's project, as the slug findMatchedActiveWork compares.
    projectSlug: (name, aliasesMap) => {
      if (aliasesMap !== slugAliases) {
        projectSlugs.clear();
        slugAliases = aliasesMap;
      }
      let slug = projectSlugs.get(name);
      if (slug === undefined) {
        slug = slugify(normalizeProjectAlias(name, aliasesMap) || name);
        projectSlugs.set(name, slug);
      }
      return slug;
    }
  };
}

function resolveProjectByName(rawName, projects, aliasesMap) {
  const clean = String(rawName ?? "").trim().replace(/^#/, "");
  if (!clean || clean.toLowerCase() === "general") return null;
  const canonical = normalizeProjectAlias(clean, aliasesMap) || clean;
  const canonId = slugify(canonical);
  const rawId = slugify(clean);
  const found = projects.find((p) => p.id === canonId || p.id === rawId || p.name.toLowerCase() === canonical.toLowerCase());
  if (found) return found;
  return { id: canonId || rawId, name: canonical, pinned: false, repo: null, matchers: [] };
}

function inferProject(text, replyText, projects, matchedThread = null, prRef = null, { state = null, matchedActiveWork = null, aliasesMap = null } = {}) {
  const stripped = stripReplyingToPrefix(text).text;
  const aliases = aliasesMap ?? mergedProjectAliasesMap(null, state);

  // 1. User's own request body (stripped of [Replying to: ...] quote)
  const fromBody = findBestProjectInText(stripped, projects);
  if (fromBody) return fromBody;

  // 2. Full user text (including [Replying to: ...] quote)
  if (text && text !== stripped) {
    const fromFull = findBestProjectInText(text, projects);
    if (fromFull) return fromFull;
  }

  // 3. Explicit thread assignment in state.organization.threadAssignments
  const threadKey = matchedThread?.key ?? null;
  const assignedProj = threadKey ? state?.organization?.threadAssignments?.[threadKey]?.project : null;
  if (assignedProj) {
    const resolved = resolveProjectByName(assignedProj, projects, aliases);
    if (resolved) return resolved;
  }

  // 4. PR repo or Thread repo (with sub-project disambiguation for shared monorepos)
  const prRepo = prRef && prRef.includes("#") ? prRef.split("#")[0].toLowerCase() : null;
  const threadRepo = typeof matchedThread?.repo === "string" ? matchedThread.repo.trim().toLowerCase() : null;
  const candidateRepo = prRepo || threadRepo;
  const replyFirstLine = String(replyText ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? "";
  if (candidateRepo) {
    const leaf = candidateRepo.includes("/") ? candidateRepo.split("/").pop() : candidateRepo;
    const repoMatches = projects.filter((p) => (
      (p.repo && p.repo.toLowerCase() === candidateRepo)
      || p.id === leaf
      || p.matchers.some((m) => m.toLowerCase() === candidateRepo || m.toLowerCase() === leaf)
    ));
    // For shared monorepos (e.g. buildbetter-app/buildbetter), check if thread title or reply heading identifies a specific sub-project
    const threadContext = [matchedThread?.title, replyFirstLine].filter(Boolean).join(" ");
    if (threadContext && (repoMatches.length > 1 || leaf === "buildbetter")) {
      const subMatch = findBestProjectInText(threadContext, projects, { maxDistinctProjects: 2 });
      if (subMatch && subMatch.id !== "buildbetter") return subMatch;
    }
    if (repoMatches.length > 0) {
      const primary = repoMatches.find((p) => p.id === leaf) ?? repoMatches[0];
      return primary;
    }
    const canonLeaf = normalizeProjectAlias(leaf, aliases);
    return { id: slugify(canonLeaf || leaf), name: canonLeaf || leaf, repo: candidateRepo.includes("/") ? candidateRepo : null };
  }

  // 5. Matched Active Work item's customer / project
  if (matchedActiveWork) {
    const awProj = resolveProjectByName(matchedActiveWork.customer || matchedActiveWork.project, projects, aliases);
    if (awProj) return awProj;
  }

  // 6. Supervisor reply opening line / heading (max 2 projects so digests don't leak)
  if (replyFirstLine) {
    const fromHeading = findBestProjectInText(replyFirstLine, projects, { maxDistinctProjects: 2 });
    if (fromHeading) return fromHeading;
  }

  // 7. Full Supervisor reply — ONLY when focused on <= 2 projects (never let a 10-project digest hijack to longest project name!)
  if (replyText) {
    const fromReply = findBestProjectInText(replyText, projects, { maxDistinctProjects: 2 });
    if (fromReply) return fromReply;
  }

  // 8. Linked thread title fallback (even without repo)
  if (matchedThread?.title) {
    const fromThreadTitle = findBestProjectInText(matchedThread.title, projects, { maxDistinctProjects: 2 });
    if (fromThreadTitle) return fromThreadTitle;
  }

  return null;
}

function inferRequestTheme({ text, replyText, project, prRef, matchedThread, matchedActiveWork, state, aliasesMap }) {
  const cleanTheme = (raw) => {
    const t = String(raw ?? "").trim();
    if (!t) return null;
    const lower = t.toLowerCase();
    if (lower === "general" || lower === "general & standalone" || lower === "standalone") return null;
    return t;
  };

  const fromAw = cleanTheme(matchedActiveWork?.theme);
  if (fromAw) return fromAw;

  const assignedTheme = matchedThread?.key
    ? cleanTheme(state?.organization?.threadAssignments?.[matchedThread.key]?.theme)
    : null;
  if (assignedTheme) return assignedTheme;

  const fromThreadField = cleanTheme(matchedThread?.theme);
  if (fromThreadField) return fromThreadField;

  if (matchedThread && Array.isArray(matchedThread.paseoLabels) && matchedThread.paseoLabels.length > 0) {
    const inferredThread = inferSessionTheme(matchedThread, project === "General" ? "" : project, { projectAliases: aliasesMap });
    const t = cleanTheme(inferredThread?.name);
    if (t) return t;
  }

  const stripped = stripReplyingToPrefix(text).text || text;
  const inferred = inferSessionTheme(
    {
      title: stripped,
      snippet: matchedThread?.title || (project !== "General" ? replyText : "") || "",
      prRefs: prRef ? [prRef] : []
    },
    project === "General" ? "" : project,
    { projectAliases: aliasesMap }
  );
  return cleanTheme(inferred?.name);
}

// Word lists are asked for the same request, reply line and sibling text many
// times per build. Callers only read them, and the arrays are frozen because
// the memo shares them.
const DISTINCTIVE_WORDS_MEMO = new BoundedMemo({ maxEntries: 40_000, maxChars: 10_000_000 });
const SCOPE_WORDS_MEMO = new BoundedMemo({ maxEntries: 20_000, maxChars: 6_000_000 });

function distinctiveWords(text) {
  return memoized(DISTINCTIVE_WORDS_MEMO, String(text ?? ""), raw => Object.freeze(distinctiveWordsOf(raw)));
}

function distinctiveWordsOf(text) {
  const words = String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
  return [...new Set(words)];
}

function scopeWords(text) {
  return memoized(SCOPE_WORDS_MEMO, String(text ?? ""), raw => Object.freeze(scopeWordsOf(raw)));
}

// Uncached, for one-off texts that would only crowd the memo.
function scopeWordsOf(text) {
  const withoutLinks = String(text ?? "")
    .replace(new RegExp(THREAD_KEY_IN_TEXT_RE.source, "g"), " ")
    .replace(/https?:\/\/\S+|\b[\w.-]+\/[\w.-]+(?:#\d+)?|#\d+/g, " ");
  return distinctiveWordsOf(withoutLinks).filter(word => !["verified", "confirm", "validate", "complete", "already"].includes(word));
}

// Text can describe an upload, but cannot prove what a reviewer received.
// Require an explicitly verified matching goal or an owner disposition.
function requiresArtifactReceipt(scope) {
  const clauses = String(scope ?? "").split(/\r?\n|(?<=[.!?])\s+|;\s*/);
  return requiresRecordingProof(scope) || clauses.some(clause => {
    const text = clause.trim();
    return text && !/^(?:do not|don't|don’t|never|no|without)\b/i.test(text)
      && (
        /\b(?:upload|submit|resubmit|publish|post|ship|deliver|host|share)\b[^\n.!?]{0,100}\b(?:demo|video|recording|artifact|file|asset|app|application|build|release|store|marketplace|listing|screenshot|screenshots|link|url|document|bundle|package)\b/i.test(text)
        || /\b(?:upload|submit|resubmit|publish|post|ship|deliver|host|share)\b\s+(?:it|this|that|the|a|an|my|our|new|updated)\b/i.test(text)
      );
  });
}

function completionEvidenceCoversScope(scope, reply) {
  const evidence = new Set(scopeWords(reply));
  return scope.split(/\r?\n/).filter(line => line.trim() && !SCOPE_CORRECTION_RE.test(line.trim())).every(line => {
    const expected = scopeWords(line);
    return expected.length > 0 && expected.filter(word => evidence.has(word)).length >= Math.min(2, expected.length);
  });
}

function prMatches(refA, refB, prNum = null) {
  if (refA && refB) {
    const a = String(refA).toLowerCase();
    const b = String(refB).toLowerCase();
    if (a === b) return true;
    const aLeaf = a.includes("/") ? a.split("/").pop() : a;
    const bLeaf = b.includes("/") ? b.split("/").pop() : b;
    if (!(a.includes("/") && b.includes("/")) && aLeaf === bLeaf) return true;
    return false;
  }
  if (!refA && prNum && refB) {
    const num = Number(String(refB).split("#").pop());
    if (Number.isFinite(num) && num === prNum) return true;
  }
  return false;
}

function findMatchedActiveWork({ text, prRef, prNumber, threadKey, project, activeWorkItems = [], aliasesMap = null, matchIndex }) {
  if (!Array.isArray(activeWorkItems) || activeWorkItems.length === 0) return null;

  // Scope identity is stronger than an artifact or shared session.
  const exact = exactScopeRows(matchIndex.scope, text);
  if (exact.length) return [...exact].sort((a, b) => (toMs(b.goalUpdatedAt ?? b.updatedAt) ?? 0) - (toMs(a.goalUpdatedAt ?? a.updatedAt) ?? 0))[0];

  // 1. Exact PR match: the first row whose PR or a PR evidence link matches.
  if (prRef) {
    const byPr = matchIndex.activeWorkWithPr(prRef);
    if (byPr.length) return activeWorkItems[byPr[0]];
  }

  const reqWords = distinctiveWords(text);

  // 2. Exact threadKey match (never mismatch if both have different explicit PRs)
  if (threadKey) {
    const threadMatches = matchIndex.activeWorkOwnedBy(threadKey)
      .filter((aw) => !(prRef && aw.prRef && !prMatches(prRef, aw.prRef, prNumber)));
    if (threadMatches.length === 1) return threadMatches[0];
    if (threadMatches.length > 1) {
      threadMatches.sort((a, b) => {
        const aHits = reqWords.filter((w) => String(a.goal ?? "").toLowerCase().includes(w)).length;
        const bHits = reqWords.filter((w) => String(b.goal ?? "").toLowerCase().includes(w)).length;
        if (aHits !== bHits) return bHits - aHits;
        const aDone = a.outcomeVerified === true || a.state === "done" || a.followThroughState === "done" ? 1 : 0;
        const bDone = b.outcomeVerified === true || b.state === "done" || b.followThroughState === "done" ? 1 : 0;
        if (aDone !== bDone) return bDone - aDone;
        return (toMs(b.updatedAt) ?? 0) - (toMs(a.updatedAt) ?? 0);
      });
      return threadMatches[0];
    }
  }

  // 3. Strong project + goal token overlap
  if (reqWords.length >= 2) {
    const projSlug = project && project !== "General" ? slugify(normalizeProjectAlias(project, aliasesMap) || project) : null;
    // hitCounts[i]: how many request words the goal and theme of row i contain.
    const hitCounts = matchIndex.activeWorkWordHits(reqWords);
    let best = null;
    let bestScore = 0;
    for (let i = 0; i < activeWorkItems.length; i += 1) {
      const aw = activeWorkItems[i];
      if (!aw?.goal) continue;
      const hits = hitCounts[i];
      // Fewer than two hits never qualifies, whatever the project.
      if (hits < 2) continue;
      if (prRef && aw.prRef && !prMatches(prRef, aw.prRef, prNumber)) continue;
      const awProj = aw.customer || aw.project || "";
      const awSlug = awProj ? matchIndex.projectSlug(awProj, aliasesMap) : null;
      const sameProj = Boolean(projSlug && awSlug && projSlug === awSlug);
      const minHits = sameProj ? 2 : 3;
      if (hits < minHits) continue;
      const score = hits * 10 + (sameProj ? 8 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = aw;
      }
    }
    if (best) return best;
  }

  return null;
}

function findMatchedThread({ text, replyText, prRef, prNumber, project, threads, threadsByKey, matchIndex }) {
  // 1. Explicit threadKey mentioned in reply or request
  const keysIn = value => [...new Set([...String(value ?? "").matchAll(new RegExp(THREAD_KEY_IN_TEXT_RE.source, "g"))].map(match => match[1]))];
  const requestKeys = keysIn(text);
  const replyKeys = keysIn(replyText);
  const explicitKey = requestKeys.length === 1 ? requestKeys[0]
    : (requestKeys.length === 0 && replyKeys.length === 1 && !FAILED_HANDOFF_RE.test(replyText) ? replyKeys[0] : null);
  if (explicitKey) {
    const found = threadsByKey.get(explicitKey);
    if (found) return { thread: found, quality: "explicit" };
    return { thread: { key: explicitKey, title: explicitKey, state: null }, quality: "explicit" };
  }

  // 2. Match by PR ref: the one thread whose PRs match.
  if (prRef) {
    const byPr = matchIndex.threadsWithPr(prRef);
    if (byPr.length === 1) return { thread: threads[byPr[0]], quality: "pr" };
  }

  // 3. Only an actual scope match can borrow an Active Work owner.
  const exactOwners = new Set(exactScopeRows(matchIndex.scope, text)
    .map(item => item.owner?.threadKey ?? item.ownerThreadKey).filter(Boolean));
  if (exactOwners.size === 1) {
    const key = [...exactOwners][0];
    return { thread: threadsByKey.get(key) ?? { key, title: key, state: null }, quality: "active_work" };
  }
  const reqWords = distinctiveWords(text);

  // 4. Strong topic overlap on live threads (preferring same project; never cross-contaminating repos on weak 2-word overlap)
  if (reqWords.length >= 2) {
    let best = null;
    let bestScore = 0;
    const reqRepoLower = project?.repo ? String(project.repo).toLowerCase() : null;
    // hitCounts[i]: how many request words the title of thread i contains.
    const hitCounts = matchIndex.threadTitleWordHits(reqWords);
    for (let i = 0; i < threads.length; i += 1) {
      const t = threads[i];
      if (!t?.key || !t.title) continue;
      const hits = hitCounts[i];
      if (hits < 2) continue;
      const threadRepoLower = String(t.repo ?? "").toLowerCase();
      const sameProject = Boolean(project && (
        (reqRepoLower && threadRepoLower === reqRepoLower)
        || threadRepoLower.includes(project.id)
        || String(t.workspace ?? "").toLowerCase().includes(project.id)
      ));
      // If request belongs to a known repo and candidate thread is from a different repo, require >= 3 strong hits
      if (reqRepoLower && threadRepoLower && threadRepoLower !== reqRepoLower && hits < 3) continue;
      let score = hits * 10;
      if (sameProject) score += 8;
      if (t.state === "running" || t.state === "waiting-ci" || t.state === "needs-human") score += 2;
      if (score > bestScore) {
        bestScore = score;
        best = t;
      }
    }
    if (best) return { thread: best, quality: "topic" };
  }
  return { thread: null, quality: null };
}

function isPrMerged(prRef, matchedThread, state) {
  if (!prRef) return false;
  if (prMatches(prRef, matchedThread?.pr?.ref) && String(matchedThread?.pr?.state ?? "").toUpperCase() === "MERGED") return true;
  const term = state?.terminalPrs;
  if (term && typeof term === "object") {
    const lower = String(prRef).toLowerCase();
    for (const [k, v] of Object.entries(term)) {
      if (prMatches(k, lower) && String(v?.state ?? "").toUpperCase() === "MERGED") {
        return true;
      }
    }
  }
  return false;
}

function extractConfirmationCodes(text) {
  const codes = new Set();
  const str = String(text ?? "");
  if (!str) return codes;
  for (const m of str.matchAll(REPLY_CONFIRM_CODE_RE)) {
    const code = m[1] || m[2];
    if (code) codes.add(code);
  }
  return codes;
}

function replyActuallyNeedsOwner(replyText) {
  const raw = String(replyText ?? "").trim();
  if (!raw) return false;
  if (extractConfirmationCodes(raw).size > 0) return true;
  // Strip short quoted phrases like "37 waiting on you" so quoting a status label doesn't false-positive.
  const withoutQuotes = raw.replace(/["“][^"”\n]{1,90}["”]/g, " ");
  // Check sentence-by-sentence so a polite optional offer doesn't mask a real blocking ask in another sentence,
  // and a polite optional offer by itself never triggers waiting_on_you.
  const segments = withoutQuotes.split(/(?<=[.!?\n])\s+/);
  for (const seg of segments) {
    if (!seg.trim()) continue;
    if (REPLY_NO_ACTION_NEEDED_RE.test(seg) && extractConfirmationCodes(seg).size === 0) continue;
    if (REPLY_POLITE_OFFER_RE.test(seg) && !REPLY_NEEDS_OWNER_BLOCKING_RE.test(seg)) continue;
    if (REPLY_NEEDS_OWNER_BLOCKING_RE.test(seg)) return true;
  }
  return false;
}

function replyConfirmsCompletion(replyText) {
  const raw = String(replyText ?? "").trim();
  if (!raw) return false;
  if (FAILED_HANDOFF_RE.test(raw)) return false;
  if (REPLY_IN_PROGRESS_RE.test(raw)) return false;
  const hasCompletion = REPLY_SHIPPED_RE.test(raw) || REPLY_COMPLETED_DIRECTLY_RE.test(raw);
  if (!hasCompletion) return false;
  // Reject when the reply explicitly says it is NOT merged/live/done/resolved yet (unless another sentence clearly confirms completion).
  const sentences = raw.split(/(?<=[.!?\n])\s+/);
  let positiveSentence = false;
  for (const s of sentences) {
    if (!s.trim()) continue;
    if (REPLY_NEGATED_COMPLETION_RE.test(s)) continue;
    if (REPLY_SHIPPED_RE.test(s) || REPLY_COMPLETED_DIRECTLY_RE.test(s)) {
      positiveSentence = true;
      break;
    }
  }
  return positiveSentence;
}

function findAssistantReplyForUserIdx(rawList, userIdx, usedReplyIndices = null) {
  const msg = rawList[userIdx];
  const msgId = msg?.id ?? null;
  const msgReqId = msg?.requestId ?? msg?.metadata?.requestId ?? null;
  const conversationKey = messageConversationKey(msg);
  const replyParts = [];
  let replyAt = null;

  // Pass 1: exact reply correlation across nearby messages (handles parallel lanes!)
  if (msgId || msgReqId) {
    for (let k = userIdx + 1; k < Math.min(rawList.length, userIdx + 12); k += 1) {
      const cand = rawList[k];
      if (!cand || cand.role !== "assistant") continue;
      if (messageConversationKey(cand) !== conversationKey) continue;
      const replyTo = cand.metadata?.replyToMessageId ?? cand.metadata?.inReplyTo ?? cand.replyToMessageId ?? null;
      const candReqId = cand.requestId ?? cand.metadata?.requestId ?? null;
      const exactMatch = (msgId && replyTo && replyTo === msgId) || (msgReqId && candReqId && candReqId === msgReqId);
      if (exactMatch) {
        const rText = messageText(cand);
        if (rText) {
          replyParts.push(rText);
          replyAt = messageTimestampIso(cand) ?? replyAt;
          usedReplyIndices?.add(k);
        }
      }
    }
  }

  // Pass 2: fallback to immediate assistant replies before the next user turn
  // (skipping any reply explicitly correlated to a DIFFERENT user message)
  if (!replyParts.length) {
    for (let k = userIdx + 1; k < rawList.length && rawList[k]?.role !== "user"; k += 1) {
      if (usedReplyIndices?.has(k)) continue;
      const cand = rawList[k];
      if (!cand || cand.role !== "assistant") continue;
      if (messageConversationKey(cand) !== conversationKey) continue;
      const replyTo = cand.metadata?.replyToMessageId ?? cand.metadata?.inReplyTo ?? cand.replyToMessageId ?? null;
      if (replyTo && msgId && replyTo !== msgId) continue;
      const rText = messageText(cand);
      if (rText) {
        replyParts.push(rText);
        replyAt = messageTimestampIso(cand) ?? replyAt;
        usedReplyIndices?.add(k);
      }
    }
  }

  return {
    replyText: replyParts.join("\n\n"),
    replyAt
  };
}

// Combined Supervisor intake contains the main conversation and native coding
// chats. Confirmation and consolidation must remain inside their source chat.
function messageConversationKey(message) {
  return String(
    message?.metadata?.chatId
    ?? message?.metadata?.conversationId
    ?? message?.conversationId
    ?? message?.chatId
    ?? "devices:supervisor:main"
  );
}

function buildSuggestedActions({ stage, status, questionId, handoffConfirmed, summary, project, prRef, threadKey, deliveryUncertain = false, dispatchKnown = false }) {
  if (stage === "done") return [];
  const contextParts = [];
  if (summary) contextParts.push(`"${summary}"`);
  if (project && project !== "General") contextParts.push(`project: ${project}`);
  if (prRef) contextParts.push(`PR: ${prRef}`);
  if (threadKey) contextParts.push(`thread: ${threadKey}`);
  const contextSuffix = contextParts.length > 0 ? `: ${contextParts.join(" · ")}` : ".";
  const topicLabel = summary || prRef || (project && project !== "General" ? project : "this request");

  const actions = [];
  if (questionId) {
    actions.push({
      id: "review",
      label: "Review Decision",
      kind: "review_decision",
      prompt: null
    });
  } else if (deliveryUncertain || (dispatchKnown && ["blocked", "retrying", "unblocking"].includes(status))) {
    actions.push({
      id: "verify_delivery",
      label: deliveryUncertain ? "Check Delivery" : "Check Existing Work",
      kind: "nudge",
      prompt: `Check the source receipt and existing thread for my earlier request without sending or retrying it${contextSuffix}`
    });
  } else if (!handoffConfirmed || status === "blocked" || status === "retrying" || status === "unblocking") {
    actions.push({
      id: "retry",
      label: "Retry Handoff",
      kind: "retry",
      prompt: `Retry and follow through on my earlier request${contextSuffix}`
    });
  } else if (stage === "waiting_on_you") {
    actions.push({
      id: "nudge",
      label: "Nudge Supervisor",
      kind: "nudge",
      prompt: `Check progress on my earlier request and push the owning agent forward${contextSuffix}`
    });
  }

  if (stage === "moving_forward" || stage === "waiting_on_you") {
    actions.push({
      id: "ask_update",
      label: "Ask for Status",
      kind: "nudge",
      prompt: `Give me a quick concrete status update on: ${topicLabel}${prRef && !topicLabel.includes(prRef) ? ` (${prRef})` : ""}`
    });
  }

  return actions;
}

function normalizeOverrideStatus(raw) {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (clean === "reopened") return "reopen";
  return REQUEST_STATUS_VALUES.includes(clean) ? clean : null;
}

function resolveBestOverride(mergedIds, overrideMap) {
  let best = null;
  let bestMs = -1;
  for (const mid of mergedIds) {
    const ov = overrideMap?.[mid];
    if (!ov) continue;
    const norm = normalizeOverrideStatus(ov.status);
    if (!norm) continue;
    const ms = toMs(ov.updatedAt) ?? 0;
    if (!best || ms >= bestMs) {
      best = { ...ov, status: norm };
      bestMs = ms;
    }
  }
  return best;
}

function isManuallyClosedBefore(item, candidateCreatedMs, overrideMap) {
  const ov = resolveBestOverride(item._mergedIds ?? [item.id], overrideMap);
  if (!ov) return false;
  if (ov.status !== "done" && ov.status !== "dismissed") return false;
  const ovMs = toMs(ov.updatedAt);
  if (ovMs === null || candidateCreatedMs === null) return true;
  return ovMs <= candidateCreatedMs;
}

function evaluateLifecycle({
  entry,
  prRef,
  prIsActive = Boolean(prRef),
  matchedThread,
  threadKey = matchedThread?.key ?? null,
  matchedActiveWork,
  questionId,
  resolvedQuestionMatched,
  handoffConfirmed,
  replyNeedsOwner,
  override,
  state,
  isStatusCheckOnly = false,
  preserveOngoingWork = false,
  allowReportedVerification = true,
  scopeText = entry.text,
  scopeUpdatedAt = entry.createdAt,
  explicitOwnerPrRef = null,
  verificationScope = entry.text,
  deliveryReceipt = false,
  nowMs = Date.now()
}) {
  const overrideStatus = override ? normalizeOverrideStatus(override.status) : null;
  const hasReply = Boolean(entry.replyText && entry.replyText.trim());
  const confirmReplyHasText = Boolean(entry.confirmationReplyText && entry.confirmationReplyText.trim());
  const effectiveReplyText = confirmReplyHasText ? entry.confirmationReplyText : entry.replyText;
  const effectiveReplyNeedsOwner = replyNeedsOwner && !entry.ownerConfirmedAfter && !resolvedQuestionMatched;

  const strippedText = stripReplyingToPrefix(entry.text).text;
  const isInfoOrStatusQuery = (isStatusCheckOnly || INFO_OR_STATUS_QUERY_RE.test(strippedText))
    && !IMPERATIVE_ACTION_RE.test(strippedText);

  const threadState = String(matchedThread?.state ?? "").toLowerCase();
  const threadIsLive = ACTIVE_THREAD_STATES.has(threadState);
  const reqCreatedMs = toMs(scopeUpdatedAt);
  const verifiedAtMs = toMs(matchedActiveWork?.verifiedAt);
  const activeWorkDone = matchedActiveWork?.outcomeVerified === true
    && matchedActiveWork?.kind !== "standing"
    && exactScopeMatches(verificationScope, { goal: matchedActiveWork.goal })
    && (verifiedAtMs === null || reqCreatedMs === null || verifiedAtMs >= reqCreatedMs)
    && (!matchedActiveWork.verifiedAt || (matchedActiveWork.goalUpdatedAt == null
      || verifiedAtMs >= (toMs(matchedActiveWork.goalUpdatedAt) ?? 0)));
  const mergeScope = scopeText.replace(GITHUB_PR_URL_RE, "#123").replace(EXPLICIT_PR_REF_RE, "#123");
  const mergeOnly = explicitOwnerPrRef && prRef && prMatches(explicitOwnerPrRef, prRef)
    && MERGE_ONLY_ASK_RE.test(mergeScope.trim()) && !MERGE_PLUS_RE.test(mergeScope.replace(/^.*?go ahead and\s+/i, ""));
  const merged = isPrMerged(prRef, matchedThread, state);
  const deliveryUncertain = !deliveryReceipt && Boolean(NO_NEW_EFFECT_RE.test(effectiveReplyText));
  const affirmativeScope = scopeText.split(/\r?\n|;\s*|(?<=[.!?])\s+/)
    .filter(clause => !/^(?:for (?:both|all)(?: [^,:]+)?[:,]\s*)?(?:do not|don['’]t|never|no)\s+/i.test(clause.trim()))
    .join("\n");
  const verifiedDirectly = !requiresArtifactReceipt(affirmativeScope)
    && replyConfirmsCompletion(effectiveReplyText)
    && DIRECT_VERIFICATION_RE.test(effectiveReplyText)
    && DIRECT_RESULT_RE.test(effectiveReplyText)
    && completionEvidenceCoversScope(affirmativeScope, effectiveReplyText)
    && !OUTSTANDING_REPLY_RE.test(effectiveReplyText)
    && !deliveryUncertain
    && !REPLY_HANDED_OFF_RE.test(effectiveReplyText)
    && !scopeText.split(/\r?\n|;\s*|(?<=[.!?])\s+/).some(clause =>
      /\b(?:do not|don['’]t|never|no)\s+(?:deploy|ship|publish|send|install)\b/i.test(clause)
      && EVIDENCE_RULES.some(([requested, evidence]) => requested.test(clause)
        && effectiveReplyText.split(/\r?\n|(?<=[.!?])\s+|;\s*/).some(line => evidence.test(line)
          && !/\b(?:not|never|no|without)\b/i.test(line))))
    && EVIDENCE_RULES.every(([requested, evidence]) => !requested.test(affirmativeScope) || evidence.test(effectiveReplyText));

  let stage;
  let status;
  let statusReason;
  let closedBy = null;

  // 1. Explicit owner overrides ALWAYS win (including manual reopen!)
  const explicitPostMergeProdOrArtifact = requiresArtifactReceipt(affirmativeScope)
    || /\b(?:prod(?:uction)?|app\s+store|play\s+store|testflight|marketplace)\b/i.test(affirmativeScope);
  const autoCloseOnMerge = merged && (mergeOnly || !explicitPostMergeProdOrArtifact);
  const STALE_UNTHREADED_CLOSE_MS = 72 * 60 * 60_000;
  const STALLED_IDLE_THREAD_MS = 24 * 60 * 60_000;
  const effectiveNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const reqAgeMs = reqCreatedMs !== null ? Math.max(0, effectiveNowMs - reqCreatedMs) : 0;
  const threadLastMs = toMs(matchedThread?.lastActivityAt ?? matchedThread?.lastAgentAt ?? null);
  const threadIdleMs = threadLastMs !== null ? Math.max(0, effectiveNowMs - threadLastMs) : 0;
  const unthreadedAndUnbound = !matchedThread && !threadKey && !prIsActive && questionId == null && !effectiveReplyNeedsOwner && !overrideStatus;
  const threadSettledCleanly = Boolean(
    matchedThread
    && (
      matchedThread.archived === true
      || ((threadState === "done" || threadState === "completed") && threadIdleMs > STALE_UNTHREADED_CLOSE_MS)
    )
    && questionId == null
    && !effectiveReplyNeedsOwner
    && !overrideStatus
  );
  const threadIdleTooLong = Boolean(
    matchedThread
    && !threadIsLive
    && (threadState === "idle" || threadState === "idle-no-pr")
    && threadIdleMs > STALLED_IDLE_THREAD_MS
    && questionId == null
    && !overrideStatus
  );
  if (overrideStatus === "done") {
    stage = "done";
    status = "done";
    closedBy = "owner_override";
    statusReason = override.note ? clampText(redactSecrets(override.note), 160) : "Marked done by owner";
  } else if (overrideStatus === "dismissed") {
    stage = "done";
    status = "dismissed";
    closedBy = "owner_override";
    statusReason = override.note ? clampText(redactSecrets(override.note), 160) : "Dismissed by owner";
  } else if (overrideStatus === "not_a_request") {
    stage = "not_a_request";
    status = "not_a_request";
    closedBy = "owner_not_a_request";
    statusReason = override.note ? clampText(redactSecrets(override.note), 160) : "Hidden as not a request";
  } else if (overrideStatus === "moving_forward") {
    stage = "moving_forward";
    status = "moving_forward";
    statusReason = override.note ? clampText(redactSecrets(override.note), 160) : "Marked moving forward by owner";
  } else if (overrideStatus === "waiting_on_you" || overrideStatus === "open" || overrideStatus === "reopen") {
    stage = "waiting_on_you";
    status = "waiting_on_you";
    statusReason = override.note ? clampText(redactSecrets(override.note), 160) : "Reopened by owner — needs follow-through";
  } else if (questionId != null) {
    stage = "waiting_on_you";
    status = "waiting_on_you";
    statusReason = "Open #needs-you decision waiting on your answer";
  } else if (effectiveReplyNeedsOwner) {
    stage = "waiting_on_you";
    status = "waiting_on_you";
    statusReason = "Supervisor reply is waiting on your input or confirmation";
  } else if (!preserveOngoingWork && isInfoOrStatusQuery && (handoffConfirmed || hasReply) && !threadIsLive
    && !deliveryUncertain && !REPLY_HANDED_OFF_RE.test(effectiveReplyText) && !REPLY_IN_PROGRESS_RE.test(effectiveReplyText)) {
    stage = "done";
    status = "done";
    closedBy = "auto_answered";
    statusReason = "Answered by Supervisor";
  } else if (activeWorkDone) {
    stage = "done";
    status = "done";
    closedBy = "auto_active_work";
    statusReason = matchedActiveWork.verifiedOutcome
      ? clampText(`Goal verified: ${redactSecrets(matchedActiveWork.verifiedOutcome)}`, 160)
      : "Linked Active Work goal verified";
  } else if (autoCloseOnMerge) {
    stage = "done";
    status = "done";
    closedBy = "auto_pr_merged";
    statusReason = mergeOnly ? "Requested PR merge verified" : "Linked PR merged";
  } else if (allowReportedVerification && handoffConfirmed && !threadIsLive && verifiedDirectly && !isStatusCheckOnly) {
    stage = "done";
    status = "done";
    closedBy = "auto_shipped";
    statusReason = "Supervisor reported direct verification of the requested outcome";
  } else if (threadSettledCleanly) {
    stage = "stalled";
    status = "stalled";
    closedBy = null;
    statusReason = "Linked session ended with no proof of completion — verify or confirm Done";
  } else if (unthreadedAndUnbound && !preserveOngoingWork && reqAgeMs > STALE_UNTHREADED_CLOSE_MS) {
    stage = "stalled";
    status = "stalled";
    closedBy = null;
    statusReason = "No active session linked after 72h — stalled, needs follow-up or close-out";
  } else if (deliveryUncertain) {
    stage = "moving_forward";
    status = "unblocking";
    statusReason = "Delivery is unconfirmed — check the source before sending again";
  } else if (merged) {
    stage = "moving_forward";
    status = "moving_forward";
    statusReason = "Linked PR merged — requested outcome still needs verification";
  } else if (!handoffConfirmed && FAILED_HANDOFF_RE.test(effectiveReplyText)) {
    stage = "moving_forward";
    status = "retrying";
    statusReason = clampText(`Handoff failed — needs retry after checking delivery. ${summarizeReply(effectiveReplyText)}`, 160);
  } else if (entry.ownerConfirmedAfter) {
    stage = "moving_forward";
    status = handoffConfirmed ? "moving_forward" : "retrying";
    statusReason = confirmReplyHasText
      ? clampText(`Confirmed by you — ${summarizeReply(entry.confirmationReplyText)}`, 160)
      : (handoffConfirmed ? "Confirmed by you — delivery recorded" : "Confirmed by you — delivery is still unverified");
  } else if (!handoffConfirmed) {
    stage = "moving_forward";
    status = "retrying";
    statusReason = hasReply
      ? "Supervisor handoff needs retry — tap Retry or let Supervisor follow up"
      : "No Supervisor reply recorded — tap Retry";
  } else if (threadState === "running" || threadState === "waiting-ci") {
    stage = "moving_forward";
    status = "moving_forward";
    statusReason = threadState === "waiting-ci"
      ? "Linked session is waiting on CI"
      : "Linked session is actively running";
  } else if (threadState === "infra-blocked" || threadState === "stopped" || threadState === "pr-not-ready") {
    stage = "moving_forward";
    status = "unblocking";
    statusReason = clampText(`Agent snagged — Supervisor unblocking: ${redactSecrets(matchedThread.reason || matchedThread.state)}`, 160);
  } else if (threadIdleTooLong) {
    stage = "stalled";
    status = "stalled";
    statusReason = "Linked session idle >24h — needs nudge or close-out";
  } else if (REPLY_HANDED_OFF_RE.test(effectiveReplyText)) {
    stage = "moving_forward";
    status = "moving_forward";
    statusReason = "Handed off to agent — waiting on agent";
  } else {
    stage = "moving_forward";
    status = "moving_forward";
    statusReason = "Waiting on agent follow-through — confirm Done if finished";
  }

  const readyToVerify = stage === "moving_forward"
    && status === "moving_forward"
    && threadState !== "running"
    && threadState !== "waiting-ci"
    && Boolean(
      threadState === "idle"
      || threadState === "idle-no-pr"
      || threadState === "completed"
      || REPLY_SHIPPED_RE.test(entry.replyText)
      || (confirmReplyHasText && REPLY_SHIPPED_RE.test(entry.confirmationReplyText))
    );

  const acceptanceEvidence = closedBy === "auto_pr_merged"
    ? { kind: "pr_merge", ref: prRef }
    : closedBy === "auto_active_work"
      ? { kind: "verified_goal", ref: matchedActiveWork.id, observedAt: matchedActiveWork.verifiedAt ?? null }
      : closedBy === "auto_shipped"
        ? { kind: "reported_verification", summary: clampText(redactSecrets(effectiveReplyText), 800), observedAt: entry.confirmationReplyAt ?? entry.replyAt ?? null }
        : null;
  return { stage, status, statusReason, closedBy, readyToVerify, deliveryUncertain, acceptanceEvidence };
}

function overlapCount(wordsA, wordsB) {
  if (!wordsA.length || !wordsB.length) return 0;
  const setB = new Set(wordsB);
  let n = 0;
  for (const w of wordsA) {
    if (setB.has(w)) n += 1;
  }
  return n;
}

// The root and most recent message bracket a retry burst. A reply can
// target any attempt, even on older rows that only kept its request hash.
function hasSourceMessage(row, id) {
  return Boolean(id && (row.rootMessageId === id || row.messageId === id
    || row.turns?.some(turn => turn.messageId === id || turn.attemptMessageIds?.includes(id))
    || (!row.isSplit && row.mergedIds?.includes("req_" + shortHash(id)))));
}

function findConsolidationTarget(itemB, livingThreads, overrideMap) {
  const bMs = toMs(itemB.createdAt);
  const bIsExplicitFollowup = EXPLICIT_FOLLOWUP_PREFIX_RE.test(itemB._rawText);
  const bReplyTopic = stripReplyingToPrefix(itemB._rawText).replyTopic || "";
  const bRefWords = distinctiveWords(`${itemB._rawText} ${bReplyTopic}`);

  // Search newest-updated living threads first
  for (let i = livingThreads.length - 1; i >= 0; i -= 1) {
    const itemA = livingThreads[i];
    if (itemA.conversationKey !== itemB.conversationKey) continue;
    // Independent asks from one source turn can never absorb one another.
    if (itemA.rootMessageId && itemA.rootMessageId === itemB.rootMessageId) continue;
    const bReplyTo = itemB._entry.replyToMessageId;
    const bThreadRoot = itemB._entry.threadRootId;
    const exactReply = hasSourceMessage(itemA, bReplyTo);
    const exactThreadRoot = Boolean(bThreadRoot && hasSourceMessage(itemA, bThreadRoot));
    const exactLink = exactReply || exactThreadRoot;
    const linkId = exactReply ? bReplyTo : (exactThreadRoot ? bThreadRoot : null);
    const sourceSiblings = exactLink ? livingThreads.filter(item => hasSourceMessage(item, linkId)) : [];
    const targetsAnotherSibling = sourceSiblings.length > 1 && !(
      (itemB.project !== "General" && itemB.project === itemA.project && sourceSiblings.filter(item => item.project === itemA.project).length === 1)
      || (itemB.threadKey && itemB.threadKey === itemA.threadKey && sourceSiblings.filter(item => item.threadKey === itemA.threadKey).length === 1)
      || (itemB.prRef && prMatches(itemB.prRef, itemA.prRef) && sourceSiblings.filter(item => prMatches(itemB.prRef, item.prRef)).length === 1)
    );
    if (targetsAnotherSibling) continue;

    // Hard guardrails: NEVER fold clearly different explicit PRs, threadKeys, or ticket/issue numbers
    if (itemA.prRef && itemB.prRef && !prMatches(itemA.prRef, itemB.prRef)) continue;
    if (itemA.threadKey && itemB.threadKey && itemA.threadKey !== itemB.threadKey) continue;
    const ticketA = String(itemA._rawText ?? "").match(EXPLICIT_TICKET_NUM_RE)?.[1] ?? null;
    const ticketB = String(itemB._rawText ?? "").match(EXPLICIT_TICKET_NUM_RE)?.[1] ?? null;
    if (ticketA && ticketB && ticketA !== ticketB) continue;

    // Never fold into a thread manually closed before B arrived
    if (isManuallyClosedBefore(itemA, bMs, overrideMap)) continue;
    if (exactLink) return itemA;

    const aRefMs = toMs(itemA.updatedAt) ?? toMs(itemA.createdAt);
    const gapMs = bMs !== null && aRefMs !== null ? bMs - aRefMs : null;
    if (gapMs !== null && gapMs < -60_000) continue;

    if (SCOPE_CORRECTION_RE.test(stripReplyingToPrefix(itemB._rawText).text) && i === livingThreads.length - 1
      && gapMs !== null && gapMs <= CONSOLIDATE_BURST_SHORT_MS
      && (itemB.project === "General" || itemA.project === itemB.project)
      && (sourceSiblings.length <= 1 && !(itemA._entry.isSplit && itemB.project === "General"))) return itemA;

    // Rule 1: Explicit card follow-up / reply-to within 24h
    if (bIsExplicitFollowup && (gapMs === null || gapMs <= CONSOLIDATE_REPLY_WINDOW_MS)) {
      const aSummaryLower = String(itemA.summary ?? "").toLowerCase();
      const bTextLower = String(itemB._rawText ?? "").toLowerCase();
      const samePr = Boolean(itemA.prRef && itemB.prRef && prMatches(itemA.prRef, itemB.prRef));
      const sameThread = Boolean(itemA.threadKey && itemB.threadKey && itemA.threadKey === itemB.threadKey);
      const summaryHit = aSummaryLower.length >= 12 && bTextLower.includes(aSummaryLower.slice(0, 40));
      const aTopicWords = distinctiveWords(`${itemA.summary} ${itemA._rawText} ${itemA.lastReply ?? ""}`);
      const wordOverlap = overlapCount(bRefWords, aTopicWords);
      const sameNamedProj = itemA.project !== "General" && itemA.project === itemB.project;
      if (samePr || sameThread || summaryHit || wordOverlap >= 2 || (sameNamedProj && !/^\s*\[Replying to:/i.test(itemB._rawText))) {
        return itemA;
      }
    }

    const sameScopeTerms = overlapCount(scopeWords(itemA._rawText), scopeWords(itemB._rawText));
    const scopedFollowup = bIsExplicitFollowup
      || SCOPE_CORRECTION_RE.test(stripReplyingToPrefix(itemB._rawText).text)
      || INFO_OR_STATUS_QUERY_RE.test(stripReplyingToPrefix(itemB._rawText).text);

    // Sharing an artifact or session cannot turn a new ask into a correction.
    if (itemA.prRef && itemB.prRef && prMatches(itemA.prRef, itemB.prRef) && (scopedFollowup || sameScopeTerms >= 2)) {
      if (gapMs === null || gapMs <= CONSOLIDATE_PR_WINDOW_MS) {
        return itemA;
      }
    }

    const differentNamedProjects = itemA.project !== "General" && itemB.project !== "General" && itemA.project !== itemB.project;
    if (differentNamedProjects) continue;

    // Rule 3: Same strong threadKey within 48h (never fold weak topic-only thread matches across unrelated asks)
    if (itemA.threadKey && itemB.threadKey && itemA.threadKey === itemB.threadKey) {
      const strongThreadMatch = itemA._matchQuality !== "topic" && itemB._matchQuality !== "topic";
      if (strongThreadMatch && (gapMs === null || gapMs <= CONSOLIDATE_THREAD_WINDOW_MS)) {
        if (scopedFollowup || sameScopeTerms >= 2) {
          return itemA;
        }
      }
    }

    // Rule 4: Back-to-back burst on same non-"General" project (or same non-null theme)
    // within 90 min (or <= 6h with >= 2 overlapping distinctive words or same theme).
    const sameNamedProject = itemA.project !== "General" && itemA.project === itemB.project;
    const sameTheme = Boolean(itemA.theme && itemB.theme && itemA.theme === itemB.theme);
    const aStartMs = toMs(itemA.createdAt);
    const totalSpanMs = bMs !== null && aStartMs !== null ? bMs - aStartMs : null;

    if ((sameNamedProject || sameTheme) && gapMs !== null && gapMs <= CONSOLIDATE_BURST_LONG_MS && (totalSpanMs === null || totalSpanMs <= 12 * HOUR_MS)) {
      const shared = sameScopeTerms;

      // Avoid folding an unrelated new work item into an already-shipped/merged task unless words overlap
      const aAlreadyShipped = itemA.stage === "done"
        && ["auto_pr_merged", "auto_active_work", "auto_shipped"].includes(itemA.closedBy);
      if (aAlreadyShipped && shared < 2) continue;

      if (sameNamedProject) {
        if (shared >= 2 || (gapMs <= CONSOLIDATE_BURST_SHORT_MS && /^also\b/i.test(itemB._rawText) && shared >= 1)) return itemA;
      } else if (sameTheme) {
        // When project is General (or one is General and one is named), require genuine topical overlap
        // so unrelated General items sharing a broad theme don't falsely merge.
        const bothGeneral = itemA.project === "General" && itemB.project === "General";
        if (bothGeneral && gapMs <= CONSOLIDATE_BURST_SHORT_MS && shared >= 1) return itemA;
        if (bothGeneral && shared >= 2) return itemA;
      }
    }
  }
  return null;
}

export function buildOwnerRequestsLedger({
  messages = [],
  state = null,
  portfolio = null,
  activeWork = null,
  overrides = {},
  captured = {},
  retryParents = null,
  recordCaptured = null,
  followThroughWatches = [],
  limit = 250,
  statusFilter = null,
  projectFilter = null,
  windowDays = 14,
  filterByWindow = false,
  now = Date.now(),
  ownerDirective = null,
  isDirectiveTurn = null
} = {}) {
  const nowMs = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const days = Math.max(1, Math.min(90, Number(windowDays) || 14));
  const cutoffMs = nowMs - days * DAY_MS;

  const aliasesMap = mergedProjectAliasesMap(portfolio, state);
  const projects = collectProjects(portfolio, state);
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const threads = [];
  const threadsByKey = new Map();
  const addThread = (t) => {
    if (!t?.key || t.excluded) return;
    if (!threadsByKey.has(t.key)) {
      threadsByKey.set(t.key, t);
      threads.push(t);
    }
  };
  for (const t of Array.isArray(state?.snapshot?.threads) ? state.snapshot.threads : []) addThread(t);
  for (const p of Array.isArray(portfolio?.projects) ? portfolio.projects : []) {
    for (const t of Array.isArray(p?.threads) ? p.threads : []) addThread(t);
  }
  const knownPrsByNumber = collectKnownPrsByNumber({ threads, portfolio, state });
  const openPrRefSet = collectOpenPrRefSet({ threads, portfolio });
  const hasLiveFleetContext = threads.length > 0 || openPrRefSet.size > 0;
  const isPrActiveInFleet = (ref) => Boolean(ref) && (!hasLiveFleetContext || openPrRefSet.has(String(ref).toLowerCase()));
  const knownRepos = collectKnownRepos(projects, threads, knownPrsByNumber);

  const openQuestions = [];
  const resolvedQuestions = [];
  const seenOpenQ = new Set();
  const seenResolvedQ = new Set();
  const addQ = (q) => {
    if (!q?.id) return;
    const st = String(q.status ?? "open").toLowerCase();
    if (st === "open") {
      if (seenOpenQ.has(q.id)) return;
      seenOpenQ.add(q.id);
      openQuestions.push(q);
    } else if (st === "resolved" || st === "answered" || st === "dismissed") {
      if (seenResolvedQ.has(q.id)) return;
      seenResolvedQ.add(q.id);
      resolvedQuestions.push(q);
    }
  };
  for (const q of Array.isArray(state?.questions) ? state.questions : []) addQ(q);
  for (const p of Array.isArray(portfolio?.projects) ? portfolio.projects : []) {
    for (const q of Array.isArray(p?.openQuestions) ? p.openQuestions : []) addQ(q);
  }

  const activeWorkItems = [
    ...(Array.isArray(activeWork?.items) ? activeWork.items : (Array.isArray(activeWork) ? activeWork : [])),
    ...(Array.isArray(portfolio?.projects) ? portfolio.projects.flatMap((p) => p.activeWork ?? []) : [])
  ];
  const matchIndex = buildMatchIndex({ activeWorkItems, threads });

  // Pair each substantive owner request with its matching Supervisor reply
  // (preferring explicit replyToMessageId / requestId correlation so parallel
  // turns never cross-contaminate replies or PR numbers), collapsing consecutive
  // retry copies of the exact same message.
  const rawList = Array.isArray(messages) ? messages : [];
  const usedReplyIndices = new Set();
  const paired = [];
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const msg = rawList[idx];
    if (!msg || msg.role !== "user") continue;
    const cleaned = messageText(msg);
    const tsIso = messageTimestampIso(msg);
    const tsMs = toMs(tsIso);
    if (tsMs !== null && tsMs < cutoffMs) continue;
    if (isDirectiveTurn?.(msg, cleaned) || !isSubstantiveOwnerRequest(msg, cleaned)) continue;

    const msgId = msg.id ?? null;
    const { replyText, replyAt } = findAssistantReplyForUserIdx(rawList, idx, usedReplyIndices);

    // Track whether a later owner turn confirmed a confirmation/input prompt
    // (e.g. "Say 'yes 261'" followed by "yes 261", or "yes" / "approved" / "go ahead" / "do it" within 2h).
    const askedCodes = extractConfirmationCodes(replyText);
    const askedForOwner = Boolean(replyText && (replyActuallyNeedsOwner(replyText) || askedCodes.size > 0));
    let ownerConfirmedAfter = false;
    let confirmationAt = null;
    let confirmationReplyText = "";
    let confirmationReplyAt = null;
    if (askedForOwner) {
      const baseMs = toMs(replyAt) ?? tsMs;
      let allowGenericConfirm = true;
      for (let cIdx = idx + 1; cIdx < rawList.length; cIdx += 1) {
        const later = rawList[cIdx];
        if (!later || later.role !== "user") continue;
        if (messageConversationKey(later) !== messageConversationKey(msg)) continue;
        const laterText = messageText(later).trim();
        if (!laterText) continue;
        const laterIso = messageTimestampIso(later);
        const laterMs = toMs(laterIso);
        const withinWindow = baseMs === null || laterMs === null
          ? (cIdx - idx <= 10)
          : (laterMs >= baseMs && laterMs - baseMs <= CONFIRM_WINDOW_MS);
        if (!withinWindow) allowGenericConfirm = false;

        let matchedConfirmation = false;
        if (askedCodes.size > 0) {
          for (const code of askedCodes) {
            const negatedRe = new RegExp(`\\b(?:no|nope|n|skip|skipped|cancel|stop|dismiss|dismissed)\\s+${escapeRe(code)}\\b`, "i");
            if (negatedRe.test(laterText)) continue;
            const codeRe = new RegExp(`\\b${escapeRe(code)}\\b`);
            if (codeRe.test(laterText) && (OWNER_CONFIRM_MSG_RE.test(laterText) || OWNER_AFFIRM_WORD_RE.test(laterText))) {
              matchedConfirmation = true;
              break;
            }
          }
        }
        if (!matchedConfirmation && allowGenericConfirm && OWNER_CONFIRM_MSG_RE.test(laterText) && !/\d{1,6}/.test(laterText)) {
          matchedConfirmation = true;
        }

        if (matchedConfirmation) {
          ownerConfirmedAfter = true;
          confirmationAt = laterIso;
          const confirmReply = findAssistantReplyForUserIdx(rawList, cIdx, null);
          if (confirmReply.replyText) {
            confirmationReplyText = confirmReply.replyText;
            confirmationReplyAt = confirmReply.replyAt;
          }
          break;
        }

        // If another substantive request intervened and itself asked for owner input,
        // stop applying a later generic "yes" to this earlier turn.
        if (allowGenericConfirm && isSubstantiveOwnerRequest(later, laterText)) {
          const laterReply = findAssistantReplyForUserIdx(rawList, cIdx, null);
          if (laterReply.replyText && (replyActuallyNeedsOwner(laterReply.replyText) || extractConfirmationCodes(laterReply.replyText).size > 0)) {
            allowGenericConfirm = false;
          }
        }
        if (!allowGenericConfirm && askedCodes.size === 0) break;
      }
    }

    const normalizedText = normalizeForDedup(cleaned);
    const entry = {
      messageId: msgId,
      sourceMessageId: msgId,
      replyToMessageId: msg.metadata?.replyToMessageId ?? msg.replyToMessageId ?? null,
      threadRootId: msg.metadata?.threadRootId ?? msg.threadRootId ?? null,
      createdAt: tsIso ?? new Date(nowMs).toISOString(),
      updatedAt: confirmationReplyAt ?? confirmationAt ?? replyAt ?? tsIso ?? new Date(nowMs).toISOString(),
      text: cleaned,
      normalizedText,
      replyText,
      replyAt,
      ownerConfirmedAfter,
      confirmationAt,
      confirmationReplyText,
      confirmationReplyAt,
      attemptMessageIds: msgId ? [msgId] : [],
      attempts: 1,
      conversationKey: messageConversationKey(msg)
    };

    const prev = paired[paired.length - 1];
    if (prev && prev.normalizedText === normalizedText) {
      // Collapse consecutive retry into 1 request keeping latest attempt & reply
      paired[paired.length - 1] = {
        ...entry,
        sourceMessageId: prev.sourceMessageId,
        createdAt: prev.createdAt,
        conversationKey: prev.conversationKey,
        attemptMessageIds: [...prev.attemptMessageIds, ...entry.attemptMessageIds],
        attempts: prev.attempts + 1
      };
    } else {
      paired.push(entry);
    }
  }

  const overrideMap = overrides && typeof overrides === "object" ? overrides : {};

  // Phase 1: Initial enrichment (chronological oldest -> newest)
  const scoped = paired.flatMap((entry) => {
    const parts = splitOwnerRequests(entry.text, projects);
    return parts.map((text, partIndex) => ({
      ...entry,
      text,
      isSplit: parts.length > 1,
      partIndex,
      replyText: splitReplyForAsk(entry.replyText, text, parts, projects),
      confirmationReplyText: splitReplyForAsk(entry.confirmationReplyText, text, parts, projects),
      ...(parts.length > 1 ? { ownerConfirmedAfter: false, confirmationAt: null } : {})
    }));
  });
  const enriched = scoped.map((entry) => {
    const sourceSeed = entry.sourceMessageId || `${entry.createdAt}|${entry.normalizedText}`;
    const idSeed = entry.partIndex ? `${sourceSeed}|scope:${entry.partIndex}` : sourceSeed;
    const id = `req_${shortHash(String(idSeed))}`;
    const requestIds = entry.attemptMessageIds.length > 1
        ? entry.attemptMessageIds.map(mid => "req_" + shortHash(entry.partIndex ? mid + "|scope:" + entry.partIndex : mid))
        : [id];

    // Initial project guess (before thread match) to help resolve bare PR #N
    const initialProj = inferProject(entry.text, entry.replyText, projects, null, null, { state, aliasesMap });
    const prFromReq = extractPrFromText(entry.text, knownRepos, initialProj?.repo ?? null, knownPrsByNumber);
    // Do not scrape a single PR out of a failed reply or a broad multi-PR status digest when the request named no PR.
    const replyIsFailed = Boolean(entry.replyText && FAILED_HANDOFF_RE.test(entry.replyText));
    const replyIsMultiPrDigest = !prFromReq.prRef && !prFromReq.prNumber && countDistinctPrNumbers(entry.replyText) >= 2;
    const prFromReply = (!replyIsFailed && !replyIsMultiPrDigest)
      ? extractPrFromText(entry.replyText, knownRepos, initialProj?.repo ?? null, knownPrsByNumber)
      : { prRef: null, prUrl: null, prNumber: null, fromFallback: false };
    const preferReplyPr = Boolean(prFromReq.fromFallback && prFromReply.prRef && !prFromReply.fromFallback);
    let prRef = (preferReplyPr ? prFromReply.prRef : (prFromReq.prRef ?? prFromReply.prRef)) ?? null;
    let prUrl = (preferReplyPr ? prFromReply.prUrl : (prFromReq.prUrl ?? prFromReply.prUrl)) ?? null;
    const prNumber = (preferReplyPr ? prFromReply.prNumber : (prFromReq.prNumber ?? prFromReply.prNumber)) ?? null;

    const sentTargets = [...new Set(followThroughWatches.filter(watch => watch?.threadKey
      && watch.originMessageId && entry.attemptMessageIds.includes(watch.originMessageId)
      && (!entry.isSplit || watch.threadKey === entry.text.match(THREAD_KEY_IN_TEXT_RE)?.[1]
        || normalizeForDedup(watch.directiveSummary) === normalizeForDedup(entry.text)))
      .map(watch => watch.threadKey))];
    const saved = captured?.[id];
    const retainedReceipt = saved?.matchQuality === "receipt" && saved.threadKey
      && normalizeForDedup(saved.text) === normalizeForDedup(clampText(redactSecrets(entry.text), 4000)) ? saved.threadKey : null;
    const deliveryThreads = [...new Set([...(saved?.deliveryThreads ?? []), ...sentTargets])];
    const sourceThreadKey = deliveryThreads.length === 1 ? deliveryThreads[0] : (deliveryThreads.length === 0 ? retainedReceipt : null);
    const threadMatch = deliveryThreads.length > 1 ? { thread: null, quality: null } : sourceThreadKey
      ? { thread: threadsByKey.get(sourceThreadKey) ?? { key: sourceThreadKey }, quality: "receipt" }
      : findMatchedThread({
      text: entry.text,
      replyText: entry.replyText,
      prRef,
      prNumber,
      project: initialProj,
      threads,
      threadsByKey,
      matchIndex
    });
    const matchedThread = threadMatch.thread;
    const matchQuality = threadMatch.quality;

    // Only inherit a thread's PR ref when matched explicitly, by PR, or via active_work —
    // NEVER attach an unrelated PR onto a general request from a weak "topic" overlap.
    const allowThreadPrInherit = ["explicit", "pr", "active_work", "receipt"].includes(matchQuality);
    if (!prRef && matchedThread?.pr?.ref && allowThreadPrInherit) {
      prRef = matchedThread.pr.ref;
      prUrl = matchedThread.pr.url ?? prUrlForRef(prRef);
    } else if (prRef && !prUrl && prRef.includes("/")) {
      prUrl = prUrlForRef(prRef);
    }

    const threadKey = matchQuality === "topic" ? null : (matchedThread?.key ?? null);
    const matchedActiveWork = findMatchedActiveWork({
      text: entry.text,
      prRef,
      prNumber,
      threadKey,
      project: initialProj?.name ?? null,
      activeWorkItems,
      aliasesMap,
      matchIndex
    });

    const finalProj = inferProject(entry.text, entry.replyText, projects, matchedThread, prRef, {
      state,
      matchedActiveWork,
      aliasesMap
    });
    const project = finalProj?.name ?? "General";
    const theme = inferRequestTheme({
      text: entry.text,
      replyText: entry.replyText,
      project,
      prRef,
      matchedThread,
      matchedActiveWork,
      state,
      aliasesMap
    });
    const threadTitle = matchedThread?.title ? clampText(redactSecrets(matchedThread.title), 120) : null;

    const matchedQuestion = openQuestions.find((q) => {
      if (q.kind === "work-blocker") return Boolean(matchedActiveWork?.id && q.meta?.workId === matchedActiveWork.id && exactScopeMatches(entry.text, matchedActiveWork));
      if (threadKey && (q.threadKey === threadKey || (Array.isArray(q.threadKeys) && q.threadKeys.includes(threadKey)))) {
        return true;
      }
      if (prRef && q.prRef && prMatches(prRef, q.prRef, prNumber)) return true;
      return false;
    }) ?? null;
    const questionId = matchedQuestion?.id ?? null;

    const reqCreatedMs = toMs(entry.createdAt);
    const resolvedQuestionMatched = !questionId && resolvedQuestions.some((q) => {
      const matchLink = (threadKey && (q.threadKey === threadKey || (Array.isArray(q.threadKeys) && q.threadKeys.includes(threadKey))))
        || (prRef && q.prRef && prMatches(prRef, q.prRef, prNumber));
      if (!matchLink) return false;
      const resMs = toMs(q.resolvedAt ?? q.answeredAt ?? q.updatedAt ?? q.closedAt);
      return resMs === null || reqCreatedMs === null || resMs >= reqCreatedMs;
    });

    const hasReply = Boolean(entry.replyText && entry.replyText.trim());
    const confirmReplyHasText = Boolean(entry.confirmationReplyText && entry.confirmationReplyText.trim());
    const confirmReplyFailed = confirmReplyHasText && FAILED_HANDOFF_RE.test(entry.confirmationReplyText);
    const handoffConfirmed = Boolean(sourceThreadKey) || (entry.ownerConfirmedAfter
      ? (confirmReplyHasText && !confirmReplyFailed)
      : (hasReply && !FAILED_HANDOFF_RE.test(entry.replyText)));
    const replyNeedsOwner = Boolean(entry.replyText && replyActuallyNeedsOwner(entry.replyText));

    const override = resolveBestOverride([id], overrideMap);
    const lifecycle = evaluateLifecycle({
      entry,
      prRef,
      prIsActive: isPrActiveInFleet(prRef),
      matchedThread,
      threadKey,
      matchedActiveWork,
      questionId,
      resolvedQuestionMatched,
      handoffConfirmed,
      replyNeedsOwner,
      override,
      state,
      explicitOwnerPrRef: prFromReq.prRef,
      deliveryReceipt: Boolean(sourceThreadKey),
      nowMs: now
    });

    const summary = summarizeRequest(entry.text);
    const lastReply = summarizeReply(confirmReplyHasText ? entry.confirmationReplyText : entry.replyText);

    return {
      id,
      rootMessageId: entry.sourceMessageId,
      deliveryThreads,
      messageId: entry.messageId,
      createdAt: entry.createdAt,
      updatedAt: override?.updatedAt && (toMs(override.updatedAt) ?? 0) > (toMs(entry.updatedAt) ?? 0)
        ? override.updatedAt
        : entry.updatedAt,
      text: clampText(redactSecrets(entry.text), 4000),
      scopeTurns: [{ id, text: redactSecrets(entry.text), at: entry.createdAt }],
      scopeUpdatedAt: entry.createdAt,
      summary,
      latestSummary: summary,
      project,
      theme,
      prRef,
      prUrl,
      threadKey,
      threadTitle,
      questionId,
      handoffConfirmed,
      readyToVerify: lifecycle.readyToVerify,
      deliveryUncertain: lifecycle.deliveryUncertain,
      ...(entry.ownerConfirmedAfter ? { ownerConfirmedAfter: true } : {}),
      attempts: entry.attempts,
      turnCount: 1,
      mergedIds: requestIds,
      turns: [{
        id,
        messageId: entry.messageId,
        ...(entry.attemptMessageIds.length > 1 ? { attemptMessageIds: entry.attemptMessageIds } : {}),
        summary,
        createdAt: entry.createdAt,
        replySummary: lastReply
      }],
      stage: !override && saved?.stage === "closed_without_proof"
        ? "closed_without_proof"
        : (!override && (saved?.stage === "not_a_request" || saved?.triage?.isRequest === false)
          ? "not_a_request"
          : lifecycle.stage),
      status: !override && saved?.stage === "closed_without_proof"
        ? "closed_without_proof"
        : (!override && (saved?.stage === "not_a_request" || saved?.triage?.isRequest === false)
          ? "not_a_request"
          : lifecycle.status),
      closedBy: !override && saved?.stage === "closed_without_proof"
        ? (saved.closedBy ?? null)
        : (!override && (saved?.stage === "not_a_request" || saved?.triage?.isRequest === false)
          ? (saved.closedBy ?? "triage_not_a_request")
          : lifecycle.closedBy),
      ...(saved?.closedWithoutProofFrom ? { closedWithoutProofFrom: saved.closedWithoutProofFrom } : {}),
      ...(saved?.migratedAt ? { migratedAt: saved.migratedAt } : {}),
      ...(saved?.triage ? { triage: saved.triage } : {}),
      acceptanceEvidence: lifecycle.acceptanceEvidence,
      statusReason: lifecycle.statusReason,
      lastReply,
      ...(override ? { ownerOverride: { status: override.status, updatedAt: override.updatedAt ?? null, note: override.note ?? null } } : {}),
      // Internal consolidation metadata (stripped before returning)
      // Suppression uses explicit identities, not the softer linking
      // heuristic used to suggest a related project or session.
      _directiveTargets: ownerDirective ? [{
        requestIds: [id, entry.messageId],
        threadKey: matchQuality === "explicit" ? threadKey : null,
        prRef: prFromReq.fromFallback ? null : prFromReq.prRef,
        project: findBestProjectInText(entry.text, projects, { maxDistinctProjects: 1 })?.name
      }] : null,
      _rawText: entry.text,
      _entry: entry,
      _matchedThread: matchedThread,
      _matchQuality: matchQuality,
      _matchedActiveWork: matchedActiveWork,
      _resolvedQuestionMatched: resolvedQuestionMatched,
      _explicitOwnerPrRef: prFromReq.prRef,
      _sourceThreadKey: sourceThreadKey,
      _replyNeedsOwner: replyNeedsOwner,
      conversationKey: entry.conversationKey,
      _mergedIds: [...requestIds]
    };
  });

  // Rehydrate the last captured scope when bounded source history rotates.
  // A surviving child is already represented in that scope, so don't turn it
  // into a second commitment. Keep the original request and override identity.
  const liveIds = new Set(enriched.map(item => item.id));
  const recoveredChildIds = new Set();
  const recoveryRows = [];
  for (const cap of Object.values(captured ?? {})) {
    const ids = cap?.mergedIds ?? (cap?.id ? [cap.id] : []);
    if (!cap?.id || liveIds.has(cap.id)) continue;
    const override = resolveBestOverride(ids, overrideMap);
    if (!override && isCapturedNoiseRow(cap)) continue;
    const legacyUnproven = ["auto_thread_done", "auto_superseded", "auto_verified_stale"].includes(cap.closedBy)
      || (cap.closedBy === "auto_shipped" && requiresArtifactReceipt([cap.text, ...(cap.scopeTurns ?? []).map(t => t.text)].join("\n")))
      || (["auto_pr_merged", "auto_shipped", "auto_active_work"].includes(cap.closedBy) && !cap.scopeTurns);
    const changedAcceptance = cap.acceptanceEvidence?.kind === "verified_goal" && activeWorkItems.some(item =>
      item.id === cap.acceptanceEvidence.ref && (item.outcomeVerified !== true || (
        toMs(item.goalUpdatedAt) != null && toMs(cap.acceptanceEvidence.observedAt) != null
          && toMs(item.goalUpdatedAt) > toMs(cap.acceptanceEvidence.observedAt))));
    // A hold is a display disposition, not an outcome. The owner can lift
    // it long after the original turn leaves the conversation window.
    const checkControl = Boolean(cap.ownerDirective && ownerDirective);
    if (!checkControl && !legacyUnproven && !changedAcceptance && (cap.stage === "done" || cap.stage === "closed_without_proof") && (toMs(cap.updatedAt) ?? 0) < cutoffMs && (!override || ["done", "dismissed"].includes(override.status))) continue;
    for (const child of ids) recoveredChildIds.add(child);
    const scopeTurns = cap.scopeTurns?.length ? cap.scopeTurns : [{ id: cap.id, text: cap.text ?? cap.summary ?? "", at: cap.createdAt }];
    const entry = { text: scopeTurns.at(-1)?.text ?? "", createdAt: cap.scopeUpdatedAt ?? cap.createdAt, replyText: cap.lastReply ?? "", ownerConfirmedAfter: cap.ownerConfirmedAfter === true, isSplit: cap.isSplit === true, conversationKey: cap.conversationKey ?? "devices:supervisor:main" };
    const matchedThread = cap.threadKey ? threadsByKey.get(cap.threadKey) ?? null : null;
    const matchedActiveWork = exactScopeRows(matchIndex.scope, scopeTurns.at(-1)?.text)[0] ?? null;
    const currentWatch = followThroughWatches.filter(watch => watch?.threadKey && watch.originMessageId
      && hasSourceMessage(cap, watch.originMessageId)
      && (!cap.isSplit || watch.threadKey === cap.threadKey
        || normalizeForDedup(watch.directiveSummary) === normalizeForDedup(cap.text)));
    const receiptKeys = new Set([...(cap.deliveryThreads ?? []), ...currentWatch.map(watch => watch.threadKey)]);
    const sourceThreadKey = receiptKeys.size === 1 ? [...receiptKeys][0] : (cap.matchQuality === "receipt" ? cap.threadKey : null);
    const questionId = openQuestions.find(q => q.id === cap.questionId
      || (matchedActiveWork?.id && q.kind === "work-blocker" && q.meta?.workId === matchedActiveWork.id)
      || (sourceThreadKey && q.threadKey === sourceThreadKey))?.id ?? null;
    const preservedClosedWithoutProof = cap.stage === "closed_without_proof" && !override;
    const preservedNotARequest = (cap.stage === "not_a_request" || cap.triage?.isRequest === false) && !override;
    const refresh = !preservedClosedWithoutProof && !preservedNotARequest
      && (checkControl || override || cap.stage !== "done" || legacyUnproven || changedAcceptance);
    const lifecycle = preservedClosedWithoutProof
      ? {
          stage: "closed_without_proof",
          status: "closed_without_proof",
          closedBy: cap.closedBy ?? null,
          statusReason: cap.statusReason ?? "Previously closed without proof — review under Done if still needed",
          readyToVerify: false,
          deliveryUncertain: false,
          acceptanceEvidence: null
        }
      : preservedNotARequest
        ? {
            stage: "not_a_request",
            status: "not_a_request",
            closedBy: cap.closedBy ?? "triage_not_a_request",
            statusReason: cap.statusReason ?? "Hidden as not a request",
            readyToVerify: false,
            deliveryUncertain: false,
            acceptanceEvidence: null
          }
        : refresh ? evaluateLifecycle({
      entry, prRef: cap.prRef, prIsActive: isPrActiveInFleet(cap.prRef), matchedThread,
      threadKey: sourceThreadKey ?? cap.threadKey ?? null,
      matchedActiveWork, questionId,
      handoffConfirmed: Boolean(sourceThreadKey || cap.handoffConfirmed), replyNeedsOwner: replyActuallyNeedsOwner(entry.replyText),
      override, state, scopeText: scopeTurns.map(turn => turn.text).join("\n"),
      scopeUpdatedAt: cap.scopeUpdatedAt ?? cap.createdAt,
      // A stored summary is useful for display, never fresh direct verification.
      isStatusCheckOnly: false, preserveOngoingWork: false, allowReportedVerification: false,
      explicitOwnerPrRef: cap.explicitOwnerPrRef ?? null,
      deliveryReceipt: Boolean(sourceThreadKey),
      nowMs: now
    }) : cap;
    recoveryRows.push({
      ...cap, ...lifecycle, scopeTurns, questionId, deliveryThreads: [...receiptKeys],
      text: cap.text ?? cap.summary ?? "",
      rootMessageId: cap.rootMessageId ?? cap.messageId ?? null,
      latestSummary: cap.latestSummary ?? cap.summary,
      handoffConfirmed: Boolean(sourceThreadKey || cap.handoffConfirmed),
      threadKey: sourceThreadKey ?? cap.threadKey ?? null,
      threadTitle: (sourceThreadKey ? threadsByKey.get(sourceThreadKey)?.title : null) ?? cap.threadTitle ?? null,
      deliveryUncertain: !sourceThreadKey && Boolean(cap.deliveryUncertain || lifecycle.deliveryUncertain),
      turns: [...(cap.turns ?? [])], mergedIds: [...ids],
      updatedAt: (toMs(override?.updatedAt) ?? 0) > (toMs(cap.updatedAt) ?? 0) ? override.updatedAt : cap.updatedAt,
      ...(override ? { ownerOverride: { status: override.status, note: override.note ?? null, updatedAt: override.updatedAt ?? null } } : {}),
      // A persisted turn can outlive the visible conversation. Recheck the
      // original per-turn keys, never an inferred project or stale quiet flag.
      _directiveTargets: ownerDirective ? scopeTurns.map(turn => ({
        requestIds: [turn.id, ...(cap.turns ?? []).filter(row => row.id === turn.id).flatMap(row => row.attemptMessageIds ?? [row.messageId]),
          ...(turn.id === cap.id ? [cap.rootMessageId] : [])].filter(Boolean),
        threadKey: cap.matchQuality === "explicit" && scopeTurns.length === 1 ? cap.threadKey : null,
        prRef: scopeTurns.length === 1 ? cap.explicitOwnerPrRef : null,
        project: findBestProjectInText(turn.text, projects, { maxDistinctProjects: 1 })?.name
      })) : null,
      _retainedDirective: !ownerDirective && cap.ownerDirective ? { kind: cap.ownerDirective } : null,
      _entry: entry, _rawText: cap.text ?? cap.summary ?? "",
      _matchedThread: matchedThread, _matchedActiveWork: matchedActiveWork,
      _matchQuality: sourceThreadKey ? "receipt" : cap.matchQuality ?? null, _mergedIds: [...ids],
      _sourceThreadKey: sourceThreadKey,
      conversationKey: entry.conversationKey,
      _explicitOwnerPrRef: cap.explicitOwnerPrRef ?? null
    });
  }

  // Consolidate retained scope and new source turns in chronological order.
  const liveEnriched = enriched.filter(item => !recoveredChildIds.has(item.id));
  const ordered = [...recoveryRows, ...liveEnriched]
    .sort((a, b) => (toMs(a.createdAt) ?? 0) - (toMs(b.createdAt) ?? 0));
  const retainedIds = new Set(recoveryRows.map(item => item.id));
  const living = [];
  for (const itemB of ordered) {
    if (retainedIds.has(itemB.id)) {
      living.push(itemB);
      continue;
    }
    // A source turn captured before this invocation can be the first
    // attempt of the same burst. Keep its full scope, identity and receipts.
    const retryId = retryParents?.get(itemB.rootMessageId);
    const retry = retryId && !itemB._entry.isSplit && living.find(item => item.id === retryId);
    if (retry) {
      retry._mergedIds.push(...itemB._mergedIds);
      retry.mergedIds = [...retry._mergedIds];
      retry.turns = retry.turns.map(turn => turn.id !== retry.id ? turn : {
        ...turn, messageId: itemB.messageId,
        attemptMessageIds: [...new Set([retry.rootMessageId, ...(turn.attemptMessageIds ?? []),
          retry.messageId, ...itemB._entry.attemptMessageIds].filter(Boolean))]
      });
      retry.messageId = itemB.messageId;
      retry.attempts = (retry.attempts ?? 1) + itemB.attempts;
      retry.updatedAt = itemB.updatedAt;
      retry._directiveTargets?.push(...itemB._directiveTargets);
      continue;
    }
    const targetA = findConsolidationTarget(itemB, living, overrideMap);
    if (!targetA) {
      living.push(itemB);
      continue;
    }

    // Fold B into living thread A
    targetA._directiveTargets?.push(...itemB._directiveTargets);
    targetA._mergedIds.push(...itemB._mergedIds);
    targetA.deliveryThreads = [...new Set([...(targetA.deliveryThreads ?? []), ...itemB.deliveryThreads])];
    targetA.mergedIds = [...targetA._mergedIds];
    targetA.messageId = itemB.messageId;
    targetA.turnCount += 1;
    targetA.latestSummary = itemB.summary;
    targetA.attempts = Math.max(targetA.attempts, itemB.attempts);

    if ((toMs(itemB.updatedAt) ?? 0) > (toMs(targetA.updatedAt) ?? 0)) {
      targetA.updatedAt = itemB.updatedAt;
    }
    if (targetA.project === "General" && itemB.project !== "General") {
      targetA.project = itemB.project;
    }
    if (!targetA.theme && itemB.theme) {
      targetA.theme = itemB.theme;
    }
    if (!targetA.prRef && itemB.prRef) {
      targetA.prRef = itemB.prRef;
      targetA.prUrl = itemB.prUrl;
    }
    if (!targetA.threadKey && itemB.threadKey) {
      targetA.threadKey = itemB.threadKey;
      targetA.threadTitle = itemB.threadTitle;
      targetA._matchedThread = itemB._matchedThread;
      targetA._matchQuality = itemB._matchQuality;
    } else if (itemB._matchedThread && (!targetA._matchedThread || itemB._matchQuality === "explicit" || itemB._matchQuality === "pr")) {
      targetA._matchedThread = itemB._matchedThread;
      targetA._matchQuality = itemB._matchQuality;
      if (itemB.threadTitle) targetA.threadTitle = itemB.threadTitle;
    }
    if (itemB._matchedActiveWork) {
      targetA._matchedActiveWork = itemB._matchedActiveWork;
    }
    targetA.questionId = itemB.questionId ?? targetA.questionId;
    targetA._resolvedQuestionMatched = Boolean(targetA._resolvedQuestionMatched || itemB._resolvedQuestionMatched);
    if (itemB.lastReply) {
      targetA.lastReply = itemB.lastReply;
    }

    targetA.turns.push({
      id: itemB.id,
      messageId: itemB.messageId,
      ...(itemB._entry.attemptMessageIds.length > 1 ? { attemptMessageIds: itemB._entry.attemptMessageIds } : {}),
      summary: itemB.summary,
      createdAt: itemB.createdAt,
      replySummary: itemB.lastReply
    });
    if (targetA.turns.length > MAX_TURNS_SAVED) {
      targetA.turns = targetA.turns.slice(-MAX_TURNS_SAVED);
    }

    // Re-evaluate lifecycle using B as the latest substantive turn:
    // B resolves any earlier replyNeedsOwner on A, while preventing a pure status-check follow-up B
    // from falsely auto-closing an ongoing work thread A as "auto_answered".
    const bIsStatusCheck = STATUS_CHECK_FOLLOWUP_RE.test(itemB._rawText)
      || (INFO_OR_STATUS_QUERY_RE.test(stripReplyingToPrefix(itemB._rawText).text)
        && !IMPERATIVE_ACTION_RE.test(stripReplyingToPrefix(itemB._rawText).text));
    if (!bIsStatusCheck) {
      targetA.scopeTurns.push(...itemB.scopeTurns);
      targetA.scopeUpdatedAt = itemB.scopeUpdatedAt;
    }
    targetA._explicitOwnerPrRef ??= itemB._explicitOwnerPrRef;
    if (itemB._sourceThreadKey) targetA._sourceThreadKey = itemB._sourceThreadKey;
    if (!bIsStatusCheck && targetA._entry.isSplit) itemB._entry.isSplit = true;
    const aWasOngoingWork = targetA.stage !== "done"
      || Boolean(targetA.prRef && openPrRefSet.has(String(targetA.prRef).toLowerCase()));
    const mergedOverride = resolveBestOverride(targetA._mergedIds, overrideMap);
    const effectiveHandoff = itemB.handoffConfirmed || Boolean(targetA._sourceThreadKey)
      || (bIsStatusCheck && targetA.handoffConfirmed);

    const updatedLifecycle = evaluateLifecycle({
      entry: itemB._entry,
      prRef: targetA.prRef,
      prIsActive: isPrActiveInFleet(targetA.prRef),
      matchedThread: targetA._matchedThread,
      threadKey: targetA.threadKey ?? targetA._sourceThreadKey ?? null,
      matchedActiveWork: targetA._matchedActiveWork,
      questionId: targetA.questionId,
      resolvedQuestionMatched: targetA._resolvedQuestionMatched,
      handoffConfirmed: effectiveHandoff,
      // B is a substantive owner turn, so A's earlier replyNeedsOwner is resolved; only B's counts now!
      replyNeedsOwner: itemB._replyNeedsOwner,
      override: mergedOverride,
      state,
      isStatusCheckOnly: bIsStatusCheck,
      preserveOngoingWork: Boolean(bIsStatusCheck && aWasOngoingWork),
      scopeText: targetA.scopeTurns.map(turn => turn.text).join("\n"),
      scopeUpdatedAt: targetA.scopeUpdatedAt,
      explicitOwnerPrRef: targetA._explicitOwnerPrRef,
      verificationScope: targetA.scopeTurns.at(-1)?.text ?? targetA.text,
      deliveryReceipt: Boolean(targetA._sourceThreadKey),
      nowMs: now
    });

    targetA.handoffConfirmed = effectiveHandoff;
    if (!(bIsStatusCheck && targetA.stage === "done" && !mergedOverride && !targetA.questionId)) {
      targetA.stage = updatedLifecycle.stage;
      targetA.status = updatedLifecycle.status;
      targetA.closedBy = updatedLifecycle.closedBy;
      targetA.acceptanceEvidence = updatedLifecycle.acceptanceEvidence;
      targetA.statusReason = updatedLifecycle.statusReason;
      targetA.readyToVerify = updatedLifecycle.readyToVerify;
    }
    targetA.deliveryUncertain = !itemB._sourceThreadKey && (targetA.deliveryUncertain || updatedLifecycle.deliveryUncertain);
    if (itemB.ownerConfirmedAfter) targetA.ownerConfirmedAfter = true;
    if (mergedOverride) {
      targetA.ownerOverride = {
        status: mergedOverride.status,
        updatedAt: mergedOverride.updatedAt ?? null,
        note: mergedOverride.note ?? null
      };
      if (mergedOverride.updatedAt && (toMs(mergedOverride.updatedAt) ?? 0) > (toMs(targetA.updatedAt) ?? 0)) {
        targetA.updatedAt = mergedOverride.updatedAt;
      }
    } else {
      delete targetA.ownerOverride;
    }
    targetA._entry = itemB._entry;
    targetA._replyNeedsOwner = itemB._replyNeedsOwner;
    targetA.conversationKey = itemB.conversationKey;
  }

  // Strip internal fields and build final suggestedActions
  const derived = living.map((item) => {
    const controls = item._directiveTargets?.map(target => ownerDirective(target, "remind")) ?? [];
    // Don't close a merged item when only one of its substantive turns is
    // covered. An explicitly replied-to request is evaluated per turn.
    const control = controls.length && controls.every(r => r?.kind === controls[0]?.kind) ? controls[0] : item._retainedDirective ?? null;
    const closed = control?.kind === "hold" || control?.kind === "handled";
    // Losing one watch to rotation cannot confer ownership on the last
    // surviving destination or on an unrelated thread named in prose.
    const multiple = item.deliveryThreads?.length > 1;
    if (multiple) {
      item.threadKey = null;
      item.threadTitle = null;
      item._matchQuality = null;
      if (!control && !item.ownerOverride && !item.questionId && item.closedBy !== "auto_active_work") {
        Object.assign(item, {
          stage: "moving_forward", status: "unblocking", readyToVerify: false,
          deliveryUncertain: true, closedBy: null, acceptanceEvidence: null,
          statusReason: "Multiple destinations. Check each result against the original request."
        });
      }
    }
    const checkSource = !multiple && item.recoveredFromSource && !item.handoffConfirmed && !item.closedBy
      && item.stage !== "closed_without_proof" && item.stage !== "not_a_request";
    const finalStage = closed ? "done" : item.stage;
    const finalStatus = closed ? (control.kind === "hold" ? "dismissed" : "done") : item.status;
    const finalClosedBy = closed ? `owner_${control.kind}` : (item.closedBy ?? null);
    const finalStatusReason = control ? directiveReason(control.kind) : checkSource
      ? "Request recorded. Verify existing work before any retry." : item.statusReason;
    const finalAcceptanceEvidence = closed ? null : item.acceptanceEvidence ?? null;
    const activeWorkMatch = item.stage !== "done" && item.stage !== "closed_without_proof" && item.stage !== "not_a_request"
      && !control && item._matchedActiveWork
      && exactScopeMatches(item.scopeTurns?.at(-1)?.text, item._matchedActiveWork)
      ? item._matchedActiveWork : null;
    const receipt = buildRequestReceipt({
      createdAt: item.createdAt,
      threadKey: item.threadKey,
      threadTitle: item.threadTitle,
      matchedThread: item._matchedThread,
      matchedActiveWork: item._matchedActiveWork,
      stage: finalStage,
      status: finalStatus,
      statusReason: finalStatusReason,
      deliveryUncertain: closed ? false : item.deliveryUncertain,
      acceptanceEvidence: finalAcceptanceEvidence,
      nextCheckAt: activeWorkMatch?.nextCheckAt ?? item.nextCheckAt ?? null
    });
    const triageMeta = item.triage && typeof item.triage === "object" ? item.triage : null;
    const suggestedActions = control ? [] : (finalStage === "not_a_request" || finalStage === "closed_without_proof"
      ? []
      : buildSuggestedActions({
          stage: item.stage,
          status: item.status,
          questionId: item.questionId,
          handoffConfirmed: item.handoffConfirmed,
          summary: item.summary,
          project: item.project,
          prRef: item.prRef,
          threadKey: item.threadKey,
          deliveryUncertain: Boolean(checkSource || item.deliveryUncertain),
          dispatchKnown: Boolean(item._sourceThreadKey)
        }));
    const out = {
      id: item.id,
      ...(checkSource ? { recoveredFromSource: true } : {}),
      ...(item.deliveryThreads?.length ? { deliveryThreads: item.deliveryThreads } : {}),
      rootMessageId: item.rootMessageId,
      threadRootId: item.rootMessageId ?? item.messageId ?? null,
      messageId: item.messageId,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      text: item.text,
      scopeTurns: item.scopeTurns,
      scopeUpdatedAt: item.scopeUpdatedAt,
      ...(item._entry.isSplit ? { isSplit: true } : {}),
      ...(item._explicitOwnerPrRef ? { explicitOwnerPrRef: item._explicitOwnerPrRef } : {}),
      ...(item._matchQuality ? { matchQuality: item._matchQuality } : {}),
      summary: item.summary,
      latestSummary: item.latestSummary,
      project: item.project,
      theme: item.theme ?? null,
      prRef: item.prRef,
      prUrl: item.prUrl,
      threadKey: item.threadKey,
      threadTitle: item.threadTitle,
      questionId: item.questionId,
      handoffConfirmed: item.handoffConfirmed,
      readyToVerify: closed ? false : item.readyToVerify,
      deliveryUncertain: closed ? false : item.deliveryUncertain,
      ...(item.ownerConfirmedAfter ? { ownerConfirmedAfter: true } : {}),
      attempts: item.attempts,
      turnCount: item.turnCount,
      mergedIds: item.mergedIds,
      turns: item.turns,
      stage: finalStage,
      status: finalStatus,
      closedBy: finalClosedBy,
      ...(item.closedWithoutProofFrom ? { closedWithoutProofFrom: item.closedWithoutProofFrom } : {}),
      ...(item.migratedAt ? { migratedAt: item.migratedAt } : {}),
      statusReason: finalStatusReason,
      ...(control ? { ownerDirective: control.kind } : {}),
      acceptanceEvidence: finalAcceptanceEvidence,
      receipt,
      ...(triageMeta ? {
        triage: triageMeta,
        ...(triageMeta.outcome ? { outcome: triageMeta.outcome } : {}),
        ...(triageMeta.doneWhen ? { doneWhen: triageMeta.doneWhen } : {}),
        ...(typeof triageMeta.recurring === "boolean" ? { recurring: triageMeta.recurring } : {})
      } : {}),
      ...(activeWorkMatch
        ? { nextCheckAt: activeWorkMatch.nextCheckAt ?? null,
            acceptanceCriteria: clampText(redactSecrets(activeWorkMatch.acceptanceCriteria ?? ""), 500) }
        : {}),
      suggestedActions,
      lastReply: item.lastReply,
      ...(item.ownerOverride ? { ownerOverride: item.ownerOverride } : {})
    };
    return out;
  });

  // Sort newest-first
  derived.sort((a, b) => (toMs(b.updatedAt) ?? toMs(b.createdAt) ?? 0) - (toMs(a.updatedAt) ?? toMs(a.createdAt) ?? 0));

  // Hide `not_a_request` from default views (still recoverable via statusFilter="not_a_request").
  // Time window filters Done / Closed-without-proof rows ONLY — open and stalled
  // asks stay visible regardless of age (4, 10, 30+ days).
  const visibleDerived = derived.filter((r) => r.stage !== "not_a_request");
  const windowScopedDerived = filterByWindow
    ? visibleDerived.filter((r) => {
        if (r.stage !== "done" && r.stage !== "closed_without_proof") return true;
        const ts = toMs(r.updatedAt) ?? toMs(r.createdAt) ?? null;
        if (ts === null) return true;
        if (ts >= cutoffMs) return true;
        if (r.ownerOverride && ["reopen", "open", "waiting_on_you"].includes(String(r.ownerOverride.status ?? "").toLowerCase())) return true;
        return false;
      })
    : visibleDerived;

  const waitingOnYouCount = windowScopedDerived.filter((r) => r.stage === "waiting_on_you").length;
  const movingForwardCount = windowScopedDerived.filter((r) => r.stage === "moving_forward").length;
  const stalledCount = windowScopedDerived.filter((r) => r.stage === "stalled").length;
  const closedWithoutProofCount = windowScopedDerived.filter((r) => r.stage === "closed_without_proof").length;
  const autoClosedCount = windowScopedDerived.filter((r) => r.stage === "done" && typeof r.closedBy === "string" && r.closedBy.startsWith("auto_")).length;
  const turnsConsolidated = Math.max(0, ordered.length - living.length);
  const counts = {
    total: windowScopedDerived.length,
    open: waitingOnYouCount + movingForwardCount + stalledCount,
    waitingOnYou: waitingOnYouCount,
    movingForward: movingForwardCount,
    stalled: stalledCount,
    done: windowScopedDerived.filter((r) => r.stage === "done" && r.status !== "dismissed").length,
    closedWithoutProof: closedWithoutProofCount,
    dismissed: windowScopedDerived.filter((r) => r.status === "dismissed").length,
    blocked: windowScopedDerived.filter((r) => r.status === "blocked" || r.status === "retrying" || r.status === "unblocking" || r.stage === "stalled").length,
    retrying: windowScopedDerived.filter((r) => r.status === "retrying").length,
    unblocking: windowScopedDerived.filter((r) => r.status === "unblocking").length,
    readyToVerify: windowScopedDerived.filter((r) => r.readyToVerify).length,
    autoClosed: autoClosedCount,
    turnsConsolidated
  };

  // Backwards-compatible byProject summary array
  const byProjectMap = new Map();
  for (const r of windowScopedDerived) {
    const pName = r.project || "General";
    const pId = slugify(pName) || "general";
    let bucket = byProjectMap.get(pId);
    if (!bucket) {
      const meta = projectsById.get(pId);
      bucket = {
        id: pId,
        name: meta?.name || pName,
        pinned: Boolean(meta?.pinned && pId !== "general"),
        open: 0,
        waitingOnYou: 0,
        movingForward: 0,
        stalled: 0,
        done: 0,
        _themeCounts: new Map(),
        latestUpdatedAt: null
      };
      byProjectMap.set(pId, bucket);
    }
    if (r.stage === "waiting_on_you") {
      bucket.waitingOnYou += 1;
      bucket.open += 1;
    } else if (r.stage === "moving_forward") {
      bucket.movingForward += 1;
      bucket.open += 1;
    } else if (r.stage === "stalled") {
      bucket.stalled += 1;
      bucket.open += 1;
    } else if (r.stage === "done") {
      bucket.done += 1;
    }
    if (r.theme) {
      bucket._themeCounts.set(r.theme, (bucket._themeCounts.get(r.theme) ?? 0) + 1);
    }
    if (!bucket.latestUpdatedAt || (toMs(r.updatedAt) ?? 0) > (toMs(bucket.latestUpdatedAt) ?? 0)) {
      bucket.latestUpdatedAt = r.updatedAt;
    }
  }
  const byProject = [...byProjectMap.values()]
    .map(({ _themeCounts, ...rest }) => ({
      ...rest,
      themes: [..._themeCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 12)
        .map(([name]) => name)
    }))
    .sort((a, b) => {
      if ((a.id === "general") !== (b.id === "general")) return a.id === "general" ? 1 : -1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.open !== b.open) return b.open - a.open;
      if (a.waitingOnYou !== b.waitingOnYou) return b.waitingOnYou - a.waitingOnYou;
      return (toMs(b.latestUpdatedAt) ?? 0) - (toMs(a.latestUpdatedAt) ?? 0);
    });

  const normStatus = typeof statusFilter === "string" && statusFilter.trim()
    ? statusFilter.trim().toLowerCase()
    : null;
  const normProject = typeof projectFilter === "string" && projectFilter.trim()
    ? projectFilter.trim().toLowerCase()
    : null;
  const normProjectSlug = normProject ? slugify(normalizeProjectAlias(normProject, aliasesMap) || normProject) : null;

  if (typeof recordCaptured === "function") recordCaptured(derived);

  let filtered = normStatus === "not_a_request"
    ? derived.filter((r) => r.stage === "not_a_request")
    : windowScopedDerived;
  if (normStatus && normStatus !== "all" && normStatus !== "not_a_request") {
    filtered = filtered.filter((r) => {
      if (normStatus === "open" || normStatus === "active") {
        return r.stage !== "done" && r.stage !== "closed_without_proof" && r.stage !== "not_a_request";
      }
      if (normStatus === "done") {
        return r.stage === "done" || r.stage === "closed_without_proof";
      }
      if (normStatus === "stalled") return r.stage === "stalled";
      if (normStatus === "closed_without_proof") return r.stage === "closed_without_proof";
      if (normStatus === "blocked") {
        return r.status === "blocked" || r.status === "retrying" || r.status === "unblocking" || r.stage === "stalled";
      }
      return r.stage === normStatus || r.status === normStatus;
    });
  }
  if (normProject) {
    filtered = filtered.filter((r) => {
      const rLower = String(r.project ?? "").toLowerCase();
      const rSlug = slugify(r.project);
      return rLower === normProject || rSlug === normProjectSlug || rLower.includes(normProject);
    });
  }

  const maxItems = Math.max(1, Math.min(400, Number(limit) || 250));

  return {
    at: new Date(nowMs).toISOString(),
    windowDays: days,
    counts,
    byProject,
    items: filtered.slice(0, maxItems)
  };
}

export class RequestsLedgerStore {
  constructor({ dataDir = null, filePath = null } = {}) {
    if (filePath) {
      this.filePath = filePath;
    } else if (dataDir) {
      const base = path.basename(dataDir) === "fleet" ? dataDir : path.join(dataDir, "fleet");
      this.filePath = path.join(base, "requests-ledger.json");
    } else {
      this.filePath = null;
    }
    this._memory = { version: 1, overrides: {}, captured: {}, migrations: {} };
    this._diskCache = null;
  }

  _readFromDisk() {
    let stat = null;
    try {
      stat = fs.statSync(this.filePath);
    } catch {
      this._diskCache = null;
      return null;
    }
    const cached = this._diskCache;
    if (
      cached
      && cached.mtimeMs === stat.mtimeMs
      && cached.size === stat.size
      && cached.ino === stat.ino
    ) {
      return cached.doc;
    }
    let text = null;
    let raw = null;
    try {
      text = fs.readFileSync(this.filePath, "utf8");
      raw = JSON.parse(text);
    } catch {
      raw = null;
    }
    if (!raw || typeof raw !== "object") {
      this._diskCache = null;
      return null;
    }
    const doc = {
      version: 1,
      retired: Array.isArray(raw.retired) ? raw.retired : [],
      overrides: raw.overrides && typeof raw.overrides === "object" && !Array.isArray(raw.overrides) ? raw.overrides : {},
      captured: raw.captured && typeof raw.captured === "object" && !Array.isArray(raw.captured) ? raw.captured : {},
      migrations: raw.migrations && typeof raw.migrations === "object" && !Array.isArray(raw.migrations) ? raw.migrations : {}
    };
    this._diskCache = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      doc,
      text
    };
    return doc;
  }

  _read() {
    if (!this.filePath) return this._memory;
    const base = this._readFromDisk();
    if (!base) {
      return { version: 1, overrides: {}, captured: {}, migrations: {} };
    }
    return {
      version: 1,
      retired: Array.isArray(base.retired) ? [...base.retired] : [],
      overrides: base.overrides ? { ...base.overrides } : {},
      captured: base.captured ? { ...base.captured } : {},
      migrations: base.migrations ? { ...base.migrations } : {}
    };
  }

  _write(doc) {
    this._memory = doc;
    if (!this.filePath) return;
    ensureDir(path.dirname(this.filePath));
    // The bytes writeJsonAtomic writes. A ledger the file already holds is
    // not written again: every intake rewrote the whole multi-MB file, also
    // when nothing in it changed (rows retired again as they were added).
    const text = `${JSON.stringify(doc, null, 2)}\n`;
    const cached = this._diskCache;
    if (cached && cached.text === text) {
      try {
        const stat = fs.statSync(this.filePath);
        if (stat.mtimeMs === cached.mtimeMs && stat.size === cached.size && stat.ino === cached.ino) {
          return;
        }
      } catch { /* file removed or unreadable: fall through and write */ }
    }
    let current = null;
    try { current = fs.readFileSync(this.filePath, "utf8"); } catch { /* missing or unreadable: written */ }
    if (current === text) {
      try {
        const stat = fs.statSync(this.filePath);
        this._diskCache = { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, doc, text };
      } catch { /* ignore stat error */ }
      return;
    }
    writeTextAtomic(this.filePath, text);
    try {
      const stat = fs.statSync(this.filePath);
      this._diskCache = { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, doc, text };
    } catch {
      this._diskCache = null;
    }
  }

  // Fill only missing receipts. No dispatch, approvals or outcome inference
  // from old assistant prose. Never resurrect a dismissed or merged child.
  recoverOwnerHistory(messages, { now = Date.now(), ownerDirective = null, windowDays = 90 } = {}) {
    const { captured, overrides, retired = [] } = this._read();
    const known = new Set([...Object.keys(overrides), ...retired]);
    const sources = new Set();
    for (const row of Object.values(captured)) {
      known.add(row.id);
      for (const id of row.mergedIds ?? []) known.add(id);
      for (const id of [row.rootMessageId, row.messageId, ...(row.turns ?? []).map(t => t.messageId)]) sources.add(id);
    }
    const pending = [];
    const parents = new Set();
    for (const msg of messages) {
      if (!msg?.id || sources.has(msg.id) || msg.metadata?.authority?.kind !== "owner"
        || msg.metadata?.ownerDirectiveControl || !isSubstantiveOwnerRequest(msg)
        || known.has('req_' + shortHash(msg.id))) continue;
      // These turns must stay in the original protected conversation.
      if (/\b(?:password|passcode|verification code|one.time code|private key|api key)\s*(?:is|:|=)/i.test(messageText(msg))) continue;
      sources.add(msg.id);
      pending.push(msg);
      const replyTo = msg.metadata.replyToMessageId ?? msg.replyToMessageId;
      if (replyTo) parents.add(replyTo);
    }
    if (!pending.length) return 0;
    // AgentHost captures one turn at a time, often without a reply id.
    // Pick the preceding owner scope BEFORE filtering out closed or held
    // work: a correction must not jump past it to an older open request.
    const adjacent = new Set();
    const retryParents = new Map();
    for (const msg of pending) {
      if (msg.metadata.replyToMessageId || msg.replyToMessageId) continue;
      const at = toMs(messageTimestampIso(msg));
      if (at === null) continue;
      let latest = -Infinity;
      let prior = null;
      for (const row of Object.values(captured)) {
        const ts = toMs(row.scopeUpdatedAt ?? row.createdAt);
        if (ts === null || ts < latest || ts > at || at - ts > CONSOLIDATE_BURST_SHORT_MS) continue;
        prior = ts === latest ? null : row;
        latest = ts;
      }
      if (!prior || prior.ownerDirective || prior.stage === "done" || overrides[prior.id]) continue;
      const text = messageText(msg);
      const retry = !prior.isSplit && prior.scopeTurns?.length === 1
        && normalizeForDedup(prior.scopeTurns[0].text) === normalizeForDedup(text);
      if (!retry && !SCOPE_CORRECTION_RE.test(stripReplyingToPrefix(text).text)) continue;
      if (!pending.some(other => {
        const ts = toMs(messageTimestampIso(other));
        return other !== msg && ts !== null && latest <= ts && ts <= at;
      })) {
        adjacent.add(prior.id);
        if (retry) retryParents.set(msg.id, prior.id);
      }
    }
    const parentIds = [...parents];
    const related = Object.fromEntries(Object.entries(captured).filter(([, row]) =>
      !row.ownerDirective && row.stage !== "done" && !overrides[row.id]
        && (adjacent.has(row.id) || parentIds.some(id => hasSourceMessage(row, id)))));
    const missing = [];
    buildOwnerRequestsLedger({
      messages: pending, captured: related, retryParents, now, ownerDirective, windowDays,
      recordCaptured: rows => {
        // The display page is bounded; persistence needs every derived row.
        for (const item of rows) {
          const parent = related[item.id];
          if (item.ownerDirective || (known.has(item.id) && !parent)) continue;
          if (parent && !item.mergedIds.some(id => !known.has(id))) continue;
          missing.push({ ...item, recoveredFromSource: true, deliveryUncertain: !item.handoffConfirmed });
        }
      }
    });
    if (missing.length) this.recordCaptured(missing);
    return missing.length;
  }

  scrubHistory(scrub) {
    const doc = structuredClone(this._read());
    // Scrub text copies and evidence, not request keys, states or identities.
    const clean = row => {
      for (const key of ["text", "summary", "latestSummary", "replySummary", "lastReply", "statusReason", "acceptanceCriteria", "note"]) {
        if (typeof row?.[key] === "string") row[key] = scrub(row[key]);
      }
    };
    for (const row of Object.values(doc.captured)) {
      clean(row);
      clean(row.acceptanceEvidence);
      for (const turn of [...(row.turns ?? []), ...(row.scopeTurns ?? [])]) clean(turn);
    }
    for (const entry of Object.values(doc.overrides)) clean(entry);
    if (Object.keys(doc.captured).length || Object.keys(doc.overrides).length) this._write(doc);
  }

  getOverrides() {
    return this._read().overrides;
  }

  listRecentCaptured(maxAgeDays = 14, now = Date.now()) {
    const doc = this._read();
    const cutoffMs = (typeof now === "number" ? now : Date.now()) - Math.max(1, Number(maxAgeDays) || 14) * DAY_MS;
    const out = [];
    for (const row of Object.values(doc.captured ?? {})) {
      if (!row || typeof row !== "object" || row.ownerDirective) continue;
      const override = doc.overrides?.[row.id];
      const stage = override?.status
        ? (["done", "dismissed"].includes(override.status) ? "done" : override.status)
        : (row.stage ?? row.status ?? "moving_forward");
      const ts = toMs(override?.updatedAt ?? row.updatedAt ?? row.createdAt);
      if (stage === "done" && ts !== null && ts < cutoffMs) continue;
      out.push({
        id: row.id,
        rootMessageId: row.rootMessageId ?? row.messageId ?? null,
        messageId: row.messageId ?? null,
        summary: row.summary ?? "",
        latestSummary: row.latestSummary ?? null,
        project: row.project ?? "General",
        theme: row.theme ?? null,
        prRef: row.prRef ?? null,
        threadKey: row.threadKey ?? null,
        threadTitle: row.threadTitle ?? null,
        questionId: row.questionId ?? null,
        stage,
        status: override?.status ?? row.status ?? stage,
        updatedAt: override?.updatedAt ?? row.updatedAt ?? row.createdAt ?? null,
        createdAt: row.createdAt ?? null
      });
    }
    return out;
  }

  // One-time idempotent migration: move legacy silent Done closures
  // (auto_reconciled_stale, auto_thread_settled, etc.) into
  // `closed_without_proof` under Done — never into Inbox or Open, and never
  // touching rows explicitly closed/dismissed by the owner.
  migrateSilentCloses({ now = Date.now() } = {}) {
    const doc = this._read();
    if (doc.migrations?.silentClosesToClosedWithoutProof === 1) {
      return { migrated: 0, alreadyRan: true, backupPath: null };
    }
    const targets = [];
    for (const [key, row] of Object.entries(doc.captured ?? {})) {
      if (!row || typeof row !== "object") continue;
      if (row.stage !== "done" || !SILENT_CLOSE_REASON_SET.has(row.closedBy)) continue;
      const ids = Array.isArray(row.mergedIds) && row.mergedIds.length ? row.mergedIds : [row.id ?? key];
      const ownerOverride = resolveBestOverride(ids, doc.overrides ?? {});
      if (ownerOverride && ["done", "dismissed"].includes(ownerOverride.status)) continue;
      targets.push(key);
    }
    let backupPath = null;
    if (this.filePath && targets.length > 0 && fs.existsSync(this.filePath)) {
      const candidate = `${this.filePath}.pre-honest-migration.bak.json`;
      if (!fs.existsSync(candidate)) {
        fs.copyFileSync(this.filePath, candidate);
      }
      backupPath = candidate;
    }
    const migratedAt = new Date(typeof now === "number" ? now : Date.now()).toISOString();
    for (const key of targets) {
      const row = doc.captured[key];
      doc.captured[key] = {
        ...row,
        stage: "closed_without_proof",
        status: "closed_without_proof",
        closedWithoutProofFrom: row.closedBy,
        statusReason: "Previously closed without proof — review under Done if still needed",
        migratedAt
      };
    }
    doc.migrations = { ...(doc.migrations ?? {}), silentClosesToClosedWithoutProof: 1 };
    this._write(doc);
    return { migrated: targets.length, alreadyRan: false, backupPath };
  }

  recordTriage(id, verdict, { now = Date.now() } = {}) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId || !verdict || typeof verdict !== "object") return null;
    const doc = this._read();
    const prev = doc.captured?.[cleanId];
    if (!prev || typeof prev !== "object") return null;
    const at = new Date(typeof now === "number" ? now : Date.now()).toISOString();
    const triage = {
      isRequest: verdict.isRequest === true,
      outcome: typeof verdict.outcome === "string" ? verdict.outcome : null,
      doneWhen: typeof verdict.doneWhen === "string" ? verdict.doneWhen : null,
      recurring: verdict.recurring === true,
      sameAs: typeof verdict.sameAs === "string" ? verdict.sameAs : null,
      at
    };
    const next = { ...prev, triage };
    if (triage.isRequest === false && !doc.overrides?.[cleanId]) {
      next.stage = "not_a_request";
      next.status = "not_a_request";
      next.closedBy = "triage_not_a_request";
      next.statusReason = "Hidden as not a request";
      next.updatedAt = at;
    }
    doc.captured[cleanId] = next;
    this._write(doc);
    return next;
  }

  reconcile(options = {}) {
    this.migrateSilentCloses({ now: options.now ?? Date.now() });
    const { overrides, captured } = this._read();
    return buildOwnerRequestsLedger({
      ...options, overrides, captured, recordCaptured: items => this.recordCaptured(items)
    });
  }

  setStatus(id, { status, note = null, updatedBy = "owner", now = Date.now() } = {}) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) throw new Error("Request id is required.");
    const normStatus = normalizeOverrideStatus(status);
    if (!normStatus) {
      throw new Error(`Invalid status "${String(status ?? "").slice(0, 40)}". Use one of: ${REQUEST_STATUS_VALUES.join(", ")}.`);
    }
    const doc = this._read();
    const nowIso = new Date(typeof now === "number" ? now : Date.now()).toISOString();
    const entry = {
      status: normStatus,
      note: typeof note === "string" && note.trim() ? clampText(redactSecrets(note.trim()), 200) : null,
      updatedBy: clampText(String(updatedBy ?? "owner"), 60),
      updatedAt: nowIso
    };
    doc.overrides[cleanId] = entry;

    // Persist cleanly across folded/merged IDs if cleanId belongs to a known consolidated thread
    for (const cap of Object.values(doc.captured ?? {})) {
      if (!cap || typeof cap !== "object") continue;
      const merged = Array.isArray(cap.mergedIds) ? cap.mergedIds : null;
      if (!merged || merged.length <= 1) continue;
      if (cap.id === cleanId || merged.includes(cleanId)) {
        if (cap.id && cap.id !== cleanId) {
          doc.overrides[cap.id] = entry;
        }
        for (const mid of merged) {
          if (mid && mid !== cleanId && doc.overrides[mid]) {
            doc.overrides[mid] = entry;
          }
        }
      }
    }

    const keys = Object.keys(doc.overrides);
    if (keys.length > OVERRIDES_MAX) {
      const outstanding = new Set(Object.values(doc.captured)
        .filter(row => row.stage !== "done" || !["done", "dismissed"].includes(doc.overrides[row.id]?.status))
        .flatMap(row => row.mergedIds ?? [row.id]));
      keys
        .filter(key => !outstanding.has(key) && ["done", "dismissed"].includes(doc.overrides[key]?.status))
        .sort((a, b) => String(doc.overrides[a]?.updatedAt ?? "").localeCompare(String(doc.overrides[b]?.updatedAt ?? "")))
        .slice(0, keys.length - OVERRIDES_MAX)
        .forEach((k) => delete doc.overrides[k]);
    }
    this._write(doc);
    return { id: cleanId, ...entry };
  }

  recordCaptured(items = []) {
    if (!Array.isArray(items)) return;
    const doc = this._read();
    let changed = false;
    const rootByChild = new Map();
    for (const [k, row] of Object.entries(doc.captured)) {
      if (!doc.overrides[k] && isCapturedNoiseRow(row)) {
        delete doc.captured[k];
        changed = true;
      }
    }
    for (const item of items) {
      if (!item?.id) continue;
      if (!doc.overrides[item.id] && isCapturedNoiseRow(item)) continue;
      const { suggestedActions: _actions, ownerOverride: _override, ...next } = item;
      for (const child of next.mergedIds ?? []) if (child !== next.id) rootByChild.set(child, next.id);
      const prev = doc.captured[item.id];
      if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) {
        doc.captured[item.id] = next;
        changed = true;
      }
    }
    for (const child of rootByChild.keys()) {
      if (doc.captured[child]) {
        delete doc.captured[child];
        changed = true;
      }
    }
    if (!changed) return;
    const keys = Object.keys(doc.captured);
    if (keys.length > CAPTURED_MAX) {
      keys
        .filter(key => doc.captured[key].stage === "done"
          && !["reopen", "open", "waiting_on_you", "moving_forward"].includes(doc.overrides[key]?.status))
        .sort((a, b) => String(doc.captured[a]?.updatedAt ?? "").localeCompare(String(doc.captured[b]?.updatedAt ?? "")))
        .slice(0, keys.length - CAPTURED_MAX)
        .forEach((k) => {
          // Keep compact identities, not closed request bodies. A later
          // archive sweep must not turn a verified outcome back into work.
          doc.retired ??= [];
          const row = doc.captured[k];
          doc.retired.push(k, ...(row.mergedIds ?? []));
          for (const source of [row.rootMessageId, row.messageId]) {
            if (source) doc.retired.push("req_" + shortHash(source));
          }
          delete doc.captured[k];
        });
      if (doc.retired) doc.retired = [...new Set(doc.retired)].slice(-10000);
    }
    try { this._write(doc); } catch { /* persistence of captured metadata is best-effort */ }
  }
}

// Exported for tests only, so they can check the cached and indexed matchers
// against plain implementations. Not part of the ledger's API.
export const requestMatchingForTests = Object.freeze({
  stripReplyingToPrefix,
  exactScopeMatches,
  indexActiveWorkByScope,
  exactScopeRows,
  findTokenMatchIndex,
  collectProjects,
  findBestProjectInText,
  splitOwnerRequests,
  splitOwnerRequestsUncached,
  distinctiveWords,
  scopeWords,
  substringHitCounter,
  prMatches,
  prRefMatcher,
  buildMatchIndex
});
