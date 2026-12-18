---
name: openagi-context-navigator
description: "Answer targeted questions by retrieving only the relevant conversation, project, session, or memory evidence."
createdBy: openagi
metadata: {"exposeTool": false}
---

# OpenAGI Context Navigator

Use this skill for a normal question about something previously discussed, a project, a session, a request, a decision, an artifact, or a delivery receipt.

1. Start with the narrowest existing retrieval tool using the owner's words: `search_sessions` for OpenAGI chat history, `fleet_search` for coding sessions and project work, or `recall` for saved preferences. Use more than one only when the source is unclear.
2. Keep the search indexed and bounded. Do not call `fleet_scan`, `fleet_portfolio`, or a broad audit tool for a direct lookup.
3. If `fleet_search` returns an exact key, call `fleet_read_chat` with a small limit (usually 8–12) to verify the latest evidence. Read only the relevant session tail.
4. Answer from the retrieved evidence. Say when the evidence is missing, stale, or ambiguous. Do not turn an unverified transcript statement into a completion claim.
5. Return a short answer with the source session/project and the next concrete action when one exists. Do not paste raw tool output or the full transcript.

For questions such as “where is the sales video?”, search for the video name, voice recording, upload, submission, receipt, and project name. Verify an artifact or receipt before saying it was uploaded or submitted.

User question: {{input}}
