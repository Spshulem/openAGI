import test from "node:test";
import assert from "node:assert/strict";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";

function makeRemote(handler) {
  const remote = new RemoteFleetSupervisor({
    baseUrl: "http://127.0.0.1:43210",
    authToken: "test-token",
    nodeId: "node_test"
  });
  remote.request = handler;
  return remote;
}

test("RemoteFleetSupervisor.getPortfolio dedupes concurrent calls, serves fresh cache, and falls back on timeout", async () => {
  let calls = 0;
  let shouldFail = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });

  const remote = makeRemote(async (method, path, body) => {
    assert.equal(method, "GET");
    assert.equal(path, "/fleet/api/portfolio");
    calls += 1;
    if (calls === 1) await gate;
    if (shouldFail) throw new Error("timeout");
    return { projects: [{ name: "BuildBetter" }, { name: "openAGI" }], limit: body?.limit };
  });

  // 1. Concurrent callers share one in-flight request
  const p1 = remote.getPortfolio({ limit: 100 });
  const p2 = remote.getPortfolio({ limit: 100 });
  assert.equal(calls, 1);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.projects.length, 2);
  assert.equal(r2.projects.length, 2);
  assert.equal(calls, 1);

  // 2. Subsequent call within 15s hits cache
  const r3 = await remote.getPortfolio({ limit: 100 });
  assert.equal(r3.projects.length, 2);
  assert.equal(calls, 1);

  // 3. Stale entry (>60s old) falls back to cached value when refresh times out
  const entry = [...remote._portfolioCache.values()][0];
  entry.at = Date.now() - 120_000;
  shouldFail = true;
  const r4 = await remote.getPortfolio({ limit: 100 });
  assert.equal(r4.projects.length, 2);
  assert.equal(calls, 2);
});

test("RemoteFleetSupervisor.getOrganization caches/dedupes and project mutations + tick invalidate both caches", async () => {
  let orgCalls = 0;
  let portfolioCalls = 0;
  const remote = makeRemote(async (method, path) => {
    if (method === "GET" && path === "/fleet/api/projects") {
      orgCalls += 1;
      return { organization: { projects: [{ id: "openagi", name: "openAGI" }] } };
    }
    if (method === "GET" && path === "/fleet/api/portfolio") {
      portfolioCalls += 1;
      return { projects: [{ name: "openAGI" }] };
    }
    if (method === "POST" && path === "/fleet/api/projects") {
      return { project: { id: "strictly" }, organization: { projects: [{ id: "openagi" }, { id: "strictly" }] } };
    }
    if (method === "POST" && path === "/fleet/api/scan") {
      return { ok: true };
    }
    throw new Error(`unexpected ${method} ${path}`);
  });

  const [o1, o2] = await Promise.all([remote.getOrganization(), remote.getOrganization()]);
  assert.equal(orgCalls, 1);
  assert.equal(o1.projects.length, 1);
  assert.equal(o2.projects.length, 1);

  await remote.getPortfolio({ limit: 100 });
  assert.equal(portfolioCalls, 1);

  // Project mutation invalidates both caches
  await remote.upsertProject({ name: "Strictly Vacations" });
  assert.equal(remote._orgCache, null);
  assert.equal(remote._portfolioCache.size, 0);

  await remote.getOrganization();
  await remote.getPortfolio({ limit: 100 });
  assert.equal(orgCalls, 2);
  assert.equal(portfolioCalls, 2);

  // tick() invalidates both caches
  await remote.tick();
  assert.equal(remote._orgCache, null);
  assert.equal(remote._portfolioCache.size, 0);
});
