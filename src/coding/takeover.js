// Non-destructive Paseo -> OpenAGI native cutover helpers:
//   - takeoverChat(): promotes a single linked_live / verified_resumable chat to
//     native `direct_owned` execution without ever touching `$PASEO_HOME`.
//   - batchPaseoTakeover(): promotes eligible Paseo chats on a host, imports
//     schedules idempotently, migrates pending handoff/queued prompts, and
//     enables the persistent direct-runner allowlist for the host.
//   - buildMigrationAudit(): read-only comparison of `$PASEO_HOME`, `CodingStore`,
//     OpenAGI `cron/jobs.json`, and active Fleet deduplication state.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonFile } from "../file-utils.js";
import { nowIso } from "../utils.js";
import { getTransferredPaseoRefs, listCodingFleetThreads } from "../fleet/sources/coding.js";
import { DirectRunnerError } from "./direct-runner/index.js";
import { unwrapAntigravityPluginSessionId } from "./importers/paseo.js";
import { importPaseoSchedules, scanPaseoSchedules } from "./importers/paseo-schedules.js";
import { isSecretFile, redactCodingText } from "./redact.js";

const DEFAULT_IS_DIRECTORY = (dir) => {
  try {
    return Boolean(dir && fs.statSync(dir).isDirectory());
  } catch {
    return false;
  }
};

export function normalizeDirectProvider(raw) {
  const p = String(raw ?? "").trim().toLowerCase();
  if (p === "claude" || p === "claude-code") return "claude";
  if (p === "codex") return "codex";
  if (p === "antigravity" || p === "agy") return "antigravity";
  return null;
}

export function resumeCommandFor(provider, nativeSessionId) {
  if (!nativeSessionId) return null;
  const p = normalizeDirectProvider(provider);
  if (p === "claude") return `claude --resume ${nativeSessionId}`;
  if (p === "antigravity") return `agy --conversation ${nativeSessionId}`;
  return `codex resume ${nativeSessionId}`;
}

export function cleanNativeHandle(raw, provider) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (s.startsWith("plugin:")) {
    return unwrapAntigravityPluginSessionId(s);
  }
  if (provider === "antigravity" && s.startsWith("antigravity:")) {
    const rest = s.slice("antigravity:".length).trim();
    return rest.startsWith("plugin:") ? unwrapAntigravityPluginSessionId(rest) : (rest || null);
  }
  return s;
}

export function extractNativeSessionId(chat, provider = null) {
  if (!chat || typeof chat !== "object") return null;
  const normProv = normalizeDirectProvider(provider ?? chat.executionBinding?.provider ?? chat.metadata?.provider ?? chat.provider);

  const bindingNative = cleanNativeHandle(chat.executionBinding?.nativeSessionId, normProv);
  if (bindingNative) return bindingNative;

  if (normProv && normalizeDirectProvider(chat.executionBinding?.runner) === normProv && chat.executionBinding?.externalRef) {
    const bindingExt = cleanNativeHandle(chat.executionBinding.externalRef, normProv);
    if (bindingExt) return bindingExt;
  }

  const provList = Array.isArray(chat.provenance) ? chat.provenance : [];
  if (normProv) {
    const matching = provList.find((p) => {
      const k = normalizeDirectProvider(p?.sourceKind);
      return k === normProv && p?.externalId;
    });
    if (matching) {
      const cleaned = cleanNativeHandle(matching.externalId, normProv);
      if (cleaned) return cleaned;
    }
  } else {
    const anyNative = provList.find((p) => normalizeDirectProvider(p?.sourceKind) && p?.externalId);
    if (anyNative) {
      const cleaned = cleanNativeHandle(anyNative.externalId, normalizeDirectProvider(anyNative.sourceKind));
      if (cleaned) return cleaned;
    }
  }

  for (const rawCandidate of [
    chat.metadata?.nativeHandle,
    chat.metadata?.nativeSessionId,
    chat.metadata?.sessionId
  ]) {
    const cleaned = cleanNativeHandle(rawCandidate, normProv);
    if (cleaned) return cleaned;
  }

  return null;
}

