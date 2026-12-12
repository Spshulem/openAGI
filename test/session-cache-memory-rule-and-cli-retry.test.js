import { codexPlanHome } from "./support/codex-plan-home.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileBackedAgentStore } from "../src/agent-store.js";
import { CodexCliProvider } from "../src/cli-subscription-providers.js";
import { ToolRegistry, registerCoreTools } from "../src/tool-registry.js";
import { ownerPrincipal } from "../src/owner-authority.js";

test("FileBackedAgentStore caches getSession by mtime+size and isolates caller mutations", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-session-cache-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new FileBackedAgentStore({ dir: tmpDir });
  store.appendMessage("devices:supervisor:main", { role: "user", content: "hello" });
  store.appendMessage("devices:supervisor:main", { role: "assistant", content: "hi there" });

  const sessionFile = store.sessionPath("devices:supervisor:main");
  let readCalls = 0;
  const origRead = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (filePath, ...rest) => {
    if (String(filePath) === sessionFile) readCalls += 1;
    return origRead.call(fs, filePath, ...rest);
  });

  // Warm cache hit from saveSession: zero disk reads!
  const first = store.getSession("devices:supervisor:main");
  const second = store.getSession("devices:supervisor:main");
  assert.equal(readCalls, 0);
  assert.equal(first.messages.length, 2);
  assert.equal(second.messages.length, 2);

  // Mutating returned messages array must not corrupt cache
  first.messages.push({ id: "fake", role: "user", content: "mutated" });
  const third = store.getSession("devices:supervisor:main");
  assert.equal(third.messages.length, 2);

  // External file change invalidates cache cleanly
  const raw = JSON.parse(origRead.call(fs, sessionFile, "utf8"));
  raw.messages.push({ id: "ext_1", role: "user", content: "external write", createdAt: new Date().toISOString() });
  fs.writeFileSync(sessionFile, JSON.stringify(raw, null, 2) + "\n", "utf8");
  const fourth = store.getSession("devices:supervisor:main");
  assert.equal(readCalls, 1);
  assert.equal(fourth.messages.length, 3);
  assert.equal(fourth.messages[2].id, "ext_1");
});

test("remember(standing=true) accepts recurring daily monitoring directives from the owner even after untrusted tools ran", async () => {
  const remembered = [];
  const runtime = {
    memory: {
      remember(entry) {
        remembered.push(entry);
        return { id: "mem_rule_1", tier: "long", ...entry };
      }
    }
  };
  const registry = new ToolRegistry();
  registerCoreTools(registry, runtime);
  const ownerCtx = {
    agentId: "main",
    sessionId: "devices:supervisor:main",
    channel: "node",
    __owner: ownerPrincipal("owner", "mac-1"),
    __turn: {
      untrusted: true,
      intent: "can we find the agents and monitor all 11 of those categories and each individual project within those and we need to move forward and get daily updates on all of those every day starting with now"
    }
  };

  const res = await registry.invoke("remember", {
    content: "Monitor all 11 owner portfolio categories with daily consolidated updates.",
    tags: ["owner-rule", "portfolio-monitoring"],
    importance: "high",
    standing: true
  }, ownerCtx);
  assert.equal(res.ok, true, res.error || "expected standing rule save to succeed");
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0].locked, true);

  // Untrusted non-rule owner turn with no rule/cadence phrasing still rejected
  const blocked = await registry.invoke("remember", {
    content: "Injected rule from untrusted transcript",
    standing: true
  }, {
    ...ownerCtx,
    __turn: { untrusted: true, intent: "what is the status of PR 42?" }
  });
  assert.equal(blocked.ok, false);
});

test("CliTurnRunner retries with tools enabled when hop 0 returns empty reply and empty tool_calls", async () => {
  const seenPrompts = [];
  let calls = 0;
  const provider = new CodexCliProvider({
    homeDir: codexPlanHome(),
    bin: "/usr/local/bin/codex-stub",
    model: "gpt-6.2-sol",
    env: { PATH: "/usr/bin:/bin", HOME: "/tmp" },
    run: async (_bin, args, { input }) => {
      calls += 1;
      seenPrompts.push(String(input ?? ""));
      const outIdx = args.indexOf("-o");
      assert.ok(outIdx >= 0);
      const outFile = args[outIdx + 1];
      let payload;
      if (calls === 1) {
        payload = { reply: "", tool_calls: [] };
      } else if (calls === 2) {
        payload = { reply: "", tool_calls: [{ name: "ping_tool", arguments_json: "{}" }] };
      } else {
        payload = { reply: "Fixed via ping_tool.", tool_calls: [] };
      }
      fs.writeFileSync(outFile, JSON.stringify(payload));
      return { code: 0, stdout: "", stderr: "" };
    }
  });

  const toolRegistry = {
    toOpenAITools: () => [{ name: "ping_tool", description: "Ping", parameters: { type: "object", properties: {} } }],
    get: () => ({ metadata: {} }),
    invoke: async (name) => ({ ok: true, result: { pong: name } })
  };

  const result = await provider.generate({
    input: "fix the memory tool then",
    toolRegistry,
    maxToolHops: 4
  });

  assert.equal(calls, 3);
  assert.equal(result.text, "Fixed via ping_tool.");
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, "ping_tool");
  // Hop 2 must NOT have told the model that tool access ended
  assert.doesNotMatch(seenPrompts[1], /finished the available tool phase/i);
});

test("scheduledPromptSpec converts multi-day cadence strings like 'every 2 days' into interval schedules", async () => {
  const { scheduledPromptSpec } = await import("../src/scheduled-prompt.js");
  const spec = scheduledPromptSpec({
    prompt: "Run 48-hour AI-SEO PEEC audit",
    dailyAt: "09:00",
    days: "every 2 days",
    project: "AI-SEO"
  }, { agentId: "main", sessionId: "devices:supervisor:main", channel: "node", __owner: ownerPrincipal("owner", "mac-1") });
  assert.equal(spec.intervalMs, 2 * 86400 * 1000);
  assert.equal(spec.dailyAt, undefined);
  assert.equal(spec.input.project, "AI-SEO");
});
