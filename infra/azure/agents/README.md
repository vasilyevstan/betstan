# Delivery-safety helpers (`*-stan`)

BetStan no longer uses Azure. Azure-only provisioning, stage, diagnostic and
retirement tooling is archived in [`archive/azure/`](../../../archive/azure/README.md).
The helpers below are generic PR, CLI-authority, lock and guard tooling used by
the OCI flow; they keep this historical path. The Azure deploy, rollback and
migration workflows they still mention are disabled.

- `pre-commit-infra-check-stan.sh` — scans infra changes for secrets patterns, validates ingress routing, warns on public IPs and staged artifacts. Run before every `git push` on infra/workflow changes.
- `deploy-stan.sh` — applies Kubernetes manifests only after the shared-Mongo topology guard passes.
- `reconcile-nodepool-profile-stan.sh` — unused legacy AKS node-pool helper. It stays here only because the protected quality workflow still syntax-checks this path; archive it with the next quality-workflow change.
- `branch-policy-guard-stan.sh` — enforces feature/hotfix-to-dev and only-dev-to-master PR pairs.
- `test-branch-policy-guard-stan.sh` — tests accepted and rejected branch pairs.
- `test-workflow-run-provenance-stan.sh` — rejects wrong-SHA artifacts and untrusted build/deploy workflow runs.
- `production-workflow-inventory-stan.sh` — derives and validates the exact governed Azure-plus-OCI production workflow set matched by a promotion diff.
- `pr-validation-stan.sh` — inspects trusted required checks for a PR's exact head SHA.
- `wait-required-checks-stan.sh` — bounded, quiet wait for a PR's branch-protection-required checks on its exact head/merge snapshot; ignores non-required contexts such as `trusted-quality-transition/*`; exits READY/FAILED/STALE/TIMEOUT and grants no authority.
- `pr-merge-safety-stan.sh` — combines branch policy, exact-SHA validation, mergeability, and production approval gates.
- `copilot-cli-protected-operation-policy-stan.sh` — one policy for every protected workflow, operation, input set, title, environment, SHA role, and automatic lineage.
- `copilot_cli_authority_stan.py` — canonical transport-input hashing plus private dispatch intents, one-run authority state, approval receipts, reconciliation, and inert retirement.
- `copilot-cli-dispatch-stan.sh` — validates an operation request, persists a pre-dispatch intent and durable output capture, dispatches exactly once, binds the returned run ID, and issues its private authority record.
- `copilot-cli-run-approval-stan.sh` — fail-closed protected-environment approval for exact CLI-owned or promotion-derived runs.
- `production-run-exclusivity-stan.sh` — blocks actionable concurrent production runs while identifying inert disabled queue records.
- `post-merge-verification-stan.sh` — verifies merged commit workflow success plus production health across both public hosts.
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

## Required validation sequence for production changes

```
pre-commit-infra-check-stan.sh   ← run before git push on any infra/workflow change
    ↓
feature/hotfix branch → dev      ← normal integration path
    ↓
branch-policy + quality gates    ← matching head and merge snapshots
    ↓
dev → master promotion PR       ← explicit exact-SHA production approval
    ↓
post-merge-verification-stan.sh  ← run immediately after every production merge
    ↓
rollback-readiness-stan.sh       ← run before taking any rollback action
```

See `infra/oci/LESSONS_LEARNED.md` for the current operational rules.

## Pre-commit infra check

Run before pushing any branch that touches infra, k8s manifests, or CI workflows:

```bash
./infra/azure/agents/pre-commit-infra-check-stan.sh
```

The check:
- scans all agent scripts and workflows for hard-coded secrets patterns;
- validates the prod ingress routing guard passes;
- warns if `artifacts/` is staged for commit;
- warns about hard-coded public IPs in k8s manifests.


## PR validation and merge safety

Use the branch guard to validate an intended PR pair:

```bash
BASE_REF=dev HEAD_REF=feature/example ./infra/azure/agents/branch-policy-guard-stan.sh
BASE_REF=master HEAD_REF=dev ./infra/azure/agents/branch-policy-guard-stan.sh
```

Use the PR validation agent to inspect trusted required checks for the PR's exact head SHA:

