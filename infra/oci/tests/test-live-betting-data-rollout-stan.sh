#!/usr/bin/env bash
set -euo pipefail
# Skip when the CI diff cannot affect this suite (infra/ci/suite_gate.py).
betstan_gate="$(dirname "${BASH_SOURCE[0]}")/../../ci/suite_gate.py"; betstan_gate_rc=0
[[ ! -f "$betstan_gate" ]] || python3 -I "$betstan_gate" "${BASH_SOURCE[0]}" || betstan_gate_rc=$?
[[ "$betstan_gate_rc" != 3 ]] || exit 0; [[ "$betstan_gate_rc" == 0 ]] || exit "$betstan_gate_rc"; export BETSTAN_SUITE_GATE_PASSED=1

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
RUNNER="$ROOT_DIR/infra/oci/scripts/live-betting-data-rollout-stan.sh"
VERIFIER="$ROOT_DIR/infra/oci/scripts/verify-live-betting-data-evidence-stan.sh"
MAINTENANCE="$ROOT_DIR/infra/oci/scripts/live-data-maintenance-stan.sh"
DEPLOY_WORKFLOW="$ROOT_DIR/.github/workflows/oci-production-deploy.yml"
WORK_PARENT="$ROOT_DIR/infra/oci/tests/.live-data-rollout-workdirs"
SOURCE_SHA=1111111111111111111111111111111111111111
BUILD_RUN_ID=2001
INFRASTRUCTURE_RUN_ID=3001
CHECKPOINT_SOURCE_SHA="$SOURCE_SHA"
DISK_CHECKPOINT_RUN_ID=3002
DISK_CHECKPOINT_SHA256=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
DISK_CHECKPOINT_DISPOSITION=READY_NO_RECLAIM
export FAILED_ACTIVATION_RUN_ID=0 FAILED_ACTIVATION_USER_ID=0
export RELEASED_ACTIVATION_QUALIFICATION=none
export RESUME_PREFLIGHT_OUTCOME=skipped

"$ROOT_DIR/infra/oci/tests/test-cleanup-live-acceptance-slips-stan.sh" >/dev/null

mkdir -p "$WORK_PARENT"
work_dir="$(mktemp -d "$WORK_PARENT/test.XXXXXX")"
stub_bin="$work_dir/bin"
stub_state="$work_dir/state"
images_file="$work_dir/images.tsv"
mkdir -p "$stub_bin" "$stub_state"
cleanup() {
  rm -rf -- "$work_dir"
  rmdir "$WORK_PARENT" 2>/dev/null || true
}
trap cleanup EXIT

fail() {
  echo "live data rollout contract test failed: $*" >&2
  exit 1
}

ruby -ryaml - "$DEPLOY_WORKFLOW" <<'RUBY'
checkpoint_auth = {
  "OCI_CLI_USER" => "${{ vars.OCI_CI_USER_OCID }}",
  "OCI_CLI_TENANCY" => "${{ vars.OCI_TENANCY_OCID }}",
  "OCI_CLI_FINGERPRINT" => "${{ vars.OCI_CI_KEY_FINGERPRINT }}",
  "OCI_CLI_KEY_CONTENT" => "${{ secrets.OCI_CI_PRIVATE_KEY_PEM }}",
  "OCI_CLI_REGION" => "${{ vars.OCI_REGION }}",
}
ARGV.each do |path|
  YAML.load_file(path).fetch("jobs").each_value do |job|
    job.fetch("steps").each do |step|
      next unless step.fetch("run", "").include?("k3s-node-disk-recovery-stan.sh")
      checkpoint_auth.each do |key, value|
        abort "#{step.fetch('name')}: missing step-scoped #{key}" unless step.fetch("env", {})[key] == value
      end
    end
  end
end
RUBY

ruby -ryaml -rjson - "$DEPLOY_WORKFLOW" >"$work_dir/receiver-steps.json" <<'RUBY'
steps = YAML.load_file(ARGV[0]).fetch("jobs").fetch("deploy").fetch("steps")
puts JSON.generate(steps.select { |step|
  ["Verify transferred database lock and maintenance fence",
   "Renew exact transferred database lock"].include?(step["name"])
}.to_h { |step| [step["name"], step.fetch("run")] })
RUBY
PYTHONDONTWRITEBYTECODE=1 python3 - \
  "$ROOT_DIR/infra/oci/scripts/upstream_run_binding_stan.py" "$work_dir" <<'PY'
import copy, json, os, pathlib, subprocess, sys, time
validator, work = map(pathlib.Path, sys.argv[1:])
root = work / "receiver-budget"
scripts, binary = root / "infra/oci/scripts", root / "bin"
scripts.mkdir(parents=True); binary.mkdir()
module = scripts / "upstream_run_binding_stan.py"
module.write_text(validator.read_text() + '''
if os.environ.get("RECEIVER_TEST_FIXTURE"):
    _fixture = json.loads(Path(os.environ["RECEIVER_TEST_FIXTURE"]).read_text())
    _stamp = lambda value: dt.datetime.fromtimestamp(value, dt.timezone.utc).isoformat()
    time.time = lambda: _fixture["now"]
    def current_held_source(*args, **kwargs):
        profile = _fixture["profile"]
        if profile == "live-betting-data-resume-v4":
            return (
                '      SHARED_MONGO_HANDOFF_LOCK_LEASE_SECONDS: ' +
                HANDOFF_V4_LEASE_EXPRESSION +
                '\\n          [ "$HELD_HANDOFF_RUN_ID" = "0" ] || '
                'resume_schema=live-betting-data-resume-v4\\n'
            )
        if profile == "live-betting-data-resume-v5":
            return (
                '      SHARED_MONGO_HANDOFF_LOCK_LEASE_SECONDS: ' +
                HANDOFF_V5_LEASE_EXPRESSION +
                '\\n          [ "$HELD_HANDOFF_RUN_ID" = "0" ] || '
                'resume_schema=live-betting-data-resume-v5\\n'
            )
        return '      SHARED_MONGO_HANDOFF_LOCK_LEASE_SECONDS: "1800"\\n'
    require_fixed_run = lambda *a, **k: {"updated_at": _stamp(_fixture["packaged"])}
    parse_live_v6_artifact = lambda *a, **k: (
        {"source_sha": "2" * 40, "workflow_run_id": "77"}, None, {})
    parse_resume_authority = lambda *a, **k: (
        None if _fixture["profile"] == "native-final-data-1800"
        else {"schema_version": _fixture["profile"]})
    native_handoff_renewal = lambda *a, **k: (_fixture["deadline"], 11)
    def gh_api(path):
        if "/workflows/" in path:
            return {"id": 8, "path": ".github/workflows/oci-production-deploy.yml",
                    "state": _fixture["workflow_state"]}
        chained = _fixture["profile"] == "native-final-data-1800"
        return {"id": 78, "workflow_id": 8, "path": ".github/workflows/oci-production-deploy.yml",
                "head_sha": "2" * 40, "head_branch": "master", "run_attempt": _fixture["attempt"],
                "event": "workflow_run" if chained else "workflow_dispatch",
                "head_repository": {"full_name": "example/repo"},
                "display_title": "oci-deploy " + "2" * 40 + (" data-77" if chained else ""),
                "status": "in_progress",
                "conclusion": None, "created_at": _stamp(_fixture["created"])}
    def jobs_for_run(repository, run, label):
        if run == "77":
            return [{"run_id": 77, "name": "rollout", "steps": [],
                     "status": "completed", "conclusion": "success"}]
        return [{"run_id": 78, "name": "deploy", "status": "in_progress", "conclusion": None,
                 "started_at": _stamp(_fixture["started"]), "steps": [
            {"name": "Validate exact SHA and trusted upstream runs", "status": "completed",
             "conclusion": "success", "started_at": _stamp(_fixture["started"]),
             "completed_at": _stamp(_fixture["validated"])},
            {"name": "Verify transferred database lock and maintenance fence",
             "status": "in_progress", "conclusion": None, "completed_at": None,
             "started_at": _stamp(_fixture["verified"])}]}]
    _validate_receiver_handoff_timing = validate_receiver_handoff_timing
    def validate_receiver_handoff_timing(*args, **kwargs):
        result = _validate_receiver_handoff_timing(*args, **kwargs)
        if result is not None and _fixture["mode"] == "tuple-mismatch":
            result = dict(result, lease_seconds=result["lease_seconds"] + 1)
        return result
''')
lock_helper = scripts / "shared-mongo-operation-lock-stan.sh"
lock_helper.write_text("#!/usr/bin/env python3\n" + '''
import json, os, pathlib, sys
root = pathlib.Path(os.environ["RECEIVER_TEST_FIXTURE"]).parent
state = json.loads((root / "state.json").read_text())
assert os.environ["LOCK_TOKEN"] == "live-data-77-1"
assert os.environ["OPERATION_ID"] == "live-data-apply-slip-index"
assert os.environ["SOURCE_SHA"] == "2" * 40
with (root / "events").open("a") as output: output.write(sys.argv[1] + "\\n")
if sys.argv[1] == "verify":
    print("shared_mongo_lock=verify status=PASS lease_until_epoch=%s fencing_generation=11" % state["deadline"])
    raise SystemExit(0)
assert sys.argv[1] == "renew" and os.environ["LOCK_LEASE_SECONDS"] == "10800"
if state["mode"] == "renew-failure":
    raise SystemExit(1)
until, generation = state["now"] + 10800, 12
if state["mode"] == "wrong-generation": generation += 1
lock = {"data": {"state": "active", "holder": "live-data-77-1", "source-sha": "2" * 40,
                 "operation-id": "live-data-apply-slip-index", "lease-duration-seconds": "10800",
                 "lease-until-epoch": str(until), "fencing-generation": str(generation)}}
if state["mode"] == "wrong-holder": lock["data"]["holder"] = "foreign"
(root / "lock.json").write_text(json.dumps(lock)); (root / "renewed").touch()
line = "shared_mongo_lock=renew status=PASS lease_until_epoch=%s fencing_generation=%s" % (until, generation)
if state["mode"] != "missing-ack": print(line)
if state["mode"] == "duplicate-ack": print(line)
''')
lock_helper.chmod(0o700)
maintenance = scripts / "live-data-maintenance-stan.sh"
maintenance.write_text("#!/usr/bin/env bash\nset -euo pipefail\n[[ \"$1\" = verify-held ]]\n")
maintenance.chmod(0o700)
date = binary / "date"
date.write_text("#!/usr/bin/env python3\n" + '''
import json, os, pathlib, sys
assert sys.argv[1:] == ["+%s"]
path = pathlib.Path(os.environ["RECEIVER_TEST_FIXTURE"]); state = json.loads(path.read_text())
print(state["after"] if (path.parent / "renewed").exists() else state["now"])
''')
date.chmod(0o700)
kubectl = binary / "kubectl"
kubectl.write_text("#!/usr/bin/env python3\n" + '''
import os, pathlib, sys
assert sys.argv[1:] == ["get", "configmap", "gaming-mongo-migration-lock", "-n", "betstan-oci", "-o", "json"]
print((pathlib.Path(os.environ["RECEIVER_TEST_FIXTURE"]).parent / "lock.json").read_text())
''')
kubectl.chmod(0o700)
steps = json.loads((work / "receiver-steps.json").read_text())
verify = steps["Verify transferred database lock and maintenance fence"]
renew = steps["Renew exact transferred database lock"]
now = int(time.time())
state = dict(now=now, after=now, deadline=now + 1500, packaged=now - 260,
             created=now - 220, started=now - 190, validated=now - 150,
             verified=now - 100, attempt=1, workflow_state="disabled_manually", mode="success",
             profile="live-betting-data-resume-v3")
env = dict(os.environ, PATH=str(binary) + os.pathsep + os.environ["PATH"],
           RECEIVER_TEST_FIXTURE=str(root / "state.json"), REPOSITORY="example/repo",
           DATA_RUN_ID="77", SOURCE_SHA="2" * 40, GITHUB_RUN_ID="78",
           OCI_K8S_NAMESPACE="betstan-oci", SHARED_MONGO_DEPLOY_LOCK_LEASE_SECONDS="10800")
for mode in (
    "success", "new-capture-old-source-expired", "reserve-equality",
    "fresh-post-does-not-reset", "rerun-after-verify", "active-after-verify",
    "late-after-physical-renewal", "renew-failure", "wrong-generation",
    "wrong-holder", "missing-ack", "duplicate-ack", "tuple-mismatch",
):
    current = dict(state, mode=mode, posted_at=now, old_producer_deadline=now - 86400)
    for name in ("events", "renewed", "lock.json"):
        (root / name).unlink(missing_ok=True)
    (root / "state.json").write_text(json.dumps(current))
    checked = subprocess.run(["bash"], input=verify, cwd=root, env=env,
                             text=True, capture_output=True, timeout=30)
    assert checked.returncode == 0, (mode, checked.stderr)
    if mode == "reserve-equality":
        current.update(deadline=now + 720, packaged=now - 960, created=now - 780,
                       started=now - 420, validated=now - 240, verified=now - 120)
    elif mode == "fresh-post-does-not-reset":
        current["deadline"] = now - 1
    elif mode == "rerun-after-verify":
        current["attempt"] = 2
    elif mode == "active-after-verify":
        current["workflow_state"] = "active"
    elif mode == "late-after-physical-renewal":
        current["after"] = current["deadline"] - 600
    (root / "state.json").write_text(json.dumps(current))
    result = subprocess.run(["bash"], input=renew, cwd=root, env=env,
                            text=True, capture_output=True, timeout=30)
    success = mode in {"success", "new-capture-old-source-expired"}
    assert (result.returncode == 0) == success, (mode, result.stdout, result.stderr)
    events = (root / "events").read_text().splitlines()
    early = mode in {"reserve-equality", "fresh-post-does-not-reset",
                     "rerun-after-verify", "active-after-verify"}
    assert events == (["verify"] if early else ["verify", "renew"]), (mode, events)
    assert "acquire" not in events
    if success:
        assert "handoff_receiver_renewal=PASS" in result.stdout
        lock = json.loads((root / "lock.json").read_text())["data"]
        assert lock["lease-duration-seconds"] == "10800"
        assert lock["fencing-generation"] == "12" and lock["holder"] == "live-data-77-1"
    else:
        assert "handoff_receiver_renewal=PASS" not in result.stdout
print("real_yaml_receiver_timing_native_recheck_and_exact_renewal=PASS cases=13 no_acquire_fallback=true")
# A chained (workflow_run) receiver of a legacy producer reports the
# native-final-data-1800 profile and must renew under the 1800/1200 contract.
native_cases = 0
for mode in ("success", "late-after-physical-renewal", "wrong-generation"):
    native_cases += 1
    current = dict(state, mode=mode, profile="native-final-data-1800",
                   workflow_state="active", posted_at=now,
                   old_producer_deadline=now - 86400)
    if mode == "late-after-physical-renewal":
        current["after"] = current["deadline"] - 600
    for name in ("events", "renewed", "lock.json"):
        (root / name).unlink(missing_ok=True)
    (root / "state.json").write_text(json.dumps(current))
    checked = subprocess.run(["bash"], input=verify, cwd=root, env=env,
                             text=True, capture_output=True, timeout=30)
    assert checked.returncode == 0, (mode, checked.stderr)
    assert '"profile": "native-final-data-1800"' in checked.stdout, checked.stdout
    result = subprocess.run(["bash"], input=renew, cwd=root, env=env,
                            text=True, capture_output=True, timeout=30)
    assert (result.returncode == 0) == (mode == "success"), (
        mode, result.stdout, result.stderr)
    assert (root / "events").read_text().splitlines() == ["verify", "renew"]
    assert ("handoff_receiver_renewal=PASS" in result.stdout) == (mode == "success")
