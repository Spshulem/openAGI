import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveFleetConfig } from "../src/fleet/contracts.js";
import {
  buildPrQuery, DEFAULT_UI_PATH_PREFIXES, fetchPrStateLite, fetchPrStates, findPrForBranch, normalizePr, readLocalGit, UNTRACKED_REUSE_MS
} from "../src/fleet/sources/github.js";

const BBAPP = "buildbetter-app/buildbetter";
const HEAD_6878 = "95720cc51573f9399855468d0e8eefd858c16fd0";

function config(overrides = {}) {
  return resolveFleetConfig({}, { home: "/home/fixture", bins: { gh: "/fake/gh", git: "/fake/git" }, ...overrides });
}

function codexThread(login = "chatgpt-codex-connector", isResolved = false) {
  return { isResolved, isOutdated: false, comments: { nodes: [{ author: { login } }] } };
}

test("a PR targeting another open PR tracks the parent even without a child commit", () => {
  const pr = capturedResponse().data.r0.p6878;
  const repository = { nameWithOwner: BBAPP, defaultBranchRef: { name: "main" } };
  const parent = { number: 6877, headRefName: pr.baseRefName, headRepository: repository, repository, state: "OPEN" };
  const read = (nodes, extra = {}) => normalizePr(BBAPP, {
    ...pr, repository, parentBranch: { associatedPullRequests: { nodes } }, ...extra
  }, config());
  const child = read([parent]);
  assert.equal(child.defaultBranch, "main");
  assert.notEqual(child.fingerprint, read([parent], { repository: { ...repository, defaultBranchRef: { name: "release" } } }).fingerprint);
  assert.equal(child.stackParent, BBAPP + "#6877");
  assert.notEqual(child.fingerprint, read([]).fingerprint);
  assert.notEqual(child.fingerprint, read([], { baseRefName: "main" }).fingerprint);
  assert.ok(!read([{ ...parent, headRepository: { nameWithOwner: "fork/buildbetter" } }]).stackParent);
  assert.ok(!read([{ ...parent, headRefName: "main" }], { baseRefName: "main" }).stackParent);
});

