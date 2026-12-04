---
id: unblock-dependency
cooldown_min: 15
max_attempts: 1
ask: "{label} blocked on {snag}. Unblock?"
---
You stopped on an external or cross-session blocker ({snag}). Re-check whether the blocking dependency has cleared or can be unblocked via safe, documented paths:
- Check the current status of the blocking branch, PR, CI check, or shared infrastructure.
- Never bypass IAM, auth, security, or production approval boundaries.
- If an operator or owner step is still required, reply with `Blocked on: <exact minimal owner step>` in one line so OpenAGI alerts the owner immediately; otherwise continue the task to completion.
