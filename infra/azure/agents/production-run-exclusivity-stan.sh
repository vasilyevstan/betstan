#!/usr/bin/env bash
set -euo pipefail

# Purpose: block concurrent production-capable activity while ignoring only
#          queue records proven inert by bounded GitHub evidence.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
POLICY_SCRIPT="$ROOT_DIR/infra/azure/agents/copilot-cli-protected-operation-policy-stan.sh"
AUTHORITY_HELPER="$ROOT_DIR/infra/azure/agents/copilot_cli_authority_stan.py"
REPO="${REPO:-vasilyevstan/betstan}"
EXCLUDE_RUN_ID="${EXCLUDE_RUN_ID:-}"
STALE_DISABLED_MIN_AGE_SECONDS="${STALE_DISABLED_MIN_AGE_SECONDS:-600}"
NOW_EPOCH="${NOW_EPOCH:-$(date +%s)}"
PROSPECTIVE_PROMOTION_PR="${PROSPECTIVE_PROMOTION_PR:-}"
EXCLUSIVITY_INVENTORY_ATTEMPTS="${EXCLUSIVITY_INVENTORY_ATTEMPTS:-5}"
EXCLUSIVITY_INVENTORY_SLEEP_SECONDS="${EXCLUSIVITY_INVENTORY_SLEEP_SECONDS:-3}"
[[ "$EXCLUSIVITY_INVENTORY_ATTEMPTS" =~ ^[1-9][0-9]?$ &&
  "$EXCLUSIVITY_INVENTORY_SLEEP_SECONDS" =~ ^[0-9]{1,2}$ ]] || {
  echo "inventory retry settings must be bounded integers" >&2
  exit 1
}
COMPARE_JQ='{status,ahead_by,behind_by,total_commits,base_commit:{sha:.base_commit.sha},merge_base_commit:{sha:.merge_base_commit.sha},commits:[.commits[]|{sha:.sha}]}'
# Frozen prepared disabled-workflow transition targets. Separate from both
# UNMATERIALIZED_WORKFLOWS and the broader protected-operation policy
# inventory; enforced identically (and independently) in
# copilot_cli_authority_stan.py. Adding an entry here is a distinct,
# separately reviewed safety-policy change. A plain case statement (rather
# than an associative array) keeps this portable to bash 3.2.
disabled_transition_path() {
  case "$1" in
    oci-live-data-rollout.yml)
      printf '%s\n' ".github/workflows/oci-live-data-rollout.yml"
      ;;
    oci-live-betting-activate.yml)
      printf '%s\n' ".github/workflows/oci-live-betting-activate.yml"
      ;;
    *)
      return 1
      ;;
  esac
}
OBSERVE_TRANSITION=false
OBSERVE_TARGET_WORKFLOW=""
OBSERVE_TARGET_PATH=""
if [[ "$#" != 0 ]]; then
  [[ "$#" = 2 && "$1" = "--observe-disabled-transition" ]] || {
    echo "usage: $0 [--observe-disabled-transition <workflow-basename>]" >&2
    exit 1
  }
  OBSERVE_TARGET_WORKFLOW="$2"
  OBSERVE_TARGET_PATH="$(disabled_transition_path "$OBSERVE_TARGET_WORKFLOW")" || {
    echo "unsupported disabled-transition target: $OBSERVE_TARGET_WORKFLOW" >&2
    exit 1
  }
  [[ -z "$EXCLUDE_RUN_ID" && -z "$PROSPECTIVE_PROMOTION_PR" ]] || {
    echo "transition observation accepts no exclusions or prospective context" >&2
    exit 1
  }
  OBSERVE_TRANSITION=true
  # The special observation uses the production clock and fixed lower bound;
  # environment overrides remain available only to the ordinary guard.
  STALE_DISABLED_MIN_AGE_SECONDS=600
  NOW_EPOCH="$(date +%s)"
fi

[[ -z "$EXCLUDE_RUN_ID" || "$EXCLUDE_RUN_ID" =~ ^[1-9][0-9]*$ ]] || {
  echo "EXCLUDE_RUN_ID must be empty or a positive integer" >&2
  exit 1
}
[[ "$STALE_DISABLED_MIN_AGE_SECONDS" =~ ^[1-9][0-9]*$ ]] || {
  echo "STALE_DISABLED_MIN_AGE_SECONDS must be a positive integer" >&2
  exit 1
}
[[ "$NOW_EPOCH" =~ ^[1-9][0-9]*$ ]] || {
  echo "NOW_EPOCH must be a positive integer" >&2
  exit 1
}
[[ -z "$PROSPECTIVE_PROMOTION_PR" ||
  "$PROSPECTIVE_PROMOTION_PR" =~ ^[1-9][0-9]*$ ]] || {
  echo "PROSPECTIVE_PROMOTION_PR must be empty or a positive integer" >&2
  exit 1
}
[[ -z "$PROSPECTIVE_PROMOTION_PR" || -z "$EXCLUDE_RUN_ID" ]] || {
  echo "prospective promotion bootstrap cannot use EXCLUDE_RUN_ID" >&2
  exit 1
}
[[ -x "$AUTHORITY_HELPER" ]] || {
  echo "unmaterialized evidence validator is unavailable" >&2
  exit 1
}

read_current_master() {
  gh api "repos/$REPO/git/ref/heads/master" |
    python3 -c '
import json
import re
import sys

payload = json.load(sys.stdin)
sha = (payload.get("object") or {}).get("sha")
if not isinstance(sha, str) or re.fullmatch(r"[0-9a-f]{40}", sha) is None:
    raise SystemExit("current master SHA is unavailable or malformed")
print(sha)
'
}

