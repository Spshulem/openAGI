// Supervisor session close-out verification and cleanup helpers.
//
// Keeps long-lived coding-agent fleets tidy without silently discarding work:
//   1. Identifies idle / completed Paseo coding chats (prioritizing chats
//      created by the Supervisor itself and chats whose PRs are merged/closed).
//   2. Sends a structured close-out verification check-in using the owner's
//      customizable checklist (open-source defaults + any user-configured
//      close-out requirements).
//   3. Evaluates agent close-out replies fail-closed, cross-checks live GitHub
//      PR state and post-closeout activity/checklist drift, and archives (or
//      restores) verified sessions on explicit confirmation.

import { clampText, isSelfThread, parsePaseoThreadKey, redactSecrets, SUPERVISOR_PREFIX } from "./contracts.js";
import { resolveCloseoutChecklist } from "./preferences.js";
import { listCodingFleetThreads } from "./sources/coding.js";
import { stripAgentInternalMarkup } from "./sources/paseo.js";

export function parseCodingThreadKey(key) {
  const raw = String(key ?? "").trim();
  if (!raw.startsWith("coding:")) return null;
  const chatId = raw.slice("coding:".length).trim();
  if (!chatId) return null;
  return { chatId };
}

function resolveCodingStore(supervisor, explicitCodingStore = null) {
  return explicitCodingStore
    ?? supervisor?.deps?.codingStore
    ?? supervisor?.codingStore
    ?? supervisor?.runtime?.codingStore
    ?? supervisor?.runtime?.getCodingStore?.()
    ?? null;
}

function isSupportedCleanupKey(key, codingStore = null) {
  if (parsePaseoThreadKey(key)) return true;
  return Boolean(parseCodingThreadKey(key) && codingStore && typeof codingStore.getChat === "function");
}

function resolveActiveCodingTurnIds(supervisor) {
  const directRunner = supervisor?.deps?.directRunner
    ?? supervisor?.codingDirectRunner
    ?? supervisor?.runtime?.getCodingDirectRunner?.()
    ?? null;
  const ids = directRunner?.status?.()?.activeTurnChatIds
    ?? (directRunner?.activeTurns instanceof Map ? [...directRunner.activeTurns.keys()] : []);
  return new Set(Array.isArray(ids) ? ids : []);
}

function readCodingSessionLive(codingStore, chatId, { activeTurnChatIds = new Set(), limit = 12 } = {}) {
  if (!codingStore || typeof codingStore.getChat !== "function" || !chatId) {
    return { exists: false, chat: null, messages: [], agentStatus: "unknown", archived: false, live: false, fresh: false };
  }
  const chat = codingStore.getChat(chatId);
  if (!chat) {
    return { exists: false, chat: null, messages: [], agentStatus: "unknown", archived: false, live: false, fresh: false };
  }
  const rawEvents = typeof codingStore.readEvents === "function"
    ? (codingStore.readEvents(chatId, { limit })?.events ?? [])
    : [];
  const messages = [];
  for (const ev of rawEvents) {
    if (!ev || ev.type !== "message" || typeof ev.text !== "string") continue;
    messages.push({
      role: ev.role ?? "assistant",
      text: ev.text,
      at: ev.ts ?? ev.at ?? null
    });
  }
  const archived = Boolean(chat.archivedAt);
  const isRunning = activeTurnChatIds.has(chatId) || String(chat.status ?? "").toLowerCase() === "running";
  const agentStatus = archived
    ? "archived"
    : (isRunning ? "running" : (String(chat.status ?? "idle").toLowerCase() || "idle"));
  return {
    exists: true,
    chat,
    messages,
    agentStatus,
    archived,
    live: true,
    fresh: true
  };
}

const MIN_MS = 60_000;
const CLOSEOUT_ACTIVITY_SKEW_MS = 10_000;
const CLOSEOUT_HYDRATE_LIMIT = 8;
const MAX_CLOSEOUT_BATCH = 10;
const MAX_ARCHIVE_BATCH = 20;

