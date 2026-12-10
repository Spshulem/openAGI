// Clean-room Antigravity (`agy`) Direct Driver.
//
// - Strictly allowlists child environment keys via buildSafeChildEnv().
// - Supports injectable `transportFactory` for hermetic fixture tests without
//   requiring a live `agy` binary or external network call.
// - Uses boundary-aware StreamingSecretRedactor so split credentials never leak.
// - Propagates child spawn errors & premature exits, rejects `is_error: true`
//   result frames, captures native Antigravity conversation IDs
//   (`agy --conversation <id>`), and supports interrupt & process-group close.

import { spawn } from "node:child_process";
import readline from "node:readline";
import { redactCodingText, stripSecretFields } from "../redact.js";
import { StreamingSecretRedactor, buildSafeChildEnv } from "./codex-direct.js";
import { resolveHarnessBinary } from "./resolve-binary.js";

export const MAX_INLINE_PROMPT_BYTES = 32 * 1024;

export function buildAntigravitySpawnArgs({
  sessionId = null,
  model = null,
  effort = null,
  mode = "accept-edits",
  text = null,
  useStdin = false
} = {}) {
  const args = [
    "--output-format", "stream-json"
  ];
  const spillToStdin = Boolean(
    useStdin || (typeof text === "string" && Buffer.byteLength(text, "utf8") >= MAX_INLINE_PROMPT_BYTES)
  );
  if (spillToStdin) {
    args.push("--input-format", "stream-json");
  }
  if (sessionId) args.push("--conversation", String(sessionId));
  if (model) args.push("--model", String(model));
  if (effort) args.push("--effort", String(effort));
  const resolvedMode = mode === undefined ? "accept-edits" : mode;
  if (typeof resolvedMode === "string" && resolvedMode.trim()) {
    args.push("--mode", resolvedMode.trim());
  }
  // In real `agy`, `--print` takes the prompt string as its argument (`--print <prompt>`).
  // Placing `--print` before `--output-format` makes `agy` treat "--output-format" as the
  // prompt and exit with code 2. Put `--print` last with the prompt text, unless the prompt
  // is oversized (>=32KB) and travels over stdin via `--input-format stream-json` to avoid E2BIG.
  if (!spillToStdin && typeof text === "string") {
    args.push("--print", text);
  }
  return args;
}