```bash
./infra/azure/agents/pr-validation-stan.sh 41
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

Use the merge-safety agent when you want a conservative yes/no recommendation:

```bash
# Inspection only: note head_sha and, for master, production_workflows.
./infra/azure/agents/pr-merge-safety-stan.sh 41
# After explicitly reviewing and copying that exact evidence:
APPROVED_SHA=<sha> ./infra/azure/agents/pr-merge-safety-stan.sh 41
COPILOT_CLI_AUTO_APPROVE=true ./infra/azure/agents/pr-merge-safety-stan.sh 41
```

The validation agent:
- binds the current PR head SHA, base SHA, and unique test-merge SHA;
- accepts only base-scoped statuses published by GitHub Actions on both snapshots;
- verifies the exact trusted workflow IDs, events, and PR relations behind both required statuses.

The merge-safety agent:
- rejects unsupported branch pairs;
- requires matching trusted runs on the current head and merge snapshots;
- recommends a `dev` merge only when validation is green;
- requires `APPROVED_SHA` before every human-managed merge and additionally
  requires `APPROVED_WORKFLOWS` for a human-managed production promotion;
- allows automatic mode only for a `copilot-cli-managed` PR with resolved reviews and no competing production run.

Run dispatch and approval from a clean checkout at exact current `master`.
Absolute invocation may start in another directory: both entrypoints first
validate and enter their own script checkout, discover the repository there
without ambient `GH_REPO` or `CDPATH`, and bind nested validators to that
checkout and the policy's `github.com` host.
Inherited Git repository/index/object overrides, an invalid root, a stale
HEAD, a failed cleanliness read, or a dirty checkout return
`status=BLOCK classification=technical reason=local-context` before any
dispatch or approval. This is a technical context failure, not a request for
personal approval; restore a verified clean current-master checkout and retry
the exact inspection/recovery path.
Create every request outside the repository with mode `0600`; include every
workflow input, including optional values, so the canonical bytes sent to
GitHub are the bytes whose SHA-256 is recorded. Boolean request values remain
typed JSON booleans in the private request and authority record; the dispatcher
converts them to lowercase `"true"`/`"false"` strings in the exact JSON payload
required by `gh workflow run --json`, and hashes that transmitted payload.

```bash
request=/private/path/oci-deploy-request.json
chmod 600 "$request"

./infra/azure/agents/copilot-cli-dispatch-stan.sh "$request"
./infra/azure/agents/copilot-cli-dispatch-stan.sh "$request" --dispatch

COPILOT_CLI_AUTO_APPROVE=true \
EXPECTED_OPERATION=oci-production-deploy \
./infra/azure/agents/copilot-cli-run-approval-stan.sh <run-id> --approve
```

`release-chain-stan.sh` runs this lifecycle for one request: it prepares
the two transition workflows below, enables the workflow, dispatches, disables
the workflow once the exact run reaches its pending environment gate, starts a
job (environments without required reviewers never show a gate, and the
live-data guard fails if the workflow is still enabled 180 seconds after its
job starts), or completes, approves eligible CLI-owned gates, and observes the run to its
conclusion. The dispatcher keeps verifying its record for several minutes
after the run starts, so the runner watches for the single new
`workflow_dispatch` run at the control SHA while the dispatcher is still
working and disables the workflow as soon as that run starts. After the
dispatcher returns, that run must be the dispatched run (otherwise
`reason=unexpected-run`). Every other exit disables the workflow, except a dispatched run
that never materialized. Disabling that run could strand it, so the workflow
stays enabled with a warning (no gate can be approved while it is enabled).
A workflow whose policy `approvalWorkflowState` is `active` (for example
`ghcr-package-validate` on `ghcr-package-management.yml`) must already be
active; the runner dispatches and approves it without enabling or disabling it.
With `--chain`, starting from an `apply-slip-index` live-data request without
a recovery baseline, it derives and runs the deploy and activation requests.
It also plans the 5,000-reads/hour REST quota: live data costs about 3,300
reads and the deploy's history proofs about 1,800, more than one window, yet
the deploy must be admitted within about 29 minutes of live data completing.
Unless both fit now, live data starts 25 to 35 minutes before a quota reset.
The deploy waits for a reset only inside `RELEASE_CHAIN_HANDOFF_WAIT_SECONDS`
(1,200); otherwise it exits `2` with `reason=quota-reset-too-late` before its
dispatch, and that live-data run needs a held-handoff continuation. Activation
waits for a reset when short. The `RELEASE_CHAIN_*_READS` and
`RELEASE_CHAIN_ALIGN_*_SECONDS` variables override the measured defaults.
When the deploy policy's environment has no required reviewers, a dispatched
deploy job starts seconds after creation, before its workflow can return to
`disabled_manually`, so its in-run receiver validation fails. `--chain` then
uses the designed native receiver instead (`deploy=native` in the log): it
requires `oci-production-deploy.yml` to be `disabled_manually`, enables it as
soon as the live-data run starts (`stage=native-deploy`), keeps it enabled
until that run completes so GitHub creates `oci-deploy <sha> data-<run>`
(event `workflow_run`), observes that run, disables the workflow and derives
activation from the deploy run. Nothing dispatches or approves the deploy, its
history proofs use the workflow's own token rather than the local quota, and
every failure exit disables the workflow unless the receiver is still running.
A missing receiver exits `2` with `reason=native-deploy-not-created` only when a
final read shows none; an unreadable or ambiguous lookup exits `2` with
`reason=native-deploy-unconfirmed` and leaves the workflow enabled. This
applies equally to a held-handoff continuation request. A receiver that failed
before runtime (pre-runtime proof, no pending deployment, zero artifacts,
`data_run_id` equal to the held run) does not block that continuation, even
while its ungated dispatch authority stays `issued`; a receiver that reached
runtime still does. A failed continuation of the same held handoff that stopped
in its read-only admission step (exact step outcomes, no pending deployment,
zero artifacts) likewise does not block a continuation at a newer `master` SHA;
one that reached its lock, provenance or runtime still does. Validator reads
wait for GitHub's rate-limit reset instead of failing on the first rate-limited
response, retry a single-line 5xx or network timeout up to three attempts, and
report the HTTP status of any read failure.
Run it from a clean checkout at the request's `controlSha`, which must be the
`master` tip:

```bash
./infra/azure/agents/release-chain-stan.sh "$request" --chain
```

The runner adds no authority. It never replays an unconfirmed dispatch and
stops at the first failed run. Exit codes: `0` success, `1` run failed or
timed out, `2` not started, unconfirmed or unmaterialized (follow
`next_action`).

If disabled history for a frozen prepared-transition workflow contains
evidence-complete unmaterialized queue records, enabling the workflow
intentionally makes the ordinary exclusivity check block. Seal that complete
derived set before the external enablement instead of naming or excluding
historical run IDs. The frozen prepared-transition set is exactly the two
policy-resolved disabled-workflow operations (never the broader
unmaterialized-evidence or protected-operation-policy inventories, and never
capacity acquisition); the dispatcher, observer, and authority helper each
resolve the one workflow named by the request's own validated policy and
reject every other candidate, so the same lifecycle below applies unchanged
to either target:

```bash
./infra/azure/agents/copilot-cli-dispatch-stan.sh \
  "$request" \
  --prepare-disabled-ghosts
