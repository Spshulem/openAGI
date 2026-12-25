import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPaseoSessionSettings, enforceCreatedPaseoSessionSettings, readPaseoSessionSettings, summarizePaseoSettings, upgradePaseoSessionToFullAccess } from "../src/fleet/paseo-settings.js";
import { createRichPaseoClientFactory, loadDefaultPaseoClientFactory } from "../src/fleet/sources/paseo.js";
import { isHardRedLineAction } from "../src/fleet/preferences.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { extractActionTargetBinding, intentCovers, intentFamilies, isSupervisorActionableDirective, matchesActionTargetBinding, ownerPrincipal } from "../src/owner-authority.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ToolRegistry } from "../src/tool-registry.js";

const CONFIG = { paseo: { enabled: true, url: "ws://127.0.0.1:6767/ws" } };

function makeFactory({ status = "idle", pendingPermissions = [], mutate = true, wrongId = false, mutationApi = true, currentThinkingOptions = [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }], targetThinkingOptions = [{ id: "low", label: "Low" }] } = {}) {
  const state = {
    id: "agent-1",
    provider: "codex",
    cwd: "/workspace/project",
    model: "gpt-6-sol",
    thinkingOptionId: "medium",
    effectiveThinkingOptionId: "medium",
    status,
    activeTurn: status === "running" ? { turnId: "turn-1", startedAt: "2026-11-21T01:00:00Z" } : null,
    pendingPermissions,
    updatedAt: "2026-11-21T01:00:00Z",
    features: [{ type: "select", id: "permission_mode", label: "Permission mode", value: "ask", options: [
      { id: "ask", label: "Ask before tools" },
      { id: "full", label: "Full access" }
    ] }]
  };
  const calls = [];
  const ref = {
    current: () => state,
    refresh: async () => ({ agent: wrongId ? { ...state, id: "agent-other" } : state }),
    applyConfig: undefined
  };
  const api = {
    hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [] }) },
    providers: {
      snapshot: async () => ({ entries: [{ provider: "codex", status: "ready", models: [{
        id: "gpt-6-sol", label: "GPT-6 Sol", thinkingOptions: currentThinkingOptions
      }, { id: "gpt-6-luna", label: "GPT-6 Luna", thinkingOptions: targetThinkingOptions }] }] })
    },
    agents: {
      ref: () => ref,
      ...(mutationApi ? { applyConfig: async (_agentId, patch) => {
        calls.push(["applyConfig", patch]);
        if (!mutate) return;
        if (patch.modelId) state.model = patch.modelId;
        if (patch.thinkingOptionId) state.effectiveThinkingOptionId = state.thinkingOptionId = patch.thinkingOptionId;
        const permission = patch.featureValues?.permission_mode;
        if (permission) state.features[0].value = permission;
        state.updatedAt = "2026-11-21T01:01:00Z";
      } } : {})
    },
    connect: async () => {},
    close: async () => {}
  };
  return { factory: () => api, calls, state };
}

async function readSettings(fake) {
  return readPaseoSessionSettings(CONFIG, { serverId: "host-1", agentId: "agent-1", factory: fake.factory });
}

test("Paseo settings read exposes authoritative values and supported provider choices", async () => {
  const fake = makeFactory();
  const result = await readSettings(fake);
  assert.equal(result.ok, true);
  assert.equal(result.settings.current.model, "gpt-6-sol");
  assert.equal(result.settings.current.reasoningEffort, "medium");
  assert.equal(result.settings.current.permissions, "ask");
  assert.deepEqual(result.settings.supported.model.map((item) => item.id), ["gpt-6-sol", "gpt-6-luna"]);
  assert.deepEqual(result.settings.supported.reasoningEffort.map((item) => item.id), ["low", "medium", "high"]);
  assert.equal(result.settings.status, "ready");
});

test("settings require an explicit owner confirmation", async () => {
  const fake = makeFactory();
  const result = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1", body: { model: "gpt-6-luna" }, factory: fake.factory
  });
  assert.equal(result.status, "unauthorized");
  assert.deepEqual(fake.calls, []);
});

test("unsupported choices are rejected from the fresh host catalog", async () => {
  const fake = makeFactory();
  const result = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1", body: { confirmed: true, model: "gpt-9" }, factory: fake.factory
  });
  assert.equal(result.status, "unsupported");
  assert.deepEqual(fake.calls, []);
});

test("busy and pending sessions refuse settings without touching permission cards", async () => {
  const busy = makeFactory({ status: "running" });
  const busyResult = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1", body: { confirmed: true, model: "gpt-6-luna" }, factory: busy.factory
  });
  assert.equal(busyResult.status, "busy");
  assert.deepEqual(busy.calls, []);

  const pending = makeFactory({ pendingPermissions: [{ id: "perm-1", kind: "tool" }] });
  const pendingResult = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1", body: { confirmed: true, permissions: "full" }, factory: pending.factory
  });
  assert.equal(pendingResult.status, "pending");
  assert.match(pendingResult.detail, /cannot clear or approve/i);
  assert.deepEqual(pending.calls, []);
});

test("wrong and stale targets are rejected before mutation", async () => {
  const wrong = makeFactory({ wrongId: true });
  const wrongResult = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1", body: { confirmed: true, model: "gpt-6-luna" }, factory: wrong.factory
  });
  assert.equal(wrongResult.status, "wrong-target");
  assert.deepEqual(wrong.calls, []);

  const stale = makeFactory();
  const read = await readSettings(stale);
  stale.state.updatedAt = "2026-11-21T01:02:00Z";
  const staleResult = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1",
    body: { confirmed: true, targetFingerprint: read.settings.targetFingerprint, model: "gpt-6-luna" },
    factory: stale.factory
  });
  assert.equal(staleResult.status, "stale-target");
  assert.deepEqual(stale.calls, []);
});

