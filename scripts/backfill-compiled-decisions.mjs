#!/usr/bin/env node
// Backfills `CompiledDecision` v3 payloads onto open Fleet Supervisor decisions.
//
// Online mode (live hub, triggers Stage 3 ask-backs across live transports):
//   node scripts/backfill-compiled-decisions.mjs \
//     --hub-url http://127.0.0.1:43210 \
//     --token-env OPENAGI_AUTH_TOKEN \
//     --out-report /tmp/backfill-report.json
//
// Offline mode (stopped daemon, backup + atomic state.json.tmp -> fsync -> rename):
//   node scripts/backfill-compiled-decisions.mjs \
//     --data-dir /home/dev/.openagi \
//     --require-stopped \
//     --concurrency 2 \
//     --no-ask-back \
//     --out-report /tmp/backfill-report.json

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDataDir } from "../src/data-dir.js";
import { DIR_MODE, FILE_MODE, ensureDir, writeJsonAtomic } from "../src/file-utils.js";
import { redactSecrets, resolveFleetConfig } from "../src/fleet/contracts.js";
import { createDecisionCompiler, isLivePermissionPrompt } from "../src/fleet/decision-compiler.js";
import { FleetStore } from "../src/fleet/store.js";
import { MediaStore } from "../src/media-store.js";

export const BENCHMARK_IDS = Object.freeze([
  "fq_92b5ba7283bd4ab7",
  "fq_cd9efb6157d54f9c",
  "fq_e3fe2dd0fa164bdf",
  "fq_aa23ebe4a04a46e5"
]);

export const DEFAULT_TOKEN_ENV = "OPENAGI_AUTH_TOKEN";
export const DEFAULT_CONCURRENCY = 2;
export const DEFAULT_POLL_INTERVAL_MS = 1000;
export const DEFAULT_TIMEOUT_MS = 300_000;

const LOCK_FILENAMES = Object.freeze([
  "daemon.pid",
  "openagi.pid",
  "openagi.lock",
  "daemon.lock",
  "fleet/fleet.lock",
  "fleet/backfill.lock",
  "fleet/state.lock",
  "fleet/state.json.lock"
]);

function scrubSecrets(text, explicitSecrets = []) {
  let out = redactSecrets(String(text ?? ""));
  for (const secret of explicitSecrets) {
    if (typeof secret !== "string") continue;
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out;
}

function scrubDeep(value, explicitSecrets = []) {
  if (typeof value === "string") return scrubSecrets(value, explicitSecrets);
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, explicitSecrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(?:token|authToken|authorization|apiKey|secret|password)$/i.test(k)) continue;
      out[k] = scrubDeep(v, explicitSecrets);
    }
    return out;
  }
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasSessionOutcomeFallback(question, card) {
  if (question?.meta?.sessionOutcomeFallback === true) return true;
  if (card?.decisionView?.source === "sessionOutcome") return true;
  if (typeof card?.decisionView?.today === "string" && card.decisionView.today.includes("Not checked: supplied context missing")) {
    return true;
  }
  if (typeof card?.summary === "string" && card.summary.includes("Not checked: supplied context missing")) {
    return true;
  }
  if (card?.headline === "Open the thread for full context") return true;
  const cd = card?.compiledDecision ?? question?.compiledDecision ?? null;
  if (!cd && question && ["owner-step", "agent-card", "agent-ask", "ready"].includes(question.kind)) {
    const opts = Array.isArray(card?.options) ? card.options : (Array.isArray(question.options) ? question.options : []);
    if (opts.length === 1 && /^answer\s+question$/i.test(String(opts[0] ?? "").trim())) {
      return true;
    }
  }
  return false;
}

function mergeCompiledDecision(question, card) {
  const qCd = isPlainObject(question?.compiledDecision) ? question.compiledDecision : null;
  const cCd = isPlainObject(card?.compiledDecision) ? card.compiledDecision : null;
  if (cCd && qCd) {
    return {
      ...qCd,
      ...cCd,
      critic: {
        ...(qCd.critic ?? {}),
        ...(cCd.critic ?? {})
      }
    };
  }
  return cCd ?? qCd ?? null;
}

function extractQuestionsAndCards(stateOrStore) {
  if (!stateOrStore || typeof stateOrStore !== "object") {
    return { questions: [], cards: [] };
  }
  if (typeof stateOrStore.openQuestions === "function" && stateOrStore.state) {
    return {
      questions: Array.isArray(stateOrStore.state.questions) ? stateOrStore.state.questions : stateOrStore.openQuestions(),
      cards: []
    };
  }
  if (Array.isArray(stateOrStore.questions)) {
    return {
      questions: stateOrStore.questions,
      cards: Array.isArray(stateOrStore.cards) ? stateOrStore.cards : []
    };
  }
  if (Array.isArray(stateOrStore.decisions)) {
    return {
      questions: stateOrStore.decisions,
      cards: Array.isArray(stateOrStore.cards) ? stateOrStore.cards : []
    };
  }
  if (isPlainObject(stateOrStore.state) && Array.isArray(stateOrStore.state.questions)) {
    return {
      questions: stateOrStore.state.questions,
      cards: Array.isArray(stateOrStore.state.cards) ? stateOrStore.state.cards : []
    };
  }
  return { questions: [], cards: Array.isArray(stateOrStore.cards) ? stateOrStore.cards : [] };
}

