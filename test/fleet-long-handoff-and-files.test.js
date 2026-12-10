// Spencer (2026-11-30): a long verbatim brief and a file from his Mac must
// reach an existing Paseo chat on Linux as ONE handoff. The 2,000-character
// send cap forced nine manual chunks, nine approvals, a cut bullet and no way
// to attach the Mac file. All fixtures here are synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { deliverPaseo } from "../src/fleet/paseo-delivery.js";
import { paseoThread } from "../src/fleet/sources/paseo.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { registerFleetTools, resolveVerbatim } from "../src/fleet/tools.js";
import {
  HandoffBlobStore, INLINE_TEXT_MAX, MAX_HANDOFF_CHUNK_BYTES, sha256Hex, uploadInChunks
} from "../src/fleet/handoff-blobs.js";

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A long, structured Markdown brief: headings, tables, nested bullets,
// non-ASCII, and a final bullet that a 2,000-character cut would break.
function syntheticBrief(sections = 60) {
  const parts = ["# Synthetic switching brief — fixture only\n\nOwner: test fixture · Nov 1, 2026\n"];
  for (let i = 1; i <= sections; i += 1) {
    parts.push(`\n## ${i}. Section ${i} — “quoted” and ünïcödé ✓\n\n| Field ${i} | Value |\n|---|---|\n| Accounts | ${i * 7} |\n| Pipeline | $${i * 3}K |\n\n- Point ${i}.a: keep the wording exactly as written, including trailing spaces and \`code\`.\n  - Nested ${i}.a.1 → arrow, em dash — and tab\there.\n- Point ${i}.b: do not paraphrase.\n`);
  }
  parts.push("\n- Final bullet: Do not invent testimonials, statistics, logos, customer counts or migration claims. END-OF-BRIEF-MARKER");
  return parts.join("");
}

function fixture(t) {
  const dataDir = tmp(t, "bb-long-handoff-");
  const delivered = [];
  const supervisor = new FleetSupervisor({
    dataDir,
    runtime: { events: { emit() {} } },
    config: { enabled: false, mode: "propose", paseo: { enabled: false } },
    deps: { now: () => Date.parse("2026-11-30T12:00:00.000Z"), executor: { deliver: async (input) => { delivered.push(input); return { status: "sent", route: "paseo-send", actionId: `fa_${delivered.length}` }; } } }
  });
  return { supervisor, delivered };
}

function paseoChat(supervisor, key = "paseo:host.motion", extra = {}) {
  supervisor.knownThreads.set(key, {
    key, kind: "paseo", id: key.split(".").at(-1), title: "Website switching motion (fixture)", agentStatus: "idle",
    meta: { serverId: "host" }, prRefs: [], ...extra
  });
  return key;
}

test("chunked handoff files: in order, a resent chunk is idempotent, gaps and wrong bytes are refused", (t) => {
  const store = new HandoffBlobStore({ dir: tmp(t, "blobs-") });
  const bytes = Buffer.from(Array.from({ length: MAX_HANDOFF_CHUNK_BYTES * 2 + 123 }, (_, i) => i % 251));
  const sha256 = sha256Hex(bytes);
  const chunk = (offset) => ({ sha256, name: "mock-plan.pdf", mimeType: "application/pdf", size: bytes.length, offset, data: bytes.subarray(offset, offset + MAX_HANDOFF_CHUNK_BYTES).toString("base64") });
  assert.equal(store.putChunk(chunk(0)).status, "partial");
  // The reply to the first chunk was lost: the same chunk again changes nothing.
  assert.equal(store.putChunk(chunk(0)).received, MAX_HANDOFF_CHUNK_BYTES);
  assert.throws(() => store.putChunk(chunk(MAX_HANDOFF_CHUNK_BYTES * 2)), /resume from/);
  assert.equal(store.putChunk(chunk(MAX_HANDOFF_CHUNK_BYTES)).status, "partial");
  const done = store.putChunk(chunk(MAX_HANDOFF_CHUNK_BYTES * 2));
  assert.equal(done.status, "complete");
  assert.deepEqual(store.read(sha256).bytes, bytes, "every byte kept");
  assert.equal(store.describe(sha256).name, "mock-plan.pdf");

  // Bytes that do not match the declared sha256 are never kept.
  const liar = Buffer.from("not what was declared");
  assert.throws(() => store.putChunk({ sha256: sha256Hex(Buffer.from("other")), name: "x.txt", size: liar.length, offset: 0, data: liar.toString("base64") }), /do not match/);
  assert.equal(store.has(sha256Hex(Buffer.from("other"))), false);
  // A name is a basename, never a path.
  for (const name of ["../etc/passwd", "a/b.txt", "C:\\x.txt", ".env", ""]) {
    assert.throws(() => store.putChunk({ sha256, name, size: 1, offset: 0, data: "" }), /name/i, name);
  }
});

