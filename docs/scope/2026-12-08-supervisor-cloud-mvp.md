# Supervisor Cloud: repo-backed MVP scope and pilot

**Owner:** Spencer
**Date:** 2026-12-08 (UTC)
**Status:** Reviewable scoping proposal; no fleet change, paid resource, merge, or customer data use

## Decision

Proceed with a **single-tenant, always-on hosted Supervisor control plane** as a
non-production pilot. The pilot should run one pinned OpenAGI daemon on a small
Linux host, pair one existing Mac runner and one existing Linux runner, and use
synthetic fixtures with `observe`/dry-run behavior. It should prove durable queue
and approval state, worker reconnect, restart recovery, and single-writer fencing
before any live action is enabled.

The read-only evidence below identifies **BuildBot3 as the currently observed
OpenAGI controller**: it is the current host, owns the running `hosted-server.js`
process, and answers the authenticated daemon API. This is an observation, not a
fleet migration decision. Distiller answers `/health` over Tailscale but its
authenticated state was not inspected; therefore whether Distiller is the
authoritative daemon, a second controller, or only a reachable node remains an
explicit unknown. The pilot must not promote either host until the authority check
and fencing checks pass.

The MVP is intentionally **single tenant**. A future paid multi-tenant service
would require a separate licensing decision: the repository is under PolyForm
Noncommercial 1.0.0 (`LICENSE:1`, `README.md:136-138,554-556`), and the README
states that commercial use, including a revenue-generating service, needs
separate permission.

## What was verified (read-only, 2026-12-08)

### Authority and host evidence

| Question | Evidence | Finding | Confidence / unknown |
|---|---|---|---|
| Which machine is running the daemon now? | `hostname` returned `buildbot3`; `ps` showed `/home/dev/openAGI/examples/hosted-server.js`; `/proc/2708829/cgroup` places PID 2708829 in `app.slice/openagi.service`. | BuildBot3 is the observed live controller for this checkout. | High for this host and moment; not proof that no other controller can act. |
| Does it answer locally? | `GET http://127.0.0.1:43210/health` returned `200 {"ok":true,"firstRun":false}`. | Daemon is live. | High. |
| What is its configured public origin? | `/home/dev/.openagi/.env` (mode `0600`) has `HOST=127.0.0.1`, `PORT=43210`, and `OPENAGI_PUBLIC_URL=https://buildbot3.tailfc2f1c.ts.net:43210`. `tailscale status` separately reports a Funnel listener on `:8443`. | Local bind plus a configured Tailscale origin; auth is enabled. | High; do not copy the secret value into docs. |
| Is it supervised? | The process parent is the user systemd manager (PID 1136); the cgroup unit is `openagi.service`, although the system-wide unit lookup is empty. | It is user-systemd supervised, not a system-wide service. | High; exact unit file location and restart policy are still to be recorded. |
| Is Distiller reachable? | `tailscale status` lists `distiller-a270` at `100.73.29.88`; `GET http://100.73.29.88:43210/health` returned `200 {"ok":true,"firstRun":false}`. | A second live OpenAGI endpoint exists. | High; its authenticated state, data directory, and writer role are unknown. |
| Which host is authoritative, Distiller or BuildBot3? | BuildBot3 has the running process and local state; Distiller only yielded public health without a token. Repository history/specs describe Distiller as a proposed main and later describe mirroring to Distiller as follow-up (`docs/MAIN-AND-NODES.md:3-7`; historical fleet spec follow-up). | **Not resolved from read-only evidence.** | Blocker before any live cutover. |
| Does Distiller also run agents, schedulers, or integrations? | The public health response does not expose these. Authenticated `/agents`, `/cron`, `/integrations/status`, `/nodes`, and `/memory` were intentionally not queried without the correct credential. | **Unknown.** Do not infer from liveness or hostname. | Blocker for authority and duplicate-action analysis. |

The exact authority check for the pilot is: obtain owner-approved,
read-only authenticated snapshots from both origins; compare `identity.json`,
build/version, node registry, cron jobs, fleet mode, and recent action ledger;
then verify that only one host holds the writer lease. No endpoint in this scope
changes either host.

### Client endpoints and existing hosted capabilities

The repository gives a useful map of client behavior:

* The Mac app posts observations to `/observations`, sends normal turns to
  `/message`, subscribes to `/events` SSE, and uses `/fleet/api/*` for Supervisor
  state and actions (`mac/Sources/OpenAGI/Capture/CaptureBridge.swift:1-35`,
  `mac/Sources/OpenAGI/AppState.swift:628-710`,
  `mac/Sources/OpenAGI/Overlay/Fleet/FleetConsumer.swift:1-45`).
* A paired node sends `POST /nodes/heartbeat` every 30 seconds and receives
  queued work through `/nodes/control/poll` and posts results to
  `/nodes/control/result` (`src/hosted-interface.js:947-999,1577-1609,3982-4043`).
  Enrollment and revocation are `/nodes/enroll`, `/nodes/enroll/exchange`, and
  `/nodes/revoke`; credentials are node-scoped and stored in `node.json`
  (`src/hosted-interface.js:1300-1466`, `src/node-registry.js:201-298`).
* Browser/dashboard and CLI clients use authenticated `/health`, `/memory`,
  `/agents`, `/cron`, `/mcp`, `/integrations/status`, `/tasks`, `/message`, and
  `/events`; the route table is in `src/hosted-interface.js:1197-1230,
  1283-1299,1909-1941,2141-2268,2647-2701,3300-3491`.
* The hosted server starts the coding supervisor, fleet supervisor, ticker,
  channel consumers, node heartbeat/control worker, and iMessage bridge when
  listening (`src/hosted-interface.js:3967-4048`). The durable runtime wires
  AgentHost, cron, memory, tasks, observations, MCP, integrations, outreach,
  and FleetSupervisor (`src/abi-runtime.js:128-252,1444-1463`).

This is enough to pilot a control plane, but not enough to claim cloud
multi-tenancy. Missing MVP primitives are a tenant identifier on every durable
row and node credential, an action idempotency ledger, a renewable writer lease,
backup/restore automation, and a provider-secret boundary that is explicit in
the API contract.

### Durable state and secrets

The daemon resolves its default state to `~/.openagi`; `OPENAGI_DATA_DIR` is the
override (`src/data-dir.js:10-44`). The live process has
`OPENAGI_DATA_DIR=/home/dev/.openagi`. A read-only directory listing showed:

* `agent-host/` (agent metadata and `session-index.db`), `memory/`, `vectors/`,
  `observations/`, `tasks/`, `cron/`, `outreach/`, `pending-actions/`,
  `fleet/`, `coding/`, `agents/`, `nodes/`, `identity.json`, and `budget/`;
* append-only or journal-like files such as `memory/memory-events.jsonl`,
  `outcomes/events.jsonl`, `pending-actions/journal.jsonl`, and fleet action
  logs; and
* `.env` with mode `0600`, containing the bearer token, model credentials and
  integration credentials. OAuth/MCP material is also data-dir scoped by the
  runtime. The values were redacted and not copied into this document.

The Docker shape confirms the intended persistence contract: mount `/data`, set
`OPENAGI_DATA_DIR=/data`, and run as a non-root user (`Dockerfile:36-56`,
`docker-compose.example.yml:20-52`). The Mac capture implementation keeps raw
frames/thumbnails on the Mac and sends OCR/text metadata to the daemon
(`README.md:229-262`). That split must remain a product guarantee in the pilot.

## MVP boundary and data flow

### Hosted control plane owns

* tenant configuration, user identity, node enrollment and revocation;
* task/approval queues, schedules, dedupe keys, action ledger, worker leases,
  audit events, and delivery receipts;
* normalized status, Supervisor decisions in `observe` mode, and provider calls
  that are explicitly configured for the tenant;
* encrypted backups and restore metadata; and
* the browser/API surface over private connectivity.

### Workers retain

* Mac-only permissions and data: Screen Recording/Accessibility, raw capture
  frames, iMessage `chat.db`, native app control, and any local filesystem
  access;
* Linux runner checkout, process environment, build artifacts, and local tools;
* short-lived execution leases, local stdout/stderr needed to complete a task,
  and a receipt containing action id, result hash, timestamps, and error class;
* no provider master keys unless a task explicitly requires a BYO credential
  stored in the worker's OS secret store. The default is provider calls from the
  daemon; workers receive scoped work tokens.

### Daemon/provider boundary

Model prompts, tool arguments, OCR excerpts, and integration payloads can reach
the daemon and then the configured model/integration provider. Raw Mac frames,
full iMessage databases, and unrelated worker files stay on the worker. Every
task type must declare its data class (`local-only`, `daemon`, `provider`) and
redaction rule before it is admitted to the queue. BYO OpenAI/Anthropic/local
model credentials are supported as configuration choices; provider billing and
terms remain the customer's responsibility.