print(f"real_yaml_chained_native_final_data_renewal=PASS cases={native_cases}")
staged_profiles = {
    "live-betting-data-resume-v4": {
        "lease": 3600, "approval": 1200, "startup": 360, "renewal": 120,
    },
    "live-betting-data-resume-v5": {
        "lease": 7200, "approval": 2400, "startup": 600, "renewal": 300,
    },
}
staged_cases = 0
for profile, limits in staged_profiles.items():
    for mode in (
        "success", "phase-exhausted-after-physical-renewal",
        "reserve-exhausted-after-physical-renewal",
        "completed-prestart-overrun", "completed-startup-overrun",
        "tuple-mismatch",
    ):
        staged_cases += 1
        now = int(time.time())
        current = dict(
            state, now=now, after=now,
            deadline=now + limits["lease"] - 300,
            packaged=now - 265, created=now - 240, started=now - 180,
            validated=now - 140, verified=now - 40, mode=mode,
            profile=profile,
        )
        if mode == "phase-exhausted-after-physical-renewal":
            verified_age = limits["renewal"] + 1
            validated_age = verified_age + 20
            started_age = validated_age + 100
            created_age = started_age + 100
            packaged_age = created_age + 50
            renewal_age = packaged_age + 35
            current.update(
                now=now - 3, after=now - 2,
                verified=now - verified_age,
                validated=now - validated_age,
                started=now - started_age,
                created=now - created_age,
                packaged=now - packaged_age,
                deadline=now + limits["lease"] - renewal_age,
            )
        elif mode == "reserve-exhausted-after-physical-renewal":
            current["after"] = current["deadline"] - 600
        elif mode == "completed-prestart-overrun":
            created_age = 180 + limits["approval"] + 1
            packaged_age = created_age + 50
            current.update(
                created=now - created_age,
                packaged=now - packaged_age,
                deadline=now + limits["lease"] - packaged_age - 35,
            )
        elif mode == "completed-startup-overrun":
            validated_age = 40 + limits["startup"] + 1
            started_age = validated_age + 100
            created_age = started_age + 100
            packaged_age = created_age + 50
            current.update(
                validated=now - validated_age,
                started=now - started_age,
                created=now - created_age,
                packaged=now - packaged_age,
                deadline=now + limits["lease"] - packaged_age - 35,
            )
        for name in ("events", "renewed", "lock.json"):
            (root / name).unlink(missing_ok=True)
        (root / "state.json").write_text(json.dumps(current))
        checked = subprocess.run(
            ["bash"], input=verify, cwd=root, env=env,
            text=True, capture_output=True, timeout=30,
        )
        # Completed-stage overruns are tolerated while the physical lease,
        # reserve and whole-path budget still hold.
        success = mode in {
            "success", "completed-prestart-overrun",
            "completed-startup-overrun",
        }
        assert checked.returncode == 0, (profile, mode, checked.stderr)
        result = subprocess.run(
            ["bash"], input=renew, cwd=root, env=env,
            text=True, capture_output=True, timeout=30,
        )
        assert (result.returncode == 0) == success, (
            profile, mode, result.stdout, result.stderr,
        )
        assert (root / "events").read_text().splitlines() == [
            "verify", "renew",
        ]
        assert (
            "handoff_receiver_renewal=PASS" in result.stdout
        ) == success
        if mode == "phase-exhausted-after-physical-renewal":
            assert (
                "exhausted its authenticated v4 phase or reserve"
                in result.stderr
            )
print(
    "real_yaml_receiver_v4_v5_phase_completion_and_legacy_profile_isolation="
    f"PASS cases={staged_cases}"
)
PY


write_manifest() {
  local directory="$1"
  python3 - "$directory" <<'PY'
import hashlib
import sys
from pathlib import Path

root = Path(sys.argv[1])
manifest = root / "SHA256SUMS"
rows = []
for path in sorted(root.rglob("*")):
    if not path.is_file() or path == manifest:
        continue
    relative = path.relative_to(root).as_posix()
    rows.append(f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {relative}")
manifest.write_text("\n".join(rows) + "\n", encoding="utf-8")
PY
}

make_resume_baseline() {
  local directory="$1"
  local capture_run_id="$2"
  local recovery_run_id="$3"
  mkdir -p "$directory"
  cat >"$directory/baseline-provenance.env" <<EOF
baseline_capture_run_id=$capture_run_id
baseline_recovery_run_id=$recovery_run_id
EOF
  write_manifest "$directory"
  shasum -a 256 "$directory/SHA256SUMS" | awk '{print $1}'
}

cat >"$stub_bin/kubectl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail

state="${STUB_STATE_DIR:?}"
scenario="${STUB_SCENARIO:?}"
mkdir -p "$state/jobs" "$state/applied"

is_blocked_reschedule_job() {
  local job="$1"
  local manifest="$state/jobs/$job.yaml"
  [[ -f "$manifest" ]] || return 1
  grep -Fq 'rescheduleSyntheticEvent.js' "$manifest" || return 1
  if [[ "$scenario" == "reschedule-blocked-apply" ]]; then
    grep -Fq -- '- "apply"' "$manifest"
  else
    [[ "$scenario" == reschedule-blocked* ]]
  fi
}

is_blocked_cleanup_job() {
  local job="$1"
  local manifest="$state/jobs/$job.yaml"
  [[ -f "$manifest" ]] || return 1
  grep -Fq 'cleanupPreSeptemberEvents.js' "$manifest" || return 1
  [[ "$scenario" == cleanup-blocked* ]]
}

is_blocked_report_job() {
  is_blocked_reschedule_job "$1" || is_blocked_cleanup_job "$1"
}

if [[ "${1:-}" == "create" && "${2:-}" == "-f" && "${3:-}" == "-" ]]; then
  manifest="$(mktemp "$state/jobs/pending.XXXXXX")"
  cat >"$manifest"
  job="$(
    awk '
      /^metadata:/ { in_metadata=1; next }
      in_metadata && /^  name:/ { print $2; exit }
    ' "$manifest"
  )"
  [[ -n "$job" ]]
  mv "$manifest" "$state/jobs/$job.yaml"
  command_kind=backfill
  grep -Fq 'rescheduleSyntheticEvent.js' "$state/jobs/$job.yaml" &&
    command_kind=reschedule
  grep -Fq 'ensureDraftIndexes.js' "$state/jobs/$job.yaml" &&
    command_kind=index
  grep -Fq 'cleanupPreSeptemberEvents.js' "$state/jobs/$job.yaml" &&
    command_kind=backoffice-cleanup
  command_mode=dry-run
  grep -Fq -- '- "apply"' "$state/jobs/$job.yaml" && command_mode=apply
  grep -Fq -- '- "--apply"' "$state/jobs/$job.yaml" && command_mode=apply
  grep -Fq -- '- "verify"' "$state/jobs/$job.yaml" && command_mode=verify
  printf 'job\t%s\t%s\t%s\n' \
    "$job" "$command_kind" "$command_mode" >>"$state/sequence.tsv"
  exit 0
fi

if [[ "${1:-}" == "get" ]]; then
  case "${2:-}" in
    namespace|service)
      printf '{}\n'
      exit 0
      ;;
    secret)
      if [[ "$scenario" == "secret-api-error" ]]; then
        echo "forbidden" >&2
        exit 9
      fi
      exit 0
      ;;
    serviceaccount)
      printf '{"imagePullSecrets":[]}\n'
      exit 0
      ;;
    job)
      if is_blocked_report_job "${3:-}"; then
        if [[ "$scenario" == "reschedule-blocked-status-retry" &&
          ! -e "$state/job-status-read-failed" ]]; then
          touch "$state/job-status-read-failed"
          exit 9
        fi
        if [[ "$scenario" == "reschedule-blocked-succeeded-deadline" ]]; then
          printf '%s\n' \
            '{"status":{"succeeded":1,"conditions":[{"type":"Failed","status":"True","reason":"DeadlineExceeded"}]}}'
        elif [[ ("$scenario" == "reschedule-blocked-pod-phase-race" ||
              "$scenario" == "reschedule-blocked-contradictory-success") &&
          ! -e "$state/pod-phase-race-observed" ]]; then
          printf '{"status":{}}\n'
        elif [[ "$scenario" == "reschedule-blocked-contradictory-success" ]]; then
          printf '%s\n' \
            '{"status":{"succeeded":1,"conditions":[{"type":"Complete","status":"True","reason":"CompletionsReached"}]}}'
        else
          failure_reason=BackoffLimitExceeded
          [[ "$scenario" != "reschedule-blocked-deadline" ]] ||
            failure_reason=DeadlineExceeded
          jq -n --arg reason "$failure_reason" '{
            status:{
              failed:1,
              conditions:[{
                type:"Failed",
                status:"True",
                reason:$reason
              }]
            }
          }'
        fi
      elif [[ "$scenario" == "image-pull" ]]; then
        printf '{"status":{}}\n'
      else
        printf '%s\n' \
          '{"status":{"succeeded":1,"conditions":[{"type":"Complete","status":"True","reason":"CompletionsReached"}]}}'
      fi
      exit 0
      ;;
    deployment)
      printf 'runtime\t%s\n' "${3:-missing}" >>"$state/sequence.tsv"
      printf '0|0|0|0'
      exit 0
      ;;
    pods)
      selected_job=""
      for argument in "$@"; do
        if [[ "$argument" == job-name=* ]]; then
          selected_job="${argument#job-name=}"
        fi
      done
      if [[ -n "$selected_job" ]] &&
        is_blocked_report_job "$selected_job"; then
        [[ "$scenario" != "reschedule-blocked-status-error" ]] || exit 9
        if [[ "$scenario" == "reschedule-blocked-status-retry" &&
          ! -e "$state/pod-status-read-failed" ]]; then
          touch "$state/pod-status-read-failed"
          exit 9
        fi
        pod_phase=Failed
        if [[ ("$scenario" == "reschedule-blocked-pod-phase-race" ||
              "$scenario" == "reschedule-blocked-contradictory-success") &&
          ! -e "$state/pod-phase-race-observed" ]]; then
          pod_phase=Running
          touch "$state/pod-phase-race-observed"
        elif [[ "$scenario" == "reschedule-blocked-never-converges" ]]; then
          pod_phase=Running
        fi
        container_signal=0
        [[ "$scenario" != "reschedule-blocked-signaled" ]] || container_signal=15
        jq -n \
          --arg pod_phase "$pod_phase" \
          --argjson container_signal "$container_signal" '{
          items:[{
            status:{
              phase:$pod_phase,
              containerStatuses:[{
                state:{
                  terminated:{
                    reason:"Error",
                    exitCode:1,
                    signal:$container_signal,
                    message:"private runtime detail"
                  }
                }
              }]
            }
          }]
        }'
      elif [[ "$scenario" == "image-pull" && "$*" == *"job-name="* ]]; then
        printf '%s\n' \
          '{"items":[{"status":{"phase":"Pending","containerStatuses":[{"state":{"waiting":{"reason":"ImagePullBackOff","message":"secret registry detail"}}}]}}]}'
      elif [[ "$*" == *"app=gaming-auth-mongo"* ]]; then
        printf 'mongo-0'
      elif [[ "$*" == *"app=gaming-rabbitmq"* ]]; then
        printf 'rabbitmq-0'
      else
        printf '{"items":[]}\n'
      fi
      exit 0
      ;;
  esac
fi

