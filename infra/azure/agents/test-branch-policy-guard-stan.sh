#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
GUARD="$ROOT_DIR/infra/azure/agents/branch-policy-guard-stan.sh"

expect_pass() {
  local base="$1"
  local head="$2"
  BASE_REF="$base" HEAD_REF="$head" \
    REPOSITORY=example/repo HEAD_REPOSITORY=example/repo \
    "$GUARD" >/dev/null
}

expect_fail() {
  local base="$1"
  local head="$2"
  local head_repository="${3:-example/repo}"
  if BASE_REF="$base" HEAD_REF="$head" \
    REPOSITORY=example/repo HEAD_REPOSITORY="$head_repository" \
    "$GUARD" >/dev/null 2>&1; then
    echo "expected branch policy failure for head=$head base=$base" >&2
    exit 1
  fi
}

expect_pass dev feature/example
expect_pass dev hotfix/example
expect_pass master dev
expect_fail master feature/example
expect_fail dev master
expect_fail dev dev
expect_fail release feature/example
expect_fail master dev fork/repo

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
git init -q -b dev
git config user.name Fixture
git config user.email fixture@example.invalid
git -c commit.gpgsign=false commit -qm base --allow-empty
git update-ref refs/remotes/origin/dev HEAD
git switch -qc sync-test
git -c commit.gpgsign=false commit -qm promotion --allow-empty
git update-ref refs/remotes/origin/master HEAD
before_open() {
  BASE_REF=dev HEAD_REF=sync-test "$GUARD" --before-open
}
if before_open >result 2>&1 || ! grep -q 'no tracked change' result; then
  echo "ancestry alone must not open a routine PR" >&2; exit 1
fi
echo feature > feature
git add feature
git -c commit.gpgsign=false commit -qm feature
before_open >/dev/null
# The target advanced with different bytes. Compare the proposed merge to that target,
# not the two tip trees, which also differ when the topic adds nothing.
git switch -q dev
git -c commit.gpgsign=false cherry-pick sync-test >/dev/null
echo parallel > parallel
git add parallel
git -c commit.gpgsign=false commit -qm parallel
git update-ref refs/remotes/origin/dev HEAD
git switch -q sync-test
if before_open >result 2>&1 || ! grep -q 'no tracked change' result; then
  echo "already-integrated bytes must not open a PR" >&2; exit 1
fi

git switch -q dev
promote() {
  BASE_REF=master HEAD_REF=dev REPOSITORY=example/repo "$GUARD" --before-open
}
if promote >result 2>&1 || ! grep -q 'include current origin/master' result; then
  echo "a promotion cannot omit current master ancestry" >&2; exit 1
fi
git -c commit.gpgsign=false merge -q --no-edit origin/master
if promote >result 2>&1 || ! grep -q 'current origin/dev head' result; then
  echo "a local-only dev tip must not open a promotion" >&2; exit 1
fi
git update-ref refs/remotes/origin/dev HEAD
promote >/dev/null
git update-ref refs/remotes/origin/master HEAD
if promote >result 2>&1 || ! grep -q 'no tracked change' result; then
  echo "matching protected trees must not open an empty promotion" >&2; exit 1
fi

git switch -q sync-test
echo topic > feature
git add feature
git -c commit.gpgsign=false commit -qm topic-change
git switch -q dev
echo base > feature
git add feature
git -c commit.gpgsign=false commit -qm base-change
git update-ref refs/remotes/origin/dev HEAD
git switch -q sync-test
if before_open >result 2>&1 || ! grep -q 'resolve conflicts' result; then
  echo "a conflicted merge must not be treated as a real change" >&2; exit 1
fi

echo "branch_policy_tests=PASS"
