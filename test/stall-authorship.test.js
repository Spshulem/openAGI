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
  // What an app puts in front of the words is taken off, and the marks say
  // so: the text kept does not start where the record does.
  assert.deepEqual(readUserMarks("<environment_context>\n<cwd>/work/app</cwd>\n</environment_context>\n\nfix the login page"), { opening: "plain", text: "fix the login page", contextBlockDroppedFromItsStart: true });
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

  // Claude's own row can say a person typed it, where a person types: in
  // its terminal, or as a prompt it marks as typed.
  const human = label("finish the export tonight", { source: "claude-project", row: { origin: "human", entrypoint: "cli", promptSource: "typed" } });
  assert.equal(human.author, AUTHOR.TYPED);
  assert.match(human.basis, /Claude's own row records a person/);
  assert.equal(label("finish the export tonight", { source: "claude-project", row: { origin: "human", promptSource: "typed" } }).author, AUTHOR.TYPED);
  assert.equal(label("finish the export tonight", { source: "claude-project", row: { entrypoint: "cli" } }).author, AUTHOR.TYPED);
  assert.equal(label("finish the export tonight", { source: "claude-project", row: { entrypoint: "sdk-cli" } }).author, AUTHOR.UNPROVEN);

  // Nothing at all on record: not proven, and said so.
  const bare = label("finish the export tonight", { source: "claude-project" });
  assert.deepEqual([bare.author, bare.sender, bare.why], [AUTHOR.UNPROVEN, SENDER.UNKNOWN, "Nothing in the session's records says who sent it."]);
});

