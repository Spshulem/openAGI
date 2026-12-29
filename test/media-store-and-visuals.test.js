import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { MEDIA_ID_RE, MediaStore } from "../src/media-store.js";
import { isMobileRouteAllowed, MOBILE_PLATFORM, MOBILE_CAPABILITIES } from "../src/mobile-node.js";
import {
  normalizeVisualMedia,
  appendSharedThreadMessages,
  sharedThreadHistory
} from "../src/shared-conversations.js";
import { InMemoryAgentStore } from "../src/agent-store.js";
import { AgentHost } from "../src/agent-host.js";
import { createDefaultRuntime } from "../src/abi-runtime.js";
import { createHostedInterface } from "../src/hosted-interface.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { registerFleetTools, validateWebsiteScreenshotUrl } from "../src/fleet/tools.js";
import { registerComputerUseTools } from "../src/integrations/computer-use.js";
import { findLocalChromiumBinary } from "../src/coding/browser/cdp-engine.js";

// Valid minimal image buffers for each supported MIME type
const PNG_BUF = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
const JPEG_BUF = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const GIF_BUF = Buffer.from("47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b", "hex");
const WEBP_BUF = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  0x0e, 0x00, 0x00, 0x00, 0x30, 0x01, 0x00, 0x9d,
  0x01, 0x2a, 0x01, 0x00, 0x01, 0x00
]);

