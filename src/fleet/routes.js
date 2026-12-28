// JSON API behind the /fleet mini app. Called only after the hosted
// interface's shared authentication/Origin gate. Never touches res: returns
// { status, body }, or null for paths it does not own.

import { THREAD_FILE_HTTP_STATUS } from "./thread-files.js";
import { defaultPaseoLiveHub, parsePaseoThreadKey } from "./paseo-live-stream.js";
import { randomBytes } from "node:crypto";
import { MODES, THREAD_KEY_PATTERN, clampText, redactSecrets, withDeliveryOutcome } from "./contracts.js";
import { AGENT_LOCATIONS } from "./preferences.js";
import { answerActorForInitiator, clearedShown } from "./store.js";
import { CHECKIN_JOB_ID } from "./checkin-compose.js";
import { STALL_REVIEW_JOB_ID } from "./stall-review.js";
import { FIX_AREAS } from "./feedback.js";
import { DEADLINE_MARGIN_MS } from "./ui-delivery.js";
import { SupervisorWalkthrough, WalkthroughError } from "./walkthrough.js";
import { CatchUpCursor, buildCatchUp, catchUpActionsFrom, catchUpOutcomesFrom } from "./catch-up.js";
import { summarizeSupervisorActivity } from "./activity-summary.js";
import { ANALYTICS_DAYS, ANALYTICS_ITEM_TYPES, localAnalytics } from "./analytics.js";
import { collectLoadBalancerStatus } from "./lb-status.js";
import { buildInputPromptForAction, isInputSeekingActionLabel } from "./cards.js";
import { buildCanonicalPortfolio } from "./portfolio.js";
import { latestMorningBrief, getBriefScheduleConfig, triggerBriefNow, upsertBriefScheduleConfig } from "./brief.js";
import { runDayOneBootstrap } from "./bootstrap.js";
import { CHARTER_CADENCES, CHARTER_MODES, extractCharterInput } from "./project-charters.js";
import { REQUEST_STATUS_VALUES, RequestsLedgerStore } from "./requests-ledger.js";
import { captureWebsiteScreenshotBuffer, validateWebsiteScreenshotUrl } from "./tools.js";

const CATCH_UP_OUTCOME_WINDOW = 60;
const CATCH_UP_ACTION_WINDOW = 50;
import { ActIdempotency, ActIdempotencyError, IDEMPOTENCY_KEY, actFingerprint, staleReason, withCardRevisions } from "./act-idempotency.js";
import { MAX_HANDOFF_FILES, MAX_HANDOFF_REFS, MAX_OWNER_TEXT, isBlobId, isLongTextRef } from "./handoff-blobs.js";

const ANSWER_ITEM_MAX = 1200;
const PREFIX = "/fleet/api/";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const CARD_ID_PATTERN = /^[A-Za-z0-9:_-]{1,120}$/;
const ANSWER_MAX = 200;

// Request reconciliation needs the whole inventory, including verified goals
// ranked below the first page. Never persist a conclusion from a torn read.
async function requestInventory(supervisor) {
  if (typeof supervisor.activeWork?.projectAllItems === "function") {
    return supervisor.activeWork.projectAllItems();
  }
  if (typeof supervisor.getActiveWork !== "function") return null;
  const items = [];
  const ids = new Set();
  let total;
  do {
    const page = await supervisor.getActiveWork({
      includeDone: true, includeSnoozed: true, limit: 200, offset: items.length
    });
    if (Array.isArray(page)) return page;
    if (!Array.isArray(page?.items)) throw new Error("Missing work inventory");
    total ??= page.totalMatching ?? page.items.length;
    if (!Number.isSafeInteger(total) || total < 0 || (page.totalMatching ?? total) !== total
        || (page.offset ?? items.length) !== items.length
        || (!page.items.length && total > items.length)) throw new Error("Work changed during refresh");
    for (const item of page.items) {
      if (item.id && ids.has(item.id)) throw new Error("Work order changed during refresh");
      if (item.id) ids.add(item.id);
      items.push(item);
    }
  } while (items.length < total);
  if (items.length !== total) throw new Error("Incomplete work inventory");
  return items;
}

function parseRouteCharterInput(src) {
  if (src?.charter !== undefined && src?.charter !== null && (typeof src.charter !== "object" || Array.isArray(src.charter))) {
    return { error: "charter must be an object or null." };
  }
  const { hasCharter, charter } = extractCharterInput(src);
  if (!hasCharter) return { hasCharter: false, charter: undefined };
  if (charter === null) return { hasCharter: true, charter: null };
  if (charter.mode !== undefined && charter.mode !== null && charter.mode !== "") {
    const mode = typeof charter.mode === "string" ? charter.mode.trim().toLowerCase() : "";
    if (!CHARTER_MODES.includes(mode)) {
      return { error: `charter.mode must be one of: ${CHARTER_MODES.join(", ")}.` };
    }
  }
  if (charter.cadence !== undefined && charter.cadence !== null && charter.cadence !== "") {
    const cadence = typeof charter.cadence === "string" ? charter.cadence.trim().toLowerCase() : "";
    if (!CHARTER_CADENCES.includes(cadence)) {
      return { error: `charter.cadence must be one of: ${CHARTER_CADENCES.join(", ")}.` };
    }
  }
  if (typeof charter.objective === "string" && charter.objective.trim().length > 400) {
    return { error: "charter.objective must be up to 400 characters." };
  }
  if (typeof charter.strategy === "string" && charter.strategy.trim().length > 800) {
    return { error: "charter.strategy must be up to 800 characters." };
  }
  if (typeof charter.lastScorecardAt === "string" && charter.lastScorecardAt.trim() && !Number.isFinite(Date.parse(charter.lastScorecardAt.trim()))) {
    return { error: "charter.lastScorecardAt must be a valid ISO timestamp." };
  }
  for (const listField of ["successCriteria", "metrics", "safeAutonomy", "approvalGates"]) {
    if (charter[listField] !== undefined && charter[listField] !== null && !Array.isArray(charter[listField])) {
      return { error: `charter.${listField} must be an array of strings.` };
    }
  }
  return { hasCharter: true, charter };
}

function pathCardId(segment) {
  let id;
  try { id = decodeURIComponent(segment); } catch { return null; }
  return CARD_ID_PATTERN.test(id) ? id : null;
}
// The owner's own text to a chat. Long text becomes a lossless file on the
// fleet computer (handoff-blobs.js), never a cut or a split.
const SEND_MAX = MAX_OWNER_TEXT;
const REPLY_MAX = 2000;
// A device waits 200 s for a card act (iOS and Android). On a main the act
// can take up to 5 minutes on the fleet computer, so the device is answered
// first: still running, may go through, never resent automatically. The act
// keeps running; its idempotency key returns the real outcome to a retry.
export const CARD_ACT_ANSWER_MS = 170_000;
export const REMOTE_SCAN_WAIT_CAP_MS = 45_000;
export const STILL_RUNNING_RESULT = Object.freeze({
  ok: false, kind: "unconfirmed", status: "unconfirmed", outcome: "ambiguous", stillRunning: true,
  detail: "OpenAGI is still working on this. It may go through: check the card before sending it again. It is not resent automatically.",
  delivery: Object.freeze({
    status: "unconfirmed", outcome: "ambiguous",
    detail: "OpenAGI is still working on this. It may go through: check the card before sending it again. It is not resent automatically."
  })
});
const LABEL_MAX = 80;
const THREAD_KEY = THREAD_KEY_PATTERN;
const APPS = new Set(["conductor", "codex"]);
const APP_ACTIONS = new Set(["open", "quit", "restart"]);
const THREAD_ACTIONS = new Set(["push", "mute", "unmute", "archive", "unarchive", "failover", "fork"]);
// The Supervisor's built-in review schedules, by the route a main reads
// and changes each on.
const SUPERVISOR_SCHEDULE_ROUTES = new Map([
  ["checkin-job", { id: CHECKIN_JOB_ID, name: "check-in" }],
  ["stall-review-job", { id: STALL_REVIEW_JOB_ID, name: "stalled-session review" }]
]);
const BATCH_OPS = new Set([
  "merge_green", "defer", "dismiss", "fix_ci", "primary", "secondary", "merge", "answer", "reply"
]);
const BATCH_FILTERS = new Set(["green_prs", "ci_failed", "questions", "non_pr", "finished", "all"]);
const MUTE_HOURS_MAX = 7 * 24;

// A thread key from the path: "conductor:<id>", its colon raw or %3A.
function pathThreadKey(segment) {
  let key;
  try { key = decodeURIComponent(segment); } catch { return null; }
  return THREAD_KEY.test(key) ? key : null;
}

const ok = (body) => ({ status: 200, body });

