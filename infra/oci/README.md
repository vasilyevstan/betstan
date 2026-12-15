# BetStan OCI Always Free production

OCI is BetStan's primary production path. The canonical URL is
`https://betstan.xyz`; `www.betstan.xyz` redirects permanently to the apex,
and the load-balancer-derived `nip.io` host remains diagnostic. Azure
deployment automation remains available for an explicitly approved future
recreation, but no Azure workload may replace or alter OCI implicitly.

This directory is the Oracle Cloud Infrastructure production path. Migration
does not alter canonical DNS or reuse Azure credentials outside its protected
source-only workflow. Azure remains the frozen recovery source until the OCI
replacement passes; Azure deletion is a later operation outside this path.
The preferred target is one directly launched `VM.Standard.A1.Flex` VM
(2 OCPUs, 12 GiB) running pinned single-node k3s, one 50 GiB Mongo block
volume, and one 10/10 Mbps flexible load balancer. The existing OKE Basic path
remains an explicit fallback selected with `OCI_RUNTIME_MODE=oke`.

## Safety contract

- Run only in the dedicated compartment identified by
  `OCI_COMPARTMENT_OCID`; resources are never discovered by name alone.
- Runtime selection is explicit. Scripts never fall from k3s to OKE or from
  OKE to k3s.
- The tenancy home region, pinned runtime image, and pinned Kubernetes
  distribution are required inputs. Scripts stop rather than guessing
  region-specific or potentially billable values.
- `OCI_A1_OCPUS=2`, `OCI_A1_MEMORY_GB=12`,
  `OCI_MONGO_VOLUME_GB=50`, `OCI_LB_MIN_MBPS=10`,
  `OCI_LB_MAX_MBPS=10`, and `OCI_EXPECTED_MONTHLY_COST=0` are immutable
  Free Tier gates.
- Application images are public GHCR images in exactly
  `ghcr.io/vasilyevstan/betstan-images`; OCI remains the runtime provider, not
  the application registry. Each service uses the immutable
  `arm64-<service>-<full-source-sha>` tag only as publication evidence and is
  deployed by `@sha256` digest only. The public package must first be made
  public once in GitHub Package settings after the protected sentinel
  bootstrap; workflow validation proves metadata, repository linkage, and an
  unauthenticated pull before a build or infrastructure finalization succeeds.
  k3s uses no GHCR imagePullSecret or long-lived registry token.
- `ghcr-package-management` validates before pruning. It protects the
  bootstrap sentinel, current candidate, deployed generation, and one
  compatible last-known-good generation. Each protected generation is rebound
  to its exact unexpired build plus successful deployment, or to its exact
  completed cache-recovery artifact, and is anonymously reverified; a
  recovered baseline is never represented as a normal GHCR build. Package
  metadata uses the account-scoped GitHub Packages API. Untagged child/staging
  manifests are recorded but do not invalidate otherwise complete immutable
  generations. Mixed, partial, ambiguous, or all-version deletion plans fail
  closed.
  Legacy OCIR inventory/prune evidence remains retirement-only and has no
  forward deployment authority. In GHCR mode OCI finalization requires the
  former `${OCI_IMAGE_PREFIX}_images` repository to be absent with zero
  application images.
