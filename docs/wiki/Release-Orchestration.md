# Release Orchestration

## Release principles

BetStan releases are built around one rule: every review, build, deployment,
activation, and rollback decision must resolve to an exact immutable source
and artifact identity.

Production is never updated directly from a developer worktree, a mutable
image tag, a stale branch name, or an unverified workflow rerun.

## Promotion fast path

For a CLI-owned PR (feature-to-`dev` or `dev`-to-`master` promotion):

1. `./infra/azure/agents/wait-required-checks-stan.sh <pr>` — bounded, quiet
   wait for the branch-protection-required checks on the exact head (and, for
   `master`, merge snapshot). Exit `0` READY, `1` failed, `2` stale snapshot,
   `3` timeout; it grants no authority.
2. `COPILOT_CLI_AUTO_APPROVE=true ./infra/azure/agents/pr-merge-safety-stan.sh <pr>`.
3. `gh pr merge <pr> --merge --match-head-commit <sha>`.
4. Wait, bounded, on the `master` builds, then run the protected OCI chain
   with `release-chain-stan.sh` (below).

Never use `gh pr checks --watch` or any other unbounded watcher: it waits on
every status and never exits. `trusted-quality-transition/*` is a
pending-by-design ledger marker, never a gate.

## Released chain: one command and stage budgets

