// Strategic Project Charters shared across Hub, Mac, and iOS.
//
// Each project in organization.projects[] may carry an optional `charter`
// capturing how the owner thinks about, measures, executes, and gates work on
// that initiative. Pure, deterministic, secret-redacted, and bounded so it can
// be injected cleanly into Supervisor guidance and worker prompts.

import { clampText, redactSecrets } from "./contracts.js";

export const CHARTER_MODES = Object.freeze(["continuous_iteration", "milestone_ship", "ongoing_ops"]);
export const CHARTER_CADENCES = Object.freeze(["daily", "weekly"]);

export const CHARTER_SHORTHAND_KEYS = Object.freeze([
  "mode",
  "objective",
  "strategy",
  "successCriteria",
  "metrics",
  "safeAutonomy",
  "approvalGates",
  "cadence",
  "lastScorecardAt"
]);

const CONTINUOUS_ITERATION_RE =
  /\b(?:seo|ai[- ]?seo|paid\s+ads?|google\s+ads?|meta\s+ads?|ad\s+campaigns?|ads|youtube|social\s+media|social|growth|iterat(?:e|ed|es|ing|ion|ive)|rank\s*#?1|ranking|variants?|optimi[sz](?:e|ed|es|ing|ation)|a\/b\s*tests?|experiments?|flywheel)\b/i;

const MILESTONE_SHIP_RE =
  /\b(?:ship(?:ping|ped|s)?|submit(?:ting|ted|s)?|submission|launch(?:ing|ed|es)?|release(?:s|d|ing)?|review|fix(?:es|ing|ed)?|migrat(?:e|ed|es|ing|ion)|recorder|deliverables?|customer\s+deliverables?|rollout|cutover|milestone)\b/i;

const PRIORITY_RANK = Object.freeze({ asap: 3, critical: 3, high: 2, normal: 1, low: 0 });

const CHARTER_GUIDANCE_NOTE =
  "Note: If the owner asks about a project without a charter or with unclear success criteria, ask 1–2 concise strategic questions and save the charter via fleet_organize_project.";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function cleanMode(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return CHARTER_MODES.includes(normalized) ? normalized : null;
}

function cleanCadence(value) {
  if (value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  return CHARTER_CADENCES.includes(normalized) ? normalized : undefined;
}

function cleanIso(value) {
  if (value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function cleanString(value, maxChars) {
  if (value === null || value === "") return null;
  if (typeof value !== "string") return null;
  const cleaned = clampText(redactSecrets(value.trim()), maxChars);
  return cleaned || null;
}

function cleanStringList(value, maxItems, maxChars) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const cleaned = clampText(redactSecrets(entry.trim()), maxChars);
    if (!cleaned) continue;
    const dedupeKey = cleaned.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function inferCharterMode({ name = "", goal = "", strategy = "", mode = null } = {}) {
  const explicit = cleanMode(mode);
  if (explicit) return explicit;
  const haystack = [name, goal, strategy]
    .filter((part) => typeof part === "string" && part.trim())
    .join(" ");
  if (haystack && CONTINUOUS_ITERATION_RE.test(haystack)) return "continuous_iteration";
  if (haystack && MILESTONE_SHIP_RE.test(haystack)) return "milestone_ship";
  return "ongoing_ops";
}

export function extractCharterInput(src) {
  if (!isObject(src)) return { hasCharter: false, charter: undefined };
  if (src.charter === null) return { hasCharter: true, charter: null };
  const nested = isObject(src.charter) ? src.charter : null;
  const shorthand = {};
  let hasShorthand = false;
  for (const key of CHARTER_SHORTHAND_KEYS) {
    if (src[key] !== undefined) {
      shorthand[key] = src[key];
      hasShorthand = true;
    }
  }
  if (!nested && !hasShorthand) {
    return { hasCharter: false, charter: undefined };
  }
  return {
    hasCharter: true,
    charter: {
      ...(nested ?? {}),
      ...shorthand
    }
  };
}

function hasMeaningfulCharterFields(obj) {
  if (!isObject(obj)) return false;
  if (cleanMode(obj.mode)) return true;
  if (cleanString(obj.objective, 400)) return true;
  if (cleanString(obj.strategy, 800)) return true;
  if (cleanStringList(obj.successCriteria, 8, 200).length > 0) return true;
  if (cleanStringList(obj.metrics, 8, 120).length > 0) return true;
  if (cleanStringList(obj.safeAutonomy, 8, 200).length > 0) return true;
  if (cleanStringList(obj.approvalGates, 8, 200).length > 0) return true;
  if (cleanCadence(obj.cadence)) return true;
  if (cleanIso(obj.lastScorecardAt)) return true;
  return false;
}

function hasAnyCharterKey(obj) {
  if (!isObject(obj)) return false;
  return CHARTER_SHORTHAND_KEYS.some((key) => hasOwn(obj, key) && obj[key] !== undefined);
}

export function normalizeProjectCharter(
  raw,
  { existing = null, fallbackGoal = null, projectName = "", nowIso = new Date().toISOString() } = {}
) {
  if (raw === null) return null;

  const existingObj = isObject(existing) ? existing : null;
  const rawObj = isObject(raw) ? raw : null;
  const rawHasMeaningful = hasMeaningfulCharterFields(rawObj);
  const rawHasUpdateKey = hasAnyCharterKey(rawObj);

  if (!existingObj && !rawHasMeaningful) {
    return null;
  }

  const objective = rawObj && hasOwn(rawObj, "objective") && rawObj.objective !== undefined
    ? cleanString(rawObj.objective, 400)
    : (existingObj && hasOwn(existingObj, "objective") && existingObj.objective !== undefined
      ? cleanString(existingObj.objective, 400)
      : cleanString(fallbackGoal, 400));

  const strategy = rawObj && hasOwn(rawObj, "strategy") && rawObj.strategy !== undefined
    ? cleanString(rawObj.strategy, 800)
    : cleanString(existingObj?.strategy, 800);

  const successCriteria = rawObj && hasOwn(rawObj, "successCriteria") && rawObj.successCriteria !== undefined
    ? (rawObj.successCriteria === null ? [] : cleanStringList(rawObj.successCriteria, 8, 200))
    : cleanStringList(existingObj?.successCriteria, 8, 200);

  const metrics = rawObj && hasOwn(rawObj, "metrics") && rawObj.metrics !== undefined
    ? (rawObj.metrics === null ? [] : cleanStringList(rawObj.metrics, 8, 120))
    : cleanStringList(existingObj?.metrics, 8, 120);

  const safeAutonomy = rawObj && hasOwn(rawObj, "safeAutonomy") && rawObj.safeAutonomy !== undefined
    ? (rawObj.safeAutonomy === null ? [] : cleanStringList(rawObj.safeAutonomy, 8, 200))
    : cleanStringList(existingObj?.safeAutonomy, 8, 200);

  const approvalGates = rawObj && hasOwn(rawObj, "approvalGates") && rawObj.approvalGates !== undefined
    ? (rawObj.approvalGates === null ? [] : cleanStringList(rawObj.approvalGates, 8, 200))
    : cleanStringList(existingObj?.approvalGates, 8, 200);

  const existingCadence = cleanCadence(existingObj?.cadence) ?? null;
  let cadence = existingCadence;
  if (rawObj && hasOwn(rawObj, "cadence") && rawObj.cadence !== undefined) {
    const parsedCadence = cleanCadence(rawObj.cadence);
    if (parsedCadence !== undefined) cadence = parsedCadence;
  }

  const existingScorecardAt = cleanIso(existingObj?.lastScorecardAt) ?? null;
  let lastScorecardAt = existingScorecardAt;
  if (rawObj && hasOwn(rawObj, "lastScorecardAt") && rawObj.lastScorecardAt !== undefined) {
    const parsedScorecard = cleanIso(rawObj.lastScorecardAt);
    if (parsedScorecard !== undefined) lastScorecardAt = parsedScorecard;
  }

  const explicitMode = cleanMode(rawObj?.mode) ?? cleanMode(existingObj?.mode);
  const mode = explicitMode ?? inferCharterMode({
    name: projectName,
    goal: objective ?? fallbackGoal ?? "",
    strategy: strategy ?? ""
  });

  const resolvedNow = cleanIso(nowIso) ?? new Date().toISOString();
  let updatedAt;
  if (!existingObj) {
    updatedAt = cleanIso(rawObj?.updatedAt) ?? resolvedNow;
  } else if (rawObj && rawHasUpdateKey) {
    updatedAt = resolvedNow;
  } else {
    updatedAt = cleanIso(existingObj.updatedAt) ?? resolvedNow;
  }

  return {
    mode,
    objective,
    strategy,
    successCriteria,
    metrics,
    safeAutonomy,
    approvalGates,
    cadence,
    lastScorecardAt,
    updatedAt
  };
}

function deadlineMsOf(value) {
  if (typeof value !== "string" || !value.trim()) return Number.POSITIVE_INFINITY;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

export function formatProjectChartersContext(projects = [], { maxProjects = 18, maxChars = 3600 } = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const chartered = list.filter((p) => isObject(p) && isObject(p.charter) && typeof p.name === "string" && p.name.trim());
  if (!chartered.length || !(maxChars > 0)) return "";

  const sorted = [...chartered].sort((a, b) => {
    const pinDiff = Number(b.pinned === true) - Number(a.pinned === true);
    if (pinDiff !== 0) return pinDiff;
    const prioA = PRIORITY_RANK[String(a.priority ?? "normal").toLowerCase()] ?? 1;
    const prioB = PRIORITY_RANK[String(b.priority ?? "normal").toLowerCase()] ?? 1;
    if (prioB !== prioA) return prioB - prioA;
    const dueDiff = deadlineMsOf(a.deadlineAt) - deadlineMsOf(b.deadlineAt);
    if (dueDiff !== 0) return dueDiff;
    return String(a.name).localeCompare(String(b.name));
  });

  const capProjects = Math.max(1, Number(maxProjects) || 18);
  const header = "[Project Strategic Charters]";
  const footer = CHARTER_GUIDANCE_NOTE;
  const reserved = header.length + 1 + footer.length + 1;
  if (maxChars <= reserved) {
    return clampText(`${header}\n${footer}`, maxChars);
  }

  const lines = [header];
  let used = header.length;
  const budgetForLines = maxChars - footer.length - 1;

  for (const proj of sorted.slice(0, capProjects)) {
    const c = proj.charter;
    const name = clampText(redactSecrets(proj.name.trim()), 80);
    const mode = cleanMode(c.mode) ?? inferCharterMode({ name, goal: c.objective ?? proj.goal ?? "", strategy: c.strategy ?? "" });
    const priority = typeof proj.priority === "string" && proj.priority.trim() ? proj.priority.trim().toLowerCase() : "normal";
    const dueIso = cleanIso(proj.deadlineAt);
    const cadence = cleanCadence(c.cadence);
    const metaParts = [
      mode,
      priority,
      ...(dueIso ? [`due ${dueIso.slice(0, 10)}`] : []),
      ...(cadence ? [cadence] : [])
    ];

    const goal = cleanString(c.objective ?? proj.goal, 140);
    const strategy = cleanString(c.strategy, 180);
    const criteria = cleanStringList(c.successCriteria, 4, 90);
    const metrics = cleanStringList(c.metrics, 5, 60);
    const safeAutonomy = cleanStringList(c.safeAutonomy, 4, 80);
    const approvalGates = cleanStringList(c.approvalGates, 4, 80);

    const detailParts = [];
    if (goal) detailParts.push(`Goal: ${goal}`);
    if (strategy) detailParts.push(`Strategy: ${strategy}`);
    if (criteria.length) detailParts.push(`Success: ${clampText(criteria.join("; "), 140)}`);
    if (metrics.length) detailParts.push(`Metrics: ${clampText(metrics.join(", "), 110)}`);
    if (safeAutonomy.length) detailParts.push(`Safe autonomy: ${clampText(safeAutonomy.join("; "), 130)}`);
    if (approvalGates.length) detailParts.push(`Gates: ${clampText(approvalGates.join("; "), 130)}`);

    const line = `- **${name}** [${metaParts.join(" | ")}]${detailParts.length ? `: ${detailParts.join(" | ")}` : ""}`;
    if (used + 1 + line.length > budgetForLines) {
      if (lines.length === 1) {
        const remaining = budgetForLines - used - 1;
        if (remaining > 20) {
          lines.push(clampText(line, remaining));
          used += 1 + lines[lines.length - 1].length;
        }
      }
      break;
    }
    lines.push(line);
    used += 1 + line.length;
  }

  if (lines.length === 1) return "";
  lines.push(footer);
  const result = lines.join("\n");
  return result.length <= maxChars ? result : `${result.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function formatCharterHeaderForWorker(project) {
  if (!isObject(project)) return "";
  const charter = isObject(project.charter) ? project.charter : null;
  const name = clampText(redactSecrets(String(project.name ?? "").trim()), 80);
  const goal = cleanString(charter?.objective ?? project.goal, 180);
  const strategy = cleanString(charter?.strategy, 200);
  const successCriteria = cleanStringList(charter?.successCriteria, 5, 90);
  const metrics = cleanStringList(charter?.metrics, 5, 60);
  const safeAutonomy = cleanStringList(charter?.safeAutonomy, 5, 90);
  const approvalGates = cleanStringList(charter?.approvalGates, 5, 90);
  const explicitMode = cleanMode(charter?.mode);

  const hasContent = Boolean(
    explicitMode
    || goal
    || strategy
    || successCriteria.length
    || metrics.length
    || safeAutonomy.length
    || approvalGates.length
  );
  if (!hasContent) return "";

  const displayName = name || "Project";
  const mode = explicitMode ?? inferCharterMode({ name: displayName, goal: goal ?? "", strategy: strategy ?? "" });
  const lines = [`[Project Charter: ${displayName} (${mode})]`];
  if (goal) lines.push(`Goal: ${goal}`);
  if (successCriteria.length) lines.push(`Success criteria: ${clampText(successCriteria.join("; "), 140)}`);
  if (strategy) lines.push(`Strategy: ${strategy}`);
  if (metrics.length) lines.push(`Metrics: ${clampText(metrics.join(", "), 100)}`);
  if (safeAutonomy.length) lines.push(`Safe autonomy: ${clampText(safeAutonomy.join("; "), 130)}`);
  if (approvalGates.length) lines.push(`Hard approval gates: ${clampText(approvalGates.join("; "), 130)}`);

  const MAX_HEADER_CHARS = 700;
  let joined = lines.join("\n");
  if (joined.length <= MAX_HEADER_CHARS) return joined;

  const trimmed = [lines[0]];
  let used = lines[0].length;
  for (let i = 1; i < lines.length; i += 1) {
    const next = lines[i];
    if (used + 1 + next.length <= MAX_HEADER_CHARS) {
      trimmed.push(next);
      used += 1 + next.length;
    } else {
      const remaining = MAX_HEADER_CHARS - used - 1;
      if (remaining >= 24) {
        trimmed.push(clampText(next, remaining));
      }
      break;
    }
  }
  joined = trimmed.join("\n");
  return joined.length <= MAX_HEADER_CHARS ? joined : `${joined.slice(0, MAX_HEADER_CHARS - 1).trimEnd()}…`;
}
