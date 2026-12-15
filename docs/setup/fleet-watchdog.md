# Fleet Watchdog and daily accountability

Run the watchdog as a separate OS job once a minute, as the same user that
owns the OpenAGI data directory. It works while the OpenAGI daemon or its
Supervisor is stopped or stuck. It reads the runtime's persisted records and
writes only to `<data-dir>/fleet-watchdog/`.

```sh
node scripts/fleet-watchdog.mjs --data-dir /absolute/path/to/openagi-data --scope all
```

Use `--scope all` when the Supervisor and the brief scheduler run on one
computer. If they run on separate computers, use `--scope fleet` on the
Supervisor computer and `--scope hub` on the main computer. Both jobs must use
the data directory of their local daemon and the same host timezone as that
daemon. Source installs typically use `~/.openagi`; the macOS app uses
`~/Library/Application Support/OpenAGI`. Run one scheduler per directory.

Add `--check` to print the current findings without writing a report or
running the recovery probe. Exit codes: 0 for a completed check, 1 for a
watchdog execution or persistence failure, and 2 when `--check` finds issues.

## Run it independently

On Linux, create `openagi-watchdog.service` alongside the existing OpenAGI
unit. Replace the paths and scope. For a system service set the same
`User=` and `Group=` as the daemon; omit these for a user service.

```ini
[Unit]
Description=OpenAGI Fleet Watchdog

[Service]
Type=oneshot
ExecStart=/usr/bin/node /opt/openagi/scripts/fleet-watchdog.mjs --data-dir /var/lib/openagi --scope all
TimeoutStartSec=40
NoNewPrivileges=true
StandardOutput=null
```

Create `openagi-watchdog.timer` in the same directory and enable that timer
with systemctl (use `systemctl --user` for a user service):

```ini
[Unit]
Description=Check OpenAGI once a minute

[Timer]
OnCalendar=*-*-* *:*:00
AccuracySec=5s
Persistent=true

[Install]
WantedBy=timers.target
```

On macOS, use a separate LaunchAgent with label `app.openagi.watchdog`,
`RunAtLoad` true, and `StartInterval` 60. Set `ProgramArguments` in this
order: absolute Node binary, absolute path to `scripts/fleet-watchdog.mjs`,
`--data-dir`, the entire data directory as **one** argument, `--scope`, and the
scope for that computer. The macOS app bundles Node in
`OpenAGI.app/Contents/Resources/node/bin/node` and the script in
`OpenAGI.app/Contents/Resources/openAGI/scripts/`. The watchdog job must stay
independent of the daemon's service or launch agent.

For an optional Paseo source refresh, set `OPENAGI_FLEET_PASEO=1` in the
watchdog job's environment. Use the daemon's existing loopback Paseo settings
if it overrides the default. The refresh lists at most 50 local agents, with
a seven-second read deadline. It never opens a remote peer or resumes a
history stream.

## Read the result

Open `/fleet/api/accountability` on the signed-in OpenAGI portal. It returns
the local computer's latest report without triggering a check. On a split
installation, read that endpoint on each computer. Without a working portal
the same information is in `fleet-watchdog/latest.json`. A report older than
five minutes is marked stale by the endpoint; a missing report means the
independent job has not published one.

The checks distinguish a stale or corrupt snapshot, failed snapshot sources,
a scan that failed, a scan still running past its window, and a stopped or
unreachable Supervisor pulse. `overdueWorkChecks` lists missed periodic or
explicit checkpoints on open, unverified work, even if no one-shot recheck
was scheduled. `quietRunningWork` flags sessions still marked running with
no observed activity or progress for the item's cadence. Neither signal
replays a message or confirms a live approval. The checks also flag pending Active Work rechecks,
unsettled follow-through watches, and recently closed watches whose expected
verification notice lacks an exact persisted receipt. The queue checks cover
old owner messages, handoffs past their retry or expiry window, unconfirmed
handoffs, undelivered replies, expired agent task leases, and tasks marked
in progress for a week without evidence of a lease.

`coverage` counts stopped and infrastructure-blocked sessions separately from
ongoing checks. `interruptedWithoutFollowUp` means there is no exact active
watch or scheduled work check for at least one of those records. A recovery
attempt, its predecessor and a merged PR can all describe the same job.
Inspect the source request and delivery receipts before deciding what remains.
`noProjectGoalsObserved` and `noOwnerRequestsObserved` indicate missing local
evidence, not permission to start over. A fleet-only worker doesn't have to
hold the hub's request ledger. Observe mode never proves execution.

History sync checkpoints each available source under `coding/history-sync.json`.
The first scan covers 20 minutes. After an outage it overlaps the previous
successful scan by five minutes, up to nine days. For an older gap or a lost
data directory, preview the import explicitly. Sync never promotes a linked
chat or takes ownership of a schedule.

For each configured daily brief slot, the watchdog checks the exact automatic
run's persisted receipt. A successful cron status or a manual run is
insufficient. Transport confirmation means the configured transport accepted
the result; portal delivery means the referenced outreach item is still on
disk. Neither proves a person read it. Existing jobs gain receipts on their
next automatic run. A provider failure, a missed slot, late delivery, and a
successful run without verified delivery are distinct findings.

A missed scan triggers a bounded independent source refresh: metadata for
OpenAGI's native chats and, if configured, the local Paseo inventory. The
watchdog takes at most two attempts for the same missing or stale snapshot,
at least 30 minutes apart, and persists its claim before probing. The
separate receipt preserves what it could see. The main snapshot remains
stale until the Supervisor itself writes a new one. The watchdog does not
replay jobs, close watches, drain queues, or send brief or agent messages.

After 00:30 in the daemon's timezone, the job writes the preceding day's
accountability report to `fleet-watchdog/daily/YYYY-MM-DD.json`. It includes
the observations the watchdog actually made, their coverage and issue counts,
and the scheduled brief evidence that exists. An unobserved day is not an
all-clear, and the report cannot reconstruct gaps during which neither the
watchdog nor the runtime recorded evidence.
