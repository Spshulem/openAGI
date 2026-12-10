// Spencer (2026-12-02): Peri once opened his Mac's ~/Downloads/Pull in
// Finder, but the Supervisor could not resolve "this Mac" (several ready
// computer-use nodes, opaque ids, the message's device not identified), and
// fleet handoff could forward images only, not a selected local folder, to a
// remote coding chat. Seeing Finder, or passing a Mac path to a Linux agent,
// is not a transfer. All data here is synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalFilesCapability, LOCAL_FILES_CAPABILITY } from "../src/local-files-capability.js";
import { isThisDeviceSelector, resolveSourceNode } from "../src/node-origin.js";
import { registerLocalFileHandoffTool } from "../src/fleet/local-file-handoff.js";
import { registerComputerUseTools } from "../src/integrations/computer-use.js";
import { ComputerUseLog } from "../src/computer-use-log.js";
import { PendingActionStore } from "../src/pending-actions.js";
import { ToolRegistry } from "../src/tool-registry.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { MAX_HANDOFF_FILE_BYTES, sha256Hex } from "../src/fleet/handoff-blobs.js";
import { LOCAL_FILES_MAX_BYTES } from "../src/local-files-capability.js";
import { ownerPrincipal } from "../src/owner-authority.js";
import { AUTO_APPROVE_CATEGORIES } from "../src/fleet/preferences.js";

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A synthetic home with ~/Downloads/Pull: nested files, a dotfile, a hidden
// folder, and a link pointing outside the shared folders.
function fixtureHome(t) {
  const home = tmp(t, "handoff-home-");
  const pull = path.join(home, "Downloads", "Pull");
  fs.mkdirSync(path.join(pull, "calls", "week-1"), { recursive: true });
  fs.mkdirSync(path.join(home, "Private"), { recursive: true });
  fs.writeFileSync(path.join(pull, "summary.md"), "# Synthetic pull summary\n");
  fs.writeFileSync(path.join(pull, "calls", "week-1", "notes.txt"), "synthetic call notes\n");
  fs.writeFileSync(path.join(pull, "calls", "data.bin"), Buffer.alloc(200_000, 7));
  fs.writeFileSync(path.join(pull, ".env"), "TOKEN=not-real\n");
  fs.mkdirSync(path.join(pull, ".cache"));
  fs.writeFileSync(path.join(pull, ".cache", "x"), "x");
  fs.writeFileSync(path.join(home, "Private", "secret.txt"), "never shared\n");
  fs.symlinkSync(path.join(home, "Private", "secret.txt"), path.join(pull, "link-to-secret.txt"));
  return { home, pull };
}

function readyNode(nodeId, name, capabilityId, extra = {}) {
  return { nodeId, name, capabilities: [{ id: capabilityId, ready: true, operations: ["inspect", "pack", "read", "discard", "session.start"] }], ...extra };
}

test("local-files hands off only an explicit path under a shared folder, without links or hidden files", async (t) => {
  const { home, pull } = fixtureHome(t);
  const cap = createLocalFilesCapability({ home, env: {}, outboxDir: tmp(t, "outbox-") });
  const info = await cap.invoke("inspect", { path: "~/Downloads/Pull" });
  assert.deepEqual({ kind: info.kind, files: info.files, skipped: info.skipped }, { kind: "folder", files: 3, skipped: { hidden: 2, links: 1, other: 0 } });
  for (const bad of ["~/Private/secret.txt", path.join(home, "Private"), "~/Downloads", "~/Downloads/Pull/.env", "Downloads/Pull", "~/Downloads/../Private"]) {
    await assert.rejects(cap.invoke("inspect", { path: bad }), /outside the folders|not the shared folder|Hidden files|full path|Nothing at/, bad);
  }
  const packed = await cap.invoke("pack", { path: "~/Downloads/Pull", expect: { files: info.files, bytes: info.bytes, fingerprint: info.fingerprint } });
  assert.equal(packed.name, "Pull.tar");
  assert.equal(packed.size, info.archiveBytes, "inspect predicts the archive's exact size");
  // The archive round-trips through the system tar, byte for byte.
  let bytes = Buffer.alloc(0);
  for (let offset = 0; offset < packed.size;) {
    const chunk = await cap.invoke("read", { archiveId: packed.archiveId, offset });
    const data = Buffer.from(chunk.data, "base64");
    assert.ok(data.length <= 160 * 1024);
    bytes = Buffer.concat([bytes, data]);
    offset += data.length;
  }
  assert.equal(sha256Hex(bytes), packed.sha256);
  const out = tmp(t, "extract-");
  fs.writeFileSync(path.join(out, "Pull.tar"), bytes);
  execFileSync("tar", ["-xf", "Pull.tar"], { cwd: out });
  assert.equal(fs.readFileSync(path.join(out, "Pull", "calls", "week-1", "notes.txt"), "utf8"), "synthetic call notes\n");
  assert.deepEqual(fs.readFileSync(path.join(out, "Pull", "calls", "data.bin")), fs.readFileSync(path.join(pull, "calls", "data.bin")));
  assert.equal(fs.existsSync(path.join(out, "Pull", ".env")), false);
  assert.equal(fs.existsSync(path.join(out, "Pull", "link-to-secret.txt")), false, "a link is never followed out of the folder");
  // A folder that changed after approval is not packed silently.
  fs.writeFileSync(path.join(pull, "late.txt"), "added after approval\n");
  await assert.rejects(cap.invoke("pack", { path: "~/Downloads/Pull", expect: { files: info.files, bytes: info.bytes, fingerprint: info.fingerprint } }), /changed since it was approved/);
  await assert.rejects(cap.invoke("pack", { path: "~/Downloads/Pull", expect: { files: info.files, bytes: info.bytes } }), /approved fingerprint/, "no pack without the approved fingerprint");
  await cap.invoke("discard", { archiveId: packed.archiveId });
  await assert.rejects(cap.invoke("read", { archiveId: packed.archiveId, offset: 0 }), /gone/);
  // Turned off by the owner: not ready, nothing shared.
  const off = createLocalFilesCapability({ home, env: { OPENAGI_HANDOFF_FILES: "0" }, outboxDir: tmp(t, "outbox-") });
  assert.equal((await off.health()).capability.ready, false);
});

