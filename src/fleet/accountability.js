import fs from "node:fs";
import { isInternalCheckpoint } from "./decision-context.js";
import { OwnerDirectiveIndex } from "./owner-directives.js";
import { observedWorkSession, workCheckDue } from "./work-check.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { safeFilename, writeJsonAtomic } from "../file-utils.js";
import { getBriefScheduleConfig, isValidDailyAt } from "./brief.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DIR = "fleet-watchdog";
const SAMPLE_MS = 30_000;
const REPORT_TTL_MS = 5 * MIN;
const BRIEF_GRACE_MS = 20 * MIN;
const INPUT_LIMIT = 40 * 1024 * 1024;
const SAMPLE_LIMIT = 12;
const iso = (ms) => new Date(ms).toISOString();
const ms = (value) => typeof value === "string" ? Date.parse(value) : NaN;
const timestamp = (value) => Number.isFinite(ms(value)) ? iso(ms(value)) : null;
const validRecord = (value) => value && typeof value === "object" && !Array.isArray(value);
const list = (value) => Array.isArray(value) ? value : [];
const id = (value) => typeof value === "string" && /^[a-zA-Z0-9:_.-]{1,160}$/.test(value) ? value : null;
const olderThan = (at, now, window) => now - ms(at) >= window;

export function accountabilityPath(dataDir, ...parts) {
  return path.join(dataDir, DIR, ...parts);
}