function makeTempDir(prefix = "openagi-media-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("MediaStore persists images to disk, validates MIME/magic/size, and supports in-memory mode", () => {
  const dir = makeTempDir();
  try {
    const store = new MediaStore({ dataDir: dir, maxFileBytes: 1024 });
    const png = store.saveBuffer({ buffer: PNG_BUF, mimeType: "image/png", label: "Hero", kind: "screenshot", pairGroupId: "grp1", sourceUrl: "https://example.com", width: 1440, height: 900 });
    assert.match(png.id, MEDIA_ID_RE);
    assert.equal(png.url, `/api/media/${png.id}`);
    assert.equal(png.mimeType, "image/png");
    assert.equal(png.label, "Hero");
    assert.equal(png.pairGroupId, "grp1");
    assert.equal(png.bytes, PNG_BUF.length);

    const jpg = store.saveBuffer({ buffer: JPEG_BUF, mimeType: "image/jpeg", label: "Photo" });
    const webp = store.saveBuffer({ buffer: WEBP_BUF, mimeType: "image/webp" });
    const gif = store.saveBuffer({ buffer: GIF_BUF, mimeType: "image/gif" });
    assert.equal(jpg.mimeType, "image/jpeg");
    assert.equal(webp.mimeType, "image/webp");
    assert.equal(gif.mimeType, "image/gif");

    // Newest-first list
    const listed = store.list({ limit: 10 });
    assert.deepEqual(listed.map((i) => i.id), [gif.id, webp.id, jpg.id, png.id]);

    // Reload from disk
    const reloaded = new MediaStore({ dataDir: dir });
    const loadedPng = reloaded.get(png.id);
    assert.ok(loadedPng);
    assert.deepEqual(loadedPng.buffer, PNG_BUF);
    assert.equal(loadedPng.meta.label, "Hero");
    assert.equal(reloaded.getMeta(jpg.id)?.mimeType, "image/jpeg");
    assert.equal(reloaded.get("bad_id"), null);

    // Reject invalid magic bytes, unsupported MIME, mismatch, oversized
    assert.throws(() => store.saveBuffer({ buffer: Buffer.from("<html>xss</html>"), mimeType: "image/png" }), /magic bytes|invalid/i);
    assert.throws(() => store.saveBuffer({ buffer: PNG_BUF, mimeType: "image/svg+xml" }), /Unsupported/i);
    assert.throws(() => store.saveBuffer({ buffer: PNG_BUF, mimeType: "image/jpeg" }), /mismatch/i);
    assert.throws(() => store.saveBuffer({ buffer: Buffer.concat([PNG_BUF, Buffer.alloc(2048)]), mimeType: "image/png" }), /exceeds maximum/i);

    // Delete
    assert.equal(reloaded.delete(gif.id), true);
    assert.equal(reloaded.get(gif.id), null);
    assert.equal(fs.existsSync(path.join(dir, "media", `${gif.id}.gif`)), false);

    // In-memory mode
    const mem = new MediaStore({ dataDir: null });
    const m = mem.saveBuffer({ buffer: PNG_BUF, mimeType: "image/png", label: "Mem" });
    assert.deepEqual(mem.get(m.id)?.buffer, PNG_BUF);
    assert.equal(mem.delete(m.id), true);
    assert.equal(mem.get(m.id), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MediaStore LRU eviction enforces maxItems and maxTotalBytes", () => {
  const dir = makeTempDir();
  try {
    const store = new MediaStore({ dataDir: dir, maxItems: 2 });
    const a = store.saveBuffer({ buffer: PNG_BUF, mimeType: "image/png", label: "A" });
    const b = store.saveBuffer({ buffer: PNG_BUF, mimeType: "image/png", label: "B" });
    // Touch A so B becomes least recently used
    assert.ok(store.get(a.id));
    const c = store.saveBuffer({ buffer: PNG_BUF, mimeType: "image/png", label: "C" });
    assert.ok(store.getMeta(a.id), "recently accessed item A should remain");
    assert.equal(store.getMeta(b.id), null, "LRU item B should be evicted");
    assert.ok(store.getMeta(c.id), "newest item C should remain");
    assert.equal(fs.existsSync(path.join(dir, "media", `${b.id}.png`)), false);

    // Total bytes cap
    const byteStore = new MediaStore({ dataDir: null, maxItems: 10, maxTotalBytes: PNG_BUF.length * 2 });
    const x = byteStore.saveBuffer({ buffer: PNG_BUF, mimeType: "image/png" });
    const y = byteStore.saveBuffer({ buffer: PNG_BUF, mimeType: "image/png" });
    const z = byteStore.saveBuffer({ buffer: PNG_BUF, mimeType: "image/png" });
    assert.equal(byteStore.getMeta(x.id), null);
    assert.ok(byteStore.getMeta(y.id));
    assert.ok(byteStore.getMeta(z.id));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MediaStore.saveFile publishes valid local images and blocks sensitive paths", () => {
  const dir = makeTempDir();
  try {
    const store = new MediaStore({ dataDir: null });
    const goodPng = path.join(dir, "preview.png");
    fs.writeFileSync(goodPng, PNG_BUF);
    const saved = store.saveFile(goodPng, { label: "Preview", pairGroupId: "p1" });
    assert.match(saved.id, MEDIA_ID_RE);
    assert.equal(saved.kind, "asset");
    assert.equal(saved.label, "Preview");
    assert.equal(saved.pairGroupId, "p1");

    // Sensitive paths blocked
    const sshDir = path.join(dir, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    const sshImg = path.join(sshDir, "key.png");
    fs.writeFileSync(sshImg, PNG_BUF);
    assert.throws(() => store.saveFile(sshImg), /sensitive/i);

    const envFile = path.join(dir, ".env");
    fs.writeFileSync(envFile, PNG_BUF);
    assert.throws(() => store.saveFile(envFile), /sensitive/i);

    const secretsDir = path.join(dir, "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    const secretImg = path.join(secretsDir, "x.png");
    fs.writeFileSync(secretImg, PNG_BUF);
    assert.throws(() => store.saveFile(secretImg), /sensitive/i);

    const credsDir = path.join(dir, "credentials");
    fs.mkdirSync(credsDir, { recursive: true });
    const credsImg = path.join(credsDir, "c.png");
    fs.writeFileSync(credsImg, PNG_BUF);
    assert.throws(() => store.saveFile(credsImg), /sensitive/i);

    assert.throws(() => store.saveFile("/etc/shadow"), /sensitive/i);

    // Symlink pointing into .ssh blocked
    const linkPath = path.join(dir, "innocent.png");
    fs.symlinkSync(sshImg, linkPath);
    assert.throws(() => store.saveFile(linkPath), /sensitive/i);

    // Non-image text disguised as .png blocked
    const fakePng = path.join(dir, "fake.png");
    fs.writeFileSync(fakePng, "hello world");
    assert.throws(() => store.saveFile(fakePng), /not a valid/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mobile-node allowlist permits Hub media GET/HEAD and brief-schedule GET/PUT/POST only", () => {
  assert.equal(isMobileRouteAllowed("GET", "/api/media/med_0123456789abcdef"), true);
  assert.equal(isMobileRouteAllowed("HEAD", "/api/media/med_0123456789abcdef"), true);
  assert.equal(isMobileRouteAllowed("GET", "/api/media/med_0123456789abcdef0123456789abcdef"), true);
  assert.equal(isMobileRouteAllowed("HEAD", "/api/media/med_0123456789abcdef0123456789abcdef"), true);
  assert.equal(isMobileRouteAllowed("POST", "/api/media/med_0123456789abcdef"), false);
  assert.equal(isMobileRouteAllowed("DELETE", "/api/media/med_0123456789abcdef"), false);
  assert.equal(isMobileRouteAllowed("GET", "/api/media/not-a-media-id"), false);
  assert.equal(isMobileRouteAllowed("GET", "/api/media/../secret"), false);

  assert.equal(isMobileRouteAllowed("GET", "/fleet/api/brief-schedule"), true);
  assert.equal(isMobileRouteAllowed("PUT", "/fleet/api/brief-schedule"), true);
  assert.equal(isMobileRouteAllowed("POST", "/fleet/api/brief-schedule"), true);
  assert.equal(isMobileRouteAllowed("POST", "/fleet/api/brief-schedule/run"), true);
  assert.equal(isMobileRouteAllowed("GET", "/fleet/api/brief-schedule/run"), true);
  assert.equal(isMobileRouteAllowed("DELETE", "/fleet/api/brief-schedule"), false);
});

test("GET /api/media/:id enforces auth, serves owner and enrolled mobile node, and returns 404 for missing/invalid IDs", async () => {
  const dir = makeTempDir();
  const prevOpenAiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = prevOpenAiKey || "sk-test-media-dashboard";
  const runtime = createDefaultRuntime({ dataDir: dir });
  const mediaStore = new MediaStore({ dataDir: dir });
  const saved = mediaStore.saveBuffer({ buffer: PNG_BUF, mimeType: "image/png", label: "Dashboard Shot" });

  const authToken = "tok_media_owner_secret_12345";
  const hosted = createHostedInterface(runtime, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: dir,
    authToken,
    mediaStore
  });
  const listened = await hosted.listen();
  try {
    const baseUrl = listened.url ?? `http://127.0.0.1:${listened.port}`;

    // Unauthenticated rejected
    const unauth = await fetch(`${baseUrl}${saved.url}`);
    assert.equal(unauth.status, 401);

    // Owner bearer succeeds with exact headers & bytes
    const okRes = await fetch(`${baseUrl}${saved.url}`, {
      headers: { authorization: `Bearer ${authToken}` }
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "image/png");
    assert.equal(okRes.headers.get("cache-control"), "private, max-age=86400");
    assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(okRes.headers.get("etag"), `"${saved.id}"`);
    const bodyBuf = Buffer.from(await okRes.arrayBuffer());
    assert.deepEqual(bodyBuf, PNG_BUF);

    // Enrolled mobile device succeeds via scoped token + node header
    const issuedRes = await fetch(`${baseUrl}/nodes/enrollment-code`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${authToken}` },
      body: JSON.stringify({ platform: MOBILE_PLATFORM })
    });
    assert.equal(issuedRes.status, 200);
    const { code } = await issuedRes.json();
    const mobileNodeId = `mobile:${crypto.randomUUID()}`;
    const mobileToken = crypto.randomBytes(32).toString("base64url");
    const exchangeRes = await fetch(`${baseUrl}/nodes/enroll/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code,
        platform: MOBILE_PLATFORM,
        nodeId: mobileNodeId,
        nodeToken: mobileToken,
        name: "Test iPhone"
      })
    });
    assert.equal(exchangeRes.status, 200);
    const mobileRes = await fetch(`${baseUrl}${saved.url}`, {
      headers: {
        authorization: `Bearer ${mobileToken}`,
        "x-openagi-node-id": mobileNodeId
      }
    });
    assert.equal(mobileRes.status, 200);
    assert.deepEqual(Buffer.from(await mobileRes.arrayBuffer()), PNG_BUF);

    // Missing and invalid media IDs return 404
    const missing = await fetch(`${baseUrl}/api/media/med_0000000000000000`, {
      headers: { authorization: `Bearer ${authToken}` }
    });
    assert.equal(missing.status, 404);
    const invalid = await fetch(`${baseUrl}/api/media/bad_id`, {
      headers: { authorization: `Bearer ${authToken}` }
    });
    assert.equal(invalid.status, 404);

    // Dashboard HTML embedded markdown renderer compiles cleanly and safely renders inline & structured media
    const htmlRes = await fetch(`${baseUrl}/`, {
      headers: { authorization: `Bearer ${authToken}` }
    });
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    const scriptMatches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/g)];
    assert.ok(scriptMatches.length > 0, "dashboard HTML should contain inline script");
    const mainScript = scriptMatches.map((m) => m[1]).find((s) => s.includes("function renderInlineMarkdown"));
    assert.ok(mainScript, "should find dashboard script containing renderInlineMarkdown");
    // Verify entire script parses cleanly as valid JS
    assert.doesNotThrow(() => new vm.Script(mainScript));

    // Extract helper functions and run unit checks in VM
    const startIdx = mainScript.indexOf("const BT = String.fromCharCode(96);");
    const endIdx = mainScript.indexOf("function renderMarkdown(input)");
    const renderMdEnd = mainScript.indexOf("function screenContextChip", endIdx);
    const mediaFnStart = mainScript.indexOf("function renderMessageMedia(msg)");
    const mediaFnEnd = mainScript.indexOf("function appendMessage(", mediaFnStart);
    assert.ok(startIdx > 0 && endIdx > startIdx && mediaFnStart > 0 && mediaFnEnd > mediaFnStart);

    const escapeFn = `function escapeHtml(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]); }`;
    const snippet = [
      escapeFn,
      mainScript.slice(startIdx, mainScript.indexOf("return blocks.join(\"\");", endIdx) + "return blocks.join(\"\");\n}".length),
      mainScript.slice(mediaFnStart, mediaFnEnd),
      "globalThis.__exports = { renderMarkdown, renderInlineMarkdown, renderMessageMedia, safeMediaSrc };"
    ].join("\n");
    const ctx = vm.createContext({ URL });
    vm.runInContext(snippet, ctx);
    const { renderMarkdown, renderMessageMedia } = ctx.__exports;

    const renderedHub = renderMarkdown(`![Before: my_hero](${saved.url}) and ![Remote](https://example.com/a_b.png)`);
    assert.match(renderedHub, new RegExp(`<img class="md-media-img" src="${saved.url}" alt="Before: my_hero"`));
    assert.match(renderedHub, /<figcaption class="md-media-caption">Before: my_hero<\/figcaption>/);
    assert.match(renderedHub, /<img class="md-media-img" src="https:\/\/example\.com\/a_b\.png" alt="Remote"/);
    assert.doesNotMatch(renderedHub, /<em>hero/);

    // Unsafe URLs must NOT render <img>
    const renderedUnsafe = renderMarkdown("![Bad](javascript:alert(1)) ![Data](data:text/html,<script>1</script>)");
    assert.doesNotMatch(renderedUnsafe, /<img/);

    // renderMessageMedia deduplicates inline URLs and renders extra msg.media items
    const mediaHtml = renderMessageMedia({
      role: "assistant",
      content: `Look: ![Hero](${saved.url})`,
      media: [
        { url: saved.url, label: "Hero" },
        { url: "https://cdn.example.com/after.webp", label: "After view" },
        { url: "javascript:alert(1)", label: "Evil" }
      ]
    });
    assert.doesNotMatch(mediaHtml, new RegExp(saved.url), "already-inline image should not duplicate");
    assert.match(mediaHtml, /https:\/\/cdn\.example\.com\/after\.webp/);
    assert.match(mediaHtml, /After view/);
    assert.doesNotMatch(mediaHtml, /javascript:/);
  } finally {
    if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAiKey;
    await hosted.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shared-conversations normalizes, appends, and projects assistant visual media while preserving user attachments", () => {
  const store = new InMemoryAgentStore();
  const normalized = normalizeVisualMedia([
    { url: "/api/media/med_0123456789abcdef", label: "Before", kind: "screenshot", pairGroupId: "p1", mimeType: "image/png" },
    { url: "/api/media/med_0123456789abcdef", label: "Duplicate" },
    { url: "https://example.com/creative.webp", label: "Ad" },
    { url: "javascript:alert(1)", label: "Blocked" },
    { url: "data:image/png;base64,AAAA", label: "Blocked data" },
    { url: "/api/media/bad", label: "Bad id" }
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].id, "med_0123456789abcdef");
  assert.equal(normalized[0].pairGroupId, "p1");
  assert.equal(normalized[1].url, "https://example.com/creative.webp");

  // Cap at 12
  const many = Array.from({ length: 20 }, (_, i) => ({
    url: `https://example.com/img-${i}.png`,
    label: `Img ${i}`
  }));
  assert.equal(normalizeVisualMedia(many).length, 12);

  // Append user message with attachment directly, then assistant message with media via appendSharedThreadMessages
  store.appendMessage("devices:supervisor:main", {
    role: "user",
    content: "Compare these",
    metadata: {
      attachments: [{ kind: "image", mimeType: "image/png", data: PNG_BUF.toString("base64"), width: 1, height: 1 }]
    }
  });
  const appended = appendSharedThreadMessages(store, "supervisor", {
    messages: [{
      role: "assistant",
      text: "Here are the visuals.",
      media: [
        { url: "/api/media/med_0123456789abcdef", label: "After", kind: "screenshot", pairGroupId: "p1" },
        { url: "javascript:alert(1)", label: "Nope" }
      ]
    }]
  });
  assert.equal(appended.appended.length, 1);
  assert.equal(appended.appended[0].media.length, 1);
  assert.equal(appended.appended[0].media[0].url, "/api/media/med_0123456789abcdef");

  const history = sharedThreadHistory(store, "supervisor");
  assert.equal(history.messages.length, 2);
  assert.equal(history.messages[0].attachments?.length, 1);
  assert.equal(history.messages[0].media, undefined);
  assert.equal(history.messages[1].media?.length, 1);
  assert.equal(history.messages[1].media[0].label, "After");
});

test("AgentHost collects turn visual media from tool results and markdown into metadata.media and includes prompt guidance", async () => {
  const dir = makeTempDir();
  try {
    const runtime = createDefaultRuntime({ dataDir: dir });
    const fakeProvider = {
      name: "fake",
      model: "fake-1",
      isConfigured: () => true,
      async generate() {
        return {
          id: "resp_vis_1",
          provider: "fake",
          model: "fake-1",
          text: "Here is the comparison:\n![Before: Landing](/api/media/med_0123456789abcdef)\n![External](https://cdn.example.com/banner.png)",
          toolCalls: [
            {
              name: "fleet_screen",
              arguments: { mode: "website", url: "https://example.com" },
              result: {
                ok: true,
                result: {
                  ok: true,
                  mode: "website",
                  mediaId: "med_0123456789abcdef",
                  url: "/api/media/med_0123456789abcdef",
                  kind: "screenshot",
                  pairGroupId: "landing-v2",
                  format: "png"
                }
              }
            },
            {
              name: "fleet_read_chat",
              arguments: { key: "paseo:srv.a1" },
              result: {
                ok: true,
                result: {
                  messages: [],
                  visuals: [
                    { mediaId: "med_fedcba9876543210", url: "/api/media/med_fedcba9876543210", label: "Asset", kind: "asset" }
                  ]
                }
              }
            }
          ]
        };
      }
    };
    const host = new AgentHost({ runtime, modelProvider: fakeProvider });
    const guidance = host.instructionsForAgent({ id: "main", name: "Main", systemPrompt: "" });
    assert.match(guidance, /fleet_screen/);
    assert.match(guidance, /publish_image/);

    const result = await host.handleMessage({
      sessionId: "devices:supervisor:main",
      channel: "local",
      from: "owner",
      text: "Show me the before/after visuals"
    });
    assert.ok(result.reply.includes("/api/media/med_0123456789abcdef"));

    const session = host.store.getSession("devices:supervisor:main");
    const assistantMsg = session.messages.findLast((m) => m.role === "assistant");
    assert.ok(Array.isArray(assistantMsg?.metadata?.media));
    assert.equal(assistantMsg.metadata.media.length, 3);
    const first = assistantMsg.metadata.media.find((m) => m.url === "/api/media/med_0123456789abcdef");
    assert.equal(first.id, "med_0123456789abcdef");
    assert.equal(first.pairGroupId, "landing-v2");
    assert.equal(first.label, "Before: Landing");
    assert.ok(assistantMsg.metadata.media.some((m) => m.url === "/api/media/med_fedcba9876543210"));
    assert.ok(assistantMsg.metadata.media.some((m) => m.url === "https://cdn.example.com/banner.png"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("findLocalChromiumBinary discovers Playwright Chromium cache (newest revision first)", () => {
  const dir = makeTempDir();
  try {
    const oldBin = path.join(dir, "chromium-1100", "chrome-linux64", "chrome");
    const newBin = path.join(dir, "chromium-1223", "chrome-linux64", "chrome");
    fs.mkdirSync(path.dirname(oldBin), { recursive: true });
    fs.mkdirSync(path.dirname(newBin), { recursive: true });
    fs.writeFileSync(oldBin, "");
    fs.writeFileSync(newBin, "");

    const found = findLocalChromiumBinary({
      PLAYWRIGHT_BROWSERS_PATH: dir,
      HOME: path.join(dir, "empty-home")
    });
    // On machines without a system Chrome/Chromium binary, should return our Playwright cache binary
    const systemCandidates = process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
        ]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/microsoft-edge"];
    if (!systemCandidates.some((p) => fs.existsSync(p))) {
      assert.equal(found, newBin);
    } else {
      assert.ok(typeof found === "string" && found.length > 0);
    }

    // Also verify headless_shell fallback in Playwright cache
    const shellDir = makeTempDir();
    try {
      const shellBin = path.join(shellDir, "chromium_headless_shell-1223", "chrome-headless-shell-linux64", "chrome-headless-shell");
      fs.mkdirSync(path.dirname(shellBin), { recursive: true });
      fs.writeFileSync(shellBin, "");
      const foundShell = findLocalChromiumBinary({
        PLAYWRIGHT_BROWSERS_PATH: shellDir,
        HOME: path.join(shellDir, "empty-home")
      });
      if (!systemCandidates.some((p) => fs.existsSync(p))) {
        assert.equal(foundShell, shellBin);
      }
    } finally {
      fs.rmSync(shellDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fleet_screen supports app, website, and publish_image modes without adding any new top-level tool", async () => {
  const dir = makeTempDir();
  try {
    const mediaStore = new MediaStore({ dataDir: dir });
    const registry = new ToolRegistry();
    const localImg = path.join(dir, "creative.png");
    fs.writeFileSync(localImg, PNG_BUF);

    const mockSupervisor = {
      getState: () => ({ snapshot: { threads: [] }, questions: [] }),
      screenThread: async (key) => ({ status: "ok", detail: `screen:${key}`, screen: { running: false, text: "hello" } }),
      readChatTranscript: async () => ({
        cwd: dir,
        messages: [
          { role: "assistant", text: `Generated creative at ${localImg} and ![Live](https://cdn.example.com/ad.png) plus https://cdn.example.com/thumb.webp` }
        ]
      })
    };

    registerFleetTools(registry, mockSupervisor, {
      mediaStore,
      captureWebsiteScreenshot: async () => PNG_BUF
    });

    // 1. Default app mode remains backwards-compatible
    const appRes = await registry.invoke("fleet_screen", { key: "codex:t1" }, {});
    assert.equal(appRes.ok, true);
    assert.equal(appRes.result.status, "ok");
    assert.equal(appRes.result.detail, "screen:codex:t1");

    // 2. publish_image mode
    const pubRes = await registry.invoke("fleet_screen", {
      mode: "publish_image",
      filePath: localImg,
      label: "Before Creative",
      pairGroupId: "ad-v1"
    }, {});
    assert.equal(pubRes.ok, true);
    assert.equal(pubRes.result.ok, true);
    assert.equal(pubRes.result.mode, "publish_image");
    assert.match(pubRes.result.mediaId, MEDIA_ID_RE);
    assert.equal(pubRes.result.url, `/api/media/${pubRes.result.mediaId}`);
    assert.equal(pubRes.result.markdown, `![Before Creative](/api/media/${pubRes.result.mediaId})`);
    assert.equal(pubRes.result.pairGroupId, "ad-v1");

    // 3. website mode + SSRF/metadata IP blocking
    assert.throws(() => validateWebsiteScreenshotUrl("http://169.254.169.254/latest/meta-data/"), /Blocked/i);
    assert.throws(() => validateWebsiteScreenshotUrl("http://10.0.0.1/admin"), /Blocked/i);
    assert.throws(() => validateWebsiteScreenshotUrl("http://192.168.1.1/"), /Blocked/i);
    assert.throws(() => validateWebsiteScreenshotUrl("http://metadata.google.internal/computeMetadata/v1/"), /Blocked/i);
    assert.throws(() => validateWebsiteScreenshotUrl("file:///etc/passwd"), /Unsupported URL protocol/i);
    assert.ok(validateWebsiteScreenshotUrl("https://example.com/landing"));
    assert.ok(validateWebsiteScreenshotUrl("http://127.0.0.1:3000/preview"));

    const webRes = await registry.invoke("fleet_screen", {
      mode: "website",
      url: "https://example.com/landing",
      label: "After Landing",
      pairGroupId: "landing-1"
    }, {});
    assert.equal(webRes.ok, true);
    assert.equal(webRes.result.ok, true);
    assert.equal(webRes.result.mode, "website");
    assert.match(webRes.result.mediaId, MEDIA_ID_RE);
    assert.equal(webRes.result.url, `/api/media/${webRes.result.mediaId}`);
    assert.equal(webRes.result.markdown, `![After Landing](/api/media/${webRes.result.mediaId})`);
    assert.equal(webRes.result.format, "png");
    assert.equal(webRes.result.width, 1440);
    assert.equal(webRes.result.height, 900);
    assert.equal(webRes.result.image, PNG_BUF.toString("base64"));

    // 4. fleet_read_chat auto-extracts remote image URLs & auto-publishes readable local images (max 4)
    const chatRes = await registry.invoke("fleet_read_chat", { key: "paseo:s1.a1" }, {});
    assert.equal(chatRes.ok, true);
    assert.ok(Array.isArray(chatRes.result.visuals));
    assert.equal(chatRes.result.visuals.length, 3);
    assert.ok(chatRes.result.visuals.some((v) => v.url === "https://cdn.example.com/ad.png"));
    assert.ok(chatRes.result.visuals.some((v) => v.url === "https://cdn.example.com/thumb.webp"));
    const localVis = chatRes.result.visuals.find((v) => v.source === localImg);
    assert.ok(localVis);
    assert.match(localVis.url, /^\/api\/media\/med_[a-f0-9]{16,32}$/);
    assert.ok(mediaStore.get(localVis.mediaId));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fleet_screen website mode captures a real headless Chromium PNG against a local HTTP preview when Chromium is installed", async (t) => {
  const chromium = findLocalChromiumBinary();
  if (!chromium || process.env.CI) {
    t.skip(process.env.CI ? "Skip live system Chrome launch in CI (covered by injected website capture test)" : "No local Chromium binary installed");
    return;
  }
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><body style='background:#112233;color:#fff'><h1>OpenAGI Preview</h1></body></html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const mediaStore = new MediaStore({ dataDir: null });
    const registry = new ToolRegistry();
    registerFleetTools(registry, {
      getState: () => ({ snapshot: { threads: [] } }),
      screenThread: async () => ({ status: "ok" })
    }, { mediaStore });

    const res = await registry.invoke("fleet_screen", {
      mode: "website",
      url: `http://127.0.0.1:${port}/`,
      label: "Local Preview"
    }, {});
    assert.equal(res.ok, true);
    assert.equal(res.result.ok, true);
    assert.equal(res.result.mode, "website");
    assert.match(res.result.mediaId, MEDIA_ID_RE);
    const stored = mediaStore.get(res.result.mediaId);
    assert.ok(stored && stored.buffer.length > 500);
    assert.equal(stored.meta.mimeType, "image/png");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("computer_screenshot saves live PNG to mediaStore and returns mediaId, mediaUrl, and markdown", async () => {
  const dir = makeTempDir();
  try {
    const runtime = createDefaultRuntime({ dataDir: dir });
    const mediaStore = new MediaStore({ dataDir: dir });
    const registry = new ToolRegistry();
    const fakeNode = {
      nodeId: "mac-node-1",
      name: "Test Mac",
      capabilities: [{ id: "computer-use", ready: true, screenshotReady: true, inputReady: true, operations: ["screenshot", "click", "move", "type", "key", "scroll"] }]
    };
    runtime.nodeCapabilities = {
      refresh: async () => {},
      resolve: () => fakeNode,
      list: () => [fakeNode],
      dispatch: async (_nodeId, _cap, op) => {
        if (op === "session.start") return { leaseId: "lease_1", nextSequence: 1 };
        if (op === "screenshot") {
          return {
            base64: PNG_BUF.toString("base64"),
            format: "png",
            width: 1440,
            height: 900,
            bytes: PNG_BUF.length,
            frameId: "frame_1",
            accessibility: "Window"
          };
        }
        return { ok: true };
      }
    };
    registerComputerUseTools(registry, runtime, { mediaStore });

    const session = runtime.computerUseLog.startSession({
      goal: "Inspect layout",
      approvedBy: "user",
      sourceSessionId: "sess_cu_1",
      targetNodeId: "mac-node-1",
      capability: "computer-use"
    });
    assert.ok(session.id);

    const shotRes = await registry.get("computer_screenshot").handler(
      { reasoning: "Check button alignment" },
      { sessionId: "sess_cu_1" }
    );
    assert.equal(shotRes.image, PNG_BUF.toString("base64"));
    assert.match(shotRes.mediaId, MEDIA_ID_RE);
    assert.equal(shotRes.mediaUrl, `/api/media/${shotRes.mediaId}`);
    assert.equal(shotRes.markdown, `![Check button alignment](/api/media/${shotRes.mediaId})`);
    assert.deepEqual(mediaStore.get(shotRes.mediaId)?.buffer, PNG_BUF);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MediaStore.saveFile supports UTF-8 .md and magic-byte .pdf documents", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-media-docs-"));
  try {
    const store = new MediaStore({ mediaDir: path.join(dir, "media") });
    const mdPath = path.join(dir, "build-status.md");
    const pdfPath = path.join(dir, "report.pdf");
    const fakePdfPath = path.join(dir, "fake.pdf");
    fs.writeFileSync(mdPath, "# Build status\n\nAll green.\n", "utf8");
    fs.writeFileSync(pdfPath, "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n", "utf8");
    fs.writeFileSync(fakePdfPath, "not a pdf file", "utf8");

    const mdSaved = store.saveFile(mdPath, { label: "All 35 drafts", kind: "document" });
    assert.equal(mdSaved.mediaType, "document");
    assert.equal(mdSaved.mimeType, "text/markdown; charset=utf-8");

    const pdfSaved = store.saveFile(pdfPath, { label: "Report", kind: "document" });
    assert.equal(pdfSaved.mediaType, "document");
    assert.equal(pdfSaved.mimeType, "application/pdf");

    assert.throws(() => store.saveFile(fakePdfPath), /not a valid PDF/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
