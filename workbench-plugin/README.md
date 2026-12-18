# Supervisor — Workbench Plugin

Native Workbench v1 plugin that connects directly to your OpenAGI daemon's `/fleet/api/*`, `/events`, `/conversations/supervisor/*`, `/message`, and `/tasks` endpoints — keeping one single Supervisor codebase inside `Spshulem/openAGI`.

## Build locally

```bash
cd workbench-plugin
npm install
npm run check   # typechecks against sdk/ and builds dist/supervisor-<version>.zip
```

## Refresh Workbench SDK types

Whenever Workbench updates `@workbench/plugin` or `@workbench/plugin/ui`, regenerate `sdk/` from a Workbench checkout:

```bash
cd /path/to/workbench
npm run plugins:sdk-types -- /path/to/openAGI/workbench-plugin/sdk
```

## Release & auto-update in Workbench

1. Bump `"version"` in `workbench-plugin.json`.
2. Add a `## <version>` section to `CHANGELOG.md`.
3. Merge to `main`. `.github/workflows/workbench-plugin-release.yml` builds `supervisor-<version>.zip` and publishes GitHub release `supervisor/v<version>` (without touching OpenAGI's `v0.0.x` app releases).

## Install in Workbench

### Option 1: First-party built-in starter plugin

`server/starter-plugins.json` in Workbench pins `supervisor` from `Spshulem/openAGI`, bundling `supervisor-<version>.zip` into the Workbench server binary with a **Built in** badge and pulling future updates from `supervisor/v<version>` releases.

### Option 2: Tracked GitHub source

In your Workbench server's `config.toml`:

```toml
[plugins]
unsafe_allow_sideloaded_plugins = true
plugin_sources = ["buildbetter-app/*", "Spshulem/openAGI"]
github_token = "…"   # or WORKBENCH_PLUGINS_GITHUB_TOKEN (Contents: read)
```

Then in Workbench **Settings → Plugins → Install from GitHub**, enter `github.com/Spshulem/openAGI` and choose **Supervisor**.

### Option 3: Local zip sideload

With `unsafe_allow_sideloaded_plugins = true`, open **Settings → Plugins → Upload plugin** and select `workbench-plugin/dist/supervisor-<version>.zip`.

## Configure your connection

Open **Settings → General → Supervisor** (or click **Connection** on the Supervisor page) and enter:

- **OpenAGI URL**: defaults to `http://127.0.0.1:43210` (or your HTTPS Tailscale/hosted OpenAGI URL).
- **Bearer token**: `OPENAGI_AUTH_TOKEN` from `~/.openagi/.env`. Stored privately in your personal Workbench `kv` storage (never shared with teammates).

If running Workbench from a custom hosted web domain, add that origin to `OPENAGI_WORKBENCH_CORS_ORIGINS` on your OpenAGI server (Tauri desktop origins and loopback dev origins are allowed automatically).