fetch_complete_compare() {
  local endpoint="$1"
  local output_file="$2"
  local expected_head_sha="$3"

  chmod 600 "$tmp_compare_pages" "$output_file"
  if ! gh api "$endpoint" --paginate --jq "$COMPARE_JQ" \
    >"$tmp_compare_pages"; then
    : >"$tmp_compare_pages"
    return 1
  fi
  if ! python3 - "$tmp_compare_pages" "$output_file" "$expected_head_sha" <<'PY'
import json
import re
import sys

pages_path, output_path, expected_head_sha = sys.argv[1:]
try:
    payload = open(pages_path, encoding="utf-8").read()
except OSError as error:
    raise SystemExit(f"compact compare evidence is unavailable: {error}")
def duplicate_safe_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key: {key}")
        result[key] = value
    return result
decoder = json.JSONDecoder(object_pairs_hook=duplicate_safe_object)
index = 0
pages = []
expected_keys = {
    "status",
    "ahead_by",
    "behind_by",
    "total_commits",
    "base_commit",
    "merge_base_commit",
    "commits",
}
sha_pattern = re.compile(r"^[0-9a-f]{40}$")
if sha_pattern.fullmatch(expected_head_sha) is None:
    raise SystemExit("compact compare requested head is malformed")
metadata = None
commits = []
while index < len(payload):
    while index < len(payload) and payload[index].isspace():
        index += 1
    if index >= len(payload):
        break
    try:
        page, index = decoder.raw_decode(payload, index)
    except (json.JSONDecodeError, ValueError) as error:
        raise SystemExit(f"compact compare page is malformed: {error}")
    if not isinstance(page, dict) or set(page) != expected_keys:
        raise SystemExit("compact compare page has an unexpected schema")
    if (
        not isinstance(page["status"], str)
        or not page["status"]
        or any(
            type(page[name]) is not int or page[name] < 0
            for name in ("ahead_by", "behind_by", "total_commits")
        )
    ):
        raise SystemExit("compact compare page metadata is malformed")
    for name in ("base_commit", "merge_base_commit"):
        commit = page[name]
        if (
            not isinstance(commit, dict)
            or set(commit) != {"sha"}
            or not isinstance(commit["sha"], str)
            or sha_pattern.fullmatch(commit["sha"]) is None
        ):
            raise SystemExit(f"compact compare page {name} is malformed")
    if not isinstance(page["commits"], list):
        raise SystemExit("compact compare page commit list is malformed")
    if page["total_commits"] > 0 and not page["commits"]:
        raise SystemExit("compact compare page commit list is empty")
    page_metadata = {
        name: page[name]
        for name in expected_keys - {"commits"}
    }
    if metadata is None:
        metadata = page_metadata
    elif page_metadata != metadata:
        raise SystemExit("compact compare page metadata is inconsistent")
    for commit in page["commits"]:
        if (
            not isinstance(commit, dict)
            or set(commit) != {"sha"}
            or not isinstance(commit["sha"], str)
            or sha_pattern.fullmatch(commit["sha"]) is None
        ):
            raise SystemExit("compact compare page commit is malformed")
        commits.append(commit)
    pages.append(page)
    if len(commits) > page["total_commits"]:
        raise SystemExit("compact compare aggregate exceeds total commits")
if not pages or metadata is None:
    raise SystemExit("compact compare has no pages")
if len(commits) != metadata["total_commits"]:
    raise SystemExit("compact compare aggregate is incomplete")
if len({commit["sha"] for commit in commits}) != len(commits):
    raise SystemExit("compact compare aggregate contains duplicate commits")
if not commits or commits[-1]["sha"] != expected_head_sha:
    raise SystemExit("compact compare aggregate does not end at requested head")
try:
    with open(output_path, "w", encoding="utf-8") as output:
        json.dump(
            {
                **metadata,
                "commits": commits,
            },
            output,
            sort_keys=True,
            separators=(",", ":"),
        )
        output.write("\n")
except OSError as error:
    raise SystemExit(f"compact compare output cannot be written: {error}")
PY
  then
    : >"$tmp_compare_pages"
    return 1
  fi
  : >"$tmp_compare_pages"
}

verify_prospective_promotion() {
  local compare_file="$1"
  local actual_master promotion_json prospective_sha rechecked_master

  actual_master="$(read_current_master)" || return 1
  promotion_json="$(
    gh pr view "$PROSPECTIVE_PROMOTION_PR" --repo "$REPO" \
      --json number,state,headRefName,headRefOid,headRepository,baseRefName,baseRefOid,labels
  )" || return 1
  prospective_sha="$(
    python3 - "$promotion_json" "$REPO" "$PROSPECTIVE_PROMOTION_PR" \
      "$actual_master" <<'PY'
import json
import re
import sys

payload, repository, requested_number, actual_master = sys.argv[1:]
try:
    pull = json.loads(payload)
except json.JSONDecodeError as error:
    raise SystemExit(f"prospective promotion metadata is malformed: {error}")
if not isinstance(pull, dict):
    raise SystemExit("prospective promotion metadata is malformed")
if type(pull.get("number")) is not int or pull["number"] != int(requested_number):
    raise SystemExit("prospective promotion number does not match")
if pull.get("state") != "OPEN":
    raise SystemExit("prospective promotion is not open")
if pull.get("baseRefName") != "master" or pull.get("baseRefOid") != actual_master:
    raise SystemExit("prospective promotion base is not exact current master")
if pull.get("headRefName") != "dev":
    raise SystemExit("prospective promotion head is not dev")
head_repository = pull.get("headRepository")
if (
    not isinstance(head_repository, dict)
    or head_repository.get("nameWithOwner") != repository
):
    raise SystemExit("prospective promotion head repository does not match")
labels = pull.get("labels")
if (
    not isinstance(labels, list)
    or any(
        not isinstance(label, dict) or not isinstance(label.get("name"), str)
        for label in labels
    )
    or not any(label["name"] == "copilot-cli-managed" for label in labels)
):
    raise SystemExit("prospective promotion is not CLI-managed")
