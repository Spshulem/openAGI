import fs from "node:fs";
import path from "node:path";
import { McpStdioClient } from "./mcp-client.js";
import { McpHttpClient } from "./mcp-http-client.js";
import { McpOAuthClient } from "./mcp-oauth.js";
import { ensureDir, readJsonFile, writeJsonAtomic } from "./file-utils.js";
import { resolveDataDir } from "./data-dir.js";
import { assertSafePublicUrl } from "./url-guard.js";
import { safeJoinOrNull, LABEL_SEGMENT } from "./path-guard.js";
import { DEFAULT_MCP_SERVER_IDS, MCP_CATALOG, migrateCatalogRegistration } from "./mcp-catalog.js";
import { isMobileProfile } from "./mobile-profile.js";
import { boundedError, unavailableCallMessage } from "./mcp-diagnosis.js";

// Whitelist of executables permitted as the `command` for stdio MCP servers.
// Anything not in this set is rejected at registerServer().
//
// SEC-5 — what this DOES NOT do. This list constrains the executable and
// nothing else. Every runner on it can be told to execute a string, so an
// executable allowlist alone never closed the "register a shell payload" path:
//
//   {"command":"node",  "args":["-e","<any JS>"]}
//   {"command":"python","args":["-c","<any Python>"]}
//   {"command":"npx",   "args":["-c","<any shell>"]}
//   {"command":"docker","args":["run","-v","/:/host","alpine","sh","-c","…"]}
//
// assertSafeStdioSpec() below removes those argv shapes. Be clear about what
// that buys: it is a DENYLIST over a Turing-complete CLI surface, so it
// reduces the reachable RCE, it does not eliminate it —
//   • `npx <pkg>` and `uvx <pkg>` exist to download and run third-party code;
//   • `node ./whatever.js` runs whatever that file contains;
//   • a runner can grow a new eval-shaped flag we don't model.
// The control that actually bounds MCP registration is the human approval
// gate, which BOTH register paths now go through (the register_mcp_server tool
// and POST /mcp/register). Treat the checks here as defense in depth behind
// that gate, never as the gate itself.
const ALLOWED_STDIO_COMMANDS = new Set([
  "npx", "node", "bun", "bunx", "deno",
  "python", "python3", "uv", "uvx",
  "docker"
]);

// Per-runner flags that mean "the next thing is source code, run it".
// Per-runner rather than one flat set because the same letter means different
// things: `-p` is --print for node but --package for npx, and `-c` is
// "run this code" for python but a config path for plenty of MCP servers.
const EVAL_FLAGS_BY_RUNNER = {
  node: ["-e", "--eval", "-p", "--print"],
  bun: ["-e", "--eval", "-p", "--print"],
  deno: ["-e", "--eval"],
  python: ["-c"],
  python3: ["-c"],
  npx: ["-c", "--call"],
  bunx: ["-c", "--call"],
  uv: ["-c", "--command"],
  uvx: ["-c", "--command"],
  // Not registrable as `command`, but reachable as a NESTED command —
  // `docker run … alpine sh -c '…'`, `uv run … bash -c '…'`.
  sh: ["-c"], bash: ["-c"], zsh: ["-c"], dash: ["-c"], ksh: ["-c"],
  perl: ["-e", "-E"], ruby: ["-e"], php: ["-r"],
  docker: []
};
const DEFAULT_EVAL_FLAGS = ["-e", "--eval", "-c", "--command", "-p", "--print"];

// Flags that consume the NEXT token as their value. Without these the option
// scan stops at that value (it isn't a flag) and everything after it is
// invisible — `npx -p evil-pkg -c '<shell>'` walked straight through the first
// version of this guard.
const VALUE_FLAGS_BY_RUNNER = {
  node: ["-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file", "--conditions", "-C"],
  bun: ["-r", "--require", "--preload", "--config", "--env-file"],
  deno: ["--config", "--import-map", "--lock", "--cert", "--v8-flags"],
  python: ["-W", "-X"],
  python3: ["-W", "-X"],
  npx: ["-p", "--package", "--registry", "--cache", "--userconfig", "--shell", "--node-options"],
  bunx: ["-p", "--package", "--registry"],
  uv: ["--with", "--python", "--from", "--index", "--project", "--directory"],
  uvx: ["--with", "--python", "--from", "--index"],
  sh: ["-o"], bash: ["-o"], zsh: ["-o"], dash: ["-o"], ksh: ["-o"],
  perl: ["-I"], ruby: ["-I", "-r"], php: ["-d"],
  docker: []
};

// Flags after which the rest of argv belongs to the spawned program, not the
// interpreter — `python -m pkg -c cfg.yaml` passes -c to pkg, not to python.
const TERMINATOR_FLAGS_BY_RUNNER = {
  python: ["-m"],
  python3: ["-m"],
  node: [],
  bun: []
};

// Tokens that name an interpreter. When one shows up mid-argv it starts a new
// option region — that is how `uv run --with x python -c '…'` and
// `docker run --rm img sh -c '…'` get caught.
const INTERPRETER_LEAVES = new Set(Object.keys(EVAL_FLAGS_BY_RUNNER));

