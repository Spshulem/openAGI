// Offline local migration. Never construct a runtime or a CodingStore: their
// constructors can repair state, drain queues, or otherwise write during reads.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isValidChatId, provenanceKey } from "./store.js";
import { cleanNativeHandle, extractNativeSessionId, normalizeDirectProvider, planTakeoverBinding } from "./takeover.js";
import { parseDirectRunnerAllowlist } from "./direct-runner/index.js";
import { classifyCodexExecutability, discoverCodexWriterLocksSync, findCodexRolloutPathSync, isBinaryOnPath } from "./importers/codex.js";
import { findClaudeTranscriptPathSync, readLiveClaudePeers } from "./importers/claude.js";
import { importPaseoSchedules } from "./importers/paseo-schedules.js";
import { isSecretFile } from "./redact.js";

const JOURNAL = "native-cutover.json";
const LOCK = "native-cutover.lock";
const PROVENANCE = "coding/indexes/provenance-map.json";
const CRON = "cron/jobs.json";
const DORMANT = new Set(["idle", "closed"]);
const TERMINAL_QUEUE = new Set(["completed", "cancelled", "failed_recoverable", "interrupted", "interrupted_by_restart"]);
const IDENTIFIER = /^[a-zA-Z0-9_-]{1,240}$/;
const LEGACY_HOST = "local";
const TERMINAL_APPROVAL = new Set(["approved", "denied", "resolved", "expired", "cancelled"]);
const TERMINAL_SCHEDULE_RUN = new Set(["succeeded", "completed", "failed", "skipped", "cancelled", "canceled"]);

const json = value => JSON.stringify(value, null, 2) + "\n";
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const chatPath = id => `coding/chats/${id}/meta.json`;
const logPath = id => `coding/chats/${id}/events.jsonl`;

export class NativeCutoverError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
function stop(code) { throw new NativeCutoverError(code); }

function lstat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}

function child(root, relative) {
  let file = root;
  const segments = relative.split("/");
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (!segment || segment === "." || segment === ".." || segment.includes("\\")) stop("unsafe_state_path");
    file = path.join(file, segment);
    const stat = lstat(file);
    if (stat && (i === segments.length - 1 ? !stat.isFile() : !stat.isDirectory())) stop("unsafe_state_path");
  }
  return file;
}

function read(root, relative) {
  const file = child(root, relative);
  return lstat(file) ? fs.readFileSync(file, "utf8") : null;
}

function parse(raw, fallback = null) {
  if (raw === null) return fallback;
  let doc;
  try { doc = JSON.parse(raw); } catch { stop("invalid_state_json"); }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) stop("invalid_state_json");
  return doc;
}

function directory(root, name, optional = false) {
  const dir = path.join(root, name);
  const st = lstat(dir);
  if (!st && optional) return null;
  if (!st?.isDirectory()) stop("state_directory_missing_or_unsafe");
  return dir;
}

function treesOverlap(a, b) {
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

function statStamp(file) {
  const st = lstat(file);
  if (!st) return null;
  if (!st.isFile()) stop("unsafe_state_path");
  return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs];
}

function any(value) {
  return Array.isArray(value) ? value.length > 0
    : value && typeof value === "object" ? Object.keys(value).length > 0 : Boolean(value);
}

function logRow(file, test) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(65_536);
    const count = fs.readSync(fd, buf, 0, buf.length, 0);
    for (const row of buf.toString("utf8", 0, count).split("\n")) {
      let entry;
      try { entry = JSON.parse(row); } catch { continue; }
      if (test(entry)) return entry;
    }
    return null;
  } finally { fs.closeSync(fd); }
}

function actualDirectory(file) {
  if (typeof file !== "string" || !path.isAbsolute(file)) return null;
  try { return fs.statSync(file).isDirectory() ? fs.realpathSync(file) : null; } catch { return null; }
}

