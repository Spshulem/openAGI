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

test("a key with a vendor prefix is replaced wherever it stands when it is 28 characters or longer", () => {
  for (const key of [`zz-live-${random(36)}`, `acme_${random(40)}`, `pk-test-abc-${random(30)}`, `zkv_${random(26)}`]) {
    assert.ok(key.length >= 28, key.length);
    const gated = gateSecretText(`I pasted ${key} into the settings page.`);
    assert.equal(gated.replaced, 1, key.slice(0, 8));
    assert.equal(gated.text, `I pasted ${SECRET_GATE_MARK} into the settings page.`);
  }
  // Shorter than that and after no telling word: left alone.
  const short = `zz-${random(22)}`;
  assert.equal(gateSecretText(`the build id is ${short}`).replaced, 0);
});

test("the telling word may stand anywhere inside a name: a secret after an environment variable or a field name is replaced", () => {
  const value = random(36);
  for (const line of [
    `DB_PASSWORD=${value}`,
    `AWS_SECRET_ACCESS_KEY=${value}`,
    `STRIPE_SECRET_KEY="${value}"`,
    `export MY_API_KEY=${value}`,
    `GITHUB_TOKEN=${value}`,
    `client_secret: ${value}`,
    `clientSecret: ${value}`,
    `"refresh_token": "${value}"`,
    `accessToken=${value}`,
    `auth_token: ${value}`,
    `private_key: ${value}`,
    `secretKey = '${value}'`,
    `x-api-key: ${value}`,
    `passwd=${value}`,
    `pwd=${value}`,
    `PASS=${value}`,
    `--password=${value}`,
    `-p${value}`
  ]) {
    const gated = gateSecretText(`Set it up. ${line}\nThen deploy.`);
    assert.equal(gated.replaced, 1, line.replace(value, "<value>"));
    assert.equal(gated.text.includes(value), false, line.replace(value, "<value>"));
    assert.match(gated.text, /^Set it up\. /);
    assert.match(gated.text, /\nThen deploy\.$/);
  }
});

test("a value given to such a name directly is judged more strictly: a short password, a short key, a UUID, letters alone, groups of four", () => {
  const letters = "qLkXmpRtzBnWydHsjKuaVQlKxMPrTZbN";
  for (const [line, value] of [
    ["the password: Tr0ub4dor&3xy!", "Tr0ub4dor&3xy!"],
    [`DB_PASS=${random(16)}`, random(16)],
    [`API_KEY=${random(12)}`, random(12)],
    ["api key: 3f2b8c1e-9a47-4d6b-8e15-7c0a9d2f4b61", "3f2b8c1e-9a47-4d6b-8e15-7c0a9d2f4b61"],
    [`token: ${letters}`, letters],
    [`aws_secret_access_key=${random(18)}/${random(10)}+${random(10)}`, `${random(18)}/${random(10)}+${random(10)}`]
  ]) {
    const gated = gateSecretText(`${line} is what I used.`);
    assert.equal(gated.replaced, 1, line.slice(0, 12));
    assert.equal(gated.text.includes(value), false, line.slice(0, 12));
    assert.match(gated.text, / is what I used\.$/, line.slice(0, 12));
  }
  const grouped = random(32).replace(/(.{4})/g, "$1 ").trim();
  assert.equal(gateSecretText(`key: ${grouped}`).text, `key: ${SECRET_GATE_MARK}`);
  // What is given to such a name and is no credential stays.
  for (const text of [
    "password: required",
    "token: fleet_submit_stall_review",
    "secret: OPENAGI_SUPERVISOR_STALL_REVIEW",
    "cache key: pr-1234-head",
    "the tests pass: 5742 of 5742",
    "key: this that with from have been",
    "the session key is 0f8fad5b-d9cb-469f-a165-70867728950e",
    "token = getAccessTokenFromRequest(request)"
  ]) assert.deepEqual(gateSecretText(text), { text, replaced: 0 }, text);
});

