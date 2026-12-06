#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"
ACTION="${1:-}"
SOURCE_SHA="${SOURCE_SHA:-}"
CONTROL_SHA="${CONTROL_SHA:-$SOURCE_SHA}"
INFRASTRUCTURE_RUN_ID="${INFRASTRUCTURE_RUN_ID:-}"
GHCR_BUILD_RUN_ID="${GHCR_BUILD_RUN_ID:-}"
DIAGNOSIS_RUN_ID="${DIAGNOSIS_RUN_ID:-}"
RECLAIM_CATEGORY="${RECLAIM_CATEGORY:-none}"
RECLAIM_IMAGE_IDS="${RECLAIM_IMAGE_IDS:-[]}"
SESSION_STATE_FILE="${SESSION_STATE_FILE:-}"
CANDIDATE_IMAGES_FILE="${CANDIDATE_IMAGES_FILE:-}"
GHCR_PACKAGE_VALIDATION_FILE="${GHCR_PACKAGE_VALIDATION_FILE:-}"
GHCR_GENERATIONS_FILE="${GHCR_GENERATIONS_FILE:-}"
DIAGNOSIS_FILE="${DIAGNOSIS_FILE:-}"
INFRA_PROVENANCE_FILE="${INFRA_PROVENANCE_FILE:-}"
OUTPUT_FILE="${OUTPUT_FILE:-}"
CHECKPOINT_OUTPUT_FILE="${CHECKPOINT_OUTPUT_FILE:-}"
CHECKPOINT_FILE="${CHECKPOINT_FILE:-}"
DISK_CHECKPOINT_RUN_ID="${DISK_CHECKPOINT_RUN_ID:-}"
REVALIDATION_PROFILE="${REVALIDATION_PROFILE:-}"
WORK_DIR="${WORK_DIR:-${RUNNER_TEMP:-$PWD}/k3s-disk-recovery-work}"
REMOTE_RUNNER="${K3S_DISK_REMOTE_RUNNER:-}"
EVIDENCE_HELPER="$SCRIPT_DIR/k3s_disk_recovery_stan.py"
CAPACITY_HELPER="$SCRIPT_DIR/k3s-node-filesystem-capacity-stan.sh"
REMOTE_SCRIPT="$SCRIPT_DIR/k3s-node-disk-remote-stan.sh"

fail() {
  echo "k3s_disk_recovery=${ACTION:-missing} status=FAIL reason=$*" >&2
  exit 1
}

[[ "$ACTION" == "preload" || "$ACTION" == "diagnose" || "$ACTION" == "reclaim" ||
   "$ACTION" == "revalidate" || "$ACTION" == "checkpoint-held" ||
   "$ACTION" == "prune-held" ]] ||
  fail "usage: $0 {preload|diagnose|reclaim|revalidate|checkpoint-held|prune-held}"
[[ "$SOURCE_SHA" =~ ^[0-9a-f]{40}$ ]] || fail "SOURCE_SHA is invalid"
[[ "$CONTROL_SHA" =~ ^[0-9a-f]{40}$ ]] || fail "CONTROL_SHA is invalid"
historical=false
if [[ "$CONTROL_SHA" != "$SOURCE_SHA" ]]; then
  if [[ "$ACTION" == "diagnose" ]]; then
    historical=true
  elif [[ "$ACTION" == "preload" ]]; then
    fail "historical observations cannot preload"
  elif [[ "$ACTION" == "checkpoint-held" ]]; then
    fail "historical observations cannot write a held checkpoint"
  elif [[ "$ACTION" == "prune-held" ]]; then
    fail "historical observations cannot prune images"
  elif [[ "$ACTION" != "revalidate" ]]; then
    fail "historical observations cannot reclaim"
  fi
fi
[[ "$INFRASTRUCTURE_RUN_ID" =~ ^[1-9][0-9]*$ ]] ||
  fail "INFRASTRUCTURE_RUN_ID is invalid"
[[ "$GHCR_BUILD_RUN_ID" =~ ^[1-9][0-9]*$ ]] ||
  fail "GHCR_BUILD_RUN_ID is invalid"
[[ "${GITHUB_RUN_ID:-}" =~ ^[1-9][0-9]*$ ]] ||
  fail "GITHUB_RUN_ID is invalid"
[[ "${GITHUB_RUN_ATTEMPT:-}" == "1" ]] ||
  fail "disk recovery requires first workflow attempt"
[[ -n "$SESSION_STATE_FILE" && -f "$SESSION_STATE_FILE" ]] ||
  fail "SESSION_STATE_FILE is unavailable"
[[ -n "$CANDIDATE_IMAGES_FILE" && -f "$CANDIDATE_IMAGES_FILE" ]] ||
  fail "candidate image evidence is unavailable"
