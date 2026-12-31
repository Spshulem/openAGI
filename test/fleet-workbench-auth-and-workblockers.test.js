import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildFreshness, labelFor, SourceHealth } from "../src/fleet/freshness.js";
import { listWorkbenchThreads } from "../src/fleet/sources/workbench.js";
import { decideThread } from "../src/fleet/policy.js";
import { loadPlaybooks } from "../src/fleet/playbooks.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

const NOW = Date.parse("2026-12-31T05:30:00.000Z");

test("buildFreshness labels workbench as Workbench chats and renders unavailable instead of error", () => {
  assert.equal(labelFor("workbench"), "Workbench chats");
  const health = new SourceHealth({ now: () => NOW });
  health.ok("paseo", { at: NOW });
  health.error("workbench", { detail: "Workbench request timed out.", at: NOW });
  const snap = buildFreshness(health.state, { now: NOW, lastTickAt: new Date(NOW).toISOString() });
  assert.equal(snap.status, "degraded");
  assert.equal(snap.banner.headline, "Workbench chats is unavailable. Other sources are live.");
  const wb = snap.sources.find((s) => s.id === "workbench");
  assert.equal(wb.label, "Workbench chats");
});

test("listWorkbenchThreads retries once on listSessions timeout and caps message concurrency to 5", async () => {
  let listCalls = 0;
  let activeMessages = 0;
  let maxConcurrentMessages = 0;
  const sessions = Array.from({ length: 12 }, (_, i) => ({
    id: `sess-${i + 1}`,
    item_id: null,
    status: "idle",
    title: `Session ${i + 1}`,
    updated_at: new Date(NOW - i * 60_000).toISOString(),
    created_at: new Date(NOW - 3600_000).toISOString()
  }));
  const client = {
    configured: true,
    _isServerTransport: true,
    status: () => ({ configured: true, connected: true, expired: false }),
    async listWorkspaces() { return [{ slug: "main", name: "Main" }]; },
    async listSessions() {
      listCalls += 1;
      if (listCalls === 1) {
        const err = new Error("Workbench request timed out.");
        err.status = 504;
        throw err;
      }
      return { dir: { bench: () => null }, itemsById: new Map(), prByItem: new Map(), sessions, userId: "u1" };
    },
    async serverReq(endpoint) {
      if (endpoint === "/inbox") return { data: [] };
      if (endpoint.endsWith("/messages")) {
        activeMessages += 1;
        maxConcurrentMessages = Math.max(maxConcurrentMessages, activeMessages);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeMessages -= 1;
        return { data: { messages: [] } };
      }
      return { data: null };
    }
  };

  const rows = await listWorkbenchThreads({ workbench: { enabled: true, retryDelayMs: 0 } }, { client, now: NOW });
  assert.equal(listCalls, 2);
  assert.equal(rows.length, 12);
  assert.ok(maxConcurrentMessages > 0 && maxConcurrentMessages <= 5, `expected <= 5 concurrent fetches, saw ${maxConcurrentMessages}`);
});

test("provider-auth with missing environment variable explains the env var instead of auth_not_found", () => {
  const thread = {
    key: "codex:01a2c9b2-test",
    kind: "codex",
    title: "Storyboard task",
    agentStatus: "error",
    lastAgentAt: new Date(NOW - 60_000).toISOString(),
    error: { kind: "provider-auth", text: "Missing environment variable: `OPENAI_API_KEY`." },
    meta: { provider: "codex", model: "gpt-6.3-astra" }
  };
  const intent = decideThread(
    { state: "infra-blocked", reason: "provider auth missing", infraKind: "provider-auth" },
    thread,
    { ledger: {}, now: NOW, mode: "auto", config: {} }
  );
  assert.equal(intent.action, "ask-user");
  assert.equal(intent.question.kind, "infra");
  assert.match(intent.question.title, /missing OPENAI_API_KEY/i);
  assert.match(intent.question.body, /missing required environment variable \(OPENAI_API_KEY\)/i);
  assert.doesNotMatch(intent.question.body, /auth_not_found|no signed-in/i);
});

test("syncWorkBlockers skips unpinned unassigned request:req_* snippets while keeping recovery stalled goals", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-wb-req-filter-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sup = new FleetSupervisor({
    dataDir,
    config: { paseo: { enabled: false } },
    deps: { now: () => NOW }
  });
  t.after(() => sup.stop());

  const reqItem = sup.activeWork.trackWork({
    dedupeKey: "request:req_stale_snippet",
    project: "DemoApp",
    theme: "General",
    goal: "yeah lets do want me to send you a copy",
    state: "active",
    pinned: false,
    urgency: "normal"
  }).item;
  const reqRecord = sup.activeWork.state.items.find((it) => it.id === reqItem.id);
  reqRecord.lastMeaningfulProgressAt = new Date(NOW - 96 * 3600_000).toISOString();
  reqRecord.updatedAt = new Date(NOW - 96 * 3600_000).toISOString();
  reqRecord.createdAt = new Date(NOW - 120 * 3600_000).toISOString();

  const reqWithPrItem = sup.activeWork.trackWork({
    dedupeKey: "request:req_stale_with_pr",
    project: "DemoApp",
    theme: "General",
    goal: "check old merged PR",
    prRef: "acme/demo#42",
    state: "active",
    pinned: false,
    urgency: "normal"
  }).item;
  const reqWithPrRecord = sup.activeWork.state.items.find((it) => it.id === reqWithPrItem.id);
  reqWithPrRecord.lastMeaningfulProgressAt = new Date(NOW - 96 * 3600_000).toISOString();
  reqWithPrRecord.updatedAt = new Date(NOW - 96 * 3600_000).toISOString();
  reqWithPrRecord.createdAt = new Date(NOW - 120 * 3600_000).toISOString();

  const recItem = sup.activeWork.trackWork({
    dedupeKey: "recovery-dec15:demo:real-goal",
    project: "DemoApp",
    theme: "Real Goal",
    goal: "Ship real tracked goal.",
    state: "active",
    pinned: false,
    urgency: "normal"
  }).item;
  const recRecord = sup.activeWork.state.items.find((it) => it.id === recItem.id);
  recRecord.lastMeaningfulProgressAt = new Date(NOW - 96 * 3600_000).toISOString();
  recRecord.updatedAt = new Date(NOW - 96 * 3600_000).toISOString();
  recRecord.createdAt = new Date(NOW - 120 * 3600_000).toISOString();

  sup.syncWorkBlockers();
  const openWbs = sup.store.openQuestions().filter((q) => q.kind === "work-blocker");
  assert.equal(openWbs.length, 1);
  assert.equal(openWbs[0].meta?.workId, recItem.id);
});

test("decideThread resumes agentStatus=error threads whose usage-limit resetAt has passed even when not infra-blocked", () => {
  const expiredReset = new Date(NOW - 10 * 60_000).toISOString();
  const thread = {
    key: "antigravity:a1",
    kind: "antigravity",
    title: "Data room",
    agentStatus: "error",
    lastAgentAt: new Date(NOW - 20 * 60_000).toISOString(),
    error: { kind: "usage-limit", text: "Individual quota reached.", resetAt: expiredReset }
  };
  const intent = decideThread(
    { state: "stopped", reason: "agent stopped" },
    thread,
    { ledger: {}, playbooks: loadPlaybooks(), now: NOW, mode: "auto", config: {} }
  );
  assert.equal(intent.action, "nudge");
  assert.equal(intent.playbook, "resume");
  assert.match(intent.reason, /usage-limit reset passed/);
});
