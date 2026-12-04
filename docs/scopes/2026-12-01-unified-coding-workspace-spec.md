# OpenAGI Unified Coding-Agent App: Architecture Spec & Phased Backlog
**Initiative:** OpenAGI as the Single Coding-Agent App (Separate from BuildBetter Team Visibility)  
**Status:** Reviewable Scoping Spec (Product / Architecture / Design — No Feature Implementation Yet)  
**Companion Checkpoint:** [2026-12-01-unified-coding-workspace-checkpoint-1.md](./2026-12-01-unified-coding-workspace-checkpoint-1.md)  
**Baseline Audits:** OpenAGI `origin/main` (`eed7a156`, v0.0.94) · Upstream Paseo `v0.18.1` (`57bdc689cc2db3b310e3588cf535137114a317d4`, Apache-2.0)

> [!IMPORTANT]
> **Design North Star:** Make OpenAGI the **only app a user needs to open** on Mac and iPhone/Android for all coding-agent work—browsing projects, searching history, starting/reopening/replying to chats, approving tools, reviewing diffs/PRs, and handling failover—**without forcing migration** off Paseo, Codex, Claude Code, or Antigravity, and **never creating duplicate writers** on a chat.

---

## 1. Canonical Chat Identity, Data Ownership, & Reversibility

### 1.1 Decoupled Identity Model
Today OpenAGI keys coding threads by volatile backend coordinates (`paseo:<serverId>.<agentId>`, `codex:<id>`, `claude:<id>`, `antigravity:<id>`). Moving a chat across providers (failover), importing historical archives, or switching a future turn from linked to direct breaks continuity.

OpenAGI introduces a **stable canonical hierarchy** owned solely by OpenAGI, completely independent of whichever backend executed any given turn:

```mermaid
erDiagram
    PROJECT ||--o{ WORKSPACE : contains
    PROJECT ||--o{ CHAT : groups
    WORKSPACE ||--o{ CHAT : scopes
    CHAT ||--|{ TURN : has_ordered
    CHAT ||--o{ PROVENANCE_LINK : mapped_from
    CHAT ||--o| EXECUTION_BINDING : routes_via
    CHAT ||--o{ QUEUE_ITEM : buffers
    CHAT ||--o{ APPROVAL_CARD : gates
    TURN ||--o{ ARTIFACT_REF : attaches
```

| Entity | Canonical ID | Ownership & Semantics |
|---|---|---|
| **Project** | `prj_<uuidv7>` | Logical repository/project (canonical git remote slug e.g. `org/repo`, or normalized local/remote root path + user alias). Independent of host or worktree. |
| **Workspace** | `wks_<uuidv7>` | Concrete working directory or git worktree on a specific `hostNodeId` (`cwd`, `worktreeRoot`, `kind: local_checkout \| worktree \| directory`, `branch`, `baseBranch`, `prRefs[]`). |
| **Chat** | `chat_<uuidv7>` | **Immutable OpenAGI chat identity.** Survives archive/unarchive, provider failover, host reconnect, importer re-runs, and runner transitions. |
| **Turn** | `turn_<uuidv7>` | One logical prompt→response cycle (user message + streamed assistant blocks + tool calls + approvals + error/interrupt + usage metrics). **Each turn records its own `executedBy`** (`direct:codex`, `direct:claude`, `linked:paseo`, `linked:codex-cli`, `linked:claude-peer`, `linked:antigravity`) and `hostNodeId`. |
| **ProvenanceLink** | `(sourceKind, hostNodeId, externalId)` | Many-to-one mapping from external records (Paseo agent, Codex rollout, Claude JSONL, Antigravity conversation) to one `chatId`. Preserves original IDs, file paths, watermarks, and dedup rationale without mutating external sources. |
| **ExecutionBinding** | Attached to `Chat` | Current routing mode (`history_only \| linked_live \| verified_resumable \| direct_owned`), target `hostNodeId`, runner driver, external handle (if linked), and active `WriterLease`. |

### 1.2 Canonical Storage Layout & Data-Dir Contract
Per OpenAGI's `openagi-data-dir-boot` and `openagi-sqlite-test-isolation` contracts, **all persistent state defaults through `resolveDataDir()`** (never cwd-relative `.openagi/`), with directory mode `0700` and file mode `0600` (`writeJsonAtomic`):

```text
<OPENAGI_DATA_DIR>/coding/
  projects.json                # Atomic registry of canonical Projects
  workspaces.json              # Atomic registry of Workspaces across hosts
  chats/
    <chatId>/
      meta.json                # Chat metadata, executionBinding, provenance[], archive state
      events.jsonl             # Append-only canonical event log (turns, messages, tools, approvals, diffs, failover)
      artifacts/               # Redacted bounded artifacts (diffs, patches, subagent summaries, attachment refs)
  indexes/
    coding-fts.db              # SQLite FTS5 index (PRAGMA busy_timeout = 5000; rebuildable from chats/*/events.jsonl)
    provenance-map.json        # Fast lookup (sourceKind + hostNodeId + externalId) -> chatId
  imports/
    jobs.json                  # Resumable import job records & preview reports
    watermarks.json            # Per-(hostNodeId, sourceKind, file/cursor) incremental import cursors
  leases/
    writer-leases.json         # Active single-writer lease table with TTL & fencing token
```

- **Durability & Rebuildability:** `events.jsonl` + `meta.json` are the ground truth. `coding-fts.db` is strictly a derived index (mirroring `src/session-index.js` rebuild-from-transcripts discipline) and degrades gracefully to JSONL scan if `node:sqlite` is unavailable.
- **Privacy & Isolation Boundary:** `<OPENAGI_DATA_DIR>/coding/` is **strictly private to the owner by default**. Nothing in `coding/` is ever pushed to BuildBetter, team feeds, or external webhooks. Any sharing requires an explicit user-triggered export action.

### 1.3 Export & Reversibility Contract
Users must never feel trapped in OpenAGI:
1. **Lossless Open Export (`openagi coding export` & Mac/Phone Settings):**
   - Exports selected Projects, Chats, or full archive into a self-contained directory or `.tar.gz` bundle containing:
     - `manifest.json` (schema version, exportedAt, redaction status, provenance index)
     - `chats/<chatId>.jsonl` (standard normalized event stream)
     - `chats/<chatId>.md` (human-readable Markdown transcript with tool summaries & PR links)
     - `artifacts/` (saved patches/diffs/attachments)
   - Runs the secret redactor on export by default (with explicit confirmation required if the owner ever requests unredacted local backup).
2. **Non-Destructive Linking & Zero Forced Migration:**
   - Importing from `~/.paseo`, `~/.codex`, or `~/.claude` is **strictly read-only** against external directories.
   - Detaching a linked chat in OpenAGI leaves the underlying Paseo/Codex/Claude session untouched on disk.
   - Direct-owned Codex/Claude sessions write standard provider-native session files (`~/.codex/sessions/...` via `codex app-server`, `~/.claude/projects/...` via `@anthropic-ai/claude-agent-sdk`), so the user can always resume a direct OpenAGI chat natively in `codex resume <id>`, `claude --resume <id>`, or Paseo later (**true bidirectional reversibility**).

---

## 2. Execution Model Comparison, Coexistence, & Single-Writer Routing

### 2.1 OpenAGI Direct Execution vs Live Linked Sessions

