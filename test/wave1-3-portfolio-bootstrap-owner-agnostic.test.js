import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildCanonicalPortfolio } from "../src/fleet/portfolio.js";
import { buildChiefOfStaffBriefPrompt, getBriefScheduleConfig, upsertBriefScheduleConfig } from "../src/fleet/brief.js";
import { discoverLocalGitRepos, deriveStarterGoal, runDayOneBootstrap } from "../src/fleet/bootstrap.js";
import { canonicalizeProjectName, normalizeProjectAlias } from "../src/fleet/project-normalize.js";
import { requiredChecksFor } from "../src/fleet/sources/github.js";
import { createFleetRoute } from "../src/fleet/routes.js";
import { FleetSupervisor } from "../src/fleet/supervisor.js";
import { FileBackedCronScheduler } from "../src/file-backed-cron-scheduler.js";
import { CodingStore } from "../src/coding/store.js";
import { isMobileRouteAllowed } from "../src/mobile-node.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-11T12:00:00.000Z");

function makeTmpDir(t, prefix = "openagi-wave1-3-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeGitRepo(repoDir, { remoteUrl, branch = "main", readme = null, mtimeMs = null } = {}) {
  const gitDir = path.join(repoDir, ".git");
  fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
  fs.mkdirSync(path.join(gitDir, "refs", "remotes", "origin"), { recursive: true });
  fs.mkdirSync(path.join(gitDir, "logs"), { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`, "utf8");
  fs.writeFileSync(path.join(gitDir, "refs", "heads", branch), "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n", "utf8");
  fs.writeFileSync(path.join(gitDir, "refs", "remotes", "origin", "HEAD"), `ref: refs/remotes/origin/${branch}\n`, "utf8");
  fs.writeFileSync(path.join(gitDir, "logs", "HEAD"), "0000000 deadbeef Dev <dev@example.com> 1700000000 +0000\tcommit: init\n", "utf8");
  const cfg = remoteUrl
    ? `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${remoteUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`
    : `[core]\n\trepositoryformatversion = 0\n`;
  fs.writeFileSync(path.join(gitDir, "config"), cfg, "utf8");
  if (readme !== null) {
    fs.writeFileSync(path.join(repoDir, "README.md"), readme, "utf8");
  }
  if (Number.isFinite(mtimeMs)) {
    const sec = mtimeMs / 1000;
    for (const p of [
      path.join(gitDir, "logs", "HEAD"),
      path.join(gitDir, "HEAD"),
      path.join(gitDir, "refs", "heads", branch),
      path.join(gitDir, "config"),
      repoDir
    ]) {
      fs.utimesSync(p, sec, sec);
    }
  }
}

test("1. Honest portfolio stages: never false moving_forward when running === 0 (23h stalled model-limit, red CI #11719, 3.5h stale green PRs, stopped session)", () => {
  const portfolio = buildCanonicalPortfolio({
    now: NOW,
    organization: {
      projects: [
        { name: "YouTube / Videos", pinned: true, repo: "acme/youtube-videos" },
        { name: "Brex", pinned: true, repo: "acme/brex" },
        { name: "bb-website", pinned: true, repo: "acme/bb-website" },
        { name: "StalledWorker", pinned: true, repo: "acme/stalled-worker" },
        { name: "ActiveRetry", pinned: true, repo: "acme/active-retry" }
      ]
    },
    snapshot: {
      at: new Date(NOW).toISOString(),
      mode: "auto",
      threads: [
        // Stalled 23h on model-limit with no future retry -> MUST NOT be moving_forward!
        {
          key: "paseo:s1.yt",
          title: "Render weekly YouTube recap",
          repo: "acme/youtube-videos",
          state: "infra-blocked",
          error: { kind: "model-limit", text: "Selected model hit usage cap" },
          lastActivityAt: new Date(NOW - 23 * HOUR).toISOString()
        },
        // Idle with failing CI PR #11719 and waitingCi === 0 -> MUST NOT be moving_forward!
        {
          key: "paseo:s1.brex",
          title: "Brex card sync",
          repo: "acme/brex",
          state: "pr-not-ready",
          reason: "CI checks failing",
          pr: {
            ref: "acme/brex#11719",
            number: 11719,
            state: "OPEN",
            ci: { state: "FAILURE", failing: ["test-unit"] }
          },
          lastActivityAt: new Date(NOW - 30 * MIN).toISOString()
        },
        // Sitting idle 3.5h with 2 green PRs (stale agentWork > 2h, 0 running, 0 waitingCi) -> MUST NOT be moving_forward!
        {
          key: "paseo:s1.bbw1",
          title: "Landing page pricing refresh",
          repo: "acme/bb-website",
          state: "pr-not-ready",
          pr: { ref: "acme/bb-website#401", number: 401, state: "OPEN", ci: { state: "SUCCESS" } },
          lastActivityAt: new Date(NOW - 3.5 * HOUR).toISOString()
        },
        {
          key: "paseo:s1.bbw2",
          title: "Docs footer links",
          repo: "acme/bb-website",
          state: "pr-not-ready",
          pr: { ref: "acme/bb-website#402", number: 402, state: "OPEN", ci: { state: "SUCCESS" } },
          lastActivityAt: new Date(NOW - 4 * HOUR).toISOString()
        },
        // Cleanly stopped thread (no error, stalledCount === 1, running === 0) -> MUST NOT be moving_forward!
        {
          key: "paseo:s1.stalled",
          title: "Migrate metrics exporter",
          repo: "acme/stalled-worker",
          state: "stopped",
          reason: "interrupted mid-turn",
          lastActivityAt: new Date(NOW - 45 * MIN).toISOString()
        },
        // Actively auto-recovering fresh 503 with future nextRetryAt -> legitimately moving_forward
        {
          key: "paseo:s1.active_retry",
          title: "Active 503 failover",
          repo: "acme/active-retry",
          state: "infra-blocked",
          error: { kind: "overloaded", text: "503 overloaded" },
          remediation: { status: "switching_model", nextRetryAt: new Date(NOW + 5 * MIN).toISOString() },
          lastActivityAt: new Date(NOW - 5 * MIN).toISOString()
        }
      ]
    }
  });

  const yt = portfolio.projects.find((p) => p.id === "youtube-videos");
  assert.notEqual(yt.stage, "moving_forward", "23h stalled model-limit must NEVER be moving_forward");
  assert.equal(yt.stage, "idle");
  assert.match(yt.stageReason, /Stalled.*23h/i);

  const brex = portfolio.projects.find((p) => p.id === "brex");
  assert.notEqual(brex.stage, "moving_forward", "idle project with failing CI #11719 must NEVER be moving_forward");
  assert.equal(brex.stage, "idle");
  assert.match(brex.stageReason, /PR #11719 CI failing/i);

  const bbw = portfolio.projects.find((p) => p.id === "bb-website");
  assert.notEqual(bbw.stage, "moving_forward", "bb-website idle 3.5h with 2 green PRs must NEVER be moving_forward");
  assert.equal(bbw.stage, "idle");
  assert.match(bbw.stageReason, /Idle.*3\.5h.*2 open PRs/i);

  const stalled = portfolio.projects.find((p) => p.id === "stalledworker");
  assert.notEqual(stalled.stage, "moving_forward", "stopped/stalled project with 0 running must NEVER be moving_forward");
  assert.equal(stalled.stage, "idle");
  assert.match(stalled.stageReason, /Stalled/i);

  const activeRetry = portfolio.projects.find((p) => p.id === "activeretry");
  assert.equal(activeRetry.stage, "moving_forward", "fresh active auto-recovery with upcoming retry stays moving_forward");
});

test("2. Project routing accuracy & owner-agnostic monorepo sub-project routing (no #10325->Paid Ads, no UTCP->Loopit, works for any customer monorepo)", () => {
  // 2a. Monorepo sub-projects with shared repo & specific matchers
  const portfolio = buildCanonicalPortfolio({
    now: NOW,
    organization: {
      projects: [
        { name: "BuildBetter", pinned: true, repo: "buildbetter-app/buildbetter" },
        { name: "Paid Ads", pinned: true, repo: "buildbetter-app/buildbetter", matchers: ["Paid Ads", "Google Ads", "Meta Ads", "buildbetter-app/buildbetter"] },
        { name: "Strictly", pinned: true, repo: "buildbetter-app/buildbetter", matchers: ["Strictly"] },
        { name: "SIWC", pinned: true, repo: "buildbetter-app/buildbetter", matchers: ["SIWC", "Sign in with ChatGPT", "buildbetter-app/buildbetter#11122"] },
        { name: "Loopit", pinned: true, repo: "buildbetter-app/buildbetter", matchers: ["Loopit"], goal: "Ship Loopit integration" },
        { name: "Brex", pinned: true, repo: "buildbetter-app/buildbetter", matchers: ["Brex"] },
        { name: "StayVista", pinned: true, repo: "buildbetter-app/buildbetter", matchers: ["StayVista"] },
        // Generic third-party customer monorepo + dedicated repo
        { name: "Platform", pinned: true, repo: "acme-corp/platform" },
        { name: "Checkout", pinned: true, repo: "acme-corp/platform", matchers: ["Checkout", "Stripe"] },
        { name: "Analytics", pinned: true, repo: "acme-corp/platform", matchers: ["Analytics", "PostHog"] },
        { name: "Docs", pinned: true, repo: "acme-corp/docs" }
      ],
      threadAssignments: {
        "paseo:s1.manual": { project: "Strictly" }
      }
    },
    snapshot: {
      at: new Date(NOW).toISOString(),
      threads: [
        {
          key: "paseo:s1.bb10325",
          title: "Fix BuildBetter billing sync",
          repo: "buildbetter-app/buildbetter",
          pr: { ref: "buildbetter-app/buildbetter#10325", number: 10325, state: "OPEN" },
          state: "running",
          lastActivityAt: new Date(NOW - 5 * MIN).toISOString()
        },
        {
          key: "paseo:s1.utcp",
          title: "Document UTCP setup",
          repo: "buildbetter-app/buildbetter",
          state: "idle-no-pr",
          lastActivityAt: new Date(NOW - 10 * MIN).toISOString()
        },
        {
          key: "paseo:s1.paidads",
          title: "Refresh Meta Ads creative batch",
          repo: "buildbetter-app/buildbetter",
          state: "running",
          lastActivityAt: new Date(NOW - 2 * MIN).toISOString()
        },
        {
          key: "paseo:s1.siwc",
          title: "OAuth callback hardening",
          repo: "buildbetter-app/buildbetter",
          pr: { ref: "buildbetter-app/buildbetter#11122", number: 11122, state: "OPEN" },
          state: "running",
          lastActivityAt: new Date(NOW - 3 * MIN).toISOString()
        },
        {
          key: "paseo:s1.manual",
          title: "General monorepo cleanup",
          repo: "buildbetter-app/buildbetter",
          state: "running",
          lastActivityAt: new Date(NOW - 4 * MIN).toISOString()
        },
        // Generic third-party customer monorepo routing
        {
          key: "paseo:s1.acme_checkout",
          title: "Fix Stripe webhook signature check",
          repo: "acme-corp/platform",
          state: "running",
          lastActivityAt: new Date(NOW - 2 * MIN).toISOString()
        },
        {
          key: "paseo:s1.acme_generic",
          title: "Upgrade Node 22 runtime",
          repo: "acme-corp/platform",
          state: "running",
          lastActivityAt: new Date(NOW - 3 * MIN).toISOString()
        },
        {
          key: "paseo:s1.acme_docs_stripe",
          title: "Update Stripe setup guide",
          repo: "acme-corp/docs",
          state: "running",
          lastActivityAt: new Date(NOW - 1 * MIN).toISOString()
        }
      ]
    }
  });

  const bb = portfolio.projects.find((p) => p.id === "buildbetter");
  const paidAds = portfolio.projects.find((p) => p.id === "paid-ads");
  const loopit = portfolio.projects.find((p) => p.id === "loopit");
  const siwc = portfolio.projects.find((p) => p.id === "siwc");
  const strictly = portfolio.projects.find((p) => p.id === "strictly");

  assert.equal(bb.threads.some((t) => t.key === "paseo:s1.bb10325"), true, "#10325 belongs in BuildBetter");
  assert.equal(paidAds.threads.some((t) => t.key === "paseo:s1.bb10325"), false, "#10325 must NEVER misroute to Paid Ads");
  assert.equal(paidAds.threads.some((t) => t.key === "paseo:s1.paidads"), true, "Meta Ads routes to Paid Ads");
  assert.equal(siwc.threads.some((t) => t.key === "paseo:s1.siwc"), true, "Exact PR matcher routes to SIWC");
  assert.equal(strictly.threads.some((t) => t.key === "paseo:s1.manual"), true, "Object threadAssignment is honored");

  assert.equal(loopit.threads.some((t) => t.key === "paseo:s1.utcp"), false, "Unrelated Document UTCP setup must NEVER route to Loopit");
  assert.doesNotMatch(loopit.headline, /UTCP/i, "Loopit headline must not be hijacked by unrelated UTCP thread");

  // Generic third-party customer monorepo assertions
  const platform = portfolio.projects.find((p) => p.id === "platform");
  const checkout = portfolio.projects.find((p) => p.id === "checkout");
  const docs = portfolio.projects.find((p) => p.id === "docs");

  assert.equal(checkout.threads.some((t) => t.key === "paseo:s1.acme_checkout"), true, "Acme monorepo subproject Checkout receives Stripe thread");
  assert.equal(platform.threads.some((t) => t.key === "paseo:s1.acme_generic"), true, "Generic Acme monorepo thread stays in Platform");
  assert.equal(docs.threads.some((t) => t.key === "paseo:s1.acme_docs_stripe"), true, "Dedicated non-shared Docs repo is protected from Checkout keyword");
  assert.equal(checkout.threads.some((t) => t.key === "paseo:s1.acme_docs_stripe"), false);
});

test("3. Owner-agnostic briefs, honest unprovisioned brief schedule, goal-contract, project-normalize, and github repo profiles", () => {
  // 3a. Brief prompt has ZERO hardcoded Spencer and personalizes when ownerName is passed
  const genericPrompt = buildChiefOfStaffBriefPrompt({
    cadence: "morning",
    summary: { pinnedProjects: 4, totalProjects: 6, needsHumanDecisionCount: 2 }
  });
  assert.doesNotMatch(genericPrompt, /\bSpencer\b/i, "Default brief prompt must contain zero hardcoded Spencer");
  assert.match(genericPrompt, /the owner/i);

  const customPrompt = buildChiefOfStaffBriefPrompt({
    cadence: "live",
    ownerName: "Alex",
    summary: { pinnedProjects: 3, totalProjects: 5, needsHumanDecisionCount: 1 }
  });
  assert.doesNotMatch(customPrompt, /\bSpencer\b/i);
  assert.match(customPrompt, /\bAlex\b/);
  assert.match(customPrompt, /Alex's explicit owner approval/);

  // 3b. Honest unprovisioned schedule vs provisioned schedule
  const emptyCron = { listJobs: () => [] };
  const unprov = getBriefScheduleConfig(emptyCron, { timezone: "UTC" });
  assert.equal(unprov.enabled, false);
  assert.equal(unprov.provisioned, false);
  assert.equal(unprov.slots.every((s) => s.enabled === false && typeof s.suggestedDailyAt === "string"), true);

  const partialCron = {
    listJobs: () => [{ id: "portfolio-brief-morning", name: "Morning Portfolio Brief", dailyAt: "08:15", enabled: true }]
  };
  const partial = getBriefScheduleConfig(partialCron, { timezone: "UTC" });
  assert.equal(partial.provisioned, true);
  assert.equal(partial.enabled, true);
  assert.equal(partial.slots.find((s) => s.id === "morning").enabled, true);
  assert.equal(partial.slots.find((s) => s.id === "midday").enabled, false);
  assert.equal(partial.slots.find((s) => s.id === "evening").enabled, false);

  // 3c. goal-contract.js has zero hardcoded Spencer
  const goalContractSrc = fs.readFileSync(path.resolve("src/fleet/goal-contract.js"), "utf8");
  assert.doesNotMatch(goalContractSrc, /\bSpencer\b/, "goal-contract.js must contain zero hardcoded Spencer");

  // 3d. project-normalize does not rename third-party org repos to personal aliases
  assert.equal(canonicalizeProjectName({ project: "bbapp", repo: "acme/bbapp" }), "bbapp");
  assert.equal(canonicalizeProjectName({ project: "ai-seo", repo: "acme/ai-seo" }), "ai-seo");
  assert.equal(canonicalizeProjectName({ project: "bbapp", repo: "buildbetter-app/buildbetter" }), "BuildBetter");
  assert.equal(normalizeProjectAlias("ai-seo", null, { includeLegacyAliases: false }), "ai-seo");

  // 3e. github.js BuildBot3 required check only activates on buildbetter-app/buildbetter or when configured
  assert.deepEqual(requiredChecksFor("acme/api", {}), []);
  assert.equal(requiredChecksFor("buildbetter-app/buildbetter", {}).length, 1);
  assert.deepEqual(requiredChecksFor("buildbetter-app/buildbetter", { disableDefaultRepoProfiles: true }), []);
  assert.equal(
    requiredChecksFor("acme/api", { requiredChecks: { "acme/api": ["CI / build"] } })[0].name,
    "CI / build"
  );
});

test("4. Day-1 bootstrap: fast local git discovery, deriveStarterGoal, runDayOneBootstrap, POST /fleet/api/bootstrap, and mobile allowlist", async (t) => {
  const tmp = makeTmpDir(t, "openagi-bootstrap-");
  const fakeHome = path.join(tmp, "home");
  const dataDir = path.join(tmp, "data");

  // Seed 3 fake repos across ~/Dev and ~/Projects + a nested node_modules dir to ignore
  const apiRepo = path.join(fakeHome, "Dev", "acme-api");
  const webRepo = path.join(fakeHome, "Projects", "acme-web");
  const cliRepo = path.join(fakeHome, "Code", "tools", "acme-cli");
  fs.mkdirSync(path.join(apiRepo, "node_modules", "ignored-pkg", ".git"), { recursive: true });

  makeFakeGitRepo(apiRepo, {
    remoteUrl: "git@github.com:acme-corp/acme-api.git",
    branch: "main",
    readme: "# Acme API\n\n[![CI](https://img.shields.io/badge/ci-green.svg)](https://example.com)\n\nCore GraphQL and webhook ingestion service for Acme customers.\n",
    mtimeMs: NOW - 10 * MIN
  });
  makeFakeGitRepo(webRepo, {
    remoteUrl: "https://github.com/acme-corp/acme-web.git",
    branch: "develop",
    readme: "# acme-web\n",
    mtimeMs: NOW - 2 * HOUR
  });
  makeFakeGitRepo(cliRepo, {
    remoteUrl: "https://github.com/acme-corp/acme-cli.git",
    branch: "main",
    mtimeMs: NOW - 5 * HOUR
  });

  // 4a. discoverLocalGitRepos runs fast (<500ms) with zero subprocesses
  const t0 = Date.now();
  const repos = discoverLocalGitRepos({ homeDir: fakeHome });
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 500, `discoverLocalGitRepos took ${elapsedMs}ms, expected <500ms`);
  assert.equal(repos.length, 3);
  assert.equal(repos[0].repo, "acme-corp/acme-api", "sorted newest commit first");
  assert.equal(repos[0].defaultBranch, "main");
  assert.equal(repos[1].repo, "acme-corp/acme-web");
  assert.equal(repos[1].defaultBranch, "develop");
  assert.equal(repos[2].repo, "acme-corp/acme-cli");

  // 4b. deriveStarterGoal hierarchy: README -> recent thread -> default template
  assert.match(
    deriveStarterGoal({ name: "acme-api", repo: "acme-corp/acme-api", readmePath: repos[0].readmePath }),
    /Core GraphQL and webhook ingestion service/i
  );
  assert.match(
    deriveStarterGoal({
      name: "acme-web",
      repo: "acme-corp/acme-web",
      recentThreads: [{ title: "Ship new onboarding flow", lastActivityAt: new Date(NOW).toISOString() }]
    }),
    /Ship new onboarding flow/i
  );
  assert.equal(
    deriveStarterGoal({ name: "acme-cli", repo: "acme-corp/acme-cli" }),
    "Keep acme-cli (acme-corp/acme-cli) shipping cleanly, unblock CI/PRs, and surface decisions."
  );

  // 4c. runDayOneBootstrap end-to-end: preserves existing pinned & explicit goals, enables runner, imports harnesses, seeds schedule
  const cron = new FileBackedCronScheduler({ storePath: path.join(dataDir, "jobs.json") });
  const codingStore = new CodingStore({ dataDir: path.join(dataDir, "coding") });
  codingStore.upsertProject({ name: "Imported-Studio", repoSlug: "acme-corp/studio", rootPath: "/work/studio", hostNodeId: "local" });

  let enabledNode = null;
  let importedSources = null;
  const runtime = {
    cron,
    codingStore,
    config: { ownerName: "Alex" },
    directRunnerManager: {
      enableNode: (id) => { enabledNode = id; return { ok: true }; }
    },
    codingImporter: {
      runImport: async ({ sources }) => {
        importedSources = sources;
        return { sources, newChats: 5, updatedChats: 2, workspaces: [] };
      }
    }
  };
  const supervisor = new FleetSupervisor({
    dataDir,
    runtime,
    config: { ownerName: "Alex", paseo: { enabled: false } }
  });
  t.after(() => supervisor.stop?.());

  // Pre-seed an existing pinned project with an explicit goal: bootstrap MUST NOT unpin it or overwrite its goal!
  supervisor.upsertProject({
    name: "LegacyPinned",
    pinned: true,
    goal: "Keep existing custom goal untouched"
  });

  const summary = await runDayOneBootstrap({
    runtime,
    supervisor,
    homeDir: fakeHome,
    autoPinMax: 3
  });

  assert.equal(summary.ok, true);
  assert.equal(summary.discoveredRepos.length, 3);
  assert.equal(summary.directRunnerEnabled, true);
  assert.equal(enabledNode, "local");
  assert.equal(summary.importSummary.imported, true);
  assert.equal(summary.importSummary.newChats, 5);
  assert.ok(importedSources.includes("claude") && importedSources.includes("codex") && importedSources.includes("cursor"));
  assert.equal(summary.briefScheduleEnabled, true);
  assert.equal(summary.pinnedCount, 3);
  assert.ok(summary.goalsSeeded >= 3);

  const orgProjects = supervisor.store.organization().projects;
  const legacy = orgProjects.find((p) => p.id === "legacypinned");
  assert.equal(legacy.pinned, true, "never unpin existing pinned project");
  assert.equal(legacy.goal, "Keep existing custom goal untouched", "never overwrite existing explicit goal");

  const apiProj = orgProjects.find((p) => p.id === "acme-api");
  assert.ok(apiProj);
  assert.equal(apiProj.pinned, true);
  assert.ok(apiProj.matchers.includes("acme-corp/acme-api"));
  assert.match(apiProj.goal, /Core GraphQL and webhook ingestion service/i);

  const sched = getBriefScheduleConfig(cron);
  assert.equal(sched.provisioned, true);
  assert.equal(sched.enabled, true);
  assert.equal(sched.slots.every((s) => s.enabled === true), true);

  // 4d. HTTP route POST /fleet/api/bootstrap & mobile allowlist
  const route = createFleetRoute({ supervisor, runtime, cron, dataDir });
  const badMethod = await route("GET", "/fleet/api/bootstrap", new URL("http://localhost/fleet/api/bootstrap"));
  assert.equal(badMethod.status, 405);

  const postRes = await route(
    "POST",
    "/fleet/api/bootstrap",
    new URL("http://localhost/fleet/api/bootstrap"),
    async () => ({ homeDir: fakeHome, importHarnesses: false })
  );
  assert.equal(postRes.status, 200);
  assert.equal(postRes.body.ok, true);
  assert.equal(postRes.body.discoveredRepos.length, 3);
  assert.equal(postRes.body.briefScheduleEnabled, true);

  assert.equal(isMobileRouteAllowed("POST", "/fleet/api/bootstrap"), true);
  assert.equal(isMobileRouteAllowed("GET", "/fleet/api/bootstrap"), false);
});
