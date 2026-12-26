import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readWorkflow = (name) => fs.readFileSync(path.join(REPO, ".github/workflows", name), "utf8");

test("iOS workflow is opt-in and Android workflow stays path-scoped to mobile/android/**, never auto-triggered on routine src/** PRs", () => {
  const ios = readWorkflow("mobile-ios.yml");
  assert.match(ios, /types:\s*\[labeled,\s*synchronize,\s*reopened\]/, "mobile-ios.yml should only listen for label/sync/reopen events");
  assert.match(ios, /'run-ios-ci'/, "mobile-ios.yml must gate jobs on the run-ios-ci label");
  assert.doesNotMatch(ios, /^\s*-\s*["']src\/\*\*["']$/m, "mobile-ios.yml must not auto-trigger on src/**");
  assert.match(ios, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/, "mobile-ios.yml must cancel superseded PR runs");

  const android = readWorkflow("mobile-android.yml");
  assert.match(android, /'mobile\/android\/\*\*'/, "mobile-android.yml must scope triggers to mobile/android/**");
  assert.doesNotMatch(android, /^\s*-\s*["']src\/\*\*["']$/m, "mobile-android.yml must not auto-trigger on src/**");
  assert.match(android, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/, "mobile-android.yml must cancel superseded PR runs");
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
