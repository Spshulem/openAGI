import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearProxyHealthCache, isProviderEnvOrConfigError } from "../src/fleet/proxy-health.js";
import { CodingStore } from "../src/coding/store.js";
import { WriterLeaseManager } from "../src/coding/leases.js";
import { CodingWriteRouter } from "../src/coding/write-router.js";

test("isProviderEnvOrConfigError detects missing environment variable errors without false positives", () => {
  assert.equal(isProviderEnvOrConfigError("Missing environment variable: `PASEO_CPA_TOKEN`."), true);
  assert.equal(isProviderEnvOrConfigError("Missing environment variable: 'OPENAI_API_KEY'"), true);
  assert.equal(isProviderEnvOrConfigError("All tests pass and PR is ready."), false);
});

test("CodingWriteRouter fails over cross-provider immediately when a native direct turn fails on a missing env var", async (t) => {
  clearProxyHealthCache();
  t.after(() => clearProxyHealthCache());

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-env-failover-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const store = new CodingStore({ dataDir });
  t.after(() => store.close());
  const leases = new WriterLeaseManager({ dir: path.join(store.dir, "leases") });
  const proj = store.upsertProject({ name: "EnvFailoverDemo", repoSlug: "acme/env-failover" });
  const wks = store.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });
  const chat = store.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "Env Failover Test",
    executionState: "direct_owned",
    executionBinding: {
      kind: "direct_runner",
      mode: "direct_owned",
      runner: "direct",
      provider: "codex",
      model: "gpt-6.3-astra",
      hostNodeId: "local",
      externalRef: "placeholder"
    },
    provider: "codex",
    model: "gpt-6.3-astra"
  });

  const attempts = [];
  const router = new CodingWriteRouter({
    store,
    leaseManager: leases,
    autoFailoverOnModelUnavailable: true,
    env: {
      OPENAI_BASE_URL: "http://127.0.0.1:8318/v1",
      OPENAI_API_KEY: "test-key"
    },
    getPreferences: () => ({
      providerPriority: [
        { provider: "codex", model: "gpt-6.3-astra" },
        { provider: "claude", model: "claude-opus-5-5" }
      ]
    }),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        data: [
          { id: "gpt-6.3-astra", owned_by: "openai" },
          { id: "gpt-6.2-sol", owned_by: "openai" },
          { id: "claude-opus-5-5", owned_by: "anthropic" }
        ]
      })
    }),
    runners: {
      direct: {
        sendTurn: async ({ chat: turnChat }) => {
          attempts.push({ provider: turnChat.provider, model: turnChat.model });
          if (turnChat.provider === "codex") {
            const err = new Error("Missing environment variable: `PASEO_CPA_TOKEN`.");
            err.toolActivityObserved = false;
            throw err;
          }
          return { replyText: "Recovered on Claude." };
        }
      }
    }
  });

  const res = await router.sendTurn({ chatId: chat.chatId, requestId: "req_env_1", text: "Fix the iOS badge" });
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], { provider: "codex", model: "gpt-6.3-astra" });
  assert.deepEqual(attempts[1], { provider: "claude", model: "claude-opus-5-5" });
  assert.equal(res.ok, true);
  assert.equal(res.result.replyText, "Recovered on Claude.");

  const updated = store.getChat(chat.chatId);
  assert.equal(updated.provider, "claude");
  assert.equal(updated.model, "claude-opus-5-5");
});
