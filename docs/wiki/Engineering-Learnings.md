# Engineering Learnings

## Purpose

This page keeps durable, still-true lessons from BetStan's history. It shares
principles and failure modes, not private operational records, identifiers,
credentials or recovery recipes. It creates no extra gates:
[CONTRIBUTING.md](https://github.com/vasilyevstan/betstan/blob/master/CONTRIBUTING.md)
owns branch and approval rules, [[Quality Gates]] the checks and
[[Release Orchestration]] the release runbook.

## Architecture and service boundaries

### Persist intent before publishing

A database write followed by a failed publish creates a split-brain outcome.
Critical mutations therefore persist a pending publication marker in the same
state change, publish with broker confirmation, and replay after restart until
confirmed. Rolling pods can still publish duplicates, so consumers remain
duplicate-safe, and creation retries need a stable request identity.

### Design for duplicate and reordered delivery

At-least-once messaging makes duplicates and reordering normal. Stable request
IDs, versions, sequences, terminal ledgers and parked updates make replay safe.
`APublisher.publish()` stamps the envelope timestamp at send time, so ordering
and idempotency use immutable event data such as server-generated
`submittedAt`, not transport time. Initialize a publisher once per listener,
not per message, and evolve producer and consumer schemas together.

### Isolate optional observers on shared broker connections

Register an optional AMQP channel's `error` and `close` handlers before awaiting
exchange declarations. An unhandled amqplib declaration error can propagate to
the shared connection and close business channels. Verify real channel-error
dispatch as well as rejected promises when testing isolation.

### Treat broker backpressure as a consistency boundary

One replica can process many unacknowledged messages concurrently. When a
consumer updates one aggregate through bounded compare-and-swap retries, its
prefetch limit and rollout strategy must preserve that write-concurrency
bound. A queue-only singleton needs a non-overlapping rollout; one replica
alone does not guarantee a single writer. Rejected async handlers need an
explicit shutdown path.

### Keep projections separate from authority

Browser projections and SSE streams improve responsiveness but never become
the authority for terminal state. SSE is a bounded hint: backpressure closes
the stream, clients reconnect, reconcile gaps through REST and reject
lower or equal snapshots. Periodic reconciliation still runs while SSE is
healthy.

### Make mixed-version behavior explicit

An additive field is safe only when old consumers ignore it, new consumers
default safely when it is absent, producer and consumer bounds agree and
rollback can read documents written by the new version. Ship readers that
accept a new value before producers persist it; that reader generation becomes
the rollback target. An older image that cannot replay acknowledged pending
writes is not a safe rollback merely because it starts.

### Make aggregate mutation predicates atomic

- Only the known empty-namespace error (code 26) permits guarded index
  initialization; other inspection errors fail.
- Raw inserts that bypass Mongoose `save()` need `__v: 0` when later writes
  use optimistic concurrency.
- Board revision and fingerprint are authorization evidence; every draft
  mutation rotates them, and write predicates bind owner, slip, kind, status
  and both values.
- Compose independent `$or` predicates under `$and`; spreading two `$or` keys
  silently drops one condition.
- Confirmation evidence is session-scoped so one device cannot authorize
  another device's stale tab.

## Betting and live-state correctness

### Bind a live selection to its quote

Live and pre-match selections use separate boards and one explicit `betKind`,
enforced by Slip and Moderation, not only the UI. A visible odds number is not authority. A live selection carries market,
market version, quote version, selection, selection time and validity
boundary, and Moderation rechecks them against history. One quote identity
maps to one validity boundary: a material expiry advance increments the quote
version even when odds stay equal. Submission time is captured once at the
atomic draft-to-submitted transition; missing, malformed or boundary-equal
evidence fails closed. Selection IDs outrank sides.

### Terminal state must be monotonic

Result, visibility and live-update writers use conditional writes and
sequence guards so delayed work cannot reopen or hide a finished event.
`EVENT_RESULT` stays terminal authority. Persist visibility intent separately
from runtime visibility. Messages that arrive before metadata create
fail-dark placeholders; duplicate-key races converge on the winning row.

### Realism is statistical, not theatrical

Deterministic corpus tests prove incidents occur realistically across halves
while individual matches may stay quiet. The simulation is pure and seeded,
with independent streams per incident category so a new draw does not change
existing golden simulations. Seeds never appear in public payloads.

### Repair persisted boards without reinterpreting bets

Fixing a price generator does not repair an already visible pool. Repairs use
the compatibility backfill, keep immutable selected-row snapshots so drafts
and bets stay unchanged, map outcomes by validated labels rather than array
positions, and bind updates to the exact scanned state so a concurrent result
becomes a mismatch instead of an overwrite.

### Separate public controls from privileged fixture access

Public Backoffice controls still need bounded input, atomic idempotent
terminal writes and correct `404`/`409` responses. Test the requested
capability, data and actions, not navigation; an obsolete negative mutation
probe must not create untracked data. Privileged synthetic-fixture access
rechecks persisted authorization server-side and fails closed; synthetic
acceptance events stay offline and excluded from ordinary REST/SSE. See
[[Security]].

## User experience

### Do not confuse a recent tail with a complete history

A bounded "last events" list is not a full match summary. Completeness needs
producer attestation from validated cumulative history; legacy or partial
data is labelled `Available timeline (N)` honestly.

### Preserve identity while changing presentation

Compact labels, sorting and responsive movement keep the original selection
ID, name, value and click payload together. Never reconnect values to options
by array index after sorting. A malformed board keeps its original order
rather than a partial sort.

### Consistency is measurable

Cross-card baselines, control bounds, touch targets, overflow, focus order
and responsive height are testable. Absence of overflow does not prove equal
tracks or aligned baselines; measure under matched fixture, viewport and font
conditions, and compare against accepted shared shells and tokens rather than
one screenshot. Mechanical checks can still miss composition problems; whole
task relationships need judgment. See [[UI UX Consistency]].

### Use available width; public means usable

Use the stage width and parallel regions before clipping or nested scrolling;
`auto-fit` avoids phantom tracks left by `auto-fill`. A visible navigation
item is not proof of access: public capabilities must work with real data for
every named authentication state.

## Testing

### Test the invariant with faithful fixtures

- Use seed corpora, every result/full-time interleaving, duplicates,
  reordering, asymmetric long names and legacy rows with missing fields.
- An async `forEach` does not await database work.
- Inherited prototype auto-mocks are shared across subclasses; spy on each.
- Clear ambient CI run and attempt metadata in first-attempt fixtures, and
  isolate mutable repositories, directories and ports.
- Shell pipelines use `pipefail`; platform fallbacks keep only the selected
  probe's output.

### Match evidence to the claim

Unit tests prove pure logic, integration tests prove persistence and message
boundaries, browser tests prove geometry and interaction, and production
acceptance proves the deployed composition. Mock-HTTP evidence is not real
financial acceptance. Read acceptance facts from their owning projection.

### Keep CI identities and inputs honest

- Workflow inputs go through environment bindings, not direct expression
  interpolation into shell.
- Step credentials do not persist into later steps.
- `actions/github-script` context getters are lost by object spreading.
- Pin helper container images as well as Actions.
- A first-attempt contract means a failed run is terminal evidence: fix the
  cause and create a new exact candidate.

## Release and operations

### Build and deploy exact immutable identities

Review, build, image, deployment and acceptance evidence resolve to one exact
source SHA and immutable digests. A failed generation is not a rollback
baseline. Absence claims need a complete bounded inventory, not one page of
results.

### Release by inclusion, not session exclusivity

Prove required commits are ancestors of the exact `master` released; if
`master` advances, release the newer SHA. Production mutations stay serial.

### Implement the smallest compatible slice

Start with the smallest end-to-end change that satisfies the outcome and add
prerequisites only when a failing test, incompatibility or safety gate proves
them necessary. Repeated governance work that never reaches the product
triggers a scope reset, not another hardening layer.

### Replace choreography with accountable evidence

Compulsory agent sequences, quorums and status-only handoffs do not prove
correctness. Use one accountable owner, proportionate checks and independent
verification of changed trust or state boundaries. A watcher is not progress:
inspect real job or step milestones, and never treat elapsed time as proof
that a writer stopped.

### Capture rollback before mutation; activate separately

Record the exact prior generation and its data constraints before changing
production. A dark deployment proves images, health, data and routing before
activation, which commits only after the full acceptance journey passes.

### Recovery is not diagnosis

A `200` proves current availability, not the cause. Capture per-container
restart counts, termination reason, exit code and previous logs. Restore
dependencies before the resources that need them, and validate affected APIs
rather than a generic health check. Express 4 does not forward a rejected
async handler, so an async catch-all that throws can turn an anonymous probe
into a process exit; pass errors to `next`.

### Correct false safety blocks without weakening safety

Fix the exact rule that causes a proven false block and add a regression
test. Example: deploy health counts a restart only when its last termination
is recent; missing termination evidence still counts.

### Validate registry identity and transport bytes

Validate registry host, package, tag, manifest and platform digest
independently; an anonymous pull, not an authenticated push, proves public
availability. A successful remote exit does not prove a complete stream;
compare sizes and hashes. Absence needs a successful empty lookup, not an API
error.

## Shared package

`common/src/` is source for a future package release; services consume one
exact published version. Publication and consumer repinning are separate
changes. Validate the packed tarball with lock-exact installs, and remove
service-local bridges once consumers adopt the published contract.

## Related pages

- [[Architecture]]
- [[Message Flows]]
- [[Security]]
- [[Quality Gates]]
- [[Release Orchestration]]
- [[UI UX Consistency]]
