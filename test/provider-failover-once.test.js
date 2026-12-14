// #332 review: a quota-blocked session with no parsed reset time must not be
// failed over again for the same failure once its 12 h mute expires.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { paseoThread } from "../src/fleet/sources/paseo.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("auto-failover runs once per failure, not again after the mute expires", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-once-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agent = { id: "quota-agent-1", title: "Bob chat", status: "running", provider: "codex/gpt-5.4", cwd: "/home/dev/app", createdAt: "2026-11-22T01:00:00.000Z", updatedAt: "2026-11-22T03:00:00.000Z" };
  let entries = [
    { timestamp: "2026-11-22T02:58:00.000Z", item: { type: "user_message", text: "Unify the chat composer." } },
    { timestamp: "2026-11-22T03:00:00.000Z", item: { type: "assistant_message", text: "[System Error] You've hit your usage limit." } }
  ];
  const created = [];
  const replacements = [];
  const factory = () => ({
    connect: async () => {}, close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "srv_x" }, hosts: [] }) },
    agents: {
      list: async () => ({ entries: [{ agent }, ...replacements.map((r) => ({ agent: r }))], pageInfo: { hasMore: false } }),
      ref: (id) => ({ refresh: async () => {}, current: () => (id === agent.id ? agent : replacements.find((r) => r.id === id) ?? null), timeline: { refetch: async () => ({ entries }) } }),
      create: async (spec) => {
        created.push(spec);
        const replacement = { id: `replacement-${created.length}`, title: spec.title, status: "idle", provider: "claude", cwd: spec.cwd, createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString() };
        replacements.push(replacement);
        return { id: replacement.id };
      }
    },
    providers: { waitForReady: async () => ({ entries: [
      { provider: "codex", status: "ready", models: [{ id: "gpt-5.4", isDefault: true }] },
      { provider: "claude", status: "ready", models: [{ id: "claude-opus-4-6", isDefault: true }] }
    ] }) }
  });
  let nowMs = Date.parse("2026-11-22T03:05:00.000Z");
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { events: { emit() {} } },
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false } },
    deps: {
      now: () => nowMs,
      paseoFactory: factory,
      listPaseoThreads: async () => [paseoThread(agent, "srv_x", entries, true)],
      fetchPrStates: async () => new Map(),
      executor: { deliver: async (a) => ({ status: "sent", route: a.route, detail: "ok" }), inFlight: () => [], whenIdle: async () => {} }
    }
  });
  sup.store.savePreferences({ ...sup.store.preferences(), paseoFailoverOwner: "openagi" });
  const mapped = paseoThread(agent, "srv_x", entries, true);
  assert.equal(mapped.error?.kind, "usage-limit");
  assert.ok(!mapped.error?.resetAt, "no parsed reset time: the 12 h mute applies");

  await sup._tick("timer");
  assert.equal(created.length, 1, "the first scan fails over once");

  nowMs += 13 * 3_600_000; // past the 12 h mute, same unchanged failure
  agent.updatedAt = new Date(nowMs - 5 * 60_000).toISOString(); // metadata churn, no new error
  await sup._tick("timer");
  assert.equal(created.length, 1, "the same failure is not failed over a second time");

  // A genuinely new failure on the old session is handled by the
  // continuation it already has (2026-11-24: four sources got a second
  // continuation this way): reused, not a second create.
  entries = [...entries, { timestamp: new Date(nowMs - 60_000).toISOString(), item: { type: "assistant_message", text: "[System Error] You've hit your usage limit." } }];
  agent.updatedAt = new Date(nowMs - 60_000).toISOString();
  nowMs += 60_000;
  await sup._tick("timer");
  assert.equal(created.length, 1, "a new failure reuses the existing continuation");
  assert.equal(sup.store.providerFailoverFor("paseo:srv_x.quota-agent-1")?.newKey, "paseo:srv_x.replacement-1");
  assert.ok(sup.store.actions(50).some((a) => a.playbook === "provider-failover" && a.route === "paseo-reuse"), "the reuse is journaled");
});