const CLOSEOUT_HARD_REMAINING_RE = /\b(?:(?:not|n['’]t)\s+(?:yet\s+)?(?:been\s+)?(?:merged|uploaded|complete|completed|done|ready|finished|verified|pushed|safe|good)|still\s+(?:pending|running|open|failing|waiting|working|in\s+progress|needed|left|remaining|unmerged|unpushed)|(?:do|does|did|should|must|can|could|would|will)\s*n['’]t\s+(?:be\s+)?archived?|(?:do\s+not|should\s+not|must\s+not|cannot|can\s+not|not\s+safe\s+to|not\s+good\s+to|not\s+ready\s+to|unsafe\s+to)\s+(?:be\s+)?archived?|hold\s+off\s+on\s+archiving)\b/i;
const CLOSEOUT_CLAUSE_SPLIT_RE = /[.!?\n;]+|\b(?:but|however|except|though|although|yet|while|whereas|other\s+than)\b/i;
const CLOSEOUT_NOUN_REMAINING_RE = /\b(?:unpushed\s+(?:local\s+)?commits?|uncommitted\s+(?:local\s+)?changes?|remaining\s+(?:work|tasks?|items?|follow-?ups?|issues?|blockers?)|left\s+to\s+do|blockers?\s+remain)\b/gi;
const CLOSEOUT_LOCAL_NEGATOR_RE = /\b(?:(?:no|zero|0|without|neither|nor|free\s+of)(?:\s+(?:any|local|further|other|more|additional|open|pending|known))*|nothing(?:\s+else)?(?:\s+(?:is|are))?)\s*$/i;
const CLOSEOUT_DISJUNCTION_RE = /^(?:\s*,?\s*(?:or|nor)\s+|\s*\/\s*)(?:any\s+|local\s+|further\s+|other\s+|more\s+)*$/i;
const CLOSEOUT_EMPTY_VALUE_SUFFIX_RE = /^\s*[:\-–—=]\s*(?:none|no|zero|0|n\/a)\s*$/i;
const CLOSEOUT_POSITIVE_RE = /\b(?:ready\s+to\s+(?:be\s+)?archived?|good\s+to\s+(?:be\s+)?archived?|safe\s+to\s+archive|can\s+(?:be\s+)?archived?|nothing\s+(?:else\s+)?(?:remaining|left(?:\s+to\s+do)?)|all\s+(?:checks?|items?|tasks?|work)\s+(?:are\s+)?(?:complete|completed|done|verified|merged))\b/gi;
const CLOSEOUT_POSITIVE_NEGATOR_RE = /\b(?:not|never|cannot|no\s+longer|hardly|scarcely|barely|unsafe|unready|incomplete|unverified)\b|n['’]t\b/i;
const CLOSEOUT_PROMPT_HEADER_RE = /Close-out check before archiving this chat/i;
const CLOSEOUT_PROMPT_FOOTER_RE = /End your reply with exactly one status line:\s*-\s*`CLOSEOUT_STATUS:\s*READY_TO_ARCHIVE`[\s\S]*`CLOSEOUT_STATUS:\s*NOT_READY`/i;

function isCloseoutPromptText(text) {
  const s = String(text ?? "");
  if (!s) return false;
  return CLOSEOUT_PROMPT_HEADER_RE.test(s) || CLOSEOUT_PROMPT_FOOTER_RE.test(s);
}

function hasUnnegatedPositiveReadiness(text) {
  const clean = String(text ?? "");
  if (!clean) return false;
  const clauses = clean.split(/[.!?\n;,]+|\b(?:but|however|except|though|although|yet|while|whereas)\b/i);
  for (const clause of clauses) {
    for (const match of clause.matchAll(CLOSEOUT_POSITIVE_RE)) {
      const prefix = clause.slice(0, match.index ?? 0);
      if (CLOSEOUT_POSITIVE_NEGATOR_RE.test(prefix)) continue;
      return true;
    }
  }
  return false;
}

function hasUnnegatedRemainingWork(text) {
  const clean = String(text ?? "");
  if (!clean) return false;
  if (CLOSEOUT_HARD_REMAINING_RE.test(clean)) return true;
  const clauses = clean.split(CLOSEOUT_CLAUSE_SPLIT_RE);
  for (const clause of clauses) {
    const matches = [...clause.matchAll(CLOSEOUT_NOUN_REMAINING_RE)];
    if (matches.length === 0) continue;
    let prevEnd = 0;
    let prevNegated = false;
    for (let i = 0; i < matches.length; i += 1) {
      const match = matches[i];
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const segmentBefore = clause.slice(prevEnd, start);
      const nextStart = i + 1 < matches.length ? (matches[i + 1].index ?? clause.length) : clause.length;
      const segmentAfter = clause.slice(end, nextStart);
      const locallyNegated = CLOSEOUT_LOCAL_NEGATOR_RE.test(segmentBefore)
        || CLOSEOUT_EMPTY_VALUE_SUFFIX_RE.test(segmentAfter);
      const inheritedNegation = !locallyNegated
        && prevNegated
        && CLOSEOUT_DISJUNCTION_RE.test(segmentBefore);
      if (!locallyNegated && !inheritedNegation) {
        return true;
      }
      prevEnd = end;
      prevNegated = true;
    }
  }
  return false;
}

function toMs(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function effectiveSelfConfig(supervisor) {
  if (!supervisor?.config) return null;
  return {
    ...supervisor.config,
    selfSessionIds: [
      ...(supervisor.config.selfSessionIds ?? []),
      ...(supervisor?.store?.selfSessions?.() ?? [])
    ]
  };
}

function isProtectedSelfThread(thread, supervisor, fallbackKey = null) {
  const key = thread?.key ?? fallbackKey ?? null;
  if (!key) return false;
  if (thread?.excluded === "self") return true;
  const selfCfg = effectiveSelfConfig(supervisor);
  if (!selfCfg) return false;
  if (thread) return Boolean(isSelfThread(thread, selfCfg));
  const parsed = parsePaseoThreadKey(key);
  if (!parsed) return false;
  return Boolean(isSelfThread({ key, kind: "paseo", id: parsed.agentId, meta: { serverId: parsed.serverId } }, selfCfg));
}

export function isSupervisorCreatedThread(thread, store = null) {
  if (!thread?.key) return false;
  if (store?.isSupervisorCreatedSession?.(thread.key)) return true;
  const labels = thread.meta?.agentLabels ?? thread.labels ?? null;
  if (labels && typeof labels === "object") {
    const creator = String(labels["openagi.created_by"] ?? labels["openagi.createdBy"] ?? "").trim().toLowerCase();
    if (creator === "supervisor") return true;
  }
  return false;
}

function collectKnownThreads(supervisor, codingStore = null) {
  const byKey = new Map();
  const snapThreads = supervisor?.store?.snapshot?.threads
    ?? supervisor?.getState?.()?.snapshot?.threads
    ?? [];
  for (const row of Array.isArray(snapThreads) ? snapThreads : []) {
    if (row?.key) byKey.set(row.key, { ...row });
  }
  for (const [key, thread] of supervisor?.knownThreads ?? []) {
    if (key && thread) byKey.set(key, { ...(byKey.get(key) ?? {}), ...thread });
  }
  for (const [key, thread] of supervisor?.lastThreads ?? []) {
    if (key && thread) byKey.set(key, { ...(byKey.get(key) ?? {}), ...thread });
  }
  const effectiveCodingStore = resolveCodingStore(supervisor, codingStore);
  if (effectiveCodingStore) {
    const activeTurnChatIds = resolveActiveCodingTurnIds(supervisor);
    const codingThreads = listCodingFleetThreads(effectiveCodingStore, {
      includeArchived: true,
      activeTurnChatIds
    });
    for (const ct of codingThreads) {
      if (!ct?.key) continue;
      const existing = byKey.get(ct.key);
      if (existing) {
        const mergedPrRefs = [...new Set([...(existing.prRefs ?? []), ...(ct.prRefs ?? [])])];
        byKey.set(ct.key, {
          ...existing,
          ...ct,
          prRefs: mergedPrRefs,
          meta: { ...(existing.meta ?? {}), ...(ct.meta ?? {}) }
        });
      } else {
        byKey.set(ct.key, ct);
      }
    }
  }
  return byKey;
}

function prMapFromSupervisor(supervisor) {
  const prs = supervisor?.store?.snapshot?.prs
    ?? supervisor?.getState?.()?.snapshot?.prs
    ?? [];
  const byRef = new Map();
  for (const pr of Array.isArray(prs) ? prs : []) {
    if (pr?.ref) byRef.set(String(pr.ref).toLowerCase(), pr);
  }
  return byRef;
}

function threadPrStates(thread, prsByRef) {
  const refs = [...new Set((thread?.prRefs ?? []).filter((r) => typeof r === "string" && r.trim()))];
  return refs.map((ref) => {
    const pr = prsByRef.get(ref.toLowerCase()) ?? null;
    const rawState = String(pr?.state ?? "").toUpperCase();
    const state = rawState === "MERGED" || pr?.mergedAt ? "MERGED"
      : rawState === "CLOSED" ? "CLOSED"
      : rawState === "OPEN" ? "OPEN"
      : "UNKNOWN";
    return {
      ref,
      state,
      title: pr?.title ? clampText(pr.title, 120) : null,
      url: pr?.url ?? null
    };
  });
}

function activeWorkItemsForThread(supervisor, threadKey) {
  const items = supervisor?.activeWork?.state?.items;
  if (!Array.isArray(items) || !threadKey) return [];
  return items.filter((item) => item && (item.owner?.threadKey === threadKey || item.threadKey === threadKey));
}

function normalizedAgentStatus(thread) {
  if (!thread) return "unknown";
  if (thread.archived || thread.state === "archived") return "archived";
  const raw = String(thread.agentStatus ?? thread.state ?? "unknown").trim().toLowerCase();
  const isCodingThread = thread.kind === "coding" || String(thread.key ?? "").startsWith("coding:");
  if (raw === "running" || (!isCodingThread && thread.live) || thread.meta?.settings?.busy === true) return "running";
  if (raw === "waiting" || thread.meta?.pendingPermission || thread.meta?.pendingCard || thread.meta?.blockedOnOwner) return "waiting";
  if (raw === "closed" || thread.meta?.paseoClosed) return "sleeping";
  if (raw === "error" || thread.error) return "error";
  if (raw === "idle" || raw === "done" || raw === "idle-no-pr") return "idle";
  return raw || "unknown";
}

function mergeHydratedThread(baseThread, refreshedKnown, transcript, key) {
  const merged = {
    ...(baseThread ?? { key }),
    ...(refreshedKnown ?? {})
  };
  if (!transcript || typeof transcript !== "object") return merged;
  const liveStatusRaw = transcript.agentStatus ?? transcript.status ?? transcript.state ?? null;
  const liveStatus = typeof liveStatusRaw === "string" && liveStatusRaw.trim()
    ? liveStatusRaw.trim().toLowerCase()
    : null;
  const refreshedStatus = refreshedKnown ? normalizedAgentStatus(refreshedKnown) : "unknown";
  // Preserve stronger normalized active/waiting/archived states from refreshedKnown
  // (e.g. Paseo status="idle" with an activeTurn normalized to agentStatus="running")
  // rather than letting a raw weaker transcript status downgrade it.
  const shouldApplyLiveStatus = Boolean(
    liveStatus
    && (
      !refreshedKnown
      || liveStatus === "archived"
      || liveStatus === "running"
      || liveStatus === "waiting"
      || !["running", "waiting", "archived"].includes(refreshedStatus)
    )
  );
  const extraMessages = Array.isArray(transcript.messages) ? transcript.messages : [];
  const newestMsgMs = extraMessages.reduce(
    (max, m) => Math.max(max, toMs(m?.at ?? m?.timestamp ?? m?.createdAt, 0)),
    0
  );
  const hasPendingPermField = Object.prototype.hasOwnProperty.call(transcript, "pendingPermission");
  const hasPendingCardField = Object.prototype.hasOwnProperty.call(transcript, "pendingCard");
  const clearStaleClosed = Boolean(
    liveStatus && ["running", "waiting", "idle", "error", "stalled"].includes(liveStatus)
  );
  const nextMeta = (hasPendingPermField || hasPendingCardField || (clearStaleClosed && merged.meta?.paseoClosed))
    ? (() => {
        const meta = {
          ...(baseThread?.meta ?? {}),
          ...(refreshedKnown?.meta ?? {})
        };
        if (hasPendingPermField) meta.pendingPermission = transcript.pendingPermission ?? null;
        if (hasPendingCardField) meta.pendingCard = transcript.pendingCard ?? null;
        if (
          (hasPendingPermField || hasPendingCardField)
          && !meta.pendingPermission
          && !meta.pendingCard
          && liveStatus !== "waiting"
        ) {
          meta.blockedOnOwner = false;
        }
        if (clearStaleClosed) delete meta.paseoClosed;
        return meta;
      })()
    : null;
  return {
    ...merged,
    ...(shouldApplyLiveStatus ? { agentStatus: liveStatus } : {}),
    ...(transcript.archived === true || liveStatus === "archived" ? { archived: true } : {}),
    ...(nextMeta ? { meta: nextMeta } : {}),
    ...(newestMsgMs > toMs(merged.lastActivityAt, 0) ? { lastActivityAt: new Date(newestMsgMs).toISOString() } : {})
  };
}

function latestAssistantReplyAfter(thread, sinceMs, extraMessages = null) {
  const candidates = [];
  const push = (at, text) => {
    const clean = stripAgentInternalMarkup(String(text ?? "")).trim();
    const ms = toMs(at, 0);
    if (!clean || ms <= sinceMs) return;
    candidates.push({ ms, at: new Date(ms).toISOString(), text: clean });
  };
  if (thread?.lastAgentAt) {
    if (thread?.lastAgentFull) push(thread.lastAgentAt, thread.lastAgentFull);
    if (thread?.lastAgentTail) push(thread.lastAgentAt, thread.lastAgentTail);
    if (thread?.lastAgentText) push(thread.lastAgentAt, thread.lastAgentText);
  }
  const conv = Array.isArray(thread?.meta?.conversation) ? thread.meta.conversation : [];
  for (const msg of conv) {
    if (!msg || !["assistant", "agent"].includes(String(msg.role ?? "").toLowerCase())) continue;
    push(msg.at ?? msg.timestamp ?? msg.createdAt, msg.text ?? msg.content);
  }
  for (const msg of Array.isArray(extraMessages) ? extraMessages : []) {
    if (!msg || !["assistant", "agent"].includes(String(msg.role ?? "").toLowerCase())) continue;
    push(msg.at ?? msg.timestamp ?? msg.createdAt, msg.text ?? msg.content);
  }
  // Prefer the newest reply; when timestamps tie (e.g. truncated lastAgentText vs
  // complete lastAgentFull / meta.conversation / hydrated transcript), prefer the
  // longest/most complete copy so early caveats are never dropped.
  candidates.sort((a, b) => (b.ms - a.ms) || (b.text.length - a.text.length));
  return candidates[0] ?? null;
}

function queuedOwnerMessagesForThread(store, key) {
  if (!key || typeof store?.queuedOwnerMessages !== "function") return [];
  const list = store.queuedOwnerMessages(key);
  return Array.isArray(list) ? list : [];
}

function hasQueuedOwnerFollowup(store, key) {
  return queuedOwnerMessagesForThread(store, key).some(
    (entry) => !isCloseoutPromptText(entry?.message)
  );
}

function latestUserMessageAfter(thread, sinceMs, extraMessages = null) {
  let newestMs = 0;
  const note = (at, text = "") => {
    const ms = toMs(at, 0);
    if (ms <= sinceMs) return;
    if (isCloseoutPromptText(text)) return;
    if (ms > newestMs) newestMs = ms;
  };
  note(thread?.lastUserAt, thread?.lastUserText);
  for (const msg of Array.isArray(thread?.meta?.conversation) ? thread.meta.conversation : []) {
    if (["user", "supervisor"].includes(String(msg?.role ?? "").toLowerCase())) {
      note(msg.at ?? msg.timestamp ?? msg.createdAt, msg.text ?? msg.content);
    }
  }
  for (const msg of Array.isArray(extraMessages) ? extraMessages : []) {
    if (["user", "supervisor"].includes(String(msg?.role ?? "").toLowerCase())) {
      note(msg.at ?? msg.timestamp ?? msg.createdAt, msg.text ?? msg.content);
    }
  }
  return newestMs;
}

function latestActivityAfter(thread, sinceMs, extraMessages = null) {
  let newestMs = latestUserMessageAfter(thread, sinceMs, extraMessages);
  const actMs = toMs(thread?.lastActivityAt, 0);
  if (actMs > sinceMs && actMs > newestMs) newestMs = actMs;
  return newestMs;
}

function checklistCoversRequired(checkedList = [], requiredList = []) {
  if (!Array.isArray(requiredList) || requiredList.length === 0) return true;
  const checkedSet = new Set(
    (Array.isArray(checkedList) ? checkedList : []).map((s) => String(s ?? "").trim().toLowerCase()).filter(Boolean)
  );
  return requiredList.every((item) => checkedSet.has(String(item ?? "").trim().toLowerCase()));
}

export function buildCloseoutPrompt({ checklist = [], sessionTitle = null, prRefs = [], note = null } = {}) {
  const items = (Array.isArray(checklist) ? checklist : [])
    .map((item) => String(item ?? "").trim())
    .filter(Boolean);
  const effective = items.length > 0 ? items : resolveCloseoutChecklist(null);
  const titleHint = sessionTitle ? ` ("${clampText(sessionTitle, 80)}")` : "";
  const prHint = Array.isArray(prRefs) && prRefs.length > 0
    ? `\nTracked PR(s): ${prRefs.slice(0, 6).join(", ")}`
    : "";
  const extraNote = typeof note === "string" && note.trim()
    ? `\nOwner note: ${clampText(redactSecrets(note.trim()), 300)}`
    : "";
  const numbered = effective.map((item, idx) => `${idx + 1}. ${item}`).join("\n");
  return [
    `${SUPERVISOR_PREFIX} Close-out check before archiving this chat${titleHint}.${prHint}${extraNote}`,
    "",
    "Please verify every item below against live state (do not guess) and reply concisely with what is verified vs still remaining:",
    numbered,
    "",
    "End your reply with exactly one status line:",
    "- `CLOSEOUT_STATUS: READY_TO_ARCHIVE` (only if EVERY item above is verified complete and nothing remains)",
    "- `CLOSEOUT_STATUS: NOT_READY` followed by the exact remaining item(s)."
  ].join("\n");
}

export function classifyCloseoutReply(rawText) {
  const cleaned = stripAgentInternalMarkup(String(rawText ?? "")).trim();
  if (!cleaned) {
    return { status: "has_remaining_work", explicit: false, reason: "Empty agent reply." };
  }
  const markerMatches = [...cleaned.matchAll(/CLOSEOUT_STATUS\s*:\s*(READY_TO_ARCHIVE|NOT_READY)\b/gi)];
  const lastMarker = markerMatches.length > 0 ? markerMatches[markerMatches.length - 1] : null;
  if (lastMarker) {
    const verdict = lastMarker[1].toUpperCase();
    if (verdict === "NOT_READY") {
      return { status: "has_remaining_work", explicit: true, reason: "Agent reported CLOSEOUT_STATUS: NOT_READY." };
    }
    // Fail closed if the agent contradicts its own READY_TO_ARCHIVE marker with unnegated remaining-work caveats.
    const bodyWithoutMarker = cleaned.replace(/CLOSEOUT_STATUS\s*:\s*READY_TO_ARCHIVE\b/gi, "");
    if (hasUnnegatedRemainingWork(bodyWithoutMarker)) {
      return {
        status: "has_remaining_work",
        explicit: true,
        reason: "Reply included remaining-work caveats alongside READY_TO_ARCHIVE; keeping chat open."
      };
    }
    return { status: "ready_to_archive", explicit: true, reason: "Agent explicitly confirmed CLOSEOUT_STATUS: READY_TO_ARCHIVE." };
  }

  if (hasUnnegatedRemainingWork(cleaned)) {
    return { status: "has_remaining_work", explicit: false, reason: "Agent indicated remaining or unverified work." };
  }
  if (hasUnnegatedPositiveReadiness(cleaned)) {
    return { status: "ready_to_archive", explicit: false, reason: "Agent confirmed work is complete and ready to archive." };
  }
  return {
    status: "has_remaining_work",
    explicit: false,
    reason: "Agent reply did not explicitly confirm all close-out items are ready to archive."
  };
}

export function evaluateCloseoutForThread(
  thread,
  store,
  { livePrStates = [], requiredChecklist = [], extraMessages = null, nowMs = Date.now() } = {}
) {
  const key = thread?.key ?? null;
  const record = key ? store?.closeoutStatus?.(key) : null;
  const prList = Array.isArray(livePrStates) ? livePrStates : [];
  const hasOpenPr = prList.some((p) => p.state === "OPEN");
  const hasUnknownPr = prList.some((p) => p.state === "UNKNOWN");
  const prMismatch = hasOpenPr ? "open_pr_remains" : (hasUnknownPr ? "pr_state_unknown" : null);

  if (!record) {
    return {
      status: "not_checked",
      requestedAt: null,
      repliedAt: null,
      replySnippet: null,
      verifiedAt: null,
      checklist: requiredChecklist,
      mismatch: prMismatch,
      staleReason: null,
      agentClaimIsUntrusted: true
    };
  }

  const reqMs = toMs(record.requestedAt, 0);
  let effective = { ...record };

  // If a non-closeout user message arrived AFTER the close-out request was sent,
  // this chat has moved on to new work — invalidate the old close-out request
  // before letting any unrelated follow-up reply pass as a close-out verdict.
  const newerUserAfterReq = latestUserMessageAfter(thread, reqMs + CLOSEOUT_ACTIVITY_SKEW_MS, extraMessages);
  if (newerUserAfterReq > 0) {
    return {
      status: "not_checked",
      requestedAt: effective.requestedAt,
      repliedAt: effective.repliedAt,
      replySnippet: effective.replySnippet,
      verifiedAt: null,
      checklist: effective.checklist,
      mismatch: prMismatch,
      staleReason: "new_activity_after_closeout",
      agentClaimIsUntrusted: true
    };
  }

  // Check for a fresh reply when awaiting one (or if a newer/more complete copy
  // arrived after an earlier verdict).
  const prevRepliedMs = toMs(record.repliedAt, 0);
  const bestReply = latestAssistantReplyAfter(thread, reqMs, extraMessages);
  const isNewerReply = Boolean(bestReply && bestReply.ms > prevRepliedMs);
  const isSameTimestampRecheck = Boolean(
    bestReply && bestReply.ms === prevRepliedMs && effective.status === "ready_to_archive"
  );
  if (isNewerReply || isSameTimestampRecheck) {
    const classified = classifyCloseoutReply(bestReply.text);
    if (isNewerReply || classified.status !== "ready_to_archive") {
      const updated = store?.recordCloseoutVerdict?.(key, {
        status: classified.status,
        repliedAt: bestReply.at,
        replySnippet: bestReply.text,
        at: nowMs
      });
      if (updated) effective = updated;
      else {
        effective = {
          ...effective,
          status: classified.status,
          repliedAt: bestReply.at,
          replySnippet: clampText(redactSecrets(bestReply.text), 400),
          verifiedAt: classified.status === "ready_to_archive" ? new Date(nowMs).toISOString() : null
        };
      }
    }
  }

  // Invalidate a prior READY verdict if the chat received new user work after the
  // close-out reply, still has queued owner follow-ups pending delivery, or if
  // the owner added new required close-out checks since the check was requested.
  // Use `repliedAt` (not observation time `verifiedAt`) so user activity between
  // the agent's reply and our poll is always detected.
  let staleReason = null;
  if (effective.status === "ready_to_archive") {
    const replyMs = toMs(effective.repliedAt, 0) || reqMs;
    const newerActivityMs = latestActivityAfter(thread, replyMs + CLOSEOUT_ACTIVITY_SKEW_MS, extraMessages);
    if (hasQueuedOwnerFollowup(store, key)) {
      staleReason = "queued_owner_messages";
    } else if (newerActivityMs > 0) {
      staleReason = "new_activity_after_closeout";
    } else if (!checklistCoversRequired(effective.checklist, requiredChecklist)) {
      staleReason = "checklist_updated";
    }
  }

  if (staleReason) {
    return {
      status: "not_checked",
      requestedAt: effective.requestedAt,
      repliedAt: effective.repliedAt,
      replySnippet: effective.replySnippet,
      verifiedAt: null,
      checklist: effective.checklist,
      mismatch: prMismatch,
      staleReason,
      agentClaimIsUntrusted: true
    };
  }

  // Never trust an agent's "merged / ready to archive" claim over live GitHub PR state,
  // and never treat unreadable/unknown tracked PR state as verified merged.
  if (effective.status === "ready_to_archive" && (hasOpenPr || hasUnknownPr)) {
    return {
      ...effective,
      status: "has_remaining_work",
      verifiedAt: null,
      mismatch: prMismatch,
      staleReason: null,
      agentClaimIsUntrusted: true
    };
  }

  return {
    ...effective,
    mismatch: prMismatch,
    staleReason: null,
    agentClaimIsUntrusted: true
  };
}

export async function listCleanupCandidates(
  supervisor,
  {
    onlyCreatedBySupervisor = false,
    project = null,
    includeOpenPrs = false,
    minIdleMinutes = 10,
    limit = 30,
    refreshAwaiting = true,
    codingStore = null
  } = {}
) {
  const effectiveCodingStore = resolveCodingStore(supervisor, codingStore);
  const activeTurnChatIds = resolveActiveCodingTurnIds(supervisor);
  const nowMs = typeof supervisor?.now === "function" ? supervisor.now() : Date.now();
  const prefs = supervisor?.store?.preferences?.() ?? supervisor?.getState?.()?.preferences ?? null;
  const cleanupPrefs = prefs?.sessionCleanup ?? { suggestCleanup: true, closeoutChecks: [], replaceDefaultChecks: false };
  const closeoutChecklist = resolveCloseoutChecklist(prefs);
  const customChecksConfigured = Array.isArray(cleanupPrefs.closeoutChecks) && cleanupPrefs.closeoutChecks.length > 0;
  const safeLimit = Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 30));
  const safeMinIdle = Number.isFinite(Number(minIdleMinutes)) ? Math.max(0, Number(minIdleMinutes)) : 10;
  const projectNeedle = typeof project === "string" && project.trim() ? project.trim().toLowerCase() : null;

  const byKey = collectKnownThreads(supervisor, effectiveCodingStore);
  const prsByRef = prMapFromSupervisor(supervisor);

  // Hydrate fresh transcripts for a bounded subset of awaiting_reply /
  // ready_to_archive chats so fresh close-out replies AND post-verification
  // activity are detected immediately between background ticks.
  const hydratedMessagesByKey = new Map();
  if (refreshAwaiting) {
    const hydrateKeys = [];
    for (const [key, thread] of byKey.entries()) {
      if (!isSupportedCleanupKey(key, effectiveCodingStore) || thread.archived || isProtectedSelfThread(thread, supervisor)) continue;
      const rec = supervisor?.store?.closeoutStatus?.(key);
      if (rec?.status === "awaiting_reply" || rec?.status === "ready_to_archive") hydrateKeys.push(key);
      if (hydrateKeys.length >= CLOSEOUT_HYDRATE_LIMIT) break;
    }
    await Promise.all(
      hydrateKeys.map(async (key) => {
        const codingParsed = parseCodingThreadKey(key);
        if (codingParsed && effectiveCodingStore) {
          try {
            const live = readCodingSessionLive(effectiveCodingStore, codingParsed.chatId, { activeTurnChatIds, limit: 12 });
            if (live.exists) {
              hydratedMessagesByKey.set(key, live.messages);
              byKey.set(key, mergeHydratedThread(byKey.get(key), null, live, key));
            }
          } catch { /* best-effort live check */ }
          return;
        }
        if (typeof supervisor?.readChatTranscript !== "function") return;
        try {
          const transcript = await supervisor.readChatTranscript({ key, limit: 8 });
          if (Array.isArray(transcript?.messages)) {
            hydratedMessagesByKey.set(key, transcript.messages);
          }
          const updatedThread = supervisor?.lastThreads?.get?.(key) ?? supervisor?.knownThreads?.get?.(key) ?? null;
          if (updatedThread || (transcript && typeof transcript === "object")) {
            byKey.set(key, mergeHydratedThread(byKey.get(key), updatedThread, transcript, key));
          }
        } catch { /* best-effort live check */ }
      })
    );
  }

  const rows = [];
  for (const [key, thread] of byKey.entries()) {
    if (!isSupportedCleanupKey(key, effectiveCodingStore)) continue;
    if (thread.archived || thread.state === "archived" || thread.excluded === "paseo-migrated") continue;
    if (isProtectedSelfThread(thread, supervisor)) continue;

    const status = normalizedAgentStatus(thread);
    if (status === "running" || status === "waiting") continue;
    if (hasQueuedOwnerFollowup(supervisor?.store, key)) continue;

    const createdBySupervisor = isSupervisorCreatedThread(thread, supervisor?.store);
    if (onlyCreatedBySupervisor && !createdBySupervisor) continue;

    const projName = thread.project || thread.workspace || null;
    if (projectNeedle) {
      const hay = [projName, thread.workspace, thread.repo, thread.title].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(projectNeedle)) continue;
    }

    const prStates = threadPrStates(thread, prsByRef);
    const openPrs = prStates.filter((p) => p.state === "OPEN");
    const unknownPrs = prStates.filter((p) => p.state === "UNKNOWN");
    const mergedOrClosedPrs = prStates.filter((p) => p.state === "MERGED" || p.state === "CLOSED");
    const allPrsClosedOrMerged = prStates.length > 0 && openPrs.length === 0 && unknownPrs.length === 0 && mergedOrClosedPrs.length === prStates.length;
    if (!includeOpenPrs && (openPrs.length > 0 || unknownPrs.length > 0)) continue;

    const awItems = activeWorkItemsForThread(supervisor, key);
    const openAw = awItems.filter((it) => !["done", "cancelled", "archived"].includes(String(it.state ?? "").toLowerCase()));
    const verifiedAwDone = awItems.some((it) => it.outcomeVerified === true);

    const lastActivityMs = toMs(thread.lastActivityAt ?? thread.lastAgentAt ?? thread.lastUserAt, 0);
    const idleMinutes = lastActivityMs > 0 ? Math.max(0, Math.round((nowMs - lastActivityMs) / MIN_MS)) : null;

    const closeout = evaluateCloseoutForThread(thread, supervisor?.store, {
      livePrStates: prStates,
      requiredChecklist: closeoutChecklist,
      extraMessages: hydratedMessagesByKey.get(key) ?? null,
      nowMs
    });

    const isDoneLike = allPrsClosedOrMerged || verifiedAwDone || thread.state === "done" || status === "sleeping";
    const idleEnough = idleMinutes === null || idleMinutes >= safeMinIdle;
    const hasActiveCloseout = closeout.status !== "not_checked";
    if (!isDoneLike && !hasActiveCloseout && !(createdBySupervisor && idleEnough) && !(idleMinutes !== null && idleMinutes >= Math.max(safeMinIdle, 60))) {
      continue;
    }
    if (!isDoneLike && !hasActiveCloseout && openAw.length > 0) {
      continue;
    }

    let reason = "Idle chat with no open PR";
    if (closeout.status === "ready_to_archive") {
      reason = "Close-out verified ready to archive";
    } else if (allPrsClosedOrMerged && createdBySupervisor) {
      reason = "Supervisor-created chat; all PRs merged/closed";
    } else if (allPrsClosedOrMerged) {
      reason = "All tracked PRs merged/closed and chat is idle";
    } else if (verifiedAwDone) {
      reason = "Active Work outcome verified and chat is idle";
    } else if (createdBySupervisor) {
      reason = "Supervisor-created chat is idle with no open PR";
    } else if (status === "sleeping") {
      reason = "Sleeping Paseo chat with no open PR";
    }

    let rank = 50;
    if (closeout.status === "ready_to_archive") rank = 0;
    else if (createdBySupervisor && (allPrsClosedOrMerged || verifiedAwDone)) rank = 10;
    else if (allPrsClosedOrMerged || verifiedAwDone) rank = 20;
    else if (closeout.status === "awaiting_reply") rank = 25;
    else if (createdBySupervisor) rank = 30;
    else if (status === "sleeping") rank = 40;

    rows.push({
      rank,
      key,
      title: clampText(redactSecrets(thread.title || thread.workspace || key), 120),
      project: projName,
      workspace: thread.workspace ?? null,
      host: thread.host ?? thread.meta?.hostLabel ?? thread.meta?.serverId ?? null,
      status,
      createdBySupervisor,
      idleMinutes,
      lastActivityAt: thread.lastActivityAt ?? null,
      prRefs: prStates.map((p) => p.ref),
      prStates,
      allPrsClosedOrMerged,
      hasOpenActiveWork: openAw.length > 0,
      outcomeVerified: verifiedAwDone,
      reason,
      closeout
    });
  }

  rows.sort(
    (a, b) =>
      a.rank - b.rank
      || Number(b.createdBySupervisor) - Number(a.createdBySupervisor)
      || (b.idleMinutes ?? 0) - (a.idleMinutes ?? 0)
      || a.key.localeCompare(b.key)
  );

  const summary = {
    total: rows.length,
    supervisorCreated: rows.filter((r) => r.createdBySupervisor).length,
    readyToArchive: rows.filter((r) => r.closeout.status === "ready_to_archive").length,
    awaitingReply: rows.filter((r) => r.closeout.status === "awaiting_reply").length,
    hasRemainingWork: rows.filter((r) => r.closeout.status === "has_remaining_work").length,
    notChecked: rows.filter((r) => r.closeout.status === "not_checked").length
  };

  return {
    candidates: rows.slice(0, safeLimit).map(({ rank: _rank, ...item }) => item),
    summary,
    closeoutChecklist,
    customChecksConfigured,
    suggestCleanup: cleanupPrefs.suggestCleanup !== false
  };
}

