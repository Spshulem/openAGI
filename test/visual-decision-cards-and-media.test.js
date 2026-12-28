import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildDecisionView } from "../src/fleet/decision-view.js";
import { appendSharedThreadMessages, normalizeDecisionCards, sharedThreadHistory } from "../src/shared-conversations.js";
import { PROGRESSIVE_CORE_TOOL_NAMES, ToolRegistry, resolveApprovalTtlMs } from "../src/tool-registry.js";
import { captureWebsiteScreenshotBuffer, probeWebsiteAuthWall, registerFleetTools } from "../src/fleet/tools.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { RemoteFleetSupervisor, isFleetCapabilityRequest } from "../src/fleet/remote.js";
import { auditOpenPrs } from "../src/fleet/pr-audit.js";
import { MediaStore } from "../src/media-store.js";
import { extractTurnDecisionCards } from "../src/agent-host.js";
import { FileBackedAgentStore } from "../src/agent-store.js";

test("extractDecisionMedia accepts Hub /api/media paths, GitHub user-attachments without extension, videos, and pairs Before/After", () => {
  const beforeUrl = "/api/media/med_0123456789abcdef01234567";
  const afterUrl = "https://github.com/user-attachments/assets/a1b2c3d4-e5f6-7890-abcd-ef1234567890";
  const videoUrl = "https://cdn.example.com/sales-v2-1.mp4";
  const view = buildDecisionView({
    itemName: "Homepage redesign PR #358",
    agentTexts: [`![Before: old hero](${beforeUrl})\n![After: new hero](${afterUrl})\nDemo: ${videoUrl}`]
  });
  const media = view.media ?? [];
  assert.equal(media.length, 3, JSON.stringify(media));
  assert.equal(media[0].kind, "before");
  assert.equal(media[0].url, beforeUrl);
  assert.equal(media[0].pairGroupId, "before-after-1");
  assert.equal(media[1].kind, "after");
  assert.equal(media[1].url, afterUrl);
  assert.equal(media[1].pairGroupId, "before-after-1");
  assert.equal(media[2].kind, "video");
  assert.equal(media[2].url, videoUrl);
});

test("normalizeDecisionCards sanitizes, clamps, drops invalid entries, and round-trips through shared-conversations", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-dc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new FileBackedAgentStore({ dir });

  const normalized = normalizeDecisionCards([
    { title: "   " },
    {
      id: "peec-swap",
      title: "Swap 6 Peec questions",
      summary: "No-cost question swap to measure AI answer visibility.",
      kind: "before_after",
      before: { label: "Current", points: ["6 low-value questions", "Missing 8 competitors"] },
      after: { label: "After Approve", points: ["6 knowledge-base questions", "Adds Guru, Slite, Glean, Notion"] },
      badges: [{ label: "Cost: $0", tone: "good" }, { label: "Reversible", tone: "invalid-tone" }],
      recommendation: "Approve the swap",
      media: [{ url: "/api/media/med_abcdef0123456789abcd", kind: "screenshot", label: "Peec preview" }],
      targetThreadKey: "paseo:srv_1.seo",
      options: [
        { label: "Approve swap", reply: "yes 85", style: "primary" },
        { label: "Drop bad", reply: "" }
      ]
    },
    {
      id: "el-key",
      title: "Provide ElevenLabs API key",
      kind: "secret_request",
      targetThreadKey: "paseo:srv_1.sales",
      envName: "ELEVENLABS_API_KEY"
    },
    {
      id: "bad-env",
      title: "Ignore bad envName",
      kind: "secret_request",
      envName: "BAD; rm -rf /"
    }
  ]);

  assert.equal(normalized.length, 3);
  assert.equal(normalized[0].badges.length, 2);
  assert.equal(normalized[0].badges[1].tone, "neutral");
  assert.equal(normalized[0].options.length, 1);
  assert.equal(normalized[1].envName, "ELEVENLABS_API_KEY");
  assert.equal(normalized[2].envName, undefined);

  appendSharedThreadMessages(store, "supervisor", {
    messages: [{ id: "msg_dc_1", role: "assistant", text: "Two decisions need your call.", decisionCards: normalized }]
  });
  const hist = sharedThreadHistory(store, "supervisor", { limit: 10 });
  const projected = hist.messages.find((m) => m.id === "msg_dc_1");
  assert.ok(projected);
  assert.equal(projected.decisionCards.length, 3);
  assert.equal(projected.decisionCards[0].id, "peec-swap");
  assert.deepEqual(projected.decisionCards[0].after.points, ["6 knowledge-base questions", "Adds Guru, Slite, Glean, Notion"]);
});

