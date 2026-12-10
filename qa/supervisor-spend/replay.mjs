// 24h replay: 288 scans 5 min apart over 10 chats. Counts model calls
// (question review) and GitHub reads, with GitHub's GraphQL quota used up
// for 40 minutes in every 2 hours (as on buildbot3 on 2026-11-30), and one
// chat really changing every 2 hours.
// Usage: node qa/supervisor-spend/replay.mjs [repo root]  (default: this checkout;
// pass another checkout, e.g. origin/main, to compare)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(process.argv[2] ?? path.join(path.dirname(new URL(import.meta.url).pathname), "..", ".."));
const imp = (p) => import(pathToFileURL(path.join(root, p)).href);
const { DEFAULTS, resolveFleetConfig } = await imp("src/fleet/contracts.js");
const { FleetSupervisor } = await imp("src/fleet/supervisor.js");
const { GithubThrottle } = await imp("src/fleet/github-throttle.js");

const MIN = 60_000;
const START = Date.parse("2026-09-26T00:00:00.000Z");
const HEAD = "b".repeat(40);
let now = START;
const iso = (ms) => new Date(ms).toISOString();

const asks = [
  "Should I email the customer about the outage?",
  "Do you want the migration behind a flag or on by default?",
  "Which pricing tier should the trial land on?",
  "Should I drop support for the legacy export format?",
  "Want me to rename the public API field now or after the release?",
  "Should the retry cap be 3 or 5?"
];
const threads = Array.from({ length: 10 }, (_, i) => ({
  key: `codex:t${i}`, kind: "codex", id: `t${i}`, title: `Chat ${i}`, cwd: `/work/t${i}`, repo: "acme/app",
  branch: `b${i}`, workspace: null, claudeSessionId: null, agentStatus: "idle",
  lastActivityAt: iso(START - 30 * MIN), lastAgentText: i < asks.length ? asks[i] : "Pushed.", lastAgentAt: iso(START - 30 * MIN),
  lastUserText: "continue", lastUserAt: iso(START - 120 * MIN), error: null, openTasks: [], prRefs: [`acme/app#${i + 1}`],
  live: null, writerLocked: false, archived: false, excluded: null, meta: { source: "cli" }
}));
const pr = (i) => ({
  ref: `acme/app#${i + 1}`, repo: "acme/app", number: i + 1, url: "", title: "x", state: "OPEN", isDraft: false, headRef: `b${i}`, headOid: HEAD,
  baseRef: "main", mergeState: i >= 6 ? "CLEAN" : "BLOCKED", mergeable: "MERGEABLE", reviewDecision: i >= 6 ? "APPROVED" : "REVIEW_REQUIRED",
  ci: { state: "SUCCESS", failing: [], pending: [] }, unresolvedThreads: 0, codexReview: { reviewedHead: true, sha: "bbbbbbb" },
  qa: { required: false, freshOnHead: null, sha: null }, createdAt: iso(START - 24 * 60 * MIN), updatedAt: iso(START - 60 * MIN)
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-bench-"));
const config = resolveFleetConfig({ OPENAGI_FLEET_STORAGE: "0" }, { home: dir, mode: "observe", limits: { ...DEFAULTS }, managerRef: "none", review: { enabled: true } });
const throttle = new GithubThrottle({ now: () => now });
let reviewCalls = 0, reviewItems = 0, prReads = 0;
const supervisor = new FleetSupervisor({
  dataDir: dir, config,
  deps: {
    now: () => now, githubThrottle: throttle,
    executor: { deliver: async () => ({ status: "sent" }), inFlight: () => [], whenIdle: async () => {} },
    notifier: { notifyQuestion: async () => ({ outreachId: null, pushed: false, skipped: "push-off" }) },
    readLivePeers: () => new Map(),
    listCodexThreads: async () => threads.map((t) => ({ ...t })),
    listClaudeThreads: async () => [], listConductorThreads: async () => [], listAntigravityThreads: async () => [],
    readCodexLbErrors: async () => [], findLocalHeavyVerification: async () => [],
    readLocalGit: async (cwd) => ({ head: HEAD, branch: `b${cwd.slice(-1)}`, upstream: "x", ahead: 0, remote: "acme/app" }),
    findPrForBranch: async () => null,
    fetchPrStates: async (refs) => { prReads += 1; return new Map(refs.map((ref) => [ref, pr(Number(ref.split("#")[1]) - 1)])); },
    fetchPrStateLite: async (refs) => new Map(refs.map((ref) => [ref, { state: "OPEN" }])),
    probeBuildBot3: async () => ({ reachable: true, checkedAt: iso(now), gate: { state: "ok" }, fullQueue: 0, quickQueue: 0, load: [1, 1, 1], runs: [], timersDead: [], error: null }),
    checkLb: async () => ({ healthy: true, detail: "200", watchLine: null }),
    findManagerSession: () => null,
    runModel: async (request) => {
      const entries = JSON.parse(request.prompt.split("<questions>\n")[1].split("\n</questions>")[0]);
      reviewCalls += 1; reviewItems += entries.length;
      return { reviews: entries.map((e) => ({ id: e.id, decision: "keep", category: "live", reason: "still asked" })) };
    }
  }
});

let pausedTicks = 0;
for (let tick = 0; tick < 288; tick += 1) {
  now = START + tick * 5 * MIN;
  const minuteOfWindow = (tick * 5) % 120;
  // GitHub quota used up from minute 50 to 90 of every 2 hours.
  if (minuteOfWindow === 50) throttle.enter("primary", { resetAt: iso(now + 40 * MIN), remaining: 0 });
  if (minuteOfWindow >= 50 && minuteOfWindow < 90) pausedTicks += 1;
  // One chat really changes every 2 hours.
  if (minuteOfWindow === 0 && tick > 0) {
    const t = threads[(tick / 24) % 6];
    t.lastActivityAt = t.lastAgentAt = iso(now - MIN);
    t.lastAgentText = `${asks[(tick / 24) % 6]} (update ${tick})`;
  }
  await supervisor.tick();
}
const usage = typeof supervisor.usage?.summary === "function" ? supervisor.usage.summary().totals : null;
console.log(JSON.stringify({ root: path.basename(root), scans: 288, pausedTicks, reviewCalls, reviewItems, prReads, usage }));
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
