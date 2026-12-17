// The stricter pass every stalled-session evidence bundle goes through after
// the product's shared redaction: it goes by the shape of a string and the
// words before it, replaces what looks like a credential, and counts what it
// replaced. The strings here are made up and assembled at run time, so this
// file holds nothing that looks like a key.
import assert from "node:assert/strict";
import test from "node:test";
import { SECRET_GATE_MARK, countGateMarks, gateSecretText, gateSecretsDeep, replaceOwnIds } from "../src/fleet/stall-secret-gate.js";

// Letters and digits mixed as a generated key mixes them.
const random = (length) => "q7Lk29mXp4Rt81zB6nW3ydH5sjK0uaV8".repeat(4).slice(0, length);

test("a long random string after a word such as key, token, secret, password or bearer is replaced and counted", () => {
  const value = random(32);
  for (const lead of [
    "use this key: ",
    "the token is ",
    "API key = ",
    "secret=",
    "password: \"",
    "Authorization: Bearer ",
    "here are the credentials for staging -> user admin, access_key: "
  ]) {
    const gated = gateSecretText(`Deploy with it. ${lead}${value} and tell me when it is live.`);
    assert.equal(gated.replaced, 1, lead);
    assert.equal(gated.text.includes(value), false, lead);
    assert.ok(gated.text.includes(SECRET_GATE_MARK), lead);
    // The words around it stay, so the message still reads.
    assert.match(gated.text, /^Deploy with it\. /, lead);
    assert.match(gated.text, /and tell me when it is live\.$/, lead);
  }
  // A sentence can end right after the string.
  assert.equal(gateSecretText(`The token is ${value}.`).text, `The token is ${SECRET_GATE_MARK}.`);
  // Twice in one text is two replacements.
  assert.equal(gateSecretText(`key: ${value}\nkey: ${random(40)}`).replaced, 2);
});

test("a key with a vendor prefix is replaced wherever it stands when it is 40 characters or longer", () => {
  for (const key of [`zz-live-${random(36)}`, `acme_${random(40)}`, `pk-test-abc-${random(30)}`]) {
    assert.ok(key.length >= 40, key.length);
    const gated = gateSecretText(`I pasted ${key} into the settings page.`);
    assert.equal(gated.replaced, 1, key.slice(0, 8));
    assert.equal(gated.text, `I pasted ${SECRET_GATE_MARK} into the settings page.`);
  }
  // Shorter than 40 characters and after no telling word: left alone.
  const short = `zz-${random(24)}`;
  assert.equal(gateSecretText(`the build id is ${short}`).replaced, 0);
});

test("what only resembles a credential is left alone: an id, a time, a path, a checksum, a sentence", () => {
  for (const text of [
    "the session key is 0f8fad5b-d9cb-469f-a165-70867728950e",
    "the token expired at 2026-12-17T05:40:00.000Z and was renewed",
    "the key file is /home/dev/project/config/keys/production-2026.json",
    "see the token docs at https://example.com/docs/tokens/rotation-policy-v2",
    "integrity sha512-q7Lk29mXp4Rt81zB6nW3ydH5sjK0uaV8q7Lk29mXp4Rt81zB6nW3ydH5sjK0uaV8",
    "The key question is whether the migration finished before the deadline passed.",
    "password: changed last week, ask the owner for the new one",
    "branch feature/secret-rotation-for-the-billing-export is ready for review"
  ]) {
    const gated = gateSecretText(text);
    assert.equal(gated.replaced, 0, text);
    assert.equal(gated.text, text);
  }
});

test("every string of a bundle goes through the gate, and the marks in the finished bundle are its count", () => {
  const secret = random(44);
  const bundle = {
    handle: "S-12345678",
    transcript: {
      ownersWords: [{ text: `use this key: ${secret}`, agentReplyAfterIt: { text: `Stored. I will use the key ${secret} for the deploy.` } }],
      recent: { messages: [{ text: "nothing secret here" }], olderMessagesNotShown: 3 }
    },
    reach: { route: null }
  };
  const gated = gateSecretsDeep(bundle);
  assert.equal(gated.replaced, 2);
  assert.equal(JSON.stringify(gated.value).includes(secret), false);
  assert.equal(countGateMarks(gated.value), 2);
  // Numbers, nulls and the shape of the bundle are untouched.
  assert.equal(gated.value.transcript.recent.olderMessagesNotShown, 3);
  assert.equal(gated.value.reach.route, null);
  assert.equal(gated.value.transcript.recent.messages[0].text, "nothing secret here");
});

test("a session's own ids inside a quoted line are replaced by its handle", () => {
  const sessionId = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const key = `paseo:srv_test.${sessionId}`;
  const bundle = {
    transcript: { agentLastRealMessage: { text: `Output saved to /tmp/claude/${sessionId}/tasks/b1.output (thread ${key}).` } },
    related: [{ title: `Continuing from Paseo session ${sessionId}` }]
  };
  const safe = replaceOwnIds(bundle, [key, sessionId, "short", null], "S-12345678");
  assert.equal(safe.replaced, 3);
  assert.equal(JSON.stringify(safe.value).includes(sessionId), false);
  // The whole key is replaced as one, not as a prefix around the handle.
  assert.equal(safe.value.transcript.agentLastRealMessage.text, "Output saved to /tmp/claude/S-12345678/tasks/b1.output (thread S-12345678).");
  // An id that could be an ordinary word is left alone: one under eight
  // characters, one made of letters only, one inside a longer token.
  assert.deepEqual(replaceOwnIds({ text: "a short answer, imported yesterday, build 20261217x" }, ["short", "imported", "20261217"], "S-1"), { value: { text: "a short answer, imported yesterday, build 20261217x" }, replaced: 0 });
});
