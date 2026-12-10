import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readWorkflow = (name) => fs.readFileSync(path.join(REPO, ".github/workflows", name), "utf8");

test("iOS and Android mobile workflows are opt-in (workflow_dispatch or PR label), never auto-triggered on routine PRs", () => {
  for (const [file, label] of [
    ["mobile-ios.yml", "run-ios-ci"],
    ["mobile-android.yml", "run-android-ci"]
  ]) {
    const wf = readWorkflow(file);
    assert.match(wf, /types:\s*\[labeled,\s*synchronize,\s*reopened\]/, `${file} should only listen for label/sync/reopen events`);
    assert.match(wf, new RegExp(`'${label}'`), `${file} must gate jobs on the ${label} label`);
    assert.doesNotMatch(wf, /^\s*-\s*["']src\/\*\*["']$/m, `${file} must not auto-trigger on src/**`);
    assert.match(wf, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/, `${file} must cancel superseded PR runs`);
  }
});

test("release-mac and docker workflows do not run on PRs or routine pushes to main", () => {
  const releaseMac = readWorkflow("release-mac.yml");
  assert.doesNotMatch(releaseMac, /^  pull_request:/m, "release-mac.yml must not duplicate mac-tests.yml on PRs");
  assert.match(releaseMac, /^  push:\n    tags:\n      - "v\*"/m, "release-mac.yml must still trigger on v* tags");

  const docker = readWorkflow("docker.yml");
  assert.doesNotMatch(docker, /^\s*branches:\s*\n\s*-\s*main/m, "docker.yml must not build multi-arch images on every main merge");
  assert.match(docker, /tags:\s*\n\s*-\s*"v\*"/, "docker.yml must still publish on v* tags");
});

test("mac-tests and runtime-downloads stay scoped to their own files and cancel superseded PR runs", () => {
  const macTests = readWorkflow("mac-tests.yml");
  assert.doesNotMatch(macTests, /src\/hosted-interface\.js/, "mac-tests.yml must not spin up macos-26 for backend hosted-interface edits");
  assert.match(macTests, /"mac\/\*\*"/, "mac-tests.yml must still test mac/** changes");
  assert.match(macTests, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);

  const runtime = readWorkflow("runtime-downloads.yml");
  assert.doesNotMatch(runtime, /^\s*-\s*'src\/\*\*'$/m, "runtime-downloads.yml must not package Windows/Linux binaries on every src/** PR");
  assert.match(runtime, /workflow_call:/, "runtime-downloads.yml must remain callable by release-mac.yml");
  assert.match(runtime, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);
});

test("every PR-triggered workflow cancels superseded runs on new pushes", () => {
  const dir = path.join(REPO, ".github/workflows");
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".yml")).sort()) {
    const wf = readWorkflow(file);
    if (/^  pull_request:/m.test(wf)) {
      assert.match(
        wf,
        /^concurrency:\n  group: .+\n  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/m,
        `${file} triggers on pull_request and must configure PR cancel-in-progress concurrency`
      );
    }
  }
});
