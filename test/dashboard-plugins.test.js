import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createHostedInterface } from "../src/hosted-interface.js";
import { SkillRegistry } from "../src/skills.js";
import { registerCoreTools, ToolRegistry } from "../src/tool-registry.js";

test("dashboard plugins opt in independently, persist and leave Supervisor data intact", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-dashboard-plugins-"));
  // First-run HTML is normally gated by provider setup. Configure only a
  // placeholder local model and never call it.
  const prior = process.env.OPENAGI_LOCAL_MODEL;
  process.env.OPENAGI_LOCAL_MODEL = "mock-dashboard-model";
  const token = "mock-dashboard-owner";
  const at = "2026-12-12T12:00:00.000Z";
  const key = "coding:plugin-test";
  const initiative = {
    name: "Website", goal: "Verify the new welcome page", pinned: true, stage: "waiting_on_you",
    counts: { running: 1, activeWork: 2, waitingCi: 0, needsYou: 1 }, openQuestions: [{ id: "q-review" }]
  };
  const cards = [
    { questionId: "q-review", headline: "Review welcome page", project: "Website", kindLabel: "Needs Decision" },
    { questionId: "q-fyi", headline: "Routine update", askType: "fyi" },
    { questionId: "q-hidden", headline: "Held for context", needsYou: false },
    { questionId: "q-build", headline: "Choose build scope", project: "App" }
  ];
  let fleetReads = 0;
  let scans = 0;
  const runtime = { dataDir, fleetSupervisor: {
    getState: () => {
      fleetReads++;
      return { snapshot: { at, threads: [
        { key, title: "Welcome page", workspace: "Website", lastActivityAt: at },
        { key: "coding:excluded", title: "Excluded session", excluded: true }
      ] }, cards };
    },
    getPortfolio: () => {
      fleetReads++;
      return { snapshotAt: at, totals: { projects: 1 }, projects: [initiative] };
    },
    getOrganization: () => ({ projects: [initiative] }),
    threadDetail: (received) => received === key ? {
      title: "Welcome page", workspace: "Website", state: "waiting", lastActivityAt: at
    } : null,
    threadConversation: (_key, options) => {
      assert.equal(options.limit, 12);
      return { messages: [
        { role: "user", text: "Keep the existing layout." },
        { role: "tool", text: "Internal tool output" },
        { role: "assistant", text: "Ready for review." }
      ] };
    },
    tick: () => { scans++; }
  } };
  let app;
  t.after(async () => {
    await app?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (prior === undefined) delete process.env.OPENAGI_LOCAL_MODEL;
    else process.env.OPENAGI_LOCAL_MODEL = prior;
  });
  let base;
  const start = async () => {
    app = createHostedInterface(runtime, {
      host: "127.0.0.1", port: 0, tickerMs: 0, dataDir, authToken: token, nodeControlEnabled: false
    });
    base = (await app.listen()).url;
  };
  const auth = { authorization: "Bearer " + token };
  const get = (route) => fetch(new URL(route, base), { headers: auth });
  const json = async (route) => {
    const response = await get(route);
    assert.equal(response.status, 200);
    return response.json();
  };
  const toggle = (id, enabled, headers = {}, suffix = "") => fetch(new URL("/api/plugins/" + id + suffix, base), {
    method: "POST", headers: { ...auth, "content-type": "application/json", ...headers },
    body: JSON.stringify({ enabled })
  });

  await start();
  assert.equal((await fetch(new URL("/api/plugins", base))).status, 401);
  const catalog = (await json("/api/plugins")).plugins;
  assert.deepEqual(catalog.map(p => [p.id, p.enabled]), [
    ["projects", false], ["follow-up", false], ["session-catch-up", false]
  ]);
  for (const plugin of catalog) assert.equal((await get("/api/plugins/" + plugin.id + "/view")).status, 403);
  assert.equal(fleetReads, 0, "disabled views never read fleet data");
  assert.match(await (await get("/")).text(), /data-plugin="projects" hidden/);
  assert.equal((await get("/fleet")).status, 200);

  assert.equal((await toggle("projects", true, { origin: "https://other.example" })).status, 403);
  assert.equal((await toggle("projects", true, { "x-openagi-agent-id": "agent-1" })).status, 403);
  assert.equal((await toggle("projects", true, { authorization: "" }, "?token=" + token)).status, 403);
  assert.equal((await toggle("projects", "true")).status, 400);
  assert.equal((await toggle("not-in-catalog", true)).status, 404);
  assert.equal(fs.existsSync(path.join(dataDir, "dashboard-plugins.json")), false);

  const changes = await Promise.all(catalog.map(plugin => toggle(plugin.id, true)));
  assert.deepEqual(changes.map(response => response.status), [200, 200, 200]);
  assert.equal((await get("/api/plugins")).headers.get("cache-control"), "no-store");
  assert.match(await (await get("/")).text(), /data-plugin="projects">/);
  assert.match(await (await get("/fleet")).text(), /href="\/\?tab=projects" data-plugin="projects">/);
  const before = await json("/api/plugins/projects/view");
  assert.equal(before.projects[0].goal, initiative.goal);
  assert.equal(before.projects[0].questionId, "q-review");
  assert.deepEqual((await json("/api/plugins/follow-up/view")).items.map(i => i.questionId), ["q-review", "q-build"]);
  assert.deepEqual((await json("/api/plugins/session-catch-up/view")).sessions.map(s => s.key), [key]);
  const detail = await json("/api/plugins/session-catch-up/view?thread=" + encodeURIComponent(key));
  assert.deepEqual(detail.context.messages.map(m => m.text), ["Keep the existing layout.", "Ready for review."]);

  assert.equal((await toggle("projects", false)).status, 200);
  await app.close();
  await start();
  assert.deepEqual((await json("/api/plugins")).plugins.map(p => p.enabled), [false, true, true]);
  assert.equal((await get("/api/plugins/projects/view")).status, 403);
  assert.deepEqual((await json("/fleet/api/projects")).organization.projects, [initiative]);
  assert.equal((await json("/fleet/api/state")).cards.length, cards.length);
  assert.equal((await toggle("projects", true)).status, 200);
  assert.deepEqual(await json("/api/plugins/projects/view"), before);
  assert.equal(scans, 0, "reading plugin data does not trigger a scan");
});

