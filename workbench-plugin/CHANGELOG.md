# Supervisor

## 2.2.0

- **Supervisor Memory & OpenAGI Migration (`Memory` tab + agent tools):** Adds durable workspace collections for **Precedents** (`schemas/precedent.json`), **Goal Contracts** (`schemas/contract.json`), and **Project Charters** (`schemas/charter.json`), with one-click **Import from OpenAGI** and offline **Import JSON file** (`precedents.json` / `goal-contracts.json`) support plus `supervisor__list_precedents`, `supervisor__save_precedent`, `supervisor__list_contracts`, and `supervisor__list_charters`.
- **Autonomous `Auto` Mode Loop & `wb.turn` Context:** In **Auto** mode, `server.mjs` wakes the owner's independent `agent_role: "supervisor"` thread via `wb.agents.wakeRole` (15-minute cooldown per owner) on newly detected failures/stalls or open proposals, and `wb.turn` injects active precedents & charters into Supervisor turns only (leaving Manager and project sessions untouched).
- **Stage 2 Local & Self-Hosted Sync:** Adds Connection **Test** feedback + setup guidance for local CLI, OpenAGI daemon, and BuildBot / remote `workbench-runner` boxes, backed by `workbench-server` HTTP transport in OpenAGI's `WorkbenchClient`.

## 2.1.0

- **Independent Supervisor row directly beneath Manager:** Leaves built-in **Manager** untouched and registers Supervisor in Home's `home.row` slot right underneath Manager (both desktop Home sidebar and mobile Home → Agents), cleanly disappearing when turned off.
- **Isolated threads & turn tools:** Uses dedicated `agent_role: "supervisor"` threads separate from Manager, while keeping `supervisor__triage_fleet`, `supervisor__list_proposals`, and `supervisor__resolve_proposal` plus **Observe / Propose / Auto** modes and live open-proposal count badges on the Home row.

## 2.0.0

- **Merged Manager + Supervisor into one seamless experience (`provides: ["manager"]`):** Replaces the top Home **Manager** row with **Supervisor** directly (`surfaces.manager`) — no duplicate Manager + Supervisor rows in the sidebar.
- **V8 Server Isolate (`server.mjs`):** Adds background fleet watch (`fleet-watch` schedule every 5m + `session.turn_finished` error watcher), persistent `proposals` collection (`schemas/proposal.json`), and agent tools `supervisor__triage_fleet`, `supervisor__list_proposals`, and `supervisor__resolve_proposal`.
- **Unified Chat, Mode Switch & Proposals UI:** Defaults to the **Chat** tab using Workbench's unified Manager thread history (including `?manager=new-bench`), renders `AgentReadinessBanner` + **Observe / Propose / Auto** mode switch, uses `stopSession` across desktop/browser/iOS, and lists V8 proposals alongside Inbox items in **Needs you**.

## 1.0.2

- Moved Supervisor directly beneath **Manager** in the Home sidebar (`home.row` slot) and removed the separate left-rail page icon (preserving `/p/supervisor?...` deep-link redirects).
- Supervisor now runs natively on Workbench's own local CLI runner (`claude` / `codex`) out of the box with zero API key or OpenAGI token required, supporting **Observe**, **Propose**, and **Auto** modes.
- External OpenAGI daemon sync (`OPENAGI_AUTH_TOKEN` + Paseo/Claude/Codex/iMessage fleet) is now an optional add-on in the header and Settings.

## 1.0.1

- Integrate with Workbench `⌘K` Quick & Deep search (`app.search` slot): quickly filters OpenAGI Fleet threads, Needs You cards, and tasks, and queries `/coding/api/search` in Deep mode to search across OpenAGI, Paseo, Claude, and Codex transcripts and Supervisor conversations.
- Deep-link search results directly to the matching Supervisor tab (`?tab=threads`, `?tab=chat`, `?tab=needs-you`) and thread key.

## 1.0.0

- First native Workbench v1 plugin release built directly from `Spshulem/openAGI`.
- Adds a **Supervisor** page in the Workbench rail backed by your OpenAGI daemon's `/fleet/api/*`, `/events` SSE stream, `/conversations/supervisor/messages`, `/message`, and `/tasks` endpoints.
- Review and act on Needs You decision cards (with confirmation on risky/destructive actions), switch Supervisor mode (`Observe` / `Propose` / `Auto`), trigger manual scans, inspect fleet thread transcripts, send nudges, jump directly to Workbench sessions, chat with the Supervisor, and manage your task queue.
- Per-user OpenAGI URL and Bearer token configuration stored privately in user-scoped Workbench `kv` storage (`Settings → General → Supervisor`), keeping the plugin personal-safe and workspace-installable.