export function takeoverChat({
  store,
  directRunner = null,
  chatId,
  enableNode = true,
  isDirectory = DEFAULT_IS_DIRECTORY
} = {}) {
  if (!store) throw new DirectRunnerError("store_required", 503, "CodingStore is required for takeover.");
  const chat = store.getChat(chatId);
  if (!chat) {
    throw new DirectRunnerError("chat_not_found", 404, `Chat not found: ${chatId}`);
  }
  if (chat.archivedAt) {
    throw new DirectRunnerError("chat_archived", 409, "Archived chats cannot be promoted to direct_owned.");
  }

  const hostNodeId = chat.executionBinding?.hostNodeId ?? chat.hostNodeId ?? "local";
  if (chat.executionState === "direct_owned") {
    if (enableNode && directRunner && typeof directRunner.enableNode === "function") {
      directRunner.enableNode(hostNodeId);
    }
    return {
      ok: true,
      alreadyDirect: true,
      chat,
      nativeSessionId: chat.executionBinding?.nativeSessionId ?? null,
      resumeCommand: chat.executionBinding?.resumeCommand ?? null
    };
  }

  const workspace = chat.workspaceId
    ? (store.listWorkspaces().find((w) => w.workspaceId === chat.workspaceId) ?? null)
    : null;
  const { patch, provenance, nativeSessionId, resumeCommand } = planTakeoverBinding({ chat, workspace, isDirectory });
  if (enableNode && directRunner && typeof directRunner.enableNode === "function") {
    directRunner.enableNode(hostNodeId);
  }
  store.linkProvenance(chatId, provenance);
  const updated = store.updateChat(chatId, patch);

  return {
    ok: true,
    alreadyDirect: false,
    chat: updated,
    nativeSessionId,
    resumeCommand
  };
}

// Project the same binding for the live single-chat route and offline migration.
// The caller must establish writer ownership before persisting the projection.
export function planTakeoverBinding({ chat, workspace, isDirectory = DEFAULT_IS_DIRECTORY, transferredAt = nowIso() }) {
  const { chatId } = chat;
  const hostNodeId = chat.executionBinding?.hostNodeId ?? chat.hostNodeId ?? "local";
  if (chat.executionState !== "linked_live" && chat.executionState !== "verified_resumable") {
    throw new DirectRunnerError(
      "chat_not_eligible",
      409,
      `Chat executionState '${chat.executionState}' is not eligible for native takeover.`
    );
  }

  const provider = normalizeDirectProvider(
    chat.executionBinding?.provider ?? chat.metadata?.provider ?? chat.provider
  );
  if (!provider) {
    throw new DirectRunnerError(
      "unsupported_direct_provider",
      400,
      `Provider '${chat.provider ?? "unknown"}' is not supported for direct takeover.`
    );
  }

  const nativeSessionId = extractNativeSessionId(chat, provider);
  if (!nativeSessionId) {
    throw new DirectRunnerError(
      "native_session_missing",
      409,
      `No native ${provider} session handle found for chat ${chatId}.`
    );
  }

  const cwd = workspace?.cwd ?? chat.executionBinding?.cwd ?? chat.metadata?.cwd ?? null;
  const checkDir = typeof isDirectory === "function" ? isDirectory : DEFAULT_IS_DIRECTORY;
  if (!cwd || !checkDir(cwd)) {
    throw new DirectRunnerError(
      "cwd_missing",
      409,
      `Workspace directory does not exist on host: ${cwd ?? "(none)"}`
    );
  }

  const oldExternalRef = chat.executionBinding?.externalRef
    ?? (chat.provenance ?? []).find((p) => p?.sourceKind === "paseo")?.externalId
    ?? null;
  const transferredFrom = (chat.executionBinding?.runner === "paseo"
    || (chat.provenance ?? []).some((p) => p?.sourceKind === "paseo"))
    ? "paseo"
    : (chat.executionBinding?.runner ?? null);

  const model = chat.executionBinding?.model ?? chat.model ?? null;
  const effort = chat.executionBinding?.effort ?? chat.metadata?.thinkingOptionId ?? null;
  const modeId = chat.executionBinding?.modeId ?? chat.metadata?.modeId ?? null;
  const resumeCommand = resumeCommandFor(provider, nativeSessionId);

  const provenance = {
    sourceKind: provider,
    hostNodeId,
    externalId: nativeSessionId,
    role: "native_resume_handle"
  };

  const patch = {
    executionState: "direct_owned",
    historyOnlyReason: null,
    provider,
    executionBinding: {
      mode: "direct_owned",
      runner: "direct",
      provider,
      hostNodeId,
      externalRef: nativeSessionId,
      nativeSessionId,
      cwd,
      model,
      effort,
      modeId,
      resumeCommand,
      transferredFrom,
      transferredExternalRef: oldExternalRef,
      transferredAt
    },
    metadata: {
      ...(chat.metadata ?? {}),
      nativeSessionId,
      resumeCommand
    }
  };
  return { patch, provenance, nativeSessionId, resumeCommand };
}

