#!/usr/bin/env bash
# Purpose: run CLI-owned protected release stages as one bounded command
#          instead of a manual enable/dispatch/disable/approve/watch sequence.
# Usage (from a clean checkout detached at the request's controlSha, which must
# be the current master tip):
#   ./infra/azure/agents/release-chain-stan.sh /absolute/path/request.json
#   ./infra/azure/agents/release-chain-stan.sh /absolute/path/live-data.json --chain
# One request runs one stage. --chain starts from an oci-live-data-* request and
# then derives the oci-production-deploy and oci-live-betting-activate requests
# from its inputs and the previous run ID (written beside it, mode 600), so the
# deploy is dispatched well inside the 1,800-second handoff lease. It also
# plans the 5,000-reads/hour REST quota: live data starts 25-35 minutes before
# a quota reset unless live data and deploy fit together, the deploy waits for
# a reset only inside the handoff window (else exit 2 before its dispatch), and
# activation waits for a reset when short.
# When the deploy environment has no required reviewers, a dispatched deploy
# job starts before the dispatcher returns, so its in-run validation sees the
# workflow still enabled and fails. --chain then uses the designed native
# receiver instead: it enables oci-production-deploy.yml once the live-data run
# starts, GitHub creates "oci-deploy <sha> data-<run>" when that run succeeds
# (chained receivers expect the workflow active at every boundary), and the
# runner disables it again once that deploy completes.
# Each stage: prepare disabled ghosts for the two frozen transition workflows,
# enable the workflow, dispatch with the canonical dispatcher, disable the
# workflow once the exact run reaches its pending environment gate, starts a
# job (environments without reviewers never gate), or completes -- watched
# while the dispatcher is still verifying its record, because that can outlast
# the live-data guard's 180 seconds -- submit
# eligible CLI-owned gates through the canonical approval
# helper, and wait for the conclusion. A workflow the policy keeps active
# (approvalWorkflowState=active, e.g. ghcr-package-management.yml) is
# dispatched and approved as is: never enabled or disabled. Every other exit
# disables the workflow,
# except a dispatched run that never materialized: disabling it could strand
# that run, so the workflow is left enabled with an explicit warning (no gate
# can be approved while it is enabled). This helper grants no authority: the
# dispatcher, policy, approval helper and workflow gates decide. It never
# cancels, reruns or replays a run.
# Exit: 0 success, 1 run failed or timed out, 2 not started, unconfirmed
# dispatch or unproven materialization (follow next_action; never replay).
set -euo pipefail

ROOT_DIR="$(CDPATH='' cd -- "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
AGENTS_DIR="$ROOT_DIR/infra/azure/agents"
DISPATCHER="$AGENTS_DIR/copilot-cli-dispatch-stan.sh"
POLICY="$AGENTS_DIR/copilot-cli-protected-operation-policy-stan.sh"
APPROVER="$AGENTS_DIR/copilot-cli-run-approval-stan.sh"
EXCLUSIVITY="$AGENTS_DIR/production-run-exclusivity-stan.sh"
REPO="${REPO:-vasilyevstan/betstan}"
POLL_SECONDS="${RELEASE_CHAIN_POLL_SECONDS:-15}"
JOB_POLL_SECONDS="${RELEASE_CHAIN_JOB_POLL_SECONDS:-5}"
START_SECONDS="${RELEASE_CHAIN_START_SECONDS:-600}"
RUN_SECONDS="${RELEASE_CHAIN_RUN_SECONDS:-3600}"
EXCLUSIVE_SECONDS="${RELEASE_CHAIN_EXCLUSIVE_SECONDS:-2700}"
HEARTBEAT_SECONDS="${RELEASE_CHAIN_HEARTBEAT_SECONDS:-300}"
# --chain REST-quota planning (reads of the 5,000/hour core quota, measured in
# the December 2026 restore): see align_live_data and wait_quota.
LIVE_DATA_READS="${RELEASE_CHAIN_LIVE_DATA_READS:-3600}"
DEPLOY_READS="${RELEASE_CHAIN_DEPLOY_READS:-1800}"
ACTIVATE_READS="${RELEASE_CHAIN_ACTIVATE_READS:-2700}"
ALIGN_EARLIEST_SECONDS="${RELEASE_CHAIN_ALIGN_EARLIEST_SECONDS:-2100}"
ALIGN_LATEST_SECONDS="${RELEASE_CHAIN_ALIGN_LATEST_SECONDS:-1500}"
HANDOFF_WAIT_SECONDS="${RELEASE_CHAIN_HANDOFF_WAIT_SECONDS:-1200}"

