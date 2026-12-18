---
name: openagi-session-recovery
description: "Diagnose a slow, failed, missing, or stalled agent session without replaying work or creating duplicates."
createdBy: openagi
metadata: {"exposeTool": false}
---

# OpenAGI Session Recovery

Use this skill when a session timed out, disappeared, stopped responding, lost live updates, selected the wrong model, or appears to have dropped work.

1. Use `fleet_search` or `search_sessions` with the session title, project, request text, and likely error. Do not start a replacement session yet.
2. Read the exact match with `fleet_read_chat` using a bounded recent tail.
3. Inspect `fleet_thread` and `fleet_session_settings` for live status, active turn, model, reasoning effort, service tier, permissions, and pending approvals.
4. Distinguish: provider timeout, lost client stream, active long-running turn, pending approval, unavailable model, host outage, and completed work with missing notification.
5. Preserve active writers. Never resend the user's request or start a duplicate while the original is running, queued, leased, approval-pending, or otherwise non-dormant.
6. Only after the exact session is terminal and the owner explicitly asks to continue may you use the existing session's safe continuation path. Report the receipt and last verified outcome.

Recovery request: {{input}}
