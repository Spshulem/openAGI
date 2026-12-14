import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FleetStore } from "../src/fleet/store.js";
import { reconcileOrphanedDecisions } from "../src/fleet/portfolio.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

test("a dismissed agent turn stays closed after question rotation and restart; a later ask survives", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dismiss-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-10T20:00:00Z");
  const now = () => clock;
  const store = new FleetStore({ dir, now });
  const thread = { key: "coding:sample", title: "Check the draft", workspace: "Drafts", state: "needs-human",
    lastAgentAt: new Date(clock - 3000).toISOString(), lastAgentText: "Send the draft?" };
  store.recordSnapshot({ at: new Date(clock).toISOString(), threads: [thread] });
  const [first] = reconcileOrphanedDecisions({ store }, { now: clock }).surfaced;
  store.dismissQuestion(first.questionId);
  const later = new Date(clock + 1000).toISOString();
  for (let i = 0; i < 205; i++) store.state.questions.push({
    id: "other:" + i, dedupeKey: "other:" + i, status: "resolved", lastAskedAt: later
  });
  store.upsertQuestion({ dedupeKey: "new", title: "Other work" });
  clock += 48 * 3600000;
  const restored = new FleetStore({ dir, now });
  assert.ok(!restored.question(first.questionId));
  const supervisor = new FleetSupervisor({ dataDir: dir, deps: { now } });
  supervisor._store = restored;
  assert.equal(reconcileOrphanedDecisions(supervisor, { now: clock }).surfaced.length, 0);
  assert.equal(supervisor.getPortfolio().projects.reduce((n, p) => n + p.counts.orphanedNeedsHuman, 0), 0);
  const again = restored.upsertQuestion({ dedupeKey: "other-producer", kind: "agent-ask",
    threadKey: thread.key, agentAskedAt: thread.lastAgentAt, title: "Send it?", body: thread.lastAgentText });
  assert.equal(again.suppressed, true);
  restored.recordSnapshot({ at: new Date(clock).toISOString(),
    threads: [{ ...thread, lastAgentAt: new Date(clock).toISOString(), lastAgentText: "Review a different draft?" }] });
  assert.equal(reconcileOrphanedDecisions(supervisor, { now: clock }).surfaced.length, 1);
  const permission = restored.upsertQuestion({ dedupeKey: "approval", kind: "agent-card",
    threadKey: thread.key, agentAskedAt: thread.lastAgentAt, title: "Allow command?" });
  assert.equal(permission.status, "open");
});

test("upgrade preserves a prior dismissal without hiding changed text, review gates or other chats", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dismiss-old-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stamp = Date.parse("2026-12-10T20:00:00Z");
  const ask = { kind: "agent-ask", threadKey: "coding:one", body: "Send this draft?",
    title: "Review", agentAskedAt: new Date(stamp).toISOString() };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ questions: [{
    ...ask, id: "old", status: "dismissed", dedupeKey: "old", answeredAt: new Date(stamp + 1000).toISOString()
  }] }));
  const store = new FleetStore({ dir, now: () => stamp + 48 * 3600000 });
  assert.equal(store.upsertQuestion({ ...ask, dedupeKey: "recovered" }).suppressed, true);
  for (const [key, patch] of Object.entries({
    changed: { body: "An updated draft is ready. Send it?" },
    review: { mergeAsk: true, prRef: "acme/demo#1" },
    unrelated: { threadKey: "coding:another" },
    grouped: { threadKeys: ["coding:one", "coding:two"] },
    approval: { meta: { ownerGate: "deploy_approval" } }
  })) assert.equal(store.upsertQuestion({ ...ask, ...patch, dedupeKey: key }).status, "open", key);
});