test("uploadInChunks crosses the link in bounded chunks and resumes after a lost reply", async (t) => {
  const store = new HandoffBlobStore({ dir: tmp(t, "blobs-") });
  const bytes = Buffer.from(syntheticBrief(1200), "utf8");
  assert.ok(bytes.length > MAX_HANDOFF_CHUNK_BYTES * 2);
  let calls = 0;
  let dropped = false;
  const putChunk = async (input) => {
    calls += 1;
    assert.ok(Buffer.from(input.data, "base64").length <= MAX_HANDOFF_CHUNK_BYTES);
    const res = store.putChunk(input);
    // The second chunk is stored, but its reply is lost once.
    if (input.offset > 0 && !dropped) { dropped = true; throw new Error("link reply lost"); }
    return res;
  };
  await assert.rejects(uploadInChunks(putChunk, bytes, { name: "brief.md", mimeType: "text/markdown" }), /lost/);
  const ref = await uploadInChunks(putChunk, bytes, { name: "brief.md", mimeType: "text/markdown" });
  assert.equal(ref.id, sha256Hex(bytes));
  assert.deepEqual(store.read(ref.id).bytes, bytes);
  assert.ok(calls >= 4);
});

test("verbatim takes the owner's exact span, refuses a missing or ambiguous one", () => {
  const brief = syntheticBrief(5);
  const owner = `Please send this to the motion chat, all of it:\n\n${brief}\n\nThanks.`;
  assert.equal(resolveVerbatim(owner, { whole: true }), owner);
  assert.equal(resolveVerbatim(owner, { from: "# Synthetic switching brief", to: "END-OF-BRIEF-MARKER" }), brief);
  assert.throws(() => resolveVerbatim(owner, { from: "# Not in the message", to: "END-OF-BRIEF-MARKER" }), /not found/);
  assert.throws(() => resolveVerbatim(owner, { from: "- Point 1.a: keep", to: "do not paraphrase." }), /more than once/);
  assert.throws(() => resolveVerbatim("", { whole: true }), /no/);
});

test("fleet_send_message: one approval pins the owner's whole brief, with no 2,000-character cap", async () => {
  const brief = syntheticBrief(120);
  assert.ok(brief.length > 20_000);
  const sent = [];
  const supervisor = {
    getState: () => ({ mode: "propose", enabled: true, running: false, questions: [], actions: [], settings: {},
      snapshot: { at: "2026-11-30T12:00:00.000Z", counts: {}, threads: [{ key: "paseo:host.motion", kind: "paseo", workspace: "bb-website", title: "Motion" }], infra: {}, sourceErrors: {} } }),
    sendOwnerMessage: async (key, message, opts) => { sent.push({ key, message, opts }); return { delivery: { status: "sent", route: "paseo-send", detail: "Paseo message and turn confirmed" } }; }
  };
  const tools = new ToolRegistry();
  registerFleetTools(tools, supervisor);
  const send = tools.get("fleet_send_message");
  const ownerTurn = { __turn: { intent: `Send the full brief to the motion chat:\n\n${brief}` } };
  const pinned = await send.prepareApprovalArgs({ key: "paseo:host.motion", verbatim: { from: "# Synthetic switching brief", to: "END-OF-BRIEF-MARKER" }, note: "Spencer's brief, verbatim." }, ownerTurn);
  assert.equal(pinned.message, `Spencer's brief, verbatim.\n\n${brief}`, "exact bytes, pinned in the approval");
  // The card stays readable: size, checksum, head and tail, not 20k characters.
  const card = send.summarize(pinned);
  assert.ok(card.length < 2_000);
  assert.match(card, /characters, sha256 [0-9a-f]{16}, sent whole as one handoff/);
  assert.match(card, /END-OF-BRIEF-MARKER/);
  await send.handler(pinned, { __confirmed: true });
  assert.equal(sent.length, 1, "one logical send");
  assert.equal(sent[0].message, pinned.message);
});

