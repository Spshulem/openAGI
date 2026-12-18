import crypto from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";

const gzipAsync = promisify(gzip);

const DEFAULT_ONLINE_MS = 90_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_MS = 20_000;
// The hub limits the complete POST body, including node and command IDs.
export const MAX_NODE_RESULT_BYTES = 12 * 1024 * 1024;
const GZIP_MIN_BYTES = 4 * 1024;
const SMALL_RESULT_MAX_BYTES = 256 * 1024;
const SMALL_RESULT_TIMEOUT_MS = 10_000;
const LARGE_RESULT_TIMEOUT_MS = 25_000;
// A worker logs a result past this share of the limit (createNodeControlWorker).
const LARGE_RESULT_WARN_BYTES = Math.floor(MAX_NODE_RESULT_BYTES * 0.8);
const LARGE_RESULT_LOG_MS = 10 * 60 * 1000;
const MAX_COMMAND_BYTES = 256 * 1024;
const MAX_POLL_RESPONSE_BYTES = 256 * 1024;
const MAX_QUEUED_COMMANDS = 20;
const MAX_IN_FLIGHT_COMMANDS = 16;
const MAX_IN_FLIGHT_REVOCATIONS = 1;
// Node-side computer-use leases are capped at 15 minutes. Keep an undelivered
// revocation addressable for at least that whole window even when the caller's
// short acknowledgement deadline has elapsed.
const REVOCATION_DELIVERY_TTL_MS = 20 * 60 * 1000;
// A timed-out revocation remains queued until its delivery TTL. Retain its
// settled ownership for at least as long so a late authenticated ACK can remove
// that queued copy instead of allowing another delivery after execution.
const SETTLED_TTL_MS = REVOCATION_DELIVERY_TTL_MS;
const MAX_SETTLED_COMMANDS = 2_000;

const text = (value, max = 120) => (
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null
);

// Capability advertisements are data, never executable configuration. The
// main accepts a small provider-neutral vocabulary and deliberately ignores
// URLs, tokens, commands and every other node-supplied field. A paired node
// receives work only over its authenticated outbound poll connection, so the
// main never turns a heartbeat into an SSRF target.
export function sanitizeNodeCapabilities(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const value of raw.slice(0, 32)) {
    if (!value || typeof value !== "object") continue;
    const id = text(value.id, 64);
    if (!id || !/^[a-z0-9][a-z0-9._-]*$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    const operations = Array.isArray(value.operations)
      ? [...new Set(value.operations
        .map((entry) => text(entry, 64))
        .filter((entry) => entry && /^[a-z0-9][a-z0-9._-]*$/i.test(entry)))]
        .slice(0, 64)
      : [];
    const capability = {
      id,
      ready: value.ready === true,
      operations,
      detail: text(value.detail, 200),
      checkedAt: text(value.checkedAt, 40)
    };
    // These booleans distinguish an online input-capable Mac from one whose
    // current window cannot be captured. Preserve only literal booleans; all
    // other node-supplied fields remain discarded by this trust boundary.
    if (typeof value.screenshotReady === "boolean") capability.screenshotReady = value.screenshotReady;
    if (typeof value.inputReady === "boolean") capability.inputReady = value.inputReady;
    out.push(capability);
  }
  return out;
}

// The ready node an owner names. An exact id or name wins; else a loose name
// ("MacBook", "my macbook" for "Spencers-MacBook-Pro") picks one only when
// exactly one ready node's name holds every word. Never the first of several.
const LOOSE_FILLER = new Set(["my", "the", "this", "that", "on", "computer"]);

