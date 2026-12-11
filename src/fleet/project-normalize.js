// Canonical project name normalization and garbage chat-title/prompt filtering
// shared across Fleet coding sources, cards, and theme hierarchy.

export const DEFAULT_PROJECT_ALIASES = Object.freeze({
  bbapp: "BuildBetter",
  buildbetter: "BuildBetter",
  openagi: "openAGI",
  "ai-seo": "AI-SEO",
  aiseo: "AI-SEO"
});

// Repo-scoped owners for personal legacy aliases so other customers' repos
// (e.g. `acme/ai-seo` or `other-org/bbapp`) are never silently renamed.
const LEGACY_ALIAS_REPO_OWNERS = Object.freeze({
  bbapp: new Set(["buildbetter-app"]),
  buildbetter: new Set(["buildbetter-app"]),
  aiseo: new Set(["spshulem", "buildbetter-app"])
});

const OPAQUE_ID_RE = /^(?:paseo chat|(?:wks|agent|sess|session|thr|thread|wt|worktree)[-_][0-9a-f]{6,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{6,}|[0-9a-f]{12,64}|(?=[0-9a-f]*\d)[0-9a-f]{4,11})$/i;

export const JUNK_PROJECT_TOKENS = new Set([
  "general", "workspace", "workspaces", "worktree", "worktrees", "codex-worktrees",
  "imported-history", "imported history", "history", "tmp", "temp", "private", "var",
  "folders", "outputs", "migrated", "mac", "users", "home", "dev", "documents",
  "downloads", "desktop", "repos", "projects", "code", "src", "main", "master", "smoke",
  "unknown"
]);

// Reject obvious prompt / chat-title strings from becoming top-level project names:
// - starts with "[" (e.g. "[OpenAGI supervisor] Automatic provider failover: continuing")
// - contains "—" or spaced en-dash or ": " sentence prefix (e.g. "Agent infrastructure — scaling")
// - >3 space-separated words with no "/" repo pattern (e.g. "Scope Segment and Amplitude", "Feedback portal & boards")
// - 3-word sentence-case chat titles (e.g. "Provider connection checks")
export function isGarbageProjectName(raw) {
  const clean = String(raw ?? "").trim().replace(/^#/, "");
  if (!clean) return true;
  if (clean.startsWith("[")) return true;
  if (clean.includes("—") || /\s[–—]\s/.test(clean) || /:\s/.test(clean)) return true;
  if (/[?!.]$/.test(clean) || /[\r\n<>]/.test(clean)) return true;
  if (clean.length > 60) return true;
  const hasRepoSlash = /^[^\s/]+\/[^\s/]+$/.test(clean);
  if (!hasRepoSlash) {
    const words = clean.split(/\s+/).filter(Boolean);
    if (words.length > 3) return true;
    if (words.length === 3 && words.slice(1).every((w) => /^[a-z][a-z0-9&'-]*$/.test(w))) return true;
  }
  return false;
}

export function isJunkProjectName(raw) {
  const clean = String(raw ?? "").trim().replace(/^#/, "");
  if (!clean) return true;
  if (isGarbageProjectName(clean)) return true;
  const lower = clean.toLowerCase();
  if (JUNK_PROJECT_TOKENS.has(lower)) return true;
  if (OPAQUE_ID_RE.test(clean)) return true;
  if (/^\d{3,8}$/.test(clean)) return true;
  if (/^[0-9a-f]{4,16}$/i.test(clean)) return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return true;
  return false;
}

export function normalizeProjectAlias(name, projectAliases = null, { repo = null, includeLegacyAliases = true } = {}) {
  const clean = String(name ?? "").trim().replace(/^#/, "");
  if (!clean) return "";
  const key = clean.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!key) return clean;
  if (projectAliases && typeof projectAliases === "object") {
    for (const [alias, canonical] of Object.entries(projectAliases)) {
      if (!alias) continue;
      const normAlias = String(alias).toLowerCase().replace(/[^a-z0-9]/g, "");
      if (key === normAlias && (canonical === null || canonical === "")) return clean;
      if (!canonical) continue;
      const normCanon = String(canonical).toLowerCase().replace(/[^a-z0-9]/g, "");
      if (key === normAlias || key === normCanon) return String(canonical).trim();
    }
  }
  const repoOwner = typeof repo === "string" && repo.includes("/")
    ? repo.trim().split("/")[0].toLowerCase()
    : null;
  for (const [alias, canonical] of Object.entries(DEFAULT_PROJECT_ALIASES)) {
    const normAlias = String(alias).toLowerCase().replace(/[^a-z0-9]/g, "");
    const normCanon = String(canonical).toLowerCase().replace(/[^a-z0-9]/g, "");
    if (key !== normAlias && key !== normCanon) continue;
    const allowedOwners = LEGACY_ALIAS_REPO_OWNERS[normAlias] ?? null;
    if (allowedOwners) {
      if (!includeLegacyAliases) continue;
      if (repoOwner && !allowedOwners.has(repoOwner)) continue;
    }
    return String(canonical).trim();
  }
  return clean;
}

export function extractProjectFromCwd(rawPath) {
  const clean = String(rawPath ?? "").trim().replace(/\/+$/, "");
  if (!clean) return null;
  const wtMatch = /\/(?:\.paseo|paseo)\/worktrees\/([^/]+)\/([^/]+)/.exec(clean)
    ?? /\/conductor\/workspaces\/([^/]+)\/([^/]+)/.exec(clean)
    ?? /\/([^/]+)\/\.conductor\/([^/]+)/.exec(clean);
  if (wtMatch?.[1] && !isJunkProjectName(wtMatch[1])) return wtMatch[1];
  const repoMatch = /\/conductor\/repos\/([^/]+)/.exec(clean)
    ?? /\/codex-worktrees\/[0-9a-f_-]+\/([^/]+)/i.exec(clean)
    ?? /(?:\/Users\/[^/]+|\/home\/[^/]+)\/(?:Dev|Developer|Code|Projects|Repos)\/([^/]+)/i.exec(clean);
  if (repoMatch?.[1] && !isJunkProjectName(repoMatch[1])) return repoMatch[1];
  if (/\/imported[- ]history(?:\/|$)/i.test(clean)) return null;
  const base = clean.includes("/") ? clean.split("/").filter(Boolean).at(-1) : clean;
  if (!base || isJunkProjectName(base)) return null;
  return base;
}

export function canonicalizeProjectName({
  project = null,
  workspace = null,
  repo = null,
  cwd = null,
  aliases = null,
  fallback = "General"
} = {}) {
  const repoLeaf = typeof repo === "string" && repo.trim()
    ? repo.trim().split("/").filter(Boolean).at(-1)
    : null;
  const candidates = [
    project,
    repoLeaf,
    workspace,
    extractProjectFromCwd(cwd)
  ];
  for (const raw of candidates) {
    const clean = typeof raw === "string" ? raw.trim().replace(/^#/, "") : "";
    if (!clean) continue;
    const candidate = clean.startsWith("/") || clean.includes("/worktrees/") || clean.includes("/.conductor/")
      ? extractProjectFromCwd(clean)
      : (clean.includes("/") && /^[^\s/]+\/[^\s/]+$/.test(clean) ? clean.split("/").at(-1) : clean);
    if (!candidate || isJunkProjectName(candidate)) continue;
    return normalizeProjectAlias(candidate, aliases, { repo });
  }
  return fallback;
}
