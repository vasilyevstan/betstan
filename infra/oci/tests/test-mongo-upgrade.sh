#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
node --test "$ROOT_DIR/infra/oci/tests/test-mongo-replica-set.js"
UPGRADE="$ROOT_DIR/infra/oci/scripts/upgrade-mongo.sh"
WORK_DIR="$ROOT_DIR/infra/oci/tests/.mongo-upgrade-work"
STATE="$WORK_DIR/state.json"
LOG="$WORK_DIR/kubectl.log"
UPGRADE_STATE="$WORK_DIR/upgrade.env"
SOURCE_IMAGE="docker.io/library/mongo@sha256:3d715950d83061ff2fbc910d12d3703212538cacf6b3003e3736fa5c7f51a2e1"
TRANSITION_IMAGE="docker.io/library/mongo@sha256:de267922bc1153d923f5c9dc429f21c11faf18299080c1ce04d6d6007097fb06"
TARGET_IMAGE="docker.io/library/mongo@sha256:e0ce8c35124d4a9f9785532d1f268f39e9728ffa1cb38f46fa482436424c4bd3"

fail() {
  echo "Mongo upgrade contract failure: $*" >&2
  exit 1
}

rm -rf "$WORK_DIR"
mkdir -p "$WORK_DIR/bin"
trap 'rm -rf "$WORK_DIR"' EXIT

cat > "$WORK_DIR/bin/kubectl" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail

state="${KUBECTL_STATE:?}"
log="${KUBECTL_LOG:?}"
printf '%q ' "$@" >> "$log"
printf '\n' >> "$log"

update_state() {
  local filter="$1"
  local tmp="${state}.$$"
  jq "$filter" "$state" > "$tmp"
  mv "$tmp" "$state"
}

