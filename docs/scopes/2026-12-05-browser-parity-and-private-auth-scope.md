# Unified OpenAGI Coding Workspace — Slice 5 Scope: Browser Parity, Interactive Takeover & Private Auth Broker

**Status:** Scoped & verified against `origin/main` (`v0.0.99`, `2b5eab32e946801f91e9f6b7f9b83a1dd1665d9e`, after `#426`–`#429` and `#450` merged); ready for owner engine decision before implementation.  
**Parent Spec:** [2026-12-01-unified-coding-workspace-spec.md](./2026-12-01-unified-coding-workspace-spec.md) · [2026-12-01-unified-coding-workspace-checkpoint-1.md](./2026-12-01-unified-coding-workspace-checkpoint-1.md)  
**Guardrails:** Zero bulk profile/credential imports, zero real account access, zero paid cloud spend in this scope; all acceptance validation runs against a local synthetic web app, a dedicated fake test account, and a mocked Google OAuth server.

---

## 1. Product Flow & Non-Negotiable Principles

1. **Prompt → Live Preview → Shared Session:** User tells any OpenAGI coding agent *"run this and open the browser"*. The node starts the dev/preview server (via authenticated preview routing), launches a **fresh isolated QA/anonymous browser session by default**, opens the preview URL, and attaches a live browser card to the canonical `chatId`.
2. **Seamless iPhone + Web Takeover & Handoff:** From **iPhone** or **OpenAGI Web/Mac**, the owner opens that exact live browser session, watches agent actions in real time, taps **Take Control** (or **Private Login**) to interact directly (touch, scroll, keyboard, password/2FA/passkey), and taps **Hand Back to Agent** so the agent resumes on the exact same authenticated tab/session.
3. **Private Login Mode (Hard Blindfold):** While the owner is signing in or completing MFA, OpenAGI **deterministically suspends** all agent input, DOM/accessibility snapshots, screenshots, console/network log reads, and `rrweb`/video recording. No keystrokes, passwords, OTPs, cookies, or auth-redirect URLs touch prompts, `events.jsonl`, `ComputerUseLog`, FTS5/vector indexes, or git worktrees.
4. **Reusable Owner-Authorized Logins vs Isolated QA Default:**
   - **Default (`ephemeral_qa`):** Every agent run starts in a clean, anonymous, zero-cookie context discarded immediately on close.
   - **Opt-In Named Auth Profile (`owner_authorized`):** Owner explicitly saves/binds a login to a scoped profile (`owner / project / allowedOrigins / eligibleAgents`) so eligible future agents/runs reuse the authenticated browser state without routine reauth, while **audit, revoke, and instant logout/wipe** stay one tap away.
5. **Strict Separation of Browser State vs OAuth/API Credentials:**
   - **Browser Profile Vault** holds *only* site-scoped browser session state (cookies/storage for web UIs that lack APIs or require browser QA).
   - **OAuth/API Credential Broker** (OpenAGI Connections) holds *all* API/OAuth tokens. Specifically, **Bob uses official Gmail OAuth** (`src/integrations/google.js` PKCE S256 + server-side refresh token + confirmation-gated tools), never scraped Gmail browser cookies.
   - Neither raw cookies nor OAuth/API tokens are ever injected into agent prompts, tool outputs, logs, transcripts, or worktrees.

---

## 2. Repo, Runtime & BuildBot3 Reuse Inventory (Verified on `origin/main` `2b5eab32`)