// docker flags that hand the container the host. Volumes/devices/capabilities
// are dangerous with any value; the namespace flags only when set to `host`.
const DOCKER_ALWAYS_DENY = new Set([
  "-v", "--volume", "--mount", "--privileged", "--device", "--cap-add", "--security-opt"
]);
const DOCKER_HOST_NS_FLAGS = new Set([
  "--network", "--net", "--pid", "--ipc", "--uts", "--userns", "--cgroupns"
]);

function commandLeaf(value) {
  return String(value ?? "").trim().split("/").pop();
}

// Mobile profile: a phone cannot spawn the server process at all.
function assertStdioAvailableHere() {
  if (isMobileProfile()) {
    throw new Error("stdio MCP servers are not available on phone: OpenAGI cannot start other programs there. Use an http MCP server instead.");
  }
}

/// Reject argv shapes that turn an allowed runner into "execute this string",
/// and docker shapes that escape the container. Throws on the first problem.
/// Exported so the HTTP register path can fail fast BEFORE asking a human to
/// approve a spec the registry would refuse anyway.
export function assertSafeStdioSpec({ command, args } = {}) {
  assertStdioAvailableHere();
  const argv = args ?? [];
  if (!Array.isArray(argv)) throw new Error("stdio MCP `args` must be an array of strings.");
  for (const a of argv) {
    if (typeof a !== "string") throw new Error("stdio MCP `args` must all be strings.");
    if (a.includes("\0")) throw new Error("stdio MCP `args` must not contain a NUL byte.");
  }
  const leaf = commandLeaf(command);
  if (leaf === "docker") assertSafeDockerArgs(argv);
  scanOptionRegion(leaf, argv, 0);
  for (let i = 0; i < argv.length; i += 1) {
    const nested = commandLeaf(argv[i]);
    if (INTERPRETER_LEAVES.has(nested)) scanOptionRegion(nested, argv, i + 1);
  }
}

/// Walk one interpreter's own option region: the flags before the first
/// non-flag token (its script / module / package / subcommand). Anything after
/// that belongs to the spawned program, not the interpreter, which is why
/// `node server.js -c config.json` is fine and `node -c …` would not be.
function scanOptionRegion(leaf, argv, start) {
  const denied = EVAL_FLAGS_BY_RUNNER[leaf] ?? DEFAULT_EVAL_FLAGS;
  const valueFlags = VALUE_FLAGS_BY_RUNNER[leaf] ?? [];
  const terminators = TERMINATOR_FLAGS_BY_RUNNER[leaf] ?? [];
  const shortLetters = new Set(denied.filter((f) => /^-[A-Za-z]$/.test(f)).map((f) => f[1]));
  for (let i = start; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") return;
    if (!token.startsWith("-")) {
      // deno's eval/repl are subcommands, not flags.
      if (leaf === "deno" && (token === "eval" || token === "repl")) {
        throw new Error(`stdio MCP argument "${token}" is not permitted: 'deno ${token}' executes arbitrary code.`);
      }
      return;
    }
    const name = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    const reject = (why) => { throw new Error(`stdio MCP argument "${token}" is not permitted: ${why}`); };
    if (denied.includes(name)) reject(`it makes '${leaf}' evaluate code passed on the command line.`);
    if (isShortFlagFor(token, name, shortLetters)) reject(`it carries an eval flag for '${leaf}'.`);
    if (terminators.includes(name)) return;               // rest belongs to the child
    if (valueFlags.includes(name) && !token.includes("=")) i += 1;  // skip its value
  }
}

/// Does this token carry one of `letters` as a short flag? Covers the three
/// spellings a short flag actually takes: exact (`-c`), clustered (`-uc`), and
/// value-attached (`-cprint(1)`, `-e1+1`). Exact and clustered are checked
/// against the whole letter run so `-uc <code>` is caught; attached values are
/// only checked at the first position, because a later character inside an
/// attached value (`-r./lib/preload.js`) is data, not a flag.
function isShortFlagFor(token, name, letters) {
  if (letters.size === 0 || !/^-[A-Za-z]/.test(token)) return false;
  if (/^-[A-Za-z]+$/.test(name)) return [...name.slice(1)].some((ch) => letters.has(ch));
  return letters.has(token[1]);
}

/// docker's own options can appear anywhere before the image and many take a
/// separate value token, so there is no reliable "option region" to stop at —
/// scan the whole argv. Cost: a server invoked as `docker run img app -v`
/// (its own verbose flag) is refused. That is the trade we take.
function assertSafeDockerArgs(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const name = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    // docker's pflag parser also accepts a short flag with its value attached:
    // `-v/:/host` is `-v /:/host`.
    if (/^-[A-Za-z]/.test(token) && !token.startsWith("--") && DOCKER_ALWAYS_DENY.has(token.slice(0, 2))) {
      throw new Error(`docker argument "${token}" is not permitted: it exposes the host filesystem, devices, or capabilities to the container.`);
    }
    if (DOCKER_ALWAYS_DENY.has(name)) {
      throw new Error(`docker argument "${token}" is not permitted: it exposes the host filesystem, devices, or capabilities to the container.`);
    }
    if (DOCKER_HOST_NS_FLAGS.has(name)) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[i + 1];
      if (String(value ?? "").toLowerCase() === "host") {
        throw new Error(`docker argument "${token} ${value}" is not permitted: it shares a host namespace with the container.`);
      }
    }
  }
}

