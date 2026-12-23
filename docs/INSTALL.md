# Install OpenAGI

Pick the machine that will host your agent. It holds your conversations, memory,
tasks, and configuration. Keep it running when you want background work or remote
access. A browser or paired phone connects to that host.

## Downloads

**[GitHub downloads and latest release](https://github.com/Spshulem/openAGI/releases/latest)**

| Platform | Available install path | What you get |
| --- | --- | --- |
| macOS | [Download the latest release's `OpenAGI-<version>.dmg`](https://github.com/Spshulem/openAGI/releases/latest), drag OpenAGI to Applications, then open it | Native menu bar app, bundled runtime, updates, optional screen capture and computer control |
| Windows | [Download `OpenAGI-Windows-x64.zip` from the latest release](https://github.com/Spshulem/openAGI/releases/latest), extract it, then run `Start-OpenAGI.cmd` | Browser dashboard and CLI runtime with Node included; native macOS capture/control features are not included |
| Linux x64 | [Download `OpenAGI-Linux-x64.tar.gz` from the latest release](https://github.com/Spshulem/openAGI/releases/latest), use the shell installer below, or run Docker | Browser dashboard and an always-on agent on a desktop or server |
| Linux arm64 / Raspberry Pi | [Download `OpenAGI-Linux-arm64.tar.gz` from the latest release](https://github.com/Spshulem/openAGI/releases/latest), use the shell installer below, or run Docker | Browser dashboard and an always-on agent on a compatible 64-bit SBC |
| iPhone / Android | [Companion-app source and pairing guide](../mobile/README.md) | A paired mobile client; no public App Store, TestFlight, or Play Store link is advertised here |

The latest release attaches the Mac DMG, the Windows x64 ZIP, and the Linux
x64/arm64 archives, with `.sha256` checksums for the portable archives. The
[latest release page](https://github.com/Spshulem/openAGI/releases/latest) also offers that
release's exact **Source code** archive. The portable archives contain
Node.js and the installed runtime dependencies; they are the browser/CLI
runtime, not native Windows or Linux capture apps.

For a portable download, extract the **whole** archive into a folder you own.
Double-click `Start-OpenAGI.cmd` on Windows, or run `./start-openagi.sh` on Linux.
Open **http://127.0.0.1:43210/** after the server starts. Keep the terminal open;
Ctrl+C stops it. No administrator access, Git, Node install, or npm command is
needed for these bundles. After saving setup, relaunch if the page asks you to.
Before extracting, check the ZIP with `Get-FileHash <file> -Algorithm SHA256`
in PowerShell and compare it with its `.sha256` file. On Linux, put the
archive and its `.sha256` file in the same folder and run
`sha256sum -c OpenAGI-Linux-x64.tar.gz.sha256` (use `arm64` on a 64-bit Pi).

The links above open GitHub Releases, the all-platform download index, while
`https://openagi.sh/download` is a convenience redirect that currently points
to the Mac DMG.

## macOS

1. Open [the latest release](https://github.com/Spshulem/openAGI/releases/latest)
   and download its `.dmg`.
2. Drag OpenAGI to Applications and launch it. The current release workflow
   builds on Apple Silicon; Intel users can run the source runtime below.
3. Open the menu bar icon and follow **Choose → Connect → Start**. Choose
   **Connect & verify**, save your dashboard login, then **Meet your agent**.
4. Choose **Get started** to pick a guided chat. Screen capture, Accessibility,
   account connections, and remote devices are optional, separate steps.

If macOS rejects an installer, check the release and signature; do not disable
Gatekeeper or remove quarantine as a default installation step. See
[native-app build information](../mac/README.md) for source builds.

## Windows from source (PowerShell)

Install [Node.js 22 or newer](https://nodejs.org/en/download), reopen PowerShell,
and check `node --version`. Download and extract **Source code (zip)** from
the release page, open the extracted source folder in PowerShell, then run:

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run serve
```

Open **http://127.0.0.1:43210/**. Using `npm.cmd` avoids changing PowerShell's
script execution policy. Keep the terminal open. State lives under
`%USERPROFILE%\.openagi`, separately from the downloaded source folder.
If setup asks for a restart, stop the process with Ctrl+C, run
`npm.cmd run serve` again, then open **Get started**.

A native WinUI 3 Windows client (Supervisor chat, #needs-you, Workspaces) now lives in [`windows/`](../windows/README.md); CI builds its installer as a workflow artifact. It is not yet attached to releases.

Windows runs the web/CLI agent. The Swift menu bar app and its native capture
and input adapters are macOS features. A Windows node does not gain those
capabilities merely by pairing with a Mac.

## Shell installer: Linux and macOS

Download and inspect the installer. Run it as the OS user who owns your coding
projects and CLI sign-ins:

```sh
curl -q -fsSL --proto '=https' https://raw.githubusercontent.com/Spshulem/openAGI/main/scripts/install.sh -o install-openagi.sh
less install-openagi.sh
sh install-openagi.sh --dry-run
```

| What you want | Run |
| --- | --- |
| Linux: install and start the daemon in this terminal | `sh install-openagi.sh install --mode portable --launch web` |
| Linux: install and start a service in your systemd user session | `sh install-openagi.sh install --mode portable --launch service` |
| Apple Silicon Mac: install and open the signed native app | `sh install-openagi.sh install --mode mac --launch desktop` |
| Install now and start later | `sh install-openagi.sh install` |

On Linux the installer verifies the release checksum and installs the bundled
Node runtime under `${XDG_DATA_HOME:-$HOME/.local/share}/openagi`. It needs
`curl`, GNU `tar`, `realpath`, `sha256sum`, and a compatible 64-bit Linux
x64 or arm64 OS.
It does not install packages or use sudo. A systemd user service starts at
login. If your user service manager is unavailable, use the terminal launch.
On macOS the installer checks the DMG and app with Gatekeeper. It defaults
to `~/Applications` and reuses an existing `/Applications/OpenAGI.app` if
present. You need write access to the app's folder to upgrade it.

If your daemon is already running, open **http://127.0.0.1:43210/fleet**.
The default setup page is **http://127.0.0.1:43210/setup**. Use the port your
existing daemon is configured to serve. Installation alone does not start
a process, move state, set up provider credentials, or import history.

## Linux and Raspberry Pi

For a source installation on macOS or Linux, install Node.js 22+ first, then:

```sh
git clone https://github.com/Spshulem/openAGI.git
cd openAGI
npm ci --ignore-scripts
npm run serve
```

Or extract the source archive and run the final two commands in its folder.
Open **http://127.0.0.1:43210/**. To run at login/boot from a source install:

```sh
npm run install-launchd              # macOS
./scripts/install-systemd.sh user     # Linux user service
```

During `/setup`, the Supervisor section now includes **Paseo** as a default
runtime choice for new coding sessions. Select it when this host already runs
the Paseo daemon; the linked CLI can be installed with `npm install -g
@getpaseo/cli` and started with `paseo`. OpenAGI native remains the default on
fresh hosts, and changing this choice does not alter existing chats or imported
history.

## Use the coding sessions you already have

On the computer that runs the daemon, open **http://127.0.0.1:43210/fleet**.
Choose **Observe** and use **Scan now** to see supported recent sessions in
place. Keep using your coding tools and their existing sessions. Background
scans and sending actions have their own settings; see the [Fleet guide](setup/fleet-supervisor.md).

For a searchable copy of history in OpenAGI, run the CLI on the same computer.
From a current source checkout (or a bundle that includes these commands):

```sh
node bin/openagi.js supervise                  # show the local Fleet URL
node bin/openagi.js coding import --dry-run    # preview counts for all supported tools
node bin/openagi.js coding import --sources codex,claude --dry-run
node bin/openagi.js coding import --sources codex,claude --apply
```

Use the bundled Node executable when running from a portable release. The Mac
app also has **Import history** in its coding workspace. Import reads the
selected source files and writes an indexed copy to OpenAGI's local store. It
does not move those files, restart a coding tool, or grant authority to resume
a session. When using a custom state directory, set `OPENAGI_DATA_DIR` for the
CLI to match the running daemon so it can read the existing login locally.

## Connect a model

The first-run wizard at `/setup` has three steps: **Choose**, **Connect**, and
**Start**. Only your selected provider's fields appear. It sends a short test
message and requires a model answer before handing off to chat.

- **Anthropic / OpenAI:** enter your API key. Existing keys stay private and are
  kept when a field is blank. The model can be changed in Model options.
- **ChatGPT plan:** sign in to an eligible account, then verify the connection.
- **Claude Code / Codex subscription:** run `claude auth login` or `codex login`
  on this computer, as the user OpenAGI runs as, then verify. No API key is
  needed. If you chose one with `openagi provider use`, it is preselected
  here, and verifying also saves your dashboard login.
  For paired devices, sign in on the **main hub**. For Codex, check that
  `codex login status` reports ChatGPT, then select Codex and test the model.
  Codex subscription turns use the built-in OpenAI provider and ignore custom
  CLI routing. Codex and ChatGPT plan selections default to no API fallback.
  Set `OPENAGI_FALLBACK_PROVIDERS=none` on the hub to disable any previously
  configured fallback list. The API spend ledger is separate from plan usage.
  For native coding chats set `OPENAGI_DIRECT_CODEX_CHATGPT_ONLY=1` on each
  execution host and sign in there as well. This checks the Codex app-server
  account before sending a prompt, pins Codex to ChatGPT and disables automatic
  proxy failover. Existing non-Codex conversations require an explicit handoff.
  For paired clients, `/budget` reports the API cap as `apiBudgetExceeded`.
  The legacy chat warning field `exceeded` stays false for subscription chat
  (`appliesToChat: false`). The API cap still applies to paid requests.
- **Ollama / LM Studio:** start the server, enter its URL ending in `/v1`, and
  the exact installed model name. Ollama defaults to
  `http://localhost:11434/v1`; for example, run `ollama pull llama3.2` and enter
  `llama3.2`. No cloud key is required. `localhost` means the agent's host.
- **Apple Intelligence:** use the native Mac or iPhone app on macOS 26/iOS 26
  with compatible hardware and Apple Intelligence enabled and downloaded.
  The wizard reports the native model's availability. Browser-only runtimes
  do not provide Apple's native model bridge.

After verification, save your dashboard access token and choose **Meet your
agent**. Add integrations, devices, or screen access when you need them.
Reopen **Model & settings** from the sidebar to change models. Existing
integration and channel settings remain under **Advanced settings**.

## Guided setup with a coding agent

If you use Claude Code or Codex, it can walk you through the rest of setup.
The versioned skill lives in [`skills/openagi-setup`](../skills/openagi-setup/SKILL.md).
Run it from an OpenAGI checkout or portable folder when you want help:

```sh
sh scripts/setup-agent.sh                      # asks what to do
sh scripts/setup-agent.sh --agent claude       # or: --agent codex | manual
```

It asks before each change. The default answer is no.

- **Skill install:** copies the skill to `~/.claude/skills/openagi-setup`
  and/or `~/.codex/skills/openagi-setup` (`$CODEX_HOME` is respected). An
  identical copy is left alone. A different copy is kept unless you choose to
  replace it, or pass `--force`, and a timestamped backup is made either way.
- **Handoff file:** writes `~/.openagi-setup/HANDOFF.md` with the install
  mode, CLI path and dashboard address. It never contains keys or tokens.
- **Open the agent:** starts Claude Code or Codex in `~/.openagi-setup` in its
  normal permission mode. The first prompt names those files and nothing else.

The skill then checks prerequisites with `openagi doctor`. It has you sign in
with `claude auth login` or `codex login` in your own terminal. It selects
that sign-in with `openagi provider use claude-cli|codex-cli`, which sends one
real test prompt and saves the choice only if it gets an answer. It does not
replace a different working provider unless you add `--replace`. You save the
dashboard login in the browser. The skill finishes with
`openagi chat "Reply with exactly: openagi-setup-ok"`.

API keys, ChatGPT sign-in and local models stay in the browser at `/setup`. The
skill never asks for a key or token.

Without a terminal (CI, provisioning), nothing is installed and the manual
steps are printed. Run as your normal user; as root it only prints the
command to run.

A CLI sign-in only works for the OS user the daemon runs as. A system service
running as `openagi`, or a Docker container, cannot use your personal Claude
Code or Codex sign-in. Use the browser providers there.

## Docker

Use the version tag you selected from GitHub Releases, such as the tag shown on
the [latest release](https://github.com/Spshulem/openAGI/releases/latest). Replace `<version>` below
with that tag. The volume keeps state across replacements.
Binding the published port to loopback keeps setup on this computer.

```sh
OPENAGI_AUTH_TOKEN="$(openssl rand -hex 32)"
export OPENAGI_AUTH_TOKEN
docker run -d --name openagi --restart unless-stopped \
  -p 127.0.0.1:43210:43210 -v openagi-data:/data \
  -e OPENAGI_AUTH_TOKEN \
  ghcr.io/spshulem/openagi:<version>
```

The image requires this token because it listens on all interfaces inside the
container. Open **http://127.0.0.1:43210/** and enter the generated token at
the login prompt. Keep it in your password manager; treat it as the dashboard
password. Configure your model in Settings after signing in.

Docker provides the agent runtime, not native desktop screen access. Configure
and pair a compatible computer node if you need interactive desktop tools.

## Connect a model, then learn in chat

Open `/setup`, choose your model provider, and save your dashboard login.
ChatGPT sign-in is offered in Settings; API-key providers use your own account
and billing. A connectivity error needs repair before you rely on chat. Without
a usable provider, deterministic mode lets you explore the UI but does not
provide normal model reasoning.

Choose **Connect & verify**, save your dashboard access token, then choose
**Meet your agent**. Under **Get started**, pick a goal and choose **Try it in chat**.
Read or edit the starter request and press Send.
See the [first-use guide](GETTING_STARTED.md) for the six flows.

## Common fixes

| Symptom | Check |
| --- | --- |
| Page will not load | Keep the launcher/serve process running; check its terminal. Visit `http://127.0.0.1:43210/health`. A process alone does not prove health. |
| Port already in use | An existing agent may own port 43210. Open that instance or stop it in its owning app/service before starting a second one. Do not delete its state. |
| Setup saved but server stopped | Foreground source and portable installs need the launcher restarted after setup changes. Relaunch and reopen Get started. |
| Agent cannot answer | Reopen Settings, check provider sign-in/key, model availability, balance, and limits. Saving a key is not a successful provider test. |
| Phone cannot connect | A phone cannot use your computer's `localhost`. Use a reachable private address or authenticated HTTPS, then follow the pairing guide. |
| Screen history but no computer input | Check the intended node, its advertised capabilities, current permissions, screen lock, and the separate Computer Use approval. |
| Mac is visible but desktop says main authorization is missing | On that Mac run `openagi reconnect`, then approve the short-lived request from an already paired owner phone. This keeps the node and phone pairing; it does not use a phone code or export the main owner token. |

## Updates and data

For a shell install, stop the old daemon (Ctrl+C in its terminal or
`systemctl --user stop openagi.service`), or quit the Mac app. Reuse the
same launch and path options, including any custom state directory:

```sh
sh install-openagi.sh upgrade --mode portable --launch service  # Linux service
sh install-openagi.sh upgrade --mode portable --launch web      # Linux terminal
sh install-openagi.sh upgrade --mode mac --launch desktop       # native Mac app
```

The installer selects the latest stable GitHub release. Add `--version vX.Y.Z`
to choose a specific published release. It verifies new files before switching
the Linux launcher or replacing the Mac app. Use the same install directory
for an upgrade. The Mac app also has its signed update feed. Windows portable
users should stop the launcher and extract the new verified ZIP into a new
folder. Source installs can use `npm run update`; review the update and back
up local source changes first. Docker users update the image pin in their
Compose file and keep the same data volume.

State defaults to `~/.openagi` (`%USERPROFILE%\.openagi` on Windows).
`OPENAGI_DATA_DIR` selects another directory. Back it up privately; it contains
credentials and personal context. Uninstalling an app or deleting a portable
folder does not remove that state.