REQUEST="${1:-}"
MODE="${2:-}"
ACTIVE_WORKFLOW=""
UNMATERIALIZED_RUN=""
LAST_RUN_ID=""
DEPLOY_WORKFLOW=oci-production-deploy.yml
NATIVE_DEPLOY=""
ARM_NATIVE_DEPLOY=""
NATIVE_ENABLED=""
NATIVE_RUN=""
NATIVE_DONE=""
cd "$ROOT_DIR"

log() { printf 'release_chain %s\n' "$*"; }

stop() {
  local code="$1"
  shift
  log "result=BLOCK $*"
  exit "$code"
}

cleanup() {
  if [[ -n "$UNMATERIALIZED_RUN" ]]; then
    log "warning=workflow-left-enabled workflow=$ACTIVE_WORKFLOW run_id=$UNMATERIALIZED_RUN" \
      "next=disable it once that run has a pending gate or completes; never replay"
  elif [[ -n "$ACTIVE_WORKFLOW" ]]; then
    gh workflow disable "$ACTIVE_WORKFLOW" -R "$REPO" >/dev/null 2>&1 ||
      log "warning=disable-failed workflow=$ACTIVE_WORKFLOW (disable it now)"
  fi
  if [[ -n "$NATIVE_ENABLED" ]]; then
    if [[ -n "$NATIVE_RUN" && -z "$NATIVE_DONE" ]]; then
      # The native receiver expects its workflow active until it completes.
      log "warning=workflow-left-enabled workflow=$DEPLOY_WORKFLOW run_id=$NATIVE_RUN" \
        "next=disable it once that run completes; never replay"
    else
      gh workflow disable "$DEPLOY_WORKFLOW" -R "$REPO" >/dev/null 2>&1 ||
        log "warning=disable-failed workflow=$DEPLOY_WORKFLOW (disable it now)"
    fi
  fi
}
trap cleanup EXIT

json_field() {
  python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"
}

# Must match the dispatcher's frozen prepared-transition allowlist; the
# dispatcher rejects any mismatch, so this choice cannot widen authority.
is_transition_workflow() {
  case "$1" in
    oci-live-data-rollout.yml|oci-live-betting-activate.yml) return 0 ;;
    *) return 1 ;;
  esac
}

wait_exclusive() {
  local deadline=$((SECONDS + EXCLUSIVE_SECONDS)) output announced=0
  while :; do
    output="$(REPO="$REPO" "$EXCLUSIVITY" 2>&1)" || true
    [[ "$output" == *"production_run_exclusivity=PASS"* ]] && return 0
    ((SECONDS < deadline)) || stop 2 "reason=exclusivity-timeout"
    if ((announced == 0)); then
      log "waiting=production-exclusivity detail=\"$(printf '%s\n' "$output" | tail -1)\""
      announced=1
    fi
    sleep "$POLL_SECONDS"
  done
}