function verifyNativeSession({ provider, id, cwd, codexHome, claudeHome, antigravityHome, locks, peers, binary }) {
  if (!binary(provider === "antigravity" ? "agy" : provider)) return { reason: "native_cli_missing" };
  if (provider === "codex" && locks.has(id) || provider === "claude" && peers.has(id)) return { reason: "native_writer_active" };
  let file, root;
  if (provider === "codex") {
    root = actualDirectory(path.join(codexHome, "sessions"));
    file = findCodexRolloutPathSync(codexHome, id);
  } else if (provider === "claude") {
    root = actualDirectory(path.join(claudeHome, "projects"));
    file = findClaudeTranscriptPathSync(claudeHome, id);
  } else {
    root = actualDirectory(path.join(antigravityHome, "conversations"));
    file = root && path.join(root, id + ".pb");
  }
  const stamp = file && root && statStamp(file);
  if (!stamp || stamp[2] === 0 || !fs.realpathSync(file).startsWith(root + path.sep)) return { reason: "native_session_unverified" };
  if (provider === "codex") {
    const meta = logRow(file, row => row?.type === "session_meta")?.payload;
    if (!meta || meta.id !== id || actualDirectory(meta.cwd) !== cwd || meta.source?.subagent) return { reason: "native_session_unverified" };
    const classification = classifyCodexExecutability({ ...meta, cwd, threadSource: meta.thread_source });
    if (classification.executionState !== "verified_resumable") return { reason: classification.historyOnlyReason };
  } else if (provider === "claude") {
    const conductor = /[\\/]\.?conductor[\\/]/i.test(cwd) || logRow(file,
      row => row?.conductorHosted === true || row?.entrypoint === "sdk-ts");
    if (conductor) return { reason: "conductor_hosted" };
    if (!logRow(file, row => row?.sessionId === id && !row.isSidechain && actualDirectory(row.cwd) === cwd)) {
      return { reason: "native_session_unverified" };
    }
  }
  return { file, stamp };
}

function sourceInventory(paseoHome) {
  const records = new Map();
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(file);
      if (!ent.isFile() || !ent.name.endsWith(".json") || isSecretFile(ent.name)) continue;
      const raw = fs.readFileSync(file, "utf8");
      const src = parse(raw);
      if (!IDENTIFIER.test(src.id ?? "") || ent.name !== src.id + ".json") continue;
      // A copied source record cannot establish current writer identity.
      records.set(src.id, records.has(src.id) ? null : { src, file, hash: digest(raw) });
    }
  }
  const agentDir = directory(paseoHome, "agents", true);
  if (agentDir) walk(agentDir);
  return records;
}

function increment(counts, reason) { counts[reason] = (counts[reason] ?? 0) + 1; }

