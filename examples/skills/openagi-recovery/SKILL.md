---
name: openagi-recovery
description: "Reconcile requests, owners, projects and missed handoffs after a restart or provider outage. Separate live monitoring from verified recovery."
metadata: {"exposeTool": false}
---

# Reconcile work after an outage

1. Read fleet_status: last successful scan, mode, source errors, current workers, and observed statuses. Observe does not automatically resume work. Compare fleet_workspaces, fleet_session_lifecycle and fleet_portfolio with fleet_requests, fleet_active_work and list_goals. Follow every available page. Report missing sources and empty ledgers separately. A new empty hub cannot establish old instructions, dismissals or completion.
2. For each stopped, provider-blocked or unassigned item, resolve the exact session and workspace with fleet_thread, fleet_read_chat and fleet_session_settings. Check related PRs with fleet_pr_audit. Match the actual owner's scope, latest correction, stop rules, output, delivery receipt, existing successor and acceptance evidence. Group aliases and duplicates. A merge is not evidence for a broader rollout or QA goal.
3. Reconcile explicitly requested tracking with fleet_track_work after checking for existing records. Preserve original scope, criteria, check cadence and any hold. Do not create a send, retry or approval just to fill a gap. For authorized recovery, use the existing owner's bounded retry path only with evidence the previous attempt never executed. Never restart busy writers, unverified handoffs, unknown deliveries, held or approval-pending work. Do not replay prior prompts or create duplicate agents or schedules.
4. Confirm a new turn or actual progress and verify every outcome independently. List the goal, last result, next action and check time for unresolved work. Ask the owner only for a concrete decision, missing access or a required checkpoint.

Owner request: {{input}}
