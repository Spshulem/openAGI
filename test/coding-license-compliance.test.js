// AT-12: License & attribution compliance check for third-party dependencies.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("AT-12: THIRD_PARTY_NOTICES.md preserves Paseo Apache-2.0 attribution and zero AGPL/GPL runtime deps exist", () => {
  const noticesPath = path.join(ROOT, "THIRD_PARTY_NOTICES.md");
  assert.equal(fs.existsSync(noticesPath), true, "THIRD_PARTY_NOTICES.md must exist");
  const notices = fs.readFileSync(noticesPath, "utf8");
  assert.ok(notices.includes("Apache License"), "must include Apache-2.0 license text");
  assert.ok(notices.includes("Version 2.0, January 2004"), "must include Apache-2.0 version header");
  assert.ok(notices.includes("Mohamed Boudra"), "must preserve upstream Paseo copyright attribution");
  assert.ok(notices.includes("@getpaseo/client"), "must document @getpaseo/client");

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.ok(pkg.dependencies["@getpaseo/client"], "@getpaseo/client must remain pinned in package.json");

  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
  for (const [depPath, meta] of Object.entries(lock.packages ?? {})) {
    if (!depPath) continue;
    const lic = String(meta?.license ?? "");
    assert.equal(/\b(?:A?GPL|LGPL)\b/i.test(lic), false, `Disallowed copyleft license "${lic}" on ${depPath}`);
  }
});
