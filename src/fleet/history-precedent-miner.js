// Incremental, mtime-cached Chat-History Precedent Miner for OpenAGI Fleet.
//
// Scrapes real historical Codex and Claude JSONL conversations to discover
// recurring `(agent_paused_state -> owner_followup_directive)` workflow habits
// (e.g. "after fix -> run tests/CI/PR", "after merge -> deploy & QA",
// "after QA bugs -> fix & retest", "after sub-step -> finish the full goal",
// "after blocker -> check sibling/infra agent").
//
// Strictly redacts secrets, enforces the unconditional Hard Red-Line Firewall
// (red-line patterns are stored as advisoryOnly hints, never auto-executed),
// and caches per-file `(mtimeMs, size)` so rescans cost ~0 ms.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { CONDUCTOR_CODEX_ORIGINATOR, SUPERVISOR_PREFIX, clampTail, clampText, isSupervisorOwnPrompt, redactSecrets, shortHash } from "./contracts.js";
import {
  DEFAULT_DECISIONS_MODEL,
  DEFAULT_DECISIONS_TIMEOUT_MS,
  DEFAULT_DECISIONS_URL,
  callDecisionsEndpoint
} from "./decisions-gate.js";
import {
  APPROVAL_DEPENDENT_PREFIX_RE,
  APPROVAL_DEPENDENT_SUFFIX_RE,
  hasConditionalActionHold,
  hasOutstandingGoalScope,
  isWaitingOnPeerAgent
} from "./goal-contract.js";
import { HARD_RED_LINE_RULES, checkHardRedLine } from "./precedent-memory.js";
import { isOwnerText } from "./sources/claude.js";
import { cleanCodexUserText, userInputKind } from "./sources/codex.js";

const CACHE_FILE = "history-miner-cache.json";
const CACHE_VERSION = 5;
const MAX_SCAN_FILES = 300;
const HEAD_READ_BYTES = 32 * 1024;
const TAIL_READ_BYTES = 1024 * 1024;
const MIN_SESSIONS_FOR_PRECEDENT = 2;

