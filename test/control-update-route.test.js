import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";

// `openagi update` posts to /control/update. Ways that route can break:
// 1. The handler throws before it reaches the updater, so every update is a 500.
// 2. A JSON body ({ includeNodes: true }) is ignored, so the fleet fan-out never runs.
// 3. An empty or malformed body fails the request instead of meaning "this host only".
// The updater runs git, so each request is pointed at a throwaway repository with
// no upstream: it reports "no upstream" and never touches this checkout.

const OWNER = "control-update-owner-token";

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
}

test("POST /control/update answers with the update result and honours a JSON body", async (t) => {
  const repo = tempDir(t, "openagi-update-repo-");
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init");
  setEnv(t, "GIT_DIR", path.join(repo, ".git"));
  setEnv(t, "GIT_WORK_TREE", repo);

  const dataDir = tempDir(t, "openagi-update-data-");
  const runtime = createDurableRuntime({ dataDir, registerDefaults: false, integrations: false, skills: false, autoConnectMcp: false });
  const app = createHostedInterface(runtime, {
    dataDir, host: "127.0.0.1", port: 0, tickerMs: 0, authToken: OWNER,
    nodeControlEnabled: false, codingNodeEnabled: false, ensureDefaultMcpServers: false,
    codingPaseoAutoConnect: false, codingPaseoDeltaSync: false
  });
  t.after(async () => {
    await app.close();
    runtime.observations?.db?.close();
    runtime.vectorStore?.db?.close();
    runtime.sessionIndex?.db?.close();
  });
  const { url } = await app.listen();
  const post = (body) => fetch(`${url}/control/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${OWNER}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body })
  });

  for (const body of [undefined, "", "{not json"]) {
    const res = await post(body);
    assert.equal(res.status, 200, `body ${JSON.stringify(body)}`);
    const json = await res.json();
    assert.equal(json.updated, false);
    assert.equal(json.reason, "no upstream tracking branch");
    assert.equal("nodes" in json, false, "no body means this host only");
  }

  const fanOut = await post(JSON.stringify({ includeNodes: true }));
  assert.equal(fanOut.status, 200);
  const json = await fanOut.json();
  assert.equal(json.updated, false);
  assert.deepEqual(json.nodes, []);
});
