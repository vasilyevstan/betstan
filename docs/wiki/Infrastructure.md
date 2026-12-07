# Infrastructure

## Current production model

BetStan's primary production runtime is an OCI-hosted, cost-constrained
single-node k3s cluster. Public application images are stored in GitHub
Container Registry and deployed by immutable digest.

Azure is no longer used. Azure-only provisioning, stage, diagnostic and
retirement tooling is archived, unexecuted, under `archive/azure/`. The legacy
AKS / Docker Hub lane (`production-deploy`, `production-rollback`, Docker Hub
images, `infra/k8s-prod/`, `infra/k8s-stage/`) is retired and removed, and the
Azure migration workflows are disabled. Generic
delivery-safety helpers that still live under `infra/azure/agents/` remain
active for the OCI flow.

## Deployment topology

```mermaid
flowchart TB
    Internet["Browsers"]
    DNS["Public DNS"]
    LB["OCI load balancer<br/>TLS edge"]
    Ingress["ingress-nginx"]
    GHCR["Public GHCR<br/>immutable image digests"]

    Internet --> DNS --> LB --> Ingress
    GHCR -. anonymous digest pull .-> Cluster

    subgraph Cluster["OCI k3s cluster"]
        Ingress --> Client["client"]
        Ingress --> Auth["auth"]
        Ingress --> Event["event"]
        Ingress --> Slip["slip"]
        Ingress --> Bet["bet"]
        Ingress --> Backoffice["backoffice"]
        Ingress --> Telemetry["telemetry"]

        Gamemaster["gamemaster"]
        Moderation["moderation"]
        Resulting["resulting"]

        Broker[("RabbitMQ")]
        Database[("MongoDB<br/>persistent volume")]

        Auth --> Broker
        Event <--> Broker
        Slip <--> Broker
        Bet <--> Broker
        Backoffice <--> Broker
        Gamemaster <--> Broker
        Moderation <--> Broker
        Resulting <--> Broker
        Broker --> Telemetry

        Auth --> Database
        Event --> Database
        Slip --> Database
        Bet --> Database
        Backoffice --> Database
        Gamemaster --> Database
        Moderation --> Database
        Resulting --> Database
        Telemetry --> Database
    end
```

## Runtime components

| Layer | Role |
|---|---|
| DNS and certificates | Canonical hostname, permanent redirect from `www`, TLS trust, and a separate diagnostic host |
| Load balancer | Public HTTP/HTTPS entry point |
| Ingress | Routes the SPA and `/api/*` paths; disables buffering for SSE |
| k3s | Runs the ten application workloads plus MongoDB and RabbitMQ |
| MongoDB | Persistent state for nine service-owned logical databases |
| RabbitMQ | Internal fanout broker with a generation-bound inventory: 33 queues for the Risk Centre generation and 36 for tennis-capable releases (see [[Release Orchestration]]) |
| GHCR | Public application image registry; runtime pulls without a long-lived registry secret |
| GitHub Actions | Builds, validates, deploys, activates, rolls back, and records provenance |

MongoDB and RabbitMQ are internal cluster services. Only the load balancer
exposes public ports.

## Persistence and recovery

MongoDB is the durable system of record and uses persistent block storage.
Each backend service owns its logical database and migrations.

The OCI MongoDB overlay uses a single-member replica set for transactional
Risk Centre writes. It preserves the existing service addresses, logical
databases and persistent volume; it is not a high-availability deployment.
The configured oplog size is 256 MB (MongoDB may temporarily exceed this to
preserve required history). Standalone local-development manifests remain
unchanged; transaction-dependent risk writers require a replica set and an
explicit deployment capability switch.

The existing protected deployment sequence freezes application writers
before converting a standalone instance, even when its binary and
feature-compatibility version already match. It initializes only the
reviewed single-member topology and waits for a writable primary before
continuing. An unexpected set identity, membership or command failure stops
the conversion; it never forces a reconfiguration. Ping probes deliberately
permit the uninitialized process to start, while deployment finalization and
Risk Centre readiness enforce transaction availability.