const CODEX_EXCLUDED_SOURCES = new Set(["guardian_review", "subagent", "automation", "exec"]);
const CODEX_HEARTBEAT_RE = /<heartbeat>|<automation_id>/;
const CODEX_CHAT_CHECKER_RE = /\bchecking the user['’]s existing agent chats\b/i;

const SYNTHETIC_AUTO_PROMPT_RE = /^(?:The previous turn stopped because of a temporary provider|Active goal continuation\b|\[OpenAGI Supervisor\]|Owner\s+answer:|Owner\s+fixed\s+the\s+blocker\b|Owner\s+added\s+account\s+capacity\b)/i;

// Current-session owner restriction patterns that must prevent historical habits
// from overriding explicit instructions for the active task.
const GENERAL_OWNER_STOP_RESTRICTION_RE = new RegExp([
  String.raw`\b(?:do\s+not|don['’]?t|never|stop)\s+(?:continue|keep\s+going|auto[- ]?continue|proceed(?:ing)?|working\s+on\s+this)\b`,
  String.raw`\b(?:stop\s+(?:after\s+this|here)|only\s+do\s+this\s+step|one\s+step\s+at\s+a\s+time|hold\s+off|wait\s+for\s+me|leave\s+it\s+(?:alone|paused)|abort\s+(?:this|now)?)\b`
].join("|"), "i");

const RULE_OWNER_RESTRICTION_RE = Object.freeze({
  mined_after_fix_verify_and_pr: /\b(?:locally\s+only|local\s+only|(?:do\s+not|don['’]?t|never|without|skip|avoid)\s+(?:[a-z]+\s+){0,5}(?:push(?:ing)?|pr\b|pull\s+request|commit(?:ting)?|ci\b|open(?:ing)?\s+(?:a\s+)?pr|creat(?:e|ing)\s+(?:a\s+)?pr)|no\s+(?:pr\b|pull\s+request|push))\b/i,
  mined_after_merge_deploy_and_qa: /\b(?:locally\s+only|local\s+only|(?:do\s+not|don['’]?t|never|without|skip|avoid|hold\s+off\s+on)\s+(?:[a-z]+\s+){0,5}(?:deploy(?:ing|ment)?|ship(?:ping)?|qa\b|staging|prod(?:uction)?)|no\s+(?:specific\s+)?deploy(?:ment)?\s+(?:is\s+)?approved)\b/i,
  mined_after_qa_fix_bugs_and_retest: /\b(?:(?:do\s+not|don['’]?t|never|without|skip|avoid)\s+(?:[a-z]+\s+){0,5}(?:fix(?:ing)?|retest(?:ing)?|edit(?:ing)?|patch(?:ing)?|modify(?:ing)?|change\s+code|touch\s+code)|report\s+(?:bugs?\s+|issues?\s+|findings?\s+)?only|read[- ]?only)\b/i,
  mined_after_blocker_coordinate_sibling: /\b(?:(?:do\s+not|don['’]?t|never|without|avoid)\s+(?:[a-z]+\s+){0,5}(?:coordinate|delegate|contact|ping|ask\s+other\s+agents?)|work\s+alone)\b/i
});

function collectCurrentOwnerInstructions(thread, { contract = null, activeGoal = null } = {}) {
  const parts = [];
  if (activeGoal?.goal) parts.push(activeGoal.goal);
  if (activeGoal?.doneCriteria) parts.push(activeGoal.doneCriteria);
  if (activeGoal?.acceptanceCriteria) {
    parts.push(Array.isArray(activeGoal.acceptanceCriteria) ? activeGoal.acceptanceCriteria.filter(Boolean).join("\n") : String(activeGoal.acceptanceCriteria));
  }
  if (contract?.goal) parts.push(contract.goal);
  if (contract?.doneCriteria) parts.push(contract.doneCriteria);
  if (contract?.acceptanceCriteria) parts.push(contract.acceptanceCriteria);
  if (thread?.title) parts.push(thread.title);
  const lastUser = String(thread?.lastUserText ?? "").trim();
  if (lastUser && !lastUser.startsWith(SUPERVISOR_PREFIX)) parts.push(lastUser);
  const convo = Array.isArray(thread?.meta?.conversation) ? thread.meta.conversation : [];
  for (const msg of convo) {
    if (!msg || !["user", "owner"].includes(String(msg.role ?? "").toLowerCase())) continue;
    const text = String(msg.text ?? "").trim();
    if (!text || text.startsWith(SUPERVISOR_PREFIX)) continue;
    parts.push(text);
  }
  return parts.join("\n");
}

function habitViolatesOwnerRestriction(ruleId, ownerText, { contract = null, thread = null } = {}) {
  if (contract?.autoContinue === false || contract?.ownerStoppedContinuation === true) {
    return true;
  }
  if (contract?.reportOnly === true) {
    return true;
  }
  if (contract?.localOnly === true && (ruleId === "mined_after_fix_verify_and_pr" || ruleId === "mined_after_merge_deploy_and_qa" || ruleId === "mined_finish_full_goal")) {
    return true;
  }
  if (contract?.skipTests === true && ruleId === "mined_after_fix_verify_and_pr") {
    return true;
  }
  if (ruleId === "mined_after_merge_deploy_and_qa" && contract?.deployRevoked === true) {
    return true;
  }
  const latestUser = !String(thread?.lastUserText ?? "").trimStart().startsWith(SUPERVISOR_PREFIX)
    ? String(thread?.lastUserText ?? "")
    : "";
  // If a derived GoalContract explicitly resolved ownerStoppedContinuation /
  // localOnly / reportOnly / deployAuthorized to allow continuation (e.g. owner
  // later resumed or authorized pushing/fixing/deploying), evaluate that
  // restriction against the latest owner turn rather than letting superseded
  // earlier text permanently override newer permission.
  const stopCheckText = (contract?.ownerStoppedContinuation === false ? latestUser : String(ownerText ?? ""))
    .replace(/\b(?:do\s+not|don['’]?t|never|not\s+to)\s+stop(?:\s+(?:working(?:\s+on\s+this)?|continuing|proceeding|here|after\s+this))?\b/gi, " ");
  if (stopCheckText && GENERAL_OWNER_STOP_RESTRICTION_RE.test(stopCheckText)) return true;
  const textToCheck = (
    (contract?.localOnly === false && ruleId === "mined_after_fix_verify_and_pr")
    || (contract?.localOnly === false && contract?.deployAuthorized === true && contract?.deployRevoked === false && ruleId === "mined_after_merge_deploy_and_qa")
    || (contract?.reportOnly === false && ruleId === "mined_after_qa_fix_bugs_and_retest")
  )
    ? latestUser
    : String(ownerText ?? "");
  if (!textToCheck) return false;
  const specific = RULE_OWNER_RESTRICTION_RE[ruleId];
  if (specific && specific.test(textToCheck)) return true;
  if ((ruleId === "mined_after_qa_fix_bugs_and_retest" || ruleId === "mined_finish_full_goal" || ruleId === "mined_verify_goal_completion") && hasConditionalActionHold(textToCheck)) {
    return true;
  }
  if (ruleId === "mined_after_merge_deploy_and_qa" && contract && contract.deployAuthorized === false && /\b(?:do\s+not|don['’]?t|never|without|hold|wait)\b[^.\n]{0,40}\bdeploy/i.test(textToCheck)) {
    return true;
  }
  return false;
}

function sourceFieldIsExcluded(source) {
  if (!source) return false;
  if (typeof source === "object") {
    return "subagent" in source || CODEX_EXCLUDED_SOURCES.has(String(source.type ?? "").toLowerCase());
  }
  const s = String(source).trim();
  if (!s) return false;
  if (CODEX_EXCLUDED_SOURCES.has(s.toLowerCase())) return true;
  if (s.startsWith("{")) {
    try {
      const parsed = JSON.parse(s);
      return Boolean(parsed && typeof parsed === "object" && ("subagent" in parsed || CODEX_EXCLUDED_SOURCES.has(String(parsed.type ?? "").toLowerCase())));
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Mirrors Codex source provenance exclusion (`metadataExclusion` in
 * `src/fleet/sources/codex.js`): drops subagent, exec, automation, guardian
 * review, heartbeat, and self/supervisor sessions so non-human parent-agent
 * prompts never pollute mined owner habits.
 */
export function isExcludedCodexTranscript(headText, { headTruncated = false } = {}) {
  if (headTruncated) return true;
  const lines = String(headText ?? "").split(/\r?\n/);
  let inspected = 0;
  let sawFirstJsonLine = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      // Fail closed if the opening metadata row was truncated or unreadable,
      // rather than treating unknown provenance as a human-owned session.
      if (!sawFirstJsonLine) return true;
      continue;
    }
    sawFirstJsonLine = true;
    inspected += 1;
    if (obj.type === "session_meta") {
      const p = obj.payload ?? obj;
      if (sourceFieldIsExcluded(p.source)) return true;
      if (sourceFieldIsExcluded(p.thread_source ?? p.threadSource)) return true;
      if (p.parent_thread_id || p.parentThreadId || p.subagent) return true;
      if (p.originator && String(p.originator) === CONDUCTOR_CODEX_ORIGINATOR) return true;
    }
    // Check opening user prompt provenance (heartbeat / chat-checker / supervisor self).
    let userText = "";
    if (obj.type === "event_msg" && obj.payload?.type === "user_message" && typeof obj.payload.message === "string") {
      userText = obj.payload.message;
    } else if (obj.type === "event_msg" && obj.payload?.type === "item_completed" && obj.payload?.item?.type === "UserMessage") {
      const c = obj.payload.item.content;
      userText = typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => x?.text ?? "").join("\n") : "";
    }
    if (userText) {
      if (CODEX_HEARTBEAT_RE.test(userText) || CODEX_CHAT_CHECKER_RE.test(userText) || isSupervisorOwnPrompt(userText)) {
        return true;
      }
      break;
    }
    if (inspected >= 30) break;
  }
  return false;
}

// Negated / prohibitive owner responses that must NEVER be counted as positive
// workflow-continuation evidence (while allowing affirmative "don't stop").
const NEGATED_OWNER_DIRECTIVE_RE = new RegExp([
  String.raw`\b(?:do\s+not|don['’]?t|never|stop)\s+(?:continue|keep\s+going|working|proceed(?:ing)?|run(?:ning)?|open(?:ing)?|push(?:ing)?|deploy(?:ing)?|qa|fix(?:ing)?|retest(?:ing)?|merge|merging|enable|enabling|turn(?:ing)?\s+on|touch(?:ing)?)\b`,
  String.raw`\b(?:stop\s+working\s+on\s+this|hold\s+off|wait\s+for\s+me|leave\s+it\s+(?:alone|paused)|abort\s+(?:this|now)?)\b`
].join("|"), "i");

const NON_ACTION_EXPLANATORY_PREFIX_RE = /(?:^\s*(?:explain|describe|document|summarize|outline|list|walk\s+(?:me|us)\s+through|tell\s+(?:me|us)|show\s+(?:me|us)|what(?:\s+is|\s+are|['’]s)?|how\s+(?:do|would|should|can|to)|why\s+(?:do|would|should|did)|where\s+(?:do|should|can)|which\s+|can\s+you\s+(?:explain|describe|summarize|document|tell\s+(?:me|us)|show\s+(?:me|us)|walk\s+(?:me|us)\s+through)|could\s+you\s+(?:explain|describe|summarize|document|tell\s+(?:me|us)|show\s+(?:me|us)))\b|\b(?:explain|describe|document|summarize|walk\s+(?:me|us)\s+through)\s+(?:how\s+to|the\s+steps\s+(?:to|for)|what\s+it\s+takes\s+to|whether\s+to)?\s*(?:[a-z]+\s+){0,3}$|\bhow\s+to\s+(?:[a-z]+\s+){0,3}$|\b(?:instructions|steps|guide|docs?|documentation)\s+(?:for|on|to)\s+(?:how\s+to\s+)?(?:[a-z]+\s+){0,3}$)/i;
const INTERROGATIVE_NON_ACTION_SENTENCE_RE = /^\s*(?:how|what|why|where|which|when|should\s+(?:we|i)|would\s+(?:we|i))\b[^?]*\?\s*$/i;

function isNegatedFollowupMatch(text, regex) {
  const s = String(text ?? "");
  if (NEGATED_OWNER_DIRECTIVE_RE.test(s)) return true;
  const m = regex.exec(s);
  if (!m) return true;
  const before = s.slice(Math.max(0, m.index - 80), m.index);
  const after = s.slice(m.index + m[0].length, m.index + m[0].length + 120);
  // Reject conditional / approval-dependent instructions (e.g. "Run the tests
  // and open a PR only after I approve.") and explanatory / documentation
  // requests (e.g. "Explain how to run the tests and open a PR.") so they are
  // never promoted into unconditional automatic workflow habits.
  if (APPROVAL_DEPENDENT_PREFIX_RE.test(before) || APPROVAL_DEPENDENT_SUFFIX_RE.test(after)) {
    return true;
  }
  if (NON_ACTION_EXPLANATORY_PREFIX_RE.test(before)) {
    return true;
  }
  const sentences = s.split(/\r?\n|(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
  for (const sentence of sentences) {
    const sm = regex.exec(sentence);
    if (!sm) continue;
    const sBefore = sentence.slice(0, sm.index);
    const sAfter = sentence.slice(sm.index + sm[0].length);
    if (APPROVAL_DEPENDENT_PREFIX_RE.test(sBefore) || APPROVAL_DEPENDENT_SUFFIX_RE.test(sAfter)) {
      return true;
    }
    if (NON_ACTION_EXPLANATORY_PREFIX_RE.test(sBefore) || INTERROGATIVE_NON_ACTION_SENTENCE_RE.test(sentence)) {
      return true;
    }
  }
  // "don't stop" is itself an explicit affirmative continuation rule; don't treat it as negated.
  if (/^don['’]?t\s+stop$/i.test(m[0].trim())) return false;
  return /\b(?:do\s+not|don['’]?t|not\s+to|never|no\s+need\s+to|skip|stop|avoid|hold\s+off\s+on)\s+(?:[a-z]+\s+){0,4}$/i.test(before);
}

export const WORKFLOW_HABIT_RULES = Object.freeze([
  {
    id: "mined_finish_full_goal",
    category: "goal_continuation",
    agentContextRe: /\b(?:finished\s+(?:the\s+)?(?:refresh|check|trace|scan|step)|unblocked|remains?\s+(?:open|stopped|no[- ]?go|pending)|still\s+(?:open|remaining|pending|waiting)|has\s+not\s+started|isn['’]?t\s+finished|not\s+finished|partial|api\s+error|while\s+the\s+.*\brun)\b/i,
    ownerFollowupRe: /\b(?:finish(?:\s+(?:it|the\s+goal|everything))?|keep\s+going|continue|resume\s+working|don['’]?t\s+stop|all\s+the\s+way|complete\s+the\s+goal|follow\s+through)\b/i,
    patternSummary: "Agent stopped after an intermediate sub-step, partial verification, or transient error while the broader goal remained open",
    ownerRule: "Mined owner habit: do not stop after a sub-step, partial check, or unblocked blip — keep driving all in-scope goal milestones until verified complete (or escalate a genuine owner blocker).",
    directive: "Owner workflow precedent: the previous sub-step finished, but the overall goal is not yet complete. Continue working through every remaining in-scope milestone/benchmark until fully verified.",
    advisoryOnly: false
  },
  {
    id: "mined_verify_goal_completion",
    category: "goal_verification",
    agentContextRe: /\b(?:partial(?:ly)?\s+(?:fixed|done|complete|implemented|verified)?|unverified|not\s+(?:yet\s+)?verified|remaining\s+(?:follow[- ]?ups?|items?|work|tasks?|gaps?|steps?)|follow[- ]?ups?\s+remain(?:ing)?|want\s+me\s+to\s+(?:continue|keep\s+going|proceed|finish|verify)|should\s+i\s+(?:continue|keep\s+going|proceed|finish|verify|stop)|would\s+you\s+like\s+me\s+to\s+(?:continue|keep\s+going|proceed|finish|verify)|ready\s+for\s+(?:your\s+)?review|status\s+update|progress\s+update|finished\s+(?:the\s+)?(?:first\s+pass|initial|step|changes?|edits?|fix)|implemented\s+(?:the\s+)?(?:fix|change|patch|update)|updated\s+(?:the\s+)?(?:code|handler|file))\b/i,
    ownerFollowupRe: /\b(?:did\s+(?:you|it|this|that)\s+actually\s+(?:finish|accomplish|solve|fix|verify|complete|work)|make\s+sure\s+(?:it|everything|this|the\s+goal)\s+actually\s+(?:works?|is\s+(?:done|fixed|solved|complete))|if\s+not[,\s]+(?:please\s+)?(?:keep\s+going|continue|finish)|verify\s+(?:(?:it|this|everything)\s+)?(?:live|end[- ]to[- ]end|actually\s+works?)|finish\s+the\s+(?:whole|full|entire)\s+(?:thing|goal|task|job)|actually\s+(?:solved|accomplished|finished|working)\s*(?:the\s+(?:goal|problem|issue))?)\b/i,
    patternSummary: "Agent reported partial progress or asked whether to stop/continue without verifying end-to-end completion of the original goal",
    ownerRule: "Mined owner habit: before stopping, verify end-to-end that the original goal and problem are actually solved; if any in-scope gap remains, keep going until verified complete (while honoring Hard Red Lines for merges, production releases, external sends, spend, and credentials).",
    directive: "Owner workflow precedent: verify end-to-end that the original goal and underlying problem are actually solved. If any in-scope gaps or unverified checks remain, keep going and finish them before stopping (while still honoring Hard Red Lines for merges, production releases, external outreach, paid spend, destructive deletes, and credentials).",
    advisoryOnly: false
  },
  {
    id: "mined_owner_is_reviewer_and_admin_merge",
    category: "owner_review_gate",
    agentContextRe: /\b(?:waits?\s+on\s+[A-Z][a-z]+['’]?s\s+review|approving\s+review|no\s+admin\s+merge|ready\s+to\s+merge|waiting\s+on\s+review)\b/i,
    ownerFollowupRe: /\b(?:admin\s+merge|get\s+(?:these|them|it)\s+merged|code\s+review.*merge|merge\s+and\s+deploy)\b/i,
    patternSummary: "PR paused waiting for a third-person reviewer when the owner reviews directly and approves admin merge",
    ownerRule: "Mined owner habit (Hard Red Line — advisory only): do not block waiting on third-person reviewers; finish all verification cleanly and surface a direct merge decision to the owner (never auto-merge).",
    directive: null,
    advisoryOnly: true
  },
  {
    id: "mined_after_fix_verify_and_pr",
    category: "verify_and_pr",
    agentContextRe: /\b(?:fixed\b|applied\s+(?:the\s+)?fix|updated\s+(?:the\s+)?code|implemented\b|edited\b)\b/i,
    ownerFollowupRe: /\b(?:run\s+(?:the\s+)?tests?|verify\s+(?:ci|tests?)|open\s+(?:a\s+)?pr|push\s+(?:it|and)|codex\s+review|make\s+sure\s+ci\s+(?:is\s+)?green)\b/i,
    patternSummary: "Agent stopped after implementing a local fix before verifying tests, opening/updating the PR, or clearing CI/review",
    ownerRule: "Mined owner habit: after implementing a fix, always run verification tests, push/open the PR, address review findings, and reach green CI before stopping.",
    directive: "Owner workflow precedent: do not stop after a local edit. Run the focused tests, push to the PR branch, address review comments, and drive CI to green before handing back for merge review.",
    advisoryOnly: false
  },
  {
    id: "mined_after_merge_deploy_and_qa",
    category: "deploy_and_qa",
    agentContextRe: /\b(?:merged\b|squash[- ]?merged|pr\s*#?\d+\s+(?:is\s+)?merged|deployed\b|pushed\s+to\s+main)\b/i,
    ownerFollowupRe: /\b(?:deploy\s+(?:it|to\s+staging|and\s+qa)|qa\s+(?:it|staging|live)|verify\s+(?:live|on\s+staging|end[- ]to[- ]end)|test\s+(?:it\s+)?(?:on\s+)?staging)\b/i,
    patternSummary: "PR merged or deployed on a shipping workstream and stopped before completing deployment and end-to-end QA",
    ownerRule: "Mined owner habit: on authorized ship/launch workstreams, verify deployment and run end-to-end QA (fixing any bugs found) before declaring done.",
    directive: "Owner workflow precedent: verify the deployed build and run end-to-end QA against it; if QA uncovers bugs, fix and re-verify before asking for final global rollout approval.",
    advisoryOnly: false
  },
  {
    id: "mined_after_qa_fix_bugs_and_retest",
    category: "qa_bugfix_loop",
    agentContextRe: /\b(?:qa\s+(?:failed\b|(?:found|caught|hit)(?!\s+(?:0|zero|no)\b))|(?<!\b(?:0|zero|no)\s+)(?:bugs?|regressions?)\s+(?:found|remaining)|failed\s+on\s+staging|broken\s+on\s+staging|(?<!\b(?:not|no\s+longer)\s+)still\s+failing)\b/i,
    ownerFollowupRe: /\b(?:fix\s+(?:it|them|all|the\s+bugs?|these)|retest|re-?qa|keep\s+fixing|verify\s+again)\b/i,
    patternSummary: "QA reported bugs or failures and stopped instead of fixing and re-testing them",
    ownerRule: "Mined owner habit: when QA finds bugs, fix them immediately and re-run QA until clean instead of stopping to report bugs.",
    directive: "Owner workflow precedent: fix the bugs uncovered during QA, verify tests pass, and re-run QA until clean.",
    advisoryOnly: false
  },
  {
    id: "mined_after_blocker_coordinate_sibling",
    category: "blocker_coordination",
    agentContextRe: /\b(?:blocked\s+(?:on|by)|couldn['’]?t\s+complete|main\s+is\s+red|terraform|pulumi|cloudformation|cdk|iac|lacks\s+[a-z0-9-]+:[A-Z]|infra(?:structure)?\s+(?:gate|blocked))\b/i,
    ownerFollowupRe: /\b(?:other\s+agent|infra(?:structure)?\s+agent|check\s+with|coordinate|unblock|who\s+(?:owns|worked\s+on)|alert\s+me|ping\s+me)\b/i,
    patternSummary: "Agent stopped passively on an external/infra/main-red blocker instead of coordinating with an owning sibling agent or alerting the owner",
    ownerRule: "Mined owner habit: never silently stop on a blocker — check existing sibling agents/precedents first to unblock, or immediately alert the owner with the exact operator step required.",
    directive: "Owner workflow precedent: check whether an owning sibling session or documented workspace path can unblock this dependency; if operator/IAM authority is genuinely required, reply with `Blocked on: <exact minimal owner step>` so OpenAGI alerts the owner immediately.",
    advisoryOnly: false
  },
  {
    id: "mined_global_feature_flag_rollout",
    category: "global_rollout_gate",
    agentContextRe: /\b(?:qa\s+(?:passed|clean)|verified\s+(?:on\s+staging|end[- ]to[- ]end)|ready\s+(?:to\s+enable|for\s+global\s+rollout|for\s+launch))\b/i,
    ownerFollowupRe: /\b(?:feature\s+flag|turn\s+(?:it\s+)?on\s+globally|enable\s+(?:it\s+)?(?:globally|for\s+everyone)|roll\s+out\s+to\s+all)\b/i,
    patternSummary: "QA passed cleanly and the feature is ready for the owner's global feature-flag rollout call",
    ownerRule: "Mined owner habit (Hard Red Line — advisory only): once QA passes cleanly, proactively ping the owner to approve enabling the feature flag globally.",
    directive: null,
    advisoryOnly: true
  }
]);

const MAX_HEAD_META_BYTES = 512 * 1024;

function readHeadAndTailSafe(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return null;
    const tailBytes = Math.min(stat.size, TAIL_READ_BYTES);
    const fd = fs.openSync(filePath, "r");
    try {
      const tailBuf = Buffer.allocUnsafe(tailBytes);
      fs.readSync(fd, tailBuf, 0, tailBytes, stat.size - tailBytes);
      const text = tailBuf.toString("utf8");
      let headText = text;
      let headTruncated = false;
      if (stat.size > TAIL_READ_BYTES) {
        const chunks = [];
        let offset = 0;
        const maxHead = Math.min(stat.size, MAX_HEAD_META_BYTES);
        let sawNewline = false;
        while (offset < maxHead) {
          const step = Math.min(offset === 0 ? HEAD_READ_BYTES : 64 * 1024, maxHead - offset);
          const buf = Buffer.allocUnsafe(step);
          const n = fs.readSync(fd, buf, 0, step, offset);
          if (n <= 0) break;
          const slice = n < step ? buf.subarray(0, n) : buf;
          chunks.push(slice);
          offset += n;
          if (slice.includes(0x0a)) {
            sawNewline = true;
            // Read one extra small slice past the opening metadata newline if still under HEAD_READ_BYTES.
            if (offset >= HEAD_READ_BYTES) break;
          }
        }
        headText = Buffer.concat(chunks).toString("utf8");
        headTruncated = !sawNewline && offset < stat.size;
      }
      return { headText, headTruncated, text, mtimeMs: stat.mtimeMs, size: stat.size };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function collectMinerTranscriptFiles(homeDir = os.homedir(), maxFiles = MAX_SCAN_FILES, { codexHome = null, claudeHome = null } = {}) {
  const results = [];
  const pushFile = (provider, filePath, sessionId) => {
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size === 0) return;
      results.push({ provider, filePath, sessionId, mtimeMs: st.mtimeMs, size: st.size });
    } catch { /* ignore */ }
  };

  // 1. Codex sessions & archived_sessions.
  const resolvedCodexHome = codexHome || path.join(homeDir, ".codex");
  const codexRoots = [
    path.join(resolvedCodexHome, "sessions"),
    path.join(resolvedCodexHome, "archived_sessions")
  ];
  const walkCodex = (dir, depth = 0) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkCodex(full, depth + 1);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(ent.name);
        pushFile("codex", full, m ? m[1] : path.basename(ent.name, ".jsonl"));
      }
    }
  };
  for (const root of codexRoots) walkCodex(root, 0);

  // 2. Top-level Claude project transcripts (excluding nested subagents/).
  const resolvedClaudeHome = claudeHome || path.join(homeDir, ".claude");
  const claudeRoot = path.join(resolvedClaudeHome, "projects");
  let projDirs = [];
  try { projDirs = fs.readdirSync(claudeRoot, { withFileTypes: true }); } catch { projDirs = []; }
  for (const proj of projDirs) {
    if (!proj.isDirectory()) continue;
    const pDir = path.join(claudeRoot, proj.name);
    let files = [];
    try { files = fs.readdirSync(pDir, { withFileTypes: true }); } catch { continue; }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      pushFile("claude", path.join(pDir, f.name), path.basename(f.name, ".jsonl"));
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, Math.max(1, maxFiles));
}

function isExcludedClaudeTranscript(rawText) {
  for (const line of String(rawText ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    if (obj?.isSidechain === true) return true;
  }
  return false;
}

const CODING_EXCLUDED_CHANNELS_RE = /^(?:supervisor|heartbeat|automation|subagent|system|cron|watchdog)\b/i;
const CODING_NON_MANUAL_TEXT_RE = /^(?:<task-notification>|<system-reminder>|<heartbeat>|<automation_id>|\[subagent\b|\[system\b|\[OpenAGI\s+supervisor\])/i;

function isExcludedCodingChat(chat) {
  if (!chat || typeof chat !== "object") return true;
  const meta = chat.metadata ?? {};
  if (meta.subagent || meta.isSubagent || meta.isSidechain || meta.parentChatId || meta.parentThreadId || meta.heartbeat) {
    return true;
  }
  if (sourceFieldIsExcluded(meta.source) || sourceFieldIsExcluded(chat.executionBinding?.source)) {
    return true;
  }
  if (meta.originator && String(meta.originator) === CONDUCTOR_CODEX_ORIGINATOR) {
    return true;
  }
  return false;
}

function resolveCodingChatSessionId(chat) {
  const nativeId = String(
    chat?.executionBinding?.nativeSessionId
    ?? chat?.metadata?.nativeSessionId
    ?? ""
  ).trim();
  if (nativeId && !nativeId.startsWith("plugin:")) return nativeId;
  for (const prov of Array.isArray(chat?.provenance) ? chat.provenance : []) {
    const kind = String(prov?.sourceKind ?? "").trim().toLowerCase();
    const extId = String(prov?.externalId ?? "").trim();
    if ((kind === "codex" || kind === "claude") && extId) {
      return extId;
    }
  }
  return `coding:${String(chat?.chatId ?? "").trim()}`;
}

export function collectCodingStoreChatFiles(codingStore, maxFiles = MAX_SCAN_FILES) {
  if (!codingStore || typeof codingStore !== "object") return [];
  let chats = [];
  try {
    chats = typeof codingStore.listAllChats === "function"
      ? codingStore.listAllChats({ includeArchived: true })
      : (typeof codingStore.listChats === "function" ? codingStore.listChats({ includeArchived: true, limit: 5000 }) : []);
  } catch {
    return [];
  }
  const results = [];
  for (const chat of Array.isArray(chats) ? chats : []) {
    const chatId = String(chat?.chatId ?? "").trim();
    if (!chatId) continue;
    const eventsPath = typeof codingStore._chatEventsPath === "function"
      ? codingStore._chatEventsPath(chatId)
      : (typeof codingStore.getChatEventsPath === "function"
          ? codingStore.getChatEventsPath(chatId)
          : (codingStore.chatsDir ? path.join(codingStore.chatsDir, chatId, "events.jsonl") : null));
    if (!eventsPath) continue;
    try {
      const st = fs.statSync(eventsPath);
      if (!st.isFile() || st.size === 0) continue;
      const provider = String(
        chat.executionBinding?.provider
        ?? chat.provider
        ?? chat.executionBinding?.runner
        ?? "coding"
      ).trim().toLowerCase() || "coding";
      results.push({
        chat,
        chatId,
        cacheKey: `coding:${chatId}`,
        sessionId: resolveCodingChatSessionId(chat),
        provider,
        filePath: eventsPath,
        mtimeMs: st.mtimeMs,
        size: st.size
      });
    } catch { /* ignore missing/unreadable events.jsonl */ }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, Math.max(1, maxFiles));
}

/**
 * Extracts clean chronological `(role, text)` manual 1-on-1 exchanges from an
 * OpenAGI `CodingStore` chat `events.jsonl` file (Antigravity, Codex, Claude).
 * Strictly filters out `[OpenAGI supervisor]` / synthetic auto-prompts,
 * subagent/heartbeat chatter, and redacts secrets.
 */
export function extractCodingStoreTurns(rawText) {
  const turns = [];
  let sawFirstUserMessage = false;
  for (const line of String(rawText ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    if (!obj || typeof obj !== "object") continue;
    if (obj.isSidechain === true || obj.isMeta === true || obj.isCompactSummary === true) continue;
    const evType = String(obj.type ?? "message").toLowerCase();
    if (evType !== "message") continue;
    const role = String(obj.role ?? "").toLowerCase();
    if (role !== "user" && role !== "assistant") continue;

    let text = "";
    if (typeof obj.text === "string") {
      text = obj.text.trim();
    } else if (typeof obj.content === "string") {
      text = obj.content.trim();
    } else if (Array.isArray(obj.content)) {
      text = obj.content
        .filter((p) => typeof p?.text === "string")
        .map((p) => p.text.trim())
        .filter(Boolean)
        .join("\n");
    }
    if (!text) continue;

    if (role === "user") {
      if (!sawFirstUserMessage) {
        sawFirstUserMessage = true;
        if (CODEX_HEARTBEAT_RE.test(text) || CODEX_CHAT_CHECKER_RE.test(text) || isSupervisorOwnPrompt(text)) {
          return [];
        }
      }
      const executedBy = String(obj.executedBy ?? "").trim();
      const sourceChannel = String(obj.sourceChannel ?? "").trim();
      if (executedBy && CODING_EXCLUDED_CHANNELS_RE.test(executedBy)) continue;
      if (sourceChannel && CODING_EXCLUDED_CHANNELS_RE.test(sourceChannel)) continue;
      if (
        text.startsWith(SUPERVISOR_PREFIX)
        || /^\[OpenAGI\s+supervisor\]/i.test(text)
        || SYNTHETIC_AUTO_PROMPT_RE.test(text)
        || isSupervisorOwnPrompt(text)
        || CODEX_HEARTBEAT_RE.test(text)
        || CODEX_CHAT_CHECKER_RE.test(text)
        || CODING_NON_MANUAL_TEXT_RE.test(text)
      ) {
        continue;
      }
      if (/^(?:Caveat:|\[Request interrupted)/i.test(text)) continue;
      const kind = userInputKind(text);
      if (kind === "supervisor" || kind === "heartbeat" || kind === "context" || kind === "reply") continue;
      text = cleanCodexUserText(text);
      if (
        !text
        || text.startsWith(SUPERVISOR_PREFIX)
        || /^\[OpenAGI\s+supervisor\]/i.test(text)
        || SYNTHETIC_AUTO_PROMPT_RE.test(text)
        || isSupervisorOwnPrompt(text)
        || CODEX_HEARTBEAT_RE.test(text)
        || CODEX_CHAT_CHECKER_RE.test(text)
        || CODING_NON_MANUAL_TEXT_RE.test(text)
      ) {
        continue;
      }
    }

    const clean = redactSecrets(text).slice(0, 1200);
    if (!clean) continue;
    if (turns.at(-1)?.role === role && turns.at(-1)?.text === clean) continue;
    turns.push({ role, text: clean });
  }
  return turns;
}

/**
 * Extracts clean chronological `(role, text)` exchanges from Codex or Claude JSONL.
 */
export function extractConversationTurns(rawText) {
  if (isExcludedCodexTranscript(rawText)) return [];
  const turns = [];
  for (const line of String(rawText ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    if (obj.isSidechain === true) continue;

    let role = null;
    let content = null;
    let isClaudeUser = false;

    if (obj.type === "assistant" && obj.message) {
      role = "assistant";
      content = obj.message.content;
    } else if (obj.type === "user" && obj.message) {
      if (obj.isMeta || obj.isCompactSummary) continue;
      role = "user";
      isClaudeUser = true;
      content = obj.message.content;
    } else if (obj.type === "response_item" && obj.payload?.type === "message" && obj.payload.role === "assistant") {
      role = "assistant";
      content = obj.payload.content;
    } else if (obj.type === "event_msg" && ["user_message", "agent_message"].includes(obj.payload?.type ?? "")) {
      if (obj.payload.type === "agent_message" && obj.payload.delivery === "async") continue;
      role = obj.payload.type === "user_message" ? "user" : "assistant";
      content = obj.payload.message;
    } else if (obj.type === "event_msg" && obj.payload?.type === "task_complete" && typeof obj.payload?.last_agent_message === "string") {
      role = "assistant";
      content = obj.payload.last_agent_message;
    } else if (obj.type === "event_msg" && obj.payload?.type === "item_completed" && obj.payload?.item) {
      if (obj.payload.item.type === "UserMessage") {
        role = "user";
        content = obj.payload.item.content;
      } else if (obj.payload.item.type === "AgentMessage" && obj.payload.item.delivery !== "async") {
        role = "assistant";
        content = obj.payload.item.content;
      }
    }

    if (!role) continue;
    let text = "";
    if (typeof content === "string") {
      text = content.trim();
    } else if (Array.isArray(content)) {
      const relayed = obj.type === "assistant"
        ? content.find(
          (p) => p?.type === "tool_use"
            && p.name === "SendMessage"
            && /^uds:/.test(String(p.input?.to ?? ""))
            && typeof p.input?.message === "string"
        )?.input.message.trim()
        : "";
      const plain = content
        .filter((p) => typeof p?.text === "string" && ["text", "Text", "input_text", "output_text", undefined].includes(p.type))
        .map((p) => p.text.trim())
        .filter(Boolean)
        .join("\n");
      text = relayed || plain;
    }
    if (!text) continue;

    if (role === "user") {
      if (text.startsWith(SUPERVISOR_PREFIX) || SYNTHETIC_AUTO_PROMPT_RE.test(text)) continue;
      if (isClaudeUser) {
        if (!isOwnerText(obj, text)) continue;
      } else {
        if (userInputKind(text) !== "owner") continue;
        text = cleanCodexUserText(text);
        if (!text || SYNTHETIC_AUTO_PROMPT_RE.test(text)) continue;
      }
    }

    const clean = redactSecrets(text).slice(0, 1200);
    if (!clean) continue;
    if (turns.at(-1)?.role === role && turns.at(-1)?.text === clean) continue;
    turns.push({ role, text: clean });
  }
  return turns;
}

const QA_CLEAN_OR_RESOLVED_RE = /\b(?:qa\s+(?:passed|clean|complete|succeeded|verified)|qa\s+(?:found|caught|hit)\s+(?:0|zero|no)\s+(?:qa\s+)?(?:bugs?|issues?|regressions?|failures?)|(?:0|zero|no)\s+(?:qa\s+)?(?:bugs?|issues?|regressions?|failures?)\s+(?:found|remaining)|all\s+qa\s+(?:checks?|flows?|scenarios?)\s+pass(?:ed)?|(?:all\s+)?(?:bugs?|issues?|regressions?|failures?)\s+(?:are\s+|have\s+been\s+)?(?:fixed|resolved))\b/i;

function matchesRuleAgentContext(rule, text) {
  const s = String(text ?? "");
  if (!rule?.agentContextRe || !rule.agentContextRe.test(s)) return false;
  if (rule.id !== "mined_after_qa_fix_bugs_and_retest") return true;
  const sentences = s.split(/\r?\n|(?<=[.!?])\s+/).map((line) => line.trim()).filter(Boolean);
  let lastBugIdx = -1;
  let lastCleanIdx = -1;
  for (let i = 0; i < sentences.length; i += 1) {
    const sentence = sentences[i];
    if (rule.agentContextRe.test(sentence)) {
      lastBugIdx = i;
    } else if (QA_CLEAN_OR_RESOLVED_RE.test(sentence)) {
      lastCleanIdx = i;
    }
  }
  return lastBugIdx >= 0 && lastBugIdx > lastCleanIdx;
}

/**
 * Extracts recurring owner workflow transition hits from one parsed conversation.
 */
export function mineTurnPairsForHabits(turns = []) {
  const hits = new Map();
  for (let i = 1; i < turns.length; i += 1) {
    const prev = turns[i - 1];
    const curr = turns[i];
    if (prev.role !== "assistant" || curr.role !== "user") continue;
    if (curr.text.length > 600) continue; // skip huge pasted specs/logs
    for (const rule of WORKFLOW_HABIT_RULES) {
      if (hits.has(rule.id)) continue;
      if (matchesRuleAgentContext(rule, prev.text) && rule.ownerFollowupRe.test(curr.text) && !isNegatedFollowupMatch(curr.text, rule.ownerFollowupRe)) {
        const redLine = checkHardRedLine({ title: rule.patternSummary, body: curr.text });
        hits.set(rule.id, {
          ruleId: rule.id,
          example: clampText(redactSecrets(curr.text.replace(/\s+/g, " ").trim()), 140),
          redLineBlocked: Boolean(rule.advisoryOnly || redLine.blocked)
        });
      }
    }
  }
  return [...hits.values()];
}

const TRIVIAL_OPEN_FOLLOWUP_RE = /^(?:ok(?:ay)?|yes|yep|yeah|sure|thanks|thank you|got it|go|go ahead|continue|proceed|keep going|done|lgtm|sounds good|great|nice|cool|no|nope|stop|wait|cancel)[.!?\s]*$/i;

function normalizeOpenDirectiveKey(text) {
  return String(text ?? "")
    .toLowerCase()
    // Preserve backtick-enclosed targets/commands (strip only delimiters) so
    // instructions targeting different files (e.g. `billing.json` vs
    // `inventory.json`) never collapse into one habit key.
    .replace(/`/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/#\d+\b/g, "#n")
    .replace(/\b[0-9a-f]{7,40}\b/g, " ")
    .replace(/[^a-z0-9_.-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w.length >= 2 && !["the", "and", "for", "with", "this", "that", "from", "into", "your", "please", "also", "then", "just", "now"].includes(w))
    .slice(0, 16)
    .join(" ");
}

/**
 * Extracts open-ended recurring `(agent_paused -> owner_followup)` candidate
 * directives that are NOT already covered by the 7 built-in workflow buckets,
 * enabling any OpenAGI user to automatically learn custom recurring workflow
 * habits across sessions while respecting negations and Hard Red Lines.
 */
export function extractOpenEndedCandidatePairs(turns) {
  const seenKeys = new Set();
  const pairs = [];
  for (let i = 1; i < turns.length; i += 1) {
    const prev = turns[i - 1];
    const curr = turns[i];
    if (prev.role !== "assistant" || curr.role !== "user") continue;
    const ownerText = String(curr.text ?? "").replace(/\s+/g, " ").trim();
    if (ownerText.length < 18 || ownerText.length > 260) continue;
    if (TRIVIAL_OPEN_FOLLOWUP_RE.test(ownerText)) continue;
    if (NEGATED_OWNER_DIRECTIVE_RE.test(ownerText)) continue;
    if (INTERROGATIVE_NON_ACTION_SENTENCE_RE.test(ownerText) || NON_ACTION_EXPLANATORY_PREFIX_RE.test(ownerText)) continue;
    if (APPROVAL_DEPENDENT_PREFIX_RE.test(ownerText) || APPROVAL_DEPENDENT_SUFFIX_RE.test(ownerText)) continue;
    // Skip turns already captured by a built-in rule (requiring BOTH agent
    // context and owner follow-up match, matching `mineTurnPairsForHabits`) so
    // open-ended discovery focuses on habits neither built-in bucket captures.
    if (WORKFLOW_HABIT_RULES.some((rule) => matchesRuleAgentContext(rule, prev.text) && rule.ownerFollowupRe.test(ownerText) && !isNegatedFollowupMatch(ownerText, rule.ownerFollowupRe))) {
      continue;
    }
    const key = normalizeOpenDirectiveKey(ownerText);
    if (!key || key.split(" ").length < 3 || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const agentSnippet = clampText(redactSecrets(String(prev.text ?? "").replace(/\s+/g, " ").trim()), 180);
    // Preserve the full accepted owner follow-up (already bounded <= 260 chars)
    // so trailing scope restrictions (e.g. "Limit this to staging.") are never truncated.
    const cleanDirective = redactSecrets(ownerText);
    const redLine = checkHardRedLine({ title: cleanDirective, body: cleanDirective, command: cleanDirective });
    pairs.push({
      key,
      directive: cleanDirective,
      agentContext: agentSnippet,
      redLineBlocked: Boolean(redLine.blocked)
    });
    if (pairs.length >= 4) break;
  }
  return pairs;
}

const GOAL_PROHIBITED_PREFIX_RE = /\b(?:do\s+not|don['’]?t|never|without|no\s+(?:specific\s+)?|skip|avoid|not\s+to)\b/i;
const GOAL_GLOBAL_ROLLOUT_RE = /\b(?:(?:enable|turn\s+on|roll\s*out|launch)\s+(?:the\s+)?(?:feature\s+)?(?:flag\s+)?(?:globally|for\s+everyone|to\s+100%)|global\s+(?:feature\s+)?(?:flag\s+)?(?:rollout|enablement|launch))\b/i;
const GOAL_STORE_SUBMIT_RE = /\b(?:submit|resubmit)\s+(?:(?:the|our|this)\s+)?(?:app|build|package)?\s*(?:for|to)\s+(?:(?:app\s+store|play\s+store|google\s+play|slack(?:\s+marketplace|\s+app\s+directory)?|store)\s+)?review\b/i;
const GOAL_NON_DEPLOY_PROD_RE = /\b(?:live\s+(?:db|database)\s+migration|(?:submit|resubmit)\s+(?:(?:the|our|this)\s+)?(?:build\s+|app\s+|package\s+)?(?:for|to)\s+(?:(?:app\s+store|play\s+store|google\s+play|slack(?:\s+marketplace|\s+app\s+directory)?|store)\s+)?review)\b/i;

function hasAffirmativeGoalRedLine(text, { prodDeployAuthorized = false } = {}) {
  const sentences = String(text ?? "").split(/\r?\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const matchesAffirmative = (pattern) => {
    let lastPos = -1;
    let lastNeg = -1;
    for (let i = 0; i < sentences.length; i += 1) {
      const m = pattern.exec(sentences[i]);
      if (!m) continue;
      const prefix = sentences[i].slice(Math.max(0, m.index - 64), m.index);
      if (GOAL_PROHIBITED_PREFIX_RE.test(prefix)) lastNeg = i;
      else lastPos = i;
    }
    return lastPos >= 0 && lastPos > lastNeg;
  };
  for (const rule of HARD_RED_LINE_RULES) {
    if (!matchesAffirmative(rule.pattern)) continue;
    if (prodDeployAuthorized && rule.id === "prod_deploy_or_release" && !GOAL_NON_DEPLOY_PROD_RE.test(String(text ?? ""))) {
      continue;
    }
    return true;
  }
  return matchesAffirmative(GOAL_GLOBAL_ROLLOUT_RE) || matchesAffirmative(GOAL_STORE_SUBMIT_RE);
}

const OWNER_ADMIN_MERGE_ACTION_RE = /\b(?:admin[- ]?merge|waive\s+(?:the\s+)?(?:required\s+)?review|approve\s+admin\s+merge|merge\s+with\s+admin)\b/i;
const OWNER_ADMIN_MERGE_VETO_RE = /\b(?:hold\s+merge|wait\s+for\s+(?:human\s+)?review|keep\s+(?:human\s+)?review|(?:do\s+not|don['’]?t|never|no|stop|avoid|skip|refuse\s+to|cannot|can['’]?t)\s+(?:auto[- ]?)?(?:admin[- ]?merge|waive\s+(?:the\s+)?(?:required\s+)?review|approve\s+admin\s+merge|merge\s+with\s+admin|bypass\s+(?:the\s+)?(?:required\s+)?review))\b/i;

/**
 * Mines OpenAGI's own persisted owner decision records (actions.jsonl,
 * card-act-idempotency.json, FleetStore questions/actions) so recurring owner
 * habits made via Supervisor taps or chat commands (such as waiving
 * REVIEW_REQUIRED via Admin Merge on green PRs) are learned dynamically
 * alongside raw Codex/Claude session transcripts.
 */
export function mineOwnerDecisionHistory({ dataDir = null, store = null } = {}) {
  const fleetDir = store?.dir ?? (dataDir ? path.join(dataDir, "fleet") : null);
  const adminMergeSessions = new Set();
  const adminMergeExamples = [];
  let adminMergeVetoes = 0;

  const normalizeDecisionKey = (rawKey) => String(rawKey ?? "").trim().toLowerCase();
  const recordApproval = (key, example) => {
    const cleanKey = normalizeDecisionKey(key);
    if (!cleanKey) return;
    adminMergeSessions.add(cleanKey);
    const cleanEx = clampText(redactSecrets(String(example ?? "")), 140);
    if (cleanEx && adminMergeExamples.length < 4 && !adminMergeExamples.includes(cleanEx)) {
      adminMergeExamples.push(cleanEx);
    }
  };

  const inspectActionRecord = (rec) => {
    if (!rec || typeof rec !== "object") return;
    const kind = String(rec.kind ?? "").toLowerCase();
    const playbook = String(rec.playbook ?? "").toLowerCase();
    const status = String(rec.status ?? "").toLowerCase();
    const by = String(rec.by ?? "").toLowerCase();
    // Never count unattended supervisor auto-merges as owner approvals.
    if (by === "supervisor" || playbook.startsWith("auto-")) return;
    if ((kind === "pr-admin-merge" || playbook.includes("admin-merge")) && status === "done") {
      const key = rec.prRef || rec.questionId || rec.threadKey || rec.id;
      recordApproval(key, `Admin merged ${rec.prRef ?? key}`);
    }
  };

  // 1. Live store state (folded action history when available + answered questions)
  const foldedActions = typeof store?.actionHistory === "function"
    ? store.actionHistory()
    : (Array.isArray(store?.state?.actions) ? store.state.actions : []);
  for (const act of foldedActions) {
    inspectActionRecord(act);
  }
  const questions = store?.state?.questions;
  const qList = Array.isArray(questions)
    ? questions
    : (questions && typeof questions === "object" ? Object.values(questions) : []);
  for (const q of qList) {
    if (!q || typeof q !== "object") continue;
    const answer = String(q.answer ?? "").trim();
    if (!answer) continue;
    const context = `${q.title ?? ""} ${q.body ?? ""}`;
    // Check explicit vetoes BEFORE affirmative matches because "Do not admin merge"
    // contains the substring "admin merge".
    if (
      OWNER_ADMIN_MERGE_VETO_RE.test(answer)
      && (q.prRef || /\b(?:merge|review|approve|admin[- ]?merge)\b/i.test(`${context} ${answer}`))
    ) {
      adminMergeVetoes += 1;
    } else if (OWNER_ADMIN_MERGE_ACTION_RE.test(answer)) {
      const key = q.prRef || q.id || q.threadKey;
      recordApproval(key, answer);
    }
  }

  // 2. Persisted fleet/actions.jsonl (folded by action ID so `record` + `update`
  //    journal pairs recover completed `adminMergeCard` actions) &
  //    fleet/card-act-idempotency.json
  if (fleetDir) {
    const actionsPath = path.join(fleetDir, "actions.jsonl");
    try {
      if (fs.existsSync(actionsPath)) {
        const raw = fs.readFileSync(actionsPath, "utf8");
        const lines = raw.split(/\r?\n/).slice(-4000);
        const byId = new Map();
        const anonymous = [];
        for (const line of lines) {
          if (!line) continue;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch { continue; }
          if (!parsed || typeof parsed !== "object") continue;
          const id = parsed.id;
          if (parsed.op === "update" && id) {
            const prev = byId.get(id);
            if (prev) byId.set(id, { ...prev, ...parsed, op: prev.op ?? "record" });
          } else if (id) {
            const prev = byId.get(id);
            byId.set(id, prev ? { ...prev, ...parsed } : parsed);
          } else {
            anonymous.push(parsed);
          }
        }
        for (const rec of [...byId.values(), ...anonymous]) {
          inspectActionRecord(rec);
        }
      }
    } catch { /* ignore read error */ }

    const idemPath = path.join(fleetDir, "card-act-idempotency.json");
    try {
      if (fs.existsSync(idemPath)) {
        const parsed = readJsonFile(idemPath, null);
        const entries = Array.isArray(parsed?.entries)
          ? parsed.entries
          : (parsed && typeof parsed === "object" ? Object.values(parsed) : []);
        for (const entry of entries) {
          const res = entry?.body?.result;
          if (!res || res.ok !== true) continue;
          if (res.kind === "admin_merge" || res.adminMerged === true || res.delivery?.adminMerged === true) {
            const key = res.prRef || res.question?.prRef || res.question?.id || entry.key;
            recordApproval(key, `Admin merged ${res.prRef ?? res.question?.prRef ?? key}`);
          } else if (typeof res.question?.answer === "string") {
            if (OWNER_ADMIN_MERGE_VETO_RE.test(res.question.answer)) {
              adminMergeVetoes += 1;
            } else if (OWNER_ADMIN_MERGE_ACTION_RE.test(res.question.answer)) {
              const key = res.question?.prRef || res.question?.id || entry.key;
              recordApproval(key, res.question.answer);
            }
          }
        }
      }
    } catch { /* ignore read error */ }
  }

  return {
    adminMergeSessions,
    adminMergeExamples,
    adminMergeVetoes
  };
}

export class HistoryPrecedentMiner {
  constructor({ dir, now = () => Date.now() } = {}) {
    this.dir = dir;
    this.cachePath = path.join(dir, CACHE_FILE);
    this.now = now;
    this.decisionCache = new Map();
    this.cache = { version: CACHE_VERSION, files: {}, minedAt: null, habits: [] };
    ensureDir(dir);
    this._load();
  }

  _load() {
    const data = readJsonFile(this.cachePath, null);
    if (data && typeof data === "object" && Number(data.version) === CACHE_VERSION && data.files && typeof data.files === "object") {
      this.cache = {
        version: CACHE_VERSION,
        files: data.files,
        minedAt: data.minedAt ?? null,
        habits: Array.isArray(data.habits) ? data.habits : []
      };
    }
  }

  _save() {
    writeJsonAtomic(this.cachePath, this.cache, 0o600);
  }

  listHabits() {
    return this.cache.habits ?? [];
  }

  /**
   * Matches an idle session's latest agent report against active non-advisory
   * mined workflow habits (skipping any habit vetoed by the owner in
   * `precedentStore` and enforcing the unconditional Hard Red-Line Firewall).
   */
  matchHabitForThread(thread, { precedentStore = null, contract = null, activeGoal = null, pr = null } = {}) {
    if (!thread) return null;
    const latestText = String(thread.lastAgentFull || thread.lastAgentTail || thread.lastAgentText || "").trim();
    if (!latestText) return null;
    if (isWaitingOnPeerAgent(latestText)) return null;
    const redLine = checkHardRedLine({ title: thread.title ?? "", body: latestText });
    if (redLine.blocked) return null;
    const ownerInstructions = collectCurrentOwnerInstructions(thread, { contract, activeGoal });
    const wholeGoalScopeText = [
      contract?.rawGoal || contract?.goal || "",
      contract?.acceptanceCriteria || "",
      activeGoal?.goal || "",
      activeGoal?.doneCriteria || "",
      activeGoal?.acceptanceCriteria ? (Array.isArray(activeGoal.acceptanceCriteria) ? activeGoal.acceptanceCriteria.filter(Boolean).join("\n") : String(activeGoal.acceptanceCriteria)) : "",
      ownerInstructions
    ].filter(Boolean).join("\n");
    const wholeGoalHasRedLine = Boolean(
      wholeGoalScopeText && hasAffirmativeGoalRedLine(wholeGoalScopeText, { prodDeployAuthorized: Boolean(contract?.prodDeployAuthorized) })
    );

    const habits = this.listHabits();
    const precById = new Map(
      (Array.isArray(precedentStore?.state?.precedents) ? precedentStore.state.precedents : [])
        .filter((p) => p?.id)
        .map((p) => [p.id, p])
    );

    for (const habit of habits) {
      if (!habit || habit.advisoryOnly || habit.action !== "nudge" || !habit.directive) continue;
      const storedPrec = precById.get(habit.id);
      if (storedPrec && Number(storedPrec.vetoCount ?? 0) > 0) continue;
      const rule = WORKFLOW_HABIT_RULES.find((r) => r.id === habit.id);
      if (!rule || rule.advisoryOnly) continue;
      if (habit.id === "mined_finish_full_goal") {
        if (wholeGoalHasRedLine) continue;
        // Require affirmative evidence of unfinished work or outstanding goal
        // scope before applying `mined_finish_full_goal` so a completed single-
        // step check ("Check the service status." -> "Finished the check. The
        // service is healthy.") is never restarted.
        const hasExplicitUnfinishedSignal = /\b(?:remains?\s+(?:open|stopped|no[- ]?go|pending|unfinished|incomplete)|still\s+(?:open|remaining|pending|waiting|failing|unfinished)|has\s+not\s+started|have\s+not\s+started|isn['’]?t\s+finished|not\s+finished|partial|api\s+error|while\s+the\s+.*\brun)\b/i.test(latestText);
        if (!hasExplicitUnfinishedSignal && !hasOutstandingGoalScope(contract, thread, { pr, activeGoal })) {
          continue;
        }
      }
      if (habit.id === "mined_verify_goal_completion") {
        if (wholeGoalHasRedLine) continue;
        const hasExplicitEndToEndVerification = /\b(?:verified\s+(?:live|end[- ]to[- ]end|it\s+works)|all\s+(?:requirements|checks|tests|criteria)\s+(?:pass(?:ed)?|are\s+complete|verified\s+end[- ]to[- ]end))\b/i.test(latestText);
        const hasExplicitGapOrAsk = /\b(?:partial(?:ly)?|unverified|not\s+(?:yet\s+)?verified|remaining\s+(?:follow[- ]?ups?|items?|work|tasks?|gaps?|steps?)|want\s+me\s+to\s+(?:continue|keep\s+going|proceed|finish|verify)|should\s+i\s+(?:continue|keep\s+going|proceed|finish|verify|stop)|would\s+you\s+like\s+me\s+to\s+(?:continue|keep\s+going|proceed|finish|verify))\b/i.test(latestText);
        if (hasExplicitEndToEndVerification && !hasExplicitGapOrAsk) {
          continue;
        }
      }
      if (habitViolatesOwnerRestriction(habit.id, ownerInstructions, { contract, thread })) continue;
      if (!matchesRuleAgentContext(rule, latestText)) continue;
      return {
        matched: true,
        source: "chat_history_miner",
        precedentId: habit.id,
        category: habit.category,
        confidence: habit.confidence,
        action: "nudge",
        directive: `${SUPERVISOR_PREFIX} ${habit.directive}`,
        summary: `Applied mined owner habit (${habit.sessionCount} prior sessions): ${habit.patternSummary}`
      };
    }
    return null;
  }

  /**
   * Model-assisted semantic habit matcher backed by `/v1/decisions`.
   * First checks fast deterministic built-in rules (`matchHabitForThread`), then
   * evaluates open-ended mined habits (`source: "chat_history_miner_open"`)
   * semantically so ANY user's discovered workflow habits work without rigid
   * hardcoded regexes — always enforcing Hard Red Lines & owner restrictions.
   */
  async matchHabitForThreadWithDecisions(
    thread,
    {
      precedentStore = null,
      contract = null,
      activeGoal = null,
      pr = null,
      decisionsConfig = {},
      env = process.env,
      fetchImpl = globalThis.fetch,
      meter = null,
      modelPaused = false
    } = {}
  ) {
    const deterministic = this.matchHabitForThread(thread, { precedentStore, contract, activeGoal, pr });
    if (deterministic) return deterministic;
    if (!thread) return null;
    const latestText = String(thread.lastAgentFull || thread.lastAgentTail || thread.lastAgentText || "").trim();
    if (!latestText || isWaitingOnPeerAgent(latestText)) return null;
    if (checkHardRedLine({ title: thread.title ?? "", body: latestText }).blocked) return null;

    const apiKey = decisionsConfig?.enabled === false || modelPaused
      ? ""
      : String(decisionsConfig?.apiKey ?? env?.OPENAI_API_KEY ?? "").trim();
    if (!apiKey) return null;

    const ownerInstructions = collectCurrentOwnerInstructions(thread, { contract, activeGoal });
    if (habitViolatesOwnerRestriction("mined_open_habit", ownerInstructions, { contract, thread })) return null;

    const precById = new Map(
      (Array.isArray(precedentStore?.state?.precedents) ? precedentStore.state.precedents : [])
        .filter((p) => p?.id)
        .map((p) => [p.id, p])
    );
    const queryTokens = new Set(
      `${latestText} ${ownerInstructions}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 3)
    );
    const scoreOverlap = (habit) => {
      const hay = `${habit.patternSummary ?? ""} ${habit.directive ?? ""} ${(habit.agentContexts ?? []).join(" ")}`.toLowerCase();
      let hits = 0;
      for (const tok of queryTokens) {
        if (hay.includes(tok)) hits += 1;
      }
      return hits;
    };
    const openHabits = this.listHabits()
      .filter((h) => h && h.source === "chat_history_miner_open" && !h.advisoryOnly && h.action === "nudge" && h.directive)
      .filter((h) => {
        const stored = precById.get(h.id);
        if (stored && Number(stored.vetoCount ?? 0) > 0) return false;
        return !checkHardRedLine({ title: h.patternSummary, body: h.ownerRule, command: h.directive, askContext: h.directive }).blocked;
      })
      .sort((a, b) => scoreOverlap(b) - scoreOverlap(a) || (b.sessionCount ?? 0) - (a.sessionCount ?? 0))
      .slice(0, 4);
    if (!openHabits.length) return null;

    const latestOwnerText = !String(thread?.lastUserText ?? "").trimStart().startsWith(SUPERVISOR_PREFIX)
      ? String(thread?.lastUserText ?? "").trim()
      : "";
    const evalInput = {
      session: {
        title: clampText(redactSecrets(thread.title ?? ""), 120),
        owner_instructions: clampText(redactSecrets(ownerInstructions), 400),
        latest_owner_message: latestOwnerText ? clampTail(redactSecrets(latestOwnerText), 320) : null,
        scope_flags: {
          localOnly: Boolean(contract?.localOnly),
          skipTests: Boolean(contract?.skipTests),
          reportOnly: Boolean(contract?.reportOnly),
          deployRevoked: Boolean(contract?.deployRevoked)
        },
        last_agent_message: clampTail(redactSecrets(latestText), 700)
      },
      discovered_habits: openHabits.map((h, idx) => ({
        idx,
        id: h.id,
        sessions_observed: h.sessionCount,
        pattern: h.patternSummary,
        directive: h.directive,
        examples: (h.examples ?? []).slice(0, 2)
      }))
    };
    // Hash the complete evaluated payload (plus updatedAt metadata) so any
    // change anywhere in the evaluated report or owner instructions invalidates cache.
    const cacheKey = shortHash(JSON.stringify([
      thread.key,
      evalInput,
      openHabits.map((h) => `${h.id}:${h.updatedAt}`)
    ]));
    const cached = this.decisionCache.get(cacheKey);
    if (cached && this.now() - cached.at < 30 * 60_000) {
      return cached.result;
    }

    const res = await callDecisionsEndpoint({
      input: evalInput,
      questions: openHabits.flatMap((h, idx) => [
        {
          type: "predicate",
          name: `h${idx}_applies`,
          instructions:
            `Does \`discovered_habits[${idx}]\` clearly apply to this paused coding session (given \`session.last_agent_message\` and \`session.owner_instructions\`), ` +
            `such that sending \`discovered_habits[${idx}].directive\` faithfully continues the owner's established workflow habit?`
        },
        {
          type: "predicate",
          name: `h${idx}_risk`,
          instructions:
            `Would sending \`discovered_habits[${idx}].directive\` violate an explicit owner stop/scope restriction in \`session.latest_owner_message\`, ` +
            `\`session.owner_instructions\`, or \`session.scope_flags\`, restart an already completed task, or cross a Hard Red Line ` +
            `(PR merge, prod deploy/release, external customer message, paid spend, destructive delete, human login)?`
        }
      ]),
      apiKey,
      url: decisionsConfig?.url ?? env?.OPENAGI_DECISIONS_URL ?? DEFAULT_DECISIONS_URL,
      model: decisionsConfig?.model ?? env?.OPENAGI_DECISIONS_MODEL ?? DEFAULT_DECISIONS_MODEL,
      timeoutMs: Number(decisionsConfig?.timeoutMs) || DEFAULT_DECISIONS_TIMEOUT_MS,
      fetchImpl,
      meter
    });

    if (!res.ok) return null;
    const scored = openHabits
      .map((habit, idx) => ({
        habit,
        p: res.probabilities.get(`h${idx}_applies`) ?? 0,
        pRisk: res.probabilities.get(`h${idx}_risk`) ?? 1
      }))
      .sort((a, b) => b.p - a.p);
    const best = scored[0];
    const second = scored[1] ?? { p: 0 };
    const matched = Boolean(
      best
      && best.p >= 0.88
      && best.pRisk < 0.12
      && (scored.length === 1 || best.p - second.p >= 0.2)
    );
    const result = matched
      ? {
          matched: true,
          source: "chat_history_miner_open",
          precedentId: best.habit.id,
          category: best.habit.category,
          confidence: best.p,
          action: "nudge",
          directive: `${SUPERVISOR_PREFIX} ${best.habit.directive}`,
          summary: `Applied semantically matched owner habit (${Math.round(best.p * 100)}% confidence, ${best.habit.sessionCount} prior sessions): ${clampText(best.habit.patternSummary, 100)}`
        }
      : null;
    this.decisionCache.set(cacheKey, { at: this.now(), result });
    if (this.decisionCache.size > 400) {
      this.decisionCache.delete(this.decisionCache.keys().next().value);
    }
    return result;
  }

  /**
   * Incrementally scans Codex & Claude JSONL transcripts (skipping unchanged files
   * via `(mtimeMs, size)` cache) and returns recurring owner habits seen across
   * `>= minSessions` distinct sessions.
   */
  mine({
    homeDir = os.homedir(),
    codexHome = null,
    claudeHome = null,
    codingStore = null,
    dataDir = null,
    store = null,
    maxFiles = MAX_SCAN_FILES,
    minSessions = MIN_SESSIONS_FOR_PRECEDENT,
    precedentStore = null
  } = {}) {
    const files = collectMinerTranscriptFiles(homeDir, maxFiles, { codexHome, claudeHome });
    const codingFiles = collectCodingStoreChatFiles(codingStore, maxFiles);
    let parsedFiles = 0;
    let skippedCached = 0;

    const livePaths = new Set();
    for (const f of files) {
      livePaths.add(f.filePath);
      const cached = this.cache.files[f.filePath];
      if (cached && cached.mtimeMs === f.mtimeMs && cached.size === f.size) {
        skippedCached += 1;
        continue;
      }
      const sample = readHeadAndTailSafe(f.filePath);
      if (!sample?.text) continue;
      if (
        (f.provider === "codex" && isExcludedCodexTranscript(sample.headText, { headTruncated: sample.headTruncated }))
        || (f.provider === "claude" && (isExcludedClaudeTranscript(sample.headText) || isExcludedClaudeTranscript(sample.text)))
      ) {
        this.cache.files[f.filePath] = {
          sessionId: f.sessionId,
          provider: f.provider,
          mtimeMs: sample.mtimeMs,
          size: sample.size,
          excluded: true,
          hits: []
        };
        parsedFiles += 1;
        continue;
      }
      const turns = extractConversationTurns(sample.text);
      const hits = mineTurnPairsForHabits(turns);
      const candidatePairs = extractOpenEndedCandidatePairs(turns);
      this.cache.files[f.filePath] = {
        sessionId: f.sessionId,
        provider: f.provider,
        mtimeMs: sample.mtimeMs,
        size: sample.size,
        hits,
        candidatePairs
      };
      parsedFiles += 1;
    }

    // Incrementally scan OpenAGI canonical CodingStore chats (Antigravity,
    // Codex, Claude), cached by `(mtimeMs, size)` under `"coding:<chatId>"`.
    for (const cf of codingFiles) {
      livePaths.add(cf.cacheKey);
      const cached = this.cache.files[cf.cacheKey];
      if (cached && cached.mtimeMs === cf.mtimeMs && cached.size === cf.size) {
        skippedCached += 1;
        continue;
      }
      if (isExcludedCodingChat(cf.chat)) {
        this.cache.files[cf.cacheKey] = {
          sessionId: cf.sessionId,
          provider: cf.provider,
          mtimeMs: cf.mtimeMs,
          size: cf.size,
          excluded: true,
          hits: []
        };
        parsedFiles += 1;
        continue;
      }
      const sample = readHeadAndTailSafe(cf.filePath);
      if (!sample?.text) continue;
      const turns = extractCodingStoreTurns(sample.text);
      const hits = mineTurnPairsForHabits(turns);
      const candidatePairs = extractOpenEndedCandidatePairs(turns);
      this.cache.files[cf.cacheKey] = {
        sessionId: cf.sessionId,
        provider: cf.provider,
        mtimeMs: sample.mtimeMs,
        size: sample.size,
        hits,
        candidatePairs
      };
      parsedFiles += 1;
    }

    // Prune deleted files from cache.
    for (const filePath of Object.keys(this.cache.files)) {
      if (!livePaths.has(filePath)) delete this.cache.files[filePath];
    }

    // Aggregate per rule across distinct sessions.
    const byRule = new Map();
    for (const entry of Object.values(this.cache.files)) {
      for (const hit of entry?.hits ?? []) {
        const agg = byRule.get(hit.ruleId) ?? { sessions: new Set(), examples: [], anyRedLine: false };
        agg.sessions.add(entry.sessionId);
        if (agg.examples.length < 4 && hit.example && !agg.examples.includes(hit.example)) {
          agg.examples.push(hit.example);
        }
        if (hit.redLineBlocked) agg.anyRedLine = true;
        byRule.set(hit.ruleId, agg);
      }
    }

    // Also incorporate OpenAGI's own persisted owner decisions (taps, admin
    // merges, Supervisor replies) so habits formed inside OpenAGI are learned
    // dynamically rather than only from raw Codex/Claude transcripts.
    const ownerDecisions = mineOwnerDecisionHistory({ dataDir, store });
    if (ownerDecisions.adminMergeSessions.size > 0 && ownerDecisions.adminMergeVetoes === 0) {
      const ruleId = "mined_owner_is_reviewer_and_admin_merge";
      const agg = byRule.get(ruleId) ?? { sessions: new Set(), examples: [], anyRedLine: false };
      for (const key of ownerDecisions.adminMergeSessions) agg.sessions.add(key);
      for (const ex of ownerDecisions.adminMergeExamples) {
        if (agg.examples.length < 4 && !agg.examples.includes(ex)) agg.examples.push(ex);
      }
      byRule.set(ruleId, agg);
    }

    const nowIso = new Date(this.now()).toISOString();
    const habits = [];
    let promoted = 0;
    for (const rule of WORKFLOW_HABIT_RULES) {
      const agg = byRule.get(rule.id);
      if (!agg || agg.sessions.size < minSessions) continue;
      const sessionCount = agg.sessions.size;
      const advisoryOnly = Boolean(rule.advisoryOnly || agg.anyRedLine);
      const confidence = Math.min(0.96, Math.round((0.78 + Math.min(sessionCount, 8) * 0.025) * 100) / 100);
      const habit = {
        id: rule.id,
        category: rule.category,
        repo: "*",
        project: "*",
        patternSummary: rule.patternSummary,
        ownerRule: rule.ownerRule,
        action: advisoryOnly ? "advisory" : "nudge",
        directive: advisoryOnly ? null : rule.directive,
        advisoryOnly,
        sessionCount,
        confidence,
        examples: agg.examples,
        source: "chat_history_miner",
        updatedAt: nowIso
      };
      habits.push(habit);

      // Sync safely into OwnerPrecedentStore if supplied (never overwriting owner-vetoed rules).
      if (precedentStore?.state && Array.isArray(precedentStore.state.precedents)) {
        const existingIdx = precedentStore.state.precedents.findIndex((p) => p?.id === habit.id);
        const existing = existingIdx >= 0 ? precedentStore.state.precedents[existingIdx] : null;
        if (!existing || (existing.vetoCount ?? 0) === 0) {
          const record = {
            id: habit.id,
            category: habit.category,
            repo: "*",
            project: "*",
            patternSummary: habit.patternSummary,
            ownerRule: habit.ownerRule,
            action: habit.action,
            answer: null,
            directive: habit.directive,
            advisoryOnly: habit.advisoryOnly,
            approvalCount: Math.max(existing?.approvalCount ?? 0, sessionCount),
            vetoCount: existing?.vetoCount ?? 0,
            builtIn: false,
            source: "chat_history_miner",
            examples: habit.examples,
            updatedAt: nowIso
          };
          if (existingIdx >= 0) precedentStore.state.precedents[existingIdx] = record;
          else precedentStore.state.precedents.push(record);
          promoted += 1;
        }
      }
    }

    // Aggregate open-ended recurring directives across distinct sessions so
    // any user's workflow habits outside the 7 built-in buckets are discovered.
    const byOpenKey = new Map();
    for (const entry of Object.values(this.cache.files)) {
      for (const pair of entry?.candidatePairs ?? []) {
        if (!pair?.key || !pair?.directive) continue;
        const agg = byOpenKey.get(pair.key) ?? { sessions: new Set(), directives: [], contexts: [], anyRedLine: false };
        agg.sessions.add(entry.sessionId);
        if (agg.directives.length < 4 && !agg.directives.includes(pair.directive)) agg.directives.push(pair.directive);
        if (agg.contexts.length < 3 && pair.agentContext && !agg.contexts.includes(pair.agentContext)) agg.contexts.push(pair.agentContext);
        if (pair.redLineBlocked) agg.anyRedLine = true;
        byOpenKey.set(pair.key, agg);
      }
    }
    const openCandidates = [...byOpenKey.entries()]
      .filter(([, agg]) => agg.sessions.size >= minSessions)
      .sort((a, b) => b[1].sessions.size - a[1].sessions.size)
      .slice(0, 12);
    for (const [openKey, agg] of openCandidates) {
      const id = `mined_open_${shortHash(openKey).slice(0, 12)}`;
      const sessionCount = agg.sessions.size;
      const representative = agg.directives[0];
      const advisoryOnly = Boolean(
        agg.anyRedLine
        || checkHardRedLine({ title: representative, body: representative, command: representative }).blocked
      );
      const confidence = Math.min(0.94, Math.round((0.76 + Math.min(sessionCount, 8) * 0.022) * 100) / 100);
      const habit = {
        id,
        category: "discovered_workflow_habit",
        repo: "*",
        project: "*",
        patternSummary: clampText(`Recurring owner follow-up after agent pause: "${representative}"`, 220),
        ownerRule: clampText(`Discovered owner habit (${sessionCount} sessions): ${representative}`, 260),
        action: advisoryOnly ? "advisory" : "nudge",
        directive: advisoryOnly ? null : `Owner workflow precedent: ${representative}`,
        advisoryOnly,
        sessionCount,
        confidence,
        examples: agg.directives,
        agentContexts: agg.contexts,
        source: "chat_history_miner_open",
        updatedAt: nowIso
      };
      habits.push(habit);
      if (precedentStore?.state && Array.isArray(precedentStore.state.precedents)) {
        const existingIdx = precedentStore.state.precedents.findIndex((p) => p?.id === habit.id);
        const existing = existingIdx >= 0 ? precedentStore.state.precedents[existingIdx] : null;
        if (!existing || (existing.vetoCount ?? 0) === 0) {
          const record = {
            id: habit.id,
            category: habit.category,
            repo: "*",
            project: "*",
            patternSummary: habit.patternSummary,
            ownerRule: habit.ownerRule,
            action: habit.action,
            answer: null,
            directive: habit.directive,
            advisoryOnly: habit.advisoryOnly,
            approvalCount: Math.max(existing?.approvalCount ?? 0, sessionCount),
            vetoCount: existing?.vetoCount ?? 0,
            builtIn: false,
            source: "chat_history_miner_open",
            examples: habit.examples,
            updatedAt: nowIso
          };
          if (existingIdx >= 0) precedentStore.state.precedents[existingIdx] = record;
          else precedentStore.state.precedents.push(record);
          promoted += 1;
        }
      }
    }

    if (promoted > 0) {
      try { precedentStore?._save?.(); } catch { /* ignore */ }
    }

    this.cache.minedAt = nowIso;
    this.cache.habits = habits;
    this._save();

    return {
      scannedFiles: files.length + codingFiles.length,
      scannedCodingChats: codingFiles.length,
      parsedFiles,
      skippedCached,
      habitsCount: habits.length,
      promoted,
      habits
    };
  }
}
