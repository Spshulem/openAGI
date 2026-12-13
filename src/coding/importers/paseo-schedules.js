// Strictly read-only Paseo schedule scanner & idempotent OpenAGI cron importer.
// Reads `$PASEO_HOME/schedules/*.json`, strips secret fields & redacts text,
// and maps schedules into OpenAGI's `cron/jobs.json` with deterministic IDs
// (`paseo-sched:<id>`) without overwriting existing user edits or modifying
// anything inside `$PASEO_HOME`.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../../file-utils.js";
import { nowIso } from "../../utils.js";
import { isSecretFile, redactCodingText, stripSecretFields } from "../redact.js";

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function parseCadenceToCronFields(cadence, rawRecord = {}) {
  let intervalMs = Number.isFinite(Number(rawRecord.intervalMs)) && Number(rawRecord.intervalMs) > 0
    ? Number(rawRecord.intervalMs)
    : null;
  let dailyAt = typeof rawRecord.dailyAt === "string" && /^\d{1,2}:\d{2}$/.test(rawRecord.dailyAt.trim())
    ? rawRecord.dailyAt.trim()
    : null;
  let days = Array.isArray(rawRecord.days) && rawRecord.days.length > 0 ? rawRecord.days : null;

  if (cadence && typeof cadence === "object") {
    if (!intervalMs && Number.isFinite(Number(cadence.intervalMs)) && Number(cadence.intervalMs) > 0) {
      intervalMs = Number(cadence.intervalMs);
    }
    if (!intervalMs && Number.isFinite(Number(cadence.everyMs)) && Number(cadence.everyMs) > 0) {
      intervalMs = Number(cadence.everyMs);
    }
    if (!intervalMs && Number.isFinite(Number(cadence.everyMinutes)) && Number(cadence.everyMinutes) > 0) {
      intervalMs = Number(cadence.everyMinutes) * 60_000;
    }
    if (!dailyAt && typeof cadence.dailyAt === "string" && /^\d{1,2}:\d{2}$/.test(cadence.dailyAt.trim())) {
      dailyAt = cadence.dailyAt.trim();
    }
    if (!days && Array.isArray(cadence.days) && cadence.days.length > 0) {
      days = cadence.days;
    }
  } else if (typeof cadence === "string") {
    const s = cadence.trim().toLowerCase();
    const everyMatch = /^(?:every\s+)?(\d+)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/.exec(s);
    if (everyMatch && !intervalMs) {
      const n = Number(everyMatch[1]);
      const unit = everyMatch[2];
      const mult = unit.startsWith("ms") ? 1
        : unit.startsWith("s") ? 1000
          : unit.startsWith("m") ? 60_000
            : unit.startsWith("h") ? 3_600_000
              : 86_400_000;
      if (n > 0) intervalMs = n * mult;
    } else if (s === "hourly" && !intervalMs) {
      intervalMs = 3_600_000;
    } else if (s === "daily" && !dailyAt && !intervalMs) {
      dailyAt = "09:00";
    } else if (/^\d{1,2}:\d{2}$/.test(s) && !dailyAt) {
      dailyAt = s;
    }
  }

  return { intervalMs, dailyAt, days };
}

