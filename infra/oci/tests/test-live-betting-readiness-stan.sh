#!/usr/bin/env bash
set -euo pipefail
# Skip when the CI diff cannot affect this suite (infra/ci/suite_gate.py).
betstan_gate="$(dirname "${BASH_SOURCE[0]}")/../../ci/suite_gate.py"; betstan_gate_rc=0
[[ ! -f "$betstan_gate" ]] || python3 -I "$betstan_gate" "${BASH_SOURCE[0]}" || betstan_gate_rc=$?
[[ "$betstan_gate_rc" != 3 ]] || exit 0; [[ "$betstan_gate_rc" == 0 ]] || exit "$betstan_gate_rc"; export BETSTAN_SUITE_GATE_PASSED=1

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
# shellcheck source=../../azure/agents/live-betting-readiness-test-lib.sh
source "$ROOT_DIR/infra/azure/agents/live-betting-readiness-test-lib.sh"
SCRIPT="$ROOT_DIR/infra/oci/agents/live-betting-readiness-stan.sh"

current_images="$TEST_ROOT/oci-current-images.tsv"
create_image_provenance "$current_images" oci \
  "telemetry slip resulting moderation gamemaster event client backoffice bet auth"
run_live_betting_scenario oci-current-services "$SCRIPT" oci \
  MODE=dark IMAGE_PROVENANCE_FILE="$current_images"
assert_eq 0 "$RUN_RC" "OCI dark mode should accept the current ten services in any order"
assert_contains "$RUN_STDOUT" 'live_betting_readiness=GO' 'OCI current service set should report GO'
assert_contains "$RUN_SUMMARY_FILE" 'image_provenance_rows=10' 'OCI current service set should contain ten images'
assert_contains "$RUN_SUMMARY_FILE" 'app_deployments_verified=10/10' 'OCI current service set should verify every deployment'
assert_contains "$RUN_SUMMARY_FILE" 'mongo_clock_consistent=true' 'OCI readiness must observe the shared Mongo clock'
assert_contains "$RUN_SUMMARY_FILE" 'mongo_clock_evidence_sha256=' 'OCI readiness must bind clock evidence'
assert_contains "$RUN_QUERY_CAPTURE_DIR/mongo-clock.js" 'clockPerformance.now()' 'clock probe must use monotonic brackets'
assert_contains "$RUN_QUERY_CAPTURE_DIR/mongo-clock.js" 'runCommand({hello: 1})' 'clock probe must read the actual Mongo clock'

(
  source "$ROOT_DIR/infra/azure/agents/live-betting-readiness-lib.sh"
  export IMAGE_PROVENANCE_FILE="$current_images"
  STUB_FLAG_MISSING=1 "$TEST_BIN_DIR/kubectl" get deploy,sts > "$TEST_ROOT/deployed.json"
  "$TEST_BIN_DIR/kubectl" get pods > "$TEST_ROOT/pods.json"
  live_betting_verify_workload_inventory "$TEST_ROOT/deployed.json" "$TEST_ROOT/pods.json" "$current_images"
  STUB_POD_IMAGE_DIGEST_MISMATCH_SERVICE=client "$TEST_BIN_DIR/kubectl" get pods > "$TEST_ROOT/pods.json"
  if live_betting_verify_workload_inventory "$TEST_ROOT/deployed.json" "$TEST_ROOT/pods.json" "$current_images" \
    2>"$TEST_ROOT/wrong-client.txt"; then
    fail "disable accepted a ready client pod serving the wrong image"
  fi
  assert_contains "$TEST_ROOT/wrong-client.txt" 'gaming-client-depl has a ready pod' 'stale client proof'
)

run_live_betting_scenario oci-monitor-stale-client "$SCRIPT" oci MODE=monitor STUB_FLAG_VALUE=true \
  IMAGE_PROVENANCE_FILE="$current_images" STUB_POD_IMAGE_DIGEST_MISMATCH_SERVICE=client
assert_eq 1 "$RUN_RC" "a converged Deployment with a stale client pod must not pass rollout reconciliation"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=workload_images' 'monitor must verify the serving client digest'