test("'this Mac' is the computer the owner's message came from; otherwise a name, or the only one", () => {
  const nodes = [
    readyNode("node-main", "distiller (main)", "computer-use", { local: true }),
    readyNode("node-mbp", "Fixture MacBook Pro", "computer-use"),
    readyNode("node-mini", "Fixture Mac mini", "computer-use")
  ];
  const facade = {
    list: () => nodes,
    resolve: (_id, { nodeId }) => nodes.find((n) => n.nodeId === nodeId || n.name === nodeId) ?? null
  };
  const fromMbp = { __owner: { kind: "owner", via: "owner", nodeId: "node-mbp" } };
  assert.equal(resolveSourceNode(facade, "computer-use", { selector: "this Mac", context: fromMbp }).node.nodeId, "node-mbp");
  assert.equal(resolveSourceNode(facade, "computer-use", { context: fromMbp }).via, "origin");
  assert.equal(resolveSourceNode(facade, "computer-use", { selector: "Fixture Mac mini", context: fromMbp }).node.nodeId, "node-mini");
  // Typed on the main itself: "this computer" is the main.
  assert.equal(resolveSourceNode(facade, "computer-use", { selector: "this computer", context: { __owner: { nodeId: null } } }).node.nodeId, "node-main");
  // A message whose device is unknown (no principal) and several ready: ask, by name.
  assert.throws(() => resolveSourceNode({ list: () => nodes.filter((n) => !n.local), resolve: () => null }, "computer-use", { context: {} }),
    /More than one computer is ready \(Fixture MacBook Pro \(node-mbp\), Fixture Mac mini \(node-mini\)\)/);
  // The sending Mac is paired but not ready: say so instead of picking another.
  const notReady = [{ nodeId: "node-mbp", name: "Fixture MacBook Pro", capabilities: [{ id: "computer-use", ready: false }] }, nodes[2]];
  assert.throws(() => resolveSourceNode({ list: () => notReady, resolve: () => null }, "computer-use", { selector: "this Mac", context: fromMbp }), /paired but not ready/);
  assert.equal(isThisDeviceSelector("my MacBook"), true);
  assert.equal(isThisDeviceSelector("Mac mini"), false);
});

test("computer use resolves 'this Mac' to the sending device when several are ready", async (t) => {
  const dataDir = tmp(t, "cu-origin-");
  const tools = new ToolRegistry();
  const records = [readyNode("node-mbp", "Fixture MacBook Pro", "computer-use"), readyNode("node-mini", "Fixture Mac mini", "computer-use")];
  const runtime = {
    tools, computerUseLog: new ComputerUseLog({ dir: path.join(dataDir, "cu") }), observations: { search: async () => [] },
    nodeCapabilities: {
      refresh: async () => records, list: () => records,
      resolve: (_id, s = {}) => records.find((r) => r.nodeId === s.nodeId || r.name === s.nodeName) ?? null
    }
  };
  registerComputerUseTools(tools, runtime);
  const start = tools.get("start_computer_use_session");
  const pinned = await start.prepareApprovalArgs({ goal: "Open the Pull folder", node: "this Mac" }, { sessionId: "chat:1", __owner: { nodeId: "node-mbp" } });
  assert.equal(pinned.nodeId, "node-mbp");
  assert.equal(pinned.nodeName, "Fixture MacBook Pro");
  await assert.rejects(start.prepareApprovalArgs({ goal: "Open the Pull folder" }, { sessionId: "chat:2" }), /More than one computer is ready/);
});

