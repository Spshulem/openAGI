---
name: openagi-help
description: "Diagnose OpenAGI setup, host pairing, model visibility, chat freshness and failed deliveries from live evidence."
metadata: {"exposeTool": false}
---

# Diagnose OpenAGI

Identify the affected client version and host. Separate UI, local daemon, paired main, worker and provider. Check fleet_status scan timestamps and sources, fleet_workspaces inventory, fleet_session_settings for the affected key, and fleet_thread for recent deliveries. A healthy daemon alone cannot prove installed UI, account quota, model selection or a resumed session. Use openagi-recovery for stalled work.

On a host with owner access, openagi status and the authenticated dashboard show the local daemon; compare Nodes, Model settings, Load Balancer and Supervisor on the intended main. Use openagi coding import --dry-run for a preview only. Do not request credentials, change permissions, restart services or turn on billed fallback during diagnosis. Report the failing layer, last known success, concrete next safe step, and evidence that would prove recovery.

Owner request: {{input}}
