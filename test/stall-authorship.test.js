// Who a user-side message in a session is from, as far as a record proves:
// typed here by the owner, the owner's words routed in by OpenAGI, or not
// proven, with the facts attached. A text's marks can take the owner's label
// away or name the path that delivered it; only a record grants it.
import assert from "node:assert/strict";
import test from "node:test";
import { shortHash } from "../src/fleet/contracts.js";
import {
  AUTHOR,
  SENDER,
  codexOpenedBy,
  couldCarryAWish,
  foldActionLog,
  isOwnersWish,
  labelUserMessage,
  mayBeTheOwners,
  readUserMarks,
  sendHashes
} from "../src/fleet/stall-authorship.js";

const AT = "2026-12-16T10:00:00.000Z";
const LOG_STARTS = "2026-12-15T01:29:37.000Z";
const minutes = (n) => new Date(Date.parse(AT) + n * 60_000).toISOString();

// A message as the transcript reader hands it over: its marks, the hashes a
// logged send could carry, and what its record says beside the words.
function message(raw, extra = {}) {
  const { text, ...marks } = readUserMarks(raw, extra.row ?? null);
  return { side: "user", at: AT, clock: "transcript", text, marks, hashes: sendHashes(raw), source: "paseo-timeline", wish: couldCarryAWish(marks), ...extra };
}
const label = (raw, extra = {}, evidence = {}) => labelUserMessage(message(raw, extra), { logStartsAt: LOG_STARTS, actions: [], ...evidence });

test("the marks in a text say which path delivered it and never who wrote it", () => {
  assert.deepEqual(readUserMarks("fix the login page"), { opening: "plain", text: "fix the login page" });
  // The owner types brackets and pastes markup too.
  assert.equal(readUserMarks("[Image #1] what is wrong in this screenshot?").opening, "plain");
  assert.equal(readUserMarks("<table><tr><td>Q3</td></tr></table> what do these numbers say?").opening, "plain");
  // What an app puts in front of the words is taken off.
  assert.deepEqual(readUserMarks("<environment_context>\n<cwd>/work/app</cwd>\n</environment_context>\n\nfix the login page"), { opening: "plain", text: "fix the login page" });
  assert.equal(readUserMarks("   "), null);

  for (const text of [
    "[OpenAGI supervisor] Supervisor keep-alive check: unfinished in-scope work remains in this session.",
    "[OpenAGI supervisor] [OpenAGI Supervisor] Before your question goes to the owner, it needs context.",
    "[OpenAGI Auto-Recovery: prior Codex thread 01a2 could not be resumed after a rollout error]\nContinue the export work.",
    "[OpenAGI owner-requested Codex recovery] Sales call debrief: draft the follow-up.",
    "Supervisor keep-alive check: unfinished in-scope work remains."
  ]) {
    const marks = readUserMarks(text);
    assert.equal(marks.opening, "openagi", text);
    assert.equal(couldCarryAWish(marks), false, text);
  }
  assert.equal(readUserMarks("[OpenAGI Auto-Recovery: prior Codex thread 01a2 could not be resumed]\nContinue.").prefix, "[OpenAGI Auto-Recovery]");
  // Only a recovery the Supervisor started on its own is marked as one.
  assert.equal(readUserMarks("[OpenAGI Auto-Recovery: prior Codex thread 01a2 could not be resumed]\nContinue.").recovery, true);
  assert.equal(readUserMarks("[OpenAGI owner-requested Codex recovery] Draft the follow-up.").recovery, undefined);

  // A charter header is context the owner-message path adds; the message is
  // what follows it, and it could be the owner's.
  const chartered = readUserMarks("[OpenAGI supervisor] [Project Charter: Billing]\nGoal: Move the export to the new warehouse.\n\nwhy are you stopped?");
  assert.deepEqual(chartered, { opening: "openagi", text: "why are you stopped?", prefix: "[OpenAGI supervisor]", charter: true });
  assert.equal(couldCarryAWish(chartered), true);
  assert.equal(readUserMarks("[Project Charter: Billing]\nGoal: Move the export.\n\nVerify last night's row counts.").prefix, "[Project Charter]");

  assert.deepEqual(readUserMarks("[OpenAGI supervisor] Owner answer: use the staging bucket. Continue with that.").relay, { kind: "owner-answer", answer: "use the staging bucket" });
  assert.deepEqual(readUserMarks("Owner says: ship it tonight").relay, { kind: "owner-reply" });
  assert.deepEqual(readUserMarks("[OpenAGI supervisor] Supervisor automatic reply: continue in scope.").relay, { kind: "automatic-reply" });
  assert.equal(couldCarryAWish(readUserMarks("Owner says: ship it tonight")), true);
  assert.equal(couldCarryAWish(readUserMarks("[OpenAGI supervisor] Supervisor automatic reply: continue in scope.")), false);

  for (const text of [
    "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>",
    "<paseo-system version=\"1\" kind=\"agent-message\" source-agent-id=\"a1\">hello</paseo-system>",
    "<system-reminder>Remember the plan file.</system-reminder>",
    "[Request interrupted by user]",
    "[SYSTEM NOTIFICATION - NOT USER INPUT] A background task finished.",
    "[Context before automatic provider failover from claude/claude-test to codex/gpt-test]\nUSER: fix the login page"
  ]) assert.equal(readUserMarks(text).opening, "insert", text);
  // Claude records where a row came from, whatever its words are.
  assert.equal(readUserMarks("Caveat: the messages below were generated while running local commands.", { isMeta: true }).opening, "insert");
  assert.equal(readUserMarks("The background build finished.", { origin: "task-notification" }).opening, "insert");
  assert.equal(readUserMarks("Agent 7 finished its review.", { turnOrigin: "peer" }).opening, "insert");
  // A first line that names another session is a fact for the reader, not a verdict.
  assert.equal(readUserMarks("Nudge from the release-audit session: please post your status.").namesAnotherSession, true);
  assert.equal(readUserMarks("Please post your status.").namesAnotherSession, undefined);
});