function resolveTargetChatId(codingStore, { targetAgentId, serverId = "local" } = {}) {
  if (!codingStore || !targetAgentId) return null;
  const rawId = String(targetAgentId).trim();
  if (!rawId) return null;

  if (typeof codingStore.resolveProvenance === "function") {
    const hostCandidates = [...new Set([serverId, "local"].filter(Boolean))];
    const extCandidates = [...new Set([
      rawId.includes(".") ? rawId : `${serverId}.${rawId}`,
      rawId.includes(".") ? rawId : `local.${rawId}`,
      rawId
    ])];
    for (const host of hostCandidates) {
      for (const ext of extCandidates) {
        const hit = codingStore.resolveProvenance("paseo", host, ext);
        if (hit) return hit;
      }
    }
  }

  const allChats = typeof codingStore.listAllChats === "function"
    ? codingStore.listAllChats({ includeArchived: true })
    : (typeof codingStore.listChats === "function" ? codingStore.listChats({ includeArchived: true, limit: 5000 }) : []);
  const bareId = rawId.includes(".") ? rawId.slice(rawId.lastIndexOf(".") + 1) : rawId;
  for (const chat of allChats) {
    if (chat.metadata?.paseoAgentId === bareId || chat.metadata?.paseoAgentId === rawId) {
      return chat.chatId;
    }
    const transferred = chat.executionBinding?.transferredExternalRef;
    if (transferred && (transferred === rawId || transferred.endsWith(`.${bareId}`))) {
      return chat.chatId;
    }
    for (const prov of chat.provenance ?? []) {
      if (prov?.sourceKind !== "paseo" || !prov.externalId) continue;
      if (prov.externalId === rawId || prov.externalId === bareId || prov.externalId.endsWith(`.${bareId}`)) {
        return chat.chatId;
      }
    }
  }
  return null;
}

export function scanPaseoSchedules(paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo")) {
  const skippedSecretFiles = [];
  const droppedFields = new Set();
  let redactedTokens = 0;
  const schedules = [];

  if (!paseoHome || !fs.existsSync(paseoHome)) {
    return { available: false, schedules, skippedSecretFiles, droppedFields: [], redactedTokens: 0 };
  }

  const schedDir = path.join(paseoHome, "schedules");
  if (!fs.existsSync(schedDir)) {
    return { available: true, schedules, skippedSecretFiles, droppedFields: [], redactedTokens: 0 };
  }

  let entries = [];
  try {
    entries = fs.readdirSync(schedDir, { withFileTypes: true });
  } catch {
    return { available: true, schedules, skippedSecretFiles, droppedFields: [], redactedTokens: 0 };
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (isSecretFile(entry.name)) {
      skippedSecretFiles.push(entry.name);
      continue;
    }
    if (!entry.name.endsWith(".json")) continue;

    const fullPath = path.join(schedDir, entry.name);
    const raw = readJsonSafe(fullPath);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;

    const { value: sanitized, droppedFields: dropped } = stripSecretFields(raw);
    for (const f of dropped) droppedFields.add(f);

    const id = String(sanitized.id ?? path.basename(entry.name, ".json")).trim();
    if (!id) continue;

    const nameRed = redactCodingText(String(sanitized.name ?? sanitized.title ?? `Paseo schedule ${id}`));
    redactedTokens += nameRed.redactedCount;

    const promptRed = redactCodingText(String(sanitized.prompt ?? sanitized.message ?? sanitized.text ?? ""));
    redactedTokens += promptRed.redactedCount;

    const cadenceRaw = sanitized.cadence ?? sanitized.schedule ?? sanitized.cron ?? null;
    const cadence = typeof cadenceRaw === "string"
      ? (() => {
          const r = redactCodingText(cadenceRaw);
          redactedTokens += r.redactedCount;
          return r.text;
        })()
      : cadenceRaw;

    const targetObj = sanitized.target && typeof sanitized.target === "object" ? sanitized.target : null;
    const targetAgentId = targetObj?.agentId
      ?? sanitized.targetAgentId
      ?? sanitized.agentId
      ?? (typeof sanitized.target === "string" ? sanitized.target : null);
    const serverId = targetObj?.serverId ?? sanitized.serverId ?? "local";

    const maxRunsNum = Number(sanitized.maxRuns);
    const maxRuns = Number.isFinite(maxRunsNum) && maxRunsNum > 0 ? Math.floor(maxRunsNum) : null;

    schedules.push({
      id,
      name: nameRed.text,
      prompt: promptRed.text,
      cadence,
      nextRunAt: typeof sanitized.nextRunAt === "string" && sanitized.nextRunAt.trim() ? sanitized.nextRunAt.trim() : null,
      maxRuns,
      enabled: (!sanitized.status || sanitized.status === "active")
        && sanitized.enabled !== false && sanitized.paused !== true && !sanitized.archivedAt
        && (!sanitized.expiresAt || Date.parse(sanitized.expiresAt) > Date.now())
        && (!maxRuns || (sanitized.runs?.length ?? 0) < maxRuns),
      targetAgentId: targetAgentId ? String(targetAgentId).trim() : null,
      serverId: String(serverId || "local").trim(),
      intervalMs: sanitized.intervalMs ?? null,
      dailyAt: sanitized.dailyAt ?? null,
      days: Array.isArray(sanitized.days) ? sanitized.days : null,
      sourcePath: fullPath
    });
  }

  schedules.sort((a, b) => a.id.localeCompare(b.id));
  return {
    available: true,
    schedules,
    skippedSecretFiles,
    droppedFields: [...droppedFields],
    redactedTokens
  };
}