test("fleet_handoff_local_files: one approval, the folder lands on the chat's machine, with a receipt", async (t) => {
  const { home } = fixtureHome(t);
  const dataDir = tmp(t, "handoff-sup-");
  const delivered = [];
  const supervisor = new FleetSupervisor({
    dataDir, runtime: { events: { emit() {} } },
    config: { enabled: false, mode: "propose", paseo: { enabled: false } },
    deps: { executor: { deliver: async (input) => {
      delivered.push(input);
      const blob = supervisor.handoffBlobs.describe(input.files[0].id);
      return { status: "sent", route: "paseo-send", actionId: "fa_1",
        uploadedFiles: [{ name: input.files[0].name, size: blob.size, sha256: input.files[0].id, path: `/home/dev/.paseo/uploads/upload_1/${input.files[0].name}` }] };
    } } }
  });
  const key = "paseo:host.website";
  supervisor.knownThreads.set(key, { key, kind: "paseo", id: "website", title: "Website (fixture)", agentStatus: "idle", meta: { serverId: "host" }, prRefs: [] });
  supervisor.threadDetail = async (k) => (k === key ? { title: "Website (fixture)" } : null);
  const mbp = createLocalFilesCapability({ home, env: {}, outboxDir: tmp(t, "mbp-outbox-") });
  const nodes = [readyNode("node-mbp", "Fixture MacBook Pro", LOCAL_FILES_CAPABILITY), readyNode("node-mini", "Fixture Mac mini", LOCAL_FILES_CAPABILITY)];
  const dispatched = [];
  const runtime = {
    fleetSupervisor: supervisor,
    nodeCapabilities: {
      refresh: async () => nodes, list: () => nodes, resolve: () => null,
      dispatch: async (nodeId, capability, operation, payload) => {
        dispatched.push([nodeId, operation]);
        if (nodeId !== "node-mbp") throw new Error("wrong computer");
        return mbp.invoke(operation, payload);
      }
    }
  };
  const tools = new ToolRegistry();
  tools.bindPendingActions(new PendingActionStore({ dir: path.join(dataDir, "pending") }));
  registerLocalFileHandoffTool(tools, runtime);
  const context = { sessionId: "chat:pull", channel: "local", from: "user", __owner: { nodeId: "node-mbp" } };
  const asked = await tools.invoke("fleet_handoff_local_files", { key, path: "~/Downloads/Pull" }, context);
  assert.equal(asked.result.status, "awaiting_confirmation");
  const pending = tools.pendingActions.get(asked.result.actionId);
  assert.equal(pending.args.sourceNodeId, "node-mbp");
  assert.equal(pending.args.files, 3);
  assert.match(pending.summary, /Copy ~\/Downloads\/Pull \(folder, 3 files, \d+ KB; skipped 2 hidden, 1 link\) from Fixture MacBook Pro \(this device\) into Website \(fixture\)/);
  assert.equal(delivered.length, 0, "nothing moves before the owner's yes");

  const done = await tools.invoke(pending.toolName, pending.args, { ...context, __confirmed: true, __confirmationActionId: asked.result.actionId });
  assert.equal(done.ok, true, done.error);
  const receipt = done.result;
  assert.equal(receipt.status, "sent");
  assert.equal(receipt.destination.path, "/home/dev/.paseo/uploads/upload_1/Pull.tar");
  assert.equal(receipt.destination.sha256, receipt.archive.sha256);
  assert.equal(delivered.length, 1, "one handoff");
  assert.match(delivered[0].message, /tar -xf/);
  assert.match(delivered[0].message, /private to this task/);
  assert.equal(supervisor.handoffBlobs.read(receipt.archive.sha256).bytes.length, receipt.archive.size);
  assert.ok(dispatched.every(([nodeId]) => nodeId === "node-mbp"), "only the approved computer is asked");
  assert.deepEqual(dispatched.map(([, op]) => op).filter((op) => op === "discard"), ["discard"], "the packed copy is dropped from the Mac's outbox");
});

test("an unavailable source or a non-Paseo destination is refused before anything is asked", async (t) => {
  const dataDir = tmp(t, "handoff-refuse-");
  const supervisor = new FleetSupervisor({ dataDir, runtime: { events: { emit() {} } }, config: { enabled: false, mode: "propose", paseo: { enabled: false } }, deps: { executor: { deliver: async () => ({ status: "sent" }) } } });
  supervisor.threadDetail = async (k) => ({ title: k });
  const nodes = [{ nodeId: "node-mbp", name: "Fixture MacBook Pro", capabilities: [{ id: LOCAL_FILES_CAPABILITY, ready: false }] }];
  const runtime = { fleetSupervisor: supervisor, nodeCapabilities: { refresh: async () => nodes, list: () => nodes, resolve: () => null, dispatch: async () => { throw new Error("must not dispatch"); } } };
  const tools = new ToolRegistry();
  tools.bindPendingActions(new PendingActionStore({ dir: path.join(dataDir, "pending") }));
  registerLocalFileHandoffTool(tools, runtime);
  const fromMbp = { sessionId: "chat:x", __owner: { nodeId: "node-mbp" } };
  const offline = await tools.invoke("fleet_handoff_local_files", { key: "paseo:host.a", path: "~/Downloads/Pull" }, fromMbp);
  assert.equal(offline.ok, false);
  assert.match(offline.error, /paired but not ready|No paired computer is ready/);
  const notPaseo = await tools.invoke("fleet_handoff_local_files", { key: "codex:local:t1", path: "~/Downloads/Pull" }, fromMbp);
  assert.equal(notPaseo.ok, false);
  assert.match(notPaseo.error, /only be handed to a Paseo chat/);
});

