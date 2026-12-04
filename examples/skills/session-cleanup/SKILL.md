---
name: session-cleanup
description: "Audit finished or idle coding-agent chats (especially ones Supervisor created), run a customizable close-out verification checklist with each agent, and safely archive verified chats."
---

# Session Cleanup & Close-Out Verification

Use this optional skill when the owner asks to clean up finished coding-agent chats, or when finished/merged chats accumulate and you want to offer cleanup proactively.

## When to suggest cleanup intuitively

- Check `cleanupSummary` on `fleet_status` or call `fleet_cleanup_candidates`.
- When `suggestCleanup` is enabled and several finished/merged chats (especially `createdBySupervisor: true`) are sitting idle, concisely ask the owner:
  > *"You have N finished/merged chats (M that I created). Would you like me to run close-out checks and archive the ones that are ready?"*
- Never archive chats silently without owner consent or verified close-out.

## 4-Step Close-Out & Archive Workflow

1. **Discover candidates (`fleet_cleanup_candidates`)**
   - Call `fleet_cleanup_candidates` (use `onlyCreatedBySupervisor: true` when focusing on chats Supervisor spawned, or omit it to audit all idle/merged Paseo chats).
   - Review `closeoutChecklist` returned by the tool — this automatically includes the default checks plus any workspace-specific checks configured in `preferences.sessionCleanup.closeoutChecks`.

2. **Send close-out verification (`fleet_request_closeout`)**
   - For candidates whose `closeout.status` is `not_checked` (or stale due to new activity or an updated checklist), call `fleet_request_closeout` with their session `keys`.
   - Each agent is asked to verify every checklist item against live state (everything merged/complete, nothing remaining, plus any custom close-out requirements) and conclude with `CLOSEOUT_STATUS: READY_TO_ARCHIVE` or `CLOSEOUT_STATUS: NOT_READY`.

3. **Verify replies against live truth (`fleet_cleanup_candidates`)**
   - Once agents reply, re-check `fleet_cleanup_candidates`.
   - Agent claims are untrusted: `fleet_cleanup_candidates` cross-checks live GitHub PR state and flags `mismatch: "open_pr_remains"` if a PR is still open.
   - Keep any session open if it replied `NOT_READY`, reported remaining work/unverified custom checks, or still has an open PR.

4. **Archive verified chats (`fleet_archive_session`)**
   - Call `fleet_archive_session` (`action: "archive"`) only for sessions whose `closeout.status === "ready_to_archive"` and `mismatch === null`.
   - Report clearly:
     - **Archived:** exact titles/keys (noting they can be restored anytime via `fleet_archive_session` with `action: "unarchive"`).
     - **Kept open:** exact sessions that still have remaining work or pending close-out items.

## Customizing Close-Out Checks

Any owner can customize the close-out checklist for their own workspace without modifying OpenAGI source code:

- **Via chat (`fleet_preferences`):** Ask Supervisor to add, update, or remove items in `preferences.sessionCleanup.closeoutChecks` (for example, requiring a team artifact upload, changelog entry, or MCP sync before archiving).
- **Via editable skill override:** Create or edit `<dataDir>/skills/session-cleanup/SKILL.md` (or `<dataDir>/skills/supervisor-session-cleanup/SKILL.md` to keep cleanup guidance loaded on every Supervisor turn).

User request: {{input}}
