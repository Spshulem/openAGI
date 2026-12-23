import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createNodeRelayServer } from "../src/node-server.js";

function makeTestEnv() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  return {
    APNS_KEY_P8: pem,
    APNS_KEY_ID: "TESTKEY123",
    APNS_TEAM_ID: "TESTTEAM12",
    BUNDLE_ID: "com.spencershulem.openagi",
    PASS_KEY: crypto.randomBytes(32).toString("base64url"),
  };
}

test("node-server handles health, register, send (mocked APNs), and unregister revocation", async (t) => {
  const env = makeTestEnv();
  const apnsCalls = [];
  const origFetch = globalThis.fetch;
  const mockApnsFetch = async (url, init) => {
    apnsCalls.push({ url: String(url), method: init?.method || "GET", headers: init?.headers });
    return {
      status: 200,
      ok: true,
      headers: new Headers({ "apns-id": "test-apns-id" }),
      text: async () => "",
    };
  };

  const srv = createNodeRelayServer({ env, port: 0, host: "127.0.0.1", apnsFetch: mockApnsFetch });
  const addr = await srv.start();
  t.after(async () => {
    await srv.close();
  });
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Use the saved real fetch to hit our local HTTP server.
  const healthRes = await origFetch(`${baseUrl}/v1/health`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { ok: true });

  const regRes = await origFetch(`${baseUrl}/v1/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceToken: "aa".repeat(32), env: "production" }),
  });
  assert.equal(regRes.status, 200);
  const { pass } = await regRes.json();
  assert.ok(typeof pass === "string" && pass.startsWith("p1."));

  const sendRes = await origFetch(`${baseUrl}/v1/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      pass,
      type: "alert",
      sealed: "v1.AAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA",
    }),
  });
  assert.equal(sendRes.status, 200);
  assert.deepEqual(await sendRes.json(), { ok: true, apnsId: "test-apns-id" });
  assert.equal(apnsCalls.length, 1);
  assert.match(apnsCalls[0].url, /^https:\/\/api\.push\.apple\.com\/3\/device\/aa/);

  const unregRes = await origFetch(`${baseUrl}/v1/unregister`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pass }),
  });
  assert.equal(unregRes.status, 200);
  assert.deepEqual(await unregRes.json(), { ok: true });

  const revokedRes = await origFetch(`${baseUrl}/v1/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      pass,
      type: "alert",
      sealed: "v1.AAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA",
    }),
  });
  assert.equal(revokedRes.status, 400);
  assert.deepEqual(await revokedRes.json(), { ok: false, error: "pass_revoked" });
});
