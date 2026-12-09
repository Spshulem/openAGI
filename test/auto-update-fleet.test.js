import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_AUTO_UPDATE_INTERVAL_MS,
  createSelfUpdateCapability,
  isSupervisedLinuxService,
  resolveAutoUpdateSchedule
} from "../src/self-update.js";
import { createDurableRuntime } from "../src/abi-runtime.js";
import { ToolRegistry, registerCoreTools } from "../src/tool-registry.js";
import { ownerPrincipal } from "../src/owner-authority.js";

test("resolveAutoUpdateSchedule defaults to 10-minute auto-update on supervised Linux and stays opt-in elsewhere", () => {
  assert.equal(isSupervisedLinuxService({ INVOCATION_ID: "abc" }, "linux"), true);
  assert.equal(isSupervisedLinuxService({ INVOCATION_ID: "abc" }, "darwin"), false);
  assert.equal(isSupervisedLinuxService({}, "linux"), false);

  const supervised = resolveAutoUpdateSchedule({ INVOCATION_ID: "abc" }, "linux");
  assert.equal(supervised.enabled, true);
  assert.equal(supervised.intervalMs, DEFAULT_AUTO_UPDATE_INTERVAL_MS);
  assert.equal(supervised.dailyAt, null);

  const optedOut = resolveAutoUpdateSchedule({ INVOCATION_ID: "abc", OPENAGI_AUTO_UPDATE: "0" }, "linux");
  assert.equal(optedOut.enabled, false);

  const customInterval = resolveAutoUpdateSchedule({ INVOCATION_ID: "abc", OPENAGI_AUTO_UPDATE_INTERVAL_SECONDS: "300" }, "linux");
  assert.equal(customInterval.enabled, true);
  assert.equal(customInterval.intervalMs, 300_000);

  const macDefault = resolveAutoUpdateSchedule({}, "darwin");
  assert.equal(macDefault.enabled, false);
  assert.equal(macDefault.dailyAt, "04:30");

  const bareOptIn = resolveAutoUpdateSchedule({ OPENAGI_AUTO_UPDATE: "1" }, "linux");
  assert.equal(bareOptIn.enabled, true);
  assert.equal(bareOptIn.dailyAt, "04:30");
});

test("createSelfUpdateCapability handles check, apply, onUpdated callback, and rejects invalid ops", async () => {
  const callbacks = [];
  const cap = createSelfUpdateCapability({
    check: async () => ({ ok: true, updateAvailable: true, behind: 2 }),
    apply: async () => ({ updated: true, from: "aaa", to: "bbb" }),
    onUpdated: (res) => callbacks.push(res)
  });

  const h = await cap.health();
  assert.equal(h.capability.id, "self-update");
  assert.deepEqual(h.capability.operations, ["check", "apply"]);

  const chk = await cap.invoke("check");
  assert.equal(chk.updateAvailable, true);
  assert.equal(callbacks.length, 0);

  const app = await cap.invoke("apply");
  assert.equal(app.updated, true);
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].to, "bbb");

  await assert.rejects(() => cap.invoke("exec"), /Unsupported self-update operation/);
});

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-autoupdate-mig-"));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

test("createDurableRuntime auto-migrates untouched legacy self-update job on supervised Linux without overriding explicit disables", (t) => {
  const dir = fs.mkdtempSync(path.join(tempRoot, "run-"));

  const cronDir = path.join(dir, "cron");
  fs.mkdirSync(cronDir, { recursive: true });
  fs.writeFileSync(path.join(cronDir, "jobs.json"), JSON.stringify({
    jobs: [{
      id: "self-update",
      name: "Self-update",
      enabled: false,
      task: "self-update",
      input: {},
      intervalMs: null,
      dailyAt: "04:30",
      nextRunAt: null,
      createdAt: "2026-11-14T00:00:00.000Z",
      lastRunAt: null
    }]
  }));

  const prevInv = process.env.INVOCATION_ID;
  const prevSup = process.env.OPENAGI_SUPERVISED;
  const prevAuto = process.env.OPENAGI_AUTO_UPDATE;
  process.env.INVOCATION_ID = "systemd-unit-test";
  process.env.OPENAGI_SUPERVISED = "1";
  delete process.env.OPENAGI_AUTO_UPDATE;
  t.after(() => {
    if (prevInv === undefined) delete process.env.INVOCATION_ID;
    else process.env.INVOCATION_ID = prevInv;
    if (prevSup === undefined) delete process.env.OPENAGI_SUPERVISED;
    else process.env.OPENAGI_SUPERVISED = prevSup;
    if (prevAuto === undefined) delete process.env.OPENAGI_AUTO_UPDATE;
    else process.env.OPENAGI_AUTO_UPDATE = prevAuto;
  });

  if (process.platform === "linux") {
    const rt = createDurableRuntime({ dataDir: dir });
    const job = rt.cron.listJobs().find((j) => j.id === "self-update");
    assert.equal(job.enabled, true, "legacy default-off job must auto-enable on supervised Linux");
    assert.equal(job.intervalMs, DEFAULT_AUTO_UPDATE_INTERVAL_MS);
    assert.equal(job.dailyAt, null);

    // Explicitly disabling after a run is preserved across restarts.
    rt.cron.updateJob("self-update", { lastRunAt: "2026-12-09T00:00:00.000Z" });
    rt.cron.enableJob("self-update", false);
    const rt2 = createDurableRuntime({ dataDir: dir });
    const job2 = rt2.cron.listJobs().find((j) => j.id === "self-update");
    assert.equal(job2.enabled, false, "owner-disabled self-update must stay disabled");
  }
});

test("fleet_update_hosts tool enforces owner access and fans out check/apply", async () => {
  const calls = [];
  const runtime = {
    fleetUpdateHosts: async (opts) => {
      calls.push(opts);
      return { ok: true, updated: opts.action === "apply", nodes: [{ nodeId: "buildbot3", updated: opts.action === "apply" }] };
    }
  };
  const registry = new ToolRegistry();
  registerCoreTools(registry, runtime);

  const nonOwner = await registry.invoke("fleet_update_hosts", { action: "check" }, { channel: "local", from: "other" });
  assert.equal(nonOwner.ok, false);
  assert.match(nonOwner.error, /Only the owner/);

  const ownerCtx = { __owner: ownerPrincipal("owner") };
  const chk = await registry.invoke("fleet_update_hosts", { action: "check" }, ownerCtx);
  assert.equal(chk.ok, true);
  assert.equal(chk.result.nodes.length, 1);

  const app = await registry.invoke("fleet_update_hosts", { action: "apply", includeNodes: true }, ownerCtx);
  assert.equal(app.ok, true);
  assert.equal(app.result.updated, true);
  assert.equal(calls.at(-1).scheduleLocalRestart, true);
});
