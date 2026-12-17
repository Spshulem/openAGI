import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { requestMatchingForTests as m } from "../src/fleet/requests-ledger.js";
import { BoundedMemo, memoized } from "../src/fleet/bounded-memo.js";
import { GoalContractStore } from "../src/fleet/goal-contract.js";
import { ActiveWorkManager } from "../src/fleet/active-work.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";

// The owner-request intake caches and indexes its text matching so a scan no
// longer stalls the process. These tests hold the cached paths to the plain
// implementations they replaced, and check the batched store writes.

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Count completed atomic writes (temp file renamed over the target) per path.
function countRenames(t) {
  const counts = new Map();
  const original = fs.renameSync;
  fs.renameSync = function countingRename(from, to) {
    const result = original.call(this, from, to);
    counts.set(String(to), (counts.get(String(to)) ?? 0) + 1);
    return result;
  };
  t.after(() => { fs.renameSync = original; });
  return counts;
}

// Plain versions of the matchers as they were before caching.
function plainNormalize(text) {
  return String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

function plainExactScopeMatches(text, item) {
  const scope = plainNormalize(m.stripReplyingToPrefix(text).text).replace(/[.!?]+$/, "");
  return Boolean(scope && [item?.originalAsk, item?.goal].some(value => plainNormalize(value).replace(/[.!?]+$/, "") === scope));
}

function plainFindTokenMatchIndex(haystack, token) {
  const clean = String(token ?? "").trim();
  if (!clean || clean.length < 2 || !haystack) return -1;
  try {
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`(?:^|[^a-z0-9])(${escaped})(?:$|[^a-z0-9])`, "i").exec(haystack);
    if (!match) return -1;
    const offset = match[0].toLowerCase().indexOf(match[1].toLowerCase());
    return match.index + (offset >= 0 ? offset : 0);
  } catch {
    return haystack.toLowerCase().indexOf(clean.toLowerCase());
  }
}

function plainFindBestProjectInText(haystack, projects, { maxDistinctProjects = Infinity } = {}) {
  const str = String(haystack ?? "").trim();
  if (!str || !projects.length) return null;
  const hits = [];
  for (const p of projects) {
    let earliestIdx = Infinity;
    let bestMatcherLen = 0;
    let exactNameHit = false;
    let matchCount = 0;
    const exactSet = new Set((p.exactMatchers ?? []).map((x) => x.toLowerCase()));
    for (const matcher of p.matchers ?? []) {
      const idx = plainFindTokenMatchIndex(str, matcher);
      if (idx < 0) continue;
      matchCount += 1;
      if (idx < earliestIdx) earliestIdx = idx;
      if (matcher.length > bestMatcherLen) bestMatcherLen = matcher.length;
      if (exactSet.has(matcher.toLowerCase())) exactNameHit = true;
    }
    if (matchCount > 0) hits.push({ proj: p, earliestIdx, bestMatcherLen, exactNameHit, matchCount });
  }
  if (!hits.length) return null;
  if (hits.length > maxDistinctProjects) return null;
  hits.sort((a, b) => {
    if (Math.abs(a.earliestIdx - b.earliestIdx) <= 4) {
      if (a.proj.pinned !== b.proj.pinned) return a.proj.pinned ? -1 : 1;
      if (a.bestMatcherLen !== b.bestMatcherLen) return b.bestMatcherLen - a.bestMatcherLen;
      if (a.exactNameHit !== b.exactNameHit) return a.exactNameHit ? -1 : 1;
      return b.matchCount - a.matchCount;
    }
    if (a.proj.id === "buildbetter" && b.proj.pinned && b.earliestIdx < 100 && a.earliestIdx < 40) return 1;
    if (b.proj.id === "buildbetter" && a.proj.pinned && a.earliestIdx < 100 && b.earliestIdx < 40) return -1;
    if (a.earliestIdx < 90 && b.earliestIdx < 90 && a.proj.pinned !== b.proj.pinned) return a.proj.pinned ? -1 : 1;
    if (a.earliestIdx !== b.earliestIdx) return a.earliestIdx - b.earliestIdx;
    if (a.proj.pinned !== b.proj.pinned) return a.proj.pinned ? -1 : 1;
    return b.bestMatcherLen - a.bestMatcherLen;
  });
  return hits[0].proj;
}

