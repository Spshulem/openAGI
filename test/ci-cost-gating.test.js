import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOWS_DIR = path.join(REPO, ".github/workflows");
const readWorkflow = (name) => fs.readFileSync(path.join(WORKFLOWS_DIR, name), "utf8");
const listWorkflows = () => fs.readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml")).sort();

test("every workflow is explicit manual-only (workflow_dispatch) with zero automatic triggers", () => {
  const files = listWorkflows();
  assert.ok(files.length >= 16, `expected at least 16 workflows, found ${files.length}`);

  for (const file of files) {
    const wf = readWorkflow(file);
    assert.match(wf, /^  workflow_dispatch:/m, `${file} must expose workflow_dispatch`);
    assert.doesNotMatch(wf, /^  pull_request:/m, `${file} must not trigger automatically on pull_request`);
    assert.doesNotMatch(wf, /^  pull_request_target:/m, `${file} must not trigger automatically on pull_request_target`);
    assert.doesNotMatch(wf, /^  issue_comment:/m, `${file} must not trigger automatically on issue_comment`);
    assert.doesNotMatch(wf, /^  push:/m, `${file} must not trigger automatically on push`);
    assert.doesNotMatch(wf, /^  schedule:/m, `${file} must not trigger automatically on schedule`);
    assert.doesNotMatch(wf, /^  workflow_run:/m, `${file} must not trigger automatically on workflow_run`);
  }
});

test("runtime-downloads.yml remains callable by release-mac.yml and gates publishing on publish_release", () => {
  const runtime = readWorkflow("runtime-downloads.yml");
  assert.match(runtime, /^  workflow_call:/m, "runtime-downloads.yml must remain callable by release-mac.yml");
  assert.match(runtime, /publish_release:/, "runtime-downloads.yml must accept publish_release");
  assert.match(runtime, /if: inputs\.publish_release && github\.ref_type == 'tag'/);
});

test("release-mac.yml exposes explicit verify_only, publish_release, and use_self_hosted inputs", () => {
  const releaseMac = readWorkflow("release-mac.yml");
  assert.match(releaseMac, /^\s+verify_only:/m);
  assert.match(releaseMac, /^\s+publish_release:/m);
  assert.match(releaseMac, /^\s+use_self_hosted:/m);
  assert.match(releaseMac, /openagi-mac-mini/);
  assert.match(releaseMac, /with:\n\s+publish_release: true/);
});

test("all macOS and iOS workflows support opting into the self-hosted Mac mini runner", () => {
  for (const file of [
    "mac-tests.yml",
    "release-mac.yml",
    "mobile-ios.yml",
    "ios-store-archive.yml",
    "ios-store-screenshots.yml"
  ]) {
    const wf = readWorkflow(file);
    assert.match(wf, /^\s+use_self_hosted:/m, `${file} must expose use_self_hosted input`);
    assert.match(wf, /openagi-mac-mini/, `${file} must target openagi-mac-mini label when use_self_hosted is true`);
  }
});

test("windows-native.yml still requires explicit publish input on tag refs", () => {
  const win = readWorkflow("windows-native.yml");
  assert.match(win, /github\.ref_type == 'tag' && inputs\.publish/);
  assert.match(win, /^\s+allow_unsigned:/m);
  assert.match(win, /allow_unsigned:\n[\s\S]*?default: false/);
  assert.doesNotMatch(win, /github\.event_name == 'push'/);
});

test("Mac mini helper scripts exist and are executable", () => {
  for (const rel of ["scripts/mac-mini-ci.sh", "scripts/setup-mac-mini-runner.sh"]) {
    const full = path.join(REPO, rel);
    assert.ok(fs.existsSync(full), `${rel} must exist`);
    const mode = fs.statSync(full).mode;
    assert.ok((mode & 0o111) !== 0, `${rel} must be executable`);
  }
});

test("Mac mini CI scripts and docs contain no personal identifiers or private/Tailscale IPs", () => {
  const privateIpRe = /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/;
  for (const rel of [
    "scripts/mac-mini-ci.sh",
    "scripts/setup-mac-mini-runner.sh",
    "docs/setup/github-actions-cost-control.md"
  ]) {
    const content = fs.readFileSync(path.join(REPO, rel), "utf8");
    assert.doesNotMatch(content, /\bspencer@/i, `${rel} must not contain personal email placeholder`);
    assert.doesNotMatch(content, /\bshooby\b/i, `${rel} must not contain local username`);
    assert.doesNotMatch(content, privateIpRe, `${rel} must not contain private or Tailscale IP literals`);
  }
});
