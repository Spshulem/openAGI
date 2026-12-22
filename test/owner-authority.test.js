// Owner authority primitives: the unforgeable principal, the spoken confirm
// matcher, and the intent families a tainted turn checks.
import test from "node:test";
import assert from "node:assert/strict";
import {
  authorityRecord, intentCovers, intentFamilies, isConversationalAssentOrChoice,
  isOwnerPrincipal, isSupervisorActionableDirective, matchConfirmation, matchConfirmations,
  ownerAuthorityEnabled, ownerIntentText, ownerPrincipal
} from "../src/owner-authority.js";

test("only a minted principal passes; copies, JSON and replays never do", () => {
  const real = ownerPrincipal("g2", "node-1");
  assert.equal(isOwnerPrincipal(real), true);
  assert.equal(Object.isFrozen(real), true);
  assert.deepEqual(authorityRecord(real), { kind: "owner", via: "g2", nodeId: "node-1" });
  // Same shape, not the same object.
  assert.equal(isOwnerPrincipal({ kind: "owner", via: "g2", nodeId: "node-1" }), false);
  assert.equal(isOwnerPrincipal({ ...real }), false);
  assert.equal(isOwnerPrincipal(JSON.parse(JSON.stringify(real))), false);
  assert.equal(isOwnerPrincipal(structuredClone(real)), false);
  assert.equal(isOwnerPrincipal(authorityRecord(real)), false);
  for (const value of [null, undefined, "owner", true, 1, []]) assert.equal(isOwnerPrincipal(value), false);
  assert.equal(authorityRecord({ kind: "owner", via: "phone" }), null);
  assert.throws(() => ownerPrincipal("telegram"), /unknown owner transport/);
  // The voice relay mints its own, after token auth and a gesture.
  const voice = ownerPrincipal("voice", "phone-1");
  assert.equal(isOwnerPrincipal(voice), true);
  assert.deepEqual(authorityRecord(voice), { kind: "owner", via: "voice", nodeId: "phone-1" });
});

test("the kill switch turns every principal off", () => {
  const real = ownerPrincipal("owner");
  assert.equal(isOwnerPrincipal(real, { OPENAGI_OWNER_AUTHORITY: "off" }), false);
  assert.equal(isOwnerPrincipal(real, { OPENAGI_OWNER_AUTHORITY: "on" }), true);
  assert.equal(ownerAuthorityEnabled({}), true);
  assert.equal(ownerAuthorityEnabled({ OPENAGI_OWNER_AUTHORITY: "OFF" }), false);
});

test("spoken confirms match whole assent or refusal, with an optional code", () => {
  const yes = [
    ["yes", null], ["Yes.", null], ["yeah", null], ["ok", null], ["approve", null], ["approved", null],
    ["do it", null], ["go ahead", null], ["send it", null], ["click approve", null], ["Yes please", null],
    ["Yes. Please approve that", null], ["yes, do it now", null], ["Yes 42", "42"], ["approve 17 please", "17"],
    ["42 yes", "42"], ["confirm code 305", "305"], ["Go ahead!", null], ["click allow", null]
  ];
  for (const [text, code] of yes) assert.deepEqual(matchConfirmation(text), { decision: "approve", code }, text);
  const no = [["no", null], ["No 42", "42"], ["cancel", null], ["don't", null], ["do not allow", null], ["deny 88", "88"], ["nope.", null]];
  for (const [text, code] of no) assert.deepEqual(matchConfirmation(text), { decision: "deny", code }, text);
});

test("bystander sentences, mixed answers and long text are not confirms", () => {
  for (const text of [
    "yes I think we should wait", "approve the PR on GitHub", "can you approve that?", "no idea what that is",
    "what's the latest?", "yes no", "yes 42 17", "approve 4", "approve 4242", "ok so the build is red", "",
    "please", "it", `yes ${"please ".repeat(30)}`
  ]) assert.equal(matchConfirmation(text), null, text);
});

