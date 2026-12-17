// Stand-ins for the Supervisor's check-in review turn, so a test drives the
// real candidate selection, submission check, guarded post and ledger without
// a model. Pass `echoCheckinTurn()` as the supervisor's `deps.checkinTurn`.
import { stripInternalIds } from "../../src/fleet/decision-context.js";

const firstSentences = (value, max) => {
  const clean = stripInternalIds(String(value ?? "")).replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
  return end > 40 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(" "))}.`;
};

// An "ask" row that restates the candidate's own decision context: every
// recorded option kept, the agent's recorded recommendation kept as the
// agent's. What a careful review would submit when it changes nothing.
export function echoAskRow({ handle, ctx, expect }) {
  return {
    key: handle,
    verdict: "ask",
    reason: "The agent's last message asks this and nothing in the evidence answers it.",
    item: {
      title: firstSentences(ctx?.itemName || "Decision", 120),
      what: firstSentences(ctx?.goal || ctx?.assignment || ctx?.itemName || "Work in progress.", 220),
      status: firstSentences(ctx?.status || ctx?.blocked || "Waiting on the owner.", 220),
      decision: firstSentences(ctx?.decision || "Decide.", 220),
      options: expect.requiredOptions.map((option) => ({
        label: option.label,
        consequence: option.consequence ? firstSentences(option.consequence, 160) : "not stated"
      })),
      recommendation: expect.recordedRecommendation ? { by: "agent" } : { by: "none" }
    }
  };
}

// `rows`: per handle (or a function of the candidate), an object merged over
// { key } to submit instead of the echo row, or null to submit no row for it.
// `calls` collects what each turn was handed.
export function echoCheckinTurn({ rows = null, calls = [], results = [] } = {}) {
  return async (turn) => {
    calls.push(turn);
    const submitted = turn.candidates.map((candidate) => {
      const override = typeof rows === "function" ? rows(candidate) : rows?.[candidate.handle];
      if (override === null) return null;
      return override ? { key: candidate.handle, ...override } : echoAskRow(candidate);
    }).filter(Boolean);
    const result = turn.submit(submitted);
    results.push(result);
    return result;
  };
}

// A check-in works from a finished scan. A test that puts its questions
// straight into the store says here that the scan has happened.
export function markScanned(sup, at = sup.now()) {
  sup.lastTickAt = new Date(at).toISOString();
  return sup;
}

// A stub hub's answer when a paired node asks whether it keeps the composer
// mark (FleetSupervisor.hubKeepsComposerMark); null for any other request,
// so a stub writes `hubKeepsMarkReply(init) ?? <its own answer>`.
export function hubKeepsMarkReply(init) {
  let body = null;
  try { body = JSON.parse(init?.body ?? "null"); } catch { return null; }
  if (body?.probe !== true) return null;
  return { ok: true, status: 200, json: async () => ({ ok: true, appended: [], keeps: ["composedBy"] }) };
}

// What production does across a scan and the next "Supervisor check-in" run.
export async function scanThenCheckin(sup, { job = null } = {}) {
  const snapshot = await sup._tick("timer");
  const checkin = await sup.runScheduledCheckin({ job });
  return { snapshot, checkin };
}
