// Isolated git worktree provisioning for OpenAGI's clean-room Direct Runner.
//
// Guarantees:
// 1. Direct worktrees live under `<dataDir>/worktrees/<projectSlug>/<slug>` and
//    NEVER reuse or mutate a peer Paseo / Codex / Claude worktree or branch.
// 2. `.worktreeinclude` is honored safely: paths escaping repoRoot are rejected,
//    and denylisted secret files (auth.json, .env, .npmrc, keys) are skipped by
//    default unless `allowSecretCopy: true` is explicitly passed.

import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ensureDir, safeFilename } from "../../file-utils.js";
import { isSecretFile } from "../redact.js";

const WORKTREE_EXTRA_SECRET_BASENAMES = new Set([
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".yarnrc.yml",
  ".dockercfg",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa"
]);

export function isWorktreeSecretFile(filePath) {
  if (isSecretFile(filePath)) return true;
  const base = path.basename(String(filePath ?? "")).trim().toLowerCase();
  return Boolean(base) && WORKTREE_EXTRA_SECRET_BASENAMES.has(base);
}

const execFile = promisify(execFileCb);

export class DirectWorktreeError extends Error {
  constructor(code, status, message, extra = {}) {
    super(message);
    this.name = "DirectWorktreeError";
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

async function runGit(cwd, args) {
  const { stdout } = await execFile("git", args, {
    cwd,
    maxBuffer: 2 * 1024 * 1024,
    timeout: 20_000
  });
  return String(stdout ?? "");
}

export async function listGitWorktrees(repoDir) {
  const out = await runGit(repoDir, ["--no-optional-locks", "worktree", "list", "--porcelain"]);
  const worktrees = [];
  let current = null;
  for (const rawLine of out.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      if (current) worktrees.push(current);
      current = null;
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) worktrees.push(current);
      current = { path: path.resolve(line.slice("worktree ".length).trim()), branch: null, head: null };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (current && line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.replace(/^refs\/heads\//, "");
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

function parseWorktreeInclude(repoDir) {
  const includePath = path.join(repoDir, ".worktreeinclude");
  if (!fs.existsSync(includePath)) return [];
  const raw = fs.readFileSync(includePath, "utf8");
  const patterns = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    patterns.push(line);
  }
  return patterns;
}

function hasSymlinkComponent(rootDir, relPath) {
  const parts = relPath.split(/[\\/]+/).filter(Boolean);
  let cur = rootDir;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function hasGitAdminSegment(relPath) {
  return String(relPath ?? "")
    .split(/[\\/]+/)
    .some((seg) => seg.toLowerCase() === ".git");
}

function copySafeWorktreeIncludes(repoDir, destDir, { allowSecretCopy = false } = {}) {
  const patterns = parseWorktreeInclude(repoDir);
  const copied = [];
  const skippedSecrets = [];
  const warnings = [];
  const resolvedRoot = path.resolve(repoDir);
  const realRoot = fs.realpathSync(resolvedRoot);
  const resolvedDest = path.resolve(destDir);
  const realDest = fs.realpathSync(resolvedDest);

  for (const rel of patterns) {
    const normalized = rel.replace(/^\/+/, "");
    if (!normalized || normalized.includes("..")) {
      warnings.push(`Rejected unsafe .worktreeinclude entry: ${rel}`);
      continue;
    }
    if (hasGitAdminSegment(normalized)) {
      warnings.push(`Rejected Git administrative path in .worktreeinclude: ${rel}`);
      continue;
    }
    const src = path.resolve(resolvedRoot, normalized);
    if (!src.startsWith(`${resolvedRoot}${path.sep}`)) {
      warnings.push(`Rejected escaping .worktreeinclude entry: ${rel}`);
      continue;
    }
    if (!fs.existsSync(src)) continue;

    if (hasSymlinkComponent(resolvedRoot, normalized)) {
      warnings.push(`Skipped symlink in .worktreeinclude: ${normalized}`);
      continue;
    }

    let realSrc;
    try {
      realSrc = fs.realpathSync(src);
    } catch {
      continue;
    }
    if (!realSrc.startsWith(`${realRoot}${path.sep}`)) {
      warnings.push(`Rejected symlink-resolved escape in .worktreeinclude: ${normalized}`);
      continue;
    }

    if (!allowSecretCopy && isWorktreeSecretFile(realSrc)) {
      skippedSecrets.push(normalized);
      continue;
    }

    const stat = fs.lstatSync(src);
    if (stat.isSymbolicLink()) {
      warnings.push(`Skipped symlink in .worktreeinclude: ${normalized}`);
      continue;
    }

    const dst = path.resolve(resolvedDest, normalized);
    if (!dst.startsWith(`${resolvedDest}${path.sep}`) || hasSymlinkComponent(resolvedDest, normalized)) {
      warnings.push(`Rejected destination outside worktree or symlink in destination: ${normalized}`);
      continue;
    }

    if (stat.isFile()) {
      ensureDir(path.dirname(dst));
      if (hasSymlinkComponent(resolvedDest, normalized)) {
        warnings.push(`Rejected destination symlink in .worktreeinclude: ${normalized}`);
        continue;
      }
      try {
        if (fs.lstatSync(dst).isSymbolicLink()) {
          warnings.push(`Rejected destination symlink file in .worktreeinclude: ${normalized}`);
          continue;
        }
      } catch { /* destination does not exist yet */ }
      const realDstParent = fs.realpathSync(path.dirname(dst));
      if (realDstParent !== realDest && !realDstParent.startsWith(`${realDest}${path.sep}`)) {
        warnings.push(`Rejected escaping destination parent: ${normalized}`);
        continue;
      }
      fs.copyFileSync(src, dst);
      copied.push(normalized);
    } else if (stat.isDirectory()) {
      const walk = (curSrc, curRel) => {
        for (const entry of fs.readdirSync(curSrc, { withFileTypes: true })) {
          const nextRel = path.join(curRel, entry.name);
          const nextSrc = path.join(curSrc, entry.name);
          if (entry.name.toLowerCase() === ".git" || hasGitAdminSegment(nextRel)) {
            warnings.push(`Rejected Git administrative path in .worktreeinclude: ${nextRel}`);
            continue;
          }
          if (entry.isSymbolicLink()) {
            warnings.push(`Skipped symlink in .worktreeinclude: ${nextRel}`);
            continue;
          }
          let nextRealSrc;
          try { nextRealSrc = fs.realpathSync(nextSrc); } catch { continue; }
          if (!nextRealSrc.startsWith(`${realRoot}${path.sep}`)) {
            warnings.push(`Rejected escaping nested path in .worktreeinclude: ${nextRel}`);
            continue;
          }
          if (!allowSecretCopy && isWorktreeSecretFile(nextRealSrc)) {
            skippedSecrets.push(nextRel);
            continue;
          }
          const nextDst = path.resolve(resolvedDest, nextRel);
          if (!nextDst.startsWith(`${resolvedDest}${path.sep}`) || hasSymlinkComponent(resolvedDest, nextRel)) {
            warnings.push(`Rejected destination symlink in .worktreeinclude: ${nextRel}`);
            continue;
          }
          try {
            if (fs.lstatSync(nextDst).isSymbolicLink()) {
              warnings.push(`Rejected destination symlink in .worktreeinclude: ${nextRel}`);
              continue;
            }
          } catch { /* destination does not exist yet */ }
          if (entry.isDirectory()) {
            ensureDir(nextDst);
            const realNextDir = fs.realpathSync(nextDst);
            if (realNextDir !== realDest && !realNextDir.startsWith(`${realDest}${path.sep}`)) {
              warnings.push(`Rejected escaping destination directory: ${nextRel}`);
              continue;
            }
            walk(nextSrc, nextRel);
          } else if (entry.isFile()) {
            ensureDir(path.dirname(nextDst));
            const realNextParent = fs.realpathSync(path.dirname(nextDst));
            if (realNextParent !== realDest && !realNextParent.startsWith(`${realDest}${path.sep}`)) {
              warnings.push(`Rejected escaping destination parent: ${nextRel}`);
              continue;
            }
            fs.copyFileSync(nextSrc, nextDst);
            copied.push(nextRel);
          }
        }
      };
      ensureDir(dst);
      const realDstDir = fs.realpathSync(dst);
      if (realDstDir !== realDest && !realDstDir.startsWith(`${realDest}${path.sep}`)) {
        warnings.push(`Rejected escaping destination directory: ${normalized}`);
        continue;
      }
      walk(src, normalized);
    }
  }

  return { copied, skippedSecrets, warnings };
}

export async function provisionDirectWorktree({
  repoDir,
  dataDir,
  projectSlug = "project",
  slug = null,
  branch,
  baseRef = "HEAD",
  peerWorktreePaths = [],
  allowSecretCopy = false
} = {}) {
  if (!repoDir || !fs.existsSync(repoDir)) {
    throw new DirectWorktreeError("repo_missing", 404, `Repository path does not exist: ${repoDir}`);
  }
  if (!dataDir) {
    throw new DirectWorktreeError("data_dir_required", 400, "dataDir is required to provision a direct worktree.");
  }
  if (!branch || !String(branch).trim()) {
    throw new DirectWorktreeError("branch_required", 400, "A dedicated branch name is required for isolated direct worktrees.");
  }

  const cleanBranch = String(branch).trim();
  const resolvedRepo = path.resolve(repoDir);
  const existing = await listGitWorktrees(resolvedRepo);

  // Fail closed if the requested branch is already checked out in ANY worktree
  // (including a live Paseo worktree or the main checkout).
  const branchOwner = existing.find((wt) => wt.branch === cleanBranch);
  if (branchOwner) {
    throw new DirectWorktreeError(
      "worktree_branch_in_use",
      409,
      `Branch "${cleanBranch}" is already checked out in worktree ${branchOwner.path}. Choose a fresh branch for OpenAGI direct execution.`,
      { existingWorktreePath: branchOwner.path, branch: cleanBranch }
    );
  }

  const validateSegment = (raw, label) => {
    const cleaned = safeFilename(String(raw ?? "").trim());
    if (!cleaned || /^\.+$/.test(cleaned) || cleaned.includes("/") || cleaned.includes("\\")) {
      throw new DirectWorktreeError(
        "invalid_worktree_segment",
        400,
        `Invalid ${label} for isolated direct worktree: "${raw}"`
      );
    }
    return cleaned;
  };
  const worktreeSlug = validateSegment(slug || `${cleanBranch.replace(/[\\/]+/g, "-")}-${Date.now().toString(36)}`, "slug");
  const projectFolder = validateSegment(projectSlug || path.basename(resolvedRepo), "projectSlug");
  const managedWorktreesRoot = path.resolve(dataDir, "worktrees");
  const rootDir = path.resolve(managedWorktreesRoot, projectFolder);
  const worktreePath = path.resolve(rootDir, worktreeSlug);
  if (
    !rootDir.startsWith(`${managedWorktreesRoot}${path.sep}`)
    || !worktreePath.startsWith(`${rootDir}${path.sep}`)
  ) {
    throw new DirectWorktreeError(
      "worktree_path_escape",
      400,
      `Worktree destination escapes managed root: ${worktreePath}`
    );
  }
  ensureDir(rootDir);

  // Never collide with any registered git worktree or external peer path.
  const peerSet = new Set([
    ...existing.map((wt) => wt.path),
    ...peerWorktreePaths.filter(Boolean).map((p) => path.resolve(p))
  ]);
  if (peerSet.has(worktreePath) || fs.existsSync(worktreePath)) {
    throw new DirectWorktreeError(
      "worktree_path_collision",
      409,
      `Target worktree path already exists or belongs to a peer workspace: ${worktreePath}`,
      { worktreePath }
    );
  }

  // Check if branch already exists locally; if not, create it off baseRef.
  let branchExists = false;
  try {
    await runGit(resolvedRepo, ["show-ref", "--verify", "--quiet", `refs/heads/${cleanBranch}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  if (branchExists) {
    await runGit(resolvedRepo, ["worktree", "add", worktreePath, cleanBranch]);
  } else {
    await runGit(resolvedRepo, ["worktree", "add", "-b", cleanBranch, worktreePath, baseRef]);
  }

  let includeReport;
  try {
    includeReport = copySafeWorktreeIncludes(resolvedRepo, worktreePath, { allowSecretCopy });
  } catch (copyErr) {
    try {
      await runGit(resolvedRepo, ["worktree", "remove", "--force", worktreePath]);
    } catch {
      try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch { /* ignore */ }
      try { await runGit(resolvedRepo, ["worktree", "prune"]); } catch { /* ignore */ }
    }
    if (!branchExists) {
      try {
        await runGit(resolvedRepo, ["branch", "-D", cleanBranch]);
      } catch { /* ignore */ }
    }
    throw copyErr;
  }

  return {
    worktreePath,
    branch: cleanBranch,
    baseRef,
    repoDir: resolvedRepo,
    includeReport
  };
}

export async function removeDirectWorktree({ repoDir, worktreePath, dataDir } = {}) {
  if (!repoDir || !worktreePath || !dataDir) return { removed: false };
  const allowedRoot = path.resolve(dataDir, "worktrees");
  const resolvedTarget = path.resolve(worktreePath);
  if (!resolvedTarget.startsWith(`${allowedRoot}${path.sep}`)) {
    throw new DirectWorktreeError(
      "refused_non_direct_worktree",
      403,
      `Refusing to remove worktree outside OpenAGI managed root: ${resolvedTarget}`
    );
  }
  await runGit(repoDir, ["worktree", "remove", "--force", resolvedTarget]);
  return { removed: true, worktreePath: resolvedTarget };
}