export function matchNodeSelector(candidates, selector, nameOf = (entry) => entry.name) {
  const value = typeof selector === "string" ? selector.trim().toLowerCase() : "";
  if (!value) return candidates.length === 1 ? candidates[0] : null;
  const byId = candidates.find((entry) => entry.nodeId.toLowerCase() === value);
  if (byId) return byId;
  const lower = (entry) => (typeof nameOf(entry) === "string" ? nameOf(entry).toLowerCase() : "");
  const named = candidates.filter((entry) => lower(entry) === value);
  if (named.length) return named.length === 1 ? named[0] : null;
  const words = value.replace(/['\u2019]/g, "").split(/[^a-z0-9]+/).filter((word) => word && !LOOSE_FILLER.has(word));
  if (!words.length) return null;
  const loose = candidates.filter((entry) => {
    const compact = lower(entry).replace(/[^a-z0-9]+/g, "");
    return compact && words.every((word) => compact.includes(word));
  });
  return loose.length === 1 ? loose[0] : null;
}

export class NodeControlBroker {
  constructor({ now = () => Date.now(), onlineMs = DEFAULT_ONLINE_MS, commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = {}) {
    this.now = now;
    this.onlineMs = onlineMs;
    this.commandTimeoutMs = commandTimeoutMs;
    this.nodes = new Map();
    this.queues = new Map();
    this.polls = new Map();
    this.pending = new Map();
    this.settled = new Map();
  }

  advertise(nodeId, capabilities) {
    const id = text(nodeId, 200);
    if (!id) throw new Error("nodeId is required");
    const record = {
      nodeId: id,
      capabilities: sanitizeNodeCapabilities(capabilities),
      seenAt: this.now()
    };
    this.nodes.set(id, record);
    return record;
  }

  list(capabilityId = null) {
    const now = this.now();
    const out = [];
    for (const record of this.nodes.values()) {
      if (now - record.seenAt > this.onlineMs) continue;
      const capabilities = capabilityId
        ? record.capabilities.filter((capability) => capability.id === capabilityId)
        : record.capabilities;
      if (!capabilities.length) continue;
      out.push({ ...record, capabilities, seenAt: new Date(record.seenAt).toISOString() });
    }
    return out;
  }

  resolve(capabilityId, { nodeId = null, nodeName = null, registry = null } = {}) {
    const candidates = this.list(capabilityId).filter((record) => (
      record.capabilities.some((capability) => capability.ready)
    ));
    // Implicit routing is safe only when there is exactly one eligible node.
    // A newly paired (or compromised) node must never win control merely by
    // being first in insertion order.
    const names = new Map(registry?.list?.().map?.((entry) => [entry.nodeId, entry.name]) ?? []);
    return matchNodeSelector(candidates, text(nodeId ?? nodeName, 200), (record) => names.get(record.nodeId));
  }

  async poll(nodeId, capabilities, {
    timeoutMs = DEFAULT_POLL_MS,
    signal,
    revocationsOnly = false
  } = {}) {
    const record = this.advertise(nodeId, capabilities);
    this._pruneSettled();
    const queue = this.queues.get(record.nodeId) ?? [];
    for (let index = 0; index < queue.length;) {
      const queued = queue[index];
      if (Date.parse(queued.expiresAt) <= this.now()) {
        queue.splice(index, 1);
        this._rejectCommand(queued.id, "node control command expired before delivery", {
          keepQueued: true
        });
        continue;
      }
      if (revocationsOnly && queued.operation !== "session.end") {
        index += 1;
        continue;
      }
      queue.splice(index, 1);
      if (!queue.length) this.queues.delete(record.nodeId);
      const pending = this.pending.get(queued.id);
      if (pending) pending.delivered = true;
      return queued;
    }
    if (!queue.length) this.queues.delete(record.nodeId);

    // Only one outstanding poll per node. Replacing an older request is safe:
    // it carried no command, and prevents a reconnect loop from accumulating
    // dormant HTTP responses indefinitely.
    this.polls.get(record.nodeId)?.finish(null);
    return await new Promise((resolve) => {
      let done = false;
      const finish = (command) => {
        if (done) return false;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        if (this.polls.get(record.nodeId)?.finish === finish) this.polls.delete(record.nodeId);
        resolve(command);
        return true;
      };
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), Math.max(1, timeoutMs));
      signal?.addEventListener?.("abort", onAbort, { once: true });
    this.polls.set(record.nodeId, {
      finish,
      accepts: (command) => !revocationsOnly || command.operation === "session.end"
    });
    });
  }

  // The last poll from a node (even an offline one), for saying how long
  // it has been gone. Null when it never polled since this main started.
  lastSeen(nodeId) {
    const record = this.nodes.get(text(nodeId, 200) ?? "");
    if (!record) return null;
    return { seenAt: new Date(record.seenAt).toISOString(), online: this.now() - record.seenAt <= this.onlineMs, capabilities: record.capabilities };
  }

  dispatch(nodeId, capability, operation, payload, { timeoutMs = this.commandTimeoutMs, sessionId = null } = {}) {
    const known = this.nodes.get(nodeId);
    const online = known && this.now() - known.seenAt <= this.onlineMs;
    const advertised = online ? known.capabilities.find((entry) => entry.id === capability) : null;
    // Three different fixes, so three different errors: the node is off or
    // its worker stopped polling; it runs without this capability; or the
    // capability itself reports why it cannot act.
    if (!online) {
      return Promise.reject(new Error(`selected node is not connected (no poll in ${Math.round(this.onlineMs / 1000)} s)`));
    }
    if (!advertised) return Promise.reject(new Error(`selected node does not advertise ${capability}`));
    // Revocation remains available when capture/input readiness drops (locked
    // screen, Secure Input, permission change, or a newly excluded window).
    // Those states must disable actions, never disable Stop.
    if (operation !== "session.end" && !advertised.ready) {
      return Promise.reject(new Error(`selected node capability is not ready: ${advertised.detail || "no detail reported"}`));
    }
    if (!advertised.operations.includes(operation)) {
      return Promise.reject(new Error(`selected node does not support ${operation}`));
    }
    const timeout = Math.max(1, Math.min(5 * 60 * 1000, Number(timeoutMs) || this.commandTimeoutMs));
    const command = {
      id: `ncmd_${crypto.randomUUID().replaceAll("-", "")}`,
      nodeId,
      capability,
      operation,
      payload: payload ?? {},
      createdAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(this.now() + (
        operation === "session.end" ? Math.max(timeout, REVOCATION_DELIVERY_TTL_MS) : timeout
      )).toISOString(),
      ...(typeof sessionId === "string" && sessionId ? { sessionId: sessionId.slice(0, 240) } : {})
    };
    try {
      if (Buffer.byteLength(JSON.stringify(command), "utf8") > MAX_COMMAND_BYTES) {
        return Promise.reject(new Error("node control command exceeded the transport limit"));
      }
    } catch {
      return Promise.reject(new Error("node control command is not serializable"));
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(command.id);
        if (operation === "session.end") this._retainRevocation(command);
        this._rejectCommand(command.id, "node control command timed out", {
          nodeAcknowledged: pending?.delivered === true,
          nodeSequenceConsumed: pending?.delivered === true,
          // The dashboard should not wait indefinitely for an offline/busy
          // node, but revocation itself remains queued as a detached,
          // authenticated command. A later poll can still tear down the lease.
          keepQueued: operation === "session.end"
        });
      }, timeout);
      const pending = {
        nodeId,
        sessionId: command.sessionId ?? null,
        resolve,
        reject,
        timer,
        delivered: false
      };
      this.pending.set(command.id, pending);
      const poll = this.polls.get(nodeId);
      if (poll?.accepts?.(command) && poll.finish(command)) pending.delivered = true;
      else {
        const queue = this.queues.get(nodeId) ?? [];
        if (operation === "session.end") queue.unshift(command);
        else queue.push(command);
        while (queue.length > MAX_QUEUED_COMMANDS) {
          // Ordinary work may be shed under pressure; it must never displace a
          // revocation that is waiting to stop physical input.
          let dropIndex = queue.findIndex((queued) => queued.operation !== "session.end");
          if (dropIndex < 0) dropIndex = queue.length - 1;
          const [dropped] = queue.splice(dropIndex, 1);
          const stranded = this.pending.get(dropped?.id);
          if (!stranded) continue;
          this._rejectCommand(dropped.id, "node control queue is full");
        }
        this.queues.set(nodeId, queue);
      }
    });
  }

  deliver(nodeId, commandId, { result, error } = {}) {
    const pending = this.pending.get(commandId);
    if (!pending) {
      // Auth already binds this result to nodeId. ACK an unknown/previously
      // settled id so a node whose first 200 response was lost does not retry
      // forever or re-execute the command after a reconnect.
      const settled = this.settled.get(commandId);
      if (settled?.nodeId === nodeId) this._removeQueued(commandId);
      return !settled || settled.nodeId === nodeId;
    }
    if (pending.nodeId !== nodeId) return false;
    this.pending.delete(commandId);
    clearTimeout(pending.timer);
    this._removeQueued(commandId);
    this._rememberSettled(commandId, nodeId);
    if (error) {
      const failure = new Error(text(error, 120) ?? "node command failed");
      failure.nodeAcknowledged = true;
      failure.nodeSequenceConsumed = ![
        "node-command-expired-or-mismatched",
        "node-capability-command-rejected"
      ].includes(error);
      pending.reject(failure);
    }
    else pending.resolve(result ?? {});
    return true;
  }

  cancelSession(sessionId, reason = "computer-use session was stopped") {
    let cancelled = 0;
    let delivered = 0;
    for (const [commandId, pending] of this.pending) {
      if (pending.sessionId !== sessionId) continue;
      if (pending.delivered) delivered += 1;
      this._rejectCommand(commandId, reason, {
        nodeAcknowledged: pending.delivered,
        nodeSequenceConsumed: pending.delivered
      });
      cancelled += 1;
    }
    return { cancelled, delivered };
  }

  removeNode(nodeId, reason = "node credential was revoked") {
    this.polls.get(nodeId)?.finish(null);
    this.polls.delete(nodeId);
    for (const [commandId, pending] of this.pending) {
      if (pending.nodeId === nodeId) this._rejectCommand(commandId, reason);
    }
    this.queues.delete(nodeId);
    this.nodes.delete(nodeId);
  }

  _removeQueued(commandId) {
    for (const [nodeId, queue] of this.queues) {
      const next = queue.filter((command) => command.id !== commandId);
      if (next.length) this.queues.set(nodeId, next);
      else this.queues.delete(nodeId);
    }
  }

  _retainRevocation(command) {
    const queue = this.queues.get(command.nodeId) ?? [];
    if (!queue.some((queued) => queued.id === command.id)) queue.unshift(command);
    while (queue.length > MAX_QUEUED_COMMANDS) {
      const ordinary = queue.findIndex((queued) => queued.operation !== "session.end");
      const dropIndex = ordinary >= 0 ? ordinary : queue.length - 1;
      const [dropped] = queue.splice(dropIndex, 1);
      if (dropped?.id === command.id) break;
      if (this.pending.has(dropped?.id)) {
        this._rejectCommand(dropped.id, "node control queue is full");
      }
    }
    if (queue.some((queued) => queued.id === command.id)) this.queues.set(command.nodeId, queue);
  }

  _rejectCommand(commandId, reason, {
    nodeAcknowledged = false,
    nodeSequenceConsumed = false,
    keepQueued = false
  } = {}) {
    if (!keepQueued) this._removeQueued(commandId);
    const pending = this.pending.get(commandId);
    if (!pending) return false;
    this.pending.delete(commandId);
    clearTimeout(pending.timer);
    this._rememberSettled(commandId, pending.nodeId);
    const failure = new Error(reason);
    if (nodeAcknowledged) failure.nodeAcknowledged = true;
    if (nodeSequenceConsumed) failure.nodeSequenceConsumed = true;
    pending.reject(failure);
    return true;
  }

  _rememberSettled(commandId, nodeId) {
    this.settled.set(commandId, { nodeId, at: this.now() });
    this._pruneSettled();
  }

  _pruneSettled() {
    const cutoff = this.now() - SETTLED_TTL_MS;
    for (const [id, record] of this.settled) {
      if (record.at < cutoff || this.settled.size > MAX_SETTLED_COMMANDS) this.settled.delete(id);
    }
  }

  close() {
    for (const poll of this.polls.values()) poll.finish(null);
    this.polls.clear();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("node control broker closed"));
    }
    this.pending.clear();
    this.queues.clear();
    this.settled.clear();
  }
}