[[ -n "$INFRA_PROVENANCE_FILE" && -f "$INFRA_PROVENANCE_FILE" ]] ||
  fail "bound infrastructure provenance is unavailable"
if [[ "$ACTION" == "diagnose" || "$ACTION" == "reclaim" ]]; then
  [[ -n "$OUTPUT_FILE" && "$OUTPUT_FILE" != "/" && "$OUTPUT_FILE" != "." ]] ||
    fail "OUTPUT_FILE is required"
  [[ ! -L "$OUTPUT_FILE" ]] || fail "OUTPUT_FILE must not be a symbolic link"
fi
if [[ -n "$CHECKPOINT_OUTPUT_FILE" ]]; then
  [[ "$CHECKPOINT_OUTPUT_FILE" != "/" && "$CHECKPOINT_OUTPUT_FILE" != "." &&
     ! -L "$CHECKPOINT_OUTPUT_FILE" ]] ||
    fail "CHECKPOINT_OUTPUT_FILE is invalid"
fi
for command_name in jq python3 sha256sum base64; do
  command -v "$command_name" >/dev/null 2>&1 ||
    fail "required command is unavailable: $command_name"
done

mkdir -p "$WORK_DIR"
if [[ "$ACTION" == "diagnose" || "$ACTION" == "reclaim" ]]; then
  mkdir -p "$(dirname "$OUTPUT_FILE")"
fi
if [[ "$ACTION" != "preload" && "$ACTION" != "prune-held" &&
      -n "$CHECKPOINT_OUTPUT_FILE" ]]; then
  mkdir -p "$(dirname "$CHECKPOINT_OUTPUT_FILE")"
fi
if [[ "$ACTION" == "reclaim" && "$RECLAIM_CATEGORY" == "system-journal" &&
      -n "$CHECKPOINT_OUTPUT_FILE" ]]; then
  rm -f -- "$CHECKPOINT_OUTPUT_FILE" ||
    fail "could not withhold the release checkpoint"
fi
chmod 700 "$WORK_DIR"
runtime_before="$WORK_DIR/runtime-before.json"
capacity_before="$WORK_DIR/capacity-before.json"
reclaim_plan="$WORK_DIR/reclaim-plan.json"
runtime_after="$WORK_DIR/runtime-after.json"
capacity_after="$WORK_DIR/capacity-after.json"

unset canonical_host k3s_node_name instance_ocid instance_fingerprint instance_private_ip
unset source_sha infrastructure_run_id infrastructure_run_attempt
unset ghcr_build_run_id infrastructure_finalized runtime_mode
unset mongo_volume_ocid mongo_volume_attachment_ocid mongo_volume_gb
unset compartment_ocid region availability_domain namespace
# shellcheck disable=SC1090
source "$INFRA_PROVENANCE_FILE"
[[ "${canonical_host:-}" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ &&
   "$canonical_host" == *.* ]] ||
  fail "bound canonical host is invalid"