// MCP tools are exposed to the model as `mcp_<server>_<tool>`, and that name
// must match OpenAI's tool-name rule ^[a-zA-Z0-9_-]+$. BOTH segments can carry
// spaces/punctuation (e.g. a server literally named "BB Staging"), so sanitize
// each — otherwise the whole tools[] array is rejected and every tool-bearing
// call (autopilot, chat, sweeps) fails. The handler dispatches via stored
// server/tool refs, not by parsing this name, so sanitizing is lossless.
const mcpSeg = (s) => String(s).replace(/[^a-zA-Z0-9_]/g, "_");
const mcpToolName = (server, tool) => `mcp_${mcpSeg(server)}_${mcpSeg(tool)}`;
const mcpToolPrefix = (server) => `mcp_${mcpSeg(server)}_`;

function normalizeBlockedTools(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((t) => String(t ?? "").trim()).filter(Boolean))];
}

function isToolBlocked(server, rawToolName, serverName = server?.name) {
  const blocked = server?.blockedTools;
  if (!Array.isArray(blocked) || blocked.length === 0) return false;
  const raw = String(rawToolName ?? "").trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();
  const prefix = serverName ? mcpToolPrefix(serverName).toLowerCase() : "";
  const bare = prefix && lower.startsWith(prefix) ? lower.slice(prefix.length) : lower;
  const bareSeg = mcpSeg(bare).toLowerCase();
  return blocked.some((entry) => {
    const b = String(entry ?? "").trim().toLowerCase();
    if (!b) return false;
    return b === lower || b === bare || mcpSeg(b).toLowerCase() === bareSeg;
  });
}

export class McpRegistry {
  constructor(options = {}) {
    this.servers = new Map();
    this.clients = new Map();
    this.logDir = options.logDir;
    this.dataDir = options.dataDir ?? (options.logDir ? path.dirname(path.dirname(options.logDir)) : resolveDataDir());
    this.toolRegistry = options.toolRegistry ?? null;
    // Set by hosted-interface so OAuth-required surfaces in the dashboard SSE.
    this.onOauthRequired = options.onOauthRequired ?? null;
    this.connecting = new Map(); // name → Promise (in-flight connect)
    this.connectionEpochs = new Map(); // name → invalidation generation
    // Allowlist of env-var names the user has opted into via .openagi/.env.
    // Only these can flow into ${VAR} substitutions; references to anything
    // else (AWS_*, GITHUB_TOKEN, etc.) throw at registerServer().
    this.permittedEnvKeys = options.permittedEnvKeys instanceof Set
      ? options.permittedEnvKeys
      : new Set(loadDotenvKeys(this.dataDir));
    // When set, registerServer() persists the current set of registrations
    // back to this path so they survive a daemon restart. loadConfigFile()
    // skips writing (the file is the source of truth, not the destination).
    this.configPath = options.configPath ?? null;
    this._suppressPersist = false;
    // Which runtime this registry belongs to (standalone, main, or a node
    // paired to a main). hosted-interface supplies it; diagnostics use it to
    // say where a connection lives. Never contains credentials.
    this._hostContext = typeof options.hostContext === "function" ? options.hostContext : null;
  }

  setHostContext(fn) {
    this._hostContext = typeof fn === "function" ? fn : null;
  }

  hostContext() {
    try {
      const value = this._hostContext?.();
      if (value && typeof value === "object" && typeof value.role === "string") return value;
    } catch { /* fall through */ }
    return { role: "standalone" };
  }

  /// The registered name a caller meant. Exact wins; otherwise one unique
  /// case-insensitive or sanitized match ("Rize" → "rize",
  /// "buildbetter_staging" → "buildbetter staging"). Ambiguous → null.
  resolveServerName(input) {
    const raw = typeof input === "string" ? input.trim() : "";
    if (!raw) return null;
    if (this.servers.has(raw)) return raw;
    const lower = raw.toLowerCase();
    const seg = mcpSeg(raw).toLowerCase();
    const matches = [...this.servers.keys()].filter((name) => (
      name.toLowerCase() === lower || mcpSeg(name).toLowerCase() === seg
    ));
    return matches.length === 1 ? matches[0] : null;
  }

  /// The server's own tool name for what the caller passed: the raw name, or
  /// the registered function name (mcp_<server>_<tool>) the model sees.
  resolveToolName(serverName, input) {
    const raw = typeof input === "string" ? input.trim() : "";
    const tools = (this.clients.get(serverName)?.tools ?? []).map((tool) => tool?.name).filter(Boolean);
    if (!raw || tools.includes(raw)) return raw;
    const lower = raw.toLowerCase();
    const prefix = mcpToolPrefix(serverName).toLowerCase();
    const bare = lower.startsWith(prefix) ? lower.slice(prefix.length) : lower;
    const matches = tools.filter((name) => name.toLowerCase() === bare || mcpSeg(name).toLowerCase() === mcpSeg(bare).toLowerCase());
    return matches.length === 1 ? matches[0] : raw;
  }