| Layer | Existing Asset (Verified Path on `origin/main`) | What Can Be Reused As-Is | Gaps / Security Issues to Fix |
|---|---|---|---|
| **Paired Nodes & Transport** | `src/node-control.js` (`NodeControlBroker`), `src/node-registry.js`, `src/mobile-node.js` (`L156–L206` coding allowlist) | Outbound-poll SSRF-safe capability dispatch, `matchNodeSelector`, 20m durable lease-revocation queue, strict mobile route allowlist (already exposes `/coding/api/*` while keeping `/coding/api/export` owner-only). | Polling broker is request/response (`256 KB` cap); interactive screencast/input needs an owner-authenticated WebSocket relay channel + explicit mobile route allowlist entries for `/coding/api/browser/sessions/*` and `/coding/api/browser/profiles/*`. |
| **Authenticated WS Relay Pattern** | `src/hosted-interface.js` (`attachVoiceRelay`, `attachDeviceModelRelay`, `attachG2SpeechRelay`), `src/voice/relay.js`, `src/device-model-relay.js` | Battle-tested `http.Server` WebSocket `upgrade` routing with Bearer/cookie/paired-node authentication and clean teardown on `app.close()`. | Mirror this exact pattern as `attachCodingBrowserRelay` for `/coding/api/browser/sessions/:id/stream` (CDP screencast frames + touch/keyboard input frames). |
| **Leases, Approvals & Redaction** | `src/coding/leases.js` (`WriterLeaseManager`), `src/coding/approvals.js` (`CodingApprovalStore`), `src/coding/redact.js`, `src/coding/direct-runner/index.js`, `src/fleet/secret-handoff.js` (PR `#450`) | Monotonic fencing tokens, concurrent Mac+iPhone idempotent approval cards, streaming secret/file redaction, `DIRECT_CHILD_ENV_ALLOWLIST`, and out-of-band secret-scrubbing patterns across transcripts/FTS/vectors. | Need browser-session control-owner lease transitions (`agent` ↔ `human_control` ↔ `human_private_login`) plus origin-scoped profile grant approvals. |
| **Computer Use & Audit Log** | `src/integrations/computer-use.js`, `src/computer-use-log.js`, `mac/Sources/OpenAGIComputerCore/*` | Sequence-fenced node session leases, immediate `abortSession` revocation pattern, immutable per-action audit log. | Operates on whole macOS screen (cannot isolate tabs/profiles, breaks headless Linux nodes, risks leaking unrelated windows). Browser parity must be a dedicated, sandboxed `coding-browser` capability, not OS-wide screen control. |
| **Connections & Official Gmail OAuth (Bob)** | `src/integrations/google.js` (`L3–L159`: `GoogleClient`, `registerGoogleTools`), `src/companion-routes.js` (`L104–L134`: `/integrations/google/{connect,callback,disconnect}`), `src/mcp-oauth.js`, `mobile/ios/Sources/App/WebSignIn.swift` | Official Gmail & Calendar OAuth 2.0 + PKCE S256 (`gmail.readonly`, `gmail.compose`, `gmail.send`, `calendar.events`), server-side `GOOGLE_REFRESH_TOKEN`, confirmation-gated `gmail_create_draft` & `gmail_send_message`, iOS `SFSafariViewController` zero-credential-leak callback. | (1) `GoogleClient` (`L45`) requires all 4 Gmail+Calendar scopes in one global `.env` token with no per-agent/per-project scope grants (cannot grant Bob Gmail-only without exposing Calendar or sharing with arbitrary coding runs); (2) `/integrations/google/disconnect` (`L130–L134`) only clears local `.env` and tells the user to revoke manually instead of calling `POST https://oauth2.googleapis.com/revoke`. |
| **Paseo `v0.18.1` Browser & Preview** | `paseo-v0.18.1` service proxy docs, `browser-tools/broker.ts`, `resident-webviews.ts`, `pane/index.web.tsx` | Clean preview hostname convention (`<script>--<branch>--<project>.localhost` + optional wildcard `publicBaseUrl`) and proven 20-tool browser verb vocabulary (`new_tab`, `snapshot`, `click`, `fill`, `screenshot`, `logs`). | **Critical gaps:** (1) Paseo's browser pane is **Electron-desktop-only** (`pane/index.web.tsx` renders "unavailable" on Web/iOS — zero iPhone/Web live takeover); (2) uses one shared `persist:` partition (no isolated QA default or origin-scoped profile vault); (3) Paseo warns *"Daemon password authentication does not protect proxied dev services"*; (4) no Private Login agent suspension. |
| **BuildBot3 Existing Steel Work** | Host scripts `~/steel/{pool-up.sh,slot.sh}`, `~/steel-pool/{package.json,hold-session.js,cdp-check.js}`, and warm containers (`ghcr.io/steel-dev/steel-browser:latest` on loopback `:3120`/`:3130`) | Proves `ghcr.io/steel-dev/steel-browser:latest` (Apache-2.0) runs stably for weeks on BuildBot3 with `--cpus 2 --memory 4g --shm-size 1g`, Playwright `chromium.connectOverCDP(...)`, and slot-pool isolation. | **Security anti-patterns that MUST NOT be reused:** (1) `-v ~/steel/creds:/creds:ro` mounts raw env secrets into browser containers; (2) slot-bound `/app/.cache` profiles lack owner/project/site scoping, expiry, and revocation; (3) `hold-session.js` relies on one-shot impersonation links + `setInterval` keep-alive; (4) no OpenAGI auth wrapper, mobile touch UI, or Private Login blindfold. |