test("an oversized verbatim brief becomes one lossless Markdown file and one pointer send", async (t) => {
  const { supervisor, delivered } = fixture(t);
  const key = paseoChat(supervisor);
  const brief = syntheticBrief(200);
  assert.ok(brief.length > INLINE_TEXT_MAX);
  const result = await supervisor.sendOwnerMessage(key, brief, { idempotencyKey: "act_brief" });
  assert.equal(result.delivery.status, "sent");
  assert.equal(delivered.length, 1, "one send, not nine chunks");
  const sent = delivered[0];
  assert.match(sent.message, /attached as a file instead of being split or shortened/);
  assert.equal(sent.files.length, 1);
  const blob = supervisor.handoffBlobs.read(sent.files[0].id);
  assert.equal(blob.bytes.toString("utf8"), brief, "byte for byte, the final bullet included");
  assert.match(blob.name, /^owner-message-[0-9a-f]{12}\.md$/);
  assert.equal(blob.mimeType, "text/markdown");
  // The same approval again is never a second send.
  const again = await supervisor.sendOwnerMessage(key, brief, { idempotencyKey: "act_brief" });
  assert.notEqual(again.delivery.status, "blocked");
  assert.equal(delivered.length, 1);
});

test("a Mac file uploaded in chunks goes with the words as one handoff, through the route", async (t) => {
  const { supervisor, delivered } = fixture(t);
  const key = paseoChat(supervisor);
  const route = createFleetRoute({ supervisor });
  const file = Buffer.from("%PDF-1.7 synthetic fixture\n" + "x".repeat(MAX_HANDOFF_CHUNK_BYTES + 10), "utf8");
  const sha256 = sha256Hex(file);
  const post = (p, body) => route("POST", p, new URL(`http://127.0.0.1${p}`), async () => body);
  let offset = 0;
  let res;
  while (offset < file.length) {
    res = await post("/fleet/api/handoff-files", { sha256, name: "GTM plan (fixture).pdf", mimeType: "application/pdf", size: file.length, offset, data: file.subarray(offset, offset + MAX_HANDOFF_CHUNK_BYTES).toString("base64") });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    offset = res.body.file.received;
  }
  assert.equal(res.body.file.status, "complete");
  const sent = await post("/fleet/api/send", { threadKey: key, message: "Use the attached plan as the source.", files: [{ id: sha256, name: "GTM plan (fixture).pdf" }], idempotencyKey: "act_mac_file" });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.delivery.status, "sent");
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].files, [{ id: sha256, name: "GTM plan (fixture).pdf" }]);
  assert.equal(delivered[0].message, "Use the attached plan as the source.");
  // A path or a malformed reference is refused before anything happens.
  const bad = await post("/fleet/api/send", { threadKey: key, message: "x", files: [{ id: "/Users/spencer/Desktop/plan.pdf" }] });
  assert.equal(bad.status, 400);
});

test("an unavailable source file blocks the whole handoff: nothing is sent", async (t) => {
  const { supervisor, delivered } = fixture(t);
  const key = paseoChat(supervisor);
  const missing = sha256Hex(Buffer.from("never uploaded"));
  const result = await supervisor.sendOwnerMessage(key, "Here is the plan.", { files: [{ id: missing, name: "plan.pdf" }] });
  assert.equal(result.delivery.status, "blocked");
  assert.match(result.delivery.detail, /never finished uploading.*nothing was sent/i);
  assert.equal(delivered.length, 0);
});

test("a busy session holds words and files together, then sends them once", async (t) => {
  const { supervisor, delivered } = fixture(t);
  const key = paseoChat(supervisor, "paseo:host.busy", { agentStatus: "running" });
  const blob = supervisor.handoffBlobs.putBytes(Buffer.from("synthetic attachment"), { name: "notes.txt", mimeType: "text/plain" });
  const first = await supervisor.sendOwnerMessage(key, "Read the attached notes.", { files: [{ id: blob.id, name: "notes.txt" }], idempotencyKey: "act_busy" });
  assert.equal(first.delivery.status, "queued");
  // A retry of the same approval while it waits is the same queued handoff.
  await supervisor.sendOwnerMessage(key, "Read the attached notes.", { files: [{ id: blob.id, name: "notes.txt" }], idempotencyKey: "act_busy" });
  const queued = supervisor.store.queuedOwnerMessages(key);
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0].files, [{ id: blob.id, name: "notes.txt" }]);
  assert.equal(delivered.length, 0);
  // The same words with a different file are a different message.
  const other = supervisor.handoffBlobs.putBytes(Buffer.from("other attachment"), { name: "other.txt", mimeType: "text/plain" });
  await supervisor.sendOwnerMessage(key, "Read the attached notes.", { files: [{ id: other.id, name: "other.txt" }] });
  assert.equal(supervisor.store.queuedOwnerMessages(key).length, 2);

  const idle = { ...supervisor.knownThreads.get(key), agentStatus: "idle" };
  await supervisor.drainQueuedOwnerMessages({ byKey: new Map([[key, idle]]) });
  assert.equal(delivered.length, 1, "FIFO: one per drain");
  assert.deepEqual(delivered[0].files, [{ id: blob.id, name: "notes.txt" }]);
  await supervisor.drainQueuedOwnerMessages({ byKey: new Map([[key, idle]]) });
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered[1].files, [{ id: other.id, name: "other.txt" }]);
  await supervisor.drainQueuedOwnerMessages({ byKey: new Map([[key, idle]]) });
  assert.equal(delivered.length, 2, "nothing sent twice");
});