function isPaseoOriginatedChat(chat) {
  if (!chat || typeof chat !== "object") return false;
  if (chat.executionBinding?.runner === "paseo") return true;
  if (chat.executionBinding?.transferredFrom === "paseo") return true;
  return Array.isArray(chat.provenance) && chat.provenance.some((p) => p?.sourceKind === "paseo");
}

function isStandaloneTakeoverCandidate(chat) {
  if (!chat || typeof chat !== "object" || chat.archivedAt) return false;
  const provider = normalizeDirectProvider(
    chat.executionBinding?.provider ?? chat.metadata?.provider ?? chat.provider
  );
  if (!provider) return false;
  return chat.executionState === "verified_resumable"
    || chat.executionState === "direct_owned";
}

function hostMatches(chatHost, targetHost, localHostNodeId) {
  const c = String(chatHost || "local").trim();
  const t = String(targetHost || "local").trim();
  const l = String(localHostNodeId || "local").trim();
  if (c === t) return true;
  const isTargetLocal = t === "local" || t === l;
  const isChatLocal = c === "local" || c === l;
  return isTargetLocal && isChatLocal;
}

function migrateChatPendingPrompts({ chat, chatQueue, fleetSupervisor }) {
  if (!chatQueue || typeof chatQueue.enqueue !== "function") return 0;
  let migrated = 0;

  const handoff = chat.metadata?.pendingProviderHandoff;
  const handoffText = typeof handoff === "string"
    ? handoff.trim()
    : (typeof handoff?.prompt === "string" ? handoff.prompt.trim() : (typeof handoff?.text === "string" ? handoff.text.trim() : ""));
  if (handoffText) {
    try {
      const reqId = `paseo_handoff_${chat.chatId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32)}`;
      const res = chatQueue.enqueue(chat.chatId, {
        requestId: reqId,
        text: handoffText,
        senderDevice: "paseo-cutover"
      });
      if (!res?.deduped) migrated += 1;
    } catch { /* non-fatal */ }
  }

  if (fleetSupervisor?.store && typeof fleetSupervisor.store.queuedOwnerMessages === "function") {
    const paseoRefs = new Set();
    if (chat.executionBinding?.transferredExternalRef) {
      paseoRefs.add(`paseo:${chat.executionBinding.transferredExternalRef}`);
    }
    for (const p of chat.provenance ?? []) {
      if (p?.sourceKind === "paseo" && p.externalId) {
        paseoRefs.add(`paseo:${p.externalId}`);
      }
    }
    for (const ref of paseoRefs) {
      let queued = [];
      try { queued = fleetSupervisor.store.queuedOwnerMessages(ref) ?? []; } catch { queued = []; }
      for (const item of queued) {
        const msgText = String(item?.text ?? "").trim();
        if (!msgText) continue;
        try {
          const reqId = `paseo_q_${String(item.id ?? item.idempotencyKey ?? migrated).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48)}`;
          const res = chatQueue.enqueue(chat.chatId, {
            requestId: reqId,
            text: msgText,
            senderDevice: "paseo-cutover"
          });
          if (!res?.deduped) migrated += 1;
        } catch { /* non-fatal */ }
      }
    }
  }

  return migrated;
}