// Release coordinator (8191dbf6), 2026-12-02: two ready computers
// (BuildBots-Mac-mini.local and Spencers-MacBook-Pro-3.local) and a relayed
// request: pick the one that has the folder, ask only if still ambiguous,
// and name the computers instead of "unnamed".
test("with several ready computers and none named, the one that has the folder is the source", async (t) => {
  const { home } = fixtureHome(t);
  const emptyHome = tmp(t, "handoff-empty-home-");
  fs.mkdirSync(path.join(emptyHome, "Downloads"), { recursive: true });
  const dataDir = tmp(t, "handoff-haspath-");
  const supervisor = new FleetSupervisor({ dataDir, runtime: { events: { emit() {} } }, config: { enabled: false, mode: "propose", paseo: { enabled: false } }, deps: { executor: { deliver: async () => ({ status: "sent" }) } } });
  const key = "paseo:host.website";
  supervisor.threadDetail = async (k) => (k === key ? { title: "Website (fixture)" } : null);
  const caps = {
    "node-main": createLocalFilesCapability({ home: emptyHome, env: {}, outboxDir: tmp(t, "main-outbox-") }),
    "node-mini": createLocalFilesCapability({ home: emptyHome, env: {}, outboxDir: tmp(t, "mini-outbox-") }),
    "node-mbp": createLocalFilesCapability({ home, env: {}, outboxDir: tmp(t, "mbp-outbox-") })
  };
  const build = (withMain, mbpHome = home) => {
    caps["node-mbp"] = createLocalFilesCapability({ home: mbpHome, env: {}, outboxDir: tmp(t, "mbp-outbox-") });
    const nodes = [
      ...(withMain ? [readyNode("node-main", "buildbot3 (main)", LOCAL_FILES_CAPABILITY, { local: true })] : []),
      readyNode("node-mini", "BuildBots-Mac-mini.local", LOCAL_FILES_CAPABILITY),
      readyNode("node-mbp", "Spencers-MacBook-Pro-3.local", LOCAL_FILES_CAPABILITY)
    ];
    const runtime = { fleetSupervisor: supervisor, nodeCapabilities: { refresh: async () => nodes, list: () => nodes, resolve: () => null,
      dispatch: async (nodeId, _c, op, payload) => caps[nodeId].invoke(op, payload) } };
    const tools = new ToolRegistry();
    tools.bindPendingActions(new PendingActionStore({ dir: path.join(dataDir, `pending-${Math.random()}`) }));
    registerLocalFileHandoffTool(tools, runtime);
    return tools;
  };
  const relayed = { sessionId: "chat:relay", channel: "local", from: "user" };

  // Two Macs, no device on the request: only the MacBook has the folder.
  let tools = build(false);
  let asked = await tools.invoke("fleet_handoff_local_files", { key, path: "~/Downloads/Pull" }, relayed);
  assert.equal(asked.result?.status, "awaiting_confirmation", asked.error);
  let pending = tools.pendingActions.get(asked.result.actionId);
  assert.equal(pending.args.sourceNodeId, "node-mbp");
  assert.equal(pending.args.sourceVia, "has-path");
  assert.match(pending.summary, /from Spencers-MacBook-Pro-3\.local \(the only ready computer that has it\)/);

  // The main stood in for "this computer" (relayed, nothing named) and does not have it.
  tools = build(true);
  asked = await tools.invoke("fleet_handoff_local_files", { key, path: "~/Downloads/Pull" }, relayed);
  assert.equal(tools.pendingActions.get(asked.result.actionId).args.sourceNodeId, "node-mbp");

  // A named computer is never swapped for the one that has it.
  const named = await tools.invoke("fleet_handoff_local_files", { key, path: "~/Downloads/Pull", source: "buildbot3 (main)" }, relayed);
  assert.equal(named.ok, false);

  // The owner's own sending device is never swapped either.
  const fromMini = await build(false).invoke("fleet_handoff_local_files", { key, path: "~/Downloads/Pull" }, { ...relayed, __owner: { nodeId: "node-mini" } });
  assert.equal(fromMini.ok, false);

  // Nobody has it: ask, naming the computers.
  tools = build(false, emptyHome);
  const none = await tools.invoke("fleet_handoff_local_files", { key, path: "~/Downloads/Pull" }, relayed);
  assert.equal(none.ok, false);
  assert.match(none.error, /None of the ready computers \(BuildBots-Mac-mini\.local \(node-mini\), Spencers-MacBook-Pro-3\.local \(node-mbp\)\)/);
  assert.doesNotMatch(none.error, /unnamed/);

  // Both have it: ask, naming both.
  caps["node-mini"] = createLocalFilesCapability({ home, env: {}, outboxDir: tmp(t, "mini-outbox2-") });
  tools = build(false);
  const both = await tools.invoke("fleet_handoff_local_files", { key, path: "~/Downloads/Pull" }, relayed);
  assert.equal(both.ok, false);
  assert.match(both.error, /BuildBots-Mac-mini\.local .*Spencers-MacBook-Pro-3\.local .*all have ~\/Downloads\/Pull; name the computer/);
});

test("computer names in a 'which computer' question are names, never 'unnamed'", () => {
  const nodes = [readyNode("2b6f0c1e", null, "computer-use"), readyNode("node-mbp", "Spencers-MacBook-Pro-3.local", "computer-use")];
  assert.throws(() => resolveSourceNode({ list: () => nodes, resolve: () => null }, "computer-use", { context: {} }), (error) => {
    assert.equal(error.code, "AMBIGUOUS_SOURCE");
    assert.match(error.message, /\(2b6f0c1e, Spencers-MacBook-Pro-3\.local \(node-mbp\)\)/);
    assert.doesNotMatch(error.message, /unnamed/);
    return true;
  });
});

// A fleet computer with one Paseo chat and a Mac whose local-files provider
// is real (synthetic home). Every delivery is recorded; nothing leaves.
function handoffRig(t, { home, keys = ["paseo:host.website"], threads = null, nodes = null } = {}) {
  const dataDir = tmp(t, "handoff-rig-");
  const delivered = [];
  const supervisor = new FleetSupervisor({
    dataDir, runtime: { events: { emit() {} } },
    config: { enabled: false, mode: "propose", paseo: { enabled: false } },
    deps: { executor: { deliver: async (input) => {
      delivered.push(input);
      const blob = supervisor.handoffBlobs.describe(input.files[0].id);
      return { status: "sent", route: "paseo-send", actionId: `fa_${delivered.length}`,
        uploadedFiles: [{ name: input.files[0].name, size: blob.size, sha256: input.files[0].id, path: `/home/dev/.paseo/uploads/upload_${delivered.length}/${input.files[0].name}` }] };
    } } }
  });
  for (const thread of threads ?? keys.map((key) => ({ key, kind: "paseo", id: key.split(".").pop(), title: `Chat ${key.split(".").pop()} (fixture)`, agentStatus: "idle", meta: { serverId: key.slice(6).split(".")[0] }, prRefs: [] }))) {
    supervisor.knownThreads.set(thread.key, thread);
  }
  supervisor.threadDetail = async (k) => (supervisor.knownThreads.has(k) ? { title: supervisor.knownThreads.get(k).title } : null);
  const mbp = createLocalFilesCapability({ home, env: {}, outboxDir: tmp(t, "rig-outbox-") });
  const list = nodes ?? [readyNode("node-mbp", "Fixture MacBook Pro", LOCAL_FILES_CAPABILITY)];
  const dispatched = [];
  const runtime = {
    fleetSupervisor: supervisor,
    nodeCapabilities: {
      refresh: async () => list, list: () => list, resolve: () => null,
      dispatch: async (nodeId, _capability, operation, payload) => {
        dispatched.push([nodeId, operation]);
        if (nodeId !== "node-mbp") throw new Error("wrong computer");
        return mbp.invoke(operation, payload);
      }
    }
  };
  const tools = new ToolRegistry();
  tools.bindPendingActions(new PendingActionStore({ dir: path.join(dataDir, "pending") }));
  registerLocalFileHandoffTool(tools, runtime);
  return { supervisor, tools, delivered, dispatched, mbp, runtime };
}

