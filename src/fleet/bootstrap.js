// 1-Click Day-1 Customer Bootstrap:
// Discovers local git repositories safely (zero subprocess overhead), optionally
// enables the local Direct Runner, imports local coding harnesses, seeds & pins
// projects with smart matchers and crisp starter goals, and schedules the 3x/day
// Chief-of-Staff portfolio briefs.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clampText, redactSecrets, repoFromRemote } from "./contracts.js";
import { upsertBriefScheduleConfig } from "./brief.js";
import { normalizeProjectKey } from "./portfolio.js";
import { isJunkProjectName } from "./project-normalize.js";

export const DEFAULT_SCAN_DIRS = Object.freeze([
  "Dev",
  "Developer",
  "Projects",
  "Code",
  "src",
  "Workspace",
  "repos"
]);

export const HARNESS_IMPORT_SOURCES = Object.freeze([
  "paseo",
  "claude",
  "codex",
  "conductor",
  "antigravity",
  "opencode",
  "cursor"
]);

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "target",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  "Pods",
  "DerivedData",
  ".Trash",
  "Library"
]);

const README_CANDIDATES = ["README.md", "readme.md", "README.mdx", "README.txt", "README"];

function safeStat(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

function safeLstat(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function safeReadUtf8(filePath, maxBytes = 65_536) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function resolveGitDirs(repoDir) {
  const dotGitPath = path.join(repoDir, ".git");
  const st = safeLstat(dotGitPath);
  if (!st) return null;
  if (st.isDirectory()) {
    return { gitDir: dotGitPath, commonDir: dotGitPath, isWorktree: false };
  }
  if (st.isFile()) {
    const text = safeReadUtf8(dotGitPath, 1024);
    const match = /^gitdir:\s*(.+)$/im.exec(text ?? "");
    if (!match) return null;
    const rawGitDir = match[1].trim();
    const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(repoDir, rawGitDir);
    if (!safeStat(gitDir)?.isDirectory()) return null;
    const commondirText = safeReadUtf8(path.join(gitDir, "commondir"), 1024);
    const commonDir = commondirText && commondirText.trim()
      ? path.resolve(gitDir, commondirText.trim())
      : gitDir;
    return { gitDir, commonDir, isWorktree: true };
  }
  return null;
}

function parseOriginUrlFromGitConfig(configText) {
  if (!configText) return null;
  const lines = configText.split(/\r?\n/);
  let currentRemote = null;
  let originUrl = null;
  let fallbackUrl = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const secMatch = /^\[(.+)\]$/.exec(line);
    if (secMatch) {
      const remMatch = /^remote\s+"([^"]+)"$/i.exec(secMatch[1].trim());
      currentRemote = remMatch ? remMatch[1] : null;
      continue;
    }
    if (!currentRemote) continue;
    const urlMatch = /^url\s*=\s*(.+)$/i.exec(line);
    if (!urlMatch) continue;
    const url = urlMatch[1].trim();
    if (!url) continue;
    if (currentRemote === "origin") {
      originUrl = url;
      break;
    }
    if (!fallbackUrl) fallbackUrl = url;
  }
  return originUrl ?? fallbackUrl;
}

function readDefaultBranch(gitDir, commonDir) {
  const originHead = safeReadUtf8(path.join(commonDir, "refs", "remotes", "origin", "HEAD"), 512);
  const originRefMatch = /ref:\s*refs\/remotes\/origin\/([^\s]+)/.exec(originHead ?? "");
  if (originRefMatch?.[1]) return originRefMatch[1].trim();

  const packed = safeReadUtf8(path.join(commonDir, "packed-refs"), 32_768);
  if (packed) {
    const packedOriginHead = /refs\/remotes\/origin\/HEAD/.test(packed)
      ? /ref:\s*refs\/remotes\/origin\/([^\s]+)/.exec(packed)?.[1]
      : null;
    if (packedOriginHead) return packedOriginHead.trim();
    if (/refs\/remotes\/origin\/main\b/.test(packed)) return "main";
    if (/refs\/remotes\/origin\/master\b/.test(packed)) return "master";
  }

  const headText = safeReadUtf8(path.join(gitDir, "HEAD"), 512);
  const headMatch = /ref:\s*refs\/heads\/([^\s]+)/.exec(headText ?? "");
  if (headMatch?.[1]) return headMatch[1].trim();

  return "main";
}