namespace=""
for ((index=1; index <= $#; index++)); do
  if [[ "${!index}" == "-n" ]]; then
    next=$((index + 1))
    namespace="${!next}"
  fi
done

case "${1:-}" in
  get)
    case "${2:-}" in
      statefulset)
        if [[ "$(jq -r .exists "$state")" != "true" ]]; then
          [[ "$*" == *--ignore-not-found* ]] && exit 0
          exit 1
        fi
        if [[ "$*" == *'-o name'* ]]; then
          printf 'statefulset.apps/gaming-auth-mongo-depl\n'
        elif [[ "$*" == *jsonpath* ]]; then
          jq -r .image "$state"
        else
          printf '{}\n'
        fi
        ;;
      pods)
        if [[ "$*" == *'-o json' ]]; then
          if [[ "$namespace" == "ingress-nginx" ]]; then
            replicas="$(jq -r .ingress "$state")"
          else
            replicas="$(jq -r .apps "$state")"
          fi
          jq -cn --argjson count "$replicas" \
            '{items:[range(0;$count) | {}]}'
        else
          printf 'gaming-auth-mongo-depl-0'
        fi
        ;;
      pod)
        digest="$(
          jq -r '.image_id_digest // (.image | split("@")[1])' "$state"
        )"
        printf 'docker.io/library/mongo@%s' "$digest"
        ;;
      pvc)
        if [[ "$*" == *'-o name'* ]]; then
          printf 'persistentvolumeclaim/gaming-auth-mongo-data\n'
        elif [[ "$*" == *jsonpath* ]]; then
          printf 'Bound'
        else
          printf '{}\n'
        fi
        ;;
      deployment)
        name="${3:-}"
        if [[ "$name" == "ingress-nginx-controller" ]]; then
          replicas="$(jq -r .ingress "$state")"
        else
          [[ "$(jq -r .apps_exist "$state")" == "true" ]] || exit 1
          replicas="$(jq -r .apps "$state")"
        fi
        if [[ "$*" == *'-o name'* ]]; then
          printf 'deployment.apps/%s\n' "$name"
        elif [[ "$*" == *'-o json'* ]]; then
          jq -cn --argjson replicas "$replicas" \
            '{spec:{replicas:$replicas},status:{readyReplicas:$replicas}}'
        else
          printf '{}\n'
        fi
        ;;
      *)
        exit 1
        ;;
    esac
    ;;
  rollout)
    [[ "${KUBECTL_FAIL_ROLLOUT:-0}" != "1" ]]
    if [[ "$*" == *deployment/ingress-nginx-controller* ]]; then
      [[ "$(jq -r .fail_ingress_rollout "$state")" != "true" ]] || exit 1
      [[ "$(jq -r .ingress "$state")" == "1" ]]
      update_state '.ingress_ready=true'
    fi
    ;;
  apply)
    cat >/dev/null
    ;;
  delete|wait)
    ;;
  scale)
    replicas=""
    for argument in "$@"; do
      case "$argument" in
        --replicas=*) replicas="${argument#*=}" ;;
      esac
    done
    [[ "$replicas" =~ ^[01]$ ]] || exit 1
    if [[ "$namespace" == "ingress-nginx" ]]; then
      update_state ".ingress=$replicas"
      [[ "$replicas" != "0" ]] || update_state '.ingress_ready=false'
    else
      update_state ".apps=$replicas"
    fi
    ;;
  set)
    assignment="${4:-}"
    image="${assignment#*=}"
    case "$image" in
      *de267922bc1153d923f5c9dc429f21c11faf18299080c1ce04d6d6007097fb06)
        update_state \
          ".image=\"$image\" | .version=\"8.0.29\" | .major=\"8.0\""
        ;;
      *e0ce8c35124d4a9f9785532d1f268f39e9728ffa1cb38f46fa482436424c4bd3)
        update_state \
          ".image=\"$image\" | .version=\"8.2.12\" | .major=\"8.2\""
        ;;
      *)
        exit 1
        ;;
    esac
    ;;
  exec)
    if [[ "$*" == *BETSTAN_MONGO_REPLICA_ACTION=* ]]; then
      replica_state="$(jq -r '.replica_state // "ready"' "$state")"
      [[ "$replica_state" != "invalid" ]] || exit 1
      if [[ "$*" == *BETSTAN_MONGO_REPLICA_ACTION=initialize* ]]; then
        [[ "$replica_state" != "standalone" ]] || exit 1
        if [[ "$replica_state" == "uninitialized" ]]; then
          update_state '.replica_state="ready"'
          if [[ "$(jq -r '.fcv_error // 0' "$state")" == "258" ]]; then
            update_state '.fcv="8.2" | .fcv_error=0'
          fi
          replica_state=ready
        fi
      fi
      jq -cn --arg state "$replica_state" \
        '{schema:"betstan.mongo-topology.v1",state:$state,replicaSet:"betstan"}'
    elif [[ "$*" == *betstan-mongo-storage-inspector* ]]; then
      [[ "$(jq -r .storage_empty "$state")" == "true" ]]
    elif [[ "$*" == *setFeatureCompatibilityVersion* ]]; then
      if [[ "$*" == *"'8.0'"* ]]; then
        update_state '.fcv="8.0"'
      elif [[ "$*" == *"'8.2'"* ]]; then
        update_state '.fcv="8.2"'
      else
        exit 1
      fi
      printf '{"ok":1}\n'
    elif [[ "$*" == *'ping:1'* ]]; then
      printf '1\n'
    elif [[ "$*" == *listDatabases* ]]; then
      printf 'true\n'
    else
      fcv_error="$(jq -r '.fcv_error // 0' "$state")"
      if [[ "$fcv_error" == "258" && "$*" == *BETSTAN_MONGO_ALLOW_UNINITIALIZED_FCV=true* ]]; then
        jq -c '{version,majorMinor:.major,fcv:"uninitialized"}' "$state"
      else
        [[ "$fcv_error" == "0" ]] || exit 1
        jq -c '{version,majorMinor:.major,fcv}' "$state"
      fi
    fi
    ;;
  *)
    exit 1
    ;;
esac
STUB
chmod +x "$WORK_DIR/bin/kubectl"

write_state() {
  local image="$1"
  local version="$2"
  local major="$3"
  local fcv="$4"
  local ingress="${5:-1}"
  local apps="${6:-1}"
  jq -cn \
    --arg image "$image" \
    --arg version "$version" \
    --arg major "$major" \
    --arg fcv "$fcv" \
    --argjson ingress "$ingress" \
    --argjson apps "$apps" \
    '{
      exists:true,
      apps_exist:true,
      image:$image,
      version:$version,
      major:$major,
      fcv:$fcv,
      ingress:$ingress,
      apps:$apps
      ,storage_empty:true
    }' > "$STATE"
  : > "$LOG"
  rm -f "$UPGRADE_STATE"
}

