// Compact structured `dispatchedAgents` metadata extraction & sanitization for
// Supervisor assistant messages. Captures every agent-dispatching fleet tool
// call executed during a turn (max 12 per message) so Mac, iOS, and Web UIs
// can render inline dispatched-agent pills and deep-link directly into sessions.

export const MAX_DISPATCHED_AGENTS = 12;

export const DISPATCH_AGENT_TOOLS = Object.freeze(new Set([
  "fleet_send_message",
  "fleet_send_to_session",
  "fleet_start_session",
  "fleet_dispatch_goal",
  "fleet_nudge",
  "fleet_resume",
  "fleet_handoff",
  "fleet_act",
  "fleet_act_card",
  "fleet_batch_cards",
  "fleet_click",
  "fleet_answer_question",
  "fleet_claim_task",
  "fleet_deliver_secret",
  "fleet_update_session_settings"
]));

function clip(value, maxLen) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

function deriveHostFromThreadKey(threadKey) {
  const key = String(threadKey ?? "").trim();
  if (!key) return null;
  const paseoMatch = /^paseo:([^.]+)\..+$/.exec(key);
  if (paseoMatch?.[1]) return paseoMatch[1];
  const colonParts = key.split(":");
  if (colonParts.length >= 3 && colonParts[1]) return colonParts[1];
  return null;
}

function isHeldForApproval(call) {
  const held = call?.result?.ok === true ? call.result.result : null;
  return held?.executed === false && typeof held.status === "string" && held.status.startsWith("awaiting_");
}

function normalizeAction(toolName, args, item) {
  if (typeof item?.action === "string" && item.action.trim()) return item.action.trim().slice(0, 40);
  switch (toolName) {
    case "fleet_start_session":
      return item?.reused ? "reused" : "started";
    case "fleet_dispatch_goal":
      return item?.created === true || item?.mode === "force_new" ? "started" : "dispatched";
    case "fleet_send_message":
    case "fleet_send_to_session":
      return item?.queued === true || item?.status === "queued" ? "queued" : "sent";
    case "fleet_nudge":
      return "nudged";
    case "fleet_resume":
      return "resumed";
    case "fleet_handoff":
      return "handed_off";
    case "fleet_act":
    case "fleet_act_card":
    case "fleet_batch_cards":
      return clip(args?.op ?? args?.action ?? item?.op ?? "acted", 40) ?? "acted";
    case "fleet_click":
      return "clicked";
    case "fleet_answer_question":
      return "answered";
    case "fleet_claim_task":
      return "claimed";
    case "fleet_deliver_secret":
      return "delivered_secret";
    case "fleet_update_session_settings":
      return "updated_settings";
    default:
      return String(toolName ?? "dispatched").replace(/^fleet_/, "").slice(0, 40) || "dispatched";
  }
}

function normalizeState(call, item) {
  const raw = item?.state
    ?? item?.status
    ?? item?.delivery?.status
    ?? item?.session?.status
    ?? (call?.result?.ok === true && call?.result?.result?.ok !== false ? "sent" : "failed");
  return clip(String(raw ?? "sent").toLowerCase(), 32) ?? "sent";
}

function findThreadInSnapshot(fleetSupervisor, threadKey) {
  if (!fleetSupervisor || !threadKey) return null;
  try {
    const state = typeof fleetSupervisor.getState === "function" ? fleetSupervisor.getState() : fleetSupervisor.state;
    const threads = state?.snapshot?.threads ?? state?.threads ?? [];
    if (!Array.isArray(threads)) return null;
    return threads.find((t) => t && (t.key === threadKey || t.threadKey === threadKey)) ?? null;
  } catch {
    return null;
  }
}

