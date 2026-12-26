import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BrowserSessionBroker } from "../src/coding/browser/broker.js";
import { rewriteSteelCdpUrl, validateSteelConfig, SteelCdpAdapter } from "../src/coding/browser/steel-adapter.js";
import { validateUpstreamBrowserUrl } from "../src/coding/browser/relay.js";
import { extractSignInMeta } from "../src/fleet/cards.js";
import { routeMainData } from "../src/main-data-router.js";

test("rewriteSteelCdpUrl maps container loopback port to mapped host port while preserving path/query", () => {
  assert.equal(
    rewriteSteelCdpUrl("ws://localhost:3000/", "http://127.0.0.1:3010"),
    "ws://127.0.0.1:3010/"
  );
  assert.equal(
    rewriteSteelCdpUrl("ws://127.0.0.1:3000/devtools/browser/abc?foo=1", "http://127.0.0.1:3010"),
    "ws://127.0.0.1:3010/devtools/browser/abc?foo=1"
  );
  // Non-loopback URLs are untouched so validateSteelConfig still rejects external hosts
  assert.equal(
    rewriteSteelCdpUrl("wss://connect.steel.dev/", "http://127.0.0.1:3010"),
    "wss://connect.steel.dev/"
  );
});

test("SteelCdpAdapter rewrites returned localhost:3000 ws URL and sets persistProfile only for owner_authorized", async () => {
  const seenBodies = [];
  let seenWsUrl = null;
  const adapter = new SteelCdpAdapter({
    baseUrl: "http://127.0.0.1:3010",
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith("/v1/sessions") && init.method === "POST") {
        seenBodies.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: "st_1", websocketUrl: "ws://localhost:3000/" })
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
    cdpFactory: async ({ wsUrl }) => {
      seenWsUrl = wsUrl;
      return { evaluate: async () => ({ value: "ok" }), close: async () => {} };
    }
  });

  const eph = await adapter.launchSession({ sessionId: "s1", kind: "ephemeral_qa" });
  assert.equal(seenWsUrl, "ws://127.0.0.1:3010/");
  assert.equal(seenBodies[0].persistProfile, false);
  await eph.close();

  const auth = await adapter.launchSession({ sessionId: "s2", kind: "owner_authorized" });
  assert.equal(seenBodies[1].persistProfile, true);
  await auth.close();
});

test("validateSteelConfig continues to forbid steel.dev cloud endpoints", () => {
  assert.throws(
    () => validateSteelConfig({ baseUrl: "https://api.steel.dev" }),
    /steel_cloud_forbidden|Steel Cloud/i
  );
});

test("validateUpstreamBrowserUrl allows loopback and Tailscale LAN hosts only", () => {
  assert.equal(validateUpstreamBrowserUrl("http://100.117.20.46:43210"), "http://100.117.20.46:43210");
  assert.equal(validateUpstreamBrowserUrl("http://127.0.0.1:43210"), "http://127.0.0.1:43210");
  assert.equal(validateUpstreamBrowserUrl("https://example.com"), null);
  assert.equal(validateUpstreamBrowserUrl("ftp://100.117.20.46:43210"), null);
});

test("extractSignInMeta flags CAPTCHA/Cloudflare/passkey/Slack/OpenAI/Anthropic/Goodreads walls with requiresBrowserTakeover", () => {
  const slack = extractSignInMeta({
    title: "Fix Slack marketplace submission",
    body: "Complete the Slack reCAPTCHA in the Paseo browser tab"
  });
  assert.ok(slack);
  assert.equal(slack.requiresBrowserTakeover, true);
  assert.equal(slack.url, "https://api.slack.com/apps");

  const openai = extractSignInMeta({
    title: "Verify publisher status",
    body: "Fresh Paseo browser tabs still show OpenAI authentication/Cloudflare verification"
  });
  assert.ok(openai);
  assert.equal(openai.requiresBrowserTakeover, true);
  assert.equal(openai.url, "https://platform.openai.com");

  const goodreads = extractSignInMeta({
    title: "Goodreads sign in",
    body: "Please sign in to the existing Goodreads account in the Goodreads Sign in tab"
  });
  assert.ok(goodreads);
  assert.equal(goodreads.requiresBrowserTakeover, true);
  assert.equal(goodreads.url, "https://www.goodreads.com/ap/signin");
});