run_upgrade() {
  env \
    PATH="$WORK_DIR/bin:$PATH" \
    KUBECTL_STATE="$STATE" \
    KUBECTL_LOG="$LOG" \
    OCI_K8S_NAMESPACE=betstan-oci \
    MONGO_TARGET_IMAGE="$TARGET_IMAGE" \
    MONGO_UPGRADE_STATE_FILE="$UPGRADE_STATE" \
    MONGO_UPGRADE_WAIT_ATTEMPTS=2 \
    MONGO_UPGRADE_SLEEP_SECONDS=0 \
    "$UPGRADE" "$1"
}

write_state "$SOURCE_IMAGE" 7.0.21 7.0 7.0
run_upgrade prepare >/dev/null
jq -e \
  --arg image "$TRANSITION_IMAGE" '
    .image == $image and .version == "8.0.29" and
    .major == "8.0" and .fcv == "8.0" and
    .ingress == 0 and .apps == 0
  ' "$STATE" >/dev/null ||
  fail "7.0 prepare did not stage 8.0/FCV 8.0 with writers frozen"
grep -Fq 'maintenance=true' "$UPGRADE_STATE" ||
  fail "7.0 prepare did not persist maintenance state"
python3 - "$LOG" <<'PY'
import sys

lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
image = next(i for i, line in enumerate(lines) if "set image" in line)
fcv = next(i for i, line in enumerate(lines) if "setFeatureCompatibilityVersion" in line)
if image >= fcv:
    raise SystemExit("Mongo 8.0 FCV changed before the 8.0 binary rollout")
PY

jq \
  --arg image "$TARGET_IMAGE" '
    .image=$image | .version="8.2.12" | .major="8.2"
  ' "$STATE" > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
run_upgrade finalize >/dev/null
jq -e '.version == "8.2.12" and .major == "8.2" and .fcv == "8.2"' \
  "$STATE" >/dev/null ||
  fail "8.2 finalize did not set exact target runtime and FCV"
run_upgrade resume >/dev/null
[[ "$(jq -r .ingress "$STATE")" == "1" ]] ||
  fail "maintenance ingress was not resumed"

write_state "$TRANSITION_IMAGE" 8.0.29 8.0 7.0 0 0
run_upgrade prepare >/dev/null
jq -e '.fcv == "8.0" and .ingress == 0 and .apps == 0' "$STATE" >/dev/null ||
  fail "interrupted 8.0 transition did not resume safely"

write_state "$TARGET_IMAGE" 8.2.12 8.2 8.0 0 0
run_upgrade prepare >/dev/null
run_upgrade finalize >/dev/null
[[ "$(jq -r .fcv "$STATE")" == "8.2" ]] ||
  fail "interrupted 8.2 FCV transition did not resume safely"

write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2
run_upgrade prepare >/dev/null
grep -Fq 'maintenance=false' "$UPGRADE_STATE" ||
  fail "aligned Mongo unexpectedly entered maintenance"
if grep -Eq '^scale |^set image ' "$LOG"; then
  fail "aligned Mongo was mutated during prepare"
fi
jq '.image_id_digest="sha256:21ca0269db1ebbd1c59f5cbc04928d7e3f6ab6186d7ceafc8fa489c0486525b4"' \
  "$STATE" > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
run_upgrade finalize >/dev/null
run_upgrade resume >/dev/null

write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2
jq '.replica_state="standalone"' "$STATE" > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
run_upgrade prepare >/dev/null
grep -Fq 'maintenance=true' "$UPGRADE_STATE" ||
  fail "standalone Mongo did not enter maintenance for replica-set conversion"
jq -e '.ingress == 0 and .apps == 0' "$STATE" >/dev/null ||
  fail "standalone conversion did not freeze writers"
if run_upgrade finalize >"$WORK_DIR/standalone-finalize.out" 2>&1; then
  fail "finalize accepted a Mongo process without replica-set arguments"