export function createNodeControlWorker({
  remote,
  historyOnly = false,
  token,
  nodeId,
  capabilities,
  execute,
  fetchImpl = globalThis.fetch,
  pollMs = DEFAULT_POLL_MS,
  retryMs = 1_000,
  allowInsecureRemote = false
}) {
  if (!remote || !token || !nodeId || typeof execute !== "function") {
    throw new Error("remote, token, nodeId and execute are required");
  }
  let stopped = true;
  const controllers = new Set();
  const executionControllers = new Set();
  let loopPromise = null;
  const completed = new Map();
  const inFlight = new Map();
  const revocationsInFlight = new Set();
  const sessionTails = new Map();
  const smallResultQueue = [];
  const largeResultQueue = [];
  const queuedResultIds = new Set();
  let serverAcceptsGzip = false;
  let wakeSmallResultSender = null;
  let wakeLargeResultSender = null;
  let wakeRevocationWaiter = null;
  const retryWakeups = new Set();
  const base = pinnedRemoteOrigin(remote, { allowInsecureRemote });
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
    "x-openagi-node-id": nodeId
  };

  const sleep = (ms) => new Promise((resolve) => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      retryWakeups.delete(finish);
      resolve();
    };
    timer = setTimeout(finish, ms);
    retryWakeups.add(finish);
  });
  // text: body already serialised (a result envelope), sent as is.
  const post = async (path, body, timeout, consume, text = null, extraHeaders = null, rawBody = null) => {
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), timeout);
    timer.unref?.();
    try {
      const response = await fetchImpl(`${base}${path}`, {
        method: "POST",
        headers: extraHeaders ? { ...headers, ...extraHeaders } : headers,
        body: rawBody ?? text ?? JSON.stringify(body),
        redirect: "manual",
        signal: controller.signal
      });
      return await consume(response);
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
    }
  };

  // A result over the limit reaches the main only as node-result-too-large
  // (for the main's 30 s state read: it keeps showing what it had), so one
  // near or over it is logged. A result that was sent (sent: true) and one
  // that was not (over the limit, or refused with a 413 by the hub or a
  // proxy with a lower limit: sent: false) each log at most once per
  // LARGE_RESULT_LOG_MS, so a near-limit line never hides the first failure.
  const largeResultLoggedAt = { sent: 0, unsent: 0 };
  const describeCommand = (command) => {
    const field = (value, max) => (typeof value === "string" ? value.slice(0, max) : null);
    return {
      capability: field(command?.capability, 60),
      operation: field(command?.operation, 60),
      method: field(command?.payload?.method, 10),
      path: field(command?.payload?.path, 120)
    };
  };
  const noteLargeResult = (about, bytes, { sent = bytes <= MAX_NODE_RESULT_BYTES, rejectedStatus = null } = {}) => {
    const at = Date.now();
    const kind = sent ? "sent" : "unsent";
    if (at - largeResultLoggedAt[kind] < LARGE_RESULT_LOG_MS) return;
    largeResultLoggedAt[kind] = at;
    try {
      console.warn(JSON.stringify({
        event: "node.result_large",
        ...about,
        bytes,
        limitBytes: MAX_NODE_RESULT_BYTES,
        sent,
        ...(rejectedStatus ? { rejectedStatus } : {})
      }));
    } catch { /* logging never blocks a result */ }
  };

  // A result envelope's JSON, made once for the size check and sent as is:
  // a fleet reply carries the whole state (~5 MB), and serialising it again
  // for the upload blocked the process a second time. Held only until it is
  // delivered, with its size and what the command was (for a 413's log).
  const serializedResults = new WeakMap();

  const enqueueResult = (envelope) => {
    if (queuedResultIds.has(envelope.commandId)) return;
    queuedResultIds.add(envelope.commandId);
    const bytes = serializedResults.get(envelope)?.bytes ?? 0;
    if (!envelope.error && bytes >= SMALL_RESULT_MAX_BYTES) {
      largeResultQueue.push(envelope);
      const wake = wakeLargeResultSender;
      wakeLargeResultSender = null;
      wake?.();
    } else {
      smallResultQueue.push(envelope);
      const wake = wakeSmallResultSender;
      wakeSmallResultSender = null;
      wake?.();
    }
  };

  const rememberCompleted = (commandId, envelope) => {
    completed.set(commandId, envelope);
    while (completed.size > 100) completed.delete(completed.keys().next().value);
  };

  // Once the main has accepted a result, a command it hands out again with
  // the same id (a revocation it kept queued) needs only a terminal reply:
  // the main has settled that id and ACKs any reply to it. So the full
  // result (a fleet state read is ~5 MB, one every 30 s) is not kept for
  // the last 100 commands; the entry keeps its place in the eviction order.
  const settleCompleted = (envelope) => {
    if (envelope.error || completed.get(envelope.commandId) !== envelope) return;
    completed.set(envelope.commandId, { nodeId, commandId: envelope.commandId, error: "node-result-already-delivered" });
  };

  const executeCommand = async (command) => {
    let envelope;
    const commandExpiry = Date.parse(command.expiresAt);
    if (command.nodeId !== nodeId || !Number.isFinite(commandExpiry) || commandExpiry <= Date.now()) {
      envelope = { nodeId, commandId: command.id, error: "node-command-expired-or-mismatched" };
    } else {
      let result = null;
      let error = null;
      let text = null;
      let bytes = 0;
      const executionController = new AbortController();
      executionControllers.add(executionController);
      try {
        result = await execute(command, { signal: executionController.signal });
        if (commandExpiry <= Date.now()) {
          throw Object.assign(new Error("node command expired during execution"), { code: "node-command-expired" });
        }
        // The same keys in the same order as the envelope below: this is the
        // exact body uploaded.
        text = JSON.stringify({ nodeId, commandId: command.id, result });
        bytes = Buffer.byteLength(text);
        if (bytes > LARGE_RESULT_WARN_BYTES) noteLargeResult(describeCommand(command), bytes);
        if (bytes > MAX_NODE_RESULT_BYTES) {
          text = null;
          throw Object.assign(new Error("node command result exceeded the transport limit"), {
            code: "node-result-too-large", nodeSequenceConsumed: true
          });
        }
      } catch (caught) {
        error = publicNodeError(caught);
      } finally {
        executionControllers.delete(executionController);
      }
      envelope = {
        nodeId,
        commandId: command.id,
        ...(error ? { error } : { result })
      };
      if (!error && text !== null) serializedResults.set(envelope, { text, bytes, command });
    }
    rememberCompleted(command.id, envelope);
    enqueueResult(envelope);
  };

  const scheduleCommand = (command) => {
    const cached = completed.get(command.id);
    if (cached) {
      enqueueResult(cached);
      return;
    }
    if (inFlight.has(command.id)) return;
    if (command.operation === "session.end"
        && revocationsInFlight.size >= MAX_IN_FLIGHT_REVOCATIONS) {
      throw new Error("revocation execution lane is full");
    }

    const run = () => executeCommand(command);
    let task;
    // A stop command must be able to revoke its lease and abort a helper while
    // the preceding physical action is still running. Other commands from one
    // approved session remain ordered even though the worker keeps polling so
    // it can receive that stop.
    if (command.operation === "session.end" || !command.sessionId) {
      task = run();
    } else {
      const previous = sessionTails.get(command.sessionId) ?? Promise.resolve();
      task = previous.catch(() => {}).then(run);
      sessionTails.set(command.sessionId, task);
    }
    inFlight.set(command.id, task);
    if (command.operation === "session.end") revocationsInFlight.add(command.id);
    task.catch(() => {}).finally(() => {
      inFlight.delete(command.id);
      revocationsInFlight.delete(command.id);
      if (command.sessionId && sessionTails.get(command.sessionId) === task) {
        sessionTails.delete(command.sessionId);
      }
    });
  };

  const pollLoop = async () => {
    while (!stopped) {
      try {
        // Do not accept a second Stop while the reserved revocation lane is
        // occupied. A slow provider health check must not turn the priority
        // exemption into unbounded concurrent work.
        if (revocationsInFlight.size >= MAX_IN_FLIGHT_REVOCATIONS) {
          const active = [...revocationsInFlight]
            .map((commandId) => inFlight.get(commandId))
            .filter(Boolean);
          if (active.length) {
            await Promise.race([
              Promise.race(active.map((task) => task.catch(() => {}))),
              new Promise((resolve) => { wakeRevocationWaiter = resolve; })
            ]);
            wakeRevocationWaiter = null;
          }
          else revocationsInFlight.clear();
          continue;
        }
        // Keep a small revocation-only long poll alive even when all ordinary
        // execution slots are occupied. `session.end` is deliberately exempt
        // from that cap so Stop can cancel one of those operations; accepting
        // any other command here would defeat the resource bound.
        const ordinaryInFlight = inFlight.size - revocationsInFlight.size;
        const revocationsOnly = ordinaryInFlight >= MAX_IN_FLIGHT_COMMANDS;
        const effectivePollMs = revocationsOnly ? Math.min(pollMs, 1_000) : pollMs;
        const advertised = sanitizeNodeCapabilities(await capabilities());
        // `capabilities()` may itself wait on a helper health probe. Stop can
        // run while that probe is pending, after its controller-abort sweep;
        // never create a fresh long-poll once shutdown has begun.
        if (stopped) break;
        const pollStartedAt = Date.now();
        const body = await post(historyOnly ? "/nodes/history/poll" : "/nodes/control/poll", {
          nodeId,
          capabilities: advertised,
          timeoutMs: effectivePollMs,
          ...(revocationsOnly ? { revocationsOnly: true } : {})
        }, effectivePollMs + 5_000, async (response) => {
          if (!response.ok) throw new Error(`control poll rejected: ${response.status}`);
          return await readJsonResponseLimited(response, MAX_POLL_RESPONSE_BYTES);
        });
        if (body?.acceptsGzip === true) serverAcceptsGzip = true;
        const command = body?.command;
        if (!command || typeof command.id !== "string") {
          // A long poll that came back empty at once (a replaced poll, a
          // proxy, a misbehaving main) must not turn into a tight loop.
          if (Date.now() - pollStartedAt < 100) await sleep(Math.min(retryMs, 250));
          continue;
        }
        if (revocationsOnly && command.operation !== "session.end") {
          throw new Error("revocation-only poll returned ordinary work");
        }
        scheduleCommand(command);
      } catch (error) {
        if (stopped) break;
        await sleep(retryMs);
      }
    }
  };

  const runResultLane = async (queue, { setWake, timeoutMs }) => {
    while (!stopped) {
      if (!queue.length) {
        await new Promise((resolve) => { setWake(resolve); });
        continue;
      }
      const envelope = queue[0];
      let usedGzip = false;
      try {
        const serialized = serializedResults.get(envelope);
        const text = serialized?.text ?? JSON.stringify(envelope);
        const rawBytes = serialized?.bytes ?? Buffer.byteLength(text);
        let extraHeaders = null;
        let rawBody = null;
        if (serverAcceptsGzip && rawBytes >= GZIP_MIN_BYTES) {
          rawBody = await gzipAsync(Buffer.from(text, "utf8"), { level: 1 });
          extraHeaders = { "content-encoding": "gzip" };
          usedGzip = true;
        }
        const { accepted, status } = await post(historyOnly ? "/nodes/history/result" : "/nodes/control/result", envelope, timeoutMs, async (delivered) => {
          const outcome = { accepted: delivered.ok, status: delivered.status };
          try { await delivered.body?.cancel?.(); } catch { /* the ACK body is intentionally ignored */ }
          return outcome;
        }, text, extraHeaders, rawBody);
        if (usedGzip && status === 415) {
          serverAcceptsGzip = false;
          continue;
        }
        if (status === 413 && !envelope.error) {
          // A proxy or an older hub can have a lower limit. Deliver a small
          // terminal error for this command without ever repeating its work.
          noteLargeResult(describeCommand(serialized?.command), serialized?.bytes ?? null, { sent: false, rejectedStatus: 413 });
          const failure = { nodeId, commandId: envelope.commandId, error: "node-result-too-large" };
          rememberCompleted(envelope.commandId, failure);
          serializedResults.delete(envelope);
          queue[0] = failure;
          continue;
        }
        if (!accepted) throw new Error(`control result rejected: ${status}`);
        queue.shift();
        queuedResultIds.delete(envelope.commandId);
        serializedResults.delete(envelope);
        settleCompleted(envelope);
      } catch (error) {
        if (stopped) break;
        // Results are matched by command ID. A stalled upload must not block
        // every other reply (including stop acknowledgements) on this node.
        if (queue.length > 1) queue.push(queue.shift());
        await sleep(retryMs);
      }
    }
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      loopPromise = Promise.all([
        pollLoop(),
        runResultLane(smallResultQueue, { setWake: (fn) => { wakeSmallResultSender = fn; }, timeoutMs: SMALL_RESULT_TIMEOUT_MS }),
        runResultLane(largeResultQueue, { setWake: (fn) => { wakeLargeResultSender = fn; }, timeoutMs: LARGE_RESULT_TIMEOUT_MS })
      ]);
    },
    async stop() {
      stopped = true;
      const executions = [...inFlight.values()];
      for (const controller of controllers) controller.abort();
      for (const controller of executionControllers) controller.abort();
      const wakeSmall = wakeSmallResultSender;
      wakeSmallResultSender = null;
      wakeSmall?.();
      const wakeLarge = wakeLargeResultSender;
      wakeLargeResultSender = null;
      wakeLarge?.();
      const wakeRevocation = wakeRevocationWaiter;
      wakeRevocationWaiter = null;
      wakeRevocation?.();
      for (const finish of retryWakeups) finish();
      await loopPromise?.catch?.(() => {});
      if (executions.length) {
        let settleTimer;
        await Promise.race([
          Promise.allSettled(executions),
          new Promise((resolve) => { settleTimer = setTimeout(resolve, 1_000); })
        ]);
        clearTimeout(settleTimer);
      }
      loopPromise = null;
    }
  };
}

