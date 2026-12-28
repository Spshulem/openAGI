import { isOwnerPrincipal } from "../owner-authority.js";
import { hasOwnerDirectiveLanguage } from "./owner-directives.js";
// Fleet stays on the coding computer. Main reaches it over the existing
// enrolled-node control channel; no owner token, shell, or arbitrary URL crosses it.
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { MODES, SUPERVISOR_PREFIX, clampText, deliveryOutcome, redactSecrets, resolveFleetConfig, shortHash, withDeliveryOutcome } from "./contracts.js";
import { flattenMessage } from "./ui-delivery.js";
import { fixRevision } from "./feedback.js";
import { FleetStore, formatSnoozeEnd, isQuestionSnoozed, snoozeUntilFor } from "./store.js";
import { THREAD_KIND_PATTERN } from './contracts.js';
import { createFleetRoute } from './routes.js';
import { assertFixAllowed, suggestionFix } from './suggestions.js';
import { outreachActions, resolveQuietTimeZone } from './notify.js';
import { classifyAsk, decisionContextFromQuestion, decisionSummary, shouldHoldForContext } from './decision-context.js';
import { buildActiveSummary, buildCatchUpSummary, buildSupervisorCard, buildSupervisorDeck, summaryCards } from './cards.js';
import { METADATA_CARD_OPS, batchActCards, normalizeBatchCardsInput, selectBatchTargetCards } from './coordinator.js';
import { isSuppressedByQuietCadence, normalizePreferences } from './preferences.js';
import { rankCombinedSearchResults, searchFleet } from './search.js';
import { INLINE_TEXT_MAX, MAX_HANDOFF_FILES, filesFingerprint, isLongTextRef, longTextFileName, longTextPointer, uploadInChunks } from './handoff-blobs.js';
import { ageFreshness, markCardEvidence, prEvidence } from './freshness.js';
import { foldTerminalOutcome, mergeCardBlocked, terminalEntry } from './terminal-prs.js';
import { scheduledPortfolioCadence } from './brief.js';
import { appendSharedThreadMessages, normalizeDecisionCards, synthesizeDecisionCardsFromProactiveText } from '../shared-conversations.js';

// How an answer's actor crosses the link to the fleet computer. The owner's
// goes as the initiator its route already takes from a main. A chat turn's
// goes in the body, where it can only lower an answer to the Supervisor's
// own (standing: it ran on an auto-approval, so the agent is told as much).
// Anything else is sent unnamed and recorded as unknown.
const RELAY_OWNER = Object.freeze({ by: 'owner', via: null });

function relayAnswerActor(actor) {
  if (actor?.by === 'owner') return { options: { actor: 'owner', actorVia: actor.via ?? null }, body: {} };
  if (actor?.by === 'supervisor-chat') return { options: {}, body: { answerActor: { by: 'supervisor-chat', ...(actor.via ? { via: actor.via } : {}), ...(actor.standing ? { standing: actor.standing } : {}) } } };
  return { options: {}, body: {} };
}

const THREAD_ROUTE = new RegExp(String.raw`^\/fleet\/api\/(state|scan|reconcile|walkthrough|mode|send|owner-directive|delivery-hold|handoff-files|screen(?:\/website)?|click|feedback|diagnose|load-balancer|analytics|organ|hooks\/turn-settled|search|search\/(index|reindex)|workspaces|hierarchy|portfolio|requests|requests\/[A-Za-z0-9_-]{1,80}\/status|ask-supervisor|catch-up\/actions|active-work|active-work\/scan|active-work\/[A-Za-z0-9_-]{1,80}\/(act|verify)|cleanup\/(candidates|closeout|archive)|secrets\/deliver|projects|projects\/[A-Za-z0-9_.%-]{1,120}|themes\/sync|dispatch|repo-status|prs\/audit|preferences|checkin-job|stall-review-job|route|tasks\/claim|sessions\/(start|lifecycle|tag)|decisions\/[A-Za-z0-9_-]{1,80}\/recompile|decisions\/backfill(?:\/[A-Za-z0-9_-]{1,80})?|cards\/batch|cards\/[A-Za-z0-9:%_-]{1,160}\/(?:act|admin-merge)|suggestions|suggestions\/[A-Za-z0-9_-]{1,80}|fixes|fixes\/[A-Za-z0-9_-]{1,80}\/(stop|revise)|apps\/(conductor|codex)\/(open|quit|restart|running)|questions\/[A-Za-z0-9_-]{1,80}|actions\/[A-Za-z0-9_-]{1,80}\/send|threads\/(?:${THREAD_KIND_PATTERN})(:|%3A)[A-Za-z0-9_.-]{1,120}(\/(push|mute|unmute|transcript|organize|archive|unarchive|settings|failover|file|live|live-events))?)$`);
const LIGHTWEIGHT_REMOTE_ROUTES = /^\/fleet\/api\/(checkin-job|stall-review-job|owner-directive|delivery-hold|load-balancer|analytics|hierarchy|search(?:\/index)?|workspaces|portfolio|active-work|suggestions|catch-up\/actions|fixes|feedback|requests(?:\/[A-Za-z0-9_-]{1,80}\/status)?|ask-supervisor|prs\/audit|repo-status|diagnose|organ|cleanup\/candidates|screen\/website|projects(?:\/[A-Za-z0-9_.%-]{1,120})?|threads\/[^/]+\/(?:transcript|organize|settings|file|live-events)|hooks\/turn-settled)$/;

// Exactly the fleet requests main may send this computer's capability. A
// worker-only fleet computer serves this same set locally
// (main-data-router.js), so both reach one FleetSupervisor.
export function isFleetCapabilityRequest(method, path) {
  if (typeof path !== 'string' || !THREAD_ROUTE.test(path)) return false;
  if (method === 'GET' || method === 'POST') return true;
  return method === 'DELETE' && /^\/fleet\/api\/projects\/[A-Za-z0-9_.%-]{1,120}$/.test(path);
}

export function createFleetCapability(supervisor) {
  // Its own route, whose bodies leave out the copy of the state (bodyState
  // in routes.js): every answer here goes to a main, which applies the
  // envelope's state below and never reads one in the body.
  const route = createFleetRoute({ supervisor, bodyState: false });
  return {
    async health() {
      return { capability: { id: 'fleet-supervisor', ready: true, operations: ['request'], detail: 'Fleet on this computer' } };
    },
    // expiresAt: the broker's deadline for this command (from its dispatch,
    // so time queued before this Mac picked it up counts): app sends end
    // inside it.
    async invoke(operation, payload, { expiresAt = null } = {}) {
      if (operation !== 'request' || !payload || !isFleetCapabilityRequest(payload.method, payload.path)) {
        throw new Error('Unsupported fleet request');
      }
      // An acknowledgement belongs to the authenticated capability envelope,
      // never to query parameters supplied to the public state route.
      if (payload.method === 'GET' && payload.path === '/fleet/api/state' && Array.isArray(payload.briefReceipts)) {
        const ids = payload.briefReceipts.slice(-30);
        supervisor.runtime?.cron?.confirmBriefDelivery?.(ids);
        supervisor.store?.removeConfirmedBriefs?.(ids);
      }
      const deadlineAt = Date.parse(expiresAt ?? '');
      const url = new URL(payload.path, 'http://localhost');
      if (payload.path === '/fleet/api/diagnose') for (const key of ['window', 'area']) {
        if (typeof payload.body?.[key] === 'string') url.searchParams.set(key, payload.body[key]);
      }
      if (payload.path === '/fleet/api/load-balancer' && payload.method === 'GET') {
        if (payload.body?.refresh !== undefined) url.searchParams.set('refresh', String(Boolean(payload.body.refresh)));
      }
      if (payload.path === '/fleet/api/organ' && payload.method === 'GET') {
        if (payload.body?.remote !== undefined) url.searchParams.set('remote', String(payload.body.remote));
      }
      if (payload.path === '/fleet/api/search') {
        if (typeof payload.body?.query === 'string') url.searchParams.set('query', payload.body.query);
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
        if (payload.body?.deep !== undefined) url.searchParams.set('deep', String(Boolean(payload.body.deep)));
        if (payload.body?.includeArchived !== undefined) url.searchParams.set('includeArchived', String(Boolean(payload.body.includeArchived)));
        if (payload.body?.includeScores !== undefined) url.searchParams.set('includeScores', String(Boolean(payload.body.includeScores)));
      }
      if (payload.path === '/fleet/api/workspaces') {
        if (typeof payload.body?.query === 'string') url.searchParams.set('query', payload.body.query);
        if (payload.body?.includeArchived !== undefined) url.searchParams.set('includeArchived', String(Boolean(payload.body.includeArchived)));
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
      }
      if (payload.path === '/fleet/api/hierarchy') {
        if (typeof payload.body?.project === 'string') url.searchParams.set('project', payload.body.project);
        if (payload.body?.includeArchived !== undefined) url.searchParams.set('includeArchived', String(Boolean(payload.body.includeArchived)));
        if (payload.body?.refresh !== undefined) url.searchParams.set('refresh', String(Boolean(payload.body.refresh)));
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
      }
      if (payload.path === '/fleet/api/portfolio') {
        if (typeof payload.body?.project === 'string') url.searchParams.set('project', payload.body.project);
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
      }
      if (payload.path === '/fleet/api/requests' && payload.method === 'GET') {
        if (typeof payload.body?.status === 'string') url.searchParams.set('status', payload.body.status);
        if (typeof payload.body?.project === 'string') url.searchParams.set('project', payload.body.project);
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
        if (payload.body?.windowDays !== undefined) url.searchParams.set('windowDays', String(payload.body.windowDays));
        if (payload.body?.fast !== undefined) url.searchParams.set('fast', String(Boolean(payload.body.fast)));
      }
      if (payload.path === '/fleet/api/ask-supervisor') {
        if (typeof payload.body?.project === 'string') url.searchParams.set('project', payload.body.project);
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
      }
      if (payload.path === '/fleet/api/sessions/lifecycle' && payload.method === 'GET') {
        if (typeof payload.body?.status === 'string') url.searchParams.set('status', payload.body.status);
        if (typeof payload.body?.host === 'string') url.searchParams.set('host', payload.body.host);
        if (typeof payload.body?.repo === 'string') url.searchParams.set('repo', payload.body.repo);
        if (typeof payload.body?.query === 'string') url.searchParams.set('query', payload.body.query);
        if (payload.body?.includeArchived !== undefined) url.searchParams.set('includeArchived', String(Boolean(payload.body.includeArchived)));
        if (payload.body?.offset !== undefined) url.searchParams.set('offset', String(payload.body.offset));
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
      }
      if (payload.path === '/fleet/api/prs/audit' && payload.method === 'GET') {
        for (const key of ['scope', 'repo', 'org', 'author', 'status', 'query']) {
          if (typeof payload.body?.[key] === 'string') url.searchParams.set(key, payload.body[key]);
        }
        if (payload.body?.onlyOrphaned !== undefined) url.searchParams.set('onlyOrphaned', String(Boolean(payload.body.onlyOrphaned)));
        if (typeof payload.body?.hasAgent === 'boolean') url.searchParams.set('hasAgent', String(payload.body.hasAgent));
        if (payload.body?.refresh !== undefined) url.searchParams.set('refresh', String(Boolean(payload.body.refresh)));
        if (payload.body?.offset !== undefined) url.searchParams.set('offset', String(payload.body.offset));
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
      }
      if (payload.path === '/fleet/api/catch-up/actions' && payload.method === 'GET') {
        if (typeof payload.body?.after === 'string') url.searchParams.set('after', payload.body.after);
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
      }
      if (payload.path === '/fleet/api/analytics' && payload.method === 'GET') {
        for (const [key, value] of Object.entries(payload.body ?? {})) {
          if (typeof value === 'string' || Number.isFinite(value)) url.searchParams.set(key, String(value));
        }
      }
      if (payload.path === '/fleet/api/active-work' && payload.method === 'GET') {
        if (typeof payload.body?.project === 'string') url.searchParams.set('project', payload.body.project);
        if (typeof payload.body?.theme === 'string') url.searchParams.set('theme', payload.body.theme);
        if (payload.body?.includeSnoozed !== undefined) url.searchParams.set('includeSnoozed', String(Boolean(payload.body.includeSnoozed)));
        if (payload.body?.includeDone !== undefined) url.searchParams.set('includeDone', String(Boolean(payload.body.includeDone)));
        if (payload.body?.verifiedOnly !== undefined) url.searchParams.set('verifiedOnly', String(Boolean(payload.body.verifiedOnly)));
        if (typeof payload.body?.verifiedSince === 'string') url.searchParams.set('verifiedSince', payload.body.verifiedSince);
        if (typeof payload.body?.verifiedAfterId === 'string') url.searchParams.set('verifiedAfterId', payload.body.verifiedAfterId);
        if (payload.body?.offset !== undefined) url.searchParams.set('offset', String(payload.body.offset));
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
      }
      if (payload.path === '/fleet/api/repo-status') {
        if (typeof payload.body?.repo === 'string') url.searchParams.set('repo', payload.body.repo);
        if (typeof payload.body?.workspace === 'string') url.searchParams.set('workspace', payload.body.workspace);
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
      }
      if (payload.path === '/fleet/api/cleanup/candidates') {
        if (payload.body?.onlyCreatedBySupervisor !== undefined) url.searchParams.set('onlyCreatedBySupervisor', String(Boolean(payload.body.onlyCreatedBySupervisor)));
        if (payload.body?.includeOpenPrs !== undefined) url.searchParams.set('includeOpenPrs', String(Boolean(payload.body.includeOpenPrs)));
        if (payload.body?.refreshAwaiting !== undefined) url.searchParams.set('refreshAwaiting', String(Boolean(payload.body.refreshAwaiting)));
        if (typeof payload.body?.project === 'string') url.searchParams.set('project', payload.body.project);
        if (payload.body?.minIdleMinutes !== undefined) url.searchParams.set('minIdleMinutes', String(payload.body.minIdleMinutes));
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
      }
      if (/^\/fleet\/api\/threads\/[^/]+\/file$/.test(payload.path) && payload.method === 'GET') {
        if (typeof payload.body?.path === 'string') url.searchParams.set('path', payload.body.path);
      }
      if (/^\/fleet\/api\/threads\/[^/]+\/transcript$/.test(payload.path)) {
        if (payload.body?.limit !== undefined) url.searchParams.set('limit', String(payload.body.limit));
        if (typeof payload.body?.handoffTo === 'string') url.searchParams.set('handoffTo', payload.body.handoffTo);
      }
      if (/^\/fleet\/api\/threads\/[^/]+$/.test(payload.path) && payload.method === 'GET') {
        if (payload.body?.limit !== undefined && payload.body?.limit !== null) url.searchParams.set('limit', String(payload.body.limit));
        if (typeof payload.body?.before === 'string' && payload.body.before.trim()) url.searchParams.set('before', payload.body.before.trim());
      }
      // GET /fleet/api/state (the main's refresh, every 30 s): the envelope
      // below is the state the main applies, so the route puts its one state
      // read there and answers with a marker body (STATE_IN_ENVELOPE in
      // routes.js) instead of a second, slimmed copy. From this route's body
      // every main reads only body.error (on a status other than 200; the
      // marker goes with 200) and body.activeWork (a fallback when the
      // envelope's activeWork is null; the state body never had that key
      // either). Otherwise an older main's request() hands the body back to
      // refresh(), whose callers drop it. So an older main applies this reply
      // exactly as before.
      // POST scan and POST mode, whose body was the state too, answer the
      // same way (stateInEnvelope): their main's tick() and setMode() drop
      // the body and read the state the envelope brought.
      // A lightweight read has no envelope state: its body is the answer.
      const kept = {};
      const stateInEnvelope = payload.lightweight !== true;
      const response = await route(payload.method, payload.path, url, async () => payload.body ?? {},
        {
          deadlineAt: Number.isFinite(deadlineAt) ? deadlineAt : null,
          remote: true,
          actor: typeof payload.actor === 'string' && payload.actor.trim() ? payload.actor.trim() : null,
          actorVia: typeof payload.actorVia === 'string' && payload.actorVia.trim() ? payload.actorVia.trim() : null,
          keepState: stateInEnvelope && payload.method === 'GET' && payload.path === '/fleet/api/state' ? kept : null,
          stateInEnvelope
        });
      if (payload.lightweight === true) {
        return { response, lightweight: true };
      }
      return {
        response,
        state: kept.state ?? supervisor.getState(),
        activeWork: typeof supervisor.getActiveWork === 'function' ? supervisor.getActiveWork() : null
      };
    }
  };
}

const REQUEST_TIMEOUT_MS = 120000;
// The fleet computer's load balancer read probes every pool account and can
// take over a minute under load (17s cold on an idle BuildBot3). A shorter
// relay deadline turns a healthy pool into "Load balancer unavailable".
// Stays below the Mac app's 90s request deadline so the hub answers first.
export const REMOTE_LOAD_BALANCER_TIMEOUT_MS = 85_000;
// A request that types into an app waits for the whole UI delivery (a Codex
// one runs 1-3 min): uiDeliveryTimeoutMs, then uiCleanupMs for clearing on
// failure and putting the owner's app back, which the driver never runs
// past. Both count from the request's start (probes, lock wait and earlier
// sends in it included), and end inside the command's expiresAt (time queued
// before the Mac picked it up included). The broker's own ceiling (dispatch
// in src/node-control.js), so the main does not report a failure for an
// answer the Mac then sends.
const DELIVERY_TIMEOUT_MS = 5 * 60 * 1000;
// Metadata-only card mutations (dismiss, defer, veto, preference, open_chat)
// update in-memory store state without driving UI/GitHub delivery.
const METADATA_CARD_TIMEOUT_MS = 30_000;
// Batch card endpoints enforce their own per-card and overall deadlines on the
// fleet computer so a stalled card never blocks the Supervisor for 5+ minutes.
const BATCH_DELIVERY_TIMEOUT_MS = 90_000;
// A click waits for the card to go; an app quit or restart for the app.
const DELIVERING = /^\/fleet\/api\/(send|click|route|dispatch|themes\/sync|tasks\/claim|sessions\/start|cleanup\/(?:closeout|archive)|secrets\/deliver|cards\/batch|cards\/[^/]+\/act|apps\/[^/]+\/[^/]+|questions\/[^/]+|actions\/[^/]+\/send|threads\/[^/]+\/(?:push|archive|unarchive|failover))$/;

function resolveFleetRequestTimeoutMs(method, reqPath, body, explicitTimeoutMs = null) {
  if (Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return Math.max(50, Math.min(DELIVERY_TIMEOUT_MS, Math.floor(explicitTimeoutMs)));
  }
  if (method !== 'POST') return REQUEST_TIMEOUT_MS;
  if (reqPath === '/fleet/api/cards/batch') {
    const op = String(body?.op ?? '').trim().toLowerCase();
    return METADATA_CARD_OPS.has(op) ? METADATA_CARD_TIMEOUT_MS : BATCH_DELIVERY_TIMEOUT_MS;
  }
  if (/^\/fleet\/api\/cards\/[^/]+\/act$/.test(reqPath)) {
    const op = String(body?.op ?? '').trim().toLowerCase();
    if (METADATA_CARD_OPS.has(op)) return METADATA_CARD_TIMEOUT_MS;
  }
  const isDelivering = DELIVERING.test(reqPath) || /^\/fleet\/api\/active-work\/[^/]+\/act$/.test(reqPath);
  return isDelivering ? DELIVERY_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
}

const FEEDBACK_OUTBOX_MAX = 200;
// Later on a fleet computer that does not say it can snooze (an older
// OpenAGI, whose card route dismisses op "defer" for good): refused here, and
// nothing is sent.
const OLD_COMPUTER_LATER = 'That computer runs an older OpenAGI; update it to use Later.';
const UNREACHED_LATER = 'Could not reach the fleet computer to check it can snooze; Later was not sent.';
const ATTEMPTS_MAX = 100;
// The node-control broker's per-command ceiling (MAX_COMMAND_BYTES in
// src/node-control.js), named here so a refused screenshot says why.
const MAX_TRANSPORT_BYTES = 256 * 1024;
// Leave room for the request envelope, actor metadata and file references.
// Large screenshots are uploaded through the chunked handoff-file route
// instead of being rejected by the command link's JSON limit.
const INLINE_IMAGE_TRANSPORT_BUDGET = MAX_TRANSPORT_BYTES - 16 * 1024;
// An owner message that never reached the computer: tried this many times in
// all, waiting these between tries. Bounded so a tool call stays short.
const SEND_ATTEMPTS = 3;
const SEND_RETRY_DELAYS_MS = [1500, 5000];
// A receipt journaled up to this long before the request started still
// counts (clocks on the two computers differ slightly).
const RECEIPT_SKEW_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function imageBytes(images) {
  return images.reduce((sum, image) => sum + (typeof image?.data === 'string' ? Buffer.byteLength(image.data, 'utf8') : 0), 0);
}

function imageDataAndMime(image) {
  let data = typeof image?.data === 'string' ? image.data.trim() : '';
  let mimeType = typeof image?.mimeType === 'string' ? image.mimeType.trim().toLowerCase() : '';
  const dataUri = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(data);
  if (dataUri) {
    if (!mimeType) mimeType = dataUri[1].toLowerCase();
    data = dataUri[2].trim();
  }
  const clean = data.replace(/\s+/g, '');
  if (!clean || !/^[A-Za-z0-9+/=_-]+$/.test(clean)) return null;
  const bytes = Buffer.from(clean, 'base64');
  if (!bytes.length) return null;
  return { bytes, mimeType: mimeType || 'application/octet-stream' };
}

function imageFileName(image, index, mimeType) {
  const raw = typeof image?.name === 'string' ? image.name.trim() : '';
  if (/^[^/\\\x00-\x1f\x7f.][^/\\\x00-\x1f\x7f]{0,158}$/.test(raw)) return raw;
  const ext = mimeType === 'image/jpeg' || mimeType === 'image/jpg' ? 'jpg'
    : mimeType === 'image/webp' ? 'webp'
      : mimeType === 'image/gif' ? 'gif' : 'png';
  return `supervisor-screenshot-${index + 1}.${ext}`;
}