[[ "${k3s_node_name:-}" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] ||
  fail "bound k3s node name is invalid"
[[ "${OCI_K3S_NODE_NAME:-$k3s_node_name}" == "$k3s_node_name" ]] ||
  fail "configured k3s node name differs from bound infrastructure"
baseline_instance="${instance_ocid:-}"
baseline_instance_fingerprint="${instance_fingerprint:-}"
baseline_instance_private_ip="${instance_private_ip:-}"
if [[ "$ACTION" == "checkpoint-held" ]]; then
  [[ -n "$CHECKPOINT_OUTPUT_FILE" ]] ||
    fail "held checkpoint requires CHECKPOINT_OUTPUT_FILE"
fi
# Preload and the unreferenced-image prune also run from oci-release, against
# the latest finalized instance. A held checkpoint stays bound to the current
# infrastructure run, its source and its image build.
if [[ "$ACTION" == "preload" || "$ACTION" == "checkpoint-held" ||
      "$ACTION" == "prune-held" ]]; then
  [[ "$CONTROL_SHA" == "$SOURCE_SHA" && "$historical" == "false" ]] ||
    fail "candidate preload requires current source and control"
  [[ "$RECLAIM_CATEGORY" == "none" && "$RECLAIM_IMAGE_IDS" == "[]" &&
     -z "$DIAGNOSIS_RUN_ID" && -z "$DIAGNOSIS_FILE" &&
     -z "$CHECKPOINT_FILE" && -z "$DISK_CHECKPOINT_RUN_ID" &&
     -z "$REVALIDATION_PROFILE" ]] ||
    fail "candidate preload rejects diagnosis, reclaim, and revalidation inputs"
  [[ "${infrastructure_run_id:-}" == "$INFRASTRUCTURE_RUN_ID" &&
     "${infrastructure_run_attempt:-}" == "1" &&
     "${infrastructure_finalized:-}" == "true" &&
     "${runtime_mode:-}" == "k3s" ]] ||
    fail "candidate preload infrastructure authority is incomplete or mismatched"
  if [[ "$ACTION" == "checkpoint-held" ]]; then
    [[ "$GITHUB_RUN_ID" == "$INFRASTRUCTURE_RUN_ID" &&
       "${source_sha:-}" == "$SOURCE_SHA" &&
       "${ghcr_build_run_id:-}" == "$GHCR_BUILD_RUN_ID" ]] ||
      fail "held checkpoint requires the current infrastructure run"
  fi
  [[ "$baseline_instance" =~ ^ocid1\.[a-z0-9.-]+$ &&
     -n "$baseline_instance_private_ip" &&
     "$baseline_instance_fingerprint" == "$(oci_fingerprint "$baseline_instance")" ]] ||
    fail "candidate preload instance authority is invalid"
fi
if [[ "$historical" == "true" ]]; then
  [[ "${source_sha:-}" == "$SOURCE_SHA" &&
     "${infrastructure_run_id:-}" == "$INFRASTRUCTURE_RUN_ID" &&
     "${ghcr_build_run_id:-}" == "$GHCR_BUILD_RUN_ID" &&
     "${infrastructure_finalized:-}" == "true" &&
     "${namespace:-}" == "betstan-oci" &&
     "${compartment_ocid:-}" == "${OCI_COMPARTMENT_OCID:-}" &&
     -n "${OCI_COMPARTMENT_OCID:-}" &&
     "${region:-}" == "${OCI_CLI_REGION:-}" &&
     -n "${OCI_CLI_REGION:-}" ]] ||
    fail "historical infrastructure identity is incomplete or mismatched"
  for identifier in "$baseline_instance" "${mongo_volume_ocid:-}" \
    "${mongo_volume_attachment_ocid:-}"; do
    [[ "$identifier" =~ ^ocid1\.[a-z0-9.-]+$ ]] ||
      fail "historical resource identity is invalid"
  done
  [[ "$baseline_instance_fingerprint" == "$(oci_fingerprint "$baseline_instance")" &&
     "${mongo_volume_gb:-}" == "50" && -n "${availability_domain:-}" ]] ||
    fail "historical resource fingerprint or capacity is invalid"
fi

unset target_private_key target_known_hosts instance_ocid instance_private_ip os_user
unset local_ssh_port ssh_tunnel_pid
# shellcheck disable=SC1090
source "$SESSION_STATE_FILE"
for access_value in \
  "${target_private_key:-}" "${target_known_hosts:-}" "${instance_ocid:-}" \
  "${instance_private_ip:-}" "${os_user:-}" "${local_ssh_port:-}" \
  "${ssh_tunnel_pid:-}"; do
  [[ -n "$access_value" ]] || fail "k3s access state is incomplete"
done
[[ -f "$target_private_key" && -f "$target_known_hosts" ]] ||
  fail "strict SSH key material is missing"
[[ "$local_ssh_port" =~ ^[1-9][0-9]{3,4}$ ]] ||
  fail "target SSH local port is invalid"
(( local_ssh_port >= 1024 && local_ssh_port <= 65535 )) ||
  fail "target SSH local port is invalid"
kill -0 "$ssh_tunnel_pid" 2>/dev/null ||
  fail "target SSH Bastion tunnel is not running"
[[ "$os_user" == "ubuntu" ]] || fail "unexpected k3s operating-system user"
if [[ "$historical" == "true" ]]; then
  [[ "$instance_ocid" == "$baseline_instance" ]] ||
    fail "access session differs from the historical instance"
fi
if [[ "$ACTION" == "preload" || "$ACTION" == "checkpoint-held" ||
      "$ACTION" == "prune-held" ]]; then
  [[ "$instance_ocid" == "$baseline_instance" &&
     "$instance_private_ip" == "$baseline_instance_private_ip" ]] ||
    fail "candidate preload access session differs from the finalized instance"
fi

run_remote() {
  local remote_action="$1"
  local selected="${2:-[]}"
  if [[ -n "$REMOTE_RUNNER" ]]; then
    "$REMOTE_RUNNER" "$remote_action" "$selected"
    return
  fi
  local encoded encoded_host encoded_node device_assignment=""
  local -a transport=(ssh)
  if [[ "$remote_action" == "mongo-storage" ]]; then
    command -v timeout >/dev/null 2>&1 || return 127
    transport=(timeout --signal=KILL 35s ssh)
  elif [[ "$remote_action" == "baseline-proof" ]]; then
    command -v timeout >/dev/null 2>&1 || return 127
    transport=(timeout --signal=KILL 60s ssh)
    device_assignment=" K3S_DISK_MONGO_DEVICE_B64=$(printf '%s' "$BOUND_MONGO_DEVICE" | base64 | tr -d '\n')"
  fi
  encoded="$(printf '%s' "$selected" | base64 | tr -d '\n')"
  encoded_host="$(printf '%s' "$canonical_host" | base64 | tr -d '\n')"
  encoded_node="$(printf '%s' "$k3s_node_name" | base64 | tr -d '\n')"
  # The stdin-only node runner uses the same strict parser as ordinary readiness.
  {
    declare -f oci_rabbitmq_queue_rows
    cat "$REMOTE_SCRIPT"
  } | "${transport[@]}" \
    -i "$target_private_key" \
    -p "$local_ssh_port" \
    -o BatchMode=yes \
    -o CheckHostIP=no \
    -o ConnectTimeout=10 \
    -o HostKeyAlias="$instance_ocid" \
    -o IdentitiesOnly=yes \
    -o PasswordAuthentication=no \
    -o PreferredAuthentications=publickey \
    -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile="$target_known_hosts" \
    "${os_user}@127.0.0.1" \
    "sudo K3S_DISK_SELECTED_IMAGE_IDS_B64=$encoded K3S_DISK_CANONICAL_HOST_B64=$encoded_host K3S_DISK_NODE_NAME_B64=$encoded_node$device_assignment bash -s -- $remote_action"
}

canonical_candidate_refs() {
  local candidate_refs="$1"
  local normalized_candidate_refs=""
  normalized_candidate_refs="$(
    jq -ce '
      if type == "array" and length == 10 and
         all(.[];
           type == "string" and
           test("^ghcr[.]io/vasilyevstan/betstan-images@sha256:[0-9a-f]{64}\\z")
         )
      then . else error("invalid candidate references") end
    ' <<<"$candidate_refs"
  )" || fail "candidate image evidence parser emitted an invalid payload"
  [[ "$candidate_refs" == "$normalized_candidate_refs" &&
     "$candidate_refs" != *$'\n'* ]] ||
    fail "candidate image evidence parser emitted a noncanonical payload"
}

