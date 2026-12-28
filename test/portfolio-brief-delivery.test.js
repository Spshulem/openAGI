import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { AbiRuntime } from "../src/abi-runtime.js";
import { FileBackedAgentStore } from "../src/agent-store.js";
import { OutreachStore } from "../src/outreach-store.js";
import { FileBackedCronScheduler } from "../src/file-backed-cron-scheduler.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { RemoteFleetSupervisor, createFleetCapability } from "../src/fleet/remote.js";
import { createFleetRoute } from "../src/fleet/routes.js";

const chat = "devices:supervisor:main";
const job = slot => ({ id: "portfolio-brief-" + slot, name: slot + " Portfolio Brief", task: "prompt",
  input: { channel: "local", target: "supervisor", sessionId: chat }, dailyAt: "08:30",
  nextRunAt: new Date(Date.now() - 1000).toISOString() });

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brief-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = {
    cron: new FileBackedCronScheduler({ storePath: path.join(dir, "cron/jobs.json") }),
    outreach: new OutreachStore({ dir: path.join(dir, "outreach") }),
    agentHost: { store: new FileBackedAgentStore({ dir }) },
    channels: { deliver: async () => ({ delivered: false, reason: "no outbound transport" }) },
    noticeScheduledRun: AbiRuntime.prototype.noticeScheduledRun,
    deliverScheduledResult: AbiRuntime.prototype.deliverScheduledResult
  };
  return { dir, runtime, messages: () => runtime.agentHost.store.getSession(chat).messages };
}

test("worker briefs reach the main's inbox and phone history once, confirmed only after persistence", async t => {
  const worker = fixture(t);
  const hub = fixture(t);
  fs.writeFileSync(path.join(worker.dir, "node.json"), JSON.stringify({
    remote: "https://main.example.test", nodeToken: "worker-only", workerOnly: true
  }));
  const sup = worker.runtime.fleetSupervisor = new FleetSupervisor({ runtime: worker.runtime, dataDir: worker.dir, enableWatcher: false });
  t.after(() => sup.stop());
  const capability = createFleetCapability(sup);
  hub.runtime.nodeCapabilities = { dispatch: async (_, __, op, payload) => capability.invoke(op, payload) };
  const connect = () => new RemoteFleetSupervisor({ nodeId: "worker", runtime: hub.runtime, dataDir: hub.dir });
  const remote = connect();
  const read = () => new FileBackedCronScheduler({ storePath: worker.runtime.cron.storePath })
    .listJobs().map(j => j.accountabilityRuns[0]);
  for (const slot of ["morning", "midday", "evening"]) worker.runtime.cron.addJob(job(slot));
  await worker.runtime.cron.runDue(async j => {
    const result = { reply: "Decision for " + j.id };
    await worker.runtime.deliverScheduledResult(j, result);
    return result;
  });
  assert.equal(worker.messages().length, 0);
  assert.equal(read().length, 3);
  assert.ok(read().every(r => r.pendingBriefId && !r.transportConfirmed));
  assert.equal(worker.runtime.outreach.list().length, 3);
  const poll = async client => {
    await client.request("GET", "/fleet/api/state");
    await new Promise(resolve => setImmediate(resolve));
  };
  const snapshot = hub.runtime.outreach.snapshot.bind(hub.runtime.outreach);
  hub.runtime.outreach.snapshot = () => { throw Error("inbox unavailable"); };
  await poll(remote);
  assert.equal(hub.messages().length, 3);
  assert.ok(read().every(r => !r.transportConfirmed));
  assert.equal(new OutreachStore({ dir: path.join(hub.dir, "outreach") }).list().length, 0);
  hub.runtime.outreach.snapshot = snapshot;
  await poll(remote);
  assert.equal(hub.runtime.outreach.list().length, 3);
  assert.ok(read().every(r => !r.transportConfirmed));
  const route = createFleetRoute({ supervisor: remote, runtime: hub.runtime, dataDir: hub.dir });
  const url = new URL("http://localhost/fleet/api/morning-brief");
  assert.match((await route("GET", url.pathname, url)).body.brief.text, /Decision for portfolio-brief-morning/);
  await poll(connect());
  assert.ok(read().every(r => r.transportConfirmed && !r.pendingBriefId));
  assert.equal(sup.store.pendingChatNotices().length, 0);
  assert.equal(new OutreachStore({ dir: path.join(hub.dir, "outreach") }).list().length, 3);
  assert.equal(hub.messages().length, 3);
  assert.equal(hub.runtime.outreach.list().length, 3);
});

