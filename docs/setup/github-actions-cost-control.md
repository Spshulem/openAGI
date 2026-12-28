# GitHub Actions cost control

This repository is public. The workflow policy keeps one small PR smoke check on
every pull request and moves expensive test matrices behind explicit labels,
`main`/nightly runs, releases, or manual dispatch. Every gated workflow has a
pass-through job so a skipped heavy job reports a successful workflow result
instead of leaving a required check pending.

## What the last 30 days showed

The measurement window was 2026-11-27 through 2026-12-27. GitHub reported 6,266
OpenAGI workflow runs:

| Workflow | Runs | Main trigger | Change in this PR |
| --- | ---: | --- | --- |
| G2 experience | 1,138 | pull request | Four-shard Node matrix is off PRs; it runs on `main`, nightly, or manual dispatch |
| iOS mobile | 1,054 | pull request | Existing `run-ios-ci` opt-in remains; an explicit pass-through check was added |
| Android mobile | 998 | pull request | Fixed the Android job condition so it actually honors `run-android-ci` |
| Push relay | 701 | pull request | Remains a small path-scoped PR check |
| Windows and Linux downloads | 682 | pull request | PR packaging now requires `run-runtime-ci` |
| Mac tests | 572 | pull request | Mac and onboarding jobs now require `run-mac-ci`; nightly and manual runs remain |
| Open Computer Use compatibility | 326 | pull request | PR job now requires `run-ocu-ci` |

Across all workflows, 5,707 runs were pull-request events, 429 were pushes, and
130 were manual dispatches. The workflow-run API does not expose billable
minutes for this account with the current token: the timing endpoint returns
zero billable milliseconds, so the counts above are the reproducible baseline;
they are not presented as invoice minutes. The representative job sample found
the iOS job averaging about 59 minutes, Android about 11 minutes, and the Mac
fleet job about 3.6 minutes per completed sample, which is why those jobs are
the first candidates for gating.

## Billing interpretation

The owner-provided December 1–31 screenshot shows $1,876.62 gross usage and an
account-wide included-usage/credits modal with $1,921.35 total credits:
$1,909.22 is “Free usage, 100% off” and $12.00 is included compute, fully used.
Those figures reconcile to $1,921.22, a $0.13 display-rounding or other-credit
difference. Free usage is therefore about 99.37% of the displayed credits and
the included compute is about 0.62%; the gross line should not be read as a
$1,876.62 cash charge without the final invoice. GitHub’s billing endpoint was
not readable with the current token because it requires the `user` scope, so the
screenshot is the available billing evidence and an owner billing export is
needed for final invoice attribution.

The private repositories with Actions runs in the same 30-day window were:

| Repository | Workflow runs |
| --- | ---: |
| `Spshulem/AI-SEO` | 69 |
| `Spshulem/strictly` | 54 |
| `Spshulem/TitansRTS` | 15 |
| `Spshulem/sales-agent` | 9 |
| `Spshulem/titan-defense` | 8 |
| `Spshulem/strictly-regent` | 3 |
| `Spshulem/openagi-model` | 2 |

These 160 runs identify the repositories that can consume included private
repository allowance. The available API token cannot expose their billable
minute breakdown, so the exact share of the $12 cannot be assigned from this
checkout alone.

## Mac mini recommendation

The repository is public and GitHub currently reports zero registered
self-hosted runners for it. Paseo reports one online host named `macbook`, but
that is a Paseo host registration, not a GitHub Actions runner, and no Mac mini
capacity or runner service is discoverable from the connected control plane.
No runner was registered or granted access.

If Spencer approves using minis, register a dedicated runner group after
confirming the machines and capacity. Use ephemeral runners or a clean VM/clone
per job, a dedicated non-admin macOS account, no personal iCloud/Apple signing
credentials, and a repository-scoped registration token with the minimum
Actions permissions. Keep the label private, for example
`openagi-macos-ci`, and change only trusted triggers (`main`, nightly, release,
and manually dispatched runs) to `runs-on: [self-hosted, macos, openagi-macos-ci]`.
Do not run fork pull-request code on a mini: public-repository fork code is
untrusted and could read the runner filesystem or network. PRs should remain on
hosted runners or use the small smoke check until an isolated, ephemeral mini
pool is approved.

Branch protection is currently absent (`main` is not protected). After this PR,
the owner should require `PR smoke` and the relevant pass-through workflow
checks if branch protection is enabled. Do not require the opt-in heavy job
names, because skipped jobs are intentional until a label or trusted trigger
requests them.
