import assert from "node:assert/strict";
import test from "node:test";
import { closePaseoPool, createPaseoSource, withPaseo } from "../src/fleet/sources/paseo.js";
import { estimateExpectedCheckIn } from "../src/fleet/watchdog.js";
import { sessionOutcome } from "../src/fleet/session-outcomes.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { buildFreshness, SourceHealth } from "../src/fleet/freshness.js";

const NOW = Date.parse("2026-12-28T05:20:00.000Z");
const HOUR = 60 * 60_000;

test("withPaseo evicts a stale pooled client on scan end so the next call reconnects cleanly", async (t) => {
  t.after(async () => { await closePaseoPool(); });
  let created = 0;
  let closedIds = [];
  const factory = () => {
    const id = ++created;
    return {
      id,
      async connect() {},
      async close() { closedIds.push(id); }
    };
  };
  const cfg = { paseo: { enabled: true, url: "ws://127.0.0.1:65431/ws", timeoutMs: 5000 } };

  let firstId = null;
  await withPaseo(cfg, async (client, _sig, meta) => {
    firstId = client.id;
    meta.markPoolStale();
    // Must stay open until the operation finishes so local host reads still complete.
    assert.deepEqual(closedIds, []);
  }, factory, { pool: true });

  assert.equal(firstId, 1);
  assert.deepEqual(closedIds, [1]);

  // Healthy pooled call reuses client 2 across two calls.
  let secondId = null;
  let thirdId = null;
  await withPaseo(cfg, async (client) => { secondId = client.id; }, factory, { pool: true });
  await withPaseo(cfg, async (client) => { thirdId = client.id; }, factory, { pool: true });
  assert.equal(secondId, 2);
  assert.equal(thirdId, 2);
});

