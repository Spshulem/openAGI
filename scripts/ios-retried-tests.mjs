#!/usr/bin/env node
// UI tests that passed only on a retry (.github/workflows/mobile-ios.yml runs
// the UI suites with -retry-tests-on-failure -test-iterations 2). A retry must
// never hide a flake: each such test is printed as a GitHub warning
// annotation and listed in the job summary. Never fails the job.
//
//   xcrun xcresulttool get test-results tests --path X.xcresult > X.json
//   node scripts/ios-retried-tests.mjs "<label>=X.json" ...
//
// Input is xcresulttool's test-results JSON (Xcode 16+): a tree of testNodes.
// A test case that ran more than once has a Repetition child per run ("First
// Run", "Retry 1"), each with its own result; the case's own result is the
// last run's. Checked against a real Xcode 27.2 run with a test that failed
// once and passed on its retry.
import fs from "node:fs";

const RUN_NODE = /repetition|run|retry|attempt|iteration/i;

function children(node) {
  return Array.isArray(node?.children) ? node.children : [];
}

function runsOf(testCase) {
  // Direct run children (any nesting of run-like nodes under the case).
  const runs = [];
  const walk = (node) => {
    for (const child of children(node)) {
      if (RUN_NODE.test(String(child?.nodeType ?? ""))) {
        if (typeof child?.result === "string") runs.push(child.result);
      }
      if (String(child?.nodeType ?? "") !== "Test Case") walk(child);
    }
  };
  walk(testCase);
  return runs;
}

/// The test cases in one result tree that failed at least once and finally
/// passed. Each: { name, identifier, runs: ["Failed", "Passed"] }.
export function retriedTests(results) {
  const out = [];
  const visit = (node) => {
    if (String(node?.nodeType ?? "") === "Test Case") {
      const runs = runsOf(node);
      const result = String(node?.result ?? "");
      const failedOnce = runs.some((r) => /fail/i.test(r));
      const passedInTheEnd = /pass/i.test(result) || (runs.length > 0 && /pass/i.test(runs.at(-1)));
      if (failedOnce && passedInTheEnd) {
        out.push({ name: String(node.name ?? ""), identifier: String(node.nodeIdentifier ?? node.name ?? ""), runs });
      }
      return;
    }
    for (const child of children(node)) visit(child);
  };
  for (const node of Array.isArray(results?.testNodes) ? results.testNodes : []) visit(node);
  return out;
}

function main(args) {
  const lines = [];
  for (const arg of args) {
    const cut = arg.indexOf("=");
    const label = cut > 0 ? arg.slice(0, cut) : arg;
    const file = cut > 0 ? arg.slice(cut + 1) : arg;
    let json;
    try { json = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
    for (const test of retriedTests(json)) {
      const runs = test.runs.length ? ` (${test.runs.join(" → ")})` : "";
      console.log(`::warning title=UI test passed only on retry::${label}: ${test.identifier}${runs}`);
      lines.push(`| ${label} | \`${test.identifier}\` | ${test.runs.join(" → ")} |`);
    }
  }
  const summary = lines.length
    ? ["### UI tests that passed only on retry", "", "These failed once and passed when run again. They are flaky: look into them.", "",
       "| Suite | Test | Runs |", "|---|---|---|", ...lines, ""].join("\n")
    : "### UI tests that passed only on retry\n\nNone.\n";
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`); } catch { /* the annotations still show */ }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
