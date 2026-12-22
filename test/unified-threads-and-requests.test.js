import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { NodeRegistry } from "../src/node-registry.js";
import { sharedThreadHistory } from "../src/shared-conversations.js";
import { buildOwnerRequestsLedger } from "../src/fleet/requests-ledger.js";
import { matchOwnerMessageToRequestThread, splitMainAndThreadDetail } from "../src/fleet/thread-routing.js";

const OWNER = "unified-threads-owner-token";
const PHONE = { id: `mobile:${randomUUID()}`, token: "t".repeat(43), name: "iPhone" };

async function boot(t, { generate } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-unified-threads-"));
  const requests = [];
  const modelProvider = {
    isConfigured: () => true,
    async generate(request) {
      requests.push(request);
      const text = generate ? await generate(request) : `reply: ${request.input}`;
      return { text, provider: "test", model: "test-model", toolCalls: [] };
    }
  };
  const runtime = createDurableRuntime({
    dataDir,
    modelProvider,
    registerDefaults: false,
    integrations: false,
    skills: false,
    autoConnectMcp: false
  });
  const nodeRegistry = new NodeRegistry({ dir: path.join(dataDir, "nodes") });
  nodeRegistry.enroll(PHONE.id, PHONE.token, { platform: "mobile", name: PHONE.name });
  const app = createHostedInterface(runtime, {
    dataDir,
    host: "127.0.0.1",
    port: 0,
    authToken: OWNER,
    tickerMs: 0,
    nodeControlEnabled: false,
    nodeRegistry
  });
  const { url } = await app.listen();
  t.after(async () => {
    await app.close();
    runtime.observations?.db?.close();
    runtime.vectorStore?.db?.close();
    runtime.sessionIndex?.db?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const asPhone = (route, { method = "GET", body } = {}) => fetch(url + route, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${PHONE.token}`, "x-openagi-node-id": PHONE.id },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { url, dataDir, runtime, requests, asPhone, store: runtime.agentHost.store };
}

test("splitMainAndThreadDetail handles explicit delimiter and proactive auto-split", () => {
  const explicit = splitMainAndThreadDetail(
    "BB Recorder is built and ready for upload.\n\n---THREAD_DETAIL---\n\nFull build logs:\n- Step 1 passed\n- Step 2 passed"
  );
  assert.equal(explicit.mainText, "BB Recorder is built and ready for upload.");
  assert.match(explicit.detailText, /Full build logs:/);

  const dangling = splitMainAndThreadDetail("Only summary here\n---THREAD_DETAIL---\n");
  assert.equal(dangling.mainText, "Only summary here");
  assert.equal(dangling.detailText, null);

  const shortProactive = splitMainAndThreadDetail("Short update. Nothing blocked.", { autoSplitProactive: true });
  assert.equal(shortProactive.mainText, "Short update. Nothing blocked.");
  assert.equal(shortProactive.detailText, null);

  const longProactive = [
    "**BB Recorder — upload ready**",
    "The signed macOS build finished cleanly and passed smoke tests.",
    "Detailed breakdown of every notarization check, bundle hash, entitlement diff, and regression test run across Intel and Apple Silicon machines. ".repeat(5),
    "How to answer: Reply \"yes 42\" to publish."
  ].join("\n\n");
  const split = splitMainAndThreadDetail(longProactive, { autoSplitProactive: true, maxMainChars: 240 });
  assert.ok(split.detailText);
  assert.match(split.mainText, /BB Recorder — upload ready/);
  assert.match(split.mainText, /yes 42/);
  assert.match(split.detailText, /notarization check/);
});

test("matchOwnerMessageToRequestThread matches high-confidence follow-ups and enforces guardrails", () => {
  const now = Date.parse("2026-12-22T20:00:00Z");
  const sampleRequests = [
    {
      id: "req_bb",
      rootMessageId: "msg_bb_root",
      summary: "Get BB Recorder published to the Mac App Store",
      project: "BB Recorder",
      threadKey: "paseo:srv_1.bb-rec-1",
      prRef: "Spshulem/bb-recorder#88",
      stage: "moving_forward",
      updatedAt: "2026-12-21T18:00:00Z"
    },
    {
      id: "req_ads",
      rootMessageId: "msg_ads_root",
      summary: "Refresh paid Meta ads creative variations for Strictly Vacations",
      project: "Strictly Vacations",
      threadKey: "paseo:srv_1.ads-1",
      prRef: "Spshulem/strictly#412",
      stage: "waiting_on_you",
      updatedAt: "2026-12-21T12:00:00Z"
    }
  ];

  const bbMatch = matchOwnerMessageToRequestThread({
    text: "what's the status of the BB recorder?",
    requests: sampleRequests,
    now
  });
  assert.equal(bbMatch?.rootMessageId, "msg_bb_root");
  assert.equal(bbMatch?.requestId, "req_bb");

  const prMatch = matchOwnerMessageToRequestThread({
    text: "can you check #412?",
    requests: sampleRequests,
    now
  });
  assert.equal(prMatch?.rootMessageId, "msg_ads_root");
  assert.equal(prMatch?.reason, "pr");

  assert.equal(matchOwnerMessageToRequestThread({ text: "yes 42", requests: sampleRequests, now }), null);
  assert.equal(matchOwnerMessageToRequestThread({ text: "audit all projects", requests: sampleRequests, now }), null);
  assert.equal(matchOwnerMessageToRequestThread({ text: "ok thanks", requests: sampleRequests, now }), null);
  assert.equal(
    matchOwnerMessageToRequestThread({
      text: "what's the status of something else?",
      requests: sampleRequests,
      focusedCardId: "fq_unrelated",
      now
    }),
    null
  );
});

test("sharedThreadHistory serves ?threadRootId across active+archived and attaches main-feed rollups", async (t) => {
  const ctx = await boot(t);
  const sid = "devices:supervisor:main";
  ctx.store.saveSession({
    id: sid,
    createdAt: "2026-12-20T00:00:00Z",
    messages: [
      { id: "msg_root_1", role: "user", content: "Ship BB Recorder update", createdAt: "2026-12-20T01:00:00Z", metadata: { thread: "supervisor" } },
      { id: "msg_main_1", role: "assistant", content: "Working on it.", createdAt: "2026-12-20T01:01:00Z", metadata: { thread: "supervisor", replyToMessageId: "msg_root_1", threadRootId: "msg_root_1" } },
      { id: "msg_sub_1", role: "user", content: "Include icon fix too", createdAt: "2026-12-20T02:00:00Z", metadata: { thread: "supervisor", replyToMessageId: "msg_main_1", threadRootId: "msg_root_1", inThreadOnly: true } },
      { id: "msg_sub_2", role: "assistant", content: "Done, icon fix is bundled.", createdAt: "2026-12-20T02:01:00Z", metadata: { thread: "supervisor", replyToMessageId: "msg_sub_1", threadRootId: "msg_root_1", inThreadOnly: true, threadDetail: true } }
    ]
  });

  const mainRes = await ctx.asPhone("/conversations/supervisor/messages?limit=20");
  assert.equal(mainRes.status, 200);
  const mainPage = await mainRes.json();
  const root = mainPage.messages.find((m) => m.id === "msg_root_1");
  assert.equal(root.threadReplyCount, 3);
  assert.equal(root.threadHasDetail, true);
  assert.match(root.threadLastReplyPreview, /icon fix is bundled/);
  assert.equal(mainPage.messages.find((m) => m.id === "msg_sub_1").inThreadOnly, true);
  assert.equal(mainPage.messages.find((m) => m.id === "msg_sub_2").threadDetail, true);

  const threadRes = await ctx.asPhone("/conversations/supervisor/messages?threadRootId=msg_root_1&limit=100");
  assert.equal(threadRes.status, 200);
  const threadPage = await threadRes.json();
  assert.equal(threadPage.threadRootId, "msg_root_1");
  assert.deepEqual(threadPage.messages.map((m) => m.id), ["msg_root_1", "msg_main_1", "msg_sub_1", "msg_sub_2"]);

  const badRes = await ctx.asPhone("/conversations/supervisor/messages?threadRootId=../bad");
  assert.equal(badRes.status, 400);

  // Direct store test with archivedMessages
  const archivedStore = {
    getSession: () => ({
      id: sid,
      metadata: { historyArchived: true },
      messages: [
        { id: "msg_live_reply", role: "assistant", content: "Fresh reply", createdAt: "2026-12-22T01:00:00Z", metadata: { thread: "supervisor", threadRootId: "msg_old_root", replyToMessageId: "msg_old_root", inThreadOnly: true } }
      ]
    }),
    archivedMessages: () => [
      { id: "msg_old_root", role: "user", content: "Original archived request", createdAt: "2026-12-01T01:00:00Z", metadata: { thread: "supervisor" } }
    ]
  };
  const archivedThread = sharedThreadHistory(archivedStore, "supervisor", { threadRootId: "msg_old_root" });
  assert.deepEqual(archivedThread.messages.map((m) => m.id), ["msg_old_root", "msg_live_reply"]);
});

test("POST /message supports inThreadOnly, auto-links matching requests, and splits ---THREAD_DETAIL---", async (t) => {
  const ctx = await boot(t, {
    generate: (req) => {
      if (req.input.includes("initial recorder")) {
        return "BB Recorder build started.\n\n---THREAD_DETAIL---\n\nDetailed checklist:\n- Sign app\n- Upload DMG";
      }
      return `Answered: ${req.input}`;
    }
  });

  // Invalid inThreadOnly rejected
  const bad = await ctx.asPhone("/message", {
    method: "POST",
    body: { thread: "supervisor", text: "hi", inThreadOnly: "yes" }
  });
  assert.equal(bad.status, 400);

  // Turn 1: reply containing ---THREAD_DETAIL--- splits concise main + detail child
  const firstRes = await ctx.asPhone("/message", {
    method: "POST",
    body: { thread: "supervisor", text: "Start initial recorder work for BB Recorder" }
  });
  assert.equal(firstRes.status, 200);
  const firstJson = await firstRes.json();
  assert.equal(firstJson.reply, "BB Recorder build started.");

  const afterFirst = await (await ctx.asPhone("/conversations/supervisor/messages?limit=20")).json();
  const rootUser = afterFirst.messages.find((m) => m.role === "user");
  const mainAsst = afterFirst.messages.find((m) => m.role === "assistant" && !m.threadDetail);
  const detailChild = afterFirst.messages.find((m) => m.role === "assistant" && m.threadDetail === true);
  assert.ok(rootUser && mainAsst && detailChild);
  assert.equal(mainAsst.text, "BB Recorder build started.");
  assert.equal(detailChild.inThreadOnly, true);
  assert.equal(detailChild.threadRootId, mainAsst.id);
  assert.match(detailChild.text, /Detailed checklist:/);

  // Turn 2: send an unthreaded follow-up -> auto-links straight to Turn 1's REAL captured request!
  const followRes = await ctx.asPhone("/message", {
    method: "POST",
    body: { thread: "supervisor", text: "what's the status of the BB recorder?" }
  });
  assert.equal(followRes.status, 200);

  const afterFollow = await (await ctx.asPhone("/conversations/supervisor/messages?limit=30")).json();
  const followUser = afterFollow.messages.find((m) => m.role === "user" && m.text.includes("what's the status"));
  assert.equal(followUser.threadRootId, rootUser.id);
  assert.equal(followUser.autoLinkedThread, true);
  assert.ok(followUser.threadRequestId);
  assert.match(ctx.requests[1].turnContext, /Thread context — root/);
  assert.match(ctx.requests[1].turnContext, /auto-linked to matching request/);

  // Turn 3: in-thread reply sets inThreadOnly: true on both user & assistant
  const threadReplyRes = await ctx.asPhone("/message", {
    method: "POST",
    body: {
      thread: "supervisor",
      text: "Check the DMG checksum too",
      replyToMessageId: mainAsst.id,
      threadRootId: rootUser.id,
      inThreadOnly: true
    }
  });
  assert.equal(threadReplyRes.status, 200);
  const threadView = await (await ctx.asPhone(`/conversations/supervisor/messages?threadRootId=${rootUser.id}&limit=50`)).json();
  const inThreadUser = threadView.messages.find((m) => m.text.includes("DMG checksum"));
  assert.equal(inThreadUser.inThreadOnly, true);
  assert.equal(inThreadUser.threadRootId, rootUser.id);
  assert.match(ctx.requests[2].turnContext, /chatting inside this thread/);
});

test("requests-ledger consolidates follow-ups sharing threadRootId and exposes threadRootId", () => {
  const now = Date.parse("2026-12-22T20:00:00Z");
  const ledger = buildOwnerRequestsLedger({
    messages: [
      { id: "m1", role: "user", content: "Fix BB Recorder audio export", createdAt: "2026-12-20T10:00:00Z", metadata: { thread: "supervisor" } },
      { id: "m1a", role: "assistant", content: "Started audio export fix.", createdAt: "2026-12-20T10:01:00Z", metadata: { thread: "supervisor" } },
      { id: "m2", role: "user", content: "Any update on export?", createdAt: "2026-12-22T15:00:00Z", metadata: { thread: "supervisor", threadRootId: "m1", inThreadOnly: true } },
      { id: "m2a", role: "assistant", content: "Still verifying.", createdAt: "2026-12-22T15:01:00Z", metadata: { thread: "supervisor", threadRootId: "m1", inThreadOnly: true } }
    ],
    now
  });
  const rows = ledger.items ?? ledger.requests ?? [];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rootMessageId, "m1");
  assert.equal(rows[0].threadRootId, "m1");
  assert.equal(rows[0].turnCount, 2);
});