export function summarizeCleanupForStatus(supervisor, { codingStore = null } = {}) {
  const effectiveCodingStore = resolveCodingStore(supervisor, codingStore);
  const prefs = supervisor?.store?.preferences?.() ?? supervisor?.getState?.()?.preferences ?? null;
  const cleanupPrefs = prefs?.sessionCleanup ?? { suggestCleanup: true, closeoutChecks: [], replaceDefaultChecks: false };
  const closeoutChecklist = resolveCloseoutChecklist(prefs);
  const byKey = collectKnownThreads(supervisor, effectiveCodingStore);
  const prsByRef = prMapFromSupervisor(supervisor);
  const nowMs = typeof supervisor?.now === "function" ? supervisor.now() : Date.now();

  let candidates = 0;
  let supervisorCreated = 0;
  let readyToArchive = 0;
  let awaitingCloseout = 0;

  for (const [key, thread] of byKey.entries()) {
    if (!isSupportedCleanupKey(key, effectiveCodingStore)) continue;
    if (thread.archived || thread.state === "archived" || thread.excluded === "paseo-migrated") continue;
    if (isProtectedSelfThread(thread, supervisor)) continue;
    const status = normalizedAgentStatus(thread);
    if (status === "running" || status === "waiting") continue;
    if (hasQueuedOwnerFollowup(supervisor?.store, key)) continue;

    const prStates = threadPrStates(thread, prsByRef);
    const openOrUnknownPrs = prStates.filter((p) => p.state === "OPEN" || p.state === "UNKNOWN");
    if (openOrUnknownPrs.length > 0) continue;

    const created = isSupervisorCreatedThread(thread, supervisor?.store);
    const allPrsClosed = prStates.length > 0 && prStates.every((p) => p.state === "MERGED" || p.state === "CLOSED");
    const awItems = activeWorkItemsForThread(supervisor, key);
    const verifiedAwDone = awItems.some((it) => it.outcomeVerified === true);
    const openAw = awItems.some((it) => !["done", "cancelled", "archived"].includes(String(it.state ?? "").toLowerCase()));
    const closeout = evaluateCloseoutForThread(thread, supervisor?.store, {
      livePrStates: prStates,
      requiredChecklist: closeoutChecklist,
      nowMs
    });

    const isCandidate = closeout.status !== "not_checked"
      || allPrsClosed
      || verifiedAwDone
      || thread.state === "done"
      || (created && !openAw);
    if (!isCandidate) continue;

    candidates += 1;
    if (created) supervisorCreated += 1;
    if (closeout.status === "ready_to_archive") readyToArchive += 1;
    if (closeout.status === "awaiting_reply") awaitingCloseout += 1;
  }

  return {
    candidates,
    supervisorCreated,
    readyToArchive,
    awaitingCloseout,
    suggestCleanup: cleanupPrefs.suggestCleanup !== false
  };
}