test("a signed web token, a private key block, an Amazon key id and a password inside an address are replaced with no telling word near them", () => {
  const webToken = `eyJ${random(17)}.eyJ${random(40)}.${random(43)}`;
  assert.equal(gateSecretText(`the session cookie is ${webToken} ok`).text, `the session cookie is ${SECRET_GATE_MARK} ok`);
  const block = `-----BEGIN OPENSSH PRIVATE KEY-----\n${random(64)}\n${random(64)}\n-----END OPENSSH PRIVATE KEY-----`;
  assert.equal(gateSecretText(`Here it is:\n${block}\nKeep it safe.`).text, `Here it is:\n${SECRET_GATE_MARK}\nKeep it safe.`);
  // A block whose end a cut took away is replaced to the end of the text.
  const cutBlock = gateSecretText(`reason: -----BEGIN RSA PRIVATE KEY-----\n${random(64)}`);
  assert.equal(cutBlock.text, `reason: ${SECRET_GATE_MARK}`);
  const keyId = `AKIA${"Q7LK2MXP4RT3ZB6N".slice(0, 16)}`;
  assert.equal(gateSecretText(`aws id ${keyId} in the profile`).text, `aws id ${SECRET_GATE_MARK} in the profile`);
  const password = `Pw${random(14)}9`;
  assert.equal(gateSecretText(`connect with postgres://appuser:${password}@db.internal.example:5432/app`).text, `connect with postgres://appuser:${SECRET_GATE_MARK}@db.internal.example:5432/app`);
});

test("a long generated string standing alone is replaced, in a sentence, in a webhook address and as 64 hex characters", () => {
  const value = random(32);
  assert.equal(gateSecretText(`the api key that I promised to send you yesterday evening after dinner is ${value}`).replaced, 1);
  assert.equal(gateSecretText(`paste ${random(39)}= into the form`).text.includes(random(39)), false);
  const hook = gateSecretText(`post to https://hooks.example.com/services/T0A1B2C3D/B4E5F6G7H/${random(24)}`);
  assert.equal(hook.text, `post to https://hooks.example.com/services/T0A1B2C3D/B4E5F6G7H/${SECRET_GATE_MARK}`);
  const hex = "0a1b2c3d4e5f6071".repeat(4);
  assert.equal(gateSecretText(`wallet 0x${hex} holds the funds`).text, `wallet ${SECRET_GATE_MARK} holds the funds`);
});

test("a credential inside JSON whose quotes are escaped is replaced, as it stands where JSON is quoted inside a JSON string", () => {
  // A tool's output kept as a string: every quote has a backslash before it.
  const q = "\\\"";
  const password = `hunter${random(6)}`;
  assert.equal(gateSecretText(`{${q}user${q}:${q}deploy${q},${q}password${q}:${q}${password}${q}}`).text, `{${q}user${q}:${q}deploy${q},${q}password${q}:${q}${SECRET_GATE_MARK}${q}}`);
  assert.equal(gateSecretText(`{${q}token${q}:${q}${random(36)}${q},${q}title${q}:${q}Fix the form${q}}`).text, `{${q}token${q}:${q}${SECRET_GATE_MARK}${q},${q}title${q}:${q}Fix the form${q}}`);
  assert.equal(gateSecretText(`{${q}client_secret${q}: ${q}${random(12)}${q}}`).text, `{${q}client_secret${q}: ${q}${SECRET_GATE_MARK}${q}}`);
  // The same JSON with nothing secret in it is left as it is.
  for (const text of [
    `{${q}title${q}:${q}Fix the signup form${q},${q}state${q}:${q}idle-no-pr${q}}`,
    `{${q}key${q}:${q}paseo:srv_test.signup${q},${q}tokenCount${q}:${q}12345678${q}}`,
    `{${q}password_changed${q}:${q}2026-12-17T05:40:00.000Z${q},${q}secretsFile${q}:${q}./config/secrets.example.json${q}}`
  ]) assert.deepEqual(gateSecretText(text), { text, replaced: 0 }, text);
});

test("a token used as the user name of an address is replaced, and a person's or a program's user name is not", () => {
  for (const length of [16, 36]) {
    const gated = gateSecretText(`git clone https://${random(length)}@github.com/acme/app.git and build it`);
    assert.deepEqual(gated, { text: `git clone https://${SECRET_GATE_MARK}@github.com/acme/app.git and build it`, replaced: 1 }, String(length));
  }
  for (const text of [
    "git clone https://github.com/acme/app.git",
    "ssh://git@github.com/acme/app.git and https://deploy-bot@host.example/x",
    "https://x-access-token@github.com/acme/app.git",
    "https://first.last2026@example.com/inbox is the old address"
  ]) assert.deepEqual(gateSecretText(text), { text, replaced: 0 }, text);
});