fi
jq '.replica_state="uninitialized"' "$STATE" > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
run_upgrade finalize >/dev/null
jq -e '.replica_state == "ready" and .apps == 0' "$STATE" >/dev/null ||
  fail "replica-set initialization failed or thawed writers"

write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2
jq '.replica_state="configured"' "$STATE" > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
run_upgrade prepare >/dev/null
if run_upgrade finalize >"$WORK_DIR/not-primary.out" 2>&1; then
  fail "finalize accepted a configured replica set without a writable primary"
fi
jq -e '.ingress == 0 and .apps == 0' "$STATE" >/dev/null ||
  fail "primary wait failure thawed writers"

write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2
jq '.replica_state="invalid"' "$STATE" > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
if run_upgrade prepare >"$WORK_DIR/foreign-replica.out" 2>&1; then
  fail "foreign replica-set configuration was accepted"
fi
if grep -Eq '^scale |^set image ' "$LOG"; then
  fail "foreign replica-set configuration mutated workloads"
fi

write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2
jq '.exists=false | .storage_empty=true' "$STATE" > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
run_upgrade prepare >/dev/null
grep -Fq 'maintenance=true' "$UPGRADE_STATE" ||
  fail "fresh Mongo installation did not preserve maintenance fencing"
jq -e '.ingress == 0 and .apps == 0' "$STATE" >/dev/null ||
  fail "fresh Mongo installation did not freeze existing writers"
jq '.exists=true | .replica_state="uninitialized" | .fcv_error=258 | .fcv=null' \
  "$STATE" > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
run_upgrade finalize >/dev/null
jq -e '.replica_state == "ready" and .fcv == "8.2" and .apps == 0' "$STATE" >/dev/null ||
  fail "fresh installation could not initialize before its first FCV became known"

write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2
jq '.replica_state="uninitialized" | .fcv_error=258 | .fcv=null' \
  "$STATE" > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
run_upgrade prepare >/dev/null
run_upgrade finalize >/dev/null
jq -e '.replica_state == "ready" and .fcv == "8.2" and .apps == 0' "$STATE" >/dev/null ||
  fail "interrupted fresh initialization did not recover safely"

for replica_state in standalone configured ready; do
  write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2
  jq --arg state "$replica_state" '.replica_state=$state | .fcv_error=258' "$STATE" > "$STATE.tmp"
  mv "$STATE.tmp" "$STATE"
  if run_upgrade prepare >"$WORK_DIR/unexpected-fcv-$replica_state.out" 2>&1; then
    fail "unknown FCV was accepted outside an uninitialized replica set"
  fi
done
write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2
jq '.replica_state="uninitialized" | .fcv_error=13' "$STATE" > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
if run_upgrade prepare >"$WORK_DIR/unexpected-fcv-error.out" 2>&1; then
  fail "unrelated FCV command failure was mistaken for fresh storage"
fi

write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2
jq '.exists=false | .storage_empty=false' "$STATE" > "$STATE.tmp"
mv "$STATE.tmp" "$STATE"
if run_upgrade prepare >"$WORK_DIR/nonempty-storage.out" 2>&1; then
  fail "non-empty retained storage bypassed the staged upgrade"
fi

rm -f "$UPGRADE_STATE"
if run_upgrade resume >"$WORK_DIR/missing-state.out" 2>&1; then
  fail "Mongo ingress resume accepted a missing upgrade state"
fi

write_state "$SOURCE_IMAGE" 7.0.20 7.0 7.0
if run_upgrade prepare >"$WORK_DIR/invalid-runtime.out" 2>&1; then
  fail "unexpected Mongo source version was accepted"
fi
if grep -Eq '^scale |^set image ' "$LOG"; then
  fail "unexpected Mongo source version mutated live workloads"
fi

write_state "$SOURCE_IMAGE" 7.0.21 7.0 7.0
if env \
    PATH="$WORK_DIR/bin:$PATH" \
    KUBECTL_STATE="$STATE" \
    KUBECTL_LOG="$LOG" \
    OCI_K8S_NAMESPACE=betstan-oci \
    MONGO_TARGET_IMAGE="${TARGET_IMAGE%?}0" \
    MONGO_UPGRADE_STATE_FILE="$UPGRADE_STATE" \
    "$UPGRADE" prepare >"$WORK_DIR/wrong-target.out" 2>&1; then
  fail "unreviewed Mongo target image was accepted"
