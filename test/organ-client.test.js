import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OrganClient, createLearnedModelClient, validateOrganBaseUrl } from "../src/learning/organ-client.js";
import { ModelClient } from "../src/learning/model-client.js";
import { MemorySystem } from "../src/memory-system.js";

test("validateOrganBaseUrl accepts https, loopback, and Tailscale hosts and rejects public plaintext http", () => {
  assert.equal(validateOrganBaseUrl("https://api.openagi.sh/"), "https://api.openagi.sh");
  assert.equal(validateOrganBaseUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(validateOrganBaseUrl("http://localhost:8080/"), "http://localhost:8080");
  assert.equal(validateOrganBaseUrl("http://100.117.20.46:8080"), "http://100.117.20.46:8080");
  assert.equal(validateOrganBaseUrl("http://buildbot3.tailfc2f1c.ts.net:8080"), "http://buildbot3.tailfc2f1c.ts.net:8080");
  // Public plaintext HTTP and embedded credentials must be rejected.
  assert.equal(validateOrganBaseUrl("http://example.com:8080"), null);
  assert.equal(validateOrganBaseUrl("http://100.63.0.1:8080"), null);
  assert.equal(validateOrganBaseUrl("https://user:pass@api.openagi.sh"), null);
  assert.equal(validateOrganBaseUrl(""), null);
});

test("OrganClient is completely inert when OPENAGI_ORGAN_API_URL is unset", async () => {
  let fetches = 0;
  const client = new OrganClient({
    url: "",
    apiKey: "",
    apiKeyFile: "",
    fetchImpl: async () => { fetches += 1; throw new Error("should not fetch"); }
  });
  assert.equal(client.enabled(), false);
  assert.equal(client.usable("t2"), false);
  assert.equal(await client.health(), null);
  assert.equal(await client.scoreSuggestion({ title: "x", rationale: "y", category: "task" }), null);
  assert.equal(fetches, 0);

  const fallback = createLearnedModelClient({ url: "", apiKey: "", apiKeyFile: "" });
  assert.ok(fallback instanceof ModelClient);
});

test("OrganClient full closed-loop lifecycle: streams, decisions, outcomes, dedupe, and telemetry", async (t) => {
  const seen = { streams: [], decides: [], outcomes: [] };
  let decSeq = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      if (req.method === "GET" && req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, version: "organ-v3.1", text_encoder: "onnx", uptime_s: 42.1 }));
        return;
      }
      if (req.headers.authorization !== "Bearer org_test_secret_token_123456") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/streams") {
        seen.streams.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, created: true }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/decide") {
        seen.decides.push(body);
        decSeq += 1;
        const probs = body.stream_id === "openagi_suggestions"
          ? { reject: 0.25, accept: 0.75 }
          : body.stream_id === "openagi_drafts"
            ? { discard: 0.2, approve: 0.8 }
            : body.stream_id === "openagi_turns"
              ? { continue: 0.85, stop_or_nudge: 0.15 }
              : body.stream_id === "openagi_signals"
                ? { low_value: 0.1, high_value: 0.9 }
                : { evict: 0.3, keep: 0.7 };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          version: "organ-v3.1",
          decision_id: `dec_${decSeq}`,
          probs,
          sigma: 0.04,
          route: "local"
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/outcome") {
        seen.outcomes.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, n_outcomes: seen.outcomes.length }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          n_streams: 2,
          streams: {
            openagi_suggestions: { n_outcomes: 25, warm: true, metrics: { accuracy: 0.88 } },
            openagi_turns: { n_outcomes: 3, warm: false, metrics: { accuracy: 0.67 } }
          }
        }));
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-organ-key-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const keyFile = path.join(tmp, "organ.key");
  fs.writeFileSync(keyFile, "org_test_secret_token_123456\n", { mode: 0o600 });

  const client = new OrganClient({
    url: `http://127.0.0.1:${port}`,
    apiKey: "",
    apiKeyFile: keyFile,
    timeoutMs: 2000
  });
  assert.equal(client.enabled(), true);

  const h = await client.health();
  assert.equal(h.ok, true);
  assert.equal(client.usable("t2"), true);    // warm === true
  assert.equal(client.usable("turn"), false); // warm === false

  // 1. Suggestion decision -> accepted outcome
  const s = await client.scoreSuggestion({ id: "sug_1", title: "Merge PR #42", rationale: "All checks green", category: "task" });
  assert.equal(s.pAccept, 0.75);
  assert.equal(s.decisionId, "dec_1");
  client.onOutcomeGraded({ id: "out_s1", kind: "work-suggestion", refId: "sug_1", groundedFate: "accepted", metadata: { learned: { decisionId: s.decisionId } } });
  // Duplicate grade with same label must be deduped
  client.onOutcomeGraded({ id: "out_s1", kind: "work-suggestion", refId: "sug_1", groundedFate: "accepted", metadata: { learned: { decisionId: s.decisionId } } });

  // 2. Draft decision -> discarded outcome
  const d = await client.decideDraft({ id: "drf_1", title: "Follow-up email", body: "Checking in...", channel: "email" });
  assert.equal(d.pApprove, 0.8);
  client.onOutcomeGraded({ id: "out_d1", kind: "work-draft", refId: "drf_1", groundedFate: "discarded", metadata: { learned: { decisionId: d.decisionId } } });

  // 3. Turn + Signal + KeepScores
  const turn = await client.scoreTurn({ entity_id: "sess_1", agent_text: "Done!", prev_owner_text: "Fix bug", provider: "codex" });
  assert.equal(turn.pStop, 0.15);
  client.onOutcomeGraded({ id: "out_t1", kind: "agent-reply", refId: "sess_1", groundedFate: "rated-up", metadata: { learnedTurn: { decisionId: turn.decisionId } } });

  const sig = await client.scoreSignal({ text: "Urgent prod outage", channel: "telegram" });
  assert.equal(sig.value, 0.9);
  const keep = await client.keepScores([{ id: "mem_1", text: "Always deploy to staging first", tier: "long", kind: "rule", source: "owner", strength: 0.9 }]);
  assert.equal(keep.scores.mem_1, 0.7);

  // Let fire-and-forget outcome calls settle
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(seen.outcomes.length, 3);
  assert.deepEqual(
    seen.outcomes.map((o) => [o.stream_id, o.decision_id, o.outcome]),
    [
      ["openagi_suggestions", "dec_1", "accept"],
      ["openagi_drafts", "dec_2", "discard"],
      ["openagi_turns", "dec_3", "continue"]
    ]
  );

  const tel = await client.telemetry();
  assert.equal(tel.ok, true);
  assert.equal(tel.backend, "organ-v3.1");
  assert.equal(tel.nDecisions, 5);
  assert.equal(tel.nOutcomes, 3);
  assert.equal(tel.remote.textEncoder, "onnx");
});

