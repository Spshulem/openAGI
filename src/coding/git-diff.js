// Strictly read-only git worktree status & diff reader.
// Always runs with `--no-optional-locks` so it NEVER mutates `.git/index` or
// interferes with a concurrent Paseo/Codex/Claude/Direct writer in a worktree.

import { execFile as execFileCb, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isSecretFile, redactCodingText } from "./redact.js";

const execFile = promisify(execFileCb);

export const CODING_DIFF_CAPABILITY_ID = "coding-diff";
export const MAX_DIFF_BYTES = 512 * 1024;

async function gitReadOnly(cwd, args, { maxBuffer = 2 * 1024 * 1024 } = {}) {
  const { stdout } = await execFile("git", ["--no-optional-locks", ...args], {
    cwd,
    maxBuffer,
    timeout: 15_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }
  });
  return String(stdout ?? "");
}

function gitReadOnlyBounded(cwd, args, { maxCaptureBytes = MAX_DIFF_BYTES * 2, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["--no-optional-locks", "-c", "core.quotepath=false", ...args], {
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const chunks = [];
    let collected = 0;
    let truncated = false;
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGTERM"); } catch {}
      reject(new Error("git diff timed out"));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (buf) => {
      if (truncated) return;
      const remaining = maxCaptureBytes - collected;
      if (buf.length <= remaining) {
        chunks.push(buf);
        collected += buf.length;
      } else {
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining));
          collected += remaining;
        }
        truncated = true;
        try { child.kill("SIGTERM"); } catch {}
      }
    });
    child.stderr.on("data", (buf) => {
      if (stderr.length < 2048) stderr += buf.toString("utf8");
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const output = Buffer.concat(chunks).toString("utf8");
      if (truncated || code === 0) {
        resolve({ output, truncated });
      } else {
        reject(new Error(stderr.trim() || `git exited with code ${code}`));
      }
    });
  });
}

function truncateUtf8Bytes(str, maxBytes) {
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return { text: str, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > 0) {
    const lead = buf[end - 1];
    let seqLen = 1;
    if ((lead & 0xe0) === 0xc0) seqLen = 2;
    else if ((lead & 0xf0) === 0xe0) seqLen = 3;
    else if ((lead & 0xf8) === 0xf0) seqLen = 4;
    if (end - 1 + seqLen > maxBytes) end -= 1;
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

function resolveCanonicalPath(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parts = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      parts.unshift(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync(cur);
        return path.join(realParent, ...parts);
      } catch { /* keep walking up */ }
    }
  }
}

