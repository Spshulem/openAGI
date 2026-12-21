# Fleet supervisor

Watches every recent Codex, Claude Code, Conductor, Antigravity, and GitHub Copilot coding thread on this Mac.
Judges each PR from GitHub and BuildBot3, not from the agent's "done".
Nudges stuck threads with your own wording. Asks you only for real decisions.

- Page: `/fleet` on the local daemon (phone-sized, same login as the dashboard).
  Also linked as **Fleet** in the dashboard header.
- Sections: **Needs you** (questions with buttons), **Doing** (nudges planned,
  proposed, sent), **Infra** (BuildBot3 gate, queue, oldest run, codex-lb,
  laptop verify), **Fleet** (every thread by state).
- Needs-you questions also land in the local outreach feed.

## Try it

1. Dry run from a terminal. Reads only, sends nothing:

   ```sh
   ~/.nvm/versions/node/v22.21.1/bin/node scripts/fleet-scan.mjs
   ```

   Add `--json` for raw output. `--no-bb3` / `--no-github` skip those probes.

2. See the page on a throwaway dev server. Spare port, temp data dir, so the real
   `~/.openagi` is untouched:

   ```sh
   PORT=43311 OPENAGI_DATA_DIR="$(mktemp -d)" \
     ~/.nvm/versions/node/v22.21.1/bin/node examples/hosted-server.js
   ```

   Open http://127.0.0.1:43311/fleet and tap **Scan now**.
   The supervisor still reads the real `~/.codex`, `~/.claude`, and Conductor DB
   (read-only). Mode starts as `observe`.

3. Turn it on in the app daemon. Add to `~/.openagi/.env`, then restart OpenAGI:

   ```sh
   OPENAGI_FLEET_SUPERVISOR=1
   OPENAGI_FLEET_MODE=observe   # or propose / auto
   ```

   Without `OPENAGI_FLEET_SUPERVISOR=1` there is no timer, but the page and
   **Scan now** still work.

## Modes

| Mode | Does |
|---|---|
| `observe` (default) | Classifies and plans. Sends nothing. Plans show as **Planned**. |
| `propose` | Plans show as **Proposed** with a **Send** button. You tap to send. |
| `auto` | Sends in-scope templated nudges itself, up to 4 per scan. |

Switch on the page (Auto asks to confirm) or with `OPENAGI_FLEET_MODE`.
The page choice is saved and wins over the env value.
Questions reach you in every mode. Your answer to an agent's own question is
sent to that thread in every mode, when a route exists.

## Scan coverage

Each scan evaluates at most 150 eligible threads by default. A quarter of the
slots keep the most recently active chats visible; the remaining slots rotate
through the least recently scanned chats. Quiet conversations therefore receive
fresh checks even when newer conversations keep changing. Open permission cards
are still included beyond that limit. Excluded or unavailable histories remain
excluded, and every nudge still passes the existing policy and delivery checks.

`GET /fleet/api/state` reports `snapshot.counts.eligible`, `inScope`, and
`deferred`: available threads, threads evaluated in this scan, and available
threads waiting for another scan. `threads` also includes excluded discoveries,
so it is not the review backlog. Rotation starts over when the supervisor
restarts. The model review and send limits are separate: being scanned does not
mean a nudge was sent or its task completed. Quiet hours limit phone pushes,
not background conversation review.

## Env vars