preload_candidate_images() {
  canonical_candidate_refs "$1"
  run_remote preload-candidate-images "$1"
}

if [[ "$ACTION" == "prune-held" ]]; then
  [[ -x "$EVIDENCE_HELPER" ]] ||
    fail "candidate image evidence helper is unavailable"
  candidate_refs="$(
    "$EVIDENCE_HELPER" candidate-image-refs \
      --candidate-images "$CANDIDATE_IMAGES_FILE"
  )" || fail "candidate image evidence is invalid"
  canonical_candidate_refs "$candidate_refs"
  run_remote prune-unreferenced-images "$candidate_refs" ||
    fail "unreferenced repository image prune failed"
  echo "k3s_disk_recovery=prune-held status=COMPLETE"
  exit 0
fi

if [[ "$ACTION" == "preload" ]]; then
  [[ -x "$EVIDENCE_HELPER" ]] ||
    fail "candidate image evidence helper is unavailable"
  candidate_refs=""
  candidate_status=0
  candidate_refs="$(
    "$EVIDENCE_HELPER" candidate-image-refs \
      --candidate-images "$CANDIDATE_IMAGES_FILE"
  )" || candidate_status=$?
  case "$candidate_status" in
    0) ;;
    1)
      echo "k3s_disk_recovery=preload status=INELIGIBLE reason=invalid candidate image evidence" >&2
      exit 20
      ;;
    *)
      fail "candidate image evidence parser failed with code $candidate_status"
      ;;
  esac

  preload_status=0
  preload_candidate_images "$candidate_refs" ||
    preload_status=$?
  case "$preload_status" in
    0)
      echo "k3s_disk_recovery=preload status=COMPLETE images=10"
      ;;
    20)
      echo "k3s_disk_recovery=preload status=INELIGIBLE reason=candidate preload failed" >&2
      exit 20
      ;;
    *)
      echo "k3s_disk_recovery=preload status=FAIL reason=remote preload failed code=$preload_status" >&2
      exit "$preload_status"
      ;;
  esac
  exit 0
fi

capture_capacity() {
  local output="$1"
  OUTPUT_FILE="$output" \
  OCI_K3S_NODE_NAME="$k3s_node_name" \
  OCI_DISK_MAX_PERCENT=70 \
    "$CAPACITY_HELPER" measure >/dev/null
}

