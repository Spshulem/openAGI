# Supervisor analytics verification

Open **Supervisor → Analytics**, or go to `/fleet/analytics`. The screenshots use made-up data in a temporary local server.

- [Desktop, 30 days](supervisor-analytics/desktop-light.png)
- [Desktop, dark, 7 days](supervisor-analytics/desktop-dark.png)
- [Drill-down to stalled PRs](supervisor-analytics/drilldown.png)
- [Trend tooltip and the hatched area before logging began](supervisor-analytics/tooltip.png)
- [Phone width](supervisor-analytics/phone.png)

## What each number means

| Number | Definition |
| --- | --- |
| Pull requests | Every PR the Supervisor saw that is open now or had activity in the window, whoever opened it. The tile also says how many a session, decision card or goal names. |
| Merged, closed | GitHub's own state and time for those PRs. |
| Stalled | Open, with no push, update or activity in its own session for 3 days. A session that only mentions a PR is linked to it but does not count as activity. An open PR that GitHub has not confirmed for more than 3 days shows as "State not known". |
| Verified | Goals the Supervisor or the owner confirmed. A finished turn is not enough. |
| Stuck | Goals waiting on the owner or blocked. One the session replaced, or whose record is gone, shows as "Replaced or dropped" instead. |
| Decisions | Needs You cards by how each one ended. Tool-call approvals are a separate table, read from the answering server's receipts. |
| Sessions | Every session the Supervisor sees, once each, on the day it was last active. |
| Tokens | Counts reported in Claude and Codex transcripts on the fleet computer. |
| OpenAGI's own API calls | The budget meter's reported tokens at the configured rates. |

## What is not recorded

The page says so next to each affected number and never fills a gap with an estimate.

- PRs, cards, nudges, handoffs and goals were kept only in stores that trim old rows. The Supervisor now also writes `fleet/analytics-log.jsonl` at the end of each scan and keeps it for 100 days. The first scan copies in what those stores still hold; days before it are marked incomplete.
- Tokens are counted from the first meter pass after the update. Existing transcripts are skipped to their end, not counted.
- Open PRs are listed for the six busiest repositories, up to 40 each. PRs named by a session, card or goal are read wherever they are.
- Tokens from other computers and other agents are not counted.
- Coding sessions run on subscriptions and report no dollar amount, so their cost shows as "Not recorded".

The log holds keys, titles, states and times. It does not hold message text.

## Checks

`test/supervisor-analytics.test.js` covers the log, the token meter, the summary, filters, drill-down lists and the HTTP route. `test/fleet-supervisor.test.js` covers the write at the end of a scan.

In Chromium: the 7, 30 and 90 day views, project and repository filters, picking a bar, Show more, the breakdown tabs, light and dark, and 390 px width.

A preview on BuildBot3 ran one real scan with an isolated data folder, observe mode and read-only commands: Claude and Codex sessions plus GitHub, with Paseo and other sources off. It logged sessions and PRs without errors and sent nothing. A second server process then read that report over HTTP, and every clickable number and bar matched the list it opens at 7, 30 and 90 days.

Not checked: the installed service, Paseo sessions in a live scan, and the paired-computer connection itself (the preview used plain HTTP in its place).