// Captured from one real `gh api graphql` call on 2026-09-26 (bodies shortened,
// long URLs cut). Note GraphQL author logins carry no "[bot]" suffix.
function capturedResponse() {
  return {
    data: {
      rateLimit: { cost: 2, remaining: 4405 },
      r0: {
        p6878: {
          number: 6878,
          url: "https://github.com/buildbetter-app/buildbetter/pull/6878",
          title: "Connect an integration from the chat that needs it",
          state: "OPEN",
          isDraft: false,
          headRefName: "feature/ai-chat-inline-connect",
          headRefOid: HEAD_6878,
          baseRefName: "feature/ai-chat-credits-fallback-and-rerun",
          mergeStateStatus: "UNSTABLE",
          mergeable: "MERGEABLE",
          reviewDecision: null,
          createdAt: "2026-09-25T21:02:10Z",
          updatedAt: "2026-09-26T07:44:31Z",
          mergedAt: null,
          closedAt: null,
          commits: { nodes: [{ commit: {
            oid: HEAD_6878,
            committedDate: "2026-09-26T07:38:09Z",
            statusCheckRollup: { state: "FAILURE", contexts: { nodes: [
              { __typename: "CheckRun", name: "verification", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-09-26T07:38:29Z", completedAt: "2026-09-26T07:41:01Z", detailsUrl: "https://github.com/buildbetter-app/buildbetter/actions/runs/36227388936/job/108363903613" },
              { __typename: "CheckRun", name: "Cursor Approval Agent: Pull Request Router", status: "COMPLETED", conclusion: "NEUTRAL", startedAt: "2026-09-26T07:38:19Z", completedAt: "2026-09-26T07:38:20Z", detailsUrl: "https://cursor.com/agents/bc-404abe12" },
              { __typename: "CheckRun", name: "Cursor Security Agent: Security Reviewer", status: "COMPLETED", conclusion: "NEUTRAL", startedAt: "2026-09-26T07:38:19Z", completedAt: "2026-09-26T07:38:19Z", detailsUrl: "https://cursor.com/agents/bc-2630fa0b" },
              { __typename: "CheckRun", name: "[code]smith", status: "COMPLETED", conclusion: "SKIPPED", startedAt: "2026-09-26T07:38:19Z", completedAt: "2026-09-26T07:38:19Z", detailsUrl: "https://backend.blacksmith.sh/track/enable-autofix" }
            ] } }
          } }] },
          reviewThreads: { totalCount: 12, nodes: Array.from({ length: 12 }, () => codexThread()) },
          comments: { totalCount: 7, nodes: [
            { author: { login: "assert-app" }, createdAt: "2026-09-26T07:09:33Z", body: "**[Review on Assert →](https://app.assert.dev/review/github/buildbetter-app/buildbetter/6878)**" },
            { author: { login: "Spshulem" }, createdAt: "2026-09-26T07:09:37Z", body: "Push 1: `1336362a18` (M3, stacked on #6877). bb-quick on BuildBot3: compiles in 16.1 min." },
            { author: { login: "chatgpt-codex-connector" }, createdAt: "2026-09-26T07:09:44Z", body: "<!-- codex-pull-request-review-summary -->\n\n## Codex Review Summary\n\nThis comment shows the latest Codex review activity on this pull request.\n\n| Review | Status | Commit | Review trigger |\n| --- | --- | --- | --- |\n| 📝 **Code Review** | ✅ **Completed** <relative-time datetime=\"2026-09-26T07:44:31.171534Z\">2026-09-26T07:44:31.171534Z</relative-time> | `95720cc` | New commits |\n\n<details> <summary>ℹ️ About Codex in GitHub</summary>\n</details>" },
            { author: { login: "cursor" }, createdAt: "2026-09-26T07:09:48Z", body: "<h3>Bugbot couldn't run - usage limit reached</h3>" },
            { author: { login: "github-actions" }, createdAt: "2026-09-26T07:12:25Z", body: "<!-- ci-cost-run:36225923069-attempt:1 -->\n## PR verification runner cost" },
            { author: { login: "Spshulem" }, createdAt: "2026-09-26T07:38:17Z", body: "Push 2: `95720cc515`. Biome formatting only." },
            { author: { login: "github-actions" }, createdAt: "2026-09-26T07:41:30Z", body: "<!-- ci-cost-run:36227388936-attempt:1 -->\n## PR verification runner cost\n\n| 1 | failure | 2m 32s | $0.0203 |" }
          ] },
          files: { totalCount: 14, nodes: [
            { path: "packages/apps/web-app/src/v3/pages/ai-chat/components/chat/ChatActions.tsx" },
            { path: "packages/apps/web-app/src/v3/pages/ai-chat/components/surface/AiChatSurface.tsx" },
            { path: "packages/domain/chat/src/quick-agent.orchestrator.ts" },
            { path: "packages/domain/chat/src/quick-agent.prompts.ts" }
          ] }
        }
      },
      r1: {
        p108: {
          number: 108,
          url: "https://github.com/Spshulem/openAGI/pull/108",
          title: "Release OpenAGI 0.0.26 and G2 0.4.18",
          state: "MERGED",
          isDraft: false,
          headRefName: "codex/release-0.0.26",
          headRefOid: "6b2e7a4cf16d649f73d9e750c2396cbf490628f3",
          baseRefName: "main",
          mergeStateStatus: "UNKNOWN",
          mergeable: "UNKNOWN",
          reviewDecision: null,
          updatedAt: "2026-09-17T02:48:50Z",
          mergedAt: "2026-09-17T02:48:50Z",
          closedAt: "2026-09-17T02:48:50Z",
          commits: { nodes: [{ commit: {
            oid: "6b2e7a4cf16d649f73d9e750c2396cbf490628f3",
            committedDate: "2026-09-17T02:48:16Z",
            statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [
              { __typename: "CheckRun", name: "verify", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-09-17T02:48:33Z", completedAt: "2026-09-17T02:50:10Z", detailsUrl: "https://github.com/Spshulem/openAGI/actions/runs/35175804252/job/105057126925" },
              { __typename: "CheckRun", name: "guarded-adapter", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-09-17T02:48:33Z", completedAt: "2026-09-17T02:48:46Z", detailsUrl: "https://github.com/Spshulem/openAGI/actions/runs/35175804357/job/105057127368" },
              { __typename: "CheckRun", name: "Cursor Bugbot", status: "COMPLETED", conclusion: "NEUTRAL", startedAt: "2026-09-17T02:48:36Z", completedAt: "2026-09-17T02:48:37Z", detailsUrl: "https://cursor.com/docs/bugbot" }
            ] } }
          } }] },
          reviewThreads: { totalCount: 0, nodes: [] },
          comments: { totalCount: 2, nodes: [
            { author: { login: "chatgpt-codex-connector" }, createdAt: "2026-09-17T02:48:33Z", body: "You have reached your Codex usage limits for code reviews." },
            { author: { login: "cursor" }, createdAt: "2026-09-17T02:48:38Z", body: "<h3>Bugbot couldn't run - usage limit reached</h3>" }
          ] },
          files: { totalCount: 65, nodes: [{ path: ".github/workflows/release-mac.yml" }, { path: "src/fleet/contracts.js" }] }
        }
      }
    }
  };
}

function fakeRun(responder) {
  const calls = [];
  const run = async (cmd, args, options) => {
    calls.push({ cmd, args, options });
    return responder(cmd, args, options, calls.length);
  };
  return { run, calls };
}

function ok(stdout) {
  return { code: 0, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr: "", timedOut: false, error: null };
}

test("buildPrQuery batches refs by repository with safe aliases", () => {
  const query = buildPrQuery([
    { repo: BBAPP, number: 6878 }, { repo: "Spshulem/openAGI", number: 108 }, { repo: BBAPP, number: 6849 }
  ], config({ requiredChecks: { [BBAPP]: [] } }));
  assert.match(query, /r0: repository\(owner:"buildbetter-app",name:"buildbetter"\)\{ p6878: pullRequest\(number:6878\)\{\.\.\.P\} p6849: pullRequest\(number:6849\)\{\.\.\.P\} \}/);
  assert.match(query, /r1: repository\(owner:"Spshulem",name:"openAGI"\)\{ p108: pullRequest\(number:108\)\{\.\.\.P\} \}/);
  assert.match(query, /comments\(last:30\)\{totalCount pageInfo\{hasPreviousPage\} nodes\{author\{login\} body createdAt\}\}/);
  assert.match(query, /files\(first:100\)\{pageInfo\{hasNextPage\} nodes\{path\}\}/);
  assert.match(query, /reviewThreads\(first:100\)\{totalCount pageInfo\{hasNextPage\}/);
  assert.match(query, /statusCheckRollup\{state contexts\(first:100\)/);
  assert.match(query, /reviewThreads\(first:100\)/);
  assert.match(query, /createdAt updatedAt mergedAt closedAt/);
});

test("fetchPrStates normalizes the captured GraphQL response", async () => {
  const { run, calls } = fakeRun(() => ok(capturedResponse()));
  const prs = await fetchPrStates([`${BBAPP}#6878`, "Spshulem/openAGI#108"], config(), { run });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "/fake/gh");
  assert.deepEqual(calls[0].args.slice(0, 3), ["api", "graphql", "-f"]);
  assert.match(calls[0].args[3], /^query=/);

  const pr = prs.get(`${BBAPP}#6878`);
  assert.equal(pr.ref, `${BBAPP}#6878`);
  assert.equal(pr.repo, BBAPP);
  assert.equal(pr.number, 6878);
  assert.equal(pr.url, "https://github.com/buildbetter-app/buildbetter/pull/6878");
  assert.equal(pr.state, "OPEN");
  assert.equal(pr.isDraft, false);
  assert.equal(pr.headRef, "feature/ai-chat-inline-connect");
  assert.equal(pr.headOid, HEAD_6878);
  assert.equal(pr.baseRef, "feature/ai-chat-credits-fallback-and-rerun");
  assert.equal(pr.mergeState, "UNSTABLE");
  assert.equal(pr.mergeable, "MERGEABLE");
  assert.equal(pr.reviewDecision, null);
  assert.deepEqual(pr.ci, { state: "FAILURE", failing: ["verification"], pending: [], failedAt: "2026-09-26T07:41:01.000Z" });
  assert.equal(pr.unresolvedThreads, 12);
  assert.deepEqual(pr.codexReview, { reviewedHead: true, sha: "95720cc" });
  assert.deepEqual(pr.qa, { required: true, freshOnHead: false, sha: null });
  assert.equal(pr.updatedAt, "2026-09-26T07:44:31Z");
  // Open time: only a PR that existed when the agent asked can settle the ask.
  assert.equal(pr.createdAt, "2026-09-25T21:02:10Z");
  assert.equal(pr.mergedAt, null);
  assert.equal(pr.closedAt, null);

  const merged = prs.get("Spshulem/openAGI#108");
  assert.equal(merged.state, "MERGED");
  // Merge time: an agent ask older than this is settled.
  assert.equal(merged.mergedAt, "2026-09-17T02:48:50Z");
  assert.equal(merged.closedAt, "2026-09-17T02:48:50Z");
  assert.deepEqual(merged.ci, { state: "SUCCESS", failing: [], pending: [] });
  assert.equal(merged.unresolvedThreads, 0);
  // A usage-limit notice is not a review summary.
  assert.deepEqual(merged.codexReview, { reviewedHead: null, sha: null });
  assert.deepEqual(merged.qa, { required: null, freshOnHead: null, sha: null });
});

test("fetchPrStates dedupes, skips bad refs, and batches 20 refs per call", async () => {
  const refs = Array.from({ length: 25 }, (_, index) => `${BBAPP}#${7000 + index}`);
  const { run, calls } = fakeRun(() => ok({ data: {} }));
  const prs = await fetchPrStates([...refs, refs[0], "garbage", null], config(), { run });
  assert.equal(prs.size, 0);
  assert.equal(calls.length, 2);
  assert.equal((calls[0].args[3].match(/pullRequest\(/g) ?? []).length, 20);
  assert.equal((calls[1].args[3].match(/pullRequest\(/g) ?? []).length, 5);

  const empty = fakeRun(() => ok({ data: {} }));
  assert.equal((await fetchPrStates([], config(), { run: empty.run })).size, 0);
  assert.equal(empty.calls.length, 0);
});

test("fetchPrStates keeps known PRs when GraphQL reports an unknown ref", async () => {
  const response = capturedResponse();
  response.data.r0.p999999 = null;
  response.errors = [{
    type: "NOT_FOUND", path: ["r0", "p999999"], locations: [{ line: 1, column: 1 }],
    message: "Could not resolve to a PullRequest with the number of 999999."
  }];
  // gh exits 1 on GraphQL errors but still prints the body.
  const { run } = fakeRun(() => ({ ...ok(response), code: 1, stderr: "gh: Could not resolve to a PullRequest" }));
  const prs = await fetchPrStates([`${BBAPP}#6878`, `${BBAPP}#999999`], config(), { run });
  assert.equal(prs.has(`${BBAPP}#6878`), true);
  assert.equal(prs.has(`${BBAPP}#999999`), false);
});

test("fetchPrStates reports refs GitHub could not answer, not refs it says are missing", async () => {
  const refs = [`${BBAPP}#6878`, `${BBAPP}#999999`];
  const failed = new Set();
  await fetchPrStates(refs, config(), { run: async () => { throw new Error("gh: 502"); }, unread: failed });
  assert.deepEqual([...failed].sort(), refs.slice().sort());
  const garbled = new Set();
  await fetchPrStates(refs, config(), { run: async () => ({ code: 1, stdout: "<html>502</html>", stderr: "" }), unread: garbled });
  assert.deepEqual([...garbled].sort(), refs.slice().sort());
  const missing = new Set();
  await fetchPrStates([`${BBAPP}#999999`], config(), { run: async () => ({ code: 1, stdout: JSON.stringify({ data: { r0: { p999999: null } } }), stderr: "" }), unread: missing });
  assert.deepEqual([...missing], []);
});

test("fetchPrStates marks a null repository alias unread, not missing", async () => {
  const unread = new Set();
  const body = { data: { r0: null }, errors: [{ type: "INTERNAL", path: ["r0"], message: "Something went wrong" }] };
  const prs = await fetchPrStates([`${BBAPP}#6878`], config(), { run: async () => ({ code: 1, stdout: JSON.stringify(body), stderr: "" }), unread });
  assert.equal(prs.size, 0);
  assert.deepEqual([...unread], [`${BBAPP}#6878`]);
});

// A null PR alias with a resolver error on it (not NOT_FOUND) is a partial
// GitHub failure: the PR is unread, never read as no PR and dropped.
test("a null PR alias with a resolver error is unread, not proof the number is no PR", async () => {
  const body = {
    data: { r0: { p7089: null, p9: null } },
    errors: [
      { type: "INTERNAL", path: ["r0", "p7089"], message: "Something went wrong while executing your query." },
      { type: "NOT_FOUND", path: ["r0", "p9"], message: "Could not resolve to a PullRequest with the number of 9." }
    ]
  };
  const run = async () => ({ code: 1, stdout: JSON.stringify(body), stderr: "" });
  const unread = new Set();
  const states = await fetchPrStateLite([`${BBAPP}#7089`, `${BBAPP}#9`], { bins: { gh: "gh" } }, { run, unread });
  assert.equal(states.has(`${BBAPP}#7089`), false);
  assert.equal(states.get(`${BBAPP}#9`), null, "NOT_FOUND is GitHub's answer");
  assert.deepEqual([...unread], [`${BBAPP}#7089`]);
  const fullUnread = new Set();
  const prs = await fetchPrStates([`${BBAPP}#7089`, `${BBAPP}#9`], config(), { run, unread: fullUnread });
  assert.equal(prs.size, 0);
  assert.deepEqual([...fullUnread], [`${BBAPP}#7089`]);
});

test("fetchPrStates degrades to an empty map on failures", async () => {
  const refs = [`${BBAPP}#6878`];
  for (const result of [
    { code: 1, stdout: "", stderr: "HTTP 502", timedOut: false, error: null },
    { code: 0, stdout: "not json", stderr: "", timedOut: false, error: null },
    { code: null, stdout: "", stderr: "", timedOut: true, error: null },
    { code: null, stdout: "", stderr: "", timedOut: false, error: "spawn gh ENOENT" }
  ]) {
    const prs = await fetchPrStates(refs, config(), { run: async () => result });
    assert.equal(prs.size, 0);
  }
  const prs = await fetchPrStates(refs, config(), { run: async () => { throw new Error("boom"); } });
  assert.equal(prs.size, 0);
});

test("CI summary picks the latest run per check and lists pending checks", async () => {
  const response = capturedResponse();
  const commit = response.data.r0.p6878.commits.nodes[0].commit;
  commit.statusCheckRollup = { state: "PENDING", contexts: { nodes: [
    { __typename: "CheckRun", name: "verification", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-09-26T07:38:29Z", completedAt: "2026-09-26T07:41:01Z" },
    { __typename: "CheckRun", name: "verification", status: "IN_PROGRESS", conclusion: null, startedAt: "2026-09-26T07:50:00Z", completedAt: null },
    { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "TIMED_OUT", startedAt: "2026-09-26T07:38:29Z", completedAt: "2026-09-26T07:48:29Z" },
    { __typename: "StatusContext", context: "ci/legacy", state: "ERROR" },
    { __typename: "StatusContext", context: "ci/pending", state: "PENDING" },
    { __typename: "CheckRun", name: "Cursor Bugbot", status: "COMPLETED", conclusion: "NEUTRAL", startedAt: "2026-09-26T07:38:29Z" }
  ] } };
  const { run } = fakeRun(() => ok(response));
  const pr = (await fetchPrStates([`${BBAPP}#6878`], config(), { run })).get(`${BBAPP}#6878`);
  // When the newest failure finished: a rerun failing again is news.
  assert.deepEqual(pr.ci, { state: "PENDING", failing: ["lint", "ci/legacy"], pending: ["verification", "ci/pending"], failedAt: "2026-09-26T07:48:29.000Z" });
});

test("a cancelled duplicate check is no failure, and never hides the run it duplicated", async () => {
  // The judge was told a cancelled duplicate run was a failing check
  // (cd2c0072, "the canceled failure"). GitHub's rollup reads it as red too.
  const response = capturedResponse();
  const commit = response.data.r0.p6878.commits.nodes[0].commit;
  commit.statusCheckRollup = { state: "FAILURE", contexts: { nodes: [
    { __typename: "CheckRun", name: "verification", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-09-26T07:40:00Z", completedAt: "2026-09-26T07:58:00Z" },
    { __typename: "CheckRun", name: "verification", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-09-26T07:40:02Z", completedAt: "2026-09-26T07:40:03Z" },
    { __typename: "CheckRun", name: "Cursor Bugbot", status: "COMPLETED", conclusion: "SKIPPED", startedAt: "2026-09-26T07:38:29Z" }
  ] } };
  const { run } = fakeRun(() => ok(response));
  const pr = (await fetchPrStates([`${BBAPP}#6878`], config(), { run })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.ci, { state: "SUCCESS", failing: [], pending: [] });
  // A real failure beside it still makes the rollup red.
  commit.statusCheckRollup.contexts.nodes.push({ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-09-26T07:41:00Z", completedAt: "2026-09-26T07:43:00Z" });
  const red = (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(response)).run })).get(`${BBAPP}#6878`);
  assert.deepEqual(red.ci, { state: "FAILURE", failing: ["lint"], pending: [], failedAt: "2026-09-26T07:43:00.000Z" });
});

// A check whose only run was cancelled (by hand, or at timeout-minutes)
// never finished: nothing replaced it, so it is red. Read as green, an
// ungated repo's PR became "ready. Merge?" with its tests never run.
test("a check whose only run was cancelled stays red", async () => {
  const response = capturedResponse();
  const commit = response.data.r0.p6878.commits.nodes[0].commit;
  commit.statusCheckRollup = { state: "FAILURE", contexts: { nodes: [
    { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-09-26T07:41:00Z", completedAt: "2026-09-26T07:42:00Z" },
    { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-09-26T07:40:00Z", completedAt: "2026-09-26T07:41:00Z" }
  ] } };
  const { run } = fakeRun(() => ok(response));
  const pr = (await fetchPrStates([`${BBAPP}#6878`], config(), { run })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.ci, { state: "FAILURE", failing: ["test"], pending: [], failedAt: "2026-09-26T07:42:00.000Z" });
  // Two runs of it, both cancelled: still nothing finished.
  commit.statusCheckRollup.contexts.nodes.push({ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-09-26T07:43:00Z", completedAt: "2026-09-26T07:44:00Z" });
  const twice = (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(response)).run })).get(`${BBAPP}#6878`);
  assert.equal(twice.ci.state, "FAILURE");
  assert.deepEqual(twice.ci.failing, ["test"]);
});

// A check that passed, then a rerun on the same head that was cancelled or
// timed out: the rerun is the latest result, so the check and the rollup
// stay red rather than reading the earlier pass as the answer.
test("a rerun cancelled or timed out after a pass keeps the check red", async () => {
  for (const conclusion of ["CANCELLED", "TIMED_OUT"]) {
    const response = capturedResponse();
    const commit = response.data.r0.p6878.commits.nodes[0].commit;
    commit.statusCheckRollup = { state: "FAILURE", contexts: { nodes: [
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-09-26T07:40:00Z", completedAt: "2026-09-26T07:50:00Z" },
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion, startedAt: "2026-09-26T08:10:00Z", completedAt: "2026-09-26T08:40:00Z" }
    ] } };
    const pr = (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(response)).run })).get(`${BBAPP}#6878`);
    assert.deepEqual(pr.ci, { state: "FAILURE", failing: ["test"], pending: [], failedAt: "2026-09-26T08:40:00.000Z" }, conclusion);
    // Listed the other way round, the same answer.
    commit.statusCheckRollup.contexts.nodes.reverse();
    const reversed = (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(response)).run })).get(`${BBAPP}#6878`);
    assert.deepEqual(reversed.ci.failing, ["test"], conclusion);
  }
});