test("a supported owner change is read back on the exact session", async () => {
  const fake = makeFactory();
  const read = await readSettings(fake);
  const result = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1",
    body: { confirmed: true, targetFingerprint: read.settings.targetFingerprint, model: "gpt-6-luna", reasoningEffort: "low", permissions: "full" },
    factory: fake.factory
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, "applied");
  assert.equal(result.settings.current.model, "gpt-6-luna");
  assert.equal(result.settings.current.reasoningEffort, "low");
  assert.equal(result.settings.current.permissions, "full");
  assert.equal(fake.calls.length, 1);
});

test("combined model and reasoning changes validate effort against the requested model", async () => {
  const fake = makeFactory({
    currentThinkingOptions: [{ id: "high", label: "High" }],
    targetThinkingOptions: [{ id: "low", label: "Low" }]
  });
  const read = await readSettings(fake);
  const result = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1",
    body: { confirmed: true, targetFingerprint: read.settings.targetFingerprint, model: "gpt-6-luna", reasoningEffort: "low" }, factory: fake.factory
  });
  assert.equal(result.ok, true);
  assert.equal(result.settings.current.model, "gpt-6-luna");
  assert.equal(result.settings.current.reasoningEffort, "low");
});

test("readback mismatch never reports optimistic success", async () => {
  const fake = makeFactory({ mutate: false });
  const read = await readSettings(fake);
  const result = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1",
    body: { confirmed: true, targetFingerprint: read.settings.targetFingerprint, model: "gpt-6-luna" },
    factory: fake.factory
  });
  assert.equal(result.status, "unconfirmed");
});

test("a host without a safe mutation API reports unavailable instead of using a prompt or reload", async () => {
  const fake = makeFactory({ mutationApi: false });
  const read = await readSettings(fake);
  const result = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1",
    body: { confirmed: true, targetFingerprint: read.settings.targetFingerprint, model: "gpt-6-luna" },
    factory: fake.factory
  });
  assert.equal(result.status, "failed");
  assert.match(result.detail, /safe per-session settings mutation API/i);
  assert.deepEqual(fake.calls, []);
});

test("new Paseo provider controls use exact option readback for permissions", async () => {
  const state = {
    id: "agent-1", provider: "codex", cwd: "/workspace/project", model: "gpt-6-sol",
    thinkingOptionId: "medium", effectiveThinkingOptionId: "medium", status: "idle",
    pendingPermissions: [], updatedAt: "2026-11-21T01:00:00Z",
    options: { approval_mode: "ask" },
    controls: [{ type: "select", key: "approval_mode", label: "Permission mode", choices: [
      { value: "ask", label: "Ask before tools" }, { value: "full", label: "Full access" }
    ] }]
  };
  const calls = [];
  const ref = {
    current: () => state,
    refresh: async () => ({ agent: state }),
    setOptions: async (patch) => { calls.push(patch); Object.assign(state.options, patch); }
  };
  const factory = () => ({
    hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [] }) },
    providers: { snapshot: async () => ({ entries: [] }) },
    agents: { ref: () => ref }, connect: async () => {}, close: async () => {}
  });
  const read = await readPaseoSessionSettings(CONFIG, { serverId: "host-1", agentId: "agent-1", factory });
  assert.equal(read.settings.current.permissions, "ask");
  assert.equal(read.settings.unavailable.model, "This Paseo host does not expose a safe per-session model mutation API.");
  const result = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1",
    body: { confirmed: true, targetFingerprint: read.settings.targetFingerprint, permissions: "full" }, factory
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ approval_mode: "full" }]);
  assert.equal(result.settings.current.permissions, "full");
});

test("a host exposing setOptions still dispatches model changes to its dedicated mutator", async () => {
  const state = {
    id: "agent-1", provider: "codex", cwd: "/workspace/project", model: "gpt-6-sol",
    thinkingOptionId: "medium", effectiveThinkingOptionId: "medium", status: "idle",
    pendingPermissions: [], updatedAt: "2026-11-21T01:00:00Z",
    options: { approval_mode: "ask" },
    controls: [{ type: "select", key: "approval_mode", label: "Permission mode", choices: [
      { value: "ask", label: "Ask before tools" }, { value: "full", label: "Full access" }
    ] }]
  };
  const calls = [];
  const ref = {
    current: () => state,
    refresh: async () => ({ agent: state }),
    setOptions: async (patch) => { calls.push(["setOptions", patch]); Object.assign(state.options, patch); },
    setModel: async (model) => { calls.push(["setModel", model]); state.model = model; }
  };
  const factory = () => ({
    hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [] }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "codex", status: "ready", models: [
      { id: "gpt-6-sol", label: "GPT-6 Sol" }, { id: "gpt-6-luna", label: "GPT-6 Luna" }
    ] }] }) },
    agents: { ref: () => ref }, connect: async () => {}, close: async () => {}
  });
  const read = await readPaseoSessionSettings(CONFIG, { serverId: "host-1", agentId: "agent-1", factory });
  const result = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1",
    body: { confirmed: true, targetFingerprint: read.settings.targetFingerprint, model: "gpt-6-luna", permissions: "full" }, factory
  });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(calls, [["setModel", "gpt-6-luna"], ["setOptions", { approval_mode: "full" }]]);
});

test("fleet route exposes GET and owner-confirmed POST settings without approval routes", async () => {
  const calls = [];
  const supervisor = {
    paseoSessionSettings: async () => ({ ok: true, settings: { current: { model: "x" } } }),
    updatePaseoSessionSettings: async (_key, body) => { calls.push(body); return { ok: true, settings: { current: { model: body.model } }, detail: "next turn" }; },
    getState: () => ({})
  };
  const route = createFleetRoute({ supervisor });
  const read = await route("GET", "/fleet/api/threads/paseo%3Ahost-1.agent-1/settings", new URL("http://localhost"), async () => ({}));
  assert.equal(read.status, 200);
  const denied = await route("POST", "/fleet/api/threads/paseo%3Ahost-1.agent-1/settings", new URL("http://localhost"), async () => ({ model: "x" }));
  assert.equal(denied.status, 403);
  const applied = await route("POST", "/fleet/api/threads/paseo%3Ahost-1.agent-1/settings", new URL("http://localhost"), async () => ({ confirmed: true, model: "x" }));
  assert.equal(applied.status, 200);
  assert.equal(calls.length, 1);
});

