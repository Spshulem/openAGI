import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPaseoSource, paseoThread, hostApi, withPaseo } from "../src/fleet/sources/paseo.js";
import { deliverPaseo } from "../src/fleet/paseo-delivery.js";
import { classifyThread, mergeThreads, threadHealth } from "../src/fleet/classify.js";
import { decideThread } from "../src/fleet/policy.js";
import { openChatFor, resolveFleetConfig } from "../src/fleet/contracts.js";

const config = { paseo: { enabled: true, historyPerScan: 1 } };
const agent = (id, extra = {}) => ({ id, status: "idle", updatedAt: "2026-01-01T00:00:00Z", cwd: "/workspace/project", workspaceId: "workspace", provider: "codex", ...extra });
function mock(agents, { remote = [], failHistory = false } = {}) {
  const reads = [], lists = [];
  let closes = 0;
  const api = rows => ({ agents: {
    list: async options => { lists.push(options); const start = Number(options.page.cursor ?? 0); return { entries: rows.slice(start, start + 2).map(agent => ({ agent })), pageInfo: { hasMore: start + 2 < rows.length, nextCursor: String(start + 2) } }; },
    ref: id => ({ timeline: { refetch: async () => { reads.push(id); if (failHistory) throw Error("unavailable"); return { agent: rows.find(a => a.id === id), entries: [{ item: { type: "assistant_message", text: "Completed." }, timestamp: "2026-01-01T00:00:00Z" }] }; } } })
  } });
  const client = { ...api(agents), connect: async () => {}, close: async () => { closes++; }, hosts: { list: async () => ({ self: { serverId: "local" }, hosts: [{ serverId: "remote", enabled: true, status: "online" }] }), client: async () => api(remote) } };
  return { factory: () => client, client, reads, lists, closes: () => closes };
}
test("Paseo is opt-in and has host-scoped identity without local filesystem paths", () => {
  assert.equal(resolveFleetConfig({}).paseo.enabled, false);
  assert.equal(resolveFleetConfig({ OPENAGI_FLEET_PASEO: "1", OPENAGI_PASEO_TIMEOUT_MS: "190000", OPENAGI_PASEO_HISTORY_TIMEOUT_MS: "4000" }).paseo.timeoutMs, 190000);
  assert.equal(resolveFleetConfig({ OPENAGI_FLEET_PASEO: "1", OPENAGI_PASEO_TIMEOUT_MS: "190000", OPENAGI_PASEO_HISTORY_TIMEOUT_MS: "4000" }).paseo.historyTimeoutMs, 4000);
  assert.equal(resolveFleetConfig({ OPENAGI_FLEET_PASEO: "1", OPENAGI_PASEO_HISTORY_PER_SCAN: "80" }).paseo.historyPerScan, 80);
  const a = paseoThread(agent("same"), "a"), b = paseoThread(agent("same"), "b");
  assert.notEqual(a.key, b.key);
  assert.equal(a.cwd, null);
  assert.equal(openChatFor(a).app, "paseo");
  assert.equal(openChatFor(a).serverId, "a");
});
test("full-fleet hydration includes dormant historical chats after active chats", async () => {
  const m = mock([
    agent("old", { status: "idle", updatedAt: "2020-01-01T00:00:00Z" }),
    agent("active", { status: "running", activeTurn: { startedAt: "2026-01-01T00:00:00Z" }, updatedAt: "2026-01-01T00:00:00Z" })
  ]);
  const source = createPaseoSource(m);
  const rows = await source({ paseo: { enabled: true, historyPerScan: 1 } });
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.id === "active")?.excluded, null);
  assert.equal(rows.find((row) => row.id === "old")?.excluded, "history-unavailable");
  const next = await source({ paseo: { enabled: true, historyPerScan: 1 } });
  assert.equal(next.find((row) => row.id === "old")?.excluded, null);
  assert.deepEqual(m.reads, ["active", "old"]);
});
test("pagination includes background chats; bounded history makes fair progress and caches", async () => {
  const m = mock([agent("a"), agent("b"), agent("c")]);
  const source = createPaseoSource(m);
  let rows = await source(config);
  assert.equal(rows.length, 3);
  assert.equal(rows.filter(t => t.excluded === "history-unavailable").length, 2);
  await source(config); rows = await source(config);
  assert.deepEqual(m.reads, ["a", "b", "c"]);
  assert.ok(rows.every(t => !t.excluded));
  await source(config);
  assert.equal(m.reads.length, 3);
  assert.ok(m.lists.every(o => o.filter.includeBackground && !o.filter.includeArchived));
});
test("registered hosts preserve distinct same-ID chats; unavailable hosts fail closed", async () => {
  const m = mock([agent("same")], { remote: [agent("same")] });
  const autoRows = await createPaseoSource(m)({ paseo: { enabled: true } });
  assert.equal(new Set(autoRows.map(t => t.key)).size, 2, "online enabled registered hosts are auto-discovered by default");
  const rows = await createPaseoSource(m)({ paseo: { enabled: true, serverIds: ["remote"] } });
  assert.equal(new Set(rows.map(t => t.key)).size, 2);
  await assert.rejects(hostApi(m.client, "unregistered"), /unavailable/);

  // Auto-discovered host disconnecting mid-scan does not fail self discovery and preserves open remote questions
  const flaky = mock([agent("local-chat")], { remote: [agent("remote-chat")] });
  let remoteFail = true;
  const realRemoteClient = flaky.client.hosts.client;
  flaky.client.hosts.client = async (...args) => {
    if (remoteFail) return { agents: { list: async () => { throw new Error("remote host went to sleep"); } } };
    return realRemoteClient(...args);
  };
  const flakySource = createPaseoSource(flaky);
  const survived = await flakySource({ paseo: { enabled: true } });
  assert.deepEqual(survived.map(t => t.key), ["paseo:local.local-chat"]);
  assert.deepEqual(survived.unknownThreadPrefixes, ["paseo:remote."]);
  // Freshness: the remote host is offline and not counted as read; the local daemon is the source itself.
  assert.deepEqual(survived.offlineHosts.map((h) => h.serverId), ["remote"]);
  assert.deepEqual(survived.readHosts, []);
  remoteFail = false;
  const recovered = await flakySource({ paseo: { enabled: true } });
  assert.deepEqual(recovered.readHosts.map((h) => h.serverId), ["remote"], "a host read this scan keeps its own last good check");
  assert.equal(recovered.offlineHosts, undefined);
  remoteFail = true;

  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { FleetSupervisor } = await import("../src/fleet/supervisor.js");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-unknown-host-"));
  try {
    let remoteOnline = true;
    const recentIso = new Date().toISOString();
    const capMsg = "Individual quota reached. Resets in 24h.";
    const localLim1 = agent("local-lim-1", { status: "error", lastError: capMsg, updatedAt: recentIso });
    const localLim2 = agent("local-lim-2", { status: "error", lastError: capMsg, updatedAt: recentIso });
    const remoteLim = agent("remote-lim-1", { status: "error", lastError: capMsg, updatedAt: recentIso });
    const remoteAskAgent = agent("remote-ask", { updatedAt: recentIso });
    const dynClient = {
      agents: {
        list: async () => ({ entries: [{ agent: agent("local-ok") }, { agent: localLim1 }, { agent: localLim2 }], pageInfo: { hasMore: false } }),
        ref: (id) => ({ timeline: { refetch: async () => ({ agent: id === "local-lim-1" ? localLim1 : id === "local-lim-2" ? localLim2 : agent(id), entries: [{ item: { type: "assistant_message", text: "Completed." }, timestamp: "2026-01-01T00:00:00Z" }] }) } })
      },
      connect: async () => {},
      close: async () => {},
      hosts: {
        list: async () => ({
          self: { serverId: "local" },
          hosts: [{ serverId: "remote", enabled: true, status: remoteOnline ? "online" : "offline" }]
        }),
        client: async () => ({
          agents: {
            list: async () => ({ entries: [{ agent: remoteAskAgent }, { agent: remoteLim }], pageInfo: { hasMore: false } }),
            ref: (id) => ({
              timeline: {
                refetch: async () => ({
                  agent: id === "remote-lim-1" ? remoteLim : remoteAskAgent,
                  entries: id === "remote-lim-1"
                    ? [{ item: { type: "assistant_message", text: "Working." }, timestamp: "2026-01-01T00:00:00Z" }]
                    : [{ item: { type: "assistant_message", text: "Should I run the production migration?" }, timestamp: recentIso }]
                })
              }
            })
          }
        })
      }
    };
    const dynSource = createPaseoSource({ factory: () => dynClient });
    const sup = new FleetSupervisor({
      dataDir: tmpDir,
      config: resolveFleetConfig({}, {
        enabled: true,
        mode: "observe",
        paseo: { enabled: true, only: true, historyPerScan: 10 },
        review: { enabled: false },
        storage: { enabled: false }
      }),
      deps: {
        listPaseoThreads: (cfg) => dynSource(cfg),
        run: async () => ({ code: 1, stdout: "", stderr: "" })
      }
    });
    await sup.tick("scan-1");
    const openAfterOnline = sup.store.openQuestions().filter((q) => q.threadKey === "paseo:remote.remote-ask");
    assert.equal(openAfterOnline.length, 1, "remote Paseo host ask opens a question when online");
    const groupAfterOnline = sup.store.openQuestions().find((q) => q.dedupeKey === "limit:group");
    assert.equal(groupAfterOnline?.threadKeys?.length, 3, "three-member limit:group includes both local and remote members");

    remoteOnline = false;
    await sup.tick("scan-2");
    const openAfterOffline = sup.store.openQuestions().filter((q) => q.threadKey === "paseo:remote.remote-ask");
    assert.equal(openAfterOffline.length, 1, "transiently offline auto-discovered host must not resolve open question as left the scan");
    const groupAfterOffline = sup.store.openQuestions().find((q) => q.dedupeKey === "limit:group");
    assert.deepEqual(groupAfterOffline?.threadKeys?.includes("paseo:remote.remote-lim-1"), true, "three-member limit:group retains remote member while optional host is offline");
    assert.ok(sup.getState().snapshot?.threads?.some((r) => r.key === "paseo:remote.remote-ask"), "snapshot retains warm row while optional host is offline");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("failed histories remain excluded, permissions remain owner-blocked, closed stays closed", async () => {
  const m = mock([agent("a")], { failHistory: true });
  assert.equal((await createPaseoSource(m)(config))[0].excluded, "history-unavailable");
  assert.equal(paseoThread(agent("a", { pendingPermissions: [{}] }), "local").meta.blockedOnOwner, true);
  assert.equal(paseoThread(agent("a", { status: "closed" }), "local").excluded, "closed");
});
test("migration aliases suppress original provider delivery", () => {
  const native = paseoThread(agent("new", { labels: { "migration.source": "codex", "migration.sourceId": "old" } }), "local");
  const rows = mergeThreads({ codex: [{ key: "codex:old" }], paseo: [native] });
  assert.equal(rows.find(t => t.key === "codex:old").excluded, "paseo-migrated");
});
test("unsafe endpoint is rejected before connecting; concurrent scans do not overlap", async () => {
  let calls = 0;
  await assert.rejects(withPaseo({ paseo: { url: "ws://remote.example/ws" } }, () => {}, () => { calls++; }), /require wss/);
  assert.equal(calls, 0);
  let finish;
  const m = mock([]);
  m.client.connect = () => new Promise(resolve => { finish = resolve; });
  const source = createPaseoSource(m);
  const one = source(config), two = source(config);
  assert.equal(one, two);
  finish(); await one;
  assert.equal(m.closes(), 1);
});
test("disabled delivery cannot mutate an existing chat", async () => {
  const result = await deliverPaseo({ actionId: "action", factory: () => { throw Error("must not connect"); } });
  assert.equal(result.status, "blocked");
  assert.match(result.detail, /not enabled/);
});
test("incomplete pagination fails closed", async () => {
  const m = mock([]);
  m.client.agents.list = async () => ({ entries: [{ agent: agent("a") }], pageInfo: { hasMore: true, nextCursor: "repeat" } });
  await assert.rejects(createPaseoSource(m)(config), /incomplete/);
  assert.equal(m.closes(), 1);
});
test("timeout aborts late history work and closes only the owned client", async () => {
  const m = mock([agent("a")]);
  let resolveHistory;
  m.client.agents.ref = () => ({ timeline: { refetch: () => new Promise(resolve => { resolveHistory = resolve; }) } });
  const source = createPaseoSource(m);
  await assert.rejects(source({ paseo: { enabled: true, timeoutMs: 10 } }), /timed out/);
  assert.equal(m.closes(), 1);
  resolveHistory({ agent: agent("a"), entries: [] });
  await new Promise(resolve => setImmediate(resolve));
});

test("Paseo histories retain explicit PR links for live CI and review lookup", () => {
  const row = paseoThread(agent("a"), "local", [
    { item: { type: "user_message", text: "Finish https://github.com/example/project/pull/12" } },
    { item: { type: "assistant_message", text: "Follow-up https://github.com/example/project/pull/13. Previous: https://github.com/example/project/pull/12" } }
  ]);
  assert.deepEqual(row.prRefs, ["example/project#13", "example/project#12"]);
  assert.equal(row.repo, "example/project");
  assert.equal(row.cwd, null);
});

test("one slow history preserves inventory and other histories", async () => {
 const m=mock([agent("slow"),agent("ready")]);const original=m.client.agents.ref;
 m.client.agents.ref=id=>id==='slow'?{timeline:{refetch:()=>new Promise(()=>{})}}:original(id);
 const rows=await createPaseoSource(m)({paseo:{enabled:true,historyTimeoutMs:5}});
 assert.equal(rows.length,2);assert.equal(rows[0].excluded,'history-unavailable');assert.equal(rows[1].excluded,null);
});


test("embedded daemon can load disabled Paseo without its desktop SDK", () => {
  const loader = `export async function resolve(specifier, context, next) {
    if (specifier === "@getpaseo/client") throw new Error("Paseo SDK omitted from embedded bundle");
    return next(specifier, context);
  }`;
  const source = new URL("../src/fleet/sources/paseo.js", import.meta.url).href;
  const delivery = new URL("../src/fleet/paseo-delivery.js", import.meta.url).href;
  const script = `
    import assert from "node:assert/strict";
    const { createPaseoSource } = await import(${JSON.stringify(source)});
    await import(${JSON.stringify(delivery)});
    const scan = createPaseoSource();
    assert.deepEqual(await scan({ paseo: { enabled: false } }), []);
    await assert.rejects(scan({ paseo: { enabled: true } }), /SDK omitted/);
  `;
  const result = spawnSync(process.execPath, [
    "--experimental-loader", `data:text/javascript,${encodeURIComponent(loader)}`,
    "--input-type=module", "--eval", script
  ], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test("supervisor nudges never become owner instructions in judge context", () => {
  const entries = [
    { item: { type: "user_message", text: "Review only" } },
    { item: { type: "user_message", text: "[OpenAGI supervisor] Continue" } },
    { item: { type: "assistant_message", text: "Reviewed" } }
  ];
  const row = paseoThread(agent("a"), "host", entries);
  assert.equal(row.lastUserText, "Review only");
  assert.deepEqual(row.meta.conversation.map(m => m.text), ["Review only", "Reviewed"]);
});

const capacityError = "Selected model is at capacity. Please try a different model.";
const failureAt = "2026-01-01T00:10:00Z";
const laterAt = "2026-01-01T00:20:00Z";
const errorEntry = (message = capacityError) => ({ timestamp: failureAt, item: { type: "error", message } });

// Capacity is transient (2026-11-24: 18 of 27 scheduled turns on one model
// got it and the other 9 succeeded), so it backs off and resumes, bounded,
// instead of asking the owner to switch models.
test("Paseo capacity errors back off and resume through fresh and cached discovery", async () => {
  const a = agent("failed", { status: "error", model: "test-model", updatedAt: failureAt });
  const entries = [
    { timestamp: "2026-01-01T00:09:00Z", item: { type: "assistant_message", text: "I will finish the verification." } },
    errorEntry(),
    { timestamp: failureAt, item: { type: "tool_call", status: "failed", detail: { output: "private tool output" } } }
  ];
  const m = mock([a]);
  m.client.agents.ref = id => ({ timeline: { refetch: async () => {
    m.reads.push(id);
    return { agent: a, entries };
  } } });
  const source = createPaseoSource(m);
  for (let scan = 0; scan < 2; scan++) {
    const [row] = await source(config);
    assert.equal(row.error?.kind, "overloaded");
    assert.equal(row.error.text, capacityError);
    assert.equal(row.meta.model, "test-model");
    const classified = classifyThread(row);
    assert.equal(classified.state, "infra-blocked");
    assert.equal(threadHealth(classified.state, row.error), "red");
    // Inside the first backoff step it waits, 5 minutes after the failure.
    const early = decideThread(classified, row, { mode: "auto", now: Date.parse(failureAt) + 2 * 60_000 });
    assert.equal(early.action, "wait");
    assert.equal(early.notBefore, new Date(Date.parse(failureAt) + 5 * 60_000).toISOString());
    assert.equal(early.question ?? null, null);
    // After it, the bounded resume playbook takes over; no switch-model ask.
    const decision = decideThread(classified, row, { mode: "auto", now: Date.parse(laterAt) });
    assert.equal(decision.playbook, "resume");
    assert.equal(decision.question ?? null, null);
    assert.deepEqual(row.meta.conversation.map(m => m.text), ["I will finish the verification."]);
    assert.equal(JSON.stringify(row).includes("private tool output"), false);
  }
  assert.equal(m.reads.length, 1, "cached scans retain the error without another history read");
});

test("Paseo snapshot errors survive a bounded history without an error event", () => {
  const row = paseoThread(agent("failed", { status: "error", lastError: capacityError, updatedAt: failureAt }), "host");
  assert.equal(row.error?.kind, "overloaded");
  const unknown = paseoThread(agent("failed", { status: "error", lastError: "Provider failed unexpectedly" }), "host");
  assert.equal(unknown.error?.kind, "other");
  assert.equal(threadHealth(classifyThread(unknown).state, unknown.error), "red");
  const unread = paseoThread(agent("failed", { status: "error", lastError: capacityError }), "host", [], false);
  assert.equal(classifyThread(unread).state, "excluded", "an error cannot bypass unknown-history exclusion");
});

test("Paseo idle failures remain detectable and a newer failure replaces the older one", () => {
  const row = paseoThread(agent("a"), "host", [errorEntry()]);
  assert.equal(row.error?.kind, "overloaded");
  const newer = paseoThread(agent("a"), "host", [errorEntry(), errorEntry("Connection failed")]);
  assert.equal(newer.error?.kind, "network");
});

test("Paseo error notices clear after a newer message or a new active turn", () => {
  for (const type of ["user_message", "assistant_message"]) {
    const row = paseoThread(agent("a"), "host", [errorEntry(), { timestamp: laterAt, item: { type, text: "Continue" } }]);
    assert.equal(row.error, null, type);
  }
  const entries = [errorEntry()];
  const retry = paseoThread(agent("a", { lastUserMessageAt: laterAt }), "host", entries);
  assert.equal(retry.error, null, "a retry outside the history page supersedes the old failure");
  for (const extra of [
    { status: "running" }, { status: "initializing" }, { status: "closed" },
    { archivedAt: laterAt }, { status: "error", activeTurn: { startedAt: laterAt } }
  ]) {
    const row = paseoThread(agent("a", { lastError: capacityError, ...extra }), "host", entries);
    assert.equal(row.error, null, JSON.stringify(extra));
  }
  assert.equal(paseoThread(agent("a", { lastError: capacityError }), "host").error, null,
    "idle snapshot lastError alone is not evidence of a current failure");
});

test("Paseo detects only structured provider errors, not quoted errors or tool failures", () => {
  const entries = [
    { item: { type: "user_message", text: capacityError } },
    { item: { type: "assistant_message", text: capacityError } },
    { item: { type: "tool_call", status: "failed", error: capacityError } },
    { item: { type: "notification", level: "info", message: capacityError } }
  ];
  assert.equal(paseoThread(agent("a"), "host", entries).error, null);
});

test("Paseo failure details are bounded and redacted without replacing the assistant report", () => {
  const secret = "sk-" + "test".repeat(10);
  const message = capacityError + " key=" + secret + " ".repeat(9000);
  const row = paseoThread(agent("a"), "host", [
    { item: { type: "assistant_message", text: "Work in progress." } }, errorEntry(message)
  ]);
  assert.equal(row.error?.kind, "overloaded");
  assert.equal(row.error.text.includes(secret), false);
  assert.match(row.error.text, /\[redacted\]/);
  assert.ok(row.error.text.length <= 1000);
  assert.equal(row.lastAgentFull, "Work in progress.");
  assert.equal(row.meta.conversation.length, 1);
});

test("Paseo relative quota reset uses the failure time", () => {
  const message = "Individual quota reached. Resets in 2h.";
  for (const extra of [{}, { status: "error", lastError: message }]) {
    const row = paseoThread(agent("a", { updatedAt: laterAt, ...extra }), "host", [errorEntry(message)]);
    assert.equal(row.error?.kind, "usage-limit");
    assert.equal(row.error.resetAt, "2026-01-01T02:10:00.000Z");
  }
});

test("Paseo extracts asyncQuestions cards, case-insensitive migration sources, gh --repo PRs, and prioritizes attention", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-home-"));
  try {
    const paseoDir = path.join(tmpHome, ".paseo");
    fs.mkdirSync(paseoDir, { recursive: true });
    fs.writeFileSync(path.join(paseoDir, "paseo.pid"), JSON.stringify({ pid: 123, listen: "127.0.0.1:6767" }));
    fs.writeFileSync(path.join(paseoDir, "config.json"), JSON.stringify({ tls: { enabled: false } }));
    fs.writeFileSync(path.join(paseoDir, "pilot-password"), "local-secret-pw\n");

    const cfg = resolveFleetConfig({}, { home: tmpHome });
    assert.equal(cfg.paseo.enabled, false, "Paseo remains opt-in when env flag is unset");
    assert.equal(cfg.paseo.url, "ws://127.0.0.1:6767/ws");
    assert.equal(cfg.paseo.password, "local-secret-pw");

    fs.writeFileSync(path.join(paseoDir, "paseo.pid"), JSON.stringify({ pid: 123, listen: "6770" }));
    assert.equal(resolveFleetConfig({}, { home: tmpHome }).paseo.url, "ws://127.0.0.1:6770/ws");

    fs.writeFileSync(path.join(paseoDir, "paseo.pid"), JSON.stringify({ pid: 123, listen: "/tmp/paseo.sock" }));
    assert.equal(resolveFleetConfig({}, { home: tmpHome }).paseo.url, "ws://127.0.0.1:6767/ws");

    fs.writeFileSync(path.join(paseoDir, "paseo.pid"), JSON.stringify({ pid: 123, listen: "unix:///tmp/paseo.sock" }));
    assert.equal(resolveFleetConfig({}, { home: tmpHome }).paseo.url, "ws://127.0.0.1:6767/ws");

    const withConductorLabel = paseoThread(
      agent("migrated", {
        title: "Success pages — consolidation #5560",
        labels: { "migration.source": "Conductor", "migration.sourceId": "cond-123" },
        requiresAttention: true,
        attentionReason: "async_question",
        persistence: {
          metadata: {
            asyncQuestions: [
              { id: "aq-1", question: "Where should we deploy first?", options: ["Staging only", "Staging, then production"], resolution: null },
              { id: "aq-0", question: "Old resolved question", options: ["Yes"], resolution: "Yes" }
            ]
          }
        }
      }),
      "local",
      [
        { item: { type: "assistant_message", text: "Checked gh pr checks 5560 --repo acme/webapp and waiting on you." } }
      ]
    );
    assert.ok(withConductorLabel.meta.aliases.includes("conductor:cond-123"));
    assert.deepEqual(withConductorLabel.prRefs, ["acme/webapp#5560"]);
    assert.equal(withConductorLabel.meta.requiresAttention, true);
    assert.equal(withConductorLabel.meta.pendingCard?.app, "paseo");
    assert.equal(withConductorLabel.meta.pendingCard?.items.length, 1);
    assert.deepEqual(withConductorLabel.meta.pendingCard?.items[0].options, ["Staging only", "Staging, then production"]);

    const classified = classifyThread(withConductorLabel);
    const decision = decideThread(classified, withConductorLabel, { mode: "auto", now: Date.now() });
    const cardQ = decision.cardQuestion ?? decision.question;
    assert.equal(cardQ.kind, "agent-card");
    assert.deepEqual(cardQ.options, ["Staging only", "Staging, then production", "Dismiss"]);

    // Scan prioritizes requiresAttention and newest updatedAt first while breaking ties cleanly
    const m = mock([
      agent("old-quiet", { updatedAt: "2026-01-01T00:00:00Z", requiresAttention: false }),
      agent("newer-idle", { updatedAt: "2026-01-03T00:00:00Z", requiresAttention: false }),
      agent("attention-chat", { updatedAt: "2026-01-02T00:00:00Z", requiresAttention: true })
    ]);
    const source = createPaseoSource(m);
    await source({ paseo: { enabled: true, historyPerScan: 1 } });
    assert.deepEqual(m.reads, ["attention-chat"]);
    await source({ paseo: { enabled: true, historyPerScan: 1 } });
    assert.deepEqual(m.reads, ["attention-chat", "newer-idle"]);

    // Long-prefix (>40 char) Paseo asyncQuestions stay distinct after clamping
    const longA = "Deploy to staging environment first and run full regression suite";
    const longB = "Deploy to staging environment first and skip regression suite";
    const longThread = paseoThread(
      agent("long-opts", {
        persistence: { metadata: { asyncQuestions: [{ id: "aq-l", question: "Pick rollout", options: [longA, longB], resolution: null }] } }
      }),
      "local",
      []
    );
    const longDecision = decideThread(classifyThread(longThread), longThread, { mode: "auto", now: Date.now() });
    const longQ = longDecision.cardQuestion ?? longDecision.question;
    assert.equal(longQ.options.length, 3);
    assert.notEqual(longQ.options[0], longQ.options[1]);
    assert.deepEqual(longQ.meta.labels, [longA, longB]);

    // 36 hanging histories (9 batches * 35ms = 315ms > 160ms) stay bounded inside timeoutMs instead of rejecting the scan
    const slowAgents = Array.from({ length: 36 }, (_, idx) => agent(`slow-${idx}`));
    const slowMock = mock(slowAgents);
    slowMock.client.agents.ref = () => ({ timeline: { refetch: () => new Promise(() => {}) } });
    const slowSource = createPaseoSource(slowMock);
    const slowRows = await slowSource({ paseo: { enabled: true, timeoutMs: 160, historyTimeoutMs: 35, historyPerScan: 48 } });
    assert.equal(slowRows.length, 36);

    // Opaque wks_* workspaceId extracts human conductor workspace name, and connect latency shares scanStartedAt budget cleanly
    const migratedWorkspaceThread = paseoThread(
      agent("cond-ws", {
        workspaceId: "wks_9f8e7d6c5b4a",
        cwd: "/home/dev/paseo/migrated/mac/Users/shooby/Dev/bbapp/.conductor/bilbao",
        labels: { "migration.conductorWorkspaceName": "bilbao" }
      }),
      "local",
      []
    );
    assert.equal(migratedWorkspaceThread.workspace, "bilbao");

    const delayedConnectMock = mock(Array.from({ length: 20 }, (_, idx) => agent(`dc-${idx}`)));
    delayedConnectMock.client.agents.ref = () => ({ timeline: { refetch: () => new Promise(() => {}) } });
    const origConnect = delayedConnectMock.connect;
    delayedConnectMock.connect = async (...args) => {
      await new Promise((r) => setTimeout(r, 60));
      return origConnect(...args);
    };
    const delayedSource = createPaseoSource(delayedConnectMock);
    const delayedRows = await delayedSource({ paseo: { enabled: true, timeoutMs: 180, historyTimeoutMs: 120, historyPerScan: 20 } });
    assert.equal(delayedRows.length, 20);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// Review fix (#373): Paseo can post "[System Error] Selected model is at
// capacity…" and leave the session "running" with no active turn. Capacity
// is now overloaded, not a hard kind, so the stuck status must still read as
// failed for the backoff to run; a real active turn still reads as running.
test("a stuck running session with a transient system error reads as failed", () => {
  const stuck = paseoThread(agent("a", { status: "running" }), "host", [
    { timestamp: failureAt, item: { type: "assistant_message", text: `[System Error] ${capacityError}` } }
  ]);
  assert.equal(stuck.error?.kind, "overloaded");
  assert.equal(stuck.agentStatus, "error");
  const classified = classifyThread(stuck);
  assert.equal(classified.state, "infra-blocked");
  assert.equal(classified.infraKind, "overloaded");
  const network = paseoThread(agent("b", { status: "running" }), "host", [
    { timestamp: failureAt, item: { type: "assistant_message", text: "[System Error] stream disconnected before completion" } }
  ]);
  assert.equal(network.error?.kind, "network");
  assert.equal(network.agentStatus, "error");
  const working = paseoThread(agent("c", { status: "running", activeTurn: { startedAt: laterAt } }), "host", [
    { timestamp: failureAt, item: { type: "assistant_message", text: `[System Error] ${capacityError}` } }
  ]);
  assert.equal(working.error, null);
  assert.equal(working.agentStatus, "running");
});

test("Paseo timeline fetch backs off unresumable Codex threads and transient failures until updatedAt changes", async () => {
  let fakeNow = Date.parse("2026-01-01T00:10:00Z");
  const broken = agent("broken-codex", { status: "closed", updatedAt: "2026-01-01T00:00:00Z" });
  const flaky = agent("flaky-idle", { status: "idle", updatedAt: "2026-01-01T00:00:00Z" });
  const rowsRef = [broken, flaky];
  const reads = [];
  let flakyShouldFail = true;
  const client = {
    agents: {
      list: async () => ({ entries: rowsRef.map((a) => ({ agent: a })), pageInfo: { hasMore: false } }),
      ref: (id) => ({
        timeline: {
          refetch: async () => {
            reads.push(id);
            if (id === "broken-codex") {
              const err = new Error("Failed to resume Codex thread 01a1a588-d0d9-7222-b81c-f0af2da41e19");
              err.code = -32600;
              throw err;
            }
            if (flakyShouldFail) throw new Error("History timed out");
            return {
              agent: rowsRef.find((a) => a.id === id),
              entries: [{ item: { type: "assistant_message", text: "Recovered." }, timestamp: "2026-01-01T00:05:00Z" }]
            };
          }
        }
      })
    },
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "local" }, hosts: [] }) }
  };
  const source = createPaseoSource({ factory: () => client, now: () => fakeNow });
  const cfg = { paseo: { enabled: true, historyPerScan: 10 }, lookbackHours: 168 };

  // Initial scan tries both; both fail and remain excluded
  let out = await source(cfg);
  assert.deepEqual(reads, ["broken-codex", "flaky-idle"]);
  assert.equal(out.find((r) => r.key.endsWith("broken-codex")).excluded, "history-unavailable");
  assert.equal(out.find((r) => r.key.endsWith("flaky-idle")).excluded, "history-unavailable");

  // 30s later: BOTH are cooling down (neither is retried!)
  fakeNow += 30_000;
  await source(cfg);
  assert.equal(reads.length, 2, "neither broken nor flaky agent should be hammered 30s later");

  // 65s after initial failure: transient flaky-idle retries and recovers; permanent broken-codex stays backed off for 6h
  fakeNow += 35_000;
  flakyShouldFail = false;
  out = await source(cfg);
  assert.deepEqual(reads, ["broken-codex", "flaky-idle", "flaky-idle"]);
  assert.equal(out.find((r) => r.key.endsWith("flaky-idle")).excluded, null);

  // 2h later: broken-codex is STILL backed off
  fakeNow += 2 * 3600_000;
  await source(cfg);
  assert.equal(reads.length, 3, "unresumable Codex thread stays backed off for 6h while updatedAt is unchanged");

  // If broken-codex gets a newer updatedAt, it retries immediately
  broken.updatedAt = "2026-01-01T02:15:00Z";
  fakeNow += 300_000;
  await source(cfg);
  assert.deepEqual(reads, ["broken-codex", "flaky-idle", "flaky-idle", "broken-codex"]);

  // Resolved { error: "Failed to resume Codex thread ..." } SDK responses also trigger the 6h backoff
  let fakeNow2 = Date.parse("2026-01-02T00:10:00Z");
  const resolvedErrAgent = agent("resolved-broken", { status: "closed", updatedAt: "2026-01-02T00:00:00Z" });
  const reads2 = [];
  const client2 = {
    agents: {
      list: async () => ({ entries: [{ agent: resolvedErrAgent }], pageInfo: { hasMore: false } }),
      ref: (id) => ({
        timeline: {
          refetch: async () => {
            reads2.push(id);
            return { error: "Failed to resume Codex thread 01a1a567-a3c4-71c1-b295-4999ad808823", entries: [] };
          }
        }
      })
    },
    connect: async () => {},
    close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "local" }, hosts: [] }) }
  };
  const source2 = createPaseoSource({ factory: () => client2, now: () => fakeNow2 });
  const firstOut = await source2(cfg);
  assert.equal(firstOut[0].excluded, "history-unavailable");
  assert.deepEqual(reads2, ["resolved-broken"]);
  fakeNow2 += 2 * 3600_000;
  await source2(cfg);
  assert.deepEqual(reads2, ["resolved-broken"], "resolved SDK error must trigger 6h backoff instead of falling through");
});

