---
name: openagi-context-navigator
description: "Answer targeted questions by retrieving only the relevant conversation, project, session, or memory evidence."
createdBy: openagi
metadata: {"exposeTool": true}
---

# OpenAGI Context Navigator

Use this skill for a normal question about something previously discussed, a project, a session, a request, a decision, an artifact, or a delivery receipt.

1. Start with `context_search` using the owner's words. Choose `scope: "fleet"` for coding sessions and project work, `scope: "conversation"` for OpenAGI chat history, `scope: "memory"` for saved preferences, or `scope: "all"` when the source is unclear.
2. Keep the search indexed and bounded. Do not call `fleet_scan`, `fleet_portfolio`, or a broad audit tool for a direct lookup.
3. If a result has an exact fleet key, call `context_read` with a small limit (usually 8–12) to verify the latest evidence. Read only the relevant session tail.
4. Answer from the retrieved evidence. Say when the evidence is missing, stale, or ambiguous. Do not turn an unverified transcript statement into a completion claim.
5. Return a short answer with the source session/project and the next concrete action when one exists. Do not paste raw tool output or the full transcript.

For questions such as “where is the sales video?”, search for the video name, voice recording, upload, submission, receipt, and project name. Verify an artifact or receipt before saying it was uploaded or submitted.

User question: {{input}}