test("remote settings adapter preserves the local ok/settings contract", async () => {
  const runtime = {
    nodeCapabilities: {
      dispatch: async (_nodeId, _capability, _operation, request) => ({
        state: { questions: [], actions: [], snapshot: null },
        response: { status: 200, body: request.method === "GET"
          ? { settings: { current: { model: "gpt-6-sol" } } }
          : { settings: { current: { model: "gpt-6-luna" } }, detail: "next turn" } }
      })
    },
    events: { emit: () => {} }
  };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-1" });
  const read = await remote.paseoSessionSettings("paseo:host-1.agent-1");
  assert.equal(read.ok, true);
  assert.equal(read.settings.current.model, "gpt-6-sol");
  const saved = await remote.updatePaseoSessionSettings("paseo:host-1.agent-1", { confirmed: true, model: "gpt-6-luna" });
  assert.equal(saved.ok, true);
  assert.equal(saved.settings.current.model, "gpt-6-luna");
  assert.equal(saved.detail, "next turn");
});

test("summarizePaseoSettings marks provider controls unavailable instead of inventing choices", () => {
  const settings = summarizePaseoSettings({ id: "a", provider: "unknown", model: null, status: "idle", pendingPermissions: [], updatedAt: "x" }, { serverId: "h" });
  assert.equal(settings.status, "ready");
  assert.match(settings.unavailable.model, /did not expose/i);
  assert.match(settings.unavailable.permissions, /did not expose/i);
  assert.match(settings.unavailable.serviceTier, /did not expose/i);
});

test("Paseo speed tier (service_tier) reads and updates via setOptions with readback", async () => {
  const state = {
    id: "agent-1", provider: "codex", cwd: "/workspace/project", model: "gpt-6.2-astra",
    thinkingOptionId: "xhigh", effectiveThinkingOptionId: "xhigh", status: "error",
    pendingPermissions: [], updatedAt: "2026-12-06T19:33:06Z",
    options: { service_tier: "ultrafast" },
    controls: [{ type: "select", key: "service_tier", label: "Speed", defaultValue: "default", choices: [
      { value: "default", label: "Normal" },
      { value: "priority", label: "Fast" },
      { value: "ultrafast", label: "Ultrafast" }
    ] }]
  };
  const calls = [];
  const ref = {
    current: () => state,
    refresh: async () => ({ agent: state }),
    setOptions: async (patch) => { calls.push(patch); Object.assign(state.options, patch); state.updatedAt = "2026-12-06T19:35:00Z"; }
  };
  const factory = () => ({
    hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [] }) },
    providers: { snapshot: async () => ({ entries: [] }) },
    agents: { ref: () => ref }, connect: async () => {}, close: async () => {}
  });
  const read = await readPaseoSessionSettings(CONFIG, { serverId: "host-1", agentId: "agent-1", factory });
  assert.equal(read.ok, true);
  assert.equal(read.settings.current.serviceTier, "ultrafast");
  assert.deepEqual(read.settings.supported.serviceTier.map((item) => item.id), ["default", "priority", "ultrafast"]);
  const result = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1", agentId: "agent-1",
    body: { confirmed: true, targetFingerprint: read.settings.targetFingerprint, serviceTier: "priority" },
    factory
  });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(calls, [{ service_tier: "priority" }]);
  assert.equal(result.settings.current.serviceTier, "priority");
});