// A small deterministic generator so failures reproduce.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const PORTFOLIO_A = {
  projectAliases: { "bb app": "BuildBetter" },
  projects: [
    { name: "BuildBetter", repo: "buildbetter-app/buildbetter", pinned: true },
    { name: "AI-SEO", repo: "spshulem/ai-seo", matchers: ["seo audit"] },
    { name: "SEO", matchers: ["search ranking"] },
    { name: "Titan Defense", aliases: ["titan"] },
    { name: "Sales v3", repo: "acme/sales-v3" },
    { name: "Remote dev setup" },
    { name: "Ads (X)", matchers: ["x ads", "paid ads"] },
    { name: "C++ tools", matchers: ["c++", "a.b*c"] },
    // Shares a matcher with "Ads (X)": only list order and pinning break the tie.
    { name: "Paid media", matchers: ["paid ads"] }
  ]
};

const TEXTS = [
  "",
  "   ",
  "Fix the BuildBetter login page",
  "Please ship the AI-SEO audit and the seo audit report for Titan Defense.",
  "SEO and AI SEO both: check search ranking, then titan",
  "## BuildBetter — AI-SEO email incident",
  "BuildBetter AI-SEO rollout and Sales v3 follow-up on acme/sales-v3#42",
  "Can you look at remote-dev-setup and remotedevsetup?",
  "paid ads vs X Ads vs x-ads",
  "we need paid ads this week",
  "Build c++ tools and a.b*c matcher (regex characters)",
  "İbuildbetter KTitan titan\u212Adefense sales v3",
  "nothing relevant here at all",
  "BUILDBETTER! buildbetter? (BuildBetter)",
  "titan defense\ntitan\nTitan Defense — sales v3; seo",
  "x".repeat(300) + " Titan Defense " + "y".repeat(50) + " BuildBetter"
];

test("cached project detection matches the plain scan for every list, order and limit", () => {
  const listA = m.collectProjects(PORTFOLIO_A, null);
  const reversed = m.collectProjects({ ...PORTFOLIO_A, projects: [...PORTFOLIO_A.projects].reverse() }, null);
  const repinned = m.collectProjects({
    ...PORTFOLIO_A,
    projects: PORTFOLIO_A.projects.map((p, i) => ({ ...p, pinned: i % 2 === 1 }))
  }, null);
  const fewer = m.collectProjects({ projects: PORTFOLIO_A.projects.slice(2, 5) }, null);
  const extraMatcher = m.collectProjects({
    ...PORTFOLIO_A,
    projects: PORTFOLIO_A.projects.map(p => (p.name === "SEO" ? { ...p, matchers: [...p.matchers, "remote dev"] } : p))
  }, null);
  // Same projects, shuffled list order (the portfolio order changes between scans).
  const shuffled = [...listA].sort((a, b) => a.id.localeCompare(b.id));
  const lists = [listA, reversed, repinned, fewer, extraMatcher, shuffled, []];
  // Twice over, so the second pass is served from the memo built by every list.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const projects of lists) {
      for (const text of TEXTS) {
        for (const options of [{}, { maxDistinctProjects: 1 }, { maxDistinctProjects: 2 }]) {
          const expected = plainFindBestProjectInText(text, projects, options);
          assert.equal(m.findBestProjectInText(text, projects, options), expected, `pass ${pass} ${JSON.stringify(text).slice(0, 40)} ${JSON.stringify(options)}`);
          assert.equal(m.findBestProjectInText(text, projects, { ...options, cache: false }), expected);
        }
      }
    }
  }
});

test("cached token regexes find the same index as a freshly compiled one", () => {
  const tokens = ["SEO", "ai-seo", "AI SEO", "c++", "a.b*c", "(x)", "titan defense", "k", "  sales v3  ", "kk", "ios", "[x]", "$1", "\\d"];
  const haystacks = [...TEXTS, "KKK kk", "İios ios", "x(x) [x] $1 \\d", "a.b*c a-b*c"];
  for (let pass = 0; pass < 2; pass += 1) {
    for (const haystack of haystacks) {
      for (const token of tokens) {
        assert.equal(m.findTokenMatchIndex(haystack, token), plainFindTokenMatchIndex(haystack, token), `${haystack} / ${token}`);
      }
    }
  }
});