if [[ "${1:-}" == "logs" ]]; then
  job="${2#job/}"
  manifest="$state/jobs/$job.yaml"
  [[ -f "$manifest" ]]
  service="$(
    sed -n 's#.*gaming_shared_never_matches##; s#.*\/gaming_\([a-z]*\)".*#\1#p' "$manifest" |
      head -n 1
  )"
  [[ -n "$service" ]]
  is_apply=false
  grep -Fq -- '- "--apply"' "$manifest" && is_apply=true

  if grep -Fq 'rescheduleSyntheticEvent.js' "$manifest"; then
    if is_blocked_reschedule_job "$job" &&
      [[ "$scenario" == "reschedule-blocked-exception" ]]; then
      printf 'database exception for secret-user\n'
      exit 0
    fi
    if is_blocked_reschedule_job "$job"; then
      changed=0
      reason="event or Slip dependency"
      blocker_database="gaming_bet"
      blocker_collection="bets"
      mode=dry-run
      grep -Fq -- '- "apply"' "$manifest" && mode=apply
      grep -Fq -- '- "verify"' "$manifest" && mode=verify
      [[ "$scenario" != "reschedule-blocked-changed" ]] || changed=1
      [[ "$scenario" != "reschedule-blocked-unknown-reason" ]] ||
        reason="event or Slip dependency for secret-user"
      if [[ "$scenario" == "reschedule-blocked-source-missing" ]]; then
        reason="Backoffice source identity does not match the reviewed fixture"
        blocker_database="gaming_backoffice"
        blocker_collection="events"
      fi
      blocked_report="$(
        jq -n \
          --arg mode "$mode" \
          --arg reason "$reason" \
          --arg blocker_database "$blocker_database" \
          --arg blocker_collection "$blocker_collection" \
          --argjson changed "$changed" '{
            mode:$mode,
            targetEventId:"0fd6a3633bf1fcf09d95c17d",
            targetKickoff:"2026-09-13T08:05:00.000Z",
            state:"blocked",
            ready:false,
            scanned:20,
            matched:0,
            changed:$changed,
            errorCount:1,
            journalVerified:false,
            snapshotDocumentCount:0,
            targetDocumentCount:0,
            blockers:[{
              database:$blocker_database,
              collection:$blocker_collection,
              count:1,
              reason:$reason
            }]
          }'
      )"
      printf '%s\n' "$blocked_report"
      if [[ "$scenario" == "reschedule-blocked-multiple" ]]; then
        printf '%s\n' "$blocked_report"
      fi
      if [[ "$scenario" == "reschedule-blocked-log-retry" &&
        ! -e "$state/log-read-failed" ]]; then
        touch "$state/log-read-failed"
        exit 9
      fi
      [[ "$scenario" != "reschedule-blocked-log-error" ]] || exit 9
      exit 0
    fi
    mode=dry-run
    reschedule_state=candidate
    matched=0
    changed=0
    journal_verified=false
    snapshot_document_count=0
    target_document_count=3
    if [[ "$scenario" == "final" ]]; then
      reschedule_state=completed
      matched=1
      journal_verified=true
    fi
    if grep -Fq -- '- "apply"' "$manifest"; then
      mode=apply
      reschedule_state=applied
      changed=4
      journal_verified=true
      touch "$state/applied/event-reschedule"
    elif grep -Fq -- '- "verify"' "$manifest"; then
      mode=verify
      reschedule_state=verified
      journal_verified=true
    elif [[ -f "$state/applied/event-reschedule" ]]; then
      reschedule_state=applied
      matched=3
      journal_verified=true
    fi
    jq -n \
      --arg mode "$mode" \
      --arg state "$reschedule_state" \
      --argjson matched "$matched" \
      --argjson changed "$changed" \
      --argjson journal_verified "$journal_verified" \
      --argjson snapshot_document_count "$snapshot_document_count" '{
        mode:$mode,
        targetEventId:"0fd6a3633bf1fcf09d95c17d",
        targetKickoff:"2026-09-13T08:05:00.000Z",
        state:$state,
        ready:true,
        scanned:20,
        matched:$matched,
        changed:$changed,
        errorCount:0,
        journalVerified:$journal_verified,
        snapshotDocumentCount:$snapshot_document_count,
        targetDocumentCount:3,
        blockers:[]
      } + (
        if $journal_verified
        then {
          snapshotSha256:
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          targetSha256:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        }
        else {}
        end
      )'
    exit 0
  fi

  if grep -Fq 'cleanupPreSeptemberEvents.js' "$manifest"; then
    mode=dry-run
    grep -Fq -- '- "apply"' "$manifest" && mode=apply
    grep -Fq -- '- "verify"' "$manifest" && mode=verify

    if is_blocked_cleanup_job "$job" &&
      [[ "$scenario" == "cleanup-blocked-exception" ]]; then
      printf 'database exception mongodb://private/secret-document\n'
      exit 0
    fi
    if is_blocked_cleanup_job "$job"; then
      reason=malformed_time
      [[ "$scenario" != "cleanup-blocked-unknown-reason" ]] ||
        reason=private_event_name
      extra_payload='{}'
      [[ "$scenario" != "cleanup-blocked-unsafe-field" ]] ||
        extra_payload='{"eventName":"secret-event-name","sourceSha":"secret-source"}'
      blocked_report="$(
        jq -n \
          --arg mode "$mode" \
          --arg reason "$reason" \
          --argjson extra "$extra_payload" '
            {
              operationId:"backoffice-events-before:2026-09-01T00:00:00Z",
              schemaVersion:"backoffice-pre-september-events-cleanup-v1",
              mode:$mode,
              state:"blocked",
              cutoff:"2026-09-01T00:00:00Z",
              counts:{
                scannedCount:7,
                candidateCount:0,
                journaledCount:0,
                deletedCount:0,
                remainingCandidateCount:0,
                remainingJournalCount:0,
                malformedTimeCount:1
              },
              digest:null,
              reasonCodes:[$reason]
            } + $extra
          '
      )"
      printf '%s\n' "$blocked_report"
      if [[ "$scenario" == "cleanup-blocked-multiple" ]]; then
        printf '%s\n' "$blocked_report"
      fi
      exit 0
    fi

    cleanup_state=candidate
    candidate_count=2
    journaled_count=0
    deleted_count=0
    remaining_candidate_count=2
    digest=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
    if [[ "$scenario" == "cleanup-applied" ]]; then
      journaled_count=2
      remaining_candidate_count=0
      if [[ "$mode" == "verify" ]]; then
        cleanup_state=verified
      else
        cleanup_state=applied
      fi
    elif [[ "$mode" == "apply" ]]; then
      cleanup_state=applied
      journaled_count=2
      deleted_count=2
      remaining_candidate_count=0
      touch "$state/applied/backoffice-cleanup"
    elif [[ "$mode" == "verify" ]]; then
      [[ -e "$state/applied/backoffice-cleanup" ]]
      cleanup_state=verified
      journaled_count=2
      remaining_candidate_count=0
    fi
    jq -n \
      --arg mode "$mode" \
      --arg state "$cleanup_state" \
      --arg digest "$digest" \
      --argjson candidate_count "$candidate_count" \
      --argjson journaled_count "$journaled_count" \
      --argjson deleted_count "$deleted_count" \
      --argjson remaining_candidate_count "$remaining_candidate_count" '{
        operationId:"backoffice-events-before:2026-09-01T00:00:00Z",
        schemaVersion:"backoffice-pre-september-events-cleanup-v1",
        mode:$mode,
        state:$state,
        cutoff:"2026-09-01T00:00:00Z",
        counts:{
          scannedCount:5,
          candidateCount:$candidate_count,
          journaledCount:$journaled_count,
          deletedCount:$deleted_count,
          remainingCandidateCount:$remaining_candidate_count,
          remainingJournalCount:0,
          malformedTimeCount:0
        },
        digest:$digest,
        reasonCodes:[]
      }'
    exit 0
  fi

  if grep -Fq 'ensureDraftIndexes.js' "$manifest"; then
    index_state=missing
    ready=false
    changed=0
    blockers=1
    all_applied=true
    for expected in event gamemaster moderation resulting bet slip; do
      [[ -f "$state/applied/$expected" ]] || all_applied=false
    done
    if [[ "$scenario" == "final" || "$all_applied" == "true" ]]; then
      ready=true
      blockers=0
    fi
    if [[ -f "$state/applied/slip-index" ]]; then
      index_state=matching
      ready=true
      blockers=0
    fi
    if [[ "$is_apply" == "true" ]]; then
      touch "$state/applied/slip-index"
      changed=1
    fi
    mode=dry-run
    [[ "$is_apply" == "false" ]] || mode=apply
    jq -n \
      --arg mode "$mode" \
      --arg index_state "$index_state" \
      --argjson ready "$ready" \
      --argjson changed "$changed" \
      --argjson blockers "$blockers" '{
        mode:$mode,
        ready:$ready,
        scanned:3,
        matched:$blockers,
        changed:$changed,
        skipped:(3-$blockers),
        errorCount:$blockers,
        existingIndex:$index_state,
        indexName:"slip_draft_unique_by_kind",
        blocking:{
          draftCount:3,
          duplicateGroupCount:0,
          duplicateDraftCount:0,
          missingBetKindCount:$blockers,
          invalidBetKindCount:0,
          missingDraftKeyCount:0,
          invalidDraftKeyCount:0,
          mismatchedDraftKeyCount:0,
          missingRowKindCount:0,
          invalidRowKindCount:0,
          mismatchedRowKindCount:0,
          unnormalizedDraftCount:$blockers
        }
      }'
    exit 0
  fi

  matched=0
  changed=0
  mode=dry-run
  if [[ "$scenario" == "pending" ]]; then
    matched=2
  elif [[ "$scenario" == "backfills" && ! -f "$state/applied/$service" ]]; then
    matched=1
  fi
  if [[ "$is_apply" == "true" ]]; then
    mode=apply
    matched=1
    changed=1
    touch "$state/applied/$service"
  fi

  duplicate_json='[]'
  if [[ "$scenario" == "duplicates" && "$service" == "slip" ]]; then
    duplicate_json='[{"userId":"secret-user","betKind":"PRE_MATCH","count":2,"slipIds":["secret-slip"]}]'
  fi
  accounting_json=null
  if [[ "$service" == "resulting" && "$mode" == "dry-run" ]]; then
    accounting_json='{"status":"NO_SEALED_SNAPSHOT"}'
    if [[ "$scenario" == accounting-diagnostics* ]]; then
      accounting_json='{
        "status":"SEALED_SNAPSHOT_DIAGNOSED","snapshotId":"risk_101_1",
        "cutAt":"2020-01-01T00:00:00.000Z",
        "manifestHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "openPositions":"UNAVAILABLE","positions":4,"movements":1,
        "unavailableOpenPositions":3,"unavailableHistories":4,
        "missingEvidence":{"scope":3,"placement":2,"principal":2,"other":0,"rawDocument":"secret-user"},
        "sourceEvidence":{
          "matchedCut":1,"changedSinceCut":1,"missingSource":1,"missingBasis":1,
          "originalManifestPresent":1,"principalSnapshotPresent":1,"rawDocument":"secret-user",
          "accountingReasons":{
            "NOT_RECORDED":1,"COMPLETE":0,"HISTORY_MISSING":0,"AUTHORITY_UNAVAILABLE":0,
            "LEGACY_PRECISION_UNSUPPORTED":0,"AMOUNT_UNSUPPORTED":0,"INVALID":0,
            "rawReason":"secret-user"
          }
        },
        "rawDocument":{"userId":"secret-user","slipId":"secret-slip","wager":10}
      }'
      if [[ "$scenario" == "accounting-diagnostics-invalid-count" ]]; then
        accounting_json="$(jq '.missingEvidence.scope = -1' <<<"$accounting_json")"
      elif [[ "$scenario" == "accounting-diagnostics-private-id" ]]; then
        accounting_json="$(jq '.snapshotId = "secret-user"' <<<"$accounting_json")"
      elif [[ "$scenario" == "accounting-diagnostics-invalid-source-count" ]]; then
        accounting_json="$(jq '.sourceEvidence.matchedCut = -1' <<<"$accounting_json")"
      elif [[ "$scenario" == "accounting-diagnostics-invalid-source-reasons" ]]; then
        accounting_json="$(jq '.sourceEvidence.accountingReasons.NOT_RECORDED = 2' <<<"$accounting_json")"
      elif [[ "$scenario" == "accounting-diagnostics-predecessor" ]]; then
        accounting_json="$(jq 'del(.sourceEvidence)' <<<"$accounting_json")"
      fi
    fi
  fi
  jq -n \
    --arg mode "$mode" \
    --arg service "$service" \
    --argjson matched "$matched" \
    --argjson changed "$changed" \
    --argjson accounting "$accounting_json" \
    --argjson duplicates "$duplicate_json" '{
      mode:$mode,
      batchSize:100,
      collection:"all",
      scanned:5,
      matched:$matched,
      changed:$changed,
      skipped:(5-$matched),
      errorCount:0,
      collections:[{
        collection:$service,
        scanned:5,
        matched:$matched,
        changed:$changed,
        skipped:(5-$matched),
        errorCount:0
      }],
      duplicateDrafts:$duplicates
    } + (if $accounting == null then {} else {accountingSnapshot:$accounting} end)'
  exit 0
fi

if [[ "${1:-}" == "delete" && "${2:-}" == "job" ]]; then
  [[ "$scenario" != "reschedule-blocked-delete-error" ]] || exit 9
  mkdir -p "$state/deleted"
  touch "$state/deleted/${3:-unknown}"
  exit 0
fi

if [[ "${1:-}" == "delete" || "${1:-}" == "rollout" || "${1:-}" == "exec" ]]; then
  exit 0
fi

echo "unexpected kubectl invocation: $*" >&2
exit 1
SH
chmod +x "$stub_bin/kubectl"

cat >"$stub_bin/gh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail

[[ "${1:-}" == "api" ]]
if [[ "${STUB_REQUIRE_GH_TOKEN:-false}" == true ]]; then
  printf 'gh-boundary\n' >>"${STUB_GH_BOUNDARY_LOG:?}"
  [[ "${GH_TOKEN:-}" == fixture-native-token ]] || exit 4
fi
endpoint="${2:-}"
case "$endpoint" in
  */actions/workflows/oci-live-data-rollout.yml)
    printf '{"id":339733789}\n'
    ;;
  */actions/runs/*/attempts/1)
    requested_run_id="${endpoint%/attempts/1}"
    requested_run_id="${requested_run_id##*/}"
    jq -n \
      --argjson id "${STUB_RESUME_RUN_ID:?}" \
      --argjson workflow_id 339733789 \
      --arg source_sha "${STUB_RESUME_RUN_SOURCE:?}" \
      --arg repository "${STUB_RESUME_REPOSITORY:?}" \
      --arg title "oci-live-data apply-slip-index ${STUB_RESUME_RUN_SOURCE}" \
      --arg requested_run_id "$requested_run_id" '{
        id: $id,
        workflow_id: $workflow_id,
        path: ".github/workflows/oci-live-data-rollout.yml",
        event: "workflow_dispatch",
        head_sha: $source_sha,
        head_branch: "master",
        head_repository: {full_name: $repository},
        status: "completed",
        conclusion: "success",
        run_attempt: 1,
        display_title: $title,
        requested_run_id: $requested_run_id
      }'
    ;;
  *)
    echo "unexpected gh api endpoint: $endpoint" >&2
    exit 1
    ;;
esac
SH
chmod +x "$stub_bin/gh"

for service in auth bet backoffice client event gamemaster moderation resulting slip; do
  printf '%s\tregistry.example/betstan\tregistry.example/betstan@sha256:%064d\tsha256:%064d\tsha256:%064d\n' \
    "$service" 1 1 1 >>"$images_file"
done

run_phase() {
  local phase="$1"
  local scenario="$2"
  local run_id="$3"
  local output="$4"
  local recovery_run_id="${5:-0}"
  local recovery_source_sha="${6:-none}"
  local baseline_sha="${7:-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}"
  local checkpoint_source_sha="${8:-$CHECKPOINT_SOURCE_SHA}"
  local job_timeout="${JOB_TIMEOUT_OVERRIDE_SECONDS:-10}"
  local terminal_grace="${JOB_TERMINAL_GRACE_OVERRIDE_SECONDS:-30}"
  local maintenance_fence=false
  local writers_quiesced=false
  local runtime_handoff=false
  local lock_handoff=false
  if [[ "$phase" != "dry-run" ]]; then
    maintenance_fence=true
    writers_quiesced=true
  fi
  if [[ "$phase" == "apply-slip-index" ]]; then
    runtime_handoff=true
    lock_handoff=true
  fi
  rm -rf -- "$stub_state"
  mkdir -p "$stub_state"
  PATH="$stub_bin:$PATH" \
  STUB_STATE_DIR="$stub_state" \
  STUB_SCENARIO="$scenario" \
  PHASE="$phase" \
  SOURCE_SHA="$SOURCE_SHA" \
  BUILD_RUN_ID="$BUILD_RUN_ID" \
  INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  CHECKPOINT_SOURCE_SHA="$checkpoint_source_sha" \
  DISK_CHECKPOINT_RUN_ID="$DISK_CHECKPOINT_RUN_ID" \
  DISK_CHECKPOINT_SHA256="$DISK_CHECKPOINT_SHA256" \
  DISK_CHECKPOINT_DISPOSITION="$DISK_CHECKPOINT_DISPOSITION" \
  IMAGE_PROVENANCE_FILE="$images_file" \
  OUTPUT_DIR="$output" \
  OCI_K8S_NAMESPACE=betstan-oci \
  JOB_TIMEOUT_SECONDS="$job_timeout" \
  JOB_TERMINAL_STATE_GRACE_SECONDS="$terminal_grace" \
  GITHUB_RUN_ID="$run_id" \
  GITHUB_RUN_ATTEMPT=1 \
  BASELINE_SHA256="$baseline_sha" \
  BASELINE_RECOVERY_RUN_ID="$recovery_run_id" \
  BASELINE_RECOVERY_SOURCE_SHA="$recovery_source_sha" \
  MAINTENANCE_FENCE_ENFORCED="$maintenance_fence" \
  WRITERS_QUIESCED="$writers_quiesced" \
  RUNTIME_HELD_FOR_DEPLOY="$runtime_handoff" \
  OPERATION_LOCK_ENFORCED=true \
  OPERATION_LOCK_HANDOFF="$lock_handoff" \
    "$RUNNER" >/dev/null
}

if [[ -n "${PRODUCER_FIXTURE_REQUEST:-}" ]]; then
  SOURCE_SHA="$(jq -er '.source_sha' "$PRODUCER_FIXTURE_REQUEST")"
  BUILD_RUN_ID="$(jq -er '.build_run_id' "$PRODUCER_FIXTURE_REQUEST")"
  INFRASTRUCTURE_RUN_ID="$(jq -er '.infrastructure_run_id' "$PRODUCER_FIXTURE_REQUEST")"
  CHECKPOINT_SOURCE_SHA="$(jq -er '.checkpoint_source_sha' "$PRODUCER_FIXTURE_REQUEST")"
  DISK_CHECKPOINT_RUN_ID="$(jq -er '.disk_checkpoint_run_id' "$PRODUCER_FIXTURE_REQUEST")"
  DISK_CHECKPOINT_SHA256="$(jq -er '.disk_checkpoint_sha256' "$PRODUCER_FIXTURE_REQUEST")"
  DISK_CHECKPOINT_DISPOSITION="$(jq -er '.disk_checkpoint_disposition' "$PRODUCER_FIXTURE_REQUEST")"
  images_file="$(jq -er '.images_file' "$PRODUCER_FIXTURE_REQUEST")"
  output="$(jq -er '.output_dir' "$PRODUCER_FIXTURE_REQUEST")"
  run_id="$(jq -er '.workflow_run_id' "$PRODUCER_FIXTURE_REQUEST")"
  baseline_sha="$(jq -er '.baseline_sha256' "$PRODUCER_FIXTURE_REQUEST")"
  mkdir -p "$output"
  authority="$(jq -er '.authority_file' "$PRODUCER_FIXTURE_REQUEST")"
  if [[ "$authority" != none ]]; then
    cp "$authority" "$output/resume-authority.env"
  fi
  run_phase apply-slip-index final "$run_id" "$output" 0 none "$baseline_sha"
  exit 0
