// AT-05: Lossless export bundle (manifest.json + chats/*.jsonl + chats/*.md + artifacts/)
// and strict non-destructive guarantee on external fixture directories.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodingStore } from "../src/coding/store.js";
import { runImport } from "../src/coding/importers/index.js";
import { exportCodingBundle } from "../src/coding/export.js";

function dirFingerprint(dir) {
  const entries = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        const hash = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        entries.push(`${path.relative(dir, full)}:${hash}`);
      }
    }
  };
  walk(dir);
  return entries.join("\n");
}

test("AT-05: exports lossless bundle with Markdown, JSONL, artifacts and leaves external sources untouched", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-at05-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const claudeHome = path.join(root, "claude");
  const repoDir = path.join(root, "demo-app");
  const outDir = path.join(root, "bundle");
  fs.mkdirSync(path.join(claudeHome, "projects", "-tmp-demo-app"), { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const claudeFile = path.join(claudeHome, "projects", "-tmp-demo-app", "55555555-5555-4555-8555-555555555555.jsonl");
  fs.writeFileSync(claudeFile, [
    JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-01T02:00:00Z", cwd: repoDir, message: { role: "user", content: "Ship feature X" } }),
    JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-01T02:01:00Z", cwd: repoDir, message: { role: "assistant", content: [{ type: "text", text: "Feature X ready." }] } })
  ].join("\n") + "\n");

  const beforeFp = dirFingerprint(claudeHome);
  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  await runImport({ store, hostNodeId: "local", sources: ["claude"], roots: { claudeHome } });

  const chatId = store.resolveProvenance("claude", "local", "55555555-5555-4555-8555-555555555555");
  await store.appendEvent(chatId, {
    type: "failover_handoff",
    role: "system",
    text: "Failed over from claude to codex",
    ts: "2026-12-01T02:05:00Z"
  });
  store.writeArtifact(chatId, "patch.diff", "--- a/app.js\n+++ b/app.js\n+const ok = true;\n");

  const result = exportCodingBundle({ store, outDir, includeArchived: true, redact: true });
  assert.equal(result.manifest.format, "openagi-coding-export-v1");
  assert.equal(result.manifest.counts.chats, 1);
  assert.equal(result.manifest.counts.events, 3);
  assert.equal(result.manifest.counts.artifacts, 1);

  const entry = result.manifest.chats[0];
  assert.equal(fs.existsSync(path.join(outDir, "manifest.json")), true);
  assert.equal(fs.existsSync(path.join(outDir, entry.files.jsonl)), true);
  assert.equal(fs.existsSync(path.join(outDir, entry.files.markdown)), true);
  assert.equal(fs.existsSync(path.join(outDir, entry.files.artifacts[0])), true);

  const md = fs.readFileSync(path.join(outDir, entry.files.markdown), "utf8");
  assert.ok(md.includes("Ship feature X"));
  assert.ok(md.includes("Failover Handoff"));

  // External fixture directory must be byte-for-byte identical (strictly read-only).
  const afterFp = dirFingerprint(claudeHome);
  assert.equal(afterFp, beforeFp);
});
