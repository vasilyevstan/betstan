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

### Phase A: fenced, with the database operation lock held

1. Verify the exact `master` head, its image build and the finalized
   infrastructure.
2. Read the maintenance fence state.
3. Prune unreferenced application images and preload the candidate images.
   The step fails when the raw root filesystem would exceed 70%.
4. Take the Mongo operation lock. An expired lease left by a failed run is
   reclaimed.
5. Upload the running deployment set as the `oci-release-baseline-<run>-1`
   artifact.
6. Hold the maintenance fence (idempotent from any state, including an outage with writers already at zero) and run migrations and backfills.
7. Deploy the digests, bind release evidence to the deployment provenance and
   run the fenced validation loop.
8. Release the lock, then release the fence.

On a Phase A failure the workflow re-holds the writers at zero replicas,
keeps production fenced and releases the lock. Fix forward with a new `master`
SHA and a new `oci-release` run, which starts from the held state.

**Maintenance banner.** While the fence is installed, the ingress answers
`GET /maintenance.json` with `{"maintenance":true}` (`no-store`); without the
fence the client's own file returns `{"maintenance":false}`. The client checks
it on load, every 30 seconds while the tab is visible and when the tab becomes
visible again, and shows "Scheduled maintenance: betting is temporarily
paused." under the header. Every write, including that path, still returns 503.
`fence-status` accepts the previous fenced snippet and `fence-writes` upgrades
it. A release can show the banner only when its fence starts after a client
that polls is already deployed.

**Why every release is fenced.** A client-only release without the fence was
evaluated and not adopted: every build produces new digests for all images,
and deploy and readiness require the exact per-service provenance digest set,
so deploying one image would mix provenance. The fence lasts about 18 minutes,
about 12 of which are the backfill and slip-index migration jobs, which are
normally no-ops. Skipping them when a fenced dry-run proves the data complete
is the next safe way to shorten it.

### Phase B: unfenced and dark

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

- **Kill switch:** `oci-live-betting-disable.yml` disables new live kickoffs
  on the deployed SHA without redeploying.
- **Rollback:** redeploy the previous digest set recorded in the
  `oci-release-baseline-<run>-1` artifact with `oci-production-rollback.yml`.
  A generation that failed its own release is never a rollback target.
  Rollback must stay compatible with data written by the newer generation;
  otherwise fix forward.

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