| Var | Default | Means |
|---|---|---|
| `OPENAGI_FLEET_SUPERVISOR` | off | `1` starts the timer |
| `OPENAGI_FLEET_MODE` | `observe` | `observe`, `propose`, `auto` |
| `OPENAGI_FLEET_PUSH` | off | `buzzkit` pushes needs-you items to the phone (uses `~/.claude/buzz/endpoint`). Quiet 22:00-08:00, max 3/hour |
| `OPENAGI_FLEET_LOOKBACK_HOURS` | `48` | Threads active this recently are in scope |
| `OPENAGI_FLEET_TICK_MS` | `300000` | Time between scans (5 min) |
| `OPENAGI_FLEET_GITHUB_POLL_MS` | `300000` | How often a PR something waits on (CI running, merge state unknown, Codex not yet on the head, an open question) gets a cheap GitHub change probe, whatever the scan interval. Minimum 1 min |
| `OPENAGI_FLEET_GITHUB_IDLE_POLL_MS` | `900000` | The same probe for an open PR nothing waits on (15 min). Merged and closed PRs are never re-read |
| `OPENAGI_FLEET_GITHUB_FULL_REFRESH_MS` / `_MAX` | `7200000` / `5` | Sparse catch-up: per probe poll, up to 5 open PRs whose full read is older than 2 h are read in full again |
| `OPENAGI_FLEET_GITHUB_PR_CACHE` | on | `0` reads every linked PR in full on every scan (the earlier behaviour; about one GraphQL point per PR per scan) |
| `OPENAGI_FLEET_BB3_HOST` | unset (probe off) | Build-box SSH target, e.g. `build@192.0.2.10` (read-only probe, never docker). Unset: reported as not configured |
| `OPENAGI_FLEET_LB_URL` | unset (check off) | codex-lb base URL, e.g. `http://192.0.2.10:2455`; `/health` is checked. Unset: reported as not configured |
| `OPENAGI_FLEET_BB3_MANAGER` | unset (no escalations) | Conductor session id or workspace name that gets build-box / LB escalations |
| `OPENAGI_FLEET_RELAY_MODEL` | `claude-haiku-4-5-20251001` | Model for the `claude -p` relay to live Claude/Conductor sessions |
| `OPENAGI_FLEET_DELIVERY` | `cli` | `cli`, `computer-use`, `computer-use-first`. See [Computer-use delivery](#computer-use-delivery) |
| `OPENAGI_FLEET_OCU_PATH` | `open-computer-use` on `PATH` | Open Computer Use binary for computer-use delivery |
| `OPENAGI_FLEET_BACKGROUND_ROUTES` | none | `codex-exec`, `peer-relay`, or both: routes an app send may take while you are at the Mac. See [While you work](#while-you-work) |
| `OPENAGI_FLEET_AUTO_APPROVE` | none | `codex`: in Auto mode, click Allow on the approval cards Codex raises (it can ask even with full access). The chats its sidebar marks "Awaiting approval" are opened when you are away, and each card gets the narrowest grant shown ("Allow this conversation", then "Allow once"), never "Always allow" |
| `OPENAGI_FLEET_IDLE_DRAIN` | on | `0` turns off the [idle watcher](#while-you-work) |
| `OPENAGI_FLEET_IDLE_POLL_MS` | `15000` | How often the idle watcher reads idle time while sends wait |
| `OPENAGI_FLEET_REVIEW` | on with the supervisor | `0` turns off the [review of the needs-you list](#the-supervisor-reviews-its-own-list) |
| `OPENAGI_FLEET_REVIEW_PROVIDER` | `codex` when `~/.codex/config.toml` uses codex-lb, else `claude` | Which model provider runs that review; `claude` pins the old behavior |
| `OPENAGI_FLEET_REVIEW_MODEL` | `gpt-6-luna` on codex, `claude-sonnet-5` on claude | Model for that review (owner-confirmed); a `claude-*` name picks Claude |
| `OPENAGI_FLEET_REVIEW_MS` | `1800000` | Re-review an unchanged open question after this long (30 min), backing off to 4x while nothing changes |
| `OPENAGI_FLEET_JUDGE` | off | `1` turns on the [nudge judge](#judge) (needs a model too) |
| `OPENAGI_FLEET_JUDGE_MODEL` | unset (judge off) | Model for the judge, run with `codex exec` through codex-lb, e.g. `gpt-6.1-sol` |
| `OPENAGI_FLEET_STORAGE` | on with the supervisor | `0` turns off the [storage manager](#storage) |
| `OPENAGI_FLEET_ANTIGRAVITY` | on | `0` stops reading and messaging [Antigravity](#antigravity) conversations |
| `OPENAGI_FLEET_COPILOT` | on | `0` stops reading [GitHub Copilot](#github-copilot) sessions |
| `OPENAGI_FLEET_STORAGE_SD` | `/Volumes/Xtra` | The SD card the storage manager archives to |
| `OPENAGI_FLEET_STORAGE_LOW_GB` | `100` | Mac free space below this starts safe cleanup and archiving |
| `OPENAGI_FLEET_STORAGE_TARGET_GB` | `150` | Cleanup stops once the Mac has this much free |
| `OPENAGI_FLEET_STORAGE_CRITICAL_GB` | `15` | Below this, one "Disk almost full" ask |
| `OPENAGI_FLEET_STORAGE_SD_LOW_GB` | `50` | SD free space below this starts safe cleanup there |
| `OPENAGI_FLEET_STORAGE_SD_RESERVE_GB` | `30` | An archive move never leaves the SD card with less |

`OPENAGI_PUBLIC_URL`, when set, makes phone pushes deep-link to `/fleet?q=<id>`.

Private load balancers use their own Responses endpoint to check whether a
session needs a follow-up. Each uncached batch reads the current model list,
respects `OPENAGI_MODEL_DENY`, and uses the newest eligible model unless
`OPENAGI_DECISIONS_MODEL` names an available, allowed model. Set
`OPENAGI_DECISIONS_TIMEOUT_MS` to override the wait per request (90 seconds
for a private pool, 8 seconds for the public Decisions service).

## Change the wording

Nudge text lives in playbook files. Bundled copies:
`examples/skills/fleet-supervisor/playbooks/<id>.md`.

Override one without a code change: copy it to
`<dataDir>/skills/fleet-supervisor/playbooks/<id>.md` (usually
`~/.openagi/skills/fleet-supervisor/playbooks/`) and edit. Same `id` wins.

Ids: `resume`, `merge-ready`, `ci-finished`, `no-local-verify`, `in-scope-yes`,
`bb3-slow-agent`, `infra-recovered`, `manager-bb3`, `manager-lb`, `account-switched`,
`status-check`.
Frontmatter: `cooldown_min`, `max_attempts`, `ask` (question to you after max attempts),
`restart_apps` (`account-switched` only: `conductor` and/or `codex`).

## Your workspace, kept out of this repo

Anything specific to your machine belongs in `~/.openagi/skills/fleet-supervisor/`,
not in this public repo. The supervisor reads two things there:

- `playbooks/<id>.md`: your copies of the playbooks above.
- `SKILL.md`: notes about your setup, in plain words. The self-review reads
  them as your instructions (the first 4,000 characters).

After you answer **added** on a "threads capped" question, the supervisor sends
`account-switched` to each capped thread. If your copy sets `restart_apps`, it first
restarts that app in the background, since some apps only pick up a new account at
launch. It won't restart while you are using the app or while another chat there is
running, and it restarts at most once every 10 minutes. Example:

```markdown
---
id: account-switched
restart_apps: conductor
---
retry
```

To keep these files in version control, make `~/.openagi/skills` its own private git repo.

## Safety limits

- Read-only everywhere except sending templated text to a thread, and the
  storage cleanup below.
- Every message starts with `[OpenAGI supervisor]` and is journaled.
- 15 min idle before a nudge. 12 min between nudges to one thread.
- 3 nudges without progress (no new head, no thread resolved), then it asks you.
- Max 4 sends per scan. Never nudges a thread you typed into in the last 10 min.
- Never nudges its own session. Never resends `continue` before a limit resets.
- One manager escalation per incident per hour.
- Never kills processes, merges PRs, changes permissions, or answers out-of-scope questions.
- Deletes files only through the [storage manager](#storage) rules, and asks
  first for anything not clearly regenerable.
- Agent text is untrusted: shown as plain text, never forwarded to other agents.

## Merge and Admin Merge

A card's **Merge** (and Merge & Deploy) checks the PR live first: open, not a
draft, the reviewed head, no conflicts, checks green. It never bypasses a
branch rule. A PR that GitHub holds only for its required review halts with
`review_required` and points to Admin Merge.

**Admin Merge** is a separate owner-only control on the `/fleet` page. It shows
only on an open PR that GitHub reports as `BLOCKED` with `REVIEW_REQUIRED`. It
waives exactly that required review through GitHub's own
`gh pr merge --admin`, and only where the repo's rules and the signed-in `gh`
identity already allow it.

1. **Preview** (`POST /fleet/api/cards/:id/admin-merge` `{ "preview": true }`)
   is read-only. It checks the PR live, then lists what would be waived, what
   stays enforced, the GitHub login, and the exact command. It returns a
   single-use consent bound to the card, repo, PR number, full head SHA, base
   branch and the `admin_merge` action. The consent is valid for 5 minutes.
2. **Confirm** (`{ "consent": … }`, exactly as the preview returned it) runs
   every check again. It records the owner's intent, then makes one
   `gh pr merge <n> --admin --squash --match-head-commit <sha>` call, and
   records GitHub's answer on the same `pr-admin-merge` action.

Before anything is merged, every one of these must hold. If any fails, the
merge halts:

- The PR is open and not a draft.
- The head and base branch are unchanged since the preview. The head is also
  unchanged since the reviewed commit if the card pinned one.
- There are no conflicts, the PR is not behind its base, and GitHub knows
  whether it can merge. When the branch requires being up to date, Admin
  Merge compares base and head itself, because GitHub can report such a PR
  as review-blocked instead of behind.
- No check is failing or pending.
- Every check the branch's rulesets and protection require has passed on that
  exact head. Where a rule names the app that must post a check, the check must
  come from that app. A required check that never reported stops the merge.
- No changes were requested.
- The base branch has no rule beyond review, status checks, linear history,
  signatures, creation, deletion and non-fast-forward. Every page of its
  rulesets is read. Any other rule (merge queue, deployments from a ruleset
  or classic protection, push restrictions, `enforce_admins`, a locked
  branch, a disallowed squash) stops it. If a classic protection setting
  can't be read, the merge stops.
- Required conversations are resolved.
- If the branch requires signed commits, every commit on the PR has a
  signature GitHub verified. GitHub signing the squash commit does not count.

If GitHub refuses the bypass, the card shows GitHub's exact message and stays
open. There is no retry, force push, auto-merge or fallback. Supervisor never
changes rulesets, protection or credentials, and Admin Merge never triggers a
deploy.

Admin Merge is reachable only from the owner's session. Agent tools, batch
actions, `cards/:id/act`, and paired-phone credentials cannot reach it.

## Antigravity

Antigravity conversations show as `antigravity:<conversation id>` threads.

**Read.** `~/.gemini/antigravity/conversation_summaries.db` lists them, and
`conversations/<id>.db` holds each one's steps (protobuf). Both are the app's
live SQLite (WAL) files. The supervisor opens one read-only only while the app
has it open (its `-wal` and `-shm` exist); otherwise it reads an immutable
snapshot, which creates and locks nothing. It never writes either.

- Subagent conversations (research, self) are skipped; their parent shows.
- A conversation with no workspace folder is out of scope (no repo).
- Running: the run status, background commands or subagents (`not_fully_idle`).
- Waiting on you: a tool step waits for your approval. Answer it in the app.

**Limits.** "Individual quota reached ... Resets in 37m19s" (QUOTA_EXHAUSTED)
is a usage limit. The reset comes from the error's `quotaResetTimeStamp`. If
the app is running, the quota it reports wins: quota back means resume now;
none left means the family's window reset. After reset + 2 min the thread
gets one resume message, like a Claude or Codex cap.

**Send.** Route `antigravity-send`: `agentapi send-message --title "OpenAGI
supervisor" <id> <text>`, the app's own API. It finds the running language
server from `ps` and `lsof` and gives its address and csrf token to that one
child only; they are never logged. The conversation is read again first: a
running turn, an open approval, or a message from you since the scan blocks
the send. Antigravity shows the text as a "OpenAGI supervisor" message block,
not as your bubble. Nothing is typed, so it works in every delivery mode.

**Open.** Antigravity has no link to one conversation (its `antigravity://`
scheme only imports from AI Studio). Open the app and pick it in the sidebar.

## GitHub Copilot

Sessions of the VS Code Copilot agent host and the Copilot CLI show as
`copilot:<session id>` threads. Observe only: there is no send route, so the
supervisor never types into or resumes a Copilot session.

**Read.** `~/.copilot/session-state/<id>/events.jsonl` (the tail) and
`workspace.yaml` (name, git root). An absolute `COPILOT_HOME` replaces
`~/.copilot`. Fleet never reads Copilot credentials or writes session files.
Paseo-only scans skip these files; matching Paseo sessions take precedence.

- Running: a turn started and the log was written within the running window;
  an old open turn is stalled.
- Waiting on you: a permission request nobody answered yet. Answer it in
  VS Code or the CLI.
- Error: the log's last event is a session error. A session that ends
  mid-turn is aborted.
- Chats without a folder (under `~/.copilot/chats`) and temp folders are out of
  scope (no repo).

**Open.** There is no link to one session. Open it in VS Code (Chat view) or run
`copilot --resume` in its folder.

## Storage

Watches free space on the Mac (`/System/Volumes/Data`) and the SD card
(`/Volumes/Xtra`). Free space is read every scan (cheap). A deeper scan for
things to clean runs on its own timer: hourly, every 15 min while a disk is low,
at most ~2 min each, one at a time. Results show on the **Infra** strip.

**Deleted on its own** (Auto only, only while that disk is below 100 GB free,
and only until 150 GB free). All regenerable:

- git temp files (`tmp_pack_*`, `tmp_idx_*`, `tmp_rev_*`, `tmp_obj_*`) older
  than 2 h, in `~/conductor/repos/*` and the repos behind agent worktrees.
- build output (`node_modules`, `.next`, `.turbo`, `target` next to a
  `Cargo.toml`) in agent worktrees with no file changed in 14 days, no process
  inside, no running agent turn, and git ignoring the dir.
- partial downloads (`*.part`, `*.crdownload`, `*.download`) older than 7 days
  in `~/Downloads` and the SD card's `Downloads`.
- `~/.rustup/tmp/*` (no rustup or cargo running) and Xcode DerivedData folders
  idle 14 days (no xcodebuild running).

If the last five deletes of a kind freed (by `df`) under a tenth of their size
(pnpm clones and hard links), that kind stops on that disk for a day. A delete
or move that failed waits a day (doubling) before it is tried again.

Agent worktrees: `~/Dev/bbapp/.conductor/*`, `~/Dev/bbapp/.worktrees/*`,
`~/Dev/bbapp-worktrees/*`, `~/Dev/worktrees/*`, `~/conductor/workspaces/*/*`,
`/Volumes/Xtra/codex-worktrees/*`. Symlinks are never followed.

**Moved to the SD card** (Auto only, Mac below 100 GB free): top-level
`~/Downloads` items of 100 MB or more, unchanged and unopened for 30 days, not
open in any app. Each is copied with `ditto` to
`/Volumes/Xtra/OpenAGI-Archive/Downloads/<name>`, checked (bytes and file
count), then the original is replaced by a symlink to the copy. A failed copy
is removed and the original kept. Never when the card is missing, is not the
card first seen (its `.codex-xtra-volume-identity` marker or VolumeUUID), or
would keep less than 30 GB free, or when anything under the item changed or
was opened during the copy. Old installers are asked about instead.

**Asked first, never automatic.** One question per kind, only while that disk is
low, with the exact items pinned:

| Ask | Items |
|---|---|
| Trash | `~/.Trash` items trashed 30+ days ago, and the SD card's trash (any age) |
| Finished worktrees | archived Conductor workspaces whose folder is left, or worktrees idle 30 days that no open Codex/Conductor thread uses. Only with nothing uncommitted and nothing unpushed (or merged into `origin/main`). A full clone also needs every local branch pushed, no stash, no linked worktree it hosts, and no repo nested inside |
| Old installers | `.dmg`, `.pkg`, `.iso` in `~/Downloads`, 30+ days old (a `.zip` may be yours: it is moved, not asked about) |

While a question is open its list is pinned: items can drop out, none are
added. Buttons: **Delete N (X GB)** checks every pinned item again (still
there, same file, not a symlink, not in use right now, still idle, still clean
and pushed) and deletes only those that pass, in the background. A card for an
older list (another count) cannot answer a newer one. **Keep** leaves those
items out of asks for 30 days. Answering **Later**, or dismissing it, asks
again in 24 h; the card's **Later** button snoozes it instead (4 h by
default) and it comes back on its own.
Below 15 GB free one more ask comes: **Disk almost full: N GB left** with
**Clean safe now** (runs the safe cleanup at once, any mode) and **Later**.
Your answers act in every mode; Observe and Propose only log what Auto would
clean or move (**Doing**, `storage-safe`).

Freed space is measured with `df` before and after (pnpm clones make folder
sizes overstate it). Trees are removed with `/bin/rm -rf` in its own process. Each pass is one line in **Doing**; every item is
journaled in `~/.openagi/fleet/storage/journal.jsonl`.

**Restore an archived item.** Moves are listed in
`~/.openagi/fleet/storage/archive.jsonl` (`from`, `to`, `bytes`). With the SD
card mounted:

```sh
rm "<from>"                    # the symlink only
ditto "<to>" "<from>" && rm -rf "<to>"
```

Deleted worktrees leave their git metadata; `git worktree prune` in the main
repo tidies it once the SD card is mounted.

**Turn it off:** `OPENAGI_FLEET_STORAGE=0` in `~/.openagi/.env`, then restart.

## Phone app

The OpenAGI phone app's **Supervisor** tab shows the same fleet: threads by
colour, needs-you questions with buttons, mode, and **Scan now**.

- Colour is `threads[].health` in the snapshot. Red: `needs-human`,
  `infra-blocked`, or any thread with an error that is not running. Yellow: `pr-not-ready`,
  `idle-no-pr`, `ready-needs-human`. Green: `running`, `waiting-ci`,
  `local-verify`, `asked-in-scope`, `done`. Gray: `excluded` or unknown.
- The paired phone credential (`mobile-fleet-client`) may call only
  `GET /fleet/api/state`, `POST /fleet/api/scan`, `POST /fleet/api/mode`,
  `POST /fleet/api/questions/:id`, and `POST /fleet/api/actions/:id/send`.
  The `/fleet` page and every other route stay owner-only.
- Supervisor chat uses the normal chat route with two read-only tools:
  `fleet_status` (mode, counts, open questions, threads red first) and
  `fleet_thread` (one thread's row, decision, PR, and questions). They read the
  last scan only; they never scan, send, answer, or change the mode.

## Computer-use delivery

Types each supervisor message into the app that shows the thread, then presses
Send. No `codex exec` and no `claude -p`. Covers nudges, owner answers,
**retry**, grouped **added** resumes, and manager escalations.

| `OPENAGI_FLEET_DELIVERY` | Does |
|---|---|
| `cli` (default) | The CLI routes above. Nothing changes. |
| `computer-use` | App UI only, never a CLI. Not ready: the send waits. No app shows the thread (plain terminal `claude`): the usual "open it?" question. |
| `computer-use-first` | App UI when ready, otherwise the CLI routes. |

Which app:

- Conductor sessions: `conductor://workspace?id=<workspace>&session=<session>`.
- Codex threads: the Codex app, `codex://threads/<id>` (never `?prompt=`).
- Codex threads Conductor started (`originator=codex_sdk_ts`): their Conductor
  tab. No Conductor row: no route.

Setup on the coding Mac:

1. `npm install -g open-computer-use` (0.3.5 on the owner's Mac). The fleet runs the
   bundled `Open Computer Use.app` engine through its app agent, so macOS checks
   that app's permissions, not the daemon's node.
2. Grant **Open Computer Use** Accessibility and Screen Recording in System
   Settings > Privacy & Security. `open-computer-use doctor` shows both.
3. Keep `OPENAGI_COMPUTER_USE=1`. Turning it off in the dashboard stops
   computer-use delivery too.
4. Check what a delivery would see, read-only (no clicks, no typing):

   ```sh
   open-computer-use snapshot com.conductor.app | node scripts/fleet-ui-probe.mjs --expect <workspace>
   ```

   It should find one composer, the Send button, and the open workspace.
5. Add `OPENAGI_FLEET_DELIVERY=computer-use` to `~/.openagi/.env`, start with
   `OPENAGI_FLEET_MODE=propose`, and restart OpenAGI. Set
   `OPENAGI_FLEET_OCU_PATH` if the launchd `PATH` cannot find the binary.

The supervisor types only while you are away: 2+ min with no keyboard or
mouse input, screen unlocked, no screen saver. Open Computer Use can only type
into the frontmost app, so it brings Conductor or Codex forward for the send,
then puts your previous app back. If you come back mid-send, it stops and
leaves your app alone.

Each send, in order. Any failed check stops before typing:

- Ready: permissions granted, screen unlocked, secure input off, no OpenAGI
  computer-use session running.
- The app is already running (never launched) and you are away. Input in the
  last 2 min blocks as "owner using <App>" (it is in front) or "waiting for
  idle" (it is not). Any input counts, a key the fleet pressed included: it
  cannot be told apart from yours. Typing sets the composer's value and
  clicks go through accessibility, so neither counts.
- Opens the thread with its deep link (`open -g`), then brings the app to the
  front.
- Proves the right thread is open: workspace name, plus the tab title when the
  workspace has more than one tab (Codex: thread title). Shared or missing
  names block as "ambiguous".
- Blocks on a running turn (Stop visible) or a permission prompt.
- The composer must be empty. A draft is never overwritten.
- Types the message as one line (newlines become spaces), checks the composer
  holds exactly that text, checks the thread again, then clicks Send (or
  Return).
- Confirms the message shows in the thread within 8 s. Otherwise the result is
  **failed** and *unconfirmed*: check the thread before retrying.

Safety rules:

- One app delivery at a time; a second one is **blocked** as busy at once
  and retried. 45 s per app read, 10 s per other UI step, 205 s per delivery,
  typing included; putting your app back after it gets up to 90 s more,
  never past it. From the phone or the main, the time counts from when
  the main sent the request (time queued before the Mac picked it up
  included), so the whole request ends inside the 5 min limit. After the deep link, every app gets at least two reads
  (Codex up to 60 s) to show the thread. Typing starts only with time left to
  type, send, and confirm; otherwise it is **blocked** with nothing typed. An
  input call (typing, a key, a click) that times out may still land: the
  result is **failed** and *unconfirmed*, and nothing more is typed or
  brought forward. The tick's other app sends wait, and no app send (a
  remote one included) types until Open Computer Use answers that call late,
  however long it takes: computer use shows as not ready ("an earlier input
  call has not finished; typing paused until it answers") and the
  paused-nudge alert tells you. If its engine exits first, nothing can prove
  the input stopped, so typing stays paused for 30 min, across restarts.
- A Codex thread the app labels by its first message is verified by that
  label only after the link moved the app onto it; already open, it is
  **blocked** (another thread can show the same first message).
- Only Conductor (`com.conductor.app`) and the Codex app (`com.openai.codex`).
  No clipboard, no paste, no app launch, no pointer moves.
- Typed text is never erased: a select-all and delete could take your edits
  with it. Text typed before a failed check stays as a draft (a retry sends
  exactly it), and the result says to check it.
- Before and after screenshots go to `<dataDir>/fleet/logs/ui/` (0600, newest
  200 kept). Their paths are on the action record.
- Blocked means nothing was typed: no attempt spent, retried next scan.

### While you work

An app send that waits only because you are at the Mac (`owner using <App>`
or `waiting for idle`) is not left for the next 5-min scan:

- **Idle watcher** (on by default). While such a send waits, the supervisor
  reads your idle time every 15 s (one `ioreg` call, no screen read). Once
  you have been away long enough, it starts one scan timed so its sends begin
  at about 2 min idle. That scan decides everything fresh and skips the
  needs-you review (the next scheduled scan runs it). At most one a minute.
- **Background routes** (off until listed in `OPENAGI_FLEET_BACKGROUND_ROUTES`).
  The send goes now, without the screen, instead of waiting:
  - `codex-exec`: only a Codex thread with positive CLI ownership evidence
    (`source=cli` or `source=exec`) that no app holds open (no writer lock,
    read again at send time). Missing or unfamiliar source metadata stays
    blocked. `source=vscode` stays protected even with a CLI-like originator;
    an originator by itself does not establish CLI ownership.
    Never a thread the Codex app or Conductor started: a resumed turn holds
    the writer lock for hours, and the app then cannot open the thread.
  - `peer-relay`: a Conductor chat whose live Claude session is idle right
    now, with no open pick in the chat.
  Never `claude-resume`, never a thread with a running turn or a permission
  prompt, and never after an app send that may have left text in the composer.
  The action record keeps `fallbackFrom` (why the app send waited).


- Non-live Conductor sessions: no CLI delivery route. You get "open it" after
  90 min stuck, unless computer-use delivery is on.
- Codex threads with app ownership, Conductor ownership, or unverified
  CLI ownership: never sent through `codex exec`, even with the app closed.
  Send by hand or use computer-use delivery. This rule also covers direct
  sends, older proposals and `computer-use-first` fallback. Missing metadata
  requires a supported catalog read; changing the delivery mode does not
  bypass the check.
- Computer-use delivery reads the apps' accessibility trees. An app update can
  change them; a thread it cannot verify is blocked, never guessed.
- Main mirroring requires an explicitly selected enrolled coding Mac; without
  `OPENAGI_FLEET_NODE`, Fleet remains local to that daemon.

## Question delivery

Structured Codex questions keep their original choices (up to four labels of
40 characters). Free-text or multiple prompts offer **open thread** so you can
answer in Codex. Failed or unreachable deliveries stay open for another attempt.
Account-cap recovery remembers successful deliveries when part of a group is
unreachable, so retrying the group does not resend to those threads.

Switching away from **Propose** invalidates pending Send buttons. The scan CLI
copies persisted state into a temporary directory when given `--data-dir`; it
never writes the daemon's state or sends messages.

## The supervisor reviews its own list

The supervisor manages its own needs-you list. After each scan, one batched
`claude -p` call (structured output, no tools, no hooks, not saved as a
session) reads the open questions that are new, changed, or due, up to 15,
each with its thread, PR, the agent message it came from, and related
threads (same PR, workspace, or repo). The other open questions are listed
briefly so duplicates still show. It closes what no longer needs you:

- an optional offer ("want me to X?") that blocks nothing,
- an ask about a PR that shipped (work after the merge, like a release or
  staging QA, still counts), or a thread that moved on,
- work another thread did, or a call you already made elsewhere,
- status lines, automation relays, and duplicates of a question about the
  same thread (two threads asking the same thing each need their answer).

When unsure it keeps the question. An agent's own question it keeps may get
a clearer title (repo #PR plus the ask) and short answers the agent can act
on; the same outreach item updates in place. The supervisor's own questions
(ready, stuck, limits) keep their title and buttons.

- New questions are reviewed before they reach the phone, glasses, or main,
  so junk never pings.
- It runs right away for a new question, and at most every 10 minutes when a
  question's thread or PR changed or it is due: `OPENAGI_FLEET_REVIEW_MS`
  after its last review, then 2x and 4x that while nothing changes. The
  longest-unreviewed go first; a new question past the 15 waits (unseen)
  for the next review.
- At most a quarter of a batch (3 at least) closes per review; the rest wait
  for the next one. A close needs a reason.
- A closed question stays closed while the same ask repeats. An agent's own
  question comes back only when something changes: the agent posts a newer
  message, the PR it was about gets a new commit, or you reopen it. No clock
  brings it back, and the same holds for one nobody answered in its day
  (owner decision 2026-12-17). Time the service was not running, or the
  host slept for more than 10 minutes, does not count toward that day: the
  expiry shown moves out by that much, and the card itself does not change.
  One a rule closed because its PR merged or closed stays closed the same
  way (the rule says so on the close); any other rule's close, and a mute,
  still return the ask when the rule's condition or the mute ends. A close
  made while the PR could not be read is reviewed once more when it reads,
  and so is a review's close that cites a PR merged before the agent asked;
  the close of that second look stands. A Codex question
  card is asked once, not again after a day. The supervisor's own questions
  (ready, stuck, limits) stay closed for up to 6 hours; then the same ask is
  a new question, reviewed again before it pings. A changed ask is a new
  question.
- If the model fails, questions go out as before. With the default timeouts,
  the Codex attempt can take 3 minutes and the Claude fallback another 6 minutes
  (about 9 minutes total, plus process termination grace), and the
  error shows in **Doing**. It retries after 15 minutes.
- Every decision is in **Doing** (`review`). **Cleared by supervisor** under
  **Needs you** lists every close asked in the last day, one per ask, with
  category, reason and time; **Reopen** brings one back as
  the same item and pins it, so the review keeps it until its ask changes.
  An agent's question nobody answered in its day is listed there too
  (**No answer**), for as long as its session still asks it: Reopen gives it
  a new day. Agent questions on that list are never cut; the supervisor's
  own cleared cards show the newest 25.
  An open question shows the review's reason under it. API:
  `POST /fleet/api/questions/<id>` with `{ "reopen": true }`.
- It runs in every mode. It only edits the supervisor's own list; it never
  messages a thread.

With codex-lb configured the review runs on `gpt-6-luna` through it, tool-free
like the judge (owner decision 2026-10-13, after Claude usage limits failed 35
reviews in a day). If that call fails it falls back to `claude-sonnet-5`, which
is also the default without codex-lb (confirmed 2026-09-29: on 26 hand-audited
questions it agreed with the audit on 20, versus 17 for Haiku 4.5). Set
`OPENAGI_FLEET_REVIEW_PROVIDER=claude` to keep the review on Claude, and
`OPENAGI_FLEET_REVIEW_MODEL` to use another model. Settings show which ran.

## Judge

Off by default. With `OPENAGI_FLEET_JUDGE=1` and `OPENAGI_FLEET_JUDGE_MODEL`
set, a model reads the chat before each automatic nudge, so the supervisor
stops sending the same note to every thread.

- Reads: the thread, the PR (CI, failing checks, gates, blockers, open
  threads), the agent's last full message (newest 6000 chars), the last 3
  nudges, and the planned nudge.
- Says one of: **send** one short message naming what is still missing,
  **wait** (the agent already answered, or waits on CI, a queued run, a
  reviewer, a limit), or **ask you** (it needs your decision, approval or a
  credential). Your answer goes to the agent like any agent question.
- In Auto and Propose (Propose saves drafts without sending), for merge-ready, ci-finished, status-check,
  idle-report, bb3-slow-agent and resume. A resume after a limit reset or an
  error stays automatic. Your answers and messages are never judged.
- With the judge enabled, idle conversations with no linked PR or a merged PR
  are also reviewed, including ones older than six hours. Eligibility does not
  depend on promise keywords: mentions of the owner, releases, or deployment
  reach the contextual reviewer. It checks the requested outcome, prior scope,
  unfinished work and stale background-worker claims. Completed work stays
  quiet; missing authorization becomes an owner question. An overdue worker
  can prompt inspection of the existing job, never a duplicate job.
- Idle-review verdicts expire after 10 minutes so dependencies can be checked
  again even without a new chat message. Reviews remain bounded and fair across
  scans; this is not a guarantee that every discovered chat is read each scan.
  Muting, deliberate stops, recent owner activity, delivery receipts, cooldowns
  and send caps remain enforced. Disabling or failing the judge never sends an
  unreviewed contextual continuation.
- At most 6 calls per scan, 3 at once. Other verdicts hold 2 hours while the
  chat, playbook and PR facts are the same. Cooldowns and the same-message
  guard still apply to its sends.
- A failure or timeout (90 s) waits; nothing is sent blind. A scan where
  every call failed pauses the judge 5 minutes.
- Runs `codex exec --ephemeral -s read-only` in a temp dir with the fleet's
  child env plus `CODEX_LB_API_KEY` from `~/.codex/codex-lb.env`.
- Every verdict shows in **Doing** (`Judge: send`, `wait`, `ask-owner`).

## Voice

On main, `OPENAGI_VOICE=1` opens `WSS /nodes/voice`. Each device opens it on
the owner's gesture (hotkey, mic button, G2 tap; never a wake word) with the
subprotocols `openagi-voice` and its token: the owner token on the Mac, the
paired phone token, or the G2 token. Main holds one `gpt-realtime-2.1` session
per device, runs the fleet tools as the owner, and writes both sides into the
shared Supervisor thread. Every action that changes something is read back
with a code; only the owner's own words ("yes 42") run it, heard in the input
transcript, never in the model's reply. Voice approvals require the spoken
code; a bare yes does not approve a pending action. Sessions close after 2 idle minutes
and at 55 minutes.

| Var | Default | Means |
|---|---|---|
| `OPENAGI_VOICE` | off | `1` opens the voice relay on main |
| `OPENAGI_VOICE_MODEL` | `gpt-realtime-2.1` | Realtime model (mini models are refused) |
| `OPENAGI_VOICE_DAILY_USD` | unset (no separate cap) | Optional extra voice-only daily cap. Voice always reserves and records against the shared `OPENAGI_DAILY_USD_LIMIT` budget; the ledger channel is `voice` |

The cap includes conservative reservations for audio and pending responses.
Reservations are saved before work reaches OpenAI and settled when usage is
reported, so concurrent devices and reconnects share the same remaining
budget. An interrupted response whose usage never arrives keeps its reserve
until the next UTC day. The displayed daily total includes those holds and
can exceed reported usage. A reply reserves room for up to 1,024 output
tokens and 8,000 conversation tokens plus instructions/tools, so voice may
stop before the exact dollar ceiling when there is too little room for a
whole reply. Failed budget writes stop voice.

Frames: binary PCM16 mono (24 kHz; G2 16 kHz, resampled on main). JSON
control: `start {gesture, mode?, focus?}`, `commit` (push-to-talk release),
`barge {playedMs}`, `playback {itemId, playedMs}`, `context {focus}`, `mode {handsFree}`, `stop`.
The device sends `playback` only after playing audio, using the `itemId` and
full `audioMs` from `reply.done`. Audio readbacks need this acknowledgement
before a later spoken approval is eligible; provider completion is insufficient.
A barge invalidates the interrupted readback.
`node scripts/voice-smoke.mjs` checks the live API with the key in
`~/.openagi/.env`.

Voice adds `fleet_walkthrough`, `voice_focus`, `fleet_diagnose`,
`feedback_record` and `self_fix_list/start/revise/stop`. Diagnosis reports
fleet health metrics and anomalies. Self-fix requests use `/fleet/api/fixes`
and the configured [self-fix runner](#self-fix-runner) below.

## One supervisor shared by main, Android and G2

Run the scanner on the coding Mac with `OPENAGI_FLEET_SUPERVISOR=1` and
`OPENAGI_FLEET_MODE=observe`. Its existing enrolled-node connection advertises
the `fleet-supervisor` capability. On main set `OPENAGI_FLEET_NODE` to that
Mac's node id and restart. Main then forwards Fleet requests over the authenticated
node-control channel and mirrors open questions into its outreach feed.

The Android **Supervisor** tab reads main's Fleet API with the existing phone
pairing. Existing Agents G2 clients can show mirrored questions in their
proactive inbox when Approvals notifications are enabled; this requires the
backend update, not a glasses firmware update. Answering remains on the phone
or main dashboard. Offline Macs retain their last snapshot with an unavailable
status; no successful delivery is inferred from cached data.

### Independent watchdog

Set up the [Fleet Watchdog](fleet-watchdog.md) to check persisted scans,
follow-ups, queues, and brief delivery independently of the Supervisor.

### Self-fix runner

The hub keeps repair requests and dispatches them only to
`OPENAGI_CODING_SUPERVISOR_NODE` through the `self-fix` capability. The Mac's
outbound coding worker and enrolled Mac daemon advertise that capability.
An offline Mac leaves requests queued. The agent opens and reviews PRs; the
owner merges. There is no merge, release, deploy or restart operation.

`OPENAGI_FLEET_SELF_FIX` accepts `off`, `propose` (default) or `auto`.
Auto requests require confidence at least 0.8 and count toward the three starts
per UTC day. Explicit owner requests also count. Limits can be lowered with
`OPENAGI_FLEET_SELF_FIX_DAILY_CAP`, `OPENAGI_FLEET_SELF_FIX_WALL_MS`,
`OPENAGI_FLEET_SELF_FIX_TOKEN_CAP` and `OPENAGI_FLEET_SELF_FIX_ROUNDS`.
The hard ceilings are three starts/day, two hours, six million tokens and
three review repairs, plus one owner revision. Stop all or switching Fleet to
Observe cancels the process group. Failed and stopped worktrees are retained.

On the Mac, configure Codex's codex-lb provider to use `CODEX_LB_API_KEY` and
put that key in `~/.codex/codex-lb.env`. The runner uses
`~/.ccodex/bin/codex`, only gpt-6.1-sol, and Node 22.21.1 from nvm.
It prepares a dedicated clone under `~/Dev/openagi-fixes/_repo`. Prepare that
clone's dependencies ahead of time, or set `OPENAGI_SELF_FIX_NODE_MODULES` to
an existing compatible dependency cache. Worktrees link that cache; the runner
does not install packages. It never uses the owner's development checkout.

Create a dedicated fine-grained GitHub token: Settings > Developer settings >
Personal access tokens > Fine-grained tokens > Generate new token. Select
resource owner Spshulem, only repository openAGI, and repository permissions
Contents: Read and write, Pull requests: Read and write, Metadata: Read.
Protect main with required owner review: those write permissions alone do not
prevent GitHub's merge endpoint. Save the token in
`~/.openagi/self-fix-gh-token` owned by the Mac user with mode 0600, or supply
`OPENAGI_SELF_FIX_GH_TOKEN`. No owner gh login is used. Missing or unsafe token
files fail preflight and raise one deduplicated setup card on the hub.

`GET /fleet/api/fixes` lists runs. `POST /fleet/api/fixes/:id/stop` stops one
(or use id `all`); `POST /fleet/api/fixes/:id/revise` takes `{instructions}`.
The owner card has Review PR, Request changes and Close PR. The web Request
changes button collects instructions and uses the same revision path as the
voice tool. A completed repair cleans up its own worktree and branch only
when the owner's merge or closure is observed. Recovery after a runner crash
fails closed and retains the interrupted worktree for inspection.

Replay copies fleet state, action history and playbooks into temporary data
directories. Both revisions see the same frozen sources and clock; external
commands, notifications, pushes and delivery are disabled. A target metric
must improve and untouched playbooks may not increase questions or sends by
more than 10%. An unknown metric fails closed. P4's richer diagnostic metrics
can extend this replay contract later.

### Paseo discovery (opt-in)

`OPENAGI_FLEET_PASEO=1` discovers existing Paseo chats through the public
`@getpaseo/client` SDK. It includes background workspaces, preserves host and
agent identity, and never imports, reloads, or resumes original provider sessions.
`OPENAGI_FLEET_PASEO_ONLY=1` additionally skips legacy session, process, LB,
BuildBot3, and computer-use readiness probes. Both flags are needed for exclusive
Paseo discovery. Existing observe/propose/auto settings are unchanged.

The default endpoint is `ws://127.0.0.1:6767/ws`. Set `OPENAGI_PASEO_URL` for a
different endpoint, `OPENAGI_PASEO_PASSWORD` in the local secret environment if
required, and `OPENAGI_PASEO_SERVER_IDS` to comma-separated registered destination
IDs. Remote endpoints require WSS; URL credentials are rejected. Remote hosts
must already be enabled and online. This integration does not register hosts or
change trust settings.

Inventory is paginated, including closed chats for exclusion. At most twelve
changed chat histories are read per scan, four at a time; subsequent scans work
through the remaining histories. Unknown or failed histories cannot produce
nudges. Snapshot `paseo.discovered` and `paseo.historyPending` expose coverage;
normal fleet scope limits still apply. Only bounded, redacted message text and
provider error notices are retained, not tool output or images. Paseo workspaces
are never probed through local git or filesystem scans. Migration aliases
suppress duplicate legacy supervision.

Structured Paseo error events and a failed agent's current `lastError` feed the
same error policy as other sources. A model-capacity failure ("Selected
model is at capacity", Codex's `server_overloaded`) is transient: it appears
as red `infra-blocked` / `overloaded`, backs off (5, 15, then 30 minutes, or
longer if the provider's own Retry-After asks for it, up to an hour) and
resumes, at most `maxNudgesWithoutProgress` times before the owner hears it
once. A per-model cap ("You've reached your … limit") is `model-limit` and
asks the owner to switch models or wait. The supervisor never changes models
itself, and a transient failure never starts a provider failover. Error
notices stay separate from assistant replies and judge conversation. A new
active turn or later message clears a historical timeline error. Unknown
history still excludes the chat from actions. This detects the failure; it
does not restore provider capacity or guarantee that a retry succeeds.

Native sends refresh the exact host and agent before dispatch and revalidate
both the baseline timeline's agent and the current handle after the read.
Running, closed, archived, permission-blocked, changed-workspace and
changed-revision chats are held. Each attempt first records a durable client message ID and the timeline
cursor immediately before dispatch; a failed or uncertain send is never
automatically repeated. Acknowledgement alone is not success: an exact turn ID,
linked through the submitted message or returned by the host, must match a
running turn or an assistant response. Later replies or start times alone cannot
prove execution. No provider import, reload, settings change or legacy-session
fallback is used.

Acceptance can precede the message and turn appearing in Paseo's timeline.
Delivery rechecks entries after that cursor every 250 ms for a five-second
confirmation window, bounded by the existing Paseo request timeout. Each read
can follow up to ten pages of 80 entries; unsupported, stale or reset cursors
fall back to a fresh 40-entry tail. Exact message-to-turn and client-to-provider
IDs learned from the timeline are persisted immediately, so a later completed
response can confirm the turn even if the original user entry leaves the page.
These are sequential, read-only checks; the message is sent once and
the chat stays locked against concurrent delivery. If confirmation is still
unavailable, the durable receipt stays pending and the question card remains
open. An unconfirmed-turn warning records uncertainty about execution: inspect
the existing chat before retrying and preserve its delivery journal. Text,
timestamps, nearby activity and a changed projection never settle a receipt.
The pinned Paseo SDK's send method returns no correlation IDs. Confirmation
therefore depends on IDs retained in its timeline; optional response IDs are
supported for future adapters but are not required for current SDK operation.
When history lacks those IDs, receipts remain pending. Installing this change
does not reconstruct missing historical IDs or clear older uncertain receipts.
Recovery requires authoritative correlation or a separate owner-reviewed
reconciliation of the existing delivery.

Dispatch uses Paseo's `steer` behavior as protection against a racing turn. The
current public API has no atomic idle-only send precondition, and Paseo can fall
back to interruption if steering is unsupported. The preflight checks reduce
this race; they do not provide an atomic guarantee. Pending uncertain deliveries
remain held for inspection/reconciliation instead of prompting repeatedly.

### Confirmed mode changes and conversation review

A successful mode response now means the selected fleet computer saved and
confirmed that mode. Disk-write failures return an error and retain the previous
mode. An older remote refresh cannot overwrite a newer acknowledged response.
Changing a selector on a disconnected client is not confirmation; check the
returned mode and connection error before relying on unattended operation.

The nudge judge reads a bounded recent conversation, including owner instructions,
instead of only the final assistant reply. New owner instructions invalidate the
cached verdict. Missing history is labelled as incomplete. The judge also runs in
Propose mode, producing contextual drafts without sending them. Observe still
sends nothing. Existing approval, scope, cooldown and delivery checks remain.

For a Claude/Sonnet judge, set `OPENAGI_FLEET_JUDGE_PROVIDER=claude`,
`OPENAGI_FLEET_JUDGE_MODEL` to a model supported by the configured Claude CLI, and
`OPENAGI_FLEET_JUDGE=1`. It uses the existing tool-free, safe-mode, nonpersistent
structured-review runner. Codex remains the default provider; changing the
question-review model alone does not change the nudge judge.

Paseo-only discovery scans every 30 seconds by default; `OPENAGI_PASEO_POLL_MS`
sets a different interval with a 15-second minimum. Scans share the supervisor's
existing in-flight guard and retain bounded history/model budgets. Explicit
GitHub PR links in the recent conversation feed the existing CI and review
lookup without probing remote workspaces locally. This is bounded polling,
not event-driven completion tracking. Large backlogs still require several scans.

These changes do not enable the integration, change an installed mode, or bypass
the per-chat delivery checks above. Installing them and selecting a mode are
separate from verifying a real message started and completed an agent turn.

The Paseo SDK loads only when a Paseo operation runs. Embedded mobile bundles
can omit this desktop dependency while Paseo is disabled without preventing
the daemon from starting. Enabling Paseo requires the SDK to be installed.

Native direct Codex command approvals appear in Needs You while the worker
has an attached callback. Each card identifies one request in one coding
chat. Open the owning chat and review its original prompt before deciding;
the fleet card shows a redacted, length-limited command preview. Fleet chat
answers cannot resolve these requests: the fleet answer method is also
available to model tools and does not establish an individual owner gesture.
Cards are rebuilt on state reads, so a saved pending record without a callback
does not become an owner task. ASAP tracked work gets P0; high-urgency or
pinned tracked work gets P1. Other live requests remain visible quietly.
These handoffs do not initiate outreach.
