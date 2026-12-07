# Delivery-safety helpers (`*-stan`)

BetStan no longer uses Azure. Azure-only provisioning, stage, diagnostic and
retirement tooling is archived in [`archive/azure/`](../../../archive/azure/README.md).
The helpers below are generic PR, CLI-authority, lock and guard tooling; they
keep this historical path and are optional diagnostics, not merge gates. The
Azure deploy, rollback and migration workflows they still mention are disabled.

- `deploy-stan.sh` — applies Kubernetes manifests only after the shared-Mongo topology guard passes.
- `reconcile-nodepool-profile-stan.sh` — unused legacy AKS node-pool helper. It stays here only because the protected quality workflow still syntax-checks this path; archive it with the next quality-workflow change.
- `branch-policy-guard-stan.sh` — enforces feature/hotfix-to-dev and only-dev-to-master PR pairs.
- `test-branch-policy-guard-stan.sh` — tests accepted and rejected branch pairs.
- `test-workflow-run-provenance-stan.sh` — rejects wrong-SHA artifacts and untrusted build/deploy workflow runs.
- `production-workflow-inventory-stan.sh` — derives and validates the exact governed Azure-plus-OCI production workflow set matched by a promotion diff.
- `copilot-cli-protected-operation-policy-stan.sh` — one policy for every protected workflow, operation, input set, title, environment, SHA role, and automatic lineage.
- `copilot_cli_authority_stan.py` — canonical transport-input hashing plus private dispatch intents, one-run authority state, approval receipts, reconciliation, and inert retirement.
- `copilot-cli-dispatch-stan.sh` — validates an operation request, persists a pre-dispatch intent and durable output capture, dispatches exactly once, binds the returned run ID, and issues its private authority record.
- `copilot-cli-run-approval-stan.sh` — fail-closed protected-environment approval for exact CLI-owned or promotion-derived runs.
- `production-run-exclusivity-stan.sh` — blocks actionable concurrent production runs while identifying inert disabled queue records.
- `rollback-readiness-stan.sh` — emits explicit rollback go/no-go based on current health, queue pressure, and rollout history.
- `node-logs-stan.sh` — node-level health/events + pod error-log extraction.
- `service-ops-stan.sh` — service/deployment/endpoints readiness + restart/error diagnostics.
- `smoke-liveness-stan.sh` — ingress + homepage + auth API + endpoint liveness checks.
- `deploy-validation-loop-stan.sh` — retries smoke+functional validation and captures diagnostics artifacts on failure.
- `validation-loop-stan.sh` — repeats health + HTTPS + E2E checks until pass/fail limit.
- `ingress-routing-guard-stan.sh` — static guard that fails when prod ingress host/path routing is unsafe.
- `shared-mongo-topology-guard-stan.sh` — blocks normal deployment unless the validated one-Mongo topology and eight shared URIs are live.
- `shared-mongo-operation-lock-stan.sh` — serializes migration, rollback, cleanup, and deployment through a resource-versioned ConfigMap lock with a bounded lease/expiry handoff; its incident-only `replace-expired-active` mode performs one complete-preimage active-to-active replacement and never falls back to generic acquisition.
- `consolidate-production-mongo-stan.sh` — exact-SHA preflight, migrate, cleanup, and rollback operator for the seven-database move into auth Mongo.
- `test-shared-mongo-consolidation-stan.sh` — validates manifests/mappings and runs a synthetic eight-database dump/restore parity test.

Scripts assume the CLIs and authentication required by their operations are already available. The node-pool profile reconciler requires only `az` and does not change the user's Kubernetes context.

## Merge and release

The local safety helpers below are optional diagnostics, not merge or release
gates. Merge with `gh pr merge <n> --merge --match-head-commit <sha>` once the
branch's required checks are green on the exact head, and release with
`oci-release.yml` as described in
[Release Orchestration](../../../docs/wiki/Release-Orchestration.md).

Validate an intended PR pair with the branch guard:

```bash
BASE_REF=dev HEAD_REF=feature/example ./infra/azure/agents/branch-policy-guard-stan.sh
BASE_REF=master HEAD_REF=dev ./infra/azure/agents/branch-policy-guard-stan.sh
```

