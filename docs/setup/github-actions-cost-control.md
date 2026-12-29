# GitHub Actions cost control & Mac mini CI

All 16 workflows in `.github/workflows/` are **manual-only (`workflow_dispatch`)**.
Zero GitHub Actions runs start automatically on pull requests, pushes, nightly
schedules, or release tags. (`runtime-downloads.yml` keeps `workflow_call:` so
`release-mac.yml` can package Windows/Linux runtimes when explicitly dispatched
with `publish_release=true` on a `vX.Y.Z` tag.)

This policy is enforced by `test/ci-cost-gating.test.js`.

## 1. Run CI on your Mac mini (zero GitHub Actions usage)

Use [`scripts/mac-mini-ci.sh`](../../scripts/mac-mini-ci.sh) locally or over SSH:

```bash
# Quick policy + syntax smoke check locally
./scripts/mac-mini-ci.sh --suite smoke

# Run Mac Fleet tests or full Mac suite locally
./scripts/mac-mini-ci.sh --suite mac-fleet
./scripts/mac-mini-ci.sh --suite mac

# Run remotely on your Mac mini over SSH
./scripts/mac-mini-ci.sh --ssh <user>@<mac-mini> --repo ~/Dev/openAGI --ref main --suite all
```

Available suites: `smoke`, `node`, `relay`, `g2`, `kit`, `mac`, `mac-fleet`, `mac-build`, `ios-unit`, `all`.

## 2. Optional: register your Mac mini as a self-hosted GitHub Actions runner

All 5 macOS/iOS workflows (`mac-tests.yml`, `release-mac.yml`, `mobile-ios.yml`,
`ios-store-archive.yml`, `ios-store-screenshots.yml`) expose an opt-in
`use_self_hosted` boolean input targeting labels `["self-hosted", "macOS", "openagi-mac-mini"]`.

Run [`scripts/setup-mac-mini-runner.sh`](../../scripts/setup-mac-mini-runner.sh)
**directly on your Mac mini** (recommended under a dedicated non-admin macOS
account with no personal iCloud/SSH/signing credentials):

```bash
./scripts/setup-mac-mini-runner.sh --repo Spshulem/openAGI --name openagi-mac-mini
```

Because every workflow on this public repository is `workflow_dispatch`-only,
untrusted fork PR code never runs on the Mac mini.

### Public-repo security guardrails

- Prefer `./scripts/mac-mini-ci.sh` over SSH for routine CI (zero GitHub Actions usage, no runner daemon, logs stay private).
- Never dispatch `-f use_self_hosted=true` on unreviewed external PR/fork branches.
- Never re-enable automatic triggers (`pull_request`, `pull_request_target`, `issue_comment`, `push`, `schedule`, `workflow_run`) on workflows targeting `self-hosted`.
- Run the runner under a dedicated non-admin macOS account (no personal iCloud, `~/.openagi`, SSH keys, or signing keychain), consider `--ephemeral`, and remember GitHub Actions job logs on a public repo are publicly readable.

## 3. Manual GitHub Actions dispatches

Only dispatch GitHub workflows when you explicitly want hosted (or self-hosted
Mac mini) runs:

```bash
# Lightweight smoke check on GitHub
gh workflow run pr-smoke.yml -R Spshulem/openAGI --ref main

# Mac tests (hosted macos-26 vs Mac mini)
gh workflow run mac-tests.yml -R Spshulem/openAGI --ref main
gh workflow run mac-tests.yml -R Spshulem/openAGI --ref main -f use_self_hosted=true

# Release Mac + G2 + Windows/Linux runtimes for a tag (replace vX.Y.Z)
gh workflow run release-mac.yml -R Spshulem/openAGI --ref vX.Y.Z -f publish_release=true
gh workflow run release-mac.yml -R Spshulem/openAGI --ref vX.Y.Z -f publish_release=true -f use_self_hosted=true

# Multi-arch Docker release image for a tag
gh workflow run docker.yml -R Spshulem/openAGI --ref vX.Y.Z

# iOS App Store / TestFlight unsigned archive (+ Android release artifacts)
gh workflow run ios-store-archive.yml -R Spshulem/openAGI --ref main
gh workflow run ios-store-archive.yml -R Spshulem/openAGI --ref main -f use_self_hosted=true

# Windows native build / signing
gh workflow run windows-native.yml -R Spshulem/openAGI --ref vX.Y.Z -f publish=true

# Windows native unsigned release attach (triggers SmartScreen until signed via Azure Trusted Signing or Store MSIX)
gh workflow run windows-native.yml -R Spshulem/openAGI --ref vX.Y.Z -f publish=true -f allow_unsigned=true
```

## Historical baseline (2026-11-27 to 2026-12-27)

Before switching to manual-only workflows, OpenAGI generated 6,266 workflow runs
in 30 days (5,707 PR events, 429 pushes, 130 manual dispatches), including:

- `G2 experience`: 1,138 runs
- `iOS mobile`: 1,054 runs (~59 min avg when active)
- `Android mobile`: 998 runs (~11 min avg)
- `Push relay`: 701 runs
- `Windows and Linux downloads`: 682 runs
- `Mac tests`: 572 runs (~3.6 min avg)
- `Open Computer Use compatibility`: 326 runs

With all 16 workflows set to `workflow_dispatch`, routine PRs, pushes, nightly
crons, and tags consume **0** GitHub Actions minutes until explicitly invoked.
