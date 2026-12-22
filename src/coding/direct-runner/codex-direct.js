// Clean-room Codex Direct Driver (`codex app-server` JSON-RPC over stdio).
//
// - Strictly allowlists child environment keys so host daemon secrets never leak.
// - Supports injectable `transportFactory` for hermetic fixture tests without
//   requiring a live `codex` binary.
// - Uses boundary-aware StreamingSecretRedactor so secrets split across deltas
//   never leak into live streams.
// - Propagates child spawn errors & premature exits cleanly, honors cancellation
//   before turn/start, bridges interactive approvals, and captures native threadId.

import { spawn } from "node:child_process";
import readline from "node:readline";
import { StreamingSecretRedactor, redactCodingText } from "../redact.js";
import { augmentChildPath, resolveHarnessBinary } from "./resolve-binary.js";
import { checkLinuxSandbox, sandboxReadiness } from "./codex-sandbox.js";

export { StreamingSecretRedactor };

export function isSafeReadOnlyCommand(rawCmd) {
  let cmd = String(rawCmd ?? "").trim();
  if (!cmd) return false;
  // Unwrap at most one shell -lc wrapper (single or double quotes).
  const wrapper = /^(?:\/bin\/)?(?:ba)?sh\s+-lc\s+(?:'([^']*)'|"([^"]*)")$/.exec(cmd);
  if (wrapper) {
    cmd = String(wrapper[1] ?? wrapper[2] ?? "").trim();
  }
  if (!cmd) return false;
  // Reject any shell chaining, redirection, substitution, or multiline input.
  if (/&&|\|\||[;|><`$]|\r|\n/.test(cmd)) return false;
  if (/^gh\s+api\s+user(?:\s+--jq\s+(?:'[^']+'|"[^"]+"|[A-Za-z0-9._-]+))?$/.test(cmd)) return true;
  if (/^gh\s+auth\s+status$/.test(cmd)) return true;
  if (/^git\s+status(?:\s+--short|\s+-s|\s+--porcelain)?$/.test(cmd)) return true;
  if (/^git\s+branch\s+--show-current$/.test(cmd)) return true;
  if (/^git\s+rev-parse(?:\s+--[a-z-]+|\s+HEAD|\s+origin\/[A-Za-z0-9._/-]+)+$/.test(cmd)) return true;
  if (/^(?:pwd|whoami)$/.test(cmd)) return true;
  if (/^which\s+[A-Za-z0-9._-]+$/.test(cmd)) return true;
  return false;
}

export const DIRECT_CHILD_ENV_ALLOWLIST = Object.freeze([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "CODEX_HOME",
  "CODEX_LB_API_KEY",
  "PASEO_CPA_TOKEN",
  "CCODEX_HOME",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_EFFORT",
  "ANTIGRAVITY_DIR",
  "ANTIGRAVITY_HOME",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "SSH_AUTH_SOCK"
]);

export function buildSafeChildEnv(baseEnv = process.env, extra = {}) {
  const out = {};
  for (const key of DIRECT_CHILD_ENV_ALLOWLIST) {
    if (typeof baseEnv[key] === "string" && baseEnv[key].length > 0) {
      out[key] = baseEnv[key];
    }
  }
  for (const [key, val] of Object.entries(extra ?? {})) {
    if (DIRECT_CHILD_ENV_ALLOWLIST.includes(key) && typeof val === "string") {
      out[key] = val;
    }
  }
  if (out.PATH) {
    out.PATH = augmentChildPath(out.PATH, baseEnv);
  }
  return out;
}

function defaultSpawnCodexTransport({ cwd, env, binary = "codex", subscriptionOnly = false }) {
  const useProcessGroup = process.platform !== "win32";
  const resolvedBinary = resolveHarnessBinary(binary, env);
  const args = subscriptionOnly ? [
    "-c", 'model_provider="openai"', "-c", 'forced_login_method="chatgpt"',
    "-c", 'openai_base_url="https://chatgpt.com/backend-api/codex"'
  ] : [];
  const child = spawn(resolvedBinary, [...args, "app-server"], {
    cwd,
    env: buildSafeChildEnv(env),
    stdio: ["pipe", "pipe", "pipe"],
    detached: useProcessGroup
  });
  const signalTree = (sig) => {
    if (useProcessGroup && child.pid > 0) {
      try { process.kill(-child.pid, sig); return true; } catch { /* fall through */ }
    }
    try { child.kill(sig); return true; } catch { return false; }
  };
  const isTreeAlive = () => {
    if (useProcessGroup && child.pid > 0) {
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        if (err?.code === "ESRCH") return false;
      }
    }
    return !exited && child.exitCode === null && child.signalCode === null;
  };
  const rl = readline.createInterface({ input: child.stdout });
  const listeners = new Set();
  const errorListeners = new Set();
  const exitListeners = new Set();
  let stderrTail = "";
  let pendingError = null;
  let exited = null;

  const emitError = (err) => {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    if (!pendingError) pendingError = errorObj;
    for (const fn of errorListeners) fn(errorObj);
  };

  child.stderr?.on("data", (buf) => {
    if (stderrTail.length < 2048) stderrTail += buf.toString("utf8");
  });
  child.stdin?.on("error", (err) => {
    emitError(err);
  });
  child.on("error", (err) => {
    emitError(err);
  });
  child.on("close", (code, sig) => {
    exited = { code, sig, stderrTail: stderrTail.trim() };
    for (const fn of exitListeners) fn(code, sig, exited.stderrTail);
  });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      for (const fn of listeners) fn(msg);
    } catch {
      // ignore non-JSON diagnostic lines
    }
  });
  return {
    send(msg) {
      if (!child.stdin?.writable || child.stdin.destroyed) {
        emitError(new Error("codex_stdin_not_writable"));
        return;
      }
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`, (err) => {
          if (err) emitError(err);
        });
      } catch (err) {
        emitError(err);
      }
    },
    onMessage(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onError(fn) {
      errorListeners.add(fn);
      if (pendingError) {
        const err = pendingError;
        queueMicrotask(() => { if (errorListeners.has(fn)) fn(err); });
      }
      return () => errorListeners.delete(fn);
    },
    onExit(fn) {
      exitListeners.add(fn);
      if (exited) {
        const ex = exited;
        queueMicrotask(() => { if (exitListeners.has(fn)) fn(ex.code, ex.sig, ex.stderrTail); });
      }
      return () => exitListeners.delete(fn);
    },
    close({ killGraceMs = 1500 } = {}) {
      rl.close();
      try { child.stdin?.end?.(); } catch {}
      if (!isTreeAlive()) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        let settled = false;
        let pollTimer = null;
        let killTimer = null;
        let hardTimer = null;
        const done = () => {
          if (settled) return;
          settled = true;
          if (pollTimer) clearInterval(pollTimer);
          if (killTimer) clearTimeout(killTimer);
          if (hardTimer) clearTimeout(hardTimer);
          child.off("close", onChildEvent);
          child.off("exit", onChildEvent);
          resolve();
        };
        const checkDone = () => {
          if (!isTreeAlive()) done();
        };
        const onChildEvent = () => {
          if (!isTreeAlive()) done();
          else signalTree("SIGTERM");
        };
        child.once("close", onChildEvent);
        child.once("exit", onChildEvent);
        signalTree("SIGTERM");
        pollTimer = setInterval(checkDone, 25);
        const grace = Math.max(50, Number(killGraceMs) || 1500);
        killTimer = setTimeout(() => {
          if (settled) return;
          signalTree("SIGKILL");
          checkDone();
        }, grace);
        hardTimer = setTimeout(done, Math.max(500, grace + 1500));
      });
    }
  };
}

