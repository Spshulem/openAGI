---
name: onboarding-setup
description: Guide first-run OpenAGI onboarding — fast harness auto-discovery, 1-click history import across Paseo/Codex/Claude/Conductor/Antigravity/OpenCode, remote daemon pairing, and native single-writer safety.
---

Walk the user through onboarding OpenAGI onto their coding environment in minutes while keeping every existing native coding harness intact.

### 1. Fast Harness & Provider Auto-Discovery (`GET /coding/api/discover`)
Start by checking what is already installed and signed in on this host (and on any paired remote nodes) without opening or reading any secret files:
- Call `GET /coding/api/discover`.
- The response returns:
  - `harnesses`: availability, authentication status, session count, workspace count, and data path for all 6 supported harnesses:
    - **Paseo** (`paseo`) — `~/.paseo`
    - **Codex** (`codex`) — `~/.codex`
    - **Claude Code** (`claude`) — `~/.claude`
    - **Conductor** (`conductor`) — `~/.conductor`, `~/conductor/workspaces`, `conductor.db`
    - **Antigravity** (`antigravity`) — `~/.gemini/antigravity-cli`, `~/.gemini/antigravity`
    - **OpenCode** (`opencode`) — `~/.local/share/opencode`, `~/.opencode`
  - `providers`: readiness of local model providers (`claude-cli`, `codex-cli`, `local` / Ollama) so the user can reuse existing CLI subscriptions immediately without hunting for API keys.
  - `remoteNodes`: any paired remote daemons registered on this Hub along with online/offline status and advertised capabilities.

### 2. 1-Click Unified History Import (`POST /coding/api/import/preview` & `/import/run`)
Once discovery confirms which harnesses have sessions, run a dry-run preview first and then import with a single click:
1. **Preview (dry-run, zero writes):** `POST /coding/api/import/preview` with `{}` (omitting `sources` scans all 6 harnesses by default: `["paseo", "codex", "claude", "conductor", "antigravity", "opencode"]`). Show counts of new chats, deduped cross-source aliases, and the privacy report (`skippedSecretFiles`, `droppedFields`, `redactedTokens`).
2. **Import:** `POST /coding/api/import/run` with `{}` (or an explicit `sources` subset and optional `hostNodeId` for a paired remote node).
   - **3-tier cross-source deduplication:** Paseo-hosted Codex, Claude Code, Antigravity, Conductor, and OpenCode sessions automatically collapse into a single canonical chat without duplicate events.
   - **Strict privacy & redaction:** `.env*`, `*.key`, `*.pem`, `auth.json`, `daemon-keypair.json`, `antigravity-oauth-token`, and credentials files are never opened. Secret fields (like `launchEnv` or `apiKey`) are stripped and inline tokens are redacted before persistence or FTS5 indexing.
   - **Unified Deep Search:** Immediately after import, `GET /coding/api/search?query=...` searches both imported coding transcripts and Supervisor/fleet conversations together.

### 3. Pairing Remote Daemons & Machines
When the user codes across multiple machines (e.g., a MacBook + a Linux dev box or Mac Studio):
1. On the remote machine, install OpenAGI and pair it to the main Hub with `openagi pair <main-url>` using the Hub's enrollment token.
2. Confirm the remote node appears as `online` in `GET /coding/api/discover` (`remoteNodes`) with the `coding-import` capability.
3. Run `POST /coding/api/import/preview` and `POST /coding/api/import/run` with `{ "hostNodeId": "<remoteNodeId>" }`. Secret stripping and redaction run **on the source node** before any chunk crosses the network, and resumable byte-offset watermarks prevent duplicates across reconnects.

### 4. Respecting Native Agent Harness Single-Writer Boundaries
Never hijack or corrupt a session owned by another live coding harness:
- **Paseo (`linked_live`):** Paseo sessions stay natively owned and steered through Paseo's queue/RPC bridge.
- **Standalone Codex & Claude Code:** Verified resumable only when no live writer lock (`thread-writer-locks/*.lock`) or active peer PID holds the session and the workspace directory exists; otherwise imported safely as `history_only`.
- **Conductor, Antigravity, and OpenCode:** Always imported strictly read-only as `history_only` (`conductor_hosted`, `antigravity_hosted`, `opencode_hosted`) so OpenAGI never writes into Conductor's SQLite DB, Antigravity's brain directory, or OpenCode's session store.
- When the user wants to continue work from a `history_only` archive, start a clean follow-up session in an isolated worktree or Paseo workspace rather than mutating the original harness state.

User asked: {{input}}
