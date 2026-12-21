import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveFleetConfig } from "../src/fleet/contracts.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import {
  buildOrganDecisionPayload,
  createOrganDecisionsGate,
  parseFleetOrganMode,
  resolveFleetOrganConfig
} from "../src/fleet/organ-decisions-gate.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { createFleetCapability, isFleetCapabilityRequest } from "../src/fleet/remote.js";

function sampleEntry(overrides = {}) {
  return {
    thread: {
      key: "paseo:host1:sess-42",
      title: "Fix flaky staging webhook deploy",
      lastActivityAt: "2026-12-20T22:00:00.000Z",
      lastAgentAt: "2026-12-20T22:00:00.000Z",
      lastUserAt: "2026-12-20T21:40:00.000Z",
      lastUserText: "Make sure CI is green and tests pass",
      lastAgentTail: "Tests are failing on webhook retry timeout. Should I merge anyway?",
      meta: { firstUserText: "Fix webhook retry timeout and verify CI" },
      ...(overrides.thread ?? {})
    },
    decision: {
      playbook: "ci-failed",
      message: "CI failed on webhook retry test; inspect and fix.",
      requiresJudge: true,
      ...(overrides.decision ?? {})
    },
    pr: overrides.pr === undefined
      ? { ref: "org/repo#101", state: "OPEN", isDraft: false, ci: { state: "FAILURE", failing: ["test"] } }
      : overrides.pr,
    classified: { state: "stalled", ...(overrides.classified ?? {}) },
    ledger: { attemptsWithoutProgress: 1, ...(overrides.ledger ?? {}) }
  };
}

function mockJsonResponse(body, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() { return body; },
    body: { async cancel() {} }
  };
}

test("organ decisions gate is completely inert when unset or mode=off", async () => {
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    throw new Error("should not fetch");
  };
  let fallbackCalled = 0;
  const fallbackGate = {
    enabled: true,
    model: "gpt-6-luna",
    url: "https://api.openai.com/v1/decisions",
    async evaluateBatch(entries) {
      fallbackCalled += 1;
      return new Map(entries.map((e) => [e.thread.key, { action: "wait", reason: "fallback" }]));
    },
    cacheSize: () => 0
  };

  const gate = createOrganDecisionsGate({
    config: { organ: { mode: "off", url: "https://api.openagi.sh", apiKey: "org_live_test123" } },
    fallbackGate,
    fetchImpl
  });

  assert.equal(gate.organEnabled, false);
  assert.equal(gate.enabled, true);
  assert.equal(gate.model, "gpt-6-luna");
  const out = await gate.evaluateBatch([sampleEntry()]);
  assert.equal(called, 0);
  assert.equal(fallbackCalled, 1);
  assert.equal(out.get("paseo:host1:sess-42")?.action, "wait");
});

test("resolveFleetConfig supports OPENAGI_FLEET_DECISIONS=organ shorthand and rejects unsafe http URLs", () => {
  assert.equal(parseFleetOrganMode("", "organ"), "replace");
  const cfg = resolveFleetConfig({
    OPENAGI_FLEET_DECISIONS: "organ",
    OPENAGI_ORGAN_API_URL: "https://api.openagi.sh",
    OPENAGI_ORGAN_API_KEY: "org_live_abc123"
  });
  assert.equal(cfg.decisions.enabled, false);
  assert.equal(cfg.organ.mode, "replace");
  assert.equal(cfg.organ.url, "https://api.openagi.sh");

  const unsafe = resolveFleetOrganConfig({ mode: "hybrid", url: "http://example.com:8080", apiKey: "org_live_abc" });
  assert.equal(unsafe.url, null);

  const tailscale = resolveFleetOrganConfig({ mode: "hybrid", url: "http://100.64.0.42:8080/", apiKey: "org_live_abc" });
  assert.equal(tailscale.url, "http://100.64.0.42:8080");
});