export function captureBenchmarkSnapshot(stateOrStore, {
  benchmarkIds = BENCHMARK_IDS,
  now = () => Date.now(),
  explicitSecrets = []
} = {}) {
  const { questions, cards } = extractQuestionsAndCards(stateOrStore);
  const cardsByQuestionId = new Map();
  for (const card of cards) {
    if (!card || typeof card !== "object") continue;
    if (card.questionId) cardsByQuestionId.set(card.questionId, card);
    if (card.id && !cardsByQuestionId.has(card.id)) cardsByQuestionId.set(card.id, card);
  }

  const allById = new Map();
  for (const q of questions) {
    if (q?.id) allById.set(q.id, q);
  }

  const openQuestions = questions.filter((q) => q && (!q.status || q.status === "open"));
  const byKind = {};
  let compiledCount = 0;
  let uncompiledCount = 0;
  let readyCount = 0;
  let enrichingCount = 0;
  let autoHandledCount = 0;
  let unreachableCount = 0;
  let mediaPublishedCount = 0;
  let criticPassedCount = 0;
  let askBackCount = 0;
  let sessionOutcomeFallbackCount = 0;

  for (const q of openQuestions) {
    const kind = String(q.kind ?? "unknown");
    byKind[kind] = (byKind[kind] ?? 0) + 1;
    const card = cardsByQuestionId.get(q.id) ?? null;
    const cd = mergeCompiledDecision(q, card);

    if (hasSessionOutcomeFallback(q, card)) {
      sessionOutcomeFallbackCount += 1;
    }

    if (cd) {
      compiledCount += 1;
      if (cd.status === "ready") readyCount += 1;
      else if (cd.status === "enriching") enrichingCount += 1;
      else if (cd.status === "auto_handled") autoHandledCount += 1;
      else if (cd.status === "unreachable") unreachableCount += 1;

      if (Array.isArray(cd.media)) {
        mediaPublishedCount += cd.media.length;
      } else if (Array.isArray(card?.decisionView?.media)) {
        mediaPublishedCount += card.decisionView.media.length;
      }

      if (cd.critic?.passed === true) criticPassedCount += 1;
      const qAskBack = Number(cd.critic?.askBackCount ?? (cd.critic?.askBackAttempted ? 1 : 0));
      if (Number.isFinite(qAskBack) && qAskBack > 0) askBackCount += qAskBack;
    } else {
      uncompiledCount += 1;
      if (Array.isArray(card?.decisionView?.media)) {
        mediaPublishedCount += card.decisionView.media.length;
      }
    }
  }

  const totalOpen = openQuestions.length;
  const coverageRatio = totalOpen > 0 ? Number((compiledCount / totalOpen).toFixed(4)) : 0;

  const benchmarks = {};
  for (const id of benchmarkIds) {
    const q = allById.get(id) ?? null;
    const card = cardsByQuestionId.get(id) ?? null;
    const cd = mergeCompiledDecision(q, card);
    const mediaList = Array.isArray(cd?.media)
      ? cd.media
      : (Array.isArray(card?.decisionView?.media) ? card.decisionView.media : []);
    const optionsList = Array.isArray(cd?.options)
      ? cd.options.map((o) => o?.label ?? o?.value).filter(Boolean)
      : (Array.isArray(card?.options) ? card.options : (Array.isArray(q?.options) ? q.options : []));

    benchmarks[id] = {
      id,
      present: Boolean(q || card),
      status: q?.status ?? null,
      kind: q?.kind ?? card?.kind ?? null,
      title: scrubSecrets(String(cd?.title ?? card?.headline ?? q?.title ?? ""), explicitSecrets) || null,
      needsYou: card?.needsYou ?? q?.needsYou ?? null,
      compiledStatus: cd?.status ?? null,
      compiledVerdict: cd?.verdict ?? null,
      criticPassed: typeof cd?.critic?.passed === "boolean" ? cd.critic.passed : null,
      failedGates: Array.isArray(cd?.critic?.failedGates) ? [...cd.critic.failedGates] : [],
      scores: isPlainObject(cd?.critic?.scores) ? { ...cd.critic.scores } : null,
      askBackCount: Number(cd?.critic?.askBackCount ?? (cd?.critic?.askBackAttempted ? 1 : 0)) || 0,
      mediaCount: mediaList.length,
      optionsCount: optionsList.length,
      options: scrubDeep(optionsList, explicitSecrets),
      crossedRedLine: typeof cd?.autoHandle?.crossedRedLine === "boolean" ? cd.autoHandle.crossedRedLine : null,
      redLineCode: cd?.autoHandle?.redLineCode ?? null,
      hasSessionOutcomeFallback: Boolean(q || card) ? hasSessionOutcomeFallback(q, card) : false
    };
  }

  return {
    capturedAt: new Date(now()).toISOString(),
    totalOpen,
    byKind,
    compiledCoverage: {
      compiledCount,
      uncompiledCount,
      coverageRatio,
      readyCount,
      enrichingCount,
      autoHandledCount,
      unreachableCount,
      mediaPublishedCount
    },
    criticPassedCount,
    askBackCount,
    sessionOutcomeFallbackCount,
    fallbackCount: sessionOutcomeFallbackCount,
    benchmarks
  };
}

