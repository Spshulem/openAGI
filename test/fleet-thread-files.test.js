import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodingStore } from "../src/coding/store.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { RemoteFleetSupervisor } from "../src/fleet/remote.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { readThreadFile, threadFileRoots, THREAD_FILE_MAX_BYTES } from "../src/fleet/thread-files.js";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-thread-files-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, "paseo", "migrated", "mac", "Users", "shooby", "porto");
  const report = path.join(cwd, "research", "2026-12-21-product-theory");
  fs.mkdirSync(report, { recursive: true });
  fs.writeFileSync(path.join(report, "index.html"), "<html><img src=\"01.jpg\"></html>");
  fs.writeFileSync(path.join(report, "01.jpg"), Buffer.from([0xff, 0xd8, 0xff]));
  fs.mkdirSync(path.join(cwd, ".context"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".context", "board.jpg"), "jpg");
  fs.writeFileSync(path.join(cwd, ".env"), "SECRET=1");
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".git", "config"), "[core]");
  fs.writeFileSync(path.join(home, "outside.txt"), "outside");
  fs.symlinkSync(path.join(home, "outside.txt"), path.join(cwd, "escape.txt"));
  const attachments = path.join(home, ".paseo", "paseo-attachments");
  fs.mkdirSync(attachments, { recursive: true });
  fs.writeFileSync(path.join(attachments, "shot.png"), "png");

  const codingStore = new CodingStore({ dataDir: path.join(home, "coding-data") });
  const project = codingStore.upsertProject({ name: "porto", rootPath: null });
  const workspace = codingStore.upsertWorkspace({ projectId: project.projectId, path: cwd, hostNodeId: "node-1" });
  const chat = codingStore.createChat({
    projectId: project.projectId,
    workspaceId: workspace.workspaceId,
    hostNodeId: "node-1",
    title: "Product theory research",
    executionState: "linked_live",
    executionBinding: { mode: "linked_live", runner: "paseo", externalRef: "node-1.agent-7", hostNodeId: "node-1" },
    metadata: { cwd, paseoAgentId: "agent-7", paseoServerId: "node-1" }
  });
  return { home, cwd, report, attachments, codingStore, chat };
}

test("a chat's linked report is served only from its own workspace", (t) => {
  const { home, cwd, report, attachments, codingStore, chat } = fixture(t);
  const roots = threadFileRoots({ codingStore, threadKey: `coding:${chat.chatId}`, home });
  assert.ok(roots.includes(cwd));
  assert.ok(roots.includes(attachments));
  // The Paseo thread key for the same agent finds the same chat.
  assert.deepEqual(threadFileRoots({ codingStore, threadKey: "paseo:srv_x.agent-7", home }), roots);

  const html = readThreadFile({ roots, requestedPath: path.join(report, "index.html"), home });
  assert.equal(html.ok, true);
  assert.equal(html.name, "index.html");
  assert.equal(html.mimeType, "text/html");
  assert.match(Buffer.from(html.contentBase64, "base64").toString(), /01\.jpg/);

  // Same file as a file:// link with an escaped space-free path, and a dot folder that is not a secret.
  assert.equal(readThreadFile({ roots, requestedPath: `file://${path.join(report, "01.jpg")}`, home }).mimeType, "image/jpeg");
  assert.equal(readThreadFile({ roots, requestedPath: path.join(cwd, ".context", "board.jpg"), home }).ok, true);
  assert.equal(readThreadFile({ roots, requestedPath: path.join(attachments, "shot.png"), home }).ok, true);

  const refused = (p) => readThreadFile({ roots, requestedPath: p, home }).status;
  assert.equal(refused(path.join(cwd, ".env")), "forbidden");
  assert.equal(refused(path.join(cwd, ".git", "config")), "forbidden");
  assert.equal(refused(path.join(home, "outside.txt")), "forbidden");
  assert.equal(refused(path.join(cwd, "escape.txt")), "forbidden", "a symlink cannot leave the workspace");
  // The raw, unnormalized traversal an agent might print, eight folders up to home.
  assert.equal(refused(`${report}/${"../".repeat(8)}outside.txt`), "forbidden");
  assert.equal(refused(path.join(report, "missing.md")), "not-found");
  assert.equal(refused(report), "invalid");
  assert.equal(refused("research/index.html"), "invalid");
  assert.equal(readThreadFile({ roots: [], requestedPath: path.join(report, "index.html"), home }).status, "forbidden");
});