test("createPaseoSource preserves local reads and records peer error when an online remote host fails", async () => {
  const localAgent = {
    id: "agent-local",
    title: "Local work",
    status: "idle",
    updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
    createdAt: new Date(NOW - HOUR).toISOString()
  };
  const factory = () => ({
    async connect() {},
    async close() {},
    hosts: {
      async list() {
        return {
          self: { serverId: "srv_local" },
          hosts: [{ serverId: "srv_peer", label: "laptop", enabled: true, status: "online" }]
        };
      },
      client(serverId) {
        if (serverId === "srv_peer") {
          return {
            agents: {
              async list() { throw new Error("relay socket reset"); }
            }
          };
        }
        throw new Error("unexpected host");
      }
    },
    agents: {
      async list() {
        return { entries: [{ agent: localAgent }], pageInfo: { hasMore: false } };
      },
      ref() {
        return { timeline: { async refetch() { return { entries: [] }; } } };
      }
    }
  });
  const read = createPaseoSource({ factory, now: () => NOW });
  const rows = await read({ paseo: { enabled: true, url: "ws://127.0.0.1:65432/ws", autoHosts: true, timeoutMs: 5000 } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, "paseo:srv_local.agent-local");
  assert.deepEqual(rows.unknownThreadPrefixes, ["paseo:srv_peer."]);
  assert.equal(rows.offlineHosts.length, 1);
  assert.equal(rows.offlineHosts[0].serverId, "srv_peer");
  assert.equal(rows.offlineHosts[0].status, "online");
  assert.match(rows.offlineHosts[0].error, /relay socket reset/);

  // Supervisor freshness records the read failure rather than misleading "host status online".
  const health = new SourceHealth({ now: () => NOW });
  const host = rows.offlineHosts[0];
  const display = host.label;
  health.offline(`paseo-host:${host.serverId}`, {
    label: host.label,
    detail: `${display}: ${host?.error && host?.status === "online" ? `read failed (${host.error})` : (host?.status ? `host status ${host.status}` : "not reachable from this computer")}`,
    nextRetryAt: new Date(NOW + 120_000).toISOString(),
    at: NOW
  });
  const snap = buildFreshness(health.state, { now: NOW });
  const peer = snap.sources.find((s) => s.id === "paseo-host:srv_peer");
  assert.equal(peer.detail, "laptop: read failed (relay socket reset)");
});

test("watchdog skips needs-human threads that are not running or tied to an active task", () => {
  const recentIso = new Date(NOW - 3 * HOUR).toISOString();
  const thread = { key: "paseo:srv.ask", title: "Needs owner", agentStatus: "waiting", lastAgentAt: recentIso, lastActivityAt: recentIso };
  assert.equal(estimateExpectedCheckIn(thread, { classified: { state: "needs-human" }, now: NOW }), null);
  assert.ok(estimateExpectedCheckIn({ ...thread, agentStatus: "running" }, { classified: { state: "needs-human" }, now: NOW }));
  assert.ok(estimateExpectedCheckIn(thread, { classified: { state: "needs-human" }, task: { status: "in_progress" }, now: NOW }));

  const fakeSupervisor = Object.create(FleetSupervisor.prototype);
  fakeSupervisor.now = () => NOW;
  fakeSupervisor.config = { limits: {} };
  Object.defineProperty(fakeSupervisor, "store", {
    value: { stallReviews: () => ({}), providerFailoverFor: () => null },
    configurable: true
  });
  const wd = { status: "stuck", phase: "waiting-ci", expectedMinutes: 30, silentMinutes: 180, overdue: true, severelyStuck: true, overdueMinutes: 150, checkInDueAt: new Date(NOW).toISOString() };
  const summary = fakeSupervisor.buildWatchdogSummary({
    at: new Date(NOW).toISOString(),
    threads: [
      { key: "paseo:srv.ask", title: "Owner wait", agentStatus: "waiting", state: "needs-human", pr: null, watchdog: wd },
      { key: "paseo:srv.ci", title: "Real CI wait", agentStatus: "waiting", state: "waiting-ci", pr: { state: "OPEN" }, watchdog: wd }
    ]
  });
  assert.equal(summary.trackedCount, 1);
  assert.equal(summary.items[0].threadKey, "paseo:srv.ci");
});

test("sessionOutcome drops >48h non-ask owner summaries even when prose mentions send/approve", () => {
  const staleIso = new Date(NOW - 72 * HOUR).toISOString();
  const freshIso = new Date(NOW - 2 * HOUR).toISOString();
  const body = "All parts are merged and live. Please keep approval notes in sync before you send the release summary.";
  const staleOutcome = sessionOutcome(
    { kind: "completed", threadKey: "paseo:srv.old", title: "Queued messages", body },
    { thread: { key: "paseo:srv.old", agentStatus: "idle", lastAgentAt: staleIso, lastAgentText: body }, verified: true, now: NOW }
  );
  assert.equal(staleOutcome, null);

  // A recent verified non-ask card with "send/approve" words is still preserved.
  const freshOutcome = sessionOutcome(
    { kind: "completed", threadKey: "paseo:srv.new", title: "Queued messages", body },
    { thread: { key: "paseo:srv.new", agentStatus: "idle", lastAgentAt: freshIso, lastAgentText: body }, verified: true, now: NOW }
  );
  assert.ok(freshOutcome);
  assert.equal(freshOutcome.kind, "blocker");
});

test("withPaseo evicts an unhealthy pooled client before checkout based on getConnectionState", async (t) => {
  t.after(async () => { await closePaseoPool(); });
  let created = 0;
  let state1 = "connected";
  const closed = [];
  const factory = () => {
    const id = ++created;
    return {
      id,
      async connect() {},
      async close() { closed.push(id); },
      getConnectionState() { return id === 1 ? state1 : { readyState: 1, status: "connected" }; }
    };
  };
  const cfg = { paseo: { enabled: true, url: "ws://127.0.0.1:65433/ws", timeoutMs: 5000 } };

  let seen = [];
  await withPaseo(cfg, async (c) => { seen.push(c.id); }, factory, { pool: true });
  state1 = "closing";
  await withPaseo(cfg, async (c) => { seen.push(c.id); }, factory, { pool: true });
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(closed, [1]);
});

test("withPaseo retries once on stale WebSocket error when retryOnStaleSocket is true and never retries writes", async (t) => {
  t.after(async () => { await closePaseoPool(); });
  let created = 0;
  const closed = [];
  const factory = () => {
    const id = ++created;
    return {
      id,
      async connect() {},
      async close() { closed.push(id); }
    };
  };
  const cfg = { paseo: { enabled: true, url: "ws://127.0.0.1:65434/ws", timeoutMs: 5000 } };

  // Seed pool with client 1.
  await withPaseo(cfg, async () => {}, factory, { pool: true });
  const readAttempts = [];
  const result = await withPaseo(cfg, async (c) => {
    readAttempts.push(c.id);
    if (c.id === 1) throw new Error("WebSocket not open (readyState=2)");
    return "ok-from-fresh";
  }, factory, { pool: true, retryOnStaleSocket: true });
  assert.equal(result, "ok-from-fresh");
  assert.deepEqual(readAttempts, [1, 2]);
  assert.deepEqual(closed, [1]);

  // Write callers (retryOnStaleSocket: false) evict the dead socket but never double-execute.
  const writeAttempts = [];
  await assert.rejects(
    withPaseo(cfg, async (c) => {
      writeAttempts.push(c.id);
      throw new Error("WebSocket not open (readyState=2)");
    }, factory, { pool: true, retryOnStaleSocket: false }),
    /WebSocket not open/
  );
  assert.deepEqual(writeAttempts, [2]);
  assert.deepEqual(closed, [1, 2]);
});