---

## 3. Gap Matrix (Target Capabilities vs Today)

| Capability | OpenAGI Today (`v0.0.99`, `#426`–`#429` Merged) | Paseo `v0.18.1` | BuildBot3 Steel Prototype | Slice 5 Target |
|---|---|---|---|---|
| **"Run this & open browser" preview launch** | No workspace preview proxy or browser capability | Yes (`paseo.json` service proxy + Electron webview) | Manual URL via Playwright | **Yes:** `coding-preview` (owner-auth loopback/tunnel proxy) + `coding-browser` capability |
| **iPhone + Web live view & interactive takeover of same session** | WS relay infrastructure exists (`src/voice/relay.js`); no browser viewer (`WebSignIn.swift` is OAuth-only) | **No** (Electron-only; unavailable on web/iOS) | Raw unauthenticated local `/v1/sessions/debug` | **Yes:** Owner-auth WS CDP screencast + touch/keyboard bridge in OpenAGI Web/Mac & iOS sheet |
| **Private Login Mode (agent blindfolded during login/MFA)** | Out-of-band secret scrubbing exists for chat (`src/fleet/secret-handoff.js`), none for browser sessions | None | None | **Yes:** Hard CDP gate suspends agent commands, snapshots, screenshots, logs & recording until handback |
| **Fresh isolated QA / anonymous profile by default** | N/A | No (shared `persist:` partition) | Manual `newContext()` | **Yes:** Default `ephemeral_qa` context per run; wiped on close |
| **Owner-authorized login reuse across eligible agents/runs** | None | Implicit/unscoped desktop cookies | Unscoped slot dirs | **Yes:** Isolated named `BrowserProfile` vault scoped by `owner + project + allowedOrigins + eligibleAgents` |
| **Audit, revoke & instant logout/wipe** | Exists for computer-use & sharing contacts | Manual clear-all desktop data | `rm -rf` on host | **Yes:** One-tap Revoke Grant, Logout/Wipe Profile (closes active tabs + deletes profile dir), immutable audit log |
| **OAuth/API credential separation (Bob Gmail OAuth)** | `src/integrations/google.js` exists (global `.env`, local-only disconnect) | N/A | Raw `/creds:ro` mounted in containers | **Yes:** Scoped `CredentialBroker` (Bob → official Gmail OAuth only) + real Google revoke API call + zero raw token/cookie leakage |
| **Bulk Chrome/Safari/Keychain import** | Blocked by design (`AT-02`) | Not present | Not present | **Explicitly forbidden** (opt-in fresh/private interactive sign-in only) |

---

## 4. Architecture Comparison: Steel Managed vs Steel Self-Hosted vs Paired/Local Browser

