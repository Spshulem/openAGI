---
name: openagi-operations
description: "Operate OpenAGI projects, workspaces, sessions, approvals, agent settings, and checks. Use for coordination without requiring Paseo."
metadata: {"exposeTool": false}
---

# Coordinate work

Read fleet_status, fleet_workspaces, fleet_hierarchy and fleet_search before choosing a target. Verify exact host, path, writer, latest relevant owner request, pending permissions, active queues and existing outcome with fleet_thread and fleet_read_chat. Use fleet_session_settings to discover available options. Honor the selected provider, model, effort, permission constraints and subscription boundary; never invent a profile or assume a fallback is free.

Read the relevant skill with read_skill: openagi-relay for a result between existing sessions, openagi-handoff for an assignment, openagi-background-agent for a new worker, openagi-advisor or openagi-committee for analysis, openagi-recovery for outages. Preserve the owner's scope and use existing approval gates. For a new native task use fleet_start_session with location: "openagi" and a verified workspace. Never assume a worktree exists without a returned path. Use fleet_track_work for authorized outcomes with explicit doneCriteria and owner key; inspect fleet_active_work before adding. Verify the actual deliverable before declaring completion.

Use list_cron_jobs for scheduled work. For an explicitly requested reminder use schedule_message once, after checking existing triggers and their owners. Never duplicate a Paseo trigger. Inspect fleet_pr_audit for PR checks and fleet_requests for request receipts. Do not treat a proposed action, partial page or accepted send as success.

Owner request: {{input}}