export async function requestSessionCloseout(
  supervisor,
  { keys = [], extraChecks = [], note = null, codingStore = null } = {}
) {
  const effectiveCodingStore = resolveCodingStore(supervisor, codingStore);
  const activeTurnChatIds = resolveActiveCodingTurnIds(supervisor);
  const uniqueKeys = [...new Set((Array.isArray(keys) ? keys : []).map((k) => String(k ?? "").trim()).filter(Boolean))];
  if (uniqueKeys.length === 0) throw new Error("Provide at least one session key.");
  if (uniqueKeys.length > MAX_CLOSEOUT_BATCH) {
    throw new Error(`At most ${MAX_CLOSEOUT_BATCH} sessions may be checked per call.`);
  }

  const prefs = supervisor?.store?.preferences?.() ?? supervisor?.getState?.()?.preferences ?? null;
  const checklist = resolveCloseoutChecklist(prefs, extraChecks);
  const byKey = collectKnownThreads(supervisor, effectiveCodingStore);
  const nowMs = typeof supervisor?.now === "function" ? supervisor.now() : Date.now();
  const results = [];

  for (const key of uniqueKeys) {
    const paseoParsed = parsePaseoThreadKey(key);
    const codingParsed = parseCodingThreadKey(key);
    if (!paseoParsed && !(codingParsed && effectiveCodingStore && typeof effectiveCodingStore.getChat === "function")) {
      results.push({
        key,
        ok: false,
        status: "unsupported",
        detail: codingParsed
          ? "Native OpenAGI coding session cleanup requires codingStore."
          : "Only Paseo and native OpenAGI coding sessions support close-out verification and archiving."
      });
      continue;
    }
    let thread = byKey.get(key) ?? null;
    if (codingParsed && effectiveCodingStore) {
      const live = readCodingSessionLive(effectiveCodingStore, codingParsed.chatId, { activeTurnChatIds, limit: 12 });
      if (!live.exists) {
        results.push({ key, ok: false, status: "not_found", detail: `Coding session not found: ${codingParsed.chatId}` });
        continue;
      }
      thread = mergeHydratedThread(thread, null, live, key);
      if (!thread.title && live.chat?.title) thread.title = live.chat.title;
    }
    if (isProtectedSelfThread(thread, supervisor, key)) {
      results.push({ key, ok: false, status: "blocked_self", detail: "Cannot run close-out or archive the Supervisor's own session." });
      continue;
    }
    if (thread && (thread.archived || thread.state === "archived")) {
      results.push({ key, ok: false, status: "already_archived", detail: "Session is already archived." });
      continue;
    }
    const status = normalizedAgentStatus(thread);
    if (status === "running") {
      results.push({ key, ok: false, status: "skipped_running", detail: "Session is currently running a turn; wait until it finishes before close-out." });
      continue;
    }

    const prompt = buildCloseoutPrompt({
      checklist,
      sessionTitle: thread?.title ?? null,
      prRefs: thread?.prRefs ?? [],
      note
    });
    const sent = typeof supervisor?.sendOwnerMessage === "function"
      ? await supervisor.sendOwnerMessage(key, prompt, { queue: true, exactThread: true })
      : { ok: false, delivery: { status: "blocked", detail: "Supervisor message delivery is not available." } };
    const deliveryStatus = sent?.delivery?.status ?? "blocked";
    const redirected = Boolean(sent?.delivery?.redirectedFrom);
    const replacedBy = sent?.delivery?.replacedBy ?? null;
    const ok = !redirected && (deliveryStatus === "sent" || deliveryStatus === "queued");
    if (ok) {
      supervisor?.store?.recordCloseoutRequest?.(key, {
        checklist,
        extraChecks,
        at: nowMs
      });
      supervisor?.store?.recordAction?.({
        kind: "session-closeout-check",
        playbook: "session-cleanup",
        threadKey: key,
        route: sent?.delivery?.route ?? (codingParsed ? "coding-send" : "paseo-send"),
        status: deliveryStatus,
        by: "owner",
        reason: clampText(`sent close-out checklist (${checklist.length} checks) to ${thread?.title || key}`, 240)
      });
    }
    results.push({
      key,
      title: thread?.title ? clampText(redactSecrets(thread.title), 100) : key,
      createdBySupervisor: isSupervisorCreatedThread(thread, supervisor?.store),
      ok,
      status: ok ? "closeout_requested" : (replacedBy ? "blocked_replaced" : "blocked"),
      ...(replacedBy ? { replacedBy } : {}),
      delivery: sent?.delivery ?? null,
      detail: ok
        ? "Close-out checklist sent. Wait for the agent's reply, then check fleet_cleanup_candidates before archiving."
        : replacedBy
        ? `Session was replaced by ${clampText(replacedBy, 100)} after provider failover; close-out check was not redirected to the replacement.`
        : clampText(sent?.delivery?.detail || "Could not deliver close-out check.", 200)
    });
  }

  supervisor?.emitFleet?.("session-closeout-requested");
  return {
    ok: results.some((r) => r.ok),
    requestedCount: results.filter((r) => r.ok).length,
    checklist,
    results
  };
}