test("exact scope keys match the plain normalisation on varied text", () => {
  const values = [
    "Ship the panel.", "ship   the PANEL", "Ship the panel!!", "Ship the panel?!.", " Ship\tthe\npanel ",
    "[Replying to: \"Old ask\"] Ship the panel", "[Replying to: something] ship the panel.", "[Replying to: \"unterminated",
    "", "   ", "...", null, undefined, 42, "Ünïcödé Ask.", "İstanbul deploy", "ship the panel. now"
  ];
  const items = values.flatMap(a => values.map(g => ({ originalAsk: a, goal: g })));
  for (let pass = 0; pass < 2; pass += 1) {
    for (const text of values) {
      for (const item of [...items, null, undefined, {}, "string row"]) {
        assert.equal(m.exactScopeMatches(text, item), plainExactScopeMatches(text, item), `${String(text)} vs ${JSON.stringify(item)}`);
      }
    }
  }
});

test("the exact-scope index returns the same rows in the same order as the filter", () => {
  const next = rng(7);
  const phrases = ["Ship the panel", "ship the panel.", "Fix login", "fix  LOGIN!", "Deploy staging", "[Replying to: \"x\"] Fix login", "", null];
  const pick = () => phrases[Math.floor(next() * phrases.length)];
  const rows = [];
  for (let i = 0; i < 300; i += 1) {
    const roll = next();
    if (roll < 0.03) rows.push(null);
    else if (roll < 0.06) rows.push(rows[Math.floor(next() * Math.max(1, rows.length))] ?? null); // the same row twice
    else rows.push({ id: `tw_${i}`, originalAsk: next() < 0.8 ? pick() : undefined, goal: next() < 0.9 ? pick() : undefined });
  }
  const index = m.indexActiveWorkByScope(rows);
  for (const text of [...phrases, "Fix login.", "FIX LOGIN", "nothing", undefined]) {
    const expected = rows.filter(item => plainExactScopeMatches(text, item));
    const actual = m.exactScopeRows(index, text);
    assert.equal(actual.length, expected.length, String(text));
    actual.forEach((row, i) => assert.equal(row, expected[i]));
  }
});

test("the substring word counter counts exactly like includes() on every text", () => {
  const next = rng(11);
  // A tiny alphabet makes long runs that share four-letter pieces with many
  // words without containing them; a few other characters break runs.
  const alphabet = "aaabbb--__0 .ÉüSS";
  const randomText = () => {
    if (next() < 0.05) return null;
    let s = "";
    const len = Math.floor(next() * 80);
    for (let i = 0; i < len; i += 1) s += alphabet[Math.floor(next() * alphabet.length)];
    return s.toLowerCase();
  };
  const randomWord = () => {
    let s = "";
    const len = 4 + Math.floor(next() * 6);
    for (let i = 0; i < len; i += 1) s += "ab-_0"[Math.floor(next() * 5)];
    return s;
  };
  const texts = Array.from({ length: 200 }, randomText);
  const words = new Set(["", "a", "ab", "abc", "abab", "baba", "a-b_", "0000", "zzzz", "ab a", "é", "abab é", "ss"]);
  for (let i = 0; i < 300; i += 1) {
    words.add(randomWord());
    const text = texts[Math.floor(next() * texts.length)];
    if (!text) continue;
    const start = Math.floor(next() * text.length);
    words.add(text.slice(start, start + 4 + Math.floor(next() * 6)));
  }
  const count = m.substringHitCounter(texts);
  const list = [...words];
  for (let round = 0; round < 40; round += 1) {
    const query = list.filter(() => next() < 0.2);
    const expected = texts.map(text => (text === null ? 0 : query.filter(word => text.includes(word)).length));
    assert.deepEqual([...count(query)], expected, JSON.stringify(query));
  }
});

