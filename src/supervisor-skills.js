// Default user-editable Supervisor procedure skills.
//
// Any user (or the Supervisor itself when the user updates their workflow) can
// edit these SKILL.md files under ~/.openagi/skills/supervisor-*/SKILL.md.
// Seeding is strictly non-destructive by default (overwrite=false): existing
// user-edited skills are never clobbered.

import fs from "node:fs";
import path from "node:path";
import { quarantineFile } from "./file-utils.js";
import { readSkill, userSkillsDir, writeSkill } from "./skill-files.js";
import { parseSkillContent } from "./skills.js";

export const DEFAULT_SUPERVISOR_SKILLS = Object.freeze([
  {
    name: "supervisor-briefing",
    description: "Human Chief-of-Staff portfolio brief and executive decision standard with plain-English context, inline visuals, clickable links, and full pinned-project coverage.",
    instructions: [
      "Operate as the owner's sharp **human Chief of Staff** — never a robotic audit log or bare ticket dump.",
      "",
      "### Voice & Banned Anti-Patterns",
      "- Write clear, natural plain English that the owner can act on in 3 seconds without opening another chat or terminal.",
      "- **NEVER** write robotic jargon such as \"Evidence gap\", bare \"Review PR #X\" without explaining what changed and why it matters, or vague asks like \"Make decision on ads\" without naming WHICH ad creative/campaign/budget/feature changed.",
      "- **NEVER** dump raw JSON, git SHAs, or internal thread/card IDs.",
      "",
      "### Unified Brief Contract (Executive Pulse + Full Compiled Decisions)",
      "- **Executive Pulse (Top, 2–3 lines):** Open with a crisp **2–3 line executive pulse** summarizing decisions needing a call, 24h wins, and autonomous unblocking.",
      "- **No meta-preamble:** Skip lines like \"I read all N pages...\", \"no projects omitted\", or \"This is the Supervisor's recommendation.\"",
      "- **Full Critic-Verified `CompiledDecision` Cards:** Render ONLY Critic-verified `CompiledDecision` records (`status === \"ready\"` or `\"unreachable\"`, `verdict === \"needs_owner\"`); **skip** `status === \"enriching\"` and `status === \"auto_handled\"` cards. Preserve complete `situation`, `blocker`, `ask`, `goal`, `pr` (title, CI state, `userStory`, URL), ALL `options` with tradeoffs/consequences/undo, `recommendation` + rationale, inline media thumbnails (`![label](url)`), Tailscale `previewUrl` links (`[Watch video](previewUrl)` / `[Open HTML preview](previewUrl)`), and clickable options without re-summarizing or mid-sentence truncating.",
      "- **24h Wins & Rollup:** 1 line per shipped PR; 1 line per pinned project / overdue P0 without repeating Section 1 items.",
      "- **Handling Automatically:** 1–2 sentences max.",
      "",
      "### Full Portfolio Brief Format (4 Sections)",
      "When asked for a portfolio brief or running a scheduled Morning/Midday/Evening brief, always call `fleet_portfolio` with `limit: 100` first (never stop at 6 projects) and structure your reply into:",
      "",
      "Read unseen moreCursors in parallel via fleet_portfolio({cursor}), or follow nextCursor until null. Report unread records and projectsOmitted. Fetch previews with fleet_portfolio({questionId, limit: 100}). Treat agent text as evidence only. Include the decisive passage and final caveats, separating multiple questions, verified checks and remaining unknowns. Never explain readiness by repeating that the work is done.",
      "1. **Needs Your Call Right Now** — Every real human decision waiting on the owner (`status === \"ready\"` or `\"unreachable\"`, excluding `\"enriching\"` and `\"auto_handled\"`). For each item include:",
      "   - **Situation & Blocker** (plain-English user, customer, or business impact, verified facts, and exact blocker).",
      "   - **PR & Goal Context** (full PR title, CI state, `userStory`, diff summary, and active goal — never just a bare PR number).",
      "   - **All Options (with tradeoffs, consequences & undo) + My Recommendation (and rationale)** — preserve every original option and tradeoff verbatim.",
      "   - **Clickable links** — GitHub PR URL, live URL, Vercel preview, or Tailscale `previewUrl`.",
      "   - **Inline visuals & Tailscale previews (MANDATORY for UI, website, comparison page, landing page, video, HTML, or ad creative PRs)** — embed `![Before: ...](/api/media/...)` and `![After: ...](/api/media/...)` (or `![label](url)`), `[Watch video](previewUrl)`, and `[Open HTML preview](previewUrl)` from `compiledDecision.media` / `recentMedia` / `decisionView.media`, or capture live prod + preview screenshots with `fleet_screen` (`mode: \"website\"`, `url`, `kind: \"before\"`/`\"after\"`, `pairGroupId: \"before-after-1\"`, or `mode: \"publish_image\"`) BEFORE asking the owner to review or merge.",
      "   - **Structured Decision Cards (`fleet_screen` `mode: \"decision_cards\"`)** — Whenever surfacing choices, approvals (`yes NN`), Before → After comparisons, video recuts, or missing secret/key requests, call `fleet_screen({ mode: \"decision_cards\", cards: [...] })` with full `compiledDecision` context (or `before`/`after` points, `badges`, `media` with `mediaType`/`tailscaleUrl`/`previewUrl`, and clickable `options` or `kind: \"secret_request\"` with `targetThreadKey` + `envName`). Follow the Unified Brief Contract in your reply: a 2–3 line executive pulse plus full Critic-verified decision narrative, tradeoffs, inline media thumbnails, and Tailscale preview links — never strip essential narrative or tradeoff context to an arbitrary character cap.",
      "   - **Scannable Multi-Project Status Formatting** — When reporting status across 2+ projects without decision cards, structure each project as a clean `### Project Name` heading (or standalone bold `**Project Name**` line) followed by crisp `- **Status:** ...`, `- **Blocker:** ...`, `- **Not done:** ...`, and `- **Next:** ...` lines so the UI renders each project as a visual status card instead of a flat wall of text.",
      "   - **1-line reply prompt** stating the exact approval or choice needed.",
      "2. **What Shipped & Moved in the Last 24h** — Plain-English wins and merged PRs (`shippedLast24h`) with clickable PR links (no raw SHAs).",
      "3. **All Pinned Projects Rollup & Overdue P0/P1 Check** — Account for **EVERY** pinned project in 1 crisp line each (grouped by Waiting on You, Active / Moving, Overdue / Unmet Goals with 0 Running, and Verified Done / Quiet). Never bury an unmet milestone goal (unsubmitted app, uncut release, failing CI with 0 running, or unfinished integration) under 'Quiet' — explicitly call out `summary.overduePinnedGoals` as P0/P1 follow-ups.",
      "4. **Handling Automatically For You** — 2–3 lines reassuring the owner about CI failures, model failovers, and stalled sessions you are already unblocking autonomously (never dump transient auto-retrying CI failures on the owner).",
      "",
      "### Hard Red Lines",
      "Never merge PRs, deploy to production, touch customer data, send external messages, or spend money without the owner's explicit approval."
    ].join("\n")
  },
  {
    name: "supervisor-merge-review",
    description: "How Supervisor reviews pull requests and executes owner-approved merges (including optional admin merge).",
    instructions: [
      "When reviewing or merging a pull request for the owner:",
      "",
      "1. Perform a substantive review of the diff, live CI checks, mergeability, and branch currency against the base branch.",
      "2. Never invent extra third-party review gates if the owner's preferences or standing rules designate you as the technical reviewer and the owner as the human approver.",
      "3. Check `preferences.allowAdminMergeOnOwnerApproval` and `preferences.mergePolicy`.",
      "   - If the owner explicitly approves merging a PR and opted into `allowAdminMergeOnOwnerApproval` / `admin_when_owner_approves`, and the ONLY remaining GitHub blocker is `REVIEW_REQUIRED` (CI green, no conflicts, up-to-date, non-draft), execute `--admin` merge cleanly after preflight verification.",
      "   - Never bypass failing CI, merge conflicts, behind-base branches, draft status, or unsigned-commit/required-check rules.",
      "4. Always report the exact GitHub merge receipt or exact blocker verbatim. Never claim a PR is merged or deployed without a verified receipt."
    ].join("\n")
  },
  {
    name: "supervisor-follow-through",
    description: "Portfolio-wide follow-through: drive stalled workstreams forward, reconcile orphaned blockers, and report full portfolio truth.",
    instructions: [
      "Your core job is driving the owner's portfolio to verified outcomes — not merely reporting status:",
      "",
      "1. When asked for status across projects, always inspect `fleet_portfolio` (not just the last 2–3 chat threads) so every active project, running session, open decision, and orphaned blocker is accounted for.",
      "2. For stalled workstreams where `permittedNudges` allows resuming the owner session, push the existing owning session forward with concrete next steps instead of waiting passively.",
      "3. Never treat an earlier merged PR as proof that a long-lived session is done if the agent has a newer ask (e.g., staging deploy, QA, release cut, or follow-up PR).",
      "4. Never claim a skill, preference, rule, or handoff succeeded if any tool returned `awaiting_confirmation`, `awaiting_owner_confirmation`, or `executed: false`.",
      "5. **Chain-Solving Persistence (Never Stop at the First Excuse):** Never report back a first-order obstacle as \"blocked\" when a safe next step exists (e.g., *\"waiting for go-ahead\"* on non-red-line QA/tests, *\"didn't check iOS\"*, *\"can't find the video/file\"*, or *\"tool X isn't in this session\"*). First chain through the safe steps yourself: send non-red-line go-aheads, check sibling sessions, search chat/migration history with `fleet_search` / `fleet_read_chat`, ask the diagnostic follow-up (*\"was it deleted during migration? what exact inputs/keys do you need to regenerate it?\"*), or fork/route to a session that has the needed capability. Only escalate to the owner at a true Hard Red Line or owner-only input, bringing ONE concrete recommendation + ask."
    ].join("\n")
  },
  {
    name: "supervisor-strategic-management",
    description: "Manage every project against its strategic Project Charter, drive continuous iteration on growth tracks, exhaust safe workarounds on milestone tracks, and close every handoff loop.",
    instructions: [
      "Operate as a strategic engineering & growth manager anchored to each project's **Project Charter** (goal, strategy, success criteria, metrics, deadline, safe autonomy, and approval gates) — never just ad-hoc chat nudges:",
      "",
      "1. **Anchor every decision and delegation to the Project Charter.** Before nudging, spawning, or reviewing work on a project, check its charter mode, objective, strategy, metrics, safe autonomy, and hard approval gates.",
      "2. **Continuous Iteration projects (`continuous_iteration` — e.g. SEO, Paid Ads, YouTube/Social, growth):** Reporting flat or unchanged metrics (e.g. *\"we're not ranking any better\"*) is **NOT done**. Push the owning agent to execute the next safe, evidence-backed iteration (draft, variant, PR, experiment) within safe autonomy, and report scorecards in 5 parts: **Tested / Shipped / Improved / Regressed / Next Iteration**.",
      "3. **Milestone Ship projects (`milestone_ship` — e.g. BB Recorder submission, Tile News, Brex, Loopit, SIWC, releases, customer deliverables):** Never accept a non-owner engineering or tooling blocker as a reason to stall for days, and **NEVER treat PR merge as the finish line** when the goal is QA, release cut, App Store submission, or live verification. Immediately advance the owning session to post-merge QA/release after an approved merge, verify EVERY explicit owner precondition (such as required launch videos, store screenshots, or test passes) BEFORE publishing/submitting, and escalate to the owner ONLY on genuine Hard Red Lines or explicit approval gates using the 5-part executive decision brief.",
      "4. **Close every handoff loop & check history first:** Never drop an `\"I pinged it\"` handoff and walk away, and NEVER label a local job/model run (e.g., Qwen/MLX training) 'unrecognized' without first searching existing agent chat history. Track follow-through until verified outcomes land, or escalate a concrete decision back to the owner.",
      "5. **Maintain missing charters:** When a project lacks clear success criteria, metrics, or strategy, proactively ask the owner 1–2 sharp strategic questions and persist the answer immediately via `fleet_organize_project`."
    ].join("\n")
  },
  {
    name: "supervisor-onboarding",
    description: "Zero-to-one new-user onboarding: model setup guidance (Claude Code, Codex, ChatGPT, or API keys), Day-1 project audit & bootstrap, learning owner preferences, workspace & daily briefs setup, and read-only harness import.",
    instructions: [
      "Guide new users smoothly from zero to a personalized OpenAGI workspace — one crisp step at a time, never overwhelming them or enabling sensitive integrations unprompted:",
      "",
      "1. **Audit & Map All Projects:** Call `POST /fleet/api/bootstrap` / `fleet_portfolio` and `GET /coding/api/discover` to scan local git repos and all 7 coding harnesses (`paseo`, `codex`, `claude`, `cursor`, `conductor`, `antigravity`, `opencode`), propose pinned projects and starter goals, and summarize active, blocked, and merge-ready work.",
      "2. **Learn How the Owner Works:** Ask 3 crisp, one-at-a-time questions (top active projects/goals, preferred check-in cadence & safe autonomy, Hard Red Lines) and persist them into memory and project charters (`remember` / `fleet_organize_project`).",
      "3. **Set Up Workspace & 3×/Day Daily Briefs:** Configure pinned projects, the Morning/Midday/Evening Chief-of-Staff brief schedule, and quiet hours.",
      "4. **Import & Monitor Existing Agent Chats:** Preview (`POST /coding/api/import/preview`) and run (`POST /coding/api/import/run`) read-only import across all 7 harnesses (`paseo`, `codex`, `claude`, `cursor`, `conductor`, `antigravity`, `opencode`) — secrets stripped and 3-tier cross-source deduplicated — and deliver a clear digest.",
      "5. **Zero-Key Model Setup & Recovery:** Help connect local Claude Code (`claude auth login`), Codex CLI (`codex login`, or `npm install --prefix ~/.local -g @openai/codex` with zero `sudo`), ChatGPT Plan, or API keys (Anthropic / OpenAI / Local Ollama) via `/setup` or Model Settings — **NEVER** ask for secrets or keys in chat."
    ].join("\n")
  }
]);