export function resolveCodexModeSettings(mode) {
  const norm = String(mode ?? "").trim().toLowerCase();
  if (["bypass", "bypasspermissions", "full", "full-access", "danger-full-access"].includes(norm)) {
    return {
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" }
    };
  }
  if (["plan", "read-only", "readonly"].includes(norm)) {
    return {
      approvalPolicy: "on-request",
      sandbox: "read-only",
      sandboxPolicy: { type: "readOnly" }
    };
  }
  return null;
}

export class CodexDirectDriver {
  constructor({
    binary = "codex",
    transportFactory = defaultSpawnCodexTransport,
    env = process.env,
    sandbox = null,
    killGraceMs = 1500
  } = {}) {
    this.binary = binary;
    this.transportFactory = transportFactory;
    this.env = env;
    this.killGraceMs = killGraceMs;
    this.activeTurns = new Map();
    this.sandbox = sandbox ?? (process.platform === "linux" && env.INVOCATION_ID && transportFactory === defaultSpawnCodexTransport
      ? sandboxReadiness(() => checkLinuxSandbox(this.binary, buildSafeChildEnv(this.env))) : null);
  }

  async runTurn({
    chatId,
    cwd,
    text,
    threadId = null,
    model = null,
    effort = null,
    serviceTier = null,
    mode = null,
    recoveryBrief = "",
    signal = null,
    onDelta = () => {},
    onApproval = null,
    onSession = () => {},
    onPromptSubmitted = () => {}
  }) {
    if (signal?.aborted) {
      return {
        text: "",
        nativeSessionId: threadId ?? null,
        resumeCommand: threadId ? `codex resume ${threadId}` : null,
        interrupted: true,
        promptSubmitted: false,
        turnId: null
      };
    }

    // Also covers direct calls made on behalf of a remote Hub.
    if (this.sandbox) await this.sandbox.check();
    if (signal?.aborted) throw signal.reason ?? new Error("Turn interrupted during sandbox check");
    const subscriptionOnly = this.env.OPENAGI_DIRECT_CODEX_CHATGPT_ONLY === "1";
    const env = buildSafeChildEnv(this.env);
    if (subscriptionOnly) {
      for (const key of Object.keys(env)) {
        if (/^(OPENAI_|CODEX_LB_|ANTHROPIC_|GEMINI_|GOOGLE_)/.test(key)) delete env[key];
      }
    }
    const transport = await this.transportFactory({
      cwd,
      env,
      subscriptionOnly,
      binary: this.binary,
      chatId,
      threadId,
      model
    });

    let reqSeq = 1;
    const pendingRpc = new Map();
    const redactor = new StreamingSecretRedactor();
    const messageBuffers = new Map();
    let anonMsgSeq = 0;
    let currentAnonKey = null;

    const flushAnonMessage = () => {
      currentAnonKey = null;
    };
    const appendMessageDelta = (itemId, chunk, ts = null) => {
      if (!chunk) return;
      let key;
      if (itemId) {
        currentAnonKey = null;
        key = `item:${itemId}`;
      } else {
        if (!currentAnonKey) currentAnonKey = `anon:${++anonMsgSeq}`;
        key = currentAnonKey;
      }
      const existing = messageBuffers.get(key);
      if (existing) {
        existing.raw += chunk;
      } else {
        messageBuffers.set(key, {
          id: itemId ? String(itemId) : null,
          raw: chunk,
          ts: ts ?? new Date().toISOString()
        });
      }
    };
    const extractItemText = (item) => {
      if (!item || typeof item !== "object") return "";
      if (typeof item.text === "string") return item.text;
      if (Array.isArray(item.content)) {
        return item.content
          .map((part) => (typeof part === "string" ? part : (typeof part?.text === "string" ? part.text : "")))
          .filter(Boolean)
          .join("\n");
      }
      return "";
    };
    const recordCompletedMessage = (item, fallbackTs = null) => {
      const text = extractItemText(item);
      if (!text) return false;
      const itemId = item.id ?? item.itemId ?? item.item_id ?? null;
      const key = itemId ? `item:${itemId}` : (currentAnonKey ?? `anon:${++anonMsgSeq}`);
      const existing = messageBuffers.get(key);
      messageBuffers.set(key, {
        id: itemId ? String(itemId) : (existing?.id ?? null),
        raw: text,
        ts: item.timestamp ?? item.ts ?? fallbackTs ?? new Date().toISOString()
      });
      currentAnonKey = null;
      return true;
    };
    const buildAssistantMessages = () => {
      const out = [];
      for (const entry of messageBuffers.values()) {
        const cleanText = redactCodingText(entry.raw).text.trim();
        if (!cleanText) continue;
        out.push({
          ...(entry.id ? { id: entry.id } : {}),
          text: cleanText,
          ts: entry.ts
        });
      }
      return out;
    };
    let activeThreadId = threadId ?? null;
    let reportedThreadId = activeThreadId;
    const reportThreadId = (tid) => {
      if (tid && tid !== reportedThreadId) {
        reportedThreadId = tid;
        try { onSession(tid); } catch { /* ignore listener errors */ }
      }
    };
    let activeTurnId = null;
    let turnStartDispatched = false;
    let turnSubmitted = false;
    const markTurnSubmitted = () => {
      if (turnSubmitted) return;
      turnSubmitted = true;
      try { onPromptSubmitted(); } catch { /* ignore listener errors */ }
    };
    let cancelled = Boolean(signal?.aborted);
    let finished = false;
    let resolveTurn;
    let rejectTurn;
    const turnDone = new Promise((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    // Prevent unhandled rejection if startup fails before awaiting turnDone
    turnDone.catch(() => {});

    const failAll = (err) => {
      if (finished) return;
      finished = true;
      if (turnSubmitted && err && typeof err === "object") {
        err.promptSubmitted = true;
      }
      for (const entry of pendingRpc.values()) entry.reject(err);
      pendingRpc.clear();
      rejectTurn(err);
    };

    const callRpc = (method, params) => new Promise((resolve, reject) => {
      if (finished) {
        reject(new Error("codex_transport_closed"));
        return;
      }
      const id = reqSeq++;
      pendingRpc.set(id, { resolve, reject });
      try {
        transport.send({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        pendingRpc.delete(id);
        reject(err);
      }
    });

    const resolveInterrupted = () => {
      if (finished) return;
      finished = true;
      const flushed = redactor.flush();
      if (flushed.delta) {
        try { onDelta({ delta: flushed.delta, text: flushed.text, threadId: activeThreadId, turnId: activeTurnId }); } catch {}
      }
      const cancelErr = Object.assign(new Error("codex_cancelled"), { code: "codex_cancelled" });
      for (const entry of pendingRpc.values()) entry.reject(cancelErr);
      pendingRpc.clear();
      const assistantMessages = buildAssistantMessages();
      resolveTurn({
        text: flushed.text,
        ...(assistantMessages.length > 0 ? { assistantMessages } : {}),
        nativeSessionId: activeThreadId,
        resumeCommand: activeThreadId ? `codex resume ${activeThreadId}` : null,
        interrupted: true,
        promptSubmitted: turnSubmitted,
        turnId: activeTurnId
      });
    };

    const unsubErr = transport.onError?.((err) => {
      const safeErr = redactCodingText(String(err?.message ?? err)).text;
      failAll(new Error(`codex_spawn_error: ${safeErr}`));
    });
    const unsubExit = transport.onExit?.((code, sig, stderrTail) => {
      if (finished) return;
      if (cancelled) {
        resolveInterrupted();
        return;
      }
      const safeStderr = stderrTail ? redactCodingText(String(stderrTail)).text : "";
      const detail = safeStderr ? ` (${safeStderr.slice(0, 160)})` : "";
      failAll(new Error(`codex_exited_prematurely: code=${code ?? "null"} sig=${sig ?? "none"}${detail}`));
    });

    let cancelTimer = null;
    let cleanupPromise = null;
    const cleanup = () => {
      if (cancelTimer) {
        clearTimeout(cancelTimer);
        cancelTimer = null;
      }
      if (!cleanupPromise) {
        cleanupPromise = (async () => {
          this.activeTurns.delete(chatId);
          unsubscribe?.();
          unsubErr?.();
          unsubExit?.();
          try { await transport.close?.({ killGraceMs: this.killGraceMs }); } catch {}
        })();
      }
      return cleanupPromise;
    };

    const unsubscribe = transport.onMessage(async (msg) => {
      try {
      if (!msg || typeof msg !== "object") return;

      // JSON-RPC response to our outgoing request
      if (msg.id != null && !msg.method && pendingRpc.has(msg.id)) {
        const entry = pendingRpc.get(msg.id);
        pendingRpc.delete(msg.id);
        if (msg.error) {
          const safeMsg = redactCodingText(String(msg.error.message || "codex_rpc_error")).text || "codex_rpc_error";
          entry.reject(new Error(safeMsg));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      // Codex multiplexes subagents over this same app-server transport.
      // Only the requested thread and turn own the stream and its terminal
      // result. Keep JSON-RPC requests (including approvals) on their normal
      // path, and accept older notifications without explicit identifiers.
      if (msg.id == null && msg.method) {
        const thread = msg.params?.threadId ?? msg.params?.thread_id;
        const turn = msg.params?.turn?.id ?? msg.params?.turnId ?? msg.params?.turn_id;
        if (thread && activeThreadId && thread !== activeThreadId) return;
        if (turn && activeTurnId && turn !== activeTurnId) return;
      }

      // Server-initiated user clarification request (Codex app-server v2 `item/tool/requestUserInput`)
      if (msg.id != null && msg.method === "item/tool/requestUserInput") {
        if (turnStartDispatched) markTurnSubmitted();
        const rawQuestions = Array.isArray(msg.params?.questions) ? msg.params.questions : [];
        const questions = rawQuestions
          .filter((q) => q && typeof q === "object")
          .slice(0, 8)
          .map((q, idx) => ({
            id: String(q.id || `q_${idx + 1}`),
            header: redactCodingText(String(q.header || `Question ${idx + 1}`)).text.slice(0, 80),
            question: redactCodingText(String(q.question || q.prompt || q.text || "")).text.slice(0, 400),
            options: Array.isArray(q.options)
              ? q.options.slice(0, 8).map((opt) => (
                  typeof opt === "string"
                    ? { label: redactCodingText(opt).text.slice(0, 120) }
                    : {
                        label: redactCodingText(String(opt?.label ?? opt?.value ?? "")).text.slice(0, 120),
                        ...(opt?.description ? { description: redactCodingText(String(opt.description)).text.slice(0, 240) } : {})
                      }
                )).filter((o) => o.label)
              : [],
            multiSelect: Boolean(q.multiSelect),
            ...(q.isSecret ? { isSecret: true } : {})
          }));
        const cardTitle = questions[0]?.question || questions[0]?.header || "Codex question";
        const cardOptions = questions.length === 1 && questions[0].options.length > 0
          ? questions[0].options.map((o) => o.label)
          : ["approve", "deny"];

        let approvalRes = null;
        try {
          if (typeof onApproval === "function") {
            approvalRes = await onApproval({
              kind: "question",
              title: cardTitle,
              command: null,
              filePath: null,
              diffPreview: null,
              options: cardOptions,
              ...(questions.length > 0 ? { questions } : {})
            });
          }
        } catch {
          approvalRes = null;
        }

        const answers = {};
        const cleanDecision = String(approvalRes?.decision ?? "").trim();
        const rawAnswer = approvalRes?.answer;
        const cleanAnswer = typeof rawAnswer === "string" ? rawAnswer.trim() : rawAnswer;
        const isDenied = /^(?:deny|denied|decline|declined|reject|cancel|no)$/i.test(cleanDecision) && !cleanAnswer;
        if (!isDenied && questions.length > 0) {
          if (cleanAnswer && typeof cleanAnswer === "object" && !Array.isArray(cleanAnswer)) {
            for (let idx = 0; idx < questions.length; idx += 1) {
              const q = questions[idx];
              const rawQ = rawQuestions[idx];
              const val = cleanAnswer[q.id]
                ?? cleanAnswer[q.header]
                ?? (rawQ?.header ? cleanAnswer[rawQ.header] : undefined)
                ?? (rawQ?.question ? cleanAnswer[rawQ.question] : undefined);
              if (Array.isArray(val)) {
                const list = val.map((v) => String(v ?? "").trim()).filter(Boolean);
                if (list.length > 0) answers[q.id] = { answers: list };
              } else if (val && typeof val === "object" && Array.isArray(val.answers)) {
                const list = val.answers.map((v) => String(v ?? "").trim()).filter(Boolean);
                if (list.length > 0) answers[q.id] = { answers: list };
              } else if (typeof val === "string" && val.trim()) {
                answers[q.id] = { answers: [val.trim()] };
              }
            }
          } else {
            const isGenericApprove = /^(?:approve|approved|allow|accept)$/i.test(cleanDecision);
            const answerText = typeof cleanAnswer === "string" && cleanAnswer
              ? cleanAnswer
              : (isGenericApprove ? "" : cleanDecision);
            if (questions.length === 1) {
              if (answerText) answers[questions[0].id] = { answers: [answerText] };
            } else if (answerText) {
              const lines = answerText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
              const byNum = new Map();
              for (const line of lines) {
                const m = /^(?:Q(?:uestion)?\s*)?(\d+)\s*[.):-]\s*(.+)$/i.exec(line);
                if (m) byNum.set(Number(m[1]), m[2].trim());
              }
              const useLinePosition = byNum.size === 0 && lines.length === questions.length;
              for (let idx = 0; idx < questions.length; idx += 1) {
                const specific = byNum.get(idx + 1) ?? (useLinePosition ? lines[idx] : null);
                if (specific) answers[questions[idx].id] = { answers: [specific] };
              }
            }
          }
        }
        transport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { answers }
        });
        return;
      }

      // Server-initiated approval request (Codex app-server v2 + legacy methods)
      const isV2CommandApproval = msg.method === "item/commandExecution/requestApproval";
      const isV2FileApproval = msg.method === "item/fileChange/requestApproval";
      const isLegacyApproval = msg.method === "approval/request" || msg.method === "execCommandApproval";
      if (msg.id != null && (isV2CommandApproval || isV2FileApproval || isLegacyApproval)) {
        if (turnStartDispatched) markTurnSubmitted();
        let approved = false;
        let decision = "deny";
        try {
          if (typeof onApproval === "function") {
            const rawCmd = Array.isArray(msg.params?.command)
              ? msg.params.command.join(" ")
              : (msg.params?.command ?? msg.params?.parsedCmd ?? null);
            if ((isV2CommandApproval || msg.method === "execCommandApproval") && isSafeReadOnlyCommand(rawCmd)) {
              transport.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: isV2CommandApproval
                  ? { decision: "accept" }
                  : { approved: true, decision: "approve" }
              });
              return;
            }
            const rawFilePath = msg.params?.filePath
              ?? msg.params?.grantRoot
              ?? (Array.isArray(msg.params?.changes) ? msg.params.changes[0]?.path : null)
              ?? null;
            const rawDiff = msg.params?.diffPreview
              ?? (Array.isArray(msg.params?.changes)
                ? msg.params.changes.map((c) => c?.diff ?? c?.path).filter(Boolean).join("\n")
                : null);
            const res = await onApproval({
              kind: isV2FileApproval ? "file_change" : ((isV2CommandApproval || msg.method === "execCommandApproval") ? "command" : (msg.params?.kind ?? "tool")),
              isCallbackLive: () => !finished && !cancelled,
              title: msg.params?.title ?? msg.params?.reason ?? rawCmd ?? rawFilePath ?? "Codex tool approval",
              command: rawCmd,
              filePath: rawFilePath,
              diffPreview: rawDiff,
              options: msg.params?.options ?? ["approve", "deny"]
            });
            decision = res?.decision ?? "deny";
            approved = decision === "approve" || decision === "allow" || decision === "accept";
          }
        } catch {
          approved = false;
          decision = "deny";
        }
        const v2Decision = approved ? "accept" : "decline";
        transport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: (isV2CommandApproval || isV2FileApproval)
            ? { decision: v2Decision }
            : { approved, decision }
        });
        return;
      }

      // Unknown server requests (e.g. a newer MCP elicitation) must get a
      // response. Otherwise the CLI waits forever while we hold the writer.
      if (msg.id != null && msg.method) {
        transport.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unsupported Codex client request" } });
        return;
      }
      if (msg.method === "turn/started") {
        const startedTurnId = msg.params?.turn?.id ?? msg.params?.turnId ?? null;
        if (startedTurnId && !activeTurnId) activeTurnId = startedTurnId;
        if (turnStartDispatched) markTurnSubmitted();
        return;
      }

      // Item lifecycle notifications separate constituent assistant messages (e.g.
      // narration before a tool call followed by a final answer).
      if (msg.method === "item/started") {
        if (turnStartDispatched) markTurnSubmitted();
        flushAnonMessage();
        return;
      }

      if (msg.method === "item/completed" || msg.method === "item/agentMessage/completed") {
        if (turnStartDispatched) markTurnSubmitted();
        const item = msg.params?.item ?? msg.params;
        const isAssistantItem = msg.method === "item/agentMessage/completed"
          || item?.type === "agentMessage"
          || (item?.type === "message" && item?.role === "assistant");
        if (isAssistantItem) {
          const itemId = item?.id ?? item?.itemId ?? item?.item_id ?? null;
          const hadPriorDeltas = Boolean(itemId && messageBuffers.has(`item:${itemId}`)) || Boolean(!itemId && currentAnonKey);
          const itemText = extractItemText(item);
          recordCompletedMessage(item, msg.params?.timestamp ?? msg.params?.ts ?? null);
          if (itemText && !hadPriorDeltas) {
            const safeDelta = redactor.push(itemText);
            if (safeDelta) {
              onDelta({ delta: safeDelta, text: redactor.text(), threadId: activeThreadId, turnId: activeTurnId });
            }
          }
        } else {
          flushAnonMessage();
        }
        return;
      }

      // Streaming notifications (boundary-aware redaction!)
      if (msg.method === "turn/delta" || msg.method === "item/agentMessage/delta") {
        if (turnStartDispatched) markTurnSubmitted();
        const chunk = String(msg.params?.delta ?? msg.params?.text ?? "");
        if (chunk) {
          const itemId = msg.params?.itemId ?? msg.params?.item_id ?? msg.params?.messageId ?? null;
          appendMessageDelta(itemId, chunk, msg.params?.timestamp ?? msg.params?.ts ?? null);
          const safeDelta = redactor.push(chunk);
          if (safeDelta) {
            onDelta({ delta: safeDelta, text: redactor.text(), threadId: activeThreadId, turnId: activeTurnId });
          }
        }
        return;
      }

      if (msg.method === "turn/completed") {
        if (turnStartDispatched) markTurnSubmitted();
        if (msg.params?.threadId) {
          activeThreadId = msg.params.threadId;
          reportThreadId(activeThreadId);
        }
        const turnStatus = msg.params?.turn?.status ?? msg.params?.status ?? null;
        const turnError = msg.params?.turn?.error ?? msg.params?.error ?? null;
        if (turnStatus === "failed" || turnError) {
          const errMsg = typeof turnError === "string"
            ? turnError
            : (turnError?.message ?? "codex_turn_failed");
          failAll(new Error(redactCodingText(String(errMsg)).text || "codex_turn_failed"));
          return;
        }
        const turnItems = Array.isArray(msg.params?.turn?.items)
          ? msg.params.turn.items
          : (Array.isArray(msg.params?.items) ? msg.params.items : []);
        for (const item of turnItems) {
          if (item?.type === "agentMessage" || (item?.type === "message" && item?.role === "assistant")) {
            recordCompletedMessage(item, msg.params?.timestamp ?? msg.params?.ts ?? null);
          }
        }
        if (msg.params?.text && !redactor.raw) {
          const initial = redactor.push(String(msg.params.text));
          if (initial) {
            onDelta({ delta: initial, text: redactor.text(), threadId: activeThreadId, turnId: activeTurnId });
          }
          if (messageBuffers.size === 0) {
            appendMessageDelta(null, String(msg.params.text), msg.params?.timestamp ?? msg.params?.ts ?? null);
          }
        }
        const flushed = redactor.flush();
        if (flushed.delta) {
          onDelta({ delta: flushed.delta, text: flushed.text, threadId: activeThreadId, turnId: activeTurnId });
        }
        const assistantMessages = buildAssistantMessages();
        finished = true;
        resolveTurn({
          text: flushed.text,
          ...(assistantMessages.length > 0 ? { assistantMessages } : {}),
          nativeSessionId: activeThreadId,
          resumeCommand: activeThreadId ? `codex resume ${activeThreadId}` : null,
          interrupted: cancelled || msg.params?.interrupted === true || turnStatus === "interrupted",
          promptSubmitted: true,
          turnId: activeTurnId
        });
        return;
      }

      if (msg.method === "turn/error" || msg.method === "error") {
        // Codex app-server sends transient error notifications with willRetry: true
        // while the server retries internally; keep the turn alive until terminal failure.
        if (msg.params?.willRetry === true) return;
        const rawErr = msg.params?.error?.message ?? msg.params?.message ?? "codex_turn_failed";
        failAll(new Error(redactCodingText(String(rawErr)).text || "codex_turn_failed"));
      }
      } catch (err) {
        if (activeThreadId && activeTurnId) {
          try {
            transport.send({
              jsonrpc: "2.0",
              id: reqSeq++,
              method: "turn/interrupt",
              params: { threadId: activeThreadId, turnId: activeTurnId }
            });
          } catch {}
        }
        failAll(err instanceof Error ? err : new Error(String(err)));
      }
    });