test("owner request splitting is the same cached or not, and follows the project list", () => {
  const twoProjects = m.collectProjects({ projects: [{ name: "Alpha" }, { name: "Beta" }] }, null);
  const swapped = m.collectProjects({ projects: [{ name: "Beta" }, { name: "Alpha" }] }, null);
  const none = m.collectProjects({ projects: [] }, null);
  const texts = [
    "Fix the login bug in alpha\nFix the billing bug in beta",
    "1. Build the alpha export page\n2. Fix beta invoices layout\nFor both: keep tests green",
    "Fix alpha. Also, deploy beta",
    "Fix alpha and fix beta",
    "Regarding my earlier request: fix alpha and beta",
    "Can you check alpha? Deploy beta",
    "And then for Beta, the goal is to ship the export",
    "Plain question with no projects"
  ];
  for (let pass = 0; pass < 2; pass += 1) {
    for (const projects of [twoProjects, swapped, none, twoProjects]) {
      for (const text of texts) {
        const cached = m.splitOwnerRequests(text, projects);
        assert.deepEqual([...cached], m.splitOwnerRequestsUncached(text, projects), text);
        assert.ok(Object.isFrozen(cached));
      }
    }
  }
  // The memo must not hand one list's answer to another list.
  assert.equal(m.splitOwnerRequests(texts[0], twoProjects).length, 2);
  assert.equal(m.splitOwnerRequests(texts[0], none).length, 1);
  assert.equal(m.splitOwnerRequests(texts[0], twoProjects).length, 2);
});

test("cached word lists equal fresh ones and cannot be changed by a caller", () => {
  const text = "Deploy the deploy-staging build; verify https://example.com/x and coding:abc123 owner/repo#12 tests";
  const words = m.distinctiveWords(text);
  assert.deepEqual(m.distinctiveWords(text), words);
  assert.ok(Object.isFrozen(words));
  assert.throws(() => { words.push("x"); }, TypeError);
  assert.deepEqual([...m.scopeWords(text)], [...m.scopeWords(`${text}`)]);
  assert.ok(!m.scopeWords(text).includes("verified"));
});

test("a bounded memo drops its oldest entries past either cap", () => {
  const memo = new BoundedMemo({ maxEntries: 3, maxChars: 80 });
  let calls = 0;
  const upper = key => memoized(memo, key, k => { calls += 1; return k.toUpperCase(); });
  assert.equal(upper("a"), "A");
  assert.equal(upper("a"), "A");
  assert.equal(calls, 1);
  upper("b"); upper("c"); upper("d");
  assert.equal(memo.map.size, 3);
  assert.equal(memo.get("a"), undefined);
  upper("e".repeat(9)); // 9 chars: under the one-key limit (80 / 8 = 10)
  upper("f".repeat(11)); // over the one-key limit: computed, not kept
  assert.equal(memo.get("f".repeat(11)), undefined);
  for (let i = 0; i < 20; i += 1) upper(`${i}`.padStart(8, "x"));
  assert.ok(memo.chars <= 80 && memo.map.size <= 3);
});

function goalThread(n) {
  return {
    key: `paseo:srv_local.t-${n}`,
    title: `Ship feature ${n}`,
    lastUserText: `Build feature ${n}, open a PR, and verify it on staging.`,
    lastAgentText: `Working on feature ${n}.`,
    lastAgentAt: "2026-12-06T08:00:00.000Z"
  };
}