  /// Read-only state of one server on this runtime, for diagnostics. Names,
  /// states, endpoint host and the dashboard's error text only.
  describeServer(input) {
    const name = this.resolveServerName(input);
    if (!name) return { name: typeof input === "string" ? input.trim() : null, registered: false };
    const server = this.servers.get(name);
    const client = this.clients.get(name);
    const rawTools = client?.tools ?? server.tools ?? [];
    const tools = rawTools.filter((tool) => !isToolBlocked(server, tool?.name ?? tool, name));
    let endpointHost = null;
    try { endpointHost = server.url ? new URL(server.url).host : null; } catch { endpointHost = null; }
    return {
      name,
      registered: true,
      enabled: server.enabled !== false,
      transport: server.transport,
      auth: server.auth,
      endpointHost,
      connected: Boolean(client?.connected),
      connecting: this.isConnecting(name),
      authenticated: server.auth === "oauth" ? this.hasOAuthToken(name) : null,
      toolCount: tools.length,
      toolNames: tools.map((tool) => tool?.name ?? tool).filter((value) => typeof value === "string"),
      lastError: boundedError(client?.lastError)
    };
  }

  /// Allow runtime to whitelist a new env-var name (e.g. when a wizard
  /// step adds STRIPE_MCP_API_KEY to .env mid-session, and a follow-up
  /// registerServer call needs to expand `${STRIPE_MCP_API_KEY}` against it).
  allowEnvKey(name) {
    if (!name) return;
    this.permittedEnvKeys.add(String(name));
  }

  bindToolRegistry(toolRegistry) {
    this.toolRegistry = toolRegistry;
  }

  registerServer(server) {
    if (!server?.name) throw new Error("MCP server requires a name.");
    let transport = server.transport;
    if (!transport) {
      if (server.url) transport = "http";
      else if (server.command) transport = "stdio";
      else transport = "config";
    }

    // stdio command allowlist — must be a known runner.
    if (transport === "stdio") {
      assertStdioAvailableHere();
      const cmd = server.command;
      if (!cmd) throw new Error("stdio MCP server requires a `command`.");
      const cmdLeaf = commandLeaf(cmd);
      if (!ALLOWED_STDIO_COMMANDS.has(cmdLeaf)) {
        throw new Error(
          `stdio command "${cmd}" is not in the allowlist. ` +
          `Permitted: ${[...ALLOWED_STDIO_COMMANDS].join(", ")}.`
        );
      }
      // …and the argv, which the allowlist above says nothing about.
      assertSafeStdioSpec({ command: cmd, args: server.args });
    }

    // http URL must be http(s) and not a loopback / link-local / RFC1918 host.
    if (transport === "http") {
      if (!server.url) throw new Error("http MCP server requires a `url`.");
      assertSafeMcpUrl(server.url);
    }

    const allowed = this.permittedEnvKeys;
    const normalized = {
      name: server.name,
      transport,
      // stdio-specific
      command: server.command ?? null,
      // Args go through ${VAR} expansion too — mcp-remote in particular
      // takes "--header statsig-api-key=${STATSIG_API_KEY}" as a CLI arg,
      // not env, so the substitution has to happen here. _persist still
      // writes the un-expanded original so secrets stay in .env.
      args: (server.args ?? []).map((a) => expandValue(a, allowed)),
      env: expandEnv(server.env ?? {}, allowed),
      cwd: server.cwd ?? null,
      // http-specific
      url: server.url ?? null,
      auth: server.auth ?? (server.apiKey ? "bearer" : (server.url ? "oauth" : "none")),
      apiKey: expandValue(server.apiKey ?? null, allowed),
      headers: expandEnv(server.headers ?? {}, allowed),
      scope: server.scope,
      // OAuth pre-registered client (for servers without dynamic registration)
      clientId: expandValue(server.clientId ?? null, allowed),
      clientSecret: expandValue(server.clientSecret ?? null, allowed),
      resourceUrl: server.resourceUrl ?? null,
      // shared
      trustLevel: server.trustLevel ?? "untrusted",
      tools: server.tools ?? [],
      blockedTools: normalizeBlockedTools(server.blockedTools),
      enabled: server.enabled ?? true
    };
    this.servers.set(normalized.name, normalized);
    if (!this._suppressPersist) this._persist(server);
    return normalized;
  }

  /// Save the un-expanded server specs to configPath (if set). We keep the
  /// `${VAR}` indirection so secrets stay in .env, not duplicated into the
  /// JSON. Called automatically from registerServer; no-op if the registry
  /// wasn't constructed with a configPath. Throws on either of:
  ///   - apiKey passed as a literal value (must be `${VAR}` to persist)
  ///   - filesystem write failure
  /// so callers that registered through an HTTP endpoint see a real error
  /// instead of "200 OK but quietly lost on next boot".
  _persist(originalSpec) {
    if (!this.configPath) return;
    // Refuse to write raw bearer tokens to disk. Callers that need a
    // bearer should add the env var via .env + allowEnvKey() and pass
    // the apiKey as `${VAR}`. This catches /mcp/register callers that
    // would otherwise leak an sk_live_… into mcp.json.
    if (originalSpec?.apiKey != null && !looksLikeEnvPlaceholder(originalSpec.apiKey)) {
      throw new Error(
        `MCP server '${originalSpec.name}': refusing to persist a literal apiKey. ` +
        `Pass apiKey: '\${VAR_NAME}' and put the value in .env so it isn't duplicated to mcp.json.`
      );
    }
    const existing = readJsonFile(this.configPath, null) ?? {};
    const servers = existing.servers ?? existing.mcpServers ?? {};
    // Round-trip what the caller passed (with `${VAR}` placeholders intact)
    // so we never write the expanded secret back to disk.
    const spec = {
      ...(originalSpec ?? {}),
      // Drop fields that aren't valid in the file schema.
      name: undefined
    };
    if (Array.isArray(spec.blockedTools)) {
      const cleanedBlocked = normalizeBlockedTools(spec.blockedTools);
      if (cleanedBlocked.length > 0) spec.blockedTools = cleanedBlocked;
      else delete spec.blockedTools;
    }
    for (const k of Object.keys(spec)) {
      if (spec[k] === undefined) delete spec[k];
    }
    servers[originalSpec.name] = spec;
    const out = existing.mcpServers ? { ...existing, mcpServers: servers } : { ...existing, servers };
    writeJsonAtomic(this.configPath, out);
  }