fi

job_sequence_summary() {
  awk -F '\t' '$1 == "job" { print $3 ":" $4 }' "$stub_state/sequence.tsv" |
    paste -sd' ' -
}

pending_output="$work_dir/pending"
run_phase dry-run pending 4001 "$pending_output"
[[ ! -e "$pending_output/resume-images.tsv" ]] ||
  fail "non-resume dry-run unexpectedly packaged resume images"
[[ "$(job_sequence_summary)" == \
  "reschedule:dry-run backoffice-cleanup:dry-run backfill:dry-run backfill:dry-run backfill:dry-run backfill:dry-run backfill:dry-run backfill:dry-run index:dry-run" ]] ||
  fail "dry-run did not sequence reschedule, cleanup, compatibility, and index preflights"
grep -Fxq 'schema_version=live-betting-v6' "$pending_output/provenance.env"
grep -Fxq "checkpoint_source_sha=$CHECKPOINT_SOURCE_SHA" "$pending_output/provenance.env"
grep -Fxq "disk_checkpoint_run_id=$DISK_CHECKPOINT_RUN_ID" "$pending_output/provenance.env"
grep -Fxq "disk_checkpoint_sha256=$DISK_CHECKPOINT_SHA256" "$pending_output/provenance.env"
grep -Fxq "disk_checkpoint_disposition=$DISK_CHECKPOINT_DISPOSITION" "$pending_output/provenance.env"
grep -Fxq 'phase=dry-run' "$pending_output/provenance.env"
grep -Fxq 'backfill_complete=false' "$pending_output/provenance.env"
grep -Fxq 'index_ready=false' "$pending_output/provenance.env"
grep -Fxq 'event_reschedule_complete=false' "$pending_output/provenance.env"
grep -Fxq \
  'backoffice_pre_september_cleanup_complete=false' \
  "$pending_output/provenance.env"
jq -e '
  .kind == "backoffice-pre-september-events-cleanup" and
  .service == "backoffice" and
  .stage == "preflight" and
  .operationId == "backoffice-events-before:2026-09-01T00:00:00Z" and
  .schemaVersion == "backoffice-pre-september-events-cleanup-v1" and
  .mode == "dry-run" and
  .state == "candidate" and
  .cutoff == "2026-09-01T00:00:00Z" and
  .counts == {
    scannedCount:5,
    candidateCount:2,
    journaledCount:0,
    deletedCount:0,
    remainingCandidateCount:2,
    remainingJournalCount:0,
    malformedTimeCount:0
  } and
  (.digest | test("^[0-9a-f]{64}$")) and
  .reasonCodes == [] and
  .reasonCodeCount == 0
' "$pending_output/reports/preflight-backoffice-pre-september-cleanup.json" \
  >/dev/null ||
  fail "dry-run cleanup preflight did not retain the exact sanitized contract"
[[ ! -e "$pending_output/schema.env" ]] ||
  fail "dry-run emitted final schema evidence"
if grep -R -E \
    'secret-user|secret-slip|secret-event|eventName|mongoUri|mongodb://|sourceSha' \
    "$pending_output" >/dev/null; then
  fail "sanitized dry-run evidence leaked sensitive data"
fi

accounting_output="$work_dir/accounting-diagnostics"
run_phase dry-run accounting-diagnostics 4090 "$accounting_output"
jq -e '
  .accountingSnapshot.status == "SEALED_SNAPSHOT_DIAGNOSED" and
  .accountingSnapshot.snapshotId == "risk_101_1" and
  .accountingSnapshot.unavailableOpenPositions == 3 and
  .accountingSnapshot.missingEvidence == {scope:3, placement:2, principal:2, other:0} and
  .accountingSnapshot.sourceEvidence == {
    matchedCut:1, changedSinceCut:1, missingSource:1, missingBasis:1,
    originalManifestPresent:1, principalSnapshotPresent:1,
    accountingReasons:{
      NOT_RECORDED:1, COMPLETE:0, HISTORY_MISSING:0, AUTHORITY_UNAVAILABLE:0,
      LEGACY_PRECISION_UNSUPPORTED:0, AMOUNT_UNSUPPORTED:0, INVALID:0
    }
  }
' "$accounting_output/reports/preflight-resulting.json" >/dev/null ||
  fail "dry-run did not preserve bounded accounting evidence diagnostics"
if grep -R -E 'secret-user|secret-slip|rawDocument|wager' "$accounting_output" >/dev/null; then
  fail "accounting diagnostics leaked private source records"
fi
for scenario in accounting-diagnostics-invalid-count accounting-diagnostics-private-id; do
  if run_phase dry-run "$scenario" 4091 "$work_dir/$scenario" >"$work_dir/accounting-failure.log" 2>&1; then
    fail "invalid accounting diagnostic report was accepted"
  fi
  grep -Fq "Invalid accounting snapshot diagnostic report" "$work_dir/accounting-failure.log" ||
    fail "invalid accounting diagnostics did not fail at the report boundary"
done
for scenario in accounting-diagnostics-invalid-source-count accounting-diagnostics-invalid-source-reasons; do
  if run_phase dry-run "$scenario" 4092 "$work_dir/$scenario" >"$work_dir/accounting-failure.log" 2>&1; then
    fail "invalid accounting source evidence was accepted"
  fi
  grep -Fq "Invalid accounting source evidence diagnostic report" "$work_dir/accounting-failure.log" ||
    fail "invalid accounting source evidence did not fail at the report boundary"
done
predecessor_accounting_output="$work_dir/accounting-diagnostics-predecessor"
run_phase dry-run accounting-diagnostics-predecessor 4093 "$predecessor_accounting_output"
jq -e '.accountingSnapshot.status == "SEALED_SNAPSHOT_DIAGNOSED" and
  (.accountingSnapshot | has("sourceEvidence") | not)' \
  "$predecessor_accounting_output/reports/preflight-resulting.json" >/dev/null ||
  fail "predecessor accounting diagnostic reports became incompatible"

already_applied_output="$work_dir/cleanup-applied"
run_phase dry-run cleanup-applied 4018 "$already_applied_output"
grep -Fxq \
  'backoffice_pre_september_cleanup_complete=true' \
  "$already_applied_output/provenance.env" ||
  fail "an already-applied cleanup journal was not recognized"
jq -e '
  .mode == "dry-run" and
  .state == "applied" and
  .counts.journaledCount == .counts.candidateCount and
  .counts.remainingCandidateCount == 0 and
  .counts.remainingJournalCount == 0 and
  .counts.malformedTimeCount == 0 and
  .reasonCodes == []
' "$already_applied_output/reports/preflight-backoffice-pre-september-cleanup.json" \
  >/dev/null ||
  fail "already-applied cleanup preflight evidence is incomplete"

recovery_output="$work_dir/recovery"
recovery_source_sha=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
run_phase dry-run pending 4007 "$recovery_output" 799 "$recovery_source_sha"
grep -Fxq 'baseline_recovery_run_id=799' "$recovery_output/provenance.env"
grep -Fxq \
  "baseline_recovery_source_sha=$recovery_source_sha" \
  "$recovery_output/provenance.env"
EVIDENCE_DIR="$recovery_output" \
EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
EXPECTED_CHECKPOINT_SOURCE_SHA="$CHECKPOINT_SOURCE_SHA" \
EXPECTED_DISK_CHECKPOINT_RUN_ID="$DISK_CHECKPOINT_RUN_ID" \
EXPECTED_DISK_CHECKPOINT_SHA256="$DISK_CHECKPOINT_SHA256" \
EXPECTED_DISK_CHECKPOINT_DISPOSITION="$DISK_CHECKPOINT_DISPOSITION" \
EXPECTED_BASELINE_RECOVERY_RUN_ID=799 \
EXPECTED_BASELINE_RECOVERY_SOURCE_SHA="$recovery_source_sha" \
EXPECTED_PHASE=dry-run \
EXPECTED_RUN_ID=4007 \
EXPECTED_RUN_ATTEMPT=1 \
  "$VERIFIER" >/dev/null ||
  fail "recovered dry-run evidence was not consumable by its exact tuple"

recovery_backfill_output="$work_dir/recovery-backfills"
run_phase apply-backfills backfills 4008 "$recovery_backfill_output" \
  799 "$recovery_source_sha"
grep -Fxq \
  'baseline_recovery_run_id=799' \
  "$recovery_backfill_output/provenance.env"
grep -Fxq \
  "baseline_recovery_source_sha=$recovery_source_sha" \
  "$recovery_backfill_output/provenance.env"
EVIDENCE_DIR="$recovery_backfill_output" \
EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
EXPECTED_CHECKPOINT_SOURCE_SHA="$CHECKPOINT_SOURCE_SHA" \
EXPECTED_DISK_CHECKPOINT_RUN_ID="$DISK_CHECKPOINT_RUN_ID" \
EXPECTED_DISK_CHECKPOINT_SHA256="$DISK_CHECKPOINT_SHA256" \
EXPECTED_DISK_CHECKPOINT_DISPOSITION="$DISK_CHECKPOINT_DISPOSITION" \
EXPECTED_BASELINE_RECOVERY_RUN_ID=799 \
EXPECTED_BASELINE_RECOVERY_SOURCE_SHA="$recovery_source_sha" \
EXPECTED_PHASE=apply-backfills \
EXPECTED_RUN_ID=4008 \
EXPECTED_RUN_ATTEMPT=1 \
  "$VERIFIER" >/dev/null ||
  fail "recovered dry-run tuple was not preserved by apply-backfills"
if EVIDENCE_DIR="$recovery_backfill_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_CHECKPOINT_SOURCE_SHA="$CHECKPOINT_SOURCE_SHA" \
  EXPECTED_DISK_CHECKPOINT_RUN_ID="$DISK_CHECKPOINT_RUN_ID" \
  EXPECTED_DISK_CHECKPOINT_SHA256="$DISK_CHECKPOINT_SHA256" \
  EXPECTED_DISK_CHECKPOINT_DISPOSITION="$DISK_CHECKPOINT_DISPOSITION" \
  EXPECTED_BASELINE_RECOVERY_RUN_ID=799 \
  EXPECTED_BASELINE_RECOVERY_SOURCE_SHA=cccccccccccccccccccccccccccccccccccccccc \
  EXPECTED_PHASE=apply-backfills \
  EXPECTED_RUN_ID=4008 \
  EXPECTED_RUN_ATTEMPT=1 \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "apply-backfills accepted a substituted recovered-baseline source"
fi

blocked_output="$work_dir/reschedule-blocked"
blocked_log="$work_dir/reschedule-blocked.out"
if run_phase dry-run reschedule-blocked 4009 "$blocked_output" \
    >"$blocked_log" 2>&1; then
  fail "structured blocked reschedule report was accepted as rollout readiness"
fi
grep -Fq \
  'event reschedule is blocked; sanitized failure evidence recorded' \
  "$blocked_log" || {
  cat "$blocked_log" >&2
  fail "structured blocked reschedule did not report retained sanitized evidence"
}
blocked_report="$blocked_output/reports/preflight-event-reschedule.json"
blocked_failure="$blocked_output/reschedule-blocker-failure.json"
[[ -f "$blocked_report" && -f "$blocked_failure" &&
   -f "$blocked_output/SHA256SUMS" ]] ||
  fail "structured blocked reschedule did not retain checksummed evidence"
jq -e '
  .kind == "fixed-event-reschedule" and
  .stage == "preflight" and
  .mode == "dry-run" and
  .targetKickoff == "2026-09-13T08:05:00.000Z" and
  .state == "blocked" and
  .ready == false and
  .changed == 0 and
  .errorCount == 1 and
  .blockerCount == 1 and
  .blockers == [{
    service:"bet",
    collection:"bets",
    count:1,
    reasonCode:"event_or_slip_dependency"
  }]
' "$blocked_report" >/dev/null ||
  fail "structured blocked reschedule report was not normalized"
jq -e \
  --arg source_sha "$SOURCE_SHA" \
  --arg build_run_id "$BUILD_RUN_ID" \
  --arg infrastructure_run_id "$INFRASTRUCTURE_RUN_ID" '
    .schemaVersion == "live-betting-reschedule-blocker-v1" and
    .status == "FAIL" and
    .sourceSha == $source_sha and
    .buildRunId == $build_run_id and
    .infrastructureRunId == $infrastructure_run_id and
    .workflowRunId == "4009" and
    .workflowRunAttempt == "1" and
    .phase == "dry-run" and
    .stage == "preflight" and
    .targetEventId == "0fd6a3633bf1fcf09d95c17d" and
    .targetKickoff == "2026-09-13T08:05:00.000Z" and
    .mode == "dry-run" and
    .state == "blocked" and
    .ready == false and
    .changed == 0 and
    .errorCount == 1 and
    .blockerCount == 1 and
    (.reportSha256 | test("^[0-9a-f]{64}$")) and
    .job == {
      outcome:"failed",
      podCount:1,
      podPhase:"Failed",
      containerState:"terminated",
      containerReason:"Error",
      exitCode:1,
      signal:0
    } and
    (.completedAt | test(
      "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$"
    ))
  ' "$blocked_failure" >/dev/null ||
  fail "reschedule blocker failure envelope is incomplete"
expected_report_sha="$(shasum -a 256 "$blocked_report" | awk '{print $1}')"
[[ "$(jq -r '.reportSha256' "$blocked_failure")" == "$expected_report_sha" ]] ||
  fail "reschedule blocker failure envelope does not bind the sanitized report"
(
  cd "$blocked_output"
  shasum -a 256 -c SHA256SUMS >/dev/null
) || fail "reschedule blocker failure evidence checksum is invalid"
if EVIDENCE_DIR="$blocked_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=dry-run \
  EXPECTED_RUN_ID=4009 \
  EXPECTED_RUN_ATTEMPT=1 \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "reschedule blocker diagnostics were accepted as successful data evidence"
fi
[[ ! -e "$blocked_output/provenance.env" &&
   ! -e "$blocked_output/journal.json" &&
   ! -e "$blocked_output/schema.env" ]] ||
  fail "blocked reschedule emitted success-shaped rollout evidence"
if grep -R -E \
    'gaming_bet|event or Slip dependency|secret-user|mongodb://|private runtime detail' \
    "$blocked_output" >/dev/null; then
  fail "reschedule blocker evidence retained raw or sensitive diagnostics"
fi
[[ -e "$stub_state/deleted/live-data-event-4009-1" ]] ||
  fail "blocked reschedule did not delete its Kubernetes Job"

cleanup_blocked_output="$work_dir/cleanup-blocked"
cleanup_blocked_log="$work_dir/cleanup-blocked.out"
if run_phase dry-run cleanup-blocked 4019 "$cleanup_blocked_output" \
    >"$cleanup_blocked_log" 2>&1; then
  fail "structured blocked Backoffice cleanup was accepted as rollout readiness"
fi
grep -Fq \
  'Backoffice pre-September cleanup is blocked; sanitized failure evidence recorded' \
  "$cleanup_blocked_log" ||
  fail "blocked Backoffice cleanup did not report retained sanitized evidence"