head_sha = pull.get("headRefOid")
if not isinstance(head_sha, str) or re.fullmatch(r"[0-9a-f]{40}", head_sha) is None:
    raise SystemExit("prospective promotion head SHA is malformed")
print(head_sha)
PY
  )" || return 1
  fetch_complete_compare \
    "repos/$REPO/compare/${actual_master}...${prospective_sha}" \
    "$compare_file" "$prospective_sha" || return 1
  python3 - "$compare_file" "$actual_master" "$prospective_sha" <<'PY' || return 1
import json
import re
import sys

path, actual_master, prospective_sha = sys.argv[1:]
try:
    compare = json.load(open(path, encoding="utf-8"))
except (OSError, json.JSONDecodeError) as error:
    raise SystemExit(f"prospective promotion compare is malformed: {error}")
if not isinstance(compare, dict):
    raise SystemExit("prospective promotion compare is malformed")
def integer(value):
    return type(value) is int
ahead_by = compare.get("ahead_by")
behind_by = compare.get("behind_by")
total_commits = compare.get("total_commits")
if (
    compare.get("status") != "ahead"
    or not integer(ahead_by)
    or ahead_by < 1
    or not integer(behind_by)
    or behind_by != 0
    or not integer(total_commits)
    or total_commits != ahead_by
):
    raise SystemExit("prospective promotion compare does not prove strict ancestry")
for field, expected in (
    ("base_commit", actual_master),
    ("merge_base_commit", actual_master),
):
    commit = compare.get(field)
    if not isinstance(commit, dict) or commit.get("sha") != expected:
        raise SystemExit(f"prospective promotion compare {field} is not exact")
commits = compare.get("commits")
if not isinstance(commits, list) or len(commits) != total_commits:
    raise SystemExit("prospective promotion compare commit list is incomplete")
commit_shas = []
for commit in commits:
    if not isinstance(commit, dict):
        raise SystemExit("prospective promotion compare commit is malformed")
    sha = commit.get("sha")
    if not isinstance(sha, str) or re.fullmatch(r"[0-9a-f]{40}", sha) is None:
        raise SystemExit("prospective promotion compare commit SHA is malformed")
    commit_shas.append(sha)
if (
    not commit_shas
    or len(set(commit_shas)) != len(commit_shas)
    or commit_shas[-1] != prospective_sha
):
    raise SystemExit("prospective promotion compare commit list does not end at its head")
PY
  rechecked_master="$(read_current_master)" || return 1
  [[ "$rechecked_master" == "$actual_master" ]] || {
    echo "current master changed while verifying prospective promotion" >&2
    return 1
  }
  printf '%s\t%s\n' "$actual_master" "$prospective_sha"
}

tmp_runs="$(mktemp)"
tmp_candidates="$(mktemp)"
tmp_workflows="$(mktemp)"
tmp_successful_runs="$(mktemp)"
tmp_ancestry="$(mktemp)"
tmp_historical_workflow="$(mktemp)"
tmp_run="$(mktemp)"
tmp_workflow="$(mktemp)"
tmp_jobs="$(mktemp)"
tmp_pending="$(mktemp)"
tmp_approvals="$(mktemp)"
tmp_artifacts="$(mktemp)"
tmp_prospective_ancestry="$(mktemp)"
tmp_compare_pages="$(mktemp)"
tmp_observations="$(mktemp)"
tmp_inventory_dir="$(mktemp -d)"
cleanup() {
  rm -f \
    "$tmp_runs" "$tmp_candidates" "$tmp_workflows" "$tmp_successful_runs" \
    "$tmp_ancestry" "$tmp_historical_workflow" "$tmp_run" "$tmp_workflow" \
    "$tmp_jobs" "$tmp_pending" "$tmp_approvals" "$tmp_artifacts" \
    "$tmp_prospective_ancestry" "$tmp_compare_pages" "$tmp_observations"
  rm -rf "$tmp_inventory_dir"
}
trap cleanup EXIT

rebind_observed_run() {
  local observed_run_id="$1"
  # Current detail, not a historical attempt endpoint that could hide a rerun.
  # Cache it in tmp_run for subsequent semantic/capacity classification.
  gh api "repos/$REPO/actions/runs/$observed_run_id" >"$tmp_run" || return 1
  compare_run_identity "$observed_run_id"
}

