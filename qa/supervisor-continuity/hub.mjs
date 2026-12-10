#!/usr/bin/env node
// Supervisor chat continuity QA hub (synthetic). An isolated OpenAGI hub with
// one paired phone, two fixture decisions and a coding thread, and a model
// that only reports what it was given, so the iPhone app can be driven
// against it and every reply shows which item and how much history reached
// the model:
//
//   node qa/supervisor-continuity/hub.mjs --host 192.168.1.110 --port 47812 --out /tmp/qa-continuity
//
// Fixture cards are built with the production card builder from synthetic
// questions. Card actions are refused: nothing is approved, merged or sent,
// and the model never calls a tool. Nothing touches ~/.openagi: the data dir
// lives under --out.
//
// Writes into --out:
//   hub.json     url, owner token, phone node id and token (test-only)
//   calls.jsonl  one line per model call: input, the selected item it got,
//                and how many earlier turns of the conversation it saw
import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createDurableRuntime, createHostedInterface } from "../../src/index.js";
import { NodeRegistry } from "../../src/node-registry.js";
import { buildSupervisorCard } from "../../src/fleet/cards.js";

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
  if (value.startsWith("--")) pairs.push([value.slice(2), all[index + 1]]);
  return pairs;
}, []));
const out = path.resolve(args.out ?? "/tmp/openagi-supervisor-continuity-qa");
const host = args.host ?? "127.0.0.1";
const port = Number(args.port ?? 47812);
// "record": card acts are recorded (acts.jsonl) and answered "sent", and the
// decision closes, as a real answer would. Synthetic: nothing is acted on.
// Default "refuse": every card act is refused.
const actsMode = args.acts === "record" ? "record" : "refuse";
// The first N acts fail with a hub error (503), to show a retry with the
// same idempotency key reaches the hub once.
let failFirstActs = Number(args["fail-first-acts"] ?? 0);
let rateLimitFirstActs = Number(args["rate-limit-first-acts"] ?? 0);
const OUTCOME_VERIFIED_AT = new Date(Date.now() - 60_000).toISOString();
fs.mkdirSync(out, { recursive: true });
const dataDir = fs.mkdtempSync(path.join(out, "data-"));
const ownerToken = crypto.randomBytes(24).toString("base64url");
const phone = { id: `mobile:qa-${crypto.randomBytes(4).toString("hex")}`, token: crypto.randomBytes(32).toString("base64url") };
const nodeRegistry = new NodeRegistry({ dir: path.join(dataDir, "nodes") });
nodeRegistry.enroll(phone.id, phone.token, { platform: "mobile", name: "QA iPhone" });
const append = (file, entry) => fs.appendFileSync(path.join(out, file), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);

export const THREAD_A = "paseo:srv_qa.aaaaaaaa-0000-4000-8000-00000000000a";
export const THREAD_B = "paseo:srv_qa.bbbbbbbb-0000-4000-8000-00000000000b";
export const THREAD_LONE = "paseo:srv_qa.cccccccc-0000-4000-8000-00000000000c";
const now = new Date().toISOString();
const rows = [
  { key: THREAD_A, kind: "paseo", title: "QA fixture: staging bucket rename", repo: "qa/fixture", branch: "qa/bucket", state: "waiting", health: "yellow", reason: "waiting on owner", lastActivityAt: now },
  { key: THREAD_B, kind: "paseo", title: "QA fixture: docs build pin", repo: "qa/fixture", branch: "qa/docs-node", state: "waiting", health: "yellow", reason: "waiting on owner", lastActivityAt: now },
  { key: THREAD_LONE, kind: "paseo", title: "QA fixture: test suite run", repo: "qa/fixture", branch: "qa/tests", state: "running", health: "green", reason: "turn in progress", lastAgentText: "Running the fixture test suite.", lastActivityAt: now }
];
const questions = [
  { id: "fq-qa-bucket", status: "open", kind: "decision", threadKey: THREAD_A, createdAt: now, updatedAt: now,
    title: "Rename the QA staging bucket to qa-assets?", body: "Unblocks the QA asset upload. Read-only fixture: answering does nothing.",
    options: ["Rename", "Keep the name"] },
  { id: "fq-qa-docs", status: "open", kind: "decision", threadKey: THREAD_B, createdAt: now, updatedAt: now,
    title: "Pin the QA docs build to Node 22?", body: "Unblocks the QA docs deploy. Read-only fixture: answering does nothing.",
    options: ["Pin to Node 22", "Hold"] }
];
const rowsByKey = new Map(rows.map((row) => [row.key, row]));
let cards = questions.map((question) => buildSupervisorCard(question, { rowsByKey }));