gh workflow enable <the-request's-own-policy-resolved-workflow>
./infra/azure/agents/copilot-cli-dispatch-stan.sh \
  "$request" \
  --dispatch-prepared
```

The prepared dispatch re-collects the complete production inventory twice
after enablement and accepts no candidate or evidence drift. After its exact
run has a real job and the expected pending environment, disable the workflow
before approval as usual. If the provider-call boundary was not crossed,
disable the workflow before using `--discard-prepared`; a `dispatching` or
`bound` intent is never discardable and must use the existing exact-capture
recovery. New preparations have an exact 1,800-second half-open lifetime.
Current v2 readers accept only exact historical 900-second seals and exact new
1,800-second seals; they never renew, extend, or reinterpret a historical
cutoff. Equality with expiry fails. An expired untouched preparation remains
blocking until the workflow is disabled and `--discard-prepared` removes that
exact generation. Once a 1,800-second generation is dispatching, bound, or
spent, rollback must retain exact 900/1,800-second reader compatibility and
the separate current and historical authority-helper pins, or use a reviewed
forward correction. Once that exact bound numeric authority is validly retired
as terminal and jobless, a fresh disabled preparation may create a distinct
generation for the same request. The old bound seal and capture stay preserved
as spent evidence; old snapshots and delayed transport writes cannot consume
the replacement. Issued or consumed authority does not qualify for replacement
without an applicable explicit retirement.

For these same two workflows, `"$request" --retire-zero-execution` is a
retirement-only dispatcher action for an approved but unexecuted bound
generation. Run it from clean exact current `master`, with the workflow
disabled, using the original unchanged request file; the run ID is derived
from its sealed intent, never supplied separately. It requires consumed
authority with its valid original approval receipts, no inflight claim, and
two identical complete observations of at most 100 attempts: the first
non-successful and all later attempts skipped, each with exactly the one
protected job, no assigned runner and an explicitly empty step list. Missing
or drifting history, artifacts, pending deployments, competing production
work, a non-ancestor historical control or a changed historical first-attempt
guard fails closed. Current control/workflow and the exact local generation
are revalidated before the locked version CAS.

The v4 `approved-zero-execution` record preserves the original authority
fields, receipts and attempt-one identity, adding immutable retirement proof.
Retirement does not cancel, rerun, enable, dispatch or approve anything; it
does not discard the bound intent, capture or seal, or silently override a
cancellation. A later explicit normal preparation archives the spent
generation before replacing the same prepared slot; subsequent normal dispatch and approval create a distinct
first-attempt run with fresh authority and its own receipt. Historical control
is usable only for retirement, not forward dispatch. Existing exact-request
one-use restrictions and global unresolved-operation fences remain distinct.
Once v4 records exist, retain compatible readers or use a reviewed forward
correction; do not rewrite records or delete history to permit a downgrade.

`oci-live-data-continue-held-handoff` continues only the qualified historical
successful held handoff whose otherwise complete evidence omitted its image
manifest. Its fixed confirmation is `CONTINUE SUCCESSFUL HELD LIVE DATA EXACT SHA`.
The hash-covered `held_handoff_run_id` and `held_handoff_source_sha` identify the
actual previous lock owner; original applied-data, failed-deployment, build and
checkpoint inputs retain their root meanings. Other operations keep their existing
input hashes and admit only exact neutral workflow defaults `0` / `none`.
Admission validates the known producer, native work, original evidence and complete
bounded production history. The successor seals an authenticated native cutoff;
later deployments outside that interval do not invalidate it.
Preparation and pre-dispatch checks have no successor exclusion. Only locked
materialization of the freshly verified claimed record passes its exact bound run
ID to prerequisite validation, including captured and explicit-run resume. An
ambient run ID is not that context, and authority issuance is not approval or proof
that the job has materialized.

`oci-live-data-incident-restore` is a separate fixed-manifest operation with
no `upstreamRunBindings`. Dispatch and approval run
`incident_manifest_stan.py` at their existing prerequisite boundaries before
intent/authority use and again after an approval claim; approval-time drift
releases the claim without POSTing. Its only dynamic input is exact current
`approved_sha`; six continuation fields remain neutral in the caller request
and can be populated only from a protected authority successor. Every
historical run, artifact, source, phase, held owner, and confirmation is
policy-fixed.

A successor authority is reachable only from the unique exact incident
authority leaf whose first workflow attempt is terminal `failure` or
`cancelled`. It binds the predecessor authority digest and state, exact run
response, workflow identity, manifest and journal identity, generation, and a
fresh production-exclusivity proof. A consumed predecessor must retain its
exact direct approval receipt. The repository claim lock admits only one new
generation in a race. Same-control continuation is permitted; a later control
also requires predecessor ancestry, byte-identical fixed manifest, unchanged
canonical image inputs, and the explicit journal-control handoff proof.
Ordinary consumed operations retain their existing one-use blocking, and no
workflow rerun bypass exists. Approval re-reads the exact predecessor run,
revalidates the recursive authority chain, and proves current exclusivity
before consuming the successor.

The protected workflow retains its one canonical `rollout` job. Its first
step explicitly rejects every invalid phase/confirmation pair, every ordinary
step excludes incident mode, and every incident-only step requires it. The
incident path does not build or deploy a new generation and performs no data,
index, or backfill mutation. It accepts only a manifest-bound expired active
lock, records exact active and released postimages in a resource-versioned
continuation ConfigMap, restores the authenticated ten-deployment baseline
while the ingress write fence remains active, releases the lock before the
fence, runs complete live-betting readiness, and emits a distinct
non-deployable checksummed artifact. Interrupted runs continue from the
authenticated lock/fence/publication phase without replaying the takeover
CAS. A protected successor that finds the exact journal already `published`
records a checksummed non-deployable already-published receipt and retries
only runner cleanup. If a takeover was applied before `record-active`, the next protected
generation authenticates the live active successor by UID, strictly advanced
numeric resource version, exact generation increment, acquisition no earlier
than the predecessor lease expiry, owner/run/control, fixed lease duration,
field set, and active fence, then records it resource-versionedly before any
further takeover. The first unjournaled successor is proven directly against
the fixed held preimage. Adoption rebinds the authenticated journal control to
that exact successor and requires a new descendant handoff proof before the
next CAS; arbitrary caller controls remain invalid.

Each incident generation persists its exact OKE NSG rule or k3s Bastion
session identity in the authenticated journal. The protected successor
authority also carries a canonical cleanup lineage, fixed at no more than 32
generations, containing every predecessor run, control, generation, and
authority digest. It inherits
that entire lineage and appends the immediate predecessor even when the latter
failed cleanup before opening access or writing the journal. Before opening
current access, the successor reconciles every exact lineage resource
oldest-first; a not-applied cleanup remains terminal and the next protected
generation inherits the same unresolved obligation. If the journal is already
`published`, cleanup also removes and confirms absence of every journaled
predecessor resource plus its own, requires exact current cleanup state,
preserves unrelated resources, and handles applied-then-error deletion or
restart without replaying restore, readiness, or publication. No run search or
open-ended resource discovery is used. Repeated takeover/hard-kill cycles
remain adoptable; lock or access drift is terminal.
An active failure re-quiesces writers before exit. This one bounded
operation must not be generalized by adding caller manifest paths, digests,
run search, pagination, history traversal, lock retry, force release, or
acquire fallback. Disabled-workflow evidence remains bound to the canonical
single-job shape.

Native validation retains the authenticated profile's slots 1-37, 74 and 75.
Older nonterminal records remain counted and untouched. Only records last updated
strictly before held-handoff creation may pass the existing complete semantic
unmaterialized-run proof; age or queued status alone is insufficient. Historical
validation may examine an active workflow without granting enablement, dispatch,
approval or current exclusivity. Current serialized admission and the prepared
lifecycle safeguards remain unchanged.

An otherwise-blocking cancelled data run may remain counted without blocking
history only after two matching complete native collections prove an exact
first-attempt, guarded-source `apply-slip-index` run with one cancelled rollout,
explicit empty steps and unassigned runner fields, and no pending gates, approvals
or artifacts. Source identity/ancestry and endpoint-local chronology remain
authenticated; terminalization after a successor's immutable cutoff cannot qualify.
For CLI-owned local validation, the validator seals the lossless raw responses
for those terminal rows under the existing private authority root after a complete
successful collection. After exact producer identity is established, dispatch may
perform this non-authorizing precollection while that producer is still nonterminal;
the completed prefix is sealed before the normal readiness or receiver-timing
rejection. Dispatch, materialization and approval reparse and rerun the same semantic
checks from those bytes instead of downloading the same immutable leaves again.
The initial prefix and inclusive watermark never change. Rows first visible later
are read live at every boundary and are never appended to the bundle. Every boundary
still freshly reads the complete workflow inventories, brackets replay with workflow
identity/state reads, requires every row to retain that bracketed workflow ID, and
recomputes ancestry. A kernel-backed per-request collector lock permits only one
local process to build the prefix and is released by process death. Publication also
holds the canonical repository claim lock and rechecks that no intent or record
generation became active during collection. Post-provider preflight binds the proof
request key to the exact receiver record before any binding read; a retained prepared
intent must match, while the frozen ordinary-v1 record-only post-bind representation
remains valid. Dispatch also seals a small context sentinel for every profile that
can conditionally enter held-history validation. An ordinary resume needs only that
sentinel; a qualified held-history branch must additionally have the full proof
bundle, while a changed validator has neither matching path and fails before reads.
Missing, changed, inserted-before-cutoff, expired, corrupt or
context-mismatched evidence fails closed; neither materialization nor approval falls
back to collection after provider dispatch. Native GitHub Actions validation ignores
the local bundle and performs the full live proof. Managed history pagination seeds
one atomic request ledger from actual response `Date`, `X-RateLimit-Limit`,
`Remaining`, `Used`, `Reset` and `Resource` headers before bracket or leaf fan-out;
the ledger reserves pages, brackets and terminal leaves plus margin and never
consults `/rate_limit`. Each request launch anchors a monotonic deadline to the
trusted response `Date`; transport delay cannot extend expiry, which is rechecked
immediately before result files or success output. This optimization neither retires
nor replays a local generation. Canonical cancellation and retirement keep their
separate durable record and authorization requirements.

### Frozen failed held-handoff continuation history

`oci-failed-continue-held-handoff-no-domain-mutation-v1` is a read-only,
exact-run history profile; qualification grants no dispatch, approval, lock,
mutation, deployment, activation, or rollback authority. It admits only the
reviewed pre-transfer failure after proving the temporary access lifecycle
closed successfully, and artifact expiry is a hard stop. Recovery still
requires a fresh first-attempt continuation from clean exact current `master`.
The existing expired-receiver classifier is unchanged and unrelated failures
remain rejected. Keep the compatible reader forward-only; replace it through a
reviewed forward correction rather than reinterpreting or extending the frozen
record.

A second exact frozen profile,
`oci-failed-continue-held-handoff-clean-reader-v1`, authenticates only the
reviewed first-attempt continuation that stopped in trusted-upstream validation
before provider access, lock, data, fence, transfer, deployment, or cleanup
authority. Its zero-artifact result is accepted only when two fresh complete
native collections canonically agree on an empty paginated count and list and
the complete attempt logs prove both always-run upload steps found no files.
Shared authority modules are loaded fresh under a reentrant process lock with
bytecode writing disabled only for construction and execution, then the exact
prior interpreter flag is restored. The short-lived evidence verifier enables
the same bytecode protection before either dynamic import so a later strict
reader still sees a genuinely clean checkout. Tracked, untracked,
`__pycache__`, `.pyc`, and `.pyo` dirt remain rejection conditions.

`oci-failed-continue-held-handoff-pre-cas-no-domain-mutation-v1` freezes the
reviewed first-attempt continuation that completed provider/runtime reads and
rollback capture, then rejected the local-versus-fresh authority comparison
before lock CAS or domain mutation. Each validation performs two uncached,
canonically equal native collections and authenticates the exact eight-run
transitive artifact inventory, including the clean-reader run's exact zero
artifacts and byte-identical held/current rollback baselines. The deadline is
derived only from those immutable descriptors: the strict earliest expiry is
`2026-11-06T05:36:55Z`, and equality, expiry drift, or a later retention
extension blocks. There is no fallback and this executed run is not eligible
for zero-execution retirement.

None of the three frozen profiles grants new dispatch, approval, mutation, transfer,
deployment, cleanup, retirement, or rollback authority. Exact routing for the
three profiles is scoped to their original held-owner tuple: run
`38635983420` at its frozen source. The later physical held owner, run
`39496124184`, does not rebind those rows to frozen validation. They remain
ordinary completed history only when their exact identity is unchanged and
their update is strictly before the later owner's history window. Identity or
branch drift, equality with the lower boundary, or in-window placement rejects
through the generic rules before branch-based skipping. Missing frozen IDs
still reject for the original owner, and an exact frozen-profile rejection
remains terminal.

For recursive successor validation, historical nested subject `S0` continues
to bind the original request, `approved_sha`, lineage and evidence, successor
relations, and descendant checks. The executing/current-master reader SHA `X`
lives only in command context: single-binding validation and each validate-all
worker install it, and copied history-proof contexts retain it. Current-reader
helper collection, returned-control equality, and the separate reader-ancestry
check use `X` without replacing `S0`. Each frozen wrapper proves its control is
an ancestor of `S0` and, when `X != S0`, separately of `X` before collecting
reader/native evidence. Run `39496124184` remains the physical held owner;
run `38635983420` remains historical context. This correction adds no proof
carrier or serialized field and changes no authority, schema, operation input,
workflow, dispatcher, timing, retention, lock, fence, or mutation behavior.
Recovery still requires a fresh exact-current-`master` request whose
`controlSha`, `subjectSha`, and `inputs.approved_sha` alone move to that commit
while the authenticated continuation inputs remain fixed. Keep all readers and
the bytecode-safe import behavior forward-only after reliance, or replace them
through another reviewed forward correction.

Fresh physical admission precedes snapshot-bound release and
`acquire-released`. Physical transfer reuses the authenticated history result
produced by the initial same-job validation; it does not repeat policy lookup
or historical provider validation there. It still refreshes mutable control,
runtime and CAS evidence immediately before transfer.
Checksummed transition evidence distinguishes unconfirmed and confirmed results;
an ambiguous response or partial transfer stops without replay or fallback
acquisition, retaining maintenance. The successor executes the full data phase and
emits complete v6 evidence with `live-betting-data-resume-v5` authority only for
a fresh successful-held continuation, retaining the v3/v4 key set and binding the
actual old checksum-manifest bytes and all three lineage roles. Each predecessor
keeps its own authenticated timing profile; historical v2, v3 and v4 records are
never reinterpreted, extended or re-emitted as v5. The incomplete
predecessor remains inadmissible for ordinary deployment. Compatible non-emitting
control-plane promotion and separate pre-arm timing qualification precede the
first explicit v5 continuation. The canonical timing and rollback contract is in
[`Release-Orchestration.md`](../../../docs/wiki/Release-Orchestration.md).
After emission, rollback must retain forward-only v2-v5 readers, correct native
numbering, semantic pre-handoff history validation, earlier evidence capabilities,
and the existing retirement profiles. Once relied upon, bound-successor
materialization and portable native no-execution history must also be retained, or
use a reviewed forward correction.

`"$request" --retire-preflight-read-only-failure` is a separate retirement-only
exception for `oci-live-data-resume-deploy`, not its released-runtime twin or
other phases. The original unchanged request and bound prepared intent identify
the consumed run; no caller-supplied run ID is accepted. From clean exact current
master with the workflow disabled, it requires the reviewed first-attempt failure:
one assigned-runner rollout job with exactly 39 native steps, failure only at
read-only upstream validation, every runtime-access/mutation/recovery step
skipped, and zero artifacts and pending deployments. Successful upload steps
alone are not evidence of empty artifacts.

Two independently collected complete native observations must agree, including
approval count and environment multiplicity against the preserved receipts.
Latest-run and attempt-one creation/start times must match; each endpoint retains
its own independently coherent update time, and the job interval must fit both
windows. Endpoint update times and URLs may differ, but their raw values remain
in the proof and digests and must stay unchanged across collection rounds.
The fixed nine-path Git and GitHub blob profiles bind the read-only dependency
closure and pinned checkout/upload actions. Stored v5 evidence accepts exactly
the original, diagnostic-reader, or attempt-log-archive profile, differing only in
the shared-reader blob. New retirement context and writer admission require the
archive profile. Historical and current closure, including local/GitHub
values, must match the same complete profile; mixed profiles fail closed.
The dispatcher rechecks native evidence, disabled workflow, actual master,
clean checkout and production exclusivity before the existing locked generation CAS.

Byte-read failures retain their classification/status/attempt/disposition fields
and append `request_kind` (`artifact-zip`, `job-log`, `attempt-log-zip`, or `unrecognized`) plus a
bounded, observation-only `diagnostic`. Only limited existing timeout signatures
are identified; unknown or conflicting observations remain `unclassified`.
These fields expose no raw transport output and do not change retries or establish
the cause of a failure. They authorize no fallback or replay. Failed-deploy and
resume native inputs use only the exact attempt-one log archive, with the existing
bounded in-memory ZIP checks. Exactly one original root filename must match
`-?[0-9]+_<native-job-name>.txt` for the validated `deploy` or `rollout` job.
Normal and legacy negative prefixes form one uniqueness set, not job-ID authority;
nested basenames and per-step fragments are not substitutes. Selected bytes feed
the unchanged native-input parser; no direct-job-log fallback is attempted.

Only the authority becomes v5 `retired` with reason
`preflight-read-only-failure`; its original payload, approval receipts, seal,
intent and capture remain preserved. This performs no provider or runtime
mutation and creates no replacement authority. Later preparation is separate
and uses normal spent-generation archival. v1–v4 and zero-execution retirement
remain unchanged; ordinary new records remain v1. Once v5 exists, retain a
reader compatible with the original and diagnostic profiles, plus the archive
profile once emitted, or use a reviewed forward correction. An old-only parser
is not a rollback after diagnostic-profile records
exist. After unequal-endpoint-timestamp proofs are emitted, rollback also requires
the endpoint-local chronology and both-window checks above, together with the
original and diagnostic profiles and any emitted archive profile; never relabel,
migrate, or rewrite the original proof. The archive-reader promotion must follow
the timestamp correction's protected promotion and actual canonical retirement
of its consumed predecessor; source implementation alone is not that retirement.

The request schema is:

```json
{
  "schemaVersion": "betstan.copilot-cli-dispatch-request.v1",
  "repository": "vasilyevstan/betstan",
  "operation": "production-deploy",
  "controlSha": "<current-master-sha>",
  "subjectSha": "<current-master-sha>",
  "targetSha": null,
  "inputs": {
    "approved_sha": "<current-master-sha>",
    "build_run_id": "<first-attempt-build-run-id>"
  }
}
```

List exact operation names with
`copilot-cli-protected-operation-policy-stan.sh operations`. If GitHub returns
a run URL but exact run metadata has not materialized, never dispatch again;
rerun the dispatcher with the same request and `--resume-run <run-id>`. If the
dispatcher process dies after GitHub writes the URL but before the run is
bound, recover the durable capture instead:

```bash
./infra/azure/agents/copilot-cli-dispatch-stan.sh \
  "$request" \
  --resume-captured