test("Supervisor tools fleet_session_settings and fleet_update_session_settings inspect and switch serviceTier/model in-place with safety guards", async (t) => {
  const state = {
    id: "agent-1", provider: "codex", cwd: "/workspace/project", model: "gpt-6.2-sol",
    thinkingOptionId: "xhigh", effectiveThinkingOptionId: "xhigh", status: "error",
    pendingPermissions: [], updatedAt: "2026-12-06T22:13:00Z",
    options: { service_tier: "ultrafast" },
    controls: [
      {
        type: "select", key: "service_tier", label: "Speed", defaultValue: "default",
        choices: [
          { value: "default", label: "Normal" },
          { value: "priority", label: "Fast" },
          { value: "ultrafast", label: "Ultrafast" }
        ]
      },
      {
        type: "select", key: "permission_mode", label: "Permissions", defaultValue: "ask",
        choices: [
          { value: "ask", label: "Ask" },
          { value: "full-access", label: "Full access" }
        ]
      }
    ]
  };
  const mutations = [];
  const ref = {
    current: () => state,
    refresh: async () => ({ agent: state }),
    setModel: async (model) => { mutations.push(["model", model]); state.model = model; state.updatedAt = "2026-12-06T22:14:00Z"; },
    setThinkingOption: async (effort) => { mutations.push(["reasoningEffort", effort]); state.thinkingOptionId = state.effectiveThinkingOptionId = effort; state.updatedAt = "2026-12-06T22:14:30Z"; },
    setOptions: async (patch) => { mutations.push(["options", patch]); Object.assign(state.options, patch); state.updatedAt = "2026-12-06T22:15:00Z"; }
  };
  const factory = () => ({
    hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [] }) },
    providers: {
      snapshot: async () => ({
        entries: [{
          provider: "codex",
          models: [
            { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", thinkingOptions: [{ id: "high", label: "High" }, { id: "xhigh", label: "Extra high" }] },
            { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", thinkingOptions: [{ id: "high", label: "High" }, { id: "xhigh", label: "Extra high" }] },
            { id: "gpt-no-think", label: "GPT No Think", thinkingOptions: [] }
          ]
        }]
      })
    },
    agents: { ref: () => ref }, connect: async () => {}, close: async () => {}
  });
  const key = "paseo:host-1.agent-1";
  const supervisor = {
    getState: () => ({ snapshot: { threads: [{ key, title: "Customer support & call investigations" }] } }),
    paseoSessionSettings: (k) => readPaseoSessionSettings(CONFIG, { serverId: k.split(":")[1].split(".")[0], agentId: k.split(".")[1], factory }),
    updatePaseoSessionSettings: (k, body) => applyPaseoSessionSettings(CONFIG, { serverId: k.split(":")[1].split(".")[0], agentId: k.split(".")[1], body, factory })
  };
  const pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-settings-tools-"));
  t.after(() => fs.rmSync(pendingDir, { recursive: true, force: true }));
  const pendingActions = new PendingActionStore({ dir: pendingDir });
  const registry = new ToolRegistry();
  registry.pendingActions = pendingActions;
  registerFleetTools(registry, supervisor);

  const readTool = registry.get("fleet_session_settings");
  const updateTool = registry.get("fleet_update_session_settings");
  assert.ok(readTool, "fleet_session_settings must be registered");
  assert.ok(updateTool, "fleet_update_session_settings must be registered");

  const inspected = await readTool.handler({ key });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.settings.current.serviceTier, "ultrafast");
  assert.equal(inspected.settings.current.model, "gpt-6.2-sol");

  // Label normalization ("Fast" -> "priority") + model switch + targetFingerprint pinning.
  const prepared = await updateTool.prepareApprovalArgs({ key, serviceTier: "Fast", model: "gpt-6.2-astra" });
  assert.equal(prepared.serviceTier, "priority");
  assert.equal(prepared.model, "gpt-6.2-astra");
  assert.equal(prepared.targetFingerprint, inspected.settings.targetFingerprint);
  assert.equal(updateTool.ownerConfirm(prepared), false, "non-permission updates should not force manual code confirmation");
  assert.equal(isHardRedLineAction("fleet_update_session_settings", prepared), false);

  const updated = await updateTool.handler(prepared, { __confirmed: true });
  assert.equal(updated.ok, true);
  assert.equal(updated.settings.current.serviceTier, "priority");
  assert.equal(updated.settings.current.model, "gpt-6.2-astra");
  assert.equal(mutations.length, 2);

  // Permission updates remain guarded by explicit ownerConfirm, hard red-line check, and target-binding op.
  const permPrepared = await updateTool.prepareApprovalArgs({ key, permissions: "full-access" });
  assert.ok(updateTool.ownerConfirm(permPrepared), "permissions change must require explicit confirmation");
  assert.equal(isHardRedLineAction("fleet_update_session_settings", permPrepared), true);
  const nonPermBinding = extractActionTargetBinding("fleet_update_session_settings", prepared);
  assert.equal(matchesActionTargetBinding(nonPermBinding, "fleet_update_session_settings", permPrepared), false, "non-permission approval cannot be widened to change permissions");

  // Combined model + reasoningEffort normalizes label against target model's thinkingOptions and rejects unsupported effort early.
  state.model = "gpt-6.2-sol";
  const comboPrepared = await updateTool.prepareApprovalArgs({ key, model: "gpt-6.2-astra", reasoningEffort: "Extra high" });
  assert.equal(comboPrepared.model, "gpt-6.2-astra");
  assert.equal(comboPrepared.reasoningEffort, "xhigh");
  await assert.rejects(
    () => updateTool.prepareApprovalArgs({ key, model: "gpt-6.2-astra", reasoningEffort: "ludicrous" }),
    /reasoningEffort.*not supported/i
  );
  await assert.rejects(
    () => updateTool.prepareApprovalArgs({ key, model: "gpt-no-think", reasoningEffort: "high" }),
    /does not expose reasoning-effort choices/i
  );

  // Direct __confirmed: true invocation trims/validates args cleanly even when prepareApprovalArgs is bypassed.
  const directRes = await updateTool.handler({ key: `  ${key}  `, serviceTier: "Normal" }, { __confirmed: true });
  assert.equal(directRes.ok, true);
  assert.equal(directRes.key, key);
  assert.equal(directRes.settings.current.serviceTier, "default");

  // End-to-end ToolRegistry.invoke: clean owner turn executes non-permission updates, tainted turn requires matching intent, permissions always asks confirmation.
  const owner = ownerPrincipal("owner");
  const cleanInvoke = await registry.invoke(
    "fleet_update_session_settings",
    { key, serviceTier: "Fast" },
    { __owner: owner, __turn: { intent: "switch that tab from ultrafast to fast", untrusted: false }, confirmation: {} }
  );
  assert.equal(cleanInvoke.ok, true, cleanInvoke.error);
  assert.equal(cleanInvoke.result.ok, true);
  assert.equal(cleanInvoke.result.settings.current.serviceTier, "priority");

  const taintedBlocked = await registry.invoke(
    "fleet_update_session_settings",
    { key, serviceTier: "Normal" },
    { __owner: owner, __turn: { intent: "Can you move fast on summarizing the fleet?", untrusted: true }, confirmation: {} }
  );
  assert.match(String(taintedBlocked.result?.status ?? ""), /^awaiting_(?:owner_)?confirmation$/, "unrelated tainted turn must not auto-approve session settings");

  const permBlocked = await registry.invoke(
    "fleet_update_session_settings",
    { key, permissions: "full-access" },
    { __owner: owner, __turn: { intent: "switch that tab to full access", untrusted: false }, confirmation: {} }
  );
  assert.match(String(permBlocked.result?.status ?? ""), /^awaiting_(?:owner_)?confirmation$/, "permissions changes always require explicit owner confirmation");

  // Unsupported choice rejected early with supported choices listed.
  await assert.rejects(
    () => updateTool.prepareApprovalArgs({ key, serviceTier: "turbo-max" }),
    /not supported.*priority \(Fast\)/i
  );

  // The subscription profile can report an effort and permissions while
  // exposing no selectable efforts. Echoing that form must only set speed.
  state.model = "gpt-no-think";
  state.options.permission_mode = "ask";
  const echoed = { key, serviceTier: "ultrafast", model: state.model, reasoningEffort: "xhigh", permissions: "ask" };
  const speedOnly = await updateTool.prepareApprovalArgs(echoed);
  assert.equal(speedOnly.permissions, undefined);
  assert.equal(speedOnly.reasoningEffort, undefined);
  assert.equal(speedOnly.model, undefined);
  const beforeSpeed = mutations.length;
  assert.equal((await updateTool.handler(speedOnly, { __confirmed: true })).ok, true);
  assert.deepEqual(mutations.slice(beforeSpeed), [["options", { service_tier: "ultrafast" }]]);
  const repeated = await updateTool.handler(await updateTool.prepareApprovalArgs(echoed), { __confirmed: true });
  assert.equal(repeated.status, "unchanged");
  assert.equal(mutations.length, beforeSpeed + 1);
  await assert.rejects(() => updateTool.prepareApprovalArgs({ ...echoed, reasoningEffort: "high", serviceTier: "priority" }), /reasoningEffort/);

  // Busy session rejected early before touching Paseo.
  state.status = "running";
  state.activeTurn = { turnId: "t1", startedAt: "2026-12-06T22:16:00Z" };
  await assert.rejects(
    () => updateTool.prepareApprovalArgs({ key, serviceTier: "default" }),
    /active turn running/i
  );

  // Owner intent coverage matches natural speed-tier and model remediation phrases without widening unrelated or quoted text.
  assert.equal(intentCovers("switch that tab from ultrafast to fast", "fleet_update_session_settings"), true);
  assert.equal(intentCovers("move it back to astra instead of sol", "fleet_update_session_settings"), true);
  assert.equal(intentCovers("unblock that tab", "fleet_update_session_settings"), true);
  assert.equal(intentCovers("unblock that tab", "fleet_preferences"), false);
  assert.equal(intentCovers("switch that tab's speed tier to fast", "set_provider"), false);
  assert.equal(intentCovers("Mute check-ins", "fleet_update_session_settings"), false);
  assert.equal(intentCovers("Think harder about this PR", "fleet_update_session_settings"), false);
  assert.deepEqual(intentFamilies("Can you move fast on summarizing the fleet?"), []);
  assert.equal(isSupervisorActionableDirective("What does this error mean?\n```\nmove fast\n```"), false);
});

