---
name: onboarding-setup
description: Guide zero-to-one OpenAGI onboarding — $0 CLI/ChatGPT model setup, fast 7-harness auto-discovery (Paseo/Codex/Claude/Cursor/Conductor/Antigravity/OpenCode), 1-click Day-1 bootstrap, read-only history import, remote daemon pairing, and native single-writer safety.
---

Walk the user through zero-to-one OpenAGI onboarding in minutes — connecting a model with zero API-key friction, mapping their projects, scheduling daily briefs, and importing existing coding sessions while keeping every native coding harness intact.

### 0. Zero-Friction Model Setup ($0 API key first, or API keys)
Help the user connect a working model without ever asking for secrets or API keys in chat:
- **Zero-key subscriptions first ($0 API key):** OpenAGI auto-detects signed-in local CLI subscriptions and eligible plans:
  - **Claude Code (`claude-cli`)** — uses the user's local `claude auth login` session (supports macOS Keychain & `~/.claude.json` detection without reading raw secrets).
  - **Codex CLI (`codex-cli`)** — uses the user's local `codex login` session. If `codex` is not installed yet, recommend a user-local install with zero `sudo`:
    `mkdir -p ~/.local && npm install --prefix ~/.local -g @openai/codex && ~/.local/bin/codex login`
    OpenAGI automatically searches `~/.local/bin`, Homebrew, `nvm`, `volta`, `bun`, and `PATH`.
  - **ChatGPT Plan (`chatgpt`)** — browser OAuth sign-in on `/setup` with no CLI required.
- **API keys or local/on-device models:** Direct the user to `/setup` (or Model Settings) to enter an **Anthropic** or **OpenAI** API key, configure **Local Ollama / LM Studio** (`local`), or enable **Apple Intelligence** (`on-device`) on a compatible Mac/iPhone.
- **Strict secret rule:** Never ask for, echo, or inspect API keys, dashboard tokens, Keychain entries, or `.env` files in chat.

### 1. Fast Harness & Provider Auto-Discovery (`GET /coding/api/discover`)
Check what is already installed and signed in on this host (and on any paired remote nodes) without opening or reading any secret files:
- Call `GET /coding/api/discover`.
- The response returns:
  - `harnesses`: availability, authentication status, session count, workspace count, and data path for all **7** supported harnesses:
    - **Paseo** (`paseo`) — `~/.paseo`
    - **Codex** (`codex`) — `~/.codex`
    - **Claude Code** (`claude`) — `~/.claude`
    - **Cursor** (`cursor`) — `~/Library/Application Support/Cursor`, `~/.config/Cursor`, `~/.cursor`
    - **Conductor** (`conductor`) — `~/.conductor`, `~/conductor/workspaces`, `conductor.db`
    - **Antigravity** (`antigravity`) — `~/.gemini/antigravity-cli`, `~/.gemini/antigravity`
    - **OpenCode** (`opencode`) — `~/.local/share/opencode`, `~/.opencode`
  - `providers`: readiness of local model providers (`claude-cli`, `codex-cli`, `chatgpt`, `local` / Ollama) so the user can reuse existing subscriptions immediately without hunting for API keys.
  - `remoteNodes`: any paired remote daemons registered on this Hub along with online/offline status and advertised capabilities.

### 2. 1-Click Day-1 Bootstrap (`POST /fleet/api/bootstrap`) & Unified Import
Get the user's workspace populated in minutes with Day-1 bootstrap and read-only history import:
1. **1-Click Day-1 Bootstrap (`POST /fleet/api/bootstrap`):**
   - Discovers local git repositories and active harness workspaces on this machine.
   - Auto-pins active projects, seeds starter goals / Project Charters, and configures the **3×/day Chief-of-Staff brief schedule** (Morning / Midday / Evening) with sensible quiet hours.
   - Follow up with `fleet_portfolio` to summarize active, blocked, and merge-ready work in plain English.