export async function readWorktreeDiff({ cwd, maxBytes = MAX_DIFF_BYTES } = {}) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { ok: false, error: "cwd_missing", branch: null, files: [], fileCount: 0, diff: "", truncated: false };
  }

  try {
    const inside = (await gitReadOnly(cwd, ["rev-parse", "--is-inside-work-tree"])).trim();
    if (inside !== "true") {
      return { ok: false, error: "not_a_git_repo", branch: null, files: [], fileCount: 0, diff: "", truncated: false };
    }
  } catch {
    return { ok: false, error: "not_a_git_repo", branch: null, files: [], fileCount: 0, diff: "", truncated: false };
  }

  let hasHeadCommit = false;
  let branch = null;
  try {
    branch = (await gitReadOnly(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() || null;
    hasHeadCommit = true;
  } catch {
    // Newly initialized worktree with unborn HEAD (no commits yet).
    branch = await gitReadOnly(cwd, ["symbolic-ref", "--short", "HEAD"])
      .then((out) => out.trim() || null)
      .catch(() => null);
  }

  const statusOut = await gitReadOnly(cwd, ["status", "--porcelain=v1", "-z"]);
  const numstatOut = hasHeadCommit
    ? await gitReadOnly(cwd, ["diff", "--numstat", "-z", "HEAD"]).catch(async () =>
        gitReadOnly(cwd, ["diff", "--numstat", "-z"]).catch(() => "")
      )
    : await gitReadOnly(cwd, ["diff", "--cached", "--numstat", "-z"]).catch(() => "");

  // Parse NUL-delimited `git diff --numstat -z`:
  // Normal: `<added>\t<deleted>\t<path>\0`
  // Rename/copy: `<added>\t<deleted>\t\0<oldPath>\0<newPath>\0`
  const statsByPath = new Map();
  const numTokens = numstatOut.split("\0");
  for (let i = 0; i < numTokens.length; i += 1) {
    const token = numTokens[i];
    if (!token) continue;
    const parts = token.split("\t");
    if (parts.length < 3) continue;
    const binary = parts[0] === "-" && parts[1] === "-";
    const stat = {
      additions: binary ? 0 : (Number(parts[0]) || 0),
      deletions: binary ? 0 : (Number(parts[1]) || 0),
      binary
    };
    let destPath = parts.slice(2).join("\t");
    if (destPath === "" && i + 2 < numTokens.length) {
      // Rename/copy entry: skip oldPath (i+1) and key by destination path (i+2).
      destPath = numTokens[i + 2];
      i += 2;
    }
    if (destPath) statsByPath.set(destPath, stat);
  }

  // Parse NUL-delimited `git status --porcelain=v1 -z`:
  // Normal: `XY <path>\0`
  // Rename/copy (X or Y is R/C): `XY <newPath>\0<oldPath>\0`
  const files = [];
  const statusTokens = statusOut.split("\0");
  for (let i = 0; i < statusTokens.length; i += 1) {
    const entry = statusTokens[i];
    if (!entry || entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const filePath = entry.slice(3);
    let oldPath = null;
    if (code.includes("R") || code.includes("C")) {
      oldPath = statusTokens[i + 1] ?? null;
      i += 1;
    }
    const stat = statsByPath.get(filePath) ?? { additions: 0, deletions: 0, binary: false };
    files.push({
      path: filePath,
      ...(oldPath ? { oldPath } : {}),
      status: code.trim() || "M",
      ...stat
    });
  }

  const excludedSecretPaths = new Set();
  for (const f of files) {
    const isSecret = isSecretFile(f.path) || (f.oldPath ? isSecretFile(f.oldPath) : false);
    if (isSecret) {
      f.secretExcluded = true;
      excludedSecretPaths.add(f.path);
      if (f.oldPath) excludedSecretPaths.add(f.oldPath);
    }
  }
  const pathspecArgs = excludedSecretPaths.size > 0
    ? ["--", ".", ...[...excludedSecretPaths].map((p) => `:(top,exclude,literal)${p}`)]
    : [];

  const limit = Math.max(4096, Math.min(MAX_DIFF_BYTES, Number(maxBytes) || MAX_DIFF_BYTES));
  const captureCeiling = Math.max(limit * 2, 1024 * 1024);
  let diffResult;
  if (hasHeadCommit) {
    try {
      diffResult = await gitReadOnlyBounded(cwd, ["diff", "HEAD", ...pathspecArgs], { maxCaptureBytes: captureCeiling });
    } catch {
      try {
        diffResult = await gitReadOnlyBounded(cwd, ["diff", ...pathspecArgs], { maxCaptureBytes: captureCeiling });
      } catch (err) {
        return {
          ok: false,
          error: "git_diff_failed",
          detail: String(err?.message ?? err).slice(0, 200),
          cwd,
          branch,
          files,
          fileCount: files.length,
          diff: "",
          truncated: false
        };
      }
    }
  } else {
    try {
      const staged = await gitReadOnlyBounded(cwd, ["diff", "--cached", ...pathspecArgs], { maxCaptureBytes: captureCeiling });
      let combined = staged.output;
      let combinedTruncated = Boolean(staged.truncated);
      if (!combinedTruncated) {
        const remaining = Math.max(0, captureCeiling - Buffer.byteLength(combined, "utf8"));
        if (remaining > 0) {
          const unstaged = await gitReadOnlyBounded(cwd, ["diff", ...pathspecArgs], { maxCaptureBytes: remaining }).catch(() => ({ output: "", truncated: false }));
          if (unstaged.output) {
            combined = combined ? `${combined}\n${unstaged.output}` : unstaged.output;
          }
          if (unstaged.truncated) combinedTruncated = true;
        }
      }
      diffResult = { output: combined, truncated: combinedTruncated };
    } catch (err) {
      return {
        ok: false,
        error: "git_diff_failed",
        detail: String(err?.message ?? err).slice(0, 200),
        cwd,
        branch,
        files,
        fileCount: files.length,
        diff: "",
        truncated: false
      };
    }
  }
  // Defense-in-depth: strip any patch section whose path matches isSecretFile().
  const safePatchSections = [];
  for (const section of String(diffResult.output ?? "").split(/(?=^diff --git )/m)) {
    if (!section) continue;
    const headerMatch = /^diff --git a\/(.+?) b\/(.+?)$/m.exec(section);
    if (headerMatch && (isSecretFile(headerMatch[1]) || isSecretFile(headerMatch[2]))) {
      excludedSecretPaths.add(headerMatch[2]);
      continue;
    }
    safePatchSections.push(section);
  }
  const redacted = redactCodingText(safePatchSections.join(""));
  let rawDiff = redacted.text;

  let truncated = Boolean(diffResult.truncated);
  if (Buffer.byteLength(rawDiff, "utf8") > limit) {
    const cut = truncateUtf8Bytes(rawDiff, limit);
    rawDiff = cut.text;
    truncated = true;
  }

  return {
    ok: true,
    cwd,
    branch,
    files,
    fileCount: files.length,
    diff: rawDiff,
    truncated,
    redactedTokens: redacted.redactedCount,
    ...(excludedSecretPaths.size > 0 ? { excludedSecretFiles: [...excludedSecretPaths].sort() } : {})
  };
}

export function createCodingDiffCapability({ hostNodeId = "remote", allowedRoots = null } = {}) {
  return {
    async health() {
      return {
        capability: {
          id: CODING_DIFF_CAPABILITY_ID,
          ready: true,
          operations: ["diff"],
          detail: "Read-only git worktree status and diff service (--no-optional-locks)."
        }
      };
    },
    async invoke(operation, payload = {}) {
      if (operation !== "diff") throw new Error(`Unsupported coding-diff operation: ${operation}`);
      const cwd = typeof payload.cwd === "string" ? payload.cwd.trim() : "";
      if (!cwd) throw new Error("cwd is required.");
      const realCwd = resolveCanonicalPath(cwd);
      if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
        const ok = allowedRoots.some((root) => {
          if (typeof root !== "string" || !root.trim()) return false;
          const realRoot = resolveCanonicalPath(root.trim());
          const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
          return realCwd === realRoot || realCwd.startsWith(prefix);
        });
        if (!ok) throw new Error("cwd is outside allowed roots.");
      }
      const res = await readWorktreeDiff({ cwd: realCwd, maxBytes: payload.maxBytes });
      return { hostNodeId, ...res };
    }
  };
}