function inlineImageBodyBytes({ threadKey, message, queue, images, files, relay }) {
  return Buffer.byteLength(JSON.stringify({
    threadKey, message, ...(typeof queue === 'boolean' ? { queue } : {}),
    ...(Array.isArray(images) && images.length ? { images } : {}),
    ...(Array.isArray(files) && files.length ? { files } : {}),
    ...relay
  }), 'utf8');
}

// The result a fleet computer's own receipt stands for. One that says the
// send may or may not have landed (the executor journals it failed or sent,
// unconfirmed) stays unconfirmed: never a plain failure, which could invite
// a resend, and never a confirmed send.
function fromReceipt(receipt, attempts, detail) {
  const unconfirmed = receipt.unconfirmed === true;
  const confirmed = receipt.status === 'sent' && !unconfirmed;
  return { ...(confirmed ? { reconciledAfterTimeout: true } : {}),
    delivery: { status: receipt.status, ...(unconfirmed ? { unconfirmed: true } : {}), route: receipt.route ?? null, detail,
      ...(receipt.handoffKey ? { handoffKey: receipt.handoffKey } : {}),
      actionId: receipt.id ?? null, reconciled: true, reconciledReceipt: true,
      verifiedAt: unconfirmed ? null : (receipt.finishedAt ?? receipt.at ?? null), attempts } };
}

function attemptSummary(attempt, error) {
  return error
    ? { attempt, kind: error.kind ?? 'failed', retryable: error.retryable === true, uncertain: error.uncertain === true, detail: clampText(redactSecrets(String(error.message ?? '')), 200) }
    : { attempt, kind: 'ok' };
}

// Why a request to the fleet computer failed, as one of four kinds, each
// with its own next step:
// - refused: the computer answered with its own error (a GitHub failure, a
//   chat whose delivery is off). It is up; its words are the answer.
// - too-large: the request is over the link's size limit. Never retried.
// - uncertain: the computer took it but did not answer in time; it may have
//   run, so it is reconciled against receipts, never blindly repeated.
// - unreachable: it never got there (offline, queue full). Safe to retry.
export function classifyFleetRequestError(error, { reached = false, status = null } = {}) {
  const raw = clampText(redactSecrets(String(error?.message ?? '').trim()), 200);
  if (reached) {
    return { kind: 'refused', message: raw && raw !== 'Fleet request failed' ? raw : `The fleet computer refused the request (HTTP ${status ?? 'error'}).`, retryable: false, uncertain: false };
  }
  if (/exceeded the transport limit|not serializable/i.test(raw)) {
    return { kind: 'too-large', message: `Not sent: the request is over the ${Math.round(MAX_TRANSPORT_BYTES / 1024)} KB limit of the link to the fleet computer. Retrying cannot help; send less (for example without images).`, retryable: false, uncertain: false };
  }
  // The computer took it, so it may have run (a timeout, or a failure it
  // reported after executing, such as an oversized result): reconcile
  // against its receipts, never send again.
  if (error?.nodeAcknowledged === true) {
    return { kind: 'uncertain', message: `The fleet computer took the request but ${/timed out/i.test(raw) ? 'did not answer in time' : 'reported a failure after taking it'}; it may still have run. Check its receipts before trying again.`, retryable: false, uncertain: true };
  }
  return { kind: 'unreachable', message: `Fleet computer unavailable${raw ? ` (${clampText(raw, 120)})` : ''}. Retry when it is online.`, retryable: true, uncertain: false };
}

// Hashes the fleet computer journals for an owner send of this message:
// the route's text (an image-only send gets its default line), prefixed as
// the executor types it, raw or flattened for computer-use.
function ownerMessageHashes(message, images) {
  const raw = String(message ?? '').trim();
  const text = raw || (Array.isArray(images) && images.length ? 'Please inspect the attached image(s).' : '');
  const prefixed = text.startsWith(SUPERVISOR_PREFIX) ? text : `${SUPERVISOR_PREFIX} ${text}`;
  return new Set([shortHash(prefixed), shortHash(flattenMessage(prefixed))]);
}

function queuedFeedback(entry) {
  const input = entry.input ?? {};
  return { id: entry.localId, status: 'queued', queued: true, createdAt: entry.at,
    utterance: typeof input.utterance === 'string' ? input.utterance : null, intent: input.intent ?? null, target: input.target ?? null,
    detail: 'Saved on this server; it goes to the fleet computer once that is reachable.' };
}

export class RemoteFleetSupervisor {
  isRemote = true;
  constructor({ runtime, nodeId, intervalMs = 30000, dataDir = null, sendRetryDelaysMs = SEND_RETRY_DELAYS_MS, transientTimeoutRetryDelayMs = 1500 }) {
    this.runtime = runtime;
    this.nodeId = nodeId;
    this.intervalMs = intervalMs;
    this.transientTimeoutRetryDelayMs = transientTimeoutRetryDelayMs;
    this.selfFixHub = dataDir ? new SelfFixHub({ runtime, store: new FleetStore({ dir: path.join(dataDir, "fleet-self-fix") }) }) : null;
    this.modeFile = dataDir ? path.join(dataDir, "fleet-remote-mode.json") : null;
    this.preferencesFile = dataDir ? path.join(dataDir, "fleet-remote-preferences.json") : null;
    // An optional migration seed is scoped to the selected worker, never to
    // every paired computer. Devices put their own visits ahead of this list.
    const seed = dataDir ? readJsonFile(path.join(dataDir, "fleet-migrated-recents.json"), null) : null;
    this.migratedRecents = seed?.nodeId === nodeId && Array.isArray(seed?.keys)
      ? [...new Set(seed.keys.filter(k => typeof k === 'string' && /^coding:chat_[a-zA-Z0-9_-]{1,100}$/.test(k)))].slice(0, 12)
      : [];
    // Only the fleet computer knows its mode. Until it answers, this is the
    // last mode it reported (kept across restarts), or none: never a guess.
    this.reportedMode = this.lastReportedMode();
    const cachedPrefsState = this.lastReportedPreferencesState();
    this.reportedPreferences = cachedPrefsState.preferences;
    this.lastOwnerAckAtMs = cachedPrefsState.lastOwnerAckAtMs;
    this.state = {
      mode: this.reportedMode,
      ...(this.reportedPreferences ? { preferences: this.reportedPreferences } : {}),
      ...(this.lastOwnerAckAtMs > 0 ? { lastOwnerAckAt: new Date(this.lastOwnerAckAtMs).toISOString() } : {}),
      enabled: true,
      running: false,
      lastTickAt: null,
      lastError: 'Waiting for the fleet computer',
      snapshot: null,
      questions: [],
      actions: [],
      settings: { remoteNode: nodeId }
    };
    this.refreshing = null;
    this.questionsAuthoritative = false;
    this.timer = null;
    this.pendingOutreachDecisions = new Map();
    // Glasses dismissals the computer was offline for, sent on the next refresh.
    this.pendingDismissals = new Set();
    // Feedback said while the computer was out of reach, kept here and sent
    // on the next refresh that reaches it.
    this.feedbackOutboxFile = dataDir ? path.join(dataDir, "fleet-feedback-outbox.json") : null;
    this.feedbackOutbox = this.loadFeedbackOutbox();
    this.lastEmitted = null;
    this.activeWorkSignature = null;
    this.requestSequence = 0;
    this.appliedSequence = 0;
    // Verified merges (terminal-prs.js), kept here too: a state the fleet
    // computer answered from before a merge never shows that card again.
    this.terminalPrsFile = dataDir ? path.join(dataDir, "fleet-terminal-prs.json") : null;
    this.terminalPrs = (this.terminalPrsFile ? readJsonFile(this.terminalPrsFile, null) : null) ?? {};
    this.attemptsFile = dataDir ? path.join(dataDir, "fleet-remote-attempts.json") : null;
    this.attempts = this.loadAttempts();
    this.deliveredChatNoticesFile = dataDir ? path.join(dataDir, "fleet-remote-chat-notices.json") : null;
    this.deliveredChatNoticeIds = this.loadDeliveredChatNoticeIds();
    this.deliveringChatNoticeIds = new Set();
    this.sendRetryDelaysMs = sendRetryDelaysMs;
    // What became of an owner answer the fleet computer did not take, by
    // question id, shown on its card (deliveryNote) while it stays open.
    this.answerNotes = new Map();
    this._lastStateSyncAt = 0;
    this._hierarchyCache = new Map();
    this._hierarchyInFlight = new Map();
    this._activeWorkCache = new Map();
    this._activeWorkInFlight = new Map();
    this._portfolioCache = new Map();
    this._portfolioInFlight = new Map();
    this._orgCache = null;
    this._orgInFlight = null;
    this._requestsCache = new Map();
    this._requestsInFlight = new Map();
    this._prAuditCache = new Map();
    this._prAuditInFlight = new Map();
    this._threadNodeAffinity = new Map();
    this._lbCache = null;
    this._lbRefreshPromise = null;
  }
  lastReportedMode() {
    if (!this.modeFile) return null;
    try {
      const saved = readJsonFile(this.modeFile, null);
      // Another computer's report says nothing about this one.
      return saved?.nodeId === this.nodeId && MODES.includes(saved.mode) ? saved.mode : null;
    } catch {
      return null;
    }
  }
  noteReportedMode(mode) {
    if (mode === this.reportedMode || !MODES.includes(mode)) return;
    try {
      if (this.modeFile) writeJsonAtomic(this.modeFile, { nodeId: this.nodeId, mode });
      this.reportedMode = mode;
    } catch { /* unsaved: the next report writes it */ }
  }
  lastReportedPreferencesState() {
    if (!this.preferencesFile) return { preferences: null, lastOwnerAckAtMs: 0 };
    try {
      const saved = readJsonFile(this.preferencesFile, null);
      if (saved?.nodeId !== this.nodeId) return { preferences: null, lastOwnerAckAtMs: 0 };
      const preferences = saved?.preferences && typeof saved.preferences === "object"
        ? normalizePreferences(saved.preferences)
        : null;
      const ackMs = Date.parse(String(saved?.lastOwnerAckAt ?? ""));
      return { preferences, lastOwnerAckAtMs: Number.isFinite(ackMs) && ackMs > 0 ? ackMs : 0 };
    } catch {
      return { preferences: null, lastOwnerAckAtMs: 0 };
    }
  }
  _savePreferencesCache() {
    if (!this.preferencesFile) return;
    try {
      writeJsonAtomic(this.preferencesFile, {
        nodeId: this.nodeId,
        ...(this.reportedPreferences ? { preferences: this.reportedPreferences } : {}),
        ...(this.lastOwnerAckAtMs > 0 ? { lastOwnerAckAt: new Date(this.lastOwnerAckAtMs).toISOString() } : {})
      });
    } catch { /* unsaved: the next report writes it */ }
  }
  noteReportedPreferences(prefs) {
    if (!prefs || typeof prefs !== "object") return;
    const normalized = normalizePreferences(prefs);
    if (this.reportedPreferences && JSON.stringify(normalized) === JSON.stringify(this.reportedPreferences)) return;
    this.reportedPreferences = normalized;
    this._savePreferencesCache();
  }
  noteOwnerAck(atMs = Date.now()) {
    const ts = typeof atMs === "string" ? Date.parse(atMs) : Number(atMs);
    if (!Number.isFinite(ts) || ts <= 0) return;
    if (ts > this.lastOwnerAckAtMs) {
      this.lastOwnerAckAtMs = ts;
      this.state.lastOwnerAckAt = new Date(ts).toISOString();
      this._savePreferencesCache();
    }
    this.runtime?.hubProactiveGuard?.noteOwnerActivity?.(this.lastOwnerAckAtMs);
  }
  // Folds verified outcomes into the mirror's own ledger (monotonic).
  noteTerminalPrs(entries, via = 'event') {
    if (!entries || typeof entries !== 'object') return;
    let changed = false;
    for (const [ref, entry] of Object.entries(entries)) {
      if (entry?.state !== 'MERGED') continue;
      const folded = foldTerminalOutcome(this.terminalPrs, ref, { ...entry, via });
      changed = changed || folded.changed;
    }
    if (changed && this.terminalPrsFile) {
      try { writeJsonAtomic(this.terminalPrsFile, this.terminalPrs); } catch { /* memory still holds it */ }
    }
  }

  // A merge card or question about a PR verified merged is left out.
  withoutMergedCards(state) {
    const blocked = (item) => Boolean(item?.prRef) && Boolean(
      mergeCardBlocked(this.terminalPrs, { ...item, prRef: item.prRef, kind: item.kind === 'merge_ready' ? 'ready' : item.kind, mergeAsk: item.mergeAsk === true })
      || (item.kind === 'merge_ready' && terminalEntry(this.terminalPrs, item.prRef)?.state === 'MERGED')
    );
    // A card goes with its question: a merge question shown as "CI failed"
    // or "Needs rebase" has a card kind that does not say it is a merge.
    const dropped = new Set();
    if (Array.isArray(state.questions)) {
      state.questions = state.questions.filter((q) => {
        if (!blocked(q)) return true;
        if (q?.id) dropped.add(q.id);
        return false;
      });
    }
    if (Array.isArray(state.cards)) {
      const before = state.cards.length;
      state.cards = state.cards.filter((card) => !blocked(card) && !dropped.has(card?.questionId) && !dropped.has(card?.id));
      if (state.cards.length !== before) {
        state.activeSummary = buildActiveSummary(state.snapshot, summaryCards(state.cards));
        state.catchUpSummary = buildCatchUpSummary(summaryCards(state.cards), state.activeSummary);
      }
    }
    return state;
  }

  activityEvidence(now = Date.now()) {
    const { snapshot, freshness, enabled, organization } = this.state;
    const unreachable = !this.questionsAuthoritative;
    const mirroredQuestions = unreachable ? [] : (this.state.questions ?? []);
    // Self-fix decisions live on the main server even when the fleet
    // computer is remote. Use the store's read-only activity view so expired
    // questions are omitted without mutating it, then apply the same snooze
    // filtering used by getState(). Keep them available during a fleet
    // outage; the resulting summary remains partial because mirrored
    // questions are not authoritative.
    const localQuestions = this.selfFixHub?.store?.activityQuestions?.(now)
      ?.filter((question) => !isQuestionSnoozed(question, now)) ?? [];
    const questionsById = new Map();
    for (const question of [...mirroredQuestions, ...localQuestions]) {
      if (!question?.id || mergeCardBlocked(this.terminalPrs, question)) continue;
      questionsById.set(question.id, question);
    }
    const questions = [...questionsById.values()];
    return { snapshot, questions, questionsAuthoritative: !unreachable, enabled, organization,
      freshness: freshness ? ageFreshness(freshness, { now, unreachable: unreachable ? "Fleet computer unreachable" : null }) : null,
      terminalPrs: this.terminalPrs, remote: true, unreachable };
  }