cleanup_blocked_report="$cleanup_blocked_output/reports/preflight-backoffice-pre-september-cleanup.json"
cleanup_blocked_failure="$cleanup_blocked_output/backoffice-cleanup-blocker-failure.json"
[[ -f "$cleanup_blocked_report" &&
   -f "$cleanup_blocked_failure" &&
   -f "$cleanup_blocked_output/SHA256SUMS" ]] ||
  fail "blocked Backoffice cleanup did not retain checksummed evidence"
jq -e '
  (keys | sort) == ([
    "counts",
    "cutoff",
    "digest",
    "kind",
    "mode",
    "operationId",
    "reasonCodeCount",
    "reasonCodes",
    "schemaVersion",
    "service",
    "stage",
    "state"
  ] | sort) and
  .kind == "backoffice-pre-september-events-cleanup" and
  .service == "backoffice" and
  .stage == "preflight" and
  .operationId == "backoffice-events-before:2026-09-01T00:00:00Z" and
  .schemaVersion == "backoffice-pre-september-events-cleanup-v1" and
  .mode == "dry-run" and
  .state == "blocked" and
  .cutoff == "2026-09-01T00:00:00Z" and
  .counts == {
    scannedCount:7,
    candidateCount:0,
    journaledCount:0,
    deletedCount:0,
    remainingCandidateCount:0,
    remainingJournalCount:0,
    malformedTimeCount:1
  } and
  .digest == null and
  .reasonCodes == ["malformed_time"] and
  .reasonCodeCount == 1
' "$cleanup_blocked_report" >/dev/null ||
  fail "blocked Backoffice cleanup report was not normalized"
jq -e \
  --arg source_sha "$SOURCE_SHA" \
  --arg build_run_id "$BUILD_RUN_ID" \
  --arg infrastructure_run_id "$INFRASTRUCTURE_RUN_ID" '
    .schemaVersion == "live-betting-backoffice-cleanup-blocker-v1" and
    .status == "FAIL" and
    .sourceSha == $source_sha and
    .buildRunId == $build_run_id and
    .infrastructureRunId == $infrastructure_run_id and
    .workflowRunId == "4019" and
    .workflowRunAttempt == "1" and
    .phase == "dry-run" and
    .stage == "preflight" and
    .operationId == "backoffice-events-before:2026-09-01T00:00:00Z" and
    .cleanupSchemaVersion == "backoffice-pre-september-events-cleanup-v1" and
    .mode == "dry-run" and
    .state == "blocked" and
    .cutoff == "2026-09-01T00:00:00Z" and
    .reasonCodes == ["malformed_time"] and
    .reasonCodeCount == 1 and
    (.reportSha256 | test("^[0-9a-f]{64}$")) and
    .job == {
      outcome:"failed",
      podCount:1,
      podPhase:"Failed",
      containerState:"terminated",
      containerReason:"Error",
      exitCode:1,
      signal:0
    } and
    (.completedAt | test(
      "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$"
    ))
  ' "$cleanup_blocked_failure" >/dev/null ||
  fail "Backoffice cleanup blocker failure envelope is incomplete"
[[ "$(jq -r '.reportSha256' "$cleanup_blocked_failure")" == \
   "$(shasum -a 256 "$cleanup_blocked_report" | awk '{print $1}')" ]] ||
  fail "Backoffice cleanup blocker envelope does not bind its sanitized report"
(
  cd "$cleanup_blocked_output"
  shasum -a 256 -c SHA256SUMS >/dev/null
) || fail "Backoffice cleanup blocker checksums are invalid"
[[ ! -e "$cleanup_blocked_output/provenance.env" &&
   ! -e "$cleanup_blocked_output/journal.json" &&
   ! -e "$cleanup_blocked_output/schema.env" ]] ||
  fail "blocked Backoffice cleanup emitted success-shaped rollout evidence"
if grep -R -E \
    'secret-event-name|secret-source|mongodb://|private runtime detail|rawDocument' \
    "$cleanup_blocked_output" "$cleanup_blocked_log" 2>/dev/null |
    grep -q .; then
  fail "Backoffice cleanup blocker evidence leaked raw diagnostics"
fi
[[ -e "$stub_state/deleted/live-data-backoffice-4019-2" ]] ||
  fail "blocked Backoffice cleanup did not delete its Kubernetes Job"

for invalid_cleanup_scenario in \
  cleanup-blocked-multiple \
  cleanup-blocked-unknown-reason \
  cleanup-blocked-unsafe-field \
  cleanup-blocked-exception; do
  invalid_cleanup_output="$work_dir/$invalid_cleanup_scenario"
  invalid_cleanup_log="$work_dir/$invalid_cleanup_scenario.out"
  if run_phase dry-run "$invalid_cleanup_scenario" 4020 \
      "$invalid_cleanup_output" >"$invalid_cleanup_log" 2>&1; then
    fail "invalid blocked cleanup output was accepted: $invalid_cleanup_scenario"
  fi
  [[ ! -e "$invalid_cleanup_output/reports/preflight-backoffice-pre-september-cleanup.json" &&
     ! -e "$invalid_cleanup_output/backoffice-cleanup-blocker-failure.json" &&
     ! -e "$invalid_cleanup_output/SHA256SUMS" ]] ||
    fail "invalid blocked cleanup output persisted as trusted evidence: $invalid_cleanup_scenario"
  if grep -R -E \
      'secret-event-name|secret-source|private_event_name|mongodb://|secret-document' \
      "$invalid_cleanup_output" "$invalid_cleanup_log" 2>/dev/null |
      grep -q .; then
    fail "invalid blocked cleanup output leaked raw diagnostics: $invalid_cleanup_scenario"
  fi
  [[ -e "$stub_state/deleted/live-data-backoffice-4020-2" ]] ||
    fail "invalid blocked cleanup did not delete its Kubernetes Job: $invalid_cleanup_scenario"
done

missing_source_output="$work_dir/reschedule-blocked-source-missing"
missing_source_log="$work_dir/reschedule-blocked-source-missing.out"
if run_phase dry-run reschedule-blocked-source-missing 4017 \
    "$missing_source_output" >"$missing_source_log" 2>&1; then
  fail "missing source fixture was accepted as rollout readiness"
fi
missing_source_report="$missing_source_output/reports/preflight-event-reschedule.json"
missing_source_failure="$missing_source_output/reschedule-blocker-failure.json"
[[ -f "$missing_source_report" && -f "$missing_source_failure" &&
   -f "$missing_source_output/SHA256SUMS" ]] ||
  fail "missing source fixture did not retain checksummed blocker evidence"
jq -e '
  .state == "blocked" and
  .ready == false and
  .journalVerified == false and
  .snapshotDocumentCount == 0 and
  .targetDocumentCount == 0 and
  .blockers == [{
    service:"backoffice",
    collection:"events",
    count:1,
    reasonCode:"identity_mismatch"
  }]
' "$missing_source_report" >/dev/null ||
  fail "missing source fixture blocker was not normalized"
jq -e '
  .schemaVersion == "live-betting-reschedule-blocker-v1" and
  .status == "FAIL" and
  .workflowRunId == "4017" and
  .phase == "dry-run" and
  .state == "blocked" and
  .blockerCount == 1 and
  .job.exitCode == 1
' "$missing_source_failure" >/dev/null ||
  fail "missing source fixture failure envelope is incomplete"
(
  cd "$missing_source_output"
  shasum -a 256 -c SHA256SUMS >/dev/null
) || fail "missing source fixture blocker checksums are invalid"
[[ ! -e "$missing_source_output/provenance.env" &&
   ! -e "$missing_source_output/journal.json" &&
   ! -e "$missing_source_output/schema.env" ]] ||
  fail "missing source fixture emitted success-shaped rollout evidence"
[[ -e "$stub_state/deleted/live-data-event-4017-1" ]] ||
  fail "missing source fixture did not delete its Kubernetes Job"

race_output="$work_dir/reschedule-blocked-pod-phase-race"
race_log="$work_dir/reschedule-blocked-pod-phase-race.out"
if JOB_TIMEOUT_OVERRIDE_SECONDS=1 \
  run_phase dry-run reschedule-blocked-pod-phase-race 4012 "$race_output" \
      >"$race_log" 2>&1; then
  fail "pod-phase race blocker was accepted as rollout readiness"
fi
[[ -e "$stub_state/pod-phase-race-observed" ]] ||
  fail "pod-phase race scenario did not expose the transient Running phase"
[[ -f "$race_output/reports/preflight-event-reschedule.json" &&
   -f "$race_output/reschedule-blocker-failure.json" &&
   -f "$race_output/SHA256SUMS" ]] ||
  fail "pod-phase race discarded structured reschedule evidence"
jq -e '
  .status == "FAIL" and
  .workflowRunId == "4012" and
  .job == {
    outcome:"failed",
    podCount:1,
    podPhase:"Failed",
    containerState:"terminated",
    containerReason:"Error",
    exitCode:1,
    signal:0
  }
' "$race_output/reschedule-blocker-failure.json" >/dev/null ||
  fail "pod-phase race did not retain converged failed-job evidence"
(
  cd "$race_output"
  shasum -a 256 -c SHA256SUMS >/dev/null
) || fail "pod-phase race evidence checksum is invalid"
if grep -R -E \
    'gaming_bet|event or Slip dependency|secret-user|mongodb://|private runtime detail' \
    "$race_output" "$race_log" 2>/dev/null | grep -q .; then
  fail "pod-phase race evidence leaked raw diagnostics"
fi
[[ -e "$stub_state/deleted/live-data-event-4012-1" ]] ||
  fail "pod-phase race did not delete its Kubernetes Job"

nonconverging_output="$work_dir/reschedule-blocked-never-converges"
nonconverging_log="$work_dir/reschedule-blocked-never-converges.out"
nonconverging_started="$SECONDS"
if JOB_TERMINAL_GRACE_OVERRIDE_SECONDS=1 \
  run_phase dry-run reschedule-blocked-never-converges 4013 \
      "$nonconverging_output" >"$nonconverging_log" 2>&1; then
  fail "non-converging failed Job was accepted as rollout readiness"
fi
nonconverging_elapsed=$(( SECONDS - nonconverging_started ))
(( nonconverging_elapsed < 8 )) ||
  fail "terminal convergence used the longer execution deadline"
if [[ -d "$nonconverging_output" ]] &&
  find "$nonconverging_output" -type f -print -quit | grep -q .; then
  fail "non-converging failed Job persisted diagnostic evidence"
fi

delete_error_output="$work_dir/reschedule-blocked-delete-error"
delete_error_log="$work_dir/reschedule-blocked-delete-error.out"
if run_phase dry-run reschedule-blocked-delete-error 4014 \
    "$delete_error_output" >"$delete_error_log" 2>&1; then
  fail "delete-error blocker was accepted as rollout readiness"
fi
[[ -f "$delete_error_output/reports/preflight-event-reschedule.json" &&
   -f "$delete_error_output/reschedule-blocker-failure.json" &&
   -f "$delete_error_output/SHA256SUMS" ]] ||
  fail "Kubernetes Job deletion failure discarded blocker evidence"
(
  cd "$delete_error_output"
  shasum -a 256 -c SHA256SUMS >/dev/null
) || fail "delete-error blocker evidence checksum is invalid"
[[ ! -e "$stub_state/deleted/live-data-event-4014-1" ]] ||
  fail "delete-error scenario unexpectedly reported successful Job deletion"

status_retry_output="$work_dir/reschedule-blocked-status-retry"
status_retry_log="$work_dir/reschedule-blocked-status-retry.out"
if run_phase dry-run reschedule-blocked-status-retry 4015 \
    "$status_retry_output" >"$status_retry_log" 2>&1; then
  fail "status-retry blocker was accepted as rollout readiness"
fi
[[ -e "$stub_state/pod-status-read-failed" &&
   -e "$stub_state/job-status-read-failed" ]] ||
  fail "status-retry scenario did not exercise both transient status failures"
[[ -f "$status_retry_output/reports/preflight-event-reschedule.json" &&
   -f "$status_retry_output/reschedule-blocker-failure.json" &&
   -f "$status_retry_output/SHA256SUMS" ]] ||
  fail "transient Kubernetes status failures discarded blocker evidence"
(
  cd "$status_retry_output"
  shasum -a 256 -c SHA256SUMS >/dev/null
) || fail "status-retry blocker evidence checksum is invalid"

log_retry_output="$work_dir/reschedule-blocked-log-retry"
log_retry_log="$work_dir/reschedule-blocked-log-retry.out"
if run_phase dry-run reschedule-blocked-log-retry 4016 \
    "$log_retry_output" >"$log_retry_log" 2>&1; then
  fail "log-retry blocker was accepted as rollout readiness"
fi
[[ -e "$stub_state/log-read-failed" ]] ||
  fail "log-retry scenario did not exercise a transient partial log read"
[[ -f "$log_retry_output/reports/preflight-event-reschedule.json" &&
   -f "$log_retry_output/reschedule-blocker-failure.json" &&
   -f "$log_retry_output/SHA256SUMS" ]] ||
  fail "transient partial log failure discarded blocker evidence"
(
  cd "$log_retry_output"
  shasum -a 256 -c SHA256SUMS >/dev/null
) || fail "log-retry blocker evidence checksum is invalid"

for blocked_scenario in \
  reschedule-blocked-changed \
  reschedule-blocked-multiple \
  reschedule-blocked-exception \
  reschedule-blocked-unknown-reason \
  reschedule-blocked-deadline \
  reschedule-blocked-signaled \
  reschedule-blocked-succeeded-deadline \
  reschedule-blocked-status-error \
  reschedule-blocked-log-error \
  reschedule-blocked-contradictory-success; do
  invalid_output="$work_dir/$blocked_scenario"
  invalid_log="$work_dir/$blocked_scenario.out"
  invalid_job_timeout=10
  [[ "$blocked_scenario" != "reschedule-blocked-status-error" ]] ||
    invalid_job_timeout=1
  invalid_terminal_grace=30
  [[ "$blocked_scenario" != "reschedule-blocked-log-error" ]] ||
    invalid_terminal_grace=1
  if JOB_TIMEOUT_OVERRIDE_SECONDS="$invalid_job_timeout" \
    JOB_TERMINAL_GRACE_OVERRIDE_SECONDS="$invalid_terminal_grace" \
    run_phase dry-run "$blocked_scenario" 4010 "$invalid_output" \
      >"$invalid_log" 2>&1; then
    fail "invalid blocked reschedule output was accepted: $blocked_scenario"
  fi
  if [[ -d "$invalid_output" ]] &&
    find "$invalid_output" -type f -print -quit | grep -q .; then
    fail "invalid blocked reschedule output persisted evidence: $blocked_scenario"
  fi
  if grep -R -E \
      'secret-user|mongodb://|private runtime detail' \
      "$invalid_output" "$invalid_log" 2>/dev/null | grep -q .; then
    fail "invalid blocked reschedule output leaked raw diagnostics: $blocked_scenario"
  fi
  [[ -e "$stub_state/deleted/live-data-event-4010-1" ]] ||
    fail "invalid blocked reschedule did not delete its Kubernetes Job: $blocked_scenario"
done

apply_blocked_output="$work_dir/reschedule-blocked-apply"
apply_blocked_log="$work_dir/reschedule-blocked-apply.out"
if run_phase apply-backfills reschedule-blocked-apply 4011 \
    "$apply_blocked_output" >"$apply_blocked_log" 2>&1; then
  fail "structured blocked reschedule apply was accepted as rollout readiness"
fi
apply_blocked_report="$apply_blocked_output/reports/apply-event-reschedule.json"
[[ -f "$apply_blocked_report" &&
   -f "$apply_blocked_output/reschedule-blocker-failure.json" &&
   -f "$apply_blocked_output/SHA256SUMS" ]] ||
  fail "blocked reschedule apply did not retain checksummed evidence"
