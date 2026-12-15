---
name: openagi-committee
description: "Get two independent, read-only reviews of a decision, root cause, or plan. Compare the evidence and explain disagreement."
metadata: {"exposeTool": false}
---

# Review a decision

1. Frame one question and a self-contained brief (at most 4,000 characters). Include constraints, alternatives, evidence and the decision needed. Remove credentials and irrelevant private data. For a requested skill, read_skill first, then include only its applicable analysis instructions. Never forward permissions.
2. If run_subagent advertises committee, call run_subagent({task: brief, committee: true, tools: []}) once. Otherwise use two separate run_subagent calls with tools: [], one to investigate the cause and one to challenge assumptions and propose tests. They wait for their replies. Do not send messages or start coding sessions. Both use the configured provider and shared budget, not necessarily different models. If distinct providers are required and unavailable, say so before running.
3. Verify the claims independently. Report each recommendation, strongest counterexample, agreement, disagreement, and what would settle it. If either reviewer fails, report partial evidence and do not claim consensus. This request confers no authority to implement.

Owner request: {{input}}