### Pairing and private connectivity

Use outbound-only worker connections over a private tailnet (Tailscale) or an
equivalent mTLS overlay. Do not expose the daemon's bearer API directly to the
public Internet. Pairing is a one-time owner-authenticated enrollment; the
worker stores only a revocable node-scoped token in `node.json`, as described in
`docs/MAIN-AND-NODES.md:11-30` and implemented in `src/node-registry.js:201-298`.

The pilot must pin the daemon origin, reject redirects, rotate/revoke worker
tokens, and show the node id, build, capabilities, and last heartbeat in the
operator view. A worker must fail closed when the lease is expired or the
daemon's certificate/origin changes.

### Tenant boundary (MVP single tenant, future-ready)

The pilot has one tenant and one control-plane data directory. Still add a
`tenantId` field to new queue, approval, receipt, audit, and node records and
assert it at every read/write boundary. Never use a shared global cron or action
ledger. A future multi-tenant service needs separate encryption keys, quotas,
rate limits, log partitions, backup/restore selection, and an operator access
audit; those are out of MVP.

### Single-writer fencing

Use a durable lease record such as `control-plane-lease.json` (or a small SQLite
table) containing `tenantId`, `controllerId`, `epoch`, `leaseUntil`, and a random
fencing token. A controller must renew before every scheduler tick and action
dispatch. Workers accept a command only when its `(tenantId, epoch, actionId)` is
new and the fencing token matches the currently leased controller. On lease loss,
the controller stops scheduling and dispatching, but may finish read-only
health/reporting. Every action has a unique idempotency key and a receipt written
before and after the external side effect. This is the guard against old/new
controllers both acting after a restart or network partition.

## Non-production pilot

### Fixture and operating mode

* Use a dedicated sandbox tenant, synthetic task text, fake model/provider
  adapters, and a dry-run integration that records intended calls without
  sending them.
* Pin an immutable image/release and keep the daemon in `observe` mode. Do not
  import `/home/dev/.openagi`, real transcripts, real credentials, or customer
  records; copy only the shape of state into temp fixtures.
* Pair one existing Mac and one existing Linux runner with test credentials and
  least-privilege capabilities. No production worker is re-paired.
* Exercise laptop-closed behavior by stopping the Mac companion or isolating it
  from the tailnet while the daemon remains online. The daemon must continue
  accepting scans, queued work, and approvals.

### Acceptance tests

| ID | Test | Pass condition | Evidence |
|---|---|---|---|
| P1 | Queue while laptop is closed | Submit a fixture scan and approval; both persist and are visible while Mac is offline. | API response, state snapshot, audit rows. |
| P2 | Reconnect | Reopen the Mac connection; only the outstanding lease is delivered, with a bounded retry and no duplicate action. | Worker receipt and action ledger. |
| P3 | Restart durability | Kill/restart the daemon during an idle queue and during a dry-run action. | State and approval survive; action remains `pending`/`in-flight` with recovery marker. |
| P4 | No replay | Restart after the fixture provider has recorded an idempotency key. | Provider fixture sees one key once; recovery writes a receipt rather than replaying. |
| P5 | Fencing | Start controller A, expire/isolate its lease, start controller B, then release A. | B advances epoch; A receives `fenced` and cannot dispatch. |
| P6 | Old/new overlap | Run two daemons against the same fixture directory with different controller ids. | Exactly one holds lease; duplicate scheduler ticks and duplicate approvals are zero. |
| P7 | Worker safety | Revoke a node token and alter the pinned origin. | Worker stops polling and reports a clear auth/origin error; no fallback to public HTTP. |
| P8 | Data placement | Submit a Mac capture fixture containing a synthetic image and OCR. | Image remains in worker fixture; only declared OCR fields reach daemon/provider fixture. |
| P9 | Provider choice | Run once with a fake BYO OpenAI adapter and once with a fake Anthropic/local adapter. | Credential references never appear in logs, receipts, or API responses. |
| P10 | Backup/restore | Snapshot, mutate, destroy the pilot data directory, restore to a new path, and restart. | Queues, approvals, epoch, and audit history restore; completed actions do not replay. |
| P11 | Cost telemetry | Run a 24-hour synthetic load at expected scan/approval rate. | CPU/RAM/storage/egress counters and model-provider spend are exported per tenant. |
| P12 | Rollback | Stop the pilot, restore the prior image and backup, and reconnect workers. | Read-only state is available; no action dispatch occurs until a fresh lease is acquired. |

