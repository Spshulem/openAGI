// Small synthetic session records for the stalled-session evidence tests:
// a Codex rollout file, a Claude project file, and a Paseo home with a
// timeline and an agent record per agent. Everything is written under a
// temporary folder the test removes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { closeStallReader, createStallReader } from "../../src/fleet/stall-evidence.js";

export const NOW = Date.parse("2026-12-17T05:40:00.000Z");
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const MIB = 1024 * 1024;
export const iso = (ms) => new Date(ms).toISOString();
export const ago = (ms) => iso(NOW - ms);

export function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stall-evidence-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A message as { from: "user" | "agent" | "error", at, text }. `extra` holds
// what a record says beside the words: `id`, the client message id on a
// Paseo row; `row`, the fields Claude writes on a user row.
export const user = (at, text, extra = {}) => ({ from: "user", at, text, ...extra });
export const agent = (at, text) => ({ from: "agent", at, text });
export const failed = (at, text) => ({ from: "error", at, text });

// The id the Paseo app's message box gives a message typed at `ms`.
export const boxId = (ms) => `msg_${ms}_k3j9x2a`;
// The id OpenAGI gives a message it sends through Paseo's programming interface.
export const API_ID = "7b0c2f6e-58a1-4c1d-9e3f-2a4b6c8d0e1f";

export const codexLine = (message) => JSON.stringify({
  timestamp: message.at,
  type: "event_msg",
  payload: message.from === "user" ? { type: "user_message", message: message.text } : { type: "agent_message", message: message.text }
});
// The first line of a Codex session file. Without `extra` it is a session a
// person opened in the Codex terminal app.
export const codexMeta = (extra = {}) => JSON.stringify({
  timestamp: ago(30 * DAY),
  type: "session_meta",
  payload: { id: "s", cwd: "/work/app", originator: "codex-tui", source: "cli", ...extra }
});
// A tool result: megabytes of these sit between messages in a real rollout.
export const codexToolOutput = (bytes) => JSON.stringify({ timestamp: ago(DAY), type: "response_item", payload: { type: "function_call_output", call_id: "c", output: "x".repeat(bytes) } });

export function writeCodex(dir, name, messages, meta = {}) {
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, [codexMeta(meta), ...messages.map(codexLine)].join("\n") + "\n");
  return file;
}

// A Codex session file where the product looks one up by its session id.
export function writeCodexSession(home, sessionId, messages, meta = {}) {
  const dir = path.join(home, ".codex", "sessions", "2026", "12", "01");
  fs.mkdirSync(dir, { recursive: true });
  return writeCodex(dir, `rollout-2026-12-01T00-00-00-${sessionId}`, messages, { id: sessionId, ...meta });
}

export const claudeLine = (message) => JSON.stringify(message.from === "user"
  ? { type: "user", message: { role: "user", content: message.text }, timestamp: message.at, cwd: "/work/app", ...(message.row ?? {}) }
  : {
    type: "assistant",
    message: { role: "assistant", model: message.from === "error" ? "<synthetic>" : "claude-test", content: [{ type: "text", text: message.text }] },
    timestamp: message.at,
    // Claude Code flags the row it writes in place of a failed request.
    ...(message.from === "error" ? { isApiErrorMessage: true } : {})
  });

export function writeClaude(dir, name, messages) {
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, messages.map(claudeLine).join("\n") + "\n");
  return file;
}

// A Claude project file where the product looks one up by its session id,
// for a session whose working folder is /work/app.
export function writeClaudeSession(home, sessionId, messages) {
  const dir = path.join(home, ".claude", "projects", "-work-app");
  fs.mkdirSync(dir, { recursive: true });
  return writeClaude(dir, sessionId, messages);
}

// A Paseo home: its database with one timeline per agent, and one agent
// record per agent. `agents` is [{ id, messages, record }]. `clientIds`
// false builds the table an older Paseo has, without the client message id.
export function writePaseoHome(dir, agents, { clientIds = true } = {}) {
  const paseoHome = path.join(dir, ".paseo");
  fs.mkdirSync(path.join(paseoHome, "agents", "project"), { recursive: true });
  const db = new DatabaseSync(path.join(paseoHome, "paseo.db"));
  db.exec(`
    CREATE TABLE timeline_scopes (id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, subagent_id TEXT, next_seq INTEGER NOT NULL);
    CREATE TABLE timeline_rows (scope_id INTEGER NOT NULL, seq_start INTEGER NOT NULL, item_type TEXT NOT NULL, retired_by INTEGER, row TEXT NOT NULL${clientIds ? ", client_message_id TEXT" : ""});
    CREATE TABLE timeline_text (scope_id INTEGER NOT NULL, seq_start INTEGER NOT NULL, seq INTEGER NOT NULL, text_json TEXT NOT NULL);
  `);
  const scope = db.prepare("INSERT INTO timeline_scopes (id, agent_id, subagent_id, next_seq) VALUES (?, ?, NULL, ?)");
  const row = db.prepare(`INSERT INTO timeline_rows (scope_id, seq_start, item_type, retired_by, row${clientIds ? ", client_message_id" : ""}) VALUES (?, ?, ?, NULL, ?${clientIds ? ", ?" : ""})`);
  agents.forEach((entry, index) => {
    const scopeId = index + 1;
    scope.run(scopeId, entry.id, entry.messages.length + 1);
    entry.messages.forEach((message, seq) => {
      const type = message.from === "user" ? "user_message" : "assistant_message";
      const body = JSON.stringify({ item: { type, text: message.text }, timestamp: message.at });
      if (clientIds) row.run(scopeId, seq + 1, type, body, message.id ?? null);
      else row.run(scopeId, seq + 1, type, body);
    });
    fs.writeFileSync(path.join(paseoHome, "agents", "project", `${entry.id}.json`), JSON.stringify({ provider: "claude", cwd: "/work/app", lastStatus: "idle", labels: {}, ...(entry.record ?? {}) }));
  });
  db.close();
  return paseoHome;
}

// Adds messages to the end of one agent's timeline, as Paseo does while a
// chat goes on. `scopeId` is the agent's place in the list writePaseoHome got.
export function appendToTimeline(paseoHome, scopeId, messages) {
  const db = new DatabaseSync(path.join(paseoHome, "paseo.db"));
  const next = Number(db.prepare("SELECT next_seq FROM timeline_scopes WHERE id = ?").get(scopeId).next_seq);
  const row = db.prepare("INSERT INTO timeline_rows (scope_id, seq_start, item_type, retired_by, row, client_message_id) VALUES (?, ?, ?, NULL, ?, ?)");
  messages.forEach((message, index) => {
    const type = message.from === "user" ? "user_message" : "assistant_message";
    row.run(scopeId, next + index, type, JSON.stringify({ item: { type, text: message.text }, timestamp: message.at }), message.id ?? null);
  });
  db.prepare("UPDATE timeline_scopes SET next_seq = ? WHERE id = ?").run(next + messages.length, scopeId);
  db.close();
}

export const paseoKey = (agentId) => `paseo:srv_test.${agentId}`;

// The reader a scan uses, over a temporary home. Closed when the test ends.
export function readerFor(t, dir, options = {}) {
  const reader = createStallReader({ home: dir, paseoHome: path.join(dir, ".paseo"), ...options });
  t.after(() => closeStallReader(reader));
  return reader;
}