capture_storage_identity() {
  local runtime_file="$1" attachment="$WORK_DIR/checkpoint-volume-attachment.json" volume_hash
  [[ "$instance_ocid" == "$baseline_instance" &&
     "$baseline_instance_fingerprint" == "$(oci_fingerprint "$baseline_instance")" &&
     "${mongo_volume_ocid:-}" =~ ^ocid1\.volume\.[a-z0-9.-]+$ &&
     "${mongo_volume_attachment_ocid:-}" =~ ^ocid1\.volumeattachment\.[a-z0-9.-]+$ ]] ||
    fail "checkpoint volume authority is unavailable or mismatched"
  oci compute volume-attachment get --volume-attachment-id "$mongo_volume_attachment_ocid" \
    --connection-timeout 5 --read-timeout 10 --max-retries 0 \
    >"$attachment" 2>"$WORK_DIR/checkpoint-volume-attachment.stderr" ||
    fail "checkpoint volume attachment read failed"
  jq -e --arg instance "$instance_ocid" --arg volume "$mongo_volume_ocid" \
    --arg attachment "$mongo_volume_attachment_ocid" '
      .data.id == $attachment and .data."instance-id" == $instance and
      .data."volume-id" == $volume and .data."lifecycle-state" == "ATTACHED" and
      (.data."attachment-type" | ascii_downcase) == "paravirtualized" and
      .data."is-read-only" == false and .data."is-shareable" == false and
      .data.device == "/dev/oracleoci/oraclevdb"
    ' "$attachment" >/dev/null ||
    fail "checkpoint volume attachment identity differs"
  volume_hash="$(printf '%s' "$mongo_volume_ocid" | sha256sum | awk '{print $1}')"
  jq -e --arg volume "$volume_hash" '
    if (.root.mount.uuid | type) == "string" and (.mongo.mount.uuid | type) == "string"
    then .mongo.volumeIdSha256 = $volume
    else error("checkpoint filesystem UUIDs are unavailable") end
  ' "$runtime_file" >"$WORK_DIR/runtime-with-storage-identity.json" ||
    fail "checkpoint filesystem UUIDs are unavailable"
  mv "$WORK_DIR/runtime-with-storage-identity.json" "$runtime_file"
}

capture_baseline() {
  local name="$1" prefix="$WORK_DIR/baseline-$1"
  oci compute instance get --instance-id "$baseline_instance" \
    --connection-timeout 5 --read-timeout 10 --max-retries 0 \
    >"$prefix-instance.json" 2>"$prefix-cloud.stderr" ||
    fail "historical instance read failed"
  oci bv volume get --volume-id "$mongo_volume_ocid" \
    --connection-timeout 5 --read-timeout 10 --max-retries 0 \
    >"$prefix-volume.json" 2>>"$prefix-cloud.stderr" ||
    fail "historical Mongo volume read failed"
  oci compute volume-attachment get --volume-attachment-id "$mongo_volume_attachment_ocid" \
    --connection-timeout 5 --read-timeout 10 --max-retries 0 \
    >"$prefix-attachment.json" 2>>"$prefix-cloud.stderr" ||
    fail "historical Mongo attachment read failed"
  jq -en --slurpfile instance "$prefix-instance.json" \
    --slurpfile volume "$prefix-volume.json" --slurpfile attachment "$prefix-attachment.json" \
    --arg instance_id "$baseline_instance" --arg fingerprint "$baseline_instance_fingerprint" \
    --arg volume_id "$mongo_volume_ocid" --arg attachment_id "$mongo_volume_attachment_ocid" \
    --arg compartment "$OCI_COMPARTMENT_OCID" --arg ad "$availability_domain" '
      if ($instance | length) == 1 and ($volume | length) == 1 and
         ($attachment | length) == 1 and
         $instance[0].data.id == $instance_id and
         $instance[0].data."compartment-id" == $compartment and
         $instance[0].data."availability-domain" == $ad and
         $instance[0].data."lifecycle-state" == "RUNNING" and
         $instance[0].data.shape == "VM.Standard.A1.Flex" and
         $instance[0].data."shape-config".ocpus == 2 and
         $instance[0].data."shape-config"."memory-in-gbs" == 12 and
         $instance[0].data."freeform-tags"."betstan-runtime" == "k3s" and
         $volume[0].data.id == $volume_id and
         $volume[0].data."compartment-id" == $compartment and
         $volume[0].data."availability-domain" == $ad and
         $volume[0].data."lifecycle-state" == "AVAILABLE" and
         $volume[0].data."size-in-gbs" == 50 and
         $attachment[0].data.id == $attachment_id and
         $attachment[0].data."instance-id" == $instance_id and
         $attachment[0].data."volume-id" == $volume_id and
         $attachment[0].data."lifecycle-state" == "ATTACHED" and
         ($attachment[0].data."attachment-type" | ascii_downcase) == "paravirtualized" and
         $attachment[0].data."is-read-only" == false and
         $attachment[0].data."is-shareable" == false and
         $attachment[0].data.device == "/dev/oracleoci/oraclevdb"
      then {
        instanceId:$instance_id,instanceFingerprint:$fingerprint,
        volumeId:$volume_id,attachmentId:$attachment_id,
        device:$attachment[0].data.device,
        volumeSizeBytes:($volume[0].data."size-in-gbs" * 1073741824)
      } else error("historical cloud identity drifted") end
    ' >"$prefix-cloud.json" 2>>"$prefix-cloud.stderr" ||
    fail "historical instance or Mongo attachment identity drifted"
  BOUND_MONGO_DEVICE="$(jq -er '.device' "$prefix-cloud.json")"
  if ! run_remote baseline-proof "[]" 2>"$prefix-node.stderr" |
      head -c 1048577 >"$prefix-node.json"; then
    fail "historical runtime baseline read failed"
  fi
  [[ "$(wc -c <"$prefix-node.json")" -le 1048576 ]] ||
    fail "historical runtime baseline exceeds its output bound"
  "$EVIDENCE_HELPER" validate-baseline \
    --cloud "$prefix-cloud.json" --node "$prefix-node.json" \
    --candidate-images "$CANDIDATE_IMAGES_FILE" --expected-node "$k3s_node_name" \
    --source-sha "$SOURCE_SHA" --control-sha "$CONTROL_SHA" \
    --workflow-run-id "$GITHUB_RUN_ID" --output "$WORK_DIR/baseline-$name.json"
}