test("a main using remote Fleet saves its own scheduled brief directly", async t => {
  const hub = fixture(t);
  hub.runtime.fleetSupervisor = new RemoteFleetSupervisor({ nodeId: "worker", runtime: hub.runtime, dataDir: hub.dir });
  const result = { reply: "Review the launch." };
  await hub.runtime.deliverScheduledResult(job("midday"), result);
  assert.equal(result.delivered?.target, chat);
  assert.equal(result.deliveryError, undefined);
  assert.equal(hub.messages()[0].metadata.scheduledJobId, "portfolio-brief-midday");
  assert.equal(hub.runtime.outreach.list().length, 1);
});

test("a paired local fallback, suppressed post or throw never confirms a brief", async t => {
  const { runtime } = fixture(t);
  for (const receipt of [{ posted: true, remoteRequired: true, deliveredLocal: true, deliveredRemote: false },
    { posted: false, suppressed: true, deliveredRemote: true }, null]) {
    runtime.fleetSupervisor = { postSupervisorChatUpdate() { if (!receipt) throw Error("offline"); return receipt; } };
    const result = { reply: "Review the launch." };
    await runtime.deliverScheduledResult(job("evening"), result);
    assert.equal(result.delivered, undefined);
    assert.ok(result.deliveryError);
  }
});

test("a local main confirms the automatic occurrence in the persisted scheduler", async t => {
  const { dir, runtime, messages } = fixture(t);
  const sup = runtime.fleetSupervisor = new FleetSupervisor({ runtime, dataDir: dir, enableWatcher: false });
  t.after(() => sup.stop());
  runtime.cron.addJob(job("morning"));
  await runtime.cron.runDue(async j => {
    const result = { reply: "Current blockers." };
    await runtime.deliverScheduledResult(j, result);
    return result;
  });
  const [saved] = new FileBackedCronScheduler({ storePath: runtime.cron.storePath }).listJobs();
  assert.equal(saved.accountabilityRuns[0].transportConfirmed, true);
  assert.equal(messages().length, 1);
  assert.equal(messages()[0].metadata.kind, "portfolio_brief");
});

test("portfolio brief over 16k chars is delivered whole (up to 64k) without mid-word chopping", async t => {
  const { dir, runtime, messages } = fixture(t);
  const sup = runtime.fleetSupervisor = new FleetSupervisor({ runtime, dataDir: dir, enableWatcher: false });
  t.after(() => sup.stop());
  const longBrief = Array.from({ length: 240 }, (_, i) => `**${i + 1}. Decision item ${i + 1}**\n- Situation: Complete explanation sentence for item ${i + 1} with enough detail to exceed sixteen thousand characters.`).join("\n\n");
  assert.ok(longBrief.length > 25_000 && longBrief.length < 64_000);
  const result = { reply: longBrief };
  await runtime.deliverScheduledResult(job("morning"), result);
  assert.equal(messages().length, 1);
  assert.ok(messages()[0].content.includes("240. Decision item 240"), "must not chop brief at 16,000 chars");
  assert.ok(messages()[0].content.length > 25_000);
});

test("an owner-proxy append requires the matching hub message id, not just HTTP 200", async t => {
  for (const match of [false, true]) {
    const { runtime, dir } = fixture(t);
    fs.writeFileSync(path.join(dir, "node.json"), JSON.stringify({
      remote: "https://main.example.test", ownerProxyToken: "test-only"
    }));
    const supervisorChatFetch = async (_, request) => {
      const [message] = JSON.parse(request.body).messages;
      return { ok: true, json: async () => ({ appended: [{ id: match ? message.id : "unrelated" }] }) };
    };
    const sup = runtime.fleetSupervisor = new FleetSupervisor({ runtime, dataDir: dir, enableWatcher: false, deps: { supervisorChatFetch } });
    t.after(() => sup.stop());
    const result = { reply: "The evening report." };
    await runtime.deliverScheduledResult(job("evening"), result);
    assert.equal(Boolean(result.delivered), match);
  }
});
