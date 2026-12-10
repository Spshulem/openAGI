import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import WebSocket from "ws";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { renderAdvancedWizard, renderWizard, SETUP_FIELDS } from "../src/setup-wizard.js";
import { applyPreferencePatch, defaultPreferences, parseAutoSlicesEnv } from "../src/fleet/preferences.js";
import { FleetStore } from "../src/fleet/store.js";
import { VOICE_PROTOCOL } from "../src/voice/relay.js";

test("parseAutoSlicesEnv and defaultPreferences honor recommended env options while keeping Hard Red Lines safe", () => {
  const baseline = defaultPreferences({});
  assert.deepEqual(baseline.autoSlices, {
    in_scope_test_fix: "auto",
    pr_review_followup: "auto",
    lockfile_rebase: "auto"
  });
  assert.equal(baseline.cadence, "balanced");
  assert.equal(baseline.defaultPermittedNudges, "resume_owner");
  assert.equal(baseline.mergePolicy, "manual_confirm");

  assert.deepEqual(parseAutoSlicesEnv("all"), {
    in_scope_test_fix: "auto",
    pr_review_followup: "auto",
    lockfile_rebase: "auto"
  });
  assert.deepEqual(parseAutoSlicesEnv("none"), {
    in_scope_test_fix: "ask",
    pr_review_followup: "ask",
    lockfile_rebase: "ask"
  });
  assert.deepEqual(parseAutoSlicesEnv("in_scope_test_fix,lockfile_rebase"), {
    in_scope_test_fix: "auto",
    pr_review_followup: "ask",
    lockfile_rebase: "auto"
  });
  assert.equal(parseAutoSlicesEnv(""), null);
  assert.equal(parseAutoSlicesEnv("unknown_slice"), null);

  const recommended = defaultPreferences({
    OPENAGI_SUPERVISOR_AUTO_APPROVE: "true",
    OPENAGI_SUPERVISOR_AUTO_SLICES: "all",
    OPENAGI_SUPERVISOR_CADENCE: "quiet_until_ready",
    OPENAGI_SUPERVISOR_NUDGES: "resume_owner"
  });
  assert.equal(recommended.autoApprove, true);
  assert.deepEqual(recommended.autoSlices, {
    in_scope_test_fix: "auto",
    pr_review_followup: "auto",
    lockfile_rebase: "auto"
  });
  assert.equal(recommended.cadence, "quiet_until_ready");
  assert.equal(recommended.defaultPermittedNudges, "resume_owner");
  assert.equal(recommended.mergePolicy, "manual_confirm");
});

test("setup wizard exposes clear recommended defaults and presets for autonomy, auto-slices, cadence, nudges, and hub voice", () => {
  for (const field of [
    "OPENAGI_FLEET_MODE",
    "OPENAGI_SUPERVISOR_AUTO_APPROVE",
    "OPENAGI_SUPERVISOR_AUTO_SLICES",
    "OPENAGI_SUPERVISOR_CADENCE",
    "OPENAGI_SUPERVISOR_NUDGES",
    "OPENAGI_VOICE"
  ]) {
    assert.ok(SETUP_FIELDS.includes(field), `SETUP_FIELDS missing ${field}`);
  }

  const shortHtml = renderWizard({ existingEnv: {}, proposedToken: "t".repeat(32) });
  assert.match(shortHtml, /id="setupPreset"/);
  assert.match(shortHtml, /name="OPENAGI_SUPERVISOR_AUTO_SLICES"/);
  assert.match(shortHtml, /<option value="all" selected>/);
  assert.match(shortHtml, /<option value="quiet_until_ready" selected>/);
  assert.match(shortHtml, /<option value="resume_owner" selected>/);
  assert.match(shortHtml, /name="OPENAGI_VOICE"/);
  assert.match(shortHtml, /<option value="1" selected>/);

  const html = renderAdvancedWizard({ existingEnv: {}, proposedToken: "t".repeat(32) });
  assert.match(html, /id="presetRecommended"/);
  assert.match(html, /id="presetConservative"/);
  assert.match(html, /name="OPENAGI_SUPERVISOR_AUTO_SLICES"[^>]*value="in_scope_test_fix,pr_review_followup,lockfile_rebase"/);
  assert.match(html, /data-auto-slice="in_scope_test_fix"[^>]*checked/);
  assert.match(html, /data-auto-slice="pr_review_followup"[^>]*checked/);
  assert.match(html, /data-auto-slice="lockfile_rebase"[^>]*checked/);
  assert.match(html, /<option value="quiet_until_ready" selected>/);
  assert.match(html, /<option value="resume_owner" selected>/);
  assert.match(html, /name="OPENAGI_VOICE"/);
  assert.match(html, /<option value="1" selected>/);

  // Saved explicit off/ask settings are respected when revisiting /setup.
  const customHtml = renderAdvancedWizard({
    existingEnv: {
      OPENAGI_SUPERVISOR_AUTO_SLICES: "none",
      OPENAGI_SUPERVISOR_CADENCE: "balanced",
      OPENAGI_SUPERVISOR_NUDGES: "propose_only",
      OPENAGI_VOICE: "0"
    },
    proposedToken: "t".repeat(32)
  });
  assert.match(customHtml, /name="OPENAGI_SUPERVISOR_AUTO_SLICES"[^>]*value="none"/);
  assert.doesNotMatch(customHtml, /data-auto-slice="in_scope_test_fix"[^>]*checked/);
  assert.match(customHtml, /<option value="balanced" selected>/);
  assert.match(customHtml, /<option value="propose_only" selected>/);
  assert.match(customHtml, /<option value="0" selected>/);
});