// Codex review 4764806684: on an authenticated owner turn, ownerInvoke runs a
// gated tool at once unless the tool insists; supervisorAutoApprove: false
// alone did not stop that, so private files could leave before any card.
test("an authenticated owner turn, even with every auto-approve on, only raises the card: nothing is packed", async (t) => {
  const { home } = fixtureHome(t);
  const { tools, delivered, dispatched } = handoffRig(t, { home });
  const allAuto = Object.fromEntries(Object.keys(AUTO_APPROVE_CATEGORIES).map((id) => [id, "auto"]));
  const context = {
    sessionId: "supervisor:pull", channel: "local", from: "user",
    __owner: ownerPrincipal("owner", "node-mbp"),
    __turn: { isSupervisorThread: true, supervisorAutoApprove: true, autoApproveCategories: allAuto, untrusted: false,
      intent: "send my ~/Downloads/Pull folder to the website chat", previousAssistantText: "Want me to hand ~/Downloads/Pull to the website chat?" }
  };
  const asked = await tools.invoke("fleet_handoff_local_files", { key: "paseo:host.website", path: "~/Downloads/Pull" }, context);
  assert.equal(asked.ok, true, asked.error);
  assert.equal(asked.result.status, "awaiting_owner_confirmation");
  assert.equal(asked.result.executed, false);
  assert.match(asked.result.say, /^Say 'yes \d+' to /);
  assert.deepEqual(dispatched.map(([, op]) => op), ["inspect"], "only inspected: nothing packed or read before the owner's yes");
  assert.equal(delivered.length, 0);
  const card = tools.pendingActions.get(asked.result.actionId);
  assert.equal(card.status, "pending");
  assert.equal(card.args.sourceNodeId, "node-mbp");
  assert.match(card.args.fingerprint, /^[0-9a-f]{64}$/);
});

// Codex review 4764806693: the fleet computer keeps at most 25 MB per
// handed-off file, so a source cap of 200 MB approved transfers that could
// never land. The archive (tar headers and padding included) must fit.
test("a path whose archive cannot fit one handoff is refused at inspect, before any approval", async (t) => {
  assert.equal(LOCAL_FILES_MAX_BYTES, MAX_HANDOFF_FILE_BYTES);
  const home = tmp(t, "handoff-big-");
  const big = path.join(home, "Downloads", "Big");
  fs.mkdirSync(big, { recursive: true });
  // Content just under the limit; its tar header, padding and end blocks are not.
  fs.writeFileSync(path.join(big, "a.bin"), "");
  fs.truncateSync(path.join(big, "a.bin"), MAX_HANDOFF_FILE_BYTES - 100);
  fs.writeFileSync(path.join(home, "Downloads", "huge.bin"), "");
  fs.truncateSync(path.join(home, "Downloads", "huge.bin"), 40 * 1024 * 1024);
  const cap = createLocalFilesCapability({ home, env: {}, outboxDir: tmp(t, "outbox-") });
  await assert.rejects(cap.invoke("inspect", { path: "~/Downloads/Big" }), /more than the 25 MB one handoff carries/);
  await assert.rejects(cap.invoke("inspect", { path: "~/Downloads/huge.bin" }), /More than 25 MB/);
  const { tools, dispatched } = handoffRig(t, { home });
  const asked = await tools.invoke("fleet_handoff_local_files", { key: "paseo:host.website", path: "~/Downloads/Big" }, { sessionId: "chat:big", __owner: { nodeId: "node-mbp" } });
  assert.equal(asked.ok, false);
  assert.match(asked.error, /one handoff carries/);
  assert.equal(tools.pendingActions.list({ status: "pending" }).length, 0, "no card the owner could approve");
  assert.deepEqual(dispatched.map(([, op]) => op), ["inspect"]);
});

