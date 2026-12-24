import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("mobile profile in src/boot.js never calls process.exit on uncaughtException or startup exit guard", () => {
  const source = fs.readFileSync(new URL("../src/boot.js", import.meta.url), "utf8");
  assert.match(source, /if \(isMobileProfile\(\)\) \{\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*process\.on\("uncaughtException", createFatalUncaughtExceptionHandler\(\{[\s\S]*?exit: \(\) => \{\}/);
  assert.match(source, /function armStartupExitGuard\(\) \{\s*bootPhase = "starting";\s*if \(isMobileProfile\(\)\) return;/);
  assert.match(source, /if \(!isMobileProfile\(\)\) \{\s*process\.once\("SIGTERM", onTerm\);\s*process\.once\("SIGINT", onInt\);\s*\}/);
});