test("a workspace of / or the home folder never makes the whole disk readable", (t) => {
  const { home, codingStore, chat } = fixture(t);
  codingStore.updateChat(chat.chatId, { metadata: { cwd: home } });
  const store = { getChat: () => ({ ...chat, workspaceId: null, metadata: { cwd: "/" } }) };
  assert.deepEqual(threadFileRoots({ codingStore: store, threadKey: "coding:x", home }), [path.join(home, ".paseo", "paseo-attachments")]);
  assert.equal(readThreadFile({ roots: threadFileRoots({ codingStore: store, threadKey: "coding:x", home }), requestedPath: path.join(home, "outside.txt"), home }).status, "forbidden");
});

test("files over the single-result cap are refused with their size", (t) => {
  const { home, report, codingStore, chat } = fixture(t);
  const roots = threadFileRoots({ codingStore, threadKey: `coding:${chat.chatId}`, home });
  fs.writeFileSync(path.join(report, "evidence.zip"), Buffer.alloc(2048));
  const result = readThreadFile({ roots, requestedPath: path.join(report, "evidence.zip"), home, maxBytes: 1024 });
  assert.equal(result.status, "too-large");
  assert.equal(result.size, 2048);
  assert.ok(THREAD_FILE_MAX_BYTES <= 8 * 1024 * 1024, "base64 of the cap must fit one 12 MB node result");
});

test("GET /fleet/api/threads/:key/file serves the fleet computer's file and maps refusals to HTTP", async (t) => {
  const { home, report, cwd, codingStore, chat } = fixture(t);
  const supervisor = new FleetSupervisor({ dataDir: path.join(home, "fleet"), runtime: { codingStore }, deps: { homeDir: home }, config: { paseo: { enabled: false } } });
  const route = createFleetRoute({ supervisor });
  const get = (p) => {
    const endpoint = `/fleet/api/threads/${encodeURIComponent(`coding:${chat.chatId}`)}/file?path=${encodeURIComponent(p)}`;
    return route("GET", endpoint.split("?")[0], new URL(endpoint, "http://localhost"), async () => ({}));
  };
  const ok = await get(path.join(report, "index.html"));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.name, "index.html");
  assert.equal((await get(path.join(cwd, ".env"))).status, 403);
  assert.equal((await get(path.join(report, "nope.md"))).status, 404);
});

test("the main relays a file request to the fleet computer with the path as a query", async () => {
  const seen = [];
  const supervisor = new RemoteFleetSupervisor({ nodeId: "fleet-1", runtime: {} });
  supervisor.request = async (method, p, body, opts) => {
    seen.push({ method, p, body, timeoutMs: opts?.timeoutMs });
    if (body.path.endsWith(".env")) throw Object.assign(new Error(".env may hold credentials"), { status: 403 });
    return { name: "index.html", mimeType: "text/html", size: 3, contentBase64: "PGg+" };
  };
  const ok = await supervisor.readThreadFile("coding:chat_1", "/home/dev/porto/index.html");
  assert.equal(ok.ok, true);
  assert.equal(ok.name, "index.html");
  assert.deepEqual(seen[0], { method: "GET", p: "/fleet/api/threads/coding%3Achat_1/file", body: { path: "/home/dev/porto/index.html" }, timeoutMs: 60_000 });
  const refused = await supervisor.readThreadFile("coding:chat_1", "/home/dev/porto/.env");
  assert.equal(refused.ok, false);
  assert.equal(refused.status, "forbidden");

  const { createFleetCapability } = await import("../src/fleet/remote.js");
  assert.equal(typeof createFleetCapability, "function");
});
