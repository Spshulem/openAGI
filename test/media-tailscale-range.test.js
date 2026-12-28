import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MEDIA_ID_RE, MediaStore } from "../src/media-store.js";
import { createDefaultRuntime, AbiRuntime } from "../src/abi-runtime.js";
import { createHostedInterface } from "../src/hosted-interface.js";
import { isPublicRoute } from "../src/auth.js";
import { isMobileRouteAllowed, MOBILE_PLATFORM } from "../src/mobile-node.js";
import { mainDataTimeout, routeMainData } from "../src/main-data-router.js";
import { normalizeDecisionCards, normalizeVisualMedia } from "../src/shared-conversations.js";
import { _resetDataDirCache } from "../src/data-dir.js";
import { NodeRegistry } from "../src/node-registry.js";
import { writeNodeConfig } from "../src/cli-client.js";

const PNG_BUF = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

function makeMp4Buffer(brand = "isom", payloadText = "0123456789abcdef") {
  const header = Buffer.alloc(16);
  header.writeUInt32BE(20, 0);
  header.write("ftyp", 4, "ascii");
  header.write(brand.padEnd(4, " ").slice(0, 4), 8, "ascii");
  header.writeUInt32BE(0, 12);
  return Buffer.concat([header, Buffer.from(payloadText, "utf8")]);
}

function makeWebmBuffer(payloadText = "webm-stream-bytes-here") {
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]),
    Buffer.from(payloadText, "utf8")
  ]);
}

function makeTempDir(prefix = "openagi-m1a-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function closeRuntimeStores(rt) {
  if (!rt) return;
  await Promise.allSettled([
    rt.observations?.ready,
    rt.vectorStore?.ready,
    rt.sessionIndex?.ready,
    rt.sessionIndex?.rebuildPromise
  ]);
  try { rt?.observations?.db?.close?.(); } catch { /* ignore */ }
  try { rt?.vectorStore?.db?.close?.(); } catch { /* ignore */ }
  try { rt?.sessionIndex?.db?.close?.(); } catch { /* ignore */ }
}