// Paseo delivery: the file goes to the chat's own host, is checked, and the
// one message names it. Retrying reuses the upload; a host that cannot take
// files, or takes them wrong, gets nothing at all.
function paseoSetup(t, { uploadFile, agent: agentExtra = {} } = {}) {
  const dir = tmp(t, "paseo-files-");
  const blobs = new HandoffBlobStore({ dir: path.join(dir, "blobs") });
  const initial = { id: "chat", status: "idle", updatedAt: "2026-11-30T00:00:00Z", cwd: "/home/dev/repos/site", workspaceId: "workspace", ...agentExtra };
  const sent = [];
  const uploads = [];
  const responded = [];
  let confirmed = true;
  const ref = {
    refresh: async () => {}, current: () => initial,
    send: async (text, options) => { sent.push({ text, options }); },
    respondPermission: async (...args) => { responded.push(args); },
    timeline: { refetch: async () => ({ agent: initial, entries: confirmed && sent.length ? [{ item: { type: "user_message", messageId: sent.at(-1).options.messageId }, turnId: "turn-1", timestamp: initial.updatedAt, seqEnd: 1 }, { item: { type: "assistant_message", text: "reading" }, turnId: "turn-1", seqStart: 2 }] : [] }) }
  };
  const client = {
    connect: async () => {}, close: async () => {},
    hosts: { list: async () => ({ self: { serverId: "host" }, hosts: [] }) },
    agents: { ref: () => ref },
    ...(uploadFile === null ? {} : {
      uploadFile: uploadFile ?? (async (input) => {
        uploads.push(input);
        return { requestId: "r", error: null, file: { type: "uploaded_file", id: `upload_${uploads.length}`, fileName: input.fileName, mimeType: input.mimeType, size: input.bytes.byteLength, path: `/home/dev/.paseo/uploads/upload_${uploads.length}/${input.fileName}` } };
      })
    })
  };
  const args = { config: { paseo: { enabled: true } }, thread: paseoThread(initial, "host"), text: "Use the attached plan.", store: { dir }, actionId: "action", base: { messageHash: "hash", playbook: "owner-message" }, factory: () => client, blobs };
  return { args, sent, uploads, blobs, dir, responded, setConfirmed: (v) => { confirmed = v; } };
}

test("Paseo delivery uploads the file to the chat's host, verifies it, and names it in the one message", async (t) => {
  const f = paseoSetup(t);
  const bytes = Buffer.from("synthetic Mac file\n");
  const blob = f.blobs.putBytes(bytes, { name: "plan.md", mimeType: "text/markdown" });
  const result = await deliverPaseo({ ...f.args, files: [{ id: blob.id, name: "plan.md" }] });
  assert.equal(result.status, "sent");
  assert.equal(f.uploads.length, 1);
  assert.deepEqual(Buffer.from(f.uploads[0].bytes), bytes);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /^Use the attached plan\.\n\n---\nAttached by the owner/);
  assert.match(f.sent[0].text, new RegExp(`plan\\.md: ${bytes.length} bytes, sha256 ${blob.id}\\n  /home/dev/\\.paseo/uploads/upload_1/plan\\.md`));
  // A later handoff of the same file to the same host reuses that upload.
  const second = await deliverPaseo({ ...f.args, actionId: "action-2", base: { messageHash: "hash-2", playbook: "owner-message" }, files: [{ id: blob.id, name: "plan.md" }] });
  assert.equal(f.uploads.length, 1, "uploaded once");
  assert.ok(["sent", "blocked"].includes(second.status));
});