run_live_betting_scenario oci-manifest-runtime-digests "$SCRIPT" oci \
  MODE=dark \
  IMAGE_PROVENANCE_FILE="$current_images" \
  STUB_POD_IMAGE_DIGEST_SOURCE=manifest
assert_eq 0 "$RUN_RC" "OCI dark mode should accept authenticated manifest runtime digests"
assert_contains "$RUN_STDOUT" 'live_betting_readiness=GO' 'OCI manifest runtime digests should report GO'
assert_contains "$RUN_SUMMARY_FILE" 'app_deployments_verified=10/10' 'OCI manifest runtime digests should verify every deployment'

run_live_betting_scenario oci-mixed-authenticated-runtime-digests "$SCRIPT" oci \
  MODE=dark \
  IMAGE_PROVENANCE_FILE="$current_images" \
  STUB_MULTI_REPLICA_SERVICE=auth \
  STUB_MIXED_AUTHENTICATED_DIGEST_SERVICE=auth
assert_eq 0 "$RUN_RC" "OCI dark mode should accept mixed authenticated digest representations"
assert_contains "$RUN_STDOUT" 'live_betting_readiness=GO' 'OCI mixed authenticated runtime digests should report GO'
assert_contains "$RUN_SUMMARY_FILE" 'app_deployments_verified=10/10' 'OCI mixed authenticated runtime digests should verify every deployment'

for image_id_format in digest scheme; do
  run_live_betting_scenario "oci-runtime-image-id-$image_id_format" "$SCRIPT" oci \
    MODE=dark \
    IMAGE_PROVENANCE_FILE="$current_images" \
    STUB_POD_IMAGE_DIGEST_SOURCE=manifest \
    STUB_POD_IMAGE_ID_FORMAT="$image_id_format"
  assert_eq 0 "$RUN_RC" "OCI dark mode should accept $image_id_format runtime image IDs"
  assert_contains "$RUN_STDOUT" 'live_betting_readiness=GO' "OCI $image_id_format runtime image IDs should report GO"
done

for image_id_format in malformed malformed-port malformed-tag; do
  run_live_betting_scenario "oci-runtime-image-id-$image_id_format" "$SCRIPT" oci \
    MODE=dark \
    IMAGE_PROVENANCE_FILE="$current_images" \
    STUB_POD_IMAGE_ID_FORMAT="$image_id_format"
  assert_eq 1 "$RUN_RC" "OCI dark mode should reject $image_id_format runtime image IDs"
  assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=workload_images' "OCI $image_id_format runtime image IDs should fail workload readiness"
  assert_contains "$RUN_SCENARIO_DIR/output/workloads-check.stderr" \
    'does not match an authenticated image digest' \
    'OCI runtime image IDs must match a supported complete format'
done

for clock_case in missing backward malformed identity-change process-change slow timeout; do
  run_live_betting_scenario "oci-clock-$clock_case" "$SCRIPT" oci \
    MODE=dark STUB_CLOCK_SCENARIO="$clock_case"
  assert_eq 1 "$RUN_RC" "OCI readiness must reject $clock_case clock evidence"
  assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=mongo_clock' 'clock failure must be explicit'
  assert_contains "$RUN_SUMMARY_FILE" 'mongo_clock_consistent=false' 'failed clock observation must not look healthy'
done

run_live_betting_scenario oci-monitor "$SCRIPT" oci \
  MODE=monitor \
  STUB_FLAG_VALUE=true \
  STUB_ACTIVE_MATCHES=5 \
  STUB_SUBMITTED_LIVE_SLIPS=9 \
  STUB_BET_PENDING_COUNT=1 \
  STUB_BET_PENDING_AGE_SECONDS=120 \
  STUB_BET_PROCESSING_COUNT=1 \
  STUB_BET_PROCESSING_AGE_SECONDS=45 \
  STUB_MODERATION_PENDING_COUNT=1 \
  STUB_MODERATION_PENDING_AGE_SECONDS=180 \
  STUB_MODERATION_PROCESSING_COUNT=1 \
  STUB_MODERATION_PROCESSING_AGE_SECONDS=60 \
  STUB_RESULTING_PENDING_COUNT=1 \
  STUB_RESULTING_PENDING_AGE_SECONDS=240 \
  STUB_RESULTING_PROCESSING_COUNT=1 \
  STUB_RESULTING_PROCESSING_AGE_SECONDS=75 \
  STUB_RESULTING_RETRY_PENDING_COUNT=1 \
  STUB_RESULTING_RETRY_PENDING_AGE_SECONDS=90 \
  STUB_RESULTING_RETRY_PROCESSING_COUNT=1 \
  STUB_RESULTING_RETRY_PROCESSING_AGE_SECONDS=60