| Criterion | A. Steel Cloud (Managed) | B. Steel Self-Hosted (`steel-dev/steel-browser`, Apache-2.0) | C. Paired/Local Chromium + Playwright/CDP Runtime |
|---|---|---|---|
| **Localhost / Private Dev Preview Reachability** | **Poor.** Cloud browsers cannot reach `127.0.0.1` or Tailscale/LAN dev servers without publicly exposing every preview. | **Strong on Linux/Docker nodes** (BuildBot3 host/Docker network reaches local previews directly). Heavy on MacBook (requires Docker Desktop/Colima + 4 GB RAM/container). | **Best.** Runs natively on MacBook *and* Linux paired nodes; reaches `127.0.0.1`, Paseo `*.localhost` proxies, and LAN/Tailscale previews with zero Docker overhead. |
| **Persistent Profiles & Isolation** | Managed **Profiles API** (`persistProfile: true`) exists, **but** profiles live in Steel's cloud rather than owner-controlled storage. | **No managed Profiles API** in OSS; persistence requires local Docker volume mounts (`persist: true` / host dirs) plus a container pool like BuildBot3's `pool-up.sh`. | **Full control.** Ephemeral QA uses instant `<200ms` `browser.newContext()` (incognito); owner-authorized profiles use isolated `<dataDir>/coding/browser-profiles/<profileId>` dirs (`chmod 0700`) with single-writer lock & instant wipe. |
| **Mobile (iPhone) + Web Interactive Handoff** | Built-in `debugUrl?interactive=true` (cloud-hosted viewer). Works on mobile web iframe, but auth/session streams traverse third-party cloud. | Built-in `/v1/sessions/debug` + `/v1/sessions/cast`, **but** unauthenticated by default, desktop-oriented UI, and cannot natively suspend agent CDP/recording without an OpenAGI proxy in front. | OpenAGI hub proxies CDP `Page.startScreencast` (JPEG/WebP adaptive FPS) + `Input.dispatchTouchEvent/KeyEvent` over owner-authenticated WebSocket (`attachCodingBrowserRelay`) into a **first-class iOS + Web takeover sheet** (touch toolbar, password/autofill input bar, Private Login shield). |
| **Private Login Mode Enforcement** | Cannot guarantee zero third-party telemetry/rrweb capture on cloud-managed debug plane. | Enforceable **only** if OpenAGI owns the CDP proxy between agents and the Steel container (blocking direct `:9223` access). | **Deterministic.** OpenAGI `BrowserSessionBroker` is the sole CDP owner; flipping `controlMode = "human_private_login"` synchronously gates all agent RPCs, pauses agent screencast/snapshots, disables log/DOM/recording sinks, and routes input strictly from owner's authenticated WS. |
| **Retention & Data Residency** | Launch: **7-day** retention, **15-min** max session. Scale: **14-day** retention, **1-hr** max session. Enterprise: custom/24-hr. Third-party cloud residency. | **100% owner-controlled** on host (BuildBot3/VPC). Unlimited session duration & explicit owner wipe. | **100% owner-controlled** on Mac/Linux node (`<dataDir>/coding/browser-profiles`). Ephemeral QA = 0-day retention; owner profiles = explicit TTL + instant wipe. |
| **License & Cost** | Launch: $0/mo + $0.10/hr + $10/GB proxy ($30/90d credit, 15m cap). Scale: **$250/mo** + $0.08/hr + $6/GB (1h cap). | **Apache-2.0 ($0 platform fee)**. Compute cost: ~2 vCPU / 4 GB RAM per warm container on BuildBot3. | **Apache-2.0 (`playwright-core` + Chromium) — $0 marginal cost.** Scales down to 0 RAM when idle; ~250–400 MB per active tab context. |

### Recommendation (Evidence-Backed)
**Do NOT use Steel Cloud Managed** for OpenAGI Unified Coding Workspace (it breaks localhost preview workflows, adds $250/mo+ cost and 7–14 day retention / 15m–1h session limits, and routes private owner logins/MFA through third-party cloud servers).

**Recommended MVP Architecture: Clean-Room OpenAGI `BrowserSessionBroker` (Paired/Local Chromium + CDP Primary, Self-Hosted Steel Adapter Optional on Linux Pool Nodes)**
1. **Unified `coding-browser` Node Capability:** Runs identically on MacBook (native `playwright-core` + Chromium, zero Docker) and headless Linux paired nodes like BuildBot3 (either native Chromium or attaching to an existing **self-hosted Steel container** via CDP *with `/creds:ro` removed* and direct port `:9223` firewalled behind the broker).
2. **One Auth-Gated Interactive Takeover Surface (Web + iPhone):** Both backends expose the exact same CDP-backed screencast + input WebSocket channel proxied through OpenAGI's authenticated hub (`attachCodingBrowserRelay` on `/coding/api/browser/sessions/:id/stream`), rendered natively in OpenAGI Web/Mac and in a SwiftUI sheet on iPhone.
3. **Zero Cloud Spend, Zero Lock-In:** Runs immediately on existing Mac + BuildBot3 hardware at $0 incremental SaaS cost while leaving a clean backend interface if Steel Cloud stealth scraping is ever explicitly opted into later.