test("CI is unknown when the last commit is not the PR head or has no checks", async () => {
  const stale = capturedResponse();
  stale.data.r0.p6878.commits.nodes[0].commit.oid = "1336362a18000000000000000000000000000000";
  let pr = (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(stale)).run })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.ci, { state: null, failing: [], pending: [] });

  const none = capturedResponse();
  none.data.r0.p6878.commits.nodes[0].commit.statusCheckRollup = null;
  pr = (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(none)).run })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.ci, { state: null, failing: [], pending: [] });
});

test("Codex review on an older commit or still running is not on head", async () => {
  const older = capturedResponse();
  const summary = older.data.r0.p6878.comments.nodes[2];
  summary.body = summary.body.replace("`95720cc`", "`1336362`");
  let pr = (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(older)).run })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.codexReview, { reviewedHead: false, sha: "1336362" });

  const running = capturedResponse();
  const body = running.data.r0.p6878.comments.nodes[2];
  body.body = body.body.replace("✅ **Completed**", "👀 **In progress**");
  pr = (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(running)).run })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.codexReview, { reviewedHead: false, sha: "95720cc" });
});

test("a Codex summary outside the last comment page cannot satisfy review readiness", () => {
  const response = capturedResponse().data.r0.p6878;
  response.comments.nodes = response.comments.nodes.filter((comment) => !comment.body.includes("codex-pull-request-review-summary"));
  response.comments.pageInfo = { hasPreviousPage: true };
  assert.deepEqual(normalizePr(BBAPP, response, config()).codexReview, { reviewedHead: false, sha: null });
  response.comments.pageInfo.hasPreviousPage = false;
  assert.deepEqual(normalizePr(BBAPP, response, config()).codexReview, { reviewedHead: null, sha: null });
});

