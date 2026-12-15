# Release Orchestration

Every review, build, deployment, activation and rollback resolves to one exact
immutable source SHA and immutable image digests. Production is never updated
from a developer worktree, a mutable tag or a branch name.

## Branch flow

1. Open a focused branch and a pull request to protected `dev`.
2. Merge once the required checks are green on the exact head:
   `gh pr merge <n> --merge --match-head-commit <sha>`.
3. Promote with a pull request from up-to-date `dev` to `master`. Use merge
   commits so ancestry is preserved; carry the promotion merge commit into the
   next real `dev`-bound change.
4. Never push directly to `dev` or `master`.

| Branch | Required checks |
|---|---|
| `dev` | `publish-current-pr-snapshot`, `pr-quality-gates`, `oci-validate` |
| `master` | `branch-policy/master`, `pr-quality-gates/master`, `oci-validate` |

Skipped, stale, pending or unrelated checks are not success. Promotion PRs run
`oci-validate` in `mode=none` because each `dev` PR already ran the OCI
contract suite. CLI-created PRs labelled `copilot-cli-managed` merge on green
checks without manual approval; human PRs need the owner's approval. See
[[Quality Gates]].

### Concurrent feature delivery

A promotion may carry several features. Before claiming a release, prove every
required commit is an ancestor of the exact `master` SHA built and released.
If `master` advances mid-release, release the newer SHA; never reset `master`
or deploy an older SHA. Production mutations stay serialized.

## Build

A push to `master` runs `production-build.yml` (CI and quality gates). Its
success triggers `oci-production-build.yml` through `workflow_run`, which
publishes ARM64 images to public GHCR and records them by digest.
`production-build` itself builds no images: the legacy AKS / Docker Hub lane
(`production-deploy`, `production-rollback`) is retired.
Documentation-only changes need no runtime release.

If GHCR reports the just-pushed digest as missing, publication retries only
that exact manifest read after one and two seconds. It never repeats a push
or tag write. A persistent miss or a different error stops publication.
For a partial generation still at the tip of `master`, use the protected
`repair-build` operation with the failed build and its successful upstream,
not a rerun. A newer `master` must publish its own generation.

The dispatcher still checks queued runs from the retired data and activation
workflows. Deletion alone is not enough: the original guarded source, strict
ancestry and zero execution must all be proven. For a disabled capacity run
whose metadata changed, the untouched first attempt must match the current
run except for its update time, and a later dispatch for the same source
must have succeeded. These checks never cancel a run or grant approval.

## Stream readiness

When a diagnostic endpoint is configured, readiness observes its event
stream alongside the public stream. Each required stream must independently
return HTTP 200, valid streaming and cache headers, and a heartbeat.
Reaching the observation timeout is normal only with that evidence. Any
other transport failure blocks readiness, even after a heartbeat.

## Release

```bash
gh workflow run oci-release.yml --ref master -f approved_sha=<master head sha>
```

`oci-release` is one job in the `oci-production` environment under the
non-cancelling `oci-control-plane` concurrency group. `approved_sha` must
equal the current `master` head.

### Prerequisites

- A successful first-attempt `oci-production-build` run for that SHA.
- The latest successful `oci-infrastructure` `finalize` run on `master`, whose
  source is an ancestor of the release SHA. Its provenance artifact is kept 90
  days. Run a new finalize only when infrastructure changes or that artifact
  has expired; the release fails early and says so.

### Client-only releases

Use the same dispatch. When the previous completed release succeeded on its
first attempt and only `client/` and optionally `docs/` changed, the image
build can reuse its nine verified backend digests. It builds a new client and
publishes all ten exact-SHA tags, recording the prior source and build on
each reused image. The public pull and boot checks still run. A partial
publication is repaired against the original build plan, not a newer release.

Under the operation lock, the release checks that the base is still current,
the infrastructure is unchanged, and all ten deployed images are healthy.
It requires permanent live activation (not a lease), maintenance off, and a
rolling client with zero unavailable replicas. It replaces only the client
image, conditional on the observed deployment version and old digest. It
retains the original migration evidence; no writer is stopped and no new
activation or simulated acceptance match is started.

All ten digests, queues, live readiness, public navigation, the new client
revision and the absence of maintenance must pass. Before unlocking, the
release checks the ready pods' image IDs, rollout convergence and the same
committed live activation. A lost patch response still runs monitor validation;
failed or skipped health checks after a patch leave the lock held. Reconcile
the exact run and inspect the captured baseline before fixing forward;
a failed release cannot become the next client base. Backend, infrastructure
and workflow changes, normal whole-set builds and held-fence recovery use
the full release below.

