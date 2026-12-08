# OpenAGI · Windows native app

A native **WinUI 3 (Windows App SDK 1.8, .NET 10)** client for OpenAGI. It talks to
the same Hub HTTP/SSE API as the Mac app (`mac/`) and the iPhone app (`mobile/ios/`).
It does not wrap the web dashboard.

| Pane | What it does | Hub routes |
| --- | --- | --- |
| **Workspaces sidebar** | Paseo-style status buckets (**Needs input / Failed / Ready to review / Working / Done**), then Project, then Theme, then sessions. UUID, hash and prompt-slug "projects" are folded into General. Done starts collapsed. | `GET /fleet/api/state`, `GET /fleet/api/hierarchy` |
| **#general** | Shared Supervisor chat. Replies stream in live; you can stop the running turn; "Ask the Supervisor" about a card sends `focusedCardId`. | `GET /conversations/supervisor/messages`, `POST /message` (SSE), `POST /conversations/supervisor/interrupt` |
| **#needs-you** | Decision cards and open questions. Destructive or admin-bypass choices ask you to confirm first. You can also reply or dismiss. | `POST /fleet/api/cards/{id}/act`, `POST /fleet/api/questions/{id}` |
| **Agent chat** | Shows the session transcript and has a composer. On an owner connection it also has the per-session model and reasoning-effort picker. | `GET /fleet/api/threads/{key}`, `POST /fleet/api/send`, `GET/POST /fleet/api/threads/{key}/settings` |
| **Model picker** | Supervisor model: `gpt-6.2-sol`, `claude-sonnet-5-5` or `claude-opus-5-5`. Reasoning effort (default **medium**) applies to new agent sessions. | `GET/POST /settings/models`, `POST /fleet/api/sessions/start` |
| **Live updates** | The `/events` stream refreshes panes immediately. A 10 s poll is the fallback. | `GET /events` |

## Connecting

* **OpenAGI on this PC.** Run the portable runtime (`Start-OpenAGI.cmd`). The app
  reads the owner token from `%USERPROFILE%\.openagi\.env` (or `OPENAGI_DATA_DIR`),
  the same way the Mac app does, and connects to `http://127.0.0.1:43210`.
* **Pair with a Hub** (a Mac, a Linux server, a Tailscale URL). On the Hub, open
  **Connect a phone**, then paste the `openagi://pair?url=…&code=…` link, or type the
  address and the 6-digit code. The app enrolls through `POST /nodes/enroll/exchange`
  as a `mobile`-platform node with a client-generated credential. The credential is
  stored DPAPI-encrypted in `%LOCALAPPDATA%\OpenAGI\hub-connection.bin`.
  A paired PC gets the same route allowlist as a phone. Changing an agent's
  per-session model or effort is owner-only, so that picker appears only when the
  app is connected to OpenAGI on this PC.

## Layout

```
windows/
├── OpenAGI.Windows.sln
├── src/OpenAGI.Core/        # net10.0: Hub client, SSE parser, models, Workspaces grouping, view models
├── src/OpenAGI.Windows/     # net10.0-windows: WinUI 3 app (unpackaged, self-contained) → OpenAGI.exe
├── tests/OpenAGI.Core.Tests # xUnit: runs on Linux, macOS and Windows
└── installer/OpenAGI.iss    # Inno Setup per-user installer (no admin prompt)
```

`OpenAGI.Core` holds all the logic and has no Windows dependency. It includes a C#
port of `shared/SupervisorChannelsKit`'s bucket and project-name rules, so the
sidebar matches the Mac and iPhone. The WinUI project only maps view models to controls.

## Build, test, run

```powershell
# Tests (any OS)
dotnet test windows/tests/OpenAGI.Core.Tests

# App (Windows 10 1809+ / Windows 11, .NET 10 SDK)
dotnet publish windows/src/OpenAGI.Windows/OpenAGI.Windows.csproj -c Release -r win-x64 -p:Platform=x64 -o windows/artifacts/publish/win-x64
windows/artifacts/publish/win-x64/OpenAGI.exe

# Smoke test: loads every view against canned Hub data, writes JSON, exits 0/1
OpenAGI.exe --self-test --self-test-output=selftest.json
```

## CI

The [`windows-native.yml`](../.github/workflows/windows-native.yml) workflow runs on
every PR that touches `windows/`:

1. Core tests on `ubuntu-latest` and on `windows-latest`.
2. `dotnet publish` of the self-contained x64 WinUI app.
3. `OpenAGI.exe --self-test` on the runner: the real XAML, view models and
   `HubClient`, run against canned Hub responses.
4. The Inno Setup installer (`OpenAGI-Windows-Setup-<version>-x64.exe`) and a
   portable ZIP, uploaded as workflow artifacts.

Not done yet: code signing (the installer is unsigned, so SmartScreen will warn),
auto-update, Windows capture/computer-use adapters, image attachments, and release
publishing. The browser/CLI runtime ZIP (`OpenAGI-Windows-x64.zip`) is unchanged.