if [[ "$historical" == "true" ]]; then
  capture_baseline before
fi
snapshot_action=snapshot
if [[ "$ACTION" == "checkpoint-held" ]] ||
   [[ "$ACTION" == "revalidate" && "$REVALIDATION_PROFILE" == "held" ]]; then
  snapshot_action=snapshot-held
fi
run_remote "$snapshot_action" "[]" >"$runtime_before" ||
  fail "read-only runtime snapshot failed"
application_images="$WORK_DIR/application-images.json"
if [[ "$ACTION" == "checkpoint-held" ]]; then
  run_remote application-images "[]" >"$application_images" ||
    fail "read-only application image read failed"
fi
if [[ "$historical" == "false" && -n "$CHECKPOINT_OUTPUT_FILE" ]] ||
   { [[ "$ACTION" == "revalidate" && -f "$CHECKPOINT_FILE" ]] &&
     jq -e '.stableIdentity | has("mongoVolumeIdSha256")' "$CHECKPOINT_FILE" >/dev/null; }; then
  capture_storage_identity "$runtime_before"
fi
capture_capacity "$capacity_before" ||
  fail "kubelet filesystem cross-check failed"

if [[ "$ACTION" == "revalidate" ]]; then
  [[ "$REVALIDATION_PROFILE" == "public" ||
     "$REVALIDATION_PROFILE" == "held" ||
     "$REVALIDATION_PROFILE" == "released-runtime" ]] ||
    fail "REVALIDATION_PROFILE must be public, held, or released-runtime"
  [[ "$DISK_CHECKPOINT_RUN_ID" =~ ^[1-9][0-9]*$ ]] ||
    fail "DISK_CHECKPOINT_RUN_ID is invalid"
  [[ -n "$CHECKPOINT_FILE" && -f "$CHECKPOINT_FILE" &&
     ! -L "$CHECKPOINT_FILE" ]] ||
    fail "bound release checkpoint is unavailable"
  "$EVIDENCE_HELPER" validate-release-checkpoint \
    --checkpoint "$CHECKPOINT_FILE" \
    --source-sha "$SOURCE_SHA" \
    --producer-run-id "$DISK_CHECKPOINT_RUN_ID" \
    --runtime-mode k3s \
    --infrastructure-run-id "$INFRASTRUCTURE_RUN_ID" \
    --ghcr-build-run-id "$GHCR_BUILD_RUN_ID" \
    --candidate-images "$CANDIDATE_IMAGES_FILE"
  "$EVIDENCE_HELPER" revalidate-release-checkpoint \
    --checkpoint "$CHECKPOINT_FILE" \
    --runtime "$runtime_before" \
    --capacity "$capacity_before" \
    --candidate-images "$CANDIDATE_IMAGES_FILE" \
    --source-sha "$SOURCE_SHA" \
    --producer-run-id "$DISK_CHECKPOINT_RUN_ID" \
    --profile "$REVALIDATION_PROFILE"
  exit 0
fi

if [[ "$ACTION" == "checkpoint-held" ]]; then
  "$EVIDENCE_HELPER" write-held-release-checkpoint \
    --runtime "$runtime_before" \
    --application-images "$application_images" \
    --capacity "$capacity_before" \
    --candidate-images "$CANDIDATE_IMAGES_FILE" \
    --source-sha "$SOURCE_SHA" \
    --control-sha "$CONTROL_SHA" \
    --infrastructure-run-id "$INFRASTRUCTURE_RUN_ID" \
    --ghcr-build-run-id "$GHCR_BUILD_RUN_ID" \
    --producer-run-id "$GITHUB_RUN_ID" \
    --output "$CHECKPOINT_OUTPUT_FILE"
  echo "k3s_disk_recovery=checkpoint-held status=PASS"
  exit 0
