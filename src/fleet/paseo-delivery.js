import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { writeJsonAtomic } from "../file-utils.js";
import { clampText, parsePaseoThreadKey, redactSecrets, shortHash } from "./contracts.js";
import { isGoalCompatibleWithThread } from "./active-work.js";
import { withPaseo, hostApi, providerLimitNotice } from "./sources/paseo.js";
import { attachmentManifest, filesFingerprint } from "./handoff-blobs.js";
import { enforceCreatedPaseoSessionSettings } from "./paseo-settings.js";
import { priorityModelFor, priorityOrder } from "./provider-priority.js";
import { extractMentionedModelId, isProviderFailoverErrorReason, isRateLimitOrCooldownError } from "./proxy-health.js";

const active = new Set();

function resolvePaseoTarget(thread) {
  const parsed = parsePaseoThreadKey(thread?.key);
  const meta = thread?.meta && typeof thread.meta === "object" ? thread.meta : {};
  return {
    meta,
    serverId: meta.serverId ?? parsed?.serverId ?? null,
    agentId: thread?.id ?? parsed?.agentId ?? null
  };
}

function nonEmpty(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function timelineCursor(history) {
  const epoch = nonEmpty(history?.epoch);
  const seq = Number.isInteger(history?.endCursor?.seq)
    ? history.endCursor.seq
    : Number.isInteger(history?.window?.maxSeq) ? history.window.maxSeq : null;
  return epoch && seq !== null && seq >= 0 ? { epoch, seq } : null;
}

function receiptIds(receipt) {
  return new Set([
    receipt?.messageId,
    receipt?.clientMessageId,
    receipt?.providerMessageId,
  ].map(nonEmpty).filter(Boolean));
}

function entryIds(entry) {
  return [
    entry?.item?.messageId,
    entry?.item?.clientMessageId,
    entry?.providerMessageId,
    entry?.item?.providerMessageId,
  ].map(nonEmpty).filter(Boolean);
}

function receiptMessage(history, receipt) {
  const ids = receiptIds(receipt);
  return history.entries?.find(e => e.item?.type === "user_message" && entryIds(e).some(id => ids.has(id)));
}

/**
 * Confirm only evidence attributable to this receipt. A host may expose the
 * submitted client ID, a provider message ID, or the accepted turn ID. Text,
 * timestamps, and unrelated later activity are deliberately not evidence.
 */
export function confirmedPaseoTurn(history, receipt) {
  if (history.error || receipt.correlationMismatch) return false;
  const entries = history.entries ?? [];
  const ownTurn = nonEmpty(receiptMessage(history, receipt)?.turnId);
  const acceptedTurn = nonEmpty(receipt?.turnId);
  if (acceptedTurn && ownTurn && acceptedTurn !== ownTurn) return false;
  const turnIds = receiptTurnIds(receipt, acceptedTurn ?? ownTurn);
  if (!turnIds.size) return false;
  const activeTurn = history.agent?.activeTurn;
  return (turnIds.has(activeTurn?.turnId) && (history.agent?.status === "running" || Boolean(activeTurn)))
    || entries.some(e => e.item?.type === "assistant_message" && turnIds.has(e.turnId));
}

// The turns that are this receipt's own: the accepted or timeline turn ID,
// and the turn an ACP host (Antigravity through Paseo) names after the
// message that started it, "acp:<our message ID>". That name is derived from
// our own ID, so it is exact evidence, unlike timing or text. Such a host
// queues the message and may start its turn a minute later, never tagging
// the message entry with the turn.
function receiptTurnIds(receipt, turnId = null) {
  const ids = new Set(turnId ? [turnId] : []);
  for (const id of receiptIds(receipt)) ids.add(`acp:${id}`);
  return ids;
}

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);
const MAX_PASEO_IMAGES = 20;
const MAX_PASEO_IMAGE_BASE64_LEN = 7 * 1024 * 1024;

export function normalizePaseoImages(rawImages) {
  if (!Array.isArray(rawImages) || rawImages.length === 0) return [];
  const out = [];
  for (const item of rawImages) {
    if (out.length >= MAX_PASEO_IMAGES) break;
    if (!item || typeof item !== "object") continue;
    let data = typeof item.data === "string" ? item.data.trim() : "";
    let mimeType = typeof item.mimeType === "string" ? item.mimeType.trim().toLowerCase() : "";
    const dataUri = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(data);
    if (dataUri) {
      if (!mimeType) mimeType = dataUri[1].toLowerCase();
      data = dataUri[2].trim();
    }
    if (mimeType === "image/jpg") mimeType = "image/jpeg";
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) continue;
    const cleanBase64 = data.replace(/\s+/g, "");
    if (!cleanBase64 || cleanBase64.length > MAX_PASEO_IMAGE_BASE64_LEN) continue;
    if (!/^[A-Za-z0-9+/=_-]+$/.test(cleanBase64)) continue;
    out.push({ data: cleanBase64, mimeType });
  }
  return out;
}

function detectImmediatePaseoSystemError(history, receipt) {
  const entries = history?.entries ?? [];
  const ids = receiptIds(receipt);
  const ownIdx = entries.findIndex((e) => e?.item?.type === "user_message" && entryIds(e).some((id) => ids.has(id)));
  if (ownIdx < 0) return null;
  for (let idx = ownIdx + 1; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    if (entry?.item?.type === "error") {
      return clampText(redactSecrets(String(entry.item.message ?? "Paseo runtime error")), 160);
    }
    const said = String(entry?.item?.text ?? "").trim();
    if (entry?.item?.type === "assistant_message" && (/^\[System Error\]/i.test(said) || providerLimitNotice(said))) {
      return clampText(redactSecrets(String(entry.item.text ?? "").replace(/^\[System Error\]\s*/i, "")), 160);
    }
  }
  return null;
}

function confirmedOwnerSteeredOrQueuedMessage(history, receipt) {
  if (history?.error || receipt?.correlationMismatch) return false;
  const entries = history?.entries ?? [];
  const ids = receiptIds(receipt);
  const ownIdx = entries.findIndex((e) => e?.item?.type === "user_message" && entryIds(e).some((id) => ids.has(id)));
  if (ownIdx < 0) return false;
  if (detectImmediatePaseoSystemError(history, receipt)) return false;
  const after = entries.slice(ownIdx + 1);
  if (after.some((e) => ["assistant_message", "tool_call"].includes(e?.item?.type))) return true;
  // When steering/messaging an actively running Paseo session, the host
  // frequently retains the prior activeTurn.turnId (or queues our message with
  // a different/pending turnId) until the in-flight step yields. Seeing our
  // exact clientMessageId/messageId in the running session's timeline proves
  // delivery without guessing from unrelated activity.
  return history?.agent?.status === "running";
}

const hostUsageCache = new WeakMap();
const HOST_USAGE_TTL_MS = 5 * 60_000;

export function parseModelVersionScore(modelId, provider = "") {
  const raw = String(modelId ?? "").toLowerCase().replace(/-\d{8}(?=$|[^0-9])/g, "");
  const prov = String(provider ?? "").toLowerCase();
  let major = 0;
  let minor = 0;
  const claudeVer = /(?:opus|sonnet|haiku|fable)-(\d{1,2})(?:[.-](\d{1,2}))?(?!\d)/.exec(raw)
    ?? /claude-(\d{1,2})(?:[.-](\d{1,2}))?-(?:opus|sonnet|haiku)/.exec(raw);
  const gptVer = /gpt-(\d{1,2})(?:[.-](\d{1,2}))?(?!\d)/.exec(raw);
  const geminiVer = /gemini-(\d{1,2})(?:[.-](\d{1,2}))?(?!\d)/.exec(raw);
  const match = claudeVer || gptVer || geminiVer;
  if (match) {
    major = Number(match[1]) || 0;
    minor = Number(match[2]) || 0;
  }
  let tier = 50;
  if (prov === "claude" || /claude|opus|sonnet|haiku|fable/.test(raw)) {
    if (raw.includes("opus")) tier = 95;
    else if (raw.includes("fable")) tier = 80;
    else if (raw.includes("sonnet")) tier = 70;
    else if (raw.includes("haiku")) tier = 30;
  } else if (prov === "codex" || raw.includes("gpt")) {
    if (raw.includes("astra")) tier = 95;
    else if (raw.includes("sol")) tier = 90;
    else if (raw.includes("terra")) tier = 70;
    else if (raw.includes("mini") || raw.includes("nano") || raw.includes("luna")) tier = 25;
    else tier = 60;
  } else if (prov === "antigravity" || raw.includes("gemini")) {
    if (raw.includes("neon")) tier = 95;
    else if (raw.includes("carbon-high") || raw.includes("pro")) tier = 90;
    else if (raw.includes("argon-high")) tier = 80;
    else if (raw.includes("medium")) tier = 65;
  }
  return major * 100_000 + minor * 1_000 + tier * 10;
}

export async function readHostModelUsageCounts(api) {
  if (typeof api?.agents?.list !== "function") return new Map();
  const cached = hostUsageCache.get(api);
  if (cached && Date.now() - cached.at < HOST_USAGE_TTL_MS) {
    return cached.counts;
  }
  const counts = new Map();
  try {
    const res = await api.agents.list({
      filter: { includeArchived: false, includeBackground: true },
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 80 }
    });
    for (const entry of res?.entries ?? []) {
      const a = entry?.agent ?? entry;
      const model = String(a?.model ?? "").trim();
      const prov = String(a?.provider ?? "").trim().toLowerCase();
      if (!model) continue;
      const key = prov ? `${prov}/${model}` : model;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      counts.set(model, (counts.get(model) ?? 0) + 1);
    }
    hostUsageCache.set(api, { at: Date.now(), counts });
  } catch { /* fallback to version & preference ranking */ }
  return counts;
}

export function selectBestPaseoModel(providerEntry, { usageCounts = null, preferredModelId = null, excludeModelIds = [], allowOlderPreferred = false } = {}) {
  const rawModels = Array.isArray(providerEntry?.models)
    ? providerEntry.models.filter((m) => m?.id && m?.isSelectable !== false)
    : [];
  if (!rawModels.length) return null;
  const provider = String(providerEntry?.provider ?? "").toLowerCase();

  // Hard guard: never auto-select deprecated 4.x or 5.0 Claude models (e.g. Opus 4.7, Opus 5.0)
  // when 5.5+ models exist in the catalog, even if an older CLI marks one isDefault.
  const hasGen55PlusClaude = provider === "claude"
    && rawModels.some((m) => /(?:opus|sonnet|haiku)-(?:5[-.](?:[5-9]|\d{2})|[6-9])\b/.test(String(m.id).toLowerCase()));
  const hasGen5PlusClaude = provider === "claude"
    && rawModels.some((m) => /(?:opus|sonnet|haiku|fable)-[5-9]\b/.test(String(m.id).toLowerCase()));
  const deprecatedFiltered = rawModels.filter((m) => {
    const id = String(m.id).toLowerCase();
    if (/^claude[-/]?opus[- ]?5$/.test(id)) return false;
    if (hasGen55PlusClaude) {
      if (/^claude-3(?:[.-]|$)|(?:opus|sonnet|haiku)-[34]\b/.test(id)) return false;
      const m5 = /(?:opus|sonnet|haiku)-5(?:[-.](\d+))?(?:\[|$|-)/.exec(id);
      if (m5 && (m5[1] === undefined || Number(m5[1]) < 5)) return false;
      return true;
    }
    return !hasGen5PlusClaude || !/^claude-3(?:[.-]|$)|(?:opus|sonnet|haiku)-[34]\b/.test(id);
  });
  const excluded = new Set((Array.isArray(excludeModelIds) ? excludeModelIds : [excludeModelIds])
    .map((id) => String(id ?? "").trim().toLowerCase()).filter(Boolean));
  const candidates = deprecatedFiltered.filter((m) => !excluded.has(String(m.id).toLowerCase()));
  if (!candidates.length) return null;

  const pref = typeof preferredModelId === "string" ? preferredModelId.trim().toLowerCase() : "";
  if (pref) {
    const exact = candidates.find(
      (m) => String(m.id).toLowerCase() === pref || String(m.label ?? "").toLowerCase() === pref
    );
    if (exact) {
      if (allowOlderPreferred) return exact;
      // If the live catalog advertises a strictly newer semantic version of the
      // same tier or stronger flagship, automatically upgrade instead of staying pinned.
      const exactScore = parseModelVersionScore(exact.id, provider);
      const exactMajorMinor = Math.floor(exactScore / 1000);
      const newerBetter = candidates.filter((m) => {
        const sc = parseModelVersionScore(m.id, provider);
        const mm = Math.floor(sc / 1000);
        return mm > exactMajorMinor && (sc % 1000) >= (exactScore % 1000);
      }).sort((a, b) => parseModelVersionScore(b.id, provider) - parseModelVersionScore(a.id, provider));
      return newerBetter[0] ?? exact;
    }
  }

  let best = candidates[0];
  let bestScore = -Infinity;
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const m = candidates[idx];
    const id = String(m.id);
    const verScore = parseModelVersionScore(id, provider);
    const uses = usageCounts instanceof Map
      ? (usageCounts.get(`${provider}/${id}`) ?? usageCounts.get(id) ?? 0)
      : 0;
    // Usage is a tiny tie-breaker only (max +5), so historical session counts
    // can never hold selection back from a newer major/minor flagship release.
    const usageBonus = uses > 0 ? Math.min(5, Math.round(Math.log2(1 + uses))) : 0;
    const catalogOrderBonus = Math.max(0, 20 - idx);
    const total = verScore + usageBonus + catalogOrderBonus;
    if (total > bestScore) {
      bestScore = total;
      best = m;
    }
  }
  return best;
}