  loadConfigFile(filePath) {
    if (!filePath) return [];
    const config = readJsonFile(filePath, null);
    if (!config) return [];
    const registered = [];
    const servers = config.servers ?? config.mcpServers ?? {};
    let migrated = false;
    this._suppressPersist = true;
    this.rejectedFromConfig = [];
    try {
    for (const [name, originalSpec] of Object.entries(servers)) {
      // Skip comment-only entries (keys like "_comment", "//", "//2").
      if (name.startsWith("_") || name === "//" || /^\/\/\d*$/.test(name)) continue;
      if (typeof originalSpec !== "object" || originalSpec === null) continue;
      const spec = migrateCatalogRegistration(name, originalSpec);
      if (spec !== originalSpec) {
        servers[name] = spec;
        migrated = true;
      }
      // SEC-5 widened what registerServer refuses (argv, not just the
      // executable). This loop runs at boot, so one bad entry must disable
      // that ONE server — not stop the daemon from starting. Recorded and
      // logged so it isn't a silent disappearance.
      try {
      registered.push(
        this.registerServer({
          name,
          // stdio
          command: spec.command,
          args: spec.args ?? [],
          env: spec.env ?? {},
          cwd: spec.cwd,
          // http
          url: spec.url,
          auth: spec.auth,
          apiKey: spec.apiKey,
          headers: spec.headers ?? {},
          scope: spec.scope,
          // OAuth pre-registered client (for non-DCR auth servers)
          clientId: spec.clientId,
          clientSecret: spec.clientSecret,
          resourceUrl: spec.resourceUrl,
          // shared
          trustLevel: spec.trustLevel ?? "trusted",
          blockedTools: spec.blockedTools,
          enabled: spec.enabled ?? true,
          transport: spec.transport
        })
      );
      } catch (error) {
        this.rejectedFromConfig.push({ name, error: error.message });
        try {
          process.stderr.write(`[openagi] MCP server '${name}' in mcp.json was NOT registered: ${error.message}\n`);
        } catch { /* ignore */ }
      }
    }
    } finally {
      this._suppressPersist = false;
    }
    if (migrated) {
      try {
        writeJsonAtomic(filePath, config);
      } catch (error) {
        // The repaired endpoint is already active in memory. A read-only
        // config should not take the whole daemon down; make the persistence
        // failure visible and retry the exact migration next launch.
        try { process.stderr.write(`[openagi] MCP catalog endpoint migration could not update ${filePath}: ${error.message}\n`); } catch { /* ignore */ }
      }
    }
    return registered;
  }

  listServers() {
    return [...this.servers.values()].map((server) => {
      const client = this.clients.get(server.name);
      const rawTools = client?.tools ?? server.tools ?? [];
      const visibleTools = rawTools
        .map((tool) => tool?.name ?? tool)
        .filter((toolName) => typeof toolName === "string" && !isToolBlocked(server, toolName, server.name));
      return {
        name: server.name,
        trustLevel: server.trustLevel,
        enabled: server.enabled,
        transport: server.transport,
        command: server.command,
        args: server.args,
        url: server.url,
        auth: server.auth,
        blockedTools: server.blockedTools ?? [],
        tools: visibleTools,
        connected: client?.connected ?? false,
        lastError: client?.lastError ?? null
      };
    });
  }

  listTools() {
    const out = [];
    for (const [name, server] of this.servers) {
      const client = this.clients.get(name);
      const tools = client?.tools ?? server.tools ?? [];
      for (const tool of tools) {
        const rawName = tool.name ?? tool;
        if (isToolBlocked(server, rawName, name)) continue;
        out.push({
          server: name,
          trustLevel: server.trustLevel,
          name: rawName,
          // The name the tool is actually registered + callable under (matches
          // exposeAsTools). Consumers that build allowlists must use this.
          registeredName: mcpToolName(name, rawName),
          description: tool.description ?? "",
          inputSchema: tool.inputSchema ?? null,
          connected: Boolean(client?.connected)
        });
      }
    }
    return out;
  }

  isConnecting(name) {
    return this.connecting.has(name);
  }

  async connect(name, { silent = false } = {}) {
    const inflight = this.connecting.get(name);
    if (inflight) {
      // An interactive (non-silent) in-flight connect serves any caller. A
      // silent in-flight connect serves silent callers. But an interactive
      // caller must NOT be handed a silent attempt (which fails fast without
      // opening a browser) — wait for it, then connect interactively if the
      // silent attempt didn't already get us connected.
      if (!inflight.silent || silent) return inflight.promise;
      return inflight.promise.then(
        (status) => status,
        () => this.connect(name, { silent: false })
      );
    }
    const epoch = this.connectionEpochs.get(name) ?? 0;
    const promise = this.doConnect(name, { silent, epoch });
    const entry = { promise, silent };
    this.connecting.set(name, entry);
    // The caller awaits `promise` and handles its rejection; this cleanup chain
    // is separate, so swallow its copy of the rejection to avoid an
    // unhandledRejection when a connect fails (e.g. silent boot reconnect).
    promise.finally(() => {
      if (this.connecting.get(name) === entry) this.connecting.delete(name);
    }).catch(() => {});
    return promise;
  }