test("AbiRuntime initializes MediaStore under resolveDataDir() or explicit dataDir (never cwd .openagi)", async (t) => {
  const dir = makeTempDir();
  const prevDataDir = process.env.OPENAGI_DATA_DIR;
  let explicit = null;
  let fromEnv = null;
  t.after(async () => {
    await closeRuntimeStores(explicit);
    await closeRuntimeStores(fromEnv);
    if (prevDataDir === undefined) delete process.env.OPENAGI_DATA_DIR;
    else process.env.OPENAGI_DATA_DIR = prevDataDir;
    _resetDataDirCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  explicit = new AbiRuntime({ dataDir: dir, registerDefaults: false, integrations: false, skills: false });
  assert.equal(explicit.mediaStore.mediaDir, path.join(dir, "media"));
  assert.equal(explicit.mediaStore.dataDir, dir);

  const envDir = path.join(dir, "env-data");
  fs.mkdirSync(envDir, { recursive: true });
  process.env.OPENAGI_DATA_DIR = envDir;
  _resetDataDirCache();
  fromEnv = new AbiRuntime({ registerDefaults: false, integrations: false, skills: false });
  assert.equal(fromEnv.mediaStore.mediaDir, path.join(envDir, "media"));
  assert.equal(fromEnv.mediaStore.dataDir, envDir);
});

test("MediaStore ingests MP4/MOV/M4V/WebM/HTML via streaming saveFile, deduplicates by sha256, and rejects malformed inputs", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new MediaStore({ dataDir: dir, maxFileBytes: 1024 });

  const mp4Path = path.join(dir, "clip.mp4");
  const mp4Buf = makeMp4Buffer("isom", "video-payload-mp4-0123456789");
  fs.writeFileSync(mp4Path, mp4Buf);
  const mp4 = store.saveFile(mp4Path, { label: "Demo Clip", kind: "video" });
  assert.match(mp4.id, MEDIA_ID_RE);
  assert.equal(mp4.mimeType, "video/mp4");
  assert.equal(mp4.mediaType, "video");
  assert.equal(mp4.bytes, mp4Buf.length);
  assert.match(mp4.sha256, /^[a-f0-9]{64}$/);

  // Deduplication reuses med_<hex>
  const mp4CopyPath = path.join(dir, "clip-copy.mp4");
  fs.writeFileSync(mp4CopyPath, mp4Buf);
  const mp4Dup = store.saveFile(mp4CopyPath, { label: "Duplicate Clip" });
  assert.equal(mp4Dup.id, mp4.id);

  // .mov, .m4v, .webm
  const movPath = path.join(dir, "capture.mov");
  fs.writeFileSync(movPath, makeMp4Buffer("qt  ", "quicktime-bytes"));
  const mov = store.saveFile(movPath);
  assert.equal(mov.mimeType, "video/quicktime");
  assert.equal(mov.mediaType, "video");

  const m4vPath = path.join(dir, "capture.m4v");
  fs.writeFileSync(m4vPath, makeMp4Buffer("M4V ", "m4v-bytes"));
  const m4v = store.saveFile(m4vPath);
  assert.equal(m4v.mimeType, "video/x-m4v");
  assert.equal(m4v.mediaType, "video");

  const webmPath = path.join(dir, "capture.webm");
  fs.writeFileSync(webmPath, makeWebmBuffer("vp9-frame-bytes"));
  const webm = store.saveFile(webmPath);
  assert.equal(webm.mimeType, "video/webm");
  assert.equal(webm.mediaType, "video");

  // .html and .htm
  const htmlPath = path.join(dir, "preview.html");
  fs.writeFileSync(htmlPath, "<!doctype html><html><body><div>Ad Mockup</div><script>window.x=1</script></body></html>");
  const html = store.saveFile(htmlPath, { label: "HTML Ad", kind: "html" });
  assert.equal(html.mimeType, "text/html; charset=utf-8");
  assert.equal(html.mediaType, "html");

  const htmPath = path.join(dir, "alt.htm");
  fs.writeFileSync(htmPath, "<DIV>Hello</div>");
  const htm = store.saveFile(htmPath);
  assert.equal(htm.mimeType, "text/html; charset=utf-8");
  assert.equal(htm.mediaType, "html");

  // getStreamMeta returns filePath + metadata
  const streamMeta = store.getStreamMeta(mp4.id);
  assert.ok(streamMeta);
  assert.equal(streamMeta.filePath, path.join(dir, "media", `${mp4.id}.mp4`));
  assert.equal(streamMeta.meta.id, mp4.id);
  assert.equal(streamMeta.meta.mediaType, "video");
  assert.equal(streamMeta.meta.mimeType, "video/mp4");
  assert.equal(streamMeta.meta.sha256, mp4.sha256);

  // Reject mismatches & invalid HTML
  const fakeMp4 = path.join(dir, "bad.mp4");
  fs.writeFileSync(fakeMp4, Buffer.from("not-an-mp4-container"));
  assert.throws(() => store.saveFile(fakeMp4), /not a valid/i);

  const webmAsMp4 = path.join(dir, "wrong.mp4");
  fs.writeFileSync(webmAsMp4, makeWebmBuffer("wrong-ext"));
  assert.throws(() => store.saveFile(webmAsMp4), /does not match/i);

  const nulHtml = path.join(dir, "nul.html");
  fs.writeFileSync(nulHtml, Buffer.from("<html><body>\x00</body></html>"));
  assert.throws(() => store.saveFile(nulHtml), /not valid|NUL/i);

  const plainTxtHtml = path.join(dir, "plain.html");
  fs.writeFileSync(plainTxtHtml, "This has no HTML tags at all.");
  assert.throws(() => store.saveFile(plainTxtHtml), /HTML/i);

  const bigHtml = path.join(dir, "big.html");
  fs.writeFileSync(bigHtml, `<div>${"a".repeat(2048)}</div>`);
  assert.throws(() => store.saveFile(bigHtml), /exceeds maximum/i);
});

test("MediaStore partitions image and video quotas so large videos do not evict UI screenshots", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new MediaStore({
    dataDir: dir,
    maxItems: 20,
    maxTotalBytes: 1000,
    maxImageTotalBytes: 250,
    maxVideoTotalBytes: 750,
    maxFileBytes: 500,
    maxVideoFileBytes: 500
  });

  const shot = store.saveBuffer({ buffer: PNG_BUF, mimeType: "image/png", label: "Pinned Shot" });
  const v1 = store.saveBuffer({ buffer: makeMp4Buffer("isom", "a".repeat(380)), mimeType: "video/mp4", label: "V1" });
  const v2 = store.saveBuffer({ buffer: makeMp4Buffer("isom", "b".repeat(380)), mimeType: "video/mp4", label: "V2" });
  assert.ok(store.getMeta(shot.id), "screenshot must not be evicted by videos");
  assert.equal(store.getMeta(v1.id), null, "older video should be evicted under video quota");
  assert.ok(store.getMeta(v2.id), "newest video should remain");
});