test("coordination workflows run by name without taking additional model tool slots", async () => {
  const runtime = {
    dataDir: process.env.OPENAGI_DATA_DIR,
    tools: new ToolRegistry(),
    agentHost: { modelProvider: { generate: async ({ input }) => ({ text: input }) } }
  };
  registerCoreTools(runtime.tools, runtime);
  runtime.skills = new SkillRegistry({
    runtime,
    dirs: [fileURLToPath(new URL("../examples/skills/", import.meta.url))]
  });
  const names = ["openagi-handoff", "openagi-background-agent", "openagi-supervisor-triage", "openagi-advisor",
    "openagi-committee", "openagi-relay", "openagi-operations", "openagi-recovery", "openagi-help", "openagi-plugin"];
  const visibleOnDashboard = runtime.skills.list().map(skill => skill.name);
  const availableToAgent = await runtime.tools.invoke("list_skills", {});
  assert.equal(availableToAgent.ok, true);
  for (const name of names) {
    assert.ok(visibleOnDashboard.includes(name), name);
    assert.ok(availableToAgent.result.items.some(skill => skill.name === name), name);
    assert.equal(runtime.tools.has("skill_" + name.replaceAll("-", "_")), false, name);
    const run = await runtime.tools.invoke("run_skill", { name, input: "fixture request" });
    assert.equal(run.ok, true, run.error);
    assert.equal(run.result.skill, name);
    assert.match(run.result.output, /Owner request: fixture request/);
  }
  assert.ok(runtime.tools.has("skill_session_cleanup"), "existing direct skill tools remain registered");
});