test("routeMainData allows owner-bearer /coding/api/browser/* locally on fleetHost worker-only nodes and denies otherwise", () => {
  const pairing = { remote: "http://100.73.29.88:43210", workerOnly: true };
  const makeRes = () => {
    const out = { status: null, body: "" };
    return {
      out,
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead(code) { out.status = code; this.headersSent = true; },
      end(chunk) { out.body = String(chunk ?? ""); this.writableEnded = true; },
      destroy() { this.destroyed = true; }
    };
  };
  const req = { method: "POST", headers: {} };
  const url = new URL("http://100.117.20.46:43210/coding/api/browser/sessions");

  // fleetHost + ownerBearerAuthenticated -> handled locally (returns false)
  assert.equal(routeMainData(req, makeRes(), url, {
    pairing, fleetHost: true, ownerBearerAuthenticated: true, ownerAuthenticated: true
  }), false);

  // fleetHost = false -> refused with 403 worker-only-node
  const resNoFleet = makeRes();
  assert.equal(routeMainData(req, resNoFleet, url, {
    pairing, fleetHost: false, ownerBearerAuthenticated: true, ownerAuthenticated: true
  }), true);
  assert.equal(resNoFleet.out.status, 403);
  assert.match(resNoFleet.out.body, /worker-only-node/);

  // ownerBearerAuthenticated = false -> refused with 403 worker-only-node
  const resNoBearer = makeRes();
  assert.equal(routeMainData(req, resNoBearer, url, {
    pairing, fleetHost: true, ownerBearerAuthenticated: false, ownerAuthenticated: true
  }), true);
  assert.equal(resNoBearer.out.status, 403);
  assert.match(resNoBearer.out.body, /worker-only-node/);
});

test("BrowserSessionBroker uses steelAdapter when defaultEngine is 'steel' and preserves 'cdp' otherwise", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-steel-default-"));
  try {
    let steelCalls = 0;
    let cdpCalls = 0;
    const fakeSteel = {
      async launchSession() {
        steelCalls += 1;
        return {
          engineKind: "steel-cdp",
          getState: async () => ({ url: "https://example.com", title: "Steel" }),
          navigate: async () => ({}),
          snapshot: async () => ({ title: "Steel", url: "https://example.com" }),
          stopScreencast: async () => {},
          close: async () => {}
        };
      }
    };
    const fakeCdp = {
      async launchSession() {
        cdpCalls += 1;
        return {
          engineKind: "cdp",
          getState: async () => ({ url: "https://example.com", title: "CDP" }),
          navigate: async () => ({}),
          snapshot: async () => ({ title: "CDP", url: "https://example.com" }),
          stopScreencast: async () => {},
          close: async () => {}
        };
      }
    };

    const steelBroker = new BrowserSessionBroker({ dataDir: dir, engine: fakeCdp, steelAdapter: fakeSteel, defaultEngine: "steel" });
    const s1 = await steelBroker.openSession({ initialUrl: "https://example.com" });
    assert.equal(s1.engineKind, "steel-cdp");
    assert.equal(steelCalls, 1);
    assert.equal(cdpCalls, 0);
    await steelBroker.closeSession(s1.sessionId);

    const cdpBroker = new BrowserSessionBroker({ dataDir: dir, engine: fakeCdp, steelAdapter: fakeSteel });
    const s2 = await cdpBroker.openSession({ initialUrl: "https://example.com" });
    assert.equal(s2.engineKind, "cdp");
    assert.equal(cdpCalls, 1);
    await cdpBroker.closeSession(s2.sessionId);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
