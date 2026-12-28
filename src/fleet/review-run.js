// The steps every Supervisor review turn takes, whichever review it is.
//
// A review is a read-only model turn that code starts on a schedule: the
// check-in (which open decisions need the owner now) and the stalled-session
// review (what is going on in a session that is not moving). Both hand their
// answer in through a submit tool that exists only while their run is open.
// What is the same for both lives here, so one cannot drift from the other:
// opening and closing the run, the submit tool's short life, the time limit,
// the two attempts, the usage record, the reason a row was lost, and how
// long a failed item waits before it is reviewed again.

import { clampText, redactSecrets } from "./contracts.js";
import { stripInternalIds } from "./decision-context.js";

export const REVIEW_SUBMIT_ATTEMPTS = 2;
// Room for a review turn's answer. The whole answer is one tool call, and
// the model's thinking counts against the same limit: at the provider's
// default of 4,096 a real turn was cut off with its call still empty.
export const REVIEW_TURN_OUTPUT_TOKENS = 16_000;
const RETRY_BASE_MS = 5 * 60_000;
const RETRY_MAX_MS = 60 * 60_000;

// How long an item whose review has failed `failures` times in a row waits
// for its next review: one run, then double each time, up to an hour.
export function reviewRetryDelayMs(failures) {
  const count = Math.max(1, Math.min(20, Math.round(Number(failures)) || 1));
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (count - 1));
}

// Whether an item whose review failed is still waiting out that delay.
// `failure` is the stored record { count, materialHash, lastAt }; a record
// for another material state does not hold the item back.
export function reviewRetryWaiting(failure, materialHash, now) {
  return failure?.materialHash === materialHash && now - (Date.parse(failure.lastAt) || 0) < reviewRetryDelayMs(failure.count);
}

// One review turn from open to closed. `hold(run)` puts the open run where
// the submit handler finds it and `hold(null)` takes it away, so a late
// answer from an abandoned turn finds nothing to submit to. The submit tool
// is registered only for that long. `turn({ signal })` starts the model turn
// and is given a bounded time. A turn that fails or runs out of time is
// reported, not thrown: rows it did submit still stand. Returns
// { run, turnError }, where run.valid holds the accepted rows by handle.
//
// `run.signal` is the abort signal handed to this run's turn. Every tool
// call of that turn carries it in its context, so a submit handler that
// compares the two can tell this run's turn from an earlier run's turn that
// was abandoned and is still alive. `run.stop(message)` ends the turn early
// for a reason of the holder's own (its review was switched off): the turn
// is aborted and reported as failed with that message.
export async function runReviewTurn({ expectByHandle, hold, registry = null, tool, turn, timeoutMs, timedOutMessage, meter = null }) {
  const controller = new AbortController();
  let stopRun = null;
  const stopped = new Promise((_, reject) => { stopRun = reject; });
  const stop = (message) => {
    const error = new Error(message);
    controller.abort(error);
    stopRun(error);
  };
  const run = { expectByHandle, attempts: 0, valid: new Map(), problems: [], signal: controller.signal, stop };
  hold(run);
  let timer = null;
  let turnError = null;
  try {
    registry?.register?.(tool);
    const started = turn({ signal: controller.signal });
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error(timedOutMessage));
        reject(new Error(timedOutMessage));
      }, timeoutMs);
      timer.unref?.();
    });
    await Promise.race([Promise.resolve(started), timedOut, stopped]);
  } catch (error) {
    turnError = clampText(redactSecrets(String(error?.message ?? error ?? "the turn failed")), 200);
  } finally {
    if (timer) clearTimeout(timer);
    hold(null);
    registry?.unregister?.(tool.name);
  }
  meter?.({ calls: 1, items: expectByHandle.size, ok: run.valid.size > 0 });
  return { run, turnError };
}

// The submit tool's handler once the caller has found the open run: at most
// two calls, each checked by `validate(rows, expectByHandle, { final })`. A
// row accepted on either attempt stands; a later bad row for the same handle
// does not undo it. `lost` says what becomes of a row that still has a
// problem when no attempt is left.
export function submitReviewRows(run, rows, { validate, toolName, lost }) {
  if (run.attempts >= REVIEW_SUBMIT_ATTEMPTS) throw new Error("This review has already used its attempts. Reply \"Submitted.\" and stop.");
  run.attempts += 1;
  const final = run.attempts >= REVIEW_SUBMIT_ATTEMPTS;
  const { valid, problems } = validate(rows, run.expectByHandle, { final });
  for (const [handle, row] of valid) run.valid.set(handle, row);
  run.problems = problems;
  return {
    accepted: problems.length === 0,
    ...(problems.length ? { problems, note: final ? `No attempts left. ${lost}` : `Fix these rows and call ${toolName} once more with every row.` } : {})
  };
}

// What the checks said against one handle's row, safe to log and to store.
export function refusedProblems(run, handle) {
  return run.problems.filter((entry) => entry.key === handle).map((entry) => clampText(stripInternalIds(redactSecrets(entry.problem)), 200));
}

// Why a run ended with no usable row for a handle.
export function whyNoRow(run, handle, turnError) {
  const problems = refusedProblems(run, handle);
  return problems.length ? `the review's row was refused: ${problems[0]}`
    : turnError ? `the review failed: ${turnError}` : "the review gave no row for it";
}

// One line per run that lost a row, saying which kind of failure: a provider
// outage and a row the checks refused look the same from the outside.
export function logLostRows(event, run, handles, turnError) {
  const lost = handles.filter((handle) => !run.valid.has(handle));
  if (!lost.length) return;
  const handleSet = new Set(handles);
  const otherProblems = (Array.isArray(run.problems) ? run.problems : [])
    .filter((entry) => !handleSet.has(entry.key))
    .slice(0, 6)
    .map((entry) => ({
      key: entry.key ?? null,
      problem: clampText(stripInternalIds(redactSecrets(entry.problem)), 200)
    }));
  try {
    console.error(JSON.stringify({
      event,
      attempts: run.attempts ?? 0,
      error: turnError,
      ...((run.attempts ?? 0) === 0 && !turnError ? { detail: "model-replied-without-submit-tool" } : {}),
      refused: lost.map((handle) => ({ handle, problems: refusedProblems(run, handle).slice(0, 3) })),
      ...(otherProblems.length ? { otherProblems } : {})
    }));
  } catch { /* logging never blocks */ }
}