  getState() {
    const state = structuredClone(this.state);
    if (state.snapshot && this.migratedRecents.length) {
      const visible = new Set((state.snapshot.threads ?? []).map(row => row.key));
      state.snapshot.migratedRecents = this.migratedRecents.filter(key => visible.has(key));
    }
    this.withoutMergedCards(state);
    if (state.freshness) {
      const unreachable = this.questionsAuthoritative === false || /unreach|offline|not connected|timed out|waiting for the fleet computer/i.test(String(state.lastError ?? '')) ? state.lastError : null;
      state.freshness = ageFreshness(state.freshness, { now: Date.now(), unreachable });
      // The re-aged view also governs the cards: a merge card mirrored from
      // evidence that has since gone stale is not "ready now".
      // A fresh partial read (GitHub row "error", scan not stale, last good
      // check inside the window): the fleet computer already marked the
      // unread cards; the ones it read stay live until that read expires.
      const github = state.freshness.sources?.find((s) => s.id === "github") ?? null;
      const partialStillFresh = github?.status === "error" && state.freshness.status !== "stale"
        && Date.now() - (Date.parse(github.lastSuccessAt ?? "") || 0) <= (state.freshness.staleAfterMs ?? 0);
      const evidence = partialStillFresh ? null : prEvidence(state.freshness);
      if (evidence && Array.isArray(state.cards)) {
        let marked = false;
        state.cards = state.cards.map((card) => {
          if (card?.readyLive === false) return card;
          const next = markCardEvidence(card, { ...evidence, asOf: card?.evidence?.asOf ?? evidence.asOf });
          if (next !== card) marked = true;
          return next;
        });
        if (marked) state.catchUpSummary = buildCatchUpSummary(summaryCards(state.cards), state.activeSummary ?? null);
      }
    }
    this.applyAnswerNotes(state);
    state.questionsAuthoritative = this.questionsAuthoritative;
    state.modeConfirmed = this.questionsAuthoritative;
    // This main's own self-fix questions, less the ones the owner snoozed
    // (Later), listed apart as the fleet computer lists its own.
    const nowMs = Date.now();
    const localOpen = this.selfFixHub ? this.selfFixHub.store.openQuestions() : [];
    const localFixQuestions = localOpen.filter((q) => !isQuestionSnoozed(q, nowMs));
    if (this.selfFixHub) {
      state.fixes = this.selfFixHub.store.fixes();
      state.questions = [...state.questions, ...localFixQuestions];
      const localSnoozed = localOpen.filter((q) => isQuestionSnoozed(q, nowMs));
      if (localSnoozed.length) state.snoozedQuestions = [...(Array.isArray(state.snoozedQuestions) ? state.snoozedQuestions : []), ...localSnoozed];
    }
    if (!Array.isArray(state.cards)) {
      const remoteAutonomy = state.autonomy ?? null;
      Object.assign(state, buildSupervisorDeck(state, { preferences: state.preferences }));
      if (remoteAutonomy) state.autonomy = remoteAutonomy;
    } else if (localFixQuestions.length > 0) {
      const prefs = normalizePreferences(state.preferences);
      const rowsByKey = new Map((state.snapshot?.threads ?? []).filter((r) => r?.key).map((r) => [r.key, r]));
      const actions = Array.isArray(state.actions) ? state.actions : [];
      const existingIds = new Set(state.cards.flatMap((c) => [c?.id, c?.questionId].filter(Boolean)));
      const localCards = localFixQuestions
        .filter((q) => q?.id && !existingIds.has(q.id) && !isSuppressedByQuietCadence(q, prefs))
        .map((q) => {
          const { rank: _rank, ...card } = buildSupervisorCard(q, { rowsByKey, actions, prefs });
          return card;
        });
      if (localCards.length > 0) {
        const nonPref = state.cards.filter((c) => c.kind !== 'preference');
        const prefCards = state.cards.filter((c) => c.kind === 'preference');
        state.cards = [...nonPref, ...localCards, ...prefCards];
        state.activeSummary = buildActiveSummary(state.snapshot, summaryCards(state.cards));
        state.catchUpSummary = buildCatchUpSummary(summaryCards(state.cards), state.activeSummary);
      }
    }
    return state;
  }
  // A note this server keeps for a card whose answer the fleet computer did
  // not take; the computer's own note, once it has one, wins.
  applyAnswerNotes(state) {
    if (!this.answerNotes.size) return;
    const open = new Set((state.questions ?? []).map((q) => q?.id).filter(Boolean));
    for (const id of [...this.answerNotes.keys()]) if (!open.has(id)) this.answerNotes.delete(id);
    for (const q of state.questions ?? []) {
      const note = this.answerNotes.get(q?.id);
      if (note && !q.deliveryNote) q.deliveryNote = note;
    }
    for (const card of Array.isArray(state.cards) ? state.cards : []) {
      const note = this.answerNotes.get(card?.questionId) ?? this.answerNotes.get(card?.id);
      if (!note || card.deliveryNote) continue;
      card.deliveryNote = note;
      card.summary = clampText(`${note} — ${card.summary ?? ""}`, 700);
    }
  }
  // An owner answer or reply the fleet computer did not take, as a result
  // instead of a throw (which the route reports only as "Fleet supervisor
  // error"). The computer said no: refused, with its reason. It took the
  // request but its answer was lost, or it failed while handling it: the
  // answer may have reached the agent, so it is never sent again from here.
  // Out of reach: nothing was sent.
  answerNotTaken(id, answer, error, noun = 'answer', { note = true } = {}) {
    const raw = clampText(redactSecrets(String(error?.message ?? '').trim()), 200);
    const status = Number(error?.status);
    let delivery;
    if (error?.uncertain === true || (error?.reached && status >= 500)) {
      delivery = { status: 'blocked', unconfirmed: true, route: null, outcome: 'ambiguous',
        detail: error?.reached
          ? `the fleet computer failed while handling it (${raw || `HTTP ${status}`}); it may have reached the agent. Not sent again so it cannot arrive twice`
          : `${raw || 'The fleet computer took the request but did not answer in time.'} Not sent again so it cannot arrive twice` };
    } else if (error?.reached && (status === 404 || status === 409)) {
      delivery = { status: 'blocked', route: null, outcome: 'refused', detail: `the fleet computer no longer has this question open${raw ? ` (${raw})` : ''}; nothing was sent` };
    } else if (error?.reached) {
      delivery = { status: 'blocked', route: null, outcome: 'refused', detail: `the fleet computer refused it${raw ? `: ${raw}` : ''}` };
    } else {
      delivery = { status: 'blocked', route: null, outcome: 'refused', detail: raw || 'Fleet computer unavailable; nothing was sent. Retry when it is online.' };
    }
    const said = clampText(answer, 60);
    const detail = clampText(delivery.detail.replace(/[.;\s]+$/, ''), 160);
    if (note) this.answerNotes.set(id, delivery.outcome === 'ambiguous'
      ? `Your ${noun} "${said}" may have reached the agent, but it was not confirmed. It is not sent again automatically; check the chat before answering again.`
      : `Your ${noun} "${said}" was not sent: ${detail}`);
    const question = (this.getState().questions ?? []).find((q) => q?.id === id) ?? null;
    return { question, delivery };
  }
  beginOutreachDecision(id) {
    this.pendingOutreachDecisions.set(id, (this.pendingOutreachDecisions.get(id) ?? 0) + 1);
  }
  finishOutreachDecision(id) {
    const count = this.pendingOutreachDecisions.get(id) ?? 0;
    if (count <= 1) this.pendingOutreachDecisions.delete(id);
    else this.pendingOutreachDecisions.set(id, count - 1);
  }
  async request(method, path, body, { actor = null, actorVia = null, timeoutMs = null, allowFailover = true } = {}) {
    const sequence = ++this.requestSequence;
    const pollStartedAt = Date.now();
    let reached = false;
    let status = null;
    let responseBody = null;
    try {
      const effectiveTimeoutMs = resolveFleetRequestTimeoutMs(method, path, body, timeoutMs);
      // The thread already carries its questions and conversation. Serializing the
      // entire fleet on every chat poll can exhaust the node result budget.
      const hostInventory = method === 'GET'
        && (path === '/fleet/api/load-balancer' || path === '/fleet/api/sessions/lifecycle');
      const isLightweight = hostInventory || LIGHTWEIGHT_REMOTE_ROUTES.test(path)
        || (method === 'GET' && /^\/fleet\/api\/threads\/[^/]+$/.test(path));
      const payload = {
        method,
        path,
        body,
        ...(isLightweight ? { lightweight: true } : {}),
        ...(typeof actor === 'string' && actor.trim() ? { actor: actor.trim() } : {}),
        ...(typeof actorVia === 'string' && actorVia.trim() ? { actorVia: actorVia.trim() } : {})
      };
      let activeNodeId = this.nodeId;
      let result;
      try {
        // Keep receipts off the failover payload. Only the selected worker
        // can own a brief mirrored from its pending notices.
        const receipts = method === 'GET' && path === '/fleet/api/state'
          ? this.deliveredChatNoticeIds.filter(id => id.startsWith('brief:')).slice(-30).map(id => id.slice(6)) : [];
        const dispatchPayload = receipts.length ? { ...payload, briefReceipts: receipts } : payload;
        const retryableTransientTimeout = (method === 'GET' && path === '/fleet/api/state')
          || (method === 'POST' && path === '/fleet/api/scan');
        try {
          result = await this.runtime.nodeCapabilities.dispatch(this.nodeId, 'fleet-supervisor', 'request',
            dispatchPayload, { timeoutMs: effectiveTimeoutMs });
        } catch (firstErr) {
          const isUnackTimeout = firstErr?.nodeAcknowledged !== true
            && /timed out/i.test(String(firstErr?.message ?? ''));
          if (retryableTransientTimeout && isUnackTimeout) {
            if (this.transientTimeoutRetryDelayMs > 0) await sleep(this.transientTimeoutRetryDelayMs);
            result = await this.runtime.nodeCapabilities.dispatch(this.nodeId, 'fleet-supervisor', 'request',
              dispatchPayload, { timeoutMs: effectiveTimeoutMs });
          } else {
            throw firstErr;
          }
        }
      } catch (primaryErr) {
        const primaryMsg = String(primaryErr?.message ?? '');
        const primaryOffline = /selected node is not connected|no poll in|not connected/i.test(primaryMsg);
        // Pool credentials and paginated session inventories belong to one
        // computer. A healthy peer is not evidence about the selected host.
        const failoverSafe = allowFailover && primaryOffline && !hostInventory && (
          method === 'GET'
          || path === '/fleet/api/send'
          || path === '/fleet/api/sessions/start'
          || path === '/fleet/api/dispatch'
        );
        const onlinePeers = failoverSafe
          ? (this.runtime?.nodeCapabilities?.list?.('fleet-supervisor') ?? [])
              .filter((n) => n?.nodeId && n.nodeId !== this.nodeId)
          : [];
        let recovered = null;
        for (const peer of onlinePeers.slice(0, 4)) {
          try {
            const peerRes = await this.runtime.nodeCapabilities.dispatch(peer.nodeId, 'fleet-supervisor', 'request', payload, { timeoutMs: effectiveTimeoutMs });
            const peerValid = peerRes?.lightweight === true
              ? Boolean(peerRes?.response)
              : Boolean(peerRes?.state && Array.isArray(peerRes.state.questions) && Array.isArray(peerRes.state.actions));
            if (peerValid) {
              // On GET 404 (thread not on this peer), keep trying other peers before accepting.
              if (peerRes.response?.status === 404 && onlinePeers.length > 1) continue;
              activeNodeId = peer.nodeId;
              recovered = peerRes;
              break;
            }
          } catch { /* try next online peer */ }
        }
        if (recovered) {
          result = recovered;
        } else {
          if (primaryOffline) {
            const onlineSummary = onlinePeers.length
              ? ` Online peer fleet nodes tried: ${onlinePeers.map((p) => p.name || p.nodeId).join(', ')}.`
              : ' No other fleet-supervisor nodes are polling; pivot to native coding tools (list_coding_agents / coding_start_chat), direct host tools, or another online node.';
            throw new Error(`${primaryMsg}.${onlineSummary}`);
          }
          throw primaryErr;
        }
      }
      if (result?.lightweight === true && result?.response) {
        reached = true;
        status = result.response?.status ?? null;
        responseBody = result.response?.body ?? null;
        if (status !== 200) throw new Error(result.response?.body?.error || 'Fleet request failed');
        return result.response.body;
      }
      if (!result?.state || !Array.isArray(result.state.questions) || !Array.isArray(result.state.actions)) throw new Error('Invalid fleet response');
      reached = true;
      this._lastStateSyncAt = Date.now();
      // An owner merge's own answer: verified, whatever state comes next.
      const merged = result.response?.body?.result ?? result.response?.body ?? null;
      if (method === 'POST' && /^\/fleet\/api\/cards\/[^/]+\/(?:act|admin-merge)$/.test(path)
          && (merged?.status === 'merged' || merged?.status === 'already_merged') && merged?.prRef) {
        this.noteTerminalPrs({ [merged.prRef]: { state: 'MERGED', mergedAt: merged.mergedAt ?? null } }, 'live-action');
      }
      this.noteTerminalPrs(result.state.terminalPrs, 'event');
      if (sequence >= this.appliedSequence) {
        this.appliedSequence = sequence;
        this.state = { ...result.state, settings: { ...result.state.settings, remoteNode: activeNodeId } };
        this.questionsAuthoritative = true;
        this.noteReportedMode(this.state.mode);
        this.noteReportedPreferences(this.state.preferences);
        if (this.state.lastOwnerAckAt) this.noteOwnerAck(this.state.lastOwnerAckAt);
        if (this.lastOwnerAckAtMs > 0) {
          const curAck = Date.parse(String(this.state.lastOwnerAckAt ?? "")) || 0;
          if (this.lastOwnerAckAtMs > curAck) this.state.lastOwnerAckAt = new Date(this.lastOwnerAckAtMs).toISOString();
        }
        this.mirrorQuestions();
        this.mirrorPendingChatNotices(result.state.pendingChatNotices, activeNodeId);
        this.mirrorActiveWork(result.activeWork ?? result.response?.body?.activeWork ?? null);
        this.emitIfChanged();
      }
      status = result.response?.status ?? null;
      responseBody = result.response?.body ?? null;
      if (status !== 200) throw new Error(result.response?.body?.error || 'Fleet request failed');
      // Only a fresh successful state read from the selected worker counts.
      // Cached state and a different computer answering during failover do not.
      if (method === 'GET' && path === '/fleet/api/state' && activeNodeId === this.nodeId
          && sequence === this.appliedSequence && this.questionsAuthoritative) {
        this.runtime.tasks?.resumeFleetWaits?.(activeNodeId, pollStartedAt);
      }
      // A worker that sends its state only in the envelope (STATE_IN_ENVELOPE
      // in routes.js): the state read answers with the state this main now
      // holds (the newest applied, which is this reply's unless a newer read
      // landed first), as refresh() does when it serves a recent read. It is
      // the live mirror: read it, do not change it.
      if (result.response?.body?.stateInEnvelope === true && method === 'GET' && path === '/fleet/api/state') return this.state;
      return result.response.body;
    } catch (error) {
      const rawMsg = String(error?.message ?? '');
      const unsupportedRoute = (reached && status === 404 && /unknown fleet route/i.test(rawMsg))
        || /unsupported fleet request|unknown fleet route/i.test(rawMsg);
      const missingThread = reached && status === 404 && method === 'GET' && /^\/fleet\/api\/threads\/[^/]+$/.test(path);
      const closedCard = reached && status === 404 && method === 'POST' && /^\/fleet\/api\/cards\/[^/]+\/(?:act|admin-merge)$/.test(path);
      const missingActiveWork = reached && status === 404 && method === 'POST' && /^\/fleet\/api\/active-work\/[^/]+\/act$/.test(path);
      const nonOutageError = missingThread || closedCard || missingActiveWork || unsupportedRoute;
      const failure = nonOutageError
        ? { kind: 'not-found', message: rawMsg, retryable: false, uncertain: false }
        : classifyFleetRequestError(error, { reached, status });
      // Only a computer that could not be reached is an outage. One that
      // answered with its own error is up: its state was applied above.
      if (failure.kind === 'unreachable' && sequence >= this.appliedSequence) {
        this.state.lastError = failure.message;
        // A previously successful mirror is no longer authoritative after a
        // connection failure. Keep its cached rows for partial/stale display,
        // but make activity evidence and mode confirmation fail closed until
        // a later request succeeds.
        this.questionsAuthoritative = false;
      }
      // The 30 s state poll is left out: an outage would fill the log with it.
      if (!nonOutageError && !(method === 'GET' && path === '/fleet/api/state')) this.recordAttempt({ method, path, status, reached, ...failure });
      // Preserve the last snapshot/questions through connection outages, and never
      // misreport an HTTP error from an online fleet computer as an offline outage.
      const timedOut = !reached && /timed out|timeout|aborted/i.test(rawMsg);
      throw Object.assign(new Error(failure.message), {
        reached, status, unsupportedRoute, timedOut, kind: failure.kind, retryable: failure.retryable, uncertain: failure.uncertain,
        nodeAcknowledged: error?.nodeAcknowledged === true,
        // The computer's own refusal (for example a stale decision), so it
        // reaches the device as given.
        responseCode: reached && typeof responseBody?.code === 'string' ? responseBody.code : null,
        responseReason: reached && typeof responseBody?.reason === 'string' ? responseBody.reason : null,
        responseError: reached && typeof responseBody?.error === 'string' ? responseBody.error : null,
        responseSettings: reached && responseBody && typeof responseBody.settings === 'object' ? responseBody.settings : null
      });
    }
  }
  // Failed requests to the fleet computer and every delivering request's
  // outcome, newest last, kept across restarts: what went wrong on which
  // attempt, without the payload (no message text, images or tokens).
  recordAttempt({ method, path, status = null, reached = false, kind = 'ok', message = '', retryable = false, uncertain = false }) {
    const entry = {
      at: new Date().toISOString(),
      method,
      path: clampText(String(path ?? ''), 160),
      status: Number.isInteger(status) ? status : null,
      reached: reached === true,
      kind,
      retryable: retryable === true,
      uncertain: uncertain === true,
      detail: clampText(redactSecrets(String(message ?? '')), 240)
    };
    this.attempts.push(entry);
    if (this.attempts.length > ATTEMPTS_MAX) this.attempts.splice(0, this.attempts.length - ATTEMPTS_MAX);
    if (this.attemptsFile) {
      try { writeJsonAtomic(this.attemptsFile, { nodeId: this.nodeId, attempts: this.attempts }); } catch { /* the in-memory copy still answers */ }
    }
    return entry;
  }
  recentAttempts(limit = 20) {
    return this.attempts.slice(-Math.max(1, Math.min(ATTEMPTS_MAX, limit)));
  }
  loadAttempts() {
    if (!this.attemptsFile) return [];
    const saved = readJsonFile(this.attemptsFile, null);
    return saved?.nodeId === this.nodeId && Array.isArray(saved.attempts) ? saved.attempts.slice(-ATTEMPTS_MAX) : [];
  }
  // The fleet computer's own receipt for an owner message sent since
  // startedAt (its journal hashes the text as it went into the chat), or
  // null. Refreshes first: after a lost reply the last state predates it.
  // known: receipt ids that already existed when this request started. They
  // belong to earlier sends (the same short text can be sent twice on
  // purpose) and never count as this one's.
  async findSendReceipt(threadKey, message, startedAt, known = new Set(), images = null, idempotencyKey = null, files = null) {
    try { await this.refresh(); } catch { /* still unreachable: judge on what is here */ }
    // When an approval key was sent, reconcile against its persisted handoff
    // outcome first: a held offline handoff sits in `handoffs` even when the
    // executor's preliminary attempt journaled a `blocked` host-unavailable row.
    if (idempotencyKey) {
      const handoffs = Array.isArray(this.state.handoffs) ? this.state.handoffs : [];
      const handoff = handoffs.find((entry) => entry?.key === idempotencyKey) ?? null;
      if (handoff) {
        if (handoff.status === 'queued') {
          return {
            status: 'queued',
            queued: true,
            route: 'paseo-queue',
            handoffKey: handoff.key,
            detail: handoff.detail || 'Paseo session is mid-turn; queued behind the active turn and will deliver automatically once it finishes (no duplicate agent created).',
            at: handoff.updatedAt ?? handoff.createdAt ?? null
          };
        }
        if (handoff.status === 'waiting') {
          return {
            status: 'queued',
            route: 'paseo-send',
            handoffKey: handoff.key,
            detail: `${handoff.detail}. Kept as an approved handoff and sent to this same chat when its host is back; no new approval is needed. Not delivered yet.`,
            at: handoff.updatedAt ?? handoff.createdAt ?? null
          };
        }
        if (handoff.status === 'delivered') {
          return {
            status: 'sent',
            route: 'paseo-send',
            handoffKey: handoff.key,
            id: handoff.deliveredActionId ?? null,
            detail: handoff.detail ?? `already delivered for this approval at ${handoff.deliveredAt ?? handoff.updatedAt}; not sent again`,
            at: handoff.deliveredAt ?? handoff.updatedAt ?? null
          };
        }
        return {
          status: 'blocked',
          route: 'paseo-send',
          handoffKey: handoff.key,
          ...(handoff.status === 'unconfirmed' ? { unconfirmed: true } : {}),
          detail: `approved handoff ${handoff.status}: ${handoff.detail}`,
          at: handoff.updatedAt ?? null
        };
      }
    }
    // The executor journals the prefixed text it sent (flattened for
    // computer-use): either form of this exact message counts.
    const hashes = ownerMessageHashes(message, images);
    // The same words with other files (or none) are another handoff: only a
    // receipt for exactly these files settles this one.
    const wantFiles = filesFingerprint(files);
    const actions = Array.isArray(this.state.actions) ? this.state.actions : [];
    return actions.findLast((action) => action?.threadKey === threadKey
      && !known.has(action.id)
      && action.playbook === 'owner-message'
      && hashes.has(action.messageHash)
      && (action.filesHash ?? null) === wantFiles
      && (Date.parse(action.finishedAt ?? action.at ?? '') || 0) >= startedAt - RECEIPT_SKEW_MS) ?? null;
  }
  refresh({ allowStale = false } = {}) {
    const age = this._lastStateSyncAt > 0 ? (Date.now() - this._lastStateSyncAt) : Infinity;
    if (allowStale && this.questionsAuthoritative && age < 10_000) {
      return Promise.resolve(this.state);
    }
    const triggerRefresh = () => {
      if (!this.refreshing) {
        this.refreshing = this.request('GET', '/fleet/api/state')
          .then(async (body) => { await this.selfFixHub?.sync().catch(() => {}); return body; })
          .then(async (body) => { await this.replayDismissals(); return body; })
          .then(async (body) => { await this.flushFeedback(); return body; })
          .then((body) => { this.emitIfChanged(); return body; })
          .finally(() => { this.refreshing = null; });
      }
      return this.refreshing;
    };
    if (allowStale && this.questionsAuthoritative && age < 60_000) {
      triggerRefresh().catch(() => {});
      return Promise.resolve(this.state);
    }
    return triggerRefresh();
  }
  // The main's push sender listens for "fleet" like a local supervisor's
  // tick. Only a new snapshot or a changed set of open questions/cards is news.
  emitIfChanged() {
    try {
      const state = this.getState();
      const signature = JSON.stringify([
        state.mode,
        state.snapshot?.at ?? null,
        state.questions.map(q => q.id).sort(),
        (state.cards ?? []).map(c => c.id).sort(),
        this.activeWorkSignature,
        state.preferences?.autoApprove ?? null,
        state.preferences?.autoApproveCategories ?? null,
        state.preferences?.mergePolicy ?? null,
        state.preferences?.cadence ?? null,
        state.preferences?.autoSlices ?? null
      ]);
      if (signature === this.lastEmitted) return;
      this.lastEmitted = signature;
      this.runtime?.events?.emit?.("fleet", { at: state.snapshot?.at ?? null, reason: "remote-refresh", counts: state.snapshot?.counts ?? null });
    } catch { /* listeners never break a refresh */ }
  }
  async tick() {
    this._hierarchyCache.clear();
    this._activeWorkCache.clear();
    this._portfolioCache.clear();
    this._orgCache = null;
    this._lbCache = null;
    await this.request('POST', '/fleet/api/scan');
    return this.state.snapshot;
  }
  async setMode(mode, { syncAutoApprove = true } = {}) {
    if (mode === "observe") await this.selfFixHub?.stop("all");
    await this.request('POST', '/fleet/api/mode', { mode, ...(syncAutoApprove === false ? { syncAutoApprove: false } : {}) });
    return this.state.mode;
  }
  // actor: who gives the answer ({ by, via }); unnamed, the owner, as on the
  // fleet computer itself. Its route records it (relayAnswerActor).
  async answerQuestion(id, answer, { clarification = null, actor = RELAY_OWNER } = {}) {
    const relay = relayAnswerActor(actor);
    if (this.selfFixHub?.store.question(id)) {
      const out = this.selfFixHub.answer(id, answer, actor);
      this.noteOwnerAck();
      return out;
    }
    const card = this.state.questions.find(q => q.id === id);
    if (this.selfFixHub && card?.kind === 'suggestion' && answer === 'Fix it' && (card.options ?? []).includes(answer)) {
      const result = await this.respondSuggestion(card.meta?.suggestionId, answer);
      this.noteOwnerAck();
      return { question: { ...card, status: 'answered', answer }, delivery: null, fix: result?.fix ?? null };
    }
    let res;
    try {
      res = await this.request('POST', `/fleet/api/questions/${id}`, { answer, ...(clarification != null ? { clarification } : {}), ...relay.body }, relay.options);
    } catch (error) {
      return this.answerNotTaken(id, answer, error);
    }
    this.answerNotes.delete(id);
    this.noteOwnerAck();
    return res?.delivery ? { ...res, delivery: withDeliveryOutcome(res.delivery) } : res;
  }
  // replay: a dismissal that could not reach the computer is kept and sent
  // again once it is back (the glasses already dropped the question).
  async dismissQuestion(id, { replay = false } = {}) {
    if (this.selfFixHub?.store.question(id)) {
      const out = this.selfFixHub.store.dismissQuestion(id);
      this.noteOwnerAck();
      return out;
    }
    try {
      const body = await this.request('POST', `/fleet/api/questions/${id}`, { dismiss: true });
      this.pendingDismissals.delete(id);
      this.noteOwnerAck();
      return body.question;
    } catch (error) {
      if (replay && !error.reached) this.pendingDismissals.add(id);
      else this.pendingDismissals.delete(id);
      throw error;
    }
  }
  async replayDismissals() {
    for (const id of [...this.pendingDismissals]) {
      // Closed on the computer meanwhile: nothing left to dismiss.
      if (!this.state.questions.some(q => q.id === id)) { this.pendingDismissals.delete(id); continue; }
      try { await this.dismissQuestion(id, { replay: true }); } catch { /* kept if still unreachable */ }
    }
  }
  // Brings back a question the computer's review closed.
  async replyQuestion(id, reply, { actor = RELAY_OWNER } = {}) {
    const relay = relayAnswerActor(actor);
    let res;
    try {
      res = await this.request('POST', `/fleet/api/questions/${id}`, { reply, ...relay.body }, relay.options);
    } catch (error) {
      return this.answerNotTaken(id, reply, error, 'reply');
    }
    this.answerNotes.delete(id);
    this.noteOwnerAck();
    return res?.delivery ? { ...res, delivery: withDeliveryOutcome(res.delivery) } : res;
  }
  async answerWithCustomText(id, customAnswer, { actor = RELAY_OWNER } = {}) {
    const relay = relayAnswerActor(actor);
    let res;
    try {
      res = await this.request('POST', `/fleet/api/questions/${id}`, { customAnswer, ...relay.body }, relay.options);
    } catch (error) {
      return this.answerNotTaken(id, customAnswer, error, 'reply');
    }
    this.answerNotes.delete(id);
    this.noteOwnerAck();
    return res?.delivery ? { ...res, delivery: withDeliveryOutcome(res.delivery) } : res;
  }
  async reopenReviewed(id) { return (await this.request('POST', `/fleet/api/questions/${id}`, { reopen: true })).question; }
  async sendProposed(id) { return this.request('POST', `/fleet/api/actions/${id}/send`); }
  // The owner's message to one thread. A request the computer never received
  // (offline, its queue full) is sent again, at most SEND_ATTEMPTS times in
  // all; one it received but did not answer may have gone out, so its own
  // receipt decides, and with none it is reported unconfirmed, never sent
  // and never sent twice. Every attempt is in the result.
  async putHandoffFileChunk(input = {}) {
    return (await this.request('POST', '/fleet/api/handoff-files', input))?.file ?? null;
  }