function plan(options, overlay = new Map()) {
  const transferredAt = null; // Filled only after the reviewed plan is accepted.
  const { dataDir, paseoHome, codexHome, claudeHome, antigravityHome, binary, details } = options;
  const get = relative => overlay.has(relative) ? overlay.get(relative) : read(dataDir, relative);
  const docs = relative => parse(get(relative), {});
  const localId = docs("identity.json").nodeId ?? LEGACY_HOST;
  const local = new Set([LEGACY_HOST, localId]);
  const dirs = directory(directory(dataDir, "coding"), "chats");
  const metadatas = new Map();
  for (const ent of fs.readdirSync(dirs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory() || !isValidChatId(ent.name)) continue;
    const raw = get(chatPath(ent.name));
    const chat = parse(raw);
    if (chat?.chatId !== ent.name || !Array.isArray(chat.provenance)) stop("invalid_chat_metadata");
    metadatas.set(chat.chatId, { chat, raw });
  }
  const list = (value, code) => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) stop(code);
    return value;
  };
  const provenanceRaw = get(PROVENANCE);
  const provenanceDoc = parse(provenanceRaw, { version: 1, entries: {} });
  if (provenanceDoc.version !== 1 || !provenanceDoc.entries || typeof provenanceDoc.entries !== "object" || Array.isArray(provenanceDoc.entries)) stop("invalid_provenance_map");
  const entries = { ...provenanceDoc.entries };
  const workspaces = new Map(list(docs("coding/workspaces.json").workspaces, "invalid_workspaces").map(w => [w.workspaceId, w]));
  const leases = docs("coding/leases/writer-leases.json").leases ?? {};
  const pending = new Set(list(docs("coding/approvals/approvals.json").cards, "invalid_approvals")
    .filter(c => !TERMINAL_APPROVAL.has(c.status)).map(c => c.chatId));
  const fleet = docs("fleet/state.json");
  const normalizePaseoThread = key => key?.startsWith("paseo:")
    ? `paseo:${key.slice("paseo:".length).split(".").at(-1)}` : key;
  const ownerQueue = new Set(list(fleet.queuedOwnerMessages, "invalid_fleet_queue")
    .map(q => normalizePaseoThread(q.threadKey)));
  const fleetQuestions = new Set(list(fleet.questions, "invalid_fleet_questions")
    .filter(q => q.status === "open" || q.pendingDelivery)
    .flatMap(q => [q.threadKey, ...list(q.threadKeys ?? undefined, "invalid_fleet_questions")])
    .map(normalizePaseoThread));
  const threadKeys = chat => [
    `coding:${chat.chatId}`,
    ...chat.provenance.filter(ref => ref.sourceKind === "paseo" && ref.externalId)
      .map(ref => normalizePaseoThread(`paseo:${ref.externalId}`))
  ];
  const sourceRecords = sourceInventory(paseoHome);
  const locks = discoverCodexWriterLocksSync(codexHome);
  const peers = readLiveClaudePeers(claudeHome);
  const hostAllowlist = process.env.OPENAGI_DIRECT_RUNNER_NODES;
  const explicitDeny = hostAllowlist !== undefined && parseDirectRunnerAllowlist(hostAllowlist).size === 0;
  const allowed = hostAllowlist === undefined ? new Set(local) : parseDirectRunnerAllowlist(hostAllowlist);
  if (!explicitDeny) {
    for (const id of parseDirectRunnerAllowlist(list(docs("coding/direct-runner-allowlist.json").nodes, "invalid_allowlist"))) allowed.add(id);
  }

  // Index both the registry and actual metadata. The former wins at runtime,
  // but a second chat still claiming the same handle is an ambiguous writer.
  const claims = new Map();
  function claim(key, chatId) {
    if (!claims.has(key)) claims.set(key, new Set());
    claims.get(key).add(chatId);
  }
  const nativeKey = (kind, id) => provenanceKey(kind, LEGACY_HOST, id);
  for (const [key, chatId] of Object.entries(entries)) {
    const [kind, host, id] = key.split("|");
    const provider = normalizeDirectProvider(kind);
    const handle = cleanNativeHandle(id, provider);
    if (provider && local.has(host) && handle) claim(nativeKey(provider, handle), chatId);
    if (kind === "paseo" && local.has(host) && id) claim(provenanceKey("paseo", LEGACY_HOST, id.split(".").at(-1)), chatId);
  }
  for (const { chat } of metadatas.values()) {
    const b = chat.executionBinding ?? {};
    for (const ref of chat.provenance) {
      const provider = normalizeDirectProvider(ref.sourceKind);
      const handle = cleanNativeHandle(ref.externalId, provider);
      if (provider && local.has(ref.hostNodeId ?? chat.hostNodeId) && handle) claim(nativeKey(provider, handle), chat.chatId);
      if (ref.sourceKind === "paseo" && local.has(ref.hostNodeId ?? chat.hostNodeId) && ref.externalId) {
        claim(provenanceKey("paseo", LEGACY_HOST, ref.externalId.split(".").at(-1)), chat.chatId);
      }
    }
    if (!local.has(b.hostNodeId ?? chat.hostNodeId)) continue;
    const provider = normalizeDirectProvider(b.provider ?? chat.metadata?.provider ?? chat.provider);
    const handle = provider && extractNativeSessionId(chat, provider);
    if (provider && handle) claim(nativeKey(provider, handle), chat.chatId);
  }

  const report = {
    chats: { found: metadatas.size, eligible: 0, eligibleFromPaseo: 0, alreadyNative: 0, deferred: {} },
    schedules: { eligible: 0, alreadyPresent: 0, existingEnabled: 0, deferred: {}, mode: "disabled_inventory" },
    source: { records: sourceRecords.size, activeTurns: 0, withoutLocalChat: 0 },
    ...(details ? { candidates: [], deferred: [] } : {})
  };
  for (const [id, record] of sourceRecords) {
    if (!record) continue;
    if (["running", "busy", "initializing"].includes(record.src.lastStatus) && !record.src.archivedAt) report.source.activeTurns++;
    if (!claims.has(provenanceKey("paseo", LEGACY_HOST, id))) report.source.withoutLocalChat++;
  }
  const changes = [];
  const guards = [];
  const evidence = [];
  const targets = new Map();
  function verifiedSource(chat, originalRef) {
    const sourceId = chat.metadata?.paseoAgentId;
    const record = sourceRecords.get(sourceId);
    const links = chat.provenance.filter(p => p.sourceKind === "paseo");
    const ref = links.find(p => p.externalId === originalRef
      && (p.role === "primary_writer" || p.role === "transcript_backfill") && local.has(p.hostNodeId));
    if (!record || !ref || links.some(p => !local.has(p.hostNodeId) || p.externalId?.split(".").at(-1) !== sourceId)
      || typeof ref.sourcePath !== "string" || path.resolve(ref.sourcePath) !== record.file
      || entries[provenanceKey("paseo", ref.hostNodeId, ref.externalId)] !== chat.chatId
      || claims.get(provenanceKey("paseo", LEGACY_HOST, sourceId))?.size !== 1) return null;
    return record;
  }
  for (const { chat, raw } of metadatas.values()) {
    const id = chat.chatId;
    const b = chat.executionBinding ?? {};
    const host = b.hostNodeId ?? chat.hostNodeId ?? LEGACY_HOST;
    const sourceId = chat.metadata?.paseoAgentId;
    const isPaseo = b.runner === "paseo";
    const defer = reason => {
      increment(report.chats.deferred, reason);
      if (details) report.deferred.push({ id, reason });
    };

    if (chat.archivedAt) { defer("archived"); continue; }
    if (!local.has(host) || !local.has(chat.hostNodeId ?? host)) { defer("other_host"); continue; }
    if (chat.executionState === "direct_owned") {
      report.chats.alreadyNative++;
      if (b.transferredFrom === "paseo" && verifiedSource(chat, b.transferredExternalRef)) {
        targets.set(sourceId, { id, ref: b.transferredExternalRef });
      }
      continue;
    }
    if (!(isPaseo && chat.executionState === "linked_live") && chat.executionState !== "verified_resumable") {
      defer("not_resume_eligible"); continue;
    }
    if (chat.possibleDuplicateOf) { defer("possible_duplicate"); continue; }
    if (!DORMANT.has(chat.status)) { defer("chat_not_dormant"); continue; }
    const keys = threadKeys(chat);
    if (pending.has(id) || keys.some(key => fleetQuestions.has(key))) { defer("pending_approval"); continue; }
    if (chat.metadata?.requiresAttention || any(chat.metadata?.pendingProviderHandoff)) { defer("pending_attention_or_handoff"); continue; }
    if (leases[id] && !(Date.parse(leases[id].expiresAt) <= Date.now())) { defer("writer_lease_active"); continue; }
    if (!allowed.has(host) && !allowed.has("*")) { defer("direct_runner_disabled"); continue; }
    const queue = docs(`coding/queues/${id}.json`);
    if (queue.interruptBlocked || list(queue.items, "invalid_chat_queue").some(item => !TERMINAL_QUEUE.has(item.status))
      || keys.some(key => ownerQueue.has(key))) {
      defer("queued_work"); continue;
    }

    const workspace = workspaces.get(chat.workspaceId);
    if (workspace?.hostNodeId && !local.has(workspace.hostNodeId)) { defer("workspace_other_host"); continue; }
    let takeover;
    try {
      takeover = planTakeoverBinding({ chat, workspace, transferredAt, isDirectory: cwd => Boolean(actualDirectory(cwd)) });
    } catch (error) {
      if (!error.code) throw error;
      defer(error.code); continue;
    }
    const { patch, provenance, nativeSessionId: handle } = takeover;
    const { provider, cwd } = patch.executionBinding;
    if (!IDENTIFIER.test(handle)) { defer("invalid_native_handle"); continue; }

    if (isPaseo) {
      const record = verifiedSource(chat, b.externalRef);
      if (!record) { defer("paseo_identity_unverified"); continue; }
      const src = record.src;
      if (src.archivedAt || !DORMANT.has(src.lastStatus) || src.resumeOnStartup === true || src.background === true) {
        defer("paseo_not_dormant"); continue;
      }
      if (src.requiresAttention || any(src.pendingPermissions) || any(src.pendingProviderHandoff)) { defer("source_pending_attention_or_handoff"); continue; }
      const sourceProvider = normalizeDirectProvider(src.provider ?? src.persistence?.provider);
      const sourceHandle = cleanNativeHandle(src.persistence?.nativeHandle ?? src.persistence?.sessionId ?? src.runtimeInfo?.sessionId, sourceProvider);
      if (sourceProvider !== provider || sourceHandle !== handle || actualDirectory(src.cwd) !== actualDirectory(cwd)) {
        defer("paseo_writer_changed"); continue;
      }

    } else if (chat.provenance.some(p => p.sourceKind === "paseo") || normalizeDirectProvider(b.runner) !== provider) {
      defer("native_identity_unverified"); continue;
    }
    if (chat.provenance.some(ref => {
      const kind = normalizeDirectProvider(ref.sourceKind);
      return kind && (!local.has(ref.hostNodeId ?? host) || kind !== provider
        || cleanNativeHandle(ref.externalId, kind) !== handle);
    })) { defer("multiple_native_writers"); continue; }
    const existing = claims.get(nativeKey(provider, handle));
    if (existing && (existing.size !== 1 || !existing.has(id))) { defer("native_writer_conflict"); continue; }
    const native = verifyNativeSession({ provider, id: handle, cwd: actualDirectory(cwd), codexHome, claudeHome, antigravityHome, locks, peers, binary });
    if (native.reason) { defer(native.reason); continue; }

    const key = provenanceKey(provider, host, handle);
    const links = [...chat.provenance];
    const idx = links.findIndex(p => provenanceKey(p.sourceKind, p.hostNodeId, p.externalId) === key);
    if (idx < 0) links.push({ ...provenance, importedAt: transferredAt });
    // Preserve existing link roles, paths, timestamps, and authoritative aliases.
    entries[key] = id;
    changes.push({ path: chatPath(id), before: raw, after: json({ ...chat, ...patch, provenance: links }) });
    const eventsFile = child(dataDir, logPath(id));
    guards.push({ chatId: id, eventsStamp: statStamp(eventsFile), native });
    if (isPaseo) {
      report.chats.eligibleFromPaseo++;
      targets.set(sourceId, { id, ref: b.externalRef });
      evidence.push([id, sourceRecords.get(sourceId).hash]);
    }
    report.chats.eligible++;
    if (details) report.candidates.push(id);
  }

  const cronRaw = get(CRON);
  const cronDoc = parse(cronRaw, { version: 1, jobs: [] });
  if (cronDoc.version !== 1 || !Array.isArray(cronDoc.jobs)) stop("invalid_cron_jobs");
  const cronIds = new Map(cronDoc.jobs.map(job => [job.id, job]));
  if (cronIds.size !== cronDoc.jobs.length) stop("duplicate_destination_schedule");
  const cronAliases = new Map(cronDoc.jobs.filter(job => job.input?.paseoScheduleId)
    .map(job => [job.input.paseoScheduleId, job]));
  const scheduleDir = directory(paseoHome, "schedules", true);
  const copies = [];
  const schedules = new Map();
  if (scheduleDir) {
    for (const ent of fs.readdirSync(scheduleDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".json") || isSecretFile(ent.name)) continue;
      const raw = fs.readFileSync(path.join(scheduleDir, ent.name), "utf8");
      const record = parse(raw);
      const sourceId = String(record.id ?? path.basename(ent.name, ".json")).trim();
      schedules.set(sourceId, schedules.has(sourceId) ? null : { record, hash: digest(raw) });
    }
  }
  const imports = importPaseoSchedules({ paseoHome, cronJobsPath: child(dataDir, CRON), dryRun: true });
  const importedById = new Map(imports.jobs.map(job => [job.id, job]));
  report.schedules.found = schedules.size;
  for (const [id, saved] of [...schedules].sort(([a], [b]) => a.localeCompare(b))) {
    const jobId = `paseo-sched:${id}`;
    const defer = reason => increment(report.schedules.deferred, reason);
    const existing = cronIds.get(jobId) ?? cronAliases.get(id);
    if (existing) {
      report.schedules.alreadyPresent++;
      if (existing.enabled) report.schedules.existingEnabled++;
      continue;
    }
    if (!saved || !IDENTIFIER.test(id)) { defer("schedule_identity_unverified"); continue; }
    const { record, hash } = saved;
    const job = importedById.get(jobId);
    if (!job || job.input.sourceEnabled || (!["paused", "completed", "disabled"].includes(record.status)
      && record.enabled !== false && record.paused !== true)) { defer("schedule_not_dormant"); continue; }
    if (any(record.running) || (record.runs != null
      && (!Array.isArray(record.runs) || record.runs.some(run => !TERMINAL_SCHEDULE_RUN.has(run?.status))))) {
      defer("schedule_run_pending"); continue;
    }
    if (cronDoc.running) { defer("destination_cron_unsettled"); continue; }
    if (!lstat(path.dirname(child(dataDir, CRON)))) { defer("destination_cron_directory_missing"); continue; }
    if (record.target?.type && record.target.type !== "agent") { defer("schedule_not_agent_targeted"); continue; }
    const ref = job.input.paseoAgentId;
    const target = typeof ref === "string" && targets.get(ref.split(".").at(-1));
    if (!target || (ref !== target.ref && ref.includes(".")) || (!local.has(job.input.paseoServerId)
      && !target.ref.startsWith(job.input.paseoServerId + "."))) {
      defer("schedule_target_unverified"); continue;
    }
    // Unregistered task type + disabled + no next fire. Even a manual "Run"
    // cannot submit the imported prompt. Trigger ownership stays with Paseo.
    const safeDate = value => typeof value === "string" && Number.isFinite(Date.parse(value))
      ? new Date(value).toISOString() : null;
    copies.push({
      ...job, task: "paseo-schedule", enabled: false, nextRunAt: null, chatId: target.id,
      input: {
        ...job.input, chatId: target.id,
        sourceLastRunAt: safeDate(record.lastRunAt), sourceExpiresAt: safeDate(record.expiresAt),
        sourceRunCount: Array.isArray(record.runs) ? record.runs.length : null,
        sourceStatus: ["active", "paused", "completed", "disabled"].includes(record.status) ? record.status : null
      },
      createdAt: transferredAt
    });
    evidence.push([jobId, hash]);
    report.schedules.eligible++;
  }
  if (copies.length) changes.push({ path: CRON, before: cronRaw, after: json({ ...cronDoc, jobs: [...cronDoc.jobs, ...copies], updatedAt: transferredAt }) });
  if (changes.length && digest(entries) !== digest(provenanceDoc.entries)) {
    changes.push({ path: PROVENANCE, before: provenanceRaw, after: json({ ...provenanceDoc, entries, updatedAt: transferredAt }) });
  }
  const planId = digest([dataDir, paseoHome, changes, guards, evidence]);
  return { changes, guards, planId, report };
}