test("/setup/save persists and applies autoSlices, cadence, nudges, and OPENAGI_VOICE live", async (t) => {
  const keys = [
    "OPENAGI_FLEET_MODE",
    "OPENAGI_SUPERVISOR_AUTO_APPROVE",
    "OPENAGI_SUPERVISOR_AUTO_SLICES",
    "OPENAGI_SUPERVISOR_CADENCE",
    "OPENAGI_SUPERVISOR_NUDGES",
    "OPENAGI_VOICE"
  ];
  const savedEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-setup-defaults-"));
  const runtime = createDurableRuntime({
    dataDir,
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false
  });
  const token = "s".repeat(43);
  const app = createHostedInterface(runtime, {
    dataDir,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    authToken: token,
    nodeControlEnabled: false
  });
  const { url } = await app.listen();
  t.after(async () => {
    await app.close();
    runtime.observations?.db?.close();
    runtime.vectorStore?.db?.close();
    runtime.sessionIndex?.db?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const res = await fetch(`${url}/setup/save`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      OPENAGI_FLEET_MODE: "auto",
      OPENAGI_SUPERVISOR_AUTO_APPROVE: "true",
      OPENAGI_SUPERVISOR_AUTO_SLICES: "in_scope_test_fix,pr_review_followup,lockfile_rebase",
      OPENAGI_SUPERVISOR_CADENCE: "quiet_until_ready",
      OPENAGI_SUPERVISOR_NUDGES: "resume_owner",
      OPENAGI_VOICE: "1"
    })
  });
  assert.equal(res.status, 200);

  const envText = fs.readFileSync(path.join(dataDir, ".env"), "utf8");
  assert.match(envText, /^OPENAGI_SUPERVISOR_AUTO_SLICES=in_scope_test_fix,pr_review_followup,lockfile_rebase$/m);
  assert.match(envText, /^OPENAGI_SUPERVISOR_CADENCE=quiet_until_ready$/m);
  assert.match(envText, /^OPENAGI_SUPERVISOR_NUDGES=resume_owner$/m);
  assert.match(envText, /^OPENAGI_VOICE=1$/m);

  const fleetStore = new FleetStore({ dir: path.join(dataDir, "fleet") });
  assert.equal(fleetStore.mode, "auto");
  const prefs = fleetStore.preferences();
  assert.equal(prefs.autoApprove, true);
  assert.deepEqual(prefs.autoSlices, {
    in_scope_test_fix: "auto",
    pr_review_followup: "auto",
    lockfile_rebase: "auto"
  });
  assert.equal(prefs.cadence, "quiet_until_ready");
  assert.equal(prefs.defaultPermittedNudges, "resume_owner");
  assert.equal(prefs.mergePolicy, "manual_confirm");
});