```

Dispatcher `authority_state=issued` (including a resumed `dispatch=READY`)
proves bound run metadata, not a materialized job or protected gate. Its
`job_gate_materialization=UNPROVEN next_action=observe-exact-run` handoff keeps
that distinction explicit. The caller must observe the captured run's real
job and expected pending environment before disabling a temporarily enabled
workflow. Do not redispatch, cancel, rerun, or approve merely to obtain
materialization; prepared disabled-workflow ownership is unchanged.

The dispatcher creates its private `dispatching` intent and mode-`0600`
capture before the external mutation. A URL-less result remains ambiguous and
blocks replacement dispatch; do not infer identity from timestamps, titles,
or nearby runs. A captured terminal run is automatically marked `retired`
only after GitHub proves it has zero jobs and zero pending deployments, at
which point a replacement request may proceed.
For a captured or claimed run with decay-prone prerequisites, resume first
binds the exact already-dispatched run and matches the request input hash plus
subject/target identity before reading prerequisites or considering
cancellation. The dispatcher acquires the run's authority lock, refreshes the
run, and revalidates current control and every prerequisite immediately before
the locked `issue` transition. If a prerequisite has decayed, cancellation is
allowed only for exactly one waiting job at exactly one matching pending
environment. Before sending cancellation, the dispatcher persists a v3
`rejecting` record containing the failure reason, immutable request identity,
waiting gate identity, exact pre-cancel run/job/pending/approval snapshots, and
their canonical hashes. It holds the same authority lock through cancellation
and retirement.

If GitHub cancellation or terminal reads are delayed, rerun the same
`--resume-run`; it continues from the persisted `rejecting` record rather than
taking a new pre-cancel snapshot. Retirement requires two stable terminal
observations proving exact cancellation, no environment approval, no successful
job step, and no pending deployment. Ambiguous, approved, started, or
partially-executed runs remain `rejecting` and globally fenced.
If `master` advances before terminalization, the exact old request may continue
only from a clean checkout at the new current `master`, only while the recorded
control SHA remains its ancestor, and only after the historical workflow blob
still matches the rejecting record. This exception can cancel and retire that
one persisted rejection; it cannot dispatch, issue, or approve from historical
control. A further `master` change during continuation fails closed and must be
retried from the new exact checkout.
Any unresolved intent or `claimed`/`inflight`/`rejecting` record blocks every
protected dispatch for the same repository regardless of control SHA,
including requests with a different operation or inputs. An `issued` or
`consumed` record blocks the
same operation and exact transport input hash; a changed request is distinct
but still passes the full policy, lineage, recovery, and exclusivity checks.
After creating a pristine intent, the dispatcher revalidates current master,
workflow blob, active state, and all prerequisites, then rechecks the mutable
master/workflow target immediately before `gh workflow run`. Authority drift
cancels only that untouched intent and no GitHub dispatch occurs.

The shared policy declares the required workflow state at approval.
`oci-capacity-acquire.yml`, `oci-infrastructure.yml`,
`oci-live-betting-activate.yml`, `oci-live-data-rollout.yml`,
`oci-migration-recovery.yml`, and `oci-production-deploy.yml` must be
`disabled_manually`; every other protected workflow must be `active`. For a
normally disabled workflow, enable it before dispatch, keep it enabled until
the returned run has a real job and expected pending environment, then disable
it before approval. The prepared live-data lifecycle above is required when
disabled-only unmaterialized history would otherwise make the ordinary
enable-before-dispatch transition fail closed.

Automatic `production-build` approval requires the exact labelled promotion
and creates a private automatic authority record before its first approval:

```bash
COPILOT_CLI_AUTO_APPROVE=true \
EXPECTED_OPERATION=production-build \
EXPECTED_CONTROL_SHA=<current-master-sha> \
./infra/azure/agents/copilot-cli-run-approval-stan.sh <run-id> --approve
```

`oci-production-build` also requires `EXPECTED_UPSTREAM_RUN_ID` and receives
its own automatic authority record after the exact successful upstream build
is proven. Automatic migration recovery requires the exact failed
`oci-migrate` run ID and its consumed CLI authority receipt. Scheduled
recovery and capacity runs have no record and cannot enter automatic approval.

The approver's lightweight checks recheck current master, promotion authority,
workflow ID/path and Git blob, first attempt, exact title/event/environment,
pending job, current-user approval capability, record input hash and production
exclusivity. An observation route runs exactly one fixed `approval-1` full
proof before it reports `ELIGIBLE` or `WAIT`. An initially actionable automatic
approval skips `approval-1` and `approval-2`, repeats all lightweight checks
under the authority lock, persists the exact claim, and runs exactly one fixed
`approval-3` full proof before final mutable checks and the GitHub POST. The
route-specific full proof revalidates historical ancestry and, for
infrastructure finalization, the complete paginated artifact inventory, current
first-attempt identity, exact GHCR build-to-package-validation binding, and
chronological build -> validation -> k3s capacity chain. One record can
acknowledge multiple sequential gates on the same exact run and explicitly
allowed downstream recovery. Each exact
run/environment/waiting-job-set fingerprint is receipted once, so a later job
may reuse the same environment without replaying an earlier gate. An ambiguous
GitHub POST leaves an `inflight` claim and must not be replayed automatically.

A newly approvable gate remains eligible even when its environment has a wait
timer. A non-approvable gate is not automatically a personal-approval wait:
the approver returns `status=WAIT` with exit code `3` only for the exact
run/operation/environment/waiting-job fingerprint already covered by a
consumed receipt. The output distinguishes `reason=approved-timer` from
`reason=approved-provider`, includes remaining timer seconds, and requests a
bounded recheck after 60 seconds. It emits neither `ELIGIBLE` nor `APPROVED`,
does not POST again, and does not alter the receipt. Timer values must be
bounded integer minutes; non-null start timestamps must be valid and
timezone-aware, and a timer-bound approved wait requires a proven start.
Missing, malformed, or unproven evidence returns a technical `BLOCK`, not a
human-consent request. The caller owns subsequent observations and the
existing fifteen-minute no-progress checkpoint; no wait result authorizes
redispatch, cancellation, rerun, or workflow enablement.

Immediately after persisting the local `inflight` claim, the actionable route
runs its fixed `approval-3` full proof, then revalidates current master,
workflow blob/state, promotion authority, production exclusivity and the exact
claimed gate. If any authority changed, it releases the exact claim to its
previous `issued`/`consumed` state and makes no GitHub POST. Production
exclusivity also fails closed unless each active-run API response is a complete
object with a nonnegative integer `total_count`, a `workflow_runs` array, exact
count/list agreement, and no more than the requested 100 results.
Reconcile it by observing the exact run again:

```bash
COPILOT_CLI_AUTO_APPROVE=true \
EXPECTED_OPERATION=oci-production-deploy \
./infra/azure/agents/copilot-cli-run-approval-stan.sh \
  <run-id> \
  --reconcile