assert_eq 0 "$RUN_RC" "OCI monitor mode should pass"
assert_contains "$RUN_SUMMARY_FILE" 'mode=monitor' 'OCI monitor summary should persist mode'
assert_contains "$RUN_SUMMARY_FILE" 'image_provenance_rows=9' 'OCI historical service set should retain nine images'
assert_contains "$RUN_SUMMARY_FILE" 'secondary_redirect_status=308' 'OCI monitor should validate redirect host'
assert_contains "$RUN_SUMMARY_FILE" 'diagnostic_event_status=200' 'OCI monitor should validate diagnostic event API'
assert_contains "$RUN_SUMMARY_FILE" 'sse_diagnostic_status=200' 'OCI monitor should validate diagnostic SSE'
assert_contains "$RUN_SUMMARY_FILE" 'topology_mode=shared' 'OCI monitor should require shared Mongo topology'
assert_contains "$RUN_SUMMARY_FILE" 'mongo_pvc_name=gaming-auth-mongo-data' 'OCI monitor should record the exact shared Mongo PVC'
assert_contains "$RUN_SUMMARY_FILE" 'mongo_pvc_phase=Bound' 'OCI monitor should require the shared Mongo PVC to be Bound'
assert_contains "$RUN_SUMMARY_FILE" 'bet_pending_bet_update_processing_count=1' 'OCI monitor should surface bet processing backlog'
assert_contains "$RUN_SUMMARY_FILE" 'moderation_parked_place_bet_processing_count=1' 'OCI monitor should surface moderation processing backlog'
assert_contains "$RUN_SUMMARY_FILE" 'resulting_pending_moderation_result_processing_count=1' 'OCI monitor should surface resulting processing backlog'
assert_contains "$RUN_SUMMARY_FILE" 'resulting_retry_record_dead_letter_count=0' 'OCI monitor should surface retry dead-letter count'
assert_contains "$RUN_SUMMARY_FILE" 'workflow_processing_count_limit=6' 'OCI monitor should surface workflow processing threshold'
assert_contains "$RUN_SUMMARY_FILE" 'overdue_unstarted_events=0' 'OCI monitor should surface overdue unstarted events'
assert_contains "$RUN_SUMMARY_FILE" 'simulation_quarantines=0' 'OCI monitor should surface simulation quarantines'
assert_contains "$RUN_QUERY_CAPTURE_DIR/mongo-active.js" 'phase: {$in: [' 'OCI active-match query should include only explicit live phases'
assert_not_contains "$RUN_QUERY_CAPTURE_DIR/mongo-active.js" '$nin' 'OCI active-match query should treat missing legacy phase as PRE_MATCH'
assert_contains "$RUN_QUERY_CAPTURE_DIR/mongo-active.js" '"simulationFailure.quarantinedAt": {$exists: true, $ne: null}' 'OCI Gamemaster query should count only persisted simulation quarantines'
assert_contains "$RUN_QUERY_CAPTURE_DIR/mongo-moderation-parked-place-bet.js" 'processing: { statuses: ["PROCESSING"], includeLegacyMissingStatus: false, primaryField: "leaseUntil", fallbackField: "" }' 'OCI moderation query should use leaseUntil for processing age'
assert_not_contains "$RUN_QUERY_CAPTURE_DIR/mongo-moderation-parked-place-bet.js" 'parkedAt' 'OCI moderation query should not reference nonexistent parkedAt fields'
assert_contains "$RUN_QUERY_CAPTURE_DIR/mongo-resulting-retry-record.js" 'deadLetter: { statuses: ["DEAD_LETTER"], includeLegacyMissingStatus: false, primaryField: "deadLetteredAt", fallbackField: "" }' 'OCI retry query should use DEAD_LETTER and deadLetteredAt for terminal age'

