import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Loaded into every test process by `npm test` (see package.json).
//
// Tests must never reach a real model provider. Several tests build a runtime
// with the default provider, which picks a live one whenever these variables
// are set, so a developer shell or agent session with real keys turned those
// tests into live API calls (and failures). Tests that exercise provider
// selection set the variables they need themselves, after this runs.
// The optional local scoring service is cleared for the same reason: a
// running one on the developer's machine must not answer test runtimes.
for (const key of [
  "CODEX_HOME",
  "COPILOT_HOME",
  "CCODEX_HOME",
  "CODEX_LB_API_KEY",
  "CODEX_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAGI_MODEL_URL",
  "OPENAGI_MODEL_TOKEN_FILE",
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_PROJECT_ID"
]) {
  delete process.env[key];
}

// Tests never depend on the host's time zone or home directory.
// - TZ=UTC: code that reads local time without a configured zone (quiet
//   hours, day buckets) gave different answers on a Tokyo or Kiritimati
//   host than on a UTC one, so a pinned-date test could pass on one machine
//   and fail on another. Node applies a TZ set at runtime. A run that wants
//   the host's zone (the time-zone regression check) sets
//   OPENAGI_TEST_KEEP_TZ=1.
// - HOME, USERPROFILE and OPENAGI_DATA_DIR point at a fresh directory per
//   test process, so no test reads or writes the developer's or the fleet
//   computer's real ~/.openagi, ~/.claude or ~/.codex. Tests that need a
//   specific home set it themselves after this runs.

if (process.env.OPENAGI_TEST_KEEP_TZ !== "1") process.env.TZ = "UTC";

const hermeticHome = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-test-home-"));
process.env.HOME = hermeticHome;
process.env.USERPROFILE = hermeticHome;
process.env.OPENAGI_DATA_DIR = path.join(hermeticHome, ".openagi");
process.on("exit", () => {
  try { fs.rmSync(hermeticHome, { recursive: true, force: true }); } catch { /* best effort */ }
});
