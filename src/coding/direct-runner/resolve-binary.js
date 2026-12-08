import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function isExecutableFile(candidate) {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function extraHarnessBinDirs(env = process.env) {
  const home = String(env?.HOME || env?.USERPROFILE || os.homedir() || "").trim();
  const candidates = [];
  if (home) {
    candidates.push(
      path.join(home, ".local", "bin"),
      path.join(home, ".ccodex", "bin"),
      path.join(home, ".npm-global", "bin")
    );
  }
  const nodeBinDir = process.execPath ? path.dirname(process.execPath) : "";
  if (nodeBinDir) candidates.push(nodeBinDir);
  if (process.platform === "darwin") {
    candidates.push("/opt/homebrew/bin");
  }
  candidates.push("/usr/local/bin");
  return candidates;
}

export function augmentChildPath(currentPath = "", env = process.env) {
  const sep = path.delimiter;
  const existing = String(currentPath ?? "")
    .split(sep)
    .map((p) => p.trim())
    .filter(Boolean);
  const seen = new Set(existing);
  const additions = [];
  for (const dir of extraHarnessBinDirs(env)) {
    if (!dir || seen.has(dir)) continue;
    try {
      if (fs.statSync(dir).isDirectory()) {
        seen.add(dir);
        additions.push(dir);
      }
    } catch { /* skip missing dir */ }
  }
  return [...existing, ...additions].join(sep);
}

export function resolveHarnessBinary(binary, env = process.env) {
  const raw = String(binary ?? "").trim();
  if (!raw) return raw;
  if (raw.includes("/") || raw.includes("\\")) return raw;

  const searchDirs = [
    ...String(env?.PATH ?? "").split(path.delimiter).map((p) => p.trim()).filter(Boolean),
    ...extraHarnessBinDirs(env)
  ];
  const seen = new Set();
  for (const dir of searchDirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const full = path.join(dir, raw);
    if (isExecutableFile(full)) return full;
  }
  return raw;
}