function isBenchmarkSnapshot(obj) {
  return Boolean(obj && typeof obj === "object" && isPlainObject(obj.compiledCoverage) && isPlainObject(obj.benchmarks));
}

export function buildQualityReport({
  before,
  after,
  backfillResult = null,
  mode = "online",
  dryRun = false,
  ids = null,
  backupPath = null,
  benchmarkIds = BENCHMARK_IDS,
  now = () => Date.now(),
  explicitSecrets = []
} = {}) {
  const beforeSnap = isBenchmarkSnapshot(before)
    ? before
    : captureBenchmarkSnapshot(before, { benchmarkIds, now, explicitSecrets });
  const afterSnap = isBenchmarkSnapshot(after)
    ? after
    : captureBenchmarkSnapshot(after, { benchmarkIds, now, explicitSecrets });

  const resultReport = backfillResult?.report && isPlainObject(backfillResult.report)
    ? backfillResult.report
    : backfillResult;
  const resultItems = Array.isArray(resultReport?.items) ? resultReport.items : [];
  const itemById = new Map(resultItems.filter((it) => it?.questionId).map((it) => [it.questionId, it]));

  const readyCount = afterSnap.compiledCoverage.readyCount;
  const enrichingCount = afterSnap.compiledCoverage.enrichingCount;
  const autoHandledCount = Math.max(
    afterSnap.compiledCoverage.autoHandledCount,
    Number(resultReport?.after?.autoHandledCount ?? 0) || 0,
    resultItems.filter((it) => it?.status === "auto_handled").length
  );
  const unreachableCount = afterSnap.compiledCoverage.unreachableCount;
  const mediaPublishedCount = Math.max(
    afterSnap.compiledCoverage.mediaPublishedCount,
    Number(resultReport?.after?.mediaPublishedCount ?? 0) || 0
  );

  // Merge critic pass info from backfillResult items if slim state omitted scores/critic on closed auto_handled items
  let passedForRate = afterSnap.criticPassedCount;
  let compiledForRate = afterSnap.compiledCoverage.compiledCount;
  if (compiledForRate === 0 && resultItems.length > 0) {
    compiledForRate = resultItems.filter((it) => it.status != null).length;
    passedForRate = resultItems.filter((it) => it.criticPassed === true).length;
  }
  const criticPassRate = compiledForRate > 0 ? Number((passedForRate / compiledForRate).toFixed(4)) : 0;

  const perBenchmark = {};
  const allBenchmarkKeys = new Set([
    ...benchmarkIds,
    ...Object.keys(beforeSnap.benchmarks ?? {}),
    ...Object.keys(afterSnap.benchmarks ?? {})
  ]);
  for (const id of allBenchmarkKeys) {
    const b = beforeSnap.benchmarks?.[id] ?? null;
    const a = afterSnap.benchmarks?.[id] ?? null;
    const item = itemById.get(id) ?? null;
    perBenchmark[id] = {
      id,
      presentBefore: Boolean(b?.present),
      presentAfter: Boolean(a?.present || item),
      before: b,
      after: a,
      status: a?.compiledStatus ?? item?.status ?? null,
      verdict: a?.compiledVerdict ?? item?.verdict ?? null,
      criticPassed: a?.criticPassed ?? item?.criticPassed ?? null,
      scores: a?.scores ?? item?.scores ?? null,
      failedGates: a?.failedGates?.length ? a.failedGates : (item?.failedGates ?? []),
      askBackCount: a?.askBackCount ?? 0,
      mediaCount: a?.mediaCount ?? 0,
      redLineCode: a?.redLineCode ?? null,
      crossedRedLine: a?.crossedRedLine ?? null,
      hasSessionOutcomeFallbackBefore: Boolean(b?.hasSessionOutcomeFallback),
      hasSessionOutcomeFallbackAfter: Boolean(a?.hasSessionOutcomeFallback)
    };
  }

  const report = {
    generatedAt: new Date(now()).toISOString(),
    mode,
    dryRun: Boolean(dryRun),
    ids: Array.isArray(ids) && ids.length ? [...ids] : null,
    backupPath: backupPath ? scrubSecrets(backupPath, explicitSecrets) : null,
    before: beforeSnap,
    after: afterSnap,
    totalOpen: afterSnap.totalOpen,
    readyCount,
    enrichingCount,
    autoHandledCount,
    unreachableCount,
    mediaPublishedCount,
    askBackCount: afterSnap.askBackCount,
    criticPassRate,
    sessionOutcomeFallbackCount: afterSnap.sessionOutcomeFallbackCount,
    perBenchmark,
    backfill: resultReport
      ? {
          jobId: backfillResult?.jobId ?? resultReport?.jobId ?? null,
          totalProcessed: resultItems.length || Number(resultReport?.totalOpen ?? 0) || 0,
          before: resultReport.before ?? null,
          after: resultReport.after ?? null,
          items: scrubDeep(resultItems, explicitSecrets)
        }
      : null
  };

  return scrubDeep(report, explicitSecrets);
}