run_live_betting_scenario oci-legacy-phaseless-events "$SCRIPT" oci \
  MODE=rollback-drain \
  STUB_FLAG_VALUE=false \
  STUB_LEGACY_PHASELESS_EVENTS=9
assert_eq 0 "$RUN_RC" "OCI rollback drain should treat legacy events without phase as PRE_MATCH"
assert_contains "$RUN_SUMMARY_FILE" 'active_matches=0' 'legacy phase-less events should not count as active matches'

run_live_betting_scenario oci-activate "$SCRIPT" oci MODE=activate STUB_FLAG_VALUE=true STUB_ACTIVE_MATCHES=1 STUB_SUBMITTED_LIVE_SLIPS=2
assert_eq 0 "$RUN_RC" "OCI activate mode should pass"
assert_contains "$RUN_SUMMARY_FILE" 'schema_evidence_verified=true' 'OCI activate should validate schema evidence'
assert_contains "$RUN_SUMMARY_FILE" 'rollback_baseline_verified=true' 'OCI activate should validate rollback baseline'
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=none' 'OCI activate should report no failed checks'
assert_contains "$RUN_SUMMARY_FILE" 'legacy_prematch_events=1' 'OCI activate should persist prematch evidence'

deploy_provenance_fixture="$TEST_ROOT/oci-deploy-provenance.env"
cat >"$deploy_provenance_fixture" <<'EOF_PROVENANCE'
source_sha=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
source_ref=refs/heads/master
run_attempt=1
deployment_workflow=oci-production-deploy
deployment_run_id=123456
deployment_run_attempt=1
EOF_PROVENANCE
run_live_betting_scenario oci-activate-deploy-provenance "$SCRIPT" oci \
  MODE=activate \
  STUB_FLAG_VALUE=true \
  EXACT_MASTER_PROVENANCE_FILE="$deploy_provenance_fixture"
assert_eq 0 "$RUN_RC" "OCI activate mode should accept deployment-produced provenance"
assert_contains "$RUN_SUMMARY_FILE" \
  'provenance_source_sha=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' \
  'OCI activate should retain the deployment source SHA'

run_live_betting_scenario oci-legacy-topology "$SCRIPT" oci \
  MODE=monitor \
  STUB_TOPOLOGY_MODE=legacy \
  STUB_FLAG_VALUE=true
assert_eq 1 "$RUN_RC" "OCI monitor should reject legacy Mongo topology"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=topology_lock' 'legacy OCI topology should fail the topology contract'

run_live_betting_scenario oci-wrong-shared-pvc "$SCRIPT" oci \
  MODE=monitor \
  STUB_FLAG_VALUE=true \
  STUB_MONGO_PVC_NAME=gaming-bet-mongo-data
assert_eq 1 "$RUN_RC" "OCI monitor should reject a different single Mongo PVC"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=topology_lock' 'wrong shared PVC identity should fail the topology contract'

run_live_betting_scenario oci-unbound-shared-pvc "$SCRIPT" oci \
  MODE=monitor \
  STUB_FLAG_VALUE=true \
  STUB_MONGO_PVC_PHASE=Pending
assert_eq 1 "$RUN_RC" "OCI monitor should reject an unbound shared Mongo PVC"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=topology_lock' 'unbound shared PVC should fail the topology contract'

run_live_betting_scenario oci-extra-legacy-pvc "$SCRIPT" oci \
  MODE=monitor \
  STUB_FLAG_VALUE=true \
  STUB_EXTRA_MONGO_PVC=gaming-bet-mongo-data-gaming-bet-mongo-depl-0
assert_eq 1 "$RUN_RC" "OCI monitor should reject an additional legacy Mongo PVC"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=topology_lock' 'additional legacy PVC should fail the topology contract'

run_live_betting_scenario oci-missing-topology-marker "$SCRIPT" oci \
  MODE=monitor \
  STUB_FLAG_VALUE=true \
  STUB_TOPOLOGY_MISSING=1