const runtime = createDurableRuntime({ dataDir });
runtime.fleetSupervisor = {
  dataDir,
  getState: () => ({
    enabled: true, running: false, mode: "suggest", lastTickAt: now, nextTickAt: null,
    questions: questions.filter((q) => q.status === "open"), cards, actions: [], preferences: null,
    snapshot: { at: now, threads: rows, sourceErrors: {} }
  }),
  // Synthetic acts only. "refuse": every action is refused. "record": the
  // action is written to acts.jsonl, answered "sent", and the card closes.
  actCard: async (cardId, input) => {
    if (actsMode !== "record") throw Object.assign(new Error("QA fixture cards are read-only."), { status: 409 });
    const question = questions.find((q) => q.id === cardId);
    if (!question || question.status !== "open") return null;
    append("acts.jsonl", { cardId, op: input?.op ?? null, value: input?.value ?? null, items: input?.items ?? null });
    question.status = "answered";
    cards = cards.filter((c) => c.id !== cardId);
    return { ok: true, kind: "answer", status: "sent", delivery: { status: "sent", detail: "QA fixture: recorded, nothing acted on." } };
  },
  // One outcome, verified once (a minute before the hub started).
  getActiveWork: async () => ({ items: [{ id: "aw_qa", goal: "QA fixture: docs shipped", state: "done", outcomeVerified: true,
    verifiedAt: OUTCOME_VERIFIED_AT, verifiedBy: "owner", prRef: "qa/fixture#9" }] }),
  answerQuestion: async () => { throw Object.assign(new Error("QA fixture questions are read-only."), { status: 409 }); }
};

// Reports what reached the model: the selected item from the turn context
// and the number of earlier turns in this conversation.
function selectedItem(turnContext) {
  const match = /Selected OpenAGI item data[^\n]*\n(\{.*\})\n/.exec(String(turnContext ?? ""));
  if (!match) return null;
  try {
    const item = JSON.parse(match[1]);
    let detail = null;
    try {
      const content = JSON.parse(item.content ?? "null");
      detail = content?.thread?.lastAgentText ?? null;
    } catch {}
    return { id: item.record?.id ?? null, title: item.title ?? null, summary: item.summary ?? detail ?? null };
  } catch { return null; }
}
let callCount = 0;
runtime.agentHost.modelProvider = {
  name: "qa-recorder", model: "qa-recorder", isConfigured: () => true,
  async generate(request) {
    const n = ++callCount;
    const item = selectedItem(request.turnContext);
    const earlier = Math.max(0, (request.messages ?? []).filter((m) => m.role === "user" || m.role === "assistant").length - 1);
    append("calls.jsonl", { call: n, input: request.input, item, earlierTurns: earlier });
    const about = item && item.id
      ? `About “${item.title}” (${item.id}).${item.summary ? ` ${item.summary}` : ""}`
      : "No item selected: answering about Supervisor in general.";
    return { id: `qa_${n}`, text: `QA reply ${n}. ${about} Earlier turns I can see: ${earlier}.`, provider: "qa", model: "qa-recorder", toolCalls: [] };
  }
};

await runtime.agentHost.handleMessage({ text: "qa warm-up", channel: "local", from: "qa", sessionId: "qa:warm-up" });
callCount = 0;
fs.rmSync(path.join(out, "calls.jsonl"), { force: true });
// --fail-first-acts N: the first N card actions are answered 503 before the
// hub's own route runs (the hub restarting, say). Nothing is acted on here,
// but a device cannot tell a 503 from one sent after acting (a proxy's), so
// it shows the action as unconfirmed and never resends it on its own.
// --rate-limit-first-acts N: the first N are answered 429 (refused before
// acting): the device retries under the same key and the next one acts.
if (failFirstActs > 0 || rateLimitFirstActs > 0) {
  const createServer = http.createServer.bind(http);
  http.createServer = (...serverArgs) => {
    const at = serverArgs.findIndex((arg) => typeof arg === "function");
    const handler = serverArgs[at];
    serverArgs[at] = (req, res) => {
      const act = /^\/fleet\/api\/cards\/([^/?]+)\/act(?:\?|$)/.exec(req.url ?? "");
      if (rateLimitFirstActs > 0 && req.method === "POST" && act) {
        rateLimitFirstActs -= 1;
        append("acts.jsonl", { cardId: decodeURIComponent(act[1]), failed: "simulated 429 before the hub's route (--rate-limit-first-acts)" });
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "QA fixture: too many requests. Nothing was recorded." }));
        return;
      }
      if (failFirstActs > 0 && req.method === "POST" && act) {
        failFirstActs -= 1;
        append("acts.jsonl", { cardId: decodeURIComponent(act[1]), failed: "simulated 503 before the hub's route (--fail-first-acts)" });
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "QA fixture: OpenAGI is restarting. Nothing was recorded." }));
        return;
      }
      return handler(req, res);
    };
    return createServer(...serverArgs);
  };
}
const app = createHostedInterface(runtime, { host, port, authToken: ownerToken, dataDir, nodeRegistry, tickerMs: 60_000 });
const { url } = await app.listen();
fs.writeFileSync(path.join(out, "hub.json"), JSON.stringify({ url, ownerToken, phone, dataDir, threads: { THREAD_A, THREAD_B, THREAD_LONE } }, null, 2));
process.stdout.write(`${JSON.stringify({ url, out })}\n`);
const stop = async () => { await app.close().catch(() => {}); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