test("fleet_screen decision_cards mode is progressive-core advertised and projected by extractTurnDecisionCards without adding a top-level tool", async () => {
  assert.equal(PROGRESSIVE_CORE_TOOL_NAMES.has("fleet_screen"), true);
  assert.equal(PROGRESSIVE_CORE_TOOL_NAMES.has("present_decision_cards"), false);
  const registry = new ToolRegistry();
  registerFleetTools(registry, {
    config: { mode: "auto", paseo: { enabled: true } },
    store: { openQuestions: () => [], preferences: () => ({}) },
    getState: () => ({ questions: [], snapshot: { threads: [] }, preferences: {} }),
    screenThread: async () => ({})
  });
  const inv = await registry.invoke("fleet_screen", {
    mode: "decision_cards",
    cards: [{
      id: "card-1",
      title: "Approve Sales v2.1 recut",
      kind: "approval",
      before: { points: ["Old narration"] },
      after: { points: ["Spencer voice + new visuals"] },
      options: [{ label: "Approve 97", reply: "yes 97", style: "primary" }]
    }]
  });
  assert.equal(inv.ok, true);
  assert.equal(inv.result.mode, "decision_cards");
  assert.equal(inv.result.count, 1);
  assert.match(inv.result.presentationRule, /Unified Brief Contract/i);
  assert.match(inv.result.presentationRule, /2-3 line executive pulse/i);
  assert.match(inv.result.presentationRule, /CompiledDecision/i);
  assert.doesNotMatch(inv.result.presentationRule, /350 characters/i);

  const extracted = extractTurnDecisionCards([{ name: "fleet_screen", result: inv }]);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].id, "card-1");
  assert.equal(extracted[0].options[0].reply, "yes 97");
});

test("fleet_screen website mode falls back to supervisor.captureWebsiteScreenshot when local Chromium is missing", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-media-fb-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mediaStore = new MediaStore({ dataDir: dir });
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const calls = [];
  const registry = new ToolRegistry();
  registerFleetTools(registry, {
    config: { mode: "auto", paseo: { enabled: true } },
    store: { openQuestions: () => [], preferences: () => ({}) },
    getState: () => ({ questions: [], snapshot: { threads: [] }, preferences: {} }),
    screenThread: async () => ({}),
    captureWebsiteScreenshot: async (url, dims) => {
      calls.push({ url, dims });
      return fakePng;
    }
  }, { mediaStore, hasLocalChromium: () => false });

  const inv = await registry.invoke("fleet_screen", {
    mode: "website",
    url: "https://buildbetter.ai/pricing",
    label: "Live pricing",
    kind: "before",
    pairGroupId: "before-after-1"
  }, {});

  assert.equal(inv.ok, true);
  assert.equal(inv.result.mode, "website");
  assert.match(inv.result.url, /^\/api\/media\/med_/);
  assert.equal(inv.result.kind, "before");
  assert.equal(inv.result.pairGroupId, "before-after-1");
  assert.deepEqual(calls, [{ url: "https://buildbetter.ai/pricing", dims: { width: 1440, height: 900 } }]);
});