export function batchPaseoTakeover({
  store,
  directRunner = null,
  chatQueue = null,
  fleetSupervisor = null,
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"),
  cronJobsPath = null,
  hostNodeId = null,
  localHostNodeId = "local",
  includeSchedules = true,
  enableDirectRunner = true,
  includeStandalone = false,
  isDirectory = DEFAULT_IS_DIRECTORY
} = {}) {
  if (!store) throw new DirectRunnerError("store_required", 503, "CodingStore is required for batch takeover.");

  const targetHost = (typeof hostNodeId === "string" && hostNodeId.trim()) ? hostNodeId.trim() : (localHostNodeId || "local");
  if (enableDirectRunner !== false && directRunner && typeof directRunner.enableNode === "function") {
    directRunner.enableNode(targetHost);
    if (targetHost === localHostNodeId && localHostNodeId !== "local") {
      directRunner.enableNode("local");
    }
  }

  const allChats = typeof store.listAllChats === "function"
    ? store.listAllChats({ includeArchived: false })
    : store.listChats({ includeArchived: false, limit: 5000 });

  let promoted = 0;
  let promotedStandalone = 0;
  let alreadyDirect = 0;
  let skipped = 0;
  let queuesMigrated = 0;
  const skippedReasons = {};
  const promotedChatIds = [];
  const sources = new Map(readPaseoDiskInventory(paseoHome).activeRecords.map(record => [record.agentId, record]));

  for (const chat of allChats) {
    const isPaseo = isPaseoOriginatedChat(chat);
    if (!isPaseo && !(includeStandalone === true && isStandaloneTakeoverCandidate(chat))) continue;
    const chatHost = chat.executionBinding?.hostNodeId ?? chat.hostNodeId ?? "local";
    if (!hostMatches(chatHost, targetHost, localHostNodeId)) continue;

    if (chat.executionState === "direct_owned") {
      alreadyDirect += 1;
      continue;
    }

    const source = sources.get(chat.metadata?.paseoAgentId);
    if (isPaseo && (source?.busy || ["running", "initializing", "busy"].includes(chat.status))) {
      skipped += 1;
      skippedReasons.source_busy = (skippedReasons.source_busy ?? 0) + 1;
      continue;
    }

    try {
      const res = takeoverChat({
        store,
        directRunner,
        chatId: chat.chatId,
        enableNode: enableDirectRunner !== false,
        isDirectory
      });
      if (res.alreadyDirect) {
        alreadyDirect += 1;
      } else {
        promoted += 1;
        if (!isPaseo) promotedStandalone += 1;
        promotedChatIds.push(chat.chatId);
        queuesMigrated += migrateChatPendingPrompts({
          chat: res.chat,
          chatQueue,
          fleetSupervisor
        });
      }
    } catch (err) {
      skipped += 1;
      const reason = err?.code || "takeover_failed";
      skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1;
    }
  }

  let schedules = { found: 0, imported: 0, skipped: 0, jobs: [] };
  if (includeSchedules !== false && paseoHome && cronJobsPath) {
    schedules = importPaseoSchedules({
      paseoHome,
      cronJobsPath,
      codingStore: store,
      dryRun: false
    });
  }

  const refs = getTransferredPaseoRefs(store);
  const directRunnerEnabled = directRunner && typeof directRunner.isNodeAllowed === "function"
    ? Boolean(directRunner.isNodeAllowed(targetHost))
    : false;

  return {
    ok: true,
    hostNodeId: targetHost,
    directRunnerEnabled,
    promoted,
    ...(includeStandalone === true ? { promotedStandalone } : {}),
    alreadyDirect,
    skipped,
    skippedReasons,
    queuesMigrated,
    schedules,
    suppressedPaseoRefs: refs.externalRefs.size,
    promotedChatIds
  };
}