test("QA evidence comes from the latest screenshots comment for this PR", async () => {
  const response = capturedResponse();
  const comments = response.data.r0.p6878.comments.nodes;
  comments.push(
    { author: { login: "Spshulem" }, createdAt: "2026-09-26T07:20:00Z", body: "**Screenshots** (PR box `pr6878` on `1336362a18`, staging restore)\n![a](https://raw.githubusercontent.com/x.png)" },
    { author: { login: "Spshulem" }, createdAt: "2026-09-26T07:30:00Z", body: "**Screenshots** (PR box `pr6536` on `95720cc515`)" }
  );
  let pr = (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(response)).run })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.qa, { required: true, freshOnHead: false, sha: "1336362a18" });

  comments.push({ author: { login: "Spshulem" }, createdAt: "2026-09-26T07:50:00Z", body: "**Screenshots** (PR box `pr6878` on `95720cc515`)" });
  pr = (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(response)).run })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.qa, { required: true, freshOnHead: true, sha: "95720cc515" });
});

test("QA is not required without UI files and uses configured prefixes per repo", async () => {
  const response = capturedResponse();
  response.data.r0.p6878.files.nodes = [{ path: "packages/domain/chat/src/quick-agent.prompts.ts" }];
  let pr = (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(response)).run })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.qa, { required: false, freshOnHead: false, sha: null });

  const custom = { ...config(), uiPathPrefixes: { "Spshulem/openAGI": ["src/fleet/"] } };
  const both = [`${BBAPP}#6878`, "Spshulem/openAGI#108"];
  pr = (await fetchPrStates(both, custom, { run: fakeRun(() => ok(capturedResponse())).run })).get("Spshulem/openAGI#108");
  assert.equal(pr.qa.required, true);
  assert.ok(DEFAULT_UI_PATH_PREFIXES[BBAPP].includes("packages/apps/web-app/"));
});