test("reopening /setup prefills from persisted FleetStore preferences and /setup/save disconnects active voice when turned off", async (t) => {
  const keys = [
    "OPENAGI_AUTH_TOKEN",
    "OPENAGI_PROVIDER",
    "OPENAGI_LOCAL_MODEL",
    "OPENAGI_FLEET_MODE",
    "OPENAGI_SUPERVISOR_AUTO_APPROVE",
    "OPENAGI_SUPERVISOR_AUTO_SLICES",
    "OPENAGI_SUPERVISOR_CADENCE",
    "OPENAGI_SUPERVISOR_NUDGES",
    "OPENAGI_VOICE"
  ];
  const savedEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-setup-prefill-"));
  const fleetStore = new FleetStore({ dir: path.join(dataDir, "fleet") });
  fleetStore.setMode("propose");
  fleetStore.savePreferences(applyPreferencePatch(fleetStore.preferences(), {
    autoApprove: false,
    autoSlices: { in_scope_test_fix: "auto", pr_review_followup: "ask", lockfile_rebase: "ask" },
    cadence: "detailed",
    defaultPermittedNudges: "none"
  }));

  const token = "r".repeat(43);
  process.env.OPENAGI_AUTH_TOKEN = token;
  process.env.OPENAGI_LOCAL_MODEL = "fixture";
  const runtime = createDurableRuntime({
    dataDir,
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false
  });
  const app = createHostedInterface(runtime, {
    dataDir,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    authToken: token,
    nodeControlEnabled: false,
    voiceSessionFactory: {
      async create(_params, io) {
        io.send({ type: "ready" });
        return { appendAudio: () => true, commit() {}, cancel() {}, barge() {}, playback() {}, setFocus() {}, setHandsFree() {}, close() {} };
      }
    }
  });
  const { url } = await app.listen();
  const wsUrl = url.replace(/^http/, "ws");
  t.after(async () => {
    await app.close();
    runtime.observations?.db?.close();
    runtime.vectorStore?.db?.close();
    runtime.sessionIndex?.db?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // GET /setup and /setup?advanced=1 prefill from persisted FleetStore preferences (not recommended defaults) and keep unset voice Off.
  const shortRes = await fetch(`${url}/setup`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(shortRes.status, 200);
  const shortHtml = await shortRes.text();
  assert.match(shortHtml, /<option value="propose" selected>/);
  assert.match(shortHtml, /<option value="false" selected>/);
  assert.match(shortHtml, /<option value="in_scope_test_fix" selected>/);
  assert.match(shortHtml, /<option value="detailed" selected>/);
  assert.match(shortHtml, /<option value="none" selected>/);
  assert.match(shortHtml, /<option value="0" selected>/);
  assert.match(shortHtml, /Default nudges for new goals/);

  const advRes = await fetch(`${url}/setup?advanced=1`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(advRes.status, 200);
  const advHtml = await advRes.text();
  assert.match(advHtml, /name="OPENAGI_SUPERVISOR_AUTO_SLICES"[^>]*value="in_scope_test_fix"/);
  assert.match(advHtml, /data-auto-slice="in_scope_test_fix"[^>]*checked/);
  assert.doesNotMatch(advHtml, /data-auto-slice="pr_review_followup"[^>]*checked/);
  assert.match(advHtml, /<option value="0" selected>/);
  assert.match(advHtml, /Default nudges for new goals/);

  // Enable voice via /setup/save, connect a live WS voice session, then disable via /setup/save and verify immediate disconnect.
  assert.equal((await fetch(`${url}/setup/save`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ OPENAGI_VOICE: "1" })
  })).status, 200);

  const ws = new WebSocket(`${wsUrl}/nodes/voice`, [VOICE_PROTOCOL, token]);
  const events = [];
  ws.on("message", (data) => events.push(JSON.parse(data.toString())));
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "start", gesture: "mic" }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(events.some((e) => e.type === "ready"), true);

  const closed = new Promise((resolve) => ws.on("close", (code) => resolve(code)));
  assert.equal((await fetch(`${url}/setup/save`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ OPENAGI_VOICE: "0" })
  })).status, 200);
  await closed;
  assert.equal(events.some((e) => e.type === "end" && e.code === "disabled"), true);
});