---

## 5. Security Architecture: Private Login Mode & Auth/Profile Separation

### 5.1 Browser Session Control State Machine (Single-Writer Lease)
Every browser session (`bsess_<uuidv7>`) holds an explicit fencing lease extending `WriterLeaseManager` (`src/coding/leases.js`):

```mermaid
stateDiagram-v2
    [*] --> EphemeralQA: Agent "open browser" (default)
    [*] --> AuthorizedProfile: Agent requests scoped profile (owner approved)
    EphemeralQA --> AgentControl: Fresh zero-cookie context
    AuthorizedProfile --> AgentControl: Origin-filtered profile mounted
    AgentControl --> HumanControl: Owner taps "Take Control" (iPhone/Web)
    AgentControl --> HumanPrivateLogin: Owner taps "Private Login" OR auth/MFA URL detected
    HumanControl --> HumanPrivateLogin: Owner toggles "Private Mode"
    HumanPrivateLogin --> AgentControl: Owner taps "Hand Back to Agent" (fencingToken++)
    HumanControl --> AgentControl: Owner taps "Hand Back to Agent" (fencingToken++)
    AgentControl --> Revoked: Owner taps "Revoke / Logout"
    HumanPrivateLogin --> Revoked: Owner taps "Revoke / Logout"
    Revoked --> [*]: Context closed + profile wiped (if Logout)
```

**Hard Invariants during `HumanPrivateLogin`:**
- **Agent input hard-blocked:** Any `browser_click`, `browser_type`, `browser_fill`, `browser_evaluate`, `browser_navigate`, or `browser_upload` call fails closed with `423 human_private_login_active`.
- **Agent observation hard-blocked:** `browser_snapshot`, `browser_screenshot`, `browser_logs`, network capture, and `rrweb`/video recording are **paused and dropped** (no buffered screenshots or DOM diffs captured during login).
- **URL/Query Redaction on Resume:** When control returns to `AgentControl`, the broker emits a single sanitized transition event (`{ op: "private_login_completed", origin, title }` — **stripping query strings, hash fragments, OAuth `code`/`state`, and `Set-Cookie` headers**).
- **No Raw Credential Exposure:** Cookies, `localStorage`, IndexedDB, and `storageState` are never readable via any agent tool (`browser_evaluate` runs in an isolated/audited policy mode, `document.cookie` / storage export blocked from tool summaries, and `src/coding/redact.js` scrubs any accidental bearer/cookie token).

### 5.2 Strict Separation: Browser Profile Vault vs OAuth/API Credential Broker