| Dimension | OpenAGI Direct Execution (Phase 3 Pilot) | Linked Live: Paseo (`@getpaseo/client@0.18.1`) | Linked Live: Standalone Codex | Linked Live: Standalone Claude Code | Linked Live: Antigravity |
|---|---|---|---|---|---|
| **Turn Transport** | OpenAGI Node spawns & owns `codex app-server` (JSON-RPC stdio) or `@anthropic-ai/claude-agent-sdk` (`Query`) | Persistent WS RPC to Paseo daemon (`ws://127.0.0.1:6767/ws` or `wss://` / multi-host `hostApi`) | CLI-owned idle: `codex exec resume`; App-owned: read-only / explicit UI handoff only | Live peer: `peer-relay` (`SendMessage`); Idle non-Conductor: `claude -p --resume` | Paseo ACP (`plugins/antigravity-provider`) OR local `agentapi send-message` |
| **Live Streaming** | Native token, reasoning, tool-call, & diff deltas directly into OpenAGI SSE/WS | Native `agent_stream` WebSocket deltas via persistent `@getpaseo/client` subscription | Batch/tail polling only (no live token stream) | Batch/tail polling only (no live token stream) | Paseo ACP stream (if via Paseo) or step DB polling |
| **Mid-Turn Queue / Steer / Interrupt** | Full control: OpenAGI hub `ConversationQueue` + native `interrupt()` / `steer()` | Full control via `activeTurnBehavior` (`queue` / `steer` / `interrupt`) + OpenAGI queue receipts | No mid-turn steer; queue on OpenAGI hub until idle | Live peer waits/relays; no structured mid-turn interrupt without risking fork | Busy-gated: OpenAGI queues until `RUN_BUSY` clears (via Paseo ACP supports cancel) |
| **Interactive Tool Approvals** | Full native approval cards (`CanUseTool` callback / Codex JSON-RPC approval prompt) | Full native `pendingPermissions` & question cards answered via Paseo RPC | **Not supported** remotely (must answer in Codex Desktop or run pre-approved CLI) | **Not supported** remotely for standalone CLI (live peer blocks on terminal) | Via Paseo ACP if Paseo-hosted; otherwise **answer in Antigravity app** |
| **Worktree & Diff** | OpenAGI-managed worktree + local `git status`/`git diff` service | Paseo-managed worktree + OpenAGI node `git diff` service (read-only) | Read-only `git diff` on workspace `cwd` | Read-only `git diff` on workspace `cwd` | Read-only `git diff` on workspace `cwd` |
| **Restart & Offline Recovery** | Hub queue survives restart; direct runner detects orphaned PID on boot, marks interrupted turn honestly, resumes native session ID on next turn | Paseo daemon holds session state; OpenAGI reconciles via `clientMessageId` (`reconcilePaseoReceipt`) | Hub holds queued turn until host online & writer lock free | Hub holds queued turn until host online & peer/session verified | Hub holds queued turn until host online & LS reachable |
| **Multi-Provider Breadth** | Focused on top 2 workhorses (**Codex** + **Claude Code**) | **All Paseo providers** (Codex, Claude, Antigravity ACP, OpenCode, Pi, Muse, Copilot, custom plugins) | Codex only | Claude Code only | Antigravity only |
| **Best Role in OpenAGI** | Primary self-contained execution engine when user wants OpenAGI-only runtime | Coexistence hub for existing Paseo sessions, ACP plugins, Antigravity, PTY/browser workflows | Seamless continuity for existing CLI/Desktop Codex threads | Seamless continuity for existing CLI/Conductor Claude threads | First-class linked companion without rebuilding Antigravity |

### 2.2 Coexistence on a Project (Zero Forced Migration)
A single OpenAGI **Project** (e.g., `acme/billing-service`) routinely has multiple concurrent Chats running across different harnesses and hosts simultaneously:
- `chat_01` (MacBook · **Linked Paseo** · `worktree/fix-webhooks`)
- `chat_02` (MacBook · **Linked Antigravity** · `worktree/ui-audit`)
- `chat_03` (Remote Linux Node `build-01` · **Direct OpenAGI / Codex** · `worktree/billing-retry`)
- `chat_04` (MacBook · **History-Only Imported Claude** · archived Q3 migration)

**Coexistence Rules:**
1. **Worktree-Level Isolation:** OpenAGI Direct Execution **never** launches a new direct session inside a directory currently claimed by an active Paseo worktree, Conductor workspace, or dirty checkout with an active external writer lock. New direct chats default to a fresh OpenAGI-managed git worktree (`~/.openagi/worktrees/<project>/<slug>`) unless the user explicitly selects an idle local checkout.
2. **Read-Only Observation of Peer Workspaces:** OpenAGI's git diff service and importers read peer checkouts/databases strictly read-only (`git --no-optional-locks status/diff`, SQLite immutable/read-only mode), never modifying `.git/index` or external DB locks.
3. **No Silent Takeover:** OpenAGI **never** auto-converts a linked Paseo/Codex/Claude chat into a Direct OpenAGI chat. Changing execution ownership requires either (a) explicit user action ("Continue in OpenAGI Direct" → forks/continues cleanly with lineage link or verifies external writer is closed) or (b) explicit Provider Failover (which creates a linked successor binding with full handoff lineage).

### 2.3 Single-Writer Routing Contract (Hard Invariant)
**Invariant:** *At any instant `t`, at most ONE execution writer may hold write authority over a canonical `chatId` (and at most ONE active turn may mutate its backing provider session).*

Every turn dispatch passes through a single deterministic **Write Router** on the OpenAGI Hub:
1. **Acquire Per-Chat Fencing Lease (`WriterLease`):**
   - Stored in `<OPENAGI_DATA_DIR>/coding/leases/writer-leases.json`: `{ chatId, leaseId, fencingToken (monotonic uint64), holderKind, hostNodeId, requestId, acquiredAt, expiresAt }`.
   - Acquisition is atomic per `chatId`. If a valid lease already exists for a different `requestId`, the incoming message is **queued** in `ConversationQueue` (or triggers an explicit user-confirmed `interrupt` on the *same* bound runner—never spawning a second runner!).
2. **Runner-Specific External Writer Preflight (Fail-Closed):**
   - **Direct (`direct_owned`):** Verify no live external process holds the native session ID (check Codex writer locks + Claude live peer PIDs + Paseo active agents referencing the same native session ID). If an external writer appeared (e.g., user opened the session manually in Codex CLI), **fail closed** → refuse direct write, surface banner *"External writer active on host X — view-only until closed or switch to linked"*.
   - **Linked Paseo (`linked_live:paseo`):** Route exclusively through `deliverPaseo` with idempotent `clientMessageId`; never fall back to `codex-exec` or `claude-resume` on a Paseo-owned agent!
   - **Linked Codex (`verified_resumable:codex`):** Enforce all existing guards from `src/fleet/executor.js:307-314` (`!writerLocked`, `!codexAppOwned`, `!codexExecBarred`, `originator !== CONDUCTOR_CODEX_ORIGINATOR`). If any guard trips → block write and offer safe action (*Open in Codex/Conductor* or *Start linked follow-up chat*).
   - **Linked Claude (`linked_live:claude` / `verified_resumable:claude`):** Never run `claude -p --resume` when a live peer PID exists or `conductorHosted === true` (`executor.js:323-329`).
   - **Linked Antigravity (`linked_live:antigravity`):** If Paseo-hosted, route via Paseo ACP only; if standalone, check `RUN_BUSY` and `blockedOnOwner` before `agentapi send-message`.
   - **History-Only (`history_only`):** Write Router **always rejects** direct replies (`409 history_only`). User must explicitly click **Reopen / Verify Resume** or **Start New Follow-Up Chat (with summary context)**.
3. **Host Reachability Guard:** If `hostNodeId` is offline (read-time `statusFor(lastSeenAt) !== "online"`), the turn remains in the hub queue (`status: waiting_for_host`) with zero duplicate dispatch onto another host!

---

## 3. Multi-Source Importers Specification (Local & Paired Remote)

### 3.1 Supported Sources & Exact Provenance Mapping