fi

# Execute the actual deploy sequence with the real Mongo prepare/finalize/resume
# helpers. The manifest fake rejects admission before ingress rollout readiness.
python3 - "$ROOT_DIR/infra/oci/scripts/deploy.sh" "$WORK_DIR/deploy-segment.sh" <<'PY'
from pathlib import Path
import sys

text = Path(sys.argv[1]).read_text()
start = text.index("mongo_upgrade_recovery_required=true\n")
end = text.index('\nrabbit_pod="$(', start)
Path(sys.argv[2]).write_text(text[start:end])
PY

run_deploy_segment() {
  env \
    PATH="$WORK_DIR/bin:$PATH" \
    KUBECTL_STATE="$STATE" \
    KUBECTL_LOG="$LOG" \
    OCI_K8S_NAMESPACE=betstan-oci \
    MONGO_TARGET_IMAGE="$TARGET_IMAGE" \
    MONGO_UPGRADE_STATE_FILE="$UPGRADE_STATE" \
    MONGO_UPGRADE_WAIT_ATTEMPTS=2 \
    MONGO_UPGRADE_SLEEP_SECONDS=0 \
    SOURCE_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
    GITHUB_RUN_ID=123456 \
    OUTPUT_DIR="$WORK_DIR/deploy-clock" \
    FAKE_CLOCK_FAIL="${FAKE_CLOCK_FAIL:-0}" \
    FAKE_TENNIS_FAIL="${FAKE_TENNIS_FAIL:-0}" \
    bash -s -- "$ROOT_DIR" "$WORK_DIR/deploy-segment.sh" <<'SH'
set -euo pipefail
SCRIPT_DIR="$1/infra/oci/scripts"
mongo_target_image="$MONGO_TARGET_IMAGE"
mongo_upgrade_state_file="$MONGO_UPGRADE_STATE_FILE"
oci_die() { printf '%s\n' "$*" >&2; exit 1; }
apply_documents() {
  printf 'apply_documents %s\n' "$1" >>"$KUBECTL_LOG"
  case "$1" in
    'StatefulSet:^gaming-auth-mongo-depl$')
      kubectl set image statefulset/gaming-auth-mongo-depl \
        "gaming-auth-mongo=$MONGO_TARGET_IMAGE" -n "$OCI_K8S_NAMESPACE" ;;
    'Ingress:^gaming-oci-(ingress|www-redirect)$')
      jq -e '.ingress == 1 and .ingress_ready != false' "$KUBECTL_STATE" >/dev/null ||
        oci_die "ingress admission was unavailable"
      if grep -q 'maintenance=true' "$MONGO_UPGRADE_STATE_FILE"; then
        jq -e '.apps == 0' "$KUBECTL_STATE" >/dev/null ||
          oci_die "ingress resumption thawed application writers"
      fi ;;
  esac
}
verify_telemetry_ingress_routes() { printf 'verify_routes\n' >>"$KUBECTL_LOG"; }
live_betting_check_mongo_clock() {
  printf 'verify_clock\n' >>"$KUBECTL_LOG"
  [[ "$2" == "$SOURCE_SHA" && "$3" == "$GITHUB_RUN_ID" && "$FAKE_CLOCK_FAIL" == 0 ]]
}
oci_verify_cash_back_source_flags() {
  [[ "$1" == "$SOURCE_SHA" && "$3" == running ]]
  printf 'verify_cash_back_flags\n' >>"$KUBECTL_LOG"
}
oci_tennis_creation_source_flag() {
  [[ "$1" == "$SOURCE_SHA" ]] || return 1
  printf 'true\n'
}
oci_check_tennis_producer_cutover() {
  [[ "$1" == true && "$2" == "$OCI_K8S_NAMESPACE" && -n "$3" ]] || return 1
  printf 'verify_tennis_cutover\n' >>"$KUBECTL_LOG"
  [[ "$FAKE_TENNIS_FAIL" == 0 ]]
}
source "$2"
[[ "$mongo_upgrade_recovery_required" == "true" ]] ||
  oci_die "failure recovery was disarmed before deployment completion"
