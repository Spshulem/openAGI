// Structured user-task triage for the 4-tab Today / Inbox split:
//   - "inbox":        blocked OR due today/overdue action/decision asks
//   - "today_decide": non-urgent, undated decision asks ("Decide whether…")
//   - "today_errand": personal errands/chores/follow-ups
//
// Always safe with model off: deterministic fallback runs synchronously, and
// optional model classification (reusing review.js strict JSON helpers) can
// NEVER promote an undated, unblocked task into "inbox".
import { stripNulls, toCodexStrictSchema } from "./fleet/review.js";

export const TASK_TRIAGE_CATEGORIES = Object.freeze(["inbox", "today_decide", "today_errand"]);

export const TASK_TRIAGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "category", "reason"],
        properties: {
          id: { type: "string" },
          category: { type: "string", enum: ["inbox", "today_decide", "today_errand"] },
          reason: { type: "string" }
        }
      }
    }
  }
};

export const TASK_TRIAGE_SCHEMA_CODEX = toCodexStrictSchema(TASK_TRIAGE_SCHEMA);

const DECIDE_RE = /\b(decide|choose|pick(?!\s+up\b)|select|whether to|should (?:i|we)|review whether|approve|grant access|confirm|weigh in|sign off|greenlight)\b/i;
const BLOCKER_WORDS_RE = /\b(blocked|blocking|waiting on|urgent|asap|grant access|unblock|needs approval|cannot proceed|can't proceed)\b/i;

function endOfDayMs(nowMs) {
  const d = new Date(nowMs);
  d.setHours(23, 59, 59, 999);
  return d.getTime();
}

export function isTaskBlocked(task) {
  if (!task || typeof task !== "object") return false;
  const status = String(task.status ?? "").toLowerCase();
  if (status === "blocked" || status === "waiting") return true;
  if (task.waitingOn || task.sourceMeta?.blockedReason || task.sourceMeta?.awaitingReview) return true;
  if (Array.isArray(task.dependsOn) && task.dependsOn.length > 0 && status !== "completed" && status !== "cancelled") {
    return true;
  }
  const text = `${task.title ?? ""} ${task.description ?? ""}`;
  return BLOCKER_WORDS_RE.test(text);
}

export function isTaskDueSoon(task, nowMs = Date.now()) {
  if (!task?.dueDate) return false;
  const raw = String(task.dueDate).trim();
  if (!raw) return false;
  // Date-only YYYY-MM-DD compares against local end of day.
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? Date.parse(`${raw}T23:59:59.999`)
    : Date.parse(raw);
  if (!Number.isFinite(parsed)) return false;
  return parsed <= endOfDayMs(nowMs);
}

export function classifyUserTaskDeterministic(task, { now = Date.now() } = {}) {
  const text = `${task?.title ?? ""} ${task?.description ?? ""}`.trim();
  const blocked = isTaskBlocked(task);
  const dueSoon = isTaskDueSoon(task, now);
  const looksLikeDecision = DECIDE_RE.test(text) || Boolean(task?.tags?.some((t) => /^decide$/i.test(String(t))));

  if (blocked && (looksLikeDecision || task?.sourceMeta?.threadKey || task?.sourceMeta?.questionId)) {
    return { triageCategory: "inbox", triageReason: "Blocked decision waiting on you" };
  }
  if (blocked) {
    return { triageCategory: "inbox", triageReason: "Blocked and needs your action" };
  }
  if (dueSoon && looksLikeDecision) {
    return { triageCategory: "inbox", triageReason: "Due today and needs a decision" };
  }
  if (looksLikeDecision) {
    return { triageCategory: "today_decide", triageReason: "Undated decision — review when ready" };
  }
  return { triageCategory: "today_errand", triageReason: "Personal task" };
}

export async function classifyUserTasks(tasks, { runModel = null, now = Date.now() } = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const baseById = new Map();
  for (const task of list) {
    if (!task?.id) continue;
    baseById.set(task.id, classifyUserTaskDeterministic(task, { now }));
  }

  if (typeof runModel === "function" && list.length > 0) {
    const compact = list.slice(0, 60).map((t) => ({
      id: t.id,
      title: String(t.title ?? "").slice(0, 160),
      description: String(t.description ?? "").slice(0, 240),
      status: t.status ?? "pending",
      dueDate: t.dueDate ?? null,
      blocked: isTaskBlocked(t),
      dueSoon: isTaskDueSoon(t, now)
    }));
    try {
      const raw = await runModel({
        schema: TASK_TRIAGE_SCHEMA,
        codexSchema: TASK_TRIAGE_SCHEMA_CODEX,
        prompt: [
          "Classify each personal user task into exactly one category:",
          "- inbox: ONLY if blocked OR due today/overdue and needs your decision/action right now.",
          "- today_decide: non-urgent, undated decision (e.g. 'Decide whether to answer a marketer').",
          "- today_errand: personal chore, errand, or reminder.",
          JSON.stringify(compact)
        ].join("\n")
      });
      const parsed = stripNulls(typeof raw === "string" ? JSON.parse(raw) : raw);
      const taskById = new Map(list.map((t) => [t.id, t]));
      for (const row of Array.isArray(parsed?.items) ? parsed.items : []) {
        if (!row?.id || !taskById.has(row.id)) continue;
        let cat = TASK_TRIAGE_CATEGORIES.includes(row.category) ? row.category : null;
        if (!cat) continue;
        const t = taskById.get(row.id);
        // Hard invariant: never promote an unblocked, undated task into Inbox.
        if (cat === "inbox" && !isTaskBlocked(t) && !isTaskDueSoon(t, now)) {
          cat = "today_decide";
        }
        baseById.set(row.id, {
          triageCategory: cat,
          triageReason: String(row.reason ?? "").trim().slice(0, 160) || baseById.get(row.id).triageReason
        });
      }
    } catch {
      // Fail open to deterministic triage.
    }
  }

  return list.map((task) => {
    const info = baseById.get(task?.id) ?? classifyUserTaskDeterministic(task, { now });
    return { ...task, triageCategory: info.triageCategory, triageReason: info.triageReason };
  });
}