// Codex review 4764806697: a known sending computer that is offline (the
// broker drops stale nodes) or not offering the capability is absent from
// the list, and "this Mac" then fell through to the only other ready one.
test("'this Mac' from a computer that is offline or not sharing is refused, never swapped for another", async (t) => {
  const mini = readyNode("node-mini", "Fixture Mac mini", LOCAL_FILES_CAPABILITY);
  const facade = {
    list: () => [mini], resolve: () => null,
    describe: (id) => (id === "node-mbp" ? { nodeId: id, name: "Fixture MacBook Pro", online: false, capabilities: [] } : null)
  };
  for (const selector of [null, "this Mac"]) {
    assert.throws(() => resolveSourceNode(facade, LOCAL_FILES_CAPABILITY, { selector, context: { __owner: ownerPrincipal("owner", "node-mbp") } }),
      /came from \(Fixture MacBook Pro \(node-mbp\)\) is offline\. Ready: Fixture Mac mini \(node-mini\); name one/);
  }
  // Online but not offering it (no describe on this facade): still refused.
  assert.throws(() => resolveSourceNode({ list: () => [mini], resolve: () => null }, "computer-use", { context: { __owner: { via: "owner", nodeId: "node-mbp" } } }),
    /came from \(node-mbp\) is not offering computer-use/);
  // A named computer still works, and a phone (not a computer) still means the only ready one.
  assert.equal(resolveSourceNode({ list: () => [mini], resolve: () => mini }, LOCAL_FILES_CAPABILITY, { selector: "Fixture Mac mini", context: { __owner: ownerPrincipal("owner", "node-mbp") } }).node.nodeId, "node-mini");
  assert.equal(resolveSourceNode(facade, LOCAL_FILES_CAPABILITY, { context: { __owner: ownerPrincipal("phone", "node-phone") } }).via, "only");
  // Through the tool: the handoff from the offline MacBook asks nothing of the Mac mini.
  const { home } = fixtureHome(t);
  const { tools, dispatched } = handoffRig(t, { home, nodes: [mini] });
  const asked = await tools.invoke("fleet_handoff_local_files", { key: "paseo:host.website", path: "~/Downloads/Pull" }, { sessionId: "chat:off", __owner: { nodeId: "node-mbp" } });
  assert.equal(asked.ok, false);
  assert.match(asked.error, /came from \(node-mbp\) is not offering local-files/);
  assert.equal(dispatched.length, 0);
});

// Codex review 4764806703: approval pinned only the file count and total
// bytes, so a same-length edit or a same-size replacement went through.
test("contents edited or replaced at the same size after approval are not packed", async (t) => {
  const { home, pull } = fixtureHome(t);
  const outbox = tmp(t, "outbox-");
  const cap = createLocalFilesCapability({ home, env: {}, outboxDir: outbox });
  const info = await cap.invoke("inspect", { path: "~/Downloads/Pull" });
  const expect = { files: info.files, bytes: info.bytes, fingerprint: info.fingerprint };
  const notes = path.join(pull, "calls", "week-1", "notes.txt");
  const original = fs.readFileSync(notes);
  fs.writeFileSync(notes, "SYNTHETIC call notes\n");
  assert.equal(fs.statSync(notes).size, original.length);
  await assert.rejects(cap.invoke("pack", { path: "~/Downloads/Pull", expect }), /changed since it was approved \(its contents differ\)/);
  // A same-size file under another name in place of the approved one.
  fs.writeFileSync(notes, original);
  fs.renameSync(notes, path.join(pull, "calls", "week-1", "notez.txt"));
  await assert.rejects(cap.invoke("pack", { path: "~/Downloads/Pull", expect }), /its contents differ/);
  fs.renameSync(path.join(pull, "calls", "week-1", "notez.txt"), notes);
  // A single file edited at the same length.
  const summary = path.join(pull, "summary.md");
  const fileInfo = await cap.invoke("inspect", { path: "~/Downloads/Pull/summary.md" });
  fs.writeFileSync(summary, "# SYNTHETIC pull summary\n");
  assert.equal(fs.statSync(summary).size, fileInfo.bytes);
  await assert.rejects(cap.invoke("pack", { path: "~/Downloads/Pull/summary.md", expect: { files: 1, bytes: fileInfo.bytes, fingerprint: fileInfo.fingerprint } }), /its contents differ/);
  assert.deepEqual(fs.readdirSync(outbox), [], "a refused pack leaves nothing in the outbox");
  // Back as approved: packs.
  fs.writeFileSync(summary, "# Synthetic pull summary\n");
  const ok = await cap.invoke("pack", { path: "~/Downloads/Pull", expect });
  assert.equal(ok.files, 3);
});

// Codex review 4764806709: _deliverOwnerMessage redirected an ordinary owner
// send from a dead, failed-over chat to its replacement, possibly on another
// Paseo host: files the owner approved for one chat landed in another.
test("a handoff whose approved chat failed over is refused, never redirected to the replacement", async (t) => {
  const { home } = fixtureHome(t);
  const oldKey = "paseo:hostA.website";
  const newKey = "paseo:hostB.website-continued";
  const threads = [
    { key: oldKey, kind: "paseo", id: "website", title: "Website (fixture)", agentStatus: "closed", meta: { serverId: "hostA" }, prRefs: [] },
    { key: newKey, kind: "paseo", id: "website-continued", title: "Website continued (fixture)", agentStatus: "idle", meta: { serverId: "hostB" }, prRefs: [] }
  ];
  const { supervisor, tools, delivered } = handoffRig(t, { home, threads });
  const context = { sessionId: "chat:fo", __owner: { nodeId: "node-mbp" } };
  const asked = await tools.invoke("fleet_handoff_local_files", { key: oldKey, path: "~/Downloads/Pull" }, context);
  const pending = tools.pendingActions.get(asked.result.actionId);
  // The failover lands while the approval is pending.
  supervisor.store.recordProviderFailover(oldKey, { newKey, failureSig: "fixture" });
  const done = await tools.invoke(pending.toolName, pending.args, { ...context, __confirmed: true, __confirmationActionId: asked.result.actionId });
  assert.equal(done.ok, false);
  assert.match(done.error, /Not handed off \(blocked\): the approved chat was replaced by paseo:hostB\.website-continued/);
  assert.equal(delivered.length, 0, "nothing reaches the replacement chat or its host");

  // Held behind a busy turn, then failed over before the queue drains: dropped, not redirected.
  supervisor.knownThreads.set(oldKey, { ...threads[0], agentStatus: "running" });
  supervisor.store.state.providerFailovers = {};
  const blob = supervisor.handoffBlobs.putBytes(Buffer.from("synthetic archive"), { name: "Pull.tar" });
  const held = await supervisor.sendOwnerMessage(oldKey, "handoff note", { files: [{ id: blob.id, name: "Pull.tar" }], exactThread: true });
  assert.equal(held.delivery.status, "queued", JSON.stringify(held.delivery));
  supervisor.knownThreads.set(oldKey, { ...threads[0], agentStatus: "closed" });
  supervisor.store.recordProviderFailover(oldKey, { newKey, failureSig: "fixture-2" });
  const drained = await supervisor.drainQueuedOwnerMessages();
  assert.deepEqual(drained.map((r) => [r.status, r.threadKey]), [["dropped-replaced", oldKey]]);
  assert.equal(delivered.length, 0);
  assert.equal(supervisor.store.queuedOwnerMessages().length, 0);
});