export async function archiveSessions(
  supervisor,
  { keys = [], action = "archive", force = false, requireCloseout = true, confirmed = false, codingStore = null } = {}
) {
  if (confirmed !== true) {
    return { ok: false, status: "confirmation_required", detail: "Explicit owner confirmation is required before archiving sessions." };
  }
  const effectiveCodingStore = resolveCodingStore(supervisor, codingStore);
  const activeTurnChatIds = resolveActiveCodingTurnIds(supervisor);
  const normAction = action === "unarchive" ? "unarchive" : "archive";
  const uniqueKeys = [...new Set((Array.isArray(keys) ? keys : []).map((k) => String(k ?? "").trim()).filter(Boolean))];
  if (uniqueKeys.length === 0) throw new Error("Provide at least one session key.");
  if (uniqueKeys.length > MAX_ARCHIVE_BATCH) {
    throw new Error(`At most ${MAX_ARCHIVE_BATCH} sessions may be ${normAction}d per call.`);
  }

  const prefs = supervisor?.store?.preferences?.() ?? supervisor?.getState?.()?.preferences ?? null;
  const closeoutChecklist = resolveCloseoutChecklist(prefs);
  const byKey = collectKnownThreads(supervisor, effectiveCodingStore);
  const prsByRef = prMapFromSupervisor(supervisor);
  const nowMs = typeof supervisor?.now === "function" ? supervisor.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const results = [];
  for (const key of uniqueKeys) {
    const paseoParsed = parsePaseoThreadKey(key);
    const codingParsed = parseCodingThreadKey(key);
    if (!paseoParsed && !(codingParsed && effectiveCodingStore && typeof effectiveCodingStore.getChat === "function")) {
      results.push({
        key,
        ok: false,
        status: "unsupported",
        detail: codingParsed
          ? "Native OpenAGI coding session archiving requires codingStore."
          : "Only Paseo and native OpenAGI coding sessions support archiving."
      });
      continue;
    }
    const thread = byKey.get(key) ?? null;

    if (normAction === "unarchive") {
      if (codingParsed && effectiveCodingStore) {
        const chat = effectiveCodingStore.getChat(codingParsed.chatId);
        if (!chat) {
          results.push({ key, ok: false, status: "not_found", detail: `Coding session not found: ${codingParsed.chatId}` });
          continue;
        }
        if (typeof effectiveCodingStore.updateChat !== "function") {
          results.push({ key, ok: false, status: "unavailable", detail: "CodingStore does not support updating chat archive state." });
          continue;
        }
        effectiveCodingStore.updateChat(codingParsed.chatId, {
          archivedAt: null,
          status: chat.status === "archived" ? "idle" : (chat.status ?? "idle")
        });
        const prev = supervisor?.knownThreads?.get?.(key) ?? supervisor?.lastThreads?.get?.(key) ?? thread;
        if (prev) {
          const restored = { ...prev, archived: false, state: prev.state === "archived" ? "idle" : (prev.state ?? "idle"), live: true };
          if (typeof supervisor?.recordDiscoveredThread === "function") supervisor.recordDiscoveredThread(restored);
          else {
            supervisor?.knownThreads?.set?.(key, restored);
            supervisor?.lastThreads?.set?.(key, restored);
          }
        }
        try { supervisor?.sessionIndex?.setArchived?.(key, false); } catch { /* best-effort */ }
        const awItems = activeWorkItemsForThread(supervisor, key);
        if (awItems.length > 0 && supervisor?.activeWork) {
          let touched = false;
          for (const item of awItems) {
            if (item.archivedAt) {
              item.archivedAt = null;
              item.updatedAt = nowIso;
              touched = true;
            }
          }
          if (touched) supervisor.activeWork._save?.();
        }
        supervisor?.store?.clearCloseout?.(key);
        supervisor?.store?.recordAction?.({
          kind: "session-unarchive",
          playbook: "session-cleanup",
          threadKey: key,
          status: "done",
          by: "owner",
          reason: clampText(`restored archived OpenAGI coding session ${chat.title || thread?.title || key}`, 240)
        });
        supervisor?.emitFleet?.("thread-unarchived");
        results.push({
          key,
          title: (chat.title || thread?.title) ? clampText(redactSecrets(chat.title || thread.title), 100) : key,
          ok: true,
          status: "unarchived_session",
          detail: "Restored archived OpenAGI coding session."
        });
        continue;
      }
      if (typeof supervisor?.unarchiveThread !== "function") {
        results.push({ key, ok: false, status: "unavailable", detail: "Session restore is not available." });
        continue;
      }
      const res = await supervisor.unarchiveThread(key);
      if (res?.ok) {
        // Clear archivedAt on any Active Work items owned by this restored session.
        const awItems = activeWorkItemsForThread(supervisor, key);
        if (awItems.length > 0 && supervisor?.activeWork) {
          let touched = false;
          for (const item of awItems) {
            if (item.archivedAt) {
              item.archivedAt = null;
              item.updatedAt = nowIso;
              touched = true;
            }
          }
          if (touched) supervisor.activeWork._save?.();
        }
        supervisor?.store?.clearCloseout?.(key);
        supervisor?.store?.recordAction?.({
          kind: "session-unarchive",
          playbook: "session-cleanup",
          threadKey: key,
          status: "done",
          by: "owner",
          reason: clampText(`restored archived Paseo session ${thread?.title || key}`, 240)
        });
      }
      results.push({
        key,
        title: thread?.title ? clampText(redactSecrets(thread.title), 100) : key,
        ok: Boolean(res?.ok),
        status: res?.ok ? "unarchived_session" : (res?.status ?? "blocked"),
        detail: res?.detail ?? null
      });
      continue;
    }

    // Never archive the Supervisor's own session, even with force=true.
    if (isProtectedSelfThread(thread, supervisor, key)) {
      results.push({ key, ok: false, status: "blocked_self", detail: "Refused: cannot archive the Supervisor's own session." });
      continue;
    }
    if (thread && (thread.archived || thread.state === "archived")) {
      results.push({ key, ok: true, status: "already_archived", detail: "Session is already archived." });
      continue;
    }

    // Refresh live session state & recent messages BEFORE applying running and
    // close-out guards (including already-verified sessions), so a session that
    // started a new turn or received new user/supervisor work after verification
    // is never archived from a stale cached snapshot. Fail closed if live refresh
    // fails or returns stale cached fallback data.
    let effectiveThread = thread;
    let extraMessages = null;
    if (codingParsed && effectiveCodingStore) {
      const live = readCodingSessionLive(effectiveCodingStore, codingParsed.chatId, { activeTurnChatIds, limit: 12 });
      if (!live.exists) {
        results.push({ key, ok: false, status: "not_found", detail: `Coding session not found: ${codingParsed.chatId}` });
        continue;
      }
      extraMessages = live.messages;
      effectiveThread = mergeHydratedThread(thread, null, live, key);
      if (!effectiveThread.title && live.chat?.title) effectiveThread.title = live.chat.title;
    } else if (!force && typeof supervisor?.readChatTranscript === "function") {
      try {
        const transcript = await supervisor.readChatTranscript({ key, limit: 8, requireLive: true });
        if (!transcript || typeof transcript !== "object" || transcript.live === false || transcript.fresh === false) {
          results.push({
            key,
            ok: false,
            status: "blocked_refresh_failed",
            detail: "Could not verify live session state from Paseo before archiving (only cached data was returned). Retry once Paseo is reachable or pass force=true."
          });
          continue;
        }
        const refreshedKnown = supervisor?.lastThreads?.get?.(key) ?? supervisor?.knownThreads?.get?.(key) ?? null;
        if (Array.isArray(transcript.messages)) {
          extraMessages = transcript.messages;
        }
        effectiveThread = mergeHydratedThread(thread, refreshedKnown, transcript, key);
      } catch (err) {
        results.push({
          key,
          ok: false,
          status: "blocked_refresh_failed",
          detail: clampText(
            `Could not verify live session state from Paseo before archiving (${redactSecrets(String(err?.message ?? "refresh failed"))}). Retry once Paseo is reachable or pass force=true.`,
            240
          )
        });
        continue;
      }
    }

    if (effectiveThread && (effectiveThread.archived || effectiveThread.state === "archived")) {
      results.push({ key, ok: true, status: "already_archived", detail: "Session is already archived." });
      continue;
    }

    const status = normalizedAgentStatus(effectiveThread);
    if ((status === "running" || status === "waiting") && !force) {
      results.push({
        key,
        ok: false,
        status: status === "waiting" ? "blocked_waiting" : "blocked_running",
        detail: status === "waiting"
          ? "Session is waiting on an open permission/decision prompt. Resolve it first or pass force=true."
          : "Session is actively running a turn. Wait for it to finish or pass force=true."
      });
      continue;
    }

    const queuedOwnerMsgs = queuedOwnerMessagesForThread(supervisor?.store, key);
    if (queuedOwnerMsgs.length > 0 && !force) {
      results.push({
        key,
        ok: false,
        status: "blocked_queued_owner_messages",
        queuedCount: queuedOwnerMsgs.length,
        detail: `${queuedOwnerMsgs.length} queued owner instruction(s) are still pending delivery to this session. Deliver or cancel them first, or pass force=true.`
      });
      continue;
    }

    const prStates = threadPrStates(effectiveThread, prsByRef);
    const openPrs = prStates.filter((p) => p.state === "OPEN");
    if (openPrs.length > 0 && !force) {
      results.push({
        key,
        ok: false,
        status: "blocked_open_pr",
        openPrs: openPrs.map((p) => p.ref),
        detail: `Open PR(s) still active (${openPrs.map((p) => p.ref).join(", ")}). Finish/merge first or pass force=true.`
      });
      continue;
    }
    const unknownPrs = prStates.filter((p) => p.state === "UNKNOWN");
    if (unknownPrs.length > 0 && !force) {
      results.push({
        key,
        ok: false,
        status: "blocked_unknown_pr",
        unknownPrs: unknownPrs.map((p) => p.ref),
        detail: `Tracked PR state could not be verified from live GitHub snapshot (${unknownPrs.map((p) => p.ref).join(", ")}). Refresh fleet PR state first or pass force=true.`
      });
      continue;
    }

    if (requireCloseout !== false && !force) {
      const closeout = evaluateCloseoutForThread(effectiveThread ?? { key }, supervisor?.store, {
        livePrStates: prStates,
        requiredChecklist: closeoutChecklist,
        extraMessages,
        nowMs
      });
      if (closeout.status === "not_checked") {
        results.push({
          key,
          ok: false,
          status: "blocked_needs_closeout",
          staleReason: closeout.staleReason ?? null,
          detail: closeout.staleReason === "checklist_updated"
            ? "Close-out checklist was updated since the last check. Run fleet_request_closeout to verify the new items before archiving."
            : closeout.staleReason === "new_activity_after_closeout"
            ? "New activity occurred after close-out verification. Run fleet_request_closeout again before archiving."
            : "Close-out verification has not been completed for this session. Run fleet_request_closeout first (or pass requireCloseout=false if the owner explicitly waived close-out)."
        });
        continue;
      }
      if (closeout.status === "awaiting_reply") {
        results.push({
          key,
          ok: false,
          status: "blocked_awaiting_closeout_reply",
          requestedAt: closeout.requestedAt,
          detail: "Still waiting for the agent's close-out confirmation reply."
        });
        continue;
      }
      if (closeout.status !== "ready_to_archive") {
        results.push({
          key,
          ok: false,
          status: "blocked_remaining_work",
          replySnippet: closeout.replySnippet ?? null,
          mismatch: closeout.mismatch ?? null,
          detail: closeout.mismatch === "open_pr_remains"
            ? "Live GitHub state still shows an open PR for this session."
            : closeout.mismatch === "pr_state_unknown"
            ? "Live GitHub state for one or more tracked PRs could not be verified."
            : `Close-out check indicated remaining or unverified work${closeout.replySnippet ? `: ${clampText(closeout.replySnippet, 160)}` : "."}`
        });
        continue;
      }
    }

    if (codingParsed && effectiveCodingStore) {
      if (typeof effectiveCodingStore.updateChat !== "function") {
        results.push({ key, ok: false, status: "unavailable", detail: "CodingStore does not support updating chat archive state." });
        continue;
      }
      effectiveCodingStore.updateChat(codingParsed.chatId, {
        archivedAt: nowIso,
        status: "archived"
      });
      supervisor?.store?.markCompletionReviewed?.(key, nowMs);
      const prev = supervisor?.knownThreads?.get?.(key) ?? supervisor?.lastThreads?.get?.(key) ?? effectiveThread;
      if (prev) {
        const archivedThread = { ...prev, archived: true, state: "archived", live: false };
        if (typeof supervisor?.recordDiscoveredThread === "function") supervisor.recordDiscoveredThread(archivedThread);
        else {
          supervisor?.knownThreads?.set?.(key, archivedThread);
          supervisor?.lastThreads?.set?.(key, archivedThread);
        }
      }
      try { supervisor?.sessionIndex?.setArchived?.(key, true); } catch { /* best-effort */ }
      if (typeof supervisor?.store?.openQuestions === "function") {
        for (const q of supervisor.store.openQuestions()) {
          if (q.threadKey === key) {
            supervisor.store.resolveQuestion?.(q.id, "session archived by owner");
            supervisor.resolveOutreach?.(q, "archived", "acted");
          }
        }
      }
      const awItems = activeWorkItemsForThread(supervisor, key);
      if (awItems.length > 0 && supervisor?.activeWork) {
        let touched = false;
        for (const item of awItems) {
          if (!item.archivedAt) {
            item.archivedAt = nowIso;
            item.updatedAt = nowIso;
            touched = true;
          }
        }
        if (touched) supervisor.activeWork._save?.();
      }
      supervisor?.store?.recordAction?.({
        kind: "session-archive",
        playbook: "session-cleanup",
        threadKey: key,
        status: "done",
        by: "owner",
        reason: clampText(`archived OpenAGI coding session ${effectiveThread?.title || key}${force ? " (force)" : ""}`, 240)
      });
      supervisor?.emitFleet?.("thread-archived");
      results.push({
        key,
        title: effectiveThread?.title ? clampText(redactSecrets(effectiveThread.title), 100) : key,
        createdBySupervisor: isSupervisorCreatedThread(effectiveThread, supervisor?.store),
        ok: true,
        status: "archived_session",
        detail: "Archived OpenAGI coding session."
      });
      continue;
    }

    if (typeof supervisor?.archiveThread !== "function") {
      results.push({ key, ok: false, status: "unavailable", detail: "Session archiving is not available." });
      continue;
    }

    const archRes = await supervisor.archiveThread(key, { confirmed: true });
    if (archRes?.ok) {
      // Sync archivedAt onto any Active Work items owned by this session.
      const awItems = activeWorkItemsForThread(supervisor, key);
      if (awItems.length > 0 && supervisor?.activeWork) {
        let touched = false;
        for (const item of awItems) {
          if (!item.archivedAt) {
            item.archivedAt = nowIso;
            item.updatedAt = nowIso;
            touched = true;
          }
        }
        if (touched) supervisor.activeWork._save?.();
      }
      supervisor?.store?.recordAction?.({
        kind: "session-archive",
        playbook: "session-cleanup",
        threadKey: key,
        status: "done",
        by: "owner",
        reason: clampText(`archived Paseo session ${thread?.title || key}${force ? " (force)" : ""}`, 240)
      });
    }
    results.push({
      key,
      title: thread?.title ? clampText(redactSecrets(thread.title), 100) : key,
      createdBySupervisor: isSupervisorCreatedThread(thread, supervisor?.store),
      ok: Boolean(archRes?.ok),
      status: archRes?.ok ? "archived_session" : (archRes?.status ?? "blocked"),
      detail: archRes?.detail ?? null
    });
  }

  return {
    ok: results.every((r) => r.ok),
    action: normAction,
    succeededCount: results.filter((r) => r.ok).length,
    blockedCount: results.filter((r) => !r.ok).length,
    results
  };
}
