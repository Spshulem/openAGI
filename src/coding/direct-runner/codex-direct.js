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
import { redactCodingText } from "../redact.js";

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
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CONFIG_DIR",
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
  return out;
}

// Boundary-aware streaming secret redactor: buffers a lookbehind tail (and any
// unclosed PEM private-key block) so tokens split across chunk boundaries
// (e.g., "sk-" + "abcdefgh...") are redacted BEFORE any characters are emitted.
export class StreamingSecretRedactor {
  constructor({ holdbackChars = 128 } = {}) {
    this.holdbackChars = holdbackChars;
    this.raw = "";
    this.emittedText = "";
  }

  push(chunk) {
    const str = String(chunk ?? "");
    if (!str) return "";
    this.raw += str;
    const redacted = redactCodingText(this.raw).text;

    // Never emit past an unclosed PEM header until END marker or flush().
    const beginIdx = redacted.lastIndexOf("-----BEGIN ");
    const endIdx = redacted.lastIndexOf("-----END ");
    let safeEnd;
    if (beginIdx >= 0 && beginIdx > endIdx) {
      safeEnd = beginIdx;
    } else {
      safeEnd = Math.max(0, redacted.length - this.holdbackChars);
    }

    if (safeEnd <= this.emittedText.length) return "";
    const delta = redacted.slice(this.emittedText.length, safeEnd);
    this.emittedText = redacted.slice(0, safeEnd);
    return delta;
  }

  flush() {
    const redacted = redactCodingText(this.raw).text;
    const delta = redacted.length > this.emittedText.length
      ? redacted.slice(this.emittedText.length)
      : "";
    this.emittedText = redacted;
    return { delta, text: redacted };
  }

  text() {
    return this.emittedText;
  }
}