test("POST /fleet/api/screen/website enforces SSRF checks, clamps dimensions, and RemoteFleetSupervisor decodes PNG buffer", async () => {
  assert.equal(isFleetCapabilityRequest("POST", "/fleet/api/screen/website"), true);
  assert.equal(isFleetCapabilityRequest("GET", "/fleet/api/screen/website"), true);

  const fakePng = Buffer.from("fake-png-bytes");
  const seen = [];
  const route = createFleetRoute({
    supervisor: { getState: () => ({}) },
    captureWebsiteScreenshot: async (url, opts) => {
      seen.push({ url, opts });
      return fakePng;
    }
  });

  const badPrivate = await route("POST", "/fleet/api/screen/website", new URL("http://localhost/fleet/api/screen/website"), async () => ({ url: "http://169.254.169.254/latest/meta-data" }));
  assert.equal(badPrivate.status, 400);

  const badLan = await route("POST", "/fleet/api/screen/website", new URL("http://localhost/fleet/api/screen/website"), async () => ({ url: "http://10.0.0.5/internal" }));
  assert.equal(badLan.status, 400);

  const badScheme = await route("POST", "/fleet/api/screen/website", new URL("http://localhost/fleet/api/screen/website"), async () => ({ url: "file:///etc/passwd" }));
  assert.equal(badScheme.status, 400);

  const good = await route("POST", "/fleet/api/screen/website", new URL("http://localhost/fleet/api/screen/website"), async () => ({ url: "https://buildbetter.ai", width: 9999, height: 100 }));
  assert.equal(good.status, 200);
  assert.equal(good.body.ok, true);
  assert.equal(good.body.mimeType, "image/png");
  assert.equal(good.body.width, 2560);
  assert.equal(good.body.height, 320);
  assert.equal(good.body.base64, fakePng.toString("base64"));
  assert.equal(seen[0].url, "https://buildbetter.ai/");

  const remote = new RemoteFleetSupervisor({ runtime: null, nodeId: "node_test" });
  let dispatched = null;
  remote.request = async (method, reqPath, body) => {
    dispatched = { method, reqPath, body };
    return { ok: true, mimeType: "image/png", width: 1440, height: 900, base64: fakePng.toString("base64") };
  };
  const buf = await remote.captureWebsiteScreenshot("https://buildbetter.ai", { width: 1440, height: 900 });
  assert.equal(Buffer.isBuffer(buf), true);
  assert.deepEqual(buf, fakePng);
  assert.deepEqual(dispatched, {
    method: "POST",
    reqPath: "/fleet/api/screen/website",
    body: { url: "https://buildbetter.ai", width: 1440, height: 900 }
  });
});

test("auditOpenPrs resolves unambiguous bare repo slugs against known fleet repos and rejects ambiguous ones", async () => {
  const seenArgs = [];
  const supervisor = {
    getState: () => ({
      snapshot: {
        threads: [
          { key: "paseo:srv_1.web", repo: "buildbetter-app/bb-website", prRefs: [] },
          { key: "paseo:srv_1.a", repo: "org-a/shared", prRefs: [] },
          { key: "paseo:srv_1.b", repo: "org-b/shared", prRefs: [] }
        ]
      }
    })
  };
  const run = async (_bin, args) => {
    seenArgs.push(args);
    return {
      code: 0,
      stdout: JSON.stringify({
        data: {
          search: {
            issueCount: 0,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: []
          }
        }
      }),
      stderr: ""
    };
  };

  const res = await auditOpenPrs(supervisor, { repo: "bb-website", run, refresh: true });
  assert.equal(res.scope, "repo");
  const joined = JSON.stringify(seenArgs);
  assert.match(joined, /repo:buildbetter-app\/bb-website/);

  await assert.rejects(
    () => auditOpenPrs(supervisor, { repo: "shared", run, refresh: true }),
    /Pass repo as 'owner\/name'/
  );
  await assert.rejects(
    () => auditOpenPrs(supervisor, { repo: "unknown-repo", run, refresh: true }),
    /Pass repo as 'owner\/name'/
  );
});