test("intent families cover only their own tools", () => {
  assert.deepEqual(intentFamilies("click approve for me"), ["approve"]);
  assert.equal(intentCovers("Click Approve on the Codex prompt", "fleet_click"), true);
  assert.equal(intentCovers("tell the openAGI thread to rebase", "fleet_send_message"), true);
  assert.equal(intentCovers("restart conductor", "fleet_app"), true);
  assert.equal(intentCovers("can you restart Conductor?", "fleet_app"), true);
  assert.equal(intentCovers("I need you to restart Codex", "fleet_app"), true);
  assert.equal(intentCovers("use my computer to check the screen", "start_computer_use_session"), true);
  assert.equal(intentCovers("open Safari and check my Gmail", "start_computer_use_session"), true);
  assert.equal(intentCovers("start a codex agent to fix it", "start_coding_agent"), true);
  // What a tainted turn must not get without the code.
  assert.equal(intentCovers("what's the latest?", "fleet_click"), false);
  assert.equal(intentCovers("what's the latest?", "fleet_send_message"), false);
  assert.equal(intentCovers("summarize thread 4", "fleet_app"), false);
  // Nouns and questions name no action.
  assert.equal(intentCovers("What is the Claude agent doing?", "start_coding_agent"), false);
  assert.equal(intentCovers("what did codex say?", "fleet_send_message"), false);
  assert.equal(intentCovers("what did codex say?", "reply_to_coding_agent"), false);
  assert.equal(intentCovers("tell me what amman is doing", "fleet_send_message"), false);
  assert.equal(intentCovers("did you restart conductor?", "fleet_app"), false);
  assert.equal(intentCovers("don't restart conductor", "fleet_app"), false);
  assert.equal(intentCovers("any new texts?", "fleet_click"), false);
  assert.equal(intentCovers("summarize this", "start_computer_use_session"), false);
  assert.equal(intentCovers("open the PR", "start_computer_use_session"), false, "computer needs a computer noun");
  // Coding needs coding phrasing: generic verbs alone never launch an agent.
  for (const text of ["have claude fix the login bug", "spin up a coding agent", "fix the failing tests", "repair PR 140", "watch codex",
    "Implement dark mode in the openAGI repo", "Refactor the fleet supervisor", "Debug why the G2 page is blank", "fix issue #42",
    "start a coding session", "check CI on PR 142 and fix it", "use codex to fix the build", "run Claude Code on the openAGI repo",
    "send codex in to fix the build", "get codex to add a test", "have the agent fix the crash"]) {
    assert.equal(intentCovers(text, "start_coding_agent") || intentCovers(text, "watch_coding_agent"), true, text);
  }
  for (const text of ["get the latest news", "watch the game", "monitor the stock price", "put it on my calendar", "have a look at my email", "fix it", "build me a website",
    // A bare agent or Claude needs a coding verb after it; a possessive is not a dispatch.
    "have the agent check the news", "get my agent to summarize the news", "have claude summarize my email", "get codex's status",
    "get codex status", "put the agent's notes in a doc", "start claude", "fix my calendar"]) {
    assert.equal(intentCovers(text, "start_coding_agent"), false, text);
    assert.equal(intentCovers(text, "watch_coding_agent"), false, text);
  }
  assert.equal(intentCovers("watch codex", "start_coding_agent"), false, "watching never starts an agent");
  // Messaging needs a target: a generic verb alone never messages an agent.
  for (const text of ["tell amman to continue", "reply to the recorder chat: yes", "send yes to amman", "nudge the openAGI thread",
    "message amman", "ask claude whether the tests pass", "answer the codex prompt with yes", "write to the recorder chat: ship it",
    "can you ping the conductor workspace", "respond to amman with go ahead",
    // A named recipient after ask, write, reply, respond or send still needs no code.
    "ask amman to continue", "write to amman: continue", "reply yes to amman", "reply go ahead to amman", "send amman go ahead",
    "respond yes to the codex chat", "write in the codex chat: ship it", "send this to amman so it can continue"]) {
    assert.equal(intentCovers(text, "fleet_send_message"), true, text);
    assert.equal(intentCovers(text, "reply_to_coding_agent"), true, text);
  }
  for (const text of ["write a summary of these search results", "ask a question about this page", "answer this email",
    "write it up", "respond briefly", "send it", "write a summary of the agent's work", "ping me when it's done", "tell me the news",
    // "tell" with a question or a thing to tell, and a thread or chat with no preposition, name no recipient.
    "can you tell if this site is legit?", "tell whether this email is a scam", "tell the difference between these articles",
    "tell a joke about these results", "tell what this page says", "write a twitter thread about these search results",
    "write a thread summarizing this article", "write a chat message to my mom", "message received",
    "write a thread to summarize this article", "send me a summary to read later"]) {
    assert.equal(intentCovers(text, "fleet_send_message"), false, text);
    assert.equal(intentCovers(text, "reply_to_coding_agent"), false, text);
  }
  // A gated tool outside every family always needs the code.
  assert.equal(intentCovers("send it, approve it, restart it", "schedule_message"), false);
});

