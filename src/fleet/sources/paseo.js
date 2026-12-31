import { scheduledRunLabel } from "../../scheduled-message.js";
// Native Paseo reads. Never creates/imports/reloads an agent or changes its mode.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SUPERVISOR_PREFIX, clampTailLines, clampText, cleanCardItem, redactSecrets, parsePrRef, stripCharterHeader } from "../contracts.js";
import { classifyErrorText } from "../errors.js";

export function stripAgentInternalMarkup(raw) {
  return String(raw ?? "")
    .replace(/<oai-mem-citation\b[\s\S]*?(?:<\/oai-mem-citation>|$)/gi, "")
    .replace(/<(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)\b[\s\S]*?(?:<\/(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)>|$)/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function dedupeConsecutiveMessages(messages = []) {
  const out = [];
  for (const m of messages) {
    if (!m || typeof m.text !== "string") continue;
    const cleaned = stripAgentInternalMarkup(m.text);
    if (!cleaned) continue;
    const norm = cleaned.replace(/\s+/g, " ").trim();
    const prev = out.at(-1);
    if (prev && prev.role === m.role && prev._norm === norm) {
      prev.at = m.at ?? prev.at;
      continue;
    }
    out.push({ ...m, text: cleaned, _norm: norm });
  }
  return out.map(({ _norm: _ignored, ...rest }) => rest);
}

let paseoMetaCache = { dir: null, wsMtime: 0, prjMtime: 0, workspacesById: new Map(), projectsById: new Map() };

function readLocalPaseoWorkspaceIndex(config) {
  const explicitHome = typeof config?.paseo?.homeDir === "string" && config.paseo.homeDir.trim()
    ? config.paseo.homeDir.trim()
    : null;
  if (!explicitHome && (process.env.NODE_TEST_CONTEXT || process.env.OPENAGI_TEST_ISOLATION === "1" || config?.paseo?.projectsDir === false)) {
    return null;
  }
  const baseDir = path.join(explicitHome || path.join(os.homedir(), ".paseo"), "projects");
  try {
    const wsPath = path.join(baseDir, "workspaces.json");
    const prjPath = path.join(baseDir, "projects.json");
    const wsStat = fs.existsSync(wsPath) ? fs.statSync(wsPath) : null;
    const prjStat = fs.existsSync(prjPath) ? fs.statSync(prjPath) : null;
    if (!wsStat && !prjStat) return null;
    const wsMtime = wsStat?.mtimeMs ?? 0;
    const prjMtime = prjStat?.mtimeMs ?? 0;
    if (paseoMetaCache.dir === baseDir && paseoMetaCache.wsMtime === wsMtime && paseoMetaCache.prjMtime === prjMtime) {
      return paseoMetaCache;
    }
    const projectsById = new Map();
    if (prjStat) {
      const prjList = JSON.parse(fs.readFileSync(prjPath, "utf8"));
      if (Array.isArray(prjList)) {
        for (const p of prjList) {
          if (p?.projectId) projectsById.set(String(p.projectId), p);
        }
      }
    }
    const workspacesById = new Map();
    if (wsStat) {
      const wsList = JSON.parse(fs.readFileSync(wsPath, "utf8"));
      if (Array.isArray(wsList)) {
        for (const w of wsList) {
          if (w?.workspaceId) workspacesById.set(String(w.workspaceId), w);
        }
      }
    }
    paseoMetaCache = { dir: baseDir, wsMtime, prjMtime, workspacesById, projectsById };
    return paseoMetaCache;
  } catch {
    return null;
  }
}

const CODE_PATH_OWNERS = new Set(["src", "app", "packages", "apps", "lib", "test", "tests", "server", "client", "docs", "scripts"]);

function isLocalPaseoHost(hostname) {
  const clean = String(hostname ?? "").replace(/^\[|\]$/g, "").toLowerCase();
  if (["localhost", "127.0.0.1", "::1"].includes(clean)) return true;
  try {
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (String(entry?.address ?? "").toLowerCase() === clean) return true;
      }
    }
  } catch { /* ignore interface probe errors */ }
  return false;
}

export function isLocalPaseoUrl(rawUrl = "ws://127.0.0.1:6767/ws") {
  try {
    const parsed = new URL(rawUrl ?? "ws://127.0.0.1:6767/ws");
    return isLocalPaseoHost(parsed.hostname);
  } catch {
    return false;
  }
}