function resolveHubAuthToken({ token = null, tokenEnv = null, env = process.env } = {}) {
  if (typeof token === "string" && token.trim()) {
    return { token: token.trim(), source: "flag" };
  }
  if (typeof tokenEnv === "string" && tokenEnv.trim()) {
    const envName = tokenEnv.trim();
    const val = env?.[envName];
    if (typeof val !== "string" || !val.trim()) {
      throw new Error(`Auth token env var ${envName} is unset or empty.`);
    }
    return { token: val.trim(), source: `env:${envName}` };
  }
  const fallback = env?.[DEFAULT_TOKEN_ENV];
  if (typeof fallback === "string" && fallback.trim()) {
    return { token: fallback.trim(), source: `env:${DEFAULT_TOKEN_ENV}` };
  }
  return { token: null, source: null };
}

async function fetchJsonSafe(fetchImpl, url, options, explicitSecrets) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetchImpl(url, options);
      const rawText = await res.text();
      let json = null;
      if (rawText) {
        try {
          json = JSON.parse(rawText);
        } catch {
          json = null;
        }
      }
      return {
        ok: res.ok,
        status: res.status,
        json,
        text: scrubSecrets(rawText, explicitSecrets)
      };
    } catch (err) {
      lastErr = err;
      const code = String(err?.cause?.code ?? err?.code ?? "");
      const retryable = attempt < 2 && ["ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET", "EPIPE"].includes(code);
      if (!retryable) throw err;
      await sleep(500 * (attempt + 1));
    }
  }
  throw lastErr;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function runOnlineBackfill({
  hubUrl,
  token = null,
  tokenEnv = null,
  ids = null,
  dryRun = false,
  executeAutoHandle = false,
  force = false,
  concurrency = DEFAULT_CONCURRENCY,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  attachOnConflict = true,
  outReport = null,
  fetchImpl = globalThis.fetch,
  env = process.env,
  now = () => Date.now()
} = {}) {
  if (!hubUrl || typeof hubUrl !== "string") {
    throw new Error("Online mode requires --hub-url <url>.");
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(hubUrl);
  } catch {
    throw new Error("Invalid --hub-url.");
  }
  if (!["http:", "https:"].includes(parsedUrl.protocol)) {
    throw new Error("--hub-url must use http:// or https://.");
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is unavailable.");
  }

  const baseUrl = parsedUrl.toString().replace(/\/+$/, "");
  const auth = resolveHubAuthToken({ token, tokenEnv, env });
  const explicitSecrets = auth.token ? [auth.token] : [];
  const makeHeaders = (hasBody = false) => ({
    ...(hasBody ? { "content-type": "application/json" } : {}),
    ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {})
  });

  const fetchSnapshotState = async () => {
    const stateRes = await fetchJsonSafe(
      fetchImpl,
      `${baseUrl}/fleet/api/state`,
      { method: "GET", headers: makeHeaders(false), redirect: "error" },
      explicitSecrets
    );
    if (stateRes.ok && stateRes.json) return stateRes.json;
    if (stateRes.status === 404) {
      const decRes = await fetchJsonSafe(
        fetchImpl,
        `${baseUrl}/fleet/api/decisions`,
        { method: "GET", headers: makeHeaders(false), redirect: "error" },
        explicitSecrets
      );
      if (decRes.ok && decRes.json) return decRes.json;
    }
    const errMsg = stateRes.json?.error || stateRes.text || `HTTP ${stateRes.status}`;
    throw new Error(`Failed to fetch fleet state (${stateRes.status}): ${scrubSecrets(errMsg, explicitSecrets)}`);
  };

  // 1. Pre-backfill snapshot
  const preState = await fetchSnapshotState();
  const before = captureBenchmarkSnapshot(preState, { now, explicitSecrets });

  // 2. Trigger async backfill
  const cleanIds = Array.isArray(ids) ? ids.map((s) => String(s).trim()).filter(Boolean) : [];
  const postBody = {
    ...(cleanIds.length ? { ids: cleanIds } : {}),
    dryRun: Boolean(dryRun),
    executeAutoHandle: Boolean(executeAutoHandle),
    force: Boolean(force),
    concurrency: Number.isFinite(Number(concurrency)) && Number(concurrency) > 0 ? Math.round(Number(concurrency)) : DEFAULT_CONCURRENCY
  };

  const triggerRes = await fetchJsonSafe(
    fetchImpl,
    `${baseUrl}/fleet/api/decisions/backfill?async=true`,
    {
      method: "POST",
      headers: makeHeaders(true),
      body: JSON.stringify(postBody),
      redirect: "error"
    },
    explicitSecrets
  );

  let jobId = triggerRes.json?.jobId ?? null;
  let backfillResult = null;

  if (triggerRes.status === 200 && triggerRes.json) {
    backfillResult = triggerRes.json;
  } else if (triggerRes.status === 202 || (triggerRes.status === 409 && attachOnConflict && jobId)) {
    if (!jobId) {
      throw new Error(`Backfill accepted (${triggerRes.status}) without jobId.`);
    }
    const deadline = now() + Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    while (true) {
      const pollRes = await fetchJsonSafe(
        fetchImpl,
        `${baseUrl}/fleet/api/decisions/backfill/${encodeURIComponent(jobId)}`,
        { method: "GET", headers: makeHeaders(false), redirect: "error" },
        explicitSecrets
      );
      if (!pollRes.ok || !pollRes.json) {
        const msg = pollRes.json?.error || pollRes.text || `HTTP ${pollRes.status}`;
        throw new Error(`Backfill poll failed (${pollRes.status}): ${scrubSecrets(msg, explicitSecrets)}`);
      }
      if (pollRes.json.status === "completed") {
        backfillResult = pollRes.json;
        break;
      }
      if (pollRes.json.status === "failed") {
        const msg = pollRes.json.error || "Backfill job failed on hub.";
        throw new Error(`Backfill job ${jobId} failed: ${scrubSecrets(msg, explicitSecrets)}`);
      }
      if (now() >= deadline) {
        throw new Error(`Backfill job ${jobId} timed out after ${timeoutMs}ms.`);
      }
      await sleep(Math.max(10, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS));
    }
  } else {
    const errMsg = triggerRes.json?.error || triggerRes.text || `HTTP ${triggerRes.status}`;
    throw new Error(`Backfill trigger failed (${triggerRes.status}): ${scrubSecrets(errMsg, explicitSecrets)}`);
  }

  // 3. Post-backfill snapshot
  const postState = await fetchSnapshotState();
  const after = captureBenchmarkSnapshot(postState, { now, explicitSecrets });

  // 4. Build quality report
  const report = buildQualityReport({
    before,
    after,
    backfillResult: { ...backfillResult, jobId },
    mode: "online",
    dryRun,
    ids: cleanIds,
    now,
    explicitSecrets
  });

  if (outReport) {
    writeJsonAtomic(path.resolve(outReport), report, FILE_MODE);
  }

  return { before, after, report, jobId, backfillResult: scrubDeep(backfillResult, explicitSecrets) };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function detectActiveLock(dataDir) {
  for (const rel of LOCK_FILENAMES) {
    const candidate = path.join(dataDir, rel);
    if (!fs.existsSync(candidate)) continue;
    let content = "";
    try {
      content = fs.readFileSync(candidate, "utf8").trim();
    } catch {
      return `Active lock file present: ${rel}`;
    }
    if (/^\d+$/.test(content)) {
      const pid = Number(content);
      if (isPidAlive(pid)) {
        return `Active process lock (${rel}, pid ${pid})`;
      }
      continue;
    }
    try {
      const parsed = JSON.parse(content);
      if (Number.isInteger(parsed?.pid) && isPidAlive(parsed.pid)) {
        return `Active process lock (${rel}, pid ${parsed.pid})`;
      }
      if (Number.isInteger(parsed?.pid) && !isPidAlive(parsed.pid)) {
        continue;
      }
    } catch { /* opaque lock file */ }
    return `Active lock file present: ${rel}`;
  }
  return null;
}

