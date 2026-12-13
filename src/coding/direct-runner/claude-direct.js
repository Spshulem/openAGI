// Clean-room Claude Code Direct Driver.
//
// - Strictly allowlists child environment keys via buildSafeChildEnv().
// - Supports injectable `transportFactory` for hermetic fixture tests without
//   requiring a live `claude` binary or Anthropic API call.
// - Uses boundary-aware StreamingSecretRedactor so split credentials never leak.
// - Propagates child spawn errors & premature exits, rejects `is_error: true`
//   result frames, bridges interactive `canUseTool` approvals, and captures
//   native Claude session IDs (`claude --resume <id>`).

import { spawn } from "node:child_process";
import readline from "node:readline";
import { buildPaseoPermissionResponse } from "../paseo-stream.js";
import { redactCodingText, stripSecretFields } from "../redact.js";
import { StreamingSecretRedactor, buildSafeChildEnv } from "./codex-direct.js";
import { resolveHarnessBinary } from "./resolve-binary.js";

export function buildClaudeSpawnArgs({ sessionId = null, model = null } = {}) {
  const args = [
    "--print",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-prompt-tool", "stdio"
  ];
  if (sessionId) args.push("--resume", sessionId);
  if (model) args.push("--model", model);
  return args;
}

function defaultSpawnClaudeTransport({ cwd, env, binary = "claude", sessionId = null, text = "", model = null }) {
  const args = buildClaudeSpawnArgs({ sessionId, model });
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

  writeStdinLine({
    type: "user",
    message: { role: "user", content: String(text ?? "") },
    parent_tool_use_id: null,
    session_id: sessionId ?? ""
  });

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
          // Even after the parent exits, keep signaling/waiting until any
          // tool subprocesses in the process group have also terminated.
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

const TOOL_ACTIVITY_TYPES = new Set(["tool_use", "tool_result", "server_tool_use"]);

function hasToolActivity(msg) {
  const event = msg.event ?? msg;
  return Boolean(msg.parent_tool_use_id || msg.tool_use_result != null
    || msg.type === "can_use_tool" || msg.type === "permission_request"
    || (msg.type === "control_request" && msg.request?.subtype === "can_use_tool")
    || (event.type === "content_block_start" && TOOL_ACTIVITY_TYPES.has(event.content_block?.type))
    || (event.type === "content_block_delta" && event.delta?.type === "input_json_delta")
    || (Array.isArray(msg.message?.content) && msg.message.content.some(block => TOOL_ACTIVITY_TYPES.has(block?.type))));
}

export class ClaudeDirectDriver {
  constructor({
    binary = "claude",
    transportFactory = defaultSpawnClaudeTransport,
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
    model = null,
    signal = null,
    onDelta = () => {},
    onApproval = null,
    onSession = () => {},
    onPromptSubmitted = () => {}
  }) {
    if (signal?.aborted) {
      return {
        text: "",
        nativeSessionId: sessionId ?? null,
        resumeCommand: sessionId ? `claude --resume ${sessionId}` : null,
        interrupted: true,
        promptSubmitted: false
      };
    }

    const transport = await this.transportFactory({
      cwd,
      env: buildSafeChildEnv(this.env),
      binary: this.binary,
      chatId,
      sessionId,
      model,
      text
    });

    const redactor = new StreamingSecretRedactor();
    const assistantMessages = [];
    const seenAssistantUuids = new Set();
    let activeSessionId = sessionId ?? null;
    let reportedSessionId = activeSessionId;
    const reportSessionId = (sid) => {
      if (sid && sid !== reportedSessionId) {
        reportedSessionId = sid;
        try { onSession(sid); } catch { /* ignore listener errors */ }
      }
    };
    let finished = false;
    let toolActivityObserved = false;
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
      rejectTurn(new Error(`claude_spawn_error: ${safeErr}`));
    });

    const unsubMsg = transport.onMessage(async (msg) => {
      try {
      if (!msg || typeof msg !== "object" || finished) return;
      // Tool-only turns can execute without producing a text delta. Remember
      // activity even if the final error discards the collected tool history.
      toolActivityObserved ||= hasToolActivity(msg);
      if (msg.session_id) {
        activeSessionId = msg.session_id;
        markPromptConfirmed();
        reportSessionId(activeSessionId);
      }
      if (msg.sessionId) {
        activeSessionId = msg.sessionId;
        markPromptConfirmed();
        reportSessionId(activeSessionId);
      }
      if (msg.type === "assistant" || msg.type === "stream_event" || msg.type === "control_request" || msg.type === "can_use_tool" || msg.type === "result") {
        markPromptConfirmed();
      }

      // Official Claude Agent SDK bidirectional control protocol:
      // { type: "control_request", request_id, request: { subtype: "can_use_tool", tool_name, input } }
      if (msg.type === "control_request" && msg.request?.subtype === "can_use_tool") {
        const reqId = msg.request_id ?? msg.id ?? null;
        const toolName = String(msg.request.tool_name ?? "tool");
        const toolInput = msg.request.input && typeof msg.request.input === "object" ? msg.request.input : {};
        const rawQuestions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
        const isQuestion = toolName === "AskUserQuestion" || rawQuestions.length > 0;
        const questions = rawQuestions
          .filter((q) => q && typeof q === "object")
          .slice(0, 8)
          .map((q, idx) => ({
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
            multiSelect: Boolean(q.multiSelect)
          }));
        const cardTitle = isQuestion
          ? (questions[0]?.question || questions[0]?.header || "Claude question")
          : `Claude tool: ${toolName}`;
        const cardOptions = isQuestion && questions.length === 1 && questions[0].options.length > 0
          ? questions[0].options.map((o) => o.label)
          : ["approve", "deny"];

        let approvalRes = null;
        try {
          if (typeof onApproval === "function") {
            approvalRes = await onApproval({
              kind: isQuestion ? "question" : "tool",
              title: cardTitle,
              command: typeof toolInput.command === "string" ? toolInput.command : null,
              filePath: typeof toolInput.file_path === "string"
                ? toolInput.file_path
                : (typeof toolInput.path === "string" ? toolInput.path : null),
              diffPreview: null,
              options: cardOptions,
              ...(questions.length > 0 ? { questions } : {})
            });
          }
        } catch {
          approvalRes = null;
        }
        let controlPayload;
        if (isQuestion) {
          try {
            const built = buildPaseoPermissionResponse(
              { kind: "question", input: toolInput },
              { decision: approvalRes?.decision ?? "deny", answer: approvalRes?.answer }
            );
            controlPayload = built.behavior === "allow"
              ? {
                  behavior: "allow",
                  updatedInput: { ...toolInput, answers: built.updatedInput?.answers ?? {} }
                }
              : { behavior: "deny", message: "Denied by user in OpenAGI" };
          } catch {
            controlPayload = { behavior: "deny", message: "Incomplete answer from OpenAGI" };
          }
        } else {
          const dec = approvalRes?.decision ?? "deny";
          const approved = dec === "approve" || dec === "allow" || dec === "accept";
          controlPayload = approved
            ? { behavior: "allow", updatedInput: toolInput }
            : { behavior: "deny", message: "Denied by user in OpenAGI" };
        }
        transport.send?.({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: reqId,
            response: controlPayload
          }
        });
        return;
      }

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

      if (msg.type === "stream_event" && msg.event?.type === "content_block_delta") {
        const chunk = String(msg.event?.delta?.text ?? "");
        if (chunk) {
          const safeDelta = redactor.push(chunk);
          if (safeDelta) {
            onDelta({ delta: safeDelta, text: redactor.text(), sessionId: activeSessionId });
          }
        }
        return;
      }

      if (msg.type === "delta" || msg.type === "content_block_delta") {
        const chunk = String(msg.delta?.text ?? msg.text ?? "");
        if (chunk) {
          const safeDelta = redactor.push(chunk);
          if (safeDelta) {
            onDelta({ delta: safeDelta, text: redactor.text(), sessionId: activeSessionId });
          }
        }
        return;
      }

      if (msg.type === "assistant" && msg.message?.content != null) {
        let assistantText = "";
        const extractedTools = [];
        if (typeof msg.message.content === "string") {
          assistantText = msg.message.content;
        } else if (Array.isArray(msg.message.content)) {
          const textParts = [];
          for (const b of msg.message.content) {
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
          const msgUuid = typeof msg.uuid === "string" && msg.uuid.trim() ? msg.uuid.trim() : null;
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

      if (msg.type === "result") {
        const isErrorResult = msg.is_error === true
          || (typeof msg.subtype === "string" && msg.subtype.startsWith("error"));
        if (isErrorResult) {
          finished = true;
          const errText = redactCodingText(String(msg.result ?? msg.error ?? msg.subtype ?? "claude_turn_failed")).text;
          const err = new Error(errText || "claude_turn_failed");
          err.promptSubmitted = true;
          err.toolActivityObserved = toolActivityObserved;
          rejectTurn(err);
          return;
        }
        if (typeof msg.result === "string" && !redactor.raw) {
          redactor.push(msg.result);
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
          resumeCommand: activeSessionId ? `claude --resume ${activeSessionId}` : null,
          interrupted: interrupted || msg.interrupted === true,
          promptSubmitted: true
        });
        return;
      }

      if (msg.type === "error") {
        finished = true;
        const err = new Error(redactCodingText(String(msg.message || "claude_turn_failed")).text);
        if (promptConfirmed) err.promptSubmitted = true;
        err.toolActivityObserved = toolActivityObserved;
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
            resumeCommand: activeSessionId ? `claude --resume ${activeSessionId}` : null,
            interrupted,
            promptSubmitted: code === 0 ? true : promptConfirmed
          });
        } else {
          const safeStderr = stderrTail ? redactCodingText(String(stderrTail)).text : "";
          const detail = safeStderr ? ` (${safeStderr.slice(0, 160)})` : "";
          const err = new Error(`claude_exited_${code ?? sig ?? "unknown"}${detail}`);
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
          // Child ignored SIGINT or stalled without exiting: escalate to full
          // process-group termination and await confirmed shutdown before settling.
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
            resumeCommand: activeSessionId ? `claude --resume ${activeSessionId}` : null,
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
    } catch (err) {
      if (toolActivityObserved) err.toolActivityObserved = true;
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