Add the session's public-safe informational labels without replacing any
existing label:

```bash
PR_SESSION_TAG=live-betting-2026-09-04 \
PR_FEATURE_TAG=live-betting \
  ./infra/azure/agents/pr-context-labels-stan.sh 41
```

The helper ensures `session:<slug>` and `feature:<slug>` labels exist, adds
them to the PR, and verifies them. GitHub mutation failures produce a warning
and a zero exit by default so FYI metadata cannot interrupt PR creation or
protected release work; use `PR_CONTEXT_LABELS_STRICT=true` only for a
dedicated final traceability check. Never put a private session UUID, local
path, credential, user identity, runtime reference, or production identifier
in either slug. The helper never adds or removes `copilot-cli-managed`.

## Legacy Azure notes

### RabbitMQ replacement recovery

RabbitMQ is an ephemeral Deployment. After its broker pod is replaced, restart every backend deployment sequentially so each service redeclares its queues and consumers:

```bash
for deployment in auth bet backoffice event gamemaster moderation resulting slip; do
  kubectl rollout restart "deployment/gaming-${deployment}-depl"
  kubectl rollout status "deployment/gaming-${deployment}-depl" --timeout=5m
done
```

Verify all 17 queues have consumers before considering recovery complete.

## Rollback readiness gate

Use this before taking rollback action in production:

```bash
TARGET_SHA=<candidate-sha> ./infra/azure/agents/rollback-readiness-stan.sh
```

During an interrupted shared-Mongo migration, bind readiness to the exact
journal and private backup directory:

```bash
TARGET_SHA=<full-migration-sha> \
MIGRATION_ID=<approved-id> \
MIGRATION_BACKUP_DIR=<private-absolute-path> \
./infra/azure/agents/rollback-readiness-stan.sh
```

Transition readiness also requires the database operation lock to be released.
Then run the consolidation operator's `rollback` operation.

The script outputs:
- `rollback_readiness=GO` when safety preconditions are met;
- `rollback_readiness=NO_GO` with concrete reasons when rollback would be risky.

## CI/CD and data-safety posture

- `production-build` runs on `master` and tags each image with the exact approved SHA.
- `production-build` pull requests into `dev` or `master` run the full quality gates.
- `branch-policy` permits normal branches into `dev` and only `dev` into `master`.
- Promotion statuses are base-scoped and published on both the current head and unique merge snapshot; validation requires both copies to point to the same trusted runs.
- `oci-production-build` publishes images after a successful `master` `production-build`; `oci-release` deploys one exact SHA ([Release Orchestration](../../../docs/wiki/Release-Orchestration.md)).
- Emergency manual dispatch is limited to the central workflows, requires a full master SHA, and pauses at the reviewer-protected `production-emergency` environment.
- OCI is primary production at `https://betstan.xyz`. `www.betstan.xyz`
  redirects to the apex and the `nip.io` endpoint is diagnostic only. Azure
  deployment remains a separately approved recreation path and must never
  redirect production away from OCI implicitly.
- The Azure-to-OCI workflow is an exact logical replacement with a persisted
  phase/heartbeat contract and stop-only recovery. Azure remains the source
  until OCI passes; post-migration retirement is separately gated.
- Retired central and per-service workflow identities remain disabled so historical runs cannot be rerun.
- Deploy workflow requires the validated shared-Mongo marker, one ready auth Mongo StatefulSet/PVC, no legacy Mongo StatefulSets/PVCs, and all eight exact shared URIs.
- Deploy workflow now runs `deploy-validation-loop-stan.sh` as required post-rollout gate and uploads diagnostics artifacts on failure.
- `production-build` includes `ingress-routing-guard-stan.sh` so PRs fail if prod ingress misses required host/api routes.

## Deploy validation loop settings

`deploy-validation-loop-stan.sh` supports:
- `DOMAIN` (default `betstan.xyz`)
- `CERT_NAME` (default `betstan-tls`)
- `E2E_BASE_URL` (default `https://<DOMAIN>`)
- `MAX_ATTEMPTS`, `SLEEP_SECONDS`
- `VALIDATION_MAX_LOOPS`, `VALIDATION_SLEEP_SECONDS`
- `OUTPUT_DIR` (defaults to `artifacts/deploy-validation`)