Conversion must use the existing exact-source, maintenance, backup and
shared-Mongo ownership controls; these repository changes do not authorize a
live migration. Preserve backup/recovery evidence before conversion. An
application rollback normally retains the replica set. Removing replication
is a separate protected storage operation, allowed only after
transaction-dependent writers are stopped and durable pending decisions,
accounting and outboxes have a compatible recovery path. Do not remove the
volume, reset replication history, downgrade the binary or discard risk
records to make an older application start.

RabbitMQ is treated as transport rather than the sole source of truth.
Critical operations persist enough state to retry publication after broker or
process failure. After broker replacement, application consumers recreate
their topology and health validation confirms that queues and consumers have
returned.

Rollback uses a known prior application generation and a baseline captured
before deployment. Data restore is a separate decision and is not coupled to
every application rollback.

The baseline binds the live image digests to the newest trusted deploy whose
source commit also has its own trusted OCI build. A released deploy that reused
an older build's digests at a commit without that build is skipped in favour of
the newest older trusted deploy with identical live digests; capture fails if
none exists.

### Retained Azure shared-Mongo safety

The retained Azure consolidation path is separate from primary OCI
operations. Its journal and volume reads distinguish validated presence,
explicit Kubernetes `NotFound` for the exact requested resource, and an
unknown result. API errors, empty output, and malformed responses are never
evidence of absence. An uncertain journal read stops migration before data
changes.

Cleanup records completion only after positive absence proof for all seven
persistent volumes in its existing map. Individual reads and per-volume
reclamation waits are bounded; present volumes and transient errors share
the same wait budget, with no extra final probe. Invalid evidence or
exhausted waits fail closed. Partial cleanup preserves its recorded map and
journal state for recovery. The journal format, fixed mapping, locks, and
rollback requirements remain unchanged.

### Bounded k3s root-disk recovery

The infrastructure workflow separates read-only root-filesystem diagnosis from
reclaim. A reclaim must bind the current source, first workflow attempt, exact
infrastructure and image-build evidence, and the preceding diagnosis while
remaining serialized with other protected operations. It selects exactly one
category: the package cache, the fixed persistent `system-journal`, or an exact
set of repository-owned, unused container images identified by that diagnosis.
Categories cannot be combined or used as fallback, and arbitrary image sets
are ineligible.

For diagnosis only, the existing workflow, phase, and inputs also support an
exact historical baseline `H` under control code from the exact current
`master` SHA `S`. `approved_sha` identifies `H`; the workflow checks out `S`
and proves `H` is an ancestor of or equal to `S` through the existing
ancestor-or-current policy. The original successful first-attempt GHCR build
and finalized infrastructure runs remain bound to `H`, with infrastructure
evidence linked to that build and unexpired artifacts required. Control
identity and prerequisite bindings are revalidated before access and
observation.

Fresh checks before and after collection bind the live instance, the complete
healthy application image generation, and the volume attachment's relationship
to the mounted device to that baseline. Missing, ambiguous, or drifting
identity prevents a complete observation; it never triggers repair.
Only canonical temporary Bastion access and its exact owned cleanup accompany
these reads. No capacity, provisioning, infrastructure finalization, Helm,
application, data, or retention changes are performed.

When `H` differs from `S`, diagnosis v2 records `sourceSha: H`, `controlSha: S`,
the original build/infrastructure identities, and checksummed baseline
validation with sanitized fingerprints. Its terminal status is `OBSERVED`,
not `DIAGNOSED`: it is never reclaim authority. Every reclaim entrypoint
rejects `OBSERVED`, even with equal source and control SHAs. When `H` equals
`S`, existing diagnosis/reclaim behavior and v1/v2 compatibility remain
unchanged.