test("intent is the owner's own words only, never the previous assistant message", () => {
  const messages = [
    { role: "user", content: "what needs me?" },
    { role: "assistant", content: "Codex asks to run tests. Want me to click Allow?" }
  ];
  assert.equal(ownerIntentText("yes", messages), "yes");
  assert.equal(ownerIntentText("restart conductor", messages), "restart conductor");
});

test("explicit forwarding and a recipient before the send instruction express message intent", () => {
  for (const text of ["Forward this screenshot to the project chat", "Pass along the error to the coding agent",
    "On the project mobile thread can you send it this screenshot of the error",
    "In the project chat, please forward this report"]) {
    assert.equal(intentCovers(ownerIntentText(text), "fleet_send_message"), true, text);
    assert.equal(intentCovers(ownerIntentText(text), "fleet_click"), false, text);
  }
  for (const text of ["On the project thread can you summarize this?", "What did the agent forward to the project chat?",
    "What does this screenshot say?", "Forward the screenshot to me", "Pass along the salt"]) {
    assert.equal(intentCovers(ownerIntentText(text), "fleet_send_message"), false, text);
  }
});

test("an acknowledgement is not assent", () => {
  for (const text of ["ok thanks", "ok thank you", "thanks", "yes thank you"]) assert.equal(matchConfirmation(text), null, text);
});

test("natural casual owner approvals like 'Sure sounds fine' cover card and question actions without code friction", () => {
  for (const text of ["Sure sounds fine", "sounds fine", "looks fine", "fine with me", "works for me", "sure, do that", "merge and deploy"]) {
    assert.equal(intentCovers(ownerIntentText(text), "fleet_act_card"), true, text);
    assert.equal(intentCovers(ownerIntentText(text), "fleet_answer_question"), true, text);
  }
  assert.deepEqual(matchConfirmation("Sure sounds fine"), { decision: "approve", code: null });
  assert.deepEqual(matchConfirmation("Works for me"), { decision: "approve", code: null });
});

test("master coordinator phrases cover fleet messaging, session creation, and batch card triage without code walls", () => {
  const coordPhrases = [
    "can you cordinate with the bb-recorder workspace chats and see the status if all of them are done, whats left, and cutting a new release?",
    "hey, go find this chat, go coordinate with the BB recorder, see what's left",
    "I want you to take this workspace and I want you to coordinate together",
    "check in with the recorder chats on whether verification passed",
    "follow up with the amman workspace",
    "have the bb-recorder chats report what still needs to be tested",
    "start a new Paseo chat in the bb-recorder workspace to prep the release",
    "spin up a fresh session in openAGI"
  ];
  for (const text of coordPhrases) {
    assert.equal(intentCovers(ownerIntentText(text), "fleet_send_message"), true, `send: ${text}`);
    assert.equal(intentCovers(ownerIntentText(text), "fleet_start_session"), true, `start: ${text}`);
  }
  for (const text of ["batch through these cards", "merge all green PRs", "defer all questions", "clear the approvals queue", "use the recommended option"]) {
    assert.equal(intentCovers(ownerIntentText(text), "fleet_batch_cards"), true, `batch: ${text}`);
    assert.equal(intentCovers(ownerIntentText(text), "fleet_act_card"), true, `act: ${text}`);
  }
  // Passive reads still never authorize coordinator mutations.
  for (const passive of ["what's the latest?", "what did codex say?", "tell me what amman is doing", "have the agent check the news"]) {
    assert.equal(intentCovers(ownerIntentText(passive), "fleet_send_message"), false, passive);
    assert.equal(intentCovers(ownerIntentText(passive), "fleet_start_session"), false, passive);
  }
});

