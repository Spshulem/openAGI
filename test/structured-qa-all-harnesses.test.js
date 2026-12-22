import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decodeStep, summarizeSteps } from "../src/fleet/sources/antigravity.js";
import { listCodingFleetThreads } from "../src/fleet/sources/coding.js";
import { CodingStore } from "../src/coding/store.js";
import { CodingApprovalStore } from "../src/coding/approvals.js";
import { listClaudeThreads } from "../src/fleet/sources/claude.js";
import { buildSupervisorCard } from "../src/fleet/cards.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

function encodeVarint(n) {
  const bytes = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    bytes.push(b);
  } while (v > 0);
  return Buffer.from(bytes);
}

function encodeFieldBytes(fieldNum, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeFieldVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

test("coding.js promotes liveApproval kind=question into structured pendingCard instead of Allow/Deny permission", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-qa-src-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const codingStore = new CodingStore({ dataDir: dir });
  t.after(() => codingStore.close());
  const approvalStore = new CodingApprovalStore({ dir: path.join(codingStore.dir, "approvals") });
  const proj = codingStore.upsertProject({ name: "openAGI", repoSlug: "Spshulem/openAGI" });
  const wks = codingStore.upsertWorkspace({ projectId: proj.projectId, hostNodeId: "local", cwd: repoDir });
  const chat = codingStore.createChat({
    projectId: proj.projectId,
    workspaceId: wks.workspaceId,
    hostNodeId: "local",
    title: "BoB Workbench",
    executionState: "direct_owned",
    executionBinding: { kind: "direct_runner", mode: "accept-edits", modeId: "accept-edits", runner: "direct", provider: "codex", model: "gpt-6.3-astra", hostNodeId: "local", externalRef: "placeholder" },
    provider: "codex",
    model: "gpt-6.3-astra"
  });
  approvalStore.raise({
    approvalId: "apr_q1",
    chatId: chat.chatId,
    sourceKind: "direct:codex",
    kind: "question",
    title: "How should we sequence?",
    options: ["(Recommended) Build Pillar 1 + 2 first", "Build all 3 pillars now"],
    questions: [
      {
        id: "seq",
        header: "Sequencing",
        question: "How would you like to sequence the integration?",
        options: [
          { label: "(Recommended) Build Pillar 1 + 2 first" },
          { label: "Build all 3 pillars now" }
        ],
        multiSelect: false
      }
    ],
    onResolve: async () => {}
  });
  const threads = listCodingFleetThreads(codingStore, { activeTurnChatIds: new Set([chat.chatId]), approvalStore });
  assert.equal(threads.length, 1);
  const thread = threads[0];
  assert.equal(thread.agentStatus, "waiting");
  assert.equal(thread.meta.blockedOnOwner, true);
  assert.equal(thread.meta.pendingPermission, undefined);
  assert.equal(thread.meta.pendingCard.app, "coding");
  assert.equal(thread.meta.pendingCard.items.length, 1);
  assert.equal(thread.meta.pendingCard.items[0].itemId, "apr_q1:seq");
  assert.deepEqual(thread.meta.pendingCard.items[0].options, [
    "(Recommended) Build Pillar 1 + 2 first",
    "Build all 3 pillars now"
  ]);
});

test("supervisor _deliverCodingThread forwards structured answerPayload to approvalStore.resolve", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-coding-qa-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const calls = [];
  const runtime = {
    codingApprovalStore: {
      resolve: async (id, payload) => {
        calls.push({ id, payload });
        return { ok: true };
      }
    }
  };
  const sup = new FleetSupervisor({ dataDir, runtime, config: { paseo: { enabled: false } } });
  const res = await sup._deliverCodingThread({
    thread: { key: "coding:chat_q1", id: "chat_q1" },
    text: "1. Build all 3 pillars now",
    expectedPermissionId: "apr_q1",
    answerPayload: { seq: "Build all 3 pillars now" }
  });
  assert.equal(res.status, "sent");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, "apr_q1");
  assert.deepEqual(calls[0].payload.answer, { seq: "Build all 3 pillars now" });
});

test("antigravity.js decodes type=132 status=9 ask_question protobuf step into pendingCard and clears when answered", () => {
  const questionsJson = JSON.stringify([
    {
      question: "Which commit should we promote?",
      options: ["(Recommended) Promote rc.0", "Wait for main"],
      is_multi_select: false
    },
    {
      question: "Cut a tag now?",
      options: ["Yes", "No"],
      is_multi_select: false
    }
  ]);
  const argMsg = Buffer.concat([
    encodeFieldBytes(1, "questions"),
    encodeFieldBytes(2, questionsJson)
  ]);
  const f140 = encodeFieldBytes(1, argMsg);
  const ts = encodeFieldVarint(1, 1797920000);
  const f5 = encodeFieldBytes(1, ts);
  const waitingPayload = Buffer.concat([
    encodeFieldVarint(1, 132),
    encodeFieldVarint(4, 9),
    encodeFieldBytes(5, f5),
    encodeFieldBytes(140, f140)
  ]);

  const decoded = decodeStep({ idx: 42, step_type: 132, status: 9, payload: waitingPayload });
  assert.ok(decoded.askQuestion);
  assert.equal(decoded.askQuestion.items.length, 2);
  assert.equal(decoded.askQuestion.items[0].itemId, "ag:42:0");
  assert.deepEqual(decoded.askQuestion.items[0].options, ["(Recommended) Promote rc.0", "Wait for main"]);

  const waitingSummary = summarizeSteps([{ idx: 42, step_type: 132, status: 9, payload: waitingPayload }]);
  assert.equal(waitingSummary.waiting, true);
  assert.ok(waitingSummary.pendingCard);
  assert.equal(waitingSummary.pendingCard.app, "antigravity");
  assert.equal(waitingSummary.pendingCard.count, 2);

  // Completed step (status=3) produces no pendingCard
  const donePayload = Buffer.concat([
    encodeFieldVarint(1, 132),
    encodeFieldVarint(4, 3),
    encodeFieldBytes(5, f5),
    encodeFieldBytes(140, f140)
  ]);
  const doneSummary = summarizeSteps([{ idx: 42, step_type: 132, status: 3, payload: donePayload }]);
  assert.equal(doneSummary.pendingCard, null);
});

