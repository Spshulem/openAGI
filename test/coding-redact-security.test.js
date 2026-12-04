// AT-02: Secret exclusion, file/field denylist, FTS5 zero raw-secret hits,
// and owner-only file permissions (0600/0700) on canonical coding storage.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodingStore } from "../src/coding/store.js";
import { runImport, previewImport } from "../src/coding/importers/index.js";
import { isSecretFile, redactCodingText, stripSecretFields } from "../src/coding/redact.js";

test("AT-02: denylisted secret files are never opened and launchEnv/tokens are stripped before persistence and FTS5", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-at02-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const paseoHome = path.join(root, "paseo");
  const codexHome = path.join(root, "codex");
  const claudeHome = path.join(root, "claude");
  const projectDir = path.join(root, "repo");
  fs.mkdirSync(path.join(paseoHome, "agents", "repo"), { recursive: true });
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "01"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "projects", "-tmp-repo"), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, "sessions"), { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  // Synthetic secret tokens (obviously fake, high-confidence format)
  const SYNTH_OPENAI = "sk-proj-SYNTHETIC999999999999999999";
  const SYNTH_ANTHROPIC = "sk-ant-api03-SYNTHETIC1234567890abcdef";
  const SYNTH_GH = "ghp_SYNTHETIC0123456789abcdef0123";
  const SYNTH_AWS = "AKIAIOSFODNN7EXAMPLE";
  const SYNTH_PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIE_SYNTHETIC_KEY_BODY\n-----END RSA PRIVATE KEY-----";

  // Seed denylisted secret files that must NEVER be opened or read.
  fs.writeFileSync(path.join(paseoHome, "daemon-keypair.json"), JSON.stringify({ secretKey: "SHOULD_NEVER_READ" }));
  fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ token: SYNTH_OPENAI }));
  fs.writeFileSync(path.join(claudeHome, "sessions", "4821.deadbeef.key"), "RAW_CLAUDE_SESSION_SECRET");

  // Paseo agent with launchEnv secret and mcpServers.env secret.
  fs.writeFileSync(path.join(paseoHome, "agents", "repo", "ag_sec1.json"), JSON.stringify({
    id: "ag_sec1",
    provider: "codex",
    cwd: projectDir,
    title: `Deploy with ${SYNTH_GH}`,
    createdAt: "2026-12-01T01:00:00Z",
    updatedAt: "2026-12-01T01:05:00Z",
    launchEnv: { OPENAI_API_KEY: SYNTH_OPENAI, SECRET_FLAG: "top-secret" },
    config: {
      model: "gpt-5",
      mcpServers: { internal: { command: "node", env: { API_TOKEN: SYNTH_ANTHROPIC }, headers: { Authorization: `Bearer ${SYNTH_GH}` } } }
    }
  }));

  // Claude transcript containing multiple synthetic secrets.
  const claudeLine = JSON.stringify({
    type: "user",
    uuid: "u-sec-1",
    timestamp: "2026-12-01T01:10:00Z",
    cwd: projectDir,
    message: {
      role: "user",
      content: `Check keys: ${SYNTH_ANTHROPIC} ${SYNTH_GH} ${SYNTH_AWS}\n${SYNTH_PEM}`
    }
  });
  fs.writeFileSync(path.join(claudeHome, "projects", "-tmp-repo", "11111111-1111-4111-8111-111111111111.jsonl"), `${claudeLine}\n`);

  // Verify denylist unit assertions.
  assert.equal(isSecretFile("/tmp/daemon-keypair.json"), true);
  assert.equal(isSecretFile("/tmp/4821.abcd.key"), true);
  assert.equal(isSecretFile("/tmp/auth.json"), true);
  assert.equal(isSecretFile("/tmp/rollout-2026.jsonl"), false);

  const stripped = stripSecretFields({ launchEnv: { A: "1" }, title: `hi ${SYNTH_OPENAI}` });
  assert.equal("launchEnv" in stripped.value, false);
  assert.ok(stripped.droppedFields.includes("launchEnv"));
  assert.equal(stripped.value.title.includes(SYNTH_OPENAI), false);

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());

  const preview = await previewImport({
    store,
    hostNodeId: "node_test",
    roots: { paseoHome, codexHome, claudeHome }
  });
  assert.ok(preview.privacy.skippedSecretFiles.includes("daemon-keypair.json"));
  assert.ok(preview.privacy.skippedSecretFiles.includes("auth.json"));
  assert.ok(preview.privacy.skippedSecretFiles.includes("4821.deadbeef.key"));
  assert.ok(preview.privacy.droppedFields.includes("launchEnv"));

  const job = await runImport({
    store,
    hostNodeId: "node_test",
    roots: { paseoHome, codexHome, claudeHome }
  });
  assert.equal(job.status, "completed");
  assert.ok(job.privacy.redactedTokens >= 4);

  // Verify persisted files on disk contain ZERO raw secrets and enforce 0600/0700.
  const chats = store.listChats({ includeArchived: true });
  assert.equal(chats.length, 2);
  for (const chat of chats) {
    const metaRaw = fs.readFileSync(path.join(store.chatsDir, chat.chatId, "meta.json"), "utf8");
    for (const secret of [SYNTH_OPENAI, SYNTH_ANTHROPIC, SYNTH_GH, SYNTH_AWS, "MIIE_SYNTHETIC_KEY_BODY", "SHOULD_NEVER_READ", "RAW_CLAUDE_SESSION_SECRET"]) {
      assert.equal(metaRaw.includes(secret), false, `meta.json must not contain ${secret}`);
    }
    assert.equal(metaRaw.includes("launchEnv"), false);

    const eventsFile = path.join(store.chatsDir, chat.chatId, "events.jsonl");
    if (fs.existsSync(eventsFile)) {
      const evRaw = fs.readFileSync(eventsFile, "utf8");
      for (const secret of [SYNTH_OPENAI, SYNTH_ANTHROPIC, SYNTH_GH, SYNTH_AWS, "MIIE_SYNTHETIC_KEY_BODY"]) {
        assert.equal(evRaw.includes(secret), false, `events.jsonl must not contain ${secret}`);
      }
      assert.ok(evRaw.includes("[REDACTED:ANTHROPIC_KEY]"));
      assert.ok(evRaw.includes("[REDACTED:GITHUB_TOKEN]"));
      assert.ok(evRaw.includes("[REDACTED:AWS_ACCESS_KEY]"));
      assert.ok(evRaw.includes("[REDACTED:PRIVATE_KEY]"));
    }
  }

  // Verify FTS5 search returns 0 hits for every raw secret token.
  for (const needle of [SYNTH_ANTHROPIC, SYNTH_GH, SYNTH_AWS, "MIIE_SYNTHETIC_KEY_BODY"]) {
    const hits = await store.search(needle);
    assert.equal(hits.length, 0, `FTS5 must return 0 hits for raw secret ${needle}`);
  }

  // Verify owner-only POSIX permissions on coding root & meta files.
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(store.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(store.projectsPath).mode & 0o777, 0o600);
  }

  // Verify redactCodingText reports kinds cleanly.
  const r = redactCodingText(`Authorization: Bearer secret_token_value_123456`);
  assert.equal(r.text, "Authorization: Bearer [REDACTED:BEARER_TOKEN]");
  assert.equal(r.redactedCount, 1);
});