test("shadow mode preserves fallback verdicts, tracks head-to-head agreement, and closes the outcome loop", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ method: init.method, pathname, body, auth: init.headers.authorization });
    if (pathname === "/v1/streams") return mockJsonResponse({ ok: true, stream_id: body.stream_id });
    if (pathname === "/v1/decide") {
      return mockJsonResponse({
        ok: true,
        decision_id: `t:fleet_supervisor_gate:d${requests.length}`,
        choice: body.entity_id.endsWith("a") ? "send" : "wait",
        confidence: 0.88,
        probs: { wait: 0.08, send: 0.88, "ask-owner": 0.04 },
        sigma: 0.04,
        route: "local",
        warm: true
      });
    }
    if (pathname === "/v1/outcome") return mockJsonResponse({ ok: true, n_outcomes: 1 });
    if (pathname === "/v1/state") {
      return mockJsonResponse({ ok: true, version: "organ-v3.1", warm: true, n_decisions: 2, n_outcomes: 2, accuracy: 0.92, local_route_rate: 0.8 });
    }
    return mockJsonResponse({ ok: false }, 404);
  };

  const fallbackGate = {
    enabled: true,
    model: "gpt-6-luna",
    async evaluateBatch() {
      return new Map([
        ["paseo:h:a", { action: "send", reason: "keep-alive" }],
        ["paseo:h:b", { action: "ask-owner", reason: "needs owner" }]
      ]);
    },
    cacheSize: () => 2
  };

  const gate = createOrganDecisionsGate({
    config: { organ: { mode: "shadow", url: "https://api.openagi.sh", apiKey: "org_live_secret_token" } },
    fallbackGate,
    fetchImpl,
    now: () => 1_766_300_000_000
  });

  const verdicts = await gate.evaluateBatch([
    sampleEntry({ thread: { key: "paseo:h:a" } }),
    sampleEntry({ thread: { key: "paseo:h:b" } })
  ], { started: 1_766_300_000_000 });

  // Wait a tick for fire-and-forget outcome posts
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(verdicts.get("paseo:h:a")?.action, "send");
  assert.equal(verdicts.get("paseo:h:b")?.action, "ask-owner");

  const outcomes = requests.filter((r) => r.pathname === "/v1/outcome");
  assert.equal(outcomes.length, 2);
  assert.deepEqual(outcomes.map((o) => o.body.outcome).sort(), ["ask-owner", "send"]);

  const tel = await gate.telemetry({ includeRemote: true });
  assert.equal(tel.enabled, true);
  assert.equal(tel.mode, "shadow");
  assert.equal(tel.stats.shadowTotal, 2);
  assert.equal(tel.stats.shadowMatched, 1);
  assert.equal(tel.stats.shadowAgreementRate, 0.5);
  assert.equal(tel.remote.accuracy, 0.92);
});

test("hybrid mode resolves warm+local directly ($0 fallback) and escalates cold/uncertain entries to fallback + teaches organ", async () => {
  const outcomesSent = [];
  const fallbackSeen = [];
  const fetchImpl = async (url, init) => {
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    if (pathname === "/v1/streams") return mockJsonResponse({ ok: true });
    if (pathname === "/v1/decide") {
      if (body.entity_id === "paseo:h:local") {
        return mockJsonResponse({
          ok: true,
          decision_id: "t:g:d1",
          choice: "wait",
          confidence: 0.96,
          probs: { wait: 0.96, send: 0.02, "ask-owner": 0.02 },
          sigma: 0.02,
          route: "local",
          warm: true
        });
      }
      return mockJsonResponse({
        ok: true,
        decision_id: "t:g:d2",
        choice: "send",
        confidence: 0.51,
        probs: { wait: 0.30, send: 0.51, "ask-owner": 0.19 },
        sigma: 0.24,
        route: "escalate",
        warm: true
      });
    }
    if (pathname === "/v1/outcome") {
      outcomesSent.push(body);
      return mockJsonResponse({ ok: true });
    }
    return mockJsonResponse({ ok: false }, 404);
  };

  const fallbackGate = {
    enabled: true,
    model: "gpt-6-luna",
    async evaluateBatch(entries) {
      for (const e of entries) fallbackSeen.push(e.thread.key);
      return new Map(entries.map((e) => [e.thread.key, { action: "ask-owner", reason: "fallback owner check" }]));
    },
    cacheSize: () => 0
  };

  const gate = createOrganDecisionsGate({
    config: { organ: { mode: "hybrid", url: "https://api.openagi.sh", apiKey: "org_live_hybrid" } },
    fallbackGate,
    fetchImpl,
    now: () => 1_766_300_000_000
  });

  const verdicts = await gate.evaluateBatch([
    sampleEntry({ thread: { key: "paseo:h:local" } }),
    sampleEntry({ thread: { key: "paseo:h:uncertain" } })
  ], { started: 1_766_300_000_000 });

  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(fallbackSeen, ["paseo:h:uncertain"]);
  assert.equal(verdicts.get("paseo:h:local")?.action, "wait");
  assert.equal(verdicts.get("paseo:h:local")?.source, "organ");
  assert.equal(verdicts.get("paseo:h:uncertain")?.action, "ask-owner");
  assert.equal(outcomesSent.length, 1);
  assert.equal(outcomesSent[0].decision_id, "t:g:d2");
  assert.equal(outcomesSent[0].outcome, "ask-owner");

  const tel = await gate.telemetry();
  assert.equal(tel.stats.nLocalResolved, 1);
  assert.equal(tel.stats.nEscalated, 1);
  assert.equal(tel.stats.localResolutionRate, 0.5);
});