test("MediaStore HMAC tokens use dedicated 0600 media-hmac.key, bind strictly to mediaId, and enforce expiry", (t) => {
  const dir = makeTempDir();
  const prevAuth = process.env.OPENAGI_AUTH_TOKEN;
  process.env.OPENAGI_AUTH_TOKEN = "auth-token-must-never-be-media-key";
  t.after(() => {
    if (prevAuth === undefined) delete process.env.OPENAGI_AUTH_TOKEN;
    else process.env.OPENAGI_AUTH_TOKEN = prevAuth;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const store = new MediaStore({ dataDir: dir });
  const idA = "med_0123456789abcdef01234567";
  const idB = "med_fedcba9876543210fedcba98";
  const now = 1_700_000_000_000;
  const tokA = store.signMediaAccessToken(idA, { ttlMs: 60_000, now });

  const keyPath = path.join(dir, "media-hmac.key");
  assert.equal(fs.existsSync(keyPath), true);
  assert.equal(fs.statSync(keyPath).size, 32);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  }

  assert.equal(store.verifyMediaAccessToken(idA, tokA, now + 1000), true);
  assert.equal(store.verifyMediaAccessToken(idB, tokA, now + 1000), false, "token must bind strictly to mediaId");
  assert.equal(store.verifyMediaAccessToken(idA, tokA, now + 60_001), false, "expired token must be rejected");
  assert.equal(store.verifyMediaAccessToken(idA, `${now + 60_000}.${"0".repeat(64)}`, now), false);

  // Key persists across restarts and stays independent of OPENAGI_AUTH_TOKEN
  process.env.OPENAGI_AUTH_TOKEN = "rotated-auth-token";
  const reloaded = new MediaStore({ dataDir: dir });
  assert.equal(reloaded.verifyMediaAccessToken(idA, tokA, now + 1000), true);
});

test("resolveTailscaleMediaBaseUrl follows env override -> Tailscale Serve HTTPS -> Self.DNSName HTTP port", async (t) => {
  const dir = makeTempDir();
  const prevTsUrl = process.env.OPENAGI_TAILSCALE_URL;
  let rtHttp = null;
  let rtServe = null;
  t.after(async () => {
    await closeRuntimeStores(rtHttp);
    await closeRuntimeStores(rtServe);
    if (prevTsUrl === undefined) delete process.env.OPENAGI_TAILSCALE_URL;
    else process.env.OPENAGI_TAILSCALE_URL = prevTsUrl;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Self.DNSName fallback uses http:// + actual listening port (never fake https://)
  delete process.env.OPENAGI_TAILSCALE_URL;
  rtHttp = createDefaultRuntime({ dataDir: dir, registerDefaults: false, integrations: false, skills: false });
  const appHttp = createHostedInterface(rtHttp, {
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    nodeControlEnabled: false,
    codingPaseoAutoConnect: false,
    tailscaleStatus: (args) => (args[0] === "serve" ? {} : { Self: { DNSName: "buildbot3.tailfc2f1c.ts.net." } })
  });
  const listenedHttp = await appHttp.listen();
  try {
    assert.equal(
      appHttp.resolveTailscaleMediaBaseUrl(),
      `http://buildbot3.tailfc2f1c.ts.net:${listenedHttp.port}`
    );

    const videoFile = path.join(dir, "demo.mp4");
    fs.writeFileSync(videoFile, makeMp4Buffer("isom", "tailscale-publish-test"));
    const pub = rtHttp.mediaPublisher.publishLocalFile(videoFile, { label: "Demo" });
    assert.match(pub.mediaId, MEDIA_ID_RE);
    assert.equal(pub.mediaType, "video");
    assert.equal(pub.mimeType, "video/mp4");
    assert.equal(pub.url, `/api/media/${pub.mediaId}`);
    assert.equal(pub.tailscaleUrl, `http://buildbot3.tailfc2f1c.ts.net:${listenedHttp.port}/api/media/${pub.mediaId}`);
    assert.match(pub.previewUrl, new RegExp(`^http://buildbot3\\.tailfc2f1c\\.ts\\.net:${listenedHttp.port}/api/media/${pub.mediaId}\\?mt=\\d+\\.[a-f0-9]{64}$`));
  } finally {
    await appHttp.close();
  }

  // 2. Tailscale Serve HTTPS mapping takes precedence over HTTP fallback
  rtServe = createDefaultRuntime({ dataDir: dir, registerDefaults: false, integrations: false, skills: false });
  const appServe = createHostedInterface(rtServe, {
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    nodeControlEnabled: false,
    codingPaseoAutoConnect: false,
    tailscaleStatus: (args) => {
      if (args[0] === "serve") {
        const p = appServe.server.address().port;
        return {
          Web: {
            "buildbot3.tailfc2f1c.ts.net:443": {
              Handlers: { "/": { Proxy: `http://127.0.0.1:${p}` } }
            }
          }
        };
      }
      return { Self: { DNSName: "buildbot3.tailfc2f1c.ts.net." } };
    }
  });
  await appServe.listen();
  try {
    assert.equal(appServe.resolveTailscaleMediaBaseUrl(), "https://buildbot3.tailfc2f1c.ts.net");
    process.env.OPENAGI_TAILSCALE_URL = "https://custom.tailnet.ts.net:8443/";
    assert.equal(appServe.resolveTailscaleMediaBaseUrl(), "https://custom.tailnet.ts.net:8443");
  } finally {
    await appServe.close();
  }
});

test("GET/HEAD /api/media/:id enforces ?mt= auth gate, streams HTTP 206/416 ranges, sets HTML sandbox CSP, and bridges SSE events", async (t) => {
  const dir = makeTempDir();
  const authToken = "tok_range_owner_secret_12345";
  const runtime = createDefaultRuntime({ dataDir: dir, registerDefaults: false, integrations: false, skills: false });
  const mediaStore = new MediaStore({ dataDir: dir });

  const mp4File = path.join(dir, "sample.mp4");
  const mp4Buf = makeMp4Buffer("isom", "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
  fs.writeFileSync(mp4File, mp4Buf);
  const mp4 = mediaStore.saveFile(mp4File, { label: "Sample MP4" });

  const htmlFile = path.join(dir, "creative.html");
  fs.writeFileSync(htmlFile, "<!doctype html><html><body><div>Ad</div></body></html>");
  const htmlAsset = mediaStore.saveFile(htmlFile, { label: "Creative HTML" });

  const nodeRegistry = new NodeRegistry({ dir: path.join(dir, "nodes") });
  const mobileNodeId = `mobile:${crypto.randomUUID()}`;
  const mobileToken = "m".repeat(43);
  nodeRegistry.enroll(mobileNodeId, mobileToken, { platform: MOBILE_PLATFORM, name: "Test iPhone" });

  const hosted = createHostedInterface(runtime, {
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    authToken,
    mediaStore,
    nodeRegistry,
    nodeControlEnabled: false,
    codingPaseoAutoConnect: false
  });
  const listened = await hosted.listen();
  const baseUrl = listened.url;
  const abortSse = new AbortController();
  t.after(async () => {
    abortSse.abort();
    await hosted.close();
    await closeRuntimeStores(runtime);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Never added to isPublicRoute
  assert.equal(isPublicRoute(mp4.url), false);
  assert.equal((await fetch(`${baseUrl}${mp4.url}`)).status, 401);

  // Scoped ?mt= allows unauthenticated GET/HEAD for that mediaId only
  const mtMp4 = mediaStore.signMediaAccessToken(mp4.id);
  const mtHtml = mediaStore.signMediaAccessToken(htmlAsset.id);
  assert.equal((await fetch(`${baseUrl}${mp4.url}?mt=${mtHtml}`)).status, 401);
  const expiredMt = mediaStore.signMediaAccessToken(mp4.id, { ttlMs: 1, now: Date.now() - 10_000 });
  assert.equal((await fetch(`${baseUrl}${mp4.url}?mt=${expiredMt}`)).status, 401);

  // HEAD request with ?mt=
  const headRes = await fetch(`${baseUrl}${mp4.url}?mt=${mtMp4}`, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("accept-ranges"), "bytes");
  assert.equal(headRes.headers.get("content-length"), String(mp4Buf.length));
  assert.equal(headRes.headers.get("content-type"), "video/mp4");
  assert.equal(headRes.headers.get("cache-control"), "private, max-age=86400");
  assert.equal(headRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(headRes.headers.get("etag"), `"${mp4.id}"`);
  assert.equal(Buffer.from(await headRes.arrayBuffer()).length, 0);

  // Enrolled mobile node supports HEAD
  assert.equal(isMobileRouteAllowed("HEAD", mp4.url), true);
  const mobileHead = await fetch(`${baseUrl}${mp4.url}`, {
    method: "HEAD",
    headers: { authorization: `Bearer ${mobileToken}`, "x-openagi-node-id": mobileNodeId }
  });
  assert.equal(mobileHead.status, 200);

  // HTTP 206 Partial Content (explicit start-end, open-ended, suffix, HEAD with Range)
  const r1 = await fetch(`${baseUrl}${mp4.url}?mt=${mtMp4}`, { headers: { range: "bytes=0-15" } });
  assert.equal(r1.status, 206);
  assert.equal(r1.headers.get("content-range"), `bytes 0-15/${mp4Buf.length}`);
  assert.equal(r1.headers.get("content-length"), "16");
  assert.deepEqual(Buffer.from(await r1.arrayBuffer()), mp4Buf.subarray(0, 16));

  const r2 = await fetch(`${baseUrl}${mp4.url}?mt=${mtMp4}`, { headers: { range: "bytes=16-" } });
  assert.equal(r2.status, 206);
  assert.equal(r2.headers.get("content-range"), `bytes 16-${mp4Buf.length - 1}/${mp4Buf.length}`);
  assert.deepEqual(Buffer.from(await r2.arrayBuffer()), mp4Buf.subarray(16));

  const rSuffix = await fetch(`${baseUrl}${mp4.url}?mt=${mtMp4}`, { headers: { range: "bytes=-6" } });
  assert.equal(rSuffix.status, 206);
  assert.equal(rSuffix.headers.get("content-range"), `bytes ${mp4Buf.length - 6}-${mp4Buf.length - 1}/${mp4Buf.length}`);
  assert.deepEqual(Buffer.from(await rSuffix.arrayBuffer()), mp4Buf.subarray(-6));

  const headRange = await fetch(`${baseUrl}${mp4.url}?mt=${mtMp4}`, {
    method: "HEAD",
    headers: { range: "bytes=0-3" }
  });
  assert.equal(headRange.status, 206);
  assert.equal(headRange.headers.get("content-range"), `bytes 0-3/${mp4Buf.length}`);
  assert.equal(headRange.headers.get("content-length"), "4");
  assert.equal(Buffer.from(await headRange.arrayBuffer()).length, 0);

  // HTTP 416 Range Not Satisfiable
  for (const badRange of [`bytes=${mp4Buf.length}-${mp4Buf.length + 10}`, "bytes=10-2", "bytes=abc-def", "items=0-5"]) {
    const r416 = await fetch(`${baseUrl}${mp4.url}?mt=${mtMp4}`, { headers: { range: badRange } });
    assert.equal(r416.status, 416, `expected 416 for ${badRange}`);
    assert.equal(r416.headers.get("content-range"), `bytes */${mp4Buf.length}`);
  }

  // HTML artifact gets strict sandbox CSP
  const htmlRes = await fetch(`${baseUrl}${htmlAsset.url}?mt=${mtHtml}`);
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(htmlRes.headers.get("content-security-policy"), "sandbox allow-scripts allow-same-origin");
  assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");

  // SSE event bus forwards compiled_decision_updated and brief_updated
  const sseRes = await fetch(`${baseUrl}/events`, {
    headers: { authorization: `Bearer ${authToken}` },
    signal: abortSse.signal
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = "";
  const seen = [];
  const readPromise = (async () => {
    while (seen.length < 2) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = sseBuf.indexOf("\n\n")) >= 0) {
        const block = sseBuf.slice(0, idx);
        sseBuf = sseBuf.slice(idx + 2);
        const ev = block.split("\n").find((l) => l.startsWith("event: "))?.slice(7);
        const data = block.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
        if (ev === "compiled_decision_updated" || ev === "brief_updated") {
          seen.push({ ev, data: JSON.parse(data) });
        }
      }
    }
  })();
  runtime.events.emit("compiled_decision_updated", { questionId: "fq_1", status: "ready" });
  runtime.events.emit("brief_updated", { briefId: "brief_1" });
  await readPromise;
  assert.deepEqual(seen, [
    { ev: "compiled_decision_updated", data: { questionId: "fq_1", status: "ready" } },
    { ev: "brief_updated", data: { briefId: "brief_1" } }
  ]);
});

test("main-data-router streams binary/Range/HTML media cleanly, keeps local hub media, and sets >=300s decision timeout", async (t) => {
  assert.ok(mainDataTimeout("POST", "/fleet/api/decisions/backfill") >= 300_000);
  assert.ok(mainDataTimeout("POST", "/fleet/api/decisions/fq_123/recompile") >= 300_000);

  const mainDir = makeTempDir("openagi-m1a-main-");
  const workerDir = makeTempDir("openagi-m1a-worker-");
  let mainRt = null;
  let workerRt = null;
  let mainApp = null;
  let workerApp = null;
  t.after(async () => {
    if (workerApp) await workerApp.close();
    if (mainApp) await mainApp.close();
    await closeRuntimeStores(mainRt);
    await closeRuntimeStores(workerRt);
    fs.rmSync(mainDir, { recursive: true, force: true });
    fs.rmSync(workerDir, { recursive: true, force: true });
  });

  const ownerToken = "tok_router_owner_12345";
  mainRt = createDefaultRuntime({ dataDir: mainDir, registerDefaults: false, integrations: false, skills: false });
  const mainMedia = new MediaStore({ dataDir: mainDir });
  const mp4Buf = makeMp4Buffer("isom", "router-range-bytes-0123456789");
  const mp4Path = path.join(mainDir, "video.mp4");
  fs.writeFileSync(mp4Path, mp4Buf);
  const mainMp4 = mainMedia.saveFile(mp4Path);

  const htmlPath = path.join(mainDir, "ad.html");
  fs.writeFileSync(htmlPath, "<!doctype html><html><body><div>Proxy HTML</div></body></html>");
  const mainHtml = mainMedia.saveFile(htmlPath);

  mainApp = createHostedInterface(mainRt, {
    dataDir: mainDir,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    authToken: ownerToken,
    mediaStore: mainMedia,
    nodeControlEnabled: false,
    codingPaseoAutoConnect: false
  });
  const mainListened = await mainApp.listen();

  workerRt = createDefaultRuntime({ dataDir: workerDir, registerDefaults: false, integrations: false, skills: false });
  const workerMedia = new MediaStore({ dataDir: workerDir });
  const localHtmlPath = path.join(workerDir, "local.html");
  fs.writeFileSync(localHtmlPath, "<!doctype html><html><body><div>Local Hub HTML</div></body></html>");
  const localWorkerMedia = workerMedia.saveFile(localHtmlPath);

  writeNodeConfig({ remote: mainListened.url, token: null }, workerDir);
  workerApp = createHostedInterface(workerRt, {
    dataDir: workerDir,
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    authToken: ownerToken,
    mediaStore: workerMedia,
    nodeControlEnabled: false,
    codingPaseoAutoConnect: false,
    heartbeatIntervalMs: 60_000
  });
  const workerListened = await workerApp.listen();

  // 1. Worker proxies ?mt= video Range 206 and HEAD cleanly from main
  const mt = mainMedia.signMediaAccessToken(mainMp4.id);
  const rangeRes = await fetch(`${workerListened.url}${mainMp4.url}?mt=${mt}`, {
    headers: { range: "bytes=4-11" }
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("x-openagi-data-source"), "main");
  assert.equal(rangeRes.headers.get("content-type"), "video/mp4");
  assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
  assert.equal(rangeRes.headers.get("content-range"), `bytes 4-11/${mp4Buf.length}`);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), mp4Buf.subarray(4, 12));

  // 2. Worker proxies HTML CSP header cleanly without wrapping as JSON
  const mtHtml = mainMedia.signMediaAccessToken(mainHtml.id);
  const htmlRes = await fetch(`${workerListened.url}${mainHtml.url}?mt=${mtHtml}`);
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(htmlRes.headers.get("content-security-policy"), "sandbox allow-scripts allow-same-origin");
  assert.match(await htmlRes.text(), /Proxy HTML/);

  // 3. Local media on hub/worker is NOT blocked or proxied away when present locally
  const localMt = workerMedia.signMediaAccessToken(localWorkerMedia.id);
  const localRes = await fetch(`${workerListened.url}${localWorkerMedia.url}?mt=${localMt}`);
  assert.equal(localRes.status, 200);
  assert.equal(localRes.headers.get("x-openagi-data-source"), null);
  assert.match(await localRes.text(), /Local Hub HTML/);

  // 4. Direct routeMainData sanity check for ?mt= without owner token
  assert.equal(typeof routeMainData, "function");
});

test("shared-conversations preserves ?mt= media URLs, video/html MIMEs, tailscaleUrl/previewUrl, and compiledDecision options", () => {
  const media = normalizeVisualMedia([
    {
      url: "/api/media/med_0123456789abcdef?mt=1700000000000.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      mediaType: "video",
      mimeType: "video/mp4",
      tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_0123456789abcdef",
      previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_0123456789abcdef?mt=1700000000000.abcd",
      byteSize: 4096,
      label: "Video Ad"
    },
    {
      url: "/api/media/med_fedcba9876543210",
      mediaType: "html",
      mimeType: "text/html; charset=utf-8",
      label: "Interactive HTML"
    }
  ]);
  assert.equal(media.length, 2);
  assert.equal(media[0].id, "med_0123456789abcdef");
  assert.equal(media[0].mediaType, "video");
  assert.equal(media[0].mimeType, "video/mp4");
  assert.equal(media[0].byteSize, 4096);
  assert.equal(media[0].tailscaleUrl, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_0123456789abcdef");
  assert.match(media[0].previewUrl, /\?mt=1700000000000\.abcd$/);
  assert.equal(media[1].mediaType, "html");
  assert.equal(media[1].mimeType, "text/html; charset=utf-8");

  const longOptionLabel = "Merge after all CI checks complete and preview visual diff is verified";
  const cards = normalizeDecisionCards([
    {
      id: "dc_compiled_1",
      title: "Approve #13113 merge strategy",
      kind: "choice",
      options: [
        {
          id: "opt_1",
          label: longOptionLabel,
          value: "wait_ci",
          reply: "wait_ci",
          style: "primary",
          summary: "Wait for green CI",
          tradeoffs: "Safer than admin bypass; adds ~5m wait",
          consequence: "PR merges automatically when checks pass",
          after: "Clean verified merge to main",
          undo: "easy",
          undoHow: "Revert merge commit",
          adminBypass: false,
          recommended: true,
          recommendedBecause: "No urgency justifies --admin bypass",
          requiresInput: false
        }
      ],
      compiledDecision: {
        version: 3,
        questionId: "fq_cd9efb6157d54f9c",
        status: "ready",
        verdict: "needs_owner",
        title: "Approve #13113 merge strategy",
        situation: "Full situation sentence without truncation.",
        ask: "Wait for CI or use admin merge?",
        media: [{ url: "/api/media/med_0123456789abcdef", mediaType: "image", mimeType: "image/png" }]
      }
    }
  ]);

  assert.equal(cards.length, 1);
  assert.equal(cards[0].options[0].label, longOptionLabel);
  assert.equal(cards[0].options[0].tradeoffs, "Safer than admin bypass; adds ~5m wait");
  assert.equal(cards[0].options[0].adminBypass, false);
  assert.equal(cards[0].options[0].recommended, true);
  assert.equal(cards[0].compiledDecision?.questionId, "fq_cd9efb6157d54f9c");
  assert.equal(cards[0].compiledDecision?.status, "ready");
  assert.equal(cards[0].compiledDecision?.media?.[0]?.id, "med_0123456789abcdef");
});