The diagnosis v2 extension adds fixed, read-only MongoDB metadata collection
to governed `diagnose-disk`. It discovers actual databases and collections,
including unknown namespaces, rather than assuming the source inventory is
complete. Reports group application, system, and unattributed storage; database
and collection names outside the exact public allowlist are aliased. Each
collection reports a metadata-derived count, logical data bytes, allocated
data bytes, allocated index bytes, observation timestamps, and MongoDB version.
No records are read or returned, and no caller-supplied query inputs or generic
query interface are accepted.

Collection is bounded to 32 databases and 256 entries, with two-second
command/connection limits (server-side limits where supported), a 30-second
overall metadata-collection budget, a 35-second transport limit, and a 256 KiB
output cap. Storage status is explicit:
`COMPLETE` only when discovery and all required metadata measurements succeed
within those bounds; `PARTIAL` when evidence is incomplete; `UNAVAILABLE` when
no usable Mongo measurement can be established. Unknown metrics are `null`,
never zero. Any Mongo collection or transport failure preserves otherwise
valid disk evidence but cannot establish complete storage measurement.

Views are non-storage namespaces, not empty stored collections. For time
series, a bucket count is explicitly distinguished from a measurement count;
physical bucket storage is counted once, not again under its logical
time-series namespace. Logical bytes must not be added to allocated data/index
bytes. MongoDB figures are neither filesystem usage nor reclaimable bytes and
must not be added to filesystem totals. They support size assessment and
cleanup recommendations, not cleanup authorization.

Existing `k3s-node-disk-diagnosis.v1` evidence remains readable; new
`k3s-node-disk-diagnosis.v2` evidence carries Mongo storage separately from
the runtime snapshot and reclaim authority.
Version 2's scoped identity projection preserves fingerprint comparison
without exposing raw runtime identities. Rollout and rollback must preserve
readers for retained evidence rather than relabeling v2 as v1. This extension
uses the existing governed diagnostics path, adds no workflow or dependency,
and requires no application deployment. It performs no data cleanup, TTL or
index change, or compaction, and its presence is not evidence that a production
measurement has run.

The fixed root-filesystem limit remains 70 percent. Registry verification of
the ten immutable candidates is necessary, but proves registry availability
rather than residency in the node's CRI. Current-source k3s finalization now
orders candidate verification, infrastructure finalization, an
authority-bound preload, and then aggregate diagnosis and checkpoint creation.
The preload sends the service-sorted immutable public references sequentially
through the existing k3s CRI path. It uses no registry credentials, alternate
client, fallback, image deletion, pruning, or APT cleanup.

The one exception is fenced production. A failed release can leave production
fenced, and the governed diagnosis and CRI reclaim then cannot run because they
need healthy public reads. Never-deployed candidate images from earlier
attempts would then fill the root filesystem with no way to free it.

Finalize upgrades ingress-nginx from chart values that contain the unfenced
`server-snippet`, and Helm's three-way merge overwrites the fenced snippet. A
held production (every writer Deployment stable at zero, as
`live-data-maintenance-stan.sh verify-quiesced` checks) therefore gets its write
fence restored with `fence-writes` right after the upgrade, so it stays
fenced and held. That is the state `oci-release` recovers from. A healthy or
fresh cluster fails `verify-quiesced` and is left unchanged.

So, only
when `fence-status` reports `fence=true`, finalize runs `prune-held` before the
preload, under the preload's authority (current source and infrastructure run
only, same finalized instance). `prune-held` removes CRI images that are:

- owned only by `ghcr.io/vasilyevstan/betstan-images` (every tag and digest);
- not pinned; and
- not referenced by any container (any state), pod spec or status, workload
  template, or the ten candidates. Digest-only matches count as references.

Zero-replica ReplicaSets owned by a Deployment are rollout history and do not
protect images. Each Deployment template still protects the deployed rollback
generation. System and foreign images are never touched. It logs every removed
image and the root bytes before and after (`k3s_held_prune=COMPLETE`). A failed
removal is reported as `KEPT` and not retried. The unchanged 70-percent preload
and the held checkpoint's residency proof remain the gates. A failed prune
makes the checkpoint `INELIGIBLE reason=held_prune`.