compare_run_identity() {
  python3 - "$tmp_inventory_dir/$1.json" "$tmp_run" "$tmp_workflows" "$REPO" "$1" "${2:-}" <<'PY'
import datetime
import json
import re
import sys

inventory_path, detail_path, workflows_path, repository, requested_id, attempt_path = sys.argv[1:]
def fail(message):
    raise SystemExit(f"observation run detail rejected: {message}")
def pairs(items):
    result = {}
    for key, value in items:
        if key in result:
            fail(f"duplicate JSON key: {key}")
        result[key] = value
    return result
def read(path):
    with open(path, "rb") as source:
        payload = source.read(1024 * 1024 + 1)
    if len(payload) > 1024 * 1024:
        fail("run response exceeds the private evidence bound")
    return json.loads(payload, object_pairs_hook=pairs)
def integer(value, label):
    if type(value) is not int or value < 1:
        fail(f"{label} is not a positive integer")
    return value
def text(value, label):
    if not isinstance(value, str) or not value or any(c in value for c in "\t\r\n"):
        fail(f"{label} is missing or malformed")
    return value
def project(run):
    if not isinstance(run, dict):
        fail("run is not an object")
    result = {}
    for key in ("id", "workflow_id", "run_attempt"):
        result[key] = integer(run.get(key), key)
    if result["id"] != int(requested_id) or result["run_attempt"] != 1:
        fail("run is not the exact current first attempt")
    if "previous_attempt_url" in run:
        if run["previous_attempt_url"] is not None:
            fail("first attempt points to a previous attempt")
        result["previous_attempt_url"] = None
    for key in ("path", "status", "event", "head_sha", "head_branch", "display_title",
                "html_url", "url", "created_at", "run_started_at", "updated_at"):
        result[key] = text(run.get(key), key)
    if result["status"] not in {"queued", "in_progress", "waiting", "requested", "pending"}:
        fail("run is not nonterminal")
    # Null is the required nonterminal conclusion, never a missing identity.
    if "conclusion" not in run or run["conclusion"] is not None:
        fail("nonterminal conclusion is missing or ambiguous")
    result["conclusion"] = None
    if re.fullmatch(r"[0-9a-f]{40}", result["head_sha"]) is None:
        fail("head SHA is malformed")
    for key, host in (("html_url", "https://github.com"), ("url", "https://api.github.com/repos")):
        if result[key] != f"{host}/{repository}/actions/runs/{requested_id}":
            fail(f"{key} does not identify the exact repository run")
    for key in ("repository", "head_repository"):
        identity = run.get(key)
        if not isinstance(identity, dict):
            fail(f"{key} identity is missing or malformed")
        name = text(identity.get("full_name"), f"{key}.full_name")
        if re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", name) is None:
            fail(f"{key} name is malformed")
        result[key] = {"id": integer(identity.get("id"), f"{key}.id"), "full_name": name}
    if result["repository"]["full_name"] != repository:
        fail("repository identity does not match the queried repository")
    if (result["repository"]["full_name"] == result["head_repository"]["full_name"]) != (
        result["repository"]["id"] == result["head_repository"]["id"]
    ):
        fail("repository identities are contradictory")
    timestamps = []
    for key in ("created_at", "run_started_at", "updated_at"):
        try:
            stamp = datetime.datetime.fromisoformat(result[key].replace("Z", "+00:00"))
            if stamp.tzinfo is None:
                raise ValueError("missing timezone")
        except ValueError:
            fail(f"{key} is malformed")
        timestamps.append(stamp)
    if not timestamps[0] <= timestamps[1] <= timestamps[2]:
        fail("run timestamps are contradictory")
    # These identity fields are not supplied by every provider representation.
    # If supplied by either response they must be valid and agree on both.
    for key in ("run_number", "check_suite_id", "node_id", "check_suite_node_id"):
        if key in run:
            result[key] = (integer if key in {"run_number", "check_suite_id"} else text)(run[key], key)
    return result

listed = project(read(inventory_path))
detail = project(read(detail_path))
if listed != detail:
    fail("inventory/detail identity or state mismatch")
if attempt_path:
    # A run-level metadata refresh must not hide a different or rerun attempt.
    attempt = project(read(attempt_path))
    if (
        "previous_attempt_url" not in attempt
        or attempt["updated_at"] != attempt["created_at"]
        or {**attempt, "updated_at": detail["updated_at"]} != detail
    ):
        fail("capacity attempt and current run disagree")
    print(json.dumps({"created_at": attempt["created_at"], "repository": attempt["repository"]}))
    sys.exit(0)
paths = set(open(workflows_path, encoding="utf-8").read().splitlines())
# No path/branch filter or inert decision precedes the authoritative rebound.
if detail["path"] in paths and detail["head_branch"] == "master":
    print("\t".join(str(detail[key]) for key in (
        "id", "workflow_id", "path", "status", "updated_at", "head_sha", "event", "run_attempt",
    )))
PY
}

# production-build has no protected environment but still starts OCI promotion.
{
  "$POLICY_SCRIPT" workflows
  printf '%s\n' production-build.yml
} | sed 's#^#.github/workflows/#' >"$tmp_workflows"

observation_master=""
if [[ "$OBSERVE_TRANSITION" = true ]]; then
  observation_master="$(read_current_master)"
