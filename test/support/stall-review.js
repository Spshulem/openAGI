// A FleetSupervisor over a temporary home that holds sessions which have
// stopped moving, and a stand-in for the stalled-session review's turn, so a
// test drives the real candidate selection, submission check and store
// without a model. Nothing here reaches a real data directory.
import fs from "node:fs";
import path from "node:path";
import { resolveFleetConfig } from "../../src/fleet/contracts.js";
import { FleetSupervisor } from "../../src/fleet/supervisor.js";
import { stallHandle } from "../../src/fleet/stall-evidence.js";
import { API_ID, DAY, NOW, agent, ago, boxId, iso, paseoKey, tmp, user, writePaseoHome } from "./stall-fixtures.js";

export const SUPERVISOR_CHAT = "devices:supervisor:main";

// A message the owner typed into the Paseo app's message box at `ms`: the
// box id proves a person typed it.
export const typed = (ms, text) => user(iso(ms), text, { id: boxId(ms) });
// A message a program sent through Paseo's programming interface: nothing
// proves it is the owner's.
export const sentByProgram = (at, text) => user(at, text, { id: API_ID });

// One Paseo chat that has stopped moving: asked `daysAgo` days ago, and the
// agent's last real message came an hour later. `proven` false: the request
// was sent by a program, so the session belongs to the second group.
export function stalled(id, { daysAgo = 3, proven = true, ask = "Fix the signup form.", reply = "Blocked on: the owner's choice of copy.", row = {}, record = {} } = {}) {
  const asked = NOW - daysAgo * DAY;
  return {
    agent: { id, messages: [proven ? typed(asked, ask) : sentByProgram(iso(asked), ask), agent(iso(asked + 3_600_000), reply)], record },
    row: { key: paseoKey(id), kind: "paseo", title: id, state: "idle-no-pr", reason: "no PR", lastAgentText: reply, ...row }
  };
}

// A row a careful review could submit for any session: it settles nothing
// and says what is missing.
export function cannotTellRow(handle) {
  return {
    key: handle,
    verdict: "cannot_tell",
    title: "Signup form fix",
    asked: "A message typed in this chat asked for the signup form to be fixed.",
    stands: "The agent last reported, more than a day ago, that it was blocked on a choice of copy.",
    whyNotMoving: "The agent stopped to wait for an answer and none is in the evidence.",
    reason: "The agent's last real message says it is blocked, and no later message answers it.",
    missing: "Whether the choice of copy was answered somewhere else."
  };
}

// `rows`: per handle (or a function of the candidate), an object merged over
// the cannot-tell row to submit instead, or null to submit no row for it.
// `calls` collects what each turn was handed, `results` what each submit
// returned.
export function scriptedStallTurn({ rows = null, calls = [], results = [] } = {}) {
  return async (turn) => {
    calls.push(turn);
    const submitted = turn.candidates.map((candidate) => {
      const override = typeof rows === "function" ? rows(candidate) : rows?.[candidate.handle];
      if (override === null) return null;
      return { ...cannotTellRow(candidate.handle), ...(override ?? {}) };
    }).filter(Boolean);
    const result = turn.submit(submitted);
    results.push(result);
    return result;
  };
}

// The Supervisor's chat, kept in memory, so a test can count what was posted.
function chatRuntime() {
  const session = { id: SUPERVISOR_CHAT, messages: [] };
  const store = {
    getSession(id) { return id === SUPERVISOR_CHAT ? session : null; },
    appendMessage(id, message) {
      session.messages.push({ id: message.id, role: message.role, content: message.content ?? message.text, metadata: message.metadata ?? {} });
      return session;
    }
  };
  return { session, runtime: { events: { emit() {} }, agentHost: { store } } };
}

// A supervisor whose stored snapshot lists `sessions` (from `stalled`), over
// a temporary home with their Paseo timelines. `rows` scripts the review
// turn. Returns the supervisor, what each turn was handed, and counters for
// everything a review must never do. A second supervisor over the same data
// (a restart) passes the first one's `dir` and `paseoHome` and no sessions.
export function stalledFleet(t, sessions, { rows = null, deps = {}, config = {}, clock = { now: NOW }, dir = tmp(t), paseoHome = writePaseoHome(dir, sessions.map((session) => session.agent)), extraRows = [] } = {}) {
  const chat = chatRuntime();
  const calls = [];
  const results = [];
  const delivered = [];
  const fetched = [];
  // This computer's own Paseo server is the one the fixtures' keys name.
  fs.writeFileSync(path.join(paseoHome, "server-id"), "srv_test\n");
  const sup = new FleetSupervisor({
    dataDir: dir, runtime: chat.runtime,
    config: resolveFleetConfig({ ...process.env, PASEO_HOME: paseoHome }, { home: dir, enabled: true, mode: "auto", proactiveSupervisorChat: true, ...config }),
    executor: { deliver: async (send) => { delivered.push(send); return { status: "sent" }; } },
    deps: {
      now: () => clock.now,
      stallReader: { home: dir, paseoHome },
      stallReviewTurn: scriptedStallTurn({ rows, calls, results }),
      // What a paired computer would send its main.
      fetchImpl: async (...request) => { fetched.push(request); return { ok: true, status: 200, json: async () => ({ ok: true }) }; },
      ...deps
    }
  });
  t.after(() => sup.stop());
  const threads = [...sessions.map((session) => session.row), ...extraRows];
  if (threads.length) sup.store.recordSnapshot({ at: ago(60_000), threads });
  const handleOf = (id) => stallHandle(paseoKey(id));
  // Everything a review could have touched if it acted: the Supervisor's
  // action records, its cards, its chat, its notices and its sends.
  const sideEffects = () => ({
    actions: sup.store.actions(1_000).length,
    cards: sup.store.state.questions.length,
    chatPosts: chat.session.messages.length,
    chatNotices: Object.keys(sup.store.state.supervisorChatNotices ?? {}).length,
    pushes: sup.store.state.pushes.length,
    sends: delivered.length,
    requestsToAnotherComputer: fetched.length
  });
  const run = (job = null) => sup.runScheduledStallReview({ job });
  const reviewOf = (id) => sup.store.stallReviews()[paseoKey(id)] ?? null;
  const rowOf = (id) => sup.getState().snapshot.threads.find((row) => row.key === paseoKey(id));
  return { sup, dir, paseoHome, chat, calls, results, clock, handleOf, sideEffects, run, reviewOf, rowOf };
}