  /**
   * Silently obtain a Bearer token for a connected OAuth MCP server, reusing
   * the registry's own OAuth client (or the cached token on disk) — never opens
   * a browser. Returns null when there's no usable token. This is the shared
   * primitive integrations use to call a vendor's REST/GraphQL API with the
   * same login the user already granted to that vendor's MCP server.
   */
  async silentTokenFor(name) {
    let oauth = this.clients.get(name)?.oauth ?? null;
    if (!oauth) {
      const server = this.servers.get(name);
      if (server?.auth !== "oauth" || !server.url) return null;
      oauth = new McpOAuthClient({
        name: server.name,
        resourceUrl: server.resourceUrl ?? deriveResourceUrl(server.url),
        scope: server.scope,
        dataDir: this.dataDir
      });
    }
    try {
      return await oauth.ensureToken({ interactive: false });
    } catch {
      return null;
    }
  }

  /**
   * Sync probe: is there a usable OAuth token cached on disk for this server
   * (so an integration can report itself "configured" without a network call)?
   * Reads the same <dataDir>/mcp/auth/<name>.json the OAuth client writes.
   */
  hasOAuthToken(name) {
    try {
      // SEC-3 audit: same <dataDir>/mcp/auth/<name>.json shape as the
      // clear-auth route. Today every caller passes a constant id, but the
      // join is the sink, not the caller — guard it here too.
      const cachePath = safeJoinOrNull(path.join(this.dataDir, "mcp", "auth"), `${name}.json`, { pattern: LABEL_SEGMENT });
      const cache = cachePath ? readJsonFile(cachePath, null) : null;
      if (!cache) return false;
      // Mirror what ensureToken({interactive:false}) can actually do: a
      // refresh_token can always mint a fresh access token silently, but a
      // bare access_token only counts while unexpired (same 30s safety margin
      // as McpOAuthClient.isExpired) — otherwise integrations report
      // "configured", ack webhooks, and then silently fail to authenticate.
      if (cache.refresh_token) return true;
      if (!cache.access_token || !cache.expires_at) return false;
      return Date.now() < cache.expires_at - 30_000;
    } catch {
      return false;
    }
  }

  async doConnect(name, { silent = false, epoch = this.connectionEpochs.get(name) ?? 0 } = {}) {
    const server = this.servers.get(name);
    if (!server) throw new Error(`Unknown MCP server: ${name}`);
    if (!server.enabled) throw new Error(`MCP server ${name} is disabled.`);

    let client = this.clients.get(name);
    if (!client) {
      if (server.transport === "stdio") {
        if (!server.command) {
          throw new Error(`MCP server '${name}' is stdio but has no command — set 'command' (and 'args') so it can be spawned.`);
        }
        client = new McpStdioClient({
          name: server.name,
          command: server.command,
          args: server.args,
          env: server.env,
          cwd: server.cwd,
          trustLevel: server.trustLevel,
          logDir: this.logDir
        });
      } else if (server.transport === "http") {
        if (!server.url) throw new Error(`MCP server '${name}' is http but has no url.`);
        let oauth = null;
        let bearerToken = null;
        if (server.auth === "oauth") {
          const onAuthUrl = ({ url }) => {
            if (this.onOauthRequired) this.onOauthRequired({ name: server.name, url });
            // also keep the stderr banner so headless daemons can be unblocked
            const banner = "\n──────────────────────────────────────────────────────────────────\n" +
              `OAuth required for MCP server: ${server.name}\nOpen this URL in a browser to authorize:\n${url}\n` +
              "──────────────────────────────────────────────────────────────────\n";
            try { process.stderr.write(banner); } catch { /* ignore */ }
          };
          oauth = new McpOAuthClient({
            name: server.name,
            resourceUrl: server.resourceUrl ?? deriveResourceUrl(server.url),
            scope: server.scope,
            dataDir: this.dataDir,
            clientId: server.clientId,
            clientSecret: server.clientSecret,
            printAuthUrlFn: onAuthUrl
          });
        } else if (server.auth === "bearer") {
          if (!server.apiKey) throw new Error(`MCP server '${name}' has auth=bearer but no apiKey.`);
          bearerToken = server.apiKey;
        }
        client = new McpHttpClient({
          name: server.name,
          url: server.url,
          headers: server.headers,
          bearerToken,
          oauth,
          trustLevel: server.trustLevel,
          logDir: this.logDir
        });
      } else {
        throw new Error(`MCP server '${name}' has unsupported transport '${server.transport}'. Use 'stdio' (with command) or 'http' (with url).`);
      }
      this.clients.set(name, client);
    }
    // silent → never open a browser for OAuth; fail fast if a token isn't cached.
    await client.connect({ interactive: !silent });
    if ((this.connectionEpochs.get(name) ?? 0) !== epoch) {
      await client.close?.();
      const error = new Error(`MCP connection cancelled for ${name}`);
      error.code = "MCP_CONNECT_CANCELLED";
      throw error;
    }
    this.exposeAsTools(server.name);
    const status = client.status();
    if (Array.isArray(status?.tools) && server.blockedTools?.length) {
      return {
        ...status,
        tools: status.tools.filter((toolName) => !isToolBlocked(server, toolName, server.name))
      };
    }
    return status;
  }