test("base64 with a plus or a slash in it is replaced after a telling word, where a path of folder names is not", () => {
  const base64 = `${random(11)}/${random(9)}+${random(14)}/${random(6)}`;
  assert.equal(gateSecretText(`secret: ${base64}`).text, `secret: ${SECRET_GATE_MARK}`);
  assert.equal(gateSecretText(`the signing key is ${base64}== for now`).text, `the signing key is ${SECRET_GATE_MARK} for now`);
  for (const text of [
    "the key file is in Users/owner/Documents/Codex/outputs2026/Imported",
    "the secret is in src/fleet/stall-secret-gate.js on line 120",
    "token docs: Guides/Security/RotationPolicy2026/Overview/Index"
  ]) assert.deepEqual(gateSecretText(text), { text, replaced: 0 }, text);
});

test("a key shorter than twenty characters is replaced right after 'the api key is' or 'token is'; a word, a version or a name there is not", () => {
  assert.equal(gateSecretText(`the api key is ${random(14)} for staging`).text, `the api key is ${SECRET_GATE_MARK} for staging`);
  assert.equal(gateSecretText(`token is: ${random(12)}.`).text, `token is: ${SECRET_GATE_MARK}.`);
  assert.equal(gateSecretText(`the password is hunter${random(3)}`).text, `the password is ${SECRET_GATE_MARK}`);
  for (const text of [
    "the token is expired and the key is important",
    "the key is claude-fable-5-2 and the token is v1.2.3-beta.4",
    "the cache key is pr-1234-head",
    "the password is hunter2",
    "the token is 2026-12-17T05:40:00Z old",
    "the secret is out2026 now",
    "the api key is missing2x from the config"
  ]) assert.deepEqual(gateSecretText(text), { text, replaced: 0 }, text);
});

test("a key standing directly before its telling word is replaced; a branch, a commit or a name before such a word is not", () => {
  assert.equal(gateSecretText(`${random(21)} is the api key for staging`).text, `${SECRET_GATE_MARK} is the api key for staging`);
  assert.equal(gateSecretText(`use ${random(21)} (token) when you call it`).text, `use ${SECRET_GATE_MARK} (token) when you call it`);
  assert.equal(gateSecretText(`${random(24)} as the new password`).text, `${SECRET_GATE_MARK} as the new password`);
  assert.equal(gateSecretText(`It is ${random(22)} is my secret.`).replaced, 1);
  const commit = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
  for (const text of [
    `commit ${commit} is the key change`,
    `commit ${commit} is the key to the fix`,
    "feature/billing-export-2026-12 is the token branch",
    "feature/billing-export-2026-12 is the token.",
    "release-2026-12-17-hotfix-3 is the token for the build",
    `${random(21)} is the key change`,
    "AccessTokenFromRequest2Handler (token) parses it",
    "OPENAGI_SUPERVISOR_STALL_REVIEW is the token for it"
  ]) assert.deepEqual(gateSecretText(text), { text, replaced: 0 }, text);
});

test("two shapes are left alone on purpose, because nothing in the shape tells them from ordinary text", () => {
  // Every git commit id is 40 hex characters.
  const commit = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
  assert.equal(gateSecretText(`the fix is in ${commit} on main`).replaced, 0);
  // The same 40 hex characters after a telling word are replaced.
  assert.equal(gateSecretText(`token: ${commit}`).replaced, 1);
  // A passphrase of dictionary words reads as any other sentence does.
  assert.equal(gateSecretText("the password is correct horse battery staple").replaced, 0);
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
    "branch feature/secret-rotation-for-the-billing-export is ready for review",
    // A comment anchor, a slug and a commit id in an address.
    "see https://github.com/acme/app/pull/11296#issuecomment-3612345678 for the review",
    "the write-up is at https://example.com/en/articles/2026-12-01-how-the-rollout-went",
    "merged as https://github.com/acme/app/commit/0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
    // A checksum of public content, with the word that says so.
    `image digest sha256:${"0a1b2c3d4e5f6071".repeat(4)}`,
    `checksum ${"0a1b2c3d4e5f6071".repeat(4)} matches`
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

test("the first group of a session's dashed id, the form tools shorten it to, is replaced where it stands whole", () => {
  const sessionId = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const safe = replaceOwnIds({ text: "Resumed session 0f8fad5b; its log is /tmp/0f8fad5b.log, and commit 0f8fad5bcc91 is untouched." }, [sessionId], "S-12345678");
  assert.equal(safe.value.text, "Resumed session S-12345678; its log is /tmp/S-12345678.log, and commit 0f8fad5bcc91 is untouched.");
  assert.equal(safe.replaced, 2);
  // A first group made of letters alone could be a word, and is left.
  assert.equal(replaceOwnIds({ text: "the deadbeef build" }, ["deadbeef-d9cb-469f-a165-70867728950e"], "S-12345678").replaced, 0);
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