assert_eq 1 "$RUN_RC" "OCI monitor should fail closed when the shared topology marker is missing"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=topology_lock' 'missing shared topology marker should fail the topology contract'

run_live_betting_scenario oci-completed-migration-topology "$SCRIPT" oci \
  MODE=monitor \
  STUB_FLAG_VALUE=true \
  STUB_TOPOLOGY_MISSING=1 \
  STUB_OCI_MIGRATION_EVIDENCE=valid
assert_eq 0 "$RUN_RC" "OCI monitor should accept the completed OCI migration journal as shared topology evidence"
assert_contains "$RUN_SUMMARY_FILE" 'topology_mode=shared' 'OCI migration evidence should resolve to shared topology'
assert_contains "$RUN_SUMMARY_FILE" 'topology_evidence=betstan-oci-migration-journal' 'OCI readiness should identify its migration evidence'

run_live_betting_scenario oci-invalid-migration-topology "$SCRIPT" oci \
  MODE=monitor \
  STUB_FLAG_VALUE=true \
  STUB_TOPOLOGY_MISSING=1 \
  STUB_OCI_MIGRATION_EVIDENCE=invalid
assert_eq 1 "$RUN_RC" "OCI monitor should reject incomplete OCI migration evidence"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=topology_lock' 'invalid OCI migration evidence should fail the topology contract'

run_live_betting_scenario oci-sse-hidden-buffering-header "$SCRIPT" oci \
  MODE=monitor \
  STUB_FLAG_VALUE=true \
  STUB_SSE_MODE=hidden-buffering-header
assert_eq 0 "$RUN_RC" "OCI monitor should accept a streamed heartbeat when ingress hides its control header"
assert_contains "$RUN_SUMMARY_FILE" 'sse_primary_heartbeat=1' 'OCI readiness should retain heartbeat evidence'

run_live_betting_scenario oci-sse-pair "$SCRIPT" oci MODE=monitor STUB_FLAG_VALUE=true \
  STUB_SSE_RENDEZVOUS=1 STUB_DIAGNOSTIC_SSE_RC=28
assert_eq 0 "$RUN_RC" "both SSE probes must start before either finishes"
assert_contains "$RUN_SUMMARY_FILE" 'sse_primary_heartbeat=1' 'missing public heartbeat'
assert_contains "$RUN_SUMMARY_FILE" 'sse_diagnostic_heartbeat=1' 'missing diagnostic heartbeat at observation timeout'

run_live_betting_scenario oci-sse-partial-error "$SCRIPT" oci MODE=monitor STUB_FLAG_VALUE=true \
  STUB_DIAGNOSTIC_SSE_RC=56
assert_eq 1 "$RUN_RC" "a stream transport error after a heartbeat must still fail"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=sse_contract' 'one broken stream must block readiness'
assert_contains "$RUN_SUMMARY_FILE" 'sse_primary_status=200' 'retain independent public evidence'
assert_contains "$RUN_SCENARIO_DIR/output/failures.txt" 'SSE request failed for diagnostic (curl 56)' 'preserve the transport error'

run_live_betting_scenario oci-http-error "$SCRIPT" oci MODE=monitor STUB_FLAG_VALUE=true STUB_CURL_FAILURE=current-user
assert_eq 1 "$RUN_RC" "a failed REST request must block readiness"
assert_contains "$RUN_SCENARIO_DIR/output/failures.txt" 'current-user request failed for public' 'report a failed request, not a malformed response'

run_live_betting_scenario oci-sse-buffering-enabled "$SCRIPT" oci \
  MODE=monitor \
  STUB_FLAG_VALUE=true \
  STUB_SSE_MODE=buffering-enabled
assert_eq 1 "$RUN_RC" "OCI monitor should reject an explicit buffering-enabled response"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=sse_contract' 'enabled buffering should fail the SSE contract'

run_live_betting_scenario oci-sse-heartbeat "$SCRIPT" oci MODE=monitor STUB_FLAG_VALUE=true STUB_SSE_MODE=bad-heartbeat
assert_eq 1 "$RUN_RC" "OCI monitor should fail without SSE heartbeat"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=sse_contract' 'missing SSE heartbeat should fail SSE contract'

