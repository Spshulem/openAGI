import test from "node:test";
import assert from "node:assert/strict";
import { settledAsk } from "../src/fleet/supervisor.js";
import { mergeCardBlocked } from "../src/fleet/terminal-prs.js";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { extractDispatchedAgents } from "../src/dispatched-agents.js";
import { batchActCards } from "../src/fleet/coordinator.js";

test("AI-SEO merge leaves the next-step decision visible even with an older mergeAsk flag", () => {
  const ref = "spshulem/ai-seo#26";
  const pr = { ref, state: "MERGED" };
  const q = { id: "q1", kind: "agent-ask", mergeAsk: true, prRef: ref, title: "Merge AI-SEO #26?", options: ["Merge", "Later"] };
  assert.ok(settledAsk(q, { pr }));
  assert.ok(mergeCardBlocked({ [ref]: pr }, q));
  q.askContext = "Want me to merge AI-SEO #26 and kick off next step: PostHog, PEEC or competitor ad libraries?";
  assert.equal(settledAsk(q, { pr }), null);
  assert.equal(mergeCardBlocked({ [ref]: pr }, q), null);
  const card = buildSupervisorCard(q, { prsByKey: new Map([[ref, pr]]) });
  assert.equal(card.kind, "approval");
  assert.match(card.headline, /PostHog, PEEC or competitor ad libraries/);
});

test("partial batch preserves the queued target on the main thread without reporting a resume", async () => {
  const cards = ["a","b"].map(id => ({ id, threadKey: "paseo:host."+id }));
  const result = await batchActCards({ getState: () => ({ cards }), actCard: async id =>
    id === "a" ? { ok: true, status: "queued" } : { ok: false, status: "failed" }
  }, { op: "fix_ci", cardIds: ["a","b"] });
  assert.equal(result.succeeded, 1);
  assert.equal(result.halted, 1);
  const entries = extractDispatchedAgents([{name:"fleet_batch_cards", arguments:{op:"fix_ci"}, result:{ok:true,result}}]);
  assert.deepEqual(entries.map(e => [e.threadKey,e.state]), [["paseo:host.a","queued"]]);
});