// Codex review 4764806723: two approved handoffs of the same unchanged folder
// shared one content-addressed outbox file, so the first one's discard broke
// the second mid-transfer.
test("two handoffs of the same folder each keep their own packed copy until they finish", async (t) => {
  const { home } = fixtureHome(t);
  const { tools, delivered, mbp, runtime } = handoffRig(t, { home, keys: ["paseo:host.website", "paseo:host.docs"] });
  const context = { sessionId: "chat:two", __owner: { nodeId: "node-mbp" } };
  const cards = [];
  for (const key of ["paseo:host.website", "paseo:host.docs"]) {
    const asked = await tools.invoke("fleet_handoff_local_files", { key, path: "~/Downloads/Pull" }, context);
    cards.push(tools.pendingActions.get(asked.result.actionId));
  }
  // The handoff that packs first then waits until the other one has packed,
  // uploaded, sent and discarded, and only then reads its own archive.
  const real = runtime.nodeCapabilities.dispatch;
  let discarded;
  const otherDone = new Promise((resolve) => { discarded = resolve; });
  let packs = 0;
  runtime.nodeCapabilities.dispatch = async (nodeId, capability, operation, payload) => {
    const out = await real(nodeId, capability, operation, payload);
    if (operation === "pack" && ++packs === 1) await otherDone;
    if (operation === "discard") discarded();
    return out;
  };
  const results = await Promise.all(cards.map((card) => tools.invoke(card.toolName, card.args, { ...context, __confirmed: true, __confirmationActionId: card.id })));
  for (const r of results) assert.equal(r.ok, true, r.error);
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered.map((d) => d.thread.key).sort(), ["paseo:host.docs", "paseo:host.website"]);
  assert.equal(results[0].result.archive.sha256, results[1].result.archive.sha256, "same content, same sha256");
  // The lifetimes directly: one pack's discard leaves another's copy readable.
  const info = await mbp.invoke("inspect", { path: "~/Downloads/Pull" });
  const expect = { files: info.files, bytes: info.bytes, fingerprint: info.fingerprint };
  const a = await mbp.invoke("pack", { path: "~/Downloads/Pull", expect });
  const b = await mbp.invoke("pack", { path: "~/Downloads/Pull", expect });
  assert.notEqual(a.archiveId, b.archiveId);
  assert.equal(a.sha256, b.sha256);
  await mbp.invoke("discard", { archiveId: a.archiveId });
  const chunk = await mbp.invoke("read", { archiveId: b.archiveId, offset: 0 });
  assert.ok(Buffer.from(chunk.data, "base64").length > 0);
  await assert.rejects(mbp.invoke("read", { archiveId: a.archiveId, offset: 0 }), /gone/);
});

// Codex (#431): a folder or file whose name is valid on disk but longer
// than the handoff store allows (160 with ".tar") must not be approved and
// then fail; its upload name is checked and shortened at inspect.
test("a long folder or file name gets an upload name the handoff store accepts, shown before approval", async (t) => {
  const { cleanHandoffFileName } = await import("../src/fleet/handoff-blobs.js");
  const home = tmp(t, "handoff-longname-");
  const longFolder = "F".repeat(200);
  const longFile = `${"n".repeat(200)}.md`;
  fs.mkdirSync(path.join(home, "Downloads", longFolder), { recursive: true });
  fs.writeFileSync(path.join(home, "Downloads", longFolder, "a.txt"), "synthetic\n");
  fs.writeFileSync(path.join(home, "Downloads", longFile), "synthetic\n");
  const cap = createLocalFilesCapability({ home, env: {}, outboxDir: tmp(t, "longname-outbox-") });
  for (const [rel, kind] of [[`~/Downloads/${longFolder}`, "folder"], [`~/Downloads/${longFile}`, "file"]]) {
    const info = await cap.invoke("inspect", { path: rel });
    assert.ok(info.uploadName.length <= 160, `${kind}: fits`);
    assert.doesNotThrow(() => cleanHandoffFileName(info.uploadName));
    assert.ok(info.uploadName.endsWith(kind === "folder" ? ".tar" : ".md"), `${kind}: keeps its type`);
    const packed = await cap.invoke("pack", { path: rel, expect: { files: info.files, bytes: info.bytes, fingerprint: info.fingerprint } });
    assert.equal(packed.name, info.uploadName, `${kind}: uploaded under the name inspected`);
    await cap.invoke("discard", { archiveId: packed.archiveId });
  }
  // A short name is untouched.
  fs.mkdirSync(path.join(home, "Downloads", "Pull"));
  fs.writeFileSync(path.join(home, "Downloads", "Pull", "x.md"), "synthetic\n");
  assert.equal((await cap.invoke("inspect", { path: "~/Downloads/Pull" })).uploadName, "Pull.tar");
});