Operator guidance:
- `MAX_ATTEMPTS` controls outer retries of layered gates (`smoke-liveness` then `validation-loop`).
- `VALIDATION_MAX_LOOPS` controls inner `validation-loop-stan.sh` iterations per attempt.
- On failure, script exits non-zero and prints:
  - `deploy_validation_status=FAILED`
  - `diagnostics_dir=<OUTPUT_DIR>`
- Diagnostics are written to `<OUTPUT_DIR>/attempt-<N>/` with:
  - `context.txt` (reason + effective inputs)
  - `kubectl-nodes.txt`, `kubectl-events.txt`, `kubectl-default-workloads.txt`
  - `service-ops.txt`, `node-logs.txt`
- In GitHub Actions (`production-deploy`), these files are uploaded by `Upload deploy diagnostics` when the job fails.

## Shared Mongo migration flow

Repository merge does not migrate production. The final manifests intentionally
cannot be applied by the normal deployment workflow until the migration marker
is validated.

The rollback-only manifests are under `infra/k8s/legacy-mongo/` and are never
part of normal `kubectl apply -f infra/k8s`.

The operator requires a clean exact-SHA checkout and a private backup directory
outside the repository. Set `NAMESPACE` explicitly when it is not `default`.

| Operation | Required starting evidence | Exact confirmations | Successful result |
|---|---|---|---|
| `plan` | Repository mapping only | None | Sanitized eight-database/seven-resource map |
| `preflight` | Full approved SHA, clean checkout, live legacy topology, private backup directory | None | Read-only compatibility and capacity pass |
| `migrate` | No conflicting journal, or same safely resumable early transition | `CONFIRM_MAINTENANCE=writers-paused`, `CONFIRM_RECOVERY_COPIES=verified-eight-recovery-copies` | `transition/awaiting-cleanup` |
| `cleanup` | Exact `transition/awaiting-cleanup`, verified backups and applications | `CONFIRM_APPLICATION_VALIDATED=shared-mongo-application-validation-passed`, `CONFIRM_DELETE_LEGACY_MONGO=delete-seven-legacy-mongo-volumes` | `shared/complete` and final topology guard pass |
| `rollback` | Supported exact transition phase or `shared/complete`, plus rollback readiness | `CONFIRM_ROLLBACK=restore-seven-legacy-databases` | `legacy/rollback-complete` |
| `unlock` | Proven stale lock with matching migration ID and SHA | `CONFIRM_UNLOCK=remove-stale-migration-lock` | Matching lock released; topology unchanged |

Run preflight first:

```bash
APPROVED_SHA=<full-master-sha> \
MIGRATION_ID=<approved-id> \
BACKUP_DIR=<private-absolute-path> \
./infra/azure/agents/consolidate-production-mongo-stan.sh preflight

APPROVED_SHA=<full-master-sha> \
MIGRATION_ID=<approved-id> \
BACKUP_DIR=<private-absolute-path> \
CONFIRM_MAINTENANCE=writers-paused \
CONFIRM_RECOVERY_COPIES=verified-eight-recovery-copies \
./infra/azure/agents/consolidate-production-mongo-stan.sh migrate

APPROVED_SHA=<full-master-sha> \
MIGRATION_ID=<approved-id> \
BACKUP_DIR=<private-absolute-path> \
CONFIRM_APPLICATION_VALIDATED=shared-mongo-application-validation-passed \
CONFIRM_DELETE_LEGACY_MONGO=delete-seven-legacy-mongo-volumes \
./infra/azure/agents/consolidate-production-mongo-stan.sh cleanup
```

For migration rollback, first run the transition-aware readiness gate, then the
operator:

```bash
TARGET_SHA=<full-master-sha> \
MIGRATION_ID=<approved-id> \
MIGRATION_BACKUP_DIR=<private-absolute-path> \
./infra/azure/agents/rollback-readiness-stan.sh

APPROVED_SHA=<full-master-sha> \
MIGRATION_ID=<approved-id> \
BACKUP_DIR=<private-absolute-path> \
CONFIRM_ROLLBACK=restore-seven-legacy-databases \
./infra/azure/agents/consolidate-production-mongo-stan.sh rollback
```

