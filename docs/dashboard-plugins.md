# Dashboard plugins

Open **Plugins** in the OpenAGI web dashboard and turn on the views you want.
The three built-in plugins start off. Enabling one adds a link in the dashboard
sidebar. Each setting is saved on that OpenAGI daemon and takes effect without
a restart. Open Plugins again to turn it off.

| Plugin | What it adds |
| --- | --- |
| Projects | A portfolio of goals, pinned initiatives, running agents, checks and decisions. |
| Follow-up | Open coding-agent decisions in Supervisor priority order, with a project filter and links to review the original decisions. |
| Session catch-up | Recent messages and status from a selected coding session, formatted as an editable handoff you can copy. |

Supervisor, approvals, project data, coding sessions and schedules stay in
place when you turn a plugin off. The views use existing Supervisor data.
Enabling a plugin does not install code, launch agents or change approvals.
Session catch-up does not send the draft. Review any excerpts before sharing.

## Moving agent workflows from Paseo

These skills are independent of the optional views. Find them in **Tools &
advanced → Skills**, or ask Supervisor to use one by name. The agent can use
`list_skills`, `read_skill` and `run_skill` without an extra tool per skill.

| Paseo workflow | OpenAGI skill | What to ask for |
| --- | --- | --- |
| Manage work across agents | [Operations](../examples/skills/openagi-operations/SKILL.md) and [Supervisor triage](../examples/skills/openagi-supervisor-triage/SKILL.md) | Find the workspace, owner, status and actual decision. |
| Cross-agent message | [Relay](../examples/skills/openagi-relay/SKILL.md) | “Draft the QA agent's latest finding for the implementation agent. Don't send.” |
| Handoff or new agent | [Handoff](../examples/skills/openagi-handoff/SKILL.md) and [Background agent](../examples/skills/openagi-background-agent/SKILL.md) | Pass scope, constraints, evidence and completion criteria to the right worker. |
| Advisor | [Advisor](../examples/skills/openagi-advisor/SKILL.md) | Get a single read-only opinion. |
| Committee | [Committee](../examples/skills/openagi-committee/SKILL.md) | Ask two isolated reviewers to investigate and challenge a plan. |
| Help | [Help](../examples/skills/openagi-help/SKILL.md) | Check the active host, model catalog and paired devices. |
| Plugin development | [Plugin](../examples/skills/openagi-plugin/SKILL.md) | Choose a dashboard extension, skill or MCP integration. |
| Recover interrupted work | [Recovery](../examples/skills/openagi-recovery/SKILL.md) | “Compare the original goal, delivery receipts and current work. Do not replay messages.” |

Supervisor mediates a relay. `fleet_read_chat({key, handoffTo})` drafts a
quoted excerpt and returns a reference plus recent destination receipts.
It doesn't send. Confirm the exact destination and scope before using the
ordinary approval and delivery path. A queued message is not an answer.
This does not grant shell workers unrestricted peer access.

`run_subagent({task, committee: true})` uses two of the three slots and the
same configured provider and budget. It defaults to no tools. One failed
review returns a partial result. It does not guarantee different models.
Paseo's plugin format, profiles, terminal and workspace script commands are
not portable skills. Use the target host's available tools and settings.
