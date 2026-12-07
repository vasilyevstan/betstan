# Contributing to BetStan

Current executable controls remain authoritative: workflows, helpers and branch protection decide, and this page summarizes them. Details live in the [branch skill](.github/skills/betstan-branch-governance/SKILL.md), [Release Orchestration](docs/wiki/Release-Orchestration.md) and [OCI runbook](infra/oci/README.md).

## Branch flow

Never commit or push directly to `dev` or `master`, and never rewrite or force-push them.

1. Integrate feature, fix and operations branches into `dev` by pull request.
2. Promote to `master` only by an up-to-date PR from `dev`; other PRs into `master` are forbidden.
3. Use ancestry-preserving merges. Carry `origin/master` into the next **real** `dev`-bound change, including one already open. Do not open a routine ancestry-only PR or empty promotion, or add a dummy edit to create a diff.
4. Exact-SHA CI is required: every required status must pass on the exact head and current tested merge snapshot; skipped, stale or pending checks are not success. GitHub's mergeable state alone is not proof. Read live protection for the required check names (currently `dev`: `publish-current-pr-snapshot`, `pr-quality-gates`, `oci-validate`; `master`: `branch-policy/master`, `pr-quality-gates/master`, `oci-validate`).
5. Merge with `gh pr merge <n> --merge --match-head-commit <sha>` once the required checks are green.

Preserve unrelated tracked, staged and untracked work.

Before opening a routine PR, fetch the protected tracking refs and run the guard on the exact branch you are submitting. For example, from a same-repository topic branch, after incorporating current `origin/master`:

```bash
git fetch origin refs/heads/dev:refs/remotes/origin/dev refs/heads/master:refs/remotes/origin/master &&
  head=$(git branch --show-current) &&
  BASE_REF=dev HEAD_REF="$head" ./infra/azure/agents/branch-policy-guard-stan.sh --before-open &&
  git push origin "HEAD:refs/heads/$head" &&
  gh pr create --base dev --head "$head"
```

For a promotion, check out the fetched `dev` tip and use `BASE_REF=master HEAD_REF=dev REPOSITORY=vasilyevstan/betstan` with the same guard before opening `dev` into `master`. A conflict, missing ref, stale ancestry or unchanged proposed merge tree stops routine creation. This is a **pre-open** guard, not a server-side veto. A governed recovery that requires a fresh control generation follows the [recovery runbook](docs/wiki/Infrastructure.md); an earlier reclaim, PR label or approval alone is not evidence that another generation is required. Existing protected merge and release checks still apply.

### Concurrent feature delivery

A promotion may aggregate several features. Before claiming release completion, prove every required commit is an ancestor of the exact `master` SHA built and deployed. Additional protected commits are allowed, but the aggregate passes its own exact-SHA checks, rollback readiness and production acceptance. If `master` advances mid-release, adopt the new candidate; never reset `master` or deploy an older SHA.

## Pull requests

Use the [PR template](.github/pull_request_template.md); the description is durable review and release evidence (why, exact SHAs, scope, compatibility, commands with outcomes, production/rollback evidence or `not applicable`). User-facing changes record affected routes, states, themes and viewports, exceptions, verification source and any evidence gap.

Every PR carries public-safe `session:<slug>` and `feature:<slug>` labels via `pr-context-labels-stan.sh`. These labels are discoverability metadata only: they never grant authority or affect checks, release or rollback.

## Origin and approval

- A human-origin PR, including one into `dev`, requires `APPROVED_SHA` equal to its exact current head; human `master` promotions also need the exact `APPROVED_WORKFLOWS`.
- CLI-created, CLI-owned PRs labelled `copilot-cli-managed` merge on green required checks without a separate personal prompt.
- Only Copilot CLI may add `copilot-cli-managed`, only to its own PR; the label proves nothing. Never adopt human-origin work or another owner's operation.
- For a zero-job `branch-policy` startup failure, check the Actions event policy ([trusted-check bootstrap](docs/wiki/Quality-Gates.md#trusted-check-bootstrap)). Keep branch protection unchanged.

## Verification

- One accountable owner; the smallest verification covering the exact diff, then one full validation of the final SHA. Do not rerun unchanged tests.
- Changed trust/state boundaries (authorization, CI trust, release authority, writer ownership, data integrity, migration, recovery) need independent verification by someone other than the author.
- No mandatory agent chain or review-of-review ([agent roles](.github/agents/README.md)). Name an unmet criterion before adding process.
- Never expose credentials, private records or local session paths.

## Production safety

- Merge to `master` builds images; production deploys only by a separate exact-SHA `oci-release` dispatch of immutable digests ([runbook](docs/wiki/Release-Orchestration.md#release)).
- Always keep immutable deployed identity, physical single-writer locks/fences, data integrity, compatible recovery and observed health.
- Production mutations stay serialized. Preserve failed-run locks/fences; timeout or lease expiry is not proof that a writer stopped.
- Rollback targets a validated earlier generation, never a failed one.
- `https://betstan.xyz` is canonical; a homepage `200` alone is not health.

## Public documentation impact

Every change records a documentation-impact assessment (owner or `betstan-public-wiki-editor`); a no-impact result names the inspected paths. Public behavior, architecture, contracts, security, infrastructure, quality, release, UI/UX or agent changes update `docs/wiki/` in the same PR, published byte-for-byte after merge without private details.

## Shared Common package

Follow [common/README.md](common/README.md): `common/` is tracked source, consumers pin one exact published version, and only `common-package-publish.yml` publishes.

## Trusted-check bootstrap

The trusted publisher requires the protected quality workflow to match the default branch. Prefer extending a guard `production-build.yml` already runs. Changing that workflow needs a separately promoted one-use exact-blob authorization in the publisher, removed after use. Marker, ledger and receipt rules live in [`publish-pr-policy.js`](.github/scripts/publish-pr-policy.js) and [`branch-policy.yml`](.github/workflows/branch-policy.yml); keep readers for every emitted version.