### Journal phases and interrupted operations

| Phase | Rollback source of truth |
|---|---|
| `backing-up`, `preparing-target`, `restoring`, `switching` | Legacy data; do not reverse-copy partial shared data |
| `validating-applications`, `awaiting-cleanup` | Shared data may contain new writes; reverse-copy before switching |
| `rollback-copying` | Resume verified reverse copy with applications stopped |
| `rollback-data-restored` | Legacy restore is complete; do not reverse-copy again |
| `shared/complete` | Recreate legacy stores and reverse-copy current shared data |
| `legacy/rollback-complete` | Use a new migration ID and fresh backups before retrying migration |

Resume only with the same full SHA, migration ID, private backup directory, and
verified checksums. Never reuse backups from a completed rollback or another
migration.

Never put `BACKUP_DIR` inside the repository. Backup archives, signatures,
checksums, and cleanup PVC/PV journals are private recovery artifacts, not
source files.

`cleanup` is immediate after application validation; it is not a soak gate. It
still requires complete data, metadata, application, API, queue, and exact
resource validation. Retain verified external recovery artifacts for seven
days.

The operator distinguishes a validated journal from the requested ConfigMap's
explicit Kubernetes NotFound and from an uncertain read. Empty or malformed
output, authorization errors, transport failures, and NotFound for a different
resource or namespace never authorize migration.

Cleanup retains its exact seven-entry PVC/PV map across partial failure.
Every mapped PV must return its own validated Kubernetes NotFound before
`shared/complete` can be written. Present PVs and transient read errors consume
the same ten-minute reclamation budget per PV, with each read bounded to at
most 15 seconds and no extra final probe. Besides the HTTP request timeout,
the operator bounds the native kubectl client's lifetime, including inherited
credential-helper processes and output pipes, in its own POSIX session. On
timeout, exceptions, or handled SIGINT/SIGTERM cancellation it kills the
unreaped client's owned process group, uses only a bounded reap, and discards
all incomplete output—even an exact-looking NotFound. Cancellation handling
is armed before spawn and remains non-throwing during cleanup. These outcomes
remain unknown reads and consume the same remaining PV budget. Uncatchable
SIGKILL or loss of the supervisor is not covered by this cleanup.
Invalid identity/schema evidence and
proven authorization failures stop cleanup; budget exhaustion also fails
closed. Preserve the map, journal identity, retained auth PVC, and recovery
artifacts when resuming the same operation.

### Lock recovery

Destructive operations and normal deployment acquire the persistent
`gaming-mongo-migration-lock` ConfigMap through resource-versioned
compare-and-swap. API errors are unknown state, not absence. A release failure
fails an otherwise successful operation.

If an operator process is killed and leaves the lock active, inspect the
journal, holder, workloads, and process first. Release only the matching stale
lock:

```bash
APPROVED_SHA=<full-master-sha> \
MIGRATION_ID=<approved-id> \
CONFIRM_UNLOCK=remove-stale-migration-lock \
./infra/azure/agents/consolidate-production-mongo-stan.sh unlock
```

### Script portability and offline validation

- Keep operational shell scripts compatible with macOS Bash 3.2; avoid
  `mapfile`, associative arrays, and other Bash 4-only features.
- Test GNU and BSD command variants. Probe a platform's successful form first;
  a failed command that emits partial stdout can corrupt fallback output.
- Use Ruby YAML parsing for offline manifest syntax. `kubectl apply
  --dry-run=client` may still contact the configured API server for discovery.

### CI fixture and progress discipline

- Tests for first-attempt-only scripts must set or clear `GITHUB_RUN_ID` and
  `GITHUB_RUN_ATTEMPT` explicitly. Ambient metadata from a GitHub Actions rerun
  must not cause the fixture to fail before the assertion under test.
- Before treating an executing GitHub job as stalled, inspect its current step
  and compare elapsed time with recent successful runs of the same workflow and
  job on a comparable runner. A much faster local command is not a CI duration
  baseline. Historical duration does not excuse a pending approval, failed
  step, or missing progress transition.
