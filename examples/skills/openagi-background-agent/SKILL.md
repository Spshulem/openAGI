---
name: openagi-background-agent
description: "Start a coding task that can continue in its own OpenAGI session, or arrange a future status check at the owner's request."
metadata: {"exposeTool": false}
---

# Start a background coding task

1. Identify the project or workspace, the deliverable, and a verifiable stopping point. Search for an existing session with `fleet_search({query, limit: 8})`. If one owns the task, use the handoff workflow. For a new task or an explicitly requested separate worker, use `fleet_start_session({workspace, prompt})`; use `fromThreadKey` to match a known host and directory or `forceNew: true` for explicitly separate work. For project-level routing that can reuse or create a matching session, use `fleet_dispatch_goal({project, goal})` instead. Do not call both launch tools for the same request.
2. Put the scope, working directory or branch if known, permissions, and acceptance evidence in the task. Keep the normal permission mode. Honor the returned approval state and keep the returned session key. When a launch result is uncertain, look for the session before attempting another launch.
3. Read progress with `fleet_read_chat({key, limit: 12})`. If the owner asks for a later check, call `schedule_message({prompt, delaySeconds})` for a one-time check (at least 30 seconds). For explicitly recurring checks use `dailyAt` and optional `days`, or `intervalSeconds` (at least 300 seconds). Put the session key and evidence to check in the prompt. Report the schedule ID and next run time. A schedule is separate from the coding session.
4. For bounded analysis that should finish before answering the current request, use the advisor workflow with `run_subagent` instead. That tool waits in the current turn.

Owner request: {{input}}