SH
}

for mode in aligned retained upgrade bad-finalize bad-ingress bad-tennis; do
  if [[ "$mode" == "upgrade" ]]; then
    write_state "$SOURCE_IMAGE" 7.0.21 7.0 7.0
  elif [[ "$mode" == "aligned" ]]; then
    write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2
  else
    write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2 1 0
  fi
  if [[ "$mode" == "bad-finalize" ]]; then
    jq '.image_id_digest="sha256:unknown"' "$STATE" >"$STATE.tmp"
    mv "$STATE.tmp" "$STATE"
  fi
  if [[ "$mode" == "bad-ingress" ]]; then
    jq '.fail_ingress_rollout=true' "$STATE" >"$STATE.tmp"
    mv "$STATE.tmp" "$STATE"
  fi
  # Run outside an if-condition's shell context so source keeps errexit enabled.
  set +e
  FAKE_TENNIS_FAIL="$([[ "$mode" == bad-tennis ]] && echo 1 || echo 0)" \
    run_deploy_segment >"$WORK_DIR/deploy-$mode.out" 2>&1
  result=$?
  set -e
  if [[ "$mode" == bad-* ]]; then
    [[ "$result" != "0" ]] ||
      fail "$mode did not stop deployment: $(cat "$WORK_DIR/deploy-$mode.out") $(cat "$LOG")"
    if [[ "$mode" == bad-tennis ]] && grep -Eq '^apply_documents Deployment:\^gaming-(event|backoffice)-depl' "$LOG"; then
      fail "unverified tennis cutover reached a producer"
    fi
    if grep -q '^apply_documents Ingress:' "$LOG"; then
      fail "$mode reached ingress apply"
    fi
    if [[ "$mode" == "bad-finalize" ]] &&
        grep -q '^scale deployment ingress-nginx-controller.*--replicas=1' "$LOG"; then
      fail "failed finalization resumed ingress"
    fi
  else
    [[ "$result" == "0" ]] || fail "$mode deployment failed: $(cat "$WORK_DIR/deploy-$mode.out")"
    grep -q '^verify_routes$' "$LOG" || fail "$mode did not establish Telemetry routes"
    python3 - "$LOG" <<'PY'
from pathlib import Path
import sys
rows = Path(sys.argv[1]).read_text().splitlines()
clock = rows.index("verify_clock")
resulting = next(i for i, row in enumerate(rows)
                 if row == "apply_documents Deployment:^gaming-resulting-depl$")
assert clock < resulting, "Resulting starts before clock validation"
assert rows.index("verify_cash_back_flags") > resulting
assert rows.index("verify_tennis_cutover") < rows.index("apply_documents Deployment:^gaming-event-depl$")
PY
    if [[ "$mode" == "aligned" ]] && grep -q '^scale ' "$LOG"; then
      fail "aligned deployment unnecessarily scaled workloads"
    fi
    if [[ "$mode" != "aligned" ]]; then
      grep -q 'oci_mongo_upgrade_finalize=PASS' "$WORK_DIR/deploy-$mode.out" ||
        fail "$mode omitted verified Mongo finalization"
      python3 - "$LOG" <<'PY'
from pathlib import Path
import sys

lines = Path(sys.argv[1]).read_text().splitlines()
ready = next(i for i, line in enumerate(lines) if line.startswith("rollout status deployment/ingress-nginx-controller"))
ingress = next(i for i, line in enumerate(lines) if line.startswith("apply_documents Ingress:"))
assert ready < ingress, "Ingress applied before controller readiness"
PY
    fi
  fi
done
write_state "$TARGET_IMAGE" 8.2.12 8.2 8.2
set +e
FAKE_CLOCK_FAIL=1 run_deploy_segment >"$WORK_DIR/deploy-bad-clock.out" 2>&1
result=$?
set -e
[[ "$result" != 0 ]] || fail "failed clock observation did not stop deployment"
if grep -Fq 'apply_documents Deployment:^gaming-resulting-depl$' "$LOG"; then
  fail "failed clock observation reached Resulting startup"
fi
echo "oci_mongo_upgrade_contract=PASS"
