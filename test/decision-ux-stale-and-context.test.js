import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildSupervisorCard } from "../src/fleet/cards.js";
import {
  buildDecisionContext,
  buildContextRequestMessage,
  hasOpaqueReferenceWithoutExplanation
} from "../src/fleet/decision-context.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { withPaseo } from "../src/fleet/sources/paseo.js";

function makeTempDir(t, prefix = "openagi-v102-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("buildSupervisorCard omits generic approval/hold suggestedReplies when explicit decision options already exist", () => {
  const question = {
    id: "fq_deploy_bob",
    kind: "agent-ask",
    status: "open",
    threadKey: "paseo:srv1.bob",
    title: "Ready to deploy & QA? BoB Native Mobile App",
    body: "PR merged for BoB Native Mobile App. Ready to deploy?",
    options: ["Deploy & QA", "Hold deploy", "open thread"],
    createdAt: "2026-12-06T03:00:00.000Z"
  };
  const thread = {
    key: "paseo:srv1.bob",
    kind: "paseo",
    id: "bob",
    title: "BoB Native Mobile App",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "idle",
    meta: { serverId: "srv1", provider: "codex" }
  };
  const card = buildSupervisorCard(question, { thread, now: Date.parse("2026-12-06T03:05:00.000Z") });
  assert.deepEqual(card.suggestedReplies, [], "must not emit duplicate generic approval/hold pills above Deploy & QA / Hold deploy");
});

test("hasOpaqueReferenceWithoutExplanation flags unexplained form/workspace IDs and accepts plain-English explanations", () => {
  assert.equal(
    hasOpaqueReferenceWithoutExplanation({
      decision: "Grant access to Default form 998171 or send a redacted receipt.",
      blocked: "Blocked on Default workspace access.",
      goal: "Preserve paid signup attribution on PR #10325."
    }),
    true
  );

  assert.equal(
    hasOpaqueReferenceWithoutExplanation({
      decision: "Grant the ChatGPT Ads agent access to Default form 998171 (BuildBetter's Default.com inbound booking form) so it can verify paid signup attribution on PR #10325.",
      blocked: "Default form 998171 is BuildBetter's inbound booking-to-CRM form.",
      goal: "Preserve paid signup attribution on PR #10325."
    }),
    false
  );
});

test("buildDecisionContext marks plain_context missing on opaque resource asks and buildContextRequestMessage asks for self-contained plain English", () => {
  const question = {
    id: "fq_10325",
    kind: "agent-ask",
    status: "open",
    threadKey: "paseo:srv1.ads",
    title: "buildbetter #10325: provide booking proof?",
    body: "Choose how to unblock the evidence: grant Default workspace access or sign in to Default form 998171.",
    options: ["provide workspace access", "send redacted receipt"],
    createdAt: "2026-12-06T03:00:00.000Z"
  };
  const ctx = buildDecisionContext({
    question,
    thread: {
      key: "paseo:srv1.ads",
      title: "Find the ChatGPT Ads Session",
      repo: "buildbetter-app/buildbetter",
      meta: {
        conversation: [
          { role: "user", text: "Preserve paid signup attribution on PR #10325." },
          { role: "assistant", text: "Verified code changes on PR #10325. Blocked: sign in to Default form 998171 or grant Default workspace access." }
        ]
      }
    }
  });
  assert.ok(ctx.missing.includes("plain_context"), `expected plain_context in missing, got ${JSON.stringify(ctx.missing)}`);
  const msg = buildContextRequestMessage(ctx);
  assert.match(msg, /plain-English explanation/i);
  assert.match(msg, /<X> is <what it is>/i);
});

test("gateDecisionContext still requests plain_context non-blockingly for direct-wall opaque resource asks", async (t) => {
  const dataDir = makeTempDir(t);
  const sentMessages = [];
  const sup = new FleetSupervisor({
    dataDir,
    forceMode: "auto",
    enableWatcher: false,
    runtime: { events: { emit() {} } },
    now: () => Date.parse("2026-12-06T03:10:00.000Z"),
    config: { enabled: true, mode: "auto", paseo: { enabled: true, only: true }, review: { enabled: false } },
    deps: {
      executor: {
        deliver: async ({ message }) => {
          sentMessages.push(message);
          return { status: "sent", route: "paseo-send", detail: "ok" };
        },
        inFlight: () => [],
        whenIdle: async () => {}
      }
    }
  });
  t.after(() => sup.stop?.());

  const thread = {
    key: "paseo:srv1.ads",
    kind: "paseo",
    id: "ads",
    title: "Find the ChatGPT Ads Session",
    repo: "buildbetter-app/buildbetter",
    agentStatus: "idle",
    meta: {
      serverId: "srv1",
      provider: "codex",
      conversation: [
        { role: "user", text: "Preserve paid signup attribution on PR #10325." },
        { role: "assistant", text: "Verified code changes on PR #10325. Blocked: sign in to Default form 998171 or grant Default workspace access." }
      ]
    }
  };
  const question = sup.store.upsertQuestion({
    dedupeKey: "wall:10325",
    kind: "agent-ask",
    threadKey: thread.key,
    title: "buildbetter #10325: provide booking proof?",
    body: "Sign in to Default form 998171 or grant Default workspace access.",
    options: ["provide workspace access", "send redacted receipt"],
    meta: { wall: "true" }
  });
  sup.knownThreads.set(thread.key, thread);

  const res = await sup.gateDecisionContext(sup.store.question(question.id), {
    byKey: new Map([[thread.key, thread]]),
    budgetLeft: 5,
    started: Date.parse("2026-12-06T03:10:00.000Z")
  });
  assert.equal(res.hold, false, "direct wall remains visible immediately without hiding urgent blocker");
  assert.equal(res.sent, true, "still asks owning agent to supply plain-English context in place");
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0], /plain-English explanation/i);
  const card = buildSupervisorCard(sup.store.question(question.id), {
    thread,
    now: Date.parse("2026-12-06T03:10:00.000Z")
  });
  assert.equal(card.needsYou, true, "downstream buildSupervisorCard must keep direct-wall blocker visible in Needs You");
});

test("withPaseo retries once on transient pre-dispatch connect timeout without retrying operations", async () => {
  let connectAttempts = 0;
  let closeCount = 0;
  let opCalls = 0;
  const seenTimeouts = [];
  const factory = (opts) => {
    seenTimeouts.push(opts.connectTimeoutMs);
    return {
      connect: async () => {
        connectAttempts += 1;
        if (connectAttempts === 1) throw new Error("Connection timed out");
      },
      close: async () => { closeCount += 1; }
    };
  };
  const out = await withPaseo(
    { paseo: { enabled: true, url: "ws://127.0.0.1:6767/ws", timeoutMs: 20_000 } },
    async () => {
      opCalls += 1;
      return "ok";
    },
    factory
  );
  assert.equal(out, "ok");
  assert.equal(connectAttempts, 2, "retries transient connect timeout once before dispatch");
  assert.equal(opCalls, 1, "runs operation exactly once");
  assert.equal(closeCount, 2, "closes both failed and succeeded clients cleanly");
  assert.equal(seenTimeouts[0], 12_000, "uses 12s connect timeout instead of aggressive 5s");
});