export function pinnedRemoteOrigin(remote, { allowInsecureRemote = false } = {}) {
  let url;
  try { url = new URL(String(remote)); } catch { throw new Error("remote must be an absolute http(s) origin"); }
  if (!["http:", "https:"].includes(url.protocol)
      || url.username || url.password || url.search || url.hash
      || (url.pathname && url.pathname !== "/")) {
    throw new Error("remote must be an absolute http(s) origin without credentials, path, query, or fragment");
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname) && allowInsecureRemote !== true) {
    throw new Error("remote node control requires HTTPS outside loopback (or an explicitly asserted encrypted tunnel)");
  }
  return url.origin;
}

function isLoopbackHost(hostname) {
  const host = String(hostname).replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  const match = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  return Boolean(match && Number(match[1]) === 127 && match.slice(1).every((part) => Number(part) <= 255));
}

async function readJsonResponseLimited(response, maxBytes) {
  const declared = Number(response?.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("control poll response exceeded the transport limit");
  if (response?.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) throw new Error("control poll response exceeded the transport limit");
        chunks.push(value);
      }
    } catch (error) {
      try { await reader.cancel(); } catch { /* best effort */ }
      throw error;
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  // Injectable test clients may provide only text()/json(). Production fetch
  // takes the streaming branch above, where the pre-parse bound is enforced.
  if (typeof response?.text === "function") {
    const raw = await response.text();
    if (Buffer.byteLength(raw, "utf8") > maxBytes) throw new Error("control poll response exceeded the transport limit");
    return JSON.parse(raw);
  }
  const parsed = await response.json();
  if (Buffer.byteLength(JSON.stringify(parsed), "utf8") > maxBytes) throw new Error("control poll response exceeded the transport limit");
  return parsed;
}

function publicNodeError(error) {
  const code = typeof error?.code === "string" ? error.code.slice(0, 64) : "";
  if (/^[a-z0-9_-]+$/i.test(code)) return code;
  return error?.nodeSequenceConsumed === true
    ? "node-capability-command-failed"
    : "node-capability-command-rejected";
}
