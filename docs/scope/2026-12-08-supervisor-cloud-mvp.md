# Supervisor Cloud: repo-backed MVP scope and pilot

- **Owner:** Spencer
- **Date:** 2026-12-08; evidence and estimates updated 2026-12-10 (UTC)
- **Status:** Reviewable scoping proposal; no fleet change, paid resource, merge, or customer data use

## Decision

Proceed with a **single-tenant, always-on hosted Supervisor control plane** as a
non-production pilot. The pilot should run one pinned OpenAGI daemon on a small
Linux host, pair one existing Mac runner and one existing Linux runner, and use
synthetic fixtures with `observe`/dry-run behavior. It should prove durable queue
and approval state, worker reconnect, restart recovery, and single-writer fencing
before any live action is enabled. Use spare infrastructure or isolated local
fixtures; no provisioning or execution is part of this docs PR.

**Distiller is the main for the live pairing observed on December 10.** Its
own role response reports `main`, and its authenticated roster lists BuildBot3
as an online node. BuildBot3 still runs a local daemon with fresh cron and Fleet
state. Treat the hub role and permission to execute side effects as separate:
the evidence establishes the former and does not establish a fleet-wide single
writer. Neither host is a pilot target.

The [PolyForm Noncommercial license](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/LICENSE) and [README](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/README.md#license)
require separate permission for paid hosting or use in a revenue-generating
service. Spencer should confirm the rights to host the service and distribute
worker software, including contributor and dependency rights. Review provider
terms for hosted BYO keys, API versus consumer subscription access, and
retention before offering a paid plan.

## What was verified read-only

The December 8 snapshot saw an active BuildBot3 daemon, local state, and a Mac
heartbeat in its local registry. Distiller answered liveness but its role was
unresolved. The December 10 snapshot supersedes the role inference; it does not
establish when or why pairing changed. Hostnames below are labels; private DNS
suffixes, IPs, node IDs, credential values, and user paths are omitted.

| Question | December 10 evidence | Conclusion and limits |
|---|---|---|
| Which endpoint owns the observed pairing? | BuildBot3's saved `node.json` points to Distiller's tailnet HTTPS origin on `:8443`, confirms enrollment, and retains a scoped credential. BuildBot3's `GET /health?client=g2` reports `node`; Distiller's reports `main`. Distiller accepted that already-enrolled node credential on `GET /nodes`, reported itself as main with no upstream, and showed the matching BuildBot3 identity online with a fresh heartbeat at 23:29 UTC. | **Distiller is the authoritative main for this pairing.** BuildBot3 remains an active worker/runtime. The roster and confirmed enrollment establish the relationship. |
| Which origins are clients using? | BuildBot3's confirmed outbound worker pairing uses Distiller HTTPS `:8443`. The inspected Mac's saved default pairing points to the same origin but its confirmation flag is false, so it establishes a configured target only. BuildBot3 answered on loopback HTTP `:43210` and tailnet HTTPS `:43210`. `tailscale serve status` maps the latter to loopback and marks it tailnet-only; BuildBot3's separate `:8443` Funnel maps to a different backend. Distiller's HTTP `:43210` answered liveness on the tailnet; no credentials were sent there. | Verified BuildBot3 → Distiller traffic via the fresh roster heartbeat. No claim that browsers, mobile clients, or the inspected Mac currently use a particular origin successfully. Inventory remaining devices by sanitized saved origin and recent successful requests before migration. |
| What is still running on BuildBot3? | Loopback socket belongs to the live Node process; `/proc/<pid>/cgroup` and `systemctl --user show openagi.service` identify the active user unit and `Restart=always`. Runtime flags enable Fleet in `auto`; `cron/jobs.json`, `fleet/state.json` and `fleet/actions.jsonl` had fresh mtimes. | Pairing did not make BuildBot3 a stateless proxy. Flags and file activity show local runtime activity; they do not prove a successful external action or allow inferring which individual jobs can write. |
| Does Distiller run agents, schedulers, or integrations? | The scoped credential can read `GET /integrations/status`, which marks Telegram configured. The same credential receives HTTP 401 on `GET /agents` and `GET /cron`. Existing SSH from this host was denied by tailnet policy. | Distiller exposes a live integration status route and has at least one configured channel. Polling vs webhook, last successful delivery, active agents, enabled schedules, and last execution remain unverified. Being configured is distinct from being active. |

To close the migration gate, have the Distiller operator supply a redacted
local inventory: service/build/data root; running agent and scheduler counts;
enabled job classes and last run times; integration status and last success;
and which processes and credentials can write to each destination. Compare it
with BuildBot3 and client routing. Use aggregate metadata only, without
copying bodies, journals, credentials, or customer content. There is no
evidence of an existing cross-host writer lease.

### Current code and what the pilot must add

Source references are pinned to the repository snapshot inspected on
December 10. The deployed Distiller build was reported as v0.0.144; the source
links do not establish which features that build or its clients use.

| Surface | Existing implementation | Pilot gap |
|---|---|---|
| UI and CLI | [Hosted HTTP interface](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/hosted-interface.js): dashboard, `/message`, `/events` SSE, `/fleet/api/*`, pending approvals, tasks, cron, MCP and integration status. [CLI](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/cli-client.js) chooses flag → env → saved pairing → loopback. [Main-data router](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/main-data-router.js) forwards Fleet and selected workspace/mobile requests with upstream authorization; other cron remains local. | Owner login over private ingress, explicit route allowlist, approval authorization, queue readback after SSE reconnect. |
| Client capabilities | [Mac capture](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/mac/Sources/OpenAGI/Capture/CaptureBridge.swift) posts observation metadata; [Mac Fleet consumer](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/mac/Sources/OpenAGI/Overlay/Fleet/FleetConsumer.swift) reads state and submits owner actions over `/fleet/api/*`. Browser, mobile, and G2 are separate consumers of the hosted interface; pilot acceptance uses a second browser or CLI. | Check remote UI and worker protocol compatibility for the exact pinned build. No phone/G2 parity or capture ingestion in MVP. |
| Enrollment and work transport | [Node registry](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/node-registry.js) stores scoped credential hashes. Workers use enrollment and revocation, heartbeat, and `/nodes/control/poll` and `/nodes/control/result`. [NodeControlBroker](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/node-control.js) keeps queues and pending requests in memory. | Reuse transport, add durable queue and worker receipts. A successful poll or HTTP acknowledgement is not durable delivery. Do not grant the pilot's worker an owner proxy credential. |
| Scheduler and execution | [Durable runtime](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/abi-runtime.js), [cron store](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/file-backed-cron-scheduler.js), [Fleet actions](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/fleet/routes.js) and [action idempotency](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/fleet/act-idempotency.js) provide local scheduled state, interruption markers, and route-specific dedupe. | Enforce a single execution authority across scheduled, manual, and resumed work; worker receipts and one stable action key across controller epochs. Existing local markers do not fence a second host. |

### Durable state and secrets

[Boot](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/boot.js) resolves the data root through
[`OPENAGI_DATA_DIR`](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/data-dir.js) (default `~/.openagi`) and
loads its canonical `.env` before a checkout fallback, with process
environment taking precedence. [Container packaging](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/Dockerfile) uses
`/data`. BuildBot3's live process uses `~/.openagi`; metadata checks confirmed
mode `0600` on `.env`, pairing, and the checked state files. The root contains
Fleet and coding state, cron jobs, agent and memory stores, queue journals,
observations, node identity and registry, model budget, and optional integration
state. It includes SQLite databases and journals, not just JSON snapshots.
[OAuth token caches](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/mcp-oauth.js) can also live under the data root.
The operator still needs to verify Distiller's actual data root, backup
destination, and secret source. A common source default only indicates where
to look. Runner CLI/provider credentials may live separately in the runner's
own tool configuration or OS credential store.

## MVP boundary and data flow

| Data/work | Worker | Hosted daemon | Provider or integration |
|---|---|---|---|
| Source scans and work | Mac/Linux adapters inspect explicitly enrolled fixture workspaces. Repositories, environment, transcripts, artifacts and full output stay on workers. | Receives bounded, redacted status with stable workspace/action IDs, source freshness and capability flags. Owns scan cadence and scheduling decisions. | None by default. |
| Queue, approvals and results | Polls for one typed job at a time; persists action ID, outcome hash and timestamps. Local execution happens under the runner's own OS and tool permissions. | Owns schedule, queue, approval identity and revision, receipts, and audit log. A waiting Mac task stays queued when the Mac sleeps. | The pilot fixture records action intent only. |
| Supervisor model | Runner tool sign-ins stay local; no model token sent by enrollment. | Explicitly select OpenAI or Anthropic project API key from tenant secret storage. Disable automatic cross-provider fallback and set a separate spend ceiling. A deterministic adapter exercises the same interface in pilot. | Selected model sees only approved prompt context and tool schemas/results needed for that call. No live billing or provider calls in pilot. |
| Local models / integrations | A worker can keep its locally configured model and credentials. | An OpenAI-compatible local endpoint is a separate, private opt-in candidate; do not assume reachability or compatibility. No consumer session credential import, live messaging or remote MCP registration in MVP. | Worker tool vendors can see data submitted by their own runtime outside the Supervisor model path. Verify terms and data path separately. |
| Mac capture and native data | Raw frames, OCR, `chat.db`, and native app permissions stay local in MVP. Existing [capture bridge](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/mac/Sources/OpenAGI/Capture/CaptureBridge.swift) can send OCR and window titles in other profiles. | Pilot disables ingestion and rejects those payloads. A synthetic fixture proves the boundary. | None. |

Network: bind the daemon to loopback behind private HTTPS; use an isolated
tailnet with role/port ACLs or an equivalent private mTLS path. Workers connect
outbound only; no worker SSH, desktop listener, public tunnel, or public
webhook is needed. Provision a short-lived, one-use, tenant-bound enrollment
code using the existing [enrollment flow](https://github.com/Spshulem/openAGI/blob/58a4ba9a4d458190cdd05e3317d6146fc9f8b3cf/src/node-enrollment.js) where
compatible. Pin the exact HTTPS origin, reject redirects, and keep the revocable
operational token on the worker. Scope it to heartbeat, capabilities, poll and
receipt. The browser owner signs in separately and workers cannot approve,
register arbitrary tools or update controllers. Rotation, revocation and stale
heartbeats fail closed; local work may continue outside the hosted queue.

### Tenant boundary (MVP single tenant, future-ready)

The pilot has one tenant and one control-plane data directory. Still add a
`tenantId` field to new queue, approval, receipt, audit, and node records and
assert it at every read/write boundary. Never use a shared global cron or action
ledger. A future multi-tenant service needs separate encryption keys, quotas,
rate limits, log partitions, backup/restore selection, and an operator access
audit; those are out of MVP.

### Single-writer fencing

Use a transactional, strongly consistent lease authority shared by both
candidate controllers. For the one-host fixture, a single SQLite database on
the local disk can exercise this contract; separate hosts with copied files
cannot. A later cross-host cutover needs a reachable common authority or a
verified hard fence of the old instance (disable its dispatch path and revoke
its worker/provider write access). A DNS change or `observe` mode alone is not
a fence.

* Acquire/renew by compare-and-swap using the authority's clock. Only a
  successful acquisition advances a monotonic epoch; tick, enqueue and claim
  commit only while the same tenant, controller, and epoch are valid.
* A worker must validate a short-lived claim with the authority at the effect
  boundary. Reject expired epochs, mismatched worker/capability or payload,
  and all commands when the authority is unreachable. Provider adapters that
  can write must sit behind the same decision gate. Legacy controllers that
  do not speak this protocol must be hard-fenced.
* Give each logical effect one stable `(tenantId, actionId)` key across epochs.
  Write the intent and approval revision before dispatch; persist the worker
  receipt and reconcile against a downstream idempotency key or readback. If
  an effect may have landed but no receipt exists, hold for review; never
  automatically retry an ambiguous non-idempotent effect. An old in-flight
  request cannot be recalled by revoking a lease, so drain or reconcile it
  before issuing a successor for that same action.

## Non-production pilot

### Fixture and operating mode

* Use a dedicated sandbox tenant, synthetic task text, fake model/provider
  adapters, and a dry-run integration that records intended calls without
  sending them.
* Pin an immutable image/release and keep production-style autonomy in
  `observe` mode. Approvals can dispatch only to the fixture effect sink. Never import live
  state, credentials, transcripts, or customer records.
* Pair one existing Mac and one existing Linux runner with test credentials and
  least-privilege capabilities. No production worker is re-paired.
* Exercise laptop-closed behavior by stopping the Mac companion or isolating it
  from the tailnet while the daemon remains online. The daemon must continue
  running scheduled scans of reachable sources and processing Linux fixture
  work and approvals from a second client. Mac-only work remains queued.

### Acceptance tests

| ID | Test | Pass condition | Evidence |
|---|---|---|---|
| P1 | Close the pilot laptop for at least 30 min | At least three Linux scans finish at the five-minute cadence; from a second client approve a Linux fixture job and verify its receipt. A Mac-only job waits with offline status. | Scan timestamps, approval/receipt IDs, node freshness. |
| P2 | Reconnect | Reopen the Mac connection; only the outstanding job is delivered, with a bounded retry and no duplicate action. | Worker receipt and action ledger. |
| P3 | Restart durability | Kill/restart the daemon during an idle queue and during a dry-run action. | State and approval survive; action remains `pending`/`in-flight` with recovery marker. |
| P4 | No replay | Kill after fixture effect but before receipt, then restart with a different controller epoch. | Exactly one effect per stable key; ambiguous non-idempotent outcome remains held. |
| P5 | Fencing | Start A and buffer a command; partition A and let B acquire after expiry. Release A and send the buffered command to the worker. | B advances epoch; stale claims cannot produce an effect, even if A still serves HTTP. |
| P6 | Old/new overlap | Run two daemons with separate local state against the same fixture lease authority; pause and resume the old process during an overlapping scan. | At most one writer, one schedule occurrence and one approval effect; either fails closed if the authority is unavailable. |
| P7 | Worker safety | Revoke a node token and alter the pinned origin. | Worker stops polling and reports a clear auth/origin error; no fallback to public HTTP. |
| P8 | Data placement | Attempt to submit a synthetic frame, OCR and raw transcript; then send a redacted runner summary. | Only allowlisted summary fields cross; canary strings are absent from daemon/store/log/provider fixture. |
| P9 | Provider choice | Run once with a fake BYO OpenAI adapter and once with a fake Anthropic adapter. | Synthetic secret values never appear in logs, receipts, or API responses; no failover to a different provider. |
| P10 | Backup/restore | Snapshot the fixture, retain the source untouched, and restore to a fresh directory. | Checksums and SQLite integrity pass, restore meets stated RPO/RTO, no lower epoch can act and completed effects do not replay. |
| P11 | Cost telemetry | Run a 24-hour synthetic load at expected scan/approval rate. | CPU/RAM/storage/egress counters and simulated provider usage are exported per tenant. |
| P12 | Rollback | Stop the pilot, restore the prior image and backup, and reconnect workers. | Read-only state is available; no action dispatch occurs until a fresh lease is acquired. |
| P13 | Scope and tenant isolation | Use a valid worker token to request approval, an admin route, another worker’s receipt, and a mismatched tenant ID. | All four requests are denied; no queue or approval changes. | Auth decisions and before/after counts. |

Exit criteria: all P1–P13 pass twice, including one forced restart and one
network partition. Record the fixture audit rows and timings. Production
authority and operator inventory are separate gates for any future cutover.
These tests are defined here; they have not been run.

## Bill of materials

### MVP pilot

* One pinned Linux VM or equivalent, 2 vCPU / 4 GiB RAM, 40 GiB encrypted data volume,
  private IPv4/IPv6 or Tailscale, and a systemd service.
* One encrypted object-storage bucket (or equivalent) for daily state backups,
  with a 30-day retention test fixture; no customer data.
* One metrics/log sink with redaction and 14-day pilot retention.
* Pinned OpenAGI daemon image and Node 22 runtime, manifest/checksum, a
  private TLS terminator, and an isolated transactional lease store and
  fixture receipt sink.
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
   Model the dedicated host, capacity reserve, backups and support separately.
6. Dedicated GPU workers as a separately metered SKU. Meter reserved or active
   accelerator hours by GPU model and count, plus storage and egress; set
   customer quota and idle shutdown. GPU capacity and model licensing are
   excluded from CPU plan economics.

Place work against explicit OS and tool capabilities, tenant region,
workspace location and available slots. Queued work can move only after its
old owner is fenced; active sessions with local state remain pinned until
checkpoint or manual handoff. Phase 2 also requires placement telemetry,
worker image signing, noisy-neighbor limits and a chosen data region.

## Cost model (2026-12-10, USD/month per tenant)

Reference case: one US-region, always-on DigitalOcean Basic Droplet, 100 GiB
outbound/month, separate state volume, and compressed encrypted backups within
250 GiB aggregate (roughly 8 GiB per retained daily snapshot for 30 days). These public list prices are planning inputs; no resource
was purchased. Confirm region, volume encryption and applicable terms before
selecting a vendor.

| Monthly item | 2 vCPU / 4 GiB | 4 vCPU / 8 GiB | Basis |
|---|---:|---:|---|
| VM | $24 | $48 | [Basic plans](https://www.digitalocean.com/pricing/droplets), listed monthly price; root disk included |
| State volume | $4 | $8 | 40 or 80 GiB × [$0.10/GiB](https://docs.digitalocean.com/products/volumes/details/pricing/) |
| App-consistent backup storage | $5 | $5 | [Spaces Standard](https://docs.digitalocean.com/products/spaces/details/pricing/); daily export with 30-day retention. Do not assume a Droplet backup covers an attached volume. |
| Egress | $0 | $0 | 100 GiB within 4,000/5,000 GiB included; [overage](https://docs.digitalocean.com/platform/billing/bandwidth/) is $0.01/GiB above allowance |
| Metrics/log allowance | $3 | $5 | Planning allowance, not a vendor quote |
| **Infrastructure subtotal** | **$36** | **$66** | |
| Operator time | $25 | $50 | 30/60 min at $50/hour, planning assumptions |
| **Base cost** | **$61** | **$116** | |
| **With 25% reserve** | **$76.25** | **$145** | Base × 1.25 |

BYO API usage and worker costs are separate. Payment costs, tax, commercial
network licensing, and any daytime support or SLA beyond the modeled operator
time are excluded. At two operator hours/month the envelopes rise to $170 and
$207.50. An extra 1,000 GiB above the included VM allowance adds $10 before
reserve; restore traffic and backup overages need separate metering.

| Price hypothesis | Contribution after modeled cost and reserve (2 vCPU / 4 vCPU) | What to test |
|---|---:|---|
| $49 personal | −$27.25 / −$96 | One VM per subscriber fails this model. Revisit only if actual infrastructure and support cost is at most $34.30 for a 30% contribution target and licensing is cleared. |
| $149 team | $72.75 / $4 | Test self-serve, BYO and capped concurrency on the smaller VM. The larger VM needs lower measured cost or higher pricing; 30% contribution requires all-in cost ≤$104.30. |

During the 24-hour fixture soak, scale observed writes, egress and operator
minutes to a month. Compare both sizes at the same workload (start with two
workers, scans every five minutes, one lease per worker). Candidate gates:
zero missed eligible scans, p95 queue claim ≤30 seconds for a ready worker,
p95 RSS below 70% of RAM, and sustained CPU below 70%. Keep the smaller size if
it passes; check separately whether onboarding and support fit the allowance.
Validate willingness to pay before quoting either price; no billing in pilot.

## Backup, recovery, updates, migration, and rollback

**Backup and recovery.** Target pilot RPO 24 hours and RTO 60 minutes.
Pause writes or use a verified application-consistent snapshot: use the
SQLite backup API/checkpoint with writers quiesced as appropriate, then
capture JSON/journals from the same consistency point. Encrypt, checksum, and
record build digest, schema version, and queue watermark. Keep backups in a
separate permission boundary, exclude `.env`, OAuth caches and worker
credentials, and recover secrets via approved secret storage or re-entry.
Restore to a new path with dispatch disabled; validate integrity and counts
before enabling work. The live lease authority and post-backup receipts must
survive separately from a rollback of the app dataset, or workers must be
fenced and outstanding work reconciled before re-enabling dispatch.

**Updates.** Pin signed artifacts and digests, test schema transitions and
worker protocol compatibility with fixtures, take a verified backup, drain
or hold in-flight jobs, and hand off the lease only after fencing the old build.
Disable the existing self-update hook in the pilot profile. Prefer a brief
dispatch pause to overlapping writers.

**Future live migration (separate approval).** Inventory the actual main,
client origins, schedules, worker-local dispatch and provider writers. Export
an approved manifest and state set into the same logical tenant identity,
preserving action IDs and approval history. Validate counts and hashes in
shadow mode. Freeze old dispatch, drain or mark uncertain effects, and hard
fence every legacy writer before issuing fresh worker credentials and moving
client traffic. Acquire a higher epoch only after both operator and worker
checks confirm the fence. Stop on any stale worker, queue/receipt mismatch,
secret exposure, or inability to account for in-flight work.

**Rollback.** Fence the new controller first. Restore the prior pinned build
against compatible data, or restore a quarantined backup and reconcile the
delta against the current receipt ledger. Use a higher epoch and revalidate
worker bindings and credentials; never reactivate an old epoch or allow two
writers during repointing. No live migration or rollback is authorized here.

## Enterprise PHI / BAA prerequisites

The MVP excludes PHI and makes no HIPAA compliance claim. Before an
enterprise offer, inventory each flow even if its payload is labeled
"metadata":

| Boundary | Examples to review | Required disposition |
|---|---|---|
| Worker → daemon | Prompt context, derived status, filenames, OCR, chat text, tool results | Minimize at the worker; disable capture and native messaging unless approved. Route only allowlisted fields. |
| Daemon → model/tool | Prompts, attachments, retrieval snippets, tool inputs/results, telemetry | Opt-in endpoint and region with approved retention and training terms; disable fallbacks and unapproved integrations. |
| Daemon → operational systems | Queue and receipt data, logs, backups, support artifacts | Redact logs before export; segregate tenant keys and support access; test retention/deletion and backup restore. |
| Daemon → clients | Approvals, push, browser UI, exports | Use authenticated fetch; keep content out of external push payloads; log export access. |

An enterprise assessment would also require:

* a customer–operator BAA plus appropriate downstream BAAs for every in-scope
  vendor that handles PHI, including the exact hosting, model/API, backup, log
  and support products in use;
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

1. **Authority inventory (before live migration):** confirmed pairing; get
   Distiller operator evidence on state root, enabled jobs, agents, active
   integrations and write credentials. Inventory remaining client origins.
2. **Tenant/action schemas (P0):** add tenant id, action idempotency key,
   receipt states, data class, and redaction policy.
3. **Lease/fencing (P0):** durable epoch lease, renewal, fencing errors,
   worker-side stale-command rejection, and overlap tests.
4. **Durable queue adapter (P0):** transactional enqueue/claim/ack/retry with
   restart markers and no-replay reconciliation.
5. **Worker protocol (P0):** outbound poll/heartbeat/result, origin pinning,
   token rotation/revocation, capability declaration, and backpressure.
6. **Sandbox fixtures (P0):** fake model/integration/provider, synthetic Mac
   capture, closed-laptop harness, and P1–P13 acceptance suite.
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

1. Who can provide Distiller’s redacted local agent/scheduler/integration and
   data-root inventory for a future migration?
2. Which exact clients are allowed to dispatch actions today, and is any second
   controller running outside the two inspected hosts?
3. What backup destination, retention, residency, and operator access are
   acceptable for the pilot?
4. Which BYO providers/models are permitted, and who pays for their usage?
5. What concurrency, RTO/RPO, and support assumptions should replace the cost
   hypotheses before a pricing experiment?
