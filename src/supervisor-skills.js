// Default user-editable Supervisor procedure skills.
//
// Any user (or the Supervisor itself when the user updates their workflow) can
// edit these SKILL.md files under ~/.openagi/skills/supervisor-*/SKILL.md.
// Seeding is strictly non-destructive by default (overwrite=false): existing
// user-edited skills are never clobbered.

import fs from "node:fs";
import path from "node:path";
import { readSkill, userSkillsDir, writeSkill } from "./skill-files.js";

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
  }
]);

export function seedSupervisorSkills(dataDir, { skillsRegistry = null, overwrite = false } = {}) {
  const results = [];
  for (const spec of DEFAULT_SUPERVISOR_SKILLS) {
    const filePath = path.join(userSkillsDir(dataDir), spec.name, "SKILL.md");
    const existing = readSkill(skillsRegistry, dataDir, spec.name);
    const existsOnDisk = fs.existsSync(filePath);
    if ((existing || existsOnDisk) && !overwrite) {
      results.push({ name: spec.name, status: "kept", editable: existing ? existing.editable : true });
      continue;
    }
    const savedPath = writeSkill(dataDir, spec.name, {
      description: spec.description,
      instructions: spec.instructions
    });
    results.push({
      name: spec.name,
      status: (existing || existsOnDisk) ? "updated" : "created",
      path: savedPath,
      exists: fs.existsSync(savedPath)
    });
  }
  if (typeof skillsRegistry?.reload === "function") {
    skillsRegistry.reload();
  }
  return results;
}