| Store | Storage Location (`0700`/`0600`) | What Lives Here | Who Can Access | Scope & Revocation |
|---|---|---|---|---|
| **Browser Profile Vault** (`src/coding/browser/profiles.js`) | `<dataDir>/coding/browser-profiles/<profileId>/` (isolated Chromium `userDataDir` + `manifest.json`) | Authenticated browser state for web apps used in visual QA/previews (e.g., staging app, test SaaS dashboard). **Never** API keys or Google OAuth tokens. | **Only** `BrowserSessionBroker` on the owning node, strictly on `allowedOrigins[]` matching `ownerId + projectId + eligibleRunners[]`. | One-tap **Revoke Project Grant** (stops future reuse), **Logout & Wipe** (closes active contexts + deletes `userDataDir`), automatic TTL expiry, immutable audit log (`browser-audit.jsonl`). |
| **OAuth / API Credential Broker** (`src/integrations/google.js` + `src/coding/auth-broker.js`) | `<dataDir>/.env` / `<dataDir>/mcp/auth/` (owner-only, never mounted in containers or worktrees) | Official OAuth refresh/access tokens (**Bob's Gmail OAuth** via `GoogleClient`, Google Calendar, MCP OAuth, GitHub/Linear API tokens). | **Only** server-side OpenAGI tool handlers (`gmail_search`, `gmail_read`, `gmail_create_draft`, `gmail_send_message` with `needsConfirmation: true`). Agents receive *tool results*, never tokens. | Scoped per agent/project (`agentScopes: { bob: ["gmail.readonly", "gmail.compose"] }`), one-tap **Disconnect + OAuth Revoke** (`POST https://oauth2.googleapis.com/revoke`), full audit log. |

**Bob Gmail Rule:** Bob accesses Gmail **exclusively** through OpenAGI's official `GoogleClient` OAuth 2.0 flow (`/connections` → `/integrations/google/connect`) with explicit scope grants and confirmation-gated sends — **never** by opening `mail.google.com` in a shared browser profile or exporting Gmail cookies.

---

## 6. Recommended MVP & Slice 5 Backlog (Next Slice After Merged `#426`–`#429`)

**Where This Fits:** PRs `#426`–`#429` are merged in `origin/main` (`v0.0.99`). Slice 5 stacks cleanly off `origin/main` as **two small reviewable PRs** (`Slice 5A` backend/broker + `Slice 5B` Web/iOS takeover UI & optional BuildBot3 Steel adapter) once the engine decision below is approved.

| ID | Slice | Workstream | Concrete Deliverables | Acceptance Tests |
|---|---|---|---|---|
| **B4.1** | 5A | **Authenticated Preview & Browser Session Broker** | `src/coding/browser/{broker,cdp-engine,preview-proxy}.js` exposing `coding-browser` capability (`open`, `snapshot`, `act`, `takeover`, `private_login`, `handback`, `close`) + owner-auth preview proxy for dev servers (`127.0.0.1` / Paseo scripts) so iPhone/Web can open local previews securely. | AT-13, AT-15 |
| **B4.2** | 5A | **Private Login Blindfold & Fencing Lease** | Extend `WriterLeaseManager` for browser session control (`agent` / `human_control` / `human_private_login`); hard-block agent input, DOM/screenshot/logs, and recording during `human_private_login`; strip auth query params/cookies on handback. | AT-13 |
| **B4.3** | 5A | **Scoped Browser Profile Vault & Audit/Revoke** | `src/coding/browser/profiles.js` — `ephemeral_qa` default vs opt-in `owner_authorized` profiles scoped by `ownerId`, `projectId`, `allowedOrigins[]`, `eligibleAgents[]`, TTL; routes `GET/POST /coding/api/browser/profiles`, `POST .../revoke`, `POST .../logout` (wipe `userDataDir` + kill active contexts) + `browser-audit.jsonl`. | AT-14, AT-15, AT-16 |
| **B4.4** | 5A | **OAuth / Credential Broker Scoping (Bob Gmail)** | Upgrade `src/integrations/google.js` & `src/companion-routes.js` with per-agent/per-project OAuth scope grants (Bob → official Gmail OAuth only), real Google token revocation (`POST https://oauth2.googleapis.com/revoke`) on `/integrations/google/disconnect`, and explicit guard refusing Gmail browser-cookie scraping for Bob. | AT-17 |
| **B4.5** | 5B | **Web & iPhone Live Takeover + Private Login UI** | `attachCodingBrowserRelay` WS screencast + touch/keyboard relay (`/coding/api/browser/sessions/:id/stream`), Web/Mac inline browser pane, and iOS `CodingBrowserTakeoverSheet.swift` (live canvas, touch/scroll/text input bar, **Take Control**, **Private Login** shield indicator, **Hand Back**, **Revoke/Logout**). Allowlist routes in `src/mobile-node.js`. | AT-13, AT-16 |
| **B4.6** | 5B | **Optional BuildBot3 Self-Hosted Steel Adapter** | Wire `src/coding/browser/steel-adapter.js` to attach to BuildBot3 `steel-browser` containers via CDP *only* through OpenAGI's `BrowserSessionBroker` (zero `/creds:ro` mount, no raw `:9223` exposure), verified with synthetic test fixtures. | AT-13, AT-15 |

---

## 7. Concrete Acceptance Plan & Demo (Local Synthetic Test App + Test Account)

All five acceptance tests run against a local synthetic demo web app (`http://127.0.0.1:<ephemeral-port>`) with a fake test account (`qa-test@example.test` + synthetic TOTP MFA code `123456`) and a mocked Google OAuth server — **zero real accounts, zero external spend, zero bulk imports**:

1. **AT-13 — Phone + Web Takeover, Private Login & Handback:**
   - Agent receives *"run the demo app and open the browser"* → starts test preview server and opens an `ephemeral_qa` browser session attached to the chat.
   - Owner opens the live session from **OpenAGI Web** and **iPhone** → sees the live login screen.
   - Owner taps **Private Login** on iPhone → enters test password + MFA code `123456` → concurrent agent `browser_click` / `browser_screenshot` / `browser_snapshot` / `browser_logs` calls all fail closed (`423 human_private_login_active`) and zero keystrokes/passwords/cookies appear in `events.jsonl` or audit logs.
   - Owner taps **Hand Back to Agent** → agent resumes on the **same authenticated tab** (sees signed-in dashboard) and completes a verification check.
2. **AT-14 — Approved Reuse Across Eligible Agents/Runs:**
   - Owner approves saving the test-account session as profile `demo-staging-qa` scoped strictly to `{ projectId: "demo/app", allowedOrigins: ["http://127.0.0.1:<port>"], eligibleAgents: ["codex", "claude"] }`.
   - A second coding run on `demo/app` requests `demo-staging-qa` → attaches already signed in with zero reauth; a run on a *different* project (`other/repo`) or navigating to an unlisted origin (`http://evil.test`) is **refused fail-closed** (`403 profile_scope_denied`).
3. **AT-15 — Isolated QA / Anonymous Default:**
   - A new agent run asks *"open the preview to test fresh signup"* without requesting a named profile → automatically receives a brand-new `ephemeral_qa` context with zero cookies/storage from `demo-staging-qa`; context is wiped immediately on close.
4. **AT-16 — Audit, Revoke & Instant Logout:**
   - Owner inspects `browser-audit.jsonl` (shows every attach, takeover, private login start/end, and reuse event with zero secret values).
   - Owner taps **Revoke & Logout** on `demo-staging-qa` → active browser contexts close immediately, `userDataDir` is deleted from disk, and any subsequent reuse attempt fails closed (`404 profile_revoked`) and forces fresh anonymous/re-auth flow.
5. **AT-17 — OAuth / Browser Credential Separation (Bob Gmail):**
   - Bob executes `gmail_search` + `gmail_create_draft` via official brokered `GoogleClient` OAuth (mocked OAuth server) while raw `GOOGLE_REFRESH_TOKEN` and access tokens never appear in prompts, tool outputs, logs, or worktrees; disconnecting invokes the mocked Google revoke endpoint, clears the grant immediately, and blocks further Gmail calls.

---

## 8. Flagged Owner Decision (Before Starting Slice 5 Implementation)

All scoping deliverables are complete. One product/infra decision is needed from the owner before starting **Slice 5A** implementation:

- **Decision:** Which browser engine should be built first for **Slice 5A MVP**?
  - **Option A (Recommended): Paired-Node Managed Chromium/Playwright (`cdp-engine.js`) first, with Self-Hosted Steel Adapter (`steel-adapter.js`) as an optional Linux pool backend (`B4.6`).** Works natively on both MacBook (no Docker) and BuildBot3 Linux at $0 cost, reaches `127.0.0.1`/LAN previews directly, gives deterministic CDP-level Private Login enforcement, and reuses BuildBot3 Steel containers safely when desired.
  - **Option B: Self-Hosted BuildBot3 Steel pool only (`ghcr.io/steel-dev/steel-browser`) behind OpenAGI's proxy.** Fast on BuildBot3, but cannot run browser sessions natively on a MacBook without Docker/Colima and still requires building OpenAGI's own profile vault, auth proxy, and Private Login CDP gate.
  - **Option C: Steel Cloud Managed.** Not recommended (breaks localhost dev previews, costs $250/mo+ for >15m sessions / 14-day retention, and routes private login/MFA streams through third-party infrastructure).
