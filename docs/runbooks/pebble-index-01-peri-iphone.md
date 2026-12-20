# Runbook: Pebble Index 01 → OpenAGI / Peri (iPhone)

Talk naturally to OpenAGI from your Pebble Index 01 ring. The spec is
[developer.repebble.com/index-01/webhooks](https://developer.repebble.com/index-01/webhooks/).
The ring has two gestures (**Hold & talk** and **Double click & hold**); there
is no triple click. Webhook requests are sent directly from the Pebble app on
your iPhone, so a Tailscale HTTPS origin (`https://<host>.ts.net:<port>`) works
whenever Tailscale is active on your iPhone.

## Routing modes

Each provisioned ring chooses a routing mode in **Connections** (switchable at
any time without rotating the signing secret):

### Auto-route (recommended, default in Connections)

OpenAGI dynamically classifies each recording and routes it quietly so your
Home/Today screen and chat stay clutter-free:

- **Memory** (facts, preferences, context, codes): saved quietly to private
  memory (`runtime.memory`). Does not appear on Home or in chat.
- **Note** (ideas, snippets, brainstorms, reference notes): saved quietly to
  private Pebble notes (`/pebble/peri/notes`) and searchable by Peri via
  `search_pebble_notes`. Does not appear on Home or in chat.
- **User task** (personal todos only you can do): added to **Tasks**
  (`queue: "user"`). Defaults to `this_week` (or `this_month` / `someday`) so
  it stays off your **Today / Home** screen unless you explicitly say today,
  tonight, urgent/ASAP, or ask to put it on your home screen.
- **Agent task** (work Peri or an agent can pick up — drafting emails/texts,
  research, lookups, asking a coding agent to check something): added to
  **Tasks** (`queue: "agent"`) and immediately wakes `agent-pulse` when enabled.
  - External side effects (sending email/text/DM/Slack, invites, purchases,
    deploys, merges) are **always** tagged `plan-action` (draft-only), so Peri
    prepares a draft / approval card in **Inbox / Needs You** and never sends
    anything externally without your explicit tap.
  - Read-only/internal lookups and research run directly under autopilot.
- **Direct chat** (direct questions or explicit "Hey Peri..."): answered in the
  ring's private Agent conversation (created lazily on first chat turn) with
  read-only local tools only (`recall`, `list_tasks`, `search_pebble_notes`).

Explicit leading commands (`"keep this note ..."`, `"remember this ..."`) are
also honored deterministically with zero LLM tokens.

### Strict mode (legacy)

- Accepts **Double click & hold** only (**Hold & talk** is verified and dropped
  so it stays in Pebble notes).
- Only leading `"keep this note ..."` or `"remember this ..."` saves anything.
- Everything else goes to the ring's private Agent chat with no tools and no
  implicit save.

## Before you start

- The main daemon has `OPENAGI_AUTH_TOKEN` set and an `https://`
  `OPENAGI_PUBLIC_URL`, reached through Tailscale Serve, a tunnel, or a TLS
  reverse proxy (see `docs/setup/remote-channels.md`). The receiver refuses
  plain HTTP, and provisioning refuses a non-HTTPS public URL.
- The iPhone OpenAGI app is paired with that daemon (and Tailscale is connected
  on the iPhone if using a `.ts.net` origin).
- The Pebble app on the same iPhone is paired with Index 01.

## 1. Create the ring's URL and secret (do not share them)

1. Sign in to `https://<public-origin>/connections`.
2. Under **Pebble Index 01 → Auto-Route & Peri**, enter a ring name, keep
   **Auto-route** and your preferred gesture policy (**Both gestures** or
   **Double click & hold only**), and tap **Add Index 01**.
3. The page shows the URL and a 32-byte signing secret **once**. Use **Copy URL**
   and **Copy secret**, and paste each straight into the Pebble app on the
   iPhone (Universal Clipboard works). You can also open the page in Safari on
   the iPhone.
4. Tap **Done** to clear them from the page.

Never paste the secret into Peri, iMessage, any other chat, an issue or a
screenshot. If it leaks, use **Rotate secret**, which issues a new secret and
disables the old one, then update the Pebble app. **Revoke** removes the ring.

## 2. Configure the Pebble app

In the Pebble app: **Index 01 → Webhooks**.

- For each gesture you want routed to OpenAGI (**Hold & talk**, **Double click
  & hold**, or both): paste the URL from step 1, set payload to
  **Transcription only**, turn on **Sign requests**, and paste the secret from
  step 1. Do not add any custom headers.
- If you want **Hold & talk** to stay in Pebble's own notes app, leave it
  unconfigured in the Pebble app (or select **Double click & hold only** in
  Connections).

## 3. Acceptance

1. **Test event.** In the gesture's settings, send a test event. Pebble's
   Recent runs should show success. On Connections, the ring should show
   `test verified <time>`. The test event must not appear in any chat, note,
   task, or memory.
2. **Silent memory.** Say `"The storage unit gate code is 4412"`. Verify it
   appears in Memory and `/pebble/peri/routes` (`route: "memory"`), and does
   **not** appear on Home/Today or create a chat.
3. **Silent note.** Say `"Note to self: landing page should lead with the live ring demo"`.
   Check `/pebble/peri/notes` while signed in, and verify Peri can find it via
   `search_pebble_notes`.
4. **Quiet user task vs Today task.**
   - Say `"I need to pick up dry cleaning"` → lands in **Tasks** (`this_week`),
     **not** on Home/Today.
   - Say `"Remind me to sign the lease today"` → lands in **Tasks** (`today`)
     and surfaces on Home/Today.
5. **Agent task with draft safety.** Say `"Hey, can you make sure I send the updated deck to Sarah?"`
   → queued in `queue: "agent"` with `plan-action`, wakes `agent-pulse`, and
   prepares a draft for approval without sending externally.
6. **Direct question.** Say `"What did I note about the landing page?"` → Peri
   answers in the ring's private Agent chat.
7. **Retry.** Use Retry on a finished run in Recent runs. No duplicate memory,
   note, task, or chat message appears.

## Trust & limitations

- The ring is always treated as **untrusted device input**. A valid signature
  proves which ring sent the recording, not that you are the one speaking. Ring
  transcripts never receive an owner principal, never approve or deny cards,
  never trigger unapproved external sends/actions, and are stamped
  `noCapture: true` so they are never mined into skills or outcome feedback.
- Only transcripts are accepted. Recordings with audio (`Recording only` or
  `Both`) are rejected (`422`). Limits are 8,000 characters and 64 KiB body.
- Pebble retries failures for about 10 minutes. A request signed more than 5
  minutes earlier is rejected (`401`).
- Notes are stored privately on the daemon at `/pebble/peri/notes` (mode `0600`)
  and searchable by Peri via `search_pebble_notes`. Routing metadata is visible
  to the owner at `/pebble/peri/routes`.
- The legacy `/webhooks/pebble` memo import remains available separately under
  **Pebble Index (legacy memo import)** for simple single-secret capture.