test("matchConfirmations parses multi-code and batch confirmations while rejecting bystander text", () => {
  assert.deepEqual(matchConfirmations("yes 60, yes 19, yes 78"), { decision: "approve", codes: ["60", "19", "78"], all: false });
  assert.deepEqual(matchConfirmations("yes 60, 19 and 78"), { decision: "approve", codes: ["60", "19", "78"], all: false });
  assert.deepEqual(matchConfirmations("approve 42 17"), { decision: "approve", codes: ["42", "17"], all: false });
  assert.deepEqual(matchConfirmations("no 38, 51"), { decision: "deny", codes: ["38", "51"], all: false });
  assert.deepEqual(matchConfirmations("yes all"), { decision: "approve", codes: [], all: true });
  assert.deepEqual(matchConfirmations("approve all of them"), { decision: "approve", codes: [], all: true });
  assert.deepEqual(matchConfirmations("yes both"), { decision: "approve", codes: [], all: true, count: 2 });
  assert.deepEqual(matchConfirmations("yes both 60 and 19"), { decision: "approve", codes: ["60", "19"], all: false });
  assert.equal(matchConfirmations("yes both 60 19 78"), null);
  assert.equal(matchConfirmations("yes all both"), null);
  assert.deepEqual(matchConfirmations("deny all"), { decision: "deny", codes: [], all: true });
  assert.deepEqual(matchConfirmations("yes 42"), { decision: "approve", codes: ["42"], all: false });
  // Single matchConfirmation keeps rejecting multi-code for voice safety.
  assert.equal(matchConfirmation("yes 60, yes 19, yes 78"), null);
  for (const bad of ["yes I think we should wait", "approve all the PRs on GitHub", "yes no 60 19", "ok thanks"]) {
    assert.equal(matchConfirmations(bad), null, bad);
  }
});

test("conversational assent 'yes' / 'continue' / 'skip' following a supervisor question is actionable without a code", () => {
  const rec = "Your Needs You inbox has 14 open questions.\nMy recommendation: Have the agent continue resolving the blockers.\nContinue, inspect the thread further, or skip?";
  for (const reply of ["yes", "Yes!", "continue", "skip", "option 1", "1", "ok do it"]) {
    assert.equal(isConversationalAssentOrChoice(reply, rec), true, reply);
    assert.equal(isSupervisorActionableDirective(reply, { previousAssistantText: rec }), true, reply);
  }
  for (const blocked of ["no", "wait", "don't", "yes but tell me what failed first", "what is its status?"]) {
    assert.equal(isConversationalAssentOrChoice(blocked, rec), false, blocked);
  }
  // Without an assistant question/recommendation, bare "yes" or "continue" stays false.
  assert.equal(isConversationalAssentOrChoice("yes", "BuildBot3 tests passed earlier today."), false);
  assert.equal(intentCovers("continue", "fleet_answer_question"), true);
});

test("attach image follow-ups authorize fleet messaging while passive questions stay blocked", () => {
  for (const text of ["can you attach it?", "please attach the screenshot", "attach this image", "attach it to the Bob chat"]) {
    assert.equal(intentCovers(ownerIntentText(text), "fleet_send_message"), true, text);
    assert.equal(isSupervisorActionableDirective(text), true, text);
  }
  for (const passive of ["What did the agent attach?", "Did the user attach a photo?", "Send it", "Forward the screenshot to me"]) {
    assert.equal(intentCovers(ownerIntentText(passive), "fleet_send_message"), false, passive);
  }
});

test("in-Paseo session creation follow-ups authorize fleet_start_session while passive questions stay blocked", () => {
  for (const text of ["yes gpt 6.2 sol on medium effort in paseo", "run this with claude sonnet in paseo"]) {
    assert.equal(intentCovers(ownerIntentText(text), "fleet_start_session"), true, text);
    assert.equal(isSupervisorActionableDirective(text), true, text);
  }
  for (const passive of ["what is running in paseo?", "what did the paseo session say?"]) {
    assert.equal(intentCovers(ownerIntentText(passive), "fleet_start_session"), false, passive);
    assert.equal(isSupervisorActionableDirective(passive), false, passive);
  }
});

