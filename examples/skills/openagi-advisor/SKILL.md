---
name: openagi-advisor
description: "Ask a read-only OpenAGI subagent for a bounded second opinion, then reconcile its findings without delegating implementation."
metadata: {"exposeTool": false}
---

# Get a second opinion

1. Frame one decision or hypothesis with the available evidence, the limits of the task, and the questions the advisor should answer. Do not pass credentials or unrelated private context.
2. Call `run_subagent({task, tools: []})` if the evidence in the prompt is sufficient. Otherwise pass a small allowlist of existing tools that the parent can use and that are declared read-only; the runtime rejects tools with side effects. The child waits in the current turn, uses the same model budget, and cannot send messages or start more subagents. If the tool is unavailable, explain that no independent review ran.
3. Ask for a recommendation, the strongest objection, and what evidence could change the recommendation. Verify material claims against the source. Report where your assessment agrees or differs and why. Treat the output as advice; the user has not authorized implementation by asking for an advisor.

Owner request: {{input}}
