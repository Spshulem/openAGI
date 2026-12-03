// Strictly read-only git worktree status & diff reader.
// Always runs with `--no-optional-locks` so it NEVER mutates `.git/index` or
// interferes with a concurrent Paseo/Codex/Claude/Direct writer in a worktree.

import { execFile as execFileCb, spawn } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { redactCodingText } from "./redact.js";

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
    const child = spawn("git", ["--no-optional-locks", ...args], {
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

export async function readWorktreeDiff({ cwd, maxBytes = MAX_DIFF_BYTES } = {}) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { ok: false, error: "cwd_missing", branch: null, files: [], fileCount: 0, diff: "", truncated: false };
  }

  let branch = null;
  try {
    branch = (await gitReadOnly(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() || null;
  } catch {
    return { ok: false, error: "not_a_git_repo", branch: null, files: [], fileCount: 0, diff: "", truncated: false };
  }

  const statusOut = await gitReadOnly(cwd, ["status", "--porcelain=v1", "-z"]);
  const numstatOut = await gitReadOnly(cwd, ["diff", "--numstat", "-z", "HEAD"]).catch(async () =>
    gitReadOnly(cwd, ["diff", "--numstat", "-z"]).catch(() => "")
  );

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

  const limit = Math.max(4096, Math.min(MAX_DIFF_BYTES, Number(maxBytes) || MAX_DIFF_BYTES));
  const captureCeiling = Math.max(limit * 2, 1024 * 1024);
  let diffResult;
  try {
    diffResult = await gitReadOnlyBounded(cwd, ["diff", "HEAD"], { maxCaptureBytes: captureCeiling });
  } catch {
    try {
      diffResult = await gitReadOnlyBounded(cwd, ["diff"], { maxCaptureBytes: captureCeiling });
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
  const redacted = redactCodingText(diffResult.output);
  let rawDiff = redacted.text;

  let truncated = Boolean(diffResult.truncated);
  if (Buffer.byteLength(rawDiff, "utf8") > limit) {
    rawDiff = rawDiff.slice(0, limit);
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
    redactedTokens: redacted.redactedCount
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
      if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
        const ok = allowedRoots.some((root) => cwd === root || cwd.startsWith(`${root.replace(/\/+$/, "")}/`));
        if (!ok) throw new Error("cwd is outside allowed roots.");
      }
      const res = await readWorktreeDiff({ cwd, maxBytes: payload.maxBytes });
      return { hostNodeId, ...res };
    }
  };
}