test("findPrForBranch prefers an open PR, then the newest", async () => {
  const rows = [
    { number: 6801, state: "MERGED", updatedAt: "2026-09-26T08:00:00Z" },
    { number: 6878, state: "OPEN", updatedAt: "2026-09-26T07:44:31Z" },
    { number: 6700, state: "CLOSED", updatedAt: "2026-09-20T00:00:00Z" }
  ];
  const { run, calls } = fakeRun(() => ok(rows));
  assert.equal(await findPrForBranch(BBAPP, "feature/ai-chat-inline-connect", config(), { run }), `${BBAPP}#6878`);
  assert.equal(calls[0].cmd, "/fake/gh");
  assert.deepEqual(calls[0].args, [
    "pr", "list", "--repo", BBAPP, "--head", "feature/ai-chat-inline-connect", "--state", "all", "--json", "number,state,updatedAt,headRefOid"
  ]);

  const closedOnly = fakeRun(() => ok([rows[0], rows[2]]));
  assert.equal(await findPrForBranch(BBAPP, "b", config(), { run: closedOnly.run }), `${BBAPP}#6801`);
});

test("findPrForBranch skips a closed PR whose head is not the local head", async () => {
  const rows = [
    { number: 6801, state: "MERGED", updatedAt: "2026-09-26T08:00:00Z", headRefOid: "aaa" },
    { number: 6700, state: "CLOSED", updatedAt: "2026-09-20T00:00:00Z", headRefOid: "bbb" }
  ];
  const { run } = fakeRun(() => ok(rows));
  // A reused branch with new local work has no PR yet.
  assert.equal(await findPrForBranch(BBAPP, "b", config(), { run, head: "ccc" }), null);
  assert.equal(await findPrForBranch(BBAPP, "b", config(), { run, head: "bbb" }), `${BBAPP}#6700`);
  assert.equal(await findPrForBranch(BBAPP, "b", config(), { run }), `${BBAPP}#6801`);
  const open = fakeRun(() => ok([...rows, { number: 6900, state: "OPEN", updatedAt: "2026-09-26T09:00:00Z", headRefOid: "ddd" }]));
  assert.equal(await findPrForBranch(BBAPP, "b", config(), { run: open.run, head: "ccc" }), `${BBAPP}#6900`);
});

test("findPrForBranch keeps a closed PR whose later commits came from GitHub", async () => {
  const rows = [{ number: 6801, state: "MERGED", updatedAt: "2026-09-26T08:00:00Z", headRefOid: "aaa" }];
  const answering = (code) => fakeRun((cmd, args) => (cmd === "/fake/gh" ? ok(rows) : { code, stdout: "", stderr: "" }));
  // Local head is an ancestor of the PR head ("Update branch" on GitHub).
  const inside = answering(0);
  assert.equal(await findPrForBranch(BBAPP, "b", config(), { run: inside.run, head: "old", cwd: "/work/tree" }), `${BBAPP}#6801`);
  assert.deepEqual(inside.calls[1].args, ["-C", "/work/tree", "merge-base", "--is-ancestor", "old", "aaa"]);
  // Local head has work the PR lacks: a reused branch.
  assert.equal(await findPrForBranch(BBAPP, "b", config(), { run: answering(1).run, head: "new", cwd: "/work/tree" }), null);
  // Ancestry unknown (PR head not fetched): keep the PR.
  assert.equal(await findPrForBranch(BBAPP, "b", config(), { run: answering(128).run, head: "new", cwd: "/work/tree" }), `${BBAPP}#6801`);
});

test("findPrForBranch returns null for bad input or no PRs, and throws when GitHub cannot answer", async () => {
  const { run, calls } = fakeRun(() => ok([]));
  assert.equal(await findPrForBranch(BBAPP, "feature/x", config(), { run }), null);
  assert.equal(await findPrForBranch("not a repo", "feature/x", config(), { run }), null);
  assert.equal(await findPrForBranch(BBAPP, "HEAD", config(), { run }), null);
  assert.equal(await findPrForBranch(BBAPP, "main", config(), { run }), null);
  assert.equal(await findPrForBranch(BBAPP, "-x", config(), { run }), null);
  assert.equal(await findPrForBranch(BBAPP, "", config(), { run }), null);
  assert.equal(calls.length, 1);
  // A failed lookup is unknown, not "no PR": the supervisor keeps its last answer.
  await assert.rejects(findPrForBranch(BBAPP, "b", config(), { run: async () => ({ code: 1, stdout: "", stderr: "x" }) }), /unavailable/);
  await assert.rejects(findPrForBranch(BBAPP, "b", config(), { run: async () => { throw new Error("boom"); } }), /unavailable: boom/);
  await assert.rejects(findPrForBranch(BBAPP, "b", config(), { run: async () => ok("not json") }), /unavailable/);
  await assert.rejects(findPrForBranch(BBAPP, "b", config(), { run: async () => ok({ number: 1 }) }), /unavailable/);
  // gh exits non-zero with valid-looking output: still not an answer.
  await assert.rejects(findPrForBranch(BBAPP, "b", config(), { run: async () => ({ code: 1, stdout: "[]", stderr: "x" }) }), /unavailable/);
});

function gitRunner(table) {
  return fakeRun((cmd, args) => {
    const key = args.slice(2).join(" ");
    return key in table ? ok(`${table[key]}\n`) : { code: 128, stdout: "", stderr: "fatal", timedOut: false, error: null };
  });
}

test("readLocalGit reads head, branch, upstream, ahead, and remote", async () => {
  const { run, calls } = gitRunner({
    "rev-parse HEAD": HEAD_6878,
    "rev-parse --abbrev-ref HEAD": "feature/ai-chat-inline-connect",
    "rev-parse --abbrev-ref @{u}": "origin/feature/ai-chat-inline-connect",
    "rev-list --count @{u}..HEAD": "2",
    "remote get-url origin": "https://github.com/buildbetter-app/buildbetter.git",
    "rev-parse --show-toplevel": "/work/tree",
    "status --porcelain --untracked-files=normal": ""
  });
  const git = await readLocalGit("/work/tree", config(), { run });
  assert.deepEqual(git, {
    head: HEAD_6878, branch: "feature/ai-chat-inline-connect", upstream: "origin/feature/ai-chat-inline-connect", ahead: 2, remote: BBAPP, dirty: false, root: "/work/tree"
  });
  assert.equal(calls[0].cmd, "/fake/git");
  assert.deepEqual(calls[0].args.slice(0, 2), ["-C", "/work/tree"]);
});

test("readLocalGit handles detached heads and missing upstreams", async () => {
  const { run } = gitRunner({
    "rev-parse HEAD": HEAD_6878,
    "rev-parse --abbrev-ref HEAD": "HEAD",
    "remote get-url origin": "git@github.com:Spshulem/openAGI.git",
    "status --porcelain --untracked-files=normal": ""
  });
  assert.deepEqual(await readLocalGit("/work/tree", config(), { run }), {
    head: HEAD_6878, branch: null, upstream: null, ahead: null, remote: "Spshulem/openAGI", dirty: false, root: null
  });
});