`./infra/azure/agents/release-chain-stan.sh <request> [--chain]` replaces the
manual enable, dispatch, disable, approve and watch loop. `--chain` runs live
data, deploy and activation from one live-data request, deriving each next
request from the previous run ID. This keeps the deploy inside the handoff
lease. The runner adds no authority and stops at the first failure. It runs
every full-release stage, including GHCR validation, whose workflow stays
active by policy and is never enabled or disabled.
A disabled-by-policy workflow is disabled as soon as its new run starts, while
the dispatcher is still verifying its record. That verification can take
several minutes, longer than the live-data guard's 180 seconds.
Live data (about 3,300 API reads) and the deploy (about 1,800) do not fit one
hourly 5,000-read quota, and the deploy must be admitted within about 29
minutes of live data completing. `--chain` therefore starts live data 25 to 35
minutes before a quota reset, so the deploy uses the fresh window. If the reset
would come too late, it stops before the deploy, and the live-data run then
needs a held-handoff continuation.
When the deployment environment has no required reviewers, a dispatched
deploy starts before its workflow can be disabled and fails its receiver
timing check. `--chain` detects this before any stage and uses the native
receiver: it enables the deployment workflow when live data starts, keeps it
active until live data completes so GitHub creates the chained deploy, watches
that deploy, disables the workflow and continues to activation. The deploy is
never dispatched, needs no approval and spends no local API quota. Failure
paths disable the workflow, unless a receiver is still running or the receiver
lookup is unreadable or ambiguous (exit `2`, `native-deploy-unconfirmed`).
The activation browser journey treats only an explicitly reported
`net::ERR_ABORTED` API GET as an expected navigation cancellation; failed API
writes and other unexpected request failures remain release blockers. A
matching browser network-log error is ignored only for the same request ID
and URL after Chromium confirms the same-origin API read was aborted.
Usage and exit codes are in the
[agents README](https://github.com/vasilyevstan/betstan/blob/master/infra/azure/agents/README.md).

The budgets below come from the measured November 2026 restore. If a stage
runs past 1.5 times its budget, inspect the current step at once.

| Stage | Budget |
| --- | --- |
| Fix PR to `dev` (checks, merge safety, merge) | 20 min |
| `dev` to `master` promotion | 30 min |
| `master` builds (`production-build` about 10 min, `oci-build` about 20 min) | 30 min |
| Live-data rollout | 15 min |
| Deploy | 15 min |
| Activation | 25 min |
| Diagnosing one failure | 15 min |

Each production failure costs a full new-SHA iteration (about 2 hours), so
before you spend a one-use SHA:

- Confirm that the `master` builds for that SHA succeeded. A failed build,
  even a flaky one, leaves the SHA without trusted OCI images.
- Confirm that every prerequisite the remaining stages read exists. Do not
  check only the first stage.
- GHCR manifest verification retries the same read once on a connection timeout.
  A second timeout, access denial or digest mismatch still blocks release. This
  does not authorize rerunning a failed workflow or reusing its dispatch.
- Use fenced data recovery only to recover data. It stops every writer, so
  never use it for an application, probe or telemetry fault.
- While production relies on the released no-rebuild path, limit `dev` to
  `.github/`, `infra/` and Markdown changes. Application changes need a full
  release.

## Delivery redesign: compatibility stage

The delivery redesign is implemented only in part. [[Quality Gates]] is its
single current-state home: the legacy `branch-policy`/`production-build`
protocol is live and enforced, the signed full-quality protocol and
`source-quality.yml` `pull_request_target` path are disabled, and the
dispatch-only native-original adoption sequence and its remaining real-run
acceptance are recorded there.

Release consequences:

- Current executable checks, trusted workflow identities, protected
  `dev`-to-`master` ancestry and origin-bound approval stay authoritative until
  replacements are proven and activated; editing policy does not reload a
  running session. Replacement enforcement precedes removal of old producers or
  checks, and default `master` remains the privileged verifier source.
- Existing head/merge-snapshot statuses, first-attempt rules, publisher v3/v4
  identity, ownership, freshness and production serialization are unchanged; no
  proposed snapshot proof replaces them before protected enforcement. The
  compatible publisher correction changes receipt IO accounting, not receipt
  identity, expiry or consumed authority.
- Rollback must retain readers for all emitted evidence and preserve spent
  receipts; use a reviewed forward correction when an older controller cannot
  interpret that state. Never enable competing writers or release a physical
  hold on the strength of a timeout. See
  [CONTRIBUTING.md](https://github.com/vasilyevstan/betstan/blob/master/CONTRIBUTING.md)
  for the canonical marker, receipt and ancestry rules.
- None of this establishes service or live-betting health, resumes paused
  recovery, or claims promotion, production dispatch or cutover; runtime claims
  need separate observed evidence. Local proof fixtures do not authorize
  deployment or restoration, and public wiki publication waits for accepted
  merged source.

## Single-job release

`oci-release` (`.github/workflows/oci-release.yml`) releases one exact
`master` SHA in a single job. It replaces the three-workflow
`oci-live-data-rollout` → `oci-production-deploy` → `oci-live-betting-activate`
chain, whose `workflow_run` hand-off could leave production fenced with no
receiver. It takes one input, `approved_sha`, which must equal the current
`master` head, and runs in the `oci-production` environment under the
non-cancelling `oci-control-plane` concurrency group.

Before dispatching it, the `oci-infrastructure` finalize run and the
attempt-1 `oci-production-build` run must have succeeded for that SHA.

**Held checkpoint for a fenced production.** A normal disk checkpoint needs
healthy public reads and active queue consumers. Production that a failed
release left fenced cannot provide either, so without a different checkpoint
`oci-release` could never start, which is exactly the state the release is
meant to repair. When `live-data-maintenance-stan.sh fence-status` reports
`fence=true`, infrastructure finalize therefore runs `checkpoint-held`
instead of `diagnose`. That step:

- reads the held node snapshot and the deployed application images;
- proves stable identity, disk headroom and complete candidate and rollback
  image residency; and
- writes a `READY_NO_RECLAIM` checkpoint with `publicStateStatus=HELD`.

Before the candidate preload, the same fenced finalize runs `prune-held`,
which removes only unreferenced application-repository images (see
[Infrastructure](Infrastructure.md#bounded-k3s-root-disk-recovery)), because
the governed disk reclaim also needs public health and would otherwise leave
no way to make room for the candidates.

Only the current infrastructure run can prune or write the held checkpoint,
never a historical observation. `oci-release` then revalidates disk with the held profile while
fenced. Any public-profile revalidation takes fresh public reads, so a held
checkpoint never stands in for public health.

**Phase A, with the database operation lock held:**

1. Verify the exact `master`, build, infrastructure and disk evidence.
2. Read the fence state, precheck disk and acquire the lock. An expired lease
   left by a failed run is reclaimed.
3. Upload the running deployment set as the `oci-release-baseline-<run>-1`
   artifact (images and replicas only).
4. Hold the fence (or enter it), apply backfills and the slip index, and
   revalidate disk.
5. Deploy the digests, bind the release evidence to the deployment
   provenance and run the fenced dark validation loop.
6. Revalidate disk, release the lock and release the fence.

**Phase B, unfenced and dark:**

1. Run public validation.
2. Run the reviewed live-activation acceptance: dark readiness, activate,
   activated readiness, protected journey, runtime checks, then commit. Any
   failed gate disables new kickoffs.

**Failure handling:**

| Failure point | Resulting state | Recovery |
|---|---|---|
| Phase A | The fence is held again and verified; writers are held; the lock is released only after that verification. | Fix forward with a new `master` SHA and a new `oci-release` run, which starts from the held state. |
| Phase B | The new version stays deployed, unfenced and dark. | Fix forward. |

There is no automatic image rollback. The baseline artifact is the evidence
for a deliberate recovery. The workflow never toggles workflow enablement,
never calls the upstream-run binding validator and never uses the Copilot CLI
authority layer.

Use one path per release, never both. The legacy chain stays in the
repository until a later change retires it.

## Branch flow

1. Create a focused feature, fix, operations, or documentation branch.
2. Open a pull request to `dev`.
3. Pass the exact-head and merge-snapshot quality gates.
4. Merge the focused change into `dev`, preserving ancestry.
5. Promote an up-to-date `dev` to `master` through a separate pull request.
6. Preserve ancestry during promotion as well. Reconcile protected branches
   only when ancestry requires it; do not create content-identical
   synchronization PRs as a ritual. Validate the exact resulting snapshot.
   Because `master` requires branches to be up to date, the merge commit left
   by a promotion must reach `dev` before the next promotion: merge
   `origin/master` into the next branch bound for `dev`, which changes no
   content.

Direct pushes to `dev` or `master` are not part of the supported flow. Only
`dev` may be promoted to `master`.

### Protected-workflow bootstrap

Protected quality-workflow changes must remain consumable by the currently
trusted publisher. Compatible control can land while preserving trusted
workflow bytes; changing that protected identity still needs its existing
exact authorization and normal protected promotion. Source integration and
promotion retain separate one-use receipt contexts. A consumed receipt remains
consumed, and source edits cannot reset its identity or expiry. See
[[Quality Gates]] for the compatibility boundary, not a bootstrap execution
procedure.

Trusted workflow bytes alone do not establish a viable bootstrap: strict
integration protection also requires current base ancestry. A temporary return
to the trusted workflow and its later reapplication both follow normal protected
PRs. A new reviewed grant is distinct from, and never resets, a consumed receipt.

Content-identical ancestry reconciliation into `dev` may retain an already
integrated workflow only after the publisher verifies its original authorized
source, consumed receipt, successful exact source run, unchanged trees and
protected ancestry. It does not consume the receipt again or waive the
reconciliation's own current-SHA checks. Ordinary source changes and
production promotions keep their separate authorization requirements.

### Concurrent feature delivery

Releases are inclusion-based, not session-exclusive; the canonical rule is
[CONTRIBUTING.md](https://github.com/vasilyevstan/betstan/blob/master/CONTRIBUTING.md#concurrent-feature-delivery).
Each session records its required protected commits; the release selects the
exact current `master` SHA, every required commit must be its ancestor, and the
aggregate receives fresh build, data, rollback and acceptance evidence. A
newer `master` that still contains every required commit supersedes an older
chain; never reset `master`, discard another session's work or deploy an older
candidate. Review and integration may be concurrent; production mutations stay
serialized.

On resume after another session's release, reconcile current protected
`master`, the actual deployed generation, and the exact retained artifacts
before selecting remaining work. Source promotion and deployed state are
different facts. Do not replay an old data, infrastructure, deployment,
activation, or recovery plan from stale notes. Reuse unchanged source reviews
only under [[Agents]]; current runtime and release provenance still need their
own evidence. Respect an explicit pause rather than interpreting resume
notes as authority to continue operations.

## End-to-end release structure

```mermaid
flowchart LR
    Branch["Focused branch"] --> Docs["Documentation-impact assessment"]
    Docs --> Candidate["Complete code + canonical documentation<br/>under the accepted design"]
    Docs -. affected pages .-> Wiki["Canonical public wiki<br/>edited in the same PR"]
    Wiki --> Candidate
    Candidate --> DevPR["PR to dev"]
    DevPR --> Snapshot["Authorized orchestrator<br/>immutable candidate"]
    Snapshot --> DevChecks["Proportionate verification<br/>and required exact-source CI"]
    DevChecks --> Dev["dev"]
    Dev --> Promote["dev to master PR"]
    Promote --> MergeChecks["Exact head and<br/>merge-snapshot checks"]
    MergeChecks --> Master["master"]
    Master --> Build["Exact-SHA builds"]
    Build --> Registry["Immutable GHCR digests"]
    Registry --> Infra["Infrastructure and<br/>data readiness"]
    Infra --> Deploy["Protected deployment"]
    Deploy --> Dark["Dark validation"]
    Dark --> Activate["Bounded activation"]
    Activate --> Accept["Production acceptance"]
    Accept --> Commit["Permanent enablement"]
```

Documentation-only changes use the same reviewed branch and promotion model.
They do not require a runtime deployment when no runtime artifact changed.

## Pull-request evidence

Every pull request records:

- a short plain-language title that describes the outcome rather than an
  ambiguous category such as `chore`, `misc`, or `wip`;
- why the change exists;
- exact base and head identity;
- scope and explicit exclusions;
- compatibility and migration effects;
- user-facing consistency impact;
- commands and results;
- release and rollback impact;
- unresolved exceptions or remaining work.

Each PR also has public-safe GitHub labels for traceability:

- `session:<slug>` identifies the bounded development session;
- `feature:<slug>` groups the durable product or engineering feature.

The same pair follows implementation, promotion, and required reconciliation PRs. A
shared promotion can carry several pairs when it aggregates work from multiple
sessions. These labels are informational only: they do not satisfy or change
checks, approvals, merge policy, release authority, deployment, activation, or
rollback. Internal session identifiers, local paths, user identities,
credentials, private runtime references, and production identifiers are never
used as public labels.

Plain-language wording and description presentation help contributors, but
are not source-quality or approval authority. Missing actual rationale,
source, compatibility, approval, or validation evidence still blocks its
dependent action. Legacy merge helpers continue to enforce their existing
presentation checks until a tested replacement is activated.

The lean `production-build` workflow does not validate title/body edits.
Version-4 markers also exclude mutable metadata from quality identity while
retaining exact head/base/merge and run binding. Legacy marker authority keeps
its original freshness and label-ledger checks. Metadata refresh may use
existing exact evidence, never manufacture a missing source transition.

Context-label setup reads the PR's labels first. If both informational context
labels are already present, it performs no GitHub mutation. Otherwise it
ensures and adds only the missing labels in one PR edit. An initial read
failure performs no blind mutation and retains the caller's warning or
strict-failure behavior. This prevents avoidable metadata churn; it does not
change origin approval or replace the trusted transition rules in
[[Quality Gates]]. The publisher's bounded pending queue prevents ordinary
metadata bursts from replacing a queued source-transition handler.

## Verification responsibilities

[[Quality Gates]] defines proportionate verification and independent
verification of changed trust/state boundaries. [[Agents]] explains optional
capabilities, evidence reuse, and direct transfers to the accountable owner.
These responsibilities do not require a conveyor, model quorum, recursive
review, mandatory UX handoff, or process-simplification round.

Every change records documentation impact; relevant canonical pages join the
complete candidate before source acceptance. User-facing changes retain
consistency evidence. The owner may request specialist or coordination help
for a concrete gap rather than a missing role token.

Source acceptance remains separate from runtime authorization and the selected
procedure's operational checks. The author cannot supply their own independent
verification, and no verdict replaces branch protection, exact-SHA validation,
origin/ownership checks, protected approval, physical single-writer locks and
fences, data integrity, compatible rollback/recovery, or observed health.

## Approval model

Approval is classified by origin:

- Copilot CLI-created and CLI-owned pull requests and protected operations,
  including downstream workflows whose ownership is proven by the canonical
  policy, progress through the bounded no-personal-prompt path after every technical,
  lineage, review, and exclusivity check passes;
- a human-originated pull request or protected operation remains personally
  approved for the exact current source and applicable effects;
- neither path can skip required tests, exact-SHA provenance, environment
  controls, genuine wait timers, first-attempt provenance, serialization,
  locks/fences, rollback readiness, or post-deployment validation.

Using a CLI command, sharing an actor identity, carrying a label, or appearing
in a recent-run list does not by itself prove ownership. A technical context
failure or uncertain authority is a blocker, not a request for personal
consent and not permission to adopt human-originated work.

The implementation uses private, one-operation authority records outside the
repository. Their payloads and state transitions are deliberately not
documented on the public wiki.

## Build and registry

- A push to the production branch starts the first-attempt production build.
- Service images are tied to the full source SHA.
- OCI-compatible images are published to public GHCR.
- Deployment references immutable digests.
- Registry validation proves repository linkage, image architecture, source
  provenance, and anonymous pull.
- Retention protects the current, candidate, and rollback generations before
  deleting older images.

When downstream provenance requires attempt one, a failed run remains failed
evidence. The correction creates a fresh exact candidate rather than
retroactively turning a rerun into the original trusted build.

**Common package publication preflight.** Before dispatch preparation and
again at the final pre-dispatch boundary, the dispatcher verifies the actual
protected environment: expected reviewer/self-review configuration and
current CLI reviewer eligibility, disabled administrator bypass, `master`-only
branch selection, and complete, consistent metadata confirming the required
environment secret's presence. Unreadable, missing, malformed, or inconsistent
metadata blocks dispatch. Secret presence is configuration evidence, not
proof of credential validity, package publication rights, or two-factor
authentication readiness. Registry authentication and publish-time checks
remain unchanged, as do exact-SHA/tarball binding and one-use, non-replay
safeguards. Package provenance also requires `repository.url` in
`common/package.json` to match the source repository named in the attestation;
`repository.directory` set to `common` identifies the package within the
monorepo.

## Infrastructure and data handoff

Before deployment, the release chain verifies:

- current infrastructure provenance and capacity;
- explicit, hash-covered upstream run and artifact identities before one-use
  authority, immediately before approval, and before workflow cloud access;
- the protected job's injected runtime mode still equals the dispatch-bound
  mode, with current-`master` checks before and after upstream validation;
- complete paginated artifact inventories, current first-attempt identity, and
  chronological GHCR build -> package validation -> k3s capacity lineage;
- exact bounded artifact contents, including package-validation evidence naming
  the exact build run it inspected and capacity evidence naming its candidate
  and upstream runs;
- current `master` identity;
- image digest availability;
- for k3s, candidate verification, infrastructure finalization,
  authority-bound native CRI preload, and aggregate diagnosis/checkpoint
  creation in that order;
- migration and schema compatibility;
- dry-run results;
- for non-dry-run k3s data maintenance, a root filesystem at or below the
  fixed 70 percent limit before database locking or maintenance begins;
  over-limit nodes stop before data mutation and use the bounded recovery
  described in [[Infrastructure]];
- required backfills and indexes;
- public-write fencing and writer quiescence when data mutation requires it;
- a matching pre-mutation rollback baseline;
- fixed-target data operators whose journal binds the exact preimage, target,
  source SHA, apply state, verification state, and rollback state;
- absence of competing production operations.

**Native final-data handoff.** Successful final-index data completion starts
the deployment receiver through a native workflow-completion event. Nonfinal
phases and unsuccessful producers skip the receiver. Its read-only resolver
authenticates the exact first-attempt data run, current source, complete v6
evidence and original build, infrastructure, checkpoint and recovery tuple.
CLI-owned receivers derive approval only from the exact consumed upstream
authority; locks, fences, lease budgets and protected gates remain in force.
Manual deployment remains supported. Activation, rollback and other deployment
consumers qualify native receivers against their original parent and consumed
inputs, including historical deployments after protected source advances.
Chained receivers require the deployment workflow to stay active at every
timing boundary; dispatched receivers keep the disabled-after-dispatch rule.
With ungated environments a dispatched run may already be in progress or
finished before materialization: in-progress exact runs are issued, and an
executed terminal run settles as spent (`issued`) rather than leaving a global
`claimed` fence, including across a later master under its recorded control.
For normal data phases, an ungated job waits for its own workflow to return to
`disabled_manually` before running the unchanged exclusivity guard. The
read-only wait has a fixed deadline, rejects unexpected identity/state or API
failure, and rechecks current source afterward. This prevents execution from
racing the dispatcher's external disablement; it grants no approval, retires
no authority, and cannot skip exclusivity or access production data.
Historical-source comparison recognizes only the complete reviewed wait block
through the existing exact-edit mechanism; frozen source hashes remain unchanged.
Recovery that qualifies this workflow variant must retain that exact reader support.

**Aggregated read-only preflight.** Failed-deploy resumes collect independent
baseline, fence, runtime-image and inherited-lock failures before producing
resume authority. Held-state fencing is checked after the image checks.
The existing baseline step writes resume authority only after the resume
preflight succeeds and baseline validation completes.
The existing baseline, released-activation and disk-checkpoint checks also
finish before one outcome barrier permits database lock mutation. An applicable
failed, cancelled, missing or skipped check cannot pass that barrier; only
explicitly inapplicable checks may be skipped. This reports independent mismatch
groups together without relaxing original owner, source, lease or checkpoint
predicates. Existing qualified expired-lock recovery remains distinct from
lease renewal or permission to take over another writer.

**Upstream artifact transport.** The retry contract is limited to the same
authenticated byte-read GET: at most three attempts, each with a
120-second subprocess timeout, and 1/2-second backoffs only before eligible retries.
The 363-second configured allowance excludes process overhead and is not a
whole-validator deadline. Only positively identified HTTP 500/502/503/504,
network timeout/reset, or subprocess timeout is retryable; permanent,
authentication, not-found, cancellation, unknown/ambiguous, content, and
provenance failures remain fail-closed. Failed-attempt bytes are discarded,
successful bytes still undergo existing validation, and diagnostics are fixed
and sanitized. Failure/retry messages retain classification, optional validated
HTTP status, attempt and disposition, and append fixed `request_kind`
(`artifact-zip`, `job-log`, `attempt-log-zip`, or `unrecognized`) and static
`diagnostic` observation fields. Unrecognized or conflicting signatures yield
`unclassified`; no raw diagnostic content is emitted. These fields describe
observations, not proven root causes, and never influence retry decisions.
Classification, permissions, retry eligibility, timeouts, backoff, cancellation
and binding checks are unchanged; successful byte reads remain silent.
These are transport retries, not protected-workflow reruns or
reuse of consumed authority, and do not establish that an unclassified failure
would recover.

Rollback-baseline deployment artifact reads use that same bounded transport and
ZIP validator, checking the published digest when present. Both unique required
members are validated before either is written; failed or partial reads cannot
publish baseline provenance. Existing run, retention and live-digest checks remain.

**Upstream JSON read batches.** Native batched `gh api` reads retry only
classifier-positive, unambiguous HTTP 500/502/503/504 or the classifier's exact
transient timeout/reset signatures, with at most three actual executions per
original index. A `None` outcome was never started, consumes no attempt, and is
resubmitted only when that wave also had an eligible retryable failure; every
non-`None` outcome is strictly decoded and every success is parsed immediately.
Later `native_window` waves contain only eligible failed and never-started
indices in original order, sleep the largest due per-index backoff of one or two
seconds, retry a paginated read as its whole original command, and discard failed
stdout. The unchanged four-child window and global native budget apply to every
execution, with `timeout=None` and no new diagnostics. Hard, ambiguous, content,
or evidence failures stop the batch through existing errors; singleton, proof,
artifact-download, and mutation reads do not gain these retries. After promotion,
collect a fresh proof bundle for the promoted source rather than reusing earlier
observations.

Failed-deploy native-input validation uses the exact attempt-one run-log archive
as its single primary byte source instead of a direct job-log request. Native
latest/attempt-one metadata, the complete paginated attempt-one job inventory,
and the exact unique `deploy` or `rollout` job remain authoritative. Archive and
artifact reads share bounded in-memory ZIP validation, retaining path, duplicate,
file-type, symlink, encryption, member-size and expansion checks; no filesystem
extraction or raw-log persistence/output is added. Selection requires exactly one
original root filename formed from an optional minus sign, ASCII digits, `_`,
the validated job name and `.txt`, across normal and legacy forms. There is no
preference, job-ID inference, nested-basename matching or fragment concatenation;
ambiguity fails closed. The selected whole-job bytes feed the unchanged parser.
There is no preliminary job-log request, fallback or extra read; eligible retries
use the same attempt-one archive endpoint. This substitution neither establishes
the original failure's cause nor guarantees future runner success.

**Release disk checkpoint authority.** Registry verification of all ten
immutable candidates is required, but does not establish k3s node CRI
residency. The existing finalization phase therefore finalizes infrastructure
before preloading those public immutable references through the authority-bound
native k3s CRI path, and runs aggregate diagnosis only after preload completes.
Neither registry verification nor successful preload is release authority:
checkpoint creation still requires the aggregate public-state contract.
Later revalidation distinguishes three contexts:

- **Public (default):** derives rollback references from the currently deployed
  generation under full public-snapshot validation; generation drift still
  blocks revalidation.
- **Held:** remains stable-only, using sealed rollback references without
  public workload, queue or HTTP collection.
- **Released-runtime:** is selected only for authenticated failed-deployment
  recovery after runtime release or reader-qualified released-activation
  recovery, not ordinary data execution.
  It collects and validates the same strict public snapshot, not a
  held snapshot, and requires all ten current service/image references,
  including Telemetry, to equal the already-bound, validated selected candidates.

Released-runtime recomputes candidate and original rollback residency from the
same fresh CRI evidence, using the original sealed rollback references; both
must exactly match their sealed collections, including resident IDs and
repository digests. Original checkpoint and baseline bytes, the Telemetry
restoration capsule, and the source/build/infrastructure tuple remain unchanged.
Missing original rollback residency remains a physical blocker; revalidation
does not pull, recreate or waive it. Candidate and rollback residency, lineage,
identity, checksums and kubelet checks remain mandatory at their applicable
boundaries.

The data workflow, wrapper and validator must ship at the same accepted source.
Older helpers reject the new profile without fallback; reversion restores the
old fail-closed limitation rather than granting release authority.

Protected k3s live-data and deployment windows retain the existing target SSH
key and known-host material until their read-only node disk revalidation is
finished. The existing unconditional cleanup removes that material and closes
access, including on failure. API-only callers keep the default early removal
after API forwarding is established. This caller-specific retention leaves
strict SSH checks, bounded sessions, disk thresholds, physical locks, immutable
source/checksum binding, and the normal release and rollback flow unchanged.

Checkpoint creation and all three revalidation contexts require independent,
fresh kubelet node-filesystem and raw-root byte measurements, each satisfying
`usedBytes * 100 <= capacityBytes * 70`. Equality passes; one byte over either
limit withholds eligibility. Revalidation also retains stable node/root/Mongo
identity, exact capacity equality and fresh filesystem cross-checks.

Newly collected release checkpoints additionally seal hashes of the root and
Mongo filesystem UUIDs and the Mongo volume identity. The read-only collector
cross-checks the mounted device against the managed attachment, and the wrapper
requires a current, writable, non-shareable attachment to the bound instance.
Revalidation requires every sealed identity to match; changed or missing UUIDs
or a different volume fail closed. Kernel device names may change after reboot
without changing those identities. Existing checkpoints remain valid under
their original identity contract and are never rewritten to invent new proof.
Failure to recapture volume identity after reclaim retains incomplete evidence
and cannot produce a release checkpoint.

The separate governed diagnosis path remains
available over the limit. During standalone finalization, candidate-verification
or candidacy-preload failure stops further preload work and removes candidate
and checkpoint evidence, while otherwise-valid finalized infrastructure
provenance remains available for governed diagnosis or reclaim. Authority,
access, infrastructure-finalization, and cleanup failures remain fatal.
[[Infrastructure]] describes the bounded preload behavior.

Journal headroom uses the distinct protected operation
`oci-k3s-disk-reclaim-journal`, fixed category `system-journal`, and empty image
IDs. It retains current-source, first-attempt build/infrastructure/diagnosis
bindings and the existing protected infrastructure environment. Both bound
diagnosis and fresh runtime evidence must prove `/var/log/journal` is a real
directory on the root filesystem and exceeds the fixed retained target of
512 MiB (536870912 bytes). Gross journal bytes smaller than the larger fresh
root/kubelet excess reject before mutation; this proves only impossibility,
never predicted recoverability. Broad log totals or legacy diagnosis lacking
journal evidence cannot grant journal authority.

After fresh validation and planning, the protected operation permits one journal
rotation and one archived-log cleanup limited to that persistent directory.
Deletion of archived persistent journals is irreversible; source or application
rollback cannot restore deleted archives. The retained target does not guarantee
an exact directory size or amount of recovered space. There is no path/size or
environment override, volatile-journal vacuum, retry, generic deletion, APT
cleanup, or CRI fallback. Rotation or cleanup failure skips preload but still
attempts post-runtime/capacity evidence and cannot produce a checkpoint. Journal
finalization requires a measured decrease from both bound and fresh journal
observations, no identity/workload/queue/public-state drift, and both
authoritative post-filesystem byte checks.

Public runtime v3 adds the strict seventh persistent-journal consumer; runtime
v1/v2 retain their six-consumer readers and held runtime v1 is unchanged.
Diagnosis v2, reclaim plan v1, reclaim v1, and checkpoint v1 keep their versions.
Checkpoint `reclaimCategory=system-journal` is valid only under the existing
`READY_RECLAIMED` rules; CRI remains checkpoint-ineligible.

When native APT cleanup or fixed journal mutation succeeds within a governed
first-attempt reclaim, the existing action immediately performs exactly one
service-sorted preload of the bound diagnosis candidate `imageRef` values before post-state capture and
finalization. It reuses the unchanged native, sequential, anonymous
`k3s crictl pull` behavior and exact raw-root 70-percent pre/post admission,
without retry, deletion, pruning, credentials, or an alternate client. Shared
preload logic does not change authority or thresholds.

Non-CRI finalization allows a newly added native CRI image ID only when exact
diagnosis candidate `imageRef` residency proves it uniquely. Any removal or
foreign addition fails, and an added ID receives no exception when residency
is ambiguous. Manifest and platform digests are not CRI image IDs. Status `20`
remains candidacy failure, so post-state and reclaim evidence are preserved and
a valid selected cleanup may still finish `RECLAIMED` and successful, but no
checkpoint is emitted and the reason is `candidate_preload`. A non-`20`
preload failure remains fatal after evidence capture where possible.
Standalone finalization preload and CRI reclaim remain unchanged, and CRI
reclaim cannot create the release checkpoint.

These outcomes do not grant checkpoint authority. Eligibility still
independently requires complete residency for all ten candidates and the
rollback generation, plus every existing byte, identity, lineage, public-state,
workload, queue, and health gate.

Every current live-data operation and normal or recovered deployment binds a
full `checkpoint_source_sha`, positive `disk_checkpoint_run_id`, canonical
checkpoint checksum, and disposition from the exact infrastructure producer.
Fresh phases require the checkpoint source to equal the approved SHA. A resume
may use an ancestor only after the pre-authority and workflow checks prove that
every descendant change is under `.github/`, `infra/`, or Markdown, candidate
images are exactly equivalent, and the original applied source, predecessor,
failed run, build, infrastructure, checkpoint, and data lineage all resolve
recursively. A later phase or deployment rejects any checkpoint source, run,
checksum, or disposition substitution.

Those identities do not all advance together. Build, infrastructure, and disk
checkpoint runs remain bound to the original `checkpoint_source_sha` and are
serialized unchanged into every successor v6 artifact. The current workflow
advances to the approved SHA, while the predecessor-v6, failed deployment, and
failed activation runs bind an explicit hash-covered `resume_source_sha`.
That source may be the approved SHA or the proven GitHub/infra/Markdown-only
ancestor; a newly produced byte-equivalent build or infrastructure run is not
interchangeable with the original.

The deploy consumer uses the validated `CHECKPOINT_SOURCE_SHA` for infrastructure
provenance and the live instance's source tag. Protected deployment health also
uses this authenticated infrastructure/image/checkpoint source as
`OCI_EXPECTED_SOURCE_SHA`, including an accepted ancestor source, without
changing exact health predicates or native, physical and disk checks.
Deployment, lock, and release provenance continue to use the current approved
control `SOURCE_SHA`; lock and fence checks remain unchanged. Callers that omit
the checkpoint source retain the existing equal-source behavior.

GHCR package validation names the deployed and last-known-good generations
by their image build source, not by the deploy run's head. After an ancestor
resume, the deploy run's head is a later `master` SHA whose provenance records
the original `build_run_id`. Validation accepts that deploy only when its head
descends from the build source, is an ancestor of the candidate, every
intervening change is under `.github/`, `infra/`, or Markdown, the provenance
names the same build run, and the deployed images byte-match that build.
Equal-source deploys keep the unchanged exact checks.

The journal extension adds one fixed cleanup category, its distinct protected
operation, and public runtime v3. It adds no workflow, release phase, threshold
change, credential path, or alternate image client. Because the checked-in
finalization and checkpoint source changed, rollout requires the normal focused
branch-to-`dev` and `dev`-to-`master` promotion followed by a fresh first-attempt
build at the exact current `master` SHA and a new downstream release-evidence
chain; the ancestor-resume allowance above does not authorize reuse for this
change.
Rollback is a separately reviewed forward correction or revert through the
same promotion path and must produce its own fresh exact-current-SHA chain; it
cannot revive removed candidate or checkpoint evidence. Application rollback
must retain control code compatible with runtime v3 and journal checkpoints,
as described in [[Infrastructure]]; evidence must not be relabeled to satisfy
older readers.

When `baseline_recovery_run_id` is nonzero, its hash-covered
`baseline_recovery_source_sha` is also mandatory before authority. The shared
fixed validator accepts only the exact successful cache-recovery or partial
rollback run and its safe, complete, checksum-bound repository artifact. It
recursively resolves the selected build and upstream build run, per-service
manifest and platform identities, first-attempt infrastructure provenance,
cache plan carrier and any distinct failed/cancelled plan origin, or the exact
failed partial-rollback state and Telemetry lineage. Partial recovery restores
only changed services in reverse producer rollout order; forward or otherwise
permuted plans are rejected. Run zero requires source `none`; internally
consistent but externally substituted recovery evidence is insufficient.

The upstream binding language remains declarative: it can select an expected
head SHA, expected `success`, one fixed disk-checkpoint validator, or one of
the three fixed failure-recovery profiles, plus one purpose-specific
successful-held-handoff continuation profile. It cannot carry arbitrary commands,
modules, plugins, or job expressions. Dispatcher and approver re-read the
authoritative protected-environment mode at prerequisite boundaries; the
protected workflow uses its immutable injected `OCI_RUNTIME_MODE`, binds it
through complete upstream validation, and verifies the physical runtime before transfer.

Failed deployment recovery is classified exactly. Provenance verification uses
step-local default workflow authentication without expanded permissions. The
existing retained-hold profile also admits a narrowly proven pre-runtime
provenance failure, or an exact-SHA admission failure of an ungated chained
receiver with all later steps skipped, with no deployment recovery artifact. Complete authenticated
native run/step, trusted workflow-blob, and dispatch evidence must bind the
original successful v6 handoff, build, infrastructure, checkpoint, and original
before-baseline. That baseline, not candidate images, governs this case:
current ingress fencing, seven-writer quiescence, all ten baseline images, and
baseline-consistent Auth, Client, and Telemetry health/state must be positively
verified. Lease expiry grants no live authority; lock transition requires
snapshot-bound own release and exact released-only acquisition. Ambiguity or
conflict stops with maintenance retained, without generic expired-lock reclaim,
expired-lock renewal, replay, force release, or writer restoration. This is an
additive mode within the existing operation, not a new workflow; existing
schema keys and post-runtime classifications remain unchanged. Rollout and rollback
require compatible control readers; older readers reject unsupported lineage
rather than relabeling evidence. A post-runtime retained hold still requires
successful maintenance re-entry and accepts only lock/fence release results
`skipped/skipped`, `failure/skipped`, or `success/failure`; the last case relies
on re-entry having reacquired the exact lock and re-held maintenance. A
released-runtime recovery requires its fixed failed-public-validation and
successful-release profile. Failed activation cleanup requires its fixed
pre-authority run evidence and sanitized acceptance user identity. Its
authority resolves the failed activation to the exact successful deployment
and that deployment's actual v6 handoff. An optional earlier failed deployment
is resolved separately through that handoff's resume authority rather than
being forced onto the successful deployment lineage. Because the successful
deployment released the earlier runtime hold, cleanup acquires a fresh exact
operation lock and then enters maintenance. Under that lock and maintenance
hold it idempotently demotes the exact retained account to `USER`, verifies
exactly one matching account, and removes only draft slips whose `_id`, user,
bet kind, status, board revision, and board fingerprint still match the
inspected documents. A role change, concurrent slip mutation, or cleanup-count
conflict blocks the resumed data phase. No profile widens normal success
authority.

The existing `oci-live-data-resume-deploy` route also admits one frozen
expired-handoff, before-takeover case: a genuinely successful data handoff's
1,800-second lease expired before the receiver's read-only verification, with
fence and writer hold retained, cleanup completed, and no receiver takeover,
renewal, image change, release or rehold executed. Qualification binds the full
historical source tree and executable closure, authenticated attempt-one and
latest records of the receiver's whole-run failure, complete ordered native
jobs and steps with required conditional cleanup outcomes, consistent complete
artifact inventory, and exact read-only expired-lease evidence. This does not
widen legacy cases or make expiry authority.

The same operation also recognizes the separately reviewed normal-apply
receiver source `43f4c83b35bac8e8c9d1421685f765dfbd0f6315`. Its exact source tree
and executable closure, successful resolver, complete three-job inventory,
read-only expiry boundary, cleanup and empty artifact inventory must match.
Within its native full-job log, inputs bind the exact provenance or admission
command group; adjacent steps sharing an API timestamp second cannot supply
another environment. Per-step log files are not required because GitHub can
compact completed logs to full-job files.
Its producer must be a successful ordinary `apply-slip-index` run with no
resume or failed-activation ancestry. Recovery preserves that producer's
authenticated before-baseline and applied-data root; neither a last-known-good
generation nor an activation failure can substitute for them. This adds no
generic expired-lock permission: the existing fresh physical-state checks,
history qualification, snapshot-bound own release and released-only
acquisition remain mandatory. Retain a reader supporting this qualification
through subsequent deployment, recovery and rollback.

Resume consumers bind the admission command to the immutable producer workflow's
exact validation step before selecting its native full-job environment group.
An adjacent step sharing the same API timestamp second cannot supply inputs.
Missing source commands, duplicate command markers and multiple matching groups
fail closed; historical unambiguous single-group inputs remain supported.
The emitted-v2 regression exercises the real resume log parser, not a substituted
native-input result.

Each fixed profile downloads and parses its exact artifacts; run metadata and
job conclusions alone are insufficient. ZIP paths and members must be safe and
complete, checksum manifests and baseline capture identity must match, and the
complete predecessor-v6, deployment, build, infrastructure, checkpoint, and
activation tuples must resolve without substitution. Post-runtime retained-hold
deployment recovery uses the checksum-sealed intent written before lock renewal
plus the post-rehold failure lineage.
For released-runtime or repeated retained-hold recovery after an authenticated
`live-betting-data-resume-v2` retained-hold data resume, baseline capture identity
follows the validated original applied-data root unless full native validation
authenticates a capture inherited from a qualified expired-handoff ancestor;
the immediate predecessor's evidence and ownership bindings remain distinct.

The expired-handoff case reuses the existing `live-betting-data-resume-v2`
before-takeover envelope; every consumer rederives the full native
qualification. The actual successful-data holder, failed receiver, fresh
authenticated capture and ancestral rollback root remain separately bound.
Only that qualification lets the local verifier check the authenticated
capture separately from the root; legacy equality, schema, source, checksum
and native guards remain unchanged.
Full internal native qualification can also resolve an envelope-free historical
holder's authenticated capture separately from its true applied root. Caller
context or a discriminator is never authority; without that context, legacy
resolution remains unchanged.

Post-runtime retained-owner admission derives the old owner from the
authenticated immediate predecessor, not the rollback root or whichever holder
is observed. Auth and Client must retain exact candidate images and serving-pod
digests; each quiesced writer must match its candidate or its own baseline.
After those checks, a late `verify-held` confirms configured and live ingress
fencing and all seven quiescent writers immediately before a fresh ownership
snapshot. Matching live and expired old leases use this same snapshot path,
with exact lock identity, UID, resource version, fencing generation, holder,
operation, source, acquisition and deadline metadata bound to the 10,800-second
retained lease contract. Expiry alone grants no authority. Pre-runtime and
fresh-handoff leases remain 1,800 seconds; the new-operation lease remains
14,400 seconds.

The qualified expired-handoff case requires fresh fencing and seven-writer
quiescence, a false kickoff flag, an absent activation lease, all ten exact
image/generation identities and supporting pods, original rollback CRI
residency and both 70-percent disk byte limits. Stable rereads must bind the
actual expired successful-data owner's lock UID, resource version, fencing
generation and unchanged 1,800-second handoff metadata.

For both retained-owner and qualified expired-handoff recovery, held-checkpoint
validation, both 70-percent byte guards and fresh production exclusivity precede
mutation. Confirmed snapshot-bound own release advances generation `g` to `g+1`
with an empty holder and exact `0` lease duration and deadline; released-only
acquisition must retain the same UID and exact released generation, assign the
new authorized owner/current control source, and confirm `g+2` followed by
ordinary live-lease verification under the unchanged 14,400-second lease. These
are two non-atomic compare-and-swap operations. Conflict, missing acknowledgement,
ambiguous generation or failed final verification stops recovery without new
data execution or a fresh handoff; an unacknowledged mutation may already have
changed ownership. Partial transitions require the existing deployment-safety
owner's exact-state assessment, not generic acquisition, reclaim, adoption,
retry, compensating mutation, expired renewal, handoff-lease extension or writer
restoration. The snapshot is conditionally
preserved in protected baseline evidence, not a successful-held-handoff journal
or new authority schema. A fresh complete v6 handoff still requires real data
execution and retains the 1,800-second lease. Prepare its exact receiving
deployment plan during that execution, but keep it non-issuable until actual
whole-run success, complete artifacts and readiness are proven. The reader,
workflow and local verifier ship together. Rollback must retain compatible
native qualification, ownership-snapshot and exact-generation
transfer behavior; expired-lease rejection or generic reclaim is not a recovery
strategy. Evidence compatibility never grants operation authority.

Failed-activation cleanup uses a separate
exact recovery-authority artifact rather than treating the workflow's larger
diagnostic evidence directory as that authority.

The single `oci-live-data-continue-held-handoff` operation uses the existing
data workflow, `apply-slip-index` phase and `oci-migration` environment.
Its `oci-successful-held-handoff-v1` profile, inputs and confirmation remain
unchanged; authenticated evidence, not a caller-selected mode, determines
which producer qualification applies.
Hash-covered `held_handoff_run_id` and `held_handoff_source_sha` identify the
actual successful held owner, separately from the original applied-data and
failed-deployment rollback root. Original root inputs and historical request
hashes retain their meanings; the successor uses corrected current-master
authority. Eligible CLI-owned gates retain existing automatic approval.
When the environment has no reviewer gate, the dispatcher proves held-handoff
ownership before dispatch from the exact CLI dispatch record, still `issued`
with no approval receipts, and a native run with no pending deployment or
review history; inside the workflow the ungated check can only confirm that no
review and no pending gate exist. A gated environment still requires the exact
CLI approval receipt. The dispatcher's competing-authority scan does not
re-qualify issued authority that expired before the held producer was created.
A failed `oci-production-deploy` receiver of the same held handoff (dispatched
or `workflow_run`, created after the held producer) does not block its
continuation when it provably stopped before runtime. Two equal complete native
observations must show an exact failed first attempt with no pending deployment
and the `oci-failed-deploy-retained-hold-v1` pre-runtime proof: admission or
provenance failed, every later step skipped except the always-run set, and zero
artifacts. Its native `data_run_id` must equal the held run. An ungated dispatched
receiver's still-`issued` authority qualifies only with no approvals, binding only
the held run, and native inputs equal to its record. The complete history scan
accepts such a receiver only before any successor cutoff and within source
ancestry. Any other receiver, including one that reached runtime, still blocks.
A failed continuation of the same held handoff (`oci-live-data-rollout`,
dispatched with `held_handoff_run_id` equal to the held run) likewise does not
block a continuation at a newer `master` SHA when it provably stopped in its
read-only admission step: two equal native observations of an exact failed
first attempt, no pending deployment, the workflow's own step list at the run's
SHA showing every step before admission succeeded, admission failed, every
later step skipped except the always-run upload and cleanup steps, and zero
artifacts. Its still-`issued` authority qualifies only with no approvals,
binding only the held run, and native inputs equal to its record. This applies
in expired-handoff recoveries too: the native outcome of the admission step
routes a failed live-data run, so a run that passed admission is history only
as that recovery's provenance-read failure. A
continuation that reached its lock, provenance or runtime still blocks.
Native GitHub reads in the upstream-binding validator report the HTTP status
on failure and wait for GitHub's rate-limit reset (primary) or one minute
(secondary) before retrying a response GitHub marks as rate limited, within a
3,900-second budget. A bare 403/429 without a rate-limit message still fails
closed. Single reads (including the quota-managed held-history proof reads)
retry a strictly classified transient failure (a single-line 500/502/503/504 or
network timeout) up to three attempts, 1 and 2 seconds apart, like batch reads;
every other failure still fails closed on the first attempt.
The current-source held-producer reader expects the legacy accounting preflight
to be skipped and fails closed unless the reviewed workflow restricts that step
to the `reconcile-risk-accounting` phase.
This operation and the qualified expired-handoff path within
`oci-live-data-resume-deploy` pass the exact verified bound successor into
post-bind upstream revalidation during fresh materialization and both resume
paths, bound approval, and runtime preflight. Preparation and pre-call validation
exclude no successor; the shared reader reauthenticates that exact native run
and its preflight cutoff. Neither ambient caller identity nor an earlier
cancelled run can substitute for the bound own run. Earlier cancelled attempts
remain in complete history and require their separate, double-observed native
no-execution proof against a frozen reviewed workflow source. These caller and
source-profile capabilities ship together; rollback retains them or fails closed.

Three separate frozen, exact, read-only no-domain-mutation profiles authenticate
distinct historical records. `oci-failed-continue-held-handoff-no-domain-mutation-v1`
covers the prior pre-transfer protected-read failure; it proves that temporary
access closed and treats artifact expiry as a hard stop rather than claiming
zero external activity. `oci-failed-continue-held-handoff-clean-reader-v1`
covers the later first-attempt preflight validation failure, before provider
access or domain mutation.
`oci-failed-continue-held-handoff-pre-cas-no-domain-mutation-v1` authenticates
one fixed reviewed run as an executed first attempt that completed read-only
provider/runtime checks and rollback capture, then failed before lock
compare-and-swap or domain mutation.

The clean-reader profile qualifies only when two independently collected
complete observations agree exactly. It binds the exact failed-step boundary
and every required skip outcome, an empty pending inventory, complete paginated
zero-artifact count and list plus both always-run uploads' no-file diagnostics,
and the source, inputs, lineage, and complete logs. The record must finish
strictly before the successor cutoff, and the logs may contain no
domain-mutation or deployment markers. Missing, incomplete, or drifting
evidence fails closed.

The pre-CAS profile requires two fresh, complete, uncached collections of its
selected transitive artifact inventories at each existing preparation and
pre-dispatch/CAS validation boundary. This includes positive count-and-list
proof for one historical run with zero artifacts. Exact descriptors include
`expires_at`; a missing, expired, replaced or copied artifact, an earlier or
later expiry, or count/list, ownership, digest or content drift blocks. The
deadline comes only from the immutable selected descriptors and has the current
hard upper bound `2026-11-06T05:36:55Z`. Equality or a later time blocks, and a
provider retention refresh cannot extend authority.

The shared validator's seven-field held-resume result now includes its
already-validated `failed_deploy_run_id`; the unchanged workflow continues to
compare the complete tuple before transfer. A later fresh request changes only
`controlSha`, `subjectSha`, and `inputs.approved_sha`; the historical tuple
remains fixed.

Dynamic authority imports are bytecode-safe inside the history validator and
in the evidence verifier, so validation does not dirty a writable Linux
checkout. The internal loader disables bytecode writing while modules are
constructed and executed, then restores the prior interpreter setting; the
short-lived verifier enables the same protection before its imports. Genuine
tracked, untracked, `__pycache__`, `.pyc`, or `.pyo` dirt still rejects.

None of the three profiles grants dispatch, approval, lock, mutation,
deployment, activation, rollback, or generic failure authority. The historical
failed runs remain terminal and are never rerunnable; unrelated failures keep
the existing expired-receiver route. Frozen routing remains scoped to the
historical owner tuple for which each profile was reviewed. When a later run
becomes the physical held owner, the same records are not rebound to the
specialized profiles. They count as ordinary completed pre-window history only
when their complete identity, source branch, and chronology match exactly.
Identity or branch drift, equality with the history-window boundary, and
in-window placement fail closed before branch-based skipping. The original
owner still requires the complete frozen set, and a specialized-profile
rejection cannot fall through to generic handling.

Recursive validation keeps the historical subject and executing reader roles
distinct. The nested historical subject continues to bind the original request
and approved source, lineage and evidence, successor relations, and historical
ancestry. An in-memory command/worker context identifies the exact current
reader only for its helper collection, returned-control equality, and separate
ancestry check; bounded copied history-proof work retains that context without
serializing it. Each frozen profile proves its control is an ancestor of the
historical subject and, when the current reader differs, separately of that
reader before native evidence collection. The later run remains the physical
owner; its historical predecessor is not restored as owner.

That fixed reviewed run is immutable executed history and has no generic
fallback: it must not be deleted, excluded, or treated as zero execution, and
it is not eligible for zero-execution retirement. Forward recovery still
requires a fresh first-attempt continuation from clean exact current `master`,
with every physical-state, lease, fence, compare-and-swap, and timing check
unchanged.
There is no new proof carrier or serialized field, and authority, schemas,
operation inputs, workflow, dispatcher, timing, retention, locks, fences, and
mutation behavior are unchanged. This is forward-only reader/profile behavior.
Rollback to a reader without owner-scoped routing, current-reader separation,
the third profile, and the deadline contract is prohibited; retain all three
exact profiles and bytecode-safe loading or use a reviewed forward correction.

An ancestor's expired-receiver classification is historical provenance, not
current held-transfer authority. The original applied root, authenticated baseline
capture and actual held owner remain distinct. Current continuation must use its
own fully qualified held-owner evidence, not an inherited expired-resume
classification; native baseline-source validation remains bound to the
authenticated capture.

Before intent/approval and in workflow preflight, historical qualification
retains only the frozen reviewed producer's packaging omission, including
missing `resume-images.tsv`, with unchanged source pins and native step slots
1–37, 74 and 75. A separate current-producer qualification requires complete
checksummed v6 packaging, authenticated executed source/tree closure, complete
native chronology and final renewal, whole first-attempt success, and positive
proof that no receiver took ownership. Its `resume-images.tsv` bytes must match
the authenticated runtime-image checksum. Malformed current evidence cannot
fall back to the historical omission.

Both qualifications retain held-work proof, safe complete artifact inventory,
full checksum coverage, provenance, schema, journal, reports and the original
root evidence. The recorded image hash must match the independently validated
original build manifest; no historical artifact is reconstructed or made
deployable. Complete bounded, paginated native history must exclude intervening
deployments or incompatible transitions. Completed lineage retains its
authenticated successor's native admission cutoff; later legitimate receivers
cannot invalidate that historical interval. Current admission with no successor
or an unfinished successor still scans full current history and authenticates
consumed-owner authority. Missing records never prove
absence; incomplete inventories, unresolved authority or dispatch, reruns and
unexplained history block admission. Current receiver absence and production
exclusivity must be freshly established at dispatch, materialization, the
route-specific approval proof and immediately before physical transfer; only
the exact authenticated owned successor may be excluded. Observation uses one
fixed `approval-1` proof before `ELIGIBLE` or `WAIT`. An initially actionable
automatic approval instead uses one fixed `approval-3` proof after its durable
claim and before final mutable checks and POST. Physical transfer reuses the
initial same-job authenticated history result while refreshing mutable
control, runtime and CAS evidence; it performs no second historical provider
read.

Validation may reuse verified immutable artifact ZIP, exact source and bounded
raw Git commit-object bytes, never admission or ancestry verdicts or mutable
observations. The local CLI path may also seal the lossless raw GitHub responses
for the two complete observations of terminal cancelled/unstarted history rows.
That bundle is bound to the exact repository, operation, control commit, canonical
inputs, request key, policy, validator, shared helper and protected-workflow
inventory. Later dispatch, materialization and approval boundaries verify the
bundle, reparse the raw bodies and rerun the existing semantic validators rather
than downloading the same immutable row leaves again. Post-provider preflight
requires the exact receiver record before any binding API read; a retained prepared
intent must match, while the canonical ordinary record-only post-bind state remains
valid. Dispatch writes a context-only sentinel for every direct or conditional
held-history profile before binding reads. Ordinary resume branches retain only this
marker, including the dispatcher's own post-claim revalidation; any history
collection after the claim still requires the sealed bundle. A branch that qualifies for held-history reuse must also have the full sealed
bundle. Because both paths include the validator digest, a changed validator rejects
before any binding API read. Native GitHub Actions validation remains an independent
full live collection.
Current source and workflow/policy identity and state, authority state,
pending gates, exclusivity, receiver/runtime snapshots and CAS evidence are
refreshed at their mutation-relevant boundaries. Provider run status/attempt,
complete artifact inventory, ownership and expiry are freshly validated at
dispatch, materialization and the route-specific approval proof.
Physical transfer reuses that initial same-job authenticated history result
while refreshing mutable control, exclusivity, receiver/runtime and CAS
evidence immediately before mutation. After serial input checks, binding
coordinators remain `min(4, original_binding_count)`.
Each authentic native `gh` read window allows at most four children under one
shared `min(16, 4 * original_binding_count)` budget across JSON, paginated and
binary reads, including every retry attempt. Existing independent workflow-history
and one-run state batching is preserved. One command-global four-worker executor
owns at most four reserved, queued or running offloads in total, only for
nonrecursive cancelled/unstarted and unmaterialized row proofs. Unavailable
nonblocking admission uses the same complete proof inline in its binding
coordinator. Helper initialization stays serial and lazy; proofs receive fixed,
explicit inputs and contexts. Recursive, dependency and owner qualifications
retain serial collection barriers. Unmaterialized proofs keep opening checks,
required leaves/history/raw validation and pure proof before closing rereads,
with no extra reads after failure. Cancelled proofs complete the full first
observation, including proof, before the fresh second observation and equality
comparison. Proof workers cannot enumerate workflow history, recurse, submit
or await futures. An atomic collection failure latch stops new row admission;
all admitted work joins on every path, preserving the earliest original-row-order
failure without ordinary row errors cancelling other bindings.
Ownership precedes submission: ambiguity retains its reservation and original
failure and disables offloads without cancelling other bindings' full inline
proofs; all acknowledged work must finish naturally, awaited outside all locks,
before shutdown may discard unstarted ambiguous work, followed by verified
cleanup or atomic late-entry-safe retirement and exactly-once release.
Main-thread interruption requests cancellation before pool joins; all native
children are drained and reaped, with permits restored before exit. All binding
results join before complete-map chronology, dependency checks or acceptance.
Each approval route has one fresh proof process. Observation runs fixed
`approval-1` before `ELIGIBLE` or `WAIT`; an initially actionable automatic
approval skips that observation proof and fixed `approval-2`, persists its
exact claim, then runs fixed `approval-3` before final mutable checks and POST.
At that route-specific proof, the validator freshly enumerates complete
protected-workflow history, brackets the replay with workflow identity/state
observations, recomputes raw ancestry, and validates any row first visible at
or after the inclusive bundle watermark from live responses. The first
complete prefix and inclusive watermark are immutable: later rows are never
appended or reused and therefore remain live at materialization and the
route-specific approval proof. Local dispatch may seal this non-authorizing prefix after exact
producer identity while the producer is still nonterminal, before returning the
ordinary readiness rejection. A kernel-backed per-request collector lock prevents
duplicate local processes from repeating the cold scan and releases automatically
if its process dies. Dirty publication additionally holds the canonical repository
claim lock and rechecks that no prepared intent, ordinary intent or authority record
became active during collection, including across validator versions. Every
cancelled row must retain the same workflow ID authenticated by the opening and
closing workflow brackets. A missing or changed sealed row, older insertion,
duplicate, malformed inventory, expired/corrupt bundle, identity mismatch or quota
shortfall fails before provider mutation. Neither materialization nor approval
recollects a missing bundle after provider dispatch. Manual history pagination seeds
one atomic request ledger from coherent required-response `Date`, core `Limit`,
`Remaining`, `Used`, `Reset` and `Resource` headers. The ledger reserves inventory
pages, both workflow brackets and terminal leaves plus margin before launching them,
tracks the lowest observed remaining value and never uses `/rate_limit`. The
monotonic time captured before each request launch combines with trusted response
`Date` to produce a non-extendable absolute proof deadline, checked again after
receiver timing and immediately before every result, baseline, history or success
output. Transport, credentials, freshness, current-clock, ownership,
compare-and-swap, fence, data and baseline safeguards are unchanged. Resource caps
prove no timing bound or operational readiness; stage values remain unchanged. This
adds no workflow, authority schema or bypass.

Older nonterminal records remain counted and untouched. Only records last
updated strictly before the held handoff's creation may use the existing
unmaterialized-run proof from the trusted current checkout: fresh complete
native identity, a never-transitioned queued first attempt, empty jobs, pending
gates, approvals and artifacts, strict ancestry and historical workflow guards.
Neither queued status nor the required minimum age alone is authority. This
history-only proof may validate an active workflow; it neither enables the
workflow nor grants dispatch, approval or current exclusivity. Current serialized
admission and disabled-workflow safeguards remain independent and unchanged.

For the cancelled and unmaterialized held-history ancestry readers, proof uses
complete authenticated raw Git commit objects at exact endpoints authenticated
by fresh native history checks. Git is an untrusted enumerator: replacements are
disabled and full history is required. Every use reauthenticates object type,
exact size and SHA-1, parses ordered parents, proves complete parent closure,
and recomputes endpoint reachability, strict ancestry and the full
target-minus-base set. Incomplete history, missing parents or exhausted bounds
fail closed rather than truncate. Converted readers have no raw-to-API fallback;
genuine legacy GitHub dictionary callers retain their unchanged validation
branch. Reader and shared helper must ship together at the same exact source
SHA. This changes no wire profile, schema, lease, timer, compare-and-swap,
freshness, history or concurrency rule.

A separate history-only case admits an otherwise blocking post-held terminal
`apply-slip-index` data run only when two complete authenticated native
collections agree without drift on non-execution. Exact repository, workflow,
source, `master` branch and phase title, source-workflow guards and content hash,
and complete ancestry proof are mandatory. Both latest-run and attempt-one
records must show a completed, cancelled first attempt. The complete job
inventory must contain exactly one cancelled `rollout` job with a positive
native identity, an explicitly unassigned runner and explicitly empty steps;
pending gates, approvals and artifacts must also be empty with complete
inventories. Endpoint-local chronology must hold. A pre-cutoff run may finish
cancellation after the immutable successor cutoff only when that complete native
proof still establishes non-execution. The row remains counted and untouched;
other post-held transitions still block. This portable proof
establishes only native non-execution, not request ownership, inputs or canonical
retirement, and requires no private dispatcher authority records. It grants no
current exclusivity, approval, adoption or lease authority. The older pre-held
unmaterialized-run eligibility rules remain unchanged.

The existing receiver-absence validator treats an older issued record only as
read-only historical evidence, never as consumed or retired authority. This
requires an unchanged, valid record with no in-flight approval, source-bound
policy, workflow and input-hash validation, matching native latest/first-attempt
identity, complete terminal jobs, run and job completion strictly before the
held producer began, no pending gates, and two consistent fresh collections.
Latest and first-attempt run timestamps, and the creation, start and completion
ordering of runs and jobs, may differ only by GitHub's one-second rounding; job
completion is still compared exactly with the run end, and run and job
completion exactly with the held producer.
Its transport must not bind the held producer or successor; only the same
fully bound intent may share the qualification. Independent unresolved intents,
claimed or in-flight records, and any record that fails qualification remain
blocking. No ownership or approval is retrofitted, and this grants no active-run
exclusivity or unmaterialized-run exception.

Physical admission uses the actual held owner, not the root tuple: a fresh
baseline, verified fence, seven quiescent writers, exact images and supporting
state, held checkpoint and fresh owner/source-bound lock snapshot are required.
Immediately before transfer, reobserve the exact holder/source, lock identity
and generation, lease, fence, dark state, writer quiescence, disk/residency and
original rollback baseline. The historical failed receiver, current physical
producer, fresh capture/successor and original applied root stay distinct;
neither a fresh capture nor newer application build replaces the original
build, infrastructure, checkpoint, image or rollback tuple.

Retained restoration keeps the existing application-scope guard: control-source
changes are limited to GitHub configuration, infrastructure and Markdown while
the original application images and release tuple remain authoritative. A fresh
capture does not deliver newer application or UI changes, even if already
reviewed. Keep that delivery separate from recovery, staging an ordinary forward
application release after restoration with a fresh exact-current-`master` build
and matching infrastructure, checkpoint, data and deployment evidence. This adds
no workflow or exception to recovery admission.

Strict snapshot-bound own release and released-only acquisition retain the
same UID and exact released generation, even for an expired lease; expiry
grants no authority. These two compare-and-swap transitions are not atomic.
Partial or ambiguous failure retains maintenance, fencing and dark state,
records confirmed and unconfirmed stages in the existing transfer journal, and
permits no blind replay, fallback, writer restoration or false successful handoff.
Success requires real new `apply-slip-index` execution and complete validation
under the successor lock, never skipping work because the prior phase succeeded.

An expired retained producer may supply authenticated evidence for a new
authorized operation and capture; it is not itself a live receiver handoff.
The new operation must perform real data execution. For legacy v2/v3 profiles,
its own final native renewal starts a new, unchanged 1,800-second handoff clock.
This does not revive or extend the old producer's lease. Artifact upload,
dispatch and approval cannot reset the new deadline either. The separate
10,800-second retained/deployment operation duration is not a handoff extension.

The receiving deployment for a fresh continuation handoff budgets unfinished
work with source-defined stage allowances against that handoff's authentic
native deadline. Before starting a timed
handoff, require supported whole renewal-to-renewal timing under the selected
profile. Legacy v2/v3 retains its literal 1,200-second execution, 600-second
reserve and 1,800-second lease.

The `live-betting-data-resume-v4` profile retains exactly the v3 keys and its
original contract. Historical v2, v3 and v4 evidence is never reinterpreted,
extended or re-emitted as v5. Fresh executions of the existing
successful-held continuation branch now emit `live-betting-data-resume-v5`,
with the same authority key set and a fresh 7,200-second physical lease.
Selection is fixed by authenticated executed source, not a new input, toggle,
operation, workflow or gate. Source, schema and native renewal duration must
agree. Each predecessor is validated under its own profile: a v5 continuation
may authenticate a v4 predecessor under that predecessor's v4 contract, but
only the fresh successor execution emits v5 and starts the new v5 lease. No
existing artifact, authority or lease is converted or extended.

| Stage policy ceiling (seconds) | Legacy v2/v3 | v4 | v5 |
| --- | ---: | ---: | ---: |
| Packaging | 120 | 120 | 300 |
| Admission | 180 | 600 | 1,500 |
| Queue/materialization allowance | 120 | 120 | 300 |
| Approval, including one route-specific fresh validation | 240 | 1,200 | 2,400 |
| Independent native validation | 180 | 480 | 1,200 |
| Startup/snapshot | 240 | 360 | 600 |
| Verification through actual receiver renewal | 120 | 120 | 300 |
| Execution total | 1,200 | 3,000 | 6,600 |
| Reserve | 600 | 600 | 600 |
| Handoff lease | 1,800 | 3,600 | 7,200 |

These are policy ceilings, not empirical completion bounds or operational
approval. The clock starts at the new producer's authentic final owner-bound
renewal, derived from its native deadline minus the selected duration, never
dispatch or upload. Preparation and physical transfer before that renewal are
not free work: qualify their costs separately. Normal operation and receiving
deployment durations remain 14,400 and 10,800 seconds respectively. Only after
all validations pass does the receiver renew the exact transferred lock to the
existing 10,800-second deployment lease.

At dispatch, materialization, the route-specific approval proof and native
receiving boundaries, remaining time
must be strictly greater than the unfinished-path bound plus that reserve.
The bound shrinks only as this fresh receiving path advances; it is not an
admission deadline for the expired producer used as retained evidence.
For v4 and v5, that bound is the unused authenticated current-phase allocation
plus the full allowances for every future phase. Unknown or inconsistent phase
evidence, invalid (negative or non-finite) chronology and reserve equality
reject. A stage that ran past its allowance is tolerated: it only consumes
physical lease time, an overrunning current phase counts zero unused
allocation, and the remaining time must still exceed the unfinished-path bound
plus reserve. Legacy actual renewal still requires whole renewal-to-renewal
time within 1,200 seconds. A deployment chained from a legacy data run (no or
v2 resume authority) reports the `native-final-data-1800` profile and renews
under that same legacy 1,800/1,200 contract. No approval-ordinal tail credits apply.
Completed admission is checked and removed when receiver creation is
authenticated. Before native job start, elapsed pre-start time consumes the
approval allocation while the full future queue allowance remains reserved;
these are not one combined allocation. Native validation retains its unused
profile allocation plus the selected startup/snapshot and renewal allocations.
Startup progress may use only existing authenticated job observations,
retaining the unused selected startup/snapshot allocation plus renewal; no new
startup read or checkpoint is added. Verification-step entry checks and removes
completed startup. Timing-prefix calls, verification and actual renewal then
consume the selected renewal allocation; actual renewal checks the phase end
and strictly more than 600 seconds of reserve using full clock precision.

Packaging and whole-run success, admission, queue/materialization, approval,
native validation/startup/snapshot, and actual receiver verification and
exact-owner renewal are included. All five full native validations remain: two
dispatch-admission checks, one materialization check, one route-specific
approval proof and one independent receiver validation, plus two direct timing
prefixes. Complete positive-cost, source-bound pre-arm qualification must also
cover shell, control, POST and provider costs before the new continuation is
armed. No caller cache or proof elision substitutes for those checks.
Renewal has no acquire fallback, and its acknowledgement and live lock must
confirm the exact owner, source, generation
and operation duration before acceptance. Configured ceilings, fixtures or a
successful dispatch request do not prove production timing, timely takeover
or service restoration; unsupported timing withholds operational readiness.
The separate expired-handoff and fenced rollback routes still require their
genuinely qualifying failed receiver; no receiver may be fabricated or
substituted to obtain recovery eligibility.
The existing exact source, schema, native-renewal, lock, fence, history,
provenance and approval checks remain unchanged; v5 adds no workflow, input,
gate or bypass. Producer, native authenticator, receiver, evidence verifier and
CLI readers must support v5 before the first v5 emission. They may promote
together in one pull request, provided promotion itself emits no v5; verify that
compatible non-emitting control-plane baseline before a later explicit governed
continuation. Older readers reject v5 fail-closed rather than reinterpret it.
After v5 evidence exists, rollback to readers without v5 support is prohibited,
including during application-image rollback. Rollback must preserve historical
v2-v4 interpretation, emitted v5 evidence, original-root rollback and strict
transfer semantics; fail-closed rejection by an older reader is not recovery
authority.

**Final data-handoff baseline admission.** Only `apply-slip-index` adds this
operation-specific check at the actual selected fresh or imported baseline.
Canonical checksum/provenance validation runs first, then retained-Telemetry
eligibility, before baseline digest export, capacity checks, this invocation's
operation lock, or maintenance entry. A retained profile requires exactly one
checksum-bound Telemetry deployment row with desired replicas `1`. A qualified
historical nine-application absent profile retains its existing
positive-absence and provenance requirements.

Normal and recovery-authorized fresh paths and both authorized
maintenance-resume variants use the selected baseline; imports are not
recaptured.
Recovery prevalidation shares the check while retaining the planner's complete
local assertion as defense in depth. Generic capture and validation, ordinary
backfills, dry-run and artifact-only validation remain unchanged, as does the
seven-writer set.

Rejection at this admission check performs no new lock acquisition, transfer,
renewal or release and no runtime restoration; inherited holds stay untouched.
It is not proof that no prior lock exists or that availability was restored.
This is necessary profile compatibility, not universal rollback authority,
proof of data reversibility, or a guarantee of recovery from every failure.
It introduces no automatic scaling, repair, replay, reset or admission bypass.

**Pending fixed Backoffice cleanup.** The protected live-data chain adds one
fixed-boundary Backoffice projection cleanup without creating a separate
production path:

1. `dry-run` performs the existing fixed-reschedule preflight, then the
   Backoffice cleanup preflight, before the compatibility-backfill and Slip
   index preflights;
2. `apply-backfills` completes and verifies the existing fixed reschedule, then
   runs the Backoffice cleanup in preflight mode only;
3. `apply-slip-index` first reverifies the fixed reschedule, completes the
   existing backfill and index work, then runs cleanup preflight, apply, and
   verify. Cleanup apply is the last fenced database mutation.

Production execution is permitted only through the protected workflow at the
exact current `master` SHA. Every phase stops if the existing reschedule is not
safely applied, completed, or resumable; the cleanup cannot skip or replace
that prerequisite. No production workflow has been dispatched for this
change.

Mutating phases quiesce the seven writers: Backoffice, Bet, Event, Gamemaster,
Moderation, Resulting, and Slip. Backoffice quiesces first so its projection
cannot race the cleanup and restores last. Auth and Client remain served as
readers, while `/api/backoffice` is expected to return fenced `503` responses
during mutation. The final phase retains the established write fence and
database-lock handoff for deployment.

Once `apply-slip-index` has entered maintenance, that safety boundary remains
in place regardless of how the phase ends. Success transfers it to deployment;
failure, cancellation, or handoff-evidence failure re-establishes seven-writer
quiescence and retains the shared database lock instead of restoring the prior
runtime. Recovery at the same exact source can re-enter and verify an
already-applied cleanup without expanding its fixed target set. A retained
hold is a safe unavailable state, not evidence that production execution
occurred or authority to begin another operation.

New sanitized evidence uses `live-betting-v6`. It preserves the v5 cleanup
contract and adds the four bound checkpoint fields:
`checkpoint_source_sha`, `disk_checkpoint_run_id`,
`disk_checkpoint_sha256`, and `disk_checkpoint_disposition`. Provenance,
journal, final schema, resume authority, deployment provenance, and activation
lineage carry those values unchanged. The verifier keeps the literal
historical meanings and exact key sets of `live-betting-v1` through `v5`, but
those generations are inspection and rollback evidence only; current
successors and deployments require v6. The cleanup command still has no
rollback phase, so release rollback continues to use the protected baseline,
fence, lock, and recovery model described below.

Earlier successful-held-handoff evidence uses `live-betting-data-resume-v3`
alongside v6 evidence, distinguishing the original root, previous held owner and
new successor. `held_handoff_evidence_sha256` binds the actual prior checksum-manifest
bytes; ownership-transition and cutoff evidence join the new checksummed bundle.
The producer copies the actual validated `IMAGE_PROVENANCE_FILE` bytes into
`resume-images.tsv`, verifies their authority-bound hash and includes the file
in `SHA256SUMS`. Normal deployment accepts only the new complete artifact and
successor holder; existing v1/v2 semantics and strict missing-file rejection
remain unchanged. Promote compatible v3 readers and writer together. After v3
emission, rollback must retain v3, exact native cleanup-slot numbering and
semantic pre-handoff history validation, alongside all historical profiles and
endpoint-local chronology. Once a continuation depends on bound own-run context
or portable native non-execution history, rollback must also retain both
capabilities. Otherwise use reviewed forward correction, never rewrite old
proof.
Frozen retirement profiles are not extended for this continuation.

Fresh and released-runtime data paths complete static, checkpoint, predecessor,
baseline, and read-only access validation, then perform a fresh public
checkpoint revalidation as the final read-only action immediately before
acquiring the lock or entering maintenance; no capture or other operation may
intervene. A retained
hold first validates its exact recovery profile, verifies the inherited hold
read-only, and completes a stable held checkpoint revalidation before any new
lock action. There is no post-data held checkpoint check and no new
failed-final-data state.

Held collection is stable-only: raw bytes, root/Mongo mount and node/runtime
identity, and immutable candidate/rollback residency. It performs no HTTP,
RabbitMQ/rabbitmqctl, queue, pod, Deployment, or mutable workload-health
query, so deliberate application quiescence does not invalidate the snapshot.
Public revalidation additionally derives rollback residency from the fresh
Deployment image generation; a different valid resident generation is drift.
Held revalidation instead uses the sealed rollback list because Deployment
inspection is forbidden.

Deployment validates policy, build, infrastructure, final-v6, checkpoint, and
recovery bindings before read-only runtime access. It then verifies the exact
maintenance fence and transferred lock, validates the rollback baseline,
revalidates the held checkpoint, and renews that exact lock without an initial
acquire fallback. Only then may it deploy and run protected health. A second
fresh held revalidation repeats exact byte, mount, candidate, and rollback
checks before release; one byte above 70 percent blocks release. The lock is
released before the fence. Existing failure handling may re-establish the hold
and reacquire the exact lock only on its bounded post-failure path.

Public smoke validation requires a visible, accessible home-brand link named
exactly `BetStan` (legacy text) or `BetStan home` (current image alternative
text). This compatibility does not relax navigation, authentication or
Backoffice checks, or the requirement that all required release validations
pass.

If an already-dispatched but unissued operation loses a prerequisite, its
exact request and run remain serialized until bounded, reviewed recovery proves
the exact source identity safe to retire. Ambiguity, partial execution, or
provenance drift remains a blocker. Recovery preserves one-use authority
evidence and cannot grant new dispatch, approval, or mutation authority or
bypass protected approval.

Repository-global exclusivity prevents incomplete evidence from being silently
replaced while active production work remains fenced. Before provider mutation,
the active job revalidates the exact source, runtime mode, upstream provenance,
approval authority, and exclusivity. Any failure stops before mutation without
weakening the protected evidence.

Two frozen, policy-resolved workflows -- the live-data handoff and live-betting
activation -- share one narrowly allowlisted transition proof for disabled
history that is fully unmaterialized. Only these two workflows can ever become
candidates through this path; every other workflow and operation keeps its
default classification and blocking rules unchanged. Before external
enablement, the dispatcher seals the complete evidence-derived candidate set
for the request's own resolved workflow in a repository-global prepared intent
that blocks every competing protected request. After enablement it re-collects
the complete production inventory twice, requires the same workflow identity
and evidence with no other active work, and atomically crosses into the
existing ambiguous dispatch state immediately before the provider call. The
transition never names, excludes, cancels, or deletes historical runs, and it
does not weaken the default rule that active work on either workflow blocks.
A prepared intent may be discarded only while its own workflow remains
disabled; after the dispatch boundary, exact capture recovery is required, and
issued or consumed authority remains one-use. Newly created prepared intents
have an exact 1,800-second half-open lifetime: creation is included, while
equality with expiry fails. Current v2 readers accept only exact 900-second
historical seals and exact 1,800-second new seals. A historical 900-second
cutoff is never renewed, extended, or reinterpreted under the longer lifetime.
An expired, otherwise untouched preparation may be discarded only through the
canonical disabled-state discard before the provider boundary; expiry grants
no dispatch authority. Once a 1,800-second generation is dispatching, bound,
or spent, rollback must retain exact 900- and 1,800-second reader compatibility
and keep current-reader helper pins separate from frozen historical helper
pins, or use a reviewed forward correction.

If the exact bound run is subsequently validated as terminal and jobless and
its authority is retired, a fresh preparation may create a new generation for
the same request. For only these two workflows,
`copilot-cli-dispatch-stan.sh <request-file> --retire-zero-execution` derives
that run ID from the exact bound preparation and cannot select another run. It
may retire consumed authority only when the retained same-run approval is
valid, no approval is in flight, and all preserved request, source, and
workflow evidence still agrees, historical control remains valid, and the
immutable workflow is first-attempt-only. Two canonically identical, complete
terminal observations must show that every attempt performed zero execution:
attempt one was non-successful, later attempts were skipped, no runner or steps
were assigned, and no artifacts or pending approval gates exist. Immediate
version and control revalidation may then write only the strict v4
`approved-zero-execution` retirement variant. Existing v1/v2/v3,
claimed/jobless, and prerequisite-rejection semantics remain unchanged.

A distinct v5 `preflight-read-only-failure` retirement covers only an owned,
terminal failed first attempt of `oci-live-data-resume-deploy` at the reviewed
read-only preflight, before any production step executes. It uses the existing
live-data rollout workflow, not a new workflow or protected operation. Unlike
v4, an assigned runner and executed preflight steps are expected; v4's empty
steps and no-assigned-runner requirements remain unchanged. Admission binds
each case to its frozen reviewed profile. The original step-4 profiles retain
their complete 39-entry native sequence and empty artifact inventory. A distinct
step-13 read-only profile requires the complete 40-entry sequence and exactly one
safe, 14-member, checksummed before-only capture archive. Two independently
collected, complete authenticated observations must still be canonically identical
across collection rounds and prove the exact attempt and single assigned-runner
job, with no later attempt or pending deployments, the profile's exact artifact
inventory, and complete native approval history matched to preserved same-run
receipts. Within each observation,
latest-run and exact-attempt responses must agree on immutable identity and
creation/run-start times. Their update times need not match, but each endpoint
must retain creation ≤ run start ≤ update, with the entire job interval inside
that endpoint's run-start-to-update window. No tolerance or wider combined window
is used. Both raw responses remain preserved without normalization in the
evidence and its digests.
Successful upload steps alone do not prove the required artifact inventory or
archive contents.
Fresh source, disabled-workflow, exclusivity, native-evidence and generation
checks precede the existing locked compare-and-swap transition; incomplete
evidence, ambiguity or drift stays fenced. The original request, capture,
consumed record and approval receipts remain preserved. This adds no transport
retry and makes no claim about the original failure's cause.

Portable history admission for the step-13 profile independently authenticates
the native failed row, operation and inputs, capture bytes and successor cutoff
through the shared non-recursive leaf proof. It does not consult private
retirement records, recursively validate history, exclude the row or relabel
executed preflight as non-execution. Historical rows remain preserved; this
proof grants no operation authority.

Retirement changes only local authority state and adds immutable proof,
preserving the original request, receipt, run identity, first-attempt identity,
capture, seal, and intent. It performs no cancellation, rerun, approval,
enablement, dispatch, provider, or data operation, creates no run or replacement
authority, and neither releases production locks nor changes the runtime hold.
A later explicit normal preparation archives the spent generation before
replacing the same prepared slot and validates current prerequisites;
preparation itself creates no run or approval. A subsequent normal dispatch
receives a distinct run ID at executable attempt one, fresh one-use authority,
and a new approval receipt under all normal gates, with no silent cancellation
override or inherited approval. V5-capable readers retain unchanged v1-v4
support, and new ordinary authority records remain v1; older readers reject v5.

The original nine-blob closure profile and its diagnostic-reader variant are
retained, with one exact archive-reader profile differing only in the reader
blob. For these original profiles, historical and current closure
sides, including local and authenticated remote values, must match the same
complete profile; mixed, incomplete or unknown profiles are rejected. New
retirement context, collection and writing within this family still admit only
the archive profile.
Stored v5 loading accepts all three complete profiles and retains endpoint-local
chronology without rewriting records, digests or history; schema and evidence
shape are unchanged. Promote the archive reader and compatible authority
reader/writer together, only after protected promotion of endpoint-local
chronology support and completed, persisted canonical retirement of the bound
predecessor generation under its matching profile. No mixed-profile exception
can replace this ordering.

The step-13 profile separately binds the complete historical executable closure
and the exact reviewed current retirement closure. At retirement, the executing
helper must match the native Git blob at exact clean protected `master`, not a
self-declared pin. Stored retirement remains bound to its original source;
later compatible readers validate that binding rather than requiring it to
match their current source.

Rollback must retain endpoint-local chronology and every actually emitted
profile, including the archive and step-13 profiles after their first emission;
v5 schema support alone is insufficient. Use a reviewed forward correction if these
capabilities cannot be retained,
never an old-only downgrade, timestamp rewriting, record relabeling or deletion
of spent history.

Per-request one-use rules and repository-global active, inflight,
and exclusivity boundaries remain distinct and unchanged; the spent generation
stays preserved and cannot be reopened or replayed, and the two target
workflows can never consume or reuse each other's requests, observations,
seals, or prepared context.

The final data phase hands its lock and maintenance state directly to the
matching deployment. That prevents an application rollout from racing a
schema, index, rollback, or recovery operation.

## Deployment

Deployment proceeds in dependency-safe order:

1. make shared data services ready, roll out Telemetry, and apply its canonical
   and diagnostic API routes before instrumented Client traffic;
2. roll out the remaining services sequentially in the checked-in deployment
   order;
3. verify each live workload is ready and running its expected digest before
   continuing;
4. deploy Gamemaster last so event production starts only after its consumers
   are healthy;
5. validate routes, TLS, response shapes, SSE, storage, queues, consumers, and
   restart state.

A successful deployment command is not the release conclusion. Protected and
public validation must both pass.

### Compatibility-first producer changes

Per-event live and cash-back permissions require the matching Backoffice,
Event and Gamemaster readers before public writes reopen. Existing records
without the fields retain true; no policy or existing event is changed by
deployment. Current Client and Moderation provide the corresponding controls,
display and admission veto.

After an event has disabled live play or cash-back, do not roll back to
readers that ignore those restrictions while affected unresolved events or
creation-publication obligations remain. Use a compatible forward fix, or a
separately authorized, evidence-backed drain before selecting an older
rollback target. A previously healthy image is not by itself proof of this
semantic compatibility.

When a producer begins persisting or publishing a new additive enum value, the
immediately previous production generation must already understand that value.
Use two immutable releases:

1. deploy a compatibility baseline in which consumers, persistence schemas,
   clients, and the producer's replay and manual-recovery paths accept the new
   value, while generation remains on the old engine;
2. capture and validate that compatibility baseline as the rollback source;
3. deploy the producer activation that starts creating the new value.

Do not activate the producer change with a pre-compatibility rollback image.
The rollback target for that activation is the compatibility baseline, so
persisted transitions and historical rows remain readable after rollback.

### Cash-back rollout

Cash-back requires two separate immutable production releases:

1. **B, compatible/OFF:** deploy the compatible runtime with
   `CASH_BACK_ENABLED` explicitly `"false"` in both Bet and Resulting manifests.
   Validate this generation before capturing it as the activation baseline.
2. **A, enabled:** a later reviewed release changes both checked-in declarations
   to `"true"` and passes protected active-mode acceptance against that exact
   source. A pre-cash-back generation is not its compatible rollback target.

Each facade/coordinator latches the flag at startup. Only literal `"true"`
enables admission; missing or `"false"` means off, and invalid values stay
disabled with a sanitized diagnostic. This is not a hot-switch control.
Off mode refuses new quotes and first confirmations with HTTP `503`
`AUTHORITY_UNAVAILABLE` after identity/conflict and existing-operation checks.
Exact pending/terminal retries, readers, listeners, source acknowledgements,
receipt/history publication, release, archive recovery, and ordinary
remaining-stake settlement stay active. Resulting canonically rejects its own
`UNDECIDED` slot with `AUTHORITY_UNAVAILABLE` before further reservation; its
acceptance CAS also requires the latched enabled value. Off mode never
substitutes a history-only rejection or autonomous hold expiry for a canonical
decision.

Both releases retain the full HTTP write fence, zero-pod seven-writer
maintenance, shared operation lock, and Gamemaster-last startup order. Bet may
start before Resulting; public admission reopens last. An enabled Resulting can
process durable broker work while HTTP is fenced, so A's validated B baseline
and healthy shared-clock evidence must precede Resulting startup, not merely
public unfencing.

The existing deployment/readiness path takes three MongoDB `hello` clock
observations with 250 ms pauses, bracketed by local-process wall and monotonic
time. It requires measured query round trips at most 500 ms and wall-clock
consistency within 50 ms; one 30-second watchdog bounds the whole probe.
Evidence binds the source/run and hashed pod, node, container, and Mongo
process identities. Missing, malformed, backward, changed-identity, or timed-out
observations fail closed. The check runs before Resulting starts and through
shared OCI readiness before unfencing, activation, and final validation. It
proves consistency only within the observed window, not UTC/NTP accuracy,
physical commit time, perpetual monotonicity, or behavior between samples or
after the probe.

Risk Centre generations contain **33 queues**: 22 existing static queues,
five cash-back queues, three market queues, two risk-accounting readers, and
one pod-scoped Event fanout queue. The two risk readers consume existing
settlement and cash-back outcome events; settlement does not wait for them.
The tennis generation adds three durable consumers, bringing the inventory
to **36** even while tennis creation is disabled. `resulting_new_event` records
the fixture used to validate sporting results. `gamemaster_tennis_result_request`
receives public result requests; `backoffice_tennis_result_disposition` records
their decisions. Neither request nor disposition is a payable final.
The OCI contract test derives the expected set from source listeners, so
a new consumer cannot merge without its catalog entry.
Readiness verifies names and consumers for every queue, not count alone.
Only the current catalog permits the known Event dynamic prefix; authenticated
historical baselines retain their exact captured names and count. Health uses
the verified generation/baseline inventory, without queue deletion or a
count override to make a mismatch pass.

## Activation

User-facing live behavior is activated separately from image deployment.

**Tennis creation is a separate producer switch.** Leave
`TENNIS_CREATION_ENABLED` off on Event and Backoffice for the first rollout
of compatible readers. Check the serving images, 36 consumed queues and
pending publications before enabling new fixtures in a subsequent governed
release. Change both producer manifests together; the rendered-topology check
rejects a missing or mismatched switch. Do not edit the running deployments
directly.
The existing live-kickoff control still governs whether Gamecenter starts a
simulation. To stop issuing new tennis fixtures, disable creation at both
sources and keep the compatible readers running. Once tennis fixtures, bets
or receipts exist, an image-only downgrade to football-only readers is not a
safe rollback; drain outstanding work and preserve archive access or forward-fix.

On the off-to-on transition, the protected deploy checks the two serving
declarations and reads both producers' durable publication markers before
rolling either writer. Empty broker queues alone do not prove this drain.
With creation enabled, activation uses its existing bettor and scoped fixture
cleanup to place a correct-set-score bet and a live next-point bet. It compares
the original point with the Gamecenter incident, the set score with the
naturally simulated final, and both returns with My Bets. The football journey
still runs. Existing football slots are not rewritten; the scheduled mix starts
after the already-issued horizon.

### Risk Centre prerequisites

The OCI overlay enables basic Risk Centre admission with
`RISK_CENTRE_ENABLED=true`; the generic manifest remains disabled for
environments without transactional storage. The existing protected deployment
finalizes and verifies the single-member Mongo replica set before starting
Moderation. Startup proves a transaction before starting consumers; failure
must block rollout, never silently fall back to legacy admission.

Basic stake, odds, delay and ticket controls can be saved and enforced without
historical accounting import. Activation retains any stored policy; inspect it
before release rather than assuming factory defaults. Factory settings add no
delay and keep optional restrictions disabled. A flag-off policy response is
not a test of the live Mongo topology.

For historical exposure and loss controls, a separately authorized reconciliation holds the existing physical writer
fence and shared-Mongo lease while Resulting captures and seals its source
snapshot. Moderation imports bounded hash-chained pages, reconciles its own
durable intake and live overlap, and atomically records the bound final
handoff before readiness is usable. Source export alone is insufficient.
Open-position, customer-loss-window and activity-history readiness remain
distinct; no empty-book assumption or synthetic receipt date fills a gap.
Enable prepared controls only after their applicable readiness and end-to-end
admission evidence pass. These prerequisites do not authorize a production
operation or relax the canonical exact-source controls.

Use `oci-live-data-reconcile-risk-accounting` for this handoff; it selects
`reconcile-risk-accounting` in the existing protected OCI data workflow.
The exact current-master operation binds successful immutable build,
infrastructure, disk checkpoint and dry-run evidence. It retains the same
lock and physical maintenance through the final receiver acknowledgement,
then restores the existing runtime and checks actual public accounting and
event analysis while retaining the HTTP write fence. After successful proof,
it releases and verifies the database lock before releasing that fence.
Failed, cancelled or ambiguous handoffs retain both the lock and physical
maintenance for explicitly authorized recovery; lease expiry is not recovery.
Source records remain private; checksummed evidence records
the source digest, manifest/page hashes and final acknowledgement.
This phase emits no final-index/deployment certificate and does not deploy
pending UI changes or modify risk rules. Unsupported open-position evidence
fails rather than forcing readiness. Old loss-window readiness is independent.

Before retrying an unavailable source handoff, use the existing protected
`dry-run`. Resulting's compatibility report now includes aggregate diagnostics
from the latest sealed `risk_<run>_1` snapshot. Native manifest and page readers
verify the complete hash chain without acknowledging pages; extraction is bounded
to 10,000 entries, 512 KiB per page and 16 MiB total. Missing scope, placement and
principal evidence counts overlap; `other` identifies unavailable positions
whose exported fields are present. No identities, amounts or source records
are published. `NO_SEALED_SNAPSHOT` means no forensic snapshot was available,
not zero exposure. These are historical-cut diagnostics, not live readiness
or permission to alter financial records. Dry-run does not enter maintenance,
import into the receiver, complete the handoff or deploy pending UI changes.

Exported nulls alone do not distinguish absent evidence from failed validation.
The optional `sourceEvidence` inventory reads Resulting's active/archive records
only when their economic fingerprint still matches the sealed cut. It reports
fixed stored-reason counts, missing placement bases and the presence of original
cash-back manifests/principal snapshots. Changed or missing records are explicit;
presence is not validation, permission to repair, or live readiness.

#### Legacy accounting bases

The same protected `dry-run` also runs a bounded, read-only two-owner preflight.
Moderation supplies its retained immutable original wager, accepted prices and
recorded placement row IDs. Resulting requires matching intact Source terms, missing
accounting fields, and no retained movement, accepted cash-back outcome,
unresolved financial authority or previous closure indicators. Every active/
archive copy must agree. Existing financial metadata is never overwritten.
Outer cash-back outcomes, receipts and retained stages must agree; an accepted
indication or unknown discriminator blocks eligibility even without a receipt.
Missing or conflicting original authority marks accounting `BLOCKED`; a live
Source change during preflight is `INCONCLUSIVE`. These explicit diagnostic
states do not block basic deployment or authorize accounting activation.
An original-row blocker names the rejected field, never its stored value;
it remains a refusal, not repair eligibility.
Reconciliation still requires a fresh passing preflight. An exported
null or absent movement alone does not prove zero prior payouts.
Private command failures require exactly one allowlisted code independently of
Node warnings; otherwise they remain transport failures. Stderr stays private.

The predecessor PRE_MATCH schema discarded submitted row IDs; its native Mongo
row `_id` is not a substitute. Only approved, receipt-free originals with unique
native identities, unique financial tuples and no market/quote authority can
bind existing, unique Source IDs in retained original row order. Full Source
fingerprints, copy agreement and exact economic comparison **including IDs**
remain required; ambiguous, malformed, mixed or mismatched rows refuse.
The new basis records `rowIdentityOrigin=SOURCE_PLACEMENT_ROW_IDS`; modern
originals keep their recorded IDs. Original records and fingerprints never change.

A consistent durable intake receipt preserves its recorded placement fingerprint.
An approved legacy ticket without that receipt receives an explicitly tagged,
domain-separated **new reconciliation identity**, bound to its retained
Moderation original. This is not a reconstructed raw placement-message hash.
Pending tickets require their original raw receipt. The repair never invents
customer names, changes wagers or accepted odds, creates payouts/movements,
initializes cash-back eligibility, or claims that old monetary history is known.
Closed legacy positions with unavailable history add no monetary credit;
any previously imported full reserve is preserved.

Deploy compatible application readers, including pending Backoffice UI changes,
before reconciliation. Dry-run reports reader compatibility but does not require
it; the reconciliation preflight requires all seven pinned reader blobs to match
the deployed runtime **before maintenance starts**. A failed read-only preflight
releases only its owned database lock. Under verified physical maintenance,
preflight is regenerated and the exact Source plan is applied atomically before
the unchanged sealed snapshot/page/ACK/final-handoff protocol.

Checksummed public evidence contains only aggregates, Source/plan hashes and
metadata-write outcome. A lost write acknowledgement is `UNKNOWN`, not
negative-import proof. Failure after maintenance retains the fence and owned
lease. The frozen recovery proof for the earlier pre-import failure does not
authorize recovery of this metadata write. Do not replay a write, delete its
provenance, revert financial metadata, or roll back to incompatible readers.
Resolve ambiguous commits by authorized read-only Source inspection before
selecting a compatible recovery; readiness remains unavailable until the full
native handoff and actual public event metrics pass.

### Existing live-betting activation

`DEPLOYMENT_PROVENANCE_FILE` and `LIVE_SCHEMA_EVIDENCE_FILE` are the two
shared evidence-path bindings inherited from activation job scope by direct
source revalidation, nested arming/pause guards, acceptance and commit
preflight. Strict shell defaults and fail-closed provenance checks are
unchanged.

1. Enable the feature under a bounded lease.
2. Run the full browser and API acceptance journey.
3. Create and complete synthetic events.
4. Place and settle separate live and pre-match bets.
5. Check moderation, SSE, history, Backoffice, queues, workloads, and logs.
6. Permanently commit activation only after all evidence passes.
7. On failure, disable the feature and restore the known safe state.

This separates "the code is deployed" from "the feature is safe to expose."

The synthetic journey verifies that offline fixtures are hidden, then opens
the scoped event board before publishing them. This prevents the previous
page from starting market requests that navigation would cancel. The journey
waits for Event's authoritative catalogue before placing bets; an unexpected
failed API request still blocks activation. Administrator preview does not bypass Risk Centre's offline-event
restriction. Test teardown returns every published fixture to offline and
verifies propagation, including after a failed placement; failure blocks
activation. A fixture Event has already resulted stays visible as a public
full-time result and counts as hidden, because it no longer accepts bets.
A cash-back quote that is unavailable because source authority is momentarily
pending or contended is retried within the journey's bounded five attempts.
Synthetic draft cleanup accepts safe integer BSON Long revisions
written by the application while retaining the original revision and fingerprint
in its compare-and-delete predicate. Submitted slips, foreign fixtures and
unsafe or malformed revisions remain outside cleanup authority.
Recovery initializes its cleanup evidence directory before account demotion;
it does not rely on a later data-execution step to create that directory.

`oci-restore-held-runtime` is the narrow restore for a live-data run that failed
after entering maintenance but before any data step. It accepts only a failed
first-attempt `apply-slip-index` run whose cleanup and data steps were skipped
and whose hold was retained. It authenticates that run's checksummed baseline,
deployment and infrastructure, then reclaims only that run's expired lock. It
rejects image drift, restores the exact baseline images and replicas, lifts the
fence, verifies readiness and releases the lock. If restoration fails, it
re-establishes the hold; a later dispatch for the same failed run may continue
only after its own expired restore lock. It changes no data and does not
activate live betting.

The frozen accounting rejection in first-attempt run `45049185347` at source
`4933dd8b98fd8ab4464c274a544693be05997a07` is a separate qualified case.
Its exact workflow and bridge blobs, native failed/skipped step evidence and
immutable checksummed `SOURCE_OPEN_POSITIONS_UNAVAILABLE` result prove the
receiver was never called. No other accounting failure is qualified. The
existing restore authenticates its unchanged baseline and expired owned lock,
restores behind the HTTP fence, verifies baseline readiness, releases the lock
before the fence and verifies released readiness. It preserves the source's
snapshot evidence and does not round, repair or import financial records.
Accounting and event analysis remain unavailable until complete source-owned
open positions can be proven; restoring service is not accounting activation.

Before dispatch, check the failed run's last successful native lock renewal
for the actual expiry. The failure renews a four-hour lease; a completed run
is not an expired lock. Do not replay a failed restore: its one-use control
requires a newly accepted current-master generation through the normal
ancestry-preserving branch flow.

The existing `oci-live-data-resume-activation-released` operation adds one
disjoint, frozen pre-arm/no-account reader qualification. It binds the complete
authenticated historical tree and three executable blobs, exact scoped
read-only failure evidence, and native skipped live, account, journey,
acceptance and commit steps to the immediate successful-data, whole-success
deployment and failed-activation chain. The checksum-bound original artifact
retains its historical unknown/none values. Qualification uses the existing
validation result, not a new authority artifact; spent authority is not
rewritten or replayed.
Qualified pre-arm readiness consumes the canonical image manifest already validated against the bound original build and release checkpoint, rather than a manifest produced only by failed-deployment recovery.

Account sentinel `0` is accepted only with that proof and means the exact
attempt never reached account resolution, not global account absence or
successful cleanup. Only qualified pre-arm recovery omits account demotion
and orphan-slip cleanup, without manufacturing cleanup evidence. Ordinary
ObjectId cleanup retains its original comparisons and cash-back acceptance
lock handling.

Historical non-mutation does not establish fresh physical admission. Before
new mutation, the qualified path independently verifies protected
exact-generation darkness, a false kickoff flag, an absent activation lease
(not a zero or expired lease), and a legitimately released deployment-lineage
lock with an empty holder. Pre-arm-only released acquisition is bound to that
existing lock's UID and exact released generation for the new authorized owner;
missing, foreign or drifted state grants no reclaim, adoption or fallback.
For this released-lock proof, lease duration and deadline must be exactly `0`,
while acquisition and release timestamps remain positive and bounded, with
acquisition no later than release and release no later than the current time.

This qualification also selects the unchanged released-runtime disk profile:
strict public evidence, selected-image binding, original rollback CRI residency
and both independent 70-percent byte limits. The historical rollback root and
baseline remain distinct from fresh pre-mutation capture. Recovery still
requires a new complete data handoff, deployment and full permanent activation.
Policy, reader and consumers must ship together; older versions fail closed
without fallback. No input, operation, schema, helper or artifact is added.

Cash-back acceptance checks both source declarations against live Bet and
Resulting deployments and serving pods. B must explicitly refuse new admission,
keep history readable, and preserve ordinary placement/settlement; it does not
seed a `CASH_BACK` record merely to prove baseline compatibility. Exact-candidate
build and native off-mode recovery evidence establish its compatible recovery
capability separately.

A adds owned live full closure, UI-confirmed pre-match full closure and reload,
repeated partials followed by normal remainder `WIN`, and full-closure
immutability after results. A separate owned pending confirmation must recover
across a protected zero-worker interval using the same Resulting source and
template, immutable image, and replica count. Before pausing, a persisted,
read-back-verified handoff binds the exact protected execution and workload to
its physical-lock generation; private evidence must agree. Identity,
resource-version, and expected-handoff checks govern phase changes, with
bounded readback for ambiguous writes. The shared recovery routine rechecks
ownership and the clock before restoring non-overlapping replacement workers.
Early always-run workflow cleanup invokes that same routine after an arming or
journey attempt, including failure, a killed acceptance process, or cancellation
when the cleanup step can execute.

Owned restoration failures use the existing maintenance hold and positive
verification of the HTTP fence, all seven writers at zero pods, and the retained
lock. Unknown, foreign, or expired ownership authorizes no further workload
mutation; expired own leases are not automatically reclaimed. Persisted release
intent and the exact released generation reconcile a lost release response
without re-quiescing restored writers. Every activation, including compatibility
mode, uses this handoff to persist and read back owner/source/workload-bound
abort authority before live kickoffs, while current-source and readiness
admission are valid. Both failure-disable paths require successful arming and
fresh ownership, not renewed current-`master` admission or Resulting readiness.
Abort-only cleanup does not restart workers, so compatibility/no-interruption
failures can still stop new kickoffs. Reacquisition of the exact own released
lineage tests the observed released state, lock identity, and generation inside
the canonical CAS, leaving intervening or expired foreign owners untouched.
Existing generic lock commands retain their semantics.
Total runner loss can prevent cleanup: the durable handoff
is evidence, not an autonomous executor, and unreadable ownership cannot
guarantee fencing. This is neither a public restart facility nor
failed-deployment recovery authority.

Replaying the same operation must yield one canonical
`ACCEPTED` receipt or `QUOTE_EXPIRED` rejection, with no principal reset or
duplicate closure. Terminal history, outcome delivery, source release, and Bet
projection must demonstrably drain and agree. Existing unexpected-restart and
error checks remain in force. An allowlisted HTTP `400` stale-selection rejection
is recorded as handled only when native browser network-request identity and a
unique method/URL/body fingerprint bind it to the exact request consumed by the
existing retry helper. Missing or ambiguous attribution, unhandled HTTP failures,
and application console errors still block acceptance; retries are not broadened.
After reselecting a declined live quote, acceptance waits for both the
authoritative API row and the rendered selection row to clear its moderation
feedback before placing again. An API-only read does not refresh the browser's
board-confirmation snapshot. The whole-ticket banner may retain feedback from
the previous attempt even after the selection is fresh; its disappearance is
not a placement prerequisite. Board conflicts remain failures, not additional
retry exceptions.
Before terminal assertions, `browser-errors.json` retains bounded sanitized
attribution: method/path/status, a fixed allowed reason for handled rejections,
and error source where relevant. It excludes bodies, query strings, raw console
text, credentials, and private identifiers. Exact-head revalidation checks the
complete cash-back evidence before accepted-lease recording and final
activation commit, under the existing evidence-hash authority.

## Rollback and recovery

Every production deployment captures the exact previous application generation
before mutation.

A rollback requires:

- an exact historical source and image set;
- a matching baseline artifact;
- compatibility with the current database and message state;
- healthy queues, consumers, storage, and workloads;
- a defined write-fence or drain when the old version cannot process new
  pending work;
- post-rollback digest and application validation.

The fixed cleanup adds a separate fail-closed rollback compatibility decision.
A well-formed authoritative result proving that its journal is absent leaves
the existing rollback gates in force. A prepared journal blocks rollback and
requires recovery by its exact source. An applied journal permits only an
exact rollback target whose Backoffice listener acknowledges valid pre-cutoff
deliveries before any projection write. Missing required, unreadable,
malformed, duplicate, or unknown evidence blocks rather than being treated as
absence.

Ordinary and maintenance-aware rollback independently bind that exact-target
capability before workload mutation. A Backoffice generation from before the
listener guard is therefore not restorable after the cleanup is applied: a
queued or delayed valid pre-cutoff `NEW_EVENT` delivery must not recreate a
deleted projection. Pending-publication replay-or-drain compatibility remains
a separate mandatory decision; satisfying either the cleanup or publication
decision cannot satisfy the other.

Current ten-application baselines must bind the complete authenticated image
inventory to matching live-image and deployment inventories, including matching
checksum-bound retained Telemetry state. New ordinary historical
nine-application captures must positively prove Telemetry absent; archived
legacy baselines retain the existing reconstruction of provenance from their
exact deployment. The explicitly authenticated split-recovery form remains
distinct: a nine-application image manifest plus separately bound retained
Telemetry, not a rewritten ten-image manifest. Service count, observed presence,
and retention mode alone are not authority. Missing, unreadable, or
contradictory evidence fails closed; recomputing local checksums cannot
downgrade an authenticated ten-application baseline to a historical one.

Historical pre-Telemetry rollback restores only the nine historical
application images and rejects ten-application baselines before mutation.
During that transition, the retained observer must keep
serving a well-formed summary, while its intentionally coarse service states
may be green, yellow, or red as older workloads start. Once all nine historical
applications are exact and ready, terminal rollback removes the Telemetry API
routes, Service, and Deployment. Its durable queue, logical database, and
records remain; no historical Telemetry image is invented.

If a rollback fails after partial mutation, recovery restores the exact
pre-run ten-application state, including the Telemetry image and public routes,
and keeps writes fenced until health is proven. Data restore is used only when
application rollback is insufficient and separately justified.

An incomplete deployment that re-enters maintenance leaves production
deliberately fenced: writers are quiesced, mutating requests are refused, and
the transferred database lock is retained. That state is safe, but ordinary
rollback readiness requires a healthy steady state, so the last known-good
generation would otherwise be unreachable exactly when it is needed. A
maintenance-aware rollback closes that gap. It never waives a check and is not
a skip or force switch: it asserts the expected fenced state positively, and is
usable only when bound to the exact incomplete deployment, its immutable
baseline, the exact deployed generation, and the exact rollback target. It
restores the baseline digests and replica counts, proves the previously failing
workload is stable, releases the database lock and then the write fence in that
order, and finally requires ordinary steady-state readiness. Any failure
re-holds maintenance and reports the true lock state.

Recovery from a ten-application baseline is limited to this eligible
failed-deployment, maintenance-fenced path. For retained Telemetry, this path
supports only a single-replica baseline and rejects unsupported replica counts
before workload mutation. Complete input validation precedes the existing
nine-application restore and separate Telemetry restore, with the same locks,
fences, failure re-hold, and readiness checks. This does not enable
ordinary unfenced rollback after a successful ten-application deployment.
Data-preparation and deployment gates validate baseline evidence; they do not
establish ordinary rollback capability.

Cash-back configuration is part of that same eligible failed-deployment
recovery, not an image-only restore. Baseline capture verifies both Bet and
Resulting deployment and serving-pod flags against the authenticated source.
Recovery resolves the two flags from that immutable source, restores their
literal values (or removes them when the source declares none) while maintenance
and the lock are held with writers at zero pods, and verifies replacement pods
before release. Missing manifests, duplicate, indirect, malformed, or
source-mismatched declarations fail closed. Existing baseline state, checksum,
source, and image formats are unchanged. This does not make ordinary or partial
nine-application rollback eligible for the cash-back generation, or authorize
rollback of a successfully completed A release. When eligibility is not proven,
retain maintenance and report the technical boundary to the release owner.

Mongo maintenance resumes the ingress controller only after exact version,
compatibility-version, and image verification, before applying the Telemetry
ingress. This restores admission readiness without thawing application writers;
deployment failure recovery remains armed until deployment completes. Fenced
rollback also recognizes the deployment cleanup's exact candidate Auth and
Client images over an ordered candidate-prefix/baseline-suffix writer rollout.
It does not accept arbitrary mixed generations: immutable image evidence,
seven-writer quiescence, the write fence, Telemetry resource and route
constraints, and lock ownership remain mandatory. No database restore is added.

When applied-data recovery resumes from that retained hold, each quiesced
writer may use either its exact failed-deployment candidate image or its own
checksum-bound pre-deployment baseline image, allowing a partially completed
sequential rollout to continue safely. Auth and Client remain on their exact
candidate images, while released-runtime recovery requires all nine candidate
images. Baseline provenance, ancestry, quiescence, readiness, locks, fences,
and every pre-mutation check remain fail-closed.

A generation that failed its own deployment is never an accepted rollback
baseline.

### Exceptional held-baseline incident restoration

BetStan has one exceptional restoration route for a production incident that
is already in an authenticated held state. It applies only to the specific
baseline and expired active lock owner described by finite evidence checked
into the reviewed source. Callers cannot supply a different manifest, evidence
digest, historical run, baseline, or target. Evidence collection is fixed and
bounded; the route does not search recent runs, traverse open-ended history, or
discover a substitute recovery target.

Verification precedes authority. Before dispatch authority can be issued or
protected approval can be consumed, the verifier authenticates the fixed
manifest, complete evidence set, source ancestry, unchanged application-image
inputs, baseline semantics, infrastructure checkpoint, and held-lock preimage.
It also proves current production exclusivity. The workflow repeats the
verification at its protected boundary. Missing, expired, incomplete,
ambiguous, or changed evidence fails closed. Lock expiry by itself grants no
authority.

The restoration preserves these ordering rules:

1. The complete expired active-lock preimage, active mutation fence, quiesced
   writers, and authenticated baseline images must all agree.
2. One resource-versioned compare-and-swap replaces the expired owner
   **active-to-active** and advances the fencing generation. There is no
   intermediate released state and no fallback to generic acquisition,
   force-release, blind retry, or lease renewal.
3. While the public mutation fence remains active, the operation reconciles
   writers and restores the authenticated images and replica counts for the
   complete service baseline. It performs no backfill, index, fixture, or
   other domain-data mutation.
4. The exact incident lock is released before the mutation fence is released.
   Reversing that order is not an accepted recovery.
5. After unfencing, the complete dark-readiness contract must pass against the
   restored baseline, including exact workloads and images, APIs and SSE,
   queues and consumers, shared storage topology, and public, redirect, and
   diagnostic routing. Automatic live kickoffs remain disabled during this
   validation. The resulting evidence is checksummed and explicitly
   non-deployable. The deployment image reference must still match exactly;
   a ready pod's complete runtime image ID may resolve to either its
   authenticated image-reference digest or authenticated platform-child
   digest. Malformed identifiers and any other digest drift fail closed.

Continuation is state-based rather than a replay. A resource-versioned journal
records the authenticated active and released lock postimages, fence state,
readiness, evidence sealing, and publication. Only a protected first-attempt
successor bound to the exact terminal failed or cancelled predecessor may
continue; rerunning the predecessor is not continuation authority. If the
active-to-active replacement completed before its journal write, a successor
may adopt only the exact live postimage while the fence is still active. If a
later transition completed, continuation resumes from that authenticated
phase instead of repeating takeover, restoration, lock release, or
publication. Any identity, generation, fence, baseline, or journal drift
blocks.

While the incident lock is still active, failure handling re-quiesces writers
and retains the mutation fence before returning control. Every generation also
binds the exact temporary-access cleanup obligation it created. A successor
inherits a bounded authority lineage, reconciles those named obligations
before opening current access, and preserves unrelated resources. An
unconfirmed cleanup remains an obligation for the next protected generation;
a continuation that encounters published state must confirm that all
journaled access is absent before completing. The lineage has a fixed finite
bound and never becomes open-ended resource discovery.

This route restores a historical runtime baseline; it does not build or deploy
a new application generation, activate live betting, perform ordinary
rollback, or replace the normal exact-SHA release chain. Normal data,
deployment, activation, and rollback paths explicitly exclude incident mode
and retain their existing contracts. New application changes still require
the ordinary reviewed build, checkpoint, data, deployment, activation, and
acceptance sequence after restoration.

Rollback planning must preserve the ability to authenticate any emitted
incident journal and cleanup lineage. A source revert cannot erase,
reinterpret, or turn that one-use recovery state into ordinary lock authority;
when compatible interpretation cannot be retained, leave the safety boundary
in place and use a reviewed forward correction.

## Stall and incident handling

The accountable owner monitors the real blocking object: agent result, process,
GitHub job, protected approval, handoff, or runtime health signal.

Keep one operation owner and one observer for each owned release chain.
During data execution, prepare the exact receiving-deployment plan with that
owner, explicitly non-issuable until actual whole-run success, complete artifacts
and readiness are proven. Reuse still-valid accepted proofs and promptly
finalize the actual new proof with the same owner.

Retain exact owned runs in the existing durable work-unit evidence across
resume; a recent-run list is discovery, not ownership or a reason to forget a
known run. Use event-first observation of terminal data, materialized gates and
job/approval transitions to reconcile the exact run and its proven downstream
work, even when the top-level status is unchanged.

- **ACT:** an exact CLI-owned gate is eligible. Its authorized owner immediately
  uses the canonical automatic approval path,
  even if a timer also exists; the timer remains effective.
- **WAIT:** exact evidence proves an already-approved timer or provider wait.
  Retain bounded observation without submitting a duplicate approval.
- **BLOCK:** invalid local context, missing required proof, unresolved
  authority, source/ownership drift, or unknown evidence prevents safe action.
  State the technical reason. Human-originated operations retain their own
  personal approval path.

These are caller actions, not a new authority framework or critic queue.
Captured dispatch or issued authority is not proof that jobs and the expected
gate have materialized. Approval submission and an intermediate green job
are not terminal release evidence.

Track the actual physical handoff-lock deadline, not an artifact timestamp.
Dispatch or approval is not takeover; the receiving deployment must complete
the existing live-owner verification and renewal before expiry. Missing
deadline evidence is a blocker, never a clock reset or permission to extend
the 1,800-second handoff.

- A running watcher is notification transport, not proof of progress.
- A waiting state is classified immediately rather than left to a watcher.
- Approval eligibility comes from the machine-readable protected-operation
  policy and exact durable authority, never an agent's remembered workflow
  category; its authorized owner handles an eligible CLI-issued gate in the
  same checkpoint without a coordinator-to-operator handoff.
- One missed checkpoint triggers bounded recovery.
- Two missed checkpoints require a concrete safe action or an explicit
  blocker.
- Failed or missing first-attempt provenance is never repaired with an empty
  commit or an unsafe bypass.
- A terminal workflow that leaves a write fence, operation lock, unavailable
  ingress, or unhealthy workload is an active production incident.
- A proven repository-policy false block is corrected narrowly, with focused
  regression coverage, through the normal branch path.

Routine routing, acknowledgements, timers, and obvious scope corrections stay
with the accountable owner. Advisory drift or delay blocks only affected dependants;
it cannot freeze independently authorized eligible approval, safe completion,
or incident recovery. Required technical proof still gates its operation.
Use the bounded checkpoints and scoped correction ownership in [[Agents]],
not a new review round for every status change. Preserve compatibility and
spent authority evidence through any reviewed correction or rollback.

## Documentation impact and public-wiki support

Every change records a documentation-impact assessment. The accountable owner
may assess it directly and request public-wiki expertise when needed. A
clearly no-impact change records the inspected exact-diff paths and its justification.
Product behavior, architecture, contracts, data lifecycle, security,
infrastructure, quality gates, release behavior, UI/UX, and agent-role changes
update their canonical `docs/wiki/` pages in the same pull request before
source acceptance and applicable independent verification. The editor returns its
owned pages and evidence to the implementation owner assembling the candidate;
the authorized orchestrator creates its immutable snapshot.

After the exact protected commit merges, the authorized orchestrator, not the
public-wiki editor, publishes changed canonical pages to the GitHub wiki.
Bind publication to that merged commit, not a mutable branch or local
worktree. Verify byte-for-byte equality of `docs/wiki/*.md` with the published
counterparts, including unchanged pages that need no rewrite. Do not reformat
content or make wiki-only policy corrections.

Verify published navigation, links, heading anchors, and rendered diagrams.
Record the source commit, wiki revision, page set, and verification outcome;
a mismatch or broken publication returns to its owner and is not complete.
Matching reusable-agent guidance, PR/release evidence, and explicit accepted
exceptions remain part of the handoff when applicable. Local documentation
readiness is neither final candidate acceptance nor a claim of publication.

Private runtime identifiers, credentials, approval records, and emergency
procedures remain outside the public wiki.

## Related pages

- [[Quality Gates]]
- [[Agents]]
- [[Infrastructure]]
- [[Live Betting Production]]
- [[Security]]
- [[Engineering Learnings]]