# Prints the single workflow_dispatch run of $1 at the control SHA created
# since $2 whose job started, which waits at a gate, or which completed. The
# workflow was disabled until just before $2, so no other run can match;
# anything ambiguous prints nothing and the post-dispatch check decides.
started_run() {
  gh run list -R "$REPO" --workflow "$1" --event workflow_dispatch --limit 10 \
    --json databaseId,status,headSha,createdAt \
    --jq "[.[] | select(.headSha == \"$control_sha\" and .createdAt >= \"$2\"
      and (.status == \"in_progress\" or .status == \"waiting\" or .status == \"completed\"))]
      | if length == 1 then .[0].databaseId else empty end" 2>/dev/null || true
}

# Prints "<remaining reads> <seconds until reset>" of the REST core quota, or
# nothing when unreadable.
quota_now() {
  local remaining="" reset=""
  read -r remaining reset < <(gh api rate_limit \
    --jq '"\(.resources.core.remaining) \(.resources.core.reset)"' 2>/dev/null) || true
  if [[ "$remaining" =~ ^[0-9]+$ && "$reset" =~ ^[0-9]+$ ]]; then
    echo "$remaining $((reset - $(date +%s)))"
  fi
}

# A live-data stage (~3,300 reads) plus the deploy's history proofs (~1,800)
# exceed one hourly quota, yet the deploy must be admitted within ~29 minutes
# of live data completing (the handoff deadline). Unless both fit now, start
# live data 25-35 minutes before a reset: its proofs spend the old window and
# it completes close to the reset, so the deploy draws on the fresh one.
align_live_data() {
  local remaining until wait
  while :; do
    read -r remaining until <<<"$(quota_now)"
    [[ -n "$until" ]] || stop 2 "reason=quota-unreadable stage=live-data"
    ((remaining >= LIVE_DATA_READS + DEPLOY_READS)) && return 0
    ((remaining >= LIVE_DATA_READS && until >= ALIGN_LATEST_SECONDS &&
      until <= ALIGN_EARLIEST_SECONDS)) && return 0
    if ((remaining >= LIVE_DATA_READS && until > ALIGN_EARLIEST_SECONDS)); then
      wait=$((until - ALIGN_EARLIEST_SECONDS))
    else
      wait=$((until > 0 ? until + 10 : 10))
    fi
    log "waiting=quota-alignment stage=live-data remaining=$remaining reset_in=${until}s sleep=${wait}s"
    sleep "$wait"
  done
}

# wait_quota <stage> <reads> <max seconds>: wait for the hourly reset when
# fewer reads remain; stop before the stage (no authority) if it is too late.
wait_quota() {
  local stage="$1" need="$2" limit="$3" remaining until wait
  while :; do
    read -r remaining until <<<"$(quota_now)"
    [[ -n "$until" ]] || stop 2 "reason=quota-unreadable stage=$stage"
    ((remaining >= need)) && return 0
    wait=$((until > 0 ? until + 10 : 10))
    ((wait <= limit)) || stop 2 "reason=quota-reset-too-late stage=$stage remaining=$remaining" \
      "need=$need reset_in=${until}s"
    log "waiting=quota-reset stage=$stage remaining=$remaining need=$need sleep=${wait}s"
    sleep "$wait"
    limit=$((limit - wait))
  done
}

derive_request() {
  python3 - "$@" <<'PY'
import json, os, sys

source, run_id, operation, target = sys.argv[1:5]
request = json.load(open(source))
inputs = request["inputs"]
if operation == "oci-production-deploy":
    derived = {key: inputs[key] for key in ("approved_sha", "build_run_id", "infrastructure_run_id")}
    derived["data_run_id"] = run_id
    for key in ("checkpoint_source_sha", "disk_checkpoint_run_id",
                "baseline_recovery_run_id", "baseline_recovery_source_sha"):
        derived[key] = inputs[key]
    derived["confirmation"] = "DEPLOY OCI EXACT SHA"
else:
    derived = {key: inputs[key] for key in ("approved_sha", "build_run_id", "infrastructure_run_id")}
    derived["deployment_run_id"] = run_id
    derived["confirmation"] = "ACTIVATE OCI LIVE BETTING"
request["operation"] = operation
request["inputs"] = derived
descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(descriptor, "w") as handle:
    json.dump(request, handle, indent=2)
    handle.write("\n")
PY
}

# Enable the deploy workflow while the live-data run executes, so GitHub
# creates the native receiver when that run succeeds. Runs once per chain.
arm_native_deploy() {
  [[ -n "$ARM_NATIVE_DEPLOY" ]] || return 0
  if gh workflow enable "$DEPLOY_WORKFLOW" -R "$REPO" >/dev/null; then
    ARM_NATIVE_DEPLOY=""
    NATIVE_ENABLED=1
    log "stage=native-deploy data_run_id=$1 workflow=enabled"
    return 0
  fi
  log "warning=native-deploy-enable-failed data_run_id=$1"
  return 1
}

# watch_run <operation> <run_id> <approval operation>: approve eligible gates,
# observe the run to its conclusion and stop unless it succeeded.
watch_run() {
  local operation="$1" run_id="$2" approval_operation="$3" began="$SECONDS"
  local deadline next_heartbeat next_approval=0 state conclusion step pending output failed
  deadline=$((SECONDS + RUN_SECONDS))
  next_heartbeat=$((SECONDS + HEARTBEAT_SECONDS))
  while :; do
    # A transient read failure is unknown, not a failed run: keep polling.
    if ! IFS='|' read -r state conclusion step < <(gh run view "$run_id" -R "$REPO" --json status,conclusion,jobs \
      --jq '[.status, (.conclusion // ""), ([.jobs[].steps[]? | select(.status == "in_progress") | .name] | first // "")] | join("|")' 2>/dev/null); then
      state=unknown conclusion="" step=""
    fi
    [[ "$state" == "completed" ]] && break
    ((SECONDS < deadline)) || stop 1 "reason=run-timeout operation=$operation run_id=$run_id step=\"$step\""
    pending="$(gh api "repos/$REPO/actions/runs/$run_id/pending_deployments" --jq length 2>/dev/null)" || pending=0
    if ((pending > 0 && SECONDS >= next_approval)); then
      if output="$(COPILOT_CLI_AUTO_APPROVE=true EXPECTED_OPERATION="$approval_operation" "$APPROVER" "$run_id" --approve 2>&1)"; then
        log "stage=$operation run_id=$run_id gate=approved"
      else
        log "stage=$operation run_id=$run_id gate=not-approved detail=\"$(printf '%s\n' "$output" | tail -1)\""
      fi
      next_approval=$((SECONDS + 60))
    fi
    if ((SECONDS >= next_heartbeat)); then
      log "stage=$operation run_id=$run_id elapsed=$(((SECONDS - began) / 60))m step=\"$step\""
      next_heartbeat=$((SECONDS + HEARTBEAT_SECONDS))
    fi
    sleep "$POLL_SECONDS"
  done
  [[ "$run_id" != "$NATIVE_RUN" ]] || NATIVE_DONE=1

  if [[ "$conclusion" != "success" ]]; then
    # shellcheck disable=SC2016 # jq variables, not shell expansion
    failed="$(gh run view "$run_id" -R "$REPO" --json jobs \
      --jq '[.jobs[] | .name as $job | .steps[]? | select(.conclusion == "failure") | "\($job)/\(.name)"] | join("; ")')" || failed=unknown
    log "stage=$operation run_id=$run_id result=FAILED conclusion=$conclusion failed=\"$failed\""
    log "next=read 'gh run view $run_id -R $REPO --log-failed', fix at a new master SHA"
    exit 1
  fi
  log "stage=$operation run_id=$run_id result=SUCCESS minutes=$(((SECONDS - began) / 60))"
  LAST_RUN_ID="$run_id"
}

# Observe the native receiver GitHub created for live-data run $1, then
# disable the deploy workflow again whatever its conclusion.
native_deploy_stage() {
  local data_run="$1" title run_id deadline matches receivers
  title="oci-deploy $control_sha data-$data_run"
  receivers="[.[] | select(.displayTitle == \"$title\" and .headSha == \"$control_sha\")]"
  deadline=$((SECONDS + START_SECONDS))
  while :; do
    run_id="$(gh run list -R "$REPO" --workflow "$DEPLOY_WORKFLOW" --event workflow_run --limit 10 \
      --json databaseId,displayTitle,headSha \
      --jq "$receivers | if length == 1 then .[0].databaseId else empty end" 2>/dev/null || true)"
    [[ -n "$run_id" ]] && break
    if ((SECONDS >= deadline)); then
      # Only a successful read showing no receiver proves none exists. Anything
      # else keeps the workflow enabled for a receiver that may be running.
      matches="$(gh run list -R "$REPO" --workflow "$DEPLOY_WORKFLOW" --event workflow_run --limit 10 \
        --json databaseId,displayTitle,headSha --jq "$receivers | length")" || matches=unreadable
      [[ "$matches" != 0 ]] || stop 2 "reason=native-deploy-not-created data_run_id=$data_run"
      NATIVE_RUN=unknown
      log "next=find '$title'; disable $DEPLOY_WORKFLOW only after it completes or is proven absent; never replay"
      stop 2 "reason=native-deploy-unconfirmed data_run_id=$data_run matches=$matches"
    fi
    sleep "$JOB_POLL_SECONDS"
  done
  NATIVE_RUN="$run_id"
  log "stage=oci-production-deploy run_id=$run_id native=workflow_run data_run_id=$data_run"
  watch_run oci-production-deploy "$run_id" oci-production-deploy-automatic
}

run_stage() {
  local request="$1" operation workflow expected_state output run_id mode deadline
  local state pending
  local since="" output_file dispatcher_pid dispatch_status=0 early_run=""
  operation="$(json_field "$request" operation)"
  # The policy says whether the workflow is kept disabled between runs or, like
  # ghcr-package-management.yml, stays active and is approved while active.
  read -r workflow expected_state < <("$POLICY" get "$operation" |
    python3 -c 'import json, sys; p = json.load(sys.stdin); print(p["workflow"], p.get("approvalWorkflowState", "disabled_manually"))') ||
    stop 2 "reason=policy-unresolved operation=$operation"
  [[ -n "$workflow" && "$expected_state" =~ ^(active|disabled_manually)$ ]] ||
    stop 2 "reason=policy-unresolved operation=$operation"
  state="$(gh api "repos/$REPO/actions/workflows/$workflow" --jq .state)" ||
    stop 2 "reason=workflow-state-unreadable workflow=$workflow"
  [[ "$state" == "$expected_state" ]] || stop 2 "reason=workflow-not-${expected_state%_manually} workflow=$workflow"

  mode="--dispatch"
  if is_transition_workflow "$workflow"; then
    mode="--dispatch-prepared"
    output="$("$DISPATCHER" "$request" --prepare-disabled-ghosts 2>&1)" || {
      printf '%s\n' "$output" | tail -3
      stop 2 "reason=prepare-failed operation=$operation"
    }
  fi

  if [[ "$expected_state" == disabled_manually ]]; then
    ACTIVE_WORKFLOW="$workflow"
    # Two minutes of clock-skew margin: the workflow was disabled before this.
    since="$(date -u -r "$(($(date +%s) - 120))" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null ||
      date -u -d "@$(($(date +%s) - 120))" +%Y-%m-%dT%H:%M:%SZ)"
    gh workflow enable "$workflow" -R "$REPO" >/dev/null || stop 2 "reason=enable-failed workflow=$workflow"
  fi
  output_file="$(mktemp)"
  "$DISPATCHER" "$request" "$mode" >"$output_file" 2>&1 &
  dispatcher_pid=$!
  # The dispatcher keeps verifying its record for minutes after the run starts;
  # disable as soon as the run materializes rather than when it returns.
  while [[ -n "$since" && -z "$early_run" ]] && kill -0 "$dispatcher_pid" 2>/dev/null; do
    early_run="$(started_run "$workflow" "$since")"
    if [[ -n "$early_run" ]]; then
      if gh workflow disable "$workflow" -R "$REPO" >/dev/null; then
        ACTIVE_WORKFLOW=""
        log "stage=$operation run_id=$early_run workflow=disabled-at-start"
        arm_native_deploy "$early_run" || true
      fi
      break
    fi
    sleep "$POLL_SECONDS"
  done
  # Let the dispatcher finish its record before any stop below.
  wait "$dispatcher_pid" || dispatch_status=$?
  output="$(cat "$output_file")"
  rm -f "$output_file"
  [[ -z "$early_run" || -z "$ACTIVE_WORKFLOW" ]] ||
    stop 2 "reason=disable-failed-run-started workflow=$workflow run_id=$early_run"
  ((dispatch_status == 0)) || {
    printf '%s\n' "$output" | tail -3
    stop 2 "reason=dispatch-unconfirmed operation=$operation"
  }
  run_id="$(printf '%s\n' "$output" | sed -n 's/.*dispatch=ACCEPTED run_id=\([0-9][0-9]*\).*/\1/p' | tail -1)"
  [[ -n "$run_id" ]] || {
    printf '%s\n' "$output" | tail -3
    stop 2 "reason=dispatch-unconfirmed operation=$operation"
  }
  log "stage=$operation run_id=$run_id dispatched"

  # Disable only once the exact run has materialized (its expected pending
  # environment, a started job, or completion), then approve with the workflow
  # disabled. Environments without required reviewers never show a pending
  # gate, and the live-data guard fails if the workflow is still enabled
  # 180 seconds after its job starts.
  if [[ -n "$early_run" ]]; then
    [[ "$early_run" == "$run_id" ]] ||
      stop 2 "reason=unexpected-run workflow=$workflow run_id=$run_id observed=$early_run"
  elif [[ "$expected_state" == disabled_manually ]]; then
    UNMATERIALIZED_RUN="$run_id"
    deadline=$((SECONDS + START_SECONDS))
    while :; do
      pending="$(gh api "repos/$REPO/actions/runs/$run_id/pending_deployments" --jq length 2>/dev/null)" || pending=0
      ((pending > 0)) && break
      state="$(gh run view "$run_id" -R "$REPO" --json status,jobs \
        --jq 'if .status == "completed" or any(.jobs[]; .status == "in_progress" or .status == "completed") then "started" else .status end' \
        2>/dev/null)" || state=unknown
      [[ "$state" == "started" ]] && break
      ((SECONDS < deadline)) || stop 2 "reason=materialization-unproven operation=$operation run_id=$run_id"
      sleep "$JOB_POLL_SECONDS"
    done
    UNMATERIALIZED_RUN=""
    gh workflow disable "$workflow" -R "$REPO" >/dev/null || stop 2 "reason=disable-failed-run-waiting-unapproved workflow=$workflow run_id=$run_id"
    ACTIVE_WORKFLOW=""
  fi

  arm_native_deploy "$run_id" ||
    stop 2 "reason=native-deploy-enable-failed data_run_id=$run_id" \
      "next=this live-data run needs a held-handoff continuation"
  watch_run "$operation" "$run_id" "$operation"
}

