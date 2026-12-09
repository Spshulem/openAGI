import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CronScheduler } from "../src/cron-scheduler.js";
import { ToolRegistry, registerCoreTools } from "../src/tool-registry.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { TOOL_OUTPUT_MAX_CHARS } from "../src/context-trim.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetCapability, RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { registerFleetTools } from "../src/fleet/tools.js";

test("list_cron_jobs returns compact summaries for 40+ large schedules without truncating and supports filters", async () => {
  const cron = new CronScheduler();
  for (let i = 1; i <= 40; i += 1) {
    const project = i <= 10 ? "AI-SEO" : (i <= 20 ? "YouTube/Social" : "BuildBetter");
    const job = cron.addJob({
      id: `job_${i}`,
      name: `${project} routine ${i}`,
      task: "prompt",
      dailyAt: "09:00",
      input: {
        project,
        prompt: `Run detailed audit #${i} for ${project}. ` + "Detailed checklist step. ".repeat(60)
      }
    });
    job.lastOutput = "Verbose previous run output. ".repeat(200);
    if (i === 40) cron.enableJob(job.id, false);
  }

  const registry = new ToolRegistry();
  registerCoreTools(registry, { cron });
  const ownerCtx = { __owner: ownerPrincipal("owner") };

  const all = await registry.invoke("list_cron_jobs", {}, ownerCtx);
  assert.equal(all.ok, true);
  assert.equal(all.result.length, 40, "all 40 jobs must be returned");
  const serialized = JSON.stringify(all.result);
  assert.ok(serialized.length < TOOL_OUTPUT_MAX_CHARS, `40 compact jobs (${serialized.length} chars) must stay under TOOL_OUTPUT_MAX_CHARS (${TOOL_OUTPUT_MAX_CHARS})`);
  assert.equal(all.result[0].promptTruncated, true);
  assert.equal("lastOutput" in all.result[0], false, "compact mode must omit bulky lastOutput blobs");

  const seoOnly = await registry.invoke("list_cron_jobs", { project: "ai-seo" }, ownerCtx);
  assert.equal(seoOnly.ok, true);
  assert.equal(seoOnly.result.length, 10);

  const enabledOnly = await registry.invoke("list_cron_jobs", { enabledOnly: true }, ownerCtx);
  assert.equal(enabledOnly.result.length, 39);

  const exact = await registry.invoke("list_cron_jobs", { id: "job_1" }, ownerCtx);
  assert.equal(exact.ok, true);
  assert.equal(exact.result.length, 1);
  assert.ok(exact.result[0].input.prompt.length > 500, "exact id lookup returns full untruncated prompt");
});

test("fleet_organize_project batch-pins 11 projects over RemoteFleetSupervisor in one lightweight call with zero state bloat", async (t) => {
  const workerDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-proj-worker-"));
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-proj-remote-"));
  t.after(() => {
    fs.rmSync(workerDir, { recursive: true, force: true });
    fs.rmSync(remoteDir, { recursive: true, force: true });
  });

  const worker = new FleetSupervisor({ dataDir: workerDir, config: { enabled: false } });
  t.after(() => worker.stop());

  let getStateCalls = 0;
  const origGetState = worker.getState.bind(worker);
  worker.getState = () => {
    getStateCalls += 1;
    return origGetState();
  };

  const cap = createFleetCapability(worker);
  const dispatches = [];
  const remote = new RemoteFleetSupervisor({
    nodeId: "worker-1",
    dataDir: remoteDir,
    runtime: {
      nodeCapabilities: {
        dispatch: async (nodeId, capId, op, payload) => {
          dispatches.push(payload);
          return cap.invoke(op, payload);
        },
        list: () => []
      }
    }
  });

  const registry = new ToolRegistry();
  registerFleetTools(registry, remote);

  const elevenProjects = [
    "AI-SEO", "YouTube/Social", "Paid Ads", "BB Recorder", "Amplemarket",
    "QA Backlog", "BuildBetter Core/BoB", "PR & Session Triage",
    "OpenAGI/Paseo Migration", "Sales CLI/Anthropic", "Personal Apps"
  ];

  const batchRes = await registry.invoke("fleet_organize_project", {
    action: "upsert_projects",
    projects: elevenProjects.map((project) => ({ project, pinned: true, priority: "high" }))
  }, { __confirmed: true });

  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.result.savedCount, 11);
  assert.equal(batchRes.result.pinnedProjects.length, 11);
  assert.equal("state" in batchRes.result, false, "must never leak full supervisor state blob into tool output");
  assert.equal(getStateCalls, 0, "lightweight remote project batch must never serialize supervisor.getState()");
  assert.equal(dispatches.at(-1).lightweight, true);
  assert.ok(JSON.stringify(batchRes.result).length < 4_000, "batch pin confirmation stays tiny and unclipped");

  const listRes = await registry.invoke("fleet_organize_project", { action: "list_projects" }, { __confirmed: true });
  assert.equal(listRes.ok, true);
  assert.equal(listRes.result.pinnedProjects.length, 11);
  assert.deepEqual(
    listRes.result.pinnedProjects.map((p) => p.name).sort(),
    [...elevenProjects].sort()
  );

  // Remote DELETE /fleet/api/projects/:id works cleanly over createFleetCapability too.
  const delRes = await registry.invoke("fleet_organize_project", { action: "delete_project", project: "Personal Apps" }, { __confirmed: true });
  assert.equal(delRes.ok, true);
  assert.equal(delRes.result.deleted, true);
  assert.equal(delRes.result.pinnedProjects.length, 10);
});
