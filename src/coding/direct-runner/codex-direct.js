// Clean-room Codex Direct Driver (`codex app-server` JSON-RPC over stdio).
//
// - Strictly allowlists child environment keys so host daemon secrets never leak.
// - Supports injectable `transportFactory` for hermetic fixture tests without
//   requiring a live `codex` binary.
// - Streams assistant deltas, bridges interactive tool approvals into
//   OpenAGI's CodingApprovalStore, supports mid-turn interrupt, and captures the
//   native Codex `threadId` so `codex resume <threadId>` always remains reversible.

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

function defaultSpawnCodexTransport({ cwd, env, binary = "codex" }) {
  const child = spawn(binary, ["app-server"], {
    cwd,
    env: buildSafeChildEnv(env),
    stdio: ["pipe", "pipe", "pipe"]
  });
  const rl = readline.createInterface({ input: child.stdout });
  const listeners = new Set();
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
      if (child.stdin.writable) {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      }
    },
    onMessage(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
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
    const callRpc = (method, params) => new Promise((resolve, reject) => {
      const id = reqSeq++;
      pendingRpc.set(id, { resolve, reject });
      transport.send({ jsonrpc: "2.0", id, method, params });
    });

    let activeThreadId = threadId ?? null;
    let activeTurnId = null;
    let accumulatedText = "";
    let finished = false;
    let resolveTurn;
    let rejectTurn;
    const turnDone = new Promise((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });

    const cleanup = () => {
      this.activeTurns.delete(chatId);
      unsubscribe?.();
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

      // Streaming notifications
      if (msg.method === "turn/delta" || msg.method === "item/agentMessage/delta") {
        const chunk = String(msg.params?.delta ?? msg.params?.text ?? "");
        if (chunk) {
          const safe = redactCodingText(chunk).text;
          accumulatedText += safe;
          onDelta({ delta: safe, text: accumulatedText, threadId: activeThreadId, turnId: activeTurnId });
        }
        return;
      }

      if (msg.method === "turn/completed") {
        if (msg.params?.threadId) activeThreadId = msg.params.threadId;
        if (msg.params?.text && !accumulatedText) {
          accumulatedText = redactCodingText(String(msg.params.text)).text;
        }
        finished = true;
        resolveTurn({
          text: accumulatedText,
          nativeSessionId: activeThreadId,
          resumeCommand: activeThreadId ? `codex resume ${activeThreadId}` : null,
          interrupted: msg.params?.interrupted === true,
          turnId: activeTurnId
        });
        return;
      }

      if (msg.method === "turn/error") {
        finished = true;
        rejectTurn(new Error(msg.params?.message || "codex_turn_failed"));
      }
    });

    const onAbort = () => {
      if (finished) return;
      try {
        transport.send({
          jsonrpc: "2.0",
          id: reqSeq++,
          method: "turn/interrupt",
          params: { threadId: activeThreadId, turnId: activeTurnId }
        });
      } catch {}
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    this.activeTurns.set(chatId, { interrupt: onAbort });

    try {
      await callRpc("initialize", { clientInfo: { name: "openagi-direct", version: "0.1.0" } });
      if (!activeThreadId) {
        const started = await callRpc("thread/start", { cwd, ...(model ? { model } : {}) });
        activeThreadId = started?.threadId ?? started?.thread?.id ?? null;
      } else {
        await callRpc("thread/resume", { threadId: activeThreadId, cwd });
      }
      const turn = await callRpc("turn/start", {
        threadId: activeThreadId,
        cwd,
        input: [{ type: "text", text: String(text ?? "") }]
      });
      activeTurnId = turn?.turnId ?? turn?.id ?? null;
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
