import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SourceHealth, ageFreshness, buildFreshness } from "../src/fleet/freshness.js";
import { buildSupervisorDeck, isSameDecisionGroupable } from "../src/fleet/cards.js";
import { FleetStore } from "../src/fleet/store.js";
import { FleetSupervisor, buildProactiveDecisionCards } from "../src/fleet/supervisor.js";
import { normalizeDecisionCards, reconcileLiveDecisionCards } from "../src/shared-conversations.js";

const NOW = Date.parse("2026-12-25T20:00:00Z");

function makeDir(t, prefix = "openagi-pr2a-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("freshness debounces display-only host outages across 2 scans while keeping sources[] reactive on scan 1", () => {
  const health = new SourceHealth({ now: () => NOW });
  health.ok("paseo-host:srv_1", { at: NOW - 120_000, label: "BuildBot3" });

  // Scan 1 offline: sources[] immediately reports offline, health.state stays "ok" (1-scan debounce).
  health.offline("paseo-host:srv_1", { at: NOW - 60_000, label: "BuildBot3" });
  const scan1 = buildFreshness(health.state, { now: NOW - 60_000, lastTickAt: new Date(NOW - 60_000).toISOString(), enabled: true });
  const s1Host = scan1.sources.find((s) => s.id === "paseo-host:srv_1");
  assert.equal(s1Host.status, "offline");
  assert.equal(s1Host.consecutiveNotLive, 1);
  assert.equal(scan1.health.state, "ok");
  assert.equal(scan1.health.degradedSources.length, 0);

  // Scan 2 offline: health.state flips to "degraded" with human label (zero srv_).
  health.offline("paseo-host:srv_1", { at: NOW, label: "BuildBot3" });
  const scan2 = buildFreshness(health.state, { now: NOW, lastTickAt: new Date(NOW).toISOString(), enabled: true });
  assert.equal(scan2.health.state, "degraded");
  assert.equal(scan2.health.degradedSources.length, 1);
  assert.equal(scan2.health.degradedSources[0].label, "BuildBot3");
  assert.doesNotMatch(scan2.health.degradedSources[0].line, /srv_/);

  // Scan stopped (stale lastTickAt) -> stoppedScanning true with headline.
  const stale = buildFreshness(health.state, { now: NOW + 15 * 60_000, lastTickAt: new Date(NOW).toISOString(), enabled: true });
  assert.equal(stale.health.state, "stopped");
  assert.equal(stale.health.stoppedScanning, true);
  assert.match(stale.health.stoppedHeadline, /List may be out of date/);

  // ageFreshness marks unreachable hub immediately degraded.
  const aged = ageFreshness(scan1, { now: NOW, unreachable: "timeout" });
  assert.equal(aged.health.state, "degraded");
  assert.ok(aged.health.degradedSources.some((s) => s.id === "fleet-computer"));
});