test("a host that cannot take files, or takes them wrong, receives nothing", async (t) => {
  const noUpload = paseoSetup(t, { uploadFile: null });
  const blob = noUpload.blobs.putBytes(Buffer.from("x"), { name: "a.txt", mimeType: "text/plain" });
  const refused = await deliverPaseo({ ...noUpload.args, files: [{ id: blob.id, name: "a.txt" }] });
  assert.equal(refused.status, "blocked");
  assert.match(refused.detail, /can't receive files.*nothing was sent/);
  assert.equal(noUpload.sent.length, 0);

  const truncating = paseoSetup(t, { uploadFile: async (input) => ({ requestId: "r", error: null, file: { type: "uploaded_file", id: "u", fileName: input.fileName, mimeType: input.mimeType, size: input.bytes.byteLength - 1, path: "/tmp/u" } }) });
  const blob2 = truncating.blobs.putBytes(Buffer.from("abcdef"), { name: "b.txt", mimeType: "text/plain" });
  const short = await deliverPaseo({ ...truncating.args, files: [{ id: blob2.id, name: "b.txt" }] });
  assert.equal(short.status, "blocked");
  assert.match(short.detail, /arrived as 5 bytes instead of 6; nothing was sent/);
  assert.equal(truncating.sent.length, 0);

  const failing = paseoSetup(t, { uploadFile: async () => ({ requestId: "r", error: "disk full", file: null }) });
  const blob3 = failing.blobs.putBytes(Buffer.from("abc"), { name: "c.txt", mimeType: "text/plain" });
  const full = await deliverPaseo({ ...failing.args, files: [{ id: blob3.id, name: "c.txt" }] });
  assert.equal(full.status, "blocked");
  assert.match(full.detail, /refused "c\.txt" \(disk full\); nothing was sent/);
  assert.equal(failing.sent.length, 0);
});

test("files never go by a non-Paseo route: the handoff is refused whole", async () => {
  const { createExecutor } = await import("../src/fleet/executor.js");
  const ran = [];
  const executor = createExecutor({ config: { paths: {}, bins: {}, limits: {} }, run: async (...args) => { ran.push(args); return { code: 0, stdout: "", stderr: "" }; } });
  const thread = { key: "codex:local:t1", kind: "codex", id: "t1", agentStatus: "idle", meta: {}, prRefs: [] };
  const result = await executor.deliver({ thread, message: "Read the file.", route: "codex-exec", playbook: "owner-message", files: [{ id: "a".repeat(64), name: "f.txt" }] });
  assert.equal(result.status, "blocked");
  assert.equal(ran.length, 0);
});

test("from the main: a long brief crosses the link in bounded chunks and arrives as one pointer send", async (t) => {
  const { createFleetCapability, RemoteFleetSupervisor } = await import("../src/fleet/remote.js");
  const { supervisor, delivered } = fixture(t);
  const key = paseoChat(supervisor);
  const capability = createFleetCapability(supervisor);
  const bodies = [];
  const runtime = { nodeCapabilities: { dispatch: async (...args) => {
    bodies.push({ path: args[3]?.path, bytes: Buffer.byteLength(JSON.stringify(args[3]?.body ?? {})) });
    return capability.invoke(args[2], args[3]);
  } } };
  const remote = new RemoteFleetSupervisor({ runtime, nodeId: "fleet-computer" });
  const brief = syntheticBrief(1500);
  assert.ok(Buffer.byteLength(brief) > 256 * 1024, "larger than one link request");
  const result = await remote.sendOwnerMessage(key, brief, { idempotencyKey: "act_remote_brief" });
  assert.equal(result.delivery.status, "sent");
  const chunks = bodies.filter((b) => b.path === "/fleet/api/handoff-files");
  assert.ok(chunks.length >= 3);
  assert.ok(bodies.every((b) => b.bytes < 256 * 1024), "every request fits the link");
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].message, /attached as a file instead of being split or shortened/);
  assert.equal(supervisor.handoffBlobs.read(delivered[0].files[0].id).bytes.toString("utf8"), brief);
});

// Codex review of #418 (head ed169bd6): four ways a handoff could lose or
// misattribute files.

test("a pending receipt for the same words never absorbs a handoff with different files", async (t) => {
  const f = paseoSetup(t);
  const a = f.blobs.putBytes(Buffer.from("first attachment"), { name: "a.md", mimeType: "text/markdown" });
  const b = f.blobs.putBytes(Buffer.from("second attachment"), { name: "b.md", mimeType: "text/markdown" });
  // The first handoff went out but its turn was never confirmed: pending.
  f.setConfirmed(false);
  const first = await deliverPaseo({ ...f.args, files: [{ id: a.id, name: "a.md" }] });
  assert.equal(first.status, "blocked");
  assert.equal(f.sent.length, 1);
  // Same words, a different file: not "the earlier send", so it is not
  // reported as delivered without uploading or sending anything.
  f.setConfirmed(true);
  const second = await deliverPaseo({ ...f.args, actionId: "action-b", files: [{ id: b.id, name: "b.md" }] });
  assert.notEqual(second.reconciled, true);
  assert.ok(f.uploads.some((u) => u.fileName === "b.md"), "the new file was uploaded");
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].text, /b\.md/);
});

