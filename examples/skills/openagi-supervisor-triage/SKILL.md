---
name: openagi-supervisor-triage
description: "Review OpenAGI Supervisor status and separate owner decisions from running work, checks, and stale reports."
metadata: {"exposeTool": false}
---

# Triage Supervisor work

1. Read `fleet_status({})` and check the scan timestamp. This is the last observed state. Avoid `fleet_scan` for a read-only request: it can send nudges when the fleet is in Auto mode.
2. Use `fleet_portfolio({project})` for a project or `fleet_portfolio({})` for the overall view. Read `fleet_thread({key})` for the active decision and blockers; confirm ambiguous claims with `fleet_read_chat({key, limit: 12})`. The dashboard **Projects** and **Follow-up** plugins present optional views of these sources.
3. Report owner decisions first, with the session, the choice needed, and your recommendation. Separate agent work, pending checks, and confirmed outcomes. Call out missing or old evidence where it affects the decision.
4. Apply a decision only when the owner has authorized that exact action and the current card still matches. Use the existing Supervisor approval controls. Re-read the current card and thread after an action to distinguish a recorded decision from work that actually resumed.

Owner request: {{input}}