test("captureWebsiteScreenshotBuffer retries once on transient ERR_NETWORK_CHANGED and does not retry non-transient errors", async () => {
  const png = Buffer.from("retry-ok-png");
  let transientCalls = 0;
  const recovered = await captureWebsiteScreenshotBuffer("https://buildbetter.ai", {
    retryDelayMs: 0,
    attemptCapture: async () => {
      transientCalls++;
      if (transientCalls === 1) throw new Error("Page load failed: net::ERR_NETWORK_CHANGED");
      return png;
    }
  });
  assert.equal(transientCalls, 2);
  assert.deepEqual(recovered, png);

  let nonTransientCalls = 0;
  await assert.rejects(
    () => captureWebsiteScreenshotBuffer("https://buildbetter.ai", {
      retryDelayMs: 0,
      attemptCapture: async () => {
        nonTransientCalls++;
        throw new Error("No local Chromium binary found for headless website screenshots.");
      }
    }),
    /No local Chromium binary found/
  );
  assert.equal(nonTransientCalls, 1);
});

test("POST /fleet/api/screen/website delegates to supervisor.captureWebsiteScreenshot when local Chromium is missing", async () => {
  const relayPng = Buffer.from("relayed-png-bytes");
  const relayCalls = [];
  const route = createFleetRoute({
    supervisor: {
      getState: () => ({}),
      captureWebsiteScreenshot: async (url, dims) => {
        relayCalls.push({ url, dims });
        return relayPng;
      }
    },
    captureWebsiteScreenshot: async () => {
      throw new Error("No local Chromium binary found for headless website screenshots.");
    }
  });

  const res = await route(
    "POST",
    "/fleet/api/screen/website",
    new URL("http://localhost/fleet/api/screen/website"),
    async () => ({ url: "https://buildbetter.ai", width: 1440, height: 900 })
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.mimeType, "image/png");
  assert.equal(res.body.width, 1440);
  assert.equal(res.body.height, 900);
  assert.equal(res.body.base64, relayPng.toString("base64"));
  assert.deepEqual(relayCalls, [{ url: "https://buildbetter.ai/", dims: { width: 1440, height: 900 } }]);
});

test("extractTurnDecisionCards auto-synthesizes one-click approval cards and skips codes already covered", () => {
  const cards = extractTurnDecisionCards([
    {
      name: "fleet_act_card",
      result: {
        ok: true,
        result: {
          status: "awaiting_owner_confirmation",
          code: "61",
          summary: "Approve Sales v2.1 recut on card fq_02d7",
          say: "Say 'yes 61' to drop BoB and re-record narration."
        }
      }
    },
    {
      name: "fleet_send_message",
      result: {
        ok: true,
        result: {
          status: "awaiting_confirmation",
          code: "72",
          summary: "Send weekly changelog video scoping prompt",
          message: "Queued for owner approval (code 72)."
        }
      }
    },
    {
      name: "fleet_screen",
      result: {
        ok: true,
        result: {
          mode: "decision_cards",
          cards: [{
            id: "explicit-72",
            title: "Weekly changelog video scoping",
            kind: "approval",
            options: [{ label: "Send scoping", reply: "yes 72", style: "primary" }]
          }]
        }
      }
    }
  ]);
  assert.equal(cards.length, 2);
  assert.equal(cards[0].id, "explicit-72");
  assert.equal(cards[1].id, "approval-61");
  assert.equal(cards[1].kind, "approval");
  assert.deepEqual(cards[1].options.map((o) => o.reply), ["yes 61", "no 61"]);
});

test("fleet_act_card and fleet_batch_cards use no-clock-expiry (approvalTtlMs === 0) with live state validation", () => {
  const registry = new ToolRegistry();
  registerFleetTools(registry, {
    config: { mode: "auto", paseo: { enabled: true } },
    store: { openQuestions: () => [], preferences: () => ({}) },
    getState: () => ({ questions: [], snapshot: { threads: [] }, preferences: {} }),
    actCard: async () => ({ ok: true }),
    batchActCards: async () => ({ ok: true })
  });
  const actCard = registry.get("fleet_act_card");
  const batchCards = registry.get("fleet_batch_cards");

  assert.equal(actCard.approvalTtlMs, 0);
  assert.equal(batchCards.approvalTtlMs, 0);
  assert.equal(resolveApprovalTtlMs(actCard, { op: "primary", actionLabel: "drop BoB; re-record all" }), 0);
  assert.equal(resolveApprovalTtlMs(actCard, { op: "merge", actionLabel: "Merge PR #366" }), 0);
  assert.equal(resolveApprovalTtlMs(batchCards, { op: "dismiss" }), 0);
  assert.equal(typeof actCard.approvalStillValid, "function");
  assert.equal(typeof batchCards.approvalStillValid, "function");
});