test("readLocalGit reports uncommitted work, and unknown when git status fails", async () => {
  const base = {
    "rev-parse HEAD": HEAD_6878,
    "rev-parse --abbrev-ref HEAD": "feature/ai-chat-inline-connect",
    "remote get-url origin": "https://github.com/buildbetter-app/buildbetter.git"
  };
  // Staged, unstaged, and untracked changes all count; the head alone hides them.
  for (const status of [" M src/a.js", "A  src/b.js", "?? notes/new.md"]) {
    const { run } = gitRunner({ ...base, "status --porcelain --untracked-files=normal": status });
    assert.equal((await readLocalGit("/work/tree", config(), { run })).dirty, true, status);
  }
  const clean = gitRunner({ ...base, "status --porcelain --untracked-files=normal": "" });
  const git = await readLocalGit("/work/tree", config(), { run: clean.run });
  assert.equal(git.dirty, false);
  const statusCall = clean.calls.find((call) => call.args.includes("status"));
  assert.deepEqual(statusCall.args, ["-C", "/work/tree", "status", "--porcelain", "--untracked-files=normal"]);
  assert.equal(statusCall.options.env.GIT_OPTIONAL_LOCKS, "0");
  // git status did not answer: the worktree is unknown, not clean.
  const failing = gitRunner(base);
  assert.equal((await readLocalGit("/work/tree", config(), { run: failing.run })).dirty, null);
});

test("readLocalGit reuses the untracked scan while head and activity hold", async () => {
  const base = { "rev-parse HEAD": HEAD_6878, "rev-parse --abbrev-ref HEAD": "b", "remote get-url origin": "git@github.com:Spshulem/openAGI.git" };
  const scans = (calls) => calls.filter((call) => call.args.includes("--untracked-files=normal")).length;
  const cache = new Map();
  const opts = (run, extra = {}) => ({ run, cache, activityAt: "2026-10-18T10:00:00Z", now: 1_000, ...extra });
  const first = gitRunner({ ...base, "status --porcelain --untracked-files=normal": "?? notes/new.md" });
  assert.equal((await readLocalGit("/work/tree", config(), opts(first.run))).dirty, true);
  assert.equal(scans(first.calls), 1);
  // Same head and activity: only the cheap tracked read runs, the untracked answer is kept.
  const again = gitRunner({ ...base, "status --porcelain --untracked-files=no": "" });
  assert.equal((await readLocalGit("/work/tree", config(), opts(again.run, { now: 2_000 }))).dirty, true);
  assert.equal(scans(again.calls), 0);
  // A tracked edit still shows on a cached tick; a failed read is unknown.
  const edited = gitRunner({ ...base, "status --porcelain --untracked-files=no": " M src/a.js" });
  assert.equal((await readLocalGit("/work/tree", config(), opts(edited.run, { now: 2_000 }))).dirty, true);
  assert.equal((await readLocalGit("/work/tree", config(), opts(gitRunner(base).run, { now: 2_000 }))).dirty, null);
  // New activity, a new head, or an old answer each rescan.
  for (const extra of [{ activityAt: "2026-10-18T11:00:00Z" }, { now: 1_000 + UNTRACKED_REUSE_MS }]) {
    cache.set("/work/tree", { key: `${HEAD_6878}|2026-10-18T10:00:00Z`, at: 1_000, untracked: true });
    const rescan = gitRunner({ ...base, "status --porcelain --untracked-files=normal": "" });
    assert.equal((await readLocalGit("/work/tree", config(), opts(rescan.run, extra))).dirty, false);
    assert.equal(scans(rescan.calls), 1);
  }
  cache.set("/work/tree", { key: `${"c".repeat(40)}|2026-10-18T10:00:00Z`, at: 1_000, untracked: true });
  const moved = gitRunner({ ...base, "status --porcelain --untracked-files=normal": "" });
  assert.equal((await readLocalGit("/work/tree", config(), opts(moved.run))).dirty, false);
  assert.equal(scans(moved.calls), 1);
});

test("readLocalGit returns all null for a missing dir or a throwing runner", async () => {
  const empty = { head: null, branch: null, upstream: null, ahead: null, remote: null, dirty: null };
  const { run, calls } = gitRunner({});
  assert.deepEqual(await readLocalGit("/gone", config(), { run }), empty);
  assert.equal(calls.length, 1);
  assert.deepEqual(await readLocalGit(null, config(), { run }), empty);
  assert.deepEqual(await readLocalGit("/x", config(), { run: async () => { throw new Error("EPERM"); } }), empty);
});

test("readLocalGit marks a failed read inside a repo as unreadable", async (t) => {
  const empty = { head: null, branch: null, upstream: null, ahead: null, remote: null, dirty: null };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-git-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src"));
  fs.mkdirSync(path.join(root, "plain"));
  const failing = async () => ({ code: 128, stdout: "", stderr: "fatal" });
  // Git did not answer inside a repo: unpushed work cannot be ruled out.
  assert.deepEqual(await readLocalGit(repo, config(), { run: failing }), { ...empty, unreadable: true });
  assert.deepEqual(await readLocalGit(path.join(repo, "src"), config(), { run: failing }), { ...empty, unreadable: true });
  // A non-repo cwd or a deleted worktree has no local head to protect.
  assert.deepEqual(await readLocalGit(path.join(root, "plain"), config(), { run: failing }), empty);
  assert.deepEqual(await readLocalGit(path.join(root, "gone"), config(), { run: failing }), empty);
});

test("a file list cut at 100 never waives UI QA", () => {
  const node = {
    number: 9, headRefOid: "c".repeat(40), state: "OPEN",
    reviewThreads: { totalCount: 150, pageInfo: { hasNextPage: true }, nodes: [] },
    files: { pageInfo: { hasNextPage: true }, nodes: [{ path: "docs/readme.md" }] },
    comments: { nodes: [] }
  };
  const pr = normalizePr(BBAPP, node, config());
  assert.equal(pr.qa.required, true);
  assert.equal(pr.threadsTruncated, true);
});

test("the BuildBot3 full run is the required check on BuildBetter PR heads", async () => {
  const statusOn = (state) => {
    const response = capturedResponse();
    const nodes = response.data.r0.p6878.commits.nodes[0].commit.statusCheckRollup.contexts.nodes;
    if (state) nodes.push({ __typename: "StatusContext", context: "BuildBot3 full verification", state });
    return response;
  };
  const gateOf = async (response, cfg = config()) => (await fetchPrStates([`${BBAPP}#6878`], cfg, { run: fakeRun(() => ok(response)).run })).get(`${BBAPP}#6878`).gates;
  const gate = (state) => [{ name: "BuildBot3 full verification", label: "BuildBot3 full run", how: "bb-verify --full --pr", state }];
  assert.deepEqual(await gateOf(statusOn("SUCCESS")), gate("SUCCESS"));
  assert.deepEqual(await gateOf(statusOn("ERROR")), gate("FAILURE"));
  assert.deepEqual(await gateOf(statusOn("PENDING")), gate("PENDING"));
  assert.deepEqual(await gateOf(statusOn(null)), gate(null));
  // A green run on an older commit is not on the head.
  const stale = statusOn("SUCCESS");
  stale.data.r0.p6878.commits.nodes[0].commit.oid = "1336362a18000000000000000000000000000000";
  assert.deepEqual(await gateOf(stale), gate(null));
  // Other repos keep no gate unless configured.
  const prs = await fetchPrStates([`${BBAPP}#6878`, "Spshulem/openAGI#108"], config(), { run: fakeRun(() => ok(capturedResponse())).run });
  assert.deepEqual(prs.get("Spshulem/openAGI#108").gates, []);
  const custom = config({ requiredChecks: { [BBAPP]: ["verification"] } });
  assert.deepEqual(await gateOf(statusOn("SUCCESS"), custom), [{ name: "verification", label: "verification", state: "FAILURE" }]);
  assert.match(buildPrQuery([{ repo: BBAPP, number: 6878 }]), /contexts\(first:100\)/);
});

