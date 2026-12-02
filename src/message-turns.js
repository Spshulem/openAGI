// A phone that loses its /message stream (backgrounded, locked, network
// drop) must be able to send the same turn again without running it twice,
// and to see whether a turn it cannot hear any more is still running.
//
// The client names each turn with its own request id. While that turn runs,
// LiveTurns holds it, so a repeat of the same id attaches to it instead of
// starting another. Once it has ended, its user record and terminal assistant
// record (both carry metadata.requestId) say how it ended, so a repeat
// replays that outcome. Neither path calls the model again.
//
// The owner can also stop a running turn to send a correction first
// (`interruptTurn`). That aborts the turn's signal; AgentHost stops before
// the next model hop or tool call. A tool already running is not cancelled
// and nothing is rolled back: the answer says whether the turn has stopped
// yet, so no client ever reports an interrupt that did not happen.

const STAGE = /^[a-z_-]{1,40}$/;
const TOOL = /^[\w.:-]{1,100}$/;

// The abort reason for an owner's interrupt. AgentHost reads it off the
// signal (not off whatever error a provider threw while aborting) to record
// the turn as stopped rather than failed.
export const OWNER_INTERRUPTED = "OWNER_INTERRUPTED";
export function ownerInterruptReason() {
  const error = new Error("Stopped by the owner to send a new message.");
  error.name = "AbortError";
  error.code = OWNER_INTERRUPTED;
  return error;
}
export function isOwnerInterrupt(signal) {
  return Boolean(signal?.aborted && signal.reason?.code === OWNER_INTERRUPTED);
}

// What the owner reads where a stopped reply would be (agent-failure.js
// PUBLIC_FAILURES.stopped says the same).
export const STOPPED_TEXT = "Stopped so your next message could go first. Anything already under way may have finished; nothing was undone.";

// The signal a running tool sees. An owner interrupt stops the turn before
// its next model call or tool, never the action already running: a typing
// or paste computer action must finish, and its approval must survive. Any
// other abort (a cancelled G2 request, shutdown) still reaches the tool.
const toolSignals = new WeakMap();
export function toolSignal(signal) {
  if (!signal || typeof signal.addEventListener !== "function") return signal;
  if (isOwnerInterrupt(signal)) return new AbortController().signal;
  if (signal.aborted) return signal;
  let derived = toolSignals.get(signal);
  if (!derived) {
    const controller = new AbortController();
    signal.addEventListener("abort", () => { if (!isOwnerInterrupt(signal)) controller.abort(signal.reason); }, { once: true });
    derived = controller.signal;
    toolSignals.set(signal, derived);
  }
  return derived;
}

// Owner-stopped turns, remembered in memory so a repeat of the id (a second
// interrupt, a resend after a dropped stream) replays the stop instead of
// running a message the owner replaced. A turn stopped while it still waited
// behind another has no stored records until its slot comes (AgentHost then
// writes them), so this covers that gap. Bounded; oldest go first.
const STOPPED_LIMIT = 500;
const STOPPED_TTL_MS = 6 * 60 * 60 * 1000;

// How often one session's devices hear that a running turn changed stage or
// tool, at most: a burst of tool calls is one update, the last one included.
const CHANGE_NOTIFY_MS = 1_500;
// While a turn only streams text, how often devices hear it is still moving.
const TEXT_HEARTBEAT_MS = 60_000;

export class LiveTurns {
  // onChange(sessionId): a running turn's stage or tool changed (throttled
  // per session), so devices showing it reload its status.
  constructor({ now = () => Date.now(), onChange = null, notifyMs = CHANGE_NOTIFY_MS } = {}) {
    this.turns = new Map();
    this.stopped = new Map();
    this.now = now;
    this.onChange = typeof onChange === "function" ? onChange : null;
    this.notifyMs = notifyMs;
    this.notifyState = new Map();
  }

  // Throttled: the first change goes out now, later ones in the window
  // collapse into one trailing notice.
  notify(sessionId) {
    if (!this.onChange) return;
    const state = this.notifyState.get(sessionId) ?? { last: 0, timer: null };
    this.notifyState.set(sessionId, state);
    const fire = () => {
      state.last = this.now();
      state.timer = null;
      try { this.onChange(sessionId); } catch { /* a listener must not stop the turn */ }
    };
    if (state.timer) return;
    const wait = state.last + this.notifyMs - this.now();
    if (wait <= 0) { fire(); return; }
    state.timer = setTimeout(fire, wait);
    state.timer.unref?.();
  }

  markStopped(sessionId, requestId) {
    const key = LiveTurns.key(sessionId, requestId);
    this.stopped.delete(key);
    this.stopped.set(key, this.now());
    while (this.stopped.size > STOPPED_LIMIT) this.stopped.delete(this.stopped.keys().next().value);
  }

  wasStopped(sessionId, requestId) {
    const key = LiveTurns.key(sessionId, requestId);
    const at = this.stopped.get(key);
    if (at === undefined) return false;
    if (this.now() - at > STOPPED_TTL_MS) { this.stopped.delete(key); return false; }
    return true;
  }