### Full release, Phase A: fenced, with the database operation lock held

1. Verify the exact `master` head, its image build and the finalized
   infrastructure.
2. Read the maintenance fence state.
3. Take the Mongo operation lock. Never take over an active lock just
   because its lease expired.
4. Prune unreferenced application images and preload the candidate images.
   The step fails when the raw root filesystem would exceed 70%.
5. Upload the running deployment set as the `oci-release-baseline-<run>-1`
   artifact.
6. Hold the maintenance fence (idempotent from any state, including an outage with writers already at zero) and run migrations and backfills.
7. Renew the same lock, deploy the digests, bind release evidence to the
   deployment provenance and run the fenced validation loop.
8. Release the lock and verify its released state before opening the fence.

If the fenced phase fails, the workflow re-holds the writers at zero
replicas and keeps production fenced. It releases the lock only after
verifying the hold and that data jobs and pods have stopped. If opening the
fence fails after unlocking, recovery must reacquire the exact released
lock generation before stopping writers. Reconcile uncertain ownership
before fixing forward from the held state.

**Maintenance banner.** While the fence is installed, the ingress answers
`GET /maintenance.json` with `{"maintenance":true}` (`no-store`); without the
fence the client's own file returns `{"maintenance":false}`. The client checks
it on load, every 30 seconds while the tab is visible and when the tab becomes
visible again, and shows "Scheduled maintenance: betting is temporarily
paused." under the header. Every write, including that path, still returns 503.
`fence-status` accepts the previous fenced snippet and `fence-writes` upgrades
it. A release can show the banner only when its fence starts after a client
that polls is already deployed.

### Full release, Phase B: unfenced and dark

1. Public validation and readiness checks.
2. Revalidate the release head before any live mutation.
3. Arm the activation abort, activate new live kickoffs and run the protected
   end-to-end journey check.
4. Commit live activation.

Any failed Phase B gate disables new kickoffs; the new version stays deployed,
unfenced and dark. Fix forward.

### Compatibility-first producer changes

When a producer starts persisting or publishing a new additive value, the
previous production generation must already read it. Release the compatible
readers first, then the producer change in a later release, so rollback
targets a generation that understands every persisted value. See
[[Live Betting Production]] for feature-specific switches.

## Kill switch and rollback

- **Kill switch:** `oci-live-betting-disable.yml` disables new kickoffs
  without redeploying. Supply the deployed SHA, first-attempt release ID
  and its recorded infrastructure finalize, which can be an ancestor.
  Current `master` validates the release evidence even for older sources.
  If a client patch landed but acceptance failed, use that exact failed run
  and SHA. Only the disable operation accepts this evidence: the recorded
  attempt, successful base, unchanged backends, schema, infrastructure and
  all ten serving digests must agree. The operation never takes over or
  releases a failed rollout's lock, and does not certify it for reuse.
- **Recovery:** `oci-release-baseline-<run>-1` records the pre-release
  digests, not an authorization to deploy them. The older
  `oci-production-rollback.yml` expects a different baseline format. Restore
  compatible client source through `dev` and `master` and release it as a
  new generation. Never target a failed generation or an older reader that
  cannot handle data written by the newer generation.

## Infrastructure

`oci-infrastructure.yml` provisions and finalizes the runtime (`prepare`,
`finalize`, plus bounded disk diagnosis and recovery phases). Finalize takes
its inputs from a successful `oci-capacity-acquire.yml` run and a
`ghcr-package-management.yml` `validate` run. Since #1223 the finalize
ingress Helm upgrade preserves an active write fence instead of resetting it. See [[Infrastructure]] for the
runtime and disk details.

## Documentation impact

Every change records documentation impact. Public behavior, architecture,
security, infrastructure, quality, release, UI/UX or agent changes update the
canonical `docs/wiki/` pages in the same PR. After merge the pages are
published to the GitHub wiki byte-for-byte from the merged commit. Private
runtime identifiers, credentials and approval records stay out of the wiki.

## Related pages

- [[Quality Gates]]
- [[Agents]]
- [[Infrastructure]]
- [[Live Betting Production]]
- [[Security]]
- [[Engineering Learnings]]