test("the required check is read by name, not only from the first 100 rollup contexts", async () => {
  const query = buildPrQuery([{ repo: BBAPP, number: 6878 }, { repo: "Spshulem/openAGI", number: 108 }], config());
  assert.match(query, /p6878: pullRequest\(number:6878\)\{\.\.\.P gateCommit: commits\(last:1\)/);
  assert.match(query, /status\{g0: context\(name:"BuildBot3 full verification"\)/);
  assert.match(query, /checkRuns\(last:1,filterBy:\{checkName:"BuildBot3 full verification"\}\)/);
  assert.match(query, /p108: pullRequest\(number:108\)\{\.\.\.P\}/);
  // A quote in a configured name stays inside the string literal.
  assert.match(buildPrQuery([{ repo: BBAPP, number: 1 }], config({ requiredChecks: { [BBAPP]: ['a"b'] } })), /context\(name:"a\\"b"\)/);

  // 100 other contexts fill the rollup page; the gate is past it.
  const crowded = () => {
    const response = capturedResponse();
    const pr = response.data.r0.p6878;
    pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = Array.from({ length: 100 }, (_, i) => ({ __typename: "StatusContext", context: `lint-${i}`, state: "SUCCESS" }));
    pr.commits.nodes[0].commit.statusCheckRollup.state = "SUCCESS";
    return response;
  };
  const gateOf = async (response, cfg = config()) => (await fetchPrStates([`${BBAPP}#6878`], cfg, { run: fakeRun(() => ok(response)).run })).get(`${BBAPP}#6878`).gates;
  const status = crowded();
  status.data.r0.p6878.gateCommit = { nodes: [{ commit: { oid: HEAD_6878, status: { g0: { __typename: "StatusContext", context: "BuildBot3 full verification", state: "SUCCESS" } }, checkSuites: { nodes: [] } } }] };
  assert.deepEqual((await gateOf(status)).map((gate) => gate.state), ["SUCCESS"]);
  // A required check run, found through its suite.
  const checkRun = crowded();
  checkRun.data.r0.p6878.gateCommit = { nodes: [{ commit: { oid: HEAD_6878, status: null, checkSuites: { nodes: [
    { g0: { nodes: [] } },
    { g0: { nodes: [{ __typename: "CheckRun", name: "deploy", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-09-26T07:38:29Z" }] } }
  ] } } }] };
  assert.deepEqual((await gateOf(checkRun, config({ requiredChecks: { [BBAPP]: ["deploy"] } }))).map((gate) => gate.state), ["FAILURE"]);
  // A lookup on an older commit is not the head's.
  const stale = crowded();
  stale.data.r0.p6878.gateCommit = { nodes: [{ commit: { oid: "1".repeat(40), status: { g0: { __typename: "StatusContext", context: "BuildBot3 full verification", state: "SUCCESS" } } } }] };
  assert.deepEqual((await gateOf(stale)).map((gate) => gate.state), [null]);
});

test("a required check run past the first 20 check suites is paged in, bounded", async () => {
  const cfg = config({ requiredChecks: { [BBAPP]: ["deploy"] } });
  assert.match(buildPrQuery([{ repo: BBAPP, number: 6878 }], cfg), /checkSuites\(first:20\)\{pageInfo\{hasNextPage endCursor\}/);
  const empty = (n) => Array.from({ length: n }, () => ({ g0: { nodes: [] } }));
  const deploy = { g0: { nodes: [{ __typename: "CheckRun", name: "deploy", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-09-26T07:38:29Z" }] } };
  const batch = (hasNextPage = true) => {
    const response = capturedResponse();
    response.data.r0.p6878.gateCommit = { nodes: [{ commit: { oid: HEAD_6878, status: null, checkSuites: { pageInfo: { hasNextPage, endCursor: "c20" }, nodes: empty(20) } } }] };
    return response;
  };
  const page = (nodes, hasNextPage, endCursor) => ({ data: { repository: { object: { checkSuites: { pageInfo: { hasNextPage, endCursor }, nodes } } } } });

  // The run sits in suite 30: one follow-up page finds it.
  let pages = fakeRun((cmd, args, options, n) => ok(n === 1 ? batch() : page([...empty(9), deploy], true, "c60")));
  let pr = (await fetchPrStates([`${BBAPP}#6878`], cfg, { run: pages.run })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.gates.map((gate) => gate.state), ["SUCCESS"]);
  assert.equal(pages.calls.length, 2);
  assert.match(pages.calls[1].args.at(-1), /object\(oid:"95720cc5[0-9a-f]+"\)\{ \.\.\. on Commit \{ checkSuites\(first:40,after:"c20"\)/);

  // Never found: paging stops at 100 suites (two follow-ups), still missing.
  pages = fakeRun((cmd, args, options, n) => ok(n === 1 ? batch() : page(empty(40), true, `c${n}`)));
  pr = (await fetchPrStates([`${BBAPP}#6878`], cfg, { run: pages.run })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.gates.map((gate) => gate.state), [null]);
  assert.equal(pages.calls.length, 3);

  // No more suites, or the gate already found: no follow-up.
  pages = fakeRun(() => ok(batch(false)));
  await fetchPrStates([`${BBAPP}#6878`], cfg, { run: pages.run });
  assert.equal(pages.calls.length, 1);
  const found = batch();
  found.data.r0.p6878.gateCommit.nodes[0].commit.checkSuites.nodes[3] = deploy;
  pages = fakeRun(() => ok(found));
  await fetchPrStates([`${BBAPP}#6878`], cfg, { run: pages.run });
  assert.equal(pages.calls.length, 1);

  // A failed follow-up keeps the PR, gate unread rather than missing.
  pages = fakeRun((cmd, args, options, n) => { if (n === 1) return ok(batch()); throw new Error("gh: 502"); });
  const unread = new Set();
  pr = (await fetchPrStates([`${BBAPP}#6878`], cfg, { run: pages.run, unread })).get(`${BBAPP}#6878`);
  assert.deepEqual(pr.gates.map((gate) => [gate.state, gate.unread]), [[null, true]]);
  assert.equal(unread.size, 0);
  // Non-JSON, or a page without checkSuites: unread too.
  for (const stdout of ["<html>502</html>", JSON.stringify({ data: { repository: { object: {} } } })]) {
    pages = fakeRun((cmd, args, options, n) => (n === 1 ? ok(batch()) : { code: 0, stdout, stderr: "" }));
    pr = (await fetchPrStates([`${BBAPP}#6878`], cfg, { run: pages.run })).get(`${BBAPP}#6878`);
    assert.deepEqual(pr.gates.map((gate) => [gate.state, gate.unread]), [[null, true]]);
  }
  // Paging that finished (bounded at 100) is a read: confirmed missing.
  pages = fakeRun((cmd, args, options, n) => ok(n === 1 ? batch() : page(empty(40), true, `c${n}`)));
  pr = (await fetchPrStates([`${BBAPP}#6878`], cfg, { run: pages.run })).get(`${BBAPP}#6878`);
  assert.equal(pr.gates[0].unread, undefined);
});

test("a status with no matching time never loses to a stale green check run", async () => {
  assert.match(buildPrQuery([{ repo: BBAPP, number: 6878 }], config()), /status\{g0: context\(name:"BuildBot3 full verification"\)\{__typename context state createdAt\}/);
  assert.match(buildPrQuery([{ repo: BBAPP, number: 6878 }], config()), /on StatusContext\{context state createdAt\}/);
  const name = "BuildBot3 full verification";
  const run = { __typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-09-26T07:00:00Z" };
  const withStatus = (status) => {
    const response = capturedResponse();
    response.data.r0.p6878.gateCommit = { nodes: [{ commit: { oid: HEAD_6878, status: { g0: status }, checkSuites: { nodes: [{ g0: { nodes: [run] } }] } } }] };
    return response;
  };
  const gateOf = async (response) => (await fetchPrStates([`${BBAPP}#6878`], config(), { run: fakeRun(() => ok(response)).run })).get(`${BBAPP}#6878`).gates[0].state;
  // A newer pending or failed status wins over the older green run.
  assert.equal(await gateOf(withStatus({ __typename: "StatusContext", context: name, state: "PENDING", createdAt: "2026-09-26T08:00:00Z" })), "PENDING");
  assert.equal(await gateOf(withStatus({ __typename: "StatusContext", context: name, state: "FAILURE", createdAt: "2026-09-26T08:00:00Z" })), "FAILURE");
  // An older status loses to the newer run.
  assert.equal(await gateOf(withStatus({ __typename: "StatusContext", context: name, state: "FAILURE", createdAt: "2026-09-26T06:00:00Z" })), "SUCCESS");
  // No time on the status: the non-passing result wins.
  assert.equal(await gateOf(withStatus({ __typename: "StatusContext", context: name, state: "PENDING" })), "PENDING");
});

test("fetchPrStateLite reads only states, tells a number that is no PR from an unread one", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args.at(-1));
    // gh exits 1 on the partial error for #9 (an issue) but prints the rest.
    return { code: 1, stdout: JSON.stringify({ data: { r0: { p7089: { number: 7089, state: "OPEN", mergedAt: null, closedAt: null, updatedAt: "2026-10-12T17:54:01Z" }, p9: null }, r1: null } }) };
  };
  const unread = new Set();
  const states = await fetchPrStateLite(["buildbetter-app/buildbetter#7089", "buildbetter-app/buildbetter#9", "acme/gone#1"], { bins: { gh: "gh" } }, { run, unread });
  assert.deepEqual(states.get("buildbetter-app/buildbetter#7089"), { state: "OPEN", mergedAt: null, closedAt: null, updatedAt: "2026-10-12T17:54:01Z" });
  assert.equal(states.get("buildbetter-app/buildbetter#9"), null);
  assert.equal(states.has("acme/gone#1"), false);
  assert.deepEqual([...unread], ["acme/gone#1"]);
  assert.doesNotMatch(calls[0], /comments|files|reviewThreads/);
  const failed = new Set();
  const none = await fetchPrStateLite(["buildbetter-app/buildbetter#7089"], { bins: { gh: "gh" } }, { run: async () => { throw new Error("timeout"); }, unread: failed });
  assert.equal(none.size, 0);
  assert.deepEqual([...failed], ["buildbetter-app/buildbetter#7089"]);
});

test("a full read carries who opened the pull request and whether that is the account the read was made with", () => {
  const node = { number: 9, headRefOid: "c".repeat(40), state: "OPEN", comments: { nodes: [] } };
  const read = (extra) => normalizePr(BBAPP, { ...node, ...extra }, config());
  // The same query asks for it: no extra call to GitHub.
  assert.match(buildPrQuery([{ repo: BBAPP, number: 9 }]), /author\{login\} viewerDidAuthor/);
  // GitHub does not count an approving review from the author, so a review
  // asked of this account cannot unblock its own pull request.
  assert.deepEqual([read({ author: { login: "owner-account" }, viewerDidAuthor: true }).author, read({ author: { login: "owner-account" }, viewerDidAuthor: true }).authoredByViewer], ["owner-account", true]);
  assert.deepEqual([read({ author: { login: "teammate" }, viewerDidAuthor: false }).author, read({ author: { login: "teammate" }, viewerDidAuthor: false }).authoredByViewer], ["teammate", false]);
  // A deleted account has no author, and an older response has neither field.
  assert.deepEqual([read({ author: null }).author, read({}).authoredByViewer], [null, null]);
});

test("BuildBetter PR #12588 resolves BuildBot3 full run via verification-certificate / certificate aliases over SKIPPED duplicates", async () => {
  const response = capturedResponse();
  const prNode = response.data.r0.p6878;
  prNode.number = 12588;
  response.data.r0.p12588 = prNode;
  delete response.data.r0.p6878;
  prNode.commits.nodes[0].commit.statusCheckRollup = {
    state: "SUCCESS",
    contexts: {
      nodes: [
        { __typename: "CheckRun", name: "certificate", status: "COMPLETED", conclusion: "SKIPPED", startedAt: "2026-12-22T18:20:16Z", completedAt: "2026-12-22T18:20:25Z" },
        { __typename: "CheckRun", name: "certificate", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-22T18:20:21Z", completedAt: "2026-12-22T18:20:40Z" },
        { __typename: "StatusContext", context: "verification-certificate", state: "SUCCESS", createdAt: "2026-12-22T18:20:41Z" }
      ]
    }
  };
  const { run } = fakeRun(() => ok(response));
  const pr = (await fetchPrStates([`${BBAPP}#12588`], config(), { run })).get(`${BBAPP}#12588`);
  assert.deepEqual(pr.gates, [{ name: "BuildBot3 full verification", label: "BuildBot3 full run", how: "bb-verify --full --pr", state: "SUCCESS" }]);
  // Even if a duplicate SKIPPED certificate finishes later, SUCCESS still wins.
  prNode.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [
    { __typename: "CheckRun", name: "certificate", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-22T18:20:21Z", completedAt: "2026-12-22T18:20:40Z" },
    { __typename: "CheckRun", name: "certificate", status: "COMPLETED", conclusion: "SKIPPED", startedAt: "2026-12-22T18:21:00Z", completedAt: "2026-12-22T18:21:05Z" }
  ];
  const laterSkipped = (await fetchPrStates([`${BBAPP}#12588`], config(), { run: fakeRun(() => ok(response)).run })).get(`${BBAPP}#12588`);
  assert.equal(laterSkipped.gates[0].state, "SUCCESS");
  // Query keeps g0 for the primary name and adds g0_1/g0_2 for aliases.
  const q = buildPrQuery([{ repo: BBAPP, number: 12588 }], config());
  assert.match(q, /g0_1: context\(name:"verification-certificate"\)/);
  assert.match(q, /g0_2: checkRuns\(last:1,filterBy:\{checkName:"certificate"\}\)/);
});