run_live_betting_scenario oci-absent-consumer "$SCRIPT" oci \
  MODE=dark \
  STUB_DYNAMIC_QUEUE_CONSUMERS=0
assert_eq 1 "$RUN_RC" "OCI dark readiness should reject an absent live queue consumer"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=rabbitmq_queues' 'absent OCI queue consumers should fail RabbitMQ readiness'

run_live_betting_scenario oci-image-drift "$SCRIPT" oci \
  MODE=dark \
  IMAGE_PROVENANCE_FILE="$current_images" \
  STUB_WORKLOAD_IMAGE_DRIFT=auth
assert_eq 1 "$RUN_RC" "OCI dark readiness should reject exact-image drift"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=workload_images' 'OCI exact-image drift should fail workload readiness'

run_live_betting_scenario oci-redirect-failure "$SCRIPT" oci \
  MODE=dark \
  STUB_CURL_FAILURE=secondary-redirect
assert_eq 1 "$RUN_RC" "OCI dark readiness should reject redirect routing failure"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=public_hosts' 'OCI redirect failure should fail public routing readiness'

run_live_betting_scenario oci-prematch-empty "$SCRIPT" oci MODE=monitor STUB_FLAG_VALUE=true STUB_EVENT_MODE=empty
assert_eq 1 "$RUN_RC" "OCI monitor should fail on empty PRE_MATCH payload"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=legacy_prematch_api' 'empty event payload should fail prematch contract'

run_live_betting_scenario oci-retry-dead-letter "$SCRIPT" oci MODE=monitor STUB_FLAG_VALUE=true STUB_RESULTING_RETRY_DEAD_LETTER_COUNT=1 STUB_RESULTING_RETRY_DEAD_LETTER_AGE_SECONDS=45
assert_eq 1 "$RUN_RC" "OCI monitor should fail on retry dead-letter backlog"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=mongo_workflow_parking' 'retry dead-letter backlog should fail workflow parking contract'

run_live_betting_scenario oci-simulation-quarantine "$SCRIPT" oci MODE=monitor STUB_FLAG_VALUE=true STUB_SIMULATION_QUARANTINES=1
assert_eq 1 "$RUN_RC" "OCI monitor should fail on a simulation quarantine"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=mongo_counts' 'OCI simulation quarantine should fail Mongo count contract'

run_live_betting_scenario oci-overdue-unstarted "$SCRIPT" oci MODE=dark STUB_OVERDUE_UNSTARTED_EVENTS=1
assert_eq 1 "$RUN_RC" "OCI dark mode should fail on an overdue unstarted event"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=mongo_counts' 'OCI overdue unstarted event should fail Mongo count contract'

run_live_betting_scenario oci-terminal-buckets "$SCRIPT" oci \
  MODE=monitor \
  STUB_FLAG_VALUE=true \
  STUB_BET_EXHAUSTED_COUNT=1 \
  STUB_BET_EXHAUSTED_AGE_SECONDS=30 \
  STUB_RESULTING_EXHAUSTED_COUNT=1 \
  STUB_RESULTING_EXHAUSTED_AGE_SECONDS=60
assert_eq 1 "$RUN_RC" "OCI monitor should fail when non-retry terminal workflow buckets are non-zero"
assert_contains "$RUN_SUMMARY_FILE" 'failed_checks=mongo_workflow_parking' 'OCI non-retry terminal workflow buckets should fail workflow parking contract'
assert_contains "$RUN_SCENARIO_DIR/output/mongo-bet-pending-bet-update.json" '"exhausted":{"count":1,"oldestAgeSeconds":30}' 'OCI bet terminal fixture should surface exhausted counts'
assert_contains "$RUN_SCENARIO_DIR/output/mongo-resulting-pending-moderation-result.json" '"exhausted":{"count":1,"oldestAgeSeconds":60}' 'OCI resulting pending moderation terminal fixture should surface exhausted counts'

echo 'live_betting_readiness_tests=PASS stack=oci scenarios=41'