export function resolveDefaultPaseoModeId(
  providerEntry,
  { permissionMode = "bypass", explicitModeId = null, sourceAgent = null } = {}
) {
  if (typeof explicitModeId === "string" && explicitModeId.trim()) {
    return explicitModeId.trim();
  }
  const provider = String(providerEntry?.provider ?? "").toLowerCase();
  const modes = Array.isArray(providerEntry?.modes)
    ? providerEntry.modes.filter((m) => m?.id && m.id !== "plan")
    : [];
  const modeIds = new Set(modes.map((m) => String(m.id)));

  // Owner default: bypass permissions unless explicitly requested otherwise.
  if (permissionMode === "bypass") {
    if (modeIds.has("bypassPermissions")) return "bypassPermissions";
    if (modeIds.has("full-access")) return "full-access";
    if (modeIds.has("full")) return "full";
    if (provider === "claude") return "bypassPermissions";
    if (provider === "codex" || provider === "antigravity") return "full-access";
  }

  if (permissionMode === "ask") {
    if (modeIds.has("default")) return "default";
    if (modeIds.has("auto")) return "auto";
    return provider === "claude" ? "default" : "auto";
  }

  const sourceMode = String(sourceAgent?.modeId ?? "").trim();
  if (["full-access", "bypassPermissions"].includes(sourceMode)) {
    if (modeIds.has("bypassPermissions")) return "bypassPermissions";
    if (modeIds.has("full-access")) return "full-access";
  }
  const def = String(providerEntry?.defaultModeId ?? "").trim();
  if (def && def !== "plan") return def;
  for (const candidate of ["bypassPermissions", "full-access", "auto", "auto-review", "acceptEdits", "default"]) {
    if (modeIds.has(candidate)) return candidate;
  }
  if (provider === "claude") return "bypassPermissions";
  if (provider === "codex" || provider === "antigravity") return "full-access";
  return modes[0]?.id ?? null;
}

export function resolveModelThinkingOptionId(modelObj, requestedEffort, fallbackEffort = "high") {
  const raw = String(requestedEffort ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  let norm = raw;
  if (!norm || norm === "medium") norm = fallbackEffort;
  else if (norm === "extra_high" || norm === "x_high") norm = "xhigh";
  else if (norm === "maximum") norm = "max";

  const opts = Array.isArray(modelObj?.thinkingOptions) ? modelObj.thinkingOptions.filter((o) => o?.id) : [];
  if (opts.length === 0) return norm;

  const aliases = norm === "max"
    ? ["max", "xhigh", "high"]
    : norm === "xhigh"
      ? ["xhigh", "max", "high"]
      : norm === "high"
        ? ["high", "xhigh", "max"]
        : norm === "low"
          ? ["low", "medium", "high"]
          : norm === "minimal"
            ? ["minimal", "low"]
            : [norm, fallbackEffort];

  for (const candidate of aliases) {
    const exact = opts.find((o) => String(o.id).toLowerCase() === candidate || String(o.label ?? "").toLowerCase() === candidate);
    if (exact?.id) return String(exact.id);
  }
  const fuzzy = opts.find((o) => {
    const hay = `${o.id} ${o.label ?? ""}`.toLowerCase();
    return aliases.some((a) => hay.includes(a));
  });
  return fuzzy?.id ? String(fuzzy.id) : String(opts[opts.length - 1].id);
}

function selectPreferredModel(providerEntry, usageCounts = null, preferredModelId = null, options = {}) {
  return selectBestPaseoModel(providerEntry, { usageCounts, preferredModelId, ...options });
}

// A replacement or recovered session keeps the owner's saved permission
// policy (bypass / auto / ask); it is never escalated past it.
function normalizePermissionMode(mode) {
  const value = String(mode ?? "").toLowerCase();
  return ["bypass", "auto", "ask"].includes(value) ? value : "bypass";
}

function selectExecutionModeId(providerEntry, sourceAgent = null, permissionMode = "bypass") {
  return resolveDefaultPaseoModeId(providerEntry, { permissionMode: normalizePermissionMode(permissionMode), sourceAgent });
}

function normalizeFailoverTitle(raw) {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^(?:continu(?:e|ing)|resume|resuming)\s+/i, "")
    .trim();
}

// A Paseo session's state as the failover reads it: busy (a turn is open),
// sleeping (its process closed, still unarchived), error, idle, archived.
export function paseoAgentState(agent) {
  if (!agent) return "unknown";
  if (agent.archivedAt) return "archived";
  const status = String(agent.status ?? "").toLowerCase();
  if (agent.activeTurn || ["running", "initializing"].includes(status)) return "busy";
  if (status === "closed") return "sleeping";
  if (status === "error") return "error";
  if (status === "idle") return "idle";
  return "unknown";
}

export function titlesMatchForFailover(sourceTitle, candidateTitle) {
  const src = normalizeFailoverTitle(sourceTitle);
  const cand = normalizeFailoverTitle(candidateTitle);
  if (!src || !cand) return false;
  if (src === cand) return true;
  if (src.length >= 12 && cand.length >= 12 && (src.startsWith(cand) || cand.startsWith(src))) return true;
  const srcTokens = src.split(" ").filter((t) => t.length >= 3);
  const candTokens = new Set(cand.split(" ").filter((t) => t.length >= 3));
  if (srcTokens.length >= 3 && candTokens.size >= 3) {
    const overlap = srcTokens.filter((t) => candTokens.has(t)).length;
    return overlap >= Math.ceil(Math.min(srcTokens.length, candTokens.size) * 0.75);
  }
  return false;
}

const paseoAutoResumeCache = new Map();
const PASEO_AUTO_RESUME_ERROR_CACHE_MS = 15_000;

export function clearPaseoAutoResumeCache() {
  paseoAutoResumeCache.clear();
}

// Checks whether the Paseo `auto-resume` plugin is enabled and running on the
// target host. Returns { active: true } when confirmed running, { active: false }
// when plugin listing succeeded for that host and `auto-resume` is missing,
// disabled, or failed, and { active: null } when plugin state cannot be verified
// (so callers safely fail closed and avoid double-switching).
export async function checkPaseoAutoResumeActive({
  config,
  serverId = "local",
  factory,
  now = Date.now(),
  cacheMs = 60_000,
  forceRefresh = false
} = {}) {
  if (!config?.paseo?.enabled) {
    return { active: null, detail: "Paseo is not enabled." };
  }
  const targetServerId = String(serverId ?? "").trim() || "local";
  const cacheKey = `${config.paseo.url ?? "ws://127.0.0.1:6767/ws"}|${targetServerId}`;
  const useCache = !factory && cacheMs > 0;
  if (useCache && !forceRefresh) {
    const cached = paseoAutoResumeCache.get(cacheKey);
    if (cached && now >= cached.at && (now - cached.at) < cached.ttlMs) {
      return cached.result;
    }
  }
  let result;
  try {
    result = await withPaseo(config, async (client, signal) => {
      const selfServerId = client?.getLastServerInfoMessage?.()?.serverId ?? null;
      let api = null;
      if (typeof client?.hosts?.list === "function") {
        api = await hostApi(client, targetServerId);
      } else if (targetServerId === "local" || (selfServerId && selfServerId === targetServerId)) {
        api = client;
      } else {
        return { active: null, detail: "plugin list unavailable for remote host" };
      }
      if (api === client && targetServerId !== "local" && selfServerId && selfServerId !== targetServerId) {
        return { active: null, detail: "plugin list unavailable for remote host" };
      }
      if (typeof api?.listPlugins !== "function") {
        return { active: null, detail: targetServerId === "local" ? "plugin list unavailable" : "plugin list unavailable for remote host" };
      }
      const plugins = await api.listPlugins();
      signal?.throwIfAborted?.();
      if (!Array.isArray(plugins)) {
        return { active: null, detail: "unexpected plugin list response" };
      }
      const plugin = plugins.find((p) => p?.id === "auto-resume");
      if (!plugin) {
        return { active: false, detail: "auto-resume plugin not installed on host" };
      }
      if (plugin.enabled !== false && plugin.status === "running") {
        return { active: true, detail: "auto-resume plugin running on host" };
      }
      const state = plugin.enabled === false ? "disabled" : (plugin.status || "inactive");
      return { active: false, detail: `auto-resume plugin is ${state} on host` };
    }, factory);
  } catch (err) {
    result = { active: null, detail: clampText(redactSecrets(String(err?.message ?? "plugin check failed")), 160) };
  }
  if (useCache) {
    const ttlMs = result.active === null ? Math.min(cacheMs, PASEO_AUTO_RESUME_ERROR_CACHE_MS) : cacheMs;
    paseoAutoResumeCache.set(cacheKey, { at: now, ttlMs, result });
  }
  return result;
}

// Reads one Paseo session by id, whatever its age or place in a list.
// ok:false means its state is unknown (host offline, read failed, no such
// session returned): the caller must not treat that as "gone".
export async function readPaseoAgent({ config, serverId, agentId, factory } = {}) {
  if (!config?.paseo?.enabled || !serverId || !agentId) return { ok: false, detail: "Paseo is not enabled for this session." };
  try {
    return await withPaseo(config, async (client, signal) => {
      const api = await hostApi(client, serverId);
      if (typeof api?.agents?.ref !== "function") return { ok: false, detail: "Paseo host cannot read a session by id." };
      const ref = api.agents.ref(agentId);
      await ref.refresh();
      signal.throwIfAborted();
      const agent = typeof ref.current === "function" ? ref.current() : null;
      if (!agent || String(agent.id ?? "") !== String(agentId)) return { ok: false, detail: "Paseo returned no record for this session." };
      return { ok: true, agent };
    }, factory);
  } catch (err) {
    return { ok: false, detail: clampText(redactSecrets(String(err?.message ?? "Paseo read failed")), 160) };
  }
}

const FAILOVER_LIST_PAGES = 20;

// Every unarchived session on the host, or why the list is not complete.
// A failover may only conclude "no continuation exists" from a full list.
async function listAllPaseoAgents(api, signal) {
  if (typeof api?.agents?.list !== "function") return { ok: false, detail: "Paseo host cannot list sessions." };
  const all = [];
  const seen = new Set();
  let cursor = null;
  for (let page = 0; page < FAILOVER_LIST_PAGES; page += 1) {
    let listed;
    try {
      listed = await api.agents.list({
        filter: { includeArchived: false, includeBackground: true },
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 100, ...(cursor ? { cursor } : {}) }
      });
    } catch (err) {
      return { ok: false, detail: `Paseo session list failed: ${clampText(redactSecrets(String(err?.message ?? "error")), 120)}` };
    }
    signal?.throwIfAborted?.();
    if (listed?.error) return { ok: false, detail: `Paseo session list failed: ${clampText(redactSecrets(String(listed.error?.message ?? listed.error)), 120)}` };
    const entries = Array.isArray(listed?.entries)
      ? listed.entries.map((entry) => entry?.agent ?? entry).filter(Boolean)
      : (Array.isArray(listed) ? listed : null);
    if (!entries) return { ok: false, detail: "Paseo session list returned no entries field." };
    all.push(...entries);
    if (!listed?.pageInfo?.hasMore) return { ok: true, agents: all };
    cursor = listed.pageInfo.nextCursor ?? null;
    if (!cursor || seen.has(cursor)) return { ok: false, detail: "Paseo session list is partial (no next page)." };
    seen.add(cursor);
  }
  return { ok: false, detail: `Paseo session list is partial (more than ${FAILOVER_LIST_PAGES} pages).` };
}

