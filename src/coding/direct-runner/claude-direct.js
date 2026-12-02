// Clean-room Claude Code Direct Driver.
//
// - Strictly allowlists child environment keys via buildSafeChildEnv().
// - Supports injectable `transportFactory` for hermetic fixture tests without
//   requiring a live `claude` binary or Anthropic API call.
// - Bridges interactive `canUseTool` permission prompts into OpenAGI's
//   CodingApprovalStore, streams deltas, supports mid-turn interrupt, and
//   captures native Claude session IDs so `claude --resume <id>` always works.

import { spawn } from "node:child_process";
import readline from "node:readline";
import { redactCodingText } from "../redact.js";
import { buildSafeChildEnv } from "./codex-direct.js";

function defaultSpawnClaudeTransport({ cwd, env, binary = "claude", sessionId = null, text = "", model = null }) {
  const args = ["-p", String(text ?? ""), "--output-format", "stream-json", "--verbose"];
  if (sessionId) args.push("--resume", sessionId);
  if (model) args.push("--model", model);

  const child = spawn(binary, args, {
    cwd,
    env: buildSafeChildEnv(env),
    stdio: ["pipe", "pipe", "pipe"]
  });
  const rl = readline.createInterface({ input: child.stdout });
  const listeners = new Set();
  const exitListeners = new Set();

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
  child.on("close", (code) => {
    for (const fn of exitListeners) fn(code);
  });

  return {
    send(msg) {
      if (child.stdin.writable) child.stdin.write(`${JSON.stringify(msg)}\n`);
    },
    onMessage(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onExit(fn) {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    },
    interrupt() {
      try { child.kill("SIGINT"); } catch {}
    },
    close() {
      rl.close();
      try { child.kill("SIGTERM"); } catch {}
    }
  };
}

export class ClaudeDirectDriver {
  constructor({
    binary = "claude",
    transportFactory = defaultSpawnClaudeTransport,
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
    sessionId = null,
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
      sessionId,
      model,
      text
    });

    let activeSessionId = sessionId ?? null;
    let accumulatedText = "";
    let finished = false;
    let interrupted = false;
    let resolveTurn;
    let rejectTurn;
    const turnDone = new Promise((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });

    const cleanup = () => {
      this.activeTurns.delete(chatId);
      unsubMsg?.();
      unsubExit?.();
      try { transport.close?.(); } catch {}
    };

    const unsubMsg = transport.onMessage(async (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.session_id) activeSessionId = msg.session_id;
      if (msg.sessionId) activeSessionId = msg.sessionId;

      if (msg.type === "can_use_tool" || msg.type === "permission_request") {
        let decision = "deny";
        let behavior = "deny";
        try {
          if (typeof onApproval === "function") {
            const res = await onApproval({
              kind: msg.kind ?? "tool",
              title: msg.title ?? `Claude tool: ${msg.toolName ?? "tool"}`,
              command: msg.command ?? msg.input?.command ?? null,
              filePath: msg.filePath ?? msg.input?.file_path ?? null,
              diffPreview: msg.diffPreview ?? null,
              options: msg.options ?? ["approve", "deny"]
            });
            decision = res?.decision ?? "deny";
            behavior = (decision === "approve" || decision === "allow") ? "allow" : "deny";
          }
        } catch {
          decision = "deny";
          behavior = "deny";
        }
        transport.send?.({
          type: "can_use_tool_response",
          requestId: msg.requestId ?? msg.id ?? null,
          behavior,
          decision
        });
        return;
      }

      if (msg.type === "delta" || msg.type === "content_block_delta") {
        const chunk = String(msg.delta?.text ?? msg.text ?? "");
        if (chunk) {
          const safe = redactCodingText(chunk).text;
          accumulatedText += safe;
          onDelta({ delta: safe, text: accumulatedText, sessionId: activeSessionId });
        }
        return;
      }

      if (msg.type === "assistant" && typeof msg.message?.content === "string") {
        const safe = redactCodingText(msg.message.content).text;
        accumulatedText += safe;
        onDelta({ delta: safe, text: accumulatedText, sessionId: activeSessionId });
        return;
      }

      if (msg.type === "result") {
        if (typeof msg.result === "string" && !accumulatedText) {
          accumulatedText = redactCodingText(msg.result).text;
        }
        finished = true;
        resolveTurn({
          text: accumulatedText,
          nativeSessionId: activeSessionId,
          resumeCommand: activeSessionId ? `claude --resume ${activeSessionId}` : null,
          interrupted: interrupted || msg.interrupted === true
        });
        return;
      }

      if (msg.type === "error") {
        finished = true;
        rejectTurn(new Error(msg.message || "claude_turn_failed"));
      }
    });

    const unsubExit = transport.onExit?.((code) => {
      if (finished) return;
      finished = true;
      if (code === 0 || interrupted) {
        resolveTurn({
          text: accumulatedText,
          nativeSessionId: activeSessionId,
          resumeCommand: activeSessionId ? `claude --resume ${activeSessionId}` : null,
          interrupted
        });
      } else {
        rejectTurn(new Error(`claude_exited_${code}`));
      }
    });

    const onAbort = () => {
      if (finished) return;
      interrupted = true;
      try { transport.interrupt?.(); } catch {}
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    this.activeTurns.set(chatId, { interrupt: onAbort });

    try {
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
