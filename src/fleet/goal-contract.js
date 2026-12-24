import { scheduledRunLabel } from "../scheduled-message.js";
// Per-session Goal Contract store and deterministic Goal-Completion Verification
// Loop for the OpenAGI Fleet Supervisor.
//
// Ensures every active session has a persisted, queryable goal + workflow pipeline
// + milestone checklist so an agent that finishes a sub-step or clears one blocker
// does NOT stop silently before accomplishing the actual in-scope goal.
// Always respects Hard Red Lines (PR merges, production deploys unless explicitly
// authorized, global feature-flag rollouts, external messages, spend, deletes, SSO).

import path from "node:path";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { deliberateStop, prReadiness } from "./classify.js";
import { SUPERVISOR_PREFIX, clampText, redactSecrets, requiresRecordingProof, shortHash } from "./contracts.js";
import { HARD_RED_LINE_RULES, checkHardRedLine } from "./precedent-memory.js";
import { detectPassiveMetricReport } from "./handoff-watch.js";

const CONTRACTS_FILE = "goal-contracts.json";
const MAX_CONTRACTS = 300;
export const STALE_ACTIVE_CONTRACT_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const MISSING_THREAD_CONTRACT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_GOAL_CONTINUATIONS = 6;

function contractActivityMs(contract) {
  if (Number.isFinite(contract?.lastOwnerTurnAtMs) && contract.lastOwnerTurnAtMs > 0) {
    return contract.lastOwnerTurnAtMs;
  }
  return Date.parse(contract?.goalUpdatedAt || contract?.createdAt || "") || 0;
}

function contractStatusPriority(contract) {
  return contract?.status === "blocked_on_owner" || contract?.status === "awaiting_owner_gate" ? 2 : 1;
}

export const NO_SEPARATE_DEPLOY_RE = /\b(?:no\s+separate\s+deploy(?:ment)?|without\s+(?:a\s+)?separate\s+deploy(?:ment)?|do\s+not\s+deploy\s+separately|skip\s+(?:separate\s+)?deploy(?:ment)?|merge\s+(?:(?:this|the)\s+pr\s+|(?:[\w.-]+\/[\w.-]+)?#\d+\s+|it\s+)?only\b(?!\s+(?:after|if|when|once))|auto[- ]?deploys?\s+(?:on\s+merge|via\s+vercel))\b/i;

export function goalExcludesSeparateDeploy(text) {
  const s = String(text ?? "").trim();
  return Boolean(s && NO_SEPARATE_DEPLOY_RE.test(s));
}

const ALREADY_DEPLOYED_AND_VERIFIED_RE = /\b(?:merged\s+(?:and|&)\s+live|prod(?:uction)?\s+(?:[\w.-]+\s+){0,3}check\s+pass(?:ed|ing)|vercel\s+(?:prod(?:uction)?\s+)?check\s+pass(?:ed|ing)|post[- ]?merge\s+verification|deployed\s+(?:to\s+)?prod(?:uction)?|deployed\s+(?:and|&)\s+(?:live|verified)|(?:now\s+)?live\s+(?:on|in)\s+prod(?:uction)?)\b/i;
const ALREADY_DEPLOYED_NEGATIVE_RE = /\b(?:not\s+(?:yet\s+)?(?:live|deployed|verified|passed|complete|completed|started|done)|has\s+not\s+been\s+(?:deployed|verified)|hasn['’]?t\s+been\s+(?:deployed|verified)|still\s+(?:pending|failing|waiting|unverified|blocked|needed|required|needs?\s+to)|(?:is|are|remains?)\s+(?:pending|unverified|failing|blocked|needed|required|incomplete)|(?:check|verification|deploy(?:ment)?)\s+(?:failed|failing|errored|pending|skipped|blocked)|needs?\s+(?:to\s+be\s+)?(?:deployed|verified)|ready\s+to\s+deploy)\b/i;

/**
 * Recognizes when an agent's latest message already confirms that a merged PR
 * is deployed, live, and verified in production (e.g. "Merged and live",
 * "Production Vercel check passed", "Deployed to production", "Live on
 * production", "post-merge verification" passed) — without rollback, failure,
 * or pending caveats — so the supervisor never emits a bogus post-merge
 * `deploy_approval` goal-gate card.
 */
export function isAlreadyDeployedAndVerified(text) {
  const s = String(text ?? "").trim();
  if (!s) return false;
  if (!ALREADY_DEPLOYED_AND_VERIFIED_RE.test(s)) return false;
  if (detectRolledBackEnvsIn(s).size > 0) return false;
  if (hasUnresolvedTestFailuresIn(s)) return false;
  if (QA_BUGS_FOUND_RE.test(s)) return false;
  const sentences = s.split(/\r?\n|(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
  let confirmed = false;
  for (const sentence of sentences) {
    if (!sentence || /\?\s*$/.test(sentence)) continue;
    if (DEPLOY_NOT_STARTED_RE.test(sentence) || FUTURE_OR_SCHEDULED_DEPLOY_RE.test(sentence)) continue;
    if (ALREADY_DEPLOYED_NEGATIVE_RE.test(sentence)) continue;
    if (hasAffirmativeSentenceMatch(sentence, ALREADY_DEPLOYED_AND_VERIFIED_RE)) {
      confirmed = true;
    }
  }
  if (!confirmed) return false;
  // If any later sentence explicitly says production deploy hasn't happened or failed, stay conservative.
  const hasExplicitNotStarted = sentences.some((sentence) =>
    DEPLOY_NOT_STARTED_RE.test(sentence)
    || /\bprod(?:uction)?\s+(?:deploy(?:ment)?|vercel\s+check|check)\s+(?:has\s+not|hasn['’]?t|not\s+yet|failed|failing)\b/i.test(sentence)
  );
  return !hasExplicitNotStarted;
}

export function isGoalGateQuestion(question) {
  return Boolean(question?.meta?.goalContractId) || String(question?.dedupeKey ?? "").startsWith("goal-gate:");
}

export function isDeployApprovalGoalGate(question) {
  if (!isGoalGateQuestion(question)) return false;
  return question?.meta?.ownerGate === "deploy_approval"
    || /:deploy_approval(?::|$)/.test(String(question?.dedupeKey ?? ""));
}

// A preview may legitimately target an open PR. Only disqualify a gate
// whose own merge premise is contradicted by that same PR's state.
export function contradictsDeployMerge(question, pr) {
  return isDeployApprovalGoalGate(question)
    && pr?.state === "OPEN"
    && Boolean(question.prRef && pr.ref)
    && question.prRef.trim().toLowerCase() === pr.ref.trim().toLowerCase()
    && /^(?:Blocked on:\s*)?PR merged(?: for\b|\.)/i.test(String(question.body ?? "").trim());
}

export function isNonDeployGoalGate(question) {
  if (!isGoalGateQuestion(question)) return false;
  if (isDeployApprovalGoalGate(question)) return false;
  const ownerGate = String(question?.meta?.ownerGate ?? "");
  const dedupeKey = String(question?.dedupeKey ?? "");
  if (
    ownerGate === "global_flag_rollout"
    || ownerGate === "store_submit"
    || /:(?:global_flag_rollout|store_submit)(?::|$)/.test(dedupeKey)
  ) {
    return false;
  }
  return true;
}

const NON_DEPLOY_PR_TITLE_RE = /^\s*(?:chore(?:\([^)]*\))?|ci(?:\([^)]*\))?|docs(?:\([^)]*\))?|tests?(?:\([^)]*\))?|style(?:\([^)]*\))?)\s*!?:/i;
const EXPLICIT_CI_DOCS_TEST_PR_TITLE_RE = /^\s*(?:chore\s*\(\s*(?:ci|docs|tests?|workflows?|lint|github)\s*\)|ci(?:\([^)]*\))?|docs(?:\([^)]*\))?|tests?(?:\([^)]*\))?)\s*!?:/i;
const PROD_DEPLOY_HINT_RE = /\b(?:deploy(?:ment)?|release|migration|prod(?:uction)?|rollout|infra(?:structure)?|terraform|pulumi|helm|k8s|kubernetes)\b/i;

export function isNonDeployPrTitle(title) {
  const s = String(title ?? "").trim();
  if (!s || !NON_DEPLOY_PR_TITLE_RE.test(s)) return false;
  if (EXPLICIT_CI_DOCS_TEST_PR_TITLE_RE.test(s)) return true;
  return !PROD_DEPLOY_HINT_RE.test(s);
}

export const STALE_MERGED_DEPLOY_GATE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const EXTERNALLY_MERGED_COMPLETE_RE = /\b(?:(?:is|was)\s+(?:already\s+)?(?:complete(?:d)?|done|finished)\b[^.!?\n]{0,60}\bmerged\s+(?:externally|outside|already|by\s+(?:you|the\s+owner|someone\s+else))|merged\s+(?:externally|outside|by\s+(?:you|the\s+owner))[^.!?\n]{0,80}\b(?:i\s+did\s+not\s+merge|already\s+(?:complete(?:d)?|done)|is\s+(?:complete(?:d)?|done)|nothing\s+(?:else|more|left)\s+(?:to\s+do|needed|required)|no\s+further\s+action)|(?:pr\s*)?#\d+\s+(?:is\s+complete\s+and\s+)?was\s+merged\s+externally|(?:pr\s*)?#\d+\s+is\s+(?:now\s+)?merged[.!]?\s+(?:no\s+(?:additional|further)\s+action\s+(?:was\s+taken|is\s+needed|required)|nothing\s+(?:else|more|left)\s+(?:to\s+do|needed|required)))\b/i;
export const ASKS_OR_AWAITS_DEPLOY_RE = /\b(?:ready\s+to\s+deploy|should\s+i\s+deploy|want\s+me\s+to\s+deploy|waiting\s+(?:on|for)\b[^.!?\n]{0,40}\bdeploy|pending\s+deploy|still\s+need(?:s)?\s+(?:to\s+)?deploy|needs?\s+(?:your\s+)?(?:approval|go[- ]?ahead|ok)\s+to\s+deploy|approve\s+(?:the\s+)?deploy(?:ment)?)\b|\bdeploy\b[^.!?\n]{0,60}\?/i;

export function isExternallyMergedCompleteWithoutDeployAsk(text) {
  const s = String(text ?? "").trim();
  if (!s) return false;
  if (!EXTERNALLY_MERGED_COMPLETE_RE.test(s)) return false;
  if (ASKS_OR_AWAITS_DEPLOY_RE.test(s)) return false;
  return true;
}

const TRAINING_RE = /\b(?:train(?:ing)?|fine[- ]?tun\w*|custom\s+(?:small\s+)?model|benchmark\w*|eval(?:uation)?|holdout|adapter|thesis\s+(?:goal|milestone)|self[- ]?directed\s+controller|\bE[0-4]\b)\b/i;
export const CONTINUOUS_ITERATION_RE = /\b(?:self[- ]?improv\w*|self[- ]?iterat\w*|rank(?:ing)?\s*#?1|improvement\s+loop|ad\s+variants?|promote\s*(?:\/|or|and)\s*demote|seo\s+improvement|iterate\s+on|experiment\s+loop)\b/i;
const STORE_SUBMISSION_RE = /\b(?:app\s+store|play\s+store|testflight|slack\s+(?:marketplace|app\s+directory|submission)|resubmit\s+(?:your\s+)?app|submit\s+(?:for|to)\s+(?:app\s+store\s+|play\s+store\s+|slack\s+)?review|waiting\s+for\s+review|(?:app\s+store|play\s+store|store)\s+screenshots?)\b/i;
const FLAG_ROLLOUT_ACTION_FRAGMENT = String.raw`(?:(?:enabl(?:e|ing)|turn(?:ing)?\s+on|roll(?:ing)?\s*out|launch(?:ing)?|ship(?:ping)?|toggl(?:e|ing)|flipp?(?:ing)?|gat(?:e|ing)\s+behind)\s+(?:(?:the|a|this|our|it)\s+)?(?:feature\s+)?flag|(?:feature\s+)?flag\s+(?:rollout|enablement|launch|change|flip|toggle)|turn\s+(?:it\s+)?on\s+globally|enable\s+(?:it\s+)?(?:globally|for\s+everyone)|broad\s+(?:production\s+)?(?:launch|enablement|rollout))`;
const SHIP_AND_QA_RE = new RegExp(
  String.raw`\b(?:deploy(?:\s+it|\s+to\s+(?:staging|prod(?:uction)?))?|qa\b|test\s+(?:it\s+)?(?:on\s+)?(?:staging|prod|live)|end[- ]to[- ]end|merge\s+(?:it\s+)?and\s+ship|ship\s+it|rollout|${FLAG_ROLLOUT_ACTION_FRAGMENT})\b`,
  "i"
);
const EXPLICIT_SHIPPING_RE = new RegExp(
  String.raw`\b(?:deploy(?:\s+it|\s+to\s+(?:staging|prod(?:uction)?))?|qa\b|test\s+(?:it\s+)?(?:on\s+)?(?:staging|prod|live)|merge\s+(?:it\s+)?and\s+ship|ship\s+it|rollout|${FLAG_ROLLOUT_ACTION_FRAGMENT})\b`,
  "i"
);
const FEATURE_FLAG_RE = new RegExp(String.raw`\b${FLAG_ROLLOUT_ACTION_FRAGMENT}\b`, "i");
const RESEARCH_RE = /\b(?:research|comparison\s+guide|audit\s+report|roadmap\s+report|patentability|draft\s+doc|spec\s+review|investigat(?:e|ion))\b/i;
const CODE_PR_RE = /\b(?:pr\s*#?\d+|pull\s+request|fix\b|implement\b|refactor\b|add\s+(?:support|feature|test)|bug\b|branch\b|merge\b)\b/i;
const PR_OPEN_INTENT_RE = /\b(?:open|create|submit|file|raise|put\s+up)\s+(?:a\s+|an\s+|the\s+|this\s+)?(?:pr\b|pull\s+request)\b/i;
const PR_MERGE_INTENT_RE = /\b(?:get\s+(?:it|this|the\s+pr|them)\s+merged|merge\s+(?:it|this|the\s+pr|pr\s*#?\d+|into\s+main|to\s+main)|land\s+(?:it|this|the\s+pr)\s+(?:on|in|into)\s+main|until\s+(?:it['’]?s|it\s+is|the\s+pr\s+is|pr\s+is)\s+merged)\b/i;
const PR_MERGE_PROHIBITED_PREFIX_RE = /\b(?:do\s+not|don['’]?t|never|without|no\s+(?:specific\s+)?|skip|avoid|not\s+to|hold(?:\s+off\s+on)?)\b/i;

const DEPLOY_OBJ_WORD = String.raw`(?!to\b|staging\b|and\b|or\b|but\b|before\b|after\b|not\b|never\b|without\b|only\b|for\b|on\b|in\b)[a-z0-9][a-z0-9_.-]{0,32}`;
const DEPLOY_OBJ_PHRASE = String.raw`(?:\s+${DEPLOY_OBJ_WORD}){1,4}`;
const AUTHORIZED_DEPLOY_RE = new RegExp(
  String.raw`\b(?:merge\s+(?:it\s+)?and\s+(?:ship|deploy)|deploy\s+(?:it\b|(?:to\s+staging|to\s+prod(?:uction)?|(?:and|&)\s+qa|(?:and|&)\s+verify)|${DEPLOY_OBJ_WORD}(?:\s+${DEPLOY_OBJ_WORD}){0,3}\s+(?:to\s+staging|to\s+prod(?:uction)?|(?:and|&)\s+qa|(?:and|&)\s+verify))|ship\s+(?:and|&)\s+verify|deploy\s+all|deploy\s+v\d+)\b`,
  "i"
);
const AUTHORIZED_PROD_DEPLOY_RE = new RegExp(
  String.raw`\b(?:(?:deploy|ship|promote|release)(?:${DEPLOY_OBJ_PHRASE})?\s+to\s+(?:staging\s+(?:and|&|,?\s*(?:and\s+)?then)\s+(?:to\s+)?)?prod(?:uction)?)\b`,
  "i"
);
const PROD_DEPLOY_TARGET_RE = new RegExp(
  String.raw`\b(?:(?:deploy|ship|promote|release)(?:${DEPLOY_OBJ_PHRASE})?\s+to\s+(?:staging\s+(?:and|&|,?\s*(?:and\s+)?then)\s+(?:to\s+)?)?prod(?:uction)?)\b`,
  "i"
);
const STAGING_DEPLOY_TARGET_RE = new RegExp(
  String.raw`\b(?:(?:deploy|ship|promote|release)(?:${DEPLOY_OBJ_PHRASE})?\s+to\s+(?:prod(?:uction)?\s+(?:and|&|,?\s*(?:and\s+)?then)\s+(?:to\s+)?)?staging)\b`,
  "i"
);
const PROD_TARGET_EXCLUDED_PREFIX_RE = /\b(?:do\s+not|don['’]?t|never|without|skip|avoid|not\s+to|no\s+prod(?:uction)?|staging\s+only|only\s+(?:to\s+)?staging)\b/i;
const STAGING_ONLY_SCOPE_RE = /\b(?:staging\s+only|only\s+(?:to\s+)?staging|(?:do\s+not|don['’]?t|never|without|hold(?:\s+off\s+on)?|skip)\s+(?:deploy(?:ing)?\s+(?:it\s+)?to\s+|ship(?:ping)?\s+(?:it\s+)?to\s+|promote\s+(?:it\s+)?to\s+)?prod(?:uction)?|no\s+prod(?:uction)?\s+deploy(?:ment)?)\b/i;
export const APPROVAL_DEPENDENT_PREFIX_RE = /\b(?:not(?:\s+(?:yet|ready|able|going|willing|approv(?:e|ed|ing)))?(?:\s+to)?|no\s+(?:specific\s+)?|never|do\s+not|don['’]?t|cannot|can['’]?t|couldn['’]?t|won['’]?t|will\s+not|wouldn['’]?t|would\s+not|shouldn['’]?t|should\s+not|unable\s+to|refus(?:e|ing)\s+to|declin(?:e|ing)\s+to|without|hold(?:\s+off\s+on)?|wait(?:ing)?\s+(?:for|to|before)|defer(?:ring)?|delay(?:ing)?|postpon(?:e|ing)|deny(?:ing)?|reject(?:ing)?|before\s+(?:request(?:ing)?|ask(?:ing)?|seek(?:ing)?|getting|any)?|request(?:ing)?\s+(?:my\s+|your\s+|owner\s+)?(?:approval|sign-?off|permission)|ask(?:ing)?\s+(?:me|owner)\s+(?:before|to|for)|only\s+(?:after|if|once|when)|(?:after|once|when|if|until|unless)\s+(?:i|you|owner)\s+(?:explicitly\s+)?(?:approve|confirm|sign\s+off|say\s+so|give)|(?:only\s+)?(?:after|once|until|unless)\s+(?:my|owner['’]?s?)\s+(?:explicit\s+)?(?:approval|sign-?off|permission|confirmation|go-?ahead)|pending\s+(?:my\s+|owner\s+)?(?:approval|sign-?off)|awaiting\s+(?:my\s+|owner\s+)?(?:approval|sign-?off)|requires?\s+(?:my\s+|owner\s+)?(?:approval|sign-?off))\b/i;
export const APPROVAL_DEPENDENT_SUFFIX_RE = /\b(?:only\s+(?:after|if|once|when)\s+(?:i|you|owner)\s+(?:explicitly\s+)?(?:approve|confirm|sign\s+off|say\s+so|give\s+(?:the\s+)?(?:ok|okay|go-?ahead|approval))|(?:only\s+)?(?:after|once|until|unless)\s+(?:my|owner['’]?s?)\s+(?:explicit\s+)?(?:approval|sign-?off|permission|confirmation|go-?ahead)|(?:after|once|until|unless)\s+(?:i|you|owner)\s+(?:explicitly\s+)?(?:approve|confirm|sign\s+off|say\s+so)|pending\s+(?:my\s+|owner\s+)?(?:approval|sign-?off)|awaiting\s+(?:my\s+|owner\s+)?(?:approval|sign-?off)|(?:still\s+)?requires?\s+(?:my\s+|owner\s+)?(?:approval|sign-?off)|with\s+(?:my\s+|owner\s+)?approval\s+first|if\s+(?:i|you|owner)\s+(?:explicitly\s+)?(?:approve|confirm|sign\s+off)|is\s+not|are\s+not|isn['’]?t|aren['’]?t|was\s+not|wasn['’]?t|not(?:\s+yet)?\s+(?:approved|authorized|permitted|allowed|ready|ok|okay|cleared|confirmed)|unapproved|unauthorized|denied|rejected|blocked|cancelled|canceled|aborted|deferred|postponed|held|on\s+hold|paused|stopped|skipped|vetoed|prohibited|forbidden|disallowed|(?:must|should|needs?\s+to)\s+wait)\b/i;
const EXPLICIT_DEPLOY_REFUSAL_SUFFIX_RE = /\b(?:is\s+not\s+(?:approved|authorized|permitted|allowed|ok|okay|cleared|confirmed)|are\s+not\s+(?:approved|authorized|permitted|allowed|ok|okay|cleared|confirmed)|isn['’]?t\s+(?:approved|authorized|permitted|allowed)|not(?:\s+yet)?\s+(?:approved|authorized|permitted|allowed)|unapproved|unauthorized|denied|rejected|vetoed|prohibited|forbidden|disallowed|on\s+hold|cancelled|canceled|aborted|deferred|postponed)\b/i;
const WORKFLOW_PROHIBITED_PREFIX_RE = /\b(?:do\s+not|don['’]?t|never|without|no\s+(?:specific\s+)?|skip|avoid|not\s+to)\b/i;
const NON_ACTION_MENTION_PREFIX_RE = /\b(?:investigat(?:e|ing|ion)|document(?:ing|ation)?|explain(?:ing)?|describ(?:e|ing)|summariz(?:e|ing)|audit(?:ing)?|analy[sz](?:e|ing)|diagnos(?:e|ing)|debug(?:ging)?|inspect(?:ing)?|review(?:ing)?|check(?:ing)?|find\s+out|figure\s+out|understand(?:ing)?|look\s+into|write\s+(?:a\s+)?(?:doc|docs|guide|runbook|spec|readme)|read(?:ing)?)\s+(?:why|how|whether|when|where|what|if|the\s+(?:reason|cause|command|script|steps?|guide|runbook|docs?|documentation|process|workflow|pipeline|failure|error|issue|bug))[^.,;!?\n]{0,45}$|\b(?:why|how(?:\s+we|\s+to)?|whether|what\s+(?:happened|caused|breaks?)|(?:the\s+)?(?:command|script|step|steps|guide|runbook|docs?|documentation|instructions?|job|workflow|pipeline|code|attempt|way)\s+(?:to|for)|attempt(?:ed|ing)?\s+to|tried\s+to|trying\s+to|failed\s+to)\s+(?:[a-z0-9_.-]+\s+){0,4}$/i;
const NON_ACTION_MENTION_SUFFIX_RE = /^\s*(?:failed|failing|errored|broke|broken|crashed|timed\s+out|hung|stalled|worked|works|happens|did\s+not|didn['’]?t)\b/i;
const TRIVIAL_ACK_OR_THANKS_RE = /^(?:thanks?(?:\s+you)?|thank\s+you|ty|thx|great|awesome|perfect|nice|cool|sounds\s+good|looks\s+good|looks\s+great|got\s+it|understood|appreciated|cheers|ok(?:ay)?|yes|yep|lgtm)[.!\s]*$/i;
const OWNER_BLOCKER_NEGATED_PREFIX_RE = /\b(?:no(?!-go\b)|not(?:\s+any)?|none|zero|without|never|neither|no\s+longer|doesn['’]?t\s+need|does\s+not\s+need|don['’]?t\s+need|do\s+not\s+need)\s+(?:[a-z]+\s+){0,3}$/i;
const DEPLOY_MILESTONE_RE = new RegExp(
  String.raw`\b(?:deploy(?:ment|ing)?|redeploy(?:ment|ing)?|(?:ship(?:ping)?|promot(?:e|ing)|releas(?:e|ing))(?:${DEPLOY_OBJ_PHRASE})?\s+to\s+(?:staging|prod(?:uction)?|live)|rollout)\b`,
  "i"
);
const PROD_DEPLOY_MILESTONE_RE = new RegExp(
  String.raw`\b(?:prod(?:uction)?\s+(?:deploy(?:ment)?|release|launch)|(?:deploy(?:ment|ing)?|redeploy(?:ment|ing)?)\s+(?:to\s+)?prod(?:uction)?|(?:deploy(?:ment|ing)?|redeploy(?:ment|ing)?|ship(?:ping)?|promot(?:e|ing)|releas(?:e|ing))(?:${DEPLOY_OBJ_PHRASE})?\s+to\s+prod(?:uction)?)\b`,
  "i"
);
const NON_DEPLOY_PROD_REDLINE_RE = /\b(?:live\s+(?:db|database)\s+migration|(?:submit|resubmit)\s+(?:(?:the|our|this)\s+)?(?:build\s+|app\s+|package\s+)?(?:for|to)\s+(?:(?:app\s+store|play\s+store|google\s+play|slack(?:\s+marketplace|\s+app\s+directory)?|store)\s+)?review)\b/i;
const GLOBAL_ROLLOUT_MILESTONE_RE = /\b(?:(?:enable|turn\s+on|roll\s*out|launch)\s+(?:the\s+)?(?:feature\s+)?(?:flag\s+)?(?:globally|for\s+everyone|to\s+100%)|global\s+(?:feature\s+)?(?:flag\s+)?(?:rollout|enablement|launch))\b/i;
const NO_DEPLOY_APPROVED_RE = /\b(?:no\s+(?:specific\s+)?(?:merge|deploy(?:ment)?|flag\s+change)\s+(?:is\s+)?approved|(?:do\s+not|don['’]?t|never)\s+(?:merge|deploy|ship)|without\s+(?:merging|deploying)|hold\s+(?:deploy(?:ment)?|off\s+on\s+deploy(?:ing|ment)?)|wait(?:ing)?\s+(?:for\s+(?:my\s+|owner\s+)?(?:approval|sign-?off|permission)\s+)?(?:to|before)\s+deploy(?:ing)?|deploy(?:\s+(?:it|this|to\s+(?:staging|prod(?:uction)?)))?\s+only\s+(?:after|if|once|when)\s+(?:i|owner)\s+(?:approve|confirm|sign\s+off))\b/i;
const LOCAL_ONLY_OWNER_SCOPE_RE = /\b(?:locally\s+only|local\s+only|(?:do\s+not|don['’]?t|never|cannot|can['’]?t|won['’]?t|will\s+not|should\s+not|must\s+not|may\s+not|not\s+(?:allowed|permitted)\s+to|without|skip|avoid)\s+(?:[a-z]+\s+){0,5}(?:push(?:ing)?|pr\b|pull\s+request|open(?:ing)?\s+(?:a\s+)?pr|creat(?:e|ing)\s+(?:a\s+)?pr)|no\s+(?:pr\b|pull\s+request|push))\b/i;
const LOCAL_ONLY_DISALLOWED_MILESTONE_RE = /\b(?:push(?:\s+(?:branch|changes|commits?|to\s+(?:remote|origin|github)))?|open(?:ing)?\s+(?:a\s+)?pr|creat(?:e|ing)\s+(?:a\s+)?pr|pull\s+request|\bpr\b|merge\b|deploy(?:ment|ing)?|release\b|rollout|publish(?:ing)?|testflight|app\s+store|play\s+store|store\s+(?:submission|review)|staging|prod(?:uction)?)\b/i;
const LIFT_LOCAL_ONLY_RE = /\b(?:push\s+(?:it|the\s+branch|and\s+open)|open\s+(?:a\s+)?pr|create\s+(?:a\s+)?pr|go\s+ahead\s+and\s+push)\b/i;
const SKIP_TESTS_OWNER_SCOPE_RE = /\b(?:(?:do\s+not|don['’]?t|never|cannot|can['’]?t|won['’]?t|will\s+not|should\s+not|must\s+not|may\s+not|not\s+(?:allowed|permitted)\s+to|without|(?<!\b(?:do\s+not|don['’]?t|never|not)\s+)(?:skip(?:ping)?|avoid(?:ing)?|omit(?:ting)?))\s+(?:[a-z]+\s+){0,4}(?:run(?:ning)?\s+)?(?:any\s+)?(?:unit\s+|integration\s+|e2e\s+|local\s+)?(?:tests?|test\s+suite|verification|checks?)|no\s+(?:unit\s+|integration\s+|e2e\s+|local\s+)?(?:tests?|testing|verification))\b/i;
const LIFT_SKIP_TESTS_RE = /\b(?:run\s+(?:the\s+|all\s+)?(?:relevant\s+)?(?:unit\s+|integration\s+|e2e\s+|local\s+)?(?:tests?|test\s+suite|verification|checks?)|go\s+ahead\s+and\s+(?:run\s+)?(?:tests?|verify)|verify\s+(?:it|the\s+fix|with\s+tests?))\b/i;
const SKIP_TESTS_OMITTED_SENTENCE_RE = /\b(?:no\s+(?:unit\s+|integration\s+|e2e\s+|local\s+)?(?:tests?|checks?|verification)\s+(?:were\s+|have\s+been\s+)?run|(?:unit\s+|integration\s+|e2e\s+|local\s+)?(?:tests?|checks?|verification)\s+(?:were\s+|have\s+been\s+)?(?:skipped|omitted|not\s+run))\b/i;
const FUTURE_OR_SCHEDULED_DEPLOY_RE = /(?:\b(?:will\s+(?:be\s+)?(?:re)?deploy(?:ed|ing)?|going\s+to\s+(?:be\s+)?(?:re)?deploy(?:ed|ing)?|scheduled\s+(?:to\s+(?:be\s+)?(?:re)?deploy(?:ed)?|for\s+(?:re)?deploy(?:ment)?)|planned\s+(?:to\s+(?:be\s+)?(?:re)?deploy(?:ed)?|for\s+(?:re)?deploy(?:ment)?)|slated\s+(?:to\s+(?:be\s+)?(?:re)?deploy(?:ed)?|for\s+(?:re)?deploy(?:ment)?)|queued\s+(?:to\s+(?:be\s+)?(?:re)?deploy(?:ed)?|for\s+(?:re)?deploy(?:ment)?)|pending\s+(?:re)?deploy(?:ment)?|about\s+to\s+(?:be\s+)?(?:re)?deploy(?:ed)?|ready\s+to\s+(?:be\s+)?(?:re)?deploy(?:ed)?|needs?\s+to\s+be\s+(?:re)?deploy(?:ed)?|should\s+be\s+(?:re)?deploy(?:ed)?|would\s+be\s+(?:re)?deploy(?:ed)?|could\s+be\s+(?:re)?deploy(?:ed)?|might\s+be\s+(?:re)?deploy(?:ed)?|may\s+be\s+(?:re)?deploy(?:ed)?|to\s+be\s+(?:re)?deploy(?:ed)?|once\s+(?:it\s+is\s+|we\s+|the\s+[a-z0-9_-]+\s+is\s+)?(?:re)?deploy(?:ed)?|when\s+(?:it\s+is\s+|we\s+|the\s+[a-z0-9_-]+\s+is\s+)?(?:re)?deploy(?:ed)?|if\s+(?:it\s+is\s+|we\s+|the\s+[a-z0-9_-]+\s+is\s+)?(?:re)?deploy(?:ed)?|after\s+(?:it\s+is\s+)?(?:re)?deploy(?:ed|ing)?|before\s+(?:re)?deploy(?:ing|ment)?|propos(?:e|ed|ing)\s+(?:to\s+)?(?:re)?deploy(?:ing|ment)?|will\s+(?:go|be)\s+live|going\s+live\s+(?:at|on|in|later|tomorrow|tonight)|scheduled\s+to\s+go\s+live)\b|['’]ll\s+(?:be\s+)?(?:re)?deploy(?:ed)?\b)/i;
const REPORT_ONLY_OWNER_SCOPE_RE = /\b(?:report\s+(?:bugs?\s+|issues?\s+|findings?\s+)?only|read[- ]?only|(?:do\s+not|don['’]?t|never|cannot|can['’]?t|won['’]?t|will\s+not|should\s+not|must\s+not|may\s+not|not\s+(?:allowed|permitted)\s+to|without|skip|avoid)\s+(?:[a-z]+\s+){0,5}(?:fix(?:ing)?|edit(?:ing)?|patch(?:ing)?|modify(?:ing)?|change\s+code|touch\s+code))\b/i;
const CONDITIONAL_CODE_EDIT_RE = /\b(?:(?:go\s+ahead\s+and\s+)?(?:fix(?:ing)?|edit(?:ing)?|patch(?:ing)?|modify(?:ing)?|chang(?:e|ing)|touch(?:ing)?)\s+(?:the\s+|any\s+)?(?:bugs?|regressions?|issues?|code|files?|them|it)|you\s+(?:can|may)\s+(?:edit|fix|modify|patch))\b/i;
const CONDITIONAL_LOCAL_PUSH_RE = /\b(?:push(?:ing)?(?:\s+(?:it|the\s+branch|changes|commits?|and\s+open))?|open(?:ing)?\s+(?:a\s+|the\s+)?pr|creat(?:e|ing)\s+(?:a\s+|the\s+)?pr|go\s+ahead\s+and\s+push)\b/i;
const LIFT_REPORT_ONLY_RE = /\b(?:go\s+ahead\s+and\s+(?:fix|edit|patch|implement|deploy)|fix\s+(?:the\s+)?(?:bugs?|regressions?|issues?|them|it)|you\s+(?:can|may)\s+(?:edit|fix|modify|patch|deploy)|approved\s*[—:-]\s*deploy)\b/i;
const OWNER_STOP_CONTINUATION_RE = /\b(?:(?:do\s+not|don['’]?t|never|cannot|can['’]?t|won['’]?t|should\s+not|must\s+not|may\s+not|stop)\s+(?:continue|keep\s+going|auto[- ]?continue|resume(?:\s+working)?|proceed(?:ing)?|go\s+ahead|working\s+on\s+this)|stop\s+(?:after\s+this|here)|only\s+do\s+this\s+step|one\s+step\s+at\s+a\s+time|hold\s+off|wait\s+for\s+me)\b/i;
const NEGATED_STOP_COMMAND_RE = /\b(?:do\s+not|don['’]?t|never|not\s+to)\s+stop(?:\s+(?:working(?:\s+on\s+this)?|continuing|proceeding|here|after\s+this))?\b/gi;
const LIFT_OWNER_STOP_RE = /\b(?:continue|keep\s+going|resume(?:\s+working)?|proceed|go\s+ahead|finish\s+(?:it|the\s+goal)|(?:do\s+not|don['’]?t|never)\s+stop)\b/i;
const LIFT_NEGATED_PREFIX_RE = /\b(?:do\s+not|don['’]?t|never|not(?:\s+(?:yet|ready|able|allowed|permitted))?(?:\s+to)?|cannot|can['’]?t|couldn['’]?t|won['’]?t|will\s+not|shouldn['’]?t|should\s+not|mustn['’]?t|must\s+not|may\s+not|unable\s+to|without|hold(?:\s+off\s+on)?|wait(?:ing)?\s+(?:to|before|on|for)|skip|avoid|refus(?:e|ing)\s+to|declin(?:e|ing)\s+to)\b/i;
const OWNER_UNLOCK_RESOLVED_RE = /\b(?:is\s+available\s+now|now\s+available|blocker\s+(?:is\s+)?(?:cleared|resolved|unblocked)|unblocked\s+(?:now|and)|owner\s+(?:unblocked|unlocked|approved|provided|resolved)|finished\s+the\s+(?:refresh|unlock))\b/i;
const STORE_SUBMIT_MILESTONE_RE = /\b(?:submit|resubmit)\s+(?:(?:the|our|this)\s+)?(?:app|build|package)?\s*(?:for|to)\s+(?:(?:app\s+store|play\s+store|google\s+play|slack(?:\s+marketplace|\s+app\s+directory)?|store)\s+)?review\b/i;

const SUBSTEP_FINISH_RE = /\b(?:finished\s+the\s+(?:refresh|check|trace|scan|lookup|probe|unblock|rebase|sync)|check\s+succeeded|i\s+fixed\s+(?:it|the\s+bug|that)|applied\s+the\s+fix|unblocked\s+(?:it|the\s+check))\b/i;
const CODE_FIX_SUBSTEP_RE = /\b(?:i\s+fixed\s+(?:it|the\s+bug|that)|applied\s+the\s+fix|finished\s+the\s+(?:rebase|sync|unblock))\b/i;
const MULTI_STEP_GOAL_RE = /\b(?:then\b|and\s+then\b|after\s+(?:that|checking|the\s+check|refresh(?:ing)?)|followed\s+by\b|before\s+(?:finishing|stopping)|next\s*,)/i;
const TASK_CANCEL_NOUN_RE = /\b(?:cancel|abort|abandon|drop|scrap|kill|halt|call\s+off|forget(?:\s+about)?|disregard|never\s*mind(?:\s+about)?|ignore)\s+(?:the\s+|that\s+|this\s+|our\s+|my\s+)?(?:(?:[a-z0-9_-]+\s+){0,3}(?:task|goal|job|work|plan|request|ticket|project|objective|effort|experiment|training)|(?:previous|prior|old|earlier|original|current|training|benchmark|eval(?:uation)?|experiment)\s+run)\b/i;
const CANCEL_NEGATED_PREFIX_RE = /\b(?:do\s+not|don['’]?t|never|not(?:\s+to)?|cannot|can['’]?t|won['’]?t|will\s+not|should\s+not|shouldn['’]?t|must\s+not|mustn['’]?t)\b/i;
const STANDALONE_TASK_CANCEL_RE = /^\s*(?:actually\s*,?\s*)?(?:cancel(?:\s+(?:it|this|that|everything))?|abort(?:\s+(?:it|this|that|everything))?|abandon(?:\s+(?:it|this|that))?|drop\s+(?:it|this|that)|scrap\s+(?:it|this|that)|call\s+(?:it|this)\s+off|forget\s+(?:it|this|that|the\s+above)|scratch\s+that|never\s*mind(?:\s+(?:it|this|that))?)\s*[.!?]*\s*$/i;
const SCRATCH_OR_FORGET_THAT_RE = /\b(?:scratch\s+that|forget\s+(?:that|the\s+above|everything\s+(?:above|before))|never\s*mind\s*(?:that|the\s+(?:above|previous|old)\s+(?:task|goal|request|plan))?)\b/i;
const EXPLICIT_NEW_TASK_PIVOT_RE = /\b(?:new\s+(?:task|goal|objective|assignment|request)\s*[:—–-]|switch(?:ing)?\s+(?:tasks?|goals?|gears|focus)\s+(?:to\b|[:—–-])|pivot(?:ing)?\s+to\b|change\s+of\s+plan\s*[:—–-]|replac(?:e|ing)\s+(?:the\s+|that\s+|this\s+)?(?:previous\s+|old\s+|current\s+)?(?:task|goal)\s+with\b|start\s+(?:a\s+)?new\s+(?:task|goal)\s*[:—–-])/i;
const REPLACEMENT_LEAD_PREFIX_RE = /^(?:actually\s*,?\s*)?(?:instead|rather|now|new\s+(?:task|goal|objective|assignment|request)|change\s+of\s+plan|switch(?:ing)?\s+(?:tasks?|goals?|gears|focus)\s+to|pivot(?:ing)?\s+to|start\s+(?:a\s+)?new\s+(?:task|goal))\s*[,:;—–-]?\s*(?:please\s+)?/i;
const NEW_TASK_ACTION_RE = /\b(?:fix|implement|build|add|create|write|update|refactor|investigate|debug|audit|research|deploy|ship|train|submit|open|prepare|check|migrate|convert|replace|remove|clean|review|set\s+up|configure|run|test|verify|finish|complete)\b/i;
const DEPLOYED_EVIDENCE_RE = new RegExp(
  String.raw`\b(?:(?:re)?deployed(?:\s+(?:to\s+)?(?:staging|prod(?:uction)?|live|buildbot|distiller)|${DEPLOY_OBJ_PHRASE}\s+to\s+(?:staging|prod(?:uction)?|live|buildbot|distiller))|redeployed\b|deployment\s+(?:completed|succeeded|live|verified)|rollout\s+(?:completed|succeeded)|now\s+live\s+on\s+(?:staging|prod(?:uction)?))\b`,
  "i"
);
const PROD_DEPLOYED_EVIDENCE_RE = new RegExp(
  String.raw`\b(?:(?:re)?deployed(?:\s+(?:to\s+)?(?:staging\s+(?:and|&|,?\s*(?:and\s+)?then)\s+(?:to\s+)?)?(?:prod(?:uction)?|live|buildbot|distiller)|${DEPLOY_OBJ_PHRASE}\s+to\s+(?:staging\s+(?:and|&|,?\s*(?:and\s+)?then)\s+(?:to\s+)?)?(?:prod(?:uction)?|live|buildbot|distiller))|prod(?:uction)?\s+deploy(?:ment)?\s+(?:completed|succeeded|live|verified)|now\s+live\s+(?:on|in)\s+(?:staging\s+(?:and|&)\s+)?prod(?:uction)?)\b`,
  "i"
);
const STAGING_DEPLOYED_EVIDENCE_RE = new RegExp(
  String.raw`\b(?:(?:re)?deployed(?:\s+(?:to\s+)?(?:prod(?:uction)?\s+(?:and|&|,?\s*(?:and\s+)?then)\s+(?:to\s+)?)?staging|${DEPLOY_OBJ_PHRASE}\s+to\s+(?:prod(?:uction)?\s+(?:and|&|,?\s*(?:and\s+)?then)\s+(?:to\s+)?)?staging)|staging\s+deploy(?:ment)?\s+(?:completed|succeeded|live|verified)|now\s+live\s+(?:on|in)\s+(?:prod(?:uction)?\s+(?:and|&)\s+)?staging)\b`,
  "i"
);
const DEPLOY_NOT_STARTED_RE = /\b(?:deploy(?:ment)?\s+(?:has\s+not\s+started|hasn['’]?t\s+started|never\s+started|not\s+(?:yet\s+)?(?:started|done|run|completed))|(?:has|have|was|is)\s+not\s+(?:yet\s+)?been\s+(?:re)?deployed|not\s+(?:yet\s+)?deployed|qa\s+passed\s+locally|tested\s+locally\s+only)\b/i;
const NON_TARGET_DEPLOY_ENV_RE = /\b(?:(?:re)?deploy(?:ed|ing|ment)?|roll(?:ed)?\s*out|ship(?:ped)?|promot(?:ed)?|now\s+live)\b[^.!?\n]{0,40}\b(?:to|on|in)\s+(?:the\s+)?(?:(?:existing|current|already[- ]deployed|new)\s+)?(?:dev(?:elopment)?|local(?:host)?|preview|sandbox|qa|test(?:ing)?|canary|alpha|beta|demo|ephemeral|review\s+app|uat|pre[- ]?prod(?:uction)?|internal|gamma|[a-z0-9_]+-(?:env|dev|preview|sandbox|test|cluster)|(?:[a-z0-9_-]+\s+){1,2}(?:env(?:ironment)?|cluster|instance))\b/i;
const NON_TARGET_QA_ENV_NAMES = String.raw`(?:dev(?:elopment)?|local(?:host)?|preview|sandbox|canary|alpha|beta|demo|ephemeral|review\s+app|uat|pre[- ]?prod(?:uction)?|internal|gamma|qa\s+(?:env(?:ironment)?|server|cluster|build)|(?:test|testing|integration)\s+(?:env(?:ironment)?|server|cluster|instance|build)|[a-z0-9_]+-(?:env|dev|preview|sandbox|qa|test|cluster))`;
const NON_TARGET_QA_ENV_RE = new RegExp(
  String.raw`\b(?:(?:on|in|against)\s+(?:the\s+)?(?:(?:existing|current|already[- ]deployed|new)\s+)?${NON_TARGET_QA_ENV_NAMES}(?:\s+(?:env(?:ironment)?|build|server|instance|cluster|app))?|${NON_TARGET_QA_ENV_NAMES}\s+qa|qa\s+(?:passed|clean|verified|complete|succeeded)(?:\s+cleanly)?\s+(?:on|in|against)\s+(?:the\s+)?(?:(?:existing|current|already[- ]deployed|new)\s+)?${NON_TARGET_QA_ENV_NAMES}|(?:on|in|against)\s+(?:the\s+)?(?:[a-z0-9_-]+\s+){0,2}(?:env(?:ironment)?|sandbox|preview|review\s+app|cluster|instance))\b`,
  "i"
);
const DEPLOY_ROLLED_BACK_RE = /\b(?:rolled\s+back(?:\s+(?:to|the|staging|prod(?:uction)?|deployment|release|build|version))?|reverted\s+(?:the\s+)?(?:deploy(?:ment)?|release|build|staging|prod(?:uction)?)|rollback\s+(?:completed|succeeded|executed|triggered|performed|done))\b/i;
const QA_PASSED_RE = /\b(?:qa\s+(?:passed|clean|complete|succeeded|verified)|qa\s+(?:found|caught|hit)\s+(?:0|zero|no)\s+(?:qa\s+)?(?:bugs?|issues?|regressions?|failures?)|verified\s+(?:end[- ]to[- ]end|on\s+staging|on\s+prod(?:uction)?|live)\s+(?:cleanly|with\s+0|with\s+no)|0\s+(?:qa\s+)?(?:bugs?|issues?|failures?)\s+(?:found|remaining)|all\s+qa\s+(?:checks?|flows?|scenarios?)\s+pass(?:ed)?)\b/i;
const STAGING_OR_LOCAL_QA_QUALIFIER_RE = /\b(?:(?:on|in|against)\s+(?:staging|local(?:host)?)|staging\s+qa|local(?:ly)?\s+qa|qa\s+(?:passed|clean|verified|complete|succeeded)(?:\s+cleanly)?\s+(?:locally|on\s+staging|in\s+staging|on\s+local(?:host)?|in\s+local(?:host)?))\b/i;
const LOCAL_ONLY_QA_QUALIFIER_RE = /\b(?:(?:on|in|against)\s+local(?:host)?|local(?:ly)?\s+qa|qa\s+(?:passed|clean|verified|complete|succeeded)(?:\s+cleanly)?\s+(?:locally|on\s+local(?:host)?|in\s+local(?:host)?))\b/i;
const STAGING_QA_QUALIFIER_RE = /\b(?:(?:on|in|against)\s+(?:both\s+)?(?:the\s+)?(?:(?:existing|current|already[- ]deployed|new)\s+)?(?:(?:prod(?:uction)?|live)\s+(?:and|&|,)\s+(?:(?:on|in|against)\s+)?(?:the\s+)?(?:(?:existing|current|already[- ]deployed|new)\s+)?)?staging|(?:(?:prod(?:uction)?|live)\s+(?:and|&)\s+)?staging(?:\s+(?:and|&)\s+(?:prod(?:uction)?|live))?\s+qa|qa\s+(?:passed|clean|verified|complete|succeeded)(?:\s+cleanly)?\s+(?:on|in)\s+(?:both\s+)?(?:the\s+)?(?:(?:existing|current|already[- ]deployed|new)\s+)?(?:(?:prod(?:uction)?|live)\s+(?:and|&|,)\s+)?staging)\b/i;
const PROD_QA_QUALIFIER_RE = /\b(?:(?:on|in|against)\s+(?:both\s+)?(?:the\s+)?(?:(?:existing|current|already[- ]deployed|new)\s+)?(?:staging\s+(?:and|&|,)\s+(?:(?:on|in|against)\s+)?(?:the\s+)?(?:(?:existing|current|already[- ]deployed|new)\s+)?)?(?:prod(?:uction)?|live)|(?:staging\s+(?:and|&)\s+)?(?:prod(?:uction)?|live)(?:\s+(?:and|&)\s+staging)?\s+qa)\b/i;
const QA_NOT_STARTED_RE = /\bqa\s+(?:has\s+not|hasn['’]?t|not\s+yet)\s+(?:started|begun|run|completed|passed|been\s+(?:run|started|completed))\b/i;
const QA_BUGS_FOUND_RE = /\b(?:qa\s+(?:failed\b|(?:found|caught|hit)(?!\s+(?:0|zero|no)\b))|(?<!\b(?:0|zero|no)\s+)(?:bugs?|regressions?)\s+(?:found|remaining|during\s+qa)|failed\s+(?:on\s+staging|during\s+qa|live\s+qa)|still\s+broken\s+on\s+staging|regression\s+found\s+in\s+qa)\b/i;
const GLOBAL_ROLLOUT_DONE_RE = /\b(?:enabled|turned\s+on|rolled\s+out)\s+(?:the\s+)?(?:feature\s+)?(?:flag\s+)?(?:globally|for\s+everyone|to\s+100%)\b/i;
const GLOBAL_ROLLOUT_NEGATED_PREFIX_RE = /\b(?:not(?:\s+yet)?|hasn['’]?t|haven['’]?t|wasn['’]?t|isn['’]?t|aren['’]?t|won['’]?t|didn['’]?t|never|cannot|can['’]?t|awaiting|pending|ready\s+to|before|still\s+needs?\s+to|needs?\s+(?:owner\s+)?(?:approval|sign-?off)|should\s+not|will\s+not)\b/i;
const PUBLIC_STORE_INTENT_RE = /\b(?:app\s+store(?!\s+connect\b)|play\s+store|slack\s+(?:marketplace|app\s+directory|submission)|resubmit\s+(?:your\s+)?app|(?:submit|resubmit)\s+(?:(?:the|our|this)\s+)?(?:app\s+|build\s+|package\s+)?(?:for|to)\s+(?:(?:app\s+store|play\s+store|google\s+play|slack|store)\s+)?review|waiting\s+for\s+review)\b/i;
const INTERNAL_TESTFLIGHT_ONLY_RE = /\b(?:testflight\s+only|internal\s+(?:testing|distribution|beta)\s+only|for\s+internal\s+testing\s+only)\b/i;
const EXPLICIT_STORE_SUBMITTED_RE = /\b(?:submitted\s+(?:for|to)\s+(?:app\s+store|play\s+store|google\s+play|slack|store)\s*(?:review|submission)?|resubmitted\s+(?:to|for)\s+(?:slack|app\s+store|play\s+store|google\s+play|store))\b/i;
const PUBLIC_STORE_SUBMITTED_RE = /\b(?:waiting\s+for\s+(?:(?:app\s+store|play\s+store|google\s+play|slack|store|app)\s+)?review|submitted\s+(?:for|to)\s+(?:(?:app\s+store|play\s+store|google\s+play|slack|store|app)\s+)?review|resubmitted\s+(?:to|for)\s+(?:slack|app\s+store|play\s+store|google\s+play|store))\b/i;
const CODE_REVIEW_SUBJECT_RE = /\b(?:pr\s*#?\d+|pull\s+request|code\s+(?:changes?|diff|review)|commit|branch|patch|mr\s*!?\d+|merge\s+request)\b/i;
const STORE_SUBMISSION_CONTEXT_RE = /\b(?:app\s+store(?:\s+connect)?|play\s+store|google\s+play|slack(?:\s+(?:marketplace|app\s+directory))?|testflight|store\s+(?:review|submission|listing)|submission|build\b|binary|ipa|apk|aab|app\s+review|version\s+\d+(?:\.\d+)+)\b/i;
const TESTFLIGHT_UPLOAD_VALID_RE = /\buploaded\s+to\s+testflight\b[^.!?\n]{0,80}\b(?:valid|ready|distributed|internal)\b/i;
const TESTFLIGHT_UPLOAD_INVALID_RE = /\b(?:processing\s+failed|build\s+(?:is\s+)?(?:invalid|rejected|expired|missing\s+compliance|failed\s+processing)|invalid\s+binary|not\s+(?:yet\s+)?(?:valid|ready(?:\s+for\s+(?:internal\s+)?testing)?)|failed\s+to\s+(?:process|distribute)|unavailable\s+for\s+testing)\b/i;
const SUBMISSION_PREP_INCOMPLETE_RE = /\b(?:jobs?\s+were\s+skipped|no\s+(?:retry\s+)?upload\s+occurred|screenshots?\s+(?:are\s+)?(?:missing|not\s+(?:yet\s+)?(?:captured|updated|uploaded))|archive\s+(?:was\s+)?skipped|upload\s+(?:was\s+)?skipped|has\s+not\s+been\s+uploaded)\b/i;
const SUBMISSION_UNSUBMITTED_RE = /\b(?:still\s+shows?\s+[“"'`]?resubmit\s+your\s+app|not\s+(?:yet\s+)?submitted|has\s+not\s+been\s+(?:submitted|resubmitted)|remains?\s+unsubmitted)\b/i;
const SUBMISSION_READY_TO_SUBMIT_RE = /\b(?:screenshots?\s+(?:are\s+)?(?:ready|uploaded|updated)\s+and\s+(?:build|package)\s+(?:is\s+)?ready|build\s+(?:is\s+)?(?:ready|uploaded|valid)\s+for\s+(?:store\s+)?(?:submission|review)|ready\s+to\s+(?:submit|resubmit)\s+(?:for|to)\s+(?:app\s+store|play\s+store|slack)?\s*review|(?:app\s+store|play\s+store|slack|store)\s+(?:re)?submission\s+(?:still\s+)?(?:requires?|needs?|awaits?)\s+(?:your|owner)\s+(?:approval|sign-?off|review|go[- ]?ahead))\b/i;
const SUBMISSION_AWAITS_OWNER_SIGNOFF_RE = /\b(?:app\s+store|play\s+store|slack|store)\s+(?:re)?submission\s+(?:still\s+)?(?:requires?|needs?|awaits?)\s+(?:your|owner)\s+(?:approval|sign-?off|review|go[- ]?ahead)\b/i;
const PR_MERGED_TEXT_RE = /\b(?:squash[- ]?merged|merged\s+(?:into\s+main|cleanly|pr\s*#?\d+)|pr\s*#?\d+\s+(?:is\s+)?merged)\b/i;
const CI_VERIFIED_RE = /\b(?:ci\s+(?:is\s+)?green|all\s+(?:\d+\s+)?(?:tests?|checks?|suites?)\s+pass(?:ed|ing)?|pr\s*#?\d+\s+(?:opened|updated|ready))\b/i;
const CONFUSED_OR_FRUSTRATED_RE = /\b(?:i['’]?m\s+(?:confused|unsure|stuck|not\s+sure\s+which)|unclear\s+which\s+(?:direction|approach|option)|contradictory\s+requirements?|need\s+(?:your|owner)\s+(?:clarification|guidance|direction)\s+before\s+continuing)\b/i;
const OWNER_UNLOCK_BLOCK_RE = new RegExp([
  String.raw`\bblocked\s+(?:only\s+)?by\s+missing\s+consequence\s+data\b`,
  String.raw`\bone\s+(?:normal|ordinary)\s+review\s+of\s+a\s+pending\s+draft\b`,
  String.raw`\b(?:tailscale\s+(?:ssh\s+)?check|approve\s+the\s+new\s+.*check|to\s+authenticate,\s*visit:\s*https?:\/\/)\b`,
  String.raw`\b(?:an?\s+)?(?:authorized\s+)?(?:infrastructure\s+|infra\s+)?(?:ci\s*\/\s*operator|operator(?:\s+or\s+ci\s+role)?|ci\s+role)\s+(?:must|needs?\s+to)\s+(?:apply|run|approve|grant|unlock|deploy)\b`,
  String.raw`\brequires?\s+(?:an?\s+)?(?:authorized\s+)?(?:infrastructure\s+|infra\s+)?(?:ci\s*\/\s*operator|operator(?:\s+or\s+ci\s+role)?|ci\s+role)\s+to\s+(?:apply|run|approve|grant|unlock|deploy)\b`,
  String.raw`\b[a-z0-9_.-]+\s+lacks\s+[` + "`'\"?" + String.raw`]?(?:[a-z0-9-]+:[A-Z][A-Za-z0-9]+|iam|eks|ec2)\b`,
  String.raw`\b(?:(?:blocked\s+(?:by|on)|hit(?:\s+a)?|stuck\s+(?:on|at)|requires?|needs?|awaiting|waiting\s+(?:on|for)|prompted\s+(?:for|by)|challenged\s+by|enter(?:\s+the)?|complete(?:\s+the)?|solve(?:\s+the)?)\s+(?:an?\s+|your\s+|human\s+|interactive\s+|manual\s+)?(?:2fa|two[- ]factor(?:\s+(?:auth(?:entication)?|code|prompt|challenge))?|captcha|cloudflare\s+turnstile|recaptcha|hcaptcha)|(?:2fa|two[- ]factor|captcha)\s+(?:challenge|prompt|gate|wall|code\s+(?:required|needed)|blocked|blocking)|verify\s+you\s+are\s+human|owner\s+action\s+(?:needed|required))\b`
].join("|"), "i");

const FULL_GOAL_DONE_RE = /\b(?:all\s+(?:in[- ]scope\s+)?(?:goals?|milestones?|benchmarks?|stages?|checks?|requirements?)\s+(?:are|have\s+been)\s+(?:met|complete|completed|verified|done|passed)|definition\s+of\s+done\s+(?:is|has\s+been)\s+(?:met|satisfied|completed)|100%\s+(?:complete|done|verified)|nothing\s+(?:else|more|left)\s+(?:is\s+)?(?:needed|remaining|to\s+do))\b/i;
const FULL_GOAL_MILESTONE_CLEAR_RE = /\b(?:all\s+(?:in[- ]scope\s+)?(?:goals?|milestones?|benchmarks?|stages?|requirements?)\s+(?:are|have\s+been)\s+(?:met|complete|completed|verified|done|passed)|definition\s+of\s+done\s+(?:is|has\s+been)\s+(?:met|satisfied|completed)|100%\s+(?:complete|done|verified)|nothing\s+(?:else|more|left)\s+(?:is\s+)?(?:needed|remaining|to\s+do))\b/i;

const OPEN_MILESTONE_SIGNAL_RE = /\b(?:remains?\s+(?:stopped|open|no[- ]?go|pending|blocked|unfinished|incomplete)|(?:has|have|did)\s+not\s+(?:yet\s+)?(?:started|begun|pass(?:ed)?|succeed(?:ed)?|complete(?:d)?|verified)|not\s+(?:yet\s+)?(?:started|begun|complete|completed|verified|done|trained|deployed|qa'?d|green|passing|passed)|no\s+real\s+training|0\/[1-9]\d*|still\s+(?:open|pending|failing|unfinished|failing\s+gates|needs?\s+(?:a\s+|to\s+)?(?:training|run|work|fix|verification|qa|deploy|benchmark|test))|failed\s+.*gates?)\b/i;
const OPEN_MILESTONE_STATUS_RE = /\b(?:pending|in\s+progress|wip|work\s+in\s+progress|todo|to\s+do|queued|ongoing|unstarted|incomplete|unfinished)\b/i;
const NEGATED_OPEN_STATUS_RE = /\b(?:no|0|zero|none)\s+(?:[a-z]+\s+){0,2}(?:pending|open|incomplete|unfinished|todo|remaining)\b/i;
const DONE_MILESTONE_SIGNAL_RE = /\b(?:loaded\s+and\s+serving|passed\s+(?:holdout\s+)?checks?|merged\s+and\s+installed|verified\s+with\s+\d+|completed\s+successfully|completed\b|complete\b(?=\s*(?:[.,;!?()—–]|$)|\s+(?:-|and\b|with\b|on\b|for\b|in\b|after\b|via\b|at\b))|finished\b|succeeded\b|all\s+(?:\d+\s+)?(?:tests?|checks?|benchmarks?)\s+pass(?:ed)?|done\b|green\b)\b/i;
const DONE_MILESTONE_NEGATED_PREFIX_RE = /(?:\b(?:not(?:\s+yet)?|hasn['’]?t|haven['’]?t|wasn['’]?t|isn['’]?t|aren['’]?t|won['’]?t|didn['’]?t|never|cannot|can['’]?t|awaiting|pending|ready\s+to|before|still\s+needs?\s+to|needs?\s+(?:to\b|(?:owner\s+)?(?:approval|sign-?off))|have\s+to|has\s+to|must|should(?:\s+not)?|will(?:\s+not)?|failed\s+to|unable\s+to|waiting\s+to|left\s+to|remaining\s+to|in\s+order\s+to)\b|\bto\s+$)/i;
const PASS_FRACTION_RE = /\b(\d+)\s*\/\s*(\d+)\s+(?:(?:[a-z0-9_-]+\s+){0,3})?(?:pass(?:ed|ing)?|complete(?:d)?|done|green|verified|met|succeeded)\b/gi;
const PASS_FRACTION_AFTER_VERB_RE = /\b(?:pass(?:ed|ing)?|complete(?:d)?|verified|met|succeeded)\s+(\d+)\s*\/\s*(\d+)(?:\s+[a-z0-9_-]+){0,3}\b/gi;
const FAILED_SCENARIO_RE = /\b(?:scenarios?|checks?|flows?|tests?|cases?|suites?|steps?)\s+(?:failed|failing)\b/i;
const ZERO_FAILED_SCENARIO_RE = /\b(?:0|zero|no)\s+(?:[a-z0-9_-]+\s+){0,2}(?:scenarios?|checks?|flows?|tests?|cases?|suites?|steps?)\s+(?:failed|failing)\b/i;
const PRE_DEPLOY_QA_RE = /\b(?:for\s+(?:the\s+)?(?:previous|prior|old(?:er)?|earlier)\s+(?:build|deploy(?:ment)?|release|version)|before\s+(?:the\s+)?(?:new\s+)?(?:deploy(?:ment)?|redeploy(?:ment)?|release)|pre[- ]?deploy(?:ment)?\s+qa)\b/i;
const GENERIC_BLOCKED_RE = /\b(?:still\s+blocked|blocked\s+(?:on|by)\b|remains?\s+blocked)\b/i;

const TEST_SUITE_GENERIC_MODIFIERS = new Set([
  "a", "an", "the", "all", "every", "each", "both", "these", "those", "our", "my", "your", "their", "its",
  "zero", "no", "remaining", "existing", "affected", "relevant", "focused", "targeted", "automated",
  "full", "entire", "whole", "new", "old", "other", "more", "few", "several", "many", "some", "any",
  "earlier", "previously", "initially", "originally", "first", "then", "also", "just", "only",
  "fixed", "them", "ran", "running", "reran", "re-ran", "verified", "checked", "after", "before",
  "when", "since", "that", "which", "so", "but", "yet", "however", "although", "while",
  "failed", "failing", "passed", "passing", "broken", "flaky", "total", "test", "tests", "suite", "suites",
  "check", "checks", "scenario", "scenarios", "flow", "flows", "case", "cases", "step", "steps", "failure", "failures",
  "ci", "and", "or", "of", "in", "on", "for", "with", "are", "is", "were", "was", "have", "has", "been", "still", "now"
]);

const TEST_FAIL_PHRASE_RE = /\b(?:(?:[1-9]\d*\s+)?(?:[a-z][a-z0-9_-]{1,24}\s+(?:(?:and|or)\s+[a-z][a-z0-9_-]{1,24}\s+)?){0,2}(?:tests?|test\s+suites?|suites?|scenarios?|flows?|cases?|checks?|steps?)\s+(?:(?:are|is|were|was|have|has)\s+)?(?:still\s+)?(?:failed|failing))\b/gi;
const TEST_PASS_EXPLICIT_RE = /\b(?:all\s+(?:\d+\s+)?(?:[a-z][a-z0-9_-]{1,24}\s+(?:(?:and|or)\s+[a-z][a-z0-9_-]{1,24}\s+)?){0,2}(?:tests?|test\s+suites?|suites?|checks?|scenarios?|flows?|cases?)\s+pass(?:ed|ing)?|(?:0|zero|no)\s+(?:[a-z][a-z0-9_-]{1,24}\s+(?:(?:and|or)\s+[a-z][a-z0-9_-]{1,24}\s+)?){0,2}(?:tests?|test\s+suites?|suites?|checks?|scenarios?|flows?|cases?)\s+(?:failed|failing)|(?:[a-z][a-z0-9_-]{1,24}\s+(?:(?:and|or)\s+[a-z][a-z0-9_-]{1,24}\s+)?){0,2}(?:test|ci)\s+failures?\s+(?:are\s+|have\s+been\s+)?(?:fixed|resolved))\b/gi;
const TEST_PASS_BARE_SUITE_RE = /\b(?:[a-z][a-z0-9_-]{1,24}\s+(?:(?:and|or)\s+[a-z][a-z0-9_-]{1,24}\s+)?){1,2}(?:tests?|test\s+suites?|suites?|scenarios?|flows?|cases?)\s+(?:all\s+)?(?:pass(?:ed|ing)?|are\s+green|green|fixed|resolved)\b/gi;
const PASS_NEGATED_PREFIX_RE = /\b(?:not|never|didn'?t|did\s+not|haven'?t|have\s+not|hasn'?t|has\s+not|won'?t|cannot|can'?t)\s+$/i;

function extractTestSuiteQualifiers(phrase) {
  const head = String(phrase ?? "")
    .replace(/\b(?:tests?|test\s+suites?|suites?|checks?|scenarios?|flows?|cases?|steps?|failures?)\b[\s\S]*$/i, "")
    .toLowerCase();
  const segments = head.split(/\b(?:and|or)\b/i);
  const suites = [];
  for (const seg of segments) {
    const tokens = (seg.match(/[a-z][a-z0-9_-]{1,24}/g) ?? []).filter((tok) => !TEST_SUITE_GENERIC_MODIFIERS.has(tok));
    if (!tokens.length) continue;
    const joined = tokens.join(" ");
    if (!suites.includes(joined)) suites.push(joined);
  }
  return suites;
}

const VERIFICATION_CATEGORIES = [
  {
    id: "build",
    failRe: /\b(?:build|compil(?:e|ation)|xcodebuild|swift\s+build)\s+(?:failed|is\s+failing|still\s+failing|errored|broken)\b/i,
    passRe: /\b(?:build|compil(?:e|ation)|xcodebuild|swift\s+build)\s+(?:passed|succeeded|is\s+green|green|fixed|resolved)\b/i
  },
  {
    id: "lint",
    failRe: /\b(?:lint(?:er|ing)?|eslint|ruff)\s+(?:failed|is\s+failing|still\s+failing|errored)\b/i,
    passRe: /\b(?:lint(?:er|ing)?|eslint|ruff)\s+(?:passed|clean|succeeded|is\s+green|green|fixed|resolved)\b/i
  },
  {
    id: "typecheck",
    failRe: /\b(?:typecheck(?:ing)?|tsc|mypy|pyright)\s+(?:failed|is\s+failing|still\s+failing|errored)\b/i,
    passRe: /\b(?:typecheck(?:ing)?|tsc|mypy|pyright)\s+(?:passed|clean|succeeded|is\s+green|green|fixed|resolved)\b/i
  },
  {
    id: "ci",
    failRe: /\b(?:ci|checks?)\s+(?:failed|are\s+failing|is\s+failing|still\s+failing|is\s+red)\b/i,
    passRe: /\b(?:ci|all\s+(?:\d+\s+)?checks?)\s+(?:pass(?:ed|ing)?|succeeded|is\s+green|are\s+green|green|fixed|resolved)\b/i
  }
];

const VERIF_UNRUN_RE = /\b(?:(?:have|has|were|was|are|is)\s+not(?:\s+yet)?\s+(?:been\s+)?(?:re-?run|run|executed|tested|checked|verified|built|compiled|started|completed)|not(?:\s+yet)?\s+(?:been\s+)?(?:re-?run|run|executed|tested|checked|verified|built|compiled)|haven['’]?t\s+(?:been\s+)?(?:re-?run|run|executed|tested|checked|verified|built)|hasn['’]?t\s+(?:been\s+)?(?:re-?run|run|executed|tested|checked|verified|built)|(?:were|was|are|is)\s+(?:skipped|omitted|unrun|pending))\b/i;

function findUnresolvedVerificationFailures(text) {
  const clauses = String(text ?? "")
    .split(/\r?\n|(?<=[.!?])\s+|;\s*|\s*,?\s+\b(?:but|however|although|while)\b\s*|\s*,\s*(?=(?:0|zero|no|all|[1-9]\d*)\s+(?:[a-z0-9_-]+\s+){0,2}(?:tests?|test\s+suites?|suites?|checks?|scenarios?|flows?|cases?)\b)/i)
    .map((s) => s.trim())
    .filter(Boolean);
  const unresolved = new Set();
  for (const clause of clauses) {
    const cleanedZero = clause.replace(new RegExp(ZERO_FAILED_SCENARIO_RE.source, "gi"), "");
    for (const cat of VERIFICATION_CATEGORIES) {
      if (cat.failRe.test(cleanedZero)) {
        unresolved.add(cat.id);
      } else if (cat.passRe.test(clause)) {
        const m = cat.passRe.exec(clause);
        const before = m ? clause.slice(0, m.index) : "";
        if (!PASS_NEGATED_PREFIX_RE.test(before)) {
          unresolved.delete(cat.id);
        }
      }
    }
    let hadTestFail = false;
    const unrunMatch = VERIF_UNRUN_RE.exec(cleanedZero);
    if (unrunMatch && !/\bqa\b/i.test(cleanedZero)) {
      const head = cleanedZero.slice(0, unrunMatch.index);
      if (/\b(?:build|compil(?:e|ation)|xcodebuild|swift\s+build)\b/i.test(head)) {
        unresolved.add("build");
        hadTestFail = true;
      }
      if (/\b(?:lint(?:er|ing)?|eslint|ruff)\b/i.test(head)) {
        unresolved.add("lint");
        hadTestFail = true;
      }
      if (/\b(?:typecheck(?:ing)?|tsc|mypy|pyright)\b/i.test(head)) {
        unresolved.add("typecheck");
        hadTestFail = true;
      }
      if (/\bci\b/i.test(head)) {
        unresolved.add("ci");
        hadTestFail = true;
      }
      if (/\b(?:tests?|test\s+suites?|suites?)\b/i.test(head)) {
        const cleanedHead = head.replace(/\b(?:build|compil(?:e|ation)|xcodebuild|lint(?:er|ing)?|eslint|ruff|typecheck(?:ing)?|tsc|mypy|pyright|ci)\b/gi, " ");
        const suites = extractTestSuiteQualifiers(cleanedHead);
        if (suites.length) {
          for (const suite of suites) unresolved.add(`tests:${suite}`);
        } else {
          unresolved.add("tests:generic");
        }
        hadTestFail = true;
      }
    }
    TEST_FAIL_PHRASE_RE.lastIndex = 0;
    let failMatch;
    while ((failMatch = TEST_FAIL_PHRASE_RE.exec(cleanedZero)) !== null) {
      hadTestFail = true;
      const suites = extractTestSuiteQualifiers(failMatch[0]);
      if (suites.length) {
        for (const suite of suites) unresolved.add(`tests:${suite}`);
      } else {
        unresolved.add("tests:generic");
      }
    }
    if (!hadTestFail) {
      let matchedExplicit = false;
      TEST_PASS_EXPLICIT_RE.lastIndex = 0;
      let passMatch;
      while ((passMatch = TEST_PASS_EXPLICIT_RE.exec(clause)) !== null) {
        const before = clause.slice(0, passMatch.index);
        if (PASS_NEGATED_PREFIX_RE.test(before)) continue;
        matchedExplicit = true;
        const suites = extractTestSuiteQualifiers(passMatch[0]);
        if (suites.length) {
          for (const key of [...unresolved]) {
            if (!key.startsWith("tests:")) continue;
            const failedSuite = key.slice("tests:".length);
            if (failedSuite === "generic") continue;
            if (suites.some((q) => failedSuite === q || failedSuite.split(" ").includes(q))) {
              unresolved.delete(key);
            }
          }
        } else {
          for (const key of [...unresolved]) {
            if (key.startsWith("tests:")) unresolved.delete(key);
          }
        }
      }
      if (!matchedExplicit) {
        TEST_PASS_BARE_SUITE_RE.lastIndex = 0;
        while ((passMatch = TEST_PASS_BARE_SUITE_RE.exec(clause)) !== null) {
          const before = clause.slice(0, passMatch.index);
          if (PASS_NEGATED_PREFIX_RE.test(before)) continue;
          const suites = extractTestSuiteQualifiers(passMatch[0]);
          if (suites.length) {
            for (const key of [...unresolved]) {
              if (!key.startsWith("tests:")) continue;
              const failedSuite = key.slice("tests:".length);
              if (failedSuite === "generic") continue;
              if (suites.some((q) => failedSuite === q || failedSuite.split(" ").includes(q))) {
                unresolved.delete(key);
              }
            }
          } else {
            unresolved.delete("tests:generic");
          }
        }
      }
    }
  }
  return unresolved;
}

function hasUnresolvedTestFailuresIn(text) {
  return findUnresolvedVerificationFailures(text).size > 0;
}

const SUITE_DONE_CLAUSE_RE = /\b(?:pass(?:ed|ing)?|complete(?:d)?|finished|done|green|clean(?:ly)?|fixed|resolved|succeeded|ok|verified|(?:0|zero|no)\s+(?:[a-z0-9_-]+\s+){0,2}(?:fail(?:ed|ing|ures?)|errors?))\b/i;
const VERIF_NOT_RERUN_RE = /\b(?:not(?:\s+yet)?\s+(?:re-?run|run|executed|tested|checked|verified)|(?:were|was|have\s+been|has\s+been|are|is)\s+not(?:\s+yet)?\s+(?:re-?run|run|executed|tested|checked|verified)|skipped|omitted|unrun)\b/i;

function remainingVerificationFailureKeys(prevKeys, recoveryText, { label = "" } = {}) {
  const remaining = new Set(Array.isArray(prevKeys) ? prevKeys : []);
  const text = String(recoveryText ?? "").trim();
  const freshFailures = findUnresolvedVerificationFailures(text);
  const labelFailures = freshFailures.size === 0 && label ? findUnresolvedVerificationFailures(`${label} ${text}`) : new Set();
  for (const fk of [...freshFailures, ...labelFailures]) remaining.add(fk);
  if (!text || remaining.size === 0) return [...remaining];

  const clauses = text
    .split(/\r?\n|(?<=[.!?])\s+|;\s*|\s*,?\s+\b(?:but|however|although|while|though|whereas|except)\b\s*/i)
    .map((c) => c.trim())
    .filter(Boolean);
  const blockedEntries = [];
  for (let i = 0; i < clauses.length; i += 1) {
    const c = clauses[i];
    const isNotRerun = VERIF_NOT_RERUN_RE.test(c);
    const clauseFailures = findUnresolvedVerificationFailures(c);
    if (isNotRerun || clauseFailures.size > 0) {
      blockedEntries.push({ idx: i, clause: c, isNotRerun, failures: clauseFailures });
    }
  }
  const isBlockedForClause = (key, clauseIdx, { explicitSuiteMatch = false } = {}) => {
    if (freshFailures.has(key) || labelFailures.has(key)) return true;
    if (key.startsWith("tests:")) {
      const suite = key.slice("tests:".length);
      if (suite !== "generic") {
        const suiteRe = new RegExp(`\\b${suite.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\b`, "i");
        for (const entry of blockedEntries) {
          if (!suiteRe.test(entry.clause)) continue;
          if (entry.idx >= clauseIdx) return true;
          if (entry.isNotRerun && !explicitSuiteMatch) return true;
        }
      } else {
        for (const entry of blockedEntries) {
          if (entry.idx >= clauseIdx && (entry.failures.has("tests:generic") || (entry.isNotRerun && /\b(?:tests?|test\s+suites?|suites?)\b/i.test(entry.clause)))) {
            return true;
          }
        }
      }
      return false;
    }
    const catRe = new RegExp(`\\b${key.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\b`, "i");
    for (const entry of blockedEntries) {
      if (entry.idx >= clauseIdx && (entry.failures.has(key) || (entry.isNotRerun && catRe.test(entry.clause)))) {
        return true;
      }
    }
    return false;
  };

  const labelLower = String(label ?? "").toLowerCase();
  const labelCategory = /\b(?:build|compil(?:e|ation)|xcodebuild)\b/.test(labelLower) ? "build"
    : /\b(?:lint(?:er|ing)?|eslint|ruff)\b/.test(labelLower) ? "lint"
      : /\b(?:typecheck(?:ing)?|tsc|mypy|pyright)\b/.test(labelLower) ? "typecheck"
        : /\bci\b/.test(labelLower) ? "ci"
          : /\btests?\b/.test(labelLower) ? "tests" : null;

  for (let clauseIdx = 0; clauseIdx < clauses.length; clauseIdx += 1) {
    const clause = clauses[clauseIdx];
    if (VERIF_NOT_RERUN_RE.test(clause) || findUnresolvedVerificationFailures(clause).size > 0) continue;
    const cleanedZero = clause.replace(new RegExp(ZERO_FAILED_SCENARIO_RE.source, "gi"), "");
    if (OPEN_MILESTONE_SIGNAL_RE.test(cleanedZero) || hasUnfinishedProseStatus(cleanedZero) || analyzePassFractions(clause).hasPartial) continue;
    const fracs = analyzePassFractions(clause);
    const hasAffirmativeSuccess = (fracs.hasFull && !fracs.hasPartial)
      || hasAffirmativeSentenceMatch(clause, SUITE_DONE_CLAUSE_RE, DONE_MILESTONE_NEGATED_PREFIX_RE);
    if (!hasAffirmativeSuccess) continue;

    let matchedExplicitCategory = null;
    for (const cat of VERIFICATION_CATEGORIES) {
      if (cat.passRe.test(clause) || (new RegExp(`\\b${cat.id}\\b`, "i").test(clause) && hasAffirmativeSuccess)) {
        matchedExplicitCategory = cat.id;
        if (!isBlockedForClause(cat.id, clauseIdx)) remaining.delete(cat.id);
      }
    }
    if (!matchedExplicitCategory && labelCategory && labelCategory !== "tests" && !/\b(?:tests?|suites?)\b/i.test(clause)) {
      if (!isBlockedForClause(labelCategory, clauseIdx)) remaining.delete(labelCategory);
    }

    const explicitTestPass = new RegExp(TEST_PASS_EXPLICIT_RE.source, "i").exec(clause);
    const mentionsTestsOrSuite = /\b(?:tests?|test\s+suites?|suites?|scenarios?|flows?|cases?)\b/i.test(clause);
    if (explicitTestPass && !PASS_NEGATED_PREFIX_RE.test(clause.slice(0, explicitTestPass.index))) {
      const suites = extractTestSuiteQualifiers(explicitTestPass[0]);
      if (suites.length === 0) {
        for (const key of [...remaining]) {
          if (key.startsWith("tests:") && !isBlockedForClause(key, clauseIdx, { explicitSuiteMatch: false })) remaining.delete(key);
        }
      } else {
        for (const key of [...remaining]) {
          if (!key.startsWith("tests:")) continue;
          const failedSuite = key.slice("tests:".length);
          if (failedSuite === "generic") continue;
          if (suites.some((q) => failedSuite === q || failedSuite.split(" ").includes(q))) {
            if (!isBlockedForClause(key, clauseIdx, { explicitSuiteMatch: true })) remaining.delete(key);
          }
        }
      }
      continue;
    }
    if (mentionsTestsOrSuite) {
      const suites = extractTestSuiteQualifiers(clause);
      if (suites.length > 0) {
        for (const key of [...remaining]) {
          if (!key.startsWith("tests:")) continue;
          const failedSuite = key.slice("tests:".length);
          if (failedSuite === "generic") continue;
          if (suites.some((q) => failedSuite === q || failedSuite.split(" ").includes(q))) {
            if (!isBlockedForClause(key, clauseIdx, { explicitSuiteMatch: true })) remaining.delete(key);
          }
        }
      } else if (/\ball\b/i.test(clause) || /\b(?:0|zero|no)\s+(?:tests?|fail)/i.test(clause)) {
        for (const key of [...remaining]) {
          if (key.startsWith("tests:") && !isBlockedForClause(key, clauseIdx, { explicitSuiteMatch: false })) remaining.delete(key);
        }
      } else if (!isBlockedForClause("tests:generic", clauseIdx)) {
        remaining.delete("tests:generic");
      }
    } else if (!matchedExplicitCategory && labelCategory === "tests") {
      if (/\ball\s+(?:\d+\s+)?(?:tests?|suites?|checks?|passing|passed|green)\b/i.test(clause) || (fracs.hasFull && !fracs.hasPartial)) {
        for (const key of [...remaining]) {
          if (key.startsWith("tests:") && !isBlockedForClause(key, clauseIdx, { explicitSuiteMatch: false })) remaining.delete(key);
        }
      } else if (!isBlockedForClause("tests:generic", clauseIdx)) {
        remaining.delete("tests:generic");
      }
    }
  }
  return [...remaining];
}

function analyzePassFractions(text) {
  let hasPartial = false;
  let hasFull = false;
  const s = String(text ?? "");
  for (const re of [PASS_FRACTION_RE, PASS_FRACTION_AFTER_VERB_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      const num = Number(m[1]);
      const den = Number(m[2]);
      if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) continue;
      if (num < den) hasPartial = true;
      else if (num >= den) hasFull = true;
    }
  }
  return { hasPartial, hasFull };
}

function sentenceHasQaFailure(sentence) {
  const s = String(sentence ?? "");
  if (QA_BUGS_FOUND_RE.test(s)) return true;
  if (analyzePassFractions(s).hasPartial) return true;
  if (FAILED_SCENARIO_RE.test(s) && !ZERO_FAILED_SCENARIO_RE.test(s)) return true;
  return false;
}

const STORE_TARGET_RULES = [
  {
    id: "app_store",
    intentRe: /\bapp\s+store(?!\s+connect\b)/i,
    mentionRe: /\bapp\s+store(?:\s+connect)?\b/i
  },
  {
    id: "play_store",
    intentRe: /\b(?:play\s+store|google\s+play)\b/i,
    mentionRe: /\b(?:play\s+store|google\s+play)\b/i
  },
  {
    id: "slack",
    intentRe: /\bslack\s+(?:marketplace|app\s+directory|submission|review|resubmit)\b|\b(?:submit|resubmit)\s+(?:(?:the|our|this)\s+)?(?:app\s+|build\s+)?(?:to|for)\s+slack\b/i,
    mentionRe: /\bslack(?:\s+(?:marketplace|app\s+directory|review|submission))?\b/i
  }
];

function extractRequestedStoreTargets(text) {
  const s = String(text ?? "");
  if (!s) return [];
  const targets = [];
  for (const rule of STORE_TARGET_RULES) {
    if (hasAffirmativeSentenceMatch(s, rule.intentRe, WORKFLOW_PROHIBITED_PREFIX_RE)) {
      targets.push(rule.id);
    }
  }
  return targets.sort();
}

function detectPublicStoreSubmittedTargets(text, { requiredTargets = [] } = {}) {
  const s = String(text ?? "");
  if (!s) return { submitted: false, targets: [] };
  const sentences = s.split(/\r?\n|(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
  const hasStoreContext = STORE_SUBMISSION_CONTEXT_RE.test(s);
  const found = new Set();
  for (const sentence of sentences) {
    const explicitHit = hasAffirmativeSentenceMatch(sentence, EXPLICIT_STORE_SUBMITTED_RE);
    const qualifiedHit = !explicitHit
      && hasAffirmativeSentenceMatch(sentence, PUBLIC_STORE_SUBMITTED_RE)
      && !CODE_REVIEW_SUBJECT_RE.test(sentence)
      && (hasStoreContext || STORE_SUBMISSION_CONTEXT_RE.test(sentence));
    if (!explicitHit && !qualifiedHit) continue;
    const namedStores = STORE_TARGET_RULES
      .filter((r) => hasAffirmativeSentenceMatch(sentence, r.mentionRe, WORKFLOW_PROHIBITED_PREFIX_RE))
      .map((r) => r.id);
    if (namedStores.length > 0) {
      for (const st of namedStores) found.add(st);
    } else if (requiredTargets.length === 1) {
      found.add(requiredTargets[0]);
    } else if (requiredTargets.length > 1) {
      if (/\b(?:both|all)\b/i.test(sentence)) {
        for (const st of requiredTargets) found.add(st);
      }
    } else {
      found.add("generic");
    }
  }
  const targets = [...found].sort();
  const submitted = requiredTargets.length > 0
    ? requiredTargets.every((t) => found.has(t))
    : targets.length > 0;
  return { submitted, targets };
}

function hasPublicStoreSubmittedEvidence(text) {
  return detectPublicStoreSubmittedTargets(text).submitted;
}

function detectDeployedEnvsIn(text, { requiresProdDeploy = false, requiresStagingDeploy = false, prodDeployNegated = false } = {}) {
  const s = String(text ?? "");
  if (!s) return { envs: [], deployedProd: false, deployedStaging: false, deployedAny: false };
  const sentences = s.split(/\r?\n|(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
  const envs = new Set();
  let deployedProd = false;
  let deployedStaging = false;
  let deployedAny = false;
  for (const sentence of sentences) {
    if (DEPLOY_NOT_STARTED_RE.test(sentence) || FUTURE_OR_SCHEDULED_DEPLOY_RE.test(sentence)) continue;
    const isProd = !prodDeployNegated
      && hasAffirmativeSentenceMatch(sentence, PROD_DEPLOYED_EVIDENCE_RE)
      && !/\bprod(?:uction)?\s+deploy(?:ment)?\s+(?:has\s+not|hasn['’]?t|not\s+yet)\b/i.test(sentence);
    const isStaging = hasAffirmativeSentenceMatch(sentence, STAGING_DEPLOYED_EVIDENCE_RE);
    if (isProd) {
      deployedProd = true;
      deployedAny = true;
      envs.add("prod");
    }
    if (isStaging) {
      deployedStaging = true;
      deployedAny = true;
      envs.add("staging");
    }
    if (!isProd && !isStaging && hasAffirmativeSentenceMatch(sentence, DEPLOYED_EVIDENCE_RE)) {
      if (NON_TARGET_DEPLOY_ENV_RE.test(sentence)) continue;
      deployedAny = true;
      if (requiresProdDeploy && requiresStagingDeploy) {
        if (/\bboth\b/i.test(sentence)) {
          envs.add("prod");
          envs.add("staging");
        }
      } else if (requiresProdDeploy) {
        if (!prodDeployNegated) envs.add("prod");
      } else {
        envs.add("staging");
      }
    }
  }
  return { envs: [...envs].sort(), deployedProd, deployedStaging, deployedAny };
}

function detectRolledBackEnvsIn(text) {
  const s = String(text ?? "");
  const rolledBack = new Set();
  if (!s || !DEPLOY_ROLLED_BACK_RE.test(s)) return rolledBack;
  const clauses = s.split(/\r?\n|(?<=[.!?])\s+|;\s*/).map((c) => c.trim()).filter(Boolean);
  const lastRollback = { prod: -1, staging: -1, generic: -1 };
  const lastRedeploy = { prod: -1, staging: -1, generic: -1 };
  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i];
    if (hasAffirmativeSentenceMatch(clause, DEPLOY_ROLLED_BACK_RE)) {
      const mentionsProd = /\bprod(?:uction)?\b|\blive\s+(?:env(?:ironment)?|deploy(?:ment)?|build|site|service|release)\b/i.test(clause);
      const mentionsStaging = /\bstaging\b/i.test(clause);
      const mentionsNonTarget = NON_TARGET_DEPLOY_ENV_RE.test(clause);
      if (mentionsProd) lastRollback.prod = i;
      if (mentionsStaging) lastRollback.staging = i;
      if (!mentionsProd && !mentionsStaging && !mentionsNonTarget) lastRollback.generic = i;
    } else if (!DEPLOY_NOT_STARTED_RE.test(clause) && !FUTURE_OR_SCHEDULED_DEPLOY_RE.test(clause)) {
      const redeployedProd = hasAffirmativeSentenceMatch(clause, PROD_DEPLOYED_EVIDENCE_RE)
        && !/\bprod(?:uction)?\s+deploy(?:ment)?\s+(?:has\s+not|hasn['’]?t|not\s+yet)\b/i.test(clause);
      const redeployedStaging = hasAffirmativeSentenceMatch(clause, STAGING_DEPLOYED_EVIDENCE_RE);
      if (redeployedProd) lastRedeploy.prod = i;
      if (redeployedStaging) lastRedeploy.staging = i;
      if (!redeployedProd && !redeployedStaging && hasAffirmativeSentenceMatch(clause, DEPLOYED_EVIDENCE_RE) && !NON_TARGET_DEPLOY_ENV_RE.test(clause)) {
        lastRedeploy.generic = i;
      }
    }
  }
  if (lastRollback.prod >= 0 && lastRollback.prod >= Math.max(lastRedeploy.prod, lastRedeploy.generic)) {
    rolledBack.add("prod");
  }
  if (lastRollback.staging >= 0 && lastRollback.staging >= Math.max(lastRedeploy.staging, lastRedeploy.generic)) {
    rolledBack.add("staging");
  }
  if (lastRollback.generic >= 0) {
    if (lastRollback.generic >= Math.max(lastRedeploy.generic, lastRedeploy.prod, lastRedeploy.staging)) {
      rolledBack.add("generic");
    } else if (lastRollback.generic >= lastRedeploy.generic) {
      if (lastRedeploy.prod < lastRollback.generic) rolledBack.add("prod");
      if (lastRedeploy.staging < lastRollback.generic) rolledBack.add("staging");
    }
  }
  return rolledBack;
}

function detectNotStartedEnvsIn(text, notStartedRe) {
  const s = String(text ?? "");
  const envs = new Set();
  if (!s || !notStartedRe.test(s)) return envs;
  const clauses = s.split(/\r?\n|(?<=[.!?])\s+|;\s*/).map((c) => c.trim()).filter(Boolean);
  for (const clause of clauses) {
    if (!notStartedRe.test(clause)) continue;
    const mentionsProd = /\bprod(?:uction)?\b|\blive\s+(?:env(?:ironment)?|deploy(?:ment)?|build|site|service|release)\b/i.test(clause);
    const mentionsStaging = /\bstaging\b/i.test(clause);
    const mentionsNonTarget = NON_TARGET_DEPLOY_ENV_RE.test(clause) || NON_TARGET_QA_ENV_RE.test(clause);
    if (mentionsProd) envs.add("prod");
    if (mentionsStaging) envs.add("staging");
    if (!mentionsProd && !mentionsStaging && !mentionsNonTarget) envs.add("generic");
  }
  return envs;
}

function stripIrrelevantEnvStatusClauses(text, {
  requiresProdDeploy = false,
  requiresStagingDeploy = false,
  requiresProdQa = false,
  requiresStagingQa = false
} = {}) {
  const s = String(text ?? "");
  if (!s || (!requiresProdDeploy && !requiresStagingDeploy && !requiresProdQa && !requiresStagingQa)) {
    return s;
  }
  const clauses = s.split(/\r?\n|(?<=[.!?])\s+|;\s*/).map((c) => c.trim()).filter(Boolean);
  const kept = [];
  for (const clause of clauses) {
    if (DEPLOY_NOT_STARTED_RE.test(clause)) {
      const impact = rollbackImpactFor(detectNotStartedEnvsIn(clause, DEPLOY_NOT_STARTED_RE), {
        requiresProdDeploy,
        requiresStagingDeploy,
        requiresProdQa,
        requiresStagingQa
      });
      if (!impact.targetDeploy && !impact.targetQa) continue;
    }
    if (QA_NOT_STARTED_RE.test(clause)) {
      const impact = rollbackImpactFor(detectNotStartedEnvsIn(clause, QA_NOT_STARTED_RE), {
        requiresProdDeploy,
        requiresStagingDeploy,
        requiresProdQa,
        requiresStagingQa
      });
      if (!impact.targetDeploy && !impact.targetQa) continue;
    }
    kept.push(clause);
  }
  return kept.join(". ");
}

function rollbackImpactFor(rolledBackEnvs, {
  requiresProdDeploy = false,
  requiresStagingDeploy = false,
  requiresProdQa = false,
  requiresStagingQa = false
} = {}) {
  const generic = rolledBackEnvs.has("generic");
  const prod = generic || rolledBackEnvs.has("prod");
  const staging = generic || rolledBackEnvs.has("staging");
  const targetDeploy = generic
    || (requiresProdDeploy && prod)
    || (requiresStagingDeploy && staging)
    || (!requiresProdDeploy && !requiresStagingDeploy && (prod || staging));
  const targetQa = generic
    || ((requiresProdDeploy || requiresProdQa) && prod)
    || ((requiresStagingDeploy || requiresStagingQa) && staging)
    || (!requiresProdDeploy && !requiresProdQa && !requiresStagingDeploy && !requiresStagingQa && (prod || staging));
  return {
    generic,
    prod,
    staging,
    targetDeploy,
    targetQa,
    isEnvRolledBack: (env) => generic || rolledBackEnvs.has(env)
  };
}

const PEER_AGENT_NOUN_SRC = String.raw`(?:agent|subagent|coordinator|(?:peer|remote[- ]?dev|other|another|helper|companion)\s+(?:agent|session|worker))`;
const PEER_AGENT_WAIT_PATTERNS = [
  new RegExp(String.raw`\b(?:the\s+)?(?:[a-z0-9_-]+\s+){0,3}${PEER_AGENT_NOUN_SRC}\b[^.?!\n]{0,60}\bwill\s+(?:tell|notify|ping|alert|update|message|report\s+back(?:\s+to)?|let)\s+(?:me|us)\b`, "i"),
  new RegExp(String.raw`(?<!\b(?:not|no longer|never|don['’]?t|do not|isn['’]?t|is not|stopped|won['’]?t|will not)\s+)\bwait(?:ing)?\s+(?:on|for)\s+(?:the\s+|a\s+|an\s+|another\s+|other\s+)?(?:[a-z0-9_-]+\s+){0,3}${PEER_AGENT_NOUN_SRC}\b`, "i"),
  new RegExp(String.raw`\b(?:once|when)\s+(?:the\s+)?(?:[a-z0-9_-]+\s+){0,3}${PEER_AGENT_NOUN_SRC}\s+(?:reports?|finishes?|completes?|responds?|replies?|tells?\s+me|notifies?\s+me|lets?\s+me\s+know)\b`, "i")
];
const PEER_AGENT_MENTION_RE = new RegExp(String.raw`\b${PEER_AGENT_NOUN_SRC}\b`, "i");
const PEER_AGENT_RESOLVE_SUBJECT_RE = new RegExp(String.raw`\b(?:it|they|which|who|the\s+(?:[a-z0-9_-]+\s+){0,3}${PEER_AGENT_NOUN_SRC}|that\s+${PEER_AGENT_NOUN_SRC})\b`, "i");
const PEER_AGENT_RESOLVE_VERB_RE = /\b(?:already\s+|now\s+)?(?:reported\s+back|replied|responded|finished|completed|unblocked|cleared|freed|came\s+back\s+up|is\s+(?:done|finished|complete(?:d)?|ready|back\s+up)|has\s+(?:now\s+|already\s+)?(?:reported\s+back|replied|responded|finished|completed|unblocked|cleared|freed))\b/i;
const PEER_AGENT_STILL_ACTIVE_RE = /(?:\b(?:until|will|still|should|would|could|might|may|must|probably|hopefully|soon|going\s+to|plan(?:s|ning)?\s+to|expected\s+to|supposed\s+to|likely\s+to|estimated\s+to|await(?:s|ing)?|wait(?:s|ing)?\s+(?:for|on)|(?:is|are|was|were|remains?|stay(?:s|ing)?)\s+(?:still\s+)?(?:running|in\s+progress)|in\s+progress)\b|['’]ll\b)/i;
const PEER_AGENT_FUTURE_CONDITIONAL_RE = /\b(?:when|once)\b[^,.?!\n]{0,60}\b(?:report(?:s)?|finish(?:es)?|complete(?:s)?|respond(?:s)?|repl(?:y|ies)|clear(?:s)?|free(?:s)?|come(?:s)?\s+back|tell(?:s)?|notif(?:y|ies)|let(?:s)?|(?:is|are)\s+(?:done|finished|complete(?:d)?|ready|freed|cleared|back\s+up)|(?:has|have)\s+(?:finished|completed|replied|responded|cleared|freed))\b/i;
const PEER_AGENT_NEGATED_RESOLVE_RE = /\b(?:not(?:\s+yet)?|n['’]t|never|no\s+(?:reply|response|word|update))\b/i;

function isPeerWaitResolutionFragment(fragment) {
  const s = String(fragment ?? "").trim();
  if (!s || PEER_AGENT_STILL_ACTIVE_RE.test(s) || PEER_AGENT_FUTURE_CONDITIONAL_RE.test(s)) return false;
  if (/\bno\s+longer\s+(?:waiting|blocked)\b/i.test(s)) return true;
  if (PEER_AGENT_NEGATED_RESOLVE_RE.test(s)) return false;
  return PEER_AGENT_RESOLVE_SUBJECT_RE.test(s) && PEER_AGENT_RESOLVE_VERB_RE.test(s);
}

export function isWaitingOnPeerAgent(text) {
  const s = stripMarkdown(String(text ?? "")).trim();
  if (!s) return false;
  const clauses = s
    .split(/\r?\n|(?<=[.!?])\s+|;\s*|\s*,?\s+\b(?:and|but|however|though)\b\s*/i)
    .map((x) => x.trim())
    .filter(Boolean);
  let lastWaitIdx = -1;
  let lastWaitTail = "";
  const mentionsPeerAgent = PEER_AGENT_MENTION_RE.test(s);
  const pronounWaitRe = /\b(?:once|when)\s+it\s+(?:reports?|finishes?|completes?|clears?|notifies?\s+me|tells?\s+me)\b/i;
  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i];
    let matched = null;
    for (const re of PEER_AGENT_WAIT_PATTERNS) {
      const m = re.exec(clause);
      if (m) {
        matched = m;
        break;
      }
    }
    if (!matched && mentionsPeerAgent) {
      matched = pronounWaitRe.exec(clause);
    }
    if (matched) {
      lastWaitIdx = i;
      lastWaitTail = clause.slice(matched.index + matched[0].length);
    }
  }
  if (lastWaitIdx < 0) return false;
  if (isPeerWaitResolutionFragment(lastWaitTail)) return false;
  for (let i = lastWaitIdx + 1; i < clauses.length; i += 1) {
    if (isPeerWaitResolutionFragment(clauses[i])) return false;
  }
  return true;
}

function hasRelevantQaBugEnvs(bugEnvs, { requiresProdQa = false, requiresStagingQa = false } = {}) {
  if (!bugEnvs || bugEnvs.size === 0) return false;
  if (bugEnvs.has("generic")) return true;
  if (requiresProdQa || requiresStagingQa) {
    return (requiresProdQa && bugEnvs.has("prod")) || (requiresStagingQa && bugEnvs.has("staging"));
  }
  return true;
}

const QA_ZERO_BUGS_RE = /\b(?:0|zero|no)\s+(?:qa\s+)?(?:bugs?|issues?|regressions?|failures?)\s+(?:found|remaining|left)\b/i;

function qaEnvTagsForSentence(sentence) {
  const s = String(sentence ?? "");
  const tags = [];
  if (
    (hasAffirmativeQaEnvQualifier(s, STAGING_QA_QUALIFIER_RE) || /\bstaging\b/i.test(s))
    && !/\b(?:not(?:\s+yet)?|no|never|without|except|excluding)\s+(?:(?:on|in|against)\s+)?(?:the\s+)?(?:(?:existing|current|already[- ]deployed|new)\s+)?staging\b/i.test(s)
  ) {
    tags.push("staging");
  }
  if (
    (hasAffirmativeQaEnvQualifier(s, PROD_QA_QUALIFIER_RE) || /\bprod(?:uction)?\b/i.test(s))
    && !/\b(?:not(?:\s+yet)?|no|never|without|except|excluding)\s+(?:(?:on|in|against)\s+)?(?:the\s+)?(?:(?:existing|current|already[- ]deployed|new)\s+)?prod(?:uction)?\b/i.test(s)
  ) {
    tags.push("prod");
  }
  return tags;
}

function findUnresolvedQaBugEnvs(text) {
  const s = String(text ?? "");
  const qaSentences = s.split(/\r?\n|(?<=[.!?])\s+|;\s*/).map((line) => line.trim()).filter(Boolean);
  const lastBug = { staging: -1, prod: -1, generic: -1 };
  const lastClean = { staging: -1, prod: -1, generic: -1, all: -1 };
  const lastZero = { staging: -1, prod: -1, generic: -1, all: -1 };
  for (let idx = 0; idx < qaSentences.length; idx += 1) {
    const sentence = qaSentences[idx];
    const tags = qaEnvTagsForSentence(sentence);
    const failed = sentenceHasQaFailure(sentence);
    if (failed) {
      if (tags.length > 0) {
        for (const t of tags) lastBug[t] = idx;
      } else {
        lastBug.generic = idx;
      }
      continue;
    }
    const isClean = hasAffirmativeSentenceMatch(sentence, QA_PASSED_RE);
    const isZero = QA_ZERO_BUGS_RE.test(sentence);
    const mentionsAllEnvs = /\b(?:both|all)\s+(?:environments?|envs?|builds?)\b/i.test(sentence)
      || (tags.includes("staging") && tags.includes("prod"));
    if (isClean) {
      if (mentionsAllEnvs) lastClean.all = idx;
      if (tags.length > 0) {
        for (const t of tags) lastClean[t] = idx;
      } else {
        lastClean.generic = idx;
      }
    }
    if (isZero) {
      if (mentionsAllEnvs) lastZero.all = idx;
      if (tags.length > 0) {
        for (const t of tags) lastZero[t] = idx;
      } else {
        lastZero.generic = idx;
      }
    }
  }
  const unresolved = new Set();
  for (const env of ["staging", "prod"]) {
    const bugIdx = lastBug[env];
    if (bugIdx < 0) continue;
    const cleanRecovered = lastClean[env] > bugIdx || lastClean.all > bugIdx;
    const zeroRecovered = lastZero[env] > bugIdx || lastZero.all > bugIdx || lastZero.generic > bugIdx;
    if (!(cleanRecovered && zeroRecovered)) unresolved.add(env);
  }
  if (lastBug.generic >= 0) {
    const bugIdx = lastBug.generic;
    const anySpecificFail = lastBug.staging >= 0 || lastBug.prod >= 0;
    const cleanRecovered = lastClean.generic > bugIdx
      || lastClean.all > bugIdx
      || (!anySpecificFail && (lastClean.staging > bugIdx || lastClean.prod > bugIdx))
      || (lastClean.staging > bugIdx && lastClean.prod > bugIdx);
    const zeroRecovered = lastZero.generic > bugIdx
      || lastZero.all > bugIdx
      || (!anySpecificFail && (lastZero.staging > bugIdx || lastZero.prod > bugIdx))
      || (lastZero.staging > bugIdx && lastZero.prod > bugIdx);
    if (!(cleanRecovered && zeroRecovered)) unresolved.add("generic");
  }
  return unresolved;
}

function hasUnresolvedQaBugsIn(text) {
  return findUnresolvedQaBugEnvs(text).size > 0;
}

function proseConfirmsTargetPrMerged(text, { contractPrRef = null, threadPrRefs = [] } = {}) {
  const s = String(text ?? "");
  if (!s || !hasAffirmativeSentenceMatch(s, PR_MERGED_TEXT_RE)) return false;
  const refStr = String(contractPrRef || threadPrRefs?.[0] || "");
  const targetNumMatch = /#(\d+)\b/.exec(refStr);
  const targetNum = targetNumMatch ? targetNumMatch[1] : null;
  // If the report explicitly mentions opening a new/follow-up PR, do not treat
  // an earlier PR's merge prose as merging the follow-up PR unless that PR is
  // itself affirmatively reported merged.
  const openedFollowupMatch = /\b(?:opened|created)\s+(?:a\s+)?(?:follow[- ]?up\s+|new\s+)?pr\s*#?(\d+)\b/i.exec(s);
  const requiredNum = targetNum || openedFollowupMatch?.[1] || null;
  const sentences = s.split(/\r?\n|(?<=[.!?])\s+/).map((line) => line.trim()).filter(Boolean);
  for (const sentence of sentences) {
    if (!hasAffirmativeSentenceMatch(sentence, PR_MERGED_TEXT_RE)) continue;
    const nums = [...sentence.matchAll(/\bpr\s*#?(\d+)\b|#(\d+)\b/gi)].map((m) => m[1] || m[2]).filter(Boolean);
    if (requiredNum) {
      if (nums.length === 0) {
        if (!openedFollowupMatch) return true;
        continue;
      }
      if (nums.includes(requiredNum)) return true;
      continue;
    }
    return true;
  }
  return false;
}

function hasAffirmativeSentenceMatch(text, targetRe, negatedPrefixRe = GLOBAL_ROLLOUT_NEGATED_PREFIX_RE) {
  const sentences = String(text ?? "").split(/\r?\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  let lastAffirmativeIdx = -1;
  let lastNegatedIdx = -1;
  for (let i = 0; i < sentences.length; i += 1) {
    const sentence = sentences[i];
    const m = targetRe.exec(sentence);
    if (!m) continue;
    const prefix = sentence.slice(Math.max(0, m.index - 80), m.index);
    if (negatedPrefixRe.test(prefix)) lastNegatedIdx = i;
    else lastAffirmativeIdx = i;
  }
  return lastAffirmativeIdx >= 0 && lastAffirmativeIdx > lastNegatedIdx;
}

function hasAffirmativeActionMatch(text, targetRe, negatedPrefixRe = WORKFLOW_PROHIBITED_PREFIX_RE) {
  const sentences = String(text ?? "").split(/\r?\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  let lastAffirmativeIdx = -1;
  let lastBlockedIdx = -1;
  for (let i = 0; i < sentences.length; i += 1) {
    const sentence = sentences[i];
    const m = targetRe.exec(sentence);
    if (!m) continue;
    const prefix = sentence.slice(Math.max(0, m.index - 80), m.index);
    const suffix = sentence.slice(m.index + m[0].length, m.index + m[0].length + 40);
    if (
      negatedPrefixRe.test(prefix)
      || NON_ACTION_MENTION_PREFIX_RE.test(prefix)
      || NON_ACTION_MENTION_SUFFIX_RE.test(suffix)
    ) {
      lastBlockedIdx = i;
    } else {
      lastAffirmativeIdx = i;
    }
  }
  return lastAffirmativeIdx >= 0 && lastAffirmativeIdx > lastBlockedIdx;
}

export function hasAffirmativeDeployAuthorization(text, targetRe) {
  const sentences = String(text ?? "").split(/\r?\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  let lastAffirmativeIdx = -1;
  let lastRestrictedIdx = -1;
  for (let i = 0; i < sentences.length; i += 1) {
    const sentence = sentences[i];
    const m = targetRe.exec(sentence);
    if (!m) continue;
    const prefix = sentence.slice(Math.max(0, m.index - 80), m.index);
    const suffix = sentence.slice(m.index + m[0].length, m.index + m[0].length + 80);
    if (
      APPROVAL_DEPENDENT_PREFIX_RE.test(prefix)
      || APPROVAL_DEPENDENT_SUFFIX_RE.test(suffix)
      || NON_ACTION_MENTION_PREFIX_RE.test(prefix)
      || NON_ACTION_MENTION_SUFFIX_RE.test(suffix)
    ) {
      lastRestrictedIdx = i;
    } else {
      lastAffirmativeIdx = i;
    }
  }
  return lastAffirmativeIdx >= 0 && lastAffirmativeIdx > lastRestrictedIdx;
}

function hasAffirmativeOwnerBlocker(text) {
  return hasAffirmativeSentenceMatch(text, OWNER_UNLOCK_BLOCK_RE, OWNER_BLOCKER_NEGATED_PREFIX_RE);
}

function reportUnblocksMilestone(report, ms, allBlocked = []) {
  const sentences = String(report ?? "").split(/\r?\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const unlockSentences = sentences.filter((s) => OWNER_UNLOCK_RESOLVED_RE.test(s) && !hasAffirmativeOwnerBlocker(s));
  if (unlockSentences.length === 0) return false;
  const unlockText = unlockSentences.join(" ").toLowerCase();
  const label = String(ms?.label ?? "").trim().toLowerCase();
  if (label.length >= 2 && unlockText.includes(label)) return true;
  // If the unlock explicitly names another blocked milestone (and not this one),
  // never let generic token overlap accidentally clear this unrelated blocker.
  const namesOtherBlocked = allBlocked.some((other) => {
    const oLabel = String(other?.label ?? "").trim().toLowerCase();
    return oLabel && oLabel !== label && oLabel.length >= 2 && unlockText.includes(oLabel);
  });
  if (namesOtherBlocked) return false;
  const detail = String(ms?.detail ?? "").toLowerCase();
  // Extract distinctive dependency tokens from the blocker detail ONLY (not label,
  // avoiding shared prefixes like "Pipeline A" vs "Pipeline B").
  const STOP = new Set(["blocked", "only", "missing", "owner", "action", "needed", "required", "must", "apply", "grant", "approve", "unlock", "pending", "remaining", "from", "with", "that", "this", "have", "been", "still", "into", "over", "after", "before", "normal", "pipeline", "task", "step", "stage"]);
  const depTokens = [...new Set(
    detail
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !STOP.has(w))
  )];
  const matchedTokens = depTokens.filter((w) => unlockText.includes(w));
  if (matchedTokens.length >= 1) return true;
  // Generic unlock ("Unblocked now", "Finished the refresh") only reconciles when
  // there is a single owner-blocked milestone with no competing blockers.
  return allBlocked.length <= 1;
}

function hasExplicitTaskCancellationOnly(text) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!s || s.startsWith(SUPERVISOR_PREFIX)) return false;
  if (extractExplicitTaskReplacement(s)) return false;
  if (STANDALONE_TASK_CANCEL_RE.test(s)) return true;
  return hasAffirmativeSentenceMatch(s, TASK_CANCEL_NOUN_RE, CANCEL_NEGATED_PREFIX_RE);
}

function hasOwnerStopRestriction(text) {
  const s = String(text ?? "");
  if (!s) return false;
  const cleaned = s.replace(NEGATED_STOP_COMMAND_RE, " ");
  return OWNER_STOP_CONTINUATION_RE.test(cleaned) || hasExplicitTaskCancellationOnly(cleaned);
}

function hasUnfinishedProseStatus(text) {
  const sentences = String(text ?? "").split(/\r?\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  for (const sentence of sentences) {
    if (!OPEN_MILESTONE_STATUS_RE.test(sentence)) continue;
    if (NEGATED_OPEN_STATUS_RE.test(sentence)) continue;
    if (
      /\b(?:is|are|was|were|remains?|still|currently|:|-)\s+(?:[a-z]+\s+){0,2}(?:pending|in\s+progress|wip|work\s+in\s+progress|todo|to\s+do|queued|ongoing|unstarted|incomplete|unfinished)\b/i.test(sentence)
      || /\b(?:in\s+progress|work\s+in\s+progress|wip)\b/i.test(sentence)
      || /\b(?:pending|todo|to\s+do|queued|unstarted|incomplete|unfinished)\s*[.!?]*$/i.test(sentence)
      || /^\s*(?:pending|in\s+progress|wip|todo|incomplete|unfinished)\b/i.test(sentence)
    ) {
      return true;
    }
  }
  return false;
}

const QA_ENV_NEGATED_CLAUSE_RE = /\b(?:not(?:\s+yet)?|no|never|without|except|excluding|instead\s+of|rather\s+than|skip(?:ped|ping)?|haven['’]?t|hasn['’]?t|didn['’]?t|wasn['’]?t|isn['’]?t|untested|pending)\b/i;

function hasAffirmativeQaEnvQualifier(sentence, envRe) {
  const flags = envRe.flags.includes("g") ? envRe.flags : `${envRe.flags}g`;
  const re = new RegExp(envRe.source, flags);
  let m;
  while ((m = re.exec(sentence)) !== null) {
    const prefix = sentence.slice(Math.max(0, m.index - 48), m.index);
    const clausePrefix = prefix.split(/[,;()—–]|\b(?:but|however|while|though|although)\b/i).at(-1) ?? prefix;
    if (!QA_ENV_NEGATED_CLAUSE_RE.test(clausePrefix)) {
      return true;
    }
  }
  return false;
}

function hasExplicitDeployRefusal(text) {
  const clauses = String(text ?? "")
    .split(/\r?\n|(?<=[.!?])\s+|;\s*|\s*,?\s+\b(?:but|however|although|while)\b\s*/i)
    .map((c) => c.trim())
    .filter(Boolean);
  let refusedGeneral = false;
  let refusedProd = false;
  for (const clause of clauses) {
    const m = /\b(?:deploy(?:ing|ment)?|redeploy(?:ing|ment)?|ship(?:ping)?|promot(?:e|ing)|releas(?:e|ing))\b/i.exec(clause);
    if (!m) continue;
    const before = clause.slice(0, m.index);
    const after = clause.slice(m.index + m[0].length);
    const refusedPrefix = /\b(?:cannot|can['’]?t|couldn['’]?t|won['’]?t|will\s+not|must\s+not|mustn['’]?t|should\s+not|shouldn['’]?t|may\s+not|would\s+not|wouldn['’]?t|do\s+not|don['’]?t|never|unable\s+to|not\s+(?:allowed|permitted|authorized)\s+to|prohibited\s+from|forbidden\s+(?:from|to)|refus(?:e|ing)\s+to|declin(?:e|ing)\s+to|deny(?:ing)?|reject(?:ing)?|not(?:\s+yet)?\s+approv(?:e|ed|ing))\b/i.test(before);
    const refusedSuffix = EXPLICIT_DEPLOY_REFUSAL_SUFFIX_RE.test(after);
    if (refusedPrefix || refusedSuffix) {
      if (/\bprod(?:uction)?\b/i.test(clause) && !/\bstaging\b/i.test(clause)) {
        refusedProd = true;
      } else {
        refusedGeneral = true;
      }
    }
  }
  return { refusedGeneral, refusedProd };
}

function detectTargetEnvQaPass(text, { requiresProdDeploy = false, requiresStagingQa = false, defaultEnv = "staging" } = {}) {
  const rawSentences = String(text ?? "").split(/\r?\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  // Split compound multi-subject clauses (e.g. "QA passed cleanly on staging, and deployment on production is complete.")
  // while keeping coordinated environment lists ("on staging, and on production") and trailing exclusions ("; not on production") attached.
  const sentences = [];
  for (const raw of rawSentences) {
    const parts = raw
      .split(/(?:,\s+|\s+)(?:and|while|plus)\s+(?!(?:(?:on|in|against)\s+)?(?:the\s+)?(?:(?:existing|current|already[- ]deployed|new)\s+)?(?:staging|prod(?:uction)?|live|local)\b)|;\s+(?!(?:not|no|never|without|except|excluding|skip(?:ping|ped)?|untested|pending)\b)/i)
      .map((p) => p.trim())
      .filter(Boolean);
    sentences.push(...parts);
  }
  const passedEnvs = new Set();
  for (let i = 0; i < sentences.length; i += 1) {
    const sentence = sentences[i];
    if (!QA_PASSED_RE.test(sentence)) {
      if (!DEPLOY_NOT_STARTED_RE.test(sentence) && !FUTURE_OR_SCHEDULED_DEPLOY_RE.test(sentence)) {
        if (hasAffirmativeSentenceMatch(sentence, PROD_DEPLOYED_EVIDENCE_RE)) passedEnvs.delete("prod");
        else if (hasAffirmativeSentenceMatch(sentence, STAGING_DEPLOYED_EVIDENCE_RE)) passedEnvs.delete("staging");
        else if (hasAffirmativeSentenceMatch(sentence, DEPLOYED_EVIDENCE_RE)) passedEnvs.clear();
      }
      continue;
    }
    const affirmative = hasAffirmativeSentenceMatch(sentence, QA_PASSED_RE);
    const hasLocal = hasAffirmativeQaEnvQualifier(sentence, LOCAL_ONLY_QA_QUALIFIER_RE);
    const hasStaging = hasAffirmativeQaEnvQualifier(sentence, STAGING_QA_QUALIFIER_RE);
    const hasProd = hasAffirmativeQaEnvQualifier(sentence, PROD_QA_QUALIFIER_RE);
    const hasNonTargetEnv = !hasProd && !hasStaging && hasAffirmativeQaEnvQualifier(sentence, NON_TARGET_QA_ENV_RE);
    const prodExplicitlyExcluded = PROD_QA_QUALIFIER_RE.test(sentence) && !hasProd;
    const stagingExplicitlyExcluded = STAGING_QA_QUALIFIER_RE.test(sentence) && !hasStaging;
    if (!affirmative || PRE_DEPLOY_QA_RE.test(sentence)) {
      if (PROD_QA_QUALIFIER_RE.test(sentence)) passedEnvs.delete("prod");
      else if (STAGING_QA_QUALIFIER_RE.test(sentence)) passedEnvs.delete("staging");
      else passedEnvs.clear();
      continue;
    }
    if (prodExplicitlyExcluded) passedEnvs.delete("prod");
    if (stagingExplicitlyExcluded) passedEnvs.delete("staging");
    if ((hasLocal || hasNonTargetEnv) && !hasStaging && !hasProd) continue;
    if (hasProd && !prodExplicitlyExcluded) passedEnvs.add("prod");
    if (hasStaging && !stagingExplicitlyExcluded) passedEnvs.add("staging");
    if (!hasProd && !hasStaging && !hasLocal && !hasNonTargetEnv) {
      if (requiresProdDeploy && requiresStagingQa) {
        if (/\bboth\b/i.test(sentence)) {
          passedEnvs.add("staging");
          passedEnvs.add("prod");
        }
      } else if (requiresProdDeploy) {
        if (!prodExplicitlyExcluded) passedEnvs.add("prod");
      } else if (requiresStagingQa) {
        if (!stagingExplicitlyExcluded) passedEnvs.add("staging");
      } else if (defaultEnv) {
        passedEnvs.add(defaultEnv);
      }
    }
  }
  const requiredEnvs = [];
  if (requiresProdDeploy) requiredEnvs.push("prod");
  if (requiresStagingQa) requiredEnvs.push("staging");
  const passed = requiredEnvs.length > 0
    ? requiredEnvs.every((e) => passedEnvs.has(e))
    : passedEnvs.size > 0;
  const envList = [...passedEnvs].sort();
  const env = passedEnvs.has("prod") && !passedEnvs.has("staging")
    ? "prod"
    : (passedEnvs.has("staging") && !passedEnvs.has("prod")
      ? "staging"
      : (passedEnvs.has("prod") && passedEnvs.has("staging")
        ? (requiresProdDeploy ? "prod" : "staging")
        : (passed ? defaultEnv : null)));
  return { passed, env: passed ? env : null, passedEnvs: envList };
}

function hasTargetEnvQaPass(text, { requiresProdDeploy = false, requiresStagingQa = false } = {}) {
  return detectTargetEnvQaPass(text, { requiresProdDeploy, requiresStagingQa }).passed;
}

function reportTimestampFor(thread) {
  if (thread?.lastAgentFull) {
    return thread.lastAgentFullAt ?? thread.lastAgentAt ?? null;
  }
  return thread?.lastAgentAt ?? null;
}

function reportDigestFor(thread, latestReport) {
  return shortHash(JSON.stringify({
    at: reportTimestampFor(thread),
    text: String(latestReport ?? "").slice(-400)
  }));
}

function ownerTurnKeyFor(text, atMs = 0) {
  return shortHash(JSON.stringify({ atMs: Number(atMs) || 0, text: String(text ?? "").trim() }));
}

function extractExplicitTaskReplacement(text) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!s || s.startsWith(SUPERVISOR_PREFIX) || isTrivialFollowup(s)) return null;

  const hasTaskCancel = hasAffirmativeSentenceMatch(s, TASK_CANCEL_NOUN_RE, CANCEL_NEGATED_PREFIX_RE);
  const hasScratch = hasAffirmativeSentenceMatch(s, SCRATCH_OR_FORGET_THAT_RE, CANCEL_NEGATED_PREFIX_RE);
  const pivotMatch = EXPLICIT_NEW_TASK_PIVOT_RE.exec(s);
  if (!hasTaskCancel && !hasScratch && !pivotMatch) return null;

  let candidate = "";
  if (hasTaskCancel || hasScratch) {
    const sentences = s.split(/\r?\n|(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
    const kept = [];
    for (let i = 0; i < sentences.length; i += 1) {
      const sent = sentences[i];
      const sentMatch = TASK_CANCEL_NOUN_RE.exec(sent) ?? SCRATCH_OR_FORGET_THAT_RE.exec(sent);
      if (sentMatch && kept.length === 0) {
        const after = sent.slice(sentMatch.index + sentMatch[0].length).trim();
        const inlinePivot = /^(?:[;—–-]\s*|,\s*(?:instead\s*,?\s*)?|and\s+(?:instead\s*,?\s*)?|instead\s*,?\s*)(.+)$/i.exec(after);
        if (inlinePivot?.[1]) {
          const tail = inlinePivot[1].trim();
          if (tail.length >= 8) kept.push(tail);
        }
        continue;
      }
      kept.push(sent);
    }
    candidate = kept.join(" ").trim();
  }
  if (!candidate && pivotMatch) {
    candidate = s.slice(pivotMatch.index + pivotMatch[0].length).trim();
  }
  while (REPLACEMENT_LEAD_PREFIX_RE.test(candidate)) {
    candidate = candidate.replace(REPLACEMENT_LEAD_PREFIX_RE, "").trim();
  }
  candidate = candidate.replace(/^[,:;—–-]+\s*/, "").trim();
  if (candidate.length < 8 || isTrivialFollowup(candidate)) return null;
  if (!NEW_TASK_ACTION_RE.test(candidate) && candidate.split(/\s+/).length < 3) return null;
  // A bare "scratch that, staging only" / "never mind, local only" without an
  // explicit task-cancellation or new-task pivot is a scope narrowing, not a task replacement.
  if (
    !hasTaskCancel
    && !pivotMatch
    && (STAGING_ONLY_SCOPE_RE.test(candidate) || LOCAL_ONLY_OWNER_SCOPE_RE.test(candidate) || REPORT_ONLY_OWNER_SCOPE_RE.test(candidate))
    && !/\b(?:fix|implement|build|add|create|write|refactor|investigate|debug|audit|research|train|open\s+(?:a\s+)?pr|parser|bug|feature)\b/i.test(candidate)
  ) {
    return null;
  }
  return candidate;
}

// Imported chats store service envelopes and retries under the user role.
// They are evidence about a turn, never a replacement goal or consent.
export function isServiceTurn(text) {
  // The native driver may start a replacement thread with an error, a
  // transcript excerpt and a "Current request:" label in one user-role
  // message. No delimiter in the quoted transcript proves owner authority.
  if (/^\[openagi\s+(?:auto-recovery:|owner-requested codex recovery\])/i.test(String(text ?? "").trim())) return true;
  if (/^(?:<permissions instructions\b|Context from earlier turns in this chat\.|This session is being continued from a previous conversation|\[(?:Scheduled run|Project Charter)\b|Scheduled check\b|Switched (?:provider\/)?model (?:in-place )?from\b)/i.test(String(text ?? "").trim())) return true;
  if (/^(?:<(?:(?:recommended_plugins|environment_context|permissions_instructions|skills_instructions|system_instruction|turn_aborted|subagent_notification|local-command-\w+)\b)|#\s*AGENTS\.md instructions\b|Tool:\s*tool_result\b|Scheduled task:|Automatic retry\b)/i.test(String(text ?? "").trim())) return true;
  if (scheduledRunLabel(text) || /^Scheduled run · /.test(text)) return true;
  return /^(?:\[\s*openagi\s+supervisor\s*\]|<(?:(?:paseo-system|task-notification|agent-response|system-reminder|heartbeat|automation_id)\b)|from agent ["“].+?["”]:|active goal continuation\b|the previous turn stopped because of a temporary provider\b|resume the interrupted task in this same chat from the last verified checkpoint\b)/i.test(String(text ?? "").trim());
}

function collectChronologicalOwnerTurns(thread, latestOwnerText, lastUserAtMs) {
  const convo = Array.isArray(thread?.meta?.ownerScopeTurns) ? thread.meta.ownerScopeTurns
    : Array.isArray(thread?.meta?.conversation) ? thread.meta.conversation : [];
  const turns = [];
  for (const m of convo) {
    if (!m || !["user", "owner"].includes(String(m.role ?? "").toLowerCase())) continue;
    const text = String(m.text ?? "").trim();
    if (!text || isServiceTurn(text)) continue;
    const atMs = Date.parse(m.at ?? m.timestamp ?? m.createdAt ?? "") || 0;
    turns.push({ text, atMs, key: ownerTurnKeyFor(text, atMs) });
  }
  const latestTrimmed = String(latestOwnerText ?? "").trim();
  if (latestTrimmed) {
    const last = turns[turns.length - 1];
    if (last && last.text === latestTrimmed) {
      if (!last.atMs && lastUserAtMs) {
        last.atMs = lastUserAtMs;
        last.key = ownerTurnKeyFor(last.text, last.atMs);
      }
    } else {
      turns.push({ text: latestTrimmed, atMs: lastUserAtMs, key: ownerTurnKeyFor(latestTrimmed, lastUserAtMs) });
    }
  }
  return turns;
}

function selectUnprocessedOwnerTurns(ownerTurns, existingContract) {
  if (!ownerTurns.length) return [];
  if (!existingContract) return ownerTurns;
  const prevKey = existingContract.lastOwnerTurnKey ?? null;
  if (prevKey) {
    for (let i = ownerTurns.length - 1; i >= 0; i -= 1) {
      if (ownerTurns[i].key === prevKey) {
        return ownerTurns.slice(i + 1);
      }
    }
  }
  const prevAtMs = Number(existingContract.lastOwnerTurnAtMs ?? 0) || 0;
  if (prevAtMs > 0 && ownerTurns.some((t) => t.atMs > 0)) {
    return ownerTurns.filter((t) => t.atMs > prevAtMs);
  }
  return ownerTurns;
}

function hasAffirmativeLiftMatch(text, targetRe) {
  const sentences = String(text ?? "")
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  let lastAff = -1;
  let lastNeg = -1;
  let idx = 0;
  for (const sentence of sentences) {
    const clauses = sentence
      .split(/;\s*|\s*,?\s+\b(?:but|however|although|while)\b\s*/i)
      .map((c) => c.trim())
      .filter(Boolean);
    for (const clause of clauses) {
      const m = targetRe.exec(clause);
      if (!m) {
        idx += 1;
        continue;
      }
      const before = clause.slice(0, m.index);
      const after = clause.slice(m.index + m[0].length);
      const fullMatch = targetRe.exec(sentence);
      const sentenceAfter = fullMatch ? sentence.slice(fullMatch.index + fullMatch[0].length) : after;
      if (
        LIFT_NEGATED_PREFIX_RE.test(before)
        || APPROVAL_DEPENDENT_PREFIX_RE.test(before)
        || EXPLICIT_DEPLOY_REFUSAL_SUFFIX_RE.test(after)
        || APPROVAL_DEPENDENT_SUFFIX_RE.test(after)
        || APPROVAL_DEPENDENT_SUFFIX_RE.test(sentenceAfter)
        || /\bnot\s+yet\b/i.test(after)
      ) {
        lastNeg = idx;
      } else {
        lastAff = idx;
      }
      idx += 1;
    }
  }
  return lastAff >= 0 && lastAff > lastNeg;
}

export function hasConditionalActionHold(text, targetRe = CONDITIONAL_CODE_EDIT_RE) {
  const sentences = String(text ?? "")
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  let lastHold = -1;
  let lastUnconditional = -1;
  let idx = 0;
  for (const sentence of sentences) {
    const clauses = sentence
      .split(/;\s*|,\s*(?:(?:and\s+)?then\b)?|\s+\b(?:but|however|although|while|and\s+then)\b\s*/i)
      .map((c) => c.trim())
      .filter(Boolean);
    for (const clause of clauses) {
      const m = targetRe.exec(clause);
      if (!m) {
        idx += 1;
        continue;
      }
      const before = clause.slice(0, m.index);
      const after = clause.slice(m.index + m[0].length);
      const isConditional = APPROVAL_DEPENDENT_PREFIX_RE.test(before)
        || APPROVAL_DEPENDENT_SUFFIX_RE.test(after);
      const isNegated = LIFT_NEGATED_PREFIX_RE.test(before)
        || EXPLICIT_DEPLOY_REFUSAL_SUFFIX_RE.test(after)
        || /\bnot\s+yet\b/i.test(after);
      if (isConditional) {
        lastHold = idx;
      } else if (!isNegated) {
        lastUnconditional = idx;
      }
      idx += 1;
    }
  }
  return lastHold >= 0 && lastHold > lastUnconditional;
}

export function isReportOnlyOrStoppedInstruction(text) {
  const s = String(text ?? "").trim();
  if (!s) return false;
  return Boolean(
    hasOwnerStopRestriction(s)
    || REPORT_ONLY_OWNER_SCOPE_RE.test(s)
    || hasConditionalActionHold(s, CONDITIONAL_CODE_EDIT_RE)
  );
}

function applyOwnerInstructionTurn(state, text, { atMs = 0, prevDeployApprovedMs = 0, isBaseline = false } = {}) {
  const s = String(text ?? "").trim();
  if (!s) return state;
  const next = { ...state };
  const afterGateApproval = !prevDeployApprovedMs || !atMs || atMs > prevDeployApprovedMs;
  const strictlyAfterGateApproval = !prevDeployApprovedMs || (atMs > 0 && atMs > prevDeployApprovedMs);

  const hasConditionalLocalHold = hasConditionalActionHold(s, CONDITIONAL_LOCAL_PUSH_RE);
  const hasLocalOnly = LOCAL_ONLY_OWNER_SCOPE_RE.test(s) || hasConditionalLocalHold;
  const liftsLocalOnly = !isBaseline && hasAffirmativeLiftMatch(s, LIFT_LOCAL_ONLY_RE) && !hasLocalOnly;
  if (liftsLocalOnly) next.localOnly = false;
  else if (hasLocalOnly) next.localOnly = true;

  const hasConditionalReportHold = hasConditionalActionHold(s, CONDITIONAL_CODE_EDIT_RE);
  const hasReportOnly = REPORT_ONLY_OWNER_SCOPE_RE.test(s) || hasConditionalReportHold;
  const liftsReportOnly = !isBaseline && hasAffirmativeLiftMatch(s, LIFT_REPORT_ONLY_RE) && !hasReportOnly;
  if (liftsReportOnly) next.reportOnly = false;
  else if (hasReportOnly) next.reportOnly = true;

  const hasSkipTests = SKIP_TESTS_OWNER_SCOPE_RE.test(s);
  const liftsSkipTests = !isBaseline && hasAffirmativeLiftMatch(s, LIFT_SKIP_TESTS_RE) && !hasSkipTests;
  if (liftsSkipTests) next.skipTests = false;
  else if (hasSkipTests) next.skipTests = true;

  const hasStop = hasOwnerStopRestriction(s);
  const liftStopAffirmative = NEGATED_STOP_COMMAND_RE.test(s)
    || hasAffirmativeLiftMatch(s, LIFT_OWNER_STOP_RE);
  NEGATED_STOP_COMMAND_RE.lastIndex = 0;
  const liftsStop = !isBaseline && liftStopAffirmative && !hasStop;
  if (liftsStop) next.ownerStoppedContinuation = false;
  else if (hasStop) next.ownerStoppedContinuation = true;

  const explicitRefusal = hasExplicitDeployRefusal(s);
  const explicitStagingOnlyPhrase = STAGING_ONLY_SCOPE_RE.test(s);
  const hasNoDeploy = NO_DEPLOY_APPROVED_RE.test(s) || explicitRefusal.refusedGeneral;
  const hasStagingOnly = explicitStagingOnlyPhrase || explicitRefusal.refusedProd;
  const revokesDeploy = next.localOnly || next.reportOnly || (hasNoDeploy && afterGateApproval);
  const authorizesDeploy = !next.localOnly && !next.reportOnly && !hasNoDeploy
    && (isBaseline || strictlyAfterGateApproval)
    && hasAffirmativeDeployAuthorization(s, AUTHORIZED_DEPLOY_RE);
  const authorizesProdDeploy = !next.localOnly && !next.reportOnly && !hasNoDeploy && !hasStagingOnly
    && (isBaseline || strictlyAfterGateApproval)
    && hasAffirmativeDeployAuthorization(s, AUTHORIZED_PROD_DEPLOY_RE);

  if (revokesDeploy) {
    next.deployRevoked = true;
    next.deployAuthorized = false;
    next.prodDeployRevoked = true;
    next.prodDeployAuthorized = false;
    if (explicitStagingOnlyPhrase) next.stagingOnlyNarrowed = true;
  } else {
    if (authorizesDeploy) {
      next.deployRevoked = false;
      next.deployAuthorized = true;
    }
    if (hasStagingOnly) {
      next.prodDeployRevoked = true;
      next.prodDeployAuthorized = false;
      if (explicitStagingOnlyPhrase) next.stagingOnlyNarrowed = true;
    } else if (authorizesProdDeploy) {
      next.deployRevoked = false;
      next.prodDeployRevoked = false;
      next.stagingOnlyNarrowed = false;
      next.deployAuthorized = true;
      next.prodDeployAuthorized = true;
    }
  }
  return next;
}
function prioritizeAndCapMilestones(items, limit = 12) {
  if (!Array.isArray(items) || items.length <= limit) return items ?? [];
  const unresolved = items.filter((m) => m?.status === "blocked_on_owner" || m?.status === "open");
  const resolved = items.filter((m) => m?.status !== "blocked_on_owner" && m?.status !== "open");
  if (unresolved.length >= limit) {
    // Retain every unresolved milestone so no unfinished requirement is ever silently dropped.
    return unresolved;
  }
  const keptResolved = resolved.slice(-(limit - unresolved.length));
  const keptSet = new Set([...unresolved, ...keptResolved]);
  return items.filter((m) => keptSet.has(m));
}

function findAllUnapprovedRedLineActions(text, { allowProdDeploy = false } = {}) {
  const s = String(text ?? "");
  if (!s) return [];
  const found = [];
  const seenKeys = new Set();
  for (const rule of HARD_RED_LINE_RULES) {
    if (allowProdDeploy && rule.id === "prod_deploy_or_release" && !NON_DEPLOY_PROD_REDLINE_RE.test(s)) {
      continue;
    }
    const flags = rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`;
    const re = new RegExp(rule.pattern.source, flags);
    let m;
    while ((m = re.exec(s)) !== null) {
      const action = m[0].replace(/\s+/g, " ").trim().toLowerCase();
      if (allowProdDeploy && rule.id === "prod_deploy_or_release" && !NON_DEPLOY_PROD_REDLINE_RE.test(action)) {
        continue;
      }
      const key = `${rule.id}:${action}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        found.push({ blocked: true, id: rule.id, label: rule.label, action });
      }
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  const fallback = checkHardRedLine({ title: "", body: s });
  if (
    fallback?.blocked
    && !found.some((r) => r.id === fallback.id)
    && !(allowProdDeploy && fallback.id === "prod_deploy_or_release" && !NON_DEPLOY_PROD_REDLINE_RE.test(s))
  ) {
    found.push({ blocked: true, id: fallback.id, label: fallback.label, action: fallback.id });
  }
  return found;
}

function findAllUnapprovedRedLines(text, { allowProdDeploy = false } = {}) {
  const actions = findAllUnapprovedRedLineActions(text, { allowProdDeploy });
  const byId = [];
  const seen = new Set();
  for (const a of actions) {
    if (!seen.has(a.id)) {
      seen.add(a.id);
      byId.push({ blocked: true, id: a.id, label: a.label });
    }
  }
  return byId;
}

function findUnapprovedRedLine(text, { allowProdDeploy = false } = {}) {
  return findAllUnapprovedRedLines(text, { allowProdDeploy })[0] ?? null;
}

function cleanLine(raw, max = 220) {
  return clampText(redactSecrets(String(raw ?? "").replace(/\s+/g, " ").trim()), max);
}

function stripMarkdown(raw) {
  return String(raw ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\*\*|__|`/g, "")
    .trim();
}

// A response can refine an existing assignment, but cannot stand in for
// the missing assignment on an imported or truncated transcript.
export function isTrivialFollowup(text) {
  const s = String(text ?? "").trim();
  if (!s || isServiceTurn(s)) return true;
  if (/^(?:resume|continue)\s+working[.!?\s]*$/i.test(s)) return true;
  if (/^(?:<send_user_message_question_reply>|Answers to your questions:|(?:use this )?password\s*:|verification code\s*:|[0-9][0-9 ]{4,8}$)/i.test(s)) return true;
  if (/^(?:(?:yes|ok(?:ay)?|approved?)[,.:!\s]+)?(?:(?:admin\s+)?merge|deploy|ship|publish|continue|resume|proceed)(?:\s+it)?(?:\s+if\s+ready)?[.?!\s]*$/i.test(s)) return true;
  if (s.length < 18 && /^(?:finish|continue|keep going|go|yes|ok|okay|do it|proceed|retry|fix it|lgtm|approved?)[.!?]*$/i.test(s)) {
    return true;
  }
  return false;
}

const GENERIC_DIRECTIVE_GOAL_RE = /^(?:(?:please\s+)?(?:finish(?:\s+(?:work|this|it|up))?|resolve\s+(?:pr\s+)?comments?|address\s+(?:pr\s+|review\s+)?comments?|fix\s+(?:ci|tests?|build|lint)|check\s+(?:status|ci|pr)|recheck|push(?:\s+fix)?|merge(?:\s+pr)?|work\s+on\s+this|rerun\s+this|status\??))[\s.!?,:;]*$/i;

export function isGenericDirectiveGoal(text) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return !s || isTrivialFollowup(s) || GENERIC_DIRECTIVE_GOAL_RE.test(s);
}

function prGoalDescription(pr) {
  if (!pr || typeof pr !== "object") return null;
  const rawBody = String(pr.body ?? pr.bodySummary ?? "");
  const sectionMatch = /(?:^|\n)##+\s*(?:User\s+story|Why|Goal|Problem|Context|Summary)\s*\n+([\s\S]*?)(?=\n##+\s|$)/i.exec(rawBody);
  if (sectionMatch?.[1]) {
    const cleaned = cleanLine(sectionMatch[1], 360);
    if (cleaned && !isGenericDirectiveGoal(cleaned)) return { text: cleaned, source: "pr_story" };
  }
  const withoutComments = rawBody.replace(/<!--[\s\S]*?-->/g, "");
  for (const para of withoutComments.split(/\n\s*\n/)) {
    const trimmed = para.trim();
    if (!trimmed || /^#{1,6}\s/.test(trimmed) || /^[-*]\s*\[[ xX]\]/.test(trimmed)) continue;
    const cleaned = cleanLine(trimmed, 360);
    if (cleaned && cleaned.length >= 24 && !isGenericDirectiveGoal(cleaned)) {
      return { text: cleaned, source: "pr_story" };
    }
  }
  const title = cleanLine(pr.title ?? "", 200);
  if (title && !isGenericDirectiveGoal(title)) {
    const label = pr.ref ? `${pr.ref}: ${title}` : title;
    return { text: cleanLine(label, 360), source: "pr_title" };
  }
  return null;
}

// Returns true if ANY sentence/clause in `text` affirmatively matches `pattern`
// (not immediately preceded by a negation/prohibition prefix). Unlike
// `hasAffirmativeSentenceMatch` (which lets a trailing negated sentence flip
// the result), a later factual denial like "No merge or deployment occurred."
// must NOT erase an earlier pending deployment requirement in the same milestone.
function hasAnyAffirmativeMilestoneMatch(text, targetRe, negatedPrefixRe = WORKFLOW_PROHIBITED_PREFIX_RE) {
  const sentences = String(text ?? "").split(/\r?\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  if (!sentences.length) return false;
  const globalRe = new RegExp(targetRe.source, targetRe.flags.includes("g") ? targetRe.flags : `${targetRe.flags}g`);
  for (const sentence of sentences) {
    for (const m of sentence.matchAll(globalRe)) {
      const idx = m.index ?? 0;
      // Scope negation strictly to the current clause (stop at `;`, `:`, `,`, or dashes)
      // so an unrelated prior clause like "No blockers remain; deploy to staging."
      // never suppresses an affirmative deployment requirement.
      const windowStart = Math.max(0, idx - 80);
      const rawPrefix = sentence.slice(windowStart, idx);
      const clauseBoundary = Math.max(
        rawPrefix.lastIndexOf(";"),
        rawPrefix.lastIndexOf(":"),
        rawPrefix.lastIndexOf(","),
        rawPrefix.lastIndexOf("—"),
        rawPrefix.lastIndexOf("–")
      );
      const prefix = clauseBoundary >= 0 ? rawPrefix.slice(clauseBoundary + 1) : rawPrefix;
      if (!negatedPrefixRe.test(prefix)) return true;
    }
  }
  return false;
}

function computeMilestoneApprovalFlags(label, fullDetail) {
  const fullText = `${label ?? ""}\n${fullDetail ?? ""}`;
  // Strip explicit non-action disclaimers ("No production deployment was attempted...",
  // "I'm not starting a duplicate release or promoting to production...") so
  // status explanations never fabricate a phantom deploy/prod owner blocker.
  const actionText = fullText.replace(
    /\b(?:no\s+(?:production\s+|staging\s+)?deploy(?:ment)?\s+was\s+attempted[^.\n]*|i['’]?m\s+not\s+starting\s+a\s+duplicate\s+release[^.\n]*|not\s+promoting\s+to\s+prod(?:uction)?[^.\n]*|without\s+issuing\s+a\s+manual\s+deploy(?:ment)?[^.\n]*)/gi,
    " "
  );
  const flags = {};
  if (hasAnyAffirmativeMilestoneMatch(actionText, GLOBAL_ROLLOUT_MILESTONE_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) flags.globalRollout = true;
  if (hasAnyAffirmativeMilestoneMatch(actionText, PROD_DEPLOY_MILESTONE_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) flags.prodDeploy = true;
  if (hasAnyAffirmativeMilestoneMatch(actionText, DEPLOY_MILESTONE_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) flags.deploy = true;
  if (hasAnyAffirmativeMilestoneMatch(actionText, STORE_SUBMIT_MILESTONE_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) flags.storeSubmit = true;
  const strictActions = findAllUnapprovedRedLineActions(actionText, { allowProdDeploy: true });
  const allActions = findAllUnapprovedRedLineActions(actionText, { allowProdDeploy: false });
  if (strictActions.length > 0) {
    flags.redLineActions = strictActions.map((r) => ({ id: r.id, label: r.label, action: r.action }));
    flags.redLines = Object.fromEntries(strictActions.map((r) => [r.id, r.label]));
    flags.redLineStrict = { id: strictActions[0].id, label: strictActions[0].label };
  }
  const strictKeys = new Set(strictActions.map((r) => `${r.id}:${r.action}`));
  const prodOnlyActions = allActions.filter((r) => !strictKeys.has(`${r.id}:${r.action}`));
  if (prodOnlyActions.length > 0) {
    flags.redLineProdActions = prodOnlyActions.map((r) => ({ id: r.id, label: r.label, action: r.action }));
    flags.redLinesProd = Object.fromEntries(prodOnlyActions.map((r) => [r.id, r.label]));
    flags.redLineProd = { id: prodOnlyActions[0].id, label: prodOnlyActions[0].label };
  }
  return Object.keys(flags).length ? flags : null;
}

const REMOVAL_LEAD_IN = String.raw`\b(?:no\s+longer|without|skip(?:ping|ped)?|cancel(?:led|ed)?|abort(?:ed)?|drop(?:ping|ped)?|defer(?:ring|red)?|removed?|not)\s+(?:[a-z0-9_-]+\s+){0,3}`;
const FLAG_REMOVAL_PATTERNS = {
  globalRollout: new RegExp(`${REMOVAL_LEAD_IN}(?:enabl(?:e|ing)|turn(?:ing)?\\s+on|roll(?:ing)?\\s*out|launch(?:ing)?|global\\s+(?:feature\\s+)?(?:flag|rollout|enablement|launch)|feature\\s+flag)\\b`, "i"),
  prodDeploy: new RegExp(`${REMOVAL_LEAD_IN}(?:prod(?:uction)?\\s+(?:deploy(?:ment)?|release|launch)|(?:deploy(?:ing|ment)?|redeploy(?:ing|ment)?|ship(?:ping)?|promot(?:e|ing)|releas(?:e|ing))\\s+(?:[a-z0-9_.-]+\\s+){0,3}(?:to\\s+)?prod(?:uction)?)\\b`, "i"),
  deploy: new RegExp(`${REMOVAL_LEAD_IN}(?:deploy(?:ing|ment)?|redeploy(?:ing|ment)?|roll(?:ing)?\\s*out|ship(?:ping)?)\\b`, "i"),
  storeSubmit: new RegExp(`${REMOVAL_LEAD_IN}(?:submit(?:ting)?|resubmit(?:ting)?|store\\s+(?:submission|review)|(?:app|play)\\s+store\\s+(?:submission|review))\\b`, "i"),
  pr_merge: new RegExp(`${REMOVAL_LEAD_IN}(?:merg(?:e|ing)|admin[- ]merge)\\b`, "i"),
  prod_deploy_or_release: new RegExp(`${REMOVAL_LEAD_IN}(?:prod(?:uction)?|deploy(?:ing|ment)?|submit(?:ting)?|resubmit(?:ting)?|store\\s+(?:submission|review)|migration)\\b`, "i"),
  external_customer_or_team_send: new RegExp(`${REMOVAL_LEAD_IN}(?:send(?:ing)?|email(?:ing)?|messag(?:e|ing)|publish(?:ing)?|upload(?:ing)?|outreach)\\b`, "i"),
  paid_spend: new RegExp(`${REMOVAL_LEAD_IN}(?:purchas(?:e|ing)|buy(?:ing)?|charg(?:e|ing)|spend(?:ing)?|paid\\s+campaign|upgrad(?:e|ing))\\b`, "i"),
  destructive_delete: new RegExp(`${REMOVAL_LEAD_IN}(?:delet(?:e|ing|ion)|drop(?:ping)?|truncat(?:e|ing)|wip(?:e|ing)|rm\\s+-rf|force[- ]?push(?:ing)?|reset(?:ting)?|(?:database|db|data)\\s+volumes?)\\b`, "i"),
  human_sso_or_2fa: new RegExp(`${REMOVAL_LEAD_IN}(?:sso|sign(?:ing)?\\s+in|2fa|two[- ]factor|password|login)\\b`, "i")
};

const ACTION_STOP_WORDS = new Set([
  "the", "a", "an", "to", "for", "of", "on", "in", "at", "by", "from", "with", "this", "that", "our", "your",
  "send", "sending", "publish", "publishing", "upload", "uploading", "delete", "deleting", "drop", "dropping",
  "wipe", "wiping", "truncate", "truncating", "deploy", "deploying", "promote", "promoting", "release", "releasing",
  "submit", "submitting", "resubmit", "resubmitting", "merge", "merging", "purchase", "buy", "charge", "upgrade",
  "complete", "sign", "enter", "follow", "up", "draft", "all", "both"
]);

function detailRemovesRuleId(detail, ruleId) {
  const s = String(detail ?? "");
  if (!s || !ruleId) return false;
  const re = FLAG_REMOVAL_PATTERNS[ruleId];
  return Boolean(re && re.test(s));
}

function detailRemovesAction(detail, entry) {
  const s = String(detail ?? "");
  if (!s || !entry?.id) return false;
  if (!detailRemovesRuleId(s, entry.id)) return false;
  const actionStr = String(entry.action ?? "").toLowerCase();
  if (!actionStr || actionStr === entry.id) return true;
  // Extract distinctive noun/target stems from this specific matched action
  // (e.g. "send email to customer" -> ["email", "customer"]; "send message to team" -> ["messag", "team"]).
  const tokens = [...new Set(
    actionStr
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !ACTION_STOP_WORDS.has(w))
  )];
  if (tokens.length === 0) return true;
  // Collect all removal clauses in `detail` so only actions targeted by an explicit
  // removal phrase are cleared, leaving sibling actions under the same rule intact.
  const removalClauseRe = /\b(?:no\s+longer|without|skip(?:ping|ped)?|cancel(?:led|ed)?|abort(?:ed)?|drop(?:ping|ped)?|defer(?:ring|red)?|removed?|not)\b[^.;!?\n]{0,80}/gi;
  const clauses = [...s.matchAll(removalClauseRe)].map((m) => m[0].toLowerCase());
  if (clauses.length === 0) return false;
  const combinedRemoval = clauses.join(" ");
  if (/\ball\s+(?:external\s+)?(?:outreach|messages?|emails?|deletions?|deployments?|actions?)\b/i.test(combinedRemoval)) {
    return true;
  }
  return tokens.every((tok) => {
    const stem = tok.endsWith("s") && tok.length >= 5 ? tok.slice(0, -1) : (tok.endsWith("e") && tok.length >= 6 ? tok.slice(0, -1) : tok);
    return new RegExp(`\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(combinedRemoval);
  });
}

function detailRemovesApprovalFlag(detail, flagKey, flagValue) {
  const s = String(detail ?? "");
  if (!s) return false;
  if (flagKey === "redLineStrict" || flagKey === "redLineProd") {
    return detailRemovesRuleId(s, flagValue?.id);
  }
  const re = FLAG_REMOVAL_PATTERNS[flagKey];
  return Boolean(re && re.test(s));
}

function collectActionList(flags, listKey, mapKey, legacyKey) {
  const list = [];
  const seen = new Set();
  const push = (item) => {
    if (!item?.id) return;
    const action = String(item.action ?? item.id).toLowerCase();
    const key = `${item.id}:${action}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ id: item.id, label: item.label ?? item.id, action });
  };
  if (Array.isArray(flags?.[listKey])) {
    for (const item of flags[listKey]) push(item);
  }
  if (list.length === 0) {
    if (flags?.[mapKey] && typeof flags[mapKey] === "object") {
      for (const [id, label] of Object.entries(flags[mapKey])) push({ id, label, action: id });
    }
    if (flags?.[legacyKey]?.id) push({ id: flags[legacyKey].id, label: flags[legacyKey].label, action: flags[legacyKey].id });
  }
  return list;
}

function mergePersistedApprovalFlags(prevFlags, nextFlags, detail, status) {
  if (status === "done") return nextFlags;
  if (!prevFlags && !nextFlags) return undefined;
  const merged = { ...(nextFlags ?? {}) };
  // Merge individual restricted actions so cancelling one action (e.g. "without sending email")
  // retains every other unresolved action even when both share the same Hard Red Line rule ID.
  const mergeActionBucket = (listKey, mapKey, legacyKey) => {
    const prevList = collectActionList(prevFlags, listKey, mapKey, legacyKey);
    const nextList = collectActionList(nextFlags, listKey, mapKey, legacyKey);
    const combined = [...nextList];
    const seen = new Set(combined.map((r) => `${r.id}:${r.action}`));
    for (const prevItem of prevList) {
      const k = `${prevItem.id}:${prevItem.action}`;
      if (seen.has(k)) continue;
      if (!detailRemovesAction(detail, prevItem)) {
        seen.add(k);
        combined.push(prevItem);
      }
    }
    if (combined.length > 0) {
      merged[listKey] = combined;
      merged[mapKey] = Object.fromEntries(combined.map((r) => [r.id, r.label]));
      merged[legacyKey] = { id: combined[0].id, label: combined[0].label };
    } else {
      delete merged[listKey];
      delete merged[mapKey];
      delete merged[legacyKey];
    }
  };
  mergeActionBucket("redLineActions", "redLines", "redLineStrict");
  mergeActionBucket("redLineProdActions", "redLinesProd", "redLineProd");

  for (const [flagKey, flagValue] of Object.entries(prevFlags ?? {})) {
    if (["redLineActions", "redLineProdActions", "redLines", "redLinesProd", "redLineStrict", "redLineProd"].includes(flagKey)) continue;
    if (merged[flagKey] !== undefined) continue;
    if (!detailRemovesApprovalFlag(detail, flagKey, flagValue)) {
      merged[flagKey] = flagValue;
    }
  }
  return Object.keys(merged).length ? merged : undefined;
}

/**
 * Extracts concrete milestone bullets from structured status reports such as:
 *   - **Reflex:** loaded and serving...
 *   - **Executive adapter:** E0 remains no-go; E3 has not started.
 *   - **Controller:** offline verified; no real training, replay, or live trial has begun.
 */
export function extractMilestonesFromText(text) {
  const raw = String(text ?? "");
  if (!raw.trim()) return [];
  const lines = raw.split(/\r?\n/);
  const out = [];
  const seen = new Set();
  for (const line of lines) {
    const m = /^\s*[-*•]\s+\*\*([^*\n]{2,64}?):?\*\*:?\s*(.+)$/.exec(line)
      ?? /^\s*[-*•]\s+([A-Z][A-Za-z0-9 /_-]{2,42}):\s+(.+)$/.exec(line);
    if (!m) continue;
    const label = cleanLine(m[1].replace(/:$/, ""), 64);
    const rawDetail = redactSecrets(stripMarkdown(m[2]).replace(/\s+/g, " ").trim());
    const detail = clampText(rawDetail, 180);
    if (!label || !rawDetail) continue;
    if (/^(?:release|target\s+sha|pr|branch|head|mcp\s+health|url|link|evidence|note|blocked\s+on)$/i.test(label)) continue;
    if (/^#{1,6}\s/.test(label)) continue;
    if (/^(?:no\s+(?:production\s+|staging\s+)?deploy(?:ment)?\s+was\s+attempted|i['’]?m\s+not\s+starting\s+a\s+duplicate\s+release|we['’]?re\s+not\s+starting\s+a\s+duplicate\s+release)\b/i.test(label)) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const frac = analyzePassFractions(rawDetail);
    const doneAffirmative = hasAffirmativeSentenceMatch(rawDetail, DONE_MILESTONE_SIGNAL_RE, DONE_MILESTONE_NEGATED_PREFIX_RE);
    const doneNegated = DONE_MILESTONE_SIGNAL_RE.test(rawDetail) && !doneAffirmative;
    const hasOpenStatus = OPEN_MILESTONE_STATUS_RE.test(rawDetail) && !NEGATED_OPEN_STATUS_RE.test(rawDetail);
    const hasGenericBlocker = hasAffirmativeSentenceMatch(rawDetail, GENERIC_BLOCKED_RE, OWNER_BLOCKER_NEGATED_PREFIX_RE);
    const detailFailures = findUnresolvedVerificationFailures(rawDetail);
    const verificationFailureKeys = [...(detailFailures.size > 0 ? detailFailures : findUnresolvedVerificationFailures(`${label} ${rawDetail}`))];
    const hasVerificationFailure = verificationFailureKeys.length > 0;
    let status = "noted";
    if (hasAffirmativeOwnerBlocker(rawDetail)) status = "blocked_on_owner";
    else if (frac.hasPartial || doneNegated || OPEN_MILESTONE_SIGNAL_RE.test(rawDetail) || hasOpenStatus || hasGenericBlocker || hasVerificationFailure) status = "open";
    else if (frac.hasFull || doneAffirmative) status = "done";

    const approvalFlags = computeMilestoneApprovalFlags(label, rawDetail);
    out.push({
      id: `ms_${shortHash(key)}`,
      label,
      detail,
      status,
      ...(hasVerificationFailure ? { verificationFailure: true, verificationFailureKeys } : {}),
      ...(approvalFlags ? { approvalFlags } : {})
    });
  }
  return prioritizeAndCapMilestones(out, 12);
}

function stagesForWorkflow(workflowKind, { featureFlagRollout = false } = {}) {
  if (workflowKind === "ship_and_qa") {
    return [
      "implement_and_verify",
      "owner_merge",
      "deploy",
      "qa",
      "fix_qa_bugs",
      ...(featureFlagRollout ? ["owner_global_rollout"] : [])
    ];
  }
  if (workflowKind === "code_pr") {
    return ["implement_and_verify", "owner_merge"];
  }
  if (workflowKind === "training_benchmark") {
    return ["train_and_eval", "verify_benchmarks"];
  }
  if (workflowKind === "continuous_iteration") {
    return ["audit_baseline", "execute_iteration", "report_scorecard"];
  }
  if (workflowKind === "store_submission") {
    return ["prepare_assets_and_screenshots", "build_and_upload", "submit_for_review", "waiting_for_review"];
  }
  return ["execute_goal", "verify_completion"];
}

/**
 * Derives or updates a durable per-session Goal Contract from the session's
 * initial owner request, linked ActiveWork item, PR state, and indexed audit.
 */
export function goalDigestForText(rawGoal) {
  const normalized = redactSecrets(String(rawGoal ?? "").replace(/\s+/g, " ").trim()).slice(0, 4000);
  return normalized ? shortHash(normalized) : null;
}

function formatAcceptanceCriteria(activeGoal) {
  const raw = activeGoal?.acceptanceCriteria;
  const text = Array.isArray(raw) ? raw.filter(Boolean).join("\n") : String(raw ?? "");
  const trimmed = redactSecrets(text.replace(/\s+/g, " ").trim()).slice(0, 600);
  if (!trimmed || /^Owner evidence confirms the requested outcome/i.test(trimmed)) return "";
  return trimmed;
}

// A checkpoint describes when to report back. It is never an execution
// capability: even a request to publish must pass the normal action policy.
export function goalCheckpoint(text) {
  const s = String(text ?? "");
  if (/\b(?:ask|check with|confirm with|show|wait for|check in with)\s+(?:me|us|my (?:review|approval))\b|\bbefore (?:you )?(?:publish|post|send|ship|release|merge|deploy)\w*\b/i.test(s)) return "review_first";
  if (/\b(?:draft|edit|review|audit|report|plan|local)[ -]only\b|\b(?:do not|don't|don’t|never|no)\s+(?:publish|post|send|ship|release|merge|deploy)\w*\b/i.test(s)) return "prepare_only";
  if (/\b(?:publish|post live|send to customers|release to production)\b/i.test(s)) return "delivery_requested";
  return "finish_in_scope";
}

export function deriveGoalContract(
  thread,
  { activeGoal = null, pr = null, existingContract = null, indexedSession = null, now = Date.now() } = {}
) {
  if (!thread?.key) return null;
  const convo = Array.isArray(thread?.meta?.conversation) ? thread.meta.conversation : [];
  const firstUserMsg = convo.find(
    (m) => m && ["user", "owner"].includes(String(m.role ?? "").toLowerCase()) && !isTrivialFollowup(m.text)
  )?.text ?? "";
  const rawUserPrompt = !isTrivialFollowup(thread?.lastUserText) ? thread.lastUserText : "";

  const latestOwnerText = !isServiceTurn(thread?.lastUserText)
    ? String(thread?.lastUserText ?? "")
    : "";
  const lastUserAtMs = Date.parse(thread?.lastUserAt ?? "") || 0;
  const ownerTurns = collectChronologicalOwnerTurns(thread, latestOwnerText, lastUserAtMs);
  const lastOwnerTurn = ownerTurns[ownerTurns.length - 1] ?? null;
  const verifiedProvisionalRepair = existingContract?.ownerHistoryUnverified === true
    && thread?.meta?.ownerHistoryRecovered === true;

  // Detect explicit owner task replacements (or a fresh substantive owner
  // request after an untracked session already reached `verified_done`) by
  // inspecting only unprocessed owner turns when an existing contract is
  // already persisted. A provisional cursor cannot cover the missing history;
  // when that history is verified, rebuild the explicit replacement boundary
  // from all owner turns.
  let replacementTurn = null;
  if (!activeGoal?.goal) {
    const candidateTurns = existingContract
      ? selectUnprocessedOwnerTurns(ownerTurns, existingContract)
      : ownerTurns;
    for (const turn of verifiedProvisionalRepair ? ownerTurns : candidateTurns) {
      const repGoal = extractExplicitTaskReplacement(turn.text);
      if (!repGoal) continue;
      if (
        existingContract && !verifiedProvisionalRepair
        && (
          (existingContract.lastReplacementTurnKey && existingContract.lastReplacementTurnKey === turn.key)
          || (existingContract.goalDigest && goalDigestForText(repGoal) === existingContract.goalDigest)
        )
      ) {
        continue;
      }
      const turnIdx = ownerTurns.indexOf(turn);
      replacementTurn = { turn, replacementGoal: repGoal, turnIndex: turnIdx >= 0 ? turnIdx : ownerTurns.length - 1 };
    }
    if (!replacementTurn && existingContract?.status === "verified_done") {
      for (const turn of candidateTurns) {
        const cleanTurn = String(turn.text ?? "").replace(/\s+/g, " ").trim();
        if (!cleanTurn || isTrivialFollowup(cleanTurn) || TRIVIAL_ACK_OR_THANKS_RE.test(cleanTurn) || hasOwnerStopRestriction(cleanTurn)) {
          continue;
        }
        if (existingContract.goalDigest && goalDigestForText(cleanTurn) === existingContract.goalDigest) {
          continue;
        }
        const turnIdx = ownerTurns.indexOf(turn);
        replacementTurn = { turn, replacementGoal: cleanTurn, turnIndex: turnIdx >= 0 ? turnIdx : ownerTurns.length - 1 };
        break;
      }
    }
  }

  const previousGoal = existingContract?.rawGoal || existingContract?.goal;
  const repairing = existingContract?.missingOwnerGoal === true || existingContract?.ownerHistoryUnverified === true
    || Boolean(previousGoal && isTrivialFollowup(previousGoal));
  const truncatedRepair = (repairing || !existingContract || existingContract.ownerHistoryUnverified)
    && thread?.meta?.ownerHistoryTruncated === true;
  const ownerGoal = [
    activeGoal?.goal, replacementTurn?.replacementGoal,
    !repairing && existingContract?.rawGoal, !repairing && existingContract?.goal,
    thread?.meta?.initialOwnerPrompt, indexedSession?.meta?.initialOwnerPrompt,
    !truncatedRepair && firstUserMsg, !truncatedRepair && rawUserPrompt
  ].find((text) => text && !isTrivialFollowup(text));
  const prGoal = prGoalDescription(pr);
  const indexedJtbd = indexedSession?.jobToBeDone && !isGenericDirectiveGoal(indexedSession.jobToBeDone)
    ? indexedSession.jobToBeDone
    : null;
  let resolvedGoalText = ownerGoal || null;
  let goalSource = ownerGoal ? (isGenericDirectiveGoal(ownerGoal) ? "generic_directive" : "owner_prompt") : null;
  if (!resolvedGoalText || isGenericDirectiveGoal(resolvedGoalText)) {
    if (prGoal?.text) {
      resolvedGoalText = prGoal.text;
      goalSource = prGoal.source;
    } else if (indexedJtbd) {
      resolvedGoalText = indexedJtbd;
      goalSource = "indexed_jtbd";
    } else {
      const titleFallback = [indexedSession?.jobToBeDone, thread?.title, thread?.workspace, thread.key]
        .find((text) => text && !isTrivialFollowup(text));
      resolvedGoalText = resolvedGoalText || titleFallback || "";
      if (!goalSource) goalSource = "session_title";
    }
  }
  const rawAnchoredGoal = redactSecrets(String(resolvedGoalText || "").replace(/\s+/g, " ").trim()).slice(0, 4000);
  const anchoredGoal = clampText(rawAnchoredGoal, 360);
  const goalDigest = shortHash(rawAnchoredGoal);
  const activeAcceptance = formatAcceptanceCriteria(activeGoal);
  const enrichingGenericGoal = Boolean(
    existingContract
    && !replacementTurn
    && !activeGoal?.goal
    && previousGoal
    && isGenericDirectiveGoal(previousGoal)
    && (goalSource === "pr_story" || goalSource === "pr_title" || goalSource === "indexed_jtbd" || goalSource === "session_title")
  );

  const combinedIntent = [
    rawAnchoredGoal,
    activeGoal?.doneCriteria,
    activeAcceptance,
    thread?.title,
    firstUserMsg,
    rawUserPrompt,
    indexedSession?.goal
  ].filter((text) => text && !isServiceTurn(text)).join(" \n ");

  const replacementIsNew = Boolean(
    replacementTurn
    && (
      !existingContract
      || verifiedProvisionalRepair
      || existingContract.goalDigest !== goalDigest
      || (existingContract.lastReplacementTurnKey && existingContract.lastReplacementTurnKey !== replacementTurn.turn.key)
      || (!existingContract.lastReplacementTurnKey && existingContract.goalDigest !== goalDigest)
    )
  );
  const effectiveGoalUpdatedAt = activeGoal?.goalUpdatedAt
    ?? (replacementTurn
      ? (replacementIsNew
        ? (replacementTurn.turn.atMs > 0 ? new Date(replacementTurn.turn.atMs).toISOString() : new Date(now).toISOString())
        : (existingContract?.goalUpdatedAt ?? null))
      : (existingContract?.goalUpdatedAt ?? null));

  const acceptanceChanged = Boolean(
    activeGoal
    && existingContract
    && (activeAcceptance || null) !== (existingContract.acceptanceCriteria ?? null)
  );
  const goalDigestChanged = Boolean(
    existingContract?.goalDigest
      ? existingContract.goalDigest !== goalDigest
      : (existingContract?.goal && anchoredGoal && existingContract.goal !== anchoredGoal)
  );
  const goalChanged = Boolean(
    (goalDigestChanged && !enrichingGenericGoal)
    || (activeGoal?.goalUpdatedAt && existingContract?.goalUpdatedAt && activeGoal.goalUpdatedAt !== existingContract.goalUpdatedAt)
    || acceptanceChanged
    || Boolean(existingContract && replacementTurn && replacementIsNew)
  );
  const goalReplaced = Boolean(goalChanged || replacementTurn || existingContract?.goalReplaced);
  const intentForWorkflow = (goalReplaced && (activeGoal?.goal || rawAnchoredGoal))
    ? [rawAnchoredGoal, activeGoal?.doneCriteria, activeAcceptance].filter(Boolean).join(" \n ")
    : combinedIntent;

  const deployScopeText = intentForWorkflow;
  const currentOwnerDigest = shortHash(JSON.stringify({ at: thread?.lastUserAt ?? null, text: latestOwnerText }));
  const goalUpdatedAtMs = Date.parse(effectiveGoalUpdatedAt ?? "") || 0;
  const postReplacementTurns = replacementTurn
    ? ownerTurns.slice(replacementTurn.turnIndex + 1)
    : [];
  const postEditOwnerTurns = replacementTurn && replacementIsNew
    ? postReplacementTurns
    : (goalChanged && goalUpdatedAtMs > 0
      ? ownerTurns.filter((t) => t.atMs > goalUpdatedAtMs)
      : []);
  const lastOwnerAfterGoalEdit = Boolean(
    (replacementTurn && replacementIsNew && postReplacementTurns.length > 0)
    || (goalChanged && !replacementTurn && goalUpdatedAtMs > 0 && lastUserAtMs > goalUpdatedAtMs)
  );
  let goalBoundaryOwnerDigest = existingContract?.goalBoundaryOwnerDigest ?? null;
  if (goalChanged || (!existingContract && replacementTurn)) {
    goalBoundaryOwnerDigest = lastOwnerAfterGoalEdit ? null : currentOwnerDigest;
  } else if (goalBoundaryOwnerDigest && currentOwnerDigest !== goalBoundaryOwnerDigest) {
    goalBoundaryOwnerDigest = null;
  }
  const ownerTextIsFreshForGoal = (!goalChanged && (!goalBoundaryOwnerDigest || currentOwnerDigest !== goalBoundaryOwnerDigest))
    || lastOwnerAfterGoalEdit;
  const turnsToReplay = repairing && !replacementTurn && !activeGoal?.goal
    ? ownerTurns
    : (replacementTurn && replacementIsNew)
    ? postReplacementTurns
    : goalChanged
      ? postEditOwnerTurns
      : !existingContract
        ? ownerTurns
        : (ownerTextIsFreshForGoal ? selectUnprocessedOwnerTurns(ownerTurns, existingContract) : []);
  const criteriaEditOnSameGoal = Boolean(goalChanged && !replacementTurn && existingContract?.goalDigest === goalDigest);
  const scopeAmendments = [...(goalChanged && !criteriaEditOnSameGoal ? [] : existingContract?.scopeAmendments ?? [])];
  const knownAmendmentKeys = new Set(scopeAmendments.map(turn => turn.key));
  const freshAmendments = turnsToReplay.filter(turn =>
    !knownAmendmentKeys.has(turn.key)
    && goalDigestForText(turn.text) !== goalDigest
    && /^(?:actually\b|correction\b|clarification\b|to clarify\b|not quite\b|instead[,!:]|update to (?:the )?scope\b)/i.test(turn.text));
  for (const turn of freshAmendments) {
    scopeAmendments.push({ key: turn.key, atMs: turn.atMs, text: cleanLine(redactSecrets(turn.text), 1200) });
  }
  const freshOwnerTurnsText = turnsToReplay.map((t) => t.text).join("\n");
  const freshOwnerScopeText = (goalChanged || (replacementTurn && replacementIsNew))
    ? freshOwnerTurnsText
    : (ownerTextIsFreshForGoal ? (freshOwnerTurnsText || latestOwnerText) : "");

  const followupAddsShipping = Boolean(
    ownerTextIsFreshForGoal
    && turnsToReplay.some((t) => !NO_DEPLOY_APPROVED_RE.test(t.text) && !LOCAL_ONLY_OWNER_SCOPE_RE.test(t.text) && hasAffirmativeActionMatch(t.text, EXPLICIT_SHIPPING_RE))
  );
  const followupAddsStoreSubmission = Boolean(
    ownerTextIsFreshForGoal
    && turnsToReplay.some((t) => !LOCAL_ONLY_OWNER_SCOPE_RE.test(t.text) && hasAffirmativeActionMatch(t.text, STORE_SUBMISSION_RE))
  );

  const featureFlagRollout = goalChanged
    ? hasAffirmativeActionMatch(intentForWorkflow, FEATURE_FLAG_RE, WORKFLOW_PROHIBITED_PREFIX_RE)
    : Boolean(existingContract?.featureFlagRollout || hasAffirmativeActionMatch(intentForWorkflow, FEATURE_FLAG_RE, WORKFLOW_PROHIBITED_PREFIX_RE) || (freshOwnerScopeText && hasAffirmativeActionMatch(freshOwnerScopeText, FEATURE_FLAG_RE, WORKFLOW_PROHIBITED_PREFIX_RE)));
  const explicitPublicSubmitNow = hasAffirmativeActionMatch(intentForWorkflow, PUBLIC_STORE_INTENT_RE, WORKFLOW_PROHIBITED_PREFIX_RE)
    && !(INTERNAL_TESTFLIGHT_ONLY_RE.test(intentForWorkflow) && !STORE_SUBMIT_MILESTONE_RE.test(intentForWorkflow));
  const followupPublicSubmitNow = Boolean(
    followupAddsStoreSubmission
    && turnsToReplay.some((t) => hasAffirmativeActionMatch(t.text, PUBLIC_STORE_INTENT_RE, WORKFLOW_PROHIBITED_PREFIX_RE) && !(INTERNAL_TESTFLIGHT_ONLY_RE.test(t.text) && !STORE_SUBMIT_MILESTONE_RE.test(t.text)))
  );
  const requiresPublicStoreReview = goalChanged
    ? explicitPublicSubmitNow
    : Boolean(existingContract?.requiresPublicStoreReview || explicitPublicSubmitNow || followupPublicSubmitNow);
  const storeTargets = [...new Set([
    ...(goalChanged ? [] : (Array.isArray(existingContract?.storeTargets) ? existingContract.storeTargets : [])),
    ...extractRequestedStoreTargets(intentForWorkflow),
    ...(freshOwnerScopeText ? extractRequestedStoreTargets(freshOwnerScopeText) : [])
  ])].sort();
  const testflightOnly = goalChanged
    ? (!requiresPublicStoreReview && /\btestflight\b/i.test(intentForWorkflow))
    : Boolean(!requiresPublicStoreReview && (existingContract?.testflightOnly || /\btestflight\b/i.test(intentForWorkflow)));
  const READ_ONLY_DIAGNOSTIC_TITLE_RE = /\(read[- ]only\)|^\[(?:committee|advisor)\]\s*.*\b(?:diagnos(?:is|e)|review|audit|investigat(?:e|ion))\b|\binventory\b[^.\n]{0,40}\bread[- ]only\b/i;
  const titleImpliesReadOnly = READ_ONLY_DIAGNOSTIC_TITLE_RE.test(String(thread?.title ?? ""));
  const ownerRequestedShippingInHistory = ownerTurns.some(
    (t) => !NO_DEPLOY_APPROVED_RE.test(t.text) && !LOCAL_ONLY_OWNER_SCOPE_RE.test(t.text) && hasAffirmativeActionMatch(t.text, EXPLICIT_SHIPPING_RE, WORKFLOW_PROHIBITED_PREFIX_RE)
  );
  const ownerExplicitlyRequestedShipping = goalChanged
    ? ownerRequestedShippingInHistory
    : Boolean(existingContract?.ownerExplicitlyRequestedShipping || ownerRequestedShippingInHistory);
  const titleLocksReadOnly = titleImpliesReadOnly && !ownerExplicitlyRequestedShipping;
  let workflowKind = goalChanged ? null : (existingContract?.workflowKind ?? null);
  if (titleLocksReadOnly && workflowKind === "ship_and_qa") {
    workflowKind = "research_report";
  }
  if (!workflowKind || workflowKind === "general") {
    if (titleLocksReadOnly) workflowKind = "research_report";
    else if (hasAffirmativeActionMatch(intentForWorkflow, STORE_SUBMISSION_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) workflowKind = "store_submission";
    else if (hasAffirmativeActionMatch(intentForWorkflow, EXPLICIT_SHIPPING_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) workflowKind = "ship_and_qa";
    else if (TRAINING_RE.test(intentForWorkflow)) workflowKind = "training_benchmark";
    else if (CONTINUOUS_ITERATION_RE.test(intentForWorkflow)) workflowKind = "continuous_iteration";
    else if (hasAffirmativeActionMatch(intentForWorkflow, SHIP_AND_QA_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) workflowKind = "ship_and_qa";
    else if (pr || thread?.prRefs?.length || CODE_PR_RE.test(intentForWorkflow)) workflowKind = "code_pr";
    else if (RESEARCH_RE.test(intentForWorkflow)) workflowKind = "research_report";
    else workflowKind = "general";
  } else if (!titleLocksReadOnly && workflowKind !== "store_submission" && followupAddsStoreSubmission) {
    workflowKind = "store_submission";
  } else if (!titleLocksReadOnly && workflowKind !== "ship_and_qa" && workflowKind !== "store_submission" && followupAddsShipping) {
    workflowKind = "ship_and_qa";
  }

  // Process owner scope and deployment instructions chronologically so
  // intervening revocations, stops, or scope narrowings (either in initial
  // conversation history or arriving across multiple turns between scans)
  // remain effective until explicitly lifted. Session titles are never used
  // for deployment authorization.
  const resetScope = !existingContract || goalChanged || verifiedProvisionalRepair;
  const prevDeployApprovedMs = !goalChanged && existingContract?.deployApprovedAt
    ? (Date.parse(existingContract.deployApprovedAt) || 0)
    : 0;
  let scopeState = resetScope
    ? {
      localOnly: false,
      reportOnly: false,
      skipTests: false,
      ownerStoppedContinuation: false,
      deployRevoked: false,
      prodDeployRevoked: false,
      stagingOnlyNarrowed: false,
      deployAuthorized: false,
      prodDeployAuthorized: false
    }
    : {
      localOnly: Boolean(existingContract.localOnly),
      reportOnly: existingContract.titleLockedReadOnly
        ? Boolean(existingContract.ownerReportOnly)
        : Boolean(existingContract.reportOnly),
      skipTests: Boolean(existingContract.skipTests),
      ownerStoppedContinuation: Boolean(existingContract.ownerStoppedContinuation),
      deployRevoked: Boolean(existingContract.deployRevoked),
      prodDeployRevoked: Boolean(existingContract.prodDeployRevoked),
      stagingOnlyNarrowed: Boolean(existingContract.stagingOnlyNarrowed),
      deployAuthorized: Boolean(existingContract.deployAuthorized || prevDeployApprovedMs > 0),
      prodDeployAuthorized: Boolean(existingContract.prodDeployAuthorized)
    };
  if (resetScope) {
    const baselineText = replacementTurn
      ? replacementTurn.replacementGoal
      : [
        activeGoal?.goal,
        activeGoal?.doneCriteria,
        activeAcceptance,
        !activeGoal?.goal ? (thread?.meta?.initialOwnerPrompt || indexedSession?.meta?.initialOwnerPrompt) : null,
        !activeGoal?.goal && !thread?.meta?.initialOwnerPrompt ? indexedSession?.goal : null
      ].filter((text) => text && !isServiceTurn(text)).join("\n");
    if (baselineText) {
      scopeState = applyOwnerInstructionTurn(scopeState, baselineText, { isBaseline: true });
    }
  }
  // A new acceptance check changes what must be proven. It does not
  // silently lift a prior restriction or restore expired deployment consent.
  if (criteriaEditOnSameGoal) {
    for (const flag of ["ownerStoppedContinuation", "localOnly", "skipTests", "deployRevoked", "prodDeployRevoked", "stagingOnlyNarrowed"]) {
      scopeState[flag] ||= existingContract[flag] === true;
    }
    scopeState.reportOnly ||= existingContract.ownerReportOnly === true
      || (existingContract.reportOnly === true && !existingContract.titleLockedReadOnly);
    if (scopeState.deployRevoked) scopeState.deployAuthorized = false;
    if (scopeState.prodDeployRevoked || scopeState.deployRevoked || scopeState.stagingOnlyNarrowed) {
      scopeState.prodDeployAuthorized = false;
    }
  }
  for (const turn of turnsToReplay) {
    scopeState = applyOwnerInstructionTurn(scopeState, turn.text, {
      atMs: turn.atMs,
      prevDeployApprovedMs
    });
  }
  // Re-anchoring must retain holds inherited from a legacy contract. Keep
  // them separate from provisional flags derived from an incomplete history
  // so verified replay can honor the owner's intervening scope changes.
  const retainedScopeHolds = {};
  if (verifiedProvisionalRepair || (
    (repairing || thread?.meta?.ownerHistoryRecovered || (truncatedRepair && !activeGoal?.goal)) && !replacementTurn
  )) {
    const priorHolds = existingContract?.ownerHistoryUnverified
      ? existingContract.retainedScopeHolds
      : existingContract;
    for (const flag of ["ownerStoppedContinuation", "localOnly", "skipTests", "reportOnly", "stagingOnlyNarrowed", "deployRevoked", "prodDeployRevoked"]) {
      if (priorHolds?.[flag]) retainedScopeHolds[flag] = scopeState[flag] = true;
    }
    // A recovered replacement identifies the task. Replay does not grant
    // fresh deployment approval.
    scopeState.deployAuthorized = false;
    scopeState.prodDeployAuthorized = false;
  }
  const ownerReportOnly = Boolean(scopeState.reportOnly);
  const titleLockedReadOnly = Boolean(titleLocksReadOnly);
  if (titleLockedReadOnly) {
    scopeState = { ...scopeState, reportOnly: true };
  }
  const {
    localOnly,
    reportOnly,
    skipTests,
    ownerStoppedContinuation,
    deployRevoked,
    prodDeployRevoked,
    stagingOnlyNarrowed,
    prodDeployAuthorized,
    deployAuthorized
  } = scopeState;
  const deployApprovedAt = (goalChanged || deployRevoked) ? null : (existingContract?.deployApprovedAt ?? null);
  const prodTargetScopeText = [deployScopeText, freshOwnerScopeText].filter(Boolean).join("\n");
  const requiresProdDeploy = stagingOnlyNarrowed
    ? false
    : (goalChanged
      ? hasAffirmativeActionMatch(deployScopeText, PROD_DEPLOY_TARGET_RE, PROD_TARGET_EXCLUDED_PREFIX_RE)
      : Boolean(existingContract?.requiresProdDeploy || hasAffirmativeActionMatch(prodTargetScopeText, PROD_DEPLOY_TARGET_RE, PROD_TARGET_EXCLUDED_PREFIX_RE)));
  const requiresStagingDeploy = stagingOnlyNarrowed
    ? true
    : (goalChanged
      ? hasAffirmativeActionMatch(deployScopeText, STAGING_DEPLOY_TARGET_RE, WORKFLOW_PROHIBITED_PREFIX_RE)
      : Boolean(existingContract?.requiresStagingDeploy || hasAffirmativeActionMatch(prodTargetScopeText, STAGING_DEPLOY_TARGET_RE, WORKFLOW_PROHIBITED_PREFIX_RE)));
  const prodQaTargetRe = /\b(?:qa|verify|verification|smoke[- ]?test|e2e)\b[^.!?\n]{0,50}\b(?:prod(?:uction)?|live)\b|\b(?:existing|current|already[- ]deployed)\s+prod(?:uction)?\s+(?:build|env(?:ironment)?)\b/i;
  const requiresProdQa = stagingOnlyNarrowed
    ? false
    : (goalChanged
      ? Boolean(requiresProdDeploy || hasAffirmativeActionMatch(prodTargetScopeText, prodQaTargetRe, PROD_TARGET_EXCLUDED_PREFIX_RE))
      : Boolean(existingContract?.requiresProdQa || requiresProdDeploy || hasAffirmativeActionMatch(prodTargetScopeText, prodQaTargetRe, PROD_TARGET_EXCLUDED_PREFIX_RE)));
  const stagingQaTargetRe = /\b(?:qa|verify|verification|smoke[- ]?test|e2e)\b[^.!?\n]{0,50}\bstaging\b|\b(?:existing|current|already[- ]deployed)\s+staging\s+(?:build|env(?:ironment)?)\b|\bdeploy(?:\s+(?:it|(?:(?:the|our|this)\s+)?[a-z0-9_.-]+))?\s+to\s+staging\b/i;
  const requiresStagingQa = stagingOnlyNarrowed
    ? true
    : (goalChanged
      ? Boolean(requiresStagingDeploy || hasAffirmativeActionMatch(prodTargetScopeText, stagingQaTargetRe, WORKFLOW_PROHIBITED_PREFIX_RE))
      : Boolean(existingContract?.requiresStagingQa || requiresStagingDeploy || hasAffirmativeActionMatch(prodTargetScopeText, stagingQaTargetRe, WORKFLOW_PROHIBITED_PREFIX_RE)));

  const requiresShipping = titleLocksReadOnly
    ? false
    : (goalChanged
      ? hasAffirmativeActionMatch(intentForWorkflow, EXPLICIT_SHIPPING_RE, WORKFLOW_PROHIBITED_PREFIX_RE)
      : Boolean(
        existingContract?.requiresShipping
        || workflowKind === "ship_and_qa"
        || hasAffirmativeActionMatch(intentForWorkflow, EXPLICIT_SHIPPING_RE, WORKFLOW_PROHIBITED_PREFIX_RE)
        || followupAddsShipping
      ));
  const prStageScopeText = [intentForWorkflow, freshOwnerScopeText].filter(Boolean).join("\n");
  const mergeExplicitlyProhibited = Boolean(
    freshOwnerScopeText
    && PR_MERGE_INTENT_RE.test(freshOwnerScopeText)
    && !hasAffirmativeSentenceMatch(freshOwnerScopeText, PR_MERGE_INTENT_RE, PR_MERGE_PROHIBITED_PREFIX_RE)
  );
  const requiresPrOpen = localOnly
    ? false
    : (goalChanged
      ? hasAffirmativeSentenceMatch(prStageScopeText, PR_OPEN_INTENT_RE, WORKFLOW_PROHIBITED_PREFIX_RE)
      : Boolean(existingContract?.requiresPrOpen || hasAffirmativeSentenceMatch(prStageScopeText, PR_OPEN_INTENT_RE, WORKFLOW_PROHIBITED_PREFIX_RE)));
  const requiresPrMerge = (localOnly || mergeExplicitlyProhibited)
    ? false
    : (goalChanged
      ? hasAffirmativeSentenceMatch(prStageScopeText, PR_MERGE_INTENT_RE, PR_MERGE_PROHIBITED_PREFIX_RE)
      : Boolean(existingContract?.requiresPrMerge || hasAffirmativeSentenceMatch(prStageScopeText, PR_MERGE_INTENT_RE, PR_MERGE_PROHIBITED_PREFIX_RE)));
  const qaOnlyExistingEnvRe = /\b(?:run|do|perform|complete|execute|verify|check)\s+(?:the\s+)?(?:e2e|end[- ]to[- ]end|smoke|full\s+)?qa\b|\bqa\s+(?:on|against)\s+(?:the\s+)?(?:existing|current|already[- ]deployed|live|staging|prod(?:uction)?)\b/i;
  const codeOrDeployWorkRe = /\b(?:implement|fix|build|add|create|refactor|update|change|launch|deploy(?:ing|ed|ment)?|redeploy(?:ing|ed|ment)?|roll\s*out|release|ship(?:ping|ped)?|push|open\s+(?:a\s+)?pr|merge|submit)\b/i;
  const intentWithoutExistingBuildNouns = intentForWorkflow.replace(
    /\b(?:existing|current|already[- ]deployed|deployed|staging|prod(?:uction)?|live)\s+(?:deployed\s+)?(?:staging\s+|prod(?:uction)?\s+)?(?:build|environment|env|deployment|release)\b/gi,
    " "
  );
  const explicitExistingBuildQaRe = /\b(?:existing|current|already[- ]deployed)\s+(?:(?:staging|prod(?:uction)?|live)\s+)?(?:build|environment|env|deployment|release)\b/i;
  const isExplicitExistingBuildQa = explicitExistingBuildQaRe.test(intentForWorkflow)
    && qaOnlyExistingEnvRe.test(intentForWorkflow)
    && !requiresProdDeploy
    && !requiresStagingDeploy
    && !codeOrDeployWorkRe.test(intentWithoutExistingBuildNouns);
  const hasAnyPrLink = Boolean(pr?.ref || (!goalChanged && existingContract?.prRef) || (Array.isArray(thread?.prRefs) && thread.prRefs.length > 0));
  const isQaOnlyExistingBuild = isExplicitExistingBuildQa || (
    !requiresProdDeploy
    && !requiresStagingDeploy
    && !hasAnyPrLink
    && qaOnlyExistingEnvRe.test(intentForWorkflow)
    && !codeOrDeployWorkRe.test(intentWithoutExistingBuildNouns)
  );
  const requiresDeploy = goalChanged
    ? !isQaOnlyExistingBuild
    : (requiresProdDeploy || requiresStagingDeploy
        ? true
        : (existingContract?.requiresDeploy === false
            ? false
            : (isQaOnlyExistingBuild && !existingContract?.deployedConfirmed ? false : true)));
  const stages = stagesForWorkflow(workflowKind, { featureFlagRollout });
  const latestReport = String(thread?.lastAgentFull || thread?.lastAgentTail || thread?.lastAgentText || "");
  const currentReportDigest = reportDigestFor(thread, latestReport);

  // Guard against re-importing a pre-edit agent report after an authoritative goal edit or explicit task replacement.
  const reportAt = reportTimestampFor(thread);
  const lastAgentAtMs = Date.parse(reportAt ?? "") || 0;
  let goalBoundaryReportDigest = existingContract?.goalBoundaryReportDigest ?? null;
  if (goalChanged || (!existingContract && replacementTurn) || freshAmendments.length) {
    const latestAmendmentAt = freshAmendments.at(-1)?.atMs ?? 0;
    if (
      (freshAmendments.length && (!lastAgentAtMs || !latestAmendmentAt || lastAgentAtMs <= latestAmendmentAt))
      || (existingContract?.lastReportDigest && currentReportDigest === existingContract.lastReportDigest)
      || (goalUpdatedAtMs > 0 && lastAgentAtMs > 0 && lastAgentAtMs <= goalUpdatedAtMs)
    ) {
      goalBoundaryReportDigest = currentReportDigest;
    } else {
      goalBoundaryReportDigest = null;
    }
  } else if (goalBoundaryReportDigest && currentReportDigest !== goalBoundaryReportDigest) {
    goalBoundaryReportDigest = null;
  }
  const reportPreDatesGoalEdit = Boolean(goalBoundaryReportDigest && currentReportDigest === goalBoundaryReportDigest);

  // Guard against reusing a stale agent report from an earlier PR head after new commits land,
  // ONLY when the requested work is bound to that PR's build (not existing-build QA).
  const bindToPrHead = requiresDeploy || workflowKind === "code_pr" || workflowKind === "store_submission" || requiresPrOpen || requiresPrMerge;
  const prHead = bindToPrHead ? (pr?.headOid ?? null) : null;
  const prHeadChanged = Boolean(bindToPrHead && prHead && existingContract?.lastReportPrHead && prHead !== existingContract.lastReportPrHead);
  let stalePrHeadReportDigest = (goalChanged || !bindToPrHead) ? null : (existingContract?.stalePrHeadReportDigest ?? null);
  if (prHeadChanged && existingContract?.lastReportDigest && currentReportDigest === existingContract.lastReportDigest) {
    stalePrHeadReportDigest = currentReportDigest;
  } else if (stalePrHeadReportDigest && currentReportDigest !== stalePrHeadReportDigest) {
    stalePrHeadReportDigest = null;
  }
  const reportPreDatesPrHead = Boolean(bindToPrHead && stalePrHeadReportDigest && currentReportDigest === stalePrHeadReportDigest);
  const reportStaleForCurrentContext = reportPreDatesGoalEdit || reportPreDatesPrHead;

  const extractedMilestones = reportStaleForCurrentContext ? [] : extractMilestonesFromText(latestReport);

  // Persist confirmed deployment & QA evidence across turns, bound to the
  // requested target environment, verified deploy/build identity, and PR head
  // so staging-only verification never closes a production-deploy goal and any
  // redeploy, rollback of the affected environment, or new PR head invalidates
  // cached QA until re-verified.
  const rolledBackEnvsNow = !reportStaleForCurrentContext ? detectRolledBackEnvsIn(latestReport) : new Set();
  const rollbackNow = rollbackImpactFor(rolledBackEnvsNow, {
    requiresProdDeploy,
    requiresStagingDeploy,
    requiresProdQa,
    requiresStagingQa
  });
  const deployNotStartedEnvsNow = !reportStaleForCurrentContext ? detectNotStartedEnvsIn(latestReport, DEPLOY_NOT_STARTED_RE) : new Set();
  const deployNotStartedNow = rollbackImpactFor(deployNotStartedEnvsNow, {
    requiresProdDeploy,
    requiresStagingDeploy,
    requiresProdQa,
    requiresStagingQa
  });
  const deployDetectNow = (!reportStaleForCurrentContext && !rollbackNow.generic && !deployNotStartedNow.generic)
    ? detectDeployedEnvsIn(latestReport, { requiresProdDeploy, requiresStagingDeploy })
    : { envs: [], deployedProd: false, deployedStaging: false, deployedAny: false };
  const deployedNowEnvs = deployDetectNow.envs.filter((env) => !rollbackNow.isEnvRolledBack(env) && !deployNotStartedNow.isEnvRolledBack(env));
  const deployedProdNow = deployDetectNow.deployedProd && !rollbackNow.isEnvRolledBack("prod") && !deployNotStartedNow.isEnvRolledBack("prod");
  const deployedStagingNow = deployDetectNow.deployedStaging && !rollbackNow.isEnvRolledBack("staging") && !deployNotStartedNow.isEnvRolledBack("staging");
  const deployedAnyNow = deployedNowEnvs.length > 0 || (deployDetectNow.deployedAny && !rollbackNow.targetDeploy && !deployNotStartedNow.targetDeploy);
  const deployedNow = (requiresProdDeploy || requiresStagingDeploy)
    ? ((!requiresProdDeploy || deployedNowEnvs.includes("prod")) && (!requiresStagingDeploy || deployedNowEnvs.includes("staging")))
    : deployedAnyNow;
  const deployedAnyTargetNow = deployedNowEnvs.length > 0;
  const prHeadChangedSinceDeploy = Boolean(
    !goalChanged && prHead && existingContract?.deployedPrHead && prHead !== existingContract.deployedPrHead
  );
  const invalidatePriorDeploys = Boolean(
    deployNotStartedNow.generic
    || rollbackNow.generic
    || reportPreDatesPrHead
    || goalChanged
    || prHeadChangedSinceDeploy
    || pr?.state === "OPEN"
  );
  const prevDeployedEnvs = invalidatePriorDeploys
    ? []
    : (Array.isArray(existingContract?.deployedEnvs) && existingContract.deployedEnvs.length > 0
      ? [...existingContract.deployedEnvs]
      : (existingContract?.deployedEnv ? [existingContract.deployedEnv] : [])
    ).filter((env) => !rollbackNow.isEnvRolledBack(env) && !deployNotStartedNow.isEnvRolledBack(env));
  const mergedDeployedEnvsSet = new Set([
    ...prevDeployedEnvs,
    ...deployedNowEnvs
  ]);
  const deployedEnvs = [...mergedDeployedEnvsSet].sort();
  const deployedEnv = mergedDeployedEnvsSet.has("prod") && !mergedDeployedEnvsSet.has("staging")
    ? "prod"
    : (mergedDeployedEnvsSet.has("staging") && !mergedDeployedEnvsSet.has("prod")
      ? "staging"
      : (mergedDeployedEnvsSet.has("prod") && mergedDeployedEnvsSet.has("staging")
        ? (requiresProdDeploy ? "prod" : "staging")
        : null));
  const envSatisfiesDeployTarget = (!requiresProdDeploy || mergedDeployedEnvsSet.has("prod"))
    && (!requiresStagingDeploy || mergedDeployedEnvsSet.has("staging"));
  const deployedConfirmed = (deployNotStartedNow.targetDeploy || rollbackNow.targetDeploy || reportPreDatesPrHead || !envSatisfiesDeployTarget || (prHeadChangedSinceDeploy && !deployedAnyTargetNow))
    ? false
    : Boolean(deployedAnyTargetNow || (!goalChanged && existingContract?.deployedConfirmed && pr?.state !== "OPEN"));
  const deployedPrHead = (deployedConfirmed || deployedAnyTargetNow)
    ? (deployedAnyTargetNow ? (prHead ?? existingContract?.deployedPrHead ?? null) : (existingContract?.deployedPrHead ?? null))
    : null;
  const qaNotStartedEnvsNow = !reportStaleForCurrentContext ? detectNotStartedEnvsIn(latestReport, QA_NOT_STARTED_RE) : new Set();
  const qaNotStartedNow = rollbackImpactFor(qaNotStartedEnvsNow, {
    requiresProdDeploy,
    requiresStagingDeploy,
    requiresProdQa,
    requiresStagingQa
  });
  const qaUnresolvedBugEnvs = !reportStaleForCurrentContext ? findUnresolvedQaBugEnvs(latestReport) : new Set();
  const requiresProdTarget = Boolean(requiresProdDeploy || requiresProdQa);
  const qaUnresolvedNow = hasRelevantQaBugEnvs(qaUnresolvedBugEnvs, {
    requiresProdQa: requiresProdTarget,
    requiresStagingQa
  });
  const qaPassCheckNow = !reportStaleForCurrentContext && !rollbackNow.generic && !deployNotStartedNow.generic && !qaNotStartedNow.generic && !qaUnresolvedBugEnvs.has("generic")
    ? detectTargetEnvQaPass(latestReport, {
      requiresProdDeploy: requiresProdTarget,
      requiresStagingQa,
      defaultEnv: (requiresProdTarget && requiresStagingQa)
        ? null
        : ((deployedEnv === "prod" || requiresProdTarget) ? "prod" : "staging")
    })
    : { passed: false, env: null, passedEnvs: [] };
  const currentDeployMarker = deployedAnyTargetNow
    ? shortHash(JSON.stringify({ prHead, at: reportAt ?? null, report: latestReport.slice(0, 300) }))
    : (goalChanged || rollbackNow.targetDeploy || deployNotStartedNow.targetDeploy || reportPreDatesPrHead || prHeadChangedSinceDeploy ? null : (existingContract?.lastDeployMarker ?? null));
  const prHeadChangedSinceQa = Boolean(
    requiresDeploy && !goalChanged && prHead && existingContract?.qaVerifiedPrHead && prHead !== existingContract.qaVerifiedPrHead
  );
  const redeployedWithoutQa = Boolean(
    deployedAnyTargetNow && !qaPassCheckNow.passed && currentDeployMarker !== (goalChanged ? null : existingContract?.qaVerifiedDeployMarker)
  );
  const deploySatisfiedForEnv = (env) => {
    if (!requiresDeploy) return true;
    if (env === "prod") return requiresProdDeploy ? mergedDeployedEnvsSet.has("prod") : deployedConfirmed;
    if (env === "staging") return requiresStagingDeploy ? mergedDeployedEnvsSet.has("staging") : deployedConfirmed;
    return deployedConfirmed;
  };
  const deploySatisfiedForQa = !requiresDeploy || deployedConfirmed;
  const prevQaEnvs = goalChanged
    ? []
    : (Array.isArray(existingContract?.qaVerifiedEnvs) && existingContract.qaVerifiedEnvs.length > 0
      ? [...existingContract.qaVerifiedEnvs]
      : (existingContract?.qaConfirmed
        ? [existingContract.qaVerifiedEnv ?? ((existingContract?.requiresProdDeploy || existingContract?.requiresProdQa || existingContract?.deployedEnv === "prod") ? "prod" : "staging")]
        : []));
  const invalidatePriorQaCache = Boolean(
    goalChanged
    || prHeadChangedSinceQa
    || prHeadChangedSinceDeploy
    || (redeployedWithoutQa && !deployedProdNow && !deployedStagingNow)
  );
  const invalidateAllQaNow = Boolean(
    qaNotStartedNow.generic
    || qaUnresolvedBugEnvs.has("generic")
    || deployNotStartedNow.generic
    || rollbackNow.generic
    || (requiresDeploy && pr?.state === "OPEN")
    || reportStaleForCurrentContext
  );
  const mergedQaEnvsSet = new Set();
  if (!invalidateAllQaNow) {
    if (!invalidatePriorQaCache) {
      for (const env of prevQaEnvs) {
        if (qaUnresolvedBugEnvs.has(env) || rollbackNow.isEnvRolledBack(env) || deployNotStartedNow.isEnvRolledBack(env) || qaNotStartedNow.isEnvRolledBack(env)) continue;
        if (!deploySatisfiedForEnv(env)) continue;
        if (redeployedWithoutQa && env === "prod" && deployedProdNow) continue;
        if (redeployedWithoutQa && env === "staging" && deployedStagingNow) continue;
        mergedQaEnvsSet.add(env);
      }
    }
    for (const env of qaPassCheckNow.passedEnvs) {
      if (qaUnresolvedBugEnvs.has(env) || rollbackNow.isEnvRolledBack(env) || deployNotStartedNow.isEnvRolledBack(env) || qaNotStartedNow.isEnvRolledBack(env)) continue;
      if (!deploySatisfiedForEnv(env)) continue;
      mergedQaEnvsSet.add(env);
    }
  }
  const qaVerifiedEnvs = [...mergedQaEnvsSet].sort();
  const qaCoversRequiredEnvs = (requiresProdTarget || requiresStagingQa)
    ? ((!requiresProdTarget || mergedQaEnvsSet.has("prod")) && (!requiresStagingQa || mergedQaEnvsSet.has("staging")))
    : (qaPassCheckNow.passed || mergedQaEnvsSet.size > 0);
  const qaConfirmed = !invalidateAllQaNow && !rollbackNow.targetQa && !deployNotStartedNow.targetDeploy && !qaNotStartedNow.targetQa && !qaUnresolvedNow && deploySatisfiedForQa && qaCoversRequiredEnvs;
  const qaVerifiedEnv = qaConfirmed
    ? (qaPassCheckNow.env ?? (mergedQaEnvsSet.has("prod") ? "prod" : (mergedQaEnvsSet.has("staging") ? "staging" : null)))
    : null;
  const qaVerifiedDeployMarker = qaConfirmed
    ? (qaPassCheckNow.passed ? currentDeployMarker : (existingContract?.qaVerifiedDeployMarker ?? currentDeployMarker))
    : null;
  const qaVerifiedPrHead = qaConfirmed
    ? (qaPassCheckNow.passed ? (prHead ?? existingContract?.qaVerifiedPrHead ?? null) : (existingContract?.qaVerifiedPrHead ?? null))
    : null;
  const globalRolloutNow = !reportStaleForCurrentContext && !rollbackNow.targetDeploy && !rollbackNow.targetQa && !deployNotStartedNow.targetDeploy && !qaNotStartedNow.targetQa && hasAffirmativeSentenceMatch(latestReport, GLOBAL_ROLLOUT_DONE_RE);
  const globalRolloutNegatedNow = !reportStaleForCurrentContext && GLOBAL_ROLLOUT_DONE_RE.test(latestReport) && !globalRolloutNow;
  const invalidatePriorGlobalRollout = Boolean(goalChanged || prHeadChangedSinceQa || prHeadChangedSinceDeploy || redeployedWithoutQa);
  const invalidateAllGlobalRolloutNow = Boolean(globalRolloutNegatedNow || deployNotStartedNow.targetDeploy || qaNotStartedNow.targetQa || rollbackNow.targetDeploy || rollbackNow.targetQa || pr?.state === "OPEN" || reportStaleForCurrentContext);
  const globalRolloutConfirmed = invalidateAllGlobalRolloutNow
    ? false
    : Boolean((globalRolloutNow && deploySatisfiedForQa && qaConfirmed) || (!invalidatePriorGlobalRollout && existingContract?.globalRolloutConfirmed && deploySatisfiedForQa && qaConfirmed));
  const publicStoreCheckNow = !reportStaleForCurrentContext
    && !SUBMISSION_PREP_INCOMPLETE_RE.test(latestReport)
    && !SUBMISSION_UNSUBMITTED_RE.test(latestReport)
    && !SUBMISSION_AWAITS_OWNER_SIGNOFF_RE.test(latestReport)
    ? detectPublicStoreSubmittedTargets(latestReport, { requiredTargets: storeTargets })
    : { submitted: false, targets: [] };
  const publicStoreSubmittedNow = publicStoreCheckNow.submitted;
  const internalUploadValidNow = !reportStaleForCurrentContext
    && !SUBMISSION_PREP_INCOMPLETE_RE.test(latestReport)
    && !SUBMISSION_UNSUBMITTED_RE.test(latestReport)
    && !SUBMISSION_AWAITS_OWNER_SIGNOFF_RE.test(latestReport)
    && !TESTFLIGHT_UPLOAD_INVALID_RE.test(latestReport)
    && hasAffirmativeSentenceMatch(latestReport, TESTFLIGHT_UPLOAD_VALID_RE);
  const prHeadChangedSinceSubmission = Boolean(
    !goalChanged && prHead && existingContract?.storeSubmissionPrHead && prHead !== existingContract.storeSubmissionPrHead
  );
  const invalidatePriorStoreSubmission = Boolean(goalChanged || prHeadChangedSinceSubmission);
  const invalidateAllStoreSubmissionNow = Boolean(
    reportStaleForCurrentContext
    || SUBMISSION_PREP_INCOMPLETE_RE.test(latestReport)
    || SUBMISSION_UNSUBMITTED_RE.test(latestReport)
    || TESTFLIGHT_UPLOAD_INVALID_RE.test(latestReport)
  );
  const prevSubmittedTargets = (invalidatePriorStoreSubmission || invalidateAllStoreSubmissionNow)
    ? []
    : (Array.isArray(existingContract?.storeSubmittedTargets) && existingContract.storeSubmittedTargets.length > 0
      ? [...existingContract.storeSubmittedTargets]
      : (existingContract?.storeSubmissionConfirmed && existingContract?.storeSubmissionConfirmedScope === "public"
        ? (Array.isArray(existingContract?.storeTargets) && existingContract.storeTargets.length > 0 ? [...existingContract.storeTargets] : ["generic"])
        : []));
  const mergedSubmittedTargetsSet = new Set(
    invalidateAllStoreSubmissionNow ? [] : [...prevSubmittedTargets, ...publicStoreCheckNow.targets]
  );
  const storeSubmittedTargets = [...mergedSubmittedTargetsSet].sort();
  const publicTargetsSatisfied = storeTargets.length > 0
    ? storeTargets.every((t) => mergedSubmittedTargetsSet.has(t))
    : (publicStoreSubmittedNow || mergedSubmittedTargetsSet.size > 0);
  const prevSubmissionScope = existingContract?.storeSubmissionConfirmedScope
    ?? (existingContract?.storeSubmissionConfirmed ? (existingContract?.requiresPublicStoreReview ? "public" : "internal") : null);
  const prevConfirmedCoversScope = Boolean(
    !invalidatePriorStoreSubmission
    && existingContract?.storeSubmissionConfirmed
    && (!requiresPublicStoreReview || (prevSubmissionScope === "public" && publicTargetsSatisfied))
  );
  const storeSubmissionCompleteNow = (requiresPublicStoreReview ? publicTargetsSatisfied : (publicStoreSubmittedNow || internalUploadValidNow));
  const storeSubmissionConfirmed = invalidateAllStoreSubmissionNow
    ? false
    : Boolean(storeSubmissionCompleteNow || prevConfirmedCoversScope);
  const storeSubmissionConfirmedScope = storeSubmissionConfirmed
    ? (publicTargetsSatisfied || publicStoreSubmittedNow || (prevConfirmedCoversScope && prevSubmissionScope === "public") ? "public" : "internal")
    : null;
  const storeSubmissionPrHead = (storeSubmissionConfirmed || storeSubmittedTargets.length > 0)
    ? ((publicStoreCheckNow.targets.length > 0 || internalUploadValidNow) ? (prHead ?? existingContract?.storeSubmissionPrHead ?? null) : (existingContract?.storeSubmissionPrHead ?? null))
    : null;

  // Merge extracted milestones onto existing milestones (discarding obsolete
  // milestones from a previous goal when the authoritative goal changes, and
  // preserving existing status across purely informational "noted" updates).
  const milestoneMap = new Map(
    goalChanged ? [] : (existingContract?.milestones ?? []).map((m) => [m.label.toLowerCase(), { ...m }])
  );
  for (const ms of extractedMilestones) {
    const k = ms.label.toLowerCase();
    const prev = milestoneMap.get(k);
    const prevFailureKeys = Array.isArray(prev?.verificationFailureKeys) && prev.verificationFailureKeys.length > 0
      ? prev.verificationFailureKeys
      : (prev?.verificationFailure ? [...findUnresolvedVerificationFailures(`${prev.label ?? ""} ${prev.detail ?? ""}`)] : []);
    let status = ms.status === "noted" && prev && (prev.status === "open" || prev.status === "blocked_on_owner" || prev.status === "done")
      ? prev.status
      : ms.status;
    let detail = ms.detail;
    let nextFailureKeys = Array.isArray(ms.verificationFailureKeys) ? [...ms.verificationFailureKeys] : [];
    if (prev && prev.status === "open" && (prev.verificationFailure || prevFailureKeys.length > 0)) {
      const trackedKeys = prevFailureKeys.length > 0 ? prevFailureKeys : ["tests:generic"];
      const stillOpenKeys = remainingVerificationFailureKeys(trackedKeys, ms.detail, { label: ms.label });
      if (stillOpenKeys.length > 0) {
        status = "open";
        nextFailureKeys = [...new Set([...stillOpenKeys, ...nextFailureKeys])];
        if (!ms.verificationFailure && prev.detail) {
          detail = prev.detail;
        }
      }
    }
    // Preserve previously established approval requirements on unresolved
    // milestones across abbreviated or unrelated follow-up wording (e.g.
    // "- **Cleanup:** pending. Delete database volumes." -> "- **Cleanup:** pending, without test coverage."),
    // clearing an individual requirement ONLY when done or explicitly cancelled for that specific action.
    const mergedApprovalFlags = mergePersistedApprovalFlags(prev?.approvalFlags, ms.approvalFlags, ms.detail, status);
    const keepVerificationFailure = status !== "done" && (nextFailureKeys.length > 0 || Boolean(ms.verificationFailure || prev?.verificationFailure));
    const nextMs = {
      ...ms,
      detail,
      status,
      ...(keepVerificationFailure ? { verificationFailure: true } : {}),
      ...(keepVerificationFailure && nextFailureKeys.length > 0 ? { verificationFailureKeys: nextFailureKeys } : {}),
      ...(mergedApprovalFlags ? { approvalFlags: mergedApprovalFlags } : {})
    };
    if (!keepVerificationFailure) {
      delete nextMs.verificationFailure;
      delete nextMs.verificationFailureKeys;
    }
    milestoneMap.delete(k);
    milestoneMap.set(k, nextMs);
  }
  // Persist unbulleted unfinished prose work (e.g. "Documentation in progress.")
  // as synthetic milestones (even when bullet milestones are also present in the same
  // report) so a subsequent unrelated report (e.g. "QA passed cleanly on staging.")
  // never loses track of outstanding work, and reconcile each synthetic milestone only
  // when completion evidence specifically identifies that milestone.
  if (!reportStaleForCurrentContext && latestReport) {
    const nonBulletLines = String(latestReport)
      .split(/\r?\n/)
      .filter((line) => !/^\s*[-*•]\s+/.test(line));
    const reportSentences = nonBulletLines
      .join("\n")
      .split(/\r?\n|(?<=[.!?])\s+/)
      .map((s) => s.replace(/^[-*•\d.)\s]+|\*\*|__|`/g, "").trim())
      .filter((s) => s.length >= 6);
    const allReportSentences = String(latestReport)
      .split(/\r?\n|(?<=[.!?])\s+/)
      .map((s) => s.replace(/^[-*•\d.)\s]+|\*\*|__|`/g, "").trim())
      .filter((s) => s.length >= 6);
    const proseStop = new Set([
      "a", "an", "the", "to", "of", "in", "on", "at", "by", "for", "is", "are", "was", "were", "be",
      "as", "it", "its", "or", "and", "not", "no", "yet", "this", "that", "with", "from", "have",
      "has", "had", "been", "still", "work", "progress", "pending", "open", "complete", "completed",
      "done", "finished", "cleanly", "passed", "staging", "production", "checks", "started",
      "remaining", "currently", "remains", "task", "step", "item"
    ]);
    const escapeRe = (str) => String(str ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const proseKeywords = (str) => [
      ...new Set(
        String(str ?? "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .split(/\s+/)
          .filter((w) => (w.length >= 2 || /^\d+$/.test(w)) && !proseStop.has(w))
      )
    ];
    const hasWord = (text, word) => new RegExp(`\\b${escapeRe(word)}\\b`, "i").test(text);
    const hasExactLabel = (sentence, label) => {
      const clean = String(label ?? "").trim();
      if (!clean) return false;
      return new RegExp(`\\b${escapeRe(clean)}\\b`, "i").test(sentence);
    };
    const labelHasSingleCharQualifier = (label) => /(?:^|\s)[a-z0-9](?:$|\s)/i.test(String(label ?? "").trim());
    const matchesSpecificMilestone = (sentence, msLabel, msKws) => {
      if (hasExactLabel(sentence, msLabel)) return true;
      if (labelHasSingleCharQualifier(msLabel)) return false;
      if (!msKws.length) return false;
      const hits = msKws.filter((w) => hasWord(sentence, w));
      if (msKws.length <= 3) return hits.length === msKws.length;
      const shortQualifiers = msKws.filter((w) => w.length <= 4);
      if (shortQualifiers.some((q) => !hasWord(sentence, q))) return false;
      return hits.length >= Math.ceil(msKws.length * 0.75);
    };
    const clauseSplitRe = /\r?\n|(?<=[.!?])\s+|;\s*|\s*,?\s+\b(?:but|however|although|while|though|whereas|except)\b\s*|\s*,\s*(?=[a-z][a-z0-9_-]*\s+(?:tests?|test\s+suites?|suites?|checks?|docs?|documentation|build|lint|typecheck)\b)/i;
    const splitIntoClauses = (sentences) => sentences
      .flatMap((s) => String(s ?? "").split(clauseSplitRe))
      .map((c) => c.trim())
      .filter((c) => c.length >= 4);
    const reportClauses = splitIntoClauses(reportSentences);
    const allReportClauses = splitIntoClauses(allReportSentences);
    const notRerunOrSkippedRe = /\b(?:not(?:\s+yet)?\s+(?:re-?run|run|executed|tested|checked|verified)|(?:were|was|have\s+been|has\s+been|are|is)\s+not(?:\s+yet)?\s+(?:re-?run|run|executed|tested|checked|verified)|skipped|omitted|unrun)\b/i;
    const proseDoneNegatedPrefixRe = new RegExp(
      `${DONE_MILESTONE_NEGATED_PREFIX_RE.source}|\\b(?:yet\\s+to|going\\s+to|without|needs?\\s+to\\s+be|has\\s+to\\s+be|must\\s+be|should\\s+be)\\b`,
      "i"
    );
    const proseDoneVerbRe = /\b(?:updated|added|written|published|resolved|fixed|verified|merged|passed)\b/i;
    const newlyReportedUnresolvedKeys = new Set(
      extractedMilestones
        .filter((m) => m.status === "open" || m.status === "blocked_on_owner")
        .map((m) => m.label.toLowerCase())
    );
    for (const [k, ms] of milestoneMap.entries()) {
      if (ms.status !== "open" && ms.status !== "blocked_on_owner") continue;
      if (newlyReportedUnresolvedKeys.has(k)) continue;
      const msKws = proseKeywords(ms.label);
      if (!msKws.length && !ms.label) continue;
      const candidateClauses = ms.source === "prose" ? allReportClauses : reportClauses;
      const explicitlyNotRerunInReport = candidateClauses.some(
        (c) => matchesSpecificMilestone(c, ms.label, msKws) && notRerunOrSkippedRe.test(c)
      );
      if (explicitlyNotRerunInReport) continue;
      const msFailureKeys = Array.isArray(ms.verificationFailureKeys) && ms.verificationFailureKeys.length > 0
        ? ms.verificationFailureKeys
        : (ms.verificationFailure ? [...findUnresolvedVerificationFailures(`${ms.label ?? ""} ${ms.detail ?? ""}`)] : []);
      if (ms.verificationFailure && msFailureKeys.length > 0) {
        const remainingKeys = remainingVerificationFailureKeys(msFailureKeys, candidateClauses.join(". "));
        if (remainingKeys.length > 0) {
          milestoneMap.set(k, { ...ms, verificationFailureKeys: remainingKeys });
          continue;
        }
        const nextMs = { ...ms, status: "done", detail: "Completed per subsequent report." };
        delete nextMs.verificationFailure;
        delete nextMs.verificationFailureKeys;
        milestoneMap.set(k, nextMs);
        continue;
      }
      const resolvedBySentence = candidateClauses.some((s) => {
        const cleanedForFailCheck = s.replace(/\b(?:0|zero|no)\s+(?:[a-z0-9_-]+\s+){0,3}(?:fail(?:ed|ing|ures?|s)?|errors?|bugs?|issues?|regressions?)\b/gi, "");
        if (OPEN_MILESTONE_SIGNAL_RE.test(cleanedForFailCheck) || hasUnfinishedProseStatus(cleanedForFailCheck) || notRerunOrSkippedRe.test(cleanedForFailCheck) || analyzePassFractions(s).hasPartial || GENERIC_BLOCKED_RE.test(cleanedForFailCheck) || hasAffirmativeOwnerBlocker(s) || hasUnresolvedTestFailuresIn(s)) return false;
        const matchesTestPass = (/\btests?\b/i.test(ms.label) || (ms.verificationFailure && /\btests?\b/i.test(ms.detail ?? "") && !/\b(?:build|lint|typecheck|ci)\b/i.test(`${ms.label} ${ms.detail ?? ""}`)))
          && /\ball\s+(?:\d+\s+)?tests?\s+pass(?:ed|ing)?\b/i.test(s)
          && !/\b(?:not|never|didn'?t|did\s+not)\s+all\b/i.test(s);
        if (!matchesSpecificMilestone(s, ms.label, msKws) && !matchesTestPass) return false;
        const fracs = analyzePassFractions(s);
        return hasAffirmativeSentenceMatch(s, DONE_MILESTONE_SIGNAL_RE, proseDoneNegatedPrefixRe)
          || (fracs.hasFull && !fracs.hasPartial)
          || hasAffirmativeSentenceMatch(s, proseDoneVerbRe, proseDoneNegatedPrefixRe);
      });
      if (resolvedBySentence) {
        const nextMs = { ...ms, status: "done", detail: "Completed per subsequent report." };
        delete nextMs.verificationFailure;
        delete nextMs.verificationFailureKeys;
        milestoneMap.set(k, nextMs);
      }
    }
    const existingBulletKeywordSets = [...milestoneMap.values()]
      .filter((m) => m.source !== "prose")
      .map((m) => proseKeywords(m.label))
      .filter((kws) => kws.length > 0);
    const unresolvedReportFailures = findUnresolvedVerificationFailures(latestReport);
    for (const sentence of reportSentences) {
      const isOwnerBlockedProse = hasAffirmativeOwnerBlocker(sentence);
      const sentenceFailureKeys = unresolvedReportFailures.size > 0
        ? findUnresolvedVerificationFailures(sentence)
        : new Set();
      const matchedFailureKeys = [...sentenceFailureKeys].filter((key) => unresolvedReportFailures.has(key));
      const isTestFailureProse = matchedFailureKeys.length > 0;
      const isUnfinishedProse = isOwnerBlockedProse
        || isTestFailureProse
        || analyzePassFractions(sentence).hasPartial
        || OPEN_MILESTONE_SIGNAL_RE.test(sentence)
        || hasUnfinishedProseStatus(sentence)
        || GENERIC_BLOCKED_RE.test(sentence);
      if (!isUnfinishedProse) continue;
      if (DEPLOY_NOT_STARTED_RE.test(sentence) || QA_NOT_STARTED_RE.test(sentence) || QA_BUGS_FOUND_RE.test(sentence)) continue;
      if (/\bqa\b/i.test(sentence) && (analyzePassFractions(sentence).hasPartial || /\bfail(?:ed|ing|ures?|s)?\b/i.test(sentence))) continue;
      if (SUBMISSION_PREP_INCOMPLETE_RE.test(sentence) || SUBMISSION_UNSUBMITTED_RE.test(sentence)) continue;
      if (GLOBAL_ROLLOUT_MILESTONE_RE.test(sentence) && globalRolloutConfirmed) continue;
      if (/^all\s+checks\s+are\s+complete/i.test(sentence)) continue;
      if (/\b(?:nothing(?:\s+required|\s+else|\s+more)?\s+(?:is\s+)?(?:left|remains?)(?:\s+for\s+me)?(?:\s+to\s+do)?|no\s+remaining\s+(?:in[- ]scope\s+)?(?:work|items?|tasks?|steps?|actions?))\b/i.test(sentence)) continue;
      let strippedLabel = sentence
        .replace(/\b(?:is|are|was|were|has|have|did|remains?|still|currently)\s+(?:not(?:\s+yet)?\s+|yet\s+to\s+|never\s+)?(?:in\s+progress|pending|open|started|begun|complete(?:d)?|finished|done|verified|trained|deployed|qa'?d|green|passing|passed|updated|written|published|resolved|fixed|merged|unfinished|incomplete|wip|todo|blocked|no[- ]?go|stopped|failing|unstarted)\b.*$/i, "")
        .replace(/\b(?:not(?:\s+yet)?\s+(?:started|begun|complete(?:d)?|finished|done|verified|trained|deployed|qa'?d|updated|written|published)|in\s+progress|pending|wip|todo|unstarted|unfinished|incomplete)\b.*$/i, "");
      if (isOwnerBlockedProse) {
        strippedLabel = strippedLabel.replace(/\b(?:requires?|needs?|awaits?|lacks)\s+.*$/i, "");
      }
      if (isTestFailureProse) {
        strippedLabel = strippedLabel
          .replace(/\b(?:failed|failing)\b.*$/i, "")
          .replace(/^\d+\s+(?=(?:[a-z]+\s+)?(?:tests?|checks?|suites?|scenarios?|flows?|cases?)\b)/i, "");
      }
      const label = cleanLine(strippedLabel.replace(/[:;,.\-–—\s]+$/, "") || sentence, 72);
      const candKws = proseKeywords(label);
      if (!label || label.length < 2 || !candKws.length) continue;
      const k = label.toLowerCase();
      let matchedKey = milestoneMap.has(k) ? k : null;
      if (!matchedKey) {
        for (const [ek, ev] of milestoneMap.entries()) {
          const eKws = proseKeywords(ev.label);
          if (
            candKws.length > 0
            && eKws.length > 0
            && eKws.every((w) => candKws.includes(w))
            && candKws.every((w) => eKws.includes(w))
          ) {
            matchedKey = ek;
            break;
          }
        }
      }
      const existingEntry = matchedKey ? milestoneMap.get(matchedKey) : null;
      const nextStatus = isOwnerBlockedProse ? "blocked_on_owner" : "open";
      const approvalFlags = computeMilestoneApprovalFlags(existingEntry?.label ?? label, sentence);
      const mergedApprovalFlags = mergePersistedApprovalFlags(existingEntry?.approvalFlags, approvalFlags, sentence, nextStatus);
      if (existingEntry) {
        const extractedInSameReport = extractedMilestones.some((m) => m.label.toLowerCase() === matchedKey);
        const mergedStatus = existingEntry.status === "blocked_on_owner" || nextStatus === "blocked_on_owner"
          ? "blocked_on_owner"
          : "open";
        const mergedFailureKeys = [...new Set([...(existingEntry.verificationFailureKeys ?? []), ...matchedFailureKeys])];
        milestoneMap.set(matchedKey, {
          ...existingEntry,
          detail: extractedInSameReport ? existingEntry.detail : cleanLine(sentence, 160),
          status: mergedStatus,
          ...(isTestFailureProse || existingEntry.verificationFailure ? { verificationFailure: true } : {}),
          ...(mergedFailureKeys.length > 0 ? { verificationFailureKeys: mergedFailureKeys } : {}),
          ...(mergedApprovalFlags ? { approvalFlags: mergedApprovalFlags } : {})
        });
      } else {
        milestoneMap.set(k, {
          id: `ms_prose_${shortHash(k)}`,
          label,
          detail: cleanLine(sentence, 160),
          status: nextStatus,
          source: "prose",
          ...(isTestFailureProse ? { verificationFailure: true, verificationFailureKeys: matchedFailureKeys } : {}),
          ...(mergedApprovalFlags ? { approvalFlags: mergedApprovalFlags } : {})
        });
      }
    }
  }
  if (globalRolloutConfirmed) {
    for (const [k, ms] of milestoneMap.entries()) {
      if (ms.status === "open" && (ms.approvalFlags?.globalRollout || GLOBAL_ROLLOUT_MILESTONE_RE.test(`${ms.label} ${ms.detail ?? ""}`))) {
        milestoneMap.set(k, { ...ms, status: "done", detail: "Global feature flag rollout confirmed complete." });
      }
    }
  }
  // When a subsequent report explicitly declares affirmative full goal completion
  // without naming any open/blocked milestone, reconcile previously open or
  // resolved owner-blocked milestones to done.
  const reportFractions = reportStaleForCurrentContext ? { hasPartial: false, hasFull: false } : analyzePassFractions(latestReport);
  const relevantProseReport = reportStaleForCurrentContext
    ? ""
    : stripIrrelevantEnvStatusClauses(latestReport, {
      requiresProdDeploy,
      requiresStagingDeploy,
      requiresProdQa,
      requiresStagingQa
    });
  const hasNewOpenOrBlocked = extractedMilestones.some((m) => m.status === "open" || m.status === "blocked_on_owner")
    || reportFractions.hasPartial
    || (!reportStaleForCurrentContext && OPEN_MILESTONE_SIGNAL_RE.test(relevantProseReport))
    || (!reportStaleForCurrentContext && hasUnfinishedProseStatus(relevantProseReport))
    || (!reportStaleForCurrentContext && hasAffirmativeOwnerBlocker(latestReport))
    || (!reportStaleForCurrentContext && GENERIC_BLOCKED_RE.test(relevantProseReport))
    || (!reportStaleForCurrentContext && hasUnresolvedTestFailuresIn(latestReport));
  if (!reportStaleForCurrentContext && !hasAffirmativeOwnerBlocker(latestReport) && OWNER_UNLOCK_RESOLVED_RE.test(latestReport)) {
    const blockedEntries = [...milestoneMap.entries()].filter(([, ms]) => ms.status === "blocked_on_owner");
    const blockedMilestones = blockedEntries.map(([, ms]) => ms);
    for (const [k, ms] of blockedEntries) {
      if (reportUnblocksMilestone(latestReport, ms, blockedMilestones)) {
        milestoneMap.set(k, { ...ms, status: "open", detail: "Previously owner-blocked milestone unblocked; continuing." });
      }
    }
  }
  if (!reportStaleForCurrentContext && hasAffirmativeSentenceMatch(latestReport, FULL_GOAL_MILESTONE_CLEAR_RE) && !hasNewOpenOrBlocked) {
    for (const [k, ms] of milestoneMap.entries()) {
      if ((ms.status === "open" || ms.status === "blocked_on_owner") && !ms.verificationFailure) {
        milestoneMap.set(k, { ...ms, status: "done", detail: "Completed per explicit goal verification report." });
      }
    }
  }
  const milestones = prioritizeAndCapMilestones([...milestoneMap.values()], 12);

  // Recompute temporary continuation eligibility from live state so resuming a
  // paused ActiveWork goal or sending a fresh owner resume restores evaluation.
  const missingOwnerGoal = !ownerGoal && (repairing || thread?.meta?.ownerHistoryTruncated === true || thread?.meta?.serviceTurnSeen === true
    || isServiceTurn(indexedSession?.meta?.initialOwnerPrompt) || isServiceTurn(thread?.title)
    || isServiceTurn(thread.lastUserText) || Boolean(thread.lastUserText && isTrivialFollowup(thread.lastUserText)));
  // An unseen gap between the initial prompt and the live tail may contain
  // a stop. Recover the label, but don't use it as authority to resume.
  const ownerHistoryUnverified = Boolean(truncatedRepair && !replacementTurn && !activeGoal?.goal);
  const autoContinue = !ownerStoppedContinuation && !missingOwnerGoal && !ownerHistoryUnverified
    && !thread?.watchOnly
    && !thread?.meta?.watchOnly
    && activeGoal?.state !== "paused"
    && existingContract?.autoContinueLockedOff !== true;

  const passiveContinuousIterationReport = workflowKind === "continuous_iteration"
    && !reportStaleForCurrentContext
    && Boolean(latestReport)
    && detectPassiveMetricReport(latestReport, { mode: "continuous_iteration" }).matched;

  const completionInvalidated = existingContract?.status === "verified_done" && (
    goalChanged
    || reportPreDatesPrHead
    || prHeadChangedSinceDeploy
    || prHeadChangedSinceQa
    || prHeadChangedSinceSubmission
    || redeployedWithoutQa
    || Boolean(pr && pr.state === "OPEN" && !localOnly && (requiresDeploy || workflowKind === "code_pr" || requiresPrOpen || requiresPrMerge) && !prReadiness(pr).ready)
    || Boolean((workflowKind === "code_pr" || workflowKind === "store_submission") && !localOnly && ((requiresPrMerge && pr?.state && pr.state !== "MERGED") || (requiresPrOpen && pr?.state === "CLOSED")))
    || milestones.some((m) => m.status === "open" || m.status === "blocked_on_owner")
    || hasNewOpenOrBlocked
    || passiveContinuousIterationReport
    || (workflowKind === "ship_and_qa" && !localOnly && ((requiresDeploy && !deployedConfirmed) || !qaConfirmed))
    || (workflowKind === "store_submission" && !storeSubmissionConfirmed)
  );
  const resetDoneStatus = goalChanged || completionInvalidated || freshAmendments.length > 0;
  const boundary = goalCheckpoint([rawAnchoredGoal, ...turnsToReplay.map((t) => t.text)].join("\n"));
  const checkpoint = !goalChanged && existingContract?.checkpoint && boundary === "finish_in_scope"
    ? existingContract.checkpoint : boundary;

  return {
    threadKey: thread.key,
    title: cleanLine(thread?.title || thread?.workspace || thread.key, 120),
    repo: thread?.repo ?? activeGoal?.repo ?? pr?.repo ?? existingContract?.repo ?? null,
    prRef: pr?.ref ?? activeGoal?.prRef ?? thread?.prRefs?.[0] ?? (goalChanged ? null : (existingContract?.prRef ?? null)),
    goal: anchoredGoal,
    checkpoint,
    ...(missingOwnerGoal ? { missingOwnerGoal: true } : {}),
    ...(ownerHistoryUnverified ? { ownerHistoryUnverified: true } : {}),
    ...(ownerHistoryUnverified && Object.keys(retainedScopeHolds).length ? { retainedScopeHolds } : {}),
    ...(rawAnchoredGoal.length > 360 ? { rawGoal: rawAnchoredGoal } : {}),
    goalSource,
    goalDigest,
    scopeAmendments,
    acceptanceCriteriaExplicit: activeGoal ? activeGoal.acceptanceCriteriaExplicit === true : (!goalChanged && existingContract?.acceptanceCriteriaExplicit === true),
    acceptanceCriteria: activeAcceptance || (!goalChanged ? (existingContract?.acceptanceCriteria ?? null) : null),
    doneCriteria: cleanLine(
      activeGoal?.doneCriteria && !/^Owner evidence confirms the requested outcome/i.test(activeGoal.doneCriteria)
        ? activeGoal.doneCriteria
        : (!goalChanged ? existingContract?.doneCriteria : null)
          || (workflowKind === "ship_and_qa"
            ? `Complete implementation, CI/review, owner-approved merge, deploy, QA verification, and fix any QA bugs${featureFlagRollout ? " before asking owner to enable the feature flag globally" : ""}.`
            : workflowKind === "training_benchmark"
              ? "Complete all in-scope training runs, benchmarks, and target milestones (or surface the exact owner unlock if blocked)."
              : workflowKind === "store_submission"
                ? "Prepare required screenshots/assets, complete build/archive/upload, and drive submission through to Waiting for Review (asking owner before public store submission)."
                : workflowKind === "continuous_iteration"
                  ? "Execute the next safe iteration (draft, PR, ad variant, or experiment) and report a scorecard (tested, shipped, metric delta, next step or owner decision) rather than stopping on flat-metrics audits."
                  : "Complete all in-scope work and verification until ready for owner review/sign-off."),
      280
    ),
    workflowKind,
    stages,
    currentStage: resetDoneStatus ? stages[0] : (existingContract?.currentStage ?? stages[0]),
    goalUpdatedAt: effectiveGoalUpdatedAt,
    goalReplaced,
    lastReplacementTurnKey: replacementTurn?.turn?.key ?? (goalChanged ? null : (existingContract?.lastReplacementTurnKey ?? null)),
    milestones,
    featureFlagRollout,
    requiresPublicStoreReview,
    storeTargets,
    storeSubmittedTargets,
    testflightOnly,
    requiresShipping,
    ownerExplicitlyRequestedShipping,
    requiresPrOpen,
    requiresPrMerge,
    requiresDeploy,
    storeSubmissionConfirmed,
    storeSubmissionConfirmedScope,
    storeSubmissionPrHead,
    localOnly,
    reportOnly,
    ownerReportOnly,
    titleLockedReadOnly,
    skipTests,
    ownerStoppedContinuation,
    deployRevoked,
    deployAuthorized,
    deployApprovedAt,
    prodDeployRevoked,
    stagingOnlyNarrowed,
    prodDeployAuthorized,
    requiresProdDeploy,
    requiresStagingDeploy,
    requiresProdQa,
    requiresStagingQa,
    deployedEnv,
    deployedEnvs,
    deployedConfirmed,
    deployedPrHead,
    lastDeployMarker: currentDeployMarker,
    qaConfirmed,
    qaVerifiedEnv,
    qaVerifiedEnvs,
    qaVerifiedDeployMarker,
    qaVerifiedPrHead,
    globalRolloutConfirmed,
    lastReportDigest: currentReportDigest,
    lastReportPrHead: reportPreDatesPrHead
      ? (existingContract?.lastReportPrHead ?? prHead)
      : (prHead ?? (!goalChanged && currentReportDigest === existingContract?.lastReportDigest ? (existingContract?.lastReportPrHead ?? null) : null)),
    goalBoundaryReportDigest,
    goalBoundaryOwnerDigest,
    lastOwnerTurnKey: lastOwnerTurn?.key ?? (goalChanged ? null : (existingContract?.lastOwnerTurnKey ?? null)),
    lastOwnerTurnAtMs: lastOwnerTurn?.atMs ?? (goalChanged ? 0 : (existingContract?.lastOwnerTurnAtMs ?? 0)),
    stalePrHeadReportDigest,
    autoContinue,
    continuationCount: goalChanged ? 0 : Number(existingContract?.continuationCount ?? 0),
    continuationRound: goalChanged ? 0 : Number(existingContract?.continuationRound ?? 0),
    lastContinuationAt: goalChanged ? null : (existingContract?.lastContinuationAt ?? null),
    lastProgressDigest: goalChanged ? null : (existingContract?.lastProgressDigest ?? null),
    ownerBlockedOn: goalChanged ? null : (existingContract?.ownerBlockedOn ?? null),
    status: resetDoneStatus ? "active" : (existingContract?.status ?? "active"),
    updatedAt: new Date(now).toISOString(),
    createdAt: existingContract?.createdAt ?? new Date(now).toISOString()
  };
}

function buildGoalContinuationMessage(contract, { nextStage, openMilestones = [], reason = "", localOnlyScope = false, skipTestsScope = false, ownerName = null } = {}) {
  const owner = String(ownerName ?? contract?.ownerName ?? "").trim() || "the owner";
  const stagingOnly = Boolean(contract?.stagingOnlyNarrowed && !contract?.prodDeployAuthorized);
  const rawGoal = cleanLine(contract?.rawGoal || contract?.goal || contract?.title || "the requested goal", 1200);
  const safeGoal = stagingOnly && /\bprod(?:uction)?\b/i.test(rawGoal)
    ? `${cleanLine(contract?.title || "this change", 120)} (narrowed to STAGING ONLY — do NOT deploy to production)`
    : rawGoal;
  const stageInstructions = {
    implement_and_verify: skipTestsScope
      ? (localOnlyScope
        ? "Finish the remaining local code edits cleanly without running excluded tests (respect the owner's local-only and no-tests instructions)."
        : "Open/update the requested PR cleanly without running excluded tests (respect the owner's instruction not to run tests).")
      : (localOnlyScope
        ? "You reported a partial local code fix, but required local verification is not finished yet. Run the relevant local tests/verification to confirm the fix cleanly (do NOT push, open a PR, deploy, or upload)."
        : "You reported a partial code fix, but required verification / CI / PR readiness is not finished yet. Run the relevant tests, open/update the PR, and verify checks pass cleanly."),
    verify_local: skipTestsScope
      ? "Respect the owner's local-only and no-tests instructions (do NOT run excluded tests, push, open a PR, deploy, or upload)."
      : "You reported a local fix. Respect the owner's local-only scope (do not push, open a PR, deploy, or upload) and run the relevant local tests/verification to confirm the fix cleanly.",
    deploy: stagingOnly
      ? "The merged change is approved for STAGING ONLY (do NOT deploy to production). Complete the staging deployment and confirm the new staging build is live before stopping."
      : "The merged change still needs to be deployed per the authorized goal. Complete the deployment step and confirm the new build/version is live before stopping.",
    qa: stagingOnly
      ? "Staging deployment is live, but staging QA verification has not been completed yet. Run end-to-end QA against staging ONLY (do NOT deploy to production) and report exact pass/fail evidence."
      : "Deployment is live, but QA verification has not been completed yet. Run end-to-end QA against the deployed build and report exact pass/fail evidence.",
    fix_qa_bugs: "QA uncovered bugs or failures. Diagnose and fix those bugs, re-verify, and re-run QA until everything passes cleanly.",
    train_and_eval: "The previous sub-step finished, but the overall training/benchmark goal is still incomplete.",
    verify_benchmarks: "Verify all remaining in-scope benchmarks and gates end to end.",
    audit_baseline: "Complete the baseline audit and immediately execute the next safe iteration (draft, PR, ad variant, or experiment) without crossing approval gates.",
    execute_iteration: `Reporting flat or unchanged metrics is not completion for a continuous-iteration goal. Execute the next highest-leverage safe iteration (draft, PR, ad variant, or experiment) without crossing approval gates, and return a concrete scorecard: (1) Tested, (2) Shipped, (3) Metric delta (up/down), (4) Next iteration or exact decision for ${owner}.`,
    report_scorecard: `Return a concrete iteration scorecard: (1) Tested, (2) Shipped, (3) Metric delta (up/down), (4) Next iteration or exact decision for ${owner}.`,
    prepare_assets_and_screenshots: localOnlyScope
      ? "Required screenshots, demo recordings, or listing assets for this goal are still incomplete. Capture and verify the missing assets locally before stopping (do NOT upload, push, open a PR, or submit)."
      : "Required screenshots, demo recordings, or listing assets for this submission are still incomplete. Capture, verify, and upload the missing assets before stopping.",
    build_and_upload: localOnlyScope
      ? "The local build/archive step was skipped or incomplete. Complete and verify the build locally before stopping (do NOT upload, push, open a PR, or submit)."
      : "The archive, signing, or build upload step was skipped or incomplete. Complete the build and upload so the submission package is verified ready for review.",
    remaining_milestones: "The previous sub-step finished, but in-scope milestones are still open.",
    execute_goal: "The previous sub-step finished, but the overall in-scope goal is not yet verified complete."
  };
  const stageLine = stageInstructions[nextStage] ?? (reason || stageInstructions.execute_goal);
  const localScopeClause = localOnlyScope && !["verify_local", "implement_and_verify", "prepare_assets_and_screenshots", "build_and_upload"].includes(nextStage)
    ? " Respect the owner's local-only scope (do not push, open a PR, deploy, or upload)."
    : "";
  const milestoneLine = openMilestones.length
    ? ` Remaining open milestones: ${openMilestones.slice(0, 4).map((m) => m.label).join(", ")}.`
    : "";
  const acceptanceText = contract.acceptanceCriteriaExplicit && contract.acceptanceCriteria
    ? ` Owner acceptance criteria (apply current scope restrictions first): ${cleanLine(contract.acceptanceCriteria, 600)}.`
    : "";
  const amendments = (contract.scopeAmendments ?? []).map(turn => turn.text).join(" ");
  const amendmentText = amendments ? ` Owner corrections, in order (latest takes precedence): ${amendments}` : "";
  return `${SUPERVISOR_PREFIX} Goal completion check for "${safeGoal}": ${stageLine}${localScopeClause}${milestoneLine}${acceptanceText}${amendmentText} Keep progressing every safe in-scope step until the full goal is done (never merge PRs, trigger unapproved production deploys/global feature flags, send external messages, or bypass auth/IAM without explicit owner approval). If a genuine human/owner step or ambiguity blocks progress, reply with \`Blocked on: <exact minimal owner step>\` so OpenAGI alerts the owner immediately.`;
}

/**
 * Deterministic Goal-Completion Verification Gate.
 * Checks whether an idle session actually accomplished its full Goal Contract,
 * needs to keep driving to the next stage/milestone, reached a Hard Red Line
 * owner gate (merge / global feature flag), or is genuinely blocked on the owner.
 */
export function inspectPrVerificationStatus(pr) {
  const ciState = String(pr?.ci?.state ?? "").toUpperCase();
  const ciFailingNames = Array.isArray(pr?.ci?.failing) ? pr.ci.failing.filter(Boolean) : [];
  const ciFailing = Boolean(
    pr?.ci
    && (
      ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(ciState)
      || ciFailingNames.length > 0
    )
  );
  const ciPending = Boolean(
    pr?.ci && ["PENDING", "IN_PROGRESS", "QUEUED", "EXPECTED"].includes(ciState)
  );
  const gates = Array.isArray(pr?.gates) ? pr.gates : [];
  const gateFailedOrMissing = [];
  const gatePendingOrUnread = [];
  for (const gate of gates) {
    if (!gate) continue;
    const label = String(gate.label || gate.name || "required check");
    const st = gate.state ? String(gate.state).toUpperCase() : null;
    if (st === "SUCCESS") continue;
    if (!st) {
      if (gate.unread) gatePendingOrUnread.push(`${label} unread`);
      else gateFailedOrMissing.push(`${label} missing`);
    } else if (["PENDING", "IN_PROGRESS", "QUEUED", "EXPECTED"].includes(st)) {
      gatePendingOrUnread.push(`${label} running`);
    } else {
      gateFailedOrMissing.push(`${label} ${st.toLowerCase()}`);
    }
  }
  const failing = ciFailing || gateFailedOrMissing.length > 0;
  const pending = !failing && (ciPending || gatePendingOrUnread.length > 0);
  const failureLabels = [...new Set([...gateFailedOrMissing, ...ciFailingNames])];
  const pendingLabels = [...new Set(gatePendingOrUnread)];
  return { failing, pending, failureLabels, pendingLabels };
}

export function hasOutstandingGoalScope(contract, thread, { pr = null, activeGoal = null } = {}) {
  const effectiveText = String(thread?.lastAgentFull || thread?.lastAgentTail || thread?.lastAgentText || "").trim();
  const openMilestones = (contract?.milestones ?? []).filter((m) => m?.status === "open");
  if (openMilestones.length > 0) return true;
  const localOnlyScope = Boolean(contract?.localOnly);
  const prVerif = inspectPrVerificationStatus(pr);
  const linkedPrNotReady = Boolean(
    !localOnlyScope
    && (
      (pr && pr.state === "OPEN" && !prReadiness(pr).ready)
      || prVerif.failing
      || prVerif.pending
      || (contract?.workflowKind === "code_pr" && !pr && Boolean(contract?.prRef || thread?.prRefs?.length))
      || ((contract?.workflowKind === "code_pr" || contract?.workflowKind === "store_submission" || contract?.workflowKind === "ship_and_qa") && Boolean(contract?.requiresPrMerge) && pr?.state && pr.state !== "MERGED")
      || ((contract?.workflowKind === "code_pr" || contract?.workflowKind === "store_submission" || contract?.workflowKind === "ship_and_qa") && Boolean(contract?.requiresPrOpen) && pr?.state === "CLOSED")
      || (contract?.workflowKind === "store_submission" && Boolean(contract?.requiresPrOpen || contract?.requiresPrMerge) && !pr && !PR_MERGED_TEXT_RE.test(effectiveText))
      || (contract?.workflowKind === "ship_and_qa" && Boolean(contract?.requiresPrOpen || (contract?.requiresPrMerge && /\b(?:pr\b|pull\s+request)\b/i.test(String(contract?.rawGoal || contract?.goal || "")))) && !pr && !PR_MERGED_TEXT_RE.test(effectiveText))
    )
  );
  const scopeDeployNotStarted = Boolean(effectiveText) && rollbackImpactFor(
    detectNotStartedEnvsIn(effectiveText, DEPLOY_NOT_STARTED_RE),
    {
      requiresProdDeploy: Boolean(contract?.requiresProdDeploy),
      requiresStagingDeploy: Boolean(contract?.requiresStagingDeploy),
      requiresProdQa: Boolean(contract?.requiresProdQa),
      requiresStagingQa: Boolean(contract?.requiresStagingQa)
    }
  ).targetDeploy;
  const scopeQaNotStarted = Boolean(effectiveText) && rollbackImpactFor(
    detectNotStartedEnvsIn(effectiveText, QA_NOT_STARTED_RE),
    {
      requiresProdDeploy: Boolean(contract?.requiresProdDeploy),
      requiresStagingDeploy: Boolean(contract?.requiresStagingDeploy),
      requiresProdQa: Boolean(contract?.requiresProdQa),
      requiresStagingQa: Boolean(contract?.requiresStagingQa)
    }
  ).targetQa;
  const hasPendingMandatoryStage = (contract?.workflowKind === "ship_and_qa" && !localOnlyScope && !(contract?.deployedConfirmed && contract?.qaConfirmed))
    || (contract?.workflowKind === "store_submission" && !contract?.storeSubmissionConfirmed)
    || (contract?.workflowKind === "continuous_iteration" && Boolean(effectiveText) && detectPassiveMetricReport(effectiveText, { mode: "continuous_iteration" }).matched)
    || linkedPrNotReady
    || (Boolean(effectiveText) && hasUnresolvedTestFailuresIn(effectiveText))
    || scopeDeployNotStarted
    || scopeQaNotStarted;
  if (hasPendingMandatoryStage) return true;
  const relevantScopeText = stripIrrelevantEnvStatusClauses(effectiveText, {
    requiresProdDeploy: Boolean(contract?.requiresProdDeploy),
    requiresStagingDeploy: Boolean(contract?.requiresStagingDeploy),
    requiresProdQa: Boolean(contract?.requiresProdQa),
    requiresStagingQa: Boolean(contract?.requiresStagingQa)
  });
  const proseHasUnfinishedWork = Boolean(relevantScopeText) && (
    analyzePassFractions(relevantScopeText).hasPartial
    || OPEN_MILESTONE_SIGNAL_RE.test(relevantScopeText)
    || hasUnfinishedProseStatus(relevantScopeText)
    || hasAffirmativeSentenceMatch(relevantScopeText, GENERIC_BLOCKED_RE, OWNER_BLOCKER_NEGATED_PREFIX_RE)
  );
  if (proseHasUnfinishedWork) return true;
  // Honor persisted verified_done when no open milestones, mandatory stages,
  // or unfinished prose remain to invalidate completion.
  if (contract?.status === "verified_done") return false;
  if (contract?.workflowKind === "training_benchmark") return true;
  const goalScopeText = [
    contract?.rawGoal || contract?.goal || "",
    contract?.acceptanceCriteria || "",
    activeGoal?.goal || "",
    activeGoal?.doneCriteria || "",
    formatAcceptanceCriteria(activeGoal)
  ].filter(Boolean).join("\n");
  if (
    MULTI_STEP_GOAL_RE.test(goalScopeText)
    || findAllUnapprovedRedLineActions(goalScopeText, { allowProdDeploy: Boolean(contract?.prodDeployAuthorized) }).length > 0
  ) {
    return true;
  }
  if (
    effectiveText
    && contract?.workflowKind === "code_pr"
    && CODE_FIX_SUBSTEP_RE.test(effectiveText)
    && (localOnlyScope || !pr || pr.state !== "MERGED")
  ) {
    return true;
  }
  return false;
}

const ACCEPTANCE_FILLER = new Set(["acceptance", "actual", "after", "before", "complete", "confirm", "done", "each", "evidence", "must", "only", "passed", "passes", "report", "required", "show", "that", "their", "then", "when", "with", "working", "verify", "verified"]);
const ACCEPTANCE_SHORT_FILLER = new Set(["a", "an", "and", "are", "as", "at", "be", "by", "can", "did", "for", "has", "in", "is", "it", "no", "not", "of", "on", "or", "our", "out", "run", "see", "the", "to", "was", "we", "you"]);
const ACCEPTANCE_RESULT_RE = /\b(?:verified|validated|confirmed|passed|passing|observed|measured|recorded|returned|responded|delivered|received|installed|deployed|submitted|published|working|succeeded|correctly|matches|status\s+2\d{2}|http\s+2\d{2})\b/i;
const ACCEPTANCE_NEGATIVE_RE = /\b(?:not|never|fail(?:ed|ing|s)?|pending|unable|untested|unknown|skipped|didn['’]t|couldn['’]t|wasn['’]t|would|will|should|to be)\b/i;

function reportSupportsExplicitAcceptance(criteria, report) {
  const tokens = text => [...new Set((String(text).toLowerCase().match(/[a-z0-9_-]+/g) ?? [])
    .filter(word => (word.length >= 2 && /[a-z]/.test(word) || /\d/.test(word)) && !ACCEPTANCE_SHORT_FILLER.has(word) && !ACCEPTANCE_FILLER.has(word)))];
  const results = String(report).split(/\r?\n|(?<=[.!?])\s+|;\s*/)
    .filter(line => ACCEPTANCE_RESULT_RE.test(line) && !ACCEPTANCE_NEGATIVE_RE.test(line))
    .map(line => ({ words: new Set(tokens(line)), absence: /\b(?:no|none|zero|without|0)\b/i.test(line) }));
  return String(criteria).split(/\r?\n|(?<=[.!?])\s+|;\s*|\s+and\s+(?:verify|confirm|show|demonstrate)\s+/i)
    .filter(line => line.trim() && !/^(?:do not|don['’]t|never)\s+|^no\s+(?:deploy(?:ment)?|tests?|push|publish|send)[.!?]*$|^(?:report|read[- ]only|local|staging)\s+only[.!?]*$/i.test(line.trim()))
    .every(line => {
      const expected = tokens(line);
      const requiresAbsence = /\b(?:no|none|zero|without|0)\b/i.test(line);
      return expected.length > 0 && results.some(({ words, absence }) => {
        const matched = expected.filter(word => words.has(word)).length;
        return matched >= Math.min(expected.length, Math.max(2, Math.ceil(expected.length * 0.6)))
          && (!requiresAbsence || absence)
          && expected.filter(word => /\d/.test(word)).every(word => words.has(word));
      });
    });
}

export function evaluateGoalCompletion(contract, thread, options = {}) {
  const verdict = evaluateWorkflowCompletion(contract, thread, options);
  if (verdict.verdict === "verified_done" && requiresRecordingProof(
    [contract.rawGoal || contract.goal, contract.acceptanceCriteria, contract.doneCriteria].join("\n")
  )) {
    return {
      verdict: "blocked_on_owner", ownerBlocker: true, currentStage: "verify_recording",
      blockedReason: "Check the actual recording against the requested scenes and narration before confirming completion. Do not submit again.",
      reason: "A status report or submission receipt cannot verify the recorded content."
    };
  }
  if (verdict.verdict !== "verified_done" || contract.status === "verified_done" || !contract.acceptanceCriteriaExplicit
    || !contract.acceptanceCriteria) return verdict;
  const report = String(thread.lastAgentFull || thread.lastAgentTail || thread.lastAgentText || "").trim();
  const reportDigest = reportDigestFor(thread, report);
  if (contract.goalBoundaryReportDigest !== reportDigest && reportSupportsExplicitAcceptance(contract.acceptanceCriteria, report)) return verdict;
  return {
    verdict: "waiting",
    currentStage: contract.currentStage,
    openMilestones: [],
    reason: "Workflow finished, but the current owner acceptance criteria still need concrete evidence."
  };
}

function evaluateWorkflowCompletion(
  contract,
  thread,
  { pr = null, prUnreadable = false, classified = null, diagnosis = null, now = Date.now(), maxContinuations = DEFAULT_MAX_GOAL_CONTINUATIONS } = {}
) {
  if (!contract || !thread) return { verdict: "waiting", reason: "missing contract or thread" };
  if (thread.archived || thread.excluded || deliberateStop(thread) || !contract.autoContinue || contract.ownerStoppedContinuation) {
    return { verdict: "waiting", scopeRestricted: true, reason: "session not eligible for auto-continuation" };
  }
  const status = String(thread.agentStatus ?? "").toLowerCase();
  if (status === "running" || status === "waiting") {
    return { verdict: "waiting", reason: `session is ${status}` };
  }

  const latestText = String(thread.lastAgentFull || thread.lastAgentTail || thread.lastAgentText || "").trim();
  if (!latestText) return { verdict: "waiting", reason: "no agent reply yet" };

  const currentReportDigest = reportDigestFor(thread, latestText);
  const reportPreDatesGoalEdit = Boolean(
    contract.goalBoundaryReportDigest && currentReportDigest === contract.goalBoundaryReportDigest
  );
  const evalBindToPrHead = contract.requiresDeploy !== false
    || contract.workflowKind === "code_pr"
    || contract.workflowKind === "store_submission"
    || Boolean(contract.requiresPrOpen)
    || Boolean(contract.requiresPrMerge);
  const reportStaleForPrHead = Boolean(
    evalBindToPrHead
    && (
      (contract.stalePrHeadReportDigest && currentReportDigest === contract.stalePrHeadReportDigest)
      || (pr?.headOid && contract.qaVerifiedPrHead && pr.headOid !== contract.qaVerifiedPrHead && currentReportDigest === contract.lastReportDigest)
    )
  );
  const reportStaleForCurrentContext = reportPreDatesGoalEdit || reportStaleForPrHead;
  const effectiveText = reportStaleForCurrentContext ? "" : latestText;

  const openMilestones = (contract.milestones ?? []).filter((m) => m.status === "open");
  const blockedMilestones = (contract.milestones ?? []).filter((m) => m.status === "blocked_on_owner");
  const hasOwnerUnlockBlocker = diagnosis?.kind === "owner-wall"
    || blockedMilestones.length > 0
    || (Boolean(effectiveText) && hasAffirmativeOwnerBlocker(effectiveText));

  // 1. Confused / frustrated / explicit owner-only unlock blocker -> alert owner immediately!
  if (hasOwnerUnlockBlocker) {
    const matchedLine = effectiveText
      .split(/\r?\n|(?<=[.!?])\s+/)
      .map((s) => cleanLine(stripMarkdown(s), 200))
      .find((s) => hasAffirmativeOwnerBlocker(s));
    const matchedBlockedMilestone = (matchedLine
      ? blockedMilestones.find((m) => {
          const lbl = String(m.label ?? "").trim().toLowerCase();
          const det = String(m.detail ?? "").trim().toLowerCase();
          const ml = matchedLine.toLowerCase();
          return (lbl && ml.includes(lbl)) || (det && ml.includes(det.slice(0, 48)));
        })
      : null) ?? blockedMilestones[0] ?? null;
    const matchLine = matchedLine
      || diagnosis?.summary
      || matchedBlockedMilestone?.detail
      || "Requires owner action to unblock goal.";
    return {
      verdict: "blocked_on_owner",
      currentStage: contract.currentStage,
      openMilestones,
      blockedReason: matchLine,
      ...(matchedBlockedMilestone?.id ? { blockedMilestoneId: matchedBlockedMilestone.id } : {}),
      ...(matchedBlockedMilestone?.label ? { blockedMilestoneLabel: matchedBlockedMilestone.label } : {}),
      reason: "goal is blocked on a genuine owner-only unlock step",
      ownerBlocker: true
    };
  }

  if (effectiveText && CONFUSED_OR_FRUSTRATED_RE.test(effectiveText)) {
    return {
      verdict: "blocked_on_owner",
      currentStage: contract.currentStage,
      openMilestones,
      blockedReason: cleanLine(stripMarkdown(effectiveText.slice(-260)), 200),
      reason: "agent requested owner clarification / direction",
      ownerBlocker: true
    };
  }

  const rawOwnerMsg = !isServiceTurn(thread?.lastUserText)
    ? String(thread?.lastUserText ?? "")
    : "";
  const currentOwnerDigest = shortHash(JSON.stringify({ at: thread?.lastUserAt ?? null, text: rawOwnerMsg }));
  const ownerMsgPreDatesGoalEdit = Boolean(
    contract.goalBoundaryOwnerDigest && currentOwnerDigest === contract.goalBoundaryOwnerDigest
  );
  const latestOwnerMsg = ownerMsgPreDatesGoalEdit ? "" : rawOwnerMsg;
  if (hasOwnerStopRestriction(latestOwnerMsg)) {
    return { verdict: "waiting", scopeRestricted: true, reason: "owner restricted automatic continuation" };
  }
  if (effectiveText && isWaitingOnPeerAgent(effectiveText)) {
    return {
      verdict: "waiting",
      peerWait: true,
      currentStage: contract.currentStage,
      openMilestones,
      reason: "session is waiting on another agent to report back"
    };
  }
  const conditionalLocalHoldNow = hasConditionalActionHold(latestOwnerMsg, CONDITIONAL_LOCAL_PUSH_RE);
  const liftedLocalNow = hasAffirmativeLiftMatch(latestOwnerMsg, LIFT_LOCAL_ONLY_RE) && !LOCAL_ONLY_OWNER_SCOPE_RE.test(latestOwnerMsg) && !conditionalLocalHoldNow;
  const localOnlyScope = liftedLocalNow
    ? false
    : Boolean(
      contract.localOnly
      || LOCAL_ONLY_OWNER_SCOPE_RE.test(latestOwnerMsg)
      || conditionalLocalHoldNow
      || (contract.localOnly === undefined && (LOCAL_ONLY_OWNER_SCOPE_RE.test(`${contract.goal ?? ""}\n${contract.doneCriteria ?? ""}\n${contract.acceptanceCriteria ?? ""}`) || hasConditionalActionHold(`${contract.goal ?? ""}\n${contract.doneCriteria ?? ""}\n${contract.acceptanceCriteria ?? ""}`, CONDITIONAL_LOCAL_PUSH_RE)))
    );
  const conditionalReportHoldNow = hasConditionalActionHold(latestOwnerMsg, CONDITIONAL_CODE_EDIT_RE);
  const liftedReportOnlyNow = hasAffirmativeLiftMatch(latestOwnerMsg, LIFT_REPORT_ONLY_RE) && !REPORT_ONLY_OWNER_SCOPE_RE.test(latestOwnerMsg) && !conditionalReportHoldNow;
  const reportOnlyScope = liftedReportOnlyNow
    ? false
    : Boolean(
      contract.reportOnly
      || REPORT_ONLY_OWNER_SCOPE_RE.test(latestOwnerMsg)
      || conditionalReportHoldNow
      || (contract.reportOnly === undefined && (REPORT_ONLY_OWNER_SCOPE_RE.test(`${contract.goal ?? ""}\n${contract.doneCriteria ?? ""}\n${contract.acceptanceCriteria ?? ""}`) || hasConditionalActionHold(`${contract.goal ?? ""}\n${contract.doneCriteria ?? ""}\n${contract.acceptanceCriteria ?? ""}`, CONDITIONAL_CODE_EDIT_RE)))
    );
  const globalRolloutMilestones = openMilestones.filter((m) => m.approvalFlags?.globalRollout || GLOBAL_ROLLOUT_MILESTONE_RE.test(`${m.label ?? ""} ${m.detail ?? ""}`));
  const nonGlobalOpenMilestones = openMilestones.filter((m) => !(m.approvalFlags?.globalRollout || GLOBAL_ROLLOUT_MILESTONE_RE.test(`${m.label ?? ""} ${m.detail ?? ""}`)));
  const permittedOpenMilestones = localOnlyScope
    ? nonGlobalOpenMilestones.filter((m) => !LOCAL_ONLY_DISALLOWED_MILESTONE_RE.test(`${m.label ?? ""} ${m.detail ?? ""}`))
    : nonGlobalOpenMilestones;
  const relevantEvalText = stripIrrelevantEnvStatusClauses(effectiveText, {
    requiresProdDeploy: Boolean(contract.requiresProdDeploy),
    requiresStagingDeploy: Boolean(contract.requiresStagingDeploy),
    requiresProdQa: Boolean(contract.requiresProdQa),
    requiresStagingQa: Boolean(contract.requiresStagingQa)
  });
  const proseHasUnfinishedWork = Boolean(relevantEvalText) && (
    analyzePassFractions(relevantEvalText).hasPartial
    || OPEN_MILESTONE_SIGNAL_RE.test(relevantEvalText)
    || hasUnfinishedProseStatus(relevantEvalText)
    || GENERIC_BLOCKED_RE.test(relevantEvalText)
  );
  const passiveContinuousIteration = contract.workflowKind === "continuous_iteration" && Boolean(effectiveText)
    ? detectPassiveMetricReport(effectiveText, { mode: "continuous_iteration" })
    : { matched: false, reason: null };
  const goalIncomplete = Boolean(passiveContinuousIteration.matched);
  if (goalIncomplete) {
    if (reportOnlyScope) {
      return {
        verdict: "waiting",
        scopeRestricted: true,
        goalIncomplete: true,
        currentStage: "execute_iteration",
        openMilestones,
        reason: "continuous-iteration follow-up held under owner's report-only scope"
      };
    }
    return {
      ...makeContinuationOrEscalate(contract, {
        currentStage: contract.currentStage || "audit_baseline",
        nextStage: "execute_iteration",
        openMilestones: permittedOpenMilestones,
        maxContinuations,
        localOnlyScope,
        reportOnlyScope,
        prMerged: pr?.state === "MERGED",
        prState: pr?.state ?? null,
        latestText: effectiveText,
        reason: passiveContinuousIteration.reason || "passive flat-metrics report without an iteration artifact"
      }),
      goalIncomplete: true
    };
  }

  // 2. Workflow-stage verification for `store_submission` pipelines
  //    (Screenshots/Assets -> Build & Upload -> Owner Submit Gate -> Waiting for Review).
  const evalStoreTargets = Array.isArray(contract.storeTargets) && contract.storeTargets.length > 0
    ? contract.storeTargets
    : extractRequestedStoreTargets(`${contract.goal ?? ""} ${contract.doneCriteria ?? ""}`);
  const evalPublicStoreCheck = Boolean(effectiveText)
    && !SUBMISSION_PREP_INCOMPLETE_RE.test(effectiveText)
    && !SUBMISSION_UNSUBMITTED_RE.test(effectiveText)
    && !SUBMISSION_AWAITS_OWNER_SIGNOFF_RE.test(effectiveText)
    ? detectPublicStoreSubmittedTargets(effectiveText, { requiredTargets: evalStoreTargets })
    : { submitted: false, targets: [] };
  const effectiveSubmittedStoreTargets = new Set([
    ...(Array.isArray(contract.storeSubmittedTargets) ? contract.storeSubmittedTargets : []),
    ...evalPublicStoreCheck.targets
  ]);
  const publicStoreSatisfiedForEval = evalStoreTargets.length > 0
    ? evalStoreTargets.every((t) => effectiveSubmittedStoreTargets.has(t))
    : (evalPublicStoreCheck.submitted || effectiveSubmittedStoreTargets.size > 0);
  const storeSubmissionSatisfied = contract.workflowKind !== "store_submission"
    || Boolean(contract.storeSubmissionConfirmed)
    || (Boolean(effectiveText)
      && !SUBMISSION_PREP_INCOMPLETE_RE.test(effectiveText)
      && !SUBMISSION_UNSUBMITTED_RE.test(effectiveText)
      && !SUBMISSION_AWAITS_OWNER_SIGNOFF_RE.test(effectiveText)
      && !TESTFLIGHT_UPLOAD_INVALID_RE.test(effectiveText)
      && (
        publicStoreSatisfiedForEval
        || (
          !Boolean(contract.requiresPublicStoreReview || (!contract.testflightOnly && PUBLIC_STORE_INTENT_RE.test(`${contract.goal ?? ""} ${contract.doneCriteria ?? ""}`)))
          && hasAffirmativeSentenceMatch(effectiveText, TESTFLIGHT_UPLOAD_VALID_RE)
        )
      ));
  if (contract.workflowKind === "store_submission" && effectiveText) {
    const publicStoreSubmitted = publicStoreSatisfiedForEval;
    const testflightInvalid = TESTFLIGHT_UPLOAD_INVALID_RE.test(effectiveText);
    const testflightValid = !testflightInvalid && hasAffirmativeSentenceMatch(effectiveText, TESTFLIGHT_UPLOAD_VALID_RE);
    const prepIncomplete = SUBMISSION_PREP_INCOMPLETE_RE.test(effectiveText) || testflightInvalid;
    const unsubmitted = SUBMISSION_UNSUBMITTED_RE.test(effectiveText);
    const incompleteSubmission = prepIncomplete || unsubmitted;
    const readyToSubmit = SUBMISSION_READY_TO_SUBMIT_RE.test(effectiveText);
    const awaitsOwnerSignoff = SUBMISSION_AWAITS_OWNER_SIGNOFF_RE.test(effectiveText);
    const wantsPublicReview = Boolean(
      contract.requiresPublicStoreReview
      || (!contract.testflightOnly && PUBLIC_STORE_INTENT_RE.test(`${contract.goal ?? ""} ${contract.doneCriteria ?? ""}`))
    );
    const shippingAlsoRequired = Boolean(contract.requiresShipping && !localOnlyScope);

    const persistedPublicSubmission = Boolean(
      contract.storeSubmissionConfirmed
      && (contract.storeSubmissionConfirmedScope === "public" || (!contract.storeSubmissionConfirmedScope && wantsPublicReview))
    );
    const persistedInternalSubmission = Boolean(contract.storeSubmissionConfirmed && !wantsPublicReview);

    const hasUnresolvedTestsInStore = !reportStaleForCurrentContext && Boolean(effectiveText) && hasUnresolvedTestFailuresIn(effectiveText);
    const storePrVerif = inspectPrVerificationStatus(pr);
    const storePrCiFailing = storePrVerif.failing;
    const storePrCiPending = storePrVerif.pending;
    const storeGoalScopeText = String(contract.rawGoal || contract.goal || "");
    const storeRequiresOpen = Boolean(
      !localOnlyScope
      && (contract.requiresPrOpen ?? hasAffirmativeSentenceMatch(storeGoalScopeText, PR_OPEN_INTENT_RE, WORKFLOW_PROHIBITED_PREFIX_RE))
    );
    const storeRequiresMerge = Boolean(
      !localOnlyScope
      && (contract.requiresPrMerge ?? hasAffirmativeSentenceMatch(storeGoalScopeText, PR_MERGE_INTENT_RE, PR_MERGE_PROHIBITED_PREFIX_RE))
    );
    const storePrReadiness = pr?.state === "OPEN" ? prReadiness(pr) : null;
    const storePrClosedWithoutMerge = Boolean(
      !localOnlyScope && pr?.state === "CLOSED" && (storeRequiresOpen || storeRequiresMerge)
    );
    const storePrOpenAwaitingMerge = Boolean(
      storeRequiresMerge
      && pr?.state === "OPEN"
      && !prUnreadable
      && !storePrCiFailing
      && !storePrCiPending
      && Boolean(storePrReadiness?.ready || storePrReadiness?.onlyHumanLeft)
    );
    const storePrMissingRequestedPr = Boolean(
      !localOnlyScope
      && !pr
      && !prUnreadable
      && (
        (storeRequiresMerge && !PR_MERGED_TEXT_RE.test(effectiveText))
        || (storeRequiresOpen && !(thread?.prRefs?.length || contract.prRef || /\b(?:pr\s*#\d+|pull\/\d+|opened\s+(?:a\s+|the\s+)?pr\b)/i.test(effectiveText)))
      )
    );
    const storePrOpenOnlyHumanReview = Boolean(
      !localOnlyScope && !storeRequiresMerge && pr?.state === "OPEN" && !prUnreadable && !storePrCiFailing && !storePrCiPending && Boolean(storePrReadiness?.onlyHumanLeft)
    );
    const storePrOpenNotReady = Boolean(
      !localOnlyScope && pr?.state === "OPEN" && !storePrReadiness?.ready && !storePrOpenAwaitingMerge && !storePrOpenOnlyHumanReview
    );
    const storeLinkedPrNotReady = Boolean(
      !localOnlyScope
      && (
        storePrOpenNotReady
        || storePrOpenOnlyHumanReview
        || prUnreadable
        || storePrCiFailing
        || storePrCiPending
        || storePrClosedWithoutMerge
        || storePrOpenAwaitingMerge
        || storePrMissingRequestedPr
      )
    );
    if (!shippingAlsoRequired && (publicStoreSubmitted || persistedPublicSubmission) && !incompleteSubmission && !awaitsOwnerSignoff && openMilestones.length === 0 && !proseHasUnfinishedWork && !hasUnresolvedTestsInStore && !storeLinkedPrNotReady) {
      return {
        verdict: "verified_done",
        currentStage: "waiting_for_review",
        openMilestones: [],
        reason: "submission is uploaded and waiting for store review"
      };
    }

    if (!shippingAlsoRequired && !wantsPublicReview && (testflightValid || persistedInternalSubmission) && !incompleteSubmission && !awaitsOwnerSignoff && openMilestones.length === 0 && !proseHasUnfinishedWork && !hasUnresolvedTestsInStore && !storeLinkedPrNotReady) {
      return {
        verdict: "verified_done",
        currentStage: "waiting_for_review",
        openMilestones: [],
        reason: "TestFlight build is uploaded and verified ready for testing"
      };
    }

    const storeSubmittedButCiBlocked = !shippingAlsoRequired
      && !incompleteSubmission
      && !localOnlyScope
      && (
        publicStoreSubmitted
        || persistedPublicSubmission
        || (!wantsPublicReview && (testflightValid || persistedInternalSubmission))
      );
    if (storeSubmittedButCiBlocked && storePrCiFailing) {
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "implement_and_verify",
          openMilestones,
          reason: "linked CI fix held under owner's read-only / report-only scope"
        };
      }
      const ciFailNames = storePrVerif.failureLabels.length > 0
        ? ` (${storePrVerif.failureLabels.slice(0, 4).join(", ")})`
        : "";
      return makeContinuationOrEscalate(contract, {
        currentStage: "implement_and_verify",
        nextStage: "implement_and_verify",
        openMilestones: openMilestones.filter((m) => Boolean(m.verificationFailure)),
        maxContinuations,
        localOnlyScope,
        reportOnlyScope,
        reason: `linked PR required checks/CI are unsatisfied${ciFailNames} and must pass before completing store submission`
      });
    }
    if (storeSubmittedButCiBlocked && storePrCiPending) {
      return {
        verdict: "waiting",
        currentStage: "implement_and_verify",
        openMilestones,
        reason: "linked PR required checks/CI are still running before verifying store submission completion"
      };
    }
    if (storeSubmittedButCiBlocked && storePrClosedWithoutMerge) {
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "implement_and_verify",
          openMilestones,
          reason: "closed PR follow-up held under owner's read-only / report-only scope"
        };
      }
      return makeContinuationOrEscalate(contract, {
        currentStage: "implement_and_verify",
        nextStage: "implement_and_verify",
        openMilestones: permittedOpenMilestones,
        maxContinuations,
        localOnlyScope,
        reportOnlyScope,
        reason: `${pr.ref ?? "linked PR"} was closed before landing; reopen or open a replacement PR and verify CI before completing store submission`
      });
    }
    if (storeSubmittedButCiBlocked && storePrOpenAwaitingMerge) {
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "owner_merge",
          openMilestones,
          reason: "PR merge gate held under owner's read-only / report-only scope"
        };
      }
      return {
        verdict: "awaiting_owner_gate",
        currentStage: "owner_merge",
        ownerGate: "pr_merge",
        openMilestones,
        blockedReason: `${pr.ref} is open and ready. Merge PR to complete "${cleanLine(contract.title, 60)}"?`,
        reason: "PR is ready for owner merge before completing store submission goal",
        ownerBlocker: true
      };
    }
    if (storeSubmittedButCiBlocked && prUnreadable) {
      return {
        verdict: "waiting",
        currentStage: "implement_and_verify",
        openMilestones,
        reason: "linked PR status is temporarily unread; waiting before verifying store submission completion"
      };
    }
    if (storeSubmittedButCiBlocked && storePrOpenOnlyHumanReview) {
      return {
        verdict: "waiting",
        currentStage: "owner_merge",
        openMilestones,
        reason: `${pr.ref ?? "linked PR"} is awaiting owner review before verifying store submission completion`
      };
    }
    if (storeSubmittedButCiBlocked && (storePrMissingRequestedPr || storePrOpenNotReady)) {
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "implement_and_verify",
          openMilestones,
          reason: "PR readiness follow-up held under owner's read-only / report-only scope"
        };
      }
      return makeContinuationOrEscalate(contract, {
        currentStage: "implement_and_verify",
        nextStage: "implement_and_verify",
        openMilestones: permittedOpenMilestones,
        maxContinuations,
        localOnlyScope,
        reportOnlyScope,
        reason: storePrMissingRequestedPr
          ? "requested PR has not been opened and verified yet before completing store submission"
          : `${pr?.ref ?? "linked PR"} still has open readiness blockers (${(storePrReadiness?.blockers ?? []).slice(0, 3).join(", ") || "checks/reviews"}) before completing store submission`
      });
    }

    if (prepIncomplete) {
      const nextStage = /\b(?:screenshots?|recordings?|demo\s+videos?|listings?|metadata|assets?)\b/i.test(effectiveText)
        ? "prepare_assets_and_screenshots"
        : "build_and_upload";
      if (reportOnlyScope || (localOnlyScope && nextStage === "build_and_upload")) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: nextStage,
          openMilestones,
          reason: "submission continuation held under owner scope restriction"
        };
      }
      return makeContinuationOrEscalate(contract, {
        currentStage: nextStage,
        nextStage,
        openMilestones: permittedOpenMilestones,
        maxContinuations,
        localOnlyScope,
        reason: nextStage === "prepare_assets_and_screenshots"
          ? "submission screenshots/assets are still missing or unsubmitted"
          : "archive/signing/upload job was skipped or build is not yet uploaded"
      });
    }

    const submitOpenMilestones = openMilestones.filter((m) => m.approvalFlags?.storeSubmit || STORE_SUBMIT_MILESTONE_RE.test(`${m.label ?? ""} ${m.detail ?? ""}`));
    const nonSubmitOpenMilestones = openMilestones.filter((m) => !submitOpenMilestones.includes(m));
    if (wantsPublicReview && !storeSubmissionSatisfied && (readyToSubmit || testflightValid || submitOpenMilestones.length > 0) && nonSubmitOpenMilestones.length === 0) {
      if (!localOnlyScope && (hasUnresolvedTestsInStore || storePrCiFailing)) {
        if (reportOnlyScope) {
          return {
            verdict: "waiting",
            scopeRestricted: true,
            currentStage: "implement_and_verify",
            openMilestones,
            reason: "pre-submission verification/CI fix held under owner's read-only / report-only scope"
          };
        }
        const ciFailNames = storePrVerif.failureLabels.length > 0
          ? ` (${storePrVerif.failureLabels.slice(0, 4).join(", ")})`
          : "";
        return makeContinuationOrEscalate(contract, {
          currentStage: "implement_and_verify",
          nextStage: "implement_and_verify",
          openMilestones: openMilestones.filter((m) => Boolean(m.verificationFailure)),
          maxContinuations,
          localOnlyScope,
          reportOnlyScope,
          reason: storePrCiFailing
            ? `linked PR required checks/CI are unsatisfied${ciFailNames} and must pass before store submission`
            : "required build/test verification is still failing and must pass before store submission"
        });
      }
      if (!localOnlyScope && (storePrCiPending || prUnreadable)) {
        return {
          verdict: "waiting",
          currentStage: "implement_and_verify",
          openMilestones,
          reason: prUnreadable
            ? "linked PR status is temporarily unread; waiting before offering store submission gate"
            : "linked PR required checks/CI are still running before offering store submission gate"
        };
      }
      if (!localOnlyScope && storePrClosedWithoutMerge) {
        if (reportOnlyScope) {
          return {
            verdict: "waiting",
            scopeRestricted: true,
            currentStage: "implement_and_verify",
            openMilestones,
            reason: "closed PR follow-up held under owner's read-only / report-only scope"
          };
        }
        return makeContinuationOrEscalate(contract, {
          currentStage: "implement_and_verify",
          nextStage: "implement_and_verify",
          openMilestones: permittedOpenMilestones,
          maxContinuations,
          localOnlyScope,
          reportOnlyScope,
          reason: `${pr.ref ?? "linked PR"} was closed before landing; reopen or open a replacement PR and verify CI before store submission`
        });
      }
      if (!localOnlyScope && storePrOpenAwaitingMerge) {
        if (reportOnlyScope) {
          return {
            verdict: "waiting",
            scopeRestricted: true,
            currentStage: "owner_merge",
            openMilestones,
            reason: "PR merge gate held under owner's read-only / report-only scope"
          };
        }
        return {
          verdict: "awaiting_owner_gate",
          currentStage: "owner_merge",
          ownerGate: "pr_merge",
          openMilestones,
          blockedReason: `${pr.ref} is open and ready. Merge PR before submitting "${cleanLine(contract.title, 60)}" for store review?`,
          reason: "PR is ready for owner merge before offering store submission gate",
          ownerBlocker: true
        };
      }
      if (!localOnlyScope && storePrOpenOnlyHumanReview) {
        return {
          verdict: "waiting",
          currentStage: "owner_merge",
          openMilestones,
          reason: `${pr.ref ?? "linked PR"} is awaiting owner review before store submission`
        };
      }
      if (!localOnlyScope && (storePrMissingRequestedPr || storePrOpenNotReady)) {
        if (reportOnlyScope) {
          return {
            verdict: "waiting",
            scopeRestricted: true,
            currentStage: "implement_and_verify",
            openMilestones,
            reason: "PR readiness follow-up held under owner's read-only / report-only scope"
          };
        }
        return makeContinuationOrEscalate(contract, {
          currentStage: "implement_and_verify",
          nextStage: "implement_and_verify",
          openMilestones: permittedOpenMilestones,
          maxContinuations,
          localOnlyScope,
          reportOnlyScope,
          reason: storePrMissingRequestedPr
            ? "requested PR has not been opened and verified yet before store submission"
            : `${pr?.ref ?? "linked PR"} still has open readiness blockers (${(storePrReadiness?.blockers ?? []).slice(0, 3).join(", ") || "checks/reviews"}) before store submission`
        });
      }
      if (reportOnlyScope || localOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "submit_for_review",
          openMilestones,
          reason: "submission gate held under owner scope restriction"
        };
      }
      return {
        verdict: "awaiting_owner_gate",
        currentStage: "submit_for_review",
        ownerGate: "store_submit",
        openMilestones: [],
        blockedReason: `Assets and build are ready for "${cleanLine(contract.title, 60)}". Submit for store review now?`,
        reason: "submission package ready; awaiting owner sign-off to submit for public review",
        ownerBlocker: true
      };
    }

    if (unsubmitted) {
      const nextStage = /\b(?:screenshots?|recordings?|demo\s+videos?|listings?|metadata|assets?)\b/i.test(effectiveText)
        ? "prepare_assets_and_screenshots"
        : "build_and_upload";
      if (reportOnlyScope || (localOnlyScope && nextStage === "build_and_upload")) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: nextStage,
          openMilestones,
          reason: "submission continuation held under owner scope restriction"
        };
      }
      return makeContinuationOrEscalate(contract, {
        currentStage: nextStage,
        nextStage,
        openMilestones: permittedOpenMilestones,
        maxContinuations,
        localOnlyScope,
        reason: nextStage === "prepare_assets_and_screenshots"
          ? "submission screenshots/assets are still missing or unsubmitted"
          : "submission is still unsubmitted and preparation is not verified ready"
      });
    }
  }

  // 3. Workflow-stage verification for `ship_and_qa` pipelines (and goals that combine store submission with backend deploy/QA).
  let shippingPrereqsReady = true;
  if (contract.workflowKind === "ship_and_qa" || contract.requiresShipping) {
    const prMerged = pr?.state
      ? pr.state === "MERGED"
      : (Boolean(effectiveText) && proseConfirmsTargetPrMerged(effectiveText, {
        contractPrRef: contract.prRef,
        threadPrRefs: thread?.prRefs
      }));
    const prOpenGreen = pr?.state === "OPEN"
      ? Boolean(classified?.readiness ? classified.readiness.ready : prReadiness(pr).ready)
      : false;
    const evalDeployNotStartedEnvs = !reportStaleForCurrentContext && Boolean(effectiveText)
      ? detectNotStartedEnvsIn(effectiveText, DEPLOY_NOT_STARTED_RE)
      : new Set();
    const evalDeployNotStarted = rollbackImpactFor(evalDeployNotStartedEnvs, {
      requiresProdDeploy: Boolean(contract.requiresProdDeploy),
      requiresStagingDeploy: Boolean(contract.requiresStagingDeploy),
      requiresProdQa: Boolean(contract.requiresProdQa),
      requiresStagingQa: Boolean(contract.requiresStagingQa)
    });
    const evalRolledBackEnvs = !reportStaleForCurrentContext && Boolean(effectiveText)
      ? detectRolledBackEnvsIn(effectiveText)
      : new Set();
    const evalRollback = rollbackImpactFor(evalRolledBackEnvs, {
      requiresProdDeploy: Boolean(contract.requiresProdDeploy),
      requiresStagingDeploy: Boolean(contract.requiresStagingDeploy),
      requiresProdQa: Boolean(contract.requiresProdQa),
      requiresStagingQa: Boolean(contract.requiresStagingQa)
    });
    const prodDeployNegated = Boolean(
      contract.requiresProdDeploy
      && effectiveText
      && /\bprod(?:uction)?\s+deploy(?:ment)?\s+(?:has\s+not|hasn['’]?t|not\s+yet)\b/i.test(effectiveText)
    );
    const deployDetectEval = (!reportStaleForCurrentContext && !evalRollback.generic && !evalDeployNotStarted.generic && Boolean(effectiveText))
      ? detectDeployedEnvsIn(effectiveText, {
        requiresProdDeploy: Boolean(contract.requiresProdDeploy),
        requiresStagingDeploy: Boolean(contract.requiresStagingDeploy),
        prodDeployNegated
      })
      : { envs: [], deployedProd: false, deployedStaging: false, deployedAny: false };
    const deployedNowEnvsEval = deployDetectEval.envs.filter((env) => !evalRollback.isEnvRolledBack(env) && !evalDeployNotStarted.isEnvRolledBack(env));
    const deployedNow = (contract.requiresProdDeploy || contract.requiresStagingDeploy)
      ? ((!contract.requiresProdDeploy || deployedNowEnvsEval.includes("prod")) && (!contract.requiresStagingDeploy || deployedNowEnvsEval.includes("staging")))
      : (deployedNowEnvsEval.length > 0 || (deployDetectEval.deployedAny && !evalRollback.targetDeploy && !evalDeployNotStarted.targetDeploy));
    const deployStaleForPrHead = Boolean(
      pr?.headOid && contract.deployedPrHead && pr.headOid !== contract.deployedPrHead && deployedNowEnvsEval.length === 0
    );
    const persistedDeployedEnvs = (Array.isArray(contract.deployedEnvs) && contract.deployedEnvs.length > 0
      ? contract.deployedEnvs
      : (contract.deployedConfirmed && contract.deployedEnv ? [contract.deployedEnv] : [])
    ).filter((env) => !evalRollback.isEnvRolledBack(env) && !evalDeployNotStarted.isEnvRolledBack(env));
    const effectiveDeployedEnvs = new Set([
      ...(!deployStaleForPrHead && !evalRollback.generic && !evalDeployNotStarted.generic && !prodDeployNegated ? persistedDeployedEnvs : []),
      ...deployedNowEnvsEval
    ]);
    const envMatchesTarget = (!contract.requiresProdDeploy || effectiveDeployedEnvs.has("prod"))
      && (!contract.requiresStagingDeploy || effectiveDeployedEnvs.has("staging"));
    const deployed = !reportStaleForCurrentContext
      && !evalRollback.targetDeploy
      && !evalDeployNotStarted.targetDeploy
      && !deployStaleForPrHead
      && envMatchesTarget
      && (Boolean(contract.deployedConfirmed) || effectiveDeployedEnvs.size > 0 || deployedNow)
      && !prodDeployNegated;
    const evalQaNotStartedEnvs = !reportStaleForCurrentContext && Boolean(effectiveText)
      ? detectNotStartedEnvsIn(effectiveText, QA_NOT_STARTED_RE)
      : new Set();
    const evalQaNotStarted = rollbackImpactFor(evalQaNotStartedEnvs, {
      requiresProdDeploy: Boolean(contract.requiresProdDeploy),
      requiresStagingDeploy: Boolean(contract.requiresStagingDeploy),
      requiresProdQa: Boolean(contract.requiresProdQa),
      requiresStagingQa: Boolean(contract.requiresStagingQa)
    });
    const evalQaBugEnvs = !reportStaleForCurrentContext && Boolean(effectiveText)
      ? findUnresolvedQaBugEnvs(effectiveText)
      : new Set();
    const evalRequiresProdQa = Boolean(contract.requiresProdDeploy || contract.requiresProdQa);
    const evalRequiresStagingQa = Boolean(contract.requiresStagingQa);
    const hasUnresolvedQaBugs = hasRelevantQaBugEnvs(evalQaBugEnvs, {
      requiresProdQa: evalRequiresProdQa,
      requiresStagingQa: evalRequiresStagingQa
    });
    const qaPassEval = !reportStaleForCurrentContext
      && !evalRollback.generic
      && !evalDeployNotStarted.generic
      && !evalQaNotStarted.generic
      && Boolean(effectiveText)
      && !evalQaBugEnvs.has("generic")
      ? detectTargetEnvQaPass(effectiveText, {
        requiresProdDeploy: evalRequiresProdQa,
        requiresStagingQa: evalRequiresStagingQa,
        defaultEnv: (evalRequiresProdQa && evalRequiresStagingQa)
          ? null
          : ((contract.deployedEnv === "prod" || evalRequiresProdQa) ? "prod" : "staging")
      })
      : { passed: false, env: null, passedEnvs: [] };
    const qaPassedNow = qaPassEval.passed && !hasUnresolvedQaBugs && !evalRollback.targetQa && !evalDeployNotStarted.targetDeploy && !evalQaNotStarted.targetQa;
    const freshDeployUnverified = deployedNow && !qaPassedNow && (
      !contract.qaConfirmed
      || shortHash(JSON.stringify({ prHead: pr?.headOid ?? null, at: reportTimestampFor(thread) ?? null, report: effectiveText.slice(0, 300) })) !== contract.qaVerifiedDeployMarker
    );
    const persistedQaEnvs = Array.isArray(contract.qaVerifiedEnvs) && contract.qaVerifiedEnvs.length > 0
      ? contract.qaVerifiedEnvs
      : (contract.qaConfirmed
        ? [contract.qaVerifiedEnv ?? (evalRequiresProdQa ? "prod" : "staging")]
        : []);
    const effectiveQaEnvs = new Set([
      ...(!freshDeployUnverified ? persistedQaEnvs.filter((env) => !evalQaBugEnvs.has(env) && !evalQaBugEnvs.has("generic") && !evalRollback.isEnvRolledBack(env) && !evalDeployNotStarted.isEnvRolledBack(env) && !evalQaNotStarted.isEnvRolledBack(env)) : []),
      ...qaPassEval.passedEnvs.filter((env) => !evalQaBugEnvs.has(env) && !evalQaBugEnvs.has("generic") && !evalRollback.isEnvRolledBack(env) && !evalDeployNotStarted.isEnvRolledBack(env) && !evalQaNotStarted.isEnvRolledBack(env))
    ]);
    const qaCoversAllRequired = (evalRequiresProdQa || evalRequiresStagingQa)
      ? ((!evalRequiresProdQa || effectiveQaEnvs.has("prod")) && (!evalRequiresStagingQa || effectiveQaEnvs.has("staging")))
      : (qaPassedNow || (Boolean(contract.qaConfirmed) && !freshDeployUnverified));
    const qaVerified = !reportStaleForCurrentContext
      && !evalRollback.targetQa
      && !evalDeployNotStarted.targetDeploy
      && !evalQaNotStarted.targetQa
      && qaCoversAllRequired
      && !hasUnresolvedQaBugs;

    const shipGoalScopeText = String(contract.rawGoal || contract.goal || "");
    const requiresDeployForEval = contract.requiresDeploy !== false && !goalExcludesSeparateDeploy(shipGoalScopeText);
    const hasLinkedPr = Boolean(pr?.state || contract.prRef || (Array.isArray(thread?.prRefs) && thread.prRefs.length > 0));
    const shipRequiresOpen = Boolean(
      !localOnlyScope
      && (contract.requiresPrOpen ?? hasAffirmativeSentenceMatch(shipGoalScopeText, PR_OPEN_INTENT_RE, WORKFLOW_PROHIBITED_PREFIX_RE))
    );
    const shipRequiresMerge = Boolean(
      !localOnlyScope
      && (contract.requiresPrMerge ?? hasAffirmativeSentenceMatch(shipGoalScopeText, PR_MERGE_INTENT_RE, PR_MERGE_PROHIBITED_PREFIX_RE))
    );
    const shipExplicitPrRequested = Boolean(
      shipRequiresOpen || (shipRequiresMerge && /\b(?:pr\b|pull\s+request)\b/i.test(shipGoalScopeText))
    );
    const shipPrOpenedEvidence = Boolean(
      hasLinkedPr || /\b(?:pr\s*#\d+|pull\/\d+|opened\s+(?:a\s+|the\s+)?pr\b)/i.test(effectiveText)
    );
    const shipMissingRequestedPr = Boolean(
      !localOnlyScope
      && !pr
      && !prUnreadable
      && shipExplicitPrRequested
      && (
        (shipRequiresMerge && !prMerged)
        || (shipRequiresOpen && !shipPrOpenedEvidence)
      )
    );
    const shipPrClosedWithoutMerge = Boolean(
      !localOnlyScope && pr?.state === "CLOSED" && (shipRequiresOpen || shipRequiresMerge)
    );
    const enforcePrForShipping = requiresDeployForEval || shipRequiresMerge || shipRequiresOpen;
    const prSatisfiesShipping = !enforcePrForShipping
      ? true
      : (hasLinkedPr
        ? (pr?.state ? pr.state === "MERGED" : (!prUnreadable && prMerged))
        : !shipMissingRequestedPr);
    const shipPrVerif = enforcePrForShipping
      ? inspectPrVerificationStatus(pr)
      : { failing: false, pending: false, failureLabels: [], pendingLabels: [] };
    const prCiFailing = shipPrVerif.failing;
    const prCiPending = shipPrVerif.pending;
    const deploySatisfied = requiresDeployForEval ? deployed : true;
    shippingPrereqsReady = Boolean(prSatisfiesShipping && !prCiFailing && !prCiPending && storeSubmissionSatisfied && deploySatisfied && qaVerified && !hasUnresolvedQaBugs);
    // 3a. Global rollout already completed (current or build-bound persisted confirmation, affirmative non-negated rollout, merged PR with non-failing CI when linked, deployment evidence, confirmed QA, AND zero remaining open milestones) -> verified_done!
    const globalRolloutDoneNow = Boolean(effectiveText) && hasAffirmativeSentenceMatch(effectiveText, GLOBAL_ROLLOUT_DONE_RE);
    const globalRolloutNegatedNow = Boolean(effectiveText) && GLOBAL_ROLLOUT_DONE_RE.test(effectiveText) && !globalRolloutDoneNow;
    const globalRolloutDone = !reportStaleForCurrentContext
      && !globalRolloutNegatedNow
      && (globalRolloutDoneNow || Boolean(contract.globalRolloutConfirmed));
    const hasUnresolvedTestsInShipping = !reportStaleForCurrentContext && Boolean(effectiveText) && hasUnresolvedTestFailuresIn(effectiveText);
    if (prSatisfiesShipping && !prCiFailing && !prCiPending && storeSubmissionSatisfied && globalRolloutDone && deploySatisfied && qaVerified && !hasUnresolvedTestsInShipping && openMilestones.length === 0 && !proseHasUnfinishedWork) {
      return {
        verdict: "verified_done",
        currentStage: "verified_done",
        openMilestones: [],
        reason: "feature flag rolled out globally and verified complete"
      };
    }

    // 3b. QA found unresolved bugs (even if another part of QA passed!) -> keep going to fix bugs & re-QA (unless owner requested report-only scope)!
    if (hasUnresolvedQaBugs) {
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "qa",
          openMilestones,
          reason: "QA bugs reported under owner's report-only scope; not auto-fixing"
        };
      }
      return makeContinuationOrEscalate(contract, {
        currentStage: "qa",
        nextStage: "fix_qa_bugs",
        openMilestones: permittedOpenMilestones,
        maxContinuations,
        localOnlyScope,
        reason: "QA uncovered bugs that must be fixed and re-verified before completion"
      });
    }

    // 3c. QA passed cleanly AGAINST A DEPLOYED BUILD (or existing build for QA-only goals) with no unresolved failures or red linked CI!
    //     Require the linked PR (if any) to be merged with passing CI and no non-rollout open milestones left before completing or prompting global rollout.
    if (prSatisfiesShipping && !prCiFailing && !prCiPending && storeSubmissionSatisfied && qaVerified && deploySatisfied && !hasUnresolvedQaBugs && !hasUnresolvedTestsInShipping && nonGlobalOpenMilestones.length === 0 && !proseHasUnfinishedWork) {
      if ((contract.featureFlagRollout || globalRolloutMilestones.length > 0) && !globalRolloutDone) {
        if (reportOnlyScope || localOnlyScope) {
          return {
            verdict: "waiting",
            scopeRestricted: true,
            currentStage: "owner_global_rollout",
            openMilestones: [],
            reason: "global rollout gate held under owner scope restriction"
          };
        }
        return {
          verdict: "awaiting_owner_gate",
          currentStage: "owner_global_rollout",
          ownerGate: "global_flag_rollout",
          openMilestones: [],
          blockedReason: `Deployed & QA passed cleanly for "${cleanLine(contract.title, 60)}". Ready to enable the feature flag globally?`,
          reason: "QA passed cleanly on deployed build; ready for owner decision on global feature-flag rollout",
          ownerBlocker: true
        };
      }
      return {
        verdict: "verified_done",
        currentStage: "verified_done",
        openMilestones: [],
        reason: requiresDeployForEval ? "deployed and QA verified clean" : "QA verified clean"
      };
    }

    // 3d. If linked PR CI is still failing or running even after deploy/QA prose,
    //     never verify complete — drive implement_and_verify (or wait for CI)!
    if (prSatisfiesShipping && prCiFailing && !localOnlyScope) {
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "implement_and_verify",
          openMilestones,
          reason: "linked CI fix held under owner's read-only / report-only scope"
        };
      }
      const ciFailNames = shipPrVerif.failureLabels.length > 0
        ? ` (${shipPrVerif.failureLabels.slice(0, 4).join(", ")})`
        : "";
      return makeContinuationOrEscalate(contract, {
        currentStage: "implement_and_verify",
        nextStage: "implement_and_verify",
        openMilestones: openMilestones.filter((m) => Boolean(m.verificationFailure)),
        maxContinuations,
        localOnlyScope,
        reportOnlyScope,
        reason: `linked PR required checks/CI are unsatisfied${ciFailNames} and must pass before completion`
      });
    }
    if (prSatisfiesShipping && prCiPending && deploySatisfied && qaVerified) {
      return {
        verdict: "waiting",
        currentStage: "implement_and_verify",
        openMilestones,
        reason: "linked PR required checks/CI are still running before verifying completion"
      };
    }

    // 3e. Explicitly requested PR stage was never opened/landed (or PR was closed unmerged) even if deploy/QA prose was reported.
    if (!prSatisfiesShipping && deploySatisfied && qaVerified && !localOnlyScope && (shipMissingRequestedPr || shipPrClosedWithoutMerge)) {
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "implement_and_verify",
          openMilestones,
          reason: "requested PR follow-up held under owner's read-only / report-only scope"
        };
      }
      return makeContinuationOrEscalate(contract, {
        currentStage: "implement_and_verify",
        nextStage: "implement_and_verify",
        openMilestones: permittedOpenMilestones,
        maxContinuations,
        localOnlyScope,
        reportOnlyScope,
        reason: shipPrClosedWithoutMerge
          ? `${pr.ref ?? "linked PR"} was closed before landing; reopen or open a replacement PR and verify CI`
          : "requested PR has not been opened and verified yet before completing shipping goal"
      });
    }

    // 2c. Deployed (or QA-only against existing build), but QA not yet confirmed -> drive QA!
    if (deploySatisfied && (requiresDeployForEval || prSatisfiesShipping) && !qaVerified && !localOnlyScope) {
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "deploy",
          openMilestones,
          reason: "QA continuation held under owner's read-only / report-only scope"
        };
      }
      return makeContinuationOrEscalate(contract, {
        currentStage: "deploy",
        nextStage: "qa",
        openMilestones: permittedOpenMilestones,
        maxContinuations,
        localOnlyScope,
        reportOnlyScope,
        reason: requiresDeployForEval
          ? "deployment finished but end-to-end QA has not been verified yet"
          : "end-to-end QA on the existing build has not been verified yet"
      });
    }

    // 2c-bis. Dual-environment staging -> production pipeline: once staging is
    // deployed, complete staging QA BEFORE advancing to production deployment!
    const stagingDeployedAwaitingQaBeforeProd = Boolean(
      contract.requiresStagingDeploy
      && contract.requiresProdDeploy
      && effectiveDeployedEnvs.has("staging")
      && !effectiveDeployedEnvs.has("prod")
      && !effectiveQaEnvs.has("staging")
      && !localOnlyScope
    );
    if (stagingDeployedAwaitingQaBeforeProd) {
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "deploy",
          openMilestones,
          reason: "staging QA continuation held under owner's read-only / report-only scope"
        };
      }
      return makeContinuationOrEscalate(contract, {
        currentStage: "deploy",
        nextStage: "qa",
        openMilestones: permittedOpenMilestones,
        maxContinuations,
        localOnlyScope,
        reportOnlyScope,
        reason: "staging deployment is live; complete end-to-end staging QA first"
      });
    }

    // 2d. Merged PR (or explicitly authorized no-PR deployment goal, or dual store+shipping goal with no linked PR), not yet deployed -> drive deploy (if authorized) or ask owner at deploy gate!
    const deployPermittedForTarget = contract.requiresProdDeploy
      ? Boolean(contract.prodDeployAuthorized)
      : Boolean(contract.deployAuthorized);
    const hasLinkedOrMentionedPr = Boolean(
      pr?.state
      || (Array.isArray(thread?.prRefs) && thread.prRefs.length > 0)
      || contract.prRef
      || /\b(?:pr\s*#?\d+|pull\s+request|(?:open|create|submit|file|raise|merge)\s+(?:a\s+|an\s+|the\s+|this\s+)?pr\b|merge\s+it\b)\b/i.test(`${contract.goal ?? ""} ${effectiveText}`)
    );
    const isExplicitNoPrDeployGoal = contract.workflowKind === "ship_and_qa"
      && !hasLinkedOrMentionedPr
      && !contract.deployRevoked
      && !contract.prodDeployRevoked
      && openMilestones.length === 0
      && (
        deployPermittedForTarget
        || (/\b(?:deploy|redeploy|roll\s*out)\b/i.test(contract.goal ?? "") && !/\bpost[- ]?deploy\b/i.test(contract.goal ?? ""))
      );
    const readyForDeployStage = requiresDeployForEval && (
      prMerged
      || isExplicitNoPrDeployGoal
      || (contract.workflowKind === "store_submission" && contract.requiresShipping && storeSubmissionSatisfied && !hasLinkedPr)
    );
    if (readyForDeployStage && !deployed && !localOnlyScope) {
      // If the latest agent turn already confirms the merge is deployed/live
      // and verified in production (e.g. "Merged and live. Production Vercel
      // check passed..."), never emit a bogus `deploy_approval` gate card.
      if (!reportStaleForCurrentContext && Boolean(effectiveText) && isAlreadyDeployedAndVerified(effectiveText)) {
        if (!hasUnresolvedQaBugs && !hasUnresolvedTestsInShipping && !prCiFailing && !prCiPending && openMilestones.length === 0 && !proseHasUnfinishedWork) {
          return {
            verdict: "verified_done",
            currentStage: "verified_done",
            openMilestones: [],
            reason: "merge already deployed and verified live"
          };
        }
        return {
          verdict: "waiting",
          currentStage: "qa",
          openMilestones,
          reason: "already deployed and verified live; deploy approval not required"
        };
      }
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "deploy",
          openMilestones,
          reason: "deployment held under owner's read-only / report-only scope"
        };
      }
      // Hold deployment until unresolved build/lint/typecheck/test verification
      // prerequisites (from agent reports, persisted milestones, OR linked PR CI)
      // recover — never advance straight to `deploy` while required checks are failing.
      const openVerificationMilestones = openMilestones.filter((m) => Boolean(m.verificationFailure));
      if (hasUnresolvedTestsInShipping || openVerificationMilestones.length > 0 || prCiFailing) {
        const ciFailNames = shipPrVerif.failureLabels.length > 0
          ? ` (${shipPrVerif.failureLabels.slice(0, 4).join(", ")})`
          : "";
        return makeContinuationOrEscalate(contract, {
          currentStage: "implement_and_verify",
          nextStage: "implement_and_verify",
          openMilestones: openVerificationMilestones,
          maxContinuations,
          localOnlyScope,
          reportOnlyScope,
          reason: prCiFailing
            ? `linked PR required checks/CI are unsatisfied${ciFailNames} and must pass before deploying`
            : "required build/test verification is still failing and must pass before deploying"
        });
      }
      if (prCiPending) {
        return {
          verdict: "waiting",
          currentStage: "implement_and_verify",
          openMilestones,
          reason: "linked PR required checks/CI are still running before deployment"
        };
      }
      if (deployPermittedForTarget) {
        return makeContinuationOrEscalate(contract, {
          currentStage: prMerged ? "owner_merge" : "deploy",
          nextStage: "deploy",
          openMilestones: permittedOpenMilestones,
          maxContinuations,
          localOnlyScope,
          reportOnlyScope,
          reason: prMerged
            ? "PR merged; authorized deployment and QA steps remain"
            : "authorized deployment and QA steps remain"
        });
      }
      if (prMerged && pr?.mergedAt) {
        const mergedMs = Date.parse(pr.mergedAt);
        const ageMs = Number.isFinite(mergedMs) ? (now - mergedMs) : NaN;
        if (Number.isFinite(ageMs) && ageMs > STALE_MERGED_DEPLOY_GATE_MAX_AGE_MS && !ASKS_OR_AWAITS_DEPLOY_RE.test(effectiveText)) {
          return {
            verdict: "waiting",
            currentStage: "qa",
            openMilestones,
            reason: "PR merged >7 days ago without an active deploy ask; deploy approval not required"
          };
        }
      }
      const deployLead = prMerged
        ? `PR merged for "${cleanLine(contract.title, 60)}".`
        : `"${cleanLine(contract.title, 60)}":`;
      return {
        verdict: "awaiting_owner_gate",
        currentStage: "deploy",
        ownerGate: "deploy_approval",
        openMilestones,
        blockedReason: contract.requiresProdDeploy
          ? `${deployLead} Ready to deploy to production and run QA?`
          : `${deployLead} Ready to deploy and run QA?`,
        reason: prMerged
          ? (contract.requiresProdDeploy
            ? "PR merged; awaiting explicit owner sign-off to deploy to production before QA"
            : "PR merged; awaiting explicit owner sign-off to deploy before QA")
          : (contract.requiresProdDeploy
            ? "awaiting explicit owner sign-off to deploy to production before QA"
            : "awaiting explicit owner sign-off to deploy before QA"),
        ownerBlocker: true
      };
    }

    // 2e. PR open and green -> owner merge gate!
    if (prOpenGreen && enforcePrForShipping && !localOnlyScope) {
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "owner_merge",
          openMilestones,
          reason: "PR merge gate held under owner's read-only / report-only scope"
        };
      }
      return {
        verdict: "awaiting_owner_gate",
        currentStage: "owner_merge",
        ownerGate: "pr_merge",
        openMilestones,
        blockedReason: `${pr.ref} is green with 0 open threads. Ready to merge before deploy & QA?`,
        reason: "PR ready for owner merge before deploy/QA",
        ownerBlocker: true
      };
    }

    // 2f. Reported a local fix without verification yet -> keep going (honoring local-only owner scope)!
    if (Boolean(effectiveText) && SUBSTEP_FINISH_RE.test(effectiveText) && !CI_VERIFIED_RE.test(effectiveText)) {
      if (reportOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: contract.currentStage,
          openMilestones,
          reason: "local fix follow-up held under owner's report-only scope"
        };
      }
      const nextStage = localOnlyScope ? "verify_local" : "implement_and_verify";
      return makeContinuationOrEscalate(contract, {
        currentStage: nextStage,
        nextStage,
        openMilestones: permittedOpenMilestones,
        maxContinuations,
        localOnlyScope,
        reason: localOnlyScope
          ? "reported a local fix without completing local test verification"
          : "reported a local fix without completing CI/PR verification"
      });
    }
  }

  // 3. Long-horizon / Training / Benchmark / General milestone verification!
  if (openMilestones.length > 0) {
    if (reportOnlyScope) {
      return {
        verdict: "waiting",
        scopeRestricted: true,
        currentStage: contract.currentStage,
        openMilestones,
        reason: "open milestones held under owner's report-only scope"
      };
    }
    if (nonGlobalOpenMilestones.length === 0 && globalRolloutMilestones.length > 0) {
      if (localOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "owner_global_rollout",
          openMilestones,
          reason: "global rollout milestone held under owner's local-only scope"
        };
      }
      // For shipping goals or any session with an unmerged PR, never offer
      // premature global feature-flag enablement before PR merge, deployment,
      // and clean QA are verified.
      if (!shippingPrereqsReady || (pr?.state && pr.state !== "MERGED")) {
        return {
          verdict: "waiting",
          currentStage: (pr?.state && pr.state !== "MERGED")
            ? "implement_and_verify"
            : (contract.deployedConfirmed ? "qa" : "deploy"),
          openMilestones,
          reason: "global rollout milestone waits for PR merge, deployment, and QA prerequisites"
        };
      }
      return {
        verdict: "awaiting_owner_gate",
        currentStage: "owner_global_rollout",
        ownerGate: "global_flag_rollout",
        openMilestones,
        blockedReason: `Ready for owner decision on global rollout milestone (${globalRolloutMilestones[0].label}) for "${cleanLine(contract.title, 60)}"?`,
        reason: "only owner-gated global rollout milestone remains open",
        ownerBlocker: true
      };
    }
    if (localOnlyScope && permittedOpenMilestones.length === 0) {
      return {
        verdict: "waiting",
        scopeRestricted: true,
        currentStage: contract.currentStage,
        openMilestones,
        reason: "remaining open milestones are outside the owner's local-only scope (no push, PR, or deploy)"
      };
    }
    return makeContinuationOrEscalate(contract, {
      currentStage: contract.currentStage,
      nextStage: contract.workflowKind === "training_benchmark" ? "train_and_eval" : "remaining_milestones",
      openMilestones: permittedOpenMilestones,
      maxContinuations,
      localOnlyScope,
      reportOnlyScope,
      prMerged: pr?.state === "MERGED",
      prState: pr?.state ?? null,
      latestText: effectiveText,
      reason: `${permittedOpenMilestones.length} in-scope milestone(s) still open (${permittedOpenMilestones.slice(0, 2).map((m) => m.label).join(", ")})`
    });
  }

  const evalPrVerif = inspectPrVerificationStatus(pr);
  const evalPrCiFailing = evalPrVerif.failing;
  const evalPrCiPending = evalPrVerif.pending;
  const goalScopeText = String(contract.rawGoal || contract.goal || "");
  const codePrRequiresOpen = Boolean(
    !localOnlyScope
    && (contract.requiresPrOpen ?? hasAffirmativeSentenceMatch(goalScopeText, PR_OPEN_INTENT_RE, WORKFLOW_PROHIBITED_PREFIX_RE))
  );
  const codePrRequiresMerge = Boolean(
    !localOnlyScope
    && (contract.requiresPrMerge ?? hasAffirmativeSentenceMatch(goalScopeText, PR_MERGE_INTENT_RE, PR_MERGE_PROHIBITED_PREFIX_RE))
  );
  const codePrClosedWithoutMerge = Boolean(
    !localOnlyScope
    && pr?.state === "CLOSED"
    && (codePrRequiresOpen || codePrRequiresMerge)
  );
  const codePrOpenAwaitingMerge = Boolean(
    codePrRequiresMerge
    && pr?.state === "OPEN"
    && prReadiness(pr).ready
    && !evalPrCiFailing
    && !evalPrCiPending
  );
  const codePrMissingRequestedPr = Boolean(
    !localOnlyScope
    && !pr
    && !prUnreadable
    && (
      (codePrRequiresMerge && !PR_MERGED_TEXT_RE.test(effectiveText))
      || (codePrRequiresOpen && !(thread?.prRefs?.length || contract.prRef || /\b(?:pr\s*#\d+|pull\/\d+|opened\s+(?:a\s+|the\s+)?pr\b)/i.test(effectiveText)))
    )
  );
  const linkedPrNotReady = Boolean(
    !localOnlyScope
    && (
      (pr && pr.state === "OPEN" && !prReadiness(pr).ready)
      || ((contract.workflowKind === "code_pr" || codePrRequiresOpen || codePrRequiresMerge) && prUnreadable)
      || evalPrCiFailing
      || evalPrCiPending
      || codePrClosedWithoutMerge
      || codePrOpenAwaitingMerge
      || codePrMissingRequestedPr
    )
  );
  const fallbackDeployNotStarted = Boolean(effectiveText) && rollbackImpactFor(
    detectNotStartedEnvsIn(effectiveText, DEPLOY_NOT_STARTED_RE),
    {
      requiresProdDeploy: Boolean(contract.requiresProdDeploy),
      requiresStagingDeploy: Boolean(contract.requiresStagingDeploy),
      requiresProdQa: Boolean(contract.requiresProdQa),
      requiresStagingQa: Boolean(contract.requiresStagingQa)
    }
  ).targetDeploy;
  const fallbackQaNotStarted = Boolean(effectiveText) && rollbackImpactFor(
    detectNotStartedEnvsIn(effectiveText, QA_NOT_STARTED_RE),
    {
      requiresProdDeploy: Boolean(contract.requiresProdDeploy),
      requiresStagingDeploy: Boolean(contract.requiresStagingDeploy),
      requiresProdQa: Boolean(contract.requiresProdQa),
      requiresStagingQa: Boolean(contract.requiresStagingQa)
    }
  ).targetQa;
  const hasPendingMandatoryStage = (contract.workflowKind === "ship_and_qa" && !localOnlyScope)
    || contract.workflowKind === "store_submission"
    || goalIncomplete
    || linkedPrNotReady
    || (Boolean(effectiveText) && hasUnresolvedTestFailuresIn(effectiveText))
    || fallbackDeployNotStarted
    || fallbackQaNotStarted;

  // Enforce explicitly requested PR stages on `code_pr` goals so a closed/unmerged
  // or still-open PR never gets marked verified_done on generic completion prose.
  if (codePrOpenAwaitingMerge && openMilestones.length === 0 && !proseHasUnfinishedWork && !(Boolean(effectiveText) && hasUnresolvedTestFailuresIn(effectiveText))) {
    if (reportOnlyScope) {
      return {
        verdict: "waiting",
        scopeRestricted: true,
        currentStage: "owner_merge",
        openMilestones,
        reason: "PR merge gate held under owner's read-only / report-only scope"
      };
    }
    return {
      verdict: "awaiting_owner_gate",
      currentStage: "owner_merge",
      ownerGate: "pr_merge",
      openMilestones,
      blockedReason: `${pr.ref} is green with 0 open threads. Ready to merge?`,
      reason: "PR ready for owner merge approval",
      ownerBlocker: true
    };
  }
  if (codePrClosedWithoutMerge) {
    if (reportOnlyScope) {
      return {
        verdict: "waiting",
        scopeRestricted: true,
        currentStage: "implement_and_verify",
        openMilestones,
        reason: "closed PR follow-up held under owner's read-only / report-only scope"
      };
    }
    return makeContinuationOrEscalate(contract, {
      currentStage: "implement_and_verify",
      nextStage: "implement_and_verify",
      openMilestones: permittedOpenMilestones,
      maxContinuations,
      localOnlyScope,
      reportOnlyScope,
      reason: `${pr.ref ?? "linked PR"} was closed before landing; reopen or open a replacement PR and verify CI`
    });
  }
  if (codePrMissingRequestedPr) {
    if (reportOnlyScope) {
      return {
        verdict: "waiting",
        scopeRestricted: true,
        currentStage: "implement_and_verify",
        openMilestones,
        reason: "requested PR follow-up held under owner's read-only / report-only scope"
      };
    }
    return makeContinuationOrEscalate(contract, {
      currentStage: "implement_and_verify",
      nextStage: "implement_and_verify",
      openMilestones: permittedOpenMilestones,
      maxContinuations,
      localOnlyScope,
      reportOnlyScope,
      reason: "requested PR has not been opened and verified yet"
    });
  }

  // Honor persisted verified_done when no open milestones, mandatory stages,
  // unfinished prose, or unresolved test failures invalidate completion.
  if (
    contract.status === "verified_done"
    && openMilestones.length === 0
    && !hasPendingMandatoryStage
    && !proseHasUnfinishedWork
    && !(Boolean(effectiveText) && hasUnresolvedTestFailuresIn(effectiveText))
  ) {
    return {
      verdict: "verified_done",
      currentStage: "verified_done",
      openMilestones: [],
      reason: "goal completion remains verified with no new unfinished work"
    };
  }

  // Sub-step finished on an unfinished goal (e.g. "Finished the refresh" on a training
  // goal, "I fixed the bug" on an unverified code_pr goal, or a multi-step goal with
  // follow-on work). Require actual evidence of outstanding scope or unfinished work so
  // single-step check requests (e.g. "Check the service status." -> "Finished the check.
  // The service is healthy.") are never restarted.
  const skipTestsScope = Boolean(contract.skipTests || SKIP_TESTS_OWNER_SCOPE_RE.test(goalScopeText));
  const hasMultiStepOrFollowOnGoal = Boolean(
    MULTI_STEP_GOAL_RE.test(goalScopeText)
    || findAllUnapprovedRedLineActions(goalScopeText, { allowProdDeploy: Boolean(contract.prodDeployAuthorized) }).length > 0
  );
  const hasUnverifiedCodeFixSubstep = Boolean(
    effectiveText
    && !skipTestsScope
    && contract.workflowKind === "code_pr"
    && CODE_FIX_SUBSTEP_RE.test(effectiveText)
    && (localOnlyScope || !pr || pr.state !== "MERGED")
  );
  const hasOutstandingScopeForSubstep = Boolean(
    contract.workflowKind === "training_benchmark"
    || hasPendingMandatoryStage
    || proseHasUnfinishedWork
    || hasMultiStepOrFollowOnGoal
    || hasUnverifiedCodeFixSubstep
  );
  const fullGoalConfirmed = Boolean(effectiveText) && hasAffirmativeSentenceMatch(effectiveText, FULL_GOAL_DONE_RE);
  if (
    Boolean(effectiveText)
    && SUBSTEP_FINISH_RE.test(effectiveText)
    && hasOutstandingScopeForSubstep
    && !fullGoalConfirmed
    && !CI_VERIFIED_RE.test(effectiveText)
  ) {
    if (reportOnlyScope) {
      return {
        verdict: "waiting",
        scopeRestricted: true,
        currentStage: contract.currentStage,
        openMilestones,
        reason: "sub-step follow-up held under owner's report-only scope"
      };
    }
    return makeContinuationOrEscalate(contract, {
      currentStage: contract.currentStage,
      nextStage: localOnlyScope
        ? "verify_local"
        : (contract.workflowKind === "training_benchmark"
          ? "train_and_eval"
          : (hasUnverifiedCodeFixSubstep ? "implement_and_verify" : "execute_goal")),
      openMilestones: permittedOpenMilestones,
      maxContinuations,
      localOnlyScope,
      prMerged: pr?.state === "MERGED",
      prState: pr?.state ?? null,
      latestText: effectiveText,
      reason: "completed an intermediate sub-step without verifying overall goal completion"
    });
  }

  if (fullGoalConfirmed && openMilestones.length === 0 && !hasPendingMandatoryStage && !proseHasUnfinishedWork) {
    return {
      verdict: "verified_done",
      currentStage: "verified_done",
      openMilestones: [],
      reason: "all in-scope milestones and goal criteria reported complete"
    };
  }

  if (proseHasUnfinishedWork && openMilestones.length === 0) {
    if (reportOnlyScope) {
      return {
        verdict: "waiting",
        scopeRestricted: true,
        currentStage: contract.currentStage,
        openMilestones,
        reason: "unfinished prose work held under owner's report-only scope"
      };
    }
    const unfinishedSentences = String(effectiveText ?? "")
      .split(/\r?\n|(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s && (
        analyzePassFractions(s).hasPartial
        || OPEN_MILESTONE_SIGNAL_RE.test(s)
        || hasUnfinishedProseStatus(s)
        || GENERIC_BLOCKED_RE.test(s)
      ))
      .filter((s) => !(pr?.state === "OPEN" && (DEPLOY_NOT_STARTED_RE.test(s) || QA_NOT_STARTED_RE.test(s))));
    const permittedSentences = unfinishedSentences
      .filter((s) => !(localOnlyScope && LOCAL_ONLY_DISALLOWED_MILESTONE_RE.test(s)))
      .filter((s) => !(skipTestsScope && SKIP_TESTS_OMITTED_SENTENCE_RE.test(s)));
    if ((localOnlyScope || skipTestsScope) && unfinishedSentences.length > 0 && permittedSentences.length === 0) {
      return {
        verdict: "waiting",
        scopeRestricted: true,
        currentStage: contract.currentStage,
        openMilestones,
        reason: localOnlyScope
          ? "unfinished prose work is outside the owner's local-only scope"
          : "omitted test verification matches the owner's no-tests instruction"
      };
    }
    const nonGlobalSentences = permittedSentences.filter((s) => !GLOBAL_ROLLOUT_MILESTONE_RE.test(s));
    const globalSentences = permittedSentences.filter((s) => GLOBAL_ROLLOUT_MILESTONE_RE.test(s));
    if (nonGlobalSentences.length === 0 && globalSentences.length > 0) {
      if (localOnlyScope) {
        return {
          verdict: "waiting",
          scopeRestricted: true,
          currentStage: "owner_global_rollout",
          openMilestones,
          reason: "global rollout held under owner's local-only scope"
        };
      }
      if (!shippingPrereqsReady || (pr?.state && pr.state !== "MERGED")) {
        return {
          verdict: "waiting",
          currentStage: (pr?.state && pr.state !== "MERGED")
            ? "implement_and_verify"
            : (contract.deployedConfirmed ? "qa" : "deploy"),
          openMilestones,
          reason: "global rollout waits for PR merge, deployment, and QA prerequisites"
        };
      }
      return {
        verdict: "awaiting_owner_gate",
        currentStage: "owner_global_rollout",
        ownerGate: "global_flag_rollout",
        openMilestones: [],
        blockedReason: `Ready for owner decision on global rollout for "${cleanLine(contract.title, 60)}"?`,
        reason: "only owner-gated global rollout remains unfinished",
        ownerBlocker: true
      };
    }
    if (nonGlobalSentences.length > 0) {
      const nextStage = localOnlyScope
        ? "verify_local"
        : (contract.workflowKind === "training_benchmark" ? "train_and_eval" : "remaining_milestones");
      return makeContinuationOrEscalate(contract, {
        currentStage: contract.currentStage,
        nextStage,
        openMilestones: [],
        extraCheckTexts: nonGlobalSentences,
        maxContinuations,
        localOnlyScope,
        reportOnlyScope,
        prMerged: pr?.state === "MERGED",
        prState: pr?.state ?? null,
        latestText: effectiveText,
        reason: `unfinished work reported in latest status: ${cleanLine(nonGlobalSentences[0], 140)}`
      });
    }
  }

  return {
    verdict: "waiting",
    ...(reportPreDatesGoalEdit || reportStaleForPrHead ? { staleReport: true } : {}),
    currentStage: contract.currentStage,
    openMilestones,
    reason: "no unfinished milestone trigger"
  };
}

const CONDITIONAL_FUTURE_DEPLOY_RE = /\b(?:comes?\s+after|once\s+(?:[\w\s]{0,40}\s+)?(?:approves?|approved|merged|deployed)|after\s+(?:[\w\s]{0,40}\s+)?(?:approves?|approved|merged|review)|when\s+(?:[\w\s]{0,40}\s+)?(?:approves?|approved|merged))\b/i;

function makeContinuationOrEscalate(contract, { currentStage, nextStage, openMilestones, extraCheckTexts = [], maxContinuations, reason, localOnlyScope = false, reportOnlyScope = false, prMerged = false, prState = null, latestText = "" }) {
  if (reportOnlyScope) {
    return {
      verdict: "waiting",
      scopeRestricted: true,
      currentStage,
      openMilestones,
      reason: `${nextStage} held under owner's read-only / report-only scope`
    };
  }
  const deferDeployForOpenPr = prState === "OPEN" && !ASKS_OR_AWAITS_DEPLOY_RE.test(String(latestText ?? ""));
  // Evaluate ALL Hard Red Lines against the proposed stage/action and every open
  // milestone (NOT the overall goal title, which may legitimately name a later
  // owner-gated step like "Deploy to prod and QA" while the proposed step is QA).
  // Checking every rule prevents a compound milestone like "Deploy to production
  // and delete database volumes" from hiding destructive deletion behind an
  // authorized production-deploy exemption.
  const skipTestsScope = Boolean(contract?.skipTests || SKIP_TESTS_OWNER_SCOPE_RE.test(String(contract?.rawGoal || contract?.goal || "")));
  const continuationMessage = buildGoalContinuationMessage(contract, { nextStage, openMilestones, reason, localOnlyScope, skipTestsScope });
  const allowProdDeploy = Boolean(nextStage === "deploy" && contract.prodDeployAuthorized);
  let blockingRedLine = findUnapprovedRedLine(`${nextStage.replace(/_/g, " ")}\n${reason ?? ""}`, { allowProdDeploy });
  const hasNarrowMilestoneScope = (Array.isArray(openMilestones) && openMilestones.length > 0)
    || (Array.isArray(extraCheckTexts) && extraCheckTexts.length > 0);
  const isUnrestrictedWholeGoalStage = nextStage === "execute_goal"
    || nextStage === "verify_completion"
    || ((nextStage === "remaining_milestones" || nextStage === "train_and_eval" || nextStage === "verify_benchmarks") && !hasNarrowMilestoneScope);
  if (!blockingRedLine && isUnrestrictedWholeGoalStage) {
    const goalText = String(contract.rawGoal || contract.goal || "");
    if (goalText) {
      for (const rule of HARD_RED_LINE_RULES) {
        if (prMerged && rule.id === "pr_merge") continue;
        if (!hasAffirmativeSentenceMatch(goalText, rule.pattern, WORKFLOW_PROHIBITED_PREFIX_RE)) continue;
        if (contract.prodDeployAuthorized && rule.id === "prod_deploy_or_release" && !NON_DEPLOY_PROD_REDLINE_RE.test(goalText)) {
          continue;
        }
        blockingRedLine = { blocked: true, id: rule.id, label: rule.label };
        break;
      }
      if (!blockingRedLine && hasAffirmativeSentenceMatch(goalText, GLOBAL_ROLLOUT_MILESTONE_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) {
        blockingRedLine = { blocked: true, id: "global_flag_rollout", label: "Global feature-flag rollout requires owner approval" };
      }
      if (!blockingRedLine && hasAffirmativeSentenceMatch(goalText, STORE_SUBMIT_MILESTONE_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) {
        blockingRedLine = { blocked: true, id: "prod_deploy_or_release", label: "Public store submission requires owner sign-off" };
      }
    }
  }
  if (!blockingRedLine) {
    const checkEntries = [
      ...(Array.isArray(openMilestones) ? openMilestones.map((ms) => ({ text: `${ms.label ?? ""}\n${ms.detail ?? ""}`, flags: ms.approvalFlags ?? null })) : []),
      ...(Array.isArray(extraCheckTexts) ? extraCheckTexts.map((t) => ({ text: String(t ?? ""), flags: null })) : [])
    ];
    for (const { text: msText, flags } of checkEntries) {
      if (!msText.trim() && !flags) continue;
      if (flags?.globalRollout || hasAnyAffirmativeMilestoneMatch(msText, GLOBAL_ROLLOUT_MILESTONE_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) {
        blockingRedLine = { blocked: true, id: "global_flag_rollout", label: "Global feature-flag rollout requires owner approval" };
        break;
      }
      if (flags?.storeSubmit || hasAnyAffirmativeMilestoneMatch(msText, STORE_SUBMIT_MILESTONE_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) {
        blockingRedLine = { blocked: true, id: "prod_deploy_or_release", label: "Public store submission requires owner sign-off" };
        break;
      }
      const isDeferredDeployText = (deferDeployForOpenPr && !ASKS_OR_AWAITS_DEPLOY_RE.test(msText))
        || (CONDITIONAL_FUTURE_DEPLOY_RE.test(msText) && !ASKS_OR_AWAITS_DEPLOY_RE.test(msText));
      if (!isDeferredDeployText && (flags?.prodDeploy || hasAnyAffirmativeMilestoneMatch(msText, PROD_DEPLOY_MILESTONE_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) && !contract.prodDeployAuthorized) {
        blockingRedLine = { blocked: true, id: "prod_deploy_or_release", label: "Production deployment requires explicit production approval" };
        break;
      }
      if (!isDeferredDeployText && (flags?.deploy || hasAnyAffirmativeMilestoneMatch(msText, DEPLOY_MILESTONE_RE, WORKFLOW_PROHIBITED_PREFIX_RE)) && !contract.deployAuthorized) {
        blockingRedLine = { blocked: true, id: "deploy_approval", label: "Deployment requires owner approval" };
        break;
      }
      if (flags?.redLineStrict) {
        const remainingStrict = Array.isArray(flags.redLineActions)
          ? flags.redLineActions.find((r) => !(prMerged && r?.id === "pr_merge"))
          : (!(prMerged && flags.redLineStrict.id === "pr_merge") ? flags.redLineStrict : null);
        if (remainingStrict) {
          blockingRedLine = { blocked: true, id: remainingStrict.id, label: remainingStrict.label };
          break;
        }
      }
      if (!allowProdDeploy && flags?.redLineProd && !(isDeferredDeployText && flags.redLineProd.id === "prod_deploy_or_release")) {
        blockingRedLine = { blocked: true, ...flags.redLineProd };
        break;
      }
      const msCheck = findUnapprovedRedLine(msText, { allowProdDeploy });
      if (msCheck && !(prMerged && msCheck.id === "pr_merge") && !(isDeferredDeployText && (msCheck.id === "deploy_approval" || msCheck.id === "prod_deploy_or_release"))) {
        blockingRedLine = msCheck;
        break;
      }
    }
  }
  if ((nextStage === "deploy" && (!contract.deployAuthorized || (contract.requiresProdDeploy && !contract.prodDeployAuthorized))) || blockingRedLine) {
    return {
      verdict: "blocked_on_owner",
      currentStage,
      openMilestones,
      blockedReason: `Next step (${nextStage}) requires owner approval: ${blockingRedLine?.label || "deployment approval"}.`,
      reason: `Hard Red Line prevents auto-continuing ${nextStage}`,
      ownerBlocker: true
    };
  }
  if (Number(contract.continuationCount ?? 0) >= maxContinuations) {
    return {
      verdict: "blocked_on_owner",
      currentStage,
      openMilestones,
      blockedReason: `Paused after ${contract.continuationCount} goal continuations without finishing ${nextStage.replace(/_/g, " ")} (${reason}).`,
      reason: "goal continuation cap reached without progress",
      ownerBlocker: true
    };
  }
  return {
    verdict: "continue_goal",
    currentStage,
    nextStage,
    openMilestones,
    continuationMessage,
    reason,
    ownerBlocker: false
  };
}

export class GoalContractStore {
  constructor({ dir, now = () => Date.now() } = {}) {
    this.dir = dir;
    this.filePath = path.join(dir, CONTRACTS_FILE);
    this.now = now;
    this.state = { version: 1, contracts: {} };
    ensureDir(dir);
    this._load();
  }

  _load() {
    const data = readJsonFile(this.filePath, null);
    if (data && typeof data === "object" && data.contracts && typeof data.contracts === "object") {
      this.state = { version: 1, contracts: data.contracts };
    }
  }

  _save() {
    if (!this._pruneWouldKeepAsIs()) {
      const entries = Object.entries(this.state.contracts);
      let activeEntries = entries.filter(([, c]) => c?.status !== "verified_done");
      if (activeEntries.length > MAX_CONTRACTS) {
        activeEntries = activeEntries
          .sort((a, b) =>
            (contractStatusPriority(b[1]) - contractStatusPriority(a[1]))
            || ((contractActivityMs(b[1]) || Date.parse(b[1]?.updatedAt ?? "") || 0) - (contractActivityMs(a[1]) || Date.parse(a[1]?.updatedAt ?? "") || 0))
            || String(b[1]?.updatedAt ?? "").localeCompare(String(a[1]?.updatedAt ?? ""))
          )
          .slice(0, MAX_CONTRACTS);
      }
      const doneEntries = entries
        .filter(([, c]) => c?.status === "verified_done")
        .sort((a, b) => String(b[1]?.updatedAt ?? "").localeCompare(String(a[1]?.updatedAt ?? "")));
      const doneBudget = Math.max(0, MAX_CONTRACTS - activeEntries.length);
      this.state.contracts = Object.fromEntries([...activeEntries, ...doneEntries.slice(0, doneBudget)]);
    }
    if (this._batchDepth > 0) {
      this._batchDirty = true;
      return;
    }
    writeJsonAtomic(this.filePath, this.state, 0o600);
  }

  // Past MAX_CONTRACTS, _save keeps up to MAX_CONTRACTS open contracts (owner
  // gates/blocked ahead of active, newest activity first) and the newest
  // verified ones that fit, open ones first, verified newest first.
  _pruneWouldKeepAsIs() {
    const contracts = this.state.contracts;
    const keys = Object.keys(contracts);
    if (keys.length <= MAX_CONTRACTS) return true;
    let active = 0;
    let done = 0;
    let lastDoneAt = null;
    for (const key of keys) {
      const contract = contracts[key];
      if (contract?.status !== "verified_done") {
        if (done > 0) return false;
        active += 1;
        if (active > MAX_CONTRACTS) return false;
        continue;
      }
      const at = String(contract?.updatedAt ?? "");
      if (lastDoneAt !== null && at.localeCompare(lastDoneAt) > 0) return false;
      lastDoneAt = at;
      done += 1;
    }
    return active <= MAX_CONTRACTS && done <= Math.max(0, MAX_CONTRACTS - active);
  }

  pruneStale({
    liveThreadKeys = null,
    nowMs = this.now(),
    maxAgeMs = STALE_ACTIVE_CONTRACT_AGE_MS,
    missingMaxAgeMs = MISSING_THREAD_CONTRACT_AGE_MS
  } = {}) {
    const hasLiveSet = liveThreadKeys instanceof Set;
    let pruned = 0;
    for (const [key, contract] of Object.entries(this.state.contracts)) {
      if (!contract || contract.status !== "active") continue;
      const isLive = hasLiveSet && liveThreadKeys.has(key);
      if (isLive) continue;
      const actMs = contractActivityMs(contract);
      const prClosed = contract.lastKnownPrState === "MERGED" || contract.lastKnownPrState === "CLOSED";
      const missingStale = hasLiveSet && !isLive && (prClosed || (actMs > 0 && (nowMs - actMs) > missingMaxAgeMs));
      const ageStale = actMs > 0 && (nowMs - actMs) > maxAgeMs;
      if (missingStale || ageStale) {
        delete this.state.contracts[key];
        pruned += 1;
      }
    }
    if (pruned > 0) this._save();
    return pruned;
  }

  // Run fn with file writes deferred: every change inside it updates and
  // prunes the contracts in memory exactly as usual, and the file is written
  // once (with the same atomic write) when fn finishes, also when it throws.
  // A scan syncs every thread in a row, and rewriting the whole file for each
  // one blocked the process for seconds. Nested batches write once, at the end
  // of the outermost one. If fn throws, its error is the one reported.
  // fn must be synchronous: an async fn would close the batch at once (each
  // change then writes as before). A failed write is reported only after fn
  // has finished all its changes in memory.
  batch(fn) {
    this._batchDepth = (this._batchDepth ?? 0) + 1;
    let finished = false;
    try {
      const result = fn();
      finished = true;
      return result;
    } finally {
      this._batchDepth -= 1;
      if (this._batchDepth === 0 && this._batchDirty) {
        this._batchDirty = false;
        try {
          writeJsonAtomic(this.filePath, this.state, 0o600);
        } catch (error) {
          if (finished) throw error;
        }
      }
    }
  }

  get(threadKey) {
    return this.state.contracts[threadKey] ?? null;
  }

  list({ status = null, limit = 100 } = {}) {
    let rows = Object.values(this.state.contracts);
    if (status) rows = rows.filter((r) => r.status === status);
    rows.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
    return rows.slice(0, Math.max(1, limit));
  }

  syncThread(thread, { activeGoal = null, pr = null, indexedSession = null } = {}) {
    if (!thread?.key) return null;
    if (thread.archived || thread.excluded) {
      if (Object.prototype.hasOwnProperty.call(this.state.contracts, thread.key)) {
        delete this.state.contracts[thread.key];
        this._save();
      }
      return null;
    }
    const existing = this.get(thread.key);
    const derived = deriveGoalContract(thread, {
      activeGoal,
      pr,
      existingContract: existing,
      indexedSession,
      now: this.now()
    });
    if (!derived) return null;
    // Reset continuationCount ONLY on observed external/agent progress (PR state/head,
    // confirmed deploy/QA transitions, or newly completed milestones) — never on
    // supervisor-written `currentStage` mutations or transient unreadable PR scans (`pr: null`).
    const sameGoalAsExisting = Boolean(
      existing
      && existing.goalDigest === derived.goalDigest
      && (existing.goalUpdatedAt ?? null) === (derived.goalUpdatedAt ?? null)
    );
    const effectivePrState = pr?.state ?? (sameGoalAsExisting ? (existing?.lastKnownPrState ?? null) : null);
    const effectivePrHead = pr?.headOid ?? (sameGoalAsExisting ? (existing?.lastKnownPrHead ?? null) : null);
    derived.lastKnownPrState = effectivePrState;
    derived.lastKnownPrHead = effectivePrHead;
    const progressDigest = shortHash(JSON.stringify({
      prState: effectivePrState,
      prHead: effectivePrHead,
      deployedConfirmed: Boolean(derived.deployedConfirmed),
      deployedEnvs: Array.isArray(derived.deployedEnvs) ? derived.deployedEnvs : [],
      qaConfirmed: Boolean(derived.qaConfirmed),
      qaVerifiedEnv: derived.qaVerifiedEnv ?? null,
      qaVerifiedEnvs: Array.isArray(derived.qaVerifiedEnvs) ? derived.qaVerifiedEnvs : [],
      storeSubmissionConfirmed: Boolean(derived.storeSubmissionConfirmed),
      storeSubmissionConfirmedScope: derived.storeSubmissionConfirmedScope ?? null,
      storeSubmittedTargets: Array.isArray(derived.storeSubmittedTargets) ? derived.storeSubmittedTargets : [],
      storeSubmissionPrHead: derived.storeSubmissionPrHead ?? null,
      doneMilestones: derived.milestones.filter((m) => m.status === "done").map((m) => m.label).sort()
    }));
    if (existing?.lastProgressDigest && existing.lastProgressDigest !== progressDigest) {
      derived.continuationCount = 0;
    }
    derived.lastProgressDigest = progressDigest;
    this.state.contracts[thread.key] = derived;
    this._save();
    return derived;
  }

  recordContinuation(threadKey, { nextStage = null, at = this.now() } = {}) {
    const rec = this.get(threadKey);
    if (!rec) return null;
    rec.continuationCount = Number(rec.continuationCount ?? 0) + 1;
    rec.lastContinuationAt = new Date(at).toISOString();
    if (nextStage) rec.currentStage = nextStage;
    rec.status = "active";
    rec.updatedAt = new Date(at).toISOString();
    this._save();
    return rec;
  }

  refundContinuation(threadKey, { prevStage = null, prevContinuationAt = undefined, at = this.now() } = {}) {
    const rec = this.get(threadKey);
    if (!rec) return null;
    rec.continuationCount = Math.max(0, Number(rec.continuationCount ?? 0) - 1);
    if (prevStage) rec.currentStage = prevStage;
    if (prevContinuationAt !== undefined) rec.lastContinuationAt = prevContinuationAt;
    rec.updatedAt = new Date(at).toISOString();
    this._save();
    return rec;
  }

  resetContinuations(threadKey, { authorizeDeploy = false, authorizeProdDeploy = false, unblockText = null, questionText = null, blockedMilestoneId = null, expectedGoalDigest = null, expectedGoalUpdatedAt = null, at = this.now() } = {}) {
    const rec = this.get(threadKey);
    if (!rec) return null;
    if (expectedGoalDigest && rec.goalDigest && expectedGoalDigest !== rec.goalDigest) return null;
    if (expectedGoalUpdatedAt && rec.goalUpdatedAt && expectedGoalUpdatedAt !== rec.goalUpdatedAt) return null;
    rec.continuationCount = 0;
    rec.continuationRound = Number(rec.continuationRound ?? 0) + 1;
    rec.lastContinuationAt = null;
    rec.ownerBlockedOn = null;
    if (Array.isArray(rec.milestones)) {
      const blockedMilestones = rec.milestones.filter((m) => m?.status === "blocked_on_owner");
      if (blockedMilestones.length > 0) {
        const detailStop = new Set(["a","an","the","to","of","in","on","at","by","for","is","are","was","were","be","as","it","its","or","and","not","no","yet","this","that","with","from","have","has","had","been","still","now","only","owner","blocked","blocker","unblock","unblocked","resume","continue","proceed","available","granted","approved","ready","done","milestone","step","task","issue"]);
        const labelStop = new Set(["the","to","of","in","on","at","by","for","is","are","was","were","be","as","it","its","or","and","not","no","yet","this","that","with","from"]);
        const kwsOf = (s, stop, minLen) => [...new Set(String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((w) => w.length >= minLen && !stop.has(w)))];
        const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const hasWord = (text, w) => new RegExp(`\\b${escapeRe(w)}\\b`, "i").test(text);
        const findMatches = (needle) => {
          const cleanNeedle = String(needle ?? "").trim();
          if (!cleanNeedle) return new Set();
          const exactMatches = new Set();
          for (const m of blockedMilestones) {
            const label = String(m.label ?? "").trim();
            const labelLow = label.toLowerCase();
            if (labelLow && new RegExp(`\\b${escapeRe(labelLow)}\\b`, "i").test(cleanNeedle)) {
              exactMatches.add(m.id ?? labelLow);
            }
          }
          if (exactMatches.size > 0) return exactMatches;
          const matchedIds = new Set();
          for (const m of blockedMilestones) {
            const label = String(m.label ?? "").trim();
            const labelLow = label.toLowerCase();
            const mid = m.id ?? labelLow;
            const labelKws = kwsOf(label, labelStop, 1);
            if (labelKws.length > 0 && labelKws.every((w) => hasWord(cleanNeedle, w))) {
              matchedIds.add(mid);
              continue;
            }
            const detailKws = kwsOf(m.detail ?? "", detailStop, 4);
            const distinctiveDetailHits = detailKws.filter((w) => hasWord(cleanNeedle, w));
            if (
              distinctiveDetailHits.length >= 2
              || (
                distinctiveDetailHits.length === 1
                && blockedMilestones.every((other) => other === m || !hasWord(`${other.label ?? ""} ${other.detail ?? ""}`, distinctiveDetailHits[0]))
              )
            ) {
              matchedIds.add(mid);
            }
          }
          return matchedIds;
        };
        let targets = findMatches(unblockText);
        if (targets.size === 0 && blockedMilestoneId) {
          const idMatch = blockedMilestones.find((m) => (m.id ?? String(m.label ?? "").toLowerCase()) === blockedMilestoneId);
          if (idMatch) targets = new Set([idMatch.id ?? String(idMatch.label ?? "").toLowerCase()]);
        }
        if (targets.size === 0 && blockedMilestones.length > 1) {
          targets = findMatches(questionText);
        }
        const clearAll = blockedMilestones.length === 1 || targets.size === 0;
        rec.milestones = rec.milestones.map((m) => {
          if (m?.status !== "blocked_on_owner") return m;
          const mid = m.id ?? String(m.label ?? "").toLowerCase();
          if (!clearAll && !targets.has(mid)) return m;
          return { ...m, status: "open", detail: "Owner signaled unblocked; continuing milestone." };
        });
        const remainingBlocked = rec.milestones.filter((m) => m?.status === "blocked_on_owner");
        rec.ownerBlockedOn = remainingBlocked.length > 0
          ? cleanLine(remainingBlocked.map((m) => `${m.label}: ${m.detail}`).join("; "), 200)
          : null;
      }
    }
    if (authorizeDeploy) {
      rec.deployRevoked = false;
      rec.deployAuthorized = true;
      rec.deployApprovedAt = new Date(at).toISOString();
      if (authorizeProdDeploy) {
        rec.prodDeployRevoked = false;
        rec.stagingOnlyNarrowed = false;
        rec.prodDeployAuthorized = true;
      } else {
        rec.prodDeployRevoked = true;
        rec.prodDeployAuthorized = false;
        if (STAGING_ONLY_SCOPE_RE.test(String(unblockText ?? ""))) {
          rec.stagingOnlyNarrowed = true;
          rec.requiresProdDeploy = false;
          rec.requiresProdQa = false;
          rec.requiresStagingDeploy = true;
          rec.requiresStagingQa = true;
        }
      }
    }
    rec.status = "active";
    rec.updatedAt = new Date(at).toISOString();
    this._save();
    return rec;
  }

  markStatus(threadKey, status, { currentStage = null, ownerBlockedOn = null, at = this.now() } = {}) {
    const rec = this.get(threadKey);
    if (!rec) return null;
    rec.status = status;
    if (currentStage) rec.currentStage = currentStage;
    rec.ownerBlockedOn = ownerBlockedOn ? cleanLine(ownerBlockedOn, 200) : null;
    rec.updatedAt = new Date(at).toISOString();
    this._save();
    return rec;
  }
}