[[ "$REQUEST" == /* && -f "$REQUEST" ]] || stop 2 "reason=usage request must be an absolute file path"
[[ -z "$MODE" || "$MODE" == "--chain" ]] || stop 2 "reason=usage second argument must be --chain"
if [[ "$MODE" == "--chain" ]]; then
  [[ "$(json_field "$REQUEST" operation)" == oci-live-data-* ]] ||
    stop 2 "reason=chain-must-start-with-live-data"
  # Deploy binds only an apply-slip-index handoff without a recovery baseline
  # (that belongs to oci-production-deploy-recovered); refuse before any stage.
  python3 -c '
import json, sys
inputs = json.load(open(sys.argv[1]))["inputs"]
sys.exit(not (inputs.get("phase") == "apply-slip-index"
              and inputs.get("baseline_recovery_run_id") == "0"
              and inputs.get("baseline_recovery_source_sha") == "none"))' "$REQUEST" ||
    stop 2 "reason=chain-needs-apply-slip-index-without-recovery-baseline"
fi
control_sha="$(json_field "$REQUEST" controlSha)"
[[ "$(git -C "$ROOT_DIR" rev-parse HEAD)" == "$control_sha" && -z "$(git -C "$ROOT_DIR" status --porcelain)" ]] ||
  stop 2 "reason=checkout-not-clean-at-control-sha"
master_sha="$(gh api "repos/$REPO/commits/master" --jq .sha)" || stop 2 "reason=master-unreadable"
[[ "$master_sha" == "$control_sha" ]] || stop 2 "reason=control-sha-not-master-tip master=$master_sha"

if [[ "$MODE" == "--chain" ]]; then
  # Without required reviewers a dispatched deploy starts before its workflow
  # can be disabled; use the native receiver there (see the header).
  deploy_environment="$("$POLICY" get oci-production-deploy |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["environment"])')" ||
    stop 2 "reason=policy-unresolved operation=oci-production-deploy"
  reviewers="$(gh api "repos/$REPO/environments/$deploy_environment" \
    --jq '[.protection_rules[]? | select(.type == "required_reviewers")] | length')" ||
    stop 2 "reason=environment-unreadable environment=$deploy_environment"
  [[ "$reviewers" =~ ^[0-9]+$ ]] || stop 2 "reason=environment-unreadable environment=$deploy_environment"
  if ((reviewers == 0)); then
    NATIVE_DEPLOY=1
    ARM_NATIVE_DEPLOY=1
    state="$(gh api "repos/$REPO/actions/workflows/$DEPLOY_WORKFLOW" --jq .state)" ||
      stop 2 "reason=workflow-state-unreadable workflow=$DEPLOY_WORKFLOW"
    [[ "$state" == disabled_manually ]] || stop 2 "reason=workflow-not-disabled workflow=$DEPLOY_WORKFLOW"
    log "deploy=native environment=$deploy_environment reviewers=0"
  fi
fi

wait_exclusive
if [[ -n "$NATIVE_DEPLOY" ]]; then
  # The native deploy's history proofs run in-workflow, not on this quota.
  wait_quota live-data "$LIVE_DATA_READS" 3700
elif [[ "$MODE" == "--chain" ]]; then
  align_live_data
fi
run_stage "$REQUEST"
if [[ -n "$NATIVE_DEPLOY" ]]; then
  request_dir="$(dirname "$REQUEST")"
  native_deploy_stage "$LAST_RUN_ID"
  if gh workflow disable "$DEPLOY_WORKFLOW" -R "$REPO" >/dev/null; then
    NATIVE_ENABLED=""
  else
    log "warning=disable-failed workflow=$DEPLOY_WORKFLOW (disable it now)"
  fi
  activate_request="$request_dir/oci-live-betting-activate-$LAST_RUN_ID.json"
  derive_request "$REQUEST" "$LAST_RUN_ID" oci-live-betting-activate "$activate_request"
  wait_quota oci-live-betting-activate "$ACTIVATE_READS" 3700
  run_stage "$activate_request"
elif [[ "$MODE" == "--chain" ]]; then
  request_dir="$(dirname "$REQUEST")"
  deploy_request="$request_dir/oci-production-deploy-$LAST_RUN_ID.json"
  derive_request "$REQUEST" "$LAST_RUN_ID" oci-production-deploy "$deploy_request"
  # Past the handoff window the live-data run needs a held-handoff continuation.
  wait_quota oci-production-deploy "$DEPLOY_READS" "$HANDOFF_WAIT_SECONDS"
  run_stage "$deploy_request"
  activate_request="$request_dir/oci-live-betting-activate-$LAST_RUN_ID.json"
  derive_request "$deploy_request" "$LAST_RUN_ID" oci-live-betting-activate "$activate_request"
  wait_quota oci-live-betting-activate "$ACTIVATE_READS" 3700
  run_stage "$activate_request"
fi
log "result=SUCCESS control_sha=$control_sha"