export function batchNativeTakeover(options = {}) {
  return batchPaseoTakeover({
    ...options,
    includeStandalone: true
  });
}

function readPaseoDiskInventory(paseoHome) {
  const available = Boolean(paseoHome && fs.existsSync(paseoHome));
  const byProvider = {};
  const activeRecords = [];
  let totalAgents = 0;
  let activeAgents = 0;
  let runningAgents = 0;
  let archivedAgents = 0;

  if (available) {
    const agentsDir = path.join(paseoHome, "agents");
    const walk = (dir) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.isFile() || isSecretFile(entry.name) || !entry.name.endsWith(".json")) continue;
        let raw = null;
        try { raw = JSON.parse(fs.readFileSync(full, "utf8")); } catch { continue; }
        if (!raw || typeof raw !== "object" || !raw.id) continue;
        totalAgents += 1;
        const provider = String(raw.provider ?? raw.persistence?.provider ?? raw.runtimeInfo?.provider ?? "unknown").toLowerCase();
        byProvider[provider] = (byProvider[provider] ?? 0) + 1;
        if (raw.archivedAt) {
          archivedAgents += 1;
        } else {
          activeAgents += 1;
          const st = String(raw.lastStatus ?? "").toLowerCase();
          if (st === "running" || st === "initializing" || st === "busy") {
            runningAgents += 1;
          }
          activeRecords.push({
            agentId: String(raw.id),
            busy: ["running", "initializing", "busy"].includes(st),
            nativeId: cleanNativeHandle(raw.persistence?.sessionId ?? raw.runtimeInfo?.sessionId, provider),
            title: redactCodingText(String(raw.title ?? `Paseo ${raw.id}`)).text.slice(0, 140),
            provider,
            cwd: raw.cwd ?? null
          });
        }
      }
    };
    if (fs.existsSync(agentsDir)) walk(agentsDir);
  }

  const schedScan = scanPaseoSchedules(paseoHome);
  return {
    available,
    totalAgents,
    activeAgents,
    runningAgents,
    archivedAgents,
    byProvider,
    schedulesCount: schedScan.schedules.length,
    activeSchedules: schedScan.schedules.filter(s => s.enabled).length,
    activeRecords
  };
}