function defaultSpawnAntigravityTransport({
  cwd,
  env,
  binary = "agy",
  sessionId = null,
  text = "",
  model = null,
  effort = null,
  mode = "accept-edits"
}) {
  const promptText = String(text ?? "");
  const useStdin = Buffer.byteLength(promptText, "utf8") >= MAX_INLINE_PROMPT_BYTES;
  const args = buildAntigravitySpawnArgs({
    sessionId,
    model,
    effort,
    mode,
    text: useStdin ? null : promptText,
    useStdin
  });
  const useProcessGroup = process.platform !== "win32";
  const resolvedBinary = resolveHarnessBinary(binary, env);

  const child = spawn(resolvedBinary, args, {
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
  child.on("close", (code, sig) => {
    exited = { code, sig, stderrTail: stderrTail.trim() };
    for (const fn of exitListeners) fn(code, sig, exited.stderrTail);
  });

  const writeStdinLine = (payload) => {
    if (!child.stdin?.writable || child.stdin.destroyed) return;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) emitError(err);
      });
    } catch (err) {
      emitError(err);
    }
  };

  // For oversized prompts (>=32KB), deliver over stdin NDJSON (`--input-format stream-json`)
  // so spawn never hits Linux ARG_MAX / E2BIG; then close stdin so the CLI exits cleanly.
  if (useStdin) {
    writeStdinLine({
      type: "user",
      message: { role: "user", content: promptText },
      session_id: sessionId ?? ""
    });
  }
  try { child.stdin?.end?.(); } catch {}

  return {
    send(msg) {
      writeStdinLine(msg);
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
    interrupt() {
      signalTree("SIGINT");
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

function extractFrameSessionId(msg) {
  const raw = msg?.conversationId
    ?? msg?.conversation_id
    ?? msg?.session_id
    ?? msg?.sessionId
    ?? msg?.conversation?.id
    ?? msg?.step_update?.conversation_id
    ?? msg?.step_update?.conversationId
    ?? msg?.result?.conversation_id
    ?? msg?.result?.conversationId
    ?? msg?.data?.conversationId
    ?? null;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export class AntigravityDirectDriver {
  constructor({
    binary = "agy",
    transportFactory = defaultSpawnAntigravityTransport,
    env = process.env,
    killGraceMs = 1500
  } = {}) {
    this.binary = binary;
    this.transportFactory = transportFactory;
    this.env = env;
    this.killGraceMs = killGraceMs;
    this.activeTurns = new Map();
  }

  async runTurn({
    chatId,
    cwd,
    text,
    sessionId = null,
    threadId = null,
    model = null,
    effort = null,
    mode = "accept-edits",
    signal = null,
    onDelta = () => {},
    onSession = () => {},
    onPromptSubmitted = () => {}
  }) {
    const initialSessionId = sessionId ?? threadId ?? null;
    if (signal?.aborted) {
      return {
        text: "",
        nativeSessionId: initialSessionId,
        resumeCommand: initialSessionId ? `agy --conversation ${initialSessionId}` : null,
        interrupted: true,
        promptSubmitted: false
      };
    }

    const transport = await this.transportFactory({
      cwd,
      env: buildSafeChildEnv(this.env),
      binary: this.binary,
      chatId,
      sessionId: initialSessionId,
      model,
      effort,
      mode,
      text
    });

    const redactor = new StreamingSecretRedactor();
    const assistantMessages = [];
    const seenAssistantUuids = new Set();
    let activeSessionId = initialSessionId;
    let reportedSessionId = activeSessionId;
    const reportSessionId = (sid) => {
      if (sid && sid !== reportedSessionId) {
        reportedSessionId = sid;
        try { onSession(sid); } catch { /* ignore listener errors */ }
      }
    };
    let finished = false;
    let interrupted = Boolean(signal?.aborted);
    let promptConfirmed = false;
    const markPromptConfirmed = () => {
      if (promptConfirmed) return;
      promptConfirmed = true;
      try { onPromptSubmitted(); } catch { /* ignore listener errors */ }
    };
    let resolveTurn;
    let rejectTurn;
    const turnDone = new Promise((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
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
          unsubMsg?.();
          unsubErr?.();
          unsubExit?.();
          try { await transport.close?.({ killGraceMs: this.killGraceMs }); } catch {}
        })();
      }
      return cleanupPromise;
    };

    const unsubErr = transport.onError?.((err) => {
      if (finished) return;
      finished = true;
      const safeErr = redactCodingText(String(err?.message ?? err)).text;
      rejectTurn(new Error(`antigravity_spawn_error: ${safeErr}`));
    });

    const unsubMsg = transport.onMessage((msg) => {
      try {
        if (!msg || typeof msg !== "object" || finished) return;
        const frameSid = extractFrameSessionId(msg);
        if (frameSid) {
          activeSessionId = frameSid;
          markPromptConfirmed();
          reportSessionId(activeSessionId);
        }

        const msgType = String(msg.type ?? "").toLowerCase();
        const agyEvent = String(msg.event ?? "").toLowerCase();

        // Native `agy --output-format stream-json` frames use top-level `event`:
        //   {"event":"init","conversation_id":"...","init":{...}}
        //   {"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"...","state":"ACTIVE"|"DONE"}}
        //   {"event":"result","result":{"conversation_id":"...","status":"SUCCESS"|"ERROR","response":"...","error":"..."}}
        if (agyEvent === "init") {
          markPromptConfirmed();
          return;
        }
        if (agyEvent === "step_update" && msg.step_update && typeof msg.step_update === "object") {
          markPromptConfirmed();
          const step = msg.step_update;
          const stepType = String(step.step_type ?? "").toLowerCase();
          if (stepType === "agent_response" || stepType === "assistant" || stepType === "planner_response") {
            const chunk = typeof step.text_delta === "string"
              ? step.text_delta
              : (typeof step.text === "string" ? step.text : "");
            if (chunk) {
              const safeDelta = redactor.push(chunk);
              if (safeDelta) {
                onDelta({ delta: safeDelta, text: redactor.text(), sessionId: activeSessionId });
              }
            }
          }
          return;
        }
        if (agyEvent === "result" && msg.result && typeof msg.result === "object") {
          markPromptConfirmed();
          const r = msg.result;
          const status = String(r.status ?? "").toUpperCase();
          const finishedReason = String(r.finished_reason ?? "").toLowerCase();
          const isErr = status === "ERROR" || finishedReason === "error" || (typeof r.error === "string" && r.error.trim().length > 0);
          if (isErr) {
            finished = true;
            const errText = redactCodingText(String(r.error ?? r.message ?? status ?? "antigravity_turn_failed")).text;
            const err = new Error(errText || "antigravity_turn_failed");
            err.promptSubmitted = true;
            rejectTurn(err);
            return;
          }
          if (typeof r.response === "string" && r.response && !redactor.raw) {
            redactor.push(r.response);
          }
          const flushed = redactor.flush();
          if (flushed.delta) {
            onDelta({ delta: flushed.delta, text: flushed.text, sessionId: activeSessionId });
          }
          finished = true;
          resolveTurn({
            text: flushed.text,
            ...(assistantMessages.length > 0 ? { assistantMessages } : {}),
            nativeSessionId: activeSessionId,
            resumeCommand: activeSessionId ? `agy --conversation ${activeSessionId}` : null,
            interrupted: interrupted || r.interrupted === true,
            promptSubmitted: true
          });
          return;
        }

        if (["assistant", "planner_response", "stream_event", "delta", "content_block_delta", "text_delta", "result", "turn_completed", "done"].includes(msgType)) {
          markPromptConfirmed();
        }

        if (msgType === "stream_event" && (msg.event?.type === "content_block_delta" || msg.event?.type === "text_delta")) {
          const chunk = String(msg.event?.delta?.text ?? msg.event?.text ?? "");
          if (chunk) {
            const safeDelta = redactor.push(chunk);
            if (safeDelta) {
              onDelta({ delta: safeDelta, text: redactor.text(), sessionId: activeSessionId });
            }
          }
          return;
        }

        if (msgType === "delta" || msgType === "content_block_delta" || msgType === "text_delta") {
          const chunk = String(msg.delta?.text ?? msg.delta ?? msg.text ?? "");
          if (chunk) {
            const safeDelta = redactor.push(chunk);
            if (safeDelta) {
              onDelta({ delta: safeDelta, text: redactor.text(), sessionId: activeSessionId });
            }
          }
          return;
        }

        if (msgType === "assistant" || msgType === "planner_response") {
          const content = msg.message?.content ?? msg.content ?? msg.text ?? null;
          let assistantText = "";
          const extractedTools = [];
          if (typeof content === "string") {
            assistantText = content;
          } else if (Array.isArray(content)) {
            const textParts = [];
            for (const b of content) {
              if (!b || typeof b !== "object") continue;
              if (b.type === "text" && typeof b.text === "string") {
                textParts.push(b.text);
              } else if (b.type === "tool_use") {
                let safeInput = b.input ?? {};
                if (typeof safeInput === "string") {
                  try {
                    const parsed = JSON.parse(safeInput);
                    if (parsed && typeof parsed === "object") safeInput = stripSecretFields(parsed).value;
                  } catch { /* raw string redacted below */ }
                } else if (safeInput && typeof safeInput === "object") {
                  safeInput = stripSecretFields(safeInput).value;
                }
                const rawArgs = typeof safeInput === "string" ? safeInput : JSON.stringify(safeInput ?? {});
                extractedTools.push({
                  id: b.id ?? null,
                  name: String(b.name ?? "tool"),
                  argumentsPreview: redactCodingText(rawArgs).text.slice(0, 1000)
                });
              }
            }
            assistantText = textParts.join("");
          }
          const trimmedAssistant = assistantText.trim();
          if (trimmedAssistant || extractedTools.length > 0) {
            const msgUuid = typeof (msg.uuid ?? msg.id) === "string" && String(msg.uuid ?? msg.id).trim()
              ? String(msg.uuid ?? msg.id).trim()
              : null;
            if (!msgUuid || !seenAssistantUuids.has(msgUuid)) {
              if (msgUuid) seenAssistantUuids.add(msgUuid);
              assistantMessages.push({
                uuid: msgUuid,
                text: trimmedAssistant ? redactCodingText(trimmedAssistant).text : "",
                ...(extractedTools.length > 0 ? { toolCalls: extractedTools } : {}),
                ts: msg.timestamp ?? msg.ts ?? null
              });
            }
          }
          if (assistantText && !redactor.raw) {
            const safeDelta = redactor.push(assistantText);
            if (safeDelta) {
              onDelta({ delta: safeDelta, text: redactor.text(), sessionId: activeSessionId });
            }
          }
          return;
        }

        if (msgType === "result" || msgType === "turn_completed" || msgType === "done") {
          const isErrorResult = msg.is_error === true
            || String(msg.status ?? "").toLowerCase() === "error"
            || (typeof msg.subtype === "string" && msg.subtype.startsWith("error"));
          if (isErrorResult) {
            finished = true;
            const errText = redactCodingText(String(msg.result ?? msg.error ?? msg.message ?? msg.subtype ?? "antigravity_turn_failed")).text;
            const err = new Error(errText || "antigravity_turn_failed");
            err.promptSubmitted = true;
            rejectTurn(err);
            return;
          }
          const resultText = typeof msg.result === "string" ? msg.result : (typeof msg.text === "string" ? msg.text : null);
          if (resultText && !redactor.raw) {
            redactor.push(resultText);
          }
          const flushed = redactor.flush();
          if (flushed.delta) {
            onDelta({ delta: flushed.delta, text: flushed.text, sessionId: activeSessionId });
          }
          finished = true;
          resolveTurn({
            text: flushed.text,
            ...(assistantMessages.length > 0 ? { assistantMessages } : {}),
            nativeSessionId: activeSessionId,
            resumeCommand: activeSessionId ? `agy --conversation ${activeSessionId}` : null,
            interrupted: interrupted || msg.interrupted === true,
            promptSubmitted: true
          });
          return;
        }

        if (msgType === "error") {
          finished = true;
          const err = new Error(redactCodingText(String(msg.message ?? msg.error ?? "antigravity_turn_failed")).text);
          if (promptConfirmed) err.promptSubmitted = true;
          rejectTurn(err);
        }
      } catch (err) {
        if (finished) return;
        finished = true;
        try { transport.interrupt?.(); } catch {}
        const wrapped = err instanceof Error ? err : new Error(String(err));
        if (promptConfirmed) wrapped.promptSubmitted = true;
        rejectTurn(wrapped);
      }
    });

    const unsubExit = transport.onExit?.((code, sig, stderrTail) => {
      if (finished) return;
      finished = true;
      try {
        const flushed = redactor.flush();
        if (flushed.delta) {
          onDelta({ delta: flushed.delta, text: flushed.text, sessionId: activeSessionId });
        }
        if (code === 0 || interrupted) {
          resolveTurn({
            text: flushed.text,
            ...(assistantMessages.length > 0 ? { assistantMessages } : {}),
            nativeSessionId: activeSessionId,
            resumeCommand: activeSessionId ? `agy --conversation ${activeSessionId}` : null,
            interrupted,
            promptSubmitted: code === 0 ? true : promptConfirmed
          });
        } else {
          const safeStderr = stderrTail ? redactCodingText(String(stderrTail)).text : "";
          const detail = safeStderr ? ` (${safeStderr.slice(0, 160)})` : "";
          const err = new Error(`antigravity_exited_${code ?? sig ?? "unknown"}${detail}`);
          if (promptConfirmed) err.promptSubmitted = true;
          rejectTurn(err);
        }
      } catch (err) {
        rejectTurn(err instanceof Error ? err : new Error(String(err)));
      }
    });

    const onAbort = () => {
      if (finished) return;
      interrupted = true;
      try { transport.interrupt?.(); } catch {}
      if (!cancelTimer) {
        const grace = Math.max(50, Number(this.killGraceMs) || 1500);
        cancelTimer = setTimeout(async () => {
          cancelTimer = null;
          if (finished) return;
          try { await cleanup(); } catch {}
          if (finished) return;
          finished = true;
          const flushed = redactor.flush();
          if (flushed.delta) {
            try { onDelta({ delta: flushed.delta, text: flushed.text, sessionId: activeSessionId }); } catch {}
          }
          resolveTurn({
            text: flushed.text,
            ...(assistantMessages.length > 0 ? { assistantMessages } : {}),
            nativeSessionId: activeSessionId,
            resumeCommand: activeSessionId ? `agy --conversation ${activeSessionId}` : null,
            interrupted: true,
            promptSubmitted: promptConfirmed
          });
        }, grace);
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    this.activeTurns.set(chatId, { interrupt: onAbort });

    try {
      return await turnDone;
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