Exit criteria: all P1–P12 pass twice, including one forced restart and one
network partition; no real external side effect is enabled; and the authority
check has a signed/read-only record naming the single controller.

## Bill of materials

### MVP pilot

* One pinned Linux VM or equivalent, 2 vCPU / 4 GB RAM, 40 GB encrypted SSD,
  private IPv4/IPv6 or Tailscale, and a systemd service.
* One encrypted object-storage bucket (or equivalent) for daily state backups,
  with a 30-day retention test fixture; no customer data.
* One metrics/log sink with redaction and 14-day pilot retention.
* OpenAGI daemon image, Node 22 runtime, and a release manifest/checksum.
* One sandbox tenant record, one owner/admin identity, one Mac worker, one Linux
  worker, scoped worker credentials, and synthetic provider adapters.
* Runbook for lease loss, restore, token revocation, and rollback; no paid
  production resource is authorized by this scope.

### Phase 2 (separate scope)

Phase 2 is deliberately excluded from the MVP decision:

1. Managed Linux workers with placement and concurrency limits, per-worker
   pools, queue priorities, and resource-aware scheduling.
2. Migration tooling from an existing main (export, scrub, import, dry-run,
   cutover, and rollback), including a no-dual-writer lock.
3. Private connectivity as a supported product path (Tailscale first; mTLS
   fallback), with certificate rotation and customer-managed network policy.
4. Optional Mac companion for iMessage and native computer use. Browser-only
   work should prefer a hosted browser worker; native Mac work remains on the
   companion.
5. A dedicated 128 GB CPU worker priced as an infrastructure hypothesis at
   roughly **$499–$799/month**, subject to provider quotes and utilization.
6. Dedicated GPU workers as a separately metered SKU; GPU capacity and model
   licensing are excluded from CPU plan economics.

Phase 2 also requires placement telemetry, noisy-neighbor limits, worker image
   signing, per-worker patch windows, and a customer-visible data residency
   choice.

## Dated cost model (hypotheses, 2026-12-08)

These are planning estimates, not vendor quotes. Validate against two providers
before purchasing anything. They assume one always-on Linux daemon, encrypted
block storage, daily encrypted backups, 100 GB/month egress, 2 hours/month of
operator time, and **exclude model/API, Tailscale, domain, tax, and support
labor**. Provider spend is customer BYO and should be metered separately.

| Monthly item | 2 vCPU / 4 GB | 4 vCPU / 8 GB | Basis |
|---|---:|---:|---|
| VM, always on | $18 | $36 | $0.025/$0.050 per hour planning rate |
| 40/80 GB encrypted SSD | $4 | $8 | $0.10/GB-month |
| Backups, 30-day retention | $6 | $10 | storage + request allowance |
| 100 GB egress allowance | $5 | $8 | $0.05/GB planning rate |
| Metrics/log retention | $3 | $5 | small pilot sink |
| Ops allowance | $20 | $30 | 2 h/month at $10–15/h internal hypothesis |
| **Estimated infrastructure total** | **$56/mo** | **$97/mo** | before provider/model spend |
| 25% contingency | $14 | $24 | incident/egress variance |
| **Planning envelope** | **$70/mo** | **$121/mo** | use for go/no-go |

Price hypotheses to test, not promises:

* **$49 personal:** likely negative margin if it includes the 2 vCPU envelope,
  backups, support, and any model spend. Test only as BYO-model, usage-capped,
  self-serve pricing or as an introductory experiment after license approval.
* **$149 team:** leaves approximately $28–$52/month before support and model
  spend under the two envelopes. It becomes plausible only with concurrency
  limits, BYO model credentials, metered overages, and no included GPU.

Record actual VM hours, storage GB-days, backup bytes, egress GB, operator
minutes, queue depth, and provider usage per tenant during the pilot. Do not
purchase resources or publish prices from this document.

## Backup, recovery, updates, migration, and rollback

**Backup.** Quiesce scheduler dispatch, acquire a read-only snapshot marker,
copy the data directory and lease/audit metadata to encrypted storage, verify a
checksum, and record image version plus schema version. Secrets should be
recovered through a separate secret-store export or re-entry process; do not put
provider keys in ordinary backups.