// Automatically switches a quota-exhausted or auth-blocked Paseo coding session
// onto another healthy provider (e.g. Codex -> Claude or Antigravity) in the
// exact same host & working directory, preserving bounded transcript + goal context.
//
// allowCreate:false only adopts a matching continuation, never creates one
// (an earlier create is unconfirmed). ownerApproved: the owner said create
// one even though the list could not be read in full. beforeCreate runs
// (and is awaited) right before Paseo is asked to create the session, so
// the caller can record the attempt durably first; if it throws, nothing
// is created. excludeAgentIds: sessions that must not be adopted (the
// source's own failover ancestors).
export function formatFailoverExcerpt(raw, max) {
  const clean = redactSecrets(String(raw ?? "")).replace(/\r\n/g, "\n").trim();
  if (!clean) return "";
  if (!Number.isFinite(max) || max <= 0 || clean.length <= max) return clean;
  const slice = clean.slice(0, max - 1);
  // Prefer a clean sentence or word boundary so prompts never cut mid-word
  // (e.g. "default-of...").
  const lastSentence = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf(".\n"), slice.lastIndexOf("\n"));
  if (lastSentence >= Math.floor(max * 0.65)) {
    return `${slice.slice(0, lastSentence + 1).trimEnd()}…`;
  }
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace >= Math.floor(max * 0.5)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice.trimEnd()}…`;
}

export function buildFailoverPriorTail(timelineEntries = [], fallbackConversation = [], { maxMessages = 6, maxPerMessage = 1600 } = {}) {
  const rawMessages = Array.isArray(timelineEntries) && timelineEntries.length
    ? timelineEntries
        .filter((e) => ["user_message", "assistant_message"].includes(e?.item?.type))
        .map((e) => ({
          role: e.item.type === "user_message" ? "user" : "assistant",
          text: String(e?.item?.text ?? "").trim()
        }))
    : (Array.isArray(fallbackConversation) ? fallbackConversation : [])
        .map((m) => ({
          role: m?.role === "user" ? "user" : "assistant",
          text: String(m?.text ?? "").trim()
        }));

  const cleaned = [];
  for (const msg of rawMessages) {
    if (!msg.text) continue;
    if (/^\[System Error\]/i.test(msg.text)) continue;
    // Strip repetitive supervisor auto-nudge boilerplate so it never crowds out
    // real owner instructions or assistant progress in failover handoffs.
    if (msg.role === "user" && /^\[OpenAGI supervisor\]/i.test(msg.text)) continue;
    const prev = cleaned[cleaned.length - 1];
    if (prev && prev.role === msg.role && prev.text === msg.text) continue;
    cleaned.push(msg);
  }

  return cleaned
    .slice(-maxMessages)
    .map((m) => `${m.role === "user" ? "Owner" : "Assistant"}: ${formatFailoverExcerpt(m.text, maxPerMessage)}`)
    .join("\n");
}

export async function failoverPaseoSessionProvider({
  config,
  thread,
  reason = "provider usage limit",
  goalContext = null,
  // null: the `providerPriority` preference decides the order (explicit lists
  // come from an owner-picked switch).
  preferredProviders = null,
  preferences = null,
  factory,
  permissionMode = "bypass",
  allowCreate = true,
  ownerApproved = false,
  beforeCreate = null,
  excludeAgentIds = [],
  excludeModelIds = [],
  unavailableModelsByProvider = null,
  exhaustedProviders = [],
  allowSameProvider = true,
  respawnSleeping = false
} = {}) {
  if (!config?.paseo?.enabled || thread?.kind !== "paseo") {
    return { ok: false, detail: "Paseo is not enabled for this thread." };
  }
  const serverId = thread?.meta?.serverId;
  const agentId = thread?.id;
  if (!serverId || !agentId) {
    return { ok: false, detail: "Missing Paseo serverId or agentId." };
  }

  return withPaseo(config, async (client, signal) => {
    const api = await hostApi(client, serverId);
    const ref = api.agents.ref(agentId);
    await ref.refresh().catch(() => {});
    signal.throwIfAborted();
    const agent = ref.current();
    const isBackgroundSubagent = Boolean(agent?.background === true || agent?.labels?.["paseo.parent-agent-id"]);
    if (isBackgroundSubagent && !ownerApproved) {
      return {
        ok: false,
        status: "skipped",
        detail: "Session is a background subagent owned by its parent agent; skipping top-level failover chat creation."
      };
    }
    const cwd = String(agent?.cwd ?? thread?.meta?.paseoCwd ?? "").trim();
    if (!cwd || typeof api?.providers?.waitForReady !== "function" || typeof api?.agents?.create !== "function") {
      return { ok: false, detail: "Paseo host does not expose provider catalog or session creation for this workspace." };
    }

    const currentProviderRaw = String(agent?.provider ?? thread?.meta?.provider ?? "").trim().toLowerCase();
    const exhaustedProvider = currentProviderRaw.split("/")[0] || "codex";
    // Paseo may expose a combined route (`codex/gpt-6.2-sol`) while leaving
    // `agent.model` unset. Keep the model so a same-provider recovery does
    // not adopt the exact route that just failed.
    const exhaustedModel = String(agent?.model ?? thread?.meta?.model ?? "").trim().toLowerCase()
      || currentProviderRaw.split("/").slice(1).join("/").trim();

    let timelineEntries = [];
    try {
      const history = await ref.timeline.refetch({ direction: "tail", limit: 30 });
      timelineEntries = Array.isArray(history?.entries) ? history.entries : [];
    } catch { /* fallback to cached thread conversation */ }
    signal.throwIfAborted();

    const snap = await api.providers.waitForReady({ cwd, timeoutMs: 8000 });
    const entries = Array.isArray(snap?.entries) ? snap.entries : [];
    const blockedProviders = new Set(
      (Array.isArray(exhaustedProviders) ? exhaustedProviders : [...(exhaustedProviders ?? [])])
        .map((p) => String(p ?? "").trim().toLowerCase())
        .filter(Boolean)
    );
    const readySameProvider = entries.filter(
      (e) => e?.status === "ready"
        && e?.provider
        && String(e.provider).toLowerCase() === exhaustedProvider
        && !blockedProviders.has(String(e.provider).toLowerCase())
    );
    const readyAlternates = entries.filter(
      (e) => e?.status === "ready"
        && e?.provider
        && String(e.provider).toLowerCase() !== exhaustedProvider
        && !blockedProviders.has(String(e.provider).toLowerCase())
    );
    const usageCounts = await readHostModelUsageCounts(api);
    const unavailableMap = unavailableModelsByProvider && typeof unavailableModelsByProvider === "object"
      ? unavailableModelsByProvider
      : {};
    const combinedReason = `${String(reason ?? "")} ${String(thread?.error?.text ?? "")}`;
    const healthySleepingRespawn = Boolean(respawnSleeping && !isProviderFailoverErrorReason(reason, thread?.error));
    const mentionedModel = !healthySleepingRespawn ? extractMentionedModelId(combinedReason) : null;
    const extraExcludedSame = [
      ...(Array.isArray(excludeModelIds) ? excludeModelIds : []),
      ...(mentionedModel ? [mentionedModel] : [])
    ]
      .map((m) => String(m ?? "").trim().toLowerCase())
      .filter(Boolean);
    const excludedModelsFor = (providerId) => {
      const p = String(providerId ?? "").trim().toLowerCase();
      const hostBlocked = Array.isArray(unavailableMap[p])
        ? unavailableMap[p].map((m) => String(m ?? "").trim().toLowerCase()).filter(Boolean)
        : [];
      const base = p === exhaustedProvider
        ? [...(healthySleepingRespawn ? [] : [exhaustedModel]), ...extraExcludedSame, ...hostBlocked]
        : hostBlocked;
      return [...new Set(base.filter(Boolean))];
    };
    const routeScopedFailure = !isRateLimitOrCooldownError(combinedReason)
      && /model|capacity|overload|route|unknown provider|unavailable/i.test(combinedReason)
      && !/usage|weekly|daily|session\s+limit|quota|rate\s+limit|logged\s*out|auth|no\s+auth\s+available|no\s+available\s+accounts|out\s+of\s+credits|all\s+accounts\s+(?:are\s+)?(?:disabled|exhausted|unavailable)|provider\s+(?:is\s+)?(?:disabled|unavailable)/i.test(combinedReason);
    // Prefer a different ready model on the same provider first (at most once
    // per chain via `allowSameProvider`). For a healthy sleeping respawn (no
    // provider error), keep the session's own ready provider/model when possible.
    let chosen = null;
    let chosenModel = null;
    if (healthySleepingRespawn) {
      for (const entry of readySameProvider) {
        const entryProviderLower = String(entry?.provider ?? "").toLowerCase();
        const preferredSameModel = exhaustedModel || priorityModelFor(preferences, entryProviderLower);
        const model = selectPreferredModel(entry, usageCounts, preferredSameModel, {
          excludeModelIds: excludedModelsFor(entry.provider)
        });
        if (model?.id) {
          chosen = entry;
          chosenModel = model;
          break;
        }
      }
    }
    if (!chosen) {
      for (const entry of (routeScopedFailure && allowSameProvider) ? readySameProvider : []) {
        const model = selectPreferredModel(entry, usageCounts, null, { excludeModelIds: excludedModelsFor(entry.provider) });
        if (model?.id) {
          chosen = entry;
          chosenModel = model;
          break;
        }
      }
    }
    if (!chosen && !readyAlternates.length) {
      return {
        ok: false,
        exhaustedProvider,
        detail: `No ready alternate model or provider is available on ${serverId} (exhausted: ${exhaustedProvider}).`
      };
    }

    if (!chosen) {
      const orderedAlternates = [];
      const providerOrder = Array.isArray(preferredProviders) && preferredProviders.length
        ? preferredProviders
        : priorityOrder(preferences);
      for (const pref of providerOrder) {
        const match = readyAlternates.find((e) => String(e.provider).toLowerCase() === String(pref).toLowerCase());
        if (match && !orderedAlternates.includes(match)) orderedAlternates.push(match);
      }
      for (const entry of readyAlternates) {
        if (!orderedAlternates.includes(entry)) orderedAlternates.push(entry);
      }
      for (const candidate of orderedAlternates) {
        const candProviderLower = String(candidate?.provider ?? "").toLowerCase();
        const defaultPreferredModel = priorityModelFor(preferences, candProviderLower);
        const model = selectPreferredModel(candidate, usageCounts, defaultPreferredModel, {
          excludeModelIds: excludedModelsFor(candProviderLower)
        });
        if (model?.id) {
          chosen = candidate;
          chosenModel = model;
          break;
        }
      }
    }
    if (!chosen?.provider || !chosenModel?.id) {
      return { ok: false, exhaustedProvider, detail: `No ready alternate provider on ${serverId} has a selectable model.` };
    }

    const priorTail = buildFailoverPriorTail(timelineEntries, thread?.meta?.conversation, { maxMessages: 6, maxPerMessage: 1600 });

    const rawSessionTitle = String(agent?.title ?? thread?.title ?? path.basename(cwd));
    const baseTitle = formatFailoverExcerpt(rawSessionTitle, 72) || path.basename(cwd);
    const promptTitle = formatFailoverExcerpt(rawSessionTitle, 240) || baseTitle;

    // Cross-host / restart guard: if Paseo already has an unarchived
    // alternate-provider continuation in the same cwd with a matching title
    // created around or after this failure, adopt it instead of cloning
    // again, whatever it is doing (busy, sleeping, or stopped on its own
    // limit: it owns the work either way). Only a complete list can prove
    // there is none: a list error or a partial list creates nothing.
    const listedAll = await listAllPaseoAgents(api, signal);
    if (!listedAll.ok && !ownerApproved) {
      return { ok: false, ambiguous: true, status: "ambiguous", exhaustedProvider, detail: listedAll.detail };
    }
    const existingEntries = listedAll.ok ? listedAll.agents : [];
    const errorAtMs = Date.parse(thread?.error?.at ?? thread?.lastAgentAt ?? "") || 0;
    const sourceCreatedMs = Date.parse(agent?.createdAt ?? "") || 0;
    const minCreatedMs = errorAtMs > 0 ? errorAtMs - 5 * 60_000 : sourceCreatedMs;
    // Sessions that handed their work to this one are never its continuation.
    const excluded = new Set((Array.isArray(excludeAgentIds) ? excludeAgentIds : []).map(String));
    const existing = existingEntries.find((cand) => {
      if (!cand?.id || cand.id === agentId || cand.archivedAt || excluded.has(String(cand.id))) return false;
      if (cand.background === true || cand.labels?.["paseo.parent-agent-id"]) return false;
      if (String(cand.cwd ?? "").trim() !== cwd) return false;
      const candRoute = String(cand.provider ?? "").trim().toLowerCase();
      const candParts = candRoute.split("/");
      const candProv = candParts[0];
      if (!candProv || blockedProviders.has(candProv)) return false;
      const candModel = String(cand.model ?? "").trim().toLowerCase() || candParts.slice(1).join("/").trim();
      const candExcludedModels = excludedModelsFor(candProv);
      if (candModel && candExcludedModels.includes(candModel)) return false;
      const sameProviderAlternate = candProv === exhaustedProvider
        && routeScopedFailure
        && allowSameProvider
        && candModel
        && candModel !== exhaustedModel;
      const sameProviderHealthyRespawn = healthySleepingRespawn && candProv === exhaustedProvider;
      if (candProv === exhaustedProvider && !sameProviderAlternate && !sameProviderHealthyRespawn) return false;
      if (!titlesMatchForFailover(baseTitle, cand.title)) return false;
      const candCreatedMs = Date.parse(cand.createdAt ?? cand.updatedAt ?? "") || 0;
      if (minCreatedMs > 0 && candCreatedMs > 0 && candCreatedMs < minCreatedMs) return false;
      return true;
    });
    if (existing) {
      const existingProvider = existing.model && !String(existing.provider ?? "").includes("/")
        ? `${existing.provider}/${existing.model}`
        : String(existing.provider || `${chosen.provider}/${chosenModel.id}`);
      return {
        ok: true,
        reused: true,
        oldKey: thread.key,
        newKey: `paseo:${serverId}.${existing.id}`,
        serverId,
        agentId: existing.id,
        exhaustedProvider,
        fromProvider: exhaustedProvider,
        fromModel: exhaustedModel || null,
        toProvider: String(existing.provider ?? "").trim().toLowerCase().split("/")[0] || String(chosen.provider).toLowerCase(),
        toModel: String(existing.model ?? "").trim().toLowerCase()
          || String(existing.provider ?? "").trim().toLowerCase().split("/").slice(1).join("/").trim()
          || String(chosenModel.id).toLowerCase(),
        provider: existingProvider,
        continuationStatus: paseoAgentState(existing),
        cwd,
        title: clampText(redactSecrets(String(existing.title ?? baseTitle)), 72) || baseTitle
      };
    }
    if (!allowCreate) {
      return { ok: false, ambiguous: true, status: "unconfirmed", exhaustedProvider, detail: "an earlier create was never confirmed and Paseo lists no match" };
    }

    const prLine = thread?.prRefs?.length ? `Linked PR(s): ${thread.prRefs.slice(0, 3).join(", ")}\n` : "";
    const compatibleGoal = goalContext?.goal && isGoalCompatibleWithThread(goalContext, {
      repo: thread?.repo ?? null,
      prRef: thread?.prRefs?.[0] ?? null,
      title: thread?.title ?? null
    }) ? goalContext : null;
    const goalLine = compatibleGoal
      ? `Tracked Goal: ${formatFailoverExcerpt(compatibleGoal.goal, 1500)}\nDefinition of Done: ${formatFailoverExcerpt(compatibleGoal.doneCriteria || "Verify all in-scope work is complete.", 2000)}\n`
      : "";
    const prompt = [
      healthySleepingRespawn
        ? `[OpenAGI supervisor] Continuing sleeping session "${promptTitle}" on ${chosen.provider}/${chosenModel.id}: ${formatFailoverExcerpt(reason, 300)}.`
        : `[OpenAGI supervisor] Automatic provider failover: continuing "${promptTitle}" on ${chosen.provider}/${chosenModel.id} because the previous ${exhaustedProvider} runtime hit ${formatFailoverExcerpt(reason, 300)}.`,
      prLine + goalLine,
      priorTail ? `${healthySleepingRespawn ? "Recent conversation before session slept:" : "Recent conversation before quota block:"}\n${priorTail}` : "",
      "Instructions: First run `git status -sb` and `git log -n 3 --oneline` in this workspace to inspect what already landed or is uncommitted. Continue the unfinished in-scope work seamlessly without redoing completed steps. Respect hard red lines: do not merge PRs, deploy to production, send external customer messages, or spend money without explicit owner confirmation."
    ].filter(Boolean).join("\n\n");

    const executionModeId = selectExecutionModeId(chosen, agent, permissionMode);
    const inheritedEffort = String(agent?.effectiveThinkingOptionId ?? agent?.thinkingOptionId ?? "").trim();
    const failoverEffort = resolveModelThinkingOptionId(chosenModel, inheritedEffort, "high");

    // Reuse the existing Paseo agent IN-PLACE when switching models on the
    // SAME provider instead of creating a duplicate chat in Recents.
    const sameProviderChoice = String(chosen.provider).toLowerCase() === exhaustedProvider;
    if (!healthySleepingRespawn && sameProviderChoice && typeof ref?.send === "function") {
      const atomicApply = ref?.applyConfig ?? api?.agents?.applyConfig ?? api?.applyAgentConfig ?? null;
      const setModelFn = ref?.setModel ?? api?.agents?.setModel ?? api?.setAgentModel ?? null;
      const setThinkingFn = ref?.setThinkingOption ?? api?.agents?.setThinkingOption ?? api?.setAgentThinkingOption ?? null;
      if (typeof atomicApply === "function" || typeof setModelFn === "function") {
        let mutated = false;
        try {
          if (typeof atomicApply === "function") {
            const cfg = {
              modelId: chosenModel.id,
              ...(failoverEffort ? { thinkingOptionId: failoverEffort } : {})
            };
            if (ref?.applyConfig === atomicApply) await atomicApply.call(ref, cfg);
            else await atomicApply.call(api?.agents?.applyConfig === atomicApply ? api.agents : api, agentId, cfg);
            mutated = true;
          } else {
            if (ref?.setModel === setModelFn) await setModelFn.call(ref, chosenModel.id);
            else await setModelFn.call(api?.agents?.setModel === setModelFn ? api.agents : api, agentId, chosenModel.id);
            if (failoverEffort && typeof setThinkingFn === "function") {
              try {
                if (ref?.setThinkingOption === setThinkingFn) await setThinkingFn.call(ref, failoverEffort);
                else await setThinkingFn.call(api?.agents?.setThinkingOption === setThinkingFn ? api.agents : api, agentId, failoverEffort);
              } catch { /* best-effort effort update */ }
            }
            mutated = true;
          }
        } catch {
          mutated = false;
        }
        if (mutated) {
          const inPlacePrompt = [
            `[OpenAGI supervisor] Switched this session in-place to ${chosen.provider}/${chosenModel.id} because the previous model (${exhaustedModel || exhaustedProvider}) hit ${clampText(redactSecrets(reason), 120)}.`,
            "Continue the unfinished in-scope work from where you left off without repeating completed external actions. Respect hard red lines: do not merge PRs, deploy to production, send external customer messages, or spend money without explicit owner confirmation."
          ].join("\n\n");
          try {
            await ref.send(inPlacePrompt, { messageId: randomUUID(), activeTurnBehavior: "steer" });
            return {
              ok: true,
              inPlace: true,
              reused: true,
              oldKey: thread.key,
              newKey: thread.key,
              serverId,
              agentId,
              exhaustedProvider,
              fromProvider: exhaustedProvider,
              fromModel: exhaustedModel || null,
              toProvider: String(chosen.provider).toLowerCase(),
              toModel: String(chosenModel.id).toLowerCase(),
              provider: `${chosen.provider}/${chosenModel.id}`,
              cwd,
              title: baseTitle
            };
          } catch { /* fall through to continuation creation if existing session cannot receive */ }
        }
      }
    }

    const createConfig = {
      provider: `${chosen.provider}/${chosenModel.id}`,
      thinkingOptionId: failoverEffort,
      ...(executionModeId ? { modeId: executionModeId } : {})
    };
    if (typeof beforeCreate === "function") await beforeCreate();
    const created = await api.agents.create({
      config: createConfig,
      cwd,
      title: baseTitle,
      labels: { "openagi.created_by": "supervisor" },
      prompt
    });
    if (!created?.id) {
      return { ok: false, exhaustedProvider, detail: "Paseo host returned no session id when creating failover continuation." };
    }
    await enforceCreatedPaseoSessionSettings(api, created, created.id, createConfig, { permissionMode }).catch(() => {});

    // If the failed source chat was itself a supervisor-created failover clone
    // with no owner replies, archive it so dead intermediate clones never pile
    // up next to the live continuation in Recents.
    const sourceWasSupervisorClone = String(agent?.labels?.["openagi.created_by"] ?? "").trim().toLowerCase() === "supervisor";
    const ownerSpokeInSource = timelineEntries.some(
      (e) => e?.item?.type === "user_message" && !String(e?.item?.text ?? "").trim().startsWith("[OpenAGI supervisor]")
    );
    let archivedSource = false;
    if (sourceWasSupervisorClone && !ownerSpokeInSource && typeof ref?.archive === "function") {
      try {
        await ref.archive();
        archivedSource = true;
      } catch { /* best-effort cleanup */ }
    }

    return {
      ok: true,
      oldKey: thread.key,
      newKey: `paseo:${serverId}.${created.id}`,
      serverId,
      agentId: created.id,
      exhaustedProvider,
      fromProvider: exhaustedProvider,
      fromModel: exhaustedModel || null,
      toProvider: String(chosen.provider).toLowerCase(),
      toModel: String(chosenModel.id).toLowerCase(),
      provider: `${chosen.provider}/${chosenModel.id}`,
      ...(archivedSource ? { archivedSource: true } : {}),
      cwd,
      title: baseTitle
    };
  }, factory);
}

async function recoverDisconnectedPaseoSession({ api, agent, thread, baselineEntries, text, images, serverId, permissionMode = "bypass", preferences = null }) {
  const cwd = String(agent?.cwd ?? thread?.meta?.paseoCwd ?? "").trim();
  if (!cwd || typeof api?.providers?.waitForReady !== "function" || typeof api?.agents?.create !== "function") {
    return null;
  }
  const snap = await api.providers.waitForReady({ cwd, timeoutMs: 8000 });
  const entries = Array.isArray(snap?.entries) ? snap.entries : [];
  const ready = priorityOrder(preferences)
    .map((prov) => entries.find((e) => e?.status === "ready" && String(e?.provider ?? "").toLowerCase() === prov))
    .find(Boolean)
    ?? entries.find((e) => e?.status === "ready");
  const usageCounts = await readHostModelUsageCounts(api);
  const readyProvLower = String(ready?.provider ?? "").toLowerCase();
  const model = selectBestPaseoModel(ready, {
    usageCounts,
    preferredModelId: priorityModelFor(preferences, readyProvLower)
  });
  if (!ready?.provider || !model?.id) return null;

  const priorTail = buildFailoverPriorTail(baselineEntries, [], { maxMessages: 6, maxPerMessage: 1600 });
  const cleanOriginal = String(text ?? "").replace(/^\[OpenAGI supervisor\]\s*(?:Owner says:\s*)?/i, "").trim();
  const rawRecoveryTitle = String(agent?.title ?? thread?.title ?? path.basename(cwd));
  const baseTitle = formatFailoverExcerpt(rawRecoveryTitle, 72) || path.basename(cwd);
  const promptTitle = formatFailoverExcerpt(rawRecoveryTitle, 240) || baseTitle;
  const recoveryPrompt = priorTail
    ? `Continuing from Paseo session "${promptTitle}" (whose previous ${agent?.provider ?? "agent"} runtime disconnected).\n\nRecent context:\n${priorTail}\n\nNew owner request:\n${cleanOriginal || text}`
    : (cleanOriginal || text);

  const executionModeId = selectExecutionModeId(ready, agent, permissionMode);
  const inheritedEffort = String(agent?.effectiveThinkingOptionId ?? agent?.thinkingOptionId ?? "").trim();
  const recoveryEffort = resolveModelThinkingOptionId(model, inheritedEffort, "high");
  const createConfig = {
    provider: `${ready.provider}/${model.id}`,
    thinkingOptionId: recoveryEffort,
    ...(executionModeId ? { modeId: executionModeId } : {})
  };
  const created = await api.agents.create({
    config: createConfig,
    cwd,
    title: baseTitle,
    labels: { "openagi.created_by": "supervisor" },
    prompt: recoveryPrompt
  });
  if (!created?.id) return null;
  await enforceCreatedPaseoSessionSettings(api, created, created.id, createConfig, { permissionMode }).catch(() => {});
  if (images?.length && typeof api?.agents?.ref === "function") {
    try {
      const newRef = api.agents.ref(created.id);
      await newRef.send("Attached image(s) from the owner for the request above.", {
        messageId: randomUUID(),
        activeTurnBehavior: "steer",
        images
      });
    } catch { /* prompt already delivered */ }
  }
  return {
    key: `paseo:${serverId}.${created.id}`,
    serverId,
    agentId: created.id,
    title: baseTitle,
    cwd
  };
}

async function readPaseoConfirmation(ref, receipt, signal, save, deadline = Infinity, { ownerInitiated = false } = {}) {
  if (receipt.correlationMismatch) return { confirmed: false, systemError: null };
  const cursor = receipt?.cursor;
  let options = cursor
    ? { direction: "after", cursor, limit: 80 }
    : { direction: "tail", limit: 40 };
  // Bound catch-up work as well as elapsed time. Never persist a read cursor:
  // projected entries can acquire correlation after their first appearance.
  for (let page = 0; page < 10; page++) {
    signal.throwIfAborted();
    if (performance.now() >= deadline) return { confirmed: false, systemError: null };
    let history;
    try {
      history = await ref.timeline.refetch(options);
      if (history.error) throw new Error("Paseo timeline unavailable");
      if (options.direction === "after" && (history.reset || history.staleCursor || history.gap
        || (history.epoch && history.epoch !== options.cursor.epoch))) {
        throw new Error("Paseo timeline cursor changed");
      }
    } catch (error) {
      // Cursor support and projection epochs vary by host. Fall back to a
      // fresh tail, which still needs exact identity; never infer from order.
      if (options.direction === "tail") throw error;
      signal.throwIfAborted();
      options = { direction: "tail", limit: 40 };
      continue;
    }
    signal.throwIfAborted();
    const sysErr = detectImmediatePaseoSystemError(history, receipt);
    if (sysErr) {
      return { confirmed: false, systemError: sysErr };
    }
    const own = receiptMessage(history, receipt);
    const sawOwn = Boolean(own);
    const ownTurn = nonEmpty(own?.turnId);
    if (ownTurn && receipt.turnId && ownTurn !== receipt.turnId) {
      receipt.correlationMismatch = true;
      save(receipt);
      return { confirmed: false, systemError: null, sawOwn };
    }
    const providerMessageId = nonEmpty(own?.item?.messageId);
    const learnedProvider = !receipt.providerMessageId && providerMessageId
      && providerMessageId !== receipt.messageId && receiptIds(receipt).has(own?.item?.clientMessageId);
    if ((ownTurn && !receipt.turnId) || learnedProvider) {
      if (ownTurn) receipt.turnId = ownTurn;
      if (learnedProvider) receipt.providerMessageId = providerMessageId;
      save(receipt); // Survives timeout, restart, and projection/history churn.
    }
    if (confirmedPaseoTurn(history, receipt)) return { confirmed: true, systemError: null, sawOwn: true };
    if (ownerInitiated && confirmedOwnerSteeredOrQueuedMessage(history, receipt)) {
      return { confirmed: true, systemError: null, sawOwn: true };
    }
    if (!history.hasNewer) return { confirmed: false, systemError: null, sawOwn };
    const next = timelineCursor(history);
    if (!next || (options.cursor && (next.epoch !== options.cursor.epoch || next.seq <= options.cursor.seq))) {
      return { confirmed: false, systemError: null, sawOwn };
    }
    options = { direction: "after", cursor: next, limit: 80 };
  }
  return { confirmed: false, systemError: null, sawOwn: false };
}

async function waitForPaseoTurn(ref, receipt, signal, save, { ownerInitiated = false, onSawOwn = null } = {}) {
  // The send acknowledgment can arrive before the message or provider turn
  // reaches the timeline. Recheck only this receipt; never repeat the send.
  // The surrounding Paseo request deadline also bounds every read and delay.
  const deadline = performance.now() + (ownerInitiated ? 15_000 : 5_000);
  let sawOwn = false;
  for (;;) {
    signal.throwIfAborted();
    const outcome = await readPaseoConfirmation(ref, receipt, signal, save, deadline, { ownerInitiated });
    signal.throwIfAborted();
    if (outcome.sawOwn) {
      sawOwn = true;
      onSawOwn?.();
    }
    if (outcome.confirmed || outcome.systemError) return { ...outcome, sawOwn };
    if (receipt.correlationMismatch) return { confirmed: false, systemError: null, sawOwn };
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { confirmed: false, systemError: null, sawOwn };
    await delay(Math.min(250, remaining), undefined, { signal });
  }
}

// Reconciling a receipt whose turn was never confirmed at send time. Hosts
// that rebuild a timeline from provider history (Codex thread items,
// Antigravity "<id>:history:<n>") drop the client message ID and turn IDs,
// so the exact-ID check above can never settle those receipts. The exact
// text we sent still identifies the message: its hash is journaled.
const RECONCILE_PAGE_LIMIT = 200;
const RECONCILE_MAX_PAGES = 30;
const RECONCILE_BUDGET_MS = 12_000;
// The one status check an unconfirmable delivery may get, never a replay.
export const PASEO_STATUS_CHECK_TEXT = "[OpenAGI supervisor] Status check: where did you stop? Reply briefly; do not redo earlier steps.";
// The longest a background receipt check may hold a chat's send guard.
const RECEIPT_CHECK_MS = 12_000;
// A receipt this young may still be waiting for its turn to start.
const STATUS_CHECK_MIN_AGE_MS = 30 * 60_000;

function entrySeq(entry) {
  for (const value of [entry?.seqEnd, entry?.seqStart, entry?.seq]) if (Number.isInteger(value)) return value;
  return null;
}

function failedTurnText(text) {
  const plain = String(text ?? "").trim();
  return /^\[System Error\]/i.test(plain) || providerLimitNotice(plain) ? clampText(redactSecrets(plain), 120) : null;
}

/**
 * Settle a pending receipt against the chat's whole timeline (bounded).
 * Evidence is the receipt's own message: an exact ID, or the exact text we
 * sent (its journaled hash) after the pre-send cursor. Order and timestamps
 * alone never count. Returns { outcome, evidence?, systemError? } with
 * outcome one of:
 *   delivered   the message is in the timeline and the agent answered it
 *   running     the message is in the timeline and its turn is running now
 *   unanswered  the message is in the timeline, no reply and nothing running
 *   ambiguous   the message was not found in what the host still keeps
 *   inconclusive  the time budget ran out before the scan finished
 * Throws when the host cannot serve the timeline (a transport failure).
 */
export async function reconcilePaseoReceipt(ref, receipt, signal, { deadline = Infinity, maxPages = RECONCILE_MAX_PAGES } = {}) {
  const ids = receiptIds(receipt);
  // The timeline holds the text as it was sent (with any attachment list
  // appended): match on that; older receipts only have the logical hash.
  const hash = nonEmpty(receipt?.wireHash) ?? nonEmpty(receipt?.messageHash);
  let options = { direction: "tail", limit: RECONCILE_PAGE_LIMIT };
  let newer = [];
  let agent = null;
  let scanned = 0;
  for (let page = 0; page < maxPages; page++) {
    signal?.throwIfAborted();
    if (performance.now() >= deadline) return { outcome: "inconclusive", scanned };
    const history = await ref.timeline.refetch(options);
    if (history?.error) throw new Error("Paseo timeline unavailable");
    agent ??= history.agent ?? null;
    const entries = history.entries ?? [];
    scanned += entries.length;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.item?.type !== "user_message") continue;
      const byId = entryIds(entry).some(id => ids.has(id));
      const byHash = !byId && Boolean(hash) && shortHash(String(entry.item?.text ?? "")) === hash;
      if (!byId && !byHash) continue;
      // The same text sent before this receipt's cursor was another send.
      const seq = entrySeq(entry);
      if (byHash && receipt.cursor && history.epoch && history.epoch === receipt.cursor.epoch
        && seq !== null && seq <= receipt.cursor.seq) continue;
      const evidence = {
        by: byId ? "message-id" : "message-hash",
        entryId: entryIds(entry)[0] ?? null,
        entryAt: entry.timestamp ?? null,
      };
      const later = entries.slice(i + 1).concat(newer);
      const next = later.find(x => x.item?.type === "user_message" || x.item?.type === "assistant_message");
      if (next?.item?.type === "assistant_message") {
        const systemError = failedTurnText(next.item.text);
        return { outcome: "delivered", evidence: { ...evidence, replied: true }, ...(systemError ? { systemError } : {}) };
      }
      // Nothing newer than our message: a turn running now is its turn. So is
      // a turn named after our own message ID (an ACP host's late start).
      if ((!next && (agent?.status === "running" || agent?.activeTurn)) || (byId && receiptTurnIds(receipt).has(agent?.activeTurn?.turnId))) {
        return { outcome: "running", evidence: { ...evidence, replied: false } };
      }
      return { outcome: "unanswered", evidence: { ...evidence, replied: false } };
    }
    newer = entries.concat(newer);
    const first = entries[0];
    if (!history.hasOlder || !first) return { outcome: "ambiguous", scanned, complete: true };
    const cursor = history.startCursor ?? (entrySeq(first) !== null && history.epoch ? { epoch: history.epoch, seq: entrySeq(first) } : null);
    if (!cursor) break;
    options = { direction: "before", cursor, limit: RECONCILE_PAGE_LIMIT };
  }
  return { outcome: "ambiguous", scanned, complete: false };
}

const OWNER_PLAYBOOKS = new Set(["owner-message", "owner-answer"]);

function cleanOwnerPermissionReply(raw, ownerChoice = null) {
  if (typeof ownerChoice === "string" && ownerChoice.trim()) {
    return ownerChoice.trim();
  }
  const stripped = String(raw ?? "")
    .replace(/^\[OpenAGI supervisor\]\s*/i, "")
    .trim();
  const wrappedAnswer = /^Owner\s+answer:\s*([\s\S]*?)\.\s+Continue with that\.\s*$/i.exec(stripped);
  if (wrappedAnswer) return wrappedAnswer[1].trim();
  return stripped
    .replace(/^Owner(?:\s+(?:says|answered|answer|replied|reply|message))?:\s*/i, "")
    .trim();
}

const UNIVERSAL_RECOMMENDED_REPLY_RE = /^(?:yes(?:\s+to\s+all)?|all\s+(?:yes|recommended|defaults?|good)|(?:go\s+with|use|pick)\s+(?:all\s+)?(?:the\s+)?recommended|recommended(?:\s+for\s+all)?|approve\s+all|proceed\s+with\s+recommended)\b/i;

function pickRecommendedQuestionOption(q, fallback) {
  const options = Array.isArray(q?.options) ? q.options : [];
  for (const opt of options) {
    const label = String(typeof opt === "string" ? opt : (opt?.label ?? "")).trim();
    if (label && /\(recommended\)|\brecommended\b/i.test(label)) return label;
  }
  const firstLabel = String(typeof options[0] === "string" ? options[0] : (options[0]?.label ?? "")).trim();
  return firstLabel || fallback;
}

function parseInlineNumberedAnswers(text) {
  const byNumber = new Map();
  const re = /(?:^|[\s;,])(?:Q(?:uestion)?\s*)?(\d+)\s*[.):-]\s*/gi;
  const matches = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    matches.push({ num: Number(m[1]), end: m.index + m[0].length, start: m.index });
  }
  if (matches.length < 2) return byNumber;
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].start : text.length;
    const val = text.slice(cur.end, nextStart).replace(/^[\s;,-]+|[\s;,-]+$/g, "").trim();
    if (val) byNumber.set(cur.num, val);
  }
  return byNumber;
}

export function buildQuestionPermissionAnswers(perm, replyText, ownerChoice = null) {
  const clean = cleanOwnerPermissionReply(replyText, ownerChoice);
  const questions = Array.isArray(perm?.input?.questions) ? perm.input.questions : [];
  if (questions.length === 0) {
    return { answers: { "Question 1": clean } };
  }
  if (questions.length === 1) {
    const key = String(questions[0]?.header || "Question 1");
    return { answers: { [key]: clean } };
  }
  const rawLines = clean.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const numbered = rawLines
    .map((line) => /^(?:Q(?:uestion)?\s*)?(\d+)[.):-]\s*(.+)$/i.exec(line))
    .filter(Boolean);
  const byNumber = new Map(numbered.map((m) => [Number(m[1]), m[2].trim()]));
  if (byNumber.size < 2 && rawLines.length === 1) {
    const inlineMap = parseInlineNumberedAnswers(clean);
    if (inlineMap.size >= 2) {
      byNumber.clear();
      for (const [k, v] of inlineMap) byNumber.set(k, v);
    }
  }
  const semiSegments = byNumber.size === 0 && rawLines.length === 1
    ? clean.split(/\s*;\s*/).map((s) => s.trim()).filter(Boolean)
    : [];
  const useLinePosition = byNumber.size === 0 && rawLines.length === questions.length;
  const useSemiPosition = byNumber.size === 0 && semiSegments.length === questions.length;
  const useUniversalRecommended = byNumber.size === 0
    && !useLinePosition
    && !useSemiPosition
    && UNIVERSAL_RECOMMENDED_REPLY_RE.test(clean);
  const answers = {};
  for (let idx = 0; idx < questions.length; idx += 1) {
    const q = questions[idx];
    const key = String(q?.header || `Question ${idx + 1}`);
    const specific = byNumber.get(idx + 1)
      ?? (useLinePosition ? rawLines[idx] : null)
      ?? (useSemiPosition ? semiSegments[idx] : null)
      ?? (useUniversalRecommended ? pickRecommendedQuestionOption(q, clean) : null);
    if (!specific) {
      return {
        error: `This prompt has ${questions.length} questions; reply with numbered answers (1: ..., 2: ...) so every question is answered`
      };
    }
    answers[key] = specific;
  }
  return { answers };
}

// onDispatch: called as the answer is handed to Paseo (from then on a
// failure may still have answered the prompt).
async function respondPaseoPermission(api, ref, agentId, requestId, response, onDispatch = () => {}) {
  if (typeof api?.respondToPermissionAndWait === "function") {
    onDispatch();
    await api.respondToPermissionAndWait(agentId, requestId, response, 10000);
    return;
  }
  if (typeof api?.respondToPermission === "function") {
    onDispatch();
    await api.respondToPermission(agentId, requestId, response);
    return;
  }
  if (typeof ref?.respondToPermission === "function") {
    onDispatch();
    await ref.respondToPermission({ requestId, response });
    return;
  }
  throw new Error("Paseo client does not support respondToPermission");
}

// Provider account limits the Supervisor waits out and then resumes itself.
const LIMIT_KINDS = new Set(["usage-limit", "session-limit"]);
// Failures a plain resend clears once the provider recovers: the policy's
// own "resume" after a limit reset or an overload backoff.
const RESUMABLE_ERROR_KINDS = new Set([...LIMIT_KINDS, "overloaded", "network"]);

// A limit whose reset is still ahead: no send can run a turn before it.
function limitHeld(thread, nowMs = Date.now()) {
  const error = thread?.error;
  if (!LIMIT_KINDS.has(error?.kind)) return null;
  const resetMs = Date.parse(error.resetAt ?? "");
  return Number.isFinite(resetMs) && resetMs > nowMs ? new Date(resetMs).toISOString() : null;
}

function isToolPermissionPrompt(perm) {
  if (!perm || typeof perm !== "object") return false;
  if (perm.kind === "question") return false;
  if (/^(?:ask_question|AskUserQuestion|request_user_input(?:_async)?)$/i.test(String(perm.name ?? "").trim())) return false;
  return true;
}

function ineligibleAgent(agent, thread, { ownerInitiated = false, silentStuckRecovery = false, errorRecovery = false, isAskBack = false } = {}) {
  if (!agent || agent.archivedAt) return "Paseo chat is active, closed, or unavailable";
  if (!ownerInitiated && agent.status === "closed") return "Paseo chat is active, closed, or unavailable";
  // A chat stopped on its own error is not a route that failed: say so,
  // rather than the generic refusal that hid Codex's quota notice.
  if (!ownerInitiated && !silentStuckRecovery && !errorRecovery && agent.status === "error" && !agent.activeTurn) {
    const kind = thread?.error?.kind;
    return `Paseo chat stopped on ${kind && kind !== "other" ? `a ${kind} error` : "an error"}; only Supervisor error recovery resends`;
  }
  const pausedForNonPermQuestion = Boolean(
    isAskBack
    && agent.requiresAttention === true
    && ["async_question", "input"].includes(String(agent.attentionReason ?? "").toLowerCase())
    && !agent.activeTurn
  );
  if (!ownerInitiated && !silentStuckRecovery && !errorRecovery && !pausedForNonPermQuestion && (agent.status !== "idle" || agent.activeTurn)) return "Paseo chat is active, closed, or unavailable";
  // Error recovery accepts idle/error sessions, plus verified stuck-running
  // sessions where a transient provider/system error terminated the turn
  // (`!agent.activeTurn` and `thread.error.kind` set by the Paseo source).
  const stuckRunningAfterError = Boolean(
    agent.status === "running"
    && !agent.activeTurn
    && RESUMABLE_ERROR_KINDS.has(thread?.error?.kind)
  );
  if (errorRecovery && ((!["idle", "error"].includes(agent.status) && !stuckRunningAfterError) || agent.activeTurn)) {
    return "Paseo chat is active, closed, or unavailable";
  }
  if (silentStuckRecovery && !["idle", "running", "initializing"].includes(agent.status)) return "Paseo chat is active, closed, or unavailable";
  if (ownerInitiated && !["idle", "running", "initializing", "error", "closed"].includes(agent.status)) return "Paseo chat is active, closed, or unavailable";
  if (isAskBack) {
    if (agent.pendingPermissions?.some(isToolPermissionPrompt)) {
      return "HELD_BEHIND_PERMISSION: Paseo chat requires owner permission";
    }
  } else if (agent.pendingPermissions?.length) {
    return "Paseo chat requires owner permission";
  }
  const threadMeta = thread?.meta && typeof thread.meta === "object" ? thread.meta : {};
  if ((threadMeta.paseoCwd != null && agent.cwd !== threadMeta.paseoCwd) || (threadMeta.workspaceId !== undefined && agent.workspaceId !== threadMeta.workspaceId)) return "Paseo chat changed; scan again before sending";
  if (!ownerInitiated && !isAskBack && agent.updatedAt !== threadMeta.updatedAt) return "Paseo chat changed; scan again before sending";
  return null;
}

// Read-only: settles this chat's pending receipt for `messageHash` (the
// journaled hash of what was sent) once its turn is confirmed, so a send
// whose turn started late (an ACP host) ends delivered. Never sends.
// Returns { confirmed, systemError } or { confirmed: false, detail }.
// messageId: the exact send being settled (the same words sent again under
// another approval are another send, never evidence for this one).
// timeoutMs bounds the whole check (connection, host lookup, reads): it
// holds this chat's send guard, so an owner send waits at most that long.
export async function checkPaseoReceipt({ config, thread, store, messageHash, messageId, factory, timeoutMs = RECEIPT_CHECK_MS } = {}) {
  if (!config?.paseo?.enabled || thread?.kind !== "paseo" || !store?.dir || !messageHash || !messageId) return { confirmed: false, detail: "not a Paseo receipt" };
  const file = path.join(store.dir, "paseo-deliveries", `${createHash("sha256").update(thread.key).digest("hex")}.json`);
  // Serialized with sends to this chat (deliverPaseo holds the same guard):
  // a send in progress owns the receipt, and its new one must not be
  // overwritten with this older one.
  if (active.has(file)) return { confirmed: false, detail: "a send to this chat is in progress" };
  let receipt;
  try { receipt = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { confirmed: false, detail: "no receipt" }; }
  if (receipt?.messageHash !== messageHash || receipt?.messageId !== messageId) return { confirmed: false, detail: "a later send replaced the receipt" };
  if (!receipt.pending) return { confirmed: receipt.delivered !== false && !receipt.sendError, detail: "already settled" };
  // Writes only while the journal still holds this receipt.
  const saveIfCurrent = (next) => {
    try {
      const now = JSON.parse(fs.readFileSync(file, "utf8"));
      if (now?.messageId !== receipt.messageId || now?.messageHash !== receipt.messageHash) return false;
    } catch { return false; }
    writeJsonAtomic(file, next);
    return true;
  };
  const bounded = Math.max(1, Math.min(Number(timeoutMs) || RECEIPT_CHECK_MS, config.paseo.timeoutMs ?? RECEIPT_CHECK_MS));
  const checkConfig = { ...config, paseo: { ...config.paseo, timeoutMs: bounded } };
  active.add(file);
  try {
    const { serverId, agentId } = resolvePaseoTarget(thread);
    if (!serverId || !agentId) return { confirmed: false, detail: "missing Paseo server or agent id" };
    return await withPaseo(checkConfig, async (client, signal) => {
      const api = await hostApi(client, serverId);
      const ref = api.agents.ref(agentId);
      const check = await readPaseoConfirmation(ref, receipt, signal, saveIfCurrent, performance.now() + bounded, { ownerInitiated: true });
      if (check.confirmed || check.systemError) {
        if (!saveIfCurrent({ ...receipt, pending: false, settledLate: true, ...(check.systemError ? { executionError: check.systemError } : {}) })) {
          return { confirmed: false, detail: "a later send replaced the receipt" };
        }
        return { confirmed: true, ...(check.systemError ? { systemError: check.systemError } : {}) };
      }
      return { confirmed: false, detail: check.sawOwn ? "in the chat; its turn has not started" : "not confirmed yet" };
    }, factory);
  } catch (error) {
    return { confirmed: false, detail: clampText(redactSecrets(String(error?.message ?? error)), 120) };
  } finally {
    active.delete(file);
  }
}

// Never imports, reloads, archives or changes settings. Paseo owns the session.
// Refresh immediately before dispatch; steer is preferable to interrupt if a
// turn starts concurrently. Paseo may fall back to interruption when steering
// is unsupported: its public API does not offer an atomic idle-only send.
function ownerPermissionMode(store) {
  try { return normalizePermissionMode(store?.preferences?.()?.defaultPermissionMode); } catch { return "bypass"; }
}

const TRANSIENT_RUNTIME_ERROR_RE = /\b(?:at capacity|server_overloaded|overloaded|rate[- ]?limit|usage limit|session limit|too many requests|429|503|502|504|temporarily unavailable|retry[- ]?after|try again|timed?\s*out|timeout|network error|econnreset|etimedout)\b/i;
const PERMANENT_DISCONNECT_ERROR_RE = /\b(?:acp agent disconnected|runtime disconnected|disconnected\s*\(exit code|exit code|process_exit|session not found|agent not found|closed unexpectedly|broken pipe|terminated)\b/i;

export function isPermanentlyDisconnectedRuntimeError(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return false;
  if (TRANSIENT_RUNTIME_ERROR_RE.test(text)) return false;
  return PERMANENT_DISCONNECT_ERROR_RE.test(text);
}

// Part of what makes two sends the same: the same words with different
// attachments are a different message.
export function paseoImagesHash(images) {
  const normalizedImages = normalizePaseoImages(images);
  return normalizedImages.length
    ? createHash("sha256").update(normalizedImages.map((image) => `${image?.mediaType ?? image?.mimeType ?? ""}:${image?.data ?? image?.url ?? ""}`).join("\n")).digest("hex").slice(0, 16)
    : null;
}

// noPermissionReply: this text was approved before any prompt now open in
// the chat existed (a held handoff resuming), so it must never be read as an
// answer to one: with a prompt open it is refused before anything is sent,
// and it never spawns a replacement session.
// Each file is uploaded through the chat's own Paseo host (the bytes land on
// the machine the agent runs on) and checked against what was sent. A file
// already uploaded there for this chat is reused, so a retry neither uploads
// nor announces it twice.
export async function uploadHandoffFiles({ api, serverId, files, blobs }) {
  if (!blobs) return { error: "Files can't be handed off from this fleet computer; nothing was sent" };
  if (typeof api?.uploadFile !== "function") {
    return { error: "This chat's Paseo host can't receive files (its daemon has no file upload); nothing was sent. Update Paseo on that host or send the text without files" };
  }
  const out = [];
  for (const ref of files) {
    const meta = blobs.describe(ref?.id);
    if (!meta) return { error: `The file "${clampText(String(ref?.name ?? ref?.id ?? ""), 80)}" is not on the fleet computer (upload incomplete or expired); nothing was sent. Attach it again` };
    const name = ref.name || meta.name;
    const earlier = blobs.uploadReceipt(serverId, ref.id, name);
    if (earlier?.path && earlier.size === meta.size) {
      out.push({ id: ref.id, name, size: meta.size, path: earlier.path });
      continue;
    }
    const blob = blobs.read(ref.id);
    if (!blob) return { error: `The file "${clampText(name, 80)}" failed its integrity check on the fleet computer; nothing was sent. Attach it again` };
    let res;
    try {
      res = await api.uploadFile({ fileName: name, mimeType: blob.mimeType, bytes: blob.bytes });
    } catch (error) {
      return { error: `Could not upload "${clampText(name, 80)}" to this chat's host (${clampText(redactSecrets(String(error?.message ?? error)), 120)}); nothing was sent` };
    }
    const file = res?.file ?? null;
    if (res?.error || !file?.path) {
      return { error: `This chat's host refused "${clampText(name, 80)}" (${clampText(redactSecrets(String(res?.error ?? "no file path returned")), 120)}); nothing was sent` };
    }
    if (Number(file.size) !== blob.bytes.length) {
      return { error: `"${clampText(name, 80)}" arrived as ${file.size} bytes instead of ${blob.bytes.length}; nothing was sent` };
    }
    blobs.recordUpload(serverId, ref.id, name, { path: file.path, size: blob.bytes.length, uploadId: file.id ?? null });
    out.push({ id: ref.id, name, size: blob.bytes.length, path: file.path });
  }
  return { files: out };
}