function readLastCommitMs(repoDir, gitDir, commonDir) {
  const candidates = [
    path.join(gitDir, "logs", "HEAD"),
    path.join(gitDir, "HEAD"),
    path.join(gitDir, "index"),
    path.join(commonDir, "FETCH_HEAD")
  ];
  const headText = safeReadUtf8(path.join(gitDir, "HEAD"), 512);
  const refMatch = /ref:\s*([^\s]+)/.exec(headText ?? "");
  if (refMatch?.[1]) {
    candidates.push(path.join(commonDir, refMatch[1].trim()));
    candidates.push(path.join(gitDir, refMatch[1].trim()));
  }

  let newest = 0;
  for (const candidate of candidates) {
    const st = safeStat(candidate);
    if (st && Number.isFinite(st.mtimeMs) && st.mtimeMs > newest) {
      newest = st.mtimeMs;
    }
  }
  if (newest > 0) return newest;
  const dirStat = safeStat(repoDir);
  return dirStat && Number.isFinite(dirStat.mtimeMs) ? dirStat.mtimeMs : 0;
}

function findReadmePath(repoDir) {
  for (const name of README_CANDIDATES) {
    const candidate = path.join(repoDir, name);
    const st = safeStat(candidate);
    if (st?.isFile()) return candidate;
  }
  return null;
}

function inspectGitRepo(repoDir) {
  const dirs = resolveGitDirs(repoDir);
  if (!dirs) return null;
  const configText = safeReadUtf8(path.join(dirs.commonDir, "config"), 32_768)
    ?? safeReadUtf8(path.join(dirs.gitDir, "config"), 32_768);
  const remoteUrl = parseOriginUrlFromGitConfig(configText);
  const repo = remoteUrl ? repoFromRemote(remoteUrl) : null;
  const dirName = path.basename(repoDir);
  const repoLeaf = repo && repo.includes("/") ? repo.split("/").pop() : null;
  const name = (repoLeaf && !isJunkProjectName(repoLeaf)) ? repoLeaf : dirName;
  if (!name || isJunkProjectName(name)) return null;

  const defaultBranch = readDefaultBranch(dirs.gitDir, dirs.commonDir);
  const lastCommitMs = readLastCommitMs(repoDir, dirs.gitDir, dirs.commonDir);
  const readmePath = findReadmePath(repoDir);

  return {
    name,
    repo: repo ?? null,
    path: repoDir,
    defaultBranch,
    lastCommitMs,
    lastCommitAt: lastCommitMs > 0 ? new Date(lastCommitMs).toISOString() : null,
    readmePath,
    isWorktree: dirs.isWorktree
  };
}

/**
 * Fast (<500ms), safe, read-only scan of standard developer directories
 * for local `.git` repositories with zero subprocess overhead.
 */
