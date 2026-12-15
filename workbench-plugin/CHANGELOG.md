# Supervisor

## 1.0.0

- First native Workbench v1 plugin release built directly from `Spshulem/openAGI`.
- Adds a **Supervisor** page in the Workbench rail backed by your OpenAGI daemon's `/fleet/api/*`, `/events` SSE stream, `/conversations/supervisor/messages`, `/message`, and `/tasks` endpoints.
- Review and act on Needs You decision cards (with confirmation on risky/destructive actions), switch Supervisor mode (`Observe` / `Propose` / `Auto`), trigger manual scans, inspect fleet thread transcripts, send nudges, jump directly to Workbench sessions, chat with the Supervisor, and manage your task queue.
- Per-user OpenAGI URL and Bearer token configuration stored privately in user-scoped Workbench `kv` storage (`Settings → General → Supervisor`), keeping the plugin personal-safe and workspace-installable.
