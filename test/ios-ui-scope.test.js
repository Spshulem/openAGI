import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { iosUiScope } from "../scripts/ios-ui-scope.mjs";

test("a change only to the embedded daemon's JavaScript, tests or docs skips the UI suites", () => {
  for (const paths of [
    ["src/fleet/supervisor.js", "test/fleet-supervisor.test.js"],
    ["src/fleet/github-throttle.js", "src/fleet/tools.js", "docs/RELEASE.md"],
    ["bin/mobile-entry.mjs"],
    ["examples/skills/reminders/SKILL.md", "README.md"],
    // The workflow's own exclusions, when they come with a daemon change.
    ["src/fleet/supervisor.js", "mobile/android/app/build.gradle", ".github/workflows/mobile-android.yml", "mobile/ios/README.md"]
  ]) {
    const scope = iosUiScope(paths);
    assert.equal(scope.ui, false, paths.join(","));
    assert.match(scope.reason, /build and unit tests still run/);
  }
});

test("any iOS, shared-package, relay, workflow or unknown path runs every UI suite", () => {
  for (const extra of [
    "mobile/ios/Sources/App/ChatView.swift",
    "mobile/ios/UITests/NativeNavigationTests.swift",
    "mobile/ios/project.yml",
    "mobile/ios/scripts/embed-daemon.sh",
    "shared/SupervisorChannelsKit/Sources/Channel.swift",
    "package.json",
    "package-lock.json",
    "relay/src/relay.js",
    ".github/workflows/mobile-ios.yml",
    "scripts/ios-ui-scope.mjs",
    "Dockerfile"
  ]) {
    const scope = iosUiScope(["src/fleet/supervisor.js", extra]);
    assert.equal(scope.ui, true, extra);
    assert.match(scope.reason, new RegExp(extra.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("an empty or unreadable diff runs every suite", () => {
  assert.equal(iosUiScope([]).ui, true);
  assert.equal(iosUiScope(["", "  "]).ui, true);
});

test("the iOS workflow gates only the UI suites on the scope, never the build or unit tests", () => {
  const workflow = fs.readFileSync(new URL("../.github/workflows/mobile-ios.yml", import.meta.url), "utf8");
  const step = (name) => {
    const start = workflow.indexOf(`- name: ${name}`);
    assert.notEqual(start, -1, name);
    const next = workflow.indexOf("\n      - ", start + 1);
    return workflow.slice(start, next === -1 ? undefined : next);
  };
  assert.match(step("Decide which iOS suites this change needs"), /node scripts\/ios-ui-scope\.mjs/);
  assert.match(step("Test expanded workspace navigation"), /if: steps\.scope\.outputs\.ui == 'true'/);
  assert.match(step("Test native iPhone navigation and controls"), /if: steps\.scope\.outputs\.ui == 'true'/);
  for (const always of ["Build device app for local signing and QA", "Build and test iOS app", "Verify simulator runtime was bundled"]) {
    assert.doesNotMatch(step(always), /^\s*if: steps\.scope/m, always);
  }
  // Inside the combined step the unit tests run unconditionally; only the
  // two UI invocations sit behind UI_SUITES.
  const combined = step("Build and test iOS app");
  const unit = combined.indexOf("-only-testing:OpenAGITests");
  assert.notEqual(unit, -1);
  const before = combined.slice(0, unit);
  const lastUiBlock = before.lastIndexOf('if [ "$UI_SUITES" = "true" ]; then');
  assert.notEqual(lastUiBlock, -1);
  assert.notEqual(before.indexOf("\n          fi\n", lastUiBlock), -1, "the unit tests are not inside a UI_SUITES block");
  assert.equal((combined.match(/if \[ "\$UI_SUITES" = "true" \]; then/g) ?? []).length, 2);
  // A manual run never skips.
  assert.match(step("Decide which iOS suites this change needs"), /not a pull request merge; running every suite/);
});

test("the iOS job has room for UI retries, and each UI step fails fast on its own", () => {
  const workflow = fs.readFileSync(new URL("../.github/workflows/mobile-ios.yml", import.meta.url), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  test:\n"), workflow.indexOf("\n    steps:\n"));
  assert.match(job, /^    timeout-minutes: 180$/m, "the job: a full run (~120 min) plus retry headroom");
  const step = (name) => {
    const start = workflow.indexOf(`- name: ${name}`);
    assert.notEqual(start, -1, name);
    const next = workflow.indexOf("\n      - ", start + 1);
    return workflow.slice(start, next === -1 ? undefined : next);
  };
  const limits = {
    "Test expanded workspace navigation": 60,
    "Build and test iOS app": 75,
    "Test native iPhone navigation and controls": 75
  };
  for (const [name, minutes] of Object.entries(limits)) {
    assert.match(step(name), new RegExp(`^        timeout-minutes: ${minutes}$`, "m"), name);
  }
});

test("only the UI invocations retry a failed test, and a pass on retry is reported", () => {
  const workflow = fs.readFileSync(new URL("../.github/workflows/mobile-ios.yml", import.meta.url), "utf8");
  // Every xcodebuild invocation, keyed by its result bundle (or "device build").
  const invocations = workflow.split(/\n\s*xcodebuild (?:test|build) \\\n/).slice(1).map((rest) => {
    const lines = [];
    for (const line of rest.split("\n")) {
      lines.push(line);
      if (!line.trimEnd().endsWith("\\")) break;
    }
    const text = lines.join("\n");
    return { bundle: text.match(/-resultBundlePath "\$RUNNER_TEMP\/([^"]+)"/)?.[1] ?? "device build", text };
  });
  const retries = (text) => /-retry-tests-on-failure \\\n\s*-test-iterations 2 \\/.test(text);
  const ui = ["OpenAGI-expanded-UI.xcresult", "OpenAGI-Duo-scroll-UI.xcresult", "OpenAGI-tests.xcresult", "OpenAGI-iPhone-UI.xcresult"];
  assert.deepEqual(invocations.map((i) => i.bundle).sort(), [...ui, "OpenAGI-unit-tests.xcresult", "device build"].sort());
  for (const invocation of invocations) {
    if (ui.includes(invocation.bundle)) {
      assert.ok(retries(invocation.text), `${invocation.bundle} retries a failed UI test once`);
      assert.match(invocation.text, /-only-testing:OpenAGIUITests/, invocation.bundle);
    } else {
      // Unit tests and the device build stay hard failures: no retry at all.
      assert.doesNotMatch(invocation.text, /-retry-tests-on-failure|-test-iterations|-test-repetition/, invocation.bundle);
    }
  }
  assert.match(invocations.find((i) => i.bundle === "OpenAGI-unit-tests.xcresult").text, /-only-testing:OpenAGITests \\/);
  assert.equal((workflow.match(/^\s*-retry-tests-on-failure \\$/gm) ?? []).length, ui.length);
  // The retried tests are reported from every UI result bundle, even when a
  // UI step failed, and only when the UI suites ran.
  const report = workflow.slice(workflow.indexOf("- name: Report UI tests that passed only on retry"));
  assert.match(report, /if: \$\{\{ always\(\) && steps\.scope\.outputs\.ui == 'true' \}\}/);
  assert.match(report, /for suite in expanded-UI Duo-scroll-UI tests iPhone-UI; do\n\s*result="\$RUNNER_TEMP\/OpenAGI-\$suite\.xcresult"/);
  assert.match(report, /xcrun xcresulttool get test-results tests --path "\$result"/);
  assert.match(report, /node scripts\/ios-retried-tests\.mjs "\$@"/);
});