export function discoverLocalGitRepos({
  homeDir = os.homedir(),
  roots = null,
  maxRepos = 40,
  maxDepth = 2
} = {}) {
  const cap = Math.max(1, Math.min(200, Number(maxRepos) || 40));
  const depthLimit = Math.max(0, Math.min(5, Number.isFinite(Number(maxDepth)) ? Number(maxDepth) : 2));
  const rawRoots = Array.isArray(roots) && roots.length > 0
    ? roots
    : DEFAULT_SCAN_DIRS.map((dir) => path.join(homeDir, dir));

  const seenRealRoots = new Set();
  const scanRoots = [];
  for (const raw of rawRoots) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const resolved = path.resolve(raw.trim());
    const st = safeStat(resolved);
    if (!st?.isDirectory()) continue;
    let real = resolved;
    try { real = fs.realpathSync(resolved); } catch { /* ignore */ }
    if (seenRealRoots.has(real)) continue;
    seenRealRoots.add(real);
    scanRoots.push(resolved);
  }

  const byKey = new Map();
  const visitedDirs = new Set();

  const recordRepo = (info) => {
    if (!info) return;
    const key = info.repo ? `repo:${info.repo.toLowerCase()}` : `path:${path.resolve(info.path)}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, info);
      return;
    }
    const preferNext = (prev.isWorktree && !info.isWorktree)
      || (prev.isWorktree === info.isWorktree && info.lastCommitMs > prev.lastCommitMs);
    if (preferNext) {
      byKey.set(key, {
        ...info,
        lastCommitMs: Math.max(prev.lastCommitMs, info.lastCommitMs),
        lastCommitAt: Math.max(prev.lastCommitMs, info.lastCommitMs) > 0
          ? new Date(Math.max(prev.lastCommitMs, info.lastCommitMs)).toISOString()
          : info.lastCommitAt
      });
    } else if (info.lastCommitMs > prev.lastCommitMs) {
      prev.lastCommitMs = info.lastCommitMs;
      prev.lastCommitAt = info.lastCommitAt;
    }
  };

  const walk = (dir, depth) => {
    let real = dir;
    try { real = fs.realpathSync(dir); } catch { /* ignore */ }
    if (visitedDirs.has(real)) return;
    visitedDirs.add(real);

    const repoInfo = inspectGitRepo(dir);
    if (repoInfo) {
      recordRepo(repoInfo);
      return;
    }
    if (depth >= depthLimit) return;

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry?.name) continue;
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
      if (!entry.isDirectory()) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };

  for (const root of scanRoots) {
    walk(root, 0);
  }

  return [...byKey.values()]
    .sort((a, b) => (b.lastCommitMs - a.lastCommitMs) || a.name.localeCompare(b.name))
    .slice(0, cap)
    .map(({ isWorktree: _isWorktree, ...pub }) => pub);
}

function cleanMarkdownInline(text) {
  return String(text ?? "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractGoalFromReadme(readmePath, projectName) {
  if (typeof readmePath !== "string" || !readmePath.trim()) return null;
  const content = safeReadUtf8(readmePath.trim(), 8192);
  if (!content) return null;

  const lines = content.split(/\r?\n/);
  let inCodeFence = false;
  let heading = null;
  const paragraphLines = [];
  const normName = normalizeProjectKey(projectName);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^```|^~~~/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    if (!trimmed) {
      if (paragraphLines.length > 0) break;
      continue;
    }
    if (/^[-*_]{3,}$/.test(trimmed) || /^\|/.test(trimmed) || /^<!--/.test(trimmed)) continue;

    const headingMatch = /^#{1,2}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      if (!heading) {
        const cleaned = cleanMarkdownInline(headingMatch[1]);
        if (cleaned) heading = cleaned;
      } else if (paragraphLines.length > 0) {
        break;
      }
      continue;
    }

    if (/^\[?!\[/.test(trimmed) || /^https?:\/\/\S+$/.test(trimmed)) continue;
    const cleaned = cleanMarkdownInline(trimmed);
    if (!cleaned || cleaned.length < 10) continue;
    paragraphLines.push(cleaned);
    if (paragraphLines.join(" ").length >= 140) break;
  }

  const paragraph = paragraphLines.join(" ").trim();
  if (paragraph.length >= 15) {
    const firstSentence = paragraph.match(/^.{15,160}?[.!?](?:\s|$)/)?.[0]?.trim() ?? paragraph;
    return clampText(redactSecrets(firstSentence), 160);
  }
  if (heading && heading.length >= 12 && normalizeProjectKey(heading) !== normName) {
    return clampText(redactSecrets(heading), 160);
  }
  return null;
}

/**
 * Derives a crisp 1-line starter goal from README heading/description,
 * most recent active thread/PR title, or a clean default template.
 */
export function deriveStarterGoal({
  name = "Project",
  repo = null,
  recentThreads = [],
  readmePath = null
} = {}) {
  const cleanName = String(name ?? "").trim() || "Project";
  const cleanRepo = typeof repo === "string" && repo.trim() ? repo.trim() : null;

  const readmeGoal = extractGoalFromReadme(readmePath, cleanName);
  if (readmeGoal) return readmeGoal;

  const threads = Array.isArray(recentThreads) ? recentThreads : [];
  const sortedThreads = [...threads]
    .filter((t) => t && typeof t === "object")
    .sort((a, b) => (Date.parse(b.lastActivityAt ?? b.updatedAt ?? "") || 0) - (Date.parse(a.lastActivityAt ?? a.updatedAt ?? "") || 0));
  for (const t of sortedThreads) {
    const rawTitle = String(t.pr?.title ?? t.title ?? "").trim();
    if (!rawTitle || rawTitle === String(t.key ?? "").trim()) continue;
    if (rawTitle.length < 6) continue;
    return clampText(redactSecrets(`Ship & unblock: ${rawTitle}`), 160);
  }

  return cleanRepo
    ? clampText(`Keep ${cleanName} (${cleanRepo}) shipping cleanly, unblock CI/PRs, and surface decisions.`, 180)
    : clampText(`Keep ${cleanName} shipping cleanly, unblock CI/PRs, and surface decisions.`, 180);
}