test("a Claude row that names a person as its origin proves nothing when it came in through the SDK, where a host program sends every prompt", () => {
  // The shape of the twelve real rows this was found on: a program's own
  // recovery prompt among them, each with origin "human".
  const row = { origin: "human", turnOrigin: "human", entrypoint: "sdk-ts", promptSource: "sdk" };
  const recovery = label("Your last turn stopped with Claude Code exit 143 after reporting that the checks were running. Continue from the saved state.", { source: "claude-project", row });
  assert.deepEqual([recovery.author, recovery.sender], [AUTHOR.UNPROVEN, SENDER.UNKNOWN]);
  assert.match(recovery.why, /Claude's row names a person as its origin, but the row came in through the SDK \(sdk-ts\), where a host program sends every prompt, its own included\./);
  assert.deepEqual([isOwnersWish(recovery), mayBeTheOwners(recovery)], [false, true]);
  // With no entry point recorded the origin alone is no proof either.
  assert.equal(label("finish the export tonight", { source: "claude-project", row: { origin: "human" } }).author, AUTHOR.UNPROVEN);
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
  const found = label("carry on with the export", { paseo: "none", row: { queued: true } }, {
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

  // An insert is never a message from a person.
  assert.equal(label("<task-notification>done</task-notification>").sender, SENDER.INSERT);
});

test("a message that is known not to be the owner's cannot stand for a wish: another agent's by its first line, and the prompt an app sends an agent it restarted", () => {
  const fromAgent = label("Coordination from agent 7 in the release session: hold the merge.", { paseo: "none" });
  assert.deepEqual([fromAgent.author, fromAgent.sender], [AUTHOR.UNPROVEN, SENDER.OTHER_AGENT]);
  assert.match(fromAgent.why, /Its first line names another session or agent/);
  assert.equal(fromAgent.facts.firstLineNamesAnotherSessionOrAgent, true);
  assert.equal(mayBeTheOwners(fromAgent), false);
  // A record that proves the typing decides over the wording.
  assert.equal(label("Coordination from agent 7 in the release session: hold the merge.", { paseo: "message-box" }).author, AUTHOR.TYPED);

  for (const prompt of ["Resume working.", "Continue where you left off."]) {
    const restart = label(prompt, { paseo: "none" });
    assert.deepEqual([restart.author, restart.sender], [AUTHOR.UNPROVEN, SENDER.INSERT], prompt);
    assert.match(restart.why, /the prompt an app sends an agent it has restarted/);
    assert.equal(mayBeTheOwners(restart), false, prompt);
  }
  // The same two words typed in the message box are the owner's.
  assert.equal(label("Resume working.", { paseo: "message-box" }).author, AUTHOR.TYPED);
  // A longer message that only begins that way is a message.
  assert.equal(label("Resume working. Start with the failing export test.", { paseo: "none" }).sender, SENDER.UNKNOWN);
});

test("Paseo's own tag after a message says who sent it: a schedule's prompt and another agent's message are not the owner's, and the tag alone never proves the message box", () => {
  const tag = (kind, id, extra = "") => `<paseo-message kind="${kind}" message-id="${id}"${extra} length="20"/>`;
  const scheduled = readUserMarks(`Post the nightly status.\n${tag("schedule", "0b0e7c1a-1111-4222-8333-444455556666")}`);
  assert.deepEqual([scheduled.opening, scheduled.text], ["insert", "Post the nightly status."]);
  assert.equal(readUserMarks(`The build agent finished.\n${tag("agent-notification", "n1")}`).opening, "insert");

  const fromAgent = label(`Please rebase onto main before you go on.\n${tag("agent-message", "m1", ' source-agent-title="Release audit"')}`, { source: "claude-project" });
  assert.deepEqual([fromAgent.author, fromAgent.sender], [AUTHOR.UNPROVEN, SENDER.OTHER_AGENT]);
  assert.match(fromAgent.why, /Paseo's own tag on this message, written where it handed the message to the agent, says another agent sent it/);
  assert.equal(mayBeTheOwners(fromAgent), false);

  // The tag is taken out of the words, and named as a fact.
  const typedCopy = message(`finish the export tonight\n${tag("user-message", "msg_1797415200000_ab12cd")}`, { source: "claude-project" });
  assert.equal(typedCopy.text, "finish the export tonight");
  assert.deepEqual(typedCopy.marks.paseoTag, { kinds: ["user-message"], pieces: [{ kind: "user-message", id: "msg_1797415200000_ab12cd" }] });
  // Text can be written by anybody: without the timeline row the tag quotes,
  // the message box is not proven.
  const alone = labelUserMessage(typedCopy, { logStartsAt: LOG_STARTS, actions: [] });
  assert.deepEqual([alone.author, alone.sender], [AUTHOR.UNPROVEN, SENDER.UNKNOWN]);
  assert.match(alone.why, /Paseo's timeline row with the id the tag quotes was not found/);
  assert.deepEqual(alone.facts.paseoTagsOnIt, ["user-message"]);
  // Paired with its message-box row by the reader, it is the owner's typing.
  const paired = labelUserMessage({ ...typedCopy, paseo: "message-box", copyOfPaseoRows: 1 }, { logStartsAt: LOG_STARTS, actions: [] });
  assert.equal(paired.author, AUTHOR.TYPED);
  assert.match(paired.basis, /Paseo's timeline holds each such message under the id that only the Paseo app's message box writes/);
});

test("an owner relay is the owner's words unless the action log shows the answer was automatic", () => {
  const relay = "[OpenAGI supervisor] Owner answer: continue. Continue with that.";
  const plain = label(relay);
  assert.equal(plain.author, AUTHOR.ROUTED);
  assert.equal(plain.basis, "Relayed by the Supervisor as the owner's answer; the action log shows no automatic answer for this session at that time.");
  assert.equal(plain.facts.actionLogCoversIt, true);

  // Older than the action log, with words of its own: still the owner's
  // words as delivered, and the basis says that nothing can confirm it.
  const specific = "[OpenAGI supervisor] Owner answer: use the staging bucket, not production. Continue with that.";
  const old = labelUserMessage({ ...message(specific), at: "2026-12-10T10:00:00.000Z" }, { logStartsAt: LOG_STARTS, actions: [] });
  assert.equal(old.author, AUTHOR.ROUTED);
  assert.match(old.basis, /its words are not an answer the Supervisor's automatic answering gives\. No record confirms who gave it: the action log here starts 2026-12-15T01:29:37\.000Z, after this message\./);
  assert.equal(old.facts.actionLogCoversIt, false);
  assert.equal(old.facts.noRecordConfirmsWhoGaveIt, true);
  assert.equal(plain.facts.noRecordConfirmsWhoGaveIt, undefined);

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

test("a relay the action log does not reach is not called the owner's when its answer is one the automatic answering also gives", () => {
  const before = (raw, at = "2026-12-10T10:00:00.000Z", extra = {}) => labelUserMessage({ ...message(raw), at, ...extra }, { logStartsAt: LOG_STARTS, actions: [] });
  // Every automatic answer the log does record reads exactly like these.
  for (const answer of ["continue", "yes", "keep going", "Keep going"]) {
    const generic = before(`[OpenAGI supervisor] Owner answer: ${answer}. Continue with that.`);
    assert.deepEqual([generic.author, generic.sender], [AUTHOR.UNPROVEN, SENDER.ANSWER_RELAY], answer);
    assert.match(generic.why, /is one the Supervisor's automatic answering also gives\. No record says which this was: the action log here starts 2026-12-15T01:29:37\.000Z, after this message\./);
    // It may still be the owner's, so the session goes to the second group
    // and not off the list.
    assert.deepEqual([isOwnersWish(generic), mayBeTheOwners(generic)], [false, true], answer);
  }
  // No action log at all on this computer: the same.
  const noLog = labelUserMessage(message("[OpenAGI supervisor] Owner answer: yes. Continue with that."), { logStartsAt: null, actions: [] });
  assert.equal(noLog.sender, SENDER.ANSWER_RELAY);
  assert.match(noLog.why, /there is no action log on this computer/);

  // A time that is the time of an import is not a time the log can be laid
  // beside: the message is that old or older, and the log is silent on it.
  const stamped = before("[OpenAGI supervisor] Owner answer: yes. Continue with that.", AT, { clock: "unreliable" });
  assert.equal(stamped.sender, SENDER.ANSWER_RELAY);
  assert.equal(stamped.facts.actionLogCoversIt, false);
  assert.match(stamped.why, /this message's time is the time of an import, so the action log cannot be laid beside it/);
  const stampedSpecific = before("[OpenAGI supervisor] Owner answer: use the staging bucket. Continue with that.", AT, { clock: "unreliable" });
  assert.equal(stampedSpecific.author, AUTHOR.ROUTED);
  assert.equal(stampedSpecific.facts.actionLogCoversIt, false);
  assert.doesNotMatch(stampedSpecific.basis, /shows no automatic answer/);
});

test("a relay the action log does not reach whose answer is three words or fewer is not called the owner's, whatever the words: it names no work", () => {
  const before = (answer) => labelUserMessage({ ...message(`[OpenAGI supervisor] Owner answer: ${answer}. Continue with that.`), at: "2026-12-10T10:00:00.000Z" }, { logStartsAt: LOG_STARTS, actions: [] });
  // None of these is on the list of answers the automatic answering gives.
  for (const answer of ["Keep going!", "yes please", "sure", "ok, do it", "go ahead then", "Option B"]) {
    const short = before(answer);
    assert.deepEqual([short.author, short.sender], [AUTHOR.UNPROVEN, SENDER.ANSWER_RELAY], answer);
    assert.match(short.why, /is 3 words or fewer: too short to say what work it asks for or to tell it from an automatic answer\. No record says who gave it: the action log here starts 2026-12-15T01:29:37\.000Z, after this message\./, answer);
    // It may still be the owner's: the session goes to the second group,
    // not off the list.
    assert.deepEqual([isOwnersWish(short), mayBeTheOwners(short)], [false, true], answer);
  }
  // Four words or more that name the work are the owner's words as delivered.
  for (const answer of ["use the staging bucket", "merge it after the tests pass", "don't ship the importer yet"]) {
    const specific = before(answer);
    assert.equal(specific.author, AUTHOR.ROUTED, answer);
    assert.equal(specific.facts.noRecordConfirmsWhoGaveIt, true, answer);
  }
  // Where the action log reaches, the log settles it, however short the answer.
  assert.equal(label("[OpenAGI supervisor] Owner answer: sure. Continue with that.").author, AUTHOR.ROUTED);
});

test("words behind the Supervisor's bare label are the Supervisor's only when they are one of its stock messages", () => {
  // Each opens as a playbook or a message the Supervisor's code writes.
  for (const stock of [
    "[OpenAGI supervisor] Ready to merge? If not, get it ready. Left on #12 at abc1234: 2 failing checks.",
    "[OpenAGI supervisor] continue — get this across the finish line to merge. If you stopped on an error, timeout, or permission prompt, pick up where you stopped. Re-check CI on the exact head first.",
    "[OpenAGI supervisor] You stopped on a snag (a locked worktree). Diagnose the exact root cause and unblock the work.",
    "[OpenAGI supervisor] No update from you in 95m while you wait on the build. Check it now.",
    "[OpenAGI supervisor] yes — do it. Standing authorization. Don't ask again for in-scope steps.",
    "[OpenAGI supervisor] Supervisor keep-alive check: unfinished in-scope work remains in this session.",
    "[OpenAGI supervisor] Goal completion check for the export: say what is left.",
    "[OpenAGI supervisor] acme/app#12 is not ready to merge: 1 failing check."
  ]) {
    const nudge = label(stock);
    assert.deepEqual([nudge.author, nudge.sender], [AUTHOR.UNPROVEN, SENDER.SUPERVISOR], stock);
    assert.equal(couldCarryAWish(readUserMarks(stock)), false, stock);
    assert.equal(mayBeTheOwners(nudge), false, stock);
  }

  // The owner's own words, passed on by the Supervisor chat behind the same
  // label. No record says who wrote them, and nothing here denies that the
  // owner did.
  for (const raw of [
    "[OpenAGI supervisor] go for your rec",
    "[OpenAGI supervisor] audit all 45 things waiting for me lets get everything moving",
    "[OpenAGI supervisor] Please also add the export to the weekly report before you open the pull request."
  ]) {
    const passedOn = labelUserMessage({ ...message(raw), at: "2026-12-04T18:00:00.000Z" }, { logStartsAt: LOG_STARTS, actions: [] });
    assert.deepEqual([passedOn.author, passedOn.sender], [AUTHOR.UNPROVEN, SENDER.LABEL_PATH], raw);
    assert.match(passedOn.why, /its words are not one of the Supervisor's stock messages\. The Supervisor chat writes such a message itself and also passes on the owner's own words this way; no record on this machine says which this is/);
    assert.doesNotMatch(passedOn.why, /not a relay of the owner's words/);
    assert.equal(couldCarryAWish(readUserMarks(raw)), true, raw);
    assert.deepEqual([isOwnersWish(passedOn), mayBeTheOwners(passedOn)], [false, true], raw);
  }
  // The send is in the log: the log decides, whatever the words are.
  const brief = "[OpenAGI supervisor] Please also add the export to the weekly report.";
  const logged = label(brief, {}, { actions: [{ id: "s1", playbook: "supervisor-brief", status: "sent", at: minutes(0), messageHash: shortHash(brief) }] });
  assert.deepEqual([logged.author, logged.sender], [AUTHOR.UNPROVEN, SENDER.SUPERVISOR]);
  assert.match(logged.why, /The action log shows OpenAGI sent it \(supervisor-brief\)/);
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

  // The path's reason names the forward tool, whose sends from before the
  // log look the same.
  assert.match(unknown.why, /the Supervisor's forward tool passed on word for word under a first line of its own/);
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