- [GitHub Packages billing documentation](https://docs.github.com/billing/concepts/product-billing/github-packages)
  currently describes public Container Registry package storage and bandwidth
  as free. This is not a perpetual-cost guarantee: retain GitHub's documented
  one-month notice policy for pricing-policy changes in operational review,
  and do not add a paid registry as fallback.
- OCI CLI execution is fail-closed on the reviewed `3.90.0` client version.
- There is no paid shape, enhanced-cluster, NAT gateway, extra node, extra
  Mongo, or alternate load-balancer fallback.
- Only the OCI load balancer exposes ports 80/443. In k3s mode, ingress-nginx
  uses fixed NodePorts 30080/30443 and the Kubernetes API is reachable only
  through a short-lived OCI Bastion SSH session and a target-loopback tunnel.
  The runner pins the target host key through OCI Instance Agent Run Command
  before SSH. The same authenticated command independently observes the
  regional Bastion ED25519 key; authenticated session metadata takes
  precedence when OCI supplies it, while the command-attested key is the
  fail-closed fallback because ACTIVE port-forwarding sessions can return null
  `bastion-public-host-key-info`. The command returns both keys with
  node-generated SHA-256 values because Oracle Cloud Agent 1.61 can omit the
  response `text-sha256`; any OCI checksum that is present is verified as an
  additional integrity boundary. A healthy command may remain `ACCEPTED` for
  more than three minutes, so access setup uses a bounded five-minute poll
  window. Imported k3s kubeconfigs are reduced to one loopback cluster and
  inline certificates; executable providers, tokens, proxies, and external
  credential files are rejected before any API request.
  Mongo and RabbitMQ remain `ClusterIP`.
- The apex and `www` A records must equal exact load-balancer provenance and
  must not have a conflicting AAAA record. Canonical and diagnostic
  certificates must be trusted and Ready before migration or deployment is
  healthy.
- The Kustomize overlay explicitly lists ten application manifests,
  RabbitMQ, and `auth-mongo-depl.yaml`. It never traverses
  `infra/k8s/legacy-mongo`.
- Application images use immutable public GHCR digests. The upstream Node, nginx,
  Mongo, and RabbitMQ images are also pinned by verified multi-architecture
  index digest.

### Operator invariants

- Provisioning, deploy, rollback, runner access, migration and deletion are
  separate approvals; manual agent invocation grants none of them. Never use
  Azure credentials here, and preserve the retained Mongo volume.
- Verify runtime identity before every command with an isolated `HOME` and
  `KUBECONFIG`. For OKE, the kubeconfig exec arguments contain the exact
  cluster OCID; for k3s, verify the recorded instance and runtime identity.
- OKE runner access is one tagged `/32` NSG rule revoked by exact rule ID; k3s
  uses per-job keys, one Bastion session and a loopback tunnel. Always clean
  up sessions, rules, tunnels and keys.
- Deploy exact digests sequentially: Mongo, RabbitMQ, backends, client,
  ingress.
- GoDaddy DNS is external; never use registrar credentials. Never weaken TLS,
  use `curl --insecure`, repeatedly delete certificates, replace the load
  balancer or change DNS because one check failed. Load-balancer replacement
  needs separate approval and never overlaps two paid load balancers.
- Never delete resources because health failed; wait for terminal
  asynchronous deletion.
- Health-only work runs only checked-in health scripts and grants no mutation
  authority. The full loop covers a Ready ARM64 node, workloads, digest parity,
  restart/OOM evidence, the retained volume and eight databases, RabbitMQ
  consumers, canonical TLS and API JSON, the `www` redirect, a real user
  journey and zero-cost inventory. CLI success or a manifest apply is not
  health.

## Configuration

Copy `config/free-tier.env.example` outside version control, fill every
`REQUIRED` value, and source it. Never put credentials, real OCIDs, or
kubeconfigs in the repository.

The GitHub environments use the variables and secrets approved in the plan:

- Environments: `oci-build`, `oci-capacity-acquire`,
  `oci-infrastructure`, `oci-production`, `oci-migration`, and the stop-only
  `azure-migration-recovery`.
- OCI CLI mapping:
  `OCI_CLI_USER`, `OCI_CLI_TENANCY`, `OCI_CLI_FINGERPRINT`,
  `OCI_CLI_KEY_CONTENT`, and `OCI_CLI_REGION`.
- GHCR publication uses only the repository-scoped `GITHUB_TOKEN` with
  `packages: write`, authenticated as the workflow actor. Package metadata
  and retention REST calls use that token by default; if GitHub has not
  granted this repository package-admin access, the optional protected
  `GHCR_PACKAGE_ADMIN_TOKEN` secret may contain a classic PAT scoped only to
  `read:packages` and `delete:packages`. That fallback is never used to push
  images or by the runtime. No OCI registry credential or runtime registry
  credential is accepted. The build workflow never receives an OCI API
  signing key.
- Direct k3s uses one unencrypted ED25519 host key pair. Store only
  `OCI_K3S_SSH_PUBLIC_KEY` in `oci-capacity-acquire`; store
  `OCI_K3S_SSH_PRIVATE_KEY` as a protected secret in `oci-infrastructure`,
  `oci-production`, and `oci-migration`. The private key is exposed only to
  each workflow's k3s access-opening step, is checked against acquisition
  provenance, and is deleted after the API tunnel is established unless
  infrastructure finalization still requires target SSH.

Additional account-derived variables are intentionally required:

- `OCI_RUNTIME_MODE`
- `OCI_K3S_IMAGE_OCID`, `OCI_K3S_VERSION`, and
  `OCI_K3S_BINARY_SHA256` for direct k3s
- `OCI_AVAILABILITY_DOMAIN`
- `OCI_KUBERNETES_VERSION`
- `OCI_NODE_IMAGE_OCID`
- `OCI_CERT_EMAIL`
- `OCI_CANONICAL_HOST=betstan.xyz`
- `OCI_REDIRECT_HOST=www.betstan.xyz`
- `AZURE_EXPECTED_CLUSTER_RESOURCE_ID_SHA256`,
  `AZURE_EXPECTED_CLUSTER_SERVER_SHA256` for migration only
- `AZURE_MIGRATION_RECOVERY_RESOURCE_GROUP`,
  `AZURE_MIGRATION_RECOVERY_CLUSTER_NAME`,
  `AZURE_MIGRATION_RECOVERY_CLUSTER_RESOURCE_ID_SHA256`, and
  `AZURE_MIGRATION_RECOVERY_CLUSTER_SERVER_SHA256` for stop-only recovery
- `OCI_MIGRATION_RECOVERY_SOURCE_SHA`, `OCI_MIGRATION_RECOVERY_RUN_ID`,
  `OCI_MIGRATION_RECOVERY_RUN_ATTEMPT`,
  `OCI_MIGRATION_RECOVERY_MIGRATION_ID`, and
  `OCI_MIGRATION_RECOVERY_FENCING_GENERATION` for the exact interrupted
  migration journal

`azure-migration-recovery` uses only
`AZURE_MIGRATION_RECOVERY_CREDENTIALS`. That identity may read the exact
cluster and migration ConfigMaps, scale the known Azure ingress/application
deployments to zero, stop `betstan-aks`, and cancel only a conclusively stale
exact migration run. It cannot start, create, resize, delete, or access OCI.
The schedule remains inert unless
`OCI_MIGRATION_RECOVERY_ENABLED=true`; a manual dispatch auto-approves only
with its exact Copilot CLI authority record, otherwise it remains personally
gated.
An armed schedule also requires
`OCI_MIGRATION_RECOVERY_ARM_UNTIL_EPOCH` to be in the future and no more than
24 hours away.
`OCI_MIGRATION_STALE_HEARTBEAT_SECONDS` defaults to the bounded 3600-second
window so protected and public validation are not mistaken for a hung run.
The expected SHA, run, attempt, migration ID, and fencing generation must be
set immediately after dispatch and before approving `oci-migration`; recovery
checks those values against both the workflow run and Azure journal. Set and
clear these variables in the `azure-migration-recovery` environment; an
environment value overrides a repository value with the same name.

## Held-baseline incident restoration

`oci-live-data-incident-restore` is a one-off recovery path bound to the
sealed `infra/oci/incident/manifest.json`; it is not a rollback framework.
Normal recovery follows
[Release Orchestration](../../docs/wiki/Release-Orchestration.md#kill-switch-and-rollback).

## Capacity-acquirer IAM

The capacity-acquirer identity needs only `VOLUME_INSPECT`, `VOLUME_UPDATE`,
and `VOLUME_DELETE` in the deployment compartment for boot-volume
reconciliation. OCI authorizes boot-volume operations with `VOLUME_*`
permissions; `boot-volumes` is not an individual IAM resource type.

## Offline validation

```bash
./infra/oci/tests/run-contracts.sh
```

The tests parse every OCI YAML file, check every shell script with `bash -n`,
render the explicit overlay with sanitized fixture provenance, verify the exact
`Bound` `gaming-auth-mongo-data` shared claim with no additional Mongo PVC,
verify the single Mongo/load balancer and canonical/redirect/diagnostic ingress
and certificate contracts, verify the k3s local-PV and Bastion cleanup
contracts, reject mixed OKE/k3s inventory, mutable application images, and
legacy Mongo, check credential separation, and exercise health failure
fixtures. The entrypoint also validates shared migration-success provenance,
temporary Azure identity retirement, the read-only terminal audit, and
concurrent retirement fixture isolation without masking failed suites.

## Operator sequence

1. Set `OCI_RUNTIME_MODE=k3s`. `scripts/preflight.sh` validates constants,
   identity, home region, pinned image, and existing inventory.
2. After the migration commit reaches `master`, run the protected
   `ghcr-package-management` bootstrap once, then change the package
   visibility to **Public** in GitHub Package settings. Do not dispatch its
   validate phase yet: validation requires both a complete candidate
   generation and a recovered or deployed generation. The first automatic
   `oci-production-build` may have failed before the package existed; in that
   case dispatch the bounded `repair-build` phase against that exact failed
   first attempt and its successful `production-build` upstream.
   `scripts/build-images.sh` then builds ARM64 images into public GHCR; the
   production workflow records immutable
   provider/host/repository/tag/manifest/platform/build lineage and proves
   every digest can be pulled anonymously after logout. The workflow cannot
   reuse OCIR provenance; reuse is limited to a trusted first-attempt GHCR
   generation with unchanged image inputs. Publication stages each image by
   digest before assigning its exact tag. If a first-attempt build terminates
   after publishing only part of a generation, do not rerun it: dispatch the
   policy-bound `repair-build` package phase with that failed run and its exact
   successful `production-build` upstream. A Copilot CLI dispatch uses its
   private exact-run authority record; a direct human dispatch remains
   personally gated. The new first-attempt build reads the failed run's
   `oci-image-plan` artifact. It verifies reused tags against the original
   digests and rebuilds other images, adopting existing tags only when their
   ARM64 platform digest matches. It preserves the verified existing manifest
   identity and publishes missing tags. Full and repair builds derive
   `SOURCE_DATE_EPOCH` from the source commit and pin BuildKit timestamp,
   compatibility, media-type, and compression behavior so this equality test
   is a reproducible-build check rather than an assumption.

   Before any restart or deployment after OCIR deletion, prioritize the
   protected `oci-ghcr-cache-recovery` workflow if the live k3s baseline is
   still OCIR. It follows the same CLI-origin record or human-approval rule.
   Select the successful infrastructure **finalize** run for the same
   historical baseline SHA; recovery binds its runtime fingerprint and public
   endpoints to the historical deployment while executing the current master
   safety code, so no new infrastructure finalization is required first. It
   compares an independently captured nine-service live deployment/image-ID
   inventory to historical trusted provenance, exports those exact containerd
   cache images to unique temporary node files, validates each tar remotely,
   streams it over the protected Bastion tunnel, and requires matching bounded
   remote/local size and SHA-256 before deleting the node copy. It uploads the
   exact ARM64 manifest/config/layer blobs from each validated OCI archive
   without a Docker load/repack cycle. It pushes only from the runner, never
   sends a GHCR token to the node, and never silently rebuilds a historical
   baseline. GHCR upload sessions must remain on its exact registry/repository,
   use a singular `upload` or plural `uploads` path, and end in one bounded
   URL-unreserved opaque identifier. Target SSH uses the retained dedicated
   known-hosts file and the exact instance OCID as `HostKeyAlias`. Only after
   anonymous
   remote verification of all nine recovered GHCR digests does it capture and
   upload a hash-bound transition plan plus the original RabbitMQ queue
   baseline. That upload completes before the first Deployment mutation. The
   workflow then rebinds the nine application Deployments sequentially and
   verifies each rollout's serving ARM64 platform digest; Mongo and RabbitMQ
   are not changed.
   Public recovery validation permits the historical baseline's legacy
   Backoffice navigation only for that job. All ordinary validation retains
   the strict persisted-role UI assertion, which current client and backoffice
   authorization suites cover independently.
   Rollback-readiness and public Playwright checks then run while `ocir-pull`
   remains intact. Only after both pass does the final job remove the
   service-account reference and secret and delete the exact empty
   `${OCI_IMAGE_PREFIX}_images` repository. Its final artifact records
   historical build lineage separately from recovery/transition lineage and
   a hash-bound transition plan. An interrupted run is safely redispatched by
   explicitly selecting its failed or cancelled first-attempt run ID. The new
   run validates that run and its source/image/infrastructure hashes,
   downloads the immutable plan artifact, preserves the original transition
   plan and RabbitMQ baseline byte-for-byte, and changes only the plan carrier
   lineage before upload. Existing exact tags are adopted only after their
   ARM64 digest matches the trusted cached platform, already rebound
   Deployments are reverified, and credentials remain intact while any OCIR
   Deployment is pending. A
   cache/provenance mismatch, non-empty repository at retirement, or
   unrecognized mixed runtime/credential state remains a `NO_GO`.

   Once candidate publication and baseline recovery are both complete,
   dispatch `ghcr-package-management` phase `validate`. Bind the candidate to
   its build artifact, a normally deployed generation to both build and
   deployment artifacts (including `oci-release` evidence), and a recovered generation to its terminal recovery
   artifact. Every explicitly obsolete generation is also bound to its exact
   successful build artifact during validation. The immutable validation
   artifact records normalized package/tag state, the derived
   generation-to-version map, and a deletion plan; its summary hash-binds all
   three files before apply or archival.
   Reused images may place tags from several source SHAs on one GHCR version;
   keep entire generations connected to any retained version. This protects
   a generation's unique client when its backends are shared. A prune retry accepts only the planned version IDs
   already missing, deletes the remaining IDs, then re-reads GHCR and proves
   the terminal state equals the validated state minus the plan. Then run
   current-master infrastructure finalization with that
   package-validation evidence. A later data baseline may use the recovery
   only by passing its exact successful first-attempt recovery run ID;
   ordinary releases use `0`.

   The legacy `validate-registry` and `prune-registry` OCIR controls are no
   longer dispatchable and their job is hard-disabled. Historical code remains
   temporarily for audit continuity only. Forward package validation and
   retention use `ghcr-package-management`; recovery deletes only the exact
   empty legacy OCIR repository after public validation. This implements
   [issue #284](https://github.com/vasilyevstan/betstan/issues/284) without
   preserving a second application-image control plane.
3. Dispatch `oci-infrastructure` with phase `prepare`.
   `scripts/provision.sh cloud` creates/reconciles only the VCN, Internet
   Gateway, public/restricted subnets, NSGs, and OCI Bastion.
4. Set the repository-scoped variable `OCI_CAPACITY_CATCHER_ENABLED=true`
   only after the quota, IAM, network, registry, and zero-cost gates pass.
   The `oci-capacity-acquire` workflow checks every Frankfurt AD every five
   minutes, makes at most one real launch attempt per run, and permanently
   stops launching after one valid managed VM exists.
   Keep the variable `false` for an isolated manual attempt; a manual dispatch
   requires the exact current master SHA and does not enable scheduled runs.
5. Dispatch `oci-infrastructure` with phase `finalize` after acquisition.
   `scripts/configure-k3s-access.sh` opens one ephemeral Bastion
   port-forwarding session to target SSH, then tunnels the k3s API through
   the target loopback interface. This avoids both Managed SSH, which OCI
   Bastion does not support for Ubuntu on Ampere A1, and the OCI Ubuntu host
   firewall that rejects direct non-SSH input. Because session `ACTIVE` can
   precede endpoint readiness, the operator retries only the tunnel against
   that same session with bounded backoff and exact PID cleanup.
   Finalize first invalidates any stale release checkpoint, validates the
   registry candidates, opens access, and always runs
   `scripts/finalize-k3s.sh` to mount the Mongo volume, install ingress-nginx
   and cert-manager, and reconcile the fixed 10/10 Mbps OCI load balancer.
   Registry validation proves availability, not node residency. When it
   succeeds, finalize preloads the ten service-sorted immutable public GHCR
   references through the node's native anonymous `k3s crictl` endpoint,
   sequentially and without credentials. Every attempted pull has a fresh raw
   root `df` byte measurement immediately before and after it; a failed pull
   still receives the post-attempt measurement when available. Invalid
   evidence, unavailable bytes, a value above the exact 70-percent boundary,
   or a failed pull stops before the next image and withholds release
   eligibility. Preload never deletes images, prunes data, runs APT cleanup,
   retries, or falls back to another image tool.

   Only after preload completes does the existing aggregate diagnosis inspect
   complete candidate and rollback CRI residency and write a checkpoint.
   Preload success alone grants no residency authority. Candidate verification
   or candidacy-preload failure can therefore leave infrastructure finalize
   successful while release eligibility remains withheld; fatal provenance,
   access, host-identity, transport, finalizer, cleanup, and artifact failures
   still fail infrastructure. The protected disk-recovery path remains
   available independently.

   Non-CRI disk recovery keeps that standalone finalize authority unchanged.
   The distinct protected `oci-k3s-disk-reclaim-journal` operation accepts only
   `system-journal` with `reclaim_image_ids=[]`. Bound and fresh journal evidence
   must prove the fixed `/var/log/journal` path is a real directory on the root
   filesystem and exceeds 536870912 bytes. Planning rejects gross journal bytes
   smaller than the larger fresh raw-root/kubelet excess without persisting a
   derived projection or promising exact recoverability. Broad `system-logs`
   totals and legacy diagnosis without journal evidence cannot authorize it.
   The fixed mutation is exactly `journalctl --rotate` followed by
   `journalctl --directory=/var/log/journal --vacuum-size=536870912`, once each;
   no caller path/size, environment override, retry, volatile-journal vacuum,
   generic deletion, APT, or CRI fallback is permitted.
   The fixed retained target is 512 MiB (536870912 bytes). Vacuuming irreversibly
   deletes archived persistent-journal logs; neither source nor application
   rollback can restore those archives. Active files, allocation granularity,
   and concurrent writes mean the target guarantees neither an exact total
   directory size nor a particular amount of recovered root space.

   Public runtime v3 carries the seventh persistent-journal consumer and strict
   directory/filesystem evidence. The v1/v2 six-consumer readers and held runtime
   v1 remain unchanged, as do diagnosis v2, reclaim plan v1, reclaim v1, and
   checkpoint v1. Older control readers reject runtime v3 and journal-backed
   checkpoints. Application rollback must retain compatible current control
   code; never downgrade readers or relabel retained evidence to bypass that
   rejection. Failed rotation or vacuum skips preload but still attempts
   post-runtime/capacity capture and withholds any checkpoint. Journal bytes
   must decrease from both bound and fresh measurements, with unchanged
   identity/workload/queue/public state and both post-filesystem limits passing.

   After its bound diagnosis passes fresh validation and the selected cleanup
   succeeds once, it service-sorts the ten exact candidate references from the
   diagnosis itself and invokes the same native candidate preload once. It
   does not re-authorize those references from the current candidate TSV.
   Preload status is recorded before the mandatory post snapshot, capacity
   check, and durable reclaim finalization. Status `20` is not retried: valid
   cleanup postconditions may remain `RECLAIMED`, but the release checkpoint is
   withheld with reason `candidate_preload`; a non-`20` preload failure remains
   fatal after post evidence capture where possible. The CRI reclaim path is
   unchanged and does not preload candidates.

   Non-CRI finalization permits only uniquely proven diagnosis-candidate CRI
   additions; removals and foreign or ambiguous additions fail closed.
   `oci-release` does not need a disk checkpoint: it binds the latest finalized
   infrastructure (an ancestor source) and runs `prune-held` and `preload`
   inline against that instance, with the same 70% raw-root limit.
6. Release with `oci-release` on the exact `master` head. Full releases
   migrate and deploy under the write fence. A proven client-only build
   rolls just the client under the operation lock with live betting on. See
   [Release Orchestration](../../docs/wiki/Release-Orchestration.md).
7. `scripts/deploy.sh` creates secrets without logging values, renders exact
   image digests, and deploys Mongo, RabbitMQ, backends, client, and ingress
   sequentially.
8. `agents/deploy-validation-loop-stan.sh` must pass canonical apex, permanent
   `www` redirect, diagnostic TLS, API, browser, cluster, zero-cost, validated
   shared-Mongo marker/lock, and exact `Bound` shared-PVC checks before the
   deployment is healthy. When the release changes a user-facing visual or
   interaction contract, its release evidence also includes an exact-head
   `betstan-ux-ui-expert: UX_REVIEW_PASSED` result naming the stable references,
   required fixes, and accepted semantic exceptions. UX is review evidence,
   not deployment authority. Require targeted rendered proof for factual
   geometry or interaction claims, but do not add a new visual-test matrix
   solely because the release contains UI changes.
9. Dispatch `oci-migrate` only with the exact current master SHA, successful
   first-attempt build/infrastructure/deploy run IDs,
   `replace_oci_data=true`, and the destructive confirmation. The workflow
   synchronously starts only the existing `betstan-aks`, freezes Azure
   ingress/applications while preserving all eight Mongo StatefulSets, and
   mirrors a monotonic heartbeat/fencing journal to Azure and OCI.
   `scripts/migrate-from-azure.sh` keeps all eight compressed, age-encrypted
   transfer archives only on ephemeral runner storage, validates them in an
   isolated disposable Mongo, then drops and exactly replaces the eight
   allowlisted OCI databases. It verifies canonical data and metadata
   signatures, starts only auth while ingress, RabbitMQ, and every other
   application remain stopped so its required index initialization can finish,
   then immediately locks Mongo and recertifies exact parity under that lock.
   It recreates the 17-queue RabbitMQ topology, starts passive consumers first
   and the autonomous gamemaster last, then requires the exact empty topology
   to converge within 45 seconds. It fences messaging before gamemaster's first
   60-second polling tick by removing the exact 17 application exchange
   bindings in one bounded in-pod batch while retaining queues, consumers, and
   writable declaration permissions. An ACL write denial is not used because
   it closes application channels and destabilizes consumers. Application
   readiness alone does not certify asynchronous broker registration.
   Finalization rechecks parity under all fences, records `cutover-committed`,
   quiesces the autonomous gamemaster, unlocks Mongo, restores the exact
   bindings by restarting passive consumers before gamemaster, and only then
   enables external writes.
   A pre-destructive failure restores OCI workload baselines. Any later
   pre-commit failure keeps OCI closed and marks `recovery-required`; a later
   full retry clears partial application databases and starts again from
   frozen Azure. A descendant deployment-only hotfix may reuse the exact
   image-equivalent deployed ancestor provenance only for that closed retry;
   the journal must independently prove the old owner is inactive, Azure is
   frozen, and OCI ingress, applications, and RabbitMQ remain at zero. A
   post-commit interruption is retried only forward through
   idempotent write unlock and completion; retry from Azure is permanently
   forbidden because OCI may already have accepted writes. No path reopens
   Azure writers, retains a data artifact, or rolls back to the previous OCI
   data.
9. Delete the exact Bastion session, restore the non-routable client CIDR,
   stop both exact tunnel PIDs, and remove ephemeral keys. Cleanup failure is
   a deployment failure.

With no reuse override, a `client/` change with at most accompanying `docs/`
changes can reuse the previous successful release's backend digests. A
`client` build chain records both builds; the client must be new and each
of the nine backend records must name the same prior source and build.
Repair verifies those tags against the original digests, not a rebuild with
different revision labels. Release rechecks the base, unchanged infrastructure,
permanent activation and the complete serving digest set before an image-only
client patch. A missing response requires monitor-mode proof of all serving
pod digests, rollout status and activation owner before unlocking. Without
that proof the lock stays held. A failed client rollout with authenticated
evidence can be targeted by the kill switch, never by reuse or rollback.
Full releases verify lock release before removing the write fence. A held
fence always takes the full release path.

For explicit whole-set reuse, the protected `oci-build` environment can define `OCI_REUSE_SOURCE_SHA` and
`OCI_REUSE_BUILD_RUN_ID` for a prior successful first-attempt OCI build.
`oci-production-build` reuses those verified immutable ARM64 digests only when
the prior commit is an ancestor and `.dockerignore`, all ten service trees,
`infra/oci/build`, and `scripts/build-images.sh` are unchanged. Any changed
image input uses the normal build path only after the reuse variables are
cleared and a fresh environment approval is obtained. Reuse creates new
exact-SHA tags without uploading duplicate layers and records both build runs
in provenance. The comparison also fingerprints the exact `lib.sh` functions
called by `build-images.sh`; unrelated infrastructure helpers do not force a
rebuild, while any transitive image-recipe change fails closed.
The privileged QEMU helper used by normal builds and cache recovery is pinned
by image digest as well as the setup action SHA; a mutable `binfmt` tag is not
release authority.

For OKE fallback, set `OCI_RUNTIME_MODE=oke`; the existing Basic-cluster,
runner-NSG, and managed-node-pool flow remains available.

### Manually dispatched workflows

Protected OCI workflows run on an exact `master` SHA in their protected
environment and are serialized through the `oci-control-plane` concurrency
group. The release, kill switch and rollback are described in
[Release Orchestration](../../docs/wiki/Release-Orchestration.md).

## Recovery and retirement

Read `LESSONS_LEARNED.md` before operating. A waiting environment approval is
not a hang. Recovery uses the journal SHA and fencing generation, not a newer
default branch. Provider deletion is asynchronous, and successful CLI output
does not prove terminal state.

Azure is no longer used. The former Azure retirement operators, identity
cleanup and terminal billing audit are archived, unexecuted, in
`archive/azure/`.