function syncDir(dir) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function durableReplace(file, bytes) {
  const dir = path.dirname(file);
  if (bytes === null) {
    fs.unlinkSync(file);
    syncDir(dir);
    return;
  }
  // The destination directories must already exist; the tool does not create
  // new registries or change directory permissions during rollback.
  const tmp = path.join(dir, `.native-cutover-${crypto.randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try { fs.writeFileSync(fd, bytes, "utf8"); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    syncDir(dir);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function withLock(dataDir, run) {
  const file = child(dataDir, LOCK);
  let fd;
  try { fd = fs.openSync(file, "wx", 0o600); }
  catch (error) { if (error.code === "EEXIST") stop("cutover_lock_held"); throw error; }
  try {
    fs.writeFileSync(fd, json({ pid: process.pid }));
    fs.fsyncSync(fd);
    return run();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(file);
  }
}

function loadJournal(options) {
  const { dataDir, paseoHome } = options;
  const file = child(dataDir, JOURNAL);
  const st = lstat(file);
  if (!st) return null;
  if ((process.platform !== "win32" && (st.mode & 0o077))
    || (process.getuid && st.uid !== process.getuid())) stop("journal_requires_owner_only");
  const saved = parse(read(dataDir, JOURNAL));
  if (saved.version !== 1 || saved.dataDir !== dataDir || saved.paseoHome !== paseoHome
    || !["applying", "applied", "rolling_back", "rolled_back"].includes(saved.phase)
    || !/^[0-9a-f]{64}$/.test(saved.planId ?? "") || !Array.isArray(saved.changes)
    || !Array.isArray(saved.guards) || typeof saved.transferredAt !== "string"
    || saved.recordsDigest !== digest([saved.changes, saved.guards])) stop("invalid_cutover_journal");
  const paths = new Set();
  for (const { path: relative, before, after } of saved.changes) {
    const id = relative?.split("/")[2];
    if (!(relative === CRON || relative === PROVENANCE || (isValidChatId(id) && relative === chatPath(id)))
      || paths.has(relative) || (before !== null && typeof before !== "string") || typeof after !== "string"
      || before === after) stop("invalid_cutover_journal");
    paths.add(relative);
  }
  for (const guard of saved.guards) {
    if (!isValidChatId(guard.chatId) || !paths.has(chatPath(guard.chatId))
      || typeof guard.native?.file !== "string" || !path.isAbsolute(guard.native.file)) stop("invalid_cutover_journal");
  }
  return saved;
}

function validateFiles(dataDir, changes) {
  for (const change of changes) {
    const raw = read(dataDir, change.path);
    if (raw !== change.before && raw !== change.after) stop("destination_changed_since_journal");
    if (!lstat(path.dirname(child(dataDir, change.path)))?.isDirectory()) stop("destination_directory_missing");
  }
}

function writeChanges(dataDir, changes, rollback = false) {
  for (const change of rollback ? [...changes].reverse() : changes) {
    const target = rollback ? change.before : change.after;
    const expected = rollback ? change.after : change.before;
    const raw = read(dataDir, change.path);
    if (raw === target) continue;
    if (raw !== expected) stop("destination_changed_since_journal");
    durableReplace(child(dataDir, change.path), target);
  }
}

function assertUntouchedHistory({ dataDir }, guards) {
  for (const { chatId, eventsStamp, native } of guards) {
    if (digest(statStamp(child(dataDir, logPath(chatId)))) !== digest(eventsStamp)
      || digest(statStamp(native.file)) !== digest(native.stamp)) stop("session_used_since_cutover");
  }
}

function materialize(changes, at) {
  return changes.map(change => {
    const doc = JSON.parse(change.after);
    if (change.path === CRON) {
      const oldIds = new Set(parse(change.before, { jobs: [] }).jobs.map(job => job.id));
      for (const job of doc.jobs) if (!oldIds.has(job.id)) job.createdAt = at;
      doc.updatedAt = at;
    } else if (change.path === PROVENANCE) {
      doc.updatedAt = at;
    } else {
      doc.executionBinding.transferredAt = at;
      const previousLinks = JSON.parse(change.before).provenance.length;
      for (const link of doc.provenance.slice(previousLinks)) link.importedAt = at;
    }
    return { ...change, after: json(doc) };
  });
}

function publicReport(options, result, mode, phase) {
  const { candidates, deferred, ...report } = result.report;
  const verification = { before: 0, after: 0, changed: 0 };
  for (const change of result.changes) {
    const raw = read(options.dataDir, change.path);
    verification[raw === change.before ? "before" : raw === change.after ? "after" : "changed"]++;
  }
  return {
    ok: true, mode, phase, planId: result.planId, ...report, filesInPlan: result.changes.length, verification,
    ...(phase === "applied" || phase === "rolled_back" ? {
      verified: verification[phase === "applied" ? "after" : "before"] === result.changes.length
    } : {}),
    ...(options.details && candidates ? { candidates, deferred } : {})
  };
}

export function runNativeCutover({
  mode = "preflight", dataDir, paseoHome,
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
  antigravityHome = process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), ".gemini", "antigravity-cli"),
  writersStopped = false, planId, details = false, binary = isBinaryOnPath
} = {}) {
  if (!["preflight", "dry-run", "apply", "rollback"].includes(mode)) stop("unknown_mode");
  if (!dataDir || !paseoHome) stop("explicit_state_roots_required");
  if (mode === "apply" || mode === "rollback") {
    if (!writersStopped) stop("stop_writers_and_scheduler_first");
    if (!/^[0-9a-f]{64}$/.test(planId ?? "")) stop("reviewed_plan_id_required");
  }
  dataDir = fs.realpathSync(dataDir);
  paseoHome = fs.realpathSync(paseoHome);
  if (treesOverlap(dataDir, paseoHome)) stop("source_and_destination_overlap");
  const options = { dataDir, paseoHome, codexHome, claudeHome, antigravityHome, binary, details };

  if (mode === "preflight" || mode === "dry-run") {
    const saved = loadJournal(options);
    if (saved && saved.phase !== "rolled_back") {
      return publicReport(options, saved, mode, saved.phase);
    }
    return publicReport(options, plan(options), mode, "ready_for_review");
  }
  return withLock(dataDir, () => {
    let saved = loadJournal(options);
    const storeJournal = () => durableReplace(child(dataDir, JOURNAL), json(saved));
    if (mode === "rollback") {
      if (!saved || saved.planId !== planId) stop("journal_for_plan_missing");
      if (saved.phase === "rolled_back") return publicReport(options, saved, mode, saved.phase);
      validateFiles(dataDir, saved.changes);
      assertUntouchedHistory(options, saved.guards);
      saved.phase = "rolling_back";
      storeJournal();
      writeChanges(dataDir, saved.changes, true);
      saved.phase = "rolled_back";
      storeJournal();
      return publicReport(options, saved, mode, saved.phase);
    }
    if (saved?.phase === "rolling_back") stop("finish_rollback_first");
    if (saved?.phase === "applied") {
      if (saved.planId !== planId) stop("another_cutover_journal_exists");
      return publicReport(options, saved, mode, saved.phase);
    }
    const prior = saved?.phase === "applying" ? saved : null;
    if (prior) {
      if (prior.planId !== planId) stop("another_cutover_journal_exists");
      validateFiles(dataDir, prior.changes);
    }
    const overlay = new Map(prior?.changes.map(change => [change.path, change.before]));
    const review = plan(options, overlay);
    if (review.planId !== planId) stop("plan_changed_run_preflight_again");
    if (review.changes.length === 0) return publicReport(options, review, mode, "nothing_to_apply");
    if (!prior) {
      const transferredAt = new Date().toISOString();
      const changes = materialize(review.changes, transferredAt);
      saved = {
        version: 1, dataDir, paseoHome, phase: "applying", transferredAt, ...review, changes,
        recordsDigest: digest([changes, review.guards])
      };
      validateFiles(dataDir, saved.changes);
      storeJournal();
    }
    writeChanges(dataDir, saved.changes);
    saved.phase = "applied";
    storeJournal();
    return publicReport(options, saved, mode, saved.phase);
  });
}