test("paseoThread splits combined provider strings for aliases and mergeThreads excludes Paseo-owned claude duplicates", () => {
  const pt = paseoThread(
    agent("p-claude", {
      provider: "claude/claude-opus-5-5",
      providerSessionId: "sess-123"
    }),
    "srv_bb3",
    [],
    true
  );
  assert.ok(pt.meta.aliases.includes("claude:sess-123"), `expected claude:sess-123 alias, got ${JSON.stringify(pt.meta.aliases)}`);

  const dupByAlias = { key: "claude:sess-123", kind: "claude", id: "sess-123", claudeSessionId: "sess-123", meta: {} };
  const dupByOwned = { key: "claude:owned-456", kind: "claude", id: "owned-456", claudeSessionId: "owned-456", meta: { paseoOwned: true } };
  const standalone = { key: "claude:standalone-789", kind: "claude", id: "standalone-789", claudeSessionId: "standalone-789", meta: {} };
  const merged = mergeThreads({ claude: [dupByAlias, dupByOwned, standalone], paseo: [pt] });
  assert.equal(merged.find((t) => t.key === "claude:sess-123").excluded, "paseo-migrated");
  assert.equal(merged.find((t) => t.key === "claude:owned-456").excluded, "paseo-migrated");
  assert.equal(merged.find((t) => t.key === "claude:standalone-789").excluded, undefined);
});