function defaultIsServiceActive(dataDir, rawState) {
  if (rawState?.running === true) return true;
  try {
    const defaultDir = path.resolve(resolveDataDir());
    if (path.resolve(dataDir) === defaultDir && process.platform === "linux") {
      const out = execFileSync("systemctl", ["--user", "is-active", "openagi.service"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      if (out === "active" || out === "activating" || out === "reloading") return true;
    }
  } catch { /* systemctl absent or inactive */ }
  return false;
}

function acquireExclusiveLock(lockPath) {
  ensureDir(path.dirname(lockPath), DIR_MODE);
  const fd = fs.openSync(lockPath, "wx", FILE_MODE);
  try {
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeAtomicStateJson(statePath, stateObj) {
  ensureDir(path.dirname(statePath), DIR_MODE);
  const tmpPath = `${statePath}.tmp`;
  const payload = `${JSON.stringify(stateObj, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, { mode: FILE_MODE });
  const fd = fs.openSync(tmpPath, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, statePath);
}

function backupStateFile(statePath, nowMs) {
  const stamp = new Date(nowMs).toISOString().replaceAll(":", "-").replaceAll(".", "-");
  let backupPath = `${statePath}.bak.${stamp}`;
  for (let i = 1; fs.existsSync(backupPath); i += 1) {
    backupPath = `${statePath}.bak.${stamp}.${i}`;
  }
  fs.copyFileSync(statePath, backupPath);
  fs.chmodSync(backupPath, FILE_MODE);
  const fd = fs.openSync(backupPath, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return backupPath;
}

function createMediaPublisherForStore(mediaStore) {
  return {
    publishLocalFile(filePath, opts = {}) {
      if (!mediaStore || typeof mediaStore.saveFile !== "function") {
        throw new Error("MediaStore is not configured.");
      }
      const saved = mediaStore.saveFile(filePath, opts);
      const url = `/api/media/${saved.id}`;
      let previewUrl = url;
      if (typeof mediaStore.signMediaAccessToken === "function") {
        const mt = mediaStore.signMediaAccessToken(saved.id);
        previewUrl = `${url}?mt=${encodeURIComponent(mt)}`;
      }
      return {
        mediaId: saved.id,
        url,
        tailscaleUrl: null,
        previewUrl,
        mediaType: saved.mediaType,
        mimeType: saved.mimeType,
        byteSize: saved.bytes,
        sha256: saved.sha256 ?? null,
        label: saved.label ?? null,
        kind: saved.kind ?? null,
        pairGroupId: saved.pairGroupId ?? null
      };
    },
    buildUrls(mediaId) {
      const meta = mediaStore?.getMeta?.(mediaId) ?? null;
      const url = `/api/media/${mediaId}`;
      let previewUrl = url;
      if (mediaStore && typeof mediaStore.signMediaAccessToken === "function") {
        const mt = mediaStore.signMediaAccessToken(mediaId);
        previewUrl = `${url}?mt=${encodeURIComponent(mt)}`;
      }
      return {
        mediaId,
        ...(meta ? { mediaType: meta.mediaType, mimeType: meta.mimeType, byteSize: meta.bytes } : {}),
        url,
        tailscaleUrl: null,
        previewUrl
      };
    }
  };
}

export async function runOfflineBackfill({
  dataDir,
  ids = null,
  dryRun = false,
  requireStopped = false,
  concurrency = DEFAULT_CONCURRENCY,
  executeAutoHandle = false,
  noAskBack = false,
  force = false,
  outReport = null,
  env = process.env,
  now = () => Date.now(),
  isServiceActive = null,
  compileModel = null,
  criticModel = null,
  modelRunner = null,
  githubReader = null,
  loadThreadMessages = null,
  deliverAskBack = null,
  executeAutoHandleFn = null
} = {}) {
  if (!dataDir || typeof dataDir !== "string") {
    throw new Error("Offline mode requires --data-dir <dir>.");
  }
  const resolvedDataDir = path.resolve(dataDir);
  const fleetDir = path.join(resolvedDataDir, "fleet");
  const statePath = path.join(fleetDir, "state.json");
  if (!fs.existsSync(statePath)) {
    throw new Error(`State file not found: ${statePath}`);
  }

  const rawText = fs.readFileSync(statePath, "utf8");
  const rawState = JSON.parse(rawText);
  const before = captureBenchmarkSnapshot(rawState, { now });

  if (!dryRun) {
    const activeLock = detectActiveLock(resolvedDataDir);
    if (activeLock) {
      throw new Error(`Refusing to mutate live state.json (${activeLock}). Stop OpenAGI or pass --dry-run.`);
    }
    const activeCheck = typeof isServiceActive === "function"
      ? await isServiceActive(resolvedDataDir, rawState)
      : defaultIsServiceActive(resolvedDataDir, rawState);
    if (requireStopped && activeCheck) {
      throw new Error("Refusing to mutate live state.json while service is running (--require-stopped). Stop OpenAGI or pass --dry-run.");
    }
  }

  const cleanIds = Array.isArray(ids) ? ids.map((s) => String(s).trim()).filter(Boolean) : [];
  const idsSet = cleanIds.length ? new Set(cleanIds) : null;
  const lockPath = path.join(fleetDir, "backfill.lock");
  let lockAcquired = false;
  let backupPath = null;
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-offline-backfill-"));

  try {
    if (!dryRun) {
      try {
        acquireExclusiveLock(lockPath);
        lockAcquired = true;
      } catch (err) {
        if (err?.code === "EEXIST") {
          throw new Error("Refusing to mutate live state.json: backfill.lock already exists.");
        }
        throw err;
      }
      backupPath = backupStateFile(statePath, now());
    }

    // Stage FleetStore in an isolated temp directory so FleetStore._leaveOut/_save
    // NEVER touches <dataDir>/fleet/state.json until our single final atomic write.
    const stagingFleetDir = path.join(stagingRoot, "fleet");
    ensureDir(stagingFleetDir, DIR_MODE);
    fs.writeFileSync(path.join(stagingFleetDir, "state.json"), rawText, { mode: FILE_MODE });

    const store = new FleetStore({ dir: stagingFleetDir, now });
    const mediaStore = dryRun
      ? new MediaStore({ mediaDir: null })
      : new MediaStore({ dataDir: resolvedDataDir });
    const mediaPublisher = createMediaPublisherForStore(mediaStore);
    const config = resolveFleetConfig(env, { mode: store.mode ?? "observe", enabled: false });

    const compiler = createDecisionCompiler({
      store,
      config,
      env,
      now,
      concurrency: Number.isFinite(Number(concurrency)) && Number(concurrency) > 0
        ? Math.round(Number(concurrency))
        : DEFAULT_CONCURRENCY,
      mediaPublisher,
      ...(compileModel ? { compileModel } : {}),
      ...(criticModel ? { criticModel } : {}),
      ...(modelRunner ? { modelRunner } : {}),
      ...(githubReader ? { githubReader } : {}),
      ...(loadThreadMessages ? { loadThreadMessages } : {}),
      deliverAskBack: noAskBack
        ? undefined
        : (typeof deliverAskBack === "function" ? deliverAskBack : undefined),
      executeAutoHandle: async ({ question, compiled, thread }) => {
        if (dryRun || !executeAutoHandle) {
          return {
            executed: false,
            detail: dryRun ? "executeAutoHandle disabled (--dry-run)" : "executeAutoHandle disabled"
          };
        }
        if (typeof executeAutoHandleFn === "function") {
          const res = await executeAutoHandleFn({ question, compiled, thread });
          if (res?.executed) {
            const actionText = compiled.autoHandle?.action || compiled.recommendation?.optionValue || "Proceed with safe action.";
            store.answerQuestion(question.id, actionText, { by: "supervisor-rule", via: "decision-compiler:auto_handle" });
          }
          return res;
        }
        return { executed: false, detail: "No offline auto-handle executor configured." };
      }
    });

    const targets = store.openQuestions().filter((q) => {
      if (!q || q.status !== "open") return false;
      if (isLivePermissionPrompt(q) || q.kind === "preference") return false;
      if (idsSet && !idsSet.has(q.id)) return false;
      return true;
    });

    const batchOutcomes = await compiler.compileBatch(targets, { force: Boolean(force) });
    const items = targets.map((q, idx) => {
      const res = batchOutcomes[idx];
      return {
        questionId: q.id,
        kind: q.kind ?? null,
        status: res?.compiled?.status ?? null,
        verdict: res?.compiled?.verdict ?? null,
        criticPassed: res?.compiled?.critic?.passed ?? null,
        failedGates: res?.compiled?.critic?.failedGates ?? [],
        scores: res?.compiled?.critic?.scores ?? null
      };
    });

    const updatedState = {
      ...rawState,
      savedAt: new Date(now()).toISOString(),
      questions: store.state.questions
    };

    if (!dryRun) {
      writeAtomicStateJson(statePath, updatedState);
    }

    const after = captureBenchmarkSnapshot(updatedState, { now });
    const report = buildQualityReport({
      before,
      after,
      backfillResult: {
        before: before.compiledCoverage,
        after: after.compiledCoverage,
        totalOpen: targets.length,
        items
      },
      mode: "offline",
      dryRun,
      ids: cleanIds,
      backupPath,
      now
    });

    if (outReport) {
      writeJsonAtomic(path.resolve(outReport), report, FILE_MODE);
    }

    return {
      before,
      after,
      report,
      backupPath,
      dryRun: Boolean(dryRun),
      mutated: !dryRun
    };
  } finally {
    if (lockAcquired) {
      try { fs.unlinkSync(lockPath); } catch { /* best effort */ }
    }
    try { fs.rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

export function parseCliArgs(argv) {
  const args = {
    hubUrl: null,
    token: null,
    tokenEnv: null,
    dataDir: null,
    requireStopped: false,
    ids: [],
    dryRun: false,
    concurrency: DEFAULT_CONCURRENCY,
    executeAutoHandle: false,
    noAskBack: false,
    force: false,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    outReport: null,
    json: false,
    help: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === "--hub-url") args.hubUrl = nextVal();
    else if (arg === "--token") args.token = nextVal();
    else if (arg === "--token-env") args.tokenEnv = nextVal();
    else if (arg === "--data-dir") args.dataDir = nextVal();
    else if (arg === "--require-stopped") args.requireStopped = true;
    else if (arg === "--ids") {
      const raw = nextVal();
      for (const part of raw.split(",")) {
        const id = part.trim();
        if (id) args.ids.push(id);
      }
    } else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--concurrency") {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error("--concurrency must be an integer between 1 and 16.");
      args.concurrency = n;
    } else if (arg === "--execute-auto-handle") args.executeAutoHandle = true;
    else if (arg === "--no-ask-back") args.noAskBack = true;
    else if (arg === "--force") args.force = true;
    else if (arg === "--poll-interval-ms") {
      const n = Number(nextVal());
      if (!Number.isFinite(n) || n < 10) throw new Error("--poll-interval-ms must be >= 10.");
      args.pollIntervalMs = n;
    } else if (arg === "--timeout-ms") {
      const n = Number(nextVal());
      if (!Number.isFinite(n) || n < 100) throw new Error("--timeout-ms must be >= 100.");
      args.timeoutMs = n;
    } else if (arg === "--out-report") args.outReport = nextVal();
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`Unknown flag: ${arg}`);
  }

  return args;
}

function formatSummaryLine(report) {
  return JSON.stringify({
    mode: report.mode,
    dryRun: report.dryRun,
    totalOpen: report.totalOpen,
    readyCount: report.readyCount,
    enrichingCount: report.enrichingCount,
    autoHandledCount: report.autoHandledCount,
    unreachableCount: report.unreachableCount,
    mediaPublishedCount: report.mediaPublishedCount,
    askBackCount: report.askBackCount,
    criticPassRate: report.criticPassRate,
    sessionOutcomeFallbackCount: report.sessionOutcomeFallbackCount,
    backupPath: report.backupPath ?? null
  }, null, 2);
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const args = parseCliArgs(argv);
  if (args.help) {
    stdout.write(
      [
        "Usage: node scripts/backfill-compiled-decisions.mjs [options]",
        "  --hub-url <url>          Online mode: target live OpenAGI hub URL",
        "  --token <val>            Bearer token (never printed)",
        "  --token-env <name>       Env var containing bearer token (default OPENAGI_AUTH_TOKEN)",
        "  --data-dir <dir>         Offline mode: target stopped OpenAGI data dir",
        "  --require-stopped        Offline mode: refuse if service appears active",
        "  --ids <id1,id2>          Comma-separated question IDs to compile",
        "  --dry-run                Evaluate without mutating state.json",
        "  --concurrency <n>        Bounded compiler concurrency (default 2)",
        "  --execute-auto-handle    Execute safe auto_handle actions",
        "  --no-ask-back            Offline mode: disable Stage 3 ask-back sends",
        "  --force                  Force recompilation even if sourceHash matches",
        "  --out-report <path>      Write before/after quality report JSON",
        "  --json                   Print full quality report JSON to stdout"
      ].join("\n") + "\n"
    );
    return null;
  }

  if (args.hubUrl && args.dataDir) {
    throw new Error("Specify either --hub-url (online) or --data-dir (offline), not both.");
  }
  if (!args.hubUrl && !args.dataDir) {
    throw new Error("Specify either --hub-url <url> or --data-dir <dir>.");
  }

  const res = args.hubUrl
    ? await runOnlineBackfill({
        hubUrl: args.hubUrl,
        token: args.token,
        tokenEnv: args.tokenEnv,
        ids: args.ids,
        dryRun: args.dryRun,
        executeAutoHandle: args.executeAutoHandle,
        force: args.force,
        concurrency: args.concurrency,
        pollIntervalMs: args.pollIntervalMs,
        timeoutMs: args.timeoutMs,
        outReport: args.outReport,
        fetchImpl: deps.fetchImpl ?? globalThis.fetch,
        env: deps.env ?? process.env,
        now: deps.now
      })
    : await runOfflineBackfill({
        dataDir: args.dataDir,
        ids: args.ids,
        dryRun: args.dryRun,
        requireStopped: args.requireStopped,
        concurrency: args.concurrency,
        executeAutoHandle: args.executeAutoHandle,
        noAskBack: args.noAskBack,
        force: args.force,
        outReport: args.outReport,
        env: deps.env ?? process.env,
        now: deps.now,
        isServiceActive: deps.isServiceActive,
        compileModel: deps.compileModel,
        criticModel: deps.criticModel,
        modelRunner: deps.modelRunner,
        githubReader: deps.githubReader,
        loadThreadMessages: deps.loadThreadMessages,
        deliverAskBack: deps.deliverAskBack,
        executeAutoHandleFn: deps.executeAutoHandleFn
      });

  stdout.write((args.json ? JSON.stringify(res.report, null, 2) : formatSummaryLine(res.report)) + "\n");
  return res;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    const tokenCandidates = [process.env[DEFAULT_TOKEN_ENV]];
    for (let i = 2; i < process.argv.length; i += 1) {
      if (process.argv[i] === "--token" && process.argv[i + 1]) tokenCandidates.push(process.argv[i + 1]);
      if (process.argv[i] === "--token-env" && process.argv[i + 1] && process.env[process.argv[i + 1]]) {
        tokenCandidates.push(process.env[process.argv[i + 1]]);
      }
    }
    process.stderr.write(`backfill-compiled-decisions failed: ${scrubSecrets(err?.message ?? err, tokenCandidates.filter(Boolean))}\n`);
    process.exitCode = 1;
  });
}