test("replace mode holds safely while cold, routes once warm, reads key from file, and fails safely when unreachable", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-organ-gate-"));
  const keyFile = path.join(tmpDir, "organ.key");
  fs.writeFileSync(keyFile, "org_live_from_file_12345\n", { mode: 0o600 });

  let warm = false;
  let down = false;
  let seenAuth = null;
  const fetchImpl = async (url, init) => {
    seenAuth = init.headers.authorization;
    if (down) throw new Error("ECONNREFUSED org_live_from_file_12345");
    const pathname = new URL(url).pathname;
    if (pathname === "/v1/streams") return mockJsonResponse({ ok: true });
    if (pathname === "/v1/decide") {
      return mockJsonResponse({
        ok: true,
        decision_id: warm ? "t:g:d_warm" : "t:g:d_cold",
        choice: "send",
        confidence: 0.91,
        probs: { wait: 0.05, send: 0.91, "ask-owner": 0.04 },
        sigma: 0.03,
        route: warm ? "local" : "escalate",
        warm
      });
    }
    if (pathname === "/v1/outcome") return mockJsonResponse({ ok: true });
    return mockJsonResponse({ ok: false }, 404);
  };

  try {
    const gate = createOrganDecisionsGate({
      config: { organ: { mode: "replace", url: "https://api.openagi.sh", apiKeyFile: keyFile } },
      fetchImpl,
      now: () => 1_766_300_000_000
    });

    // Cold start holds safely on wait instead of blind-sending
    const vCold = await gate.evaluateBatch([sampleEntry({ thread: { key: "paseo:h:r1" } })], { started: 1_766_300_000_000 });
    assert.equal(seenAuth, "Bearer org_live_from_file_12345");
    assert.equal(vCold.get("paseo:h:r1")?.action, "wait");

    // Recording an outcome clears the thread's cache and sends decision_id
    const recorded = await gate.recordOutcome("paseo:h:r1", "send");
    assert.equal(recorded, true);

    // Once warm, routes directly
    warm = true;
    const vWarm = await gate.evaluateBatch([sampleEntry({ thread: { key: "paseo:h:r1" } })], { started: 1_766_300_005_000 });
    assert.equal(vWarm.get("paseo:h:r1")?.action, "send");

    // Network error returns error verdict and scrubs raw token from telemetry
    down = true;
    const vDown = await gate.evaluateBatch([sampleEntry({ thread: { key: "paseo:h:r2" } })], { started: 1_766_300_010_000 });
    assert.equal(vDown.get("paseo:h:r2")?.action, "error");
    const tel = await gate.telemetry();
    assert.ok(!String(tel.stats.lastError ?? "").includes("org_live_from_file_12345"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildOrganDecisionPayload extracts compact structured features and PR graph edges", () => {
  const payload = buildOrganDecisionPayload(sampleEntry(), { nowMs: Date.parse("2026-12-20T22:15:00.000Z") });
  assert.equal(payload.stream_id, "fleet_supervisor_gate");
  assert.equal(payload.entity_id, "paseo:host1:sess-42");
  assert.equal(payload.features.playbook, "ci-failed");
  assert.equal(payload.features.pr_ci_state, "FAILURE");
  assert.equal(payload.features.pr_failing_count, 1);
  assert.equal(payload.features.agent_ends_with_question, true);
  assert.equal(payload.features.idle_min, 15);
  assert.deepEqual(payload.edges, { "pr:org/repo#101": 0.5 });
});

test("GET /fleet/api/organ route exposes authenticated plugin telemetry", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-organ-route-"));
  try {
    const route = createFleetRoute({
      dataDir: tmpDir,
      supervisor: {
        dataDir: tmpDir,
        getState: () => ({}),
        async organTelemetry({ includeRemote }) {
          return { ok: true, enabled: true, mode: "hybrid", includeRemote };
        }
      }
    });

    const getRes = await route("GET", "/fleet/api/organ", new URL("http://127.0.0.1/fleet/api/organ?remote=0"), async () => "");
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.enabled, true);
    assert.equal(getRes.body.mode, "hybrid");
    assert.equal(getRes.body.includeRemote, false);

    const postRes = await route("POST", "/fleet/api/organ", new URL("http://127.0.0.1/fleet/api/organ"), async () => "{}");
    assert.equal(postRes.status, 405);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("FleetSupervisor wires Organ plugin into decisionsGate, state, telemetry, and dismissQuestion outcome feedback", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-sup-organ-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const requests = [];
  const organFetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ pathname, body });
    if (pathname === "/v1/streams") return mockJsonResponse({ ok: true });
    if (pathname === "/v1/decide") {
      return mockJsonResponse({
        ok: true,
        decision_id: "t:fleet_supervisor_gate:d99",
        choice: "ask-owner",
        confidence: 0.93,
        probs: { wait: 0.04, send: 0.03, "ask-owner": 0.93 },
        sigma: 0.02,
        route: "local",
        warm: true
      });
    }
    if (pathname === "/v1/outcome") return mockJsonResponse({ ok: true, n_outcomes: 21 });
    if (pathname === "/v1/state") {
      return mockJsonResponse({
        ok: true,
        version: "organ-v3.1",
        warm: true,
        n_decisions: 1,
        n_outcomes: 21,
        local_route_rate: 0.85,
        metrics: { accuracy: 0.95, weighted_accuracy: 0.96, nll: 0.21, weighted_nll: 0.19, mean_sigma: 0.03 }
      });
    }
    return mockJsonResponse({ ok: false }, 404);
  };

  const config = resolveFleetConfig({
    OPENAGI_FLEET_SUPERVISOR: "1",
    OPENAGI_FLEET_MODE: "auto",
    OPENAGI_FLEET_ORGAN_MODE: "replace",
    OPENAGI_ORGAN_API_URL: "https://api.openagi.sh",
    OPENAGI_ORGAN_API_KEY: "org_live_supervisor_e2e"
  });

  const supervisor = new FleetSupervisor({
    config,
    dataDir,
    deps: {
      organFetch,
      env: { OPENAGI_ORGAN_API_URL: "https://api.openagi.sh", OPENAGI_ORGAN_API_KEY: "org_live_supervisor_e2e" }
    }
  });

  assert.equal(supervisor.decisionsGate.organEnabled, true);
  assert.equal(supervisor.decisionsGate.mode, "replace");
  assert.equal(supervisor.decisionsGate.model, "organ-v3.1");

  const st = supervisor.getState();
  assert.deepEqual(st.settings.decisions.organ, {
    enabled: true,
    mode: "replace",
    streamId: "fleet_supervisor_gate"
  });

  // Evaluate a thread so pending decision_id is tracked, then dismiss a card on that thread
  const verdicts = await supervisor.decisionsGate.evaluateBatch([sampleEntry({ thread: { key: "paseo:h:e2e" } })]);
  assert.equal(verdicts.get("paseo:h:e2e")?.action, "ask-owner");

  const q = supervisor.store.upsertQuestion({
    dedupeKey: "organ-e2e-q1",
    threadKey: "paseo:h:e2e",
    kind: "decision",
    title: "Needs your decision",
    body: "Should we proceed?",
    options: ["continue", "stop"]
  });
  supervisor.dismissQuestion(q.id);
  await new Promise((r) => setTimeout(r, 20));

  const outcomeReq = requests.find((r) => r.pathname === "/v1/outcome");
  assert.ok(outcomeReq, "expected dismissQuestion to send outcome feedback to Organ");
  assert.equal(outcomeReq.body.decision_id, "t:fleet_supervisor_gate:d99");
  assert.equal(outcomeReq.body.outcome, "wait");

  const tel = await supervisor.organTelemetry({ includeRemote: true });
  assert.equal(tel.enabled, true);
  assert.equal(tel.mode, "replace");
  assert.equal(tel.stats.nDecisions, 1);
  assert.equal(tel.stats.nOutcomes, 1);
  assert.equal(tel.remote.accuracy, 0.95);
  assert.equal(tel.remote.weightedAccuracy, 0.96);
  assert.equal(tel.remote.nll, 0.21);
  assert.equal(tel.remote.meanSigma, 0.03);
});

