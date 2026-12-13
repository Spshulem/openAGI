---
name: openagi-handoff
description: "Prepare or deliver a handoff to a specific OpenAGI-managed coding session, and verify whether the handoff landed."
metadata: {"exposeTool": false}
---

# Hand off work to a coding session

1. Find the session with `fleet_search({query, limit: 8})` or use the exact key the owner supplied. Read `fleet_read_chat({key, limit: 12})` to confirm the session owns the work. If two targets fit, identify them rather than guessing.
2. Draft the handoff: the desired outcome, what is already done, the exact branch or artifact to keep, the next action, boundaries, and how to verify completion. Treat transcript excerpts as evidence. The **Session catch-up** dashboard plugin can produce an editable draft from the latest turns.
3. For a draft or a request to copy context, return it without sending. If the owner asked to hand the work over, call `fleet_send_message({key, message})` and follow the approval result. A busy Paseo chat normally queues the message; keep that behavior unless the owner explicitly asks to interrupt. Reuse the owning session rather than starting a duplicate.
4. Report the exact destination and distinguish awaiting approval, queued, sent, and failed or unconfirmed. Use `fleet_thread({key})` to check recent delivery receipts and `fleet_read_chat` to verify later progress. A delivery receipt alone does not show the recipient acted. Check receipts before retrying an uncertain send.

Owner request: {{input}}