fi

if [[ "$ACTION" == "diagnose" ]]; then
  [[ "$RECLAIM_CATEGORY" == "none" && "$RECLAIM_IMAGE_IDS" == "[]" ]] ||
    fail "diagnosis does not accept reclaim inputs"
  [[ -z "$DIAGNOSIS_RUN_ID" ]] ||
    fail "diagnosis run ID is not valid during diagnosis"
  mongo_storage="$WORK_DIR/mongo-storage-private.json"
  mongo_failure=""
  if ! run_remote mongo-storage "[]" 2>"$WORK_DIR/mongo-storage-private.stderr" |
      head -c 262145 >"$mongo_storage"; then
    mongo_failure="TRANSPORT_FAILED"
  fi
  diagnose_args=(diagnose \
    --runtime "$runtime_before" \
    --capacity "$capacity_before" \
    --candidate-images "$CANDIDATE_IMAGES_FILE" \
    --source-sha "$SOURCE_SHA" \
    --infrastructure-run-id "$INFRASTRUCTURE_RUN_ID" \
    --ghcr-build-run-id "$GHCR_BUILD_RUN_ID" \
    --workflow-run-id "$GITHUB_RUN_ID" \
    --mongo-storage "$mongo_storage" \
    --mongo-storage-failure "$mongo_failure" \
    --output "$OUTPUT_FILE")
  if [[ "$historical" == "true" ]]; then
    capture_baseline after
    diagnose_args+=(--control-sha "$CONTROL_SHA" \
      --baseline-before "$WORK_DIR/baseline-before.json" \
      --baseline-after "$WORK_DIR/baseline-after.json")
  fi
  "$EVIDENCE_HELPER" "${diagnose_args[@]}"
  if [[ "$historical" == "false" && -n "$CHECKPOINT_OUTPUT_FILE" ]]; then
    "$EVIDENCE_HELPER" write-release-checkpoint \
      --diagnosis "$OUTPUT_FILE" \
      --runtime "$runtime_before" \
      --capacity "$capacity_before" \
      --source-sha "$SOURCE_SHA" \
      --control-sha "$CONTROL_SHA" \
      --producer-run-id "$GITHUB_RUN_ID" \
      --output "$CHECKPOINT_OUTPUT_FILE"
  fi
  storage_status="$(jq -er '.mongoStorage.status' "$OUTPUT_FILE")"
  echo "mongo_collection_storage=$storage_status"
  echo "k3s_disk_recovery=diagnose status=PASS manifest=$OUTPUT_FILE"
  exit 0
fi

[[ "$DIAGNOSIS_RUN_ID" =~ ^[1-9][0-9]*$ ]] ||
  fail "DIAGNOSIS_RUN_ID is invalid"
[[ -n "$DIAGNOSIS_FILE" && -f "$DIAGNOSIS_FILE" ]] ||
  fail "bound diagnosis manifest is unavailable"
"$EVIDENCE_HELPER" validate-diagnosis \
  --diagnosis "$DIAGNOSIS_FILE" \
  --source-sha "$SOURCE_SHA" \
  --infrastructure-run-id "$INFRASTRUCTURE_RUN_ID" \
  --ghcr-build-run-id "$GHCR_BUILD_RUN_ID" \
  --workflow-run-id "$DIAGNOSIS_RUN_ID"
plan_args=(
  --diagnosis "$DIAGNOSIS_FILE"
  --runtime "$runtime_before"
  --capacity "$capacity_before"
  --category "$RECLAIM_CATEGORY"
  --image-ids "$RECLAIM_IMAGE_IDS"
  --output "$reclaim_plan"
)
if [[ "$RECLAIM_CATEGORY" == "cri-owned-unused-images" ]]; then
  [[ -n "$GHCR_PACKAGE_VALIDATION_FILE" &&
     -f "$GHCR_PACKAGE_VALIDATION_FILE" ]] ||
    fail "bound GHCR protected-generation evidence is unavailable"
  [[ -n "$GHCR_GENERATIONS_FILE" &&
     -s "$GHCR_GENERATIONS_FILE" && ! -L "$GHCR_GENERATIONS_FILE" ]] ||
    fail "bound GHCR generation map is unavailable"
  plan_args+=(--protected-generations "$GHCR_PACKAGE_VALIDATION_FILE")
  plan_args+=(--generation-map "$GHCR_GENERATIONS_FILE")
fi
"$EVIDENCE_HELPER" plan-reclaim "${plan_args[@]}"