function extractPaseoPrRefs(messages, title = "") {
  const refs = [];
  const repos = [];
  const pushRef = (repo, num) => {
    const cleanRepo = String(repo ?? "").trim();
    const cleanNum = String(num ?? "").trim();
    const [owner] = cleanRepo.split("/");
    if (!owner || CODE_PATH_OWNERS.has(owner.toLowerCase()) || !/^\d+$/.test(cleanNum)) return;
    repos.push(cleanRepo);
    const ref = `${cleanRepo}#${cleanNum}`;
    if (!refs.includes(ref)) refs.push(ref);
  };
  for (const entry of messages.slice().reverse()) {
    const body = String(entry.item?.text ?? "");
    for (const m of body.matchAll(/https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g)) {
      pushRef(m[1], m[2]);
    }
    for (const m of body.matchAll(/\bgh\s+pr\s+(?:view|checks|merge|edit|diff|ready)\s+(\d+)[^\n]{0,120}?--repo[=\s]+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g)) {
      pushRef(m[2], m[1]);
    }
    for (const m of body.matchAll(/\bgh\s+pr\s+(?:view|checks|merge|edit|diff|ready)\s+--repo[=\s]+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s+(\d+)\b/g)) {
      pushRef(m[1], m[2]);
    }
    for (const m of body.matchAll(/(?<![A-Za-z0-9_./:-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/g)) {
      pushRef(m[1], m[2]);
    }
    for (const m of body.matchAll(/--repo[=\s]+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g)) {
      const [owner] = m[1].split("/");
      if (owner && !CODE_PATH_OWNERS.has(owner.toLowerCase())) repos.push(m[1]);
    }
  }
  const uniqueRepos = [...new Set(repos)];
  if (uniqueRepos.length === 1) {
    for (const m of String(title ?? "").matchAll(/(?:^|\s|\bPR\s*)#(\d+)\b/gi)) {
      pushRef(uniqueRepos[0], m[1]);
    }
  }
  return refs.slice(0, 8);
}

const OPAQUE_PASEO_ID = /^(?:wks_[0-9a-f]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{6,})$/i;

const PASEO_QUESTION_TOOL_RE = /^(?:ask_question|AskUserQuestion|request_user_input(?:_async)?)$/i;

function isPaseoQuestionPermission(perm) {
  return Boolean(
    perm
    && typeof perm === "object"
    && (perm.kind === "question" || PASEO_QUESTION_TOOL_RE.test(String(perm.name ?? "").trim()))
  );
}

function extractPaseoPendingCard(agent) {
  const perms = Array.isArray(agent?.pendingPermissions) ? agent.pendingPermissions : [];
  const questionPerms = perms.filter(isPaseoQuestionPermission);
  if (questionPerms.length > 0) {
    // Keep each pendingCard scoped to one Paseo permission requestId so answers
    // route cleanly to that exact permission; any remaining question permissions
    // surface immediately once the active one is answered.
    for (const perm of questionPerms) {
      const items = [];
      const permKey = String(perm.id || "perm");
      const pQuestions = Array.isArray(perm.input?.questions) ? perm.input.questions : [];
      if (pQuestions.length > 0) {
        for (let qIdx = 0; qIdx < pQuestions.length; qIdx += 1) {
          const q = pQuestions[qIdx];
          const qText = String(q?.question ?? q?.title ?? "").trim();
          if (!qText) continue;
          items.push(cleanCardItem({
            index: items.length,
            itemId: `${permKey}:${String(q?.id ?? qIdx)}`,
            header: q?.header ?? null,
            question: qText,
            options: Array.isArray(q?.options)
              ? q.options.map((opt) => (typeof opt === "string" ? opt : opt?.label ?? opt?.value ?? "")).filter(Boolean)
              : [],
            multiSelect: Boolean(q?.multiSelect),
            freeText: q?.freeText !== false,
            at: agent.updatedAt ?? null
          }));
        }
      } else if (String(perm.description ?? perm.input?.prompt ?? perm.input?.question ?? "").trim()) {
        items.push(cleanCardItem({
          index: items.length,
          itemId: permKey,
          header: perm.title ?? null,
          question: String(perm.description ?? perm.input?.prompt ?? perm.input?.question ?? "").trim(),
          options: Array.isArray(perm.input?.options)
            ? perm.input.options.map((opt) => (typeof opt === "string" ? opt : opt?.label ?? opt?.value ?? "")).filter(Boolean)
            : [],
          multiSelect: Boolean(perm.input?.multiSelect),
          freeText: perm.input?.freeText !== false,
          at: agent.updatedAt ?? null
        }));
      }
      if (items.length > 0) {
        return {
          app: "paseo",
          cardId: String(perm.id ?? `paseo-${agent.id}`),
          requestId: String(perm.id ?? ""),
          at: items[0].at ?? agent.updatedAt ?? null,
          count: items.length,
          ...(questionPerms.length > 1 ? { queuedPermissionCount: questionPerms.length - 1 } : {}),
          items
        };
      }
    }
  }

  const rawQuestions = agent?.persistence?.metadata?.asyncQuestions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;
  const extracted = [];
  let firstCardId = null;
  let firstRequestId = null;
  for (const q of rawQuestions) {
    if (!q || typeof q !== "object" || q.resolution != null) continue;
    if (String(q.question ?? "").trim()) {
      firstCardId ??= String(q.id ?? `paseo-${agent.id}`);
      if (q.requestId) firstRequestId ??= String(q.requestId);
      extracted.push({
        id: q.requestId ? `${q.requestId}:${q.id ?? extracted.length}` : q.id,
        header: q.header ?? null,
        question: q.question,
        options: q.options,
        multiSelect: q.multiSelect,
        freeText: q.freeText,
        at: q.askedAt ?? q.createdAt ?? agent.updatedAt ?? null
      });
    } else if (Array.isArray(q.item?.questions)) {
      const reqId = String(q.requestId ?? (q.item.id ? `permission-${q.item.id}` : `paseo-${agent.id}`));
      firstCardId ??= reqId;
      if (q.requestId || q.item.id) firstRequestId ??= reqId;
      for (let idx = 0; idx < q.item.questions.length; idx += 1) {
        const sub = q.item.questions[idx];
        if (!String(sub?.title ?? "").trim()) continue;
        extracted.push({
          id: `${reqId}:${idx}`,
          header: `Question ${idx + 1}`,
          question: sub.title,
          options: sub.options,
          multiSelect: false,
          freeText: true,
          at: agent.updatedAt ?? null
        });
      }
    }
  }
  if (!extracted.length) return null;
  const items = extracted.map((q, index) => cleanCardItem({
    index,
    itemId: String(q.id ?? index),
    header: q.header ?? null,
    question: q.question ?? "",
    options: Array.isArray(q.options)
      ? q.options.map((opt) => (typeof opt === "string" ? opt : opt?.label ?? opt?.value ?? "")).filter(Boolean)
      : [],
    multiSelect: Boolean(q.multiSelect),
    freeText: q.freeText !== false,
    at: q.at
  }));
  if (!items.length) return null;
  return {
    app: "paseo",
    cardId: firstCardId ?? `paseo-${agent.id}`,
    ...(firstRequestId ? { requestId: firstRequestId } : {}),
    at: items[0].at ?? agent.updatedAt ?? null,
    count: items.length,
    items
  };
}

function unwrapPaseoDoubleQuotedShellCommand(detailCmd, inputCmd) {
  const detail = typeof detailCmd === "string" ? detailCmd : null;
  if (!detail) return detailCmd ?? inputCmd ?? null;
  if (typeof inputCmd !== "string" || !detail.includes("\\")) return detail;
  // Paseo strips `/bin/bash -lc "..."` (or `bash -lc "..."` / `sh -lc "..."`)
  // into `detail.command` without unescaping the outer double-quoted bash
  // escapes (`\"`, `\\`). Recover the exact command bash executes ONLY when
  // `detail` matches the literal inner substring verbatim AND stays strictly
  // inside a single outer double-quoted bash string with zero unescaped quotes,
  // zero expansion/history/newline characters (`$`, `` ` ``, `!`, `\n`, `\r`),
  // and only `\"` / `\\` escapes.
  const m = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-[a-z]*c\s+"([\s\S]*)"$/i.exec(inputCmd.trim());
  if (!m || m[1] !== detail) return detail;
  let out = "";
  for (let i = 0; i < detail.length; i += 1) {
    const ch = detail[i];
    if (ch === "\\") {
      if (i + 1 >= detail.length) return detail;
      const next = detail[i + 1];
      if (next !== "\"" && next !== "\\") return detail;
      out += next;
      i += 1;
      continue;
    }
    if (ch === "\"" || ch === "$" || ch === "`" || ch === "!" || ch === "\n" || ch === "\r") {
      return detail;
    }
    out += ch;
  }
  return out;
}

function normalizePaseoPermission(blocking) {
  const rawInputCmd = blocking.input?.command ?? blocking.input?.cmd ?? null;
  const command = unwrapPaseoDoubleQuotedShellCommand(blocking.detail?.command ?? null, rawInputCmd);
  const filePath = blocking.detail?.filePath ?? blocking.input?.file_path ?? blocking.input?.path ?? null;
  const cwd = blocking.detail?.cwd ?? blocking.input?.cwd ?? null;
  return {
    id: blocking.id ? String(blocking.id) : null,
    kind: blocking.kind ? String(blocking.kind) : "tool",
    name: blocking.name ? clampText(redactSecrets(String(blocking.name)), 80) : null,
    title: blocking.title ? clampText(redactSecrets(String(blocking.title)), 120) : null,
    description: blocking.description ? clampText(redactSecrets(String(blocking.description)), 280) : null,
    command: command ? clampText(redactSecrets(String(command)), 240) : null,
    rawCommand: command ? redactSecrets(String(command)).slice(0, 2000) : null,
    ...(command && String(command).length > 2000 ? { rawCommandTruncated: true } : {}),
    ...(cwd ? { cwd: clampText(redactSecrets(String(cwd)), 180) } : {}),
    filePath: filePath ? clampText(redactSecrets(String(filePath)), 200) : null,
    ...(filePath && String(filePath).length > 200 ? { filePathTruncated: true } : {}),
    actions: Array.isArray(blocking.actions)
      ? blocking.actions
          .slice(0, 4)
          .map((a) => ({
            id: String(a?.id ?? ""),
            label: clampText(redactSecrets(String(a?.label ?? "")), 180),
            behavior: a?.behavior === "deny" ? "deny" : "allow"
          }))
          .filter((a) => a.label)
      : []
  };
}

function extractPaseoPendingPermissions(agent) {
  const perms = Array.isArray(agent?.pendingPermissions) ? agent.pendingPermissions : [];
  return perms
    .filter((p) => p && typeof p === "object" && !isPaseoQuestionPermission(p))
    .slice(0, 5)
    .map(normalizePaseoPermission);
}

function extractPaseoPendingPermission(agent) {
  return extractPaseoPendingPermissions(agent)[0] ?? null;
}

const TRANSIENT_PASEO_CONNECT_RE = /\b(?:connection timed out|connect_timeout|econnrefused|econnreset|etimedout|socket hang up|closed before connect)\b/i;

function createGeneratedPaseoClientId() {
  const randomId = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : Math.random().toString(36).slice(2);
  return `paseo-sdk-${randomId}`;
}

function hasOwnMethodOrGetter(obj, key) {
  const desc = obj ? Object.getOwnPropertyDescriptor(obj, key) : null;
  return Boolean(desc && (typeof desc.get === "function" || typeof desc.value === "function"));
}

// `@getpaseo/client`'s high-level `createPaseoApi()` exposes `ref.setOptions`
// but omits `DaemonClient`'s per-session model/thinking/mode/feature/config
// mutators and file transfer RPCs (`uploadFile`, `deleteFileEntry`). Attach
// those daemon RPCs on `api` / `api.agents` (both local and routed remote
// hosts) so session settings updates and out-of-band file/secret handoffs work
// without bypassing the SDK.
export function attachPaseoDaemonMutators(api, daemonClient) {
  if (!api || typeof api !== "object" || !daemonClient) return api;
  const baseAgents = api.agents ?? {};
  const agents = Object.create(
    Object.getPrototypeOf(baseAgents),
    Object.getOwnPropertyDescriptors(baseAgents)
  );
  if (!hasOwnMethodOrGetter(agents, "applyConfig") && typeof daemonClient.applyAgentConfig === "function") {
    const applyConfig = (agentId, config) => daemonClient.applyAgentConfig(agentId, config);
    Object.defineProperty(agents, "applyConfig", {
      enumerable: true,
      configurable: true,
      get() {
        return daemonClient.getLastServerInfoMessage?.()?.features?.agentConfigApply === true
          ? applyConfig
          : undefined;
      }
    });
  }
  if (!hasOwnMethodOrGetter(agents, "setModel") && typeof daemonClient.setAgentModel === "function") {
    agents.setModel = (agentId, modelId) => daemonClient.setAgentModel(agentId, modelId);
  }
  if (!hasOwnMethodOrGetter(agents, "setThinkingOption") && typeof daemonClient.setAgentThinkingOption === "function") {
    agents.setThinkingOption = (agentId, thinkingOptionId) => daemonClient.setAgentThinkingOption(agentId, thinkingOptionId);
  }
  if (!hasOwnMethodOrGetter(agents, "setMode") && typeof daemonClient.setAgentMode === "function") {
    agents.setMode = (agentId, modeId) => daemonClient.setAgentMode(agentId, modeId);
  }
  if (!hasOwnMethodOrGetter(agents, "setFeature") && typeof daemonClient.setAgentFeature === "function") {
    agents.setFeature = (agentId, featureId, value) => daemonClient.setAgentFeature(agentId, featureId, value);
  }
  if (!hasOwnMethodOrGetter(agents, "setOptions") && typeof daemonClient.setAgentOptions === "function") {
    agents.setOptions = (agentId, patch) => daemonClient.setAgentOptions(agentId, patch);
  }
  const uploadFile = !hasOwnMethodOrGetter(api, "uploadFile") && typeof daemonClient.uploadFile === "function"
    ? (input) => daemonClient.uploadFile(input)
    : undefined;
  const deleteFileEntry = !hasOwnMethodOrGetter(api, "deleteFileEntry") && typeof daemonClient.deleteFileEntry === "function"
    ? (input) => daemonClient.deleteFileEntry(input)
    : undefined;
  return {
    ...api,
    agents,
    ...(uploadFile ? { uploadFile } : {}),
    ...(deleteFileEntry ? { deleteFileEntry } : {})
  };
}

export function createRichPaseoClientFactory({ DaemonClient, createPaseoApi, createHostActions }) {
  const createRichPaseoApi = (daemonClient, scopeOptions) => {
    const base = createPaseoApi(daemonClient, scopeOptions);
    const handles = new Set();
    const lifetime = new AbortController();
    const own = (create) => {
      if (lifetime.signal.aborted) throw new Error("Paseo API is disposed");
      const handle = create();
      handles.add(handle);
      const release = handle.release.bind(handle);
      let releasing = null;
      handle.release = () => (releasing ??= (async () => {
        try {
          await release();
        } finally {
          handles.delete(handle);
        }
      })());
      return handle;
    };
    let disposal = null;
    const dispose = () => {
      if (disposal) return disposal;
      lifetime.abort();
      scopeOptions?.signal?.removeEventListener("abort", abort);
      disposal = Promise.allSettled([
        ...[...handles].map((handle) => handle.release()),
        base.dispose()
      ]).then((results) => {
        handles.clear();
        const baseResult = results.at(-1);
        const failures = results.slice(0, -1).flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
        if (baseResult?.status === "rejected") {
          if (baseResult.reason instanceof AggregateError) failures.push(...baseResult.reason.errors);
          else failures.push(baseResult.reason);
        }
        if (failures.length) throw new AggregateError(failures, "Failed to release API subscriptions");
        return undefined;
      });
      return disposal;
    };
    const abort = () => {
      void dispose().catch(() => {});
    };
    if (scopeOptions?.signal?.aborted) abort();
    else scopeOptions?.signal?.addEventListener("abort", abort, { once: true });

    const hosts = createHostActions(daemonClient, {
      own,
      signal: lifetime.signal,
      api: createRichPaseoApi
    });
    return attachPaseoDaemonMutators({ ...base, dispose, hosts }, daemonClient);
  };

  return (config) => {
    const daemonClient = new DaemonClient({
      ...config,
      clientId: config.clientId ?? createGeneratedPaseoClientId(),
      clientType: "cli"
    });
    const api = createRichPaseoApi(daemonClient);
    return {
      ...api,
      connect: () => daemonClient.connect(),
      close: async () => {
        try {
          await api.dispose();
        } finally {
          await daemonClient.close();
        }
      },
      ensureConnected: () => daemonClient.ensureConnected(),
      getConnectionState: () => daemonClient.getConnectionState()
    };
  };
}

export async function loadDefaultPaseoClientFactory() {
  const sdk = await import("@getpaseo/client");
  if (typeof sdk?.createPaseoApi === "function") {
    try {
      const [{ DaemonClient }, { createHostActions }] = await Promise.all([
        import("@getpaseo/client/internal/daemon-client"),
        import("@getpaseo/client/internal/hosts")
      ]);
      if (typeof DaemonClient === "function" && typeof createHostActions === "function") {
        return createRichPaseoClientFactory({
          DaemonClient,
          createPaseoApi: sdk.createPaseoApi,
          createHostActions
        });
      }
    } catch {
      // Fall back to the top-level SDK client if internal entrypoints change.
    }
  }
  return sdk.createPaseoClient;
}

// Module-level persistent WebSocket pool keyed by endpoint+password so opening
// active Paseo chats reuses one live socket instead of doing a fresh WS
// handshake + hosts.list() on every RPC. All idle timers are unref'd so Node
// tests exit cleanly without dangling handles.
const PASEO_POOL = new Map();
const PASEO_POOL_IDLE_MS = 60_000;
const PASEO_HOSTS_TTL_MS = 30_000;

export async function closePaseoPool() {
  const entries = [...PASEO_POOL.values()];
  PASEO_POOL.clear();
  await Promise.all(entries.map(async (entry) => {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    try { await entry.client?.close?.(); } catch { /* ignore */ }
  }));
}

function schedulePaseoIdleClose(poolKey, entry) {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  if (entry.active > 0) return;
  entry.idleTimer = setTimeout(() => {
    if (entry.active > 0 || PASEO_POOL.get(poolKey) !== entry) return;
    PASEO_POOL.delete(poolKey);
    try { Promise.resolve(entry.client?.close?.()).catch(() => {}); } catch { /* ignore */ }
  }, PASEO_POOL_IDLE_MS);
  entry.idleTimer.unref?.();
}

const STALE_PASEO_SOCKET_RE = /WebSocket not open|readyState=[23]|closed|socket|not connected|disconnect|broken pipe|ECONNRESET|timed out/i;

function isPooledClientHealthy(client) {
  if (typeof client?.getConnectionState !== "function") return true;
  try {
    const st = client.getConnectionState();
    if (typeof st?.readyState === "number" && st.readyState !== 1) return false;
    const val = typeof st === "string" ? st : String(st?.status ?? st?.state ?? "");
    if (/^(?:closed|closing|disconnected|error|failed|idle)$/i.test(val.trim())) return false;
    return true;
  } catch {
    return false;
  }
}

export async function withPaseo(config, operation, factory, { pool = !factory, retryOnStaleSocket = false } = {}) {
  const settings = config.paseo ?? {};
  const url = new URL(settings.url ?? "ws://127.0.0.1:6767/ws");
  if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid Paseo endpoint");
  if (url.protocol === "ws:" && !isLocalPaseoHost(url.hostname)) throw new Error("Remote Paseo endpoints require wss");
  // When a caller passes a custom test/mock factory, keep isolated per-call semantics unless opted in.
  const canPool = Boolean(pool);
  // The embedded mobile daemon omits desktop integrations. Load the SDK only
  // when Paseo is actually used, so disabled integrations cannot break boot.
  factory ??= await loadDefaultPaseoClientFactory();
  const abort = new AbortController();
  const totalTimeoutMs = settings.timeoutMs ?? 60000;
  const connectTimeoutMs = Math.max(1000, Math.min(Number(settings.connectTimeoutMs) || 12000, totalTimeoutMs));
  const scanStartedAt = Date.now();
  const poolKey = `${url.href}|${settings.password ?? ""}`;
  let pooledEntry = null;
  let reusedPooled = false;
  let unpooledClient = null;
  let timer;
  const connectOnce = async () => {
    const c = factory({ url: url.href, password: settings.password, reconnect: { enabled: false }, connectTimeoutMs });
    if (!canPool) unpooledClient = c;
    try {
      await c.connect();
      return c;
    } catch (err) {
      try { await c.close(); } catch { /* ignore */ }
      if (unpooledClient === c) unpooledClient = null;
      throw err;
    }
  };
  const invalidatePooled = (entry) => {
    if (!entry) return;
    if (PASEO_POOL.get(poolKey) === entry) PASEO_POOL.delete(poolKey);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    try { Promise.resolve(entry.client?.close?.()).catch(() => {}); } catch { /* ignore */ }
    entry.client = null;
  };
  const evictPooled = (entry) => {
    if (!entry) return;
    if (entry.active === 0) {
      invalidatePooled(entry);
    } else {
      if (PASEO_POOL.get(poolKey) === entry) PASEO_POOL.delete(poolKey);
      entry.stale = true;
    }
  };
  const acquirePooled = async () => {
    let entry = PASEO_POOL.get(poolKey);
    if (entry && entry.client) {
      if (entry.stale || !isPooledClientHealthy(entry.client)) {
        evictPooled(entry);
        entry = null;
      } else {
        if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
        entry.active += 1;
        pooledEntry = entry;
        reusedPooled = true;
        return entry.client;
      }
    }
    if (!entry) {
      entry = { client: null, connecting: null, active: 0, idleTimer: null, hostsCache: null, hostsCacheAt: 0, stale: false };
      PASEO_POOL.set(poolKey, entry);
    }
    if (!entry.connecting) {
      entry.connecting = (async () => {
        try {
          const c = await connectOnce();
          entry.client = c;
          return c;
        } catch (err) {
          if (PASEO_POOL.get(poolKey) === entry) PASEO_POOL.delete(poolKey);
          throw err;
        } finally {
          entry.connecting = null;
        }
      })();
    }
    entry.active += 1;
    pooledEntry = entry;
    reusedPooled = false;
    try {
      return await entry.connecting;
    } catch (err) {
      entry.active = Math.max(0, entry.active - 1);
      pooledEntry = null;
      throw err;
    }
  };
  try {
    return await Promise.race([
      (async () => {
        let connected;
        try {
          connected = canPool ? await acquirePooled() : await connectOnce();
        } catch (err) {
          // Pre-dispatch connect retry only: nothing has been sent to Paseo yet,
          // so one retry on a transient handshake timeout is completely safe.
          const elapsed = Date.now() - scanStartedAt;
          if (abort.signal.aborted || elapsed + 1500 >= totalTimeoutMs || !TRANSIENT_PASEO_CONNECT_RE.test(String(err?.message ?? err))) {
            throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
          abort.signal.throwIfAborted();
          connected = canPool ? await acquirePooled() : await connectOnce();
        }
        abort.signal.throwIfAborted();
        const runOp = (client) => operation(client, abort.signal, {
          startedAt: scanStartedAt,
          timeoutMs: totalTimeoutMs,
          markPoolStale: () => { if (canPool && pooledEntry) pooledEntry.stale = true; }
        });
        try {
          return await runOp(connected);
        } catch (err) {
          if (canPool && pooledEntry && STALE_PASEO_SOCKET_RE.test(String(err?.message ?? err))) {
            const wasReused = reusedPooled;
            const failedEntry = pooledEntry;
            failedEntry.active = Math.max(0, failedEntry.active - 1);
            pooledEntry = null;
            evictPooled(failedEntry);
            const canRetry = wasReused
              && retryOnStaleSocket
              && !abort.signal.aborted
              && (Date.now() - scanStartedAt) + 1500 < totalTimeoutMs;
            if (canRetry) {
              const fresh = await acquirePooled();
              abort.signal.throwIfAborted();
              try {
                return await runOp(fresh);
              } catch (retryErr) {
                if (pooledEntry && STALE_PASEO_SOCKET_RE.test(String(retryErr?.message ?? retryErr))) {
                  invalidatePooled(pooledEntry);
                }
                throw retryErr;
              }
            }
          }
          throw err;
        }
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(new Error("Paseo request timed out")); }, totalTimeoutMs); })
    ]);
  } finally {
    clearTimeout(timer);
    abort.abort();
    if (pooledEntry) {
      pooledEntry.active = Math.max(0, pooledEntry.active - 1);
      if (pooledEntry.active === 0 && pooledEntry.stale) {
        invalidatePooled(pooledEntry);
      } else if (pooledEntry.client) {
        schedulePaseoIdleClose(poolKey, pooledEntry);
      }
      pooledEntry = null;
    }
    if (unpooledClient) {
      let closeTimer;
      try {
        await Promise.race([
          Promise.resolve().then(() => unpooledClient.close()),
          new Promise((resolve) => {
            closeTimer = setTimeout(resolve, 3_000);
          })
        ]);
      } catch { /* ignore */ } finally {
        clearTimeout(closeTimer);
      }
    }
  }
}

export async function hostApi(client, serverId, directory = null) {
  if (!directory) {
    // Reuse a short-TTL cached host directory on pooled clients to avoid an extra
    // hosts.list() RPC round-trip on every thread/settings open.
    for (const entry of PASEO_POOL.values()) {
      if (entry.client === client && entry.hostsCache && Date.now() - entry.hostsCacheAt < PASEO_HOSTS_TTL_MS) {
        directory = entry.hostsCache;
        break;
      }
    }
    if (!directory) {
      directory = await client.hosts.list();
      for (const entry of PASEO_POOL.values()) {
        if (entry.client === client) {
          entry.hostsCache = directory;
          entry.hostsCacheAt = Date.now();
          break;
        }
      }
    }
  }
  if (serverId === "local" || directory.self.serverId === serverId) return client;
  if (!directory.hosts.some(h => h.serverId === serverId && h.enabled && h.status === "online")) throw new Error("Paseo host unavailable");
  return client.hosts.client(serverId);
}

// A provider's account-limit notice posted as the whole assistant reply,
// with or without Paseo's "[System Error]" prefix: Codex's "You've hit your
// usage limit ... try again at Nov 23rd, 2026 5:58 PM." An agent quoting
// such a notice inside a longer report is not one: the notice must open the
// message and the message must be short.
const PROVIDER_LIMIT_NOTICE = /^You['\u2019]ve (?:hit|reached) your (?:usage|session|weekly|daily) limit\b/i;
export function providerLimitNotice(text) {
  const plain = String(text ?? "").trim();
  return plain.length <= 600 && PROVIDER_LIMIT_NOTICE.test(plain);
}

// A provider failure is a separate timeline item, not an assistant reply.
// Keep it out of conversation/PR extraction, but pass it to the existing
// infrastructure policy. Quoted errors and failed tools are not turn failures.
function currentError(agent, entries) {
  if (agent.archivedAt) return null;
  let failure = null;
  for (const entry of entries) {
    if (entry.item?.type === "user_message") {
      failure = null;
    } else if (entry.item?.type === "assistant_message") {
      const rawText = String(entry.item?.text ?? "").trim();
      if (/^\[System Error\]/i.test(rawText) || providerLimitNotice(rawText)) {
        failure = {
          timestamp: entry.timestamp,
          isSystemErrorMsg: true,
          item: {
            type: "error",
            message: rawText.replace(/^\[System Error\]\s*/i, "").trim() || rawText
          }
        };
      } else {
        failure = null;
      }
    } else if (entry.item?.type === "error") {
      failure = entry;
    }
  }
  // A newer retry may fall outside the bounded history page. A current
  // error snapshot is authoritative even when its event is outside that page.
  if (Date.parse(agent.lastUserMessageAt) > Date.parse(failure?.timestamp)) failure = null;
  // An active turn or initializing/closed state clears old error events; only an
  // unrecovered `[System Error]` assistant message on a stuck `"running"` session
  // (where Paseo emitted the quota/auth error without clearing `status: "running"`)
  // remains an active error.
  if (agent.activeTurn || ["initializing", "closed"].includes(agent.status)) return null;
  if (agent.status === "running" && !failure?.isSystemErrorMsg) return null;
  const snapshotError = agent.status === "error" ? redactSecrets(agent.lastError ?? "").slice(0, 8000).trim() : "";
  if (!snapshotError && !failure && agent.status !== "error") return null;
  const eventError = redactSecrets(failure?.item.message ?? "").slice(0, 8000).trim();
  // The snapshot's lastError wins, unless only the timeline event names a
  // known failure (a generic "turn failed" beside Codex's quota notice).
  const eventAt = Number.isFinite(Date.parse(failure?.timestamp)) ? new Date(Date.parse(failure.timestamp)) : new Date();
  const useEvent = Boolean(eventError) && (!snapshotError || snapshotError === eventError
    || (!classifyErrorText(snapshotError, eventAt) && Boolean(classifyErrorText(eventError, eventAt))));
  const message = (useEvent ? eventError : snapshotError) || "Paseo agent reported an error.";
  const at = failure && (useEvent || !snapshotError) ? failure.timestamp : agent.updatedAt;
  const now = new Date(Number.isFinite(Date.parse(at)) ? Date.parse(at) : Date.now());
  return {
    ...(classifyErrorText(message, now) ?? { kind: "other", resetAt: null }),
    text: clampText(message, 1000),
    ...(failure?.timestamp ? { at: failure.timestamp } : {})
  };
}

const INTERRUPTED_USER_RE = /^\[Request interrupted\b/i;
const INTERRUPTED_TOOL_ERROR_RE = /\b(?:tool use was rejected|doesn['’]t want to proceed with this tool use|request interrupted by user)\b/i;

// Detects a Paseo turn that aborted mid-tool (e.g. Claude's "[Request
// interrupted by user for tool use]" or a rejected trailing tool call with no
// subsequent assistant summary) so classifyThread treats it as "stopped"
// rather than passive "idle-no-pr".
function detectInterruptedTurn(agent, entries) {
  if (!Array.isArray(entries) || !entries.length) return null;
  if (agent?.archivedAt || agent?.activeTurn || ["running", "initializing"].includes(agent?.status)) return null;
  let lastInterrupt = null;
  for (const entry of entries) {
    const item = entry?.item;
    if (!item || typeof item !== "object") continue;
    if (item.type === "user_message") {
      const txt = String(item.text ?? "").trim();
      if (INTERRUPTED_USER_RE.test(txt)) {
        lastInterrupt = { abortedAt: entry.timestamp ?? agent.updatedAt ?? null, abortReason: "interrupted", interruptedTool: true };
      } else {
        lastInterrupt = null;
      }
      continue;
    }
    if (item.type === "assistant_message") {
      if (String(item.text ?? "").trim()) lastInterrupt = null;
      continue;
    }
    const status = String(item.status ?? "").toLowerCase();
    const errText = String(item.error ?? item.message ?? item.text ?? item.output ?? "");
    if (
      ["tool_call", "tool_use", "tool_result"].includes(item.type)
      && (["cancelled", "canceled", "rejected", "interrupted"].includes(status) || INTERRUPTED_TOOL_ERROR_RE.test(errText))
    ) {
      lastInterrupt = { abortedAt: entry.timestamp ?? agent.updatedAt ?? null, abortReason: "interrupted", interruptedTool: true };
    }
  }
  if (!lastInterrupt) return null;
  const interruptMs = Date.parse(lastInterrupt.abortedAt ?? "");
  const lastUserMs = Date.parse(agent?.lastUserMessageAt ?? "");
  if (Number.isFinite(interruptMs) && Number.isFinite(lastUserMs) && lastUserMs > interruptMs + 2000) return null;
  return lastInterrupt;
}

export function paseoThread(agent, serverId, entries = [], historyKnown = true, { planArtifactPath = null, workspaceMeta = null, sleepingActive = false, silentStuck = false, lastProgressAt = null, historyError = null, interruptedTurn: precomputedInterruptedTurn = null, lastToolName = null } = {}) {
  const messages = entries.filter(e => ["user_message", "assistant_message"].includes(e.item?.type));
  const users = messages.filter(e => e.item.type === "user_message" && !scheduledRunLabel(e.item.text) && !INTERRUPTED_USER_RE.test(String(e.item.text ?? "").trim()));
  const owner = users.findLast(e => !e.item.text?.startsWith(SUPERVISOR_PREFIX));
  const firstOwner = users.find(e => !e.item.text?.startsWith(SUPERVISOR_PREFIX));
  const supervisor = users.findLast(e => e.item.text?.startsWith(SUPERVISOR_PREFIX));
  const assistant = messages.findLast(e => e.item.type === "assistant_message");
  const directInterruptedTurn = detectInterruptedTurn(agent, entries);
  const precomputedValid = Boolean(
    precomputedInterruptedTurn
    && !agent?.activeTurn
    && !["running", "initializing"].includes(agent?.status)
    && !messages.some((e) => {
      if (e.item.type === "user_message" && INTERRUPTED_USER_RE.test(String(e.item.text ?? "").trim())) return false;
      const eMs = Date.parse(e?.timestamp ?? "");
      const aMs = Date.parse(precomputedInterruptedTurn.abortedAt ?? "");
      return Number.isFinite(eMs) && Number.isFinite(aMs) && eMs > aMs;
    })
  );
  const interruptedTurn = directInterruptedTurn ?? (precomputedValid ? precomputedInterruptedTurn : null);
  const resolvedLastToolName = lastToolName ?? [...entries].reverse().find((entry) =>
    ["tool_call", "tool_use", "tool_result"].includes(entry?.item?.type)
  )?.item?.name ?? [...entries].reverse().find((entry) =>
    ["tool_call", "tool_use", "tool_result"].includes(entry?.item?.type)
  )?.item?.tool ?? null;
  const aliases = [];
  const rawSource = String(agent.labels?.["migration.source"] ?? "").trim().toLowerCase();
  const sourceId = agent.labels?.["migration.sourceId"];
  if (["codex", "claude", "conductor", "antigravity"].includes(rawSource) && sourceId) aliases.push(`${rawSource}:${sourceId}`);
  const nativeId = agent.persistence?.sessionId ?? agent.runtimeInfo?.sessionId ?? agent.providerSessionId ?? agent.sessionId;
  const rawProvider = String(agent.provider ?? "").trim().toLowerCase().split("/")[0];
  if (["codex", "claude", "antigravity"].includes(rawProvider) && nativeId) aliases.push(`${rawProvider}:${nativeId}`);
  const text = stripAgentInternalMarkup(redactSecrets(assistant?.item.text ?? "")).slice(-8000);
  const prRefs = extractPaseoPrRefs(messages.filter(e => e.item.type !== "user_message" || !scheduledRunLabel(e.item.text)), agent.title ?? "");
  const pendingCard = extractPaseoPendingCard(agent);
  const pendingPermissions = extractPaseoPendingPermissions(agent);
  const pendingPermission = pendingPermissions[0] ?? null;
  const hasPendingQuestion = Boolean(pendingCard?.items?.length);
  const hasBlockingPermission = Boolean(pendingPermission) || (Boolean(agent.pendingPermissions?.length) && !pendingCard);
  const permissionFeature = (Array.isArray(agent.features) ? agent.features : [])
    .find((feature) => feature?.type === "select" && /permission|approval|sandbox|tool.?policy/i.test(`${feature.id} ${feature.label}`));
  const currentModeId = (typeof agent.currentModeId === "string" && agent.currentModeId.trim())
    || (typeof agent.modeId === "string" && agent.modeId.trim())
    || (typeof agent.runtimeInfo?.modeId === "string" && agent.runtimeInfo.modeId.trim())
    || null;
  const availableModes = Array.isArray(agent.availableModes)
    ? agent.availableModes
        .map((m) => ({
          id: typeof m?.id === "string" ? m.id.trim() : "",
          label: typeof m?.label === "string" ? m.label.trim() : ""
        }))
        .filter((m) => m.id)
        .slice(0, 8)
    : [];
  const effectivePermissionValue = permissionFeature?.value ?? currentModeId ?? null;
  const serviceTierFeature = (Array.isArray(agent.features) ? agent.features : [])
    .find((feature) => feature?.type === "select" && feature?.id === "service_tier");
  const rawServiceTier = (typeof agent.options?.service_tier === "string" && agent.options.service_tier.trim())
    || (typeof serviceTierFeature?.value === "string" && serviceTierFeature.value.trim())
    || (typeof agent.config?.providerOptions?.service_tier === "string" && agent.config.providerOptions.service_tier.trim())
    || null;
  const rawWorkspace = String(agent.workspaceId ?? "").trim();
  const conductorWorkspace = String(agent.labels?.["migration.conductorWorkspaceName"] ?? "").trim()
    || (/\/\.conductor\/([^/]+)/.exec(String(agent.cwd ?? ""))?.[1] ?? "");
  const cleanWorkspace = rawWorkspace && !OPAQUE_PASEO_ID.test(rawWorkspace)
    ? clampText(rawWorkspace, 80)
    : (conductorWorkspace ? clampText(conductorWorkspace, 80) : null);
  const agentLabels = {};
  if (agent.labels && typeof agent.labels === "object") {
    for (const k of ["theme", "migration.originalCwd", "migration.conductorWorkspaceName"]) {
      if (typeof agent.labels[k] === "string" && agent.labels[k].trim()) {
        agentLabels[k] = clampText(agent.labels[k].trim(), 200);
      }
    }
  }
  const parentAgentId = typeof agent.labels?.["paseo.parent-agent-id"] === "string" && agent.labels["paseo.parent-agent-id"].trim()
    ? clampText(agent.labels["paseo.parent-agent-id"].trim(), 120)
    : null;
  const isBackgroundSubagent = Boolean(agent.background === true || parentAgentId);
  const paseoLabels = Array.isArray(workspaceMeta?.labels)
    ? workspaceMeta.labels.filter((l) => typeof l === "string" && l.trim()).slice(0, 8)
    : [];
  const conversation = dedupeConsecutiveMessages(
    messages
      .filter(e => e.item.type !== "user_message" || (!e.item.text?.startsWith(SUPERVISOR_PREFIX) && !INTERRUPTED_USER_RE.test(String(e.item.text ?? "").trim())))
      .map(e => ({ role: e.item.type === "user_message" ? "user" : "assistant", text: redactSecrets(e.item.text ?? "").slice(-8000), at: e.timestamp }))
  );
  const detectedError = currentError(agent, entries);
  // A session Paseo still reports "running" has an error here only when its
  // last turn ended in an unrecovered [System Error] with no active turn
  // (currentError): that turn failed, whatever the kind, so a transient one
  // (capacity, network) reaches the backoff instead of reading as running.
  const hardTerminalError = Boolean(
    detectedError && (["usage-limit", "session-limit", "model-limit", "logged-out", "provider-auth", "disk-full"].includes(detectedError.kind)
      || agent.status === "running")
  );
  return {
    key: `paseo:${serverId}.${agent.id}`, kind: "paseo", id: agent.id,
    title: clampText(redactSecrets(agent.title ?? "Paseo chat"), 100),
    // Paseo owns its workspace. No local git/stat probes of its paths: a
    // registered host may use the same path for a different repository.
    cwd: null, workspace: cleanWorkspace, repo: parsePrRef(prRefs[0])?.repo ?? workspaceMeta?.repo ?? null, branch: workspaceMeta?.branch ?? null,
    agentStatus: (hasBlockingPermission || hasPendingQuestion) ? "waiting" : hardTerminalError ? "error" : silentStuck ? "stalled" : agent.activeTurn || agent.status === "initializing" ? "running"
      : interruptedTurn ? "aborted"
      : ["running", "idle", "error"].includes(agent.status) ? agent.status
      : (sleepingActive && !agent.archivedAt && agent.status === "closed") ? "idle" : "unknown",
    archived: Boolean(agent.archivedAt),
    ...(isBackgroundSubagent ? { watchOnly: true } : {}),
    excluded: agent.archivedAt ? "closed"
      : (agent.status === "closed" && !sleepingActive) ? "closed"
      : !historyKnown ? "history-unavailable" : null,
    lastActivityAt: agent.updatedAt,
    // The newest timeline event a recent history read saw (null when
    // unknown). Unlike lastActivityAt (Paseo's updatedAt), it does not move
    // while an open turn produces nothing.
    ...(lastProgressAt ? { lastProgressAt } : {}),
    lastUserAt: owner?.timestamp ?? agent.lastUserMessageAt ?? null,
    lastUserText: stripAgentInternalMarkup(redactSecrets(owner?.item.text ?? "")).slice(-8000), lastAgentAt: assistant?.timestamp ?? null,
    lastAgentText: clampTailLines(text, 900), lastAgentTail: text, lastAgentFull: text,
    error: detectedError, openTasks: [], prRefs, live: null, writerLocked: false,
    meta: { serverId, workspaceId: agent.workspaceId, paseoCwd: agent.cwd, provider: agent.provider,
      model: clampText(redactSecrets(agent.model ?? ""), 100) || null,
      ...(agent.activeTurn?.startedAt ? { turnStartedAt: agent.activeTurn.startedAt } : {}),
      ...(agent.activeTurn?.turnId ? { activeTurnId: clampText(redactSecrets(agent.activeTurn.turnId), 120) } : {}),
      ...(resolvedLastToolName ? { lastTool: clampText(redactSecrets(resolvedLastToolName), 100) } : {}),
      settings: {
        model: clampText(redactSecrets(agent.model ?? ""), 100) || null,
        reasoningEffort: clampText(redactSecrets(agent.effectiveThinkingOptionId ?? agent.thinkingOptionId ?? ""), 80) || null,
        permissions: effectivePermissionValue ? clampText(redactSecrets(effectivePermissionValue), 80) : null,
        ...(rawServiceTier ? { serviceTier: clampText(redactSecrets(rawServiceTier), 40) } : {}),
        pendingPermissionCount: Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions.length : 0,
        busy: Boolean(agent.activeTurn) || ["running", "initializing"].includes(agent.status),
        authoritative: false
      },
      ...(currentModeId ? { paseoModeId: clampText(redactSecrets(currentModeId), 80) } : {}),
      ...(availableModes.length ? { paseoAvailableModes: availableModes } : {}),
      aliases, createdAt: agent.createdAt ?? null, updatedAt: agent.updatedAt, blockedOnOwner: hasBlockingPermission,
      ...(!agent.archivedAt && agent.status === "closed" ? { paseoClosed: true } : {}),
      ...(agent.background === true ? { paseoBackground: true } : {}),
      ...(parentAgentId ? { parentAgentId } : {}),
      ...(isBackgroundSubagent ? { isSubagent: true } : {}),
      ...(silentStuck ? { silentStuck: true } : {}),
      ...(interruptedTurn ? { abortReason: interruptedTurn.abortReason, abortedAt: interruptedTurn.abortedAt, interruptedTool: true } : {}),
      // Without the charter header a Supervisor send opens with: the first
      // request is what was asked, and it feeds the session's goal.
      ...(stripCharterHeader(firstOwner?.item?.text).trim() ? { firstUserText: clampText(stripAgentInternalMarkup(redactSecrets(stripCharterHeader(firstOwner.item.text))), 400) } : {}),
      requiresAttention: Boolean(agent.requiresAttention), attentionReason: agent.attentionReason ?? null,
      ...(Object.keys(agentLabels).length ? { agentLabels } : {}),
      ...(agentLabels.theme ? { theme: agentLabels.theme } : {}),
      ...(paseoLabels.length ? { paseoLabels } : {}),
      ...(workspaceMeta?.projectName ? { paseoProjectName: workspaceMeta.projectName } : {}),
      ...(workspaceMeta?.projectRoot ? { paseoProjectRoot: workspaceMeta.projectRoot } : {}),
      ...(planArtifactPath ? { hasPlanArtifact: true, planArtifactPath } : {}),
      ...(pendingCard ? { pendingCard } : {}),
      ...(pendingPermission ? { pendingPermission } : {}),
      ...(pendingPermissions.length > 1 ? { pendingPermissions } : {}),
      lastSupervisorAt: supervisor?.timestamp ?? null, historyKnown,
      ...(historyError ? { historyError: clampText(redactSecrets(String(historyError)), 200) } : {}),
      conversation }
  };
}

// One source per supervisor: bounded memory and history work, with oldest
// attempted reads first so a slow chat cannot starve the rest of a migration.
export function createPaseoSource({ factory, now: clock = null } = {}) {
  const cache = new Map();
  // key -> { latestEventMs, fetchedAt }: the newest timeline event a
  // successful history read saw. Kept apart from the cache, which each fetch
  // resets, so a failed read never erases what is known about progress.
  const progress = new Map();
  let active;
  return function listPaseoThreads(config, options = {}) {
    // Retain ownership even if an outer caller times out during client close.
    if (active) return active;
    active = scan(config, options).finally(() => { active = null; });
    return active;
  };
  async function scan(config, options = {}) {
    if (!config.paseo?.enabled) return [];
    const pinnedThreadKeys = options?.pinnedThreadKeys instanceof Set ? options.pinnedThreadKeys : null;
    const isPinnedAgent = (a, id) => Boolean(a?.id && id && pinnedThreadKeys?.has(`paseo:${id}.${a.id}`));
    return withPaseo(config, async (client, signal, meta = {}) => {
      const directory = await client.hosts.list();
      const explicitIds = Array.isArray(config.paseo.serverIds) ? config.paseo.serverIds.filter(Boolean) : [];
      const autoHostsOn = !explicitIds.length && config.paseo.autoHosts !== false;
      const enabledHosts = (directory.hosts ?? []).filter((h) => h?.serverId && h.enabled);
      const autoIds = autoHostsOn
        ? enabledHosts.filter((h) => h.status === "online").map((h) => h.serverId)
        : [];
      const unknownHostIds = new Set(
        autoHostsOn
          ? enabledHosts.filter((h) => h.status !== "online").map((h) => h.serverId)
          : []
      );
      const ids = [...new Set([directory.self.serverId, ...explicitIds, ...autoIds])];
      const inventory = [];
      const hostErrors = new Map();
      for (const id of ids) {
        signal.throwIfAborted();
        // Only the local Paseo daemon (`directory.self.serverId`) is mandatory for
        // a scan; a transient peer-relay failure on a remote configured host must
        // preserve cached peer state (`unknownHostIds`) instead of aborting local discovery.
        const isRequiredHost = id === directory.self.serverId;
        try {
          const api = await hostApi(client, id, directory);
          let cursor;
          const seen = new Set();
          for (let page = 0; page < 20; page++) {
            signal.throwIfAborted();
            const result = await api.agents.list({ filter: { includeArchived: false, includeBackground: true },
              sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 100, ...(cursor ? { cursor } : {}) } });
            for (const { agent } of result.entries) inventory.push({ agent, id, api, key: `${config.paseo.url ?? "local"}:${id}:${agent.id}` });
            if (!result.pageInfo.hasMore) break;
            cursor = result.pageInfo.nextCursor;
            if (!cursor || seen.has(cursor) || page === 19) throw new Error("Paseo inventory incomplete; narrow configured hosts");
            seen.add(cursor);
          }
        } catch (err) {
          if (isRequiredHost || signal.aborted) throw err;
          unknownHostIds.add(id);
          hostErrors.set(id, clampText(redactSecrets(String(err?.message ?? err ?? "read failed")), 120));
          if ((directory.hosts ?? []).some((h) => h?.serverId === id && h.status === "online")) {
            meta.markPoolStale?.();
          }
        }
      }
      const live = new Set(inventory.map(r => r.key));
      const urlPrefix = `${config.paseo.url ?? "local"}:`;
      for (const key of cache.keys()) {
        if (live.has(key)) continue;
        const retainedUnknown = [...unknownHostIds].some((hid) => key.startsWith(`${urlPrefix}${hid}:`));
        if (!retainedUnknown) cache.delete(key);
      }
      const realStartedAt = meta.startedAt ?? Date.now();
      const scanStartedAt = typeof clock === "function" ? clock() : realStartedAt;
      const lookbackMs = Math.max(1, Number(config.lookbackHours ?? 168)) * 3600_000;
      const liveStallMs = config.limits?.liveServerStallMs ?? 2 * 3600_000;
      const runningRefreshMs = 3 * 60_000;
      const isRecentSleeping = (a, id) => Boolean(
        !a.archivedAt && a.status === "closed" && (
          isPinnedAgent(a, id)
          || (Date.parse(a.updatedAt ?? "") || 0) >= scanStartedAt - lookbackMs
        )
      );
      // A turn that is open and not waiting on a permission.
      const isBusy = (a) => Boolean(
        !a.archivedAt
        && !a.pendingPermissions?.length
        && (a.activeTurn || ["running", "initializing"].includes(a.status))
      );
      // Paseo's own record has not changed for the stall window.
      const isSilentRunning = (a) => Boolean(
        isBusy(a)
        && (Date.parse(a.updatedAt ?? "") || 0) > 0
        && scanStartedAt - (Date.parse(a.updatedAt ?? "") || 0) >= liveStallMs
      );
      // agent.updatedAt is liveness, not progress: Paseo refreshes it while a
      // turn is open even if one tool call has produced nothing for hours
      // (2026-11-25: a recursive glob ran 10 h 44 m that way). A recent,
      // successful history read whose newest event is older than the stall
      // window is evidence of no progress; no recent read is no evidence.
      const progressFreshMs = 15 * 60_000;
      const progressOf = (key) => {
        const known = progress.get(key);
        return known && scanStartedAt - known.fetchedAt <= progressFreshMs ? known : null;
      };
      // The evidence must cover the current turn: a read taken before the
      // turn started (or before the owner's latest message) says nothing
      // about it, and silence is counted from the newest of the last event,
      // the turn's start and that message.
      const turnProgressMs = (a, key) => {
        const known = progressOf(key);
        if (!known) return null;
        const startedMs = Math.max(Date.parse(a.activeTurn?.startedAt ?? "") || 0, Date.parse(a.lastUserMessageAt ?? "") || 0);
        if (startedMs > known.fetchedAt) return null;
        return Math.max(known.latestEventMs, startedMs);
      };
      const isBusyWithoutProgress = (a, key) => {
        const latest = isBusy(a) ? turnProgressMs(a, key) : null;
        return latest !== null && scanStartedAt - latest >= liveStallMs;
      };
      const isRunningNeedsErrorProbe = (a, key) => Boolean(
        !a.archivedAt
        && (a.activeTurn || a.status === "running")
        && cache.get(key)?.stamp !== a.updatedAt
        && scanStartedAt - (cache.get(key)?.attempted ?? 0) >= runningRefreshMs
      );
      const recentSleepWindowMs = 48 * 3600_000;
      const isDeprioritizedClosed = (a, id) => Boolean(
        a.status === "closed"
        && !a.requiresAttention
        && !isPinnedAgent(a, id)
        && (scanStartedAt - (Date.parse(a.updatedAt ?? "") || 0)) > recentSleepWindowMs
      );
      const isPermanentTimelineResumeError = (err) => {
        const msg = `${err?.name ?? ""} ${err?.message ?? ""} ${err?.cause?.name ?? ""} ${err?.cause?.message ?? ""}`;
        return /failed to resume .*thread|codexappserverrpcerror|no rollout found|thread .*not found|session .*not found/i.test(msg)
          || Number(err?.code) === -32600
          || Number(err?.cause?.code) === -32600;
      };
      const isHistoryFailureCoolingDown = (a, key) => {
        const prev = cache.get(key);
        return Boolean(
          prev
          && prev.failedStamp === a.updatedAt
          && scanStartedAt < (prev.nextRetryAt ?? 0)
        );
      };
      const hasPendingLiveAsk = (a) => Boolean(
        a?.pendingPermissions?.length > 0
        || (Array.isArray(a?.persistence?.metadata?.asyncQuestions)
            && a.persistence.metadata.asyncQuestions.some((q) => q && typeof q === "object" && q.resolution == null))
      );
      const candidates = inventory.filter(({ agent: a, id, key }) => !a.archivedAt
        // Every dormant/closed chat is eventually hydrated. Active turns keep
        // Paseo's existing refresh cadence so a new turn is not re-read twice
        // in adjacent scans and cannot race its own timeline update.
        && (["idle", "error"].includes(a.status)
          || a.status === "closed"
          || isRecentSleeping(a, id)
          || isSilentRunning(a)
          || isRunningNeedsErrorProbe(a, key)
          || hasPendingLiveAsk(a))
        && cache.get(key)?.stamp !== a.updatedAt
        && !isHistoryFailureCoolingDown(a, key)).sort((a, b) =>
          (Number(hasPendingLiveAsk(b.agent)) - Number(hasPendingLiveAsk(a.agent)))
          || (Number(isPinnedAgent(b.agent, b.id)) - Number(isPinnedAgent(a.agent, a.id)))
          || (Number(isBusy(b.agent)) - Number(isBusy(a.agent)))
          || (Number(Boolean(b.agent.requiresAttention)) - Number(Boolean(a.agent.requiresAttention)))
          || (Number(isDeprioritizedClosed(a.agent, a.id)) - Number(isDeprioritizedClosed(b.agent, b.id)))
          || ((cache.get(a.key)?.attempted ?? 0) - (cache.get(b.key)?.attempted ?? 0))
          || ((Date.parse(b.agent.updatedAt ?? "") || 0) - (Date.parse(a.agent.updatedAt ?? "") || 0)));
      const totalTimeoutMs = meta.timeoutMs ?? config.paseo.timeoutMs ?? 60000;
      const perHistoryMs = config.paseo.historyTimeoutMs ?? 3000;
      const historyDeadline = realStartedAt + Math.max(0, totalTimeoutMs - Math.min(3500, Math.floor(totalTimeoutMs * 0.2)));
      const budget = Math.min(80, Math.max(1, config.paseo.historyPerScan ?? 48));
      for (let offset = 0; offset < Math.min(budget, candidates.length); offset += 4) {
        signal.throwIfAborted();
        if (offset > 0 && Date.now() >= historyDeadline) break;
        const batchTimeoutMs = offset > 0
          ? Math.max(10, Math.min(perHistoryMs, historyDeadline - Date.now()))
          : Math.min(perHistoryMs, Math.max(20, historyDeadline - Date.now()));
        await Promise.all(candidates.slice(offset, Math.min(offset + 4, budget)).map(async row => {
          const { api, agent: a, key } = row;
          const prevCache = cache.get(key);
          cache.set(key, { ...(prevCache ?? {}), attempted: scanStartedAt });
          try {
            // A single slow imported history must not discard the entire fleet.
            let historyTimer;
            const history = await Promise.race([
              api.agents.ref(a.id).timeline.refetch({ direction: "tail", limit: 80 }),
              new Promise((_, reject) => { historyTimer = setTimeout(() => reject(new Error("History timed out")), batchTimeoutMs); })
            ]).finally(() => clearTimeout(historyTimer));
            signal.throwIfAborted();
            if (history?.error) {
              const errMsg = typeof history.error === "string"
                ? history.error
                : (history.error?.message ?? "Paseo timeline unavailable");
              const err = new Error(errMsg || "Paseo timeline unavailable");
              if (history.error && typeof history.error === "object" && "code" in history.error) err.code = history.error.code;
              throw err;
            }
            if (!Array.isArray(history?.entries)) throw new Error("Paseo timeline unavailable");
            row.agent = history.agent ?? a;
            let lastUserIdx = -1;
            for (let i = history.entries.length - 1; i >= 0; i--) {
              if (history.entries[i]?.item?.type === "user_message") { lastUserIdx = i; break; }
            }
            let planArtifactPath = null;
            let lastToolName = null;
            for (let i = Math.max(0, lastUserIdx + 1); i < history.entries.length; i++) {
              const it = history.entries[i]?.item;
              if (it && ["tool_call", "tool_use", "tool_result"].includes(it.type)) {
                lastToolName = it.name ?? it.tool ?? it.detail?.name ?? it.detail?.tool ?? it.type;
              }
              if (it?.type === "tool_call" && ["write_file", "edit_file"].includes(it.name)) {
                const targetPath = String(it.detail?.input?.Path ?? it.detail?.input?.path ?? "");
                if (/\/brain\/[^/]+\/[^/]+\.md$/i.test(targetPath) && !/\/scratch\//i.test(targetPath)) {
                  planArtifactPath = targetPath;
                }
              }
            }
            // Detect mid-tool interruptions BEFORE filtering tool events out of
            // the bounded message cache so rejected/cancelled tool turns are
            // preserved across cached scans.
            const interruptedTurn = detectInterruptedTurn(row.agent, history.entries);
            // Cache bounded messages and provider errors, never tool output or
            // images. Dropping error items hides failures from the next scan.
            const entries = history.entries.filter(e => ["user_message", "assistant_message", "error"].includes(e.item?.type))
              .slice(-24)
              .map(e => ({ timestamp: e.timestamp, item: e.item.type === "error"
                ? { type: "error", message: redactSecrets(e.item.message ?? "").slice(0, 8000) }
                : { type: e.item.type, text: redactSecrets(e.item.text ?? "").slice(-8000) } }));
            // Silence is measured across every fetched event (tool calls
            // included), not just the bounded message excerpts above.
            const latestEventMs = Math.max(0, ...history.entries.map(e => Date.parse(e?.timestamp ?? "") || 0));
            cache.set(key, { attempted: Date.now(), stamp: row.agent.updatedAt, entries, planArtifactPath, lastToolName, latestEventMs, interruptedTurn });
            if (latestEventMs > 0) progress.set(key, { latestEventMs, fetchedAt: Date.now() });
          } catch (err) {
            if (signal.aborted) return;
            // Back off repeated timeline failures for the same agent stamp so
            // unresumable migrated threads (e.g. Codex -32600) do not hammer
            // the Paseo daemon every scan; a newer updatedAt retries immediately.
            const sameStamp = prevCache?.failedStamp === a.updatedAt;
            const failCount = sameStamp ? (prevCache?.failCount ?? 0) + 1 : 1;
            const permanent = isPermanentTimelineResumeError(err);
            const backoffMs = permanent
              ? 6 * 3600_000
              : Math.min(30 * 60_000, 60_000 * (2 ** Math.min(5, failCount - 1)));
            cache.set(key, {
              ...(prevCache ?? {}),
              attempted: scanStartedAt,
              failedStamp: a.updatedAt,
              failCount,
              nextRetryAt: scanStartedAt + backoffMs,
              lastError: String(err?.message ?? err ?? "History fetch failed").slice(0, 200)
            });
          }
        }));
      }
      signal.throwIfAborted();
      const selfIsLocal = isLocalPaseoUrl(config.paseo?.url);
      const localIndex = selfIsLocal || config.paseo?.homeDir ? readLocalPaseoWorkspaceIndex(config) : null;
      const out = inventory.map(({ agent: a, id, key }) => {
        const history = cache.get(key);
        const sleepingActive = isRecentSleeping(a, id);
        const histEntries = history?.stamp === a.updatedAt ? (history?.entries ?? []) : [];
        const latestTimelineMs = Math.max(
          Date.parse(a.updatedAt ?? "") || 0,
          ...histEntries.map((e) => Date.parse(e?.timestamp ?? "") || 0),
          history?.stamp === a.updatedAt ? (history?.latestEventMs ?? 0) : 0
        );
        const silentStuck = (isSilentRunning(a) && scanStartedAt - latestTimelineMs >= liveStallMs) || isBusyWithoutProgress(a, key);
        const lastProgressMs = (isBusy(a) ? turnProgressMs(a, key) : progressOf(key)?.latestEventMs) ?? 0;
        const known = ["running", "initializing"].includes(a.status)
          || (a.status === "closed" && !sleepingActive)
          || (history?.stamp === a.updatedAt)
          || Boolean(extractPaseoPendingCard(a))
          || Boolean(a.pendingPermissions?.length);
        let workspaceMeta = null;
        if (localIndex && id === directory.self?.serverId && a.workspaceId) {
          const wsObj = localIndex.workspacesById.get(String(a.workspaceId));
          const prjObj = wsObj?.projectId ? localIndex.projectsById.get(String(wsObj.projectId)) : null;
          const remoteMatch = /^remote:github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(String(prjObj?.projectKey ?? ""));
          workspaceMeta = {
            labels: Array.isArray(wsObj?.labels) ? wsObj.labels : [],
            projectName: prjObj?.customName || prjObj?.displayName || null,
            projectRoot: prjObj?.rootPath || wsObj?.mainRepoRoot || null,
            repo: remoteMatch?.[1] ?? null,
            branch: wsObj?.branch ?? null
          };
        }
        const row = paseoThread(a, id, known ? history?.entries ?? [] : [], known, {
          planArtifactPath: known ? history?.planArtifactPath ?? null : null,
          workspaceMeta,
          sleepingActive,
          silentStuck,
          lastProgressAt: lastProgressMs > 0 ? new Date(lastProgressMs).toISOString() : null,
          historyError: !known && history?.failedStamp === a.updatedAt ? history.lastError ?? null : null,
          interruptedTurn: known ? history?.interruptedTurn ?? null : null
          ,lastToolName: known ? history?.lastToolName ?? null : null
        });
        row.meta.isLocalHost = Boolean(selfIsLocal && id === directory.self?.serverId);
        return row;
      });
      if (unknownHostIds.size > 0) {
        Object.defineProperty(out, "unknownThreadPrefixes", {
          value: [...unknownHostIds].map((hid) => `paseo:${hid}.`),
          enumerable: false
        });
        // Which hosts, as Paseo names them, for the freshness banner.
        Object.defineProperty(out, "offlineHosts", {
          value: [...unknownHostIds].map((hid) => {
            const host = (directory.hosts ?? []).find((h) => h?.serverId === hid) ?? null;
            const label = host?.label ?? host?.name ?? host?.displayName ?? null;
            return { serverId: hid, label: typeof label === "string" && label.trim() ? label.trim().slice(0, 60) : null, status: typeof host?.status === "string" ? host.status : null, error: hostErrors.get(hid) ?? null };
          }),
          enumerable: false
        });
      }
      // The other hosts this scan did read (the local daemon is the Paseo
      // source itself), so each keeps its own last good check.
      Object.defineProperty(out, "readHosts", {
        value: ids.filter((hid) => hid !== directory.self?.serverId && !unknownHostIds.has(hid)).map((hid) => {
          const host = (directory.hosts ?? []).find((h) => h?.serverId === hid) ?? null;
          const label = host?.label ?? host?.name ?? host?.displayName ?? null;
          return { serverId: hid, label: typeof label === "string" && label.trim() ? label.trim().slice(0, 60) : null };
        }),
        enumerable: false
      });
      return out;
    }, factory, { pool: !factory, retryOnStaleSocket: true });
  };
}

export async function archivePaseoAgent(config, serverId, agentId, factory) {
  if (!config?.paseo?.enabled || !serverId || !agentId) return { ok: false, detail: "Paseo not configured." };
  return withPaseo(config, async (client) => {
    const api = await hostApi(client, serverId);
    const ref = api.agents.ref(agentId);
    if (typeof ref?.archive !== "function") {
      return { ok: false, detail: "Paseo host does not support agent archive." };
    }
    await ref.archive();
    return { ok: true, detail: "Archived in Paseo." };
  }, factory);
}

export async function unarchivePaseoAgent(config, serverId, agentId, factory) {
  if (!config?.paseo?.enabled || !serverId || !agentId) return { ok: false, detail: "Paseo not configured." };
  return withPaseo(config, async (client) => {
    const api = await hostApi(client, serverId);
    const ref = api.agents.ref(agentId);
    if (typeof ref?.reload !== "function") {
      return { ok: false, detail: "Paseo host does not support restoring archived chats." };
    }
    const res = await ref.reload();
    if (res?.agent?.archivedAt) {
      return { ok: false, detail: "Paseo kept the coding chat archived." };
    }
    return { ok: true, detail: "Restored coding chat in Paseo." };
  }, factory);
}
