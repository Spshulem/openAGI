# OpenAGI · Windows native app

A native **WinUI 3 (Windows App SDK 1.8, .NET 10)** client for OpenAGI. It talks to
the same Hub HTTP/SSE API as the Mac app (`mac/`) and the iPhone app (`mobile/ios/`).
It does not wrap the web dashboard.

| Pane | What it does | Hub routes |
| --- | --- | --- |
| **Workspaces sidebar** | Paseo-style status buckets (**Needs input / Failed / Ready to review / Working / Done**), then Project, then Theme, then sessions. UUID, hash and prompt-slug "projects" are folded into General. Done starts collapsed. | `GET /fleet/api/state`, `GET /fleet/api/hierarchy` |
| **#general** | Shared Supervisor chat with live replies and Stop. While a turn is active, Queue saves the next message on the Hub. Edit, remove, send now, or run a queued message in parallel. "Ask the Supervisor" keeps the selected card attached to the message. | `GET /conversations/supervisor/messages`, `POST /message` (SSE), `/conversations/supervisor/queue`, `POST /conversations/supervisor/interrupt` |
| **#needs-you** | Decision cards and open questions. Destructive or admin-bypass choices ask you to confirm first. You can also reply or dismiss. | `POST /fleet/api/cards/{id}/act`, `POST /fleet/api/questions/{id}` |
| **Agent chat** | Shows the session transcript and has a composer. On an owner connection it also has the per-session model and reasoning-effort picker. | `GET /fleet/api/threads/{key}`, `POST /fleet/api/send`, `GET/POST /fleet/api/threads/{key}/settings` |
| **Model picker** | Supervisor model: `gpt-6.3-astra`, `gpt-6.2-sol`, `claude-opus-5-6`, `claude-sonnet-5-5` or `claude-opus-5-5`. Reasoning effort (default **medium**) applies to new agent sessions. | `GET/POST /settings/models`, `POST /fleet/api/sessions/start` |
| **Live updates** | The `/events` stream refreshes panes immediately. A 10 s poll is the fallback. | `GET /events` |

## Install or upgrade

On a release that includes the native client, download [`OpenAGI-Setup-x64.exe`](https://github.com/Spshulem/openAGI/releases/latest/download/OpenAGI-Setup-x64.exe)
and its [SHA-256 file](https://github.com/Spshulem/openAGI/releases/latest/download/OpenAGI-Setup-x64.exe.sha256)
from the same [release](https://github.com/Spshulem/openAGI/releases). The installer
installs OpenAGI for the current Windows user and adds it to the Start menu. It
requires no administrator access or separate .NET installation.

To verify the download from PowerShell in the download directory:

```powershell
$installer = '.\OpenAGI-Setup-x64.exe'
$expected = ((Get-Content "$installer.sha256" -Raw).Trim() -split '\s+', 2)[0]
(Get-FileHash $installer -Algorithm SHA256).Hash -eq $expected
(Get-AuthenticodeSignature $installer).Status
```

Expect `True` and `Valid`. For a version-specific download, open that release
and use the installer and checksum listed there. To upgrade, close the app and
run the newer release's installer. It reuses the installation directory and
leaves the Hub connection and separate runtime data intact.

## Connecting

* **OpenAGI on this PC.** Download the runtime ZIP from the connection screen,
  extract it, and run `Start-OpenAGI.cmd`. Select **Use OpenAGI on this PC**. If
  the runtime is new, open **Model setup in the browser**, finish the wizard,
  then select **Check again after setup**. The app reads the owner token from
  `%USERPROFILE%\.openagi\.env` (or `OPENAGI_DATA_DIR`) and connects to
  `http://127.0.0.1:43210`.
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

The [Windows workflow](../.github/workflows/windows-native.yml) runs Core tests
on Linux and Windows, publishes the self-contained app, smoke-launches WinUI,
and tests the installer from a path with spaces. The installer test installs
an older fixture, verifies that the current installer upgrades it in place,
launches the installed app, and verifies uninstall. Pull requests and main
builds upload unsigned artifacts for testing.

A matching `vX.Y.Z` tag on main, with the version taken from `package.json`,
can publish a Windows installer. A separate job in the protected
`windows-release` GitHub environment signs and verifies the app, installer,
and uninstaller with trusted timestamped Authenticode signatures. It repeats
the upgrade and launch checks against the signed installer. The publish job
then attaches `OpenAGI-Setup-x64.exe` and `OpenAGI-Setup-x64.exe.sha256` to
the existing matching GitHub Release. The checksum is generated after
signing. Signing or smoke-test failure prevents publication.

Release maintainers must configure `WINDOWS_SIGNING_PFX_BASE64` and
`WINDOWS_SIGNING_PFX_PASSWORD` as signing secrets and
`WINDOWS_SIGNING_CERT_THUMBPRINT` as an environment variable. Restrict the
environment to release tags. To run again after the release exists, dispatch
the workflow from that tag with **publish** enabled.

If signing secrets are not yet configured, you can opt in to attaching the
unsigned installer (`OpenAGI-Setup-x64.exe`, `.sha256`) and portable ZIP
(`OpenAGI-Windows-Native-x64.zip`) by dispatching from the release tag with both
`publish=true` and `allow_unsigned=true`. Unsigned executables trigger Windows
SmartScreen warnings until signed via Azure Trusted Signing or Microsoft Store
MSIX distribution.

Updates are installed manually. Windows capture/computer-use adapters and
image attachments are outside this client. The browser/CLI runtime ZIP
(`OpenAGI-Windows-x64.zip`) is a separate download.

## Microsoft Store distribution

Microsoft [signs packages submitted to the Store](https://learn.microsoft.com/windows/msix/package/signing-package-overview).
This route does not require our own signing certificate. It does require a
verified publisher, a reserved product and Store approval.

1. [Reserve OpenAGI in Partner Center](https://learn.microsoft.com/windows/apps/publish/publish-your-app/msix/reserve-your-apps-name).
   Copy the product identity fields into GitHub Actions repository variables:
   `Package/Identity/Name` → `WINDOWS_STORE_NAME`, `Package/Identity/Publisher`
   (including `CN=`) → `WINDOWS_STORE_PUBLISHER`, and `Package/Properties/PublisherDisplayName`
   → `WINDOWS_STORE_PUBLISHER_DISPLAY_NAME`. The manifest uses the reserved display name OpenAGI.
2. Run **Windows native app** from the matching release tag on main. Enable
   **store** only. Wait for both Windows and Linux tests to pass. Download
   the `partner-center-submission-only` artifact and extract its MSIX. The
   [Store version](https://learn.microsoft.com/windows/apps/publish/publish-your-app/msix/app-package-requirements)
   is `(major+1).minor.patch.0`, e.g. 0.0.153 → 1.0.153.0.
3. Submit that MSIX in Partner Center. Explain `runFullTrust`: the self-contained
   WinUI desktop app communicates with a local or paired Hub, reads local
   setup when selected and stores its connection with Windows DPAPI. It
   runs as the current user. Verify Store install, launch, pairing and
   upgrade in a private flight before making the listing public.

Normal CI uses a throwaway identity, verifies the packaged files and runs
the extracted application's self-test. It discards the MSIX. This does
not test Store activation, upload a listing or authorize sideloading.
Only the separate signed installer workflow may publish an EXE.
