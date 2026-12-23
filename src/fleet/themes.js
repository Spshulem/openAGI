// Project -> Theme/Workstream clustering, Paseo native workspace label sync,
// Scoped Project Supervisor hierarchy, and Manager-Level Goal Dispatch
// ("Go work on <feature> in <project>").

import path from "node:path";
import { SUPERVISOR_PREFIX, VERIFY_DISPATCH_OUTCOME, blockedDispatchNextStep, clampText, isThreadKey, parsePaseoThreadKey, redactSecrets, shortHash } from "./contracts.js";
import {
  buildLaunchDescriptor,
  evaluateSessionRoutability,
  findReusableSession,
  listWorkspaces,
  readChatTranscript,
  reconcileRecentAmbiguousLaunch,
  resolveCodingDeps,
  resolveSessionSpawnLocation,
  startPaseoSession
} from "./coordinator.js";
import { listCodingFleetThreads } from "./sources/coding.js";
import { searchFleet } from "./search.js";
import { DEFAULT_DECISIONS_MODEL, DEFAULT_DECISIONS_TIMEOUT_MS, DEFAULT_DECISIONS_URL, matchGoalWithDecisions } from "./decisions-gate.js";
import { hostApi, isLocalPaseoUrl, withPaseo } from "./sources/paseo.js";
import { describeSchedule } from "../scheduled-prompt.js";
import {
  DEFAULT_PROJECT_ALIASES,
  canonicalizeProjectName,
  isGarbageProjectName,
  isJunkProjectName,
  normalizeProjectAlias
} from "./project-normalize.js";

export { DEFAULT_PROJECT_ALIASES, canonicalizeProjectName, isGarbageProjectName, normalizeProjectAlias };

const PROJECT_PRIORITY_RANK = Object.freeze({ asap: 3, critical: 3, high: 2, normal: 1, low: 0 });

function projectPriorityRank(raw) {
  return PROJECT_PRIORITY_RANK[String(raw ?? "normal").trim().toLowerCase()] ?? 1;
}