test("a plain message is typed here by the owner only when its own record proves it", () => {
  const box = label("finish the export tonight", { paseo: "message-box" });
  assert.equal(box.author, AUTHOR.TYPED);
  assert.match(box.basis, /the id that only the Paseo app's message box writes/);
  assert.equal(isOwnersWish(box), true);

  // The same words through Paseo's programming interface were sent by a program.
  const api = label("finish the export tonight", { paseo: "api" });
  assert.deepEqual([api.author, api.sender], [AUTHOR.UNPROVEN, SENDER.UNKNOWN]);
  assert.match(api.why, /through Paseo's programming interface, not the message box, so a program sent it/);
  assert.deepEqual([isOwnersWish(api), mayBeTheOwners(api)], [false, true]);

  // A row Paseo rebuilt from the provider's history proves nothing either way.
  const rebuilt = label("finish the export tonight", { paseo: "none" });
  assert.equal(rebuilt.author, AUTHOR.UNPROVEN);
  assert.match(rebuilt.why, /can be neither confirmed nor ruled out/);
  assert.equal(label("Resume working.", { paseo: "auto-resume" }).sender, SENDER.INSERT);

  // Claude's own row can say a person typed it.
  const human = label("finish the export tonight", { source: "claude-project", row: { origin: "human" } });
  assert.equal(human.author, AUTHOR.TYPED);
  assert.match(human.basis, /Claude's own row records a person/);
  assert.equal(label("finish the export tonight", { source: "claude-project", row: { entrypoint: "cli" } }).author, AUTHOR.TYPED);
  assert.equal(label("finish the export tonight", { source: "claude-project", row: { entrypoint: "sdk-cli" } }).author, AUTHOR.UNPROVEN);

  // Nothing at all on record: not proven, and said so.
  const bare = label("finish the export tonight", { source: "claude-project" });
  assert.deepEqual([bare.author, bare.sender, bare.why], [AUTHOR.UNPROVEN, SENDER.UNKNOWN, "Nothing in the session's records says who sent it."]);
});

test("who opened a Codex session decides whether a plain message in it can be called typed", () => {
  const desktop = codexOpenedBy({ originator: "Codex Desktop", source: "vscode" });
  assert.deepEqual([desktop.by, desktop.person], ["the Codex desktop app", true]);
  assert.equal(codexOpenedBy({ originator: "codex-tui", source: "cli" }).person, true);
  assert.deepEqual(codexOpenedBy({ originator: "openagi-direct", source: "exec" }), { by: "OpenAGI's own runner", person: false, openagi: true });
  assert.equal(codexOpenedBy({ originator: "codex_exec", source: "exec" }).person, false);
  assert.match(codexOpenedBy({ originator: "codex_cli_rs", source: "vscode" }).by, /Codex's app server/);
  assert.deepEqual(codexOpenedBy({ originator: "codex_cli_rs", source: { subagent: { thread_spawn: {} } } }), { by: "another agent, as its sub-agent", person: false, subagent: true });
  assert.equal(codexOpenedBy({ originator: "codex_cli_rs", thread_source: "automation" }).by, "a Codex automation");

  const inCodex = (session) => label("finish the export tonight", { source: "codex-rollout" }, { session });
  const typed = inCodex({ openedBy: desktop, managedByPaseo: false, startedBySupervisor: false });
  assert.equal(typed.author, AUTHOR.TYPED);
  // Codex keeps no sender per message, and the basis says what that leaves open.
  assert.match(typed.basis, /opened in the Codex desktop app and no other program is attached .* Codex keeps no sender for each message/);
  // The same session run by Paseo, or opened by the Supervisor, has other ways in.
  assert.equal(inCodex({ openedBy: desktop, managedByPaseo: true }).author, AUTHOR.UNPROVEN);
  assert.equal(inCodex({ openedBy: desktop, startedBySupervisor: true }).author, AUTHOR.UNPROVEN);

  const byRunner = inCodex({ openedBy: codexOpenedBy({ originator: "openagi-direct" }) });
  assert.deepEqual([byRunner.author, byRunner.sender], [AUTHOR.UNPROVEN, SENDER.UNKNOWN]);
  assert.match(byRunner.why, /The session was opened by OpenAGI's own runner\./);
});

test("the facts that make a plain message unproven are each given as a reason", () => {
  const found = label("Resume working.", { paseo: "none", row: { queued: true } }, {
    sameWordsElsewhere: 7,
    session: { startedBySupervisor: true, scheduleId: "sched_1", openedBy: codexOpenedBy({ originator: "codex_exec" }) }
  });
  assert.equal(found.author, AUTHOR.UNPROVEN);
  for (const reason of [
    /The same words arrived in 7 other sessions within 90 seconds/,
    /It was queued while the agent was busy/,
    /The Supervisor opened this session\./,
    /The agent record carries a schedule label/,
    /opened by a program that ran Codex with nobody at it/
  ]) assert.match(found.why, reason);
  assert.equal(found.facts.sameWordsInOtherSessionsWithin90Seconds, 7);
  assert.equal(found.facts.queuedWhileTheAgentWasBusy, true);

  const fromAgent = label("Coordination from agent 7 in the release session: hold the merge.", { paseo: "none" });
  assert.match(fromAgent.why, /Its first line names another session or agent/);
  assert.equal(fromAgent.facts.firstLineNamesAnotherSessionOrAgent, true);
  // An insert is never a message from a person.
  assert.equal(label("<task-notification>done</task-notification>").sender, SENDER.INSERT);
});

test("an owner relay is the owner's words unless the action log shows the answer was automatic", () => {
  const relay = "[OpenAGI supervisor] Owner answer: continue. Continue with that.";
  const plain = label(relay);
  assert.equal(plain.author, AUTHOR.ROUTED);
  assert.equal(plain.basis, "Relayed by the Supervisor as the owner's answer; the action log shows no automatic answer for this session at that time.");
  assert.equal(plain.facts.actionLogCoversIt, true);

  // Older than the action log: still the owner's words as delivered, and
  // the basis says that nothing can confirm it.
  const old = labelUserMessage({ ...message(relay), at: "2026-12-10T10:00:00.000Z" }, { logStartsAt: LOG_STARTS, actions: [] });
  assert.equal(old.author, AUTHOR.ROUTED);
  assert.match(old.basis, /the action log starts 2026-12-15T01:29:37\.000Z, after this message, so whether it was automatic is not recorded/);
  assert.equal(old.facts.actionLogCoversIt, false);

  // An automatic answer logged for the session minutes before: automatic.
  const automatic = label(relay, {}, { actions: [{ id: "a1", kind: "nudge", playbook: "auto-slice:continue", status: "sent", at: minutes(-5) }] });
  assert.deepEqual([automatic.author, automatic.sender], [AUTHOR.UNPROVEN, SENDER.AUTOMATIC]);
  assert.match(automatic.why, /an automatic answer for this session at .* \(auto-slice:continue\); the owner did not give it/);
  assert.equal(mayBeTheOwners(automatic), false);
  // One from hours earlier does not touch this relay.
  assert.equal(label(relay, {}, { actions: [{ id: "a1", playbook: "auto-slice:continue", status: "sent", at: minutes(-300) }] }).author, AUTHOR.ROUTED);

  // The send itself is in the log, matched by the hash of the delivered text.
  const sent = (fields) => [{ id: "s1", playbook: "owner-answer", status: "sent", at: minutes(0), messageHash: shortHash(relay), ...fields }];
  const byOwner = label(relay, {}, { actions: sent({ answeredBy: "owner" }) });
  assert.deepEqual([byOwner.author, byOwner.basis], [AUTHOR.ROUTED, "The action log records the owner as the one who gave it."]);
  assert.equal(byOwner.facts.openagiSend.givenBy, "owner");
  const byRule = label(relay, {}, { actions: sent({ answeredBy: "standing rule" }) });
  assert.deepEqual([byRule.author, byRule.sender], [AUTHOR.UNPROVEN, SENDER.AUTOMATIC]);

  const reply = label("[OpenAGI supervisor] Owner says: Approved, finish the rest.");
  assert.equal(reply.author, AUTHOR.ROUTED);
  assert.match(reply.basis, /^Passed on by the Supervisor as the owner's own reply/);
  // The message that says of itself that it is automatic stays automatic.
  assert.equal(label("[OpenAGI supervisor] Supervisor automatic reply: continue in scope.").sender, SENDER.AUTOMATIC);
});

test("words behind a project charter header are the owner's only where the action log records the owner as the sender", () => {
  const chartered = "[OpenAGI supervisor] [Project Charter: Billing]\nGoal: Move the export.\n\nwhy are you stopped?";
  // No record of the send on this machine: the path is known, the writer is not.
  const unknown = label(chartered);
  assert.deepEqual([unknown.author, unknown.sender], [AUTHOR.UNPROVEN, SENDER.OWNER_PATH]);
  assert.match(unknown.why, /behind a project charter header, which only OpenAGI's owner-message path adds/);
  assert.match(unknown.why, /holds no send that matches it; another OpenAGI node may have sent it/);
  assert.equal(mayBeTheOwners(unknown), true);

  const sent = (fields) => [{ id: "s1", playbook: "owner-message", status: "sent", at: minutes(1), messageHash: shortHash(chartered), ...fields }];
  // The Supervisor's forward tool passes the owner's text on word for word.
  const forwarded = label(chartered, {}, { actions: sent({ answeredBy: "owner", answeredVia: "fleet_send_message (verbatim)" }) });
  assert.equal(forwarded.author, AUTHOR.ROUTED);
  assert.match(forwarded.basis, /the owner's own text, forwarded word for word by the Supervisor's forward tool/);
  assert.equal(label(chartered, {}, { actions: sent({ answeredBy: "owner" }) }).basis, "The action log records the owner as the sender.");
  // The log names another writer: the Supervisor's own brief.
  const brief = label(chartered, {}, { actions: sent({ answeredBy: "supervisor chat turn" }) });
  assert.deepEqual([brief.author, brief.sender], [AUTHOR.UNPROVEN, SENDER.SUPERVISOR]);
  assert.equal(mayBeTheOwners(brief), false);
  // A send whose time is far from the message is another message with the same words.
  assert.equal(label(chartered, {}, { actions: [{ id: "s1", playbook: "owner-message", status: "sent", at: minutes(600), messageHash: shortHash(chartered), answeredBy: "owner" }] }).sender, SENDER.OWNER_PATH);

  // The Supervisor's own label without a relay or a charter is the Supervisor's.
  const nudge = label("[OpenAGI supervisor] Ready to merge? If not, get it ready.");
  assert.deepEqual([nudge.author, nudge.sender], [AUTHOR.UNPROVEN, SENDER.SUPERVISOR]);
  // A plain text the log shows OpenAGI sent is not the owner's typing either.
  const logged = "Please post a status update.";
  assert.equal(label(logged, { paseo: "api" }, { actions: [{ id: "s2", playbook: "idle-report", status: "sent", at: minutes(0), messageHash: shortHash(logged) }] }).sender, SENDER.SUPERVISOR);
});

test("the action log is folded into one row per action, an update changing the record before it", () => {
  const actions = foldActionLog([
    JSON.stringify({ op: "record", id: "a1", kind: "nudge", playbook: "auto-slice:continue", threadKey: "codex:s1", status: "blocked", at: AT }),
    JSON.stringify({ op: "update", id: "a1", status: "sent", messageHash: "abc" }),
    JSON.stringify({ op: "record", id: "a2", playbook: "owner-answer", threadKey: "codex:s1", status: "sent", at: AT }),
    "not json",
    ""
  ].join("\n"));
  assert.deepEqual(actions.map((action) => [action.id, action.status]), [["a1", "sent"], ["a2", "sent"]]);
  assert.equal(actions[0].messageHash, "abc");
  assert.equal(actions[0].playbook, "auto-slice:continue");
});