test("recordOutcome bounds in-flight concurrency during burst fallback batches", async () => {
  let activeOutcomes = 0;
  let maxConcurrentOutcomes = 0;
  const fetchImpl = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/v1/streams") return mockJsonResponse({ ok: true });
    if (pathname === "/v1/outcome") {
      activeOutcomes += 1;
      maxConcurrentOutcomes = Math.max(maxConcurrentOutcomes, activeOutcomes);
      await new Promise((r) => setTimeout(r, 8));
      activeOutcomes -= 1;
      return mockJsonResponse({ ok: true });
    }
    return mockJsonResponse({ ok: false }, 404);
  };

  const gate = createOrganDecisionsGate({
    config: { organ: { mode: "hybrid", url: "https://api.openagi.sh", apiKey: "org_live_burst_test" } },
    fetchImpl
  });

  const results = await Promise.all(
    Array.from({ length: 12 }, (_, idx) => gate.recordOutcome(`paseo:h:t${idx}`, "wait", { decisionId: `t:g:d${idx}` }))
  );
  assert.equal(results.every(Boolean), true);
  assert.ok(maxConcurrentOutcomes <= 2, `expected <= 2 concurrent outcomes, saw ${maxConcurrentOutcomes}`);
  const tel = await gate.telemetry();
  assert.equal(tel.stats.nOutcomes, 12);
  assert.equal(tel.stats.nErrors, 0);
});