2. **Preview Unified Import (dry-run, zero writes):** `POST /coding/api/import/preview` with `{}` (omitting `sources` scans all **7** harnesses by default: `["paseo", "codex", "claude", "cursor", "conductor", "antigravity", "opencode"]`). Show counts of new chats, deduped cross-source aliases, and the privacy report (`skippedSecretFiles`, `droppedFields`, `redactedTokens`).
3. **Run Read-Only Import:** `POST /coding/api/import/run` with `{}` (or an explicit `sources` subset and optional `hostNodeId` for a paired remote node).
   - **3-tier cross-source deduplication:** Paseo-hosted Codex, Claude Code, Cursor, Antigravity, Conductor, and OpenCode sessions automatically collapse into a single canonical chat without duplicate events.
   - **Strict privacy & redaction:** `.env*`, `*.key`, `*.pem`, `auth.json`, `daemon-keypair.json`, `antigravity-oauth-token`, and credentials files are never opened. Secret fields (like `launchEnv` or `apiKey`) are stripped and inline tokens are redacted before persistence or FTS5 indexing.
   - **Unified Deep Search:** Immediately after import, `GET /coding/api/search?query=...` searches both imported coding transcripts and Supervisor/fleet conversations together.

### 3. Zero-to-One Onboarding Playbooks
Offer these focused playbooks one at a time based on what the user wants next (never enable optional integrations unprompted):
- **Audit & Map Projects:** Run `POST /fleet/api/bootstrap`, `fleet_portfolio`, and `GET /coding/api/discover` to map local git repos and all 7 harnesses, propose pinned projects & starter goals, and highlight active, blocked, and merge-ready work.
- **Learn How I Work:** Ask 3 crisp, one-at-a-time questions — (1) top active projects/goals, (2) preferred check-in cadence & safe autonomy, (3) Hard Red Lines — and persist them via `remember` and `fleet_organize_project`.
- **Set Up Workspace & Daily Briefs:** Confirm pinned projects, Morning/Midday/Evening 3×/day Chief-of-Staff brief schedule, and quiet hours.
- **Import Agent Chats:** Run dry-run preview (`POST /coding/api/import/preview`) then read-only import (`POST /coding/api/import/run`) across all 7 harnesses and deliver a concise digest.
- **Pair iPhone / Watch / Remote Nodes:**
  - For **iPhone / Apple Watch / Android**, run `openagi pair-phone` on the main host and pair from the companion app over a private network or authenticated HTTPS URL.
  - For **remote Macs or Linux dev boxes**, install OpenAGI on the remote machine and run `openagi pair <main-url>` with the Hub's enrollment token. Confirm the node appears `online` in `GET /coding/api/discover` (`remoteNodes`) with `coding-import`, then run `/import/preview` and `/import/run` with `{ "hostNodeId": "<remoteNodeId>" }`. Secret stripping and redaction run **on the source node** before any chunk crosses the network, and resumable byte-offset watermarks prevent duplicates across reconnects.

### 4. Respecting Native Agent Harness Single-Writer Boundaries
Never hijack or corrupt a session owned by another live coding harness:
- **Paseo (`linked_live`):** Paseo sessions stay natively owned and steered through Paseo's queue/RPC bridge.
- **Standalone Codex & Claude Code:** Verified resumable only when no live writer lock (`thread-writer-locks/*.lock`) or active peer PID holds the session and the workspace directory exists; otherwise imported safely as `history_only`.
- **Cursor, Conductor, Antigravity, and OpenCode:** Always imported strictly read-only as `history_only` (`cursor_hosted`, `conductor_hosted`, `antigravity_hosted`, `opencode_hosted`) so OpenAGI never writes into Cursor's workspace storage, Conductor's SQLite DB, Antigravity's brain directory, or OpenCode's session store.
- When the user wants to continue work from a `history_only` archive, start a clean follow-up session in an isolated worktree or Paseo workspace rather than mutating the original harness state.

User asked: {{input}}
