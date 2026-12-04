# Supervisor activity verification

Open **Computer history** (the Activity tab) and look for **Supervisor activity** below capture status. The existing history search, pagination and capture controls are still available. The screenshots use generated data in a temporary local daemon. Fresh browser QA was rerun on BuildBot3 at exact head `43c4c163` after merging the latest `main`:

- [Desktop: summary, expanded PR link, and computer history](supervisor-activity/desktop.png)
- [Narrow layout: Supervisor activity](supervisor-activity/narrow.png)

| Measure | Evidence and scope |
| --- | --- |
| Message auto-approval | Counts durable approved direct sends and replies to coding sessions. The denominator includes recorded approvals and explicit denials in that message scope. System cancellations, pending actions, permission clicks, and dispatches are excluded. The gate records whether standing approval or the owner authorized a call; old receipts with explicit category authority are counted as automatic, while ambiguous receipts make the displayed share a lower bound or unavailable. Delivery at decision time is reported separately. |
| Action categories | Ranks automatic approval receipts across tool categories. A broad category such as Session messaging includes some actions outside the message rate, such as routing. |
| Waiting and decision latency | Longest wait is the oldest visible open Supervisor decision or pending tool approval, including items older than the reporting window. Expired and snoozed items are excluded. The separate median and nearest-rank p95 use timed owner decisions on queued tool approvals (creation to approval claim or denial); they exclude direct and automatic authorizations. |
| Coding sessions | One per distinct session in the latest fleet snapshot. The running count needs live running evidence. Blocked, idle, and other sessions are separate, and stale or failed sources are not counted as current. |
| Verified PR merges | Uses GitHub’s reported `mergedAt` in the terminal PR ledger. It deduplicates case-insensitive repository and PR number, groups into UTC days or Monday weeks, and links to the PR. Inferred timestamps and PR claims from chat do not count. The ledger keeps at most 600 entries for 30 days after verification; mirrored coverage can be smaller. This is Supervisor’s observed merge history. |

The date selector defaults to the last 7 rolling days and can cover 30 days. The project filter uses available session, PR and project links; records without project evidence remain in All projects. Each source has separate coverage and timestamps. Refresh reads local receipts and already cached fleet evidence.

Automated checks in `test/supervisor-activity.test.js` exercise the tool approval gate and persisted receipts, legacy ambiguity, project filtering, rolling time windows, PR identity and UTC bucketing, expired or snoozed waits, partial or stale snapshots, and the authenticated read-only HTTP endpoint. The endpoint test compares the journal and fleet state before and after GET and rejects POST.

Chromium verification checked the 7 and 30 day views, project filtering, day and week groups, a PR link and the waiting item drill-down, narrow layout at 390 pixels, and the existing computer history search. Staling the fleet and failing the summary request left history usable.

For owner review, check the default view, switch to a project and 30 days, open the longest waiting decision, and return to search Computer history. The example fixture reports 3 of 6 messages auto-approved (50%) and four cached PR merges in the default window.