| Importer | Local / Remote Disk Sources | Live RPC Companion | Key Metadata Extracted | Transcript & Artifact Coverage |
|---|---|---|---|---|
| **1. Paseo Importer** | `$PASEO_HOME/projects/projects.json`, `$PASEO_HOME/projects/workspaces.json`, `$PASEO_HOME/agents/<projDir>/<agentId>.json` (`agent-storage.ts:54-94, 541-544`) | `@getpaseo/client@0.18.1` (`hosts.list`, `agents.list({ includeArchived: true, includeBackground: true })`, `agents.timeline` / `fetch_agent_timeline`) | `projectId`, `rootPath`, `customName`, `workspaceId`, `cwd`, `worktreeRoot`, `branch`, `baseBranch`, `isPaseoOwnedWorktree`, `archivedAt`, `labels`, `provider`, `model`, `thinkingOptionId`, `persistence.sessionId`, `runtimeInfo.sessionId`, `sessionMetrics`, `autoArchivedChangeRequestUrl` | **Important v0.18.1 finding:** `agent-timelines/` is obsolete. Transcripts are pulled via (a) live Paseo RPC timeline when daemon is reachable, OR (b) resolving `persistence.sessionId` into the underlying Codex/Claude JSONL on the same host! Archives included (`archivedAt != null`). **NEVER import `launchEnv` or `daemon-keypair.json`.** |
| **2. Standalone Codex Importer** | `$CODEX_HOME/state_5.sqlite` (`threads` table), `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`, `$CODEX_HOME/history/history.jsonl` (prompt fallback only) | None (read-only SQLite + JSONL); writer lock check via `readWriterLocks` | `id`, `rollout_path`, `cwd`, `title`/`name`, `archived`, `git_branch`, `git_origin_url`, `model`, `model_provider`, `source`, `thread_source`, `originator`, `updated_at` | Full `rollout-*.jsonl` event stream (`session_meta`, `turn_context`, `response_item`, `event_msg`), cleaned user prompts (`cleanCodexUserText`), assistant messages, tool calls (`exec_command`, `apply_patch`), PR URLs & `attach_artifact` refs. Strips encrypted Fernet blobs (`gAAAAA...`) cleanly. **NEVER import `auth.json` or `codex-lb.env`.** |
| **3. Standalone Claude Code Importer** | `$CLAUDE_CONFIG_DIR/projects/<encoded-cwd>/<uuid>.jsonl`, `<uuid>/subagents/*.jsonl`, `$CLAUDE_CONFIG_DIR/sessions/<pid>.json` (live PID status only) | None (read-only JSONL + PID check) | Session UUID, decoded/recorded `cwd`, git branch (from JSONL metadata), model, timestamps, live PID status (`busy`/`waiting`/`idle`), Conductor marker | Full user + assistant content blocks (`text`, optional `thinking`, `tool_use`, `tool_result` + structured patch diffs), nested subagent JSONL summaries stored as linked artifacts, PR refs. **STRICT DENYLIST:** skip `<pid>.<hash>.key`, `.credentials.json`, OAuth files. |

### 3.2 Local & Paired Remote Host Acquisition
To import from **paired remote hosts** (e.g., a home Mac mini, work laptop, or Linux build box) without SSH hacks or copying raw credentials across the network:
1. Each paired OpenAGI node advertises a read-only `coding-import` capability through `NodeControlBroker` (`src/node-control.js`) with 4 bounded operations:
   - `import.discover({ sources[] })` → checks availability of Paseo/Codex/Claude roots on that node, returns counts & timestamps (zero content).
   - `import.preview({ sources[], filters })` → runs dry-run scan + redaction count + cross-source alias extraction on the remote node; returns manifest of candidate chats (metadata + dedup keys + byte estimates, no full transcripts).
   - `import.pull_chunk({ jobId, cursor, maxBytes: 512_000 })` → streams normalized, **already-redacted** canonical chat/event chunks with per-chunk SHA-256 checksums and updated watermarks.
   - `import.verify_resumable({ externalRefs[] })` → checks live locks, cwd existence, binary availability, and ownership rules on the remote host.
2. **Security Boundary:** Secret redaction & file denylisting execute **on the source node BEFORE any bytes cross the network** to the hub! No arbitrary file paths are accepted from the caller—only allowlisted provider roots (`PASEO_HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`).

### 3.3 Preview, Selection, & Resumable Repeat Imports
- **Step 1 — Preview (Dry Run):** Produces a deterministic `ImportPreview` before writing a single chat:
  - Breakdown by Host × Source (`Paseo`, `Codex`, `Claude`) × Project.
  - Exact counts: `newChats`, `updatedChats` (new turns appended), `dedupedAliases` (e.g., "14 standalone Codex sessions matched existing Paseo chats — will merge provenance, not duplicate"), `archivedCount`, `secretsRedactedCount`, `skippedFilesCount`, estimated disk size.
  - Classification preview: count of `linked_live`, `verified_resumable`, and `history_only` chats.
- **Step 2 — Selection Controls:** User can filter before confirming:
  - Hosts (local + any online paired remote nodes)
  - Sources (`Paseo`, `Codex`, `Claude`)
  - Projects (multi-select)
  - Scope: `Active only` vs `Active + Archived`, date range (`Last 30d / 90d / All`), optional toggles for `Include tool outputs (capped 64 KB)` and `Include subagent transcripts`.
- **Step 3 — Resumable Incremental Repeat Imports:**
  - Every import run creates a persisted `ImportJob` (`id`, `status: running | paused | completed | failed`, `selection`, `processedCount`, `totalCount`, `watermarkSnapshot`).
  - Per-source watermarks (`watermarks.json`) store `{ hostNodeId, sourceKind, externalId, filePath, inode, byteOffset, lastEventHash, lastImportedAt }`.
  - If the laptop sleeps, network drops, or daemon restarts mid-import, re-running resumes from the exact last committed chunk/byteOffset with **idempotent turn/message upsert** (keyed by deterministic `sourceEventId` or `(chatId, sourceKind, externalSeq, contentHash)`), guaranteeing zero duplicate messages.

### 3.4 Cross-Source Deduplication Algorithm (Including Paseo-Mirrored Codex/Claude)
A major real-world hazard is importing the same conversation twice—once from Paseo and once from `~/.codex/sessions/` or `~/.claude/projects/` (or from Conductor-hosted Claude + standalone Claude):