test("claude.js extracts open AskUserQuestion tool_use into pendingCard and clears on tool_result", async (t) => {
  const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-claude-qa-"));
  t.after(() => fs.rmSync(claudeHome, { recursive: true, force: true }));
  const projDir = path.join(claudeHome, "projects", "-tmp-demo");
  fs.mkdirSync(projDir, { recursive: true });
  const sessFile = path.join(projDir, "11111111-2222-3333-4444-555555555555.jsonl");
  const nowIso = new Date().toISOString();
  const baseRows = [
    { type: "user", cwd: "/tmp/demo", timestamp: nowIso, message: { content: "Help me set up the release workflow please" } },
    {
      type: "assistant",
      cwd: "/tmp/demo",
      timestamp: nowIso,
      message: {
        stop_reason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "toolu_ask_1",
            name: "AskUserQuestion",
            input: {
              questions: [
                {
                  id: "q_env",
                  header: "Environment",
                  question: "Deploy to staging first?",
                  options: [{ label: "(Recommended) Yes, staging" }, { label: "No, prod" }]
                }
              ]
            }
          }
        ]
      }
    }
  ];
  fs.writeFileSync(sessFile, baseRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const cfg = { lookbackHours: 24, limits: { maxThreads: 20, runningWindowMs: 60_000, titleMax: 120, excerptMax: 300, reviewTailMax: 600, fullTextMax: 1200 }, paths: { claudeHome } };

  const openThreads = await listClaudeThreads(cfg, { peers: new Map() });
  assert.equal(openThreads.length, 1);
  assert.equal(openThreads[0].agentStatus, "waiting");
  assert.equal(openThreads[0].meta.pendingCard.app, "claude");
  assert.equal(openThreads[0].meta.pendingCard.items[0].question, "Deploy to staging first?");

  // Append tool_result answering toolu_ask_1 -> pendingCard clears
  const answeredRow = {
    type: "user",
    cwd: "/tmp/demo",
    timestamp: new Date(Date.now() + 1000).toISOString(),
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_ask_1", content: "Yes, staging" }] }
  };
  fs.appendFileSync(sessFile, JSON.stringify(answeredRow) + "\n");
  const afterThreads = await listClaudeThreads(cfg, { peers: new Map() });
  assert.equal(afterThreads[0].meta.pendingCard, undefined);
});

test("cards.js populates questionItems directly from structured agent-card meta.items with (Recommended) detection", () => {
  const oneItem = {
    id: "fq_card_1",
    kind: "agent-card",
    status: "open",
    title: "BoB: choose rollout",
    body: "Pick how to proceed.",
    options: ["(Recommended) Staging first", "Prod now"],
    threadKey: "paseo:srv_1.abc",
    meta: {
      app: "paseo",
      cardId: "perm_1",
      items: [
        {
          itemId: "perm_1:0",
          header: "Rollout",
          question: "Which rollout order?",
          options: ["(Recommended) Staging first", "Prod now"],
          freeText: true
        }
      ]
    }
  };
  const card1 = buildSupervisorCard(oneItem);
  assert.equal(card1.questionItems.length, 1);
  assert.equal(card1.questionItems[0].recommendedChoice, "(Recommended) Staging first");
  // Single-question agent-card keeps single-click action buttons (NOT review_items)
  assert.notEqual(card1.primaryAction?.op, "review_items");

  const twoItem = {
    ...oneItem,
    id: "fq_card_2",
    answerIn: "here",
    meta: {
      app: "paseo",
      cardId: "perm_2",
      items: [
        {
          itemId: "perm_2:0",
          header: "Sequence",
          question: "How to sequence?",
          options: ["(Recommended) Pillar 1+2", "All 3"]
        },
        {
          itemId: "perm_2:1",
          header: "Confirmations",
          question: "Auto-route alerts?",
          options: ["Auto-route", "Ask each time"]
        }
      ]
    }
  };
  const card2 = buildSupervisorCard(twoItem);
  assert.equal(card2.questionItems.length, 2);
  assert.equal(card2.primaryAction?.op, "review_items");
  assert.equal(card2.questionItems[0].recommendedChoice, "(Recommended) Pillar 1+2");
});
