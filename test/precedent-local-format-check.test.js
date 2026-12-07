// Spencer (2026-11-29): clear routine, in-scope coding tool approvals instead
// of asking him; keep merge/deploy authorization and live gates separate.
// Regression: Morning Brief #10604's prompt permission-exec-be867927 (read the
// mock server, run the repo's Biome formatter on two files, `node --check`)
// became an owner card even though every step was routine and local.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OwnerPrecedentStore, isSafeLocalFormatCheckCommand, isSafeReadOnlyCommand } from "../src/fleet/precedent-memory.js";

const WORKTREE = { key: "paseo:s.mb", branch: "bugfix/morning-brief-opt-in", meta: { paseoCwd: "/home/dev/.paseo/worktrees/0jyvu0qd/bugfix-morning-brief-opt-in" } };
const LIVE_10604 = "sed -n '1,28p' packages/apps/mobile-ios/MockServer/server.mjs; rg -n -C 4 '__reset|/__|POST.*reset' packages/apps/mobile-ios/MockServer/server.mjs | tail -65; sed -n '240,297p' packages/apps/mobile-ios/Bob/Home/HomeView.swift; rg -n 'only-testing|BOB_.*TEST|xcodebuild test' packages/apps/mobile-ios/scripts/ios.sh; cat lint-staged.config.mjs | head -95; devbox run -- pnpm exec biome format --write packages/domain/scout/src/setup-check/bob-setup-check.integration.spec.ts packages/apps/mobile-ios/MockServer/server.mjs; node --check packages/apps/mobile-ios/MockServer/server.mjs";

function store(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prec-format-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new OwnerPrecedentStore({ dir });
}

const question = { kind: "prompt", title: "buildbetter #10604: allow CodexBash?", body: "Run the formatter", options: ["Allow", "Deny", "later"] };
const withCommand = (thread, rawCommand) => ({ ...thread, meta: { ...thread.meta, pendingPermission: { id: "permission-exec-be867927", kind: "tool", name: "CodexBash", rawCommand } } });

test("the #10604 formatter + syntax-check prompt is cleared by rule in the agent's own worktree", async (t) => {
  assert.equal(isSafeReadOnlyCommand(LIVE_10604), false, "it writes, so the read-only rule alone never covered it");
  assert.equal(isSafeLocalFormatCheckCommand(LIVE_10604, WORKTREE), true);
  const match = await store(t).evaluateCandidate({ question, thread: withCommand(WORKTREE, LIVE_10604) });
  assert.equal(match.matched, true);
  assert.equal(match.precedentId, "prec_local_format_check");
  assert.equal(match.answer, "Allow");
  assert.match(match.summary, /local format\/syntax check/);
});

test("routine local steps outside an isolated feature worktree still ask the owner", () => {
  assert.equal(isSafeLocalFormatCheckCommand("pnpm exec biome format --write src/a.ts", { branch: "main", meta: { paseoCwd: "/work/repo" } }), false);
  assert.equal(isSafeLocalFormatCheckCommand("pnpm exec biome format --write src/a.ts", { meta: { paseoCwd: "/work/repo" } }), false);
  assert.equal(isSafeLocalFormatCheckCommand("node --check src/a.js", { branch: "feature/x" }), true);
});

test("the rule refuses anything beyond formatting explicit files and syntax checks", () => {
  for (const cmd of [
    "biome format --write ../other-repo/a.ts",
    "biome format --write /etc/hosts",
    "biome format --write ~/notes.md",
    "biome format --write .env",
    "biome format --write",
    "biome check --write src/a.ts",
    "biome lint --write src/a.ts",
    "biome format --config-path=/tmp/x src/a.ts",
    "prettier src/a.ts",
    "npx prettier --write src/a.ts",
    "pnpm install",
    "pnpm exec vitest run",
    "devbox run -- pnpm build",
    "node src/a.js",
    "node -e 'require(\"fs\").rmSync(\"x\")'",
    "node --check src/a.js src/b.js",
    "bash scripts/deploy.sh",
    "FOO=1 biome format --write src/a.ts",
    "biome format --write $(git ls-files)",
    "biome format --write src/a.ts > out.txt",
    "biome format --write src/a.ts; git push origin main",
    "biome format --write src/a.ts && gh pr merge 10604 --squash",
    "cat README.md"
  ]) {
    assert.equal(isSafeLocalFormatCheckCommand(cmd, WORKTREE), false, cmd);
  }
});

test("merge and deploy stay separate: a formatter step never carries a merge through", async (t) => {
  const cmd = "devbox run -- pnpm exec biome format --write src/a.ts; gh pr merge 10604 --squash --admin";
  const match = await store(t).evaluateCandidate({ question, thread: withCommand(WORKTREE, cmd) });
  assert.notEqual(match.precedentId, "prec_local_format_check");
  assert.notEqual(match.matched === true && match.action === "answer" && match.answer === "Allow", true);
});

test("nx typecheck and pnpm check:* local validation scripts auto-allow in feature worktrees", () => {
  assert.equal(isSafeLocalFormatCheckCommand("devbox run -- pnpm exec nx run web-app:typecheck", WORKTREE), true);
  assert.equal(isSafeLocalFormatCheckCommand("pnpm check:translations", WORKTREE), true);
  assert.equal(isSafeLocalFormatCheckCommand("devbox run -- pnpm exec nx run web-app:deploy", WORKTREE), false);
  assert.equal(isSafeLocalFormatCheckCommand("pnpm publish", WORKTREE), false);
});
