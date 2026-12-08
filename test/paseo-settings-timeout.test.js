import test from "node:test";
import assert from "node:assert/strict";
import { withPaseo } from "../src/fleet/sources/paseo.js";
import { readPaseoSessionSettings } from "../src/fleet/paseo-settings.js";
import { ToolRegistry } from "../src/tool-registry.js";

test("withPaseo does not hang forever when client.close() never resolves after timeout", async () => {
  const started = Date.now();
  const neverClosingClient = {
    connect: async () => {},
    close: () => new Promise(() => {}),
    hosts: { list: () => new Promise(() => {}) }
  };

  await assert.rejects(
    () => withPaseo(
      { paseo: { url: "ws://127.0.0.1:6767/ws", timeoutMs: 80, connectTimeoutMs: 80 } },
      async (client) => client.hosts.list(),
      () => neverClosingClient
    ),
    /timed out/i
  );

  // Must finish within ~3.5s (80ms request timeout + 3s close bound), never hang forever.
  assert.ok(Date.now() - started < 5_000, "withPaseo must bound client.close() on timeout");
});

test("readPaseoSessionSettings returns unavailable promptly when Paseo host/refresh hangs", async () => {
  const hangingClient = {
    connect: async () => {},
    close: async () => {},
    hosts: {
      list: async () => ({ self: { serverId: "srv_local" }, hosts: [] })
    },
    agents: {
      ref: () => ({
        refresh: () => new Promise(() => {})
      })
    }
  };

  const started = Date.now();
  const res = await readPaseoSessionSettings(
    { paseo: { enabled: true, url: "ws://127.0.0.1:6767/ws", timeoutMs: 120, connectTimeoutMs: 120 } },
    { serverId: "srv_local", agentId: "agent-1", factory: () => hangingClient }
  );

  assert.equal(res.ok, false);
  assert.equal(res.status, "unavailable");
  assert.match(res.detail, /timed out/i);
  assert.ok(Date.now() - started < 2_000);
});

test("ToolRegistry enforces per-tool timeoutMs so a hung tool never stalls Supervisor for 27 minutes", async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: "hung_fleet_tool",
    description: "Test tool that hangs",
    timeoutMs: 60,
    handler: () => new Promise(() => {})
  });

  const started = Date.now();
  const out = await registry.invoke("hung_fleet_tool", {}, {});
  assert.equal(out.ok, false);
  assert.match(out.error, /timed out/i);
  assert.ok(Date.now() - started < 1_000);
});