jq -e '
  .mode == "apply" and
  .stage == "apply" and
  .state == "blocked" and
  .ready == false and
  .changed == 0 and
  .blockers[0].reasonCode == "event_or_slip_dependency"
' "$apply_blocked_report" >/dev/null ||
  fail "blocked reschedule apply evidence is invalid"
jq -e '
  .status == "FAIL" and
  .phase == "apply-backfills" and
  .stage == "apply" and
  .mode == "apply" and
  .changed == 0 and
  .job.exitCode == 1
' "$apply_blocked_output/reschedule-blocker-failure.json" >/dev/null ||
  fail "blocked reschedule apply failure envelope is invalid"
(
  cd "$apply_blocked_output"
  shasum -a 256 -c SHA256SUMS >/dev/null
) || fail "blocked reschedule apply evidence checksum is invalid"
[[ ! -e "$apply_blocked_output/provenance.env" &&
   ! -e "$apply_blocked_output/journal.json" &&
   ! -e "$apply_blocked_output/schema.env" ]] ||
  fail "blocked reschedule apply emitted success-shaped evidence"
[[ -e "$stub_state/deleted/live-data-event-4011-21" ]] ||
  fail "blocked reschedule apply did not delete its Kubernetes Job"

backfill_output="$work_dir/backfills"
run_phase apply-backfills backfills 4002 "$backfill_output"
[[ "$(job_sequence_summary)" == \
  "reschedule:dry-run backfill:dry-run backfill:dry-run backfill:dry-run backfill:dry-run backfill:dry-run backfill:dry-run index:dry-run backfill:apply backfill:dry-run backfill:apply backfill:dry-run backfill:apply backfill:dry-run backfill:apply backfill:dry-run backfill:apply backfill:dry-run backfill:apply backfill:dry-run reschedule:apply reschedule:verify backoffice-cleanup:dry-run index:dry-run" ]] ||
  fail "backfill phase did not run cleanup preflight after reschedule verification"
grep -Fxq 'schema_version=live-betting-v6' "$backfill_output/provenance.env"
grep -Fxq 'phase=apply-backfills' "$backfill_output/provenance.env"
grep -Fxq 'backfill_complete=true' "$backfill_output/provenance.env"
grep -Fxq 'event_reschedule_complete=true' "$backfill_output/provenance.env"
grep -Fxq \
  'backoffice_pre_september_cleanup_complete=false' \
  "$backfill_output/provenance.env"
[[ -f "$backfill_output/reports/preflight-backoffice-pre-september-cleanup.json" &&
   ! -e "$backfill_output/reports/apply-backoffice-pre-september-cleanup.json" &&
   ! -e "$backfill_output/reports/verify-backoffice-pre-september-cleanup.json" ]] ||
  fail "backfill phase did not remain a cleanup preflight-only phase"
[[ ! -e "$backfill_output/schema.env" ]] ||
  fail "backfill phase emitted final schema evidence"

normal_baseline="$work_dir/normal-baseline"
normal_baseline_sha="$(make_resume_baseline "$normal_baseline" 4003 0)"
final_output="$work_dir/final"
run_phase apply-slip-index final 4003 "$final_output" 0 none "$normal_baseline_sha"
[[ "$(job_sequence_summary)" == \
  "reschedule:verify backfill:dry-run backfill:dry-run backfill:dry-run backfill:dry-run backfill:dry-run backfill:dry-run index:dry-run backfill:apply backfill:dry-run backfill:apply backfill:dry-run backfill:apply backfill:dry-run backfill:apply backfill:dry-run backfill:apply backfill:dry-run backfill:apply backfill:dry-run index:dry-run index:apply index:dry-run backoffice-cleanup:dry-run backoffice-cleanup:apply backoffice-cleanup:verify" ]] ||
  fail "final phase did not leave cleanup apply as its final database mutation"
grep -Fxq 'schema_version=live-betting-v6' "$final_output/provenance.env"
grep -Fxq 'schema_version=live-betting-v6' "$final_output/schema.env"
grep -Fxq 'phase=apply-slip-index' "$final_output/provenance.env"
grep -Fxq 'backfill_complete=true' "$final_output/schema.env"
grep -Fxq 'index_ready=true' "$final_output/schema.env"
grep -Fxq 'event_reschedule_complete=true' "$final_output/schema.env"
grep -Fxq \
  'backoffice_pre_september_cleanup_complete=true' \
  "$final_output/schema.env"
grep -Fxq 'runtime_held_for_deploy=true' "$final_output/schema.env"
grep -Fxq 'operation_lock_handoff=true' "$final_output/schema.env"
grep -Fxq 'baseline_recovery_source_sha=none' "$final_output/schema.env"
for cleanup_stage in preflight apply verify; do
  cleanup_report="$final_output/reports/${cleanup_stage}-backoffice-pre-september-cleanup.json"
  [[ -f "$cleanup_report" ]] ||
    fail "final phase omitted the $cleanup_stage cleanup report"
  jq -e \
    --arg stage "$cleanup_stage" '
      .kind == "backoffice-pre-september-events-cleanup" and
      .service == "backoffice" and
      .stage == $stage and
      .operationId == "backoffice-events-before:2026-09-01T00:00:00Z" and
      .schemaVersion == "backoffice-pre-september-events-cleanup-v1" and
      .cutoff == "2026-09-01T00:00:00Z" and
      (.digest | test("^[0-9a-f]{64}$")) and
      .counts.malformedTimeCount == 0 and
      .reasonCodes == [] and
      .reasonCodeCount == 0 and
      (
        $stage == "preflight" or
        (
          .counts.remainingCandidateCount == 0 and
          .counts.remainingJournalCount == 0
        )
      )
    ' "$cleanup_report" >/dev/null ||
    fail "final $cleanup_stage cleanup evidence is incomplete"
done
jq -e '.mode == "apply" and .state == "applied" and .counts.deletedCount == 2' \
  "$final_output/reports/apply-backoffice-pre-september-cleanup.json" \
  >/dev/null ||
  fail "final cleanup apply report did not prove the bounded deletion"
jq -e '.mode == "verify" and .state == "verified" and .counts.deletedCount == 0' \
  "$final_output/reports/verify-backoffice-pre-september-cleanup.json" \
  >/dev/null ||
  fail "final cleanup verify report did not prove the applied journal"
apply_cleanup_line="$(
  grep -n $'\tbackoffice-cleanup\tapply$' "$stub_state/sequence.tsv" |
    cut -d: -f1
)"
verify_cleanup_line="$(
  grep -n $'\tbackoffice-cleanup\tverify$' "$stub_state/sequence.tsv" |
    cut -d: -f1
)"
runtime_after_cleanup_line="$(
  awk -v apply_line="$apply_cleanup_line" -F '\t' '
    NR > apply_line && $1 == "runtime" { print NR; exit }
  ' "$stub_state/sequence.tsv"
)"
[[ "$apply_cleanup_line" =~ ^[1-9][0-9]*$ &&
   "$runtime_after_cleanup_line" =~ ^[1-9][0-9]*$ &&
   "$verify_cleanup_line" =~ ^[1-9][0-9]*$ &&
   "$apply_cleanup_line" -lt "$runtime_after_cleanup_line" &&
   "$runtime_after_cleanup_line" -lt "$verify_cleanup_line" ]] ||
  fail "runtime was not verified with seven quiesced writers after cleanup apply"
[[ "$(tail -1 "$stub_state/sequence.tsv")" == *$'\tbackoffice-cleanup\tverify' ]] ||
  fail "a database operation ran after final cleanup verification"
normal_resolution="$(
  EVIDENCE_DIR="$final_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4003 \
  EXPECTED_RUN_ATTEMPT=1 \
  RESUME_BASELINE_DIR="$normal_baseline" \
  VERIFY_RESUME_APPLIED_RUN=true \
  RESUME_REPOSITORY=vasilyevstan/betstan \
  PATH="$stub_bin:$PATH" \
  STUB_RESUME_RUN_ID=4003 \
  STUB_RESUME_RUN_SOURCE="$SOURCE_SHA" \
  STUB_RESUME_REPOSITORY=vasilyevstan/betstan \
    "$VERIFIER"
)"
grep -Fxq \
  'schema_version=live-betting-data-resume-resolution-v1' \
  <<<"$normal_resolution"
grep -Fxq 'prerequisite_data_run_id=4003' <<<"$normal_resolution"
grep -Fxq 'applied_data_run_id=4003' <<<"$normal_resolution"
grep -Fxq "applied_source_sha=$SOURCE_SHA" <<<"$normal_resolution"

ruby -ryaml -rjson - "$DEPLOY_WORKFLOW" >"$work_dir/deploy-auth-env.json" <<'RUBY'
workflow = YAML.load_file(ARGV.fetch(0))
job = workflow.fetch("jobs").fetch("deploy")
steps = job.fetch("steps")
verify = steps.find { |step| step["name"] == "Verify immutable image and infrastructure provenance" }
admit = steps.find { |step| step["name"] == "Validate exact SHA and trusted upstream runs" }
puts JSON.generate({
  "workflow" => workflow.fetch("env", {}),
  "job" => job.fetch("env", {}),
  "verify" => verify.fetch("env", {}),
  "admit" => admit.fetch("env", {})
})
RUBY
PATH="$stub_bin:$PATH" python3 - "$work_dir/deploy-auth-env.json" "$VERIFIER" \
  "$final_output" "$normal_baseline" "$SOURCE_SHA" "$work_dir/gh-boundary.log" <<'PY'
import json, os, subprocess, sys
mapping_path, verifier, evidence, baseline, source, log = sys.argv[1:]
maps = json.load(open(mapping_path))
assert maps["admit"]["GH_TOKEN"] == "${{ github.token }}"
assert maps["verify"] == {"GH_TOKEN": "${{ github.token }}"}
assert "GH_TOKEN" not in maps["workflow"] and "GH_TOKEN" not in maps["job"]
base = dict(os.environ)
base.pop("GH_TOKEN", None)
base.pop("GITHUB_TOKEN", None)
base.update(
    EVIDENCE_DIR=evidence, EXPECTED_SOURCE_SHA=source,
    EXPECTED_BUILD_RUN_ID="2001", EXPECTED_INFRASTRUCTURE_RUN_ID="3001",
    EXPECTED_PHASE="apply-slip-index", EXPECTED_RUN_ID="4003", EXPECTED_RUN_ATTEMPT="1",
    RESUME_BASELINE_DIR=baseline, VERIFY_RESUME_APPLIED_RUN="true",
    RESUME_REPOSITORY="vasilyevstan/betstan", STUB_RESUME_RUN_ID="4003",
    STUB_RESUME_RUN_SOURCE=source, STUB_RESUME_REPOSITORY="vasilyevstan/betstan",
    STUB_REQUIRE_GH_TOKEN="true", STUB_GH_BOUNDARY_LOG=log,
)
for step_map, credential, succeeds in (
    ({}, "fixture-native-token", False),
    (maps["verify"], "fixture-native-token", True),
    (maps["verify"], "wrong-token", False),
):
    env = dict(base)
    effective = dict(maps["workflow"], **maps["job"])
    effective.update(step_map)
    if "GH_TOKEN" in effective:
        env["GH_TOKEN"] = effective["GH_TOKEN"].replace("${{ github.token }}", credential)
    result = subprocess.run([verifier], env=env, capture_output=True, text=True)
    assert (result.returncode == 0) == succeeds, result.stderr
    assert "gh-boundary" in open(log).read(), "real verifier never reached gh"
    os.unlink(log)
print("PASS effective deployment YAML token: pre-fix absent, correct, wrong at real verifier gh boundary")
PY

same_sha_recovery_baseline="$work_dir/same-sha-recovery-baseline"
same_sha_recovery_baseline_sha="$(
  make_resume_baseline "$same_sha_recovery_baseline" 4020 0
)"
same_sha_recovery_output="$work_dir/same-sha-recovery"
run_phase \
  apply-slip-index \
  cleanup-applied \
  4020 \
  "$same_sha_recovery_output" \
  0 \
  none \
  "$same_sha_recovery_baseline_sha"
jq -e '
  .mode == "apply" and
  .state == "applied" and
  .counts.deletedCount == 0 and
  .counts.remainingCandidateCount == 0 and
  .counts.remainingJournalCount == 0
' "$same_sha_recovery_output/reports/apply-backoffice-pre-september-cleanup.json" \
  >/dev/null ||
  fail "same-SHA recovery did not accept the already-applied cleanup journal"
jq -e '
  .mode == "verify" and
  .state == "verified" and
  .counts.remainingCandidateCount == 0 and
  .counts.remainingJournalCount == 0
' "$same_sha_recovery_output/reports/verify-backoffice-pre-september-cleanup.json" \
  >/dev/null ||
  fail "same-SHA recovery did not reconverge the cleanup to verified"
grep -Fxq \
  'backoffice_pre_september_cleanup_complete=true' \
  "$same_sha_recovery_output/schema.env" ||
  fail "same-SHA recovery did not emit final cleanup completion evidence"

unknown_version_output="$work_dir/unknown-version"
cp -R "$final_output" "$unknown_version_output"
rm -f "$unknown_version_output/SHA256SUMS"
python3 - "$unknown_version_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    path.write_text(
        path.read_text(encoding="utf-8").replace(
            "schema_version=live-betting-v6",
            "schema_version=live-betting-v7",
        ),
        encoding="utf-8",
    )
journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v7"
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$unknown_version_output"
if EVIDENCE_DIR="$unknown_version_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4003 \
  EXPECTED_RUN_ATTEMPT=1 \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "unknown live betting evidence version was accepted"
fi

retained_v4_output="$work_dir/retained-v4"
cp -R "$final_output" "$retained_v4_output"
rm -f \
  "$retained_v4_output/SHA256SUMS" \
  "$retained_v4_output/reports/preflight-backoffice-pre-september-cleanup.json" \
  "$retained_v4_output/reports/apply-backoffice-pre-september-cleanup.json" \
  "$retained_v4_output/reports/verify-backoffice-pre-september-cleanup.json"
python3 - "$retained_v4_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    lines = [
        line.replace(
            "schema_version=live-betting-v6",
            "schema_version=live-betting-v4",
        )
        for line in path.read_text(encoding="utf-8").splitlines()
        if not line.startswith((
            "backoffice_pre_september_cleanup_complete=",
            "checkpoint_source_sha=",
            "disk_checkpoint_run_id=",
            "disk_checkpoint_sha256=",
            "disk_checkpoint_disposition=",
        ))
    ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")

journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v4"
journal.pop("backoffice_pre_september_cleanup_complete")
for key in (
    "checkpoint_source_sha",
    "disk_checkpoint_run_id",
    "disk_checkpoint_sha256",
    "disk_checkpoint_disposition",
):
    journal.pop(key)
journal["reports"] = [
    json.loads(path.read_text(encoding="utf-8"))
    for path in sorted((root / "reports").glob("*.json"))
]
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$retained_v4_output"
EVIDENCE_DIR="$retained_v4_output" \
EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
EXPECTED_PHASE=apply-slip-index \
EXPECTED_RUN_ID=4003 \
EXPECTED_RUN_ATTEMPT=1 \
  "$VERIFIER" >/dev/null ||
  fail "v5 verifier rejected valid literal historical v4 evidence"

legacy_output="$work_dir/legacy-v1"
cp -R "$retained_v4_output" "$legacy_output"
rm -f "$legacy_output/SHA256SUMS"
mv \
  "$legacy_output/reports/preflight-event-reschedule.json" \
  "$legacy_output/reports/preflight-obsolete-event.json"