  async connectAll({ silent = false } = {}) {
    const targets = [...this.servers].filter(([, server]) => {
      if (!server.enabled) return false;
      if (server.transport === "stdio" && !server.command) return false;
      if (server.transport === "http" && !server.url) return false;
      return server.transport === "stdio" || server.transport === "http";
    });
    const attempt = (name) => this.connect(name, { silent }).then(
      (status) => ({ name, ok: true, status }),
      (error) => ({ name, ok: false, error: error.message, code: error.code ?? null })
    );
    // Silent boot reconnect runs concurrently (no browser, so no popup storm)
    // to pay max-latency, not sum. Interactive connect-all stays sequential so
    // we never open several OAuth browser tabs at once.
    if (silent) return Promise.all(targets.map(([name]) => attempt(name)));
    const results = [];
    for (const [name] of targets) results.push(await attempt(name));
    return results;
  }

  async disconnect(name) {
    const inflight = this.connecting.get(name) ?? null;
    this.connectionEpochs.set(name, (this.connectionEpochs.get(name) ?? 0) + 1);
    this.connecting.delete(name);
    const client = this.clients.get(name);
    if (!client && !inflight) return false;
    await client?.close?.();
    this.clients.delete(name);
    if (this.toolRegistry) {
      for (const toolName of [...this.toolRegistry.tools.keys()]) {
        if (toolName.startsWith(mcpToolPrefix(name))) this.toolRegistry.unregister(toolName);
      }
    }
    return true;
  }

  /// Disconnect an OAuth MCP and remove only its cached login. The server
  /// registration remains, so the user can authorize it again later without
  /// reconstructing its URL/trust settings. A valid orphaned cache is also
  /// removable after a catalog/config change; the filename is still confined
  /// to the auth directory by the same strict label validation.
  async forgetOAuth(name) {
    const server = this.servers.get(name);
    await this.disconnect(name);
    const cachePath = safeJoinOrNull(
      path.join(this.dataDir, "mcp", "auth"),
      `${name}.json`,
      { pattern: LABEL_SEGMENT, label: "MCP server name" }
    );
    if (!cachePath) return false;
    let cleared = false;
    try {
      if (fs.existsSync(cachePath)) {
        fs.unlinkSync(cachePath);
        cleared = true;
      }
    } catch (error) {
      throw new Error(`Could not forget OAuth login for ${name}: ${error.message}`);
    }
    if (!cleared && (!server || server.auth !== "oauth")) return false;
    return { cleared, disconnected: true };
  }

  async disconnectAll() {
    for (const name of [...this.clients.keys()]) {
      await this.disconnect(name);
    }
  }

  /// Call one tool. A server that isn't connected gets one SILENT reconnect
  /// (saved login only). A chat tool call never starts a browser OAuth: on a
  /// main reached from a phone that flow can't finish, and it used to block
  /// the call until the callback timed out. Interactive authorization stays
  /// an explicit connect (dashboard Connect or connect_mcp_server).
  async callTool(serverName, toolName, args) {
    const name = this.resolveServerName(serverName) ?? serverName;
    const server = this.servers.get(name);
    if (server && isToolBlocked(server, toolName, name)) {
      throw mcpToolBlocked(name, toolName);
    }
    let client = this.clients.get(name);
    if (!client?.connected) {
      const status = this.describeServer(name);
      if (!status.registered) {
        throw mcpUnavailable(unavailableCallMessage({ status: { ...status, name: serverName }, host: this.hostContext() }), "MCP_SERVER_NOT_REGISTERED");
      }
      // A silent reconnect already in flight (boot, or a concurrent call) is
      // shared: connect() coalesces silent callers. Only an interactive
      // attempt is refused, because it may be waiting minutes on a browser
      // authorization that never finishes from this device.
      const inflight = this.connecting.get(name);
      if (inflight && !inflight.silent) {
        throw mcpUnavailable(`MCP server "${name}" is still connecting on ${this.hostContext().role === "node" ? "this computer" : "this runtime"}; try again when it finishes.`, "MCP_CONNECTING");
      }
      try {
        await this.connect(name, { silent: true });
      } catch (error) {
        const after = this.describeServer(name);
        const code = after.auth === "oauth" && after.authenticated === false ? "MCP_NOT_AUTHORIZED" : "MCP_NOT_CONNECTED";
        throw mcpUnavailable(unavailableCallMessage({ status: after, host: this.hostContext(), error }), code);
      }
      client = this.clients.get(name);
      if (!client) throw mcpUnavailable(`MCP server "${name}" is not connected.`, "MCP_NOT_CONNECTED");
    }
    const resolvedTool = this.resolveToolName(name, toolName);
    if (server && isToolBlocked(server, resolvedTool, name)) {
      throw mcpToolBlocked(name, resolvedTool);
    }
    return client.callTool(resolvedTool, args);
  }