  // The same shape storedTurn returns for a failed turn, for a stop main
  // remembers but has not stored yet.
  stoppedTurn(store, sessionId, requestId) {
    if (!this.wasStopped(sessionId, requestId)) return null;
    let messageCount = 0;
    try { messageCount = store?.getSession?.(sessionId)?.messages?.length ?? 0; } catch { /* count is advisory */ }
    return { status: "failed", sessionId, messageCount, code: "stopped", message: { content: STOPPED_TEXT } };
  }

  static key(sessionId, requestId) {
    return `${sessionId}\u0000${requestId}`;
  }

  get(sessionId, requestId) {
    return this.turns.get(LiveTurns.key(sessionId, requestId)) ?? null;
  }

  // The turns still running in one session, for its history response.
  // startedAt: when main took the message (it may have waited in the queue
  // first). runningSince: when it actually began running. updatedAt: its
  // last progress (a stage or tool change). tool: the action running now.
  // Together they let a device say "working · using X · 2 min" and tell a
  // long tool from a turn that stopped moving.
  list(sessionId) {
    return [...this.turns.values()]
      .filter((turn) => turn.sessionId === sessionId)
      .map(({ requestId, stage, startedAt, runningSince, updatedAt, tool }) => ({
        requestId, stage, startedAt,
        ...(runningSince ? { runningSince } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        ...(tool ? { tool } : {})
      }));
  }

  // Runs start(hooks) as the one live turn for this id. `listener` is
  // subscribed before start runs, so the caller hears even a synchronous
  // first progress event. The turn leaves the registry once it settles.
  run(sessionId, requestId, start, listener = null) {
    const key = LiveTurns.key(sessionId, requestId);
    const controller = new AbortController();
    const createdAt = new Date(this.now()).toISOString();
    const turn = {
      sessionId, requestId, stage: "queued", tool: null, startedAt: createdAt,
      runningSince: null, updatedAt: createdAt,
      listeners: new Set(), controller, settled: null
    };
    if (listener) turn.listeners.add(listener);
    const emit = (kind, data) => {
      for (const each of turn.listeners) {
        try { each(kind, data); } catch { /* one detached listener must not stop the turn */ }
      }
    };
    this.turns.set(key, turn);
    turn.promise = (async () => {
      try {
        const result = await start({
          signal: controller.signal,
          onProgress: (raw) => {
            if (typeof raw?.stage === "string" && STAGE.test(raw.stage)) {
              const before = `${turn.stage}\u0000${turn.tool ?? ""}`;
              turn.stage = raw.stage;
              // The action a hop is running now, so an interrupt can say what
              // it is waiting on. Cleared by any stage that names no tool.
              turn.tool = typeof raw.tool === "string" && TOOL.test(raw.tool) ? raw.tool : null;
              const at = new Date(this.now()).toISOString();
              turn.updatedAt = at;
              if (!turn.runningSince && raw.stage !== "queued") turn.runningSince = at;
              if (before !== `${turn.stage}\u0000${turn.tool ?? ""}`) this.notify(sessionId);
            }
            emit("progress", raw);
          },
          onTextDelta: (raw) => {
            // Streamed answer text is progress too: a long answer being
            // written is not a stall. Devices that are not streaming it hear
            // a heartbeat at most once a minute, so their "last moved" stays
            // true without an update per token.
            const nowMs = this.now();
            turn.updatedAt = new Date(nowMs).toISOString();
            if (!turn.runningSince) turn.runningSince = turn.updatedAt;
            if (nowMs - (turn.lastBeatMs ?? 0) >= TEXT_HEARTBEAT_MS) {
              turn.lastBeatMs = nowMs;
              this.notify(sessionId);
            }
            emit("delta", raw);
          }
        });
        turn.settled = { status: "complete" };
        return result;
      } catch (error) {
        if (isOwnerInterrupt(controller.signal)) {
          turn.settled = { status: "interrupted" };
          this.markStopped(sessionId, requestId);
        } else {
          turn.settled = { status: "failed", code: typeof error?.code === "string" ? error.code : null };
        }
        throw error;
      } finally {
        if (this.turns.get(key) === turn) this.turns.delete(key);
        this.notify(sessionId);
      }
    })();
    return turn;
  }

  subscribe(turn, listener) {
    turn.listeners.add(listener);
    return () => turn.listeners.delete(listener);
  }
}

const sleep = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

// Stop one running turn so the owner's next message runs instead, and say
// truthfully where it got to. Idempotent: a repeat (double tap, a resend
// after a dropped response) aborts nothing new and reports the same state.
//   interrupted  the turn has stopped; nothing more of it will run
//   stopping     asked to stop; it ends after the action running now (tool)
//   finished     it ended on its own first (outcome: complete | failed |
//                interrupted-by-restart); nothing was interrupted
//   not_found    main has no turn by this id in this conversation
// A message sent after any of these runs after the turn has fully ended:
// AgentHost serializes turns per session.
export async function interruptTurn({ liveTurns, store, sessionId, requestId, settleMs = 4_000 }) {
  const live = liveTurns?.get(sessionId, requestId) ?? null;
  if (live) {
    if (!live.controller.signal.aborted) live.controller.abort(ownerInterruptReason());
    const tool = live.tool;
    await Promise.race([live.promise.then(() => {}, () => {}), sleep(Math.max(0, settleMs))]);
    if (!live.settled) return { status: "stopping", requestId, ...(tool ? { tool } : {}) };
    return settledOutcome(live.settled, requestId);
  }
  const stored = storedTurn(store, sessionId, requestId);
  if (!stored) return liveTurns?.wasStopped(sessionId, requestId) ? { status: "interrupted", requestId } : { status: "not_found", requestId };
  if (stored.status === "failed" && stored.code === "stopped") return { status: "interrupted", requestId };
  return { status: "finished", outcome: stored.status, requestId };
}

function settledOutcome(settled, requestId) {
  if (settled.status === "interrupted") return { status: "interrupted", requestId };
  return { status: "finished", outcome: settled.status, requestId };
}

// How a turn that is no longer running ended, from the session's own
// records: null when this id never reached the session (never accepted).
export function storedTurn(store, sessionId, requestId) {
  if (!store?.getSession || !sessionId || !requestId) return null;
  const messages = store.getSession(sessionId)?.messages ?? [];
  const userIndex = messages.findIndex((m) => m?.role === "user" && m.metadata?.requestId === requestId);
  if (userIndex < 0) return null;
  const reply = messages.slice(userIndex + 1)
    .find((m) => m?.role === "assistant" && m.metadata?.requestId === requestId);
  const messageCount = messages.length;
  if (!reply) return { status: "interrupted", sessionId, messageCount };
  if (reply.metadata?.status === "failed") {
    return { status: "failed", sessionId, messageCount, code: reply.metadata.code ?? "agent_failed", message: reply };
  }
  return { status: "complete", sessionId, messageCount, message: reply };
}

// The /message result a repeat of a finished turn returns: the same shape a
// live turn's `final` carries, marked as a replay.
export function replayedResult(stored) {
  return {
    id: stored.message.id,
    createdAt: stored.message.createdAt,
    agent: { id: stored.message.agentId ?? "main" },
    session: { id: stored.sessionId, messageCount: stored.messageCount },
    reply: stored.message.content,
    replayed: true
  };
}

// The error a repeat of a failed or interrupted turn rethrows, so the
// transport reports it the same way it reports a live failure.
export function replayedFailure(stored, requestId) {
  const error = new Error(stored.status === "interrupted"
    ? "This turn stopped before it finished (OpenAGI restarted). Send it again to retry."
    : String(stored.message?.content ?? "OpenAGI couldn't complete that request."));
  error.code = stored.status === "interrupted" ? "interrupted" : (stored.code ?? "agent_failed");
  error.openagiSessionId = stored.sessionId;
  error.openagiRequestId = requestId;
  error.openagiFailurePersisted = stored.status !== "interrupted";
  error.openagiReplayed = true;
  return error;
}

// A turn id a client may name (the same rule /message applies).
export const CLIENT_TURN_ID = /^[A-Za-z0-9_-]{8,128}$/;

// How each named turn stands, for a client reconnecting with sends it never
// heard back about (GET /conversations/:thread/turns). It asks before it
// resends anything, so a send main already took is waited for, not sent
// again behind the turn it is part of. From main's own state, newest first:
//
//   queued       waiting in the hub's queue (conversation-queue.js)
//   running      running now
//   done         its reply is stored
//   failed       it ended without a reply: a failure record, or it left the
//                hub's queue without running (`code`: stopped, removed,
//                not_run)
//   interrupted  its question is stored but main stopped before the reply
//                (a restart): a retry is a new turn with a new id
//   unknown      main has no trace of it, so it never took it: sending it
//                again with the same id is safe
//
// `queue` is the hub's ConversationQueue (find, tombstoneFor), or null.
export function turnStates({ store, liveTurns, queue = null, sessionId, requestIds }) {
  return requestIds.map((requestId) => {
    const live = liveTurns?.get(sessionId, requestId);
    if (live) return { requestId, state: live.stage === "queued" ? "queued" : "running", stage: live.stage };
    if (queue?.find?.(sessionId, requestId)) return { requestId, state: "queued", stage: "queued" };
    const stored = storedTurn(store, sessionId, requestId) ?? liveTurns?.stoppedTurn?.(store, sessionId, requestId) ?? null;
    if (stored?.status === "complete") return { requestId, state: "done", replyId: stored.message.id };
    if (stored?.status === "failed") return { requestId, state: "failed", code: stored.code ?? "agent_failed" };
    if (stored?.status === "interrupted") return { requestId, state: "interrupted", code: "interrupted" };
    const gone = queue?.tombstoneFor?.(sessionId, requestId);
    if (gone) return { requestId, state: "failed", code: gone.outcome };
    return { requestId, state: "unknown" };
  });
}