export function importPaseoSchedules({
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"),
  cronJobsPath,
  codingStore = null,
  dryRun = false
} = {}) {
  if (!cronJobsPath) {
    throw new Error("importPaseoSchedules requires cronJobsPath.");
  }

  const scan = scanPaseoSchedules(paseoHome);
  const fileExisted = fs.existsSync(cronJobsPath);
  const existingStore = readJsonFile(cronJobsPath, { version: 1, updatedAt: nowIso(), jobs: [] });
  const jobsList = Array.isArray(existingStore?.jobs) ? [...existingStore.jobs] : [];
  const existingById = new Map();
  for (const job of jobsList) {
    if (job?.id) existingById.set(String(job.id), job);
  }

  let imported = 0;
  let skipped = 0;
  const resultJobs = [];
  const now = nowIso();

  for (const sched of scan.schedules) {
    const jobId = `paseo-sched:${sched.id}`;
    if (existingById.has(jobId)) {
      skipped += 1;
      resultJobs.push(existingById.get(jobId));
      continue;
    }

    const chatId = resolveTargetChatId(codingStore, {
      targetAgentId: sched.targetAgentId,
      serverId: sched.serverId
    });
    const { intervalMs, dailyAt, days } = parseCadenceToCronFields(sched.cadence, sched);

    const job = {
      id: jobId,
      name: sched.name,
      // Import is a copy, not a transfer of trigger ownership. Neither an
      // unmapped spawn nor a heartbeat can run as a generic supervisor prompt.
      enabled: false,
      task: chatId ? "coding-chat-prompt" : "paseo-schedule",
      prompt: sched.prompt,
      cadence: sched.cadence,
      intervalMs,
      dailyAt,
      days,
      timeoutMs: null,
      nextRunAt: null,
      maxRuns: sched.maxRuns,
      input: {
        prompt: sched.prompt,
        ...(chatId ? { chatId } : {}),
        paseoScheduleId: sched.id,
        sourceEnabled: sched.enabled,
        sourceNextRunAt: sched.nextRunAt,
        paseoAgentId: sched.targetAgentId,
        paseoServerId: sched.serverId,
        cadence: sched.cadence,
        maxRuns: sched.maxRuns
      },
      ...(chatId ? { chatId } : {}),
      source: "paseo",
      createdAt: now,
      lastRunAt: null
    };

    jobsList.push(job);
    existingById.set(jobId, job);
    resultJobs.push(job);
    imported += 1;
  }

  if (!dryRun && (imported > 0 || !fileExisted)) {
    ensureDir(path.dirname(cronJobsPath));
    writeJsonAtomic(cronJobsPath, {
      version: 1,
      updatedAt: nowIso(),
      jobs: jobsList,
      ...(existingStore?.running ? { running: existingStore.running } : {})
    }, 0o600);
  }

  return {
    found: scan.schedules.length,
    activeAtSource: scan.schedules.filter(s => s.enabled).length,
    imported,
    skipped,
    jobs: resultJobs
  };
}