Every attempted pull has a fresh raw-root byte measurement immediately before
and after it. Each measurement must satisfy the unchanged exact integer limit
`usedBytes * 100 <= capacityBytes * 70`; equality passes, while one byte over
the limit stops further pulls. During standalone finalization, invalid
candidate evidence, an unavailable or over-limit measurement, or a failed pull
is a candidacy failure: preloading stops and candidate and checkpoint evidence
are removed, while otherwise-valid infrastructure provenance remains available
to the governed diagnosis and reclaim path. Authority, access, host-identity,
infrastructure-finalization, transport, and cleanup failures remain fatal.

Public runtime snapshots use strict `k3s-node-disk-runtime.v3` with seven fixed
consumers, including `system-journal:/var/log/journal` and explicit real-directory
and root-filesystem evidence. Runtime v1/v2 readers retain their six-consumer
schemas; held runtime v1 remains unchanged. Diagnosis v2, reclaim plan v1,
reclaim v1, and checkpoint v1 keep their existing versions.
Control readers predating this extension reject runtime v3 snapshots and
`system-journal` checkpoints.

The distinct protected operation `oci-k3s-disk-reclaim-journal` selects only
`system-journal` with `reclaim_image_ids=[]`. Both the bound diagnosis and fresh
snapshot must prove the fixed persistent journal directory is on the root
filesystem and exceeds the fixed retained target of 512 MiB (536870912 bytes).
Broad `system-logs` evidence, missing journal evidence, or a volatile journal
cannot authorize it. Planning rejects an attempt when gross journal bytes
cannot cover the larger fresh raw-root or kubelet excess. This is only a
conservative impossibility check: it persists no derived projection and does
not promise exact recoverable space.

The protected operation rotates the system journal once and limits archived-log
cleanup to that fixed persistent directory. Deletion of archived persistent
journals is irreversible; source or application rollback cannot restore deleted
archives. There is no caller-selected path or size, environment override,
volatile-journal vacuum, retry, generic deletion, APT cleanup, or CRI fallback.
Rotation or cleanup failure skips preload but still attempts post-runtime and
capacity capture, retaining evidence without a checkpoint.
Successful journal finalization requires measured journal bytes to decrease
from both bound and fresh observations, stable identity/workload/queue/public
state, and authoritative post-operation raw-root and kubelet admission.
The retained target guarantees neither an exact total directory size nor an
exact amount of recovered space.

When native APT cleanup or fixed journal mutation succeeds within a governed
first-attempt reclaim, the reclaim immediately runs exactly one diagnosis-bound
candidate preload before post-state capture and finalization. The ten exact diagnosis `imageRef` values
are service-sorted and sent through the same native, sequential, anonymous
`k3s crictl pull` path. Its fresh raw-root measurements and exact 70-percent
pre/post admission remain unchanged. It adds no retry, image deletion, pruning,
credentials, or alternate client, and does not relax authority or thresholds.

Non-CRI finalization permits only newly added native CRI image IDs uniquely
proven by exact diagnosis candidate `imageRef` residency. Any removal or foreign
addition fails, and an added ID receives no exception when candidate residency
is ambiguous. Manifest and platform digests remain provenance attributes; they
are not native CRI image IDs.

Preload status `20` remains a candidacy failure. Post-state and reclaim
evidence are still preserved: when the selected cleanup and its postconditions are
valid, reclaim can remain `RECLAIMED` and successful, but the release
checkpoint is withheld with `reason=candidate_preload`. A non-`20` preload
failure remains fatal after evidence capture and finalization where possible.
Standalone finalization preload and CRI reclaim are unchanged, and CRI reclaim
cannot create a release checkpoint.

After a partial preload, image inventory may have changed even when runtime
deployments did not. Reclaim needs a fresh bound diagnosis, not the pre-pull
snapshot; spent one-use bindings require a new current-master control generation.
An unbound diagnosis's CRI candidate count is not conclusive: only bound GHCR
protected generations and the digest map establish exact owned-unused image IDs.

