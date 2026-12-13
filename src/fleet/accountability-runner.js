import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { writeJsonAtomic } from "../file-utils.js";
import { accountabilityPath, collectAccountability, inspectJson, recoverNativeObservations } from "./accountability.js";

const MIN = 60_000;
const MAX_ATTEMPTS = 2;
const RECOVERY_COOLDOWN_MS = 30 * MIN;
const parseTime = (value) => Date.parse(value ?? "");
const date = (now) => new Date(now).toISOString();

// Run a small, independent source refresh. No Supervisor instance, provider,
// executor, history resume, remote peer connections, or chat write methods.
async function recoverPaseoObservations(watchKeys) {
  if (!/^(1|true|on|yes)$/i.test(process.env.OPENAGI_FLEET_PASEO ?? "")) return null;
  const [{ resolveFleetConfig, threadKey }, { withPaseo }] = await Promise.all([
    import("./contracts.js"), import("./sources/paseo.js")
  ]);
  const { paseo } = resolveFleetConfig();
  let url;
  try { url = new URL(paseo.url); } catch { return { status: "unavailable" }; }
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return { status: "loopback_required" };
  try {
    return await withPaseo({ paseo: { ...paseo, timeoutMs: 7_000, connectTimeoutMs: 3_000 } }, async (client, signal) => {
      const { self } = await client.hosts.list();
      signal.throwIfAborted();
      if (typeof self?.serverId !== "string") return { status: "unavailable" };
      const result = await client.agents.list({
        filter: { includeArchived: false, includeBackground: true },
        sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 50 }
      });
      if (!Array.isArray(result?.entries)) return { status: "unavailable" };
      const expected = new Set(watchKeys);
      const agents = result.entries.slice(0, 50).map((row) => row?.agent).filter((a) => typeof a?.id === "string");
      const watchEvidence = agents.flatMap((agent) => {
        const key = threadKey("paseo", `${self.serverId}.${agent.id}`);
        if (!expected.has(key)) return [];
        const at = parseTime(agent.updatedAt);
        return [{ threadKey: key, activityAt: Number.isFinite(at) ? date(at) : null, running: Boolean(agent.activeTurn) || agent.status === "running" }];
      }).slice(0, 12);
      return { status: result.pageInfo?.hasMore || result.entries.length > 50 ? "partial" : "observed", observed: agents.length, watchEvidence };
    });
  } catch {
    return { status: "unavailable" };
  }
}

async function recoverMissedScan(dataDir, initial, scope, now, readPaseo) {
  const incident = createHash("sha256").update(initial.snapshotAt ?? "no-snapshot").digest("hex").slice(0, 24);
  const dir = accountabilityPath(dataDir, "recovery", incident);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let prior = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const claim = path.join(dir, `attempt-${attempt}.claim`);
    const receipt = path.join(dir, `attempt-${attempt}.json`);
    let fd;
    try { fd = fs.openSync(claim, "wx", 0o600); } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const saved = inspectJson(receipt).value;
      const started = inspectJson(claim).value?.startedAt;
      prior = saved ?? { attempt, startedAt: started ?? null, status: "attempt_unverified" };
      if (saved?.status === "observed" || saved?.status === "superseded") return prior;
      const claimedAt = Number.isFinite(parseTime(started)) ? parseTime(started) : fs.statSync(claim).mtimeMs;
      if (now - claimedAt < RECOVERY_COOLDOWN_MS) return prior;
      continue;
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({ startedAt: date(now) }));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const current = collectAccountability(dataDir, { scope, now: now }).recovery;
    const outcome = { attempt, startedAt: date(now), canonicalSnapshotAt: initial.snapshotAt };
    if (!current || current.snapshotAt !== initial.snapshotAt) outcome.status = "superseded";
    else {
      outcome.native = recoverNativeObservations(dataDir, current.watchKeys);
      try { outcome.paseo = await readPaseo(current.watchKeys); }
      catch { outcome.paseo = { status: "unavailable" }; }
      outcome.status = [outcome.native, outcome.paseo].some((source) => ["observed", "partial"].includes(source?.status))
        ? "observed" : "unavailable";
    }
    writeJsonAtomic(receipt, outcome);
    return inspectJson(receipt).value ?? { ...outcome, status: "attempt_unverified" };
  }
  return { ...prior, exhausted: true };
}

const observedIssues = (report) => Object.fromEntries(report.findings.map((finding) => [finding, {
  firstAt: report.observedAt, lastAt: report.observedAt, samples: 1
}]));

function mergeDaily(previous, report) {
  const days = { ...previous };
  const prior = days[report.day];
  const issues = observedIssues(report);
  for (const [key, entry] of Object.entries(prior?.issues ?? {})) {
    if (issues[key]) {
      issues[key] = { firstAt: entry.firstAt, lastAt: report.observedAt, samples: entry.samples + 1 };
    } else issues[key] = entry;
  }
  days[report.day] = {
    samples: (prior?.samples ?? 0) + 1, firstAt: prior?.firstAt ?? report.observedAt,
    lastAt: report.observedAt,
    longestSampleGapMs: prior ? Math.max(prior.longestSampleGapMs ?? 0, parseTime(report.observedAt) - parseTime(prior.lastAt)) : 0,
    issues
  };
  return Object.fromEntries(Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).slice(-2));
}

export async function runWatchdog({ dataDir, scope = "all", now = Date.now(), check = false, readPaseo = recoverPaseoObservations } = {}) {
  const { report, recovery, daily } = collectAccountability(dataDir, { scope, now });
  if (check) return report;
  const previous = inspectJson(accountabilityPath(dataDir, "latest.json")).value;
  const prior = previous?.version === 1 && previous?.scope === scope ? previous : null;
  report.recovery = recovery ? await recoverMissedScan(dataDir, recovery, scope, now, readPaseo) : null;
  report.days = mergeDaily(prior?.days, report);
  if (daily.ready) {
    const file = accountabilityPath(dataDir, "daily", `${daily.day}.json`);
    let recap = inspectJson(file).value;
    if (recap?.version !== 1 || recap.scope !== scope) {
      const observations = report.days[daily.day] ?? null;
      const briefIssues = listBriefFailures(daily.briefs);
      recap = {
        version: 1, day: daily.day, scope, publishedAt: report.observedAt, observations,
        status: briefIssues.length || Object.keys(observations?.issues ?? {}).length ? "attention" : observations ? "observed" : "unobserved",
        briefs: daily.briefs, briefIssues
      };
      writeJsonAtomic(file, recap);
    }
    report.daily = recap;
  } else report.daily = prior?.daily ?? null;
  writeJsonAtomic(accountabilityPath(dataDir, "latest.json"), report);
  return report;
}

function listBriefFailures(briefs) {
  return (briefs?.slots ?? []).filter(({ status }) => !["disabled", "not_scheduled", "delivered"].includes(status)).map(({ slot, status }) => ({ slot, status }));
}