function defaultSpawnCodexTransport({ cwd, env, binary = "codex" }) {
  const child = spawn(binary, ["app-server"], {
    cwd,
    env: buildSafeChildEnv(env),
    stdio: ["pipe", "pipe", "pipe"]
  });
  const rl = readline.createInterface({ input: child.stdout });
  const listeners = new Set();
  const errorListeners = new Set();
  const exitListeners = new Set();
  let stderrTail = "";

  child.stderr?.on("data", (buf) => {
    if (stderrTail.length < 2048) stderrTail += buf.toString("utf8");
  });
  child.on("error", (err) => {
    for (const fn of errorListeners) fn(err);
  });
  child.on("close", (code, sig) => {
    for (const fn of exitListeners) fn(code, sig, stderrTail.trim());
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
      if (child.stdin?.writable) {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      }
    },
    onMessage(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onError(fn) {
      errorListeners.add(fn);
      return () => errorListeners.delete(fn);
    },
    onExit(fn) {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    },
    close() {
      rl.close();
      try { child.kill("SIGTERM"); } catch {}
    }
  };
}

export class CodexDirectDriver {
  constructor({
    binary = "codex",
    transportFactory = defaultSpawnCodexTransport,
    env = process.env
  } = {}) {
    this.binary = binary;
    this.transportFactory = transportFactory;
    this.env = env;
    this.activeTurns = new Map();
  }

  async runTurn({
    chatId,
    cwd,
    text,
    threadId = null,
    model = null,
    signal = null,
    onDelta = () => {},
    onApproval = null
  }) {
    if (signal?.aborted) {
      return {
        text: "",
        nativeSessionId: threadId ?? null,
        resumeCommand: threadId ? `codex resume ${threadId}` : null,
        interrupted: true,
        turnId: null
      };
    }

    const transport = await this.transportFactory({
      cwd,
      env: buildSafeChildEnv(this.env),
      binary: this.binary,
      chatId,
      threadId,
      model
    });

    let reqSeq = 1;
    const pendingRpc = new Map();
    const redactor = new StreamingSecretRedactor();
    let activeThreadId = threadId ?? null;
    let activeTurnId = null;
    let turnSubmitted = false;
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

    const unsubErr = transport.onError?.((err) => {
      failAll(new Error(`codex_spawn_error: ${err?.message ?? err}`));
    });
    const unsubExit = transport.onExit?.((code, sig, stderrTail) => {
      if (finished) return;
      const detail = stderrTail ? ` (${stderrTail.slice(0, 160)})` : "";
      failAll(new Error(`codex_exited_prematurely: code=${code ?? "null"} sig=${sig ?? "none"}${detail}`));
    });

    const cleanup = () => {
      this.activeTurns.delete(chatId);
      unsubscribe?.();
      unsubErr?.();
      unsubExit?.();
      try { transport.close?.(); } catch {}
    };

    const unsubscribe = transport.onMessage(async (msg) => {
      if (!msg || typeof msg !== "object") return;

      // JSON-RPC response to our outgoing request
      if (msg.id != null && !msg.method && pendingRpc.has(msg.id)) {
        const entry = pendingRpc.get(msg.id);
        pendingRpc.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || "codex_rpc_error"));
        else entry.resolve(msg.result);
        return;
      }

      // Server-initiated approval request
      if (msg.id != null && (msg.method === "approval/request" || msg.method === "execCommandApproval")) {
        let approved = false;
        let decision = "deny";
        try {
          if (typeof onApproval === "function") {
            const res = await onApproval({
              kind: msg.params?.kind ?? "tool",
              title: msg.params?.title ?? msg.params?.command ?? "Codex tool approval",
              command: msg.params?.command ?? null,
              filePath: msg.params?.filePath ?? null,
              diffPreview: msg.params?.diffPreview ?? null,
              options: msg.params?.options ?? ["approve", "deny"]
            });
            decision = res?.decision ?? "deny";
            approved = decision === "approve" || decision === "allow";
          }
        } catch {
          approved = false;
          decision = "deny";
        }
        transport.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { approved, decision }
        });
        return;
      }

      // Streaming notifications (boundary-aware redaction!)
      if (msg.method === "turn/delta" || msg.method === "item/agentMessage/delta") {
        const chunk = String(msg.params?.delta ?? msg.params?.text ?? "");
        if (chunk) {
          const safeDelta = redactor.push(chunk);
          if (safeDelta) {
            onDelta({ delta: safeDelta, text: redactor.text(), threadId: activeThreadId, turnId: activeTurnId });
          }
        }
        return;
      }

      if (msg.method === "turn/completed") {
        if (msg.params?.threadId) activeThreadId = msg.params.threadId;
        if (msg.params?.text && !redactor.raw) {
          redactor.push(String(msg.params.text));
        }
        const flushed = redactor.flush();
        if (flushed.delta) {
          onDelta({ delta: flushed.delta, text: flushed.text, threadId: activeThreadId, turnId: activeTurnId });
        }
        finished = true;
        resolveTurn({
          text: flushed.text,
          nativeSessionId: activeThreadId,
          resumeCommand: activeThreadId ? `codex resume ${activeThreadId}` : null,
          interrupted: cancelled || msg.params?.interrupted === true,
          turnId: activeTurnId
        });
        return;
      }

      if (msg.method === "turn/error") {
        failAll(new Error(msg.params?.message || "codex_turn_failed"));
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
          turnId: null
        };
      }
      if (!activeThreadId) {
        const started = await callRpc("thread/start", { cwd, ...(model ? { model } : {}) });
        activeThreadId = started?.threadId ?? started?.thread?.id ?? null;
      } else {
        await callRpc("thread/resume", { threadId: activeThreadId, cwd });
      }
      if (cancelled) {
        finished = true;
        return {
          text: "",
          nativeSessionId: activeThreadId,
          resumeCommand: activeThreadId ? `codex resume ${activeThreadId}` : null,
          interrupted: true,
          turnId: null
        };
      }
      turnSubmitted = true;
      const turn = await callRpc("turn/start", {
        threadId: activeThreadId,
        cwd,
        input: [{ type: "text", text: String(text ?? "") }]
      });
      activeTurnId = turn?.turnId ?? turn?.id ?? null;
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
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
      cleanup();
    }
  }

  interrupt(chatId) {
    const active = this.activeTurns.get(chatId);
    if (active) active.interrupt();
  }
}