test("a goal-contract batch writes the file once, with the same contents as per-change saves", (t) => {
  const now = () => Date.parse("2026-12-06T09:00:00Z");
  const plainDir = tempDir(t, "openagi-gc-plain-");
  const batchDir = tempDir(t, "openagi-gc-batch-");
  const renames = countRenames(t);
  const plain = new GoalContractStore({ dir: plainDir, now });
  for (let n = 0; n < 5; n += 1) plain.syncThread(goalThread(n));
  plain.markStatus(goalThread(1).key, "verified_done", { currentStage: "verified_done", at: now() });
  assert.equal(renames.get(plain.filePath), 6);

  const batched = new GoalContractStore({ dir: batchDir, now });
  const result = batched.batch(() => {
    for (let n = 0; n < 5; n += 1) batched.syncThread(goalThread(n));
    // Nested batches still write once, at the end of the outermost one.
    batched.batch(() => batched.markStatus(goalThread(1).key, "verified_done", { currentStage: "verified_done", at: now() }));
    assert.equal(renames.get(batched.filePath), undefined, "nothing is written until the batch ends");
    return "done";
  });
  assert.equal(result, "done");
  assert.equal(renames.get(batched.filePath), 1);
  assert.equal(fs.readFileSync(batched.filePath, "utf8"), fs.readFileSync(plain.filePath, "utf8"));
  assert.deepEqual(new GoalContractStore({ dir: batchDir, now }).state, batched.state);

  // Outside a batch every change saves immediately again.
  batched.markStatus(goalThread(2).key, "verified_done", { at: now() });
  assert.equal(renames.get(batched.filePath), 2);
  // A batch with no changes writes nothing.
  batched.batch(() => batched.get(goalThread(2).key));
  assert.equal(renames.get(batched.filePath), 2);
});

test("a goal-contract batch still writes when its work throws, and reports that error", (t) => {
  const now = () => Date.parse("2026-12-06T09:00:00Z");
  const dir = tempDir(t, "openagi-gc-throw-");
  const renames = countRenames(t);
  const store = new GoalContractStore({ dir, now });
  const failure = new Error("scan failed half way");
  assert.throws(() => store.batch(() => {
    store.syncThread(goalThread(1));
    store.syncThread(goalThread(2));
    throw failure;
  }), error => error === failure);
  assert.equal(renames.get(store.filePath), 1);
  const reloaded = new GoalContractStore({ dir, now });
  assert.ok(reloaded.get(goalThread(1).key));
  assert.ok(reloaded.get(goalThread(2).key));
  // The batch is closed: the next change saves on its own.
  store.syncThread(goalThread(3));
  assert.equal(renames.get(store.filePath), 2);
});

test("goal completion processing writes the contracts file once per pass", (t) => {
  const dir = tempDir(t, "openagi-gc-scan-");
  const sup = new FleetSupervisor({
    dataDir: dir,
    runtime: { codingStore: { listAllChats: () => [], readAllEvents: () => [] } },
    config: { paseo: { enabled: false } }
  });
  const renames = countRenames(t);
  const items = Array.from({ length: 6 }, (_, n) => ({ thread: goalThread(n), classified: null }));
  sup.processGoalCompletionContracts({ items, decisions: [], asks: [], started: Date.parse("2026-12-06T09:00:00Z") });
  assert.equal(sup.goalContracts.list({ limit: 50 }).length, 6);
  assert.equal(renames.get(sup.goalContracts.filePath), 1);
  const reloaded = new GoalContractStore({ dir: sup.goalContracts.dir });
  assert.equal(Object.keys(reloaded.state.contracts).length, 6);
});

test("an active-work batch writes once and keeps the same rows", (t) => {
  const now = () => Date.parse("2026-12-02T16:00:00Z");
  const dir = tempDir(t, "openagi-aw-batch-");
  const renames = countRenames(t);
  const manager = new ActiveWorkManager({ dir, now });
  const failure = new Error("stop");
  assert.throws(() => manager.batch(() => {
    manager.trackWork({ project: "Infra", goal: "Keep the build host disk healthy", dedupeKey: "request:req_a" });
    manager.trackWork({ project: "Infra", goal: "Rotate the staging certificates", dedupeKey: "request:req_b" });
    assert.equal(renames.get(manager.file), undefined);
    throw failure;
  }), error => error === failure);
  assert.equal(renames.get(manager.file), 1);
  const reloaded = new ActiveWorkManager({ dir, now });
  assert.deepEqual(reloaded.state.items.map(item => item.dedupeKey).sort(), ["request:req_a", "request:req_b"]);
  manager.trackWork({ project: "Infra", goal: "Rotate the staging certificates", dedupeKey: "request:req_b" });
  assert.equal(renames.get(manager.file), 2);
});