mutation_succeeded=true
candidate_preload_status=0
cleanup_candidate_refs=""
if [[ "$RECLAIM_CATEGORY" == "apt-package-cache" ||
      "$RECLAIM_CATEGORY" == "system-journal" ]]; then
  cleanup_candidate_refs="$(
    "$EVIDENCE_HELPER" diagnosis-candidate-image-refs \
      --diagnosis "$DIAGNOSIS_FILE"
  )" || fail "bound diagnosis candidate references are unavailable"
fi
case "$RECLAIM_CATEGORY" in
  apt-package-cache | system-journal)
    if run_remote "reclaim-$RECLAIM_CATEGORY" "[]"; then
      preload_candidate_images "$cleanup_candidate_refs" ||
        candidate_preload_status=$?
    else
      mutation_succeeded=false
    fi
    ;;
  cri-owned-unused-images)
    if ! run_remote reclaim-cri-owned-unused-images "$RECLAIM_IMAGE_IDS"; then
      mutation_succeeded=false
    fi
    ;;
  *)
    fail "unsupported reclaim category"
    ;;
esac

post_capture_succeeded=true
run_remote snapshot "[]" >"$runtime_after" || post_capture_succeeded=false
if [[ "$post_capture_succeeded" == "true" && -n "$CHECKPOINT_OUTPUT_FILE" ]]; then
  if ! (capture_storage_identity "$runtime_after"); then
    post_capture_succeeded=false
  fi
fi
capture_capacity "$capacity_after" || post_capture_succeeded=false
if [[ "$post_capture_succeeded" != "true" ]]; then
  "$EVIDENCE_HELPER" write-incomplete-reclaim \
    --diagnosis "$DIAGNOSIS_FILE" \
    --category "$RECLAIM_CATEGORY" \
    --image-ids "$RECLAIM_IMAGE_IDS" \
    --reason post-state-capture-failed \
    --output "$OUTPUT_FILE"
  if [[ "$candidate_preload_status" -ne 0 ]]; then
    if [[ -n "$CHECKPOINT_OUTPUT_FILE" ]]; then
      rm -f -- "$CHECKPOINT_OUTPUT_FILE" ||
        fail "could not withhold the release checkpoint"
    fi
    if [[ "$candidate_preload_status" -eq 20 ]]; then
      echo "k3s_release_disk_checkpoint=INELIGIBLE reason=candidate_preload"
      fail "post-state capture failed after bounded mutation"
    fi
    echo "k3s_disk_recovery=reclaim status=FAIL reason=remote preload failed code=$candidate_preload_status" >&2
    exit "$candidate_preload_status"
  fi
  fail "post-state capture failed after bounded mutation"
fi

set +e
"$EVIDENCE_HELPER" finalize-reclaim \
  --diagnosis "$DIAGNOSIS_FILE" \
  --pre-runtime "$runtime_before" \
  --post-runtime "$runtime_after" \
  --post-capacity "$capacity_after" \
  --category "$RECLAIM_CATEGORY" \
  --image-ids "$RECLAIM_IMAGE_IDS" \
  --mutation-succeeded "$mutation_succeeded" \
  --output "$OUTPUT_FILE"
finalize_status=$?
set -e
if [[ "$candidate_preload_status" -ne 0 ]]; then
  if [[ -n "$CHECKPOINT_OUTPUT_FILE" ]]; then
    rm -f -- "$CHECKPOINT_OUTPUT_FILE" ||
      fail "could not withhold the release checkpoint"
  fi
  if [[ "$candidate_preload_status" -eq 20 ]]; then
    echo "k3s_release_disk_checkpoint=INELIGIBLE reason=candidate_preload"
    [[ "$finalize_status" -eq 0 ]] ||
      fail "reclaim remained incomplete; no alternate category was attempted"
    echo "k3s_disk_recovery=reclaim status=PASS manifest=$OUTPUT_FILE"
    exit 0
  fi
  echo "k3s_disk_recovery=reclaim status=FAIL reason=remote preload failed code=$candidate_preload_status" >&2
  exit "$candidate_preload_status"
fi
[[ "$finalize_status" -eq 0 ]] ||
  fail "reclaim remained incomplete; no alternate category was attempted"
if [[ -n "$CHECKPOINT_OUTPUT_FILE" ]]; then
  "$EVIDENCE_HELPER" write-release-checkpoint \
    --diagnosis "$DIAGNOSIS_FILE" \
    --reclaim "$OUTPUT_FILE" \
    --runtime "$runtime_after" \
    --capacity "$capacity_after" \
    --source-sha "$SOURCE_SHA" \
    --control-sha "$CONTROL_SHA" \
    --producer-run-id "$GITHUB_RUN_ID" \
    --output "$CHECKPOINT_OUTPUT_FILE"
fi
echo "k3s_disk_recovery=reclaim status=PASS manifest=$OUTPUT_FILE"
