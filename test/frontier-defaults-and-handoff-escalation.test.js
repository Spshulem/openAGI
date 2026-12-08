import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_ANTHROPIC_MODEL, DEFAULT_ANTHROPIC_OPUS_MODEL, DEFAULT_OPENAI_MODEL, DEFAULT_REASONING_EFFORT } from "../src/model-router.js";
import { resolveLatestDefaultModel } from "../src/model-upgrades.js";
import { OpenAIResponsesProvider, AnthropicProvider } from "../src/model-provider.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("frontier model defaults and default reasoning effort are current", () => {
  assert.equal(DEFAULT_OPENAI_MODEL, "gpt-6.2-sol");
  assert.equal(DEFAULT_ANTHROPIC_MODEL, "claude-sonnet-5-5");
  assert.equal(DEFAULT_ANTHROPIC_OPUS_MODEL, "claude-opus-5-5");
  assert.equal(DEFAULT_REASONING_EFFORT, "medium");

  const anth = new AnthropicProvider({ apiKey: "test-key" });
  assert.equal(anth.model, "claude-sonnet-5-5");
  const openai = new OpenAIResponsesProvider({ apiKey: "test-key" });
  assert.equal(openai.model, "gpt-6.2-sol");
});

test("resolveLatestDefaultModel auto-upgrades unpinned defaults from model-upgrades cache", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-latest-default-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dataDir, "model-upgrades.json"),
    JSON.stringify({
      checkedAt: new Date().toISOString(),
      suggestions: [
        { kind: "upgrade", provider: "openai", key: "OPENAI_MODEL", current: "gpt-6.2-sol", suggested: "gpt-6.3-sol", explicit: false },
        { kind: "upgrade", provider: "anthropic", key: "ANTHROPIC_MODEL", current: "claude-sonnet-5-5", suggested: "claude-sonnet-5-6", explicit: false }
      ]
    })
  );

  // Unpinned env auto-upgrades from cache.
  assert.equal(resolveLatestDefaultModel("openai", "gpt-6.2-sol", { dataDir, env: {} }), "gpt-6.3-sol");
  assert.equal(resolveLatestDefaultModel("anthropic", "claude-sonnet-5-5", { dataDir, env: {} }), "claude-sonnet-5-6");

  // Explicitly pinned env stays pinned to what the user requested.
  assert.equal(
    resolveLatestDefaultModel("openai", "gpt-6.2-sol", { dataDir, env: { OPENAI_MODEL: "gpt-6.1-sol" } }),
    "gpt-6.2-sol"
  );
});

test("sendOwnerMessage auto-enqueues offline Paseo handoffs and raises + auto-clears #needs-you alert", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-handoff-esc-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const thread = {
    key: "paseo:srv_offline.agent_loopit",
    kind: "paseo",
    title: "Fix Loopit call privacy access",
    workspace: "buildbetter",
    project: "BuildBetter",
    status: "idle",
    meta: { serverId: "srv_offline", agentId: "agent_loopit" }
  };

  let failOffline = true;
  const sup = new FleetSupervisor({
    dataDir,
    config: { paseo: { enabled: true } },
    deps: {
      executor: {
        deliver: async () => {
          if (failOffline) {
            return { status: "blocked", route: "paseo-send", detail: "Paseo host srv_offline is offline (connection refused)" };
          }
          return { status: "sent", route: "paseo-send", detail: "sent to Paseo" };
        }
      }
    }
  });
  sup.lastThreads.set(thread.key, thread);

  // 1. Offline send with NO approval key still auto-queues timed retry AND creates a #needs-you card.
  const res = await sup.sendOwnerMessage(thread.key, "Verify Attio write-back for Loopit Friday rollout.");
  assert.equal(res.delivery.status, "queued");
  assert.equal(res.delivery.autoRetry, true);
  assert.equal(sup.handoffs.waiting().length, 1);

  const openAlerts = sup.store.openQuestions().filter((q) => q.kind === "undelivered-handoff");
  assert.equal(openAlerts.length, 1);
  assert.equal(openAlerts[0].status, "open");
  assert.match(openAlerts[0].title, /Message held \(host offline\)/);
  assert.match(openAlerts[0].body, /Automatic timed retry is active/);

  // 2. Once host comes back online and delivery succeeds, the #needs-you alert auto-closes.
  failOffline = false;
  const res2 = await sup.sendOwnerMessage(thread.key, "Verify Attio write-back for Loopit Friday rollout.", { resume: true });
  assert.equal(res2.delivery.status, "sent");
  const remainingAlerts = sup.store.openQuestions().filter((q) => q.kind === "undelivered-handoff");
  assert.equal(remainingAlerts.length, 0);
});

test("sendOwnerMessage raises #needs-you alert on blocked/failed non-offline send and Retry send now re-dispatches", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-handoff-retry-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const thread = {
    key: "paseo:srv_live.agent_seo",
    kind: "paseo",
    title: "AI SEO daily manager",
    workspace: "ai-seo",
    project: "AI SEO",
    status: "idle",
    meta: { serverId: "srv_live", agentId: "agent_seo" }
  };

  let attempts = 0;
  const sup = new FleetSupervisor({
    dataDir,
    config: { paseo: { enabled: true } },
    deps: {
      executor: {
        deliver: async () => {
          attempts += 1;
          if (attempts === 1) {
            return { status: "blocked", route: "paseo-send", detail: "Paseo send timed out before turn confirmation", unconfirmed: true };
          }
          return { status: "sent", route: "paseo-send", detail: "delivered on retry" };
        }
      }
    }
  });
  sup.lastThreads.set(thread.key, thread);

  const first = await sup.sendOwnerMessage(thread.key, "Give verified AI SEO status with live URLs.");
  assert.equal(first.delivery.status, "blocked");

  const openAlerts = sup.store.openQuestions().filter((q) => q.kind === "undelivered-handoff");
  assert.equal(openAlerts.length, 1);
  assert.equal(openAlerts[0].status, "open");
  assert.ok(openAlerts[0].options.includes("Retry send now"));

  const retried = await sup.answerQuestion(openAlerts[0].id, "Retry send now");
  assert.equal(retried.delivery.status, "sent");
  assert.equal(attempts, 2);
  assert.equal(sup.store.openQuestions().filter((q) => q.kind === "undelivered-handoff").length, 0);
});
