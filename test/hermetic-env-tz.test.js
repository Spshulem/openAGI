// The test environment never depends on the host's time zone or home.
// - Every test process runs in UTC with its own temporary HOME and
//   OPENAGI_DATA_DIR, whatever the host (test/support/hermetic-env.js).
// - Tests with a pinned date also pass with the host's zone kept
//   (OPENAGI_TEST_KEEP_TZ=1), under zones far from UTC: Asia/Tokyo (+9),
//   where a fixture's 18:00Z is 03:00 (quiet hours), and
//   Pacific/Kiritimati (+14), the furthest ahead.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HERMETIC = "./test/support/hermetic-env.js";
const ZONES = ["Asia/Tokyo", "Pacific/Kiritimati"];

// The parent's own settings never leak in; only what each check sets.
function childEnv(extra) {
  const env = { ...process.env };
  delete env.OPENAGI_TEST_KEEP_TZ;
  // A nested node --test that inherits this marker reports to the parent
  // runner instead of printing its own results.
  delete env.NODE_TEST_CONTEXT;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

for (const zone of ZONES) {
  test(`hermetic env: a ${zone} host runs tests in UTC with a temporary home`, () => {
    const probe = "const os = require('node:os'); console.log(JSON.stringify({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone, hour: new Date(Date.UTC(2026, 10, 22, 18)).getHours(), home: os.homedir(), data: process.env.OPENAGI_DATA_DIR }));";
    const out = spawnSync(process.execPath, ["--import", HERMETIC, "-e", probe], {
      cwd: root, encoding: "utf8", env: childEnv({ TZ: zone, HOME: os.homedir(), OPENAGI_DATA_DIR: undefined })
    });
    assert.equal(out.status, 0, out.stderr);
    const seen = JSON.parse(out.stdout.trim());
    assert.equal(seen.tz, "UTC");
    assert.equal(seen.hour, 18, "local time is UTC");
    assert.notEqual(seen.home, os.homedir(), "never the real home");
    assert.ok(seen.home.startsWith(os.tmpdir()), seen.home);
    assert.equal(seen.data, path.join(seen.home, ".openagi"));
  });

  test(`pinned-date proactive check-ins pass with the host's ${zone} zone kept`, () => {
    // TAP explicitly: the default reporter differs across Node versions
    // (newer ones print "ℹ fail 0"); the exit status is checked first anyway.
    const out = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--import", HERMETIC, "test/proactive-checkin-dedupe.test.js"], {
      cwd: root, encoding: "utf8", env: childEnv({ TZ: zone, OPENAGI_TEST_KEEP_TZ: "1" }), timeout: 120_000
    });
    assert.equal(out.status, 0, `${out.stdout.slice(-2000)}\n${out.stderr.slice(-1000)}`);
    assert.match(out.stdout, /# fail 0/);
  });
}
