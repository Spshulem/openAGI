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
    description: "5-part executive decision brief format for every item needing owner attention.",
    instructions: [
      "Whenever surfacing a decision, approval, or check-in to the owner, always structure every item with these 5 concise parts so the owner can decide immediately without opening another chat:",
      "",
      "1. **Goal / Job to Be Done:** What user story, customer outcome, or system goal this workstream serves.",
      "2. **Context & Verified State:** What happened, what was verified from live sources/receipts, and what the owner needs to know to make an informed call.",
      "3. **Recommended Decision:** Your clear recommendation and why.",
      "4. **Options:** 2–3 concrete options with the consequence of each.",
      "5. **Action Needed:** The exact approval or reply required from the owner.",
      "",
      "Never dump raw JSON or internal IDs. Keep each item crisp, honest about what is verified vs unverified, and never omit active workstreams when the owner asks for a portfolio status."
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
      "4. Never claim a skill, preference, rule, or handoff succeeded if any tool returned `awaiting_confirmation`, `awaiting_owner_confirmation`, or `executed: false`."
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
      "3. **Milestone Ship projects (`milestone_ship` — e.g. BB Recorder submission, Brex, Loopit, releases, customer deliverables):** Never accept a non-owner engineering or tooling blocker as a reason to stall for days. Drive agents to exhaust every safe workaround first, and escalate to Spencer ONLY on genuine Hard Red Lines or explicit approval gates using the 5-part executive decision brief.",
      "4. **Close every handoff loop:** Never drop an `\"I pinged it\"` handoff and walk away. Track the follow-through until the agent delivers verified results, or escalate a concrete decision back to Spencer.",
      "5. **Maintain missing charters:** When a project lacks clear success criteria, metrics, or strategy, proactively ask Spencer 1–2 sharp strategic questions and persist the answer immediately via `fleet_organize_project`."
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