test("extractTurnDecisionCards synthesizes a fresh re-confirm card when a spoken approval is reraised", () => {
  const cards = extractTurnDecisionCards([], [{
    code: "61",
    summary: "Approve Sales v2.1 recut",
    status: "not run: Sales v2.1 has a new agent reply since this was asked, so nothing ran. Nothing was sent or started. A fresh approval is waiting (code 88); approve it to send.",
    reraised: { actionId: "act_new", code: "88" }
  }]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, "approval-88");
  assert.equal(cards[0].kind, "approval");
  assert.deepEqual(cards[0].options.map((o) => o.reply), ["yes 88", "no 88"]);
  assert.match(cards[0].summary, /new agent reply/i);
});

test("probeWebsiteAuthWall flags Vercel SSO redirects and auth challenges while allowing public redirects", async () => {
  const mkHeaders = (obj) => ({ get: (k) => obj[String(k).toLowerCase()] ?? null });
  const ssoProbe = await probeWebsiteAuthWall("https://bb-website-git-hero.vercel.app/", {
    fetchImpl: async () => ({
      status: 302,
      headers: mkHeaders({ location: "https://vercel.com/sso-api?url=https%3A%2F%2Fbb-website-git-hero.vercel.app%2F" })
    })
  });
  assert.equal(ssoProbe.blocked, true);
  assert.equal(ssoProbe.status, 302);
  assert.match(ssoProbe.reason, /vercel\.com/i);

  const auth401 = await probeWebsiteAuthWall("https://protected.example.com/", {
    fetchImpl: async () => ({ status: 401, headers: mkHeaders({ server: "Vercel" }) })
  });
  assert.equal(auth401.blocked, true);
  assert.equal(auth401.status, 401);

  const publicRedirect = await probeWebsiteAuthWall("https://buildbetter.ai/", {
    fetchImpl: async () => ({ status: 307, headers: mkHeaders({ location: "https://www.buildbetter.ai/" }) })
  });
  assert.equal(publicRedirect.blocked, false);

  const publicOk = await probeWebsiteAuthWall("https://www.buildbetter.ai/", {
    fetchImpl: async () => ({ status: 200, headers: mkHeaders({}) })
  });
  assert.equal(publicOk.blocked, false);
});

test("fleet_screen website mode fast-fails on authWall without capturing or storing media", async () => {
  let captureCalls = 0;
  let saveCalls = 0;
  const registry = new ToolRegistry();
  registerFleetTools(
    registry,
    {
      config: { mode: "auto", paseo: { enabled: true } },
      store: { openQuestions: () => [], preferences: () => ({}) },
      getState: () => ({ questions: [], snapshot: { threads: [] }, preferences: {} }),
      screenThread: async () => ({})
    },
    {
      mediaStore: {
        saveBuffer: () => { saveCalls += 1; return { id: "med_nope", url: "/api/media/med_nope" }; }
      },
      probeWebsiteAuthWall: async () => ({
        blocked: true,
        status: 302,
        redirectUrl: "https://vercel.com/sso-api?url=x",
        host: "vercel.com",
        reason: "HTTP 302 → vercel.com"
      }),
      captureWebsiteScreenshot: async () => { captureCalls += 1; return Buffer.from("nope"); }
    }
  );
  const res = await registry.invoke("fleet_screen", {
    mode: "website",
    url: "https://bb-website-git-hero.vercel.app/"
  });
  assert.equal(res.ok, true);
  assert.equal(res.result.ok, false);
  assert.equal(res.result.authWall, true);
  assert.equal(captureCalls, 0);
  assert.equal(saveCalls, 0);
});
