import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { _resetDataDirCache } from "../src/data-dir.js";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { NodeRegistry } from "../src/node-registry.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { resolveFleetRequestActor } from "../src/fleet/routes.js";
import { createFleetCapability } from "../src/fleet/remote.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { MOBILE_PLATFORM } from "../src/mobile-node.js";

const AUTH_TOKEN = "test-owner-token-secret";

test("resolveFleetRequestActor attributes bearer/agent/node/client calls accurately and reserves 'owner' for owner UI", () => {
  // Agent token with explicit session / agent / client headers
  assert.equal(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-agent-id": "1fd40334" } },
      { authEnabled: true }
    ),
    "agent:1fd40334"
  );
  assert.equal(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-session": "sess-99" } },
      { authEnabled: true }
    ),
    "session:sess-99"
  );
  // Spoofing X-OpenAGI-Client: owner can never become bare "owner"
  assert.equal(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-client": "owner" } },
      { authEnabled: true }
    ),
    "client:owner"
  );
  // Node ID header records node:<id>
  assert.equal(
    resolveFleetRequestActor(
      { headers: { authorization: "Bearer mobile-tok", "x-openagi-node-id": "nd_phone_1" } },
      { requestNodeId: "nd_phone_1", authEnabled: true }
    ),
    "node:nd_phone_1"
  );
  // Bare Bearer token with User-Agent (even with spoofed Origin) is NEVER "owner"
  assert.equal(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, origin: "http://127.0.0.1:43210", "user-agent": "Python-urllib/3.12" } },
      { cookieAuthenticated: false, authEnabled: true }
    ),
    "client:Python-urllib/3.12"
  );
  // Bare Bearer token with no User-Agent falls back to "api-token"
  assert.equal(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}` } },
      { cookieAuthenticated: false, authEnabled: true }
    ),
    "api-token"
  );
  // Cookie-authenticated browser UI with no Bearer/node/agent header IS "owner"
  assert.equal(
    resolveFleetRequestActor(
      { headers: { cookie: `openagi_token=${AUTH_TOKEN}`, "user-agent": "Mozilla/5.0" } },
      { cookieAuthenticated: true, authEnabled: true }
    ),
    "owner"
  );
  // Unauthenticated loopback browser UI (same-origin) IS "owner", while local curl is NOT
  assert.equal(
    resolveFleetRequestActor(
      { headers: { origin: "http://127.0.0.1:43210", "user-agent": "Mozilla/5.0" } },
      { authEnabled: false }
    ),
    "owner"
  );
  assert.equal(
    resolveFleetRequestActor(
      { headers: { "user-agent": "curl/8.5.0" } },
      { authEnabled: false }
    ),
    "client:curl/8.5.0"
  );
});

test("HTTP POST /fleet/api/preferences never labels an agent bearer-token write as 'owner' and attributes owner UI / node / session accurately", async (t) => {
  const savedDataDir = process.env.OPENAGI_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-pref-attr-"));
  process.env.OPENAGI_DATA_DIR = dir;
  _resetDataDirCache();

  const runtime = createDurableRuntime({ dataDir: dir });
  const nodeRegistry = new NodeRegistry({ dir: path.join(dir, "nodes") });
  const app = createHostedInterface(runtime, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: dir,
    authToken: AUTH_TOKEN,
    nodeRegistry
  });
  const listened = await app.listen();
  t.after(async () => {
    await app.close();
    if (savedDataDir === undefined) delete process.env.OPENAGI_DATA_DIR;
    else process.env.OPENAGI_DATA_DIR = savedDataDir;
    _resetDataDirCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = listened.url ?? `http://127.0.0.1:${listened.port}`;
  const latestPrefAction = () => {
    const actions = runtime.fleetSupervisor.store.state.actions ?? [];
    return [...actions].reverse().find((a) => a.kind === "preference");
  };

  // 1. Agent/script using owner bearer token (even trying to pass by:"owner" in body) is NOT labelled "owner"
  const resAgent = await fetch(`${base}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${AUTH_TOKEN}`,
      "content-type": "application/json",
      "user-agent": "Python-urllib/3.12"
    },
    body: JSON.stringify({ cadence: "balanced", by: "owner" })
  });
  assert.equal(resAgent.status, 200);
  const act1 = latestPrefAction();
  assert.notEqual(act1.by, "owner", "bearer-token agent write must not be labelled owner");
  assert.equal(act1.by, "client:Python-urllib/3.12");
  assert.equal(act1.playbook, "client-preference");

  // 2. Agent sending X-OpenAGI-Session records session:<id>
  const resSession = await fetch(`${base}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${AUTH_TOKEN}`,
      "content-type": "application/json",
      "x-openagi-session": "antigravity-e8b9db19"
    },
    body: JSON.stringify({ cadence: "detailed" })
  });
  assert.equal(resSession.status, 200);
  const act2 = latestPrefAction();
  assert.equal(act2.by, "session:antigravity-e8b9db19");
  assert.equal(act2.playbook, "client-preference");

  // 3. Enrolled mobile node sending X-OpenAGI-Node-ID + node token records node:<id>
  const mobileToken = crypto.randomBytes(32).toString("base64url");
  nodeRegistry.enroll("nd_iphone_1", mobileToken, { name: "iPhone", platform: MOBILE_PLATFORM });
  const resNode = await fetch(`${base}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${mobileToken}`,
      "x-openagi-node-id": "nd_iphone_1",
      "content-type": "application/json"
    },
    body: JSON.stringify({ cadence: "balanced" })
  });
  assert.equal(resNode.status, 200);
  const act3 = latestPrefAction();
  assert.equal(act3.by, "node:nd_iphone_1");

  // 3b. Query-string owner token (even alongside cookie) is NOT labelled "owner"
  const resQueryToken = await fetch(`${base}/fleet/api/preferences?token=${encodeURIComponent(AUTH_TOKEN)}`, {
    method: "POST",
    headers: {
      cookie: `openagi_token=${AUTH_TOKEN}`,
      "content-type": "application/json",
      "user-agent": "curl/8.5.0"
    },
    body: JSON.stringify({ cadence: "balanced" })
  });
  assert.equal(resQueryToken.status, 200);
  const act3b = latestPrefAction();
  assert.equal(act3b.by, "client:curl/8.5.0");
  assert.notEqual(act3b.by, "owner");

  // 4. Owner's browser UI authenticated via HttpOnly session cookie IS labelled "owner"
  const resOwnerCookie = await fetch(`${base}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      cookie: `openagi_token=${AUTH_TOKEN}`,
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0"
    },
    body: JSON.stringify({ cadence: "balanced" })
  });
  assert.equal(resOwnerCookie.status, 200);
  const act4 = latestPrefAction();
  assert.equal(act4.by, "owner");
  assert.equal(act4.playbook, "owner-preference");

  // 5. Preference card act via bearer token is ALSO not labelled "owner"
  const resCard = await fetch(`${base}/fleet/api/cards/${encodeURIComponent("pref:cadence")}/act`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${AUTH_TOKEN}`,
      "x-openagi-client": "automation-script",
      "content-type": "application/json"
    },
    body: JSON.stringify({ op: "preference", value: "keep:pref:cadence" })
  });
  assert.equal(resCard.status, 200);
  const act5 = latestPrefAction();
  assert.equal(act5.by, "client:automation-script");
  assert.notEqual(act5.by, "owner");
});

