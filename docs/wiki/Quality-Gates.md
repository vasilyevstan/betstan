# Quality Gates

BetStan uses layered evidence. A passing unit test is not enough for a
cross-service feature, and a successful deployment command is not proof that
production is healthy. Evidence belongs to an exact immutable SHA.

## Required checks

| Branch | Required checks |
|---|---|
| `dev` | `publish-current-pr-snapshot`, `pr-quality-gates`, `oci-validate` |
| `master` | `branch-policy/master`, `pr-quality-gates/master`, `oci-validate` |

Skipped, stale, pending, neutral or unrelated checks are not success. Read
live branch protection for the authoritative names.

- **`branch-policy`** (`.github/workflows/branch-policy.yml`) is the trusted
  publisher. It enforces the branch pair (feature branches into `dev`, only
  `dev` into `master`), consumes the `production-build` result and writes the
  base-scoped `publish-current-pr-snapshot`, `pr-quality-gates/<base>` and
  `branch-policy/<base>` statuses on the PR head and its merge snapshot.
- **`production-build`** runs CI for PRs into `dev` and `master` and for
  `master` pushes:

| Area | What it proves |
|---|---|
| Manifest validation | Kubernetes YAML parses |
| Infrastructure hygiene | No hard-coded secrets; safe local-dev host and API routing |
| Script validation | Deployment and runtime scripts parse; focused contract tests pass |
| Workflow trigger guard | Production-capable workflows keep their triggers and trust boundaries |
| Deployment safety contracts | Readiness, rollback and recovery invariants stay intact |
| Auth container smoke | A production-built Auth container starts and serves the expected API |
| Service coverage | Affected packages pass typecheck and tests with at least 80% line and branch coverage |
| Client build | The React application builds; the mocked Playwright suite passes |

  Changed paths select coverage, Auth smoke and runtime checks. Full coverage
  starts with Client, Resulting and Moderation in the existing three slots.
  Client runs the full mocked browser suite with two workers. Runtime checks
  report policy and provenance separately from inventory and Mongo recovery.
  Title and body edits do not start source validation.
- **`oci-validate`** is a read-only, PR-only aggregate. Its scope job first
  checks agent and documentation size budgets on every PR, docs-only and
  promotions included, so a budget failure appears within a minute. It then
  selects scope: OCI health-only changes run the focused health and GHCR contracts;
  other `infra/` or workflow changes run the offline contract suite in
  parallel shards (40-minute limit each, fail-fast); unaffected changes pass
  through an explicit no-OCI-impact sentinel. A cancelled, skipped or timed
  out shard fails the aggregate.

Heavy contract suites self-select through `infra/ci/suite_gate.py` and run
whenever selection is uncertain. The scheduled `ci-full-nightly` workflow runs
every shard on `master` as a backstop.

## Promotion behaviour

A `dev` to `master` promotion must be up to date with `master` and merged with
a merge commit. Its `oci-validate` runs `mode=none`, because each `dev` PR
already ran the OCI contract suite. The `master` push then runs
`production-build` and `oci-production-build`; see [[Release Orchestration]].

## Approval

- CLI-created PRs labelled `copilot-cli-managed` merge on green checks without
  manual approval. Only Copilot CLI may add that label, only to its own PR.
- Human PRs need the owner's approval for the exact head.
- Merge with `gh pr merge <n> --merge --match-head-commit <sha>` once the
  required checks are green.
- `session:` and `feature:` labels from `pr-context-labels-stan.sh` are
  informational only.

## Trusted-check bootstrap

The publisher only trusts a quality workflow that matches the default branch.
Prefer extending a guard `production-build.yml` already runs. Changing that
workflow needs a separately promoted one-use exact-blob authorization in the
publisher, removed after use. If the publisher shows a zero-job
`startup_failure`, check the repository Actions event policy for
`branch-policy.yml`; do not edit branch protection or write statuses by hand.

For transient repository or job-list read errors, the publisher makes at
most three attempts. If a job reports `in_progress` with a `success`
conclusion, it rereads the same run attempt from page one rather than
combining pages. A conflicting identity, failed aggregate or unresolved
snapshot cannot pass. These retries never repeat a write or restart a build.

## Proportionate verification

- One accountable owner runs the smallest existing check covering the exact
  diff, then CI validates the final SHA. Do not rerun unchanged tests.
- Changes to authorization, CI trust, release authority, writer ownership,
  data integrity, migration or recovery need independent verification by
  someone other than the author.
- Fix failures at their root cause; never weaken assertions, coverage or
  exact-SHA gates to get green.
- A rerun cannot replace first-attempt provenance where a contract requires
  attempt one.

## Application test layers

- **Services:** Jest, TypeScript checks, in-memory MongoDB and controlled
  RabbitMQ channels cover routes, models, listeners, publishers, retries,
  idempotency, compatibility and concurrency. Fallback routes are tested with
  repeated unmatched requests followed by a valid route.
- **Common package:** compiles independently, passes current and legacy AMQP
  type checks and runtime tests, and builds the exact packed artifact.
- **Client:** React tests plus Playwright for event states, the Slip window,
  responsive layouts, themes, keyboard access, alignment and overflow.
  Rendered evidence is needed when a claim depends on geometry or interaction.

## Domain gates

- **Messaging:** old and new producers and consumers overlap safely;
  duplicates and reordering are harmless; pending publication survives
  restart; selection and settlement stay ID-based.
- **Live betting:** deterministic corpus tests; restart reproduces the same
  outcome; quote, phase, market and settlement transitions are monotonic;
  every material validity-window advance receives a new quote version even
  when odds stay equal; live and pre-match slips never mix.
- **UI/UX:** see [[UI UX Consistency]].

## Production acceptance

Both release paths verify the expected digests, health, routing, TLS, APIs,
SSE, queues, consumers and storage. Client-only releases keep the committed
live backend running and verify the new browser revision. Full releases also
require the live acceptance journey to complete without page, console, API or
log errors before activation is committed.

The journey and the public smoke print each test and step live, plus timed
phase markers such as `[journey +412s] in-play LIVE placement`. A failure names
its phase and, for an HTTP step, the request, status and error message. The
release evidence includes `summary.json` under `public-validation/e2e-*`
and, for the full journey, `live/playwright`. It lists test titles, results,
durations, named phases and, for a client rollout, the expected client SHA.
Raw error contexts, HTML, traces, videos and
screenshots can record typed values and are not retained in public release
evidence. Mocked client CI failures still upload the HTML report and results.
The journey keeps the natural full football match (up to
13 minutes): it is the only end-to-end proof of every phase, rotating market
and settlement, and match duration is a global simulator setting.

## Documentation quality

Every change records documentation impact. Canonical wiki pages change in the
same PR as the behavior they describe. Contract tests require the handbook
pages and navigation and reject sensitive public content such as private
paths, credentials and globally routable addresses.

## Related pages

- [[Agents]]
- [[Security]]
- [[Release Orchestration]]
- [[UI UX Consistency]]