test("eight selected files plus a long text keep all nine references through a busy queue", async (t) => {
  const { supervisor, delivered } = fixture(t);
  const key = paseoChat(supervisor, "paseo:host.eight", { agentStatus: "running" });
  const picked = Array.from({ length: 8 }, (_, i) => supervisor.handoffBlobs.putBytes(Buffer.from(`file ${i}`), { name: `f${i}.txt`, mimeType: "text/plain" }));
  const refs = picked.map((b, i) => ({ id: b.id, name: `f${i}.txt` }));
  const result = await supervisor.sendOwnerMessage(key, syntheticBrief(200), { files: refs });
  assert.equal(result.delivery.status, "queued");
  const queued = supervisor.store.queuedOwnerMessages(key)[0];
  assert.equal(queued.files.length, 9);
  assert.match(queued.files[0].name, /^owner-message-/);
  assert.deepEqual(queued.files.slice(1), refs, "every selected file, in order");
  // Nine of the owner's own files is still too many, and says so.
  const ninth = supervisor.handoffBlobs.putBytes(Buffer.from("file 8"), { name: "f8.txt", mimeType: "text/plain" });
  const tooMany = await supervisor.sendOwnerMessage(key, "x", { files: [...refs, { id: ninth.id, name: "f8.txt" }] });
  assert.equal(tooMany.delivery.status, "blocked");
  assert.match(tooMany.delivery.detail, /at most 8 files/);
  assert.equal(delivered.length, 0);
});

test("the store ceiling holds across uploads in flight together and for long texts", (t) => {
  const store = new HandoffBlobStore({ dir: tmp(t, "blobs-cap-"), maxBytes: 1_000_000 });
  const declare = (seed, size) => {
    const bytes = Buffer.alloc(size, seed);
    return { bytes, sha256: sha256Hex(bytes) };
  };
  const one = declare(1, 600_000);
  const two = declare(2, 600_000);
  const chunk = (d, offset) => ({ sha256: d.sha256, name: `f${d.bytes[0]}.bin`, size: d.bytes.length, offset, data: d.bytes.subarray(offset, offset + MAX_HANDOFF_CHUNK_BYTES).toString("base64") });
  assert.equal(store.putChunk(chunk(one, 0)).status, "partial");
  // The second upload reserves its full size up front: refused before a byte.
  assert.throws(() => store.putChunk(chunk(two, 0)), /store is full/);
  // A long owner text goes through the same ceiling.
  assert.throws(() => store.putBytes(Buffer.alloc(500_000, 3), { name: "owner-message-x.md", mimeType: "text/markdown" }), /store is full/);
  // The first upload still completes.
  let offset = MAX_HANDOFF_CHUNK_BYTES;
  let res;
  while (offset < one.bytes.length) { res = store.putChunk(chunk(one, offset)); offset = res.received ?? one.bytes.length; }
  assert.equal(res.status, "complete");
  assert.ok(store.usedBytes() <= 1_000_000);
});

test("a handoff with files waits behind a pending question instead of answering it", async (t) => {
  const f = paseoSetup(t, { agent: { pendingPermissions: [{ id: "question-1", kind: "question", input: { questions: [{ question: "Which directory?", options: [] }] } }] } });
  const blob = f.blobs.putBytes(Buffer.from("the brief"), { name: "brief.md", mimeType: "text/markdown" });
  const thread = { ...f.args.thread, meta: { ...f.args.thread.meta, pendingCard: { requestId: "question-1", items: [{ freeText: true, question: "Which directory?" }] } } };
  const result = await deliverPaseo({ ...f.args, thread, holdOnPermission: "tool", files: [{ id: blob.id, name: "brief.md" }] });
  assert.equal(result.status, "busy");
  assert.equal(result.permissionRequired, true);
  assert.equal(f.responded.length, 0, "the question is not answered with a pointer");
  assert.equal(f.uploads.length, 0);
  assert.equal(f.sent.length, 0);
});

test("words already in the chat do not stop a new attachment from being delivered", async (t) => {
  const { supervisor, delivered } = fixture(t);
  const text = "Use the attached plan as the single source for the website switching motion work.";
  const key = paseoChat(supervisor, "paseo:host.dup", { lastUserAt: "2026-11-30T11:59:00.000Z", lastUserText: text });
  // The same words alone are still recognised as already in the chat.
  const plain = await supervisor.sendOwnerMessage(key, text);
  assert.equal(plain.delivery.status, "blocked");
  assert.equal(plain.delivery.duplicate, true);
  assert.equal(delivered.length, 0);
  // The same words with a file the chat has never had go out, once.
  const blob = supervisor.handoffBlobs.putBytes(Buffer.from("synthetic plan"), { name: "plan.md", mimeType: "text/markdown" });
  const withFile = await supervisor.sendOwnerMessage(key, text, { files: [{ id: blob.id, name: "plan.md" }], idempotencyKey: "act_dup_file" });
  assert.equal(withFile.delivery.status, "sent");
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].files, [{ id: blob.id, name: "plan.md" }]);
});