function textMatchesPattern(haystack, rawMatcher) {
  const m = String(rawMatcher ?? "").trim();
  if (!m || !haystack) return false;
  const hay = String(haystack);
  if (/^#\d+$/.test(m)) {
    const escaped = m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^\\w])${escaped}(?!\\d)`, "i").test(hay);
  }
  const escaped = m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (/^[a-z0-9]/i.test(m) && /[a-z0-9]$/i.test(m)) {
    return new RegExp(`\\b${escaped}\\b`, "i").test(hay);
  }
  return hay.toLowerCase().includes(m.toLowerCase());
}

function sessionMatchesProjectMatchers(session, matchers = []) {
  if (!Array.isArray(matchers) || !matchers.length || !session) return false;
  const hay = [
    session.title,
    session.branch,
    session.snippet,
    session.cwd,
    session.workspace,
    ...(Array.isArray(session.prRefs) ? session.prRefs : [])
  ].filter(Boolean).join("\n");
  return matchers.some((m) => textMatchesPattern(hay, m));
}

function activeWorkMatchesProject(item, ws) {
  if (!item || !ws) return false;
  const itemProjSlug = slugify(item.project || "");
  const itemCustSlug = slugify(item.customer || "");
  if (itemProjSlug && itemProjSlug === ws.id) return true;
  if (itemCustSlug && itemCustSlug === ws.id) return true;
  if (Array.isArray(ws.matchers) && ws.matchers.length) {
    const hay = [item.project, item.customer, item.theme, item.goal, item.prRef, item.nextAction].filter(Boolean).join("\n");
    return ws.matchers.some((m) => textMatchesPattern(hay, m));
  }
  return false;
}

function cronJobMatchesProject(job, ws) {
  if (!job || job.task !== "prompt" || !ws) return false;
  const jobProjSlug = slugify(job.input?.project || "");
  if (jobProjSlug && jobProjSlug === ws.id) return true;
  const hay = `${job.name ?? ""}\n${job.input?.prompt ?? ""}`;
  if (Array.isArray(ws.matchers) && ws.matchers.length) {
    if (ws.matchers.some((m) => textMatchesPattern(hay, m))) return true;
  }
  return Boolean(ws.name && ws.name.length >= 3 && textMatchesPattern(hay, ws.name));
}

function formatDeadlineShort(iso) {
  const ms = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

// Valid Paseo WorkspaceLabelColor enum values from `@getpaseo/protocol`.
export const PASEO_LABEL_COLORS = Object.freeze([
  "sky",
  "emerald",
  "violet",
  "amber",
  "orange",
  "pink",
  "indigo",
  "teal",
  "blue",
  "red"
]);

// trackWork clamps dedupe keys to 160 characters. Bound each readable slug so
// the digest (which carries the full project/theme/goal/dispatch identity)
// always survives: 9 + 60 + 1 + 60 + 1 + 16 = 147.
const DISPATCH_KEY_SLUG_MAX = 60;

export function dispatchDedupeKey(project, theme, goal, dispatchId = "") {
  const slug = (value) => (String(value ?? "general").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "general")
    .slice(0, DISPATCH_KEY_SLUG_MAX).replace(/-+$/g, "") || "general";
  const digest = shortHash(JSON.stringify([String(project ?? ""), String(theme ?? ""), String(goal ?? ""), String(dispatchId ?? "")]));
  return `dispatch:${slug(project)}:${slug(theme)}:${digest}`;
}

const THEME_RULES = [
  {
    name: "Audio, Video & Capture",
    color: "sky",
    pattern: /\b(audio|video|record(?:er|ing)?|mic(?:rophone)?|capture|call[- ]?detect|screen[- ]?capture|transcri(?:be|pt|ption)|whisper|speaker|diariz|stream[- ]?upload|bot[- ]?join|media[- ]?track)\b/i
  },
  {
    name: "Mobile (iOS & Android)",
    color: "violet",
    pattern: /\b(ios|android|mobile|swift(?:ui)?|xcode|apk|react[- ]?native|capacitor|iphone|ipad|kotlin|testflight|watchos)\b/i
  },
  {
    name: "Sales, CRM & Signals",
    color: "emerald",
    pattern: /\b(crm|hubspot|salesforce|attio|deal|pipeline|sales|signal|meddic|prospect|account[- ]?exec|coaching|battlecard|win[- ]?loss|objection)\b/i
  },
  {
    name: "Search, SEO & Citations",
    color: "amber",
    pattern: /\b(seo|citation|strictly|serp|ranking|keyword|backlink|crawl|index(?:ing|er)|aeo|geo|perplexity|search[- ]?visibility|schema[- ]?markup|sitemap)\b/i
  },
  {
    name: "AI Agents & Supervisor",
    color: "indigo",
    pattern: /\b(agent|supervisor|bob|llm|prompt|rag|embedding|decisions|autonomous|orchestrat|subagent|fleet|model[- ]?router|chat[- ]?assistant)\b/i
  },
  {
    name: "Reports, Docs & Summaries",
    color: "teal",
    pattern: /\b(report|summary|summaries|digest|brief|prd|notetaker|template|export|slide|deck|transcript[- ]?view|recap)\b/i
  },
  {
    name: "Integrations & Webhooks",
    color: "orange",
    pattern: /\b(mcp|slack|linear|jira|notion|zapier|webhook|oauth|calendar|zoom|teams|google[- ]?meet|sync|connector)\b/i
  },
  {
    name: "Billing, Auth & Permissions",
    color: "pink",
    pattern: /\b(billing|stripe|subscription|seat|pricing|invoice|auth|sso|saml|rbac|permission|workspace[- ]?access|login|onboarding[- ]?gate)\b/i
  },
  {
    name: "Release, Packaging & QA",
    color: "amber",
    pattern: /\b(release|notariz|dmg|installer|auto[- ]?update|sparkle|electron[- ]?builder|changelog|version[- ]?bump|e2e|playwright|qa|smoke[- ]?test)\b/i
  },
  {
    name: "Infrastructure & CI",
    color: "blue",
    pattern: /\b(infra|ci|cd|github[- ]?actions|workflow|docker|k8s|terraform|redis|postgres|prisma|migration|queue|worker|latency|cache|buildbot|deploy)\b/i
  },
  {
    name: "UI, UX & Frontend",
    color: "violet",
    pattern: /\b(ui|ux|sidebar|modal|drawer|layout|theme|dark[- ]?mode|table|filter|navigation|component|css|tailwind|chart|dashboard)\b/i
  }
];

const IGNORED_PASEO_LABELS = new Set(["history", "imported", "imported history", "default", "misc"]);

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "work", "working",
  "make", "please", "can", "you", "hey", "let", "lets", "go", "get", "check", "see",
  "what", "whats", "left", "need", "needs", "want", "wanna", "thing", "stuff", "chat",
  "session", "agent", "project", "workspace", "update", "fix", "add", "build", "create",
  "start", "new", "existing", "current", "currently", "there", "here", "have", "has",
  "about", "inside", "also", "just", "like", "out", "right", "now"
]);

function slugify(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "general";
}

function deterministicColor(name) {
  let hash = 0;
  const str = String(name ?? "");
  for (let i = 0; i < str.length; i += 1) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return PASEO_LABEL_COLORS[Math.abs(hash) % PASEO_LABEL_COLORS.length];
}

function resolveProjectAlias(name, projectAliases = null) {
  return normalizeProjectAlias(name, projectAliases);
}

function displayProjectLabel(projectName, projectAliases = null) {
  const clean = String(projectName ?? "").trim();
  if (!clean) return "Workspace";
  return resolveProjectAlias(clean, projectAliases);
}

function sameProjectGroup(groupPrefix, projectName, projectAliases = null) {
  const g = resolveProjectAlias(groupPrefix, projectAliases).toLowerCase().replace(/[^a-z0-9]/g, "");
  const p = resolveProjectAlias(projectName, projectAliases).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!g || !p) return false;
  return g === p;
}

function mergedProjectAliases(supervisor) {
  const fromConfig = supervisor?.config?.projectAliases && typeof supervisor.config.projectAliases === "object"
    ? supervisor.config.projectAliases
    : null;
  const fromOrg = supervisor?.store?.organization?.()?.projectAliases;
  const out = {};
  if (fromConfig) {
    for (const [k, v] of Object.entries(fromConfig)) {
      if (k && v) out[String(k).toLowerCase()] = String(v);
    }
  }
  if (fromOrg && typeof fromOrg === "object") {
    for (const [k, v] of Object.entries(fromOrg)) {
      if (k && v) out[String(k).toLowerCase()] = String(v);
    }
  }
  return Object.keys(out).length ? out : null;
}

export function inferSessionTheme(session = {}, projectName = "", { projectAliases = null } = {}) {
  const rawLabels = Array.isArray(session?.paseoLabels) ? session.paseoLabels : [];
  for (const raw of rawLabels) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed || IGNORED_PASEO_LABELS.has(trimmed.toLowerCase())) continue;
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx > 0) {
      const prefix = trimmed.slice(0, slashIdx).trim();
      const suffix = trimmed.slice(slashIdx + 1).trim();
      if (suffix && !IGNORED_PASEO_LABELS.has(suffix.toLowerCase())) {
        // Ignore cross-project Paseo labels (e.g. "BuildBetter/Smart Tags" on a
        // session grouped under "#openAGI") so foreign themes never bleed into
        // the wrong project sidebar.
        if (projectName && !sameProjectGroup(prefix, projectName, projectAliases)) {
          continue;
        }
        return {
          name: suffix,
          color: deterministicColor(suffix),
          source: "paseo-label",
          rawLabel: trimmed
        };
      }
    }
    return {
      name: trimmed,
      color: deterministicColor(trimmed),
      source: "paseo-label",
      rawLabel: trimmed
    };
  }

  const primaryText = [session?.title, session?.workspace].filter(Boolean).join(" ");
  const secondaryText = [session?.cwd, ...(session?.prRefs ?? []), session?.snippet].filter(Boolean).join(" ");

  let bestRule = null;
  let bestScore = 0;
  for (const rule of THEME_RULES) {
    let score = 0;
    const pMatches = primaryText.match(new RegExp(rule.pattern.source, "gi"));
    const sMatches = secondaryText.match(new RegExp(rule.pattern.source, "gi"));
    if (pMatches) score += pMatches.length * 3;
    if (sMatches) score += sMatches.length;
    if (score > bestScore) {
      bestScore = score;
      bestRule = rule;
    }
  }

  if (bestRule && bestScore > 0) {
    return {
      name: bestRule.name,
      color: bestRule.color,
      source: "auto",
      rawLabel: null
    };
  }

  return {
    name: "General & Standalone",
    color: "sky",
    source: "auto",
    rawLabel: null
  };
}

// Attention has precedence over live session activity. A workspace can have
// running agents while one of its owner questions is still open; that state is
// a decision waiting on the owner, not merely Active work.
export function deriveProjectStatus({ needsYouCount = 0, errorCount = 0, ciFailing = 0, prReady = 0, running = 0, stalled = false, idleHours = null, openPrs = 0, activeGoals = 0 } = {}) {
  if (needsYouCount > 0) return { status: "needs-you", statusLabel: `Needs You (${needsYouCount})` };
  if (errorCount > 0) return { status: "error", statusLabel: `Errored (${errorCount})` };
  if (ciFailing > 0) return { status: "ci-failing", statusLabel: `CI Failing (${ciFailing} PR${ciFailing === 1 ? "" : "s"})` };
  if (prReady > 0) return { status: "pr-ready", statusLabel: `PR Ready (${prReady})` };
  if (running > 0) return { status: "active", statusLabel: `Active (${running} running)` };
  if (stalled) return { status: "stalled", statusLabel: idleHours !== null && idleHours > 0 ? `Stalled (${idleHours}h idle)` : "Stalled" };
  if (openPrs > 0 || activeGoals > 0) return { status: "monitoring", statusLabel: openPrs > 0 ? `${openPrs} open PR${openPrs === 1 ? "" : "s"}` : `${activeGoals} active goal${activeGoals === 1 ? "" : "s"}` };
  return { status: "idle", statusLabel: "Quiet" };
}

export async function buildFleetHierarchy(supervisor, { project = null, includeArchived = false, limit = 40, refresh = false, factory = null } = {}) {
  const wsResult = await listWorkspaces(supervisor, {
    query: project ? String(project).trim() : "",
    includeArchived: Boolean(includeArchived),
    limit,
    maxSessionsPerWorkspace: 120,
    preferCache: refresh !== true,
    live: refresh === true ? true : null,
    factory
  });

  const state = supervisor?.getState?.() ?? {};
  const org = supervisor?.store?.organization?.() ?? { projects: [], threadAssignments: {} };
  const projectAliases = mergedProjectAliases(supervisor);
  const threadAssignments = org.threadAssignments ?? {};
  const openCards = (Array.isArray(state.cards) ? state.cards : []).filter((c) => c?.needsYou !== false);
  // A live owner question is the source of truth for attention. Older or
  // partially refreshed hubs can expose the question before projecting its
  // Fleet card; deriving the project status from cards alone then incorrectly
  // labels the project Active while the owner is waiting on a decision.
  const openQuestions = (Array.isArray(state.questions) ? state.questions : [])
    .filter((q) => q?.status === "open" && q?.needsYou !== false);
  const questionsByThread = new Map();
  const questionsByPr = new Map();
  for (const question of openQuestions) {
    if (question.threadKey) {
      const list = questionsByThread.get(question.threadKey) ?? [];
      list.push(question);
      questionsByThread.set(question.threadKey, list);
    }
    if (question.prRef) {
      const list = questionsByPr.get(question.prRef) ?? [];
      list.push(question);
      questionsByPr.set(question.prRef, list);
    }
  }
  const cardsByThread = new Map();
  const cardsByPr = new Map();
  for (const card of openCards) {
    if (card?.threadKey) {
      const list = cardsByThread.get(card.threadKey) ?? [];
      list.push(card);
      cardsByThread.set(card.threadKey, list);
    }
    if (card?.prRef) {
      const list = cardsByPr.get(card.prRef) ?? [];
      list.push(card);
      cardsByPr.set(card.prRef, list);
    }
  }

  // Merge auto-discovered workspaces with OpenAGI-native thread overrides,
  // OpenAGI custom projects/themes, and OpenAGI task project metadata so users
  // without Paseo (or without Paseo workspace labels) get full Project/Theme
  // organization natively on the OpenAGI side.
  const workspacesById = new Map();
  const projectMatchesFilter = (candidateName) => {
    if (!project) return true;
    const queryClean = String(project).trim();
    const queryCanon = resolveProjectAlias(queryClean, projectAliases);
    const candCanon = resolveProjectAlias(candidateName, projectAliases);
    return slugify(queryClean) === slugify(candidateName)
      || slugify(queryCanon) === slugify(candCanon)
      || String(candidateName ?? "").toLowerCase().includes(queryClean.toLowerCase())
      || candCanon.toLowerCase().includes(queryClean.toLowerCase());
  };
  const ensureWorkspaceBucket = (rawName, base = {}) => {
    const rawClean = String(rawName ?? "").trim().replace(/^#/, "");
    const isAutoBucket = base.source !== "openagi";
    let cleanName = rawClean;
    if (isAutoBucket && (!cleanName || isGarbageProjectName(cleanName))) {
      cleanName = canonicalizeProjectName({
        repo: base.repo ?? null,
        cwd: base.defaultTarget?.cwd ?? null,
        aliases: projectAliases,
        fallback: "General"
      });
    } else if (cleanName) {
      cleanName = resolveProjectAlias(cleanName, projectAliases);
    }
    const id = slugify(cleanName || base.id || "general");
    let ws = workspacesById.get(id);
    if (!ws) {
      ws = {
        id,
        name: cleanName || base.name || id,
        repo: base.repo ?? null,
        counts: { running: 0, idle: 0, sleeping: 0, archived: 0, total: 0 },
        defaultTarget: base.defaultTarget ?? null,
        hosts: Array.isArray(base.hosts) ? [...base.hosts] : [],
        overlaps: Array.isArray(base.overlaps) ? [...base.overlaps] : [],
        referencedPrs: Array.isArray(base.referencedPrs) ? [...base.referencedPrs] : [],
        latestActivityAt: base.latestActivityAt ?? null,
        recentChats: [],
        customThemes: [],
        pinned: Boolean(base.pinned),
        priority: String(base.priority ?? "normal").toLowerCase(),
        deadlineAt: base.deadlineAt ?? null,
        goal: base.goal ?? null,
        matchers: Array.isArray(base.matchers) ? [...base.matchers] : [],
        source: base.source ?? "auto"
      };
      workspacesById.set(id, ws);
    } else {
      if (!ws.repo && base.repo) ws.repo = base.repo;
      if (!ws.defaultTarget && base.defaultTarget) ws.defaultTarget = base.defaultTarget;
      if (base.source === "openagi") ws.source = "openagi";
      if (base.pinned === true) ws.pinned = true;
      if (base.priority && projectPriorityRank(base.priority) > projectPriorityRank(ws.priority)) {
        ws.priority = String(base.priority).toLowerCase();
      }
      if (base.deadlineAt && (!ws.deadlineAt || Date.parse(base.deadlineAt) < Date.parse(ws.deadlineAt))) {
        ws.deadlineAt = base.deadlineAt;
      }
      if (base.goal && !ws.goal) ws.goal = base.goal;
      if (Array.isArray(base.matchers) && base.matchers.length) {
        const existing = new Set((ws.matchers ?? []).map((m) => m.toLowerCase()));
        for (const m of base.matchers) {
          if (m && !existing.has(String(m).toLowerCase())) {
            ws.matchers.push(m);
            existing.add(String(m).toLowerCase());
          }
        }
      }
    }
    return ws;
  };

  // Register explicit OpenAGI projects first so their matchers, pinning,
  // priority, and deadlines participate when sessions roll into projects.
  const GENERIC_CUSTOM_PROJECTS = new Set(["general", "default", "misc", "other", "standalone", "inbox", "home"]);
  const customProjectsWithMatchers = [];
  for (const custom of org.projects ?? []) {
    if (!custom?.name) continue;
    if (!projectMatchesFilter(custom.name)) {
      continue;
    }
    const rawMatchers = Array.isArray(custom.matchers) ? custom.matchers.filter((m) => typeof m === "string" && m.trim()) : [];
    const customSlug = slugify(custom.name);
    const effectiveMatchers = rawMatchers.length
      ? rawMatchers
      : (custom.name.trim().length >= 3 && !GENERIC_CUSTOM_PROJECTS.has(customSlug) ? [custom.name.trim()] : []);
    const bucket = ensureWorkspaceBucket(custom.name, {
      id: custom.id,
      pinned: custom.pinned === true,
      priority: custom.priority ?? "normal",
      deadlineAt: custom.deadlineAt ?? null,
      goal: custom.goal ?? null,
      matchers: effectiveMatchers,
      source: "openagi"
    });
    for (const t of custom.themes ?? []) {
      if (t?.name && !bucket.customThemes.some((x) => slugify(x.name) === slugify(t.name))) {
        bucket.customThemes.push({ id: t.id || slugify(t.name), name: t.name });
      }
    }
    if (bucket.matchers.length) {
      customProjectsWithMatchers.push(bucket);
    }
  }

  // Register projects & workspaces already tracked in the native OpenAGI CodingStore
  // so goal dispatch and project hierarchy work natively even without Paseo.
  const codingStoreForHierarchy = supervisor?.deps?.codingStore
    ?? supervisor?.codingStore
    ?? supervisor?.runtime?.codingStore
    ?? supervisor?.deps?.getCodingStore?.({ create: false })
    ?? supervisor?.runtime?.getCodingStore?.({ create: false })
    ?? null;
  if (codingStoreForHierarchy && typeof codingStoreForHierarchy.listProjects === "function") {
    const codingProjects = codingStoreForHierarchy.listProjects({ includeArchived: Boolean(includeArchived) }) ?? [];
    const codingWorkspaces = typeof codingStoreForHierarchy.listWorkspaces === "function"
      ? (codingStoreForHierarchy.listWorkspaces() ?? [])
      : [];
    for (const cp of codingProjects) {
      if (!cp?.name || isGarbageProjectName(cp.name)) continue;
      if (!projectMatchesFilter(cp.name) && !(cp.repoSlug && projectMatchesFilter(cp.repoSlug))) continue;
      const pWorkspaces = codingWorkspaces.filter((w) => w?.projectId === cp.projectId && w?.cwd);
      const primaryWs = pWorkspaces.find((w) => w.kind !== "direct_worktree") ?? pWorkspaces[0] ?? null;
      const rootFallback = Array.isArray(cp.roots)
        ? cp.roots.map((r) => {
            const s = String(r ?? "").trim();
            const idx = s.indexOf(":");
            return idx > 0 && s[idx + 1] === "/" ? s.slice(idx + 1) : s;
          }).find(Boolean) ?? null
        : null;
      const preferredCwd = primaryWs?.cwd ?? rootFallback;
      const hostId = primaryWs?.hostNodeId ?? "local";
      const bucket = ensureWorkspaceBucket(cp.name, {
        repo: cp.repoSlug ?? null,
        ...(preferredCwd ? {
          defaultTarget: { cwd: preferredCwd, serverId: hostId, hostLabel: hostId },
          hosts: [{ serverId: hostId, label: hostId, preferredCwd, isPaseo: false }]
        } : {}),
        source: "openagi"
      });
      for (const w of pWorkspaces) {
        if (!w?.cwd) continue;
        const wHost = w.hostNodeId || "local";
        if (!bucket.hosts.some((h) => h.serverId === wHost && h.preferredCwd === w.cwd)) {
          bucket.hosts.push({ serverId: wHost, label: wHost, preferredCwd: w.cwd, isPaseo: false });
        }
        if (!bucket.defaultTarget?.cwd) {
          bucket.defaultTarget = { cwd: w.cwd, serverId: wHost, hostLabel: wHost };
        }
      }
    }
  }
  customProjectsWithMatchers.sort((a, b) =>
    (Number(b.pinned) - Number(a.pinned))
    || (projectPriorityRank(b.priority) - projectPriorityRank(a.priority))
  );

  // Also promote pinned or ASAP Active Work customer/project initiatives so
  // urgent work (e.g. Brex, Loopit) surfaces as a first-class project instead
  // of being buried inside a monorepo bucket.
  const activeWorkItems = (Array.isArray(supervisor?.activeWork?.state?.items) ? supervisor.activeWork.state.items : [])
    .filter((item) => item && item.state !== "done" && !item.archivedAt);
  for (const item of activeWorkItems) {
    const urgency = String(item.urgency ?? "normal").toLowerCase();
    const isPromoted = item.pinned === true || urgency === "asap" || urgency === "critical";
    if (!isPromoted) continue;
    const initName = String(item.customer || item.project || "").trim();
    if (!initName || slugify(initName) === "general" || isGarbageProjectName(initName)) continue;
    if (!projectMatchesFilter(initName)) {
      continue;
    }
    const matchers = item.customer ? [item.customer] : [];
    const bucket = ensureWorkspaceBucket(initName, {
      pinned: item.pinned === true,
      priority: urgency === "critical" ? "asap" : urgency,
      deadlineAt: item.deadlineAt ?? null,
      goal: item.goal ?? null,
      matchers,
      source: "openagi"
    });
    if (matchers.length && !customProjectsWithMatchers.includes(bucket)) {
      customProjectsWithMatchers.push(bucket);
    }
  }

  const addReferencedPrs = (bucket, prRefs = []) => {
    if (!Array.isArray(prRefs) || !prRefs.length) return;
    const seen = new Set(bucket.referencedPrs ?? []);
    for (const ref of prRefs) {
      if (ref && !seen.has(ref)) {
        bucket.referencedPrs.push(ref);
        seen.add(ref);
      }
    }
  };

  for (const ws of wsResult.workspaces ?? []) {
    const bucket = ensureWorkspaceBucket(ws.name, ws);
    for (const session of ws.recentChats ?? []) {
      const override = threadAssignments[session.key] ?? null;
      let targetWs = bucket;
      if (override?.project && slugify(override.project) !== bucket.id) {
        targetWs = ensureWorkspaceBucket(override.project, { source: "openagi" });
      } else if (!override?.project && customProjectsWithMatchers.length) {
        const matchedCustom = customProjectsWithMatchers.find(
          (customBucket) => customBucket.id !== bucket.id && sessionMatchesProjectMatchers(session, customBucket.matchers)
        );
        if (matchedCustom) targetWs = matchedCustom;
      }
      targetWs.recentChats.push(
        override ? { ...session, __openagiTheme: override.theme ?? null, __openagiProject: override.project ?? null } : session
      );
      addReferencedPrs(targetWs, session.prRefs);
      targetWs.counts.total += 1;
      if (session.state === "running" || session.state === "waiting") targetWs.counts.running += 1;
      else if (session.state === "sleeping") targetWs.counts.sleeping += 1;
      else if (session.state === "archived") targetWs.counts.archived += 1;
      else targetWs.counts.idle += 1;
      if (!targetWs.latestActivityAt || String(session.lastActivityAt ?? "") > targetWs.latestActivityAt) {
        targetWs.latestActivityAt = session.lastActivityAt ?? targetWs.latestActivityAt;
      }
    }
  }

  const taskStore = supervisor?.runtime?.tasks ?? supervisor?.deps?.taskStore ?? supervisor?.taskStore ?? null;
  if (taskStore) {
    try {
      const openTasks = typeof taskStore.list === "function"
        ? (taskStore.list({ includeCompleted: false }) ?? [])
        : [...(taskStore.tasks?.values?.() ?? [])].filter((tk) => !["completed", "cancelled"].includes(String(tk?.status ?? "").toLowerCase()));
      for (const tk of openTasks) {
        const taskProj = String(tk?.sourceMeta?.project ?? "").trim().replace(/^#/, "");
        if (!taskProj || taskProj.toLowerCase() === "general" || isGarbageProjectName(taskProj)) continue;
        if (!projectMatchesFilter(taskProj)) {
          continue;
        }
        const bucket = ensureWorkspaceBucket(taskProj, { source: "openagi" });
        const rawSub = String(tk?.sourceMeta?.subchannel ?? "").trim().replace(/^#/, "");
        const subLeaf = rawSub.includes("/") ? rawSub.split("/").slice(1).join("/") : rawSub;
        if (subLeaf && subLeaf.toLowerCase() !== "general" && !bucket.customThemes.some((x) => slugify(x.name) === slugify(subLeaf))) {
          bucket.customThemes.push({ id: slugify(subLeaf), name: subLeaf });
        }
      }
    } catch { /* non-fatal */ }
  }

  let totalThemes = 0;
  let totalRunning = 0;
  let totalOverlaps = 0;
  const projects = [];
  const prLookup = supervisor?.lastPrReads instanceof Map ? supervisor.lastPrReads : new Map();
  const allCronJobs = (() => {
    try {
      return supervisor?.runtime?.cron?.listJobs?.() ?? [];
    } catch {
      return [];
    }
  })();

  for (const ws of workspacesById.values()) {
    totalRunning += ws.counts?.running ?? 0;
    totalOverlaps += (ws.overlaps ?? []).length;

    const themeBuckets = new Map();
    const projectCardMap = new Map();

    for (const customTheme of ws.customThemes ?? []) {
      const themeId = slugify(customTheme.name);
      if (!themeBuckets.has(themeId)) {
        themeBuckets.set(themeId, {
          id: themeId,
          name: customTheme.name,
          color: deterministicColor(customTheme.name),
          labelPath: `${displayProjectLabel(ws.name, projectAliases)}/${customTheme.name}`,
          source: "openagi",
          counts: { running: 0, idle: 0, sleeping: 0, archived: 0, total: 0 },
          needsYouCount: 0,
          prRefsSet: new Set(),
          latestActivityAt: null,
          sessions: []
        });
      }
    }

    for (const session of ws.recentChats ?? []) {
      const inferred = session.__openagiTheme
        ? {
            name: session.__openagiTheme,
            color: deterministicColor(session.__openagiTheme),
            source: "openagi",
            rawLabel: `${displayProjectLabel(ws.name, projectAliases)}/${session.__openagiTheme}`
          }
        : inferSessionTheme(session, ws.name, { projectAliases });
      const themeId = slugify(inferred.name);
      let bucket = themeBuckets.get(themeId);
      if (!bucket) {
        bucket = {
          id: themeId,
          name: inferred.name,
          color: inferred.color,
          labelPath: `${displayProjectLabel(ws.name, projectAliases)}/${inferred.name}`,
          source: inferred.source,
          counts: { running: 0, idle: 0, sleeping: 0, archived: 0, total: 0 },
          needsYouCount: 0,
          prRefsSet: new Set(),
          latestActivityAt: null,
          sessions: []
        };
        themeBuckets.set(themeId, bucket);
      } else if (inferred.source === "openagi") {
        bucket.source = "openagi";
      } else if (inferred.source === "paseo-label" && bucket.source !== "openagi") {
        bucket.source = "paseo-label";
      }

      bucket.counts.total += 1;
      if (session.state === "running" || session.state === "waiting") bucket.counts.running += 1;
      else if (session.state === "sleeping") bucket.counts.sleeping += 1;
      else if (session.state === "archived") bucket.counts.archived += 1;
      else bucket.counts.idle += 1;

      for (const ref of session.prRefs ?? []) bucket.prRefsSet.add(ref);
      if (!bucket.latestActivityAt || String(session.lastActivityAt ?? "") > bucket.latestActivityAt) {
        bucket.latestActivityAt = session.lastActivityAt ?? bucket.latestActivityAt;
      }

      const linkedCards = [
        ...(cardsByThread.get(session.key) ?? []),
        ...(session.prRefs ?? []).flatMap((r) => cardsByPr.get(r) ?? [])
      ];
      const linkedQuestions = [
        ...(questionsByThread.get(session.key) ?? []),
        ...(session.prRefs ?? []).flatMap((r) => questionsByPr.get(r) ?? [])
      ];
      const uniqueCards = [];
      const seenCardIds = new Set();
      for (const c of linkedCards) {
        if (!c?.id || seenCardIds.has(c.id)) continue;
        seenCardIds.add(c.id);
        uniqueCards.push({
          id: c.id,
          headline: c.headline,
          category: c.category,
          recommendedLabel: c.primaryAction?.label ?? null
        });
        projectCardMap.set(c.id, {
          id: c.id,
          headline: c.headline,
          category: c.category,
          threadKey: c.threadKey ?? session.key,
          prRef: c.prRef ?? null,
          recommendedLabel: c.primaryAction?.label ?? null
        });
      }
      // Keep an owner question visible in the project rollup even when its
      // projected card has not arrived in this state refresh.
      for (const q of linkedQuestions) {
        if (!q?.id || seenCardIds.has(q.id)) continue;
        seenCardIds.add(q.id);
        const headline = q.decisionHeadline ?? q.title ?? "Needs your decision";
        uniqueCards.push({ id: q.id, headline, category: q.kind ?? "owner-question", recommendedLabel: null });
        projectCardMap.set(q.id, {
          id: q.id, headline, category: q.kind ?? "owner-question",
          threadKey: q.threadKey ?? session.key, prRef: q.prRef ?? null, recommendedLabel: null
        });
      }
      if (uniqueCards.length > 0) {
        bucket.needsYouCount += uniqueCards.length;
      }

      const sessionActorLabel = session.actorLabel || (() => {
        const prov = String(session.provider ?? "").trim();
        const mod = String(session.model ?? "").trim();
        const parts = [prov, mod].filter(Boolean);
        if (!parts.length) return null;
        return session.kind === "paseo" ? `${parts.join(" · ")} via Paseo` : parts.join(" · ");
      })();
      bucket.sessions.push({
        ...session,
        ...(sessionActorLabel ? { actorLabel: sessionActorLabel } : {}),
        theme: inferred.name,
        themeId,
        themeSource: inferred.source,
        needsYouCount: uniqueCards.length,
        cards: uniqueCards
      });
    }

    const themes = [...themeBuckets.values()]
      .map(({ prRefsSet, ...b }) => ({
        ...b,
        prRefs: [...prRefsSet].slice(0, 8)
      }))
      .sort((a, b) =>
        (b.counts.running - a.counts.running)
        || (b.needsYouCount - a.needsYouCount)
        || ((a.name === "General & Standalone" ? 1 : 0) - (b.name === "General & Standalone" ? 1 : 0))
        || (b.counts.total - a.counts.total)
        || String(b.latestActivityAt ?? "").localeCompare(String(a.latestActivityAt ?? ""))
      );

    totalThemes += themes.length;
    const projectCards = [...projectCardMap.values()];

    // Match Active Work goals, PR progress, and recurring schedules for this project.
    const matchedWork = activeWorkItems.filter((item) => activeWorkMatchesProject(item, ws));
    matchedWork.sort((a, b) =>
      (Number(b.pinned === true) - Number(a.pinned === true))
      || (projectPriorityRank(b.urgency) - projectPriorityRank(a.urgency))
      || ((Date.parse(a.deadlineAt ?? "") || Number.MAX_SAFE_INTEGER) - (Date.parse(b.deadlineAt ?? "") || Number.MAX_SAFE_INTEGER))
      || String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""))
    );
    const workActive = matchedWork.filter((i) => i.state === "active").length;
    const workBlocked = matchedWork.filter((i) => i.state === "blocked").length;
    const workUrgent = matchedWork.filter((i) => i.pinned === true || projectPriorityRank(i.urgency) >= 2).length;
    const workDeadlines = matchedWork
      .map((i) => i.deadlineAt)
      .filter((d) => Number.isFinite(Date.parse(String(d ?? ""))))
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    const effectiveDeadline = [ws.deadlineAt, workDeadlines[0]]
      .filter((d) => Number.isFinite(Date.parse(String(d ?? ""))))
      .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
    const effectivePriority = matchedWork.reduce(
      (best, item) => (projectPriorityRank(item.urgency) > projectPriorityRank(best) ? String(item.urgency).toLowerCase() : best),
      ws.priority ?? "normal"
    );

    const prRefSet = new Set(ws.referencedPrs ?? []);
    const prEvidenceByRef = new Map();
    for (const item of matchedWork) {
      if (item.prRef) prRefSet.add(item.prRef);
      for (const link of item.evidenceLinks ?? []) {
        if (link?.kind === "pr" && link.ref) {
          prRefSet.add(link.ref);
          if (!prEvidenceByRef.has(link.ref)) prEvidenceByRef.set(link.ref, link);
        }
      }
    }
    // Also include live open PRs discovered across tracked GitHub repos that belong
    // to this project's repo or match its custom matchers (so PRs whose owning
    // session scrolled out of the recent chat cap stay visible in Projects).
    const repoOpenPrs = supervisor?.repoOpenPrs instanceof Map ? supervisor.repoOpenPrs : null;
    if (repoOpenPrs?.size) {
      const wsRepoLower = String(ws.repo ?? "").trim().toLowerCase();
      const wsMatchers = Array.isArray(ws.matchers)
        ? ws.matchers.map((m) => String(m ?? "").trim().toLowerCase()).filter(Boolean)
        : [];
      for (const [ref, openPr] of repoOpenPrs) {
        if (!ref || !openPr || String(openPr.state ?? "OPEN").toUpperCase() !== "OPEN") continue;
        const prRepoLower = String(openPr.repo ?? "").trim().toLowerCase();
        const repoMatch = Boolean(wsRepoLower && prRepoLower && wsRepoLower === prRepoLower);
        const hay = `${openPr.title ?? ""} ${openPr.headRef ?? ""} ${ref}`.toLowerCase();
        const matcherMatch = wsMatchers.length > 0 && wsMatchers.some((m) => hay.includes(m));
        if (repoMatch || matcherMatch) {
          prRefSet.add(ref);
          if (!prEvidenceByRef.has(ref)) prEvidenceByRef.set(ref, openPr);
        }
      }
    }
    let prOpen = 0;
    let prReady = 0;
    let prCiFailing = 0;
    let prBlocked = 0;
    let prMerged = 0;
    const prEntries = [];
    for (const ref of prRefSet) {
      const live = prLookup.get(ref) ?? repoOpenPrs?.get(ref) ?? null;
      const ev = prEvidenceByRef.get(ref) ?? null;
      const prState = String(live?.state ?? ev?.state ?? "OPEN").toUpperCase();
      const ciState = String(live?.ci?.state ?? live?.ciState ?? ev?.ciState ?? "").toUpperCase();
      const isDraft = Boolean(live?.isDraft ?? ev?.isDraft);
      const mergeState = String(live?.mergeState ?? ev?.mergeState ?? "").toUpperCase();
      if (prState === "MERGED") {
        prMerged += 1;
      } else if (prState !== "CLOSED") {
        prOpen += 1;
        if (["FAILURE", "ERROR"].includes(ciState)) prCiFailing += 1;
        else if (!isDraft && ["SUCCESS", "PASS", "NEUTRAL", "NONE", ""].includes(ciState) && mergeState !== "DIRTY") prReady += 1;
        else if (mergeState === "DIRTY" || mergeState === "BLOCKED") prBlocked += 1;
      }
      prEntries.push({
        ref,
        state: prState,
        ciState: ciState || null,
        isDraft,
        url: live?.url ?? ev?.url ?? null,
        title: live?.title ?? ev?.label ?? null
      });
    }

    const matchedSchedules = allCronJobs
      .filter((job) => cronJobMatchesProject(job, ws))
      .slice(0, 8)
      .map((job) => ({
        id: job.id,
        name: job.name ?? "Scheduled routine",
        enabled: job.enabled !== false,
        schedule: describeSchedule(job),
        nextRunAt: job.nextRunAt ?? null,
        lastRunAt: job.lastRunAt ?? null
      }));

    const errorSessions = (ws.recentChats ?? []).filter((s) =>
      String(s.state ?? "").toLowerCase() === "error"
      || /\b(?:at capacity|rate limit|error|failed)\b/i.test(String(s.lastError ?? s.error ?? ""))
    );
    const lastErrorSummary = errorSessions[0]?.lastError
      ? clampText(String(errorSessions[0].lastError), 140)
      : (errorSessions[0]?.title ? `${clampText(errorSessions[0].title, 80)} hit an error` : null);
    const latestMs = Date.parse(ws.latestActivityAt ?? "");
    const idleHours = Number.isFinite(latestMs) ? Math.max(0, Math.round((Date.now() - latestMs) / 3_600_000)) : null;
    const isStalled = ws.counts.running === 0
      && (errorSessions.length > 0 || workBlocked > 0 || prCiFailing > 0 || (ws.pinned === true && (prOpen > 0 || workActive > 0) && idleHours !== null && idleHours >= 4));
    const stalledCount = errorSessions.length + workBlocked + (prCiFailing > 0 && ws.counts.running === 0 ? prCiFailing : 0);

    const projectStatus = deriveProjectStatus({
      needsYouCount: projectCards.length,
      errorCount: errorSessions.length,
      ciFailing: prCiFailing,
      prReady,
      running: ws.counts.running,
      stalled: isStalled,
      idleHours,
      openPrs: prOpen,
      activeGoals: workActive
    });
    const { status, statusLabel } = projectStatus;

    const headlineParts = [];
    if (effectivePriority === "asap") headlineParts.push("ASAP");
    else if (effectivePriority === "high") headlineParts.push("High priority");
    const dueLabel = formatDeadlineShort(effectiveDeadline);
    if (dueLabel) headlineParts.push(`Due ${dueLabel}`);
    if (projectCards.length > 0) headlineParts.push(`${projectCards.length} needs you`);
    if (errorSessions.length > 0) headlineParts.push(`${errorSessions.length} errored`);
    if (prCiFailing > 0) headlineParts.push(`${prCiFailing} CI red`);
    if (ws.counts.running > 0) headlineParts.push(`${ws.counts.running} active`);
    else if (isStalled) headlineParts.push(idleHours !== null && idleHours > 0 ? `stalled ${idleHours}h` : "stalled");
    if (prOpen > 0) {
      headlineParts.push(prReady > 0 ? `${prOpen} PR${prOpen === 1 ? "" : "s"} (${prReady} ready)` : `${prOpen} open PR${prOpen === 1 ? "" : "s"}`);
    }
    if (matchedWork.length > 0) {
      headlineParts.push(`${matchedWork.length} tracked goal${matchedWork.length === 1 ? "" : "s"}`);
    }
    const activeSchedCount = matchedSchedules.filter((s) => s.enabled).length;
    if (activeSchedCount > 0) {
      headlineParts.push(`${activeSchedCount} recurring`);
    }

    projects.push({
      id: ws.id,
      name: ws.name,
      supervisorTitle: `${ws.name} Supervisor`,
      repo: ws.repo ?? null,
      pinned: ws.pinned === true,
      priority: effectivePriority,
      deadlineAt: effectiveDeadline,
      goal: ws.goal ?? matchedWork[0]?.goal ?? null,
      matchers: ws.matchers ?? [],
      status,
      statusLabel,
      stalledCount,
      errorCount: errorSessions.length,
      lastErrorSummary,
      monitoringHeadline: headlineParts.join(" · ") || statusLabel,
      counts: ws.counts,
      needsYouCount: projectCards.length,
      defaultTarget: ws.defaultTarget ?? null,
      hosts: ws.hosts ?? [],
      overlaps: ws.overlaps ?? [],
      referencedPrs: [...prRefSet].slice(0, 40),
      prSummary: {
        total: prEntries.length,
        open: prOpen,
        ready: prReady,
        ciFailing: prCiFailing,
        blocked: prBlocked,
        merged: prMerged,
        prs: prEntries.slice(0, 12)
      },
      activeWork: {
        total: matchedWork.length,
        active: workActive,
        blocked: workBlocked,
        urgent: workUrgent,
        nextDeadlineAt: effectiveDeadline,
        items: matchedWork.slice(0, 8).map((item) => ({
          id: item.id,
          goal: clampText(item.goal, 140),
          state: item.state,
          workflowStage: item.workflowStage ?? null,
          urgency: item.urgency ?? "normal",
          deadlineAt: item.deadlineAt ?? null,
          pinned: item.pinned === true,
          prRef: item.prRef ?? null,
          blocker: item.blocker ? clampText(item.blocker, 140) : null,
          nextAction: item.nextAction ? clampText(item.nextAction, 140) : null,
          lastMeaningfulProgressAt: item.lastMeaningfulProgress?.at ?? item.lastMeaningfulProgressAt ?? null
        }))
      },
      schedules: matchedSchedules,
      latestActivityAt: ws.latestActivityAt ?? null,
      cards: projectCards,
      themes
    });
  }

  projects.sort((a, b) =>
    (Number(b.pinned === true) - Number(a.pinned === true))
    || (projectPriorityRank(b.priority) - projectPriorityRank(a.priority))
    || ((Date.parse(a.deadlineAt ?? "") || Number.MAX_SAFE_INTEGER) - (Date.parse(b.deadlineAt ?? "") || Number.MAX_SAFE_INTEGER))
    || (b.needsYouCount - a.needsYouCount)
    || ((b.counts?.running ?? 0) - (a.counts?.running ?? 0))
    || (((b.activeWork?.total ?? 0) + (b.prSummary?.open ?? 0) + (b.counts?.total ?? 0)) - ((a.activeWork?.total ?? 0) + (a.prSummary?.open ?? 0) + (a.counts?.total ?? 0)))
  );

  const actionableCards = openCards.filter((c) => c?.kind !== "preference");

  return {
    generatedAt: new Date().toISOString(),
    projectFilter: project ? String(project).trim() : null,
    totalProjects: projects.length,
    totalThemes,
    totalSessions: wsResult.totalSessions ?? 0,
    generalSupervisor: {
      title: "General Supervisor",
      runningCount: totalRunning,
      needsYouCount: actionableCards.length,
      overlapCount: totalOverlaps,
      headline:
        actionableCards.length > 0
          ? `${actionableCards.length} decision${actionableCards.length === 1 ? "" : "s"} waiting · ${totalRunning} active across ${projects.length} project${projects.length === 1 ? "" : "s"}`
          : `${totalRunning} active coding session${totalRunning === 1 ? "" : "s"} across ${projects.length} project${projects.length === 1 ? "" : "s"}`
    },
    projects
  };
}

async function applyPaseoWorkspaceLabelsViaDaemon(config, assignmentsByHost) {
  const rawUrl = config?.paseo?.url ?? "ws://127.0.0.1:6767/ws";
  const parsedUrl = new URL(rawUrl);
  if (!["ws:", "wss:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
    throw new Error("Invalid Paseo endpoint.");
  }
  if (parsedUrl.protocol === "ws:" && !isLocalPaseoUrl(parsedUrl.href)) {
    throw new Error("Remote Paseo endpoints require wss.");
  }

  const [{ DaemonClient }, { createHostClient, createHostChannelTransport, HostTransportBudget }] = await Promise.all([
    import("@getpaseo/client/internal/daemon-client"),
    import("@getpaseo/client/node")
  ]);

  const budget = new HostTransportBudget();
  const origin = createHostClient(
    parsedUrl.href,
    {
      clientId: `openagi-label-sync-${Date.now()}`,
      ...(config.paseo?.password ? { password: config.paseo.password } : {}),
      reconnect: { enabled: false },
      connectTimeoutMs: 5_000
    },
    budget
  );

  const runSync = async () => {
    const results = [];
    await origin.connect();
    const directory = await origin.listHosts();
    const selfId = directory?.self?.serverId ?? "local";

    for (const [serverId, items] of assignmentsByHost) {
      let hostClient = origin;
      let closeRemote = null;
      try {
        if (serverId !== selfId && serverId !== "local") {
          const isOnline = (directory?.hosts ?? []).some(
            (h) => h?.serverId === serverId && h.enabled && h.status === "online"
          );
          if (!isOnline) {
            throw new Error(`Paseo host "${clampText(serverId, 60)}" is offline.`);
          }
          const scopeId = `label-sync-${Math.random().toString(36).slice(2, 10)}`;
          const routeId = await origin.openHostRoute(serverId, scopeId);
          hostClient = new DaemonClient({
            url: "ws://routed-host/ws",
            clientId: scopeId,
            transportFactory: createHostChannelTransport(origin, serverId, scopeId, routeId),
            reconnect: { enabled: false },
            connectTimeoutMs: 5_000
          });
          closeRemote = async () => {
            try { await hostClient.close(); } catch { /* ignore */ }
          };
          await hostClient.connect();
        }

        for (const item of items) {
          try {
            await hostClient.setWorkspaceLabel({
              workspaceId: item.workspaceId,
              label: { name: item.labelName, color: item.color },
              assigned: true
            });
            results.push({ ...item, ok: true });
          } catch (err) {
            results.push({ ...item, ok: false, error: clampText(err?.message ?? String(err), 140) });
          }
        }
      } catch (err) {
        for (const item of items) {
          results.push({ ...item, ok: false, error: clampText(err?.message ?? String(err), 140) });
        }
      } finally {
        if (closeRemote) await closeRemote();
      }
    }
    return results;
  };

  let timer;
  try {
    return await Promise.race([
      runSync(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Paseo label sync timed out")), 25_000);
        timer.unref?.();
      })
    ]);
  } finally {
    clearTimeout(timer);
    try { await origin.close(); } catch { /* ignore */ }
  }
}

export async function syncThemesToPaseoLabels(supervisor, { project = null, dryRun = false, pinnedAssignments = null, factory = null, setLabelImpl = null } = {}) {
  let planned;
  if (Array.isArray(pinnedAssignments)) {
    planned = pinnedAssignments.slice(0, 50).filter((item) =>
      item?.workspaceId && /^wks_[0-9a-f]+$/i.test(item.workspaceId) && typeof item.labelName === "string" && item.labelName.trim()
    ).map((item) => ({
      serverId: String(item.serverId || "local").slice(0, 120),
      host: String(item.host || item.serverId || "local").slice(0, 120),
      workspaceId: item.workspaceId,
      project: item.project ? String(item.project).slice(0, 120) : null,
      theme: item.theme ? String(item.theme).slice(0, 120) : null,
      labelName: clampText(item.labelName.trim(), 100),
      color: PASEO_LABEL_COLORS.includes(item.color) ? item.color : "sky",
      sampleSessionTitle: item.sampleSessionTitle ? clampText(item.sampleSessionTitle, 120) : null
    }));
  } else {
    const hierarchy = await buildFleetHierarchy(supervisor, { project, includeArchived: false, limit: 50, refresh: true, factory });
    const workspaceVotes = new Map();

    for (const prj of hierarchy.projects) {
      for (const theme of prj.themes) {
        if (theme.name === "General & Standalone") continue;
        for (const session of theme.sessions) {
          if (session.kind !== "paseo" || !session.workspaceId || !/^wks_[0-9a-f]+$/i.test(session.workspaceId)) continue;
          if (Array.isArray(session.paseoLabels) && session.paseoLabels.some((l) => !IGNORED_PASEO_LABELS.has(String(l).toLowerCase()))) {
            continue;
          }
          const compositeKey = `${session.serverId || "local"}:${session.workspaceId}`;
          const existing = workspaceVotes.get(compositeKey);
          const voteWeight = session.state === "running" ? 3 : session.state === "idle" ? 2 : 1;
          if (!existing || voteWeight > existing.weight) {
            workspaceVotes.set(compositeKey, {
              serverId: session.serverId || "local",
              host: session.host || session.serverId || "local",
              workspaceId: session.workspaceId,
              project: prj.name,
              theme: theme.name,
              labelName: theme.labelPath,
              color: PASEO_LABEL_COLORS.includes(theme.color) ? theme.color : "sky",
              sampleSessionTitle: session.title,
              weight: voteWeight
            });
          }
        }
      }
    }

    planned = [...workspaceVotes.values()].map(({ weight: _w, ...rest }) => rest);
  }
  if (dryRun || planned.length === 0) {
    return {
      ok: true,
      dryRun: Boolean(dryRun),
      plannedCount: planned.length,
      appliedCount: 0,
      failedCount: 0,
      assignments: planned
    };
  }

  let outcomes;
  if (typeof setLabelImpl === "function") {
    outcomes = [];
    for (const item of planned) {
      try {
        await setLabelImpl(item);
        outcomes.push({ ...item, ok: true });
      } catch (err) {
        outcomes.push({ ...item, ok: false, error: clampText(err?.message ?? String(err), 140) });
      }
    }
  } else {
    if (!supervisor?.config?.paseo?.enabled) {
      throw new Error("Paseo integration is not enabled on this supervisor.");
    }
    const byHost = new Map();
    for (const item of planned) {
      const list = byHost.get(item.serverId) ?? [];
      list.push(item);
      byHost.set(item.serverId, list);
    }
    outcomes = await applyPaseoWorkspaceLabelsViaDaemon(supervisor.config, byHost);
  }

  const appliedCount = outcomes.filter((o) => o.ok).length;
  const failedCount = outcomes.length - appliedCount;
  supervisor?.store?.recordAction?.({
    kind: "sync-themes",
    playbook: "paseo-labels",
    threadKey: null,
    status: failedCount === 0 ? "done" : "partial",
    by: "owner",
    reason: clampText(`synced ${appliedCount}/${outcomes.length} Paseo workspace theme labels${project ? ` for ${project}` : ""}`, 220)
  });

  return {
    ok: failedCount === 0 || appliedCount > 0,
    dryRun: false,
    plannedCount: planned.length,
    appliedCount,
    failedCount,
    assignments: outcomes
  };
}

function extractKeywords(text) {
  return [...new Set(
    String(text ?? "")
      .toLowerCase()
      .split(/[^a-z0-9_#-]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 3 && !STOPWORDS.has(t))
  )];
}

function lexicalSimilarity(goal, goalTerms, text, { state = "idle", lastActivityAt = null } = {}) {
  if (!goalTerms.length) return 0;
  const hay = String(text ?? "").toLowerCase();
  if (!hay) return 0;

  let matched = 0;
  let rareBonus = 0;
  for (const term of goalTerms) {
    if (hay.includes(term)) {
      matched += 1;
      if (term.length >= 6 || /\d/.test(term)) rareBonus += 0.08;
    }
  }
  if (matched === 0) return 0;

  let bigramBonus = 0;
  for (let i = 0; i < goalTerms.length - 1; i += 1) {
    const phrase = `${goalTerms[i]} ${goalTerms[i + 1]}`;
    if (hay.includes(phrase)) bigramBonus += 0.18;
  }

  const coverage = matched / Math.min(goalTerms.length, 5);
  const stateBonus = state === "running" || state === "waiting" ? 0.06 : state === "idle" ? 0.03 : 0;
  const ageHours = lastActivityAt ? Math.max(0, (Date.now() - (Date.parse(lastActivityAt) || 0)) / 3_600_000) : 999;
  const recencyBonus = ageHours <= 24 ? 0.04 : ageHours <= 72 ? 0.02 : 0;
  return Math.min(1, coverage * 0.65 + rareBonus + bigramBonus + stateBonus + recencyBonus);
}

function clampTitleFromGoal(goal, projectName) {
  const cleaned = String(goal ?? "")
    .replace(/^(?:hey\s*,?\s*)?(?:please\s+)?(?:go\s+)?(?:work\s+on|build|fix|implement|add|update|investigate|check\s+on)\s+(?:this\s+|the\s+)?/i, "")
    .trim();
  const base = cleaned || String(goal ?? "").trim();
  return clampText(base || `${projectName} task`, 72);
}

function formatManagerDirective(goal, projectName) {
  const cleanGoal = String(goal ?? "").trim();
  return `${cleanGoal}\n\n(Routed by ${projectName} Supervisor — continue in this session if already in scope, verify your changes, and report concise status when ready.)`;
}

function resolveTargetProject(projects, explicitProject, goal) {
  if (explicitProject) {
    const q = String(explicitProject).trim().toLowerCase();
    const exact = projects.find((p) =>
      p.id === q
      || p.name.toLowerCase() === q
      || String(p.repo ?? "").toLowerCase() === q
      || String(p.repo ?? "").split("/")[1]?.toLowerCase() === q
    );
    if (exact) return exact;
    const partial = projects.find((p) =>
      p.name.toLowerCase().includes(q)
      || q.includes(p.name.toLowerCase())
      || String(p.repo ?? "").toLowerCase().includes(q)
    );
    if (partial) return partial;
  }

  const lowerGoal = String(goal ?? "").toLowerCase();
  const mentioned = projects.filter((p) => {
    const pName = p.name.toLowerCase();
    if (pName.length < 3 || pName === "unknown") return false;
    const escaped = pName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(lowerGoal)) return true;
    if ((pName === "ai-seo" || pName === "aiseo") && /\b(?:ai[- ]?seo|my\s+seo)\b/i.test(lowerGoal)) return true;
    if ((pName === "bb-recorder" || pName === "bbrecorder") && /\bbb[- ]?recorder\b/i.test(lowerGoal)) return true;
    if (pName === "buildbetter" && /\b(?:buildbetter|bbapp)\b/i.test(lowerGoal)) return true;
    return false;
  });
  if (mentioned.length === 1) return mentioned[0];
  if (projects.length === 1) return projects[0];
  return null;
}

async function batchHydrateCandidateTranscripts(supervisor, entries, { factory } = {}) {
  const paseoEntries = entries.filter((e) => e.session.key.startsWith("paseo:") && supervisor?.config?.paseo?.enabled);
  const otherEntries = entries.filter((e) => !paseoEntries.includes(e));

  if (paseoEntries.length > 0) {
    try {
      const readCfg = {
        ...supervisor.config,
        paseo: { ...supervisor.config.paseo, timeoutMs: Math.min(supervisor.config.paseo.timeoutMs ?? 15_000, 15_000) }
      };
      await withPaseo(readCfg, async (client) => {
        const directory = await client.hosts.list();
        const apiByHost = new Map();
        const getApi = async (srvId) => {
          if (!apiByHost.has(srvId)) {
            apiByHost.set(srvId, hostApi(client, srvId, directory));
          }
          return apiByHost.get(srvId);
        };
        await Promise.all(paseoEntries.map(async (entry) => {
          const parsed = parsePaseoThreadKey(entry.session.key);
          if (!parsed) return;
          try {
            let timer;
            const history = await Promise.race([
              (async () => {
                const api = await getApi(parsed.serverId);
                return api.agents.ref(parsed.agentId).timeline.refetch({ direction: "tail", limit: 40 });
              })(),
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error("transcript timeout")), 6_000);
                timer.unref?.();
              })
            ]).finally(() => clearTimeout(timer));
            const rawMsgs = (history?.entries ?? [])
              .filter((e) => ["user_message", "assistant_message", "error"].includes(e?.item?.type))
              .slice(-8)
              .map((e) => {
                if (e.item.type === "error") {
                  return { role: "error", text: clampText(redactSecrets(String(e.item.message ?? "")), 320), at: e.timestamp ?? null };
                }
                const txt = String(e.item.text ?? "");
                const isSup = e.item.type === "user_message" && txt.startsWith(SUPERVISOR_PREFIX);
                return {
                  role: isSup ? "supervisor" : e.item.type === "user_message" ? "user" : "assistant",
                  text: clampText(redactSecrets(txt), 320),
                  at: e.timestamp ?? null
                };
              });
            if (rawMsgs.length > 0) {
              entry.transcriptMessages = rawMsgs.slice(-4);
              entry.recentContext = rawMsgs.slice(-6).map((m) => `[${m.role}]: ${m.text}`).join("\n");
            }
          } catch {
            // Keep surface snippet if single transcript times out.
          }
        }));
      }, factory);
    } catch {
      // Fall through if Paseo WS connection fails.
    }
  }

  await Promise.all(otherEntries.map(async (entry) => {
    try {
      const tr = await readChatTranscript(supervisor, { key: entry.session.key, limit: 8, factory });
      if (Array.isArray(tr?.messages) && tr.messages.length > 0) {
        entry.transcriptMessages = tr.messages.slice(-4).map((m) => ({
          role: m.role,
          text: clampText(redactSecrets(m.text ?? ""), 280),
          at: m.at ?? null
        }));
        entry.recentContext = tr.messages
          .slice(-6)
          .map((m) => `[${m.role}]: ${clampText(redactSecrets(m.text ?? ""), 320)}`)
          .join("\n");
      }
    } catch {
      // Keep surface snippet.
    }
  }));
}

export function isBareHomeOrTempDir(rawPath) {
  const clean = typeof rawPath === "string" ? rawPath.trim().replace(/\/+$/, "") : "";
  if (!clean) return true;
  if (/^\/(?:tmp|var\/tmp|private\/tmp)(?:\/)?$/i.test(clean)) return true;
  if (/^\/(?:home|Users)\/[^/]+$/i.test(clean)) return true;
  return false;
}

function resolveValidatedSpawnTarget(targetProject, explicitCwd, explicitServerId) {
  const cleanCwd = typeof explicitCwd === "string" && explicitCwd.trim() ? explicitCwd.trim().replace(/\/+$/, "") : null;
  const cleanSrv = typeof explicitServerId === "string" && explicitServerId.trim() ? explicitServerId.trim() : null;

  const projectPaths = [];
  if (targetProject.defaultTarget?.cwd) {
    projectPaths.push({
      serverId: targetProject.defaultTarget.serverId,
      hostLabel: targetProject.defaultTarget.hostLabel ?? targetProject.defaultTarget.serverId,
      cwd: targetProject.defaultTarget.cwd.replace(/\/+$/, ""),
      isPaseo: Boolean(targetProject.defaultTarget.serverId)
    });
  }
  for (const h of targetProject.hosts ?? []) {
    const isPaseoHost = h?.isPaseo === true
      || (h?.isPaseo !== false && Boolean(h?.serverId) && h.serverId !== "local");
    const hostCwd = isPaseoHost && h?.preferredPaseoCwd ? h.preferredPaseoCwd : h?.preferredCwd;
    if (hostCwd) {
      projectPaths.push({
        serverId: h.serverId,
        hostLabel: h.label ?? h.serverId,
        cwd: hostCwd.replace(/\/+$/, ""),
        isPaseo: isPaseoHost
      });
    }
  }
  for (const t of targetProject.themes ?? []) {
    for (const s of t.sessions ?? []) {
      if (s?.cwd) {
        const isPaseoSession = Boolean(
          s.serverId
          && (s.kind === "paseo" || (!s.kind && s.serverId !== "local"))
        );
        projectPaths.push({
          serverId: isPaseoSession ? s.serverId : (s.serverId || "local"),
          hostLabel: s.host || s.serverId || "local",
          cwd: s.cwd.replace(/\/+$/, ""),
          isPaseo: isPaseoSession
        });
      }
    }
  }

  if (!cleanCwd && !cleanSrv) {
    const defCwd = targetProject.defaultTarget?.cwd?.replace(/\/+$/, "") ?? null;
    if (defCwd && !isBareHomeOrTempDir(defCwd)) {
      return {
        cwd: defCwd,
        serverId: targetProject.defaultTarget?.serverId ?? null,
        hostLabel: targetProject.defaultTarget?.hostLabel ?? targetProject.defaultTarget?.serverId ?? null
      };
    }
    const nonBare = projectPaths.find((p) => p.isPaseo && p.serverId && p.cwd && !isBareHomeOrTempDir(p.cwd));
    if (nonBare) {
      return {
        cwd: nonBare.cwd,
        serverId: nonBare.serverId,
        hostLabel: nonBare.hostLabel
      };
    }
    return {
      cwd: defCwd,
      serverId: targetProject.defaultTarget?.serverId ?? null,
      hostLabel: targetProject.defaultTarget?.hostLabel ?? targetProject.defaultTarget?.serverId ?? null
    };
  }

  if (cleanCwd) {
    const matchesProject = projectPaths.filter((p) =>
      (!cleanSrv || p.serverId === cleanSrv)
      && (cleanCwd === p.cwd || cleanCwd.startsWith(`${p.cwd}/`) || p.cwd.startsWith(`${cleanCwd}/`))
    );
    if (matchesProject.length === 0) {
      throw new Error(`Directory "${clampText(cleanCwd, 120)}" does not belong to project "${targetProject.name}".`);
    }
    const paseoMatches = matchesProject.filter((p) => p.isPaseo && p.serverId);
    const hostPool = paseoMatches.length > 0 ? paseoMatches : matchesProject;
    const uniqueHosts = [...new Set(hostPool.map((p) => p.serverId))];
    const resolvedSrv = cleanSrv ?? (uniqueHosts.length === 1 ? uniqueHosts[0] : null);
    if (!resolvedSrv) {
      throw new Error(`Directory "${clampText(cleanCwd, 120)}" exists on multiple hosts; specify serverId.`);
    }
    const hostInfo = hostPool.find((p) => p.serverId === resolvedSrv);
    return {
      cwd: cleanCwd,
      serverId: resolvedSrv,
      hostLabel: hostInfo?.hostLabel ?? resolvedSrv
    };
  }

  const hostEntry = (targetProject.hosts ?? []).find((h) => h.serverId === cleanSrv && h.preferredCwd);
  if (!hostEntry) {
    throw new Error(`Project "${targetProject.name}" has no known checkout on Paseo host "${clampText(cleanSrv, 80)}".`);
  }
  return {
    cwd: hostEntry.preferredCwd,
    serverId: cleanSrv,
    hostLabel: hostEntry.label ?? cleanSrv
  };
}

export async function dispatchManagerGoal(
  supervisor,
  {
    project = null,
    theme = null,
    goal = "",
    mode = "auto",
    targetKey = null,
    serverId = null,
    hostNodeId = null,
    location = null,
    runtime = null,
    cwd = null,
    provider = null,
    model = null,
    effort = null,
    modeId = null,
    images = null,
    factory = null,
    decisionsFetch = null,
    deadlineAt = null
  } = {}
) {
  const cleanGoal = String(goal ?? "").trim();
  if (!cleanGoal) {
    throw new Error("Provide a non-empty manager goal or directive.");
  }
  if (cleanGoal.length > 4000) {
    throw new Error("Goal exceeds 4,000 characters.");
  }

  const normalizedMode = ["preview", "auto", "execute", "force_new"].includes(String(mode ?? "auto").toLowerCase())
    ? String(mode ?? "auto").toLowerCase()
    : "auto";
  // Each manager dispatch is a distinct execution, even when it repeats the
  // same wording. The returned Work id is reused only for the post-start
  // owner attachment, so no completed execution can hide a rerun.
  const dispatchId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${shortHash(`${cleanGoal}:${project ?? ""}:${theme ?? ""}`)}`;

  // A dispatch is never allowed to outrun its durable outcome contract.  This
  // record is written before any message is sent or new Paseo session starts,
  // so failed delivery, idle owners, and restarts still leave one truthful
  // item for Work and project-scoped Ask Supervisor to reconcile.
  const persistDispatchOutcome = ({ projectName = null, themeName = theme, threadKey = null, ownerLabel = null, workflowStage = "queued", nextAction = null } = {}) => {
    if (normalizedMode === "preview") return null;
    if (typeof supervisor?.trackWork !== "function") throw new Error("Cannot dispatch without durable Active Work tracking.");
    const resolvedProject = projectName || project || "General";
    return supervisor.trackWork({
      project: resolvedProject,
      theme: themeName || null,
      goal: cleanGoal,
      originalAsk: cleanGoal,
      doneCriteria: "Owner evidence confirms the requested outcome and the owner check is verified.",
      acceptanceCriteria: "Owner evidence confirms the requested outcome and the owner check is verified.",
      // A label-only pre-start record is intentionally unassigned. If Paseo
      // returns a session key later, the follow-up update binds that same
      // durable record to the actual owner; a timeout can still be auto-bound.
      owner: threadKey
        ? { threadKey, label: ownerLabel || threadKey }
        : { kind: "unassigned", label: ownerLabel || "Assigned owner" },
      currentStep: "Dispatch recorded; awaiting owner evidence",
      nextMilestone: nextAction || VERIFY_DISPATCH_OUTCOME,
      nextAction: nextAction || VERIFY_DISPATCH_OUTCOME,
      nextActionOwner: ownerLabel || "Assigned owner",
      workflowStage,
      executionHealth: "unknown",
      cadence: "hourly",
      permittedNudges: supervisor?.store?.preferences?.()?.defaultPermittedNudges ?? "propose_only",
      dispatching: true,
      resetVerification: true,
      dedupeKey: dispatchDedupeKey(resolvedProject, themeName, cleanGoal, dispatchId)
    });
  };
  const recordDeliveryFailure = (persisted, sent) => {
    const item = persisted?.item;
    if (!item || typeof supervisor?.trackWork !== "function") return;
    const detail = clampText(sent?.delivery?.detail || "Owner delivery was blocked.", 240);
    supervisor.trackWork({
      id: item.id,
      project: item.project,
      theme: item.theme,
      goal: item.goal,
      state: "blocked",
      blocker: `Dispatch delivery blocked: ${detail}`,
      currentStep: "Dispatch recorded; delivery not confirmed",
      nextAction: blockedDispatchNextStep(detail),
      workflowStage: item.workflowStage || "implementing",
      permittedNudges: "none"
    });
  };
  const recordRecoveredOwner = (persisted, sent) => {
    const item = persisted?.item;
    const recovered = sent?.delivery?.recoveredSession;
    if (!item || !recovered?.key || typeof supervisor?.trackWork !== "function") return;
    supervisor.trackWork({
      id: item.id,
      project: item.project,
      theme: item.theme,
      goal: item.goal,
      threadKey: recovered.key,
      owner: { threadKey: recovered.key, label: recovered.title || recovered.workspace || recovered.key },
      currentStep: "Replacement owner session received the dispatch; awaiting fresh evidence",
      nextAction: VERIFY_DISPATCH_OUTCOME,
      workflowStage: item.workflowStage || "implementing"
    });
  };

  // An exec launch is not a delivery receipt. Tie this exact dispatch to
  // its child action; a late exit must never overwrite a reassigned goal.
  const recordExistingDispatch = (persisted, sent, threadKey, reason) => {
    const child = sent?.delivery;
    const pending = child?.status === "sent" && typeof child.done?.then === "function";
    const delivery = pending
      ? { ...child, status: "queued", detail: "Background delivery started; awaiting a receipt." }
      : child;
    const status = delivery?.status ?? "blocked";
    const accepted = status === "sent" || status === "queued";
    if (!accepted) recordDeliveryFailure(persisted, sent);
    else if (!pending) recordRecoveredOwner(persisted, sent);
    const action = supervisor.store?.recordAction?.({
      kind: "dispatch-goal", playbook: "manager-dispatch", threadKey,
      status: accepted ? status : "blocked", by: "owner", reason: clampText(reason, 240),
      ...(pending ? { deliveryActionId: child.actionId, goalId: persisted.item.id } : {})
    });
    if (pending) {
      const { id, updatedAt, goal } = persisted.item;
      const settle = reached => {
        const receipt = child.actionId && supervisor.store?.action?.(child.actionId);
        if (receipt && receipt.threadKey !== threadKey) return;
        // A detached writer is still running. Do not assume it succeeded.
        if (reached === true && receipt?.running) return;
        const failed = reached !== true || receipt?.status === "failed";
        const detail = failed
          ? (/writer-locked/i.test(receipt?.detail ?? "")
            ? "Writer locked. Check the existing turn and its receipt before any retry."
            : "Background delivery unconfirmed. Check the existing turn before any retry.")
          : "Background delivery confirmed; outcome not yet verified.";
        if (action?.id) supervisor.store?.updateAction?.(action.id, { status: failed ? "failed" : "sent", detail });
        const current = supervisor.activeWork?.state?.items?.find(x => x.id === id);
        if (failed && current?.owner?.threadKey === threadKey && current.goal === goal && current.updatedAt === updatedAt
            && current.state === "active" && !current.outcomeVerified && !current.archivedAt) {
          recordDeliveryFailure(persisted, { delivery: { detail } });
        }
        supervisor.emitFleet?.("goal-dispatched");
      };
      void Promise.resolve(child.exitedSuccessfully ?? child.done).then(settle, () => settle(false)).catch(() => {
        // A persistence failure must not cause a second send.
        supervisor.emitFleet?.("active-work-updated");
      });
    }
    return { ok: accepted, status: status === "queued" ? "queued_existing" : (accepted ? "routed_existing" : "blocked"),
      message: delivery?.detail ?? null, delivery: delivery ?? null };
  };

  // Explicit session override (e.g. confirming a previewed chat from UI).
  if (targetKey && normalizedMode !== "preview" && normalizedMode !== "force_new") {
    const cleanKey = String(targetKey).trim();
    if (!isThreadKey(cleanKey)) {
      throw new Error(`Invalid session key "${clampText(cleanKey, 80)}".`);
    }
    const known = supervisor?.lastThreads?.get?.(cleanKey) ?? supervisor?.knownThreads?.get?.(cleanKey) ?? null;
    const knownTitle = clampText(redactSecrets(known?.title || known?.workspace || cleanKey), 120);
    const archived = known && evaluateSessionRoutability(known, supervisor).archived;
    const knownState = archived ? "archived" : known?.agentStatus ?? "unknown";
    // An explicit destination is not permission to wake another session.
    // Repeated scans of the very same undeliverable assignment should
    // leave one open record, not evict unrelated work from the inventory.
    if (archived) {
      const projectName = project || known?.workspace || "General";
      const prior = supervisor.activeWork?.state?.items?.find((item) =>
        item.owner?.threadKey === cleanKey && item.goal === cleanGoal && item.project === projectName
        && (item.theme || null) === (theme || null) && !item.outcomeVerified && item.state === "blocked"
        && /^Dispatch delivery blocked: .*archived\b/i.test(item.blocker));
      const delivery = { status: "blocked", detail: "Target session is archived. " + blockedDispatchNextStep("archived") };
      if (!prior) {
        const pending = persistDispatchOutcome({ projectName, threadKey: cleanKey, ownerLabel: knownTitle });
        recordDeliveryFailure(pending, { delivery });
      }
      return { ok: false, status: "blocked", delivery, message: delivery.detail,
        matchedSession: { key: cleanKey, title: knownTitle, state: knownState } };
    }
    const persisted = persistDispatchOutcome({ projectName: project || known?.workspace || "General", threadKey: cleanKey, ownerLabel: knownTitle, workflowStage: "implementing", nextAction: "Existing owner acknowledges the request" });
    const sent = await supervisor.sendOwnerMessage(cleanKey, formatManagerDirective(cleanGoal, project || "Project"), { deadlineAt, queue: true, images, goalId: persisted?.item?.id ?? null });
    const result = recordExistingDispatch(persisted, sent, cleanKey, `manager goal routed to ${cleanKey}: ${cleanGoal}`);
    return {
      ...result,
      project: project ? { id: String(project).toLowerCase(), name: String(project) } : null,
      matchedSession: { key: cleanKey, title: knownTitle, state: knownState }
    };
  }

  let hierarchy = await buildFleetHierarchy(supervisor, {
    project: project ? String(project).trim() : null,
    includeArchived: false,
    limit: 50,
    refresh: true,
    factory
  });
  let targetProject = resolveTargetProject(hierarchy.projects, project, cleanGoal);
  if (!targetProject && project) {
    hierarchy = await buildFleetHierarchy(supervisor, { project: null, includeArchived: false, limit: 50, refresh: true, factory });
    targetProject = resolveTargetProject(hierarchy.projects, project, cleanGoal);
  }
  if (!targetProject) {
    const withArchived = await buildFleetHierarchy(supervisor, {
      project: project ? String(project).trim() : null,
      includeArchived: true,
      limit: 50,
      refresh: true,
      factory
    });
    targetProject = resolveTargetProject(withArchived.projects, project, cleanGoal);
  }
  if (!targetProject && cwd && resolveSessionSpawnLocation(supervisor, { location, runtime, probeCreate: false }) === "openagi") {
    const cleanCwd = String(cwd).trim().replace(/\/+$/, "") || "/";
    const derivedName = (typeof project === "string" && project.trim())
      ? project.trim()
      : (path.basename(cleanCwd) || "General");
    const hostId = (typeof hostNodeId === "string" && hostNodeId.trim()) ? hostNodeId.trim() : "local";
    targetProject = {
      id: slugify(derivedName),
      name: derivedName,
      supervisorTitle: `${derivedName} Supervisor`,
      repo: null,
      themes: [],
      referencedPrs: [],
      hosts: [{ serverId: hostId, label: hostId, preferredCwd: cleanCwd, isPaseo: false }],
      defaultTarget: { cwd: cleanCwd, serverId: hostId, hostLabel: hostId }
    };
  }
  if (!targetProject) {
    const available = hierarchy.projects.slice(0, 8).map((p) => p.name).join(", ");
    throw new Error(
      project
        ? `Could not find project "${clampText(project, 80)}". Available projects: ${available || "none"}.`
        : `Specify which project this goal belongs to (available: ${available || "none"}).`
    );
  }

  const dispatchAliases = mergedProjectAliases(supervisor);
  const inferredTheme = inferSessionTheme({ title: cleanGoal }, targetProject.name, { projectAliases: dispatchAliases });
  const themeFilter = theme ? String(theme).trim().toLowerCase() : null;

  // Separate routable sessions from permission-blocked (`waiting`) sessions:
  // never auto-answer a pending permission card, AND never silently spawn a
  // duplicate clone when a `waiting` session clearly owns this exact PR/topic.
  const themeSessions = targetProject.themes
    .filter((t) => !themeFilter || t.id === themeFilter || t.name.toLowerCase().includes(themeFilter))
    .flatMap((t) => t.sessions);
  const waitingSessions = themeSessions.filter(
    (s) => s.wakeable !== false && s.state !== "archived" && (s.state === "waiting" || s.blockedOnPermission)
  );
  const allSessions = themeSessions
    .filter((s) => s.wakeable !== false && s.state !== "archived" && s.state !== "waiting" && !s.blockedOnPermission);

  const goalTerms = extractKeywords(cleanGoal).filter((t) => t !== targetProject.id && t !== targetProject.name.toLowerCase());

  // Consult Active Work bound sessions for this project so an active workstream
  // owner always participates in candidate recall with an ownership boost.
  const activeWorkBoosts = new Map();
  const seenKeys = new Set(allSessions.map((s) => s.key));
  const waitingKeys = new Set(waitingSessions.map((s) => s.key));
  const activeWorkItems = Array.isArray(supervisor?.activeWork?.state?.items) ? supervisor.activeWork.state.items : [];
  for (const aw of activeWorkItems) {
    if (!aw || ["done", "cancelled", "archived"].includes(String(aw.state ?? "").toLowerCase())) continue;
    const awProj = String(aw.project ?? "").trim().toLowerCase();
    const targetNames = new Set([targetProject.id, targetProject.name].map((v) => String(v ?? "").trim().toLowerCase()));
    if (awProj && !targetNames.has(awProj)) continue;
    const awKey = aw.owner?.threadKey ?? aw.threadKey ?? null;
    if (!awKey || waitingKeys.has(awKey)) continue;
    const knownForTheme = supervisor?.lastThreads?.get?.(awKey) ?? supervisor?.knownThreads?.get?.(awKey) ?? null;
    if (themeFilter) {
      const candidateTheme = aw.theme
        ? { id: String(aw.theme).trim().toLowerCase(), name: String(aw.theme).trim() }
        : (knownForTheme ? inferSessionTheme(knownForTheme, targetProject.name, { projectAliases: dispatchAliases }) : null);
      const candId = String(candidateTheme?.id ?? "").toLowerCase();
      const candName = String(candidateTheme?.name ?? "").toLowerCase();
      if (!candidateTheme || (candId !== themeFilter && !candName.includes(themeFilter))) {
        continue;
      }
    }
    const awText = [aw.goal, aw.theme, aw.prRef].filter(Boolean).join(" ");
    const awSim = lexicalSimilarity(cleanGoal, goalTerms, awText, { title: aw.goal, theme: aw.theme });
    if (awSim < 0.22) continue;
    activeWorkBoosts.set(awKey, Math.max(activeWorkBoosts.get(awKey) ?? 0, Math.min(0.32, awSim * 0.55)));
    if (!seenKeys.has(awKey)) {
      const known = supervisor?.lastThreads?.get?.(awKey) ?? supervisor?.knownThreads?.get?.(awKey) ?? null;
      const routability = evaluateSessionRoutability(known, supervisor);
      const isKnownBlocked = routability.blockedOnPermission || routability.state === "waiting";
      if (known && !routability.archived && routability.wakeable) {
        const recalledSession = {
          key: awKey,
          title: known.title || aw.owner?.label || aw.goal,
          workspace: known.workspace || targetProject.name,
          theme: aw.theme || inferredTheme.name,
          state: isKnownBlocked ? "waiting" : routability.state,
          blockedOnPermission: isKnownBlocked,
          host: known.meta?.host || known.meta?.serverId || "local",
          serverId: known.meta?.serverId || "local",
          cwd: known.cwd || known.meta?.paseoCwd || null,
          prRefs: known.prRefs ?? (aw.prRef ? [aw.prRef] : []),
          snippet: known.lastAgentText || aw.currentStep || "",
          lastActivityAt: known.lastActivityAt || aw.updatedAt || null
        };
        if (isKnownBlocked) {
          waitingKeys.add(awKey);
          waitingSessions.push(recalledSession);
        } else {
          seenKeys.add(awKey);
          allSessions.push(recalledSession);
        }
      }
    }
  }

  // Also recall existing sessions via in-memory BM25 search over titles,
  // metadata, and cached recent messages so sessions with generic titles (or
  // wakeable sleeping Paseo sessions or freshly created native coding:* chats)
  // that already hold relevant context are discovered and reused before
  // spawning a new chat.
  const { codingStore, localNodeId } = resolveCodingDeps(supervisor, { create: false });
  const searchBoosts = new Map();
  if (normalizedMode !== "force_new" && cleanGoal.trim()) {
    try {
      const knownPool = new Map([
        ...(supervisor?.knownThreads ?? []),
        ...(supervisor?.lastThreads ?? [])
      ]);
      if (codingStore) {
        try {
          for (const ct of listCodingFleetThreads(codingStore, { includeArchived: false })) {
            if (ct?.key && !knownPool.has(ct.key)) knownPool.set(ct.key, ct);
          }
        } catch { /* best-effort coding thread recall */ }
      }
      const stateForSearch = supervisor?.getState?.() ?? { snapshot: supervisor?.store?.snapshot ?? null };
      const searchHit = searchFleet(stateForSearch, {
        query: cleanGoal.slice(0, 300),
        limit: 12,
        natural: true,
        includeScores: true
      }, knownPool);
      const normalizeRepoSlug = (raw) => {
        if (typeof raw !== "string") return null;
        const cleaned = raw
          .trim()
          .replace(/^https?:\/\/github\.com\//i, "")
          .replace(/\.git$/i, "")
          .replace(/^\/+|\/+$/g, "");
        const match = cleaned.match(/^([a-z0-9_.-]+\/[a-z0-9_.-]+)$/i);
        return match ? match[1].toLowerCase() : null;
      };
      const sessionCanonicalRepo = (th, hitRow = null) => {
        const direct = normalizeRepoSlug(th?.repo ?? th?.meta?.repo ?? hitRow?.repo ?? null);
        if (direct) return direct;
        const refRepos = new Set();
        for (const ref of Array.isArray(th?.prRefs) ? th.prRefs : []) {
          const slug = normalizeRepoSlug(String(ref ?? "").split("#")[0]);
          if (slug) refRepos.add(slug);
        }
        return refRepos.size === 1 ? [...refRepos][0] : null;
      };
      const targetRepos = new Set();
      const addRepo = (raw) => {
        const slug = normalizeRepoSlug(raw);
        if (slug) targetRepos.add(slug);
      };
      addRepo(targetProject.repo);
      for (const pr of Array.isArray(targetProject.referencedPrs) ? targetProject.referencedPrs : []) {
        addRepo(String(typeof pr === "string" ? pr : pr?.ref ?? "").split("#")[0]);
      }
      for (const s of [...allSessions, ...waitingSessions]) {
        addRepo(s?.repo);
        const k = s?.key ? knownPool.get(s.key) : null;
        if (k) addRepo(sessionCanonicalRepo(k));
      }
      const otherProjectRepos = new Set();
      const foreignProjectKeys = new Set();
      for (const p of Array.isArray(hierarchy.projects) ? hierarchy.projects : []) {
        if (!p || p.id === targetProject.id) continue;
        const pRepo = normalizeRepoSlug(p.repo);
        if (pRepo) otherProjectRepos.add(pRepo);
        for (const t of Array.isArray(p.themes) ? p.themes : []) {
          for (const s of Array.isArray(t?.sessions) ? t.sessions : []) {
            if (s?.key) {
              foreignProjectKeys.add(s.key);
              const fk = knownPool.get(s.key);
              const fRepo = fk ? sessionCanonicalRepo(fk) : null;
              if (fRepo && !targetRepos.has(fRepo)) otherProjectRepos.add(fRepo);
            }
          }
        }
      }
      const targetNames = new Set(
        [
          targetProject.id,
          targetProject.name,
          ...[...targetRepos].map((r) => r.split("/").pop())
        ]
          .filter(Boolean)
          .map((v) => String(v).trim().toLowerCase())
      );
      for (const hit of searchHit?.scoredResults ?? []) {
        if (!hit?.key || waitingKeys.has(hit.key) || foreignProjectKeys.has(hit.key)) continue;
        const known = knownPool.get(hit.key) ?? null;
        if (!known) continue;
        const knownRepo = sessionCanonicalRepo(known, hit);
        // Reject sessions with a conflicting canonical repository before applying
        // workspace-name matching (e.g. a session in `other/website` whose workspace
        // happens to be named `api` must never be recalled for `acme/api`).
        if (targetRepos.size > 0 && knownRepo && !targetRepos.has(knownRepo)) continue;
        if (targetRepos.size === 0 && knownRepo && otherProjectRepos.has(knownRepo)) continue;
        const repoMatched = Boolean(targetRepos.size > 0 && knownRepo && targetRepos.has(knownRepo));
        if (!repoMatched) {
          const explicitProj = String(known.project ?? hit.project ?? "").trim().toLowerCase();
          if (explicitProj && !targetNames.has(explicitProj)) continue;
          const hitProjNames = [
            explicitProj || null,
            hit.workspace,
            known.workspace,
            knownRepo ? knownRepo.split("/").pop() : null
          ].filter(Boolean).map((v) => String(v).trim().toLowerCase());
          if (!hitProjNames.some((n) => targetNames.has(n))) continue;
        }
        const routability = evaluateSessionRoutability(known, supervisor);
        if (routability.archived || !routability.wakeable || routability.state === "error") continue;
        if (themeFilter) {
          const candidateTheme = inferSessionTheme(known, targetProject.name, { projectAliases: dispatchAliases });
          const candId = String(candidateTheme?.id ?? "").toLowerCase();
          const candName = String(candidateTheme?.name ?? "").toLowerCase();
          if (!candidateTheme || (candId !== themeFilter && !candName.includes(themeFilter))) continue;
        }
        const boost = Math.min(0.24, Math.max(0.06, (Number(hit.score) || 0) * 0.015));
        searchBoosts.set(hit.key, Math.max(searchBoosts.get(hit.key) ?? 0, boost));
        if (!seenKeys.has(hit.key)) {
          const isKnownBlocked = routability.blockedOnPermission || routability.state === "waiting";
          const recalledSession = {
            key: hit.key,
            title: known.title || hit.title || hit.key,
            workspace: known.workspace || targetProject.name,
            theme: inferSessionTheme(known, targetProject.name, { projectAliases: dispatchAliases }).name || inferredTheme.name,
            state: isKnownBlocked ? "waiting" : routability.state,
            blockedOnPermission: isKnownBlocked,
            host: known.meta?.host || known.meta?.serverId || hit.host || "local",
            serverId: known.meta?.serverId || "local",
            cwd: known.cwd || known.meta?.paseoCwd || null,
            prRefs: known.prRefs ?? (hit.prRef ? [hit.prRef] : []),
            snippet: hit.snippet || known.lastAgentText || "",
            lastActivityAt: known.lastActivityAt || hit.lastActivityAt || null
          };
          if (isKnownBlocked) {
            waitingKeys.add(hit.key);
            waitingSessions.push(recalledSession);
          } else {
            seenKeys.add(hit.key);
            allSessions.push(recalledSession);
          }
        }
      }
    } catch { /* best-effort BM25 recall */ }
  }

  const preRanked = allSessions
    .map((s) => {
      const surfaceText = [s.title, s.workspace, s.theme, ...(s.prRefs ?? []), s.snippet].filter(Boolean).join(" ");
      const baseSurface = lexicalSimilarity(cleanGoal, goalTerms, surfaceText, s);
      const awBoost = activeWorkBoosts.get(s.key) ?? 0;
      const searchBoost = searchBoosts.get(s.key) ?? 0;
      return {
        session: s,
        surfaceScore: Math.min(1, baseSurface + awBoost + searchBoost),
        activeWorkBoost: awBoost,
        searchBoost,
        recentContext: s.snippet ?? "",
        transcriptMessages: []
      };
    })
    .sort((a, b) =>
      (b.surfaceScore - a.surfaceScore)
      || ((a.session.state === "running" ? 0 : a.session.state === "idle" ? 1 : 2) - (b.session.state === "running" ? 0 : b.session.state === "idle" ? 1 : 2))
      || String(b.session.lastActivityAt ?? "").localeCompare(String(a.session.lastActivityAt ?? ""))
    );

  if (normalizedMode !== "force_new" && preRanked.length > 0) {
    await batchHydrateCandidateTranscripts(supervisor, preRanked.slice(0, 8), { factory });
  }

  const goalPrNumbers = new Set([...cleanGoal.matchAll(/(?:^|[\s(/])(?:pr\s*)?#(\d{2,6})\b/gi)].map((m) => m[1]));
  for (const entry of preRanked) {
    const combinedText = [
      entry.session.title,
      entry.session.workspace,
      entry.session.theme,
      ...(entry.session.prRefs ?? []),
      entry.recentContext
    ].filter(Boolean).join("\n");
    const sessionPrNumbers = new Set([
      ...[...String(entry.session.title ?? "").matchAll(/(?:^|[\s(/])(?:pr\s*)?#(\d{2,6})\b/gi)].map((m) => m[1]),
      ...(entry.session.prRefs ?? []).map((r) => String(r).split("#")[1]).filter(Boolean)
    ]);
    const prBoost = goalPrNumbers.size > 0 && [...goalPrNumbers].some((n) => sessionPrNumbers.has(n)) ? 0.85 : 0;
    entry.prBoost = prBoost;
    const rawLex = lexicalSimilarity(cleanGoal, goalTerms, combinedText, entry.session);
    entry.lexicalScore = Math.min(1, Math.max(entry.surfaceScore, rawLex + (entry.activeWorkBoost ?? 0) + (entry.searchBoost ?? 0), prBoost));
    entry.decisionProb = null;
  }

  // Cross-project title guard: never let a thread explicitly named after another
  // project (e.g. "Execute the approved AI SEO measurement follow-up...") win
  // when dispatching a goal for a different project (e.g. "openAGI") unless the
  // goal itself names that other project or matches an exact PR number.
  const GENERIC_PROJECT_LABELS = new Set(["general", "other", "misc", "default", "work"]);
  const targetNameLow = String(targetProject.name ?? "").trim().toLowerCase();
  const targetIdLow = String(targetProject.id ?? "").trim().toLowerCase();
  const otherProjectLabels = [];
  const seenOtherLabels = new Set();
  const considerOtherLabel = (raw) => {
    const clean = String(raw ?? "").trim().toLowerCase();
    if (clean.length < 4 || GENERIC_PROJECT_LABELS.has(clean)) return;
    if (clean === targetNameLow || clean === targetIdLow) return;
    if (targetNameLow.includes(clean) || targetIdLow.includes(clean)) return;
    if (seenOtherLabels.has(clean)) return;
    seenOtherLabels.add(clean);
    otherProjectLabels.push(clean);
  };
  for (const p of Array.isArray(hierarchy.projects) ? hierarchy.projects : []) {
    if (!p || p.id === targetProject.id) continue;
    considerOtherLabel(p.name);
    considerOtherLabel(p.id);
  }
  for (const thSource of [
    supervisor?.getState?.()?.snapshot?.threads,
    supervisor?.lastThreads?.values?.(),
    supervisor?.knownThreads?.values?.()
  ]) {
    if (!thSource) continue;
    for (const th of thSource) {
      considerOtherLabel(th?.project);
      considerOtherLabel(th?.workspace);
    }
  }
  const matchesProjectLabel = (text, label) => {
    if (!text || !label) return false;
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[-\s]+/g, "[-\\s]+");
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i").test(String(text));
  };
  const hasCrossProjectTitleMismatch = (title) => {
    const cleanTitle = String(title ?? "");
    if (!cleanTitle) return false;
    for (const label of otherProjectLabels) {
      if (matchesProjectLabel(cleanTitle, label) && !matchesProjectLabel(cleanGoal, label)) {
        return true;
      }
    }
    return false;
  };

  // Check if a permission-blocked (`waiting`) session is the clear owner of this
  // PR/topic so we surface it instead of spawning a duplicate clone.
  let matchedWaitingOwner = null;
  if (normalizedMode !== "force_new" && waitingSessions.length > 0) {
    for (const ws of waitingSessions) {
      const wsText = [ws.title, ws.workspace, ws.theme, ...(ws.prRefs ?? []), ws.snippet].filter(Boolean).join(" ");
      const wsPrNums = new Set([
        ...[...String(ws.title ?? "").matchAll(/(?:^|[\s(/])(?:pr\s*)?#(\d{2,6})\b/gi)].map((m) => m[1]),
        ...(ws.prRefs ?? []).map((r) => String(r).split("#")[1]).filter(Boolean)
      ]);
      const wsPrHit = goalPrNumbers.size > 0 && [...goalPrNumbers].some((n) => wsPrNums.has(n));
      if (!wsPrHit && hasCrossProjectTitleMismatch(ws.title)) continue;
      const wsLex = lexicalSimilarity(cleanGoal, goalTerms, wsText, ws);
      const score = wsPrHit ? 0.9 : wsLex;
      if (score >= 0.48 && (!matchedWaitingOwner || score > matchedWaitingOwner.score)) {
        matchedWaitingOwner = { session: ws, score };
      }
    }
  }

  preRanked.sort((a, b) => b.lexicalScore - a.lexicalScore);

  const decisionsCfg = supervisor?.config?.decisions ?? {};
  let usedDecisionsModel = false;
  // OpenAGI's model budget is spent: lexical matching only (as with Decisions off).
  if (normalizedMode !== "force_new" && preRanked.length > 0 && decisionsCfg.enabled && decisionsCfg.apiKey && !supervisor?.modelBudgetPause?.()) {
    const matcherCandidates = preRanked.slice(0, 6).map((e) => ({
      key: e.session.key,
      title: e.session.title,
      theme: e.session.theme,
      state: e.session.state,
      prRefs: e.session.prRefs,
      recentContext: e.recentContext
    }));
    const decisionRes = await matchGoalWithDecisions({
      goal: cleanGoal,
      project: targetProject.name,
      candidates: matcherCandidates,
      apiKey: decisionsCfg.apiKey,
      url: decisionsCfg.url || DEFAULT_DECISIONS_URL,
      model: decisionsCfg.model || DEFAULT_DECISIONS_MODEL,
      timeoutMs: decisionsCfg.timeoutMs || DEFAULT_DECISIONS_TIMEOUT_MS,
      fetchImpl: decisionsFetch ?? supervisor?.deps?.decisionsFetch ?? globalThis.fetch,
      // The Supervisor's usage meter (usage-meter.js), when there is one.
      meter: typeof supervisor?.usage?.model === "function" ? (record) => supervisor.usage.model("decisions:goal-match", record) : null
    });
    if (decisionRes.ok) {
      usedDecisionsModel = true;
      for (const entry of preRanked) {
        if (decisionRes.scores.has(entry.session.key)) {
          entry.decisionProb = decisionRes.scores.get(entry.session.key);
        }
      }
    }
  }

  for (const entry of preRanked) {
    entry.finalScore = typeof entry.decisionProb === "number"
      ? entry.decisionProb * 0.75 + entry.lexicalScore * 0.25
      : entry.lexicalScore;
  }
  preRanked.sort((a, b) => b.finalScore - a.finalScore);

  for (const entry of preRanked) {
    entry.crossProjectTitleMismatch = (entry.prBoost ?? 0) < 0.85 && hasCrossProjectTitleMismatch(entry.session?.title);
  }
  const eligibleCandidates = preRanked.filter((entry) => !entry.crossProjectTitleMismatch);
  const best = eligibleCandidates[0] ?? null;
  const strongExistingMatch = normalizedMode !== "force_new" && Boolean(best) && (
    (best.prBoost ?? 0) >= 0.85
    || (usedDecisionsModel
      ? ((best.decisionProb ?? 0) >= 0.48 || ((best.decisionProb ?? 0) >= 0.35 && best.lexicalScore >= 0.38))
      : best.lexicalScore >= 0.28)
  );

  const spawnTarget = resolveValidatedSpawnTarget(targetProject, cwd, serverId);
  const resolvedCwd = spawnTarget.cwd;
  const resolvedServerId = spawnTarget.serverId;
  const suggestedTitle = clampTitleFromGoal(cleanGoal, targetProject.name);
  const newSessionTarget = {
    serverId: resolvedServerId,
    hostLabel: spawnTarget.hostLabel,
    cwd: resolvedCwd,
    suggestedTitle
  };
  const projectSummary = {
    id: targetProject.id,
    name: targetProject.name,
    supervisorTitle: targetProject.supervisorTitle,
    repo: targetProject.repo
  };

  const formatCandidate = (entry) => entry ? ({
    key: entry.session.key,
    title: entry.session.title,
    theme: entry.session.theme,
    state: entry.session.state,
    host: entry.session.host,
    serverId: entry.session.serverId,
    cwd: entry.session.cwd,
    prRefs: entry.session.prRefs,
    confidence: Number(entry.finalScore.toFixed(2)),
    decisionProbability: typeof entry.decisionProb === "number" ? Number(entry.decisionProb.toFixed(2)) : null,
    lexicalScore: Number(entry.lexicalScore.toFixed(2)),
    transcriptPreview: entry.transcriptMessages,
    openChat: entry.session.openChat ?? null
  }) : null;

  if (strongExistingMatch) {
    const matchedSummary = formatCandidate(best);
    const alternatives = preRanked.slice(1, 4).filter((e) => e.finalScore >= 0.22).map(formatCandidate);

    if (normalizedMode === "preview") {
      return {
        ok: true,
        status: "suggest_existing",
        project: projectSummary,
        inferredTheme: inferredTheme.name,
        candidatesChecked: allSessions.length,
        matchedSession: matchedSummary,
        alternatives,
        newSessionTarget
      };
    }

    const directive = formatManagerDirective(cleanGoal, targetProject.name);
    const persisted = persistDispatchOutcome({
      projectName: targetProject.name,
      themeName: theme || inferredTheme.name,
      threadKey: best.session.key,
      ownerLabel: best.session.title || best.session.workspace,
      workflowStage: "implementing",
      nextAction: "Existing owner acknowledges the request"
    });
    const sent = await supervisor.sendOwnerMessage(best.session.key, directive, { deadlineAt, queue: true, images, goalId: persisted?.item?.id ?? null });
    const result = recordExistingDispatch(persisted, sent, best.session.key, `routed manager goal to existing ${targetProject.name} session "${best.session.title}" (conf=${matchedSummary.confidence})`);
    supervisor?.emitFleet?.("goal-dispatched");
    return {
      ...result,
      project: projectSummary,
      inferredTheme: best.session.theme || inferredTheme.name,
      candidatesChecked: allSessions.length,
      matchedSession: matchedSummary,
      alternatives,
      newSessionTarget
    };
  }

  if (!strongExistingMatch && matchedWaitingOwner && normalizedMode !== "force_new") {
    const waitingSummary = formatCandidate({
      session: matchedWaitingOwner.session,
      finalScore: matchedWaitingOwner.score,
      decisionProb: null,
      lexicalScore: matchedWaitingOwner.score,
      transcriptMessages: []
    });
    return {
      ok: false,
      status: "blocked_waiting_session",
      message: `Existing ${targetProject.name} session "${matchedWaitingOwner.session.title}" is waiting on a permission prompt; unblock it instead of spawning a duplicate session.`,
      project: projectSummary,
      inferredTheme: matchedWaitingOwner.session.theme || inferredTheme.name,
      candidatesChecked: allSessions.length + waitingSessions.length,
      matchedSession: waitingSummary,
      newSessionTarget
    };
  }

  // Safety-net reconciliation & reuse check before spawning a new session:
  // 1) Reconcile any matching prior timed-out launch (so a timed-out
  //    fleet_start_session followed by fleet_dispatch_goal never creates a duplicate).
  // 2) Run findReusableSession across both native coding:* and Paseo chats so
  //    recently created or closely worded sessions are routed to instead of cloned.
  if (!strongExistingMatch && normalizedMode !== "force_new") {
    const launchDesc = buildLaunchDescriptor({
      cwd: resolvedCwd,
      repo: targetProject.repo,
      projectName: targetProject.name,
      workspaceLabel: targetProject.name,
      title: suggestedTitle,
      prompt: cleanGoal,
      serverId: resolvedServerId
    });
    const reconciledThread = await reconcileRecentAmbiguousLaunch(supervisor, launchDesc, {
      codingStore,
      factory
    });
    if (reconciledThread) {
      const reconciledRoutability = evaluateSessionRoutability(reconciledThread, supervisor);
      const reconciledTheme = inferSessionTheme(reconciledThread, targetProject.name, { projectAliases: dispatchAliases });
      const reconciledEntry = {
        session: {
          key: reconciledThread.key,
          title: reconciledThread.title || suggestedTitle,
          workspace: reconciledThread.workspace || targetProject.name,
          theme: reconciledTheme.name || inferredTheme.name,
          state: reconciledRoutability.state,
          host: reconciledThread.meta?.host || reconciledThread.meta?.serverId || reconciledThread.meta?.hostNodeId || resolvedServerId || "local",
          serverId: reconciledThread.meta?.serverId || reconciledThread.meta?.hostNodeId || resolvedServerId || "local",
          cwd: reconciledThread.meta?.paseoCwd || reconciledThread.cwd || resolvedCwd,
          prRefs: reconciledThread.prRefs ?? [],
          openChat: reconciledThread.openChat ?? null
        },
        finalScore: 0.9,
        decisionProb: null,
        lexicalScore: 0.9,
        transcriptMessages: []
      };
      const matchedSummary = formatCandidate(reconciledEntry);
      if (normalizedMode === "preview") {
        return {
          ok: true,
          status: "suggest_existing",
          reconciled: true,
          project: projectSummary,
          inferredTheme: reconciledEntry.session.theme,
          candidatesChecked: allSessions.length,
          matchedSession: matchedSummary,
          alternatives: [],
          newSessionTarget
        };
      }
      persistDispatchOutcome({
        projectName: targetProject.name,
        themeName: theme || reconciledEntry.session.theme,
        threadKey: reconciledThread.key,
        ownerLabel: reconciledEntry.session.title,
        workflowStage: "implementing",
        nextAction: "Reconciled session continues executing the request"
      });
      supervisor?.store?.recordAction?.({
        kind: "dispatch-goal",
        playbook: "manager-dispatch",
        threadKey: reconciledThread.key,
        status: "reused",
        by: "owner",
        reason: clampText(`reconciled ${targetProject.name} session "${reconciledEntry.session.title}" created during prior timed-out launch`, 240)
      });
      supervisor?.emitFleet?.("goal-dispatched");
      return {
        ok: true,
        status: "reused_existing",
        reused: true,
        reconciled: true,
        reusedReason: "reconciled session created during prior timed-out launch",
        project: projectSummary,
        inferredTheme: reconciledEntry.session.theme,
        candidatesChecked: allSessions.length,
        matchedSession: matchedSummary,
        newSessionTarget
      };
    }

    const safetyReuseHit = findReusableSession(supervisor, {
      cwd: resolvedCwd,
      serverId: resolvedServerId,
      workspaceLabel: targetProject.name,
      repo: targetProject.repo,
      explicitServerId: Boolean(serverId),
      explicitCwd: Boolean(cwd),
      title: suggestedTitle,
      prompt: cleanGoal,
      kinds: ["coding", "paseo"],
      codingStore,
      localNodeId
    });
    const safetyThread = safetyReuseHit?.thread ?? null;
    if (safetyThread) {
      const safetyTheme = inferSessionTheme(safetyThread, targetProject.name, { projectAliases: dispatchAliases });
      const themeAllowed = !themeFilter
        || String(safetyTheme?.id ?? "").toLowerCase() === themeFilter
        || String(safetyTheme?.name ?? "").toLowerCase().includes(themeFilter);
      if (themeAllowed) {
        const safetyRoutability = evaluateSessionRoutability(safetyThread, supervisor);
        const safetyEntry = {
          session: {
            key: safetyThread.key,
            title: safetyThread.title || safetyThread.workspace || safetyThread.key,
            workspace: safetyThread.workspace || targetProject.name,
            theme: safetyTheme.name || inferredTheme.name,
            state: safetyRoutability.state,
            host: safetyThread.meta?.host || safetyThread.meta?.serverId || safetyThread.meta?.hostNodeId || resolvedServerId || "local",
            serverId: safetyThread.meta?.serverId || safetyThread.meta?.hostNodeId || resolvedServerId || "local",
            cwd: safetyThread.meta?.paseoCwd || safetyThread.cwd || resolvedCwd,
            prRefs: safetyThread.prRefs ?? [],
            openChat: safetyThread.openChat ?? null
          },
          finalScore: Math.min(1, Number(safetyReuseHit.score) || 0.75),
          decisionProb: null,
          lexicalScore: Math.min(1, Number(safetyReuseHit.score) || 0.75),
          transcriptMessages: []
        };
        const matchedSummary = formatCandidate(safetyEntry);
        if (safetyRoutability.blockedOnPermission || safetyRoutability.state === "waiting") {
          return {
            ok: false,
            status: "blocked_waiting_session",
            message: `Existing ${targetProject.name} session "${safetyEntry.session.title}" is waiting on a permission prompt; unblock it instead of spawning a duplicate session.`,
            project: projectSummary,
            inferredTheme: safetyEntry.session.theme,
            candidatesChecked: allSessions.length + waitingSessions.length,
            matchedSession: matchedSummary,
            newSessionTarget
          };
        }
        if (normalizedMode === "preview") {
          return {
            ok: true,
            status: "suggest_existing",
            project: projectSummary,
            inferredTheme: safetyEntry.session.theme,
            candidatesChecked: allSessions.length,
            matchedSession: matchedSummary,
            alternatives: [],
            newSessionTarget
          };
        }
        const directive = formatManagerDirective(cleanGoal, targetProject.name);
        const persistedReuse = persistDispatchOutcome({
          projectName: targetProject.name,
          themeName: theme || safetyEntry.session.theme,
          threadKey: safetyThread.key,
          ownerLabel: safetyEntry.session.title,
          workflowStage: "implementing",
          nextAction: "Existing owner acknowledges the request"
        });
        const sent = await supervisor.sendOwnerMessage(safetyThread.key, directive, { deadlineAt, queue: true, images, goalId: persistedReuse?.item?.id ?? null });
        const result = recordExistingDispatch(persistedReuse, sent, safetyThread.key, `routed manager goal to existing ${targetProject.name} session "${safetyEntry.session.title}" (${safetyReuseHit.reason || "safety reuse"})`);
        supervisor?.emitFleet?.("goal-dispatched");
        return {
          ...result,
          project: projectSummary,
          inferredTheme: safetyEntry.session.theme,
          candidatesChecked: allSessions.length,
          matchedSession: matchedSummary,
          alternatives: [],
          newSessionTarget
        };
      }
    }
  }

  if (!cwd && isBareHomeOrTempDir(resolvedCwd)) {
    throw new Error(
      `Refusing to start a new "${project || targetProject.name}" session in bare directory "${resolvedCwd || "(none)"}" — specify a project checkout cwd or reuse an existing session.`
    );
  }

  if (normalizedMode === "preview") {
    return {
      ok: true,
      status: "suggest_new",
      project: projectSummary,
      inferredTheme: inferredTheme.name,
      candidatesChecked: allSessions.length,
      topExistingCandidate: formatCandidate(best),
      newSessionTarget
    };
  }

  const persisted = persistDispatchOutcome({
    projectName: targetProject.name,
    themeName: theme || inferredTheme.name,
    ownerLabel: suggestedTitle,
    workflowStage: "queued",
    nextAction: "New owner session starts and acknowledges the request"
  });
  const created = await (typeof supervisor?.startPaseoSession === "function"
    ? supervisor.startPaseoSession({
        workspace: targetProject.name,
        project: targetProject.name,
        cwd: resolvedCwd,
        serverId: resolvedServerId,
        ...(hostNodeId ? { hostNodeId } : {}),
        ...(location ? { location } : {}),
        ...(runtime ? { runtime } : {}),
        title: suggestedTitle,
        prompt: cleanGoal,
        provider,
        model,
        effort,
        modeId,
        images,
        forceNew: normalizedMode === "force_new",
        factory
      })
    : startPaseoSession(supervisor, {
        workspace: targetProject.name,
        project: targetProject.name,
        cwd: resolvedCwd,
        serverId: resolvedServerId,
        ...(hostNodeId ? { hostNodeId } : {}),
        ...(location ? { location } : {}),
        ...(runtime ? { runtime } : {}),
        title: suggestedTitle,
        prompt: cleanGoal,
        provider,
        model,
        effort,
        modeId,
        images,
        forceNew: normalizedMode === "force_new",
        factory
    }));

  if (created?.status === "blocked") {
    supervisor?.store?.recordAction?.({
      kind: "dispatch-goal",
      playbook: "manager-dispatch-new",
      threadKey: created.key ?? null,
      status: "blocked",
      by: "owner",
      reason: clampText(created?.delivery?.detail || `existing ${targetProject.name} session blocked delivery`, 240)
    });
    return {
      ok: false,
      status: "blocked",
      project: projectSummary,
      inferredTheme: inferredTheme.name,
      candidatesChecked: allSessions.length,
      createdSession: created,
      delivery: created.delivery ?? null
    };
  }

  if (created?.key && typeof supervisor?.trackWork === "function") {
    supervisor.trackWork({
      id: persisted?.item?.id,
      project: targetProject.name,
      theme: theme || inferredTheme.name,
      goal: cleanGoal,
      dedupeKey: persisted?.item?.dedupeKey ?? dispatchDedupeKey(targetProject.name, theme || inferredTheme.name, cleanGoal, dispatchId),
      owner: { threadKey: created.key, label: created.title || suggestedTitle },
      currentStep: "Owner session started; awaiting first meaningful evidence",
      workflowStage: "implementing",
      nextMilestone: VERIFY_DISPATCH_OUTCOME,
      nextAction: VERIFY_DISPATCH_OUTCOME,
      nextActionOwner: created.title || suggestedTitle,
      permittedNudges: supervisor?.store?.preferences?.()?.defaultPermittedNudges ?? "propose_only",
      dispatching: true,
      resetVerification: true
    });
  }

  supervisor?.store?.recordAction?.({
    kind: "dispatch-goal",
    playbook: "manager-dispatch-new",
    threadKey: created.key,
    status: "sent",
    by: "owner",
    reason: clampText(`started new ${targetProject.name} session "${suggestedTitle}" for manager goal`, 240)
  });
  supervisor?.emitFleet?.("goal-started-session");

  if (created?.reused === true) {
    return {
      ok: created.ok !== false,
      status: created.status === "queued_existing" ? "queued_existing" : "reused_existing",
      reused: true,
      ...(created.reconciled ? { reconciled: true } : {}),
      ...(created.reusedReason ? { reusedReason: created.reusedReason } : {}),
      project: projectSummary,
      inferredTheme: inferredTheme.name,
      candidatesChecked: allSessions.length,
      matchedSession: {
        key: created.key,
        title: created.title || suggestedTitle,
        theme: inferredTheme.name,
        state: "running",
        host: created.serverId ?? created.hostNodeId ?? resolvedServerId ?? "local",
        serverId: created.serverId ?? resolvedServerId ?? "local",
        cwd: created.cwd ?? resolvedCwd,
        prRefs: [],
        openChat: created.openChat ?? null
      },
      createdSession: created
    };
  }

  return {
    ok: true,
    status: "started_new",
    project: projectSummary,
    inferredTheme: inferredTheme.name,
    candidatesChecked: allSessions.length,
    createdSession: created
  };
}