```

The inflight claim records the exact reviewer, approval comment, environment,
downstream run, operation, and matching GitHub review-history count observed
before the POST. Reconciliation first requires that exact run and operation,
then writes a consumed receipt only when the exact approved-review count
increased. If no review appeared and the same active pending gate is still
approvable, it restores the prior issued/consumed state and reports `RETRY_READY`;
submit a new approval only through a later normal `--approve` invocation. If
neither condition is proven, authority stays inflight and unresolved. A
missing pending response or terminal run is never treated as approval by
itself. Authority states are `dispatching` intent, then `claimed`, `issued`,
`inflight`, `consumed`, or terminal `retired`. Expired claimed and inflight
records remain inspectable for exact recovery, while issued and consumed
authority remains bounded by expiry.

If an approval process dies while holding a local lock, use the helper's
`clear-stale-lock` command only after it proves the recorded owner PID is gone;
never delete a live or unverified lock directly.

## Post-merge production verification

Use this after an approved `dev`-to-`master` promotion to avoid false confidence from merge success alone:

```bash
PR=50 ./infra/azure/agents/post-merge-verification-stan.sh
# or
ALLOW_SHA_ONLY=1 MERGE_SHA=<merge-commit-sha> ./infra/azure/agents/post-merge-verification-stan.sh
```

The script validates:
- successful `production-build` and `production-deploy` runs for the exact merged commit;
- deployment/statefulset readiness in AKS;
- API health for both `www.betstan.xyz` and `betstan.xyz`;
- RabbitMQ required queues have active consumers.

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
- `production-deploy` runs only after successful `production-build` on `master` and deploys that exact SHA image set.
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