function extractEntriesFromToolCall(call, { fleetSupervisor, fallbackAt }) {
  if (!call || typeof call !== "object") return [];
  const name = String(call.name ?? "").trim();
  if (!DISPATCH_AGENT_TOOLS.has(name)) return [];
  if (isHeldForApproval(call)) return [];
  if (call.result?.ok !== true) return [];

  const res = call.result?.result;
  if (!res || typeof res !== "object") return [];
  if (res.ok === false && !(name === "fleet_batch_cards" && Array.isArray(res.results))) return [];

  const args = call.arguments && typeof call.arguments === "object" ? call.arguments : {};

  // Support both single-target results and batch results (e.g. fleet_batch_cards).
  const candidateItems = [];
  if (Array.isArray(res.results) && res.results.length > 0) {
    candidateItems.push(...res.results);
  } else if (Array.isArray(res.acted) && res.acted.length > 0) {
    candidateItems.push(...res.acted);
  } else if (Array.isArray(res.dispatched) && res.dispatched.length > 0) {
    candidateItems.push(...res.dispatched);
  } else {
    candidateItems.push(res);
  }

  const extracted = [];
  for (const item of candidateItems) {
    if (!item || typeof item !== "object" || item.ok === false) continue;
    const threadKey = clip(
      item.threadKey
        ?? item.key
        ?? item.sessionKey
        ?? item.session?.threadKey
        ?? item.session?.key
        ?? item.matchedSession?.key
        ?? item.matchedSession?.threadKey
        ?? item.delivery?.threadKey
        ?? item.delivery?.key
        ?? item.card?.threadKey
        ?? item.question?.threadKey
        ?? item.task?.sourceMeta?.threadKey
        ?? (candidateItems.length === 1 ? (args.threadKey ?? args.key ?? args.targetKey ?? args.fromThreadKey) : null),
      180
    );
    if (!threadKey) continue;

    const snap = findThreadInSnapshot(fleetSupervisor, threadKey);
    const title = clip(
      item.title
        ?? item.session?.title
        ?? item.name
        ?? item.matchedSession?.title
        ?? item.card?.title
        ?? item.question?.title
        ?? item.task?.title
        ?? args.title
        ?? args.name
        ?? snap?.title
        ?? snap?.name
        ?? threadKey,
      120
    ) ?? threadKey;

    const project = clip(
      item.project
        ?? item.workspace
        ?? item.session?.project
        ?? item.session?.workspace
        ?? item.matchedSession?.project
        ?? item.matchedSession?.workspace
        ?? item.card?.project
        ?? item.task?.sourceMeta?.project
        ?? args.project
        ?? args.workspace
        ?? snap?.project
        ?? snap?.workspace
        ?? null,
      80
    );

    const host = clip(
      item.host
        ?? item.serverId
        ?? item.session?.host
        ?? item.session?.serverId
        ?? item.matchedSession?.host
        ?? args.host
        ?? args.serverId
        ?? snap?.host
        ?? snap?.serverId
        ?? deriveHostFromThreadKey(threadKey),
      80
    );

    const action = normalizeAction(name, args, item);
    const state = normalizeState(call, item);
    const at = clip(
      item.verifiedAt
        ?? item.at
        ?? item.createdAt
        ?? item.delivery?.verifiedAt
        ?? fallbackAt,
      64
    ) ?? fallbackAt;

    extracted.push({
      threadKey,
      title,
      project,
      host,
      action,
      state,
      at
    });
  }
  return extracted;
}

export function extractDispatchedAgents(
  toolCalls,
  { fleetSupervisor = null, nowIso = () => new Date().toISOString() } = {}
) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return [];
  const fallbackAt = typeof nowIso === "function" ? nowIso() : String(nowIso || new Date().toISOString());
  const byKey = new Map();

  for (const call of toolCalls) {
    const entries = extractEntriesFromToolCall(call, { fleetSupervisor, fallbackAt });
    for (const entry of entries) {
      const prev = byKey.get(entry.threadKey);
      if (prev) {
        byKey.set(entry.threadKey, {
          threadKey: entry.threadKey,
          title: entry.title && entry.title !== entry.threadKey ? entry.title : prev.title,
          project: entry.project ?? prev.project,
          host: entry.host ?? prev.host,
          action: entry.action || prev.action,
          state: entry.state || prev.state,
          at: entry.at || prev.at
        });
      } else {
        if (byKey.size >= MAX_DISPATCHED_AGENTS) continue;
        byKey.set(entry.threadKey, entry);
      }
    }
  }

  return [...byKey.values()].slice(0, MAX_DISPATCHED_AGENTS);
}

export function sanitizeDispatchedAgents(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const byKey = new Map();
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const threadKey = clip(item.threadKey ?? item.key, 180);
    if (!threadKey) continue;
    if (!byKey.has(threadKey) && byKey.size >= MAX_DISPATCHED_AGENTS) break;
    byKey.set(threadKey, {
      threadKey,
      title: clip(item.title, 120) ?? threadKey,
      project: clip(item.project, 80),
      host: clip(item.host, 80) ?? deriveHostFromThreadKey(threadKey),
      action: clip(item.action, 40) ?? "dispatched",
      state: clip(item.state, 32) ?? "sent",
      at: clip(item.at, 64)
    });
  }
  return [...byKey.values()];
}