test("OrganClient fails open and trips circuit breaker on repeated errors", async () => {
  let calls = 0;
  let clock = 1000;
  const client = new OrganClient({
    url: "http://127.0.0.1:19999",
    apiKey: "org_test_secret_token_123456",
    now: () => clock,
    fetchImpl: async () => { calls += 1; throw new Error("ECONNREFUSED"); }
  });
  for (let i = 0; i < 6; i += 1) {
    assert.equal(await client.scoreSignal({ text: "hi", channel: "web" }), null);
  }
  assert.equal(calls, 3); // Breaker opened after 3 failures
  clock += 61_000;
  assert.equal(await client.scoreSignal({ text: "hi", channel: "web" }), null);
  assert.equal(calls, 4); // Half-open probe after cooldown
});

test("OrganClient closes grounded loops for openagi_signals and openagi_memory via MemorySystem", async () => {
  const recorded = [];
  let seq = 0;
  const client = new OrganClient({
    url: "http://127.0.0.1:19998",
    apiKey: "org_test_secret_token_999999",
    fetchImpl: async (url, init) => {
      const p = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : null;
      if (p === "/v1/streams") return { status: 200, async json() { return { ok: true }; }, body: { async cancel() {} } };
      if (p === "/v1/decide") {
        seq += 1;
        return {
          status: 200,
          async json() {
            return { ok: true, version: "organ-v3.1", decision_id: `d_${seq}`, probs: { high_value: 0.82, keep: 0.76 }, sigma: 0.04, route: "escalate" };
          },
          body: { async cancel() {} }
        };
      }
      if (p === "/v1/outcome") {
        recorded.push(body);
        return { status: 200, async json() { return { ok: true }; }, body: { async cancel() {} } };
      }
      return { status: 404, async json() { return { ok: false }; }, body: { async cancel() {} } };
    }
  });

  // 1. Signal decision -> downstream outcome closes openagi_signals loop
  const sig = await client.scoreSignal({ text: "Production deploy failed", channel: "telegram" });
  assert.equal(sig.decisionId, "d_1");
  client.onOutcomeGraded({
    id: "out_sig_1",
    kind: "agent-reply",
    channel: "telegram",
    groundedFate: "rated-up",
    metadata: { learnedMode: "live", learnedSignalDecisionId: sig.decisionId }
  });

  // 2. Memory keepScore -> MemorySystem recall ("keep") & correction supersede ("evict")
  const mem = new MemorySystem({ onMemoryOutcome: (ev) => client.onMemoryOutcome(ev) });
  const itemKeep = mem.remember({ content: "Deploy to staging before prod", tier: "long", kind: "rule", source: "owner" });
  const itemDrop = mem.remember({ content: "Old wrong staging URL", tier: "medium", kind: "fact", source: "agent" });
  await client.keepScores([
    { id: itemKeep.id, text: itemKeep.content, tier: itemKeep.tier },
    { id: itemDrop.id, text: itemDrop.content, tier: itemDrop.tier }
  ]);
  mem.recordRecalls([itemKeep.id], { source: "retrieve" });
  mem.correct({ id: itemDrop.id, content: "New staging URL is staging.example.com" });

  await new Promise((r) => setTimeout(r, 80));

  const sigOut = recorded.find((r) => r.stream_id === "openagi_signals");
  assert.ok(sigOut, "expected openagi_signals outcome");
  assert.equal(sigOut.decision_id, "d_1");
  assert.equal(sigOut.outcome, "high_value");

  const keepOut = recorded.find((r) => r.stream_id === "openagi_memory" && r.outcome === "keep");
  const evictOut = recorded.find((r) => r.stream_id === "openagi_memory" && r.outcome === "evict");
  assert.ok(keepOut, "expected openagi_memory keep outcome on recall");
  assert.equal(keepOut.decision_id, "d_2");
  assert.ok(evictOut, "expected openagi_memory evict outcome on supersede");
  assert.equal(evictOut.decision_id, "d_3");
});
