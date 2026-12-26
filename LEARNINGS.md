# BetStan engineering lessons

Working guide, not policy: [CONTRIBUTING.md](CONTRIBUTING.md) owns rules, [agent roles](.github/agents/README.md) own routing, and history lives in [Engineering Learnings](docs/wiki/Engineering-Learnings.md).

## Delivery and CI

- Report source, deploy, activation and health separately; a merged fix or green build is not restored production.
- Force a browser failure before publishing diagnostics: even with tracing off, Playwright can write a raw error context.
- Wait with bounded polling, never `gh pr checks --watch`: the `trusted-quality-transition/*` ledger stays pending by design.
- Distinguish a failed build from a failed evidence read. Re-read transient snapshots from page one with a bound; never replay writes, mix attempts or replace a one-use run.
- Route PR suites via `suite-gate`; keep `cancel-in-progress: false` and policy `queue: max`.
- Fix a flaky test on first failure: a red `master` build leaves its SHA without OCI images.

## Contracts, messaging and data

- `common/` source is ahead of consumer pins: validate packed bytes and lock-exact rolling combinations. Teach readers a value before activating its producer.
- Keep presentation metadata out of persisted objects that predecessor writers copy.
- Persist publication intent; duplicates, delays and reordering are normal. Broker readiness is not consumer readiness.
- Attach optional AMQP channel error/close handlers before awaiting declarations. An unhandled amqplib channel error can close the shared connection; promise-rejection mocks do not prove business-channel isolation.
- A new listener needs its `oci_application_rabbitmq_queue_names` entry, or the deploy fails fenced.
- Scope mutations atomically by identity, owner, state, revision and fingerprint; handle versionless rows and empty terminal aggregates.

## Betting integrity

- Persist deterministic play; test live admission against Event's real catalogue.
- One quote identity must map to one validity interval; a material change creates a new quote version even with unchanged prices.
- Compare submission time with expiry and the earliest authority-ending boundary, including equality. Use exact IDs, never position.

## UI, timelines and access

- Preserve selection identity and focus when order changes.
- Claim complete history only with valid cumulative producer evidence; partial inputs stay partial.
- Navigation is not access. Smoke-test activation with real flags and services.
- Revalidate persisted roles server-side; isolate synthetic fixtures. Do not add retries to disguise stale authority.
- Shared CSS changes require the [cross-route design sweep](docs/wiki/UI-UX-Consistency.md).

## Release and infrastructure

- Validate every prerequisite before one-use authority and preserve lineage; a post-claim revalidation must not treat its own claim as foreign.
- Test each emitted authority profile end-to-end with its real native-input parser.
- File seals bind inode, never `st_dev`.
- Fenced data recovery stops every writer: use it only for data, never for an app, probe or telemetry fault.
- Live acceptance tolerates legal transient states (resulted fixtures, retryable authority) via bounded reason-specific retries.
- Capture curl's own exit code, not the status of `!`. A heartbeat before a broken connection does not prove stream health.
- A withheld k3s checkpoint may recover via APT/journal at the same SHA; CRI reclaim needs a new SHA.
- Read failures mean unknown. Bind cloud credentials on every Actions step. Redirects exempt `/.well-known/acme-challenge/`; prove renewal.