export function buildMigrationAudit({
  store,
  directRunner = null,
  fleetSupervisor = null,
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"),
  cronJobsPath = null
} = {}) {
  const disk = readPaseoDiskInventory(paseoHome);
  const allChats = store
    ? (typeof store.listAllChats === "function" ? store.listAllChats({ includeArchived: true }) : store.listChats({ includeArchived: true, limit: 5000 }))
    : [];

  let importedFromPaseo = 0;
  let chatsWithMessages = 0;
  let totalEvents = 0;
  let directOwned = 0;
  let linkedLive = 0;
  let historyOnly = 0;
  const openagiByProvider = {};
  const chatByPaseoAgentId = new Map();

  for (const chat of allChats) {
    if (isPaseoOriginatedChat(chat)) {
      importedFromPaseo += 1;
      if (chat.metadata?.paseoAgentId) {
        chatByPaseoAgentId.set(String(chat.metadata.paseoAgentId), chat);
      }
      for (const p of chat.provenance ?? []) {
        if (p?.sourceKind === "paseo" && p.externalId) {
          const id = p.externalId.includes(".") ? p.externalId.slice(p.externalId.lastIndexOf(".") + 1) : p.externalId;
          chatByPaseoAgentId.set(id, chat);
        }
      }
    }
    const evCount = Number(chat.eventCount ?? 0) || 0;
    if (evCount > 0) chatsWithMessages += 1;
    totalEvents += evCount;
    if (chat.executionState === "direct_owned") directOwned += 1;
    else if (chat.executionState === "linked_live") linkedLive += 1;
    else if (chat.executionState === "history_only") historyOnly += 1;

    const prov = String(chat.executionBinding?.provider ?? chat.provider ?? "unknown").toLowerCase();
    openagiByProvider[prov] = (openagiByProvider[prov] ?? 0) + 1;
  }

  let schedulesImported = 0;
  if (cronJobsPath) {
    const cronDoc = readJsonFile(cronJobsPath, { jobs: [] });
    if (Array.isArray(cronDoc?.jobs)) {
      schedulesImported = cronDoc.jobs.filter((j) => String(j?.id ?? "").startsWith("paseo-sched:")).length;
    }
  }

  const directRunnerStatus = directRunner?.status?.() ?? { allowlistedNodes: [], activeTurnChatIds: [] };
  const refs = getTransferredPaseoRefs(store);
  const activeNativeFleetThreads = store
    ? listCodingFleetThreads(store, { activeTurnChatIds: new Set(directRunnerStatus.activeTurnChatIds ?? []) }).length
    : 0;

  const untransferredSample = [];
  const seenSampleIds = new Set();
  const handoffChecks = {};
  for (const rec of disk.activeRecords) {
    const chat = chatByPaseoAgentId.get(rec.agentId) ?? null;
    let reason = chat ? "not_yet_promoted" : "not_yet_imported";
    if (chat?.executionState === "direct_owned") {
      const binding = chat.executionBinding;
      if (chat.archivedAt) reason = "archived_copy";
      else if (rec.busy) reason = "source_busy";
      else if (!rec.nativeId || !binding?.nativeSessionId) reason = "handle_unverified";
      else if (normalizeDirectProvider(rec.provider) !== normalizeDirectProvider(binding.provider)
        || rec.nativeId !== cleanNativeHandle(binding.nativeSessionId, binding.provider)) reason = "verify_handoff";
      else continue;
    }
    handoffChecks[reason] = (handoffChecks[reason] ?? 0) + 1;
    if (untransferredSample.length >= 25) continue;
    seenSampleIds.add(rec.agentId);
    untransferredSample.push({
      agentId: rec.agentId,
      title: rec.title,
      provider: rec.provider,
      cwd: rec.cwd,
      chatId: chat?.chatId ?? null,
      executionState: chat?.executionState ?? null,
      reason
    });
  }
  for (const chat of allChats) {
    if (untransferredSample.length >= 25) break;
    if (chat.archivedAt || chat.executionState === "direct_owned" || !isPaseoOriginatedChat(chat)) continue;
    const agentId = chat.metadata?.paseoAgentId
      ?? (chat.provenance ?? []).find((p) => p?.sourceKind === "paseo")?.externalId
      ?? chat.chatId;
    if (seenSampleIds.has(agentId)) continue;
    seenSampleIds.add(agentId);
    untransferredSample.push({
      agentId,
      title: chat.title,
      provider: chat.provider ?? "unknown",
      cwd: chat.metadata?.cwd ?? null,
      chatId: chat.chatId,
      executionState: chat.executionState,
      reason: "not_yet_promoted"
    });
  }

  return {
    ok: true,
    generatedAt: nowIso(),
    paseo: {
      available: disk.available,
      totalAgents: disk.totalAgents,
      activeAgents: disk.activeAgents,
      runningAgents: disk.runningAgents,
      activeSchedules: disk.activeSchedules,
      handoffChecks,
      archivedAgents: disk.archivedAgents,
      byProvider: disk.byProvider,
      schedulesCount: disk.schedulesCount
    },
    openagi: {
      totalChats: allChats.length,
      importedFromPaseo,
      chatsWithMessages,
      totalEvents,
      directOwned,
      linkedLive,
      historyOnly,
      byProvider: openagiByProvider,
      schedulesImported,
      directRunnerAllowedNodes: directRunnerStatus.allowlistedNodes ?? []
    },
    deduplication: {
      suppressedPaseoRefs: refs.externalRefs.size,
      activeNativeFleetThreads,
      ...(typeof fleetSupervisor?.lastSuppressedPaseoCount === "number"
        ? { lastScanSuppressedPaseoThreads: fleetSupervisor.lastSuppressedPaseoCount }
        : {})
    },
    untransferredSample
  };
}