# Historical live-betting-v1 cleanup evidence stays pinned to the original
# obsolete event identity; it must not inherit a reschedule identity.
jq '
  {
    kind:"obsolete-event-cleanup",
    stage,
    mode:"dry-run",
    targetEventId:"6a623af592af5a95b1d0bb79",
    state:"removed",
    ready:true,
    scanned,
    matched:0,
    changed:0,
    errorCount:0,
    tombstoneVerified:true,
    snapshotDocumentCount,
    snapshotSha256,
    blockerCount:0,
    blockers:[]
  }
' "$legacy_output/reports/preflight-obsolete-event.json" \
  >"$legacy_output/reports/preflight-obsolete-event.json.tmp"
mv \
  "$legacy_output/reports/preflight-obsolete-event.json.tmp" \
  "$legacy_output/reports/preflight-obsolete-event.json"
python3 - "$legacy_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    text = path.read_text(encoding="utf-8")
    text = text.replace("schema_version=live-betting-v4", "schema_version=live-betting-v1")
    text = text.replace(
        "event_reschedule_complete=true",
        "obsolete_event_cleanup_complete=true",
    )
    path.write_text(text, encoding="utf-8")

journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v1"
journal["obsolete_event_cleanup_complete"] = journal.pop(
    "event_reschedule_complete"
)
journal["reports"] = [
    json.loads(path.read_text(encoding="utf-8"))
    for path in sorted((root / "reports").glob("*.json"))
]
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$legacy_output"
EVIDENCE_DIR="$legacy_output" \
EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
EXPECTED_PHASE=apply-slip-index \
EXPECTED_RUN_ID=4003 \
EXPECTED_RUN_ATTEMPT=1 \
  "$VERIFIER" >/dev/null ||
  fail "v4 verifier rejected a valid historical v1 data artifact"

retained_v2_output="$work_dir/retained-v2"
cp -R "$retained_v4_output" "$retained_v2_output"
rm -f "$retained_v2_output/SHA256SUMS"
python3 - "$retained_v2_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    text = path.read_text(encoding="utf-8")
    text = text.replace(
        "schema_version=live-betting-v4",
        "schema_version=live-betting-v2",
    )
    path.write_text(text, encoding="utf-8")

for path in sorted((root / "reports").glob("*-event-reschedule.json")):
    report = json.loads(path.read_text(encoding="utf-8"))
    report["targetEventId"] = "42643b4c173d1c7b8eeed765"
    report["targetKickoff"] = "2026-09-11T08:05:00.000Z"
    path.write_text(
        json.dumps(report, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )

journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v2"
journal["reports"] = [
    json.loads(path.read_text(encoding="utf-8"))
    for path in sorted((root / "reports").glob("*.json"))
]
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$retained_v2_output"
EVIDENCE_DIR="$retained_v2_output" \
EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
EXPECTED_PHASE=apply-slip-index \
EXPECTED_RUN_ID=4003 \
EXPECTED_RUN_ATTEMPT=1 \
  "$VERIFIER" >/dev/null ||
  fail "v4 verifier rejected a valid retained v2 data artifact"

retained_v3_output="$work_dir/retained-v3"
cp -R "$retained_v4_output" "$retained_v3_output"
rm -f "$retained_v3_output/SHA256SUMS"
python3 - "$retained_v3_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    text = path.read_text(encoding="utf-8")
    text = text.replace(
        "schema_version=live-betting-v4",
        "schema_version=live-betting-v3",
    )
    path.write_text(text, encoding="utf-8")

for path in sorted((root / "reports").glob("*-event-reschedule.json")):
    report = json.loads(path.read_text(encoding="utf-8"))
    report["targetEventId"] = "eb4608ac531f5d9578113167"
    report["targetKickoff"] = "2026-09-12T08:05:00.000Z"
    path.write_text(
        json.dumps(report, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )

journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v3"
journal["reports"] = [
    json.loads(path.read_text(encoding="utf-8"))
    for path in sorted((root / "reports").glob("*.json"))
]
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$retained_v3_output"
EVIDENCE_DIR="$retained_v3_output" \
EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
EXPECTED_PHASE=apply-slip-index \
EXPECTED_RUN_ID=4003 \
EXPECTED_RUN_ATTEMPT=1 \
  "$VERIFIER" >/dev/null ||
  fail "v4 verifier rejected a valid retained v3 data artifact"

v1_as_v2_output="$work_dir/v1-as-v2"
cp -R "$legacy_output" "$v1_as_v2_output"
rm -f "$v1_as_v2_output/SHA256SUMS"
python3 - "$v1_as_v2_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    path.write_text(
        path.read_text(encoding="utf-8").replace(
            "schema_version=live-betting-v1",
            "schema_version=live-betting-v2",
        ),
        encoding="utf-8",
    )
journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v2"
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$v1_as_v2_output"
if EVIDENCE_DIR="$v1_as_v2_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4003 \
  EXPECTED_RUN_ATTEMPT=1 \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "v1 cleanup evidence was accepted after v2 schema substitution"
fi

v2_as_v3_output="$work_dir/v2-as-v3"
cp -R "$retained_v2_output" "$v2_as_v3_output"
rm -f "$v2_as_v3_output/SHA256SUMS"
python3 - "$v2_as_v3_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    path.write_text(
        path.read_text(encoding="utf-8").replace(
            "schema_version=live-betting-v2",
            "schema_version=live-betting-v3",
        ),
        encoding="utf-8",
    )
for path in sorted((root / "reports").glob("*-event-reschedule.json")):
    report = json.loads(path.read_text(encoding="utf-8"))
    report["targetEventId"] = "eb4608ac531f5d9578113167"
    report["targetKickoff"] = "2026-09-12T08:05:00.000Z"
    path.write_text(
        json.dumps(report, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v3"
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$v2_as_v3_output"
if EVIDENCE_DIR="$v2_as_v3_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4003 \
  EXPECTED_RUN_ATTEMPT=1 \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "v2 Sep11 evidence was accepted after v3 schema substitution"
fi

v3_as_v2_output="$work_dir/v3-as-v2"
cp -R "$retained_v3_output" "$v3_as_v2_output"
rm -f "$v3_as_v2_output/SHA256SUMS"
python3 - "$v3_as_v2_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    path.write_text(
        path.read_text(encoding="utf-8").replace(
            "schema_version=live-betting-v3",
            "schema_version=live-betting-v2",
        ),
        encoding="utf-8",
    )
for path in sorted((root / "reports").glob("*-event-reschedule.json")):
    report = json.loads(path.read_text(encoding="utf-8"))
    report["targetEventId"] = "42643b4c173d1c7b8eeed765"
    report["targetKickoff"] = "2026-09-11T08:05:00.000Z"
    path.write_text(
        json.dumps(report, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v2"
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$v3_as_v2_output"
if EVIDENCE_DIR="$v3_as_v2_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4003 \
  EXPECTED_RUN_ATTEMPT=1 \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "v3 Sep12 evidence was accepted after v2 schema substitution"
fi

v3_as_v4_output="$work_dir/v3-as-v4"
cp -R "$retained_v3_output" "$v3_as_v4_output"
rm -f "$v3_as_v4_output/SHA256SUMS"
python3 - "$v3_as_v4_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    path.write_text(
        path.read_text(encoding="utf-8").replace(
            "schema_version=live-betting-v3",
            "schema_version=live-betting-v4",
        ),
        encoding="utf-8",
    )
journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v4"
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$v3_as_v4_output"
v3_as_v4_error="$work_dir/v3-as-v4.err"
if EVIDENCE_DIR="$v3_as_v4_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4003 \
  EXPECTED_RUN_ATTEMPT=1 \
    "$VERIFIER" >/dev/null 2>"$v3_as_v4_error"; then
  fail "v3 Sep12 evidence was accepted after v4 schema substitution"
fi
grep -Fq 'targets an unexpected event' "$v3_as_v4_error" ||
  fail "v3-to-v4 substitution did not fail on the generation identity"

v4_as_v3_output="$work_dir/v4-as-v3"
cp -R "$retained_v4_output" "$v4_as_v3_output"
rm -f "$v4_as_v3_output/SHA256SUMS"
python3 - "$v4_as_v3_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    path.write_text(
        path.read_text(encoding="utf-8").replace(
            "schema_version=live-betting-v4",
            "schema_version=live-betting-v3",
        ),
        encoding="utf-8",
    )
journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v3"
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$v4_as_v3_output"
v4_as_v3_error="$work_dir/v4-as-v3.err"
if EVIDENCE_DIR="$v4_as_v3_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4003 \
  EXPECTED_RUN_ATTEMPT=1 \
    "$VERIFIER" >/dev/null 2>"$v4_as_v3_error"; then
  fail "v4 Sep13 evidence was accepted after v3 schema substitution"
fi
grep -Fq 'targets an unexpected event' "$v4_as_v3_error" ||
  fail "v4-to-v3 substitution did not fail on the generation identity"

v4_as_v5_output="$work_dir/v4-as-v5"
cp -R "$retained_v4_output" "$v4_as_v5_output"
rm -f "$v4_as_v5_output/SHA256SUMS"
python3 - "$v4_as_v5_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    path.write_text(
        path.read_text(encoding="utf-8").replace(
            "schema_version=live-betting-v4",
            "schema_version=live-betting-v5",
        ),
        encoding="utf-8",
    )
journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v5"
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$v4_as_v5_output"
if EVIDENCE_DIR="$v4_as_v5_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4003 \
  EXPECTED_RUN_ATTEMPT=1 \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "v4 evidence was accepted after v5 schema substitution"
fi

v5_as_v4_output="$work_dir/v5-as-v4"
cp -R "$final_output" "$v5_as_v4_output"
rm -f "$v5_as_v4_output/SHA256SUMS"
python3 - "$v5_as_v4_output" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
for name in ("provenance.env", "schema.env"):
    path = root / name
    path.write_text(
        path.read_text(encoding="utf-8").replace(
            "schema_version=live-betting-v6",
            "schema_version=live-betting-v4",
        ),
        encoding="utf-8",
    )
journal_path = root / "journal.json"
journal = json.loads(journal_path.read_text(encoding="utf-8"))
journal["schema_version"] = "live-betting-v4"
journal_path.write_text(
    json.dumps(journal, separators=(",", ":")) + "\n",
    encoding="utf-8",
)
PY
write_manifest "$v5_as_v4_output"
if EVIDENCE_DIR="$v5_as_v4_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4003 \
  EXPECTED_RUN_ATTEMPT=1 \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "v5 cleanup evidence was accepted after v4 schema substitution"
fi

original_applied_source=2222222222222222222222222222222222222222
chained_baseline="$work_dir/chained-baseline"
chained_baseline_sha="$(make_resume_baseline "$chained_baseline" 3999 0)"
evidence_upload_path=artifacts/oci-live-data-rollout/evidence
chained_output="$work_dir/chained/$evidence_upload_path"
chained_images_sha="$(shasum -a 256 "$images_file" | awk '{print $1}')"
mkdir -p "$chained_output"
cat >"$chained_output/resume-authority.env" <<EOF
schema_version=live-betting-data-resume-v2
applied_data_run_id=3999
applied_source_sha=$original_applied_source
failed_deploy_run_id=4999
resume_maintenance_mode=released-runtime
failed_deploy_job_conclusion=success
public_validate_job_conclusion=failure
lock_release_step_conclusion=success
fence_release_step_conclusion=success
rehold_step_conclusion=skipped
failed_activation_run_id=0
current_source_sha=$SOURCE_SHA
baseline_sha256=$chained_baseline_sha
runtime_images_sha256=$chained_images_sha
checkpoint_source_sha=$original_applied_source
disk_checkpoint_run_id=$DISK_CHECKPOINT_RUN_ID
disk_checkpoint_sha256=$DISK_CHECKPOINT_SHA256
disk_checkpoint_disposition=$DISK_CHECKPOINT_DISPOSITION
application_change_scope=github-infra-docs-only
status=PASS
EOF
run_phase apply-slip-index final 4008 "$chained_output" 0 none \
  "$chained_baseline_sha" "$original_applied_source"
PYTHONDONTWRITEBYTECODE=1 python3 -B - \
  "$ROOT_DIR/infra/oci/scripts/upstream_run_binding_stan.py" \
  "$chained_output" "$images_file" "$final_output" <<'PY'
import contextlib
import hashlib
import importlib.util
import io
from pathlib import Path
import sys
import zipfile

spec = importlib.util.spec_from_file_location("upstream_binding", sys.argv[1])
consumer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(consumer)
root, images, normal = map(Path, sys.argv[2:])
assert not images.is_relative_to(root)
assert not (normal / "resume-images.tsv").exists()
bundle_bytes = io.BytesIO()
with zipfile.ZipFile(bundle_bytes, "w") as bundle:
    for path in sorted(root.rglob("*")):
        if path.is_file():
            bundle.writestr(path.relative_to(root).as_posix(), path.read_bytes())
files = consumer.zip_files(bundle_bytes.getvalue(), "producer upload")
consumer.validate_checksum_manifest(files, "producer upload")
predecessor = consumer.parse_env(files["provenance.env"], "producer provenance")
authority = consumer.parse_resume_authority(files, predecessor, "producer upload")
assert [name for name in files if name.split("/")[-1] == "resume-images.tsv"] == ["resume-images.tsv"]
assert files["resume-images.tsv"] == images.read_bytes()
digest = hashlib.sha256(files["resume-images.tsv"]).hexdigest()
assert authority["runtime_images_sha256"] == digest
assert files["SHA256SUMS"].decode().splitlines().count(f"{digest}  resume-images.tsv") == 1
for mutation in ("missing-images", "tampered-images", "missing-manifest", "tampered-manifest",
                 "checksum-omission", "authority-hash"):
    changed = dict(files)
    if mutation == "missing-images":
        changed.pop("resume-images.tsv")
    elif mutation == "tampered-images":
        changed["resume-images.tsv"] += b"\n"
    elif mutation == "missing-manifest":
        changed.pop("SHA256SUMS")
    elif mutation == "tampered-manifest":
        changed["SHA256SUMS"] = b"0" * 64 + changed["SHA256SUMS"][64:]
    elif mutation == "checksum-omission":
        changed["SHA256SUMS"] = b"".join(
            line for line in changed["SHA256SUMS"].splitlines(keepends=True)
            if not line.endswith(b"  resume-images.tsv\n")
        )
    else:
        changed["resume-authority.env"] = changed["resume-authority.env"].replace(
            f"runtime_images_sha256={digest}".encode(), b"runtime_images_sha256=" + b"0" * 64,
        )
    with contextlib.redirect_stderr(io.StringIO()):
        try:
            consumer.validate_checksum_manifest(changed, "producer upload")
            consumer.parse_resume_authority(changed, predecessor, "producer upload")
        except SystemExit as error:
            assert error.code == 1
        else:
            raise AssertionError(f"invalid producer artifact accepted: {mutation}")
    if mutation in {"tampered-images", "authority-hash"}:
        with contextlib.redirect_stderr(io.StringIO()):
            try:
                consumer.parse_resume_authority(changed, predecessor, "producer upload")
            except SystemExit as error:
                assert error.code == 1
            else:
                raise AssertionError("resume authority accepted substituted image bytes")