test("remote settings adapter maps 409/422/502/503/404 cleanly without throwing HTTP 500 through hub routes or tools", async () => {
  const cases = [
    { http: 409, code: "busy", error: "The session has an active turn.", settings: { status: "busy" }, expectedStatus: "busy" },
    { http: 422, code: "unsupported", error: "serviceTier is not supported.", settings: { status: "ready" }, expectedStatus: "unsupported" },
    { http: 502, code: "unconfirmed", error: "Paseo did not confirm.", settings: { status: "ready" }, expectedStatus: "unconfirmed" },
    { http: 503, code: "unavailable", error: "Paseo is not configured.", settings: null, expectedStatus: "unavailable", expectedHubHttp: 503 },
    { http: 500, code: null, error: "Remote internal error.", settings: null, expectedStatus: "failed", expectedHubHttp: 502 },
    { http: 404, code: null, error: "Unknown fleet route.", settings: null, expectedStatus: "unavailable", expectedHubHttp: 503 }
  ];
  for (const tc of cases) {
    const runtime = {
      nodeCapabilities: {
        dispatch: async () => ({
          state: { questions: [], actions: [], snapshot: null },
          response: { status: tc.http, body: { error: tc.error, ...(tc.code ? { code: tc.code } : {}), ...(tc.settings ? { settings: tc.settings } : {}) } }
        })
      },
      events: { emit: () => {} }
    };
    const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-1" });
    const res = await remote.updatePaseoSessionSettings("paseo:host-1.agent-1", { confirmed: true, serviceTier: "priority" });
    assert.equal(res.ok, false);
    assert.equal(res.status, tc.expectedStatus);
    assert.deepEqual(res.settings, tc.settings);
    if (tc.http === 404) assert.match(res.detail, /update OpenAGI/i);
    // Hub HTTP route forwards domain status code cleanly (never HTTP 500).
    const route = createFleetRoute({ supervisor: remote });
    const routed = await route("POST", "/fleet/api/threads/paseo%3Ahost-1.agent-1/settings", new URL("http://localhost"), async () => ({ confirmed: true, serviceTier: "priority" }));
    assert.notEqual(routed.status, 500, `remote ${tc.http} must never turn into hub HTTP 500`);
    assert.equal(routed.status, tc.expectedHubHttp ?? tc.http);
    assert.equal(routed.body.code, tc.expectedStatus);
  }

  // Older remote node GET 409 without `code` maps to wrong-target (HTTP 409 on hub).
  const read409Remote = new RemoteFleetSupervisor({
    runtime: {
      nodeCapabilities: {
        dispatch: async () => ({
          state: { questions: [], actions: [], snapshot: null },
          response: { status: 409, body: { error: "Different session." } }
        })
      },
      events: { emit: () => {} }
    },
    nodeId: "fleet-1"
  });
  const read409 = await read409Remote.paseoSessionSettings("paseo:host-1.agent-1");
  assert.equal(read409.ok, false);
  assert.equal(read409.status, "wrong-target");
  const read409Route = await createFleetRoute({ supervisor: read409Remote })(
    "GET", "/fleet/api/threads/paseo%3Ahost-1.agent-1/settings", new URL("http://localhost"), async () => ({})
  );
  assert.equal(read409Route.status, 409);

  // Post-ack mutation timeout (uncertain: true) maps to unconfirmed (HTTP 502 on hub), not unavailable.
  const uncertainRemote = new RemoteFleetSupervisor({
    runtime: {
      nodeCapabilities: {
        dispatch: async () => {
          throw Object.assign(new Error("Capability timed out after node ack"), { nodeAcknowledged: true });
        }
      },
      events: { emit: () => {} }
    },
    nodeId: "fleet-1"
  });
  const uncertainRes = await uncertainRemote.updatePaseoSessionSettings("paseo:host-1.agent-1", { confirmed: true, serviceTier: "priority" });
  assert.equal(uncertainRes.ok, false);
  assert.equal(uncertainRes.status, "unconfirmed");
  const uncertainRoute = await createFleetRoute({ supervisor: uncertainRemote })(
    "POST", "/fleet/api/threads/paseo%3Ahost-1.agent-1/settings", new URL("http://localhost"), async () => ({ confirmed: true, serviceTier: "priority" })
  );
  assert.equal(uncertainRoute.status, 502);
  assert.equal(uncertainRoute.body.code, "unconfirmed");
});

