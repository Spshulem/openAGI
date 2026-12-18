---
name: openagi-project-auditor
description: "Run an explicit, structured project or fleet audit with bounded retrieval, current portfolio state, and evidence-backed gaps."
createdBy: openagi
metadata: {"exposeTool": false}
---

# OpenAGI Project Auditor

Use this skill only when the owner asks for an audit, full status review, project sweep, or current fleet verification.

1. Call `fleet_status` first to read the last completed scan and its freshness. Do not assume a running scan is complete.
2. Call `fleet_portfolio` with the requested project filter and page through `nextCursor` when present. Use `fleet_workspaces` only for the named project or when ownership is unclear.
3. Call `fleet_requests` with `action: "list"` for the relevant project and status. Keep the result bounded.
4. Use bounded `fleet_search` for each important unresolved theme or request, then `fleet_read_chat` only for the exact sessions needed to verify outcomes, blockers, or receipts. Use `search_sessions` when the evidence is in OpenAGI chat history.
5. Run `fleet_scan` only when the owner explicitly requested a fresh live scan. If it is already running, report that fact and use the last completed snapshot rather than racing it.
6. Separate findings into: verified done, moving forward, blocked on infrastructure/provider, needs owner, and unverified. Cite the exact evidence and do not infer completion from an agent's optimistic wording.

Never send messages, approve cards, change session settings, merge, deploy, publish, or spend money as part of a read-only audit unless the owner separately instructs that action.

Audit request: {{input}}
