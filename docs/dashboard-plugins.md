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

OpenAGI also bundles four local skills under **Tools & advanced → Skills**:
[handoff](../examples/skills/openagi-handoff/SKILL.md),
[background agent](../examples/skills/openagi-background-agent/SKILL.md),
[Supervisor triage](../examples/skills/openagi-supervisor-triage/SKILL.md),
and [advisor](../examples/skills/openagi-advisor/SKILL.md).
The skills use OpenAGI's registered tools and are available independently of
whether the dashboard views are on. In chat, the agent can find them with
`list_skills` and run them by name with `run_skill`.
