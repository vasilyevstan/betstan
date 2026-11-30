#!/usr/bin/env bash
set -euo pipefail

# Purpose: enforce BetStan's PR branch flow.
# Usage:
#   BASE_REF=dev HEAD_REF=feature/example ./infra/azure/agents/branch-policy-guard-stan.sh
#   BASE_REF=master HEAD_REF=dev REPOSITORY=owner/repo \
#     HEAD_REPOSITORY=owner/repo ./infra/azure/agents/branch-policy-guard-stan.sh
# Before opening a routine PR: fetch origin/dev and origin/master, then add --before-open.

BASE_REF="${BASE_REF:-${GITHUB_BASE_REF:-}}"
HEAD_REF="${HEAD_REF:-${GITHUB_HEAD_REF:-}}"
REPOSITORY="${REPOSITORY:-${GITHUB_REPOSITORY:-}}"
HEAD_REPOSITORY="${HEAD_REPOSITORY:-$REPOSITORY}"

fail() {
  echo "branch_policy=FAIL base=${BASE_REF:-missing} head=${HEAD_REF:-missing} reason=$*" >&2
  exit 1
}

[[ -n "$BASE_REF" ]] || fail "BASE_REF is required"
[[ -n "$HEAD_REF" ]] || fail "HEAD_REF is required"

case "$BASE_REF" in
  dev)
    [[ "$HEAD_REF" != "master" ]] || fail "master-to-dev pull requests are not part of the normal flow"
    [[ "$HEAD_REF" != "dev" ]] || fail "a pull request cannot promote dev into itself"
    ;;
  master)
    [[ "$HEAD_REF" == "dev" ]] || fail "only dev may open a production promotion pull request"
    [[ -n "$REPOSITORY" && "$HEAD_REPOSITORY" == "$REPOSITORY" ]] ||
      fail "production promotion must use this repository's dev branch"
    ;;
  *)
    fail "pull requests must target dev or master"
    ;;
esac

if [[ $# -ne 0 ]]; then
  [[ $# == 1 && "$1" == "--before-open" ]] || fail "unknown arguments"
  [[ "$(git symbolic-ref -q --short HEAD)" == "$HEAD_REF" ]] || fail "check out the proposed head branch"
  head_sha="$(git rev-parse --verify 'HEAD^{commit}')"
  base_sha="$(git rev-parse --verify "refs/remotes/origin/$BASE_REF^{commit}")"
  base_tree="$(git rev-parse --verify "$base_sha^{tree}")"
  master_sha="$(git rev-parse --verify 'refs/remotes/origin/master^{commit}')"
  if [[ "$BASE_REF" == master ]]; then
    [[ "$head_sha" == "$(git rev-parse --verify 'refs/remotes/origin/dev^{commit}')" ]] ||
      fail "promotion must use the current origin/dev head"
  fi
  proposed_tree="$(git merge-tree --write-tree "$base_sha" "$head_sha")" ||
    fail "cannot compute a clean proposed merge; resolve conflicts before opening a PR"
  [[ "$proposed_tree" != "$base_tree" ]] ||
    fail "no tracked change to $BASE_REF; do not open a routine sync or promotion"
  git merge-base --is-ancestor "$master_sha" "$head_sha" ||
    fail "include current origin/master in the real change before opening the PR"
  echo "proposed_merge_tree=$proposed_tree base_sha=$base_sha head_sha=$head_sha"
fi

echo "branch_policy=PASS base=$BASE_REF head=$HEAD_REF"