// Codex review of #418 (head 3ce4a6d4).

test("a lost reply on the main never borrows another handoff's receipt with different files", async () => {
  const { RemoteFleetSupervisor } = await import("../src/fleet/remote.js");
  const { SUPERVISOR_PREFIX, shortHash } = await import("../src/fleet/contracts.js");
  const { filesFingerprint } = await import("../src/fleet/handoff-blobs.js");
  const remote = new RemoteFleetSupervisor({ runtime: { nodeCapabilities: { dispatch: async () => { throw new Error("unreachable"); } } }, nodeId: "fleet-computer" });
  remote.refresh = async () => {};
  const words = "Use the attached plan.";
  const other = [{ id: "b".repeat(64), name: "other.md" }];
  const mine = [{ id: "a".repeat(64), name: "plan.md" }];
  const now = Date.now();
  remote.state = { ...remote.state, questions: [], actions: [{ id: "fa_other", threadKey: "paseo:host.chat", playbook: "owner-message", status: "sent", messageHash: shortHash(`${SUPERVISOR_PREFIX} ${words}`), filesHash: filesFingerprint(other), at: new Date(now).toISOString() }] };
  assert.equal(await remote.findSendReceipt("paseo:host.chat", words, now, new Set(), null, null, mine), null, "another attachment's send is not this one");
  assert.equal(await remote.findSendReceipt("paseo:host.chat", words, now, new Set(), null, null, null), null, "nor is it a plain-text send");
  const own = await remote.findSendReceipt("paseo:host.chat", words, now, new Set(), null, null, other);
  assert.equal(own?.id, "fa_other");
});

test("a prompt or a turn that starts while files upload holds the handoff instead of sending into it", async (t) => {
  const f = paseoSetup(t);
  const blob = f.blobs.putBytes(Buffer.from("the plan"), { name: "plan.md", mimeType: "text/markdown" });
  const agent = f.args.factory().agents.ref().current();
  const clientUpload = f.args.factory().uploadFile;
  // The upload itself is slow; during it the chat asks a tool permission.
  const promptDuring = { ...f.args, factory: () => ({ ...f.args.factory(), uploadFile: async (input) => { const r = await clientUpload(input); agent.pendingPermissions = [{ id: "permission-exec-1", kind: "tool", name: "CodexBash" }]; return r; } }) };
  const held = await deliverPaseo({ ...promptDuring, holdOnPermission: "tool", files: [{ id: blob.id, name: "plan.md" }] });
  assert.equal(held.status, "busy");
  assert.equal(held.permissionRequired, true);
  assert.equal(f.sent.length, 0, "nothing sent into the prompt");
  assert.equal(f.uploads.length, 1);

  // The prompt is answered; meanwhile a new turn starts during a re-upload check.
  delete agent.pendingPermissions;
  const turnDuring = { ...f.args, actionId: "action-turn", factory: () => ({ ...f.args.factory(), uploadFile: async () => { throw new Error("should reuse the earlier upload"); } }) };
  const realRefresh = f.args.factory().agents.ref().refresh;
  agent.status = "idle";
  let refreshed = 0;
  const ref = f.args.factory().agents.ref();
  ref.refresh = async () => { refreshed += 1; if (refreshed === 2) agent.status = "running"; return realRefresh(); };
  const queued = await deliverPaseo({ ...turnDuring, queue: true, files: [{ id: blob.id, name: "plan.md" }] });
  assert.equal(queued.status, "busy");
  assert.match(queued.detail, /started a turn while its files uploaded/);
  assert.equal(f.sent.length, 0);
  assert.equal(f.uploads.length, 1, "the earlier upload was reused, not repeated");
});

// Codex review of #418 (head f6d16b80).
test("restart recovery settles a held handoff only on a receipt for exactly its files", async (t) => {
  const { supervisor } = fixture(t);
  const { SUPERVISOR_PREFIX, shortHash } = await import("../src/fleet/contracts.js");
  const { filesFingerprint } = await import("../src/fleet/handoff-blobs.js");
  const key = paseoChat(supervisor, "paseo:host.restart");
  const words = "Use the attached plan.";
  const fileA = [{ id: "a".repeat(64), name: "a.md" }];
  const fileB = [{ id: "b".repeat(64), name: "b.md" }];
  const at = new Date(supervisor.now()).toISOString();
  supervisor.store.recordAction({ threadKey: key, playbook: "owner-message", status: "sent", messageHash: shortHash(`${SUPERVISOR_PREFIX} ${words}`), filesHash: filesFingerprint(fileA), at });
  const entry = { key: "act_b", threadKey: key, message: words, files: fileB, dispatchingAt: at };
  assert.equal(supervisor.reconcileHandoffDispatch(entry), null, "file A's send does not settle file B's handoff");
  const sameFiles = supervisor.reconcileHandoffDispatch({ ...entry, key: "act_a", files: fileA });
  assert.equal(sameFiles?.status, "delivered");
});

