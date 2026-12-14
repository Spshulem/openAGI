import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { createCodexWriterLockReader, discoverCodexWriterLocks } from "../src/coding/importers/codex.js";

test("coalesces concurrent whole-home Codex writer-lock scans", async () => {
  let calls = 0;
  const reader = createCodexWriterLockReader({
    discover: () => {
      calls += 1;
      return new Set(["live-session"]);
    }
  });

  const [first, second, third] = await Promise.all([
    reader("/tmp/codex"),
    reader("/tmp/codex"),
    reader("/tmp/codex")
  ]);

  assert.equal(calls, 1);
  assert.deepEqual([...first], ["live-session"]);
  assert.deepEqual([...second], ["live-session"]);
  assert.deepEqual([...third], ["live-session"]);
});

test("targeted Codex writer-lock reads bypass the whole-home coalescer", async () => {
  const calls = [];
  const reader = createCodexWriterLockReader({
    discover: (_home, ids) => {
      calls.push(ids);
      return new Set(ids ?? ["all"]);
    }
  });

  const locks = await reader("/tmp/codex", ["one"]);
  assert.deepEqual([...locks], ["one"]);
  assert.deepEqual(calls, [["one"]]);
});

test("async Linux lock discovery sees a live open descriptor", async (t) => {
  if (process.platform !== "linux") return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-async-locks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockDir = path.join(root, "thread-writer-locks");
  fs.mkdirSync(lockDir, { recursive: true });
  const id = "live-session";
  const lockPath = path.join(lockDir, `${id}.lock`);
  fs.writeFileSync(lockPath, "");
  const child = spawn("bash", ["-c", `exec 9<${JSON.stringify(lockPath)}; sleep 5`], { stdio: "ignore" });
  t.after(() => child.kill("SIGTERM"));
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 100));

  const locks = await discoverCodexWriterLocks(root);
  assert.equal(locks.has(id), true);
});
