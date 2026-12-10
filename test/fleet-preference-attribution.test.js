import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { _resetDataDirCache } from "../src/data-dir.js";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { NodeRegistry, readOrCreateIdentity } from "../src/node-registry.js";
import { writeNodeConfig } from "../src/cli-client.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { resolveFleetRequestActor } from "../src/fleet/routes.js";
import { createFleetCapability, RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { registerFleetTools } from "../src/fleet/tools.js";
import { ownAction, buildCatchUp } from "../src/fleet/catch-up.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { executeApprovedAction } from "../src/approval-executor.js";
import { MOBILE_PLATFORM } from "../src/mobile-node.js";

const AUTH_TOKEN = "test-owner-token-secret";

test("resolveFleetRequestActor recognizes owner UI, mobile/owner-proxy, and native Mac/iOS apps while rejecting plain bearer curls and spoofed headers", () => {
  // Explicit agent / session headers are never owner, even alongside owner token + Mac client header
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-agent-id": "1fd40334", "x-openagi-client": "openagi-mac" } },
      { ownerTokenAuthenticated: true, authEnabled: true }
    ),
    { by: "agent:1fd40334", via: null }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-session": "sess-99", "x-openagi-client": "openagi-mac" } },
      { ownerTokenAuthenticated: true, authEnabled: true }
    ),
    { by: "session:sess-99", via: null }
  );

  // Authenticated mobile-owner or owner-proxy node -> owner with device in via
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: "Bearer mobile-tok", "x-openagi-node-id": "nd_phone_1", "x-openagi-client": "openagi-ios" } },
      { mobileOwnerAuthenticated: true, requestNodeId: "nd_phone_1", authEnabled: true }
    ),
    { by: "owner", via: "node:nd_phone_1" }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: "Bearer proxy-tok", "x-openagi-node-id": "nd_proxy_1" } },
      { ownerProxyAuthenticated: true, requestNodeId: "nd_proxy_1", authEnabled: true }
    ),
    { by: "owner", via: "node:nd_proxy_1" }
  );

  // Spoofing X-OpenAGI-Node-ID with the owner bearer token (not mobile/owner-proxy authenticated) is NOT owner
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-node-id": "nd_phone_1" } },
      { ownerTokenAuthenticated: true, requestNodeId: "nd_phone_1", authEnabled: true }
    ),
    { by: "node:nd_phone_1", via: null }
  );

  // Native Mac and iOS app client headers are accepted ONLY alongside a verified owner bearer token
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-client": "openagi-mac" } },
      { ownerTokenAuthenticated: true, authEnabled: true }
    ),
    { by: "owner", via: "client:openagi-mac" }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-client": "openagi-ios" } },
      { ownerTokenAuthenticated: true, authEnabled: true }
    ),
    { by: "owner", via: "client:openagi-ios" }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { "x-openagi-client": "openagi-mac" } },
      { ownerTokenAuthenticated: false, authEnabled: true }
    ),
    { by: "client:openagi-mac", via: null }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-client": "openagi-mac" } },
      { ownerTokenAuthenticated: true, hasQueryToken: true, authEnabled: true }
    ),
    { by: "client:openagi-mac", via: null }
  );

  // Spoofing X-OpenAGI-Client: owner is never bare "owner"
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-client": "owner" } },
      { ownerTokenAuthenticated: true, authEnabled: true }
    ),
    { by: "client:owner", via: null }
  );

  // Plain bearer-token curl / script with no native app header (even with spoofed Origin) is NEVER owner
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, origin: "http://127.0.0.1:43210", "user-agent": "curl/8.5.0" } },
      { ownerTokenAuthenticated: true, cookieAuthenticated: false, authEnabled: true }
    ),
    { by: "client:curl/8.5.0", via: null }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}` } },
      { ownerTokenAuthenticated: true, cookieAuthenticated: false, authEnabled: true }
    ),
    { by: "api-token", via: null }
  );

  // Cookie-authenticated browser UI with no bearer/query token IS owner
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { cookie: `openagi_token=${AUTH_TOKEN}`, "user-agent": "Mozilla/5.0" } },
      { cookieAuthenticated: true, authEnabled: true }
    ),
    { by: "owner", via: "ui" }
  );

  // Unauthenticated loopback browser UI (same-origin) IS owner, while local curl is NOT
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { origin: "http://127.0.0.1:43210", "user-agent": "Mozilla/5.0" } },
      { authEnabled: false }
    ),
    { by: "owner", via: "ui" }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { "user-agent": "curl/8.5.0" } },
      { authEnabled: false }
    ),
    { by: "client:curl/8.5.0", via: null }
  );

  // Paired owner-proxy worker can downgrade non-owner local callers via X-OpenAGI-Forwarded-Actor,
  // while never allowing the header to grant "owner" or override mobile nodes
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: "Bearer proxy-tok", "x-openagi-node-id": "nd_worker_1", "x-openagi-forwarded-actor": "client:curl/8.5.0" } },
      { ownerProxyAuthenticated: true, requestNodeId: "nd_worker_1", authEnabled: true }
    ),
    { by: "client:curl/8.5.0", via: "node:nd_worker_1" }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: "Bearer proxy-tok", "x-openagi-node-id": "nd_worker_1", "x-openagi-forwarded-actor": "api-token" } },
      { ownerProxyAuthenticated: true, requestNodeId: "nd_worker_1", authEnabled: true }
    ),
    { by: "api-token", via: "node:nd_worker_1" }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-main-hop": "1", "x-openagi-forwarded-actor": "client:curl/8.5.0" } },
      { ownerTokenAuthenticated: true, authEnabled: true }
    ),
    { by: "client:curl/8.5.0", via: null }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-client": "openagi-mac", "x-openagi-forwarded-actor": "client:spoof" } },
      { ownerTokenAuthenticated: true, authEnabled: true }
    ),
    { by: "owner", via: "client:openagi-mac" }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-main-hop": "1", "x-openagi-forwarded-actor": "owner" } },
      { ownerTokenAuthenticated: true, authEnabled: true }
    ),
    { by: "api-token", via: null }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: `Bearer ${AUTH_TOKEN}`, "x-openagi-main-hop": "1", "x-openagi-forwarded-actor": "OWNER" } },
      { ownerTokenAuthenticated: true, authEnabled: true }
    ),
    { by: "api-token", via: null }
  );
  assert.deepEqual(
    resolveFleetRequestActor(
      { headers: { authorization: "Bearer mobile-tok", "x-openagi-node-id": "nd_phone_1", "x-openagi-forwarded-actor": "client:spoof" } },
      { mobileOwnerAuthenticated: true, requestNodeId: "nd_phone_1", authEnabled: true }
    ),
    { by: "owner", via: "node:nd_phone_1" }
  );
});

test("HTTP preference & card acts attribute phone owner-proxy, Mac app, cookie UI, and agent curls accurately without breaking catch-up or activity labels", async (t) => {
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
  const activityFor = (actionId) => {
    const events = runtime.fleetSupervisor.getState().activityEvents ?? [];
    return events.find((e) => e.id === `act:${actionId}`) ?? null;
  };

  // 1. Agent curl using owner bearer token (even trying to pass by:"owner" in body) is NOT labelled "owner"
  const resAgentCurl = await fetch(`${base}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${AUTH_TOKEN}`,
      "content-type": "application/json",
      "user-agent": "curl/8.5.0"
    },
    body: JSON.stringify({ cadence: "balanced", by: "owner" })
  });
  assert.equal(resAgentCurl.status, 200);
  const actCurl = latestPrefAction();
  assert.notEqual(actCurl.by, "owner", "bearer-token curl write must not be labelled owner");
  assert.equal(actCurl.by, "client:curl/8.5.0");
  assert.equal(actCurl.playbook, "client-preference");
  assert.equal(activityFor(actCurl.id)?.actor, "client:curl/8.5.0");

  // 2. Agent sending X-OpenAGI-Session records session:<id> (even with owner token)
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
  const actSession = latestPrefAction();
  assert.equal(actSession.by, "session:antigravity-e8b9db19");
  assert.equal(actSession.playbook, "client-preference");

  // 3. Query-string owner token (even with cookie + Mac app header) is NOT labelled "owner"
  const resQueryToken = await fetch(`${base}/fleet/api/preferences?token=${encodeURIComponent(AUTH_TOKEN)}`, {
    method: "POST",
    headers: {
      cookie: `openagi_token=${AUTH_TOKEN}`,
      "x-openagi-client": "openagi-mac",
      "content-type": "application/json",
      "user-agent": "curl/8.5.0"
    },
    body: JSON.stringify({ cadence: "balanced" })
  });
  assert.equal(resQueryToken.status, 200);
  const actQuery = latestPrefAction();
  assert.notEqual(actQuery.by, "owner");

  // 4. Mac-app header (X-OpenAGI-Client: openagi-mac) + owner bearer token -> by:"owner", via:"client:openagi-mac"
  const resMacApp = await fetch(`${base}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${AUTH_TOKEN}`,
      "x-openagi-client": "openagi-mac",
      "content-type": "application/json"
    },
    body: JSON.stringify({ cadence: "balanced" })
  });
  assert.equal(resMacApp.status, 200);
  const actMac = latestPrefAction();
  assert.equal(actMac.by, "owner");
  assert.equal(actMac.via, "client:openagi-mac");
  assert.equal(actMac.playbook, "owner-preference");
  assert.equal(activityFor(actMac.id)?.actor, "Owner");

  // 5. Phone owner-proxy card act -> by:"owner", via:"node:<id>", excluded from catch-up, activity shows "Owner"
  const proxyNodeToken = crypto.randomBytes(32).toString("base64url");
  nodeRegistry.enroll("nd_proxy_phone", proxyNodeToken, { name: "Spencer iPhone", platform: MOBILE_PLATFORM });
  const ownerProxyToken = nodeRegistry.grantOwnerProxyToken("nd_proxy_phone");
  assert.ok(ownerProxyToken);
  const resPhoneProxyCard = await fetch(`${base}/fleet/api/cards/${encodeURIComponent("pref:cadence")}/act`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ownerProxyToken}`,
      "x-openagi-node-id": "nd_proxy_phone",
      "content-type": "application/json"
    },
    body: JSON.stringify({ op: "preference", value: "keep:pref:cadence" })
  });
  assert.equal(resPhoneProxyCard.status, 200);
  const actPhoneProxy = latestPrefAction();
  assert.equal(actPhoneProxy.by, "owner");
  assert.equal(actPhoneProxy.via, "node:nd_proxy_phone");
  assert.equal(actPhoneProxy.playbook, "owner-preference");
  assert.equal(activityFor(actPhoneProxy.id)?.actor, "Owner");
  assert.equal(ownAction(actPhoneProxy), null, "catch-up must exclude the owner's phone acts");
  // Even for a merge/resume-class action performed by the owner via phone proxy, catch-up excludes it
  assert.equal(
    ownAction({ id: "fa_phone_merge", kind: "pr-merge", playbook: "merge", status: "merged", by: actPhoneProxy.by, via: actPhoneProxy.via, at: new Date().toISOString() }),
    null,
    "catch-up must exclude owner phone merge acts"
  );
  const catchUp = buildCatchUp({
    state: runtime.fleetSupervisor.getState(),
    actions: [
      actPhoneProxy,
      { id: "fa_phone_merge", kind: "pr-merge", playbook: "merge", status: "merged", by: actPhoneProxy.by, via: actPhoneProxy.via, at: new Date().toISOString() }
    ],
    seen: {}
  });
  assert.equal(catchUp.actions.length, 0, "owner phone acts must not appear in 'since you last looked' catch-up");

  // 6. Enrolled mobile node (mobile token + X-OpenAGI-Node-ID + X-OpenAGI-Client: openagi-ios) -> by:"owner", via:"node:<id>"
  const mobileToken = crypto.randomBytes(32).toString("base64url");
  nodeRegistry.enroll("nd_iphone_1", mobileToken, { name: "iPhone", platform: MOBILE_PLATFORM });
  const resMobile = await fetch(`${base}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${mobileToken}`,
      "x-openagi-node-id": "nd_iphone_1",
      "x-openagi-client": "openagi-ios",
      "content-type": "application/json"
    },
    body: JSON.stringify({ cadence: "balanced" })
  });
  assert.equal(resMobile.status, 200);
  const actMobile = latestPrefAction();
  assert.equal(actMobile.by, "owner");
  assert.equal(actMobile.via, "node:nd_iphone_1");
  assert.equal(activityFor(actMobile.id)?.actor, "Owner");

  // 7. Owner's browser UI authenticated via HttpOnly session cookie -> by:"owner", via:"ui"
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
  const actCookie = latestPrefAction();
  assert.equal(actCookie.by, "owner");
  assert.equal(actCookie.via, "ui");
  assert.equal(actCookie.playbook, "owner-preference");
  assert.equal(activityFor(actCookie.id)?.actor, "Owner");

  // 8. Non-owner automation script card act via bearer token is NOT labelled "owner"
  const resScriptCard = await fetch(`${base}/fleet/api/cards/${encodeURIComponent("pref:cadence")}/act`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${AUTH_TOKEN}`,
      "x-openagi-client": "automation-script",
      "content-type": "application/json"
    },
    body: JSON.stringify({ op: "preference", value: "keep:pref:cadence" })
  });
  assert.equal(resScriptCard.status, 200);
  const actScript = latestPrefAction();
  assert.equal(actScript.by, "client:automation-script");
  assert.notEqual(actScript.by, "owner");

  // 9. Queued fleet_preferences approved via HTTP /pending-actions/:id/approve carries live approving surface identity
  const queuePrefAction = async (cadence, sessionId) => {
    const queued = await runtime.tools.invoke("fleet_preferences", { cadence }, { sessionId });
    assert.equal(queued.ok, true);
    assert.equal(queued.result?.status, "awaiting_confirmation");
    return queued.result.actionId;
  };

  // 9a. Approved from owner cookie UI -> by:"owner", via:"ui"
  const cookieActionId = await queuePrefAction("detailed", "voice-session-1");
  const resApproveCookie = await fetch(`${base}/pending-actions/${encodeURIComponent(cookieActionId)}/approve`, {
    method: "POST",
    headers: { cookie: `openagi_token=${AUTH_TOKEN}`, "user-agent": "Mozilla/5.0" }
  });
  assert.equal(resApproveCookie.status, 200);
  const actApprovedCookie = latestPrefAction();
  assert.equal(actApprovedCookie.by, "owner");
  assert.equal(actApprovedCookie.via, "ui");
  assert.equal(actApprovedCookie.playbook, "owner-preference");

  // 9b. Approved from paired mobile phone -> by:"owner", via:"node:nd_iphone_1"
  const phoneActionId = await queuePrefAction("balanced", "voice-session-2");
  const resApprovePhone = await fetch(`${base}/pending-actions/${encodeURIComponent(phoneActionId)}/approve`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${mobileToken}`,
      "x-openagi-node-id": "nd_iphone_1"
    }
  });
  assert.equal(resApprovePhone.status, 200);
  const actApprovedPhone = latestPrefAction();
  assert.equal(actApprovedPhone.by, "owner");
  assert.equal(actApprovedPhone.via, "node:nd_iphone_1");
  assert.equal(activityFor(actApprovedPhone.id)?.actor, "Owner");

  // 9c. Approved by an agent curl with the owner bearer token -> NOT owner
  const curlActionId = await queuePrefAction("detailed", "agent-session-3");
  const resApproveCurl = await fetch(`${base}/pending-actions/${encodeURIComponent(curlActionId)}/approve`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${AUTH_TOKEN}`,
      "user-agent": "curl/8.5.0"
    }
  });
  assert.equal(resApproveCurl.status, 200);
  const actApprovedCurl = latestPrefAction();
  assert.equal(actApprovedCurl.by, "client:curl/8.5.0");
  assert.notEqual(actApprovedCurl.by, "owner");
});

test("fleet_preferences, fleet_act_card, and remote fleet capability preserve owner/via vs non-owner attribution", async (t) => {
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

  // Paired phone owner chat tool call -> by: "owner", via: "node:nd_iphone_1"
  const phoneOwnerRes = await registry.invoke(
    "fleet_preferences",
    { cadence: "detailed" },
    { __owner: ownerPrincipal("phone", "nd_iphone_1"), __turn: { untrusted: false, intent: "set detailed cadence", supervisorAutoApprove: true } }
  );
  assert.equal(phoneOwnerRes.ok, true);
  assert.equal(latestPrefAction().by, "owner");
  assert.equal(latestPrefAction().via, "node:nd_iphone_1");

  // Queued fleet_preferences confirmed via spoken "yes NN" (executeApprovedAction with live ownerPrincipal) preserves owner attribution
  const voiceQueued = await registry.invoke("fleet_preferences", { cadence: "balanced" }, { sessionId: "voice-turn-1" });
  assert.equal(voiceQueued.ok, true);
  assert.equal(voiceQueued.result?.status, "awaiting_confirmation");
  const execVoice = await executeApprovedAction(
    { tools: registry, pendingActions: registry.pendingActions },
    voiceQueued.result.actionId,
    { decidedBy: "owner:voice", owner: ownerPrincipal("voice") }
  );
  assert.equal(execVoice.status, 200);
  assert.equal(latestPrefAction().by, "owner");
  assert.equal(latestPrefAction().via, "voice");
  assert.equal(latestPrefAction().playbook, "owner-preference");

  // Forged serialized __owner / __approvalActor in pending action context is stripped and never trusted
  const forgedQueued = await registry.invoke(
    "fleet_preferences",
    { cadence: "detailed" },
    { sessionId: "untrusted-session", __approvalActor: { by: "owner", via: "ui" } }
  );
  assert.equal(forgedQueued.ok, true);
  const storedForged = registry.pendingActions.get(forgedQueued.result.actionId);
  storedForged.context = { ...storedForged.context, __owner: { kind: "owner", via: "owner" }, __approvalActor: { by: "owner", via: "ui" } };
  const execForged = await executeApprovedAction(
    { tools: registry, pendingActions: registry.pendingActions },
    forgedQueued.result.actionId,
    { decidedBy: "user" }
  );
  assert.equal(execForged.status, 200);
  assert.equal(latestPrefAction().by, "session:untrusted-session");
  assert.notEqual(latestPrefAction().by, "owner");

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

  // Remote broker capability preserves owner + actorVia (e.g. phone tap forwarded from main) and defaults unnamed to "remote-node"
  const cap = createFleetCapability(sup);
  const capOwnerPhone = await cap.invoke("request", {
    method: "POST",
    path: "/fleet/api/preferences",
    body: { cadence: "balanced" },
    actor: "owner",
    actorVia: "node:nd_proxy_phone"
  });
  assert.equal(capOwnerPhone.response.status, 200);
  assert.equal(latestPrefAction().by, "owner");
  assert.equal(latestPrefAction().via, "node:nd_proxy_phone");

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

test("paired worker HTTP preference writes preserve X-OpenAGI-Session and non-owner callers across routeMainData -> main -> fleet computer without falling back to remote-node or owner", async (t) => {
  const mainDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-pref-hop-main-"));
  const workerDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-pref-hop-worker-"));
  const WORKER_TOKEN = "worker-local-owner-token";
  const MAIN_TOKEN = "main-owner-token";
  const WORKER_NODE_TOKEN = "w".repeat(43);
  const PROXY_TOKEN = "p".repeat(43);

  const workerRuntime = createDurableRuntime({
    dataDir: workerDir,
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false
  });
  const fleetCap = createFleetCapability(workerRuntime.fleetSupervisor);

  const mainRuntime = createDurableRuntime({
    dataDir: mainDir,
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false
  });
  const workerIdentity = readOrCreateIdentity(workerDir);
  // Main delegates fleet supervisor operations over node-control back to the worker (the exact distiller + buildbot3 topology)
  const remoteDispatches = [];
  mainRuntime.fleetSupervisor = new RemoteFleetSupervisor({
    runtime: {
      events: mainRuntime.events,
      nodeCapabilities: {
        list: () => [],
        dispatch: async (nodeId, capability, operation, payload) => {
          assert.equal(nodeId, workerIdentity.nodeId);
          assert.equal(capability, "fleet-supervisor");
          remoteDispatches.push({ operation, payload });
          return fleetCap.invoke(operation, payload);
        }
      }
    },
    nodeId: workerIdentity.nodeId,
    dataDir: mainDir
  });

  const mainNodes = new NodeRegistry({ dir: path.join(mainDir, "nodes") });
  mainNodes.enroll(workerIdentity.nodeId, WORKER_NODE_TOKEN, {
    platform: "openagi",
    name: "buildbot3",
    ownerProxyToken: PROXY_TOKEN
  });

  const mainApp = createHostedInterface(mainRuntime, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: mainDir,
    authToken: MAIN_TOKEN,
    nodeRegistry: mainNodes,
    nodeControlEnabled: false
  });
  const workerNodes = new NodeRegistry({ dir: path.join(workerDir, "nodes") });
  const workerApp = createHostedInterface(workerRuntime, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: workerDir,
    authToken: WORKER_TOKEN,
    nodeRegistry: workerNodes,
    nodeControlEnabled: false
  });

  const mainListened = await mainApp.listen();
  const workerListened = await workerApp.listen();
  writeNodeConfig({
    remote: mainListened.url,
    token: null,
    nodeToken: WORKER_NODE_TOKEN,
    nodeEnrollmentConfirmed: true,
    ownerProxyToken: PROXY_TOKEN
  }, workerDir);

  t.after(async () => {
    await workerApp.close();
    await mainApp.close();
    for (const rt of [workerRuntime, mainRuntime]) {
      rt.observations?.db?.close();
      rt.vectorStore?.db?.close();
      rt.sessionIndex?.db?.close();
    }
    fs.rmSync(workerDir, { recursive: true, force: true });
    fs.rmSync(mainDir, { recursive: true, force: true });
  });

  const latestPrefAction = () => {
    const actions = workerRuntime.fleetSupervisor.store.state.actions ?? [];
    return [...actions].reverse().find((a) => a.kind === "preference");
  };

  // 1. Local HTTP POST on paired worker with owner bearer token + X-OpenAGI-Session -> session:<id> (never "remote-node" or "owner")
  const sessionId = "8191dbf6-5aa7-4d5e-b419-99030c6bef0a";
  const resSession = await fetch(`${workerListened.url}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${WORKER_TOKEN}`,
      "x-openagi-session": sessionId,
      "content-type": "application/json",
      "user-agent": "curl/8.5.0"
    },
    body: JSON.stringify({ cadence: "balanced" })
  });
  assert.equal(resSession.status, 200);
  assert.equal(resSession.headers.get("x-openagi-data-source"), "main");
  const actSession = latestPrefAction();
  assert.equal(actSession.by, `session:${sessionId}`);
  assert.equal(actSession.playbook, "client-preference");
  assert.notEqual(actSession.by, "remote-node");
  assert.notEqual(actSession.by, "owner");

  // 2. Local HTTP POST with X-OpenAGI-Agent-Id -> agent:<id>
  const resAgent = await fetch(`${workerListened.url}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${WORKER_TOKEN}`,
      "x-openagi-agent-id": "1fd40334",
      "content-type": "application/json"
    },
    body: JSON.stringify({ cadence: "detailed" })
  });
  assert.equal(resAgent.status, 200);
  assert.equal(latestPrefAction().by, "agent:1fd40334");
  assert.equal(latestPrefAction().playbook, "client-preference");

  // 3. Plain local curl with owner bearer token (even trying to spoof X-OpenAGI-Forwarded-Actor: owner) is NOT upgraded to owner via ownerProxyToken
  const resCurl = await fetch(`${workerListened.url}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${WORKER_TOKEN}`,
      "x-openagi-forwarded-actor": "owner",
      "user-agent": "curl/8.5.0",
      "content-type": "application/json"
    },
    body: JSON.stringify({ cadence: "balanced" })
  });
  assert.equal(resCurl.status, 200);
  const actCurl = latestPrefAction();
  assert.equal(actCurl.by, "client:curl/8.5.0");
  assert.equal(actCurl.via, `node:${workerIdentity.nodeId}`);
  assert.equal(actCurl.playbook, "client-preference");

  // 4. Query-string token with native Mac client header on worker is NOT upgraded to owner
  const resQueryMac = await fetch(`${workerListened.url}/fleet/api/preferences?token=${encodeURIComponent(WORKER_TOKEN)}`, {
    method: "POST",
    headers: {
      "x-openagi-client": "openagi-mac",
      "content-type": "application/json"
    },
    body: JSON.stringify({ cadence: "detailed" })
  });
  assert.equal(resQueryMac.status, 200);
  const actQueryMac = latestPrefAction();
  assert.equal(actQueryMac.by, "client:openagi-mac");
  assert.equal(actQueryMac.playbook, "client-preference");

  // 5. Native Mac app on paired worker (owner bearer + X-OpenAGI-Client: openagi-mac) -> owner via node:<workerId>
  const resMac = await fetch(`${workerListened.url}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${WORKER_TOKEN}`,
      "x-openagi-client": "openagi-mac",
      "content-type": "application/json"
    },
    body: JSON.stringify({ cadence: "balanced" })
  });
  assert.equal(resMac.status, 200);
  const actMac = latestPrefAction();
  assert.equal(actMac.by, "owner");
  assert.equal(actMac.via, `node:${workerIdentity.nodeId}`);
  assert.equal(actMac.playbook, "owner-preference");

  // 6. Browser UI cookie on paired worker -> owner via node:<workerId>
  const resCookie = await fetch(`${workerListened.url}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      cookie: `openagi_token=${WORKER_TOKEN}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ cadence: "detailed" })
  });
  assert.equal(resCookie.status, 200);
  const actCookie = latestPrefAction();
  assert.equal(actCookie.by, "owner");
  assert.equal(actCookie.via, `node:${workerIdentity.nodeId}`);
  assert.equal(actCookie.playbook, "owner-preference");

  // 7. Phone enrolled on main using worker as gateway -> owner via node:<phoneId>
  const phoneId = `mobile:${crypto.randomUUID()}`;
  const phoneToken = "m".repeat(43);
  mainNodes.enroll(phoneId, phoneToken, { platform: MOBILE_PLATFORM, name: "Gateway iPhone" });
  const resPhoneGateway = await fetch(`${workerListened.url}/fleet/api/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${phoneToken}`,
      "x-openagi-node-id": phoneId,
      "x-openagi-client": "openagi-ios",
      "content-type": "application/json"
    },
    body: JSON.stringify({ cadence: "balanced" })
  });
  assert.equal(resPhoneGateway.status, 200);
  const actPhoneGateway = latestPrefAction();
  assert.equal(actPhoneGateway.by, "owner");
  assert.equal(actPhoneGateway.via, `node:${phoneId}`);
  assert.equal(actPhoneGateway.playbook, "owner-preference");

  const prefDispatches = remoteDispatches.filter((d) => d.payload?.path === "/fleet/api/preferences");
  assert.equal(prefDispatches.length, 7, "all 7 paired-worker preference writes must traverse main -> node-control -> fleet computer");
  assert.equal(prefDispatches[0].payload.actor, `session:${sessionId}`);
  assert.equal(prefDispatches[1].payload.actor, "agent:1fd40334");
  assert.equal(prefDispatches[2].payload.actor, "client:curl/8.5.0");
  assert.equal(prefDispatches[3].payload.actor, "client:openagi-mac");
  assert.equal(prefDispatches[4].payload.actor, "owner");
  assert.equal(prefDispatches[5].payload.actor, "owner");
  assert.equal(prefDispatches[6].payload.actor, "owner");
});