print("resume_producer_uploaded_artifact_contract=PASS")
PY
valid_images_file="$images_file"
for mutation in missing-images tampered-images authority-hash conflicting-destination; do
  invalid_output="$work_dir/resume-packaging-$mutation/evidence"
  mkdir -p "$invalid_output"
  cp "$chained_output/resume-authority.env" "$invalid_output/resume-authority.env"
  expected_error="resume evidence image provenance does not match runtime_images_sha256"
  case "$mutation" in
    missing-images)
      images_file="$work_dir/resume-packaging-$mutation/absent.tsv"
      expected_error="IMAGE_PROVENANCE_FILE not found"
      ;;
    tampered-images)
      images_file="$work_dir/resume-packaging-$mutation/images.tsv"
      cp "$valid_images_file" "$images_file"
      printf '\n' >>"$images_file"
      ;;
    authority-hash)
      sed -i.bak \
        "s/^runtime_images_sha256=$chained_images_sha$/runtime_images_sha256=$(printf '%064d' 0)/" \
        "$invalid_output/resume-authority.env"
      rm "$invalid_output/resume-authority.env.bak"
      ;;
    conflicting-destination)
      printf 'conflicting bytes\n' >"$invalid_output/resume-images.tsv"
      expected_error="resume evidence has a conflicting resume-images.tsv destination"
      ;;
  esac
  authority_before="$(shasum -a 256 "$invalid_output/resume-authority.env" | awk '{print $1}')"
  error_file="$work_dir/resume-packaging-$mutation.log"
  if run_phase apply-slip-index final 4008 "$invalid_output" 0 none \
    "$chained_baseline_sha" "$original_applied_source" 2>"$error_file"; then
    fail "producer accepted invalid resume packaging: $mutation"
  fi
  grep -Fq "$expected_error" "$error_file" ||
    fail "producer rejected $mutation for an unrelated reason"
  [[ ! -e "$invalid_output/SHA256SUMS" ]] ||
    fail "producer sealed invalid resume packaging: $mutation"
  [[ "$(shasum -a 256 "$invalid_output/resume-authority.env" | awk '{print $1}')" == "$authority_before" ]] ||
    fail "producer rewrote resume authority to fit image bytes"
  if [[ "$mutation" == conflicting-destination ]]; then
    [[ "$(cat "$invalid_output/resume-images.tsv")" == "conflicting bytes" ]] ||
      fail "producer overwrote conflicting resume images"
  fi
  images_file="$valid_images_file"
done
echo "resume_producer_packaging_rejections=PASS cases=4"
# Complete native post-runtime lineage is exercised by the upstream provider fixture.
chained_resolution="$(
  EVIDENCE_DIR="$chained_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4008 \
  EXPECTED_RUN_ATTEMPT=1 \
  RESUME_BASELINE_DIR="$chained_baseline" \
  VERIFY_RESUME_APPLIED_RUN=false \
  RESUME_REPOSITORY=vasilyevstan/betstan \
  PATH="$stub_bin:$PATH" \
    "$VERIFIER"
)"
grep -Fxq 'prerequisite_data_run_id=4008' <<<"$chained_resolution"
grep -Fxq 'applied_data_run_id=3999' <<<"$chained_resolution"
grep -Fxq \
  "applied_source_sha=$original_applied_source" \
  <<<"$chained_resolution"

switched_source=3333333333333333333333333333333333333333
source_tampered_output="$work_dir/chained-source-tampered"
cp -R "$chained_output" "$source_tampered_output"
sed -i.bak \
  "s/^applied_source_sha=$original_applied_source$/applied_source_sha=$switched_source/" \
  "$source_tampered_output/resume-authority.env"
rm "$source_tampered_output/resume-authority.env.bak"
write_manifest "$source_tampered_output"
if EVIDENCE_DIR="$source_tampered_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4008 \
  EXPECTED_RUN_ATTEMPT=1 \
  RESUME_BASELINE_DIR="$chained_baseline" \
  VERIFY_RESUME_APPLIED_RUN=true \
  RESUME_REPOSITORY=vasilyevstan/betstan \
  PATH="$stub_bin:$PATH" \
  STUB_RESUME_RUN_ID=3999 \
  STUB_RESUME_RUN_SOURCE="$original_applied_source" \
  STUB_RESUME_REPOSITORY=vasilyevstan/betstan \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "chained resume evidence switched the original applied source authority"
fi

tampered_chained_output="$work_dir/chained-tampered"
cp -R "$chained_output" "$tampered_chained_output"
sed -i.bak \
  's/^applied_data_run_id=3999$/applied_data_run_id=3998/' \
  "$tampered_chained_output/resume-authority.env"
rm "$tampered_chained_output/resume-authority.env.bak"
write_manifest "$tampered_chained_output"
if EVIDENCE_DIR="$tampered_chained_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4008 \
  EXPECTED_RUN_ATTEMPT=1 \
  RESUME_BASELINE_DIR="$chained_baseline" \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "chained resume evidence switched the original applied data authority"
fi

cp "$final_output/schema.env" "$work_dir/schema.env"
printf 'index_ready=false\n' >>"$final_output/schema.env"
if EVIDENCE_DIR="$final_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4003 \
  EXPECTED_RUN_ATTEMPT=1 \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "tampered schema evidence was accepted"
fi
mv "$work_dir/schema.env" "$final_output/schema.env"

if EVIDENCE_DIR="$final_output" \
  EXPECTED_SOURCE_SHA="$SOURCE_SHA" \
  EXPECTED_BUILD_RUN_ID="$BUILD_RUN_ID" \
  EXPECTED_INFRASTRUCTURE_RUN_ID="$INFRASTRUCTURE_RUN_ID" \
  EXPECTED_PHASE=apply-slip-index \
  EXPECTED_RUN_ID=4003 \
  EXPECTED_RUN_ATTEMPT=1 \
  EXPECTED_BASELINE_RECOVERY_RUN_ID=799 \
    "$VERIFIER" >/dev/null 2>&1; then
  fail "data evidence accepted a switched recovery authority"
fi

duplicates_output="$work_dir/duplicates"
if run_phase dry-run duplicates 4004 "$duplicates_output" >/dev/null 2>&1; then
  fail "duplicate draft slips were accepted"
fi
if [[ -d "$duplicates_output" ]] &&
  grep -R -E 'secret-user|secret-slip' "$duplicates_output" >/dev/null; then
  fail "failed duplicate scan persisted raw identifiers"
fi

for manifest in "$stub_state"/jobs/*.yaml; do
  grep -Eq 'image: .+@sha256:[0-9a-f]{64}$' "$manifest" ||
    fail "job did not use an immutable image digest"
  grep -Fq 'automountServiceAccountToken: false' "$manifest" ||
    fail "job mounted a Kubernetes API token"
  grep -Fq 'kubernetes.io/arch: arm64' "$manifest" ||
    fail "job was not bound to the approved image architecture"
  grep -Fq 'runAsNonRoot: true' "$manifest" ||
    fail "job did not require a non-root identity"
  grep -Fq 'runAsUser: 1000' "$manifest" ||
    fail "job did not use the backend runtime UID"
  grep -Fq 'runAsGroup: 1000' "$manifest" ||
    fail "job did not use the backend runtime GID"
  grep -Fq 'readOnlyRootFilesystem: true' "$manifest" ||
    fail "job filesystem was writable"
  if grep -Fq 'src/scripts/' "$manifest"; then
    fail "job invoked TypeScript source instead of the compiled CLI"
  fi
done

image_pull_output="$work_dir/image-pull.out"
if run_phase dry-run image-pull 4005 "$work_dir/image-pull" \
    >"$image_pull_output" 2>&1; then
  fail "image pull failure was accepted"
fi
grep -Fq \
  'pod_count=1 pod_phase=Pending container_state=waiting reason=ImagePullBackOff' \
  "$image_pull_output" ||
  fail "image pull failure did not report sanitized pod state"
if grep -Fq 'secret registry detail' "$image_pull_output"; then
  fail "image pull diagnostics leaked the provider message"
fi

secret_error_output="$work_dir/secret-api-error.out"
if run_phase dry-run secret-api-error 4006 "$work_dir/secret-api-error" \
    >"$secret_error_output" 2>&1; then
  fail "Kubernetes secret API failure was treated as secret absence"
fi
grep -Fq 'could not determine whether the legacy OCIR pull secret exists' \
  "$secret_error_output" ||
  fail "Kubernetes secret API failure did not preserve the fail-closed reason"
[[ ! -d "$stub_state/jobs" || -z "$(find "$stub_state/jobs" -type f -print -quit)" ]] ||
  fail "secret API failure reached live data job creation"


for literal in \
  'validate_blocked_reschedule_report' \
  'write_reschedule_blocker_evidence' \
  'live-betting-reschedule-blocker-v1' \
  'structured-blocked' \
  'sanitized failure evidence recorded'; do
  grep -Fq "$literal" "$RUNNER" ||
    fail "data runner is missing structured reschedule failure contract: $literal"
done

for literal in \
  'dist/scripts/cleanupPreSeptemberEvents.js' \
  'DELETE_BACKOFFICE_EVENTS_BEFORE:2026-09-01T00:00:00Z' \
  'project_backoffice_cleanup_report' \
  'validate_blocked_cleanup_report' \
  'write_backoffice_cleanup_blocker_evidence' \
  'live-betting-backoffice-cleanup-blocker-v1' \
  'backoffice-events-before:2026-09-01T00:00:00Z' \
  'backoffice-pre-september-events-cleanup-v1' \
  'backoffice_pre_september_cleanup_complete' \
  'schema_version=live-betting-v6'; do
  grep -Fq "$literal" "$RUNNER" ||
    fail "data runner is missing Backoffice cleanup safety contract: $literal"
done
for literal in \
  'elif schema_version == "live-betting-v4":' \
  'elif schema_version in {"live-betting-v5", "live-betting-v6"}:' \
  'backoffice_pre_september_cleanup_complete' \
  'reports/preflight-backoffice-pre-september-cleanup.json' \
  'reports/apply-backoffice-pre-september-cleanup.json' \
  'reports/verify-backoffice-pre-september-cleanup.json'; do
  grep -Fq "$literal" "$VERIFIER" ||
    fail "data verifier is missing generation-safe cleanup contract: $literal"
done

for literal in \
  'data_run_id:' \
  'baseline_recovery_run_id:' \
  'baseline_recovery_source_sha:' \
  'oci-ghcr-cache-recovery.yml' \
  'ghcr-cache-recovery-${BASELINE_RECOVERY_SOURCE_SHA}-${BASELINE_RECOVERY_RUN_ID}-1' \
  'oci-live-data-rollout.yml' \
  'EXPECTED_PHASE=apply-slip-index' \
  'EXPECTED_BASELINE_RECOVERY_RUN_ID="$BASELINE_RECOVERY_RUN_ID"' \
  'EXPECTED_BASELINE_RECOVERY_SOURCE_SHA="$BASELINE_RECOVERY_SOURCE_SHA"' \
  'artifacts/data/schema.env' \
  'shared-mongo-operation-lock-stan.sh verify' \
  'live-data-maintenance-stan.sh verify-held' \
  'live-data-maintenance-stan.sh release' \
  'live-data-maintenance-stan.sh hold' \
  "steps.handoff.outcome == 'success'"; do
  grep -Fq "$literal" "$DEPLOY_WORKFLOW" ||
    fail "deploy workflow is missing data prerequisite: $literal"
done
[[ -x "$MAINTENANCE" ]] ||
  fail "maintenance operator is not executable"


python3 - "$DEPLOY_WORKFLOW" <<'PY'
import sys
from pathlib import Path

deploy = Path(sys.argv[1]).read_text(encoding="utf-8")

def require_order(text: str, markers: list[str], label: str) -> None:
    positions = []
    for marker in markers:
        position = text.find(marker)
        if position < 0:
            raise SystemExit(f"{label} is missing ordered marker: {marker}")
        positions.append(position)
    if positions != sorted(positions):
        raise SystemExit(f"{label} safety operations are out of order")

require_order(
    deploy,
    [
        "Download exact live data readiness evidence",
        "Download exact release disk checkpoint",
        "Download exact pre-mutation rollback baseline",
        "Verify immutable image and infrastructure provenance",
        "Verify transferred database lock and maintenance fence",
        "Validate executable pre-deploy rollback baseline",
        "Revalidate held release disk checkpoint before lock renewal",
        "Write checksum-bound deployment recovery intent",
        "Renew exact transferred database lock",
        "Deploy immutable images sequentially",
        "Bind schema evidence to deployment provenance",
        "Run protected OCI cluster validation loop",
        "Revalidate held release disk checkpoint after protected health",
        "Release transferred lock after protected validation",
        "Release live data maintenance fence",
        "Re-enter maintenance after an incomplete deployment",
        "Finalize deployment recovery authority",
        "Upload deployment recovery authority",
    ],
    "deploy workflow",
)

for literal in (
    "EXPECTED_OPERATION_LOCK_HOLDER: live-data-${{ env.DATA_RUN_ID }}-1",
    "EXPECTED_OPERATION_LOCK_ID: live-data-apply-slip-index",
    "EXPECTED_OPERATION_LOCK_SOURCE_SHA: ${{ env.SOURCE_SHA }}",
    'OCI_EXPECT_HTTP_MUTATION_FENCE: "1"',
    "shared-mongo-operation-lock-stan.sh verify-released",
):
    if literal not in deploy:
        raise SystemExit(f"deploy workflow is missing fenced validation contract: {literal}")

for literal in (
    "live-betting-data-resume-v3)\n"
    "              expected_handoff_lease_seconds=1800\n"
    "              expected_handoff_execution_seconds=1200",
    "native-final-data-1800)\n"
    "              expected_handoff_lease_seconds=1800\n"
    "              expected_handoff_execution_seconds=1200",
    "live-betting-data-resume-v4)\n"
    "              expected_handoff_lease_seconds=3600\n"
    "              expected_handoff_execution_seconds=3000",
    "live-betting-data-resume-v5)\n"
    "              expected_handoff_lease_seconds=7200\n"
    "              expected_handoff_execution_seconds=6600",
    '"live-betting-data-resume-v4": {\n'
    '                  "lease_seconds": 3600,\n'
    '                  "execution_seconds": 3000,',
    '"live-betting-data-resume-v5": {\n'
    '                  "lease_seconds": 7200,\n'
    '                  "execution_seconds": 6600,',
    "actual receiver renewal exhausted its authenticated v4 phase or reserve",
):
    if deploy.count(literal) != 1:
        raise SystemExit(
            f"deploy workflow does not retain one exact receiver tuple/check: {literal}"
        )

for obsolete in (
    ".lease_seconds | select(. == 1800 or . == 3600)",
    ".execution_seconds | select(. == 1200 or . == 3000)",
):
    if obsolete in deploy:
        raise SystemExit("deploy workflow retains a cross-profile numeric selector")

deploy_lines = deploy.splitlines()

acquire_indexes = [
    index
    for index, line in enumerate(deploy_lines)
    if "shared-mongo-operation-lock-stan.sh acquire" in line
]

if len(acquire_indexes) != 1:
    raise SystemExit("deploy workflow may acquire only during post-failure rehold")

if acquire_indexes[0] < next(
    index
    for index, line in enumerate(deploy_lines)
    if "Re-enter maintenance after an incomplete deployment" in line
):
    raise SystemExit("deploy workflow retains an initial lock acquire fallback")

for index in acquire_indexes:
    invocation = "\n".join(deploy_lines[max(0, index - 6) : index + 1])
    if (
        'LOCK_LEASE_SECONDS="$SHARED_MONGO_DEPLOY_LOCK_LEASE_SECONDS"'
        not in invocation
    ):
        raise SystemExit("deploy lock acquisition is missing the bounded deploy lease")

if sum(
    "shared-mongo-operation-lock-stan.sh renew" in line
    for line in deploy_lines
) != 2:
    raise SystemExit("deploy workflow must renew each verified lock path exactly once")
PY

echo "live_betting_data_rollout_tests=PASS"
