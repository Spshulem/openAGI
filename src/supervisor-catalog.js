import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { buildCliChildEnv, codexCredentialStore, findCliBinary } from "./cli-subscription-providers.js";
import { fetchAvailableModels, latestCatalogModel } from "./model-upgrades.js";
import { providerTransport } from "./provider-transport.js";

const validId = /^[a-z0-9][a-z0-9._:/-]{0,119}$/i;
const specialty = /(?:image|embedding|moderation|auto-review|realtime|audio|transcrib|tts|whisper|dall-e|sora)/i;

export async function providerCatalog(provider, options = {}) {
  const { env = process.env } = options;
  const { proxy, apiKey } = providerTransport(provider, env);
  const source = proxy ? "proxy" : "api";
  if (!apiKey) return { source, models: [] };
  const result = await fetchAvailableModels(provider, { timeoutMs: 3000, ...options });
  if (!result.ok) return { source, models: [], issue: /HTTP (401|403)/.test(result.error) ? "authorization" : "unavailable" };
  const models = result.ids.filter(id => !specialty.test(id));
  const first = latestCatalogModel(provider, models);
  return { source, models: first ? [first, ...models.filter(m => m !== first)] : [] };
}

// Only send capability requests. Never create a thread, submit a user turn
// or start a tool. Older CLIs can fall back to their on-disk catalog.
export function localModels(kind, { env = process.env, homeDir = os.homedir(), timeoutMs = 2500, subscription = false } = {}) {
  if (!["codex", "claude", "agy"].includes(kind)) return Promise.resolve([]);
  const binary = findCliBinary(kind, { env, homeDir });
  if (!binary || (process.env.NODE_TEST_CONTEXT && !binary.startsWith(homeDir + path.sep))) return Promise.resolve([]);
  const childEnv = buildCliChildEnv({ env, homeDir, kind, binPath: binary });
  if (kind === "claude") {
    delete childEnv.ANTHROPIC_AUTH_TOKEN;
    delete childEnv.ANTHROPIC_BASE_URL;
  }
  const args = kind === "codex" ? ["app-server"] : kind === "agy" ? ["models"] :
    ["--safe-mode", "--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
      "--no-session-persistence", "--tools", "", "--strict-mcp-config"];
  if (kind === "codex" && subscription) {
    const store = codexCredentialStore(env.CODEX_HOME?.trim() || path.join(homeDir, ".codex"));
    args.unshift("-c", 'model_provider="openai"', "-c", 'forced_login_method="chatgpt"',
      "-c", 'openai_base_url="https://chatgpt.com/backend-api/codex"', "-c", 'cli_auth_credentials_store="' + store + '"');
  }
  return new Promise(resolve => {
    const child = spawn(binary, args, { cwd: os.tmpdir(), env: childEnv, stdio: ["pipe", "pipe", "ignore"] });
    const reader = createInterface({ input: child.stdout });
    const found = new Map();
    let settled = false;
    let bytes = 0;
    child.stdout.on("data", chunk => { if ((bytes += chunk.length) > 1024 * 1024) finish(false); });
    const timer = setTimeout(() => finish(false), timeoutMs);
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reader.close();
      child.stdin.destroy();
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve(ok ? [...found.values()] : []);
    }
    const add = (id, label) => {
      if (typeof id !== "string" || !validId.test(id) || found.size >= 150) return;
      found.set(id, { id, label: typeof label === "string" && label.trim() ? label.trim().slice(0, 100) : id });
    };
    const send = message => child.stdin.write(JSON.stringify(message) + "\n");
    child.on("error", () => finish(false));
    child.stdin.on("error", () => finish(false));
    child.on("close", code => finish(kind === "agy" && code === 0));
    reader.on("line", line => {
      if (settled) return;
      if (kind === "agy") {
        const match = line.trim().match(/^(?:[-*•]\s*)?((?:gemini|claude|gpt|antigravity)[-.\w]+)(?:\s|$)/i);
        if (match) add(match[1]);
        return;
      }
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (kind === "codex" && msg?.id === 1 && msg.result) {
        send({ method: "initialized", params: {} });
        send({ id: 2, method: "model/list", params: { limit: 100, includeHidden: false } });
      } else if (kind === "codex" && msg?.id === 2 && Array.isArray(msg.result?.data)) {
        for (const m of msg.result.data) if (m && !m.hidden) add(m.model || m.id, m.displayName);
        finish(true);
      } else if (kind === "claude" && msg?.type === "control_response" && msg.response?.request_id === "catalog") {
        const models = msg.response.response?.models;
        if (Array.isArray(models)) for (const m of models) add(m?.value, m?.displayName);
        finish(true);
      }
    });
    if (kind === "codex") send({ id: 1, method: "initialize", params: { clientInfo: { name: "openagi-models", version: "1" } } });
    if (kind === "claude") send({ type: "control_request", request_id: "catalog", request: { subtype: "initialize" } });
  });
}
