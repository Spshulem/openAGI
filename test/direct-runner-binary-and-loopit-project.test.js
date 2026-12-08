import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { augmentChildPath, resolveHarnessBinary } from "../src/coding/direct-runner/resolve-binary.js";
import { buildFleetHierarchy } from "../src/fleet/themes.js";

test("resolveHarnessBinary finds agy/claude/codex in ~/.local/bin even with minimal systemd PATH", (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-bin-resolve-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const localBin = path.join(tmpHome, ".local", "bin");
  fs.mkdirSync(localBin, { recursive: true });
  const fakeAgy = path.join(localBin, "agy");
  fs.writeFileSync(fakeAgy, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(fakeAgy, 0o755);

  const env = { HOME: tmpHome, PATH: "/usr/bin:/bin" };
  assert.equal(resolveHarnessBinary("agy", env), fakeAgy);
  const augmented = augmentChildPath(env.PATH, env);
  assert.ok(augmented.includes(localBin));
});

test("buildFleetHierarchy defaults custom project matchers to project name when matchers is empty (Loopit fix)", async () => {
  const org = {
    projects: [
      { id: "loopit", name: "Loopit", themes: [], pinned: false, priority: "normal", matchers: [] }
    ],
    threadAssignments: {}
  };
  const thread = {
    key: "coding:chat_loopit_1",
    kind: "coding",
    title: "Fix Loopit call privacy access",
    workspace: "Customer support & call investigations",
    state: "idle",
    agentStatus: "idle",
    lastActivityAt: "2026-12-08T18:00:00.000Z"
  };
  const supervisor = {
    config: { paseo: { enabled: false } },
    store: {
      state: { organization: org, snapshot: { threads: [thread] } },
      organization: () => org
    },
    getState: () => ({ snapshot: { threads: [thread] }, cards: [], questions: [] }),
    activeWork: { state: { items: [] } },
    lastThreads: new Map([[thread.key, thread]]),
    knownThreads: new Map([[thread.key, thread]])
  };
  const hierarchy = await buildFleetHierarchy(supervisor, {});
  const loopit = hierarchy.projects.find((p) => p.id === "loopit" || p.name === "Loopit");
  assert.ok(loopit, "Loopit project must exist in hierarchy");
  assert.equal(loopit.counts.total, 1);
  assert.ok(loopit.themes.some((th) => th.sessions.some((s) => s.key === "coding:chat_loopit_1")));
});