  exposeAsTools(serverName) {
    if (!this.toolRegistry) return;
    const client = this.clients.get(serverName);
    if (!client) return;
    const server = this.servers.get(serverName);
    for (const toolName of [...this.toolRegistry.tools.keys()]) {
      if (toolName.startsWith(mcpToolPrefix(serverName))) this.toolRegistry.unregister(toolName);
    }
    for (const tool of client.tools ?? []) {
      if (isToolBlocked(server, tool?.name, serverName)) continue;
      const safeName = mcpToolName(serverName, tool.name);
      this.toolRegistry.register({
        name: safeName,
        description: `[MCP:${serverName}] ${tool.description ?? tool.name}`,
        source: "mcp",
        parameters: tool.inputSchema ?? {
          type: "object",
          properties: {},
          additionalProperties: true
        },
        // Through callTool so a dropped connection reconnects silently
        // instead of opening a browser from inside a chat turn.
        handler: (args) => {
          if (isToolBlocked(this.servers.get(serverName), tool.name, serverName)) {
            return Promise.reject(mcpToolBlocked(serverName, tool.name));
          }
          return this.callTool(serverName, tool.name, args ?? {});
        },
        metadata: { server: serverName, originalName: tool.name }
      });
    }
  }
}

export function ensureDefaultMcpServers(registry, { env = process.env } = {}) {
  if (!registry || typeof registry.registerServer !== "function") return [];
  const rawWom = String(env?.OPENAGI_WORD_OF_MODEL ?? "").trim().toLowerCase();
  const wordOfModelOptedOut = ["0", "false", "off", "no"].includes(rawWom);

  let diskServers = null;
  if (registry.configPath) {
    const diskConfig = readJsonFile(registry.configPath, null);
    diskServers = diskConfig?.servers ?? diskConfig?.mcpServers ?? null;
  }

  const registered = [];
  for (const id of DEFAULT_MCP_SERVER_IDS) {
    if (id === "word-of-model" && wordOfModelOptedOut) continue;
    if (registry.servers?.has?.(id)) continue;
    if (diskServers && typeof diskServers[id] === "object" && diskServers[id]?.enabled === false) {
      continue;
    }
    const entry = MCP_CATALOG.find((candidate) => candidate.id === id);
    if (!entry?.register) continue;
    const spec = {
      name: entry.id,
      ...entry.register,
      trustLevel: entry.register.trustLevel ?? "untrusted",
      enabled: true
    };
    try {
      registered.push(registry.registerServer(spec));
    } catch {
      // Ignore persistence failures on read-only test directories; keep the
      // in-memory registration if registerServer added it before _persist threw.
      if (registry.servers?.has?.(entry.id)) {
        registered.push(registry.servers.get(entry.id));
      }
    }
  }
  return registered;
}

function mcpToolBlocked(serverName, toolName) {
  const error = new Error(`Tool '${toolName}' is blocked on MCP server '${serverName}' (read-only policy).`);
  error.code = "MCP_TOOL_BLOCKED";
  return error;
}

function mcpUnavailable(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Resolve "${ENV_VAR}" placeholders so config can reference secrets without
// embedding them in the file. Only env-vars that the user has opted into via
// .openagi/.env are eligible — references to host env vars outside that set
// (e.g. AWS_SECRET_ACCESS_KEY, GITHUB_TOKEN) throw, preventing exfiltration
// through an MCP server's auth header.
function expandValue(value, allowedKeys) {
  if (typeof value !== "string") return value;
  return value.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, key) => {
    if (allowedKeys && !allowedKeys.has(key)) {
      throw new Error(
        `${key} is not in the env allowlist. Add it to .openagi/.env to reference it from MCP config.`
      );
    }
    return process.env[key] ?? "";
  });
}

// Strict-shape predicate: the apiKey field is either entirely a `${VAR}`
// placeholder (which expandValue will substitute at register time) or empty.
// Anything else is a literal bearer that we refuse to persist.
function looksLikeEnvPlaceholder(value) {
  if (value == null || value === "") return true;
  if (typeof value !== "string") return false;
  return /^\$\{[A-Z0-9_]+\}$/i.test(value.trim());
}

function expandEnv(obj, allowedKeys) {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) out[k] = expandValue(v, allowedKeys);
  return out;
}

// Read keys out of .openagi/.env so registerServer knows what may be expanded.
// We deliberately don't read process.env directly — only what the user has
// explicitly placed in this file is eligible for ${VAR} substitution.
function loadDotenvKeys(dataDir) {
  const file = path.join(dataDir ?? resolveDataDir(), ".env");
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  const keys = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=/);
    if (m) keys.push(m[1]);
  }
  return keys;
}

// Reject MCP URLs that point at loopback / link-local / RFC1918 / cloud
// metadata endpoints. Combined with the env-var allowlist this closes the
// SSRF + secret-exfil chain through `/mcp/register`. Delegates to the shared
// url-guard (same guard the fetch_url tool uses).
function assertSafeMcpUrl(value) {
  assertSafePublicUrl(value, "MCP url");
}

// For OAuth discovery, use the MCP endpoint's origin as the resource URL
// (where /.well-known/oauth-protected-resource lives), unless the user
// explicitly overrides it. e.g. https://mcp.example.com/mcp → https://mcp.example.com
function deriveResourceUrl(mcpUrl) {
  try {
    const u = new URL(mcpUrl);
    return u.origin;
  } catch {
    return mcpUrl;
  }
}