1. **Tier 1 — Exact Cryptographic/Native Alias Match (Authoritative, Auto-Merge Provenance):**
   - Extract normalized alias keys from Paseo `StoredAgentRecord`:
     - `persistence.sessionId` and `runtimeInfo.sessionId`:
       - If `provider === "codex"` → `alias = (hostNodeId, "codex", sessionId)`
       - If `provider === "claude"` → `alias = (hostNodeId, "claude", sessionId)`
       - If `provider === "antigravity"` and `sessionId` starts with `plugin:` → parse JSON wrapper `data.conversationId` → `alias = (hostNodeId, "antigravity", conversationId)`
     - Paseo `labels["migration.source"]` + `labels["migration.sourceId"]` → explicit migrated alias.
   - When a standalone Codex or Claude record arrives with `(hostNodeId, kind, sessionId)` matching an existing `provenance-map.json` entry:
     - **Collapse into the same `chatId`!**
     - Append the second `ProvenanceLink` to `chat.provenance[]`.
     - **Precedence for `executionBinding`:** Live Paseo (`linked_live:paseo`) takes precedence over standalone Codex/Claude when Paseo is actively managing the session (preventing split-brain writes!).
     - **Precedence for Transcript Completeness:** Merge the richer event stream (e.g., standalone JSONL often retains full historical turns before Paseo's window, while Paseo adds `clientMessageId`, workspace/PR metadata, and live deltas); deduplicate overlapping messages by normalized `(role, timestamp ± 5s, sha256(normalizedText))`.
2. **Tier 2 — Heuristic Candidate Match (Cross-Host or Missing Alias — Never Silent!):**
   - If Tier 1 finds no exact ID match, check `(canonicalRepoSlug, normalizedBranch, sha256(firstUserPromptNormalized), createdAt ± 120s)`.
   - Mark as `possibleDuplicateOf: chatId` in the Import Preview for explicit user confirmation rather than silently merging.
3. **Tier 3 — User Merge / Split:**
   - Because `events.jsonl` tags every event with its `provenanceId`, any merged chat can be cleanly split later if two distinct sessions were ever combined.

### 3.5 Chat Executability State Machine: `history_only` vs `linked_live` vs `verified_resumable`

```mermaid
stateDiagram-v2
    [*] --> history_only: Imported archive / missing cwd / unverified CLI ownership / deleted external session
    [*] --> linked_live: Active Paseo agent OR live Claude peer PID OR reachable Antigravity LS
    [*] --> verified_resumable: Idle Codex (CLI-owned, unlocked, cwd exists) OR idle non-Conductor Claude (cwd exists)

    history_only --> verified_resumable: User runs "Verify Resume" (cwd + binary + ownership pass)
    history_only --> linked_live: External daemon reconnects & claims alias
    history_only --> direct_owned: User clicks "Start Follow-Up in OpenAGI" (creates linked child or new direct binding)

    verified_resumable --> linked_live: Turn resumed via linked adapter (process active)
    verified_resumable --> history_only: Host retired / cwd deleted / writer lock conflict detected
    verified_resumable --> direct_owned: User explicitly promotes to Direct OpenAGI Runner (Phase 3, no external writer)

    linked_live --> verified_resumable: External process exits cleanly & ownership verified
    linked_live --> history_only: External session archived / deleted / unrecoverable

    direct_owned --> history_only: Chat archived or host retired
    direct_owned --> linked_live: User explicitly detaches / hands back to Paseo
```

**Verification Gates for `verified_resumable` (Fail-Closed):**
- **Codex:** `cwd` exists on `hostNodeId` AND `codex` binary resolves AND `!writerLocked` AND `!codexAppOwned` AND `!codexExecBarred` AND `originator !== CONDUCTOR_CODEX_ORIGINATOR`. Otherwise strictly `history_only` (or `linked_live` if Paseo-owned).
- **Claude Code:** `cwd` exists on `hostNodeId` AND `claude` binary resolves AND `!conductorHosted` AND no live peer PID conflict.
- **Paseo:** Agent exists on Paseo host AND `!archivedAt` (or explicitly unarchivable) AND host reachable → `linked_live`. Archived Paseo agents import as `history_only` with one-click **Unarchive & Reopen** action.

### 3.6 Secret Exclusion & Synthetic Fixtures

**Hard Secret-Exclusion Rules (Applied Before Persistence & Before Network Transfer):**
1. **File Denylist (Never Opened):** `*.key`, `*keypair*.json`, `auth.json`, `.env`, `.env.*`, `credentials*.json`, `*token*`, `codex-lb.env`, `*.pem`, `*.p8`.
2. **Field Denylist (Always Dropped):** Paseo `StoredAgentRecord.launchEnv`, `config.mcpServers.*.env`, `config.mcpServers.*.headers`, raw HTTP Authorization headers, Fernet/sealed ciphertext blobs (`gAAAAA...`).
3. **Content Redaction:** Reuse & extend `redactSecrets()` (`src/fleet/contracts.js`) + structured regex/entropy detector for OpenAI (`sk-...`), Anthropic (`sk-ant-...`), GitHub (`ghp_`/`gho_`/`github_pat_`), AWS (`AKIA...`), Slack (`xox[baprs]-`), JWTs, Bearer tokens, and private key PEM blocks → replaced with `[REDACTED:<KIND>]` while incrementing `redactedCount` in the import report.

#### Synthetic Fixture A — Cross-Source Dedup (Paseo-Mirrored Codex Session)
```json
{
  "fixture": "dedup-paseo-mirrored-codex",
  "inputs": [
    {
      "sourceKind": "paseo",
      "hostNodeId": "node_mac_studio_01",
      "externalId": "paseo:srv_local.ag_9012",
      "workspace": { "project": "acme/payments-api", "branch": "fix/idempotency-key", "cwd": "/Users/dev/worktrees/payments-api/fix-idem" },
      "persistence": { "provider": "codex", "sessionId": "019a0000-0000-7000-8000-000000000101" },
      "launchEnv": { "OPENAI_API_KEY": "sk-proj-SYNTHETIC_DO_NOT_IMPORT" }
    },
    {
      "sourceKind": "codex",
      "hostNodeId": "node_mac_studio_01",
      "externalId": "019a0000-0000-7000-8000-000000000101",
      "rolloutPath": "/Users/dev/.codex/sessions/2026/11/28/rollout-2026-11-28T10-00-00-019a0000.jsonl",
      "cwd": "/Users/dev/worktrees/payments-api/fix-idem",
      "gitBranch": "fix/idempotency-key"
    }
  ],
  "canonicalOutput": {
    "chatId": "chat_019ad500-1111-7000-8000-000000000001",
    "projectId": "prj_acme_payments_api",
    "executionState": "linked_live",
    "executionBinding": { "mode": "linked_live", "runner": "paseo", "hostNodeId": "node_mac_studio_01", "externalRef": "srv_local.ag_9012" },
    "provenance": [
      { "sourceKind": "paseo", "hostNodeId": "node_mac_studio_01", "externalId": "srv_local.ag_9012", "role": "primary_writer" },
      { "sourceKind": "codex", "hostNodeId": "node_mac_studio_01", "externalId": "019a0000-0000-7000-8000-000000000101", "role": "transcript_backfill" }
    ],
    "redactionReport": { "droppedFields": ["launchEnv"], "redactedTokens": 0 }
  }
}
```

#### Synthetic Fixture B — Secret Redaction & History-Only Classification (Archived Claude Session)
```json
{
  "fixture": "claude-archived-redacted",
  "inputLine": {
    "type": "user",
    "uuid": "msg_syn_001",
    "timestamp": "2026-10-12T14:22:00Z",
    "cwd": "/Users/dev/repos/deleted-experiment",
    "message": { "role": "user", "content": "Test curl with Authorization: Bearer sk-ant-api03-SYNTHETIC1234567890" }
  },
  "canonicalEvent": {
    "chatId": "chat_019ad500-2222-7000-8000-000000000002",
    "turnId": "turn_019ad500-2222-7000-8000-000000000010",
    "executedBy": "linked:claude-cli",
    "executionState": "history_only",
    "historyOnlyReason": "cwd_missing_on_host",
    "role": "user",
    "text": "Test curl with Authorization: Bearer [REDACTED:ANTHROPIC_KEY]",
    "redactedCount": 1
  }
}
```

#### Synthetic Fixture C — Paired Remote-Host Import Preview & Resumable Watermark
```json
{
  "fixture": "remote-node-import-preview-and-watermark",
  "request": {
    "hostNodeId": "node_linux_build_01",
    "sources": ["paseo", "codex", "claude"],
    "selection": { "projects": ["acme/payments-api"], "includeArchived": true, "since": "2026-09-01T00:00:00Z", "includeSubagents": true }
  },
  "previewResponse": {
    "jobId": "imp_019ad500-3333-7000-8000-000000000003",
    "counts": { "newChats": 18, "updatedChats": 4, "dedupedAliases": 6, "archived": 9, "linkedLive": 5, "verifiedResumable": 4, "historyOnly": 13 },
    "privacy": { "skippedSecretFiles": ["auth.json", "4821.f01a.key", "daemon-keypair.json"], "droppedFields": ["launchEnv"], "redactedTokens": 3 },
    "estimatedBytes": 1482900
  },
  "resumableWatermark": {
    "hostNodeId": "node_linux_build_01",
    "sourceKind": "codex",
    "externalId": "019a0000-0000-7000-8000-000000000205",
    "inode": 91827364,
    "byteOffset": 524288,
    "chunkSha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "lastImportedAt": "2026-12-01T06:15:00Z"
  }
}
```

---

## 4. Mac & Phone UX Specification: Screens, State Transitions, & User Stories

### 4.1 Unified Information Architecture
- **Mac (`SupervisorWorkspaceWindow.swift` evolved into Unified Coding Workspace):**
  - **Column 1 (Left Rail — Projects & Smart Filters):** `Needs You` (badge = actionable decisions + approvals), `Search (⌘K)`, `Projects` (collapsible tree showing active & archived Chats, each with Host pill + State dot + Runner icon), `Hosts` (live online/offline pills), `Import / Sync`.
  - **Column 2 (Main Chat Canvas):** Sticky header (Project / Branch / PR pill · Host pill · Execution badge `[Direct | Paseo | Codex | Claude | Antigravity | History-Only]` · Settings popover for model/effort/permissions · Actions: Diff/PR drawer, Reopen/Archive, Failover, Open Externally), streamed canonical timeline (messages, collapsible tool calls, inline approval cards, failover dividers), **Queue Tray** above the composer (`Queued #1, #2` with Edit/Remove/Send Now), unified Composer (`Queue message` / `Send anyway` via `BusySendBehavior`).
  - **Column 3 (Collapsible Inspector Drawer — Right):** Tabs for `Diff & PR` (changed files, hunk viewer, CI checks, Merge / Admin Merge), `Approvals & Activity`, and `Session Info` (provenance links, writer lease, export button).
- **Phone (iOS `RootTabView.swift` + Android Compose):**
  - Adaptive 5-tab bar: `Today` · `Projects` (replaces fragmented session lists with true `Projects → Chats` navigation) · `Needs You` (unified badge) · `Chat` (current/recent coding or assistant chat) · `Hosts / Settings` (in toolbar/tab).
  - **Coding Chat Screen (Mobile):** Compact top bar (`Project · Branch · Host dot · Runner badge`), tappable `Diff (N)` & `PR #123` chips opening bottom sheets, inline Approval Card pinned above composer when blocking, durable Queue Receipt chips (`Queued #1 · Edit · Send now`), voice dictation + one-line Duo composer, offline banner with clear "Queued on Hub / Waiting for Host" copy.

### 4.2 Queue Receipt & Turn Lifecycle State Diagram

```mermaid
stateDiagram-v2
    [*] --> local_pending: User taps Send (client generates requestId)
    local_pending --> queued_on_hub: Hub accepts (ACK with queuePos & revision)
    local_pending --> offline_outbox: Phone/Mac offline (persisted in OutboundQueue)
    offline_outbox --> queued_on_hub: Reconnect drains idempotently (same requestId)

    queued_on_hub --> editing_lease: Any device clicks Edit (90s renewable hold lease)
    editing_lease --> queued_on_hub: Save (revision++) or Lease lapses
    queued_on_hub --> cancelled: User clicks Remove (before dispatch)
    queued_on_hub --> waiting_for_host: Host offline or external writer lock held

    waiting_for_host --> dispatching: Host online & WriterLease acquired
    queued_on_hub --> dispatching: Turn ahead completes (or Send Now interrupts it)

    dispatching --> streaming: Runner emits first delta / receipt confirmed
    streaming --> awaiting_approval: Tool permission or question card raised
    awaiting_approval --> streaming: Owner approves / answers (single-use idempotency)
    streaming --> completed: Turn finishes normally
    streaming --> interrupted: User clicked Stop / Send Now
    streaming --> failed_recoverable: Provider rate-limit / disconnect (offers Failover or Retry)
    dispatching --> unconfirmed_reconciling: Transport dropped mid-dispatch (reconciles by requestId before ever resending!)
    unconfirmed_reconciling --> streaming: Found on runner
    unconfirmed_reconciling --> failed_recoverable: Confirmed not delivered
```

### 4.3 User Stories, Screen Flows, & Acceptance Criteria (All 10 Core Flows)

| # | Flow | User Story | Key Screens & State Transitions | Acceptance Criteria |
|---|---|---|---|---|
| **U1** | **Projects → Chats** | *As a developer, I want to browse all my coding chats grouped by Project across Paseo, Codex, Claude, Antigravity, and Direct OpenAGI on Mac and phone.* | Mac Left Rail & Phone `Projects` tab → Project Detail → Chat List (`Active`, `Waiting`, `Archived` filter chips; Host & Runner badges). | 1. Every imported and live chat appears under its canonical Project (zero duplicate rows for Paseo-mirrored Codex/Claude). 2. Tapping a chat on Mac or phone loads the identical `chatId` and message history. 3. Archived chats are hidden by default and toggleable in one tap. |
| **U2** | **Search** | *As a developer, I want to search across all current, imported, and archived coding chats by keyword, PR number, file path, project, host, or provider.* | Mac `⌘K` Command/Search modal & Phone Search bar in `Projects` → FTS5 instant results with highlighted snippets, provenance/host badges, and jump-to-turn. | 1. Search returns matches from both active and imported archived chats in `< 200ms` p95 for 50k indexed messages. 2. Filters by `project`, `host`, `source`, `archived` compose cleanly. 3. Redacted secrets never appear in search snippets. |
| **U3** | **History** | *As a developer, I want full historical transcripts (messages, tool summaries, diffs, PR links) preserved in OpenAGI even after Claude prunes 30-day logs or Paseo archives a workspace.* | Chat Canvas with lazy reverse-pagination (`?beforeSeq=`), History-Only banner (*"Imported archive — read-only"* with `Verify Resume` & `Start Follow-Up` buttons). | 1. Full transcript loads in paginated chunks without blocking UI or spawning any provider process. 2. Deleting the external source file after import does not break viewing or searching the OpenAGI copy. |
| **U4** | **Start / Reopen / Reply** | *As a developer, I want to start a new coding chat, reopen an archived/sleeping chat, or reply to an active chat directly from Mac or phone.* | **New Chat sheet:** pick `Project` → `Host` → `Workspace/Worktree` → `Runner/Provider` (Direct Codex/Claude, Linked Paseo, etc.) + Model/Effort → Prompt. **Reopen:** transitions archived/sleeping chat to active with preflight check. | 1. Starting a chat assigns a stable `chatId` immediately before the first token arrives. 2. Replying to a `history_only` chat is blocked cleanly with 1-tap `Verify Resume` or `Start Follow-Up`. 3. Starting on a remote host requires explicit host selection when >1 host is online. |
| **U5** | **Queue Receipts** | *As a developer, I want clear receipts when I send a message while a chat is busy or offline, and I want to edit, remove, or Send Now from either Mac or phone.* | Inline Queue Tray above composer showing `Sending…` → `Queued #1 (Mac)` / `Queued #2 (iPhone)` → `Running` → `Delivered`, backed by hub `ConversationQueue` + `BusySendBehavior`. | 1. Sending from iPhone while Mac is viewing the same chat immediately shows the queued item on Mac with sender device label and position. 2. Editing holds a 90s lease so stale text never dispatches. 3. Concurrent edits from two devices fail closed with HTTP `409 revision_conflict`. 4. Network retry with the same `requestId` never creates a duplicate queued item. |
| **U6** | **Approvals** | *As a developer, I want to review and approve/deny tool calls and answer agent questions from Mac or phone (including push/Live Activity), whether the chat runs Direct or Linked.* | Unified Approval Card inline in Chat + mirrored in `Needs You` tab; shows exact command/file path/diff preview, `Approve`, `Deny`, `Always Allow (session)` with single-use `approvalId` + `revision`. | 1. Answering an approval on iPhone clears the card on Mac within 2s and resumes the turn. 2. Answering twice (e.g., Mac + iPhone tap race) is idempotent—second call gets `already_resolved`, never double-submitting. 3. Tool approvals for Antigravity standalone clearly state *"Approve in Antigravity app"* instead of faking an action. |
| **U7** | **Diff / PR** | *As a developer, I want to inspect uncommitted worktree diffs and GitHub PR status/checks/merge from Mac and phone without opening another IDE.* | Mac Right Drawer `Diff & PR` tab; Phone `Diff (N)` & `PR` bottom sheets; file list (`+add / -del`), unified diff viewer (syntax-colored, collapsed large generated files), PR CI checks, `Merge` + owner-only preview-consented `Admin Merge`. | 1. Uncommitted diff loads read-only from the chat's `hostNodeId` without mutating `.git/index`. 2. Large diffs (>500 KB or binary files) truncate safely with per-file expand. 3. `Admin Merge` remains strictly owner-only with preview-then-consent token (`routes.js:917-941`). |
| **U8** | **Host Choice** | *As a developer with a MacBook and a remote Linux/Mac node, I want to pick which machine runs a chat and always see honest live host status.* | Host Picker in New Chat & Import Wizard + `Hosts` status panel showing `nodeId`, name, role, live status derived from `lastSeenAt` (`online \| offline \| unknown`), installed runners (`Direct Codex`, `Direct Claude`, `Paseo v0.18.1`). | 1. Status is always computed at read time (`statusFor`), never replayed from stale cache. 2. Offline hosts are selectable for browsing/searching imported history and queueing, clearly badged `Offline`, and disabled for immediate new direct starts with clear guidance. |
| **U9** | **Offline & Restart Recovery** | *As a developer, if my phone loses signal, my Mac sleeps, or the daemon restarts mid-turn, I want zero lost messages and zero duplicate sends.* | Offline banner + OutboundQueue badge on phone; reconnect reconciliation banner (*"Reconnecting & verifying in-flight turn…"*); honest interrupted-turn marker on hard daemon crash. | 1. Queued messages persist across hub restart and resume automatically in arrival order. 2. If a daemon restarts mid-stream, the interrupted turn is marked `interrupted_by_restart` (never silently re-run without confirmation). 3. Reconnecting phone reconciles by `requestId` against hub & Paseo receipts before ever retrying. |
| **U10** | **Failover & No Duplicate Writers** | *As a developer, when a provider hits a rate/usage limit I want guided failover on the same OpenAGI chat, and I never want two writers colliding on the same chat or worktree.* | Inline limit banner (`Usage limit hit — Failover to Claude Opus / Codex?`) + Writer Lock Banner (*"Locked by external Codex app — read-only until closed"*). | 1. Failover keeps the **exact same `chatId`**, writes a `failover_handoff` divider event into `events.jsonl`, passes a bounded redacted context brief, and atomically transfers `executionBinding` after closing/parking the old writer. 2. Concurrent write attempts from two devices or an external writer + OpenAGI direct runner are rejected by `WriterLease` + preflight with zero duplicate turns. |

---

## 5. Phased Rollout Plan & Prioritized Backlog

### 5.1 Rollout Overview

```mermaid
flowchart LR
    C1["Checkpoint 1\nGap Matrix & MVP Sign-Off"] --> P1["Phase 1\nCanonical Store, Importers\n(Local + Remote) & Unified UI"]
    P1 --> P2["Phase 2\nLive Linked Adapters, Queue Receipts,\nApprovals, Diff/PR & Failover"]
    P2 --> P3["Phase 3\nIsolated Direct-Run Pilot\n(Remote Node + Mac-to-Phone Handoff\nAlongside Live Paseo Chat)"]
    P3 --> P4["Phase 4 (Optional)\nMulti-Node Direct Expansion,\nManaged Worktrees & Relay"]
```

### 5.2 Phase 1 — Canonical Store, Multi-Source Importers, & Unified Mac/Phone UI (MVP Part 1)
**Goal:** OpenAGI becomes the single source of truth for browsing, searching, and exporting all coding-agent history across Mac & phone—read-only against external tools, zero migration risk.
- **B1.1 Canonical Coding Store & FTS5 Index** (`src/coding/store.js`, `src/coding/index.js`): `Project`, `Workspace`, `Chat` (`chat_<uuidv7>`), append-only `events.jsonl`, `provenance-map.json`, SQLite FTS5 (`busy_timeout=5000`), `resolveDataDir()/coding/`, owner-only permissions (`0700`/`0600`).
- **B1.2 Secret Scanner & Redaction Pipeline** (`src/coding/redact.js`): File denylist, field denylist (`launchEnv`, `*.key`, `auth.json`), content secret scanner + redaction counters.
- **B1.3 Local Importers (Paseo v0.18.1 + Codex + Claude Code)** (`src/coding/importers/{paseo,codex,claude}.js`): Disk + optional Paseo RPC transcript hydration, archive coverage, subagent & PR extraction, 3-tier cross-source dedup (including Paseo-mirrored Codex/Claude & Antigravity `plugin:` wrapper), `history_only` / `linked_live` / `verified_resumable` classification, dry-run Preview, Selection filters, and resumable `watermarks.json`.
- **B1.4 Remote Node Import Capability** (`src/coding/remote-import.js`, extend `src/node-control.js` & `src/fleet/remote.js`): Chunked redacted pull over enrolled-node control broker with SHA-256 verification.
- **B1.5 Export & Reversibility CLI + API** (`POST /coding/export`, `openagi coding export`): Lossless JSONL + Markdown + artifacts bundle.
- **B1.6 Unified `Projects → Chats`, Search, & History UI (Mac + iOS/Android):** Mac `SupervisorWorkspaceWindow` + iOS `Projects` tab + shared models, global FTS5 search, archived filter, read-only history banner, Import Preview/Selection wizard.

### 5.3 Phase 2 — Live Linked Adapters, Queue Receipts, Approvals, Diff/PR, & Recovery (MVP Part 2)
**Goal:** OpenAGI becomes a daily-driver **active controller** for all linked sessions across Mac & phone without leaving the app.
- **B2.1 Upgrade & Stream Paseo Adapter:** Bump `@getpaseo/client` `0.16.2 → 0.18.1` (Apache-2.0 attribution in `THIRD_PARTY_NOTICES.md`); replace one-shot connect/close polling with persistent multiplexed WebSocket subscription per online Paseo host streaming `agent_stream` deltas into OpenAGI SSE + canonical `events.jsonl`.
- **B2.2 Write Router & Single-Writer Lease Manager** (`src/coding/write-router.js`, `src/coding/leases.js`): Monotonic fencing token leases, external lock preflight (`codexAppOwned`, `codexExecBarred`, `readWriterLocks`, Claude live peer PIDs, Conductor guard, Antigravity `RUN_BUSY`), fail-closed enforcement.
- **B2.3 Unified Coding-Chat Hub Queue & Receipts:** Generalize `ConversationQueue` (`src/conversation-queue.js`) + `LiveTurns` (`src/message-turns.js`) + `SupervisorChannelsKit` `BusySendBehavior` to accept `chatId` (not just `devices:agent/supervisor`), surfacing live queue position, sender device, Edit/Remove/Send-Now across Mac & phone.
- **B2.4 Unified Approvals & Question Cards:** Normalize Paseo `pendingPermissions`, question cards, and `PendingActionStore` into one canonical `ApprovalCard` stream with idempotent single-use resolution and push/Live Activity integration.
- **B2.5 Read-Only Worktree Diff & PR Inspector** (`src/coding/git-diff.js`): Node-local read-only `git --no-optional-locks status/diff` + existing GitHub PR/CI/Merge/Admin-Merge views on Mac right drawer & phone bottom sheets.
- **B2.6 Live Linked Start / Reopen / Failover & Offline Recovery:** Start new chats on chosen Host + Project via Paseo (`v0.18.1`), reopen sleeping/archived chats, provider failover preserving `chatId` with `failover_handoff` divider, and offline/restart reconciliation by `requestId`.

### 5.4 Phase 3 — Isolated Direct-Run Pilot (Remote Node + Mac-to-Phone Handoff Alongside Live Paseo)
**Goal:** Validate OpenAGI-owned direct coding-agent execution safely in production on **one isolated paired remote node** while live Paseo chats continue operating on the same project with zero conflict.
- **B3.1 OpenAGI Direct Runner Service** (`src/coding/direct-runner/`):
  - `codex-direct.js`: Clean-room driver speaking `codex app-server` JSON-RPC over stdio (streaming deltas, tool calls, interactive approval prompts, mid-turn steer/interrupt, native session resume).
  - `claude-direct.js`: Clean-room driver wrapping `@anthropic-ai/claude-agent-sdk` (`Query` + `CanUseTool` approval bridge + streaming + native session resume).
  - Strictly allowlisted child env (`CHILD_ENV_KEYS`, never leaking OpenAGI daemon secrets); PID tracking + crash-honest restart recovery.
- **B3.2 Remote Node Streaming Channel:** Multiplexed SSE/WebSocket stream over the paired remote node connection (LAN/Tailscale/Tunnel) carrying live token deltas, tool events, and approval callbacks from the remote node → OpenAGI Hub → Mac & iPhone simultaneously.
- **B3.3 Isolated Worktree Provisioning on Pilot Node:** Create isolated git worktrees under `<pilotNode>:<dataDir>/worktrees/<project>/<slug>` (honoring `.worktreeinclude` safely without overwriting peer Paseo worktrees).
- **B3.4 Mac-to-Phone Handoff & Reconnect Pilot Scenario:**
  - Start a **Direct OpenAGI (Codex or Claude)** chat on the paired remote node from **Mac**.
  - Simultaneously run a **Linked Paseo** chat on the **same Project** (different worktree/branch) on the same or Mac host.
  - Mid-turn: close/sleep Mac or walk away → open **iPhone** → observe live stream continuity, approve a tool call, queue a follow-up message with queue receipt, toggle airplane mode offline/online → return to Mac and see unified canonical history, diff, and PR status—while the linked Paseo chat continues undisturbed!
- **B3.5 Pilot Exit Gate & Rollback Switch:** Feature flag `OPENAGI_DIRECT_RUNNER_NODES=<nodeId>` confines direct execution strictly to the pilot node; flipping it off falls back cleanly to linked/history-only with zero data loss and native `codex resume` / `claude --resume` reversibility.

### 5.5 Phase 4 — Post-Pilot Expansion (Deferred Until Phase 3 Exit Criteria Pass)
- Broaden Direct Runner to local Mac & additional paired nodes (opt-in per host).
- Evaluate optional clean-room E2EE bidirectional WebSocket data relay (Noise_NK) if non-Tailscale remote direct streaming is needed.
- Evaluate whether interactive PTY terminal / `paseo.json` dev-service supervision warrants native OpenAGI implementation or remains permanently linked.

### 5.6 Prioritized Phased Backlog Summary

| ID | Phase | Workstream | Priority | Depends On | Target Surfaces | Exit / Acceptance Tests |
|---|---|---|---|---|---|---|
| **B1.1** | P1 | Canonical Coding Store (`chat_<uuidv7>`, JSONL, FTS5) | P0 | Repo clean branch off `origin/main` | Daemon (`src/coding/`) | AT-01, AT-04, AT-05 |
| **B1.2** | P1 | Secret Scanner & File/Field Denylist | P0 | B1.1 | Daemon + Remote Nodes | AT-02 |
| **B1.3** | P1 | Local Importers (Paseo v0.18.1, Codex, Claude) + 3-Tier Dedup | P0 | B1.1, B1.2 | Daemon (`src/coding/importers/`) | AT-01, AT-02, AT-03, AT-04 |
| **B1.4** | P1 | Paired Remote Node Chunked Import Capability | P0 | B1.2, B1.3 | `src/node-control.js`, `src/fleet/remote.js` | AT-02, AT-03 |
| **B1.5** | P1 | Lossless Open Export & Reversibility Bundle | P1 | B1.1, B1.2 | CLI + HTTP API | AT-05 |
| **B1.6** | P1 | Unified `Projects → Chats`, Search, History, & Import UI | P0 | B1.1–B1.4 | Mac SwiftUI + iOS/Android | U1–U3, AT-01, AT-04 |
| **B2.1** | P2 | Upgrade `@getpaseo/client@0.18.1` + Persistent Streaming + Notices | P0 | B1.1 | Daemon + `THIRD_PARTY_NOTICES.md` | AT-12, U4 |
| **B2.2** | P2 | Write Router & Single-Writer Fencing Leases | P0 | B1.1, B2.1 | Daemon (`src/coding/write-router.js`) | AT-08, U10 |
| **B2.3** | P2 | Hub `ConversationQueue` & Queue Receipts for Coding Chats | P0 | B2.2 | Daemon + `SupervisorChannelsKit` + Mac/Phone | AT-06, AT-09, U5, U9 |
| **B2.4** | P2 | Unified Approval & Question Cards (Idempotent + Push) | P1 | B2.1, B2.2 | Daemon + Mac + iOS/Android + `relay/` | AT-07, U6 |
| **B2.5** | P2 | Read-Only Worktree Diff & PR/Admin-Merge Inspector | P1 | B1.4, B1.6 | Node `git-diff` + Mac Drawer + Phone Sheets | U7 |
| **B2.6** | P2 | Linked Start/Reopen, Provider Failover (`chatId` Preserved), Offline Recovery | P1 | B2.1–B2.4 | Daemon + Mac + Phone | AT-09, AT-10, U4, U8–U10 |
| **B3.1** | P3 | Clean-Room Direct Runner (`codex app-server` + Claude Agent SDK) | P1 | B2.2–B2.4 | Pilot Remote Node (`OPENAGI_DIRECT_RUNNER_NODES`) | AT-08, AT-11 |
| **B3.2** | P3 | Remote Node Multiplexed Turn Streaming Channel | P1 | B3.1 | Pilot Node ↔ Hub ↔ Mac/Phone | AT-11 |
| **B3.3** | P3 | Isolated Pilot Worktree Provisioning (`.worktreeinclude` Safe) | P1 | B3.1 | Pilot Remote Node | AT-11 |
| **B3.4** | P3 | Isolated Pilot E2E: Mac-to-Phone Handoff Alongside Live Paseo | P0 (Pilot Gate) | B3.1–B3.3 | Remote Node + Mac + iPhone + Live Paseo | AT-11 |
| **B3.5** | P3 | Pilot Rollback Switch & Native CLI Reversibility Check | P0 (Pilot Gate) | B3.4 | Config Flag + CLI Verify | AT-05, AT-11 |

---

## 6. Decisions (ADRs), Dependencies, & Risk Register

### 6.1 Key Architectural Decisions
| ID | Decision | Alternatives Considered | Rationale | Status |
|---|---|---|---|---|
| **ADR-1** | **Clean-room OpenAGI Direct Runner & Store; reuse `@getpaseo/client@0.18.1` (Apache-2.0) as npm dependency only** | Vendor `@getpaseo/server` or fork Paseo monorepo | Preserves OpenAGI's lean Node ESM + native SwiftUI architecture, avoids TypeScript/Electron/Expo bloat, keeps OpenAGI's PolyForm Noncommercial codebase copyright-clean, and complies effortlessly with Apache-2.0 attribution. | **Proposed — Needs Sign-Off** |
| **ADR-2** | **Canonical `chat_<uuidv7>` owned by OpenAGI, with per-turn `executedBy` and append-only `events.jsonl` + derived SQLite FTS5** | Keep backend-prefixed thread keys (`paseo:*`, `codex:*`) | Enables lossless failover, cross-source dedup, offline/archived history survival, and clean export independent of runner. | **Proposed — Needs Sign-Off** |
| **ADR-3** | **Antigravity, non-Codex/Claude ACP providers, and Conductor stay Linked** | Build native Antigravity/ACP harness in OpenAGI | Antigravity already works cleanly via Paseo ACP plugin (`plugins/antigravity-provider`) and OpenAGI's `antigravity.js`; avoids maintaining 10+ harnesses. | **Proposed — Needs Sign-Off** |
| **ADR-4** | **Phase 1–2 MVP (Import + Unified UI + Live Linked Control) ships BEFORE Phase 3 Direct-Run Pilot** | Build Direct Runner first | Delivers immediate daily-driver value across all existing chats, validates dedup/single-writer/queue UX against live workloads first, and de-risks Phase 3. | **Proposed — Needs Sign-Off** |
| **ADR-5** | **Strict Single-Writer Fencing Leases + External Lock Preflight (Fail-Closed)** | Optimistic concurrent writes or auto-killing external processes | Prevents silent session corruption and duplicate turns (extending commit `d9ec64d5`'s safety bar). | **Proposed — Needs Sign-Off** |
| **ADR-6** | **Phase 3 Direct Runner uses `codex app-server` + `@anthropic-ai/claude-agent-sdk` on one isolated remote node behind an explicit node allowlist flag** | Shell out to `codex exec` / `claude -p` | Only `codex app-server` and Claude Agent SDK provide true token streaming, interactive `canUseTool` approvals, and mid-turn steer/interrupt parity with Paseo. | **Proposed — Needs Sign-Off** |

### 6.2 Dependencies
1. **Upstream Packages:** `@getpaseo/client@0.18.1` (Apache-2.0), `@anthropic-ai/claude-agent-sdk` (Phase 3 direct Claude runner), local/remote `codex` CLI supporting `codex app-server` (Phase 3 direct Codex runner).
2. **License/Attribution Artifacts:** Add `THIRD_PARTY_NOTICES.md` with Paseo's Apache-2.0 `LICENSE` & copyright (`Copyright (c) 2025-present Mohamed Boudra`), bundled into Mac `.app`, iOS/Android About screens, and Docker image.
3. **OpenAGI Spine Preconditions:**
   - Extend `src/conversation-queue.js` & `src/message-turns.js` to support `chat_<uuidv7>` alongside `devices:(agent|supervisor):*`.
   - Extend `THREAD_ROUTE` allowlist in `src/fleet/remote.js` & `isMainDataRoute` in `src/main-data-router.js` for `/coding/*` routes.
   - Keep `OPENAGI_DATA_DIR` strict (`resolveDataDir()`) and `node:sqlite` `busy_timeout = 5000` test isolation across all new stores.
   - Note: Reconcile the dirty working tree in `/home/dev/conductor/repos/openAGI` against `origin/main` (`eed7a156`) before Phase 1 implementation begins.

### 6.3 Risk Register
| Risk | Impact | Likelihood | Concrete Mitigation |
|---|---|---|---|
| **R1. Duplicate / Split-Brain Writers** (OpenAGI direct runner + Codex Desktop / Paseo / Claude CLI writing the same session) | **Critical** | Medium | Mandatory `WriterLease` fencing token + fail-closed external lock preflight (`writerLocked`, `codexAppOwned`, `codexExecBarred`, Claude PID, Paseo active check); isolated worktrees for direct runs. |
| **R2. Secret Leakage via Imports** (Paseo `launchEnv`, Claude `*.key`, Codex `auth.json`, tokens in bash tool outputs) | **Critical** | Medium | Hard file/field denylist + on-source-node secret scanner before network transit or disk persistence; automated fixture regression tests with synthetic keys; private-by-default `0600` storage. |
| **R3. Duplicate Chats Across Paseo + Standalone Codex/Claude** | **High** | High | 3-tier deterministic dedup (Tier 1 native `persistence.sessionId`/`runtimeInfo.sessionId` + Antigravity `plugin:` unwrap), explicit Preview report showing collapses, reversible provenance links. |
| **R4. Paseo v0.18.1 Timeline Absence on Offline Disk Import** (`agent-timelines/` removed upstream) | **Medium** | High | Paseo importer hydrates transcripts from live Paseo RPC when daemon is up AND falls back to resolving `persistence.sessionId` into local Codex/Claude JSONL; honestly marks metadata-only records when neither is available. |
| **R5. Remote Streaming Latency / Tunnel Drop During Mac-to-Phone Handoff** | **High** | Medium | Durable hub `ConversationQueue` + `events.jsonl` sequence cursors (`?afterSeq=`); phone reconnect catches up cleanly from hub cursor; `requestId` idempotency prevents double sends. |
| **R6. Upstream Codex `app-server` / Claude SDK Protocol Drift** | **Medium** | Medium | Confine Phase 3 to an allowlisted pilot node with strict adapter boundary, contract tests against pinned CLI versions, and instant rollback to linked Paseo. |
| **R7. License Contamination from Pre-Relicense Paseo Code** | **High** | Low | Strict policy: clean-room implementation for OpenAGI core; `@getpaseo/client` consumed only as pinned `>=0.18.1` Apache-2.0 npm dependency with `THIRD_PARTY_NOTICES.md`. |

---

## 7. Concrete Acceptance Test Matrix

All tests run hermetically against temporary `OPENAGI_DATA_DIR` + synthetic fixtures (never touching real `~/.openagi`, `~/.paseo`, `~/.codex`, or `~/.claude`).

| Test ID | Phase | Verification Target | Concrete Scenario & Pass Criteria |
|---|---|---|---|
| **AT-01** | P1 | **Cross-Source Dedup (Paseo-Mirrored Codex & Claude)** | Import synthetic `~/.paseo` (containing 1 Codex agent + 1 Claude agent + 1 Antigravity `plugin:` agent) AND synthetic `~/.codex` + `~/.claude` containing the same native session IDs plus 2 standalone sessions. **Pass:** Exactly 5 canonical `chatId`s created (not 7); mirrored chats contain 2 `provenance[]` entries; `executionBinding` prefers Paseo; messages merged without duplicates. |
| **AT-02** | P1 | **Secret Exclusion & Privacy Gate** | Seed synthetic fixtures with `launchEnv` API keys, Claude `1234.abcd.key`, `auth.json`, and bash outputs containing synthetic `sk-ant-...`, `ghp_...`, `AKIA...`, PEM blocks. Run local + remote import preview & commit. **Pass:** Denylisted files never opened; `launchEnv` absent from `meta.json`; all synthetic secrets replaced with `[REDACTED:*]`; `coding-fts.db` returns 0 hits for raw secret tokens; file modes strictly `0600`/`0700`. |
| **AT-03** | P1 | **Resumable Repeat Import & Crash Recovery** | Start chunked remote import of 500 synthetic turns; abort after chunk 2; append 10 new turns to fixture; re-run import. **Pass:** Resumes from saved `watermarks.json`; final count is exactly 510 turns with 0 duplicate `eventId`s and idempotent provenance. |
| **AT-04** | P1 | **History-Only vs Verified-Resumable Classification** | Import: (a) Codex app-owned thread, (b) Codex CLI-owned idle thread with valid cwd, (c) Codex thread with missing cwd, (d) Conductor-hosted Claude thread, (e) archived Paseo agent. **Pass:** (a), (c), (d), (e) classify as `history_only` (reply returns `409`); (b) classifies as `verified_resumable`; unarchiving (e) transitions cleanly to `linked_live`. |
| **AT-05** | P1 | **Lossless Export & Reversibility** | Export 1 project (`3` chats including 1 archived + 1 failover + 1 artifact) to bundle. Delete temp index, inspect bundle. **Pass:** Bundle contains `manifest.json`, valid `chats/*.jsonl`, `chats/*.md`, `artifacts/`, zero raw secrets; external fixture dirs have identical mtimes/hashes (untouched). |
| **AT-06** | P2 | **Cross-Device Queue Receipts & Conflict Guard** | While a linked Paseo chat is running turn 1, iPhone queues message A (`req_1`), Mac queues message B (`req_2`). iPhone opens Edit lease on A; Mac attempts stale-revision edit on A. **Pass:** Both devices render queue order `[A, B]`; Mac's stale edit fails with `409`; iPhone retries `req_1` with same text → idempotent ACK (no duplicate); turn 1 finishes → A dispatches, then B. |
| **AT-07** | P2 | **Unified Approval Idempotency** | Linked Paseo agent raises blocking `pendingPermission`. Mac & iPhone both receive card; both tap Approve concurrently. **Pass:** Exactly 1 RPC response reaches Paseo; second call gets `already_resolved`; card clears on both devices within 2s; turn completes. |
| **AT-08** | P2 | **Single-Writer Hard Invariant** | (a) Acquire external Codex writer lock on a `verified_resumable` Codex chat and send reply from OpenAGI → **Pass:** Write Router fails closed (`409 writer_locked`), 0 processes spawned. (b) Attempt simultaneous direct send + Paseo send for the same `chatId` → **Pass:** Second writer rejected by `WriterLease` fencing token. |
| **AT-09** | P2 | **Offline & Hub Restart Recovery** | Queue 2 messages on iPhone while hub unreachable; reconnect iPhone → items land in hub queue. Kill & restart hub daemon while turn 1 is streaming and turn 2 is queued. **Pass:** Turn 1 is marked `interrupted_by_restart` (never silently duplicated); turn 2 remains queued and awaits/runs per policy; iPhone reconciles without resending turn 1. |
| **AT-10** | P2 | **Provider Failover Preserving `chatId`** | Trigger synthetic usage-limit error on a linked Codex chat; user approves failover to Claude. **Pass:** `chatId` is unchanged; `events.jsonl` records `failover_handoff` divider; `executionBinding` switches atomically after parking old writer; next reply runs on Claude with redacted context brief. |
| **AT-11** | P3 | **Isolated Remote Direct-Run Pilot + Mac-to-Phone Handoff + Paseo Coexistence** | On a paired remote pilot node (`OPENAGI_DIRECT_RUNNER_NODES=pilot-1`) with repo `demo/app`: (1) Keep a **linked Paseo chat** actively running a turn in worktree A. (2) From **Mac**, start a **Direct OpenAGI** chat (Codex or Claude) in isolated worktree B on the same project. (3) Disconnect Mac; open **iPhone**, watch live stream deltas, approve 1 tool prompt, toggle iPhone offline→online, queue 1 follow-up, inspect worktree B diff. (4) Return to Mac. **Pass:** Both chats succeed concurrently with 0 git/index/writer collisions; Mac & iPhone show identical canonical transcript & queue receipts; Paseo chat in worktree A is completely untouched; flipping pilot flag off leaves worktree B resumable natively via CLI. |
| **AT-12** | P1–P3 | **License & Attribution Compliance Check** | Automated CI check on `package.json`, `THIRD_PARTY_NOTICES.md`, and Mac/iOS bundles. **Pass:** `@getpaseo/client` pinned `>=0.18.1` (Apache-2.0); `THIRD_PARTY_NOTICES.md` includes Apache-2.0 text & Mohamed Boudra copyright; zero AGPL/GPL packages in dependency tree. |