  async directiveDeliveryHold({ thread, queuedAt }) {
    // POST stays on the authoritative node; GET can fail over to a peer
    // whose directive ledger is different. Never accept a cached snapshot.
    const result = await this.request('POST', '/fleet/api/delivery-hold',
      { threadKey: thread.key, queuedAt }, { actor: 'owner' });
    if (result?.hold !== null && !(typeof result?.hold === 'string' && result.hold.trim())) {
      throw new Error('Fleet did not verify the delivery policy.');
    }
    return result.hold;
  }

  async recordOwnerDirectiveTurn(input, principal) {
    if (!isOwnerPrincipal(principal)) return null;
    return this.captureOwnerDirectiveTurn(input);
  }

  async captureOwnerDirectiveTurn(input) {
    if (!hasOwnerDirectiveLanguage(input?.text)) return null;
    const { threadKey, ...sourceInput } = input;
    const body = { ...sourceInput, focusedThreadKey: sourceInput.focusedThreadKey ?? threadKey, at: sourceInput.at ?? Date.now() };
    return (await this.request('POST', '/fleet/api/owner-directive', body, { actor: 'owner' }))?.receipt ?? null;
  }

  async sendOwnerMessage(threadKey, message, { queue = undefined, images = null, idempotencyKey = null, files = null, exactThread = false, actor = null, fastAck = false } = {}) {
    // Text longer than a chat message crosses the link as a file, in chunks,
    // and the message becomes the same pointer the fleet computer would
    // write; nothing is cut or split.
    let fileRefs = Array.isArray(files) && files.length ? files.map((f) => ({ id: f.id, ...(f.name ? { name: f.name } : {}) })) : null;
    const raw = String(message ?? '').trim();
    if (raw.length > INLINE_TEXT_MAX) {
      const bytes = Buffer.from(raw, 'utf8');
      const ref = await uploadInChunks((input) => this.putHandoffFileChunk(input), bytes, { name: longTextFileName(bytes), mimeType: 'text/markdown' });
      fileRefs = [ref, ...(fileRefs ?? []).filter((f) => f.id !== ref.id)];
      message = longTextPointer(raw, ref.id);
    }
    const originalImages = Array.isArray(images) ? images : [];
    let wireImages = originalImages;
    const hasImages = originalImages.length > 0;
    // The approval's key travels with every attempt: the fleet computer
    // never carries out the same approval twice, and holds it while the
    // chat's host is offline.
    // exactThread: the fleet computer sends to this chat or refuses; it never
    // follows a provider failover to a replacement (a local-file handoff).
    const relay = relayAnswerActor(actor);
    if (hasImages && inlineImageBodyBytes({ threadKey, message, queue, images: wireImages, files: fileRefs, relay: relay.body }) > INLINE_IMAGE_TRANSPORT_BUDGET) {
      // Keep the image bytes intact and move them through the existing
      // content-addressed handoff store. Chunk uploads stay below the node
      // command limit, and the final send carries only sha256 file refs.
      const pickedFileCount = (fileRefs ?? []).filter((file) => !isLongTextRef(file)).length;
      if (originalImages.length + pickedFileCount > MAX_HANDOFF_FILES) {
        throw Object.assign(new Error(`Not sent: ${originalImages.length} screenshots exceed the ${MAX_HANDOFF_FILES}-file handoff limit. Send fewer images or a smaller combined set.`), { retryable: false, uncertain: false, kind: 'too-large' });
      }
      const uploaded = [];
      for (let index = 0; index < originalImages.length; index += 1) {
        const decoded = imageDataAndMime(originalImages[index]);
        if (!decoded) throw Object.assign(new Error(`Not sent: screenshot ${index + 1} is not a valid base64 image.`), { retryable: false, uncertain: false, kind: 'too-large' });
        const ref = await uploadInChunks(
          (input) => this.putHandoffFileChunk(input),
          decoded.bytes,
          { name: imageFileName(originalImages[index], index, decoded.mimeType), mimeType: decoded.mimeType }
        );
        uploaded.push(ref);
      }
      fileRefs = [...(fileRefs ?? []), ...uploaded];
      wireImages = null;
    }
    const body = { threadKey, message, ...(typeof queue === 'boolean' ? { queue } : {}), ...(wireImages?.length ? { images: wireImages } : {}), ...(fileRefs ? { files: fileRefs } : {}), ...(idempotencyKey ? { idempotencyKey } : {}), ...(exactThread === true ? { exactThread: true } : {}), ...(fastAck === true ? { fastAck: true } : {}), ...relay.body };
    const startedAt = Date.now();
    const known = new Set((Array.isArray(this.state.actions) ? this.state.actions : []).map((action) => action?.id).filter(Boolean));
    const attempts = [];
    for (let attempt = 1; ; attempt += 1) {
      try {
        const result = await this.request('POST', '/fleet/api/send', body, relay.options);
        const delivery = result?.delivery ?? null;
        this.recordAttempt({ method: 'POST', path: '/fleet/api/send', status: 200, reached: true, kind: delivery?.status === 'sent' ? 'ok' : 'delivery-' + String(delivery?.status ?? 'unknown'), message: delivery?.detail ?? '' });
        return attempts.length && delivery ? { ...result, delivery: { ...delivery, attempts: [...attempts, attemptSummary(attempt, null)] } } : result;
      } catch (error) {
        attempts.push(attemptSummary(attempt, error));
        if (error.uncertain) {
          const receipt = await this.findSendReceipt(threadKey, message, startedAt, known, wireImages, idempotencyKey, fileRefs);
          if (receipt) return fromReceipt(receipt, attempts, `${clampText(receipt.detail ?? '', 220)} (the fleet computer's receipt; its reply to this request was lost)`);
          return { delivery: { status: 'unknown', unconfirmed: true, route: null,
            detail: 'the fleet computer took the message but did not answer in time and has no receipt for it yet; not sent again so it cannot arrive twice. Check fleet_thread receipts before resending.',
            attempts } };
        }
        if (error.kind === 'too-large' && hasImages) {
          throw Object.assign(new Error(`Not sent: with its ${originalImages.length} image(s) (about ${Math.round(imageBytes(originalImages) / 1024)} KB) this message is over the ${Math.round(MAX_TRANSPORT_BYTES / 1024)} KB limit of the link to the fleet computer, and the screenshots could not be uploaded as handoff files. Retrying cannot help until the images are smaller or the fleet computer is reachable.`),
            { reached: false, status: null, kind: 'too-large', retryable: false, uncertain: false, attempts });
        }
        if (!error.retryable || attempt >= SEND_ATTEMPTS) {
          error.attempts = attempts;
          if (attempt > 1) error.message = `${error.message} (${attempt} attempts)`;
          throw error;
        }
        // It never reached the computer, so nothing went out; but if an
        // earlier reply was lost, its receipt says so before sending again.
        await sleep(this.sendRetryDelaysMs[attempt - 1] ?? this.sendRetryDelaysMs.at(-1) ?? 0);
        const receipt = await this.findSendReceipt(threadKey, message, startedAt, known, wireImages, idempotencyKey, fileRefs);
        // A send that may have landed (or was persisted as a held handoff) is not sent again either.
        if (receipt && (receipt.status === 'sent' || receipt.status === 'queued' || receipt.unconfirmed === true)) {
          return fromReceipt(receipt, attempts, clampText(receipt.detail ?? '', 220));
        }
      }
    }
  }
  async reconcileOpenQuestions({ force = false } = {}) { return (await this.request('POST', '/fleet/api/reconcile', { force: force === true })).result; }
  async screenThread(threadKey) {
    const { state: _state, ...screen } = await this.request('POST', '/fleet/api/screen', { threadKey });
    return screen;
  }
  async captureWebsiteScreenshot(url, { width = 1440, height = 900 } = {}) {
    const res = await this.request('POST', '/fleet/api/screen/website', { url, width, height });
    if (!res?.base64 || typeof res.base64 !== 'string') {
      throw new Error('Remote website screenshot returned no image data.');
    }
    return Buffer.from(res.base64, 'base64');
  }
  async clickThread(threadKey, label, { stateId = null } = {}) {
    const body = await this.request('POST', '/fleet/api/click', { threadKey, label, ...(stateId ? { stateId } : {}) });
    return { delivery: body.delivery ?? null, prompt: body.prompt ?? null };
  }
  // Feedback and self-fix requests live with the fleet, on the computer.
  async recordFeedback(input) {
    try {
      return (await this.request('POST', '/fleet/api/feedback', input)).feedback;
    } catch (error) {
      // The computer answered and refused it: that is the answer. Out of
      // reach: keep it here instead of losing the owner's words.
      if (error.reached || !this.feedbackOutboxFile) throw error;
      const entry = { localId: `fb_local_${randomUUID().replace(/-/g, '').slice(0, 16)}`, input, at: new Date().toISOString() };
      this.feedbackOutbox = [...this.feedbackOutbox, entry].slice(-FEEDBACK_OUTBOX_MAX);
      this.saveFeedbackOutbox();
      return queuedFeedback(entry);
    }
  }
  async feedback() {
    const sent = (await this.request('GET', '/fleet/api/feedback')).feedback ?? [];
    return [...this.feedbackOutbox.map(queuedFeedback).reverse(), ...sent];
  }
  loadFeedbackOutbox() {
    if (!this.feedbackOutboxFile) return [];
    try {
      const saved = readJsonFile(this.feedbackOutboxFile, null);
      return Array.isArray(saved?.entries) ? saved.entries.filter(e => e?.localId && e.input && typeof e.input === 'object') : [];
    } catch {
      return [];
    }
  }
  saveFeedbackOutbox() {
    if (!this.feedbackOutboxFile) return;
    try { writeJsonAtomic(this.feedbackOutboxFile, { entries: this.feedbackOutbox }); } catch { /* kept in memory; the next save writes it */ }
  }
  // Oldest first; stops at the first one the computer cannot be reached for.
  async flushFeedback() {
    for (const entry of [...this.feedbackOutbox]) {
      try {
        await this.request('POST', '/fleet/api/feedback', entry.input);
      } catch (error) {
        // Kept for later unless the computer refused it as invalid (4xx):
        // out of reach, or a 5xx, may work next time.
        if (!error.reached || !(error.status >= 400 && error.status < 500)) break;
      }
      this.feedbackOutbox = this.feedbackOutbox.filter(e => e.localId !== entry.localId);
      this.saveFeedbackOutbox();
    }
  }
  async diagnose(options = {}) { return this.request('GET', '/fleet/api/diagnose', options); }
  // The fleet computer keeps the records; this server adds its own approval
  // receipts and budget meter (routes.js). Another computer's history is not
  // this one's, so an offline computer is an error, never a substitute.
  async analytics({ days, project, repo, items = null } = {}) {
    return this.request('GET', '/fleet/api/analytics', { days, project, repo, ...(items ? { view: 'items', ...items } : {}) }, { timeoutMs: 25_000, allowFailover: false });
  }
  async loadBalancer(options = {}) {
    const forceRefresh = Boolean(options?.forceRefresh ?? options?.refresh);
    if (forceRefresh) this._lbCache = null;
    const now = Date.now();
    const age = this._lbCache ? (now - this._lbCache.at) : Infinity;
    if (!forceRefresh && this._lbCache && age < 20_000) {
      return this._lbCache.body;
    }
    const fetchFresh = () => {
      if (!this._lbRefreshPromise || forceRefresh) {
        const p = this.request('GET', '/fleet/api/load-balancer', { refresh: forceRefresh }, { timeoutMs: REMOTE_LOAD_BALANCER_TIMEOUT_MS })
          .then((body) => {
            if (!Array.isArray(body?.providers) && !Array.isArray(body?.accounts)) throw new Error('Invalid fleet load balancer response');
            if (this._lbRefreshPromise === p) {
              this._lbCache = { at: Date.now(), body };
            }
            return body;
          })
          .catch((error) => {
            if (this._lbRefreshPromise === p) this._lbCache = null;
            throw error;
          })
          .finally(() => {
            if (this._lbRefreshPromise === p) this._lbRefreshPromise = null;
          });
        this._lbRefreshPromise = p;
      }
      return this._lbRefreshPromise;
    };
    if (!forceRefresh && this._lbCache && age < 90_000) {
      fetchFresh().catch(() => {});
      return this._lbCache.body;
    }
    return fetchFresh();
  }
  async onCodingTurnSettled(event) {
    if (!event || typeof event !== 'object') return { ok: false, ignored: true };
    try {
      return await this.request('POST', '/fleet/api/hooks/turn-settled', event, { timeoutMs: 15_000 });
    } catch {
      return { ok: false, deferred: true };
    }
  }
  async searchThreads(options = {}) {
    const limit = Number.isInteger(options?.limit) ? options.limit : 20;
    const peerNodes = (this.runtime?.nodeCapabilities?.list?.('fleet-supervisor') ?? [])
      .filter((n) => n?.nodeId && n.nodeId !== this.nodeId && typeof this.runtime?.nodeCapabilities?.dispatch === 'function');
    const fetchLimit = peerNodes.length > 0 ? Math.min(50, Math.max(limit, 30)) : limit;
    const fetchOptions = {
      ...options,
      limit: fetchLimit,
      ...(peerNodes.length > 0 ? { includeScores: true } : {})
    };
    const timeoutMs = options?.deep === true ? 18_000 : 12_000;
    const peerTimeoutMs = options?.deep === true ? 12_000 : 6_000;
    const peerGraceAfterPrimaryMs = options?.deep === true ? 2_500 : 500;
    this._searchPeerBreakers ??= new Map();
    const nowMs = Date.now();
    const healthyPeerNodes = [];
    const isTimeoutErr = (err) => /timeout|timed out|abort/i.test(String(err?.message ?? err ?? ''));
    const coverage = {
      primaryNodeId: this.nodeId ?? 'primary',
      nodesQueried: [this.nodeId ?? 'primary'],
      nodesSucceeded: [],
      nodesTimedOut: [],
      nodesFailed: []
    };
    for (const peer of peerNodes.slice(0, 4)) {
      const br = this._searchPeerBreakers.get(peer.nodeId);
      if (br && br.openUntil > nowMs) {
        coverage.nodesTimedOut.push(peer.nodeId);
      } else {
        healthyPeerNodes.push(peer);
      }
    }
    const recordPeerResult = (nodeId, outcome) => {
      if (outcome === 'ok') {
        this._searchPeerBreakers.delete(nodeId);
      } else if (outcome === 'timeout') {
        const prev = this._searchPeerBreakers.get(nodeId) ?? { failures: 0, openUntil: 0 };
        const failures = prev.failures + 1;
        this._searchPeerBreakers.set(nodeId, {
          failures,
          openUntil: failures >= 2 ? Date.now() + 60_000 : 0
        });
      }
    };
    let primaryRes = null;
    let primaryError = null;
    let primaryDone = false;
    let primarySettledResolve = null;
    const primarySettled = new Promise((resolve) => { primarySettledResolve = resolve; });
    const allowPrimaryFailover = peerNodes.length === 0;
    const primaryPromise = (async () => {
      try {
        primaryRes = await this.request('GET', '/fleet/api/search', fetchOptions, { timeoutMs, allowFailover: allowPrimaryFailover });
        for (const item of primaryRes?.scoredResults ?? primaryRes?.results ?? []) {
          this._rememberThreadOwner(item?.key, this.nodeId);
        }
        coverage.nodesSucceeded.push(this.nodeId ?? 'primary');
      } catch (error) {
        if (error.unsupportedRoute || error.status === 404) {
          if (!this.questionsAuthoritative) await this.request('GET', '/fleet/api/state', null, { allowFailover: allowPrimaryFailover }).catch(() => {});
          if (this.questionsAuthoritative) this.state.lastError = null;
          primaryRes = searchFleet(this.getState(), { natural: true, ...fetchOptions });
          coverage.nodesSucceeded.push(this.nodeId ?? 'primary');
        } else if (peerNodes.length === 0 || (error.reached && error.status === 400)) {
          if (isTimeoutErr(error)) coverage.nodesTimedOut.push(this.nodeId ?? 'primary');
          else coverage.nodesFailed.push(this.nodeId ?? 'primary');
          throw error;
        } else {
          primaryError = error;
          if (isTimeoutErr(error)) coverage.nodesTimedOut.push(this.nodeId ?? 'primary');
          else coverage.nodesFailed.push(this.nodeId ?? 'primary');
        }
      } finally {
        primaryDone = true;
        primarySettledResolve?.();
      }
    })();

    if (peerNodes.length === 0) {
      await primaryPromise;
      return {
        ...primaryRes,
        results: (primaryRes?.results ?? []).slice(0, limit),
        searchCoverage: coverage
      };
    }

    // Fan out to peer nodes IN PARALLEL with the primary hub search using a
    // bounded budget so one slow/offline peer can never stall Command-K Deep Search.
    let finalized = false;
    let peerResponded = false;
    const peerItemsByNode = healthyPeerNodes.map((peer) => {
      coverage.nodesQueried.push(peer.nodeId);
      const task = (async () => {
        try {
          const res = await this.runtime.nodeCapabilities.dispatch(
            peer.nodeId,
            'fleet-supervisor',
            'request',
            { method: 'GET', path: '/fleet/api/search', body: fetchOptions },
            { timeoutMs: peerTimeoutMs }
          );
          if (res?.response?.status === 200 && Array.isArray(res.response.body?.results)) {
            peerResponded = true;
            recordPeerResult(peer.nodeId, 'ok');
            if (!finalized) coverage.nodesSucceeded.push(peer.nodeId);
            const peerItems = res.response.body.scoredResults ?? res.response.body.results;
            for (const item of peerItems) {
              this._rememberThreadOwner(item?.key, peer.nodeId);
            }
            return peerItems;
          }
          if (res?.response?.status !== 404 && !res?.unsupportedRoute) {
            if (!finalized) coverage.nodesFailed.push(peer.nodeId);
            return [];
          }
        } catch (err) {
          // Only fall back to /fleet/api/state for legacy nodes that don't expose
          // /fleet/api/search — never burn another timeout when a peer already timed out.
          const msg = String(err?.message ?? '');
          if (/timeout|timed out|abort/i.test(msg)) {
            recordPeerResult(peer.nodeId, 'timeout');
            if (!finalized && !coverage.nodesTimedOut.includes(peer.nodeId)) coverage.nodesTimedOut.push(peer.nodeId);
            return [];
          }
        }
        try {
          const stateRes = await this.runtime.nodeCapabilities.dispatch(
            peer.nodeId,
            'fleet-supervisor',
            'request',
            { method: 'GET', path: '/fleet/api/state' },
            { timeoutMs: Math.min(4000, peerTimeoutMs) }
          );
          if (stateRes?.state) {
            peerResponded = true;
            recordPeerResult(peer.nodeId, 'ok');
            if (!finalized) coverage.nodesSucceeded.push(peer.nodeId);
            const peerItems = searchFleet(stateRes.state, { natural: true, ...fetchOptions, includeScores: true }).scoredResults
              ?? searchFleet(stateRes.state, { natural: true, ...fetchOptions }).results;
            for (const item of peerItems) {
              this._rememberThreadOwner(item?.key, peer.nodeId);
            }
            return peerItems;
          }
        } catch (err) {
          if (isTimeoutErr(err)) {
            recordPeerResult(peer.nodeId, 'timeout');
            if (!finalized && !coverage.nodesTimedOut.includes(peer.nodeId)) coverage.nodesTimedOut.push(peer.nodeId);
          } else if (!finalized) {
            coverage.nodesFailed.push(peer.nodeId);
          }
        }
        return [];
      })();
      return { peer, task };
    });

    const peerPromise = Promise.all(peerItemsByNode.map((p) => p.task));
    let peerLists;
    if (healthyPeerNodes.length === 0) {
      await primaryPromise;
      peerLists = [];
    } else {
      let graceTimer = null;
      const hedgedPeers = primarySettled.then(async () => {
        if (primaryError) return await peerPromise;
        const settled = peerItemsByNode.map(() => false);
        const results = peerItemsByNode.map(() => []);
        const wrapped = peerItemsByNode.map((entry, idx) => entry.task.then((items) => {
          settled[idx] = true;
          results[idx] = items;
        }));
        await Promise.race([
          Promise.all(wrapped),
          new Promise((resolve) => {
            graceTimer = setTimeout(resolve, peerGraceAfterPrimaryMs);
            graceTimer.unref?.();
          })
        ]);
        if (graceTimer) clearTimeout(graceTimer);
        for (let i = 0; i < peerItemsByNode.length; i += 1) {
          if (!settled[i]) {
            const nid = peerItemsByNode[i].peer.nodeId;
            if (!coverage.nodesTimedOut.includes(nid)) coverage.nodesTimedOut.push(nid);
            recordPeerResult(nid, 'timeout');
          }
        }
        return results;
      });
      [, peerLists] = await Promise.all([primaryPromise, hedgedPeers]);
    }
    finalized = true;

    if (primaryError && !peerResponded) {
      if (coverage.nodesTimedOut.length > 0 && !/timed? out/i.test(String(primaryError?.message ?? ''))) {
        primaryError.message = `${primaryError.message} (timed out nodes: ${coverage.nodesTimedOut.join(', ')})`;
      }
      throw primaryError;
    }

    let fallbackCachedResults = [];
    if (primaryError && this.questionsAuthoritative) {
      try {
        fallbackCachedResults = searchFleet(this.getState(), { natural: true, ...fetchOptions, includeScores: true }).scoredResults ?? [];
      } catch (err) {
        if (/Query must be|Limit must be/i.test(String(err?.message ?? ''))) throw err;
      }
    } else if (primaryError) {
      searchFleet({ snapshot: { threads: [] } }, { natural: true, ...fetchOptions });
    }

    const ranked = rankCombinedSearchResults(
      [...(primaryRes?.scoredResults ?? primaryRes?.results ?? fallbackCachedResults), ...peerLists.flat()],
      options?.query ?? ''
    );
    const incompleteNodes = [...new Set([...coverage.nodesTimedOut, ...coverage.nodesFailed])];
    const warning = incompleteNodes.length > 0
      ? `Partial search coverage: ${incompleteNodes.join(', ')} did not respond (${coverage.nodesTimedOut.length ? 'timeout' : 'unavailable'}). Do not guess missing items from stale context.`
      : null;
    const { scoredResults: _droppedScores, ...cleanPrimary } = primaryRes ?? {};
    return {
      query: String(options?.query ?? '').trim(),
      scannedAt: primaryRes?.scannedAt ?? this.state.snapshot?.at ?? null,
      scope: primaryRes?.scope ?? 'Peer fleet search (primary fleet computer offline).',
      ...cleanPrimary,
      results: ranked.slice(0, limit),
      total: ranked.length,
      searchCoverage: coverage,
      ...(incompleteNodes.length > 0 ? { partial: true, warning } : {}),
      ...(primaryError ? { partial: true, primaryError: primaryError.message } : {})
    };
  }
  async getSearchIndexStats() { return this.request('GET', '/fleet/api/search/index'); }
  async organTelemetry({ includeRemote = true } = {}) {
    return this.request('GET', '/fleet/api/organ', { remote: includeRemote ? '1' : '0' });
  }
  async reindexSearchIndex(options = {}) { return this.request('POST', '/fleet/api/search/reindex', options); }
  async updatePreferences(input = {}, options = {}) {
    return (await this.request('POST', '/fleet/api/preferences', input, {
      actor: options?.by ?? null,
      actorVia: options?.via ?? null
    })).preferences;
  }
  // The "Supervisor check-in" schedule belongs to the fleet computer, whose
  // supervisor runs it: its prompt, pause, interval, run-now and run history
  // are read and changed there.
  async checkinJob() { return (await this.request('GET', '/fleet/api/checkin-job')).job ?? null; }
  async updateCheckinJob(input = {}, options = {}) {
    return (await this.request('POST', '/fleet/api/checkin-job', input, {
      actor: options?.by ?? null,
      actorVia: options?.via ?? null
    })).job ?? null;
  }
  // The "Supervisor stalled-session review" schedule is the fleet computer's
  // too: its prompt is the owner's instruction for reading the sessions that
  // computer owns, so it is read and changed there.
  async stallReviewJob() { return (await this.request('GET', '/fleet/api/stall-review-job')).job ?? null; }
  async updateStallReviewJob(input = {}, options = {}) {
    return (await this.request('POST', '/fleet/api/stall-review-job', input, {
      actor: options?.by ?? null,
      actorVia: options?.via ?? null
    })).job ?? null;
  }
  async listWorkspaces(input = {}) { return this.request('GET', '/fleet/api/workspaces', input); }
  async getHierarchy(input = {}) {
    const force = input?.refresh === true;
    const key = JSON.stringify({
      project: input?.project ?? null,
      includeArchived: Boolean(input?.includeArchived),
      limit: input?.limit ?? 40
    });
    const now = Date.now();
    const cached = this._hierarchyCache.get(key);
    const age = cached ? (now - cached.at) : Infinity;
    if (!force && cached && age < 30_000) {
      return cached.body;
    }
    const fetchFresh = () => {
      if (!force) {
        const existing = this._hierarchyInFlight.get(key);
        if (existing) return existing;
      }
      const promise = this.request('GET', '/fleet/api/hierarchy', input)
        .then((body) => {
          if (body && typeof body === 'object') {
            this._hierarchyCache.set(key, { at: Date.now(), body });
            while (this._hierarchyCache.size > 16) {
              const oldest = this._hierarchyCache.keys().next().value;
              if (oldest === undefined) break;
              this._hierarchyCache.delete(oldest);
            }
          }
          return body;
        })
        .catch((err) => {
          const fallback = this._hierarchyCache.get(key);
          if (!force && fallback && (Date.now() - fallback.at) < 15 * 60_000) {
            return fallback.body;
          }
          throw err;
        })
        .finally(() => {
          if (this._hierarchyInFlight.get(key) === promise) {
            this._hierarchyInFlight.delete(key);
          }
        });
      if (!force) this._hierarchyInFlight.set(key, promise);
      return promise;
    };
    if (!force && cached && age < 5 * 60_000) {
      fetchFresh().catch(() => {});
      return cached.body;
    }
    return fetchFresh();
  }
  async getPortfolio(input = {}) {
    const cacheKey = JSON.stringify({
      project: typeof input?.project === 'string' && input.project.trim() ? input.project.trim() : null,
      limit: input?.limit ?? 60
    });
    const now = Date.now();
    const cached = this._portfolioCache.get(cacheKey);
    const age = cached ? (now - cached.at) : Infinity;
    const fetchFresh = () => {
      const existing = this._portfolioInFlight.get(cacheKey);
      if (existing) return existing;
      const promise = this.request('GET', '/fleet/api/portfolio', input)
        .then((body) => {
          if (body && typeof body === 'object') {
            this._portfolioCache.set(cacheKey, { at: Date.now(), body });
            while (this._portfolioCache.size > 12) {
              const oldest = this._portfolioCache.keys().next().value;
              if (oldest === undefined) break;
              this._portfolioCache.delete(oldest);
            }
          }
          return body;
        })
        .catch((err) => {
          const fallback = this._portfolioCache.get(cacheKey);
          if (fallback && (Date.now() - fallback.at) < 15 * 60_000) {
            return fallback.body;
          }
          throw err;
        })
        .finally(() => {
          if (this._portfolioInFlight.get(cacheKey) === promise) {
            this._portfolioInFlight.delete(cacheKey);
          }
        });
      this._portfolioInFlight.set(cacheKey, promise);
      return promise;
    };
    if (cached && age < 15_000) {
      return cached.body;
    }
    if (cached && age < 60_000) {
      fetchFresh().catch(() => {});
      return cached.body;
    }
    return fetchFresh();
  }
  async getRequestsFast(input = {}) {
    const cacheKey = JSON.stringify({
      status: typeof input?.status === 'string' ? input.status.trim().toLowerCase() : null,
      project: typeof input?.project === 'string' ? input.project.trim().toLowerCase() : null,
      windowDays: Number.isInteger(input?.windowDays) ? input.windowDays : 14,
      limit: Number.isInteger(input?.limit) ? input.limit : 250
    });
    const now = Date.now();
    const cached = this._requestsCache.get(cacheKey);
    const age = cached ? now - cached.at : Infinity;
    const fetchFresh = () => {
      const existing = this._requestsInFlight.get(cacheKey);
      if (existing) return existing;
      const promise = this.request('GET', '/fleet/api/requests', { ...input, fast: true }, { timeoutMs: 25_000 })
        .then((body) => {
          this._requestsCache.set(cacheKey, { at: Date.now(), body });
          while (this._requestsCache.size > 12) {
            const oldest = this._requestsCache.keys().next().value;
            if (oldest === undefined) break;
            this._requestsCache.delete(oldest);
          }
          return body;
        })
        .catch((err) => {
          const fallback = this._requestsCache.get(cacheKey);
          if (fallback && Date.now() - fallback.at < 15 * 60_000) {
            return fallback.body;
          }
          throw err;
        })
        .finally(() => {
          if (this._requestsInFlight.get(cacheKey) === promise) {
            this._requestsInFlight.delete(cacheKey);
          }
        });
      this._requestsInFlight.set(cacheKey, promise);
      return promise;
    };
    if (cached && age < 30_000) return cached.body;
    if (cached && age < 5 * 60_000) {
      fetchFresh().catch(() => {});
      return cached.body;
    }
    return fetchFresh();
  }
  async getRequests(input = {}) {
    if (input?.fast === false) {
      return this.request('GET', '/fleet/api/requests', input, { timeoutMs: 30_000 });
    }
    return this.getRequestsFast(input);
  }
  async updateRequestStatus(id, input = {}) {
    const out = await this.request('POST', `/fleet/api/requests/${encodeURIComponent(id)}/status`, input);
    this._requestsCache.clear();
    return out;
  }
  async getSupervisorWork(input = {}) { return this.request('GET', '/fleet/api/ask-supervisor', input); }
  async getOrganization() {
    const now = Date.now();
    const cached = this._orgCache;
    const age = cached ? (now - cached.at) : Infinity;
    const fetchFresh = () => {
      if (this._orgInFlight) return this._orgInFlight;
      const promise = this.request('GET', '/fleet/api/projects')
        .then((body) => {
          const org = body?.organization ?? null;
          if (org && typeof org === 'object') {
            this._orgCache = { at: Date.now(), org };
          }
          return org;
        })
        .catch((err) => {
          if (this._orgCache && (Date.now() - this._orgCache.at) < 15 * 60_000) {
            return this._orgCache.org;
          }
          throw err;
        })
        .finally(() => {
          if (this._orgInFlight === promise) {
            this._orgInFlight = null;
          }
        });
      this._orgInFlight = promise;
      return promise;
    };
    if (cached && age < 30_000) {
      return cached.org;
    }
    if (cached && age < 120_000) {
      fetchFresh().catch(() => {});
      return cached.org;
    }
    return fetchFresh();
  }
  async upsertProject(input = {}) {
    const out = await this.request('POST', '/fleet/api/projects', input);
    if (out?.organization) this.state.organization = out.organization;
    this._hierarchyCache.clear();
    this._activeWorkCache.clear();
    this._portfolioCache.clear();
    this._orgCache = null;
    return { project: out?.project ?? null, organization: out?.organization ?? this.state.organization ?? null };
  }
  async upsertProjects(projects = []) {
    const out = await this.request('POST', '/fleet/api/projects', { projects });
    if (out?.organization) this.state.organization = out.organization;
    this._hierarchyCache.clear();
    this._activeWorkCache.clear();
    this._portfolioCache.clear();
    this._orgCache = null;
    return { projects: Array.isArray(out?.projects) ? out.projects : [], organization: out?.organization ?? this.state.organization ?? null };
  }
  async deleteProject(projectId) {
    const out = await this.request('DELETE', `/fleet/api/projects/${encodeURIComponent(projectId)}`);
    if (out?.organization) this.state.organization = out.organization;
    this._hierarchyCache.clear();
    this._activeWorkCache.clear();
    this._portfolioCache.clear();
    this._orgCache = null;
    return { deleted: Boolean(out?.deleted), organization: out?.organization ?? this.state.organization ?? null };
  }
  async organizeThread(threadKey, input = {}) {
    const out = await this.request('POST', `/fleet/api/threads/${encodeURIComponent(threadKey)}/organize`, input);
    if (out?.organization) this.state.organization = out.organization;
    this._hierarchyCache.clear();
    this._activeWorkCache.clear();
    this._portfolioCache.clear();
    this._orgCache = null;
    return { assignment: out?.assignment ?? null, organization: out?.organization ?? this.state.organization ?? null };
  }
  async paseoSessionSettings(threadKey) {
    try {
      const body = await this.request('GET', `/fleet/api/threads/${encodeURIComponent(threadKey)}/settings`);
      return { ok: true, settings: body?.settings ?? null, detail: body?.detail ?? null };
    } catch (error) {
      return remoteSettingsFailure(error, 'read');
    }
  }
  async updatePaseoSessionSettings(threadKey, input = {}) {
    try {
      const body = await this.request('POST', `/fleet/api/threads/${encodeURIComponent(threadKey)}/settings`, input);
      return { ok: true, status: 'applied', settings: body?.settings ?? null, detail: body?.detail ?? null };
    } catch (error) {
      return remoteSettingsFailure(error, 'update');
    }
  }
  async switchPaseoProvider(threadKey, input = {}) {
    const body = await this.request('POST', `/fleet/api/threads/${encodeURIComponent(threadKey)}/failover`, input);
    return body?.result ?? { ok: false, detail: 'Provider failover returned no result.' };
  }
  // Same input ({ id, evidenceSummary, cursor, ownerConfirmedDone }) and
  // result ({ accomplished, continueRequired, item, ... }) as the local
  // ActiveWorkManager.verifyGoalProgress, run on the owning Fleet computer.
  async verifyGoalProgress({ id, evidenceSummary = '', cursor = null, ownerConfirmedDone = false } = {}) {
    this._activeWorkCache.clear();
    const cleanId = String(id ?? '').trim();
    if (!cleanId) throw new Error('Pass the tracked goal id.');
    const body = {
      evidenceSummary: String(evidenceSummary ?? ''),
      ...(cursor && typeof cursor === 'object' ? { cursor } : {}),
      ownerConfirmedDone: ownerConfirmedDone === true
    };
    try {
      return (await this.request('POST', `/fleet/api/active-work/${encodeURIComponent(cleanId)}/verify`, body)).result ?? null;
    } catch (error) {
      if (!error.unsupportedRoute) throw error;
    }
    // An older Fleet computer without the verify route: record owner-confirmed
    // completion through confirm_done; otherwise report the cursor verdict.
    if (ownerConfirmedDone === true) {
      const acted = await this.actActiveWork(cleanId, { op: 'confirm_done', note: body.evidenceSummary || 'Verified via verify_goal_progress' });
      if (!acted) throw new Error(`No tracked goal with id "${cleanId}".`);
      const accomplished = Boolean(acted.ok);
      return { ok: accomplished, id: cleanId, accomplished, continueRequired: !accomplished, confidence: accomplished ? 1 : 0, item: acted.item ?? null };
    }
    const active = await this.getActiveWork({ limit: 100, includeDone: true });
    const item = (active?.items ?? []).find((it) => it.id === cleanId) ?? null;
    if (!item) throw new Error(`No tracked goal with id "${cleanId}".`);
    const remaining = Number.isInteger(cursor?.remaining) ? cursor.remaining : null;
    const accomplished = item.outcomeVerified === true;
    const readyForOwnerSignoff = !accomplished && remaining === 0;
    return {
      ok: true,
      id: cleanId,
      accomplished,
      readyForOwnerSignoff,
      continueRequired: !accomplished && !readyForOwnerSignoff,
      confidence: accomplished ? 1 : 0,
      note: accomplished || readyForOwnerSignoff
        ? 'All tracked batches satisfied; ready for owner verification (`confirm_done`).'
        : 'Definition of Done is not yet satisfied; continue next batch.',
      item
    };
  }
  async syncThemes(input = {}) { return (await this.request('POST', '/fleet/api/themes/sync', input)).result ?? null; }
  async dispatchGoal(input = {}) { return (await this.request('POST', '/fleet/api/dispatch', input)).result ?? null; }
  async inspectRepoStatus(input = {}) { return this.request('GET', '/fleet/api/repo-status', input); }
  async startPaseoSession(input = {}) { return (await this.request('POST', '/fleet/api/sessions/start', input)).session ?? null; }
  async claimTask(input = {}) { return await this.request('POST', '/fleet/api/tasks/claim', input); }
  async getActiveWork(input = {}) {
    const hasCursor = Boolean(input?.verifiedSince || input?.verifiedAfterId);
    if (hasCursor) {
      return this.request('GET', '/fleet/api/active-work', input);
    }
    const cacheKey = JSON.stringify({
      project: typeof input?.project === 'string' ? input.project.trim().toLowerCase() : null,
      theme: typeof input?.theme === 'string' ? input.theme.trim().toLowerCase() : null,
      includeSnoozed: Boolean(input?.includeSnoozed),
      includeDone: Boolean(input?.includeDone),
      verifiedOnly: Boolean(input?.verifiedOnly),
      offset: Number.isInteger(input?.offset) ? input.offset : 0,
      limit: Number.isInteger(input?.limit) ? input.limit : null
    });
    const now = Date.now();
    const cached = this._activeWorkCache.get(cacheKey);
    const age = cached ? (now - cached.at) : Infinity;
    const fetchFresh = () => {
      const existing = this._activeWorkInFlight.get(cacheKey);
      if (existing) return existing;
      const promise = this.request('GET', '/fleet/api/active-work', input)
        .then((body) => {
          if (body && typeof body === 'object') {
            this._activeWorkCache.set(cacheKey, { at: Date.now(), body });
            while (this._activeWorkCache.size > 12) {
              const oldest = this._activeWorkCache.keys().next().value;
              if (oldest === undefined) break;
              this._activeWorkCache.delete(oldest);
            }
          }
          return body;
        })
        .catch((err) => {
          const fallback = this._activeWorkCache.get(cacheKey);
          if (fallback && (Date.now() - fallback.at) < 15 * 60_000) {
            return fallback.body;
          }
          throw err;
        })
        .finally(() => {
          if (this._activeWorkInFlight.get(cacheKey) === promise) {
            this._activeWorkInFlight.delete(cacheKey);
          }
        });
      this._activeWorkInFlight.set(cacheKey, promise);
      return promise;
    };
    if (cached && age < 15_000) {
      return cached.body;
    }
    if (cached && age < 60_000) {
      fetchFresh().catch(() => {});
      return cached.body;
    }
    return fetchFresh();
  }
  async catchUpActions(input = {}) {
    const { state: _state, ...rest } = await this.request('GET', '/fleet/api/catch-up/actions', input);
    return rest;
  }
  async trackWork(input = {}) {
    const { state: _state, activeWork: _aw, ...rest } = await this.request('POST', '/fleet/api/active-work', input);
    this._activeWorkCache.clear();
    return rest;
  }
  async scanActiveWork(input = {}) {
    const pass = (await this.request('POST', '/fleet/api/active-work/scan', input)).pass ?? null;
    this._activeWorkCache.clear();
    return pass;
  }
  async scheduleActiveWorkRecheck(id, input = {}) { return this.actActiveWork(id, { ...input, op: 'schedule_recheck' }); }
  async actActiveWork(id, input = {}) {
    try {
      const result = (await this.request('POST', `/fleet/api/active-work/${encodeURIComponent(id)}/act`, input)).result ?? null;
      this._activeWorkCache.clear();
      return result;
    } catch (error) {
      if (error.status === 404 && !error.unsupportedRoute) return null;
      throw error;
    }
  }
  async batchActCards(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Pass a JSON object body.');
    }
    const {
      actor: batchActor,
      actorVia: batchActorVia,
      deadlineAt: rawDeadlineAt,
      perCardTimeoutMs: rawPerCardTimeoutMs,
      signal: batchSignal,
      actionSignal: batchActionSignal,
      ...batchBody
    } = input;
    const actorOpt = { actor: batchActor ?? null, actorVia: batchActorVia ?? null };
    const { normOp, cardOp, normFilter, explicitIds } = normalizeBatchCardsInput(batchBody);
    const deadlineAt = Number.isFinite(rawDeadlineAt) ? rawDeadlineAt : null;
    const perCardTimeoutMs = Number.isFinite(rawPerCardTimeoutMs) && rawPerCardTimeoutMs > 0
      ? Math.min(60_000, Math.max(1, Math.floor(rawPerCardTimeoutMs)))
      : null;
    const stopSignal = batchSignal ?? batchActionSignal ?? null;
    const inFlightSignal = batchActionSignal ?? batchSignal ?? null;
    const isMetadataBatch = METADATA_CARD_OPS.has(cardOp);
    const defaultBatchTimeoutMs = isMetadataBatch ? METADATA_CARD_TIMEOUT_MS : BATCH_DELIVERY_TIMEOUT_MS;
    const computeRemainingTimeoutMs = () => {
      if (deadlineAt == null) return defaultBatchTimeoutMs;
      const rem = Math.floor(deadlineAt - Date.now());
      return rem <= 0 ? 0 : Math.min(defaultBatchTimeoutMs, Math.max(50, rem));
    };
    const buildRemoteBatchFailure = (body, { status = 'blocked', detail, timedOut = false, transportFailed = false, cancelled = false, mayHaveRun = false } = {}) => {
      const requestedIds = Array.isArray(body?.cardIds) ? body.cardIds : [];
      const cachedCards = Array.isArray(this.getState().cards) ? this.getState().cards : [];
      const byId = new Map(cachedCards.map((c) => [c.id, c]));
      const cleanDetail = clampText(String(detail ?? 'Fleet computer unavailable; batch card action did not complete.'), 180);
      const fallbackResults = requestedIds.map((id) => {
        const card = byId.get(id) ?? null;
        return {
          cardId: id,
          headline: clampText(card?.headline ?? id, 100),
          prRef: card?.prRef ?? null,
          ok: false,
          status,
          ...(timedOut ? { timedOut: true } : {}),
          ...(transportFailed ? { transportFailed: true } : {}),
          ...(cancelled ? { cancelled: true } : {}),
          outcome: mayHaveRun ? 'ambiguous' : 'refused',
          detail: cleanDetail
        };
      });
      return {
        ok: false,
        op: cardOp,
        total: fallbackResults.length,
        succeeded: 0,
        halted: fallbackResults.length,
        stoppedEarly: true,
        ...(timedOut ? { timedOut: true } : {}),
        ...(transportFailed ? { transportFailed: true } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        detail: cleanDetail,
        results: fallbackResults
      };
    };

    // Snoozed (Later) ones are off the deck, so no batch reaches them.
    const openLocalQuestions = this.selfFixHub ? this.selfFixHub.store.openQuestions().filter((q) => !isQuestionSnoozed(q, Date.now())) : [];
    // A batch that may carry Later (defer, or a card's own buttons) goes to a
    // computer that cannot snooze one card at a time through actCard, which
    // refuses each Later and sends everything else.
    const snoozeCheckTimeoutMs = computeRemainingTimeoutMs();
    const canSnooze = ['defer', 'primary', 'secondary'].includes(cardOp)
      ? (snoozeCheckTimeoutMs === 0 ? null : await this.computerCanSnooze({ timeoutMs: Math.min(METADATA_CARD_TIMEOUT_MS, snoozeCheckTimeoutMs) }))
      : true;
    const localIdSet = new Set(openLocalQuestions.map((q) => q.id));
    const remoteBatch = async (body) => {
      if (stopSignal?.aborted) {
        return buildRemoteBatchFailure(body, {
          status: 'cancelled',
          cancelled: true,
          detail: 'Batch cancelled before reaching the fleet computer.'
        });
      }
      if (canSnooze === true) {
        const timeoutMs = computeRemainingTimeoutMs();
        if (timeoutMs <= 0) {
          return buildRemoteBatchFailure(body, {
            status: 'timed_out',
            timedOut: true,
            transportFailed: true,
            detail: 'Batch deadline expired before sending request to the fleet computer.'
          });
        }
        try {
          const rpcBody = perCardTimeoutMs != null ? { ...body, perCardTimeoutMs } : body;
          const reqPromise = this.request('POST', '/fleet/api/cards/batch', rpcBody, { ...actorOpt, timeoutMs });
          let settled = null;
          if (inFlightSignal && typeof inFlightSignal.addEventListener === 'function') {
            reqPromise.catch(() => {});
            let onAbort = null;
            try {
              settled = await Promise.race([
                reqPromise,
                new Promise((resolve) => {
                  onAbort = () => resolve({ __cancelled: true });
                  inFlightSignal.addEventListener('abort', onAbort, { once: true });
                })
              ]);
            } finally {
              if (onAbort && typeof inFlightSignal.removeEventListener === 'function') {
                inFlightSignal.removeEventListener('abort', onAbort);
              }
            }
            if (settled?.__cancelled) {
              return buildRemoteBatchFailure(body, {
                status: 'cancelled',
                cancelled: true,
                mayHaveRun: !isMetadataBatch,
                detail: 'Batch cancelled while waiting for the fleet computer.'
              });
            }
          } else {
            settled = await reqPromise;
          }
          return settled?.result ?? null;
        } catch (error) {
          // Preserve explicit 4xx validation errors returned by an online fleet computer.
          if (error?.reached === true && Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
            throw error;
          }
          const timedOut = error?.timedOut === true;
          const transportFailed = timedOut || error?.kind === 'unreachable' || error?.reached === false;
          const mayHaveRun = !isMetadataBatch && (error?.nodeAcknowledged === true || error?.uncertain === true || timedOut);
          return buildRemoteBatchFailure(body, {
            status: timedOut ? 'timed_out' : 'blocked',
            timedOut,
            transportFailed,
            mayHaveRun,
            detail: error?.message || 'Fleet computer unavailable; batch card action did not complete.'
          });
        }
      }
      if (canSnooze === null && cardOp === 'defer') {
        const remoteCards = (this.getState().cards ?? []).filter((c) => !localIdSet.has(c?.questionId ?? c?.id));
        const matched = selectBatchTargetCards(remoteCards, {
          normOp,
          normFilter,
          explicitIds: Array.isArray(body.cardIds) ? body.cardIds : explicitIds
        });
        return buildRemoteBatchFailure(
          { ...body, cardIds: matched.map((c) => c.id) },
          { status: 'blocked', transportFailed: true, detail: UNREACHED_LATER }
        );
      }
      const remoteCards = (this.getState().cards ?? []).filter((c) => !localIdSet.has(c?.questionId ?? c?.id));
      return batchActCards({ getState: () => ({ cards: remoteCards }), actCard: (id, act) => this.actCard(id, act) },
        {
          ...batchBody,
          actor: batchActor ?? null,
          actorVia: batchActorVia ?? null,
          ...(deadlineAt != null ? { deadlineAt } : {}),
          ...(perCardTimeoutMs != null ? { perCardTimeoutMs } : {}),
          ...(batchSignal ? { signal: batchSignal } : {}),
          ...(batchActionSignal ? { actionSignal: batchActionSignal } : {}),
          ...(Array.isArray(body.cardIds) ? { cardIds: body.cardIds } : {})
        });
    };
    const refusedLater = (res) => {
      if (canSnooze === true || cardOp !== 'defer' || !res?.halted) return res;
      const detail = canSnooze === null ? UNREACHED_LATER : OLD_COMPUTER_LATER;
      return { ...res, ok: false, status: canSnooze === null ? 'blocked' : 'unsupported', detail: res.succeeded ? `${res.detail} ${detail}` : detail };
    };
    if (openLocalQuestions.length === 0) {
      const res = refusedLater(await remoteBatch(batchBody));
      if (res?.succeeded > 0) this.noteOwnerAck();
      return res;
    }

    const localById = new Map();
    for (const q of openLocalQuestions) {
      if (q?.id) localById.set(q.id, q);
    }
    const matchesLocal = (rawId) => {
      const clean = String(rawId ?? '').trim();
      const stripped = clean.replace(/^question:/, '');
      return localById.has(clean) ? clean : (localById.has(stripped) ? stripped : null);
    };

    const buildLocalCards = (includeQuietSuppressed = false) => {
      const prefs = normalizePreferences(this.state.preferences);
      const rowsByKey = new Map((this.state.snapshot?.threads ?? []).filter((r) => r?.key).map((r) => [r.key, r]));
      const actions = Array.isArray(this.state.actions) ? this.state.actions : [];
      return openLocalQuestions
        .filter((q) => q?.id && (includeQuietSuppressed || !isSuppressedByQuietCadence(q, prefs)))
        .map((q) => {
          const { rank: _rank, ...card } = buildSupervisorCard(q, { rowsByKey, actions, prefs });
          return card;
        });
    };

    const combineBatchResults = (remoteRes, localRes, orderedIds = null) => {
      const remoteItems = Array.isArray(remoteRes?.results) ? remoteRes.results : [];
      const localItems = Array.isArray(localRes?.results) ? localRes.results : [];
      const remoteFailed = Boolean(remoteRes && remoteRes.ok === false);
      const localFailed = Boolean(localRes && localRes.ok === false);
      let mergedResults = [...remoteItems, ...localItems];
      if (orderedIds?.length) {
        const orderIndex = new Map(orderedIds.map((id, idx) => [id.replace(/^question:/, ''), idx]));
        mergedResults = [...mergedResults].sort(
          (a, b) => (orderIndex.get(String(a.cardId ?? '').replace(/^question:/, '')) ?? 999)
            - (orderIndex.get(String(b.cardId ?? '').replace(/^question:/, '')) ?? 999)
        );
      }
      const total = mergedResults.length;
      if (total === 0) {
        if (remoteFailed) return remoteRes;
        if (localFailed) return localRes;
        return {
          ok: true,
          op: cardOp,
          total: 0,
          succeeded: 0,
          halted: 0,
          detail: 'No open decision cards matched that batch filter.',
          results: []
        };
      }
      const succeeded = mergedResults.filter((r) => r.ok).length;
      const halted = total - succeeded;
      const stoppedEarly = Boolean(remoteRes?.stoppedEarly || localRes?.stoppedEarly);
      const timedOut = Boolean(remoteRes?.timedOut || localRes?.timedOut);
      const transportFailed = Boolean(remoteRes?.transportFailed || localRes?.transportFailed);
      const cancelled = Boolean(remoteRes?.cancelled || localRes?.cancelled);
      const baseDetail = `Processed ${total} card${total === 1 ? '' : 's'}: ${succeeded} succeeded${halted ? `, ${halted} halted` : ''}.`;
      const appendRemoteDetail = remoteFailed && remoteRes?.detail
        && (remoteItems.length === 0 || remoteRes.transportFailed || remoteRes.timedOut || remoteRes.cancelled || remoteRes.stoppedEarly);
      return {
        ok: halted === 0 && !remoteFailed && !localFailed && !stoppedEarly,
        op: cardOp,
        total,
        succeeded,
        halted,
        ...(stoppedEarly ? { stoppedEarly: true } : {}),
        ...(timedOut ? { timedOut: true } : {}),
        ...(transportFailed ? { transportFailed: true } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        detail: appendRemoteDetail ? `${baseDetail} ${remoteRes.detail}` : baseDetail,
        results: mergedResults
      };
    };

    const localBatchOpts = {
      ...batchBody,
      actor: batchActor ?? null,
      actorVia: batchActorVia ?? null,
      ...(deadlineAt != null ? { deadlineAt } : {}),
      ...(perCardTimeoutMs != null ? { perCardTimeoutMs } : {}),
      ...(batchSignal ? { signal: batchSignal } : {}),
      ...(batchActionSignal ? { actionSignal: batchActionSignal } : {})
    };

    if (explicitIds?.length) {
      const localIds = [];
      const remoteIds = [];
      for (const rawId of explicitIds) {
        const localKey = matchesLocal(rawId);
        if (localKey) {
          if (!localIds.includes(localKey)) localIds.push(localKey);
        } else {
          remoteIds.push(rawId);
        }
      }
      const remoteRes = remoteIds.length > 0 ? await remoteBatch({ ...batchBody, cardIds: remoteIds }) : null;
      const localCards = buildLocalCards(true);
      const localRes = localIds.length > 0
        ? await batchActCards(
            { getState: () => ({ cards: localCards }), actCard: (id, act) => this.actCard(id, act) },
            { ...localBatchOpts, cardIds: localIds }
          )
        : null;
      if (localRes?.total > 0) this.emitIfChanged();
      const combined = refusedLater(combineBatchResults(remoteRes, localRes, explicitIds));
      if (combined?.succeeded > 0) this.noteOwnerAck();
      return combined;
    }

    const remoteRes = await remoteBatch(batchBody);
    const remainingSlots = Math.max(0, 25 - (remoteRes?.total ?? 0));
    let localRes = null;
    if (remainingSlots > 0 && !stopSignal?.aborted) {
      const visibleLocalCards = buildLocalCards(false);
      if (visibleLocalCards.length > 0) {
        localRes = await batchActCards(
          { getState: () => ({ cards: visibleLocalCards }), actCard: (id, act) => this.actCard(id, act) },
          { ...localBatchOpts, maxCards: remainingSlots }
        );
      }
    }
    if (localRes?.total > 0) this.emitIfChanged();
    const combined = refusedLater(combineBatchResults(remoteRes, localRes));
    if (combined?.succeeded > 0) this.noteOwnerAck();
    return combined;
  }
  async requestRelayDraft(source, target) {
    const path = `/fleet/api/threads/${encodeURIComponent(source)}/transcript`;
    const { draft } = await this.request('GET', path, { handoffTo: target });
    if (draft?.status !== 'draft' || draft.delivered !== false || draft.source !== source || draft.target !== target) {
      throw new Error('The fleet host did not verify the requested relay. Update the host before retrying.');
    }
    return draft;
  }
  // A file the chat linked, read on the fleet computer that runs the chat.
  async readThreadFile(threadKey, requestedPath) {
    try {
      const body = await this.request('GET', `/fleet/api/threads/${encodeURIComponent(threadKey)}/file`,
        { path: requestedPath }, { timeoutMs: 60_000 });
      if (typeof body?.contentBase64 !== 'string') return { ok: false, status: 'unavailable', detail: 'The fleet computer returned no file.' };
      return { ok: true, ...body };
    } catch (error) {
      if (error?.unsupportedRoute) return { ok: false, status: 'unavailable', detail: 'Update OpenAGI on the fleet computer to open its files here.' };
      const byStatus = { 400: 'invalid', 403: 'forbidden', 404: 'not-found', 413: 'too-large' }[error?.status];
      return { ok: false, status: byStatus ?? 'unavailable', detail: String(error?.message ?? 'The fleet computer could not send that file.').slice(0, 240) };
    }
  }
  async readChatTranscript({ key, limit = 20 } = {}) {
    const cleanKey = typeof key === 'string' ? key.trim() : '';
    if (!cleanKey) throw new Error('Pass a session key.');
    const path = `/fleet/api/threads/${encodeURIComponent(cleanKey)}/transcript`;
    try {
      const body = await this.request('GET', path, { limit }, { timeoutMs: 10_000 });
      if (body?.transcript) return body.transcript;
    } catch (error) {
      if (error.status !== 404 && error.reached !== false && !error.timedOut) throw error;
    }
    const peerNodes = (this.runtime?.nodeCapabilities?.list?.('fleet-supervisor') ?? [])
      .filter((n) => n?.nodeId && n.nodeId !== this.nodeId && typeof this.runtime?.nodeCapabilities?.dispatch === 'function')
      .slice(0, 4);
    if (peerNodes.length > 0) {
      const settled = await Promise.allSettled(peerNodes.map((peer) =>
        this.runtime.nodeCapabilities.dispatch(
          peer.nodeId,
          'fleet-supervisor',
          'request',
          { method: 'GET', path, body: { limit } },
          { timeoutMs: 6_000 }
        )
      ));
      for (const entry of settled) {
        if (entry.status === 'fulfilled' && entry.value?.response?.status === 200 && entry.value.response.body?.transcript) {
          return entry.value.response.body.transcript;
        }
      }
    }
    const snap = (this.state.snapshot?.threads ?? []).find((t) => t?.key === cleanKey);
    if (snap) {
      const conv = Array.isArray(snap.meta?.conversation) ? snap.meta.conversation : [];
      const messages = conv.slice(-Math.min(60, Math.max(1, Number(limit) || 20)));
      if (messages.length === 0) {
        if (snap.lastUserText) messages.push({ role: 'user', text: snap.lastUserText, at: snap.lastUserAt ?? snap.lastActivityAt ?? null });
        if (snap.lastAgentText) messages.push({ role: 'assistant', text: snap.lastAgentText, at: snap.lastAgentAt ?? snap.lastActivityAt ?? null });
      }
      return {
        key: snap.key,
        kind: snap.kind ?? null,
        title: snap.title ?? null,
        workspace: snap.workspace ?? null,
        repo: snap.repo ?? null,
        prRefs: snap.prRefs ?? [],
        status: snap.agentStatus ?? snap.state ?? null,
        messageCount: messages.length,
        messages,
        source: 'snapshot-fallback',
        partial: true,
        warning: 'Live transcript timed out; returned latest fleet snapshot.'
      };
    }
    throw new Error(`No session found with key "${cleanKey.slice(0, 120)}".`);
  }
  async routeIssue(input = {}) {
    const { state: _state, ...rest } = await this.request('POST', '/fleet/api/route', input);
    return rest;
  }
  // The owner's Admin Merge runs on the fleet computer, where its consent
  // lives. Only the main's owner route calls these.
  async previewAdminMerge(cardId, { initiator = null, inspect = false } = {}) {
    if (initiator !== 'owner') return { ok: false, kind: 'admin_merge', status: 'owner_required', detail: 'Admin Merge only runs from the owner\'s own Admin Merge control.' };
    return this.adminMergeRequest(cardId, { preview: true, ...(inspect ? { inspect: true } : {}) });
  }
  async adminMergeCard(cardId, { initiator = null, consent = null } = {}) {
    if (initiator !== 'owner') return { ok: false, kind: 'admin_merge', status: 'owner_required', detail: 'Admin Merge only runs from the owner\'s own Admin Merge control.' };
    return this.adminMergeRequest(cardId, { consent });
  }
  async adminMergeRequest(cardId, body) {
    try {
      return (await this.request('POST', `/fleet/api/cards/${encodeURIComponent(cardId)}/admin-merge`, body, { actor: 'owner' })).result ?? null;
    } catch (error) {
      if (error.status === 404 && !error.unsupportedRoute) { this.noteClosedCard(cardId, error); return null; }
      if (error.unsupportedRoute) return { ok: false, kind: 'admin_merge', status: 'unsupported', detail: 'The fleet computer runs an older OpenAGI without Admin Merge. Update it first.' };
      throw error;
    }
  }
  // The fleet computer's own words for a card that closed under a click
  // (what closed it, what replaced it), so this main's 404 says them too.
  noteClosedCard(cardId, error) {
    const id = String(cardId ?? '').replace(/^question:/, '');
    if (!id) return;
    this.closedCards ??= new Map();
    this.closedCards.set(id, {
      detail: typeof error?.responseError === 'string' && error.responseError ? error.responseError : null,
      reason: error?.responseReason ?? null,
      at: Date.now()
    });
    while (this.closedCards.size > 50) this.closedCards.delete(this.closedCards.keys().next().value);
  }
  closedCardDetail(cardId) {
    const id = String(cardId ?? '').replace(/^question:/, '');
    const seen = this.closedCards?.get(id) ?? null;
    if (!seen?.detail || Date.now() - seen.at > 60_000) return null;
    return { detail: seen.detail, reason: seen.reason ?? 'closed', replacedBy: null };
  }
  // Whether the fleet computer snoozes Later: its state says
  // capabilities.snooze. Read once when this main has no state from it yet;
  // null when it could not be reached, so it is not known.
  async computerCanSnooze({ timeoutMs = METADATA_CARD_TIMEOUT_MS } = {}) {
    if (!this.questionsAuthoritative) await this.request('GET', '/fleet/api/state', undefined, { timeoutMs }).catch(() => {});
    if (!this.questionsAuthoritative) return null;
    return this.state?.capabilities?.snooze === true;
  }
  // What a card act asks the computer to do, from the card as this main last
  // saw it: "primary" and "secondary" are that button's own op and label.
  remoteCardIntent(cardId, input = {}) {
    const op = String(input?.op ?? 'primary').toLowerCase();
    if (op !== 'primary' && op !== 'secondary') return { op, label: null };
    const qid = String(cardId ?? '').replace(/^question:/, '');
    const card = (this.getState().cards ?? []).find((c) => c?.id === cardId || c?.id === qid || c?.questionId === qid) ?? null;
    const action = op === 'secondary' ? card?.secondaryAction : card?.primaryAction;
    return { op: String(action?.op ?? op).toLowerCase(), label: action?.label ?? null };
  }
  async actCard(cardId, input = {}) {
    if (this.selfFixHub && typeof cardId === 'string') {
      const qid = cardId.replace(/^question:/, '');
      const localQuestion = this.selfFixHub.store.question(qid);
      if (localQuestion && localQuestion.status === 'open') {
        const prefs = normalizePreferences(this.state.preferences);
        const rowsByKey = new Map((this.state.snapshot?.threads ?? []).filter((r) => r?.key).map((r) => [r.key, r]));
        const actions = Array.isArray(this.state.actions) ? this.state.actions : [];
        const localCard = buildSupervisorCard(localQuestion, { rowsByKey, actions, prefs });

        const normalizedOp = String(input?.op ?? 'primary').toLowerCase();
        const explicitValue = typeof input?.value === 'string' && input.value.trim() ? input.value.trim() : null;
        const resolvedAction = normalizedOp === 'secondary'
          ? localCard?.secondaryAction
          : normalizedOp === 'primary'
            ? localCard?.primaryAction
            : (localCard?.extraActions ?? []).find((a) => a.op === normalizedOp && (explicitValue == null || a.value === explicitValue)) ?? null;
        const effectiveOp = normalizedOp === 'primary' || normalizedOp === 'secondary'
          ? (resolvedAction?.op ?? 'answer')
          : normalizedOp;
        const effectiveValue = explicitValue ?? resolvedAction?.value ?? null;

        // Later snoozes (whatever value an older client sends); only op
        // "dismiss", or an answer of "dismiss", closes it for good.
        if (effectiveOp === 'defer') {
          // Hours may come as a number (explicitValue keeps strings only).
          const snoozeValue = typeof input?.value === 'number' ? input.value : effectiveValue;
          const snoozed = this.selfFixHub.store.snoozeQuestion(qid, snoozeUntilFor(snoozeValue, Date.now()));
          if (!snoozed) return { ok: false, kind: 'defer', status: 'blocked', detail: 'Could not snooze this question; it is unchanged.' };
          this.noteOwnerAck();
          this.emitIfChanged();
          const message = `Snoozed until ${formatSnoozeEnd(snoozed.snoozedUntil, resolveQuietTimeZone(this.runtime))}.`;
          return { ok: true, kind: 'defer', status: 'snoozed', snoozedUntil: snoozed.snoozedUntil, message, detail: message, question: snoozed, delivery: null };
        }
        if (effectiveOp === 'dismiss' || effectiveValue === 'dismiss') {
          const dismissed = this.selfFixHub.store.dismissQuestion(qid);
          this.noteOwnerAck();
          return { ok: true, kind: 'defer', status: 'dismissed', question: dismissed, delivery: null };
        }
        if (effectiveOp === 'merge' || effectiveOp === 'fix_ci') {
          return { ok: false, kind: effectiveOp, status: 'unsupported', detail: 'Self-fix question card does not support PR actions.' };
        }
        if (effectiveOp === 'reply' && !explicitValue) return null;
        const answer = effectiveValue ?? (localQuestion.options ?? []).find((opt) => opt !== 'dismiss') ?? null;
        if (!answer) return null;
        const res = await this.selfFixHub.answer(qid, answer);
        if (res) this.noteOwnerAck();
        return res ? { ok: true, kind: 'answer', status: res.delivery?.status ?? 'done', ...res } : null;
      }
    }
    // Later goes to the computer only when it says it can snooze: an older
    // one would dismiss it for good. Its own "Dismiss" button was op "defer"
    // too; that one is sent as the Dismiss it says.
    const intent = this.remoteCardIntent(cardId, input);
    if (intent.op === 'defer' && intent.label === 'Dismiss') {
      input = { ...input, op: 'dismiss' };
    } else if (intent.op === 'defer') {
      const remForSnooze = Number.isFinite(input?.deadlineAt) ? Math.floor(input.deadlineAt - Date.now()) : null;
      if (remForSnooze !== null && remForSnooze <= 0) {
        return { ok: false, kind: 'defer', status: 'timed_out', timedOut: true, outcome: 'refused', detail: 'Card action deadline expired before checking snooze support.' };
      }
      const canSnooze = await this.computerCanSnooze({
        timeoutMs: remForSnooze !== null ? Math.min(METADATA_CARD_TIMEOUT_MS, Math.max(50, remForSnooze)) : METADATA_CARD_TIMEOUT_MS
      });
      if (canSnooze !== true) {
        return {
          ok: false,
          kind: 'defer',
          status: canSnooze === null ? 'blocked' : 'unsupported',
          ...(canSnooze === null ? { transportFailed: true } : {}),
          detail: canSnooze === null ? UNREACHED_LATER : OLD_COMPUTER_LATER
        };
      }
    }
    try {
      const { actor: cardActor, actorVia: cardActorVia, deadlineAt: rawDeadlineAt, signal: cardSignal, ...cardBody } = input ?? {};
      const resolvedOp = String(intent?.op || cardBody?.op || '').trim().toLowerCase();
      if (cardSignal?.aborted) {
        return { ok: false, kind: resolvedOp || 'act', status: 'cancelled', cancelled: true, outcome: 'refused', detail: 'Card action cancelled before sending.' };
      }
      const defaultCardTimeout = METADATA_CARD_OPS.has(resolvedOp) ? METADATA_CARD_TIMEOUT_MS : DELIVERY_TIMEOUT_MS;
      let requestTimeoutMs = defaultCardTimeout;
      if (Number.isFinite(rawDeadlineAt)) {
        const remainingMs = Math.floor(rawDeadlineAt - Date.now());
        if (remainingMs <= 0) {
          return {
            ok: false,
            kind: resolvedOp || 'act',
            status: 'timed_out',
            timedOut: true,
            outcome: 'refused',
            detail: 'Card action deadline expired before sending.'
          };
        }
        requestTimeoutMs = Math.min(defaultCardTimeout, Math.max(50, remainingMs));
      }
      const res = (await this.request('POST', `/fleet/api/cards/${encodeURIComponent(cardId)}/act`, cardBody, {
        actor: cardActor ?? null,
        actorVia: cardActorVia ?? null,
        timeoutMs: requestTimeoutMs
      })).result ?? null;
      if (res?.ok !== false) this.noteOwnerAck();
      if (res && typeof cardId === 'string') this.answerNotes.delete(cardId.replace(/^question:/, ''));
      if (!res?.delivery) return res;
      const delivery = withDeliveryOutcome(res.delivery);
      return { ...res, delivery, ...(res.outcome ? {} : { outcome: deliveryOutcome(delivery) }) };
    } catch (error) {
      // The fleet computer, which owns the decision, found it answered,
      // resolved or replaced since the device showed it: nothing ran there.
      if (error.status === 409 && error.responseCode === 'stale') {
        return { ok: false, kind: 'stale', status: 'stale', reason: error.responseReason ?? 'resolved', detail: error.responseError ?? String(error.message ?? '') };
      }
      const legacyRouteMissing = Boolean(error.unsupportedRoute) || /unknown fleet route|unsupported fleet request/i.test(String(error?.message ?? ''));
      if (error.status === 404 && !legacyRouteMissing) { this.noteClosedCard(cardId, error); return null; }
      if (!legacyRouteMissing) {
        // A result, never a throw: refused with the computer's reason, or
        // ambiguous when it may have run there (never re-sent from here).
        const qid = String(cardId ?? '').replace(/^question:/, '');
        const card = (this.getState().cards ?? []).find((c) => c.id === cardId || c.id === qid || c.questionId === qid) ?? null;
        const op = String(input?.op ?? 'primary').toLowerCase();
        const action = op === 'secondary' ? card?.secondaryAction : op === 'primary' ? card?.primaryAction : null;
        const kind = String(action?.op ?? (op === 'primary' || op === 'secondary' ? 'answer' : op));
        const toAgent = kind === 'answer' || kind === 'reply';
        const shown = (typeof input?.value === 'string' && input.value.trim()) || action?.value || kind;
        const { question, delivery } = this.answerNotTaken(card?.questionId ?? qid, shown, error, kind === 'reply' ? 'reply' : 'answer', { note: toAgent });
        // A merge, archive or other action the computer may have run (it
        // acknowledged the request, or the request timed out after reaching
        // it) is ambiguous: never treated as not done.
        const timedOut = error?.timedOut === true;
        const transportFailed = timedOut || error?.kind === 'unreachable' || error?.reached === false;
        const mayHaveRun = error?.nodeAcknowledged === true || error?.uncertain === true || timedOut;
        const outcome = toAgent ? delivery.outcome : (mayHaveRun ? 'ambiguous' : 'refused');
        return {
          ok: false,
          kind,
          status: 'blocked',
          ...(timedOut ? { timedOut: true } : {}),
          ...(transportFailed ? { transportFailed: true } : {}),
          detail: delivery.detail,
          question,
          outcome,
          ...(toAgent ? { delivery } : {})
        };
      }
      if (!this.questionsAuthoritative) await this.request('GET', '/fleet/api/state').catch(() => {});
      if (this.questionsAuthoritative) this.state.lastError = null;
      const qid = String(cardId ?? '').replace(/^question:/, '');
      const curState = this.getState();
      const card = (curState.cards ?? []).find((c) => c.id === cardId || c.id === qid || c.questionId === qid) ?? null;
      const openQ = (curState.questions ?? []).find((q) => q.id === qid) ?? null;
      if (!openQ) return null;
      const op = String(input?.op ?? 'primary').toLowerCase();
      // What the button the owner pressed does, as the card describes it.
      const shownAction = op === 'secondary' ? card?.secondaryAction : op === 'primary' ? card?.primaryAction : null;
      const actionOp = String(shownAction?.op ?? op).toLowerCase();
      // An older computer has no snooze: Later is refused with the reason,
      // never turned into a dismissal for good.
      if (actionOp === 'defer') {
        return { ok: false, kind: 'defer', status: 'unsupported', detail: OLD_COMPUTER_LATER };
      }
      if (actionOp === 'dismiss') {
        const question = await this.dismissQuestion(qid);
        return { ok: true, kind: 'defer', status: 'dismissed', question, delivery: null };
      }
      if (op === 'reply') {
        const hasImages = Array.isArray(input?.images) && input.images.length > 0;
        const replyText = (typeof input?.value === 'string' ? input.value.trim() : '') || (hasImages ? 'Please inspect the attached image(s).' : '');
        if (!replyText) return { ok: false, kind: 'reply', status: 'blocked', detail: 'Enter a reply to send.' };
        const eligibleForQuestionReply = !hasImages && (openQ.canReply === true
          || (openQ.canReply !== false && ['agent-ask', 'stuck', 'ready'].includes(openQ.kind) && Boolean(openQ.threadKey) && !((openQ.threadKeys ?? []).length > 1)));
        if (eligibleForQuestionReply) {
          const replied = await this.replyQuestion(qid, replyText);
          if (!replied) return { ok: false, kind: 'reply', status: 'closed', detail: 'Question already closed.' };
          const { state: _state, ...rest } = replied;
          return {
            ok: !rest.delivery || ['sent', 'queued'].includes(rest.delivery.status),
            kind: 'reply',
            status: rest.delivery?.status ?? 'done',
            detail: rest.delivery?.detail ?? 'Delivered reply to coding session.',
            ...rest
          };
        }
        const threadKey = card?.threadKey ?? openQ.threadKey ?? null;
        if (!threadKey) return { ok: false, kind: 'reply', status: 'blocked', detail: 'No coding session is linked to this card.' };
        const sent = await this.sendOwnerMessage(threadKey, replyText, { ...(hasImages ? { images: input.images } : {}) });
        return {
          ok: sent?.delivery?.status === 'sent',
          kind: 'reply',
          status: sent?.delivery?.status ?? 'blocked',
          detail: sent?.delivery?.detail ?? (sent?.delivery?.status === 'sent' ? 'Delivered reply to coding session.' : 'Could not deliver reply.'),
          delivery: sent?.delivery ?? null
        };
      }
      const chosen = typeof input?.value === 'string' && input.value
        ? input.value
        : op === 'secondary'
          ? card?.secondaryAction?.value
          : (card?.primaryAction?.value ?? (openQ.options ?? []).find((opt) => opt !== 'dismiss'));
      if (!chosen) return null;
      const res = await this.answerQuestion(qid, chosen, { clarification: input?.clarification ?? null });
      return res ? { ok: res.delivery?.status !== 'blocked', kind: 'answer', status: res.delivery?.status ?? 'done', detail: res.delivery?.detail ?? null, ...res } : null;
    }
  }
  async suggestions() { return (await this.request('GET', '/fleet/api/suggestions')).suggestions ?? []; }
  // Fix it queues in this main's hub (where fixes are listed, revised and
  // stopped); the computer only links the suggestion to that fix id.
  async respondSuggestion(id, choice, { clarification = null } = {}) {
    if (!this.selfFixHub || String(choice ?? '').toLowerCase() !== 'fix it') return this.request('POST', `/fleet/api/suggestions/${id}`, { choice, ...(clarification != null ? { clarification } : {}) });
    const { suggestion } = await this.request('GET', `/fleet/api/suggestions/${id}`);
    if (suggestion.status !== 'open') return { suggestion, fix: null };
    assertFixAllowed(this.selfFixHub.store, suggestion.area, Date.now());
    const fix = await this.selfFixHub.queue(suggestionFix(suggestion));
    return { ...(await this.request('POST', `/fleet/api/suggestions/${id}`, { choice, fixId: fix.id })), fix };
  }
  async queueFix(input) { if (this.selfFixHub) return this.selfFixHub.queue(input); return (await this.request('POST', '/fleet/api/fixes', input)).fix; }
  async fixes() { if (this.selfFixHub) return this.selfFixHub.store.fixes(); return (await this.request('GET', '/fleet/api/fixes')).fixes ?? []; }
  async reviseFix(id, instructions) { if (this.selfFixHub) return this.selfFixHub.revise(id, instructions); return (await this.request('POST', `/fleet/api/fixes/${id}/revise`, { instructions })).fix; }
  async stopFix(id) { if (this.selfFixHub) return this.selfFixHub.stop(id); return (await this.request('POST', `/fleet/api/fixes/${id}/stop`)).stopped ?? []; }

  _rememberThreadOwner(threadKey, nodeId) {
    if (typeof threadKey !== 'string' || !threadKey || typeof nodeId !== 'string' || !nodeId) return;
    const setKey = (k) => {
      if (this._threadNodeAffinity.has(k)) this._threadNodeAffinity.delete(k);
      this._threadNodeAffinity.set(k, nodeId);
      while (this._threadNodeAffinity.size > 500) {
        const oldest = this._threadNodeAffinity.keys().next().value;
        if (oldest === undefined) break;
        this._threadNodeAffinity.delete(oldest);
      }
    };
    setKey(threadKey);
    const paseoPrefix = threadKey.match(/^(paseo:srv_[^.]+)\./)?.[1];
    if (paseoPrefix) setKey(paseoPrefix);
  }
  _preferredThreadOwner(threadKey) {
    if (typeof threadKey !== 'string' || !threadKey) return null;
    const paseoPrefix = threadKey.match(/^(paseo:srv_[^.]+)\./)?.[1];
    const ownerId = this._threadNodeAffinity.get(threadKey) ?? (paseoPrefix ? this._threadNodeAffinity.get(paseoPrefix) : null);
    if (!ownerId || ownerId === this.nodeId) return null;
    const peers = this.runtime?.nodeCapabilities?.list?.('fleet-supervisor') ?? [];
    return peers.some((n) => n?.nodeId === ownerId) ? ownerId : null;
  }

  async pollThreadLiveEvents(threadKey, { after = 0, waitMs = 12_000 } = {}) {
    const cleanAfter = Number.isFinite(Number(after)) ? Math.max(0, Math.floor(Number(after))) : 0;
    const boundedWait = Math.min(20_000, Math.max(0, Math.floor(Number(waitMs) || 12_000)));
    const reqPath = `/fleet/api/threads/${encodeURIComponent(threadKey)}/live-events`;
    const nodes = this.runtime?.nodeCapabilities;
    const preferredPeerId = typeof nodes?.dispatch === 'function' ? this._preferredThreadOwner(threadKey) : null;
    if (preferredPeerId) {
      try {
        const dispatched = await nodes.dispatch(
          preferredPeerId,
          'fleet-supervisor',
          'request',
          { method: 'GET', path: reqPath, body: { after: cleanAfter, waitMs: boundedWait }, lightweight: true },
          { timeoutMs: boundedWait + 8_000 }
        );
        if (dispatched?.response?.status === 200 && dispatched.response.body?.ok === true) {
          return dispatched.response.body;
        }
      } catch { /* fall back to primary fleet host */ }
    }
    return await this.request(
      'GET',
      reqPath,
      { after: cleanAfter, waitMs: boundedWait },
      { timeoutMs: boundedWait + 8_000 }
    );
  }

  // A thread the computer's last scan does not have is null, not an outage.
  async threadDetail(threadKey, options = {}) {
    const reqPath = `/fleet/api/threads/${encodeURIComponent(threadKey)}`;
    const queryBody = {};
    if (options?.limit !== undefined && options.limit !== null) queryBody.limit = options.limit;
    if (typeof options?.before === 'string' && options.before.trim()) queryBody.before = options.before.trim();
    const hasQuery = Object.keys(queryBody).length > 0;
    // The selected worker can answer an explicit conversation page without
    // blocking on a full supervisor scan. Never route writes or decisions here.
    const nodes = this.runtime?.nodeCapabilities;
    if (threadKey.startsWith("coding:") && hasQuery && nodes?.readHistory) {
      try {
        const page = await nodes.readHistory(this.nodeId, { key: threadKey, ...queryBody });
        if (page?.key === threadKey && page.conversation?.messages?.length) {
          const row = this.state.snapshot?.threads?.find(t => t.key === threadKey);
          const questions = (this.state.questions ?? []).filter(q => q.threadKey === threadKey || q.threadKeys?.includes(threadKey));
          return { ...row, ...page, questions, scannedAt: this.state.snapshot?.at ?? null };
        }
      } catch { /* pre-upgrade worker or read outage: use the regular route */ }
    }
    const preferredPeerId = typeof nodes?.dispatch === 'function' ? this._preferredThreadOwner(threadKey) : null;
    if (preferredPeerId) {
      try {
        const res = await nodes.dispatch(
          preferredPeerId,
          'fleet-supervisor',
          'request',
          { method: 'GET', path: reqPath, lightweight: true, ...(hasQuery ? { body: queryBody } : {}) },
          { timeoutMs: 5_000 }
        );
        if (res?.response?.status === 200 && res.response.body?.thread) {
          this._rememberThreadOwner(threadKey, preferredPeerId);
          return res.response.body.thread;
        }
      } catch { /* fall through to primary and remaining peers */ }
    }
    let primaryTimedOut = false;
    let primaryErr = null;
    try {
      const thread = (await (hasQuery
        ? this.request('GET', reqPath, queryBody, { timeoutMs: 10_000 })
        : this.request('GET', reqPath, null, { timeoutMs: 10_000 }))).thread ?? null;
      if (thread) this._rememberThreadOwner(threadKey, this.nodeId);
      return thread;
    } catch (error) {
      if (error.status !== 404 && !error.timedOut && error.reached !== false) throw error;
      primaryTimedOut = Boolean(error.timedOut || error.reached === false);
      if (primaryTimedOut) primaryErr = error;
    }
    const peerNodes = (this.runtime?.nodeCapabilities?.list?.('fleet-supervisor') ?? [])
      .filter((n) => n?.nodeId && n.nodeId !== this.nodeId && n.nodeId !== preferredPeerId && typeof this.runtime?.nodeCapabilities?.dispatch === 'function')
      .slice(0, 4);
    if (peerNodes.length > 0) {
      try {
        const hit = await Promise.any(peerNodes.map(async (peer) => {
          const res = await this.runtime.nodeCapabilities.dispatch(
            peer.nodeId,
            'fleet-supervisor',
            'request',
            { method: 'GET', path: reqPath, lightweight: true, ...(hasQuery ? { body: queryBody } : {}) },
            { timeoutMs: 4_500 }
          );
          if (res?.response?.status === 200 && res.response.body?.thread) {
            return { nodeId: peer.nodeId, thread: res.response.body.thread };
          }
          throw new Error('Thread not found on peer');
        }));
        this._rememberThreadOwner(threadKey, hit.nodeId);
        return hit.thread;
      } catch { /* AggregateError: no peer had the thread */ }
    }
    if (primaryTimedOut) {
      const snap = (this.state.snapshot?.threads ?? []).find((t) => t?.key === threadKey);
      if (snap) {
        const questions = (this.state.questions ?? []).filter((q) => q.threadKey === threadKey || q.threadKeys?.includes(threadKey));
        return { ...snap, questions, scannedAt: this.state.snapshot?.at ?? null, partial: true, warning: 'Live thread read timed out; returned latest fleet snapshot.' };
      }
      throw primaryErr;
    }
    return null;
  }
  async pushNow(threadKey) {
    const body = await this.request('POST', `/fleet/api/threads/${encodeURIComponent(threadKey)}/push`);
    return { delivery: body.delivery ?? null, action: body.action ?? null };
  }
  async muteThread(threadKey, { hours } = {}) {
    return { until: (await this.request('POST', `/fleet/api/threads/${encodeURIComponent(threadKey)}/mute`, hours === undefined ? {} : { hours })).muted ?? null };
  }
  async unmuteThread(threadKey) {
    await this.request('POST', `/fleet/api/threads/${encodeURIComponent(threadKey)}/unmute`);
    return { until: null };
  }
  async archiveThread(threadKey, { confirmed = false } = {}) {
    if (confirmed !== true) {
      return { ok: false, status: 'confirmation_required', detail: 'Confirm archiving this coding chat first.' };
    }
    try {
      const body = await this.request('POST', `/fleet/api/threads/${encodeURIComponent(threadKey)}/archive`, { confirmed: true });
      return body.result ?? { ok: true, status: 'archived_session', threadKey, detail: 'Archived coding chat in Paseo.' };
    } catch (error) {
      return { ok: false, status: 'blocked', detail: String(error?.message ?? 'Could not archive coding chat.').slice(0, 200) };
    }
  }
  async unarchiveThread(threadKey) {
    try {
      const body = await this.request('POST', `/fleet/api/threads/${encodeURIComponent(threadKey)}/unarchive`, {});
      return body.result ?? { ok: true, status: 'unarchived_session', threadKey, detail: 'Restored coding chat in Paseo.' };
    } catch (error) {
      return { ok: false, status: 'blocked', detail: String(error?.message ?? 'Could not restore coding chat.').slice(0, 200) };
    }
  }
  async listCleanupCandidates(input = {}) {
    return this.request('GET', '/fleet/api/cleanup/candidates', input);
  }
  async requestSessionCloseout(input = {}) {
    return (await this.request('POST', '/fleet/api/cleanup/closeout', input)).result ?? null;
  }
  async archiveSessions(input = {}) {
    return (await this.request('POST', '/fleet/api/cleanup/archive', input)).result ?? null;
  }
  async getSessionLifecycleAudit(input = {}) {
    return this.request('GET', '/fleet/api/sessions/lifecycle', input);
  }
  async auditOpenPrs(input = {}) {
    const cacheKey = JSON.stringify({
      scope: input?.scope ?? 'mine',
      repo: input?.repo ?? null,
      org: input?.org ?? null,
      author: input?.author ?? null,
      status: input?.status ?? null,
      query: input?.query ?? null,
      onlyOrphaned: Boolean(input?.onlyOrphaned),
      hasAgent: typeof input?.hasAgent === 'boolean' ? input.hasAgent : null,
      offset: Number.isInteger(input?.offset) ? input.offset : 0,
      limit: Number.isInteger(input?.limit) ? input.limit : 50
    });
    const force = input?.refresh === true;
    const now = Date.now();
    const cached = this._prAuditCache.get(cacheKey);
    const age = cached ? now - cached.at : Infinity;
    const fetchFresh = () => {
      const existing = this._prAuditInFlight.get(cacheKey);
      if (existing) return existing;
      const promise = this.request('GET', '/fleet/api/prs/audit', input, { timeoutMs: force ? 22_000 : 15_000 })
        .then((body) => {
          this._prAuditCache.set(cacheKey, { at: Date.now(), body });
          while (this._prAuditCache.size > 8) {
            const oldest = this._prAuditCache.keys().next().value;
            if (oldest === undefined) break;
            this._prAuditCache.delete(oldest);
          }
          return body;
        })
        .catch((err) => {
          const fallback = this._prAuditCache.get(cacheKey);
          if (fallback && Date.now() - fallback.at < 30 * 60_000) {
            return { ...fallback.body, cached: true, stale: true, warning: 'Live PR audit timed out; returned cached audit.' };
          }
          throw err;
        })
        .finally(() => {
          if (this._prAuditInFlight.get(cacheKey) === promise) {
            this._prAuditInFlight.delete(cacheKey);
          }
        });
      this._prAuditInFlight.set(cacheKey, promise);
      return promise;
    };
    if (!force && cached && age < 60_000) {
      return { ...cached.body, cached: true };
    }
    if (!force && cached && age < 15 * 60_000) {
      fetchFresh().catch(() => {});
      return { ...cached.body, cached: true, stale: true };
    }
    return fetchFresh();
  }
  async setSessionLifecycleTag(key, tag, { note = null } = {}) {
    return (await this.request('POST', '/fleet/api/sessions/tag', { key, tag, note })).tag ?? null;
  }
  async deliverSecretToSession(input = {}) {
    return (await this.request('POST', '/fleet/api/secrets/deliver', input)).result ?? null;
  }
  async runningInApp(app) {
    return (await this.request('GET', `/fleet/api/apps/${app}/running`)).running ?? null;
  }
  async appAction(app, action, { expectRunning = [] } = {}) {
    return (await this.request('POST', `/fleet/api/apps/${app}/${action}`, { expectRunning })).result;
  }
  start() {
    if (this.timer) return;
    this.refresh().catch(() => {});
    this.timer = setInterval(() => this.refresh().catch(() => {}), this.intervalMs);
    this.timer.unref?.();
  }
  stop() { clearInterval(this.timer); this.timer = null; }
  mirrorQuestions() {
    const outreach = this.runtime.outreach;
    if (!outreach) return;
    const currentState = this.getState();
    const liveQuestions = currentState.questions.filter((q) => !isSuppressedByQuietCadence(q, currentState.preferences));
    const openIds = new Set(liveQuestions.map(q => q.id));
    for (const item of outreach.list()) {
      if (item.sourceRef?.kind === 'fleet' && ['unseen', 'seen'].includes(item.status)
          && (item.sourceRef.nodeId !== this.nodeId
            || (!openIds.has(item.sourceRef.id) && !this.pendingOutreachDecisions.has(item.sourceRef.id)))) {
        outreach.resolve(item.id, 'resolved', { status: 'dismissed' });
      }
    }
    const items = outreach.list();
    const nowMs = Date.now();
    for (const q of liveQuestions) {
      const ctx = q.kind === 'storage' ? null : decisionContextFromQuestion(q);
      // Held on the coding node while its agent supplies context: the hub
      // waits too, instead of posting the context-poor ask early.
      if (ctx && shouldHoldForContext(q, ctx, nowMs)) continue;
      // Compact outreach clients cannot show the full deletion warning.
      // Keep storage decisions in the main app where that warning is visible.
      const shown = q.kind === 'storage'
        ? { title: q.title, summary: 'Storage cleanup can permanently delete files. Review the full warning and choose in the main app.', actions: ['dismiss'] }
        : { title: q.title, summary: decisionSummary(ctx, q.card || q.body, { maxChars: 1400 }), actions: outreachActions(q.options) };
      // A question the computer closed on a blip and reopened keeps its id:
      // its old copy comes back, so the glasses do not ping for it again. So
      // does one back from the owner's Later (snoozedAt).
      const last = (q.reopenedAt || q.snoozedAt) ? items.find(item => item.sourceRef?.kind === 'fleet' && item.sourceRef.id === q.id && item.sourceRef.nodeId === this.nodeId) : null;
      const item = (last && outreach.reopen?.(last.id))
        || outreach.append({ type: 'fleet-question', sourceRef: { kind: 'fleet', id: q.id, nodeId: this.nodeId },
          ...shown, needsDecision: classifyAsk(q) === 'decision', dedupeOpen: true });
      // A reworded question ("4 stuck" -> "5 stuck") updates that copy in place.
      if (item?.id) outreach.update?.(item.id, shown);
    }
  }

  loadDeliveredChatNoticeIds() {
    if (!this.deliveredChatNoticesFile) return [];
    const saved = readJsonFile(this.deliveredChatNoticesFile, null);
    return saved?.nodeId === this.nodeId && Array.isArray(saved.ids)
      ? saved.ids.filter((id) => typeof id === 'string').slice(-200)
      : [];
  }
  markChatNoticeDelivered(id) {
    if (typeof id !== 'string' || !id) return;
    if (!this.deliveredChatNoticeIds.includes(id)) {
      this.deliveredChatNoticeIds.push(id);
      if (this.deliveredChatNoticeIds.length > 200) {
        this.deliveredChatNoticeIds.splice(0, this.deliveredChatNoticeIds.length - 200);
      }
      if (this.deliveredChatNoticesFile) {
        try { writeJsonAtomic(this.deliveredChatNoticesFile, { nodeId: this.nodeId, ids: this.deliveredChatNoticeIds }); } catch { /* in-memory set still dedupes */ }
      }
    }
  }
  // The owner reads the main's shared Supervisor thread (including the
  // phone's morning-brief route). Scheduled reports are not proactive asks.
  postScheduledBrief(text, { messageId, metadata, media, at = new Date().toISOString() }) {
    const store = this.runtime.agentHost?.store;
    const result = appendSharedThreadMessages(store, 'supervisor', {
      messages: [{ id: messageId, role: 'assistant', text: redactSecrets(text), at, portfolioBrief: metadata, media }]
    });
    const sessionId = 'devices:supervisor:main';
    const saved = row => row.id === messageId && row.role === 'assistant'
      && row.metadata?.kind === 'portfolio_brief' && row.metadata.scheduledJobId === metadata.scheduledJobId;
    const session = store.getSession(sessionId);
    if (!session.messages.some(saved) && !store.archivedMessages?.(sessionId)?.some(saved)) {
      return { posted: false, reason: 'brief-not-persisted' };
    }
    if (result.appended.length) this.runtime.events?.emit?.('conversation.updated', { sessionId, at, metadata });
    return { posted: true, deliveredLocal: true, messageId };
  }

  mirrorPendingChatNotices(notices, sourceNodeId = this.nodeId) {
    if (!Array.isArray(notices) || !notices.length) return;
    const sessionStore = this.runtime?.agentHost?.store;
    if (!sessionStore || typeof sessionStore.appendMessage !== 'function') return;
    const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
    for (const notice of notices) {
      if (!notice || typeof notice.id !== 'string' || !notice.id || typeof notice.text !== 'string' || !notice.text) continue;
      // Older hubs marked a proactive notice handled even when suppressed.
      // Never use that bit as evidence that a scheduled brief was persisted.
      const receiptId = notice.kind === 'portfolio_brief' ? 'brief:' + notice.id : notice.id;
      if (this.deliveredChatNoticeIds.includes(receiptId) || this.deliveringChatNoticeIds.has(notice.id)) continue;
      const noticeAtMs = Date.parse(String(notice.at ?? ''));
      if (Number.isFinite(noticeAtMs) && noticeAtMs < cutoffMs) continue;
      this.deliveringChatNoticeIds.add(notice.id);
      const task = (async () => {
        const atIso = typeof notice.at === 'string' ? notice.at : new Date().toISOString();
        const kind = typeof notice.kind === 'string' ? notice.kind : 'proactive_supervisor';
        if (kind === 'portfolio_brief') {
          const meta = notice.metadata;
          const job = { id: meta?.scheduledJobId, name: meta?.scheduledJobName, input: { project: meta?.project } };
          if (sourceNodeId !== this.nodeId || !/^msg_brief_[a-f0-9]{16}$/.test(notice.id)
              || !scheduledPortfolioCadence(job) || notice.proactive !== false) return;
          const metadata = { kind, scheduledJobId: job.id, scheduledJobName: job.name,
            stoppedAtProviderFailure: Boolean(meta.stoppedAtProviderFailure) };
          const receipt = this.postScheduledBrief(notice.text, { messageId: notice.id, metadata, at: atIso, media: meta.media });
          if (!receipt.posted) return;
          // Retry a failed inbox write independently of the idempotent chat append.
          const outreach = this.runtime.outreach;
          const existing = outreach.list().find(item => item.sourceRef?.messageId === notice.id);
          if (existing) {
            // A previous synchronous snapshot failure can leave the item in
            // memory. Retry that write before confirming it to the worker.
            outreach.snapshot();
          } else {
            const item = outreach.append({ type: 'scheduled-run',
              sourceRef: { kind: 'cron', id: job.id, nodeId: this.nodeId, messageId: notice.id },
              title: job.name || 'Portfolio Brief', summary: redactSecrets(notice.text).slice(0, 2000), actions: ['dismiss'] });
            if (!item?.id) return;
          }
          outreach.flushHeldWrites?.();
          if (outreach.lastWriteError) return;
          this.markChatNoticeDelivered(receiptId);
          return;
        }
        const basePayload = {
          id: notice.id,
          role: 'assistant',
          text: notice.text,
          at: atIso,
          ...(notice.replyToMessageId ? { replyToMessageId: notice.replyToMessageId } : {}),
          ...(notice.threadRootId ? { threadRootId: notice.threadRootId } : {}),
          ...(notice.replyToText ? { replyToText: notice.replyToText } : {}),
          proactive: notice.proactive !== false,
          proactiveMeta: { kind, mirroredFromNode: this.nodeId }
        };
        const cleanMetadata = notice.metadata && typeof notice.metadata === 'object'
          ? Object.fromEntries(Object.entries(notice.metadata).filter(([k]) => k !== 'rawContext'))
          : {};
        const rawContext = typeof notice.metadata?.rawContext === 'string' && notice.metadata.rawContext.trim()
          ? notice.metadata.rawContext.trim().slice(0, 2400)
          : null;
        const explicitCards = normalizeDecisionCards(notice.decisionCards ?? notice.metadata?.decisionCards);
        const persistFn = (finalText, reviewedFlag) => {
          const finalCards = explicitCards.length
            ? explicitCards
            : (basePayload.proactive
                ? synthesizeDecisionCardsFromProactiveText(finalText, {
                    messageId: notice.id,
                    targetThreadKey: notice.threadKey ?? notice.metadata?.threadKey ?? null
                  })
                : []);
          const appendedRes = appendSharedThreadMessages(sessionStore, 'supervisor', {
            conversationId: 'main',
            messages: [{
              ...basePayload,
              text: finalText,
              ...(finalCards.length ? { decisionCards: finalCards } : {}),
              proactiveMeta: { ...basePayload.proactiveMeta, ...(reviewedFlag ? { agentReviewed: true } : {}) }
            }]
          });
          if ((appendedRes?.appended?.length ?? 0) > 0) {
            this.runtime?.events?.emit?.('conversation.updated', {
              sessionId: 'devices:supervisor:main',
              proactive: true,
              at: atIso,
              metadata: cleanMetadata
            });
          }
          return { ok: true };
        };
        if (typeof this.runtime?.hubProactiveGuard?.evaluate === 'function') {
          const isRewriteOnly = kind === 'follow_through_verification'
            || kind === 'handoff-watch-result'
            || kind === 'handoff-watch-question-card'
            || kind === 'agent_question_card';
          const verdict = await this.runtime.hubProactiveGuard.evaluate({
            text: notice.text,
            sourceText: rawContext,
            kind,
            alreadyAgentReviewed: false,
            rewriteOnly: isRewriteOnly,
            persist: async (finalText, { agentReviewed } = {}) => persistFn(finalText, agentReviewed === true)
          });
          const deferred = Boolean(verdict?.deferred === true || verdict?.reason === 'hub_cooldown' || verdict?.reason === 'persist_failed');
          if (!deferred) this.markChatNoticeDelivered(notice.id);
        } else {
          persistFn(notice.text, false);
          this.markChatNoticeDelivered(notice.id);
        }
      })();
      task.catch(() => {}).finally(() => {
        this.deliveringChatNoticeIds.delete(notice.id);
      });
    }
  }

  mirrorActiveWork(activeWork) {
    const outreach = this.runtime?.outreach;
    this.mirrorRecheckNotifications(activeWork?.recheckNotifications);
    if (!activeWork || !Array.isArray(activeWork.prompts)) return;
    const prompts = activeWork.prompts.filter((prompt) => prompt?.id && prompt?.mark);
    this.activeWorkSignature = JSON.stringify(prompts.map((prompt) => [prompt.id, prompt.mark]).sort());
    if (!outreach) return;
    const openIds = new Set(prompts.map((prompt) => String(prompt.id)));
    for (const item of outreach.list()) {
      if (item.sourceRef?.kind === 'active-work'
          && item.sourceRef.nodeId === this.nodeId
          && ['unseen', 'seen'].includes(item.status)
          && !openIds.has(String(item.sourceRef.id))) {
        outreach.resolve(item.id, 'resolved', { status: 'dismissed' });
      }
    }
    const existing = outreach.list();
    for (const prompt of prompts) {
      const sourceRef = { kind: 'active-work', id: prompt.id, nodeId: this.nodeId, mark: prompt.mark };
      const shown = {
        title: prompt.title,
        summary: prompt.summary,
        actions: Array.isArray(prompt.actions) && prompt.actions.length ? prompt.actions : ['dismiss']
      };
      const current = existing.find((item) => item.sourceRef?.kind === 'active-work'
        && item.sourceRef.nodeId === this.nodeId
        && String(item.sourceRef.id) === String(prompt.id));
      const markChanged = Boolean(current && current.sourceRef?.mark !== prompt.mark);
      const sourceReopened = Boolean(current
        && current.status === 'dismissed'
        && current.decision === 'resolved');
      let item = (markChanged || sourceReopened) ? (outreach.reopen?.(current.id) ?? null) : current;
      if (!item && current && ['unseen', 'seen'].includes(current.status)) item = current;
      if (!item) {
        item = outreach.append({
          type: 'fleet-active-work',
          sourceRef,
          ...shown,
          needsDecision: false,
          // A dismissed record cannot be reopened for a changed mark. Do not
          // let an open-record dedupe rule suppress the replacement notice.
          dedupeOpen: !markChanged
        });
      }
      if (item?.id) outreach.update?.(item.id, { ...shown, sourceRef });
    }
  }

  // A recheck's result is a one-time notice, not a live prompt: post each
  // once, and never again once the owner has seen or dismissed it.
  mirrorRecheckNotifications(notifications) {
    const outreach = this.runtime?.outreach;
    if (!outreach || !Array.isArray(notifications)) return;
    const posted = new Set(outreach.list()
      .filter((item) => item.sourceRef?.kind === 'active-work-recheck' && item.sourceRef.nodeId === this.nodeId)
      .map((item) => String(item.sourceRef.id)));
    for (const notice of notifications) {
      if (!notice?.id || !notice.title || posted.has(String(notice.id))) continue;
      // The coding node folded it into the item's open follow-through prompt,
      // which mirrorActiveWork already carries here: a second entry would
      // notify the owner twice about one blocker.
      if (notice.reusedPrompt === true) continue;
      outreach.append({
        type: 'fleet-active-work-recheck',
        sourceRef: { kind: 'active-work-recheck', id: notice.id, itemId: notice.itemId ?? null, nodeId: this.nodeId },
        title: notice.title,
        summary: notice.summary ?? '',
        actions: ['dismiss'],
        needsDecision: false
      });
      posted.add(String(notice.id));
    }
  }
}

// Hub-owned records survive a Mac outage. Only the pinned coding node runs fixes.
export class SelfFixHub {
  constructor({ store, runtime, config = resolveFleetConfig(), nodeId = process.env.OPENAGI_CODING_SUPERVISOR_NODE }) {
    this.store = store; this.runtime = runtime; this.config = config; this.nodeId = nodeId;

  }
  async dispatch(operation, payload = {}) {
    if (!this.nodeId || !this.runtime?.nodeCapabilities?.dispatch) throw new Error("Coding node is offline or not configured.");
    const snapshot = await this.runtime.nodeCapabilities.dispatch(this.nodeId, "self-fix", operation, payload, { timeoutMs: 30000 });
    if (!Array.isArray(snapshot?.fixes) || !Array.isArray(snapshot?.selfSessions)) throw new Error("Invalid self-fix response.");
    for (const fix of snapshot.fixes) {
      const existing = this.store.fix(fix.id);
      if (!existing) continue;
      let revision = this.store.fixCommands()["revise:" + fix.id];
      if (revision && (fix.ownerRounds ?? 0) >= 1 && !fix.revisionRequests?.includes(revision.payload.requestId)) {
        this.store.clearFixCommand("revise:" + fix.id);
        revision = null;
      }
      if (revision && fix.state === "owner-ask" && !fix.revisionRequests?.includes(revision.payload.requestId)) continue;
      // A stop the Mac has not received yet wins over stale status.
      if (existing.state === "abandoned" && fix.state !== "abandoned") continue;
      const stateChanged = existing.state !== fix.state;
      this.store.updateFix(fix.id, fix);
      if (stateChanged && !snapshot.actions?.length) this.store.recordAction({ kind: "self-fix", fixId: fix.id, state: fix.state, status: fix.state === "failed" ? "failed" : "done" });
    }
    const knownActions = new Set(this.store.actions(1000).map((action) => action.id));
    for (const action of snapshot.actions ?? []) {
      if (action.kind === "self-fix" && this.store.fix(action.fixId) && !knownActions.has(action.id)) this.store.recordAction(action);
    }
    if (snapshot.areaLocks && typeof snapshot.areaLocks === "object") {
      this.store.state.fixLocks = structuredClone(snapshot.areaLocks);
      this.store._save();
    }
    for (const session of snapshot.selfSessions) this.store.addSelfSession(session.id, session.fixId);
    for (const question of snapshot.questions ?? []) {
      if (question.dedupeKey?.startsWith("self-fix:failed:") || question.dedupeKey === "self-fix:token") {
        if (this.store.state.questions.some((item) => item.dedupeKey === question.dedupeKey && ["answered", "dismissed"].includes(item.status))) continue;
      }
      if (question.kind === "self-fix" && this.store.fix(question.meta?.fixId)?.state !== "owner-ask") continue;
      this.store.upsertQuestion(question);
    }
    for (const fix of this.store.fixes().filter((item) => item.state !== "owner-ask")) {
      const question = this.store.openQuestions().find((item) => item.dedupeKey === "self-fix:" + fix.id);
      if (question) this.store.resolveQuestion(question.id);
    }
    return snapshot;
  }
  async queue(input) {
    if (this.config.selfFix.mode === "off") throw new Error("Self-fix is off.");
    if (input.auto && (this.config.selfFix.mode !== "auto" || !(input.confidence >= 0.8))) throw new Error("Auto fixes need high confidence and auto mode.");
    const fix = this.store.queueFix(input);
    if (input.auto) this.store.updateFix(fix.id, { auto: true, confidence: input.confidence });
    this.store.recordAction({ kind: "self-fix", fixId: fix.id, state: "queued", status: "done" });
    await this.dispatch("start", { fix: this.store.fix(fix.id), auto: input.auto, confidence: input.confidence }).catch(() => {});
    return this.store.fix(fix.id);
  }
  async sync() {
    if (!this.nodeId || !this.runtime?.nodeCapabilities?.dispatch) return;
    for (const [key, command] of Object.entries(this.store.fixCommands()).filter(([, command]) => command.operation === "stop")) {
      await this.dispatch(command.operation, command.payload);
      this.store.clearFixCommand(key);
    }
    if (Object.values(this.store.fixCommands()).some((command) => command.operation === "revise")) await this.dispatch("list");
    for (const fix of this.store.fixes().filter((item) => item.state === "queued" && !this.store.fixCommands()["revise:" + item.id])) await this.dispatch("start", { fix, auto: fix.auto, confidence: fix.confidence });
    for (const [key, command] of Object.entries(this.store.fixCommands()).filter(([, command]) => command.operation !== "stop")) {
      const fix = this.store.fix(command.payload.id);
      if (command.operation === "revise" && fix && ((fix.ownerRounds ?? 0) >= 1 || ["done", "failed", "abandoned"].includes(fix.state)) && !fix.revisionRequests?.includes(command.payload.requestId)) {
        this.store.clearFixCommand(key);
        continue;
      }
      await this.dispatch(command.operation, command.payload);
      this.store.clearFixCommand(key);
    }
    if (this.store.fixes().some((fix) => !["done", "failed", "abandoned"].includes(fix.state))) await this.dispatch("list");
  }
  async revise(id, instructions) {
    const fix = this.store.fix(id);
    if (!fix) return null;
    if (["done", "failed", "abandoned"].includes(fix.state)) throw new Error("Only running or open fixes can be revised.");
    if ((fix.ownerRounds ?? 0) >= 1 || this.store.fixCommands()["revise:" + id]) throw new Error("Owner revision round cap reached.");
    const command = { operation: "revise", payload: { id, instructions, requestId: randomUUID() } };
    // Validate locally but do not duplicate the revision on node readback.
    fixRevision(fix, instructions);
    this.store.queueFixCommand("revise:" + id, command);
    if (fix.state === "owner-ask") {
      this.store.resolveQuestion(this.store.openQuestions().find((question) => question.dedupeKey === "self-fix:" + id)?.id);
      this.store.updateFix(id, { state: "queued", pendingRevision: instructions });
    }
    await this.dispatch(command.operation, command.payload).then(() => this.store.clearFixCommand("revise:" + id)).catch(() => {});
    return this.store.fix(id);
  }
  async stop(id) {
    const stopped = this.store.stopFix(id);
    for (const [key, command] of Object.entries(this.store.fixCommands())) if (command.operation === "revise" && (id === "all" || command.payload.id === id)) this.store.clearFixCommand(key);
    const command = { operation: "stop", payload: { id } };
    this.store.queueFixCommand("stop:" + id, command);
    await this.dispatch(command.operation, command.payload).then(() => this.store.clearFixCommand("stop:" + id)).catch(() => {});
    return stopped;
  }
  async answer(id, answer, actor = null) {
    const question = this.store.question(id);
    if (!question || question.status !== "open" || !question.options.includes(answer)) return null;
    if (question.kind !== "self-fix") return { question: this.store.answerQuestion(id, answer, actor), delivery: { status: "sent", detail: "Acknowledged" } };
    const fixId = question.meta?.fixId;
    if (answer === "Request changes") return { question, delivery: { status: "blocked", detail: "Use self_fix_revise or POST fixes/" + fixId + "/revise with your change instructions." } };
    if (answer === "Close PR") await this.dispatch("close", { id: fixId });
    return { question: this.store.answerQuestion(id, answer, actor), delivery: { status: "sent", detail: answer === "Review PR" ? question.prRef : "PR closed" } };
  }
}

function remoteSettingsFailure(error, action) {
  if (error?.unsupportedRoute) {
    return {
      ok: false,
      status: "unavailable",
      settings: null,
      detail: "This paired fleet computer does not support Paseo session settings yet. Update OpenAGI on that host."
    };
  }
  const fallback = action === "read"
    ? "Paseo session settings could not be read."
    : "Paseo session settings were not applied.";
  if (action === "update" && error?.uncertain === true) {
    return {
      ok: false,
      status: "unconfirmed",
      settings: error?.responseSettings ?? null,
      detail: clampText(String(error?.responseError || error?.message || fallback), 240)
    };
  }
  const byHttp = {
    403: "unauthorized",
    409: action === "read" ? "wrong-target" : "busy",
    422: "unsupported",
    502: "failed",
    503: "unavailable"
  };
  let status = "unavailable";
  if (error?.reached) {
    if (typeof error?.responseCode === "string" && error.responseCode) {
      status = error.responseCode;
    } else if (byHttp[error?.status]) {
      status = byHttp[error.status];
    } else if (Number.isInteger(error?.status) && error.status >= 500) {
      status = "failed";
    } else {
      status = "invalid";
    }
  }
  return {
    ok: false,
    status,
    settings: error?.responseSettings ?? null,
    detail: clampText(String(error?.responseError || error?.message || fallback), 240)
  };
}