test("createRichPaseoClientFactory exposes DaemonClient mutators on local and remote hosts with agentConfigApply gating", async () => {
  const { createPaseoApi } = await import("@getpaseo/client");
  const makeAgentState = (id = "agent-1") => ({
    id,
    provider: "codex",
    cwd: "/workspace/project",
    model: "gpt-6.2-sol",
    thinkingOptionId: "xhigh",
    effectiveThinkingOptionId: "xhigh",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    updatedAt: "2026-12-06T23:50:00Z",
    options: { service_tier: "priority", approval_mode: "ask" },
    controls: [
      {
        type: "select",
        key: "service_tier",
        label: "Speed",
        defaultValue: "default",
        choices: [
          { value: "default", label: "Normal" },
          { value: "priority", label: "Fast" },
          { value: "ultrafast", label: "Ultrafast" }
        ]
      },
      {
        type: "select",
        key: "approval_mode",
        label: "Permission mode",
        choices: [
          { value: "ask", label: "Ask" },
          { value: "full", label: "Full access" }
        ]
      }
    ]
  });

  function makeFakeDaemon(serverId, { agentConfigApply = true, state = makeAgentState() } = {}) {
    let connected = false;
    const calls = [];
    const client = {
      calls,
      state,
      closed: false,
      connect: async () => { connected = true; },
      close: async () => { client.closed = true; },
      ensureConnected: () => {},
      getConnectionState: () => ({ status: connected ? "connected" : "disconnected" }),
      getLastServerInfoMessage: () => (connected ? { serverId, features: { agentConfigApply } } : null),
      listHosts: async () => ({
        self: { serverId: "host-local" },
        hosts: [{ serverId: "host-remote", enabled: true, status: "online" }]
      }),
      fetchAgent: async ({ agentId }) => ({ agent: agentId === state.id ? state : null }),
      getProvidersSnapshot: async () => ({
        entries: [{
          provider: "codex",
          status: "ready",
          models: [
            { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", thinkingOptions: [{ id: "high", label: "High" }, { id: "xhigh", label: "Extra high" }] },
            { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", thinkingOptions: [{ id: "high", label: "High" }, { id: "xhigh", label: "Extra high" }] }
          ]
        }]
      }),
      applyAgentConfig: async (agentId, config) => {
        calls.push(["applyAgentConfig", agentId, config]);
        if (config.modelId) state.model = config.modelId;
        if (config.thinkingOptionId) state.effectiveThinkingOptionId = state.thinkingOptionId = config.thinkingOptionId;
        if (config.options) Object.assign(state.options, config.options);
        state.updatedAt = "2026-12-06T23:55:00Z";
        return null;
      },
      setAgentModel: async (agentId, modelId) => {
        calls.push(["setAgentModel", agentId, modelId]);
        state.model = modelId;
        state.updatedAt = "2026-12-06T23:55:00Z";
      },
      setAgentThinkingOption: async (agentId, thinkingOptionId) => {
        calls.push(["setAgentThinkingOption", agentId, thinkingOptionId]);
        state.effectiveThinkingOptionId = state.thinkingOptionId = thinkingOptionId;
        return null;
      },
      setAgentMode: async (agentId, modeId) => {
        calls.push(["setAgentMode", agentId, modeId]);
        state.modeId = modeId;
        return null;
      },
      setAgentFeature: async (agentId, featureId, value) => {
        calls.push(["setAgentFeature", agentId, featureId, value]);
        state.options[featureId] = value;
      },
      setAgentOptions: async (agentId, patch) => {
        calls.push(["setAgentOptions", agentId, patch]);
        Object.assign(state.options, patch);
        return null;
      },
      uploadFile: async (input) => {
        calls.push(["uploadFile", input.fileName, Buffer.from(input.bytes).length]);
        return { file: { id: `up-${serverId}`, path: `/home/dev/.paseo/uploads/${input.fileName}`, size: Buffer.from(input.bytes).length } };
      },
      deleteFileEntry: async (input) => {
        calls.push(["deleteFileEntry", input.cwd, input.path]);
        return { ok: true };
      }
    };
    return client;
  }

  // Case 1: Local host WITH `agentConfigApply: true` uses atomic `applyAgentConfig`
  // even though `createRichPaseoClient` returns before `connect()` populates `server_info`.
  const localDaemon = makeFakeDaemon("host-local", { agentConfigApply: true });
  const remoteDaemon = makeFakeDaemon("host-remote", { agentConfigApply: false });
  const createHostActionsStub = (origin, owner) => ({
    list: () => origin.listHosts(),
    async client(serverId) {
      const target = serverId === "host-remote" ? remoteDaemon : origin;
      await target.connect();
      const api = owner.api(target, { signal: owner.signal });
      const scope = owner.own(() => ({
        release: async () => {
          try { await api.dispose(); } finally { if (target !== origin) await target.close(); }
        }
      }));
      return { ...api, dispose: () => scope.release() };
    }
  });
  const factory = createRichPaseoClientFactory({
    DaemonClient: function FakeDaemonCtor() { return localDaemon; },
    createPaseoApi,
    createHostActions: createHostActionsStub
  });

  const localRead = await readPaseoSessionSettings(CONFIG, { serverId: "host-local", agentId: "agent-1", factory });
  assert.equal(localRead.ok, true);
  assert.equal(localRead.settings.unavailable.model, undefined);
  assert.equal(localRead.settings.unavailable.reasoningEffort, undefined);

  const localApply = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-local",
    agentId: "agent-1",
    body: { confirmed: true, targetFingerprint: localRead.settings.targetFingerprint, model: "gpt-6.2-astra" },
    factory
  });
  assert.equal(localApply.ok, true, localApply.detail);
  assert.equal(localApply.settings.current.model, "gpt-6.2-astra");
  assert.equal(localApply.settings.current.serviceTier, "priority");
  assert.equal(localApply.settings.current.reasoningEffort, "xhigh");
  assert.deepEqual(localDaemon.calls, [["applyAgentConfig", "agent-1", { modelId: "gpt-6.2-astra" }]]);

  // Case 2: Remote host WITHOUT `agentConfigApply` falls back to individual setters
  // (`setAgentModel`, `setAgentThinkingOption`, `ref.setOptions`) and closes cleanly on dispose.
  const remoteRead = await readPaseoSessionSettings(CONFIG, { serverId: "host-remote", agentId: "agent-1", factory });
  assert.equal(remoteRead.ok, true);
  assert.equal(remoteRead.settings.unavailable.model, undefined);
  assert.equal(remoteRead.settings.unavailable.reasoningEffort, undefined);

  const remoteApply = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-remote",
    agentId: "agent-1",
    body: {
      confirmed: true,
      targetFingerprint: remoteRead.settings.targetFingerprint,
      model: "gpt-6.2-astra",
      reasoningEffort: "high",
      serviceTier: "default"
    },
    factory
  });
  assert.equal(remoteApply.ok, true, remoteApply.detail);
  assert.equal(remoteApply.settings.current.model, "gpt-6.2-astra");
  assert.equal(remoteApply.settings.current.reasoningEffort, "high");
  assert.equal(remoteApply.settings.current.serviceTier, "default");
  assert.deepEqual(remoteDaemon.calls, [
    ["setAgentModel", "agent-1", "gpt-6.2-astra"],
    ["setAgentThinkingOption", "agent-1", "high"],
    ["setAgentOptions", "agent-1", { service_tier: "default" }]
  ]);
  assert.equal(remoteDaemon.closed, true, "remote routed daemon client must close on parent dispose");

  // Case 3: enforceCreatedPaseoSessionSettings sends `options` (not deprecated `featureValues`)
  // when `permissionControl.write === "options"` and `applyConfig` is available.
  const createdDaemon = makeFakeDaemon("host-local", { agentConfigApply: true });
  const createdFactory = createRichPaseoClientFactory({
    DaemonClient: function FakeDaemonCtor() { return createdDaemon; },
    createPaseoApi,
    createHostActions: createHostActionsStub
  });
  const createdClient = createdFactory({ url: "ws://127.0.0.1:6767/ws" });
  await createdClient.connect();
  try {
    const verification = await enforceCreatedPaseoSessionSettings(
      createdClient,
      createdClient.agents.ref("agent-1"),
      "agent-1",
      { thinkingOptionId: "high" },
      { permissionMode: "bypass" }
    );
    assert.equal(verification.verified, true);
    assert.deepEqual(createdDaemon.calls, [
      ["applyAgentConfig", "agent-1", { thinkingOptionId: "high", options: { approval_mode: "full" } }]
    ]);
  } finally {
    await createdClient.close();
  }

  // Case 4: uploadFile and deleteFileEntry forward cleanly on both local and remote routed host clients.
  const fileLocalDaemon = makeFakeDaemon("host-local");
  const fileRemoteDaemon = makeFakeDaemon("host-remote");
  const fileFactory = createRichPaseoClientFactory({
    DaemonClient: function FakeDaemonCtor() { return fileLocalDaemon; },
    createPaseoApi,
    createHostActions: (origin, owner) => ({
      list: () => origin.listHosts(),
      async client(serverId) {
        const target = serverId === "host-remote" ? fileRemoteDaemon : origin;
        await target.connect();
        const api = owner.api(target, { signal: owner.signal });
        const scope = owner.own(() => ({
          release: async () => {
            try { await api.dispose(); } finally { if (target !== origin) await target.close(); }
          }
        }));
        return { ...api, dispose: () => scope.release() };
      }
    })
  });
  const fileClient = fileFactory({ url: "ws://127.0.0.1:6767/ws" });
  await fileClient.connect();
  try {
    assert.equal(typeof fileClient.uploadFile, "function");
    assert.equal(typeof fileClient.deleteFileEntry, "function");
    const upLocal = await fileClient.uploadFile({ fileName: "local.env", mimeType: "text/plain", bytes: Buffer.from("A=1\n") });
    assert.equal(upLocal.file.path, "/home/dev/.paseo/uploads/local.env");
    await fileClient.deleteFileEntry({ cwd: "/home/dev/.paseo/uploads", path: "local.env" });
    assert.deepEqual(fileLocalDaemon.calls, [
      ["uploadFile", "local.env", 4],
      ["deleteFileEntry", "/home/dev/.paseo/uploads", "local.env"]
    ]);

    const remoteApi = await fileClient.hosts.client("host-remote");
    assert.equal(typeof remoteApi.uploadFile, "function");
    assert.equal(typeof remoteApi.deleteFileEntry, "function");
    const upRemote = await remoteApi.uploadFile({ fileName: "remote.env", mimeType: "text/plain", bytes: Buffer.from("B=22\n") });
    assert.equal(upRemote.file.path, "/home/dev/.paseo/uploads/remote.env");
    await remoteApi.deleteFileEntry({ cwd: "/home/dev/.paseo/uploads", path: "remote.env" });
    assert.deepEqual(fileRemoteDaemon.calls, [
      ["uploadFile", "remote.env", 5],
      ["deleteFileEntry", "/home/dev/.paseo/uploads", "remote.env"]
    ]);
  } finally {
    await fileClient.close();
  }
  assert.equal(fileRemoteDaemon.closed, true);
});