fi
# The list endpoint is eventually consistent between total_count and
# workflow_runs; re-read the whole inventory a bounded number of times before
# failing closed. Nothing else is retried.
inventory_attempt=1
while true; do
  : >"$tmp_runs"
  rm -f "$tmp_inventory_dir"/*.json
  for status in queued in_progress waiting requested pending; do
    gh api "repos/$REPO/actions/runs?status=$status&per_page=100" >>"$tmp_runs"
    printf '\n' >>"$tmp_runs"
  done

  inventory_rc=0
  python3 - "$tmp_runs" "$tmp_workflows" "$OBSERVE_TRANSITION" "$tmp_inventory_dir" >"$tmp_candidates" <<'PY' || inventory_rc=$?
import datetime
import json
import os
import re
import sys

paths = {
    line.strip()
    for line in open(sys.argv[2], encoding="utf-8")
    if line.strip()
}
if len(paths) != 16:
    raise SystemExit("production run inventory must enumerate exactly 16 workflows")
strict = sys.argv[3] == "true"
def object_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise SystemExit("duplicate active inventory JSON key")
        result[key] = value
    return result
decoder = json.JSONDecoder(object_pairs_hook=object_pairs)
payload = open(sys.argv[1], encoding="utf-8").read()
index = 0
seen = set()
pages = 0
while index < len(payload):
    while index < len(payload) and payload[index].isspace():
        index += 1
    if index >= len(payload):
        break
    response, index = decoder.raw_decode(payload, index)
    pages += 1
    if not isinstance(response, dict):
        raise SystemExit("active run inventory response is malformed")
    total_count = response.get("total_count")
    runs = response.get("workflow_runs")
    if type(total_count) is not int or total_count < 0:
        raise SystemExit("active run inventory count is malformed")
    if total_count > 100:
        raise SystemExit("more than 100 active runs requires manual review")
    if not isinstance(runs, list):
        raise SystemExit("active run inventory is incomplete")
    if len(runs) != total_count:
        # Distinct status lets the caller re-read an eventually consistent page.
        sys.exit(75)
    for run in runs:
        if not isinstance(run, dict):
            raise SystemExit("active run inventory entry is malformed")
        run_id = run.get("id")
        if type(run_id) is not int or run_id < 1 or run_id in seen:
            raise SystemExit("duplicate or malformed active run identity")
        seen.add(run_id)
        if strict:
            # Validate before filtering. Missing filter fields are not evidence
            # that an otherwise protected row belongs outside this inventory.
            for name in ("workflow_id", "run_attempt"):
                if type(run.get(name)) is not int or run[name] < 1:
                    raise SystemExit(f"active run inventory {name} is malformed")
            for name in ("path", "head_branch", "head_sha", "status", "updated_at", "event"):
                value = run.get(name)
                if not isinstance(value, str) or not value or any(c in value for c in "\t\r\n"):
                    raise SystemExit(f"active run inventory {name} is malformed")
            if (
                re.fullmatch(r"[0-9a-f]{40}", run["head_sha"]) is None
                or run["status"] not in {"queued", "in_progress", "waiting", "requested", "pending"}
            ):
                raise SystemExit("active run inventory SHA/status is malformed")
            try:
                updated = datetime.datetime.fromisoformat(run["updated_at"].replace("Z", "+00:00"))
                if updated.tzinfo is None:
                    raise ValueError("missing timezone")
            except ValueError:
                raise SystemExit("active run inventory timestamp is malformed")
        elif run.get("path") not in paths or run.get("head_branch") != "master":
            continue
        # Observation rebinds every row; ordinary exclusivity needs the
        # complete identity for retired and refreshed queue records.
        if strict or run.get("status") == "queued":
            path = os.path.join(sys.argv[4], f"{run_id}.json")
            descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as output:
                json.dump(run, output, separators=(",", ":"), sort_keys=True)
        if strict:
            print(run_id)
            continue
        values = (
            run_id,
            run.get("workflow_id"),
            run.get("path"),
            run.get("status"),
            run.get("updated_at"),
            run.get("head_sha"),
            run.get("event"),
            run.get("run_attempt"),
        )
        if (
            type(run.get("workflow_id")) is not int
            or any(not isinstance(value, str) or not value for value in values[2:7])
            or type(values[7]) is not int
            or values[7] < 1
        ):
            raise SystemExit("active run metadata is malformed")
        print("\t".join(str(value) for value in values))
if strict and pages != 5:
    raise SystemExit("active run status inventory is incomplete")
PY
  if [[ "$inventory_rc" = 0 ]]; then
    break
  fi
  if [[ "$inventory_rc" != 75 ]]; then
    exit "$inventory_rc"
  fi
  if (( inventory_attempt >= EXCLUSIVITY_INVENTORY_ATTEMPTS )); then
    echo "active run inventory is incomplete" >&2
    exit 1
  fi
  inventory_attempt=$((inventory_attempt + 1))
  sleep "$EXCLUSIVITY_INVENTORY_SLEEP_SECONDS"
done

while IFS=$'\t' read -r \
  run_id workflow_id path status updated_at head_sha event run_attempt
do
  [[ -n "${run_id:-}" ]] || continue
  if [[ "$OBSERVE_TRANSITION" = true ]]; then
    rebound="$(rebind_observed_run "$run_id")"
    [[ -n "$rebound" ]] || continue
    IFS=$'\t' read -r \
      run_id workflow_id path status updated_at head_sha event run_attempt <<<"$rebound"
  fi
  if [[ "$run_id" == "$EXCLUDE_RUN_ID" ]]; then
    continue
  fi

  workflow_json="$(gh api "repos/$REPO/actions/workflows/$workflow_id")"
  jobs_json="$(gh api "repos/$REPO/actions/runs/$run_id/jobs?per_page=1")"
  pending_json="$(gh api "repos/$REPO/actions/runs/$run_id/pending_deployments")"
  printf '%s\n' "$workflow_json" >"$tmp_workflow"
  printf '%s\n' "$jobs_json" >"$tmp_jobs"
  printf '%s\n' "$pending_json" >"$tmp_pending"
  master_sha=""
  unmaterialized="no"
  capacity_proof=""
  prospective_annotation=""
  printf '%s\n' '{"total_count":0,"workflow_runs":[]}' >"$tmp_successful_runs"
  printf '%s\n' '{}' >"$tmp_ancestry"
  printf '%s\n' '{}' >"$tmp_historical_workflow"
  if [[ "$OBSERVE_TRANSITION" != true ]]; then
    printf '%s\n' '{}' >"$tmp_run"
  fi
  printf '%s\n' '[]' >"$tmp_approvals"
  printf '%s\n' '{}' >"$tmp_artifacts"
  printf '%s\n' '{}' >"$tmp_prospective_ancestry"
  observe_live_data=false
  if [[ "$OBSERVE_TRANSITION" = true && "$path" = "$OBSERVE_TARGET_PATH" ]]; then
    observe_live_data=true
  fi
  if [[
    "$observe_live_data" = true ||
    (
      (
        "$path" == ".github/workflows/oci-capacity-acquire.yml" ||
        "$path" == ".github/workflows/oci-live-data-rollout.yml" ||
        "$path" == ".github/workflows/oci-live-betting-activate.yml"
      ) &&
        "$status" == "queued"
    )
  ]]; then
    if ! master_sha="$(read_current_master)"; then
      echo "Current master SHA is unavailable or malformed" >&2
      exit 1
    fi
    if [[ "$OBSERVE_TRANSITION" = true && "$master_sha" != "$observation_master" ]]; then
      echo "master changed during transition observation" >&2
      exit 1
    fi
    [[ "$head_sha" =~ ^[0-9a-f]{40}$ ]] || {
      echo "Run $run_id has a malformed head SHA" >&2
      exit 1
    }
    if [[ "$observe_live_data" != true ]]; then
      gh api \
        "repos/$REPO/actions/workflows/$workflow_id/runs?head_sha=$head_sha&event=workflow_dispatch&status=success&per_page=100" \
        >"$tmp_successful_runs"
    fi
    if [[ "$head_sha" != "$master_sha" ]]; then
      fetch_complete_compare \
        "repos/$REPO/compare/$head_sha...$master_sha" \
        "$tmp_ancestry" "$master_sha" || {
        echo "GitHub compare evidence could not be compactly completed" >&2
        exit 1
      }
    fi
    if [[ "$OBSERVE_TRANSITION" != true ]]; then
      gh api "repos/$REPO/actions/runs/$run_id" >"$tmp_run"
    fi
    gh api "repos/$REPO/actions/runs/$run_id/approvals" >"$tmp_approvals"
    gh api "repos/$REPO/actions/runs/$run_id/artifacts?per_page=1" \
      >"$tmp_artifacts"
    gh api "repos/$REPO/contents/$path?ref=$head_sha" \
      >"$tmp_historical_workflow"
    if [[ "$observe_live_data" = true ]]; then
      # This observation is not supersession. Validate the shared semantic
      # evidence once, without unrelated successful-run history or a generic
      # classifier. Default/capacity classification below remains unchanged.
      "$AUTHORITY_HELPER" classify-unmaterialized-run \
        --run-json "$tmp_run" --workflow-json "$tmp_workflow" \
        --jobs-json "$tmp_jobs" --pending-json "$tmp_pending" \
        --approvals-json "$tmp_approvals" --artifacts-json "$tmp_artifacts" \
        --compare-json "$tmp_ancestry" \
        --historical-workflow-json "$tmp_historical_workflow" \
        --repository "$REPO" --current-master "$observation_master" \
        --expected-run-id "$run_id" --expected-workflow-id "$workflow_id" \
        --expected-path "$path" --expected-head-sha "$head_sha" \
        --minimum-age-seconds "$STALE_DISABLED_MIN_AGE_SECONDS" \
        --now-epoch "$NOW_EPOCH" --semantic-evidence >>"$tmp_observations"
      continue
    fi
    evidence_run="$tmp_run"
    workflow_policy=(--require-disabled-workflow)
    if [[ "$path" == ".github/workflows/oci-capacity-acquire.yml" ]]; then
      if [[ "$head_sha" != "$master_sha" && "$event" == workflow_dispatch && "$run_attempt" == 1 ]] &&
          jq -e '.state == "disabled_manually"' "$tmp_workflow" >/dev/null &&
          jq -e '.created_at != .updated_at' "$tmp_run" >/dev/null; then
        evidence_run="$(mktemp "$tmp_inventory_dir/attempt.XXXXXXXX")"
        gh api "repos/$REPO/actions/runs/$run_id/attempts/1" >"$evidence_run"
        attempt_proof="$(compare_run_identity "$run_id" "$evidence_run")"
      else
        compare_run_identity "$run_id" >/dev/null
      fi
    elif [[ "$OBSERVE_TRANSITION" != true && "$head_sha" != "$master_sha" ]] &&
        jq -e '.state == "deleted"' "$tmp_workflow" >/dev/null; then
      compare_run_identity "$run_id" >/dev/null
      workflow_policy+=(--allow-retired-workflow)
    fi
    if "$AUTHORITY_HELPER" classify-unmaterialized-run \
      --run-json "$evidence_run" \
      --workflow-json "$tmp_workflow" \
      --jobs-json "$tmp_jobs" \
      --pending-json "$tmp_pending" \
      --approvals-json "$tmp_approvals" \
      --artifacts-json "$tmp_artifacts" \
      --compare-json "$tmp_ancestry" \
      --historical-workflow-json "$tmp_historical_workflow" \
      --repository "$REPO" \
      --current-master "$master_sha" \
      --expected-run-id "$run_id" \
      --expected-workflow-id "$workflow_id" \
      --expected-path "$path" \
      --expected-head-sha "$head_sha" \
      "${workflow_policy[@]}" \
      --minimum-age-seconds "$STALE_DISABLED_MIN_AGE_SECONDS" \
      --now-epoch "$NOW_EPOCH" >/dev/null 2>&1; then
      if [[ "$evidence_run" == "$tmp_run" ]]; then
        unmaterialized="yes"
      else
        # The snapshot alone is insufficient: require exact supersession below.
        capacity_proof="$attempt_proof"
      fi
    fi
    if [[
      -n "$PROSPECTIVE_PROMOTION_PR" &&
        "$head_sha" == "$master_sha" &&
        "$event" == "workflow_dispatch" &&
        "$run_attempt" == "1"
    ]]; then
      if ! prospective_context="$(
        verify_prospective_promotion "$tmp_prospective_ancestry"
      )"; then
        echo "prospective promotion bootstrap is invalid" >&2
        exit 1
      fi
      IFS=$'\t' read -r prospective_actual_master prospective_master_sha \
        <<<"$prospective_context"
      [[
        "$prospective_actual_master" == "$master_sha" &&
          "$prospective_master_sha" =~ ^[0-9a-f]{40}$
      ]] || {
        echo "prospective promotion bootstrap context is malformed" >&2
        exit 1
      }
      if "$AUTHORITY_HELPER" classify-unmaterialized-run \
        --run-json "$tmp_run" \
        --workflow-json "$tmp_workflow" \
        --jobs-json "$tmp_jobs" \
        --pending-json "$tmp_pending" \
        --approvals-json "$tmp_approvals" \
        --artifacts-json "$tmp_artifacts" \
        --compare-json "$tmp_prospective_ancestry" \
        --historical-workflow-json "$tmp_historical_workflow" \
        --repository "$REPO" \
        --current-master "$prospective_master_sha" \
        --expected-run-id "$run_id" \
        --expected-workflow-id "$workflow_id" \
        --expected-path "$path" \
        --expected-head-sha "$head_sha" \
        --require-disabled-workflow \
        --minimum-age-seconds "$STALE_DISABLED_MIN_AGE_SECONDS" \
        --now-epoch "$NOW_EPOCH" >/dev/null 2>&1; then
        gh api "repos/$REPO/actions/workflows/$workflow_id" >"$tmp_workflow"
        gh api "repos/$REPO/actions/runs/$run_id" >"$tmp_run"
        gh api "repos/$REPO/actions/runs/$run_id/jobs?per_page=1" >"$tmp_jobs"
        gh api "repos/$REPO/actions/runs/$run_id/pending_deployments" \
          >"$tmp_pending"
        gh api "repos/$REPO/actions/runs/$run_id/approvals" >"$tmp_approvals"
        gh api "repos/$REPO/actions/runs/$run_id/artifacts?per_page=1" \
          >"$tmp_artifacts"
        if "$AUTHORITY_HELPER" classify-unmaterialized-run \
          --run-json "$tmp_run" \
          --workflow-json "$tmp_workflow" \
          --jobs-json "$tmp_jobs" \
          --pending-json "$tmp_pending" \
          --approvals-json "$tmp_approvals" \
          --artifacts-json "$tmp_artifacts" \
          --compare-json "$tmp_prospective_ancestry" \
          --historical-workflow-json "$tmp_historical_workflow" \
          --repository "$REPO" \
          --current-master "$prospective_master_sha" \
          --expected-run-id "$run_id" \
          --expected-workflow-id "$workflow_id" \
          --expected-path "$path" \
          --expected-head-sha "$head_sha" \
          --require-disabled-workflow \
          --minimum-age-seconds "$STALE_DISABLED_MIN_AGE_SECONDS" \
          --now-epoch "$NOW_EPOCH" >/dev/null 2>&1; then
          unmaterialized="yes"
          prospective_annotation=" prospective_unmaterialized=yes"
          prospective_annotation+=" prospective_promotion_pr=$PROSPECTIVE_PROMOTION_PR"
          prospective_annotation+=" actual_master_sha=$master_sha"
          prospective_annotation+=" prospective_master_sha=$prospective_master_sha"
        fi
      fi
    fi
  fi
  classification="$(
    python3 - "$workflow_json" "$jobs_json" "$pending_json" \
      "$tmp_successful_runs" "$tmp_ancestry" "$tmp_historical_workflow" \
      "$run_id" "$workflow_id" "$path" "$status" "$updated_at" "$head_sha" \
      "$event" "$run_attempt" "$master_sha" "$NOW_EPOCH" \
      "$STALE_DISABLED_MIN_AGE_SECONDS" "$unmaterialized" \
      "$tmp_approvals" "$tmp_artifacts" "$capacity_proof" <<'PY'
import datetime
import json
import sys

workflow = json.loads(sys.argv[1])
jobs = json.loads(sys.argv[2])
pending = json.loads(sys.argv[3])
with open(sys.argv[4], encoding="utf-8") as successful_file:
    successful_runs = json.load(successful_file)
with open(sys.argv[5], encoding="utf-8") as ancestry_file:
    ancestry = json.load(ancestry_file)
with open(sys.argv[6], encoding="utf-8") as source_file:
    json.load(source_file)
run_id = int(sys.argv[7])
workflow_id = int(sys.argv[8])
path = sys.argv[9]
status = sys.argv[10]
updated_at = datetime.datetime.fromisoformat(sys.argv[11].replace("Z", "+00:00"))
head_sha = sys.argv[12]
event = sys.argv[13]
run_attempt = int(sys.argv[14])
master_sha = sys.argv[15]
now = datetime.datetime.fromtimestamp(int(sys.argv[16]), datetime.timezone.utc)
minimum_age = int(sys.argv[17])
unmaterialized = sys.argv[18]
with open(sys.argv[19], encoding="utf-8") as approvals_file:
    approvals = json.load(approvals_file)
with open(sys.argv[20], encoding="utf-8") as artifacts_file:
    artifacts = json.load(artifacts_file)
capacity_proof = json.loads(sys.argv[21]) if sys.argv[21] else None
state = workflow.get("state")
job_count = jobs.get("total_count")
job_entries = jobs.get("jobs")
successful_count = successful_runs.get("total_count")
successful_entries = successful_runs.get("workflow_runs")
if (
    not isinstance(state, str)
    or workflow.get("path") != path
    or type(job_count) is not int
    or job_count < 0
    or not isinstance(job_entries, list)
    or not isinstance(pending, list)
    or type(successful_count) is not int
    or successful_count < 0
    or not isinstance(successful_entries, list)
    or len(successful_entries) != successful_count
    or not isinstance(approvals, list)
):
    raise SystemExit("production run actionability metadata is malformed")
approval_free = len(approvals) == 0
artifact_free = (
    isinstance(artifacts, dict)
    and type(artifacts.get("total_count")) is int
    and artifacts["total_count"] == 0
    and artifacts.get("artifacts") == []
)
age_seconds = int((now - updated_at).total_seconds())
jobless_and_old = (
    job_count == 0
    and len(job_entries) == 0
    and len(pending) == 0
    and age_seconds >= minimum_age
)
disabled_inert = (
    state.startswith("disabled_")
    and jobless_and_old
    # A queued jobless record can only be ignored through the exact
    # unmaterialized or supersession classifiers. The generic disabled path
    # must never bypass their current-master and workflow allowlists, including
    # a manual run whose provider status changes before it materializes.
    and status != "queued"
    and event != "workflow_dispatch"
)

supersession_kind = {
    ".github/workflows/oci-capacity-acquire.yml": "capacity",
}.get(path)


def is_stale_ancestor():
    return (
        ancestry.get("status") == "ahead"
        and ancestry.get("ahead_by", 0) > 0
        and (ancestry.get("base_commit") or {}).get("sha") == head_sha
        and (ancestry.get("merge_base_commit") or {}).get("sha") == head_sha
    )


def has_historical_mutation_fence():
    return supersession_kind == "capacity"


exact_successes = []
refreshed_capacity = state == "disabled_manually" and capacity_proof is not None
if (
    (state == "active" or refreshed_capacity)
    and supersession_kind is not None
    and status == "queued"
    and event == "workflow_dispatch"
    and run_attempt == 1
    and head_sha != master_sha
    and jobless_and_old
    and approval_free
    and artifact_free
    and is_stale_ancestor()
    and has_historical_mutation_fence()
):
    supersede_after = updated_at
    if refreshed_capacity:
        supersede_after = datetime.datetime.fromisoformat(capacity_proof["created_at"].replace("Z", "+00:00"))
        if supersede_after >= updated_at:
            raise SystemExit("capacity attempt is not older than the run metadata refresh")
    for successful in successful_entries:
        if not isinstance(successful, dict):
            continue
        try:
            successful_id = int(successful.get("id"))
            successful_created_at = datetime.datetime.fromisoformat(
                successful.get("created_at", "").replace("Z", "+00:00")
            )
        except (AttributeError, TypeError, ValueError):
            continue
        if refreshed_capacity and (
            type(successful.get("id")) is not int
            or type(successful.get("workflow_id")) is not int
            or type(successful.get("run_attempt")) is not int
            or successful.get("previous_attempt_url", False) is not None
            or successful_created_at.tzinfo is None or successful_created_at > now
            or any(
                not isinstance(successful.get(key), dict)
                or type(successful[key].get("id")) is not int
                or successful[key]["id"] != capacity_proof["repository"]["id"]
                or successful[key].get("full_name") != capacity_proof["repository"]["full_name"]
                for key in ("repository", "head_repository")
            )
        ):
            continue
        if (
            successful_id > run_id
            and successful_created_at > supersede_after
            and successful.get("workflow_id") == workflow_id
            and successful.get("path") == path
            and successful.get("head_sha") == head_sha
            and successful.get("head_branch") == "master"
            and successful.get("event") == event
            and successful.get("status") == "completed"
            and successful.get("conclusion") == "success"
            and successful.get("run_attempt") == 1
            and successful.get("display_title")
            == f"oci-capacity-acquire {head_sha}"
        ):
            exact_successes.append((successful_id, successful.get("display_title")))

superseded_by = []
if supersession_kind == "capacity" and exact_successes:
    superseded_by = [min(run[0] for run in exact_successes)]

if unmaterialized not in {"yes", "no"}:
    raise SystemExit("unmaterialized classifier result is malformed")
inert = disabled_inert or bool(superseded_by) or unmaterialized == "yes"
reason = (
    "disabled"
    if disabled_inert
    else "superseded"
    if superseded_by
    else "unmaterialized"
    if unmaterialized == "yes"
    else "none"
)
print(
    f"inert={'yes' if inert else 'no'} state={state} jobs={job_count} "
    f"pending={len(pending)} age_seconds={age_seconds} reason={reason}"
    + (
        f" superseded_by={','.join(str(run_id) for run_id in superseded_by)}"
        if superseded_by
        else ""
    )
)
PY
  )"
  if [[ "$OBSERVE_TRANSITION" = true ]]; then
    if [[ "$classification" != inert=yes* ]]; then
      printf '{"blocker":%s}\n' "$run_id" >>"$tmp_observations"
    fi
    continue
  fi
  if [[ "$classification" == inert=yes* ]]; then
    echo "ignored_inert_run=$run_id path=$path status=$status $classification$prospective_annotation"
    continue
  fi

  echo "active production run $run_id path=$path status=$status $classification" >&2
  exit 1
done <"$tmp_candidates"

if [[ "$OBSERVE_TRANSITION" = true ]]; then
  [[ "$(read_current_master)" = "$observation_master" ]] || {
    echo "master changed during transition observation" >&2
    exit 1
  }
  python3 - "$tmp_observations" "$tmp_workflows" "$REPO" "$observation_master" \
    "$OBSERVE_TARGET_WORKFLOW" "$OBSERVE_TARGET_PATH" <<'PY'
import hashlib
import json
import sys
rows = [json.loads(line) for line in open(sys.argv[1], encoding="utf-8")]
paths = sorted(line.strip() for line in open(sys.argv[2], encoding="utf-8"))
inventory = {"paths": paths, "statuses": ["queued", "in_progress", "waiting", "requested", "pending"], "limitPerStatus": 100}
print(json.dumps({
    "schemaVersion": "betstan.disabled-transition-observation.v2",
    "repository": sys.argv[3],
    "controlSha": sys.argv[4],
    "inventorySha256": hashlib.sha256(json.dumps(inventory, sort_keys=True, separators=(",", ":")).encode()).hexdigest(),
    "target": {"workflow": sys.argv[5], "path": sys.argv[6]},
    "candidates": sorted((row["candidate"] for row in rows if "candidate" in row), key=lambda row: row["runId"]),
    "workflows": [row["workflow"] for row in rows if "workflow" in row],
    "blockers": [row["blocker"] for row in rows if "blocker" in row],
}, sort_keys=True, separators=(",", ":")))
PY
  exit 0
fi
echo "production_run_exclusivity=PASS"