Preload completion is not release authority. Root and persistent-data mount
identities, workload and queue health, public reads, and protected running,
candidate, and rollback image references remain fail-closed. Eligible
infrastructure runs seal that aggregate result as one compact,
canonical-checksummed `k3s-release-disk-checkpoint.v1` artifact named
`oci-release-disk-checkpoint-<source-sha>-<producer-run-id>-1`. Checkpoint
creation and later public or held revalidation require both the kubelet
node-filesystem measurement and an independent raw-root measurement to satisfy
the same exact integer limit. Rounded display percentages never grant
headroom. The separate governed diagnosis path remains available when either
measurement is over the limit, but over-limit evidence cannot create or
revalidate an eligible checkpoint.

A k3s checkpoint is release-eligible only for the current source and first
attempt with either `READY_NO_RECLAIM`, or `READY_RECLAIMED` after APT or
`system-journal` reclaim. It still requires exact immutable CRI evidence for
all ten candidate services and complete rollback residency. Checkpoint creation
still requires the aggregate public-state contract; later revalidation applies its selected
public or held profile. The existing lineage, identity, checksum, and kubelet
checks remain mandatory. `OBSERVED`, over-limit, incomplete, unhealthy, rerun,
identity-mismatched, or CRI-reclaimed results produce no eligible checkpoint,
and neither non-CRI category falls through to another category.