test("loadDefaultPaseoClientFactory wires real @getpaseo/client internal mutators without silent fallback", async () => {
  const factory = await loadDefaultPaseoClientFactory();
  const client = factory({ url: "ws://127.0.0.1:6767/ws", reconnect: { enabled: false } });
  try {
    const desc = Object.getOwnPropertyDescriptor(client.agents, "applyConfig");
    assert.equal(typeof desc?.get, "function", "applyConfig getter must be installed on real SDK client");
    assert.equal(client.agents.applyConfig, undefined, "applyConfig stays disabled before server_info confirms feature");
    assert.equal(typeof client.agents.setModel, "function");
    assert.equal(typeof client.agents.setThinkingOption, "function");
    assert.equal(typeof client.agents.setMode, "function");
    assert.equal(typeof client.agents.setFeature, "function");
    assert.equal(typeof client.agents.setOptions, "function");
    assert.equal(typeof client.uploadFile, "function");
    assert.equal(typeof client.deleteFileEntry, "function");
  } finally {
    await client.close();
  }
});


test("mode-backed Codex/Claude availableModes expose editable permissions and dispatch via setMode", async () => {
  const state = {
    id: "agent-codex-1",
    provider: "codex",
    cwd: "/workspace/project",
    model: "gpt-6.2-sol",
    thinkingOptionId: "high",
    effectiveThinkingOptionId: "high",
    status: "idle",
    currentModeId: "auto",
    availableModes: [
      { id: "auto", label: "Default Permissions", description: "Default approval flow." },
      { id: "auto-review", label: "Auto-review", description: "Auto-reviewer subagent." },
      { id: "full-access", label: "Full Access", description: "No additional prompts." }
    ],
    features: [{ type: "select", id: "service_tier", label: "Speed", value: "default", options: [{ id: "default", label: "Normal" }] }],
    controls: [{ type: "select", key: "service_tier", label: "Speed", choices: [{ value: "default", label: "Normal" }] }],
    pendingPermissions: [],
    updatedAt: "2026-12-07T15:00:00Z"
  };
  const calls = [];
  const ref = {
    current: () => state,
    refresh: async () => ({ agent: state }),
    setMode: async (modeId) => {
      calls.push(["setMode", modeId]);
      state.currentModeId = modeId;
      state.updatedAt = "2026-12-07T15:01:00Z";
    }
  };
  const factory = () => ({
    hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [] }) },
    providers: { snapshot: async () => ({ entries: [] }) },
    agents: { ref: () => ref },
    connect: async () => {},
    close: async () => {}
  });

  const read = await readPaseoSessionSettings(CONFIG, { serverId: "host-1", agentId: "agent-codex-1", factory });
  assert.equal(read.ok, true);
  assert.equal(read.settings.current.permissions, "auto");
  assert.deepEqual(read.settings.supported.permissions.map((o) => o.id), ["auto", "auto-review", "full-access"]);
  assert.equal(read.settings.unavailable.permissions, undefined);

  const applied = await applyPaseoSessionSettings(CONFIG, {
    serverId: "host-1",
    agentId: "agent-codex-1",
    body: { confirmed: true, targetFingerprint: read.settings.targetFingerprint, permissions: "full-access" },
    factory
  });
  assert.equal(applied.ok, true, applied.detail);
  assert.equal(applied.settings.current.permissions, "full-access");
  assert.deepEqual(calls, [["setMode", "full-access"]]);
});