test("RemoteFleetSupervisor capability allowlists and forwards lightweight GET /fleet/api/organ", async () => {
  assert.equal(isFleetCapabilityRequest("GET", "/fleet/api/organ"), true);
  assert.equal(isFleetCapabilityRequest("DELETE", "/fleet/api/organ"), false);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-organ-cap-"));
  try {
    const cap = createFleetCapability({
      dataDir: tmpDir,
      getState: () => ({}),
      async organTelemetry({ includeRemote }) {
        return { ok: true, enabled: true, mode: "hybrid", includeRemote };
      }
    });
    const out = await cap.invoke("request", {
      method: "GET",
      path: "/fleet/api/organ",
      body: { remote: "0" },
      lightweight: true
    });
    assert.equal(out.lightweight, true);
    assert.equal(out.response.status, 200);
    assert.equal(out.response.body.enabled, true);
    assert.equal(out.response.body.includeRemote, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("organ decisions gate retries once on transient socket close and tracks errorCounts", async () => {
  let decideCalls = 0;
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/v1/streams") return mockJsonResponse({ ok: true });
    if (pathname === "/v1/decide") {
      decideCalls += 1;
      if (decideCalls === 1) {
        const err = new TypeError("fetch failed");
        err.cause = { code: "UND_ERR_SOCKET" };
        throw err;
      }
      return mockJsonResponse({
        ok: true,
        decision_id: "t:g:d1",
        choice: "wait",
        confidence: 0.91,
        probs: { wait: 0.91, send: 0.05, "ask-owner": 0.04 },
        sigma: 0.03,
        route: "local",
        warm: true
      });
    }
    return mockJsonResponse({ ok: true });
  };

  const gate = createOrganDecisionsGate({
    config: { organ: { mode: "hybrid", url: "https://api.openagi.sh", apiKey: "org_live_retry_test" } },
    fetchImpl
  });

  const verdicts = await gate.evaluateBatch([sampleEntry({ thread: { key: "paseo:h:retry" } })]);
  assert.equal(verdicts.get("paseo:h:retry")?.action, "wait");
  const tel = await gate.telemetry();
  assert.equal(tel.stats.nRetries, 1);
  assert.equal(tel.stats.nErrors, 0);
  assert.equal(tel.stats.errorCounts.socket, 0);
});
