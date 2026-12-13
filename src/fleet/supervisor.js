// Fleet supervisor tick: read every source, classify each coding thread,
// decide with policy + playbooks, then act according to the mode.
//   observe  record what it would do ("planned"), send nothing
//   propose  record "proposed" actions the owner can send with one tap
//   auto     deliver templated nudges/escalations, within the limits
// Needs-you questions are raised in every mode. The constructor has no side
// effects; hosted-interface calls start() on listen and stop() on close.

import { HandoffBlobStore, INLINE_TEXT_MAX, MAX_HANDOFF_FILES, MAX_HANDOFF_REFS, MAX_OWNER_TEXT, filesFingerprint, isBlobId, isLongTextRef, longTextArtifact } from "./handoff-blobs.js";
import { composeItemsReply, withItemState, questionItemsFor, GROUP_OPTION_RE } from "./decision-items.js";
import path from "node:path";
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { readThreadConversation, unavailableConversation } from "./conversation.js";
import { sourceTurn } from "../coding/source-turn.js";
import { catchUpActionsAfter } from "./catch-up.js";
import os from "node:os";
import { SelfFixHub } from "./remote.js";
import { resolveDataDir } from "../data-dir.js";
import { readNodeConfig } from "../cli-client.js";
import { readOrCreateIdentity } from "../node-registry.js";
import { appendSharedThreadMessages } from "../shared-conversations.js";
import { isSelfThread, isSupervisorOwnPrompt, isWatchOnlyThread, CARD_EXCLUSIONS, DEFAULTS, MODES, SUPERVISOR_PREFIX, THREAD_KINDS, UI_APPS, clampTail, deliveryOutcome, withDeliveryOutcome, clampTailLines, clampText, clampTextLines, linkUiHosts, openChatFor, parsePaseoThreadKey, parseWorkbenchThreadKey, parsePrRef, prUrlForRef, redactSecrets, resolveFleetConfig, runCommand, shortHash, uiTargetFor, prRefKey, UNCERTAIN_DELIVERY_RE } from "./contracts.js";
import { WATCH_GROUPS, classifyThread, deliberateStop, liveWatch, mergeThreads, prReadiness, threadHealth, watchOf } from "./classify.js";
import { dependencyResolvedByLine, diagnoseAgentBlocker, estimateExpectedCheckIn, replyClearedDependencyWithoutRelapse } from "./watchdog.js";
import { extractBlockerSignals, findUnblockingSiblings, planBlockerUnblock } from "./blocker-unblock.js";
import { createExecutor, isPresenceBlock } from "./executor.js";
import { JUDGED_PLAYBOOKS, agentReply, createNudgeJudge } from "./judge.js";
import { createNotifier, isQuietHour, resolveQuietTimeZone } from "./notify.js";
import { buildContextRequestMessage, classifyAsk, decisionContextFromQuestion, groupItemName, isFailoverHold, renderDecisionContext, shouldHoldForContext, stripInternalIds } from "./decision-context.js";
import { classifyErrorText } from "./errors.js";
import { BUNDLED_PLAYBOOKS_DIR, loadOwnerNotes, loadPlaybooks, renderTemplate, userPlaybooksDir } from "./playbooks.js";
import { agentAskKey, asksToMergePr, chooseRoute, classifyDeliveryFailure, decideInfra, decideThread, dedupeDecisions, deliveryFailureLabel, infraHealth, ownerActiveUntil, ownerDrivenUntil, ownerLabel, repeatsLastSend, sharedBlocker } from "./policy.js";
import { REVIEW_MAX_QUESTIONS, createReviewRunner, questionPrRefs, reviewContext, reviewFingerprint, reviewQuestions } from "./review.js";
import { StorageManager } from "./storage.js";
import { FleetStore, formatSnoozeEnd, isQuestionSnoozed, questionLinksOf, snoozeUntilFor } from "./store.js";
import { SuggestionManager, createDiagnoseModels, diagnoseDue, runDiagnosis } from "./suggestions.js";
import { localDay } from "./diagnose.js";
import { buildCatchUpSummary, summaryCards, buildOwnerDecision, buildSupervisorDeck, computeBlockingImpact, deriveActorLabel, deriveBoardLabels, deriveCardProject, deriveSubchannel, extractExplicitQuestionPrRef, hasConflictingNamedRepoPr, needsOwnerDecision, noticeHoldScope, prOnlyInRecoveryContext, resolveCanonicalCardProject } from "./cards.js";
import { ADMIN_MERGE_WAIVER, executeAdminMerge, executeSafePrMerge, preflightAdminMerge } from "./intent-resolver.js";
import { MergeAttempts, mergeAttemptKey } from "./merge-attempts.js";
import { HANDOFF_RETRY_MS, HandoffQueue, handoffStaleReason } from "./handoff-queue.js";
import { HandoffWatchStore, evaluateHandoffWatch, formatCharterHeaderForWorker } from "./handoff-watch.js";
import { throttleFor } from "./github-throttle.js";
import { AFFIRMATIVE_ANSWERS, applyPreferencePatch, classifyQuestionSlice, effectiveCheckinCooldownMs, isSuppressedByQuietCadence, isSuppressedFromProactiveChat, pickAffirmativeOption, recordAutonomousSliceAction, recordPreferenceSignal, syncLearnedMergeHabitsToPreferences } from "./preferences.js";
import { dedupeDecisionDeltas, isClosedOrContradictoryDecision, reviewProactiveUpdateWithAgent } from "./proactive-gate.js";
import { batchActCards, inspectRepoStatus, listWorkspaces, readChatTranscript, startNativeCodingSession, startPaseoSession, startSession } from "./coordinator.js";
import { archiveSessions, listCleanupCandidates, requestSessionCloseout, summarizeCleanupForStatus } from "./cleanup.js";
import { buildSessionLifecycleAudit } from "./session-lifecycle.js";
import { auditOpenPrs } from "./pr-audit.js";
import { deliverSecretToSession } from "./secret-handoff.js";
import { DEFAULT_DECISIONS_MODEL, DEFAULT_DECISIONS_TIMEOUT_MS, DEFAULT_DECISIONS_URL, createDecisionsKeepAliveGate, evaluateQuestionsRelevanceWithDecisions } from "./decisions-gate.js";
import { buildFleetHierarchy, dispatchManagerGoal, syncThemesToPaseoLabels } from "./themes.js";
import { buildCanonicalPortfolio, reconcileOrphanedDecisions } from "./portfolio.js";
import { OwnerDirectiveStore, directiveFor, directiveReason, directiveTimestamp, parseOwnerDirectives } from "./owner-directives.js";
import { isOwnerPrincipal } from "../owner-authority.js";
import { RequestsLedgerStore } from "./requests-ledger.js";
import { FRESHNESS_REASONS, SourceHealth, buildFreshness, markCardEvidence, prEvidence } from "./freshness.js";
import { UsageMeter } from "./usage-meter.js";
import { hasFollowupChoice, mergeCardBlocked, reconcileTerminalRead, terminalEntry, terminalPrView } from "./terminal-prs.js";
import { buildBugDispatchMessage, collapseDuplicateSearchRows, collectArchiveThreads, computeSearchRankingAdjustment, mergeThreadsWithArchives, routeCustomerIssue, searchFleet } from "./search.js";
import { FleetSessionIndex, toSearchState } from "./session-index.js";
import { DEADLINE_MARGIN_MS, UI_INPUT_LATCH, createAppController, createUiDriver, identityToken, restartMaxMs, uiIdentity } from "./ui-delivery.js";
import { archivePaseoAgent, createPaseoSource, dedupeConsecutiveMessages, hostApi, paseoThread, providerLimitNotice, stripAgentInternalMarkup, unarchivePaseoAgent, withPaseo } from "./sources/paseo.js";
import { deliverWorkbench, listWorkbenchThreads } from "./sources/workbench.js";
import { cleanTranscriptMessageText, getTransferredPaseoRefs, isPaseoThreadTransferred, isSystemPreambleUserMessage, listCodingFleetThreads, recoverOwnerHistory, sanitizeConversationMessages } from "./sources/coding.js";
import { syncChatFromLocalTranscript } from "../coding/importers/index.js";
import { buildRedactedHandoffBrief } from "../coding/failover.js";
import { verifyCodexCliStatus } from "../cli-subscription-providers.js";
import { getModelDegradationPenalty, inferProviderFamilyFromModel, isModelUnavailableError, pickHealthyProviderAndModel, probeProxyAvailableProviders, recordModelTransientFailure } from "./proxy-health.js";
import { readExhaustedLoadBalancerProviders } from "./lb-status.js";
import { WORD_OF_MODEL_CACHE_TTL_MS, refreshWordOfModelCache } from "./word-of-model.js";
import { checkPaseoReceipt, failoverPaseoSessionProvider, paseoAgentState, paseoImagesHash, readPaseoAgent, titlesMatchForFailover } from "./paseo-delivery.js";
// How long an unconfirmed handoff is still checked for a late-starting turn.
import { cliModelCatalog } from "../cli-model-catalog.js";
const HANDOFF_SETTLE_MS = 24 * 60 * 60 * 1000;
import { applyPaseoSessionSettings, parsePaseoSettingsTarget, readPaseoSessionSettings, upgradePaseoSessionToFullAccess } from "./paseo-settings.js";
import { OwnerPrecedentStore, checkHardRedLine } from "./precedent-memory.js";
import { supervisorOwnerGuidance } from "../owner-guidance.js";
import * as antigravity from "./sources/antigravity.js";
import * as buildbot3 from "./sources/buildbot3.js";
import * as claude from "./sources/claude.js";
import * as codex from "./sources/codex.js";
import * as conductor from "./sources/conductor.js";
import * as github from "./sources/github.js";
import { PrReadCache } from "./pr-read-cache.js";
import * as processes from "./sources/processes.js";
import { ActiveWorkManager, classifyOperationalBlockerDomain } from "./active-work.js";
import {
  APPROVAL_DEPENDENT_PREFIX_RE,
  APPROVAL_DEPENDENT_SUFFIX_RE,
  GoalContractStore,
  isServiceTurn,
  isTrivialFollowup,
  evaluateGoalCompletion,
  goalDigestForText,
  goalExcludesSeparateDeploy,
  hasAffirmativeDeployAuthorization,
  inspectPrVerificationStatus,
  isAlreadyDeployedAndVerified,
  contradictsDeployMerge,
  isDeployApprovalGoalGate,
  isExternallyMergedCompleteWithoutDeployAsk,
  isGoalGateQuestion,
  isNonDeployGoalGate,
  isNonDeployPrTitle,
  isReportOnlyOrStoppedInstruction
} from "./goal-contract.js";
import { HistoryPrecedentMiner } from "./history-precedent-miner.js";

const MIN = 60_000;
const SOURCE_TIMEOUT_MS = 90_000;
const GIT_CONCURRENCY = 8;
const MAX_BRANCH_LOOKUPS = 8;
const MAX_NEW_BRANCH_LOOKUPS = 48;
const BRANCH_LOOKUP_CONCURRENCY = 6;
const BRANCH_LOOKUP_TTL_MS = 30 * MIN;
const START_DELAY_MS = 5_000;
// The idle watcher: a scan starts once the owner has been away long enough
// that its sends begin about when typing is allowed, at most once a minute,
// and never earlier than this much idle.
const IDLE_KICK_GAP_MS = 60_000;
const IDLE_KICK_MIN_MS = 30_000;
// Until one has run, an idle-watcher scan is taken to reach its sends this fast.
const IDLE_LEAD_MS = 45_000;
const MUTE_MS = 24 * 60 * MIN;
// Watch groups whose start the scan can read (an ask, a wait, a turn).
const TIMED_WATCH = new Set(["you", "waiting", "working"]);
const SENDING = new Set(["nudge", "escalate-manager"]);
const OPEN_ACTION = new Set(["planned", "proposed"]);
const TRUNK_BRANCHES = new Set(["main", "master", "HEAD", "develop", "staging"]);
const INFRA_KINDS = ["bb3", "lb"];
const BLOCKED_STATES = new Set(["infra-blocked", "waiting-ci"]);
const SETTLED_PR_STATES = new Set(["MERGED", "CLOSED"]);
// A thread naming several PRs is read for this many of its newest, and the
// newest open one is its PR (a merged one never reopens, so it is kept).
const MAX_PR_CANDIDATES = 4;
const MAX_MERGED_KEPT = 2_000;
const STEWARD_DELEGATION_COOLDOWN_MS = 30 * MIN;
const STEWARD_DELEGATION_SNOOZE_MS = 60 * MIN;
const MAX_STEWARD_DELEGATIONS_PER_TICK = 3;
// The PR state read right before a send, at most.
const PRE_SEND_PR_MS = 10_000;
// Nudges about the thread's PR itself: one whose PR merged or closed is moot.
const PR_PLAYBOOKS = new Set(["merge-ready", "ci-finished"]);
// A stopped or blocked turn's resume goes out whatever its PR says (classify:
// post-merge work may remain), so a settled PR never cancels one, even when
// the judge's words name it ("PR: repo#7489 MERGED" is in its prompt).
const POST_MERGE_PLAYBOOKS = new Set(["resume", "infra-recovered", "workflow-finished"]);
// Nudges that are about the machine, not the PR: a PR number in their words
// (the judge's "Stop local verification for #123") never makes them stale.
const NOT_ABOUT_PR_PLAYBOOKS = new Set(["no-local-verify"]);
// How long a remembered outage thread hidden by a failed source waits for it.
const RECOVERY_HOLD_MS = 60 * MIN;
// A manager escalation shares one cooldown per incident, whichever thread
// or infra check raised it (same keys decideInfra uses).
const INCIDENT_KEYS = Object.freeze({ "manager-bb3": "infra:bb3", "manager-lb": "infra:lb" });
// A delivered or failed escalation starts the cooldown; a failed route must
// not be retried every tick (same rule as the nudge ledger).
const ESCALATION_STATUSES = new Set(["sent", "failed"]);
// The snapshot row shows the decision that acts when a thread got two.
// Owner words a Paseo chat cannot take yet: queued, never dropped or resent.
const QUEUED_BEHIND_TURN = "Paseo session is mid-turn; queued behind the active turn and will deliver automatically once it finishes (no duplicate agent created).";
const HELD_BEHIND_PERMISSION = "Paseo session is paused at a permission prompt; your message is held and delivers automatically once that prompt is answered (it is never sent as the prompt's answer).";
// How long a follow-through watch waits behind a routine tool prompt before
// it reports the directive as blocked.
const FOLLOW_THROUGH_PROMPT_GRACE_MS = 2 * 60 * 60_000;
export const STALE_NUDGE_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_MAX_NUDGES_PER_THREAD_PER_DAY = 6;
const AUTONOMOUS_NUDGE_COUNTED_STATUSES = new Set(["sent", "queued"]);
const ALL_TRACKED_NUDGE_STATUSES = new Set(["sent", "queued", "stale", "failed"]);
const OWNER_ACTION_PLAYBOOKS = new Set([
  "owner-answer",
  "owner-message",
  "owner-click",
  "owner-mute",
  "owner-app",
  "owner-resume",
  "app-restarted",
  "context-request"
]);

function isOwnerNudgeEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  const status = String(entry.status ?? "").trim().toLowerCase();
  const by = String(entry.by ?? "").trim().toLowerCase();
  const playbook = String(entry.playbook ?? "").trim().toLowerCase();
  if (status === "owner-answer" || status === "owner" || status === "context-request" || status === "escalated") return true;
  if (by === "owner") return true;
  if (playbook.startsWith("owner-") || OWNER_ACTION_PLAYBOOKS.has(playbook)) return true;
  return false;
}

function lastNudgeCapResetAt(store, threadKey) {
  if (!store || !threadKey) return 0;
  const rawActions = Array.isArray(store?.state?.actions)
    ? store.state.actions
    : (typeof store?.actions === "function" ? store.actions(1000) : []);
  let maxMs = 0;
  for (const action of Array.isArray(rawActions) ? rawActions : []) {
    if (!action || action.threadKey !== threadKey || action.kind !== "nudge-cap-reset") continue;
    const ts = Date.parse(action.at ?? action.updatedAt ?? "");
    if (Number.isFinite(ts) && ts > maxMs) maxMs = ts;
  }
  return maxMs;
}

function collectAutonomousThreadNudgeEvents(store, threadKey, { minMs = 0, afterResetMs = 0, countedStatuses = AUTONOMOUS_NUDGE_COUNTED_STATUSES } = {}) {
  if (!store || !threadKey) return [];
  const rawActions = Array.isArray(store?.state?.actions)
    ? store.state.actions
    : (typeof store?.actions === "function" ? store.actions(1000) : []);
  const actionEvents = [];
  let seq = 0;
  for (const action of Array.isArray(rawActions) ? rawActions : []) {
    if (!action || action.threadKey !== threadKey) continue;
    if (action.kind !== "nudge") continue;
    if (isOwnerNudgeEntry(action)) continue;
    const status = String(action.status ?? "").trim().toLowerCase();
    if (!ALL_TRACKED_NUDGE_STATUSES.has(status)) continue;
    const ts = Date.parse(action.at ?? action.updatedAt ?? "");
    if (!Number.isFinite(ts) || ts < minMs || (afterResetMs > 0 && ts <= afterResetMs)) continue;
    actionEvents.push({
      ts,
      status,
      playbook: action.playbook ?? null,
      messageHash: action.messageHash ?? null,
      seq: seq++
    });
  }

  const ledger = typeof store?.ledgerFor === "function"
    ? store.ledgerFor(threadKey)
    : (store?.state?.ledger?.[threadKey] ?? null);
  const rawNudges = Array.isArray(ledger?.nudges) ? ledger.nudges : [];
  const matchedActionIdx = new Set();
  const ledgerOnlyEvents = [];
  for (const entry of rawNudges) {
    if (!entry || isOwnerNudgeEntry(entry)) continue;
    const status = String(entry.status ?? "").trim().toLowerCase();
    if (!ALL_TRACKED_NUDGE_STATUSES.has(status)) continue;
    const startTs = Date.parse(entry.sentAt ?? entry.at ?? "");
    const endTs = Date.parse(entry.at ?? entry.sentAt ?? "");
    const refTs = Number.isFinite(endTs) ? endTs : startTs;
    if (!Number.isFinite(refTs) || refTs < minMs || (afterResetMs > 0 && refTs <= afterResetMs)) continue;
    const entryPlaybook = entry.playbook ?? null;
    const entryHash = entry.messageHash ?? null;
    let matched = -1;
    for (let i = 0; i < actionEvents.length; i += 1) {
      if (matchedActionIdx.has(i)) continue;
      const ae = actionEvents[i];
      const settledStatusMatch = ae.status === status
        || ((ae.status === "sent" || ae.status === "queued") && (status === "failed" || status === "stale" || status === "sent" || status === "queued"));
      if (!settledStatusMatch) continue;
      if (ae.playbook && entryPlaybook && ae.playbook !== entryPlaybook) continue;
      const delta = Math.min(
        Number.isFinite(startTs) ? Math.abs(ae.ts - startTs) : Infinity,
        Number.isFinite(endTs) ? Math.abs(ae.ts - endTs) : Infinity
      );
      const sameHash = Boolean(ae.messageHash && entryHash && ae.messageHash === entryHash);
      if (delta <= 30_000 || (sameHash && delta <= 5 * MIN)) {
        matched = i;
        break;
      }
    }
    if (matched >= 0) {
      matchedActionIdx.add(matched);
      // Prefer the ledger's settled status (e.g. sent -> failed after background delivery settles).
      actionEvents[matched].status = status;
      actionEvents[matched].ts = Math.max(actionEvents[matched].ts, refTs);
    } else {
      ledgerOnlyEvents.push({
        ts: refTs,
        status,
        playbook: entryPlaybook,
        seq: seq++
      });
    }
  }

  return [...actionEvents, ...ledgerOnlyEvents]
    .filter((event) => countedStatuses.has(event.status))
    .sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
}

export function countThreadNudgesInWindow(store, threadKey, { now = Date.now(), windowMs = 24 * 60 * 60_000 } = {}) {
  if (!store || !threadKey) return 0;
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const winMs = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0 ? Number(windowMs) : (24 * 60 * 60_000);
  const resetMs = lastNudgeCapResetAt(store, threadKey);
  const minMs = nowMs - winMs;
  return collectAutonomousThreadNudgeEvents(store, threadKey, { minMs, afterResetMs: resetMs, countedStatuses: AUTONOMOUS_NUDGE_COUNTED_STATUSES }).length;
}

export function lastStaleNudgeAt(store, threadKey) {
  if (!store || !threadKey) return null;
  const resetMs = lastNudgeCapResetAt(store, threadKey);
  const events = collectAutonomousThreadNudgeEvents(store, threadKey, { afterResetMs: resetMs, countedStatuses: ALL_TRACKED_NUDGE_STATUSES });
  if (!events.length) return null;
  const latest = events[events.length - 1];
  return latest.status === "stale" ? latest.ts : null;
}

function resolveMaxNudgesPerThreadPerDay(store, config) {
  const raw = store?.preferences?.()?.maxNudgesPerThreadPerDay
    ?? config?.limits?.maxNudgesPerThreadPerDay
    ?? DEFAULT_MAX_NUDGES_PER_THREAD_PER_DAY;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1) return DEFAULT_MAX_NUDGES_PER_THREAD_PER_DAY;
  return Math.max(1, Math.min(50, Math.round(num)));
}
const DECISION_RANK = Object.freeze({ nudge: 3, "escalate-manager": 3, "ask-user": 2, wait: 1, none: 0 });
// A changed or due question waits this long after the last review (new ones
// never wait); a failed review is not retried sooner than REVIEW_RETRY_MS.
const REVIEW_MIN_GAP_MS = 10 * MIN;
const REVIEW_RETRY_MS = 15 * MIN;
// An unchanged question kept again and again is re-checked at 1x, 2x, then
// at most 4x the review interval.
const REVIEW_BACKOFF_MAX = 2;
// The nudge judge (judge.js): at most this many model calls per tick, this
// many at once. A verdict holds while the chat, playbook and facts are the
// same. A tick whose every call failed pauses the judge a while.
const JUDGE_MAX_PER_TICK = 6;
const JUDGE_CONCURRENCY = 3;
const JUDGE_CACHE_MS = 2 * 60 * MIN;
// Idle dependencies can finish without a new chat message. Reassess them
// periodically instead of treating an old worker report as current for hours.
const IDLE_JUDGE_CACHE_MS = 10 * MIN;
const JUDGE_DOWN_MS = 5 * MIN;
const JUDGE_CALL_MS = 45_000;
// All judge calls in one scan end by then (a call reads in ~10-20 s): each
// call gets only the time left, none starts with less than JUDGE_MIN_CALL_MS
// left, and the rest wait for the next scan, so owner answers and sends are
// not held.
const JUDGE_TICK_MS = 60_000;
const JUDGE_MIN_CALL_MS = 10_000;

function withTimeout(promise, ms, name) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} timed out after ${Math.round(ms / 1000)}s`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      try { results[index] = await fn(items[index], index); } catch { results[index] = null; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// A Conductor chat's own PRs: the ones it created (meta.prCreated, newest
// first), then any a Claude transcript linked (pr-link rows, also created
// there). Only these and the workspace branch's PR are ever its PR: a PR it
// only named, viewed or checked (a stack base, one it reviewed, another
// agent's) never is, nor stands alone as one.
function resolveCreatedPrs(threads) {
  for (const thread of threads) {
    if (thread.kind !== "conductor") continue;
    const created = Array.isArray(thread.meta?.prCreated) ? thread.meta.prCreated.filter((ref) => parsePrRef(ref)) : [];
    thread.createdPrRefs = [...new Set([...created, ...(thread.prRefs ?? [])])];
    thread.prRefs = [...thread.createdPrRefs];
  }
}

// The workspace branch's PR leads a chat's created PRs as a candidate.
function withBranchRef(thread, ref) {
  thread.branchPrRef = ref;
  thread.prRefs = [ref, ...(thread.prRefs ?? []).filter((other) => other !== ref)];
}

// A Conductor chat's PR among its candidates (state: ref -> "OPEN",
// "MERGED", ..., null for no PR, undefined unread): the workspace branch's
// PR while it is open; else the newest open PR the chat created; else the
// newest it created, then the branch PR. An older open PR never beats the
// branch's open one, and a PR the chat did not create is never a candidate.
function pickConductorPr(thread, state) {
  const branch = thread.branchPrRef ?? null;
  const created = thread.createdPrRefs.slice(0, MAX_PR_CANDIDATES);
  const real = (ref) => state(ref) !== null;
  const pick = branch && state(branch) === "OPEN" ? branch
    : created.find((ref) => state(ref) === "OPEN") ?? created.find(real) ?? (branch && real(branch) ? branch : null);
  const rest = [...new Set([...(branch ? [branch] : []), ...thread.createdPrRefs])].filter((ref) => ref !== pick && real(ref));
  thread.prRefs = pick ? [pick, ...rest] : rest;
  // None of them is a PR, and the branch has none: the chat has no PR.
  if (!thread.prRefs.length && thread.branchNoPr) thread.prLookedUp = true;
}

// GitHub unread this scan: the chat keeps the PR the last scan picked, else
// the newest it created, never its branch PR just because it leads (that one
// may have merged long before the chat created a newer one).
function keepConductorPr(thread, previous) {
  const own = [...new Set([...(thread.branchPrRef ? [thread.branchPrRef] : []), ...thread.createdPrRefs])];
  const pick = own.includes(previous) ? previous : (thread.createdPrRefs[0] ?? null);
  if (pick) thread.prRefs = [pick, ...(thread.prRefs ?? []).filter((ref) => ref !== pick)];
}

function emptyBb3() {
  return { reachable: null, checkedAt: null, gate: { state: null, reason: null, since: null }, fullQueue: null, quickQueue: null, load: null, runs: [], timersDead: [], error: null };
}

// Limit and unreachable questions come in bursts (one account cap hits every
// thread at once), so they collapse into one line each. Identical titles
// (the same BuildBot3 problem seen by a thread and by infra) collapse too.
const GROUPED_KINDS = Object.freeze({
  limit: { dedupeKey: "limit:group", options: ["wait", "added"], match: ["wait", "added"], title: (n, reset) => `${n} thread${n === 1 ? "" : "s"} capped. Reset ${reset}. Add acct?`, body: (labels) => `Waiting on reset: ${labels}.` },
  open: { dedupeKey: "open:group", options: ["opened", "skip"], title: (n) => `${n} stuck, can't reach. Open ${n === 1 ? "it" : "them"}?`, body: (labels) => `No live session to message: ${labels}.` },
  // Always one question, even for one thread, so the owner's answer holds
  // while the set of failing threads changes under it. Summarizes diagnosed
  // root causes instead of a generic "Nudges can't get through" prompt.
  deliver: {
    dedupeKey: "deliver:group",
    options: ["Switch model & retry", "Retry", "Skip"],
    match: ["Switch model & retry", "Retry", "Skip"],
    legacyMatch: ["done", "skip"],
    minSize: 1,
    title: (n, _reset, summary) => (summary
      ? `${n} thread${n === 1 ? "" : "s"} blocked (${summary})`
      : `${n} thread${n === 1 ? "" : "s"} failed delivery — recover?`),
    body: (labels) => `Root causes: ${labels}.`
  }
});
// A question card item is the agent's own words, read from the card itself:
// the review never closes or rewrites one either.
export const SELF_FINDING_KINDS = new Set(["self-fix", "suggestion", "open", "deliver", "stuck", "paused", "storage", "agent-card", "completed", "session-error"]);
function bypassesBackgroundReview(question) {
  if (SELF_FINDING_KINDS.has(question?.kind) || question?.meta?.hasPlanArtifact === "true") {
    return true;
  }
  // Goal-contract gate cards (`goal-gate:*`) must still be reviewed by review.js
  // so stale, superseded, or already-completed gates don't linger forever.
  if (String(question?.dedupeKey ?? "").startsWith("goal-gate:")) {
    return false;
  }
  return question?.meta?.wall === "true"
    || question?.meta?.ownerBlocker === true
    || question?.meta?.ownerBlocker === "true";
}
// The owner's Scan now reviews at most this many batches (15 questions each).
const FORCED_REVIEW_ROUNDS = 4;
const GROUP_MAX = 50;
// Computer use unable to type this long, with nudges waiting on it: the owner
// hears why once (secure input held by an app, a locked screen), and the
// question closes itself when typing works again.
const PAUSED_ASK_MS = 30 * 60_000;

function pausedDeliveryDecision(delivery, blockedSince, now) {
  const waiting = blockedSince.size;
  const since = waiting ? Math.min(...blockedSince.values()) : null;
  if (!since || now - since < PAUSED_ASK_MS) return null;
  const minutes = Math.round((now - since) / 60_000);
  return {
    threadKey: "infra:computer-use", state: "infra", action: "ask-user", playbook: null, message: null, blockers: [],
    reason: `nudges paused: ${delivery.detail ?? "computer use not ready"}`, route: null, notBefore: null, targetKey: null, progressMark: null,
    question: {
      dedupeKey: "infra:computer-use", kind: "paused", threadKey: null,
      title: "Nudges paused: can't type into apps. Fix it?",
      body: `${delivery.detail ?? "Computer use is not ready"}. ${waiting} threads wait on a nudge, for ${minutes}m.`,
      options: ["fixed", "skip"]
    }
  };
}
// An automatic nudge the judge reads first. A resume after a limit reset or
// an error retry stays mechanical.
function judgeable(decision, thread) {
  if (decision?.action !== "nudge" || !decision.message || (!decision.route && !decision.requiresJudge) || !JUDGED_PLAYBOOKS.has(decision.playbook)) return false;
  if (decision.playbook !== "resume") return true;
  return decision.state !== "infra-blocked" && !thread?.error && thread?.agentStatus !== "error";
}

// Elapsed times ("waiting 34m", "full verify 12m") change every scan by
// themselves; masked, so only a change in the facts reads the chat again
// (the cache still expires after JUDGE_CACHE_MS).
function withoutElapsed(text) {
  return String(text ?? "").replace(
    /\b((?:waiting|waited|no\s+(?:word|update(?:\s+from\s+you)?)\s+in|queued|elapsed|idle|silent|quiet|has\s+been|full\s+verify|quick\s+verify)\s+(?:for\s+)?)(?:\d+(?:\.\d+)?\s?(?:ms|s|m|h|d|min|mins|minutes?|hours?|days?)(?:\s+\d+(?:\.\d+)?\s?(?:ms|s|m|h|d|min|mins|minutes?|hours?|days?))?)\b/gi,
    "$1#"
  );
}

// Every fact the judge's prompt shows besides the chat (judge.js prLines and
// buildJudgePrompt): the PR, the supervisor's state, reason and blockers,
// and the planned nudge's reason and words.
function judgeFacts(pr, classified, decision = null) {
  const gates = (pr?.gates ?? []).map((gate) => [gate.label || gate.name, gate.state ?? null]);
  const blockers = (classified?.blockers?.length ? classified.blockers : classified?.readiness?.blockers) ?? [];
  return JSON.stringify([
    pr?.ref ?? null, pr?.headOid ?? null, pr?.state ?? null, Boolean(pr?.isDraft), pr?.ci?.state ?? null, pr?.ci?.failing ?? [], pr?.ci?.pending ?? [],
    gates, pr?.unresolvedThreads ?? null, pr?.reviewDecision ?? null, classified?.state ?? null, withoutElapsed(classified?.reason),
    blockers.map(withoutElapsed), withoutElapsed(decision?.reason), withoutElapsed(decision?.message)
  ]);
}

// Same chat (the agent's last real message and when), same playbook, same
// facts, same earlier nudges: same verdict. Every judged playbook keys on the
// PR facts too, so a CI run that went red is read again. nudges: the earlier
// nudges the prompt shows (nudgeHistory), so a nudge sent since is read again.
export function judgeCacheKey(thread, decision, pr = null, classified = null, nudges = []) {
  const shown = (nudges ?? []).map((nudge) => [nudge.at ?? null, nudge.playbook ?? null, nudge.message ?? null]);
  return [thread.key, replyMark(thread), shortHash(JSON.stringify([thread.lastUserAt, thread.lastUserText, thread.lastActivityAt, thread.meta?.conversation])), decision.playbook, decision.factsKey ?? "", shortHash(judgeFacts(pr, classified, decision)), shortHash(JSON.stringify(shown))].join("|");
}

// Which agent message a verdict was read from.
function replyMark(thread) {
  const reply = agentReply(thread);
  return shortHash(`${reply.at ?? ""}\n${reply.text}`);
}

// The reply and the substantive ask identify a decision. Cosmetic titles
// may change on a reread; body/options change what the owner is approving.
export function judgeAskKey(thread, question = null) {
  const reply = agentReply(thread);
  const normalize = (value) => String(value ?? "").trim().replace(/\s+/g, " ");
  const ask = [normalize(question?.body), (question?.options ?? []).map(normalize).sort()];
  return `${agentAskKey(thread.key, { at: reply.at, text: reply.text })}:${shortHash(JSON.stringify(ask))}`;
}

// A judge question that asks to merge holds like the policy's merge asks.
function asksToMerge(question) {
  return asksToMergePr([question?.title, question?.body, ...(question?.options ?? [])].join(" "));
}

// Asks that stand until settled, not while the thread's state reads a
// certain way: a waiting-ci <-> needs-human flicker leaves them open. A
// policy hold ("main CI red blocks it", "waits on your go": held:) is not
// one: it closes once a scan decides its thread without asking it.
const STANDING_KINDS = new Set(["agent-ask", "ready"]);
const standing = (question) => STANDING_KINDS.has(question.kind) && !String(question.dedupeKey ?? "").startsWith("held:");

// What makes an open PR asked as ready no longer ready, read from the PR
// alone, or null. Only what the PR itself says for certain: CI running again,
// an unread gate or unknown mergeability is no news. A required gate whose
// latest run was cancelled or timed out is red, like a failed one.
const NOT_READY = /^(?:CI red: |\d+ open threads$|changes requested$|merge conflicts$|branch behind base$|draft$|no CI on head$)|\S (?:failed|cancelled|timed_out|error|missing)$/;
const AGENT_FIXABLE_NOT_READY = /^(?:CI red: |merge conflicts$|branch behind base$|no CI on head$|unpushed commits$|local head differs$|uncommitted work$)|\S (?:failed|cancelled|timed_out|error|missing)$/;
const DIRECT_CODING_ROUTES = new Set(["coding-send", "paseo-send", "workbench-send"]);
const SESSION_ERROR_RETRY_PROMPT = "Retry the previous step and continue toward the goal.";
function notReadyBlocker(pr) {
  if (pr?.state !== "OPEN") return null;
  return prReadiness(pr, null).blockers.find((blocker) => NOT_READY.test(blocker)) ?? null;
}

function agentFixablePrBlockers(pr) {
  if (pr?.state !== "OPEN") return [];
  const blockers = prReadiness(pr, null).blockers;
  if (!blockers.length || blockers.every((blocker) => sharedBlocker(blocker, pr))) return [];
  return blockers.filter((blocker) => AGENT_FIXABLE_NOT_READY.test(blocker) && !sharedBlocker(blocker, pr));
}

// Why an open standing ask no longer needs the owner, or null. The owner's
// answer closes it elsewhere. A ready PR settles when it merges, closes,
// moves past the asked head or stops being ready on it (notReady). An
// agent's ask also settles when its thread is gone or muted, or (unless it
// asks to merge) when the agent spoke since and no longer asks: it withdrew
// or answered it itself.
// prMissing: GitHub answered and has no such PR. notReady: a blocker this
// scan read on the PR (notReadyBlocker).
// The longest item answer accepted; longer is refused, never truncated.
const ITEM_ANSWER_MAX = 1200;

// An ask carrying several questions (saved or parsed from the agent's text).
function isMultiQuestionAsk(question) {
  if (Array.isArray(question?.meta?.questionItemDefs) && question.meta.questionItemDefs.length >= 2) return true;
  if (!["agent-ask", "stuck"].includes(String(question?.kind ?? ""))) return false;
  return questionItemsFor([question.originalMessage, question.contextSnapshot?.agentSummary, question.askContext, question.body]).length >= 2;
}

const PR_APPROVAL_QUESTION_RE = /\b(?:merg(?:e|es|ed|ing)|approv(?:e|al|als|ing)|review(?:er|ers|s)?|ship\s+it|land\s+(?:it|this|the\s+pr)|ready\s+to\s+merge|checks?\s+(?:are\s+)?green|both\s+checks)\b/i;
const NON_PR_ASK_TOPIC_RE = /\b(?:prod(?:uction)?|credentials?|password|api\s+key|oauth|2fa|billing|migration|sudo|admin[- ]merge)\b|--admin\b/i;
function isPrMergeOrApprovalQuestion(question) {
  if (!question || question.kind !== "agent-ask" || hasFollowupChoice(question)) return false;
  const headlineText = [question.title, question.body].filter(Boolean).join(" ");
  const text = [headlineText, question.askContext].filter(Boolean).join(" ");
  if (/--admin\b|\badmin[- ]merge\b/i.test(text)) return false;
  if (question.mergeAsk) {
    return !/\b(?:credentials?|password|api\s+key|2fa|billing|sudo)\b/i.test(headlineText);
  }
  if (NON_PR_ASK_TOPIC_RE.test(text)) return false;
  return Boolean(question.prRef) && PR_APPROVAL_QUESTION_RE.test(text);
}

export function settledAsk(question, { thread = null, pr = null, prMissing = false, threadGone = false, muted = false, notReady = null, now = null, retriesExhausted = false } = {}) {
  const effectiveAskedAt = Date.parse(
    question.agentAskedAt
    ?? thread?.lastAgentAt
    ?? question.contextSnapshot?.lastAgentAt
    ?? thread?.lastActivityAt
    ?? question.createdAt
    ?? ""
  );
  const askedAt = Number.isFinite(effectiveAskedAt) ? effectiveAskedAt : Date.parse(question.createdAt ?? "");
  if (question.kind === "ready" && prMissing) return "PR not found";
  if (pr && SETTLED_PR_STATES.has(pr.state) && !hasFollowupChoice(question)) {
    // An ask made after the merge (a release, QA on it) is not about it —
    // unless the ask explicitly treats the PR as still open/unmerged ("PR #283 is up", mergeAsk)
    // OR the PR settled >48h ago with no fresh agent activity in the last 48h (merged-PR ghost).
    // Session errors tied to a merged/closed PR also settle immediately.
    const settledAt = Date.parse(pr.mergedAt ?? pr.closedAt ?? "");
    const prNum = parsePrRef(pr.ref)?.number;
    if (isGoalGateQuestion(question)) {
      if (isNonDeployGoalGate(question)) {
        return `${prNum ? `#${prNum}` : "PR"} ${pr.state === "MERGED" ? "merged" : "closed"}`;
      }
      if (isDeployApprovalGoalGate(question)) {
        if (pr.state === "CLOSED") return `${prNum ? `#${prNum}` : "PR"} closed`;
        if (pr.state === "MERGED") {
          if (isNonDeployPrTitle(pr.title)) return `${prNum ? `#${prNum}` : "PR"} merged (non-deploy PR)`;
          const replyText = thread?.lastAgentFull || thread?.lastAgentText || question.askContext || "";
          if (replyText && isExternallyMergedCompleteWithoutDeployAsk(replyText)) {
            return `${prNum ? `#${prNum}` : "PR"} complete and merged externally`;
          }
        }
      }
    }
    const textHay = `${question.title ?? ""} ${question.body ?? ""}`;
    const treatsPrAsOpen = Boolean(
      !/\bmerged\b/i.test(textHay)
      && (
        question.mergeAsk
        || (prNum && new RegExp(`#${prNum}\\b[^.\\n]{0,50}\\b(?:is\\s+(?:up|open|ready)|to\\s+merge|merge\\s+it)`, "i").test(textHay))
      )
    );
    const recentAgentAt = Date.parse(thread?.lastAgentAt ?? question.agentAskedAt ?? "");
    const staleMergedGhost = Number.isFinite(now)
      && Number.isFinite(settledAt)
      && (now - settledAt) > 48 * 3600_000
      && (!Number.isFinite(recentAgentAt) || (now - recentAgentAt) > 48 * 3600_000);
    const after = question.kind === "ready"
      || question.kind === "session-error"
      || treatsPrAsOpen
      || staleMergedGhost
      || !Number.isFinite(settledAt)
      || !Number.isFinite(askedAt)
      || settledAt >= askedAt;
    if (after) return `${prNum ? `#${prNum}` : "PR"} ${pr.state === "MERGED" ? "merged" : "closed"}`;
  }
  if (question.kind === "session-error") {
    if (muted) return "muted by owner";
    if (threadGone) return `thread ${thread?.excluded ?? "left the scan"}`;
    if (thread) {
      const healthy = thread.agentStatus !== "error" && !thread.error && thread.meta?.attentionReason !== "error";
      const errorAt = Date.parse(question.agentAskedAt ?? question.contextSnapshot?.lastAgentAt ?? question.createdAt ?? "");
      const spokeAt = Date.parse(agentReply(thread).at ?? thread.lastAgentAt ?? "");
      if (healthy && Number.isFinite(spokeAt) && Number.isFinite(errorAt) && spokeAt > errorAt) {
        return "session recovered: newer healthy reply";
      }
      if (healthy && thread.agentStatus === "running") {
        const ownerAt = Date.parse(thread.lastUserAt ?? "");
        if (Number.isFinite(ownerAt) && Number.isFinite(errorAt) && ownerAt > errorAt) {
          return "session recovered: running after follow-up";
        }
      }
    }
    return null;
  }
  if (pr?.state === "OPEN" && question.askedHead && pr.headOid && pr.headOid !== question.askedHead) return `PR head moved past ${String(question.askedHead).slice(0, 10)}`;
  if ((question.kind === "ready" || isPrMergeOrApprovalQuestion(question)) && notReady) {
    if (!(retriesExhausted && question.kind === "agent-ask" && question.mergeAsk === true)) {
      return `PR no longer ready: ${notReady}`;
    }
  }
  if (question.kind !== "agent-ask") return null;
  if (muted) return "muted by owner";
  // A multi-question ask the owner has started answering stays open until
  // every question is delivered: the agent's reply to some answers is not
  // the agent moving on from the rest.
  const itemAnswers = question.meta?.itemAnswers;
  if (itemAnswers && typeof itemAnswers === "object" && Object.keys(itemAnswers).length > 0) return null;
  if (threadGone) return `thread ${thread?.excluded ?? "left the scan"}`;
  const spokeAt = Date.parse(agentReply(thread).at ?? "");
  if (!question.mergeAsk && thread && Number.isFinite(spokeAt) && Number.isFinite(askedAt) && spokeAt > askedAt) return "agent moved on: no longer asks";
  const ownerAt = Date.parse(thread?.lastUserAt ?? "");
  const ownerDirect = Boolean(thread && !String(thread.lastUserText ?? "").startsWith(SUPERVISOR_PREFIX));
  if (!question.mergeAsk && ownerDirect && Number.isFinite(ownerAt) && Number.isFinite(askedAt) && ownerAt > askedAt && thread.agentStatus === "running") {
    return "owner followed up: agent is working";
  }
  return null;
}

// pending: the judge has not read the chat (a failure, the per-scan cap), so
// its open question for this thread stays.
function judgeWait(decision, reason, pending = true, extra = null) {
  return {
    ...decision,
    action: "wait",
    message: null,
    route: null,
    notBefore: null,
    reason,
    judgePending: pending,
    judgeOutcome: "wait",
    ...(extra ?? {})
  };
}

// A resume of a stopped or capped turn goes before merge-ready chatter.
const SEND_FIRST = new Set(["resume", "infra-recovered"]);

// The label single questions use, so a group never names a thread by its
// session id or title (a first prompt, an automation prompt).
// What changes when a thread moves: its newest agent or owner text and state.
function activityMark(thread) {
  return [thread?.lastAgentAt ?? null, thread?.lastUserAt ?? null, thread?.lastActivityAt ?? null, thread?.agentStatus ?? null].join("|");
}

// What a source's own listing says about a thread, before any git, PR or
// screen read adds to it: a proposal made on these facts is only still
// meant while they hold (a deferred thread is not reassessed).
function discoveredFacts(thread) {
  return shortHash(JSON.stringify([activityMark(thread), thread?.prRefs ?? [], thread?.branch ?? null, thread?.lastUserText ?? null]));
}

// The button auto-approve clicks, first match: the narrowest grant that keeps
// the same card from coming back in that chat. Never "Always allow", which
// grants it to every chat for good.
const AUTO_APPROVE_LABELS = ["allow this conversation", "allow for this session", "allow for session", "allow once", "approve once", "approve", "allow", "yes, allow", "yes"];
// Chats approved per scan, and cards in a row per chat (a command can raise
// another right after).
const AUTO_APPROVE_MAX_THREADS = 5;
const AUTO_APPROVE_MAX_CARDS = 3;

export function autoApproveLabel(buttons) {
  const shown = (buttons ?? []).map((label) => ({ label, key: String(label ?? "").trim().toLowerCase() }));
  for (const want of AUTO_APPROVE_LABELS) {
    const hit = shown.find((button) => button.key === want);
    if (hit) return hit.label;
  }
  return null;
}

function threadLabel(thread) {
  if (!thread) return "?";
  const ref = thread.prRefs?.[0] ?? "";
  const pr = Number(/#(\d+)$/.exec(ref)?.[1]);
  return ownerLabel(thread, pr > 0 ? pr : null, parsePrRef(ref)?.repo);
}

function formatReset(iso) {
  const at = Date.parse(iso ?? "");
  if (!Number.isFinite(at)) return "soon";
  return new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// meta.deliveryUncertain: "false" only when every member chat's failure
// streak delivered nothing (its ledger streak is safe: the Supervisor
// resumes it itself) and the question's own text does not say otherwise;
// else "true". cards.isSupervisorFollowThrough reads it.
// What a delivery says about whether it may have landed, for the nudge
// ledger: the structured flag and its whole detail (kept apart from the
// detail the ledger shortens and filters, so nothing else changes).
export function certaintyOf(delivery) {
  if (!delivery || delivery.status === "sent") return {};
  return {
    ...(delivery.unconfirmed === true ? { unconfirmed: true } : {}),
    ...(typeof delivery.detail === "string" && delivery.detail ? { certaintyDetail: delivery.detail.slice(0, 2000) } : {})
  };
}

export function withDeliveryCertainty(question, store) {
  const keys = question.threadKeys ?? (question.threadKey ? [question.threadKey] : []);
  const streaks = keys.map((key) => store.ledgerFor(key)?.undelivered ?? null);
  // Only a streak the Supervisor will resume itself (every failure
  // delivered nothing) is not the owner's; anything else may have landed.
  const uncertain = streaks.some((streak) => !streak || streak.safe !== true || streak.uncertain === true)
    || UNCERTAIN_DELIVERY_RE.test([question.title, question.body].filter(Boolean).join(" "));
  return { ...question, meta: { ...(question.meta ?? {}), deliveryUncertain: uncertain ? "true" : "false" } };
}

export function groupQuestions(asks, byKey, { knownRepos = null } = {}) {
  const out = [];
  const titles = new Set();
  const groups = { limit: [], open: [], deliver: [] };
  const allKnownRepos = new Set(knownRepos ?? []);
  for (const t of byKey?.values?.() ?? []) {
    if (t?.repo) allKnownRepos.add(t.repo);
    for (const ref of t?.prRefs ?? []) {
      const r = parsePrRef(ref)?.repo;
      if (r) allKnownRepos.add(r);
    }
  }
  for (const d of asks ?? []) {
    const r = parsePrRef(d?.question?.prRef)?.repo ?? d?.question?.contextSnapshot?.repo ?? null;
    if (r) allKnownRepos.add(r);
  }
  const single = (decision) => {
    const thread = decision.threadKey ? byKey.get(decision.threadKey) : null;
    const explicitPrRef = extractExplicitQuestionPrRef(
      decision.question,
      thread?.repo ?? parsePrRef(decision.question?.prRef ?? thread?.prRefs?.[0])?.repo ?? null,
      { knownRepos: allKnownRepos }
    );
    const inherited = decision.question.prRef ?? thread?.prRefs?.[0] ?? null;
    return {
      ...decision.question,
      threadKey: String(decision.threadKey ?? "").startsWith("infra:") ? null : (decision.threadKey ?? null),
      prRef: explicitPrRef ?? (prOnlyInRecoveryContext(decision.question, inherited) ? null : inherited),
      playbook: decision.playbook
    };
  };
  for (const decision of asks) {
    const kind = decision.question.kind;
    // Only questions with the group's exact choices merge; a model-limit
    // question ("switched" / "wait") keeps its own wording and buttons.
    const specMatch = GROUPED_KINDS[kind]?.match;
    const legacyMatch = GROUPED_KINDS[kind]?.legacyMatch;
    const optsJson = JSON.stringify(decision.question.options);
    const sameChoices = !specMatch || optsJson === JSON.stringify(specMatch) || (legacyMatch && optsJson === JSON.stringify(legacyMatch));
    if (groups[kind] && sameChoices) { groups[kind].push(decision); continue; }
    const titleKey = kind === "infra" && !decision.question.options?.includes("retry")
      ? `infra:${decision.question.title}`
      : decision.question.dedupeKey ?? `${decision.threadKey}:${decision.question.title}:${decision.question.body}`;
    if (titles.has(titleKey)) continue;
    titles.add(titleKey);
    out.push(single(decision));
  }
  // The store keeps 50 members per question, so a bigger group splits.
  const chunks = Object.entries(groups).flatMap(([kind, all]) => (all.length <= GROUP_MAX ? [[kind, all, 0]]
    : Array.from({ length: Math.ceil(all.length / GROUP_MAX) }, (_, i) => [kind, all.slice(i * GROUP_MAX, (i + 1) * GROUP_MAX), i])));
  for (const [kind, list, part] of chunks) {
    const spec = GROUPED_KINDS[kind];
    const minSize = spec.minSize ?? 2;
    if (list.length === 1 && minSize > 1 && !list[0].carried) out.push(single(list[0]));
    // Carried members alone (see act) still rewrite their open group, so
    // members reassessed this scan and no longer asked drop out of it.
    if (!list.length || (list.length < minSize && !list.every((decision) => decision.carried))) continue;
    const threads = list.map((decision) => byKey.get(decision.threadKey)).filter(Boolean);
    // A delivery failure names its diagnosed root cause, so the owner knows what to fix.
    let causeSummary = "";
    if (kind === "deliver") {
      const causeCounts = new Map();
      for (const decision of list) {
        const t = byKey.get(decision.threadKey);
        const fk = decision.question?.meta?.deliveryFailureKind
          || classifyDeliveryFailure(decision.reason ?? decision.question?.body ?? "", t);
        const lbl = deliveryFailureLabel(fk);
        causeCounts.set(lbl, (causeCounts.get(lbl) ?? 0) + 1);
      }
      causeSummary = [...causeCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([lbl, count]) => `${count} ${lbl}`)
        .join(", ");
    }
    const labels = kind === "deliver"
      ? list.map((decision) => {
          const t = byKey.get(decision.threadKey);
          if (decision.carried) return threadLabel(t);
          const fk = decision.question?.meta?.deliveryFailureKind
            || classifyDeliveryFailure(decision.reason ?? decision.question?.body ?? "", t);
          const rawReason = String(decision.reason ?? "").replace(/^can't deliver(?:\s*\([^)]*\))?:\s*/i, "");
          return `${threadLabel(t)} [${deliveryFailureLabel(fk)}: ${rawReason}]`;
        }).join(", ")
      : threads.map(threadLabel).join(", ");
    const resets = threads.map((thread) => thread.error?.resetAt).filter(Boolean).sort();
    out.push({
      kind, dedupeKey: part ? `${spec.dedupeKey}:${part + 1}` : spec.dedupeKey, options: spec.options, playbook: null, threadKey: null, prRef: null,
      threadKeys: list.map((decision) => decision.threadKey),
      title: spec.title(list.length, formatReset(resets[0]), causeSummary),
      body: spec.body(labels)
    });
  }
  return out;
}

function incidentKey(action) {
  const key = String(action?.threadKey ?? "");
  if (key.startsWith("infra:")) return key;
  return action?.kind === "escalate-manager" ? (INCIDENT_KEYS[action.playbook] ?? null) : null;
}

function effectiveDecisions(decisions) {
  const out = new Map();
  for (const decision of decisions) {
    const current = out.get(decision.threadKey);
    if (!current || (DECISION_RANK[decision.action] ?? 0) >= (DECISION_RANK[current.action] ?? 0)) out.set(decision.threadKey, decision);
  }
  return out;
}

// A snapshot saved before rows carried health still gives the phone one.
function withHealth(snapshot) {
  if (!Array.isArray(snapshot?.threads) || snapshot.threads.every((row) => row?.health)) return snapshot;
  return { ...snapshot, threads: snapshot.threads.map((row) => (row?.health ? row : { ...row, health: threadHealth(row?.state, row?.error ?? null) })) };
}

// thread key -> when the earliest open question naming it was put to the
// owner (lastAskedAt is refreshed every scan, so it would restart the clock
// after each daemon restart). Only questions the owner can see.
function askTimes(questions) {
  const out = new Map();
  for (const question of questions) {
    for (const key of [question.threadKey, ...(question.threadKeys ?? [])].filter(Boolean)) {
      const at = question.reopenedAt ?? question.createdAt ?? null;
      if (at && !(out.get(key) <= at)) out.set(key, at);
    }
  }
  return out;
}

// The owner's last message in the chat: null when the last user turn is the
// supervisor's own (it arrives as a user turn too) or none was read.
// The chat's Paseo host was not reachable: retryable once it is back.
const HOST_UNAVAILABLE = /Paseo host unavailable|host\s+\S+\s+is\s+offline|selected\s+(?:fleet\s+computer|node)\s+is\s+(?:offline|not\s+connected)|connection\s+refused|ECONNREFUSED/i;

// What a held or finished handoff reports to the caller.
function handoffDelivery(entry) {
  if (entry.status === "delivered") {
    return { status: "sent", route: "paseo-send", reconciled: true, actionId: entry.deliveredActionId ?? null, handoffKey: entry.key,
      detail: `already delivered for this approval at ${entry.deliveredAt ?? entry.updatedAt}; not sent again` };
  }
  if (entry.status === "queued") {
    return { status: "queued", queued: true, route: "paseo-queue", handoffKey: entry.key,
      detail: entry.detail || "Paseo session is mid-turn; queued behind the active turn and will deliver automatically once it finishes (no duplicate agent created)." };
  }
  if (entry.status === "waiting") {
    return { status: "queued", route: "paseo-send", handoffKey: entry.key,
      detail: `${entry.detail}. Kept as an approved handoff and sent to this same chat when its host is back; no new approval is needed. Not delivered yet.` };
  }
  return { status: "blocked", route: "paseo-send", handoffKey: entry.key, ...(entry.status === "unconfirmed" ? { unconfirmed: true } : {}),
    detail: `approved handoff ${entry.status}: ${entry.detail}` };
}

function ownerSpokeAt(thread) {
  return String(thread?.lastUserText ?? "").startsWith(SUPERVISOR_PREFIX) ? null : (thread?.lastUserAt ?? null);
}

// Who wrote the turn at ownerSpokeAt, as this computer's reader knows it,
// without sending the words: "owner" when it had the owner's own text for
// that turn, "unattributed" when it had none (often the supervisor's own
// turn, its text kept out of lastUserText). A remote approval check needs
// it: a supervisor stamp a few seconds away proves nothing about a turn
// the reader saw the owner write.
function ownerAttribution(thread) {
  if (!ownerSpokeAt(thread)) return null;
  return String(thread?.lastUserText ?? "").trim() ? "owner" : "unattributed";
}

const KNOWN_CACHE_MAX = 600;

function setBounded(map, key, value, max = KNOWN_CACHE_MAX) {
  if (!key || !value) return;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const CONTEXT_REQUEST_RETRY_MS = 30 * 60_000;
const CONTEXT_REQUEST_MAX_ATTEMPTS = 3;
const CONTEXT_REQUEST_THREAD_COOLDOWN_MS = 6 * 60 * 60_000;

// Infra blocks owned by dedicated policy/failover handling (limits, overload,
// network, lb, bb3, provider-auth, model-limit): never layer a duplicate
// generic "session hit an error" card or precedent nudge on top.
const SUPERVISOR_RECOVERED_INFRA = new Set(["usage-limit", "session-limit", "overloaded", "network", "lb", "bb3", "provider-auth", "model-limit"]);
const UNCONFIRMED_DELIVERY_HOLD_RE = /both unconfirmed; held, no automatic resend/i;

function hasActiveUnconfirmedDeliveryHold(ledger, thread) {
  const undelivered = ledger?.undelivered;
  const held = Boolean(undelivered?.unconfirmedHold === true || UNCONFIRMED_DELIVERY_HOLD_RE.test(String(undelivered?.reason ?? "")));
  if (!undelivered?.count || !held) return false;
  const undeliveredLastMs = Date.parse(undelivered.lastAt ?? "");
  if (!Number.isFinite(undeliveredLastMs)) return false;
  const realTurnMs = Math.max(
    Date.parse(thread?.lastAgentAt ?? "") || 0,
    Date.parse(thread?.lastAgentFullAt ?? "") || 0,
    Date.parse(thread?.lastUserAt ?? "") || 0
  );
  if (thread?.kind === "paseo") return !(realTurnMs > undeliveredLastMs);
  const latestActivityMs = Math.max(realTurnMs, Date.parse(thread?.lastActivityAt ?? "") || 0);
  return !(latestActivityMs > undeliveredLastMs);
}

// Identifies one failure of a session (its error, not the scan time), so a
// failover is attempted once per failure.
function failoverSignature(thread) {
  return shortHash(JSON.stringify([
    String(thread?.error?.kind ?? ""),
    String(thread?.error?.text ?? "").slice(0, 300),
    // When the error message was posted: a new failure is a new message.
    String(thread?.error?.at ?? thread?.lastAgentAt ?? "")
  ]));
}

const AUTO_FAILOVER_MAX_AGE_MS = 24 * 60 * 60_000;

// Autonomous background Paseo actions (auto-failover, precedent nudges, and
// goal-continuation) act on local Paseo sessions, and on remote Paseo hosts
// when `manageRemoteHosts` is true OR when unset and no peer supervisor is
// actively heartbeating for that host. Explicit `manageRemoteHosts === false`
// (e.g. OPENAGI_PASEO_MANAGE_REMOTE=false) always keeps remote hosts hands-off.
function hasActivePeerSupervisorForHost(thread, runtime) {
  const peers = runtime?.nodeCapabilities?.list?.("fleet-supervisor");
  if (!Array.isArray(peers) || peers.length === 0) return false;
  const serverId = String(thread?.meta?.serverId ?? "").trim().toLowerCase();
  const hostName = String(thread?.meta?.hostName ?? thread?.meta?.hostLabel ?? "").trim().toLowerCase();
  const hostUrl = String(thread?.meta?.hostUrl ?? "").trim().toLowerCase();
  for (const peer of peers) {
    if (!peer) continue;
    if (peer.online === false || peer.connected === false || peer.ready === false) continue;
    const ids = [peer.nodeId, peer.hostName, peer.label, peer.paseoServerId, peer.serverId]
      .map((v) => String(v ?? "").trim().toLowerCase())
      .filter(Boolean);
    if (
      (serverId && ids.includes(serverId))
      || (hostName && ids.includes(hostName))
      || (hostUrl && ids.some((id) => hostUrl.includes(id)))
    ) {
      return true;
    }
  }
  return false;
}

function allowsAutonomousPaseoAction(thread, config, runtime = null) {
  if (thread?.kind !== "paseo") return true;
  if (config?.paseo?.manageRemoteHosts === true) return true;
  if (config?.paseo?.manageRemoteHosts === false) return thread?.meta?.isLocalHost !== false;
  if (thread?.meta?.isLocalHost !== false) return true;
  return !hasActivePeerSupervisorForHost(thread, runtime);
}

// Detects when an agent's latest reply explicitly reports that the tracked
// goal / Definition of Done is already complete, so the supervisor stops
// nagging it and hands off to owner verification instead.
function agentReportedGoalComplete(thread) {
  const text = stripAgentInternalMarkup(String(thread?.lastAgentFull || thread?.lastAgentText || ""));
  if (!text) return false;
  const claimsDone = /\b(?:definition\s+of\s+done\s+(?:is|has\s+been)\s+(?:met|satisfied|complete|completed)|(?:the\s+)?goal\s+(?:is|has\s+been)\s+(?:met|complete|completed|achieved)|nothing\s+(?:in[\s-]scope\s+)?(?:is\s+)?left\s+to\s+(?:do|run|execute)|no\s+new\s+work\s+(?:left|remaining|this\s+turn)|all\s+(?:in[\s-]scope\s+)?(?:items|work|steps|sections|checks)\s+(?:are|have\s+been)\s+(?:complete|completed|verified|done)|ready\s+for\s+(?:your|owner)\s+(?:review|sign[\s-]off|verification))\b/i.test(text);
  if (!claimsDone) return false;
  const indicatesRemaining = /\b(?:not\s+(?:yet\s+)?(?:met|complete|completed|done|verified)|remaining\s+(?:items|batches|steps|tables|issues)|next\s+batch|still\s+(?:blocked|need\s+to|failing|pending|missing|unverified))\b/i.test(text);
  return !indicatesRemaining;
}

function findExistingFailoverContinuation(sourceThread, items = [], ancestors = new Set()) {
  const serverId = sourceThread?.meta?.serverId;
  const cwd = String(sourceThread?.meta?.paseoCwd ?? "").trim();
  const sourceProvider = String(sourceThread?.meta?.provider ?? "").trim().toLowerCase().split("/")[0];
  if (!serverId || !cwd || !sourceProvider) return null;
  const errorAtMs = Date.parse(sourceThread?.error?.at ?? sourceThread?.lastAgentAt ?? "") || 0;
  const sourceCreatedMs = Date.parse(sourceThread?.meta?.createdAt ?? "") || 0;
  const minCreatedMs = errorAtMs > 0 ? errorAtMs - 5 * 60_000 : sourceCreatedMs;
  for (const entry of items) {
    const cand = entry?.thread;
    if (!cand || cand.key === sourceThread.key || cand.kind !== "paseo" || cand.archived) continue;
    // A session that handed its work to this one is never its continuation.
    if (ancestors.has(cand.key)) continue;
    if (cand.agentStatus === "error" || cand.error) continue;
    if (cand.meta?.serverId !== serverId) continue;
    if (String(cand.meta?.paseoCwd ?? "").trim() !== cwd) continue;
    const candProvider = String(cand.meta?.provider ?? "").trim().toLowerCase().split("/")[0];
    if (!candProvider || candProvider === sourceProvider) continue;
    if (!titlesMatchForFailover(sourceThread.title, cand.title)) continue;
    const candCreatedMs = Date.parse(cand.meta?.createdAt ?? cand.lastActivityAt ?? "") || 0;
    if (minCreatedMs > 0 && candCreatedMs > 0 && candCreatedMs < minCreatedMs) continue;
    return cand;
  }
  return null;
}

function nudgeProgressMark(itemPr, activeGoal) {
  return {
    head: itemPr?.headOid ?? null,
    unresolved: itemPr?.unresolvedThreads ?? null,
    processed: activeGoal?.cursor?.processed ?? null,
    remaining: activeGoal?.cursor?.remaining ?? activeGoal?.remainingCount ?? null
  };
}

// The same goal continuation (same goal, same words) goes out at most this
// many times while the goal's verified state, its PR and its cursor stay
// the same; then the owner is asked once. A precedent directive goes out
// once per owner turn and evidence state. Neither budget is the ledger's
// attemptsWithoutProgress, which any other playbook's send resets (its
// progress marks differ in shape), and neither lives in the 20-entry nudge
// ring an older send falls out of. On 2026-11-24 fd938468 got one goal
// continuation 15 times (the cap then read a ledger field that never
// existed) and one precedent directive 3 times.
const GOAL_CONTINUATION_MAX_SENDS = 2;
const PRECEDENT_MAX_SENDS = 1;

const laterIso = (a, b) => ((Date.parse(b ?? "") || 0) > (Date.parse(a ?? "") || 0) ? b : a) ?? null;

// The owner's own latest message in a thread, never the Supervisor's: a
// Paseo chat's lastUserAt falls back to Paseo's lastUserMessageAt, which
// every Supervisor send moves. The conversation leaves Supervisor messages
// out.
function ownerTurnAt(thread) {
  const conversation = thread?.meta?.conversation;
  if (thread?.kind === "paseo" || Array.isArray(conversation)) {
    return (Array.isArray(conversation) ? conversation : []).findLast((m) => m?.role === "user")?.at ?? null;
  }
  return thread?.lastUserText ? thread?.lastUserAt ?? null : null;
}

// What a repeated message is about: the goal's verified state, its cursor
// and the thread's PR (state, head, CI, open threads), plus (for a
// precedent) the owner's latest turn. Never the agent's reply or its
// timestamps: an agent that answers without moving any of these made no
// progress. A PR this scan could not read keeps its last read, and an
// owner turn only moves forward (one that left the bounded history is not
// a change), so an unreadable read never looks like progress.
function continuationEvidence(activeGoal, itemPr, { prUnreadable = false, previous = null, ownerTurn = undefined } = {}) {
  const prev = previous?.evidence ?? null;
  const pr = itemPr
    ? { ref: itemPr.ref ?? null, state: itemPr.state ?? null, head: itemPr.headOid ?? null, ci: itemPr.ci?.state ?? null, unresolved: itemPr.unresolvedThreads ?? null }
    : (prUnreadable && prev && "pr" in prev ? prev.pr : null);
  const evidence = {
    goalId: activeGoal?.id ?? null,
    state: activeGoal?.state ?? null,
    verified: activeGoal?.outcomeVerified === true,
    verifiedAt: activeGoal?.verifiedAt ?? null,
    awaitingFollowup: activeGoal?.awaitingFollowup === true,
    cursor: activeGoal?.cursor
      ? { processed: activeGoal.cursor.processed ?? null, remaining: activeGoal.cursor.remaining ?? null, total: activeGoal.cursor.total ?? null }
      : null,
    remainingCount: Number.isInteger(activeGoal?.remainingCount) ? activeGoal.remainingCount : null,
    pr,
    ...(ownerTurn !== undefined ? { ownerTurnAt: laterIso(prev?.ownerTurnAt ?? null, ownerTurn) } : {})
  };
  return { evidence, key: shortHash(JSON.stringify(evidence)) };
}

// What the original chat said after its work moved to a continuation: the
// owner's messages (and the replies around them) newer than that move,
// newest last, bounded. Supervisor messages and provider errors are left
// out. Without a known move time nothing is claimed as news.
function failoverNewsSince(thread, sinceIso) {
  const sinceMs = Date.parse(sinceIso ?? "") || 0;
  if (!sinceMs) return [];
  const rows = (Array.isArray(thread?.meta?.conversation) ? thread.meta.conversation : [])
    .filter((m) => m && ["user", "assistant"].includes(m.role) && (Date.parse(m.at ?? "") || 0) > sinceMs)
    .filter((m) => !/^\[System Error\]/i.test(String(m.text ?? "").trim()) && !providerLimitNotice(m.text))
    .filter((m) => !String(m.text ?? "").startsWith(SUPERVISOR_PREFIX));
  const ownerAt = Date.parse(thread?.lastUserAt ?? "") || 0;
  if (thread?.lastUserText && ownerAt > sinceMs && !rows.some((m) => m.role === "user" && m.text === thread.lastUserText)) {
    rows.push({ role: "user", text: thread.lastUserText, at: thread.lastUserAt });
  }
  return rows.slice(-6).map((m) => `${m.role === "user" ? "Owner" : "Assistant (original chat)"}: ${clampText(redactSecrets(stripAgentInternalMarkup(String(m.text ?? ""))), 700)}`);
}

// A send that reached Paseo but whose turn was not confirmed: blocked, yet
// possibly delivered (a late turn start settles it later). It counts toward
// a repeat cap; a send refused before dispatch (chat busy or changed, host
// down) does not.
function dispatchedUnconfirmed(delivery) {
  if (delivery?.status === "sent") return false;
  // A status check went out in its place: the proposed words never did.
  if (delivery?.statusCheck) return false;
  if (delivery?.unconfirmed === true) return true;
  return /\bmessage accepted\b|turn start unconfirmed|turn confirmation timed out|delivery unavailable or uncertain; no provider fallback/i.test(String(delivery?.detail ?? ""));
}

// Sends of one budget at this evidence (0 when the evidence moved on).
function budgetSends(budget, evidenceKey) {
  return budget && budget.evidenceKey === evidenceKey ? Number(budget.sends) || 0 : 0;
}

// A goal the owner snoozed or paused, or whose last batch is done and waits
// for the owner's sign-off, is never restarted automatically: the sign-off
// request is surfaced by Active Work follow-through instead.
function goalAcceptsAutoContinuation(goal, nowMs = Date.now()) {
  if (!goal || goal.outcomeVerified || goal.state === "done" || goal.state === "paused") return false;
  if (goal.state === "snoozed") {
    const until = Date.parse(goal.snoozedUntil ?? "");
    if (!Number.isFinite(until) || until > nowMs) return false;
  }
  if (goal.awaitingFollowup === true) return false;
  if (goal.cursor && Number(goal.cursor.remaining) === 0) return false;
  if (goal.remainingCountSource === "explicit" && goal.remainingCount === 0) return false;
  return true;
}

// The agent's latest reply for a question's snapshot: its tail, except that
// a DECISION CONTEXT block is kept whole from its marker, so a long context
// reply is not cut before its goal and assignment.
function snapshotAgentSummary(thread) {
  const full = redactSecrets(thread?.lastAgentFull || thread?.lastAgentText || "");
  const marker = full.toUpperCase().lastIndexOf("DECISION CONTEXT");
  if (marker !== -1) return clampTextLines(full.slice(marker), 6000) || null;
  return clampTailLines(full, 1600) || null;
}

function buildQuestionContextSnapshot(thread, pr) {
  if (!thread && !pr) return null;
  const rawWorkspace = typeof thread?.workspace === "string" ? thread.workspace.trim() : "";
  const workspace = rawWorkspace && !/^wks_[0-9a-f]+$/i.test(rawWorkspace) ? clampText(rawWorkspace, 80) : null;
  return {
    threadTitle: clampText(redactSecrets(thread?.title ?? ""), 140) || null,
    workspace,
    repo: thread?.repo ?? pr?.repo ?? null,
    branch: thread?.branch ?? pr?.headRef ?? null,
    provider: thread?.meta?.provider ?? thread?.kind ?? null,
    paseoCwd: thread?.meta?.paseoCwd ?? null,
    paseoWorkspaceId: thread?.meta?.workspaceId ?? null,
    paseoHasWorkspaceId: Boolean(thread?.meta && Object.prototype.hasOwnProperty.call(thread.meta, "workspaceId") && thread.meta.workspaceId !== undefined),
    serverId: thread?.meta?.serverId ?? null,
    aliases: Array.isArray(thread?.meta?.aliases) ? thread.meta.aliases.slice(0, 4) : [],
    agentSummary: snapshotAgentSummary(thread),
    lastUserText: clampTailLines(redactSecrets(thread?.lastUserText || ""), 600) || null,
    lastUserAt: thread?.lastUserAt ?? null,
    lastAgentAt: thread?.lastAgentAt ?? null,
    recentMessages: (thread?.meta?.conversation ?? []).slice(-4).map((m) => ({
      role: m.role === "user" ? "user" : "assistant",
      text: clampTailLines(redactSecrets(m.text ?? ""), 700),
      at: m.at ?? null
    })),
    pr: pr ? {
      ref: pr.ref,
      url: pr.url,
      number: pr.number,
      title: clampText(redactSecrets(pr.title ?? ""), 180) || null,
      bodySummary: pr.bodySummary ?? null,
      state: pr.state ?? null,
      mergedAt: pr.mergedAt ?? null,
      closedAt: pr.closedAt ?? null,
      isDraft: Boolean(pr.isDraft),
      head: String(pr.headOid ?? "").slice(0, 10) || null,
      mergeState: pr.mergeState ?? null,
      ciState: pr.ci?.state ?? null,
      failingChecks: (pr.ci?.failing ?? []).slice(0, 4),
      unresolvedThreads: pr.unresolvedThreads ?? 0,
      additions: Number.isFinite(pr.additions) ? pr.additions : null,
      deletions: Number.isFinite(pr.deletions) ? pr.deletions : null,
      changedFiles: Number.isFinite(pr.changedFiles) ? pr.changedFiles : null,
      files: Array.isArray(pr.files) ? pr.files.slice(0, 12) : [],
      gates: Array.isArray(pr.gates) ? pr.gates.slice(0, 4).map((g) => ({ label: g.label || g.name, state: g.state ?? null })) : [],
      qa: pr.qa ? { required: pr.qa.required ?? null, freshOnHead: pr.qa.freshOnHead ?? null } : null
    } : null
  };
}

// How much of the agent's last message a thread's detail shows.
const DETAIL_EXCERPT_MAX = 12_000;
// Options that only send the owner to the chat: a question with no other is
// answered in the agent's app, never here.
const APP_ONLY_OPTIONS = new Set(["open thread", "opened"]);
// Admin Merge: how long a previewed consent stays confirmable, and the one
// answer every non-owner path gets.
const ADMIN_MERGE_CONSENT_TTL_MS = 5 * 60_000;
// An answer that means "merge this PR" (the card's Merge button, not an answer).
const MERGE_ANSWER_RE = /^\s*(?:merge|merge now|merge pr|merge it|ship|ship it)\s*$/i;
// Free-text owner reply indicating the card is already resolved / can be closed.
const ALREADY_DONE_CUSTOM_ANSWER_RE = /\b(?:already\s+(?:did|done|handled|fixed|merged|closed|resolved|sent|refunded|left)|don'?t\s+worry|no\s+longer\s+needed|ignore\s+(?:this|it)|handled\s+it|never\s*mind|close\s+it|skip\s+it|leave\s+it)\b/i;
const ADMIN_MERGE_OWNER_ONLY = "Admin Merge only runs from the owner's own Admin Merge control, after previewing exactly what it waives.";
// Asks the owner must read in full before any button: a release or deploy,
// a delete, a merge.
const RISKY_ASK = /\b(?:prod(?:uction)?|releas(?:e|es|ed|ing)|deploy(?:s|ed|ing|ment)?|delet(?:e|es|ed|ing|ion)|destroy|wipe|merg(?:e|es|ed|ing)|force[- ]push|rewrite (?:git )?history)\b|--admin\b/i;
const MUTE_HOURS_DEFAULT = 24;
// The asks the owner may answer in their own words: one thread's own
// question, a stuck thread, a ready-to-merge ask. Not a card only the app
// takes, a permission prompt, or a group.
const REPLY_KINDS = new Set(["agent-ask", "stuck", "ready", "completed", "session-error"]);
export const REPLY_MAX = 2000;

// questionView's risky flag: a release, deploy, delete or merge ask.
export function riskyQuestion(question) {
  const text = [question?.title, question?.body, ...(question?.options ?? [])].filter(Boolean).join(" ");
  return Boolean(question?.mergeAsk) || question?.kind === "storage" || (["agent-ask", "agent-card", "ready"].includes(question?.kind) && RISKY_ASK.test(text));
}

export function canReplyTo(question) {
  const isInlineCard = ["agent-card", "prompt"].includes(question?.kind)
    && (
      question?.meta?.app === "paseo"
      || String(question?.threadKey ?? "").startsWith("paseo:")
      || question?.meta?.app === "workbench"
      || String(question?.threadKey ?? "").startsWith("workbench:")
      || question?.meta?.app === "coding"
      || String(question?.threadKey ?? "").startsWith("coding:")
    );
  return typeof question?.threadKey === "string" && Boolean(question.threadKey)
    && (REPLY_KINDS.has(question.kind) || isInlineCard)
    && !((question.threadKeys ?? []).length > 1);
}

// Routes that deliver an owner's answer directly into the owning agent's live
// chat without relaying or forking a background CLI session.
const DIRECT_OWNER_ROUTES = new Set(["computer-use", "paseo-send", "workbench-send", "coding-send"]);

// A risky answer or reply is typed into the agent's app as the owner's,
// never relayed or resumed: an agent refused a relayed "yes".
const RISKY_NO_ROUTE = "risky ask: it is only typed into the agent's app, and this Mac cannot type into it; approve it in the chat";
const RISKY_WAITS = "risky ask: it is only typed into the agent's app";
// Whether the Mac can type into this thread's app later (not a CLI-only Mac).
// The chat's last owner message is this same text, sent within the last
// half hour: its time (HH:MM UTC), else null. Short words ("continue",
// "yes") are meant to repeat; only a real prompt counts.
const DUPLICATE_WINDOW_MS = 30 * 60_000;
const DUPLICATE_MIN_CHARS = 60;
// Exact text, outer whitespace aside: case and inner spacing can be the
// whole correction (an identifier, a Python indent).
const sameWords = (value) => String(value ?? "").trim();

function sameRecentOwnerText(thread, text, now) {
  const at = Date.parse(thread?.lastUserAt ?? "");
  if (!Number.isFinite(at) || now - at > DUPLICATE_WINDOW_MS || sameWords(text).length < DUPLICATE_MIN_CHARS) return null;
  if (sameWords(thread.lastUserText) !== sameWords(text)) return null;
  return `${new Date(at).toISOString().slice(11, 16)} UTC`;
}

function typesLater(thread, deliveryState) {
  return Boolean(uiTargetFor(thread)) && ["computer-use", "computer-use-first"].includes(deliveryState?.mode);
}

// Delivery that failed only because typing into the app has to wait (a
// strict computer-use Mac that cannot type now, or a typed send held back by
// the owner at the keyboard or a running turn). A CLI fallback's failure is
// not about typing, so it stays the owner's to see.
const TYPING_WAITS = /^(computer use not ready|owner using |turn running|frontmost app changed|secure input|waiting for idle|screen saver on|front app unknown|presence check too slow)/;
// A computer-use send that ends this way stops the tick's other ones.
const UI_STALLED = /^(Open Computer Use timed out|Open Computer Use stopped|delivery timed out)/;
function typingWaits(thread, route, deliveryState, delivery) {
  if (!uiTargetFor(thread)) return false;
  if (!route) return deliveryState?.mode === "computer-use" && deliveryState?.ready === false;
  return route === "computer-use" && TYPING_WAITS.test(String(delivery?.detail ?? ""));
}
// A background (CLI) send of a kept answer reports whether it reached the
// agent later; until then the answer is not sent again.
const QUEUED_SENDING_MS = 15 * 60_000;

// Answers kept while the Mac could not type are dropped after this long; the
// paused-nudge alert has told the owner why by then.
const QUEUED_ANSWER_MS = 24 * 60 * 60_000;

// A narrow, deterministic exception for an agent asking whether to run
// the local checks its owner already requested. Never answer "yes": send
// a bounded verification instruction through the normal nudge pipeline.
export function requestedLocalCheck(question, thread, goal, contract) {
  if (!question || question.kind !== "agent-ask" || question.mergeAsk || question.risky
    || question.meta?.ownerGate || question.meta?.wall || question.meta?.ownerBlocker
    || question.meta?.cardId || question.ownerBlocker || question.threadKeys?.length
    || !thread?.key || question.threadKey !== thread.key || thread.agentStatus !== "idle"
    || thread.archived || thread.excluded || thread.watchOnly || thread.error || thread.meta?.watchOnly
    || thread.meta?.activeTurn || thread.meta?.pendingCard || thread.meta?.pendingPermission
    || thread.meta?.blockedOnOwner || thread.meta?.queued || thread.meta?.queueDepth > 0
    || !thread.lastAgentAt || thread.lastAgentAt !== question.agentAskedAt
    || goal?.owner?.threadKey !== thread.key || goal.state !== "active" || goal.permittedNudges !== "resume_owner"
    || contract?.threadKey !== thread.key || contract.status !== "active" || !contract.autoContinue
    || contract.checkpoint !== "finish_in_scope" || contract.reportOnly || contract.skipTests
    || contract.ownerStoppedContinuation || contract.continuationCount > 0 || contract.missingOwnerGoal
    || isServiceTurn(goal.goal) || checkHardRedLine(question).blocked) return false;
  const permission = /^(?:should i|shall i|would you like me to|do you want me to)\s+(?:run|rerun|re-run)\s+(?:the )?(?:local )?(?:unit tests|typecheck|lint checks)\s*(?:now)?\s*\?$/i;
  const reply = String(thread.lastAgentFull || thread.lastAgentText || "").trim();
  if (!permission.test(reply) || !permission.test(String(question.body ?? "").trim())
    || !Array.isArray(question.options) || question.options.length !== 2
    || !question.options.every((o) => /^(?:yes|no)$/i.test(o))) return false;
  const target = reply.match(/unit tests|typecheck|lint checks/i)[0].toLowerCase();
  const instruction = String(goal.goal ?? "").trim().toLowerCase();
  if (checkHardRedLine({ body: instruction }).blocked
    || /\b(?:ask|before|unless|after|until|only if|do not|never|don't|don’t|skip|without|hold|pause|stop|no|approval|permission|if)\b/i.test(instruction)) return false;
  return new RegExp("\\b(?:run|rerun|re-run) (?:the )?(?:local )?" + target + "\\b").test(instruction)
    && question.body.toLowerCase().includes(target);
}

function ownerDelivery(answer) {
  // Options are fixed strings chosen by policy, never agent text.
  return `Owner answer: ${answer}. Continue with that.`;
}

// The owner's own words, typed or spoken: a reply to a question.
function ownerReply(text) {
  return `Owner says: ${text}`;
}

// "retry" on a logged-out / provider-auth / disk-full question means the
// owner fixed it.
const RETRY_DELIVERY = "Owner fixed the blocker (login, provider auth or disk). Retry: continue where you stopped.";
const SWITCHED_FAST_DELIVERY = "Owner switched Speed from Ultrafast to Fast (priority) because Codex promax auth/quota was unavailable. Retry: continue where you stopped.";
const SWITCHED_NORMAL_DELIVERY = "Owner switched Speed from Ultrafast to Normal (default) because Codex promax auth/quota was unavailable. Retry: continue where you stopped.";
const STALE_AGENT_ASK_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const STALE_CODING_AGENT_ASK_MAX_AGE_MS = 24 * 60 * 60_000;
const STALE_PROMPT_TRIAGE_MAX_AGE_MS = 48 * 60 * 60_000;
const AUTO_MODEL_FAILOVER_COOLDOWN_MS = 30 * 60_000;

const TRANSIENT_MODEL_STUCK_ERR_RE = /\b400\b[^\n]{0,40}\bunknown provider for model\b|\bunknown provider for model\b|\bmodel_not_found\b|\bunsupported model\b|\binvalid model\b|\bdoes not have access to model\b/i;

export function isTransientModelErrorStuckQuestion(question, thread = null) {
  if (!question || question.kind !== "stuck") return false;
  if (isFailoverHold(question)) return false;
  if (question.meta?.wall || question.meta?.ownerGate || question.meta?.goalContractId || question.mergeAsk) return false;
  if (question.meta?.ownerBlocker === true || question.meta?.ownerBlocker === "true") {
    // Older workers marked *every* exhausted generic tool retry as
    // owner-only, including a bare model routing failure. Only concede
    // that exact generated card with fresh, single-error evidence.
    return question.playbook === "unblock-snag" && question.meta?.blockerKind === "env-or-tool-snag"
      && thread?.key === question.threadKey
      && !thread?.meta?.pendingPermission && !thread?.meta?.pendingCard && !thread?.meta?.blockedOnOwner
      && (thread.error?.kind === "model-limit" || thread.error?.kind === "provider-auth")
      && /^API Error:\s*(?:400\s+unknown provider for model\s+[\w./:-]+|503\s+auth_(?:unavailable|not_found)\b[^\n?]*)$/i.test(String(thread?.lastAgentFull || thread?.lastAgentText || "").trim());
  }
  const text = [
    question.title,
    question.body,
    question.askContext,
    question.meta?.error,
    thread?.error?.text,
    thread?.lastAgentText
  ].filter(Boolean).join("\n");
  if (!text) return false;
  const classified = classifyErrorText(text);
  const isTransientModelLimit = TRANSIENT_MODEL_STUCK_ERR_RE.test(text)
    || Boolean(classified && (classified.kind === "model-limit" || classified.kind === "overloaded" || classified.kind === "network"));
  if (!isTransientModelLimit) return false;
  const opts = Array.isArray(question.options) ? question.options.map((o) => String(o ?? "").trim().toLowerCase()) : [];
  return opts.length === 0 || opts.some((o) => /^(?:keep going|stop|retry|later|dismiss)$/.test(o));
}

// An unanswered live permission can be days old. Match its identity, not just
// the chat: a new prompt must not keep an earlier, answered card alive.
function stillPendingInPaseo(question, thread) {
  if (thread?.kind !== "paseo" || thread.archived || thread.excluded) return false;
  const id = question?.meta?.paseoPermissionId;
  return Boolean(id && (id === thread.meta?.pendingCard?.requestId || id === thread.meta?.pendingPermission?.id));
}

function isPromptOrTriageQuestion(question) {
  if (!question) return false;
  const kind = String(question.kind ?? "").toLowerCase();
  if (kind === "prompt" || kind === "triage" || kind === "agent-card") return true;
  if (question.meta?.triage === true || question.meta?.triage === "true") return true;
  if (/^triage:/i.test(String(question.dedupeKey ?? ""))) return true;
  if (/\btriage\b/i.test(String(question.playbook ?? ""))) return true;
  return false;
}

function pickFallbackPaseoModel(supportedModels, failedModel, provider = null) {
  const failedLow = String(failedModel ?? "").trim().toLowerCase();
  const candidates = (Array.isArray(supportedModels) ? supportedModels : [])
    .filter((item) => item && typeof item.id === "string" && item.id.trim() && item.selectable !== false)
    .filter((item) => item.id.trim().toLowerCase() !== failedLow);
  if (!candidates.length) return null;
  const prov = provider || inferProviderFamilyFromModel(failedLow) || null;
  const score = (item) => {
    const id = item.id.trim();
    const label = `${id} ${item.label ?? ""}`;
    let base = 100;
    if (/opus/i.test(failedLow)) {
      if (/opus/i.test(label)) base = 300;
      else if (/sonnet/i.test(label)) base = 250;
    } else if (/sonnet/i.test(failedLow)) {
      if (/sonnet/i.test(label)) base = 300;
    }
    const penalty = getModelDegradationPenalty(prov, id);
    return base - penalty;
  };
  candidates.sort((a, b) => score(b) - score(a));
  return candidates[0].id.trim();
}

function buildModelRecoveryResumeMessage(switched) {
  if (switched.resumeScope) return switched.resumeScope;
  const fromLabel = switched?.failedProvider && switched?.sameProvider === false
    ? `${switched.failedProvider}/${switched.failedModel || "unavailable model"}`
    : (switched?.failedModel || "unavailable model");
  const toLabel = switched?.provider && switched?.sameProvider === false
    ? `${switched.provider}/${switched.model}`
    : (switched?.model || "fallback model");
  const header = switched?.sameProvider === false
    ? `Switched provider/model in-place from ${fromLabel} to ${toLabel} because the previous provider/model was unavailable. Retry: continue where you stopped.`
    : `Switched model from ${fromLabel} to ${toLabel} because the previous model was unavailable. Retry: continue where you stopped.`;
  if (switched?.sameProvider === false && switched?.brief) {
    return `${header}\n\nRecent conversation context before failover:\n${clampText(String(switched.brief), 2400)}`;
  }
  return header;
}
// "added" on an account-cap question means new capacity: resume now.
const ADDED_DELIVERY = "Owner added account capacity. Continue where you stopped.";
const RESTART_REPEAT_MS = 10 * 60_000;
const APP_ACTIONS = new Set(["open", "quit", "restart"]);
// A chat an app quit or restart stopped gets its one resume while the
// record is younger than this.
const APP_RESTART_KEEP_MS = 2 * 60 * MIN;
const APP_RESTARTED_DELIVERY = "The owner restarted {app}, which stopped this chat mid-turn. Continue where you stopped.";
// A permission card read on screen holds until the thread moves past it.
const PROMPT_TTL_MS = 6 * 60 * MIN;
const PROMPT_ACTIVITY_SLACK_MS = 5_000;
// A tick's screen read that found no card waits this long (doubling per
// repeat, up to the max) before the same unmoved thread is read again.
const CARDLESS_READ_MS = 15 * MIN;
const CARDLESS_READ_MAX_MS = 2 * 60 * MIN;
// Open Computer Use unable to read an app (cgWindowNotFound): asked about
// once it failed this often, over this many ticks and this long, with no
// good read since.
const UNREADABLE_MIN_HITS = 3;
const UNREADABLE_MIN_TICKS = 2;
const UNREADABLE_MIN_MS = 10 * MIN;
// Outcomes that prove the app's window was read.
const READ_THE_APP = /^(turn running|draft in composer|could not verify thread|thread changed|permission prompt|text mismatch|composer)/;

export class FleetSupervisor {
  // forceMode pins the mode over the owner's saved choice (the dry-run CLI).
  constructor({ dataDir, runtime = null, config = null, deps = {}, executor = null, skip = {}, forceMode = null } = {}) {
    this.dataDirOption = dataDir ?? null;
    this.forceMode = MODES.includes(forceMode) ? forceMode : null;
    this.runtime = runtime;
    this.deps = { ...(deps ?? {}), ...(executor ? { executor } : {}) };
    this.skip = { bb3: false, github: false, ...skip };
    // Background item sends from before this time belong to an earlier
    // process, whose settlement callbacks are gone.
    this._processStartedAtMs = typeof this.deps.now === "function" ? this.deps.now() : Date.now();
    this.proactiveSupervisorChat = config?.proactiveSupervisorChat === true;
    this.proactiveRespectQuietHours = config?.proactiveRespectQuietHours !== false;
    this.proactiveQuietHoursExplicit = config?.proactiveRespectQuietHours === true || config?.notify?.quietHours !== undefined;
    this.proactiveQuietHours = config?.notify?.quietHours ?? null;
    this.proactiveTimeZone = config?.notify?.timeZone ?? config?.timeZone ?? null;
    this.config = config?.paths && config?.limits ? config : resolveFleetConfig(process.env, config ?? {});
    this._store = null;
    this._sessionIndex = null;
    this._indexingPromise = null;
    this._executor = null;
    this._notifier = null;
    this._playbooks = null;
    this.timer = null;
    this.kickTimer = null;
    this.running = null;
    this.lastTickAt = null;
    this.lastError = null;
    this.lastThreads = new Map();
    this.knownThreads = new Map();
    this.allDiscoveredThreads = new Map();
    this.knownRows = new Map();
    this.lastPrs = new Map();
    this.lastSuppressedPaseoCount = 0;
    // threadKey -> scan ordinal. Activity alone must not keep quiet chats
    // outside the scan forever when a fleet is larger than maxThreads.
    this.scopeReadAt = new Map();
    // threadKey -> { classified, pr } and the infra and manager the last scan
    // read: what the owner's Push now decides from (pushNow).
    this.lastItems = new Map();
    this.pushing = new Set();
    this.lastInfra = null;
    this.lastManager = null;
    // key -> { group, since }: when each thread entered its watch group.
    this.watchSince = new Map();
    this.branchLookups = new Map();
    // ref -> last MERGED or CLOSED read, for ticks GitHub cannot answer.
    this.settledPrs = new Map();
    // ref -> the last read GitHub answered (any state), for fingerprints
    // only: an unread PR is unchanged evidence (reviewOpenQuestions).
    this.lastPrReads = new Map();
    // ref -> when GitHub last answered for it; refs this scan left unread.
    this.prReadAt = new Map();
    this.unreadPrRefs = new Set();
    // Refs GitHub reported MERGED: final, so never read again as candidates.
    this.mergedPrs = new Set();
    // Conductor thread key -> the PR the last scan that read GitHub picked.
    this.conductorPicks = new Map();
    this.answering = new Set();
    this._uiDriver = undefined;
    this._uiBlockedSince = null;
    // threadKey -> { text, buttons, stateId, at }: permission cards a send,
    // read or click saw on screen.
    this.prompts = new Map();
    // app -> { since, hits: [{ at, tick }] }: reads Open Computer Use failed.
    this.unreadable = new Map();
    // threadKey -> { mark, at, count }: tick reads that found no card.
    this.cardlessReads = new Map();
    this.tickCount = 0;
    this.lastDelivery = { mode: this.config.delivery ?? "cli", ready: null, detail: null, checkedAt: null };
    this._reviewRunner = null;
    this.lastReview = { at: null, failedAt: null, error: null, ran: null };
    // New questions waiting on the review: hidden from the state the main
    // mirrors until the review has seen them.
    this.awaitingReview = new Set();
    // cache key -> { verdict, at }; see judgeNudges.
    this.judgeCache = new Map();
    this.judgeDownUntil = 0;
    this.judgeError = null;
    // threadKey -> when the judge last read it (a verdict or a failure), so
    // the per-scan cap rotates past threads that keep failing.
    this.judgeTriedAt = new Map();
    // question.id -> when an existing open question was last re-evaluated
    // against precedents, so the per-tick attempt cap rotates across the backlog.
    this.precReevalTriedAt = new Map();
    // threadKey -> when the owner last answered one of its questions.
    this.ownerAnsweredAt = new Map();
    // token -> the owner's previewed Admin Merge (see previewAdminMerge).
    this.adminMergeConsents = new Map();
    // One Merge / Admin Merge per PR at a time across every card naming it,
    // and each PR's last outcome for its cards (merge-attempts.js).
    this.mergeAttempts = new MergeAttempts({ now: () => this.now() });
    // Closed-loop handoff watches for owner directives & strategic iteration enforcement.
    this.handoffWatches = new HandoffWatchStore({ dir: path.join(this.dataDir, "fleet"), now: () => this.now() });
    // `${stewardThreadKey}|${domain}|${scope}` -> timestamp of last delegated ops ping.
    this.stewardDelegations = new Map();
    // `${stewardThreadKey}|${domain}|${scope}` -> { started, done } for in-flight background sends.
    this.pendingStewardDeliveries = new Map();
    // question.id -> delegated once already (if snooze expires still blocked,
    // escalate cleanly to Needs You instead of looping forever).
    this.delegatedQuestions = new Set();
    // blockedThreadKey -> active sibling-agent unblock watch { blockedThreadKey, siblingThreadKey, siblingLabel, blockerFingerprint, startedAt, expiresAt }.
    this.blockerCoordinations = new Map();
    // `${blockedThreadKey}|${siblingThreadKey}|${blockerFingerprint}` -> timestamp of last coordination attempt (anti-loop cooldown).
    this.blockerCoordinationHistory = new Map();
    this._wordOfModelRefreshAt = 0;
    this._wordOfModelRefreshing = null;
    // repoOpenPrs: ref ("owner/repo#123") -> open PR summary from periodic repo-wide scan.
    this.repoOpenPrs = new Map();
    this._repoOpenPrsAt = new Map();
  }

  now() {
    return typeof this.deps.now === "function" ? this.deps.now() : Date.now();
  }

  get dataDir() {
    return this.dataDirOption ?? resolveDataDir();
  }

  // Loaded with the store, which opens on first use.
  get uiBlockedSince() {
    this._uiBlockedSince ??= this.store.uiBlockedSince();
    return this._uiBlockedSince;
  }

  // Owner-approved handoffs held while their chat's Paseo host is offline.
  get handoffs() {
    this._handoffs ??= new HandoffQueue({ dir: path.join(this.dataDir, "fleet"), now: () => this.now() });
    return this._handoffs;
  }

  get ownerDirectives() {
    this._ownerDirectives ??= new OwnerDirectiveStore({ dir: path.join(this.dataDir, "fleet") });
    return this._ownerDirectives;
  }

  directiveThread(key) {
    return this.lastThreads.get(key) ?? this.allDiscoveredThreads?.get(key) ?? this.knownThreads.get(key) ?? null;
  }

  directiveAliases(key, target = null) {
    const keys = new Set([key, ...(target?.meta?.aliases ?? []), target?.meta?.claudeKey].filter(Boolean));
    // Only explicit equivalence/continuation links, never repo/title overlap.
    const provenance = this.lastTransferredRefs?.externalRefs;
    const transfers = this.lastTransferredRefs?.byPaseoRef;
    const failovers = Object.entries(this.store.state?.providerFailovers ?? {});
    let size;
    do {
      size = keys.size;
      for (const current of keys) {
        const t = this.directiveThread(current);
        for (const alias of [...(t?.meta?.aliases ?? []), t?.meta?.claudeKey]) if (alias) keys.add(alias);
        const replacement = this.store.providerFailoverFor?.(current)?.newKey;
        if (replacement) keys.add(replacement);
      }
      for (const [from, to] of failovers) if (keys.has(to?.newKey)) keys.add(from);
      for (const ref of provenance ?? []) {
        // A bare agent id is not globally unique across Paseo hosts.
        if (!ref.includes(".")) continue;
        const paseoKey = "paseo:" + ref.replace(/^paseo:/, "");
        const id = transfers?.get(ref);
        if (!id) continue;
        const codingKey = "coding:" + id;
        if (keys.has(codingKey) || keys.has(paseoKey)) { keys.add(paseoKey); keys.add(codingKey); }
      }
      for (const map of [this.lastThreads, this.allDiscoveredThreads, this.knownThreads]) {
        for (const t of map?.values() ?? []) {
          if (keys.has(t?.key) || (!keys.has(t?.meta?.claudeKey) && !t?.meta?.aliases?.some(k => keys.has(k)))) continue;
          keys.add(t.key);
        }
      }
    } while (keys.size > size);
    keys.delete(key);
    return [...keys];
  }

  ownerDirective(target, purpose = "remind", { exact = false } = {}) {
    if (!target || !this.ownerDirectives.rows.size) return null;
    const key = target.threadKey ?? target.key ?? target.owner?.threadKey ?? null;
    const cached = key ? this.directiveThread(key) : null;
    const scope = { ...cached, ...target };
    if (exact && !target.prRef && !target.pr?.ref) {
      // A nearby PR is not the scope of a standalone ask or request.
      delete scope.pr;
      delete scope.prRefs;
    }
    return directiveFor(this.ownerDirectives.matching(scope, {
      aliases: key ? this.directiveAliases(key, scope) : [],
      organization: this.store.state?.organization
    }), purpose);
  }

  questionDirective(question, purpose = "remind") {
    const keys = [...new Set([question?.threadKey, ...(question?.threadKeys ?? [])].filter(Boolean))];
    const questionId = question?.id;
    const shared = { questionId, prRef: question?.prRef, contextSnapshot: question?.contextSnapshot };
    if (keys.length <= 1) return this.ownerDirective({ ...shared, threadKey: keys[0], project: question?.project }, purpose, { exact: true });
    // One quiet member must not hide or block an unrelated grouped decision.
    const hits = keys.map(threadKey => this.ownerDirective({ questionId, threadKey }, purpose, { exact: true }));
    return hits.every(Boolean) ? hits[0] : null;
  }

  directiveContext(input = {}) {
    const card = input.focusedCardId && this.store.question(input.focusedCardId);
    const key = card?.threadKey ?? input.threadKey ?? input.focusedThreadKey;
    const t = input.thread ?? (key ? this.directiveThread(key) : null);
    const knownKey = input.threadKey ?? (t ? key : null);
    const org = this.store.state?.organization;
    const project = org?.threadAssignments?.[key]?.project ?? t?.project ?? t?.repo?.split("/").at(-1);
    return {
      threadKey: knownKey,
      questionId: card?.id,
      requestId: input.requestId,
      prRef: card?.prRef ?? t?.pr?.ref,
      prRefs: t?.prRefs,
      repo: t?.repo,
      project,
      projects: [...(org?.projects ?? []).map(p => p.name), ...(this.lastPortfolioProjectNames ?? []),
        ...[...this.lastThreads.values()].map(t => org?.threadAssignments?.[t.key]?.project ?? t.project ?? t.repo?.split("/").at(-1))],
      projectAliases: org?.projectAliases
    };
  }

  // The branded chat principal cannot be supplied by a model/tool argument.
  recordOwnerDirectiveTurn(input, principal) {
    if (!isOwnerPrincipal(principal)) return null;
    return this.captureOwnerDirectiveTurn(input);
  }

  // Called only by owner-authenticated transports and local source adapters.
  captureOwnerDirectiveTurn(input) {
    const at = directiveTimestamp(input.at ?? this.now(), this.now());
    if (!at || !input.source) return null;
    if (!/\b(?:myself|remind|notify|ping|do not|don[’']t|never|reopen|stop|hold)\b/i.test(input.text ?? "")) return null;
    const parsed = parseOwnerDirectives(input.text, this.directiveContext(input));
    if (!parsed.directives.length) return null;
    const recorded = this.ownerDirectives.record(parsed.directives.map(event => ({ ...event, at, source: input.source })));
    if (recorded.length) {
      // Keep card evidence but clear its existing outreach copy. Reopening a
      // directive is not a task approval, answer, or verification.
      for (const q of this.store.openQuestions()) {
        if (q.outreachId && this.questionDirective(q)) this.resolveOutreach(q, "owner-directive", "dismissed");
      }
      this.emitFleet("owner-directives-updated");
    }
    return { controlOnly: parsed.controlOnly, directives: parsed.directives };
  }

  // The GitHub GraphQL cooldown every caller here shares (pollers, repo
  // status, pre-send checks, the owner's Merge), kept with the fleet data.
  get githubThrottle() {
    this._githubThrottle ??= this.deps.githubThrottle ?? throttleFor(this.dataDir ? path.join(this.dataDir, "fleet", "github-throttle.json") : null);
    return this._githubThrottle;
  }

  get store() {
    if (!this._store) {
      const store = new FleetStore({
        dir: path.join(this.dataDir, "fleet"), defaultMode: this.config.mode, limits: this.config.limits, now: () => this.now()
      });
      // Judge asks an older build keyed its own way take today's keys.
      store.migrateJudgeAskKeys(agentAskKey);
      this._store = store;
      const origResolveQuestion = store.resolveQuestion.bind(store);
      store.resolveQuestion = (id, reason = null) => {
        const resolved = origResolveQuestion(id, reason);
        if (resolved) this.emitFleet("requests-updated");
        return resolved;
      };
      const origRecordTerminalPr = store.recordTerminalPr.bind(store);
      store.recordTerminalPr = (ref, outcome) => {
        const prev = store.terminalPr(ref);
        const entry = origRecordTerminalPr(ref, outcome);
        const changed = Boolean(
          entry
          && (
            prev?.state !== entry.state
            || prev?.mergedAt !== entry.mergedAt
            || prev?.closedAt !== entry.closedAt
          )
        );
        if (changed && (SETTLED_PR_STATES.has(entry.state) || SETTLED_PR_STATES.has(prev?.state))) {
          this.emitFleet("requests-updated");
        }
        return entry;
      };
    }
    return this._store;
  }

  get sessionIndex() {
    if (!this._sessionIndex) {
      if (this.deps.sessionIndex) {
        this._sessionIndex = this.deps.sessionIndex;
      } else {
        const tmpRoot = os.tmpdir();
        const inTempTestDir = Boolean(this.dataDir && path.resolve(this.dataDir).startsWith(path.resolve(tmpRoot) + path.sep));
        this._sessionIndex = new FleetSessionIndex({
          dir: path.join(this.dataDir, "fleet"),
          budgetGuard: this.runtime?.budget ?? null,
          forceHash: inTempTestDir
        });
      }
    }
    return this._sessionIndex;
  }

  get mode() {
    return this.forceMode ?? this.store.mode ?? this.config.mode;
  }

  // Disk space (storage.js): its scans run on their own timer; the tick only
  // reads free space and the cached plans. deps.storage: test doubles.
  get storage() {
    this._storage ??= new StorageManager({
      config: this.config, dir: path.join(this.store.dir, "storage"), store: this.store, deps: this.deps.storage ?? {},
      getMode: () => this.mode, now: () => this.now(),
      busyCwds: () => [...this.lastThreads.values()].filter((thread) => thread?.agentStatus === "running" && thread.cwd).map((thread) => thread.cwd)
    });
    return this._storage;
  }

  // Files and long text the owner hands to a chat, by content, until they
  // are uploaded to that chat's Paseo host (handoff-blobs.js).
  get handoffBlobs() {
    this._handoffBlobs ??= this.deps.handoffBlobs ?? new HandoffBlobStore({ dir: path.join(this.store.dir, "handoff-files"), now: () => this.now() });
    return this._handoffBlobs;
  }

  // One chunk of a file the owner's paired device hands to a chat.
  putHandoffFileChunk(input = {}) {
    return this.handoffBlobs.putChunk(input);
  }

  get executor() {
    if (!this._executor) {
      const executor = this.deps.executor ?? createExecutor({
        config: this.config, run: this.deps.run, store: this.store, handoffBlobs: this.handoffBlobs, readLivePeers: this.deps.readLivePeers ?? claude.readLivePeers,
        workbenchDelivery: this.deps.workbenchDelivery ?? ((opts) => deliverWorkbench({ ...opts, client: this.runtime?.workbench ?? null })),
        codingDelivery: this.deps.codingDelivery ?? ((opts) => this._deliverCodingThread(opts)),
        refreshThread: (thread) => this.refreshThread(thread),
        ui: this.uiDriver, knownThreads: () => [...this.lastThreads.values()],
        // A relay delivery's own model request is metered (never paused: it
        // carries a message that was already decided).
        onModelCall: ({ stage, ok, model }) => this.usage.model(stage, { calls: 1, items: 1, ok, model })
      });
      // An app send that waited only on the owner's presence arms the idle
      // watcher (idleCheck), from its latest block; everything else is the
      // executor's own. The owner's own message is not kept for a later scan
      // (its caller gets the block), so it arms nothing.
      // (A frozen executor, like the scan CLI's, stays the one that decides.)
      const wrapped = Object.create(executor);
      Object.defineProperty(wrapped, "deliver", {
        enumerable: true, writable: true,
        value: async (args) => {
          const origin = args?.originThreadKey && args.originThreadKey !== args?.thread?.key
            ? this.ownerDirective({ threadKey: args.originThreadKey, prRef: args.prRef }, "act") : null;
          const held = origin ?? this.ownerDirective({ ...args?.thread, prRef: args?.prRef ?? args?.thread?.prRef }, "act");
          if (held) return { status: "blocked", route: args?.route ?? null, detail: directiveReason(held.kind) };
          const result = await executor.deliver(args);
          if (isPresenceBlock(result) && args?.playbook !== "owner-message") this.idleWorkAt = this.now();
          return result;
        }
      });
      this._executor = wrapped;
    }
    return this._executor;
  }

  // Types into Conductor / the Codex app. An injected executor (tests, the
  // dry-run scan) gets none, so readiness is never probed for it.
  get uiDriver() {
    if (this._uiDriver !== undefined) return this._uiDriver;
    if (this.deps.uiDriver !== undefined) this._uiDriver = this.deps.uiDriver;
    else if (this.deps.executor) this._uiDriver = null;
    else {
      // An orphaned input's pause outlives a restart (see ORPHAN_HOLD_MS).
      UI_INPUT_LATCH.persistTo(path.join(this.store.dir, "ui-input-orphaned.json"));
      this._uiDriver = createUiDriver({
        config: this.config,
        run: this.deps.run ?? runCommand,
        evidenceDir: path.join(this.store.dir, "logs", "ui"),
        activeSessions: () => this.runtime?.computerUseLog?.listSessions?.({ status: "active" }) ?? [],
        now: () => this.now()
      });
    }
    return this._uiDriver;
  }

  // { mode, ready, detail }: ready is null when not probed (cli, or no driver).
  // deadlineAt: a remote caller's. Its probes end before it, and a request
  // with no time left reports computer use not ready (the send waits).
  async probeDelivery({ deadlineAt = null } = {}) {
    if (this.config.paseo?.enabled && this.config.paseo.only) {
      return this.lastDelivery = { mode: "paseo", ready: null, detail: "Paseo native delivery checks each chat before sending", checkedAt: new Date(this.now()).toISOString() };
    }
    const mode = this.config.delivery ?? "cli";
    let state = { mode, ready: null, detail: null };
    const driver = mode === "cli" ? null : this.uiDriver;
    const left = () => (Number.isFinite(deadlineAt) ? deadlineAt - DEADLINE_MARGIN_MS - Date.now() : SOURCE_TIMEOUT_MS);
    if (driver?.readiness) {
      if (left() <= 0) return { mode, ready: false, detail: "no time left in this request" };
      try {
        const result = await withTimeout(Promise.resolve(driver.readiness()), Math.min(SOURCE_TIMEOUT_MS, left()), "computer-use readiness");
        state = { mode, ready: result?.ready === true, detail: result?.ready === true ? null : clampText(result?.detail ?? "not ready", 160) };
        if (state.ready && mode === "computer-use-first" && driver.appRunning) state.apps = await this.probeApps(driver, left);
      } catch (error) {
        state = { mode, ready: false, detail: clampText(`readiness check failed: ${error?.message ?? error}`, 160) };
      }
    }
    this.lastDelivery = { ...state, checkedAt: new Date(this.now()).toISOString() };
    return state;
  }

  // bundleId -> running (true/false), or null when it could not be told.
  async probeApps(driver, left = () => SOURCE_TIMEOUT_MS) {
    const apps = {};
    for (const { bundleId } of Object.values(UI_APPS)) {
      try {
        if (left() <= 0) throw new Error("no time left");
        apps[bundleId] = await withTimeout(Promise.resolve(driver.appRunning(bundleId)), Math.min(SOURCE_TIMEOUT_MS, left()), "app presence");
      } catch {
        apps[bundleId] = null;
      }
    }
    return apps;
  }

  // Why an answer or resume has no route, in the owner's words.
  noRouteDetail(thread, delivery) {
    if (!thread) return "thread not seen since restart: scan first";
    if (thread.archived) return "the chat is archived; nothing was sent";
    if (delivery?.mode === "computer-use") {
      if (!uiTargetFor(thread)) return "no app shows this thread (terminal session): open it to answer";
      if (delivery.ready === false) return `computer use not ready: ${delivery.detail ?? "check Open Computer Use"}`;
    }
    return "no live route: open the thread to answer";
  }

  // The nudge judge; tests inject a fake one (deps.judge) or its run.
  get nudgeJudge() {
    if (this.deps.judge !== undefined) return this.deps.judge;
    this._nudgeJudge ??= createNudgeJudge({ config: this.config, run: this.deps.judgeRun ?? this.deps.run ?? runCommand });
    return this._nudgeJudge;
  }

  // Lightweight `/v1/decisions` (`gpt-6-luna`) keep-alive gate; 0% codex-lb draw.
  get decisionsGate() {
    if (this.deps.decisionsGate !== undefined) return this.deps.decisionsGate;
    this._decisionsGate ??= createDecisionsKeepAliveGate({
      config: this.config,
      env: this.deps.env ?? {},
      fetchImpl: this.deps.decisionsFetch ?? this.deps.fetchImpl ?? globalThis.fetch,
      now: () => this.now(),
      meter: (record) => this.usage.model("decisions:keep-alive", record)
    });
    return this._decisionsGate;
  }

  // Per-source freshness (freshness.js) and the usage meter (usage-meter.js),
  // both kept in the fleet store so a restart keeps "last good check".
  get sourceHealth() {
    this._sourceHealth ??= new SourceHealth({ state: this.store.sourceHealthState(), now: () => this.now() });
    return this._sourceHealth;
  }

  get usage() {
    if (!this._usage) {
      this._usage = new UsageMeter({ state: this.store.usageState(), now: () => this.now(), save: () => this.store.saveSoon() });
      const throttle = this.githubThrottle;
      if (throttle && !throttle.meter) throttle.meter = (record) => this._usage.api("github", record);
    }
    return this._usage;
  }

  // OpenAGI's own daily model budget (runtime BudgetGuard). Spent: the
  // Supervisor's model-backed stages pause until it resets; deterministic
  // reconciliation keeps running. Returns null, or { detail, nextRetryAt }.
  modelBudgetPause() {
    let status;
    try { status = this.deps.modelBudget ? this.deps.modelBudget() : this.runtime?.budget?.status?.(); } catch { return null; }
    if (!status?.exceeded) return null;
    return {
      detail: `$${Number(status.spentUsd ?? 0).toFixed(2)} of $${Number(status.effectiveLimitUsd ?? status.dailyUsdLimit ?? 0).toFixed(2)} today`,
      nextRetryAt: status.resetsAt ?? this.budgetResetAt()
    };
  }

  // When the budget's day ends, in its own time zone (15-minute steps).
  budgetResetAt() {
    const budget = this.runtime?.budget;
    if (typeof budget?.dayKeyFor !== "function") return null;
    const now = this.now();
    const today = budget.dayKeyFor(new Date(now));
    for (let step = 1; step <= 26 * 4; step += 1) {
      const at = now + step * 15 * MIN;
      if (budget.dayKeyFor(new Date(at)) !== today) return new Date(at).toISOString();
    }
    return null;
  }

  // The models row of freshness: paused for the budget, an error while the
  // review keeps failing, live otherwise.
  // fromRead (a state read between scans): only a budget pause starting or
  // ending is applied, so a read never refreshes "last good check".
  noteModelHealth({ fromRead = false } = {}) {
    const anyModel = Boolean(this.config.review?.enabled || this.decisionsGate?.enabled || this.nudgeJudge?.enabled);
    if (!anyModel) { this.sourceHealth.forget("models"); return; }
    const pause = this.modelBudgetPause();
    if (pause) { this.sourceHealth.paused("models", FRESHNESS_REASONS.MODEL_BUDGET, pause); return; }
    if (fromRead) {
      const entry = this.store.sourceHealthState().models;
      if (entry?.reason === FRESHNESS_REASONS.MODEL_BUDGET) this.sourceHealth.ok("models");
      return;
    }
    const failedAt = this.lastReview?.failedAt ?? null;
    if (failedAt && this.now() - failedAt < REVIEW_RETRY_MS) {
      this.sourceHealth.error("models", { detail: `question review failed: ${this.lastReview.error ?? "unknown"}`, nextRetryAt: new Date(failedAt + REVIEW_RETRY_MS).toISOString() });
      return;
    }
    this.sourceHealth.ok("models");
  }

  knownRepoSlugs() {
    const candidateRepos = new Set();
    for (const ref of this.lastPrReads?.keys?.() ?? []) {
      const r = parsePrRef(ref)?.repo;
      if (r) candidateRepos.add(r);
    }
    for (const ref of Object.keys(this.store?.terminalPrs?.() ?? {})) {
      const r = parsePrRef(ref)?.repo;
      if (r) candidateRepos.add(r);
    }
    for (const ref of this.repoOpenPrs?.keys?.() ?? []) {
      const r = parsePrRef(ref)?.repo;
      if (r) candidateRepos.add(r);
    }
    for (const t of this.lastThreads?.values?.() ?? []) {
      if (t?.repo) candidateRepos.add(t.repo);
    }
    for (const t of this.knownThreads?.values?.() ?? []) {
      if (t?.repo) candidateRepos.add(t.repo);
    }
    for (const r of this.knownRows?.values?.() ?? []) {
      if (r?.repo) candidateRepos.add(r.repo);
      if (r?.pr?.ref) {
        const parsed = parsePrRef(r.pr.ref);
        if (parsed?.repo) candidateRepos.add(parsed.repo);
      }
    }
    for (const proj of this.store?.organization?.()?.projects ?? []) {
      for (const m of proj?.matchers ?? []) {
        if (typeof m === "string" && /^[^/\s]+\/[^/\s]+$/.test(m.trim())) {
          candidateRepos.add(m.trim());
        }
      }
    }
    for (const q of this.store?.openQuestions?.() ?? []) {
      const qRepo = parsePrRef(q?.prRef)?.repo
        ?? q?.contextSnapshot?.repo
        ?? parsePrRef(q?.contextSnapshot?.pr?.ref)?.repo
        ?? null;
      if (qRepo && /^[^/\s]+\/[^/\s]+$/.test(String(qRepo).trim())) {
        candidateRepos.add(String(qRepo).trim());
      }
    }
    return candidateRepos;
  }

  resolveKnownPrForQuestion(question, known = null, inferredRef = null) {
    const prRef = inferredRef ?? question?.prRef ?? null;
    const prRefLower = prRef ? String(prRef).trim().toLowerCase() : null;
    const ledger = this.store?.terminalPrs?.() ?? {};
    const term = prRef ? terminalEntry(ledger, prRef) : null;
    const lookupMapCI = (map) => {
      if (!prRef || !map?.get) return null;
      const exact = map.get(prRef);
      if (exact) return exact;
      for (const [k, v] of map.entries?.() ?? []) {
        if (String(k ?? "").trim().toLowerCase() === prRefLower) return v;
      }
      return null;
    };
    const liveRead = lookupMapCI(this.lastPrs) ?? lookupMapCI(this.lastPrReads) ?? null;
    const rowPrRaw = question?.threadKey ? (this.knownRows?.get?.(question.threadKey)?.pr ?? null) : null;
    const rowPr = rowPrRaw && (!prRefLower || !rowPrRaw.ref || String(rowPrRaw.ref).trim().toLowerCase() === prRefLower)
      ? rowPrRaw
      : null;
    const snapPrRaw = question?.contextSnapshot?.pr ?? null;
    const snapPr = snapPrRaw && (!prRefLower || !snapPrRaw.ref || String(snapPrRaw.ref).trim().toLowerCase() === prRefLower)
      ? snapPrRaw
      : null;
    const knownPrRaw = known?.pr ?? null;
    const knownPr = knownPrRaw && (!prRefLower || !knownPrRaw.ref || String(knownPrRaw.ref).trim().toLowerCase() === prRefLower)
      ? knownPrRaw
      : null;
    return {
      ref: prRef ?? liveRead?.ref ?? rowPr?.ref ?? snapPr?.ref ?? knownPr?.ref ?? null,
      state: term?.state ?? liveRead?.state ?? rowPr?.state ?? snapPr?.state ?? knownPr?.state ?? null,
      title: liveRead?.title ?? rowPr?.title ?? snapPr?.title ?? knownPr?.title ?? null
    };
  }

  inferQuestionPrRef(question, knownThread = null) {
    if (!question) return null;
    const knownRepos = this.knownRepoSlugs();
    let fallbackRepo = knownThread?.repo
      ?? question.contextSnapshot?.repo
      ?? parsePrRef(knownThread?.prRefs?.[0])?.repo
      ?? null;
    // Check explicit question text first so a misattributed `question.prRef`
    // (e.g. `spshulem/ai-seo#376` when title explicitly says `bb-website #376`)
    // never overrides the explicitly named repository.
    const explicitDirect = extractExplicitQuestionPrRef(question, fallbackRepo, { knownRepos });
    // Existing cards can have persisted a PR inferred from an appended note.
    if (prOnlyInRecoveryContext(question, question.prRef ?? knownThread?.prRefs?.[0])) return explicitDirect;
    if (question.prRef && parsePrRef(question.prRef)) {
      if (hasConflictingNamedRepoPr(question, question.prRef)) {
        return explicitDirect ?? null;
      }
      return question.prRef;
    }
    if (explicitDirect) return explicitDirect;
    const threadPr = knownThread?.prRefs?.[0] ?? null;
    if (threadPr && hasConflictingNamedRepoPr(question, threadPr)) {
      return null;
    }
    return threadPr;
  }

  settleMergedMergeCards() {
    const ledger = this.store.terminalPrs();
    for (const question of this.store.openQuestions()) {
      const known = question.threadKey ? (this.lastThreads?.get?.(question.threadKey) ?? this.knownThreads?.get?.(question.threadKey) ?? null) : null;
      if (hasFollowupChoice(question)) continue;
      const inferredRef = this.inferQuestionPrRef(question, known);
      if (isGoalGateQuestion(question)) {
        const prInfo = this.resolveKnownPrForQuestion(question, known, inferredRef);
        const number = parsePrRef(prInfo.ref ?? inferredRef ?? question.prRef)?.number;
        if (isNonDeployGoalGate(question) && (prInfo.state === "MERGED" || prInfo.state === "CLOSED")) {
          this.store.resolveQuestion(question.id, `${number ? `#${number}` : "PR"} ${prInfo.state.toLowerCase()}`);
          this.resolveOutreach(question, "resolved", "dismissed");
          continue;
        }
        if (isDeployApprovalGoalGate(question)) {
          const replyText = known?.lastAgentFull || known?.lastAgentText || question.askContext || "";
          if (replyText && isAlreadyDeployedAndVerified(replyText)) {
            this.store.resolveQuestion(question.id, "already deployed and verified live");
            this.resolveOutreach(question, "resolved", "dismissed");
            continue;
          }
          if (prInfo.state === "CLOSED") {
            this.store.resolveQuestion(question.id, `${number ? `#${number}` : "PR"} closed`);
            this.resolveOutreach(question, "resolved", "dismissed");
            continue;
          }
          if (prInfo.state === "MERGED" && isNonDeployPrTitle(prInfo.title)) {
            this.store.resolveQuestion(question.id, `${number ? `#${number}` : "PR"} merged (non-deploy PR)`);
            this.resolveOutreach(question, "resolved", "dismissed");
            continue;
          }
          if (prInfo.state !== "OPEN" && replyText && isExternallyMergedCompleteWithoutDeployAsk(replyText)) {
            this.store.resolveQuestion(question.id, `${number ? `#${number}` : "PR"} complete and merged externally`);
            this.resolveOutreach(question, "resolved", "dismissed");
            continue;
          }
        }
      }
      const entry = mergeCardBlocked(ledger, { ...question, prRef: inferredRef ?? question.prRef, mergeAsk: question.mergeAsk === true });
      if (!entry) continue;
      // The same wording as settledAsk ("#7 merged").
      const number = parsePrRef(inferredRef ?? question.prRef)?.number;
      this.store.resolveQuestion(question.id, `${number ? `#${number}` : "PR"} merged`);
      this.resolveOutreach(question, "resolved", "dismissed");
    }
  }

  // lastPrReads, compact, kept in the store across restarts (bounded).
  loadLastPrReads() {
    if (this._lastPrReadsLoaded) return;
    this._lastPrReadsLoaded = true;
    for (const [ref, pr] of Object.entries(this.store.lastPrReadsState())) {
      if (ref && pr && typeof pr === "object" && !this.lastPrReads.has(ref)) this.lastPrReads.set(ref, pr);
      // When GitHub last answered for this PR, so its card's "as of" time
      // is its own after a restart.
      const readAt = Date.parse(pr?.readAt ?? "");
      if (ref && Number.isFinite(readAt) && !this.prReadAt.has(ref)) this.prReadAt.set(ref, readAt);
    }
  }

  persistLastPrReads() {
    // Every field the review fingerprint reads (review.js prView, less
    // updatedAt), so a restart is not a change.
    const compact = (pr) => ({
      ref: pr.ref ?? null, number: pr.number ?? null, state: pr.state ?? null, ci: { state: pr.ci?.state ?? null }, mergeState: pr.mergeState ?? null,
      headOid: pr.headOid ?? null, headRef: pr.headRef ?? null, reviewDecision: pr.reviewDecision ?? null, isDraft: pr.isDraft === true, mergeable: pr.mergeable ?? null,
      title: typeof pr.title === "string" ? pr.title.slice(0, 200) : null,
      ...(pr.bodySummary ? { bodySummary: String(pr.bodySummary).slice(0, 1000) } : {}),
      ...(Number.isFinite(pr.additions) ? { additions: pr.additions } : {}),
      ...(Number.isFinite(pr.deletions) ? { deletions: pr.deletions } : {}),
      ...(Number.isFinite(pr.changedFiles) ? { changedFiles: pr.changedFiles } : {}),
      createdAt: pr.createdAt ?? null, mergedAt: pr.mergedAt ?? null, closedAt: pr.closedAt ?? null
    });
    const readAtOf = (ref) => (Number.isFinite(this.prReadAt.get(ref)) ? { readAt: new Date(this.prReadAt.get(ref)).toISOString() } : {});
    const entries = [...this.lastPrReads].slice(-400).map(([ref, pr]) => [ref, { ...compact(pr), ...readAtOf(ref) }]);
    this.store.setLastPrReads(Object.fromEntries(entries));
  }

  // A verified terminal PR outcome from any path: the scan's poll, an
  // owner's merge (live action), or a pushed event. Persisted at once.
  // A merge's own answer as a ledger record. GitHub's mergedAt when it gave
  // one; else, for a merge that happened just now, the observed time marked
  // inferred (a later poll replaces it); an older merge GitHub gave no time
  // for ("already merged") keeps none: never an invented event time.
  mergeOutcomeRecord(outcome, headOid = null) {
    const reported = Number.isFinite(Date.parse(outcome?.mergedAt ?? "")) ? outcome.mergedAt : null;
    const justNow = outcome?.status === "merged";
    return {
      state: "MERGED",
      mergedAt: reported ?? (justNow ? new Date(this.now()).toISOString() : null),
      ...(!reported && justNow ? { mergedAtInferred: true } : {}),
      headOid
    };
  }

  // Each provider request the review runner started (lastAttempts: a
  // fallback is two), as its own call; a runner without that report counts
  // as one call under its model.
  meterReviewAttempts(items, ok) {
    const runner = this.reviewRunner;
    const attempts = Array.isArray(runner?.lastAttempts) && runner.lastAttempts.length ? runner.lastAttempts : null;
    if (!attempts) {
      this.usage.model("review", { calls: 1, items, ok, model: runner?.lastRun?.model ?? runner?.model ?? null });
      return;
    }
    for (const attempt of attempts) this.usage.model("review", { calls: 1, items, ok: attempt.ok === true, model: attempt.model ?? null });
  }

  // The model customer-issue routing may ask (deps.routeModel), metered:
  // a routing call is Supervisor model spend too. Null without one.
  customerIssueRunModel() {
    if (typeof this.deps.routeModel !== "function") return null;
    // OpenAGI's model budget is spent: routing ranks without a model.
    if (this.modelBudgetPause()) { this.usage.model("route", { skipped: "budget" }); return null; }
    return async (prompt) => {
      try { return await this.deps.routeModel(prompt); }
      finally { this.usage.model("route", { calls: 1, items: 1 }); }
    };
  }

  recordPrOutcome(ref, outcome, { via = "event" } = {}) {
    const entry = this.store.recordTerminalPr(ref, { ...outcome, via });
    // Stands in for a read only with a known time (see withSettledPrs).
    // A cached terminal read is squared with the folded entry first, so a
    // newer outcome (a merge after a cached close) replaces it.
    if (entry && (entry.mergedAt || entry.closedAt)) {
      const cached = this.settledPrs.get(ref) ?? null;
      const view = cached && SETTLED_PR_STATES.has(cached.state) ? reconcileTerminalRead(ref, entry, cached) : terminalPrView(ref, entry, cached);
      this.settledPrs.set(ref, view);
    }
    return entry;
  }

  // runModel for the review; tests inject a fake one.
  get reviewRunner() {
    if (this.deps.runModel) return this.deps.runModel;
    this._reviewRunner ??= createReviewRunner({ config: this.config, run: this.deps.run ?? runCommand });
    return this._reviewRunner;
  }

  get notifier() {
    if (this.deps.notifier) return this.deps.notifier;
    // The notifier shares the supervisor's clock, so quiet hours and push
    // caps are judged at the same time the scan runs (and are testable).
    this._notifier ??= createNotifier({ config: this.config, store: this.store, runtime: this.runtime, fetchImpl: this.deps.fetchImpl, now: () => new Date(this.now()), contextFor: (question) => this.decisionContextFor(question), suppress: (question) => Boolean(this.questionDirective(question)) });
    return this._notifier;
  }

  // The decision-ready context for one stored question, from its source chat,
  // PR, and tracked goal (see decision-context.js). Never invents a part.
  decisionContextFor(question) {
    if (!question) return null;
    // A grouped question ("4 stopped") belongs to no single session: never
    // borrow its first member's chat, title or goal as the group's context.
    const key = question.threadKey ?? null;
    const thread = key ? (this.lastThreads?.get?.(key) ?? this.knownThreads.get(key) ?? null) : null;
    let activeGoal = null;
    try { activeGoal = key || question.prRef ? this.activeWork.findActiveGoalForThread(key, question.prRef ?? null) : null; } catch { activeGoal = null; }
    const itemName = key ? null : groupItemName(question, (k) => this.lastThreads?.get?.(k) ?? this.knownThreads.get(k) ?? null);
    return decisionContextFromQuestion(question, { activeGoal, thread, now: this.now(), itemName });
  }

  // A new decision missing part of its context is held while its owning agent
  // supplies the gaps, once per distinct set of gaps. Only live sessions that
  // take a plain message are asked (never a pending permission, never typed
  // into an app UI), and only in auto mode. Returns whether to hold it.
  async gateDecisionContext(question, { byKey, budgetLeft = 0, started = this.now() } = {}) {
    const ctx = this.decisionContextFor(question);
    if (!ctx || ctx.askType !== "decision" || ctx.complete) return { hold: false, sent: false, ctx };
    // Confirmed operator/access/blocker walls should not be hidden from the
    // owner while waiting on context, but if they reference unexplained forms,
    // tools, or IDs (`plain_context`) or lack a goal, still request context
    // non-blockingly so the card enriches in place.
    const isDirectWall = question?.meta?.wall === "true"
      || question?.meta?.ownerBlocker === true
      || question?.meta?.ownerBlocker === "true";
    const wallNeedsPlainContext = Boolean(
      isDirectWall
      && (ctx.missing.includes("plain_context") || ctx.missing.includes("goal"))
    );
    if (isDirectWall && String(question?.body ?? "").trim() && !wallNeedsPlainContext) {
      return { hold: false, sent: false, ctx };
    }
    const missingKey = ctx.missing.join(",");
    const prior = question.contextRequest ?? null;
    let sent = false;
    // A request that never reached the agent (no send budget, agent busy,
    // delivery failed) is retried after a backoff, a few times at most.
    const priorMs = Date.parse(prior?.at ?? "");
    const attempts = Number(prior?.attempts ?? 1);
    const retryUnsent = Boolean(prior && prior.sent !== true && attempts < CONTEXT_REQUEST_MAX_ATTEMPTS
      && Number.isFinite(priorMs) && started - priorMs >= CONTEXT_REQUEST_RETRY_MS);
    if (!prior || prior.missing?.join(",") !== missingKey || retryUnsent) {
      const thread = question.threadKey ? (byKey?.get(question.threadKey) ?? this.knownThreads.get(question.threadKey) ?? null) : null;
      const route = thread ? chooseRoute(thread, "auto", this.lastDelivery) : null;
      const reachable = this.mode === "auto"
        && thread
        && !thread.watchOnly && !thread.meta?.watchOnly
        && allowsAutonomousPaseoAction(thread, this.config, this.runtime)
        // Only an agent's own ask: Supervisor-raised questions (limits,
        // capped models, stuck groups) have no agent that knows more.
        && ["agent-ask", "agent-card"].includes(question.kind)
        && !thread.meta?.pendingPermission
        && !["running", "error"].includes(String(thread.agentStatus ?? "").toLowerCase())
        && ["paseo-send", "antigravity-send", "peer-relay"].includes(route)
        && budgetLeft > 0
        && !this.store.mutedUntil(thread.key);
      // At most one context request per session per cooldown, whatever new
      // question ids its restated asks create (live 2026-11-23: 7 requests
      // to one agent in 65 minutes).
      const lastAsked = thread ? Date.parse(this.store.lastThreadContextRequest(thread.key)?.at ?? "") : NaN;
      const recentlyAsked = Number.isFinite(lastAsked) && started - lastAsked < CONTEXT_REQUEST_THREAD_COOLDOWN_MS;
      let reason = !reachable ? "owning agent not reachable by message" : (recentlyAsked ? "this session was asked for context recently" : null);
      if (reachable && !recentlyAsked) {
        try {
          const delivery = await this.executor.deliver({ thread, message: buildContextRequestMessage(ctx), route, playbook: "context-request" });
          sent = delivery?.status === "sent";
          if (sent) this.store.recordThreadContextRequest(thread.key, started);
          if (!sent) reason = clampText(delivery?.detail ?? delivery?.status ?? "not delivered", 120);
          this.store.recordNudge(thread.key, { playbook: "context-request", route: delivery?.route ?? route, status: sent ? "context-request" : (delivery?.status ?? "failed") , ...certaintyOf(delivery) });
        } catch (error) {
          reason = clampText(redactSecrets(error?.message ?? "delivery failed"), 120);
        }
      }
      const sameGaps = prior && prior.missing?.join(",") === missingKey;
      this.store.markContextRequested(question.id, { at: started, missing: ctx.missing, sent, reason, attempts: sameGaps ? attempts + 1 : 1 });
    }
    const latest = this.store.question(question.id) ?? question;
    const latestCtx = this.decisionContextFor(latest);
    return { hold: isDirectWall ? false : shouldHoldForContext(latest, latestCtx, this.now()), sent, ctx: latestCtx };
  }

  // Routes a safe, reversible operational blocker (such as low disk space,
  // shared runner capacity, or service health) to a standing service-owner
  // steward instead of escalating directly to Needs You. Coalesces duplicate
  // blockers per steward+domain for 30 minutes and snoozes the blocked card
  // for 1 hour so it returns automatically if the blocker persists. Never
  // crosses Hard Red Lines or asks a steward to delete persistent data.
  async tryDelegateOperationalBlocker(question, {
    byKey = null,
    prs = null,
    unreadPrs = null,
    cappedKinds = new Set(),
    cardScanned = new Set(),
    fromFailedSource = null,
    started = this.now(),
    config = this.config,
    deferUi = false,
    typedInto = null,
    attempted = null,
    failedStewards = null,
    budgetLeft = 1,
    canSendNew = true
  } = {}) {
    if (this.mode !== "auto" || !question || question.status !== "open") {
      return { delegated: false, sentNow: false, steward: null };
    }
    // Only delegate explicit agent-reported asks/cards; never intercept
    // Supervisor-raised owner control cards (`stuck` / `keep going` vs `stop`).
    if (question.mergeAsk || !["agent-ask", "agent-card"].includes(question.kind)) {
      return { delegated: false, sentNow: false, steward: null };
    }
    if (isQuestionSnoozed(question, started) || question.stewardDelegation?.at || this.delegatedQuestions.has(question.id)) {
      return { delegated: false, sentNow: false, steward: null };
    }
    if (question.threadKey && (this.store.mutedUntil(question.threadKey) || this.ownerAnswerThreads(started).has(question.threadKey))) {
      return { delegated: false, sentNow: false, steward: null };
    }
    if (typeof fromFailedSource === "function" && fromFailedSource(question.threadKeys ?? [question.threadKey])) {
      return { delegated: false, sentNow: false, steward: null };
    }
    const knownInScan = question.threadKey ? (byKey?.get(question.threadKey) ?? null) : null;
    const cardSettled = question.kind === "agent-card" && Boolean(question.threadKey) && cardScanned.has(question.threadKey);
    const evictable = Boolean(question.threadKey) && cappedKinds.has(String(question.threadKey).split(":")[0]) && !cardSettled;
    const threadGone = Boolean(question.threadKey) && Boolean(byKey?.size) && (knownInScan ? Boolean(knownInScan.excluded) : !evictable);
    if (threadGone) {
      return { delegated: false, sentNow: false, steward: null };
    }
    const blockedThread = knownInScan ?? (question.threadKey && (evictable || !byKey?.size) ? (this.knownThreads.get(question.threadKey) ?? null) : null);
    if (blockedThread?.watchOnly || blockedThread?.meta?.watchOnly) {
      return { delegated: false, sentNow: false, steward: null };
    }
    if (blockedThread && !allowsAutonomousPaseoAction(blockedThread, config, this.runtime)) {
      return { delegated: false, sentNow: false, steward: null };
    }
    const prRef = question.prRef ?? blockedThread?.prRefs?.[0] ?? null;
    const pr = prRef && prs ? (prs.get(prRef) ?? null) : null;
    const prMissing = Boolean(parsePrRef(prRef)) && !this.skip.github && Boolean(prs?.size) && !prs.has(prRef) && !unreadPrs?.has(prRef);
    if (settledAsk(question, { thread: blockedThread, pr, prMissing, threadGone, now: this.now() })) {
      return { delegated: false, sentNow: false, steward: null };
    }
    if (checkHardRedLine(question).blocked) {
      return { delegated: false, sentNow: false, steward: null };
    }
    // Preserve compound / multi-question asks that include unrelated owner
    // decisions (e.g., disk cleanup + export format choice): never hide the
    // whole card behind an ops-only steward request.
    if (
      (Array.isArray(question.meta?.items) && question.meta.items.length > 1)
      || questionItemsFor([question.body, question.askContext, question.card, blockedThread?.lastAgentFull, blockedThread?.lastAgentText]).length > 1
      || /(?:^|\n)\s*1[.)]\s+[\s\S]{3,}\n+\s*2[.)]\s+/m.test(String(question.body ?? ""))
    ) {
      return { delegated: false, sentNow: false, steward: null };
    }
    const askQuestionSentences = `${question.title ?? ""}\n${question.body ?? ""}`
      .split(/(?<=[?!.\n])\s+/)
      .map((s) => s.trim())
      .filter((s) => /\?\s*$/.test(s));
    if (
      askQuestionSentences.length > 1
      && askQuestionSentences.some(
        (s) => !classifyOperationalBlockerDomain(s) && !/^(?:proceed|continue|confirm|retry|approve|how should i proceed)\??$/i.test(s)
      )
    ) {
      return { delegated: false, sentNow: false, steward: null };
    }
    if (typeof this.activeWork?.findStewardForBlocker !== "function") {
      return { delegated: false, sentNow: false, steward: null };
    }
    const blockerText = [
      question.title,
      question.body,
      question.askContext,
      ...(Array.isArray(question.options) ? question.options : [])
    ].filter(Boolean).join(" ");
    const host = blockedThread?.meta?.paseoServerId
      ?? blockedThread?.meta?.serverId
      ?? parsePaseoThreadKey(blockedThread?.key ?? question.threadKey ?? "")?.serverId
      ?? null;
    const steward = this.activeWork.findStewardForBlocker({
      blockerText,
      repo: blockedThread?.repo ?? null,
      host,
      excludeThreadKey: question.threadKey ?? null,
      threadsByKey: byKey,
      nowMs: started
    });
    if (!steward?.threadKey) {
      return { delegated: false, sentNow: false, steward: null };
    }
    const stewardThread = byKey?.get(steward.threadKey) ?? this.knownThreads.get(steward.threadKey) ?? null;
    if (!stewardThread || stewardThread.watchOnly || stewardThread.meta?.watchOnly || this.store.mutedUntil(stewardThread.key)) {
      return { delegated: false, sentNow: false, steward: null };
    }
    if (!allowsAutonomousPaseoAction(stewardThread, config, this.runtime)) {
      return { delegated: false, sentNow: false, steward: null };
    }
    const route = chooseRoute(stewardThread, "auto", this.lastDelivery);
    if (!route) {
      return { delegated: false, sentNow: false, steward: null };
    }
    const uiKey = route === "computer-use" ? uiTargetFor(stewardThread)?.targetKey ?? null : null;
    const hostPart = String(host ?? "local").trim().toLowerCase() || "local";
    const incidentScope = (() => {
      if (steward.domain === "disk_cleanup" || steward.domain === "runner_capacity") {
        return "host";
      }
      const rawTitle = String(question.title ?? "").trim();
      const rawBody = String(question.body ?? "").trim();
      const colonTarget = /(?:service\s+(?:down|crashed|unhealthy)|daemon\s+(?:down|crashed)|health\s+check\s+failing|ci\s+outage|outage|incident|unreachable|down)\s*[:—–-]\s*([a-z0-9][a-z0-9._/-]{1,48})/i.exec(`${rawTitle}\n${rawBody}`);
      if (colonTarget?.[1]) return `res:${colonTarget[1].toLowerCase()}`;
      const suffixTarget = /\b([a-z0-9][a-z0-9._-]{1,40}(?:-api|-svc|-service|-worker|-daemon|-proxy|-db|-gateway|-relay))\b/i.exec(`${rawTitle} ${rawBody}`);
      if (suffixTarget?.[1]) return `res:${suffixTarget[1].toLowerCase()}`;
      const normalized = [rawTitle, rawBody].filter(Boolean).join(" ").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      return normalized ? `msg:${shortHash(normalized)}` : `q:${question.id}`;
    })();
    const incidentKey = `${steward.threadKey}|${steward.domain}|host:${hostPart}|${incidentScope}`;
    const lastSentAt = this.stewardDelegations.get(incidentKey) ?? 0;
    const recentlyDelegated = lastSentAt > 0 && (started - lastSentAt) < STEWARD_DELEGATION_COOLDOWN_MS;
    let sentNow = false;
    let attemptedDelivery = false;
    let bgDonePromise = null;
    let actionRecord = null;
    const delegatedAtIso = new Date(started).toISOString();
    if (!recentlyDelegated) {
      if (!canSendNew || budgetLeft <= 0 || failedStewards?.has(stewardThread.key)) {
        return { delegated: false, sentNow: false, attemptedDelivery: false, steward: null };
      }
      // Defer new steward sends while an owner reply/answer is queued, being
      // delivered, or was received during the current scan so owner
      // instructions (e.g. "Hold cleanup...") always reach the steward first.
      if (
        this.pushing.has(stewardThread.key)
        || this.ownerAnswerThreads(started).has(stewardThread.key)
        || (this.store.queuedOwnerMessages?.(stewardThread.key)?.length ?? 0) > 0
      ) {
        return { delegated: false, sentNow: false, attemptedDelivery: false, steward: null };
      }
      if ((deferUi && route === "computer-use") || (uiKey && typedInto?.has(uiKey))) {
        return { delegated: false, sentNow: false, attemptedDelivery: false, steward: null };
      }
      const blockedLabel = clampText(blockedThread?.title || question.title || question.threadKey || "an active session", 100);
      const titleText = clampText(question.title ?? "", 120);
      const bodyText = clampText(question.body ?? "", 220);
      const contextText = clampText(question.askContext ?? "", 160);
      const detailParts = [];
      if (titleText) detailParts.push(titleText);
      if (bodyText && !detailParts.some((p) => p.toLowerCase().includes(bodyText.toLowerCase()))) detailParts.push(bodyText);
      if (contextText && detailParts.join(" ").length < 180 && !detailParts.some((p) => p.toLowerCase().includes(contextText.toLowerCase()))) detailParts.push(contextText);
      const summary = clampText(detailParts.join(" — ") || steward.domain, 280);
      const domainGuidance = steward.domain === "disk_cleanup"
        ? "Run safe, reversible disk/cache cleanup (such as pruning stale build caches, stopped test containers, and expired temporary logs) to restore healthy free space. Do NOT delete persistent database/data volumes, active git worktrees, or unmerged user files."
        : steward.domain === "runner_capacity"
          ? "Inspect shared runner capacity and queue health, clear stuck or stale ephemeral runner resources if safe and reversible, and report when capacity is healthy again. Do NOT force-merge PRs or delete persistent data."
          : "Inspect the reported operational blocker, apply only safe reversible remediation within your standing scope, and report status. Do NOT delete persistent database/data volumes, merge PRs, or deploy to production.";
      const hostLabel = clampText(
        blockedThread?.meta?.paseoServerLabel
        ?? blockedThread?.meta?.paseoHostName
        ?? blockedThread?.meta?.hostName
        ?? blockedThread?.host
        ?? "",
        80
      );
      const affectedHost = hostLabel && host && hostLabel.toLowerCase() !== String(host).toLowerCase()
        ? `${hostLabel} (${clampText(host, 64)})`
        : clampText(hostLabel || host || "", 80);
      const hostClause = affectedHost ? ` on host ${affectedHost}` : "";
      const message = `${SUPERVISOR_PREFIX} Standing ${steward.domain.replace(/_/g, " ")} request${hostClause}: "${blockedLabel}" hit an operational blocker (${summary}). ${domainGuidance} Reply with before/after status once checked.`;
      const queueBehindTurn = String(stewardThread.agentStatus ?? "").toLowerCase() === "running";
      attemptedDelivery = true;
      let delivery = null;
      this.pushing.add(stewardThread.key);
      try {
        delivery = await this.executor.deliver({
          thread: stewardThread,
          message,
          route,
          playbook: `steward:${steward.domain}`,
          ...(queueBehindTurn ? { queue: true } : {})
        });
      } catch {
        delivery = null;
      } finally {
        this.pushing.delete(stewardThread.key);
      }
      if (delivery?.status !== "sent") {
        failedStewards?.add(stewardThread.key);
        return { delegated: false, sentNow: false, attemptedDelivery: true, steward: null };
      }
      sentNow = true;
      this.stewardDelegations.set(incidentKey, started);
      if (uiKey) typedInto?.add(uiKey);
      attempted?.add(stewardThread.key);
      this._lastTickAutoResolved?.push(clampText(`Delegated ${steward.domain.replace(/_/g, " ")} to ${steward.label}`, 110));
      actionRecord = this.store.recordAction({
        kind: "steward-delegation",
        playbook: `steward:${steward.domain}`,
        threadKey: stewardThread.key,
        route: delivery.route ?? route,
        status: "sent",
        reason: clampText(`delegated ${steward.domain} blocker from ${blockedLabel} to ${steward.label}`, 240),
        at: delegatedAtIso
      });
      if (delivery?.done && typeof delivery.done.then === "function") {
        bgDonePromise = delivery.done;
        this.pendingStewardDeliveries.set(incidentKey, { started, done: bgDonePromise });
        bgDonePromise.finally(() => {
          if (this.pendingStewardDeliveries.get(incidentKey)?.done === bgDonePromise) {
            this.pendingStewardDeliveries.delete(incidentKey);
          }
        }).catch(() => { /* best-effort */ });
      }
    } else {
      const pending = this.pendingStewardDeliveries.get(incidentKey);
      if (pending?.started === lastSentAt && pending?.done && typeof pending.done.then === "function") {
        bgDonePromise = pending.done;
      }
    }
    const snoozed = this.store.snoozeQuestion(
      question.id,
      new Date(started + STEWARD_DELEGATION_SNOOZE_MS).toISOString(),
      {
        stewardDelegation: {
          at: delegatedAtIso,
          threadKey: steward.threadKey,
          domain: steward.domain
        }
      }
    );
    this.delegatedQuestions.add(question.id);
    if (snoozed) {
      this.resolveOutreach(snoozed, "resolved", "dismissed");
      this._snoozeWoken?.delete(question.id);
    }
    // If a background CLI send (e.g., claude/codex-exec) fails to spawn or
    // never reaches the steward, clear the delegation/cooldown markers and
    // restore the blocker to Needs You immediately.
    if (bgDonePromise) {
      const expectedIncidentAt = sentNow ? started : lastSentAt;
      bgDonePromise
        .then((reached) => {
          if (reached) return;
          if (this.stewardDelegations.get(incidentKey) === expectedIncidentAt) {
            this.stewardDelegations.delete(incidentKey);
          }
          this.delegatedQuestions.delete(question.id);
          const restored = this.store.clearStewardDelegation(question.id, { expectedDelegatedAt: delegatedAtIso });
          if (restored) this.reopenOutreach(restored);
          if (actionRecord?.id) {
            this.store.updateAction(actionRecord.id, { status: "failed", detail: "steward background delivery failed" });
          }
          this.emitFleet("question-updated");
        })
        .catch(() => { /* best-effort */ });
    }
    return { delegated: true, sentNow, attemptedDelivery, steward };
  }

  async delegateOperationalBlockers(toNotify, {
    byKey = null,
    prs = null,
    unreadPrs = null,
    cappedKinds = new Set(),
    cardScanned = new Set(),
    fromFailedSource = null,
    started = this.now(),
    config = this.config,
    deferUi = false,
    typedInto = null,
    attempted = null,
    sends = 0
  } = {}) {
    if (this.mode !== "auto") return { delegatedIds: new Set(), sentCount: 0 };
    const delegatedIds = new Set();
    let sentCount = 0;
    let attemptedDeliveries = 0;
    const failedStewards = new Set();
    const seenIds = new Set();
    const candidates = [];
    for (const entry of toNotify ?? []) {
      const q = this.store.question(entry.id);
      if (q && !seenIds.has(q.id)) {
        seenIds.add(q.id);
        candidates.push(q);
      }
    }
    for (const q of this.store.openQuestions()) {
      if (q && !seenIds.has(q.id)) {
        seenIds.add(q.id);
        candidates.push(q);
      }
    }
    for (const question of candidates) {
      const budgetLeft = Math.max(0, config.limits.maxSendsPerTick - (sends + attemptedDeliveries));
      const res = await this.tryDelegateOperationalBlocker(question, {
        byKey,
        prs,
        unreadPrs,
        cappedKinds,
        cardScanned,
        fromFailedSource,
        started,
        config,
        deferUi,
        typedInto,
        attempted,
        failedStewards,
        budgetLeft,
        canSendNew: attemptedDeliveries < MAX_STEWARD_DELEGATIONS_PER_TICK
      });
      if (res.attemptedDelivery) attemptedDeliveries += 1;
      if (!res.delegated) continue;
      delegatedIds.add(question.id);
      if (res.sentNow) sentCount += 1;
    }
    return { delegatedIds, sentCount };
  }

  // Coordinates external/cross-session blockers (e.g. red main, shared Pulumi,
  // upstream PR/infra dependencies) with owning sibling Paseo sessions when safe,
  // resumes the blocked session once the sibling responds, and enriches confirmed
  // operator/owner walls with sibling & precedent context so owner alerts fire
  // immediately without silent drops.
  async processDependencyBlockersAndEnrichAlerts({
    items = [],
    decisions = [],
    asks = [],
    askedThreadKeys = new Set(),
    byKey = new Map(),
    prs = new Map(),
    started = this.now(),
    config = this.config,
    deferUi = false,
    typedInto = new Set(),
    attempted = new Set(),
    sends = 0
  } = {}) {
    const WATCH_TTL_MS = 45 * MIN;
    const COORD_COOLDOWN_MS = 60 * MIN;
    for (const [k, at] of this.blockerCoordinationHistory.entries()) {
      if (started - at >= COORD_COOLDOWN_MS) this.blockerCoordinationHistory.delete(k);
    }
    const suppressDependencyNudge = (threadKey, nextAction, reason, question = null) => {
      for (let idx = 0; idx < decisions.length; idx += 1) {
        const d = decisions[idx];
        if (d?.threadKey === threadKey && d.action === "nudge" && d.playbook === "unblock-dependency") {
          decisions[idx] = { ...d, action: nextAction, playbook: null, message: null, reason, ...(question ? { question } : {}) };
        }
      }
    };
    const suppressPendingSendsFor = (threadKey, reason) => {
      for (let idx = 0; idx < decisions.length; idx += 1) {
        const d = decisions[idx];
        if (d?.threadKey === threadKey && SENDING.has(d.action)) {
          decisions[idx] = { ...d, action: "wait", playbook: null, message: null, reason };
        }
      }
    };
    const mutedKeys = new Set(
      [...(byKey?.keys?.() ?? [])].filter((key) => Boolean(this.store.mutedUntil(key)))
    );
    const activeWorkItems = (() => {
      try { return this.activeWork?.getActiveWork?.({ limit: 80 })?.items ?? []; } catch { return []; }
    })();
    const precedents = (() => {
      try { return this.precedentMemory?.list?.() ?? []; } catch { return []; }
    })();
    const extractPrRefsFromSnippet = (text) => {
      const refs = [];
      for (const m of String(text ?? "").matchAll(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,7})|(?:^|[\s([{"'`])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,7})\b/gi)) {
        const repo = (m[1] || m[3] || "").toLowerCase();
        const num = m[2] || m[4];
        if (repo && num) refs.push(`${repo}#${num}`);
      }
      return [...new Set(refs)];
    };
    const normalizeIndexedHit = (row) => {
      if (!row || typeof row !== "object") return null;
      if (row.key) {
        const audit = row.audit && typeof row.audit === "object" ? row.audit : null;
        if (!audit) return row;
        return {
          ...row,
          status: row.status ?? audit.status ?? null,
          goal: row.goal ?? row.jobToBeDone ?? audit.goal ?? audit.jobToBeDone ?? null,
          outcome: row.outcome || audit.outcome || "",
          deliverables: Array.isArray(row.deliverables) && row.deliverables.length
            ? row.deliverables
            : (Array.isArray(audit.deliverables) ? audit.deliverables : [])
        };
      }
      const sid = String(row.sessionId ?? "").trim();
      if (!sid) return null;
      const snippet = String(row.snippet ?? "").replace(/<\/?mark>/gi, "").trim();
      const sessionMeta = (() => {
        try { return this.runtime?.agentStore?.getSession?.(sid) ?? null; } catch { return null; }
      })();
      const title = clampText(redactSecrets(sessionMeta?.title || snippet || sid), 96);
      return {
        key: sid.includes(":") ? sid : `session:${sid}`,
        kind: sid.includes(":") ? sid.split(":")[0] : "session",
        title,
        outcome: clampText(redactSecrets(snippet), 240),
        prRefs: extractPrRefsFromSnippet(`${title} ${snippet}`),
        lastActivityAt: row.ts ?? sessionMeta?.updatedAt ?? null,
        archived: false
      };
    };
    const indexedCandidatesFor = async (blockerText, signals = null) => {
      const out = [];
      const seen = new Set();
      const pushNormalized = (rows) => {
        for (const r of rows ?? []) {
          const norm = normalizeIndexedHit(r);
          if (!norm?.key || seen.has(norm.key)) continue;
          seen.add(norm.key);
          out.push(norm);
        }
      };
      if (typeof this.sessionIndex?.searchHybrid === "function") {
        const hybridQuery = clampText(redactSecrets(String(blockerText ?? "")), 240);
        if (hybridQuery) {
          try {
            const res = await this.sessionIndex.searchHybrid(hybridQuery, { limit: 8, includeArchived: true });
            pushNormalized(res?.results ?? []);
          } catch { /* best-effort */ }
        }
      }
      if (out.length === 0 && typeof this.runtime?.sessionIndex?.search === "function") {
        // SessionIndex.search() uses FTS5 AND across all terms, so query focused
        // high-signal blocker tokens (explicit PR refs, domain terms, top keywords)
        // rather than a whole multi-sentence paragraph.
        const focusedQueries = [...new Set([
          ...(signals?.prRefs ?? []).slice(0, 2),
          ...(signals?.domains ?? []).slice(0, 2),
          ...(signals?.keywords ?? []).slice(0, 2)
        ])].filter(Boolean).slice(0, 3);
        if (!focusedQueries.length) {
          const fallbackTerm = clampText(redactSecrets(String(blockerText ?? "")), 80)
            .split(/\s+/)
            .find((w) => w.length >= 4);
          if (fallbackTerm) focusedQueries.push(fallbackTerm);
        }
        for (const q of focusedQueries) {
          if (out.length >= 6) break;
          try {
            const rows = await this.runtime.sessionIndex.search(q, { limit: 6 });
            pushNormalized(rows);
          } catch { /* best-effort */ }
        }
      }
      return out.slice(0, 6);
    };

    const ownerIntervenedSince = (thread, sinceMs) => {
      if (!thread) return false;
      if (deliberateStop(thread)) return true;
      if (this.ownerAnswerThreads(started).has(thread.key)) return true;
      const ownerIso = ownerTurnAt(thread) ?? (!String(thread.lastUserText ?? "").startsWith(SUPERVISOR_PREFIX) ? thread.lastUserAt : null);
      const ownerMs = Date.parse(ownerIso ?? "") || 0;
      return ownerMs > sinceMs;
    };
    const siblingOwnerHoldReason = (siblingThread) => {
      if (!siblingThread) return "sibling unavailable";
      if (deliberateStop(siblingThread)) return "owner stopped sibling session";
      if (this.ownerAnswerThreads(started).has(siblingThread.key)) return "owner answering sibling session";
      if (ownerActiveUntil(siblingThread, config.limits, started)) return "owner recently active in sibling session";
      if (ownerDrivenUntil({ thread: siblingThread, limits: config.limits, now: started, ledger: this.store.ledgerFor(siblingThread.key) })) {
        return "owner driving sibling session";
      }
      return null;
    };
    const dropPassiveCompletionAsk = (threadKey) => {
      for (let idx = asks.length - 1; idx >= 0; idx -= 1) {
        const a = asks[idx];
        const k = a?.threadKey ?? a?.question?.threadKey ?? null;
        if (k === threadKey && (a?.question?.kind === "completed" || a?.question?.kind === "open")) asks.splice(idx, 1);
      }
    };
    const dropInfraBlockerAsk = (threadKey) => {
      for (let idx = asks.length - 1; idx >= 0; idx -= 1) {
        const a = asks[idx];
        const k = a?.threadKey ?? a?.question?.threadKey ?? null;
        if (k === threadKey && a?.question?.kind === "infra") asks.splice(idx, 1);
      }
      if (!asks.some((a) => (a?.threadKey ?? a?.question?.threadKey) === threadKey)) {
        askedThreadKeys.delete(threadKey);
      }
    };
    const siblingReplyClearedBlocker = (watch, sibThread) => {
      const text = String(sibThread?.lastAgentFull || sibThread?.lastAgentTail || sibThread?.lastAgentText || "").trim();
      if (!text) return false;
      const rawSummary = String(watch?.blockerSummary ?? "").trim();
      const blockerHint = rawSummary || String(watch?.siblingLabel ?? "");
      return replyClearedDependencyWithoutRelapse(blockerHint, text);
    };

    // 1. Reconcile active sibling unblock watches (and deferred sends to busy siblings).
    const itemByKey = new Map(items.filter((it) => it?.thread?.key).map((it) => [it.thread.key, it]));
    const waitingDependentsBySibling = new Map();
    const noteWaitingDependent = (siblingKey, blockedLabel) => {
      if (!siblingKey || !blockedLabel) return;
      let set = waitingDependentsBySibling.get(siblingKey);
      if (!set) { set = new Set(); waitingDependentsBySibling.set(siblingKey, set); }
      set.add(blockedLabel);
    };
    const isSiblingBlockedOnOwner = (sibThread) => {
      if (!sibThread) return false;
      const sibItem = itemByKey.get(sibThread.key) ?? null;
      const sibStatus = String(sibThread.agentStatus ?? "").toLowerCase();
      return Boolean(
        sibThread.meta?.blockedOnOwner === true
        || sibItem?.classified?.state === "needs-human"
        || sibStatus === "waiting"
      );
    };
    const hasOpenOwnerAskFor = (threadKey) => {
      if (!threadKey) return false;
      if (asks.some((a) => (a?.threadKey ?? a?.question?.threadKey) === threadKey && a?.question?.kind !== "completed" && a?.question?.kind !== "open")) {
        return true;
      }
      return (this.store?.openQuestions?.() ?? []).some((q) => q?.threadKey === threadKey && q?.kind !== "completed" && q?.kind !== "open");
    };
    for (const [blockedKey, watch] of [...this.blockerCoordinations.entries()]) {
      const blockedThread = byKey.get(blockedKey) ?? this.knownThreads.get(blockedKey) ?? null;
      const blockedItem = itemByKey.get(blockedKey) ?? null;
      const blockedPr = blockedItem?.pr ?? null;
      const baselineAt = watch.blockedBaselineAt ?? watch.startedAt;
      const prSettledAt = Date.parse(blockedPr?.mergedAt ?? blockedPr?.closedAt ?? "") || 0;
      const blockedPrSettledAfter = Boolean(
        (blockedPr?.state === "MERGED" || blockedPr?.state === "CLOSED")
        && (prSettledAt === 0 || prSettledAt >= baselineAt)
      );
      const blockedWorkDone = !blockedThread
        || blockedThread.archived
        || blockedThread.excluded
        || blockedItem?.classified?.state === "done"
        || blockedPrSettledAfter;
      if (blockedWorkDone || started >= watch.expiresAt) {
        this.blockerCoordinations.delete(blockedKey);
        if (blockedWorkDone) {
          suppressDependencyNudge(blockedKey, "wait", "blocked work or PR already settled");
        }
        continue;
      }
      const blockedStatus = String(blockedThread.agentStatus ?? "").toLowerCase();
      const blockedReplyMs = Date.parse(blockedThread.lastAgentAt ?? "") || 0;
      if (blockedStatus === "running" || blockedReplyMs > baselineAt || ownerIntervenedSince(blockedThread, baselineAt)) {
        this.blockerCoordinations.delete(blockedKey);
        if (ownerIntervenedSince(blockedThread, baselineAt)) {
          suppressDependencyNudge(blockedKey, "wait", "owner intervened during sibling unblock coordination");
        }
        continue;
      }
      const siblingThread = byKey.get(watch.siblingThreadKey) ?? this.knownThreads.get(watch.siblingThreadKey) ?? null;
      if (!siblingThread) continue;
      const siblingStatus = String(siblingThread.agentStatus ?? "").toLowerCase();

      // Deferred delegation waiting for a busy sibling to finish its active turn.
      if (watch.pendingSiblingSend) {
        if (siblingStatus === "running") {
          dropPassiveCompletionAsk(blockedKey);
          suppressDependencyNudge(blockedKey, "wait", `waiting for busy sibling ${watch.siblingLabel} to accept unblock delegation`);
          continue;
        }
        const siblingHold = siblingOwnerHoldReason(siblingThread);
        if (siblingHold) {
          this.blockerCoordinations.delete(blockedKey);
          continue;
        }
        const route = !siblingThread.watchOnly
          && !siblingThread.meta?.watchOnly
          && !this.store.mutedUntil(siblingThread.key)
          && allowsAutonomousPaseoAction(siblingThread, config, this.runtime)
          ? chooseRoute(siblingThread, "auto", this.lastDelivery)
          : null;
        if (!route) {
          this.blockerCoordinations.delete(blockedKey);
          continue;
        }
        const uiKey = route === "computer-use" ? uiTargetFor(siblingThread)?.targetKey ?? null : null;
        // Keep the deferred watch alive if send budget / UI deferral / same-tick sibling
        // activity temporarily prevents sending on this scan.
        const deferredForCapacity = this.mode !== "auto"
          || sends >= config.limits.maxSendsPerTick
          || (deferUi && route === "computer-use")
          || (uiKey && typedInto.has(uiKey))
          || attempted.has(siblingThread.key);
        if (deferredForCapacity) {
          dropPassiveCompletionAsk(blockedKey);
          suppressDependencyNudge(blockedKey, "wait", `deferring sibling delegation to ${watch.siblingLabel} until send slot is available`);
          continue;
        }
        try {
          const delivery = await this.executor.deliver({
            thread: siblingThread,
            message: watch.siblingMessage,
            route,
            playbook: "blocker-delegate"
          });
          if (delivery?.status === "sent") {
            sends += 1;
            attempted.add(siblingThread.key);
            suppressPendingSendsFor(siblingThread.key, "already received blocker-delegate coordination on this scan");
            if (uiKey) typedInto.add(uiKey);
            watch.pendingSiblingSend = false;
            watch.startedAt = started;
            watch.expiresAt = started + WATCH_TTL_MS;
            this.blockerCoordinationHistory.set(`${blockedKey}|${siblingThread.key}|${watch.blockerFingerprint}`, started);
            this._lastTickAutoResolved?.push(clampText(`Coordinated blocker with ${watch.siblingLabel}`, 110));
            this.store.recordAction({
              kind: "blocker-coordination",
              playbook: "blocker-delegate",
              threadKey: siblingThread.key,
              route: delivery.route ?? route,
              status: "sent",
              reason: clampText(`coordinated unblock for ${blockedThread.title || blockedKey} via ${watch.siblingLabel}`, 240),
              at: new Date(started).toISOString()
            });
            dropPassiveCompletionAsk(blockedKey);
            suppressDependencyNudge(blockedKey, "wait", `coordinating unblock with ${watch.siblingLabel}`);
            continue;
          }
        } catch { /* fall through to drop pending watch and alert owner */ }
        this.blockerCoordinations.delete(blockedKey);
        continue;
      }

      const siblingItem = itemByKey.get(siblingThread.key) ?? null;
      const siblingDiag = diagnoseAgentBlocker(siblingThread, { now: started, limits: config.limits });
      const blockedLabel = clampText(redactSecrets(blockedThread.title || blockedThread.workspace || blockedKey), 72);
      const siblingReplyMs = Date.parse(siblingThread.lastAgentAt ?? siblingThread.lastActivityAt ?? "") || 0;
      const siblingStillBusyOrBlocked = Boolean(
        siblingStatus === "running"
        || siblingStatus === "waiting"
        || siblingThread.meta?.blockedOnOwner === true
        || siblingItem?.classified?.state === "needs-human"
        || siblingItem?.classified?.state === "infra-blocked"
        || siblingItem?.classified?.state === "waiting-ci"
        || siblingDiag?.kind === "dependency-blocker"
        || (watch.passiveWatch && !siblingReplyClearedBlocker(watch, siblingThread))
      );
      if (siblingReplyMs <= watch.startedAt) {
        if (isSiblingBlockedOnOwner(siblingThread)) {
          noteWaitingDependent(siblingThread.key, blockedLabel);
        }
        dropPassiveCompletionAsk(blockedKey);
        suppressDependencyNudge(blockedKey, "wait", `waiting for sibling ${watch.siblingLabel} to unblock dependency`);
        continue;
      }
      const siblingClearedWatchedBlocker = siblingStatus !== "running"
        && siblingStatus !== "waiting"
        && siblingThread.meta?.blockedOnOwner !== true
        && siblingReplyClearedBlocker(watch, siblingThread);
      if (siblingDiag?.kind === "owner-wall" && !siblingClearedWatchedBlocker) {
        this.blockerCoordinations.delete(blockedKey);
        const wallEpisode = shortHash(String(siblingThread.lastAgentAt || blockedThread.lastAgentAt || siblingDiag.summary || ""));
        const wallQuestion = {
          kind: "agent-ask",
          dedupeKey: `blocker-wall:${blockedKey}:${watch.blockerFingerprint}:${wallEpisode}`,
          threadKey: blockedKey,
          prRef: blockedThread.prRefs?.[0] ?? null,
          title: `${blockedLabel}: blocked on operator or infra action. Unblock?`,
          body: clampText(
            redactSecrets(
              `${siblingDiag.summary} (confirmed by ${clampText(watch.siblingLabel || watch.siblingThreadKey, 48)}; blocks ${blockedLabel})`
            ),
            config.limits.bodyMax
          ),
          options: ["retry", "later"],
          meta: {
            wall: "true",
            ownerBlocker: "true",
            blockerKind: siblingDiag.subkind ?? "operator-or-infra-wall",
            siblingThreadKey: watch.siblingThreadKey,
            siblingLabel: watch.siblingLabel
          }
        };
        dropPassiveCompletionAsk(blockedKey);
        asks.push({
          threadKey: blockedKey,
          action: "ask-user",
          playbook: null,
          question: wallQuestion
        });
        askedThreadKeys.add(blockedKey);
        suppressDependencyNudge(blockedKey, "ask-user", `sibling ${watch.siblingLabel} confirmed operator wall`, wallQuestion);
        continue;
      }
      if (siblingStillBusyOrBlocked && !siblingClearedWatchedBlocker) {
        if (isSiblingBlockedOnOwner(siblingThread)) {
          noteWaitingDependent(siblingThread.key, blockedLabel);
        }
        dropPassiveCompletionAsk(blockedKey);
        dropInfraBlockerAsk(blockedKey);
        suppressDependencyNudge(blockedKey, "wait", `waiting for sibling ${watch.siblingLabel} (still working or awaiting owner approval)`);
        continue;
      }
      const canAutoResumeBlocked = !blockedThread.watchOnly
        && !blockedThread.meta?.watchOnly
        && !this.store.mutedUntil(blockedKey)
        && allowsAutonomousPaseoAction(blockedThread, config, this.runtime);
      const resumeRoute = canAutoResumeBlocked ? chooseRoute(blockedThread, "auto", this.lastDelivery) : null;
      if (!resumeRoute || this.mode !== "auto") {
        this.blockerCoordinations.delete(blockedKey);
        const safeSibling = clampText(redactSecrets(watch.siblingLabel || watch.siblingThreadKey), 72);
        const blockedLabel = clampText(redactSecrets(blockedThread.title || blockedThread.workspace || blockedKey), 72);
        const resumedNotice = {
          kind: "agent-ask",
          dedupeKey: `blocker-resumed:${blockedKey}:${watch.blockerFingerprint}:${shortHash(String(siblingThread.lastAgentAt || started))}`,
          threadKey: blockedKey,
          prRef: blockedThread.prRefs?.[0] ?? null,
          title: `${blockedLabel}: ${safeSibling} responded on blocker. Resume session?`,
          body: clampText(
            redactSecrets(
              this.mode !== "auto" && resumeRoute
                ? `Related session "${safeSibling}" posted an update on the blocking dependency. Supervisor is in ${this.mode} mode — resume "${blockedLabel}" to continue.`
                : `Related session "${safeSibling}" posted an update on the blocking dependency, but "${blockedLabel}" cannot be messaged automatically. Open/resume it in its app to continue.`
            ),
            config.limits.bodyMax
          ),
          options: ["opened", "later"],
          meta: {
            wall: "true",
            ownerBlocker: "true",
            blockerKind: "dependency-unblocked-manual-resume",
            siblingThreadKey: watch.siblingThreadKey,
            siblingLabel: watch.siblingLabel
          }
        };
        dropPassiveCompletionAsk(blockedKey);
        dropInfraBlockerAsk(blockedKey);
        this.blockerCoordinationHistory.set(`${blockedKey}|${watch.siblingThreadKey}|${watch.blockerFingerprint}|resolved:${siblingThread.lastAgentAt ?? ""}`, started);
        asks.push({ threadKey: blockedKey, action: "ask-user", playbook: null, question: resumedNotice });
        askedThreadKeys.add(blockedKey);
        suppressDependencyNudge(blockedKey, "ask-user", `sibling ${safeSibling} replied; blocked session needs manual resume`, resumedNotice);
        continue;
      }
      const uiKey = resumeRoute === "computer-use" ? uiTargetFor(blockedThread)?.targetKey ?? null : null;
      if (sends >= config.limits.maxSendsPerTick || (deferUi && resumeRoute === "computer-use") || (uiKey && typedInto.has(uiKey))) {
        // Retain the watch until a send slot is available so the blocked session
        // gets resumed on the next tick instead of falling through to a stale alert.
        dropPassiveCompletionAsk(blockedKey);
        dropInfraBlockerAsk(blockedKey);
        suppressDependencyNudge(blockedKey, "wait", `deferring resume after sibling ${watch.siblingLabel} replied until send budget is available`);
        continue;
      }
      const safeSibling = clampText(redactSecrets(watch.siblingLabel || watch.siblingThreadKey), 72);
      const resumeMsg = `${SUPERVISOR_PREFIX} Related session "${safeSibling}" posted an update on your blocking dependency. Re-check whether you are now unblocked and continue; if an operator or owner step is still required, reply with \`Blocked on: <exact minimal owner step>\` so OpenAGI alerts the owner immediately.`;
      try {
        const delivery = await this.executor.deliver({
          thread: blockedThread,
          message: resumeMsg,
          route: resumeRoute,
          playbook: "unblock-dependency"
        });
        if (delivery?.status === "sent") {
          this.blockerCoordinations.delete(blockedKey);
          this.blockerCoordinationHistory.set(`${blockedKey}|${watch.siblingThreadKey}|${watch.blockerFingerprint}|resolved:${siblingThread.lastAgentAt ?? ""}`, started);
          sends += 1;
          attempted.add(blockedKey);
          if (uiKey) typedInto.add(uiKey);
          this.store.recordNudge(blockedKey, {
            playbook: "unblock-dependency",
            route: delivery.route ?? resumeRoute,
            status: "sent",
            ...certaintyOf(delivery)
          });
          this.store.recordAction({
            kind: "nudge",
            playbook: "unblock-dependency",
            threadKey: blockedKey,
            route: delivery.route ?? resumeRoute,
            status: "sent",
            reason: clampText(`resumed after sibling ${safeSibling} responded`, 240),
            at: new Date(started).toISOString()
          });
          dropPassiveCompletionAsk(blockedKey);
          dropInfraBlockerAsk(blockedKey);
          suppressDependencyNudge(blockedKey, "wait", `resumed after sibling ${safeSibling} responded`);
        } else {
          dropPassiveCompletionAsk(blockedKey);
          dropInfraBlockerAsk(blockedKey);
          suppressDependencyNudge(blockedKey, "wait", `deferring resume after sibling ${safeSibling} replied`);
        }
      } catch {
        dropPassiveCompletionAsk(blockedKey);
        dropInfraBlockerAsk(blockedKey);
        suppressDependencyNudge(blockedKey, "wait", `retrying resume after sibling ${safeSibling} replied`);
      }
    }

    // 2. Coordinate dependency-blocker decisions with owning siblings or escalate immediately.
    //    Include both policy-emitted `unblock-dependency` nudges AND diagnosed
    //    dependency blockers whose own thread currently has no direct delivery
    //    route (e.g. writer-locked Codex session in CLI mode), while honoring
    //    all owner-intervention holds.
    const decisionIndexByKey = new Map();
    for (let idx = 0; idx < decisions.length; idx += 1) {
      const k = decisions[idx]?.threadKey;
      if (k && !decisionIndexByKey.has(k)) decisionIndexByKey.set(k, idx);
    }
    const coordTargets = [];
    const seenCoordKeys = new Set();
    for (let idx = 0; idx < decisions.length; idx += 1) {
      const d = decisions[idx];
      if (!d || d.action !== "nudge" || d.playbook !== "unblock-dependency" || !d.threadKey) continue;
      if (seenCoordKeys.has(d.threadKey)) continue;
      seenCoordKeys.add(d.threadKey);
      coordTargets.push({ blockedKey: d.threadKey, decisionIdx: idx, decision: d });
    }
    const isPrSettledForEpisode = (prObj, threadObj, itemObj) => {
      if (itemObj?.classified?.state === "done") return true;
      if (!prObj || (prObj.state !== "MERGED" && prObj.state !== "CLOSED")) return false;
      const settledMs = Date.parse(prObj.mergedAt ?? prObj.closedAt ?? "") || 0;
      const episodeMs = Date.parse(threadObj?.lastAgentAt ?? "") || 0;
      if (settledMs === 0 || episodeMs === 0) return true;
      return settledMs >= episodeMs;
    };
    for (const item of items) {
      const blockedThread = item?.thread;
      const blockedKey = blockedThread?.key;
      if (!blockedKey || seenCoordKeys.has(blockedKey) || attempted.has(blockedKey)) continue;
      if (isPrSettledForEpisode(item?.pr, blockedThread, item)) continue;
      const isDependencySnag = item?.classified?.snag?.kind === "dependency-blocker";
      const isPeerInfraWait = item?.classified?.state === "waiting-ci"
        && item?.classified?.wait?.source === "peer"
        && (item?.classified?.infraKind === "bb3" || item?.classified?.infraKind === "disk-full");
      const isManagedInfraBlocked = (item?.classified?.state === "infra-blocked" || isPeerInfraWait)
        && (item?.classified?.infraKind === "bb3" || item?.classified?.infraKind === "disk-full");
      if (!isDependencySnag && !isManagedInfraBlocked) continue;
      if (blockedThread.archived || blockedThread.excluded || blockedThread.watchOnly || blockedThread.meta?.watchOnly) continue;
      if (this.store.mutedUntil(blockedKey)) continue;
      if (siblingOwnerHoldReason(blockedThread)) continue;
      const decisionIdx = decisionIndexByKey.has(blockedKey) ? decisionIndexByKey.get(blockedKey) : -1;
      const existingDecision = decisionIdx >= 0 ? decisions[decisionIdx] : null;
      const eligibleWithoutNudge = !existingDecision
        || existingDecision.action === "none"
        || ((isManagedInfraBlocked || isDependencySnag) && existingDecision.action === "wait" && !existingDecision.playbook)
        || (isManagedInfraBlocked && existingDecision.action === "ask-user" && existingDecision.question?.kind === "infra")
        || (existingDecision.action === "ask-user" && existingDecision.question?.kind === "open");
      if (!eligibleWithoutNudge) continue;
      seenCoordKeys.add(blockedKey);
      coordTargets.push({
        blockedKey,
        decisionIdx,
        isInfraBlocked: isManagedInfraBlocked && !isDependencySnag,
        decision: existingDecision ?? {
          threadKey: blockedKey,
          state: item.classified?.state ?? "snag",
          action: "none",
          playbook: null,
          reason: item.classified?.snag?.summary ?? item.classified?.reason ?? "blocked on external dependency"
        }
      });
    }
    const writeDecision = (decisionIdx, nextDecision) => {
      if (decisionIdx >= 0) decisions[decisionIdx] = nextDecision;
      else decisions.push(nextDecision);
    };

    for (const { blockedKey, decisionIdx, decision, isInfraBlocked = false } of coordTargets) {
      // Only skip if an actionable (non-completed, non-generic-open) owner ask or precedent nudge already handled this thread.
      const hasActionableAsk = asks.some(
        (a) => (a?.threadKey ?? a?.question?.threadKey) === blockedKey
          && a?.question?.kind !== "completed"
          && a?.question?.kind !== "open"
          && !(isInfraBlocked && a?.question?.kind === "infra")
      );
      const hasPrecedentNudge = decisions.some(
        (d) => d?.threadKey === blockedKey && d.action === "nudge" && String(d.playbook ?? "").startsWith("precedent:")
      );
      if (hasActionableAsk || hasPrecedentNudge) continue;
      const blockedThread = byKey.get(blockedKey) ?? this.knownThreads.get(blockedKey) ?? null;
      if (!blockedThread) continue;
      const activeWatch = this.blockerCoordinations.get(blockedKey);
      if (activeWatch && started < activeWatch.expiresAt) {
        dropPassiveCompletionAsk(blockedKey);
        if (isInfraBlocked || itemByKey.get(blockedKey)?.classified?.state === "infra-blocked") {
          dropInfraBlockerAsk(blockedKey);
        }
        writeDecision(decisionIdx, {
          ...decision,
          action: "wait",
          playbook: null,
          message: null,
          reason: `waiting for sibling ${activeWatch.siblingLabel} to unblock dependency`
        });
        continue;
      }

      const item = itemByKey.get(blockedKey);
      const itemPr = item?.pr ?? (blockedThread.prRefs?.[0] ? prs.get(blockedThread.prRefs[0]) ?? null : null);
      if (isPrSettledForEpisode(itemPr, blockedThread, item)) {
        suppressDependencyNudge(blockedKey, "wait", "blocked work or PR already settled");
        continue;
      }
      const diagnosis = item?.classified?.snag
        ?? (isInfraBlocked
          ? {
              kind: "dependency-blocker",
              subkind: "shared-infra",
              snagLabel: item?.classified?.infraKind === "bb3" ? "BuildBot3 host/disk blocker" : "disk full",
              summary: clampText(redactSecrets(blockedThread.lastAgentText || decision.reason || "Blocked on shared infrastructure."), 240)
            }
          : diagnoseAgentBlocker(blockedThread, { pr: itemPr, now: started, limits: config.limits }));
      const blockerText = blockedThread.lastAgentFull || blockedThread.lastAgentTail || blockedThread.lastAgentText || diagnosis?.summary || decision.reason || "";
      const preSignals = extractBlockerSignals(blockerText, { thread: blockedThread, pr: itemPr });
      const indexedSessions = await indexedCandidatesFor(blockerText, preSignals);
      const { signals, siblings: rawSiblings } = findUnblockingSiblings({
        blockerText,
        blockedThread,
        pr: itemPr,
        threadsByKey: byKey,
        knownThreads: this.knownThreads,
        activeWorkItems,
        indexedSessions,
        mutedKeys,
        limit: 4
      });
      // Siblings that are owner-held, watch-only, muted, or on unmanaged remote
      // Paseo hosts remain visible for owner-alert enrichment only — never eligible
      // for autonomous delegation or selected-sibling cooldown.
      const siblings = rawSiblings.map((sib) => {
        if (!sib.routable) return sib;
        const sibThread = byKey.get(sib.threadKey) ?? this.knownThreads.get(sib.threadKey) ?? null;
        const eligible = Boolean(
          sibThread
          && !siblingOwnerHoldReason(sibThread)
          && !isSiblingBlockedOnOwner(sibThread)
          && !sibThread.watchOnly
          && !sibThread.meta?.watchOnly
          && !this.store.mutedUntil(sibThread.key)
          && allowsAutonomousPaseoAction(sibThread, config, this.runtime)
          && chooseRoute(sibThread, "auto", this.lastDelivery)
        );
        return eligible ? sib : { ...sib, routable: false };
      });
      const targetSibling = siblings.find((s) => s.routable) ?? siblings[0] ?? null;
      const coordKey = targetSibling ? `${blockedKey}|${targetSibling.threadKey}|${signals.fingerprint}` : null;
      const lastCoordAt = coordKey ? (this.blockerCoordinationHistory.get(coordKey) ?? 0) : 0;
      const alreadyCoordinated = Boolean(lastCoordAt > 0 && started - lastCoordAt < COORD_COOLDOWN_MS);
      const plan = planBlockerUnblock({
        blockedThread,
        diagnosis,
        blockerText,
        pr: itemPr,
        siblings,
        signals,
        precedents,
        indexedSessions,
        alreadyCoordinated
      });

      let delegated = false;
      const topSiblingThread = targetSibling ? (byKey.get(targetSibling.threadKey) ?? this.knownThreads.get(targetSibling.threadKey) ?? null) : null;
      const topSiblingStatus = String(topSiblingThread?.agentStatus ?? "").toLowerCase();
      const topSiblingBlockedOnOwner = isSiblingBlockedOnOwner(topSiblingThread);
      const topSiblingActive = topSiblingStatus === "running" || topSiblingStatus === "waiting";
      const blockedLabel = clampText(redactSecrets(blockedThread.title || blockedThread.workspace || blockedKey), 72);

      const blockedLastAgentMs = Date.parse(blockedThread.lastAgentAt ?? "") || 0;
      const topSiblingLastAgentMs = Date.parse(topSiblingThread?.lastAgentAt ?? "") || 0;
      const probeWatch = {
        blockedThreadKey: blockedKey,
        siblingThreadKey: topSiblingThread?.key ?? null,
        siblingLabel: targetSibling?.label ?? topSiblingThread?.title ?? topSiblingThread?.key ?? "sibling",
        blockerFingerprint: signals.fingerprint,
        blockerSummary: clampText(redactSecrets(diagnosis?.summary || decision.reason || ""), 220)
      };
      const alreadyResumedKey = `${blockedKey}|${topSiblingThread?.key ?? ""}|${signals.fingerprint}|resolved:${topSiblingThread?.lastAgentAt ?? ""}`;
      const alreadyResumedForReply = Boolean(this.blockerCoordinationHistory.get(alreadyResumedKey));
      const siblingAlreadyResolved = Boolean(
        !plan.redLineBlocked
        && !plan.ownerWall
        && targetSibling
        && topSiblingThread
        && !topSiblingActive
        && topSiblingThread.meta?.blockedOnOwner !== true
        && (topSiblingLastAgentMs === 0 || blockedLastAgentMs === 0 || topSiblingLastAgentMs >= blockedLastAgentMs)
        && siblingReplyClearedBlocker(probeWatch, topSiblingThread)
      );

      // If the owning sibling has ALREADY reported clearing the blocker before
      // this first coordination tick (or after a supervisor restart), resume or
      // surface manual continuation immediately instead of attaching a stale watch!
      if (siblingAlreadyResolved) {
        delegated = true;
        if (alreadyResumedForReply) {
          dropPassiveCompletionAsk(blockedKey);
          dropInfraBlockerAsk(blockedKey);
          writeDecision(decisionIdx, {
            ...decision,
            action: "wait",
            playbook: null,
            message: null,
            reason: `already resumed after sibling ${probeWatch.siblingLabel} cleared blocker`
          });
        } else {
        const canAutoResumeBlocked = !blockedThread.watchOnly
          && !blockedThread.meta?.watchOnly
          && !this.store.mutedUntil(blockedKey)
          && allowsAutonomousPaseoAction(blockedThread, config, this.runtime);
        const resumeRoute = canAutoResumeBlocked ? chooseRoute(blockedThread, "auto", this.lastDelivery) : null;
        const safeSibling = clampText(redactSecrets(probeWatch.siblingLabel), 72);
        if (!resumeRoute || this.mode !== "auto") {
          const resumedNotice = {
            kind: "agent-ask",
            dedupeKey: `blocker-resumed:${blockedKey}:${probeWatch.blockerFingerprint}:${shortHash(String(topSiblingThread.lastAgentAt || started))}`,
            threadKey: blockedKey,
            prRef: blockedThread.prRefs?.[0] ?? null,
            title: `${blockedLabel}: ${safeSibling} responded on blocker. Resume session?`,
            body: clampText(
              redactSecrets(
                this.mode !== "auto" && resumeRoute
                  ? `Related session "${safeSibling}" already reported clearing the blocking dependency. Supervisor is in ${this.mode} mode — resume "${blockedLabel}" to continue.`
                  : `Related session "${safeSibling}" already reported clearing the blocking dependency, but "${blockedLabel}" cannot be messaged automatically. Open/resume it in its app to continue.`
              ),
              config.limits.bodyMax
            ),
            options: ["opened", "later"],
            meta: {
              wall: "true",
              ownerBlocker: "true",
              blockerKind: "dependency-unblocked-manual-resume",
              siblingThreadKey: topSiblingThread.key,
              siblingLabel: probeWatch.siblingLabel
            }
          };
          dropPassiveCompletionAsk(blockedKey);
          dropInfraBlockerAsk(blockedKey);
          this.blockerCoordinationHistory.set(alreadyResumedKey, started);
          asks.push({ threadKey: blockedKey, action: "ask-user", playbook: null, question: resumedNotice });
          askedThreadKeys.add(blockedKey);
          writeDecision(decisionIdx, {
            ...decision,
            action: "ask-user",
            playbook: null,
            message: null,
            question: resumedNotice,
            reason: `sibling ${safeSibling} already cleared blocker; blocked session needs manual resume`
          });
        } else {
          const uiKey = resumeRoute === "computer-use" ? uiTargetFor(blockedThread)?.targetKey ?? null : null;
          if (sends >= config.limits.maxSendsPerTick || (deferUi && resumeRoute === "computer-use") || (uiKey && typedInto.has(uiKey))) {
            // Defer resume cleanly to the next tick by setting startedAt BEFORE the sibling's reply!
            const preReplyTs = topSiblingLastAgentMs > 0 ? Math.max(0, topSiblingLastAgentMs - 1000) : Math.max(0, started - 1000);
            this.blockerCoordinations.set(blockedKey, {
              ...probeWatch,
              pendingSiblingSend: false,
              passiveWatch: true,
              startedAt: preReplyTs,
              blockedBaselineAt: started,
              expiresAt: started + WATCH_TTL_MS
            });
            dropPassiveCompletionAsk(blockedKey);
            dropInfraBlockerAsk(blockedKey);
            writeDecision(decisionIdx, {
              ...decision,
              action: "wait",
              playbook: null,
              message: null,
              reason: `deferring resume after sibling ${safeSibling} cleared blocker until send budget is available`
            });
          } else {
            const resumeMsg = `${SUPERVISOR_PREFIX} Related session "${safeSibling}" posted an update on your blocking dependency. Re-check whether you are now unblocked and continue; if an operator or owner step is still required, reply with \`Blocked on: <exact minimal owner step>\` so OpenAGI alerts the owner immediately.`;
            try {
              const delivery = await this.executor.deliver({
                thread: blockedThread,
                message: resumeMsg,
                route: resumeRoute,
                playbook: "unblock-dependency"
              });
              if (delivery?.status === "sent") {
                sends += 1;
                attempted.add(blockedKey);
                this.blockerCoordinationHistory.set(alreadyResumedKey, started);
                if (uiKey) typedInto.add(uiKey);
                this.store.recordNudge(blockedKey, {
                  playbook: "unblock-dependency",
                  route: delivery.route ?? resumeRoute,
                  status: "sent",
                  ...certaintyOf(delivery)
                });
                this.store.recordAction({
                  kind: "nudge",
                  playbook: "unblock-dependency",
                  threadKey: blockedKey,
                  route: delivery.route ?? resumeRoute,
                  status: "sent",
                  reason: clampText(`resumed after sibling ${safeSibling} already cleared blocker`, 240),
                  at: new Date(started).toISOString()
                });
                dropPassiveCompletionAsk(blockedKey);
                dropInfraBlockerAsk(blockedKey);
                writeDecision(decisionIdx, {
                  ...decision,
                  action: "wait",
                  playbook: null,
                  message: null,
                  reason: `resumed after sibling ${safeSibling} already cleared blocker`
                });
              } else {
                const preReplyTs = topSiblingLastAgentMs > 0 ? Math.max(0, topSiblingLastAgentMs - 1000) : Math.max(0, started - 1000);
                this.blockerCoordinations.set(blockedKey, {
                  ...probeWatch,
                  pendingSiblingSend: false,
                  passiveWatch: true,
                  startedAt: preReplyTs,
                  blockedBaselineAt: started,
                  expiresAt: started + WATCH_TTL_MS
                });
                dropPassiveCompletionAsk(blockedKey);
                dropInfraBlockerAsk(blockedKey);
                writeDecision(decisionIdx, {
                  ...decision,
                  action: "wait",
                  playbook: null,
                  message: null,
                  reason: `deferring resume after sibling ${safeSibling} cleared blocker`
                });
              }
            } catch {
              const preReplyTs = topSiblingLastAgentMs > 0 ? Math.max(0, topSiblingLastAgentMs - 1000) : Math.max(0, started - 1000);
              this.blockerCoordinations.set(blockedKey, {
                ...probeWatch,
                pendingSiblingSend: false,
                passiveWatch: true,
                startedAt: preReplyTs,
                blockedBaselineAt: started,
                expiresAt: started + WATCH_TTL_MS
              });
              dropPassiveCompletionAsk(blockedKey);
              dropInfraBlockerAsk(blockedKey);
              writeDecision(decisionIdx, {
                ...decision,
                action: "wait",
                playbook: null,
                message: null,
                reason: `retrying resume after sibling ${safeSibling} cleared blocker`
              });
            }
          }
        }
        }
      }

      // If the blocked session explicitly handed off to a sibling (or is infra-blocked)
      // and that owning sibling is already actively working OR paused on an owner
      // prompt, attach a passive watch so this session auto-resumes once the sibling
      // clears the blocker — instead of sending blind keep-alives or duplicate alerts.
      if (
        !delegated
        && !plan.redLineBlocked
        && !plan.ownerWall
        && targetSibling
        && topSiblingThread
        && (
          (topSiblingActive && (signals.waitingOnSibling || isInfraBlocked))
          || (topSiblingBlockedOnOwner && (signals.waitingOnSibling || isInfraBlocked || hasOpenOwnerAskFor(topSiblingThread.key)))
        )
      ) {
        delegated = true;
        this.blockerCoordinations.set(blockedKey, {
          blockedThreadKey: blockedKey,
          siblingThreadKey: topSiblingThread.key,
          siblingLabel: targetSibling.label,
          blockerFingerprint: signals.fingerprint,
          blockerSummary: clampText(redactSecrets(diagnosis?.summary || decision.reason || ""), 220),
          pendingSiblingSend: false,
          passiveWatch: true,
          startedAt: started,
          blockedBaselineAt: started,
          expiresAt: started + WATCH_TTL_MS
        });
        if (topSiblingBlockedOnOwner) {
          noteWaitingDependent(topSiblingThread.key, blockedLabel);
        }
        dropPassiveCompletionAsk(blockedKey);
        if (isInfraBlocked) dropInfraBlockerAsk(blockedKey);
        writeDecision(decisionIdx, {
          ...decision,
          action: "wait",
          playbook: null,
          message: null,
          reason: topSiblingBlockedOnOwner
            ? `waiting for sibling ${targetSibling.label} (needs owner action; will auto-resume once cleared)`
            : `watching active sibling ${targetSibling.label} to auto-resume once unblocked`
        });
      }

      if (
        !delegated
        && plan.strategy === "delegate_sibling"
        && this.mode === "auto"
        && plan.sibling?.threadKey
      ) {
        const siblingThread = byKey.get(plan.sibling.threadKey) ?? this.knownThreads.get(plan.sibling.threadKey) ?? null;
        const siblingHold = siblingOwnerHoldReason(siblingThread);
        const route = siblingThread && !siblingHold && !siblingThread.watchOnly && !siblingThread.meta?.watchOnly && !this.store.mutedUntil(siblingThread.key) && allowsAutonomousPaseoAction(siblingThread, config, this.runtime)
          ? chooseRoute(siblingThread, "auto", this.lastDelivery)
          : null;
        const uiKey = route === "computer-use" && siblingThread ? uiTargetFor(siblingThread)?.targetKey ?? null : null;
        if (siblingThread && route) {
          const existingSameSiblingWatch = [...this.blockerCoordinations.values()].find(
            (w) => w && w.siblingThreadKey === siblingThread.key && started < w.expiresAt
          );
          const siblingBusy = String(siblingThread.agentStatus ?? "").toLowerCase() === "running"
            || attempted.has(siblingThread.key)
            || Boolean(existingSameSiblingWatch)
            || sends >= config.limits.maxSendsPerTick;
          if (existingSameSiblingWatch && !existingSameSiblingWatch.pendingSiblingSend && existingSameSiblingWatch.blockerFingerprint === signals.fingerprint) {
            // Reuse the in-progress coordination already sent to this sibling for the same blocker.
            delegated = true;
            this.blockerCoordinations.set(blockedKey, {
              blockedThreadKey: blockedKey,
              siblingThreadKey: siblingThread.key,
              siblingLabel: plan.sibling.label,
              blockerFingerprint: signals.fingerprint,
              blockerSummary: clampText(redactSecrets(diagnosis?.summary || decision.reason || ""), 220),
              pendingSiblingSend: false,
              passiveWatch: Boolean(existingSameSiblingWatch.passiveWatch),
              startedAt: existingSameSiblingWatch.startedAt,
              blockedBaselineAt: started,
              expiresAt: existingSameSiblingWatch.expiresAt
            });
            this.blockerCoordinationHistory.set(`${blockedKey}|${siblingThread.key}|${signals.fingerprint}`, started);
            dropPassiveCompletionAsk(blockedKey);
            if (isInfraBlocked) dropInfraBlockerAsk(blockedKey);
            writeDecision(decisionIdx, {
              ...decision,
              action: "wait",
              playbook: null,
              message: null,
              reason: `reusing active sibling coordination with ${plan.sibling.label}`
            });
          } else if (siblingBusy) {
            // Defer delegation until the running or just-delegated sibling finishes its
            // active turn rather than sending a conflicting turn or prematurely paging the owner.
            delegated = true;
            this.blockerCoordinations.set(blockedKey, {
              blockedThreadKey: blockedKey,
              siblingThreadKey: siblingThread.key,
              siblingLabel: plan.sibling.label,
              blockerFingerprint: signals.fingerprint,
              blockerSummary: clampText(redactSecrets(diagnosis?.summary || decision.reason || ""), 220),
              siblingMessage: plan.siblingMessage,
              pendingSiblingSend: true,
              startedAt: started,
              expiresAt: started + WATCH_TTL_MS
            });
            dropPassiveCompletionAsk(blockedKey);
            if (isInfraBlocked) dropInfraBlockerAsk(blockedKey);
            writeDecision(decisionIdx, {
              ...decision,
              action: "wait",
              playbook: null,
              message: null,
              reason: `waiting for busy sibling ${plan.sibling.label} to finish current turn before delegating unblock`
            });
          } else if (!(deferUi && route === "computer-use") && !(uiKey && typedInto.has(uiKey))) {
            try {
              const delivery = await this.executor.deliver({
                thread: siblingThread,
                message: plan.siblingMessage,
                route,
                playbook: "blocker-delegate"
              });
              if (delivery?.status === "sent") {
                delegated = true;
                sends += 1;
                attempted.add(siblingThread.key);
                suppressPendingSendsFor(siblingThread.key, "already received blocker-delegate coordination on this scan");
                if (uiKey) typedInto.add(uiKey);
                this.blockerCoordinations.set(blockedKey, {
                  blockedThreadKey: blockedKey,
                  siblingThreadKey: siblingThread.key,
                  siblingLabel: plan.sibling.label,
                  blockerFingerprint: signals.fingerprint,
                  blockerSummary: clampText(redactSecrets(diagnosis?.summary || decision.reason || ""), 220),
                  pendingSiblingSend: false,
                  startedAt: started,
                  expiresAt: started + WATCH_TTL_MS
                });
                this.blockerCoordinationHistory.set(`${blockedKey}|${siblingThread.key}|${signals.fingerprint}`, started);
                this._lastTickAutoResolved?.push(clampText(`Coordinated blocker with ${plan.sibling.label}`, 110));
                this.store.recordAction({
                  kind: "blocker-coordination",
                  playbook: "blocker-delegate",
                  threadKey: siblingThread.key,
                  route: delivery.route ?? route,
                  status: "sent",
                  reason: clampText(`coordinated unblock for ${blockedThread.title || blockedKey} via ${plan.sibling.label}`, 240),
                  at: new Date(started).toISOString()
                });
                dropPassiveCompletionAsk(blockedKey);
                if (isInfraBlocked) dropInfraBlockerAsk(blockedKey);
                writeDecision(decisionIdx, {
                  ...decision,
                  action: "wait",
                  playbook: null,
                  message: null,
                  reason: plan.reason
                });
              }
            } catch { /* fall through to owner alert */ }
          }
        }
      }

      if (!delegated && !isInfraBlocked) {
        const baseSummary = clampText(redactSecrets(diagnosis?.summary || decision.reason || "Blocked on external dependency."), 320);
        const enrichedBody = plan.enrichment ? `${baseSummary}\n${plan.enrichment}` : baseSummary;
        const episodeId = shortHash(String(blockedThread.lastAgentAt || blockerText.slice(-300)));
        const alertQuestion = {
          kind: "agent-ask",
          dedupeKey: `blocker:${blockedKey}:${signals.fingerprint}:${episodeId}`,
          threadKey: blockedKey,
          prRef: blockedThread.prRefs?.[0] ?? null,
          title: `${blockedLabel}: blocked on ${diagnosis?.snagLabel || "external dependency"}. Unblock?`,
          body: clampText(enrichedBody, config.limits.bodyMax),
          options: ["retry", "later"],
          askContext: clampTail(redactSecrets(blockerText), config.limits.excerptMax),
          agentAskedAt: blockedThread.lastAgentAt ?? null,
          meta: {
            wall: "true",
            ownerBlocker: "true",
            blockerKind: diagnosis?.subkind ?? "dependency-blocker",
            ...(plan.sibling ? { siblingThreadKey: plan.sibling.threadKey, siblingLabel: plan.sibling.label } : {}),
            ...(plan.precedentHint?.id ? { precedentId: plan.precedentHint.id } : {}),
            ...(plan.pastResolutionHint?.threadKey ? { pastResolutionThreadKey: plan.pastResolutionHint.threadKey } : {})
          }
        };
        dropPassiveCompletionAsk(blockedKey);
        asks.push({
          threadKey: blockedKey,
          action: "ask-user",
          playbook: null,
          question: alertQuestion
        });
        askedThreadKeys.add(blockedKey);
        writeDecision(decisionIdx, {
          ...decision,
          action: "ask-user",
          playbook: null,
          message: null,
          reason: plan.reason,
          question: alertQuestion
        });
      }
    }

    // 3. Enrich owner-wall / ownerBlocker asks with matching sibling session & past precedent context,
    //    and enrich owning-sibling asks with the list of dependent sessions waiting on them.
    for (const ask of asks) {
      const q = ask?.question;
      const askThreadKey = q?.threadKey ?? ask?.threadKey ?? null;
      if (!q || !askThreadKey) continue;
      const waitingDeps = waitingDependentsBySibling.get(askThreadKey);
      if (waitingDeps && waitingDeps.size > 0 && !/Unblocks:/i.test(String(q.body ?? ""))) {
        const depList = [...waitingDeps].slice(0, 3);
        const suffix = waitingDeps.size > 3 ? ` (+${waitingDeps.size - 3} more)` : "";
        const depNote = `Unblocks: ${depList.join(", ")}${suffix}`;
        const bodyCap = Number(config.limits?.bodyMax) || 220;
        const baseBudget = Math.max(80, bodyCap - depNote.length - 1);
        q.body = clampText(`${clampText(String(q.body ?? "").trim(), baseBudget)}\n${depNote}`, bodyCap);
        q.meta = {
          ...(q.meta ?? {}),
          unblocksCount: String(waitingDeps.size),
          unblocksLabels: depList.join("; ")
        };
      }
      const isWallOrBlocker = q.meta?.wall === "true" || q.meta?.ownerBlocker === true || q.meta?.ownerBlocker === "true";
      if (!isWallOrBlocker) continue;
      if (q.meta?.siblingThreadKey || /Related owning session:|Consulted sibling session:|Owning sibling:|Past owner guidance:|Past rule:/i.test(String(q.body ?? ""))) {
        continue;
      }
      const blockedThread = byKey.get(askThreadKey) ?? this.knownThreads.get(askThreadKey) ?? null;
      if (!blockedThread) continue;
      const prRef = q.prRef ?? blockedThread.prRefs?.[0] ?? null;
      const itemPr = prRef ? prs.get(prRef) ?? null : null;
      const blockerText = blockedThread.lastAgentFull || blockedThread.lastAgentTail || blockedThread.lastAgentText || q.body || "";
      const preSignals = extractBlockerSignals(blockerText, { thread: blockedThread, pr: itemPr });
      const indexedSessions = await indexedCandidatesFor(blockerText, preSignals);
      const { signals, siblings } = findUnblockingSiblings({
        blockerText,
        blockedThread,
        pr: itemPr,
        threadsByKey: byKey,
        knownThreads: this.knownThreads,
        activeWorkItems,
        indexedSessions,
        mutedKeys,
        limit: 2
      });
      const plan = planBlockerUnblock({
        blockedThread,
        diagnosis: { kind: "owner-wall", summary: q.body },
        blockerText,
        pr: itemPr,
        siblings,
        signals,
        precedents,
        indexedSessions
      });
      if (plan.enrichment) {
        const bodyCap = Number(config.limits?.bodyMax) || 220;
        const baseBudget = Math.max(80, bodyCap - plan.enrichment.length - 1);
        const trimmedBase = clampText(String(q.body ?? "").trim(), baseBudget);
        q.body = clampText(`${trimmedBase}\n${plan.enrichment}`, bodyCap);
        q.meta = {
          ...(q.meta ?? {}),
          ownerBlocker: "true",
          ...(plan.sibling ? {
            siblingThreadKey: plan.sibling.threadKey,
            siblingLabel: plan.sibling.label,
            ...(plan.sibling.prRef ? { siblingPrRef: plan.sibling.prRef } : {})
          } : {}),
          ...(plan.precedentHint?.id ? { precedentId: plan.precedentHint.id } : {}),
          ...(plan.precedentHint?.answer ? { precedentRule: plan.precedentHint.answer } : {}),
          ...(plan.pastResolutionHint?.threadKey ? { pastResolutionThreadKey: plan.pastResolutionHint.threadKey } : {})
        };
      }
    }

    return sends;
  }

  playbooks() {
    // Reloaded each tick so an edited playbook file applies without a restart.
    try {
      this._playbooks = loadPlaybooks({ bundledDir: BUNDLED_PLAYBOOKS_DIR, userDir: userPlaybooksDir(this.dataDir) });
    } catch {
      this._playbooks ??= new Map();
    }
    return this._playbooks;
  }

  get scanIntervalMs() {
    return this.config.paseo?.enabled && this.config.paseo.only ? Math.max(15000, this.config.paseo.pollMs ?? 30000) : this.config.tickMs;
  }

  start() {
    if (!this.config.enabled || this.timer) return false;
    const fire = (reason) => this.tick({ reason }).catch(() => { /* recorded in lastError */ });
    this.timer = setInterval(() => fire("interval"), this.scanIntervalMs);
    this.timer.unref?.();
    this.kickTimer = setTimeout(() => fire("start"), START_DELAY_MS);
    this.kickTimer.unref?.();
    if (!(this.config.paseo?.enabled && this.config.paseo.only) && this.config.idleDrain?.enabled && (this.config.delivery ?? "cli") !== "cli") {
      this.idleTimer = setInterval(() => { this.idleCheck().catch(() => { /* next poll */ }); }, this.config.idleDrain.pollMs ?? 15_000);
      this.idleTimer.unref?.();
    }
    if (this.config.storage?.enabled) this.storage.start();
    return true;
  }

  stop() {
    this.stops = (this.stops ?? 0) + 1;
    if (this.timer) clearInterval(this.timer);
    if (this.kickTimer) clearTimeout(this.kickTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.queuedOwnerTimer) clearTimeout(this.queuedOwnerTimer);
    this.timer = null;
    this.kickTimer = null;
    this.idleTimer = null;
    this.queuedOwnerTimer = null;
    this.hookFollowUp = null;
    this._hookLastByThread?.clear?.();
    this._storage?.stop();
    try { this._sessionIndex?.close?.(); } catch { /* best effort */ }
    this._sessionIndex = null;
    // Usage recorded since the last scan (an owner's preview, a routing call).
    try { this._usage?.flush(); } catch { /* best effort */ }
  }

  // App sends that waited only because the owner was at the Mac go out soon
  // after they step away, not at the next scheduled scan: one cheap idle
  // read (ioreg) per poll while such sends wait, then one scan, started so
  // its sends begin about when the owner has been away long enough to type.
  // The scan re-decides everything; nothing is replayed from the old one.
  async idleCheck() {
    if (!this.idleWorkAt || this.running || this.idleChecking || this.mode !== "auto") return false;
    const now = this.now();
    // Stale: the next scheduled scan decides again, and re-arms if needed.
    if (now - this.idleWorkAt > 2 * this.config.tickMs) { this.idleWorkAt = null; return false; }
    if (this.lastIdleKickAt && now - this.lastIdleKickAt < IDLE_KICK_GAP_MS) return false;
    const driver = this.uiDriver;
    if (typeof driver?.idleMs !== "function") return false;
    this.idleChecking = true;
    let idle = null;
    try { idle = await driver.idleMs(); } catch { idle = null; } finally { this.idleChecking = false; }
    // Stopped while reading: no scan after shutdown.
    if (!this.idleTimer) return false;
    const ownerIdleMs = { ...DEFAULTS, ...(this.config.limits ?? {}) }.uiOwnerIdleMs;
    const leadMs = Math.max(0, Math.min(Number.isFinite(this.awayLeadMs) ? this.awayLeadMs : IDLE_LEAD_MS, ownerIdleMs - IDLE_KICK_MIN_MS));
    if (!Number.isFinite(idle) || idle < ownerIdleMs - leadMs || this.running) return false;
    this.lastIdleKickAt = now;
    this.idleWorkAt = null;
    this.tick({ reason: "owner-away" }).catch(() => { /* recorded in lastError */ });
    return true;
  }

  // deferUi: a scan that came through the node broker, which stops waiting
  // before a computer-use send would end; its app sends wait for the next
  // scheduled tick (CLI sends and the review still run).
  tick({ reason = "manual", deferUi = false } = {}) {
    // The owner's scan arriving mid-tick gets its own full recheck right
    // after, instead of riding on a scan that did not force the review.
    // Any local request in the queue lets that one type.
    if (this.running && (reason === "owner-scan" || reason === "chat")) {
      this.followUpDefersUi = (this.forcedFollowUp ? this.followUpDefersUi : true) && deferUi;
      this.forcedFollowUp ??= this.running.catch(() => {}).then(() => { this.forcedFollowUp = null; return this.tick({ reason, deferUi: this.followUpDefersUi }); });
      return this.forcedFollowUp;
    }
    // A scheduled scan arriving during an idle-watcher scan (which skips the
    // review) runs after it, so new questions are not held a whole interval.
    // Not after stop(): it would scan (and send) after shutdown.
    if (this.running && reason === "interval" && this.runningReason === "owner-away") {
      const stops = this.stops;
      this.reviewFollowUp ??= this.running.catch(() => {}).then(() => {
        this.reviewFollowUp = null;
        return this.stops === stops ? this.tick({ reason }) : null;
      });
      return this.reviewFollowUp;
    }
    // An event-driven turn-settled hook arriving mid-tick queues a single
    // immediate follow-up tick right after the in-flight scan finishes so
    // completed/failed agent turns never wait for the next polling interval.
    if (this.running && reason === "hook") {
      const stops = this.stops;
      this.hookFollowUp ??= this.running.catch(() => {}).then(() => {
        this.hookFollowUp = null;
        return this.stops === stops ? this.tick({ reason: "hook", deferUi: true }) : null;
      });
      return this.hookFollowUp;
    }
    if (this.running) return this.running;
    this.runningReason = reason;
    this.running = this._tick(reason, { deferUi })
      // A scan refreshes which chats and hosts are reachable: held handoffs
      // whose host is back go out now (only when the Paseo scan itself succeeded).
      .then(async (snapshot) => {
        this.lastError = null;
        await this.resumeHandoffs(snapshot).catch(() => {});
        await this.settleUnconfirmedHandoffs(snapshot).catch(() => {});
        try { this.reconcileItemHandoffs(); } catch { /* never breaks a tick */ }
        return snapshot;
      })
      .catch((error) => {
        this.lastError = clampText(error?.message ?? String(error), 300);
        throw error;
      })
      .finally(() => { this.running = null; });
    return this.running;
  }

  // Event-driven hook fired by CodingWriteRouter (locally or forwarded from
  // Main via POST /fleet/api/hooks/turn-settled) the instant a native coding
  // turn finishes or fails. Replaces passive poll latency with immediate
  // state reconciliation, failure/capacity detection, and follow-up.
  async onCodingTurnSettled(event = {}) {
    const rawChatId = typeof event?.chatId === "string" ? event.chatId.trim() : "";
    const threadKey = (typeof event?.threadKey === "string" ? event.threadKey.trim() : "")
      || (rawChatId ? `coding:${rawChatId}` : "");
    if (!threadKey) return { ok: false, handled: false, reason: "missing_thread_key" };

    const status = event?.status === "failed" ? "failed" : "completed";
    const provider = typeof event?.provider === "string" && event.provider.trim() ? event.provider.trim().toLowerCase() : null;
    const model = typeof event?.model === "string" && event.model.trim() ? event.model.trim() : null;
    const errorText = typeof event?.error === "string" && event.error.trim() ? clampText(event.error.trim(), 240) : null;
    const preview = typeof event?.replyPreview === "string" && event.replyPreview.trim() ? clampText(event.replyPreview.trim(), 180) : null;
    const label = [provider, model].filter(Boolean).join("/");
    const detail = status === "failed"
      ? clampText(`Native turn failed${label ? ` (${label})` : ""}: ${errorText || "unknown error"}`, 280)
      : clampText(`Native turn settled${label ? ` (${label})` : ""}${preview ? `: ${preview}` : ""}`, 280);

    try {
      this.store.recordAction({
        kind: "hook",
        playbook: "turn-settled",
        threadKey,
        route: "native-hook",
        status: status === "failed" ? "failed" : "done",
        detail,
        at: event?.settledAt || new Date(this.now()).toISOString()
      });
    } catch { /* never fail hook delivery on journal error */ }

    this.emitFleet("turn-settled");

    this._hookLastByThread ??= new Map();
    const now = this.now();
    const lastAt = this._hookLastByThread.get(threadKey) ?? 0;
    const debounced = (now - lastAt) < 2_500;
    if (!debounced) {
      this._hookLastByThread.set(threadKey, now);
      if (this._hookLastByThread.size > 200) {
        const oldest = this._hookLastByThread.keys().next().value;
        if (oldest !== undefined) this._hookLastByThread.delete(oldest);
      }
      if (this.config.enabled !== false) {
        this.tick({ reason: "hook", deferUi: true }).catch(() => { /* recorded in lastError */ });
      }
    }
    return { ok: true, handled: true, threadKey, status, debounced, triggered: !debounced && this.config.enabled !== false };
  }

  emitFleet(reason = "update") {
    try {
      const snap = this.store.snapshot;
      this.runtime?.events?.emit?.("fleet", {
        at: snap?.at ?? new Date(this.now()).toISOString(),
        reason,
        counts: snap?.counts ?? null
      });
    } catch { /* listeners never break a mutation */ }
  }

  activityEvidence(now = this.now()) {
    // getState() can expire and wake questions and refresh model health.
    // The activity report only reads evidence already in memory.
    const store = this._store;
    const snapshot = store?.snapshot ?? null;
    const freshness = buildFreshness(store?.state?.sourceHealth, {
      now, lastTickAt: snapshot?.at, scanIntervalMs: this.scanIntervalMs, enabled: Boolean(this.config.enabled)
    });
    const questions = store?.activityQuestions(now).filter((question) => {
      if (this.awaitingReview.has(question.id) || isQuestionSnoozed(question, now)) return false;
      const keys = question.threadKeys?.length ? question.threadKeys : (question.threadKey ? [question.threadKey] : []);
      return !keys.length || keys.some((key) => !store.mutedUntil(key));
    }) ?? null;
    return { snapshot, freshness, questions, terminalPrs: store?.terminalPrs() ?? null,
      organization: store?.organization() ?? null, enabled: this.config.enabled };
  }

  reapGhostQuestions({ prs = null, byKey = null, now = this.now() } = {}) {
    const store = this.store;
    if (!store) return [];
    const nowMs = typeof now === "number" && Number.isFinite(now) ? now : this.now();
    const settledPrs = new Map();
    const recordSettled = (refKey, entry) => {
      const ref = String(entry?.ref ?? refKey ?? "").trim();
      const state = String(entry?.state ?? "").toUpperCase();
      if (!ref || !SETTLED_PR_STATES.has(state)) return;
      settledPrs.set(ref.toLowerCase(), {
        ref,
        state,
        title: entry?.title ?? null,
        mergedAt: entry?.mergedAt ?? (state === "MERGED" ? (entry?.closedAt ?? entry?.settledAt ?? null) : null),
        closedAt: entry?.closedAt ?? entry?.settledAt ?? null
      });
    };
    const terminalLedger = typeof store.terminalPrs === "function" ? store.terminalPrs() : (store.state?.terminalPrs ?? null);
    if (terminalLedger && typeof terminalLedger === "object") {
      for (const [k, v] of Object.entries(terminalLedger)) recordSettled(k, v);
    }
    if (this.lastPrs instanceof Map) {
      for (const [k, v] of this.lastPrs.entries()) recordSettled(k, v);
    }
    if (prs instanceof Map) {
      for (const [k, v] of prs.entries()) recordSettled(k, v);
    }

    const reaped = [];
    for (const q of store.openQuestions()) {
      if (!q || q.status !== "open") continue;
      const known = q.threadKey
        ? (byKey?.get?.(q.threadKey) ?? this.lastThreads?.get?.(q.threadKey) ?? this.knownThreads?.get?.(q.threadKey) ?? null)
        : null;

      // 1. Suppress/close stuck "Keep going / Stop" cards caused purely by
      //    400 unknown provider for model / transient model-limit errors.
      if (isTransientModelErrorStuckQuestion(q, known)) {
        const reason = "suppressed: transient model/provider error handled by auto-remediation";
        store.resolveQuestion(q.id, reason);
        this.resolveOutreach(q, "resolved", "dismissed");
        reaped.push({ id: q.id, reason });
        continue;
      }

      // 2. Auto-reap open ready / agent-ask / stuck questions whose linked PR
      //    is already MERGED or CLOSED in livePrs or terminalPrs.
      if (q.kind === "ready" || q.kind === "agent-ask" || q.kind === "stuck") {
        const ref = this.inferQuestionPrRef(q, known);
        const settled = ref ? settledPrs.get(String(ref).trim().toLowerCase()) : null;
        if (settled && !hasFollowupChoice(q)) {
          let keepPostMerge = false;
          if (q.kind === "agent-ask" && settled.state === "MERGED") {
            const replyText = known?.lastAgentFull || known?.lastAgentText || q.askContext || "";
            if (isDeployApprovalGoalGate(q)) {
              const nonDeploy = isNonDeployPrTitle(settled.title)
                || isAlreadyDeployedAndVerified(replyText)
                || (replyText && isExternallyMergedCompleteWithoutDeployAsk(replyText));
              if (!nonDeploy) keepPostMerge = true;
            } else if (!q.mergeAsk) {
              const prNum = parsePrRef(settled.ref)?.number;
              const textHay = `${q.title ?? ""} ${q.body ?? ""}`;
              const treatsPrAsOpen = Boolean(
                !/\bmerged\b/i.test(textHay)
                && prNum
                && new RegExp(`#${prNum}\\b[^.\\n]{0,50}\\b(?:is\\s+(?:up|open|ready)|to\\s+merge|merge\\s+it)`, "i").test(textHay)
              );
              const settledMs = Date.parse(settled.mergedAt ?? "");
              const askedMs = Date.parse(q.agentAskedAt ?? known?.lastAgentAt ?? q.createdAt ?? "");
              const recentAgentMs = Date.parse(known?.lastAgentAt ?? q.agentAskedAt ?? "");
              const staleMergedGhost = Number.isFinite(settledMs)
                && (nowMs - settledMs) > STALE_PROMPT_TRIAGE_MAX_AGE_MS
                && (!Number.isFinite(recentAgentMs) || (nowMs - recentAgentMs) > STALE_PROMPT_TRIAGE_MAX_AGE_MS);
              if (!treatsPrAsOpen && !staleMergedGhost && Number.isFinite(settledMs) && Number.isFinite(askedMs) && askedMs > settledMs) {
                keepPostMerge = true;
              }
            }
          }
          if (!keepPostMerge) {
            const prNum = parsePrRef(settled.ref)?.number;
            const reason = `${prNum ? `#${prNum}` : "PR"} already ${settled.state.toLowerCase()}`;
            store.resolveQuestion(q.id, reason);
            this.resolveOutreach(q, "resolved", "dismissed");
            reaped.push({ id: q.id, reason });
            continue;
          }
        }
      }

      // 3. Auto-expire stale prompt / triage / agent-card questions older than
      //    48 hours when the underlying thread has moved on or been idle >48h
      //    without re-raising.
      if (isPromptOrTriageQuestion(q) && q.pinned !== true && !isQuestionSnoozed(q, nowMs)) {
        const createdMs = Date.parse(q.agentAskedAt ?? q.createdAt ?? "");
        if (Number.isFinite(createdMs) && (nowMs - createdMs) > STALE_PROMPT_TRIAGE_MAX_AGE_MS) {
          const threadAgentMs = Date.parse(known?.lastAgentAt ?? "") || 0;
          const threadActivityMs = Math.max(
            threadAgentMs,
            Date.parse(known?.lastActivityAt ?? "") || 0,
            Date.parse(known?.lastUserAt ?? "") || 0
          );
          const hasLivePrompt = Boolean(known?.meta?.pendingPermission || known?.meta?.pendingCard);
          const hasFreshReRaise = stillPendingInPaseo(q, known) || Boolean(hasLivePrompt && threadActivityMs > 0 && (nowMs - threadActivityMs) <= STALE_PROMPT_TRIAGE_MAX_AGE_MS);
          const movedOn = Boolean(known && threadAgentMs > createdMs + 2000 && !hasLivePrompt);
          const idleTooLong = !known
            || Boolean(known.archived || known.excluded)
            || (!hasFreshReRaise && (threadActivityMs === 0 || (nowMs - Math.max(createdMs, threadActivityMs)) > STALE_PROMPT_TRIAGE_MAX_AGE_MS));
          if (movedOn || idleTooLong) {
            const reason = movedOn
              ? "stale: prompt/triage/agent-card >48h old and thread moved on"
              : "stale: prompt/triage/agent-card >48h old with thread idle >48h";
            store.resolveQuestion(q.id, reason);
            this.resolveOutreach(q, "expired", "dismissed");
            reaped.push({ id: q.id, reason });
            continue;
          }
        }
      }
    }
    return reaped;
  }

  nativeApprovalHandoffs() {
    const runner = this.runtime?.codingDirectRunner ?? this.runtime?.getCodingDirectRunner?.();
    const live = runner?.approvalStore?.liveCodexCommands?.() ?? [];
    if (!live.length) return [];
    const chats = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.();
    return live.flatMap(card => {
      const chat = chats?.getChat?.(card.chatId);
      if (!chat || chat.archivedAt) return [];
      const label = redactSecrets(chat.title || "OpenAGI chat");
      const threadKey = `coding:${chat.chatId}`;
      const goal = this.activeWork?.findActiveGoalForThread?.(threadKey, null);
      const priority = goal?.urgency === "asap" ? "P0" : goal?.urgency === "high" || goal?.pinned ? "P1" : "quiet";
      return [{
        id: `native-codex:${card.approvalId}`, kind: "native-command-handoff", status: "open",
        threadKey, threadKeys: [threadKey], title: `Codex command approval: ${label}`,
        body: `Review this individual request in the owning coding chat.
${card.title}
Command preview: ${card.command ?? "(not supplied)"}`,
        options: [], createdAt: card.createdAt, agentAskedAt: card.createdAt,
        meta: { approvalId: card.approvalId, revision: card.revision, app: "coding", priority },
        openChat: openChatFor({ kind: "coding", id: chat.chatId, title: label, meta: { provider: "codex" } })
      }];
    });
  }

  // Presentation only. A shared PR or the first of several assignments
  // isn't evidence that its goal belongs on this particular question.
  decisionGoal(key, prRef) {
    if (!key) return null;
    const tracked = this.activeWork.findActiveGoalForThread(key, prRef);
    if (tracked?.owner?.threadKey === key) {
      const matches = this.activeWork.state.items.filter((item) => item.owner?.threadKey === key
        && !item.outcomeVerified && item.state !== "done"
        && (!prRef || !item.prRef || item.prRef.toLowerCase() === prRef.toLowerCase()));
      if (matches.length !== 1 || isServiceTurn(matches[0].goal)) return null;
      return matches[0];
    }
    const contract = this.goalContracts.get(key);
    if (!contract || contract.missingOwnerGoal || isServiceTurn(contract.goal)
      || (contract.prRef && prRef && contract.prRef.toLowerCase() !== prRef.toLowerCase())) return null;
    return { goal: contract.goal, doneCriteria: contract.doneCriteria };
  }

  getState() {
    const store = this.store;
    const now = this.now();
    const allOpen = [...store.openQuestions(), ...this.nativeApprovalHandoffs()].filter(q => !this.questionDirective(q));
    // Snoozed (the owner's Later): off the questions, cards and every count
    // built from them below, and back on the first read after the snooze.
    const open = allOpen.filter((question) => {
      if (this.awaitingReview.has(question.id) || isQuestionSnoozed(question, now)) return false;
      if (isDeployApprovalGoalGate(question) && this.isStaleGoalGateQuestion(question)) return false;
      const keys = question.threadKeys ?? (question.threadKey ? [question.threadKey] : []);
      return !keys.length || keys.some((key) => !store.mutedUntil(key));
    });
    const snoozed = allOpen.filter((question) => !this.awaitingReview.has(question.id) && isQuestionSnoozed(question, now));
    // A read can expire a question too (the /fleet page, the main's refresh)
    // while no tick runs.
    // Deduplicate overlapping open session-error cards (keep newest per thread)
    // and duplicate open stuck cards for the exact same PR + head SHA.
    const openNow = store.openQuestions().filter(q => !this.questionDirective(q));
    const sortNewestFirst = (list) => [...list].reverse().sort((a, b) =>
      (Date.parse(b.createdAt ?? b.updatedAt ?? "") || 0) - (Date.parse(a.createdAt ?? a.updatedAt ?? "") || 0)
    );
    const sessionErrorsByThread = new Map();
    const stuckByPrHead = new Map();
    for (const q of openNow) {
      if (q.kind === "session-error" && q.threadKey) {
        const arr = sessionErrorsByThread.get(q.threadKey) ?? [];
        arr.push(q);
        sessionErrorsByThread.set(q.threadKey, arr);
      } else if (q.kind === "stuck" && q.prRef) {
        const headMatch = String(q.dedupeKey ?? "").match(/:([0-9a-f]{12,40})$/i);
        const bucketKey = `${String(q.prRef).toLowerCase()}|${headMatch ? headMatch[1].toLowerCase() : String(q.title ?? "").toLowerCase()}`;
        const arr = stuckByPrHead.get(bucketKey) ?? [];
        arr.push(q);
        stuckByPrHead.set(bucketKey, arr);
      }
    }
    for (const group of sessionErrorsByThread.values()) {
      if (group.length < 2) continue;
      for (const older of sortNewestFirst(group).slice(1)) {
        store.resolveQuestion(older.id, "superseded by newer session-error card for this thread");
        this.resolveOutreach(older, "resolved", "dismissed");
      }
    }
    for (const group of stuckByPrHead.values()) {
      if (group.length < 2) continue;
      for (const older of sortNewestFirst(group).slice(1)) {
        store.resolveQuestion(older.id, "superseded by newer stuck card for the same PR");
        this.resolveOutreach(older, "resolved", "dismissed");
      }
    }
    this.closeExpired();
    this.wakeSnoozed(allOpen, now);
    const lastTickIso = this.lastTickAt ?? store.snapshot?.at ?? null;
    const baseTickMs = Number.isFinite(Date.parse(lastTickIso ?? "")) ? Date.parse(lastTickIso) : this.now();
    const nextTickAt = this.config?.enabled ? new Date(baseTickMs + this.scanIntervalMs).toISOString() : null;
    // Each part below is built from live chats, PRs and tasks. One part (a
    // row, a question, a card) that cannot be built is left plain or out and
    // logged (fleet.state_degraded), instead of failing the whole state: the
    // fleet route, the main's mirror and every answer that reads it first.
    const degraded = [];
    const degrade = (part, error, key = null) => { degraded.push(this.noteStateError(part, error, key)); };
    const snapshot = this.liveSnapshot(withHealth(store.snapshot), open, { nextTickAt, onRowError: (row, error) => degrade("snapshot-row", error, row?.key) });
    for (const r of snapshot?.threads ?? []) if (r?.key) setBounded(this.knownRows, r.key, r);
    const rows = new Map([...this.knownRows, ...(snapshot?.threads ?? []).map((row) => [row?.key, row])]);
    const blockingResolver = (threadKey) => {
      try {
        return this.runtime?.tasks?.blockingImpactFor?.({ threadKey }) ?? { count: 0, blockingTaskIds: [], blockingTitles: [] };
      } catch (error) {
        degrade("blocking-impact", error, threadKey);
        return { count: 0, blockingTaskIds: [], blockingTitles: [] };
      }
    };
    const organization = store.organization?.() ?? null;
    const organizationProjects = Array.isArray(organization?.projects) ? organization.projects : [];
    const threadAssignments = organization?.threadAssignments ?? null;
    const viewOf = (question) => {
      try { return this.enrichQuestionView(this.questionView(question, rows), rows, blockingResolver, { organizationProjects }); }
      catch (error) {
        degrade("question", error, question.id);
        return { ...question, inApp: false, risky: riskyQuestion(question), canReply: canReplyTo(question) };
      }
    };
    const questions = open.map(viewOf);
    const actions = store.actions(50);
    let activityEvents = [];
    try { activityEvents = this.buildActivityEvents({ open, actions, rows, fixes: store.fixes() }); }
    catch (error) { degrade("activity", error); }
    const baseState = {
      mode: this.mode,
      enabled: Boolean(this.config.enabled),
      running: Boolean(this.running),
      lastTickAt: lastTickIso,
      nextTickAt,
      lastError: this.lastError,
      snapshot,
      questions,
      // Open but snoozed by the owner's Later, each with its snoozedUntil: not
      // in Needs You or any count; still answerable or dismissable by id.
      snoozedQuestions: snoozed.map(viewOf),
      // What this build does that an older one does not. A main forwards
      // Later (op "defer") only when snooze is true: an older computer
      // dismisses op "defer" for good.
      capabilities: { snooze: true },
      fixes: store.fixes(),
      // So the owner can reopen a wrong close (capped and without bulky contextSnapshot).
      reviewClosed: store.reviewClosed().slice(0, 25).map(({ contextSnapshot: _contextSnapshot, ...rest }) => rest),
      actions,
      activityEvents,
      suggestions: store.suggestions(),
      diagnosis: structuredClone(store.state.diagnosis),
      settings: {
        tickMinutes: Math.ceil(this.scanIntervalMs / MIN),
        tickSeconds: this.scanIntervalMs / 1000,
        lookbackHours: this.config.lookbackHours,
        push: this.config.push ?? null,
        relayModel: this.config.relayModel,
        managerRef: this.config.managerRef,
        paseo: { enabled: Boolean(this.config.paseo?.enabled), only: Boolean(this.config.paseo?.only) },
        delivery: this.lastDelivery.mode,
        deliveryReady: this.lastDelivery.ready,
        deliveryDetail: this.lastDelivery.detail,
        review: {
          enabled: Boolean(this.config.review?.enabled),
          // What the review tries first, and the Claude model behind codex.
          provider: this.reviewRunner?.provider ?? this.config.review?.provider ?? null,
          model: this.reviewRunner?.model ?? this.config.review?.model ?? null,
          fallbackModel: this.reviewRunner?.fallbackModel ?? null,
          lastAt: this.lastReview.at ? new Date(this.lastReview.at).toISOString() : null,
          // Which ran last: { provider, model, fallbackReason }.
          lastRun: this.lastReview.ran ?? null,
          lastError: this.lastReview.error
        },
        decisions: {
          enabled: Boolean(this.decisionsGate?.enabled),
          model: this.decisionsGate?.model ?? this.config.decisions?.model ?? null
        }
      }
    };
    const projectAliases = store.projectAliases?.() ?? null;
    const part = (name, build, fallback) => {
      try { return build(); } catch (error) { degrade(name, error); return fallback; }
    };
    const deck = part("deck", () => buildSupervisorDeck(baseState, {
      preferences: store.preferences(),
      now: this.now(),
      threadsByKey: new Map([...this.knownThreads, ...this.lastThreads]),
      prsByKey: this.lastPrs,
      knownRows: this.knownRows,
      blockingResolver,
      projectAliases,
      organizationProjects,
      threadAssignments,
      knownRepos: this.knownRepoSlugs(),
      activeGoalResolver: (tKey, prRef) => {
        try { return this.decisionGoal(tKey, prRef); }
        catch (error) { degrade("active-goal", error, tKey); return null; }
      },
      onCardError: (question, error) => degrade("card", error, question?.id)
    }), { cards: [] });
    // One answer per question to "does this wait on the owner": its card's.
    // A card knows what the question alone does not (held while its agent
    // supplies context; a delivery recovery), so the question's own flag
    // and every count follow it: Mac, iPhone and the snapshot all agree.
    part("needs-you", () => {
      const deckBuilt = Boolean(deck && deck.activeSummary);
      const byQuestion = new Map((deck?.cards ?? []).filter((card) => card?.questionId).map((card) => [card.questionId, card.needsYou !== false]));
      const projectByQuestion = new Map((deck?.cards ?? []).filter((card) => card?.questionId && card?.project).map((card) => [card.questionId, card.project]));
      baseState.questions = baseState.questions.map((question) => {
        const cardProject = projectByQuestion.get(question.id);
        const nextProject = cardProject && cardProject !== question.project ? cardProject : question.project;
        let nextNeedsYou = question.needsYou !== false;
        if (byQuestion.has(question.id)) {
          nextNeedsYou = byQuestion.get(question.id);
        } else if (deckBuilt && nextNeedsYou) {
          nextNeedsYou = false;
        }
        if ((question.needsYou !== false) !== nextNeedsYou || nextProject !== question.project) {
          return { ...question, needsYou: nextNeedsYou, ...(nextProject ? { project: nextProject } : {}) };
        }
        return question;
      });
      if (baseState.snapshot?.counts) {
        const needsYouCount = Number.isFinite(deck?.activeSummary?.needsYou)
          ? deck.activeSummary.needsYou
          : baseState.questions.filter((question) => question.needsYou !== false).length;
        baseState.snapshot = { ...baseState.snapshot, counts: { ...baseState.snapshot.counts, needsYou: needsYouCount } };
      }
      // The outreach copy (which the Mac attention pill counts) says the same:
      // a decision only while it waits on the owner here and is announced as
      // one (classifyAsk). A merge ask whose CI went red stops counting, and
      // counts again once green. Only an open copy whose flag differs is touched.
      const outreach = this.runtime?.outreach;
      if (typeof outreach?.update === "function" && typeof outreach?.get === "function") {
        for (const question of baseState.questions) {
          if (!question.outreachId) continue;
          const item = outreach.get(question.outreachId);
          if (!item || (item.status !== "unseen" && item.status !== "seen")) continue;
          const want = question.needsYou !== false && classifyAsk(question) === "decision";
          if (Boolean(item.needsDecision) !== want) {
            try { outreach.update(question.outreachId, { needsDecision: want }); } catch { /* best-effort */ }
          }
        }
      }
    }, null);
    // How current each source is; a merge card whose PR evidence is not
    // live says when it was last verified instead of "ready" (freshness.js).
    try { this.loadLastPrReads(); } catch { /* an unknown read time reads "not rechecked" */ }
    const freshness = part("freshness", () => {
      if (this.config.enabled) this.noteModelHealth({ fromRead: true });
      return buildFreshness(store.sourceHealthState(), { now: this.now(), lastTickAt: lastTickIso, scanIntervalMs: this.scanIntervalMs, enabled: Boolean(this.config.enabled) });
    }, null);
    // Per card: GitHub paused for everyone, or this card's own PR left
    // unread by a partial read. asOf is that PR's own last read.
    const evidence = freshness ? prEvidence(freshness) : null;
    if (Array.isArray(deck?.cards)) {
      const github = freshness?.sources?.find((s) => s.id === "github") ?? null;
      let marked = false;
      deck.cards = deck.cards.map((card) => {
        const unread = card?.prRef && this.unreadPrRefs.has(card.prRef);
        const readAt = card?.prRef ? this.prReadAt.get(card.prRef) : null;
        // After a partial read (the row's status "error"), a PR GitHub
        // answered at that last good check is current. Paused, offline or
        // stale (no scan since) marks every PR card.
        // Only while that read is itself fresh and the scan is not stale.
        const readStillFresh = Number.isFinite(readAt) && this.now() - readAt <= (freshness?.staleAfterMs ?? 0) && freshness?.status !== "stale";
        const readAtLastGood = github?.status === "error" && readStillFresh && readAt >= (Date.parse(github?.lastSuccessAt ?? "") || Infinity);
        if (!unread && (!evidence || readAtLastGood)) return card;
        const own = {
          ...(evidence ?? { live: false, source: "github", status: "error", reason: FRESHNESS_REASONS.SOURCE_ERROR, nextRetryAt: github?.nextRetryAt ?? null, line: github?.detail ?? null }),
          // Its own last read; unknown is unknown ("Ready (not rechecked)"),
          // never another PR's newer check.
          asOf: Number.isFinite(readAt) ? new Date(readAt).toISOString() : null
        };
        const next = markCardEvidence(card, own);
        if (next !== card) marked = true;
        return next;
      });
      // The catch-up line counts only PRs ready now (cards.js).
      if (marked) deck.catchUpSummary = buildCatchUpSummary(summaryCards(deck.cards), deck.activeSummary ?? null);
    }
    const usage = part("usage", () => {
      const summary = this.usage.summary();
      // The PR read cache's policy and counts (no PR contents).
      const prCache = this._prReadCache?.stats() ?? null;
      return summary && prCache ? { ...summary, prCache } : summary;
    }, null);
    const watchdog = part("watchdog", () => this.buildWatchdogSummary(snapshot), null);
    const precedentsSummary = part("precedents", () => {
      const all = this.precedentMemory.list({ limit: 500 });
      return {
        total: all.length,
        minedHabits: this.historyMiner.listHabits().length,
        manualLearnedCount: all.filter((p) => p?.source === "manual_message_learner").length,
        recentApplications: this.precedentMemory.applications(5)
      };
    }, null);
    const goalContractsSummary = part("goal-contracts", () => {
      const list = this.goalContracts.list({ limit: 300 });
      return {
        total: list.length,
        active: list.filter((c) => c.status === "active").length,
        awaitingOwner: list.filter((c) => c.status === "awaiting_owner_gate" || c.status === "blocked_on_owner").length,
        verifiedDone: list.filter((c) => c.status === "verified_done").length
      };
    }, null);
    const handoffs = part("handoffs", () => this.handoffs.summary(), []);
    // Recent verified merges, so the main's mirror can hold them too.
    const terminalPrs = part("terminal-prs", () => Object.fromEntries(Object.entries(store.terminalPrs())
      .filter(([, entry]) => entry?.state === "MERGED")
      .sort(([, a], [, b]) => String(b.verifiedAt).localeCompare(String(a.verifiedAt)))
      .slice(0, 100)), {});
    const createdSessions = part("created-sessions", () => store.createdSessions?.() ?? {}, {});
    const full = { ...baseState, ...deck, freshness, usage, terminalPrs, createdSessions, lastOwnerAckAt: store.lastOwnerAckAt(), watchdog, precedentsSummary, goalContractsSummary, handoffs,
      ...(degraded.length ? { degraded: degraded.slice(0, 20) } : {}) };
    return part("merge-attempts", () => this.withMergeAttempts(full), full);
  }

  // A source (Paseo, git, GitHub) that failed a read: the last read stands
  // and the failure is logged once per distinct error every 10 minutes
  // under fleet.source_error, so "check the daemon log" finds it.
  noteSourceError(source, error, during = "scan") {
    const message = clampText(redactSecrets(String(error?.message ?? error ?? "unknown error")), 200);
    const signature = `${source}:${during}:${message}`;
    this._sourceErrorLogged ??= new Map();
    const at = Date.now();
    if (at - (this._sourceErrorLogged.get(signature) ?? 0) < 10 * MIN) return;
    this._sourceErrorLogged.set(signature, at);
    if (this._sourceErrorLogged.size > 200) this._sourceErrorLogged.delete(this._sourceErrorLogged.keys().next().value);
    try {
      console.error(JSON.stringify({ event: "fleet.source_error", source, during, message,
        stack: clampText(redactSecrets(String(error?.stack ?? "")), 1500) }));
    } catch { /* logging never blocks */ }
  }

  // A part of the state that could not be built: logged once per distinct
  // failure every 10 minutes, with its stack (redacted), under a stable
  // event name; the state says which part, without internals.
  noteStateError(part, error, key = null) {
    const message = clampText(redactSecrets(String(error?.message ?? error ?? "unknown error")), 200);
    const name = String(error?.name ?? "Error").slice(0, 40);
    const signature = `${part}:${name}:${message}`;
    this._stateErrorLogged ??= new Map();
    const last = this._stateErrorLogged.get(signature) ?? 0;
    const at = Date.now();
    if (at - last >= 10 * MIN) {
      this._stateErrorLogged.set(signature, at);
      if (this._stateErrorLogged.size > 200) this._stateErrorLogged.delete(this._stateErrorLogged.keys().next().value);
      try {
        console.error(JSON.stringify({ event: "fleet.state_degraded", part, key: key ? clampText(String(key), 160) : null, error: name, message,
          stack: clampText(redactSecrets(String(error?.stack ?? "")), 1500) }));
      } catch { /* logging never blocks */ }
    }
    return { part, ...(key ? { key: clampText(String(key), 160) } : {}), error: name };
  }

    buildWatchdogSummary(snapshot) {
      const rows = Array.isArray(snapshot?.threads) ? snapshot.threads : [];
      const tracked = rows.filter((r) => r?.watchdog);
      const overdueItems = tracked
        .filter((r) => r.watchdog.overdue)
        .sort((a, b) => (b.watchdog.silentMinutes ?? 0) - (a.watchdog.silentMinutes ?? 0))
        .slice(0, 25)
        .map((r) => ({
          threadKey: r.key,
          title: r.title ?? r.key,
          project: r.project ?? null,
          status: r.watchdog.status,
          phase: r.watchdog.phase,
          expectedMinutes: r.watchdog.expectedMinutes,
          silentMinutes: r.watchdog.silentMinutes,
          overdueMinutes: r.watchdog.overdueMinutes,
          checkInDueAt: r.watchdog.checkInDueAt,
          diagnosis: r.watchdog.diagnosis ?? null
        }));
      return {
        checkedAt: snapshot?.at ?? new Date(this.now()).toISOString(),
        trackedCount: tracked.length,
        overdueCount: tracked.filter((r) => r.watchdog.overdue).length,
        stuckCount: tracked.filter((r) => r.watchdog.severelyStuck).length,
        items: overdueItems
      };
    }

  ownerDecisionProject(question, thread, organization) {
    const project = resolveCanonicalCardProject(question, {
      organizationProjects: organization.projects, thread,
      projectAliases: organization.projectAliases,
      orgOverride: organization.threadAssignments?.[question.threadKey]
    });
    return organization.projects.find((p) => p.name === project) ?? null;
  }

  enrichQuestionView(questionView, rows, blockingResolver, { organizationProjects = null } = {}) {
    const key = questionView?.threadKey ?? null;
    const row = key ? rows.get(key) ?? null : null;
    const thread = key ? (this.lastThreads.get(key) ?? this.knownThreads.get(key) ?? null) : null;
    const rawOverride = key ? this.store?.threadAssignment?.(key) ?? null : null;
    const projectAliases = this.store?.projectAliases?.() ?? null;
    const orgOverride = (rawOverride || projectAliases) ? { ...(rawOverride ?? {}), projectAliases } : null;
    const orgProjects = Array.isArray(organizationProjects)
      ? organizationProjects
      : (Array.isArray(this.store?.organization?.()?.projects) ? this.store.organization().projects : []);
    const project = resolveCanonicalCardProject(
      {
        ...questionView,
        project: questionView?.project ?? null,
        repo: questionView?.repo ?? row?.repo ?? thread?.repo ?? null,
        workspace: questionView?.workspace ?? row?.workspace ?? thread?.workspace ?? null
      },
      { organizationProjects: orgProjects, thread: thread ?? row, projectAliases, orgOverride }
    );
    const actorLabel = deriveActorLabel(row, thread);
    const subchannel = deriveSubchannel(row, thread, project);
    const impact = computeBlockingImpact({
      threadKey: key,
      prRef: questionView?.prRef ?? row?.pr?.ref ?? null,
      branch: row?.branch ?? thread?.branch ?? null,
      rowsByKey: rows,
      blockingResolver
    });
    const labels = deriveBoardLabels({
      row,
      thread,
      question: questionView,
      prRef: questionView?.prRef ?? null,
      ciState: row?.pr?.ci?.state ?? null,
      subchannel,
      blockingCount: impact.blockingCount
    });
    return {
      ...questionView,
      project,
      actorLabel,
      subchannel,
      labels,
      blockingCount: impact.blockingCount,
      blockingSummary: impact.blockingSummary
    };
  }

  buildActivityEvents({ open = [], actions = [], rows = new Map(), fixes = [] } = {}) {
    const events = [];
    const inferMeta = (threadKey) => {
      const row = threadKey ? (rows.get(threadKey) ?? this.knownRows.get(threadKey) ?? null) : null;
      const thread = threadKey ? (this.lastThreads.get(threadKey) ?? this.knownThreads.get(threadKey) ?? null) : null;
      const project = deriveCardProject({ repo: row?.repo ?? thread?.repo ?? null, workspace: row?.workspace ?? thread?.workspace ?? null }, thread ?? row);
      const subchannel = deriveSubchannel(row, thread, project);
      const actor = deriveActorLabel(row, thread);
      return { row, thread, project, subchannel, actor };
    };

    for (const act of actions.slice(0, 20)) {
      if (!act?.id) continue;
      const { row, project, subchannel, actor } = inferMeta(act.threadKey ?? null);
      const prRef = act.prRef ?? row?.pr?.ref ?? null;
      events.push({
        id: `act:${act.id}`,
        kind: act.kind ?? "action",
        actor: actor || (act.by === "owner" ? "Owner" : (act.by && act.by !== "supervisor" ? act.by : "Supervisor")),
        ...(act.via ? { via: act.via } : {}),
        project,
        subchannel,
        title: clampText(redactSecrets(act.playbook ? `${act.kind ?? "action"} · ${act.playbook}` : (act.kind ?? "Supervisor action")), 90),
        detail: clampText(redactSecrets(act.reason || act.detail || act.message || act.status || "Updated"), 180),
        threadKey: act.threadKey ?? null,
        taskId: act.taskId ?? null,
        prRef,
        labels: deriveBoardLabels({ row, prRef, ciState: row?.pr?.ci?.state ?? null, subchannel }),
        at: act.at ?? null
      });
    }

    for (const q of open.slice(0, 12)) {
      const { row, project, subchannel, actor } = inferMeta(q.threadKey ?? null);
      const prRef = q.prRef ?? row?.pr?.ref ?? null;
      events.push({
        id: `q:${q.id}`,
        kind: "held_question",
        actor: actor || "Coding agent",
        project,
        subchannel,
        title: clampText(redactSecrets(q.title || "Needs decision"), 90),
        detail: clampText(redactSecrets(q.body || q.askContext || "Held for owner input"), 180),
        threadKey: q.threadKey ?? null,
        taskId: null,
        prRef,
        labels: deriveBoardLabels({ row, question: q, prRef, subchannel }),
        at: q.agentAskedAt ?? q.updatedAt ?? q.createdAt ?? null
      });
    }

    for (const fix of (fixes ?? []).slice(0, 8)) {
      if (!fix?.id) continue;
      events.push({
        id: `fix:${fix.id}`,
        kind: `fix_${fix.state ?? "queued"}`,
        actor: "Self-fix worker",
        project: "openAGI",
        subchannel: "openagi/self-fix",
        title: clampText(redactSecrets(fix.area ? `Self-fix · ${fix.area}` : "Self-fix"), 90),
        detail: clampText(redactSecrets(fix.summary || fix.reason || fix.state || "Running"), 180),
        threadKey: fix.threadKey ?? null,
        taskId: null,
        prRef: fix.prRef ?? null,
        labels: fix.state ? [`state=${String(fix.state).toLowerCase()}`] : [],
        at: fix.updatedAt ?? fix.createdAt ?? null
      });
    }

    const taskStore = this.runtime?.tasks;
    if (taskStore) {
      for (const unblocked of (taskStore.recentUnblocks ?? []).slice(-6)) {
        const t = unblocked?.task;
        if (!t?.id) continue;
        events.push({
          id: `unblock:${t.id}:${unblocked.at ?? ""}`,
          kind: "task_unblocked",
          actor: t.sourceMeta?.actor || "Task graph",
          project: t.sourceMeta?.project || "general",
          subchannel: t.sourceMeta?.subchannel || null,
          title: clampText(`Unblocked: ${t.title}`, 90),
          detail: "All prerequisite tasks completed; moved to pending.",
          threadKey: t.sourceMeta?.threadKey ?? null,
          taskId: t.id,
          prRef: null,
          labels: Array.isArray(t.tags) ? t.tags.filter((tag) => tag.includes("=")).slice(0, 4) : [],
          at: unblocked.at ?? t.updatedAt ?? null
        });
      }
      const recentTasks = [...(taskStore.tasks?.values?.() ?? [])]
        .filter((t) => t?.sourceMeta?.agentLease?.claimedAt || t?.sourceMeta?.threadKey)
        .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
        .slice(0, 8);
      for (const t of recentTasks) {
        const tKey = t.sourceMeta?.threadKey ?? null;
        const meta = inferMeta(tKey);
        const leasedAt = t.sourceMeta?.agentLease?.claimedAt ?? null;
        events.push({
          id: `task:${t.id}:${t.status}`,
          kind: t.status === "completed" ? "task_completed" : (leasedAt ? "task_claimed" : "task_linked"),
          actor: t.sourceMeta?.actor || meta.actor || "Agent",
          project: t.sourceMeta?.project || meta.project || "general",
          subchannel: t.sourceMeta?.subchannel || meta.subchannel || null,
          title: clampText(`${t.status === "completed" ? "Done" : (leasedAt ? "Claimed" : "Task")}: ${t.title}`, 90),
          detail: t.sourceMeta?.blockedReason || (leasedAt ? "Active agent lease attached to coding thread." : "Linked to coding session."),
          threadKey: tKey,
          taskId: t.id,
          prRef: meta.row?.pr?.ref ?? null,
          labels: Array.isArray(t.tags) ? t.tags.filter((tag) => tag.includes("=")).slice(0, 4) : [],
          at: t.completedAt ?? leasedAt ?? t.updatedAt ?? t.createdAt ?? null
        });
      }
    }

    const deduped = [];
    const seen = new Set();
    for (const ev of events.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")))) {
      if (seen.has(ev.id)) continue;
      seen.add(ev.id);
      deduped.push(ev);
      if (deduped.length >= 30) break;
    }
    return deduped;
  }

  // The last scan's rows brought up to now. Watching follows the questions
  // open now: one answered or dismissed since the scan takes its row out of
  // "Waiting on you" at once (codex:01a13388 sat there 3 minutes after its
  // only question was dismissed, until the next scan), and a new one puts
  // it in. Each row also says whether the owner muted it, and what opens it.
  liveSnapshot(snapshot, open, { nextTickAt = null, onRowError = null } = {}) {
    if (!Array.isArray(snapshot?.threads)) return snapshot;
    const askedAt = askTimes(open);
    const closedAt = this.store.closedAtByThread();
    const byWatch = Object.fromEntries(WATCH_GROUPS.map((group) => [group, 0]));
    const fallbackNextTick = nextTickAt ?? (this.config?.enabled
      ? new Date((Number.isFinite(Date.parse(this.lastTickAt ?? snapshot?.at ?? "")) ? Date.parse(this.lastTickAt ?? snapshot.at) : this.now()) + this.scanIntervalMs).toISOString()
      : null);
    const liveRow = (row) => {
      if (!row?.key) return row;
      const muted = this.store.mutedUntil(row.key);
      const watch = liveWatch(row.watch ?? null, { state: row.state, askedAt: askedAt.get(row.key) ?? null, closedAt: closedAt.get(row.key) ?? null, muted });
      if (watch) byWatch[watch.group] = (byWatch[watch.group] ?? 0) + 1;
      // A snapshot saved before rows carried openChat: this process's read.
      const openChat = row.openChat !== undefined ? row.openChat : openChatFor(this.lastThreads.get(row.key));
      const preview = this.lastItems.get(row.key)?.pushPreview;
      const thread = this.lastThreads.get(row.key) ?? this.knownThreads.get(row.key);
      const pending = this.store.openQuestions().some((q) => q.threadKey === row.key || (q.threadKeys ?? []).includes(row.key));
      const canPush = preview?.action === "nudge" && preview.message && !muted && !pending
        && !this.ownerAnswerThreads(Infinity).has(row.key) && !repeatsLastSend(thread ?? row, this.store.ledgerFor(row.key), preview.messageHash);
      const actorLabel = row.actorLabel ?? deriveActorLabel(row, thread);
      const rawOverride = this.store?.threadAssignment?.(row.key) ?? null;
      const projectAliases = this.store?.projectAliases?.() ?? null;
      const orgOverride = (rawOverride || projectAliases) ? { ...(rawOverride ?? {}), projectAliases } : null;
      const project = deriveCardProject(
        { repo: row.repo ?? thread?.repo ?? null, workspace: row.workspace ?? thread?.workspace ?? null, project: row.project ?? null, cwd: row.cwd ?? null },
        thread ?? row,
        orgOverride
      );
      const subchannel = (orgOverride?.theme ? null : row.subchannel) ?? deriveSubchannel(row, thread, project, orgOverride);
      const labels = Array.isArray(row.labels) && row.labels.length > 0
        ? row.labels
        : deriveBoardLabels({ row: { ...row, watch }, thread, prRef: row.pr?.ref ?? null, ciState: row.pr?.ci?.state ?? null, subchannel });
      const activeQuietWatch = !muted && (row.live || row.agentStatus === "running" || ["working", "waiting", "push", "you"].includes(watch?.group) || row.pr?.state === "OPEN");
      const linkedTask = this.linkedTaskForThread(row.key);
      const freshWatchdog = thread
        ? estimateExpectedCheckIn(thread, {
            classified: this.lastItems.get(row.key)?.classified ?? { state: row.state },
            pr: this.lastItems.get(row.key)?.pr ?? row.pr ?? null,
            task: linkedTask,
            now: this.now(),
            limits: this.config.limits
          })
        : (row.watchdog ?? null);
      const diagnosis = row.watchdog?.diagnosis ?? (thread ? diagnoseAgentBlocker(thread, { pr: row.pr ?? null, now: this.now(), limits: this.config.limits }) : null);
      const watchdog = freshWatchdog
        ? { ...freshWatchdog, ...(diagnosis ? { diagnosis: { kind: diagnosis.kind, label: diagnosis.snagLabel, resolution: diagnosis.resolution } } : {}) }
        : null;
      const nextCheckAt = activeQuietWatch
        ? (watchdog?.checkInDueAt && Date.parse(watchdog.checkInDueAt) < Date.parse(fallbackNextTick ?? "")
            ? watchdog.checkInDueAt
            : fallbackNextTick)
        : null;
      return { ...row, lastAgentText: redactSecrets(row.lastAgentText), watch, muted, openChat: openChat ?? null,
        project, actorLabel, subchannel, labels, nextCheckAt, ...(watchdog ? { watchdog } : {}),
        pushPreview: canPush ? { action: "nudge", playbook: preview.playbook, reason: preview.reason, message: preview.message } : null, pushing: this.pushing.has(row.key) };
    };
    // A row that cannot be enriched stays as the scan saved it.
    const threads = snapshot.threads.map((row) => {
      try { return liveRow(row); } catch (error) { if (!onRowError) throw error; onRowError(row, error); return row; }
    });
    return { ...snapshot, threads, counts: { ...(snapshot.counts ?? {}), byWatch, needsYou: open.filter((question) => needsOwnerDecision(question)).length } };
  }

  // One open question as the cards show it: when the agent asked (else when
  // the supervisor first put it to the owner), in which chat (label and the
  // link that opens it), whether it is answered here or only in the agent's
  // app, and whether it is a risky ask whose full text comes before any
  // button. A group names each of its chats.
  questionView(question, rows) {
    const chatOf = (key) => {
      const thread = this.lastThreads.get(key) ?? this.knownThreads.get(key);
      const fromThread = (thread ? openChatFor(thread) : rows.get(key)?.openChat) ?? null;
      if (fromThread) return fromThread;
      const parsed = parsePaseoThreadKey(key);
      if (parsed) {
        const snapTitle = question.contextSnapshot?.threadTitle;
        return {
          app: "paseo",
          url: null,
          label: `${snapTitle || "Paseo chat"} (Paseo)`,
          serverId: parsed.serverId,
          agentId: parsed.agentId,
          note: "Open this existing chat on its Paseo host."
        };
      }
      return null;
    };
    const openChat = question.openChat ?? (question.threadKey ? chatOf(question.threadKey) : null);
    const chats = (question.threadKeys ?? []).map((key) => ({ threadKey: key, ...(chatOf(key) ?? { app: null, url: null, label: key, note: null }) }));
    const options = question.options ?? [];
    const isPaseoThread = Boolean(parsePaseoThreadKey(question.threadKey));
    const isCodingThread = String(question.threadKey ?? "").startsWith("coding:");
    const isInlineAppCard = question.kind === "agent-card"
      && (
        openChat?.app === "paseo" || question.meta?.app === "paseo" || isPaseoThread
        || openChat?.app === "workbench" || question.meta?.app === "workbench" || String(question.threadKey ?? "").startsWith("workbench:")
        || openChat?.app === "coding" || question.meta?.app === "coding" || isCodingThread
      );
    const inApp = question.kind === "native-command-handoff" || (question.kind === "agent-card" && !isInlineAppCard)
      || (!isPaseoThread && !isCodingThread && !options.some((option) => !APP_ONLY_OPTIONS.has(option)));
    const prRef = question.prRef ?? null;
    const prUrl = question.prUrl
      ?? (prRef ? this.lastPrs.get(prRef)?.url : null)
      ?? question.contextSnapshot?.pr?.url
      ?? (question.threadKey ? rows.get(question.threadKey)?.pr?.url : null)
      ?? prUrlForRef(prRef);
    return {
      ...question,
      ...(prUrl ? { prUrl } : {}),
      askedAt: question.agentAskedAt ?? question.createdAt ?? null,
      chatLabel: openChat?.label ?? (chats.length ? `${chats[0].label}${chats.length > 1 ? ` +${chats.length - 1} more` : ""}` : null),
      answerIn: inApp ? "agent app" : "here",
      openChat,
      ...(chats.length ? { chats } : {}),
      risky: riskyQuestion(question),
      ...buildOwnerDecision(question, { kind: question.kind }),
      // Takes the owner's own words (POST questions/:id { reply }).
      canReply: canReplyTo(question) || (isPaseoThread && ["agent-card", "prompt"].includes(question.kind))
    };
  }

  setMode(mode, { syncAutoApprove = true } = {}) {
    if (!MODES.includes(mode)) return null;
    const saved = this.store.setMode(mode);
    if (mode === "auto" && syncAutoApprove !== false) {
      const currentPrefs = this.store.preferences();
      if (currentPrefs.autoApprove === false) {
        this.store.savePreferences(applyPreferencePatch(currentPrefs, { autoApprove: true }, { now: this.now() }));
      }
    }
    if (mode !== "propose") {
      for (const action of this.store.actions(this.config.limits.maxActionsKept)) {
        if (action.status === "proposed") this.store.updateAction(action.id, { status: "stale", detail: "mode changed" });
      }
    }
    if (mode === "observe") this.selfFixHub.stop("all").catch(() => {});
    this.emitFleet("mode-changed");
    return saved;
  }

  recordOwnerActivity(at = this.now()) {
    try { this.store.recordOwnerAck(at); } catch { /* best-effort */ }
    try { this.runtime?.hubProactiveGuard?.noteOwnerActivity?.(at); } catch { /* best-effort */ }
  }

  _dismissPaseoAgentCard(question) {
    const isPaseoCard = question?.kind === "agent-card"
      && Boolean(question?.threadKey)
      && (question.meta?.app === "paseo" || question.cardApp === "paseo" || String(question.threadKey).startsWith("paseo:"));
    if (!isPaseoCard) return null;
    return this.deliverToAsker(question, "dismiss", "dismiss", { ownerChoice: "dismiss" }).catch(() => null);
  }

  dismissQuestion(id, { skipPaseoNotify = false } = {}) {
    const question = this.store.question(id);
    if (!question || question.status !== "open") return null;
    try {
      this.activeWork?.recordOwnerAck?.({ threadKey: question.threadKey ?? null, prRef: question.prRef ?? null });
    } catch { /* non-fatal */ }
    if (question.kind === "suggestion") {
      this.respondSuggestion(question.meta?.suggestionId, "Not now").catch(() => {});
      this.recordOwnerActivity();
      this.emitFleet("question-dismissed");
      return this.store.question(id);
    }
    // A storage ask comes back every tick, and a dismissal holds while it is
    // asked: one dismiss would mute it for good. It counts as Later (24 h).
    if (question.kind === "storage" && (question.options ?? []).includes("Later")) {
      this.resolveOutreach(question, "Later", "acted");
      const closed = this.store.answerQuestion(id, "Later");
      this.recordOwnerActivity();
      this.emitFleet("question-dismissed");
      return closed;
    }
    if (!skipPaseoNotify) {
      this._dismissPaseoAgentCard(question);
    }
    this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "dismiss", question, answer: "dismiss", now: this.now() }));
    if (["completed", "session-error"].includes(question.kind) && question.threadKey) {
      this.store.markCompletionReviewed(
        question.threadKey,
        question.contextSnapshot?.lastAgentAt ?? question.lastAskedAt ?? question.createdAt ?? this.now()
      );
    }
    // A notice that waits on no one: the next one in its scope (this chat's
    // next finished turn, the next send-failure report) does not come back
    // for a day. Decisions are never held (see the scan).
    const holdScope = noticeHoldScope(question);
    if (holdScope && !needsOwnerDecision(question)) this.store.holdNotices(holdScope);
    this.applyOverride(question, "dismiss");
    this.resolveOutreach(question, "dismiss", "dismissed");
    const dismissed = this.store.dismissQuestion(id);
    this.recordOwnerActivity();
    this.emitFleet("question-dismissed");
    return dismissed;
  }

  // The owner's Later: the question stays open (same id, outreach copy and
  // push record) and leaves every list, count and push until the snooze
  // ends; then it simply comes back, with no new push. value: none for the
  // default, or an ISO time or hours (snoozeUntilFor). Dismiss stays apart.
  snoozeQuestion(id, value = null) {
    const question = this.store.question(id);
    if (!question || question.status !== "open") return null;
    try {
      this.activeWork?.recordOwnerAck?.({ threadKey: question.threadKey ?? null, prRef: question.prRef ?? null });
    } catch { /* non-fatal */ }
    const snoozed = this.store.snoozeQuestion(id, snoozeUntilFor(value, this.now()));
    if (!snoozed) return null;
    // Its outreach copy leaves the Mac and the glasses; wakeSnoozed (or the
    // next notify of the same ask) puts the same copy back, so no new ping.
    this.resolveOutreach(snoozed, "resolved", "dismissed");
    this._snoozeWoken?.delete(id);
    // A Later still counts as a deferral for the dismissal streak, as it
    // did when it dismissed.
    this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "defer", question, answer: "later", now: this.now() }));
    this.recordOwnerActivity();
    this.emitFleet("question-snoozed");
    return snoozed;
  }

  // A snooze that ended puts its question's outreach copy back (same id), on
  // a read like closeExpired. Each once per process; a second call after a
  // restart is a no-op on a copy already back.
  wakeSnoozed(openQuestions = this.store.openQuestions(), now = this.now()) {
    this._snoozeWoken ??= new Set();
    let prefs = null;
    for (const question of openQuestions) {
      if (this.questionDirective(question) || !question.snoozedUntil || !question.outreachId || isQuestionSnoozed(question, now) || this._snoozeWoken.has(question.id)) continue;
      this._snoozeWoken.add(question.id);
      // A quiet cadence keeps its copy down; leaving the cadence puts it back.
      prefs ??= this.store.preferences();
      if (isSuppressedByQuietCadence(question, prefs)) continue;
      this.reopenOutreach(question);
    }
  }

  // The owner's feedback and the self-fix requests it leads to: stored here,
  // where the runner will work them (voice tools and /fleet/api call these).
  recordFeedback(input) { return this.store.recordFeedback(input); }
  feedback(options) { return this.store.feedback(options); }
  get selfFixHub() {
    this._selfFixHub ??= new SelfFixHub({ store: this.store, runtime: this.runtime, config: this.config });
    return this._selfFixHub;
  }
  queueFix(input) { return this.selfFixHub.queue(input); }
  fixes(options) { return this.store.fixes(options); }
  reviseFix(id, instructions) { return this.selfFixHub.revise(id, instructions); }
  stopFix(id) { return this.selfFixHub.stop(id); }

  suggestions() { return this.store.suggestions(); }

  get suggestionManager() {
    this._suggestionManager ??= new SuggestionManager({ store: this.store, config: this.config,
      queueFix: (input) => this.queueFix(input), now: () => this.now(), notify: (q, options) => this.notifier.notifyQuestion(q, options),
      respondSuggestion: (id, choice, options) => this.respondSuggestion(id, choice, options),
      // Behind an OPENAGI_FLEET_NODE main no coding node is reachable from here: ask instead.
      canAutoFix: () => Boolean(this.selfFixHub.nodeId && this.runtime?.nodeCapabilities?.dispatch),
      models: this.meteredDiagnoseModels(this.deps.diagnoseModels ?? createDiagnoseModels({ config: this.config, run: this.deps.runCommand, now: () => this.now() })) });
    return this._suggestionManager;
  }

  // The diagnosis models (explain, duplicate) as Supervisor model spend:
  // every request metered, a failed one too; none while OpenAGI's budget
  // is spent (the request is refused before it goes out).
  meteredDiagnoseModels(models) {
    const labels = { explain: "gpt-6.1-sol", duplicate: "gpt-6-luna" };
    const wrap = (name, fn) => (typeof fn !== "function" ? fn : async (...args) => {
      const stage = `diagnose:${name}`;
      if (this.modelBudgetPause()) {
        this.usage.model(stage, { skipped: "budget" });
        throw new Error("OpenAGI's model budget is spent; diagnosis waits until it resets.");
      }
      let ok = false;
      try {
        const result = await fn(...args);
        ok = true;
        return result;
      } finally {
        this.usage.model(stage, { calls: 1, items: 1, ok, model: labels[name] ?? null });
      }
    });
    return { ...models, explain: wrap("explain", models?.explain), duplicate: wrap("duplicate", models?.duplicate) };
  }

  async respondSuggestion(id, choice, options) {
    const questions = this.store.openQuestions().filter((q) => q.kind === "suggestion" && q.meta?.suggestionId === id);
    const result = await this.suggestionManager.respond(id, choice, options);
    if (result && !result.nonResolving) for (const q of questions) this.resolveOutreach(q, choice, "acted");
    return result;
  }

  diagnose(options = {}) {
    return runDiagnosis({ store: this.store, dataDir: this.dataDir, now: this.now(), storageConfig: this.config.storage, runtime: this.config.selfFix?.runtimeImprovements ? this.runtime : null,
      state: { ...this.store.state, lastError: this.lastError, lastReview: this.lastReview }, options, models: this.suggestionManager });
  }

  async diagnoseTick() {
    const now = this.now();
    const due = diagnoseDue(this.store.state.diagnosis, now, this.config.limits.quietHours);
    if (due.hourly) {
      const report = await this.diagnose({ cheap: true });
      this.store.saveDiagnosis({ hourlyAt: new Date(now).toISOString(), cheap: report });
      this.store.rotateActions();
    }
    // The daily pass calls models: while OpenAGI's budget is spent it is not
    // marked done, so it runs once the budget resets.
    if (due.daily && this.modelBudgetPause()) {
      this.usage.model("diagnose:explain", { skipped: "budget" });
      if (due.hourly && this.forceMode !== "observe") await this.suggestionManager.refresh();
    } else if (due.daily) {
      // Mark before the call: model outages never turn into a call every tick.
      this.store.saveDiagnosis({ dailyDay: localDay(now) });
      const report = await this.diagnose({ window: "7d", completeDay: true });
      this.store.saveDiagnosis({ full: report });
      if (this.forceMode !== "observe") await this.suggestionManager.publish(report.suggestions);
    } else if (due.hourly && this.forceMode !== "observe") await this.suggestionManager.refresh();
  }

  // The owner reopens a question the review closed (a wrong call): same
  // record, and its outreach copy comes back. Pinned, so the review keeps
  // it until its ask changes.
  reopenReviewed(id) {
    const question = this.store.reopenReviewed(id);
    if (!question) return null;
    this.reopenOutreach(question);
    this.store.recordAction({
      kind: "review", playbook: "review", threadKey: question.threadKey ?? null, questionId: id, status: "done",
      reason: clampText(`owner reopened: ${question.title}`, 300)
    });
    this.emitFleet("question-reopened");
    return question;
  }

  // The outreach copy (Mac overlay, G2) must not keep asking after the
  // question closed on /fleet or by itself.
  resolveOutreach(question, decision, status) {
    if (!question?.outreachId) return;
    try { this.runtime?.outreach?.resolve?.(question.outreachId, decision, { status }); } catch { /* best-effort */ }
  }

  // Switches a Paseo session off an unavailable model ID to a selectable
  // working model in the same provider catalog (or hands off cross-provider
  // when the entire provider family is down on the proxy).
  async switchUnavailablePaseoModel(threadKey, failedModel = null) {
    if (!String(threadKey ?? "").startsWith("paseo:")) {
      return { ok: false, detail: "Only Paseo sessions support automatic model switching." };
    }
    return this.recoverUnavailableModelSession(threadKey, failedModel);
  }

  // The proxy and local ChatGPT login are independent. Only a fresh native
  // rejection, with an unambiguous assignment, can move a local writer.
  async preparePlanRecovery(thread) {
    const key = thread.key;
    const id = thread.id;
    const held = { ok: false, detail: "Recovery held. Verify the original assignment, pending work and the local ChatGPT login." };
    const env = this.deps?.env ?? process.env;
    if (env.OPENAGI_DIRECT_CODEX_CHATGPT_ONLY !== "1" || this.mode !== "auto"
      || !id || key !== `coding:${id}` || thread.kind !== "coding" || thread.agentStatus !== "error"
      || thread.meta?.provider !== "claude" || thread.error?.kind !== "provider-auth"
      || !Number.isSafeInteger(thread.error.rejectedSeq)
      || thread.archived || thread.excluded || thread.watchOnly || thread.meta.watchOnly
      || thread.meta.parentAgentId || thread.meta.isSubagent || thread.meta.blockedOnOwner) return held;
    const store = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.();
    const router = this.runtime?.codingWriteRouter ?? this.runtime?.getCodingWriteRouter?.();
    const queue = this.runtime?.codingChatQueue ?? this.runtime?.getCodingChatQueue?.();
    const runner = this.runtime?.codingDirectRunner ?? this.runtime?.getCodingDirectRunner?.();
    if (!store || !router?.preflight || !router.leaseManager?.get || !queue?.list
      || !runner?.approvalStore?.list || !runner.status) return held;
    const chat = store.getChat(id);
    if (!chat || chat.executionState !== "direct_owned" || chat.executionBinding?.runner !== "direct"
      || (chat.executionBinding.hostNodeId ?? chat.hostNodeId) !== "local"
      || chat.provider !== "claude" || chat.executionBinding.provider !== "claude"
      || chat.archivedAt || !["idle","error"].includes(chat.status)
      || chat.lastSeq !== thread.error.rejectedSeq) return held;
    const auth = await (this.deps.verifyCodexCliStatus ?? verifyCodexCliStatus)({ env });
    if (!auth?.available || !auth.signedIn) return { ok: false, detail: "ChatGPT sign-in is unavailable on the writer host." };
    await router.preflight(chat);
    const current = store.getChat(id);
    if (!current || current.lastSeq !== chat.lastSeq || current.updatedAt !== chat.updatedAt
      || current.workspaceId !== chat.workspaceId || current.provider !== chat.provider
      || current.status !== chat.status || current.archivedAt || this.mode !== "auto"
      || this.pushing.has(key) || this.ownerAnswerThreads(this.now()).has(key)
      || JSON.stringify(current.executionBinding) !== JSON.stringify(chat.executionBinding)
      || router.leaseManager.get(id) || runner.approvalStore.list({ chatId: id, status: "pending" }).length
      || this.store.mutedUntil(key) || this.store.openQuestions().some(q => q.threadKey === key || q.threadKeys?.includes(key))) return held;
    const [request, event] = store.readEvents(id, { limit: 2 }).events;
    if (request?.role !== "user" || request.type !== "message" || !request.sourceEventKey?.endsWith(":user")
      || event?.sourceEventKey !== request.sourceEventKey.replace(/:user$/, ":auth-rejected")
      || event?.seq !== chat.lastSeq || event.type !== "error" || event.executedBy !== "openagi:direct-auth"
      || event.text !== thread.error.text || event.ts !== thread.error.at
      || !(Math.abs(this.now() - Date.parse(event.ts)) < AUTO_FAILOVER_MAX_AGE_MS)) return held;
    const goals = this.activeWork.state.items.filter(g => g.owner?.threadKey === key && !g.outcomeVerified && g.state !== "done");
    const goal = goals[0];
    const contract = this.goalContracts.get(key);
    if (goals.length !== 1 || goal.state !== "active" || goal.archivedAt || goal.permittedNudges !== "resume_owner"
      || !goalAcceptsAutoContinuation(goal, this.now()) || isTrivialFollowup(goal.goal)
      || contract?.threadKey !== key || contract.status !== "active" || !contract.autoContinue
      || contract.missingOwnerGoal || contract.ownerHistoryUnverified || contract.ownerStoppedContinuation || contract.reportOnly
      || contract.checkpoint !== "finish_in_scope" || contract.continuationCount > 0
      || goal.goal.length > 4000 || goalDigestForText(goal.goal) !== goalDigestForText(contract.rawGoal || contract.goal)
      || isTrivialFollowup(thread.lastUserText) || goalDigestForText(thread.lastUserText) !== goalDigestForText(goal.goal)
      || request.text.trim() !== goal.goal.trim()
      || checkHardRedLine({ body: goal.goal }).blocked) return held;
    const result = await this.switchPaseoProvider(key, { preferredProviders: ["codex"] });
    if (!result.ok || result.status !== "prepared") return held;
    return { ...result, failedProvider: "claude", failedModel: chat.model, sameProvider: false,
      resumeScope: `${SUPERVISOR_PREFIX} The previous provider rejected the turn. Check existing results and later owner corrections first. Continue only unfinished work on this assignment: ${redactSecrets(goal.goal)}\nPreserve stops, permission and review gates. Do not repeat external actions or publish. Verify the result on the requested target.${contract.localOnly ? " Keep all changes local." : ""}${contract.skipTests ? " Do not run tests." : ""}` };
  }

  // Proxy-aware recovery for unavailable models on BOTH `coding:*` (in-place
  // same-chatId model switch or cross-provider failover) AND `paseo:*`
  // (live same-provider model switch or clean cross-provider handoff).
  async recoverUnavailableModelSession(threadKey, failedModel = null, { thread = null, forceCrossProvider = false } = {}) {
    const held = this.ownerDirective({ ...thread, threadKey }, "act");
    if (held) return { ok: false, status: "blocked", detail: directiveReason(held.kind) };
    const keyStr = String(threadKey ?? "").trim();
    if (keyStr.startsWith("coding:") && (this.deps?.env ?? process.env).OPENAGI_DIRECT_CODEX_CHATGPT_ONLY === "1") {
      return { ok: false, detail: "Automatic proxy failover is disabled for ChatGPT-only coding." };
    }
    const proxyHealth = await probeProxyAvailableProviders({
      env: this.deps?.env ?? process.env,
      fetchImpl: this.deps?.fetchImpl ?? globalThis.fetch
    });

    if (keyStr.startsWith("coding:")) {
      const codingStore = this.deps?.codingStore ?? this.codingStore ?? this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
      if (!codingStore || typeof codingStore.getChat !== "function" || typeof codingStore.updateChat !== "function") {
        return { ok: false, detail: "Coding store is unavailable for automatic model recovery." };
      }
      const chatId = keyStr.slice("coding:".length).trim();
      const chat = chatId ? codingStore.getChat(chatId) : null;
      if (!chat) {
        return { ok: false, detail: "OpenAGI coding chat not found." };
      }
      const effectiveFailedModel = String(failedModel || chat.model || chat.executionBinding?.model || "").trim() || null;
      const rawFailedProvider = String(
        chat.provider
        ?? thread?.meta?.provider
        ?? inferProviderFamilyFromModel(effectiveFailedModel)
        ?? ""
      ).trim().toLowerCase();
      const failedProvider = rawFailedProvider.split("/")[0] || null;
      const picked = pickHealthyProviderAndModel({
        failedProvider,
        failedModel: effectiveFailedModel,
        proxyHealth,
        preferences: this.store?.preferences?.() ?? null,
        forceCrossProvider
      });
      if (!picked) {
        return { ok: false, detail: "No healthy fallback provider or model is currently available." };
      }
      if (picked.sameProvider) {
        codingStore.updateChat(chatId, {
          model: picked.model,
          status: "idle",
          executionBinding: {
            ...(chat.executionBinding ?? {}),
            model: picked.model
          },
          metadata: {
            ...(chat.metadata ?? {}),
            model: picked.model,
            lastStatus: "idle"
          }
        });
        if (typeof codingStore.appendEvent === "function") {
          await codingStore.appendEvent(chatId, {
            type: "failover_handoff",
            role: "system",
            text: `Auto-switched unavailable model ${effectiveFailedModel || "unknown"} to ${picked.model} on ${picked.provider}.`,
            executedBy: "openagi:auto-model-failover",
            sourceEventKey: `openagi:${chatId}:model-switch:${Date.now()}:${shortHash(`${effectiveFailedModel}|${picked.model}`)}`
          }, { dedupe: true });
        }
        return {
          ok: true,
          mode: "model-switch",
          provider: picked.provider,
          model: picked.model,
          failedProvider,
          failedModel: effectiveFailedModel,
          sameProvider: true
        };
      }
      const brief = typeof codingStore.readEvents === "function"
        ? buildRedactedHandoffBrief(codingStore, chatId)
        : "";
      if (typeof codingStore.appendEvent === "function") {
        await codingStore.appendEvent(chatId, {
          type: "failover_handoff",
          role: "system",
          text: `Auto-failed over in-place from ${failedProvider || "unknown"}/${effectiveFailedModel || "unknown"} to ${picked.provider}/${picked.model} because the previous provider/model was unavailable.`,
          executedBy: "openagi:auto-model-failover",
          sourceEventKey: `openagi:${chatId}:provider-failover:${Date.now()}:${shortHash(`${failedProvider}|${effectiveFailedModel}|${picked.provider}|${picked.model}`)}`
        }, { dedupe: true });
      }
      codingStore.updateChat(chatId, {
        executionState: "direct_owned",
        historyOnlyReason: null,
        provider: picked.provider,
        model: picked.model,
        status: "idle",
        executionBinding: {
          ...(chat.executionBinding ?? {}),
          kind: "direct_runner",
          mode: "direct_owned",
          runner: "direct",
          provider: picked.provider,
          model: picked.model,
          externalRef: chatId,
          nativeSessionId: null,
          resumeCommand: null
        },
        metadata: {
          ...(chat.metadata ?? {}),
          provider: picked.provider,
          model: picked.model,
          nativeSessionId: null,
          resumeCommand: null,
          lastStatus: "idle",
          failoverFromProvider: failedProvider || null,
          failoverFromModel: effectiveFailedModel || null
        }
      });
      return {
        ok: true,
        mode: "provider-failover",
        provider: picked.provider,
        model: picked.model,
        failedProvider,
        failedModel: effectiveFailedModel,
        sameProvider: false,
        brief
      };
    }

    if (!keyStr.startsWith("paseo:")) {
      return { ok: false, detail: "Only Paseo or OpenAGI coding sessions support automatic model recovery." };
    }

    let read = null;
    if (!forceCrossProvider) {
      try {
        read = await this.paseoSessionSettings(keyStr);
      } catch (err) {
        return { ok: false, detail: clampText(redactSecrets(String(err?.message ?? "Could not read Paseo session settings.")), 240) };
      }
      if (!read?.ok || !read.settings) {
        return { ok: false, detail: read?.detail || "Could not read Paseo session settings." };
      }
    } else {
      try {
        read = await this.paseoSessionSettings(keyStr);
      } catch {
        read = null;
      }
    }
    const sourceThread = thread ?? this.lastThreads.get(keyStr) ?? this.knownThreads.get(keyStr) ?? null;
    const effectiveFailed = String(failedModel || read?.settings?.current?.model || sourceThread?.meta?.model || "").trim();
    const rawProvider = String(
      read?.settings?.current?.provider
      ?? sourceThread?.meta?.provider
      ?? inferProviderFamilyFromModel(effectiveFailed)
      ?? ""
    ).trim().toLowerCase();
    const currentProvider = rawProvider.split("/")[0] || null;
    if (!forceCrossProvider && read?.settings) {
      const rawSupported = Array.isArray(read.settings.supported?.model) ? read.settings.supported.model : [];
      const filteredSupported = (proxyHealth.checked && (currentProvider === "claude" || currentProvider === "codex"))
        ? (() => {
            const liveSet = new Set((proxyHealth.providerModels?.[currentProvider] ?? []).map((m) => String(m).trim().toLowerCase()));
            return rawSupported.filter((item) => item && typeof item.id === "string" && liveSet.has(item.id.trim().toLowerCase()));
          })()
        : rawSupported;
      const targetModel = pickFallbackPaseoModel(filteredSupported, effectiveFailed, currentProvider);
      if (targetModel) {
        const currentModel = String(read.settings.current?.model ?? "").trim();
        if (currentModel.toLowerCase() !== targetModel.toLowerCase()) {
          let applied;
          try {
            applied = await this.updatePaseoSessionSettings(keyStr, {
              confirmed: true,
              targetFingerprint: read.settings.targetFingerprint,
              model: targetModel
            });
          } catch (err) {
            return { ok: false, detail: clampText(redactSecrets(String(err?.message ?? "Could not switch model in Paseo.")), 240) };
          }
          if (!applied?.ok) {
            return { ok: false, detail: applied?.detail || "Could not switch model in Paseo." };
          }
        }
        return {
          ok: true,
          mode: "model-switch",
          provider: currentProvider,
          model: targetModel,
          failedProvider: currentProvider,
          failedModel: effectiveFailed || null,
          sameProvider: true
        };
      }
    }

    // No live same-provider model exists (or cross-provider was explicitly requested):
    // hand off cleanly to a healthy alternate provider session.
    const picked = pickHealthyProviderAndModel({
      failedProvider: currentProvider,
      failedModel: effectiveFailed || null,
      proxyHealth,
      preferences: this.store?.preferences?.() ?? null,
      forceCrossProvider
    });
    if (picked && !picked.sameProvider && typeof this.startSession === "function") {
      const existingLink = this.store?.providerFailoverFor?.(keyStr) ?? null;
      if (existingLink?.newKey && existingLink.newKey !== keyStr) {
        return {
          ok: true,
          mode: "cross-provider-handoff",
          provider: existingLink.toProvider || picked.provider,
          model: existingLink.toModel || picked.model,
          failedProvider: currentProvider,
          failedModel: effectiveFailed || null,
          sameProvider: false,
          successorKey: existingLink.newKey,
          alreadyResumed: true
        };
      }
      const recentBits = [];
      if (sourceThread?.lastUserText) {
        recentBits.push(`Last user request: ${clampText(redactSecrets(String(sourceThread.lastUserText)), 600)}`);
      }
      if (sourceThread?.lastAgentText || sourceThread?.lastAgentFull) {
        recentBits.push(`Last assistant state: ${clampText(redactSecrets(stripAgentInternalMarkup(String(sourceThread.lastAgentText || sourceThread.lastAgentFull))), 800)}`);
      }
      const handoffPrompt = [
        `Continue work from ${sourceThread?.title ? `"${clampText(redactSecrets(sourceThread.title), 80)}"` : keyStr} (${keyStr}), which hit an unavailable model/provider error (${currentProvider || "unknown"}/${effectiveFailed || "unknown"}).`,
        ...recentBits,
        "Pick up where the previous session left off without redoing completed work."
      ].join("\n\n").slice(0, 3800);
      const handoffTitle = sourceThread?.title
        ? clampText(sourceThread.title, 96)
        : `Continue ${keyStr}`;
      try {
        const started = await this.startSession({
          fromThreadKey: keyStr,
          provider: picked.provider,
          model: picked.model,
          title: handoffTitle,
          prompt: handoffPrompt
        });
        const successorKey = started?.key ?? started?.threadKey ?? null;
        if (started?.ok && successorKey) {
          const nowMs = this.now();
          this.store.markCompletionReviewed?.(keyStr, nowMs);
          this.store.mute?.(keyStr, nowMs + 12 * 60 * MIN);
          this.store.recordProviderFailover?.(keyStr, {
            newKey: successorKey,
            failureSig: failoverSignature(sourceThread ?? { key: keyStr, error: { kind: "model-limit", text: effectiveFailed } }),
            fromProvider: currentProvider,
            fromModel: effectiveFailed || null,
            toProvider: picked.provider,
            toModel: picked.model,
            errorKind: sourceThread?.error?.kind ?? "model-limit"
          });
          if (this.activeWork && typeof this.activeWork.reassignSessionOwner === "function") {
            this.activeWork.reassignSessionOwner(keyStr, successorKey, {
              label: started.title || sourceThread?.title || null,
              note: `Switched from ${currentProvider || "unavailable"} to ${picked.provider}/${picked.model}`
            });
          }
          return {
            ok: true,
            mode: "cross-provider-handoff",
            provider: picked.provider,
            model: picked.model,
            failedProvider: currentProvider,
            failedModel: effectiveFailed || null,
            sameProvider: false,
            successorKey,
            alreadyResumed: true
          };
        }
      } catch (err) {
        return {
          ok: false,
          detail: clampText(redactSecrets(String(err?.message ?? "Cross-provider handoff failed.")), 240)
        };
      }
    }

    return { ok: false, detail: "No selectable fallback model is available on this Paseo provider." };
  }

  // An expired question's copy must not keep asking on the Mac or G2.
  closeExpired() {
    for (const question of this.store.takeExpired()) this.resolveOutreach(question, "expired", "dismissed");
  }

  reopenOutreach(question) {
    if (!question?.outreachId) return;
    try { this.runtime?.outreach?.reopen?.(question.outreachId); } catch { /* best-effort */ }
  }

  // startedAt: when the owner's request began (Date.now): an app send counts
  // its time from there, so a remote request ends inside the broker's 5 min.
  // deadlineAt: when a remote caller stops waiting, its queue time included.
  async resumeAll(question, message, settling = [], { restartApps = [], startedAt = Date.now(), deadlineAt = null } = {}) {
    const keys = question.threadKeys ?? (question.threadKey ? [question.threadKey] : []);
    const restarted = await this.restartHosts(keys, restartApps, deadlineAt);
    if (restarted) return restarted;
    let sent = 0;
    let blocked = 0;
    let late = 0;
    const deliveryState = await this.probeDelivery({ deadlineAt });
    // A Conductor session and the Codex thread it hosts are one app
    // conversation: one typed send covers every key that maps to it.
    const typedInto = new Map();
    for (const key of keys) {
      // Read the store each time: a background resume that failed meanwhile
      // took its key back out, so that thread is sent again.
      if (this.store.question(question.id)?.deliveredThreadKeys?.includes(key)) { sent += 1; continue; }
      const thread = this.lastThreads.get(key);
      const route = thread ? chooseRoute(thread, this.mode === "auto" ? "auto" : "propose", deliveryState) : null;
      if (!thread || !route) { blocked += 1; continue; }
      const uiKey = route === "computer-use" ? uiTargetFor(thread)?.targetKey ?? null : null;
      if (uiKey && typedInto.has(uiKey)) {
        if (typedInto.get(uiKey)) { sent += 1; this.store.markQuestionDelivered(question.id, key); } else blocked += 1;
        continue;
      }
      // Past the caller's deadline it reports failure: no member starts then
      // (a relay or background resume would still land, and a retry repeat it).
      if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt - DEADLINE_MARGIN_MS) { late += 1; continue; }
      const delivery = await this.executor.deliver({ thread, message, route, playbook: "owner-answer", spentMs: Date.now() - startedAt, deadlineAt });
      // A send that fell back to a background route says nothing about the app.
      if ((delivery.route ?? route) === "computer-use") this.noteUiResult(thread, delivery);
      if (uiKey) typedInto.set(uiKey, delivery.status === "sent");
      this.store.recordNudge(thread.key, { playbook: "owner-answer", route: delivery.route ?? route, status: delivery.status === "sent" ? "owner-answer" : delivery.status , ...certaintyOf(delivery) });
      if (delivery.status === "sent") {
        sent += 1;
        this.store.markQuestionDelivered(question.id, key);
        if (delivery.done) settling.push(delivery.done.then((reached) => (reached ? null : key)));
      }
      else blocked += 1;
    }
    return { status: blocked || late || !sent ? "blocked" : "sent", route: null, detail: `${sent} resume request${sent === 1 ? "" : "s"} accepted, ${blocked} not reachable${late ? `, ${late} not sent (out of time)` : ""}; open the thread and retry if needed` };
  }

  // When each nudge first waited on computer use (Auto only: the other modes
  // never send on their own). A thread its source could not show this tick
  // (the scan failed, or hit its cap) keeps its time; one that no longer
  // waits drops it, so the age is always that of a nudge still waiting.
  trackUiBlocked(decisions, { mode, delivery, threads, sourceErrors, started, config, deferred = new Set() }) {
    if (mode !== "auto" || delivery.ready !== false) { this.uiBlockedSince.clear(); this.store.setUiBlockedSince(this.uiBlockedSince); return; }
    const now = new Set(decisions.filter((decision) => decision?.uiBlocked).map((decision) => decision.threadKey));
    const seen = new Set(threads.map((thread) => thread.key));
    const hidden = (key) => {
      // infra:bb3 and infra:lb belong to their probes, not a thread source.
      const [kind, probe] = String(key).split(":");
      if (kind === "infra") return Boolean(sourceErrors[probe]);
      // Rotated out of a capped scan: not reassessed, so still waiting.
      if (deferred.has(key)) return true;
      const capped = threads.filter((thread) => thread.kind === kind && (kind !== "antigravity" || !thread.excluded)).length >= config.limits.maxThreads;
      return !seen.has(key) && (Boolean(sourceErrors[kind]) || capped);
    };
    for (const key of [...this.uiBlockedSince.keys()]) if (!now.has(key) && !hidden(key)) this.uiBlockedSince.delete(key);
    for (const key of now) if (!this.uiBlockedSince.has(key)) this.uiBlockedSince.set(key, started);
    this.store.setUiBlockedSince(this.uiBlockedSince);
  }

  // Owner answers kept while the Mac could not type. Each goes to its agent
  // once a route works, and only while the agent still asks that same thing
  // (this tick asked its dedupeKey): a stale "yes" must never land on a new
  // question. One the owner overtook in the thread is dropped quietly; one
  // older than a day, or whose thread is gone, goes back to the owner.
  async deliverQueuedAnswers({ byKey, started, cappedKinds, asked, decided, sourceUnknown, budget = Infinity, deferUi = false }) {
    // uiStalled: a computer-use send timed out or lost Open Computer Use;
    // the rest of the tick's typing waits (the send loop too).
    const contacted = { threads: new Set(), uiKeys: new Set(), sent: 0, uiStalled: false };
    let tries = 0;
    const queued = this.store.queuedAnswers();
    if (!queued.length) return contacted;
    const deliveryState = await this.probeDelivery();
    for (const question of queued) {
      const pending = question.pendingDelivery;
      const thread = byKey.get(question.threadKey);
      // A background send still settling decides this one.
      if (pending.sendingAt && started - Date.parse(pending.sendingAt) < QUEUED_SENDING_MS) continue;
      // A day without a way to type: back in front of the owner (unless the
      // same ask already is, or its thread is gone and nothing is left to answer).
      if (started - Date.parse(pending.since) > QUEUED_ANSWER_MS) {
        this.store.settleQueuedAnswer(question.id, "dropped");
        if (thread && !this.store.openQuestions().some((q) => q.dedupeKey === question.dedupeKey)) this.store.reopenQuestion(question.id, [], { answer: question.answer, asked: true });
        continue;
      }
      if (contacted.sent >= budget) continue;
      // Only the thread's own source matters here: a git or PR read that
      // failed says nothing about whether the agent can take the answer.
      if (sourceUnknown([question.threadKey])) continue;
      // A full scan leaves threads out; that is not proof this one is gone.
      if (!thread && cappedKinds.has(String(question.threadKey).split(":")[0])) continue;
      if (!thread) { this.store.settleQueuedAnswer(question.id, "dropped"); continue; }
      // Past the scan's thread cap this tick: nothing was decided for it.
      if (!decided.has(thread.key)) continue;
      const ownerSince = Date.parse(thread.lastUserAt ?? "") > Date.parse(question.answeredAt ?? "") && !String(thread.lastUserText ?? "").startsWith(SUPERVISOR_PREFIX);
      // An agent's own question must still stand. A "retry" after the owner
      // fixed a blocker is sent even though the blocker is no longer asked,
      // unless the agent has spoken since (it recovered, or asks something new).
      const agentSince = Date.parse(thread.lastAgentAt ?? "") > Date.parse(question.answeredAt ?? "");
      // The judge does not read a thread whose answer waits (judgeNudges),
      // so its ask is not asked again: it stands until the agent speaks.
      const judgeAsk = question.askedBy === "judge";
      const reconciledAsk = question.playbook === "portfolio-reconcile" || String(question.dedupeKey ?? "").startsWith("reconcile:");
      const goalGateAsk = Boolean(question.meta?.goalContractId) || String(question.dedupeKey ?? "").startsWith("goal-gate:");
      const stale = this.isStaleGoalGateQuestion(question, thread.key)
        || ((question.kind === "agent-ask" || question.kind === "agent-card") && !judgeAsk && !reconciledAsk && !goalGateAsk ? !asked.has(question.dedupeKey) : agentSince);
      if (ownerSince || stale) { this.store.settleQueuedAnswer(question.id, "superseded"); continue; }
      const route = chooseRoute(thread, this.mode === "auto" ? "auto" : "propose", deliveryState);
      if (!route) continue;
      // A risky answer waits for a direct owner route, never a relay or resume.
      if (pending.typedOnly && !DIRECT_OWNER_ROUTES.has(route)) continue;
      if ((contacted.uiStalled || deferUi) && route === "computer-use") continue;
      // Failed tries are bounded too, like the send loop's.
      if (tries >= budget * 2) continue;
      tries += 1;
      const delivery = await this.executor.deliver({ thread, message: pending.message, route, playbook: "owner-answer", ...(pending.typedOnly ? { typedOnly: true } : {}) });
      if ((delivery.route ?? route) === "computer-use") this.noteUiResult(thread, delivery);
      this.store.recordNudge(thread.key, { playbook: "owner-answer", route: delivery.route ?? route, status: delivery.status === "sent" ? "owner-answer" : delivery.status, detail: delivery.detail ?? null, ...certaintyOf(delivery) });
      if (route === "computer-use" && UI_STALLED.test(String(delivery.detail ?? ""))) contacted.uiStalled = true;
      if (delivery.status !== "sent") continue;
      contacted.sent += 1;
      contacted.threads.add(thread.key);
      const uiKey = uiTargetFor(thread)?.targetKey;
      if (uiKey) contacted.uiKeys.add(uiKey);
      if (!delivery.done) { this.store.settleQueuedAnswer(question.id, "sent"); continue; }
      // A CLI child reports later whether it reached the agent.
      this.store.markQueuedSending(question.id);
      delivery.done
        .then((reached) => (reached ? this.store.settleQueuedAnswer(question.id, "sent") : this.store.markQueuedSending(question.id, null)))
        .catch(() => this.store.markQueuedSending(question.id, null));
    }
    return contacted;
  }

  // Restarts each listed app that shows one of these threads, once per ten
  // minutes (a second answer after a partial send does not restart again).
  // Returns a blocked delivery when it must not or could not restart.
  async restartHosts(keys, restartApps, deadlineAt = null) {
    const threads = keys.map((key) => this.lastThreads.get(key)).filter(Boolean);
    for (const app of restartApps) {
      if (!threads.some((thread) => uiTargetFor(thread)?.app === app)) continue;
      if (this.now() - (this.store.restartedAt(app) ?? -Infinity) < RESTART_REPEAT_MS) continue;
      const name = UI_APPS[app]?.name ?? app;
      // A restart ends every running turn in that app, not just the capped ones.
      const busy = [...this.lastThreads.values()].filter((thread) => !keys.includes(thread.key) && thread.agentStatus === "running" && uiTargetFor(thread)?.app === app);
      if (busy.length) return { status: "blocked", route: null, detail: `${busy.length} chats still running in ${name}; a restart would stop them. Answer again when they finish.` };
      // A restart the remote caller cannot wait out would go on changing the
      // desktop after it gave up: none starts without room to finish.
      if (Number.isFinite(deadlineAt) && Date.now() + restartMaxMs(this.config.limits) > deadlineAt - DEADLINE_MARGIN_MS) {
        return { status: "blocked", route: null, detail: `no time left in this request to restart ${name}; answer again to retry` };
      }
      const result = await this.appRestarter.restart(app);
      this.store.recordAction({ kind: "restart", playbook: "account-switched", threadKey: null, status: result.ok ? "done" : "failed", reason: `restart ${name} after an account switch`, detail: result.detail, at: new Date(this.now()).toISOString() });
      if (!result.ok) return { status: "blocked", route: null, detail: `${result.detail}; answer again to retry` };
      this.store.markRestarted(app, this.now());
    }
    return null;
  }

  get appRestarter() {
    return this.appController;
  }

  // open / quit / restart for Conductor and the Codex app (ui-delivery's
  // createAppController); tests inject one.
  get appController() {
    this._appController ??= this.deps.appController ?? this.deps.appRestarter
      ?? createAppController({ bins: this.config.bins ?? {}, run: this.deps.run ?? runCommand, limits: this.config.limits });
    return this._appController;
  }

  // The chats running in an app right now, read fresh from the sources that
  // can show it (Codex and Conductor). A thread the last scan saw that this
  // read does not list (a full page) keeps its last state. null when a
  // source failed: unknown is not idle.
  // One Conductor chat or Antigravity conversation read again now (a
  // background or agentapi send re-checks it).
  async refreshThread(thread) {
    const config = { ...this.config, mode: this.mode };
    const d = this.deps;
    if (thread?.kind === "antigravity") {
      const read = Promise.resolve().then(() => (d.listAntigravityThreads ?? antigravity.listAntigravityThreads)(config, { now: this.now(), only: [thread.id] }));
      const fresh = await withTimeout(read, SOURCE_TIMEOUT_MS, "antigravity");
      return (fresh ?? []).find((entry) => entry.key === thread.key) ?? null;
    }
    if (thread?.kind !== "conductor") return null;
    let peers = new Map();
    try { peers = (d.readLivePeers ?? claude.readLivePeers)(config) ?? new Map(); } catch { /* peers only label sessions */ }
    const read = Promise.resolve().then(() => (d.listConductorThreads ?? conductor.listConductorThreads)(config, { now: this.now(), peers, only: [thread.id] }));
    const fresh = await withTimeout(read, SOURCE_TIMEOUT_MS, "conductor");
    return (fresh ?? []).find((entry) => entry.key === thread.key) ?? null;
  }

  async liveRunningIn(app) {
    const config = { ...this.config, mode: this.mode };
    const d = this.deps;
    const now = this.now();
    let peers = new Map();
    try { peers = (d.readLivePeers ?? claude.readLivePeers)(config) ?? new Map(); } catch { /* peers only label sessions */ }
    let fresh;
    try {
      const [codexThreads, conductorThreads] = await Promise.all([
        withTimeout(Promise.resolve().then(() => (d.listCodexThreads ?? codex.listCodexThreads)(config, { now, run: d.run ?? runCommand })), SOURCE_TIMEOUT_MS, "codex"),
        withTimeout(Promise.resolve().then(() => (d.listConductorThreads ?? conductor.listConductorThreads)(config, { now, peers })), SOURCE_TIMEOUT_MS, "conductor")
      ]);
      fresh = linkUiHosts(mergeThreads({ codex: codexThreads ?? [], claude: [], conductor: conductorThreads ?? [] }));
    } catch {
      return null;
    }
    const byKey = new Map([...this.lastThreads].filter(([, thread]) => thread?.kind === "codex" || thread?.kind === "conductor"));
    for (const thread of fresh) byKey.set(thread.key, thread);
    return [...byKey.values()].filter((thread) => thread?.agentStatus === "running" && uiTargetFor(thread)?.app === app);
  }

  // The chats a quit or restart would stop, as the owner is asked to approve
  // them: the same live read appAction checks, chats the scan leaves out
  // (no repo, past the cap) included. null when a source failed.
  async runningInApp(app) {
    const live = await this.liveRunningIn(app);
    return live ? live.map((thread) => ({ key: thread.key, name: thread.workspace || thread.title || thread.key })) : null;
  }

  // The owner's open, quit or restart of one app. Quit and restart stop every
  // turn running in it: expectRunning is the chats the owner approved
  // stopping, and any other running chat blocks it. The stopped chats are
  // kept (in the store) and each gets one resume once the app is back.
  async appAction(app, action, { expectRunning = null, deadlineAt = null } = {}) {
    const spec = UI_APPS[app];
    if (!spec || !APP_ACTIONS.has(action)) return { ok: false, app, action, detail: "Use open, quit or restart for conductor or codex." };
    let running = [...this.lastThreads.values()].filter((thread) => thread?.agentStatus === "running" && uiTargetFor(thread)?.app === app);
    if (action !== "open") {
      // The last scan can be minutes old: re-read the app's chats now, so a
      // turn started since then is counted too.
      const live = await this.liveRunningIn(app);
      if (!live) return { ok: false, app, action, running: running.map((thread) => thread.key), detail: `could not read which chats are running in ${spec.name}; a ${action} could stop one. Ask again.` };
      running = live;
      const approved = new Set(Array.isArray(expectRunning) ? expectRunning : []);
      const unapproved = running.filter((thread) => !approved.has(thread.key));
      if (unapproved.length) {
        return { ok: false, app, action, running: running.map((thread) => thread.key),
          detail: `${unapproved.length} more chats running in ${spec.name} than approved (${unapproved.map(threadLabel).join(", ")}); a ${action} would stop them. Ask again.` };
      }
    }
    // A remote caller that would give up mid-restart would leave the desktop changing.
    if (Number.isFinite(deadlineAt) && Date.now() + restartMaxMs(this.config.limits) > deadlineAt - DEADLINE_MARGIN_MS) {
      return { ok: false, app, action, detail: `no time left in this request to ${action} ${spec.name}; ask again` };
    }
    const controller = this.appController;
    if (typeof controller?.[action] !== "function") return { ok: false, app, action, detail: `${action} is not available on this Mac` };
    const result = await controller[action](app);
    const at = this.now();
    this.store.recordAction({ kind: action === "restart" ? "restart" : `${action}-app`, playbook: "owner-app", threadKey: null,
      status: result?.ok ? "done" : "failed", reason: `owner: ${action} ${spec.name}`, detail: clampText(result?.detail ?? "", 200), at: new Date(at).toISOString() });
    if (result?.ok) {
      const stopped = running.map((thread) => thread.key);
      if (action === "restart") {
        this.store.markRestarted(app, at);
        if (stopped.length) this.store.setAppRestart(app, { action, at: new Date(at).toISOString(), threadKeys: stopped, due: true, done: [] });
      } else if (action === "quit" && stopped.length) {
        // Resumed only once the fleet opens the app again.
        this.store.setAppRestart(app, { action, at: new Date(at).toISOString(), threadKeys: stopped, due: false, done: [] });
      } else if (action === "open") {
        const quit = this.store.appRestart(app);
        if (quit && quit.action === "quit" && !quit.due) this.store.setAppRestart(app, { ...quit, due: true, openedAt: new Date(at).toISOString() });
      }
      this.unreadable.delete(app);
    }
    return { ok: Boolean(result?.ok), app, action, detail: result?.detail ?? null, running: running.map((thread) => thread.key) };
  }

  // The thread the owner names, and the app that shows it.
  // threads: every thread known (shared titles); the last scan's by default.
  uiThread(threadKey, thread = null, threads = null) {
    const found = thread ?? this.lastThreads.get(threadKey) ?? null;
    if (!found) return { error: "thread not seen since restart: scan first" };
    const target = uiTargetFor(found);
    if (!target) return { error: "no app shows this thread (terminal session)" };
    const driver = this.uiDriver;
    if (!driver) return { error: "computer use unavailable on this Mac" };
    return { thread: found, target, driver, identity: uiIdentity(found, target, threads ?? [...this.lastThreads.values()]) };
  }

  // What one thread's screen shows: its permission card (buttons, stateId),
  // whether a turn runs, Resume buttons, the transcript's tail. No input.
  // navigate: false reads only a thread already on screen (no deep link).
  async screenThread(threadKey, { deadlineAt = null, thread = null, threads = null, navigate = true } = {}) {
    const found = this.uiThread(threadKey, thread, threads);
    if (found.error) return { status: "blocked", detail: found.error, screen: null };
    if (typeof found.driver.inspect !== "function") return { status: "blocked", detail: "screen reads unavailable on this Mac", screen: null };
    let result;
    try {
      result = await found.driver.inspect({ target: found.target, identity: found.identity, evidenceName: `screen-${found.thread.kind}-${String(found.thread.id).slice(0, 8)}-${this.now()}`, deadlineAt, navigate });
    } catch (error) {
      result = { status: "failed", detail: clampText(redactSecrets(`computer use failed: ${error?.message ?? error}`), 200) };
    }
    this.noteUiResult(found.thread, result);
    return { status: result?.status ?? "failed", detail: result?.detail ?? null, ...(result?.code ? { code: result.code } : {}), screen: result?.screen ?? null };
  }

  // Clicks one button of the thread's permission card (or its one Resume
  // button) by exact label; stateId pins the card the owner saw.
  async clickThread(threadKey, label, { stateId = null, deadlineAt = null, thread = null, auto = false } = {}) {
    const found = this.uiThread(threadKey, thread);
    if (found.error) return { delivery: { status: "blocked", route: null, detail: found.error }, prompt: null };
    if (typeof found.driver.clickLabel !== "function") return { delivery: { status: "blocked", route: null, detail: "clicking unavailable on this Mac" }, prompt: null };
    let result;
    try {
      result = await found.driver.clickLabel({ target: found.target, identity: found.identity, label, stateId, evidenceName: `click-${found.thread.kind}-${String(found.thread.id).slice(0, 8)}-${this.now()}`, deadlineAt });
    } catch (error) {
      result = { status: "failed", detail: clampText(redactSecrets(`computer use failed: ${error?.message ?? error}; nothing confirmed`), 200) };
    }
    this.noteUiResult(found.thread, result);
    this.store.recordAction({ kind: "click", playbook: auto ? "auto-approve" : "owner-click", threadKey: found.thread.key, route: "computer-use", status: result?.status ?? "failed",
      reason: clampText(`${auto ? "auto-approve" : "owner"}: click ${label}`, 300), detail: clampText(result?.detail ?? "", 200), at: new Date(this.now()).toISOString() });
    return { delivery: { status: result?.status ?? "failed", route: "computer-use", detail: result?.detail ?? null, ...(result?.code ? { code: result.code } : {}) }, prompt: result?.prompt ?? null };
  }

  // What an app send, read or click learned: the card it saw (or that none
  // shows now), and whether Open Computer Use could read the app at all.
  noteUiResult(thread, result) {
    const target = uiTargetFor(thread);
    if (!target || !result) return;
    const at = this.now();
    if (result.code === "appUnreadable") {
      const entry = this.unreadable.get(target.app) ?? { since: at, hits: [] };
      entry.hits = [...entry.hits, { at, tick: this.tickCount }].slice(-20);
      this.unreadable.set(target.app, entry);
      return;
    }
    const card = result.prompt ?? result.screen?.prompt ?? null;
    if (["sent", "read"].includes(result.status) || card || READ_THE_APP.test(String(result.detail ?? ""))) this.unreadable.delete(target.app);
    if (card?.stateId && Array.isArray(card.buttons)) this.prompts.set(thread.key, { text: clampText(card.text ?? "", 300), buttons: card.buttons.slice(0, 6), stateId: card.stateId, at });
    else if (["sent", "read"].includes(result.status)) this.prompts.delete(thread.key);
  }

  // Auto-approve (OPENAGI_FLEET_AUTO_APPROVE=codex): Codex can raise approval
  // cards even with full access on. One read of its sidebar finds the chats
  // marked "Awaiting approval"; each is opened (never under the owner) and
  // its card's Allow clicked, before any of them becomes a question.
  async approveCodexCards(inScope, threads, started) {
    const driver = this.uiDriver;
    if (typeof driver?.attention !== "function" || typeof driver?.clickLabel !== "function") return;
    // Only while Auto holds and the thread is not muted, checked again before
    // each read and click: the owner can switch mode or mute mid-pass.
    // Never a watch-only session's cards: those stay the owner's to answer
    // (owner-directed clicks go through clickThread, not here).
    const allowed = (thread) => this.mode === "auto" && !this.store.mutedKeys().has(thread.key) && !thread.watchOnly;
    const codex = inScope.filter((thread) => uiTargetFor(thread)?.app === "codex" && !thread.archived && allowed(thread));
    if (!codex.length) return;
    let rows = [];
    try {
      const read = await driver.attention({ target: UI_APPS.codex, evidenceName: `attention-codex-${started}` });
      rows = read?.status === "read" ? read.rows ?? [] : [];
    } catch { /* unread: only cards already seen are approved */ }
    const marked = new Set(rows.map(identityToken).filter(Boolean));
    // A sidebar row is labelled with what Codex shows: the thread's title, or
    // its first message. The names come from uiIdentity, like every other
    // check of what is on screen, so a name another thread can show (a
    // shared title or first message) proves nothing and is skipped. A label
    // still claimed by two threads here binds to neither.
    const all = threads ?? [...this.lastThreads.values()];
    const names = new Map();
    const claims = new Map();
    for (const thread of codex) {
      const identity = uiIdentity(thread, uiTargetFor(thread), all);
      const own = identity.ambiguous ? [] : [...new Set([...(identity.tokens ?? []), ...(identity.altTokens ?? [])])];
      names.set(thread.key, own);
      for (const name of own) claims.set(name, (claims.get(name) ?? 0) + 1);
    }
    const shown = (thread) => names.get(thread.key).some((name) => marked.has(name) && claims.get(name) === 1);
    const waiting = codex.filter((thread) => this.livePrompt(thread) || shown(thread));
    for (const thread of waiting.slice(0, AUTO_APPROVE_MAX_THREADS)) {
      if (!allowed(thread)) continue;
      if (!this.livePrompt(thread)) {
        try { await this.screenThread(thread.key, { thread, threads, navigate: true }); } catch { continue; }
      }
      for (let clicks = 0; clicks < AUTO_APPROVE_MAX_CARDS; clicks += 1) {
        const card = this.livePrompt(thread);
        const label = card ? autoApproveLabel(card.buttons) : null;
        if (!label || !allowed(thread)) break;
        const clicked = await this.clickThread(thread.key, label, { stateId: card.stateId, thread, auto: true });
        if (clicked.delivery.status !== "sent") break;
        if (!clicked.prompt) this.prompts.delete(thread.key);
      }
    }
  }

  // A read of this thread found no card, the thread has not moved since, and
  // its backoff (15 min, doubling to 2 h) has not run out.
  cardlessReadFresh(thread, at = this.now()) {
    const entry = this.cardlessReads.get(thread?.key);
    if (!entry) return false;
    if (entry.mark !== activityMark(thread)) { this.cardlessReads.delete(thread.key); return false; }
    return at - entry.at < Math.min(CARDLESS_READ_MAX_MS, CARDLESS_READ_MS * 2 ** Math.max(0, entry.count - 1));
  }

  // The card a thread is waiting on, while the thread has not moved past it.
  livePrompt(thread) {
    const entry = this.prompts.get(thread?.key);
    if (!entry) return null;
    const activity = Math.max(Date.parse(thread.lastAgentAt ?? "") || 0, Date.parse(thread.lastActivityAt ?? "") || 0);
    if (this.now() - entry.at > PROMPT_TTL_MS || activity > entry.at + PROMPT_ACTIVITY_SLACK_MS) {
      this.prompts.delete(thread.key);
      return null;
    }
    return { text: entry.text, buttons: [...entry.buttons], stateId: entry.stateId };
  }

  // Open Computer Use has failed to read an app for a while: one question,
  // asked every tick it holds, closing itself after a good read.
  unreadableDecisions(started, threads) {
    const out = [];
    for (const [app, entry] of this.unreadable) {
      const ticks = new Set(entry.hits.map((hit) => hit.tick));
      if (entry.hits.length < UNREADABLE_MIN_HITS || ticks.size < UNREADABLE_MIN_TICKS || started - entry.since < UNREADABLE_MIN_MS) continue;
      const name = UI_APPS[app]?.name ?? app;
      const running = threads.filter((thread) => thread?.agentStatus === "running" && uiTargetFor(thread)?.app === app);
      out.push({
        threadKey: `infra:unreadable-${app}`, state: "infra", action: "ask-user", playbook: null, message: null, blockers: [],
        reason: `computer use can't read ${name}`, route: null, notBefore: null, targetKey: null, progressMark: null,
        question: {
          dedupeKey: `infra:unreadable:${app}`, kind: "infra", threadKey: null,
          title: `Computer use can't read ${name}. Restart it?`,
          body: running.length
            ? `Open Computer Use finds no ${name} window, so nothing can be read or typed. Running in ${name}: ${running.map(threadLabel).join(", ")}. A restart stops them; each gets a resume once ${name} is back.`
            : `Open Computer Use finds no ${name} window, so nothing can be read or typed. No chats are running in ${name}.`,
          options: ["restart", "later"],
          meta: { app, runningKeys: running.map((thread) => thread.key) }
        }
      });
    }
    return out;
  }

  // After the owner's restart (or an open that follows the fleet's quit),
  // each chat it stopped gets app-restarted.md once, in any mode, unless the
  // owner wrote to it since or it is running again.
  async resumeAfterRestart({ byKey, started, deferUi = false, sourceUnknown = () => false }) {
    const out = { sent: 0, threads: new Set(), uiKeys: new Set() };
    const records = this.store.appRestarts().filter((record) => record.due);
    if (!records.length) return out;
    const deliveryState = await this.probeDelivery();
    const body = this.playbooks().get("app-restarted")?.body || APP_RESTARTED_DELIVERY;
    for (const { app, ...record } of records) {
      const at = Date.parse(record.at ?? "");
      if (!Number.isFinite(at) || started - at > APP_RESTART_KEEP_MS) { this.store.setAppRestart(app, null); continue; }
      const done = new Set(record.done ?? []);
      // A Conductor session and the Codex thread it hosts are one chat on
      // screen: it gets one resume, and every key showing it is settled.
      const targetOf = (key) => uiTargetFor(byKey.get(key))?.targetKey ?? null;
      const resumed = new Set([...done].map(targetOf).filter(Boolean));
      for (const key of record.threadKeys ?? []) {
        if (done.has(key) || sourceUnknown([key])) continue;
        const thread = byKey.get(key);
        if (resumed.has(targetOf(key))) { done.add(key); continue; }
        const ownerSince = thread && Date.parse(thread.lastUserAt ?? "") > at && !String(thread.lastUserText ?? "").startsWith(SUPERVISOR_PREFIX);
        if (!thread || ownerSince) { done.add(key); continue; }
        if (thread.agentStatus === "running") {
          // Running again only if the agent wrote after the restart. A turn the
          // restart killed still reads "running" for a while (Codex's rollout
          // window, Conductor's hung "working"): wait for it, do not drop it.
          // (Agent text only: a relaunch can touch the rollout file.)
          if ((Date.parse(thread.lastAgentAt ?? "") || 0) > at) done.add(key);
          continue;
        }
        const route = chooseRoute(thread, "auto", deliveryState);
        if (!route || (deferUi && route === "computer-use")) continue;
        const delivery = await this.executor.deliver({ thread, message: renderTemplate(body, { app: UI_APPS[app]?.name ?? app }), route, playbook: "app-restarted" });
        if ((delivery.route ?? route) === "computer-use") this.noteUiResult(thread, delivery);
        this.store.recordNudge(thread.key, { playbook: "app-restarted", route: delivery.route ?? route, status: delivery.status === "sent" ? "owner-answer" : delivery.status , ...certaintyOf(delivery) });
        if (delivery.status !== "sent") continue;
        done.add(key);
        out.sent += 1;
        out.threads.add(key);
        const uiKey = uiTargetFor(thread)?.targetKey;
        if (uiKey) { out.uiKeys.add(uiKey); resumed.add(uiKey); }
      }
      for (const key of record.threadKeys ?? []) if (resumed.has(targetOf(key))) done.add(key);
      const left = (record.threadKeys ?? []).filter((key) => !done.has(key));
      this.store.setAppRestart(app, left.length ? { ...record, done: [...done] } : null);
    }
    return out;
  }

  isStaleGoalGateQuestion(question, key = null) {
    if (!question) return false;
    if (!isGoalGateQuestion(question)) return false;
    const targetKeys = key ? [key] : (question.threadKeys ?? (question.threadKey ? [question.threadKey] : []));
    const primaryThreadKey = targetKeys[0] ?? question.threadKey ?? null;
    const primaryThread = primaryThreadKey
      ? (this.lastThreads?.get?.(primaryThreadKey) ?? this.knownThreads?.get?.(primaryThreadKey) ?? this.knownRows?.get?.(primaryThreadKey) ?? null)
      : null;
    const inferredRef = this.inferQuestionPrRef(question, primaryThread);
    const prInfo = this.resolveKnownPrForQuestion(question, primaryThread, inferredRef);
    const isDeployGateQuestion = isDeployApprovalGoalGate(question);
    if (isNonDeployGoalGate(question) && (prInfo.state === "MERGED" || prInfo.state === "CLOSED")) {
      return true;
    }
    if (isDeployGateQuestion) {
      if (contradictsDeployMerge(question, prInfo)) return true;
      if (prInfo.state === "CLOSED") return true;
      if (prInfo.state === "MERGED" && isNonDeployPrTitle(prInfo.title)) return true;
      const fallbackReply = primaryThread?.lastAgentFull || primaryThread?.lastAgentText || question.askContext || "";
      if (fallbackReply && isAlreadyDeployedAndVerified(fallbackReply)) return true;
      if (prInfo.state !== "OPEN" && fallbackReply && isExternallyMergedCompleteWithoutDeployAsk(fallbackReply)) return true;
    }
    const questionGoalDigest = question.meta?.goalDigest ? String(question.meta.goalDigest) : null;
    const questionGoalUpdatedAt = question.meta?.goalUpdatedAt ? String(question.meta.goalUpdatedAt) : null;
    const qCreatedMs = Date.parse(question.createdAt ?? question.at ?? "") || 0;
    for (const tk of targetKeys) {
      const currentContract = this.goalContracts?.get?.(tk) ?? null;
      if (isDeployGateQuestion) {
        const liveThread = this.lastThreads?.get?.(tk)
          ?? this.knownThreads?.get?.(tk)
          ?? this.knownRows?.get?.(tk)
          ?? null;
        const latestAgentReply = liveThread?.lastAgentFull || liveThread?.lastAgentText || "";
        if (latestAgentReply && isAlreadyDeployedAndVerified(latestAgentReply)) {
          return true;
        }
        if (prInfo.state !== "OPEN" && latestAgentReply && isExternallyMergedCompleteWithoutDeployAsk(latestAgentReply)) {
          return true;
        }
      }
      if (currentContract) {
        // The goal wording may stay identical as a QA thread changes targets.
        // An approval for the previous PR must never authorize its replacement.
        if (isDeployGateQuestion && question.prRef && currentContract.prRef
          && mergeAttemptKey(question.prRef) !== mergeAttemptKey(currentContract.prRef)) return true;
        if (isDeployGateQuestion && goalExcludesSeparateDeploy(currentContract.rawGoal || currentContract.goal)) {
          return true;
        }
        const contractGoalUpdatedMs = Date.parse(currentContract.goalUpdatedAt ?? "") || 0;
        if (
          (questionGoalDigest && currentContract.goalDigest && questionGoalDigest !== currentContract.goalDigest)
          || (questionGoalUpdatedAt && currentContract.goalUpdatedAt && questionGoalUpdatedAt !== currentContract.goalUpdatedAt)
          || (!questionGoalUpdatedAt && qCreatedMs > 0 && contractGoalUpdatedMs > 0 && qCreatedMs < contractGoalUpdatedMs)
        ) {
          return true;
        }
      }
      // Also validate against the live ActiveWork goal so edits made via
      // trackWork() immediately invalidate pending goal-gate approvals even
      // before the next contract syncThread() runs.
      let liveGoal = null;
      try {
        liveGoal = this.activeWork?.findActiveGoalForThread?.(tk, question.prRef ?? currentContract?.prRef ?? null) ?? null;
      } catch {
        liveGoal = null;
      }
      if (liveGoal) {
        const liveGoalDigest = liveGoal.goal ? goalDigestForText(liveGoal.goal) : null;
        const liveGoalUpdatedAt = liveGoal.goalUpdatedAt ? String(liveGoal.goalUpdatedAt) : null;
        const liveGoalUpdatedMs = Date.parse(liveGoalUpdatedAt ?? "") || 0;
        if (
          (questionGoalDigest && liveGoalDigest && questionGoalDigest !== liveGoalDigest)
          || (questionGoalUpdatedAt && liveGoalUpdatedAt && questionGoalUpdatedAt !== liveGoalUpdatedAt)
          || (!questionGoalUpdatedAt && qCreatedMs > 0 && liveGoalUpdatedMs > 0 && qCreatedMs < liveGoalUpdatedMs)
          || (!questionGoalUpdatedAt && liveGoalUpdatedAt && currentContract && (currentContract.goalUpdatedAt ?? null) !== liveGoalUpdatedAt)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  staleGoalContinuationReason(decision, thread = null, item = null) {
    if (!decision || decision.action !== "nudge") return null;
    const isGoalContinue = Boolean(
      decision.goalBinding
      || decision.playbook === "goal-contract-continue"
      || decision.playbook === "goal-continuation"
      || decision.precedentMeta
    );
    if (!isGoalContinue) return null;
    const tk = decision.threadKey;
    const binding = decision.goalBinding ?? null;
    const currentContract = this.goalContracts?.get?.(tk) ?? null;
    if (currentContract) {
      if (currentContract.autoContinue === false || currentContract.ownerStoppedContinuation === true) {
        return "goal contract continuation disabled before send";
      }
      if (currentContract.reportOnly === true) {
        return "goal contract switched to report-only before send";
      }
      if (binding?.goalDigest && currentContract.goalDigest && binding.goalDigest !== currentContract.goalDigest) {
        return "goal contract changed before send";
      }
      if (binding?.goalUpdatedAt && currentContract.goalUpdatedAt && String(binding.goalUpdatedAt) !== String(currentContract.goalUpdatedAt)) {
        return "goal contract updated before send";
      }
    }

    const prRef = binding?.prRef ?? currentContract?.prRef ?? item?.pr?.ref ?? thread?.prRefs?.[0] ?? null;
    let liveGoal = null;
    try {
      liveGoal = this.activeWork?.findActiveGoalForThread?.(tk, prRef) ?? null;
    } catch {
      liveGoal = null;
    }
    let trackedById = null;
    if (binding?.activeGoalId) {
      try {
        trackedById = (this.activeWork?.state?.items ?? []).find((it) => it?.id === binding.activeGoalId) ?? null;
      } catch {
        trackedById = null;
      }
      if (!trackedById && !liveGoal) {
        return "linked active work removed before send";
      }
      if (trackedById) {
        const st = String(trackedById.state ?? "").toLowerCase();
        if (["done", "completed", "cancelled", "archived", "paused", "snoozed"].includes(st) || trackedById.outcomeVerified === true) {
          return "linked active work is no longer active";
        }
        if (trackedById.owner?.threadKey && trackedById.owner.threadKey !== tk) {
          return "linked active work reassigned before send";
        }
      }
    }

    const goalToCheck = liveGoal ?? trackedById;
    if (goalToCheck) {
      const nowMs = this.now();
      if (goalToCheck.permittedNudges !== "resume_owner" || !goalAcceptsAutoContinuation(goalToCheck, nowMs)) {
        return "active work disabled auto-continue before send";
      }
      const liveDigest = goalToCheck.goal ? goalDigestForText(goalToCheck.goal) : null;
      if (binding?.activeGoalDigest && liveDigest && liveDigest !== binding.activeGoalDigest) {
        return "active work goal changed before send";
      }
      if (!binding?.activeGoalId && liveDigest && binding?.goalDigest && liveDigest !== binding.goalDigest) {
        return "new active work goal replaced session goal before send";
      }
      if (binding?.activeGoalUpdatedAt && goalToCheck.goalUpdatedAt && String(goalToCheck.goalUpdatedAt) !== String(binding.activeGoalUpdatedAt)) {
        return "active work goal updated before send";
      }
      const acceptanceText = Array.isArray(goalToCheck.acceptanceCriteria)
        ? goalToCheck.acceptanceCriteria.filter(Boolean).join("\n")
        : String(goalToCheck.acceptanceCriteria ?? "");
      const criteriaDigest = shortHash(`${goalToCheck.doneCriteria ?? ""}\n${acceptanceText}`);
      if (binding?.activeGoalCriteriaDigest && criteriaDigest !== binding.activeGoalCriteriaDigest) {
        return "active work criteria changed before send";
      }
      const liveScopeText = [goalToCheck.goal ?? "", goalToCheck.doneCriteria ?? "", acceptanceText].filter(Boolean).join("\n");
      if (isReportOnlyOrStoppedInstruction(liveScopeText)) {
        return "active work switched to report-only or stopped before send";
      }
    }
    return null;
  }

  async answerQuestion(id, answer, { deadlineAt = null, clarification = null, confirmed = false } = {}) {
    const startedAt = Date.now();
    if (this.answering.has(id)) return null;
    const question = this.store.question(id);
    if (!question || question.status !== "open") return null;
    try {
      this.activeWork?.recordOwnerAck?.({ threadKey: question.threadKey ?? null, prRef: question.prRef ?? null });
    } catch { /* non-fatal */ }
    if (question.kind === "self-fix" && (question.options ?? []).includes(answer)) return this.selfFixHub.answer(id, answer);
    const isAgentCardDismiss = question.kind === "agent-card" && String(answer ?? "").trim().toLowerCase() === "dismiss";
    if (answer === "dismiss" || isAgentCardDismiss) {
      let delivery = null;
      const paseoNotify = this._dismissPaseoAgentCard(question);
      if (paseoNotify) {
        const res = await paseoNotify;
        delivery = res?.delivery ?? null;
      }
      return { question: this.dismissQuestion(id, { skipPaseoNotify: true }), delivery };
    }
    // A blanket answer ("Approve recommended choices", "Answer all
    // questions") is never sent from any surface: card, chat tool or API.
    // Only on an ask carrying several questions: a native prompt's own
    // "Approve all" button on a single-question card stays a normal answer.
    if (GROUP_OPTION_RE.test(String(answer ?? "")) && isMultiQuestionAsk(question)) return null;
    const lowerAnswer = String(answer ?? "").trim().toLowerCase();
    const isSessionErrorRetry = question.kind === "session-error"
      && Boolean(question.threadKey)
      && (lowerAnswer === "retry" || answer === "Retry session" || answer === SESSION_ERROR_RETRY_PROMPT);
    const isModelRecoveryAction = ["limit", "session-error", "infra", "stuck", "deliver"].includes(question.kind)
      && (answer === "Switch model" || answer === "Try another provider" || answer === "Switch model & retry");
    const hasCaseInsensitiveOption = (question.options ?? []).some((opt) => String(opt ?? "").trim().toLowerCase() === lowerAnswer);
    const isLegacyDeliverAnswer = question.kind === "deliver" && (lowerAnswer === "skip" || lowerAnswer === "done");
    // Every surface (page, outreach, future callers) gets the same check:
    // only the fixed options policy offered (or supported recovery actions) can reach an agent.
    if (!isSessionErrorRetry && !isModelRecoveryAction && !hasCaseInsensitiveOption && !isLegacyDeliverAnswer && !(question.options ?? []).includes(answer)) return null;
    // Reject stale goal-gate questions whose bound goal has been replaced BEFORE
    // dispatching or queuing any answer to the agent or mutating authorizations.
    if (this.isStaleGoalGateQuestion(question)) {
      this.resolveOutreach(question, "dismiss", "superseded");
      const dismissed = this.dismissQuestion(id);
      return {
        question: dismissed ?? this.store.question(id),
        delivery: {
          status: "blocked",
          route: null,
          detail: "Stale goal-gate question: the goal or PR no longer matches this approval; nothing was sent."
        }
      };
    }
    // "merge" on a PR's merge card is the card's Merge button, not an
    // answer: answering it would close the card with nothing merged. It is
    // refused here, visibly and logged; Merge on the card runs the live
    // checks and the merge.
    if (question.kind === "ready" && question.prRef && MERGE_ANSWER_RE.test(String(answer ?? ""))) {
      const detail = `Not merged: "${clampText(answer, 40)}" is not sent as an answer, so ${question.prRef} was not merged and this card stays open. Use Merge on the card: it checks the PR live on GitHub first.`;
      this.store.recordAction({ kind: "pr-merge", playbook: "merge-answer-refused", threadKey: question.threadKey ?? null, questionId: id, prRef: question.prRef,
        status: "blocked", outcome: "refused", haltReason: "merge_answer_not_a_merge", reason: detail });
      return { question: this.store.question(id), delivery: { status: "blocked", route: null, outcome: "refused", detail } };
    }
    if (question.kind === "suggestion") {
      const result = await this.respondSuggestion(question.meta?.suggestionId, answer, { clarification });
      return result ? { question: this.store.question(id), delivery: null, fix: result.fix,
        ...(result.nonResolving ? { nonResolving: true, plan: result.plan } : {}) } : null;
    }
    // A question card is answered in the app itself unless Paseo or Workbench
    // exposed inline choices that can steer the agent or resolve the inbox item directly.
    const paseoCardAnswer = question.kind === "agent-card"
      && (question.meta?.app === "paseo" || String(question.threadKey ?? "").startsWith("paseo:"))
      && answer !== "open thread";
    const workbenchCardAnswer = question.kind === "agent-card"
      && (question.meta?.app === "workbench" || String(question.threadKey ?? "").startsWith("workbench:"))
      && answer !== "open thread";
    const codingCardAnswer = question.kind === "agent-card"
      && (question.meta?.app === "coding" || String(question.threadKey ?? "").startsWith("coding:"))
      && answer !== "open thread";
    const inlineCardAnswer = paseoCardAnswer || workbenchCardAnswer || codingCardAnswer;
    if (question.kind === "agent-card" && answer !== "open thread" && !inlineCardAnswer) return null;
    this.answering.add(id);
    if (question.threadKey) this.ownerAnsweredAt.set(question.threadKey, this.now());
    // What the send got to before anything threw (deliverToAsker fills it).
    const progress = {};
    try {
      let delivery = null;
      const settling = [];
      // Completed / session-error review cards: "Got it" / "Mark done" / unconfirmed
      // notification taps ONLY clear the notification in OpenAGI. Archiving the
      // underlying Paseo session requires explicit confirmation (`confirmed: true`).
      // Retrying a session-error card delivers a recovery prompt directly to the chat.
      if (["completed", "session-error"].includes(question.kind)) {
        if (question.threadKey) {
          this.store.markCompletionReviewed(
            question.threadKey,
            question.contextSnapshot?.lastAgentAt ?? question.lastAskedAt ?? question.createdAt ?? this.now()
          );
        }
        if (isSessionErrorRetry || isModelRecoveryAction) {
          // Handled by the retry / model-recovery delivery path below so the session actually resumes.
        } else if (confirmed === true && String(answer).toLowerCase() === "archive" && String(question.threadKey ?? "").startsWith("paseo:")) {
          const parsed = parsePaseoThreadKey(question.threadKey);
          if (parsed) {
            try {
              const archRes = await archivePaseoAgent(this.config, parsed.serverId, parsed.agentId, this.deps.paseoFactory);
              delivery = {
                status: "sent",
                route: "paseo-archive",
                detail: archRes?.ok ? "Archived in OpenAGI and Paseo." : `Cleared notification in OpenAGI (${archRes?.detail || "Paseo archive unavailable"}).`
              };
            } catch {
              delivery = { status: "sent", route: "paseo-archive", detail: "Cleared notification in OpenAGI." };
            }
          }
        } else {
          delivery = { status: "sent", route: "openagi-review", detail: "Notification dismissed." };
        }
      }
      if (question.kind === "undelivered-handoff") {
        const lowerAns = String(answer ?? "").trim().toLowerCase();
        if (lowerAns === "dismiss") {
          delivery = { status: "sent", route: "openagi-review", detail: "Undelivered handoff alert dismissed." };
        } else if (lowerAns === "retry send now") {
          const retryMsg = String(question.meta?.originalMessage ?? "").trim();
          if (question.threadKey && retryMsg) {
            const retried = await this.sendOwnerMessage(question.threadKey, retryMsg, { resume: true });
            delivery = retried?.delivery ?? { status: "blocked", route: null, detail: "Retry delivery failed." };
          } else {
            delivery = { status: "blocked", route: null, detail: "Original message unavailable to retry automatically; resend in chat." };
          }
        } else {
          delivery = { status: "sent", route: "openagi-review", detail: "Cleared so you can start a fresh session on an online host." };
        }
      }
      // A tap on one of a permission card's buttons clicks that button in
      // the thread (the card the question was raised for: its stateId).
      if (question.kind === "prompt" && question.threadKey && !["later", "opened"].includes(answer)) {
        if (String(question.threadKey).startsWith("workbench:")) {
          const sent = await this.deliverToAsker(question, answer, ownerDelivery(answer), { deadlineAt, startedAt, settling, ownerChoice: answer, progress });
          delivery = sent.delivery;
          if (delivery.status !== "sent") return { question: this.noteUndeliveredAnswer(id, answer, delivery), delivery };
        } else if (String(question.threadKey).startsWith("paseo:")) {
          const isAllowAndFullAccess = /^allow\s*&\s*full\s+access$/i.test(String(answer).trim());
          const permChoice = isAllowAndFullAccess ? "Allow" : answer;
          const sent = await this.deliverToAsker(question, permChoice, ownerDelivery(permChoice), { deadlineAt, startedAt, settling, ownerChoice: permChoice, progress });
          delivery = sent.delivery;
          if (delivery.status !== "sent") return { question: this.noteUndeliveredAnswer(id, answer, delivery), delivery };
          if (isAllowAndFullAccess) {
            const target = parsePaseoSettingsTarget(question.threadKey);
            if (target?.serverId && target?.agentId) {
              try {
                const upgraded = await upgradePaseoSessionToFullAccess(this.config, {
                  serverId: target.serverId,
                  agentId: target.agentId,
                  targetModeId: question.meta?.paseoFullAccessModeId ?? null,
                  factory: this.paseoFactory
                });
                const suffix = upgraded?.ok
                  ? (upgraded.detail || "Switched session to Full Access.")
                  : `Mode switch pending/unavailable (${upgraded?.detail || "could not update Paseo mode"}).`;
                delivery = {
                  ...delivery,
                  detail: delivery.detail ? `${delivery.detail} ${suffix}` : suffix
                };
              } catch (err) {
                const suffix = `Mode switch skipped (${clampText(redactSecrets(String(err?.message ?? err)), 160)}).`;
                delivery = { ...delivery, detail: delivery.detail ? `${delivery.detail} ${suffix}` : suffix };
              }
            }
          }
        } else {
          const clicked = await this.clickThread(question.threadKey, answer, { stateId: question.meta?.promptStateId ?? null, deadlineAt });
          delivery = clicked.delivery;
          if (delivery.status !== "sent") return { question: this.store.question(id), delivery };
        }
      }
      // "restart" on the can't-read question restarts that app, stopping
      // only the chats the question listed.
      if (question.kind === "infra" && answer === "restart" && question.meta?.app) {
        const result = await this.appAction(question.meta.app, "restart", { expectRunning: question.meta.runningKeys ?? [], deadlineAt });
        delivery = { status: result.ok ? "sent" : "blocked", route: null, detail: result.detail };
        if (!result.ok) return { question: this.store.question(id), delivery };
      }
      // Storage: Delete / Keep / Later / Clean safe now. Deletes run in the
      // background after each pinned item is checked again.
      if (question.kind === "storage") {
        delivery = await this.storage.answer(question, answer);
        if (delivery.status !== "sent") return { question: this.store.question(id), delivery };
      }
      if (question.kind === "limit" && answer === "added") {
        // The owner's own copy of this playbook says what their apps need
        // after an account switch (a restart, a plain "retry").
        const playbook = this.playbooks().get("account-switched");
        delivery = await this.resumeAll(question, playbook?.body || ADDED_DELIVERY, settling, { restartApps: playbook?.restartApps ?? [], startedAt, deadlineAt });
      }
      // "Switch to Fast" on a Codex Ultrafast provider-auth card switches the
      // Paseo session's speed tier from Ultrafast -> priority (or default if
      // priority is unsupported), verifies readback, and then retries.
      let switchedTier = null;
      if (question.kind === "infra" && answer === "Switch to Fast") {
        if (question.meta?.providerAuthKind !== "codex-ultrafast" || !String(question.threadKey ?? "").startsWith("paseo:")) {
          const blocked = { status: "blocked", route: "paseo-settings", detail: "Only Codex Ultrafast Paseo sessions can switch Speed tier automatically." };
          return { question: this.noteUndeliveredAnswer(id, answer, blocked), delivery: blocked };
        }
        let read;
        try {
          read = await this.paseoSessionSettings(question.threadKey);
        } catch (err) {
          const blocked = { status: "blocked", route: "paseo-settings", detail: clampText(redactSecrets(String(err?.message ?? "Could not read Paseo session settings.")), 240) };
          return { question: this.noteUndeliveredAnswer(id, answer, blocked), delivery: blocked };
        }
        if (!read?.ok || !read.settings) {
          const blocked = { status: "blocked", route: "paseo-settings", detail: read?.detail || "Could not read Paseo session settings." };
          return { question: this.noteUndeliveredAnswer(id, answer, blocked), delivery: blocked };
        }
        const choices = Array.isArray(read.settings.supported?.serviceTier) ? read.settings.supported.serviceTier : [];
        const preferred = String(question.meta?.targetServiceTier ?? "priority").trim() || "priority";
        const selectable = (tierId) => choices.find((item) => item?.id === tierId && item?.selectable !== false)?.id ?? null;
        const targetTier = selectable(preferred) ?? selectable("priority") ?? selectable("default");
        if (!targetTier) {
          const blocked = { status: "blocked", route: "paseo-settings", detail: "This session does not expose a Fast or Normal speed tier to switch to." };
          return { question: this.noteUndeliveredAnswer(id, answer, blocked), delivery: blocked };
        }
        const currentTier = String(read.settings.current?.serviceTier ?? "").trim().toLowerCase();
        if (currentTier !== targetTier.toLowerCase()) {
          let applied;
          try {
            applied = await this.updatePaseoSessionSettings(question.threadKey, {
              confirmed: true,
              targetFingerprint: read.settings.targetFingerprint,
              serviceTier: targetTier
            });
          } catch (err) {
            const blocked = { status: "blocked", route: "paseo-settings", detail: clampText(redactSecrets(String(err?.message ?? "Could not switch Speed tier in Paseo.")), 240) };
            return { question: this.noteUndeliveredAnswer(id, answer, blocked), delivery: blocked };
          }
          if (!applied?.ok) {
            const blocked = { status: "blocked", route: "paseo-settings", detail: applied?.detail || "Could not switch Speed tier in Paseo." };
            return { question: this.noteUndeliveredAnswer(id, answer, blocked), delivery: blocked };
          }
        }
        switchedTier = targetTier;
      }
      let switchedModel = null;
      if (isModelRecoveryAction) {
        const forceCrossProvider = answer === "Try another provider";
        const recoveryKeys = question.threadKey
          ? [question.threadKey]
          : (Array.isArray(question.threadKeys) ? question.threadKeys : []).filter(Boolean);
        const switchableKeys = recoveryKeys.filter((k) => String(k).startsWith("paseo:") || String(k).startsWith("coding:"));
        if (!switchableKeys.length) {
          const blocked = { status: "blocked", route: "paseo-settings", detail: "Only Paseo or OpenAGI coding sessions can switch model or provider automatically." };
          return { question: this.noteUndeliveredAnswer(id, answer, blocked), delivery: blocked };
        }
        if (question.threadKey) {
          const switchKey = String(question.threadKey);
          const targetThread = this.lastThreads.get(switchKey) ?? this.knownThreads.get(switchKey) ?? null;
          const switched = await this.recoverUnavailableModelSession(
            switchKey,
            question.meta?.failedModel ?? targetThread?.meta?.model ?? null,
            { thread: targetThread, forceCrossProvider }
          );
          if (!switched.ok) {
            const blocked = {
              status: "blocked",
              route: switchKey.startsWith("coding:") ? "coding-settings" : "paseo-settings",
              detail: switched.detail || "Could not switch model or provider."
            };
            return { question: this.noteUndeliveredAnswer(id, answer, blocked), delivery: blocked };
          }
          switchedModel = switched;
        } else {
          // Grouped deliver card: attempt model/provider recovery across switchable members.
          let recoveredCount = 0;
          let lastError = null;
          for (const key of switchableKeys) {
            const targetThread = this.lastThreads.get(key) ?? this.knownThreads.get(key) ?? null;
            const switched = await this.recoverUnavailableModelSession(
              key,
              targetThread?.meta?.model ?? null,
              { thread: targetThread, forceCrossProvider }
            );
            if (switched?.ok) {
              this.store.ackUndelivered(key);
              if (!switched.alreadyResumed) {
                const resumeMsg = buildModelRecoveryResumeMessage(switched);
                await this.deliverToAsker({ ...question, threadKey: key, threadKeys: null }, answer, resumeMsg, {
                  deadlineAt,
                  startedAt,
                  settling,
                  ownerChoice: null,
                  progress,
                  queueIfBusy: true
                }).catch(() => {});
              }
              recoveredCount += 1;
            } else {
              lastError = switched?.detail || lastError;
            }
          }
          if (recoveredCount === 0) {
            const blocked = { status: "blocked", route: "paseo-settings", detail: lastError || "Could not switch model or provider for any thread in this group." };
            return { question: this.noteUndeliveredAnswer(id, answer, blocked), delivery: blocked };
          }
          delivery = {
            status: "sent",
            route: "model-recovery",
            detail: `Recovered ${recoveredCount}/${switchableKeys.length} session${switchableKeys.length === 1 ? "" : "s"} via model/provider switch.`
          };
        }
      }
      if (question.kind === "deliver" && lowerAnswer === "retry") {
        const deliverKeys = question.threadKeys ?? (question.threadKey ? [question.threadKey] : []);
        for (const key of deliverKeys) {
          this.store.ackUndelivered(key);
          this.store.resetAttempts(key);
        }
        delivery = await this.resumeAll(question, RETRY_DELIVERY, settling, { startedAt, deadlineAt });
      }
      // An owner answer to the agent's own question, or "retry"/"Retry" after the owner
      // fixed a login/disk/access/overload blocker, is an explicit instruction: every mode.
      const retry = ((["infra", "limit", "stuck"].includes(question.kind) || question.meta?.wall === "true") && lowerAnswer === "retry")
        || Boolean(switchedTier)
        || (Boolean(switchedModel) && !switchedModel.alreadyResumed)
        || isSessionErrorRetry;
      if (switchedModel?.alreadyResumed) {
        delivery = {
          status: "sent",
          route: "paseo-failover",
          detail: `Handed off to ${switchedModel.provider}/${switchedModel.model}${switchedModel.successorKey ? ` (${switchedModel.successorKey})` : ""}`
        };
      }
      if ((question.kind === "agent-ask" || inlineCardAnswer || retry) && question.threadKey && answer !== "open thread") {
        let deliveredChoice = answer;
        if (inlineCardAnswer && Array.isArray(question.meta?.labels) && question.meta.labels.length > 0) {
          if (question.meta.labels.includes(answer)) {
            deliveredChoice = answer;
          } else {
            const numbered = /^([1-4])\.\s/.exec(String(answer ?? ""));
            const byIndex = numbered ? question.meta.labels[Number(numbered[1]) - 1] : null;
            if (typeof byIndex === "string" && byIndex.trim()) {
              deliveredChoice = byIndex;
            } else {
              const prefix = String(answer ?? "").replace(/…$/, "").trim();
              const matches = prefix ? question.meta.labels.filter((label) => label.startsWith(prefix)) : [];
              if (matches.length === 1) deliveredChoice = matches[0];
            }
          }
        }
        const message = switchedModel
          ? buildModelRecoveryResumeMessage(switchedModel)
          : switchedTier
            ? (switchedTier === "priority" ? SWITCHED_FAST_DELIVERY : SWITCHED_NORMAL_DELIVERY)
            : isSessionErrorRetry
              ? SESSION_ERROR_RETRY_PROMPT
              : (retry ? RETRY_DELIVERY : ownerDelivery(deliveredChoice));
        const sent = await this.deliverToAsker(question, answer, message, { deadlineAt, startedAt, settling, ownerChoice: retry ? null : deliveredChoice, progress, queueIfBusy: true });
        if (sent.queuedBehindTurn) {
          // Answered now; the queued message stays linked to this card and
          // puts it back if it never reaches the agent (#384).
          const answered = this.store.answerQuestion(id, answer);
          this.resolveOutreach(question, answer, "acted");
          this.applyOverride(question, answer);
          this.recordOwnerActivity();
          this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer, now: this.now() }));
          this.emitFleet("question-answered");
          return { question: answered ?? this.store.question(id), delivery: sent.delivery };
        }
        if (sent.queued) {
          this.resolveOutreach(question, answer, "acted");
          this.applyOverride(question, answer);
          this.recordOwnerActivity();
          this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer, now: this.now() }));
          return { question: sent.queued, delivery: sent.delivery };
        }
        delivery = sent.delivery;
      }
      // A background resume can fail while the others are still sending;
      // the group closes only once every thread has it.
      if (delivery?.status === "sent" && question.kind === "limit" && answer === "added") {
        const stored = this.store.question(id);
        // A tick may have resolved the group mid-send; only an open one counts.
        if (stored?.status === "open" && (stored.threadKeys ?? question.threadKeys ?? []).some((key) => !(stored.deliveredThreadKeys ?? []).includes(key))) {
          delivery = { ...delivery, status: "blocked", detail: "a resume failed before it reached its thread; answer again to retry" };
        }
      }
      // A failed or unreachable delivery remains actionable on every surface.
      if (delivery && delivery.status !== "sent") {
        this.reopenIfUndelivered(id, settling, answer);
        const agentBound = question.kind === "agent-ask" || question.kind === "undelivered-handoff" || inlineCardAnswer || retry;
        return { question: agentBound ? this.noteUndeliveredAnswer(id, answer, delivery) : this.store.question(id), delivery };
      }
      if (answer === "open thread") return { question, delivery: { status: "blocked", route: null, detail: "Answer in the original thread, then scan again." } };
      const answered = this.store.answerQuestion(id, answer);
      this.recordOwnerActivity();
      this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer, now: this.now() }));
      try {
        if (typeof this.runtime?.memory?.remember === "function") {
          const slice = classifyQuestionSlice(question);
          const normalizedAnswer = String(answer ?? "").trim().toLowerCase();
          const affirmative = AFFIRMATIVE_ANSWERS.has(normalizedAnswer);
          const repoTag = question.contextSnapshot?.repo || question.project || "general";
          const safeTitle = clampText(redactSecrets(String(question.title ?? question.id)), 180);
          const safeAnswer = clampText(redactSecrets(String(answer ?? "")), 140);
          this.runtime.memory.remember(
            {
              source: "supervisor-decision",
              kind: "supervisor-decision",
              scope: "main",
              content: `Owner Supervisor decision (${slice ?? question.kind ?? "decision"}) on ${repoTag}: "${safeTitle}" -> "${safeAnswer}"`,
              tags: ["supervisor-decision", slice ?? question.kind ?? "decision", String(repoTag).toLowerCase()].filter(Boolean),
              specificity: 0.7,
              repetition: slice ? 0.6 : 0.4,
              risk: question.mergeAsk || question.risky ? 0.85 : 0.2,
              metadata: {
                questionId: question.id,
                questionKind: question.kind ?? null,
                slice: slice ?? null,
                answer: safeAnswer,
                affirmative,
                prRef: question.prRef ?? null,
                mergeAsk: Boolean(question.mergeAsk),
                risky: Boolean(question.risky),
                recordedAt: new Date(this.now()).toISOString()
              }
            },
            { source: "supervisor-decision", strength: 0.65, tier: "medium" }
          );
        }
      } catch { /* supervisor decision memory capture never blocks owner answer */ }
      try {
        this.precedentMemory.recordOwnerDecision({
          question,
          answer,
          repo: question.contextSnapshot?.repo ?? null,
          project: question.project ?? question.contextSnapshot?.workspace ?? null,
          at: new Date(this.now()).toISOString()
        });
      } catch { /* precedent learning never blocks owner answer */ }
      this.resolveOutreach(question, answer, "acted");
      this.applyOverride(question, answer);
      this.reopenIfUndelivered(id, settling, answer);
      if (delivery?.status === "sent" && question.threadKey) {
        const targetThread = this.lastThreads.get(question.threadKey) ?? this.knownThreads.get(question.threadKey) ?? null;
        if (targetThread) this.registerFollowThroughWatch(targetThread, answer, { source: "owner-answer", question });
      }
      this.emitFleet("question-answered");
      return { question: answered, delivery };
    } catch (error) {
      // Never a bare throw to the route's catch-all ("Fleet supervisor
      // error"): the owner learns what became of the answer.
      return this.answerFailed(question, answer, error, progress);
    } finally {
      this.answering.delete(id);
    }
  }

  // An owner answer that did not reach the agent (refused, or sent with no
  // confirmation) leaves its card open saying so. Returns the question.
  noteUndeliveredAnswer(id, answer, delivery, noun = "answer") {
    const outcome = deliveryOutcome(delivery);
    const detail = clampText(String(delivery?.detail ?? "").replace(/[.;\s]+$/, ""), 160);
    const said = clampText(answer, 60);
    const note = outcome === "ambiguous"
      ? `Your ${noun} "${said}" may have reached the agent, but its turn was not confirmed. It is not sent again automatically; check the chat before answering again.`
      : outcome === "refused"
        ? `Your ${noun} "${said}" was not sent${detail ? `: ${detail}` : "."}`
        : null;
    if (note) this.store.noteQuestionDelivery(id, note);
    return this.store.question(id);
  }

  // Something threw while answering. A throw after the agent's send was
  // confirmed keeps that delivery; one while the send was in flight may
  // have landed, so it is unconfirmed and never sent again; one before it
  // sent nothing. Either way there is a receipt and a structured result.
  answerFailed(question, answer, error, progress = {}, noun = "answer") {
    const reason = clampText(redactSecrets(String(error?.message ?? error ?? "unknown error")), 140) || "unknown error";
    try { console.error(`[fleet] answer to ${question?.id ?? "question"} failed: ${reason}`); } catch { /* logging never blocks */ }
    let delivery;
    if (progress.delivery?.status === "sent") {
      delivery = progress.delivery;
    } else if (progress.dispatching || progress.delivery?.unconfirmed === true) {
      delivery = { status: "blocked", unconfirmed: true, route: progress.delivery?.route ?? null,
        detail: `the send stopped before it was confirmed (${reason}); it may have reached the agent. Not sent again so it cannot arrive twice` };
    } else {
      delivery = { status: "blocked", route: null, detail: `Supervisor error before sending (${reason}); nothing was sent` };
    }
    try {
      const action = this.store.recordAction({ threadKey: question?.threadKey ?? null, playbook: "owner-answer", questionId: question?.id ?? null,
        status: delivery.status === "sent" ? "done" : "blocked", route: delivery.route ?? null, detail: clampText(delivery.detail ?? reason, 240) });
      if (action?.id && !delivery.actionId) delivery = { ...delivery, actionId: action.id };
    } catch { /* the result still says what happened */ }
    let current = null;
    try {
      current = delivery.status === "sent" ? this.store.question(question.id) : this.noteUndeliveredAnswer(question.id, answer, delivery, noun);
    } catch { /* store unreadable: the delivery alone answers */ }
    return { question: current, delivery };
  }

  // The owner's answer or reply to the one thread that asked. A risky ask
  // goes only typed into its app. When only the typing has to wait (secure
  // input, a locked screen, the owner at the keyboard) the words are kept
  // and sent once the Mac can type, instead of handing the question back:
  // { queued } is the question, closed with them.
  syntheticPaseoThread(threadKey, question = null) {
    if (!this.config.paseo?.enabled) return null;
    const parsed = parsePaseoThreadKey(threadKey);
    if (!parsed) return null;
    const snap = question?.contextSnapshot ?? null;
    return {
      key: threadKey,
      kind: "paseo",
      id: parsed.agentId,
      title: snap?.threadTitle || "Paseo chat",
      workspace: snap?.workspace ?? null,
      repo: snap?.repo ?? null,
      branch: snap?.branch ?? null,
      agentStatus: "idle",
      archived: false,
      excluded: null,
      lastActivityAt: snap?.lastAgentAt ?? question?.createdAt ?? null,
      lastUserAt: snap?.lastUserAt ?? null,
      lastUserText: snap?.lastUserText ?? "",
      lastAgentAt: snap?.lastAgentAt ?? null,
      lastAgentText: (snap?.agentSummary ?? "").slice(-600),
      lastAgentFull: snap?.agentSummary ?? "",
      meta: {
        serverId: parsed.serverId,
        ...(snap?.paseoHasWorkspaceId
          ? { workspaceId: snap.paseoWorkspaceId ?? null }
          : (typeof snap?.paseoWorkspaceId === "string" ? { workspaceId: snap.paseoWorkspaceId } : {})),
        provider: snap?.provider ?? "paseo",
        paseoCwd: snap?.paseoCwd ?? null,
        aliases: Array.isArray(snap?.aliases) ? snap.aliases : [],
        conversation: Array.isArray(snap?.recentMessages) ? snap.recentMessages : []
      }
    };
  }

  syntheticWorkbenchThread(threadKey, question = null) {
    if (this.config.workbench?.enabled === false) return null;
    const parsed = parseWorkbenchThreadKey(threadKey);
    if (!parsed) return null;
    const snap = question?.contextSnapshot ?? null;
    return {
      key: threadKey,
      kind: "workbench",
      id: parsed.sessionId,
      title: snap?.threadTitle || "Workbench session",
      workspace: snap?.workspace ?? "Workbench",
      project: snap?.workspace ?? "Workbench",
      repo: snap?.repo ?? null,
      branch: snap?.branch ?? null,
      agentStatus: "idle",
      archived: false,
      excluded: null,
      lastActivityAt: snap?.lastAgentAt ?? question?.createdAt ?? null,
      lastUserAt: snap?.lastUserAt ?? null,
      lastUserText: snap?.lastUserText ?? "",
      lastAgentAt: snap?.lastAgentAt ?? null,
      lastAgentText: (snap?.agentSummary ?? "").slice(-600),
      lastAgentFull: snap?.agentSummary ?? "",
      meta: {
        app: "workbench",
        workbenchSessionId: parsed.sessionId,
        ...(question?.meta?.cardId?.startsWith("wb-")
          ? { pendingCard: { app: "workbench", cardId: question.meta.cardId, inboxId: question.meta.cardId.slice(3) } }
          : {}),
        conversation: Array.isArray(snap?.recentMessages) ? snap.recentMessages : []
      }
    };
  }

  syntheticCodingThread(threadKey, question = null) {
    const rawKey = String(threadKey ?? "").trim();
    if (!rawKey.startsWith("coding:")) return null;
    const cid = rawKey.slice("coding:".length).trim();
    if (!cid) return null;
    const codingStore = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
    const chat = codingStore?.getChat?.(cid) ?? null;
    if (!chat) return null;
    const snap = question?.contextSnapshot ?? null;
    const archived = Boolean(chat.archivedAt);
    const cwd = chat.executionBinding?.cwd ?? chat.metadata?.cwd ?? null;
    return {
      key: rawKey,
      kind: "coding",
      id: cid,
      title: chat.title || snap?.threadTitle || "OpenAGI chat",
      workspace: snap?.workspace ?? null,
      repo: snap?.repo ?? null,
      branch: chat.branch ?? snap?.branch ?? null,
      cwd,
      agentStatus: chat.status === "running" ? "running" : "idle",
      live: !archived,
      archived,
      excluded: null,
      prRefs: Array.isArray(chat.prRefs) ? [...chat.prRefs] : (question?.prRef ? [question.prRef] : []),
      lastActivityAt: chat.lastEventAt ?? snap?.lastAgentAt ?? chat.updatedAt ?? question?.createdAt ?? null,
      lastUserAt: snap?.lastUserAt ?? null,
      lastUserText: snap?.lastUserText ?? "",
      lastAgentAt: snap?.lastAgentAt ?? null,
      lastAgentText: (snap?.agentSummary ?? chat.lastMessagePreview ?? "").slice(-600),
      lastAgentFull: snap?.agentSummary ?? chat.lastMessagePreview ?? "",
      meta: {
        app: "coding",
        chatId: cid,
        provider: chat.executionBinding?.provider ?? chat.provider ?? snap?.provider ?? null,
        cwd,
        hostNodeId: chat.executionBinding?.hostNodeId ?? chat.hostNodeId ?? "local",
        transferredFrom: chat.executionBinding?.transferredFrom ?? null,
        transferredExternalRef: chat.executionBinding?.transferredExternalRef ?? null,
        conversation: Array.isArray(snap?.recentMessages) ? snap.recentMessages : []
      }
    };
  }

  // progress: filled in for the caller's error handling. dispatching while
  // the executor has the message (a throw then may have sent it), delivery
  // once it reports.
  async deliverToAsker(question, answer, message, { deadlineAt = null, startedAt = Date.now(), settling = [], queueMax, ownerChoice = null, progress = {}, queueIfBusy = false } = {}) {
    if (this.isStaleGoalGateQuestion(question)) {
      return {
        delivery: {
          status: "blocked",
          route: null,
          detail: "Stale goal-gate question: the goal or PR no longer matches this approval; nothing was sent."
        }
      };
    }
    const thread = this.lastThreads.get(question.threadKey)
      ?? this.knownThreads.get(question.threadKey)
      ?? this.syntheticPaseoThread(question.threadKey, question)
      ?? this.syntheticWorkbenchThread(question.threadKey, question)
      ?? this.syntheticCodingThread(question.threadKey, question);
    const deliveryState = thread ? await this.probeDelivery({ deadlineAt }) : null;
    const risky = riskyQuestion(question);
    const chosen = thread ? chooseRoute(thread, this.mode === "auto" ? "auto" : "propose", deliveryState) : null;
    const route = risky && chosen && !DIRECT_OWNER_ROUTES.has(chosen) ? null : chosen;
    const expectedPermissionId = question?.meta?.paseoPermissionId
      ?? (question?.meta?.app === "paseo" && String(question?.meta?.cardId ?? "").startsWith("permission-") ? question.meta.cardId : null);
    // queueIfBusy (an answer to the agent's own ask): a Paseo agent mid-turn
    // gets it once that turn ends, as any owner message to it does, instead
    // of steering into the running turn. An open prompt is still answered
    // directly (deliverPaseo answers it before it checks for a running turn).
    const queueBehindTurn = queueIfBusy && route === "paseo-send" && thread?.kind === "paseo";
    // Owner messages already waiting for this chat go first: an answer is
    // appended behind them (FIFO), never sent ahead of them. Not a prompt's
    // own answer, which must reach its open prompt directly.
    const behindBacklog = queueBehindTurn && !expectedPermissionId && this.store.queuedOwnerMessages(thread.key).length > 0;
    // Linked to the card: if it never reaches the agent (expired, chat
    // archived, send failed or unconfirmed), the card comes back (#384).
    // Plain prose in the queue: never read as the answer to a prompt that
    // opens meanwhile (the drain holds while one is open).
    const queueAnswer = (why) => {
      const queued = this.store.enqueueOwnerMessage({ threadKey: thread.key, message, source: "owner-answer", questionId: question.id, questionAnswer: answer });
      const detail = queued
        ? `${why}; your answer is queued and goes to it once the agent is free.`
        : `${why} and your answer could not be queued (queue full or disk write failed); nothing was sent.`;
      const action = this.store.recordAction({ threadKey: thread.key, playbook: "owner-answer", questionId: question.id, status: queued ? "queued" : "blocked", route: "paseo-queue", detail });
      if (!queued) return { delivery: { status: "blocked", route: "paseo-queue", actionId: action?.id ?? null, detail } };
      this.scheduleQueuedOwnerMessageDrain();
      return { queuedBehindTurn: true, delivery: { status: "queued", queued: true, queueId: queued.id ?? null, route: "paseo-queue", actionId: action?.id ?? null, detail } };
    };
    if (behindBacklog) return queueAnswer("Earlier messages to this agent are still queued");
    let delivery;
    if (!thread || !route) {
      const downgradedByRisk = Boolean(risky && chosen && !route);
      const detail = !thread || !downgradedByRisk ? this.noRouteDetail(thread, deliveryState)
        : typesLater(thread, deliveryState) ? RISKY_WAITS : RISKY_NO_ROUTE;
      delivery = { status: "blocked", route: null, detail };
    } else {
      progress.dispatching = true;
      delivery = await this.executor.deliver({ thread, message, route, playbook: "owner-answer", spentMs: Date.now() - startedAt, deadlineAt, ownerChoice, expectedPermissionId, ...(queueBehindTurn ? { queue: true } : {}), ...(risky ? { typedOnly: true } : {}) });
      progress.dispatching = false;
      progress.delivery = delivery;
      if (queueBehindTurn && delivery?.status === "busy") return queueAnswer("The agent is mid-turn");
      if ((delivery.route ?? route) === "computer-use") this.noteUiResult(thread, delivery);
      if (delivery.done) settling.push(delivery.done.then((reached) => (reached ? null : thread.key)));
      // Starts the cooldown but does not spend the no-progress nudge budget.
      this.store.recordNudge(thread.key, { playbook: "owner-answer", route: delivery.route ?? route, status: delivery.status === "sent" ? "owner-answer" : delivery.status , ...certaintyOf(delivery) });
    }
    const waits = typingWaits(thread, route, deliveryState, delivery) || (risky && !route && typesLater(thread, deliveryState));
    if (thread && delivery.status !== "sent" && waits) {
      // A tick may have closed the question meanwhile; only a stored answer is "saved".
      const queued = this.store.queueAnswer(question.id, answer, message, { typedOnly: risky, ...(queueMax ? { messageMax: queueMax } : {}) });
      if (queued) return { queued, delivery: { status: "queued", route: null, detail: `Saved. It goes to the agent once the Mac can type (${delivery.detail}).` } };
    }
    return { delivery };
  }

  // The owner's own words to the agent that asked ("Owner says: ..."), for
  // a question canReplyTo allows. Sent or kept for when the Mac can type
  // closes it; blocked or failed leaves it open. null: closed, or no reply.
  // Partial answers to an ask with several questions, sent to the agent as
  // one plain-text reply. Each item records queued / delivered / failed;
  // skipped and unanswered items stay open, and the question closes only
  // when every item has been delivered. Owner precedents are not recorded
  // from these answers, and nothing here merges, deploys or approves a
  // permission: the agent is told so in the reply.
  async answerQuestionItems(question, card, { items = null, skip = null, deadlineAt = null } = {}) {
    // One submission per ask at a time: a second device's concurrent send
    // waits its turn instead of passing the same state check.
    if (this.answering.has(question.id)) {
      return { ok: false, kind: "answer_items", status: "busy", detail: "Answers for this card are already being sent; try again in a moment." };
    }
    this.answering.add(question.id);
    try {
      return await this._answerQuestionItems(question, card, { items, skip, deadlineAt });
    } finally {
      this.answering.delete(question.id);
    }
  }

  async _answerQuestionItems(question, card, { items = null, skip = null, deadlineAt = null } = {}) {
    const all = Array.isArray(card?.questionItems) ? card.questionItems : [];
    // Only items still open (unanswered, skipped, failed) can be answered or
    // skipped: a stale device can't resend or downgrade a delivered or
    // queued item.
    const saved = this.store.question(question.id)?.meta?.itemAnswers ?? {};
    const isOpen = (itemId) => !["delivered", "queued"].includes(saved?.[itemId]?.status);
    const tooLong = (Array.isArray(items) ? items : []).find((it) => typeof it?.answer === "string" && it.answer.length > ITEM_ANSWER_MAX);
    if (tooLong) {
      return { ok: false, kind: "answer_items", status: "blocked",
        detail: `An answer is too long (${tooLong.answer.length} characters; the limit is ${ITEM_ANSWER_MAX}). Shorten it or send the details in the chat; nothing was sent.` };
    }
    // The card shows answers redacted. An unchanged retry of a kept answer
    // (its redacted display text) resends the stored original, never the
    // redacted text.
    const canonical = (it) => {
      const kept = saved?.[it.itemId]?.answer;
      return typeof kept === "string" && kept !== it.answer && redactSecrets(kept) === it.answer ? { ...it, answer: kept } : it;
    };
    const answers = (Array.isArray(items) ? items : []).filter((it) => it && typeof it.answer === "string" && it.answer.trim() && isOpen(it.itemId)).map(canonical);
    const skipped = (Array.isArray(skip) ? skip : []).filter((itemId) => isOpen(itemId));
    const composed = composeItemsReply(all, { answers, skipped });
    if (!composed) return { ok: false, kind: "answer_items", status: "blocked", detail: "Answer or skip at least one question." };
    const skipUpdates = Object.fromEntries(composed.skipped.map((itemId) => [itemId, { status: "skipped" }]));
    if (!composed.answered.length) {
      this.store.recordQuestionItemAnswers(question.id, skipUpdates, { defs: all.map(({ state: _state, ...item }) => item), total: card?.questionItemsSummary?.totalQuestions ?? null });
      this.emitFleet("card-items-skipped");
      return { ok: true, kind: "answer_items", status: "skipped", detail: "Skipped questions stay open.", items: this.questionItemStates(question.id, all) };
    }
    const targetKey = card?.threadKey ?? question.threadKey ?? null;
    if (!targetKey) return { ok: false, kind: "answer_items", status: "blocked", detail: "No coding session is linked to this card." };
    // Linked to the question and its items, so a queued reply settles them
    // when it is sent or fails (never assumed delivered).
    // An idempotency key ties an unconfirmed send to its handoff, so it is
    // never sent again and settles when its turn is confirmed.
    // A retry after a confirmed non-delivery is a new attempt with its own
    // handoff; the same attempt (queued, unconfirmed) keeps one identity.
    const attempt = Math.max(0, ...composed.answered.map((itemId) => Number(saved?.[itemId]?.attempts) || 0));
    const handoffKey = `items:${question.id}:${shortHash(composed.text)}:${attempt}`;
    const sent = await this.sendOwnerMessage(targetKey, composed.text, { deadlineAt, idempotencyKey: handoffKey, questionId: question.id, questionAnswer: composed.text, questionItemIds: composed.answered });
    const delivery = sent?.delivery ?? null;
    // "sent" with a background turn still starting (delivery.done), or
    // accepted but unconfirmed: not delivered yet, and never resent.
    const pendingBackground = delivery?.status === "sent" && typeof delivery?.done?.then === "function";
    const unconfirmed = delivery?.unconfirmed === true;
    const status = unconfirmed || pendingBackground || delivery?.status === "queued"
      ? "queued"
      : delivery?.status === "sent" ? "delivered" : "failed";
    const statusDetail = unconfirmed
      ? "Accepted but not confirmed yet; not sent again so it can't arrive twice."
      : pendingBackground ? "Sent; waiting for the agent's turn to start." : (delivery?.detail ?? null);
    const answerById = new Map(answers.map((it) => [it.itemId, it.answer.trim()]));
    const updates = { ...skipUpdates };
    for (const itemId of composed.answered) {
      // Every queued answer keeps its handoff link (unconfirmed, or held for
      // an offline host), so it settles when that handoff does.
      updates[itemId] = { status, answer: answerById.get(itemId) ?? null, detail: statusDetail, ...(status === "queued" ? { handoffKey } : {}), ...(pendingBackground ? { background: true } : {}) };
    }
    this.store.recordQuestionItemAnswers(question.id, updates, { defs: all.map(({ state: _state, ...item }) => item), total: card?.questionItemsSummary?.totalQuestions ?? null });
    if (status !== "failed") this.recordOwnerActivity();
    if (pendingBackground) {
      const link = { questionId: question.id, itemIds: composed.answered, questionAnswer: composed.text };
      delivery.done.then((reached) => this.settleQuestionItems(link, reached ? "delivered" : "failed", reached ? null : "The agent's turn did not start; nothing reached it. The answer is kept to retry."))
        .catch(() => this.settleQuestionItems(link, "failed", "The agent's turn did not start; the answer is kept to retry."));
    }
    this.closeQuestionIfAllItemsDelivered(question.id, composed.text);
    const states = this.questionItemStates(question.id, all);
    this.emitFleet("card-items-answered");
    return {
      ok: status !== "failed",
      kind: "answer_items",
      status,
      detail: status === "failed"
        ? (sent?.delivery?.detail ?? "Could not deliver the answers; they are kept to retry.")
        : `${composed.answered.length} answer${composed.answered.length === 1 ? "" : "s"} ${status === "queued" ? "queued for" : "delivered to"} the agent.`,
      delivery: sent?.delivery ?? null,
      items: states
    };
  }

  // A queued item reply was sent (delivered) or not (failed, answer kept).
  settleQuestionItems(link, status, detail = null) {
    const question = this.store.question(link?.questionId);
    if (!question || question.status !== "open") return;
    const saved = question.meta?.itemAnswers ?? {};
    const updates = {};
    for (const itemId of link.itemIds ?? []) {
      if (saved[itemId]?.status !== "queued") continue;
      updates[itemId] = { status, answer: saved[itemId].answer ?? null, detail };
    }
    if (!Object.keys(updates).length) return;
    this.store.recordQuestionItemAnswers(question.id, updates);
    this.closeQuestionIfAllItemsDelivered(question.id, link.questionAnswer ?? null);
    this.emitFleet(status === "delivered" ? "card-items-delivered" : "card-items-undelivered");
  }

  // Queued item answers held in a handoff (offline host, unconfirmed send)
  // follow that handoff: delivered when it is, failed (answer kept) when it
  // ends any other way; still waiting stays queued.
  reconcileItemHandoffs() {
    const pending = new Set(["waiting", "queued", "unconfirmed"]);
    for (const question of this.store.openQuestions()) {
      const saved = question.meta?.itemAnswers ?? {};
      // A background send whose settlement callback died with an earlier
      // process can't be confirmed: it becomes actionable again, flagged as
      // possibly delivered so the owner checks before resending.
      const orphaned = Object.entries(saved)
        .filter(([, entry]) => entry?.status === "queued" && entry.background === true && (Date.parse(entry.at ?? "") || 0) < this._processStartedAtMs)
        .map(([itemId]) => itemId);
      if (orphaned.length) {
        this.settleQuestionItems({ questionId: question.id, itemIds: orphaned }, "failed",
          "Delivery couldn't be confirmed after OpenAGI restarted; it may have reached the agent. Check the chat before sending it again.");
      }
      const byKey = new Map();
      for (const [itemId, entry] of Object.entries(saved)) {
        if (entry?.status !== "queued" || typeof entry.handoffKey !== "string") continue;
        byKey.set(entry.handoffKey, [...(byKey.get(entry.handoffKey) ?? []), itemId]);
      }
      for (const [key, itemIds] of byKey) {
        const handoff = this.handoffs.get(key);
        if (!handoff || pending.has(handoff.status)) continue;
        if (handoff.status === "delivered") {
          this.settleQuestionItems({ questionId: question.id, itemIds }, "delivered");
        } else {
          this.settleQuestionItems({ questionId: question.id, itemIds }, "failed",
            clampText(`Not delivered (${handoff.status}${handoff.detail ? `: ${handoff.detail}` : ""}). The answer is kept to retry.`, 240));
        }
      }
    }
  }

  // An unconfirmed item reply was later confirmed delivered.
  settleItemsForHandoff(handoffKey) {
    if (!String(handoffKey ?? "").startsWith("items:")) return;
    for (const question of this.store.openQuestions()) {
      const saved = question.meta?.itemAnswers ?? {};
      const itemIds = Object.entries(saved).filter(([, v]) => v?.handoffKey === handoffKey).map(([k]) => k);
      if (itemIds.length) this.settleQuestionItems({ questionId: question.id, itemIds }, "delivered");
    }
  }

  // Closes a multi-question ask only once every item's answer was delivered
  // (not merely queued). Marked so it never becomes an owner precedent.
  closeQuestionIfAllItemsDelivered(questionId, answerText) {
    const question = this.store.question(questionId);
    if (!question || question.status !== "open") return false;
    // Read from the ask's own questions and answers, saved once answering
    // starts, never from the deck: a card snoozed by Later is off the deck
    // while the answers queued before it still settle. (The deck's card uses
    // the same saved questions.)
    const savedDefs = Array.isArray(question.meta?.questionItemDefs) && question.meta.questionItemDefs.length >= 2
      ? question.meta.questionItemDefs
      : null;
    const card = savedDefs ? null : (this.getState().cards ?? []).find((c) => c.questionId === questionId) ?? null;
    const saved = savedDefs
      ? withItemState(savedDefs, question.meta?.itemAnswers ?? {}, { totalQuestions: question.meta?.questionItemsTotal ?? null })
      : { items: Array.isArray(card?.questionItems) ? card.questionItems : [], summary: card?.questionItemsSummary ?? null };
    const items = saved.items;
    if (items.length < 2 || !items.every((it) => it.state?.status === "delivered")) return false;
    // More questions than the walkthrough shows: answering those shown does
    // not answer the rest.
    if (saved.summary?.truncated) return false;
    this.store.markQuestionNoPrecedent(questionId);
    this.store.answerQuestion(questionId, answerText || `${items.length} questions answered`);
    this.resolveOutreach(question, "reply", "acted");
    return true;
  }

  questionItemStates(questionId, items) {
    const saved = this.store.question(questionId)?.meta?.itemAnswers ?? {};
    return withItemState(items.map(({ state: _state, ...item }) => item), saved).items;
  }

  async replyQuestion(id, reply, { deadlineAt = null } = {}) {
    const startedAt = Date.now();
    const text = String(reply ?? "").trim();
    if (!text || text.length > REPLY_MAX || this.answering.has(id)) return null;
    const question = this.store.question(id);
    if (!question || question.status !== "open" || !canReplyTo(question)) return null;
    if (this.isStaleGoalGateQuestion(question)) {
      this.resolveOutreach(question, "dismiss", "superseded");
      const dismissed = this.dismissQuestion(id);
      return {
        question: dismissed ?? this.store.question(id),
        delivery: {
          status: "blocked",
          route: null,
          detail: "Stale goal-gate question: the goal or PR no longer matches this approval; nothing was sent."
        }
      };
    }
    this.answering.add(id);
    this.ownerAnsweredAt.set(question.threadKey, this.now());
    const progress = {};
    try {
      const settling = [];
      const message = ownerReply(text);
      const sent = await this.deliverToAsker(question, text, message, { deadlineAt, startedAt, settling, queueMax: message.length, progress, queueIfBusy: true });
      if (sent.queuedBehindTurn) {
        const answered = this.store.answerQuestion(id, text);
        this.resolveOutreach(question, "reply", "acted");
        this.recordOwnerActivity();
        this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer: text, now: this.now() }));
        this.emitFleet("question-answered");
        return { question: answered ?? this.store.question(id), delivery: sent.delivery };
      }
      // A free reply is no option: no override (a "stop" typed to a stuck
      // thread must not mute it).
      if (sent.queued) {
        this.resolveOutreach(question, "reply", "acted");
        this.recordOwnerActivity();
        this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer: text, now: this.now() }));
        return { question: sent.queued, delivery: sent.delivery };
      }
      if (sent.delivery.status !== "sent") {
        return { question: this.noteUndeliveredAnswer(id, text, sent.delivery, "reply"), delivery: sent.delivery };
      }
      const answered = this.store.answerQuestion(id, text);
      this.recordOwnerActivity();
      this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer: text, now: this.now() }));
      try {
        this.precedentMemory.recordOwnerDecision({
          question,
          directive: text,
          repo: question.contextSnapshot?.repo ?? null,
          project: question.project ?? question.contextSnapshot?.workspace ?? null,
          at: new Date(this.now()).toISOString()
        });
      } catch { /* precedent learning never blocks owner reply */ }
      this.resolveOutreach(question, "reply", "acted");
      if (question.threadKey) {
        const targetThread = this.lastThreads.get(question.threadKey) ?? this.knownThreads.get(question.threadKey) ?? null;
        if (targetThread) this.registerFollowThroughWatch(targetThread, text, { source: "owner-reply", question });
      }
      // The store keeps the reply clamped; a failed background send reopens
      // the question only while that stored answer stands.
      this.reopenIfUndelivered(id, settling, answered?.answer ?? text);
      this.emitFleet("question-answered");
      return { question: answered ?? this.store.question(id), delivery: sent.delivery };
    } catch (error) {
      return this.answerFailed(question, text, error, progress, "reply");
    } finally {
      this.answering.delete(id);
    }
  }

  async answerWithCustomText(id, rawText, options = {}) {
    const startedAt = Date.now();
    const { deadlineAt = null, images = null, fallbackThreadKey = null } = options ?? {};
    const text = String(rawText ?? "").trim();
    if (!text || text.length > REPLY_MAX || this.answering.has(id)) return null;
    const question = this.store.question(id);
    if (!question || question.status !== "open") return null;
    try {
      this.activeWork?.recordOwnerAck?.({ threadKey: question.threadKey ?? fallbackThreadKey ?? null, prRef: question.prRef ?? null });
    } catch { /* non-fatal */ }

    // Preserve MERGE_ANSWER_RE safety guard on ready / mergeAsk cards so a typed
    // "merge" never silently closes the card without live GitHub merge checks.
    if ((question.kind === "ready" || question.mergeAsk === true) && question.prRef && MERGE_ANSWER_RE.test(text)) {
      const detail = `Not merged: "${clampText(text, 40)}" is not sent as an answer, so ${question.prRef} was not merged and this card stays open. Use Merge on the card: it checks the PR live on GitHub first.`;
      this.store.recordAction({
        kind: "pr-merge",
        playbook: "merge-answer-refused",
        threadKey: question.threadKey ?? null,
        questionId: id,
        prRef: question.prRef,
        status: "blocked",
        outcome: "refused",
        haltReason: "merge_answer_not_a_merge",
        reason: detail
      });
      return {
        ok: false,
        status: "blocked",
        closed: false,
        detail,
        question: this.store.question(id),
        delivery: { status: "blocked", route: null, outcome: "refused", detail }
      };
    }

    if (this.isStaleGoalGateQuestion(question)) {
      this.resolveOutreach(question, "dismiss", "superseded");
      const dismissed = this.dismissQuestion(id);
      const detail = "Stale goal-gate question: the goal or PR no longer matches this approval; nothing was sent.";
      return {
        ok: false,
        status: "blocked",
        closed: true,
        detail,
        question: dismissed ?? this.store.question(id),
        delivery: { status: "blocked", route: null, detail }
      };
    }

    if (ALREADY_DONE_CUSTOM_ANSWER_RE.test(text)) {
      if (["completed", "session-error"].includes(question.kind) && question.threadKey) {
        this.store.markCompletionReviewed(
          question.threadKey,
          question.contextSnapshot?.lastAgentAt ?? question.lastAskedAt ?? question.createdAt ?? this.now()
        );
      }
      const answered = this.store.answerQuestion(id, text);
      this.resolveOutreach(question, "reply", "acted");
      this.recordOwnerActivity();
      this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer: text, now: this.now() }));
      this.emitFleet("question-answered");
      return {
        ok: true,
        status: "sent",
        closed: true,
        detail: "Acknowledged and closed.",
        question: answered ?? this.store.question(id),
        delivery: { status: "sent", route: null, detail: "Acknowledged and closed." }
      };
    }

    if (question.kind === "suggestion" && Array.isArray(question.options) && question.options.includes("Answer question")) {
      const result = await this.answerQuestion(id, "Answer question", {
        deadlineAt,
        clarification: text.slice(0, 2000)
      });
      if (!result) return null;
      return {
        ok: true,
        status: "done",
        closed: result.question?.status !== "open",
        detail: "Clarification saved on suggestion plan.",
        ...result
      };
    }

    const hasImages = Array.isArray(images) && images.length > 0;
    const targetThreadKey = question.threadKey || fallbackThreadKey || null;

    if (targetThreadKey) {
      if (!hasImages && question.threadKey && canReplyTo(question)) {
        const replied = await this.replyQuestion(id, text, { deadlineAt });
        if (!replied) return null;
        const deliveryStatus = replied.delivery?.status ?? "done";
        const ok = !replied.delivery || ["sent", "queued"].includes(deliveryStatus);
        return {
          ok,
          status: deliveryStatus,
          closed: replied.question?.status !== "open",
          detail: replied.delivery?.detail ?? (ok ? "Delivered reply to coding session." : "Could not deliver reply."),
          ...replied
        };
      }

      this.answering.add(id);
      this.ownerAnsweredAt.set(targetThreadKey, this.now());
      const progress = {};
      try {
        if (hasImages) {
          const sent = await this.sendOwnerMessage(targetThreadKey, text, {
            deadlineAt,
            questionId: question.id,
            questionAnswer: text,
            images
          });
          const deliveredOk = ["sent", "queued"].includes(sent?.delivery?.status);
          if (deliveredOk) {
            const answered = this.store.answerQuestion(id, text);
            this.resolveOutreach(question, "reply", "acted");
            this.recordOwnerActivity();
            this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer: text, now: this.now() }));
            this.emitFleet("question-answered");
            return {
              ok: true,
              status: sent.delivery.status,
              closed: true,
              detail: sent.delivery.detail ?? "Delivered reply to coding session.",
              question: answered ?? this.store.question(id),
              delivery: sent.delivery
            };
          }
          const noted = sent?.delivery ? this.noteUndeliveredAnswer(id, text, sent.delivery, "reply") : this.store.question(id);
          return {
            ok: false,
            status: sent?.delivery?.status ?? "blocked",
            closed: false,
            detail: sent?.delivery?.detail ?? "Could not deliver reply.",
            question: noted,
            delivery: sent?.delivery ?? null
          };
        }

        const settling = [];
        const message = ownerReply(text);
        const deliveryQuestion = question.threadKey ? question : { ...question, threadKey: targetThreadKey };
        const sent = await this.deliverToAsker(deliveryQuestion, text, message, {
          deadlineAt,
          startedAt,
          settling,
          queueMax: message.length,
          progress,
          queueIfBusy: true
        });
        if (sent.queuedBehindTurn) {
          const answered = this.store.answerQuestion(id, text);
          this.resolveOutreach(question, "reply", "acted");
          this.recordOwnerActivity();
          this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer: text, now: this.now() }));
          this.emitFleet("question-answered");
          return {
            ok: true,
            status: sent.delivery?.status ?? "queued",
            closed: true,
            detail: sent.delivery?.detail ?? "Queued reply for coding session.",
            question: answered ?? this.store.question(id),
            delivery: sent.delivery
          };
        }
        if (sent.queued) {
          this.resolveOutreach(question, "reply", "acted");
          this.recordOwnerActivity();
          this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer: text, now: this.now() }));
          this.emitFleet("question-answered");
          return {
            ok: true,
            status: sent.delivery?.status ?? "queued",
            closed: true,
            detail: sent.delivery?.detail ?? "Saved reply for delivery.",
            question: sent.queued,
            delivery: sent.delivery
          };
        }
        if (sent.delivery?.status === "sent") {
          const answered = this.store.answerQuestion(id, text);
          this.recordOwnerActivity();
          this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer: text, now: this.now() }));
          try {
            this.precedentMemory.recordOwnerDecision({
              question,
              directive: text,
              repo: question.contextSnapshot?.repo ?? null,
              project: question.project ?? question.contextSnapshot?.workspace ?? null,
              at: new Date(this.now()).toISOString()
            });
          } catch { /* precedent learning never blocks owner reply */ }
          this.resolveOutreach(question, "reply", "acted");
          const targetThread = this.lastThreads.get(targetThreadKey) ?? this.knownThreads.get(targetThreadKey) ?? null;
          if (targetThread) this.registerFollowThroughWatch(targetThread, text, { source: "owner-reply", question });
          this.reopenIfUndelivered(id, settling, answered?.answer ?? text);
          this.emitFleet("question-answered");
          return {
            ok: true,
            status: "sent",
            closed: true,
            detail: sent.delivery?.detail ?? "Delivered reply to coding session.",
            question: answered ?? this.store.question(id),
            delivery: sent.delivery
          };
        }
        const noted = this.noteUndeliveredAnswer(id, text, sent.delivery, "reply");
        return {
          ok: false,
          status: sent.delivery?.status ?? "blocked",
          closed: false,
          detail: sent.delivery?.detail ?? "Could not deliver reply.",
          question: noted,
          delivery: sent.delivery
        };
      } catch (error) {
        const failed = this.answerFailed(question, text, error, progress, "reply");
        return {
          ok: false,
          status: failed?.delivery?.status ?? "failed",
          closed: failed?.question?.status !== "open",
          detail: failed?.delivery?.detail ?? String(error?.message ?? error),
          ...failed
        };
      } finally {
        this.answering.delete(id);
      }
    }

    // No threadKey linked: record the owner's custom text answer and close cleanly.
    const answered = this.store.answerQuestion(id, text);
    this.resolveOutreach(question, "reply", "acted");
    this.recordOwnerActivity();
    this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), { type: "answer", question, answer: text, now: this.now() }));
    this.emitFleet("question-answered");
    return {
      ok: true,
      status: "sent",
      closed: true,
      detail: "Recorded answer and closed.",
      question: answered ?? this.store.question(id),
      delivery: { status: "sent", route: null, detail: "Recorded answer and closed." }
    };
  }

  // A background resume reports its exit only later, one thread at a time.
  // Attached after the answer was recorded, so even an instant failure finds
  // the final state; a newer, different answer from the owner stands.
  reopenIfUndelivered(id, settling, answer) {
    for (const outcome of settling) {
      outcome
        .then((key) => { if (key) this.store.reopenQuestion(id, [key], { answer }); })
        .catch(() => { /* best-effort */ });
    }
  }

  // The owner's own words to one thread (the supervisor chat's
  // fleet_send_message, after approval). Same delivery as an owner answer:
  // on a computer-use Mac it is typed into the app, never a CLI.
  // queue: a Conductor chat busy with background tasks gets it after them
  // (its Send button) instead of now (⌘↩).
  // idempotencyKey: the owner approval this send carries out. The same
  // approval is never sent twice, and if the chat's Paseo host is offline
  // it is held (status "queued") and sent when the host is back.
  // The owner's words and files as one handoff. Text longer than a chat
  // message becomes a Markdown file (exact bytes) with a pointer message that
  // says so; nothing is split or cut. Every file must already be complete on
  // this computer, or nothing is sent.
  prepareHandoffPayload(raw, files, { noBlobSpill = false } = {}) {
    const refs = [];
    if (files !== undefined && files !== null) {
      // The owner's files count against the limit; the file a long text
      // already became (from the main) does not.
      if (!Array.isArray(files) || files.length > MAX_HANDOFF_REFS
        || files.filter((f) => !isLongTextRef(f)).length > MAX_HANDOFF_FILES) return { error: `Hand off at most ${MAX_HANDOFF_FILES} files at once; nothing was sent.` };
      for (const f of files) {
        if (!f || typeof f !== "object" || !isBlobId(f.id)) return { error: "A handed-off file reference is malformed; nothing was sent." };
        const meta = this.handoffBlobs.describe(f.id);
        if (!meta) return { error: `The file "${clampText(String(f.name ?? f.id), 80)}" never finished uploading to the fleet computer (or expired); nothing was sent. Attach it again.` };
        refs.push({ id: f.id, name: typeof f.name === "string" && f.name.trim() ? f.name.trim().slice(0, 160) : meta.name });
      }
    }
    if (raw.length > MAX_OWNER_TEXT) {
      return { error: `This message is ${raw.length.toLocaleString("en-US")} characters; the most one handoff carries is ${MAX_OWNER_TEXT.toLocaleString("en-US")}. Nothing was sent. Attach it as a file instead.` };
    }
    if (raw.length > INLINE_TEXT_MAX) {
      if (noBlobSpill) {
        return { error: "Sensitive message exceeds inline chat length limit; refusing to write secrets to local handoff blobs." };
      }
      const artifact = longTextArtifact(this.handoffBlobs, raw);
      return { text: artifact.message, files: [artifact.file, ...refs.filter((r) => r.id !== artifact.file.id)] };
    }
    return { text: raw, files: refs.length ? refs : null };
  }

  resolveProjectForThread(threadKey, thread = null) {
    const cleanKey = String(threadKey ?? "").trim();
    const org = this.store?.organization?.() ?? this.store?.organizationState?.() ?? null;
    const projects = Array.isArray(org?.projects) ? org.projects : [];
    if (!projects.length) return null;

    const assignment = cleanKey
      ? (this.store?.threadAssignment?.(cleanKey) ?? org?.threadAssignments?.[cleanKey] ?? null)
      : null;
    if (assignment?.project) {
      const assignedLower = String(assignment.project).trim().toLowerCase();
      const byAssigned = projects.find((p) => {
        const nameLower = String(p?.name ?? "").trim().toLowerCase();
        const idLower = String(p?.id ?? "").trim().toLowerCase();
        return (nameLower && nameLower === assignedLower) || (idLower && idLower === assignedLower);
      });
      if (byAssigned) return byAssigned;
    }

    const resolvedThread = thread
      ?? (cleanKey ? (this.lastThreads.get(cleanKey) ?? this.knownThreads.get(cleanKey) ?? null) : null);
    const repoLower = String(resolvedThread?.repo ?? "").trim().toLowerCase();
    if (repoLower) {
      const byRepo = projects.find((p) => {
        const projRepo = String(p?.repo ?? "").trim().toLowerCase();
        if (projRepo && projRepo === repoLower) return true;
        const matchers = Array.isArray(p?.matchers) ? p.matchers : [];
        return matchers.some((m) => String(m ?? "").trim().toLowerCase() === repoLower);
      });
      if (byRepo) return byRepo;
    }

    // Project matchers are words, not substrings of transport IDs or paths
    // (e.g. "SEO" matched every "paseo:" key and /home/dev/paseo/...).
    const hay = [
      resolvedThread?.project,
      resolvedThread?.repo,
      resolvedThread?.title,
      resolvedThread?.workspace,
      resolvedThread?.cwd
    ].filter(Boolean).join(" ").toLowerCase();
    if (!hay) return null;
    const matches = (term) => {
      const escaped = term.replace(/[.*+?^$(){|}[\]\\]/g, "\\$&");
      return new RegExp("(?:^|[^\\p{L}\\p{N}])" + escaped + "(?:$|[^\\p{L}\\p{N}])", "u").test(hay);
    };
    const exact = projects.find((p) => p?.name && p.name.trim().toLowerCase() === String(resolvedThread?.project ?? "").trim().toLowerCase());
    if (exact) return exact;

    for (const p of projects) {
      const matchers = Array.isArray(p?.matchers)
        ? p.matchers.map((m) => String(m ?? "").trim().toLowerCase()).filter(Boolean)
        : [];
      if (matchers.some(matches)) return p;
    }
    for (const p of projects) {
      const nameLower = String(p?.name ?? "").trim().toLowerCase();
      if (nameLower && nameLower.length >= 3 && matches(nameLower)) return p;
    }
    return null;
  }

  async sendOwnerMessage(threadKey, message, opts = {}) {
    const { idempotencyKey = null, resume = false } = opts ?? {};
    const raw = String(message ?? "").trim();
    const cleanKey = String(threadKey ?? "").trim();
    const isSupervisorInternal = Boolean(
      opts?.resume
      || opts?.sensitive
      || opts?.questionId
      || !raw
      || isSupervisorOwnPrompt(raw)
      || raw.startsWith(SUPERVISOR_PREFIX)
      || /^\[OpenAGI\s+supervisor\]/i.test(raw)
    );
    const priorThread = cleanKey
      ? (this.lastThreads.get(cleanKey) ?? this.knownThreads.get(cleanKey) ?? null)
      : null;
    const priorAgentTextBeforeSend = String(priorThread?.lastAgentFull || priorThread?.lastAgentTail || priorThread?.lastAgentText || "").trim();
    let matchedProject = null;
    try {
      matchedProject = this.resolveProjectForThread(cleanKey, priorThread);
    } catch { /* project lookup never blocks sends */ }

    let payloadRaw = raw;
    if (
      !isSupervisorInternal
      && opts?.skipCharterContext !== true
      && raw.length >= 15
      && !raw.includes("[Project Charter:")
      && matchedProject
    ) {
      const charterHeader = formatCharterHeaderForWorker(matchedProject);
      if (charterHeader && (raw.length + charterHeader.length + 2) < INLINE_TEXT_MAX) {
        payloadRaw = `${charterHeader}\n\n${raw}`;
      }
    }

    let text = payloadRaw;
    const prepared = this.prepareHandoffPayload(payloadRaw, opts?.files, {
      noBlobSpill: opts?.noDurableHold === true || opts?.sensitive === true
    });
    if (prepared.error) {
      const action = this.store.recordAction({ threadKey: cleanKey || null, playbook: "owner-message", status: "blocked", route: null, detail: prepared.error });
      return { delivery: { status: "blocked", route: null, detail: prepared.error, actionId: action?.id ?? null } };
    }
    text = prepared.text;
    opts = { ...(opts ?? {}), files: prepared.files };
    if (!text) return { delivery: { status: "blocked", route: null, detail: "empty message" } };
    const recordManualFollowupIfEligible = (result) => {
      if (isSupervisorInternal) {
        return;
      }
      const deliveryStatus = String(result?.delivery?.status ?? "").toLowerCase();
      const heldOffline = result?.delivery?.delivered === false
        && Boolean(this.handoffs?.waiting?.().some((entry) => entry.threadKey === (priorThread?.key ?? cleanKey)));
      if (!heldOffline && (deliveryStatus === "sent" || deliveryStatus === "queued" || deliveryStatus === "delivered")) {
        if (opts?.skipHandoffWatch !== true && cleanKey && this.handoffWatches) {
          try {
            this.handoffWatches.register({
              threadKey: priorThread?.key ?? cleanKey,
              projectName: matchedProject?.name ?? priorThread?.project ?? null,
              charterMode: matchedProject?.charter?.mode ?? null,
              ownerGoal: raw,
              baselineLastAgentAt: priorThread?.lastAgentAt ?? null,
              baselineMsgHash: priorAgentTextBeforeSend ? shortHash(priorAgentTextBeforeSend) : null,
              originMessageId: opts?.originMessageId ?? opts?.replyToMessageId ?? null,
              threadRootId: opts?.threadRootId ?? opts?.originMessageId ?? opts?.replyToMessageId ?? null,
              originTextSnippet: opts?.originTextSnippet ?? null
            });
          } catch { /* non-fatal handoff watch registration */ }
        }
      }
      if (deliveryStatus !== "sent" && deliveryStatus !== "queued") return;
      try {
        let priorAgentText = priorAgentTextBeforeSend;
        if (!priorAgentText && cleanKey.startsWith("coding:")) {
          const codingStore = this.deps?.codingStore ?? this.codingStore ?? this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
          const chatId = cleanKey.slice("coding:".length).trim();
          const tail = chatId && typeof codingStore?.readEvents === "function"
            ? (codingStore.readEvents(chatId, { limit: 12 })?.events ?? [])
            : [];
          for (let i = tail.length - 1; i >= 0; i -= 1) {
            if (tail[i]?.type === "message" && tail[i]?.role === "assistant" && tail[i]?.text) {
              priorAgentText = String(tail[i].text).trim();
              break;
            }
          }
        }
        if (priorAgentText && this.precedentMemory && typeof this.precedentMemory.recordManualOwnerFollowup === "function") {
          this.precedentMemory.recordManualOwnerFollowup({
            threadKey: priorThread?.key ?? cleanKey,
            repo: priorThread?.repo ?? "*",
            project: priorThread?.project ?? priorThread?.workspace ?? "*",
            title: priorThread?.title ?? "",
            agentText: priorAgentText,
            ownerMessage: raw
          });
        }
      } catch { /* non-fatal manual-message learning hook */ }
    };
    const key = typeof idempotencyKey === "string" && idempotencyKey.trim() ? idempotencyKey.trim().slice(0, 160) : null;
    if (key && !resume) {
      const known = this.handoffs.get(key);
      if (known) {
        if (known.status === "queued") {
          const stillQueued = this.store.queuedOwnerMessages().some(
            (item) => item.idempotencyKey === key || (Array.isArray(item.idempotencyKeys) && item.idempotencyKeys.includes(key))
          );
          if (!stillQueued) {
            const expired = handoffStaleReason(known, null, this.now()) || "queued message expired before delivery; approve again if it still applies.";
            return { delivery: handoffDelivery(this.handoffs.update(key, { status: "stale", detail: expired })) };
          }
        }
        return { delivery: handoffDelivery(known) };
      }
      this._inFlightApprovals ??= new Map();
      const inFlight = this._inFlightApprovals.get(key);
      if (inFlight) return await inFlight;
      const promise = this._deliverOwnerMessage(threadKey, text, { ...opts, key }).finally(() => {
        if (this._inFlightApprovals.get(key) === promise) this._inFlightApprovals.delete(key);
      });
      this._inFlightApprovals.set(key, promise);
      const res = await promise;
      recordManualFollowupIfEligible(res);
      return res;
    }
    const res = await this._deliverOwnerMessage(threadKey, text, { ...opts, key });
    recordManualFollowupIfEligible(res);
    return res;
  }

  async _deliverCodingThread({ thread, text, queue = false } = {}) {
    const rawKey = String(thread?.key ?? "").trim();
    const chatId = String(thread?.id ?? (rawKey.startsWith("coding:") ? rawKey.slice("coding:".length) : "")).trim();
    if (!chatId) {
      return { status: "blocked", detail: "Missing OpenAGI coding chat id." };
    }
    const chatQueue = this.runtime?.codingChatQueue ?? this.runtime?.getCodingChatQueue?.() ?? null;
    const writeRouter = this.runtime?.codingWriteRouter ?? this.runtime?.getCodingWriteRouter?.() ?? null;
    const requestId = `fleet_${Date.now()}_${randomBytes(4).toString("hex")}`;
    if (chatQueue && typeof chatQueue.enqueue === "function") {
      try {
        const enq = chatQueue.enqueue(chatId, {
          requestId,
          text,
          senderDevice: "fleet",
          sendNow: queue === false
        });
        if (typeof chatQueue.drain === "function") {
          chatQueue.drain(chatId).catch(() => {});
        }
        return {
          status: "sent",
          chatId,
          requestId: enq?.receipt?.requestId ?? requestId,
          detail: "queued via OpenAGI native coding queue"
        };
      } catch (err) {
        return {
          status: "blocked",
          detail: clampText(redactSecrets(String(err?.message ?? err ?? "coding queue error")), 180)
        };
      }
    }
    if (writeRouter && typeof writeRouter.sendTurn === "function") {
      try {
        const res = await writeRouter.sendTurn({ chatId, requestId, text, senderDevice: "fleet" });
        return {
          status: "sent",
          chatId,
          requestId,
          result: res,
          detail: "sent via OpenAGI native coding write router"
        };
      } catch (err) {
        return {
          status: "blocked",
          detail: clampText(redactSecrets(String(err?.message ?? err ?? "coding write router error")), 180)
        };
      }
    }
    return { status: "blocked", detail: "OpenAGI native coding runner is unavailable for this chat." };
  }

  resolveAnsweredQuestionsOnThread(threadKeys, answerText, { questionId = null, excludeQuestionId = null, resumeOnlyAlerts = false } = {}) {
    const keys = new Set(
      (Array.isArray(threadKeys) ? threadKeys : [threadKeys])
        .map((k) => String(k ?? "").trim())
        .filter(Boolean)
    );
    const resolved = [];
    for (const q of this.store.openQuestions()) {
      if (excludeQuestionId && q.id === excludeQuestionId) continue;
      const explicitTarget = Boolean(questionId && q.id === questionId);
      const matchesThread = Boolean(q.threadKey && keys.has(q.threadKey));
      if (!explicitTarget && !matchesThread) continue;
      if (resumeOnlyAlerts && !["completed", "session-error", "undelivered-handoff"].includes(q.kind)) {
        continue;
      }
      if (!explicitTarget) {
        // Keep explicit Hard Red Line gates open until the owner explicitly acts on that gate,
        // while immediately resolving regular policy/clarification/stuck/error questions once
        // the owner's reply is delivered to the owning session.
        const isHardGate = q.mergeAsk === true
          || q.kind === "merge"
          || q.kind === "permission"
          || q.kind === "prompt"
          || isDeployApprovalGoalGate(q)
          || q.meta?.ownerGate === "global_flag_rollout"
          || q.meta?.ownerGate === "store_submit"
          || (q.risky === true && q.kind === "approval");
        if (isHardGate) continue;
      }
      this.store.answerQuestion(q.id, answerText);
      this.resolveOutreach(q, "reply", "acted");
      resolved.push(q.id);
    }
    return resolved;
  }

  async _deliverOwnerMessage(threadKey, text, { deadlineAt = null, queue = null, images = null, files = null, recoverDisconnected = false, goalId = null, ownerChoice = null, key = null, resume = false, questionId = null, questionAnswer = null, questionItemIds = null, exactThread = false, noDurableHold = false, sensitive = false, originMessageId = null, replyToMessageId = null, threadRootId = null, originTextSnippet = null } = {}) {
    const held = (questionId ? this.questionDirective(this.store.question(questionId), "act") : null) ?? this.ownerDirective({ threadKey }, "act");
    if (held) return { delivery: { status: "blocked", route: null, detail: directiveReason(held.kind) } };
    const blockDurableText = noDurableHold === true || sensitive === true;
    const safeDurableText = sensitive === true ? "[sensitive owner handoff delivered — content redacted]" : text;
    const startedAt = Date.now();
    // Capture the approval/send-start boundary before awaiting delivery so any
    // owner cancellation written while the initial attempt is in flight makes
    // the held handoff stale rather than sending on top of it.
    const approvalStartedAt = new Date(this.now()).toISOString();
    let effectiveKey = String(threadKey ?? "").trim();
    let redirectedFrom = null;
    // Direct native OpenAGI coding:* chats deliver straight into CodingChatQueue /
    // CodingWriteRouter. While Paseo is still running and holds an active external
    // writer lock on a transferred session (e.g. Brex or an active Paseo agent),
    // bridge seamlessly through that live Paseo session instead of refusing the send.
    if (effectiveKey.startsWith("coding:")) {
      const nativeHold = this.ownerDirective({ threadKey: effectiveKey, questionId }, "act");
      if (nativeHold) return { delivery: { status: "blocked", route: null, detail: directiveReason(nativeHold.kind) } };
      const chatId = effectiveKey.slice("coding:".length).trim();
      const codingStore = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
      const chat = codingStore?.getChat?.(chatId) ?? null;
      const chatQueue = this.runtime?.codingChatQueue ?? this.runtime?.getCodingChatQueue?.() ?? null;
      const writeRouter = this.runtime?.codingWriteRouter ?? this.runtime?.getCodingWriteRouter?.() ?? null;
      const requestId = key ?? `fleet_${Date.now()}_${randomBytes(4).toString("hex")}`;
      const linkedPaseoRef = chat?.executionBinding?.transferredFrom === "paseo"
        && typeof chat?.executionBinding?.transferredExternalRef === "string"
        && chat.executionBinding.transferredExternalRef.includes(".")
        ? `paseo:${chat.executionBinding.transferredExternalRef.trim()}`
        : null;
      const transferredPaseoRef = this.config.paseo?.enabled ? linkedPaseoRef : null;

      // Preflight: if a live Paseo process currently holds the writer lock on this
      // transferred native session (or holds an active live Antigravity ACP turn),
      // route through Paseo immediately instead of letting Direct Runner refuse.
      let bridgeViaPaseo = false;
      if (transferredPaseoRef && writeRouter) {
        try {
          const nativeId = chat.executionBinding?.nativeSessionId ?? chat.metadata?.nativeSessionId ?? chat.executionBinding?.externalRef;
          const hostNodeId = chat.executionBinding?.hostNodeId ?? chat.hostNodeId ?? "local";
          const directProvider = String(chat.executionBinding?.provider ?? chat.provider ?? "").toLowerCase();
          if (nativeId && directProvider === "claude" && typeof writeRouter.readClaudeLivePeers === "function") {
            const peers = await writeRouter.readClaudeLivePeers(hostNodeId);
            bridgeViaPaseo = peers instanceof Map ? peers.has(nativeId) : (peers instanceof Set ? peers.has(nativeId) : Boolean(peers?.[nativeId]));
          } else if (nativeId && (directProvider === "codex" || directProvider === "openai") && typeof writeRouter.readCodexWriterLocks === "function") {
            const locks = await writeRouter.readCodexWriterLocks(hostNodeId);
            bridgeViaPaseo = locks instanceof Set ? locks.has(nativeId) : Boolean(locks?.[nativeId]);
          } else if (directProvider === "antigravity" || directProvider === "agy") {
            // While Paseo is running and owns the live ACP process for a transferred
            // Antigravity chat, route through Paseo so messages reach the active process.
            bridgeViaPaseo = true;
          }
        } catch { /* fall through to direct runner */ }
      }

      if (bridgeViaPaseo && transferredPaseoRef) {
        redirectedFrom = effectiveKey;
        effectiveKey = transferredPaseoRef;
      } else if (chatQueue && typeof chatQueue.enqueue === "function") {
        try {
          const enq = chatQueue.enqueue(chatId, {
            requestId,
            text,
            senderDevice: "fleet",
            sendNow: queue === false
          });
          let immediateErr = null;
          if (typeof chatQueue.drain === "function") {
            const drainPromise = Promise.resolve(chatQueue.drain(chatId)).catch((err) => { immediateErr = err; });
            await Promise.race([drainPromise, new Promise((r) => setTimeout(r, 450))]);
            if (!immediateErr && typeof chatQueue.list === "function") {
              const item = (chatQueue.list(chatId) ?? []).find((i) => i.requestId === (enq?.receipt?.requestId ?? requestId));
              if (item && ["failed_recoverable", "failed_terminal"].includes(item.status) && item.error) {
                immediateErr = new Error(item.error);
              }
            }
          }
          if (immediateErr) {
            const errMsg = String(immediateErr?.message ?? immediateErr ?? "");
            if (transferredPaseoRef && /external writer active|writer_locked|enoent/i.test(errMsg)) {
              redirectedFrom = effectiveKey;
              effectiveKey = transferredPaseoRef;
            } else {
              const detail = clampText(redactSecrets(errMsg || "coding queue error"), 180);
              const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "blocked", route: "coding-send", detail });
              return { delivery: { status: "blocked", route: "coding-send", detail, actionId: action?.id ?? null } };
            }
          } else {
            this.ownerAnsweredAt.set(effectiveKey, this.now());
            this.store.markCompletionReviewed(effectiveKey, this.now());
            this.resolveAnsweredQuestionsOnThread(
              [effectiveKey, threadKey, linkedPaseoRef, transferredPaseoRef, redirectedFrom],
              safeDurableText,
              { questionId, resumeOnlyAlerts: resume }
            );
            const action = this.store.recordAction({
              threadKey: effectiveKey,
              playbook: "owner-message",
              status: "sent",
              route: "coding-send",
              detail: "queued via OpenAGI native coding queue"
            });
            return {
              delivery: {
                status: "sent",
                route: "coding-send",
                chatId,
                requestId: enq?.receipt?.requestId ?? requestId,
                receipt: enq?.receipt ?? null,
                actionId: action?.id ?? null
              }
            };
          }
        } catch (err) {
          const detail = clampText(redactSecrets(String(err?.message ?? err ?? "coding queue error")), 180);
          const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "blocked", route: "coding-send", detail });
          return { delivery: { status: "blocked", route: "coding-send", detail, actionId: action?.id ?? null } };
        }
      } else if (writeRouter && typeof writeRouter.sendTurn === "function") {
        try {
          const res = await writeRouter.sendTurn({ chatId, requestId, text, senderDevice: "fleet" });
          this.ownerAnsweredAt.set(effectiveKey, this.now());
          this.store.markCompletionReviewed(effectiveKey, this.now());
          this.resolveAnsweredQuestionsOnThread(
            [effectiveKey, threadKey, linkedPaseoRef, transferredPaseoRef, redirectedFrom],
            safeDurableText,
            { questionId, resumeOnlyAlerts: resume }
          );
          const action = this.store.recordAction({
            threadKey: effectiveKey,
            playbook: "owner-message",
            status: "sent",
            route: "coding-send",
            detail: "sent via OpenAGI native coding write router"
          });
          return {
            delivery: {
              status: "sent",
              route: "coding-send",
              chatId,
              requestId,
              result: res,
              actionId: action?.id ?? null
            }
          };
        } catch (err) {
          const errMsg = String(err?.message ?? err ?? "coding write router error");
          if (transferredPaseoRef && /external writer active|writer_locked|enoent/i.test(errMsg)) {
            redirectedFrom = effectiveKey;
            effectiveKey = transferredPaseoRef;
          } else {
            const detail = clampText(redactSecrets(errMsg), 180);
            const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "blocked", route: "coding-send", detail });
            return { delivery: { status: "blocked", route: "coding-send", detail, actionId: action?.id ?? null } };
          }
        }
      } else {
        const detail = "OpenAGI native coding runner is unavailable for this chat.";
        const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "blocked", route: "coding-send", detail });
        return { delivery: { status: "blocked", route: "coding-send", detail, actionId: action?.id ?? null } };
      }
    }
    // Dead / failed-over session guard: if this session was already failed over
    // to a live replacement and is now closed/archived/errored, redirect cleanly
    // instead of firing messages into a dead session (disabled for resumed
    // handoffs, which promise delivery to the exact approved chat).
    const initialFailover = !resume ? (this.store.providerFailoverFor?.(effectiveKey) ?? null) : null;
    if (initialFailover?.newKey && initialFailover.newKey !== effectiveKey) {
      const origThread = this.lastThreads.get(effectiveKey) ?? this.knownThreads.get(effectiveKey) ?? null;
      const origDead = Boolean(origThread && (origThread.archived || origThread.excluded === "closed" || ["error", "closed"].includes(String(origThread.agentStatus ?? "").toLowerCase())));
      if (origDead) {
        const replacement = this.lastThreads.get(initialFailover.newKey) ?? this.knownThreads.get(initialFailover.newKey) ?? null;
        if (!replacement || (!replacement.archived && !["error", "closed"].includes(String(replacement.agentStatus ?? "").toLowerCase()))) {
          // A send pinned to its approved chat (a local-file handoff) never
          // follows a failover to a replacement the owner did not approve.
          if (exactThread) {
            const detail = `the approved chat was replaced by ${String(initialFailover.newKey).slice(0, 120)} after a provider failover; not sent to the replacement. Approve the handoff again for that chat`;
            const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "blocked", route: null, detail });
            return { delivery: { status: "blocked", route: null, detail, actionId: action?.id ?? null, replacedBy: initialFailover.newKey } };
          }
          redirectedFrom = effectiveKey;
          effectiveKey = initialFailover.newKey;
        }
      }
    }
    const onThread = (q) => q.threadKey === effectiveKey || (q.threadKeys ?? []).includes(effectiveKey);
    const matchingOpen = this.store.openQuestions().find(onThread) ?? null;
    let thread = this.lastThreads.get(effectiveKey)
      ?? this.knownThreads.get(effectiveKey)
      ?? this.syntheticPaseoThread(effectiveKey, matchingOpen)
      ?? this.syntheticWorkbenchThread(effectiveKey, matchingOpen)
      ?? this.syntheticCodingThread(effectiveKey, matchingOpen);
    // Record latest owner send sequence and immediately supersede any waiting
    // offline handoffs for this thread (keyed or unkeyed, e.g. fleet page
    // replyTarget) BEFORE any await or early return (permissionPending,
    // no-route, duplicate, busy-queue) so a newer owner instruction or
    // cancellation always retires older waiting handoffs and prevents an older
    // in-flight offline attempt from queuing behind it.
    let sendSeq = null;
    if (!resume && (thread?.kind === "paseo" || effectiveKey.startsWith("paseo:"))) {
      const seqKey = thread?.key ?? effectiveKey;
      this._threadOwnerSendSeq ??= new Map();
      sendSeq = (this._threadOwnerSendSeq.get(seqKey) ?? 0) + 1;
      this._threadOwnerSendSeq.set(seqKey, sendSeq);
      this.handoffs.supersedeWaiting(seqKey, key);
      if (redirectedFrom && redirectedFrom !== seqKey) {
        this._threadOwnerSendSeq.set(redirectedFrom, (this._threadOwnerSendSeq.get(redirectedFrom) ?? 0) + 1);
        this.handoffs.supersedeWaiting(redirectedFrom, key);
      }
    }
    let refreshedPermissionState = false;
    if (thread?.meta?.blockedOnOwner === true && ["codex", "conductor"].includes(thread.kind) && typeof this.refreshThread === "function") {
      try {
        const fresh = await this.refreshThread(thread);
        if (fresh) { thread = { ...thread, ...fresh, meta: { ...(thread.meta ?? {}), ...(fresh.meta ?? {}) } }; refreshedPermissionState = true; }
      } catch { /* retain the cached permission state and fail closed */ }
    }
    const deliveryState = thread ? await this.probeDelivery({ deadlineAt }) : null;
    // A thread with an open risky ask hears the owner only typed into its
    // app, as an answer to that ask would be.
    // A risky answer kept for typing still counts: its question is closed,
    // but the agent has not heard it yet.
    const risky = this.store.openQuestions().some((q) => onThread(q) && riskyQuestion(q))
      || this.store.queuedAnswers().some((q) => onThread(q) && q.pendingDelivery?.typedOnly === true);
    // A Paseo question card is also represented as a pending permission, but
    // its free-text answer must reach deliverPaseo so that it can submit the
    // answer through the question handler. Keep the early guard for actual
    // permission prompts (and for cards that explicitly disallow free text).
    const paseoFreeTextQuestion = Boolean(
      thread?.kind === "paseo"
      && thread?.meta?.pendingCard?.items?.some((item) => item?.freeText === true)
      && !thread?.meta?.blockedOnOwner
      && !thread?.meta?.pendingPermission
    );
    // An open question card keeps its card's requestId as paseoPermissionId
    // (cardIntent), so that id alone does not mean a permission prompt on a
    // free-text question. A "permission-" card id always does.
    const permissionPending = Boolean(
      thread?.meta?.blockedOnOwner === true
      || thread?.meta?.pendingPermission
      || (thread?.meta?.pendingCard?.requestId && !paseoFreeTextQuestion)
      || (!refreshedPermissionState && ((matchingOpen?.meta?.paseoPermissionId && !paseoFreeTextQuestion) || String(matchingOpen?.meta?.cardId ?? "").startsWith("permission-")))
    );
    // A free-form handoff is not a permission answer: prose is never sent
    // into a pending prompt, where it could read as Allow/Deny. A Paseo chat
    // holds it durably behind the prompt instead (drainQueuedOwnerMessages
    // skips a chat with a pending prompt and sends once it is answered), so
    // the owner's words are never dropped while the caller is told to retry
    // with a tool that cannot resend them. Other routes, and a resumed
    // handoff (the handoff queue holds and retries it), refuse as before.
    const paseoChat = Boolean(thread && !thread.archived && (thread.kind === "paseo" || effectiveKey.startsWith("paseo:")));
    if (permissionPending && ownerChoice == null && paseoChat && !resume && !blockDurableText) {
      // Text-only evidence: with files attached, the words already being in the
      // chat says nothing about the files, so the attachment-aware delivery
      // receipts decide instead.
      const already = Array.isArray(files) && files.length ? null : sameRecentOwnerText(thread, text, this.now());
      if (already) {
        const detail = `already in this chat as your message at ${already}; not sent again`;
        const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "blocked", route: "paseo-queue", detail });
        return { delivery: { status: "blocked", route: "paseo-queue", detail, actionId: action.id, duplicate: true } };
      }
      return this.holdOwnerMessageForPaseo({ effectiveKey, thread, text, images, files, goalId, ownerChoice, key, questionId, questionAnswer, questionItemIds, approvalStartedAt, redirectedFrom, exactThread, detail: HELD_BEHIND_PERMISSION, permissionRequired: true });
    }
    if (permissionPending && ownerChoice == null) {
      const detail = blockDurableText
        ? "permission prompt pending; sensitive message was not sent or queued on disk. Answer the prompt first, then retry"
        : "permission prompt pending; message was not sent. Answer the prompt first, then retry the handoff";
      const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "blocked", route: null, detail });
      return { delivery: { status: "blocked", route: null, detail, actionId: action.id, permissionRequired: true } };
    }
    const chosen = thread ? chooseRoute(thread, this.mode === "auto" ? "auto" : "propose", deliveryState) : null;
    const route = risky && chosen && !DIRECT_OWNER_ROUTES.has(chosen) ? null : chosen;
    if (!thread || !route) {
      const downgradedByRisk = Boolean(risky && chosen && !route);
      const detail = !thread || !downgradedByRisk ? this.noRouteDetail(thread, deliveryState)
        : typesLater(thread, deliveryState) ? `${RISKY_WAITS}; send it again once the Mac can type, or approve it in the chat` : RISKY_NO_ROUTE;
      const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "blocked", route: null, detail });
      return { delivery: { status: "blocked", route: null, detail, actionId: action.id } };
    }
    // Already in the chat: the owner pasted it, or an earlier send that
    // looked lost got through. Sending it again would run it twice.
    // Text-only evidence: with files attached, the words already being in the
      // chat says nothing about the files, so the attachment-aware delivery
      // receipts decide instead.
      const already = Array.isArray(files) && files.length ? null : sameRecentOwnerText(thread, text, this.now());
    if (already) {
      const detail = `already in this chat as your message at ${already}; not sent again`;
      const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "blocked", route, detail });
      return { delivery: { status: "blocked", route, detail, actionId: action.id, duplicate: true } };
    }
    const isPaseoSend = thread.kind === "paseo" && route === "paseo-send";
    // For Paseo, default to queueing behind an active turn (unless queue: false
    // explicitly asks to steer/interrupt immediately) so we never interrupt mid-turn
    // work or spawn duplicate Continue/Resume agents.
    const effectiveQueue = blockDurableText ? false : (isPaseoSend ? (queue !== false) : (queue === true));
    const enqueueBusyPaseo = () => this.holdOwnerMessageForPaseo({ effectiveKey, thread, text, images, files, goalId, ownerChoice, key, questionId, questionAnswer, questionItemIds, approvalStartedAt, redirectedFrom, exactThread, detail: QUEUED_BEHIND_TURN });
    const pausedForHuman = Boolean(
      thread.state === "needs-human"
      || thread.requiresAttention === true
      || ["async_question", "permission", "input"].includes(String(thread.attentionReason ?? thread.meta?.attentionReason ?? "").toLowerCase())
    );
    // Preserve strict per-thread FIFO: if this Paseo session already has
    // queued ordinary messages awaiting drain, append behind that backlog
    // instead of leapfrogging dependent instructions. For resumed handoffs,
    // keep tracking in the handoff queue (return busy) instead of transferring
    // into the ordinary queue and losing approval/stale/TTL checks.
    const hasExistingQueue = isPaseoSend && this.store.queuedOwnerMessages(effectiveKey).length > 0;
    if (isPaseoSend && effectiveQueue && ownerChoice == null && (hasExistingQueue || (!pausedForHuman && ["running", "initializing"].includes(String(thread.agentStatus ?? "").toLowerCase())))) {
      if (resume) {
        return { delivery: { status: "busy", busy: true, route: "paseo-send", detail: "Paseo session is mid-turn; held handoff waits until idle." } };
      }
      return enqueueBusyPaseo();
    }
    // The owner is speaking to this thread: a judged or planned nudge in
    // flight for it is dropped, as for an owner answer.
    this.ownerAnsweredAt.set(thread.key, this.now());
    // A throw from the executor (a Paseo client failing mid-send) may have
    // sent it: unconfirmed, so this approval is never sent again.
    const delivery = await this.executor.deliver({
      thread,
      message: text,
      route,
      playbook: "owner-message",
      spentMs: Date.now() - startedAt,
      deadlineAt,
      queue: effectiveQueue,
      images,
      ...(Array.isArray(files) && files.length ? { files } : {}),
      recoverDisconnected: resume || exactThread ? false : recoverDisconnected,
      ...(risky ? { typedOnly: true } : {}),
      ...(ownerChoice != null ? { ownerChoice } : {}),
      // A prompt that opened after the last scan: the live check holds the
      // words (status busy, permissionRequired) instead of refusing them.
      ...(isPaseoSend && !resume && ownerChoice == null ? { holdOnPermission: blockDurableText ? true : "tool" } : {}),
      ...(resume || blockDurableText ? { noPermissionReply: true } : {})
    }).catch((error) => ({ status: "blocked", unconfirmed: true, route,
      detail: `the send stopped before it was confirmed (${clampText(redactSecrets(String(error?.message ?? error ?? "unknown error")), 120)}); it may have reached the agent. Not sent again so it cannot arrive twice` }));
    if (isPaseoSend && !resume && ownerChoice == null && delivery?.status === "busy" && delivery?.permissionRequired === true) {
      if (blockDurableText) {
        const detail = "permission prompt opened before send; sensitive message was not sent or queued on disk. Answer the prompt first, then retry";
        const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "blocked", route: "paseo-send", detail });
        return { delivery: { status: "blocked", route: "paseo-send", detail, actionId: action.id, permissionRequired: true } };
      }
      return this.holdOwnerMessageForPaseo({ effectiveKey, thread, text, images, files, goalId, ownerChoice, key, questionId, questionAnswer, questionItemIds, approvalStartedAt, redirectedFrom, exactThread, detail: HELD_BEHIND_PERMISSION, permissionRequired: true });
    }
    if (isPaseoSend && effectiveQueue && delivery?.status === "busy") {
      if (resume) {
        return { delivery: { status: "busy", busy: true, route: "paseo-send", detail: delivery?.detail || "Paseo session is mid-turn; held handoff waits until idle." } };
      }
      return enqueueBusyPaseo();
    }
    if ((delivery.route ?? route) === "computer-use") this.noteUiResult(thread, delivery);
    this.store.recordNudge(thread.key, { playbook: "owner-message", route: delivery.route ?? route, status: delivery.status === "sent" ? "owner-answer" : delivery.status , ...certaintyOf(delivery) });
    let followThroughWatch = null;
    if (delivery.status === "sent") {
      this.store.markCompletionReviewed(thread.key, this.now());
      const hasAsyncDeliveryDone = Boolean(delivery.done && typeof delivery.done.then === "function");
      this.resolveAnsweredQuestionsOnThread(
        [thread.key, effectiveKey, redirectedFrom],
        safeDurableText,
        {
          questionId: hasAsyncDeliveryDone ? null : questionId,
          excludeQuestionId: hasAsyncDeliveryDone ? questionId : null,
          resumeOnlyAlerts: resume
        }
      );
      // A send that recovered into a replacement session is verified on the
      // session that actually received it, not the disconnected original.
      const recovered = delivery.recoveredSession?.key ? delivery.recoveredSession : null;
      if (recovered?.key) {
        this.store.markSessionCreated?.(recovered.key, {
          source: "supervisor-recovery",
          workspace: recovered.workspace ?? thread.workspace ?? null,
          project: thread.project ?? thread.workspace ?? null,
          title: recovered.title ?? thread.title ?? null
        });
      }
      const watchThread = recovered
        ? (this.lastThreads.get(recovered.key) ?? this.knownThreads.get(recovered.key) ?? {
            key: recovered.key,
            title: recovered.title || recovered.workspace || recovered.key,
            workspace: recovered.workspace ?? thread.workspace ?? null,
            prRefs: thread.prRefs ?? [],
            lastAgentAt: null,
            lastActivityAt: null
          })
        : thread;
      const watchGoalId = goalId
        ?? (recovered ? this.activeWork.findActiveGoalForThread(thread.key, thread.prRefs?.[0] ?? matchingOpen?.prRef ?? null)?.id ?? null : null);
      followThroughWatch = this.registerFollowThroughWatch(watchThread, safeDurableText, {
        source: "owner-message",
        question: matchingOpen,
        goalId: watchGoalId,
        originMessageId: originMessageId ?? replyToMessageId ?? null,
        threadRootId: threadRootId ?? originMessageId ?? replyToMessageId ?? null,
        originTextSnippet: originTextSnippet ?? null
      });
    }
    const raiseUndeliveredNeedsYou = ({ reason, autoRetry = false }) => {
      if (resume || delivery.duplicate === true || delivery.permissionRequired === true) return;
      const safeLabel = clampText(thread.title || thread.workspace || thread.key, 72);
      const excerpt = clampText(safeDurableText, 240);
      const dedupeKey = `undelivered:${thread.key}:${shortHash(text)}`;
      this.store.upsertQuestion({
        dedupeKey,
        kind: "undelivered-handoff",
        threadKey: thread.key,
        project: thread.project ?? thread.workspace ?? null,
        title: autoRetry
          ? `Message held (host offline) for ${safeLabel}`
          : `Message not delivered to ${safeLabel}`,
        body: [
          `Your message was not yet delivered to ${safeLabel}.`,
          `Reason: ${clampText(String(reason || "delivery failed"), 200)}`,
          autoRetry
            ? "Automatic timed retry is active — OpenAGI will resend as soon as the host comes back online and clear this alert."
            : "Choose whether to retry delivery now or start a fresh session on an online host.",
          excerpt ? `Message: "${excerpt}"` : null
        ].filter(Boolean).join("\n"),
        options: autoRetry
          ? ["Start fresh session", "Dismiss"]
          : ["Retry send now", "Start fresh session", "Dismiss"],
        meta: { originalMessage: safeDurableText, autoRetry }
      });
    };

    const effectiveHandoffKey = key || (!resume && !blockDurableText && thread.kind === "paseo" && delivery.status === "blocked" && HOST_UNAVAILABLE.test(String(delivery.detail ?? "")) && !delivery.unconfirmed
      ? `auto-${shortHash(`${thread.key}:${text}:${Math.floor(this.now() / 60_000)}`)}`
      : null);

    if (effectiveHandoffKey && !resume && !blockDurableText && thread.kind === "paseo") {
      const supersededWhileInFlight = sendSeq != null && (this._threadOwnerSendSeq?.get(thread.key) ?? sendSeq) !== sendSeq;
      if (delivery.status === "blocked" && HOST_UNAVAILABLE.test(String(delivery.detail ?? "")) && !delivery.unconfirmed) {
        if (supersededWhileInFlight) {
          this.handoffs.enqueue({ key: effectiveHandoffKey, threadKey: thread.key, serverId: thread.meta?.serverId ?? null, message: text, reason: "superseded", createdAt: approvalStartedAt, supersedeExisting: false });
          const superseded = this.handoffs.update(effectiveHandoffKey, { status: "superseded", detail: "replaced by a newer owner send while the offline attempt was in flight" });
          return { delivery: handoffDelivery(superseded) };
        }
        const { entry } = this.handoffs.enqueue({ key: effectiveHandoffKey, threadKey: thread.key, serverId: thread.meta?.serverId ?? null, message: text, images, files,
          reason: `held: Paseo host ${thread.meta?.serverId ?? "for this chat"} is offline`, createdAt: approvalStartedAt });
        const prefixedHash = shortHash(text.startsWith(SUPERVISOR_PREFIX) ? text : `${SUPERVISOR_PREFIX} ${text}`);
        this.store.recordAction({ threadKey: thread.key, playbook: "owner-message", status: "queued", route, messageHash: prefixedHash, detail: `${entry.detail}; automatic timed retry scheduled (${effectiveHandoffKey})` });
        raiseUndeliveredNeedsYou({ reason: entry.detail, autoRetry: true });
        return { delivery: { ...handoffDelivery(entry), autoRetry: true } };
      }
      // Any other outcome (sent, unconfirmed, refused): this approval is the
      // chat's latest unless a newer send superseded it while in flight.
      if (!supersededWhileInFlight) this.handoffs.supersedeWaiting(thread.key, effectiveHandoffKey);
      // Accepted but unconfirmed: it may be in the chat, so this approval is
      // never sent again, even after other messages replace its receipt.
      if (delivery.unconfirmed) {
        this.handoffs.enqueue({ key: effectiveHandoffKey, threadKey: thread.key, serverId: thread.meta?.serverId ?? null, message: text, reason: "unconfirmed", createdAt: approvalStartedAt });
        this.handoffs.update(effectiveHandoffKey, { status: "unconfirmed", receiptMessageId: delivery.messageId ?? null, detail: `${clampText(delivery.detail ?? "", 160)}; not sent again so it cannot arrive twice` });
        raiseUndeliveredNeedsYou({ reason: delivery.detail || "delivery timed out / unconfirmed", autoRetry: false });
      }
      if (delivery.status === "sent") {
        this.handoffs.enqueue({ key: effectiveHandoffKey, threadKey: thread.key, serverId: thread.meta?.serverId ?? null, message: text, reason: "sent", createdAt: approvalStartedAt });
        this.handoffs.update(effectiveHandoffKey, { status: "delivered", deliveredAt: new Date(this.now()).toISOString(), deliveredActionId: delivery.actionId ?? null, detail: delivery.detail ?? "sent" });
      }
    } else if (!resume && ["blocked", "failed"].includes(delivery.status)) {
      raiseUndeliveredNeedsYou({ reason: delivery.detail || `delivery ${delivery.status}`, autoRetry: false });
    }
    // A card in the way comes back with the block: the owner can answer it
    // (fleet_click) and send again.
    const card = delivery.status === "sent" ? null : delivery.prompt ?? this.livePrompt(thread);
    // Every owner send leaves a receipt, a refused one too, so "blocked"
    // always says why in the thread's history.
    const actionId = delivery.actionId
      ?? (delivery.status === "sent" ? null : this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: delivery.status ?? "blocked", route: delivery.route ?? route, detail: delivery.detail ?? null })?.id);
    const outDelivery = {
      status: delivery.status, route: delivery.route ?? route, detail: delivery.detail ?? null,
      ...(actionId ? { actionId } : {}),
      ...(redirectedFrom ? { redirectedFrom } : {}),
      ...(delivery.messageId ? { messageId: delivery.messageId } : {}),
      ...(delivery.providerMessageId ? { providerMessageId: delivery.providerMessageId } : {}),
      ...(delivery.turnId ? { turnId: delivery.turnId } : {}),
      ...(delivery.verifiedAt ? { verifiedAt: delivery.verifiedAt } : {}),
      ...(followThroughWatch?.id ? { followThroughWatchId: followThroughWatch.id } : {}),
      ...(delivery.recoveredSession ? { recoveredSession: delivery.recoveredSession } : {}),
      // Where each handed-off file landed on the chat's machine.
      ...(Array.isArray(delivery.uploadedFiles) ? { uploadedFiles: delivery.uploadedFiles } : {}),
      ...(delivery.unconfirmed === true ? { unconfirmed: true } : {}),
      ...(card ? { prompt: card } : {})
    };
    if (delivery.done && typeof delivery.done.then === "function") {
      Object.defineProperty(outDelivery, "done", { value: delivery.done, enumerable: false, configurable: true });
    }
    return { delivery: outDelivery };
  }

  // Sends each held handoff whose chat's host is back, once, to that exact
  // chat. Delivered only on a confirmed send; a send Paseo accepted without
  // a confirmed turn is never repeated; one no longer safe to send stops
  // with its reason.
  // An approved send Paseo took without a confirmed turn stays
  // "unconfirmed" and is never sent again. An ACP host (Antigravity) can
  // start that turn a minute later: a later scan reads the chat's receipt
  // (read-only) and, once the turn is confirmed, records it delivered.
  async settleUnconfirmedHandoffs(snapshot = null, { limit = 5 } = {}) {
    if (snapshot?.sourceErrors?.paseo || !this.config.paseo?.enabled) return [];
    // An injected executor (tests, the dry-run scan) never reaches a live
    // Paseo here unless a client or check was injected with it.
    if (this.deps.executor && !this.deps.paseoFactory && !this.deps.checkPaseoReceipt) return [];
    const check = this.deps.checkPaseoReceipt ?? checkPaseoReceipt;
    const now = this.now();
    const settled = [];
    // Least recently checked first, so a bounded check per scan still
    // reaches every unconfirmed handoff in turn.
    this._handoffSettleCheckedAt ??= new Map();
    const checkedAt = this._handoffSettleCheckedAt;
    const eligible = this.handoffs.entries
      .filter((entry) => entry.status === "unconfirmed" && typeof entry.message === "string" && entry.message && entry.receiptMessageId
        && now - (Date.parse(entry.updatedAt ?? entry.createdAt ?? "") || 0) < HANDOFF_SETTLE_MS);
    const live = new Set(eligible.map((entry) => entry.key));
    for (const key of [...checkedAt.keys()]) if (!live.has(key)) checkedAt.delete(key);
    const candidates = eligible
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => (checkedAt.get(a.entry.key) ?? -Infinity) - (checkedAt.get(b.entry.key) ?? -Infinity) || b.index - a.index)
      .slice(0, limit)
      .map(({ entry }) => entry);
    let order = 0;
    for (const entry of candidates) {
      checkedAt.set(entry.key, now + order++ / 1000);
      const thread = this.lastThreads.get(entry.threadKey) ?? null;
      if (!thread || thread.kind !== "paseo") continue;
      const text = entry.message.trim();
      const messageHash = shortHash(text.startsWith(SUPERVISOR_PREFIX) ? text : `${SUPERVISOR_PREFIX} ${text}`);
      let result;
      try { result = await check({ config: this.config, thread, store: this.store, messageHash, messageId: entry.receiptMessageId, factory: this.deps.paseoFactory }); }
      catch { continue; }
      if (!result?.confirmed) continue;
      const detail = result.systemError
        ? `delivered; its turn then failed (${result.systemError}); not sent again`
        : "delivered: its turn started after the send was reported unconfirmed; not sent again";
      const action = this.store.recordAction({ threadKey: entry.threadKey, playbook: "owner-message", status: "done", route: "paseo-send", detail: `handoff ${entry.key} ${detail}` });
      this.handoffs.update(entry.key, { status: "delivered", deliveredAt: new Date(now).toISOString(), deliveredActionId: action?.id ?? null, detail });
      this.settleItemsForHandoff(entry.key);
      for (const q of this.store.openQuestions()) {
        if (q.kind === "undelivered-handoff" && q.threadKey === entry.threadKey) {
          this.store.answerQuestion(q.id, "Delivered");
          this.resolveOutreach(q, "delivered", "acted");
        }
      }
      settled.push(entry.key);
    }
    return settled;
  }

  async resumeHandoffs(snapshot = null) {
    if (this.resumingHandoffs) return this.resumingHandoffs;
    // Require a fresh Paseo scan before resuming waiting handoffs: if Paseo
    // discovery failed, cached threads can hide a newer owner cancellation.
    if (snapshot?.sourceErrors?.paseo) return null;
    const unknownPrefixes = Array.isArray(snapshot?.unknownPrefixes) ? snapshot.unknownPrefixes : [];
    this.resumingHandoffs = (async () => {
      const now = this.now();
      for (const entry of this.handoffs.waiting()) {
        if ((Date.parse(entry.nextTryAt ?? "") || 0) > now) continue;
        const hostUnknown = unknownPrefixes.some((prefix) => String(entry.threadKey ?? "").startsWith(prefix));
        // Only trust threads freshly listed in the latest scan; cached entries
        // or chats with unavailable history cannot prove the owner did not
        // cancel the instruction since approval.
        const thread = hostUnknown ? null : (this.lastThreads.get(entry.threadKey) ?? null);
        const historyUnavailable = Boolean(thread && (thread.excluded === "history-unavailable" || thread.meta?.historyKnown === false));
        const stale = handoffStaleReason(
          entry,
          thread ? { archived: Boolean(thread.archived), ownerSpokeAt: historyUnavailable ? null : ownerSpokeAt(thread) } : null,
          now
        );
        if (stale) {
          this.handoffs.update(entry.key, { status: "stale", detail: stale });
          this.store.recordAction({ threadKey: entry.threadKey, playbook: "owner-message", status: "blocked", route: "paseo-send", detail: `held handoff not sent: ${stale}` });
          continue;
        }
        if (hostUnknown) {
          this.handoffs.update(entry.key, { nextTryAt: new Date(now + HANDOFF_RETRY_MS).toISOString(), detail: `waiting: Paseo host ${entry.serverId ?? ""} inventory could not be refreshed` });
          continue;
        }
        // Not listed yet (host still offline, or the scan has not seen it
        // since a restart): keep waiting.
        if (!thread) {
          this.handoffs.update(entry.key, { nextTryAt: new Date(now + HANDOFF_RETRY_MS).toISOString(), detail: "waiting: the chat is not listed yet" });
          continue;
        }
        if (historyUnavailable) {
          this.handoffs.update(entry.key, { nextTryAt: new Date(now + HANDOFF_RETRY_MS).toISOString(), detail: "waiting: chat history is unavailable; waiting for a fresh timeline before sending" });
          continue;
        }
        // A resume that started sending and never recorded its outcome (the
        // process stopped): its receipt decides, never a second send.
        if (entry.dispatchingAt) {
          const settled = this.reconcileHandoffDispatch(entry);
          if (settled) { this.handoffs.update(entry.key, { dispatchingAt: null, ...settled }); continue; }
        }
        // A newer approval may have replaced it while an earlier entry in
        // this pass was sending.
        if (this.handoffs.get(entry.key)?.status !== "waiting") continue;
        const attempts = (entry.attempts ?? 0) + 1;
        this.handoffs.update(entry.key, { dispatchingAt: new Date(this.now()).toISOString() });
        let delivery;
        try {
          delivery = (await this.sendOwnerMessage(entry.threadKey, entry.message, { images: entry.images ?? null, files: entry.files ?? null, resume: true, recoverDisconnected: false }))?.delivery ?? null;
        } catch (error) {
          delivery = { status: "blocked", detail: clampText(String(error?.message ?? error), 200) };
        }
        this.handoffs.update(entry.key, { dispatchingAt: null });
        if (delivery?.status === "sent") {
          this.handoffs.update(entry.key, { status: "delivered", attempts, deliveredAt: new Date(this.now()).toISOString(), deliveredActionId: delivery.actionId ?? null, detail: delivery.detail ?? "sent" });
        } else if (delivery?.unconfirmed) {
          this.handoffs.update(entry.key, { status: "unconfirmed", attempts, receiptMessageId: delivery.messageId ?? null, detail: `${clampText(delivery.detail ?? "", 160)}; not sent again so it cannot arrive twice` });
        } else if (delivery?.status === "busy" || delivery?.busy === true) {
          this.handoffs.update(entry.key, { attempts, nextTryAt: new Date(this.now() + HANDOFF_RETRY_MS).toISOString(), detail: "held: the chat is mid-turn; it waits until its current turn finishes" });
        } else if (delivery?.permissionRequired === true || /pending permission prompt; a held handoff is never sent into it|permission prompt pending/i.test(String(delivery?.detail ?? ""))) {
          this.handoffs.update(entry.key, { attempts, nextTryAt: new Date(this.now() + HANDOFF_RETRY_MS).toISOString(), detail: "held: the chat has a pending permission prompt; it waits until that prompt is answered" });
        } else if (HOST_UNAVAILABLE.test(String(delivery?.detail ?? ""))) {
          this.handoffs.update(entry.key, { attempts, nextTryAt: new Date(this.now() + HANDOFF_RETRY_MS).toISOString(), detail: `held: Paseo host ${entry.serverId ?? ""} is still offline` });
        } else {
          this.handoffs.update(entry.key, { status: "blocked", attempts, detail: clampText(delivery?.detail ?? "send failed", 200) });
        }
      }
    })().finally(() => { this.resumingHandoffs = null; });
    return this.resumingHandoffs;
  }

  // What became of a dispatch whose outcome was never recorded: the
  // journal's receipt for this exact message since the dispatch started, or
  // the chat's Paseo delivery receipt for it. null: no trace it was ever
  // sent, so it is safe to send.
  reconcileHandoffDispatch(entry) {
    const hash = shortHash(String(entry.message ?? "").trim().startsWith(SUPERVISOR_PREFIX) ? String(entry.message).trim() : `${SUPERVISOR_PREFIX} ${String(entry.message ?? "").trim()}`);
    const entryImagesHash = paseoImagesHash(entry.images);
    // Files too: the same words with other files are another handoff, so
    // only a receipt for exactly these files settles this one.
    const entryFilesHash = filesFingerprint(entry.files);
    const since = (Date.parse(entry.dispatchingAt) || 0) - 5_000;
    const journaled = this.store.actions(200).find((action) => action.threadKey === entry.threadKey
      && action.messageHash === hash
      && (action.imagesHash ?? null) === entryImagesHash
      && (action.filesHash ?? null) === entryFilesHash
      && (Date.parse(action.at ?? "") || 0) >= since
      && ["sent", "blocked"].includes(action.status));
    if (journaled?.status === "sent") {
      return { status: "delivered", deliveredAt: journaled.at, deliveredActionId: journaled.id ?? null, detail: "delivered before a restart (journal receipt); not sent again" };
    }
    // The chat's Paseo receipt counts only if it was written for this
    // dispatch (at or after it started): an older receipt for the same text
    // (or different attachments) is a different send. A settled receipt only
    // proves delivery when it carries explicit success evidence (not a
    // sendError/executionError write).
    let receipt = null;
    try {
      const file = path.join(this.dataDir, "fleet", "paseo-deliveries", `${createHash("sha256").update(entry.threadKey).digest("hex")}.json`);
      if (fs.statSync(file).mtimeMs >= since) receipt = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch { receipt = null; }
    if (receipt?.messageHash === hash && (receipt.imagesHash ?? null) === entryImagesHash && (receipt.filesHash ?? null) === entryFilesHash) {
      if (receipt.pending) {
        return { status: "unconfirmed", ...(receipt.messageId ? { receiptMessageId: receipt.messageId } : {}), detail: "sent before a restart but its turn is unconfirmed; not sent again so it cannot arrive twice" };
      }
      if (receipt.delivered !== false && !receipt.sendError && !receipt.executionError && !receipt.clearedForNewSend) {
        return { status: "delivered", deliveredAt: new Date(this.now()).toISOString(), detail: "delivered before a restart (Paseo receipt); not sent again" };
      }
    }
    if (journaled?.status === "blocked" && journaled.unconfirmed) {
      return { status: "unconfirmed", detail: "an earlier attempt is unconfirmed; not sent again" };
    }
    return null;
  }

  // The owner's words to a Paseo chat that cannot take them yet (mid-turn,
  // or paused on a permission prompt), queued durably: the queue dedupes by
  // text and approval key, and drainQueuedOwnerMessages sends them in order
  // once the chat can take them. Never sent twice, never silently dropped.
  holdOwnerMessageForPaseo({ effectiveKey, thread, text, images = null, files = null, goalId = null, ownerChoice = null, key = null, questionId = null, questionAnswer = null, questionItemIds = null, approvalStartedAt, redirectedFrom = null, exactThread = false, detail, permissionRequired = false }) {
    const queued = this.store.enqueueOwnerMessage({
      threadKey: effectiveKey,
      message: text,
      images,
      files,
      goalId,
      ownerChoice,
      source: "owner-message",
      ...(exactThread ? { exactThread: true } : {}),
      ...(key ? { idempotencyKey: key } : {}),
      ...(questionId ? { questionId, questionAnswer, ...(questionItemIds ? { questionItemIds } : {}) } : {})
    });
    if (!queued) {
      const failed = `Could not durably queue message (queue full, disk write failed, or message exceeds 24,000 characters); not sent while the Paseo session ${permissionRequired ? "waits on a permission prompt" : "is mid-turn"}.`;
      const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "blocked", route: "paseo-queue", detail: failed });
      return { delivery: { status: "blocked", route: "paseo-queue", actionId: action?.id ?? null, detail: failed, ...(permissionRequired ? { permissionRequired: true } : {}) } };
    }
    if (key && thread?.kind === "paseo") {
      this.handoffs.enqueue({
        key,
        threadKey: effectiveKey,
        serverId: thread.meta?.serverId ?? null,
        message: text,
        images,
        files,
        reason: detail,
        createdAt: approvalStartedAt,
        supersedeExisting: false,
        status: "queued"
      });
    }
    // A repeat of words already held merges into that entry (deduped): one
    // queued message, one send.
    const action = this.store.recordAction({ threadKey: effectiveKey, playbook: "owner-message", status: "queued", route: "paseo-queue", detail });
    this.scheduleQueuedOwnerMessageDrain();
    return {
      delivery: {
        status: "queued",
        queued: true,
        queueId: queued.id ?? null,
        ...(queued.deduped ? { deduped: true } : {}),
        ...(key ? { handoffKey: key } : {}),
        route: "paseo-queue",
        actionId: action?.id ?? null,
        detail,
        ...(permissionRequired ? { permissionRequired: true } : {}),
        ...(redirectedFrom ? { redirectedFrom } : {})
      }
    };
  }

  scheduleQueuedOwnerMessageDrain(delayMs = 15_000) {
    if (!this.timer || this.queuedOwnerTimer) return;
    if (!this.store.queuedOwnerMessages().length) return;
    this.queuedOwnerTimer = setTimeout(() => {
      this.queuedOwnerTimer = null;
      if (!this.timer || !this.store.queuedOwnerMessages().length) return;
      this.tick({ reason: "queued-owner-drain" }).catch(() => {});
    }, delayMs);
    this.queuedOwnerTimer.unref?.();
  }

  // A queued reply to an owner's card that never reached the agent puts the
  // card back, once, with what happened, instead of leaving it closed as
  // answered. Nothing is re-sent: "unconfirmed" may have landed, so the
  // owner checks the chat first; the others reached nothing.
  reopenUndeliveredReply(entry, reason, detail = null) {
    if (!questionLinksOf(entry).length) return null;
    const notes = {
      expired: "Your reply waited 24 h behind the agent's running turn and was never sent. Nothing reached the agent.",
      archived: "The chat was archived before your queued reply was sent. Nothing reached the agent.",
      failed: `Your queued reply could not be sent${detail ? ` (${clampText(detail, 120)})` : ""}. Nothing reached the agent.`,
      unconfirmed: "Your queued reply may have reached the agent, but delivery was not confirmed. Check the chat before sending it again."
    };
    const note = notes[reason] ?? notes.failed;
    // One queued message can answer several cards (identical replies merge):
    // each linked card comes back.
    const reopened = [];
    for (const link of questionLinksOf(entry)) {
      // Item answers of a multi-question ask: those items fail (answers kept
      // to retry); the ask itself was never closed.
      if (Array.isArray(link.itemIds) && link.itemIds.length) {
        this.settleQuestionItems(link, "failed", note);
        continue;
      }
      const card = this.store.reopenUndeliveredReply(link.questionId, { answer: link.questionAnswer ?? null, threadKey: entry.threadKey ?? null, note });
      if (!card) continue;
      reopened.push(card);
      this.store.recordAction({ threadKey: entry.threadKey ?? null, playbook: "owner-message", status: "blocked", route: "paseo-queue",
        detail: clampText(`Reply to card ${link.questionId} not delivered (${reason}); card reopened. ${note}`, 240) });
    }
    if (!reopened.length) return null;
    this.emitFleet("card-reply-undelivered");
    return reopened[0];
  }

  async drainQueuedOwnerMessages({ byKey = null, started = this.now(), unknownPrefixes = [] } = {}) {
    const queued = this.store.queuedOwnerMessages();
    // Queued replies that expired before reaching the agent: their cards go back.
    for (const expired of this.store.takeUndeliveredOwnerReplies()) this.reopenUndeliveredReply(expired, expired.reason ?? "expired");
    if (!queued.length) return [];
    const seenThreads = new Set();
    const results = [];
    for (const entry of queued) {
      // Redirect queued messages to a recorded live failover continuation when
      // the original session failed over while messages were waiting to drain.
      if (this.ownerDirective({ threadKey: entry.threadKey, questionId: entry.questionId }, "act")) continue;
      let effectiveKey = entry.threadKey;
      let replacedBy = null;
      const failover = this.store.providerFailoverFor?.(effectiveKey) ?? null;
      if (failover?.newKey && failover.newKey !== effectiveKey) {
        const origThread = byKey?.get(effectiveKey) ?? this.lastThreads.get(effectiveKey) ?? this.knownThreads.get(effectiveKey) ?? null;
        const origDead = Boolean(!origThread || origThread.archived || origThread.excluded === "closed" || ["error", "closed"].includes(String(origThread.agentStatus ?? "").toLowerCase()));
        if (origDead) {
          const replacement = byKey?.get(failover.newKey) ?? this.lastThreads.get(failover.newKey) ?? this.knownThreads.get(failover.newKey) ?? null;
          if (!replacement || (!replacement.archived && !["error", "closed"].includes(String(replacement.agentStatus ?? "").toLowerCase()))) {
            if (entry.exactThread === true) replacedBy = failover.newKey;
            else effectiveKey = failover.newKey;
          }
        }
      }
      // Pinned to its approved chat (a local-file handoff): a replacement
      // chat is a destination the owner never approved, so it is dropped
      // with its reason instead of redirected.
      if (replacedBy) {
        if (seenThreads.has(entry.threadKey)) continue;
        seenThreads.add(entry.threadKey);
        const approvalKeys = [...new Set([entry.idempotencyKey, ...(Array.isArray(entry.idempotencyKeys) ? entry.idempotencyKeys : [])].filter(Boolean))];
        const detail = `the approved chat was replaced by ${String(replacedBy).slice(0, 120)} after a provider failover; not sent to the replacement. Approve the handoff again for that chat.`;
        this.store.removeQueuedOwnerMessage(entry.id);
        for (const k of approvalKeys) this.handoffs.update(k, { status: "stale", detail });
        this.store.recordAction({ threadKey: entry.threadKey, playbook: "owner-message", status: "blocked", route: "paseo-queue", detail: `Queued message dropped: ${detail}` });
        this.reopenUndeliveredReply(entry, "failed", detail);
        results.push({ id: entry.id, threadKey: entry.threadKey, status: "dropped-replaced", replacedBy });
        continue;
      }
      // Strictly FIFO per effective target thread: never leapfrog an earlier
      // queued message (even across original -> failover replacement keys).
      if (seenThreads.has(entry.threadKey) || seenThreads.has(effectiveKey)) continue;
      seenThreads.add(entry.threadKey);
      seenThreads.add(effectiveKey);
      if (Array.isArray(unknownPrefixes) && unknownPrefixes.some((p) => String(effectiveKey).startsWith(p))) continue;
      if (entry.questionId) {
        const linkedQ = this.store.question(entry.questionId);
        if (linkedQ && this.isStaleGoalGateQuestion(linkedQ, effectiveKey)) {
          const detail = "Stale goal-gate question: the goal or PR changed while the approval was queued; nothing was sent.";
          this.store.removeQueuedOwnerMessage(entry.id);
          this.store.recordAction({ threadKey: entry.threadKey, playbook: "owner-answer", questionId: entry.questionId, status: "blocked", route: "paseo-queue", detail });
          results.push({ id: entry.id, threadKey: entry.threadKey, status: "dropped-stale-goal" });
          continue;
        }
      }
      const thread = byKey?.get(effectiveKey)
        ?? this.lastThreads.get(effectiveKey)
        ?? this.knownThreads.get(effectiveKey)
        ?? this.syntheticPaseoThread(effectiveKey, null);
      if (!thread) continue;
      // A Supervisor handoff note (not the owner's words) waits while its
      // target is muted or watch-only, like any automatic nudge.
      if (entry.source === "provider-failover"
        && (this.store.mutedUntil(effectiveKey) || this.store.mutedUntil(thread.key) || thread.watchOnly || isWatchOnlyThread(thread, this.config))) continue;
      const approvalKeys = [...new Set([entry.idempotencyKey, ...(Array.isArray(entry.idempotencyKeys) ? entry.idempotencyKeys : [])].filter(Boolean))];
      if (thread.archived) {
        this.store.removeQueuedOwnerMessage(entry.id);
        for (const k of approvalKeys) {
          this.handoffs.update(k, { status: "stale", detail: "the target chat was archived; not sent." });
        }
        this.store.recordAction({
          threadKey: effectiveKey,
          playbook: "owner-message",
          status: "blocked",
          route: "paseo-queue",
          detail: "Queued message dropped: target Paseo session was archived."
        });
        this.reopenUndeliveredReply(entry, "archived");
        results.push({ id: entry.id, threadKey: effectiveKey, status: "dropped-archived" });
        continue;
      }
      // Preserve sendOwnerMessage's permission guard: never drain ordinary
      // queued prose into a session waiting on a permission prompt (where
      // deliverPaseo could interpret unrelated prose as Allow/Deny).
      const matchingOpen = this.store.openQuestions().find(
        (q) => q.threadKey === effectiveKey || (q.threadKeys ?? []).includes(effectiveKey)
      ) ?? null;
      const paseoFreeTextQuestion = Boolean(
        thread?.kind === "paseo"
        && thread?.meta?.pendingCard?.items?.some((item) => item?.freeText === true)
        && !thread?.meta?.blockedOnOwner
        && !thread?.meta?.pendingPermission
      );
      const permissionPending = Boolean(
        thread?.meta?.blockedOnOwner === true
        || thread?.meta?.pendingPermission
        || (thread?.meta?.pendingCard?.requestId && !paseoFreeTextQuestion)
        || (matchingOpen?.meta?.paseoPermissionId && !paseoFreeTextQuestion)
        || String(matchingOpen?.meta?.cardId ?? "").startsWith("permission-")
        || String(thread?.attentionReason ?? thread?.meta?.attentionReason ?? "").toLowerCase() === "permission"
      );
      if (permissionPending && entry.ownerChoice == null) {
        continue;
      }
      const pausedForHuman = Boolean(
        !permissionPending
        && (
          thread.state === "needs-human"
          || thread.requiresAttention === true
          || ["async_question", "input"].includes(String(thread.attentionReason ?? thread.meta?.attentionReason ?? "").toLowerCase())
        )
      );
      if (!pausedForHuman && ["running", "initializing"].includes(String(thread.agentStatus ?? "").toLowerCase())) {
        continue;
      }
      const delivery = await this.executor.deliver({
        thread,
        message: entry.message,
        route: "paseo-send",
        playbook: "owner-message",
        queue: true,
        holdOnPermission: entry.ownerChoice == null,
        images: entry.images ?? null,
        ...(Array.isArray(entry.files) && entry.files.length ? { files: entry.files } : {}),
        recoverDisconnected: false,
        ...(entry.ownerChoice != null ? { ownerChoice: entry.ownerChoice } : {})
      });
      if (delivery?.status === "busy") {
        continue;
      }
      if (delivery?.status === "sent") {
        this.store.removeQueuedOwnerMessage(entry.id);
        for (const k of approvalKeys) {
          this.handoffs.update(k, { status: "delivered", deliveredAt: new Date(this.now()).toISOString(), deliveredActionId: delivery.actionId ?? null, detail: delivery.detail ?? "sent" });
        }
        this.store.markCompletionReviewed(thread.key, started);
        this.registerFollowThroughWatch(thread, entry.message, { source: "owner-queued", goalId: entry.goalId ?? null });
        for (const link of questionLinksOf(entry)) {
          if (Array.isArray(link.itemIds) && link.itemIds.length) this.settleQuestionItems(link, "delivered", delivery?.detail ?? null);
        }
        results.push({ id: entry.id, threadKey: effectiveKey, ...(effectiveKey !== entry.threadKey ? { redirectedFrom: entry.threadKey } : {}), status: "sent", delivery });
      } else if (
        delivery?.unconfirmed === true
        || /previous delivery has no confirmed turn|no automatic resend|turn confirmation timed out/i.test(String(delivery?.detail ?? ""))
      ) {
        // Never replay an uncertain/accepted Paseo delivery as a fresh owner
        // send: remove from the retry queue and leave its durable receipt for
        // reconciliation without risking duplicate execution.
        this.store.removeQueuedOwnerMessage(entry.id);
        for (const k of approvalKeys) {
          this.handoffs.update(k, {
            status: "unconfirmed",
            // The exact send, so a later scan can settle it once its turn starts.
            receiptMessageId: delivery?.messageId ?? null,
            detail: `${clampText(delivery?.detail || "Queued message reached Paseo but turn confirmation timed out", 160)}; not sent again so it cannot arrive twice`
          });
        }
        this.store.recordAction({
          threadKey: effectiveKey,
          playbook: "owner-message",
          status: "blocked",
          route: "paseo-queue",
          detail: clampText(
            delivery?.detail || "Queued message reached Paseo but turn confirmation timed out; held without automatic resend.",
            240
          )
        });
        this.reopenUndeliveredReply(entry, "unconfirmed");
        results.push({ id: entry.id, threadKey: effectiveKey, status: "unconfirmed", delivery });
      } else {
        const updated = this.store.noteQueuedOwnerMessageAttempt(entry.id, delivery?.detail ?? delivery?.status ?? "blocked");
        if (updated?.dropped) {
          for (const k of approvalKeys) {
            this.handoffs.update(k, { status: "blocked", detail: clampText(delivery?.detail ?? delivery?.status ?? "queued send failed", 200) });
          }
          this.reopenUndeliveredReply(entry, "failed", delivery?.detail ?? delivery?.status ?? null);
        }
        results.push({ id: entry.id, threadKey: effectiveKey, status: delivery?.status ?? "blocked", delivery });
      }
    }
    if (this.store.queuedOwnerMessages().length > 0) {
      this.scheduleQueuedOwnerMessageDrain();
    }
    return results;
  }

  registerFollowThroughWatch(thread, message, { source = "owner-message", question = null, goalId = null, originMessageId = null, threadRootId = null, originTextSnippet = null } = {}) {
    if (!thread?.key) return null;
    const requestedGoal = typeof goalId === "string" && goalId.trim()
      ? this.activeWork.state.items.find((item) => item?.id === goalId.trim() && item.state !== "done" && !item.outcomeVerified)
      : null;
    const activeGoal = requestedGoal
      ?? this.activeWork.findActiveGoalForThread(thread.key, thread.prRefs?.[0] ?? question?.prRef ?? null);
    const watch = this.store.upsertFollowThroughWatch({
      threadKey: thread.key,
      title: thread.title || thread.workspace || thread.key,
      goalId: activeGoal?.id ?? null,
      directiveSummary: message,
      source,
      sentAt: new Date(this.now()).toISOString(),
      baselineAgentAt: thread.lastAgentAt ?? null,
      baselineActivityAt: thread.lastActivityAt ?? null,
      ...(originMessageId ? { originMessageId } : {}),
      ...(threadRootId ? { threadRootId } : {}),
      ...(originTextSnippet ? { originTextSnippet } : {})
    });
    // When running live (`this.timer` active), schedule a quick follow-up scan
    // ~25s later so fast post-directive blockers (like a 38s idle turn) surface
    // immediately without waiting a full 1-5 minute poll cycle.
    if (this.timer) {
      const followTimer = setTimeout(() => {
        if (this.timer) this.tick("follow-through").catch(() => {});
      }, 25_000);
      followTimer.unref?.();
    }
    return watch;
  }

  async postSupervisorChatUpdate(content, { alreadyPersistedLocally = false, dedupeKey = null, messageId = null, minGapMs = 30 * MIN, metadata = {}, media = null, maxChars = 1600, proactive = true, replyToMessageId = null, threadRootId = null, replyToText = null } = {}) {
    const clampedMaxChars = Math.max(200, Math.min(24000, Number(maxChars) || 1600));
    let cleanContent = clampTailLines(redactSecrets(String(content ?? "").trim()), clampedMaxChars);
    if (!cleanContent) return { posted: false, reason: "empty" };
    const nowMs = this.now();
    if (dedupeKey) {
      const prev = this.store.lastSupervisorChatNotice(dedupeKey);
      const prevMs = Date.parse(prev?.at ?? "");
      if (Number.isFinite(prevMs) && nowMs - prevMs < minGapMs) {
        return { posted: false, reason: "deduped" };
      }
    }
    const nodeConfig = this.dataDir ? readNodeConfig(this.dataDir) : null;
    const remoteRequired = Boolean(nodeConfig?.remote && nodeConfig?.ownerProxyToken);
    const sessionStore = this.runtime?.agentHost?.store;

    const nowIso = new Date(nowMs).toISOString();
    // Without an explicit id, the id names one occurrence: retries inside the
    // cooldown window dedupe, a later occurrence of the same report is new.
    const windowIndex = minGapMs > 0 ? Math.floor(nowMs / minGapMs) : nowMs;
    const stableMsgId = typeof messageId === "string" && /^[\w-]{1,200}$/.test(messageId)
      ? messageId
      : (dedupeKey ? `msg_sup_${shortHash(`${dedupeKey}:${windowIndex}`)}` : null);
    const resolvedMedia = Array.isArray(media) && media.length > 0
      ? media
      : (Array.isArray(metadata?.media) && metadata.media.length > 0 ? metadata.media : null);
    const resolvedReplyToMessageId = (typeof replyToMessageId === "string" && replyToMessageId.trim())
      ? replyToMessageId.trim().slice(0, 200)
      : (typeof metadata?.replyToMessageId === "string" && metadata.replyToMessageId.trim()
          ? metadata.replyToMessageId.trim().slice(0, 200)
          : null);
    const resolvedThreadRootId = (typeof threadRootId === "string" && threadRootId.trim())
      ? threadRootId.trim().slice(0, 200)
      : (typeof metadata?.threadRootId === "string" && metadata.threadRootId.trim()
          ? metadata.threadRootId.trim().slice(0, 200)
          : resolvedReplyToMessageId);
    const resolvedReplyToText = (typeof replyToText === "string" && replyToText.trim())
      ? clampText(redactSecrets(replyToText.trim()), 160)
      : (typeof metadata?.replyToText === "string" && metadata.replyToText.trim()
          ? clampText(redactSecrets(metadata.replyToText.trim()), 160)
          : null);
    const buildSharedPayload = (textBody, reviewedFlag) => {
      const proactiveMeta = proactive
        ? {
            kind: typeof metadata?.kind === "string" ? metadata.kind : "proactive_supervisor",
            ...(Array.isArray(metadata?.decisionKeys) ? { decisionKeys: metadata.decisionKeys } : {}),
            ...(Array.isArray(metadata?.decisionTokens) ? { decisionTokens: metadata.decisionTokens } : {}),
            ...(Array.isArray(metadata?.decisionKinds) ? { decisionKinds: metadata.decisionKinds } : {}),
            ...(reviewedFlag ? { agentReviewed: true } : {})
          }
        : null;
      return {
        ...(stableMsgId ? { id: stableMsgId } : {}),
        role: "assistant",
        text: textBody,
        at: nowIso,
        ...(resolvedMedia ? { media: resolvedMedia } : {}),
        ...(resolvedReplyToMessageId ? { replyToMessageId: resolvedReplyToMessageId } : {}),
        ...(resolvedThreadRootId ? { threadRootId: resolvedThreadRootId } : {}),
        ...(resolvedReplyToText ? { replyToText: resolvedReplyToText } : {}),
        ...(proactive ? { proactive: true, proactiveMeta } : {})
      };
    };
    const persistLocalPayload = (payload) => {
      if (!sessionStore || typeof sessionStore.getSession !== "function" || typeof sessionStore.appendMessage !== "function") {
        return false;
      }
      const appendedRes = appendSharedThreadMessages(sessionStore, "supervisor", {
        conversationId: "main",
        messages: [payload]
      });
      if ((appendedRes?.appended?.length ?? 0) > 0) {
        this.runtime?.events?.emit?.("conversation.updated", {
          sessionId: "devices:supervisor:main",
          proactive: true,
          at: nowIso,
          ...(Object.keys(metadata).length ? { metadata } : {})
        });
      }
      return true;
    };

    // Context-aware agent review + shared hub proactive gate:
    // On the hub, route local proactive updates through the exact same
    // serialized `hubProactiveGuard` used by paired-node appends, committing
    // dedupe/cooldown ONLY after conversation persistence succeeds.
    let agentReviewed = false;
    let deliveredLocal = alreadyPersistedLocally;
    // OpenAGI's model budget is spent: a proactive update that would be
    // reviewed by a model (hub guard or local review) waits until it resets.
    const reviewedByModel = proactive && ((!remoteRequired && typeof this.runtime?.hubProactiveGuard?.evaluate === "function")
      || !remoteRequired || typeof this.deps.judgeProactiveUpdate === "function");
    // A follow-through verification notice is not deferred: its watch is
    // already closed, so it is sent unreviewed (as when the provider refuses
    // for budget), never dropped.
    const budgetPaused = reviewedByModel && Boolean(this.modelBudgetPause());
    const sendUnreviewed = budgetPaused && (
      metadata?.kind === "follow_through_verification"
      || metadata?.kind === "handoff-watch-result"
      || metadata?.kind === "handoff-watch-question-card"
    );
    if (budgetPaused) {
      this.usage.model("proactive", { skipped: "budget" });
      if (!sendUnreviewed) return { posted: false, deferred: true, reason: "model_budget" };
    }
    if (!sendUnreviewed && proactive && !remoteRequired && typeof this.runtime?.hubProactiveGuard?.evaluate === "function") {
      const verdict = await this.runtime.hubProactiveGuard.evaluate({
        text: cleanContent,
        kind: metadata?.kind ?? "proactive_supervisor_delta",
        decisionKeys: Array.isArray(metadata?.decisionKeys) ? metadata.decisionKeys : [],
        decisionTokens: Array.isArray(metadata?.decisionTokens) ? metadata.decisionTokens : [],
        decisionKinds: Array.isArray(metadata?.decisionKinds) ? metadata.decisionKinds : [],
        alreadyAgentReviewed: false,
        judgeFn: this.deps.judgeProactiveUpdate ?? null,
        persist: async (finalText, { agentReviewed: reviewedFlag }) => {
          const clamped = clampTailLines(redactSecrets(String(finalText ?? cleanContent).trim()), clampedMaxChars);
          cleanContent = clamped;
          const ok = persistLocalPayload(buildSharedPayload(clamped, reviewedFlag));
          if (!ok) return { ok: false };
          deliveredLocal = true;
          return { ok: true };
        }
      });
      agentReviewed = verdict.agentReviewed === true;
      // A request that went out is spend, whatever verdict (if any) came back.
      if (verdict.modelCalled === true || (verdict.modelCalled === undefined && agentReviewed)) this.usage.model("proactive", { calls: 1, items: 1, ok: agentReviewed, model: this.runtime?.agentHost?.modelProvider?.model ?? null });
      if (!verdict.send) {
        const isDeferred = Boolean(verdict.deferred === true || verdict.reason === "hub_cooldown" || verdict.reason === "persist_failed");
        if (dedupeKey && !isDeferred) this.store.recordSupervisorChatNotice(dedupeKey, `suppressed: ${verdict.reason}`);
        return {
          posted: false,
          suppressed: true,
          deferred: isDeferred,
          agentReviewed,
          reason: verdict.reason || "suppressed_by_hub"
        };
      }
      if (dedupeKey) this.store.recordSupervisorChatNotice(dedupeKey, cleanContent);
      this.store.recordProactiveChatAt(nowMs);
      return { posted: true, deliveredRemote: false, deliveredLocal, remoteRequired: false, messageId: stableMsgId };
    } else if (!sendUnreviewed && proactive && (!remoteRequired || typeof this.deps.judgeProactiveUpdate === "function")) {
      const recentMessages = sessionStore?.getSession?.("devices:supervisor:main")?.messages ?? [];
      const verdict = await reviewProactiveUpdateWithAgent({
        candidateText: cleanContent,
        kind: metadata?.kind ?? "proactive_supervisor_delta",
        decisionKeys: Array.isArray(metadata?.decisionKeys) ? metadata.decisionKeys : [],
        recentMessages,
        preferences: this.store.preferences(),
        modelProvider: this.runtime?.agentHost?.modelProvider ?? null,
        judgeFn: this.deps.judgeProactiveUpdate ?? null
      });
      agentReviewed = verdict.agentReviewed === true;
      // A request that went out is spend, whatever verdict (if any) came back.
      if (verdict.modelCalled === true || (verdict.modelCalled === undefined && agentReviewed)) this.usage.model("proactive", { calls: 1, items: 1, ok: agentReviewed, model: this.runtime?.agentHost?.modelProvider?.model ?? null });
      if (!verdict.send) {
        const isDeferred = verdict.deferred === true;
        if (dedupeKey && !isDeferred) this.store.recordSupervisorChatNotice(dedupeKey, `suppressed: ${verdict.reason}`);
        return { posted: false, suppressed: true, deferred: isDeferred, agentReviewed, reason: verdict.reason || "suppressed_by_agent" };
      }
      if (verdict.text) {
        cleanContent = clampTailLines(redactSecrets(String(verdict.text).trim()), clampedMaxChars);
      }
    }

    const sharedMsgPayload = buildSharedPayload(cleanContent, agentReviewed);

    let deliveredRemote = false;
    let suppressedRemote = false;
    let deferredRemote = false;
    let remoteReason = null;
    if (remoteRequired) {
      try {
        const identity = readOrCreateIdentity(this.dataDir);
        const fetchFn = this.deps.supervisorChatFetch ?? this.deps.fetchImpl ?? globalThis.fetch;
        if (typeof fetchFn === "function") {
          const endpoint = `${String(nodeConfig.remote).replace(/\/+$/, "")}/conversations/supervisor/append`;
          const controller = new AbortController();
          // The hub reviews proactive check-ins with an agent, one at a time,
          // which can take well over ten seconds.
          const timer = setTimeout(() => controller.abort(), proactive ? 60_000 : 10_000);
          timer.unref?.();
          try {
            const res = await fetchFn(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${nodeConfig.ownerProxyToken}`,
                "X-OpenAGI-Node-ID": identity.nodeId
              },
              body: JSON.stringify({
                conversationId: "main",
                messages: [sharedMsgPayload]
              }),
              signal: controller.signal
            });
            deliveredRemote = Boolean(res?.ok);
            if (deliveredRemote && typeof res?.json === "function") {
              try {
                const body = await res.json();
                if (body?.suppressed === true) {
                  suppressedRemote = true;
                  deferredRemote = Boolean(body?.deferred === true || body?.reason === "hub_cooldown");
                  remoteReason = typeof body?.reason === "string" ? body.reason : null;
                }
              } catch { /* non-JSON ok response */ }
            }
          } finally {
            clearTimeout(timer);
          }
        }
      } catch { /* fallback to local store if remote hub append fails */ }
    }

    // A proactive check-in the hub did not confirm is not written locally:
    // the hub may still post it, and a node-only copy shows the owner a
    // message the hub never accepted. It stays pending for the next tick.
    if (remoteRequired && proactive && !deliveredRemote) {
      return { posted: false, reason: "hub-unconfirmed", deliveredRemote: false, deliveredLocal: false, remoteRequired, messageId: stableMsgId };
    }
    if (!suppressedRemote && !deliveredLocal) {
      try {
        deliveredLocal = persistLocalPayload(sharedMsgPayload);
      } catch { /* best-effort */ }
    }

    // On a node paired to a hub the owner reads the hub's copy: a local-only
    // fallback is not delivery, so the caller keeps it pending for a retry.
    if (suppressedRemote) {
      if (dedupeKey && !deferredRemote) this.store.recordSupervisorChatNotice(dedupeKey, "suppressed by hub proactive gate");
      return {
        posted: false,
        suppressed: true,
        deferred: deferredRemote,
        ...(remoteReason ? { reason: remoteReason } : {}),
        deliveredRemote: true,
        deliveredLocal: false,
        remoteRequired,
        messageId: stableMsgId
      };
    }
    if (deliveredRemote || deliveredLocal) {
      if (dedupeKey && (!remoteRequired || deliveredRemote)) this.store.recordSupervisorChatNotice(dedupeKey, cleanContent);
      if (proactive && (!remoteRequired || deliveredRemote)) this.store.recordProactiveChatAt(nowMs);
      return { posted: true, deliveredRemote, deliveredLocal, remoteRequired, agentReviewed, messageId: stableMsgId };
    }
    return { posted: false, reason: "no-channel" };
  }

  async reconcileFollowThroughWatches({ byKey, items, started }) {
    const watches = this.store.openFollowThroughWatches();
    if (!watches.length) return [];
    const notifyPrefs = this.store.preferences();
    const outcomes = [];
    for (const watch of watches) {
      const sentMs = Date.parse(watch.sentAt ?? "") || started;
      const elapsedMs = Math.max(0, started - sentMs);
      const thread = byKey.get(watch.threadKey) ?? null;
      if (this.ownerDirective({ ...thread, threadKey: watch.threadKey, prRef: watch.prRef })) continue;
      if (!thread) {
        // A row kept from a source that failed this scan is not a current
        // observation: its pre-send idle state must not settle the watch.
        if (this.lastThreads.has(watch.threadKey)) continue;
        if (elapsedMs > 6 * 60 * MIN) {
          this.store.resolveFollowThroughWatch(watch.id, { outcome: "expired", detail: "session no longer visible in scan" });
        }
        continue;
      }
      const item = items.find((entry) => entry.thread.key === thread.key) ?? null;
      if (thread.agentStatus === "running" || item?.classified?.state === "running") continue;

      const lastAgentMs = Date.parse(thread.lastAgentAt ?? "") || 0;
      const baseAgentMs = Date.parse(watch.baselineAgentAt ?? "") || 0;
      const agentReplied = lastAgentMs > 0 && (baseAgentMs === 0 || lastAgentMs > baseAgentMs);
      const settledWithoutReply = !agentReplied
        && elapsedMs >= 90_000
        && ["idle", "error", "waiting", "stalled", "aborted"].includes(String(thread.agentStatus ?? ""));
      if (!agentReplied && !settledWithoutReply && !thread.error && !thread.meta?.blockedOnOwner) continue;

      const activeGoal = watch.goalId
        ? (this.activeWork.state.items.find((it) => it.id === watch.goalId) ?? null)
        : this.activeWork.findActiveGoalForThread(thread.key, thread.prRefs?.[0] ?? null);
      // Only treat genuine owner-decision questions as blockers — NEVER
      // "completed" ("Got it") FYI cards or non-decision notices!
      const openQ = this.store.openQuestions().find(
        (q) => q.threadKey === thread.key && q.status === "open" && q.kind !== "completed" && classifyAsk(q) === "decision"
      ) ?? null;
      const errText = thread.error?.text ?? null;
      // A tool permission prompt mid-turn is routine: the Supervisor allows a
      // read-only one itself, or its own prompt card asks the owner. Neither
      // ends the directive, so the watch stays open until the turn after the
      // prompt shows the real outcome (bounded, then reported as blocked).
      const toolPromptOnly = !errText
        && !(openQ && openQ.kind !== "prompt")
        && Boolean(thread.meta?.pendingPermission || (thread.meta?.blockedOnOwner === true && !thread.meta?.pendingCard));
      if (toolPromptOnly && elapsedMs < FOLLOW_THROUGH_PROMPT_GRACE_MS) continue;
      const blockedAsk = item?.classified?.state === "needs-human"
        ? (item.classified.ask?.text || item.classified.reason)
        : null;
      const replyExcerpt = clampText(stripAgentInternalMarkup(thread.lastAgentFull || thread.lastAgentText || ""), 320);
      const explicitUnfinished = /\b(?:submission:\s*not\s+started|not\s+submitted|blocked\s+on\s+(?:the\s+)?(?:owner|spencer|approval|decision)|single\s+owner\s+action|requires?\s+sudo|action\s+required\s+from\s+(?:spencer|owner))\b/i.test(replyExcerpt);
      const goalUnverified = Boolean(activeGoal && !activeGoal.outcomeVerified);

      const outcomeKind = errText
        ? "error"
        : (blockedAsk || openQ || explicitUnfinished)
          ? "blocked"
          : goalUnverified
            ? "unverified"
            : "completed";

      const detail = errText || blockedAsk || openQ?.title || replyExcerpt || "Turn finished";
      const shouldNotify = notifyPrefs.cadence !== "off"
        && !(notifyPrefs.cadence === "quiet_until_ready" && outcomeKind !== "error")
        && ["error", "blocked", "unverified"].includes(outcomeKind);

      // Whenever an owner-directed session finishes its turn in an error, owner-blocker,
      // or unverified goal state, report the verified truth back to Supervisor chat.
      // If the hub defers the notice (e.g. while an owner command is awaiting an answer),
      // keep the watch open so a later scan retries delivery instead of dropping it.
      if (shouldNotify) {
        const label = clampText(redactSecrets(thread.title || thread.workspace || thread.key), 80);
        const statusHeadline = outcomeKind === "error"
          ? "hit a session error"
          : (outcomeKind === "blocked" ? "stopped on an owner blocker" : "finished its turn without completing the tracked goal");
        const lines = [
          `**Post-send verification — ${label} ${statusHeadline}**`,
          `- **Session:** \`${thread.key}\`${activeGoal ? ` · **Goal:** ${clampText(activeGoal.goal, 120)} (\`outcomeVerified: false\`)` : ""}`,
          `- **What happened:** ${clampText(detail, 280)}`
        ];
        if (openQ?.id) {
          const opts = (openQ.options ?? []).filter((o) => o !== "dismiss").join(" / ");
          lines.push(`- **Action card:** \`${openQ.id}\`${opts ? ` (options: ${opts})` : ""}`);
        }
        const postRes = await this.postSupervisorChatUpdate(lines.join("\n"), {
          dedupeKey: `ftw:${thread.key}:${shortHash(detail)}`,
          minGapMs: 10 * MIN,
          replyToMessageId: watch.originMessageId ?? null,
          threadRootId: watch.threadRootId ?? watch.originMessageId ?? null,
          replyToText: watch.originTextSnippet || (watch.directiveSummary ? String(watch.directiveSummary).slice(0, 160) : null),
          metadata: { kind: "follow_through_verification", threadKey: thread.key, outcome: outcomeKind, goalId: activeGoal?.id ?? null }
        });
        if (postRes?.deferred === true) {
          continue;
        }
      }

      this.store.resolveFollowThroughWatch(watch.id, { outcome: outcomeKind, detail });
      outcomes.push({ watchId: watch.id, threadKey: thread.key, outcome: outcomeKind, detail });
    }
    return outcomes;
  }

  async reconcileHandoffWatches(rows = null) {
    if (this.mode === "read-only" || !this.handoffWatches) return [];
    const active = this.handoffWatches.listActive();
    if (!active.length) return [];

    let rowMap = null;
    if (rows instanceof Map) {
      rowMap = rows;
    } else if (Array.isArray(rows)) {
      rowMap = new Map();
      for (const entry of rows) {
        const t = entry?.thread ?? entry;
        const k = t?.key ?? entry?.threadKey ?? null;
        if (k) rowMap.set(k, t);
      }
    }

    const nowMs = this.now();
    const waitingOfflineKeys = new Set((this.handoffs?.waiting?.() ?? []).map((entry) => entry.threadKey));
    const runner = this.runtime?.codingDirectRunner ?? this.runtime?.getCodingDirectRunner?.();
    // A native command pauses a real turn. Its own live handoff card owns
    // the decision; don't enqueue a stall nudge or treat it as progress.
    const waitingCommands = new Set((runner?.approvalStore?.liveCodexCommands?.() ?? []).map(card => "coding:" + card.chatId));
    const codingStore = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
    const transferredRefs = this.lastTransferredRefs ?? (codingStore ? getTransferredPaseoRefs(codingStore) : null);
    const allCandidateThreads = [];
    const seenCandidateKeys = new Set();
    for (const map of [rowMap, this.lastThreads, this.knownThreads]) {
      if (!(map instanceof Map)) continue;
      for (const [k, t] of map.entries()) {
        if (!t || seenCandidateKeys.has(k)) continue;
        seenCandidateKeys.add(k);
        allCandidateThreads.push(t);
      }
    }
    const resolveWatchedThread = (watchKey) => {
      const liveDirect = rowMap?.get(watchKey) ?? this.lastThreads.get(watchKey) ?? null;
      const staleDirect = this.knownThreads.get(watchKey) ?? null;
      const hasLiveCard = (t) => Boolean(t?.meta?.pendingCard?.items?.length || t?.meta?.pendingPermission);
      // Resolve via transferredRefs (paseo -> coding or coding -> preserved paseo with live card) and thread aliases.
      const lookupAliasOrTransfer = () => {
        if (watchKey.startsWith("paseo:") && transferredRefs?.byPaseoRef) {
          const ref = watchKey.slice("paseo:".length).trim();
          const dotIdx = ref.indexOf(".");
          const agentId = dotIdx > 0 ? ref.slice(dotIdx + 1) : ref;
          const mappedChatId = transferredRefs.byPaseoRef.get(ref) ?? transferredRefs.byPaseoRef.get(agentId) ?? null;
          if (mappedChatId) {
            const codingKey = `coding:${mappedChatId}`;
            const mapped = rowMap?.get(codingKey) ?? this.lastThreads.get(codingKey) ?? this.knownThreads.get(codingKey) ?? null;
            if (mapped) return mapped;
          }
        }
        if (watchKey.startsWith("coding:") && transferredRefs?.byPaseoRef) {
          const chatId = watchKey.slice("coding:".length).trim();
          const paseoMatch = allCandidateThreads.find((t) => {
            if (!t || t.kind !== "paseo") return false;
            const ref = String(t.key ?? "").startsWith("paseo:") ? String(t.key).slice("paseo:".length).trim() : "";
            const dotIdx = ref.indexOf(".");
            const agentId = dotIdx > 0 ? ref.slice(dotIdx + 1) : ref;
            return transferredRefs.byPaseoRef.get(ref) === chatId
              || transferredRefs.byPaseoRef.get(agentId) === chatId
              || transferredRefs.byPaseoRef.get(String(t.id ?? "")) === chatId;
          });
          if (paseoMatch) return paseoMatch;
        }
        return allCandidateThreads.find((t) => Array.isArray(t?.meta?.aliases) && t.meta.aliases.includes(watchKey)) ?? null;
      };
      // Prefer a live transferred/aliased thread over a stale knownThreads cache
      // or an excluded/migrated placeholder so stalled-watch checks always see
      // the active session's real status & replies.
      const sibling = lookupAliasOrTransfer();
      if (!liveDirect || liveDirect.excluded === "paseo-migrated") {
        if (sibling) return sibling;
        return liveDirect ?? staleDirect;
      }
      if (sibling && sibling !== liveDirect) {
        const liveTs = Math.max(Date.parse(liveDirect.lastAgentAt ?? "") || 0, Date.parse(liveDirect.lastActivityAt ?? "") || 0);
        const sibTs = Math.max(Date.parse(sibling.lastAgentAt ?? "") || 0, Date.parse(sibling.lastActivityAt ?? "") || 0);
        if (liveDirect.archived && !sibling.archived) return sibling;
        if (!hasLiveCard(liveDirect) && hasLiveCard(sibling)) {
          return {
            ...liveDirect,
            meta: {
              ...(liveDirect.meta ?? {}),
              ...(sibling.meta?.pendingCard ? { pendingCard: sibling.meta.pendingCard } : {}),
              ...(sibling.meta?.pendingPermission ? { pendingPermission: sibling.meta.pendingPermission } : {})
            }
          };
        }
        if (watchKey.startsWith("paseo:") && String(sibling.key ?? "").startsWith("coding:") && sibTs > liveTs) {
          return sibling;
        }
      }
      return liveDirect;
    };
    const outcomes = [];
    const ownerName = this.config?.ownerName || "the owner";
    for (const watch of active) {
      const thread = resolveWatchedThread(watch.threadKey);
      const targetKey = thread?.key || watch.threadKey;
      if (waitingCommands.has(targetKey) || waitingCommands.has(watch.threadKey)) continue;
      if (waitingOfflineKeys.has(watch.threadKey) && waitingOfflineKeys.has(targetKey)) continue;
      const project = this.resolveProjectForThread(targetKey, thread);
      const decision = evaluateHandoffWatch({ watch, thread, project, ownerName, now: nowMs });
      if (this.ownerDirective({ ...thread, threadKey: targetKey }, ["stall_nudge", "push_iteration"].includes(decision?.action) ? "act" : "remind")) continue;
      if (!decision || decision.action === "wait") continue;

      if (decision.action === "close_archived") {
        this.handoffWatches.markClosed(watch.id, decision.reason ?? "watched thread archived", nowMs);
        outcomes.push({ watchId: watch.id, threadKey: watch.threadKey, action: decision.action });
        continue;
      }

      if (decision.action === "report_question_card") {
        try {
          const postRes = await this.postSupervisorChatUpdate(decision.message, {
            dedupeKey: `handoff-watch-card:${watch.id}:${decision.cardSig}`,
            minGapMs: 5 * 60_000,
            replyToMessageId: watch.originMessageId ?? null,
            threadRootId: watch.threadRootId ?? watch.originMessageId ?? null,
            replyToText: watch.originTextSnippet || (watch.ownerGoal ? String(watch.ownerGoal).slice(0, 160) : null),
            metadata: {
              kind: "handoff-watch-question-card",
              threadKey: targetKey,
              cardSig: decision.cardSig,
              project: watch.projectName ?? project?.name ?? null
            }
          });
          if (postRes?.deferred !== true) {
            this.handoffWatches.update(watch.id, {
              lastReportedCardSig: decision.cardSig,
              lastCardReportedAt: new Date(nowMs).toISOString()
            }, nowMs);
            outcomes.push({ watchId: watch.id, threadKey: watch.threadKey, action: decision.action, cardSig: decision.cardSig });
          }
        } catch { /* never break watch reconciliation on chat post error */ }
        continue;
      }

      if (decision.action === "push_iteration") {
        try {
          const sent = await this.sendOwnerMessage(targetKey, decision.prompt, {
            skipHandoffWatch: true,
            skipCharterContext: true
          });
          const status = String(sent?.delivery?.status ?? "").toLowerCase();
          if (status === "sent" || status === "queued" || status === "delivered") {
            const replyText = String(thread?.lastAgentFull || thread?.lastAgentTail || thread?.lastAgentText || "").trim();
            this.handoffWatches.update(watch.id, {
              status: "iterating",
              iterationPushes: Number(watch.iterationPushes ?? 0) + 1,
              lastPushAt: new Date(nowMs).toISOString(),
              lastPushKind: decision.kind,
              lastPushReason: decision.reason ?? null,
              baselineLastAgentAt: thread?.lastAgentAt ?? new Date(nowMs).toISOString(),
              baselineMsgHash: replyText ? shortHash(replyText) : (watch.baselineMsgHash ?? null)
            }, nowMs);
            outcomes.push({ watchId: watch.id, threadKey: watch.threadKey, action: decision.action, kind: decision.kind });
          }
        } catch { /* never break watch reconciliation on send error */ }
        continue;
      }

      if (decision.action === "stall_nudge") {
        let status = "error";
        let detail = null;
        let permissionRequired = false;
        try {
          const sent = await this.sendOwnerMessage(targetKey, decision.prompt, {
            skipHandoffWatch: true,
            skipCharterContext: true
          });
          status = String(sent?.delivery?.status ?? "").toLowerCase() || "blocked";
          detail = sent?.delivery?.detail ?? null;
          permissionRequired = sent?.delivery?.permissionRequired === true;
        } catch (err) {
          status = "error";
          detail = clampText(redactSecrets(String(err?.message ?? err ?? "stall nudge send failed")), 160);
        }
        // Always record the nudge attempt (unless blocked on an active permission
        // prompt waiting on the owner) so an unreachable/dead session never stays
        // wedged at stallNudges: 0 / lastNudgeAt: null forever without escalating.
        if (!permissionRequired) {
          this.handoffWatches.update(watch.id, {
            stallNudges: Number(watch.stallNudges ?? 0) + 1,
            lastNudgeAt: new Date(nowMs).toISOString(),
            lastNudgeStatus: status,
            ...(detail ? { lastNudgeDetail: clampText(redactSecrets(String(detail)), 160) } : {})
          }, nowMs);
          outcomes.push({ watchId: watch.id, threadKey: watch.threadKey, action: decision.action, deliveryStatus: status });
        }
        continue;
      }

      if (decision.action === "report_outcome" || decision.action === "report_stalled") {
        try {
          const postRes = await this.postSupervisorChatUpdate(decision.message, {
            dedupeKey: `handoff-watch:${watch.id}`,
            minGapMs: 5 * 60_000,
            replyToMessageId: watch.originMessageId ?? null,
            threadRootId: watch.threadRootId ?? watch.originMessageId ?? null,
            replyToText: watch.originTextSnippet || (watch.ownerGoal ? String(watch.ownerGoal).slice(0, 160) : null),
            metadata: {
              kind: "handoff-watch-result",
              threadKey: watch.threadKey,
              project: watch.projectName ?? project?.name ?? null
            }
          });
          if (postRes?.deferred !== true) {
            this.handoffWatches.markReported(watch.id, decision.summary ?? decision.message, nowMs);
            outcomes.push({ watchId: watch.id, threadKey: watch.threadKey, action: decision.action });
          }
        } catch { /* never break watch reconciliation on chat post error */ }
      }
    }
    return outcomes;
  }

  async reconcileUrgentDeadlines({ started = this.now() } = {}) {
    const notifyPrefs = this.store.preferences();
    if (notifyPrefs.cadence === "off") return [];
    const quiet = this.proactiveQuietHours ?? this.config?.notify?.quietHours ?? this.config?.limits?.quietHours ?? DEFAULTS.quietHours;
    const tz = this.proactiveTimeZone ?? resolveQuietTimeZone(this.runtime, this.config);
    const inQuietHours = this.proactiveRespectQuietHours !== false
      && String(process.env.OPENAGI_PROACTIVE_QUIET_HOURS ?? "").trim().toLowerCase() !== "off"
      && isQuietHour(new Date(started), quiet, tz);
    const due = this.activeWork?.evaluateUrgentEscalations?.({
      nowMs: started,
      quietHours: inQuietHours,
      maxPerPass: 2
    }) ?? [];
    if (!due.length) return [];
    const emitted = [];
    for (const { item, decision } of due) {
      const postRes = await this.postSupervisorChatUpdate(decision.message, {
        dedupeKey: decision.dedupeKey,
        minGapMs: 10 * MIN,
        proactive: true,
        metadata: {
          kind: `urgency_${decision.action}`,
          goalId: item.id,
          project: item.project,
          customer: item.customer ?? null,
          urgency: item.urgency ?? "normal",
          deadlineAt: item.deadlineAt ?? null
        }
      });
      if (postRes?.deferred === true) continue;
      if (postRes?.posted === true || postRes?.suppressed === true) {
        this.activeWork.commitEscalationState(item.id, decision.nextEscalation);
        emitted.push({ itemId: item.id, action: decision.action, posted: postRes?.posted === true });
      }
    }
    return emitted;
  }

  // Sessions this machine's own scan saw running; null when it has no scan.
  runningSessionCount(snapshot) {
    const raw = snapshot?.counts?.byState?.running ?? snapshot?.counts?.byWatch?.working ?? snapshot?.counts?.running;
    const value = Number(raw);
    return raw === undefined || raw === null || !Number.isFinite(value) ? null : value;
  }

  // Unverified tracked goals, from the store that actually holds them. A node
  // paired to a main tracks goals on the main: an empty local store there is
  // "not tracked here", not zero. A read failure is "unknown".
  trackedGoalSummary() {
    let items;
    try {
      items = this.activeWork.projectAllItems();
    } catch {
      items = null;
    }
    if (!Array.isArray(items)) return { count: null, source: "unknown", text: "Unverified tracked goals: unknown (Active Work could not be read)" };
    const unverified = items.filter((it) => !it.outcomeVerified && it.state !== "done" && it.state !== "snoozed");
    let pairedToMain = false;
    try { pairedToMain = Boolean(this.dataDir && readNodeConfig(this.dataDir)?.remote); } catch { pairedToMain = false; }
    if (pairedToMain && items.length === 0) {
      return { count: null, source: "main", text: "Unverified tracked goals: tracked on the main, not counted on this node" };
    }
    const blocked = unverified.filter((it) => ["blocked", "blocked_pr"].includes(it.followThroughState)).length;
    const awaiting = unverified.filter((it) => ["owner_followup", "ready_pr", "orphan_pr", "stale_pr"].includes(it.followThroughState)).length;
    const parts = [blocked ? `${blocked} blocked` : null, awaiting ? `${awaiting} awaiting rollout or verification` : null].filter(Boolean);
    return {
      count: unverified.length,
      source: "local",
      blocked,
      awaiting,
      text: `Unverified tracked goals: ${unverified.length}${parts.length ? ` (${parts.join(", ")})` : ""}`
    };
  }

  async maybePostProactiveSupervisorDigest({ started, snapshot = null }) {
    const enabled = Boolean(this.timer) || this.proactiveSupervisorChat || this.config?.proactiveSupervisorChat === true;
    if (!enabled) return null;
    const nodeConfig = this.dataDir ? readNodeConfig(this.dataDir) : null;
    const remoteHubManaged = Boolean(nodeConfig?.remote && nodeConfig?.ownerProxyToken);
    const explicitQuietConfig = this.proactiveQuietHoursExplicit
      || this.config?.notify?.quietHours !== undefined
      || this.config?.proactiveRespectQuietHours === true;
    // Paired worker nodes (e.g. a UTC Linux worker forwarding to a hub in the
    // owner's timezone) defer quiet-hours enforcement to the hub's authoritative
    // hubProactiveGuard unless quiet hours were explicitly configured locally.
    const enforceQuietHours = this.proactiveRespectQuietHours !== false
      && (explicitQuietConfig || (Boolean(this.timer) && !remoteHubManaged))
      && String(process.env.OPENAGI_PROACTIVE_QUIET_HOURS ?? "").trim().toLowerCase() !== "off";
    if (enforceQuietHours) {
      const quiet = this.proactiveQuietHours ?? this.config?.notify?.quietHours ?? this.config?.limits?.quietHours ?? DEFAULTS.quietHours;
      const tz = this.proactiveTimeZone ?? resolveQuietTimeZone(this.runtime, this.config);
      if (isQuietHour(new Date(started), quiet, tz)) {
        return { posted: false, deferred: true, reason: "quiet_hours" };
      }
    }

    const notifyPrefs = this.store.preferences();
    if (notifyPrefs.cadence === "off") return { posted: false, reason: "cadence-off" };
    const nowMs = this.now();
    // Enforce global cooldown between check-ins on live daemons or whenever an
    // explicit checkinCooldownMinutes preference / proactiveCooldownMs is configured.
    const enforceCooldown = Boolean(this.timer)
      || notifyPrefs.checkinCooldownMinutes != null
      || Number(this.config?.proactiveCooldownMs) > 0;
    let cooling = false;
    if (enforceCooldown) {
      const cooldownMs = Number.isFinite(Number(this.config?.proactiveCooldownMs)) && Number(this.config.proactiveCooldownMs) >= 0
        ? Number(this.config.proactiveCooldownMs)
        : effectiveCheckinCooldownMs(notifyPrefs);
      const lastChatMs = Date.parse(this.store.lastProactiveChatAt?.() ?? "");
      if (cooldownMs > 0 && Number.isFinite(lastChatMs) && nowMs - lastChatMs < cooldownMs) {
        cooling = true;
      }
    }

    const organization = this.store.organization();
    const pinnedProjects = organization.projects.filter((p) => p.pinned || ["asap", "high"].includes(p.priority));
    const urgentIds = new Set();
    const contexts = new Map();
    const openQs = this.store.openQuestions();
    // FYIs and session errors are never part of a check-in.
    const openActionable = openQs.filter((q) => {
      if (!q || q.status !== "open" || classifyAsk(q) !== "decision" || this.questionDirective(q)) return false;
      // The owner chose Later on it (snoozed now, or back from a snooze): it is
      // no news for a check-in; when it comes back it simply reappears.
      if (q.snoozedAt) return false;
      const ownerThread = q.threadKey ? this.lastThreads.get(q.threadKey) ?? this.knownThreads.get(q.threadKey) : null;
      const project = this.ownerDecisionProject(q, ownerThread, organization);
      const priority = project?.priority ?? q.meta?.projectPriority;
      const urgent = priority === "asap" || priority === "high";
      if (urgent) urgentIds.add(q.id);
      if (this.awaitingReview.has(q.id) && !urgent) return false;
      if (cooling && !urgent) return false;
      if (notifyPrefs.cadence === "quiet_until_ready" && ["normal", "low"].includes(priority)) return false;
      const effectiveQ = project ? { ...q, priority, pinnedProject: urgent } : q;
      if (isSuppressedFromProactiveChat(effectiveQ, notifyPrefs)) return false;
      const keys = q.threadKeys ?? (q.threadKey ? [q.threadKey] : []);
      if (keys.length && keys.every((key) => this.store.mutedUntil(key))) return false;
      // Single-publisher rule: never announce remote Paseo sessions from a peer
      // node unless remote management is explicitly enabled, and never announce
      // already-failed-over dead sessions.
      if (q.threadKey) {
        if (this.store.providerFailoverFor?.(q.threadKey)) return false;
        const thread = this.lastThreads.get(q.threadKey) ?? this.knownThreads.get(q.threadKey) ?? null;
        if (thread && thread.kind === "paseo" && this.config?.paseo?.manageRemoteHosts !== true && thread.meta?.isLocalHost === false) return false;
      }
      const ctx = this.decisionContextFor(q);
      contexts.set(q.id, ctx);
      // Drop contradictory closed-goal zombies (e.g. "goal is already closed,
      // no new work this turn" paired with a stale blocker ask).
      const thread = q.threadKey ? (this.lastThreads.get(q.threadKey) ?? this.knownThreads.get(q.threadKey) ?? null) : null;
      if (isClosedOrContradictoryDecision(q, thread, ctx)) return false;
      // Still waiting on its owning agent for context: not surfaced yet.
      if (!urgent && shouldHoldForContext(q, ctx, nowMs)) return false;
      return true;
    });

    // Delta-only outreach: already-surfaced unanswered items stay visible in Needs You
    // without ever being re-pushed due to elapsed scans, aggregate count changes,
    // reordering, or question ID churn. Only genuinely new or materially changed
    // actionable decisions emit a delta message.
    // Only verified decisions are announced: a real decision with options,
    // what it is about, and why it waits (blocker or current status), all
    // recovered from evidence. Others stay in Needs You until supplied.
    const verified = openActionable.filter((q) => {
      const ctx = contexts.get(q.id);
      return Boolean(ctx && !ctx.missing.includes("decision") && (ctx.goal || ctx.itemName) && (ctx.blocked || ctx.status));
    });
    const { deltas: rawDeltas } = this.store.diffSurfacedDecisions(verified, { now: started });
    if (!rawDeltas.length) {
      if (cooling) return { posted: false, reason: "cooldown" };
      if (notifyPrefs.cadence !== "off" && pinnedProjects.length > 0) {
        const alertRes = await this.emitPinnedProjectWatchAlert(pinnedProjects, { nowMs });
        if (alertRes?.posted) return alertRes;
      }
      return { posted: false, reason: "no-delta" };
    }

    // The top few, most consequential first: merge/ready asks, then agent
    // asks, then tool permissions; newest change first within each.
    const rank = (q) => (q.kind === "ready" || q.mergeAsk ? 0 : (q.kind === "prompt" ? 2 : 1));
    const changedAt = (q) => Date.parse(q.updatedAt ?? q.createdAt ?? "") || 0;
    const sortedDeltas = [...rawDeltas].sort((a, b) => Number(urgentIds.has(b.question.id)) - Number(urgentIds.has(a.question.id)) || rank(a.question) - rank(b.question) || changedAt(b.question) - changedAt(a.question));
    // Collapse duplicate sessions targeting the exact same project/title or PR
    // so identical items never appear back-to-back in one check-in.
    const deltas = dedupeDecisionDeltas(sortedDeltas, (q) => contexts.get(q.id));
    if (!deltas.length) return { posted: false, reason: "no-delta" };

    // At most four, each with a fixed share of the message; only what fits is
    // sent, and unsent decisions stay pending. No counts, backlog, FYIs or
    // routine recovery: the check-in is only what needs the owner now.
    const MAX_DECISIONS = 4;
    const DIGEST_MAX = 6000;
    const PER_DECISION = 1400;
    const header = (n) => (n === 1
      ? "**Supervisor check-in: one decision needs you.**"
      : `**Supervisor check-in: ${n} decisions need you.**`);
    const WHY = "_Picked because each is new or changed since the last check-in, waits on your call, and its context is verified from the source; everything else is handled by the Supervisor or unchanged._";
    const renderDelta = ({ question: q, change }) => {
      const ctx = contexts.get(q.id) ?? this.decisionContextFor(q);
      const badge = change === "updated" ? "Changed" : "New";
      const name = ctx?.itemName || stripInternalIds(q.title) || "Untitled decision";
      // Context may be shortened to the per-decision share; the decision and
      // every option never are (shown whole, or deferred by the size check).
      const body = renderDecisionContext(ctx, { markdown: true, compact: true, maxChars: PER_DECISION, preserveDecision: true })
        ?? renderDecisionContext(ctx, { markdown: true, compact: true });
      return ["", `**${badge}: ${clampText(name, 140)}**`, body];
    };
    let shownDeltas = deltas.slice(0, MAX_DECISIONS);
    let lines;
    for (;;) {
      lines = [header(shownDeltas.length), WHY, ...shownDeltas.flatMap(renderDelta)];
      if (lines.join("\n").length <= DIGEST_MAX) break;
      // A single decision too long to send whole is deferred, never cut and
      // marked delivered.
      if (shownDeltas.length <= 1) return { posted: false, reason: "decision-too-long" };
      shownDeltas = shownDeltas.slice(0, -1);
    }

    const canonicalPairs = shownDeltas
      .map((d) => [d.decisionKey, d.materialHash])
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const deltaSig = shortHash(JSON.stringify(canonicalPairs));
    const messageId = `msg_sup_delta_${deltaSig}`;

    const res = await this.postSupervisorChatUpdate(lines.join("\n"), {
      dedupeKey: `delta:${deltaSig}`,
      messageId,
      maxChars: 6000,
      minGapMs: 24 * 60 * MIN,
      metadata: {
        kind: "proactive_supervisor_delta",
        deltaCount: shownDeltas.length,
        decisionKeys: shownDeltas.map((d) => d.decisionKey),
        decisionTokens: shownDeltas.map((d) => `${d.decisionKey}:${d.materialHash || ""}`),
        decisionKinds: shownDeltas.map(({ question }) => {
          if (question.mergeAsk || question.kind === "ready") return "ready";
          if (question.risky) return "risky";
          if (urgentIds.has(question.id)) return "urgent-project";
          return question.kind ?? "agent-ask";
        })
      }
    });
    // Only what was shown, and only once it reached the owner's copy (or was
    // deliberately suppressed — NOT temporarily deferred by hub cooldown); the
    // rest stays pending for the next check-in.
    if ((res?.posted || (res?.suppressed && !res?.deferred)) && (!res.remoteRequired || res.deliveredRemote)) {
      this.store.commitSurfacedDecisions(shownDeltas, { now: started });
    }
    return res;
  }

  // One thread, expanded for the owner: the agent's last message and when,
  // the owner's last word, its PR, what it waits on, the supervisor's next
  // step and why, its open questions, and what opens its chat. Built from
  // the last scan's row (kept across a restart), with this process's own
  // read of the chat when it has one. null: not in the last scan.
  recordDiscoveredThread(thread) {
    if (!thread?.key) return thread;
    const prev = this.knownThreads.get(thread.key) ?? this.lastThreads.get(thread.key) ?? null;
    const archived = typeof thread.archived === "boolean"
      ? thread.archived
      : Boolean(thread.state === "archived" || prev?.archived);
    if (!prev) {
      const normalized = typeof thread.archived === "boolean" ? thread : { ...thread, archived };
      setBounded(this.knownThreads, thread.key, normalized);
      return normalized;
    }
    const mergedPrRefs = [...new Set([...(thread.prRefs ?? []), ...(prev.prRefs ?? [])])];
    const mergedMeta = {
      ...(prev.meta ?? {}),
      ...(thread.meta ?? {}),
      aliases: [...new Set([...(prev.meta?.aliases ?? []), ...(thread.meta?.aliases ?? [])])],
      conversation: (thread.meta?.conversation?.length ? thread.meta.conversation : prev.meta?.conversation) ?? []
    };
    // Clear stale sleeping / resolved-prompt markers when a fresh Paseo snapshot
    // omits them (paseoThread only attaches these keys while active).
    if (thread.kind === "paseo" && thread.meta && "updatedAt" in thread.meta) {
      if (!thread.meta.paseoClosed) delete mergedMeta.paseoClosed;
      if (!thread.meta.pendingPermission) delete mergedMeta.pendingPermission;
      if (!thread.meta.pendingCard) delete mergedMeta.pendingCard;
    }
    if (!thread.meta?.fromSessionIndex && mergedMeta.fromSessionIndex) {
      delete mergedMeta.fromSessionIndex;
    }
    const merged = {
      ...prev,
      ...thread,
      archived,
      excluded: prev?.excluded === "self" ? "self" : (thread.excluded ?? prev?.excluded ?? null),
      repo: thread.repo ?? prev.repo ?? null,
      branch: thread.branch ?? prev.branch ?? null,
      prRefs: mergedPrRefs,
      lastAgentText: thread.lastAgentText || prev.lastAgentText || "",
      lastAgentFull: thread.lastAgentFull || prev.lastAgentFull || "",
      meta: mergedMeta
    };
    setBounded(this.knownThreads, thread.key, merged);
    // Live inventory refreshes can arrive through listWorkspaces while the
    // previous tick's snapshot is still in lastThreads. Keep both caches in
    // sync so the next digest does not let the stale tick overwrite fresh
    // running/idle state.
    if (this.lastThreads.has(thread.key)) setBounded(this.lastThreads, thread.key, merged);
    return merged;
  }

  _paseoByNativeIdMap(threads) {
    const map = new Map();
    for (const thread of threads?.values?.() ?? []) {
      if (thread?.kind !== "paseo" || !thread?.id) continue;
      const entry = {
        id: thread.id,
        serverId: thread.meta?.serverId ?? "local",
        title: thread.title,
        provider: thread.meta?.provider ?? thread.provider ?? "codex",
        cwd: thread.meta?.paseoCwd ?? thread.cwd ?? null,
        workspaceName: thread.workspace ?? null,
        status: thread.state ?? thread.agentStatus ?? "idle",
        archived: Boolean(thread.archived),
        updatedAt: thread.lastActivityAt ?? null
      };
      for (const alias of thread.meta?.aliases ?? []) {
        const colon = String(alias).indexOf(":");
        if (colon > 0) map.set(String(alias).slice(colon + 1), entry);
      }
    }
    return map;
  }

  _activeWorkItems() {
    try {
      const res = this.activeWork?.getActiveWork?.({ includeDone: true, includeSnoozed: true, limit: 200 });
      return Array.isArray(res?.items) ? res.items : [];
    } catch {
      return [];
    }
  }

  _isArchivedSearchRow(row, threads = null) {
    if (!row) return false;
    const underlying = threads?.get?.(row.key);
    return Boolean(
      row.archived === true
      || row.state === "archived"
      || underlying?.archived === true
      || underlying?.state === "archived"
    );
  }

  _mergeHybridAndLexicalResults({ indexRes, lexicalRes, threads = null, limit, includeArchived = true, includeScores = false, searchTier = "index", deepFallbackUsed = false, indexStats = null }) {
    const byKey = new Map();
    const nowMs = this.now();
    const lexicalScored = lexicalRes?.scoredResults ?? (lexicalRes?.results ?? []).map((r, i) => ({ ...r, score: Math.max(0.5, 5 - i * 0.2) }));
    for (const row of indexRes?.results ?? []) {
      if (!row?.key) continue;
      if (!includeArchived && this._isArchivedSearchRow(row, threads)) continue;
      const baseScore = Number(row.score ?? 0);
      const adj = row._rankingAdjusted ? 0 : computeSearchRankingAdjustment(row, nowMs);
      byKey.set(row.key, { ...row, _rankScore: baseScore + adj });
    }
    for (const row of lexicalScored) {
      if (!row?.key) continue;
      if (!includeArchived && this._isArchivedSearchRow(row, threads)) continue;
      const existing = byKey.get(row.key);
      const lexScore = Number(row.score ?? 0) + (row._rankingAdjusted ? 0 : computeSearchRankingAdjustment(row, nowMs));
      if (existing) {
        const signals = [...new Set([...(existing.matchSignals ?? []), "bm25"])];
        const { _lexicalScore: _l, _rankingAdjusted: _r, ...cleanLex } = row;
        byKey.set(row.key, {
          ...cleanLex,
          ...existing,
          snippet: existing.snippet || row.snippet,
          openChat: existing.openChat ?? row.openChat ?? null,
          prRef: existing.prRef ?? row.prRef ?? null,
          prTitle: existing.prTitle ?? row.prTitle ?? null,
          source: existing.source ?? row.source,
          host: existing.host ?? row.host ?? null,
          project: existing.project ?? row.project ?? null,
          createdBySupervisor: Boolean(existing.createdBySupervisor || row.createdBySupervisor),
          matchTier: searchTier,
          matchSignals: signals,
          _rankScore: Math.max(existing._rankScore, lexScore) + Math.min(2.0, Math.min(Math.max(0, existing._rankScore), Math.max(0, lexScore)) * 0.35)
        });
      } else {
        const { score: _s, matchedTerms: _m, _lexicalScore: _l, _rankingAdjusted: _r, ...clean } = row;
        byKey.set(row.key, {
          ...clean,
          matchTier: searchTier,
          matchSignals: ["bm25"],
          _rankScore: lexScore
        });
      }
    }
    const sorted = [...byKey.values()].sort(
      (a, b) =>
        b._rankScore - a._rankScore
        || String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? ""))
        || a.key.localeCompare(b.key)
    );
    const ordered = collapseDuplicateSearchRows(sorted);
    const results = ordered.slice(0, limit).map(({ _rankScore, score, _lexicalScore, _rankingAdjusted, ...row }) => (includeScores ? { ...row, score: Number(_rankScore.toFixed(3)), _rankingAdjusted: true } : row));
    return {
      query: lexicalRes?.query ?? indexRes?.query ?? "",
      results,
      ...(includeScores ? { scoredResults: ordered.slice(0, limit).map(({ _rankScore, _lexicalScore, _rankingAdjusted, ...row }) => ({ ...row, score: Number(_rankScore.toFixed(3)), _rankingAdjusted: true })) } : {}),
      total: ordered.length,
      searchTier,
      deepFallbackUsed,
      elapsedMs: indexRes?.elapsedMs ?? null,
      scannedAt: lexicalRes?.scannedAt ?? null,
      coverage: {
        ...(lexicalRes?.coverage ?? {}),
        indexed: indexStats?.total ?? indexRes?.indexedCount ?? 0,
        embedded: indexStats?.embedded ?? 0,
        withTranscript: indexStats?.withTranscript ?? 0
      },
      scope: deepFallbackUsed
        ? "Two-tier hybrid audit index + deep transcript & archive fallback (Paseo, Codex, Claude, Conductor, Antigravity)."
        : "Fast hybrid audit index (FTS5 + semantic embeddings over audited session goals, outcomes & deliverables)."
    };
  }

  _threadFromIndexRecord(rec) {
    if (!rec?.key) return null;
    const parsedPaseo = parsePaseoThreadKey(rec.key);
    const colon = rec.key.indexOf(":");
    const kind = parsedPaseo ? "paseo" : (rec.kind || (colon > 0 ? rec.key.slice(0, colon) : "unknown"));
    const id = parsedPaseo ? parsedPaseo.agentId : (colon > 0 ? rec.key.slice(colon + 1) : rec.key);
    const searchState = toSearchState(rec.status);
    const primaryPrRef = rec.meta?.prRef ?? rec.prRefs?.[0] ?? null;
    return {
      key: rec.key,
      kind,
      id,
      title: rec.title,
      workspace: rec.workspace ?? null,
      repo: rec.repo ?? null,
      branch: rec.branch ?? null,
      prRefs: rec.prRefs ?? [],
      pr: primaryPrRef ? {
        ref: primaryPrRef,
        title: rec.prTitle ?? null,
        ...(rec.meta?.prState ? { state: rec.meta.prState } : {})
      } : null,
      state: searchState,
      agentStatus: searchState,
      live: Boolean(rec.live),
      archived: Boolean(rec.archived),
      lastActivityAt: rec.lastActivityAt ?? null,
      lastUserText: rec.jobToBeDone || "",
      lastOwnerText: rec.jobToBeDone || "",
      lastAgentText: rec.outcome || "",
      lastAgentFull: rec.transcriptExcerpt || rec.description || "",
      openChat: rec.openChat ?? null,
      meta: {
        ...(rec.meta ?? {}),
        ...(parsedPaseo ? { serverId: rec.meta?.serverId ?? parsedPaseo.serverId } : {}),
        provider: rec.provider ?? rec.meta?.provider ?? kind,
        fromSessionIndex: true,
        ...(rec.transcriptPath ? { file: rec.transcriptPath } : {})
      }
    };
  }

  async _hydrateIndexSearchResults(results = []) {
    for (const row of results) {
      if (!row?.key) continue;
      if (this.lastThreads.has(row.key)) continue;
      const existing = this.knownThreads.get(row.key);
      if (existing && !existing.meta?.fromSessionIndex) continue;
      const rec = await this.sessionIndex.getSession(row.key);
      const thread = this._threadFromIndexRecord(rec);
      if (thread) setBounded(this.knownThreads, thread.key, thread);
    }
  }

  _collectIndexThreads(state) {
    const threads = new Map();
    for (const [key, row] of this.knownThreads) {
      if (!row?.meta?.fromSessionIndex) threads.set(key, row);
    }
    for (const [key, row] of this.lastThreads) {
      threads.set(key, row);
    }
    for (const row of state?.snapshot?.threads ?? []) {
      if (!row?.key) continue;
      const existing = threads.get(row.key);
      if (!existing) {
        threads.set(row.key, row);
      } else {
        // Merge classified snapshot state & fetched PR details onto the cached
        // raw thread while preserving raw transcript fields (lastUserText, lastAgentFull, meta).
        threads.set(row.key, {
          ...existing,
          state: row.state ?? existing.state,
          archived: row.archived ?? existing.archived,
          live: row.live ?? existing.live,
          pr: row.pr ?? existing.pr,
          prRefs: Array.isArray(row.prRefs) && row.prRefs.length ? row.prRefs : existing.prRefs,
          branch: row.branch ?? existing.branch,
          repo: row.repo ?? existing.repo,
          workspace: row.workspace ?? existing.workspace,
          title: row.title ?? existing.title,
          lastActivityAt: row.lastActivityAt ?? existing.lastActivityAt
        });
      }
    }
    return threads;
  }

  _refreshSessionIndexBackground() {
    if (this._indexingPromise || this.stops > 0 && !this.timer) return null;
    this._indexingPromise = (async () => {
      try {
        const state = this.getState();
        const threads = this._collectIndexThreads(state);
        await this.sessionIndex.indexThreads(threads, {
          cards: state?.cards ?? [],
          activeWork: this._activeWorkItems(),
          embedBudget: 30
        });
      } catch { /* background indexing never breaks supervisor */ }
      finally { this._indexingPromise = null; }
    })();
    return this._indexingPromise;
  }

  async getSearchIndexStats() {
    const state = this.getState();
    const threads = this._collectIndexThreads(state);
    await this.sessionIndex.indexThreads(threads, {
      cards: state?.cards ?? [],
      activeWork: this._activeWorkItems(),
      embedBudget: 15
    });
    return this.sessionIndex.stats();
  }

  async reindexSearchIndex({ includeLocalTranscripts = true, force = false, homeDir = null } = {}) {
    const tmpRoot = os.tmpdir();
    const inTempTestDir = Boolean(this.dataDir && path.resolve(this.dataDir).startsWith(path.resolve(tmpRoot) + path.sep));
    const state = this.getState();
    const threads = this._collectIndexThreads(state);
    const threadResult = await this.sessionIndex.indexThreads(threads, {
      cards: state?.cards ?? [],
      activeWork: this._activeWorkItems(),
      embedBudget: 120
    });
    let transcriptResult = null;
    if (includeLocalTranscripts && (!inTempTestDir || Boolean(homeDir))) {
      transcriptResult = await this.sessionIndex.refreshLocalTranscripts({
        homeDir: homeDir ?? os.homedir(),
        paseoByNativeId: this._paseoByNativeIdMap(threads),
        force,
        embedBudget: 60
      });
    }
    const stats = await this.sessionIndex.stats();
    return { ok: true, threads: threadResult, transcripts: transcriptResult, stats };
  }

  async searchThreads(options = {}) {
    const tmpRoot = os.tmpdir();
    const inTempTestDir = Boolean(this.dataDir && path.resolve(this.dataDir).startsWith(path.resolve(tmpRoot) + path.sep));
    const useDisk = options?.includeDisk === true || (options?.includeDisk !== false && (!inTempTestDir || Boolean(options?.homeDir)));
    const forceDeep = options?.deep === true;
    const includeArchived = options?.includeArchived !== false;
    const limit = Number.isInteger(options?.limit) ? Math.min(50, Math.max(1, options.limit)) : 20;
    const state = this.getState();
    let threads = this._collectIndexThreads(state);

    // Incrementally sync live in-memory threads into the persistent audit index (skips unchanged rows in O(1)).
    // Keep remote embedding backfill off the lexical search critical path, and skip
    // blocking sync re-indexing when the index was already synced within 60s so
    // Command-K Deep Search returns immediately instead of hanging for seconds.
    const activeWork = this._activeWorkItems();
    const lastSearchSyncAgeMs = Date.now() - (this._lastSearchIndexSyncAt ?? 0);
    const shouldSyncInline = forceDeep || lastSearchSyncAgeMs > 60_000 || !this._lastSearchIndexSyncAt;
    if (shouldSyncInline) {
      await this.sessionIndex.indexThreads(threads, {
        cards: state?.cards ?? [],
        activeWork,
        embedBudget: 0
      });
      this._lastSearchIndexSyncAt = Date.now();
    }
    void this._refreshSessionIndexBackground();

    // Tier 1: fast hybrid (FTS5 + semantic cosine) index search + in-memory BM25, zero disk/SSH I/O.
    const tier1Index = await this.sessionIndex.searchHybrid(options?.query ?? "", { limit, includeArchived });
    const tier1Lexical = searchFleet(state, { natural: true, ...options, limit, includeScores: true }, threads);
    const eligibleTier1Lexical = includeArchived
      ? (tier1Lexical?.scoredResults ?? [])
      : (tier1Lexical?.scoredResults ?? []).filter((row) => !this._isArchivedSearchRow(row, threads));
    const tier1TopLexScore = eligibleTier1Lexical[0]?._lexicalScore ?? eligibleTier1Lexical[0]?.score ?? 0;
    const tier1Confident = Boolean(tier1Index.confident || tier1TopLexScore >= 8);

    if (!forceDeep && (!useDisk || tier1Confident)) {
      const indexStats = await this.sessionIndex.stats();
      const merged = this._mergeHybridAndLexicalResults({
        indexRes: tier1Index,
        lexicalRes: tier1Lexical,
        threads,
        limit,
        includeArchived,
        includeScores: options?.includeScores === true,
        searchTier: "index",
        deepFallbackUsed: false,
        indexStats
      });
      await this._hydrateIndexSearchResults(merged.results);
      return merged;
    }

    // Tier 2: deep transcript fallback (Paseo-inspired mtime-cached local transcript index + archive scan).
    if (useDisk && typeof options?.query === "string" && options.query.trim()) {
      const homeDir = options.homeDir ?? os.homedir();
      await this.sessionIndex.refreshLocalTranscripts({
        homeDir,
        paseoByNativeId: this._paseoByNativeIdMap(threads),
        force: forceDeep,
        embedBudget: 0
      });
      const postRefreshIndex = !forceDeep
        ? await this.sessionIndex.searchHybrid(options.query, { limit, includeArchived })
        : null;
      const skipRecentClaudeScan = Boolean(!forceDeep && (postRefreshIndex?.confident || (postRefreshIndex?.results?.length ?? 0) >= 3));
      const archives = await collectArchiveThreads({
        query: options.query,
        homeDir,
        includeRemotePaseoHosts: options.includeRemotePaseoHosts ?? Boolean(this.config?.paseo?.enabled),
        skipRecentClaudeScan,
        timeBudgetMs: forceDeep ? 2500 : 1200
      });
      threads = mergeThreadsWithArchives(threads, archives);
      const mergedDiscovered = [];
      for (const key of archives.keys()) {
        const mergedThread = threads.get(key);
        if (!mergedThread) continue;
        // Preserve structured disk-derived audits written by refreshLocalTranscripts()
        // instead of overwriting them with generic query-excerpt archive rows.
        const existingIndexed = this.sessionIndex.getSessionSync(key);
        const isLive = this.lastThreads.has(key) || (state?.snapshot?.threads ?? []).some((t) => t?.key === key);
        if (!isLive && existingIndexed?.transcriptPath) continue;
        this.recordDiscoveredThread(mergedThread);
        mergedDiscovered.push(mergedThread);
      }
      if (mergedDiscovered.length > 0) {
        await this.sessionIndex.indexThreads(mergedDiscovered, {
          cards: state?.cards ?? [],
          activeWork,
          embedBudget: 0
        });
      }
      void this._refreshSessionIndexBackground();
    }

    const tier2Index = await this.sessionIndex.searchHybrid(options?.query ?? "", { limit, includeArchived });
    const tier2Lexical = searchFleet(state, { natural: true, ...options, limit, includeScores: true }, threads);
    const indexStats = await this.sessionIndex.stats();
    const merged = this._mergeHybridAndLexicalResults({
      indexRes: tier2Index,
      lexicalRes: tier2Lexical,
      threads,
      limit,
      includeArchived,
      includeScores: options?.includeScores === true,
      searchTier: "deep",
      deepFallbackUsed: true,
      indexStats
    });
    await this._hydrateIndexSearchResults(merged.results);
    return merged;
  }

  async listWorkspaces(options = {}) {
    return listWorkspaces(this, { ...options, factory: options.factory ?? this.deps.paseoFactory });
  }

  async readChatTranscript(options = {}) {
    return readChatTranscript(this, { ...options, factory: options.factory ?? this.deps.paseoFactory });
  }

  async inspectRepoStatus(options = {}) {
    return inspectRepoStatus(this, { ...options, factory: options.factory ?? this.deps.paseoFactory });
  }

  _codingSessionSettings(threadKey) {
    const rawKey = String(threadKey ?? "").trim();
    if (!rawKey.startsWith("coding:")) return null;
    const cid = rawKey.slice("coding:".length).trim();
    const codingStore = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
    const chat = cid && codingStore?.getChat ? codingStore.getChat(cid) : null;
    if (!chat) return { ok: false, status: "wrong-target", detail: "OpenAGI coding session not found." };

    const binding = chat.executionBinding ?? {};
    const providerRaw = String(binding.provider ?? chat.provider ?? "codex").trim().toLowerCase();
    const isClaude = providerRaw.includes("claude");
    const isAntigravity = providerRaw.includes("antigravity") || providerRaw === "agy";
    const curModel = String(binding.model ?? chat.model ?? "").trim() || null;
    const curEffort = String(binding.effort ?? binding.reasoningEffort ?? chat.metadata?.thinkingOptionId ?? "medium").trim() || "medium";
    const directCodex = binding.runner === "direct" && providerRaw === "codex";
    const tier = directCodex ? binding.serviceTier ?? "default" : null;
    const curPerms = String(binding.modeId ?? binding.permissions ?? (isClaude ? "bypassPermissions" : "full-access")).trim();

    const runner = this.runtime?.codingDirectRunner ?? this.runtime?.getCodingDirectRunner?.();
    const hostId = binding.hostNodeId ?? chat.hostNodeId ?? "local";
    const localRunnerHost = typeof runner?.localHostNodeId === "function" ? runner.localHostNodeId() : runner?.localHostNodeId;
    const localCLI = binding.runner === "direct" && (hostId === "local" || hostId === localRunnerHost)
      ? (isClaude ? "claude-cli" : directCodex ? "codex-cli" : null)
      : null;
    const localCatalog = localCLI
      ? cliModelCatalog(localCLI, { includeOpenAGIPin: false }).models.filter(({ id }) => id !== "auto")
      : null;
    const defaultModels = localCatalog ?? (isAntigravity
      ? [
          { id: "gemini-4-neon", label: "Gemini 4 Neon" },
          { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (xhigh)" },
          { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
          { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
          { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" }
        ]
      : isClaude
        ? [
            { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
            { id: "claude-opus-5-5", label: "Claude Opus 5.5" }
          ]
        : [
            { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
            { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
            { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
            { id: "gpt-6-luna", label: "GPT-6 Luna" }
          ]);
    const modelChoices = defaultModels.map((m) => ({ ...m, selectable: true }));
    if (curModel && !modelChoices.some((m) => m.id === curModel)) {
      modelChoices.unshift({ id: curModel, label: curModel, selectable: true });
    }
    const effortChoices = [
      { id: "low", label: "Low", selectable: true },
      { id: "medium", label: "Medium", selectable: true },
      { id: "high", label: "High", selectable: true },
      { id: "xhigh", label: "Extra High", selectable: true },
      { id: "max", label: "Max", selectable: true }
    ];
    const permissionChoices = isClaude
      ? [
          { id: "bypassPermissions", label: "Bypass permissions", selectable: true },
          { id: "acceptEdits", label: "Accept edits", selectable: true },
          { id: "default", label: "Ask", selectable: true },
          { id: "plan", label: "Plan", selectable: true }
        ]
      : [
          { id: "full-access", label: "Full access", selectable: true },
          { id: "auto", label: "Auto", selectable: true },
          { id: "default", label: "Ask", selectable: true },
          { id: "plan", label: "Plan", selectable: true }
        ];
    if (curPerms && !permissionChoices.some((p) => p.id === curPerms)) {
      permissionChoices.unshift({ id: curPerms, label: curPerms, selectable: true });
    }
    const pending = runner?.approvalStore?.list?.({ chatId: cid, status: "pending", requireDirectHandler: true })?.length ?? 0;
    const sourceBusy = sourceTurn(chat)?.fresh === true;
    const busy = sourceBusy || String(chat.status ?? "").toLowerCase() === "running"
      || runner?.status?.()?.activeTurnChatIds?.includes(cid) === true;
    return {
      ok: true,
      settings: {
        status: pending ? "pending" : busy ? "busy" : "ready",
        provider: providerRaw || "direct",
        serverId: chat.hostNodeId ?? "local",
        agentId: cid,
        updatedAt: chat.updatedAt ?? null,
        targetFingerprint: `coding:${cid}:${chat.updatedAt ?? ""}:${providerRaw}:${curModel ?? ""}:${curEffort}:${curPerms}:${tier ?? ""}`,
        authoritative: true,
        current: {
          model: curModel,
          reasoningEffort: curEffort,
          permissions: curPerms,
          serviceTier: tier
        },
        supported: {
          model: modelChoices,
          reasoningEffort: effortChoices,
          permissions: permissionChoices,
          serviceTier: directCodex ? [
            { id: "default", label: "Normal" },
            { id: "priority", label: "Fast" },
            { id: "ultrafast", label: "Ultrafast" }
          ] : []
        },
        unavailable: directCodex ? {} : { serviceTier: "Speed is only available for native Codex sessions." },
        pendingPermissionCount: pending,
        activeTurn: null,
        takesEffect: sourceBusy ? "Paseo is still running this conversation. Wait for the current turn before switching."
          : busy
          ? "Changes take effect on the next OpenAGI native turn."
          : "The next OpenAGI native turn uses the confirmed settings."
      }
    };
  }

  _updateCodingSessionSettings(threadKey, body = {}) {
    const rawKey = String(threadKey ?? "").trim();
    if (!rawKey.startsWith("coding:")) return null;
    const cid = rawKey.slice("coding:".length).trim();
    const codingStore = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
    const chat = cid && codingStore?.getChat ? codingStore.getChat(cid) : null;
    if (!chat) return { ok: false, status: "wrong-target", detail: "OpenAGI coding session not found." };
    if (typeof codingStore.updateChat !== "function") {
      return { ok: false, status: "unavailable", detail: "Coding store cannot update session settings." };
    }
    const before = this._codingSessionSettings(rawKey).settings;
    if (body.targetFingerprint && body.targetFingerprint !== before.targetFingerprint) {
      return { ok: false, status: "stale-target", detail: "Session changed; refresh settings before applying changes." };
    }
    if (before.status !== "ready") return { ok: false, status: before.status, detail: "Finish the active turn or pending approval before updating settings." };
    const binding = { ...(chat.executionBinding ?? {}) };
    const changed = [];
    if (body.serviceTier !== undefined) {
      if (!before.supported.serviceTier.some(({ id }) => id === body.serviceTier)) {
        return { ok: false, status: "unsupported", detail: "Speed tier unavailable for this session." };
      }
      binding.serviceTier = body.serviceTier;
      changed.push(`speed=${binding.serviceTier}`);
    }
    if (typeof body.model === "string" && body.model.trim()) {
      binding.model = body.model.trim();
      changed.push(`model=${binding.model}`);
    }
    if (typeof body.reasoningEffort === "string" && body.reasoningEffort.trim()) {
      binding.effort = body.reasoningEffort.trim().toLowerCase();
      changed.push(`effort=${binding.effort}`);
    }
    if (typeof body.permissions === "string" && body.permissions.trim()) {
      const p = body.permissions.trim();
      const normalized = p === "full_access" ? "full-access" : p === "ask" ? "default" : p;
      binding.modeId = normalized;
      changed.push(`permissions=${normalized}`);
    }
    if (!changed.length) {
      return { ok: false, status: "invalid", detail: "No supported OpenAGI session setting was provided." };
    }
    codingStore.updateChat(cid, {
      executionBinding: binding,
      ...(binding.model ? { model: binding.model } : {})
    }, { preserveUpdatedAt: true });
    const refreshed = this._codingSessionSettings(rawKey);
    if (changed.length && (refreshed?.settings?.current?.serviceTier !== (binding.serviceTier ?? before.current.serviceTier)
      || (body.model && refreshed?.settings?.current?.model !== binding.model)
      || (body.reasoningEffort && refreshed?.settings?.current?.reasoningEffort !== binding.effort))) {
      return { ok: false, status: "unconfirmed", detail: "Could not confirm the requested settings." };
    }
    return {
      ok: true,
      settings: refreshed?.settings ?? null,
      detail: `Updated OpenAGI native session (${changed.join(", ")}).`
    };
  }

  async paseoSessionSettings(threadKey, options = {}) {
    const codingResult = this._codingSessionSettings(threadKey);
    if (codingResult) return codingResult;
    const target = parsePaseoSettingsTarget(threadKey);
    if (!target) return { ok: false, status: "wrong-target", detail: "Choose one exact Paseo session." };
    return readPaseoSessionSettings(this.config, {
      ...target,
      factory: options.factory ?? this.deps.paseoFactory
    });
  }

  async updatePaseoSessionSettings(threadKey, body = {}, options = {}) {
    const codingResult = this._updateCodingSessionSettings(threadKey, body);
    if (codingResult) return codingResult;
    const target = parsePaseoSettingsTarget(threadKey);
    if (!target) return { ok: false, status: "wrong-target", detail: "Choose one exact Paseo session." };
    return applyPaseoSessionSettings(this.config, {
      ...target,
      body,
      factory: options.factory ?? this.deps.paseoFactory
    });
  }

  getSessionLifecycleAudit(options = {}) {
    return buildSessionLifecycleAudit(this, options);
  }

  async auditOpenPrs(options = {}) {
    return auditOpenPrs(this, options);
  }

  setSessionLifecycleTag(threadKey, tag, options = {}) {
    const entry = this.store.setSessionTag(threadKey, tag, options);
    this.emitFleet("session-tag");
    return entry;
  }

  async startSession(options = {}) {
    return startSession(this, { ...options, factory: options.factory ?? this.deps.paseoFactory });
  }

  async startNativeCodingSession(options = {}) {
    return startNativeCodingSession(this, { ...options, factory: options.factory ?? this.deps.paseoFactory });
  }

  async startPaseoSession(options = {}) {
    return startPaseoSession(this, { ...options, factory: options.factory ?? this.deps.paseoFactory });
  }

  async claimTask({
    taskId = null,
    title = null,
    description = "",
    workspace = null,
    cwd = null,
    serverId = null,
    hostNodeId = null,
    location = null,
    runtime = null,
    provider = null,
    model = null,
    effort = null,
    prompt = null,
    project = null,
    subchannel = null,
    labels = null,
    dependsOn = null,
    priority = 70,
    checkInMinutes = null,
    images = null
  } = {}) {
    const taskStore = this.runtime?.tasks;
    if (!taskStore) throw new Error("Task store is not available.");

    let task = taskId ? taskStore.get(taskId) : null;
    if (taskId && !task) throw new Error("No task with that id.");
    const cleanTitle = String(title ?? task?.title ?? "").trim();
    if (!cleanTitle || cleanTitle.length > 300) {
      throw new Error("Task title must be 1-300 characters.");
    }

    if (!task) {
      task = taskStore.add({
        title: cleanTitle,
        description: String(description ?? "").trim(),
        bucket: "today",
        priority,
        ...(Array.isArray(dependsOn) ? { dependsOn } : {}),
        ...(labels ? { labels } : {}),
        project: project || workspace || null,
        subchannel: subchannel || null
      }, { source: "supervisor", queue: "agent" });
    } else if (task.queue !== "agent" && typeof taskStore.setQueue === "function") {
      task = taskStore.setQueue(task.id, "agent") ?? task;
    }

    const sessionPrompt = String(prompt ?? "").trim()
      || (task.description ? `${task.title}\n\n${task.description}` : task.title);
    const session = await this.startPaseoSession({
      workspace: workspace || project || task.sourceMeta?.project || null,
      project: project || workspace || task.sourceMeta?.project || null,
      cwd: cwd || null,
      serverId: serverId || null,
      ...(hostNodeId ? { hostNodeId } : {}),
      ...(location ? { location } : {}),
      ...(runtime ? { runtime } : {}),
      title: task.title,
      provider: provider || null,
      model: model || null,
      effort: effort || null,
      ...(images ? { images } : {}),
      prompt: sessionPrompt.slice(0, 4000)
    });
    if (session?.status === "blocked") {
      throw new Error(session?.delivery?.detail || "Existing session blocked delivery; task not claimed.");
    }

    const nowMs = this.now();
    const leaseMs = Number(taskStore.leaseMs) > 0 ? Number(taskStore.leaseMs) : 30 * MIN;
    const expectedCheckInMin = Number.isFinite(Number(checkInMinutes)) && Number(checkInMinutes) > 0
      ? Math.min(720, Math.max(5, Math.round(Number(checkInMinutes))))
      : 25;
    const prevAttempts = Number(task.sourceMeta?.agentLease?.attempts ?? 0);
    const attempts = Number.isFinite(prevAttempts) ? prevAttempts + 1 : 1;
    const actor = [session.provider || provider, session.model || model]
      .filter((v) => typeof v === "string" && v.trim())
      .join(" · ")
      || (session.location === "openagi" ? "openagi" : "paseo");
    const resolvedProject = project || session.workspace || deriveCardProject({ workspace: session.workspace }, { cwd: session.cwd });

    const updatedTask = taskStore.update(task.id, {
      status: "in_progress",
      ...(labels ? { labels } : {}),
      sourceMeta: {
        ...(task.sourceMeta ?? {}),
        threadKey: session.key,
        project: resolvedProject || null,
        subchannel: subchannel || task.sourceMeta?.subchannel || null,
        actor,
        checkInMinutes: expectedCheckInMin,
        watchdog: {
          expectedMinutes: expectedCheckInMin,
          checkInDueAt: new Date(nowMs + expectedCheckInMin * MIN).toISOString(),
          status: "on_track"
        },
        agentLease: {
          claimedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + leaseMs).toISOString(),
          attempts
        }
      }
    }) ?? task;

    this.store?.recordAction?.({
      kind: "task-claim",
      playbook: "board-claim-task",
      threadKey: session.key,
      taskId: updatedTask.id,
      route: "paseo-create",
      status: "sent",
      by: "owner",
      reason: clampText(`Claimed task "${updatedTask.title}" in ${session.workspace || session.cwd || "Paseo"}`, 240)
    });
    this.emitFleet("task-claimed");
    return { task: updatedTask, session };
  }

  async batchActCards(options = {}) {
    return batchActCards(this, options);
  }

  async getHierarchy(options = {}) {
    return buildFleetHierarchy(this, { ...options, factory: options.factory ?? this.deps.paseoFactory });
  }

  getPortfolio(options = {}) {
    const snap = this.store?.state?.snapshot ?? null;
    const snapThreads = Array.isArray(snap?.threads) ? snap.threads : [];
    const byKey = new Map(snapThreads.filter((t) => t?.key).map((t) => [t.key, t]));
    const discovered = this.lastThreads?.size ? this.lastThreads : this.knownThreads;
    if (discovered instanceof Map) {
      const newerIso = (a, b) => {
        const am = Date.parse(String(a ?? ""));
        const bm = Date.parse(String(b ?? ""));
        if (Number.isFinite(am) && Number.isFinite(bm)) return bm > am ? b : a;
        return Number.isFinite(bm) ? b : (a ?? null);
      };
      for (const [key, t] of discovered.entries()) {
        if (!key || byKey.has(key) || t?.archived || t?.excluded) continue;
        const cachedRow = this.knownRows?.get?.(key) ?? null;
        if (cachedRow && !cachedRow.excluded) {
          const mergedOwnerAt = newerIso(cachedRow.lastOwnerAt ?? cachedRow.lastUserAt ?? null, t.lastOwnerAt ?? t.lastUserAt ?? null);
          const mergedAgentAt = newerIso(cachedRow.lastAgentAt ?? null, t.lastAgentAt ?? null);
          const mergedActivityAt = newerIso(cachedRow.lastActivityAt ?? null, t.lastActivityAt ?? t.lastAgentAt ?? null);
          byKey.set(key, {
            ...cachedRow,
            ...(t.agentStatus === "running" ? { state: "running" } : {}),
            lastActivityAt: mergedActivityAt,
            lastAgentAt: mergedAgentAt,
            lastOwnerAt: mergedOwnerAt,
            lastUserAt: mergedOwnerAt,
            ...(mergedAgentAt && mergedAgentAt !== cachedRow.lastAgentAt && t.lastAgentText ? { lastAgentText: t.lastAgentText } : {})
          });
          continue;
        }
        const derivedState = t.agentStatus === "running"
          ? "running"
          : (t.agentStatus === "waiting" || t.agentStatus === "needs-human" ? "needs-human" : "idle");
        const firstPrRef = t.prRefs?.[0] ?? null;
        const cachedPr = firstPrRef ? (this.lastPrs?.get?.(firstPrRef) ?? this.lastPrReads?.get?.(firstPrRef) ?? null) : null;
        byKey.set(key, {
          key,
          title: t.title ?? key,
          workspace: t.workspace ?? null,
          repo: t.repo ?? null,
          cwd: t.cwd ?? null,
          state: t.state ?? derivedState,
          reason: t.reason ?? null,
          prRefs: t.prRefs ?? [],
          ...(cachedPr ? { pr: cachedPr } : {}),
          lastActivityAt: t.lastActivityAt ?? t.lastAgentAt ?? null,
          lastAgentAt: t.lastAgentAt ?? null,
          lastOwnerAt: t.lastOwnerAt ?? t.lastUserAt ?? null,
          lastAgentText: t.lastAgentText ?? null
        });
      }
    }
    const mergedSnapshot = snap
      ? { ...snap, threads: [...byKey.values()] }
      : (byKey.size ? { at: null, threads: [...byKey.values()] } : null);
    const openQuestions = this.store?.openQuestions?.() ?? [];
    const allQuestions = Array.isArray(this.store?.state?.questions) ? this.store.state.questions : openQuestions;
    const activeWorkItems = this.activeWork?.state?.items ?? [];
    const organization = this.store?.organization?.() ?? null;
    const muted = this.store?.state?.muted ?? {};
    const followupReminderHours = this.store?.preferences?.()?.followupReminderHours ?? null;
    // Held like a question awaiting review: not a needs-you count, and its
    // thread is not an orphan either.
    const nowMs = this.now();
    const heldIds = new Set([...this.awaitingReview, ...openQuestions.filter((q) => isQuestionSnoozed(q, nowMs) || this.questionDirective(q)).map((q) => q.id)]);
    const decisionCards = new Map();
    // Reuse the deck's presentation rules, not getState() (which can
    // refresh model health and wake questions). A collapsed duplicate or
    // context hold must not reappear in Projects as a new owner decision.
    if (openQuestions.length) {
      const failed = new Set();
      try {
        const eligible = openQuestions.filter((q) => !heldIds.has(q.id));
        const deck = buildSupervisorDeck({ snapshot: mergedSnapshot, questions: eligible, organization }, {
          preferences: this.store.preferences(), now: nowMs,
          threadsByKey: new Map([...this.knownThreads, ...this.lastThreads]),
          prsByKey: this.lastPrs, knownRows: this.knownRows,
          projectAliases: this.store.projectAliases?.(),
          activeGoalResolver: (key, ref) => this.decisionGoal(key, ref),
          onCardError: (q) => failed.add(q.id)
        });
        const actionable = new Map(deck.cards.filter((c) => c.needsYou !== false).map((c) => [c.questionId, c]));
        for (const q of eligible) {
          if (!failed.has(q.id) && !actionable.has(q.id)) heldIds.add(q.id);
          const card = actionable.get(q.id);
          if (card) decisionCards.set(q.id, card);
        }
      } catch { /* Preserve all potential decisions if deck construction fails. */ }
    }
    const terminalPrs = typeof this.store?.terminalPrs === "function"
      ? this.store.terminalPrs()
      : (this.store?.state?.terminalPrs ?? null);
    const portfolio = buildCanonicalPortfolio({
      snapshot: mergedSnapshot,
      openQuestions: openQuestions.map(q => {
        const card = decisionCards.get(q.id);
        if (!card) return q;
        // Use the same source and decision as the app without mutating stored questions.
        return { ...q, decisionView: card.decisionView, boundPrRef: card.prRef,
          checked: card.decisionContext?.verified,
          title: card.headline, originalMessage: card.originalMessage,
          originalMessageTruncated: card.originalMessageTruncated, questionItems: card.questionItems };
      }),
      allQuestions,
      dismissedAgentTurns: this.store?.state?.dismissedAgentTurns,
      ownerDirective: (target) => this.ownerDirective(target),
      awaitingReviewIds: heldIds,
      followupReminderHours,
      activeWorkItems,
      organization,
      muted,
      terminalPrs,
      now: this.now(),
      projectFilter: options.project ?? null,
      limit: options.limit ?? 60
    });
    this.lastPortfolioProjectNames = (portfolio.projects ?? []).map(p => p.name);
    // The same freshness the state shows: a portfolio read from old
    // evidence says so (no model or API call; cached state only).
    try {
      portfolio.freshness = buildFreshness(this.store.sourceHealthState(), { now: this.now(), lastTickAt: this.lastTickAt ?? snap?.at ?? null, scanIntervalMs: this.scanIntervalMs, enabled: Boolean(this.config.enabled) });
    } catch { portfolio.freshness = null; }
    return portfolio;
  }

  async reconcileOrphanedDecisions({ notify = false, now = this.now() } = {}) {
    const rec = reconcileOrphanedDecisions(this, { now });
    const reminded = [];
    if (notify) {
      const notifyPrefs = this.store?.preferences?.() ?? {};
      const allOpen = this.store?.openQuestions?.() ?? [];
      // Notify newly recovered questions AND retry any previously recovered open
      // question whose initial push was held (quiet hours, hourly cap, or error).
      const recoveredIds = new Set((rec?.surfaced ?? []).map((item) => item.questionId));
      for (const q of allOpen) {
        if (!q || q.status !== "open" || this.questionDirective(q) || this.awaitingReview?.has?.(q.id) || isQuestionSnoozed(q, now)) continue;
        const isRecovered = recoveredIds.has(q.id)
          || q.playbook === "portfolio-reconcile"
          || String(q.dedupeKey ?? "").startsWith("reconcile:");
        if (!isRecovered || q.pushedAt) continue;
        if (isSuppressedByQuietCadence(q, notifyPrefs)) continue;
        if (q.threadKey && this.store?.mutedUntil?.(q.threadKey)) continue;
        try { await this.notifier?.notifyQuestion?.(q); } catch { /* notification is best-effort */ }
      }
      // Bounded once-per-question follow-up reminder when owner opted into followupReminderHours.
      const reminderHours = Number(notifyPrefs.followupReminderHours);
      if (Number.isFinite(reminderHours) && reminderHours > 0) {
        const reminderMs = reminderHours * 3_600_000;
        const maxRemindersPerTick = 2;
        for (const q of this.store?.openQuestions?.() ?? []) {
          if (reminded.length >= maxRemindersPerTick) break;
          // Never a reminder for one the owner snoozed (Later), now or after.
          if (!q || q.status !== "open" || q.followupRemindedAt || q.snoozedAt || this.questionDirective(q) || this.awaitingReview?.has?.(q.id) || !needsOwnerDecision(q)) continue;
          if (isSuppressedByQuietCadence(q, notifyPrefs)) continue;
          const keys = Array.isArray(q.threadKeys) && q.threadKeys.length ? q.threadKeys : (q.threadKey ? [q.threadKey] : []);
          if (keys.length && keys.every((k) => this.store?.mutedUntil?.(k))) continue;
          const baseMs = Date.parse(String(q.pushedAt ?? q.createdAt ?? ""));
          if (!Number.isFinite(baseMs) || (now - baseMs) < reminderMs) continue;
          try {
            const res = await this.notifier?.notifyQuestion?.(q, { allowPush: true, isFollowupReminder: true });
            if (res?.pushed) {
              reminded.push({ questionId: q.id, threadKey: q.threadKey ?? null });
            }
          } catch { /* reminder is best-effort */ }
        }
      }
    }
    return { ...rec, reminded };
  }

  get requestsLedger() {
    this._requestsLedger ??= new RequestsLedgerStore({ dataDir: this.dataDir });
    return this._requestsLedger;
  }

  getSupervisorChatMessages() {
    if (typeof this.deps?.getSupervisorChatMessages === "function") {
      try { return this.deps.getSupervisorChatMessages() ?? []; } catch { return []; }
    }
    return this.runtime?.agentHost?.store?.getSession?.("devices:supervisor:main")?.messages ?? [];
  }

  requestDirectiveOptions() {
    return {
      ownerDirective: (target, purpose) => this.ownerDirective(target, purpose, { exact: true }),
      isDirectiveTurn: (msg, text) => Boolean(msg?.metadata?.ownerDirectiveControl) || (msg?.metadata?.authority?.kind === "owner" && parseOwnerDirectives(text, this.directiveContext({ focusedThreadKey: msg.metadata.focusedThreadKey, focusedCardId: msg.metadata.focusedCardId, requestId: msg.metadata.replyToMessageId })).controlOnly),
    };
  }

  getRequests({ limit = 250, status = null, windowDays = 14, messages = null } = {}) {
    const msgs = Array.isArray(messages) ? messages : this.getSupervisorChatMessages();
    const portfolio = this.getPortfolio();
    const activeWork = this.activeWork.projectAllItems();
    return this.requestsLedger.reconcile({
      messages: msgs,
      state: this.getState(),
      portfolio,
      activeWork,
      ...this.requestDirectiveOptions(),
      followThroughWatches: this.store.state.followThroughWatches,
      limit,
      statusFilter: status,
      windowDays,
      now: this.now()
    });
  }

  updateRequestStatus(id, { status, note = null, updatedBy = "owner" } = {}) {
    const override = this.requestsLedger.setStatus(id, { status, note, updatedBy, now: this.now() });
    this.emitFleet("requests-updated");
    return { ok: true, id: override.id, override };
  }

  getOrganization() {
    return this.store.organization();
  }

  upsertProject({ name, theme = null, alias = null, pinned = undefined, approvedDone = undefined, priority = undefined, deadlineAt = undefined, goal = undefined, matchers = undefined, charter = undefined } = {}) {
    const project = this.store.upsertProject({ name, theme, pinned, approvedDone, priority, deadlineAt, goal, matchers, charter });
    if (typeof alias === "string" && alias.trim()) {
      this.store.setProjectAlias(alias, project.name);
    }
    this.emitFleet("organization-updated");
    return { project, organization: this.store.organization() };
  }

  upsertProjects(items = []) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error("Pass a non-empty projects array.");
    }
    if (items.length > 30) {
      throw new Error("At most 30 projects can be updated in one batch.");
    }
    const projects = [];
    for (const item of items) {
      const name = typeof item?.name === "string" ? item.name.trim() : (typeof item?.project === "string" ? item.project.trim() : "");
      const project = this.store.upsertProject({
        name,
        theme: item?.theme ?? null,
        pinned: item?.pinned,
        approvedDone: item?.approvedDone,
        priority: item?.priority,
        deadlineAt: item?.deadlineAt,
        goal: item?.goal,
        matchers: item?.matchers,
        charter: item?.charter
      });
      if (typeof item?.alias === "string" && item.alias.trim()) {
        this.store.setProjectAlias(item.alias, project.name);
      }
      projects.push(project);
    }
    this.emitFleet("organization-updated");
    return { projects, organization: this.store.organization() };
  }

  deleteProject(projectIdOrName) {
    const deleted = this.store.deleteProject(projectIdOrName);
    if (deleted) this.emitFleet("organization-updated");
    return { deleted, organization: this.store.organization() };
  }

  organizeThread(threadKey, { project = null, theme = null } = {}) {
    const assignment = this.store.assignThread(threadKey, { project, theme });
    this.emitFleet("organization-updated");
    return { assignment, organization: this.store.organization() };
  }

  async archiveThread(threadKey, { confirmed = false } = {}) {
    if (confirmed !== true) {
      return { ok: false, status: "confirmation_required", detail: "Confirm archiving this coding chat first." };
    }
    const parsed = parsePaseoThreadKey(threadKey);
    if (!parsed) {
      return { ok: false, status: "blocked", detail: "Only Paseo coding chats support direct session archiving." };
    }
    this.store.markCompletionReviewed(threadKey, this.now());
    let archRes;
    try {
      archRes = await archivePaseoAgent(this.config, parsed.serverId, parsed.agentId, this.deps.paseoFactory);
    } catch {
      return { ok: false, status: "blocked", detail: "Could not reach Paseo host to archive coding chat." };
    }
    if (!archRes?.ok) {
      return { ok: false, status: "blocked", detail: archRes?.detail || "Could not archive coding chat in Paseo." };
    }
    const prev = this.knownThreads.get(threadKey) ?? this.lastThreads.get(threadKey) ?? null;
    if (prev) this.recordDiscoveredThread({ ...prev, archived: true, state: "archived" });
    try { this.sessionIndex.setArchived(threadKey, true); } catch { /* best-effort index persistence */ }
    for (const q of this.store.openQuestions()) {
      if (q.threadKey === threadKey) {
        this.store.resolveQuestion(q.id, "session archived by owner");
        this.resolveOutreach(q, "archived", "acted");
      }
    }
    this.emitFleet("thread-archived");
    return { ok: true, status: "archived_session", threadKey, detail: "Archived coding chat in Paseo." };
  }

  async unarchiveThread(threadKey) {
    const parsed = parsePaseoThreadKey(threadKey);
    if (!parsed) {
      return { ok: false, status: "blocked", detail: "Only Paseo coding chats support restoring archived sessions." };
    }
    let restoreRes;
    try {
      restoreRes = await unarchivePaseoAgent(this.config, parsed.serverId, parsed.agentId, this.deps.paseoFactory);
    } catch {
      return { ok: false, status: "blocked", detail: "Could not reach Paseo host to restore coding chat." };
    }
    if (!restoreRes?.ok) {
      return { ok: false, status: "blocked", detail: restoreRes?.detail || "Could not restore coding chat in Paseo." };
    }
    const prev = this.knownThreads.get(threadKey) ?? this.lastThreads.get(threadKey) ?? null;
    if (prev) this.recordDiscoveredThread({ ...prev, archived: false, state: prev.state === "archived" ? "idle" : prev.state });
    try { this.sessionIndex.setArchived(threadKey, false); } catch { /* best-effort index persistence */ }
    this.emitFleet("thread-unarchived");
    return { ok: true, status: "unarchived_session", threadKey, detail: restoreRes.detail || "Restored coding chat in Paseo." };
  }

  async listCleanupCandidates(options = {}) {
    return listCleanupCandidates(this, options);
  }

  async requestSessionCloseout(options = {}) {
    return requestSessionCloseout(this, options);
  }

  async archiveSessions(options = {}) {
    return archiveSessions(this, options);
  }

  cleanupSummary() {
    return summarizeCleanupForStatus(this);
  }

  async deliverSecretToSession(options = {}) {
    return deliverSecretToSession(this, {
      ...options,
      factory: options.factory ?? this.deps.paseoFactory
    });
  }

  async syncThemes(options = {}) {
    return syncThemesToPaseoLabels(this, { ...options, factory: options.factory ?? this.deps.paseoFactory });
  }

  async dispatchGoal(options = {}) {
    return dispatchManagerGoal(this, {
      ...options,
      factory: options.factory ?? this.deps.paseoFactory,
      decisionsFetch: options.decisionsFetch ?? this.deps.decisionsFetch ?? this.deps.fetchImpl
    });
  }

  // What the background review reads as the owner's own words: the
  // fleet-supervisor SKILL.md notes, then the owner's standing rules and
  // supervisor-* procedures from memory and skills, so a rule saved in one
  // chat shapes later reviews too.
  reviewOwnerNotes() {
    const notes = loadOwnerNotes(this.dataDir);
    let guidance = "";
    try { guidance = supervisorOwnerGuidance(this.runtime, { dataDir: this.dataDir, includeIndex: false }).text; } catch { guidance = ""; }
    return [notes, guidance].filter((part) => part && part.trim()).join("\n\n");
  }

  get precedentMemory() {
    if (!this._precedentMemory) {
      this._precedentMemory = new OwnerPrecedentStore({
        dir: this.store.dir,
        now: () => this.now()
      });
      try {
        this._precedentMemory.backfillFromFleetStore(this.store);
      } catch { /* best-effort historical backfill */ }
    }
    return this._precedentMemory;
  }

  get activeWork() {
    this._activeWork ??= new ActiveWorkManager({
      dir: this.store.dir,
      store: this.store,
      runtime: this.runtime,
      supervisor: this,
      config: this.config,
      deps: this.deps,
      now: () => this.now()
    });
    return this._activeWork;
  }

  get goalContracts() {
    this._goalContracts ??= new GoalContractStore({
      dir: this.store.dir,
      now: () => this.now()
    });
    return this._goalContracts;
  }

  get historyMiner() {
    this._historyMiner ??= new HistoryPrecedentMiner({
      dir: this.store.dir,
      now: () => this.now()
    });
    return this._historyMiner;
  }

  getGoalContracts({ status = null, limit = 100 } = {}) {
    const contracts = this.goalContracts.list({ status, limit });
    return {
      contracts,
      summary: {
        total: this.goalContracts.list({ limit: 300 }).length,
        active: contracts.filter((c) => c.status === "active").length,
        awaitingOwner: contracts.filter((c) => c.status === "awaiting_owner_gate" || c.status === "blocked_on_owner").length,
        verifiedDone: contracts.filter((c) => c.status === "verified_done").length
      }
    };
  }

  minePrecedentHistory({ force = false, maxFiles = 300, minSessions = 2 } = {}) {
    if (!force && this.config?.historyMiner?.enabled === false) {
      return { skipped: true, habits: this.historyMiner.listHabits() };
    }
    const homeDir = this.config?.paths?.home ?? os.homedir();
    const codexHome = this.config?.paths?.codexHome ?? this.deps?.env?.CODEX_HOME ?? null;
    const claudeHome = this.config?.paths?.claudeHome ?? this.deps?.env?.CLAUDE_CONFIG_DIR ?? null;
    const codingStore = this.deps?.codingStore ?? this.codingStore ?? this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
    const res = this.historyMiner.mine({
      homeDir,
      codexHome,
      claudeHome,
      codingStore,
      dataDir: this.dataDir,
      store: this.store,
      maxFiles,
      minSessions,
      precedentStore: this.precedentMemory
    });
    try {
      const synced = syncLearnedMergeHabitsToPreferences(this.store.preferences(), {
        minedHabits: res?.habits ?? this.historyMiner.listHabits(),
        precedents: this.precedentMemory.list()
      });
      if (synced?.updated) this.store.savePreferences(synced.prefs);
    } catch { /* non-fatal preference sync */ }
    return res;
  }

  maybeMinePrecedentHistory(now = this.now()) {
    if (this.config?.historyMiner?.enabled === false || this.deps?.skipHistoryMine === true) return null;
    const intervalMs = Number(this.config?.historyMiner?.intervalMs) || (30 * MIN);
    if (this._lastHistoryMineAt && now - this._lastHistoryMineAt < intervalMs) return null;
    this._lastHistoryMineAt = now;
    try {
      return this.minePrecedentHistory({ force: false });
    } catch {
      return null;
    }
  }

  // Persists a queryable Goal Contract for every active session and verifies
  // whether idle/finished sessions actually completed their full in-scope goal
  // (continuing safe unfinished milestones/stages or raising an immediate owner
  // decision alert on Hard Red-Line gates and genuine owner-only blockers).
  processGoalCompletionContracts({
    items = [],
    decisions = [],
    asks = [],
    askedThreadKeys = new Set(),
    prs = new Map(),
    started = this.now(),
    config = this.config,
    indexedSessionsByKey = null
  } = {}) {
    const store = this.store;
    const ownerAnswers = this.ownerAnswerThreads(started);
    const resolveIndexedSession = (key) => {
      if (!key) return null;
      if (indexedSessionsByKey instanceof Map && indexedSessionsByKey.has(key)) {
        return indexedSessionsByKey.get(key) ?? null;
      }
      try {
        const idx = this.deps?.sessionIndex ?? this._sessionIndex ?? (this.dataDir ? this.sessionIndex : null);
        if (typeof idx?.getSessionSync === "function") return idx.getSessionSync(key) ?? null;
      } catch { /* best effort */ }
      try {
        if (typeof this.runtime?.sessionIndex?.getSessionSync === "function") {
          return this.runtime.sessionIndex.getSessionSync(key) ?? null;
        }
      } catch { /* best effort */ }
      return null;
    };
    const removePassiveCompletionAsk = (threadKey) => {
      let removed = false;
      for (let i = asks.length - 1; i >= 0; i -= 1) {
        if (asks[i]?.threadKey === threadKey && asks[i]?.question?.kind === "completed") {
          asks.splice(i, 1);
          removed = true;
        }
      }
      if (removed && !asks.some((a) => a?.threadKey === threadKey)) {
        askedThreadKeys.delete(threadKey);
      }
    };

    const removeGenericGoalContinuation = (threadKey) => {
      for (let i = decisions.length - 1; i >= 0; i -= 1) {
        if (decisions[i]?.threadKey === threadKey && decisions[i]?.action === "nudge" && decisions[i]?.playbook === "goal-continuation") {
          decisions.splice(i, 1);
        }
      }
    };

    for (const { thread, classified, pr: itemPr, prUnreadable: itemPrUnreadable } of items) {
      if (!thread?.key || thread.excluded || thread.archived) continue;
      if (thread.watchOnly || thread.meta?.watchOnly) continue;
      const existingContract = this.goalContracts.get(thread.key);
      const indexedSession = !existingContract || existingContract.missingOwnerGoal || isServiceTurn(existingContract.goal)
        ? resolveIndexedSession(thread.key) : null;
      const fallbackPrRef = itemPr?.ref ?? thread.prRefs?.[0] ?? existingContract?.prRef ?? indexedSession?.prRefs?.[0] ?? null;
      const activeGoal = (() => {
        try { return this.activeWork.findActiveGoalForThread(thread.key, fallbackPrRef); }
        catch { return null; }
      })();
      const resolvedPrRef = itemPr?.ref ?? thread.prRefs?.[0] ?? activeGoal?.prRef ?? existingContract?.prRef ?? indexedSession?.prRefs?.[0] ?? null;
      const pr = itemPr ?? (resolvedPrRef ? (prs.get(resolvedPrRef) ?? null) : null);
      const contract = this.goalContracts.syncThread(thread, { activeGoal, pr, indexedSession });
      if (!contract) continue;
      const effectivePr = pr ?? (contract.prRef ? (prs.get(contract.prRef) ?? null) : null);
      if (contract.ownerStoppedContinuation) {
        removeGenericGoalContinuation(thread.key);
      }

      if (!classified || classified.state === "running" || classified.state === "waiting-ci") continue;
      if (classified.state === "infra-blocked") continue;
      if (deliberateStop(thread)) continue;
      if (store.mutedUntil(thread.key) || ownerAnswers.has(thread.key)) continue;
      const hasNonGenericSend = decisions.some((d) => d.threadKey === thread.key && SENDING.has(d.action) && d.playbook !== "goal-continuation");
      if (hasNonGenericSend) continue;
      const liveAsks = asks.filter((a) => a?.threadKey === thread.key && a?.question?.kind !== "completed");
      const localCheck = liveAsks.length === 1 && requestedLocalCheck(liveAsks[0].question, thread, activeGoal, contract)
        && this.activeWork.state.items.filter((g) => g.owner?.threadKey === thread.key && g.state !== "done").length === 1
        && !store.openQuestions().some((q) => (q.threadKey === thread.key || q.threadKeys?.includes(thread.key))
          && (q.dedupeKey !== liveAsks[0].question.dedupeKey || isQuestionSnoozed(q, started)));
      if (liveAsks.length && !localCheck) continue;

      // Honor linked ActiveWork item nudge permissions, snooze, and completion state
      // (including recently owner-verified completed items that findActiveGoalForThread filters out).
      const completedLinkedGoal = activeGoal
        ? null
        : (() => {
            try {
              const allItems = this.activeWork?.state?.items ?? [];
              const prKey = String(effectivePr?.ref ?? thread.prRefs?.[0] ?? contract.prRef ?? "").toLowerCase();
              const matches = allItems.filter((it) =>
                it
                && (it.state === "done" || it.outcomeVerified === true)
                && (it.owner?.threadKey === thread.key || (prKey && String(it.prRef ?? "").toLowerCase() === prKey))
              );
              if (!matches.length) return null;
              matches.sort((a, b) => (Date.parse(b.completedAt ?? b.updatedAt ?? "") || 0) - (Date.parse(a.completedAt ?? a.updatedAt ?? "") || 0));
              return matches[0];
            } catch {
              return null;
            }
          })();
      if (completedLinkedGoal) {
        const doneAtMs = Date.parse(completedLinkedGoal.completedAt ?? completedLinkedGoal.updatedAt ?? "") || 0;
        const latestOwnerMs = !String(thread.lastUserText ?? "").trimStart().startsWith(SUPERVISOR_PREFIX)
          ? (Date.parse(thread.lastUserAt ?? "") || 0)
          : 0;
        if (doneAtMs === 0 || latestOwnerMs <= doneAtMs + 1000) {
          removeGenericGoalContinuation(thread.key);
          this.goalContracts.markStatus(thread.key, "verified_done", { currentStage: "verified_done", at: started });
          continue;
        }
      }
      if (activeGoal && (activeGoal.state === "done" || activeGoal.outcomeVerified === true)) continue;

      // Do not continue over an owner message sent after the agent's last reply.
      const lastUserMs = Date.parse(thread.lastUserAt ?? "") || 0;
      const lastAgentMs = Date.parse(thread.lastAgentAt ?? "") || 0;
      if (lastUserMs > 0 && lastAgentMs > 0 && lastUserMs > lastAgentMs + 1000) continue;

      const ownerRecentMs = Number(config.limits?.ownerRecentMs ?? 10 * 60_000);
      const idleBeforeNudgeMs = Number(config.limits?.idleBeforeNudgeMs ?? 15 * 60_000);
      const ownerDrivenMs = Number(config.limits?.ownerDrivenMs ?? 3 * 60 * 60_000);
      const rawLastUserText = String(thread.lastUserText ?? "").trim();
      const ownerSpokeRecently = Boolean(
        !rawLastUserText.startsWith(SUPERVISOR_PREFIX)
        && lastUserMs > 0
        && (started - lastUserMs) < ownerRecentMs
      );
      const latestActivityMs = Math.max(lastAgentMs, Date.parse(thread.lastActivityAt ?? "") || 0);
      const threadRecentlyActive = Boolean(
        latestActivityMs > 0
        && (started - latestActivityMs) < idleBeforeNudgeMs
      );
      const isOwnerCarryOn = /^(?:continue|keep going|go(?: on| ahead)?|yes|yep|ok(?:ay)?|proceed|do it|finish(?: it| up)?|merge(?: it)?|ship it|get (?:it|this) (?:merged|done|across the finish line))\b[\s.!]*$/i.test(rawLastUserText)
        || /^Owner\s+answer:/i.test(rawLastUserText);
      const isOwnerHoldActive = (ledger) => {
        if (ownerSpokeRecently || threadRecentlyActive) return true;
        if (!rawLastUserText || rawLastUserText.startsWith(SUPERVISOR_PREFIX) || isOwnerCarryOn || lastUserMs <= 0) return false;
        const lastSentNudge = [...(ledger?.nudges ?? [])].reverse().find((e) => ["sent", "failed", "owner-answer"].includes(e?.status));
        const lastNudgeStartMs = Date.parse(lastSentNudge?.sentAt ?? lastSentNudge?.at ?? ledger?.lastNudgeAt ?? "") || 0;
        return lastNudgeStartMs > 0 && lastUserMs > lastNudgeStartMs && (started - lastUserMs) < ownerDrivenMs;
      };

      // If the owner recently tapped Merge & Deploy for this PR (and the deploy
      // instruction was actually delivered or queued), propagate non-prod deploy
      // authorization onto the contract BEFORE evaluating completion so the
      // workflow resumes/continues cleanly instead of re-asking or stalling.
      // Production deploys remain strictly owner-gated, and failed deploy-message
      // deliveries keep the actionable deploy gate visible.
      const contractPrKey = mergeAttemptKey(effectivePr?.ref ?? contract.prRef ?? null);
      if (!contract.requiresProdDeploy && !contract.deployAuthorized && !contract.deployRevoked) {
        const recentActions = Array.isArray(store.state?.actions) ? store.state.actions : [];
        const goalUpdatedMs = Date.parse(String(contract.goalUpdatedAt ?? ""));
        const latestNonSupervisorOwnerMs = (!rawLastUserText.startsWith(SUPERVISOR_PREFIX) && !/^Owner\s+merged\b/i.test(rawLastUserText))
          ? lastUserMs
          : 0;
        const recentlyAuthorizedDeploy = recentActions.some((a) => {
          if (!a || a.status !== "done") return false;
          if (!/(?:^|-)(?:admin-)?merge-deploy$/i.test(String(a.playbook ?? ""))) return false;
          if (!["sent", "queued"].includes(String(a.deployDeliveryStatus ?? ""))) return false;
          const actionMs = Date.parse(String(a.at ?? ""));
          if (!Number.isFinite(actionMs)) return false;
          const ageMs = started - actionMs;
          if (ageMs < -60_000 || ageMs > 24 * 60 * 60_000) return false;
          // Bind recovered authorization to the current goal version: reject any
          // merge-deploy action that predates a goal/criteria edit or newer owner turn,
          // or was recorded against a different goalDigest/goalUpdatedAt.
          if (Number.isFinite(goalUpdatedMs) && actionMs < goalUpdatedMs) return false;
          if (latestNonSupervisorOwnerMs > 0 && latestNonSupervisorOwnerMs > actionMs + 1000) return false;
          if (a.goalDigest && contract.goalDigest && a.goalDigest !== contract.goalDigest) return false;
          if (a.goalUpdatedAt && contract.goalUpdatedAt && a.goalUpdatedAt !== contract.goalUpdatedAt) return false;
          if (contractPrKey && mergeAttemptKey(a.prRef) === contractPrKey) return true;
          return !contractPrKey && a.threadKey === thread.key && ageMs <= 30 * 60_000;
        });
        if (recentlyAuthorizedDeploy) {
          this.goalContracts.resetContinuations(thread.key, {
            authorizeDeploy: true,
            authorizeProdDeploy: false,
            at: started
          });
        }
      }

      const resolveOpenDeployApprovalGates = (tk, reason = "already deployed and verified live") => {
        for (const openQ of store.openQuestions()) {
          if (!openQ || openQ.threadKey !== tk) continue;
          const isDeployGate = (Boolean(openQ.meta?.goalContractId) || String(openQ.dedupeKey ?? "").startsWith("goal-gate:"))
            && (openQ.meta?.ownerGate === "deploy_approval" || String(openQ.dedupeKey ?? "").includes(":deploy_approval:"));
          if (!isDeployGate) continue;
          store.resolveQuestion(openQ.id, reason);
          this.resolveOutreach?.(openQ, "resolved", "dismissed");
        }
      };

      const threadAgentReplyText = thread.lastAgentFull || thread.lastAgentText || "";
      const threadAlreadyDeployedLive = Boolean(threadAgentReplyText) && isAlreadyDeployedAndVerified(threadAgentReplyText);
      if (threadAlreadyDeployedLive) {
        resolveOpenDeployApprovalGates(thread.key, "already deployed and verified live");
      }

      const prUnreadable = Boolean(itemPrUnreadable || ((thread.prRefs?.length || contract.prRef) && !effectivePr));
      let verdict = evaluateGoalCompletion(contract, thread, { pr: effectivePr, prUnreadable, classified, now: started });
      if (localCheck) {
        if (prUnreadable || verdict.scopeRestricted || verdict.staleReport || verdict.peerWait
          || !["waiting", "continue_goal"].includes(verdict.verdict) || activeGoal.awaitingFollowup
          || !goalAcceptsAutoContinuation(activeGoal, started)) continue;
        const check = thread.lastAgentText?.match(/unit tests|typecheck|lint checks/i)?.[0];
        if (!check) continue;
        verdict = {
          verdict: "continue_goal", nextStage: "implement_and_verify",
          reason: "owner already requested local verification",
          continuationMessage: SUPERVISOR_PREFIX + " Run the requested local " + check + " once, in the existing isolated workspace. Report the result and evidence. Do not change permissions, install dependencies, modify shared data, spend, publish, merge, deploy, or send external messages. If blocked, give the exact missing prerequisite."
        };
      }
      if (verdict.verdict === "verified_done") {
        removeGenericGoalContinuation(thread.key);
        resolveOpenDeployApprovalGates(thread.key, "goal verified complete");
        this.goalContracts.markStatus(thread.key, "verified_done", { currentStage: "verified_done", at: started });
        continue;
      }
      if (contract.ownerStoppedContinuation || verdict.scopeRestricted) {
        removeGenericGoalContinuation(thread.key);
      }

      // Reconcile automatically inferred completion-prose / untrusted-zero holds
      // when the structured goal verifier proves in-scope work, a gate, or a
      // blocker is still unresolved, while preserving genuine owner-imposed holds
      // (explicit awaitingFollowup, paused, snoozed, or explicit 0-remaining).
      if (
        activeGoal
        && activeGoal.awaitingFollowup === true
        && (
          activeGoal.awaitingFollowupSource === "auto_completion_prose"
          || activeGoal.awaitingFollowupSource === "auto_untrusted_zero_remaining"
          || activeGoal.awaitingFollowupSource === "pr_settled"
        )
        && ["continue_goal", "awaiting_owner_gate", "blocked_on_owner"].includes(verdict.verdict)
      ) {
        activeGoal.awaitingFollowup = false;
        activeGoal.awaitingFollowupSource = null;
        this.activeWork._save?.();
      }
      const activeGoalAllowsAutoContinue = !activeGoal
        || (activeGoal.permittedNudges === "resume_owner" && goalAcceptsAutoContinuation(activeGoal, started));

      const isJudgeOrGateWait = (d) => d.threadKey === thread.key
        && d.action === "wait"
        && (
          d.judgeOutcome === "wait"
          || d.judgePending === true
          || /^(?:judge|decisions)(?:\s+gate)?(?::|\s+(?:unavailable|paused))/i.test(String(d.reason ?? ""))
          || /\bno reply since\b|owner is driving this thread/i.test(String(d.reason ?? ""))
        );

      if (verdict.verdict === "continue_goal") {
        if (!activeGoalAllowsAutoContinue) continue;
        if (this.mode !== "auto" || !allowsAutonomousPaseoAction(thread, config, this.runtime)) continue;
        if (decisions.some(isJudgeOrGateWait)) continue;
        const staleAtMs = lastStaleNudgeAt(store, thread.key);
        if (staleAtMs !== null && (started - staleAtMs) < STALE_NUDGE_COOLDOWN_MS) continue;
        const ledger = store.ledgerFor(thread.key);
        if (isOwnerHoldActive(ledger)) {
          removeGenericGoalContinuation(thread.key);
          continue;
        }
        const lastSentNudge = [...(ledger.nudges ?? [])].reverse().find((entry) => entry?.status === "sent");
        const lastSentNudgeMs = Date.parse(lastSentNudge?.sentAt ?? lastSentNudge?.at ?? "") || 0;
        const awaitingReplyToPriorNudge = Boolean(
          lastSentNudgeMs > 0
          && lastSentNudgeMs > lastAgentMs
          && (started - lastSentNudgeMs) < Math.max(config.limits.nudgeCooldownMs * 2, 60 * MIN)
        );
        const lastNudgeMs = Math.max(
          Date.parse(ledger.lastNudgeAt ?? "") || 0,
          Date.parse(ledger.nudges.at(-1)?.at ?? "") || 0,
          Date.parse(contract.lastContinuationAt ?? "") || 0
        );
        const cooldownOk = !awaitingReplyToPriorNudge
          && started - lastNudgeMs >= config.limits.nudgeCooldownMs
          && (ledger.attemptsWithoutProgress ?? 0) < config.limits.maxNudgesWithoutProgress;
        const route = cooldownOk ? chooseRoute(thread, "auto", this.lastDelivery) : null;
        if (!route) continue;
        removePassiveCompletionAsk(thread.key);
        removeGenericGoalContinuation(thread.key);
        const matchedHabit = this.historyMiner.matchHabitForThread(thread, {
          precedentStore: this.precedentMemory,
          contract,
          activeGoal,
          pr
        });
        const activeAcceptanceText = Array.isArray(activeGoal?.acceptanceCriteria)
          ? activeGoal.acceptanceCriteria.filter(Boolean).join("\n")
          : String(activeGoal?.acceptanceCriteria ?? "");
        const goalBinding = {
          goalDigest: contract.goalDigest ?? null,
          goalUpdatedAt: contract.goalUpdatedAt ?? null,
          activeGoalId: activeGoal?.id ?? null,
          activeGoalUpdatedAt: activeGoal?.goalUpdatedAt ?? null,
          activeGoalDigest: activeGoal?.goal ? goalDigestForText(activeGoal.goal) : null,
          activeGoalCriteriaDigest: activeGoal ? shortHash(`${activeGoal.doneCriteria ?? ""}\n${activeAcceptanceText}`) : null,
          prRef: pr?.ref ?? contract.prRef ?? null
        };
        const messageHash = shortHash(verdict.continuationMessage);
        const fourHoursAgo = started - 4 * 60 * MIN;
        const currentHeadOid = pr?.headOid ?? null;
        const recentSameGoalNudges = (ledger.nudges ?? []).filter((entry) => {
          if (entry?.playbook !== "goal-contract-continue" || entry?.status !== "sent") return false;
          const ts = Date.parse(entry.sentAt ?? entry.at ?? "") || 0;
          if (ts < fourHoursAgo) return false;
          const sameHead = !currentHeadOid || !entry.progressMark?.head || entry.progressMark.head === currentHeadOid;
          return sameHead;
        });
        if (repeatsLastSend(thread, ledger, messageHash) || recentSameGoalNudges.length >= 2) {
          continue;
        }
        if (localCheck) asks.splice(asks.indexOf(liveAsks[0]), 1);
        decisions.push({
          threadKey: thread.key,
          state: classified.state,
          action: "nudge",
          playbook: "goal-contract-continue",
          route,
          judged: true,
          reason: `goal incomplete (${verdict.nextStage}): ${verdict.reason}`,
          message: verdict.continuationMessage,
          messageHash,
          progressMark: nudgeProgressMark(pr, activeGoal),
          goalBinding,
          goalContractMeta: {
            nextStage: verdict.nextStage,
            goalDigest: contract.goalDigest ?? null,
            goalUpdatedAt: contract.goalUpdatedAt ?? null
          },
          ...(matchedHabit ? {
            precedentMeta: {
              precedentId: matchedHabit.precedentId,
              summary: matchedHabit.summary,
              confidence: matchedHabit.confidence,
              source: matchedHabit.source
            }
          } : {})
        });
        askedThreadKeys.add(thread.key);
        continue;
      }

      // If no structured GoalContract stage fired, consult active non-advisory
      // mined owner workflow habits (e.g. after-fix verify/PR, QA bugfix loop)
      // while honoring ActiveWork permissions, peer-agent waits, cooldowns, and Hard Red Lines.
      if (verdict.peerWait) {
        removeGenericGoalContinuation(thread.key);
        continue;
      }
      if (verdict.verdict === "waiting" && contract.autoContinue && !contract.ownerStoppedContinuation && !verdict.scopeRestricted && !verdict.peerWait && !verdict.staleReport && activeGoalAllowsAutoContinue && this.mode === "auto" && allowsAutonomousPaseoAction(thread, config, this.runtime)) {
        if (decisions.some((d) => d.threadKey === thread.key && (SENDING.has(d.action) || isJudgeOrGateWait(d)))) continue;
        const staleAtMs = lastStaleNudgeAt(store, thread.key);
        if (staleAtMs !== null && (started - staleAtMs) < STALE_NUDGE_COOLDOWN_MS) continue;
        const ledger = store.ledgerFor(thread.key);
        if (isOwnerHoldActive(ledger)) {
          removeGenericGoalContinuation(thread.key);
          continue;
        }
        const matchedHabit = this.historyMiner.matchHabitForThread(thread, {
          precedentStore: this.precedentMemory,
          contract,
          activeGoal,
          pr
        });
        if (matchedHabit?.matched && matchedHabit.directive) {
          const lastNudgeMs = Math.max(
            Date.parse(ledger.lastNudgeAt ?? "") || 0,
            Date.parse(ledger.nudges.at(-1)?.at ?? "") || 0,
            Date.parse(contract.lastContinuationAt ?? "") || 0
          );
          const habitPlaybook = `precedent:${matchedHabit.precedentId}`;
          const genuineOwnerTurnIso = ownerTurnAt(thread);
          const lastOwnerMs = Date.parse(genuineOwnerTurnIso ?? "") || 0;
          const alreadySentHabit = ledger.nudges.some((entry) =>
            entry?.playbook === habitPlaybook
            && entry?.status === "sent"
            && (Date.parse(entry.sentAt ?? entry.at ?? "") || 0) >= lastOwnerMs
          );
          const habitHash = shortHash(matchedHabit.directive);
          const habitBudgetKey = `${thread.key}|${habitPlaybook}|${habitHash}`;
          const habitBudget = store.continuationBudget(habitBudgetKey);
          const habitEvidence = continuationEvidence(activeGoal, pr, {
            prUnreadable: Boolean(thread.prRefs?.length && !pr),
            previous: habitBudget,
            ownerTurn: genuineOwnerTurnIso
          });
          const habitSpent = Boolean(habitEvidence && budgetSends(habitBudget, habitEvidence.key) >= PRECEDENT_MAX_SENDS);
          const cooldownOk = started - lastNudgeMs >= config.limits.nudgeCooldownMs
            && (ledger.attemptsWithoutProgress ?? 0) < config.limits.maxNudgesWithoutProgress;
          const route = !alreadySentHabit && !habitSpent && cooldownOk ? chooseRoute(thread, "auto", this.lastDelivery) : null;
          if (route) {
            removePassiveCompletionAsk(thread.key);
            const habitAcceptanceText = Array.isArray(activeGoal?.acceptanceCriteria)
              ? activeGoal.acceptanceCriteria.filter(Boolean).join("\n")
              : String(activeGoal?.acceptanceCriteria ?? "");
            decisions.push({
              threadKey: thread.key,
              state: classified.state,
              action: "nudge",
              playbook: habitPlaybook,
              route,
              judged: true,
              reason: matchedHabit.summary,
              message: matchedHabit.directive,
              messageHash: habitHash,
              progressMark: nudgeProgressMark(pr, activeGoal),
              goalBinding: {
                goalDigest: contract.goalDigest ?? null,
                goalUpdatedAt: contract.goalUpdatedAt ?? null,
                activeGoalId: activeGoal?.id ?? null,
                activeGoalUpdatedAt: activeGoal?.goalUpdatedAt ?? null,
                activeGoalDigest: activeGoal?.goal ? goalDigestForText(activeGoal.goal) : null,
                activeGoalCriteriaDigest: activeGoal ? shortHash(`${activeGoal.doneCriteria ?? ""}\n${habitAcceptanceText}`) : null,
                prRef: pr?.ref ?? contract.prRef ?? null
              },
              budget: { key: habitBudgetKey, evidenceKey: habitEvidence.key, evidence: habitEvidence.evidence, threadKey: thread.key },
              precedentMeta: {
                precedentId: matchedHabit.precedentId,
                summary: matchedHabit.summary,
                confidence: matchedHabit.confidence,
                source: matchedHabit.source
              }
            });
            askedThreadKeys.add(thread.key);
            continue;
          }
        }
      }

      const activeGoalSnoozed = Boolean(
        activeGoal?.state === "paused"
        || (activeGoal?.state === "snoozed" && (!Number.isFinite(Date.parse(activeGoal.snoozedUntil ?? "")) || Date.parse(activeGoal.snoozedUntil ?? "") > started))
        || (activeGoal?.snoozedUntil && Date.parse(activeGoal.snoozedUntil) > started)
      );
      if ((verdict.verdict === "awaiting_owner_gate" || verdict.verdict === "blocked_on_owner") && !activeGoalSnoozed) {
        this.goalContracts.markStatus(thread.key, verdict.verdict, {
          currentStage: verdict.currentStage,
          ownerBlockedOn: verdict.blockedReason,
          at: started
        });
        removeGenericGoalContinuation(thread.key);
        removePassiveCompletionAsk(thread.key);
        const label = clampText(redactSecrets(contract.title || thread.title || thread.key), 64);
        const isMergeGate = verdict.ownerGate === "pr_merge" && pr?.ref;
        if (isMergeGate && asks.some((a) => a?.question?.kind === "ready" && String(a?.question?.prRef ?? "").toLowerCase() === String(pr.ref).toLowerCase())) {
          continue;
        }
        if (verdict.ownerGate === "deploy_approval") {
          if (threadAlreadyDeployedLive) {
            resolveOpenDeployApprovalGates(thread.key, "already deployed and verified live");
            continue;
          }
          // Dedupe deploy_approval asks per threadKey against both queued asks
          // and non-stale open questions so duplicate cards on the same session
          // cannot pile up, while keeping separate sessions independently
          // actionable so approval delivery is never dropped.
          const isDeployAsk = (q) => Boolean(
            q && (
              q.meta?.ownerGate === "deploy_approval"
              || String(q.dedupeKey ?? "").includes(":deploy_approval:")
              || /^Ready to deploy\b/i.test(String(q.title ?? ""))
            )
          );
          const sameDeployScope = (q) => {
            if (!isDeployAsk(q)) return false;
            if (!q.threadKey || q.threadKey !== thread.key) return false;
            if (typeof this.isStaleGoalGateQuestion === "function" && this.isStaleGoalGateQuestion(q, q.threadKey)) {
              return false;
            }
            const existingRequiresProd = q.meta?.requiresProdDeploy === "true" || /production/i.test(String(q.title ?? ""));
            if (contract.requiresProdDeploy && !existingRequiresProd) return false;
            return true;
          };
          if (asks.some((a) => sameDeployScope(a?.question)) || store.openQuestions().some(sameDeployScope)) {
            continue;
          }
        }
        const options = isMergeGate
          ? ["Check PR", "skip"]
          : verdict.ownerGate === "global_flag_rollout"
            ? ["Enable globally", "Keep staged", "open thread"]
            : verdict.ownerGate === "deploy_approval"
              ? (contract.requiresProdDeploy
                ? ["Deploy to production & QA", "Deploy to staging only", "Hold deploy", "open thread"]
                : ["Deploy & QA", "Hold deploy", "open thread"])
              : verdict.ownerGate === "store_submit"
                ? ["Submit for review", "Hold submission", "open thread"]
                : ["Unblocked — resume", "open thread"];
        const title = isMergeGate
          ? `PR ready for merge review: ${label}`
          : verdict.ownerGate === "global_flag_rollout"
            ? `Enable feature flag globally? ${label}`
            : verdict.ownerGate === "deploy_approval"
              ? (contract.requiresProdDeploy
                ? `Ready to deploy to production & QA? ${label}`
                : `Ready to deploy & QA? ${label}`)
              : verdict.ownerGate === "store_submit"
                ? `Submit for store review? ${label}`
                : `Owner unblock needed: ${label}`;
        const progressSummary = clampText(redactSecrets(thread.lastAgentFull || thread.lastAgentText || ""), 480);
        const blockerSummary = clampText(redactSecrets(verdict.blockedReason || verdict.reason || "Owner approval needed."), 250);
        const body = clampText(
          redactSecrets(
            `Blocked on: ${blockerSummary}`
            + (progressSummary ? ` Progress: ${progressSummary}` : "")
          ),
          config.limits.bodyMax || 220
        );
        const roundSuffix = Number(contract.continuationRound ?? 0) > 0 ? `:r${contract.continuationRound}` : "";
        const goalVersionSuffix = contract.goalUpdatedAt ? `:v${shortHash(String(contract.goalUpdatedAt)).slice(0, 8)}` : "";
        asks.push({
          threadKey: thread.key,
          action: "ask-user",
          playbook: null,
          question: {
            kind: isMergeGate ? "ready" : "agent-ask",
            dedupeKey: `goal-gate:${thread.key}:${verdict.ownerGate || verdict.currentStage || "blocked"}${roundSuffix}:${shortHash(verdict.blockedReason || verdict.reason || "")}${contract.goalDigest ? `:${contract.goalDigest}` : ""}${goalVersionSuffix}`,
            threadKey: thread.key,
            prRef: pr?.ref ?? contract.prRef ?? null,
            title,
            body,
            options,
            risky: true,
            askContext: clampTail(
              redactSecrets(
                `${thread.lastAgentFull || thread.lastAgentText || ""}\nBlocked on: ${blockerSummary}`
              ),
              config.limits.excerptMax
            ),
            agentAskedAt: thread.lastAgentAt ?? null,
            reviewBrief: {
              context: clampText(redactSecrets("Goal: " + (contract.goal || label)), 240),
              whatChanged: progressSummary || blockerSummary || null,
              decision: blockerSummary || null,
              recommendation: contract.checkpoint === "review_first"
                ? "You asked to review this step first. Check the result before allowing it to proceed."
                : "Check the evidence against the goal. Only authorize the named step if it is in scope.",
              suggestedReplies: options.slice(0, 3),
              deterministic: true
            },
            meta: {
              wall: "true",
              ownerBlocker: "true",
              goalContractId: contract.threadKey,
              goalDigest: String(contract.goalDigest ?? ""),
              ...(contract.goalUpdatedAt ? { goalUpdatedAt: String(contract.goalUpdatedAt) } : {}),
              ...(contract.requiresProdDeploy ? { requiresProdDeploy: "true" } : {}),
              goalStage: String(verdict.currentStage ?? ""),
              ...(verdict.ownerGate ? { ownerGate: String(verdict.ownerGate) } : {}),
              ...(verdict.blockedMilestoneId ? { blockedMilestoneId: String(verdict.blockedMilestoneId) } : {}),
              ...(verdict.blockedMilestoneLabel ? { blockedMilestoneLabel: String(verdict.blockedMilestoneLabel) } : {})
            }
          }
        });
        askedThreadKeys.add(thread.key);
      }
    }
  }

  getActiveWork(options = {}) {
    return this.activeWork.getActiveWork(options);
  }

  /// The catch-up's "what the Supervisor did": its own executions after a
  /// cursor, from every kept action (not the state's latest 50).
  catchUpActions({ after = null, limit = 50 } = {}) {
    return catchUpActionsAfter(this.store.actions(this.config.limits.maxActionsKept), { after, limit });
  }

  trackWork(input = {}) {
    const result = this.activeWork.trackWork(input);
    this.emitFleet("active-work-updated");
    if (input?.state === "done" || input?.outcomeVerified === true || result?.item?.state === "done" || result?.item?.outcomeVerified === true) {
      this.emitFleet("requests-updated");
    }
    return result;
  }

  scheduleActiveWorkRecheck(id, input = {}) {
    const result = this.activeWork.scheduleRecheck(id, input);
    if (result?.ok) this.emitFleet("active-work-recheck-scheduled");
    return result;
  }

  listActiveWorkRechecks(options = {}) {
    return this.activeWork.listRechecks(options);
  }

  async verifyGoalProgress(input = {}) {
    const result = await this.activeWork.verifyGoalProgress(input);
    this.emitFleet("active-work-updated");
    this.emitFleet("requests-updated");
    return result;
  }

  // What the persisted source -> continuation link says about failing this
  // session over again. The link outlives restarts (store state), and the
  // continuation is read by id, not found in a recent-first list or this
  // scan's shortlist, so an old, sleeping or busy continuation is still
  // seen. { status: "none" } there is no usable link (none recorded, or the
  // owner archived the continuation); { status: "reuse", ... } it owns the
  // work; { status: "blocked", ... } its state is unknown: nothing may be
  // created. unconfirmed: an earlier create never came back; approved: the
  // owner said create one anyway.
  async linkedFailoverContinuation(sourceKey) {
    const intent = this.store.failoverIntent(sourceKey);
    const approved = intent?.status === "owner-approved";
    let unconfirmed = intent?.status === "pending";
    // The work's current owner: the recorded link, followed down the chain
    // (A -> B -> C when B failed over too). A link back to a session that
    // handed its work to this one (a cycle) is not a continuation.
    const ancestors = this.store.failoverAncestors(sourceKey);
    let currentKey = null;
    const seen = new Set([sourceKey]);
    for (let next = this.store.providerFailoverFor(sourceKey)?.newKey; next && !seen.has(next) && !ancestors.has(next); next = this.store.providerFailoverFor(next)?.newKey) {
      currentKey = next;
      seen.add(next);
    }
    const parsed = currentKey ? parsePaseoThreadKey(currentKey) : null;
    if (!parsed) {
      // A pending create intent with no linked continuation that is older than
      // 15 minutes (after multiple Paseo scans saw no match) is stale: clear it
      // so the thread is not permanently bricked in a `Failover held` loop.
      const intentAtMs = Date.parse(intent?.at ?? "");
      if (unconfirmed && Number.isFinite(intentAtMs) && this.now() - intentAtMs >= 15 * MIN) {
        this.store.clearFailoverIntent(sourceKey);
        unconfirmed = false;
      }
      return { status: "none", approved, unconfirmed };
    }
    const read = await (this.deps.readPaseoAgent ?? readPaseoAgent)({
      config: this.config,
      serverId: parsed.serverId,
      agentId: parsed.agentId,
      factory: this.deps.paseoFactory
    });
    if (!read?.ok) {
      if (approved) return { status: "none", approved, unconfirmed };
      return {
        status: "blocked",
        reason: "unknown",
        newKey: currentKey,
        detail: `the continuation it already has (${currentKey}) could not be read: ${read?.detail ?? "unknown state"}`
      };
    }
    const state = paseoAgentState(read.agent);
    if (state === "archived") return { status: "none", approved, unconfirmed, archivedKey: currentKey };
    if (state === "unknown" && !approved) {
      return { status: "blocked", reason: "unknown", newKey: currentKey, detail: `the continuation it already has (${currentKey}) reports status "${clampText(String(read.agent?.status ?? "none"), 30)}"` };
    }
    const agent = read.agent;
    const provider = agent.model && !String(agent.provider ?? "").includes("/")
      ? `${agent.provider}/${agent.model}`
      : String(agent.provider ?? "alternate");
    return {
      status: "reuse",
      newKey: currentKey,
      state,
      provider,
      title: clampText(redactSecrets(String(agent.title ?? "")), 72) || null
    };
  }

  // The failed session's work stays with a continuation it already has: its
  // goals, assignment and open limit/error asks move there, the source is
  // muted, and (for a new failure) a short handoff note is queued for the
  // continuation. The note goes through the owner-message queue, which waits
  // behind a running turn and wakes a sleeping chat; it is never typed into
  // a turn in progress.
  adoptFailoverContinuation(sourceThread, { newKey, provider = null, title = null, state = "idle", sig = null, reason = null, exhaustedProvider = null, fromModel = null, toProvider = null, toModel = null, queueNote = false, via = "link" } = {}) {
    const cleanKey = sourceThread.key;
    const nowMs = this.now();
    const prevAssign = this.store.threadAssignment?.(cleanKey) ?? null;
    if (prevAssign && !this.store.threadAssignment?.(newKey)) this.store.assignThread(newKey, prevAssign);
    const reassignedGoalIds = this.activeWork.reassignSessionOwner(cleanKey, newKey, {
      label: title || sourceThread.title || null,
      note: `Adopted existing continuation (${provider || "alternate"})`
    });
    const resetMs = Date.parse(sourceThread.error?.resetAt ?? "");
    const muteHours = Number.isFinite(resetMs) && resetMs > nowMs
      ? Math.min(72, Math.max(1, Math.ceil((resetMs - nowMs) / (60 * MIN))))
      : 12;
    const failureSig = sig ?? failoverSignature(sourceThread);
    // When the work last moved to this continuation: what the original chat
    // said after that is news the continuation has not seen.
    const previousLink = this.store.providerFailoverFor(cleanKey);
    const srcProvRaw = String(sourceThread.meta?.provider ?? "").trim().toLowerCase();
    const parsedFromProvider = exhaustedProvider || srcProvRaw.split("/")[0] || null;
    const parsedFromModel = fromModel || String(sourceThread.meta?.model ?? "").trim().toLowerCase() || srcProvRaw.split("/").slice(1).join("/").trim() || null;
    const dstProvRaw = String(provider ?? "").trim().toLowerCase();
    const parsedToProvider = toProvider || dstProvRaw.split("/")[0] || null;
    const parsedToModel = toModel || dstProvRaw.split("/").slice(1).join("/").trim() || null;
    this.store.markCompletionReviewed(cleanKey, nowMs);
    this.store.mute(cleanKey, nowMs + muteHours * 60 * MIN);
    this.store.recordProviderFailover(cleanKey, {
      newKey,
      failureSig,
      fromProvider: parsedFromProvider,
      fromModel: parsedFromModel,
      toProvider: parsedToProvider,
      toModel: parsedToModel,
      errorKind: sourceThread.error?.kind ?? null
    });
    this.store.clearFailoverIntent(cleanKey);
    for (const q of this.store.openQuestions()) {
      const coversSingle = q.threadKey === cleanKey
        || (Array.isArray(q.threadKeys) && q.threadKeys.length === 1 && q.threadKeys[0] === cleanKey);
      if (coversSingle && ["limit", "session-error", "stuck"].includes(q.kind)) {
        this.store.resolveQuestion(q.id, `provider failover already continued in ${newKey}`);
        this.resolveOutreach(q, "failover", "acted");
      }
    }
    let queued = null;
    // A continuation the owner muted gets no automatic work: the reuse
    // still stands, but no note is queued for it.
    // Nor does a watch-only one (watched, never messaged by the Supervisor).
    const continuationThread = this.lastThreads.get(newKey) ?? this.knownThreads.get(newKey)
      ?? { key: newKey, id: parsePaseoThreadKey(newKey)?.agentId ?? null, kind: "paseo" };
    const continuationMuted = Boolean(this.store.mutedUntil(newKey))
      || Boolean(continuationThread.watchOnly) || isWatchOnlyThread(continuationThread, this.config);
    if (queueNote && !continuationMuted) {
      const label = clampText(redactSecrets(sourceThread.title || cleanKey), 72);
      const why = clampText(redactSecrets(String(reason || sourceThread.error?.text || "a provider limit")), 140);
      // When the work last moved off the original chat (to this continuation
      // or to an earlier one in its chain).
      const since = previousLink?.at ?? null;
      const news = failoverNewsSince(sourceThread, since);
      const message = [
        `${SUPERVISOR_PREFIX} The original chat "${label}" (${cleanKey}) hit ${why} again. You already continue its work here: do not start a second copy of it.`,
        news.length
          ? `It got these messages after the work moved to you; they may change what to do, so read them first and follow the newest owner instruction:\n${news.join("\n")}`
          : "Nothing new was said there since the work moved to you: keep going from where you are.",
        "The same red lines hold (no merges, production deploys, external customer messages or spend without the owner)."
      ].join("\n\n");
      queued = this.store.enqueueOwnerMessage({
        threadKey: newKey,
        message,
        source: "provider-failover",
        idempotencyKey: `failover:${cleanKey}:${failureSig}`
      });
    }
    const action = this.store.recordAction({
      kind: "nudge",
      playbook: "provider-failover",
      threadKey: newKey,
      route: "paseo-reuse",
      status: "done",
      reason: clampText(
        `Adopted existing continuation "${title || sourceThread.title || cleanKey}" (${provider || "alternate"}, ${state}) instead of duplicating ${cleanKey}${exhaustedProvider ? ` (${exhaustedProvider} blocked)` : ""}`,
        240
      ),
      detail: clampText(`Continued from ${cleanKey} in ${newKey} (${via})${queued ? `; handoff note queued${state === "busy" ? " behind its turn" : ""}` : ""}${queueNote && continuationMuted ? "; no note: the continuation is muted or watch-only" : ""}`, 240)
    });
    this.emitFleet("provider-failover");
    return { reassignedGoalIds, queued, actionId: action?.id ?? null };
  }

  // A failover that may not create a session (its lookup is ambiguous, the
  // continuation's state is unknown, or an earlier create is unconfirmed):
  // one owner question per source, the same dedupe key while it lasts.
  // Question bodies are short (bodyMax); the detail rides in meta too.
  failoverBlockedAsk(sourceThread, detail) {
    const label = clampText(redactSecrets(sourceThread.title || sourceThread.workspace || sourceThread.key), 72);
    const why = clampText(redactSecrets(String(detail ?? "the lookup was ambiguous").replace(/^Not creating a continuation:\s*/i, "").replace(/\.+$/, "")), 140);
    return {
      threadKey: sourceThread.key,
      action: "ask-user",
      playbook: null,
      question: {
        kind: "stuck",
        dedupeKey: `failover-blocked:${sourceThread.key}:${this.store.failoverHoldRound(sourceThread.key)}`,
        threadKey: sourceThread.key,
        prRef: sourceThread.prRefs?.[0] ?? null,
        title: `${label}: provider failover held`,
        body: `It needs a continuation; the Supervisor will not create one: ${why}. Check Paseo first. "keep going" creates one; "stop" mutes it.`,
        options: ["keep going", "stop"],
        meta: { failoverHeld: why, error: clampText(redactSecrets(String(sourceThread.error?.text ?? sourceThread.error?.kind ?? "")), 120) }
      }
    };
  }

  // A goal continuation that hit its repeat cap: one owner question with the
  // goal's current evidence (verified state, cursor, PR; the agent's reply
  // rides in the question's context snapshot). Its dedupe key names the
  // goal, the evidence and the budget round, so it is asked once, and again
  // only after "keep going".
  goalStalledAsk(thread, goal, { budget = null, evidence, pr = null, sends = 0 } = {}) {
    const label = clampText(redactSecrets(thread.title || thread.workspace || thread.key), 60);
    const cursor = goal.cursor
      ? `${goal.cursor.processed ?? "?"} done, ${goal.cursor.remaining ?? "?"} left`
      : (Number.isInteger(goal.remainingCount) ? `${goal.remainingCount} left` : "no cursor");
    const prRef = pr?.ref ?? goal.prRef ?? thread.prRefs?.[0] ?? null;
    const lastPr = evidence?.evidence?.pr ?? null;
    const prLine = pr
      ? `${prRef ?? "PR"} ${String(pr.state ?? "?").toLowerCase()}${pr.headOid ? ` @${String(pr.headOid).slice(0, 7)}` : ""}${pr.ci?.state ? ` CI ${String(pr.ci.state).toLowerCase()}` : ""}`
      : (lastPr ? `${lastPr.ref ?? "PR"} ${String(lastPr.state ?? "?").toLowerCase()} (last read)` : (prRef ? `${prRef} unread` : "no PR"));
    const since = budget?.firstAt ? ` since ${String(budget.firstAt).slice(11, 16)}Z` : "";
    const verified = goal.outcomeVerified ? "verified" : "unverified";
    const said = clampText(redactSecrets(stripAgentInternalMarkup(thread.lastAgentText || thread.lastAgentFull || "")), 120);
    return {
      threadKey: thread.key,
      action: "ask-user",
      playbook: null,
      question: {
        kind: "stuck",
        dedupeKey: `goal-stalled:${goal.id}:${evidence?.key ?? "none"}:${Number(budget?.round) || 0}`,
        threadKey: thread.key,
        prRef,
        title: `${label}: goal continuation sent ${sends}× with no progress`,
        // Evidence first: the goal text is what gets cut at bodyMax.
        body: `Sent ${sends}×${since}; still ${verified}, ${cursor}, ${prLine}. Replies moved none of it. Goal: "${clampText(redactSecrets(goal.goal), 200)}"`,
        options: ["keep going", "stop"],
        meta: {
          goalId: String(goal.id),
          goal: clampText(redactSecrets(goal.goal), 120),
          doneCriteria: clampText(redactSecrets(goal.doneCriteria || ""), 120),
          goalState: `${goal.state ?? "active"} / ${verified}`,
          cursor,
          pr: prLine,
          sends: String(sends),
          ...(said ? { agentReply: said } : {})
        }
      }
    };
  }

  async switchPaseoProvider(threadKey, { preferredProviders = ["claude", "codex", "antigravity"], reason = null, linked = null } = {}) {
    const cleanKey = typeof threadKey === "string" ? threadKey.trim() : "";
    const held = this.ownerDirective({ threadKey: cleanKey }, "act");
    if (held) return { ok: false, status: "blocked", detail: directiveReason(held.kind) };
    if (cleanKey.startsWith("coding:")) {
      if (preferredProviders?.length !== 1 || preferredProviders[0] !== "codex") {
        return { ok: false, status: "unsupported", detail: "Select Codex explicitly for a native handoff." };
      }
      const read = this._codingSessionSettings(cleanKey);
      if (!read?.ok) return read;
      const { agentId: id, provider, status } = read.settings;
      const store = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.();
      const chat = store.getChat(id);
      const binding = chat?.executionBinding;
      if (chat?.executionState !== "direct_owned" || binding?.runner !== "direct" || chat.archivedAt || chat.status === "closed") {
        return { ok: false, status: "unsupported", detail: "Only open, directly managed chats can be moved in place." };
      }
      const queue = this.runtime?.codingChatQueue ?? this.runtime?.getCodingChatQueue?.();
      if (status !== "ready" || queue?.list?.(id)?.some(item => ["queued", "editing", "dispatching", "streaming", "waiting_for_host"].includes(item.status))) {
        return { ok: false, status: status === "pending" ? "pending" : "busy", detail: "Resolve the pending turn or approval before switching." };
      }
      if (provider === "codex") return { ok: true, status: "unchanged", inPlace: true, newKey: cleanKey, provider };
      if (!["claude", "claude-code", "antigravity", "agy"].includes(provider) || [binding.modeId, chat.metadata?.modeId].includes("plan")) {
        return { ok: false, status: "unsupported", detail: "This provider or planning mode cannot be moved automatically." };
      }
      const model = this.store?.preferences?.()?.defaultModels?.codex ?? "gpt-6.2-sol";
      const brief = buildRedactedHandoffBrief(store, id);
      const updated = store.updateChat(id, {
        provider: "codex", model, status: "idle",
        executionBinding: { ...binding, provider: "codex", model, nativeSessionId: null, externalRef: id, resumeCommand: null, handoffBrief: brief },
        metadata: { ...chat.metadata, provider: "codex", model, nativeHandle: null, nativeSessionId: null, resumeCommand: null,
          failoverFromProvider: provider, failoverFromModel: chat.model, failoverThroughSeq: chat.lastSeq ?? 0, lastStatus: "idle" }
      });
      if (updated?.executionBinding?.provider !== "codex") return { ok: false, status: "unconfirmed", detail: "Could not confirm the Codex binding." };
      return { ok: true, status: "prepared", inPlace: true, newKey: cleanKey, provider: "codex", model, detail: "Same chat, Codex on the next turn. No prompt sent." };
    }
    const parsed = parsePaseoThreadKey(cleanKey);
    if (!parsed) {
      return { ok: false, status: "unsupported", detail: "Only Paseo coding sessions (`paseo:<serverId>.<agentId>`) support automatic provider failover." };
    }
    const matchingOpen = this.store.openQuestions().find((q) => q.threadKey === cleanKey || (q.threadKeys ?? []).includes(cleanKey)) ?? null;
    const thread = this.lastThreads.get(cleanKey)
      ?? this.knownThreads.get(cleanKey)
      ?? this.syntheticPaseoThread(cleanKey, matchingOpen);
    if (!thread) {
      return { ok: false, status: "not_found", detail: "No Paseo session found with that key." };
    }
    const isBackgroundSubagent = Boolean(thread.meta?.isSubagent || thread.meta?.paseoBackground || thread.meta?.parentAgentId);
    if (isBackgroundSubagent && linked?.approved !== true) {
      return { ok: false, status: "skipped", detail: "Session is a background subagent owned by its parent agent; skipping top-level failover chat creation." };
    }
    const failoverReason = String(reason || thread.error?.text || "provider usage limit reached").trim();
    const sig = failoverSignature(thread);
    // A continuation this session already has owns its work, busy, sleeping
    // or stopped on its own limit: reused, never duplicated.
    const owned = linked ?? await this.linkedFailoverContinuation(cleanKey);
    // A hold already asked or already logged for this hold round is not
    // re-journaled to actions.jsonl on every scan tick.
    const holdRound = this.store.failoverHoldRound(cleanKey);
    const holdLogKey = `${cleanKey}:${holdRound}`;
    this._failoverHeldLogged ??= new Set();
    const heldBefore = this.store.openQuestions().some((q) => q.dedupeKey === `failover-blocked:${cleanKey}:${holdRound}`)
      || this._failoverHeldLogged.has(holdLogKey);
    const noteFailoverHeld = (detail) => {
      if (heldBefore) return;
      this._failoverHeldLogged.add(holdLogKey);
      if (this._failoverHeldLogged.size > 500) {
        const first = this._failoverHeldLogged.values().next().value;
        if (first) this._failoverHeldLogged.delete(first);
      }
      this.store.recordAction({ kind: "nudge", playbook: "provider-failover", threadKey: cleanKey, route: "paseo-create", status: "blocked", reason: clampText(`Failover held: ${detail}`, 240) });
    };
    if (owned.status === "blocked") {
      noteFailoverHeld(owned.detail);
      return { ok: false, status: "blocked", ambiguous: true, detail: `Not creating a continuation: ${owned.detail}.` };
    }
    if (owned.status === "reuse") {
      const sameFailure = this.store.providerFailoverFor(cleanKey)?.failureSig === sig;
      const adopted = this.adoptFailoverContinuation(thread, {
        newKey: owned.newKey, provider: owned.provider, title: owned.title, state: owned.state, sig,
        reason: failoverReason, queueNote: !sameFailure && owned.state !== "error", via: "recorded link"
      });
      return {
        ok: true,
        status: "switched",
        reused: true,
        oldKey: cleanKey,
        newKey: owned.newKey,
        provider: owned.provider,
        continuationStatus: owned.state,
        title: owned.title,
        reassignedGoalIds: adopted.reassignedGoalIds,
        queuedMessageId: adopted.queued?.id ?? null,
        actionId: adopted.actionId,
        detail: `Reused existing continuation ${owned.newKey} (${owned.state})${adopted.queued ? "; handoff note queued" : ""}.`
      };
    }
    const goalContext = this.activeWork.findActiveGoalForThread(cleanKey, thread.prRefs?.[0] ?? null);
    const srcRouteRaw = String(thread.meta?.provider ?? "").trim().toLowerCase();
    const srcProvider = srcRouteRaw.split("/")[0] || null;
    const srcModel = String(thread.meta?.model ?? "").trim().toLowerCase()
      || srcRouteRaw.split("/").slice(1).join("/").trim()
      || null;
    const isPermanentModelError = /\bunknown provider for model\b|\bmodel_not_found\b|\bunsupported model\b|\binvalid model\b|\bdoes not have access to model\b|\bmodel\s+[`"']?[A-Za-z0-9._:/-]{2,64}[`"']?\s+(?:is\s+)?(?:not\s+(?:found|available|supported)|does not exist|unavailable)/i.test(
      `${failoverReason} ${String(thread.error?.text ?? "")}`
    );
    const errorObservedMs = Date.parse(thread.error?.at ?? thread.lastAgentAt ?? thread.lastActivityAt ?? "");
    if (isPermanentModelError && parsed?.serverId && srcProvider && srcModel) {
      this.store.recordUnavailableModelRoute?.(parsed.serverId, srcProvider, srcModel, {
        observedAt: Number.isFinite(errorObservedMs) ? errorObservedMs : null,
        reason: failoverReason
      });
    }
    const chain = this.store.failoverChainInfo?.(cleanKey) ?? {
      ancestors: this.store.failoverAncestors(cleanKey),
      recentHops: 0,
      sameProviderHops: 0,
      triedProviders: new Set(),
      triedModelsByProvider: {}
    };
    const unavailableModelsByProvider = parsed?.serverId
      ? (this.store.unavailableModelsByProvider?.(parsed.serverId) ?? {})
      : {};
    const ancestorExcludeModels = [
      ...(srcProvider && Array.isArray(chain.triedModelsByProvider?.[srcProvider]) ? chain.triedModelsByProvider[srcProvider] : []),
      ...(srcModel ? [srcModel] : [])
    ];
    // Allow at most 1 same-provider model retry per chain; if that retry also
    // failed (or this provider was already tried in an earlier hop), cross over
    // to an alternate provider instead of ping-ponging between two broken models.
    const allowSameProvider = chain.sameProviderHops < 1 && !(srcProvider && chain.triedProviders?.has?.(srcProvider));
    let exhaustedProviders = [];
    const readExhausted = this.deps.readExhaustedProviders
      ?? (process.env.NODE_TEST_CONTEXT ? null : () => readExhaustedLoadBalancerProviders());
    if (typeof readExhausted === "function" && thread.meta?.isLocalHost !== false) {
      try {
        const list = await readExhausted();
        if (Array.isArray(list)) exhaustedProviders = list;
        else if (list instanceof Set) exhaustedProviders = [...list];
      } catch { /* best-effort LB check */ }
    }
    let createAttempted = false;
    let switched;
    try {
      switched = await failoverPaseoSessionProvider({
        config: this.config,
        thread,
        reason: failoverReason,
        goalContext,
        preferredProviders: Array.isArray(preferredProviders) && preferredProviders.length
          ? preferredProviders
          : ["claude", "codex", "antigravity"],
        factory: this.deps.paseoFactory,
        permissionMode: this.store.preferences()?.defaultPermissionMode ?? "bypass",
        // An earlier create whose answer never came back may have made a
        // session: only adopt one, unless the owner said create.
        allowCreate: !owned.unconfirmed || owned.approved === true,
        excludeAgentIds: [...chain.ancestors].map((key) => parsePaseoThreadKey(key)?.agentId).filter(Boolean),
        excludeModelIds: ancestorExcludeModels,
        unavailableModelsByProvider,
        exhaustedProviders,
        allowSameProvider,
        ownerApproved: owned.approved === true,
        beforeCreate: () => {
          const claim = this.store.claimFailoverIntent(cleanKey, {
            detail: `creating a continuation for ${cleanKey}`,
            // A recorded continuation was verified archived, so this is an
            // explicit replacement of that terminal owner rather than a
            // duplicate create.
            replaceArchived: Boolean(owned.archivedKey),
            archivedLinkKey: owned.archivedKey ?? null
          });
          if (!claim.claimed) {
            throw new Error(`failover claim ${claim.status}; adopting any existing continuation instead of creating another`);
          }
          createAttempted = true;
        }
      });
    } catch (err) {
      // Paseo may have created the session before the error: the pending
      // intent stays, so the next attempt only adopts.
      return { ok: false, status: "failed", ...(createAttempted ? { unconfirmed: true } : {}), detail: clampText(err?.message ?? "Provider failover failed.", 220) };
    }
    if (!switched?.ok || !switched.newKey) {
      if (switched?.ambiguous) {
        noteFailoverHeld(switched.detail);
      }
      // A create that answered without an id may still have made one: its
      // pending intent stays.
      return { ok: false, status: "blocked", ...(switched?.ambiguous ? { ambiguous: true } : {}), ...(createAttempted ? { unconfirmed: true } : {}), detail: switched?.detail ?? "No healthy alternate Paseo provider available." };
    }
    if (switched.inPlace) {
      const dstRouteRaw = String(switched.provider ?? "").trim().toLowerCase();
      this.store.recordProviderFailover(cleanKey, {
        newKey: cleanKey,
        failureSig: sig,
        fromProvider: switched.fromProvider ?? switched.exhaustedProvider ?? srcProvider,
        fromModel: switched.fromModel ?? srcModel,
        toProvider: switched.toProvider ?? dstRouteRaw.split("/")[0] ?? null,
        toModel: switched.toModel ?? (dstRouteRaw.split("/").slice(1).join("/").trim() || null),
        errorKind: thread.error?.kind ?? null
      });
      this.store.clearFailoverIntent(cleanKey);
      for (const q of this.store.openQuestions()) {
        const coversSingle = q.threadKey === cleanKey
          || (Array.isArray(q.threadKeys) && q.threadKeys.length === 1 && q.threadKeys[0] === cleanKey);
        if (coversSingle && ["limit", "session-error", "stuck"].includes(q.kind)) {
          this.store.resolveQuestion(q.id, `switched model in-place to ${switched.provider}`);
          this.resolveOutreach(q, "failover", "acted");
        }
      }
      const action = this.store.recordAction({
        kind: "nudge",
        playbook: "provider-failover",
        threadKey: cleanKey,
        route: "paseo-inplace",
        status: "sent",
        reason: clampText(`Switched "${switched.title || cleanKey}" in-place to ${switched.provider} (${failoverReason})`, 240),
        detail: `Updated existing session ${cleanKey} in-place (${switched.fromModel || switched.exhaustedProvider} -> ${switched.provider})`
      });
      this.emitFleet("provider-failover");
      return {
        ok: true,
        status: "switched",
        ...switched,
        reassignedGoalIds: [],
        actionId: action?.id ?? null,
        detail: `Switched ${cleanKey} in-place to ${switched.provider}.`
      };
    }
    if (switched.reused) {
      const adopted = this.adoptFailoverContinuation(thread, {
        newKey: switched.newKey, provider: switched.provider, title: switched.title, state: switched.continuationStatus ?? "idle", sig,
        reason: failoverReason, exhaustedProvider: switched.exhaustedProvider,
        fromModel: switched.fromModel ?? srcModel,
        toProvider: switched.toProvider ?? null,
        toModel: switched.toModel ?? null,
        queueNote: false, via: "Paseo list"
      });
      return { ok: true, status: "switched", ...switched, reassignedGoalIds: adopted.reassignedGoalIds, actionId: adopted.actionId, detail: `Reused existing continuation ${switched.newKey}.` };
    }

    const prevAssign = this.store.threadAssignment?.(cleanKey) ?? null;
    if (prevAssign) {
      this.store.assignThread(switched.newKey, prevAssign);
    }
    const reassignedGoalIds = this.activeWork.reassignSessionOwner(cleanKey, switched.newKey, {
      label: switched.title || thread.title || null,
      note: `Switched from ${switched.exhaustedProvider} to ${switched.provider}`
    });

    const resetMs = Date.parse(thread.error?.resetAt ?? "");
    const nowMs = this.now();
    const muteHours = Number.isFinite(resetMs) && resetMs > nowMs
      ? Math.min(72, Math.max(1, Math.ceil((resetMs - nowMs) / (60 * MIN))))
      : 12;
    this.store.markCompletionReviewed(cleanKey, nowMs);
    this.store.mute(cleanKey, nowMs + muteHours * 60 * MIN);
    // The link is the durable owner of this work. It is written before the
    // create's intent is cleared, so a crash between the two leaves a link
    // the next attempt reuses, never a second create.
    const dstRouteRaw = String(switched.provider ?? "").trim().toLowerCase();
    this.store.recordProviderFailover(cleanKey, {
      newKey: switched.newKey,
      failureSig: sig,
      fromProvider: switched.fromProvider ?? switched.exhaustedProvider ?? srcProvider,
      fromModel: switched.fromModel ?? srcModel,
      toProvider: switched.toProvider ?? dstRouteRaw.split("/")[0] ?? null,
      toModel: switched.toModel ?? (dstRouteRaw.split("/").slice(1).join("/").trim() || null),
      errorKind: thread.error?.kind ?? null
    });
    this.store.markSessionCreated?.(switched.newKey, {
      source: "supervisor-failover",
      workspace: thread.workspace ?? null,
      project: thread.project ?? thread.workspace ?? null,
      title: switched.title || thread.title || null
    });
    this.store.clearFailoverIntent(cleanKey);

    for (const q of this.store.openQuestions()) {
      const coversSingle = q.threadKey === cleanKey
        || (Array.isArray(q.threadKeys) && q.threadKeys.length === 1 && q.threadKeys[0] === cleanKey);
      if (coversSingle && ["limit", "session-error", "stuck"].includes(q.kind)) {
        this.store.resolveQuestion(q.id, `provider failover continued in ${switched.newKey} (${switched.provider})`);
        this.resolveOutreach(q, "failover", "acted");
      }
    }

    const action = this.store.recordAction({
      kind: "nudge",
      playbook: "provider-failover",
      threadKey: switched.newKey,
      route: "paseo-create",
      status: "sent",
      reason: clampText(`Switched "${switched.title || cleanKey}" from ${switched.exhaustedProvider} to ${switched.provider} (${failoverReason})`, 240),
      detail: `Continued from ${cleanKey} in ${switched.newKey}`
    });
    this.emitFleet("provider-failover");
    return {
      ok: true,
      status: "switched",
      ...switched,
      reassignedGoalIds,
      actionId: action?.id ?? null,
      detail: `Switched from ${switched.exhaustedProvider} to ${switched.provider} in ${switched.newKey}.`
    };
  }

  async scanActiveWork(options = {}) {
    const beforeDone = new Set(
      (this.activeWork.getActiveWork?.({ includeDone: true, limit: 200 })?.items ?? [])
        .filter((it) => it?.state === "done" || it?.outcomeVerified === true)
        .map((it) => it.id)
    );
    const pass = await this.activeWork.scanInventory(options);
    this.emitFleet("active-work-scanned");
    const afterDone = (this.activeWork.getActiveWork?.({ includeDone: true, limit: 200 })?.items ?? [])
      .filter((it) => it?.state === "done" || it?.outcomeVerified === true);
    if (afterDone.some((it) => !beforeDone.has(it.id)) || (pass?.verified ?? 0) > 0) {
      this.emitFleet("requests-updated");
    }
    return pass;
  }

  async actActiveWork(id, input = {}, sendOptions = {}) {
    const result = await this.activeWork.actOnWork(id, input, sendOptions);
    if (result?.ok) {
      this.emitFleet("active-work-acted");
      if (result?.item?.state === "done" || result?.item?.outcomeVerified === true || result?.verified === true) {
        this.emitFleet("requests-updated");
      }
    }
    return result;
  }

  // Lightweight, event-driven reconciliation of ONLY open questions' watched
  // threads (never scans the full fleet, never spawns codex exec). Uses fast
  // Paseo tail reads + /v1/decisions (gpt-6-luna, output_tokens: 0) when a
  // watched thread has new activity since the question was raised.
  async reconcileOpenQuestions({ force = false, factory = null, decisionsFetch = null, prs = null, fetchPrs = null } = {}) {
    const now = this.now();
    this.questionRelevanceCache ??= new Map();
    if (!force && this.lastReconcileAt && now - this.lastReconcileAt < 8_000) {
      return { checked: 0, closed: [], skippedThrottle: true };
    }
    this.lastReconcileAt = now;

    const open = this.store.openQuestions().filter((q) => (q?.threadKey || parsePrRef(q?.prRef)) && !q.pinned && !SELF_FINDING_KINDS.has(q.kind));
    if (open.length === 0) return { checked: 0, closed: [] };

    const paseoKeys = [...new Set(open.map((q) => q.threadKey).filter((k) => String(k ?? "").startsWith("paseo:")))];
    const codingKeys = [...new Set(open.map((q) => q.threadKey).filter((k) => String(k ?? "").startsWith("coding:")))];
    const freshByKey = new Map();
    const resolvedFactory = factory ?? this.deps.paseoFactory;
    this.reconcileTimelineBackoff ??= new Map();
    const activeProbeKeys = paseoKeys.filter((k) => now >= (this.reconcileTimelineBackoff.get(k) ?? 0));

    if (codingKeys.length > 0) {
      const codingStore = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
      if (codingStore) {
        const chatQueue = this.runtime?.codingChatQueue ?? this.runtime?.getCodingChatQueue?.() ?? null;
        const activeTurnChatIds = new Set();
        if (typeof chatQueue?.activeChatIds === "function") {
          try { for (const cid of chatQueue.activeChatIds() ?? []) activeTurnChatIds.add(cid); } catch { /* non-fatal */ }
        }
        try {
          const codingThreads = listCodingFleetThreads(codingStore, { includeArchived: true, activeTurnChatIds });
          const byCodingKey = new Map(codingThreads.map((t) => [t.key, t]));
          for (const tKey of codingKeys) {
            const fresh = byCodingKey.get(tKey) ?? this.syntheticCodingThread(tKey, open.find((q) => q.threadKey === tKey));
            if (fresh) {
              this.recordDiscoveredThread(fresh);
              freshByKey.set(tKey, { thread: fresh });
            }
          }
        } catch { /* non-fatal: fall back to in-memory knownThreads */ }
      }
    }

    if (activeProbeKeys.length > 0 && this.config?.paseo?.enabled) {
      try {
        const probeCfg = {
          ...this.config,
          paseo: { ...this.config.paseo, timeoutMs: Math.min(this.config.paseo.timeoutMs ?? 6_000, 6_000) }
        };
        await withPaseo(probeCfg, async (client, signal) => {
          const directory = await client.hosts.list();
          const apiBySrv = new Map();
          const getApi = (sid) => {
            if (!apiBySrv.has(sid)) apiBySrv.set(sid, hostApi(client, sid, directory));
            return apiBySrv.get(sid);
          };
          await Promise.all(activeProbeKeys.slice(0, 12).map(async (tKey) => {
            const parsed = parsePaseoThreadKey(tKey);
            if (!parsed) return;
            try {
              const api = await getApi(parsed.serverId);
              const ref = api.agents.ref(parsed.agentId);
              const hist = await ref.timeline.refetch({ direction: "tail", limit: 8 });
              signal.throwIfAborted();
              if (hist?.error || !Array.isArray(hist?.entries)) {
                const errMsg = typeof hist?.error === "string" ? hist.error : String(hist?.error?.message ?? "");
                const permanent = /failed to resume .*thread|codexappserverrpcerror|no rollout found|thread .*not found/i.test(errMsg)
                  || Number(hist?.error?.code) === -32600;
                this.reconcileTimelineBackoff.set(tKey, now + (permanent ? 6 * 3600_000 : 2 * 60_000));
                return;
              }
              this.reconcileTimelineBackoff.delete(tKey);
              const agent = hist?.agent ?? ref.current();
              if (!agent) return;
              const fresh = paseoThread(agent, parsed.serverId, hist.entries, true);
              this.recordDiscoveredThread(fresh);
              freshByKey.set(tKey, { agent, thread: fresh });
            } catch (err) {
              if (signal.aborted) return;
              const errMsg = `${err?.name ?? ""} ${err?.message ?? ""}`;
              const permanent = /failed to resume .*thread|codexappserverrpcerror|no rollout found|thread .*not found/i.test(errMsg)
                || Number(err?.code) === -32600;
              this.reconcileTimelineBackoff.set(tKey, now + (permanent ? 6 * 3600_000 : 2 * 60_000));
            }
          }));
        }, resolvedFactory);
      } catch { /* Paseo unavailable: fall back to in-memory knownThreads */ }
    }

    // Probe live GitHub PR state for open PR questions so CI failures or merges settle stale cards immediately.
    const livePrs = new Map(prs instanceof Map ? prs : []);
    const unreadPrs = new Set();
    const prRefsToProbe = [...new Set(
      open
        .map((q) => {
          const t = freshByKey.get(q.threadKey)?.thread ?? this.lastThreads.get(q.threadKey) ?? this.knownThreads.get(q.threadKey) ?? null;
          return q.prRef ?? t?.prRefs?.[0] ?? null;
        })
        .filter((ref) => parsePrRef(ref) && !livePrs.has(ref))
    )].slice(0, 12);
    if (prRefsToProbe.length > 0 && !this.skip?.github) {
      try {
        let fetched = null;
        if (typeof fetchPrs === "function") {
          fetched = await fetchPrs(prRefsToProbe);
        } else if (typeof this.fetchPrs === "function") {
          const prevForce = this.forcePrProbe;
          if (force) this.forcePrProbe = true;
          try {
            fetched = await this.fetchPrs(
              [],
              this.config,
              this.deps.run ?? runCommand,
              {},
              unreadPrs,
              prRefsToProbe,
              { waiting: new Set(prRefsToProbe), at: now }
            );
          } finally {
            this.forcePrProbe = prevForce;
          }
        }
        for (const [ref, pr] of fetched ?? []) {
          if (pr) {
            livePrs.set(ref, pr);
            this.lastPrs.set(ref, pr);
          }
        }
      } catch { /* non-fatal: fall back to lastPrs */ }
    }

    const closed = [];
    const candidatesForDecisions = [];

    for (const q of open) {
      const liveEntry = freshByKey.get(q.threadKey);
      const thread = liveEntry?.thread ?? this.lastThreads.get(q.threadKey) ?? this.knownThreads.get(q.threadKey) ?? null;
      const prRef = q.prRef ?? thread?.prRefs?.[0] ?? null;
      const pr = prRef ? (livePrs.get(prRef) ?? this.lastPrs.get(prRef) ?? null) : null;
      if ((pr && !unreadPrs.has(prRef)) || q.kind === "session-error") {
        const notReady = (pr && !unreadPrs.has(prRef)) ? notReadyBlocker(pr) : null;
        const prSettledReason = settledAsk(q, { thread, pr: (pr && !unreadPrs.has(prRef)) ? pr : null, notReady, now });
        if (prSettledReason) {
          this.store.resolveQuestion(q.id, prSettledReason);
          this.resolveOutreach(q, "resolved", "dismissed");
          closed.push({ id: q.id, reason: prSettledReason });
          continue;
        }
      }
      if (!thread) continue;

      const askedAtMs = Date.parse(q.agentAskedAt ?? q.createdAt ?? "") || 0;
      const ownerAtMs = Date.parse(thread.lastUserAt ?? "") || 0;
      const agentAtMs = Date.parse(thread.lastAgentAt ?? "") || 0;
      const ownerDirect = !String(thread.lastUserText ?? "").startsWith(SUPERVISOR_PREFIX);

      // 1. Archived session: close immediately, unless the card is back
      // because the owner's reply never reached that chat (it was archived
      // first): the owner has to see that, so it stays until they act.
      if ((thread.archived || liveEntry?.agent?.archivedAt) && !q.deliveryNote) {
        const reason = "session archived";
        this.store.resolveQuestion(q.id, reason);
        this.resolveOutreach(q, "resolved", "dismissed");
        closed.push({ id: q.id, reason });
        continue;
      }

      // 2. Permission / agent-card cleared in Paseo: close immediately.
      if (liveEntry?.agent && (q.kind === "prompt" || q.kind === "agent-card")) {
        const perms = Array.isArray(liveEntry.agent.pendingPermissions) ? liveEntry.agent.pendingPermissions : [];
        const hasPendingCard = Boolean(thread.meta?.pendingCard);
        if (q.kind === "prompt" && perms.length === 0) {
          const reason = "permission prompt already resolved in Paseo";
          this.store.resolveQuestion(q.id, reason);
          this.resolveOutreach(q, "resolved", "dismissed");
          closed.push({ id: q.id, reason });
          continue;
        }
        if (q.kind === "agent-card" && !hasPendingCard && perms.length === 0) {
          const reason = "question card already answered in Paseo";
          this.store.resolveQuestion(q.id, reason);
          this.resolveOutreach(q, "resolved", "dismissed");
          closed.push({ id: q.id, reason });
          continue;
        }
      }

      // 3. Owner directly followed up in chat after the ask and the agent is now actively working on it.
      if (["agent-ask", "agent-card", "ready"].includes(q.kind) && ownerDirect && askedAtMs > 0 && ownerAtMs > askedAtMs && thread.agentStatus === "running") {
        const reason = "owner followed up directly in chat";
        this.store.resolveQuestion(q.id, reason);
        this.resolveOutreach(q, "resolved", "dismissed");
        closed.push({ id: q.id, reason });
        continue;
      }

      // 4. Thread updated since the ask (owner or agent spoke after askedAt): check semantic relevance via /v1/decisions (gpt-6-luna).
      const hasNewActivity = askedAtMs > 0 && (ownerAtMs > askedAtMs || agentAtMs > askedAtMs);
      if (!hasNewActivity || q.kind === "ready") continue;

      const mark = `${activityMark(thread)}|${q.title ?? ""}|${q.body ?? ""}`;
      if (this.questionRelevanceCache.get(q.id) === mark) continue;

      candidatesForDecisions.push({
        id: q.id,
        question: q,
        mark,
        kind: q.kind,
        askedAt: q.agentAskedAt ?? q.createdAt ?? null,
        title: q.title ?? "",
        body: q.body ?? "",
        threadStatus: thread.agentStatus ?? "idle",
        lastOwnerAt: ownerDirect ? (thread.lastUserAt ?? null) : null,
        lastOwnerText: ownerDirect ? (thread.lastUserText ?? "") : "",
        lastAgentAt: thread.lastAgentAt ?? null,
        lastAgentText: thread.lastAgentFull || thread.lastAgentTail || thread.lastAgentText || "",
        recentMessages: thread.meta?.conversation ?? []
      });
    }

    const decisionsCfg = this.config?.decisions ?? {};
    const relevancePaused = candidatesForDecisions.length > 0 && Boolean(this.modelBudgetPause());
    if (relevancePaused) this.usage.model("decisions:relevance", { skipped: "budget", skippedItems: candidatesForDecisions.length });
    if (candidatesForDecisions.length > 0 && decisionsCfg.enabled && decisionsCfg.apiKey && !relevancePaused) {
      const evalRes = await evaluateQuestionsRelevanceWithDecisions({
        items: candidatesForDecisions,
        apiKey: decisionsCfg.apiKey,
        url: decisionsCfg.url || DEFAULT_DECISIONS_URL,
        model: decisionsCfg.model || DEFAULT_DECISIONS_MODEL,
        timeoutMs: Math.min(decisionsCfg.timeoutMs || DEFAULT_DECISIONS_TIMEOUT_MS, 5_000),
        fetchImpl: decisionsFetch ?? this.deps.decisionsFetch ?? this.deps.fetchImpl ?? globalThis.fetch,
        meter: (record) => this.usage.model("decisions:relevance", record)
      });
      if (evalRes.ok) {
        for (const cand of candidatesForDecisions) {
          this.questionRelevanceCache.set(cand.id, cand.mark);
          const pRelevant = evalRes.scores.get(cand.id);
          if (typeof pRelevant === "number" && pRelevant < 0.38) {
            const reason = `auto-closed stale question (p=${pRelevant.toFixed(2)}): thread moved on`;
            this.store.resolveQuestion(cand.id, reason);
            this.resolveOutreach(cand.question, "resolved", "dismissed");
            this.store.recordAction({
              kind: "review",
              playbook: "decisions-reconcile",
              threadKey: cand.question.threadKey,
              questionId: cand.id,
              status: "done",
              reason: clampText(`${reason}: ${cand.title}`, 220)
            });
            closed.push({ id: cand.id, reason, probability: pRelevant });
          }
        }
      }
    }

    if (closed.length > 0) {
      this.emitFleet("questions-reconciled");
    }
    return { checked: open.length, closed };
  }

  updatePreferences(patch = {}, { by = "owner", via = null } = {}) {
    const choiceStr = typeof patch?.choice === "string" ? patch.choice.trim() : "";
    const enablesAdminMergePolicy = (
      patch?.mergePolicy === "auto_admin_when_green"
      || patch?.mergePolicy === "admin_when_owner_approves"
      || patch?.allowAdminMergeOnOwnerApproval === true
      || choiceStr === "mergePolicy:auto_admin_when_green"
      || choiceStr === "mergePolicy:admin_when_owner_approves"
    );
    if (enablesAdminMergePolicy && by !== "owner") {
      const err = new Error("Only the owner may enable Admin Merge policies.");
      err.status = 403;
      err.code = "owner_required";
      throw err;
    }
    const prev = this.store.preferences();
    const next = applyPreferencePatch(prev, patch, { now: this.now() });
    this.store.savePreferences(next);
    if (next.cadence === "quiet_until_ready") {
      for (const q of this.store.openQuestions()) {
        if (q.outreachId && isSuppressedByQuietCadence(q, next)) {
          this.resolveOutreach(q, "resolved", "dismissed");
        }
      }
    } else if (prev.cadence === "quiet_until_ready") {
      for (const q of this.store.openQuestions()) {
        if (q.outreachId && !isSuppressedByQuietCadence(q, next) && !isQuestionSnoozed(q, this.now())) {
          this.reopenOutreach(q);
        }
      }
    }
    const actor = String(by ?? "").trim().replace(/[\r\n\t]+/g, " ").slice(0, 80) || "unknown";
    const actorVia = typeof via === "string" ? via.trim().replace(/[\r\n\t]+/g, " ").slice(0, 80) : "";
    this.store.recordAction({
      kind: "preference",
      playbook: actor === "owner" ? "owner-preference" : "client-preference",
      threadKey: null,
      status: "done",
      by: actor,
      ...(actorVia ? { via: actorVia } : {}),
      reason: clampText(`${actor}${actorVia ? ` (${actorVia})` : ""} updated preferences: ${patch?.choice || JSON.stringify(Object.keys(patch ?? {}))}`, 200)
    });
    this.emitFleet("preferences-updated");
    return this.getState().preferences;
  }

  async routeIssue({ text, confirmTarget = null, autoSend = false, deadlineAt = null } = {}) {
    if (confirmTarget) {
      const cleanKey = String(confirmTarget).trim();
      const message = String(text ?? "").trim();
      const sent = await this.sendOwnerMessage(cleanKey, message, { deadlineAt });
      this.emitFleet("issue-routed");
      return {
        action: "dispatched",
        dispatched: ["sent", "queued"].includes(sent?.delivery?.status),
        targetKey: cleanKey,
        delivery: sent?.delivery ?? null
      };
    }
    const tmpRoot = os.tmpdir();
    const inTempTestDir = Boolean(this.dataDir && path.resolve(this.dataDir).startsWith(path.resolve(tmpRoot) + path.sep));
    const archives = !inTempTestDir
      ? await collectArchiveThreads({ query: String(text ?? "").slice(0, 300), includeRemotePaseoHosts: Boolean(this.config?.paseo?.enabled) })
      : new Map();
    const routed = await routeCustomerIssue({
      text,
      state: this.getState(),
      cachedThreads: mergeThreadsWithArchives(this.lastThreads, archives, { existingOnly: true }),
      runModel: this.customerIssueRunModel()
    });
    if (autoSend === true && routed.action === "auto_dispatch" && routed.primary?.key) {
      const sent = await this.sendOwnerMessage(routed.primary.key, routed.suggestedMessage, { deadlineAt });
      this.emitFleet("issue-routed");
      return {
        ...routed,
        dispatched: ["sent", "queued"].includes(sent?.delivery?.status),
        delivery: sent?.delivery ?? null
      };
    }
    return { ...routed, dispatched: false, delivery: null };
  }

  // ─── Merge attempts across cards ──────────────────────────────────────
  // Every open merge card for one PR (a ready:<pr>:<head> question, an
  // agent's merge ask, a reconciled "only a human approval left"), from the
  // cards as built (a card can name a PR its question does not).
  openMergeQuestionsFor(prRef, cards = null) {
    const key = mergeAttemptKey(prRef);
    if (!key) return [];
    const byQuestion = new Map((cards ?? this.getState().cards ?? []).filter((c) => c?.questionId).map((c) => [c.questionId, c]));
    return this.store.openQuestions().filter((question) => {
      const card = byQuestion.get(question.id) ?? null;
      if (mergeAttemptKey(card?.prRef ?? question.prRef) !== key) return false;
      const op = String(card?.primaryAction?.op ?? "");
      if (question.kind === "ready" || question.mergeAsk === true || card?.kind === "merge_ready"
        || card?.adminMergeEligible === true || ["merge", "ship", "merge_and_deploy"].includes(op)) {
        return true;
      }
      if (question.meta?.ownerGate === "pr_merge") return true;
      if (["agent-ask", "agent-card"].includes(String(question.kind ?? ""))) {
        const title = String(question.title ?? "");
        const looksLikeMergeOnlyAsk = /\b(?:ready\s+to\s+merge|merge\s+review|approve\s+(?:and\s+)?merge|admin[- ]merge)\b/i.test(title)
          && !/\b(?:deploy|qa|release|staging|prod(?:uction)?|follow[- ]?up)\b/i.test(title);
        if (looksLikeMergeOnlyAsk) return true;
      }
      return false;
    });
  }

  // The head a merge is pinned to: the clicked card's, else its question's,
  // else another open card's for the same PR. A card that names no head
  // (a reconciled ask) still merges only the head the owner was shown.
  mergeHeadFor(prRef, card, question, cards = null) {
    const own = card?.headSha ?? question?.askedHead ?? null;
    if (own) return own;
    const key = mergeAttemptKey(prRef);
    if (!key) return null;
    const other = (cards ?? []).find((c) => c?.headSha && mergeAttemptKey(c.prRef) === key);
    if (other) return other.headSha;
    return this.store.openQuestions().find((q) => q.askedHead && mergeAttemptKey(q.prRef) === key)?.askedHead ?? null;
  }

  // A verified merge closes every other open card for that PR too.
  clearMergedPrCards(prRef, { exceptId = null, cards = null, via = "merge" } = {}) {
    const cleared = [];
    for (const other of this.openMergeQuestionsFor(prRef, cards)) {
      if (other.id === exceptId) continue;
      const resolved = this.store.resolveQuestion(other.id, `${prRef} merged (${via})`);
      if (resolved) {
        this.resolveOutreach(other, "merged", "acted");
        cleared.push(other.id);
      }
    }
    return cleared;
  }

  // Why a card id no longer acts: the question it named closed (how and
  // when), and the open card for the same PR that replaced it, if any.
  // Null when the id is unknown or still open.
  closedCardDetail(cardId) {
    const id = String(cardId ?? "").trim().replace(/^question:/, "");
    if (!id) return null;
    const question = this.store.question(id);
    if (!question || question.status === "open") return null;
    const at = question.answeredAt ?? question.updatedAt ?? null;
    const when = at ? ` at ${String(at).slice(11, 16)} UTC` : "";
    const how = question.status === "answered" && question.answer
      ? `answered "${clampText(question.answer, 60)}"`
      : question.status === "resolved" && (question.resolveReason || question.resolution)
        ? `resolved: ${clampText(question.resolveReason || question.resolution, 120)}`
        : question.status;
    const replacement = question.prRef ? this.openMergeQuestionsFor(question.prRef).find((q) => q.id !== id) ?? null : null;
    const instead = replacement ? ` The open card for ${question.prRef} is "${clampText(replacement.title, 120)}".` : "";
    return {
      reason: question.status,
      replacedBy: replacement ? { questionId: replacement.id, title: replacement.title } : null,
      detail: `This card was closed (${how})${when}, so nothing ran.${instead}`
    };
  }

  // A merge or Admin Merge click on a card that had already closed: logged,
  // so no click is ever silent.
  noteClosedCardClick(cardId, kind) {
    const closed = this.closedCardDetail(cardId);
    if (!closed) return null;
    const question = this.store.question(String(cardId).replace(/^question:/, ""));
    this.store.recordAction({
      kind,
      playbook: "owner-merge-stale-card",
      threadKey: question?.threadKey ?? null,
      questionId: question?.id ?? null,
      prRef: question?.prRef ?? null,
      status: "blocked",
      by: "owner",
      outcome: "stale",
      reason: closed.detail
    });
    return closed;
  }

  // The merge attempt for each card's PR, on its card and its question, so
  // Mac, iPhone, glasses and the page all show pending, merged, or the
  // exact reason it stopped.
  withMergeAttempts(state) {
    const views = new Map();
    const viewFor = (prRef) => {
      const key = mergeAttemptKey(prRef);
      if (!key) return null;
      if (!views.has(key)) views.set(key, this.mergeAttempts.view(prRef));
      return views.get(key);
    };
    const cardPr = new Map();
    const cards = Array.isArray(state.cards) ? state.cards.map((card) => {
      if (card?.questionId && card.prRef) cardPr.set(card.questionId, card.prRef);
      const attempt = card?.prRef ? viewFor(card.prRef) : null;
      return attempt ? { ...card, mergeAttempt: attempt } : card;
    }) : state.cards;
    const questions = Array.isArray(state.questions) ? state.questions.map((question) => {
      const attempt = viewFor(cardPr.get(question.id) ?? question.prRef);
      return attempt ? { ...question, mergeAttempt: attempt } : question;
    }) : state.questions;
    return { ...state, cards, questions };
  }

  // ─── Admin Merge (owner-only) ─────────────────────────────────────────
  // Reached only through the owner's own POST /fleet/api/cards/:id/admin-merge
  // (initiator "owner"); never through actCard, batch actions, or any agent
  // tool. Preview is read-only and issues a short-lived, single-use consent
  // bound to this card and the exact repo, PR number, head SHA, and action.
  // Confirm spends it, audits the owner's intent before GitHub is called, and
  // records GitHub's own answer. No deploy follows.
  adminMergeTarget(cardId) {
    const id = String(cardId ?? "").trim();
    if (!id) return null;
    const card = (this.getState().cards ?? []).find((c) => c.id === id || c.questionId === id) ?? null;
    const question = this.store.question(card?.questionId ?? id);
    if (!question || question.status !== "open") return null;
    const thread = question.threadKey ? (this.lastThreads.get(question.threadKey) ?? this.knownThreads.get(question.threadKey) ?? null) : null;
    const fallbackRepo = card?.repo ?? thread?.repo ?? parsePrRef(card?.prRef ?? question.prRef)?.repo ?? null;
    const explicitPrRef = extractExplicitQuestionPrRef(question, fallbackRepo);
    const prRef = card?.prRef ?? explicitPrRef ?? question.prRef ?? null;
    const prOverridden = Boolean(prRef && question.prRef && prRef !== question.prRef);
    return {
      card,
      question,
      prRef,
      expectedHeadSha: card?.headSha ?? (prOverridden ? null : (question.askedHead ?? null))
    };
  }

  pruneAdminMergeConsents() {
    const now = this.now();
    for (const [token, consent] of this.adminMergeConsents) {
      if (consent.expiresAt <= now) this.adminMergeConsents.delete(token);
    }
  }

  async previewAdminMerge(cardId, { initiator = null } = {}) {
    if (initiator !== "owner") return { ok: false, kind: "admin_merge", status: "owner_required", detail: ADMIN_MERGE_OWNER_ONLY };
    const target = this.adminMergeTarget(cardId);
    if (!target) {
      this.noteClosedCardClick(cardId, "pr-admin-merge-preview");
      return null;
    }
    if (!target.prRef) return { ok: false, kind: "admin_merge", status: "halted", reason: "no_pr", detail: "This card is not about a pull request." };
    // A merge already running for this PR (from this card or another one)
    // is reported, never raced by a second preflight.
    const running = this.mergeAttempts.running(target.prRef);
    if (running) {
      return { ok: false, kind: "admin_merge", status: "in_progress", reason: "merge_in_progress", prRef: target.prRef,
        detail: this.mergeAttempts.view(target.prRef)?.detail ?? `A merge of ${target.prRef} is already running.`, mergeAttempt: this.mergeAttempts.view(target.prRef) };
    }
    const { outcome: preflight, joined } = await this.mergeAttempts.preview(target.prRef, () => preflightAdminMerge({
      prRef: target.prRef,
      expectedHeadSha: target.expectedHeadSha,
      config: this.config,
      ghBin: this.config.bins?.gh ?? "gh",
      run: this.deps.run ?? runCommand,
      throttle: this.githubThrottle
    }));
    if (!preflight.ok) {
      // Refused before anything could merge: the reason stays on every card
      // for this PR and in the action log (once, not per joined click).
      if (!joined) {
        const attempt = this.mergeAttempts.notePreview(target.prRef, preflight, { questionId: target.question.id });
        const action = this.store.recordAction({
          kind: "pr-admin-merge-preview",
          playbook: "owner-admin-merge",
          threadKey: target.question.threadKey ?? null,
          questionId: target.question.id,
          prRef: target.prRef,
          status: "blocked",
          by: "owner",
          outcome: preflight.reason === "github_rate_limited" ? "transient" : (preflight.haltClass ?? "refused"),
          haltReason: preflight.reason ?? null,
          ...(preflight.retryAt ? { retryAt: preflight.retryAt } : {}),
          reason: preflight.detail ?? "Admin Merge preflight refused; nothing was merged."
        });
        if (attempt) attempt.actionId = action.id;
        this.emitFleet("pr-admin-merge-halted");
      }
      return { kind: "admin_merge", ...preflight, ...(joined ? { joined: true } : {}), mergeAttempt: this.mergeAttempts.view(target.prRef) };
    }
    const { plan } = preflight;
    this.pruneAdminMergeConsents();
    const token = randomBytes(18).toString("base64url");
    const issuedAt = this.now();
    const expiresAt = issuedAt + ADMIN_MERGE_CONSENT_TTL_MS;
    const consent = { action: plan.action, repo: plan.repo, number: plan.number, headSha: plan.headSha, baseRef: plan.baseRef };
    this.adminMergeConsents.set(token, { ...consent, questionId: target.question.id, prRef: plan.prRef, issuedAt, expiresAt });
    return {
      ok: true,
      kind: "admin_merge",
      status: "preview",
      prRef: plan.prRef,
      plan,
      consent: { token, ...consent, expiresAt: new Date(expiresAt).toISOString() },
      detail: `Admin Merge would squash-merge ${plan.prRef} at ${plan.headSha.slice(0, 7)}, waiving only the required approving review.`
    };
  }

  async adminMergeCard(cardId, { initiator = null, consent = null } = {}) {
    if (initiator !== "owner") return { ok: false, kind: "admin_merge", status: "owner_required", detail: ADMIN_MERGE_OWNER_ONLY };
    const target = this.adminMergeTarget(cardId);
    if (!target) {
      this.noteClosedCardClick(cardId, "pr-admin-merge");
      return null;
    }
    // A second confirm, or a confirm on a duplicate card for the same PR,
    // while one runs: it joins that attempt and gets its outcome.
    const running = target.prRef ? this.mergeAttempts.running(target.prRef) : null;
    if (running) {
      const { attempt, outcome } = await this.mergeAttempts.join(running, target.question.id);
      if (attempt.actionId) this.store.updateAction(attempt.actionId, { clicks: attempt.clicks });
      return this.joinedMergeResult("admin_merge", attempt, outcome);
    }
    const token = typeof consent?.token === "string" ? consent.token : "";
    const issued = token ? this.adminMergeConsents.get(token) ?? null : null;
    // Single use: a confirmation is spent whether or not it matches.
    if (issued) this.adminMergeConsents.delete(token);
    if (!issued || issued.expiresAt <= this.now()) {
      const last = target.prRef ? this.mergeAttempts.view(target.prRef) : null;
      const lastLine = last && last.kind === "admin_merge" && last.detail
        ? ` The last Admin Merge of ${last.prRef} (${String(last.finishedAt ?? last.startedAt ?? "").slice(11, 16)} UTC) ended: ${last.detail}`
        : "";
      return { ok: false, kind: "admin_merge", status: "consent_required", detail: `That Admin Merge confirmation expired or was already used. Preview Admin Merge again and confirm.${lastLine}`, ...(last ? { mergeAttempt: last } : {}) };
    }
    const headSha = String(consent.headSha ?? "").trim().toLowerCase();
    if (issued.questionId !== target.question.id || consent.action !== issued.action
        || consent.repo !== issued.repo || consent.number !== issued.number || headSha !== issued.headSha
        || consent.baseRef !== issued.baseRef) {
      return { ok: false, kind: "admin_merge", status: "consent_mismatch", detail: `The confirmation does not match the Admin Merge you previewed (${issued.prRef} at ${issued.headSha.slice(0, 7)} into ${issued.baseRef}). Nothing was merged.` };
    }
    const bound = { action: issued.action, repo: issued.repo, number: issued.number, headSha: issued.headSha, baseRef: issued.baseRef };
    const { attempt, outcome: result, joined } = await this.mergeAttempts.run(issued.prRef, { kind: "admin_merge", headSha: issued.headSha, questionId: target.question.id, by: "owner" }, async (attempt) => {
      const intent = this.store.recordAction({
        kind: "pr-admin-merge",
        playbook: "owner-admin-merge",
        threadKey: target.question.threadKey ?? null,
        questionId: target.question.id,
        prRef: issued.prRef,
        status: "started",
        by: "owner",
        reason: `Owner confirmed Admin Merge of ${issued.prRef} at ${issued.headSha.slice(0, 7)}, waiving only the required review.`,
        adminMerge: {
          ...bound,
          prRef: issued.prRef,
          waives: [ADMIN_MERGE_WAIVER],
          previewedAt: new Date(issued.issuedAt).toISOString(),
          confirmedAt: new Date(this.now()).toISOString()
        }
      });
      if (attempt) attempt.actionId = intent.id;
      this.emitFleet("pr-admin-merge-started");
      const outcome = await executeAdminMerge({
        prRef: target.prRef,
        consent: bound,
        expectedHeadSha: target.expectedHeadSha,
        config: this.config,
        ghBin: this.config.bins?.gh ?? "gh",
        run: this.deps.run ?? runCommand,
        throttle: this.githubThrottle
      });
      const merged = outcome.status === "merged" || outcome.status === "already_merged";
      if (merged) this.recordPrOutcome(issued.prRef, this.mergeOutcomeRecord(outcome, issued.headSha), { via: "live-action" });
      this.store.updateAction(intent.id, {
        status: merged ? "done" : "blocked",
        reason: outcome.detail,
        ...(outcome.retryAt ? { retryAt: outcome.retryAt } : {}),
        clicks: attempt?.clicks ?? 1,
        adminMerge: {
          ...intent.adminMerge,
          result: outcome.status,
          resultReason: outcome.reason ?? null,
          githubLogin: outcome.githubLogin ?? null,
          github: outcome.github ?? null
        }
      });
      let cleared = [];
      if (merged) {
        this.store.resolveQuestion(target.question.id, outcome.status === "merged" ? `admin merged ${issued.prRef}` : `merged ${issued.prRef}`);
        this.resolveOutreach(target.question, "merged", "acted");
        cleared = this.clearMergedPrCards(issued.prRef, { exceptId: target.question.id, via: "admin merge" });
        this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), {
          type: "admin_merge",
          question: target.question,
          prRef: issued.prRef,
          now: this.now()
        }));
        this.emitFleet("pr-admin-merged");
      } else {
        this.emitFleet("pr-admin-merge-halted");
      }
      const { plan: _plan, ...rest } = outcome;
      return { kind: "admin_merge", ...rest, auditId: intent.id, ...(cleared.length ? { clearedCards: cleared } : {}) };
    });
    if (joined) return this.joinedMergeResult("admin_merge", attempt, result);
    return { ...result, ...(attempt ? { mergeAttempt: this.mergeAttempts.view(issued.prRef) } : {}) };
  }

  // A click that joined a merge already running for the same PR: the same
  // outcome, saying so.
  joinedMergeResult(kind, attempt, outcome) {
    const what = attempt?.kind === "admin_merge" ? "Admin Merge" : "merge";
    const note = `This click joined the ${what} of ${attempt?.prRef ?? "this PR"} already running (one attempt, ${attempt?.clicks ?? 2} clicks).`;
    const base = outcome && typeof outcome === "object" ? outcome : { ok: false, status: "halted" };
    return {
      ...base,
      kind: base.kind ?? kind,
      ok: base.ok ?? (base.status === "merged" || base.status === "already_merged"),
      joined: true,
      detail: base.detail ? `${base.detail} ${note}` : note,
      mergeAttempt: attempt?.prRef ? this.mergeAttempts.view(attempt.prRef) : null
    };
  }

  // Every card action comes back as a result, never a throw (the route's
  // catch-all only says "Fleet supervisor error"). An answer or reply says
  // what became of it: outcome delivered, queued, ambiguous or refused.
  async actCard(cardId, input = {}) {
    let result;
    try {
      result = await this._actCard(cardId, input ?? {});
    } catch (error) {
      const reason = clampText(redactSecrets(String(error?.message ?? error ?? "unknown error")), 140) || "unknown error";
      try { console.error(`[fleet] card action on ${String(cardId ?? "").slice(0, 120)} failed: ${reason}`); } catch { /* logging never blocks */ }
      // Not known how far it got: treated as possibly done, never retried
      // here. (Answers and replies catch their own failures with an outcome.)
      return { ok: false, kind: "error", status: "blocked",
        detail: `Supervisor error while acting on this card (${reason}). It may or may not have taken effect; check before trying again.` };
    }
    if (!result || !["answer", "reply"].includes(result.kind)) return result;
    const delivery = result.delivery ? withDeliveryOutcome(result.delivery) : null;
    const outcome = deliveryOutcome(delivery) ?? (result.status === "blocked" ? "refused" : null);
    return { ...result, ...(delivery ? { delivery } : {}), ...(outcome ? { outcome } : {}) };
  }

  async _actCard(cardId, { op = "primary", value = null, confirmed = false, clarification = null, instructions = null, images = null, deadlineAt = null, items = null, skip = null, actor = null, actorVia = null } = {}) {
    const id = String(cardId ?? "").trim();
    if (!id) return null;
    const cardActorBy = (typeof actor === "object" && actor !== null ? actor.by : actor) || "owner";
    const cardActorViaRaw = (typeof actor === "object" && actor !== null ? actor.via : null) ?? actorVia ?? null;
    const cardActorVia = typeof cardActorViaRaw === "string" && cardActorViaRaw.trim()
      ? cardActorViaRaw.trim().replace(/[\r\n\t]+/g, " ").slice(0, 80)
      : null;
    const prefActorOpts = { by: cardActorBy, ...(cardActorVia ? { via: cardActorVia } : {}) };

    if (op === "veto") {
      const preferences = this.updatePreferences({
        vetoActionId: typeof value === "string" && value.startsWith("auto_") ? value : null,
        vetoSlice: typeof value === "string" && !value.startsWith("auto_") ? value : (id.startsWith("pref:slice:") ? id.slice("pref:slice:".length) : null)
      }, prefActorOpts);
      return { ok: true, kind: "veto", status: "reverted", detail: "Reverted automatic slice back to manual confirmation.", preferences };
    }

    if (id.startsWith("pref:") || op === "preference") {
      const prefCard = (this.getState().cards ?? []).find((c) => c.id === id) ?? null;
      const normOp = String(op ?? "primary").toLowerCase();
      const isDefer = normOp === "defer" || normOp === "dismiss";
      const actionObj = isDefer ? null : (normOp === "secondary" ? prefCard?.secondaryAction : prefCard?.primaryAction);
      const choice = typeof value === "string" && value
        ? value
        : (isDefer
            ? `keep:${id}`
            : (actionObj?.value ?? (normOp === "secondary" ? `keep:${id}` : id.replace(/^pref:/, ""))));
      if ((choice === "mergePolicy:auto_admin_when_green" || choice === "mergePolicy:admin_when_owner_approves") && cardActorBy !== "owner") {
        return { ok: false, kind: "preference", status: "owner_required", detail: "Only the owner may enable Admin Merge policies." };
      }
      const preferences = this.updatePreferences({ choice }, prefActorOpts);
      return { ok: true, kind: "preference", status: "updated", detail: choice.startsWith("keep:") ? "Kept current default." : "Updated Supervisor preference.", preferences };
    }

    const currentState = this.getState();
    const card = (currentState.cards ?? []).find((c) => c.id === id || c.questionId === id) ?? null;
    const questionId = card?.questionId ?? id;
    const question = this.store.question(questionId);
    if (!question || question.status !== "open") {
      // A merge click on a card that closed meanwhile is logged with what
      // closed it (the route says so too): never a silent no-op.
      const askedOp = String(op ?? "primary").toLowerCase();
      if (question && (["merge", "ship", "merge_and_deploy"].includes(askedOp) || (["primary", "secondary"].includes(askedOp) && question.kind === "ready"))) {
        this.noteClosedCardClick(questionId, "pr-merge");
      }
      return null;
    }

    const normalizedOp = String(op ?? "primary").toLowerCase();
    const resolvedAction = normalizedOp === "secondary"
      ? card?.secondaryAction
      : normalizedOp === "primary"
        ? card?.primaryAction
        : (card?.extraActions ?? []).find((a) => a.op === normalizedOp && (value == null || a.value === value)) ?? null;
    const effectiveOp = normalizedOp === "primary" || normalizedOp === "secondary"
      ? (resolvedAction?.op ?? "answer")
      : normalizedOp;
    const effectiveValue = value ?? resolvedAction?.value ?? null;

    // Admin Merge is never a card action: no agent tool, batch, or relayed
    // answer reaches it. Only the owner's own admin-merge route does.
    if (effectiveOp === "admin_merge") {
      return { ok: false, kind: "admin_merge", status: "owner_required", detail: ADMIN_MERGE_OWNER_ONLY };
    }

    // An ask with several questions is answered question by question.
    const questionItems = Array.isArray(card?.questionItems) ? card.questionItems : [];
    if (questionItems.length >= 2) {
      if (effectiveOp === "review_items") {
        return { ok: true, kind: "review_items", status: "walkthrough", items: questionItems, summary: card.questionItemsSummary ?? null };
      }
      // A blanket answer ("Approve recommended choices", "Answer all
      // questions") is never sent or turned into any action.
      if (effectiveOp === "answer" && (GROUP_OPTION_RE.test(String(effectiveValue ?? "")) || !effectiveValue)) {
        return { ok: false, kind: "answer", status: "blocked", detail: "Answer each question on its own; a blanket answer is not sent." };
      }
      if (effectiveOp === "answer_items") {
        return this.answerQuestionItems(question, card, { items, skip, deadlineAt });
      }
    } else if (effectiveOp === "answer_items" || effectiveOp === "review_items") {
      return { ok: false, kind: effectiveOp, status: "blocked", detail: "This card has a single question." };
    }

    // Later (op "defer", whatever its value: older clients send "dismiss" or
    // "later") snoozes; it never dismisses. Only op "dismiss", or an answer
    // of "dismiss" on another op, closes the question for good.
    if (effectiveOp === "defer") {
      const snoozed = this.snoozeQuestion(question.id, effectiveValue);
      if (!snoozed) return { ok: false, kind: "defer", status: "blocked", detail: "Could not snooze this question; it is unchanged.", question: this.store.question(question.id), delivery: null };
      const message = `Snoozed until ${formatSnoozeEnd(snoozed.snoozedUntil, this.proactiveTimeZone ?? resolveQuietTimeZone(this.runtime, this.config))}.`;
      return { ok: true, kind: "defer", status: "snoozed", snoozedUntil: snoozed.snoozedUntil, message, detail: message, question: snoozed, delivery: null };
    }
    if (effectiveOp === "dismiss" || effectiveValue === "dismiss") {
      const dismissed = this.dismissQuestion(question.id);
      return { ok: Boolean(dismissed), kind: "defer", status: "dismissed", message: "Dismissed notification.", question: dismissed, delivery: null };
    }

    if (effectiveOp === "open_chat") {
      return {
        ok: true,
        kind: "open_chat",
        status: "open_chat",
        threadKey: card?.threadKey ?? question.threadKey ?? null,
        message: "Open conversation context."
      };
    }

    if (effectiveOp === "archive_session" || (effectiveOp === "answer" && String(effectiveValue ?? "").toLowerCase() === "archive")) {
      if (confirmed !== true) {
        return {
          ok: false,
          kind: "archive_session",
          status: "confirmation_required",
          message: "Confirm archiving this coding chat first. Tap Dismiss if you only want to clear the notification."
        };
      }
      const targetKey = card?.threadKey ?? question.threadKey ?? null;
      const archOutcome = await this.archiveThread(targetKey, { confirmed: true });
      if (!archOutcome.ok) {
        return {
          ok: false,
          kind: "archive_session",
          status: archOutcome.status ?? "blocked",
          message: archOutcome.detail ?? "Could not archive coding chat."
        };
      }
      if (this.store.question(question.id)?.status === "open") {
        this.store.resolveQuestion(question.id, "session archived by owner");
        this.resolveOutreach(question, "archived", "acted");
      }
      return {
        ok: true,
        kind: "archive_session",
        status: "archived_session",
        threadKey: targetKey,
        message: "Archived coding chat in Paseo.",
        delivery: { status: "sent", route: "paseo-archive", detail: "Archived coding chat in Paseo." }
      };
    }

    if (effectiveOp === "fix_ci") {
      const targetKey = card?.threadKey ?? question.threadKey ?? null;
      if (!targetKey) return { ok: false, kind: "fix_ci", status: "blocked", detail: "No coding session is linked to this PR." };
      const prLabel = card?.prRef ?? question.prRef ?? "the pull request";
      const fixPrompt = `Checks or mergeability failed on ${prLabel}. Please inspect the failing checks or rebase conflicts, fix them in scope, and push an updated commit.`;
      const sent = await this.sendOwnerMessage(targetKey, fixPrompt, { deadlineAt });
      this.emitFleet("card-fix-ci");
      return {
        ok: ["sent", "queued"].includes(sent?.delivery?.status),
        kind: "fix_ci",
        status: sent?.delivery?.status ?? "blocked",
        detail: sent?.delivery?.detail ?? (sent?.delivery?.status === "sent" ? `Asked ${targetKey} to fix ${prLabel}.` : sent?.delivery?.status === "queued" ? `Queued CI fix request behind ${targetKey}'s active turn.` : "Could not reach coding session."),
        delivery: sent?.delivery ?? null
      };
    }

    if (effectiveOp === "merge" || effectiveOp === "ship" || effectiveOp === "merge_and_deploy") {
      const prRef = card?.prRef ?? question.prRef ?? effectiveValue;
      // One merge per PR at a time, whichever card was clicked: a second
      // click (or the duplicate card's) joins it and gets its outcome.
      const { attempt, outcome: mergeResult, joined } = await this.mergeAttempts.run(prRef, {
        kind: "merge", headSha: card?.headSha ?? question.askedHead ?? null, questionId: question.id, by: cardActorBy
      }, async (attempt) => {
        this.emitFleet("pr-merge-started");
        const prefs = this.store.preferences();
        const allowAdminMerge = cardActorBy === "owner"
          && (prefs.allowAdminMergeOnOwnerApproval === true
            || prefs.mergePolicy === "admin_when_owner_approves"
            || prefs.mergePolicy === "auto_admin_when_green");
        const expectedHeadSha = this.mergeHeadFor(prRef, card, question, currentState.cards);
        const mergeOutcome = await executeSafePrMerge({
          throttle: this.githubThrottle,
          prRef,
          expectedHeadSha,
          mergePolicy: prefs.mergePolicy,
          allowAdminMerge,
          config: this.config,
          ghBin: this.config.bins?.gh ?? "gh",
          run: this.deps.run ?? runCommand
        });

        const playbookPrefix = cardActorBy === "owner" ? "owner" : "client";
        if (mergeOutcome.status === "merged" || mergeOutcome.status === "already_merged") {
          // GitHub's own answer to this merge: a later read cannot undo it.
          this.recordPrOutcome(mergeOutcome.prRef ?? prRef, this.mergeOutcomeRecord(mergeOutcome, mergeOutcome.headRefOid ?? mergeOutcome.headSha ?? null), { via: "live-action" });
          const markOption = (question.options ?? []).find((opt) => /^(?:merged|yes|done)$/i.test(opt)) ?? null;
          if (markOption) {
            this.store.answerQuestion(question.id, markOption);
          } else {
            this.store.resolveQuestion(question.id, mergeOutcome.adminMerged ? `admin merged ${prRef}` : `merged ${prRef}`);
          }
          this.resolveOutreach(question, "merged", "acted");
          // The PR's other cards (a duplicate ask) go too: it is merged.
          const cleared = this.clearMergedPrCards(mergeOutcome.prRef ?? prRef, { exceptId: question.id, cards: currentState.cards });
          if (mergeOutcome.adminMerged) {
            this.store.savePreferences(recordPreferenceSignal(this.store.preferences(), {
              type: "admin_merge",
              question,
              prRef: mergeOutcome.prRef ?? prRef,
              now: this.now()
            }));
          }
          this.recordOwnerActivity();
          const mergedAction = this.store.recordAction({
            kind: mergeOutcome.adminMerged ? "pr-admin-merge" : "pr-merge",
            playbook: mergeOutcome.adminMerged
              ? (effectiveOp === "merge_and_deploy" ? `${playbookPrefix}-admin-merge-deploy` : `${playbookPrefix}-admin-merge`)
              : (effectiveOp === "merge_and_deploy" ? `${playbookPrefix}-merge-deploy` : `${playbookPrefix}-merge`),
            threadKey: question.threadKey ?? null,
            questionId: question.id,
            prRef,
            status: "done",
            by: cardActorBy,
            ...(cardActorVia ? { via: cardActorVia } : {}),
            clicks: attempt?.clicks ?? 1,
            ...(cleared.length ? { clearedCards: cleared } : {}),
            reason: mergeOutcome.detail
          });
          if (attempt) attempt.actionId = mergedAction.id;
          let deployDelivery = null;
          if (effectiveOp === "merge_and_deploy") {
            // One deploy request per attempt: a Merge & Deploy click that
            // joins this attempt does not send a second one.
            if (attempt) attempt.deploySent = true;
            const targetKey = card?.threadKey ?? question.threadKey ?? null;
            if (targetKey) {
              const deployPrompt = `Owner merged ${prRef} and already authorized post-merge deployment to staging and live QA/smoke verification in scope. Proceed directly without asking again for staging deploy or release-cut approval; stop only before any production release or other red-line action, and report back once verified healthy.`;
              const sent = await this.sendOwnerMessage(targetKey, deployPrompt, { deadlineAt });
              deployDelivery = sent?.delivery ?? null;
            }
            const existingContract = targetKey ? this.goalContracts.get(targetKey) : null;
            this.store.updateAction(mergedAction.id, {
              deployDeliveryStatus: deployDelivery?.status ?? "failed",
              ...(existingContract?.goalDigest ? { goalDigest: existingContract.goalDigest } : {}),
              ...(existingContract?.goalUpdatedAt ? { goalUpdatedAt: existingContract.goalUpdatedAt } : {})
            });
            if (targetKey && ["sent", "queued"].includes(String(deployDelivery?.status ?? ""))) {
              if (existingContract && !existingContract.requiresProdDeploy) {
                this.goalContracts.resetContinuations(targetKey, {
                  authorizeDeploy: true,
                  authorizeProdDeploy: false,
                  at: this.now()
                });
              }
            }
          }
          this.emitFleet(effectiveOp === "merge_and_deploy" ? "pr-merged-deploy" : "pr-merged");
          const detail = deployDelivery?.status === "sent"
            ? `${mergeOutcome.detail} Notified coding session to run post-merge deploy & verification.`
            : deployDelivery?.status === "queued"
              ? `${mergeOutcome.detail} Queued post-merge deploy & verification behind the coding session's active turn.`
              : deployDelivery
                ? `${mergeOutcome.detail} (Post-merge session ping blocked: ${deployDelivery.detail ?? "check chat"}.)`
                : mergeOutcome.detail;
          return { ok: true, kind: effectiveOp === "merge_and_deploy" ? "merge_and_deploy" : "merge", ...mergeOutcome, detail, ...(deployDelivery ? { deployDelivery } : {}), ...(cleared.length ? { clearedCards: cleared } : {}) };
        }

        if (mergeOutcome.status === "watching_ci") {
          if (mergeOutcome.promptPreference) {
            this.store.savePreferences(recordPreferenceSignal(prefs, { type: "ci_merge_attempt", prRef, now: this.now() }));
          }
          this.dismissQuestion(question.id);
          this.store.recordAction({
            kind: "pr-watch",
            playbook: `${playbookPrefix}-merge-watch`,
            threadKey: question.threadKey ?? null,
            status: "done",
            by: cardActorBy,
            ...(cardActorVia ? { via: cardActorVia } : {}),
            reason: mergeOutcome.detail
          });
          this.emitFleet("pr-watching-ci");
          return { ok: true, kind: "merge", ...mergeOutcome };
        }

        if (mergeOutcome.status === "queued_when_green") {
          this.dismissQuestion(question.id);
          this.store.recordAction({
            kind: "pr-merge-queued",
            playbook: `${playbookPrefix}-merge`,
            threadKey: question.threadKey ?? null,
            status: "done",
            by: cardActorBy,
            ...(cardActorVia ? { via: cardActorVia } : {}),
            reason: mergeOutcome.detail
          });
          this.emitFleet("pr-merge-queued");
          return { ok: true, kind: "merge", ...mergeOutcome };
        }

        const halted = this.store.recordAction({
          kind: "pr-merge",
          playbook: `${playbookPrefix}-merge`,
          threadKey: question.threadKey ?? null,
          questionId: question.id,
          prRef,
          status: "blocked",
          by: cardActorBy,
          ...(cardActorVia ? { via: cardActorVia } : {}),
          clicks: attempt?.clicks ?? 1,
          ...(mergeOutcome.retryAt ? { retryAt: mergeOutcome.retryAt } : {}),
          reason: mergeOutcome.detail,
          // policy (GitHub's rules confirmed a block), transient (GitHub had
          // not decided), refused, or unknown: the card says which.
          ...(mergeOutcome.haltClass ? { outcome: mergeOutcome.haltClass } : {}),
          ...(mergeOutcome.reason ? { haltReason: mergeOutcome.reason } : {})
        });
        if (attempt) attempt.actionId = halted.id;
        this.emitFleet("pr-merge-halted");
        return { ok: false, kind: "merge", ...mergeOutcome };
      });
      if (joined) {
        if (attempt?.actionId) this.store.updateAction(attempt.actionId, { clicks: attempt.clicks });
        const joinedResult = this.joinedMergeResult(mergeResult?.kind ?? "merge", attempt, mergeResult);
        // A Merge & Deploy that joined a plain Merge: the GitHub merge stays
        // one, and this click's post-merge deploy request still goes out
        // (once per attempt) when that merge succeeded. A merge that did not
        // succeed sends no deploy.
        const mergedOk = mergeResult?.status === "merged" || mergeResult?.status === "already_merged";
        if (effectiveOp === "merge_and_deploy" && mergedOk && attempt && !attempt.deploySent) {
          attempt.deploySent = true;
          const targetKey = card?.threadKey ?? question.threadKey ?? null;
          let deployDelivery = null;
          if (targetKey) {
            const deployPrompt = `Owner merged ${prRef}. Proceed with any post-merge deployment and live smoke verification in scope, and report back once healthy.`;
            const sent = await this.sendOwnerMessage(targetKey, deployPrompt, { deadlineAt });
            deployDelivery = sent?.delivery ?? null;
          }
          this.store.recordAction({
            kind: "pr-merge-deploy-request", playbook: `${cardActorBy === "owner" ? "owner" : "client"}-merge-deploy`,
            threadKey: targetKey, questionId: question.id, prRef, by: cardActorBy,
            status: ["sent", "queued"].includes(deployDelivery?.status) ? "done" : "blocked",
            reason: deployDelivery ? `post-merge deploy request ${deployDelivery.status}` : "no coding session linked to send the deploy request to"
          });
          const deployNote = deployDelivery?.status === "sent"
            ? " Notified coding session to run post-merge deploy & verification."
            : deployDelivery?.status === "queued"
              ? " Queued post-merge deploy & verification behind the coding session's active turn."
              : ` Post-merge deploy request not sent (${deployDelivery?.detail ?? "no coding session is linked to this PR"}).`;
          return { ...joinedResult, kind: "merge_and_deploy", detail: `${joinedResult.detail}${deployNote}`, ...(deployDelivery ? { deployDelivery } : {}),
            ...(["sent", "queued"].includes(deployDelivery?.status) ? {} : { ok: false, status: "deploy_not_sent" }) };
        }
        return joinedResult;
      }
      return attempt ? { ...mergeResult, mergeAttempt: this.mergeAttempts.view(prRef) } : mergeResult;
    }

    if (question.kind === "self-fix" && effectiveValue === "Request changes" && typeof instructions === "string" && instructions.trim()) {
      const fix = await this.reviseFix(question.meta?.fixId, instructions);
      this.emitFleet("self-fix-revised");
      return fix
        ? { ok: true, kind: "answer", status: "sent", fix, delivery: { status: "sent", detail: "Changes sent to fixer." } }
        : { ok: false, kind: "answer", status: "blocked", detail: "No fix with that id." };
    }

    if (effectiveOp === "reply") {
      const hasImages = Array.isArray(images) && images.length > 0;
      const replyText = String(effectiveValue ?? "").trim() || (hasImages ? "Please inspect the attached image(s)." : "");
      if (!replyText) return { ok: false, kind: "reply", status: "blocked", detail: "Enter a reply to send." };
      if (question.kind === "suggestion" && (question.options ?? []).includes("Answer question")) {
        const result = await this.answerQuestion(question.id, "Answer question", {
          deadlineAt,
          clarification: replyText.slice(0, 2000)
        });
        if (!result) return { ok: false, kind: "reply", status: "closed", detail: "Question already closed." };
        return {
          ok: true,
          kind: "reply",
          status: "done",
          detail: "Clarification saved on suggestion plan.",
          ...result
        };
      }
      const result = await this.answerWithCustomText(question.id, replyText, {
        deadlineAt,
        fallbackThreadKey: card?.threadKey ?? null,
        ...(hasImages ? { images } : {})
      });
      if (!result) return { ok: false, kind: "reply", status: "closed", detail: "Question already closed." };
      return {
        ok: result.ok ?? (!result.delivery || ["sent", "queued"].includes(result.delivery.status)),
        kind: "reply",
        status: result.status ?? result.delivery?.status ?? "done",
        detail: result.detail ?? result.delivery?.detail ?? "Delivered reply to coding session.",
        ...result
      };
    }

    const answerOption = effectiveValue ?? (question.options ?? []).find((opt) => opt !== "dismiss") ?? null;
    if (!answerOption) return { ok: false, kind: "answer", status: "blocked", detail: "No answer option available." };
    const result = await this.answerQuestion(question.id, answerOption, { deadlineAt, clarification });
    if (!result) return { ok: false, kind: "answer", status: "closed", detail: "Question already closed." };
    return {
      ok: !result.delivery || ["sent", "queued"].includes(result.delivery.status),
      kind: "answer",
      status: result.delivery?.status ?? "done",
      detail: result.delivery?.detail ?? null,
      ...result
    };
  }

  async threadConversation(threadKey, options = {}) {
    const state = this.getState();
    const matchingQ = state.questions.find((q) => q.threadKey === threadKey || (q.threadKeys ?? []).includes(threadKey)) ?? null;
    const persistedIndexRec = this.sessionIndex ? await this.sessionIndex.getSession(threadKey) : null;
    const codingStoreForLookup = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
    const syntheticCodingThread = (() => {
      if (!String(threadKey ?? "").startsWith("coding:") || !codingStoreForLookup) return null;
      const cid = String(threadKey).slice("coding:".length).trim();
      const chat = codingStoreForLookup.getChat?.(cid) ?? null;
      if (!chat) return null;
      return {
        key: threadKey,
        kind: "coding",
        id: cid,
        title: chat.title ?? "OpenAGI chat",
        meta: { chatId: cid, provider: chat.executionBinding?.provider ?? chat.provider ?? null }
      };
    })();
    const thread = this.lastThreads.get(threadKey)
      ?? this.knownThreads.get(threadKey)
      ?? state.snapshot?.threads?.find((row) => row.key === threadKey)
      ?? this.knownRows.get(threadKey)
      ?? this._threadFromIndexRecord(persistedIndexRec)
      ?? syntheticCodingThread
      ?? (matchingQ ? this.syntheticPaseoThread(threadKey, matchingQ) ?? this.syntheticWorkbenchThread(threadKey, matchingQ) ?? {
        key: threadKey,
        kind: String(threadKey ?? "").split(":")[0] || "unknown",
        id: String(threadKey ?? "").split(":").slice(1).join(":"),
        lastUserText: matchingQ.contextSnapshot?.lastUserText ?? "",
        lastUserAt: matchingQ.contextSnapshot?.lastUserAt ?? null,
        lastAgentFull: matchingQ.contextSnapshot?.agentSummary ?? matchingQ.askContext ?? "",
        lastAgentAt: matchingQ.contextSnapshot?.lastAgentAt ?? matchingQ.askedAt ?? null,
        meta: {
          paseoCwd: matchingQ.contextSnapshot?.paseoCwd ?? null,
          aliases: matchingQ.contextSnapshot?.aliases ?? [],
          conversation: matchingQ.contextSnapshot?.recentMessages ?? []
        }
      } : null);
    if (!thread) return null;
    const row = state.snapshot?.threads?.find((r) => r?.key === threadKey) ?? this.knownRows.get(threadKey) ?? null;
    const assistantActor = deriveActorLabel(row, thread);
    const codingStore = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
    if (thread.kind === "coding" && !options?.before && codingStore) {
      const cid = thread.meta?.chatId
        ?? thread.id
        ?? (String(threadKey ?? "").startsWith("coding:") ? String(threadKey).slice("coding:".length).trim() : null);
      if (cid) {
        if (!this._lastCodingTailSyncAt) this._lastCodingTailSyncAt = new Map();
        const nowMs = Date.now();
        const prevMs = this._lastCodingTailSyncAt.get(cid) ?? 0;
        if (nowMs - prevMs >= 8_000) {
          this._lastCodingTailSyncAt.set(cid, nowMs);
          const hasLocalEvents = (Number(codingStore.getChat?.(cid)?.eventCount ?? 0) || 0) > 0;
          if (hasLocalEvents) {
            // Never block progressive conversation loads on a 30MB+ transcript tail sync;
            // return cached tail events immediately and sync in the background.
            void Promise.resolve().then(() => syncChatFromLocalTranscript(codingStore, cid)).catch(() => {});
          } else {
            try { await syncChatFromLocalTranscript(codingStore, cid); } catch { /* non-fatal */ }
          }
        }
      }
    }
    const isAutonomousSupervisorPrompt = (stripped) => {
      const s = String(stripped ?? "").trim();
      if (!s) return true;
      return /^(?:Continue(?:\s+with\s+that)?\.?|Check\s+again\.?|Goal\s+completion\s+check\s+for\b|Close-out\s+check\s+before\s+archiving\b|Please\s+continue\b|Keep\s+going\b|Status\s+check\b)/i.test(s);
    };
    const ownerMessageHashes = new Set();
    for (const action of Array.isArray(this.store?.state?.actions) ? this.store.state.actions : []) {
      if (action?.threadKey === threadKey && ["owner-message", "owner-answer"].includes(action.playbook) && action.messageHash) {
        ownerMessageHashes.add(action.messageHash);
      }
    }
    const annotate = (conv) => {
      if (!conv || !Array.isArray(conv.messages)) return conv;
      const cleaned = sanitizeConversationMessages(conv.messages).map((m) => ({
        ...m,
        actor: m.actor ?? (m.role === "assistant" ? assistantActor : (String(m.text ?? "").startsWith(SUPERVISOR_PREFIX) ? "Supervisor" : "You"))
      }));
      if (!options?.before && typeof this.store?.queuedOwnerMessages === "function") {
        const queued = this.store.queuedOwnerMessages(threadKey) ?? [];
        const recentNorm = new Set(
          cleaned.slice(-10).map((m) => String(m.text ?? "").replace(/\s+/g, " ").trim().toLowerCase())
        );
        for (const q of queued) {
          const qText = String(q?.message ?? "").trim();
          if (!qText) continue;
          const norm = qText.replace(/\s+/g, " ").trim().toLowerCase();
          if (recentNorm.has(norm)) continue;
          recentNorm.add(norm);
          cleaned.push({
            id: `queued:${q.id ?? shortHash(qText)}`,
            role: "user",
            text: qText,
            at: q.createdAt ?? new Date(this.now()).toISOString(),
            actor: "You · Queued"
          });
        }
      }
      if (!options?.before && thread.kind === "coding") {
        const chatQueue = this.runtime?.codingChatQueue ?? this.runtime?.getCodingChatQueue?.() ?? null;
        const cid = thread.meta?.chatId
          ?? thread.id
          ?? (String(threadKey ?? "").startsWith("coding:") ? String(threadKey).slice("coding:".length).trim() : null);
        if (cid && typeof chatQueue?.list === "function") {
          const items = chatQueue.list(cid) ?? [];
          const recentNorm = new Set(
            cleaned.slice(-15).map((m) => String(m.text ?? "").replace(/\s+/g, " ").trim().toLowerCase())
          );
          for (const item of items) {
            if (!["queued", "dispatching", "held", "failed_recoverable", "failed_terminal"].includes(item?.status)) continue;
            const iText = String(item?.text ?? "").trim();
            if (!iText) continue;
            const norm = iText.replace(/\s+/g, " ").trim().toLowerCase();
            if (recentNorm.has(norm)) continue;
            recentNorm.add(norm);
            const isFailed = item.status === "failed_recoverable" || item.status === "failed_terminal";
            const errSuffix = isFailed && item.error ? `: ${clampText(redactSecrets(String(item.error)), 120)}` : "";
            cleaned.push({
              id: `coding-queue:${item.requestId ?? shortHash(iText)}`,
              role: "user",
              text: iText,
              at: item.updatedAt ?? item.createdAt ?? new Date(this.now()).toISOString(),
              actor: isFailed ? `You · Send failed${errSuffix}` : (item.status === "dispatching" ? "You · Sending" : "You · Queued")
            });
          }
        }
      }
      return { ...conv, messages: cleaned };
    };
    const liveRead = thread.kind === "paseo" && this.config.paseo?.enabled && typeof this.readChatTranscript === "function"
      ? async () => {
        const live = await this.readChatTranscript({ key: threadKey, limit: 60 });
        const out = [];
        for (const m of live?.messages ?? []) {
          if (!m) continue;
          if (m.role === "user" || m.role === "assistant") {
            out.push({ role: m.role, text: m.text, at: m.at });
          } else if (m.role === "supervisor") {
            const raw = String(m.text ?? "").trim();
            const stripped = raw.replace(/^\[OpenAGI supervisor\]\s*/i, "").trim();
            if (!stripped) continue;
            if (ownerMessageHashes.has(shortHash(raw)) || !isAutonomousSupervisorPrompt(stripped)) {
              out.push({ role: "user", text: stripped, at: m.at, actor: "You" });
            }
          }
        }
        return out;
      }
      : null;
    const readOpts = {
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.before !== undefined ? { before: options.before } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(codingStore ? { codingStore } : {}),
      ...(this.runtime?.workbench ? { workbenchClient: this.runtime.workbench } : {}),
      ...(liveRead ? { liveRead } : {})
    };
    try { return annotate(await readThreadConversation(thread, this.config, readOpts)); }
    catch { return annotate(unavailableConversation(thread, readOpts)); }
  }

  threadDetail(threadKey) {
    const state = this.getState();
    const thread = this.lastThreads.get(threadKey)
      ?? this.knownThreads.get(threadKey)
      ?? this._threadFromIndexRecord(this.sessionIndex?.getSessionSync?.(threadKey))
      ?? null;
    const matchingQuestions = state.questions.filter((question) => question.threadKey === threadKey || (question.threadKeys ?? []).includes(threadKey));
    const snap = matchingQuestions[0]?.contextSnapshot ?? null;
    const row = (state.snapshot?.threads ?? []).find((entry) => entry?.key === threadKey)
      ?? this.knownRows.get(threadKey)
      ?? (thread ? {
        ...thread,
        state: thread.excluded || thread.agentStatus || "idle",
        health: thread.error ? "red" : (matchingQuestions.length ? "yellow" : "gray"),
        openChat: (thread.meta?.fromSessionIndex && thread.openChat) ? thread.openChat : openChatFor(thread)
      } : null)
      ?? (matchingQuestions.length ? {
        key: threadKey,
        kind: String(threadKey ?? "").split(":")[0] || "paseo",
        title: snap?.threadTitle ?? matchingQuestions[0]?.chatLabel?.replace(/\s*\([^)]*\)$/, "") ?? matchingQuestions[0]?.title ?? null,
        workspace: snap?.workspace ?? null,
        repo: snap?.repo ?? parsePrRef(matchingQuestions[0]?.prRef)?.repo ?? null,
        branch: snap?.branch ?? null,
        agentStatus: "idle",
        live: false,
        state: matchingQuestions[0]?.kind === "ready" ? "ready-needs-human" : "needs-human",
        health: "yellow",
        reason: matchingQuestions[0]?.title ?? null,
        blockers: [],
        error: null,
        lastAgentText: snap?.agentSummary ?? matchingQuestions[0]?.askContext ?? matchingQuestions[0]?.body ?? "",
        lastAgentAt: snap?.lastAgentAt ?? matchingQuestions[0]?.askedAt ?? null,
        lastOwnerAt: snap?.lastUserAt ?? null,
        lastActivityAt: snap?.lastAgentAt ?? matchingQuestions[0]?.askedAt ?? matchingQuestions[0]?.createdAt ?? null,
        pr: snap?.pr ? {
          ref: snap.pr.ref,
          url: snap.pr.url ?? prUrlForRef(snap.pr.ref),
          state: snap.pr.state,
          isDraft: Boolean(snap.pr.isDraft),
          title: snap.pr.title,
          bodySummary: snap.pr.bodySummary ?? null,
          additions: snap.pr.additions ?? null,
          deletions: snap.pr.deletions ?? null,
          changedFiles: snap.pr.changedFiles ?? null,
          files: snap.pr.files ?? [],
          ci: snap.pr.ciState ? { state: snap.pr.ciState, failing: snap.pr.failingChecks ?? [], pending: [] } : null,
          unresolvedThreads: snap.pr.unresolvedThreads ?? 0,
          mergeState: snap.pr.mergeState ?? null,
          head: snap.pr.head ?? null
        } : (matchingQuestions[0]?.prRef ? { ref: matchingQuestions[0].prRef, url: matchingQuestions[0].prUrl ?? prUrlForRef(matchingQuestions[0].prRef), state: "OPEN" } : null),
        openChat: matchingQuestions[0]?.openChat ?? null
      } : null);
    if (!row) return null;
    const reply = thread
      ? agentReply(thread)
      : { text: row.lastAgentText || snap?.agentSummary || matchingQuestions[0]?.askContext || "", at: row.lastAgentAt ?? snap?.lastAgentAt ?? null };
    const ownerAt = thread ? ownerSpokeAt(thread) : (row.lastOwnerAt ?? snap?.lastUserAt ?? null);
    const ownerText = thread && ownerAt ? (thread.lastUserText ?? "") : (snap?.lastUserText ?? "");
    const cleanReplyText = cleanTranscriptMessageText(redactSecrets(reply.text));
    const cleanOwnerText = ownerText && !isSystemPreambleUserMessage(ownerText)
      ? cleanTranscriptMessageText(redactSecrets(ownerText))
      : "";
    return {
      key: row.key, kind: row.kind, title: row.title ?? snap?.threadTitle ?? null, workspace: row.workspace ?? snap?.workspace ?? null, repo: row.repo ?? snap?.repo ?? null, branch: row.branch ?? snap?.branch ?? null,
      app: row.app ?? null, agentStatus: row.agentStatus ?? null, live: Boolean(row.live), state: row.state ?? null, health: row.health ?? null,
      reason: row.reason ?? null, blockers: row.blockers ?? [], error: row.error ?? null,
      lastAgentMessage: { text: clampTail(cleanReplyText, DETAIL_EXCERPT_MAX), at: reply.at ?? null },
      lastOwnerAt: ownerAt,
      lastOwnerMessage: ownerAt && cleanOwnerText
        ? { text: clampTail(cleanOwnerText, DETAIL_EXCERPT_MAX), at: ownerAt }
        : null,
      activityTruncated: cleanReplyText.length > DETAIL_EXCERPT_MAX || (ownerAt ? cleanOwnerText.length > DETAIL_EXCERPT_MAX : false),
      lastActivityAt: row.lastActivityAt ?? null,
      pr: row.pr ?? null,
      watch: row.watch ?? null,
      decision: row.decision ?? null,
      pushPreview: row.pushPreview ?? null,
      pushing: row.pushing === true,
      ...(row.prompt ? { prompt: row.prompt } : {}),
      muted: row.muted ?? null,
      questions: matchingQuestions,
      openChat: row.openChat ?? matchingQuestions[0]?.openChat ?? null,
      scannedAt: state.snapshot?.at ?? null
    };
  }

  // Send the scan's preview verbatim. Only pacing waits are skipped;
  // an unanswered question or a nudge already sent still holds it.
  async pushNow(threadKey, { deadlineAt = null } = {}) {
    const startedAt = Date.now();
    const blocked = (detail) => ({ delivery: { status: "blocked", route: null, detail }, action: null });
    if (this.pushing.has(threadKey)) return blocked("a push to this thread is already being sent");
    this.pushing.add(threadKey);
    try {
      const thread = this.lastThreads.get(threadKey);
      const item = this.lastItems.get(threadKey);
      if (!thread || !item) return blocked("thread not seen since restart: scan first");
      if (this.store.mutedUntil(threadKey)) return blocked("muted: unmute it to push");
      const asking = this.store.openQuestions().find((question) => question.threadKey === threadKey || (question.threadKeys ?? []).includes(threadKey));
      if (asking) return blocked(`waits on your answer first: ${asking.title}`);
      if (this.ownerAnswerThreads(Infinity).has(threadKey)) return blocked("your answer to it is still on its way; it goes first");
      const deliveryState = await this.probeDelivery({ deadlineAt });
      const preview = item.pushPreview;
      const route = chooseRoute(thread, this.mode === "auto" ? "auto" : "propose", deliveryState);
      const decision = preview ? { ...preview, route } : null;
      if (decision?.action !== "nudge" || !decision.message || !route) return blocked(`nothing to push: ${preview?.reason ?? item.classified.reason}`);
      if (repeatsLastSend(thread, this.store.ledgerFor(threadKey), decision.messageHash)) return blocked("this nudge was already sent; waiting for the agent's reply");
      const settled = await this.prSettledBeforeSend(thread, item.pr, decision);
      if (settled) return blocked(`not sent: ${settled}`);
      const currentAsk = this.store.openQuestions().find((question) => question.threadKey === threadKey || (question.threadKeys ?? []).includes(threadKey));
      if (currentAsk) return blocked(`waits on your answer first: ${currentAsk.title}`);
      if (this.store.mutedUntil(threadKey)) return blocked("muted: unmute it to push");
      if (this.ownerAnswerThreads(Infinity).has(threadKey)) return blocked("your answer to it is still on its way; it goes first");
      // The owner is speaking to this thread now: an automatic nudge a scan
      // decided meanwhile is held, as for an owner answer.
      this.ownerAnsweredAt.set(threadKey, this.now());
      const at = new Date(this.now()).toISOString();
      const record = {
        threadKey, targetKey: threadKey, playbook: decision.playbook, route: decision.route, message: decision.message, kind: "nudge", by: "owner",
        reason: clampText(`owner: push now; ${decision.reason}`, 300), progressMark: decision.progressMark ?? null,
        messageHash: decision.messageHash ?? null, factsKey: decision.factsKey ?? null, facts: decision.facts ?? null
      };
      // A planned or proposed copy of the same nudge is this one, sent.
      const existing = this.store.actions(this.config.limits.maxActionsKept).find((action) => OPEN_ACTION.has(action.status) && action.threadKey === threadKey && action.playbook === decision.playbook);
      const delivery = await this.executor.deliver({ thread, message: decision.message, route: decision.route, playbook: decision.playbook, actionId: existing?.id ?? null, spentMs: Date.now() - startedAt, deadlineAt });
      if ((delivery.route ?? decision.route) === "computer-use") this.noteUiResult(thread, delivery);
      const id = existing?.id ?? delivery.actionId ?? null;
      const action = id
        ? this.store.updateAction(id, { ...record, status: delivery.status, detail: delivery.detail ?? null, at })
        : this.store.recordAction({ ...record, status: delivery.status, detail: delivery.detail ?? null, at });
      this.recordSend(record, delivery, at);
      // A card in the way comes back with the block, as for an owner message.
      const card = delivery.status === "sent" ? null : delivery.prompt ?? this.livePrompt(thread);
      return { delivery: { status: delivery.status, route: delivery.route ?? decision.route, detail: delivery.detail ?? null, ...(card ? { prompt: card } : {}) }, action };
    } finally { this.pushing.delete(threadKey); }
  }

  // The owner's Mute: no nudge or question for the thread until then
  // (policy's "muted by owner"); its open asks close on the next scan.
  muteThread(threadKey, { hours = MUTE_HOURS_DEFAULT } = {}) {
    const until = this.store.mute(threadKey, this.now() + hours * 60 * MIN);
    this.store.recordAction({ kind: "mute", playbook: "owner-mute", threadKey, status: "done", reason: `owner: mute for ${hours} h`, by: "owner" });
    this.emitFleet("thread-muted");
    return { until };
  }

  unmuteThread(threadKey) {
    const was = this.store.unmute(threadKey);
    if (was) this.store.recordAction({ kind: "unmute", playbook: "owner-mute", threadKey, status: "done", reason: "owner: unmute", by: "owner" });
    this.emitFleet("thread-unmuted");
    return { until: null };
  }

  applyOverride(question, answer) {
    const keys = question.threadKeys ?? (question.threadKey ? [question.threadKey] : []);
    for (const key of keys) {
      if (String(question.dedupeKey ?? "").startsWith("nudge-cap:")) {
        const cleanCapAnswer = String(answer ?? "").trim().toLowerCase();
        if (cleanCapAnswer === "resume") {
          this.store.resetAttempts(key);
          this.store.resetContinuationBudgets(key);
          this.goalContracts?.resetContinuations?.(key, { at: this.now() });
          this.store.recordAction({
            kind: "nudge-cap-reset",
            playbook: "owner-resume",
            threadKey: key,
            status: "done",
            by: "owner",
            reason: "owner resumed auto-nudges after 24h cap"
          });
        } else if (cleanCapAnswer === "mute 24h") {
          this.store.mute(key, this.now() + MUTE_MS);
        }
      }
      if (question.kind === "stuck" && answer === "keep going") {
        this.store.resetAttempts(key);
        // A goal continuation or precedent that hit its repeat cap may go
        // out again, in a new round that asks anew at its next cap.
        this.store.resetContinuationBudgets(key);
        this.goalContracts?.resetContinuations?.(key, { at: this.now() });
        // A held failover may create one continuation now.
        if (String(question.dedupeKey ?? "").startsWith("failover-blocked:")) this.store.setFailoverIntent(key, { status: "owner-approved" });
      }
      const answerStr = String(answer ?? "");
      const approvalNegatedPrefixRe = /\b(?:do\s+not|don['’]?t|never|not(?:\s+(?:yet|ready|able|going|willing))?(?:\s+to)?|cannot|can['’]?t|couldn['’]?t|won['’]?t|will\s+not|wouldn['’]?t|would\s+not|shouldn['’]?t|should\s+not|unable\s+to|refus(?:e|ing)\s+to|declin(?:e|ing)\s+to|without|hold(?:\s+off\s+on)?|wait(?:ing)?\s+(?:to|before|on|for)|defer(?:ring)?|delay(?:ing)?|postpon(?:e|ing)|block(?:ing)?|prevent(?:ing)?|stop(?:ping)?|skip(?:ping)?|avoid(?:ing)?|cancel(?:ling|ing)?|deny(?:ing)?|reject(?:ing)?|no)\b/i;
      const approvalNegatedSuffixRe = /\b(?:is\s+not|are\s+not|isn['’]?t|aren['’]?t|was\s+not|wasn['’]?t|not(?:\s+yet)?\s+(?:approved|authorized|permitted|allowed|ready|ok|okay|cleared|confirmed)|unapproved|unauthorized|denied|rejected|blocked|cancelled|canceled|aborted|deferred|postponed|held|on\s+hold|paused|stopped|skipped|vetoed|prohibited|forbidden|disallowed|(?:must|should|needs?\s+to)\s+wait)\b/i;
      const conditionalSubjectPrefixRe = /\b(?:only\s+)?(?:after|once|when|if|until|unless)\s+(?:i|you|owner)\s+(?:explicitly\s+)?$/i;
      const answerClauses = answerStr
        .split(/\r?\n|(?<=[.!?])\s+|;\s*|\s*,?\s+\b(?:but|however|although|while)\b\s*/i)
        .map((c) => c.trim())
        .filter(Boolean);
      const answerSentences = answerStr
        .split(/\r?\n|(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const clauseDeniesAction = (clause, actionRe) => {
        const m = actionRe.exec(clause);
        if (!m) return false;
        const before = clause.slice(0, m.index);
        const after = clause.slice(m.index + m[0].length);
        return approvalNegatedPrefixRe.test(before)
          || approvalNegatedSuffixRe.test(after)
          || APPROVAL_DEPENDENT_PREFIX_RE.test(before)
          || APPROVAL_DEPENDENT_SUFFIX_RE.test(after)
          || conditionalSubjectPrefixRe.test(before.trim());
      };
      const stagingAffirmative = answerClauses.some((clause) => /\bdeploy(?:ing|ment)?\b/i.test(clause) && /\bstaging\b/i.test(clause) && !clauseDeniesAction(clause, /\bdeploy(?:ing|ment)?\b/i));
      const sentenceWithholdsApproval = !stagingAffirmative && answerSentences.some((sentence) => {
        const m = /\b(?:deploy(?:ing|ment)?|ship(?:ping)?|promot(?:e|ing)|releas(?:e|ing)|prod(?:uction)?|approv(?:e|ed|ing|al))\b/i.exec(sentence);
        if (!m) return false;
        const before = sentence.slice(Math.max(0, m.index - 80), m.index);
        const after = sentence.slice(m.index + m[0].length, m.index + m[0].length + 120);
        return APPROVAL_DEPENDENT_PREFIX_RE.test(before)
          || APPROVAL_DEPENDENT_SUFFIX_RE.test(after)
          || conditionalSubjectPrefixRe.test(before.trim());
      });
      const hasAffirmativeClause = (targetRe) => answerClauses.some((clause) => {
        const m = targetRe.exec(clause);
        if (!m) return false;
        const before = clause.slice(0, m.index);
        const after = clause.slice(m.index + m[0].length);
        if (
          approvalNegatedPrefixRe.test(before)
          || approvalNegatedSuffixRe.test(after)
          || APPROVAL_DEPENDENT_PREFIX_RE.test(before)
          || APPROVAL_DEPENDENT_SUFFIX_RE.test(after)
          || conditionalSubjectPrefixRe.test(before.trim())
        ) {
          return false;
        }
        return !sentenceWithholdsApproval;
      });
      const deployDenied = sentenceWithholdsApproval || answerClauses.some((clause) => {
        if (stagingAffirmative && /\bprod(?:uction)?\b/i.test(clause) && !/\bstaging\b/i.test(clause)) return false;
        if (clauseDeniesAction(clause, /\b(?:deploy(?:ing|ment)?|ship(?:ping)?|promote|release|approv(?:e|ed|ing|al))\b/i)) return true;
        return /\bno\s+(?:deploy(?:ment)?|ship(?:ping)?|prod(?:uction)?\s+deploy(?:ment)?|approval)\b/i.test(clause);
      });
      const prodDeployDenied = deployDenied || answerClauses.some((clause) => {
        if (/\b(?:staging\s+only|only\s+(?:to\s+)?staging)\b/i.test(clause)) return true;
        return clauseDeniesAction(clause, /\bprod(?:uction)?\b/i);
      }) || (/\bprod(?:uction)?\b/i.test(answerStr) && !hasAffirmativeDeployAuthorization(answerStr, /\bprod(?:uction)?\b/i));
      const nonDeployContinueAffirmative = hasAffirmativeClause(/\b(?:resume|unblocked|keep\s+going|continue|retry|enable|submit|yes|go|approv(?:e|ed))\b/i);
      const explicitProdMention = /\bprod(?:uction)?\b/i.test(answerStr);
      const deployAuthorizedByText = hasAffirmativeDeployAuthorization(answerStr, /\bdeploy(?:ing|ment)?\b/i);
      const prodAuthorizedByText = hasAffirmativeDeployAuthorization(answerStr, /\bprod(?:uction)?\b/i);
      const deployAffirmative = !deployDenied && (stagingAffirmative || deployAuthorizedByText);
      const hardRefusal = (
        /\b(?:pause|stop|skip|later|no|dismiss|hold|keep\s+staged|cannot|can['’]?t|won['’]?t|unable\s+to|refus(?:e|ing)|declin(?:e|ing)|defer(?:ring)?|postpon(?:e|ing)|not\s+(?:yet|ready|approved|authorized)|unapproved|unauthorized|denied|rejected|vetoed)\b/i.test(answerStr)
        || sentenceWithholdsApproval
      ) && !stagingAffirmative;
      const questionGoalDigest = question.meta?.goalDigest ? String(question.meta.goalDigest) : null;
      const questionGoalUpdatedAt = question.meta?.goalUpdatedAt ? String(question.meta.goalUpdatedAt) : null;
      const staleGoalQuestion = this.isStaleGoalGateQuestion(question, key);
      if (
        (Boolean(question.meta?.goalContractId) || String(question.dedupeKey ?? "").startsWith("goal-gate:"))
        && !staleGoalQuestion
        && (deployAffirmative || nonDeployContinueAffirmative)
        && !hardRefusal
      ) {
        this.store.resetAttempts(key);
        this.store.resetContinuationBudgets(key);
        const authorizeDeploy = !deployDenied && (
          stagingAffirmative
          || deployAuthorizedByText
          || (question.meta?.ownerGate === "deploy_approval" && nonDeployContinueAffirmative && (!explicitProdMention || prodAuthorizedByText))
        );
        const questionTargetsProd = question.meta?.ownerGate === "deploy_approval"
          && (question.meta?.requiresProdDeploy === true || question.meta?.requiresProdDeploy === "true" || /\bprod(?:uction)?\b/i.test(`${question.body ?? ""} ${question.headline ?? ""}`));
        const answerRestrictsToStaging = /\bstaging\b/i.test(answerStr) && !/\bprod(?:uction)?\b/i.test(answerStr);
        const authorizeProdDeploy = authorizeDeploy
          && !prodDeployDenied
          && !answerRestrictsToStaging
          && (
            prodAuthorizedByText
            || (!explicitProdMention && questionTargetsProd && nonDeployContinueAffirmative)
          );
        this.goalContracts?.resetContinuations?.(key, {
          authorizeDeploy,
          authorizeProdDeploy,
          unblockText: answerStr,
          questionText: String(question.body ?? ""),
          blockedMilestoneId: question.meta?.blockedMilestoneId ?? null,
          expectedGoalDigest: questionGoalDigest,
          expectedGoalUpdatedAt: questionGoalUpdatedAt,
          at: this.now()
        });
      }
      // Any answer to a held failover closes its round: the next hold (an
      // approved create that also went unconfirmed, a hold after a mute)
      // is a new question, not the answered one.
      if (String(question.dedupeKey ?? "").startsWith("failover-blocked:")) this.store.bumpFailoverHoldRound(key);
      if (question.kind === "deliver") this.store.ackUndelivered(key);
      if ((question.kind === "stuck" && answer === "stop") || (question.kind === "open" && answer === "skip")) {
        this.store.mute(key, this.now() + MUTE_MS);
      }
    }
  }

  async sendProposed(actionId, { deadlineAt = null } = {}) {
    if (this.mode !== "propose") return null;
    const action = this.store.action(actionId);
    if (!action || action.status !== "proposed") return null;
    const thread = this.lastThreads.get(action.targetKey);
    if (!thread) {
      const updated = this.store.updateAction(actionId, { status: "blocked", detail: "thread not seen in the last scan" });
      return { action: updated, delivery: { status: "blocked", route: action.route, detail: updated?.detail ?? null } };
    }
    // The thread moved on since this was proposed (a deferred thread's
    // proposal outlives the scan that made it): its message is stale.
    const facts = this.lastThreadFacts?.get(action.threadKey);
    const movedOn = action.threadFacts && facts && facts !== action.threadFacts ? "the thread moved on since the proposal" : null;
    // The owner muted it or it left supervision since: nothing goes in.
    const excluded = this.lastThreads.get(action.threadKey)?.excluded ?? null;
    const unjudged = action.requiresJudge && !action.judged ? "not judged yet" : null;
    const held = this.store.mutedUntil(action.threadKey) || this.store.mutedUntil(action.targetKey) ? "muted by owner"
      : excluded ? `thread ${excluded}` : unjudged;
    const settled = held ?? movedOn ?? (action.kind === "nudge" ? await this.prSettledBeforeSend(thread, this.lastPrs.get(action.threadKey) ?? null, action) : null);
    if (settled) {
      const updated = this.store.updateAction(actionId, { status: "stale", detail: `not sent: ${settled}` });
      return { action: updated, delivery: { status: "blocked", route: action.route, detail: updated?.detail ?? null } };
    }
    const sentAt = new Date(this.now()).toISOString();
    const delivery = await this.executor.deliver({ thread, message: action.message, route: action.route, playbook: action.playbook, actionId, deadlineAt });
    if ((delivery.route ?? action.route) === "computer-use") this.noteUiResult(thread, delivery);
    this.recordSend(action, delivery, sentAt);
    return { action: this.store.action(actionId), delivery };
  }

  // sentAt: when the send started. A reply can land before delivery returns.
  recordSend(action, delivery, sentAt = null) {
    const at = new Date(this.now()).toISOString();
    const incident = incidentKey(action);
    if (incident && ESCALATION_STATUSES.has(delivery.status)) this.store.recordEscalation(incident, at);
    if (String(action.threadKey ?? "").startsWith("infra:")) return;
    // An escalation went to the manager, not this thread: history only, so it
    // spends neither the thread's nudge budget nor its cooldown.
    const status = action.kind === "escalate-manager" && delivery.status === "sent" ? "escalated" : delivery.status;
    const thread = this.lastThreads.get(action.threadKey);
    const existingUndelivered = this.store.ledgerFor(action.threadKey)?.undelivered;
    const isUnconfirmedHold = existingUndelivered?.unconfirmedHold === true
      || UNCONFIRMED_DELIVERY_HOLD_RE.test(String(delivery.detail ?? ""))
      || UNCONFIRMED_DELIVERY_HOLD_RE.test(String(existingUndelivered?.reason ?? ""));
    const latestTurnMs = thread ? Math.max(
      Date.parse(thread.lastAgentAt ?? "") || 0,
      Date.parse(thread.lastAgentFullAt ?? "") || 0,
      Date.parse(thread.lastUserAt ?? "") || 0
    ) : 0;
    const threadActivityAt = thread
      ? (isUnconfirmedHold && thread.kind === "paseo"
        ? (latestTurnMs > 0 ? new Date(latestTurnMs).toISOString() : null)
        : (thread.lastAgentAt && Date.parse(thread.lastAgentAt) > Date.parse(thread.lastActivityAt ?? "") ? thread.lastAgentAt : thread.lastActivityAt))
      : null;
    // The route that actually ran: a presence-blocked app send may have gone
    // by a background route instead.
    // The policy's hash and facts, so the next decision can tell a repeat.
    const said = { sentAt, messageHash: action.messageHash ?? null, factsKey: action.factsKey ?? null, facts: action.facts ?? null };
    const recorded = this.store.recordNudge(action.threadKey, { at, playbook: action.playbook, route: delivery.route ?? action.route, status, detail: delivery.detail ?? null, threadActivityAt, ...certaintyOf(delivery), ...said }, action.progressMark);
    // A repeat-capped message (goal continuation, precedent) counts every
    // send that reached Paseo, confirmed or not: an unconfirmed one may
    // still have arrived, so it is never a free retry.
    if (action.budget?.key && (status === "sent" || dispatchedUnconfirmed(delivery))) this.store.noteContinuationSent(action.budget.key, action.budget);
    // A counted nudge whose background child never reached the agent gives
    // back that one attempt, and its entry (with its message hash) is failed.
    // Owner answers and escalations counted none.
    if (status === "sent" && delivery.done) {
      const entry = recorded?.nudges.at(-1) ?? null;
      const sent = entry ? { at: entry.at, messageHash: entry.messageHash } : null;
      const budget = action.budget?.key ? action.budget : null;
      delivery.done.then((reached) => {
        if (reached) return;
        this.store.undoAttempt(action.threadKey, sent);
        // Confirmed never delivered: not a repeat of the continuation.
        if (budget) this.store.refundContinuationSend(budget.key, budget.evidenceKey);
      }).catch(() => { /* best-effort */ });
    }
  }

  _isWorkbenchConnected() {
    if (this.config.workbench?.enabled === false) return false;
    const wb = this.runtime?.workbench ?? null;
    if (!wb?.configured) return false;
    if (typeof wb.status === "function") {
      const st = wb.status();
      if (!st?.configured || !st?.connected || st?.expired) return false;
    }
    return true;
  }

  noteSourceHealth({ paseoOnly, storageOn, sourceErrors, unknownPrefixes = [], offlineHosts = null, readHosts = null, probes = {}, at }) {
    const health = this.sourceHealth;
    const asked = [
      ...(paseoOnly ? [] : ["codex", "claude", "conductor", "antigravity"]),
      ...(this.config.paseo?.enabled ? ["paseo"] : []),
      ...(this._isWorkbenchConnected() ? ["workbench"] : []),
      // As the scan reads them: codex-lb whenever not Paseo-only; BuildBot3
      // unless it is skipped as well.
      ...(paseoOnly || this.skip.bb3 ? [] : ["bb3"]),
      ...(paseoOnly ? [] : ["lb"]),
      ...(storageOn ? ["storage"] : [])
    ];
    // The infra probes catch their own failures and return them: a BB3
    // probe that did not answer, or a codex-lb that could not be reached,
    // is a failed read (its last good check stands). An HTTP status
    // codex-lb did return is an observed state, so the source is live.
    // "Not configured" leaves the list.
    const probeFailure = (source) => {
      const probe = probes?.[source];
      if (!probe) return null;
      if (source === "bb3") return probe.reachable === true ? null : (probe.error ?? "BuildBot3 probe did not answer");
      if (source === "lb") return /^(?:unreachable:|timed out)/.test(String(probe.detail ?? "")) ? probe.detail : null;
      return null;
    };
    // Storage reads the data volume and the SD card; a mounted SD it could
    // not read keeps its last reading, so storage is not live.
    const storageFailure = () => (this._storage?.sdUnknown ? "SD card could not be read; its last reading stands" : null);
    const notConfigured = (source) => (source === "bb3" && probes?.bb3?.error === "not configured")
      || (source === "lb" && probes?.lb?.healthy === null && probes?.lb?.detail === "not configured");
    for (const source of asked) {
      if (notConfigured(source)) { health.forget(source); continue; }
      const failed = sourceErrors[source] ?? probeFailure(source) ?? (source === "storage" ? storageFailure() : null);
      if (failed) health.error(source, { detail: failed, nextRetryAt: new Date(at + this.scanIntervalMs).toISOString(), at });
      else health.ok(source, { at });
    }
    // A source this configuration no longer reads (storage off, Paseo-only,
    // GitHub skipped, Paseo off) leaves the list: a deliberate change is
    // not a stale source.
    const scanned = new Set(asked);
    for (const key of health.keys()) {
      const scanSource = ["codex", "claude", "conductor", "antigravity", "paseo", "workbench", "bb3", "lb", "storage"].includes(key);
      if ((scanSource && !scanned.has(key)) || (key === "github" && this.skip.github)
          || (key.startsWith("paseo-host:") && !this.config.paseo?.enabled)) health.forget(key);
    }
    // A Paseo host the scan could not reach: offline, its chats kept as last read.
    const offline = new Map();
    for (const prefix of unknownPrefixes) {
      const id = String(prefix).replace(/^paseo:/, "").replace(/\.$/, "");
      if (id) offline.set(id, null);
    }
    for (const host of Array.isArray(offlineHosts) ? offlineHosts : []) if (host?.serverId && offline.has(host.serverId)) offline.set(host.serverId, host);
    for (const [id, host] of offline) {
      const name = host?.label && host.label !== id ? `${host.label} (${id})` : id;
      health.offline(`paseo-host:${id}`, { detail: `${name}: ${host?.status ? `host status ${host.status}` : "not reachable from this computer"}`, nextRetryAt: new Date(at + this.scanIntervalMs).toISOString(), at });
    }
    // A host this scan read keeps its last good check, so once it goes
    // offline its row says how old its chats are. A host neither read nor
    // offline is no longer configured and leaves the list. The Paseo source
    // itself failing says nothing about one host.
    if (!sourceErrors.paseo) {
      const read = Array.isArray(readHosts) ? readHosts : [];
      for (const host of read) {
        if (!host?.serverId || offline.has(host.serverId)) continue;
        health.ok(`paseo-host:${host.serverId}`, { at, detail: host.label && host.label !== host.serverId ? `${host.label} (${host.serverId})` : host.serverId });
      }
      const known = new Set([...offline.keys(), ...read.map((host) => host?.serverId).filter(Boolean)].map((id) => `paseo-host:${id}`));
      for (const key of health.keys()) if (key.startsWith("paseo-host:") && !known.has(key)) health.forget(key);
    }
    this.noteModelHealth();
  }

  maybeRefreshWordOfModel(now = this.now()) {
    if (this.deps?.skipWordOfModelRefresh === true) return false;
    const hasExplicitFetch = typeof this.deps?.wordOfModelFetch === "function";
    const isTestEnv = process.env.NODE_ENV === "test"
      || Boolean(process.env.NODE_TEST_CONTEXT)
      || process.execArgv.includes("--test");
    if (isTestEnv && !hasExplicitFetch) return false;

    const prefs = this.store?.preferences?.() ?? null;
    if (prefs?.wordOfModelEnabled === false) return false;

    const env = this.deps?.env ?? process.env;
    const rawEnv = String(env?.OPENAGI_WORD_OF_MODEL ?? "").trim().toLowerCase();
    if (["0", "false", "off", "no"].includes(rawEnv)) return false;

    if (this._wordOfModelRefreshing) return false;
    if (this._wordOfModelRefreshAt > 0 && (now - this._wordOfModelRefreshAt) < WORD_OF_MODEL_CACHE_TTL_MS) {
      return false;
    }

    this._wordOfModelRefreshAt = now;
    const fetchImpl = this.deps?.wordOfModelFetch ?? this.deps?.fetchImpl ?? globalThis.fetch;
    const promise = Promise.resolve()
      .then(() => refreshWordOfModelCache({
        dataDir: this.dataDir,
        env,
        fetchImpl,
        now
      }))
      .catch(() => null)
      .finally(() => {
        if (this._wordOfModelRefreshing === promise) {
          this._wordOfModelRefreshing = null;
        }
      });
    this._wordOfModelRefreshing = promise;
    return true;
  }

  async _tick(reason, { deferUi = false } = {}) {
    const started = this.now();
    this.tickCount += 1;
    try { this.maybeRefreshWordOfModel(started); } catch { /* never breaks a tick */ }
    // The owner asked for this scan ("Scan now", the chat): recheck every
    // open question, not only the new, changed or due ones.
    this.forceReview = reason === "owner-scan" || reason === "chat";
    // The same scans probe every open PR now (cheap) instead of waiting for
    // its next GitHub check; changed ones get a full read.
    this.forcePrProbe = reason === "owner-scan" || reason === "chat";
    const mode = this.mode;
    const run = this.deps.run ?? runCommand;
    const d = this.deps;
    if (!this.forceMode) await this.selfFixHub.sync().catch(() => {});
    // Sends that keep failing and delivered nothing: the Supervisor resumes
    // them itself after a backoff instead of waiting on the owner. Also sweep
    // stale pending failoverIntents older than 15 minutes so stuck claims never wedge a thread.
    try {
      this.store.sweepStaleFailoverIntents?.(started, 15 * MIN);
    } catch { /* best-effort */ }
    try {
      for (const key of this.store.retryUndelivered(started)) {
        this.store.recordAction({ kind: "nudge", playbook: "delivery-retry", threadKey: key, status: "done", reason: "sends failed without delivering; the Supervisor resumes them after a backoff" });
      }
    } catch { /* best-effort */ }
    const config = { ...this.config, mode, selfSessionIds: [...this.config.selfSessionIds, ...this.store.selfSessions()] };
    const sourceErrors = {};
    const previous = this.store.snapshot;
    let usageBefore = null;
    try { usageBefore = this.usage.counters(); } catch { /* metering is optional */ }
    try { this.loadLastPrReads(); } catch { /* an empty cache only costs one review */ }
    const guard = (name, fn, fallback) => withTimeout(Promise.resolve().then(fn), SOURCE_TIMEOUT_MS, name)
      .catch((error) => {
        sourceErrors[name] = clampText(error?.message ?? String(error), 200);
        this.noteSourceError(name, error, "scan");
        return fallback;
      });

    const paseoOnly = config.paseo?.enabled && config.paseo.only;
    let peers = new Map();
    try { if (!paseoOnly) peers = (d.readLivePeers ?? claude.readLivePeers)(config) ?? new Map(); } catch (error) { sourceErrors.peers = clampText(error?.message, 200); }

    // The Codex keys whose open card this tick's scan settled (see act).
    const cardScanned = new Set();
    const storageOn = Boolean(this.config.storage?.enabled);
    const [codexThreads, claudeThreads, conductorThreads, antigravityThreads, paseoThreads, workbenchThreads, lbErrors, localVerify, bb3, lb] = await Promise.all([
      paseoOnly ? [] : guard("codex", () => (d.listCodexThreads ?? codex.listCodexThreads)(config, { now: started, run, cardScanned }), []),
      paseoOnly ? [] : guard("claude", () => (d.listClaudeThreads ?? claude.listClaudeThreads)(config, { now: started, peers }), []),
      paseoOnly ? [] : guard("conductor", () => (d.listConductorThreads ?? conductor.listConductorThreads)(config, { now: started, peers }), []),
      paseoOnly ? [] : guard("antigravity", () => (d.listAntigravityThreads ?? antigravity.listAntigravityThreads)(config, { now: started, run, fetchImpl: d.fetchImpl }), []),
      guard("paseo", () => (d.listPaseoThreads ?? (this.paseoSource ??= createPaseoSource({ factory: d.paseoFactory })))(config), []),
      guard("workbench", () => (d.listWorkbenchThreads ?? listWorkbenchThreads)(config, { client: this.runtime?.workbench ?? null, now: started }), []),
      paseoOnly ? [] : guard("lbErrors", () => (d.readCodexLbErrors ?? codex.readCodexLbErrors)(config, { now: started }), []),
      paseoOnly ? [] : guard("processes", () => (d.findLocalHeavyVerification ?? processes.findLocalHeavyVerification)(config, { run }), []),
      paseoOnly || this.skip.bb3 ? null : guard("bb3", () => (d.probeBuildBot3 ?? buildbot3.probeBuildBot3)(config, { run, now: started, previous: previous?.infra?.bb3 ?? null }), null),
      paseoOnly ? null : guard("lb", () => (d.checkLb ?? buildbot3.checkLb)(config, { fetchImpl: d.fetchImpl, now: started }), null),
      // Free space only (statfs); a failed read keeps the last one.
      storageOn ? guard("storage", () => this.storage.refreshVolumes(), null) : null
    ]);

    // Conductor-hosted Codex threads learn which Conductor session shows them.
    const unknownPrefixes = Array.isArray(paseoThreads?.unknownThreadPrefixes) ? paseoThreads.unknownThreadPrefixes : [];
    const isUnknownPrefixKey = (key) => unknownPrefixes.some((prefix) => String(key ?? "").startsWith(prefix));
    // Each source's freshness, on its own: one that failed or paused never
    // holds the others back (freshness.js).
    try { this.noteSourceHealth({ paseoOnly, storageOn, sourceErrors, unknownPrefixes, offlineHosts: paseoThreads?.offlineHosts ?? null, readHosts: paseoThreads?.readHosts ?? null, probes: { bb3, lb }, at: started }); } catch { /* never breaks a scan */ }
    // Transfer-aware deduplication: suppress any Paseo thread already promoted
    // to native OpenAGI `direct_owned` execution BEFORE classification/nudging,
    // and inject native `coding:*` threads as first-class Fleet citizens.
    const codingStore = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.() ?? null;
    const transferredRefs = getTransferredPaseoRefs(codingStore);
    this.lastTransferredRefs = transferredRefs;
    const rawPaseoList = Array.isArray(paseoThreads) ? paseoThreads : [];
    let suppressedPaseoCount = 0;
    const activePaseoThreads = rawPaseoList.filter((t) => {
      const hasLivePaseoAsk = Boolean(
        t?.meta?.pendingCard?.items?.length
        || t?.meta?.pendingPermission
        || t?.meta?.blockedOnOwner
      );
      if (isPaseoThreadTransferred(t, transferredRefs) && !hasLivePaseoAsk) {
        suppressedPaseoCount += 1;
        return false;
      }
      return true;
    });
    this.lastSuppressedPaseoCount = suppressedPaseoCount;
    const directRunner = this.runtime?.codingDirectRunner ?? this.runtime?.getCodingDirectRunner?.() ?? null;
    const activeTurnChatIds = new Set(directRunner?.status?.()?.activeTurnChatIds ?? []);
    const codingThreads = listCodingFleetThreads(codingStore, { activeTurnChatIds });
    const threads = linkUiHosts(mergeThreads({
      codex: codexThreads ?? [],
      claude: claudeThreads ?? [],
      conductor: conductorThreads ?? [],
      antigravity: antigravityThreads ?? [],
      paseo: activePaseoThreads,
      workbench: workbenchThreads ?? [],
      coding: codingThreads
    }));
    // Keep a full discovered-session inventory (including older sleeping Paseo
    // sessions outside the 7-day active window) so lifecycle auditing accounts
    // for every unarchived session with zero purgatory.
    const nextDiscovered = new Map();
    for (const t of threads) {
      if (t?.key && t.excluded !== "paseo-migrated") nextDiscovered.set(t.key, t);
    }
    for (const [k, prev] of this.allDiscoveredThreads) {
      if (!nextDiscovered.has(k) && isUnknownPrefixKey(k)) nextDiscovered.set(k, prev);
    }
    this.allDiscoveredThreads = nextDiscovered;
    const threadFacts = new Map(threads.map((thread) => [thread.key, discoveredFacts(thread)]));
    if (config.paseo?.enabled && config.paseo.only) for (const t of threads) if (t.kind !== "paseo" && t.kind !== "workbench" && t.kind !== "coding") t.excluded = "paseo-migrated";
    // With migration discovery unavailable, legacy identities are not safe to resume.
    if (config.paseo?.enabled && sourceErrors.paseo) {
      for (const thread of threads) if (thread.kind !== "paseo" && thread.kind !== "workbench" && thread.kind !== "coding") thread.excluded = "paseo-discovery-unavailable";
    }
    const ownPaths = this.store.fixes().map((fix) => fix.worktree).filter(Boolean);
    for (const thread of threads) {
      if (isSelfThread(thread, config) || thread.branch?.startsWith("selffix/")
          || ownPaths.some((cwd) => thread.cwd === cwd || thread.cwd?.startsWith(cwd + path.sep))
          || thread.cwd?.startsWith(path.join(this.config.paths.home ?? os.homedir(), "Dev/openagi-fixes") + path.sep)) thread.excluded = "self";
      // Watched like any chat, never messaged by the supervisor (policy).
      else if (isWatchOnlyThread(thread, config)) thread.watchOnly = true;
    }
    // Auto-link unassigned explicit ActiveWork goals to matching live coding sessions
    // so `resume_owner` goals do not sit stranded with `owner.threadKey: null`.
    try { this.activeWork.autoBindUnassignedGoals(threads); } catch { /* best-effort */ }
    for (const t of threads) {
      if (t.watchOnly || t.excluded === "self") continue;
      for (const event of t.ownerDirectiveTurns ?? []) {
        this.captureOwnerDirectiveTurn({ ...event, threadKey: t.key, thread: t });
      }
    }
    const manager = paseoOnly ? null : (d.findManagerSession ?? conductor.findManagerSession)(config, threads) ?? null;
    const hasCard = (thread) => thread.meta?.pendingCard?.items?.length > 0;
    const ranked = threads
      .filter((thread) => !thread.excluded)
      .sort((a, b) => String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? "")));
    // An older thread past the cap still has its open card asked: the Codex
    // source kept it for that card alone.
    const selected = this.selectScanScope(ranked, threads, sourceErrors, unknownPrefixes);
    const selectedKeys = new Set(selected.map((thread) => thread.key));
    const inScope = [...selected, ...ranked.filter((thread) => !selectedKeys.has(thread.key) && hasCard(thread))];
    // Every thread this scan reads counts as scanned, card overflow too, so
    // a carded thread never also wins a quiet thread's rotation slot.
    for (const thread of inScope) this.scopeReadAt.set(thread.key, this.tickCount);
    // Eligible threads this capped scan did not read: their conditions were
    // not reassessed, so nothing they hold (a group seat, a proposal, a
    // remembered outage, a blocked-UI clock) is cleared on their account.
    const scopeKeys = new Set(inScope.map((thread) => thread.key));
    const deferred = new Set(ranked.filter((thread) => !scopeKeys.has(thread.key)).map((thread) => thread.key));
    // An automation or no-repo thread's open question card still needs the
    // owner. It is decided (asked) with the rest, but never read for git or
    // PRs, and classify gives it nothing to nudge.
    const carded = threads.filter((thread) => CARD_EXCLUSIONS.has(thread.excluded) && hasCard(thread));

    const localGit = await this.readGit(inScope, config, run, sourceErrors);
    resolveCreatedPrs(inScope);
    await this.refreshRepoOpenPrs(inScope, config, run);
    await this.resolvePrRefs(inScope, localGit, config, run, sourceErrors, ranked);
    await this.preferOpenPrs(inScope, config, run);
    const unreadPrs = new Set();
    // An open question's PR and any ActiveWork PR are read too, even once
    // their thread moved to another PR or left the scan: a merge settles them.
    const threadsByKeyNow = new Map(inScope.map((t) => [t.key, t]));
    const questionPrs = this.store.openQuestions().flatMap((question) => {
      const t = question.threadKey ? (threadsByKeyNow.get(question.threadKey) ?? this.knownThreads.get(question.threadKey) ?? null) : null;
      const inferred = this.inferQuestionPrRef(question, t);
      return [inferred, question.prRef].filter(Boolean);
    });
    const contractPrs = inScope
      .map((t) => this.goalContracts?.get?.(t.key))
      .filter((c) => c && c.prRef && c.status !== "verified_done" && c.status !== "abandoned")
      .map((c) => c.prRef);
    const repoDiscoveredPrs = [...this.repoOpenPrs.keys()].slice(0, 40);
    const askedPrs = [
      ...questionPrs,
      ...(this.activeWork.getActiveWork({ limit: 60 })?.items ?? []).map((item) => item?.prRef),
      ...contractPrs,
      ...repoDiscoveredPrs
    ];
    // An open question waits on its PR: probed every poll, not every idle one.
    const prs = this.withSettledPrs(await this.fetchPrs(inScope, config, run, sourceErrors, unreadPrs, askedPrs, { waiting: new Set(questionPrs) }), unreadPrs);
    for (const [ref, pr] of prs) {
      if (ref && pr && !unreadPrs.has(ref)) {
        setBounded(this.lastPrReads, ref, pr);
        if (pr.state === "MERGED") this.mergedPrs.add(ref);
      }
    }
    // Never leave a stale MERGED/CLOSED workspace-branch PR attached to an
    // unrelated Paseo thread that never created or mentioned that PR (e.g.,
    // multiple chats sharing one checkout whose branch merged weeks ago).
    for (const thread of inScope) {
      if (thread.kind !== "paseo") continue;
      const bRef = thread.branchPrRef;
      if (!bRef) continue;
      if (thread.createdPrRefs?.includes(bRef)) continue;
      const pr = prs.get(bRef) ?? this.lastPrReads.get(bRef) ?? null;
      if (!pr || !["MERGED", "CLOSED"].includes(pr.state)) continue;
      const parsed = parsePrRef(bRef);
      if (!parsed) continue;
      const hay = `${thread.title ?? ""} ${thread.lastAgentText ?? ""} ${thread.lastUserText ?? ""}`;
      if (new RegExp(`#${parsed.number}\\b`).test(hay)) continue;
      thread.branchPrRef = null;
      thread.prRefs = (thread.prRefs ?? []).filter((r) => r !== bRef);
      if (!thread.prRefs.length) thread.prLookedUp = true;
    }
    // An open merge card for a PR the ledger has as MERGED is settled, time
    // known or not (an "already merged" answer may carry none): a merge
    // question about a merged PR asks nothing.
    try { this.settleMergedMergeCards(); } catch { /* never breaks a scan */ }
    this.persistLastPrReads();
    this.unreadPrRefs = new Set(unreadPrs);

    const infra = {
      bb3: bb3 ?? { ...emptyBb3(), error: paseoOnly || this.skip.bb3 ? "skipped" : (sourceErrors.bb3 ?? null) },
      lb: { healthy: lb?.healthy ?? null, detail: lb?.detail ?? null, watchLine: lb?.watchLine ?? null, recentErrors: lbErrors ?? [], errorsUnknown: paseoOnly || Boolean(sourceErrors.lbErrors) },
      localVerify: (localVerify ?? []).map((row) => ({ ...row, threadKey: processes.matchThreadByCwd(row.cwd, inScope) }))
    };

    const playbooks = this.playbooks();
    const store = this.store;
    const mutedKeys = store.mutedKeys();
    // Computer-use readiness, once per tick; the driver re-checks at each send.
    const delivery = await this.probeDelivery();
    if (!deferUi && this.mode === "auto" && delivery.ready === true && config.autoApprove?.includes("codex")) {
      try { await this.approveCodexCards(inScope, threads, started); } catch { /* best-effort: cards left are asked about below */ }
    }
    // One thread waiting on a permission card whose buttons are not known
    // yet gets one screen read per tick, so its question offers them.
    // Never in Observe (it drives nothing); in Propose only a thread already
    // on screen is read (no deep link moves the app). A read that found no
    // card is not repeated until the thread moves, then with backoff.
    if (!deferUi && this.mode !== "observe" && delivery.ready === true && typeof this.uiDriver?.inspect === "function") {
      const waiting = inScope.find((thread) => thread.meta?.blockedOnOwner === true && !mutedKeys.has(thread.key) && uiTargetFor(thread)
        && !this.livePrompt(thread) && !this.cardlessReadFresh(thread, started));
      if (waiting) {
        try { await this.screenThread(waiting.key, { thread: waiting, threads, navigate: this.mode === "auto" }); } catch { /* a read is best-effort */ }
        if (this.livePrompt(waiting)) this.cardlessReads.delete(waiting.key);
        else {
          const last = this.cardlessReads.get(waiting.key);
          const mark = activityMark(waiting);
          this.cardlessReads.set(waiting.key, { mark, at: started, count: last?.mark === mark ? last.count + 1 : 1 });
        }
      }
    }
    // A card seen on screen: the thread waits on the owner, and its buttons
    // become the question's options (policy agentAskIntent).
    for (const thread of inScope) {
      const card = this.livePrompt(thread);
      if (card) thread.meta = { ...thread.meta, blockedOnOwner: true, prompt: card };
    }
    const items = [];
    for (const thread of [...inScope, ...carded]) {
      const pr = prs.get(thread.prRefs?.[0]) ?? null;
      // No result for a worktree means git timed out or threw: unknown, not clean.
      // An excluded thread (only asked about its card) was never read.
      const git = localGit.get(thread.cwd) ?? (thread.cwd && !thread.excluded ? { unreadable: true } : null);
      const gitUnreadable = Boolean(git?.unreadable);
      // A linked PR GitHub could not answer (gh failed or timed out) is unknown, not gone.
      const prUnreadable = !pr && unreadPrs.has(thread.prRefs?.[0]);
      let classified;
      try {
        classified = classifyThread(thread, { pr, localGit: git, infra, now: started, config });
      } catch (error) {
        classified = { state: "idle-no-pr", reason: `classify failed: ${clampText(error?.message, 80)}`, blockers: [], readiness: null };
      }
      let decision;
      if (mutedKeys.has(thread.key)) {
        decision = { threadKey: thread.key, state: classified.state, action: "none", playbook: null, message: null, reason: "muted by owner", blockers: [], question: null, route: null, notBefore: store.mutedUntil(thread.key), targetKey: thread.key, progressMark: null };
      } else {
        decision = decideThread(classified, thread, { ledger: store.ledgerFor(thread.key), escalationLedger: store, mutedKeys, playbooks, config, now: started, pr, mode, infra, manager, delivery, contextualIdleReview: this.nudgeJudge?.enabled === true || (this.decisionsGate?.enabled === true && mode !== "observe") });
      }
      items.push({ thread, classified, pr, ledger: store.ledgerFor(thread.key), decision, gitUnreadable, prUnreadable });
    }
    const byItem = new Map(items.map(({ thread }) => [thread.key, thread]));
    const blockedKeys = { bb3: this.rememberedBlocked("bb3", byItem), lb: this.rememberedBlocked("lb", byItem) };
    const infraDecisions = decideInfra(infra, { ledger: store, playbooks, config, now: started, threads: items, manager, mode, blockedKeys, mutedKeys, delivery });
    // Automatic nudges are read by the judge before they go out (Auto only),
    // an infra recovery's resume too. It replaces its thread's own nudge
    // (dedupeDecisions keeps it first anyway); beside an ask or a wait it is
    // read as a decision of its own.
    const itemOf = new Map(items.map((item) => [item.thread.key, item]));
    const recoveries = [];
    const replaced = new Set();
    for (const [index, decision] of infraDecisions.entries()) {
      const item = decision.action === "nudge" ? itemOf.get(decision.threadKey) : null;
      if (!item) continue;
      const own = item.decision.action === "nudge" && !replaced.has(item);
      if (own) { item.decision = decision; replaced.add(item); }
      recoveries.push({ index, item: own ? item : { ...item, decision }, extra: !own });
    }
    if (mode === "auto") {
      try {
        await this.attachCompletedWorkflowRunNudges(items, { config, run, started, mutedKeys });
      } catch { /* best-effort workflow run completion check never blocks tick */ }
    }
    await this.judgeNudges([...items, ...recoveries.filter(({ extra }) => extra).map(({ item }) => item)], { started });
    for (const { index, item } of recoveries) infraDecisions[index] = item.decision;
    // How long a nudge has waited on computer use, for telling the owner.
    // The live mode: the owner may have left Auto while this tick scanned.
    const queuedWaits = this.store.queuedAnswers().map((question) => ({ threadKey: question.threadKey, uiBlocked: true }));
    this.trackUiBlocked([...items.map((item) => item.decision), ...infraDecisions, ...queuedWaits], { mode: this.mode, delivery, threads, sourceErrors, started, config, deferred });
    const paused = pausedDeliveryDecision(delivery, this.uiBlockedSince, started);
    if (paused) infraDecisions.push(paused);
    infraDecisions.push(...this.unreadableDecisions(started, threads));
    // Asked again every tick from the stored plans, so they stay open.
    if (storageOn) infraDecisions.push(...this.storage.decisions());
    const health = infraHealth(infra, { config, now: started });
    if (bb3) store.setInfraDown("bb3", health.bb3.down);
    if (lb) store.setInfraDown("lb", health.lb.down);

    // A muted thread keeps only its "muted by owner" line: nothing that
    // infra recovery or any other path decided for it may send or ask.
    const decisions = dedupeDecisions([...infraDecisions, ...items.map((item) => item.decision)])
      .filter((decision) => !mutedKeys.has(decision.threadKey) || decision.action === "none");
    const byKey = new Map(threads.map((thread) => [thread.key, thread]));
    if (manager) byKey.set(manager.key, manager);
    const mergedLastThreads = new Map(byKey);
    for (const [key, prev] of this.lastThreads) {
      if (prev?.kind && (sourceErrors[prev.kind] || isUnknownPrefixKey(key)) && !mergedLastThreads.has(key)) mergedLastThreads.set(key, prev);
    }
    this.lastThreads = mergedLastThreads;
    for (const [key, thread] of mergedLastThreads) setBounded(this.knownThreads, key, thread);
    this.lastThreadFacts = threadFacts;
    // Each thread's PR as this scan read it, for a proposal sent later.
    // A deferred thread keeps the last read, for its proposal still open.
    const nextPrs = new Map([
      ...[...this.lastPrs].filter(([key]) => deferred.has(key) || isUnknownPrefixKey(key) || (this.lastThreads.get(key)?.kind && sourceErrors[this.lastThreads.get(key).kind])),
      ...items.filter((item) => item.pr).map((item) => [item.thread.key, item.pr])
    ]);
    for (const [ref, pr] of prs) if (ref && pr) nextPrs.set(ref, pr);
    this.lastPrs = nextPrs;
    const decisionFor = effectiveDecisions(decisions);
    this.lastItems = new Map(items.map((item) => {
      const current = decisionFor.get(item.thread.key);
      const pushPreview = current?.action === "nudge" ? current : decideThread(item.classified, item.thread, {
        ledger: store.ledgerFor(item.thread.key), escalationLedger: store, playbooks: this.playbooks(), config,
        now: started, pr: item.pr, mode: mode === "auto" ? "auto" : "propose", infra, manager, delivery, ownerPush: true
      });
      return [item.thread.key, { classified: item.classified, pr: item.pr, pushPreview }];
    }));
    this.lastInfra = infra;
    this.lastManager = manager;

    // A thread source that failed this tick is unknown, not empty: its
    // actions and questions wait for a tick that can see it.
    const unknownKinds = new Set(THREAD_KINDS.filter((kind) => sourceErrors[kind]));
    if (config.paseo?.enabled && sourceErrors.paseo) for (const kind of THREAD_KINDS) unknownKinds.add(kind);
    // A source that returned a full page may have evicted older live threads,
    // so a missing thread of that kind is not proof it is gone.
    const cappedKinds = new Set(THREAD_KINDS.filter((kind) => threads.filter((thread) => thread.kind === kind && (kind !== "antigravity" || !thread.excluded)).length >= config.limits.maxThreads));
    // A failed disk read, or an SD card mounted but unreadable, is unknown.
    const storageUnknown = storageOn && (Boolean(sourceErrors.storage) || this.storage.sdUnknown);
    // Deliver any queued owner Paseo messages as soon as their target sessions
    // are idle, before autonomous nudges run.
    try { await this.drainQueuedOwnerMessages({ byKey, started, unknownPrefixes }); } catch { /* never break a tick */ }
    const attempted = await this.act(decisions, { mode, byKey, manager, started, config, items, prs, unreadPrs, unknownKinds, unknownPrefixes, cappedKinds, cardScanned, deferUi, skipReview: reason === "owner-away", storageUnknown, deferred, threadFacts });
    // The review ran inside act: its outcome (a failure) is known only now.
    try { this.noteModelHealth(); } catch { /* never breaks a scan */ }
    this.trackInfraBlocked(health, items, blockedKeys, { recovering: infraDecisions, attempted, unknownKinds, unknownPrefixes, mode, now: started, deferred });

    const finished = this.now();
    const snapshot = this.buildSnapshot({ reason, started, finished, mode, threads, inScope, items, decisions, infra, sourceErrors, unknownPrefixes, manager, delivery, storage: storageOn ? this.storage.summary() : null, previous });
    // What this scan spent, and whether it changed anything (usage-meter.js).
    try {
      const after = this.usage.counters();
      const evidence = shortHash(JSON.stringify((snapshot.threads ?? []).map((row) => [row?.key, row?.state, row?.reason, row?.pr?.state ?? null, row?.pr?.ci?.state ?? null, row?.pr?.head ?? row?.pr?.headOid ?? null, row?.lastActivityAt ?? null])));
      const noop = evidence === this._lastEvidenceDigest && !snapshot.counts?.actions;
      this._lastEvidenceDigest = evidence;
      // Provisional here (the snapshot is saved now); finalUsage() at the
      // end of the scan counts its follow-through, proactive digest and
      // Active Work pass too, and saves the snapshot again.
      snapshot.usage = {
        modelCalls: after.modelCalls - (usageBefore?.modelCalls ?? after.modelCalls),
        githubPoints: after.githubPoints - (usageBefore?.githubPoints ?? after.githubPoints),
        githubCalls: after.githubCalls - (usageBefore?.githubCalls ?? after.githubCalls),
        noop
      };
    } catch { /* metering never breaks a scan */ }
    const finalUsage = () => {
      try {
        const end = this.usage.counters();
        const usage = {
          modelCalls: end.modelCalls - (usageBefore?.modelCalls ?? end.modelCalls),
          githubPoints: end.githubPoints - (usageBefore?.githubPoints ?? end.githubPoints),
          githubCalls: end.githubCalls - (usageBefore?.githubCalls ?? end.githubCalls),
          noop: snapshot.usage?.noop === true
        };
        const changed = JSON.stringify(usage) !== JSON.stringify(snapshot.usage ?? null);
        snapshot.usage = usage;
        this.usage.scan({ noop: usage.noop, reason });
        this.usage.flush();
        // Saved again only while it is still the stored snapshot.
        if (changed && store.snapshot?.at === snapshot.at) store.recordSnapshot(snapshot);
      } catch { /* metering never breaks a scan */ }
    };
    store.recordSnapshot(snapshot);
    // Capture current owner commitments even when nobody opens Requests.
    // Recovery reads the source receipts and never invokes a dispatch path.
    if (this.timer || reason === "interval") {
      try {
        const messages = this.getSupervisorChatMessages();
        if (messages.length) this.requestsLedger.reconcile({
          messages, state: store.state, activeWork: this.activeWork.state.items,
          followThroughWatches: store.state.followThroughWatches, now: finished, limit: 1
        });
      } catch { /* ledger persistence must not break the fleet scan */ }
    }
    this.lastTickAt = snapshot.at;
    if (this.timer || reason === "interval" || reason === "reconcile" || reason === "manual") {
      try {
        await this.reconcileOrphanedDecisions({ notify: true, now: finished });
      } catch { /* orphan reconciliation never breaks a tick */ }
    }
    try {
      try {
        await this.reconcileFollowThroughWatches({ byKey, items, started });
      } catch { /* follow-through watch reconciliation never skips handoff watches */ }
      if (this.mode !== "read-only") {
        try {
          await this.reconcileHandoffWatches(byKey);
        } catch { /* handoff watch reconciliation never breaks a tick */ }
      }
      await this.reconcileUrgentDeadlines({ started });
      await this.maybePostProactiveSupervisorDigest({
        snapshot,
        started,
        autoResolvedSummaries: this._lastTickAutoResolved ?? []
      });
    } catch { /* proactive supervisor chat bridge never breaks a tick */ }
    try { await this.diagnoseTick(); } catch (error) {
      store.saveDiagnosis({ error: clampText(redactSecrets(error?.message), 200) });
    }
    try { this.runtime?.events?.emit?.("fleet", { at: snapshot.at, reason, counts: snapshot.counts }); } catch { /* listeners never break a tick */ }
    void this._refreshSessionIndexBackground();
    // Due one-shot rechecks and periodic 15-minute inventory sweeps are
    // serialized through the single awaited Active Work pass so two scans never
    // overlap on the same goal or write stale marks out of order.
    const dueRechecks = Boolean(this.activeWork?.hasDueRechecks?.(this.now()));
    const periodicInventoryDue = Boolean(
      this.timer
      && this.activeWork
      && typeof this.activeWork.scanInventory === "function"
      && (finished - Number(this._lastInventoryScanAt ?? 0)) >= 15 * 60_000
    );
    if (dueRechecks || periodicInventoryDue) {
      this._lastInventoryScanAt = finished;
      try {
        await this.scanActiveWork({ pageSize: 12, maxRepoChecks: 2, maxDecisionItems: 4, maxPromptsPerPass: 1 });
      } catch (error) {
        store.saveDiagnosis({ error: clampText(redactSecrets(`active-work recheck: ${error?.message}`), 200) });
      }
    }
    finalUsage();
    return snapshot;
  }

  // Keep a quarter of the slots for the most recently active conversations;
  // rotate the rest through the least recently scanned. A busy top page can
  // no longer starve older work. Selection changes no eligibility or send
  // policy, and permission cards still bypass the cap in _tick, which
  // stamps every thread read in scopeReadAt.
  selectScanScope(ranked, threads, sourceErrors, unknownPrefixes = []) {
    const present = new Set(threads.map((thread) => thread.key));
    for (const key of this.scopeReadAt.keys()) {
      if (!present.has(key) && !sourceErrors[key.split(":", 1)[0]] && !unknownPrefixes.some((p) => key.startsWith(p))) this.scopeReadAt.delete(key);
    }
    const limit = this.config.limits.maxThreads;
    const recent = ranked.slice(0, Math.floor(limit / 4));
    const recentKeys = new Set(recent.map((thread) => thread.key));
    // Stable sort preserves newest-first order among never-scanned or
    // equally recent rows, including the first scan after a restart.
    const rotated = ranked.filter((thread) => !recentKeys.has(thread.key))
      .sort((a, b) => (this.scopeReadAt.get(a.key) ?? 0) - (this.scopeReadAt.get(b.key) ?? 0));
    const selected = [...recent, ...rotated.slice(0, limit - recent.length)];
    // Display order stays newest first even when selection rotates.
    const keys = new Set(selected.map((thread) => thread.key));
    return ranked.filter((thread) => keys.has(thread.key));
  }

  // Detects idle/waiting threads whose latest reply states they are still
  // waiting on an in-progress GitHub Actions workflow run URL, checks live run
  // status (bounded & 5m TTL-cached), and attaches a `ci-finished` nudge before
  // `judgeNudges` when the run has completed/failed/cancelled so balls never drop.
  async attachCompletedWorkflowRunNudges(items, { config, run, started, mutedKeys }) {
    const fetcher = this.deps.fetchWorkflowRunStatus ?? (this.skip.github ? null : github.fetchWorkflowRunStatus);
    if (typeof fetcher !== "function") return;
    const WORKFLOW_CACHE_TTL_MS = 5 * MIN;
    const MAX_WORKFLOW_LOOKUPS_PER_TICK = 5;
    this._workflowRunCache ??= new Map();
    const candidates = [];
    for (const item of items) {
      const { thread, classified, decision, ledger } = item;
      if (!thread || mutedKeys?.has(thread.key)) continue;
      if (deliberateStop(thread) || decision?.reason === "owner stopped this turn") continue;
      if (!allowsAutonomousPaseoAction(thread, config, this.runtime)) continue;
      if (thread.watchOnly || isWatchOnlyThread(thread, config)) continue;
      const replaceableNudge = decision?.action === "nudge" && ["status-check", "idle-report"].includes(decision.playbook);
      if ((SENDING.has(decision?.action) && !replaceableNudge) || decision?.action === "ask-user") continue;
      if (!["idle-no-pr", "done", "waiting-ci"].includes(classified?.state)) continue;
      if (thread.meta?.pendingPermission || thread.meta?.pendingCard || thread.meta?.blockedOnOwner === true) continue;
      if (ownerActiveUntil(thread, config.limits, started)) continue;
      if (ownerDrivenUntil({ thread, limits: config.limits, now: started, ledger })) continue;
      const lastNudgeMs = Math.max(
        Date.parse(ledger?.lastNudgeAt ?? "") || 0,
        Date.parse(ledger?.nudges?.at(-1)?.at ?? "") || 0
      );
      if (started - lastNudgeMs < config.limits.nudgeCooldownMs) continue;
      // Note: do NOT block `workflow-finished` on `attemptsWithoutProgress`: a
      // GitHub Actions workflow transitioning to `completed` (success/failure/
      // cancelled) is a real external state change, and `repeatsLastSend`
      // below ensures we wake at most once per completed run + conclusion.
      const route = chooseRoute(thread, "auto", this.lastDelivery);
      if (!route) continue;
      const text = stripAgentInternalMarkup(thread.lastAgentFull || thread.lastAgentText || "");
      const runs = github.extractPendingWorkflowRuns(text);
      if (!runs.length) continue;
      candidates.push({ item, route, runs });
    }
    if (!candidates.length) return;
    // Order candidates least-recently-checked first (never-checked first) so 5+
    // pending runs never starve later candidates even when ticks are >= 5m apart.
    const oldestCheckAt = (runs) => Math.min(
      ...runs.map(({ repo, runId }) => this._workflowRunCache.get(`${repo.toLowerCase()}#${runId}`)?.at ?? 0)
    );
    candidates.sort((a, b) => oldestCheckAt(a.runs) - oldestCheckAt(b.runs));
    let lookups = 0;
    for (const { item, route, runs } of candidates) {
      let chosen = null;
      for (const { repo, runId } of runs) {
        const cacheKey = `${repo.toLowerCase()}#${runId}`;
        const cached = this._workflowRunCache.get(cacheKey);
        const cacheHit = Boolean(cached && started - cached.at < WORKFLOW_CACHE_TTL_MS);
        let info = cacheHit ? cached.info : null;
        if (!cacheHit && lookups < MAX_WORKFLOW_LOOKUPS_PER_TICK) {
          lookups += 1;
          try {
            info = await fetcher(repo, runId, config, { run, throttle: this.githubThrottle });
          } catch {
            info = null;
          }
          // Cache both successful and failed/unavailable reads for the TTL
          // window so dead/inaccessible runs never starve later candidates.
          setBounded(this._workflowRunCache, cacheKey, { info: info ?? null, at: started }, 200);
        }
        if (info?.status !== "completed") continue;
        const conclusion = info.conclusion || "completed";
        const workflowFactsKey = `wf:${info.repo.toLowerCase()}#${info.runId}:${conclusion}`;
        const message = `GitHub Actions workflow run #${info.runId} on ${info.repo}${info.name ? ` (${info.name})` : ""} has finished with conclusion: ${conclusion} (${info.htmlUrl}). Check the run result and continue the next safe in-scope step, or if genuinely blocked on the owner, state the exact decision needed.`;
        const messageHash = shortHash(message);
        // Deduplicate completed-run wakeups per run/conclusion inside the loop
        // so an already-announced run never hides a second completed run in the same reply.
        const alreadyWokeForRun = (item.ledger?.nudges ?? []).some(
          (entry) => entry?.playbook === "workflow-finished"
            && entry?.status === "sent"
            && (entry?.factsKey === workflowFactsKey || entry?.messageHash === messageHash)
        );
        if (alreadyWokeForRun || repeatsLastSend(item.thread, item.ledger, messageHash)) continue;
        chosen = { info, conclusion, workflowFactsKey, message, messageHash };
        break;
      }
      if (!chosen) continue;
      item.decision = {
        threadKey: item.thread.key,
        state: item.classified.state,
        action: "nudge",
        playbook: "workflow-finished",
        route,
        reason: `workflow run #${chosen.info.runId} on ${chosen.info.repo} finished (${chosen.conclusion})`,
        message: chosen.message,
        messageHash: chosen.messageHash,
        factsKey: chosen.workflowFactsKey,
        progressMark: nudgeProgressMark(item.pr, null)
      };
    }
  }

  // Semantically matches idle, un-nudged sessions against open-ended habits
  // discovered from chat history (`source: "chat_history_miner_open"`) via
  // `/v1/decisions`, feeding any match into the post-goal `decisionsGate` pass.
  async attachOpenEndedMinedHabits({ items = [], decisions = [], asks = [], prs = new Map(), started = this.now(), config = this.config } = {}) {
    if (this.mode !== "auto" || this.modelBudgetPause()) return;
    const hasOpenHabits = this.historyMiner.listHabits().some(
      (h) => h && h.source === "chat_history_miner_open" && !h.advisoryOnly && h.action === "nudge" && h.directive
    );
    if (!hasOpenHabits) return;
    const store = this.store;
    const ownerAnswered = this.ownerAnswerThreads(started);
    const isJudgeOrGateWaitFor = (threadKey, d) => d?.threadKey === threadKey
      && d?.action === "wait"
      && (
        d.judgeOutcome === "wait"
        || d.judgePending === true
        || /^(?:judge|decisions)(?:\s+gate)?(?::|\s+(?:unavailable|paused))/i.test(String(d.reason ?? ""))
        || /\bno reply since\b|owner is driving this thread/i.test(String(d.reason ?? ""))
      );
    this._openHabitEvalAt ??= new Map();

    // Collect all eligible candidates first and sort least-recently-evaluated
    // first so >4 idle sessions rotate fairly without starving later threads.
    const eligible = [];
    for (const item of items) {
      const thread = item?.thread;
      if (!thread?.key || thread.archived || thread.excluded || thread.watchOnly || isWatchOnlyThread(thread, config)) continue;
      if (!allowsAutonomousPaseoAction(thread, config, this.runtime)) continue;
      if (!["idle-no-pr", "done"].includes(item?.classified?.state)) continue;
      if (thread.agentStatus !== "idle" || thread.meta?.pendingPermission || thread.meta?.pendingCard || thread.meta?.blockedOnOwner === true) continue;
      if (deliberateStop(thread)) continue;
      if (ownerAnswered.has(thread.key)) continue;
      const hasBlockingAsk = decisions.some((d) => d?.threadKey === thread.key && d.action === "ask-user" && d.question?.kind !== "completed")
        || asks.some((a) => a?.threadKey === thread.key && a.question?.kind !== "completed");
      if (hasBlockingAsk) continue;
      if (decisions.some((d) => d?.threadKey === thread.key && (SENDING.has(d.action) || isJudgeOrGateWaitFor(thread.key, d)))) continue;
      if (store.mutedUntil(thread.key)) continue;
      if (ownerActiveUntil(thread, config.limits, started)) continue;
      const ledger = store.ledgerFor(thread.key);
      if (ownerDrivenUntil({ thread, limits: config.limits, now: started, ledger })) continue;
      const lastNudgeMs = Math.max(
        Date.parse(ledger?.lastNudgeAt ?? "") || 0,
        Date.parse(ledger?.nudges?.at(-1)?.at ?? "") || 0
      );
      const lastAgentMs = Date.parse(thread.lastAgentAt ?? thread.lastActivityAt ?? "") || 0;
      const latestActivityMs = Math.max(lastAgentMs, Date.parse(thread.lastActivityAt ?? "") || 0);
      if (latestActivityMs > 0 && started - latestActivityMs < config.limits.idleBeforeNudgeMs) continue;
      // Preserve unconfirmed-delivery holds (acked or unacked) until a real
      // agent/owner turn arrives; Paseo metadata updatedAt churn must not clear it.
      if (hasActiveUnconfirmedDeliveryHold(ledger, thread)) {
        continue;
      }
      // Never continue an older agent report after a newer non-supervisor owner turn.
      const rawLastUser = String(thread.lastUserText ?? "").trimStart();
      const lastOwnerMsgMs = rawLastUser && !rawLastUser.startsWith(SUPERVISOR_PREFIX)
        ? (Date.parse(thread.lastUserAt ?? "") || 0)
        : 0;
      if (lastOwnerMsgMs > 0 && lastAgentMs > 0 && lastOwnerMsgMs > lastAgentMs + 1000) continue;
      const lastSentNudgeMs = Math.max(
        0,
        ...(ledger?.nudges ?? [])
          .filter((e) => e?.status === "sent")
          .map((e) => Date.parse(e.sentAt ?? e.at ?? "") || 0)
      );
      if (lastSentNudgeMs > 0 && lastSentNudgeMs > lastAgentMs && started - lastSentNudgeMs < 60 * MIN) continue;
      if (started - lastNudgeMs < config.limits.nudgeCooldownMs) continue;
      if ((ledger?.attemptsWithoutProgress ?? 0) >= config.limits.maxNudgesWithoutProgress) continue;
      const contract = this.goalContracts.get(thread.key) ?? null;
      if (contract && (contract.autoContinue === false || contract.ownerStoppedContinuation === true || contract.reportOnly === true || contract.status === "verified_done" || contract.status === "blocked_on_owner")) continue;
      const route = chooseRoute(thread, "auto", this.lastDelivery);
      if (!route) continue;
      const prRef = thread.prRefs?.[0] ?? contract?.prRef ?? null;
      const pr = item?.pr ?? (prRef ? prs.get(prRef) ?? null : null);
      const activeGoal = (() => {
        try { return this.activeWork.findActiveGoalForThread(thread.key, pr?.ref ?? prRef); }
        catch { return null; }
      })();
      const activeGoalAllowsAutoContinue = !activeGoal
        || (activeGoal.permittedNudges === "resume_owner" && goalAcceptsAutoContinuation(activeGoal, started));
      if (!activeGoalAllowsAutoContinue) continue;
      eligible.push({ item, thread, ledger, contract, route, pr, activeGoal });
    }
    eligible.sort((a, b) => (this._openHabitEvalAt.get(a.thread.key) ?? 0) - (this._openHabitEvalAt.get(b.thread.key) ?? 0));

    const MAX_PER_TICK = 4;
    for (const { item, thread, ledger, contract, route, pr, activeGoal } of eligible.slice(0, MAX_PER_TICK)) {
      setBounded(this._openHabitEvalAt, thread.key, started, 400);
      const matched = await this.historyMiner.matchHabitForThreadWithDecisions(thread, {
        precedentStore: this.precedentMemory,
        contract,
        activeGoal,
        pr,
        decisionsConfig: config.decisions,
        env: this.deps.env ?? process.env,
        fetchImpl: this.deps.decisionsFetch ?? this.deps.fetchImpl,
        meter: (record) => this.usage.model("decisions:miner", record),
        modelPaused: Boolean(this.modelBudgetPause())
      });
      if (!matched?.matched || !matched.directive || matched.source !== "chat_history_miner_open") continue;
      const habitPlaybook = `precedent:${matched.precedentId}`;
      const genuineOwnerTurnIso = ownerTurnAt(thread);
      const lastOwnerMs = Date.parse(genuineOwnerTurnIso ?? "") || 0;
      const alreadySentHabit = (ledger?.nudges ?? []).some((entry) =>
        entry?.playbook === habitPlaybook
        && entry?.status === "sent"
        && (Date.parse(entry.sentAt ?? entry.at ?? "") || 0) >= lastOwnerMs
      );
      const messageHash = shortHash(matched.directive);
      if (alreadySentHabit || repeatsLastSend(thread, ledger, messageHash)) continue;
      const habitBudgetKey = `${thread.key}|${habitPlaybook}|${messageHash}`;
      const habitBudget = store.continuationBudget(habitBudgetKey);
      const habitEvidence = continuationEvidence(activeGoal, pr, {
        prUnreadable: Boolean(thread.prRefs?.length && !pr),
        previous: habitBudget,
        ownerTurn: genuineOwnerTurnIso
      });
      if (habitEvidence && budgetSends(habitBudget, habitEvidence.key) >= PRECEDENT_MAX_SENDS) continue;
      const habitAcceptanceText = Array.isArray(activeGoal?.acceptanceCriteria)
        ? activeGoal.acceptanceCriteria.filter(Boolean).join("\n")
        : String(activeGoal?.acceptanceCriteria ?? "");
      decisions.push({
        threadKey: thread.key,
        state: item.classified.state,
        action: "nudge",
        playbook: habitPlaybook,
        route,
        reason: matched.summary,
        message: matched.directive,
        messageHash,
        progressMark: nudgeProgressMark(pr, activeGoal),
        goalBinding: {
          goalDigest: contract?.goalDigest ?? null,
          goalUpdatedAt: contract?.goalUpdatedAt ?? null,
          activeGoalId: activeGoal?.id ?? null,
          activeGoalUpdatedAt: activeGoal?.goalUpdatedAt ?? null,
          activeGoalDigest: activeGoal?.goal ? goalDigestForText(activeGoal.goal) : null,
          activeGoalCriteriaDigest: activeGoal ? shortHash(`${activeGoal.doneCriteria ?? ""}\n${habitAcceptanceText}`) : null,
          prRef: pr?.ref ?? contract?.prRef ?? null
        },
        ...(habitEvidence ? { budget: { key: habitBudgetKey, evidenceKey: habitEvidence.key, evidence: habitEvidence.evidence, threadKey: thread.key } } : {}),
        precedentMeta: {
          precedentId: matched.precedentId,
          summary: matched.summary,
          confidence: matched.confidence,
          source: matched.source
        }
      });
    }
  }

  // The judge reads the chat before an automatic nudge goes out: send its
  // message, wait, or ask the owner. Only in Auto, only for the playbooks
  // in JUDGED_PLAYBOOKS, and never for a limit or error resume (those stay
  // mechanical). A failure waits, never a blind send. Item decisions are
  // replaced in place.
  async judgeNudges(items, { started }) {
    const judge = this.nudgeJudge;
    const judgeEnabled = Boolean(judge?.enabled) && typeof judge?.judge === "function";
    const gate = this.decisionsGate;
    const gateEnabled = Boolean(gate?.enabled) && typeof gate?.evaluateBatch === "function";
    if ((!judgeEnabled && !gateEnabled) || this.mode === "observe") return;
    for (const [key, entry] of this.judgeCache) if (started - entry.at >= JUDGE_CACHE_MS) this.judgeCache.delete(key);
    for (const [key, at] of this.judgeTriedAt) if (started - at >= JUDGE_CACHE_MS) this.judgeTriedAt.delete(key);
    // Only answers given since this scan began count (ownerAnswerThreads).
    for (const [key, at] of this.ownerAnsweredAt) if (at < started) this.ownerAnsweredAt.delete(key);
    // A thread the owner answered, or whose answer waits to be typed or is
    // being sent, gets no automatic nudge: the answer goes first
    // (deliverQueuedAnswers), never a playbook nudge beside or over it.
    const answering = this.ownerAnswerThreads(started);
    if (gateEnabled) {
      const gateCandidates = [];
      for (const item of items) {
        if (!judgeable(item.decision, item.thread)) continue;
        if (answering.has(item.thread.key)) {
          item.decision = judgeWait(item.decision, "owner answer goes first; no nudge");
          continue;
        }
        if (item.decision.notBefore && Date.parse(item.decision.notBefore) > started) continue;
        // A nudge about a PR GitHub could not answer this scan waits for a
        // live read: no model call on old PR evidence.
        if (item.prUnreadable && PR_PLAYBOOKS.has(item.decision.playbook)) {
          item.decision = judgeWait(item.decision, "PR evidence paused (GitHub unread this scan); no nudge", false);
          this.usage.model("decisions:keep-alive", { skipped: "evidence-paused" });
          continue;
        }
        gateCandidates.push(item.prUnreadable ? Object.assign(item, { keyPr: this.lastPrReads.get(item.thread.prRefs?.[0]) ?? null }) : item);
      }
      if (gateCandidates.length && this.modelBudgetPause()) {
        for (const item of gateCandidates) item.decision = judgeWait(item.decision, "OpenAGI model budget spent; no nudge until it resets", false);
        this.usage.model("decisions:keep-alive", { skipped: "budget", skippedItems: gateCandidates.length });
        gateCandidates.length = 0;
      }
      if (gateCandidates.length > 0) {
        const gateVerdicts = await gate.evaluateBatch(gateCandidates, { started });
        const answeredAfterGate = this.ownerAnswerThreads(started);
        for (const item of gateCandidates) {
          const gv = gateVerdicts.get(item.thread.key);
          if (!gv) continue;
          if (answeredAfterGate.has(item.thread.key)) {
            item.decision = judgeWait(item.decision, "owner answered meanwhile; no nudge");
            continue;
          }
          if (gv.action === "error") {
            if (!gv.cached) {
              this.store.recordAction({
                kind: "decisions",
                threadKey: item.thread.key,
                playbook: item.decision.playbook,
                verdict: "failed",
                status: "failed",
                reason: `decisions gate unavailable: ${gv.error}`
              });
            }
            if (!judgeEnabled) {
              item.decision = judgeWait(item.decision, `decisions gate unavailable: ${gv.error}`);
            }
            continue;
          }
          if (gv.action === "wait") {
            if (!gv.cached) {
              this.store.recordAction({
                kind: "decisions",
                threadKey: item.thread.key,
                playbook: item.decision.playbook,
                verdict: "wait",
                status: "done",
                reason: gv.reason
              });
            }
            item.decision = judgeWait(item.decision, `decisions: ${gv.reason}`, false, { judgeOutcome: "wait", judgeSource: "decisions" });
            continue;
          }
          if (!judgeEnabled && gv.action === "ask-owner") {
            if (!gv.cached) {
              this.store.recordAction({
                kind: "decisions",
                threadKey: item.thread.key,
                playbook: item.decision.playbook,
                verdict: "ask-owner",
                status: "done",
                reason: gv.reason
              });
            }
            const reply = agentReply(item.thread);
            item.decision = this.applyJudgeVerdict(item, {
              action: "ask-owner",
              reason: gv.reason,
              question: {
                title: "Needs your decision",
                body: clampText(redactSecrets(reply.text || item.decision.reason || "Session is blocked on an owner decision."), 220),
                options: ["continue", "open thread"]
              }
            });
            continue;
          }
          if (!judgeEnabled && gv.action === "send") {
            if (!gv.cached) {
              this.store.recordAction({
                kind: "decisions",
                threadKey: item.thread.key,
                playbook: item.decision.playbook,
                verdict: "send",
                status: "done",
                reason: gv.reason
              });
            }
            const keepAliveMessage = item.decision.requiresJudge && !item.decision.deferredRouteDecision
              ? "Supervisor keep-alive check: unfinished in-scope work remains in this session. Continue and verify the remaining in-scope steps now (do not merge, deploy, release, delete data, or spend without explicit owner approval). If blocked on the owner, stop and state the exact decision needed in one line."
              : item.decision.message;
            item.decision = this.applyJudgeVerdict(item, {
              action: "send",
              message: keepAliveMessage,
              reason: gv.reason
            });
          }
        }
      }
    }
    if (!judgeEnabled) return;
    const history = this.nudgeHistory(new Set(items.filter((item) => judgeable(item.decision, item.thread)).map((item) => item.thread.key)));
    const due = [];
    for (const item of items) {
      const { decision, thread } = item;
      if (!judgeable(decision, thread)) continue;
      if (answering.has(thread.key)) { item.decision = judgeWait(decision, "owner answer goes first; no nudge"); continue; }
      if (decision.notBefore && Date.parse(decision.notBefore) > started) continue;
      const key = judgeCacheKey(thread, decision, item.pr, item.classified, history.get(thread.key) ?? []);
      const cached = this.judgeCache.get(key);
      if (cached && started - cached.at < (decision.requiresJudge ? IDLE_JUDGE_CACHE_MS : JUDGE_CACHE_MS)) item.decision = this.applyJudgeVerdict(item, cached.verdict);
      else due.push({ item, key });
    }
    if (!due.length) return;
    if (this.judgeDownUntil > this.now()) {
      for (const { item } of due) item.decision = judgeWait(item.decision, `judge unavailable: ${this.judgeError ?? "paused"}`);
      return;
    }
    if (this.modelBudgetPause()) {
      for (const { item } of due) item.decision = judgeWait(item.decision, "judge paused: OpenAGI model budget spent until it resets");
      this.usage.model("judge", { skipped: "budget", skippedItems: due.length });
      return;
    }
    // Resumes first, then the thread nudged or judged longest ago (the send
    // order), so threads the judge keeps failing on cannot hold the cap.
    const lastTried = ({ item }) => Math.max(Date.parse(item.ledger?.nudges?.at(-1)?.at ?? "") || 0, this.judgeTriedAt.get(item.thread.key) ?? 0);
    due.sort((a, b) => (a.item.decision.playbook === "resume" ? 0 : 1) - (b.item.decision.playbook === "resume" ? 0 : 1) || lastTried(a) - lastTried(b));
    const now = due.slice(0, JUDGE_MAX_PER_TICK);
    for (const { item } of due.slice(JUDGE_MAX_PER_TICK)) item.decision = judgeWait(item.decision, "judge: read next scan (per-scan cap)");
    const judgeStart = this.now();
    // A call the judge's own timeout would end is a failure; one the scan's
    // time left ends sooner is only read next scan.
    const fullMs = Math.min(JUDGE_CALL_MS, this.config.judge?.timeoutMs ?? JUDGE_CALL_MS);
    const results = await mapLimit(now, JUDGE_CONCURRENCY, async ({ item }) => {
      let conversation;
      try { conversation = await readThreadConversation(item.thread, this.config); }
      // No transcript, no model request: not metered as a judge call.
      catch { return { error: "conversation unavailable", notStarted: true }; }
      const left = JUDGE_TICK_MS - (this.now() - judgeStart);
      if (left < JUDGE_MIN_CALL_MS) return { later: true };
      const capMs = Math.min(JUDGE_CALL_MS, left);
      try {
        const verdict = await withTimeout(Promise.resolve(judge.judge({
          conversation, thread: item.thread, decision: item.decision, classified: item.classified, pr: item.pr, nudges: history.get(item.thread.key) ?? [], now: started, timeoutMs: capMs
        })), capMs, "judge");
        return { verdict };
      } catch (error) {
        const message = error?.message ?? String(error);
        // The call went out: a time cap that defers its answer still spent it.
        if (capMs < fullMs && /timed out/i.test(message)) return { later: true, started: true };
        return { error: clampText(redactSecrets(message), 120) || "failed" };
      }
    });
    // The owner may have answered while the calls ran: that answer wins over
    // a verdict read from the chat before it.
    const answeredMeanwhile = this.ownerAnswerThreads(started);
    let failed = 0;
    let ran = 0;
    now.forEach(({ item, key }, index) => {
      const result = results[index] ?? { error: "failed" };
      const { decision, thread } = item;
      if (result.later) {
        if (result.started) this.usage.model("judge", { calls: 1, items: 1, ok: false, model: this.config.judge?.model ?? null });
        item.decision = judgeWait(decision, "judge: read next scan (time cap)");
        return;
      }
      ran += 1;
      if (!result.notStarted) this.usage.model("judge", { calls: 1, items: 1, ok: !result.error, model: this.config.judge?.model ?? null });
      this.judgeTriedAt.set(thread.key, started);
      if (result.error) {
        failed += 1;
        this.judgeError = result.error;
        this.store.recordAction({ kind: "judge", threadKey: thread.key, playbook: decision.playbook, verdict: "failed", status: "failed", reason: `judge unavailable: ${result.error}` });
        item.decision = judgeWait(decision, `judge unavailable: ${result.error}`);
        return;
      }
      if (answeredMeanwhile.has(thread.key)) { item.decision = judgeWait(decision, "owner answered meanwhile; no nudge"); return; }
      const { verdict } = result;
      this.judgeCache.set(key, { verdict, at: started });
      const said = verdict.action === "send" ? { message: verdict.message } : verdict.action === "ask-owner" ? { message: verdict.question.title } : {};
      this.store.recordAction({ kind: "judge", threadKey: thread.key, playbook: decision.playbook, verdict: verdict.action, status: "done", reason: verdict.reason, ...said });
      item.decision = this.applyJudgeVerdict(item, verdict);
    });
    // Only calls that ran count: one the time cap cut off is no failure.
    // The pause runs from when the failures finished, not the scan's start.
    if (ran && failed === ran) this.judgeDownUntil = this.now() + JUDGE_DOWN_MS;
    else if (ran) this.judgeError = null;
  }

  // Threads with an owner answer that waits to be typed, is being sent, or
  // came in since `since` (or is being answered right now).
  ownerAnswerThreads(since) {
    const keys = new Set(this.store.queuedAnswers().map((question) => question.threadKey));
    for (const id of this.answering) {
      const threadKey = this.store.question(id)?.threadKey;
      if (threadKey) keys.add(threadKey);
    }
    for (const [key, at] of this.ownerAnsweredAt) if (at >= since) keys.add(key);
    return keys;
  }

  // A verdict turned into the thread's decision.
  applyJudgeVerdict(item, verdict) {
    const { decision, thread } = item;
    if (verdict.action === "wait") return judgeWait(decision, `judge: ${verdict.reason}`, false, { judgeOutcome: "wait", judgeSource: "judge" });
    if (verdict.action === "send") {
      // Establish unfinished work before surfacing an unavailable route.
      if (decision.deferredRouteDecision) return { ...decision.deferredRouteDecision, judged: true, reason: `${decision.deferredRouteDecision.reason}; judge: ${verdict.reason}` };
      const messageHash = shortHash(verdict.message);
      // The same words as the last send, with no reply since, is noise.
      const repeat = repeatsLastSend(thread, item.ledger, messageHash);
      if (repeat) return judgeWait(decision, `judge: same message sent at ${repeat.clock}; no reply since`, false, { judgeOutcome: "wait", judgeSource: "judge" });
      // judged: read in this scan, so act() may send it in Auto.
      return { ...decision, message: verdict.message, messageHash, judged: true, reason: `${decision.reason}; judge: ${verdict.reason}` };
    }
    const reply = agentReply(thread);
    const prRef = thread.prRefs?.[0] ?? null;
    const pr = Number(/#(\d+)$/.exec(prRef ?? "")?.[1]);
    const label = ownerLabel(thread, pr > 0 ? pr : null, parsePrRef(prRef ?? "")?.repo);
    const limits = this.config.limits ?? DEFAULTS;
    const isMergeVerdict = asksToMerge(verdict.question) && !hasFollowupChoice({ ...verdict.question, askContext: reply.text });
    if (isMergeVerdict && this.mode === "auto" && item.pr?.state === "OPEN") {
      const fixable = agentFixablePrBlockers(item.pr);
      const maxAttempts = limits.maxNudgesWithoutProgress ?? DEFAULTS.maxNudgesWithoutProgress;
      const attempts = Number(item.ledger?.attemptsWithoutProgress ?? 0);
      const route = decision.route ?? chooseRoute(thread, "auto", this.lastDelivery);
      if (fixable.length > 0 && attempts < maxAttempts && DIRECT_CODING_ROUTES.has(route)) {
        const recoveryMsg = `${SUPERVISOR_PREFIX} ${item.pr.ref || label} is not ready to merge yet (${fixable.join("; ")}). Fix the failing checks, rebase or resolve conflicts, push your commits, and verify CI is green before asking to merge.`;
        const messageHash = shortHash(recoveryMsg);
        const repeat = repeatsLastSend(thread, item.ledger, messageHash);
        if (repeat) return judgeWait(decision, `judge: same CI recovery nudge sent at ${repeat.clock}; no reply since`, false, { judgeOutcome: "wait", judgeSource: "judge" });
        return {
          ...decision,
          action: "nudge",
          playbook: "merge-ready",
          route,
          message: recoveryMsg,
          messageHash,
          judged: true,
          reason: `autonomous CI/rebase recovery before merge (${fixable.join("; ")})`
        };
      }
    }
    return {
      ...decision, action: "ask-user", message: null, route: null, reason: `judge: ${verdict.reason}`,
      question: {
        title: clampText(`${label}: ${verdict.question.title}`, limits.titleMax),
        body: verdict.question.body || clampText(verdict.reason, limits.bodyMax),
        options: verdict.question.options,
        dedupeKey: judgeAskKey(thread, verdict.question),
        kind: "agent-ask",
        mergeAsk: isMergeVerdict,
        askedBy: "judge",
        askContext: clampTail(redactSecrets(reply.text), limits.excerptMax),
        agentAskedAt: reply.at ?? null
      }
    };
  }

  // threadKey -> the last few nudges sent to it, newest last.
  nudgeHistory(keys) {
    const out = new Map();
    for (const action of this.store.actions(this.config.limits.maxActionsKept)) {
      if (action.kind !== "nudge" || action.status !== "sent" || !keys.has(action.threadKey)) continue;
      const list = out.get(action.threadKey) ?? [];
      if (list.length < 3) list.unshift({ playbook: action.playbook, at: action.at, message: action.message });
      out.set(action.threadKey, list);
    }
    return out;
  }

  // Remembered outage threads, minus any that moved on by themselves after
  // the infra came back (owner or agent active since): a late resume is stale.
  rememberedBlocked(kind, byItem) {
    const keys = this.store.infraBlocked(kind);
    const upAt = this.store.infraDown(kind) ? NaN : Date.parse(this.store.infraUpSince(kind) ?? "");
    if (!Number.isFinite(upAt)) return keys;
    const activeSince = (at) => Date.parse(at ?? "") > upAt;
    return keys.filter((key) => {
      const thread = byItem.get(key);
      return !thread || !(activeSince(thread.lastUserAt) || activeSince(thread.lastAgentAt));
    });
  }

  // While an outage lasts, remember every thread blocked on it; once it is up,
  // policy resumes them (it reads blockedKeys). Only a resume the send cap
  // held back is retried next tick; a wait means the owner or a recent nudge
  // already has the thread. A thread hidden by a failed source waits up to
  // RECOVERY_HOLD_MS for that source.
  trackInfraBlocked(health, items, previous, { recovering = [], attempted = new Set(), unknownKinds = new Set(), unknownPrefixes = [], mode = "observe", now = this.now(), deferred = new Set() } = {}) {
    for (const kind of INFRA_KINDS) {
      if (health[kind].down) {
        const current = items
          .filter(({ classified }) => classified.infraKind === kind && BLOCKED_STATES.has(classified.state))
          .map(({ thread }) => thread.key);
        this.store.setInfraBlocked(kind, [...previous[kind], ...current]);
      } else if (health[kind].up) {
        // A resume the judge has not read yet (its cap, a failure) is still due.
        const pending = new Set(recovering
          .filter((decision) => !String(decision.threadKey ?? "").startsWith("infra:") && !attempted.has(decision.threadKey)
            && ((decision.action === "nudge" && decision.route) || (decision.judgePending && decision.playbook === "infra-recovered")) && mode === "auto")
          .map((decision) => decision.threadKey));
        const upAt = Date.parse(this.store.infraUpSince(kind) ?? "");
        const holdHidden = Number.isFinite(upAt) && now - upAt < RECOVERY_HOLD_MS;
        // A thread a capped scan deferred gets its resume once it is read.
        this.store.setInfraBlocked(kind, previous[kind].filter((key) => pending.has(key) || deferred.has(key) || (holdHidden && (unknownKinds.has(key.split(":")[0]) || unknownPrefixes.some((p) => key.startsWith(p))))));
      }
    }
  }

  async readGit(inScope, config, run, sourceErrors) {
    const cwds = [...new Set(inScope.map((thread) => thread.cwd).filter(Boolean))];
    const read = this.deps.readLocalGit ?? github.readLocalGit;
    const results = new Map();
    // Latest activity per worktree: new agent work invalidates its cached
    // untracked scan. Worktrees out of scope drop out of the cache.
    const activity = new Map();
    for (const thread of inScope) {
      if (thread.cwd && String(thread.lastActivityAt ?? "") > String(activity.get(thread.cwd) ?? "")) activity.set(thread.cwd, thread.lastActivityAt);
    }
    this.untrackedCache ??= new Map();
    for (const cwd of this.untrackedCache.keys()) if (!cwds.includes(cwd)) this.untrackedCache.delete(cwd);
    const now = this.now();
    try {
      const values = await withTimeout(mapLimit(cwds, GIT_CONCURRENCY, (cwd) => read(cwd, config, {
        run, cache: this.untrackedCache, activityAt: activity.get(cwd) ?? null, now
      })), SOURCE_TIMEOUT_MS, "git");
      cwds.forEach((cwd, index) => { if (values[index]) results.set(cwd, values[index]); });
    } catch (error) {
      sourceErrors.git = clampText(error?.message, 200);
    }
    for (const thread of inScope) {
      const git = results.get(thread.cwd);
      if (!git) continue;
      thread.repo ??= git.remote ?? null;
      if (!thread.branch && git.branch && git.branch !== "HEAD") thread.branch = git.branch;
    }
    return results;
  }

  async emitPinnedProjectWatchAlert(pinnedProjects, { nowMs = this.now() } = {}) {
    if (!Array.isArray(pinnedProjects) || !pinnedProjects.length) return { posted: false, reason: "no-pinned" };
    const threads = [...(this.lastThreads instanceof Map ? this.lastThreads.values() : [])].filter((t) => t && !t.archived && !t.excluded);
    const alerts = [];
    for (const proj of pinnedProjects) {
      const name = String(proj.name ?? "").trim();
      if (!name || this.ownerDirective({ project: name })) continue;
      const nameLower = name.toLowerCase();
      const repoLower = String(proj.repo ?? "").trim().toLowerCase();
      const matchers = Array.isArray(proj.matchers)
        ? proj.matchers.map((m) => String(m ?? "").trim().toLowerCase()).filter(Boolean)
        : [];
      const matchingThreads = threads.filter((t) => {
        if (this.ownerDirective(t)) return false;
        const hay = `${t.project ?? ""} ${t.repo ?? ""} ${t.title ?? ""} ${t.workspace ?? ""}`.toLowerCase();
        return (repoLower && String(t.repo ?? "").toLowerCase() === repoLower)
          || (nameLower.length >= 3 && hay.includes(nameLower))
          || matchers.some((m) => hay.includes(m));
      });
      const running = matchingThreads.some((t) => t.agentStatus === "running");
      const errored = matchingThreads.find((t) =>
        t.agentStatus === "error"
        || /\b(?:selected model is at capacity|rate limit|capacity limit|invalid paginated history lineage)\b/i.test(String(t.lastAgentText ?? t.error?.text ?? ""))
      );
      const failingPrs = [];
      for (const [ref, pr] of this.lastPrReads ?? []) {
        if (!pr || pr.state !== "OPEN" || this.ownerDirective({ prRef: ref })) continue;
        const ci = String(pr.ci?.state ?? "").toUpperCase();
        if (!["FAILURE", "ERROR"].includes(ci)) continue;
        const hay = `${ref} ${pr.title ?? ""} ${pr.headRef ?? ""}`.toLowerCase();
        if ((repoLower && ref.toLowerCase().startsWith(`${repoLower}#`)) || (nameLower.length >= 3 && hay.includes(nameLower)) || matchers.some((m) => hay.includes(m))) {
          failingPrs.push(ref);
        }
      }
      if (!running && (errored || failingPrs.length > 0)) {
        const detail = errored
          ? `errored (${clampText(errored.title || errored.key, 60)}: ${clampText(errored.error?.text || errored.lastAgentText || "stopped on error", 90)})`
          : `CI failing on ${failingPrs.slice(0, 2).join(", ")} with no active session`;
        alerts.push({ name, detail, sig: `${nameLower}:${errored?.key ?? ""}:${failingPrs.slice(0, 2).join(",")}` });
      }
    }
    if (!alerts.length) return { posted: false, reason: "healthy" };
    const top = alerts.slice(0, 5);
    const sig = shortHash(top.map((a) => a.sig).sort().join("|"));
    const body = [
      `**Pinned project watchdog (${top.length} need attention):**`,
      ...top.map((a) => `- **${a.name}**: ${a.detail}`)
    ].join("\n");
    return this.postSupervisorChatUpdate(body, {
      dedupeKey: `pinned-watch:${sig}`,
      minGapMs: 6 * 60 * MIN,
      maxChars: 2400,
      metadata: {
        kind: "pinned_project_watchdog",
        projects: top.map((a) => a.name)
      }
    });
  }

  // Periodically lists live open PRs across tracked GitHub repos (10m TTL per
  // repo) and links matching branch PRs onto threads so native coding:* chats
  // and the Projects view never go blind to live open PRs.
  async refreshRepoOpenPrs(inScope, config, run) {
    if (this.skip.github) return;
    if (this.githubThrottle.blocking({ background: true })) return;
    // Never shell out to real `gh pr list` inside unit tests that stub GitHub
    // reads (or run under NODE_TEST_CONTEXT) unless listOpenPrsForRepo is injected.
    if (!this.deps.listOpenPrsForRepo && (this.deps.fetchPrStates || this.deps.findPrForBranch || process.env.NODE_TEST_CONTEXT)) {
      return;
    }
    const listOpen = this.deps.listOpenPrsForRepo ?? github.listOpenPrsForRepo;
    if (typeof listOpen !== "function") return;
    const now = this.now();
    const REPO_OPEN_PRS_TTL_MS = 10 * MIN;
    const repoCounts = new Map();
    const validRepo = (r) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(r ?? "").trim());
    for (const proj of this.store.organizationState?.()?.projects ?? []) {
      if (validRepo(proj?.repo)) {
        const slug = String(proj.repo).trim();
        repoCounts.set(slug, (repoCounts.get(slug) ?? 0) + 100);
      }
    }
    for (const thread of inScope) {
      if (validRepo(thread?.repo)) {
        const slug = String(thread.repo).trim();
        repoCounts.set(slug, (repoCounts.get(slug) ?? 0) + 1);
      }
    }
    const repos = [...repoCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([repo]) => repo);
    for (const repo of repos) {
      const lastAt = this._repoOpenPrsAt.get(repo) ?? 0;
      if (lastAt > 0 && (now - lastAt) < REPO_OPEN_PRS_TTL_MS) continue;
      this._repoOpenPrsAt.set(repo, now);
      try {
        const rows = await withTimeout(
          Promise.resolve(listOpen(repo, config, { run, limit: 40, throttle: this.githubThrottle })),
          20_000,
          `open PRs ${repo}`
        );
        if (!Array.isArray(rows)) continue;
        // Drop stale entries for this repo that are no longer open.
        const freshRefs = new Set(rows.map((r) => r?.ref).filter(Boolean));
        for (const existingRef of [...this.repoOpenPrs.keys()]) {
          if (existingRef.startsWith(`${repo}#`) && !freshRefs.has(existingRef)) {
            this.repoOpenPrs.delete(existingRef);
          }
        }
        for (const row of rows) {
          if (row?.ref) this.repoOpenPrs.set(row.ref, row);
        }
      } catch { /* best-effort */ }
    }
    if (!this.repoOpenPrs.size) return;
    // Index open PRs by repo:branch and cross-link onto matching threads.
    const byRepoBranch = new Map();
    for (const pr of this.repoOpenPrs.values()) {
      if (!pr?.repo || !pr?.headRef || TRUNK_BRANCHES.has(pr.headRef)) continue;
      const key = `${pr.repo.toLowerCase()}:${pr.headRef}`;
      if (!byRepoBranch.has(key)) byRepoBranch.set(key, pr);
    }
    // Count threads per repo:branch so we never mis-attach one branch's PR
    // across unrelated chats unless the chat explicitly references that PR/branch.
    const threadsPerRepoBranch = new Map();
    for (const t of inScope) {
      if (!t?.repo || !t?.branch || TRUNK_BRANCHES.has(t.branch)) continue;
      const key = `${t.repo.toLowerCase()}:${t.branch}`;
      threadsPerRepoBranch.set(key, (threadsPerRepoBranch.get(key) ?? 0) + 1);
    }
    for (const thread of inScope) {
      if (!thread?.repo || !thread?.branch || TRUNK_BRANCHES.has(thread.branch)) continue;
      if (thread.prRefs?.length) continue;
      const key = `${thread.repo.toLowerCase()}:${thread.branch}`;
      const openPr = byRepoBranch.get(key);
      if (!openPr) continue;
      const count = threadsPerRepoBranch.get(key) ?? 0;
      const hay = `${thread.title ?? ""} ${thread.lastAgentText ?? ""} ${thread.lastUserText ?? ""}`;
      const mentionsPr = new RegExp(`#${openPr.number}\\b`).test(hay);
      if (count <= 1 || mentionsPr) {
        withBranchRef(thread, openPr.ref);
      }
    }
  }

  // eligible: every discovered thread the scan could read, deferred ones too.
  async resolvePrRefs(inScope, localGit, config, run, sourceErrors, eligible = inScope) {
    if (this.skip.github) return;
    const find = this.deps.findPrForBranch ?? github.findPrForBranch;
    const now = this.now();
    // prLookedUp: this thread's PR is known to be none (nothing to look up,
    // or GitHub answered no PR). Policy judges no-PR threads only then.
    // A Conductor chat's created PRs may all be done: its workspace
    // branch's PR joins them as a candidate (pickConductorPr). Whether
    // that branch has none is noted (branchNoPr) for when none of the
    // created ones is a PR either.
    const noPr = (thread) => {
      if (thread.prRefs?.length) thread.branchNoPr = true;
      else thread.prLookedUp = true;
    };
    // A branch never looked up since start (all of them on the first scan
    // after a restart) has its own budget, so a restart is not two scans of
    // threads with no PR (a93b6870's #7621, 01a0f89f's #7163 on the 10-12
    // replay). Refreshes of a known branch share the smaller one.
    const spent = { first: 0, refresh: 0 };
    const lastAt = (thread) => this.branchLookups.get(`${thread.repo}:${thread.branch}`)?.at ?? -Infinity;
    const hasRefs = (thread) => (thread.prRefs?.length ? 1 : 0);
    // Unseen branches precede expired negative results, then oldest first;
    // a thread with no PR at all before a chat whose created PRs stand in.
    const candidates = [...inScope].sort((a, b) => lastAt(a) - lastAt(b) || hasRefs(a) - hasRefs(b));
    // A checkout several chats work in (one main clone, not a worktree each)
    // has one branch at a time, and every chat there records it: its PR is
    // none of theirs in particular. 21 Codex chats in one clone were all told
    // to finish its open PR. Such a chat's PR is only one it linked itself.
    // Counted by checkout root, so chats in two of its subfolders share it,
    // and over every eligible chat: one a capped scan deferred still shares
    // it. Its git was not read this scan, so the root last read for its
    // folder stands in; never a containing folder's root (a nested worktree
    // is its own checkout).
    this.gitRoots ??= new Map();
    const eligibleKeys = new Set([...inScope, ...eligible].map((thread) => thread.key));
    for (const key of this.gitRoots.keys()) if (!eligibleKeys.has(key)) this.gitRoots.delete(key);
    for (const thread of inScope) {
      const root = thread.cwd ? localGit.get(thread.cwd)?.root : null;
      if (root) this.gitRoots.set(thread.key, { cwd: thread.cwd, root });
    }
    const scopeKeys = new Set(inScope.map((thread) => thread.key));
    const checkoutOf = (thread) => {
      const hostPrefix = thread.kind === "paseo" ? `paseo:${thread.meta?.serverId ?? "local"}:` : "";
      const effectiveCwd = thread.cwd || thread.meta?.paseoCwd || null;
      if (effectiveCwd) {
        const known = scopeKeys.has(thread.key) ? null : this.gitRoots.get(thread.key);
        const root = localGit.get(effectiveCwd)?.root ?? (known?.cwd === effectiveCwd ? known.root : null) ?? path.resolve(effectiveCwd);
        return `${hostPrefix}${root}`;
      }
      if (thread.kind === "paseo" && thread.workspace && thread.repo) return `${hostPrefix}workspace:${thread.repo}:${thread.workspace}`;
      return null;
    };
    const perCheckout = new Map();
    for (const thread of new Set([...inScope, ...eligible])) {
      const checkout = checkoutOf(thread);
      if (checkout) perCheckout.set(checkout, (perCheckout.get(checkout) ?? 0) + 1);
    }
    const isStaleMergedBranchPr = (thread, ref) => {
      if (!ref) return false;
      const knownState = this.mergedPrs?.has(ref)
        ? "MERGED"
        : (this.lastPrReads?.get(ref)?.state ?? this.store?.terminalPr?.(ref)?.state ?? null);
      if (!["MERGED", "CLOSED"].includes(knownState)) return false;
      const parsed = parsePrRef(ref);
      if (!parsed) return false;
      const mentions = new RegExp(`#${parsed.number}\\b`).test(`${thread.title ?? ""} ${thread.lastAgentText ?? ""} ${thread.lastUserText ?? ""}`);
      return !mentions;
    };
    const jobs = new Map();
    for (const thread of candidates) {
      if (thread.prRefs?.length && thread.kind !== "conductor") continue;
      // No branch, or a trunk one: no PR to find. A missing repo (git could
      // not be read) leaves it unknown.
      if (!thread.branch || TRUNK_BRANCHES.has(thread.branch)) { noPr(thread); continue; }
      if (!thread.repo) continue;
      if (thread.kind !== "conductor" && perCheckout.get(checkoutOf(thread)) > 1) continue;
      const cacheKey = `${thread.repo}:${thread.branch}`;
      // The local head tells a reused branch's new work from its old closed
      // PR, so a new head is a new lookup.
      const git = localGit.get(thread.cwd);
      const head = git?.branch === thread.branch ? (git.head ?? null) : null;
      const cached = this.branchLookups.get(cacheKey);
      const fresh = cached && now - cached.at < BRANCH_LOOKUP_TTL_MS;
      const kind = cached ? "refresh" : "first";
      const spentOut = spent[kind] >= (cached ? MAX_BRANCH_LOOKUPS : MAX_NEW_BRANCH_LOOKUPS);
      // An unknown head (git failed) keeps the cached answer, and so does a
      // thread past this tick's lookup budget: the last answer beats none.
      if (fresh && (head === null || cached.head === head || spentOut)) {
        if (cached.ref && !isStaleMergedBranchPr(thread, cached.ref)) withBranchRef(thread, cached.ref);
        // No PR for this same head only (both unknown counts as the same):
        // a git failure after a known head, or a spent budget with a newer
        // head, leaves the answer unknown.
        else if (cached.head === head || (cached.ref && isStaleMergedBranchPr(thread, cached.ref))) noPr(thread);
        continue;
      }
      // Another thread on the same branch and head already asks.
      const lookupKey = `${cacheKey}\n${head ?? ""}`;
      if (jobs.has(lookupKey)) { jobs.get(lookupKey).threads.push(thread); continue; }
      if (spentOut) {
        // An expired PR still beats none; an expired "no PR" is unknown.
        if (cached?.ref && !isStaleMergedBranchPr(thread, cached.ref)) withBranchRef(thread, cached.ref);
        continue;
      }
      spent[kind] += 1;
      jobs.set(lookupKey, { repo: thread.repo, branch: thread.branch, head, cwd: head ? thread.cwd : null, cacheKey, cached, threads: [thread] });
    }
    const list = [...jobs.values()];
    await mapLimit(list, BRANCH_LOOKUP_CONCURRENCY, async (job) => {
      try {
        job.ref = (await withTimeout(Promise.resolve(find(job.repo, job.branch, config, { run, head: job.head, cwd: job.cwd, throttle: this.githubThrottle })), 20_000, "pr lookup")) ?? null;
        job.ok = true;
      } catch (error) {
        job.error = error;
      }
    });
    for (const job of list) {
      if (job.ok) this.branchLookups.set(job.cacheKey, { ref: job.ref, at: now, head: job.head });
      else sourceErrors.prLookup = clampText(job.error?.message, 200);
      const ref = job.ok ? job.ref : job.cached?.ref;
      for (const thread of job.threads) {
        if (ref && !isStaleMergedBranchPr(thread, ref)) withBranchRef(thread, ref);
        else if (job.ok || (ref && isStaleMergedBranchPr(thread, ref))) noPr(thread);
      }
    }
  }

  // A thread linking several PRs is about the newest open one: a merged PR
  // it linked before is done. Each thread's newest MAX_PR_CANDIDATES are
  // read for state only; a number GitHub says is no PR is dropped. With
  // nothing open, or GitHub unreadable, the newest stays first. A Conductor
  // chat that created a PR is read even for one (pickConductorPr): its
  // branch PR may lead, or the one it created may be no PR. GitHub
  // unreadable, it keeps the last pick (keepConductorPr).
  async preferOpenPrs(inScope, config, run) {
    if (this.skip.github) return;
    const conductorOwn = (thread) => thread.kind === "conductor" && (thread.createdPrRefs?.length ?? 0) > 0;
    const several = inScope.filter((thread) => conductorOwn(thread) || (thread.prRefs?.length ?? 0) > 1);
    const candidatesOf = (thread) => (conductorOwn(thread) ? [thread.branchPrRef, ...thread.createdPrRefs.slice(0, MAX_PR_CANDIDATES)] : [...thread.prRefs.slice(0, MAX_PR_CANDIDATES), thread.branchPrRef]);
    const wanted = [...new Set(several.flatMap(candidatesOf))]
      .filter((ref) => parsePrRef(ref) && !this.mergedPrs.has(ref));
    let states = new Map();
    // States the PR cache checked this poll stand; only the rest are asked.
    const cache = this.prReadCacheFor(config);
    const known = new Map();
    for (const ref of wanted) {
      const state = cache?.recentState(ref);
      if (state !== undefined) known.set(ref, state);
    }
    if (known.size) this.usage.api("github", { cached: known.size, caller: "scan:lite-cached" });
    const ask = wanted.filter((ref) => !known.has(ref));
    if (!ask.length) states = known;
    else {
      try {
        const fetch = this.deps.fetchPrStateLite ?? github.fetchPrStateLite;
        states = (await withTimeout(Promise.resolve(fetch(ask, config, { run, throttle: this.githubThrottle })), SOURCE_TIMEOUT_MS, "github")) ?? new Map();
        if (cache) for (const [ref, state] of states) cache.noteState(ref, state);
        for (const [ref, state] of known) states.set(ref, state);
      } catch {
        for (const thread of several) if (conductorOwn(thread)) keepConductorPr(thread, this.conductorPicks.get(thread.key));
        return;
      }
    }
    const picks = new Map();
    for (const [ref, pr] of states) if (pr?.state === "MERGED") this.mergedPrs.add(ref);
    if (this.mergedPrs.size > MAX_MERGED_KEPT) this.mergedPrs = new Set([...this.mergedPrs].slice(-MAX_MERGED_KEPT / 2));
    for (const thread of several) {
      const candidates = [...new Set([...thread.prRefs.slice(0, MAX_PR_CANDIDATES), thread.branchPrRef].filter(Boolean))];
      const state = (ref) => (this.mergedPrs.has(ref) ? "MERGED" : states.has(ref) ? (states.get(ref)?.state ?? null) : undefined);
      if (conductorOwn(thread)) {
        pickConductorPr(thread, state);
        if (thread.prRefs[0]) picks.set(thread.key, thread.prRefs[0]);
        continue;
      }
      const open = candidates.find((ref) => state(ref) === "OPEN");
      // null: GitHub answered that the number is no PR.
      const kept = thread.prRefs.filter((ref) => state(ref) !== null);
      thread.prRefs = open ? [open, ...kept.filter((ref) => ref !== open)] : kept;
    }
    this.conductorPicks = picks;
  }

  // The thread's PR read again right before a nudge: one merged or closed
  // since the scan cancels it (monrovia was told #7589 was not ready 2 s
  // after it merged), and so does a nudge about a PR already settled
  // (madrid heard about #7586's BuildBot3 run 76 min after it merged).
  // Null to send; an unreadable PR sends as the scan decided.
  async prSettledBeforeSend(thread, pr, decision) {
    const ref = pr?.ref ?? thread?.prRefs?.[0] ?? null;
    const parsed = parsePrRef(ref);
    if (!parsed || this.skip.github || POST_MERGE_PLAYBOOKS.has(decision.playbook)) return null;
    let fresh;
    try {
      const fetch = this.deps.fetchPrStateLite ?? github.fetchPrStateLite;
      fresh = (await withTimeout(Promise.resolve(fetch([ref], this.config, { run: this.deps.run ?? runCommand, throttle: this.githubThrottle })), PRE_SEND_PR_MS, "github"))?.get(ref);
    } catch {
      return null;
    }
    if (!SETTLED_PR_STATES.has(fresh?.state)) return null;
    this.recordPrOutcome(ref, { state: fresh.state, mergedAt: fresh.mergedAt ?? null, closedAt: fresh.closedAt ?? null }, { via: "poll" });
    const since = !SETTLED_PR_STATES.has(pr?.state);
    const about = PR_PLAYBOOKS.has(decision.playbook)
      || (!NOT_ABOUT_PR_PLAYBOOKS.has(decision.playbook) && new RegExp(`#${parsed.number}\\b`).test(String(decision.message ?? "")));
    const reviewedPostMerge = decision.playbook === "idle-report" && decision.requiresJudge === true
      && decision.judged === true && pr?.state === "MERGED" && fresh.state === "MERGED";
    if (!since && (!about || reviewedPostMerge)) return null;
    return `#${parsed.number} ${fresh.state.toLowerCase()}${since ? " since the scan" : ""}`;
  }

  // The PR read cache (pr-read-cache.js), on by default (config.github
  // .prCache) when there is a change signal to trust: the real GitHub reader
  // or an injected probe reader. A caller that injects only the full reader
  // reads every PR in full every scan, as before.
  prReadCacheFor(config = this.config) {
    const gh = config?.github;
    if (!gh?.prCache) return null;
    if (this.deps.fetchPrStates && !this.deps.fetchPrProbes) return null;
    this._prReadCache ??= new PrReadCache({ now: () => this.now(), pollMs: gh.pollMs, idleProbeMs: gh.idleProbeMs, sparseMs: gh.sparseMs, sparseMax: gh.sparseMax });
    return this._prReadCache;
  }

  // fetchPrs through the cache: a scan serves PRs whose read still stands,
  // probes the due ones cheaply, and reads in full only new PRs, probed
  // changes and a bounded sparse catch-up. A ref GitHub could not answer is
  // unread, exactly as a full read every scan would leave it.
  async fetchPrsCached(cache, refs, config, run, sourceErrors, unread, { waiting = new Set(), at = this.now() } = {}) {
    const throttle = this.githubThrottle;
    const plan = cache.plan(refs, { waiting, force: Boolean(this.forcePrProbe) });
    const out = new Map(plan.serve);
    const ask = [...new Set([...plan.probe, ...plan.full])];
    if (plan.serve.size) this.usage.api("github", { cached: plan.serve.size, caller: "scan:cached" });
    const cooling = throttle.blocking({ background: true });
    // GitHub evidence counts as live while it is within the poll policy:
    // waiting PRs (every merge card's among them) are checked every pollMs,
    // others every idleProbeMs; a scan's interval of slack on top.
    const staleAfterMs = (plan.waitingCount ? cache.pollMs : cache.idleProbeMs) + 2 * this.scanIntervalMs;
    if (!ask.length) {
      // Nothing due: the source stays as of GitHub's last real answer, never
      // stamped now (its cards say "as of" once that is outside the policy).
      if (!cooling && Number.isFinite(cache.lastCheckAt)) {
        this.sourceHealth.ok("github", { at: cache.lastCheckAt, staleAfterMs, detail: `${plan.serve.size} PR${plan.serve.size === 1 ? "" : "s"} unchanged since the last GitHub check` });
      }
      return out;
    }
    if (cooling) {
      sourceErrors.github = clampText(cooling.message, 200);
      for (const ref of ask) unread.add(ref);
      this.usage.api("github", { held: 1, caller: "scan" });
      return out;
    }
    const lookup = (map, ref) => {
      if (map.has(ref)) return map.get(ref);
      const parsed = parsePrRef(ref);
      const key = parsed ? prRefKey(parsed.repo, parsed.number) : ref;
      return map.has(key) ? map.get(key) : undefined;
    };
    let answered = 0;
    try {
      const full = [...plan.full];
      if (plan.probe.length) {
        const probeUnread = new Set();
        const probeFn = this.deps.fetchPrProbes ?? github.fetchPrProbes;
        const probes = (await withTimeout(Promise.resolve(probeFn(plan.probe, config, { run, unread: probeUnread, throttle })), SOURCE_TIMEOUT_MS, "github")) ?? new Map();
        const byRef = new Map();
        for (const ref of plan.probe) {
          const probe = lookup(probes, ref);
          if (probeUnread.has(ref) || probe === undefined) { unread.add(ref); continue; }
          byRef.set(ref, probe);
        }
        const moved = new Set(cache.changed(byRef));
        for (const [ref, probe] of byRef) {
          answered += 1;
          if (probe === null) { cache.forget(ref); continue; }
          if (moved.has(ref)) { full.push(ref); continue; }
          out.set(ref, cache.get(ref).pr);
          setBounded(this.prReadAt, ref, at);
        }
        // The sparse catch-up rides a poll that asked GitHub anyway.
        full.push(...cache.sparse(refs, new Set([...full, ...unread])));
      }
      if (full.length) {
        const fullUnread = new Set();
        const fetch = this.deps.fetchPrStates ?? github.fetchPrStates;
        const read = (await withTimeout(Promise.resolve(fetch([...new Set(full)], config, { run, unread: fullUnread, throttle })), SOURCE_TIMEOUT_MS, "github")) ?? new Map();
        for (const ref of new Set(full)) {
          const pr = lookup(read, ref);
          if (pr) {
            answered += 1;
            cache.store(ref, pr);
            out.set(ref, pr);
            setBounded(this.prReadAt, ref, at);
          } else if (fullUnread.has(ref)) {
            // A sparse refresh that failed keeps the read its probe just confirmed.
            if (!out.has(ref)) unread.add(ref);
          } else {
            answered += 1;
            cache.forget(ref);
            out.delete(ref);
          }
        }
      }
      const held = throttle.blocking({ background: true });
      const missing = ask.filter((ref) => unread.has(ref)).length;
      if (held && missing) this.sourceHealth.paused("github", FRESHNESS_REASONS.GITHUB_QUOTA, { detail: "GraphQL budget ran out during this scan", nextRetryAt: held.until ?? null, at });
      else if (missing && !answered) this.sourceHealth.error("github", { detail: "GitHub answered no PR this scan", nextRetryAt: new Date(at + this.scanIntervalMs).toISOString(), at });
      else if (missing) {
        this.sourceHealth.ok("github", { at, staleAfterMs });
        this.sourceHealth.error("github", { detail: `${missing} of ${ask.length} PRs unread this scan; their cards show their last read`, nextRetryAt: new Date(at + this.scanIntervalMs).toISOString(), at });
      } else this.sourceHealth.ok("github", { at, staleAfterMs });
      return out;
    } catch (error) {
      sourceErrors.github = clampText(error?.message, 200);
      for (const ref of ask) { unread.add(ref); if (!plan.serve.has(ref)) out.delete(ref); }
      const held = throttle.blocking({ background: true });
      if (held) this.sourceHealth.paused("github", FRESHNESS_REASONS.GITHUB_QUOTA, { detail: "GraphQL budget used up", nextRetryAt: held.until ?? null, at });
      else this.sourceHealth.error("github", { detail: sourceErrors.github, nextRetryAt: new Date(at + this.scanIntervalMs).toISOString(), at });
      return out;
    }
  }

  async fetchPrs(inScope, config, run, sourceErrors, unread = new Set(), extraRefs = [], { waiting = new Set() } = {}) {
    if (this.skip.github) return new Map();
    const at = this.now();
    // GitHub's limit is used up (or nearly): this scan does not ask, and says
    // so, instead of failing each PR one by one. Last settled reads stand.
    // The pause is shown whether or not this scan had PRs to read.
    const cooling = this.githubThrottle.blocking({ background: true });
    if (cooling) {
      const detail = cooling.kind === "low-budget" ? `${cooling.remaining ?? "few"} points left; kept for your own actions` : cooling.kind === "secondary" ? "GitHub asked this account to slow down" : "GraphQL budget used up";
      this.sourceHealth.paused("github", FRESHNESS_REASONS.GITHUB_QUOTA, { detail, nextRetryAt: cooling.until ?? null, at });
    }
    const refs = [...new Set([...inScope.map((thread) => thread.prRefs?.[0]), ...extraRefs].filter((ref) => parsePrRef(ref)))];
    if (!refs.length) {
      if (!cooling) this.sourceHealth.ok("github", { at, detail: "no PRs to read" });
      return new Map();
    }
    const cache = this.prReadCacheFor(config);
    if (cache) return this.fetchPrsCached(cache, refs, config, run, sourceErrors, unread, { waiting, at });
    if (cooling) {
      sourceErrors.github = clampText(cooling.message, 200);
      for (const ref of refs) unread.add(ref);
      this.usage.api("github", { held: 1 });
      return new Map();
    }
    try {
      const fetch = this.deps.fetchPrStates ?? github.fetchPrStates;
      const read = (await withTimeout(Promise.resolve(fetch(refs, config, { run, unread, throttle: this.githubThrottle })), SOURCE_TIMEOUT_MS, "github")) ?? new Map();
      // A throttle met mid-read is a quota pause, not a broken source.
      const held = this.githubThrottle.blocking({ background: true });
      if (held && unread.size) this.sourceHealth.paused("github", FRESHNESS_REASONS.GITHUB_QUOTA, { detail: "GraphQL budget ran out during this scan", nextRetryAt: held.until ?? null, at });
      else if (unread.size && unread.size >= refs.length) this.sourceHealth.error("github", { detail: "GitHub answered no PR this scan", nextRetryAt: new Date(at + this.scanIntervalMs).toISOString(), at });
      else if (unread.size) {
        // Partly read: the PRs GitHub answered are current, the rest keep
        // their last read and say so on their cards (prReadAt).
        this.sourceHealth.ok("github", { at });
        this.sourceHealth.error("github", { detail: `${unread.size} of ${refs.length} PRs unread this scan; their cards show their last read`, nextRetryAt: new Date(at + this.scanIntervalMs).toISOString(), at });
      } else this.sourceHealth.ok("github", { at });
      for (const ref of refs) if (!unread.has(ref)) setBounded(this.prReadAt, ref, at);
      return read;
    } catch (error) {
      sourceErrors.github = clampText(error?.message, 200);
      for (const ref of refs) unread.add(ref);
      const held = this.githubThrottle.blocking({ background: true });
      if (held) this.sourceHealth.paused("github", FRESHNESS_REASONS.GITHUB_QUOTA, { detail: "GraphQL budget used up", nextRetryAt: held.until ?? null, at });
      else this.sourceHealth.error("github", { detail: sourceErrors.github, nextRetryAt: new Date(at + this.scanIntervalMs).toISOString(), at });
      return new Map();
    }
  }

  // MERGED and CLOSED are final. A ref GitHub could not answer this tick
  // keeps its last settled read, so an ask its merge settled is not raised
  // again as a new question. Only refs linked this tick stay remembered.
  // The verified outcomes are also persisted (terminal-prs.js): a restart,
  // or a read GitHub made before a merge that arrives after it, never
  // brings a merged PR's card back.
  withSettledPrs(prs, unread) {
    const out = new Map(prs);
    const kept = new Map();
    for (const [ref, pr] of prs) {
      if (SETTLED_PR_STATES.has(pr?.state)) {
        this.store.recordTerminalPr(ref, { state: pr.state, mergedAt: pr.mergedAt ?? null, closedAt: pr.closedAt ?? null, headOid: pr.headOid ?? null, createdAt: pr.createdAt ?? null, via: "poll" });
        // The read as the folded ledger has it (an out-of-order CLOSED read
        // never undoes a merge or a later closure).
        const settled = reconcileTerminalRead(ref, this.store.terminalPr(ref), pr);
        kept.set(ref, settled);
        out.set(ref, settled);
        continue;
      }
      // An OPEN read: only a reopen after a close lifts that close; a merge stands.
      if (pr?.state === "OPEN") this.store.recordTerminalPr(ref, { state: "OPEN", updatedAt: pr.updatedAt ?? null });
      const entry = this.store.terminalPr(ref);
      // Only an outcome with a known time stands in for a read: settledAsk
      // reads an unknown time as "after the ask" (merge cards are refused
      // by the store either way).
      if (entry && (entry.mergedAt || entry.closedAt)) {
        const view = terminalPrView(ref, entry, pr);
        out.set(ref, view);
        if (SETTLED_PR_STATES.has(view?.state)) kept.set(ref, view);
      }
    }
    for (const ref of unread) {
      const entry = this.store.terminalPr(ref);
      const last = this.settledPrs.get(ref) ?? (entry && (entry.mergedAt || entry.closedAt) ? terminalPrView(ref, entry, null) : null);
      if (!last) continue;
      kept.set(ref, last);
      out.set(ref, last);
    }
    this.settledPrs = kept;
    return out;
  }

  surfaceNudgeCapQuestion(threadKey, { target = null, count = 0, maxPerDay = DEFAULT_MAX_NUDGES_PER_THREAD_PER_DAY, playbook = null, asked = null } = {}) {
    if (!threadKey) return null;
    const capDedupeKey = `nudge-cap:${threadKey}`;
    asked?.add?.(capDedupeKey);
    const hasOpenCapAsk = this.store.openQuestions().some((q) =>
      q.dedupeKey === capDedupeKey || q.dedupeKey === `cap:${threadKey}`
    );
    if (hasOpenCapAsk) return null;
    const thread = target ?? this.lastThreads?.get?.(threadKey) ?? this.knownThreads?.get?.(threadKey) ?? { key: threadKey };
    const label = threadLabel(thread);
    return this.store.upsertQuestion({
      dedupeKey: capDedupeKey,
      kind: "stuck",
      threadKey,
      prRef: thread?.prRefs?.[0] ?? null,
      title: `${label}: paused auto-nudges (${count}/${maxPerDay} in 24h)`,
      body: `Auto-nudges paused after ${count}/${maxPerDay} attempts in the last 24h. Resume to reset the daily cap, or mute this thread for 24h.`,
      options: ["resume", "mute 24h"],
      playbook: playbook ?? null,
      meta: {
        nudgeCap: "true",
        nudgeCount24h: String(count),
        maxNudgesPerDay: String(maxPerDay)
      }
    });
  }

  async act(decisions, { mode, byKey, manager, started, config, items = [], prs = new Map(), unreadPrs = new Set(), unknownKinds = new Set(), unknownPrefixes = [], cappedKinds = new Set(), cardScanned = new Set(), deferUi = false, skipReview = false, storageUnknown = false, deferred = new Set(), threadFacts = new Map() }) {
    const store = this.store;
    const fromFailedSource = (keys) => keys.some((key) => unknownKinds.has(String(key ?? "").split(":")[0]) || unknownPrefixes.some((prefix) => String(key ?? "").startsWith(prefix)));
    // A thread whose git read or PR fetch failed this tick is unknown too: its
    // PR question must not close now and come back as a new push next tick.
    const gitUnknown = new Set(items.filter((item) => item.gitUnreadable || item.prUnreadable).map(({ thread }) => thread.key));
    const historyUnknown = new Set([...byKey.values()].filter((thread) => thread?.excluded === "history-unavailable").map((thread) => thread.key));
    // A thread a capped scan deferred or whose history read is still pending was not reassessed either.
    const unknown = (keys) => fromFailedSource(keys) || keys.some((key) => gitUnknown.has(key) || historyUnknown.has(key) || deferred.has(key));
    // With no settled read remembered (a fresh start), an unread PR cannot
    // tell a merge that settled an ask from a live one: an ask the
    // supervisor already closed waits for GitHub instead of coming back.
    const prUnknown = new Set(items.filter((item) => item.prUnreadable).map(({ thread }) => thread.key));
    const at = new Date(started).toISOString();
    const asked = new Set();
    const openActions = store.actions(config.limits.maxActionsKept).filter((action) => OPEN_ACTION.has(action.status));
    const seenActions = new Set();
    let sends = 0;
    // Threads a send was tried for this tick, whatever the outcome.
    const attempted = new Set();
    // One app thread can back two fleet threads (a Conductor session and the
    // Codex thread it hosts): type into it at most once per tick.
    const typedInto = new Set();
    const autoAnsweredThreads = new Set();

    // Auto-failover quota-exhausted, overloaded (503/capacity), provider-auth,
    // or logged-out Paseo AND native Coding sessions onto a healthy model or
    // alternate provider.
    this._lastTickRemediation = new Map();
    const failedOverKeys = new Set();
    const failoverAsks = [];
    if (this.mode === "auto") {
      // Allow live idle threads to expire stale unconfirmed receipt holds
      // after cooldown before policy/delivery evaluation.
      try {
        for (const key of store.retryUndelivered(started, { threadsByKey: byKey })) {
          store.recordAction({ kind: "nudge", playbook: "delivery-retry", threadKey: key, status: "done", reason: "stale delivery hold expired after live idle confirmation; Supervisor resumes automatically" });
        }
      } catch { /* best-effort */ }

      let failoversThisTick = 0;
      let cachedProxyHealth = null;
      const getProxyHealthOnce = async () => {
        if (cachedProxyHealth) return cachedProxyHealth;
        cachedProxyHealth = await probeProxyAvailableProviders({
          env: this.deps?.env ?? process.env,
          fetchImpl: this.deps?.fetchImpl ?? globalThis.fetch
        });
        return cachedProxyHealth;
      };
      this._recordedFailureSigs ??= new Set();

      for (const { thread, classified, pr: itemPr, prUnreadable: itemPrUnreadable } of items) {
        if (!thread?.key || !["paseo", "coding"].includes(thread.kind) || thread.excluded || thread.archived) continue;
        // A watch-only session or background subagent owned by a parent agent
        // is never resumed or promoted into a top-level failover chat.
        if (thread.watchOnly || thread.meta?.isSubagent || thread.meta?.paseoBackground || thread.meta?.parentAgentId) continue;
        // Never failover a session whose PR is already merged/closed.
        if (itemPr && ["MERGED", "CLOSED"].includes(String(itemPr.state ?? "").toUpperCase())) continue;
        // Remote Paseo hosts owned by an active peer supervisor stay hands-off.
        if (!allowsAutonomousPaseoAction(thread, config, this.runtime)) continue;
        if (store.mutedUntil(thread.key) || this.ownerDirective({ ...thread, prRef: itemPr?.ref }, "act")) continue;
        if (classified?.state !== "infra-blocked") continue;
        const infraKind = String(classified?.infraKind ?? "");
        const errTextForOverload = String(thread.error?.text ?? classified?.reason ?? "");
        const sig = failoverSignature(thread);
        const errorAtMs = Date.parse(thread.error?.at ?? thread.lastAgentAt ?? thread.lastActivityAt ?? "") || 0;
        const rawProv = String(thread.meta?.provider ?? "").trim().toLowerCase();
        const curProv = rawProv.split("/")[0] || inferProviderFamilyFromModel(thread.meta?.model) || null;
        const curMod = String(thread.meta?.model ?? "").trim() || rawProv.split("/").slice(1).join("/").trim() || null;
        const planOnly = thread.kind === "coding" && (this.deps.env ?? process.env).OPENAGI_DIRECT_CODEX_CHATGPT_ONLY === "1";
        if (planOnly && !(infraKind === "provider-auth" && thread.error?.rejectedSeq)) continue;

        // Record fresh 503/overload/capacity/auth failures into proxy-health sliding-window telemetry.
        const explicitCapacityRejection = infraKind === "overloaded"
          && /\bselected model is at capacity\b|\bmodel is (?:currently )?at capacity\b|\bmodel_capacity_exhausted\b|\bserver_is_overloaded\b|\bservice_unavailable_error\b|Our servers are currently overloaded|503\s+Service\s+Unavailable/i.test(errTextForOverload);
        if ((infraKind === "overloaded" || infraKind === "provider-auth") && curMod) {
          const teleSig = `${thread.key}|${sig}`;
          if (!this._recordedFailureSigs.has(teleSig)) {
            this._recordedFailureSigs.add(teleSig);
            if (this._recordedFailureSigs.size > 500) {
              this._recordedFailureSigs.delete(this._recordedFailureSigs.values().next().value);
            }
            const failKind = infraKind === "provider-auth"
              ? "auth_unavailable"
              : (explicitCapacityRejection ? "capacity" : "overloaded");
            recordModelTransientFailure(curProv, curMod, failKind, errorAtMs > 0 ? errorAtMs : started);
          }
        }

        const ledgerForFailover = store.ledgerFor(thread.key);
        const overloadedAttempts = Number(ledgerForFailover?.attemptsWithoutProgress ?? 0);
        const policyStillBackingOff = decisions.some((d) => d.threadKey === thread.key && (d.action === "wait" || d.action === "nudge"));
        let hasHealthyAlternate = false;
        if (infraKind === "overloaded" && explicitCapacityRejection && overloadedAttempts < 1) {
          const ph = await getProxyHealthOnce();
          if (ph?.checked) {
            const alt = pickHealthyProviderAndModel({
              failedProvider: curProv,
              failedModel: curMod,
              proxyHealth: ph,
              preferences: store.preferences(),
              now: started
            });
            if (alt && (alt.provider !== curProv || alt.model !== curMod)) {
              hasHealthyAlternate = true;
            }
          }
        }
        const exhaustedOverload = infraKind === "overloaded"
          && (
            decisions.some((d) => d.threadKey === thread.key && d.action === "ask-user" && d.question?.kind === "stuck")
            || overloadedAttempts >= 1
            || (explicitCapacityRejection && (!policyStillBackingOff || hasHealthyAlternate))
          );

        // Provider-auth auto-failover:
        // (a) Codex Ultrafast -> downgrade serviceTier to priority on Paseo
        // (b) Exhausted/unavailable provider family while another provider family is confirmed healthy on proxy
        const serviceTier = String(thread.meta?.settings?.serviceTier ?? "").trim().toLowerCase();
        const isCodexUltrafastAuth = infraKind === "provider-auth"
          && thread.kind === "paseo"
          && serviceTier === "ultrafast"
          && (curProv === "codex" || /\bproviders?=codex\b/i.test(errTextForOverload));
        let canAutoFailoverProviderAuth = planOnly;
        if (!planOnly && infraKind === "provider-auth" && !isCodexUltrafastAuth) {
          const ph = await getProxyHealthOnce();
          if (ph?.checked) {
            const alt = pickHealthyProviderAndModel({
              failedProvider: curProv,
              failedModel: curMod,
              proxyHealth: ph,
              preferences: store.preferences(),
              forceCrossProvider: true,
              now: started
            });
            if (alt && !alt.sameProvider) canAutoFailoverProviderAuth = true;
          }
        }

        if (
          !["usage-limit", "session-limit", "model-limit", "logged-out"].includes(infraKind)
          && !exhaustedOverload
          && !isCodexUltrafastAuth
          && !canAutoFailoverProviderAuth
        ) continue;

        const resetAtMs = Date.parse(thread.error?.resetAt ?? "");
        if (Number.isFinite(resetAtMs) && resetAtMs > started && resetAtMs - started <= 20 * MIN) continue;
        // Transient rate-limit notices without a long reset window should retry
        // the existing chat via policy backoff instead of spawning a new chat.
        const errTextForLimit = String(thread.error?.text ?? classified?.reason ?? "");
        const isTransientRateLimit = ["usage-limit", "session-limit"].includes(infraKind)
          && !Number.isFinite(resetAtMs)
          && /\brate[_ -]?limit\b|\btoo many requests\b|\b429\b/i.test(errTextForLimit)
          && !/\b(?:weekly|daily|monthly|5[- ]?hour|session|usage)\s+limit\b|\bquota\b|\bcap\b/i.test(errTextForLimit);
        if (isTransientRateLimit) continue;
        // Already handed off for this same failure: the replacement owns the
        // work now, even after the old session's mute expires.
        if (store.providerFailoverFor(thread.key)?.failureSig === sig) continue;
        // Never auto-failover stale historical error sessions (> 24h old)
        // unless they actively own an unfinished, unpaused ActiveWork goal.
        const activeGoal = this.activeWork.findActiveGoalForThread(thread.key, thread.prRefs?.[0] ?? null);
        if (activeGoal && (activeGoal.state === "done" || activeGoal.outcomeVerified === true)) continue;
        if (errorAtMs > 0 && started - errorAtMs > AUTO_FAILOVER_MAX_AGE_MS && !goalAcceptsAutoContinuation(activeGoal, started)) continue;

        if (failoversThisTick >= 2) {
          if (planOnly) continue;
          this._lastTickRemediation.set(thread.key, {
            status: "switching_model",
            queued: true,
            action: "queued_failover",
            fromProvider: curProv,
            fromModel: curMod,
            summary: "Queued for automatic model/provider failover next tick (per-tick failover cap reached)",
            at
          });
          continue;
        }

        // (a) Codex Ultrafast provider-auth downgrade on Paseo: switch serviceTier -> priority/default & resume.
        if (isCodexUltrafastAuth) {
          this._autoUltrafastCooldown ??= new Map();
          const ultraKey = `${thread.key}|${sig}`;
          if ((this._autoUltrafastCooldown.get(ultraKey) ?? 0) <= started) {
            this._autoUltrafastCooldown.set(ultraKey, started + 30 * MIN);
            try {
              const read = await this.paseoSessionSettings(thread.key);
              const choices = Array.isArray(read?.settings?.supported?.serviceTier) ? read.settings.supported.serviceTier : [];
              const selectable = (tierId) => choices.find((item) => item?.id === tierId && item?.selectable !== false)?.id ?? null;
              const targetTier = selectable("priority") ?? selectable("default");
              if (read?.ok && targetTier) {
                const applied = await this.updatePaseoSessionSettings(thread.key, {
                  confirmed: true,
                  targetFingerprint: read.settings.targetFingerprint,
                  serviceTier: targetTier
                });
                if (applied?.ok) {
                  const resumeMsg = targetTier === "priority" ? SWITCHED_FAST_DELIVERY : SWITCHED_NORMAL_DELIVERY;
                  const sent = await this.executor.deliver({
                    thread,
                    route: "paseo-send",
                    message: resumeMsg,
                    playbook: "auto-tier-downgrade",
                    actionId: null
                  }).catch(() => null);
                  if (sent && ["sent", "queued"].includes(String(sent.status ?? ""))) {
                    failoversThisTick += 1;
                    sends += 1;
                    failedOverKeys.add(thread.key);
                    autoAnsweredThreads.add(thread.key);
                    this._lastTickRemediation.set(thread.key, {
                      status: "switching_model",
                      action: "tier_downgrade",
                      fromProvider: curProv,
                      fromModel: curMod,
                      toProvider: curProv,
                      toModel: curMod,
                      summary: `Auto-downgraded Codex serviceTier ultrafast -> ${targetTier} and resumed`,
                      at
                    });
                    store.recordAction({
                      kind: "nudge",
                      playbook: "auto-tier-downgrade",
                      threadKey: thread.key,
                      route: "paseo-send",
                      status: sent.status,
                      reason: `Auto-downgraded Codex serviceTier ultrafast -> ${targetTier} on provider-auth and resumed`,
                      at
                    });
                    continue;
                  }
                }
              }
            } catch { /* fall through to card if tier downgrade unavailable */ }
          }
          continue;
        }

        // Native `coding:*` auto-failover: switch model or provider in-place via
        // `recoverUnavailableModelSession` and resume the session.
        if (thread.kind === "coding") {
          this._autoModelFailoverCooldown ??= new Map();
          const codingFailoverKey = `${thread.key}|${sig}`;
          if ((this._autoModelFailoverCooldown.get(codingFailoverKey) ?? 0) > started) continue;
          this._autoModelFailoverCooldown.set(codingFailoverKey, started + AUTO_MODEL_FAILOVER_COOLDOWN_MS);
          const switched = planOnly
            ? await this.preparePlanRecovery(thread).catch(() => ({ ok: false, detail: "Could not verify exclusive access to this chat." }))
            : await this.recoverUnavailableModelSession(thread.key, curMod, {
              thread,
              forceCrossProvider: infraKind === "provider-auth" || infraKind === "logged-out"
            });
          if (planOnly) this._lastTickRemediation.set(thread.key, {
            status: "held", at,
            summary: switched.ok ? "Codex prepared. Delivery not confirmed; verify the queue before retrying." : switched.detail
          });
          if (switched?.ok) {
            const resumeMsg = buildModelRecoveryResumeMessage(switched);
            const sent = await this.executor.deliver({
              thread,
              route: "coding-send",
              message: resumeMsg,
              playbook: "auto-model-failover",
              actionId: null
            }).catch(() => null);
            if (sent && ["sent", "queued"].includes(String(sent.status ?? ""))) {
              failoversThisTick += 1;
              sends += 1;
              attempted.add(thread.key);
              failedOverKeys.add(thread.key);
              autoAnsweredThreads.add(thread.key);
              store.resetAttempts?.(thread.key);
              this._lastTickRemediation.set(thread.key, {
                status: "switching_model",
                action: "model_switch",
                fromProvider: switched.failedProvider || curProv || null,
                fromModel: switched.failedModel || curMod || null,
                toProvider: switched.provider || null,
                toModel: switched.model || null,
                summary: `Switched ${switched.failedProvider || curProv || "provider"}/${switched.failedModel || curMod || "model"} -> ${switched.provider}/${switched.model}; continuation ${sent.status}`,
                at
              });
              store.recordAction({
                kind: "nudge",
                playbook: "auto-model-failover",
                threadKey: thread.key,
                route: sent.route ?? "coding-send",
                status: sent.status,
                reason: `Auto-recovered coding chat (${infraKind}): ${switched.failedProvider || curProv || "provider"}/${switched.failedModel || curMod || "unknown"} -> ${switched.provider}/${switched.model}`,
                at
              });
            }
          }
          continue;
        }

        // Record host-level broken or capacity-exhausted catalog routes only
        // from fresh failures (anchored to `errorAtMs` so historical sessions
        // never re-blacklist a recovered model after TTL expiry).
        const brokenModelRoute = infraKind === "model-limit"
          && /\bunknown provider for model\b|\bmodel_not_found\b|\bunsupported model\b|\binvalid model\b|\bdoes not have access to model\b/i.test(errTextForLimit);
        if (brokenModelRoute || explicitCapacityRejection) {
          const parsedKey = parsePaseoThreadKey(thread.key);
          if (parsedKey?.serverId && curProv && curMod) {
            store.recordUnavailableModelRoute?.(parsedKey.serverId, curProv, curMod.toLowerCase(), {
              ...(explicitCapacityRejection && !brokenModelRoute ? { ttlMs: 15 * 60_000 } : {}),
              observedAt: errorAtMs > 0 ? errorAtMs : null,
              reason: errTextForLimit
            });
          }
        }
        // The continuation this session already has (the persisted link,
        // read by id) owns its work: reused when busy, sleeping or itself
        // limited; when its state is unknown nothing is created and the
        // owner is asked once.
        const failoverReason = thread.error?.text || classified.reason || "usage limit reached";
        const linked = await this.linkedFailoverContinuation(thread.key);
        if (linked.status !== "none") {
          const kept = await this.switchPaseoProvider(thread.key, { reason: failoverReason, linked });
          if (!kept?.ok) {
            failoverAsks.push(this.failoverBlockedAsk(thread, kept?.detail));
            this._lastTickRemediation.set(thread.key, {
              status: "needs_owner",
              exhausted: true,
              summary: clampText(kept?.detail || "Failover continuation blocked", 180),
              at
            });
          } else {
            this._lastTickRemediation.set(thread.key, {
              status: "switching_model",
              action: "provider_failover",
              fromProvider: curProv,
              fromModel: curMod,
              toProvider: kept.toProvider ?? String(kept.provider ?? "").split("/")[0] ?? null,
              toModel: kept.toModel ?? (String(kept.provider ?? "").split("/").slice(1).join("/") || null),
              newKey: kept.newKey ?? null,
              summary: clampText(kept.detail || `Continued in ${kept.newKey || "alternate session"}`, 180),
              at
            });
          }
          failedOverKeys.add(thread.key);
          autoAnsweredThreads.add(thread.key);
          continue;
        }
        // Hard chain-hop cap: never allow an infinite failover ping-pong storm
        // (e.g., two broken models oscillating every minute). After 2 automatic
        // hops within 6h, stop spawning unless the owner explicitly approved
        // continuing via "keep going" (`linked.approved === true`).
        const chainInfo = store.failoverChainInfo?.(thread.key) ?? { recentHops: 0 };
        if (chainInfo.recentHops >= 2 && linked.approved !== true) {
          failoverAsks.push(this.failoverBlockedAsk(thread, `automatic failover stopped after ${chainInfo.recentHops} hops in 6h to prevent chat spam`));
          this._lastTickRemediation.set(thread.key, {
            status: "needs_owner",
            exhausted: true,
            recentHops: chainInfo.recentHops,
            summary: `Automatic failover stopped after ${chainInfo.recentHops} hops in 6h`,
            at
          });
          failedOverKeys.add(thread.key);
          autoAnsweredThreads.add(thread.key);
          continue;
        }
        // If a live continuation session on an alternate provider already exists
        // in this scan (e.g. from another host or before a state reset), adopt it
        // instead of creating a duplicate "Continue ..." session.
        const existingContinuation = findExistingFailoverContinuation(thread, items, store.failoverAncestors(thread.key));
        if (existingContinuation) {
          this.adoptFailoverContinuation(thread, {
            newKey: existingContinuation.key,
            provider: existingContinuation.meta?.provider || null,
            title: existingContinuation.title || null,
            state: existingContinuation.agentStatus === "running" ? "busy" : (existingContinuation.meta?.paseoClosed ? "sleeping" : "idle"),
            sig,
            reason: failoverReason,
            via: "this scan"
          });
          this._lastTickRemediation.set(thread.key, {
            status: "switching_model",
            action: "provider_failover",
            fromProvider: curProv,
            fromModel: curMod,
            toProvider: String(existingContinuation.meta?.provider ?? "").split("/")[0] || null,
            toModel: existingContinuation.meta?.model || null,
            newKey: existingContinuation.key,
            summary: `Adopted existing continuation ${existingContinuation.key}`,
            at
          });
          failedOverKeys.add(thread.key);
          autoAnsweredThreads.add(thread.key);
          continue;
        }
        const switched = await this.switchPaseoProvider(thread.key, { reason: failoverReason, linked });
        if (switched?.ok) {
          if (!switched.reused) {
            failoversThisTick += 1;
            sends += 1;
          }
          this._lastTickRemediation.set(thread.key, {
            status: "switching_model",
            action: switched.inPlace ? "model_switch" : "provider_failover",
            fromProvider: switched.fromProvider ?? curProv,
            fromModel: switched.fromModel ?? curMod,
            toProvider: switched.toProvider ?? String(switched.provider ?? "").split("/")[0] ?? null,
            toModel: switched.toModel ?? (String(switched.provider ?? "").split("/").slice(1).join("/") || null),
            newKey: switched.newKey ?? null,
            summary: clampText(switched.detail || `Switched to ${switched.provider || switched.newKey || "alternate model"}`, 180),
            at
          });
          failedOverKeys.add(thread.key);
          autoAnsweredThreads.add(thread.key);
        } else if (switched?.ambiguous || switched?.unconfirmed) {
          // Paseo could not prove there is no continuation (a list error, a
          // partial list, an unconfirmed earlier create): nothing is
          // created, and the owner hears it once.
          failoverAsks.push(this.failoverBlockedAsk(thread, switched.detail));
          this._lastTickRemediation.set(thread.key, {
            status: "needs_owner",
            exhausted: true,
            summary: clampText(switched.detail || "Provider failover blocked", 180),
            at
          });
          failedOverKeys.add(thread.key);
        }
      }
    }

    // Dead failed-over source sessions never re-open "Switch model?" / limit /
    // error cards once their 12h mute expires unless the owner spoke there after
    // the failover. Retire any lingering open limit/error/stuck cards for them.
    const isSupersededByFailover = (threadKey) => {
      if (!threadKey) return null;
      const link = store.providerFailoverFor?.(threadKey) ?? null;
      if (!link?.newKey || link.newKey === threadKey) return null;
      const src = byKey.get(threadKey) ?? this.knownThreads.get(threadKey) ?? null;
      const linkMs = Date.parse(link.at ?? "");
      const ownerMs = Date.parse(src?.lastUserAt ?? "");
      if (Number.isFinite(linkMs) && Number.isFinite(ownerMs) && ownerMs > linkMs) return null;
      return link;
    };
    const isPassiveWaitOnlyQuestion = (q) => {
      if (!q || q.kind !== "agent-ask" || q.mergeAsk || q.risky) return false;
      const opts = Array.isArray(q.options) ? q.options.map((o) => String(o ?? "").trim()).filter(Boolean) : [];
      if (!opts.length) return false;
      const passiveOpt = (o) => /^(?:wait(?:\s+(?:for|on|until)\b.*)?|keep\s+waiting|open\s+thread|later|dismiss|got\s+it)$/i.test(o);
      if (!opts.every(passiveOpt)) return false;
      const explicitWaitOpt = opts.some((o) => /^(?:wait\s+(?:for|on|until)\s+\S|keep\s+waiting\b)/i.test(o));
      if (explicitWaitOpt) return true;
      return opts.some((o) => /^wait$/i.test(o))
        && /\b(?:wait(?:ing)?\s+(?:for|on|until)\b|keep\s+waiting\b)/i.test(String(q.title ?? ""));
    };
    for (const decision of decisions) {
      if (decision.action !== "ask-user" || !decision.question) continue;
      if (["limit", "session-error", "stuck"].includes(decision.question.kind)) {
        const link = isSupersededByFailover(decision.threadKey);
        if (link) failedOverKeys.add(decision.threadKey);
      }
    }
    for (const openQ of store.openQuestions()) {
      const allKeys = openQ.threadKey
        ? [openQ.threadKey]
        : (Array.isArray(openQ.threadKeys) ? openQ.threadKeys.filter(Boolean) : []);
      if (allKeys.length && ["limit", "session-error", "stuck"].includes(openQ.kind)) {
        const links = allKeys.map((k) => isSupersededByFailover(k));
        if (links.every(Boolean)) {
          const targets = [...new Set(links.map((l) => l.newKey))].slice(0, 3).join(", ");
          store.resolveQuestion(openQ.id, `provider failover already continued in ${targets}`);
          this.resolveOutreach(openQ, "failover", "acted");
          continue;
        }
      }
      if ((!openQ.threadKey || !deferred.has(openQ.threadKey)) && isPassiveWaitOnlyQuestion(openQ)) {
        store.resolveQuestion(openQ.id, "passive wait-only notice without owner decision");
        this.resolveOutreach(openQ, "passive-wait", "acted");
      }
    }

    // A Codex question card is asked beside the thread's own decision.
    const asks = decisions
      .filter((decision) => !failedOverKeys.has(decision.threadKey))
      .flatMap((decision) => [
        ...(decision.action === "ask-user" && decision.question && !isPassiveWaitOnlyQuestion(decision.question) ? [decision] : []),
        ...(decision.cardQuestion ? [{ ...decision, action: "ask-user", question: decision.cardQuestion, playbook: null }] : [])
      ]);
    asks.push(...failoverAsks);
    // Surface unreviewed session completions and errors ("a chat isn't done
    // until marked done or archived") whenever Paseo flags requiresAttention
    // ("finished" / "error") or completionCards is explicitly enabled.
    const askedThreadKeys = new Set([
      ...failedOverKeys,
      ...asks.flatMap((a) => [a.threadKey, ...(a.question?.threadKeys ?? [])]).filter(Boolean)
    ]);
    for (const { thread, classified, pr: itemPr, prUnreadable } of items) {
      if (!thread?.key || thread.excluded || thread.archived) continue;
      if (askedThreadKeys.has(thread.key) || store.mutedUntil(thread.key)) continue;
      if (!classified || classified.state === "running" || classified.state === "waiting-ci") continue;
      // Infra blocks owned by dedicated policy/failover handling (limits,
      // overload, network, lb, bb3, provider-auth, model-limit): never layer a
      // redundant generic "session hit an error" card or precedent nudge on top.
      if (classified.state === "infra-blocked" && SUPERVISOR_RECOVERED_INFRA.has(classified.infraKind)) continue;

      const activeGoal = this.activeWork.findActiveGoalForThread(thread.key, thread.prRefs?.[0] ?? null);
      const attnReason = thread.meta?.requiresAttention === true ? String(thread.meta?.attentionReason ?? "") : "";
      const isGenericAgentError = thread.agentStatus === "error" && (!thread.error?.kind || thread.error.kind === "other");
      const isErr = attnReason === "error" || Boolean(thread.error) || isGenericAgentError;

      // Historical owner precedent recovery nudges (e.g. AppFolio -> buildbetter-staging MCP,
      // TestFlight MISSING_EXPORT_COMPLIANCE, transient stream disconnect).
      if (
        this.mode === "auto"
        && allowsAutonomousPaseoAction(thread, config, this.runtime)
        && !decisions.some((d) => d.threadKey === thread.key && SENDING.has(d.action))
      ) {
        const staleAtMs = lastStaleNudgeAt(store, thread.key);
        if (staleAtMs !== null && (started - staleAtMs) < STALE_NUDGE_COOLDOWN_MS) {
          continue;
        }
        const ledger = store.ledgerFor(thread.key);
        const lastNudgeMs = Math.max(
          Date.parse(ledger.lastNudgeAt ?? "") || 0,
          Date.parse(ledger.nudges.at(-1)?.at ?? "") || 0
        );
        const cooldownOk = !hasActiveUnconfirmedDeliveryHold(ledger, thread)
          && started - lastNudgeMs >= config.limits.nudgeCooldownMs
          && (ledger.attemptsWithoutProgress ?? 0) < config.limits.maxNudgesWithoutProgress;
        const route = cooldownOk ? chooseRoute(thread, "auto", this.lastDelivery) : null;
        if (route) {
          const precNudge = await this.precedentMemory.evaluateCandidate(
            { thread, pr: itemPr, classified, activeGoal },
            { decisionsConfig: this.config.decisions, env: this.deps.env ?? process.env, fetchImpl: this.deps.decisionsFetch ?? this.deps.fetchImpl, meter: (record) => this.usage.model("decisions:precedent", record), modelPaused: Boolean(this.modelBudgetPause()) }
          );
          const precPlaybook = precNudge?.precedentId ? `precedent:${precNudge.precedentId}` : null;
          const lastOwnerMs = Date.parse(thread.lastUserAt ?? "") || 0;
          const alreadySentPrecedent = Boolean(
            precPlaybook && ledger.nudges.some((entry) =>
              entry?.playbook === precPlaybook
              && entry?.status === "sent"
              && (Date.parse(entry.sentAt ?? entry.at ?? "") || 0) >= lastOwnerMs
            )
          );
          const precHash = precNudge?.directive ? shortHash(precNudge.directive) : null;
          const precBudgetKey = precPlaybook && precHash ? `${thread.key}|${precPlaybook}|${precHash}` : null;
          const precBudget = precBudgetKey ? store.continuationBudget(precBudgetKey) : null;
          const precEvidence = precBudgetKey
            ? continuationEvidence(activeGoal, itemPr, { prUnreadable, previous: precBudget, ownerTurn: ownerTurnAt(thread) })
            : null;
          const precedentSpent = Boolean(precEvidence && budgetSends(precBudget, precEvidence.key) >= PRECEDENT_MAX_SENDS);
          if (precNudge?.matched && precNudge.action === "nudge" && precNudge.directive && !alreadySentPrecedent && !precedentSpent) {
            decisions.push({
              threadKey: thread.key,
              state: classified.state,
              action: "nudge",
              playbook: precPlaybook,
              route,
              judged: true,
              reason: precNudge.summary,
              message: precNudge.directive,
              messageHash: precHash,
              progressMark: nudgeProgressMark(itemPr, activeGoal),
              budget: { key: precBudgetKey, evidenceKey: precEvidence.key, evidence: precEvidence.evidence, threadKey: thread.key },
              precedentMeta: {
                precedentId: precNudge.precedentId,
                summary: precNudge.summary,
                confidence: precNudge.confidence,
                source: precNudge.source
              }
            });
            askedThreadKeys.add(thread.key);
            continue;
          }
        }
      }

      // Suppress premature "finished / Got it" completion receipts while an ActiveWork
      // goal for this session is still unverified, and resume if permittedNudges === "resume_owner".
      if (!isErr && activeGoal && !activeGoal.outcomeVerified) {
        if (itemPr && ["MERGED", "CLOSED"].includes(itemPr.state)) {
          const existingContract = this.goalContracts?.get?.(thread.key) ?? null;
          const postMergeVerdict = existingContract
            ? evaluateGoalCompletion(existingContract, thread, { pr: itemPr, prUnreadable: false, classified, now: started })
            : null;
          const hasUnfinishedPostMergeStage = Boolean(
            postMergeVerdict && ["continue_goal", "awaiting_owner_gate", "blocked_on_owner"].includes(postMergeVerdict.verdict)
          );
          if (!hasUnfinishedPostMergeStage) {
            if (!activeGoal.awaitingFollowup) {
              activeGoal.awaitingFollowup = true;
              activeGoal.awaitingFollowupSource = "pr_settled";
              this.activeWork._save?.();
            }
            continue;
          }
        }
        if (["idle-no-pr", "done"].includes(classified.state) && agentReportedGoalComplete(thread)) {
          if (!activeGoal.awaitingFollowup) {
            activeGoal.awaitingFollowup = true;
            activeGoal.awaitingFollowupSource = "auto_completion_prose";
            this.activeWork._save?.();
          }
          continue;
        }
        if (
          this.mode === "auto"
          && allowsAutonomousPaseoAction(thread, config, this.runtime)
          && activeGoal.permittedNudges === "resume_owner"
          && goalAcceptsAutoContinuation(activeGoal, started)
          && ["idle-no-pr", "done"].includes(classified.state)
          && !decisions.some((d) => d.threadKey === thread.key && SENDING.has(d.action))
        ) {
          const staleAtMs = lastStaleNudgeAt(store, thread.key);
          if (staleAtMs !== null && (started - staleAtMs) < STALE_NUDGE_COOLDOWN_MS) continue;
          const ledger = store.ledgerFor(thread.key);
          if (hasActiveUnconfirmedDeliveryHold(ledger, thread)) continue;
          const lastNudgeMs = Math.max(
            Date.parse(ledger.lastNudgeAt ?? "") || 0,
            Date.parse(ledger.nudges.at(-1)?.at ?? "") || 0
          );
          const cursorNote = activeGoal.cursor?.remaining != null
            ? ` (${activeGoal.cursor.remaining} remaining)`
            : (Number.isInteger(activeGoal.remainingCount) && activeGoal.remainingCount > 0 ? ` (${activeGoal.remainingCount} remaining)` : "");
          const continuationMsg = `Active goal continuation${cursorNote}: "${clampText(activeGoal.goal, 260)}". Definition of Done: "${clampText(activeGoal.doneCriteria || "Verify all in-scope items are complete", 260)}". Continue the next batch or remaining verification steps until Done Criteria is met (do not merge PRs, deploy to production, send external customer messages, or spend money without owner approval). If blocked on the owner, state the exact decision needed.`;
          const continuationHash = shortHash(continuationMsg);
          const budgetKey = `${thread.key}|goal:${activeGoal.id}|${continuationHash}`;
          const budget = store.continuationBudget(budgetKey);
          const goalEvidence = continuationEvidence(activeGoal, itemPr, { prUnreadable, previous: budget });
          const sentSame = budgetSends(budget, goalEvidence.key);
          if (sentSame >= GOAL_CONTINUATION_MAX_SENDS) {
            // The same continuation went out that often and nothing it is
            // about moved: stop, and ask the owner once with the evidence.
            asks.push(this.goalStalledAsk(thread, activeGoal, { budget, evidence: goalEvidence, pr: itemPr, sends: sentSame }));
            askedThreadKeys.add(thread.key);
            continue;
          }
          const cooldownOk = started - lastNudgeMs >= config.limits.nudgeCooldownMs
            && (ledger.attemptsWithoutProgress ?? 0) < config.limits.maxNudgesWithoutProgress;
          const route = cooldownOk ? chooseRoute(thread, "auto", this.lastDelivery) : null;
          if (route) {
            decisions.push({
              threadKey: thread.key,
              state: classified.state,
              action: "nudge",
              playbook: "goal-continuation",
              route,
              judged: true,
              reason: `active goal unverified${cursorNote}: ${clampText(activeGoal.goal, 120)}`,
              message: continuationMsg,
              messageHash: continuationHash,
              progressMark: nudgeProgressMark(itemPr, activeGoal),
              budget: { key: budgetKey, evidenceKey: goalEvidence.key, evidence: goalEvidence.evidence, threadKey: thread.key }
            });
          }
        }
        continue;
      }

      const isPaseoAttention = attnReason === "finished" || attnReason === "error";
      const isConfiguredCompletion = this.config?.completionCards === true
        && ["idle-no-pr", "done"].includes(classified.state)
        && Boolean(thread.lastAgentAt && (!thread.lastUserAt || Date.parse(thread.lastAgentAt) >= Date.parse(thread.lastUserAt)));
      if (!isPaseoAttention && !isConfiguredCompletion && !isGenericAgentError) continue;
      const bodySource = stripAgentInternalMarkup(thread.error?.text || thread.lastAgentFull || thread.lastAgentText || (isGenericAgentError ? (classified.reason || "Session hit an error") : ""));
      if (!bodySource) continue;
      const stampIso = thread.lastAgentAt || thread.lastActivityAt || null;
      const stampMs = Date.parse(stampIso ?? "") || 0;
      const reviewedMs = store.reviewedCompletionAt(thread.key);
      if (reviewedMs > 0 && stampMs > 0 && reviewedMs >= stampMs - 500) continue;
      const qKind = isErr ? "session-error" : "completed";
      const threadPrRef = thread.prRefs?.[0] ?? null;
      const threadPr = threadPrRef ? (prs.get(threadPrRef) ?? null) : null;
      if (qKind === "session-error" && threadPr && SETTLED_PR_STATES.has(threadPr.state)) continue;
      // Auto-retry generic `agentStatus === "error"` / `session-error`
      // (`error.kind === "other"` or `null`) in Auto mode before dumping a
      // session-error card onto the owner.
      if (qKind === "session-error" && this.mode === "auto") {
        const rawErrKind = String(thread.error?.kind ?? "").trim().toLowerCase();
        const isGenericKind = !rawErrKind || rawErrKind === "other";
        const isOwnerSignInOrDiskError = /\b(?:not\s+logged\s+in|please\s+run\s+\/login|enospc|no\s+space\s+left\s+on\s+device)\b/i.test(bodySource);
        const keyStr = String(thread.key ?? "");
        const isRoutableErrThread = (thread.kind === "paseo" || thread.kind === "coding" || keyStr.startsWith("paseo:") || keyStr.startsWith("coding:"))
          && !thread.watchOnly
          && !thread.meta?.isSubagent
          && !thread.meta?.paseoBackground
          && !thread.meta?.parentAgentId
          && !store.mutedUntil(thread.key)
          && allowsAutonomousPaseoAction(thread, config, this.runtime)
          && !(activeGoal && (activeGoal.state === "done" || activeGoal.outcomeVerified === true));
        if (isGenericKind && !isOwnerSignInOrDiskError && isRoutableErrThread) {
          const errLedger = store.ledgerFor(thread.key);
          const errAttempts = Number(errLedger?.attemptsWithoutProgress ?? 0);
          const staleAtMs = lastStaleNudgeAt(store, thread.key);
          const inStaleBackoff = staleAtMs !== null && (started - staleAtMs) < STALE_NUDGE_COOLDOWN_MS;
          const alreadySending = decisions.some((d) => d.threadKey === thread.key && SENDING.has(d.action));
          if (errAttempts < 2 && !hasActiveUnconfirmedDeliveryHold(errLedger, thread) && !inStaleBackoff && !alreadySending) {
            const lastNudgeMs = Math.max(
              Date.parse(errLedger.lastNudgeAt ?? "") || 0,
              Date.parse(errLedger.nudges?.at(-1)?.at ?? "") || 0
            );
            const cooldownMs = config.limits.nudgeCooldownMs ?? DEFAULTS.nudgeCooldownMs;
            const cooldownOk = lastNudgeMs === 0 || (started - lastNudgeMs >= cooldownMs);
            if (!cooldownOk) {
              const nextRetryIso = new Date(lastNudgeMs + cooldownMs).toISOString();
              this._lastTickRemediation.set(thread.key, {
                status: "auto_retrying",
                action: "session_error_retry_cooldown",
                attempt: Math.max(1, errAttempts),
                maxAttempts: 2,
                nextRetryAt: nextRetryIso,
                summary: `Auto-retry scheduled after cooldown (attempt ${Math.max(1, errAttempts)}/2)`,
                at
              });
              askedThreadKeys.add(thread.key);
              continue;
            }
            const providerOrModelErr = isModelUnavailableError(bodySource)
              || /\b(?:503|502|504|overloaded|capacity|rate[_ -]?limit|model|provider|anthropic|openai|codex|claude|upstream|api\s+error|service_unavailable|auth_unavailable|stream\s+(?:disconnected|error|closed)|econnreset|socket\s+hang\s+up)\b/i.test(bodySource);
            if (errAttempts >= 1 && providerOrModelErr) {
              const rawProv = String(thread.meta?.provider ?? "").trim().toLowerCase();
              const curProv = rawProv.split("/")[0] || inferProviderFamilyFromModel(thread.meta?.model) || null;
              const curMod = String(thread.meta?.model ?? "").trim() || rawProv.split("/").slice(1).join("/").trim() || null;
              if (thread.kind === "coding" || keyStr.startsWith("coding:")) {
                const switched = await this.recoverUnavailableModelSession(thread.key, curMod, { thread });
                if (switched?.ok) {
                  const resumeMsg = buildModelRecoveryResumeMessage(switched);
                  const sent = await this.executor.deliver({
                    thread,
                    route: "coding-send",
                    message: resumeMsg,
                    playbook: "auto-model-failover",
                    actionId: null
                  }).catch(() => null);
                  if (sent && ["sent", "queued"].includes(String(sent.status ?? ""))) {
                    sends += 1;
                    attempted.add(thread.key);
                    failedOverKeys.add(thread.key);
                    autoAnsweredThreads.add(thread.key);
                    askedThreadKeys.add(thread.key);
                    store.resetAttempts?.(thread.key);
                    this._lastTickRemediation.set(thread.key, {
                      status: "switching_model",
                      action: "session_error_failover",
                      attempt: errAttempts + 1,
                      maxAttempts: 2,
                      fromProvider: switched.failedProvider || curProv || null,
                      fromModel: switched.failedModel || curMod || null,
                      toProvider: switched.provider || null,
                      toModel: switched.model || null,
                      summary: `Auto-failed over on 2nd session error: ${switched.failedProvider || curProv || "provider"}/${switched.failedModel || curMod || "model"} -> ${switched.provider}/${switched.model}`,
                      at
                    });
                    store.recordAction({
                      kind: "nudge",
                      playbook: "auto-model-failover",
                      threadKey: thread.key,
                      route: sent.route ?? "coding-send",
                      status: sent.status,
                      reason: `Auto-failed over coding session after 2nd session error: ${switched.provider}/${switched.model}`,
                      at
                    });
                    continue;
                  }
                }
              } else if (thread.kind === "paseo" || keyStr.startsWith("paseo:")) {
                const chainInfo = store.failoverChainInfo?.(thread.key) ?? { recentHops: 0 };
                if (chainInfo.recentHops < 2) {
                  const switched = await this.switchPaseoProvider(thread.key, { reason: bodySource });
                  if (switched?.ok) {
                    if (!switched.reused) sends += 1;
                    attempted.add(thread.key);
                    failedOverKeys.add(thread.key);
                    autoAnsweredThreads.add(thread.key);
                    askedThreadKeys.add(thread.key);
                    this._lastTickRemediation.set(thread.key, {
                      status: "switching_model",
                      action: "session_error_failover",
                      attempt: errAttempts + 1,
                      maxAttempts: 2,
                      fromProvider: switched.fromProvider ?? curProv,
                      fromModel: switched.fromModel ?? curMod,
                      toProvider: switched.toProvider ?? String(switched.provider ?? "").split("/")[0] ?? null,
                      toModel: switched.toModel ?? (String(switched.provider ?? "").split("/").slice(1).join("/") || null),
                      newKey: switched.newKey ?? null,
                      summary: clampText(switched.detail || `Auto-failed over on 2nd session error to ${switched.provider || switched.newKey}`, 180),
                      at
                    });
                    continue;
                  }
                }
              }
            }
            const retryRoute = chooseRoute(thread, "auto", this.lastDelivery)
              ?? (keyStr.startsWith("coding:") ? "coding-send" : (keyStr.startsWith("paseo:") ? "paseo-send" : null));
            if (retryRoute) {
              decisions.push({
                threadKey: thread.key,
                state: classified.state,
                action: "nudge",
                playbook: "unblock-session-error",
                route: retryRoute,
                judged: true,
                allowRetryRepeat: errAttempts >= 1,
                reason: `auto-retry session error (attempt ${errAttempts + 1}/2)`,
                message: SESSION_ERROR_RETRY_PROMPT,
                messageHash: shortHash(SESSION_ERROR_RETRY_PROMPT),
                progressMark: nudgeProgressMark(itemPr, activeGoal)
              });
              this._lastTickRemediation.set(thread.key, {
                status: "auto_retrying",
                action: "session_error_retry",
                attempt: errAttempts + 1,
                maxAttempts: 2,
                summary: `Auto-retrying session error (attempt ${errAttempts + 1}/2)`,
                at
              });
              askedThreadKeys.add(thread.key);
              continue;
            }
          }
        }
      }
      // Suppress synthetic canary / smoke-test completion cards and never
      // mislabel an unresolved disk failure or active blocker as "finished".
      if (qKind === "completed") {
        const titleStr = String(thread.title ?? "");
        const trimmedBody = bodySource.trim();
        if (/^CANARY_OK\b/i.test(trimmedBody) || /\b(?:routing\s+canary|response\s+smoke\s+test)\b/i.test(titleStr)) continue;
        const unresolvedDiskFailure = /(?:^|\n)\s*(?:[-*•]\s*)?(?:\*\*)?(?:failure|error|blocked\s+on)\s*:?\*?\*?\s*[^\n]*(?:ENOSPC|no\s+space\s+left\s+on\s+device)/i.test(trimmedBody)
          || /\b(?:hit|failed\s+with|failing\s+with|blocked\s+(?:on|by))\s+[`'"]?(?:ENOSPC|no\s+space\s+left\s+on\s+device)\b/i.test(trimmedBody);
        const activeInfraBlocker = /\b(?:remains?\s+blocked\s+(?:only\s+)?on|still\s+blocked\s+on)\b/i.test(trimmedBody);
        if (unresolvedDiskFailure || activeInfraBlocker) continue;
      }
      const label = clampText(redactSecrets(thread.title || thread.workspace || thread.key), 72);
      const isSwitchableErr = isErr && (String(thread.key ?? "").startsWith("paseo:") || String(thread.key ?? "").startsWith("coding:"));
      const errOptions = isSwitchableErr
        ? ["Switch model", "Try another provider", "Retry", "Got it"]
        : (isErr ? ["Retry", "Got it"] : ["Got it"]);
      const errMeta = {
        ...(thread.meta?.hasPlanArtifact ? { hasPlanArtifact: "true" } : {}),
        ...(isErr ? {
          errorKind: String(thread.error?.kind ?? "session-error"),
          ...(thread.meta?.model ? { failedModel: String(thread.meta.model) } : {}),
          ...(thread.meta?.provider ? { failedProvider: String(thread.meta.provider).trim().toLowerCase() } : {})
        } : {})
      };
      asks.push({
        threadKey: thread.key,
        action: "ask-user",
        playbook: null,
        question: {
          kind: qKind,
          dedupeKey: `${qKind}:${thread.key}:${stampIso || "latest"}`,
          threadKey: thread.key,
          prRef: threadPrRef,
          title: isErr ? `${label}: session hit an error` : `${label}: finished`,
          body: clampTailLines(redactSecrets(bodySource), 900),
          options: errOptions,
          ...(isErr ? {
            reviewBrief: {
              context: clampText(redactSecrets(label), 200) || null,
              whatChanged: clampText(redactSecrets(bodySource), 360) || null,
              decision: "Session stopped on an error and needs review or recovery.",
              recommendation: isSwitchableErr
                ? "Switch model, try another provider, or retry the session."
                : "Retry the session or inspect the error details in chat.",
              suggestedReplies: errOptions,
              deterministic: true
            }
          } : {}),
          ...(Object.keys(errMeta).length > 0 ? { meta: errMeta } : {})
        }
      });
      askedThreadKeys.add(thread.key);
    }

    // Surface green non-draft ready/orphan PRs tracked in ActiveWork into Needs You
    // even when their original coding thread aged out of the 32-thread shortlist.
    try {
      const awItems = this.activeWork.getActiveWork({ limit: 60 })?.items ?? [];
      const coveredPrRefs = new Set(
        asks
          .map((a) => String(a.question?.prRef ?? "").toLowerCase())
          .filter(Boolean)
      );
      for (const aw of awItems) {
        if (!["ready_pr", "orphan_pr"].includes(aw?.followThroughState ?? aw?.category) || !aw?.prRef) continue;
        const lowerRef = String(aw.prRef).toLowerCase();
        if (coveredPrRefs.has(lowerRef)) continue;
        const livePr = prs.get(aw.prRef)
          ?? [...prs.values()].find((p) => String(p?.ref ?? "").toLowerCase() === lowerRef)
          ?? this.lastPrs.get(aw.prRef)
          ?? [...this.lastPrs.values()].find((p) => String(p?.ref ?? "").toLowerCase() === lowerRef)
          ?? null;
        if (livePr && (livePr.state === "CLOSED" || livePr.state === "MERGED")) {
          this.store.recordTerminalPr(aw.prRef, {
            state: livePr.state,
            mergedAt: livePr.mergedAt ?? null,
            closedAt: livePr.closedAt ?? null,
            headOid: livePr.headOid ?? null,
            createdAt: livePr.createdAt ?? null,
            via: "poll"
          });
          continue;
        }
        // Never synthesize a "CI is green" ready card purely from stale ActiveWork
        // fields when live GitHub state is missing, non-OPEN, draft, or non-SUCCESS.
        if (!livePr || livePr.state !== "OPEN" || livePr.isDraft || livePr.ci?.state !== "SUCCESS") continue;
        const parsedPr = parsePrRef(aw.prRef);
        if (!parsedPr) continue;
        asks.push({
          threadKey: aw.owner?.threadKey ?? null,
          action: "ask-user",
          playbook: null,
          question: {
            kind: "ready",
            dedupeKey: `ready:${aw.prRef}`,
            threadKey: aw.owner?.threadKey ?? null,
            prRef: aw.prRef,
            askedHead: livePr.headOid ?? aw.prHeadSha ?? null,
            project: aw.project ?? null,
            title: `PR #${parsedPr.number} ready for merge review: ${clampText(redactSecrets(livePr?.title || aw.goal || aw.prRef), 100)}`,
            body: clampText(
              redactSecrets(
                `CI is green on ${aw.prRef}${aw.goal ? ` (Goal: ${aw.goal})` : ""}. ${config.ownerName === "the owner" ? "The owner" : config.ownerName} reviews every merge — inspect the PR diff and merge when satisfied.`
              ),
              600
            ),
            options: ["Check PR", "skip"]
          }
        });
        coveredPrRefs.add(lowerRef);
      }
    } catch { /* ActiveWork ready-PR surfacing is best-effort */ }

    // Enforce per-session Goal Contracts (continue incomplete in-scope goals or
    // alert the owner on Red-Line gates / owner-only blockers) and incrementally
    // refresh mined owner workflow habits on a 6-hour mtime-cached cadence.
    try {
      const indexedSessionsByKey = new Map();
      const idxStore = this.deps?.sessionIndex ?? (this.dataDir ? this.sessionIndex : null) ?? this.runtime?.sessionIndex ?? null;
      if (idxStore) {
        try { await idxStore.ready; } catch { /* best effort */ }
        for (const { thread } of items) {
          if (!thread?.key) continue;
          const existing = this.goalContracts.get(thread.key);
          if (existing && !existing.missingOwnerGoal && !isServiceTurn(existing.goal)) continue;
          try {
            const rec = typeof idxStore.getSessionSync === "function"
              ? idxStore.getSessionSync(thread.key)
              : (typeof idxStore.getSession === "function" ? await idxStore.getSession(thread.key) : null);
            if (rec) indexedSessionsByKey.set(thread.key, rec);
          } catch { /* best effort */ }
        }
      }
      // Resolve gaps in small batches away from the hot transcript path.
      const scopeStore = this.runtime?.codingStore ?? this.runtime?.getCodingStore?.();
      if (scopeStore?.readScopeHistory) {
        let remaining = 3;
        this._scopeAttempts ??= new Map();
        for (const { thread } of items) {
          if (thread?.kind !== "coding" || thread.excluded || thread.archived || thread.watchOnly
            || thread.agentStatus === "running" || !thread.meta?.ownerHistoryTruncated
            || !thread.meta?.initialOwnerPrompt || this._scopeAttempts.get(thread.key) === thread.meta.scopeThroughSeq) continue;
          const old = this.goalContracts.get(thread.key);
          if (old && !old.ownerHistoryUnverified && !old.missingOwnerGoal && !isServiceTurn(old.rawGoal || old.goal)) continue;
          this._scopeAttempts.set(thread.key, thread.meta.scopeThroughSeq);
          if (this._scopeAttempts.size > 5000) this._scopeAttempts.delete(this._scopeAttempts.keys().next().value);
          await recoverOwnerHistory(scopeStore, thread);
          if (--remaining === 0) break;
        }
      }
      this.processGoalCompletionContracts({ items, decisions, asks, askedThreadKeys, prs, started, config, indexedSessionsByKey });
      await this.attachOpenEndedMinedHabits({ items, decisions, asks, prs, started, config });
    } catch { /* goal-contract verification never blocks tick */ }
    // Verify post-judge regex-generated goal/habit continuations through the
    // lightweight batched `/v1/decisions` gate when enabled, relying on the
    // gate's own full-evidence TTL cache and requiring explicit `send` approval
    // (escalating `ask-owner` and failing closed on `error` / unavailable).
    const gate = this.decisionsGate;
    if (this.mode === "auto" && Boolean(gate?.enabled) && typeof gate?.evaluateBatch === "function") {
      const postGateTargets = [];
      for (let i = 0; i < decisions.length; i += 1) {
        const d = decisions[i];
        if (!d || d.action !== "nudge" || !d.message) continue;
        const isPostGoalPlaybook = d.playbook === "goal-continuation"
          || d.playbook === "goal-contract-continue"
          || String(d.playbook ?? "").startsWith("precedent:mined_");
        if (!isPostGoalPlaybook) continue;
        const item = items.find((it) => it?.thread?.key === d.threadKey);
        if (!item?.thread) continue;
        postGateTargets.push({ index: i, item: { ...item, decision: d } });
      }
      if (postGateTargets.length > 0) {
        if (this.modelBudgetPause()) {
          for (const target of postGateTargets) {
            decisions[target.index] = judgeWait(target.item.decision, "OpenAGI model budget spent; no nudge until it resets", false);
          }
        } else {
          let gateVerdicts = null;
          let gateError = null;
          try {
            gateVerdicts = await gate.evaluateBatch(postGateTargets.map((t) => t.item), { started });
          } catch (err) {
            gateError = clampText(redactSecrets(err?.message ?? String(err)), 200);
          }
          for (const target of postGateTargets) {
            const gv = gateVerdicts?.get(target.item.thread.key) ?? null;
            if (!gv || gv.action === "error") {
              const errMsg = gv?.error ?? gateError ?? "no verdict";
              if (!gv?.cached) {
                store.recordAction({
                  kind: "decisions",
                  threadKey: target.item.thread.key,
                  playbook: target.item.decision.playbook,
                  verdict: "failed",
                  status: "failed",
                  reason: `decisions gate unavailable: ${errMsg}`
                });
              }
              decisions[target.index] = judgeWait(target.item.decision, `decisions gate unavailable: ${errMsg}`);
              continue;
            }
            if (gv.action === "wait") {
              if (!gv.cached) {
                store.recordAction({
                  kind: "decisions",
                  threadKey: target.item.thread.key,
                  playbook: target.item.decision.playbook,
                  verdict: "wait",
                  status: "done",
                  reason: gv.reason
                });
              }
              decisions[target.index] = judgeWait(target.item.decision, `decisions: ${gv.reason}`, false, { judgeOutcome: "wait", judgeSource: "decisions" });
              continue;
            }
            if (gv.action === "ask-owner") {
              if (!gv.cached) {
                store.recordAction({
                  kind: "decisions",
                  threadKey: target.item.thread.key,
                  playbook: target.item.decision.playbook,
                  verdict: "ask-owner",
                  status: "done",
                  reason: gv.reason
                });
              }
              const reply = agentReply(target.item.thread);
              const escalated = this.applyJudgeVerdict(target.item, {
                action: "ask-owner",
                reason: gv.reason,
                question: {
                  title: "Needs your decision",
                  body: clampText(redactSecrets(reply.text || target.item.decision.reason || "Session is blocked on an owner decision."), 220),
                  options: ["continue", "open thread"]
                }
              });
              decisions[target.index] = escalated;
              if (escalated?.action === "ask-user" && escalated.question) {
                asks.push(escalated);
                askedThreadKeys.add(target.item.thread.key);
              }
              continue;
            }
            if (gv.action === "send") {
              if (!gv.cached) {
                store.recordAction({
                  kind: "decisions",
                  threadKey: target.item.thread.key,
                  playbook: target.item.decision.playbook,
                  verdict: "send",
                  status: "done",
                  reason: gv.reason
                });
              }
              continue;
            }
            decisions[target.index] = judgeWait(target.item.decision, `decisions gate unexpected verdict: ${String(gv.action ?? "unknown")}`);
          }
        }
      }
    }
    this.maybeMinePrecedentHistory(started);

    // One the last review could not settle yet is still new.
    const shownBefore = new Set(store.openQuestions().map((question) => question.id).filter((id) => !this.awaitingReview.has(id)));
    const toNotify = [];
    this._lastTickAutoResolved = [];
    // A grouped question's member that a capped scan deferred keeps its seat
    // until it is read again: the group is rebuilt with it, not without it.
    const decidedKeys = new Set(decisions.map((decision) => decision.threadKey));
    const carried = new Map();
    for (const question of deferred.size ? store.openQuestions() : []) {
      const kind = Object.keys(GROUPED_KINDS).find((name) => String(question.dedupeKey ?? "").replace(/:\d+$/, "") === GROUPED_KINDS[name].dedupeKey);
      if (!kind || question.threadKey) continue;
      for (const key of question.threadKeys ?? []) {
        if (deferred.has(key) && !decidedKeys.has(key)) carried.set(key, { threadKey: key, action: "ask-user", playbook: null, carried: true, question: { kind, options: GROUPED_KINDS[kind].options } });
      }
    }
    // Coordinate cross-session dependency blockers with owning sibling agents
    // and enrich confirmed operator/owner walls with sibling + precedent context
    // before opening Needs You questions and firing notifications.
    try {
      sends = await this.processDependencyBlockersAndEnrichAlerts({
        items,
        decisions,
        asks,
        askedThreadKeys,
        byKey,
        prs,
        started,
        config,
        deferUi,
        typedInto,
        attempted,
        sends
      });
    } catch { /* blocker coordination never blocks the tick */ }

    // Smart delivery-failure auto-recovery BEFORE asking the owner:
    // - model_capacity_or_503 -> record degradation penalty + attempt model/provider failover
    // - dead_or_disconnected_session -> attempt safe failover/respawn on Paseo
    if (this.mode === "auto" && asks.length > 0) {
      this._deliveryAutoRecoverCooldown ??= new Map();
      const recoveredDeliverIndexes = new Set();
      for (let i = 0; i < asks.length; i += 1) {
        if (sends >= config.limits.maxSendsPerTick) break;
        const ask = asks[i];
        if (ask?.question?.kind !== "deliver" || !ask.threadKey) continue;
        const targetThread = byKey.get(ask.threadKey) ?? null;
        if (!targetThread || targetThread.excluded || targetThread.archived || targetThread.watchOnly) continue;
        if (store.mutedUntil(targetThread.key)) continue;
        if (!allowsAutonomousPaseoAction(targetThread, config, this.runtime)) continue;
        const failureKind = ask.question.meta?.deliveryFailureKind
          || classifyDeliveryFailure(ask.reason ?? ask.question.body ?? "", targetThread);
        const rawProv = String(targetThread.meta?.provider ?? "").trim().toLowerCase();
        const curProv = rawProv.split("/")[0] || inferProviderFamilyFromModel(targetThread.meta?.model) || null;
        const curMod = String(targetThread.meta?.model ?? "").trim() || rawProv.split("/").slice(1).join("/").trim() || null;

        if (failureKind === "model_capacity_or_503") {
          if (curMod) recordModelTransientFailure(curProv, curMod, "overloaded", started);
          const keyStr = String(targetThread.key);
          if (keyStr.startsWith("paseo:") || keyStr.startsWith("coding:")) {
            const cdKey = `deliver-503:${keyStr}`;
            if ((this._deliveryAutoRecoverCooldown.get(cdKey) ?? 0) <= started) {
              this._deliveryAutoRecoverCooldown.set(cdKey, started + 30 * MIN);
              const switched = await this.recoverUnavailableModelSession(keyStr, curMod, { thread: targetThread });
              if (switched?.ok) {
                store.ackUndelivered(keyStr);
                if (!switched.alreadyResumed) {
                  const resumeMsg = buildModelRecoveryResumeMessage(switched);
                  const route = keyStr.startsWith("coding:") ? "coding-send" : "paseo-send";
                  await this.executor.deliver({ thread: targetThread, route, message: resumeMsg, playbook: "auto-delivery-failover", actionId: null }).catch(() => null);
                }
                sends += 1;
                attempted.add(keyStr);
                autoAnsweredThreads.add(keyStr);
                recoveredDeliverIndexes.add(i);
                store.recordAction({
                  kind: "nudge",
                  playbook: "auto-delivery-failover",
                  threadKey: keyStr,
                  status: "sent",
                  reason: `Auto-recovered delivery failure (503/overload) by switching to ${switched.provider}/${switched.model}`,
                  at
                });
              }
            }
          }
        } else if (failureKind === "dead_or_disconnected_session" && targetThread.kind === "paseo") {
          const itemPr = targetThread.prRefs?.[0] ? (prs.get(targetThread.prRefs[0]) ?? null) : null;
          if (itemPr && SETTLED_PR_STATES.has(itemPr.state)) continue;
          const chainInfo = store.failoverChainInfo?.(targetThread.key) ?? { recentHops: 0 };
          const cdKey = `deliver-dead:${targetThread.key}`;
          if (chainInfo.recentHops < 2 && (this._deliveryAutoRecoverCooldown.get(cdKey) ?? 0) <= started) {
            this._deliveryAutoRecoverCooldown.set(cdKey, started + 30 * MIN);
            const switched = await this.switchPaseoProvider(targetThread.key, {
              reason: `Disconnected Paseo session (${ask.reason ?? "dead session"})`
            }).catch(() => null);
            if (switched?.ok) {
              store.ackUndelivered(targetThread.key);
              sends += 1;
              attempted.add(targetThread.key);
              autoAnsweredThreads.add(targetThread.key);
              recoveredDeliverIndexes.add(i);
            }
          }
        }
      }
      if (recoveredDeliverIndexes.size > 0) {
        for (let i = asks.length - 1; i >= 0; i -= 1) {
          if (recoveredDeliverIndexes.has(i)) asks.splice(i, 1);
        }
      }
    }

    const scanOrganization = store.organization();
    for (const grouped of groupQuestions([...asks, ...carried.values()], byKey)) {
      // A send failure says whether any member's send may have landed, from
      // each chat's own ledger: the question's prose is shortened when it is
      // stored, and a member's reason can fall outside it.
      const fields = grouped.kind === "deliver" ? withDeliveryCertainty(grouped, store) : grouped;
      if (this.questionDirective(fields, "act")) continue;
      // Rebuilt without a failed source's threads, a group would drop them,
      // or shrink to one thread and ask it twice; the open group stays as it
      // is until that source reads again.
      const spec = (unknownKinds.size || unknownPrefixes.length) ? GROUPED_KINDS[fields.kind] : null;
      const covers = (q) => (fields.threadKeys ? true : (q.threadKeys ?? []).includes(fields.threadKey));
      const sameChoices = spec && (fields.threadKeys || JSON.stringify(fields.options) === JSON.stringify(spec.options));
      const open = sameChoices ? store.openQuestions().find((q) => String(q.dedupeKey ?? "").replace(/:\d+$/, "") === spec.dedupeKey && covers(q)) : null;
      if (open && fromFailedSource(open.threadKeys ?? [])) { asked.add(open.dedupeKey); continue; }
      if (fields.kind === "agent-ask" && prUnknown.has(fields.threadKey) && store.resolvedOnly(fields.dedupeKey)) continue;
      // The head it is asked at: a move past it settles the ask (settledAsk).
      const askThread = fields.threadKey ? (byKey.get(fields.threadKey) ?? this.knownThreads.get(fields.threadKey) ?? null) : null;
      const askPrRef = fields.prRef ?? askThread?.prRefs?.[0] ?? null;
      const matchesAskPr = (candidate) => Boolean(candidate && (!askPrRef || !candidate.ref || candidate.ref === askPrRef));
      const itemPr = items.find((item) => (askPrRef && item?.pr?.ref === askPrRef) || (!askPrRef && fields.threadKey && item?.thread?.key === fields.threadKey))?.pr ?? null;
      const lastThreadPr = fields.threadKey ? this.lastPrs.get(fields.threadKey) : null;
      const askPr = (askPrRef ? prs.get(askPrRef) : null) ?? (matchesAskPr(itemPr) ? itemPr : null) ?? (matchesAskPr(lastThreadPr) ? lastThreadPr : null) ?? null;
      // The owner dismissed this kind of notice here: a new one stays quiet
      // (no card, no push) while the hold lasts. An open one carries on, and
      // anything that waits on the owner always gets through.
      const holdScope = noticeHoldScope(fields);
      if (holdScope && store.noticeHeld(holdScope) && !needsOwnerDecision(fields)
        && !store.openQuestions().some((q) => q.dedupeKey === fields.dedupeKey)) {
        // Seen, as if dismissed: this turn's notice does not surface later
        // either, once the hold ends.
        const turnPrefix = `${fields.kind}:${fields.threadKey}:`;
        const turnAt = String(fields.dedupeKey ?? "").startsWith(turnPrefix) ? String(fields.dedupeKey).slice(turnPrefix.length) : "";
        if (fields.threadKey && Number.isFinite(Date.parse(turnAt))) store.markCompletionReviewed(fields.threadKey, turnAt);
        store.recordAction({ kind: "review", playbook: "notice-hold", threadKey: fields.threadKey ?? null, status: "done", reason: `held: ${clampText(fields.title ?? fields.kind, 100)} (the owner dismissed this kind of notice)` });
        asked.add(fields.dedupeKey);
        continue;
      }
      // Never open "Keep going / Stop" stuck cards caused purely by 400 unknown
      // provider for model / transient model-limit errors (auto-remediation owns those).
      if (isTransientModelErrorStuckQuestion(fields, askThread)) {
        continue;
      }
      // Do not re-open stale (>48h) un-pinned prompt / triage / agent-card ghosts
      // when the underlying thread has been idle >48h without re-raising.
      if (isPromptOrTriageQuestion(fields) && !stillPendingInPaseo(fields, askThread)) {
        const existingOpen = store.openQuestions().find((q) => q.dedupeKey === fields.dedupeKey) ?? null;
        if (existingOpen?.pinned !== true) {
          const askedMs = Date.parse(String(fields.agentAskedAt ?? existingOpen?.createdAt ?? ""));
          const threadActivityMs = Math.max(
            Date.parse(String(askThread?.lastAgentAt ?? "")) || 0,
            Date.parse(String(askThread?.lastActivityAt ?? "")) || 0,
            Date.parse(String(askThread?.lastUserAt ?? "")) || 0
          );
          if (
            Number.isFinite(askedMs)
            && (started - askedMs) > STALE_PROMPT_TRIAGE_MAX_AGE_MS
            && (threadActivityMs === 0 || (started - Math.max(askedMs, threadActivityMs)) > STALE_PROMPT_TRIAGE_MAX_AGE_MS)
          ) {
            continue;
          }
        }
      }
      // Do not open or keep alive ancient (>7d) un-pinned agent-asks when the
      // thread has had no new agent activity in >7 days; let any existing open
      // copy fall through to the stale expiration pass instead of re-adding it.
      if (fields.kind === "agent-ask" && fields.agentAskedAt) {
        const existingOpen = store.openQuestions().find((q) => q.dedupeKey === fields.dedupeKey) ?? null;
        if (existingOpen?.pinned !== true) {
          const askedMs = Date.parse(String(fields.agentAskedAt));
          const threadAgentMs = Date.parse(String(askThread?.lastAgentAt ?? ""));
          const latestAgentAskMs = Number.isFinite(threadAgentMs) ? Math.max(askedMs, threadAgentMs) : askedMs;
          const maxAgeMs = String(fields.threadKey ?? "").startsWith("coding:")
            ? STALE_CODING_AGENT_ASK_MAX_AGE_MS
            : STALE_AGENT_ASK_MAX_AGE_MS;
          if (Number.isFinite(askedMs) && (started - latestAgentAskMs) > maxAgeMs) {
            continue;
          }
        }
      }
      const contextSnapshot = buildQuestionContextSnapshot(askThread, askPr);
      const project = this.ownerDecisionProject(fields, askThread, scanOrganization);
      const originTime = fields.agentAskedAt;
      const originalMessage = ["agent-ask", "agent-card"].includes(fields.kind) && originTime && originTime === askThread?.lastAgentAt && !askThread.lastAgentPreviewOnly
        ? askThread.lastAgentFull : null;
      const question = store.upsertQuestion({ ...fields, originalMessage,
        meta: project ? { ...fields.meta, projectPriority: project.priority } : fields.meta, askedHead: askPr?.headOid ?? (fields.prRef ? prs.get(fields.prRef)?.headOid ?? null : null) ?? fields.askedHead ?? null, contextSnapshot });
      asked.add(question.dedupeKey);
      // The owner (or an earlier automatic slice) already answered or dismissed this one; stay quiet.
      if (question.suppressed) continue;
      // Progressive preference slices: ONLY when the owner explicitly made a
      // safe routine slice automatic (never merges, risky asks, remote-owned
      // Paseo hosts when manageRemoteHosts is off, or Hard Red Lines) and mode is auto.
      if (
        this.mode === "auto"
        && ["agent-ask", "agent-card"].includes(fields.kind)
        && fields.threadKey
        && !fields.mergeAsk
        && !fields.risky
        && !isQuestionSnoozed(question, started)
        && !store.mutedUntil(fields.threadKey)
        && allowsAutonomousPaseoAction(byKey.get(fields.threadKey) ?? askThread, config, this.runtime)
      ) {
        const slice = classifyQuestionSlice(fields);
        const prefs = store.preferences();
        const sliceAuto = Boolean(slice && prefs.autoSlices?.[slice] === "auto");
        const sliceRedLine = sliceAuto
          ? checkHardRedLine({
              kind: fields.kind,
              mergeAsk: fields.mergeAsk,
              title: fields.title,
              body: [fields.body, fields.card].filter(Boolean).join("\n"),
              options: fields.options,
              command: askThread?.meta?.pendingPermission?.rawCommand ?? askThread?.meta?.pendingPermission?.command ?? null,
              askContext: fields.askContext ?? askThread?.lastAgentText ?? null
            })
          : null;
        const autoChoice = sliceAuto && !sliceRedLine?.blocked ? pickAffirmativeOption(fields.options) : null;
        // Never an automatic answer to a watch-only session: its asks stay
        // the owner's (the owner's own answers still go through).
        const candidate = autoChoice ? byKey.get(fields.threadKey) : null;
        const targetThread = candidate?.watchOnly ? null : candidate;
        const route = targetThread ? chooseRoute(targetThread, "auto", this.lastDelivery) : null;
        const uiKey = route === "computer-use" && targetThread ? uiTargetFor(targetThread)?.targetKey ?? null : null;
        if (autoChoice && targetThread && route && sends < config.limits.maxSendsPerTick && !(deferUi && route === "computer-use") && !(uiKey && typedInto.has(uiKey))) {
          const delivery = await this.executor.deliver({ thread: targetThread, message: ownerDelivery(autoChoice), route, playbook: "owner-answer" });
          if (delivery.status === "sent") {
            sends += 1;
            attempted.add(targetThread.key);
            autoAnsweredThreads.add(targetThread.key);
            if (uiKey) typedInto.add(uiKey);
            store.answerQuestion(question.id, autoChoice);
            this.resolveOutreach(question, autoChoice, "acted");
            store.recordNudge(targetThread.key, { playbook: "owner-answer", route: delivery.route ?? route, status: "owner-answer" });
            const { prefs: updatedPrefs, record: autoRecord } = recordAutonomousSliceAction(prefs, {
              slice,
              threadKey: targetThread.key,
              summary: clampText(`${fields.title} -> ${autoChoice}`, 160),
              now: started
            });
            store.savePreferences(updatedPrefs);
            const actionRecord = store.recordAction({
              kind: "nudge",
              playbook: `auto-slice:${slice}`,
              threadKey: targetThread.key,
              route: delivery.route ?? route,
              status: "sent",
              reason: clampText(`autonomous preference (${slice}): ${fields.title}`, 240),
              at
            });
            if (delivery.done) {
              this.reopenIfUndelivered(
                question.id,
                [delivery.done.then((reached) => {
                  if (reached) return null;
                  const latestPrefs = store.preferences();
                  const entry = latestPrefs.autonomousActions.find((a) => a.id === autoRecord.id);
                  if (entry) {
                    entry.reverted = true;
                    store.savePreferences(latestPrefs);
                  }
                  if (actionRecord?.id) {
                    store.updateAction(actionRecord.id, { status: "failed", detail: "background delivery failed" });
                  }
                  return targetThread.key;
                })],
                autoChoice
              );
            }
            continue;
          }
        }
      }
      // Opt-in learned auto-admin-merge policy: ONLY runs when the owner
      // explicitly opted into `mergePolicy: "auto_admin_when_green"`, and only
      // on green, mergeable, non-draft PRs whose sole GitHub blocker is
      // REVIEW_REQUIRED (never on watch-only threads, snoozed questions,
      // failing CI, conflicts, compound/multi-decision asks, or without a
      // pinned polled head SHA).
      const autoExpectedHeadSha = askPr?.headOid ?? askPr?.headSha ?? null;
      const askCombinedText = `${fields.title ?? ""}\n${fields.body ?? ""}`;
      const isSoleMergeOrReviewAsk = (() => {
        if (hasFollowupChoice(fields)) return false;
        if (fields.kind === "ready" || fields.mergeAsk) return true;
        if (!["agent-ask", "agent-card"].includes(fields.kind)) return false;
        // Reject multi-question asks or compound questions combining review/merge
        // with another product/API/architecture/design/flag decision.
        if (questionItemsFor([fields.title, fields.body, fields.askContext].filter(Boolean)).length >= 2) return false;
        const questionMarks = (askCombinedText.match(/\?/g) ?? []).length;
        if (questionMarks >= 2) return false;
        if (/\b(?:and\s+(?:should|can|do|would)\s+we|also\s+(?:should|need|want|decide)|plus\s+whether)\b/i.test(askCombinedText)) return false;
        if (/\b(?:api\s+contract|schema|migration|pricing|billing|feature\s+flag|rollout|copy|design|architecture|refactor|delete|drop\s+table)\b/i.test(askCombinedText)) return false;
        const options = Array.isArray(fields.options) ? fields.options.map((o) => String(o ?? "").toLowerCase()) : [];
        const optionsAreMergeReview = options.length === 0 || options.every((o) => /\b(?:merge|approv|review|hold|wait|open\s+thread|later|cancel|skip|admin)\b/.test(o));
        return optionsAreMergeReview && /\b(?:merge|reviewer|non[- ]?author|approv(?:e|ing)\s+(?:human\s+)?review)\b/i.test(askCombinedText);
      })();
      const autoMergeAttemptKey = autoExpectedHeadSha ? `${question.id}:${autoExpectedHeadSha}` : null;
      this._autoAdminMergeCooldown ??= new Map();
      const autoCooldownUntil = autoMergeAttemptKey ? (this._autoAdminMergeCooldown.get(autoMergeAttemptKey) ?? 0) : 0;
      if (
        this.mode === "auto"
        && store.preferences().mergePolicy === "auto_admin_when_green"
        && !isQuestionSnoozed(question, started)
        && !this.githubThrottle.blocking({ background: true, now: started })
        && askPrRef
        && askPr
        && autoExpectedHeadSha
        && autoMergeAttemptKey
        && started >= autoCooldownUntil
        && askPr.state === "OPEN"
        && askPr.isDraft !== true
        && askPr.mergeable === "MERGEABLE"
        && askPr.reviewDecision === "REVIEW_REQUIRED"
        && askPr.mergeState === "BLOCKED"
        && ["SUCCESS", "PASS", "NEUTRAL", "NONE"].includes(String(askPr.ci?.state ?? "").toUpperCase())
        && isSoleMergeOrReviewAsk
        && !(fields.threadKey && (byKey.get(fields.threadKey)?.watchOnly || askThread?.watchOnly))
        && !(fields.threadKey && store.mutedUntil(fields.threadKey))
      ) {
        const autoMergeOut = await executeSafePrMerge({
          throttle: this.githubThrottle,
          background: true,
          prRef: askPrRef,
          expectedHeadSha: autoExpectedHeadSha,
          mergePolicy: "auto_admin_when_green",
          allowAdminMerge: true,
          config: this.config,
          ghBin: this.config.bins?.gh ?? "gh",
          run: this.deps.run ?? runCommand
        }).catch(() => null);
        if (autoMergeOut && (autoMergeOut.status === "merged" || autoMergeOut.status === "already_merged")) {
          this._autoAdminMergeCooldown.delete(autoMergeAttemptKey);
          this.recordPrOutcome(autoMergeOut.prRef ?? askPrRef, this.mergeOutcomeRecord(autoMergeOut, autoMergeOut.headRefOid ?? autoExpectedHeadSha), { via: "live-action" });
          store.resolveQuestion(question.id, `auto admin merged ${askPrRef}`);
          this.resolveOutreach(question, "merged", "acted");
          this.clearMergedPrCards(autoMergeOut.prRef ?? askPrRef, { exceptId: question.id });
          const { prefs: updatedPrefs } = recordAutonomousSliceAction(store.preferences(), {
            slice: "auto_admin_when_green",
            threadKey: fields.threadKey ?? null,
            summary: clampText(`Auto Admin-merged ${askPrRef} (green, REVIEW_REQUIRED only)`, 160),
            now: started
          });
          store.savePreferences(updatedPrefs);
          store.recordAction({
            kind: "pr-admin-merge",
            playbook: "auto-admin-merge",
            threadKey: fields.threadKey ?? null,
            questionId: question.id,
            prRef: askPrRef,
            status: "done",
            by: "supervisor",
            reason: autoMergeOut.detail
          });
          continue;
        }
        // Bounded retry cooldown on unsuccessful preflight/merge so transient
        // GitHub errors, rate-limit recovery, or resolved review threads retry
        // cleanly without hammering every scan.
        const parsedRetry = Date.parse(autoMergeOut?.retryAt ?? "");
        const cooldownUntil = Number.isFinite(parsedRetry) && parsedRetry > started
          ? Math.min(parsedRetry, started + 15 * MIN)
          : started + 5 * MIN;
        this._autoAdminMergeCooldown.set(autoMergeAttemptKey, cooldownUntil);
        if (this._autoAdminMergeCooldown.size > 200) {
          this._autoAdminMergeCooldown.delete(this._autoAdminMergeCooldown.keys().next().value);
        }
      }
      // Autonomous recovery for unavailable Paseo or native coding models (e.g.
      // removed/invalid model ID like claude-opus-5-5 or an entire provider
      // family disabled on the proxy): switch to a live working model or
      // alternate healthy provider and resume once instead of stalling in #needs-you.
      const recoverableModelKey = String(fields.threadKey ?? "");
      if (
        this.mode === "auto"
        && fields.kind === "limit"
        && fields.meta?.modelUnavailable === "true"
        && fields.threadKey
        && (recoverableModelKey.startsWith("paseo:") || recoverableModelKey.startsWith("coding:"))
        && !store.mutedUntil(fields.threadKey)
        && !(byKey.get(fields.threadKey)?.watchOnly || askThread?.watchOnly)
        && allowsAutonomousPaseoAction(byKey.get(fields.threadKey) ?? askThread, config, this.runtime)
        && sends < config.limits.maxSendsPerTick
      ) {
        this._autoModelFailoverCooldown ??= new Map();
        const failedModel = String(fields.meta?.failedModel ?? "").trim();
        const failoverKey = `${fields.threadKey}|${failedModel.toLowerCase()}`;
        const nextAllowedAt = this._autoModelFailoverCooldown.get(failoverKey) ?? 0;
        if (started >= nextAllowedAt) {
          this._autoModelFailoverCooldown.set(failoverKey, started + AUTO_MODEL_FAILOVER_COOLDOWN_MS);
          const targetThreadForSwitch = byKey.get(fields.threadKey) ?? askThread ?? null;
          const switched = await this.recoverUnavailableModelSession(fields.threadKey, failedModel, { thread: targetThreadForSwitch });
          if (switched.ok && this.mode === "auto") {
            const liveQ = store.question(question.id);
            const targetThread = byKey.get(fields.threadKey) ?? askThread;
            const ownerPreempted = Boolean(
              !liveQ
              || liveQ.status !== "open"
              || isQuestionSnoozed(liveQ, this.now())
              || (targetThread && store.mutedUntil(targetThread.key))
              || (targetThread && this.ownerAnswerThreads(started).has(targetThread.key))
            );
            const crossProviderPreempted = Boolean(
              !liveQ
              || liveQ.status !== "open"
              || isQuestionSnoozed(liveQ, this.now())
              || (targetThread && this.ownerAnswerThreads(started).has(targetThread.key))
            );
            if (switched.alreadyResumed) {
              if (!crossProviderPreempted && targetThread) {
                sends += 1;
                attempted.add(targetThread.key);
                autoAnsweredThreads.add(targetThread.key);
                store.resolveQuestion(
                  liveQ.id,
                  `auto-failed over unavailable model ${switched.failedModel || ""} -> ${switched.provider}/${switched.model} (${switched.successorKey || "successor"})`.trim()
                );
                this.resolveOutreach(liveQ, "Switch model", "acted");
                store.recordAction({
                  kind: "nudge",
                  playbook: "auto-model-failover",
                  threadKey: switched.successorKey || targetThread.key,
                  route: "paseo-failover",
                  status: "sent",
                  reason: `Auto-failed over unavailable ${switched.failedProvider || "provider"}/${switched.failedModel || "unknown"} -> ${switched.provider}/${switched.model} (${switched.successorKey || "successor"})`,
                  at
                });
                continue;
              }
            } else if (!ownerPreempted && targetThread) {
              const resumeMsg = buildModelRecoveryResumeMessage(switched);
              const sent = await this.deliverToAsker(liveQ, "Switch model", resumeMsg, {
                startedAt: started,
                ownerChoice: null,
                queueIfBusy: true
              });
              if (["sent", "queued"].includes(String(sent?.delivery?.status ?? ""))) {
                sends += 1;
                attempted.add(targetThread.key);
                autoAnsweredThreads.add(targetThread.key);
                const toDesc = switched.sameProvider === false && switched.provider
                  ? `${switched.provider}/${switched.model}`
                  : switched.model;
                store.resolveQuestion(liveQ.id, `auto-switched unavailable model ${switched.failedModel || ""} -> ${toDesc}`.trim());
                this.resolveOutreach(liveQ, "Switch model", "acted");
                store.recordAction({
                  kind: "nudge",
                  playbook: "auto-model-failover",
                  threadKey: targetThread.key,
                  route: sent.delivery.route ?? (recoverableModelKey.startsWith("coding:") ? "coding-send" : "paseo-send"),
                  status: sent.delivery.status,
                  reason: `Auto-switched unavailable model ${switched.failedModel || "unknown"} -> ${toDesc} and resumed`,
                  at
                });
                continue;
              }
            }
          }
        }
      }
      // Historical Owner-Decision Precedent Engine: auto-resolve read-only permissions
      // (`prec_readonly_bash`), owner reviewer policy, consistent historical owner
      // precedents (`>= 0.85`), and reversible goal-progression steps without ever
      // crossing Hard Red Lines (merges, prod deploys, external sends, spend, deletes, SSO).
      if (
        this.mode === "auto"
        && ["prompt", "agent-ask", "agent-card", "stuck"].includes(fields.kind)
        && fields.threadKey
        && !fields.mergeAsk
        && !fields.meta?.ownerGate
        && fields.meta?.ownerBlocker !== "true"
        && !store.mutedUntil(fields.threadKey)
        // Precedents never answer a watch-only session on the owner's behalf,
        // and never race a peer supervisor on a remote Paseo host.
        && !(byKey.get(fields.threadKey)?.watchOnly || askThread?.watchOnly)
        && allowsAutonomousPaseoAction(byKey.get(fields.threadKey) ?? askThread, config, this.runtime)
        && sends < config.limits.maxSendsPerTick
      ) {
        const askActiveGoal = this.activeWork.findActiveGoalForThread(fields.threadKey, askPrRef);
        const precMatch = await this.precedentMemory.evaluateCandidate(
          { question, thread: askThread, pr: askPr, activeGoal: askActiveGoal, preferences: store.preferences() },
          {
            decisionsConfig: this.config.decisions,
            env: this.deps.env ?? process.env,
            fetchImpl: this.deps.decisionsFetch ?? this.deps.fetchImpl,
            meter: (record) => this.usage.model("decisions:precedent", record),
            modelPaused: Boolean(this.modelBudgetPause())
          }
        );
        const precDirective = precMatch?.action === "nudge" && precMatch?.directive
          ? String(precMatch.directive).replace(/^\[OpenAGI supervisor\]\s*/i, "").trim()
          : "";
        const precResponse = precMatch?.matched
          ? (precMatch.action === "answer" && precMatch.answer
              ? { choice: precMatch.answer, message: fields.kind === "prompt" ? precMatch.answer : ownerDelivery(precMatch.answer) }
              : (precDirective
                  ? { choice: precDirective, message: precMatch.directive }
                  : null))
          : null;
        if (precResponse && this.mode === "auto") {
          const liveQ = store.question(question.id);
          const targetThread = byKey.get(fields.threadKey) ?? askThread;
          const route = targetThread ? chooseRoute(targetThread, "auto", this.lastDelivery) : null;
          const uiKey = route === "computer-use" && targetThread ? uiTargetFor(targetThread)?.targetKey ?? null : null;
          const ownerPreempted = Boolean(
            !liveQ
            || liveQ.status !== "open"
            || isQuestionSnoozed(liveQ, this.now())
            || (targetThread && store.mutedUntil(targetThread.key))
            || (targetThread && this.ownerAnswerThreads(started).has(targetThread.key))
          );
          if (!ownerPreempted && targetThread && route && !(deferUi && route === "computer-use") && !(uiKey && typedInto.has(uiKey))) {
            const settling = [];
            const sent = await this.deliverToAsker(liveQ, precResponse.choice, precResponse.message, {
              startedAt: started,
              ownerChoice: precResponse.choice,
              settling
            });
            if (sent?.delivery?.status === "sent") {
              sends += 1;
              attempted.add(targetThread.key);
              autoAnsweredThreads.add(targetThread.key);
              this._lastTickAutoResolved.push(clampText(precMatch.summary, 110));
              if (uiKey) typedInto.add(uiKey);
              const answered = store.answerQuestion(liveQ.id, precResponse.choice);
              this.resolveOutreach(liveQ, precResponse.choice, "acted");
              this.precedentMemory.recordApplication({
                precedentId: precMatch.precedentId,
                threadKey: targetThread.key,
                summary: precMatch.summary,
                confidence: precMatch.confidence,
                source: precMatch.source
              });
              const actionRecord = store.recordAction({
                kind: "nudge",
                playbook: `precedent:${precMatch.precedentId}`,
                threadKey: targetThread.key,
                route: sent.delivery.route ?? route,
                status: "sent",
                reason: clampText(precMatch.summary, 240),
                at
              });
              if (settling.length) {
                this.reopenIfUndelivered(
                  liveQ.id,
                  settling.map((promise) => promise.then((failedKey) => {
                    if (failedKey && actionRecord?.id) {
                      store.updateAction(actionRecord.id, { status: "failed", detail: "background delivery failed" });
                    }
                    return failedKey;
                  })),
                  answered?.answer ?? precResponse.choice
                );
              }
              continue;
            }
          }
        }
      }
      toNotify.push({ id: question.id, reopened: Boolean(question.reopened) });
    }
    // Re-evaluate existing open questions against newly learned consistent owner
    // precedents, standing reviewer policy, and reversible goal-progression steps
    // (bounded to 3 attempted evaluations per tick, settling obsolete questions
    // first, never crossing Hard Red Lines, never re-sending within cooldown).
    if (this.mode === "auto" && sends < config.limits.maxSendsPerTick) {
      let existingPrecEvaluated = 0;
      const currentPrefs = store.preferences();
      const orderedOpen = [...store.openQuestions()].sort(
        (a, b) => (this.precReevalTriedAt.get(a.id) ?? 0) - (this.precReevalTriedAt.get(b.id) ?? 0)
      );
      for (const openQ of orderedOpen) {
        if (this.mode !== "auto" || existingPrecEvaluated >= 3 || sends >= config.limits.maxSendsPerTick) break;
        if (asked.has(openQ.dedupeKey)) continue;
        if (unknown(openQ.threadKeys ?? [openQ.threadKey])) continue;
        if (!["prompt", "agent-ask", "agent-card", "stuck"].includes(openQ.kind)) continue;
        if (openQ.mergeAsk || !openQ.threadKey || isQuestionSnoozed(openQ, started)) continue;
        if (autoAnsweredThreads.has(openQ.threadKey) || attempted.has(openQ.threadKey)) continue;
        if (store.mutedUntil(openQ.threadKey) || this.ownerAnswerThreads(started).has(openQ.threadKey)) continue;
        const decided = decisions.find((decision) => decision.threadKey === openQ.threadKey) ?? null;
        if (decided?.judgePending && openQ.askedBy === "judge") continue;
        const targetThread = byKey.get(openQ.threadKey) ?? null;
        if (openQ.meta?.ownerGate || openQ.meta?.ownerBlocker === "true") continue;
        const cardSettled = openQ.kind === "agent-card" && cardScanned.has(openQ.threadKey);
        const evictable = cappedKinds.has(String(openQ.threadKey ?? "").split(":")[0]) && !cardSettled;
        const threadGone = Boolean(openQ.threadKey) && (targetThread ? Boolean(targetThread.excluded) : !evictable);
        if (threadGone) continue;
        if (!targetThread || targetThread.watchOnly || targetThread.agentStatus === "running") continue;
        if (!allowsAutonomousPaseoAction(targetThread, config, this.runtime)) continue;
        const openPrRef = extractExplicitQuestionPrRef(openQ, targetThread.repo) ?? openQ.prRef ?? targetThread.prRefs?.[0] ?? null;
        const openPr = openPrRef ? (prs.get(openPrRef) ?? null) : null;
        const prMissing = Boolean(parsePrRef(openPrRef)) && !this.skip.github && !prs.has(openPrRef) && !unreadPrs.has(openPrRef);
        const notReady = unreadPrs.has(openPrRef) ? null : notReadyBlocker(openPr);
        const settledReason = settledAsk(openQ, {
          thread: targetThread,
          pr: openPr,
          now: this.now(),
          prMissing,
          threadGone,
          muted: decided?.reason === "muted by owner",
          notReady
        });
        // Skip obsolete/settled asks here so the end-of-tick settlement loop
        // closes them cleanly without restarting completed sessions or racing
        // mid-review owner answers.
        if (settledReason || (openQ.kind !== "prompt" && !standing(openQ) && decided)) continue;
        const ledger = store.ledgerFor(targetThread.key);
        const lastNudgeMs = Math.max(
          Date.parse(ledger.lastNudgeAt ?? "") || 0,
          Date.parse(ledger.nudges.at(-1)?.at ?? "") || 0
        );
        if (openQ.kind !== "prompt") {
          if (started - lastNudgeMs < config.limits.nudgeCooldownMs) continue;
          if ((ledger.attemptsWithoutProgress ?? 0) >= config.limits.maxNudgesWithoutProgress) continue;
        }
        const route = chooseRoute(targetThread, "auto", this.lastDelivery);
        if (!route) continue;
        const uiKey = route === "computer-use" ? uiTargetFor(targetThread)?.targetKey ?? null : null;
        if ((deferUi && route === "computer-use") || (uiKey && typedInto.has(uiKey))) continue;
        const openGoal = this.activeWork.findActiveGoalForThread(openQ.threadKey, openPrRef);
        existingPrecEvaluated += 1;
        this.precReevalTriedAt.set(openQ.id, started);
        const precMatch = await this.precedentMemory.evaluateCandidate(
          { question: openQ, thread: targetThread, pr: openPr, activeGoal: openGoal, preferences: currentPrefs },
          {
            decisionsConfig: this.config.decisions,
            env: this.deps.env ?? process.env,
            fetchImpl: this.deps.decisionsFetch ?? this.deps.fetchImpl,
            meter: (record) => this.usage.model("decisions:precedent", record),
            modelPaused: Boolean(this.modelBudgetPause())
          }
        );
        // Recheck live mode, question status, mute, and in-flight/recent owner
        // answers after awaiting evaluation so an automatic response can never
        // fire after leaving Auto or contradict the owner's decision.
        if (this.mode !== "auto") break;
        const openDirective = precMatch?.action === "nudge" && precMatch?.directive
          ? String(precMatch.directive).replace(/^\[OpenAGI supervisor\]\s*/i, "").trim()
          : "";
        const precResponse = precMatch?.matched
          ? (precMatch.action === "answer" && precMatch.answer
              ? { choice: precMatch.answer, message: openQ.kind === "prompt" ? precMatch.answer : ownerDelivery(precMatch.answer) }
              : (openDirective
                  ? { choice: openDirective, message: precMatch.directive }
                  : null))
          : null;
        if (!precResponse) continue;
        const liveOpenQ = store.question(openQ.id);
        if (
          !liveOpenQ
          || liveOpenQ.status !== "open"
          || isQuestionSnoozed(liveOpenQ, this.now())
          || store.mutedUntil(targetThread.key)
          || this.ownerAnswerThreads(started).has(targetThread.key)
        ) {
          continue;
        }
        const settling = [];
        const sent = await this.deliverToAsker(liveOpenQ, precResponse.choice, precResponse.message, {
          startedAt: started,
          ownerChoice: precResponse.choice,
          settling
        });
        if (sent?.delivery?.status === "sent") {
          sends += 1;
          attempted.add(targetThread.key);
          autoAnsweredThreads.add(targetThread.key);
          this._lastTickAutoResolved.push(clampText(precMatch.summary, 110));
          if (uiKey) typedInto.add(uiKey);
          const answered = store.answerQuestion(liveOpenQ.id, precResponse.choice);
          this.resolveOutreach(liveOpenQ, precResponse.choice, "acted");
          this.precedentMemory.recordApplication({
            precedentId: precMatch.precedentId,
            threadKey: targetThread.key,
            summary: precMatch.summary,
            confidence: precMatch.confidence,
            source: precMatch.source
          });
          const actionRecord = store.recordAction({
            kind: "nudge",
            playbook: `precedent:${precMatch.precedentId}`,
            threadKey: targetThread.key,
            route: sent.delivery.route ?? route,
            status: "sent",
            reason: clampText(precMatch.summary, 240),
            at
          });
          if (settling.length) {
            this.reopenIfUndelivered(
              liveOpenQ.id,
              settling.map((promise) => promise.then((failedKey) => {
                if (failedKey && actionRecord?.id) {
                  store.updateAction(actionRecord.id, { status: "failed", detail: "background delivery failed" });
                }
                return failedKey;
              })),
              answered?.answer ?? precResponse.choice
            );
          }
        }
      }
    }
    // Rebuilt with its carried members, a group can need fewer chunks: an
    // older chunk not asked again whose members all sit in a chunk of the
    // same kind asked now, or were read and cleared, is superseded, so no
    // thread is in two open groups (and resumed twice).
    if (carried.size) {
      const kindOf = (question) => (question.threadKey ? null : Object.keys(GROUPED_KINDS).find((name) => String(question.dedupeKey ?? "").replace(/:\d+$/, "") === GROUPED_KINDS[name].dedupeKey));
      const regrouped = new Map();
      for (const question of store.openQuestions()) {
        const kind = kindOf(question);
        if (!kind || !asked.has(question.dedupeKey)) continue;
        for (const key of question.threadKeys ?? []) regrouped.set(`${kind}|${key}`, true);
      }
      for (const question of store.openQuestions()) {
        const kind = kindOf(question);
        if (!kind || asked.has(question.dedupeKey) || !question.threadKeys?.length) continue;
        if (!question.threadKeys.some((key) => regrouped.has(`${kind}|${key}`))) continue;
        if (!question.threadKeys.every((key) => regrouped.has(`${kind}|${key}`) || !unknown([key]))) continue;
        store.resolveQuestion(question.id, "regrouped: its threads moved to another group");
        this.resolveOutreach(question, "resolved", "dismissed");
      }
    }
    // Route safe, reversible operational blockers (disk cleanup, runner
    // capacity, CI infra, service health) to a standing service-owner steward
    // instead of paging the owner in Needs You.
    if (this.mode === "auto") {
      try {
        const delegated = await this.delegateOperationalBlockers(toNotify, {
          byKey,
          prs,
          unreadPrs,
          cappedKinds,
          cardScanned,
          fromFailedSource,
          started,
          config,
          deferUi,
          typedInto,
          attempted,
          sends
        });
        sends += delegated.sentCount;
        if (delegated.delegatedIds.size) {
          for (let i = toNotify.length - 1; i >= 0; i -= 1) {
            if (delegated.delegatedIds.has(toNotify[i].id)) toNotify.splice(i, 1);
          }
        }
      } catch { /* steward delegation is best-effort and never blocks the tick */ }
    }
    // The supervisor reviews its own list before a new question reaches the
    // owner, so junk never pings; the main does not see it before then either.
    this.awaitingReview = this.config.review?.enabled
      ? new Set(toNotify.map(({ id }) => id).filter((id) => !shownBefore.has(id) && !bypassesBackgroundReview(store.question(id))))
      : new Set();
    let unsettled = new Set();
    try {
      // A scan the idle watcher started is for sends: the review waits for
      // the next scheduled one, and new questions stay held until then.
      unsettled = skipReview ? new Set(this.awaitingReview) : await this.reviewOpenQuestions({ asked, byKey, items, unreadPrs, fetchedPrs: prs });
    } finally {
      // A new one the review did not get to (the batch cap, a deferred
      // close) waits for the next review; a failed review lets all out.
      this.awaitingReview = new Set([...this.awaitingReview].filter((id) => unsettled.has(id)));
    }
    const notifyPrefs = store.preferences();
    for (const { id, reopened } of toNotify) {
      const question = store.question(id);
      if (question?.status !== "open" || this.awaitingReview.has(id)) continue;
      // Asked again while the owner's Later holds: nothing is announced, and
      // its outreach copy stays down (it comes back when the snooze ends).
      if (isQuestionSnoozed(question, this.now())) continue;
      if (isSuppressedByQuietCadence(question, notifyPrefs)) continue;
      const keys = question.threadKeys ?? (question.threadKey ? [question.threadKey] : []);
      if (keys.length && keys.every((key) => store.mutedUntil(key))) continue;
      // Context first: a new decision missing its goal, assignment, progress,
      // blocker, or options waits while its owning agent fills them in.
      // Goal-Contract owner gates/blockers already carry structured Goal + Progress +
      // Blocker context and must alert the owner immediately without re-prompting the agent.
      if (!(question.meta?.goalContractId && question.meta?.ownerBlocker === "true")) {
        try {
          const gate = await this.gateDecisionContext(question, { byKey, budgetLeft: config.limits.maxSendsPerTick - sends, started });
          if (gate.sent) sends += 1;
          if (gate.hold) continue;
        } catch { /* the context gate never blocks a notification on its own failure */ }
      }
      // A blip closed it: its own outreach copy comes back, not a new one.
      if (reopened) this.reopenOutreach(question);
      if (this.questionDirective(question)) continue;
      try { await this.notifier.notifyQuestion(question); } catch { /* notification is best-effort */ }
    }

    // How long an idle-watcher scan takes to reach its sends: the watcher
    // starts the next one that much before the owner is away long enough.
    if (skipReview) this.awayLeadMs = this.now() - started;
    // A thread that just got the owner's answer gets no automatic nudge too.
    const answeredNow = await this.deliverQueuedAnswers({
      byKey, started, cappedKinds, asked, sourceUnknown: fromFailedSource, budget: config.limits.maxSendsPerTick, deferUi,
      decided: new Set(items.map((item) => item.thread.key))
    });
    // Kept answers share the tick's send budget, and their app conversations
    // (a Conductor tab and the Codex thread it hosts) get nothing else now.
    sends += answeredNow.sent;
    for (const key of answeredNow.uiKeys) typedInto.add(key);
    // Chats an app restart stopped get their one resume, and nothing else now.
    const restartedNow = await this.resumeAfterRestart({ byKey, started, deferUi, sourceUnknown: fromFailedSource });
    sends += restartedNow.sent;
    for (const key of restartedNow.uiKeys) typedInto.add(key);
    for (const key of restartedNow.threads) answeredNow.threads.add(key);
    for (const key of autoAnsweredThreads) answeredNow.threads.add(key);

    // Resumes first, then the thread tried longest ago, so a few threads that
    // cannot be reached never hold every slot while a stopped one waits.
    const lastTried = (decision) => Date.parse(store.ledgerFor(decision.threadKey).nudges.at(-1)?.at ?? "") || 0;
    const sendOrder = decisions
      .map((decision, index) => ({ decision, index, first: SEND_FIRST.has(decision.playbook) ? 0 : 1, tried: lastTried(decision) }))
      .sort((a, b) => a.first - b.first || a.tried - b.tried || a.index - b.index)
      .map(({ decision }) => decision);
    // Only a send that got past the app's checks spends a slot; blocked tries
    // are cheap but still bounded.
    let tries = 0;
    // A computer-use send that timed out or lost Open Computer Use leaves
    // the app agent busy or restarting: the rest of the tick's typing waits.
    let uiStalled = answeredNow.uiStalled === true;
    const judgeOn = (Boolean(this.nudgeJudge?.enabled) && typeof this.nudgeJudge?.judge === "function")
      || (Boolean(this.decisionsGate?.enabled) && typeof this.decisionsGate?.evaluateBatch === "function");
    for (const decision of sendOrder) {
      if (this.ownerDirective({ ...byKey.get(decision.threadKey), threadKey: decision.threadKey, prRef: decision.prRef ?? items.find(item => item.thread.key === decision.threadKey)?.pr?.ref }, "act")) continue;
      if (!SENDING.has(decision.action) || !decision.message) continue;
      if (decision.notBefore && Date.parse(decision.notBefore) > started) continue;
      if (answeredNow.threads.has(decision.threadKey)) continue;
      const targetKey = decision.action === "escalate-manager" ? (decision.targetKey ?? manager?.key ?? null) : decision.threadKey;
      const target = targetKey ? byKey.get(targetKey) : null;
      const record = {
        threadKey: decision.threadKey, targetKey, playbook: decision.playbook, route: decision.route,
        head: items.find((item) => item.thread.key === decision.threadKey)?.pr?.headOid ?? null,
        message: decision.message, reason: decision.reason, progressMark: decision.progressMark ?? null, kind: decision.action,
        threadFacts: threadFacts.get(decision.threadKey) ?? null,
        ...(decision.judged ? { judged: true } : {}),
        ...(decision.requiresJudge ? { requiresJudge: true } : {}),
        ...(decision.messageHash ? { messageHash: decision.messageHash, factsKey: decision.factsKey ?? null, facts: decision.facts ?? null } : {}),
        ...(decision.budget?.key ? { budget: decision.budget } : {})
      };
      const existing = openActions.find((action) => action.threadKey === record.threadKey && action.playbook === record.playbook);
      if (existing) seenActions.add(existing.id);

      // Contextual idle-review placeholders must never be recorded as planned/proposed
      // or sent without an explicit judge/decisions verdict in the current scan.
      if (decision.requiresJudge && !decision.judged) {
        decision.reason = `${decision.reason}; held: not judged this scan`;
        continue;
      }

      // The live mode, not the tick's: the owner may have left Auto mid-scan.
      const liveMode = this.mode;
      if (liveMode !== "auto" || !target || !decision.route) {
        const status = liveMode === "propose" && target && decision.route ? "proposed" : "planned";
        if (existing) store.updateAction(existing.id, { ...record, status, at });
        else store.recordAction({ ...record, status, at });
        continue;
      }
      if (sends >= config.limits.maxSendsPerTick || tries >= config.limits.maxSendsPerTick * 2) {
        decision.reason = `${decision.reason}; deferred: send cap`;
        continue;
      }
      if (uiStalled && decision.route === "computer-use") {
        decision.reason = `${decision.reason}; deferred: Open Computer Use stalled`;
        continue;
      }
      if (deferUi && decision.route === "computer-use") {
        decision.reason = `${decision.reason}; deferred: remote scan`;
        continue;
      }
      // The judge reads every automatic nudge first: one this scan did not
      // judge (the owner switched to Auto after judgeNudges ran) waits for
      // the next scan instead of going out unread.
      if (!decision.judged && (decision.requiresJudge || (judgeOn && judgeable(decision, target)))) {
        decision.reason = `${decision.reason}; held: not judged this scan`;
        continue;
      }
      const uiKey = decision.route === "computer-use" ? uiTargetFor(target)?.targetKey ?? null : null;
      if (uiKey && typedInto.has(uiKey)) continue;
      if (store.mutedUntil(decision.threadKey) || store.mutedUntil(targetKey)) {
        decision.reason = `${decision.reason}; held: muted by owner`;
        continue;
      }
      if (decision.action === "nudge" && (this.pushing.has(decision.threadKey) || this.ownerAnswerThreads(started).has(decision.threadKey))) {
        decision.reason = `${decision.reason}; held: owner answered`;
        continue;
      }
      if (decision.action === "nudge") {
        const maxPerDay = resolveMaxNudgesPerThreadPerDay(store, config);
        const nudgeCount24h = countThreadNudgesInWindow(store, decision.threadKey, { now: started });
        if (nudgeCount24h >= maxPerDay) {
          decision.reason = `${decision.reason}; held: 24h auto-nudge cap (${nudgeCount24h}/${maxPerDay})`;
          this.surfaceNudgeCapQuestion(decision.threadKey, {
            target,
            count: nudgeCount24h,
            maxPerDay,
            playbook: decision.playbook,
            asked
          });
          continue;
        }
        const staleAtMs = lastStaleNudgeAt(store, decision.threadKey);
        if (staleAtMs !== null && (started - staleAtMs) < STALE_NUDGE_COOLDOWN_MS) {
          const minsLeft = Math.max(1, Math.ceil((STALE_NUDGE_COOLDOWN_MS - (started - staleAtMs)) / 60_000));
          decision.reason = `${decision.reason}; held: stale nudge backoff (${minsLeft}m left)`;
          continue;
        }
      }
      const item = items.find((entry) => entry.thread.key === decision.threadKey);
      const mergedPrCiFailing = Boolean(
        item?.pr?.state === "MERGED" && inspectPrVerificationStatus(item.pr).failing
      );
      const postMergeGoalContinue = decision.playbook === "goal-contract-continue"
        && (!item?.pr || item.pr.state === "MERGED")
        && (
          [
            "deploy",
            "qa",
            "fix_qa_bugs",
            "remaining_milestones",
            "train_and_eval",
            "verify_benchmarks",
            "prepare_assets_and_screenshots",
            "build_and_upload"
          ].includes(decision.goalContractMeta?.nextStage)
          || (
            item?.pr?.state === "MERGED"
            && decision.goalContractMeta?.nextStage === "implement_and_verify"
            && (mergedPrCiFailing || /verification|failing|unsatisfied|ci\s+checks|required\s+checks/i.test(String(decision.reason ?? "")))
          )
        );
      if (decision.action === "nudge" && this._lastTickRemediation.get(decision.threadKey)?.status === "held") continue;
      if (decision.action === "nudge" && !postMergeGoalContinue) {
        const settled = await this.prSettledBeforeSend(item?.thread ?? target, item?.pr ?? null, decision);
        if (settled) {
          if (decision.playbook === "goal-continuation") {
            const settledGoal = this.activeWork?.findActiveGoalForThread?.(decision.threadKey, item?.pr?.ref ?? target?.prRefs?.[0] ?? null);
            if (settledGoal && !settledGoal.awaitingFollowup) {
              settledGoal.awaitingFollowup = true;
              settledGoal.awaitingFollowupSource = "pr_settled";
              this.activeWork._save?.();
            }
          }
          const detail = `not sent: ${settled}`;
          if (existing) store.updateAction(existing.id, { ...record, status: "stale", detail, at });
          else store.recordAction({ ...record, status: "stale", detail, at });
          continue;
        }
      }
      // An owner answer that started after the judge read (during the
      // review, the notifications, the kept answers, an earlier send or the
      // PR read just above) goes first: checked again right before each send.
      if (decision.action === "nudge" && target?.meta?.paseoClosed) {
        const playbookStr = String(decision.playbook ?? "");
        const isActionableRespawnPlaybook = ["resume", "merge-ready", "goal-continuation"].includes(playbookStr)
          || playbookStr.startsWith("unblock-");
        const hasUnsettledPr = Boolean(item?.pr && !SETTLED_PR_STATES.has(String(item.pr.state ?? "").toUpperCase()));
        const respawnGoal = this.activeWork?.findActiveGoalForThread?.(decision.threadKey, item?.pr?.ref ?? target?.prRefs?.[0] ?? null) ?? null;
        const hasActiveGoal = Boolean(respawnGoal && respawnGoal.state !== "done" && !respawnGoal.outcomeVerified && respawnGoal.state !== "paused");
        const respawnChain = store.failoverChainInfo?.(target.key) ?? { recentHops: 0 };
        this._paseoClosedRespawnCooldown ??= new Map();
        const respawnCooldownClear = (this._paseoClosedRespawnCooldown.get(target.key) ?? 0) <= started;
        const canRespawnPaseoClosed = this.mode === "auto"
          && String(target.key ?? "").startsWith("paseo:")
          && isActionableRespawnPlaybook
          && (hasUnsettledPr || hasActiveGoal)
          && !target.watchOnly
          && !target.meta?.isSubagent
          && !target.meta?.paseoBackground
          && !target.meta?.parentAgentId
          && !store.mutedUntil(target.key)
          && allowsAutonomousPaseoAction(target, config, this.runtime)
          && respawnChain.recentHops < 2
          && respawnCooldownClear;
        if (canRespawnPaseoClosed) {
          this._paseoClosedRespawnCooldown.set(target.key, started + AUTO_MODEL_FAILOVER_COOLDOWN_MS);
          const respawnReason = clampText(`Respawning sleeping Paseo session (${playbookStr}): ${decision.reason || decision.message || "continue actionable work"}`, 220);
          const switched = await this.switchPaseoProvider(target.key, { reason: respawnReason });
          if (switched?.ok) {
            if (!switched.reused) sends += 1;
            attempted.add(decision.threadKey);
            failedOverKeys.add(decision.threadKey);
            this._lastTickRemediation.set(decision.threadKey, {
              status: "switching_model",
              action: "respawn_paseo_closed",
              fromProvider: switched.fromProvider ?? String(target.meta?.provider ?? "").split("/")[0] ?? null,
              fromModel: switched.fromModel ?? target.meta?.model ?? null,
              toProvider: switched.toProvider ?? String(switched.provider ?? "").split("/")[0] ?? null,
              toModel: switched.toModel ?? (String(switched.provider ?? "").split("/").slice(1).join("/") || null),
              newKey: switched.newKey ?? null,
              summary: clampText(`Respawned sleeping Paseo session into ${switched.newKey || switched.provider || "continuation"}`, 180),
              at
            });
            continue;
          }
        }
        decision.reason = `${decision.reason}; held: Paseo session sleeping`;
        continue;
      }
      if (decision.action === "nudge" && !allowsAutonomousPaseoAction(target, config, this.runtime)) {
        decision.reason = `${decision.reason}; held: remote Paseo host owned by peer supervisor`;
        continue;
      }
      if (decision.action === "nudge" && (this.pushing.has(decision.threadKey) || this.ownerAnswerThreads(started).has(decision.threadKey))) {
        decision.reason = `${decision.reason}; held: owner answered`;
        continue;
      }
      if (store.mutedUntil(decision.threadKey) || store.mutedUntil(targetKey)) {
        decision.reason = `${decision.reason}; held: muted by owner`;
        continue;
      }
      const staleGoalReason = this.staleGoalContinuationReason(decision, target, item);
      if (staleGoalReason) {
        const detail = `not sent: ${staleGoalReason}`;
        decision.reason = `${decision.reason}; held: ${staleGoalReason}`;
        if (existing) store.updateAction(existing.id, { ...record, status: "stale", detail, at });
        else store.recordAction({ ...record, status: "stale", detail, at });
        continue;
      }
      if (decision.action === "nudge" && !decision.allowRetryRepeat && repeatsLastSend(target, store.ledgerFor(decision.threadKey), decision.messageHash)) continue;
      if (uiKey) typedInto.add(uiKey);
      tries += 1;
      attempted.add(decision.threadKey);
      const sentAt = new Date(this.now()).toISOString();
      this.pushing.add(decision.threadKey);
      try {
        const delivery = await this.executor.deliver({ thread: target, message: decision.message, route: decision.route, playbook: decision.playbook, actionId: existing?.id ?? null });
        if ((delivery.route ?? decision.route) === "computer-use") this.noteUiResult(target, delivery);
        if (delivery.status !== "blocked") sends += 1;
        if (["sent", "queued"].includes(String(delivery.status ?? "")) && !this._lastTickRemediation.has(decision.threadKey)) {
          this._lastTickRemediation.set(decision.threadKey, {
            status: "auto_retrying",
            action: decision.playbook || "nudge",
            summary: clampText(decision.reason || "Auto-nudged session", 180),
            at: sentAt
          });
        }
        if (delivery.status === "sent" && decision.precedentMeta) {
          this.precedentMemory.recordApplication({
            ...decision.precedentMeta,
            threadKey: decision.threadKey
          });
        }
        if (delivery.status === "sent" && decision.goalContractMeta) {
          const prevRec = this.goalContracts.get(decision.threadKey);
          const prevStage = prevRec?.currentStage ?? null;
          const prevContinuationAt = prevRec?.lastContinuationAt ?? null;
          this.goalContracts.recordContinuation(decision.threadKey, {
            nextStage: decision.goalContractMeta.nextStage,
            at: this.now()
          });
          if (delivery.done && typeof delivery.done.then === "function") {
            delivery.done.then((reached) => {
              if (reached) return;
              this.goalContracts.refundContinuation(decision.threadKey, {
                prevStage,
                prevContinuationAt,
                at: this.now()
              });
            }).catch(() => { /* best-effort */ });
          }
        }
        if (decision.route === "computer-use" && UI_STALLED.test(String(delivery.detail ?? ""))) uiStalled = true;
        if (!existing && !delivery.actionId) store.recordAction({ ...record, status: delivery.status, detail: delivery.detail, at });
        else if (delivery.actionId) store.updateAction(delivery.actionId, { reason: record.reason, message: record.message, threadKey: record.threadKey, targetKey });
        this.recordSend(record, delivery, sentAt);
      } finally { this.pushing.delete(decision.threadKey); }
    }

    // Autonomous red-CI / rebase / unverified-checks recovery for open premature
    // merge cards in Auto mode: instead of leaving the owner with a "Have agent
    // fix CI" card, nudge the idle routable coding session directly within
    // bounded retry limits and settle the premature merge card until CI is green.
    if (this.mode === "auto" && sends < config.limits.maxSendsPerTick) {
      for (const openQ of store.openQuestions()) {
        if (this.mode !== "auto" || sends >= config.limits.maxSendsPerTick) break;
        if (String(openQ.dedupeKey ?? "").startsWith("held:")) continue;
        if (hasFollowupChoice(openQ)) continue;
        if (this.questionDirective(openQ, "act") || !(openQ.kind === "ready" || openQ.mergeAsk === true || isPrMergeOrApprovalQuestion(openQ))) continue;
        if (!openQ.threadKey || isQuestionSnoozed(openQ, started)) continue;
        if (openQ.meta?.ownerGate || openQ.meta?.ownerBlocker === "true" || openQ.meta?.ownerBlocker === true) continue;
        if (attempted.has(openQ.threadKey) || this.pushing.has(openQ.threadKey)) continue;
        if (store.mutedUntil(openQ.threadKey) || this.ownerAnswerThreads(started).has(openQ.threadKey)) continue;
        const targetThread = byKey.get(openQ.threadKey)
          ?? this.lastThreads.get(openQ.threadKey)
          ?? this.knownThreads.get(openQ.threadKey)
          ?? this.syntheticCodingThread?.(openQ.threadKey)
          ?? null;
        if (!targetThread || targetThread.watchOnly || targetThread.excluded || targetThread.archived) continue;
        if (targetThread.agentStatus === "running") continue;
        if (!allowsAutonomousPaseoAction(targetThread, config, this.runtime)) continue;
        const route = chooseRoute(targetThread, "auto", this.lastDelivery);
        if (!DIRECT_CODING_ROUTES.has(route) && !(targetThread.meta?.paseoClosed && String(targetThread.key ?? "").startsWith("paseo:"))) continue;
        const openPrRef = extractExplicitQuestionPrRef(openQ, targetThread.repo) ?? openQ.prRef ?? targetThread.prRefs?.[0] ?? null;
        if (!openPrRef || unreadPrs.has(openPrRef)) continue;
        const openPr = prs.get(openPrRef) ?? null;
        const fixable = agentFixablePrBlockers(openPr);
        if (!fixable.length) continue;
        if (targetThread.meta?.paseoClosed) {
          const respawnChain = store.failoverChainInfo?.(targetThread.key) ?? { recentHops: 0 };
          this._paseoClosedRespawnCooldown ??= new Map();
          const respawnCooldownClear = (this._paseoClosedRespawnCooldown.get(targetThread.key) ?? 0) <= started;
          const canRespawnClosedPr = String(targetThread.key ?? "").startsWith("paseo:")
            && !targetThread.meta?.isSubagent
            && !targetThread.meta?.paseoBackground
            && !targetThread.meta?.parentAgentId
            && !SETTLED_PR_STATES.has(String(openPr?.state ?? "").toUpperCase())
            && respawnChain.recentHops < 2
            && respawnCooldownClear;
          if (!canRespawnClosedPr) continue;
          this._paseoClosedRespawnCooldown.set(targetThread.key, started + AUTO_MODEL_FAILOVER_COOLDOWN_MS);
          const respawnReason = clampText(`${openPrRef} is not ready to merge (${fixable.join("; ")}). Respawning sleeping Paseo session to fix checks/conflicts.`, 220);
          const switched = await this.switchPaseoProvider(targetThread.key, { reason: respawnReason });
          if (switched?.ok) {
            if (!switched.reused) sends += 1;
            attempted.add(targetThread.key);
            failedOverKeys.add(targetThread.key);
            this._lastTickRemediation.set(targetThread.key, {
              status: "switching_model",
              action: "respawn_paseo_closed",
              fromProvider: switched.fromProvider ?? String(targetThread.meta?.provider ?? "").split("/")[0] ?? null,
              fromModel: switched.fromModel ?? targetThread.meta?.model ?? null,
              toProvider: switched.toProvider ?? String(switched.provider ?? "").split("/")[0] ?? null,
              toModel: switched.toModel ?? (String(switched.provider ?? "").split("/").slice(1).join("/") || null),
              newKey: switched.newKey ?? null,
              summary: clampText(`Respawned sleeping Paseo session for ${openPrRef} into ${switched.newKey || switched.provider || "continuation"}`, 180),
              at
            });
            store.resolveQuestion(openQ.id, `PR no longer ready (${fixable[0]}); respawned sleeping Paseo session ${switched.newKey || "continuation"} to fix`);
            this.resolveOutreach(openQ, "resolved", "dismissed");
          }
          continue;
        }
        const ledger = store.ledgerFor(targetThread.key);
        const maxAttempts = config.limits.maxNudgesWithoutProgress ?? DEFAULTS.maxNudgesWithoutProgress;
        if ((ledger.attemptsWithoutProgress ?? 0) >= maxAttempts) continue;
        const lastNudgeMs = Math.max(
          Date.parse(ledger.lastNudgeAt ?? "") || 0,
          Date.parse(ledger.nudges.at(-1)?.at ?? "") || 0
        );
        if (lastNudgeMs > 0 && started - lastNudgeMs < config.limits.nudgeCooldownMs) continue;
        const maxPerDay = resolveMaxNudgesPerThreadPerDay(store, config);
        const nudgeCount24h = countThreadNudgesInWindow(store, targetThread.key, { now: started });
        if (nudgeCount24h >= maxPerDay) {
          this.surfaceNudgeCapQuestion(targetThread.key, {
            target: targetThread,
            count: nudgeCount24h,
            maxPerDay,
            playbook: "merge-ready",
            asked
          });
          continue;
        }
        const staleAtMs = lastStaleNudgeAt(store, targetThread.key);
        if (staleAtMs !== null && (started - staleAtMs) < STALE_NUDGE_COOLDOWN_MS) continue;
        const recoveryMsg = `${SUPERVISOR_PREFIX} ${openPrRef} is not ready to merge (${fixable.join("; ")}). Please inspect the failing checks, rebase/resolve any conflicts, push your commits, and verify CI turns green before asking to merge.`;
        const messageHash = shortHash(recoveryMsg);
        if (repeatsLastSend(targetThread, ledger, messageHash)) continue;
        const fourHoursAgo = started - 4 * 60 * MIN;
        const recentSameHeadMergeReady = (ledger.nudges ?? []).filter((entry) => {
          if (entry?.playbook !== "merge-ready" || entry?.status !== "sent") return false;
          const ts = Date.parse(entry.sentAt ?? entry.at ?? "") || 0;
          if (ts < fourHoursAgo) return false;
          return !openPr.headOid || !entry.progressMark?.head || entry.progressMark.head === openPr.headOid;
        });
        if (recentSameHeadMergeReady.length >= 2) continue;
        const progressMark = { head: openPr.headOid ?? null, unresolved: Number.isFinite(openPr.unresolvedThreads) ? openPr.unresolvedThreads : null };
        const record = {
          kind: "nudge",
          playbook: "merge-ready",
          threadKey: targetThread.key,
          targetKey: targetThread.key,
          route,
          reason: `autonomous CI/rebase recovery before merge: ${fixable.join("; ")}`,
          message: recoveryMsg,
          messageHash,
          progressMark,
          prRef: openPrRef
        };
        const sentAt = new Date(this.now()).toISOString();
        attempted.add(targetThread.key);
        this.pushing.add(targetThread.key);
        try {
          const delivery = await this.executor.deliver({
            thread: targetThread,
            message: recoveryMsg,
            route,
            playbook: "merge-ready"
          });
          if (delivery.status !== "blocked") sends += 1;
          if (!delivery.actionId) store.recordAction({ ...record, status: delivery.status, detail: delivery.detail, at: sentAt });
          else store.updateAction(delivery.actionId, { reason: record.reason, message: record.message, threadKey: record.threadKey, targetKey: targetThread.key });
          this.recordSend(record, delivery, sentAt);
          if (["sent", "queued"].includes(delivery.status)) {
            store.resolveQuestion(openQ.id, `PR no longer ready (${fixable[0]}); auto-nudged agent to fix`);
            this.resolveOutreach(openQ, "resolved", "dismissed");
          }
        } finally {
          this.pushing.delete(targetThread.key);
        }
      }
    }

    // A planned/proposed action the policy no longer wants is stale.
    // (Storage records its own plans; they are not tick decisions.)
    // A deferred thread's stands only while what discovery shows of it is
    // what the action was made on: one that moved on is stale too.
    // Owner policy applies to it as it would on a read: a mute ends it.
    const movedOn = (action) => deferred.has(action.threadKey) && (threadFacts.get(action.threadKey) !== action.threadFacts
      || Boolean(store.mutedUntil(action.threadKey) || (action.targetKey && store.mutedUntil(action.targetKey))));
    for (const action of openActions) {
      if (action.kind !== "storage" && !seenActions.has(action.id) && (!unknown([action.threadKey]) || movedOn(action))) store.updateAction(action.id, { status: "stale" });
    }
    // A question whose condition is gone closes itself once its thread was
    // decided again this tick without asking. An agent's own ask and a
    // ready PR stand until settled (settledAsk), whatever the state reads.
    for (const question of store.openQuestions()) {
      if (asked.has(question.dedupeKey)) continue;
      if (
        String(question.dedupeKey ?? "").startsWith("nudge-cap:")
        && question.threadKey
        && !store.mutedUntil(question.threadKey)
      ) {
        const capKnown = byKey.get(question.threadKey);
        const capGone = capKnown ? Boolean(capKnown.excluded) : false;
        const maxPerDay = resolveMaxNudgesPerThreadPerDay(store, config);
        if (!capGone && countThreadNudgesInWindow(store, question.threadKey, { now: started }) >= maxPerDay) {
          continue;
        }
      }
      if (unknown(question.threadKeys ?? [question.threadKey])) continue;
      // A failed disk read is unknown: its questions wait for a good one.
      if (storageUnknown && String(question.dedupeKey ?? "").startsWith("infra:storage:")) continue;
      const decided = question.threadKey ? decisions.find((decision) => decision.threadKey === question.threadKey) : null;
      // The judge has not read this chat again yet: whether the agent still
      // asks is unknown, so its question stands.
      if (decided?.judgePending && question.askedBy === "judge") continue;
      const supervisorOwned = !question.threadKey && /^(infra:|limit:group|open:group|deliver:group)/.test(String(question.dedupeKey ?? ""));
      // Its thread left the scan (aged out of the lookback) or is now out of
      // scope, while its source read fine: nothing is left to answer. A
      // source that hit its cap only proves absence for excluded threads,
      // and for a card its complete card scan settled (no card open now).
      const known = question.threadKey ? byKey.get(question.threadKey) : null;
      const cardSettled = question.kind === "agent-card" && cardScanned.has(question.threadKey);
      const evictable = cappedKinds.has(String(question.threadKey ?? "").split(":")[0]) && !cardSettled;
      const threadGone = Boolean(question.threadKey) && (known ? Boolean(known.excluded) : !evictable);
      // A group member a capped scan left out may still be failing.
      if (!question.threadKey && (question.threadKeys ?? []).some((member) => !byKey.has(member) && cappedKinds.has(String(member).split(":")[0]))) continue;
      if (standing(question) || question.kind === "session-error") {
        const ref = this.inferQuestionPrRef(question, known);
        const prMissing = Boolean(parsePrRef(ref)) && !this.skip.github && !prs.has(ref) && !unreadPrs.has(ref);
        // A PR this scan could not read keeps its last settled read only.
        const notReady = unreadPrs.has(ref) ? null : notReadyBlocker(prs.get(ref));
        const qLedger = question.threadKey ? store.ledgerFor(question.threadKey) : null;
        const retriesExhausted = Boolean(
          qLedger
          && (qLedger.attemptsWithoutProgress ?? 0) >= (config.limits.maxNudgesWithoutProgress ?? DEFAULTS.maxNudgesWithoutProgress)
        );
        const reason = settledAsk(question, { thread: known, pr: prs.get(ref), prMissing, threadGone, muted: decided?.reason === "muted by owner", notReady, now: this.now(), retriesExhausted });
        if (reason) {
          store.resolveQuestion(question.id, reason);
          this.resolveOutreach(question, "resolved", "dismissed");
        }
        continue;
      }
      if (decided || supervisorOwned || threadGone) {
        const reason = decided ? `${decided.state}: ${decided.reason}` : threadGone ? `thread ${known?.excluded ?? "left the scan"}` : "no longer asked";
        store.resolveQuestion(question.id, reason);
        this.resolveOutreach(question, "resolved", "dismissed");
      }
    }
    // Age out truly ancient un-pinned agent-asks (>7 days since the agent asked
    // with no agent activity in the last 7 days) even when the thread left a
    // capped scan or had judgePending, so month-old ghosts cannot linger.
    for (const question of store.openQuestions()) {
      if (question.kind !== "agent-ask" || question.pinned === true || !question.agentAskedAt || isQuestionSnoozed(question, started)) continue;
      if (fromFailedSource(question.threadKeys ?? [question.threadKey])) continue;
      const known = question.threadKey ? (byKey.get(question.threadKey) ?? this.lastThreads?.get?.(question.threadKey) ?? null) : null;
      const askedMs = Date.parse(String(question.agentAskedAt));
      const threadAgentMs = Date.parse(String(known?.lastAgentAt ?? ""));
      const latestAgentAskMs = Number.isFinite(threadAgentMs) ? Math.max(askedMs, threadAgentMs) : askedMs;
      if (Number.isFinite(askedMs) && (started - latestAgentAskMs) > STALE_AGENT_ASK_MAX_AGE_MS) {
        store.resolveQuestion(question.id, "stale: agent asked >7d ago with no new activity");
        this.resolveOutreach(question, "expired", "dismissed");
      }
    }
    // Deduplicate overlapping open session-error cards (keep newest per thread)
    // and duplicate open stuck cards for the exact same PR + head SHA.
    const openNow = store.openQuestions();
    const sortNewestFirst = (list) => [...list].reverse().sort((a, b) =>
      (Date.parse(b.createdAt ?? b.updatedAt ?? "") || 0) - (Date.parse(a.createdAt ?? a.updatedAt ?? "") || 0)
    );
    const sessionErrorsByThread = new Map();
    const stuckByPrHead = new Map();
    for (const q of openNow) {
      if (q.kind === "session-error" && q.threadKey) {
        const arr = sessionErrorsByThread.get(q.threadKey) ?? [];
        arr.push(q);
        sessionErrorsByThread.set(q.threadKey, arr);
      } else if (q.kind === "stuck" && q.prRef) {
        const headMatch = String(q.dedupeKey ?? "").match(/:([0-9a-f]{12,40})$/i);
        const bucketKey = `${String(q.prRef).toLowerCase()}|${headMatch ? headMatch[1].toLowerCase() : String(q.title ?? "").toLowerCase()}`;
        const arr = stuckByPrHead.get(bucketKey) ?? [];
        arr.push(q);
        stuckByPrHead.set(bucketKey, arr);
      }
    }
    for (const group of sessionErrorsByThread.values()) {
      if (group.length < 2) continue;
      for (const older of sortNewestFirst(group).slice(1)) {
        store.resolveQuestion(older.id, "superseded by newer session-error card for this thread");
        this.resolveOutreach(older, "resolved", "dismissed");
      }
    }
    for (const group of stuckByPrHead.values()) {
      if (group.length < 2) continue;
      for (const older of sortNewestFirst(group).slice(1)) {
        store.resolveQuestion(older.id, "superseded by newer stuck card for the same PR");
        this.resolveOutreach(older, "resolved", "dismissed");
      }
    }
    this.reapGhostQuestions({ prs, byKey, now: started });
    this.closeExpired();
    return attempted;
  }

  // The supervisor manages its own needs-you list: one batched model call
  // judges which open questions still need the owner (see review.js). It
  // runs in every mode because it only edits the supervisor's own records
  // and outreach copies, never a thread. A failure fails open: the
  // questions go out as they would have without it. Returns the ids of
  // questions never reviewed that this review did not settle either.
  async reviewOpenQuestions({ asked, byKey, items = [], unreadPrs = new Set(), fetchedPrs = new Map() }) {
    // A thread whose source failed this scan, or whose Paseo host is
    // offline, keeps its last read (lastThreads carries it): its question is
    // reviewed with its chat and is not a change for the fingerprint.
    byKey = new Map([...(this.lastThreads instanceof Map ? this.lastThreads : new Map()), ...(byKey ?? new Map())]);
    const unsettled = new Set();
    const review = this.config.review;
    if (!review?.enabled) return unsettled;
    const store = this.store;
    const now = this.now();
    // Only questions asked this tick; the rest close or wait for their source.
    // The supervisor's own findings (it can't reach a thread, nudges made no
    // progress) are facts, not guesses about an agent: the review never
    // clears those.
    const open = store.openQuestions().filter((question) => (asked.has(question.dedupeKey) || standing(question)) && !bypassesBackgroundReview(question));
    if (!open.length) return unsettled;
    if (this.lastReview.failedAt && now - this.lastReview.failedAt < REVIEW_RETRY_MS) return unsettled;
    // OpenAGI's model budget is spent: no review call until it resets. New
    // questions go out unreviewed, as after a failed review.
    if (this.modelBudgetPause()) {
      this.usage.model("review", { skipped: "budget", skippedItems: open.length });
      return unsettled;
    }
    // Every PR this scan read (an off-scope question's PR too, via its
    // askedPrs), so the review sees the PR its fingerprint holds.
    const prs = new Map([
      ...[...(fetchedPrs instanceof Map ? fetchedPrs : new Map())].filter(([ref, pr]) => ref && pr && !unreadPrs.has(ref)),
      ...items.filter((item) => item.pr?.ref).map((item) => [item.pr.ref, item.pr])
    ]);
    const states = new Map(items.map((item) => [item.thread.key, item.classified]));
    const scope = { threads: byKey, prs, states, limits: this.config.limits };
    // The fingerprint reads a PR this scan could not read (GitHub paused, or
    // its thread left this capped scan) as its last good read: an unread PR
    // is unchanged evidence, not a change worth a model call.
    const fingerprintScope = { ...scope, prs: new Map([...this.lastPrReads, ...prs]) };
    const fingerprints = new Map(open.map((question) => [question.id, reviewFingerprint(question, fingerprintScope)]));
    // A recheck that is only due (nothing changed) waits while its PR
    // evidence is paused: the model would judge an old read as live.
    const evidencePaused = (question) => questionPrRefs(question, byKey).some((ref) => unreadPrs.has(ref));
    // A PR the fingerprint holds that the review's context does not (paused,
    // or not read this scan): such a verdict is marked, and reconsidered once
    // the review can see that PR.
    const evidenceMissing = (question) => questionPrRefs(question, byKey).some((ref) => !prs.has(ref));
    const unreviewed = (question) => !question.reviewedAt;
    // A verdict made without its PR evidence (GitHub paused at the time) is
    // reconsidered once that PR reads live again, though the fingerprint
    // (which holds the last good read) did not change.
    // A close held back by the mass-close cap or previously guarded on a
    // goal-gate card (before goal-gate exemption) is still owed a review.
    const guardedGoalGate = (question) => (Boolean(question.meta?.goalContractId) || String(question.dedupeKey ?? "").startsWith("goal-gate:"))
      && String(question.reviewReason ?? "").startsWith("guarded:");
    const changed = (question) => Boolean(question.reviewedAt) && (Boolean(question.reviewDeferredAt) || guardedGoalGate(question) || question.reviewFingerprint !== fingerprints.get(question.id)
      || (question.reviewPrEvidenceMissing === true && !evidenceMissing(question)));
    const backoff = (question) => 2 ** Math.min(question.reviewStreak ?? 0, REVIEW_BACKOFF_MAX);
    // Timed rechecks of an unchanged question only when configured
    // (review.recheckUnchanged): unchanged evidence is not worth a call.
    const due = (question) => review.recheckUnchanged === true && now - Date.parse(question.reviewedAt ?? "") >= review.intervalMs * backoff(question);
    const forced = this.forceReview === true;
    const pending = forced ? open : open.filter((question) => unreviewed(question) || changed(question) || (due(question) && !evidencePaused(question)));
    if (!forced) {
      const held = open.filter((question) => !unreviewed(question) && !changed(question) && due(question) && evidencePaused(question)).length;
      if (held) this.usage.model("review", { skipped: "evidence-paused", skippedItems: held });
      const unchanged = open.length - pending.length - held;
      if (unchanged > 0) this.usage.model("review", { skipped: "unchanged", skippedItems: unchanged });
    }
    if (!pending.length) return unsettled;
    // Only a new question skips the gap, so a backlog past the batch cap
    // does not call the model every tick.
    if (!forced && !pending.some(unreviewed) && now - (this.lastReview.at ?? 0) < REVIEW_MIN_GAP_MS) {
      this.usage.model("review", { skipped: "min-gap", skippedItems: pending.length });
      return unsettled;
    }
    // New, then changed, then the longest since its review: the batch cap
    // drops the tail, and the next review starts there.
    const rank = (question) => (unreviewed(question) ? 0 : changed(question) ? 1 : 2);
    const ordered = [...pending].sort((a, b) => rank(a) - rank(b) || String(a.reviewedAt ?? "").localeCompare(String(b.reviewedAt ?? "")));
    const others = open.filter((question) => !pending.includes(question));
    // One model call holds up to a batch; the owner's own scan keeps going
    // until every open question was rechecked (bounded).
    const settled = new Set();
    let remaining = ordered;
    for (let round = 0; remaining.length && round < (forced ? FORCED_REVIEW_ROUNDS : 1); round += 1) {
      let verdicts;
      try {
        const rest = [...others, ...ordered.filter((question) => !remaining.includes(question))];
        verdicts = await reviewQuestions({ questions: remaining, others: rest, contextFor: (question) => reviewContext(question, scope), runModel: this.reviewRunner, now, ownerNotes: this.reviewOwnerNotes() });
        // The batch actually sent (capped), not the backlog; no call when none was sent.
        const sent = Number.isFinite(verdicts?.sent) ? verdicts.sent : Math.min(remaining.length, verdicts?.length ?? remaining.length);
        if (sent > 0) this.meterReviewAttempts(sent, true);
      } catch (error) {
        this.meterReviewAttempts(Math.min(remaining.length, REVIEW_MAX_QUESTIONS), false);
        const detail = clampText(redactSecrets(error?.message ?? String(error)), 200);
        this.lastReview = { ...this.lastReview, failedAt: now, error: detail, ran: this.reviewRunner?.lastRun ?? null };
        store.recordAction({ kind: "review", playbook: "review", threadKey: null, status: "failed", reason: "review failed; questions go out unreviewed", detail });
        break;
      }
      this.lastReview = { at: now, failedAt: null, error: null, ran: this.reviewRunner?.lastRun ?? null };
      this.applyReview(verdicts, fingerprints, new Set(remaining.filter(evidenceMissing).map((question) => question.id)));
      const answered = new Set(verdicts.map((verdict) => verdict.id));
      for (const verdict of verdicts) if (!verdict.deferred) settled.add(verdict.id);
      const next = remaining.filter((question) => !answered.has(question.id));
      if (next.length === remaining.length) break;
      remaining = next;
    }
    // A failed review lets every new question out, as before.
    if (this.lastReview.failedAt === now) return unsettled;
    for (const question of pending) if (unreviewed(question) && !settled.has(question.id)) unsettled.add(question.id);
    return unsettled;
  }

  applyReview(verdicts, fingerprints, withoutPrEvidence = new Set()) {
    const store = this.store;
    const decisions = [];
    let deferred = 0;
    for (const verdict of verdicts) {
      // The owner may have answered or dismissed it while the model ran, or
      // be answering it now: the answer wins.
      const question = store.question(verdict.id);
      if (question?.status !== "open" || this.answering.has(verdict.id)) continue;
      // Over the close cap: left as it was for the next review.
      if (verdict.deferred) { deferred += 1; store.markReviewDeferred(question.id); continue; }
      const fingerprint = fingerprints.get(question.id) ?? null;
      if (verdict.decision === "close") {
        const closed = store.closeByReview(question.id, { category: verdict.category, reason: verdict.reason, fingerprint, duplicateOf: verdict.duplicateOf ?? null });
        if (closed) {
          this.resolveOutreach(question, "resolved", "dismissed");
          store.recordAction({
            kind: "review", playbook: "review", threadKey: question.threadKey ?? null, questionId: question.id, status: "done",
            reason: clampText(`closed ${verdict.category}: ${question.title}. ${verdict.reason}`, 300)
          });
          decisions.push({ id: question.id, decision: "close", category: verdict.category, reason: verdict.reason, duplicateOf: verdict.duplicateOf ?? null });
          continue;
        }
      }
      // Only an agent's own question takes new choices: the others carry
      // meaning the supervisor acts on ("merged", "keep going", "added").
      const options = question.kind === "agent-ask" ? verdict.options ?? null : null;
      const kept = store.recordReview(question.id, {
        title: verdict.title ?? null,
        options,
        fingerprint,
        reason: verdict.reason,
        category: "live",
        brief: verdict.brief ?? null,
        recommendation: verdict.recommendation ?? null,
        suggestedReplies: verdict.suggestedReplies ?? null,
        prEvidenceMissing: withoutPrEvidence.has(question.id)
      });
      decisions.push({ id: question.id, decision: "keep", category: "live", reason: verdict.reason, title: kept?.title ?? question.title });
    }
    const closed = decisions.filter((decision) => decision.decision === "close").length;
    store.recordAction({
      kind: "review", playbook: "review", threadKey: null, status: "done",
      reason: `reviewed ${decisions.length}: ${closed} closed, ${decisions.length - closed} kept${deferred ? `, ${deferred} closes deferred` : ""}`, decisions
    });
  }

  // The group's start holds while the thread stays in it: the earliest of
  // what this scan can tell and what earlier scans saw. A new group starts
  // from this scan's guess, or now. Push, blocked and quiet have no clock of
  // their own (the guess is the thread's last activity): a move into one
  // that this process saw happen starts at the move.
  trackWatch(key, watch, now) {
    if (!watch) { this.watchSince.delete(key); return null; }
    const prev = this.watchSince.get(key);
    const guess = Date.parse(watch.since ?? "");
    let since = Number.isFinite(guess) && guess <= now ? guess : now;
    // A timed group's own clock is exact (the ask, the task, the turn): a new
    // question, run or turn in the same group restarts it.
    const exact = TIMED_WATCH.has(watch.group) && Number.isFinite(guess) && guess <= now;
    if (prev && prev.group !== watch.group && !TIMED_WATCH.has(watch.group)) since = now;
    if (prev?.group === watch.group && !exact) since = Math.min(prev.since, since);
    this.watchSince.set(key, { group: watch.group, since });
    return { ...watch, since: new Date(since).toISOString() };
  }

  linkedTaskForThread(threadKey) {
    if (!threadKey || !this.runtime?.tasks?.tasks) return null;
    for (const task of this.runtime.tasks.tasks.values()) {
      if (task?.sourceMeta?.threadKey === threadKey && task.status !== "completed" && task.status !== "cancelled") {
        return task;
      }
    }
    return null;
  }

  syncTaskWatchdogs(items, now) {
    const taskStore = this.runtime?.tasks;
    if (!taskStore?.tasks || typeof taskStore.update !== "function") return;
    for (const { thread, classified, pr } of items) {
      const task = this.linkedTaskForThread(thread.key);
      if (!task) continue;
      const checkIn = estimateExpectedCheckIn(thread, { classified, pr, task, now, limits: this.config.limits });
      if (!checkIn) continue;
      const diag = classified.snag ?? diagnoseAgentBlocker(thread, { pr, now, limits: this.config.limits });
      const prevWatchdog = task.sourceMeta?.watchdog ?? null;
      const nextStatus = checkIn.status;
      const diagKind = diag?.kind ?? null;
      if (prevWatchdog?.status === nextStatus && prevWatchdog?.diagnosisKind === diagKind && prevWatchdog?.checkInDueAt === checkIn.checkInDueAt) {
        continue;
      }
      const nextMeta = {
        ...(task.sourceMeta ?? {}),
        ...(diag ? { blockedReason: `${diag.snagLabel}: ${diag.summary}`.slice(0, 240) } : {}),
        ...(checkIn.severelyStuck && !task.sourceMeta?.stalledSince ? { stalledSince: checkIn.anchorAt } : {}),
        watchdog: {
          expectedMinutes: checkIn.expectedMinutes,
          silentMinutes: checkIn.silentMinutes,
          checkInDueAt: checkIn.checkInDueAt,
          overdue: checkIn.overdue,
          overdueMinutes: checkIn.overdueMinutes,
          status: nextStatus,
          ...(diagKind ? { diagnosisKind: diagKind, diagnosisLabel: diag.snagLabel } : {})
        }
      };
      try { taskStore.update(task.id, { sourceMeta: nextMeta }); } catch { /* best-effort task sync */ }
    }
  }

  buildSnapshot({ reason, started, finished, mode, threads, inScope, items, decisions, infra, sourceErrors, unknownPrefixes = [], manager, delivery = null, storage = null, previous = null }) {
    this.syncTaskWatchdogs(items, finished);
    const byState = {};
    const byWatch = Object.fromEntries(WATCH_GROUPS.map((group) => [group, 0]));
    const decisionFor = effectiveDecisions(decisions);
    // Only questions the owner can see (getState hides ones held for review
    // or snoozed).
    const askedAt = askTimes(this.store.openQuestions().filter((q) => !this.awaitingReview.has(q.id) && !isQuestionSnoozed(q, finished) && !this.questionDirective(q)));
    const seen = new Set();
    const recentActions = this.store.actions(200);
    const lastActionByThread = new Map();
    for (const act of recentActions) {
      const k = act?.threadKey;
      if (k && !lastActionByThread.has(k)) lastActionByThread.set(k, act);
    }
    const rows = items.map(({ thread, classified, pr }) => {
      byState[classified.state] = (byState[classified.state] ?? 0) + 1;
      const decision = decisionFor.get(thread.key) ?? null;
      // The wait age was measured when the scan classified, at its start.
      const watch = this.trackWatch(thread.key, watchOf(thread, classified, { now: started, askedAt: askedAt.get(thread.key) ?? null }), finished);
      if (watch) { byWatch[watch.group] = (byWatch[watch.group] ?? 0) + 1; seen.add(thread.key); }
      const linkedTask = this.linkedTaskForThread(thread.key);
      const checkIn = estimateExpectedCheckIn(thread, { classified, pr, task: linkedTask, now: finished, limits: this.config.limits });
      const diag = classified.snag ?? diagnoseAgentBlocker(thread, { pr, now: finished, limits: this.config.limits });
      const watchdog = checkIn
        ? { ...checkIn, ...(diag ? { diagnosis: { kind: diag.kind, label: diag.snagLabel, resolution: diag.resolution } } : {}) }
        : null;
      const rowLedger = this.store.ledgerFor(thread.key);
      const attemptsWithoutProgress = Number(rowLedger?.attemptsWithoutProgress ?? 0);
      const chainInfo = this.store.failoverChainInfo?.(thread.key) ?? { recentHops: 0 };
      const failoverLink = this.store.providerFailoverFor?.(thread.key) ?? null;
      const lastAct = lastActionByThread.get(thread.key) ?? null;
      const lastNudgeEntry = Array.isArray(rowLedger?.nudges) && rowLedger.nudges.length ? rowLedger.nudges.at(-1) : null;
      const rawLastActionSummary = lastAct
        ? `${lastAct.playbook || lastAct.kind || "action"} (${lastAct.status || "recorded"})${lastAct.reason ? `: ${lastAct.reason}` : ""}`
        : (lastNudgeEntry
          ? `${lastNudgeEntry.playbook || "nudge"} (${lastNudgeEntry.status || "recorded"})${lastNudgeEntry.detail ? `: ${lastNudgeEntry.detail}` : ""}`
          : null);
      const lastActionSummary = rawLastActionSummary ? clampText(redactSecrets(rawLastActionSummary), 180) : null;
      const rawFirstUser = thread.firstUserText ?? thread.meta?.firstUserText ?? null;
      const firstUserText = rawFirstUser ? clampText(redactSecrets(String(rawFirstUser)), 180) : null;
      const planBlocked = thread.kind === "coding" && (this.deps.env ?? process.env).OPENAGI_DIRECT_CODEX_CHATGPT_ONLY === "1"
        && ["provider-auth", "logged-out", "usage-limit", "session-limit", "model-limit"].includes(thread.error?.kind);
      const activeRem = this._lastTickRemediation?.get?.(thread.key) ?? (planBlocked
        ? { status: "held", summary: "ChatGPT-only routing. No model switch or retry confirmed." } : null);
      const remediation = (activeRem || chainInfo.recentHops > 0 || failoverLink || attemptsWithoutProgress > 0)
        ? {
            ...(activeRem ?? {}),
            recentHops: Number(activeRem?.recentHops ?? chainInfo.recentHops ?? 0),
            attempts: Number(activeRem?.attempts ?? attemptsWithoutProgress ?? 0),
            ...(failoverLink ? {
              lastFailover: {
                fromProvider: failoverLink.fromProvider ?? null,
                fromModel: failoverLink.fromModel ?? null,
                toProvider: failoverLink.toProvider ?? null,
                toModel: failoverLink.toModel ?? null,
                at: failoverLink.at ?? null
              }
            } : {})
          }
        : null;
      return {
        key: thread.key,
        kind: thread.kind,
        title: clampText(thread.title, 100),
        workspace: thread.workspace ?? null,
        repo: thread.repo ?? null,
        branch: thread.branch ?? null,
        agentStatus: thread.agentStatus,
        state: classified.state,
        health: threadHealth(classified.state, thread.error ?? null),
        reason: clampText(classified.reason, 160),
        blockers: (classified.blockers ?? []).slice(0, 6),
        pr: pr
          ? {
              ref: pr.ref,
              url: pr.url ?? prUrlForRef(pr.ref),
              state: pr.state,
              isDraft: Boolean(pr.isDraft),
              title: clampText(pr.title, 100),
              bodySummary: pr.bodySummary ?? null,
              additions: pr.additions ?? null,
              deletions: pr.deletions ?? null,
              changedFiles: pr.changedFiles ?? null,
              files: Array.isArray(pr.files) ? pr.files.slice(0, 12) : [],
              gates: Array.isArray(pr.gates) ? pr.gates.slice(0, 4).map((g) => ({ label: g.label || g.name, state: g.state ?? null })) : [],
              qa: pr.qa ? { required: pr.qa.required ?? null, freshOnHead: pr.qa.freshOnHead ?? null } : null,
              ci: pr.ci,
              unresolvedThreads: pr.unresolvedThreads,
              mergeState: pr.mergeState,
              reviewDecision: pr.reviewDecision ?? null,
              head: String(pr.headOid ?? "").slice(0, 10)
            }
          : (thread.prRefs?.[0] ? { ref: thread.prRefs[0], url: prUrlForRef(thread.prRefs[0]), state: null } : null),
        lastActivityAt: thread.lastActivityAt ?? null,
        lastAgentText: clampTail(redactSecrets(thread.lastAgentText), 600),
        ...(firstUserText ? { firstUserText } : {}),
        error: thread.error
          ? {
              kind: thread.error.kind ?? null,
              resetAt: thread.error.resetAt ?? null,
              ...(thread.error.text ? { text: clampText(redactSecrets(String(thread.error.text)), 240) } : {})
            }
          : null,
        live: Boolean(thread.live),
        ...(thread.meta?.paseoClosed ? { paseoClosed: true } : {}),
        ...(thread.meta?.provider ? { provider: String(thread.meta.provider) } : {}),
        ...(thread.meta?.model ? { model: String(thread.meta.model) } : {}),
        attemptsWithoutProgress,
        ...(lastActionSummary ? { lastActionSummary } : {}),
        ...(remediation ? { remediation } : {}),
        // The app that shows it (fleet_app pins the chats an app action stops)
        // and the permission card it waits on (fleet_click's labels).
        app: uiTargetFor(thread)?.app ?? null,
        ...(thread.meta?.prompt ? { prompt: { text: clampText(thread.meta.prompt.text, 300), buttons: thread.meta.prompt.buttons, stateId: thread.meta.prompt.stateId } } : {}),
        route: chooseRoute(thread, mode, delivery),
        // message: the words a nudge or escalation would send (playbook text
        // and facts, or the judge's), what the owner's Push now sends.
        decision: decision ? { action: decision.action, playbook: decision.playbook, reason: clampText(decision.reason, 160), notBefore: decision.notBefore ?? null, message: SENDING.has(decision.action) && decision.message ? clampText(decision.message, 500) : null } : null,
        lastAgentAt: thread.lastAgentAt ?? null,
        lastOwnerAt: ownerSpokeAt(thread),
        lastOwnerBy: ownerAttribution(thread),
        // When the supervisor itself last wrote there (a time, no text), so
        // a remote approval check can tell its own message from the owner's.
        lastSupervisorAt: thread.meta?.lastSupervisorAt ?? null,
        requiresAttention: Boolean(thread.meta?.requiresAttention),
        attentionReason: thread.meta?.attentionReason ?? null,
        // What opens this exact chat (contracts openChatFor).
        openChat: openChatFor(thread),
        ...(watchdog ? { watchdog } : {}),
        watch
      };
    });
    const rowKeys = new Set(rows.map((r) => r.key));
    let carriedCount = 0;
    if (Array.isArray(previous?.threads) && (Object.keys(sourceErrors ?? {}).length > 0 || unknownPrefixes.length > 0)) {
      for (const prevRow of previous.threads) {
        const isUnknownHostRow = unknownPrefixes.some((p) => String(prevRow?.key ?? "").startsWith(p));
        if (!prevRow?.key || !prevRow.kind || (!sourceErrors[prevRow.kind] && !isUnknownHostRow) || rowKeys.has(prevRow.key)) continue;
        rowKeys.add(prevRow.key);
        rows.push(prevRow);
        carriedCount += 1;
        if (prevRow.state) byState[prevRow.state] = (byState[prevRow.state] ?? 0) + 1;
        if (prevRow.watch?.group) {
          byWatch[prevRow.watch.group] = (byWatch[prevRow.watch.group] ?? 0) + 1;
          seen.add(prevRow.key);
        }
      }
    }
    for (const r of rows) setBounded(this.knownRows, r.key, r);
    for (const key of this.watchSince.keys()) if (!seen.has(key)) this.watchSince.delete(key);
    const infraDecisions = decisions.filter((decision) => String(decision.threadKey ?? "").startsWith("infra:"))
      .map((decision) => ({ key: decision.threadKey, action: decision.action, reason: clampText(decision.reason, 200), notBefore: decision.notBefore ?? null }));
    const sources = Object.fromEntries(THREAD_KINDS.map((kind) => [kind, 0]));
    for (const thread of threads) sources[thread.kind] = (sources[thread.kind] ?? 0) + 1;
    if (carriedCount > 0 && previous?.counts?.sources) {
      for (const kind of THREAD_KINDS) {
        if (sourceErrors?.[kind] && sources[kind] === 0 && Number.isFinite(previous.counts.sources[kind])) {
          sources[kind] = previous.counts.sources[kind];
        }
      }
    }
    const eligibleCount = threads.filter((thread) => !thread.excluded).length + carriedCount;
    const inScopeCount = inScope.length + carriedCount;
    const totalThreads = carriedCount > 0
      ? Math.max(threads.length + carriedCount, Object.values(sources).reduce((s, n) => s + (n || 0), 0))
      : threads.length;
    return {
      at: new Date(finished).toISOString(),
      reason,
      durationMs: finished - started,
      mode,
      counts: {
        threads: totalThreads,
        eligible: eligibleCount,
        inScope: inScopeCount,
        deferred: Math.max(0, eligibleCount - inScopeCount),
        sources,
        byState,
        byWatch,
        // Only genuine owner decisions count toward Needs You (excludes completion "Got it" receipts).
        needsYou: this.store.openQuestions().filter((q) => !this.awaitingReview.has(q.id) && !isQuestionSnoozed(q, finished) && needsOwnerDecision(q)).length,
        actions: decisions.filter((decision) => SENDING.has(decision.action)).length
      },
      manager: manager ? { key: manager.key, title: clampText(manager.title, 80), live: Boolean(manager.live), agentStatus: manager.agentStatus, error: manager.error?.kind ?? null } : null,
      threads: rows,
      infra,
      infraDecisions,
      storage,
      paseo: this.config.paseo?.enabled ? { discovered: threads.filter(t => t.kind === "paseo").length, historyPending: threads.filter(t => t.kind === "paseo" && t.excluded === "history-unavailable").length, deliveryReady: null } : null,
      workbench: this.config.workbench?.enabled !== false ? { discovered: threads.filter(t => t.kind === "workbench").length, connected: this._isWorkbenchConnected() } : null,
      sourceErrors,
      ...(unknownPrefixes.length ? { unknownPrefixes: [...unknownPrefixes] } : {})
    };
  }
}