**Recovery.** Restore to a new directory, run migrations in dry-run mode, create
a new controller id and epoch, and require owner approval before reacquiring the
lease. Reconcile every `in-flight` action against its provider idempotency key;
mark `unknown` for review rather than retrying blindly.

**Updates.** Pin image digests, stage in the sandbox, run P1–P12, then perform a
rolling control-plane restart with the old controller fenced before the new one
dispatches. Existing self-update is opt-in and fast-forward based
(`src/abi-runtime.js:317-326`, `docs/MAIN-AND-NODES.md:140-147`); it is not an
acceptable cloud rollout mechanism until signed artifacts and fencing are in
place.

**Migration.** Export only an owner-approved source snapshot; scrub secrets and
personal data; import into a new tenant id; compare counts and hashes; pair
workers with new scoped credentials; pause the old scheduler; acquire the new
lease; then run a dry-run reconciliation. Keep the old installation read-only
for the rollback window.

**Rollback.** Fence the new controller, stop its dispatch loop, restore the
previous image/state, and require a new lease epoch. If action outcome is
ambiguous, keep it pending for review. Rollback never replays a completed
external action.

## Enterprise PHI / BAA prerequisites

The MVP makes no HIPAA or other compliance claim. A PHI-capable offering would
first need, at minimum:

* a signed BAA with the hosting provider, model providers, backup/log vendors,
  and every subprocesser that can receive PHI;
* documented data-flow and data inventory, minimum-necessary policy, tenant
  isolation tests, encryption in transit/at rest, key rotation, access control,
  workforce MFA, immutable audit logs, retention/deletion, restore testing,
  incident response, vulnerability management, and disaster-recovery targets;
* a policy that raw Mac frames, iMessage content, prompts, logs, support dumps,
  and provider telemetry are PHI-sensitive until classified otherwise; and
* customer controls for disabling provider calls, selecting an approved model,
  data residency, export/deletion, and emergency credential revocation.

Do not send PHI to a model, integration, log sink, or backup target until its
contract, BAA, retention behavior, and technical controls are reviewed.

## Implementation backlog

1. **Authority snapshot (P0):** authenticated read-only probe for Distiller and
   BuildBot3; produce a signed controller/role report without changing state.
2. **Tenant/action schemas (P0):** add tenant id, action idempotency key,
   receipt states, data class, and redaction policy.
3. **Lease/fencing (P0):** durable epoch lease, renewal, fencing errors,
   worker-side stale-command rejection, and overlap tests.
4. **Durable queue adapter (P0):** transactional enqueue/claim/ack/retry with
   restart markers and no-replay reconciliation.
5. **Worker protocol (P0):** outbound poll/heartbeat/result, origin pinning,
   token rotation/revocation, capability declaration, and backpressure.
6. **Sandbox fixtures (P0):** fake model/integration/provider, synthetic Mac
   capture, closed-laptop harness, and P1–P12 acceptance suite.
7. **Backup/restore (P0):** encrypted snapshot, checksum, restore-to-new-path,
   secret re-entry, and recovery runbook.
8. **Observability (P1):** per-tenant queue age, lease owner/epoch, action
   outcomes, worker heartbeat, CPU/RAM/storage/egress, and provider cost.
9. **Release/update (P1):** signed image, pinned digest, schema migration,
   staged restart, and rollback automation.
10. **Network hardening (P1):** Tailscale private path, TLS/origin pinning,
    public exposure review, and documented firewall policy.
11. **Commercial/legal (P0 before pricing):** obtain written permission or a
    commercial license path for hosting/paid distribution; review provider and
    worker software licenses.
12. **Phase 2 discovery (P2):** managed Linux placement, migration, hosted
    browser, Mac native companion, CPU-128 GB SKU, and separately metered GPU.

## Review questions and explicit unknowns

1. After the owner-approved authenticated snapshot, is Distiller the current
   main, a replica, or an unused reachable install?
2. Which exact clients are allowed to dispatch actions today, and is any second
   controller running outside the two inspected hosts?
3. What backup destination, retention, residency, and operator access are
   acceptable for the pilot?
4. Which BYO providers/models are permitted, and who pays for their usage?
5. What concurrency, RTO/RPO, and support assumptions should replace the cost
   hypotheses before a pricing experiment?