test("split phrasal verbs like 'kick a new chat off' and 'try again' after a dropped attempt authorize without code friction", () => {
  const splitPhrase = "eh lets kick a new chat off INSIDE of that workspace BUT give it context of ai seo audit";
  assert.equal(intentCovers(ownerIntentText(splitPhrase), "fleet_start_session"), true);
  assert.equal(intentCovers(ownerIntentText(splitPhrase), "fleet_send_message"), true);
  assert.equal(isSupervisorActionableDirective(splitPhrase), true);

  const droppedMsg = "The computer-control session dropped before I could create the chat. No new chat was created or brief sent.";
  assert.equal(isConversationalAssentOrChoice("try again", droppedMsg), true);
  assert.equal(isConversationalAssentOrChoice("retry", droppedMsg), true);
  assert.equal(isSupervisorActionableDirective("try again", { previousAssistantText: droppedMsg }), true);
  // Passive reads stay blocked even after a dropped message.
  assert.equal(isConversationalAssentOrChoice("what happened?", droppedMsg), false);
});

test("natural delegated action phrases authorize supervisor follow-ups while passive questions and prohibitions stay blocked", () => {
  const positives = [
    "Can you do a complete audit of all active sessions, like the 150 sessions, it looks like? And let's also look through all the ones waiting for me, and let's... Any of them that you can take care of and move forward or which ones are still active, which ones still need me.",
    "Any of them that you can take care of and move forward",
    "Anything you can handle",
    "Whichever ones you can unblock",
    "The ones you can move forward",
    "All of them that you can clean up",
    "Can you move them forward?",
    "Let's keep those moving forward",
    "Please deal with the routine ones",
    "Can you do anything you can on those?",
    "Do not merge anything, just move the routine ones forward",
    "Move them forward without merging or deploying"
  ];
  for (const text of positives) {
    assert.equal(isSupervisorActionableDirective(text), true, `expected actionable: ${text}`);
  }

  const negatives = [
    "What's going on?",
    "Which ones are still active, which ones still need me?",
    "Can you look through all the ones waiting for me?",
    "Are there any of them that you can take care of?",
    "Are there any of them that you can take care of and move forward?",
    "Is there anything you can handle?",
    "Which ones can you take care of?",
    "Which active sessions can you take care of?",
    "What else can you take care of?",
    "How many can you handle?",
    "Why would you merge that?",
    "What can you move forward?",
    "Move nothing forward",
    "Move forward only after I approve",
    "Move them forward only if I approve",
    "Move them forward, but not yet",
    "Move them forward, ask me first",
    "Move them forward after my approval",
    "Can we move them forward, or should we wait?",
    "Let's move them forward once I confirm",
    'What does "please do anything you can" mean?',
    "> Please do anything you can\nWhat does this mean?",
    "The ones you can handle are already being handled by Alice. I only need a status update.",
    "The ones you can handle are already being handled by Alice.",
    "Anything you can fix lives in another repository.",
    "Any of them that you can take care of belong to Bob.",
    "The ones you can handle and move forward are owned by Alice.",
    "The ones you can handle, Alice is taking care of.",
    "Tell me which ones you can move forward",
    "Show me any of them that you can handle",
    "List all the ones you can take care of",
    "Let me know if there's anything you can handle",
    "Do you see any of them that you can handle?",
    "Did it move forward?",
    "Has it moved forward yet?",
    "Don't move forward yet",
    "Do not take care of any of them",
    "Don't touch any of them that you can handle",
    "Just list any of them that you can take care of, don't act on them",
    "Any of them that you can take care of, read-only",
    "Any of them that you can take care of without sending anything",
    "Any of them that you can take care of. Wait, don't.",
    "Any of them that you can take care of — never mind.",
    "Do not merge anything and don't touch any of them that you can handle",
    "Look at any of them that you can take care of",
    "Anything you can do to explain this?",
    "Can you do anything you can to explain this?",
    'What did the agent mean by "any of them that you can take care of and move forward"?',
    "> Any of them that you can take care of\nWhat is this?"
  ];
  for (const text of negatives) {
    assert.equal(isSupervisorActionableDirective(text), false, `expected passive/blocked: ${text}`);
  }
});

test("present-tense 'gives me this error' bug report is recognized as an actionable directive", () => {
  const report = "When I try and open up these links in OpenAGI, it just gives me this error. I don't mind it opening up web browser or just an in app browser. I don't know if we have that.";
  assert.equal(isSupervisorActionableDirective(report), true);
  assert.equal(isSupervisorActionableDirective("Export throws an error on Safari."), true);
});