function sanitizeActorSegment(raw, maxLen = 64) {
  const clean = String(raw ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._:@/-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return clean ? clean.slice(0, maxLen) : null;
}

const NATIVE_OWNER_CLIENTS = new Set(["openagi-mac", "openagi-ios"]);
const FORWARDED_ACTOR_RE = /^(?:(?:agent|session|client|node):[A-Za-z0-9._:@/-]{1,64}|api-token|api-client)$/;

function sanitizeForwardedActor(raw) {
  const clean = String(raw ?? "").trim();
  if (!clean || clean.toLowerCase() === "owner") return null;
  return FORWARDED_ACTOR_RE.test(clean) ? clean : null;
}

// Resolve who initiated an HTTP /fleet/api/* request from server-verified auth
// context and client headers.
// Returns { by, via } where:
// - "owner" is granted ONLY to:
//   (a) the owner's own cookie-authenticated browser UI (or same-origin
//       unauthenticated loopback UI) without bearer/query-token auth;
//   (b) a cryptographically authenticated owner-proxy or mobile-owner node
//       request (recorded as { by: "owner", via: "node:<id>" }), unless a
//       paired owner-proxy worker explicitly downgraded a non-owner local
//       caller via X-OpenAGI-Forwarded-Actor;
//   (c) the native Mac or iOS app sending X-OpenAGI-Client: openagi-mac or
//       openagi-ios alongside a verified owner bearer token
//       (recorded as { by: "owner", via: "client:openagi-mac" | "client:openagi-ios" }).
// - Explicit agent/session headers and plain bearer-token / curl / script API
//   calls with no native app header are NEVER labelled "owner".
export function resolveFleetRequestActor(req, {
  cookieAuthenticated = false,
  ownerTokenAuthenticated = false,
  mobileOwnerAuthenticated = false,
  ownerProxyAuthenticated = false,
  hasQueryToken = false,
  requestNodeId = null,
  authEnabled = true
} = {}) {
  const headers = req?.headers ?? {};
  const agentId = sanitizeActorSegment(headers["x-openagi-agent-id"]);
  if (agentId) return { by: `agent:${agentId}`, via: null };
  const sessionId = sanitizeActorSegment(headers["x-openagi-session"]);
  if (sessionId) return { by: `session:${sessionId}`, via: null };

  const verifiedNodeId = sanitizeActorSegment(requestNodeId);
  const forwardedHop = ownerProxyAuthenticated
    || (ownerTokenAuthenticated && String(headers["x-openagi-main-hop"] ?? "").trim() === "1");
  const forwardedActor = forwardedHop
    ? sanitizeForwardedActor(headers["x-openagi-forwarded-actor"])
    : null;
  if (ownerProxyAuthenticated && verifiedNodeId) {
    if (forwardedActor) return { by: forwardedActor, via: `node:${verifiedNodeId}` };
    return { by: "owner", via: `node:${verifiedNodeId}` };
  }
  if (mobileOwnerAuthenticated && verifiedNodeId) {
    return { by: "owner", via: `node:${verifiedNodeId}` };
  }
  if (forwardedActor) return { by: forwardedActor, via: null };

  const clientHeader = sanitizeActorSegment(headers["x-openagi-client"]);
  const clientHeaderLower = clientHeader ? clientHeader.toLowerCase() : null;
  if (clientHeaderLower && NATIVE_OWNER_CLIENTS.has(clientHeaderLower) && ownerTokenAuthenticated && !hasQueryToken) {
    return { by: "owner", via: `client:${clientHeaderLower}` };
  }
  if (clientHeader) return { by: `client:${clientHeader}`, via: null };

  const nodeId = sanitizeActorSegment(requestNodeId ?? headers["x-openagi-node-id"]);
  if (nodeId) return { by: `node:${nodeId}`, via: null };

  const hasBearer = typeof headers.authorization === "string" && /^\s*Bearer\s+\S/i.test(headers.authorization);
  const hasTokenAuth = hasBearer || Boolean(hasQueryToken);
  const sameOriginBrowser = Boolean(
    (typeof headers.origin === "string" && headers.origin.trim())
    || String(headers["sec-fetch-site"] ?? "").toLowerCase() === "same-origin"
  );
  if (authEnabled) {
    if (cookieAuthenticated && !hasTokenAuth) return { by: "owner", via: "ui" };
  } else if (sameOriginBrowser && !hasTokenAuth) {
    return { by: "owner", via: "ui" };
  }

  const uaRaw = typeof headers["user-agent"] === "string" ? headers["user-agent"].trim() : "";
  const uaFirst = sanitizeActorSegment(uaRaw.split(/\s+/)[0] ?? "", 48);
  if (uaFirst) return { by: `client:${uaFirst}`, via: null };
  return { by: hasTokenAuth ? "api-token" : "api-client", via: null };
}

// Something threw inside a fleet route. The daemon log gets the whole
// error, redacted, with its stack, under one event name (fleet.route_error)
// and a ref; the reply gets that ref, the error's class and whether anything
// may have run: a read (GET) changed nothing, a POST may have partly run, so
// the caller checks before trying again and nothing retries it on its own.
// Supervisor internals (paths, transcript text) stay out of the reply.
export function routeError(method, pathname, error) {
  const ref = `fre_${randomBytes(4).toString("hex")}`;
  const name = /^[A-Za-z]{1,40}$/.test(String(error?.name ?? "")) ? error.name : "Error";
  const route = clampText(String(pathname ?? "").split("?")[0], 160);
  const read = method === "GET";
  try {
    console.error(JSON.stringify({ event: "fleet.route_error", ref, method, route, error: name,
      message: clampText(redactSecrets(String(error?.message ?? error ?? "")), 300),
      stack: clampText(redactSecrets(String(error?.stack ?? "")), 2000) }));
  } catch { /* logging never blocks */ }
  const ran = read ? "no" : "unknown";
  const consequence = read
    ? "Nothing was changed."
    : "It may have partly run: check the card or chat before trying again; it is not retried automatically.";
  return fail(500, `The fleet supervisor failed on ${method} ${route} (${name}, ref ${ref}). ${consequence} Details are in the daemon log under fleet.route_error ${ref}.`,
    { errorRef: ref, errorClass: name, ran });
}
// An answer's delivery carries its outcome (delivered, queued, ambiguous or
// refused) for every client, whichever supervisor produced it.
const outcomeOf = (delivery) => (delivery ? withDeliveryOutcome(delivery) : null);
const fail = (status, error, extra = {}) => ({ status, body: { error, ...extra } });

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeActiveWorkError(err, fallback) {
  if (err?.code || err?.syscall || err?.path) {
    return fail(503, "Active Work storage error. Check available disk space and daemon log.");
  }
  return fail(400, String(err?.message ?? fallback).slice(0, 220));
}

// A relaying main names a chat-turn answer in the body. It can only lower an
// answer to the Supervisor's own; nothing in a body raises one to the owner's.
function chatTurnAnswerActor(body) {
  const named = body?.answerActor;
  if (named?.by !== "supervisor-chat") return null;
  const standing = typeof named.standing === "string" && /^[a-z_]{1,40}$/.test(named.standing) ? named.standing : null;
  return { by: "supervisor-chat", via: typeof named.via === "string" ? named.via.slice(0, 120) : null, ...(standing ? { standing } : {}) };
}

async function readObject(readBody) {
  try {
    const body = await readBody();
    return isPlainObject(body) ? body : null;
  } catch {
    return null;
  }
}

const MAX_HTTP_HISTORICAL_QUESTIONS = 25;

function stripQuestionContext(question) {
  if (!question || typeof question !== "object") return question;
  if (!Object.hasOwn(question, "contextSnapshot")) return question;
  const { contextSnapshot: _contextSnapshot, ...rest } = question;
  return rest;
}

function slimQuestionCompiledDecision(question) {
  if (!question || typeof question !== "object" || !question.compiledDecision || typeof question.compiledDecision !== "object") {
    return question;
  }
  const cd = question.compiledDecision;
  return {
    ...question,
    compiledDecision: {
      status: cd.status ?? null,
      verdict: cd.verdict ?? null,
      compiledAt: cd.compiledAt ?? null,
      options: Array.isArray(cd.options)
        ? cd.options
            .filter((opt) => opt && typeof opt === "object")
            .map((opt) => ({
              ...(opt.id != null ? { id: opt.id } : {}),
              ...(opt.value != null ? { value: opt.value } : {}),
              ...(opt.label != null ? { label: opt.label } : {})
            }))
        : [],
      critic: {
        passed: Boolean(cd.critic?.passed),
        failedGates: Array.isArray(cd.critic?.failedGates) ? [...cd.critic.failedGates] : [],
        askBackCount: Number(cd.critic?.askBackCount ?? 0)
      }
    }
  };
}

function slimQuestionsForHttp(list) {
  if (!Array.isArray(list)) return list;
  const open = [];
  const historical = [];
  for (const q of list) {
    if (!q || typeof q !== "object") continue;
    if (!q.status || q.status === "open") open.push(slimQuestionCompiledDecision(q));
    else historical.push(slimQuestionCompiledDecision(q));
  }
  if (!historical.length) return open;
  const keptHistorical = historical
    .sort((a, b) => (Date.parse(b.answeredAt ?? b.expiredAt ?? b.updatedAt ?? "") || 0) - (Date.parse(a.answeredAt ?? a.expiredAt ?? a.updatedAt ?? "") || 0))
    .slice(0, MAX_HTTP_HISTORICAL_QUESTIONS)
    .map(stripQuestionContext);
  return [...open, ...keptHistorical];
}

// The body of GET /fleet/api/state (and of POST scan and POST mode) in the
// fleet capability's full reply to the main. That reply's envelope carries
// the whole state, which is what the main applies
// (RemoteFleetSupervisor.request); the body was a second copy of it that
// the main never read (its own state route answers from the envelope's
// state; tick() and setMode() drop the body), and it doubled the reply to
// ~10 MB, near the 12 MiB node result limit.
export const STATE_IN_ENVELOPE = Object.freeze({ stateInEnvelope: true });

export function slimHttpState(raw) {
  if (!raw || typeof raw !== "object") return raw;
  const out = { ...raw };
  delete out.ledger;
  delete out.lastPrReads;
  if (Array.isArray(out.questions)) {
    out.questions = slimQuestionsForHttp(out.questions);
  }
  if (Array.isArray(out.reviewClosed)) {
    out.reviewClosed = clearedShown(out.reviewClosed, MAX_HTTP_HISTORICAL_QUESTIONS).map(stripQuestionContext);
  }
  return out;
}

// bodyState: false is the fleet capability's own route (createFleetCapability
// in remote.js), whose every answer goes to a main over the node link. Its
// bodies then leave out the copy of the state (state() below gives
// undefined, which JSON drops). That copy was 3.5-4.5 MB on each owner
// action, on top of the state the reply's envelope already carries, and no
// main from v0.0.27 on reads it: request() applies the envelope's state, and
// it and its callers read only named fields of the body (error, activeWork,
// result, delivery, question, ...). A main's own route (its apps and web
// page) keeps them.
export function createFleetRoute({ supervisor, pendingActions, dataDir, actAnswerMs = CARD_ACT_ANSWER_MS, getSupervisorChatMessages = null, cron = null, runtime = null, bodyState = true, captureWebsiteScreenshot = captureWebsiteScreenshotBuffer, now: nowFn = null } = {}) {
  const resolveNow = () => (typeof nowFn === "function" ? nowFn() : (typeof supervisor?.now === "function" ? supervisor.now() : (typeof supervisor?.deps?.now === "function" ? supervisor.deps.now() : Date.now())));
  const resolveCron = () => cron ?? runtime?.cron ?? supervisor?.runtime?.cron ?? null;
  const resolveRuntime = () => runtime ?? supervisor?.runtime ?? null;
  const walkthrough = supervisor ? new SupervisorWalkthrough({ dataDir: dataDir ?? supervisor.dataDir }) : null;
  const acts = new ActIdempotency({ dataDir: dataDir ?? supervisor?.dataDir ?? null });
  const catchUpCursor = new CatchUpCursor({ dataDir: dataDir ?? supervisor?.dataDir ?? null });
  const requestsLedger = supervisor?.requestsLedger ?? new RequestsLedgerStore({ dataDir: dataDir ?? supervisor?.dataDir ?? null });
  let backfillInFlight = null;
  let backfillCurrentJobId = null;
  const backfillJobs = new Map();
  // Every card carries its `revision`, so a device can say which decision it
  // showed and the hub can tell at send time whether it is still that one.
  const viewState = () => slimHttpState(withCardRevisions(supervisor.getState()));
  // The state a body carries; viewState() where a route reads it.
  const state = bodyState === false ? () => undefined : viewState;

  function logCardActRejection({ route, cardId, op = null, status, code = null, reason = null, detail = null, actor = null, actorVia = null }) {
    try {
      console.warn(JSON.stringify({
        event: "fleet.card_act_rejected",
        route,
        cardId: String(cardId ?? "").slice(0, 120),
        ...(op ? { op: String(op).slice(0, 40) } : {}),
        status,
        ...(code ? { code: String(code).slice(0, 60) } : {}),
        ...(reason ? { reason: String(reason).slice(0, 80) } : {}),
        ...(actor ? { actor: String(actor).slice(0, 64) } : {}),
        ...(actorVia ? { actorVia: String(actorVia).slice(0, 64) } : {}),
        detail: clampText(redactSecrets(String(detail ?? "")), 200) || null
      }));
    } catch { /* logging never blocks */ }
  }

  // A card act or Admin Merge on a card that is no longer open: still a
  // 404, saying what closed it and which open card for that PR replaced it.
  function closedCard(cardId) {
    let closed = null;
    try { closed = typeof supervisor.closedCardDetail === "function" ? supervisor.closedCardDetail(cardId) : null; } catch { closed = null; }
    return fail(404, closed?.detail ?? "Card or question is no longer open.", {
      code: "closed",
      ...(closed?.reason ? { reason: closed.reason } : {}),
      ...(closed?.replacedBy ? { replacedBy: closed.replacedBy } : {}),
      state: state()
    });
  }

  const CUSTOM_INPUT_REQUIRED_ERROR = "This decision needs your specific answer — please type it instead of sending the placeholder label.";

  function findCardForQuestion(currentState, id) {
    return (currentState?.cards ?? []).find((c) => c?.id === id || c?.questionId === id) ?? null;
  }

  function resolveAnswerActionForCard(card, op, value) {
    if (!card) return null;
    const normOp = String(op ?? "primary").toLowerCase();
    if (normOp === "primary") return card.primaryAction ?? null;
    if (normOp === "secondary") return card.secondaryAction ?? null;
    if (normOp === "answer") {
      const target = typeof value === "string" ? value.trim().toLowerCase() : "";
      const actions = [card.primaryAction, card.secondaryAction, ...(Array.isArray(card.extraActions) ? card.extraActions : [])].filter(Boolean);
      return actions.find((a) => a.op === "answer" && (
        !target
        || String(a.value ?? "").trim().toLowerCase() === target
        || String(a.label ?? "").trim().toLowerCase() === target
      )) ?? null;
    }
    return null;
  }

  function customInputPromptFor({ action = null, label = "", card = null, open = null } = {}) {
    return action?.inputPrompt
      || buildInputPromptForAction(label || action?.label || action?.value || "", {
        headline: card?.headline ?? open?.title ?? null,
        decisionQuestion: card?.decisionView?.decision?.question ?? null,
        decisionFact: card?.decisionFact ?? null,
        askContext: open?.askContext ?? open?.body ?? null
      });
  }

  function hasAdditionalUserInput(body) {
    return [body?.clarification, body?.customInput, body?.instructions]
      .some((s) => typeof s === "string" && s.trim().length > 0);
  }

  async function handleQuestion(id, readBody, requestOptions) {
    const body = await readObject(readBody);
    if (!body) return fail(400, "Send a JSON object: { answer }, { reply }, { dismiss: true } or { reopen: true }.");
    const sendOptions = { ...requestOptions, actor: chatTurnAnswerActor(body) ?? requestOptions.actor };
    // Brings back a question the supervisor's review closed, or an agent
    // question nobody answered.
    if (body.reopen === true) {
      if (typeof supervisor.reopenReviewed !== "function") return fail(503, "Reopening is not available.");
      const question = await supervisor.reopenReviewed(id);
      if (!question) return fail(409, "Only a question the review closed, or an agent question nobody answered, can be reopened.");
      return ok({ question, state: state() });
    }
    // A snoozed question (the owner's Later) is off the list but still open:
    // it can be answered or dismissed by id.
    const current = viewState();
    const open = [...(current.questions ?? []), ...(current.snoozedQuestions ?? [])].find((q) => q?.id === id);
    if (body.dismiss === true) {
      if (!open) return fail(404, "No open question with that id.");
      const question = await supervisor.dismissQuestion(id);
      if (!question) return fail(409, "Question already closed.");
      return ok({ question, state: state() });
    }
    // Explicit free-text custom answer ({ customAnswer } or { freeText }).
    if (body.customAnswer !== undefined || body.freeText !== undefined) {
      const rawCustom = body.customAnswer !== undefined ? body.customAnswer : body.freeText;
      const customText = typeof rawCustom === "string" ? rawCustom.trim() : "";
      if (!customText || customText.length > REPLY_MAX) return fail(400, "Pick one of the question's options.");
      if (!open) return fail(404, "No open question with that id.");
      if (open.kind === "suggestion" && Array.isArray(open.options) && open.options.includes("Answer question")) {
        if (typeof supervisor.answerQuestion !== "function") return fail(503, "Questions are not available.");
        const result = await supervisor.answerQuestion(id, "Answer question", {
          ...sendOptions,
          clarification: customText.slice(0, 2000)
        });
        if (!result) return fail(409, "Question already closed.");
        return ok({
          question: result.question ?? null,
          delivery: outcomeOf(result.delivery),
          ...(result.nonResolving ? { nonResolving: true, plan: result.plan } : {}),
          state: state()
        });
      }
      if (typeof supervisor.answerWithCustomText === "function") {
        const result = await supervisor.answerWithCustomText(id, customText, sendOptions);
        if (!result) return fail(409, "Question already closed.");
        return ok({
          question: result.question ?? null,
          delivery: outcomeOf(result.delivery),
          ...(result.closed ? { closed: true } : {}),
          ...(result.nonResolving ? { nonResolving: true, plan: result.plan } : {}),
          state: state()
        });
      }
      if (open.canReply === true && typeof supervisor.replyQuestion === "function") {
        const result = await supervisor.replyQuestion(id, customText, sendOptions);
        if (!result) return fail(409, "Question already closed.");
        return ok({ question: result.question ?? null, delivery: outcomeOf(result.delivery), state: state() });
      }
      return fail(503, "Custom answers are not available.");
    }
    // The owner's own words to the agent that asked (or custom free-text
    // answer when supervisor supports answerWithCustomText).
    if (body.reply !== undefined) {
      const reply = typeof body.reply === "string" ? body.reply.trim() : "";
      if (!reply || reply.length > REPLY_MAX) return fail(400, `Reply must be 1-${REPLY_MAX} characters.`);
      if (!open) return fail(404, "No open question with that id.");
      if (open.kind === "suggestion" && Array.isArray(open.options) && open.options.includes("Answer question")) {
        if (typeof supervisor.answerQuestion !== "function") return fail(503, "Questions are not available.");
        const result = await supervisor.answerQuestion(id, "Answer question", {
          ...sendOptions,
          clarification: reply.slice(0, 2000)
        });
        if (!result) return fail(409, "Question already closed.");
        return ok({
          question: result.question ?? null,
          delivery: result.delivery ?? null,
          ...(result.nonResolving ? { nonResolving: true, plan: result.plan } : {}),
          state: state()
        });
      }
      if (!supervisor.isRemote && typeof supervisor.answerWithCustomText === "function") {
        const result = await supervisor.answerWithCustomText(id, reply, sendOptions);
        if (!result) return fail(409, "Question already closed.");
        return ok({
          question: result.question ?? null,
          delivery: outcomeOf(result.delivery),
          ...(result.closed ? { closed: true } : {}),
          ...(result.nonResolving ? { nonResolving: true, plan: result.plan } : {}),
          state: state()
        });
      }
      if (open.canReply !== true) {
        return fail(409, "This question takes no typed reply. Pick an option, or answer it in its chat.");
      }
      if (typeof supervisor.replyQuestion !== "function") return fail(503, "Replies are not available.");
      const result = await supervisor.replyQuestion(id, reply, sendOptions);
      if (!result) return fail(409, "Question already closed.");
      return ok({ question: result.question ?? null, delivery: outcomeOf(result.delivery), state: state() });
    }
    const answer = typeof body.answer === "string" ? body.answer.trim() : "";
    if (!answer || answer.length > REPLY_MAX) return fail(400, "Pick one of the question's options.");
    if (!open) return fail(404, "No open question with that id.");
    const options = Array.isArray(open.options) ? open.options : [];
    const lowerAnswer = answer.toLowerCase();
    const isSessionErrorRetry = open.kind === "session-error"
      && Boolean(open.threadKey)
      && (lowerAnswer === "retry" || answer === "Retry session" || answer === "Retry the previous step and continue toward the goal.");
    const isRecoveryAction = ["limit", "session-error", "infra", "stuck", "deliver"].includes(open.kind)
      && (
        answer === "Switch model"
        || answer === "Try another provider"
        || answer === "Switch model & retry"
        || (lowerAnswer === "retry" && options.some((o) => String(o).toLowerCase() === "retry"))
      );
    const storeOpenQ = typeof supervisor?.store?.question === "function" ? supervisor.store.question(id) : null;
    const cardForQ = !open.compiledDecision?.options?.length ? findCardForQuestion(current, id) : null;
    const compiledOpts = Array.isArray(open.compiledDecision?.options) && open.compiledDecision.options.length > 0
      ? open.compiledDecision.options
      : (Array.isArray(storeOpenQ?.compiledDecision?.options) && storeOpenQ.compiledDecision.options.length > 0
          ? storeOpenQ.compiledDecision.options
          : (Array.isArray(cardForQ?.compiledDecision?.options) ? cardForQ.compiledDecision.options : []));
    const hasCompiledOption = compiledOpts.some((opt) => {
      if (!opt || typeof opt !== "object") return false;
      const lbl = String(opt.label ?? "").trim().toLowerCase();
      const val = String(opt.value ?? "").trim().toLowerCase();
      const oid = String(opt.id ?? "").trim().toLowerCase();
      return (lbl && lbl === lowerAnswer) || (val && val === lowerAnswer) || (oid && oid === lowerAnswer);
    });
    const hasExactOrCaseOption = options.includes(answer)
      || options.some((o) => String(o ?? "").trim().toLowerCase() === lowerAnswer)
      || hasCompiledOption;
    if (answer !== "dismiss" && !isSessionErrorRetry && !isRecoveryAction && !hasExactOrCaseOption) {
      if (typeof supervisor.answerWithCustomText === "function") {
        const result = await supervisor.answerWithCustomText(id, answer, sendOptions);
        if (!result) return fail(409, "Question already closed.");
        return ok({
          question: result.question ?? null,
          delivery: outcomeOf(result.delivery),
          ...(result.closed ? { closed: true } : {}),
          ...(result.nonResolving ? { nonResolving: true, plan: result.plan } : {}),
          state: state()
        });
      }
      return fail(400, "Pick one of the question's options.");
    }
    if (answer === "Answer question" && typeof body.clarification === "string" && body.clarification.length > 2000) {
      return fail(400, "Provide a clarification of 1 to 2000 characters.");
    }
    if (answer !== "dismiss" && !hasAdditionalUserInput(body)) {
      const card = findCardForQuestion(current, id);
      const matchedAction = resolveAnswerActionForCard(card, "answer", answer);
      const matchesPlaceholderOption = options.some((opt) => String(opt ?? "").trim().toLowerCase() === answer.toLowerCase())
        && isInputSeekingActionLabel(answer);
      if (matchedAction?.requiresInput === true || matchesPlaceholderOption) {
        const inputPrompt = customInputPromptFor({ action: matchedAction, label: answer, card, open });
        return fail(400, CUSTOM_INPUT_REQUIRED_ERROR, {
          ok: false,
          code: "custom_input_required",
          inputPrompt
        });
      }
    }
    if (answer === "Answer question" && (typeof body.clarification !== "string" || !body.clarification.trim() || body.clarification.length > 2000)) {
      return fail(400, "Provide a clarification of 1 to 2000 characters.");
    }
    if (open.kind === "self-fix" && answer === "Request changes" && typeof body.instructions === "string") {
      const fix = await supervisor.reviseFix(open.meta?.fixId, body.instructions);
      return fix ? ok({ question: (viewState().questions ?? []).find((q) => q.id === id) ?? null, fix, delivery: { status: "sent", detail: "Changes sent to fixer." }, state: state() }) : fail(404, "No fix with that id.");
    }
    const result = await supervisor.answerQuestion(id, answer, { ...sendOptions, ...(answer === "Answer question" ? { clarification: body.clarification } : {}) });
    if (!result) return fail(409, "Question already closed.");
    return ok({ question: result.question ?? null, delivery: outcomeOf(result.delivery),
      ...(result.nonResolving ? { nonResolving: true, plan: result.plan } : {}), state: state() });
  }

  async function handleSend(id, sendOptions) {
    const result = await supervisor.sendProposed(id, sendOptions);
    if (result) return ok({ action: result.action ?? null, delivery: result.delivery ?? null, state: state() });
    const known = (viewState().actions ?? []).some((a) => a?.id === id);
    return known ? fail(409, "Only a proposed action can be sent.") : fail(404, "No action with that id.");
  }

  // deadlineAt: when a remote caller stops waiting (ms, this clock); app
  // sends end before it. remote: the request came through the node broker.
  // actor/actorVia: server-verified initiator ("owner", "session:<id>", "agent:<id>", "client:<name>", "api-token") and optional device/surface ("node:<id>", "client:openagi-mac", "ui").
  // keepState (the fleet capability's full reply to the main, which carries
  // the whole state in its envelope and never reads this route's body):
  // GET /fleet/api/state puts its state read there, as getState() returned
  // it, and answers with STATE_IN_ENVELOPE instead of a second copy of it.
  // stateInEnvelope (any such full reply): POST scan and POST mode, whose
  // whole body is the state, answer with STATE_IN_ENVELOPE too.
  return async function fleetRoute(method, pathname, url, readBody, { deadlineAt = null, remote = false, actor = null, actorVia = null, keepState = null, stateInEnvelope = false } = {}) {
    const resolvedActor = typeof actor === "object" && actor !== null
      ? (actor.by || (remote ? "remote-node" : "api-client"))
      : (actor || (remote ? "remote-node" : "api-client"));
    const resolvedActorVia = typeof actor === "object" && actor !== null
      ? (actor.via ?? actorVia ?? null)
      : (actorVia ?? null);
    const sendOptions = { deadlineAt };
    // Who an answer given through this request is recorded as.
    const answerActor = answerActorForInitiator(resolvedActor, resolvedActorVia);
    if (!pathname.startsWith(PREFIX)) return null;
    const parts = pathname.slice(PREFIX.length).split("/");
    try {
      if (parts.length === 1 && parts[0] === "activity-summary") {
        if (method !== "GET") return fail(405, "Use GET.");
        const days = url?.searchParams?.get("days") ?? "7";
        const group = url?.searchParams?.get("group") ?? (days === "30" ? "week" : "day");
        const project = (url?.searchParams?.get("project") ?? "").trim().toLowerCase();
        if (!["7", "30"].includes(days) || !["day", "week"].includes(group) || project.length > 80) {
          return fail(400, "Use 7 or 30 days, day or week, and a project of at most 80 characters.");
        }
        const now = resolveNow();
        return ok(summarizeSupervisorActivity({
          receipts: pendingActions?.activityReceipts?.() ?? null,
          evidence: supervisor?.activityEvidence?.(now) ?? {},
          days: Number(days), group, project, now
        }));
      }
      if (parts.length === 1 && parts[0] === "analytics") {
        if (method !== "GET") return fail(405, "Use GET.");
        const param = (name) => (url?.searchParams?.get(name) ?? "").trim();
        const days = Number(param("days") || 7);
        const project = param("project").toLowerCase();
        const repo = param("repo").toLowerCase();
        const offset = Number(param("offset") || 0);
        const items = param("view") === "items"
          ? { type: param("type") || "sessions", outcome: param("outcome"), bucket: param("bucket"), by: param("by"), offset } : null;
        if (!ANALYTICS_DAYS.includes(days) || project.length > 80 || repo.length > 140
          || (items && (!ANALYTICS_ITEM_TYPES.includes(items.type) || !Number.isInteger(offset) || offset < 0
            || items.outcome.length > 40 || items.by.length > 20 || (items.bucket && !/^\d{4}-\d{2}-\d{2}$/.test(items.bucket))))) {
          return fail(400, "Use 7, 30 or 90 days, a project of at most 80 characters, and a listed record type.");
        }
        if (typeof supervisor?.analytics !== "function") return fail(503, "Analytics is not available on this server.");
        let report;
        try { report = await supervisor.analytics({ days, project, repo, items }); } catch (error) {
          if (!supervisor.isRemote) throw error;
          return fail(503, "The fleet computer could not provide analytics. Check its connection, and that it runs this version of OpenAGI.");
        }
        if (items) return ok(report);
        const now = resolveNow();
        return ok({ ...report, ...localAnalytics({
          receipts: pendingActions?.activityReceipts?.() ?? null,
          budgetDays: resolveRuntime()?.budget?.state?.days ?? null,
          evidence: supervisor.activityEvidence?.(now) ?? {}, days, project, repo, now
        }) });
      }
      if (parts.length === 1 && parts[0] === "load-balancer") {
        if (method !== "GET") return fail(405, "Use GET.");
        const refreshParam = String(url?.searchParams?.get("refresh") ?? "").toLowerCase();
        const forceRefresh = refreshParam === "1" || refreshParam === "true";
        if (typeof supervisor?.loadBalancer === "function") {
          try {
            const remoteLb = await supervisor.loadBalancer({ forceRefresh });
            if (Array.isArray(remoteLb?.providers) || Array.isArray(remoteLb?.accounts)) return ok(remoteLb);
          } catch { /* Local accounts cannot establish the remote host's availability. */ }
          return fail(503, "The fleet computer could not provide its load balancer status. Check its connection and refresh.");
        }
        return ok(await collectLoadBalancerStatus({
          env: supervisor?.deps?.env ?? process.env,
          ...(supervisor?.deps?.homeDir ? { homeDir: supervisor.deps.homeDir } : {}),
          fetchImpl: supervisor?.deps?.fetchImpl ?? globalThis.fetch,
          preferences: supervisor?.store?.preferences?.() ?? null,
          ...(typeof supervisor?.deps?.listProcesses === "function" ? { listProcesses: supervisor.deps.listProcesses } : {}),
          // Account/model health is the live contract for this route. Top
          // consumer attribution scans large session files and may continue
          // in the background, but it must never make the health/catalog read
          // look like a dead load balancer.
          topConsumersBudgetMs: 1000,
          ...(typeof nowFn === "function" || typeof supervisor?.now === "function" ? { now: resolveNow() } : {}),
          forceRefresh
        }));
      }
      if (parts.length === 2 && parts[0] === "hooks" && parts[1] === "turn-settled") {
        if (method !== "POST") return fail(405, "Use POST.");
        const body = (await readObject(readBody)) ?? {};
        if (typeof supervisor?.onCodingTurnSettled === "function") {
          return ok(await supervisor.onCodingTurnSettled(body));
        }
        return ok({ ok: true, handled: false });
      }
      if (!supervisor) return fail(503, "Fleet supervisor is not available.");
      if (parts.length === 1 && parts[0] === "diagnose") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.diagnose !== "function") return fail(503, "Diagnose is not available.");
        const window = url?.searchParams?.get("window") ?? "24h";
        const area = url?.searchParams?.get("area") ?? null;
        if (!["24h", "7d"].includes(window) || (area && !FIX_AREAS.includes(area))) return fail(400, "Bad diagnose window or area.");
        return ok(await supervisor.diagnose({ window, area }));
      }
      if (parts.length === 1 && parts[0] === "walkthrough") {
        if (!walkthrough) return fail(503, "Supervisor walkthrough is not available.");
        if (method === "GET") return ok(walkthrough.read(viewState()));
        if (method !== "POST") return fail(405, "Use GET or POST.");
        const body = (await readObject(readBody)) ?? {};
        const operation = typeof body.operation === "string" ? body.operation : body.op;
        const expectedId = body.expectedId;
        try { return ok(walkthrough.mutate(operation, expectedId, viewState())); }
        catch (error) {
          if (error instanceof WalkthroughError) return fail(error.status, error.message);
          throw error;
        }
      }
      if (parts[0] === "decisions") {
        if (parts.length === 3 && parts[2] === "recompile") {
          if (method !== "POST") return fail(405, "Use POST.");
          if (!ID_PATTERN.test(parts[1])) return fail(400, "Bad question id.");
          if (typeof supervisor.compileDecisionById !== "function") {
            return fail(503, "Decision compiler is not available.");
          }
          const body = (await readObject(readBody)) ?? {};
          const result = await supervisor.compileDecisionById(parts[1], {
            force: true,
            forceGithubRefresh: body.forceGithubRefresh === true,
            deepWorkspaceMediaScan: body.deepWorkspaceMediaScan === true
          });
          if (!result || result.notFound) return fail(404, "Question not found.");
          return ok({
            ok: true,
            questionId: parts[1],
            compiledDecision: result.compiled ?? null,
            action: result.action ?? null,
            state: state()
          });
        }
        if (parts.length === 2 && parts[1] === "backfill") {
          if (method !== "POST") return fail(405, "Use POST.");
          if (typeof supervisor.backfillCompiledDecisions !== "function") {
            return fail(503, "Decision backfill is not available.");
          }
          if (backfillInFlight) {
            return fail(409, "Decision backfill is already running.", {
              code: "backfill_in_progress",
              jobId: backfillCurrentJobId
            });
          }
          const body = (await readObject(readBody)) ?? {};
          const ids = Array.isArray(body.ids)
            ? body.ids.map((v) => String(v ?? "").trim()).filter(Boolean)
            : null;
          const dryRun = body.dryRun === true;
          const executeAutoHandle = body.executeAutoHandle !== false;
          const force = body.force === true;
          const concurrencyRaw = Number(body.concurrency);
          const concurrency = Number.isFinite(concurrencyRaw) && concurrencyRaw > 0
            ? Math.min(8, Math.floor(concurrencyRaw))
            : null;
          const isAsync = url?.searchParams?.get("async") === "true"
            || url?.searchParams?.get("async") === "1"
            || body.async === true;
          const jobId = `bf_${randomBytes(6).toString("hex")}`;
          const job = {
            jobId,
            status: "running",
            startedAt: new Date(resolveNow()).toISOString(),
            completedAt: null,
            progress: { total: 0, processed: 0 },
            report: null
          };
          backfillJobs.set(jobId, job);
          while (backfillJobs.size > 20) {
            const oldestKey = backfillJobs.keys().next().value;
            if (!oldestKey) break;
            backfillJobs.delete(oldestKey);
          }
          backfillCurrentJobId = jobId;
          const runBackfill = Promise.resolve()
            .then(() => supervisor.backfillCompiledDecisions({
              force,
              ids,
              dryRun,
              executeAutoHandle,
              concurrency,
              onProgress: (progress) => {
                if (progress && typeof progress === "object") job.progress = { ...progress };
              }
            }))
            .then((report) => {
              if (!dryRun) supervisor.store?.save?.();
              job.status = "completed";
              job.completedAt = new Date(resolveNow()).toISOString();
              job.report = report ?? null;
              if (report && Number.isFinite(report.totalOpen)) {
                job.progress = { total: report.totalOpen, processed: report.totalOpen };
              }
              return report;
            })
            .catch((err) => {
              job.status = "failed";
              job.completedAt = new Date(resolveNow()).toISOString();
              job.error = clampText(redactSecrets(String(err?.message ?? err ?? "Backfill failed")), 240);
              throw err;
            })
            .finally(() => {
              if (backfillCurrentJobId === jobId) {
                backfillInFlight = null;
                backfillCurrentJobId = null;
              }
            });
          backfillInFlight = runBackfill;
          if (isAsync) {
            runBackfill.catch(() => {});
            return {
              status: 202,
              body: {
                jobId,
                status: "running",
                startedAt: job.startedAt
              }
            };
          }
          const report = await runBackfill;
          return ok({ ok: true, jobId, report, state: state() });
        }
        if (parts.length === 3 && parts[1] === "backfill") {
          if (method !== "GET") return fail(405, "Use GET.");
          if (!ID_PATTERN.test(parts[2])) return fail(400, "Bad backfill job id.");
          const job = backfillJobs.get(parts[2]);
          if (!job) return fail(404, "Backfill job not found.");
          return ok({ ...job });
        }
      }
      if (parts[0] === "suggestions" && (parts.length === 1 || parts.length === 2)) {
        if (typeof supervisor.suggestions !== "function") return fail(503, "Suggestions are not available.");
        if (parts.length === 1) return method === "GET" ? ok({ suggestions: await supervisor.suggestions() }) : fail(405, "Use GET.");
        if (!ID_PATTERN.test(parts[1])) return fail(400, "Bad suggestion id.");
        if (method === "GET") {
          const suggestion = (await supervisor.suggestions()).find((s) => s.id === parts[1]);
          return suggestion ? ok({ suggestion }) : fail(404, "No suggestion with that id.");
        }
        if (method !== "POST") return fail(405, "Use POST.");
        const body = await readObject(readBody);
        try {
          const result = await supervisor.respondSuggestion(parts[1], body?.choice, {
            ...(typeof body?.fixId === "string" ? { fixId: body.fixId } : {}), clarification: body?.clarification, actor: answerActor });
          return result ? ok(result) : fail(404, "No suggestion with that id.");
        } catch { return fail(409, "Suggestion could not be applied. Check its choice, self-fix mode, locks and daily cap."); }
      }
      if (parts.length === 1 && parts[0] === "search") {
        if (method !== "GET") return fail(405, "Use GET.");
        const query = url?.searchParams?.get("query") ?? url?.searchParams?.get("q") ?? "";
        const limit = Number(url?.searchParams?.get("limit") ?? 20);
        const deep = ["1", "true", "yes"].includes(String(url?.searchParams?.get("deep") ?? "").toLowerCase());
        const includeArchived = url?.searchParams?.get("includeArchived") !== "false";
        const includeScores = ["1", "true", "yes"].includes(String(url?.searchParams?.get("includeScores") ?? "").toLowerCase());
        if (!query.trim() || query.length > 300 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
          return fail(400, "Pass a query of 1-300 characters and a limit of 1-50.");
        }
        if (typeof supervisor.searchThreads !== "function") {
          return fail(503, "Update OpenAGI on the fleet computer to search conversations.");
        }
        return ok(await supervisor.searchThreads({ query, limit, deep, includeArchived, includeScores }));
      }
      if (parts.length === 2 && parts[0] === "search" && parts[1] === "index") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.getSearchIndexStats !== "function") {
          return fail(503, "Session search index is not available.");
        }
        return ok(await supervisor.getSearchIndexStats());
      }
      if (parts.length === 2 && parts[0] === "search" && parts[1] === "reindex") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.reindexSearchIndex !== "function") {
          return fail(503, "Session search index is not available.");
        }
        return ok(await supervisor.reindexSearchIndex({ includeLocalTranscripts: true, force: true }));
      }
      if (parts.length === 1 && parts[0] === "workspaces") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.listWorkspaces !== "function") {
          return fail(503, "Workspace inventory is not available.");
        }
        const query = url?.searchParams?.get("query") ?? url?.searchParams?.get("q") ?? "";
        const includeArchived = url?.searchParams?.get("includeArchived") === "true";
        const limit = Number(url?.searchParams?.get("limit") ?? 30);
        if (query.length > 200 || !Number.isInteger(limit) || limit < 1 || limit > 60) {
          return fail(400, "Pass a query up to 200 characters and a limit of 1-60.");
        }
        return ok(await supervisor.listWorkspaces({ query, includeArchived, limit }));
      }
      if (parts.length === 1 && parts[0] === "hierarchy") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.getHierarchy !== "function") {
          return fail(503, "Project/theme hierarchy is not available.");
        }
        const project = url?.searchParams?.get("project") ?? "";
        const includeArchived = url?.searchParams?.get("includeArchived") === "true";
        const refresh = url?.searchParams?.get("refresh") === "true";
        const limit = Number(url?.searchParams?.get("limit") ?? 40);
        if (project.length > 160 || !Number.isInteger(limit) || limit < 1 || limit > 60) {
          return fail(400, "Pass project up to 160 characters and limit of 1-60.");
        }
        return ok(await supervisor.getHierarchy({ project: project.trim() || null, includeArchived, refresh, limit }));
      }
      if (parts.length === 1 && parts[0] === "portfolio") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.getPortfolio !== "function") {
          return fail(503, "Canonical portfolio view is not available.");
        }
        const project = url?.searchParams?.get("project") ?? "";
        const limit = Number(url?.searchParams?.get("limit") ?? 60);
        if (project.length > 160 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
          return fail(400, "Pass project up to 160 characters and limit of 1-100.");
        }
        return ok(await supervisor.getPortfolio({ project: project.trim() || null, limit }));
      }
      if (parts.length === 1 && parts[0] === "morning-brief") {
        if (method !== "GET") return fail(405, "Use GET.");
        const store = resolveRuntime()?.agentHost?.store;
        if (!store?.getSession) return fail(503, "Supervisor history is unavailable.");
        const sessionId = "devices:supervisor:main";
        const session = store.getSession(sessionId);
        const older = store.archivedMessages?.(sessionId) ?? [];
        return ok({ brief: latestMorningBrief([...older, ...session.messages]) });
      }
      if (parts.length === 1 && parts[0] === "brief-schedule") {
        const cronScheduler = resolveCron();
        if (!cronScheduler) {
          return fail(503, "Brief schedule is not available.");
        }
        if (method === "GET") {
          const timezone = url?.searchParams?.get("timezone") ?? undefined;
          return ok({ ok: true, ...getBriefScheduleConfig(cronScheduler, { timezone }) });
        }
        if (method === "PUT") {
          const body = await readObject(readBody);
          if (!body) {
            return fail(400, "Send a JSON object: { enabled?, slots? }.");
          }
          try {
            const ownerName = supervisor?.config?.ownerName ?? resolveRuntime()?.config?.ownerName ?? null;
            const config = upsertBriefScheduleConfig(cronScheduler, body, { timezone: body.timezone, ownerName });
            return ok({ ok: true, ...config });
          } catch (err) {
            return fail(400, String(err?.message ?? "Invalid brief schedule.").slice(0, 220));
          }
        }
        return fail(405, "Use GET or PUT.");
      }
      if (parts.length === 2 && parts[0] === "brief-schedule" && parts[1] === "run") {
        if (method !== "POST") return fail(405, "Use POST.");
        const cronScheduler = resolveCron();
        if (!cronScheduler) {
          return fail(503, "Brief schedule is not available.");
        }
        const body = (await readObject(readBody)) ?? {};
        const slotId = typeof body.slotId === "string" && body.slotId.trim() ? body.slotId.trim() : "morning";
        try {
          const ownerName = supervisor?.config?.ownerName ?? resolveRuntime()?.config?.ownerName ?? null;
          const res = triggerBriefNow(cronScheduler, resolveRuntime(), { slotId, ownerName });
          return ok({
            ok: true,
            queued: res.queued !== false,
            jobId: res.jobId,
            slotId: res.slotId,
            ...(res.runId ? { runId: res.runId } : {})
          });
        } catch (err) {
          return fail(400, String(err?.message ?? "Could not trigger brief run.").slice(0, 220));
        }
      }
      if (parts.length === 1 && parts[0] === "bootstrap") {
        if (method !== "POST") return fail(405, "Use POST.");
        const body = (await readObject(readBody)) ?? {};
        const roots = Array.isArray(body.roots)
          ? body.roots.filter((r) => typeof r === "string" && r.trim()).slice(0, 20)
          : null;
        const autoPinMax = body.autoPinMax !== undefined && Number.isInteger(Number(body.autoPinMax))
          ? Math.max(0, Math.min(40, Number(body.autoPinMax)))
          : 12;
        const result = await runDayOneBootstrap({
          runtime: resolveRuntime(),
          supervisor,
          cron: resolveCron(),
          ...(typeof body.homeDir === "string" && body.homeDir.trim() ? { homeDir: body.homeDir.trim() } : {}),
          ...(roots ? { roots } : {}),
          enableFleet: body.enableFleet !== false,
          enableBriefSchedule: body.enableBriefSchedule !== false,
          enableLocalDirectRunner: body.enableLocalDirectRunner !== false,
          importHarnesses: body.importHarnesses !== false,
          autoPinMax
        });
        return ok(result);
      }
      if (parts[0] === "requests" && (parts.length === 1 || (parts.length === 3 && parts[2] === "status"))) {
        const clock = resolveNow;
        if (parts.length === 1) {
          if (method !== "GET") return fail(405, "Use GET.");
          const limit = Number(url?.searchParams?.get("limit") ?? 250);
          const windowDays = Number(url?.searchParams?.get("windowDays") ?? 14);
          const status = (url?.searchParams?.get("status") ?? "").trim();
          const project = (url?.searchParams?.get("project") ?? "").trim();
          if (!Number.isInteger(limit) || limit < 1 || limit > 400) {
            return fail(400, "Pass a limit of 1-400.");
          }
          if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 90) {
            return fail(400, "Pass windowDays of 1-90.");
          }
          if (status.length > 40) {
            return fail(400, "Pass status up to 40 characters.");
          }
          if (project.length > 120) {
            return fail(400, "Pass project up to 120 characters.");
          }
          // The hosted main already reconciles transcript intake in the
          // background. Keep this dashboard read bounded by using the
          // persisted ledger instead of synchronously walking every coding
          // transcript on each refresh. Lightweight route tests and worker
          // routes retain the canonical full-intake path below.
          const rawWindowDays = url.searchParams.get("windowDays");
          const hasExplicitWindow = rawWindowDays !== null && rawWindowDays !== "";
          const fastParam = url.searchParams.get("fast") === "1" || url.searchParams.get("fast") === "true";
          if ((runtime || fastParam) && typeof supervisor.getRequestsFast === "function") {
            return ok(await supervisor.getRequestsFast({
              limit,
              status: status || null,
              project: project || null,
              windowDays,
              ...(hasExplicitWindow ? { filterByWindow: true } : {})
            }));
          }
          if (typeof getSupervisorChatMessages === "function" || typeof supervisor.getRequests !== "function") {
            // Prefer the Supervisor's canonical intake, which combines the
            // main conversation with owner turns from every OpenAGI/Paseo
            // coding chat. The injected main-chat reader is only the legacy
            // fallback used by lightweight workers and tests.
            let messages = typeof supervisor.getSupervisorChatMessages === "function"
              ? (supervisor.getSupervisorChatMessages() ?? [])
              : [];
            if (!messages.length && typeof getSupervisorChatMessages === "function") {
              messages = getSupervisorChatMessages() ?? [];
            }
            const rawState = supervisor.getState();
            const organization = rawState?.organization
              ?? (typeof supervisor.getOrganization === "function" ? supervisor.getOrganization() : null)
              ?? (typeof supervisor.store?.organization === "function" ? supervisor.store.organization() : null);
            const storeTerminalPrs = typeof supervisor.store?.terminalPrs === "function"
              ? supervisor.store.terminalPrs()
              : null;
            const mergedTerminalPrs = (storeTerminalPrs || rawState?.terminalPrs)
              ? { ...(storeTerminalPrs ?? {}), ...(rawState?.terminalPrs ?? {}) }
              : undefined;
            const currentState = {
              ...(rawState ?? {}),
              ...(organization ? { organization } : {}),
              ...(mergedTerminalPrs ? { terminalPrs: mergedTerminalPrs } : {})
            };
            let portfolio, activeWork;
            try {
              [portfolio, activeWork] = await Promise.all([
                Promise.resolve().then(() => supervisor.getPortfolio?.({ limit: 100 })).catch(() => null),
                requestInventory(supervisor)
              ]);
            } catch {
              return fail(503, "Active work could not be verified. Refresh Requests to try again.");
            }
            if (!portfolio) {
              portfolio = buildCanonicalPortfolio({
                snapshot: currentState?.snapshot ?? null,
                openQuestions: currentState?.questions ?? [],
                organization: currentState?.organization ?? null,
                terminalPrs: currentState?.terminalPrs ?? null,
                now: clock()
              });
            }
            const ledger = requestsLedger.reconcile({
              ...supervisor.requestDirectiveOptions?.(),
              messages,
              state: currentState,
              portfolio,
              activeWork,
              followThroughWatches: supervisor.store?.state?.followThroughWatches ?? [],
              limit,
              statusFilter: status || null,
              projectFilter: project || null,
              windowDays,
              filterByWindow: hasExplicitWindow,
              now: clock()
            });
            return ok(ledger);
          }
          return ok(await supervisor.getRequests({ limit, status: status || null, ...(project ? { project } : {}), windowDays, ...(hasExplicitWindow ? { filterByWindow: true } : {}) }));
        }
        if (parts.length === 3 && parts[2] === "status") {
          if (method !== "POST") return fail(405, "Use POST.");
          const reqId = parts[1];
          if (!ID_PATTERN.test(reqId)) return fail(400, "Bad request id.");
          const body = await readObject(readBody);
          const rawStatus = typeof body?.status === "string" ? body.status.trim().toLowerCase() : "";
          const normStatus = rawStatus === "reopened" ? "reopen" : rawStatus;
          if (!normStatus || !REQUEST_STATUS_VALUES.includes(normStatus)) {
            return fail(400, `Pass { status } as one of: ${REQUEST_STATUS_VALUES.join(", ")}.`);
          }
          const note = typeof body?.note === "string" ? body.note.trim() : null;
          if (note && note.length > 200) return fail(400, "note must be up to 200 characters.");
          if (typeof getSupervisorChatMessages === "function" || typeof supervisor.updateRequestStatus !== "function") {
            const override = requestsLedger.setStatus(reqId, {
              status: normStatus,
              note,
              updatedBy: resolvedActor,
              now: clock()
            });
            try { supervisor?.emitFleet?.("requests-updated"); } catch { /* best-effort */ }
            return ok({ ok: true, id: reqId, override });
          }
          return ok(await supervisor.updateRequestStatus(reqId, {
            status: normStatus,
            note,
            updatedBy: resolvedActor
          }));
        }
      }
      // Catch-up on open (phone and Watch): verified outcomes, what the
      // Supervisor did, and decisions new or changed since the owner last
      // looked. `seen` records that look, for every device.
      if (parts.length === 1 && parts[0] === "catch-up") {
        if (method !== "GET") return fail(405, "Use GET.");
        // null: not read (no Active Work here, or the fleet computer is out
        // of reach). The catch-up then keeps its outcome cursor.
        // Read from the outcome cursor, oldest first: a window that comes
        // back full is not the end, so the cursor stops at its last shown.
        let activeWork = null;
        let outcomesComplete = true;
        const seen = catchUpCursor.read();
        // The supervisor's own clock (tests pin it), else the wall clock.
        const clock = resolveNow;
        const outcomesReadAt = clock();
        if (typeof supervisor.getActiveWork === "function") {
          try {
            const { verifiedSince, verifiedAfterId } = catchUpOutcomesFrom(seen, outcomesReadAt);
            const items = (await supervisor.getActiveWork({
              limit: CATCH_UP_OUTCOME_WINDOW, includeDone: true, verifiedOnly: true, verifiedSince,
              ...(verifiedAfterId ? { verifiedAfterId } : {})
            }))?.items;
            activeWork = Array.isArray(items) ? items : null;
            outcomesComplete = !activeWork || activeWork.length < CATCH_UP_OUTCOME_WINDOW;
          } catch { activeWork = null; }
        }
        // What the Supervisor did, from its whole kept history past the
        // action cursor (the state lists only the latest 50 records, which
        // its bookkeeping can fill). Null when not available: the state's.
        // A failed read (the fleet computer out of reach) keeps the action
        // cursor and shows none this time, like outcomes.
        let actions = null;
        let actionsComplete = true;
        let actionsUnavailable = false;
        const actionsReadAt = clock();
        if (typeof supervisor.catchUpActions === "function") {
          try {
            const read = await supervisor.catchUpActions({ after: catchUpActionsFrom(seen, actionsReadAt), limit: CATCH_UP_ACTION_WINDOW });
            if (Array.isArray(read?.actions)) {
              actions = read.actions;
              actionsComplete = read.full !== true;
            } else {
              actionsUnavailable = true;
            }
          } catch { actionsUnavailable = true; }
        }
        return ok(buildCatchUp({
          state: supervisor.getState(), activeWork, outcomesComplete, outcomesReadAt, seen, now: clock(),
          ...(actions ? { actions, actionsComplete, actionsReadAt } : {}),
          ...(actionsUnavailable ? { actionsUnavailable: true } : {})
        }));
      }
      if (parts.length === 2 && parts[0] === "catch-up" && parts[1] === "actions") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.catchUpActions !== "function") return fail(503, "Catch-up actions are not available.");
        const after = url?.searchParams?.get("after") ?? "";
        const limit = Number(url?.searchParams?.get("limit") ?? 50);
        if (after.length > 260 || !Number.isInteger(limit) || limit < 1 || limit > 200) return fail(400, "Pass after up to 260 characters and a limit of 1-200.");
        return ok({ ...(await supervisor.catchUpActions({ after: after || null, limit })), state: state() });
      }
      if (parts.length === 2 && parts[0] === "catch-up" && parts[1] === "seen") {
        if (method !== "POST") return fail(405, "Use POST.");
        const body = await readObject(readBody);
        if (!body || typeof body.at !== "string") return fail(400, "Send the catch-up's seenToken: { at, revisions }.");
        try { return ok({ seen: catchUpCursor.markSeen(body) }); }
        catch (error) { return fail(error?.status ?? 400, String(error?.message ?? "Could not record that.").slice(0, 200)); }
      }
      if (parts.length === 1 && parts[0] === "ask-supervisor") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.getActiveWork !== "function") return fail(503, "Supervisor Work is not available.");
        const project = url?.searchParams?.get("project") ?? "";
        const limit = Number(url?.searchParams?.get("limit") ?? 50);
        if (project.length > 160 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
          return fail(400, "Pass project up to 160 characters and a limit of 1-100.");
        }
        const work = await supervisor.getActiveWork({ project: project.trim() || null, limit });
        return ok({
          project: project.trim() || null,
          work,
          state: state(),
          ask: {
            prompt: project.trim()
              ? `Ask Supervisor about ${project.trim()} work, blockers, owners, and next checks.`
              : "Ask Supervisor about tracked work, blockers, owners, and next checks.",
            source: "active-work",
            unknownEtaIsExplicit: true
          }
        });
      }
      if (parts[0] === "active-work" && (parts.length === 1 || (parts.length === 2 && parts[1] === "scan") || (parts.length === 3 && (parts[2] === "act" || parts[2] === "verify")))) {
        if (parts.length === 1 && method === "GET") {
          if (typeof supervisor.getActiveWork !== "function") {
            return fail(503, "Active Work tracking is not available.");
          }
          const project = url?.searchParams?.get("project") ?? "";
          const theme = url?.searchParams?.get("theme") ?? "";
          const includeSnoozed = ["true", "1"].includes(url?.searchParams?.get("includeSnoozed") ?? "");
          const includeDone = ["true", "1"].includes(url?.searchParams?.get("includeDone") ?? "");
          const verifiedOnly = ["true", "1"].includes(url?.searchParams?.get("verifiedOnly") ?? "");
          const verifiedSince = url?.searchParams?.get("verifiedSince") ?? "";
          const verifiedAfterId = String(url?.searchParams?.get("verifiedAfterId") ?? "").slice(0, 200);
          const rawOffset = Number(url?.searchParams?.get("offset") ?? 0);
          const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
          const limit = Number(url?.searchParams?.get("limit") ?? 50);
          if (project.length > 160 || theme.length > 120 || !Number.isInteger(limit) || limit < 1 || limit > 200) {
            return fail(400, "Pass project up to 160 chars, theme up to 120 chars, and limit of 1-200.");
          }
          return ok(await supervisor.getActiveWork({
            project: project.trim() || null,
            theme: theme.trim() || null,
            includeSnoozed,
            includeDone,
            ...(verifiedOnly ? { verifiedOnly } : {}),
            ...(verifiedOnly && Number.isFinite(Date.parse(verifiedSince)) ? { verifiedSince, ...(verifiedAfterId ? { verifiedAfterId } : {}) } : {}),
            offset,
            limit
          }));
        }
        if (parts.length === 1 && method === "POST") {
          if (typeof supervisor.trackWork !== "function") {
            return fail(503, "Active Work tracking is not available.");
          }
          const body = await readObject(readBody);
          if (!body) return fail(400, "Send a JSON object describing the outcome, project, or customer to track.");
          try {
            const tracked = await supervisor.trackWork(body);
            // The broker attaches current state and Active Work once. Repeating
            // them in the receipt can exceed the wire limit after a saved write.
            if (remote) return ok(tracked);
            const activeWork = typeof supervisor.getActiveWork === "function" ? await supervisor.getActiveWork() : null;
            return ok({ ...tracked, activeWork, state: state() });
          } catch (err) {
            return safeActiveWorkError(err, "Could not track Active Work.");
          }
        }
        if (parts.length === 2 && parts[1] === "scan") {
          if (method !== "POST") return fail(405, "Use POST.");
          if (typeof supervisor.scanActiveWork !== "function") {
            return fail(503, "Active Work inventory scan is not available.");
          }
          const body = (await readObject(readBody)) ?? {};
          try {
            const pass = await supervisor.scanActiveWork({
              ...(body.pageSize !== undefined ? { pageSize: Number(body.pageSize) } : {}),
              ...(body.maxRepoChecks !== undefined ? { maxRepoChecks: Number(body.maxRepoChecks) } : {}),
              ...(body.maxDecisionItems !== undefined ? { maxDecisionItems: Number(body.maxDecisionItems) } : {}),
              ...(body.maxPromptsPerPass !== undefined ? { maxPromptsPerPass: Number(body.maxPromptsPerPass) } : {}),
              resetCursor: body.resetCursor === true
            });
            const activeWork = typeof supervisor.getActiveWork === "function" ? await supervisor.getActiveWork() : null;
            return ok(remote ? { pass } : { pass, activeWork, state: state() });
          } catch (err) {
            return safeActiveWorkError(err, "Active Work inventory scan failed.");
          }
        }
        if (parts.length === 3 && parts[2] === "verify") {
          if (method !== "POST") return fail(405, "Use POST.");
          if (!ID_PATTERN.test(parts[1])) return fail(400, "Bad Active Work id.");
          if (typeof supervisor.verifyGoalProgress !== "function") {
            return fail(503, "Goal verification is not available.");
          }
          const body = await readObject(readBody);
          if (!body) return fail(400, "Send a JSON object with { evidenceSummary, cursor }.");
          try {
            const result = await supervisor.verifyGoalProgress({
              id: parts[1],
              evidenceSummary: typeof body.evidenceSummary === "string" ? body.evidenceSummary : "",
              cursor: body.cursor && typeof body.cursor === "object" && !Array.isArray(body.cursor) ? body.cursor : null,
              ownerConfirmedDone: body.ownerConfirmedDone === true
            });
            const activeWork = typeof supervisor.getActiveWork === "function" ? await supervisor.getActiveWork() : null;
            return ok(remote ? { result } : { result, activeWork, state: state() });
          } catch (err) {
            return safeActiveWorkError(err, "Could not verify goal progress.");
          }
        }
        if (parts.length === 3 && parts[2] === "act") {
          if (method !== "POST") return fail(405, "Use POST.");
          if (!ID_PATTERN.test(parts[1])) return fail(400, "Bad Active Work id.");
          if (typeof supervisor.actActiveWork !== "function") {
            return fail(503, "Active Work actions are not available.");
          }
          const body = await readObject(readBody);
          if (!body || typeof body.op !== "string" || !body.op.trim()) {
            return fail(400, "Send a JSON object with { op }.");
          }
          try {
            const result = await supervisor.actActiveWork(parts[1], body, sendOptions);
            if (!result) return fail(404, "No Active Work item or proposal with that id.");
            if (remote) return ok({ result });
            const activeWork = typeof supervisor.getActiveWork === "function" ? await supervisor.getActiveWork() : null;
            return ok({ result, activeWork, state: state() });
          } catch (err) {
            return safeActiveWorkError(err, "Could not execute Active Work action.");
          }
        }
        return fail(405, "Method not allowed.");
      }
      if (parts.length === 1 && parts[0] === "goals") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.getGoalContracts !== "function") {
          return fail(503, "Goal contracts are not available.");
        }
        const statusParam = (url?.searchParams?.get("status") ?? "").trim() || null;
        const limit = Number(url?.searchParams?.get("limit") ?? 100);
        if (
          (statusParam && !["active", "awaiting_owner_gate", "blocked_on_owner", "verified_done"].includes(statusParam))
          || !Number.isInteger(limit) || limit < 1 || limit > 300
        ) {
          return fail(400, "Pass a valid status and limit between 1 and 300.");
        }
        return ok(supervisor.getGoalContracts({ status: statusParam, limit }));
      }
      if (parts.length === 1 && parts[0] === "precedents") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (!supervisor.precedentMemory || typeof supervisor.precedentMemory.list !== "function") {
          return fail(503, "Precedent memory is not available.");
        }
        const limit = Math.min(500, Math.max(1, Number(url?.searchParams?.get("limit") ?? 200) || 200));
        return ok({ precedents: supervisor.precedentMemory.list({ limit }) });
      }
      if (parts[0] === "precedents" && parts.length === 2 && parts[1] === "habits") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (!supervisor.historyMiner || typeof supervisor.historyMiner.listHabits !== "function") {
          return fail(503, "History precedent miner is not available.");
        }
        return ok({
          habits: supervisor.historyMiner.listHabits(),
          minedAt: supervisor.historyMiner.cache?.minedAt ?? null
        });
      }
      if (parts[0] === "precedents" && parts.length === 2 && parts[1] === "mine") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.minePrecedentHistory !== "function") {
          return fail(503, "History precedent miner is not available.");
        }
        const body = (await readObject(readBody)) ?? {};
        const maxFiles = body.maxFiles !== undefined ? Number(body.maxFiles) : 300;
        const minSessions = body.minSessions !== undefined ? Number(body.minSessions) : 2;
        if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 1000 || !Number.isInteger(minSessions) || minSessions < 1 || minSessions > 20) {
          return fail(400, "Pass integer maxFiles (1-1000) and minSessions (1-20).");
        }
        const result = supervisor.minePrecedentHistory({ force: true, maxFiles, minSessions });
        const allPrecedents = typeof supervisor.precedentMemory?.list === "function"
          ? supervisor.precedentMemory.list({ limit: 500 })
          : [];
        const manualLearnedCount = allPrecedents.filter((p) => p?.source === "manual_message_learner").length;
        const habits = Array.isArray(result?.habits)
          ? result.habits
          : (typeof supervisor.historyMiner?.listHabits === "function" ? supervisor.historyMiner.listHabits() : []);
        return ok({
          ok: true,
          habits,
          manualLearnedCount,
          totalPrecedents: allPrecedents.length,
          result,
          state: state()
        });
      }
      if (parts[0] === "projects" && (parts.length === 1 || parts.length === 2)) {
        if (parts.length === 1 && method === "GET") {
          if (typeof supervisor.getOrganization !== "function") {
            return fail(503, "Project organization is not available.");
          }
          return ok({ organization: await supervisor.getOrganization() });
        }
        if (parts.length === 1 && method === "POST") {
          if (typeof supervisor.upsertProject !== "function") {
            return fail(503, "Project organization is not available.");
          }
          const body = await readObject(readBody);
          if (Array.isArray(body?.projects)) {
            if (body.projects.length === 0 || body.projects.length > 30) {
              return fail(400, "projects must contain 1-30 entries.");
            }
            const normalizedItems = [];
            for (const item of body.projects) {
              const itemName = typeof item?.name === "string" ? item.name.trim() : (typeof item?.project === "string" ? item.project.trim() : "");
              const itemTheme = typeof item?.theme === "string" ? item.theme.trim() : null;
              const itemAlias = typeof item?.alias === "string" ? item.alias.trim() : null;
              const itemPinned = typeof item?.pinned === "boolean" ? item.pinned : undefined;
              const itemApprovedDone = typeof item?.approvedDone === "boolean" ? item.approvedDone : undefined;
              const itemPriority = typeof item?.priority === "string" ? item.priority.trim() : undefined;
              const itemDeadlineAt = item?.deadlineAt !== undefined ? item.deadlineAt : (item?.deadline !== undefined ? item.deadline : undefined);
              const itemGoal = item?.goal !== undefined ? (typeof item.goal === "string" ? item.goal.trim() : null) : undefined;
              const itemMatchers = Array.isArray(item?.matchers) ? item.matchers : undefined;
              const itemCharter = parseRouteCharterInput(item);
              if (itemCharter.error) return fail(400, itemCharter.error);
              if (!itemName || itemName.length > 80) return fail(400, "Project name must be 1-80 characters.");
              if (itemTheme && itemTheme.length > 80) return fail(400, "Theme name must be up to 80 characters.");
              if (itemAlias && itemAlias.length > 80) return fail(400, "Alias must be up to 80 characters.");
              if (typeof itemGoal === "string" && itemGoal.length > 400) return fail(400, "Goal must be up to 400 characters.");
              if (typeof itemDeadlineAt === "string" && itemDeadlineAt.trim() && !Number.isFinite(Date.parse(itemDeadlineAt.trim()))) {
                return fail(400, "deadlineAt must be a valid ISO timestamp.");
              }
              normalizedItems.push({
                name: itemName,
                theme: itemTheme || null,
                alias: itemAlias || null,
                ...(itemPinned !== undefined ? { pinned: itemPinned } : {}),
                ...(itemApprovedDone !== undefined ? { approvedDone: itemApprovedDone } : {}),
                ...(itemPriority !== undefined ? { priority: itemPriority } : {}),
                ...(itemDeadlineAt !== undefined ? { deadlineAt: itemDeadlineAt } : {}),
                ...(itemGoal !== undefined ? { goal: itemGoal } : {}),
                ...(itemMatchers !== undefined ? { matchers: itemMatchers } : {}),
                ...(itemCharter.hasCharter ? { charter: itemCharter.charter } : {})
              });
            }
            try {
              let res;
              if (typeof supervisor.upsertProjects === "function") {
                res = await supervisor.upsertProjects(normalizedItems);
              } else {
                const projects = [];
                let organization = null;
                for (const item of normalizedItems) {
                  const single = await supervisor.upsertProject(item);
                  if (single?.project) projects.push(single.project);
                  if (single?.organization) organization = single.organization;
                }
                res = { projects, organization };
              }
              return ok(remote ? res : { ...res, state: state() });
            } catch (err) {
              return fail(400, String(err?.message ?? "Could not save projects.").slice(0, 200));
            }
          }
          const name = typeof body?.name === "string" ? body.name.trim() : "";
          const theme = typeof body?.theme === "string" ? body.theme.trim() : null;
          const alias = typeof body?.alias === "string" ? body.alias.trim() : null;
          const pinned = typeof body?.pinned === "boolean" ? body.pinned : undefined;
          const approvedDone = typeof body?.approvedDone === "boolean" ? body.approvedDone : undefined;
          const priority = typeof body?.priority === "string" ? body.priority.trim() : undefined;
          const deadlineAt = body?.deadlineAt !== undefined ? body.deadlineAt : (body?.deadline !== undefined ? body.deadline : undefined);
          const goal = body?.goal !== undefined ? (typeof body.goal === "string" ? body.goal.trim() : null) : undefined;
          const matchers = Array.isArray(body?.matchers) ? body.matchers : undefined;
          const parsedCharter = parseRouteCharterInput(body);
          if (parsedCharter.error) return fail(400, parsedCharter.error);
          if (!name || name.length > 80) return fail(400, "Project name must be 1-80 characters.");
          if (theme && theme.length > 80) return fail(400, "Theme name must be up to 80 characters.");
          if (alias && alias.length > 80) return fail(400, "Alias must be up to 80 characters.");
          if (typeof goal === "string" && goal.length > 400) return fail(400, "Goal must be up to 400 characters.");
          if (typeof deadlineAt === "string" && deadlineAt.trim() && !Number.isFinite(Date.parse(deadlineAt.trim()))) {
            return fail(400, "deadlineAt must be a valid ISO timestamp.");
          }
          try {
            const res = await supervisor.upsertProject({
              name,
              theme: theme || null,
              alias: alias || null,
              ...(pinned !== undefined ? { pinned } : {}),
              ...(approvedDone !== undefined ? { approvedDone } : {}),
              ...(priority !== undefined ? { priority } : {}),
              ...(deadlineAt !== undefined ? { deadlineAt } : {}),
              ...(goal !== undefined ? { goal } : {}),
              ...(matchers !== undefined ? { matchers } : {}),
              ...(parsedCharter.hasCharter ? { charter: parsedCharter.charter } : {})
            });
            return ok(remote ? res : { ...res, state: state() });
          } catch (err) {
            return fail(400, String(err?.message ?? "Could not save project.").slice(0, 200));
          }
        }
        if (parts.length === 2 && method === "DELETE") {
          if (typeof supervisor.deleteProject !== "function") {
            return fail(503, "Project organization is not available.");
          }
          const projId = decodeURIComponent(parts[1]).trim();
          if (!projId || projId.length > 80) return fail(400, "Bad project id.");
          const res = await supervisor.deleteProject(projId);
          return ok(remote ? res : { ...res, state: state() });
        }
        return fail(405, "Use GET, POST, or DELETE.");
      }
      if (parts.length === 2 && parts[0] === "themes" && parts[1] === "sync") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.syncThemes !== "function") {
          return fail(503, "Theme label sync is not available.");
        }
        const body = (await readObject(readBody)) ?? {};
        const project = typeof body.project === "string" ? body.project.trim() : "";
        if (project.length > 160) return fail(400, "project must be up to 160 characters.");
        if (body.pinnedAssignments !== undefined && body.pinnedAssignments !== null && (!Array.isArray(body.pinnedAssignments) || body.pinnedAssignments.length > 50)) {
          return fail(400, "pinnedAssignments must be an array of up to 50 items.");
        }
        try {
          const synced = await supervisor.syncThemes({
            project: project || null,
            dryRun: body.dryRun === true,
            pinnedAssignments: Array.isArray(body.pinnedAssignments) ? body.pinnedAssignments.slice(0, 50) : null
          });
          return ok({ result: synced, state: state() });
        } catch (err) {
          return fail(400, String(err?.message ?? "Theme label sync failed.").slice(0, 220));
        }
      }
      if (parts.length === 1 && parts[0] === "dispatch") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.dispatchGoal !== "function") {
          return fail(503, "Manager goal dispatch is not available.");
        }
        const body = await readObject(readBody);
        const goal = typeof body?.goal === "string" ? body.goal.trim() : "";
        const project = typeof body?.project === "string" ? body.project.trim() : "";
        const theme = typeof body?.theme === "string" ? body.theme.trim() : "";
        const targetKey = typeof body?.targetKey === "string" ? body.targetKey.trim() : "";
        if (!goal || goal.length > 4000) return fail(400, "goal must be 1-4000 characters.");
        if (project.length > 160 || theme.length > 120) return fail(400, "project/theme too long.");
        if (targetKey && !THREAD_KEY.test(targetKey)) return fail(400, "Pass a valid targetKey.");
        const dispatchMode = typeof body?.mode === "string" ? body.mode.trim().toLowerCase() : "auto";
        if (!["preview", "auto", "execute", "force_new"].includes(dispatchMode)) {
          return fail(400, "mode must be preview, auto, execute, or force_new.");
        }
        const rawDispatchLocation = body?.location ?? body?.runtime;
        let dispatchLocation = null;
        if (rawDispatchLocation !== undefined && rawDispatchLocation !== null && rawDispatchLocation !== "") {
          if (typeof rawDispatchLocation !== "string") return fail(400, "location must be 'openagi', 'paseo', or 'auto'.");
          dispatchLocation = rawDispatchLocation.trim().toLowerCase();
          if (!["openagi", "paseo", "auto"].includes(dispatchLocation)) {
            return fail(400, "location must be 'openagi', 'paseo', or 'auto'.");
          }
        }
        const dispatchHostNodeId = typeof body?.hostNodeId === "string" && body.hostNodeId.trim()
          ? body.hostNodeId.trim().slice(0, 120)
          : null;
        try {
          const result = await supervisor.dispatchGoal({
            project: project || null,
            theme: theme || null,
            goal,
            mode: dispatchMode,
            targetKey: targetKey || null,
            serverId: typeof body?.serverId === "string" && body.serverId.trim() ? body.serverId.trim() : null,
            ...(dispatchHostNodeId ? { hostNodeId: dispatchHostNodeId } : {}),
            ...(dispatchLocation ? { location: dispatchLocation } : {}),
            cwd: typeof body?.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : null,
            provider: typeof body?.provider === "string" && body.provider.trim() ? body.provider.trim() : null,
            model: typeof body?.model === "string" && body.model.trim() ? body.model.trim().slice(0, 120) : null,
            effort: typeof body?.effort === "string" && body.effort.trim() ? body.effort.trim().slice(0, 40) : null,
            ...(Array.isArray(body?.images) ? { images: body.images } : {}),
            ...sendOptions
          });
          return ok({ result, state: state() });
        } catch (err) {
          return fail(400, String(err?.message ?? "Could not dispatch goal.").slice(0, 220));
        }
      }
      if (parts.length === 1 && parts[0] === "repo-status") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.inspectRepoStatus !== "function") {
          return fail(503, "Repository status inspection is not available.");
        }
        const repo = url?.searchParams?.get("repo") ?? "";
        const workspace = url?.searchParams?.get("workspace") ?? "";
        const limit = Number(url?.searchParams?.get("limit") ?? 15);
        if ((!repo.trim() && !workspace.trim()) || repo.length > 160 || workspace.length > 160 || !Number.isInteger(limit) || limit < 1 || limit > 30) {
          return fail(400, "Pass repo or workspace and a limit of 1-30.");
        }
        try {
          return ok(await supervisor.inspectRepoStatus({ repo: repo.trim() || null, workspace: workspace.trim() || null, limit }));
        } catch (err) {
          return fail(400, String(err?.message ?? "Could not inspect repository.").slice(0, 200));
        }
      }
      if (parts.length === 2 && parts[0] === "tasks" && parts[1] === "claim") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.claimTask !== "function") {
          return fail(503, "Claiming tasks into coding sessions is not available.");
        }
        const body = await readObject(readBody);
        const taskId = typeof body?.taskId === "string" ? body.taskId.trim() : "";
        const title = typeof body?.title === "string" ? body.title.trim() : "";
        if (!taskId && (!title || title.length > 300)) {
          return fail(400, "Pass taskId or a title of 1-300 characters.");
        }
        if (taskId && !ID_PATTERN.test(taskId)) {
          return fail(400, "Bad taskId.");
        }
        const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
        if (prompt.length > 4000) return fail(400, "prompt must be up to 4000 characters.");
        const rawClaimLocation = body?.location ?? body?.runtime;
        let claimLocation = null;
        if (rawClaimLocation !== undefined && rawClaimLocation !== null && rawClaimLocation !== "") {
          if (typeof rawClaimLocation !== "string") return fail(400, "location must be 'openagi', 'paseo', or 'auto'.");
          claimLocation = rawClaimLocation.trim().toLowerCase();
          if (!["openagi", "paseo", "auto"].includes(claimLocation)) {
            return fail(400, "location must be 'openagi', 'paseo', or 'auto'.");
          }
        }
        const claimHostNodeId = typeof body?.hostNodeId === "string" && body.hostNodeId.trim()
          ? body.hostNodeId.trim().slice(0, 120)
          : null;
        try {
          const claimed = await supervisor.claimTask({
            taskId: taskId || null,
            title: title || null,
            description: typeof body?.description === "string" ? body.description.trim().slice(0, 4000) : "",
            workspace: typeof body?.workspace === "string" && body.workspace.trim() ? body.workspace.trim().slice(0, 160) : null,
            cwd: typeof body?.cwd === "string" && body.cwd.trim() ? body.cwd.trim().slice(0, 400) : null,
            serverId: typeof body?.serverId === "string" && body.serverId.trim() ? body.serverId.trim() : null,
            ...(claimHostNodeId ? { hostNodeId: claimHostNodeId } : {}),
            ...(claimLocation ? { location: claimLocation } : {}),
            project: typeof body?.project === "string" && body.project.trim() ? body.project.trim().slice(0, 120) : null,
            subchannel: typeof body?.subchannel === "string" && body.subchannel.trim() ? body.subchannel.trim().slice(0, 120) : null,
            provider: typeof body?.provider === "string" && body.provider.trim() ? body.provider.trim().slice(0, 80) : null,
            model: typeof body?.model === "string" && body.model.trim() ? body.model.trim().slice(0, 120) : null,
            effort: typeof body?.effort === "string" && body.effort.trim() ? body.effort.trim().slice(0, 40) : null,
            labels: body?.labels ?? null,
            dependsOn: Array.isArray(body?.dependsOn) ? body.dependsOn.filter((id) => typeof id === "string" && ID_PATTERN.test(id)).slice(0, 20) : null,
            ...(Array.isArray(body?.images) ? { images: body.images } : {}),
            prompt: prompt || null
          });
          return ok({ task: claimed.task, session: claimed.session, state: state() });
        } catch (err) {
          return fail(400, String(err?.message ?? "Could not claim task into Paseo session.").slice(0, 220));
        }
      }
      if (parts.length === 2 && parts[0] === "sessions" && parts[1] === "start") {
        if (method !== "POST") return fail(405, "Use POST.");
        const startFn = typeof supervisor.startPaseoSession === "function"
          ? supervisor.startPaseoSession.bind(supervisor)
          : (typeof supervisor.startSession === "function" ? supervisor.startSession.bind(supervisor) : null);
        if (!startFn) {
          return fail(503, "Starting coding sessions is not available.");
        }
        const body = await readObject(readBody);
        const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
        const workspace = typeof body?.workspace === "string" ? body.workspace.trim() : "";
        const project = typeof body?.project === "string" ? body.project.trim() : "";
        const cwd = typeof body?.cwd === "string" ? body.cwd.trim() : "";
        if (!prompt || prompt.length > 4000) return fail(400, "prompt must be 1-4000 characters.");
        if (workspace.length > 160 || project.length > 160 || cwd.length > 400) {
          return fail(400, "workspace, project, or cwd is too long.");
        }
        const rawStartLocation = body?.location ?? body?.runtime;
        let startLocation = null;
        if (rawStartLocation !== undefined && rawStartLocation !== null && rawStartLocation !== "") {
          if (typeof rawStartLocation !== "string") return fail(400, "location must be 'openagi', 'paseo', or 'auto'.");
          startLocation = rawStartLocation.trim().toLowerCase();
          if (!["openagi", "paseo", "auto"].includes(startLocation)) {
            return fail(400, "location must be 'openagi', 'paseo', or 'auto'.");
          }
        }
        const startHostNodeId = typeof body?.hostNodeId === "string" && body.hostNodeId.trim()
          ? body.hostNodeId.trim().slice(0, 120)
          : null;
        try {
          const started = await startFn({
            fromThreadKey: typeof body?.fromThreadKey === "string" && body.fromThreadKey.trim() ? body.fromThreadKey.trim() : null,
            workspace: workspace || null,
            ...(project ? { project } : {}),
            cwd: cwd || null,
            serverId: typeof body?.serverId === "string" && body.serverId.trim() ? body.serverId.trim() : null,
            ...(startHostNodeId ? { hostNodeId: startHostNodeId } : {}),
            ...(startLocation ? { location: startLocation } : {}),
            title: typeof body?.title === "string" && body.title.trim() ? body.title.trim() : null,
            provider: typeof body?.provider === "string" && body.provider.trim() ? body.provider.trim() : null,
            model: typeof body?.model === "string" && body.model.trim() ? body.model.trim().slice(0, 120) : null,
            effort: typeof body?.effort === "string" && body.effort.trim() ? body.effort.trim().slice(0, 40) : null,
            modeId: typeof body?.modeId === "string" && body.modeId.trim() ? body.modeId.trim().slice(0, 60) : null,
            ...(body?.forceNew === true ? { forceNew: true } : {}),
            ...(body?.allowDuplicate === true ? { allowDuplicate: true } : {}),
            ...(Array.isArray(body?.images) ? { images: body.images } : {}),
            prompt
          });
          return ok({ session: started, state: state() });
        } catch (err) {
          return fail(400, String(err?.message ?? "Could not start coding session.").slice(0, 220));
        }
      }
      if (parts.length === 2 && parts[0] === "cards" && parts[1] === "batch") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.batchActCards !== "function") {
          return fail(503, "Batch card actions are not available.");
        }
        const body = await readObject(readBody);
        if (!body) return fail(400, "Send a JSON object: { op, filter?, cardIds?, value? }.");
        const op = typeof body.op === "string" ? body.op.trim().toLowerCase() : "";
        if (!BATCH_OPS.has(op)) return fail(400, "Pass a valid batch op.");
        let filter = null;
        if (body.filter !== undefined && body.filter !== null) {
          filter = typeof body.filter === "string" ? body.filter.trim().toLowerCase() : "";
          if (!BATCH_FILTERS.has(filter)) return fail(400, "Pass a valid batch filter.");
        }
        let cardIds = null;
        if (body.cardIds !== undefined && body.cardIds !== null) {
          if (!Array.isArray(body.cardIds) || body.cardIds.length === 0 || body.cardIds.length > 25) {
            return fail(400, "cardIds must be an array of 1-25 valid card IDs.");
          }
          if (body.cardIds.some((id) => typeof id !== "string" || !CARD_ID_PATTERN.test(id))) {
            return fail(400, "Bad card id in cardIds.");
          }
          cardIds = body.cardIds;
        }
        if (!cardIds && !filter && op !== "merge_green" && op !== "fix_ci") {
          return fail(400, "Pass explicit cardIds or filter ('green_prs', 'ci_failed', 'questions', 'all').");
        }
        // Later's hours may come as a number; every other value is text.
        const value = typeof body.value === "string" ? body.value.trim()
          : (op === "defer" && typeof body.value === "number" && Number.isFinite(body.value) ? body.value : null);
        if (typeof value === "string" && value.length > REPLY_MAX) return fail(400, "Option value is too long.");
        let perCardTimeoutMs = null;
        if (body.perCardTimeoutMs !== undefined && body.perCardTimeoutMs !== null) {
          if (typeof body.perCardTimeoutMs !== "number" || !Number.isFinite(body.perCardTimeoutMs)
              || body.perCardTimeoutMs < 1 || body.perCardTimeoutMs > 60_000) {
            return fail(400, "perCardTimeoutMs must be a number between 1 and 60000.");
          }
          perCardTimeoutMs = Math.floor(body.perCardTimeoutMs);
        }
        try {
          const result = await supervisor.batchActCards({
            op, filter, cardIds, value, ...sendOptions,
            ...(perCardTimeoutMs != null ? { perCardTimeoutMs } : {}),
            actor: resolvedActor,
            ...(resolvedActorVia ? { actorVia: resolvedActorVia } : {}),
            ...(chatTurnAnswerActor(body) ? { answerActor: chatTurnAnswerActor(body) } : {})
          });
          return ok({ result, state: state() });
        } catch (err) {
          return fail(400, String(err?.message ?? "Batch card action failed.").slice(0, 220));
        }
      }
      if (parts.length === 2 && parts[0] === "sessions" && parts[1] === "lifecycle") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.getSessionLifecycleAudit !== "function") {
          return fail(503, "Session lifecycle audit is not available.");
        }
        const statusParam = url.searchParams.get("status") || null;
        const hostParam = url.searchParams.get("host") || null;
        const repoParam = url.searchParams.get("repo") || null;
        const queryParam = url.searchParams.get("query") || null;
        const includeArchived = url.searchParams.get("includeArchived") === "1" || url.searchParams.get("includeArchived") === "true";
        const rawOffset = Number(url.searchParams.get("offset") ?? 0);
        const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
        const rawLimit = Number(url.searchParams.get("limit"));
        const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 60;
        return ok(await supervisor.getSessionLifecycleAudit({ status: statusParam, host: hostParam, repo: repoParam, query: queryParam, includeArchived, offset, limit }));
      }
      if (parts.length === 2 && parts[0] === "prs" && parts[1] === "audit") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.auditOpenPrs !== "function") {
          return fail(503, "Open PR audit is not available.");
        }
        try {
          const scope = url.searchParams.get("scope") || "mine";
          const repo = url.searchParams.get("repo") || null;
          const org = url.searchParams.get("org") || null;
          const author = url.searchParams.get("author") || null;
          const status = url.searchParams.get("status") || null;
          const query = url.searchParams.get("query") || null;
          const onlyOrphaned = url.searchParams.get("onlyOrphaned") === "1" || url.searchParams.get("onlyOrphaned") === "true";
          const rawHasAgent = url.searchParams.get("hasAgent");
          const hasAgent = rawHasAgent === "true" || rawHasAgent === "1"
            ? true
            : (rawHasAgent === "false" || rawHasAgent === "0" ? false : null);
          const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
          const rawOffset = Number(url.searchParams.get("offset") ?? 0);
          const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
          const rawLimit = Number(url.searchParams.get("limit"));
          const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 50;
          return ok(await supervisor.auditOpenPrs({ scope, repo, org, author, status, onlyOrphaned, hasAgent, query, refresh, offset, limit }));
        } catch (err) {
          const msg = String(err?.message ?? "Open PR audit failed.").slice(0, 240);
          const statusCode = (err?.timedOut || err?.reached === false || err?.kind === "unreachable" || err?.kind === "uncertain"
            || /GitHub not queried|rate limit|timed out|did not answer in time|unavailable/i.test(msg)) ? 503 : 400;
          return fail(statusCode, msg);
        }
      }
      if (parts.length === 2 && parts[0] === "sessions" && parts[1] === "tag") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.setSessionLifecycleTag !== "function") {
          return fail(503, "Session lifecycle tagging is not available.");
        }
        const body = await readObject(readBody);
        const key = typeof body?.key === "string" ? body.key.trim() : "";
        if (!key || !THREAD_KEY.test(key)) return fail(400, "Pass a valid session thread key.");
        const tag = body?.tag === null || body?.tag === "" || body?.tag === "clear"
          ? null
          : (typeof body?.tag === "string" ? body.tag.trim().toLowerCase() : undefined);
        if (tag === undefined || (tag !== null && !["standing_project", "finite"].includes(tag))) {
          return fail(400, "tag must be 'standing_project', 'finite', or null/'clear'.");
        }
        const note = typeof body?.note === "string" ? body.note.slice(0, 200) : null;
        const entry = await supervisor.setSessionLifecycleTag(key, tag, { note, updatedBy: resolvedActor });
        return ok({ tag: entry, state: state() });
      }
      // The Supervisor's review schedules ("Supervisor check-in" and
      // "Supervisor stalled-session review") live with the supervisor that
      // runs them. A main that only mirrors this computer reads and changes
      // each here, through the two schedule tools the owner's chat uses
      // locally, so both places apply the same checks.
      const reviewSchedule = parts.length === 1 ? SUPERVISOR_SCHEDULE_ROUTES.get(parts[0]) ?? null : null;
      if (reviewSchedule) {
        const tools = resolveRuntime()?.tools;
        const read = tools?.get?.("list_cron_jobs");
        const write = tools?.get?.("update_cron_job");
        if (!read || !write) return fail(503, "Schedules are not available on this computer.");
        if (method === "GET") {
          const [job] = await read.handler({ id: reviewSchedule.id }, { __confirmed: true });
          return job ? ok({ job }) : fail(404, `The Supervisor ${reviewSchedule.name} schedule is not on this computer.`);
        }
        if (method !== "POST") return fail(405, "Use GET or POST.");
        if (resolvedActor !== "owner") return fail(403, `Only the owner may change the ${reviewSchedule.name} schedule.`);
        const body = await readObject(readBody);
        if (!body) return fail(400, "Send a JSON object: { prompt?, enabled?, intervalSeconds?, runNow? }.");
        const change = Object.fromEntries(["prompt", "enabled", "intervalSeconds", "runNow"].filter((name) => body[name] !== undefined).map((name) => [name, body[name]]));
        try {
          return ok({ job: await write.handler({ id: reviewSchedule.id, ...change }, { __confirmed: true }) });
        } catch (error) {
          return fail(400, clampText(redactSecrets(String(error?.message ?? `Could not change the ${reviewSchedule.name} schedule.`)), 220));
        }
      }
      if (parts.length === 1 && parts[0] === "preferences") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.updatePreferences !== "function") {
          return fail(503, "Preferences are not available.");
        }
        const body = await readObject(readBody);
        if (!body) return fail(400, "Send a JSON object of preference updates.");
        if (Object.hasOwn(body, "defaultAgentLocation")) {
          const loc = typeof body.defaultAgentLocation === "string" ? body.defaultAgentLocation.trim().toLowerCase() : "";
          if (!AGENT_LOCATIONS.includes(loc)) {
            return fail(400, "defaultAgentLocation must be 'openagi' or 'paseo'.");
          }
        }
        if (Object.hasOwn(body, "defaultAgentHost") && body.defaultAgentHost !== null) {
          if (typeof body.defaultAgentHost !== "string" || body.defaultAgentHost.trim().length > 120) {
            return fail(400, "defaultAgentHost must be a string (up to 120 chars) or null.");
          }
        }
        const mutatesCategories = (
          Object.hasOwn(body, "autoApproveCategories")
          || (typeof body.choice === "string" && body.choice.trim().startsWith("category:"))
        );
        if (mutatesCategories && resolvedActor !== "owner") {
          return fail(403, "Only the owner may change auto-approve categories.");
        }
        const choiceStr = typeof body.choice === "string" ? body.choice.trim() : "";
        const enablesAdminMergePolicy = (
          body.mergePolicy === "auto_admin_when_green"
          || body.mergePolicy === "admin_when_owner_approves"
          || body.allowAdminMergeOnOwnerApproval === true
          || choiceStr === "mergePolicy:auto_admin_when_green"
          || choiceStr === "mergePolicy:admin_when_owner_approves"
        );
        if (enablesAdminMergePolicy && resolvedActor !== "owner") {
          return fail(403, "Only the owner may enable Admin Merge policies.");
        }
        // Who words check-ins decides what a bare "yes" may answer (a
        // template check-in can be agreed to in one word, a model-written
        // one cannot), so only the owner switches it. A main that relays the
        // owner's own change sends it with actor "owner".
        if (Object.hasOwn(body, "checkinComposer") && resolvedActor !== "owner") {
          return fail(403, "Only the owner may change who words check-ins.");
        }
        // Whether a model reads the owner's stalled sessions is the owner's
        // to switch, for the same reason.
        if (Object.hasOwn(body, "stallReview") && resolvedActor !== "owner") {
          return fail(403, "Only the owner may switch the stalled-session review.");
        }
        const preferences = await supervisor.updatePreferences(body, {
          by: resolvedActor,
          ...(resolvedActorVia ? { via: resolvedActorVia } : {})
        });
        return ok({ preferences, state: state() });
      }
      if (parts.length === 1 && parts[0] === "route") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.routeIssue !== "function") {
          return fail(503, "Issue routing is not available.");
        }
        const body = await readObject(readBody);
        const text = typeof body?.text === "string" ? body.text.trim() : "";
        if (!text || text.length > SEND_MAX) return fail(400, `text must be 1-${SEND_MAX} characters.`);
        const confirmTarget = typeof body?.confirmTarget === "string" ? body.confirmTarget.trim() : null;
        if (confirmTarget && !THREAD_KEY.test(confirmTarget)) return fail(400, "Pass a valid thread key.");
        const result = await supervisor.routeIssue({
          text,
          confirmTarget,
          autoSend: body?.autoSend === true,
          ...sendOptions
        });
        return ok({ ...result, state: state() });
      }
      if (parts.length === 3 && parts[0] === "cards" && parts[2] === "act") {
        if (method !== "POST") return fail(405, "Use POST.");
        const cardId = pathCardId(parts[1]);
        if (!cardId) return fail(400, "Bad card id.");
        if (typeof supervisor.actCard !== "function") {
          return fail(503, "Card actions are not available.");
        }
        const body = (await readObject(readBody)) ?? {};
        const op = typeof body.op === "string" ? body.op.trim() : "primary";
        // Later's hours may come as a number; every other value is text.
        const value = typeof body.value === "string" ? body.value.trim()
          : (op.toLowerCase() === "defer" && typeof body.value === "number" && Number.isFinite(body.value) ? body.value : null);
        const maxLen = ["reply", "answer"].includes(op.toLowerCase()) ? REPLY_MAX : ANSWER_MAX;
        if (typeof value === "string" && value.length > maxLen) return fail(400, "Option value is too long.");
        // An item answer is never cut short: too long is refused, with the
        // limit, so the owner's full text stays in their draft.
        const longItem = Array.isArray(body.items)
          ? body.items.find((it) => typeof it?.answer === "string" && it.answer.length > ANSWER_ITEM_MAX)
          : null;
        if (longItem) {
          return fail(400, `An answer is too long (${longItem.answer.length} characters; the limit is ${ANSWER_ITEM_MAX}). Shorten it or send the details in the chat.`);
        }
        // The decision the device showed must still be the one open here:
        // answered elsewhere, resolved, or replaced by a new ask means
        // nothing is sent, and the device is told which.
        // Checked inside the once-per-key run: a retry of an action that
        // already went through gets that outcome back, not "resolved".
        const expected = body.expected && typeof body.expected === "object" && !Array.isArray(body.expected) ? body.expected : null;
        if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(body.idempotencyKey))) {
          return fail(400, "idempotencyKey must be 8-160 letters, digits, _ . : or -.");
        }
        const runAct = async () => {
          const currentState = viewState();
          if (expected) {
            const stale = staleReason(currentState, cardId, expected, { op, value });
            if (stale) {
              logCardActRejection({ route: "cards.act", cardId, op, status: 409, code: "stale", reason: stale.reason, detail: stale.detail, actor: resolvedActor, actorVia: resolvedActorVia });
              return fail(409, stale.detail, { code: "stale", reason: stale.reason, sent: false, state: state() });
            }
          }
          const card = findCardForQuestion(currentState, cardId);
          const openQId = card?.questionId ?? cardId;
          const open = [...(currentState.questions ?? []), ...(currentState.snoozedQuestions ?? [])].find((q) => q?.id === openQId) ?? null;
          const normalizedOp = String(op ?? "primary").toLowerCase();
          const matchedAction = resolveAnswerActionForCard(card, normalizedOp, value);
          const effectiveOp = (normalizedOp === "primary" || normalizedOp === "secondary")
            ? String(matchedAction?.op ?? "answer").toLowerCase()
            : normalizedOp;
          if (effectiveOp === "answer" && !hasAdditionalUserInput(body)) {
            const effectiveValue = (typeof value === "string" && value.trim())
              ? value.trim()
              : (typeof matchedAction?.value === "string" ? matchedAction.value.trim() : "");
            const openOptions = Array.isArray(open?.options) ? open.options : [];
            const matchesMatchedAction = Boolean(
              matchedAction?.requiresInput === true
              && (!effectiveValue
                || effectiveValue.toLowerCase() === String(matchedAction.value ?? "").trim().toLowerCase()
                || effectiveValue.toLowerCase() === String(matchedAction.label ?? "").trim().toLowerCase())
            );
            const matchesOpenPlaceholder = Boolean(
              effectiveValue
              && isInputSeekingActionLabel(effectiveValue)
              && openOptions.some((opt) => String(opt ?? "").trim().toLowerCase() === effectiveValue.toLowerCase())
            );
            if (matchesMatchedAction || matchesOpenPlaceholder) {
              const inputPrompt = customInputPromptFor({ action: matchedAction, label: effectiveValue, card, open });
              logCardActRejection({ route: "cards.act", cardId, op, status: 400, code: "custom_input_required", detail: inputPrompt, actor: resolvedActor, actorVia: resolvedActorVia });
              return fail(400, CUSTOM_INPUT_REQUIRED_ERROR, {
                ok: false,
                code: "custom_input_required",
                inputPrompt
              });
            }
          }
          const outcome = await supervisor.actCard(cardId, {
            op,
            value,
            confirmed: body.confirmed === true,
            clarification: typeof body.clarification === "string" ? body.clarification : null,
            instructions: typeof body.instructions === "string" ? body.instructions : null,
            ...(Array.isArray(body.images) ? { images: body.images } : {}),
            // Answers for an ask with several questions: [{ itemId, answer }]
            // and the itemIds the owner skipped for now.
            ...(Array.isArray(body.items) ? {
              items: body.items.slice(0, 20)
                .filter((it) => it && typeof it.itemId === "string" && typeof it.answer === "string")
                .map((it) => ({ itemId: it.itemId.slice(0, 80), answer: it.answer }))
            } : {}),
            ...(Array.isArray(body.skip) ? { skip: body.skip.filter((id) => typeof id === "string").slice(0, 20).map((id) => id.slice(0, 80)) } : {}),
            // A main checks against its copy above; the fleet computer, which
            // owns the decision, checks again against its own (remote.js),
            // and keeps the key too.
            ...(expected ? { expected } : {}),
            ...(typeof body.idempotencyKey === "string" ? { idempotencyKey: body.idempotencyKey } : {}),
            ...sendOptions,
            actor: resolvedActor,
            ...(resolvedActorVia ? { actorVia: resolvedActorVia } : {}),
            ...(chatTurnAnswerActor(body) ? { answerActor: chatTurnAnswerActor(body) } : {})
          });
          if (outcome?.kind === "stale") {
            logCardActRejection({ route: "cards.act", cardId, op, status: 409, code: "stale", reason: outcome.reason ?? "resolved", detail: outcome.detail, actor: resolvedActor, actorVia: resolvedActorVia });
            return fail(409, outcome.detail ?? "This decision changed or was already answered. Nothing was sent.",
              { code: "stale", reason: outcome.reason ?? "resolved", sent: false, state: state() });
          }
          if (!outcome) {
            const resp = closedCard(cardId);
            logCardActRejection({ route: "cards.act", cardId, op, status: resp.status, code: resp.body?.code ?? "closed", reason: resp.body?.reason ?? null, detail: resp.body?.error, actor: resolvedActor, actorVia: resolvedActorVia });
            return resp;
          }
          if (outcome.ok === false) {
            logCardActRejection({ route: "cards.act", cardId, op, status: 200, code: outcome.status ?? outcome.kind ?? "failed", reason: outcome.reason ?? outcome.outcome ?? null, detail: outcome.detail ?? outcome.message, actor: resolvedActor, actorVia: resolvedActorVia });
          }
          return ok({ result: outcome, state: state() });
        };
        const work = (async () => {
          if (typeof body.idempotencyKey !== "string") return runAct();
          try {
            const response = await acts.run(body.idempotencyKey, actFingerprint(cardId, body), runAct);
            return response.body?.state ? response : { ...response, body: { ...response.body, state: state() } };
          } catch (error) {
            if (error instanceof ActIdempotencyError) {
              logCardActRejection({ route: "cards.act", cardId, op, status: error.status, code: error.code, detail: error.message, actor: resolvedActor, actorVia: resolvedActorVia });
              return fail(error.status, error.message, { code: error.code, sent: false });
            }
            throw error;
          }
        })();
        // The fleet computer answers its main, which keeps its own deadline.
        if (remote || !(actAnswerMs > 0)) return await work;
        let timer = null;
        const late = new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), actAnswerMs);
          // Never what keeps a stopping daemon alive.
          timer.unref?.();
        });
        const first = await Promise.race([work, late]);
        clearTimeout(timer);
        if (first) return first;
        // Answered as still running; a failure after this is still logged.
        work.catch((error) => { routeError(method, pathname, error); });
        return ok({ result: { ...STILL_RUNNING_RESULT, delivery: { ...STILL_RUNNING_RESULT.delivery } }, state: state() });
      }
      // Paired iOS can inspect the same live gates as the Mac. This GET
      // cannot request a consent token or confirm the owner-only route.
      if (parts.length === 3 && parts[0] === "cards" && parts[2] === "merge-options") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (resolvedActor !== "owner") return fail(403, "Only the owner can inspect a merge.");
        const cardId = pathCardId(parts[1]);
        if (!cardId) return fail(400, "Bad card id.");
        if (!supervisor.previewAdminMerge) return fail(503, "Merge checks are unavailable.");
        const result = await supervisor.previewAdminMerge(cardId, { initiator: resolvedActor, inspect: true });
        if (!result) return fail(404, "This card is no longer open.");
        const ordinary = result.status === "ordinary_ready" && result.ordinary;
        const admin = result.ok === true && result.status === "review_required" && result.adminMergeEligible === true;
        if (!ordinary && !admin) return ok({ mode: null, detail: result.detail ?? "An approving review is required." });
        const { prRef, headSha, baseRef } = ordinary || result;
        return ok({ mode: ordinary ? "merge" : "admin_merge", prRef, headSha, baseRef });
      }

      // The owner's Admin Merge: { preview: true } shows exactly what would
      // be waived and returns a single-use consent; { consent } confirms that
      // exact repo/PR/head SHA. Owner-only: no paired-phone allowlist entry,
      // and no agent tool, batch, or ordinary approval reaches this route.
      if (parts.length === 3 && parts[0] === "cards" && parts[2] === "admin-merge") {
        if (method !== "POST") return fail(405, "Use POST.");
        const cardId = pathCardId(parts[1]);
        if (!cardId) return fail(400, "Bad card id.");
        if (resolvedActor !== "owner") return fail(403, "Only the owner can confirm an Admin Merge.");
        if (typeof supervisor.previewAdminMerge !== "function" || typeof supervisor.adminMergeCard !== "function") {
          return fail(503, "Admin Merge is not available.");
        }
        const body = (await readObject(readBody)) ?? {};
        let outcome;
        if (body.preview === true) {
          outcome = await supervisor.previewAdminMerge(cardId, { initiator: "owner", inspect: body.inspect === true });
        } else {
          const c = isPlainObject(body.consent) ? body.consent : null;
          const consent = c && typeof c.token === "string" && c.token.length <= 64
            && typeof c.action === "string" && typeof c.repo === "string" && c.repo.length <= 200
            && Number.isInteger(c.number) && typeof c.headSha === "string" && c.headSha.length <= 64
            && typeof c.baseRef === "string" && c.baseRef.length <= 255
            ? { token: c.token, action: c.action, repo: c.repo, number: c.number, headSha: c.headSha, baseRef: c.baseRef }
            : null;
          if (!consent) return fail(400, "Send { preview: true } first, then { consent } exactly as the preview returned it.");
          outcome = await supervisor.adminMergeCard(cardId, { initiator: "owner", consent });
        }
        if (!outcome) {
          const resp = closedCard(cardId);
          logCardActRejection({ route: "cards.admin-merge", cardId, op: body.preview === true ? "preview" : "confirm", status: resp.status, code: resp.body?.code ?? "closed", reason: resp.body?.reason ?? null, detail: resp.body?.error, actor: resolvedActor, actorVia: resolvedActorVia });
          return resp;
        }
        if (body.preview === true && body.inspect === true) return ok({ result: outcome });
        if (outcome.ok === false && !outcome.ordinary) {
          logCardActRejection({ route: "cards.admin-merge", cardId, op: body.preview === true ? "preview" : "confirm", status: 200, code: outcome.status ?? "halted", reason: outcome.reason ?? null, detail: outcome.detail, actor: resolvedActor, actorVia: resolvedActorVia });
        }
        return ok({ result: outcome, state: state() });
      }
      if (parts.length === 1 && parts[0] === "state") {
        if (method !== "GET") return fail(405, "Use GET.");
        const forceRefresh = url?.searchParams?.get("refresh") === "1" || url?.searchParams?.get("refresh") === "true";
        await supervisor.refresh?.({ allowStale: !forceRefresh });
        if (url?.searchParams?.get("reconcile") === "1" && typeof supervisor.reconcileOpenQuestions === "function") {
          await supervisor.reconcileOpenQuestions().catch(() => {});
        }
        if (keepState) {
          keepState.state = supervisor.getState();
          return ok(STATE_IN_ENVELOPE);
        }
        return ok(viewState());
      }
      if (parts.length === 1 && parts[0] === "reconcile") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.reconcileOpenQuestions !== "function") {
          return fail(503, "Question reconciliation is not available.");
        }
        const body = (await readObject(readBody)) ?? {};
        const reconciled = await supervisor.reconcileOpenQuestions({ force: body.force === true });
        return ok({ result: reconciled, state: state() });
      }
      if (parts.length === 1 && parts[0] === "scan") {
        if (method !== "POST") return fail(405, "Use POST.");
        try {
          // The owner's Scan now: rechecks every open question too. One
          // through the broker types nothing: the broker would stop waiting
          // mid-send, and a retried scan would nudge again.
          const scan = supervisor.tick({ reason: "owner-scan", ...(remote ? { deferUi: true } : {}) });
          // It can ride a follow-up a local scan shares, which may type: a
          // broker caller gets its answer before its deadline, the scan still
          // running if it must.
          if (remote && Number.isFinite(deadlineAt)) {
            let timer;
            const remainingMs = Math.max(0, deadlineAt - DEADLINE_MARGIN_MS - Date.now());
            const waitMs = Math.min(REMOTE_SCAN_WAIT_CAP_MS, remainingMs);
            const cutoff = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, false); });
            const done = await Promise.race([Promise.resolve(scan).then(() => true), cutoff]).finally(() => clearTimeout(timer));
            if (!done) Promise.resolve(scan).catch(() => {});
          } else await scan;
        } catch {
          return fail(500, "Scan failed.", { state: state() });
        }
        return ok(stateInEnvelope ? STATE_IN_ENVELOPE : viewState());
      }
      if (parts.length === 1 && parts[0] === "mode") {
        if (method !== "POST") return fail(405, "Use POST.");
        const body = await readObject(readBody);
        const mode = typeof body?.mode === "string" ? body.mode : "";
        if (!MODES.includes(mode)) return fail(400, "Mode must be one of: " + MODES.join(", ") + ".");
        const syncAutoApprove = body?.syncAutoApprove !== false;
        try {
          const applied = await supervisor.setMode(mode, { syncAutoApprove });
          if (applied !== mode || viewState().mode !== mode) return fail(503, "The fleet computer did not confirm the requested mode. Refresh and retry.", { state: state() });
        } catch {
          return fail(503, "Supervisor mode could not be confirmed and saved on the fleet computer. Check its connection and available disk space, then retry.", { state: state() });
        }
        return ok(stateInEnvelope ? STATE_IN_ENVELOPE : viewState());
      }
      if ((parts.length === 2 || (parts.length === 3 && parts[2] === "answer")) && parts[0] === "questions") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (!ID_PATTERN.test(parts[1])) return fail(400, "Bad question id.");
        return await handleQuestion(parts[1], readBody, { ...sendOptions, actor: answerActor });
      }
      // One chunk of a file the owner explicitly selected on a paired device,
      // for one chat. Content-addressed: the file is usable only once its
      // bytes match the declared sha256, and a retried chunk is idempotent.
      if (parts.length === 1 && parts[0] === "handoff-files") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.putHandoffFileChunk !== "function") return fail(503, "File handoff is not available on this fleet computer.");
        const body = await readObject(readBody);
        if (!body) return fail(400, "Send { sha256, name, mimeType, size, offset, data }.");
        try {
          const result = await supervisor.putHandoffFileChunk({
            sha256: body.sha256, name: body.name, mimeType: body.mimeType, size: body.size, offset: body.offset, data: body.data
          });
          return ok({ file: result });
        } catch (error) {
          if (error?.code || error?.syscall) return fail(503, "The fleet computer could not store the file. Check its free disk space.");
          return fail(400, String(error?.message ?? "Bad file chunk.").slice(0, 220));
        }
      }
      if (parts.length === 1 && parts[0] === "delivery-hold") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (resolvedActor !== "owner") return fail(403, "Owner authorization required.");
        const { threadKey, queuedAt } = await readObject(readBody) ?? {};
        if (typeof threadKey !== "string" || !THREAD_KEY.test(threadKey) ||
            typeof queuedAt !== "string" || !Number.isFinite(Date.parse(queuedAt))) {
          return fail(400, "Pass a valid thread and queue timestamp.");
        }
        const hold = await supervisor.directiveDeliveryHold?.({ thread: { key: threadKey }, queuedAt });
        if (hold !== null && !(typeof hold === "string" && hold.trim())) return fail(503, "Delivery policy unavailable.");
        return ok({ hold });
      }
      if (parts.length === 1 && parts[0] === "owner-directive") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (resolvedActor !== "owner") return fail(403, "Only the authenticated owner can record an instruction.");
        const body = await readObject(readBody);
        if (!body || typeof body.text !== "string" || body.text.length > 8000 || typeof body.source !== "string" || !/^[\w.:-]{1,200}$/.test(body.source)) {
          return fail(400, "Pass the original owner text and its source id.");
        }
        const input = {
          text: body.text, source: body.source,
          focusedThreadKey: THREAD_KEY.test(body.focusedThreadKey ?? "") ? body.focusedThreadKey : null,
          focusedCardId: typeof body.focusedCardId === "string" && body.focusedCardId.length <= 160 ? body.focusedCardId : null,
          requestId: typeof body.requestId === "string" && body.requestId.length <= 200 ? body.requestId : null,
          at: typeof body.at === "number" ? body.at : null
        };
        return ok({ receipt: await supervisor.captureOwnerDirectiveTurn?.(input) ?? null });
      }
      if (parts.length === 1 && parts[0] === "send") {
        if (method !== "POST") return fail(405, "Use POST.");
        const body = await readObject(readBody);
        const threadKey = typeof body?.threadKey === "string" ? body.threadKey.trim() : "";
        const images = Array.isArray(body?.images) ? body.images : null;
        // Files the owner's device already uploaded (POST handoff-files), by
        // sha256: sent with the words as one handoff.
        let files = null;
        if (body?.files !== undefined && body?.files !== null) {
          if (!Array.isArray(body.files) || body.files.length > MAX_HANDOFF_REFS
            || body.files.filter((f) => !isLongTextRef(f)).length > MAX_HANDOFF_FILES
            || body.files.some((f) => !f || typeof f !== "object" || !isBlobId(f.id) || (f.name !== undefined && (typeof f.name !== "string" || f.name.length > 160)))) {
            return fail(400, `files must be up to ${MAX_HANDOFF_FILES} { id: sha256, name } references from handoff-files.`);
          }
          files = body.files.map((f) => ({ id: f.id, ...(typeof f.name === "string" && f.name.trim() ? { name: f.name.trim() } : {}) }));
        }
        // Exact text: only surrounding whitespace is dropped; long text is
        // carried whole (as a file when it is longer than a chat message).
        const rawMessage = typeof body?.message === "string" ? body.message.trim() : "";
        const message = rawMessage
          ? rawMessage
          : (images?.length ? "Please inspect the attached image(s)." : files?.length ? "The owner attached the file(s) below." : "");
        if (!THREAD_KEY.test(threadKey)) return fail(400, "Pass a thread key from the fleet state.");
        if (!message || message.length > SEND_MAX) return fail(400, `Message must be 1-${SEND_MAX} characters.`);
        if (typeof supervisor.sendOwnerMessage !== "function") return fail(503, "Sending is not available.");
        const idempotencyKey = typeof body?.idempotencyKey === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(body.idempotencyKey) ? body.idempotencyKey : null;
        const questionId = typeof body?.questionId === "string" && ID_PATTERN.test(body.questionId.trim())
          ? body.questionId.trim()
          : null;
        const linkedOpenQ = questionId ? (supervisor.store?.question?.(questionId) ?? null) : null;
        const canLinkQuestion = Boolean(
          linkedOpenQ
          && linkedOpenQ.status === "open"
          && linkedOpenQ.threadKey === threadKey
          && linkedOpenQ.kind !== "prompt"
        );
        const extraOpts = {
          ...sendOptions,
          ...(typeof body?.queue === "boolean" ? { queue: body.queue } : {}),
          ...(images?.length ? { images } : {}),
          ...(files?.length ? { files } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(canLinkQuestion ? { questionId, questionAnswer: message } : {}),
          ...(body?.fastAck === true ? { fastAck: true } : {}),
          actor: chatTurnAnswerActor(body) ?? answerActor,
          // Pinned to this chat (a local-file handoff relayed by the main):
          // refused rather than redirected after a provider failover.
          ...(body?.exactThread === true ? { exactThread: true } : {})
        };
        // Not a send a main relays: the main's own route read it for
        // directives before relaying, and a chat tool's send is never read.
        if (resolvedActor === "owner" && !remote) {
          const capture = await supervisor.captureOwnerDirectiveTurn?.({
            text: rawMessage, threadKey, source: `fleet-send:${idempotencyKey ?? randomBytes(12).toString("hex")}`
          });
          if (capture?.controlOnly) return ok({ delivery: { status: "recorded", route: null, detail: "Owner instruction recorded." }, ownerDirective: capture });
        }
        const result = await supervisor.sendOwnerMessage(threadKey, message, extraOpts);
        const deliveryStatus = result?.delivery?.status;
        // Offline-host HandoffQueue holds (`handoffKey` without `paseo-queue`)
        // do not carry question-reopen linkage on TTL expiry; keep the question
        // open until the host is back and delivery is confirmed.
        const isOfflineHandoffHold = deliveryStatus === "queued"
          && Boolean(result?.delivery?.handoffKey)
          && result?.delivery?.route !== "paseo-queue";
        if (canLinkQuestion && (deliveryStatus === "sent" || (deliveryStatus === "queued" && !isOfflineHandoffHold))) {
          const openQ = supervisor.store?.question?.(questionId) ?? null;
          if (openQ && openQ.status === "open" && openQ.threadKey === threadKey && openQ.kind !== "prompt") {
            const answered = supervisor.store.answerQuestion(questionId, message, extraOpts.actor);
            try { supervisor.resolveOutreach?.(openQ, "reply", "acted"); } catch { /* best-effort */ }
            const donePromise = result?.delivery?.done;
            if (donePromise && typeof donePromise.then === "function" && typeof supervisor.reopenIfUndelivered === "function") {
              supervisor.reopenIfUndelivered(
                questionId,
                [donePromise.then((reached) => (reached ? null : threadKey), () => threadKey)],
                answered?.answer ?? message
              );
            }
            try { supervisor.emitFleet?.("question-answered"); } catch { /* best-effort */ }
          }
        }
        return ok({ delivery: result?.delivery ?? null, state: state() });
      }
      // One thread's screen: its permission card, whether a turn runs, the
      // transcript's tail. No input.
      if (parts.length === 1 && parts[0] === "screen") {
        if (method !== "POST") return fail(405, "Use POST.");
        const body = await readObject(readBody);
        const threadKey = typeof body?.threadKey === "string" ? body.threadKey.trim() : "";
        if (!THREAD_KEY.test(threadKey)) return fail(400, "Pass a thread key from the fleet state.");
        if (typeof supervisor.screenThread !== "function") return fail(503, "Screen reads are not available.");
        const screen = await supervisor.screenThread(threadKey, sendOptions);
        return ok({ ...screen, state: state() });
      }
      // Capture a headless Chromium screenshot of an http(s) URL (used when the
      // Hub lacks a local Chromium binary and relays to a worker node).
      if (parts.length === 2 && parts[0] === "screen" && parts[1] === "website") {
        if (method !== "POST") return fail(405, "Use POST.");
        const body = await readObject(readBody);
        let parsedUrl;
        try {
          parsedUrl = validateWebsiteScreenshotUrl(body?.url);
        } catch (err) {
          return fail(400, err?.message || "Invalid website URL.");
        }
        const rawW = Number(body?.width);
        const rawH = Number(body?.height);
        const width = Number.isFinite(rawW) ? Math.max(320, Math.min(2560, Math.round(rawW))) : 1440;
        const height = Number.isFinite(rawH) ? Math.max(320, Math.min(2560, Math.round(rawH))) : 900;
        try {
          let buffer;
          try {
            buffer = await captureWebsiteScreenshot(parsedUrl.href, { width, height, timeoutMs: 25_000 });
          } catch (err) {
            if (/No local Chromium binary found/i.test(String(err?.message ?? "")) && typeof supervisor?.captureWebsiteScreenshot === "function") {
              buffer = await supervisor.captureWebsiteScreenshot(parsedUrl.href, { width, height });
            } else {
              throw err;
            }
          }
          return ok({
            ok: true,
            mimeType: "image/png",
            width,
            height,
            base64: buffer.toString("base64")
          });
        } catch (err) {
          const msg = err?.message || "Website screenshot failed.";
          if (/No local Chromium binary found/i.test(msg)) return fail(503, msg);
          return fail(502, msg);
        }
      }
      // One button of a thread's permission card (or its Resume button), by
      // exact label; stateId pins the card the caller read.
      if (parts.length === 1 && parts[0] === "click") {
        if (method !== "POST") return fail(405, "Use POST.");
        const body = await readObject(readBody);
        const threadKey = typeof body?.threadKey === "string" ? body.threadKey.trim() : "";
        const label = typeof body?.label === "string" ? body.label.trim() : "";
        const stateId = body?.stateId === undefined || body?.stateId === null ? null : String(body.stateId);
        if (!THREAD_KEY.test(threadKey)) return fail(400, "Pass a thread key from the fleet state.");
        if (!label || label.length > LABEL_MAX) return fail(400, `Label must be 1-${LABEL_MAX} characters.`);
        if (stateId !== null && !/^[0-9a-f]{16}$/.test(stateId)) return fail(400, "Bad stateId.");
        if (typeof supervisor.clickThread !== "function") return fail(503, "Clicking is not available.");
        const result = await supervisor.clickThread(threadKey, label, { ...sendOptions, stateId });
        return ok({ delivery: result?.delivery ?? null, prompt: result?.prompt ?? null, state: state() });
      }
      // The chats a quit or restart would stop right now, read live.
      if (parts.length === 3 && parts[0] === "apps" && parts[2] === "running") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (!APPS.has(parts[1])) return fail(404, "Unknown fleet route.");
        if (typeof supervisor.runningInApp !== "function") return fail(503, "App control is not available.");
        const running = await supervisor.runningInApp(parts[1]);
        if (!running) return fail(503, "Could not read which chats are running.");
        return ok({ running, state: state() });
      }
      // Open, quit or restart Conductor or the Codex app. expectRunning: the
      // chats the caller approved stopping.
      if (parts.length === 3 && parts[0] === "apps") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (!APPS.has(parts[1]) || !APP_ACTIONS.has(parts[2])) return fail(404, "Unknown fleet route.");
        const body = (await readObject(readBody)) ?? {};
        const expectRunning = Array.isArray(body.expectRunning) ? body.expectRunning.filter((key) => typeof key === "string" && THREAD_KEY.test(key)).slice(0, 50) : [];
        if (typeof supervisor.appAction !== "function") return fail(503, "App control is not available.");
        const result = await supervisor.appAction(parts[1], parts[2], { ...sendOptions, expectRunning });
        return ok({ result, state: state() });
      }
      // The owner's feedback (voice or typed): GET lists it, POST records one.
      if (parts.length === 1 && parts[0] === "feedback") {
        if (typeof supervisor.recordFeedback !== "function") return fail(503, "Feedback is not available.");
        // Everything the store keeps: a status filter must see old open items.
        if (method === "GET") return ok({ feedback: await supervisor.feedback({ limit: 500 }) });
        if (method !== "POST") return fail(405, "Use GET or POST.");
        const body = await readObject(readBody);
        if (!body) return fail(400, "Send a JSON object: { utterance, intent, target?, source? }.");
        try {
          return ok({ feedback: await supervisor.recordFeedback(body) });
        } catch (error) {
          return fail(400, String(error?.message ?? "Bad feedback.").slice(0, 200));
        }
      }
      // Self-fix runs: GET lists them,
      // POST queues one; stop and revise act on one ("all" stops every one).
      if (parts[0] === "fixes" && (parts.length === 1 || (parts.length === 3 && ["stop", "revise"].includes(parts[2])))) {
        if (typeof supervisor.queueFix !== "function") return fail(503, "Self-fix is not available.");
        if (parts.length === 1 && method === "GET") return ok({ fixes: await supervisor.fixes() });
        if (method !== "POST") return fail(405, "Use POST.");
        const body = (await readObject(readBody)) ?? {};
        try {
          if (parts.length === 1) return ok({ fix: await supervisor.queueFix(body) });
          if (!ID_PATTERN.test(parts[1])) return fail(400, "Bad fix id.");
          if (parts[2] === "stop") return ok({ stopped: await supervisor.stopFix(parts[1]) });
          const fix = await supervisor.reviseFix(parts[1], body.instructions);
          return fix ? ok({ fix }) : fail(404, "No fix with that id.");
        } catch (error) {
          return fail(400, String(error?.message ?? "Bad fix request.").slice(0, 200));
        }
      }
      // One thread, expanded: its detail (GET), or the owner's Push now,
      // Mute or Unmute of it (POST).
      if (parts[0] === "threads" && (parts.length === 2 || parts.length === 3)) {
        const threadKey = pathThreadKey(parts[1]);
        if (!threadKey) return fail(400, "Pass a thread key from the fleet state.");
        if (parts.length === 2) {
          if (method !== "GET") return fail(405, "Use GET.");
          if (typeof supervisor.threadDetail !== "function") return fail(503, "Thread details are not available.");
          const convOptions = {};
          const rawLimit = url?.searchParams?.get("limit");
          if (rawLimit !== null && rawLimit !== undefined && rawLimit !== "") {
            const parsedLimit = Number(rawLimit);
            if (Number.isInteger(parsedLimit)) {
              convOptions.limit = Math.min(200, Math.max(1, parsedLimit));
            }
          }
          const rawBefore = url?.searchParams?.get("before");
          if (typeof rawBefore === "string" && rawBefore.trim()) {
            convOptions.before = rawBefore.trim().slice(0, 128);
          }
          const hasConvOpts = Object.keys(convOptions).length > 0;
          const isAsyncThreadDetail = supervisor.threadDetail?.constructor?.name === "AsyncFunction";
          const initialThread = await (hasConvOpts
            ? supervisor.threadDetail(threadKey, convOptions)
            : supervisor.threadDetail(threadKey));
          if (!initialThread) return fail(404, "No thread with that key in the last scan.");
          const conversation = initialThread.conversation?.messages?.length && isAsyncThreadDetail
            ? initialThread.conversation
            : await (supervisor.threadConversation?.(threadKey, { ...convOptions, timeoutMs: 8_000 }));
          // Live Paseo reads may update knownThreads (e.g. idle -> running or a new reply);
          // re-read threadDetail only when local/sync so remote relays avoid double round-trips.
          const thread = initialThread.kind === "paseo" && !isAsyncThreadDetail
            ? (await (hasConvOpts
                ? supervisor.threadDetail(threadKey, convOptions)
                : supervisor.threadDetail(threadKey))) ?? initialThread
            : initialThread;
          const detail = conversation ? { ...thread, conversation } : thread;
          // Older workers append every failed/queued send after the latest
          // answer. Place receipts by time without reordering real events or
          // moving the pagination cursor onto a synthetic message.
          const messages = detail.conversation?.messages;
          if (threadKey.startsWith("coding:") && Array.isArray(messages)) {
            const receipt = m => /^(?:coding-queue|queued):/.test(m?.id ?? "");
            const queued = messages.filter(receipt);
            if (queued.length) {
              const ordered = messages.filter(m => !receipt(m));
              for (const item of queued) {
                const index = ordered.findIndex(m => Date.parse(m.at) > Date.parse(item.at));
                if (index < 0) ordered.push(item);
                else ordered.splice(index, 0, item);
              }
              return ok({ thread: { ...detail, conversation: { ...detail.conversation, messages: ordered } } });
            }
          }
          return ok({ thread: detail });
        }
        if (parts[2] === "live-events") {
          if (method !== "GET") return fail(405, "Use GET.");
          const body = (await readObject(readBody).catch(() => null)) ?? {};
          const rawAfter = url?.searchParams?.get("after") ?? body.after ?? 0;
          const after = Number.isFinite(Number(rawAfter)) ? Math.max(0, Math.floor(Number(rawAfter))) : 0;
          const rawWaitMs = url?.searchParams?.get("waitMs") ?? body.waitMs ?? 12_000;
          const waitMs = Number.isFinite(Number(rawWaitMs)) ? Math.min(20_000, Math.max(0, Math.floor(Number(rawWaitMs)))) : 12_000;
          if (!parsePaseoThreadKey(threadKey) || !supervisor.config?.paseo?.enabled) {
            return ok({ ok: true, threadKey, cursor: after, events: [], unsupported: true });
          }
          const liveHub = supervisor.paseoLiveHub ?? defaultPaseoLiveHub;
          const res = await liveHub.pollEvents(threadKey, {
            config: supervisor.config,
            after,
            waitMs
          });
          return ok(res);
        }
        if (parts[2] === "settings") {
          if (method === "GET") {
            if (typeof supervisor.paseoSessionSettings !== "function") return fail(503, "Paseo session settings are not available.");
            const result = await supervisor.paseoSessionSettings(threadKey);
            if (result?.ok) return ok({ settings: result.settings });
            const status = result?.status === "wrong-target" ? 409 : result?.status === "unavailable" ? 503 : 400;
            return fail(status, result?.detail ?? "Paseo session settings could not be read.", {
              ...(result?.status ? { code: result.status } : {}),
              settings: result?.settings ?? null
            });
          }
          if (method !== "POST") return fail(405, "Use GET or POST.");
          const body = (await readObject(readBody)) ?? {};
          if (body.confirmed !== true) return fail(403, "An explicit owner confirmation is required.");
          if (typeof supervisor.updatePaseoSessionSettings !== "function") return fail(503, "Paseo session settings are not available.");
          const result = await supervisor.updatePaseoSessionSettings(threadKey, body, sendOptions);
          if (result?.ok) return ok({ settings: result.settings, detail: result.detail });
          const status = {
            unauthorized: 403,
            "wrong-target": 409,
            "stale-target": 409,
            pending: 409,
            busy: 409,
            unsupported: 422,
            invalid: 400,
            unavailable: 503,
            failed: 502,
            unconfirmed: 502
          }[result?.status] ?? 400;
          return fail(status, result?.detail ?? "Paseo session settings were not applied.", {
            ...(result?.status ? { code: result.status } : {}),
            settings: result?.settings ?? null
          });
        }
        if (parts[2] === "file") {
          if (method !== "GET") return fail(405, "Use GET.");
          if (typeof supervisor.readThreadFile !== "function") return fail(503, "Opening chat files is not available.");
          const result = await supervisor.readThreadFile(threadKey, url?.searchParams?.get("path") ?? "");
          if (result?.ok) return ok(result);
          return fail(THREAD_FILE_HTTP_STATUS[result?.status] ?? 400, result?.detail ?? "That file could not be read.",
            { code: result?.status ?? "invalid", ...(result?.size ? { size: result.size } : {}) });
        }
        if (parts[2] === "transcript") {
          if (method !== "GET") return fail(405, "Use GET.");
          if (typeof supervisor.readChatTranscript !== "function") return fail(503, "Transcript reading is not available.");
          const limit = Number(url?.searchParams?.get("limit") ?? 20);
          if (!Number.isInteger(limit) || limit < 1 || limit > 60) return fail(400, "limit must be 1-60.");
          try {
            if (url?.searchParams?.has("handoffTo")) {
              const { draftAgentRelay } = await import("./tools.js");
              const draft = await draftAgentRelay(supervisor, threadKey, url.searchParams.get("handoffTo"));
              return ok({ draft });
            }
            const transcript = await supervisor.readChatTranscript({ key: threadKey, limit });
            return ok({ transcript });
          } catch (err) {
            const msg = String(err?.message ?? "No session found.");
            if (/no session found|could not read paseo chat/i.test(msg)) {
              return fail(404, msg.slice(0, 200));
            }
            return fail(400, msg.slice(0, 200));
          }
        }
        if (parts[2] === "organize") {
          if (method !== "POST") return fail(405, "Use POST.");
          if (typeof supervisor.organizeThread !== "function") {
            return fail(503, "Thread organization is not available.");
          }
          const body = (await readObject(readBody)) ?? {};
          const project = typeof body.project === "string" ? body.project.trim() : null;
          const theme = typeof body.theme === "string" ? body.theme.trim() : null;
          if (project && project.length > 80) return fail(400, "project must be up to 80 characters.");
          if (theme && theme.length > 80) return fail(400, "theme must be up to 80 characters.");
          try {
            const res = await supervisor.organizeThread(threadKey, { project: project || null, theme: theme || null });
            return ok(remote ? res : { ...res, state: state() });
          } catch (err) {
            return fail(400, String(err?.message ?? "Could not organize thread.").slice(0, 200));
          }
        }
        if (!THREAD_ACTIONS.has(parts[2])) return fail(404, "Unknown fleet route.");
        if (method !== "POST") return fail(405, "Use POST.");
        if (parts[2] === "push") {
          if (typeof supervisor.pushNow !== "function") return fail(503, "Push now is not available.");
          const result = await supervisor.pushNow(threadKey, sendOptions);
          return ok({ delivery: result?.delivery ?? null, action: result?.action ?? null, state: state() });
        }
        if (parts[2] === "fork") {
          if (typeof supervisor.forkThread !== "function") return fail(503, "Thread forking is not available.");
          const body = (await readObject(readBody)) ?? {};
          const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
          if (!prompt || prompt.length > 4000) return fail(400, "prompt must be 1-4000 characters.");
          const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 120) : null;
          const location = typeof body.location === "string" && ["openagi", "paseo", "auto"].includes(body.location.trim().toLowerCase())
            ? body.location.trim().toLowerCase()
            : null;
          const provider = typeof body.provider === "string" && body.provider.trim() ? body.provider.trim().slice(0, 80) : null;
          const model = typeof body.model === "string" && body.model.trim() ? body.model.trim().slice(0, 120) : null;
          const effort = typeof body.effort === "string" && body.effort.trim() ? body.effort.trim().slice(0, 40) : null;
          const isolatedWorktree = typeof body.isolatedWorktree === "boolean" ? body.isolatedWorktree : undefined;
          const rawTurns = body.forkContextTurns;
          const forkContextTurns = rawTurns !== undefined && Number.isInteger(Number(rawTurns)) && Number(rawTurns) >= 1 && Number(rawTurns) <= 20
            ? Number(rawTurns)
            : 8;
          try {
            const result = await supervisor.forkThread(threadKey, {
              prompt,
              ...(title ? { title } : {}),
              ...(location ? { location } : {}),
              ...(provider ? { provider } : {}),
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
              ...(isolatedWorktree !== undefined ? { isolatedWorktree } : {}),
              forkContextTurns
            });
            if (!result?.ok) {
              return fail(400, result?.detail ?? "Could not fork thread.", { result, state: state() });
            }
            return ok({ result, state: state() });
          } catch (err) {
            return fail(400, String(err?.message ?? "Could not fork thread.").slice(0, 200));
          }
        }
        if (parts[2] === "failover") {
          if (typeof supervisor.switchPaseoProvider !== "function") return fail(503, "Provider failover is not available.");
          const body = (await readObject(readBody)) ?? {};
          const preferredProviders = Array.isArray(body.preferredProviders)
            ? body.preferredProviders.filter((p) => typeof p === "string").slice(0, 3)
            : undefined;
          const reason = typeof body.reason === "string" ? body.reason.slice(0, 240) : null;
          const result = await supervisor.switchPaseoProvider(threadKey, { preferredProviders, reason, manual: true });
          if (!result?.ok) {
            return fail(400, result?.detail ?? "Could not switch Paseo provider.", { status: result?.status ?? "blocked", state: state() });
          }
          return ok({ result, state: state() });
        }
        if (parts[2] === "archive") {
          if (typeof supervisor.archiveThread !== "function") return fail(503, "Session archiving is not available.");
          const body = (await readObject(readBody)) ?? {};
          const result = await supervisor.archiveThread(threadKey, { confirmed: body.confirmed === true });
          if (!result?.ok) {
            return fail(result?.status === "confirmation_required" ? 409 : 400, result?.detail ?? "Could not archive coding session.", { status: result?.status ?? "blocked", state: state() });
          }
          return ok({ result, state: state() });
        }
        if (parts[2] === "unarchive") {
          if (typeof supervisor.unarchiveThread !== "function") return fail(503, "Session restore is not available.");
          const result = await supervisor.unarchiveThread(threadKey);
          if (!result?.ok) return fail(400, result?.detail ?? "Could not restore coding session.", { state: state() });
          return ok({ result, state: state() });
        }
        if (typeof supervisor.muteThread !== "function") return fail(503, "Muting is not available.");
        if (parts[2] === "unmute") return ok({ muted: (await supervisor.unmuteThread(threadKey))?.until ?? null, state: state() });
        const body = (await readObject(readBody)) ?? {};
        const hours = body.hours === undefined ? undefined : Number(body.hours);
        if (hours !== undefined && !(Number.isInteger(hours) && hours >= 1 && hours <= MUTE_HOURS_MAX)) return fail(400, `hours must be a whole number from 1 to ${MUTE_HOURS_MAX}.`);
        const muted = await supervisor.muteThread(threadKey, hours === undefined ? {} : { hours });
        return ok({ muted: muted?.until ?? null, state: state() });
      }
      if (parts.length === 2 && parts[0] === "cleanup" && parts[1] === "candidates") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.listCleanupCandidates !== "function") return fail(503, "Session cleanup listing is not available.");
        const onlyCreatedBySupervisor = ["1", "true", "yes"].includes(String(url.searchParams.get("onlyCreatedBySupervisor") ?? "").toLowerCase());
        const includeOpenPrs = ["1", "true", "yes"].includes(String(url.searchParams.get("includeOpenPrs") ?? "").toLowerCase());
        const refreshAwaiting = !["0", "false", "no"].includes(String(url.searchParams.get("refreshAwaiting") ?? "1").toLowerCase());
        const project = String(url.searchParams.get("project") ?? "").trim().slice(0, 120) || null;
        const rawIdle = url.searchParams.get("minIdleMinutes");
        const minIdleMinutes = rawIdle !== null && rawIdle !== "" && Number.isFinite(Number(rawIdle)) ? Math.max(0, Number(rawIdle)) : 10;
        const rawLimit = Number(url.searchParams.get("limit") ?? 30);
        const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 50 ? rawLimit : 30;
        const result = await supervisor.listCleanupCandidates({
          onlyCreatedBySupervisor,
          includeOpenPrs,
          refreshAwaiting,
          project,
          minIdleMinutes,
          limit
        });
        return ok(result);
      }
      if (parts.length === 2 && parts[0] === "cleanup" && parts[1] === "closeout") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.requestSessionCloseout !== "function") return fail(503, "Session close-out checks are not available.");
        const body = (await readObject(readBody)) ?? {};
        const keys = Array.isArray(body.keys) ? body.keys.filter((k) => typeof k === "string" && k.trim()).slice(0, 10) : [];
        if (keys.length === 0) return fail(400, "Provide keys: non-empty array of Paseo session keys.");
        const extraChecks = Array.isArray(body.extraChecks) ? body.extraChecks.filter((s) => typeof s === "string").slice(0, 10) : [];
        const note = typeof body.note === "string" ? body.note.slice(0, 300) : null;
        const result = await supervisor.requestSessionCloseout({ keys, extraChecks, note });
        return ok({ result, state: state() });
      }
      if (parts.length === 2 && parts[0] === "cleanup" && parts[1] === "archive") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.archiveSessions !== "function") return fail(503, "Session archiving is not available.");
        const body = (await readObject(readBody)) ?? {};
        const keys = Array.isArray(body.keys) ? body.keys.filter((k) => typeof k === "string" && k.trim()).slice(0, 20) : [];
        if (keys.length === 0) return fail(400, "Provide keys: non-empty array of Paseo session keys.");
        const action = body.action === "unarchive" ? "unarchive" : "archive";
        const result = await supervisor.archiveSessions({
          keys,
          action,
          force: body.force === true,
          requireCloseout: body.requireCloseout !== false,
          confirmed: body.confirmed === true
        });
        if (result?.status === "confirmation_required") {
          return fail(409, result.detail ?? "Confirm archiving these coding chats first.", { status: result.status, state: state() });
        }
        return ok({ result, state: state() });
      }
      if (parts.length === 2 && parts[0] === "secrets" && parts[1] === "deliver") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (typeof supervisor.deliverSecretToSession !== "function") return fail(503, "Out-of-band secret handoff is not available.");
        const body = (await readObject(readBody)) ?? {};
        const key = typeof body.key === "string" ? body.key.trim() : "";
        if (!key) return fail(400, "Provide key: target Paseo session key.");
        const secrets = Array.isArray(body.secrets) ? body.secrets : null;
        if ((!secrets || secrets.length === 0) && (typeof body.envName !== "string" || typeof body.value !== "string")) {
          return fail(400, "Provide secrets: [{ envName, value }] or envName + value.");
        }
        const result = await supervisor.deliverSecretToSession({
          key,
          ...(secrets ? { secrets } : { envName: body.envName, value: body.value }),
          instruction: typeof body.instruction === "string" ? body.instruction : null,
          queue: body.queue !== false,
          cleanupAfterUse: body.cleanupAfterUse !== false,
          allowPlaintextFallback: body.allowPlaintextFallback === true,
          confirmed: body.confirmed === true
        });
        if (result?.status === "confirmation_required") {
          return fail(409, result.detail ?? "Explicit owner confirmation is required.", { status: result.status, state: state() });
        }
        return ok({ result, state: state() });
      }
      if (parts.length === 1 && parts[0] === "organ") {
        if (method !== "GET") return fail(405, "Use GET.");
        if (typeof supervisor.organTelemetry !== "function") {
          return ok({ ok: true, enabled: false, mode: "off", streamId: null, host: null, stats: null, remote: null });
        }
        const includeRemote = !["0", "false", "no"].includes(String(url.searchParams.get("remote") ?? "1").toLowerCase());
        return ok(await supervisor.organTelemetry({ includeRemote }));
      }
      if (parts.length === 3 && parts[0] === "actions" && parts[2] === "send") {
        if (method !== "POST") return fail(405, "Use POST.");
        if (!ID_PATTERN.test(parts[1])) return fail(400, "Bad action id.");
        return await handleSend(parts[1], sendOptions);
      }
    } catch (error) {
      return routeError(method, pathname, error);
    }
    return fail(404, "Unknown fleet route.");
  };
}
