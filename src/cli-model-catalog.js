// Read what the installed CLI already knows, without inference or contacting
// a provider. An empty Codex cache means the account/CLI default is safer
// than maintaining a second list of models OpenAGI can't verify.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const idPattern = /^[a-z0-9][a-z0-9._:/-]{0,119}$/i;

function readSmallFile(file, fsImpl) {
  try {
    const stat = fsImpl.statSync(file);
    return stat.isFile() && stat.size <= 4 * 1024 * 1024 ? fsImpl.readFileSync(file, "utf8") : "";
  } catch { return ""; }
}

function jsonFile(file, fsImpl) {
  try { return JSON.parse(readSmallFile(file, fsImpl)); } catch { return null; }
}

function codexConfigModel(file, fsImpl) {
  // Only the root table sets the CLI default; profile/provider tables can
  // have different models and do not apply to OpenAGI's unprofiled CLI.
  for (const line of readSmallFile(file, fsImpl).split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const match = line.match(/^\s*model\s*=\s*(?:"([^"]+)"|'([^']+)')\s*(?:#.*)?$/);
    if (match) return match[1] ?? match[2];
  }
  return null;
}

export function codexConfiguredModel({ env = process.env, homeDir = os.homedir(), fs: fsImpl = fs } = {}) {
  const dir = env.CODEX_HOME?.trim() || path.join(homeDir, ".codex");
  const pinned = env.CODEX_CLI_MODEL?.trim() || codexConfigModel(path.join(dir, "config.toml"), fsImpl);
  return pinned && idPattern.test(pinned) ? pinned : null;
}

export function cliModelCatalog(provider, { env = process.env, homeDir = os.homedir(), fs: fsImpl = fs, includeOpenAGIPin = true } = {}) {
  const models = new Map();
  const add = (id, label = id) => {
    if (typeof id !== "string" || !idPattern.test(id) || models.has(id) || models.size >= 100) return;
    models.set(id, { id, label: typeof label === "string" && label.trim() ? label.trim().slice(0, 100) : id });
  };
  if (provider === "claude-cli") {
    // Claude Code resolves these documented aliases on the signed-in account.
    // Also offer the verified exact Opus releases for session settings.
    if (includeOpenAGIPin) add(env.CLAUDE_CLI_MODEL?.trim());
    add("claude-opus-5-6", "Claude Opus 5.6");
    add("claude-opus-5-5", "Claude Opus 5.5");
    add("default", "Claude Code default");
    add("sonnet", "Sonnet");
    add("opus", "Opus");
    add("haiku", "Haiku");
    return { models: [...models.values()], defaultModel: "claude-opus-5-6" };
  }
  if (provider !== "codex-cli") return { models: [], defaultModel: null };
  const dir = env.CODEX_HOME?.trim() || path.join(homeDir, ".codex");
  add("auto", "Codex default");
  if (includeOpenAGIPin) add(env.CODEX_CLI_MODEL?.trim());
  const configured = codexConfigModel(path.join(dir, "config.toml"), fsImpl);
  const cache = jsonFile(path.join(dir, "models_cache.json"), fsImpl);
  const cached = Array.isArray(cache?.models) ? cache.models : [];
  for (const item of cached) {
    if (item?.visibility === "list") add(item.slug, item.display_name);
  }
  // Keep a model the user explicitly set in their CLI config even if the
  // cache has not been populated (or it is a custom model).
  add(configured);
  return { models: [...models.values()], defaultModel: models.has(configured) ? configured : null };
}