function mergeMatchersUnique(existing = [], additions = []) {
  const out = [];
  const seen = new Set();
  for (const list of [existing, additions]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const clean = typeof raw === "string" ? raw.trim() : "";
      if (!clean || clean.length < 2) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function extractRepoFromProject(proj) {
  if (typeof proj?.repo === "string" && /^[^/\s#]+\/[^/\s#]+$/.test(proj.repo.trim())) {
    return proj.repo.trim();
  }
  for (const m of Array.isArray(proj?.matchers) ? proj.matchers : []) {
    if (typeof m === "string" && /^[^/\s#]+\/[^/\s#]+$/.test(m.trim())) {
      return m.trim();
    }
  }
  return null;
}

/**
 * 1-Click Day-1 Customer Bootstrap:
 * 1. Discovers local git repos
 * 2. Enables local direct runner (optional)
 * 3. Imports discovered local coding harnesses (optional, non-fatal)
 * 4. Merges discovered repos + imported workspaces into organization.projects[],
 *    auto-pinning up to `autoPinMax` most recently active projects (never unpinning
 *    existing pinned projects), adding smart matchers, and seeding starter goals
 * 5. Schedules 3x/day Chief-of-Staff portfolio briefs (optional)
 */
export async function runDayOneBootstrap({
  runtime = null,
  supervisor = null,
  cron = null,
  homeDir = os.homedir(),
  roots = null,
  enableFleet = true,
  enableBriefSchedule = true,
  enableLocalDirectRunner = true,
  importHarnesses = true,
  autoPinMax = 12
} = {}) {
  const sup = supervisor ?? runtime?.fleetSupervisor ?? null;
  const cronScheduler = cron ?? runtime?.cron ?? sup?.runtime?.cron ?? null;
  const ownerName = sup?.config?.ownerName ?? runtime?.config?.ownerName ?? null;

  // 1. Discover local git repos
  const discoveredRepos = discoverLocalGitRepos({ homeDir, roots });

  // 2. Optionally enable local direct runner
  let directRunnerEnabled = false;
  if (enableLocalDirectRunner && typeof runtime?.directRunnerManager?.enableNode === "function") {
    try {
      await runtime.directRunnerManager.enableNode("local");
      directRunnerEnabled = true;
    } catch {
      directRunnerEnabled = false;
    }
  }

  // Optionally enable fleet supervisor if currently off
  if (enableFleet && sup) {
    try {
      const currentMode = sup.store?.state?.mode ?? sup.config?.mode ?? null;
      if (currentMode === "off" && typeof sup.setMode === "function") {
        await sup.setMode("auto");
      }
    } catch {
      // non-fatal
    }
  }

  // 3. Optionally import discovered local coding harnesses (non-fatal)
  let importSummary = {
    attempted: false,
    imported: false,
    sources: [],
    newChats: 0,
    updatedChats: 0,
    workspaces: [],
    error: null
  };
  if (importHarnesses && runtime?.codingImporter) {
    importSummary.attempted = true;
    try {
      const importer = runtime.codingImporter;
      let res = null;
      if (typeof importer.runImport === "function") {
        res = await importer.runImport({
          store: runtime?.codingStore ?? importer.store,
          hostNodeId: "local",
          sources: [...HARNESS_IMPORT_SOURCES]
        });
      } else if (typeof importer.importAll === "function") {
        res = await importer.importAll({ sources: [...HARNESS_IMPORT_SOURCES] });
      } else if (typeof importer === "function") {
        res = await importer({ sources: [...HARNESS_IMPORT_SOURCES] });
      }
      importSummary = {
        attempted: true,
        imported: true,
        sources: Array.isArray(res?.sources) ? res.sources : [...HARNESS_IMPORT_SOURCES],
        newChats: Number(res?.newChats ?? res?.importedCount ?? 0) || 0,
        updatedChats: Number(res?.updatedChats ?? 0) || 0,
        workspaces: Array.isArray(res?.workspaces) ? res.workspaces : [],
        error: null
      };
    } catch (err) {
      importSummary.error = clampText(redactSecrets(String(err?.message ?? err)), 200);
    }
  }

  // 4. Merge discovered git repos + imported project workspaces into organization.projects[]
  const existingOrg = (typeof sup?.getOrganization === "function" ? sup.getOrganization() : null)
    ?? (typeof sup?.store?.organization === "function" ? sup.store.organization() : null)
    ?? { projects: [] };
  const existingProjects = Array.isArray(existingOrg?.projects) ? existingOrg.projects : [];
  const existingById = new Map();
  const existingByRepo = new Map();
  for (const proj of existingProjects) {
    if (!proj?.name) continue;
    const id = proj.id || normalizeProjectKey(proj.name);
    existingById.set(id, proj);
    const repo = extractRepoFromProject(proj);
    if (repo) existingByRepo.set(repo.toLowerCase(), proj);
  }

  // Build candidate map combining discovered repos + imported coding workspaces/projects
  const candidatesById = new Map();
  const addCandidate = ({ name, repo = null, path: repoPath = null, lastCommitMs = 0, readmePath = null }) => {
    const cleanName = String(name ?? "").trim().replace(/^#/, "");
    if (!cleanName || isJunkProjectName(cleanName)) return;
    const cleanRepo = typeof repo === "string" && /^[^/\s#]+\/[^/\s#]+$/.test(repo.trim()) ? repo.trim() : null;
    const matchedExisting = (cleanRepo ? existingByRepo.get(cleanRepo.toLowerCase()) : null)
      ?? existingById.get(normalizeProjectKey(cleanName))
      ?? null;
    const id = matchedExisting?.id ?? normalizeProjectKey(cleanName);
    if (!id || id === "general") return;

    const prev = candidatesById.get(id);
    if (!prev) {
      candidatesById.set(id, {
        id,
        name: matchedExisting?.name ?? cleanName,
        repo: cleanRepo ?? extractRepoFromProject(matchedExisting),
        path: repoPath,
        lastCommitMs: Number(lastCommitMs) || 0,
        readmePath: readmePath ?? (repoPath ? findReadmePath(repoPath) : null),
        existing: matchedExisting
      });
    } else {
      if (!prev.repo && cleanRepo) prev.repo = cleanRepo;
      if (!prev.readmePath && readmePath) prev.readmePath = readmePath;
      if (lastCommitMs > prev.lastCommitMs) prev.lastCommitMs = lastCommitMs;
    }
  };

  for (const r of discoveredRepos) {
    addCandidate(r);
  }

  // Merge imported workspaces from importSummary or runtime.codingStore
  const importedProjects = [];
  if (typeof runtime?.codingStore?.listProjects === "function") {
    try {
      const list = runtime.codingStore.listProjects();
      if (Array.isArray(list)) importedProjects.push(...list);
    } catch { /* non-fatal */ }
  }
  for (const ws of importSummary.workspaces) {
    if (ws && typeof ws === "object") importedProjects.push(ws);
  }
  for (const item of importedProjects) {
    const itemName = item.name
      ?? (typeof item.repoSlug === "string" && item.repoSlug.includes("/") ? item.repoSlug.split("/").pop() : null)
      ?? (typeof item.rootPath === "string" ? path.basename(item.rootPath) : null)
      ?? (typeof item.cwd === "string" ? path.basename(item.cwd) : null);
    const ts = Date.parse(item.updatedAt ?? item.lastActivityAt ?? "") || 0;
    addCandidate({
      name: itemName,
      repo: item.repoSlug ?? item.repo ?? null,
      path: item.rootPath ?? item.cwd ?? null,
      lastCommitMs: ts
    });
  }

  // Also include existing projects so any pinned/configured project missing a goal gets seeded
  for (const proj of existingProjects) {
    if (!proj?.name) continue;
    const id = proj.id || normalizeProjectKey(proj.name);
    if (!candidatesById.has(id)) {
      candidatesById.set(id, {
        id,
        name: proj.name,
        repo: extractRepoFromProject(proj),
        path: null,
        lastCommitMs: Date.parse(proj.updatedAt ?? "") || 0,
        readmePath: null,
        existing: proj
      });
    }
  }

  const snapshotThreads = Array.isArray(sup?.store?.state?.snapshot?.threads)
    ? sup.store.state.snapshot.threads
    : [];
  const threadsForCandidate = (cand) => snapshotThreads.filter((t) => {
    if (!t || t.excluded) return false;
    const tRepo = String(t.repo ?? "").trim().toLowerCase();
    if (cand.repo && tRepo && tRepo === cand.repo.toLowerCase()) return true;
    const tLeaf = tRepo.includes("/") ? tRepo.split("/").pop() : "";
    return tLeaf && normalizeProjectKey(tLeaf) === cand.id;
  });

  // Determine which projects should be pinned:
  // NEVER unpin existing pinned projects; fill remaining slots up to autoPinMax
  // with the most recently active candidates.
  const pinCap = Math.max(0, Number.isFinite(Number(autoPinMax)) ? Number(autoPinMax) : 12);
  const pinnedIds = new Set(
    existingProjects.filter((p) => p?.pinned === true).map((p) => p.id || normalizeProjectKey(p.name))
  );
  const sortedCandidates = [...candidatesById.values()]
    .sort((a, b) => (b.lastCommitMs - a.lastCommitMs) || a.name.localeCompare(b.name));

  for (const cand of sortedCandidates) {
    if (pinnedIds.size >= pinCap) break;
    if (!pinnedIds.has(cand.id)) {
      pinnedIds.add(cand.id);
    }
  }

  const upsertOne = typeof sup?.upsertProject === "function"
    ? (payload) => sup.upsertProject(payload)
    : (typeof sup?.store?.upsertProject === "function" ? (payload) => sup.store.upsertProject(payload) : null);

  const addedProjects = [];
  let goalsSeeded = 0;

  for (const cand of sortedCandidates) {
    const existing = cand.existing;
    const isNew = !existing;
    const shouldPin = existing?.pinned === true || pinnedIds.has(cand.id);
    const hasGoal = Boolean(
      (typeof existing?.goal === "string" && existing.goal.trim())
      || (typeof existing?.charter?.objective === "string" && existing.charter.objective.trim())
    );
    const nextMatchers = mergeMatchersUnique(existing?.matchers ?? [], [cand.name, cand.repo]);
    const matchersChanged = !existing || nextMatchers.length !== (existing.matchers?.length ?? 0);
    const pinChanged = !existing || Boolean(existing.pinned) !== shouldPin;

    let seededGoal = null;
    if (!hasGoal) {
      seededGoal = deriveStarterGoal({
        name: cand.name,
        repo: cand.repo,
        recentThreads: threadsForCandidate(cand),
        readmePath: cand.readmePath
      });
    }

    if (!isNew && !matchersChanged && !pinChanged && !seededGoal) {
      continue;
    }

    if (upsertOne) {
      try {
        await upsertOne({
          name: cand.name,
          ...(cand.repo ? { repo: cand.repo } : {}),
          pinned: shouldPin,
          matchers: nextMatchers,
          ...(seededGoal ? { goal: seededGoal } : {})
        });
      } catch {
        // Respect ORG_PROJECTS_MAX or validation errors gracefully
        continue;
      }
    }
    if (isNew) addedProjects.push(cand.name);
    if (seededGoal) goalsSeeded += 1;
  }

  // Re-read final pinned count from supervisor store when available
  const finalOrg = (typeof sup?.getOrganization === "function" ? sup.getOrganization() : null)
    ?? (typeof sup?.store?.organization === "function" ? sup.store.organization() : null)
    ?? null;
  const pinnedCount = Array.isArray(finalOrg?.projects)
    ? finalOrg.projects.filter((p) => p?.pinned === true).length
    : pinnedIds.size;

  // 5. Enable 3x/day Morning/Midday/Evening Chief-of-Staff brief schedule
  let briefScheduleEnabled = false;
  if (enableBriefSchedule && cronScheduler) {
    try {
      const sched = upsertBriefScheduleConfig(cronScheduler, { enabled: true }, { ownerName });
      briefScheduleEnabled = sched?.enabled === true;
    } catch {
      briefScheduleEnabled = false;
    }
  }

  return {
    ok: true,
    discoveredRepos,
    addedProjects,
    pinnedCount,
    goalsSeeded,
    briefScheduleEnabled,
    directRunnerEnabled,
    importSummary
  };
}