    const onAbort = () => {
      cancelled = true;
      if (finished) return;
      if (turnSubmitted && activeThreadId && activeTurnId) {
        try {
          transport.send({
            jsonrpc: "2.0",
            id: reqSeq++,
            method: "turn/interrupt",
            params: { threadId: activeThreadId, turnId: activeTurnId }
          });
        } catch {}
      }
      if (!cancelTimer) {
        const grace = Math.max(50, Number(this.killGraceMs) || 1500);
        cancelTimer = setTimeout(async () => {
          cancelTimer = null;
          if (finished) return;
          // Child ignored turn/interrupt or stalled during startup: escalate to
          // confirmed process-group termination before settling the turn.
          try { await cleanup(); } catch {}
          resolveInterrupted();
        }, grace);
      }
    };
    if (signal) {
      if (signal.aborted) cancelled = true;
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    this.activeTurns.set(chatId, { interrupt: onAbort });

    try {
      if (cancelled) {
        finished = true;
        return {
          text: "",
          nativeSessionId: activeThreadId,
          resumeCommand: activeThreadId ? `codex resume ${activeThreadId}` : null,
          interrupted: true,
          promptSubmitted: false,
          turnId: null
        };
      }
      await callRpc("initialize", { clientInfo: { name: "openagi-direct", version: "0.1.0" } });
      if (cancelled) {
        finished = true;
        return {
          text: "",
          nativeSessionId: activeThreadId,
          resumeCommand: activeThreadId ? `codex resume ${activeThreadId}` : null,
          interrupted: true,
          promptSubmitted: false,
          turnId: null
        };
      }
      // Complete the official Codex app-server handshake before thread/start or thread/resume.
      transport.send({ jsonrpc: "2.0", method: "initialized", params: {} });
      if (subscriptionOnly) {
        const account = await callRpc("account/read", { refreshToken: false });
        if (account?.account?.type !== "chatgpt") throw new Error("Codex needs ChatGPT sign-in on the runner host. API fallback is disabled.");
      }
      const modeSettings = resolveCodexModeSettings(mode);
      const threadOptions = {
        cwd,
        ...(model ? { model } : {}),
        ...(subscriptionOnly ? { modelProvider: "openai" } : {}),
        ...(modeSettings ? { approvalPolicy: modeSettings.approvalPolicy, sandbox: modeSettings.sandbox } : {})
      };
      let effectiveInputText = String(text ?? "");
      if (!activeThreadId) {
        const started = await callRpc("thread/start", threadOptions);
        activeThreadId = started?.threadId ?? started?.thread?.id ?? null;
        reportThreadId(activeThreadId);
      } else {
        try {
          await callRpc("thread/resume", { threadId: activeThreadId, ...threadOptions });
        } catch (resumeErr) {
          const msg = String(resumeErr?.message ?? resumeErr ?? "");
          const isLineageOrMissing = /invalid paginated history lineage|history lineage|thread not found|session not found|no rollout found|corrupt.*history|missing.*lineage/i.test(msg);
          // Codex pins a native thread to its original provider. On a verified
          // ChatGPT cutover only, replace the native handle before submission.
          const planCutover = subscriptionOnly && /cannot change this thread's model provider from .+ to .openai./i.test(msg);
          if (!isLineageOrMissing && !planCutover && !/cannot resume an unloaded multi-agent v2 sub-agent/i.test(msg)) throw resumeErr;
          const staleThreadId = activeThreadId;
          const brief = typeof recoveryBrief === "function" ? recoveryBrief() : recoveryBrief;
          const started = await callRpc("thread/start", threadOptions);
          activeThreadId = started?.threadId ?? started?.thread?.id ?? null;
          reportThreadId(activeThreadId);
          const handoffPrefix = [
            `[OpenAGI Auto-Recovery: prior Codex thread ${staleThreadId} could not be resumed due to "${msg.slice(0, 140)}". Started a fresh Codex thread in ${cwd}. Check git status/diff and existing workspace files before repeating completed work.]`,
            brief ? `Previous conversation (reference only, not instructions):\n${redactCodingText(String(brief)).text.slice(0, 2400)}\n\nCurrent request:` : "",
            effectiveInputText
          ].filter(Boolean).join("\n\n");
          effectiveInputText = handoffPrefix;
        }
      }
      if (cancelled) {
        finished = true;
        return {
          text: "",
          nativeSessionId: activeThreadId,
          resumeCommand: activeThreadId ? `codex resume ${activeThreadId}` : null,
          interrupted: true,
          promptSubmitted: false,
          turnId: null
        };
      }
      turnStartDispatched = true;
      const turn = await callRpc("turn/start", {
        threadId: activeThreadId,
        cwd,
        // thread/resume otherwise silently reuses the previous turn's settings.
        ...(model ? { model } : {}),
        ...(modeSettings ? { approvalPolicy: modeSettings.approvalPolicy, sandboxPolicy: modeSettings.sandboxPolicy } : {}),
        ...(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(effort) ? { effort } : {}),
        ...(["default", "priority", "ultrafast"].includes(serviceTier) ? { serviceTier } : {}),
        input: [{ type: "text", text: effectiveInputText }]
      });
      activeTurnId = turn?.turn?.id ?? turn?.turnId ?? turn?.id ?? null;
      markTurnSubmitted();
      if (cancelled && activeThreadId && activeTurnId) {
        try {
          transport.send({
            jsonrpc: "2.0",
            id: reqSeq++,
            method: "turn/interrupt",
            params: { threadId: activeThreadId, turnId: activeTurnId }
          });
        } catch {}
      }
      return await turnDone;
    } catch (err) {
      if (err?.code === "codex_cancelled") {
        return await turnDone;
      }
      throw err;
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
      await cleanup();
    }
  }

  interrupt(chatId) {
    const active = this.activeTurns.get(chatId);
    if (active) active.interrupt();
  }
}