test("upgradePaseoSessionToFullAccess upgrades a Codex agent mode from auto to full-access", async () => {
  const state = {
    id: "agent-codex-2",
    provider: "codex",
    cwd: "/workspace/project",
    status: "running",
    activeTurn: { turnId: "turn-1", startedAt: "2026-12-07T15:00:00Z" },
    currentModeId: "auto",
    availableModes: [
      { id: "auto", label: "Default Permissions" },
      { id: "full-access", label: "Full Access" }
    ],
    pendingPermissions: [],
    updatedAt: "2026-12-07T15:00:00Z"
  };
  const calls = [];
  const ref = {
    current: () => state,
    refresh: async () => ({ agent: state }),
    setMode: async (modeId) => {
      calls.push(modeId);
      state.currentModeId = modeId;
    }
  };
  const factory = () => ({
    hosts: { list: async () => ({ self: { serverId: "host-1" }, hosts: [] }) },
    agents: { ref: () => ref },
    connect: async () => {},
    close: async () => {}
  });

  const upgraded = await upgradePaseoSessionToFullAccess(CONFIG, { serverId: "host-1", agentId: "agent-codex-2", factory });
  assert.equal(upgraded.ok, true, upgraded.detail);
  assert.equal(upgraded.modeId, "full-access");
  assert.deepEqual(calls, ["full-access"]);
});

test("catalog fetch failure reports retryable error instead of claiming provider did not expose models", async () => {
  const fake = makeFactory();
  const failingFactory = () => {
    const api = fake.factory();
    api.providers = {
      snapshot: async () => { throw new Error("Paseo provider snapshot timed out."); }
    };
    return api;
  };
  const result = await readPaseoSessionSettings(CONFIG, { serverId: "host-1", agentId: "agent-1", factory: failingFactory });
  assert.equal(result.ok, true);
  assert.equal(result.settings.retryable, true);
  assert.match(result.settings.catalogError, /timed out/i);
  assert.match(result.settings.unavailable.model, /couldn't load selectable models/i);
  assert.doesNotMatch(result.settings.unavailable.model, /did not expose selectable models/i);
});