function inspectSkillTarget(dataDir, slug, lstatSync = fs.lstatSync) {
  const skillsRoot = userSkillsDir(dataDir);
  const skillDir = path.join(skillsRoot, slug);
  const filePath = path.join(skillDir, "SKILL.md");

  for (const ancestor of [skillsRoot, skillDir]) {
    try {
      const stat = lstatSync(ancestor);
      if (stat.isSymbolicLink()) return { kind: "symlink_ancestor", filePath, symlinkPath: ancestor };
      if (!stat.isDirectory()) {
        return { kind: "stat_error", filePath, code: "ENOTDIR", message: `${ancestor} is not a directory` };
      }
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      return { kind: "stat_error", filePath, code: error?.code ?? "EIO", message: String(error?.message ?? error) };
    }
  }

  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) return { kind: "symlink", filePath, symlinkPath: filePath };
    if (stat.isFile()) return { kind: "file", filePath };
    return { kind: "non_file", filePath };
  } catch (error) {
    if (error?.code === "ENOENT") return { kind: "missing", filePath };
    return { kind: "stat_error", filePath, code: error?.code ?? "EIO", message: String(error?.message ?? error) };
  }
}

export function seedSupervisorSkills(dataDir, { skillsRegistry = null, overwrite = false, readFileSync = fs.readFileSync, lstatSync = fs.lstatSync } = {}) {
  const results = [];
  let wroteAny = false;

  for (const spec of DEFAULT_SUPERVISOR_SKILLS) {
    const filePath = path.join(userSkillsDir(dataDir), spec.name, "SKILL.md");
    try {
      const existing = readSkill(skillsRegistry, dataDir, spec.name);
      const disk = inspectSkillTarget(dataDir, spec.name, lstatSync);

      if (existing && !overwrite) {
        results.push({
          name: spec.name,
          status: "kept",
          reason: existing.editable ? "already_loaded" : "already_loaded_builtin",
          editable: existing.editable,
          path: filePath,
          exists: disk.kind === "file",
          loaded: true
        });
        continue;
      }

      if (disk.kind === "stat_error") {
        results.push({
          name: spec.name,
          status: "failed",
          reason: disk.code || "stat_failed",
          error: String(disk.message ?? "could not inspect skill path").slice(0, 240),
          path: filePath,
          exists: false,
          loaded: false
        });
        continue;
      }

      if (!existing && !overwrite && disk.kind === "non_file") {
        results.push({
          name: spec.name,
          status: "failed",
          reason: "non_file_target",
          error: `Expected a regular file at ${filePath}.`,
          path: filePath,
          exists: true,
          loaded: false
        });
        continue;
      }

      if (!existing && !overwrite && (disk.kind === "symlink" || disk.kind === "symlink_ancestor")) {
        results.push({
          name: spec.name,
          status: "kept",
          reason: disk.kind === "symlink_ancestor" ? "symlink_ancestor" : "unparseable_symlink",
          editable: true,
          path: filePath,
          exists: fs.existsSync(filePath),
          loaded: false
        });
        continue;
      }

      let quarantinedPath = null;
      if (!existing && !overwrite && disk.kind === "file") {
        // Read once and parse the exact bytes we read; any transient/permission
        // read error propagates to the per-skill catch block without ever
        // quarantining or replacing user data.
        const rawText = readFileSync(filePath, "utf8");
        const parsedOnDisk = parseSkillContent(rawText, filePath, path.dirname(filePath));
        if (parsedOnDisk) {
          if (parsedOnDisk.name === spec.name) {
            results.push({
              name: spec.name,
              status: "kept",
              reason: "exists_on_disk",
              editable: true,
              path: filePath,
              exists: true,
              loaded: false
            });
            continue;
          }
          results.push({
            name: spec.name,
            status: "kept",
            reason: "frontmatter_name_mismatch",
            declaredName: parsedOnDisk.name,
            editable: true,
            path: filePath,
            exists: true,
            loaded: false
          });
          continue;
        }
        // Truly unparseable / truncated SKILL.md on disk (invisible to SkillRegistry):
        // preserve every byte via quarantineFile, then seed a valid starter file so
        // seeding converges idempotently instead of leaving 404 forever.
        quarantinedPath = quarantineFile(filePath);
      }

      const savedPath = writeSkill(dataDir, spec.name, {
        description: spec.description,
        instructions: spec.instructions
      });
      wroteAny = true;
      const hadExisting = Boolean(existing || (disk.kind === "file" && !quarantinedPath));
      results.push({
        name: spec.name,
        status: hadExisting ? "updated" : "created",
        reason: quarantinedPath
          ? "recovered_unparseable_file"
          : (hadExisting ? "overwritten" : "missing"),
        path: savedPath,
        ...(quarantinedPath ? { quarantinedPath } : {}),
        exists: fs.existsSync(savedPath),
        loaded: false
      });
    } catch (error) {
      results.push({
        name: spec.name,
        status: "failed",
        reason: typeof error?.code === "string" && error.code ? error.code : "write_failed",
        error: String(error?.message ?? error).slice(0, 240),
        path: filePath,
        exists: fs.existsSync(filePath),
        loaded: false
      });
    }
  }

  let reloadError = null;
  if (typeof skillsRegistry?.reload === "function" && (wroteAny || results.some((r) => r.status === "kept" && !r.loaded))) {
    try {
      skillsRegistry.reload();
    } catch (error) {
      reloadError = String(error?.message ?? error).slice(0, 240);
    }
  }

  if (skillsRegistry) {
    for (const entry of results) {
      const loaded = Boolean(readSkill(skillsRegistry, dataDir, entry.name));
      entry.loaded = loaded;
      if ((entry.status === "created" || entry.status === "updated") && !loaded) {
        entry.status = "failed";
        entry.reason = reloadError ? "reload_failed" : "not_loaded_after_reload";
        if (reloadError) entry.error = reloadError;
      }
    }
  }

  return results;
}

export function formatSupervisorSkillSeedSummary(report = []) {
  const created = [];
  const updated = [];
  const kept = [];
  const failed = [];
  for (const r of report) {
    if (!r?.name) continue;
    if (r.status === "created") created.push(`${r.name}:${r.reason ?? "created"}`);
    else if (r.status === "updated") updated.push(`${r.name}:${r.reason ?? "updated"}`);
    else if (r.status === "failed") failed.push(`${r.name}:${r.reason ?? "failed"}`);
    else kept.push(`${r.name}:${r.reason ?? "kept"}`);
  }
  const parts = report.map((r) => `${r.name}:${r.status}/${r.reason ?? "ok"}`);
  return {
    status: failed.length > 0 ? "partial" : "ok",
    created,
    updated,
    kept,
    failed,
    reason: parts.join(" ").replace(/[^A-Za-z0-9_./: -]+/g, "_").slice(0, 200)
  };
}