test("fleet_preferences tool and remote fleet capability preserve acting session vs owner attribution", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-pref-tool-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } } });
  const registry = new ToolRegistry();
  registry.pendingActions = new PendingActionStore({ dir });
  registerFleetTools(registry, sup);

  const latestPrefAction = () => [...(sup.store.state.actions ?? [])].reverse().find((a) => a.kind === "preference");

  // Owner authenticated chat tool call -> by: "owner"
  const ownerRes = await registry.invoke(
    "fleet_preferences",
    { cadence: "balanced" },
    { __owner: ownerPrincipal("owner", "owner"), __turn: { untrusted: false, intent: "set balanced cadence", supervisorAutoApprove: true } }
  );
  assert.equal(ownerRes.ok, true);
  assert.equal(latestPrefAction().by, "owner");

  // Non-owner session tool execution -> by: "session:subagent-7" (never "owner")
  const tool = registry.tools.get("fleet_preferences");
  const prepared = tool.prepareApprovalArgs({ cadence: "detailed" });
  await tool.handler(prepared, { __confirmed: true, sessionId: "subagent-7" });
  assert.equal(latestPrefAction().by, "session:subagent-7");

  // Non-owner fleet_act_card on a preference card -> by: "session:subagent-8" (never "owner")
  const actCardTool = registry.tools.get("fleet_act_card");
  await actCardTool.handler(
    { cardId: "pref:cadence", op: "preference", value: "keep:pref:cadence" },
    { __confirmed: true, sessionId: "subagent-8" }
  );
  assert.equal(latestPrefAction().by, "session:subagent-8");

  // Remote broker capability preserves explicit actor and defaults to "remote-node" when absent
  const cap = createFleetCapability(sup);
  const capNamed = await cap.invoke("request", {
    method: "POST",
    path: "/fleet/api/preferences",
    body: { cadence: "balanced" },
    actor: "session:remote-agent-9"
  });
  assert.equal(capNamed.response.status, 200);
  assert.equal(latestPrefAction().by, "session:remote-agent-9");

  const capUnnamed = await cap.invoke("request", {
    method: "POST",
    path: "/fleet/api/preferences",
    body: { cadence: "balanced" }
  });
  assert.equal(capUnnamed.response.status, 200);
  assert.equal(latestPrefAction().by, "remote-node");
  assert.notEqual(latestPrefAction().by, "owner");
});