test("sameDecisionAs groups identical non-red-line asks across distinct threads and NEVER groups merge/permission asks", (t) => {
  const qA = {
    id: "fq_a",
    kind: "agent-ask",
    status: "open",
    threadKey: "codex:api",
    title: "Sidebar density?",
    body: "Should the sidebar use compact or comfortable spacing?",
    options: ["Compact", "Comfortable"],
    createdAt: new Date(NOW - 60_000).toISOString()
  };
  const qB = {
    id: "fq_b",
    kind: "agent-ask",
    status: "open",
    threadKey: "codex:worker",
    sameDecisionAs: "fq_a",
    title: "Sidebar density?",
    body: "Should the sidebar use compact or comfortable spacing?",
    options: ["Comfortable", "Compact"],
    createdAt: new Date(NOW - 30_000).toISOString()
  };
  const mA = {
    id: "fq_m1",
    kind: "ready",
    status: "open",
    threadKey: "codex:sales",
    prRef: "acme/sales-svc#10",
    mergeAsk: true,
    title: "Merge acme/sales-svc#10?",
    body: "CI green.",
    options: ["Merge", "Wait"],
    createdAt: new Date(NOW - 60_000).toISOString()
  };
  const mB = {
    id: "fq_m2",
    kind: "ready",
    status: "open",
    threadKey: "codex:worker2",
    prRef: "acme/worker-svc#11",
    sameDecisionAs: "fq_m1",
    mergeAsk: true,
    title: "Merge acme/worker-svc#11?",
    body: "CI green.",
    options: ["Merge", "Wait"],
    createdAt: new Date(NOW - 30_000).toISOString()
  };
  assert.equal(isSameDecisionGroupable(qA, qA), true);
  assert.equal(isSameDecisionGroupable(mA, mA), false);

  const snapshot = {
    at: new Date(NOW).toISOString(),
    threads: [
      { key: "codex:api", title: "api", workspace: "api", state: "waiting", lastActivityAt: new Date(NOW).toISOString() },
      { key: "codex:worker", title: "worker", workspace: "worker", state: "waiting", lastActivityAt: new Date(NOW).toISOString() },
      { key: "codex:sales", title: "sales", workspace: "sales", state: "waiting", lastActivityAt: new Date(NOW).toISOString() },
      { key: "codex:worker2", title: "worker2", workspace: "worker2", state: "waiting", lastActivityAt: new Date(NOW).toISOString() }
    ]
  };
  const deck = buildSupervisorDeck({ questions: [qA, qB, mA, mB], snapshot, actions: [], preferences: {}, now: NOW });
  const grouped = deck.cards.find((c) => c.questionId === "fq_a");
  assert.ok(grouped, "target card fq_a must exist");
  assert.equal(deck.cards.some((c) => c.questionId === "fq_b"), false, "fq_b must fold into fq_a");
  assert.equal(grouped.groupedCount, 2);
  assert.deepEqual(grouped.groupedQuestionIds, ["fq_a", "fq_b"]);

  // Merge approvals MUST stay separate.
  assert.ok(deck.cards.some((c) => c.questionId === "fq_m1"));
  assert.ok(deck.cards.some((c) => c.questionId === "fq_m2"));

  // Fan-out answer delivery with one failure reports partialFailure and keeps failed question open.
  const dir = makeDir(t);
  const sup = new FleetSupervisor({ dataDir: dir, config: { paseo: { enabled: false } } });
  const store = sup.store;
  const qa = store.upsertQuestion({ dedupeKey: "ask:g1", kind: "agent-ask", threadKey: "codex:api", title: "Sidebar density?", body: "Compact or comfortable?", options: ["Compact", "Comfortable"] });
  const qb = store.upsertQuestion({ dedupeKey: "ask:g2", kind: "agent-ask", threadKey: "codex:worker", title: "Sidebar density?", body: "Compact or comfortable?", options: ["Compact", "Comfortable"] });
  store.recordReview(qb.id, { sameDecisionAs: qa.id, reason: "same non-red-line ask", category: "live" });
  store.state.snapshot = {
    at: new Date(NOW).toISOString(),
    threads: [
      { key: "codex:api", title: "api", workspace: "api", state: "waiting", lastActivityAt: new Date(NOW).toISOString() },
      { key: "codex:worker", title: "worker", workspace: "worker", state: "waiting", lastActivityAt: new Date(NOW).toISOString() }
    ]
  };
  const seen = [];
  sup.answerQuestion = async (id, answer) => {
    seen.push({ id, answer });
    if (id === qb.id) {
      return { ok: false, status: "failed", delivery: { status: "failed", detail: "worker host offline" } };
    }
    store.answerQuestion(id, answer);
    return { ok: true, status: "sent", delivery: { status: "sent" } };
  };
  return sup.actCard(qa.id, { op: "answer", value: "Compact" }).then((res) => {
    assert.equal(seen.length, 2);
    assert.equal(res.ok, false);
    assert.equal(res.partialFailure, true);
    assert.equal(res.status, "partial");
    assert.equal(res.failedTargets.length, 1);
    assert.equal(res.failedTargets[0].questionId, qb.id);
    assert.equal(store.question(qa.id).status, "answered");
    assert.equal(store.question(qb.id).status, "open", "failed sibling must stay open");
  });
});

test("buildProactiveDecisionCards carries questionId and reconcileLiveDecisionCards marks answered pointers", (t) => {
  const dir = makeDir(t);
  const store = new FleetStore({ dir });
  const q = store.upsertQuestion({
    dedupeKey: "ask:ptr",
    kind: "agent-ask",
    threadKey: "codex:api",
    title: "Use compact layout?",
    body: "Pick compact or expanded.",
    options: ["Compact", "Expanded"]
  });
  const cards = buildProactiveDecisionCards({ openQ: q, label: "api" });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].questionId, q.id);

  // normalizeDecisionCards preserves questionId.
  const norm = normalizeDecisionCards(cards);
  assert.equal(norm[0].questionId, q.id);

  // While open, card stays unresolved.
  const whileOpen = reconcileLiveDecisionCards(norm, [], null, store);
  assert.equal(whileOpen[0].resolvedStatus, undefined);

  // Once answered in fleetStore, pointer reconciles to resolvedStatus: "answered".
  store.answerQuestion(q.id, "Compact");
  const afterAnswer = reconcileLiveDecisionCards(norm, [], null, store);
  assert.equal(afterAnswer[0].resolvedStatus, "answered");
  assert.ok(afterAnswer[0].badges.some((b) => b.label === "Answered" && b.tone === "good"));
});