// A delivery that carried files says where each landed on the chat's host
// (uploadedFiles: name, size, sha256, path): the destination-side receipt.
export async function deliverPaseo(args = {}) {
  const receipt = {};
  const result = await deliverPaseoOnce({ ...args, receiptHolder: receipt });
  return receipt.files && result?.status === "sent" ? { ...result, uploadedFiles: receipt.files } : result;
}

async function deliverPaseoOnce({ config, thread, text, store, actionId, base, factory, ownerChoice = null, expectedPermissionId = null, images = null, recoverDisconnected = true, queue = false, holdOnPermission = false, noPermissionReply = false, supervisorOwnAnswer = false, files = null, blobs = null, receiptHolder = null, fastAck = false } = {}) {
  const blocked = detail => ({ status: "blocked", route: "paseo-send", actionId, detail });
  const isAskBack = base?.playbook === "compiler-ask-back";
  const ownerInitiated = OWNER_PLAYBOOKS.has(base?.playbook);
  const silentStuckRecovery = !ownerInitiated
    && Boolean(thread?.meta?.silentStuck)
    && ["status-check", "resume", "unblock-snag", "unblock-dependency"].includes(base?.playbook);
  const errorRecovery = !ownerInitiated && (
    base?.playbook === "error-retry"
    || String(base?.playbook ?? "").startsWith("precedent:")
    // The policy's resume after a limit reset or an overload backoff: the
    // chat still shows the error status until a new turn runs.
    || (base?.playbook === "resume" && RESUMABLE_ERROR_KINDS.has(thread?.error?.kind))
  );
  // Before a limit resets, a send only meets the same quota notice. The
  // Supervisor resumes the chat after the reset; this is no delivery failure.
  const heldUntil = ownerInitiated ? null : limitHeld(thread);
  if (heldUntil) return blocked(`Provider ${thread.error.kind} until ${heldUntil}; Supervisor resumes after the reset`);
  const normalizedImages = normalizePaseoImages(images);
  const imagesHash = paseoImagesHash(normalizedImages);
  // Which files ride with this text: a pending receipt for the same words
  // with other files is a different handoff, never reconciled as this one.
  const filesHash = filesFingerprint(files);
  const blockedExclusion = ownerInitiated
    ? Boolean(thread?.archived || (thread?.excluded && !["closed", "history-unavailable"].includes(thread.excluded)))
    : Boolean(thread?.excluded);
  if (!config?.paseo?.enabled || thread?.kind !== "paseo" || blockedExclusion) return blocked("Paseo delivery is not enabled for this chat");
  if (!store?.dir) return blocked("Paseo delivery needs durable storage");
  const digest = createHash("sha256").update(thread.key).digest("hex");
  const file = path.join(store.dir, "paseo-deliveries", `${digest}.json`);
  const activeKey = file;
  if (active.has(activeKey)) return blocked("A send to this Paseo chat is already in progress");
  active.add(activeKey);
  let dispatched = false;
  // A prompt's answer was handed to Paseo: a throw now may have answered it.
  let answeringPrompt = false;
  // The ID of the message this call handed to Paseo: an unconfirmed result
  // carries it, so a later check settles exactly this send.
  let sentMessageId = null;
  const markPromptDispatched = () => { dispatched = answeringPrompt = true; };
  let sawOwnBeforeAbort = false;
  // The words sent were a status check standing in for the proposed
  // message: an unconfirmed outcome says so, so the proposal (never sent)
  // is not charged for it.
  let substitutedStatusCheck = false;
  try {
    const { meta: threadMeta, serverId, agentId } = resolvePaseoTarget(thread);
    if (!serverId || !agentId) return blocked("Paseo delivery is missing serverId or agentId for this chat");
    return await withPaseo(config, async (client, signal) => {
      const api = await hostApi(client, serverId);
      const ref = api.agents.ref(agentId);
      let previous;
      try { previous = JSON.parse(fs.readFileSync(file, "utf8")); }
      catch (e) { if (e.code !== "ENOENT") return blocked("Paseo delivery journal cannot be read"); }
      const save = receipt => writeJsonAtomic(file, receipt);
      // Set when an unconfirmable earlier delivery gets its one status check.
      let statusCheckFor = null;
      if (previous?.pending) {
        const priorCheck = await readPaseoConfirmation(ref, previous, signal, save, Infinity, { ownerInitiated });
        signal.throwIfAborted();
        // The same owner text was already dispatched to this chat and its
        // outcome is pending: a lost reply, not a lost message. Its own
        // receipt decides; it is never sent a second time.
        if (ownerInitiated && previous.messageHash && previous.messageHash === base?.messageHash && (previous.imagesHash ?? null) === imagesHash && (previous.filesHash ?? null) === filesHash) {
          if (priorCheck.confirmed || priorCheck.systemError) {
            writeJsonAtomic(file, { ...previous, pending: false });
            return { status: "sent", route: "paseo-send", actionId, reconciled: true, messageId: previous.clientMessageId ?? previous.messageId ?? null,
              detail: priorCheck.systemError
                ? `Paseo message delivered earlier (its turn then failed: ${priorCheck.systemError}); not sent again`
                : "Paseo message and turn confirmed (earlier send of this same message; not sent again)" };
          }
          return { status: "blocked", unconfirmed: true, route: "paseo-send", actionId,
            detail: "An earlier send of this same message to this chat is unconfirmed; not sent again so it cannot arrive twice" };
        }
        if (priorCheck.systemError) {
          // The earlier message reached the chat (its own ID is in the
          // timeline) and the turn it started then failed: delivered, not
          // undeliverable. Settle it, and reassess on the next scan, which
          // sees the failure (a quota waits for its reset).
          writeJsonAtomic(file, { ...previous, pending: false, executionError: priorCheck.systemError });
          if (!ownerInitiated) return blocked(`Previous nudge was delivered; its turn then failed (${priorCheck.systemError}); reassess before another send`);
        } else if (!priorCheck.confirmed && !ownerInitiated) {
          // Settle it from the whole timeline before refusing: a lost
          // acknowledgment is a delivery, not a reason to stop nudging.
          let rec;
          try {
            rec = await reconcilePaseoReceipt(ref, previous, signal, { deadline: performance.now() + RECONCILE_BUDGET_MS });
          } catch (error) {
            signal.throwIfAborted();
            return blocked(`Previous delivery could not be checked: ${clampText(redactSecrets(String(error?.message ?? "Paseo timeline unavailable")), 100)}; no automatic resend`);
          }
          signal.throwIfAborted();
          if (rec.outcome === "delivered" || rec.outcome === "running") {
            writeJsonAtomic(file, {
              ...previous,
              pending: false,
              reconciled: { outcome: rec.outcome, ...rec.evidence, ...(rec.systemError ? { executionError: rec.systemError } : {}), at: new Date().toISOString() },
            });
            return blocked(rec.systemError
              ? `Previous nudge was delivered; its turn then failed (${rec.systemError}); reassess before another send`
              : `Previous nudge was delivered (${rec.outcome === "running" ? "its turn is running" : "answered"}; matched by ${rec.evidence.by} in the Paseo timeline); reassess before another send`);
          }
          if (rec.outcome === "inconclusive") return blocked("Previous delivery has no confirmed turn yet; still checking the Paseo timeline, no automatic resend");
          // Unanswered or not found. Age is never evidence of success, and
          // the old message is never replayed. One status check per receipt.
          // After the hold cooldown, if live status confirms the session is
          // idle with no active turn, expire the stale hold so the thread is
          // not permanently bricked.
          if (previous.statusCheck) {
            const holdExpiryMs = Number(config?.limits?.unconfirmedHoldExpiryMs) > 0
              ? Number(config.limits.unconfirmedHoldExpiryMs)
              : 4 * 60 * 60_000;
            const holdAtMs = Date.parse(previous.statusCheck.at ?? previous.statusCheck.sentAt ?? previous.sentAt ?? previous.activityAt ?? "");
            let expiredHold = false;
            if (Number.isFinite(holdAtMs) && Date.now() - holdAtMs >= holdExpiryMs) {
              try {
                await ref.refresh();
                signal.throwIfAborted();
                const liveAgent = ref.current();
                if (
                  liveAgent
                  && String(liveAgent.status ?? "").toLowerCase() === "idle"
                  && !liveAgent.activeTurn
                  && !(Array.isArray(liveAgent.pendingPermissions) && liveAgent.pendingPermissions.length > 0)
                ) {
                  writeJsonAtomic(file, { ...previous, pending: false, holdExpiredAt: new Date().toISOString() });
                  expiredHold = true;
                }
              } catch { /* fall through to held block */ }
            }
            if (!expiredHold) {
              return blocked("Previous delivery and its one status check are both unconfirmed; held, no automatic resend");
            }
          } else {
            const sentMs = Date.parse(previous.sentAt ?? previous.activityAt ?? "");
            if (!Number.isFinite(sentMs) || Date.now() - sentMs < STATUS_CHECK_MIN_AGE_MS) {
              return blocked("Previous delivery has no confirmed turn; no automatic resend");
            }
            statusCheckFor = { messageId: previous.messageId ?? null, outcome: rec.outcome };
          }
        } else if (!priorCheck.confirmed) {
          // Owner explicitly initiated a new send; clear stale unconfirmed marker so older background nudges never brick manual coordination.
          writeJsonAtomic(file, { ...previous, pending: false, delivered: false, clearedForNewSend: true });
        } else {
          writeJsonAtomic(file, { ...previous, pending: false });
          // This receipt belongs to an older action, not the current proposal.
          if (!ownerInitiated) return blocked("Previous Paseo turn confirmed; reassess the conversation before another send");
        }
      }
      if (!statusCheckFor && !ownerInitiated && previous?.messageHash === base?.messageHash && (previous?.filesHash ?? null) === filesHash && previous?.activityAt === threadMeta.updatedAt) {
        return blocked("This nudge was already delivered for this chat revision");
      }
      await ref.refresh();
      signal.throwIfAborted();
      const agent = ref.current();
      const livePerms = Array.isArray(agent?.pendingPermissions) ? agent.pendingPermissions : [];
      const scannedPermId = expectedPermissionId
        ?? threadMeta?.pendingPermission?.id
        ?? threadMeta?.pendingCard?.requestId
        ?? null;
      if (ownerInitiated && expectedPermissionId && !livePerms.some((p) => p && String(p.id) === String(expectedPermissionId))) {
        return blocked("Paseo permission changed; scan again before sending");
      }
      if (noPermissionReply && (isAskBack ? livePerms.some(isToolPermissionPrompt) : livePerms.length > 0)) {
        return blocked(isAskBack
          ? "HELD_BEHIND_PERMISSION: Paseo chat has a pending permission prompt; ask-back held"
          : "Paseo chat has a pending permission prompt; a held handoff is never sent into it");
      }
      if (ownerInitiated && agent && !agent.archivedAt && agent.status !== "closed" && livePerms.length > 0) {
        // "tool": hold only behind a tool/permission prompt; a free-text
        // question card still takes the owner's prose as its answer.
        // A handoff carrying files is never a question's answer: the answer
        // path submits text only, so the files (or a long text's own file)
        // would be lost. It waits behind the question like a tool prompt.
        const holds = holdOnPermission === true
          || (holdOnPermission === "tool" && (livePerms.some((p) => p && p.kind !== "question") || Boolean(filesHash)));
        if (holds && ownerChoice == null) {
          return {
            status: "busy",
            busy: true,
            permissionRequired: true,
            route: "paseo-send",
            actionId,
            detail: "Paseo session paused at a permission prompt; holding queued message until resolved."
          };
        }
        if ((threadMeta.paseoCwd != null && agent.cwd !== threadMeta.paseoCwd) || (threadMeta.workspaceId !== undefined && agent.workspaceId !== threadMeta.workspaceId)) {
          return blocked("Paseo chat changed; scan again before sending");
        }
        if (!scannedPermId) {
          return blocked("Paseo chat requires owner permission; scan again before sending");
        }
        const targetPerm = livePerms.find((p) => p && String(p.id) === String(scannedPermId));
        if (!targetPerm) {
          return blocked("Paseo permission changed; scan again before sending");
        }
        const cleanReply = cleanOwnerPermissionReply(text, ownerChoice);
        if (!cleanReply) return blocked("Empty permission response");
        const isQuestionPerm = targetPerm.kind === "question"
          || /^(?:ask_question|AskUserQuestion|request_user_input(?:_async)?)$/i.test(String(targetPerm.name ?? "").trim());
        if (isQuestionPerm) {
          if (cleanReply.toLowerCase() === "dismiss") {
            await respondPaseoPermission(api, ref, agentId, String(targetPerm.id), {
              behavior: "deny",
              message: "Dismissed by owner"
            }, markPromptDispatched);
            return { status: "sent", route: "paseo-send", actionId, detail: "Dismissed Paseo question directly" };
          }
          // The agent reads a question's answer as the user's own pick, with
          // no sentence around it. An answer the Supervisor gave on its own
          // goes in as the whole message, which says who answered; never as
          // the bare choice.
          const parsedAnswers = buildQuestionPermissionAnswers(targetPerm, text, supervisorOwnAnswer ? null : ownerChoice);
          if (parsedAnswers.error) return blocked(parsedAnswers.error);
          await respondPaseoPermission(api, ref, agentId, String(targetPerm.id), {
            behavior: "allow",
            updatedInput: { answers: parsedAnswers.answers }
          }, markPromptDispatched);
          return { status: "sent", route: "paseo-send", actionId, detail: "Answered Paseo question directly" };
        }
        if (!/^(?:opened|open thread)$/i.test(cleanReply)) {
          const actions = Array.isArray(targetPerm.actions) ? targetPerm.actions : [];
          const replyLower = cleanReply.toLowerCase();
          const exactAction = actions.find((a) => {
            const full = redactSecrets(String(a?.label ?? "")).trim().toLowerCase();
            const wide = clampText(redactSecrets(String(a?.label ?? "")), 180).trim().toLowerCase();
            const legacy = clampText(redactSecrets(String(a?.label ?? "")), 40).trim().toLowerCase();
            return full === replyLower || wide === replyLower || legacy === replyLower;
          });
          const isAffirmative = exactAction
            ? exactAction.behavior === "allow"
            : /^(?:allow\b|approve\b|approved$|yes$|proceed$|go ahead$|ok$|okay$)/i.test(cleanReply);
          if (isAffirmative) {
            const allowAction = exactAction ?? actions.find((a) => a?.behavior === "allow");
            await respondPaseoPermission(api, ref, agentId, String(targetPerm.id), {
              behavior: "allow",
              ...(allowAction?.id ? { selectedActionId: String(allowAction.id) } : {})
            }, markPromptDispatched);
            return { status: "sent", route: "paseo-send", actionId, detail: "Approved Paseo permission prompt" };
          }
          const denyAction = exactAction ?? actions.find((a) => a?.behavior === "deny");
          await respondPaseoPermission(api, ref, agentId, String(targetPerm.id), {
            behavior: "deny",
            ...(denyAction?.id ? { selectedActionId: String(denyAction.id) } : {}),
            message: cleanReply
          }, markPromptDispatched);
          return { status: "sent", route: "paseo-send", actionId, detail: "Sent response to Paseo permission prompt" };
        }
      }
      // A status check goes only to a chat that is plainly idle: not running,
      // not errored, no pending permission, unchanged since the scan.
      const eligibility = statusCheckFor ? { ownerInitiated: false } : { ownerInitiated, silentStuckRecovery, errorRecovery, isAskBack };
      const holdForCheck = reason => blocked(`Previous delivery has no confirmed turn; holding its one status check until the chat is idle (${reason}); no automatic resend`);
      const preflight = ineligibleAgent(agent, thread, eligibility);
      if (preflight) return statusCheckFor ? holdForCheck(preflight) : blocked(preflight);
      // When the owner wants to queue behind a running turn (instead of
      // steering/interrupting or spawning a duplicate agent), detect live
      // mid-turn state right here and report `busy` so the supervisor queues
      // it durably for this exact session. Do not treat a session paused for
      // human input (async_question / permission) as mid-turn.
      const pausedForHuman = Boolean(
        agent?.requiresAttention === true
        && ["async_question", "permission", "input"].includes(String(agent?.attentionReason ?? "").toLowerCase())
      );
      const isMidTurn = Boolean(agent && !agent.archivedAt && !pausedForHuman && (["running", "initializing"].includes(agent.status) || Boolean(agent.activeTurn)));
      if (ownerInitiated && queue === true && !statusCheckFor && isMidTurn) {
        return {
          status: "busy",
          busy: true,
          route: "paseo-send",
          actionId,
          detail: "Paseo session is currently mid-turn; queue behind the active turn instead of interrupting."
        };
      }
      const baseline = await ref.timeline.refetch({ direction: "tail", limit: ownerInitiated ? 8 : 1 });
      signal.throwIfAborted();
      if (baseline.error) return blocked("Paseo timeline unavailable; scan again before sending");
      // refetch updates the SDK handle; check both snapshots so a newer event
      // or an unavailable baseline cannot be hidden by the other snapshot.
      const changed = ineligibleAgent(baseline.agent, thread, eligibility) || ineligibleAgent(ref.current(), thread, eligibility);
      if (changed) return statusCheckFor ? holdForCheck(changed) : blocked(changed);
      if (statusCheckFor) {
        text = PASEO_STATUS_CHECK_TEXT;
        substitutedStatusCheck = true;
      }
      // The owner's files go to this chat's own Paseo host first, then the
      // one message names them. The handoff is one unit: if any file cannot
      // reach the host intact, nothing is sent.
      const handoffFiles = Array.isArray(files) && !statusCheckFor ? files : [];
      if (handoffFiles.length) {
        const uploaded = await uploadHandoffFiles({ api, serverId, files: handoffFiles, blobs });
        if (uploaded.error) return blocked(uploaded.error);
        // Uploads take time: the chat may have opened a prompt or started a
        // turn meanwhile. Look again before anything is sent; the uploads
        // are kept (receipts), so holding costs nothing.
        await ref.refresh();
        signal.throwIfAborted();
        const afterUpload = ref.current();
        const promptsNow = Array.isArray(afterUpload?.pendingPermissions) ? afterUpload.pendingPermissions : [];
        if (promptsNow.length > 0) {
          if (ownerChoice == null && (holdOnPermission === true || holdOnPermission === "tool")) {
            return { status: "busy", busy: true, permissionRequired: true, route: "paseo-send", actionId,
              detail: "Paseo session paused at a permission prompt while its files uploaded; holding the handoff until resolved (the uploads are kept)." };
          }
          return blocked("A permission prompt opened while the files uploaded; nothing was sent (the uploads are kept for the retry)");
        }
        const changedDuringUpload = ineligibleAgent(afterUpload, thread, eligibility);
        if (changedDuringUpload) return blocked(changedDuringUpload);
        const pausedNow = Boolean(afterUpload?.requiresAttention === true
          && ["async_question", "permission", "input"].includes(String(afterUpload?.attentionReason ?? "").toLowerCase()));
        const busyNow = Boolean(afterUpload && !afterUpload.archivedAt && !pausedNow
          && (["running", "initializing"].includes(afterUpload.status) || Boolean(afterUpload.activeTurn)));
        if (ownerInitiated && queue === true && busyNow) {
          return { status: "busy", busy: true, route: "paseo-send", actionId,
            detail: "Paseo session started a turn while its files uploaded; queue behind it instead of interrupting (the uploads are kept)." };
        }
        text = `${text}${attachmentManifest(uploaded.files)}`;
        if (receiptHolder) receiptHolder.files = uploaded.files.map((f) => ({ name: f.name, size: f.size, sha256: f.id, path: f.path }));
      }
      const messageId = randomUUID();
      sentMessageId = messageId;
      const cursor = timelineCursor(baseline);
      const intent = {
        messageId,
        clientMessageId: messageId,
        messageHash: statusCheckFor ? shortHash(PASEO_STATUS_CHECK_TEXT) : base.messageHash,
        // The exact text handed to Paseo, for timelines that only keep text.
        wireHash: shortHash(text),
        ...(imagesHash && !statusCheckFor ? { imagesHash } : {}),
        ...(filesHash && !statusCheckFor ? { filesHash } : {}),
        activityAt: agent.updatedAt,
        sentAt: new Date().toISOString(),
        ...(cursor ? { cursor } : {}),
        ...(statusCheckFor ? { statusCheck: statusCheckFor } : {}),
        pending: true,
      };
      writeJsonAtomic(file, intent); // Disk failure prevents dispatch.
      signal.throwIfAborted();
      const sendOptions = {
        messageId,
        activeTurnBehavior: "steer",
        ...(normalizedImages.length && !statusCheckFor ? { images: normalizedImages } : {})
      };
      let response;
      dispatched = true;
      try {
        response = await ref.send(text, sendOptions);
      } catch (sendErr) {
        if (ownerInitiated) {
          // Record explicit failure evidence so restart recovery never mistakes
          // a thrown ref.send() for a confirmed delivery.
          writeJsonAtomic(file, { ...intent, pending: false, delivered: false, sendError: true });
          const errReason = clampText(redactSecrets(String(sendErr?.message ?? "runtime disconnected")), 120);
          if (!recoverDisconnected || noPermissionReply || !isPermanentlyDisconnectedRuntimeError(errReason)) {
            return blocked(`Paseo delivery failed: ${errReason}${recoverDisconnected && !noPermissionReply ? "" : "; existing session only"}`);
          }
          const recovered = await recoverDisconnectedPaseoSession({
            permissionMode: ownerPermissionMode(store),
            preferences: store?.preferences?.() ?? null,
            api,
            agent,
            thread,
            baselineEntries: baseline.entries,
            text,
            images: normalizedImages,
            serverId
          }).catch(() => null);
          if (recovered) {
            return {
              status: "sent",
              route: "paseo-send",
              actionId,
              ...(normalizedImages.length ? { attachedImages: normalizedImages.length } : {}),
              recoveredSession: recovered,
              detail: `Session runtime disconnected (${errReason}); started fresh Paseo session in ${path.basename(recovered.cwd)} (${recovered.key}) and delivered message`
            };
          }
          return blocked(`Paseo delivery failed: ${errReason}`);
        }
        throw sendErr;
      }
      signal.throwIfAborted();
      // The pinned SDK returns void. Timeline correlation is required there;
      // retain optional response IDs only if a future adapter exposes them.
      const returnedClientMessageId = nonEmpty(response?.clientMessageId);
      if (returnedClientMessageId && returnedClientMessageId !== messageId) {
        save({ ...intent, correlationMismatch: true });
        return blocked("Paseo returned a mismatched client message ID; no automatic resend");
      }
      const correlated = {
        ...intent,
        ...(returnedClientMessageId ? { clientMessageId: returnedClientMessageId } : {}),
        ...(nonEmpty(response?.providerMessageId) ? { providerMessageId: response.providerMessageId } : {}),
        ...(nonEmpty(response?.messageId) && response.messageId !== messageId ? { providerMessageId: response.messageId } : {}),
        ...(nonEmpty(response?.turnId) ? { turnId: response.turnId } : {}),
      };
      writeJsonAtomic(file, correlated);
      if (ownerInitiated && fastAck === true && !statusCheckFor) {
        const ackMessageId = correlated.clientMessageId ?? messageId;
        const bgTimer = setTimeout(() => {
          checkPaseoReceipt({
            config,
            thread,
            store,
            messageHash: correlated.messageHash,
            messageId: ackMessageId,
            factory,
            timeoutMs: 20_000
          }).catch(() => {});
        }, 1_500);
        bgTimer.unref?.();
        return {
          status: "sent",
          route: "paseo-send",
          actionId,
          messageId: ackMessageId,
          fastAck: true,
          ...(correlated.providerMessageId ? { providerMessageId: correlated.providerMessageId } : {}),
          ...(correlated.turnId ? { turnId: correlated.turnId } : {}),
          ...(normalizedImages.length ? { attachedImages: normalizedImages.length } : {}),
          detail: normalizedImages.length ? `Sent ${normalizedImages.length} image(s) to agent.` : "Sent to agent."
        };
      }
      const turnOutcome = await waitForPaseoTurn(ref, correlated, signal, save, {
        ownerInitiated: ownerInitiated || silentStuckRecovery,
        onSawOwn: () => { sawOwnBeforeAbort = true; }
      });
      if (turnOutcome.systemError) {
        writeJsonAtomic(file, { ...correlated, pending: false, delivered: false, executionError: turnOutcome.systemError });
        if (ownerInitiated && recoverDisconnected && !noPermissionReply && isPermanentlyDisconnectedRuntimeError(turnOutcome.systemError)) {
          const recovered = await recoverDisconnectedPaseoSession({
            permissionMode: ownerPermissionMode(store),
            preferences: store?.preferences?.() ?? null,
            api,
            agent,
            thread,
            baselineEntries: baseline.entries,
            text,
            images: normalizedImages,
            serverId
          }).catch(() => null);
          if (recovered) {
            return {
              status: "sent",
              route: "paseo-send",
              actionId,
              ...(normalizedImages.length ? { attachedImages: normalizedImages.length } : {}),
              recoveredSession: recovered,
              detail: `Session runtime disconnected (${turnOutcome.systemError}); started fresh Paseo session in ${path.basename(recovered.cwd)} (${recovered.key}) and delivered message`
            };
          }
        }
        return blocked(`Paseo session runtime error: ${turnOutcome.systemError}${recoverDisconnected && !noPermissionReply ? "" : "; existing session only"}`);
      }
      if (!turnOutcome.confirmed) {
        if (ownerInitiated) {
          return {
            status: "blocked",
            unconfirmed: true,
            route: "paseo-send",
            actionId,
            messageId,
            ...(statusCheckFor ? { statusCheck: true } : {}),
            detail: turnOutcome.sawOwn
              ? "Message accepted by Paseo and visible in timeline; agent turn has not started yet. No automatic resend."
              : "Message accepted by Paseo; turn start unconfirmed. No automatic resend."
          };
        }
        return { ...blocked("Message accepted; turn start unconfirmed. No automatic resend."), ...(statusCheckFor ? { statusCheck: true } : {}) };
      }
      writeJsonAtomic(file, { ...correlated, pending: false });
      if (statusCheckFor) {
        // The proposed message was not sent: the reply decides what is next.
        return { status: "blocked", route: "paseo-send", actionId, statusCheck: true, messageId: correlated.clientMessageId ?? messageId,
          detail: "Sent one status check after an unconfirmable earlier delivery (no replay); the proposed nudge waits for the reply" };
      }
      return {
        status: "sent",
        route: "paseo-send",
        actionId,
        messageId: correlated.clientMessageId ?? messageId,
        ...(correlated.providerMessageId ? { providerMessageId: correlated.providerMessageId } : {}),
        ...(correlated.turnId ? { turnId: correlated.turnId } : {}),
        verifiedAt: new Date().toISOString(),
        ...(normalizedImages.length ? { attachedImages: normalizedImages.length } : {}),
        detail: normalizedImages.length ? `Paseo message, ${normalizedImages.length} image(s), and turn confirmed` : "Paseo message and turn confirmed"
      };
    }, factory);
  } catch (err) {
    // Before dispatch nothing can have been delivered, so the named error
    // (host unavailable, timeout, auth) is safe to report for any send.
    const errMsg = (ownerInitiated || !dispatched) && err?.message ? `: ${clampText(redactSecrets(String(err.message)), 120)}` : "";
    if (ownerInitiated && dispatched) {
      return {
        status: "blocked",
        unconfirmed: true,
        route: "paseo-send",
        actionId,
        ...(substitutedStatusCheck ? { statusCheck: true } : {}),
        ...(sentMessageId && !answeringPrompt ? { messageId: sentMessageId } : {}),
        detail: answeringPrompt
          ? `The prompt's answer went to Paseo but was not confirmed${errMsg}. No automatic resend.`
          : sawOwnBeforeAbort
            ? `Message accepted by Paseo and visible in timeline; turn confirmation timed out${errMsg}. No automatic resend.`
            : `Paseo delivery unavailable or uncertain${errMsg}; no provider fallback or automatic resend`
      };
    }
    return { ...blocked(`Paseo delivery unavailable or uncertain${errMsg}; no provider fallback or automatic resend`), ...(substitutedStatusCheck ? { statusCheck: true } : {}) };
  }
  finally { active.delete(activeKey); }
}
