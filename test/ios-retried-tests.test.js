import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { retriedTests } from "../scripts/ios-retried-tests.mjs";

const script = fileURLToPath(new URL("../scripts/ios-retried-tests.mjs", import.meta.url));

// The shape of `xcrun xcresulttool get test-results tests` (Xcode 27.2) for a
// run with -retry-tests-on-failure, as a real run produced it: a test case
// that ran more than once has a Repetition child per run, and its failure
// messages under that run. Synthetic test names only.
const testCase = (name, result, runs = []) => ({
  nodeType: "Test Case",
  name,
  nodeIdentifier: `SampleUITests/${name}`,
  result,
  children: runs.map((run, i) => ({
    nodeType: "Repetition",
    name: i === 0 ? "First Run" : `Retry ${i}`,
    nodeIdentifier: String(i + 1),
    result: run,
    ...(run === "Failed" ? { children: [{ nodeType: "Failure Message", name: "failed - Failed to terminate sample.app" }] } : {})
  }))
});
const results = (cases) => ({
  devices: [],
  testNodes: [{
    nodeType: "Test Plan",
    name: "OpenAGI",
    result: "Failed",
    children: [{
      nodeType: "UI test bundle",
      result: "Failed",
      name: "SampleUITests",
      children: [{ nodeType: "Test Suite", name: "SampleTests", children: cases }]
    }]
  }]
});

test("a test that failed and then passed on its retry is reported", () => {
  const found = retriedTests(results([
    testCase("testPassesFirstTime()", "Passed"),
    testCase("testFlaky()", "Passed", ["Failed", "Passed"]),
    testCase("testBroken()", "Failed", ["Failed", "Failed"]),
    testCase("testSkipped()", "Skipped")
  ]));
  assert.deepEqual(found, [{ name: "testFlaky()", identifier: "SampleUITests/testFlaky()", runs: ["Failed", "Passed"] }]);
});

test("a run with no retries, or an unreadable tree, reports nothing", () => {
  assert.deepEqual(retriedTests(results([testCase("testA()", "Passed"), testCase("testB()", "Failed")])), []);
  assert.deepEqual(retriedTests({}), []);
  assert.deepEqual(retriedTests(null), []);
});

test("the report annotates each retried test and writes the job summary", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retried-"));
  const flaky = path.join(dir, "ui.json");
  const clean = path.join(dir, "clean.json");
  const summary = path.join(dir, "summary.md");
  fs.writeFileSync(flaky, JSON.stringify(results([testCase("testFlaky()", "Passed", ["Failed", "Passed"])])));
  fs.writeFileSync(clean, JSON.stringify(results([testCase("testA()", "Passed")])));
  const out = execFileSync(process.execPath, [script, `iPhone-UI=${flaky}`, `tests=${clean}`, `missing=${path.join(dir, "none.json")}`], {
    env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
    encoding: "utf8"
  });
  assert.match(out, /^::warning title=UI test passed only on retry::iPhone-UI: SampleUITests\/testFlaky\(\) \(Failed → Passed\)$/m);
  assert.equal((out.match(/::warning/g) ?? []).length, 1);
  const written = fs.readFileSync(summary, "utf8");
  assert.match(written, /UI tests that passed only on retry/);
  assert.match(written, /\| iPhone-UI \| `SampleUITests\/testFlaky\(\)` \| Failed → Passed \|/);

  // Nothing retried: the summary says so, and the step still succeeds.
  fs.rmSync(summary);
  execFileSync(process.execPath, [script, `tests=${clean}`], { env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
  assert.match(fs.readFileSync(summary, "utf8"), /None\./);
});