// The usual runtime reader can quarantine corrupt files. The watchdog must
// leave its inputs intact, including corrupt or missing production evidence.
export function inspectJson(file, validate = validRecord, maxBytes = INPUT_LIMIT) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return { state: "unreadable", value: null };
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const n = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!n) return { state: "unreadable", value: null };
      offset += n;
    }
    const value = JSON.parse(buffer.toString("utf8"));
    return validate(value) ? { state: "read", value } : { state: "invalid", value: null };
  } catch (error) {
    return { state: error.code === "ENOENT" ? "missing" : error instanceof SyntaxError ? "invalid" : "unreadable", value: null };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readAccountabilityReport(dataDir, now = Date.now()) {
  if (!dataDir) return { status: "no_report", report: null };
  const { state, value } = inspectJson(accountabilityPath(dataDir, "latest.json"),
    (record) => record?.version === 1 && Number.isFinite(ms(record.observedAt)), 512 * 1024);
  if (state !== "read") return { status: state === "missing" ? "no_report" : "report_unreadable", report: null };
  return {
    status: olderThan(value.observedAt, now, REPORT_TTL_MS) || ms(value.observedAt) > now + MIN ? "report_stale" : value.status,
    report: value
  };
}

// The daemon supplies only progress evidence. The separately scheduled
// watchdog reads it even while this process or an individual scan is stuck.
export function startSupervisorPulse(supervisor, dataDir, { now = Date.now } = {}) {
  if (!dataDir || !supervisor?.config?.enabled || typeof supervisor.tick !== "function") return () => {};
  let active = null;
  let runningSince = null;
  const startedAt = iso(now());
  const file = accountabilityPath(dataDir, "supervisor.json");
  const pulse = (stopped = false) => {
    const observedAt = iso(now());
    const running = stopped ? null : supervisor.running ?? null;
    if (running !== active) {
      active = running;
      runningSince = running ? observedAt : null;
    }
    try {
      writeJsonAtomic(file, {
        version: 1, startedAt, observedAt, runningSince, stopped,
        scanIntervalMs: supervisor.scanIntervalMs,
        scanFailed: Boolean(supervisor.lastError),
        lastTickAt: timestamp(supervisor.lastTickAt)
      });
    } catch { /* a missing/stale pulse is surfaced by the independent check */ }
  };
  pulse();
  const timer = setInterval(pulse, SAMPLE_MS);
  timer.unref();
  return () => { clearInterval(timer); pulse(true); };
}

function sample(items) {
  return { count: items.length, sample: items.slice(0, SAMPLE_LIMIT) };
}

function scanCheck(fleet, pulse, now) {
  const p = pulse.value;
  const intervalMs = Number.isFinite(p?.scanIntervalMs) && p.scanIntervalMs > 0 ? p.scanIntervalMs : 5 * MIN;
  const staleMs = Math.max(5 * MIN, 3 * intervalMs);
  const snapshot = fleet.value?.snapshot;
  const at = timestamp(snapshot?.at);
  const valid = at && ms(at) <= now + MIN && Array.isArray(snapshot.threads) && validRecord(snapshot.counts);
  const sourceErrors = valid ? Object.keys(snapshot.sourceErrors ?? {}).map(id).filter(Boolean) : [];
  const warmingUp = p && !p.stopped && !olderThan(p.observedAt, now, 2 * MIN) && !olderThan(p.startedAt, now, staleMs);
  const snapshotStatus = (fleet.state === "missing" || fleet.state === "read" && !snapshot)
    ? "missing" : !valid ? "invalid" : olderThan(at, now, staleMs) ? "stale" : sourceErrors.length ? "degraded" : "fresh";
  const currentPulse = p && !olderThan(p.observedAt, now, 2 * MIN) && ms(p.observedAt) <= now + MIN;
  const supervisorStatus = p?.stopped ? "stopped"
    : currentPulse && p.runningSince && olderThan(p.runningSince, now, staleMs) ? "scan_stalled"
      : !currentPulse ? (p ? "pulse_stale" : "pulse_unavailable")
        : p.scanFailed ? "scan_failed"
          : Number.isFinite(ms(p.lastTickAt)) && (!valid || ms(p.lastTickAt) > ms(at)) ? "snapshot_not_persisted"
            : warmingUp && ["missing", "stale"].includes(snapshotStatus) ? "starting"
              : ["missing", "stale", "invalid"].includes(snapshotStatus) ? "scan_overdue" : "running";
  return {
    snapshot: { status: snapshotStatus, at, sourceErrorCount: sourceErrors.length, failedSources: sourceErrors.slice(0, SAMPLE_LIMIT) },
    supervisor: { status: supervisorStatus, pulseAt: timestamp(p?.observedAt), runningSince: timestamp(p?.runningSince), staleAfterMs: staleMs },
    recoverable: !warmingUp && ["missing", "stale"].includes(snapshotStatus) && ["missing", "read"].includes(fleet.state)
  };
}

function followUpCheck(fleet, activeWork, now, graceMs) {
  const snap = fleet?.snapshot;
  const rows = new Map(list(snap?.threads).map((row) => [row?.key, row]));
  // These remain open and are reconsidered by normal scans. Track stalled
  // recovery independently, without re-sending or synthesizing an answer.
  const internalCheckpoints = list(fleet?.questions)
    .filter(q => q?.status === "open" && !q.suppressed && isInternalCheckpoint(q)
      && olderThan(q.createdAt, now, 2 * HOUR))
    .map(q => ({ id: id(q.id), threadKey: id(q.threadKey), createdAt: timestamp(q.createdAt) }));
  // A periodic nextCheckAt is independent of a manually scheduled recheck.
  const overdueWorkChecks = list(activeWork?.items)
    .filter(item => workCheckDue(item, now - graceMs))
    .map(item => ({ id: id(item.id), dueAt: timestamp(item.nextCheckAt), lastEvaluatedAt: timestamp(item.lastEvaluatedAt) }))
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
  // A fresh inventory scan can still describe a long-silent running turn.
  // This is an investigation signal, never permission to retry that turn.
  const quietRunningWork = [];
  for (const item of list(activeWork?.items)) {
    if (item?.state !== "active" || item.archivedAt || item.outcomeVerified) continue;
    const key = item.owner?.threadKey;
    const thread = rows.get(key);
    if (thread?.agentStatus !== "running" || !observedWorkSession(snap, key)) continue;
    const lastActivity = Math.max(...[thread.lastActivityAt, thread.lastAgentAt, item.createdAt,
      item.lastMeaningfulProgressAt, item.lastMeaningfulProgress?.at].map(ms).filter(Number.isFinite));
    const staleAfter = item.cadence?.staleAfterHours;
    if (Number.isFinite(lastActivity) && Number.isFinite(staleAfter) && staleAfter > 0
      && ms(snap.at) - lastActivity >= staleAfter * HOUR) {
      quietRunningWork.push({ id: id(item.id), lastActivityAt: iso(lastActivity) });
    }
  }
  const due = list(activeWork?.rechecks)
    .filter((row) => row?.status === "pending" && olderThan(row.dueAt, now, graceMs))
    .map((row) => ({ id: id(row.id), dueAt: timestamp(row.dueAt) }));
  const recentFailures = list(activeWork?.rechecks)
    .filter((row) => row?.status === "failed" && now - ms(row.completedAt) <= 24 * HOUR)
    .map((row) => ({ id: id(row.id), completedAt: timestamp(row.completedAt) }));
  const overdue = [];
  const unobserved = [];
  const unverifiedNotices = [];
  const cadence = fleet?.preferences?.cadence;
  for (const watch of list(fleet?.followThroughWatches)) {
    if (!id(watch?.threadKey)) continue;
    if (watch.status === "resolved" && ["error", "blocked", "unverified"].includes(watch.outcome)
      && now - ms(watch.resolvedAt) <= 24 * HOUR && ms(watch.resolvedAt) <= now
      && cadence !== "off" && (cadence !== "quiet_until_ready" || watch.outcome === "error")) {
      const hash = createHash("sha256").update(String(watch.detail ?? "")).digest("hex").slice(0, 16);
      const notice = fleet.supervisorChatNotices?.[`ftw:${watch.threadKey}:${hash}`.slice(0, 120)];
      // A missing exact receipt can also mean its text was truncated or
      // the notice journal rotated. Surface uncertainty and never send again.
      if (!(ms(notice?.at) >= ms(watch.sentAt)) || typeof notice?.summary !== "string" || /^suppressed/i.test(notice.summary)) {
        unverifiedNotices.push({ id: id(watch.id), threadKey: id(watch.threadKey), resolvedAt: timestamp(watch.resolvedAt) });
      }
    }
    if (watch.status !== "watching" || !olderThan(watch.sentAt, now, graceMs)) continue;
    const row = rows.get(watch.threadKey);
    const source = watch.threadKey.split(":")[0];
    const covered = ms(snap?.at) >= ms(watch.sentAt) + 90_000 && !snap?.sourceErrors?.[source]
      && !list(snap?.unknownPrefixes).some((prefix) => typeof prefix === "string" && watch.threadKey?.startsWith(prefix));
    const observed = { id: id(watch.id), threadKey: id(watch.threadKey), sentAt: timestamp(watch.sentAt) };
    if (!row || !covered) {
      if (olderThan(watch.sentAt, now, 6 * HOUR)) unobserved.push(observed);
      continue;
    }
    if (row.agentStatus === "running" || row.state === "running") continue;
    if (row.prompt && !row.error && !olderThan(watch.sentAt, now, 2 * HOUR)) continue;
    const replied = ms(row.lastAgentAt) > Math.max(ms(watch.sentAt), ms(watch.baselineAgentAt) || 0);
    if (row.error || replied || ["idle", "error", "waiting", "stalled", "aborted"].includes(row.agentStatus)) overdue.push(observed);
  }
  return { stalledInternalChecks: sample(internalCheckpoints), overdueWorkChecks: sample(overdueWorkChecks),
    quietRunningWork: sample(quietRunningWork), overdueRechecks: sample(due), failedRechecks: sample(recentFailures), unsettledWatches: sample(overdue),
    unobservedWatches: sample(unobserved), unverifiedFollowUpNotices: sample(unverifiedNotices) };
}

// A successful scan can describe lost supervision. Counts only: a stopped
// session may be a predecessor or already shipped, never a retry instruction.
function recoveryCoverage(fleet, work, requests, goals, directives, now) {
  const snap = fleet?.snapshot;
  const index = new OwnerDirectiveIndex(directives);
  const tracked = new Set(list(fleet?.followThroughWatches)
    .filter(row => row?.status === "watching").map(row => row.threadKey));
  const excluded = new Set();
  for (const item of list(work?.items)) {
    const key = item?.owner?.threadKey;
    if (!key) continue;
    if (["paused", "snoozed"].includes(item.state)) excluded.add(key);
    if (!item.archivedAt && !item.outcomeVerified && ["active", "blocked"].includes(item.state)
      && Number.isFinite(ms(item.nextCheckAt))) tracked.add(key);
  }
  const coverage = {
    mode: ["observe", "propose", "auto"].includes(snap?.mode) ? snap.mode : "unknown",
    stopped: 0, infrastructure: 0, withoutFollowUp: 0, mergedWithoutFollowUp: 0,
    projectsWithGoals: list(fleet?.organization?.projects).filter(p => typeof p?.goal === "string" && p.goal.trim()).length,
    capturedRequests: Object.keys(requests?.captured ?? {}).length
  };
  for (const row of list(snap?.threads)) {
    const key = row?.key;
    if (!["stopped", "infra-blocked"].includes(row?.state) || !observedWorkSession(snap, key)
      || row.archived || row.excluded || row.muted || row.watchOnly || row.watch?.group === "quiet"
      || excluded.has(key) || ms(fleet.muted?.[key]) > now || goals?.contracts?.[key]?.ownerStoppedContinuation
      || index.matching(row, { organization: fleet.organization }).length) continue;
    if (row.state === "stopped") coverage.stopped++;
    else coverage.infrastructure++;
    if (!tracked.has(key)) {
      coverage.withoutFollowUp++;
      if (row.pr?.state === "MERGED") coverage.mergedWithoutFollowUp++;
    }
  }
  return coverage;
}

function queueCheck(fleet, handoffs, tasks, now) {
  const projectMismatches = list(fleet?.queuedOwnerMessages)
    .filter(row => row?.projectReviewRequired === true)
    .map(row => ({ id: id(row.id), threadKey: id(row.threadKey), createdAt: timestamp(row.createdAt) }));
  const oldMessages = list(fleet?.queuedOwnerMessages)
    .filter((row) => olderThan(row?.createdAt, now, 30 * MIN))
    .map((row) => ({ id: id(row.id), createdAt: timestamp(row.createdAt), lastAttemptAt: timestamp(row.lastAttemptAt) }));
  const ambiguous = list(handoffs?.entries).filter((row) => row?.status === "unconfirmed")
    .map((row) => ({ id: id(row.key), updatedAt: timestamp(row.updatedAt) }));
  const stalledHandoffs = list(handoffs?.entries)
    .filter((row) => ["waiting", "queued"].includes(row?.status)
      && (olderThan(row?.createdAt, now, 24 * HOUR) || row.status === "waiting" && olderThan(row.nextTryAt, now, 30 * MIN)))
    .map((row) => ({ id: id(row.key), createdAt: timestamp(row.createdAt), nextTryAt: timestamp(row.nextTryAt) }));
  const agentWork = list(tasks?.tasks).filter(row => row?.queue === "agent" && row.status === "in_progress");
  const expiredLeases = agentWork
    .filter(row => olderThan(row.sourceMeta?.agentLease?.expiresAt, now, 30 * MIN))
    .map((row) => ({ id: id(row.id), leaseExpiresAt: timestamp(row.sourceMeta?.agentLease?.expiresAt) }));
  const missingLeases = agentWork
    .filter(row => !Number.isFinite(ms(row.sourceMeta?.agentLease?.expiresAt)) && olderThan(row.updatedAt, now, 7 * 24 * HOUR))
    .map(row => ({ id: id(row.id), updatedAt: timestamp(row.updatedAt) }));
  const undeliveredReplies = list(fleet?.undeliveredOwnerReplies).map((row) => ({ id: id(row?.questionId) }));
  return {
    projectMismatches: sample(projectMismatches), oldOwnerMessages: sample(oldMessages), stalledHandoffs: sample(stalledHandoffs),
    unconfirmedHandoffs: sample(ambiguous), undeliveredReplies: sample(undeliveredReplies),
    expiredAgentLeases: sample(expiredLeases), staleUnleasedTasks: sample(missingLeases)
  };
}

// The scheduler uses host-local calendar time (including DST and days of week).
function dateKey(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

function briefCheck(cron, outreach, date, now) {
  if (cron.state !== "read") return { date: dateKey(date), status: cron.state === "missing" ? "not_configured" : "unknown", slots: [] };
  const jobs = cron.value.jobs;
  const schedule = getBriefScheduleConfig({ listJobs: () => jobs });
  const outreachById = new Map(list(outreach.value?.items).map((row) => [row?.id, row]));
  const slots = schedule.slots.map((slot) => {
    const job = jobs.find((row) => row?.id === slot.jobId);
    const base = { slot: slot.id, jobId: id(slot.jobId), dueAt: null, status: "disabled" };
    if (!slot.enabled) return base;
    if (!isValidDailyAt(job?.dailyAt) || job.intervalMs) return { ...base, status: "schedule_unknown" };
    if (Array.isArray(job.days) && job.days.length && !job.days.includes(date.getDay())) return base;
    const [hours, minutes] = job.dailyAt.trim().split(":").map(Number);
    const due = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hours, minutes).getTime();
    base.dueAt = iso(due);
    if (ms(job.createdAt) > due) return { ...base, status: "not_scheduled" };
    const receipt = list(job.accountabilityRuns).findLast((row) => ms(row?.scheduledAt) === due);
    if (receipt) {
      const run = { ...base, startedAt: timestamp(receipt.startedAt), finishedAt: timestamp(receipt.finishedAt), runId: id(receipt.runId) };
      if (receipt.status !== "ok") return { ...run, status: "run_failed" };
      if (!run.runId || !run.startedAt || !run.finishedAt || ms(run.finishedAt) < ms(run.startedAt)) return { ...run, status: "delivery_unverified" };
      const delivered = ms(receipt.finishedAt) >= due + BRIEF_GRACE_MS ? "delivered_late" : "delivered";
      if (receipt.transportConfirmed === true) return { ...run, status: delivered, surface: "transport" };
      if (receipt.pendingBriefId) return { ...run, status: "delivery_unverified" };
      const item = outreachById.get(receipt.outreachId);
      const saved = item?.type === "scheduled-run" && item.sourceRef?.kind === "cron" && item.sourceRef.id === job.id
        && typeof item.summary === "string" && item.summary.trim() && item.status !== "error" && ms(item.createdAt) >= ms(receipt.startedAt);
      return saved ? { ...run, status: delivered, surface: "portal_outreach" } : { ...run, status: "delivery_unverified" };
    }
    if (now < due + BRIEF_GRACE_MS) return { ...base, status: now < due ? "upcoming" : "pending" };
    if (ms(job.nextRunAt) === due) {
      return { ...base, status: cron.value.running?.runningJobId === job.id ? "run_overdue" : "run_missed" };
    }
    return { ...base, status: "run_unverified" };
  });
  return { date: dateKey(date), status: schedule.enabled ? "configured" : "not_configured", slots };
}

const GOOD_BRIEF = new Set(["disabled", "not_scheduled", "upcoming", "pending", "delivered"]);

export function collectAccountability(dataDir, { scope = "all", now = Date.now() } = {}) {
  const fleetSide = scope !== "hub";
  const hubSide = scope !== "fleet";
  const read = (parts, validate) => inspectJson(path.join(dataDir, ...parts), validate);
  const withArray = (key) => (value) => validRecord(value) && Array.isArray(value[key]);
  const fleet = fleetSide ? read(["fleet", "state.json"], (v) => v?.version === 1) : {};
  const pulse = fleetSide ? inspectJson(accountabilityPath(dataDir, "supervisor.json"), (v) =>
    v?.version === 1 && Number.isFinite(ms(v.observedAt)) && Number.isFinite(ms(v.startedAt)), 4096) : {};
  const handoffs = fleetSide ? read(["fleet", "handoffs.json"], withArray("entries")) : {};
  const activeWork = fleetSide ? read(["fleet", "active-work.json"], withArray("rechecks")) : {};
  const requests = read(["fleet", "requests-ledger.json"], v => validRecord(v?.captured));
  const goals = fleetSide ? read(["fleet", "goal-contracts.json"], v => validRecord(v?.contracts)) : {};
  const directives = fleetSide ? read(["fleet", "owner-directives.json"], withArray("rows")) : {};
  const coverage = fleetSide ? recoveryCoverage(fleet.value, activeWork.value, requests.value, goals.value, directives.value, now) : null;
  const tasks = hubSide ? read(["tasks", "snapshot.json"], withArray("tasks")) : {};
  const cron = hubSide ? read(["cron", "jobs.json"], withArray("jobs")) : {};
  const outreach = hubSide && list(cron.value?.jobs).some((job) => list(job?.accountabilityRuns).some((r) => r?.outreachId))
    ? read(["outreach", "snapshot.json"], withArray("items")) : {};
  const scan = fleetSide ? scanCheck(fleet, pulse, now) : null;
  const followUps = fleetSide ? followUpCheck(fleet.value, activeWork.value, now, Math.max(10 * MIN, scan.supervisor.staleAfterMs)) : null;
  const queues = queueCheck(fleet.value, handoffs.value, tasks.value, now);
  // The hub can hold the only copy of an owner's request. A healthy
  // worker scan does not establish that a handoff or a check exists.
  queues.unassignedRequests = sample(Object.values(requests.value?.captured ?? {})
    .filter(row => row?.stage === "moving_forward" && !row.ownerDirective
      && !(row.matchQuality === "receipt" && row.threadKey) && !row.deliveryThreads?.length
      && !Number.isFinite(ms(row.nextCheckAt)) && !row.questionId
      && olderThan(row.scopeUpdatedAt ?? row.createdAt, now, 30 * MIN))
    .map(row => ({ id: id(row.id), createdAt: timestamp(row.createdAt) })));
  const today = new Date(now);
  const dailyDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const briefs = hubSide ? briefCheck(cron, outreach, today, now) : null;
  const evidenceProblems = Object.entries({ fleet, pulse, handoffs, activeWork, requests, goals, directives, tasks, cron, outreach })
    .filter(([, r]) => ["invalid", "unreadable"].includes(r.state)).map(([name, r]) => ({ name, status: r.state }));
  if (tasks.state === "missing" && fs.existsSync(path.join(dataDir, "tasks", "agent.jsonl"))) evidenceProblems.push({ name: "tasks", status: "snapshot_missing" });
  const findings = [
    ...(coverage?.withoutFollowUp ? ["interruptedWithoutFollowUp"] : []),
    ...(coverage?.withoutFollowUp && !coverage.projectsWithGoals ? ["noProjectGoalsObserved"] : []),
    ...(hubSide && coverage?.withoutFollowUp && !coverage.capturedRequests ? ["noOwnerRequestsObserved"] : []),
    ...(scan && !["fresh"].includes(scan.snapshot.status) && scan.supervisor.status !== "starting" ? [`snapshot:${scan.snapshot.status}`] : []),
    ...(scan && !["running", "starting"].includes(scan.supervisor.status) ? [`supervisor:${scan.supervisor.status}`] : []),
    ...Object.entries({ ...followUps, ...queues }).filter(([, v]) => v.count).map(([name]) => name),
    ...evidenceProblems.map(({ name }) => `evidence:${name}`),
    ...(briefs?.slots ?? []).filter(({ status }) => !GOOD_BRIEF.has(status)).map(({ slot, status }) => `brief:${slot}:${status}`)
  ];
  return {
    report: { version: 1, observedAt: iso(now), day: dateKey(today), scope, status: findings.length ? "attention" : "healthy",
      scan: scan ? { snapshot: scan.snapshot, supervisor: scan.supervisor } : null, coverage, followUps, queues, briefs, evidenceProblems, findings },
    recovery: scan?.recoverable
      ? { snapshotAt: scan.snapshot.at, watchKeys: list(fleet.value?.followThroughWatches).filter((row) => row?.status === "watching").map((row) => id(row.threadKey)).filter(Boolean) }
      : null,
    daily: {
      day: dateKey(dailyDate),
      ready: today.getHours() > 0 || today.getMinutes() >= 30,
      briefs: hubSide ? briefCheck(cron, outreach, dailyDate, now) : null
    }
  };
}

// Exact-key metadata only. Never instantiate CodingStore (its constructor
// reconciles logs and writes indexes) and never touch transcript bodies.
export function recoverNativeObservations(dataDir, watchKeys) {
  const target = path.join(dataDir, "coding", "chats");
  const candidates = new Set(watchKeys.filter((key) => /^coding:chat_[a-zA-Z0-9_-]+$/.test(key)).map((key) => key.slice(7)).slice(0, 20));
  try {
    const dir = fs.opendirSync(target);
    try {
      for (let seen = 0; seen < 50;) {
        const entry = dir.readSync();
        if (!entry) break;
        seen += 1;
        if (entry.isDirectory() && /^chat_[a-zA-Z0-9_-]{1,120}$/.test(entry.name)) candidates.add(entry.name);
      }
    } finally { dir.closeSync(); }
  } catch (error) {
    if (error.code !== "ENOENT") return { status: "unreadable", observed: 0, watchEvidence: [] };
  }
  const matches = new Set(watchKeys);
  const watchEvidence = [];
  let observed = 0;
  let unreadable = 0;
  for (const chat of candidates) {
    const record = inspectJson(path.join(target, safeFilename(chat), "meta.json"), (v) => v?.chatId === chat, 256 * 1024);
    if (record.state !== "read") { unreadable += 1; continue; }
    observed += 1;
    const key = `coding:${chat}`;
    if (matches.has(key)) watchEvidence.push({ threadKey: key, activityAt: timestamp(record.value.updatedAt) });
  }
  return { status: observed ? (unreadable ? "partial" : "observed") : unreadable ? "unreadable" : "no_observations", observed, watchEvidence: watchEvidence.slice(0, SAMPLE_LIMIT) };
}