// Codex (#431): the main relays the handoff to the fleet computer
// (OPENAGI_FLEET_NODE); "this chat or nothing" must cross both hops, so
// the fleet computer refuses a failover replacement before uploading.
test("the remote client and the send route carry the destination pin to the fleet computer", async () => {
  const { RemoteFleetSupervisor } = await import("../src/fleet/remote.js");
  const { createFleetRoute } = await import("../src/fleet/routes.js");
  const remote = new RemoteFleetSupervisor({ runtime: { nodeCapabilities: { dispatch: async () => ({}) } }, nodeId: "fleet-computer" });
  const bodies = [];
  remote.request = async (_m, p, body) => { bodies.push({ p, body }); return { delivery: { status: "sent" } }; };
  await remote.sendOwnerMessage("paseo:hostA.original", "The owner handed you a folder.", { files: [{ id: "a".repeat(64), name: "Pull.tar" }], idempotencyKey: "act_1", exactThread: true });
  await remote.sendOwnerMessage("paseo:hostA.original", "An ordinary message.", {});
  assert.equal(bodies[0].body.exactThread, true);
  assert.equal("exactThread" in bodies[1].body, false, "only pinned sends carry it");

  const seen = [];
  const supervisor = { sendOwnerMessage: async (key, message, opts) => { seen.push({ key, opts }); return { delivery: { status: "sent" } }; }, getState: () => ({}) };
  const route = createFleetRoute({ supervisor });
  const post = (body) => route("POST", "/fleet/api/send", new URL("http://127.0.0.1/fleet/api/send"), async () => body);
  await post({ threadKey: "paseo:hostA.original", message: "x", exactThread: true });
  await post({ threadKey: "paseo:hostA.original", message: "y" });
  assert.equal(seen[0].opts.exactThread, true, "forwarded to the real supervisor");
  assert.equal("exactThread" in seen[1].opts, false);
});

test("a shared folder beside the home folder keeps its absolute path through approval and pack", async (t) => {
  const parent = tmp(t, "handoff-sibling-");
  const home = path.join(parent, "owner");
  const shared = path.join(parent, "owner-shared");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(shared, "Pull"), { recursive: true });
  fs.writeFileSync(path.join(shared, "Pull", "a.md"), "synthetic\n");
  const cap = createLocalFilesCapability({ home, env: { OPENAGI_HANDOFF_ROOTS: shared }, outboxDir: tmp(t, "sibling-outbox-") });
  const info = await cap.invoke("inspect", { path: path.join(shared, "Pull") });
  assert.equal(info.path, path.join(shared, "Pull"), "not \"~-shared/Pull\"");
  const packed = await cap.invoke("pack", { path: info.path, expect: { files: info.files, bytes: info.bytes, fingerprint: info.fingerprint } });
  assert.equal(packed.files, 1);
  await cap.invoke("discard", { archiveId: packed.archiveId });
});

// Codex (#431): the archive keeps the approved tree, empty folders included,
// and an empty folder still arrives as a folder.
test("a folder handoff keeps empty subfolders, and an empty folder arrives as a folder", async (t) => {
  const home = tmp(t, "handoff-tree-");
  const root = path.join(home, "Downloads", "Pull");
  fs.mkdirSync(path.join(root, "calls", "week-2"), { recursive: true });
  fs.mkdirSync(path.join(root, "drafts"), { recursive: true });
  fs.mkdirSync(path.join(root, ".hidden-dir"), { recursive: true });
  fs.writeFileSync(path.join(root, "calls", "notes.md"), "synthetic\n");
  fs.mkdirSync(path.join(home, "Downloads", "Empty"), { recursive: true });
  const outbox = tmp(t, "tree-outbox-");
  const cap = createLocalFilesCapability({ home, env: {}, outboxDir: outbox });
  for (const [rel, expectDirs, expectFiles] of [["~/Downloads/Pull", ["Pull", "Pull/calls", "Pull/calls/week-2", "Pull/drafts"], ["Pull/calls/notes.md"]], ["~/Downloads/Empty", ["Empty"], []]]) {
    const info = await cap.invoke("inspect", { path: rel });
    const packed = await cap.invoke("pack", { path: rel, expect: { files: info.files, bytes: info.bytes, fingerprint: info.fingerprint } });
    assert.equal(packed.size, info.archiveBytes, "the inspected size is the archive's size");
    const tarFile = path.join(outbox, `${packed.archiveId}.tar`);
    const archive = fs.existsSync(tarFile) ? tarFile : fs.readdirSync(outbox).map((f) => path.join(outbox, f)).find((f) => f.includes(packed.archiveId) && !f.endsWith(".json"));
    const dest = tmp(t, "tree-extract-");
    execFileSync("tar", ["-xf", archive, "-C", dest]);
    for (const dir of expectDirs) assert.ok(fs.statSync(path.join(dest, dir)).isDirectory(), `${dir} arrives`);
    for (const file of expectFiles) assert.ok(fs.statSync(path.join(dest, file)).isFile(), `${file} arrives`);
    assert.equal(fs.existsSync(path.join(dest, "Pull", ".hidden-dir")), false, "hidden folders stay behind");
    await cap.invoke("discard", { archiveId: packed.archiveId });
  }
});