// Codex review of #418 (head 353874ae).
test("a file handoff's receipt is found by the text actually sent, attachment list included", async () => {
  const { reconcilePaseoReceipt } = await import("../src/fleet/paseo-delivery.js");
  const { shortHash } = await import("../src/fleet/contracts.js");
  const logical = "[OpenAGI supervisor] Use the attached plan.";
  const sentText = `${logical}\n\n---\nAttached by the owner (uploaded to this machine by the Supervisor; check with \`sha256sum\`):\n- plan.md: 8 bytes, sha256 ${"a".repeat(64)}\n  /home/dev/.paseo/uploads/upload_1/plan.md`;
  // A host that rebuilt history without client message ids: only text is left.
  const ref = { timeline: { refetch: async () => ({ agent: { status: "idle" }, hasOlder: false, entries: [
    { item: { type: "user_message", text: sentText }, turnId: "turn-1", seqEnd: 5 },
    { item: { type: "assistant_message", text: "Reading the plan." }, turnId: "turn-1", seqStart: 6 }
  ] }) } };
  const found = await reconcilePaseoReceipt(ref, { messageId: "lost-id", messageHash: shortHash(logical), wireHash: shortHash(sentText) });
  assert.equal(found.outcome, "delivered");
  // Without the wire hash the same history cannot be matched (the old receipt shape).
  const legacy = await reconcilePaseoReceipt(ref, { messageId: "lost-id", messageHash: shortHash(logical) });
  assert.notEqual(legacy.outcome, "delivered");
});

// Codex review of #418 (head 3fe6a50d).
test("a file accepted again after two weeks is not pruned before the send that uses it", (t) => {
  let now = Date.now();
  const store = new HandoffBlobStore({ dir: tmp(t, "blobs-age-"), now: () => now });
  const old = Buffer.from("plan picked again after two weeks");
  const sha256 = sha256Hex(old);
  assert.equal(store.putChunk({ sha256, name: "plan.md", mimeType: "text/markdown", size: old.length, offset: 0, data: old.toString("base64") }).status, "complete");
  now += 15 * 24 * 60 * 60_000;
  // The owner picks the same file again: complete at once, and renewed.
  assert.equal(store.putChunk({ sha256, name: "plan.md", mimeType: "text/markdown", size: old.length, offset: 0, data: old.toString("base64") }).status, "complete");
  // Another new file is stored (which prunes expired ones).
  store.putBytes(Buffer.from("a second file"), { name: "notes.md", mimeType: "text/markdown" });
  assert.equal(store.has(sha256), true, "the renewed file survives the prune");
  assert.deepEqual(store.read(sha256).bytes, old);
});

// Codex (#418): the same text stored earlier as a picked file (brief.txt)
// must still become a long-text reference, so a resumed handoff with eight
// picked files plus the text is prepared exactly as the first time.
test("a long text already stored under another name still gets its own long-text reference", async (t) => {
  const { supervisor } = fixture(t);
  const text = syntheticBrief(200);
  assert.ok(text.length > INLINE_TEXT_MAX);
  const bytes = Buffer.from(text, "utf8");
  const picked = supervisor.handoffBlobs.putBytes(bytes, { name: "brief.txt", mimeType: "text/plain" });
  assert.equal(picked.name, "brief.txt");
  const { longTextArtifact, isLongTextRef, longTextFileName } = await import("../src/fleet/handoff-blobs.js");
  const artifact = longTextArtifact(supervisor.handoffBlobs, text);
  assert.equal(artifact.file.id, picked.id);
  assert.equal(artifact.file.name, longTextFileName(bytes));
  assert.ok(isLongTextRef(artifact.file), "counted as the message, not a picked file");

  // Eight picked files plus the text: prepared once, then prepared again on a resume.
  const files = Array.from({ length: 8 }, (_, i) => {
    const b = supervisor.handoffBlobs.putBytes(Buffer.from(`synthetic file ${i}\n`), { name: `f${i}.md`, mimeType: "text/markdown" });
    return { id: b.id, name: b.name };
  });
  const first = supervisor.prepareHandoffPayload(text, files);
  assert.equal(first.error, undefined, first.error);
  assert.equal(first.files.length, 9);
  const resumed = supervisor.prepareHandoffPayload(first.text, first.files);
  assert.equal(resumed.error, undefined, `a resume is prepared the same way: ${resumed.error}`);
  assert.equal(resumed.files.length, 9);
});