The k3s artifact has a strict runtime-specific shape: common source/control/run
identity with `terminalStatus=RELEASE_ELIGIBLE`, plus top-level
`thresholdPercent=70`, kubelet node-filesystem bytes, complete stable
node/root/Mongo mount identity, sealed k3s and container-runtime versions,
candidate and rollback residency with immutable image IDs and repository
digests, `publicStateStatus=PASS` (or `HELD` for a finalize run on fenced
production; see [Release Orchestration](Release-Orchestration.md#release)), and flat
`diagnosisChecksumSha256`/`reclaimChecksumSha256` lineage. No-reclaim lineage
is literally `0`/`none`/`none`. Missing or extra fields and any
identity, version, checksum, mount, or residency substitution fail closed.

OKE finalization emits the same schema with runtime mode `oke` and disposition
`NOT_APPLICABLE` while retaining
`terminalStatus=RELEASE_ELIGIBLE`, but no fabricated filesystem, diagnosis,
reclaim, candidate, or rollback fields. Consumers validate the artifact with
repository-fixed arguments and the authoritative protected-environment runtime
mode. A later public or held revalidation must reproduce the bound identity,
filesystem capacity, mount, candidate, and rollback state before release
mutation; the checkpoint is not a durable waiver for changed runtime state.
Each checkpoint revalidation step explicitly binds the existing OCI CLI
identity, signing-key secret, and region for its cloud volume-attachment read.
Credentials from earlier identity or access steps do not carry into later
steps; these bindings stay step-scoped, not job-wide.
Historical data-workflow comparison recognizes only this complete, exact
credential addition; existing preflight-body pins and historical identities
remain unchanged.
Kernel block-device names such as `/dev/sdX` are not persistent across node
reboots, so revalidation does not compare the sealed root/Mongo mount-source
hashes. It still requires the same node, filesystem types and capacities,
distinct root and Mongo filesystems, and k3s/container runtime versions, and
a rejection names only the differing identity keys.

Held revalidation deliberately excludes mutable application evidence. It uses
only fresh kubelet and raw-root byte readings, root/Mongo mount and node/runtime
identity, and immutable candidate/rollback residency; it does not call HTTP,
RabbitMQ/rabbitmqctl, queues, pods, Deployments, or workload-health checks.
Public mode retains its strict public and application-state checks.

The validated GHCR generation table is checksum-bound to its summary and
provides immutable source attribution for every exact canonical digest,
including digest-only local cache records when containerd lacks local source
tags. All source aliases contribute protection, so any protected alias
preserves the image, including rollback images after Kubernetes history
garbage collection. Persistent application data, mounted data storage,
unknown, unmapped, cross-service-ambiguous, mixed, foreign, mutable, or pinned
images, and images with live or retained references are not reclaim targets.
Diagnosis remains a conservative inventory; it does not authorize reclamation
or prove future deployment headroom. Explicit exact image IDs require the
reclaim planner's bound evidence and fresh runtime checks, and the presence of
this capability does not prove that it has run or freed space.

Disk health checks support historical pre-Telemetry rollback baselines: only
when a complete, validated workload inventory proves the application Telemetry
Deployment absent may its retained `telemetry:events:v1` queue remain empty
or retain ready backlog without a consumer, provided it has zero consumers and
no unacknowledged or in-flight deliveries. Any other consumerless queue, or a
deployed Telemetry workload missing its queue or consumer, remains unhealthy;
at least one actively consumed queue must remain. Queue parsing still rejects
malformed or duplicate headers and empty output.

## Images and provenance

- Application images are built from the exact `master` SHA.
- Each service image has a source-bound tag for traceability.
- Deployment uses immutable `sha256` digests rather than mutable tags.
- The build and deployment chain verifies the originating workflow, branch,
  source SHA, attempt, and artifact provenance.
- Runtime validation compares expected digests with the image IDs actually
  running in the cluster.
- Registry retention protects the current, candidate, and rollback
  generations before pruning.

## Networking

- The canonical hostname serves the application over HTTPS.
- `www` redirects to the canonical host while preserving the request path;
  ACME HTTP-01 challenge paths stay on `www` so its certificate can renew.
- A diagnostic hostname is used for infrastructure validation, not product
  identity.
- Ingress routes Auth, Event, Slip, Bet, Backoffice, and the public
  `/api/telemetry` summary separately from the client on canonical and
  diagnostic hosts.
- SSE buffering is disabled so live-event updates reach browsers promptly.
- Database, broker, and cluster-control endpoints are not exposed as public
  application routes.

## Health and observability

Deployment health is broader than "pods are running." The release checks:

- workload readiness and restart changes;
- exact live image digests;
- canonical, redirect, and diagnostic host behavior;
- the exact application Service set, ignoring only transient cert-manager
  HTTP-01 solver Services;
- TLS and ingress routing;
- expected JSON response shapes;
- SSE connectivity;
- MongoDB topology and persistent volume state;
- RabbitMQ topology, consumers, and backlog;
- data-operation locks and maintenance fences;
- browser acceptance and service logs.

The HTTP services expose Kubernetes readiness/liveness checks. Event also has
a bounded five-minute TCP startup budget; after startup, readiness checks run
every five seconds and sustained refusal is restarted in approximately one
minute rather than waiting through a long initial liveness delay. Headless workers are
validated through process health, broker connectivity, queue consumption,
workflow evidence, and end-to-end outcomes.

Runtime diagnostics report each container independently, including restart
count, current and previous state, termination reason, exit code, and
start/finish timestamps. Previous-container logs are requested only when a
restart proves that they may exist, are bounded and redacted, and report
unavailability explicitly. A recovered endpoint or Ready pod does not by
itself explain a prior outage.

## Environment structure

The repository contains:

- local and development manifests for iterative work;
- production-oriented Kubernetes manifests and overlays;
- OCI provisioning, validation, deployment, migration, activation, rollback,
  and recovery scripts;
- archived Azure-only automation under `archive/azure/`, which nothing runs.

Runtime selection is explicit and fail-closed. Automation does not silently
switch cloud provider, cluster type, region, paid capacity, or data source.

## Infrastructure constraints

- Production is intentionally cost constrained.
- The runtime does not add paid capacity or an alternate registry as an
  automatic fallback.
- Application rollouts follow the checked-in sequential order, verify each
  workload before continuing, and update the event-producing Gamemaster last.
- Destructive data or infrastructure work requires a dedicated workflow,
  bounded confirmation, a known rollback/recovery state, and post-operation
  validation.

## Related pages

- [[Architecture]]
- [[Security]]
- [[Quality Gates]]
- [[Release Orchestration]]
