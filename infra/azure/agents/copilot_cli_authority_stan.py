#!/usr/bin/env python3
import argparse
import base64
import contextlib
import datetime as dt
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path


REQUEST_SCHEMA = "betstan.copilot-cli-dispatch-request.v1"
NORMALIZED_SCHEMA = "betstan.copilot-cli-dispatch-normalized.v1"
INTENT_SCHEMA = "betstan.copilot-cli-dispatch-intent.v1"
PREPARED_INTENT_SCHEMA = "betstan.copilot-cli-dispatch-intent.v2"
INCIDENT_CONTINUATION_INTENT_SCHEMA = (
    "betstan.copilot-cli-dispatch-intent.v3"
)
TRANSITION_OBSERVATION_SCHEMA = "betstan.disabled-transition-observation.v2"
# Workflows admitted to the prepared disabled-workflow transition lifecycle
# (dispatcher admission, authority context/seal/discard, observer argv, and
# the semantic-evidence gate). This is a separate, frozen, exact two-entry
# map -- not UNMATERIALIZED_WORKFLOWS (which also allow-lists
# oci-capacity-acquire.yml for unrelated supersession evidence) and not the
# broader protected-operation policy inventory. Adding an entry here is a
# distinct, separately reviewed safety-policy change.
PREPARED_TRANSITION_WORKFLOWS = {
    "oci-live-data-rollout.yml": ".github/workflows/oci-live-data-rollout.yml",
    "oci-live-betting-activate.yml": ".github/workflows/oci-live-betting-activate.yml",
}
PREPARED_TTL_SECONDS = 30 * 60
# Historical 15-minute v2 seals retain their immutable cutoff.
PREPARED_ACCEPTED_TTL_SECONDS = frozenset({15 * 60, 30 * 60})
RECORD_SCHEMA_V1 = "betstan.copilot-cli-authority.v1"
RECORD_SCHEMA_V2 = "betstan.copilot-cli-authority.v2"
RECORD_SCHEMA_V3 = "betstan.copilot-cli-authority.v3"
RECORD_SCHEMA_V4 = "betstan.copilot-cli-authority.v4"
RECORD_SCHEMA_V5 = "betstan.copilot-cli-authority.v5"
RECORD_SCHEMA_V6 = "betstan.copilot-cli-authority.v6"
INCIDENT_CONTINUATION_SCHEMA = (
    "betstan.copilot-cli-incident-continuation.v1"
)
INCIDENT_EXCLUSIVITY_SCHEMA = (
    "betstan.copilot-cli-incident-continuation-exclusivity.v1"
)
INCIDENT_OPERATION = "oci-live-data-incident-restore"
INCIDENT_MANIFEST_PATH = "infra/oci/incident/manifest.json"
INCIDENT_VERIFIER_PATH = "infra/oci/scripts/incident_manifest_stan.py"
INCIDENT_CONTINUATION_INPUT_DEFAULTS = {
    "incident_continuation_run_id": "0",
    "incident_continuation_authority_sha256": "none",
    "incident_continuation_control_sha": "none",
    "incident_continuation_journal_identity_sha256": "none",
    "incident_continuation_generation": "0",
    "incident_access_cleanup_lineage_json": "[]",
}
INCIDENT_ACCESS_CLEANUP_MAX_LINEAGE = 32
# Ordinary new records retain the established v1 shape. Explicit retirement
# schemas and the manifest-bound incident continuation use their own versions.
RECORD_SCHEMA = RECORD_SCHEMA_V1
UNMATERIALIZED_EVIDENCE_SCHEMA = (
    "betstan.copilot-cli-unmaterialized-evidence.v2"
)
PREREQUISITE_REJECTION_EVIDENCE_SCHEMA = (
    "betstan.copilot-cli-prerequisite-rejection-evidence.v1"
)
ZERO_EXECUTION_EVIDENCE_SCHEMA = "betstan.copilot-cli-zero-execution-evidence.v1"
ZERO_EXECUTION_MAX_ATTEMPTS = 100
PREFLIGHT_READ_EVIDENCE_SCHEMA = "betstan.copilot-cli-preflight-read-evidence.v1"
PREFLIGHT_READ_OPERATION = "oci-live-data-resume-deploy"
JSON_MAX_BYTES = 1024 * 1024
PROVENANCE_READ_OBSERVATION_MAX_BYTES = 4 * JSON_MAX_BYTES
PROVENANCE_READ_RECORD_MAX_BYTES = PROVENANCE_READ_OBSERVATION_MAX_BYTES + JSON_MAX_BYTES
PREFLIGHT_READ_BLOBS = {
    ".github/workflows/oci-live-data-rollout.yml": "27a98e345050fefb799c706fde03d8f79e14ed6c",
    "infra/azure/agents/copilot-cli-protected-operation-policy-stan.sh": "4681e877c673294e1f70974eaa6d2be7ea526f2a",
    "infra/oci/scripts/upstream_run_binding_stan.py": "e2c82998ca820abf25f7b5255a30842253adbf55",
    "infra/oci/scripts/k3s_disk_recovery_stan.py": "6a320e73943b15fec954be2297ea5eaa729c8a11",
    "infra/oci/scripts/validate-legacy-oci-provenance.py": "240a4bf56cd8e5763f475dc3baa0250a7c1add5f",
    "infra/oci/scripts/verify-images.sh": "77ff8ecdcf9b8f86ed5be3550a3cd9f91c57a514",
    "infra/oci/scripts/lib.sh": "caabac06cc16147e12ac536112d3aa5f14d54a34",
    "infra/oci/scripts/application-registry.sh": "c97bc549688b9d04e727fbad175a6f558832c365",
    "infra/oci/scripts/validate-partial-recovery-authority-stan.sh": "bf089777892d70d13b4bcf880d7e5311e26c00b9",
}
PREFLIGHT_READ_DIAGNOSTIC_BLOBS = {
    **PREFLIGHT_READ_BLOBS,
    "infra/oci/scripts/upstream_run_binding_stan.py": "972562e235c3f3c7a6c08c88ecd97ec7bb582923",
}
PREFLIGHT_READ_ARCHIVE_BLOBS = {
    **PREFLIGHT_READ_DIAGNOSTIC_BLOBS,
    "infra/oci/scripts/upstream_run_binding_stan.py": "59dcc0ae622545e1172e2ae8fd11222cdbf2c8db",
}
PREFLIGHT_READ_PROFILES = (
    PREFLIGHT_READ_BLOBS, PREFLIGHT_READ_DIAGNOSTIC_BLOBS, PREFLIGHT_READ_ARCHIVE_BLOBS,
)
PREFLIGHT_READ_ACTIONS = (
    "actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09",
    "actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f",
)
PREFLIGHT_READ_STEPS = (
    (1, "Set up job", "success"),
    (2, "Initialize isolated OCI data paths", "success"),
    (3, "Checkout approved current master commit", "success"),
    (4, "Validate exact SHA phase and trusted upstream runs", "failure"),
    (5, "Reject competing production activity", "skipped"),
    (6, "Download exact OCI image provenance", "skipped"),
    (7, "Download exact OCI infrastructure provenance", "skipped"),
    (8, "Download exact release disk checkpoint", "skipped"),
    (9, "Download prerequisite data evidence", "skipped"),
    (10, "Download failed deploy protected baseline", "skipped"),
    (11, "Download explicitly selected recovery baseline authority", "skipped"),
    (12, "Bind historical recovery source through its exact artifact", "skipped"),
    (13, "Verify immutable release and phase provenance", "skipped"),
    (14, "Install pinned OCI CLI", "skipped"),
    (15, "Verify OKE identity", "skipped"),
    (16, "Verify k3s identity", "skipped"),
    (17, "Reconcile expired and authorize current runner IPv4", "skipped"),
    (18, "Configure kubectl from exact cluster OCID", "skipped"),
    (19, "Open ephemeral OCI Bastion access to k3s", "skipped"),
    (20, "Verify exact failed-deploy resume state", "skipped"),
    (21, "Capture and validate pre-mutation rollback baseline", "skipped"),
    (22, "Revalidate exact release disk checkpoint before lock mutation", "skipped"),
    (23, "Acquire database operation lock", "skipped"),
    (24, "Enter or re-establish live data maintenance", "skipped"),
    (25, "Demote and verify exact retained live-acceptance account", "skipped"),
    (26, "Delete exact orphaned live-acceptance slips", "skipped"),
    (27, "Execute exact-digest live data phase", "skipped"),
    (28, "Restore runtime or verify final deploy handoff", "skipped"),
    (29, "Capture post-phase runtime baseline", "skipped"),
    (30, "Require executed data-step evidence", "skipped"),
    (31, "Upload exact sanitized data evidence", "success"),
    (32, "Upload protected rollout baselines", "success"),
    (33, "Restore runtime or retain hold if final handoff packaging failed", "skipped"),
    (34, "Release database operation lock unless handed to deploy", "skipped"),
    (35, "Revoke exact runner rule", "skipped"),
    (36, "Close ephemeral OCI Bastion access", "skipped"),
    (37, "Remove isolated OCI client state", "success"),
    (74, "Post Checkout approved current master commit", "success"),
    (75, "Complete job", "success"),
)
PROVENANCE_READ_TREE = "cb1c4e6dee539065bc4b1d607dfbaf30ae578f73"
PROVENANCE_READ_BLOBS = {
    ".github/workflows/oci-live-data-rollout.yml": "e9b7c1edb311ccee646ec44d717a6834bea99672",
    "infra/azure/agents/copilot-cli-protected-operation-policy-stan.sh": "d5afe224080abecda336f1b3d190c83674835ebf",
    "infra/azure/agents/copilot_cli_authority_stan.py": "96c652787e73c6030ac84299973cf1598dbbd0a8",
    "infra/oci/scripts/upstream_run_binding_stan.py": "0a815c135d406fc63639dbea96cde5eb5edc604e",
    "infra/oci/scripts/verify-live-betting-data-evidence-stan.sh": "2efc8e665b5d0ea0ee8a069c779be4f5eb679d7b",
    "infra/oci/scripts/k3s_disk_recovery_stan.py": "a1f21fe3f3b538ec6965b353c08bbac8738a8b19",
    "infra/oci/scripts/validate-legacy-oci-provenance.py": "240a4bf56cd8e5763f475dc3baa0250a7c1add5f",
    "infra/oci/scripts/verify-images.sh": "77ff8ecdcf9b8f86ed5be3550a3cd9f91c57a514",
    "infra/oci/scripts/lib.sh": "caabac06cc16147e12ac536112d3aa5f14d54a34",
    "infra/oci/scripts/application-registry.sh": "c97bc549688b9d04e727fbad175a6f558832c365",
    "infra/oci/scripts/validate-partial-recovery-authority-stan.sh": "bf089777892d70d13b4bcf880d7e5311e26c00b9",
}
# The authority's own blob is bound to the exact retirement commit, not to
# itself or to a later reader. Other current dependencies retain fixed pins.
PROVENANCE_READ_CURRENT_BLOBS = {
    **{
        path: sha for path, sha in PROVENANCE_READ_BLOBS.items()
        if path != "infra/azure/agents/copilot_cli_authority_stan.py"
    },
    ".github/workflows/oci-live-data-rollout.yml": "d4dd686a2af7f303988bb91174b50ced3ca9e256",
    "infra/oci/scripts/upstream_run_binding_stan.py": "306bc2616742dce091b6474504c40cf553ec5323",
    "infra/oci/scripts/verify-live-betting-data-evidence-stan.sh": "ec4574ffa88978173068ddeb61826a1f6a950a37",
}
PROVENANCE_READ_ACTIONS = (
    "actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09",
    "actions/download-artifact@37930b1c2abaa49bbe596cd826c3c89aef350131",
    "actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f",
)
PROVENANCE_READ_STEPS = (
    (1, "Set up job", "success"),
    (2, "Initialize isolated OCI data paths", "success"),
    (3, "Checkout approved current master commit", "success"),
    (4, "Validate exact SHA phase and trusted upstream runs", "success"),
    (5, "Reject competing production activity", "success"),
    (6, "Download exact OCI image provenance", "success"),
    (7, "Download exact OCI infrastructure provenance", "success"),
    (8, "Download exact release disk checkpoint", "success"),
    (9, "Download prerequisite data evidence", "success"),
    (10, "Download failed deploy protected baseline", "skipped"),
    (11, "Download explicitly selected recovery baseline authority", "skipped"),
    (12, "Bind historical recovery source through its exact artifact", "skipped"),
    (13, "Verify immutable release and phase provenance", "failure"),
    (14, "Install pinned OCI CLI", "skipped"),
    (15, "Verify OKE identity", "skipped"),
    (16, "Verify k3s identity", "skipped"),
    (17, "Reconcile expired and authorize current runner IPv4", "skipped"),
    (18, "Configure kubectl from exact cluster OCID", "skipped"),
    (19, "Open ephemeral OCI Bastion access to k3s", "skipped"),
    (20, "Verify exact failed-deploy resume state", "skipped"),
    (21, "Capture and validate pre-mutation rollback baseline", "skipped"),
    (22, "Verify reader-qualified released activation state", "skipped"),
    (23, "Revalidate exact release disk checkpoint before lock mutation", "skipped"),
    (24, "Acquire database operation lock", "skipped"),
    (25, "Enter or re-establish live data maintenance", "skipped"),
    (26, "Demote and verify exact retained live-acceptance account", "skipped"),
    (27, "Delete exact orphaned live-acceptance slips", "skipped"),
    (28, "Execute exact-digest live data phase", "skipped"),
    (29, "Restore runtime or verify final deploy handoff", "skipped"),
    (30, "Capture post-phase runtime baseline", "skipped"),
    (31, "Require executed data-step evidence", "skipped"),
    (32, "Upload exact sanitized data evidence", "success"),
    (33, "Upload protected rollout baselines", "success"),
    (34, "Restore runtime or retain hold if final handoff packaging failed", "skipped"),
    (35, "Release database operation lock unless handed to deploy", "skipped"),
    (36, "Revoke exact runner rule", "skipped"),
    (37, "Close ephemeral OCI Bastion access", "skipped"),
    (38, "Remove isolated OCI client state", "success"),
    (76, "Post Checkout approved current master commit", "success"),
    (77, "Complete job", "success"),
)
PROVENANCE_READ_BASELINE_MEMBERS = {
    "SHA256SUMS", "deployments.tsv", "baseline-provenance.env", "images.tsv",
    "live-images.tsv", "migration-backup-references.tsv", "migration-journal.json",
    "migration-lock.json", "pod-images.tsv", "public-http.tsv", "queues.tsv",
    "sse.tsv", "telemetry-pre-run.env", "trusted-deploy-provenance.txt",
}
AUTHORITY_OWNER = "github-copilot-cli"
AUTHORITY_TTL_SECONDS = 24 * 60 * 60
FULL_SHA = re.compile(r"^[0-9a-f]{40}$")
OBJECT_ID = re.compile(r"^[0-9a-f]{24}$")
POSITIVE_INTEGER = re.compile(r"^[1-9][0-9]*$")
ZERO_OR_POSITIVE_INTEGER = re.compile(r"^(0|[1-9][0-9]*)$")
TEMPLATE_TOKEN = re.compile(
    r"\{(control_sha|subject_sha|target_sha|run_id|upstream_run_id|input:[A-Za-z0-9_]+)\}"
)

REQUEST_KEYS = {
    "schemaVersion",
    "repository",
    "operation",
    "controlSha",
    "subjectSha",
    "targetSha",
    "inputs",
}
NORMALIZED_KEYS = REQUEST_KEYS | {
    "dispatchInputs",
    "inputHash",
    "displayTitleTemplate",
    "subjectRelation",
    "targetRelation",
}
INTENT_KEYS = {
    "schemaVersion",
    "requestKey",
    "repository",
    "operation",
    "workflow",
    "workflowId",
    "workflowBlobSha",
    "event",
    "environment",
    "controlSha",
    "subjectSha",
    "targetSha",
    "inputs",
    "inputHash",
    "displayTitleTemplate",
    "authorityOwner",
    "createdAt",
    "expiresAt",
    "state",
    "version",
    "ownerPid",
    "captureFile",
    "dispatchStatus",
    "runId",
    "runUrl",
}
CONTINUATION_INTENT_KEYS = INTENT_KEYS | {"continuation"}
PREPARED_SEAL_KEYS = {
    "requestKey", "requestSha256", "requestFile", "inputHash", "controlSha",
    "workflowId", "workflowPath", "workflowBlobSha", "policySha256",
    "inventorySha256", "captureFile", "captureIdentity", "createdAt", "expiresAt",
    "candidates", "candidateSetSha256", "sealSha256", "ownerPid", "intentIdentitySha256",
}
RECORD_V1_KEYS = {
    "schemaVersion",
    "repository",
    "operation",
    "workflow",
    "workflowId",
    "workflowBlobSha",
    "event",
    "environment",
    "runId",
    "runUrl",
    "runAttempt",
    "displayTitle",
    "controlSha",
    "subjectSha",
    "targetSha",
    "inputs",
    "inputHash",
    "authorityOwner",
    "createdAt",
    "expiresAt",
    "state",
    "version",
    "approvals",
    "inflightApproval",
}
RETIREMENT_KEYS = {
    "reason",
    "evidenceDigest",
    "retiredAt",
    "masterShaAtRetirement",
}
RECORD_V2_KEYS = RECORD_V1_KEYS | {"retirement"}
REJECTION_KEYS = {
    "reason",
    "failureReason",
    "failureEvidenceSha256",
    "evidence",
    "evidenceDigest",
    "startedAt",
    "masterShaAtRejection",
    "recordVersion",
    "inputHash",
    "environmentId",
    "waitingJobIds",
    "runSha256",
    "jobsSha256",
    "pendingSha256",
    "approvalsSha256",
}
REJECTION_RETIREMENT_KEYS = RETIREMENT_KEYS | {
    "controlShaAtRetirement",
    "evidence",
    "runSha256",
    "jobsSha256",
    "pendingSha256",
    "approvalsSha256",
}
RECORD_V3_KEYS = RECORD_V1_KEYS | {"rejection", "retirement"}
INCIDENT_EXCLUSIVITY_KEYS = {
    "schemaVersion",
    "repository",
    "controlSha",
    "predecessorRunId",
    "observedAt",
    "result",
    "outputSha256",
}
INCIDENT_CONTINUATION_KEYS = {
    "schemaVersion",
    "generation",
    "predecessorRunId",
    "predecessorAuthoritySha256",
    "predecessorAuthorityState",
    "predecessorRunSha256",
    "predecessorConclusion",
    "predecessorControlSha",
    "predecessorInputHash",
    "predecessorWorkflowId",
    "predecessorWorkflowBlobSha",
    "manifestSha256",
    "manifestOwnerRunId",
    "journalIdentitySha256",
    "controlHandoff",
    "controlHandoffSha256",
    "exclusivity",
    "exclusivitySha256",
    "accessCleanupLineage",
    "accessCleanupLineageSha256",
    "dispatchInputs",
}
RECORD_V6_KEYS = RECORD_V1_KEYS | {"continuation"}
ZERO_EXECUTION_RETIREMENT_KEYS = RETIREMENT_KEYS | {
    "recordVersion", "policy", "intentDigest", "captureSha256",
    "secondObservationDigest", "evidence",
}
ZERO_EXECUTION_OBSERVATION_KEYS = {
    "schemaVersion", "run", "attempts", "workflow", "historicalWorkflow",
    "compare", "pending", "approvals", "artifacts",
}
PREFLIGHT_READ_RETIREMENT_KEYS = RETIREMENT_KEYS | {
    "recordVersion", "policy", "intentDigest", "captureSha256",
    "secondObservationDigest", "evidence",
}
PREFLIGHT_READ_OBSERVATION_KEYS = {
    "schemaVersion", "run", "attempts", "workflow", "historicalWorkflow",
    "compare", "pending", "approvals", "artifacts", "closure",
}
PREREQUISITE_REJECTION_SNAPSHOT_KEYS = {
    "run",
    "jobs",
    "pending",
    "approvals",
}
# Kept as an alias for callers that inspect the established v1 schema.
RECORD_KEYS = RECORD_V1_KEYS
APPROVAL_KEYS = {
    "runId",
    "operation",
    "environmentId",
    "gateKey",
    "approvedAt",
}
INFLIGHT_KEYS = {
    "runId",
    "operation",
    "environmentId",
    "gateKey",
    "claimedAt",
    "previousState",
    "reviewer",
    "approvalComment",
    "approvalCountBefore",
}
LOCK_KEYS = {
    "token",
    "ownerPid",
    "createdAt",
}

# This is intentionally an allowlist rather than policy-derived behavior. A
# stale record can be ignored only where the historical workflow is proven to
# contain the current-master mutation fence. Adding a protected workflow here
# is a safety-policy change, not an operational convenience.
UNMATERIALIZED_WORKFLOWS = {
    ".github/workflows/oci-live-data-rollout.yml": {
        "workflow": "oci-live-data-rollout.yml",
        "name": "oci-live-data-rollout",
        "runName": (
            "oci-live-data ${{ inputs.phase }} "
            "${{ inputs.approved_sha }}"
        ),
        "environment": "oci-migration",
        "job": "rollout",
        "renderedTitle": re.compile(
            r"^oci-live-data "
            r"(?:dry-run|apply-backfills|apply-slip-index|incident-restore) "
            r"[0-9a-f]{40}$"
        ),
        "mutationTokens": (
            "./infra/oci/scripts/authorize-github-runner.sh cleanup-stale",
            "./infra/oci/scripts/authorize-github-runner.sh authorize",
            "./infra/oci/scripts/configure-k3s-access.sh open",
            "./infra/azure/agents/shared-mongo-operation-lock-stan.sh acquire",
            "./infra/oci/scripts/live-data-maintenance-stan.sh enter",
            "./infra/oci/scripts/live-data-maintenance-stan.sh hold",
            "./infra/oci/scripts/cleanup-live-acceptance-slips-stan.sh",
            "./infra/oci/scripts/live-betting-data-rollout-stan.sh",
            "./infra/oci/scripts/live-data-maintenance-stan.sh restore",
            "./infra/azure/agents/shared-mongo-operation-lock-stan.sh renew",
            "./infra/azure/agents/shared-mongo-operation-lock-stan.sh release",
            "./infra/oci/scripts/revoke-github-runner.sh",
            "./infra/oci/scripts/configure-k3s-access.sh cleanup",
        ),
    },
    ".github/workflows/oci-live-betting-activate.yml": {
        "workflow": "oci-live-betting-activate.yml",
        "name": "oci-live-betting-activate",
        "runName": "oci-live-activate ${{ inputs.approved_sha }}",
        "environment": "oci-production",
        "job": "activate-and-validate",
        "renderedTitle": re.compile(r"^oci-live-activate [0-9a-f]{40}$"),
        "mutationTokens": (
            "./infra/oci/scripts/authorize-github-runner.sh cleanup-stale",
            "./infra/oci/scripts/authorize-github-runner.sh authorize",
            "./infra/oci/scripts/configure-k3s-access.sh open",
            'kubectl exec -n "$OCI_K8S_NAMESPACE"',
            "node dist/scripts/SetUserRole.js",
            "curl --fail-with-body",
            "./client/node_modules/.bin/playwright test",
            "./infra/oci/scripts/live-betting-control-stan.sh",
            "./infra/oci/scripts/cleanup-live-acceptance-slips-stan.sh",
            "./infra/oci/scripts/revoke-github-runner.sh",
            "./infra/oci/scripts/configure-k3s-access.sh cleanup",
        ),
    },
    ".github/workflows/oci-capacity-acquire.yml": {
        "workflow": "oci-capacity-acquire.yml",
        "name": "oci-capacity-acquire",
        "runName": (
            "oci-capacity-acquire "
            "${{ inputs.approved_sha || 'scheduled-master' }}"
        ),
        "environment": "oci-capacity-acquire",
        "job": "acquire",
        "renderedTitle": re.compile(
            r"^oci-capacity-acquire "
            r"(?:[0-9a-f]{40}|scheduled-master)$"
        ),
        "mutationTokens": (
            "./infra/oci/scripts/acquire-a1.sh",
        ),
    },
}
LIVE_DATA_HISTORICAL_PROFILE_BLOB = (
    "c6c113b49a36518b7b106aa1406998a4abca10a0"
)
LIVE_DATA_HISTORICAL_PROFILE_TOKENS = (
    "./infra/oci/scripts/authorize-github-runner.sh cleanup-stale",
    "./infra/oci/scripts/authorize-github-runner.sh authorize",
    "./infra/oci/scripts/configure-k3s-access.sh open",
    "./infra/azure/agents/shared-mongo-operation-lock-stan.sh acquire",
    "./infra/oci/scripts/live-data-maintenance-stan.sh enter",
    "./infra/oci/scripts/live-betting-data-rollout-stan.sh",
    "./infra/oci/scripts/live-data-maintenance-stan.sh restore",
    "./infra/azure/agents/shared-mongo-operation-lock-stan.sh renew",
    "./infra/azure/agents/shared-mongo-operation-lock-stan.sh release",
    "./infra/oci/scripts/revoke-github-runner.sh",
    "./infra/oci/scripts/configure-k3s-access.sh cleanup",
)
HISTORICAL_MUTATION_PROFILES = {
    (
        ".github/workflows/oci-live-data-rollout.yml",
        LIVE_DATA_HISTORICAL_PROFILE_BLOB,
    ): LIVE_DATA_HISTORICAL_PROFILE_TOKENS,
}
CURRENT_MASTER_GUARD_LINES = (
    '[ "$SOURCE_SHA" = "$GITHUB_SHA" ]',
    "git fetch --quiet origin master:refs/remotes/origin/master",
    '[ "$SOURCE_SHA" = "$(git rev-parse origin/master)" ]',
)


def fail(message):
    raise SystemExit(message)


def duplicate_safe_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            fail(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def load_json_text(text, label):
    try:
        return json.loads(text, object_pairs_hook=duplicate_safe_object)
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        fail(f"{label} is not valid JSON: {error}")


def recover_atomic_create_link(candidate, metadata):
    if metadata.st_nlink != 2:
        return metadata
    prefix = f".{candidate.name}."
    matches = []
    for sibling in candidate.parent.iterdir():
        if not sibling.name.startswith(prefix):
            continue
        sibling_metadata = sibling.lstat()
        if (
            stat.S_ISREG(sibling_metadata.st_mode)
            and not sibling.is_symlink()
            and sibling_metadata.st_uid == os.getuid()
            and sibling_metadata.st_dev == metadata.st_dev
            and sibling_metadata.st_ino == metadata.st_ino
            and stat.S_IMODE(sibling_metadata.st_mode) == 0o600
        ):
            matches.append(sibling)
    if len(matches) != 1:
        return metadata
    matches[0].unlink()
    directory_fd = os.open(candidate.parent, os.O_RDONLY)
    try:
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)
    return candidate.lstat()


def load_json_file(
    path,
    label,
    *,
    private=False,
    exact_mode=None,
    recover_atomic_link=False,
    max_bytes=JSON_MAX_BYTES,
    provenance_read_record=False,
):
    candidate = Path(path)
    if not candidate.is_absolute():
        fail(f"{label} path must be absolute")
    try:
        metadata = candidate.lstat()
    except FileNotFoundError:
        fail(f"{label} does not exist")
    if not stat.S_ISREG(metadata.st_mode) or candidate.is_symlink():
        fail(f"{label} must be a regular non-symlink file")
    if metadata.st_uid != os.getuid():
        fail(f"{label} must be owned by the current user")
    if recover_atomic_link:
        metadata = recover_atomic_create_link(candidate, metadata)
    if metadata.st_nlink != 1:
        fail(f"{label} must not have hard links")
    mode = stat.S_IMODE(metadata.st_mode)
    if exact_mode is not None and mode != exact_mode:
        fail(f"{label} must have mode {exact_mode:04o}")
    if private and mode & 0o077:
        fail(f"{label} must not be group- or world-accessible")
    limit = PROVENANCE_READ_RECORD_MAX_BYTES if provenance_read_record else max_bytes
    if metadata.st_size > limit:
        fail(f"{label} is too large")
    try:
        with candidate.open("rb") as stream:
            raw = stream.read(limit + 1)
        if len(raw) > limit:
            fail(f"{label} is too large")
        text = raw.decode("utf-8")
    except UnicodeDecodeError as error:
        fail(f"{label} must be UTF-8: {error}")
    value = load_json_text(text, label)
    if provenance_read_record and len(raw) > JSON_MAX_BYTES and (
        not isinstance(value, dict)
        or value.get("schemaVersion") != RECORD_SCHEMA_V5
        or value.get("state") != "retired"
        or value.get("operation") != PREFLIGHT_READ_OPERATION
        or value.get("workflow") != "oci-live-data-rollout.yml"
        or value.get("workflowBlobSha") != PROVENANCE_READ_BLOBS[
            ".github/workflows/oci-live-data-rollout.yml"
        ]
    ):
        fail(f"{label} is too large")
    return value


def canonical_json(value):
    return json.dumps(
        value,
        ensure_ascii=True,
        sort_keys=True,
        separators=(",", ":"),
    )


def canonical_input_hash(inputs):
    return hashlib.sha256(canonical_json(inputs).encode("utf-8")).hexdigest()


def evidence_digest(value):
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def prerequisite_rejection_digest(
    repository,
    current_master,
    input_hash,
    run_id,
    record_version,
    failure_reason,
    failure_evidence_sha256,
    evidence,
):
    return evidence_digest(
        {
            "schemaVersion": PREREQUISITE_REJECTION_EVIDENCE_SCHEMA,
            "phase": "pre-cancel",
            "repository": repository,
            "currentMaster": current_master,
            "authorityRecord": {
                "inputHash": input_hash,
                "runId": run_id,
                "version": record_version,
            },
            "failureReason": failure_reason,
            "failureEvidenceSha256": failure_evidence_sha256,
            **evidence,
        }
    )


def prerequisite_rejection_retirement_digest(
    repository,
    control_sha,
    live_master,
    rejection_evidence_digest,
    evidence,
):
    return evidence_digest(
        {
            "schemaVersion": PREREQUISITE_REJECTION_EVIDENCE_SCHEMA,
            "phase": "terminal",
            "repository": repository,
            "controlSha": control_sha,
            "currentMaster": live_master,
            "rejectionEvidenceDigest": rejection_evidence_digest,
            **evidence,
        }
    )


def workflow_dispatch_inputs(inputs):
    return {
        name: (
            str(value).lower()
            if isinstance(value, bool)
            else value
        )
        for name, value in inputs.items()
    }


def parse_utc(value, label):
    if not isinstance(value, str):
        fail(f"{label} must be a timestamp")
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        fail(f"{label} must be an ISO-8601 timestamp")
    if parsed.tzinfo is None:
        fail(f"{label} must include a timezone")
    return parsed.astimezone(dt.timezone.utc)


def utc_now():
    return dt.datetime.now(dt.timezone.utc)


def utc_text(value):
    return value.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def incident_lineage_inputs(inputs):
    if not isinstance(inputs, dict):
        fail("incident continuation inputs are invalid")
    return {
        key: value
        for key, value in inputs.items()
        if key != "approved_sha"
        and key not in INCIDENT_CONTINUATION_INPUT_DEFAULTS
    }


def validate_control_handoff_proof(proof):
    expected_keys = {
        "schemaVersion",
        "fromControlSha",
        "toControlSha",
        "relation",
        "manifestSha256",
        "journalIdentity",
        "journalIdentitySha256",
        "imageInputs",
        "proofSha256",
    }
    if not isinstance(proof, dict) or set(proof) != expected_keys:
        fail("incident continuation control handoff schema is invalid")
    if (
        proof["schemaVersion"]
        != "betstan.oci-live-data-incident-control-handoff.v1"
        or not FULL_SHA.fullmatch(proof["fromControlSha"])
        or not FULL_SHA.fullmatch(proof["toControlSha"])
        or proof["relation"] not in {"same", "descendant"}
        or proof["relation"]
        != (
            "same"
            if proof["fromControlSha"] == proof["toControlSha"]
            else "descendant"
        )
        or not re.fullmatch(r"[0-9a-f]{64}", proof["manifestSha256"])
        or not re.fullmatch(
            r"[0-9a-f]{64}", proof["journalIdentitySha256"]
        )
        or proof["imageInputs"] != "unchanged"
    ):
        fail("incident continuation control handoff is invalid")
    identity = proof["journalIdentity"]
    if not isinstance(identity, dict) or set(identity) != {
        "schemaVersion",
        "namespace",
        "name",
        "operationId",
        "ownerRunId",
        "manifestSha256",
    }:
        fail("incident continuation journal identity schema is invalid")
    if (
        identity["schemaVersion"]
        != "betstan.oci-live-data-incident-restore-state.v1"
        or identity["namespace"] != "betstan-oci"
        or identity["name"] != "gaming-oci-live-data-incident-restore"
        or identity["operationId"] != "live-data-incident-restore"
        or not POSITIVE_INTEGER.fullmatch(str(identity["ownerRunId"]))
        or identity["manifestSha256"] != proof["manifestSha256"]
        or evidence_digest(identity) != proof["journalIdentitySha256"]
    ):
        fail("incident continuation journal identity is invalid")
    if proof["proofSha256"] != evidence_digest(
        {
            key: value
            for key, value in proof.items()
            if key != "proofSha256"
        }
    ):
        fail("incident continuation control handoff digest is invalid")
    return proof


def validate_incident_exclusivity(proof):
    if not isinstance(proof, dict) or set(proof) != INCIDENT_EXCLUSIVITY_KEYS:
        fail("incident continuation exclusivity schema is invalid")
    if (
        proof["schemaVersion"] != INCIDENT_EXCLUSIVITY_SCHEMA
        or not isinstance(proof["repository"], str)
        or not proof["repository"]
        or not FULL_SHA.fullmatch(proof["controlSha"])
        or not POSITIVE_INTEGER.fullmatch(str(proof["predecessorRunId"]))
        or proof["result"] != "production_run_exclusivity=PASS"
        or not re.fullmatch(r"[0-9a-f]{64}", proof["outputSha256"])
        or proof["outputSha256"]
        != hashlib.sha256(
            (proof["result"] + "\n").encode("utf-8")
        ).hexdigest()
    ):
        fail("incident continuation exclusivity proof is invalid")
    parse_utc(proof["observedAt"], "incident continuation exclusivity time")
    return proof


def validate_incident_access_cleanup_lineage(
    value,
    *,
    generation,
    predecessor_run_id=None,
    predecessor_control_sha=None,
    predecessor_authority_sha256=None,
):
    if not isinstance(value, list):
        fail("incident access-cleanup lineage must be an array")
    if len(value) > INCIDENT_ACCESS_CLEANUP_MAX_LINEAGE:
        fail("incident access-cleanup lineage exceeds its fixed bound")
    if len(value) != generation:
        fail("incident access-cleanup lineage length must match generation")
    normalized = []
    seen_runs = set()
    for expected_generation, item in enumerate(value):
        if not isinstance(item, dict) or set(item) != {
            "runId",
            "controlSha",
            "authorityGeneration",
            "authoritySha256",
        }:
            fail("incident access-cleanup lineage entry shape is invalid")
        run_id = item["runId"]
        control_sha = item["controlSha"]
        authority_generation = item["authorityGeneration"]
        authority_sha256 = item["authoritySha256"]
        if (
            not POSITIVE_INTEGER.fullmatch(str(run_id))
            or not FULL_SHA.fullmatch(str(control_sha))
            or not ZERO_OR_POSITIVE_INTEGER.fullmatch(
                str(authority_generation)
            )
            or not re.fullmatch(r"[0-9a-f]{64}", str(authority_sha256))
            or int(authority_generation) != expected_generation
        ):
            fail("incident access-cleanup lineage entry is invalid")
        run_id = int(run_id)
        if run_id in seen_runs:
            fail("incident access-cleanup lineage run IDs must be unique")
        seen_runs.add(run_id)
        normalized.append(
            {
                "runId": run_id,
                "controlSha": control_sha,
                "authorityGeneration": int(authority_generation),
                "authoritySha256": authority_sha256,
            }
        )
    if generation:
        last = normalized[-1]
        if (
            last["runId"] != predecessor_run_id
            or last["controlSha"] != predecessor_control_sha
            or last["authoritySha256"] != predecessor_authority_sha256
        ):
            fail(
                "incident access-cleanup lineage does not bind the exact "
                "predecessor authority"
            )
    return normalized


def build_incident_access_cleanup_lineage(
    predecessor, *, lineage_predecessors=None
):
    if lineage_predecessors and len(lineage_predecessors) > 1:
        if (
            lineage_predecessors[-1] != predecessor
            or any(
                record["schemaVersion"] != RECORD_SCHEMA_V1
                for record in lineage_predecessors
            )
        ):
            fail("incident legacy continuation lineage is invalid")
        return [
            {
                "runId": int(record["runId"]),
                "controlSha": record["controlSha"],
                "authorityGeneration": generation,
                "authoritySha256": evidence_digest(record),
            }
            for generation, record in enumerate(lineage_predecessors)
        ]
    if predecessor.get("schemaVersion") == RECORD_SCHEMA_V6:
        predecessor_continuation = predecessor.get("continuation")
        if not isinstance(predecessor_continuation, dict):
            fail("incident predecessor continuation is missing")
        predecessor_generation = int(
            predecessor_continuation.get("generation", -1)
        )
        inherited = validate_incident_access_cleanup_lineage(
            predecessor_continuation.get("accessCleanupLineage"),
            generation=predecessor_generation,
            predecessor_run_id=int(
                predecessor_continuation.get("predecessorRunId", 0)
            ),
            predecessor_control_sha=predecessor_continuation.get(
                "predecessorControlSha"
            ),
            predecessor_authority_sha256=predecessor_continuation.get(
                "predecessorAuthoritySha256"
            ),
        )
        authority_generation = predecessor_generation
    else:
        inherited = []
        authority_generation = 0
    if len(inherited) >= INCIDENT_ACCESS_CLEANUP_MAX_LINEAGE:
        fail("incident access-cleanup lineage cannot exceed its fixed bound")
    return [
        *inherited,
        {
            "runId": int(predecessor["runId"]),
            "controlSha": predecessor["controlSha"],
            "authorityGeneration": authority_generation,
            "authoritySha256": evidence_digest(predecessor),
        },
    ]


def validate_collapsed_legacy_incident_lineage(
    directory, record, predecessor, continuation, stack
):
    lineage = continuation["accessCleanupLineage"]
    if (
        predecessor["schemaVersion"] != RECORD_SCHEMA_V1
        or len(lineage) <= 1
        or continuation["generation"] != len(lineage)
        or lineage[-1]["runId"] != int(predecessor["runId"])
    ):
        return None
    authorities = [
        load_record(directory, item["runId"], _stack=stack)
        for item in lineage
    ]
    if (
        authorities[-1] != predecessor
        or len({authority["controlSha"] for authority in authorities})
        != len(authorities)
        or any(
            authority["schemaVersion"] != RECORD_SCHEMA_V1
            or authority["operation"] != INCIDENT_OPERATION
            or authority["state"] != "consumed"
            or authority["runAttempt"] != 1
            or authority["inflightApproval"] is not None
            or authority["repository"] != record["repository"]
            or authority["workflow"] != record["workflow"]
            or authority["event"] != record["event"]
            or authority["environment"] != record["environment"]
            or incident_lineage_inputs(authority["inputs"])
            != incident_lineage_inputs(record["inputs"])
            or not any(
                receipt["operation"] == INCIDENT_OPERATION
                and str(receipt["runId"]) == str(authority["runId"])
                for receipt in authority["approvals"]
            )
            for authority in authorities
        )
        or any(
            int(earlier["runId"]) >= int(later["runId"])
            for earlier, later in zip(authorities, authorities[1:])
        )
    ):
        fail("incident collapsed legacy authority lineage differs")
    expected = [
        {
            "runId": int(authority["runId"]),
            "controlSha": authority["controlSha"],
            "authorityGeneration": generation,
            "authoritySha256": evidence_digest(authority),
        }
        for generation, authority in enumerate(authorities)
    ]
    if lineage != expected:
        fail("incident collapsed legacy access-cleanup lineage differs")
    return expected


def validate_incident_continuation_shape(continuation):
    if (
        not isinstance(continuation, dict)
        or set(continuation) != INCIDENT_CONTINUATION_KEYS
    ):
        fail("incident continuation authority schema is invalid")
    if (
        continuation["schemaVersion"] != INCIDENT_CONTINUATION_SCHEMA
        or not POSITIVE_INTEGER.fullmatch(str(continuation["generation"]))
        or not POSITIVE_INTEGER.fullmatch(
            str(continuation["predecessorRunId"])
        )
        or not re.fullmatch(
            r"[0-9a-f]{64}",
            continuation["predecessorAuthoritySha256"],
        )
        or continuation["predecessorAuthorityState"]
        not in {"issued", "consumed"}
        or not re.fullmatch(
            r"[0-9a-f]{64}", continuation["predecessorRunSha256"]
        )
        or continuation["predecessorConclusion"]
        not in {"failure", "cancelled"}
        or not FULL_SHA.fullmatch(
            continuation["predecessorControlSha"]
        )
        or not re.fullmatch(
            r"[0-9a-f]{64}", continuation["predecessorInputHash"]
        )
        or not POSITIVE_INTEGER.fullmatch(
            str(continuation["predecessorWorkflowId"])
        )
        or not FULL_SHA.fullmatch(
            continuation["predecessorWorkflowBlobSha"]
        )
        or not re.fullmatch(
            r"[0-9a-f]{64}", continuation["manifestSha256"]
        )
        or not POSITIVE_INTEGER.fullmatch(
            str(continuation["manifestOwnerRunId"])
        )
        or not re.fullmatch(
            r"[0-9a-f]{64}", continuation["journalIdentitySha256"]
        )
        or not re.fullmatch(
            r"[0-9a-f]{64}", continuation["controlHandoffSha256"]
        )
        or not re.fullmatch(
            r"[0-9a-f]{64}", continuation["exclusivitySha256"]
        )
        or not re.fullmatch(
            r"[0-9a-f]{64}",
            continuation["accessCleanupLineageSha256"],
        )
    ):
        fail("incident continuation authority values are invalid")
    handoff = validate_control_handoff_proof(
        continuation["controlHandoff"]
    )
    exclusivity = validate_incident_exclusivity(
        continuation["exclusivity"]
    )
    access_cleanup_lineage = validate_incident_access_cleanup_lineage(
        continuation["accessCleanupLineage"],
        generation=int(continuation["generation"]),
        predecessor_run_id=int(continuation["predecessorRunId"]),
        predecessor_control_sha=continuation["predecessorControlSha"],
        predecessor_authority_sha256=continuation[
            "predecessorAuthoritySha256"
        ],
    )
    if (
        continuation["controlHandoffSha256"] != evidence_digest(handoff)
        or continuation["exclusivitySha256"] != evidence_digest(exclusivity)
        or handoff["fromControlSha"]
        != continuation["predecessorControlSha"]
        or handoff["manifestSha256"] != continuation["manifestSha256"]
        or handoff["journalIdentitySha256"]
        != continuation["journalIdentitySha256"]
        or handoff["journalIdentity"]["ownerRunId"]
        != continuation["manifestOwnerRunId"]
        or str(exclusivity["predecessorRunId"])
        != str(continuation["predecessorRunId"])
        or continuation["accessCleanupLineageSha256"]
        != evidence_digest(access_cleanup_lineage)
    ):
        fail("incident continuation authority bindings differ")
    dispatch_inputs = continuation["dispatchInputs"]
    if (
        not isinstance(dispatch_inputs, dict)
        or set(dispatch_inputs) != set(INCIDENT_CONTINUATION_INPUT_DEFAULTS)
    ):
        fail("incident continuation dispatch inputs are invalid")
    expected_inputs = {
        "incident_continuation_run_id": str(
            continuation["predecessorRunId"]
        ),
        "incident_continuation_authority_sha256": continuation[
            "predecessorAuthoritySha256"
        ],
        "incident_continuation_control_sha": continuation[
            "predecessorControlSha"
        ],
        "incident_continuation_journal_identity_sha256": continuation[
            "journalIdentitySha256"
        ],
        "incident_continuation_generation": str(
            continuation["generation"]
        ),
        "incident_access_cleanup_lineage_json": json.dumps(
            access_cleanup_lineage,
            sort_keys=True,
            separators=(",", ":"),
        ),
    }
    if dispatch_inputs != expected_inputs:
        fail("incident continuation dispatch input binding differs")
    return continuation


def effective_dispatch_inputs(record):
    inputs = workflow_dispatch_inputs(record["inputs"])
    continuation = record.get("continuation")
    if continuation is not None:
        validate_incident_continuation_shape(continuation)
        inputs.update(continuation["dispatchInputs"])
    return inputs


def resolved_inside(path, parent):
    path_value = Path(path).resolve()
    parent_value = Path(parent).resolve()
    return path_value == parent_value or parent_value in path_value.parents


def require_outside_repo(path, repo_root, label):
    if resolved_inside(path, repo_root):
        fail(f"{label} must be outside the repository worktree")


def ensure_authority_dir(path, repo_root, *, create):
    directory = Path(path)
    if not directory.is_absolute():
        fail("authority directory must be absolute")
    require_outside_repo(directory, repo_root, "authority directory")
    if not directory.exists():
        if not create:
            fail("authority directory does not exist")
        directory.mkdir(mode=0o700, parents=True)
        directory.chmod(0o700)
    metadata = directory.lstat()
    if not stat.S_ISDIR(metadata.st_mode) or directory.is_symlink():
        fail("authority directory must be a non-symlink directory")
    if metadata.st_uid != os.getuid():
        fail("authority directory must be owned by the current user")
    if stat.S_IMODE(metadata.st_mode) != 0o700:
        fail("authority directory must have mode 0700")
    return directory


@contextlib.contextmanager
def repository_claim_lock(directory, *, nonblocking=False):
    path = directory / ".repository-claim.lock"
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_CLOEXEC", 0)
    flags |= getattr(os, "O_NOFOLLOW", 0)
    try:
        descriptor = os.open(path, flags, 0o600)
    except OSError as error:
        fail(f"unable to open repository claim lock: {error}")
    try:
        metadata = os.fstat(descriptor)
        if (
            not stat.S_ISREG(metadata.st_mode)
            or metadata.st_uid != os.getuid()
            or metadata.st_nlink != 1
            or stat.S_IMODE(metadata.st_mode) != 0o600
        ):
            fail("repository claim lock has unsafe metadata")
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0))
        except BlockingIOError:
            fail("repository claim lock is busy; recollect fresh transition evidence")
        yield
    finally:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_UN)
        finally:
            os.close(descriptor)


def atomic_create(path, value):
    path = Path(path)
    if path.exists() or path.is_symlink():
        fail(f"refusing to overwrite existing file: {path.name}")
    descriptor, temporary_name = tempfile.mkstemp(
        dir=str(path.parent),
        prefix=f".{path.name}.",
    )
    temporary = Path(temporary_name)
    try:
        os.fchmod(descriptor, 0o600)
        payload = (canonical_json(value) + "\n").encode("utf-8")
        with os.fdopen(descriptor, "wb", closefd=True) as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.link(temporary, path)
        temporary.unlink()
        directory_fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    except BaseException:
        try:
            os.close(descriptor)
        except OSError:
            pass
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass
        raise


def atomic_replace(path, value):
    path = Path(path)
    descriptor, temporary_name = tempfile.mkstemp(
        dir=str(path.parent),
        prefix=f".{path.name}.",
    )
    temporary = Path(temporary_name)
    try:
        os.fchmod(descriptor, 0o600)
        payload = (canonical_json(value) + "\n").encode("utf-8")
        with os.fdopen(descriptor, "wb", closefd=True) as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        directory_fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    except BaseException:
        try:
            os.close(descriptor)
        except OSError:
            pass
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass
        raise


def write_private_json(path, value, repo_root):
    output = Path(path)
    if not output.is_absolute():
        fail("output path must be absolute")
    require_outside_repo(output, repo_root, "normalized request")
    output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if output.exists() or output.is_symlink():
        fail("normalized request output already exists")
    atomic_create(output, value)


def validate_policy(policy):
    if not isinstance(policy, dict):
        fail("policy must be an object")
    required = {
        "operation",
        "workflow",
        "event",
        "environment",
        "authority",
        "approvalWorkflowState",
        "titleTemplate",
        "inputNames",
        "fixedInputs",
        "booleanInputs",
        "allowEmptyInputs",
        "positiveIntegerInputs",
        "zeroOrPositiveIntegerInputs",
        "optionalPositiveIntegerInputs",
        "fullShaInputs",
        "objectIdOrLiterals",
        "inputPatterns",
        "inputTemplates",
        "forbiddenInputValues",
        "subjectInput",
        "subjectRelation",
        "targetInput",
        "targetRelation",
        "upstreamWorkflow",
        "upstreamEvent",
        "upstreamConclusion",
        "upstreamOperations",
        "requiresConsumedUpstream",
        "upstreamRunBindings",
        "derivedOperations",
    }
    if set(policy) != required:
        fail("policy has an unexpected schema")
    if policy["approvalWorkflowState"] not in {
        "active",
        "disabled_manually",
    }:
        fail("policy approval workflow state is invalid")
    return policy


def validate_template_syntax(template, label):
    if not isinstance(template, str) or not template:
        fail(f"{label} must be a non-empty string")
    remainder = TEMPLATE_TOKEN.sub("", template)
    if "{" in remainder or "}" in remainder:
        fail(f"{label} has an unsupported placeholder")


def render_template(template, request, *, run_id=None, upstream_run_id=None):
    validate_template_syntax(template, "template")

    def replacement(match):
        token = match.group(1)
        if token == "control_sha":
            return request["controlSha"]
        if token == "subject_sha":
            return request["subjectSha"] or ""
        if token == "target_sha":
            return request["targetSha"] or ""
        if token == "run_id":
            if run_id is None:
                fail("template requires a run ID")
            return str(run_id)
        if token == "upstream_run_id":
            if upstream_run_id is None:
                fail("template requires an upstream run ID")
            return str(upstream_run_id)
        input_name = token.split(":", 1)[1]
        if input_name not in request["inputs"]:
            fail(f"template references unknown input: {input_name}")
        value = request["inputs"][input_name]
        if not isinstance(value, (str, bool)):
            fail(f"template input is not scalar: {input_name}")
        return str(value).lower() if isinstance(value, bool) else value

    return TEMPLATE_TOKEN.sub(replacement, template)


def validate_scalar_string(value, label, *, allow_empty):
    if not isinstance(value, str):
        fail(f"{label} must be a string")
    if not allow_empty and value == "":
        fail(f"{label} must not be empty")
    if len(value.encode("utf-8")) > 32768:
        fail(f"{label} is too large")
    if any(ord(character) < 0x20 or ord(character) == 0x7F for character in value):
        fail(f"{label} contains a control character")


def validate_request_data(request, policy, repository, current_master):
    policy = validate_policy(policy)
    if not isinstance(request, dict) or set(request) != REQUEST_KEYS:
        fail("request has an unexpected schema")
    if request["schemaVersion"] != REQUEST_SCHEMA:
        fail("request schema version is unsupported")
    if request["repository"] != repository:
        fail("request repository does not match the current repository")
    if request["operation"] != policy["operation"]:
        fail("request operation does not match policy")
    if policy["authority"] != "dispatch-record":
        fail("operation is not directly dispatchable")
    if request["controlSha"] != current_master or not FULL_SHA.fullmatch(
        request["controlSha"]
    ):
        fail("request control SHA must equal current master")
    if request["subjectSha"] is not None and not FULL_SHA.fullmatch(
        request["subjectSha"]
    ):
        fail("request subject SHA must be null or a full lowercase SHA")
    if request["targetSha"] is not None and not FULL_SHA.fullmatch(
        request["targetSha"]
    ):
        fail("request target SHA must be null or a full lowercase SHA")

    inputs = request["inputs"]
    if not isinstance(inputs, dict):
        fail("request inputs must be an object")
    if set(inputs) != set(policy["inputNames"]):
        fail("request input names do not exactly match policy")

    boolean_inputs = set(policy["booleanInputs"])
    allow_empty = set(policy["allowEmptyInputs"])
    for name in policy["inputNames"]:
        value = inputs[name]
        if name in boolean_inputs:
            if not isinstance(value, bool):
                fail(f"input {name} must be a boolean")
        else:
            validate_scalar_string(
                value,
                f"input {name}",
                allow_empty=name in allow_empty,
            )

    for name, value in policy["fixedInputs"].items():
        if inputs[name] != value:
            fail(f"input {name} does not match the fixed policy value")
    for name in policy["positiveIntegerInputs"]:
        if not isinstance(inputs[name], str) or not POSITIVE_INTEGER.fullmatch(
            inputs[name]
        ):
            fail(f"input {name} must be a positive integer")
    for name in policy["zeroOrPositiveIntegerInputs"]:
        if not isinstance(inputs[name], str) or not ZERO_OR_POSITIVE_INTEGER.fullmatch(
            inputs[name]
        ):
            fail(f"input {name} must be zero or a positive integer")
    for name in policy["optionalPositiveIntegerInputs"]:
        value = inputs[name]
        if value != "" and (
            not isinstance(value, str) or not POSITIVE_INTEGER.fullmatch(value)
        ):
            fail(f"input {name} must be empty or a positive integer")
    for name in policy["fullShaInputs"]:
        if not isinstance(inputs[name], str) or not FULL_SHA.fullmatch(inputs[name]):
            fail(f"input {name} must be a full lowercase SHA")
    for name, literals in policy["objectIdOrLiterals"].items():
        value = inputs[name]
        if value not in literals and (
            not isinstance(value, str) or not OBJECT_ID.fullmatch(value)
        ):
            fail(f"input {name} must be a Mongo ObjectId or approved literal")
    for name, pattern in policy["inputPatterns"].items():
        value = inputs[name]
        if not isinstance(value, str) or re.fullmatch(pattern, value) is None:
            fail(f"input {name} does not match policy")
    for name, template in policy["inputTemplates"].items():
        expected = render_template(template, request)
        if inputs[name] != expected:
            fail(f"input {name} does not match its policy-bound template")
    for name, forbidden_values in policy["forbiddenInputValues"].items():
        if inputs[name] in forbidden_values:
            fail(f"input {name} uses a forbidden value")

    subject_input = policy["subjectInput"]
    if subject_input is None:
        if request["subjectSha"] is not None:
            fail("request subject SHA is not applicable to this operation")
    elif request["subjectSha"] is None or inputs[subject_input] != request["subjectSha"]:
        fail("request subject SHA does not match the policy input")

    target_input = policy["targetInput"]
    if target_input is None:
        if request["targetSha"] is not None:
            fail("request target SHA is not applicable to this operation")
    elif request["targetSha"] is None or inputs[target_input] != request["targetSha"]:
        fail("request target SHA does not match the policy input")

    if policy["subjectRelation"] == "current":
        if request["subjectSha"] != request["controlSha"]:
            fail("request subject SHA must equal current master")
    elif policy["subjectRelation"] not in {"none", "ancestor", "ancestor-or-current"}:
        fail("policy has an unsupported subject relation")
    if policy["targetRelation"] not in {"none", "ancestor", "ancestor-or-current"}:
        fail("policy has an unsupported target relation")

    validate_template_syntax(policy["titleTemplate"], "display title template")
    dispatch_inputs = workflow_dispatch_inputs(inputs)
    return {
        **request,
        "dispatchInputs": dispatch_inputs,
        "inputHash": canonical_input_hash(dispatch_inputs),
        "displayTitleTemplate": policy["titleTemplate"],
        "subjectRelation": policy["subjectRelation"],
        "targetRelation": policy["targetRelation"],
        "schemaVersion": NORMALIZED_SCHEMA,
    }


def load_normalized(path, policy, repository, current_master):
    normalized = load_json_file(path, "normalized request", private=True)
    if not isinstance(normalized, dict) or set(normalized) != NORMALIZED_KEYS:
        fail("normalized request has an unexpected schema")
    if normalized["schemaVersion"] != NORMALIZED_SCHEMA:
        fail("normalized request schema version is unsupported")
    request = {key: normalized[key] for key in REQUEST_KEYS}
    request["schemaVersion"] = REQUEST_SCHEMA
    expected = validate_request_data(request, policy, repository, current_master)
    if normalized != expected:
        fail("normalized request does not match canonical policy validation")
    return normalized


def record_path(directory, run_id):
    if not POSITIVE_INTEGER.fullmatch(str(run_id)):
        fail("run ID must be a positive integer")
    return directory / f"{run_id}.json"


def request_key(normalized):
    identity = {
        "repository": normalized["repository"],
        "operation": normalized["operation"],
        "controlSha": normalized["controlSha"],
        "inputHash": normalized["inputHash"],
    }
    return hashlib.sha256(canonical_json(identity).encode("utf-8")).hexdigest()


def intent_path(directory, key):
    if not re.fullmatch(r"[0-9a-f]{64}", key):
        fail("request key must be a lowercase SHA-256")
    return directory / f"request-{key}.json"


def durable_unlink(path):
    candidate = Path(path)
    candidate.unlink()
    directory_fd = os.open(candidate.parent, os.O_RDONLY)
    try:
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)


def create_private_file(path):
    candidate = Path(path)
    descriptor = os.open(
        candidate,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL,
        0o600,
    )
    try:
        os.fchmod(descriptor, 0o600)
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
    directory_fd = os.open(candidate.parent, os.O_RDONLY)
    try:
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)


def require_private_capture(path):
    candidate = Path(path)
    metadata = candidate.lstat()
    if (
        not stat.S_ISREG(metadata.st_mode)
        or candidate.is_symlink()
        or metadata.st_uid != os.getuid()
        or metadata.st_nlink != 1
        or stat.S_IMODE(metadata.st_mode) != 0o600
    ):
        fail("dispatch capture is unsafe")
    return metadata


def fsync_private_capture(path):
    candidate = Path(path)
    metadata = require_private_capture(candidate)
    flags = os.O_RDONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    descriptor = os.open(candidate, flags)
    try:
        observed = os.fstat(descriptor)
        if (
            observed.st_dev != metadata.st_dev
            or observed.st_ino != metadata.st_ino
            or not stat.S_ISREG(observed.st_mode)
        ):
            fail("dispatch capture changed before persistence")
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def file_identity(path):
    metadata = require_private_capture(path)
    return {
        "device": metadata.st_dev,
        "inode": metadata.st_ino,
        "size": metadata.st_size,
        "mtimeNs": metadata.st_mtime_ns,
        "ctimeNs": metadata.st_ctime_ns,
    }


def same_persisted_generation(observed, sealed):
    # st_dev is not persistent: macOS renumbers APFS devices across reboots.
    # Persisted seals bind the inode inside the fixed private authority
    # directory; callers still bind size, timestamps, or content digests.
    return observed["inode"] == sealed["inode"]


def without_device(identity):
    return {name: value for name, value in identity.items() if name != "device"}


def validate_candidates(candidates):
    if not isinstance(candidates, list) or not 1 <= len(candidates) <= 100:
        fail("prepared candidates must be a nonempty bounded set")
    ids = []
    for candidate in candidates:
        if not isinstance(candidate, dict) or set(candidate) != {
            "runId", "headSha", "historicalWorkflowBlobSha", "evidenceSha256",
        }:
            fail("prepared candidate schema is invalid")
        ids.append(require_exact_integer(candidate["runId"], "candidate ID", minimum=1))
        for name in ("headSha", "historicalWorkflowBlobSha"):
            if not isinstance(candidate[name], str) or not FULL_SHA.fullmatch(candidate[name]):
                fail(f"prepared candidate {name} is invalid")
        require_digest(candidate["evidenceSha256"], "candidate evidence")
    if ids != sorted(set(ids)):
        fail("prepared candidates are not sorted and unique")


def require_digest(value, label):
    if not isinstance(value, str) or re.fullmatch(r"[0-9a-f]{64}", value) is None:
        fail(f"{label} digest is invalid")


def immutable_intent_digest(intent):
    immutable = {
        name: intent[name] for name in INTENT_KEYS - {
            "state", "version", "ownerPid", "dispatchStatus", "runId", "runUrl",
        }
    }
    if "continuation" in intent:
        immutable["continuation"] = intent["continuation"]
    return evidence_digest(immutable)


def validate_prepared_seal(intent):
    seal = intent["preparedSeal"]
    if not isinstance(seal, dict) or set(seal) != PREPARED_SEAL_KEYS:
        fail("prepared seal schema is invalid")
    if intent["workflow"] not in PREPARED_TRANSITION_WORKFLOWS:
        fail("prepared intent is not a frozen disabled-transition operation")
    require_exact_integer(intent["version"], "prepared version", minimum=1)
    require_exact_integer(intent["ownerPid"], "prepared owner PID", minimum=1)
    require_exact_integer(seal["ownerPid"], "sealed owner PID", minimum=1)
    if intent["state"] == "prepared":
        if intent["version"] != 1 or intent["ownerPid"] != seal["ownerPid"]:
            fail("prepared version/owner changed without dispatch CAS")
    elif intent["version"] < 2:
        fail("v2 intent has no dispatch CAS version")
    for name in (
        "requestKey", "inputHash", "controlSha", "workflowId", "workflowBlobSha",
        "captureFile", "createdAt", "expiresAt",
    ):
        if seal[name] != intent[name]:
            fail(f"prepared seal {name} mismatch")
    if seal["workflowPath"] != PREPARED_TRANSITION_WORKFLOWS[intent["workflow"]]:
        fail("prepared seal workflow path mismatch")
    require_exact_integer(seal["workflowId"], "prepared workflow ID", minimum=1)
    for name in ("controlSha", "workflowBlobSha"):
        if not isinstance(seal[name], str) or not FULL_SHA.fullmatch(seal[name]):
            fail(f"prepared seal {name} is invalid")
    if intent["inputHash"] != canonical_input_hash(workflow_dispatch_inputs(intent["inputs"])):
        fail("prepared input hash mismatch")
    if intent["requestKey"] != request_key(intent):
        fail("prepared request key mismatch")
    if seal["intentIdentitySha256"] != immutable_intent_digest(intent):
        fail("prepared immutable intent metadata changed")
    validate_candidates(seal["candidates"])
    if seal["candidateSetSha256"] != evidence_digest(seal["candidates"]):
        fail("prepared candidate set digest mismatch")
    for name in ("requestSha256", "policySha256", "inventorySha256", "sealSha256"):
        require_digest(seal[name], name)
    if seal["sealSha256"] != evidence_digest({
        name: value for name, value in seal.items() if name != "sealSha256"
    }):
        fail("prepared seal digest mismatch")
    for name in ("requestFile", "captureIdentity"):
        identity = seal[name]
        if not isinstance(identity, dict) or set(identity) != {
            "device", "inode", "size", "mtimeNs", "ctimeNs",
        }:
            fail(f"prepared {name} metadata is invalid")
        for value in identity.values():
            require_exact_integer(value, f"prepared {name} metadata")
    if seal["captureIdentity"]["size"] != 0:
        fail("prepared capture was not empty")
    created = parse_utc(seal["createdAt"], "prepared creation")
    expires = parse_utc(seal["expiresAt"], "prepared expiry")
    if (
        (expires - created).total_seconds()
        not in PREPARED_ACCEPTED_TTL_SECONDS
    ):
        fail("prepared lifetime is invalid")


def load_intent(directory, key):
    return load_intent_file(intent_path(directory, key), key)


def load_intent_file(path, key):
    intent = load_json_file(
        path,
        "dispatch intent",
        exact_mode=0o600,
        recover_atomic_link=True,
    )
    if not isinstance(intent, dict):
        fail("dispatch intent has an unexpected schema")
    schema = intent.get("schemaVersion")
    if schema == PREPARED_INTENT_SCHEMA:
        expected_keys = INTENT_KEYS | {"preparedSeal"}
        if "continuation" in intent:
            expected_keys |= {"continuation"}
    elif schema == INCIDENT_CONTINUATION_INTENT_SCHEMA:
        expected_keys = CONTINUATION_INTENT_KEYS
    else:
        expected_keys = INTENT_KEYS
    if set(intent) != expected_keys:
        fail("dispatch intent has an unexpected schema")
    if schema not in {
        INTENT_SCHEMA,
        PREPARED_INTENT_SCHEMA,
        INCIDENT_CONTINUATION_INTENT_SCHEMA,
    }:
        fail("dispatch intent schema version is unsupported")
    if schema == INCIDENT_CONTINUATION_INTENT_SCHEMA or (
        schema == PREPARED_INTENT_SCHEMA and "continuation" in intent
    ):
        validate_incident_continuation_shape(intent["continuation"])
        if intent["operation"] != INCIDENT_OPERATION:
            fail("incident continuation intent operation is invalid")
    if intent["requestKey"] != key:
        fail("dispatch intent request key mismatch")
    if intent["authorityOwner"] != AUTHORITY_OWNER:
        fail("dispatch intent owner is invalid")
    states = (
        {"prepared", "dispatching", "bound"}
        if schema == PREPARED_INTENT_SCHEMA
        else {"dispatching", "bound"}
    )
    if intent["state"] not in states:
        fail("dispatch intent state is invalid")
    if not isinstance(intent["version"], int) or intent["version"] < 1:
        fail("dispatch intent version is invalid")
    if not isinstance(intent["ownerPid"], int) or intent["ownerPid"] < 1:
        fail("dispatch intent owner PID is invalid")
    if (
        not isinstance(intent["captureFile"], str)
        or Path(intent["captureFile"]).name != intent["captureFile"]
        or not re.fullmatch(r"dispatch-[0-9a-f]{32}\.log", intent["captureFile"])
    ):
        fail("dispatch intent capture file is invalid")
    if intent["dispatchStatus"] is not None and (
        not isinstance(intent["dispatchStatus"], int)
        or intent["dispatchStatus"] < 0
        or intent["dispatchStatus"] > 255
    ):
        fail("dispatch intent status is invalid")
    if intent["state"] in {"prepared", "dispatching"}:
        if intent["runId"] is not None or intent["runUrl"] is not None:
            fail("dispatching intent unexpectedly identifies a run")
        if intent["state"] == "prepared" and intent["dispatchStatus"] is not None:
            fail("prepared intent unexpectedly has dispatch status")
    else:
        if not POSITIVE_INTEGER.fullmatch(str(intent["runId"])):
            fail("bound dispatch intent run ID is invalid")
        expected_url = (
            f"https://github.com/{intent['repository']}/actions/runs/"
            f"{intent['runId']}"
        )
        if intent["runUrl"] != expected_url:
            fail("bound dispatch intent run URL is invalid")
    created_at = parse_utc(intent["createdAt"], "dispatch intent creation time")
    expires_at = parse_utc(intent["expiresAt"], "dispatch intent expiry time")
    if (
        expires_at <= created_at
        or (expires_at - created_at).total_seconds() > AUTHORITY_TTL_SECONDS
    ):
        fail("dispatch intent expiry is invalid")
    if schema == PREPARED_INTENT_SCHEMA:
        validate_prepared_seal(intent)
    return intent


def verify_intent(
    intent,
    normalized,
    policy,
    repository,
    current_master,
    workflow_id,
    workflow_blob_sha,
):
    expected = {
        "repository": repository,
        "operation": policy["operation"],
        "workflow": policy["workflow"],
        "workflowId": int(workflow_id),
        "workflowBlobSha": workflow_blob_sha,
        "event": policy["event"],
        "environment": policy["environment"],
        "controlSha": current_master,
        "subjectSha": normalized["subjectSha"],
        "targetSha": normalized["targetSha"],
        "inputs": normalized["inputs"],
        "inputHash": normalized["inputHash"],
        "displayTitleTemplate": normalized["displayTitleTemplate"],
    }
    for name, value in expected.items():
        if intent[name] != value:
            fail(f"dispatch intent {name} mismatch")
    if "continuation" in intent:
        continuation = validate_incident_continuation_shape(
            intent["continuation"]
        )
        if (
            continuation["controlHandoff"]["toControlSha"]
            != current_master
            or continuation["exclusivity"]["repository"] != repository
            or continuation["exclusivity"]["controlSha"] != current_master
            or any(
                intent["inputs"].get(key) != value
                for key, value in
                INCIDENT_CONTINUATION_INPUT_DEFAULTS.items()
            )
        ):
            fail("incident continuation intent current binding differs")
    if intent["requestKey"] != request_key(normalized):
        fail("dispatch intent does not match the normalized request")
    return intent


def lock_path(directory, run_id):
    if not POSITIVE_INTEGER.fullmatch(str(run_id)):
        fail("run ID must be a positive integer")
    return directory / f"{run_id}.lock"


def load_record(directory, run_id, _stack=None):
    stack = set() if _stack is None else set(_stack)
    run_text = str(run_id)
    if run_text in stack:
        fail("incident continuation authority chain contains a cycle")
    stack.add(run_text)
    path = record_path(directory, run_id)
    record = load_json_file(
        path,
        "authority record",
        exact_mode=0o600,
        recover_atomic_link=True,
        provenance_read_record=True,
    )
    if not isinstance(record, dict):
        fail("authority record has an unexpected schema")
    schema_version = record.get("schemaVersion")
    if schema_version == RECORD_SCHEMA_V1:
        if set(record) != RECORD_V1_KEYS:
            fail("authority record has an unexpected schema")
    elif schema_version == RECORD_SCHEMA_V2:
        if set(record) != RECORD_V2_KEYS:
            fail("authority record has an unexpected schema")
    elif schema_version == RECORD_SCHEMA_V3:
        if set(record) != RECORD_V3_KEYS:
            fail("authority record has an unexpected schema")
    elif schema_version == RECORD_SCHEMA_V4:
        if set(record) != RECORD_V2_KEYS:
            fail("authority record has an unexpected schema")
    elif schema_version == RECORD_SCHEMA_V5:
        if set(record) != RECORD_V2_KEYS:
            fail("authority record has an unexpected schema")
    elif schema_version == RECORD_SCHEMA_V6:
        if set(record) != RECORD_V6_KEYS:
            fail("authority record has an unexpected schema")
    else:
        fail("authority record schema version is unsupported")
    if str(record["runId"]) != str(run_id):
        fail("authority record run ID does not match its file")
    if record["authorityOwner"] != AUTHORITY_OWNER:
        fail("authority record owner is invalid")
    if type(record["runAttempt"]) is not int or record["runAttempt"] != 1:
        fail("authority record attempt must be one")
    if record["state"] not in {
        "claimed",
        "issued",
        "inflight",
        "consumed",
        "rejecting",
        "retired",
    }:
        fail("authority record state is invalid")
    if type(record["version"]) is not int or record["version"] < 1:
        fail("authority record version is invalid")
    if not isinstance(record["approvals"], list):
        fail("authority record approvals must be a list")
    observed = set()
    for approval in record["approvals"]:
        if not isinstance(approval, dict) or set(approval) != APPROVAL_KEYS:
            fail("authority record approval has an unexpected schema")
        tuple_key = (
            str(approval["runId"]),
            str(approval["environmentId"]),
            approval["gateKey"],
        )
        if tuple_key in observed:
            fail("authority record contains a duplicate approval receipt")
        observed.add(tuple_key)
        if not POSITIVE_INTEGER.fullmatch(str(approval["runId"])):
            fail("authority record approval run ID is invalid")
        if not POSITIVE_INTEGER.fullmatch(str(approval["environmentId"])):
            fail("authority record environment ID is invalid")
        if not re.fullmatch(r"[0-9a-f]{64}", approval["gateKey"]):
            fail("authority record gate key is invalid")
        parse_utc(approval["approvedAt"], "authority approval time")
    inflight = record["inflightApproval"]
    if record["state"] == "inflight":
        if not isinstance(inflight, dict) or set(inflight) != INFLIGHT_KEYS:
            fail("inflight authority record is incomplete")
        if inflight["previousState"] not in {"issued", "consumed"}:
            fail("inflight authority record has an invalid prior state")
        if not POSITIVE_INTEGER.fullmatch(str(inflight["runId"])):
            fail("inflight authority run ID is invalid")
        if not POSITIVE_INTEGER.fullmatch(str(inflight["environmentId"])):
            fail("inflight authority environment ID is invalid")
        if not re.fullmatch(r"[0-9a-f]{64}", inflight["gateKey"]):
            fail("inflight authority gate key is invalid")
        parse_utc(inflight["claimedAt"], "authority claim time")
        validate_scalar_string(
            inflight["reviewer"],
            "inflight authority reviewer",
            allow_empty=False,
        )
        validate_scalar_string(
            inflight["approvalComment"],
            "inflight authority approval comment",
            allow_empty=False,
        )
        if (
            not isinstance(inflight["approvalCountBefore"], int)
            or inflight["approvalCountBefore"] < 0
        ):
            fail("inflight authority approval baseline is invalid")
    elif inflight is not None:
        fail("non-inflight authority record has an inflight claim")
    if (
        record["state"] == "retired"
        and record["approvals"]
        and schema_version not in {RECORD_SCHEMA_V4, RECORD_SCHEMA_V5}
    ):
        fail("retired authority record unexpectedly has approval receipts")
    if schema_version == RECORD_SCHEMA_V2:
        retirement = record["retirement"]
        if not isinstance(retirement, dict) or set(retirement) != RETIREMENT_KEYS:
            fail("retired authority provenance has an unexpected schema")
        if record["state"] != "retired":
            fail("retired authority provenance requires retired state")
        if retirement["reason"] != "unmaterialized":
            fail("retired authority provenance reason is invalid")
        if (
            not isinstance(retirement["evidenceDigest"], str)
            or not re.fullmatch(r"[0-9a-f]{64}", retirement["evidenceDigest"])
        ):
            fail("retired authority provenance digest is invalid")
        retired_at = parse_utc(
            retirement["retiredAt"],
            "authority retirement time",
        )
        if retired_at < parse_utc(record["createdAt"], "authority creation time"):
            fail("retired authority provenance predates record creation")
        if (
            not isinstance(retirement["masterShaAtRetirement"], str)
            or not FULL_SHA.fullmatch(retirement["masterShaAtRetirement"])
        ):
            fail("retired authority provenance master SHA is invalid")
    elif schema_version == RECORD_SCHEMA_V3:
        rejection = record["rejection"]
        if not isinstance(rejection, dict) or set(rejection) != REJECTION_KEYS:
            fail("prerequisite rejection provenance has an unexpected schema")
        if record["state"] not in {"rejecting", "retired"}:
            fail("prerequisite rejection provenance has an invalid state")
        if record["approvals"] or record["inflightApproval"] is not None:
            fail("prerequisite rejection has unexpected approval state")
        if rejection["reason"] != "prerequisite-rejected":
            fail("prerequisite rejection provenance reason is invalid")
        validate_scalar_string(
            rejection["failureReason"],
            "prerequisite rejection failure reason",
            allow_empty=False,
        )
        if len(rejection["failureReason"]) > 4096:
            fail("prerequisite rejection failure reason is too long")
        if (
            not isinstance(rejection["failureEvidenceSha256"], str)
            or not re.fullmatch(
                r"[0-9a-f]{64}",
                rejection["failureEvidenceSha256"],
            )
        ):
            fail("prerequisite rejection failure evidence digest is invalid")
        for digest_key in {
            "evidenceDigest",
            "runSha256",
            "jobsSha256",
            "pendingSha256",
            "approvalsSha256",
        }:
            if (
                not isinstance(rejection[digest_key], str)
                or not re.fullmatch(r"[0-9a-f]{64}", rejection[digest_key])
            ):
                fail("prerequisite rejection provenance digest is invalid")
        started_at = parse_utc(
            rejection["startedAt"],
            "prerequisite rejection time",
        )
        if started_at < parse_utc(record["createdAt"], "authority creation time"):
            fail("prerequisite rejection predates record creation")
        if (
            not isinstance(rejection["masterShaAtRejection"], str)
            or not FULL_SHA.fullmatch(rejection["masterShaAtRejection"])
            or rejection["masterShaAtRejection"] != record["controlSha"]
        ):
            fail("prerequisite rejection master SHA is invalid")
        if (
            type(rejection["recordVersion"]) is not int
            or rejection["recordVersion"] < 1
            or rejection["recordVersion"] >= record["version"]
        ):
            fail("prerequisite rejection record version is invalid")
        if rejection["inputHash"] != record["inputHash"]:
            fail("prerequisite rejection input hash is invalid")
        if not POSITIVE_INTEGER.fullmatch(str(rejection["environmentId"])):
            fail("prerequisite rejection environment ID is invalid")
        waiting_job_ids = rejection["waitingJobIds"]
        if (
            not isinstance(waiting_job_ids, list)
            or len(waiting_job_ids) != 1
            or not POSITIVE_INTEGER.fullmatch(str(waiting_job_ids[0]))
        ):
            fail("prerequisite rejection waiting job identity is invalid")
        rejection_evidence = rejection["evidence"]
        if (
            not isinstance(rejection_evidence, dict)
            or set(rejection_evidence)
            != PREREQUISITE_REJECTION_SNAPSHOT_KEYS
            or not isinstance(rejection_evidence["run"], dict)
            or not isinstance(rejection_evidence["jobs"], list)
            or not all(
                isinstance(job, dict) for job in rejection_evidence["jobs"]
            )
            or not isinstance(rejection_evidence["pending"], list)
            or not all(
                isinstance(deployment, dict)
                for deployment in rejection_evidence["pending"]
            )
            or not isinstance(rejection_evidence["approvals"], list)
            or not all(
                isinstance(approval, dict)
                for approval in rejection_evidence["approvals"]
            )
        ):
            fail("prerequisite rejection evidence is invalid")
        rejection_hashes = {
            "runSha256": evidence_digest(rejection_evidence["run"]),
            "jobsSha256": evidence_digest(rejection_evidence["jobs"]),
            "pendingSha256": evidence_digest(rejection_evidence["pending"]),
            "approvalsSha256": evidence_digest(
                rejection_evidence["approvals"]
            ),
        }
        for digest_key, expected in rejection_hashes.items():
            if rejection[digest_key] != expected:
                fail(
                    f"prerequisite rejection {digest_key} "
                    "does not match evidence"
                )
        if rejection["evidenceDigest"] != prerequisite_rejection_digest(
            record["repository"],
            rejection["masterShaAtRejection"],
            rejection["inputHash"],
            record["runId"],
            rejection["recordVersion"],
            rejection["failureReason"],
            rejection["failureEvidenceSha256"],
            rejection_evidence,
        ):
            fail("prerequisite rejection digest does not match evidence")
        rejection_facts = validate_prerequisite_rejection_preconditions(
            record,
            rejection_evidence["run"],
            rejection_evidence["jobs"],
            rejection_evidence["pending"],
            rejection_evidence["approvals"],
        )
        if (
            rejection_facts["environmentId"] != rejection["environmentId"]
            or rejection_facts["waitingJobIds"] != waiting_job_ids
        ):
            fail("prerequisite rejection identity does not match evidence")
        retirement = record["retirement"]
        if record["state"] == "rejecting":
            if retirement is not None:
                fail("active prerequisite rejection already has retirement proof")
        else:
            if (
                not isinstance(retirement, dict)
                or set(retirement) != REJECTION_RETIREMENT_KEYS
                or retirement["reason"] != "prerequisite-rejected"
            ):
                fail("prerequisite rejection retirement has an invalid schema")
            for digest_key in {
                "evidenceDigest",
                "runSha256",
                "jobsSha256",
                "pendingSha256",
                "approvalsSha256",
            }:
                if (
                    not isinstance(retirement[digest_key], str)
                    or not re.fullmatch(r"[0-9a-f]{64}", retirement[digest_key])
                ):
                    fail("prerequisite rejection retirement digest is invalid")
            retired_at = parse_utc(
                retirement["retiredAt"],
                "prerequisite rejection retirement time",
            )
            if retired_at < started_at:
                fail("prerequisite rejection retirement predates rejection")
            if (
                not isinstance(retirement["masterShaAtRetirement"], str)
                or not FULL_SHA.fullmatch(retirement["masterShaAtRetirement"])
            ):
                fail("prerequisite rejection retirement master SHA is invalid")
            if (
                not isinstance(retirement["controlShaAtRetirement"], str)
                or not FULL_SHA.fullmatch(
                    retirement["controlShaAtRetirement"]
                )
                or retirement["controlShaAtRetirement"]
                != record["controlSha"]
            ):
                fail(
                    "prerequisite rejection retirement control SHA is invalid"
                )
            retirement_evidence = retirement["evidence"]
            if (
                not isinstance(retirement_evidence, dict)
                or set(retirement_evidence)
                != PREREQUISITE_REJECTION_SNAPSHOT_KEYS
                or not isinstance(retirement_evidence["run"], dict)
                or not isinstance(retirement_evidence["jobs"], list)
                or not all(
                    isinstance(job, dict)
                    for job in retirement_evidence["jobs"]
                )
                or not isinstance(retirement_evidence["pending"], list)
                or not all(
                    isinstance(deployment, dict)
                    for deployment in retirement_evidence["pending"]
                )
                or not isinstance(retirement_evidence["approvals"], list)
                or not all(
                    isinstance(approval, dict)
                    for approval in retirement_evidence["approvals"]
                )
            ):
                fail("prerequisite rejection retirement evidence is invalid")
            retirement_hashes = {
                "runSha256": evidence_digest(retirement_evidence["run"]),
                "jobsSha256": evidence_digest(retirement_evidence["jobs"]),
                "pendingSha256": evidence_digest(
                    retirement_evidence["pending"]
                ),
                "approvalsSha256": evidence_digest(
                    retirement_evidence["approvals"]
                ),
            }
            for digest_key, expected in retirement_hashes.items():
                if retirement[digest_key] != expected:
                    fail(
                        "prerequisite rejection retirement "
                        f"{digest_key} does not match evidence"
                    )
            if (
                retirement["evidenceDigest"]
                != prerequisite_rejection_retirement_digest(
                    record["repository"],
                    retirement["controlShaAtRetirement"],
                    retirement["masterShaAtRetirement"],
                    rejection["evidenceDigest"],
                    retirement_evidence,
                )
            ):
                fail(
                    "prerequisite rejection retirement digest "
                    "does not match evidence"
                )
            validate_prerequisite_rejection_terminal(
                record,
                retirement_evidence["run"],
                retirement_evidence["jobs"],
                retirement_evidence["pending"],
                retirement_evidence["approvals"],
            )
    elif schema_version == RECORD_SCHEMA_V4:
        validate_zero_execution_retirement(record)
    elif schema_version == RECORD_SCHEMA_V5:
        validate_preflight_read_retirement(record)
    elif schema_version == RECORD_SCHEMA_V6:
        continuation = validate_incident_continuation_shape(
            record["continuation"]
        )
        predecessor_run_id = continuation["predecessorRunId"]
        if (
            str(predecessor_run_id) == str(record["runId"])
            or int(predecessor_run_id) >= int(record["runId"])
        ):
            fail("incident continuation predecessor run ordering is invalid")
        predecessor = load_record(
            directory, predecessor_run_id, _stack=stack
        )
        collapsed_legacy_lineage = (
            validate_collapsed_legacy_incident_lineage(
                directory, record, predecessor, continuation, stack
            )
        )
        expected_generation = (
            len(collapsed_legacy_lineage)
            if collapsed_legacy_lineage is not None
            else (
                predecessor["continuation"]["generation"] + 1
                if predecessor["schemaVersion"] == RECORD_SCHEMA_V6
                else 1
            )
        )
        if continuation["generation"] != expected_generation:
            fail("incident continuation generation is not sequential")
        if (
            predecessor["operation"] != INCIDENT_OPERATION
            or record["operation"] != INCIDENT_OPERATION
            or predecessor["runAttempt"] != 1
            or predecessor["state"]
            not in {"issued", "consumed"}
            or predecessor["state"]
            != continuation["predecessorAuthorityState"]
            or evidence_digest(predecessor)
            != continuation["predecessorAuthoritySha256"]
            or predecessor["controlSha"]
            != continuation["predecessorControlSha"]
            or predecessor["inputHash"]
            != continuation["predecessorInputHash"]
            or predecessor["workflowId"]
            != continuation["predecessorWorkflowId"]
            or predecessor["workflowBlobSha"]
            != continuation["predecessorWorkflowBlobSha"]
            or predecessor["repository"] != record["repository"]
            or predecessor["workflow"] != record["workflow"]
            or predecessor["event"] != record["event"]
            or predecessor["environment"] != record["environment"]
            or incident_lineage_inputs(predecessor["inputs"])
            != incident_lineage_inputs(record["inputs"])
        ):
            fail("incident continuation predecessor authority differs")
        expected_access_cleanup_lineage = (
            collapsed_legacy_lineage
            if collapsed_legacy_lineage is not None
            else build_incident_access_cleanup_lineage(predecessor)
        )
        if (
            continuation["accessCleanupLineage"]
            != expected_access_cleanup_lineage
            or continuation["accessCleanupLineageSha256"]
            != evidence_digest(expected_access_cleanup_lineage)
        ):
            fail(
                "incident continuation access-cleanup lineage differs "
                "from its protected authority chain"
            )
        if any(
            record["inputs"].get(key) != value
            for key, value in INCIDENT_CONTINUATION_INPUT_DEFAULTS.items()
        ):
            fail("incident continuation base request inputs are not neutral")
        handoff = continuation["controlHandoff"]
        exclusivity = continuation["exclusivity"]
        if (
            handoff["toControlSha"] != record["controlSha"]
            or exclusivity["repository"] != record["repository"]
            or exclusivity["controlSha"] != record["controlSha"]
        ):
            fail("incident continuation current-control binding differs")
    return record


def verify_record(
    record,
    policy,
    repository,
    current_master,
    workflow_id,
    workflow_blob_sha,
    *,
    retirement_only=False,
):
    policy = validate_policy(policy)
    if record["repository"] != repository:
        fail("authority record repository mismatch")
    if record["operation"] != policy["operation"]:
        fail("authority record operation mismatch")
    if record["workflow"] != policy["workflow"]:
        fail("authority record workflow mismatch")
    if record["event"] != policy["event"]:
        fail("authority record event mismatch")
    if record["environment"] != policy["environment"]:
        fail("authority record environment mismatch")
    if str(record["workflowId"]) != str(workflow_id):
        fail("authority record workflow ID mismatch")
    if record["workflowBlobSha"] != workflow_blob_sha:
        fail("authority record workflow blob mismatch")
    if record["controlSha"] != current_master:
        fail("authority record control SHA is stale")
    if policy["authority"] == "dispatch-record":
        request = {
            "schemaVersion": REQUEST_SCHEMA,
            "repository": record["repository"],
            "operation": record["operation"],
            "controlSha": record["controlSha"],
            "subjectSha": record["subjectSha"],
            "targetSha": record["targetSha"],
            "inputs": record["inputs"],
        }
        # This retirement-only check validates the immutable v1 request at its
        # recorded control SHA; all ordinary commands still require current master.
        normalized = validate_request_data(
            request,
            policy,
            repository,
            current_master,
        )
        if record["inputHash"] != normalized["inputHash"]:
            fail("authority record input hash mismatch")
        expected_title = render_template(
            policy["titleTemplate"],
            request,
            run_id=record["runId"],
        )
        if record["displayTitle"] != expected_title:
            fail("authority record display title mismatch")
    elif policy["authority"] in {"promotion", "promotion-upstream"}:
        if (
            record["inputs"] != {}
            or record["inputHash"] != canonical_input_hash({})
            or record["subjectSha"] is not None
            or record["targetSha"] is not None
        ):
            fail("automatic authority record has unexpected dispatch data")
        validate_scalar_string(
            record["displayTitle"],
            "automatic authority display title",
            allow_empty=False,
        )
    else:
        fail("policy does not own a standalone authority record")
    allowed_approval_operations = {
        record["operation"],
        *policy["derivedOperations"],
    }
    for approval in record["approvals"]:
        if approval["operation"] not in allowed_approval_operations:
            fail("authority record contains an unauthorized approval operation")
        if (
            approval["operation"] == record["operation"]
            and approval["runId"] != record["runId"]
        ):
            fail("direct authority receipt references a different run")
    if record["inflightApproval"] is not None:
        inflight = record["inflightApproval"]
        if inflight["operation"] not in allowed_approval_operations:
            fail("authority record contains an unauthorized inflight operation")
        if (
            inflight["operation"] == record["operation"]
            and inflight["runId"] != record["runId"]
        ):
            fail("direct inflight authority references a different run")
    expected_url = (
        f"https://github.com/{repository}/actions/runs/{record['runId']}"
    )
    if record["runUrl"] != expected_url:
        fail("authority record run URL mismatch")
    created_at = parse_utc(record["createdAt"], "authority creation time")
    expires_at = parse_utc(record["expiresAt"], "authority expiry time")
    if expires_at <= created_at:
        fail("authority record expiry is invalid")
    if (expires_at - created_at).total_seconds() > AUTHORITY_TTL_SECONDS:
        fail("authority record lifetime exceeds policy")
    if (
        utc_now() >= expires_at
        and record["state"] not in {"claimed", "inflight", "rejecting", "retired"}
        and not retirement_only
    ):
        fail("authority record has expired")
    return record


def validate_run_against_record(run, record, *, expected_attempt=1):
    if not isinstance(run, dict):
        fail("workflow run response must be an object")
    checks = [
        (str(run.get("id", "")) == str(record["runId"]), "run ID"),
        (
            str(run.get("workflow_id", "")) == str(record["workflowId"]),
            "workflow ID",
        ),
        (
            run.get("path") == f".github/workflows/{record['workflow']}",
            "workflow path",
        ),
        (run.get("event") == record["event"], "event"),
        (run.get("head_sha") == record["controlSha"], "control SHA"),
        (run.get("head_branch") == "master", "head branch"),
        (
            (run.get("head_repository") or {}).get("full_name")
            == record["repository"],
            "head repository",
        ),
        (int(run.get("run_attempt", 0)) == expected_attempt, "run attempt"),
        (run.get("display_title") == record["displayTitle"], "display title"),
    ]
    failures = [label for valid, label in checks if not valid]
    if failures:
        fail("workflow run does not match authority record: " + ", ".join(failures))


def require_exact_integer(value, label, *, minimum=0):
    if type(value) is not int or value < minimum:
        fail(f"{label} must be an integer no smaller than {minimum}")
    return value


def direct_command_positions(source, command):
    expression = re.compile(
        rf"^[ \t]*{re.escape(command)}[ \t]*(?:#.*)?$",
        re.MULTILINE,
    )
    return [match.start() for match in expression.finditer(source)]


def executable_token_positions(source, token):
    positions = []
    offset = 0
    for line in source.splitlines(keepends=True):
        if not line.lstrip().startswith("#"):
            start = 0
            while True:
                found = line.find(token, start)
                if found < 0:
                    break
                positions.append(offset + found)
                start = found + len(token)
        offset += len(line)
    return positions


def decode_historical_workflow(historical, path, *, expected_blob_sha=None):
    if not isinstance(historical, dict):
        fail("historical workflow response must be an object")
    if historical.get("path") != path:
        fail("historical workflow path does not match the run")
    if historical.get("type") != "file":
        fail("historical workflow response is not a file")
    if historical.get("encoding") != "base64":
        fail("historical workflow encoding is unsupported")
    blob_sha = historical.get("sha")
    if not isinstance(blob_sha, str) or not FULL_SHA.fullmatch(blob_sha):
        fail("historical workflow blob SHA is invalid")
    if expected_blob_sha is not None and blob_sha != expected_blob_sha:
        fail("historical workflow blob does not match authority record")
    encoded = historical.get("content")
    if not isinstance(encoded, str) or not encoded:
        fail("historical workflow content is missing")
    size = historical.get("size")
    require_exact_integer(size, "historical workflow size")
    try:
        source_bytes = base64.b64decode(
            "".join(encoded.split()),
            validate=True,
        )
        source = source_bytes.decode("utf-8")
    except (UnicodeDecodeError, ValueError) as error:
        fail(f"historical workflow content is malformed: {error}")
    if len(source_bytes) != size:
        fail("historical workflow content size does not match metadata")
    calculated_blob_sha = hashlib.sha1(
        f"blob {len(source_bytes)}\0".encode("utf-8") + source_bytes
    ).hexdigest()
    if calculated_blob_sha != blob_sha:
        fail("historical workflow content does not match blob SHA")
    return source, blob_sha


def historical_mutation_tokens(path, blob_sha):
    specification = UNMATERIALIZED_WORKFLOWS.get(path)
    if specification is None:
        fail("workflow is not allowlisted for unmaterialized retirement")
    return HISTORICAL_MUTATION_PROFILES.get(
        (path, blob_sha),
        specification["mutationTokens"],
    )


def validate_historical_unmaterialized_workflow(path, historical, *, blob_sha=None):
    specification = UNMATERIALIZED_WORKFLOWS.get(path)
    if specification is None:
        fail("workflow is not allowlisted for unmaterialized retirement")
    source, observed_blob_sha = decode_historical_workflow(
        historical,
        path,
        expected_blob_sha=blob_sha,
    )

    for field, expected in (
        ("name", specification["name"]),
        ("run-name", specification["runName"]),
    ):
        matches = list(
            re.finditer(
                rf"^{re.escape(field)}:[ \t]*{re.escape(expected)}[ \t]*$",
                source,
                re.MULTILINE,
            )
        )
        if len(matches) != 1:
            fail(f"historical workflow {field} does not match allowlisted shape")

    concurrency_matches = list(
        re.finditer(
            r"^concurrency:\n"
            r"  group:[ \t]*oci-control-plane[ \t]*\n"
            r"  cancel-in-progress:[ \t]*false[ \t]*$",
            source,
            re.MULTILINE,
        )
    )
    if len(concurrency_matches) != 1:
        fail("historical workflow concurrency is not the protected control plane")

    jobs_match = re.search(
        r"^jobs:\n(?P<body>.*?)(?=^[^ \t]|\Z)",
        source,
        re.MULTILINE | re.DOTALL,
    )
    if jobs_match is None:
        fail("historical workflow jobs block is missing")
    jobs = re.findall(
        r"^  ([A-Za-z0-9_-]+):[ \t]*(?:#.*)?$",
        jobs_match.group("body"),
        re.MULTILINE,
    )
    if jobs != [specification["job"]]:
        fail("historical workflow must contain exactly its one protected job")
    environment_matches = list(
        re.finditer(
            r"^    environment:[ \t]*\n"
            rf"      name:[ \t]*{re.escape(specification['environment'])}[ \t]*$",
            jobs_match.group("body"),
            re.MULTILINE,
        )
    )
    if len(environment_matches) != 1:
        fail("historical workflow protected environment is invalid")

    mutation_positions = []
    for token in historical_mutation_tokens(path, observed_blob_sha):
        positions = executable_token_positions(source, token)
        if not positions:
            fail(f"historical workflow is missing mutation token: {token}")
        mutation_positions.extend(positions)
    first_mutation = min(mutation_positions)
    for guard in CURRENT_MASTER_GUARD_LINES:
        positions = direct_command_positions(source, guard)
        if not positions or min(positions) >= first_mutation:
            fail(
                "historical workflow lacks an exact current-master guard "
                "before every mutation"
            )
    return specification, observed_blob_sha


@dataclass(frozen=True)
class RawCommitAncestry:
    base: str
    target: str
    stream: bytes


def validate_raw_commit_ancestry(proof, ancestor_sha, current_master):
    if (
        not isinstance(ancestor_sha, str) or not FULL_SHA.fullmatch(ancestor_sha)
        or not isinstance(current_master, str) or not FULL_SHA.fullmatch(current_master)
        or proof.base != ancestor_sha or proof.target != current_master
        or ancestor_sha == current_master
    ):
        fail("raw commit ancestry endpoints do not prove a strict ancestor")
    raw = proof.stream
    if type(raw) is not bytes or not 0 < len(raw) <= 50 * JSON_MAX_BYTES:
        fail("raw commit ancestry exceeds the bounded byte ceiling")
    parents, offset = {}, 0
    while offset < len(raw):
        end = raw.find(b"\n", offset)
        if end < 0:
            fail("raw commit ancestry frame is incomplete")
        frame = re.fullmatch(rb"([0-9a-f]{40}) commit ([1-9][0-9]*)", raw[offset:end])
        if frame is None:
            fail("raw commit ancestry frame is malformed")
        sha = frame[1].decode("ascii")
        if len(frame[2]) > len(str(len(raw))):
            fail("raw commit ancestry object size is invalid")
        size = int(frame[2])
        offset = end + 1
        if size >= len(raw) - offset or raw[offset + size:offset + size + 1] != b"\n":
            fail("raw commit ancestry object size is invalid")
        body = raw[offset:offset + size]
        offset += size + 1
        if hashlib.sha1(b"commit " + frame[2] + b"\0" + body).hexdigest() != sha:
            fail("raw commit ancestry object hash differs")
        if sha in parents:
            fail("raw commit ancestry repeats an object")
        headers, separator, _ = body.partition(b"\n\n")
        lines = headers.split(b"\n")
        if (
            not separator or b"\0" in headers
            or re.fullmatch(rb"tree [0-9a-f]{40}", lines[0]) is None
        ):
            fail("raw commit ancestry headers are malformed")
        ordered, identities = [], set()
        previous, parent_headers = b"tree", True
        for line in lines[1:]:
            if line.startswith(b" "):
                if previous in {b"tree", b"parent", b"author", b"committer"}:
                    fail("raw commit ancestry header continuation is invalid")
                continue
            name, space, value = line.partition(b" ")
            if not space or not value or re.fullmatch(rb"[A-Za-z0-9-]+", name) is None:
                fail("raw commit ancestry header is malformed")
            if name == b"parent":
                if not parent_headers or re.fullmatch(rb"[0-9a-f]{40}", value) is None:
                    fail("raw commit ancestry parent header is malformed")
                ordered.append(value.decode("ascii"))
            else:
                parent_headers = False
                if name == b"tree":
                    fail("raw commit ancestry repeats its tree header")
                if name in {b"author", b"committer"}:
                    if name in identities:
                        fail("raw commit ancestry repeats an identity header")
                    identities.add(name)
            previous = name
        if identities != {b"author", b"committer"}:
            fail("raw commit ancestry lacks commit identities")
        parents[sha] = tuple(ordered)

    def reachable(start):
        found, pending = set(), [start]
        while pending:
            sha = pending.pop()
            if sha in found:
                continue
            if sha not in parents:
                fail("raw commit ancestry parent closure is incomplete")
            found.add(sha)
            pending.extend(parents[sha])
        return found

    target_reachable = reachable(current_master)
    if target_reachable != set(parents):
        fail("raw commit ancestry contains unrelated objects")
    if ancestor_sha not in target_reachable:
        fail("raw commit ancestry base is not an ancestor")
    base_reachable = reachable(ancestor_sha)
    if current_master in base_reachable or not target_reachable - base_reachable:
        fail("raw commit ancestry does not prove a strict ancestor")


def validate_strict_ancestor_compare(compare, ancestor_sha, current_master):
    if isinstance(compare, RawCommitAncestry):
        return validate_raw_commit_ancestry(compare, ancestor_sha, current_master)
    if not isinstance(compare, dict):
        fail("GitHub compare evidence must be an object")
    ahead_by = require_exact_integer(compare.get("ahead_by"), "compare ahead_by")
    behind_by = require_exact_integer(
        compare.get("behind_by"),
        "compare behind_by",
    )
    total_commits = require_exact_integer(
        compare.get("total_commits"),
        "compare total_commits",
    )
    if (
        compare.get("status") != "ahead"
        or ahead_by < 1
        or behind_by != 0
        or total_commits != ahead_by
    ):
        fail("GitHub compare evidence does not prove a strict ancestor")

    for field, expected in (
        ("base_commit", ancestor_sha),
        ("merge_base_commit", ancestor_sha),
    ):
        commit = compare.get(field)
        if not isinstance(commit, dict) or commit.get("sha") != expected:
            fail(f"GitHub compare {field} does not match the requested ancestry")

    commits = compare.get("commits")
    if not isinstance(commits, list) or len(commits) != total_commits:
        fail("GitHub compare commit list is incomplete")
    commit_shas = []
    for commit in commits:
        if not isinstance(commit, dict):
            fail("GitHub compare commit entry is malformed")
        sha = commit.get("sha")
        if not isinstance(sha, str) or not FULL_SHA.fullmatch(sha):
            fail("GitHub compare commit SHA is malformed")
        commit_shas.append(sha)
    if (
        not commit_shas
        or len(set(commit_shas)) != len(commit_shas)
        or commit_shas[-1] != current_master
    ):
        fail("GitHub compare commit list does not end at current master")


def validate_unmaterialized_run_evidence(
    *,
    run,
    workflow,
    jobs,
    pending,
    approvals,
    artifacts,
    compare,
    historical_workflow,
    repository,
    current_master,
    now_epoch,
    minimum_age_seconds,
    record=None,
    expected_run_id=None,
    expected_workflow_id=None,
    expected_path=None,
    expected_head_sha=None,
    require_disabled_workflow=False,
    allow_retired_workflow=False,
):
    if not isinstance(repository, str) or not re.fullmatch(
        r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+",
        repository,
    ):
        fail("repository is invalid")
    if not isinstance(current_master, str) or not FULL_SHA.fullmatch(
        current_master
    ):
        fail("current master SHA is invalid")
    require_exact_integer(now_epoch, "unmaterialized evidence clock", minimum=1)
    require_exact_integer(
        minimum_age_seconds,
        "unmaterialized stale minimum age",
        minimum=1,
    )
    if not isinstance(run, dict):
        fail("workflow run response must be an object")
    path = run.get("path")
    if not isinstance(path, str) or path not in UNMATERIALIZED_WORKFLOWS:
        fail("workflow is not allowlisted for unmaterialized retirement")
    specification = UNMATERIALIZED_WORKFLOWS[path]
    run_id = require_exact_integer(run.get("id"), "workflow run ID", minimum=1)
    workflow_id = require_exact_integer(
        run.get("workflow_id"),
        "workflow run workflow ID",
        minimum=1,
    )
    expected_identity = (
        (expected_run_id, run_id, "run ID"),
        (expected_workflow_id, workflow_id, "workflow ID"),
        (expected_path, path, "path"),
        (expected_head_sha, run.get("head_sha"), "head SHA"),
    )
    for expected, observed, label in expected_identity:
        if expected is not None and str(expected) != str(observed):
            fail(f"workflow run does not match inventory {label}")
    if (
        run.get("event") != "workflow_dispatch"
        or run.get("head_branch") != "master"
        or type(run.get("run_attempt")) is not int
        or run["run_attempt"] != 1
        or run.get("status") != "queued"
        or run.get("conclusion") is not None
    ):
        fail("workflow run is not a queued first-attempt manual ghost")
    head_sha = run.get("head_sha")
    if (
        not isinstance(head_sha, str)
        or not FULL_SHA.fullmatch(head_sha)
        or head_sha == current_master
    ):
        fail("workflow run head SHA is not an old complete SHA")
    head_repository = run.get("head_repository")
    if (
        not isinstance(head_repository, dict)
        or head_repository.get("full_name") != repository
    ):
        fail("workflow run head repository does not match")
    expected_url = f"https://github.com/{repository}/actions/runs/{run_id}"
    if run.get("html_url") != expected_url:
        fail("workflow run URL does not match the exact run identity")

    timestamps = [
        run.get("created_at"),
        run.get("run_started_at"),
        run.get("updated_at"),
    ]
    if (
        any(not isinstance(value, str) for value in timestamps)
        or len(set(timestamps)) != 1
    ):
        fail("workflow run was not never-transitioned")
    created_at = parse_utc(timestamps[0], "workflow run creation time")
    now = dt.datetime.fromtimestamp(now_epoch, dt.timezone.utc)
    age_seconds = int((now - created_at).total_seconds())
    if age_seconds < minimum_age_seconds:
        fail("workflow run is too recent to be an unmaterialized ghost")

    if not isinstance(workflow, dict):
        fail("workflow metadata response must be an object")
    permitted_workflow_states = (
        {"disabled_manually"}
        if require_disabled_workflow
        else {"active", "disabled_manually"}
    )
    if (
        allow_retired_workflow and require_disabled_workflow and record is None
        and path in {
            ".github/workflows/oci-live-data-rollout.yml",
            ".github/workflows/oci-live-betting-activate.yml",
        }
    ):
        permitted_workflow_states.add("deleted")
    if (
        type(workflow.get("id")) is not int
        or workflow["id"] != workflow_id
        or workflow.get("path") != path
        or workflow.get("state") not in permitted_workflow_states
    ):
        fail("workflow metadata does not match the exact run")

    for payload, list_name, label in (
        (jobs, "jobs", "workflow jobs"),
        (artifacts, "artifacts", "workflow artifacts"),
    ):
        if (
            not isinstance(payload, dict)
            or type(payload.get("total_count")) is not int
            or payload["total_count"] != 0
            or payload.get(list_name) != []
        ):
            fail(f"{label} are not an exact zero-count list")
    if not isinstance(pending, list) or pending:
        fail("workflow run has pending deployments")
    if not isinstance(approvals, list) or approvals:
        fail("workflow run has approval history")

    _, historical_blob_sha = decode_historical_workflow(
        historical_workflow,
        path,
        expected_blob_sha=(
            record["workflowBlobSha"] if record is not None else None
        ),
    )
    # Validate the source before examining title behavior so the title is
    # always tied to the immutable workflow definition that produced the run.
    validate_historical_unmaterialized_workflow(
        path,
        historical_workflow,
        blob_sha=historical_blob_sha,
    )
    display_title = run.get("display_title")
    validate_scalar_string(
        display_title,
        "workflow run display title",
        allow_empty=False,
    )
    if display_title != specification["name"]:
        fail("workflow run does not have the generic workflow-name title")
    if specification["renderedTitle"].fullmatch(display_title):
        fail("workflow run title matches a legitimate rendered run name")

    validate_strict_ancestor_compare(compare, head_sha, current_master)
    if record is not None:
        if (
            run_id != record["runId"]
            or workflow_id != record["workflowId"]
            or path != f".github/workflows/{record['workflow']}"
            or run.get("html_url") != record["runUrl"]
            or record["controlSha"] != head_sha
            or record["runAttempt"] != 1
        ):
            fail("workflow run does not match authority record identity")
        if display_title == record["displayTitle"]:
            fail("workflow run title equals the recorded rendered title")
    return {
        "ageSeconds": age_seconds,
        "historicalWorkflowBlobSha": historical_blob_sha,
        "path": path,
        "runId": run_id,
    }


def load_unmaterialized_evidence(args):
    now_epoch = (
        args.now_epoch
        if args.now_epoch is not None
        else int(utc_now().timestamp())
    )
    return {
        "artifacts": load_json_file(
            args.artifacts_json,
            "workflow artifacts response",
            private=True,
        ),
        "approvals": load_json_file(
            args.approvals_json,
            "workflow approval history",
            private=True,
        ),
        "compare": load_json_file(
            args.compare_json,
            "GitHub compare response",
            private=True,
        ),
        "historical_workflow": load_json_file(
            args.historical_workflow_json,
            "historical workflow response",
            private=True,
        ),
        "jobs": load_json_file(
            args.jobs_json,
            "workflow jobs response",
            private=True,
        ),
        "minimum_age_seconds": args.minimum_age_seconds,
        "now_epoch": now_epoch,
        "pending": load_json_file(
            args.pending_json,
            "pending deployments response",
            private=True,
        ),
        "run": load_json_file(
            args.run_json,
            "workflow run response",
            private=True,
        ),
        "workflow": load_json_file(
            args.workflow_json,
            "workflow metadata response",
            private=True,
        ),
    }


def validate_stale_claim_for_unmaterialized_retirement(
    record,
    policy,
    repository,
    current_master,
    expected_version,
):
    policy = validate_policy(policy)
    if record["schemaVersion"] != RECORD_SCHEMA_V1:
        fail("only an existing v1 authority record may migrate on retirement")
    if (
        expected_version < 1
        or type(record["version"]) is not int
        or record["version"] != expected_version
    ):
        fail("authority record changed before unmaterialized retirement")
    if record["state"] != "claimed":
        fail("only a claimed authority record can be retired as unmaterialized")
    if record["approvals"] or record["inflightApproval"] is not None:
        fail("claimed authority record has unexpected approval state")
    if (
        record["repository"] != repository
        or record["operation"] != policy["operation"]
        or record["workflow"] != policy["workflow"]
        or record["event"] != policy["event"]
        or record["environment"] != policy["environment"]
        or policy["authority"] != "dispatch-record"
    ):
        fail("authority record does not match retirement policy identity")
    if record["workflow"] not in {
        specification["workflow"]
        for specification in UNMATERIALIZED_WORKFLOWS.values()
    }:
        fail("authority workflow is not allowlisted for unmaterialized retirement")
    if (
        type(record["workflowId"]) is not int
        or record["workflowId"] < 1
        or type(record["runId"]) is not int
        or record["runId"] < 1
        or type(record["runAttempt"]) is not int
        or record["runAttempt"] != 1
        or not isinstance(record["workflowBlobSha"], str)
        or not FULL_SHA.fullmatch(record["workflowBlobSha"])
        or not isinstance(record["controlSha"], str)
        or not FULL_SHA.fullmatch(record["controlSha"])
    ):
        fail("authority record identity is malformed")
    if record["controlSha"] == current_master:
        fail("current-master authority record cannot be retired as unmaterialized")
    expected_url = (
        f"https://github.com/{repository}/actions/runs/{record['runId']}"
    )
    if record["runUrl"] != expected_url:
        fail("authority record run URL is invalid")
    created_at = parse_utc(record["createdAt"], "authority creation time")
    expires_at = parse_utc(record["expiresAt"], "authority expiry time")
    if (
        expires_at <= created_at
        or (expires_at - created_at).total_seconds() > AUTHORITY_TTL_SECONDS
    ):
        fail("authority record expiry is invalid")

    request = {
        "schemaVersion": REQUEST_SCHEMA,
        "repository": record["repository"],
        "operation": record["operation"],
        "controlSha": record["controlSha"],
        "subjectSha": record["subjectSha"],
        "targetSha": record["targetSha"],
        "inputs": record["inputs"],
    }
    normalized = validate_request_data(
        request,
        policy,
        repository,
        record["controlSha"],
    )
    if record["inputHash"] != normalized["inputHash"]:
        fail("authority record input hash mismatch")
    expected_title = render_template(
        policy["titleTemplate"],
        request,
        run_id=record["runId"],
    )
    if record["displayTitle"] != expected_title:
        fail("authority record display title mismatch")


def command_classify_unmaterialized_run(args):
    if (
        not POSITIVE_INTEGER.fullmatch(str(args.expected_run_id))
        or not POSITIVE_INTEGER.fullmatch(str(args.expected_workflow_id))
        or args.expected_path not in UNMATERIALIZED_WORKFLOWS
        or not FULL_SHA.fullmatch(args.expected_head_sha)
    ):
        fail("unmaterialized inventory identity is malformed")
    evidence = load_unmaterialized_evidence(args)
    facts = validate_unmaterialized_run_evidence(
        **evidence,
        repository=args.repository,
        current_master=args.current_master,
        expected_run_id=args.expected_run_id,
        expected_workflow_id=args.expected_workflow_id,
        expected_path=args.expected_path,
        expected_head_sha=args.expected_head_sha,
        require_disabled_workflow=args.require_disabled_workflow,
        allow_retired_workflow=args.allow_retired_workflow and not args.semantic_evidence,
    )
    if args.semantic_evidence:
        if args.expected_path not in PREPARED_TRANSITION_WORKFLOWS.values():
            fail(
                "semantic transition evidence is restricted to the frozen "
                "prepared-transition workflows"
            )
        print(canonical_json(semantic_ghost_evidence(evidence, facts)))
        return
    print(
        "reason=unmaterialized "
        f"run_id={facts['runId']} path={facts['path']} "
        f"age_seconds={facts['ageSeconds']}"
    )


def semantic_ghost_evidence(evidence, facts):
    # Only validated semantic fields are sealed. In particular the workflow's
    # mutable enabled state and elapsed age are NOT ghost identity. State is
    # checked independently by each transition checkpoint.
    run = evidence["run"]
    path = facts["path"]
    source, blob = decode_historical_workflow(evidence["historical_workflow"], path)
    semantic = {
        "run": {name: run[name] for name in (
            "id", "workflow_id", "path", "head_sha", "head_branch",
            "event", "run_attempt", "status", "conclusion", "display_title",
            "created_at", "run_started_at", "updated_at", "html_url",
        )},
        "repository": run["head_repository"]["full_name"],
        "workflow": {name: evidence["workflow"][name] for name in ("id", "path")},
        "jobs": {"total_count": 0, "jobs": []},
        "pending": evidence["pending"],
        "approvals": evidence["approvals"],
        "artifacts": {"total_count": 0, "artifacts": []},
        "compare": evidence["compare"],
        "historical": {
            "blobSha": blob,
            "sourceSha256": hashlib.sha256(source.encode("utf-8")).hexdigest(),
            "guards": CURRENT_MASTER_GUARD_LINES,
            "mutationTokens": historical_mutation_tokens(path, blob),
        },
    }
    return {
        "candidate": {
            "runId": facts["runId"],
            "headSha": run["head_sha"],
            "historicalWorkflowBlobSha": blob,
            "evidenceSha256": evidence_digest(semantic),
        },
        "workflow": {name: evidence["workflow"][name] for name in ("id", "path", "state")},
    }


def command_retire_unmaterialized_claim(args):
    if args.expected_version < 1:
        fail("expected authority record version must be positive")
    evidence = load_unmaterialized_evidence(args)
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    if not POSITIVE_INTEGER.fullmatch(str(args.run_id)):
        fail("run ID must be a positive integer")
    token = acquire_lock_file(directory, args.run_id, os.getpid())
    try:
        def retire(record):
            validate_stale_claim_for_unmaterialized_retirement(
                record,
                policy,
                args.repository,
                args.current_master,
                args.expected_version,
            )
            if record["runId"] != int(args.run_id):
                fail("authority record run ID does not match retirement target")
            validate_unmaterialized_run_evidence(
                **evidence,
                repository=args.repository,
                current_master=args.current_master,
                record=record,
            )
            digest = hashlib.sha256(
                canonical_json(
                    {
                        "schemaVersion": UNMATERIALIZED_EVIDENCE_SCHEMA,
                        "repository": args.repository,
                        "currentMaster": args.current_master,
                        "minimumAgeSeconds": evidence["minimum_age_seconds"],
                        "nowEpoch": evidence["now_epoch"],
                        "authorityRecord": {
                            "controlSha": record["controlSha"],
                            "displayTitle": record["displayTitle"],
                            "inputHash": record["inputHash"],
                            "runId": record["runId"],
                            "version": record["version"],
                            "workflowBlobSha": record["workflowBlobSha"],
                            "workflowId": record["workflowId"],
                        },
                        "run": evidence["run"],
                        "workflow": evidence["workflow"],
                        "jobs": evidence["jobs"],
                        "pending": evidence["pending"],
                        "approvals": evidence["approvals"],
                        "artifacts": evidence["artifacts"],
                        "compare": evidence["compare"],
                        "historicalWorkflow": evidence["historical_workflow"],
                    }
                ).encode("utf-8")
            ).hexdigest()
            retired_at = utc_text(utc_now())
            record["schemaVersion"] = RECORD_SCHEMA_V2
            record["state"] = "retired"
            record["version"] += 1
            record["retirement"] = {
                "reason": "unmaterialized",
                "evidenceDigest": digest,
                "retiredAt": retired_at,
                "masterShaAtRetirement": args.current_master,
            }
            return record

        updated = update_record_with_lock(directory, args.run_id, token, retire)
    finally:
        try:
            require_lock(directory, args.run_id, token).unlink()
        except FileNotFoundError:
            pass
    print(
        canonical_json(
            {
                "runId": updated["runId"],
                "state": updated["state"],
                "version": updated["version"],
                "retirement": updated["retirement"],
            }
        )
    )


def load_lock(directory, run_id):
    path = lock_path(directory, run_id)
    metadata = path.lstat()
    metadata = recover_atomic_create_link(path, metadata)
    if (
        not stat.S_ISREG(metadata.st_mode)
        or path.is_symlink()
        or metadata.st_uid != os.getuid()
        or metadata.st_nlink != 1
        or stat.S_IMODE(metadata.st_mode) != 0o600
    ):
        fail("authority lock is unsafe")
    lock = load_json_text(
        path.read_text(encoding="utf-8"),
        "authority lock",
    )
    if not isinstance(lock, dict) or set(lock) != LOCK_KEYS:
        fail("authority lock has an unexpected schema")
    if not isinstance(lock["ownerPid"], int) or lock["ownerPid"] < 1:
        fail("authority lock owner PID is invalid")
    parse_utc(lock["createdAt"], "authority lock creation time")
    return path, lock


def require_lock(directory, run_id, token):
    path, lock = load_lock(directory, run_id)
    if lock["token"] != token:
        fail("authority lock token mismatch")
    return path


def process_is_alive(process_id):
    try:
        os.kill(process_id, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def acquire_lock_file(directory, run_id, owner_pid):
    path = lock_path(directory, run_id)
    if path.exists() or path.is_symlink():
        _, existing = load_lock(directory, run_id)
        if process_is_alive(existing["ownerPid"]):
            fail("authority lock is held by a live process")
        fail("authority lock owner is gone; clear the exact stale lock before retrying")
    token = secrets.token_hex(32)
    atomic_create(
        path,
        {
            "token": token,
            "ownerPid": owner_pid,
            "createdAt": utc_text(utc_now()),
        },
    )
    return token


def update_record_with_lock(directory, run_id, token, transform):
    require_lock(directory, run_id, token)
    path = record_path(directory, run_id)
    record = load_record(directory, run_id)
    updated = transform(record)
    atomic_replace(path, updated)
    return updated


def command_validate_request(args):
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    request_path = Path(args.request)
    require_outside_repo(request_path, args.repo_root, "request file")
    request = load_json_file(
        request_path,
        "request file",
        private=True,
    )
    normalized = validate_request_data(
        request,
        policy,
        args.repository,
        args.current_master,
    )
    write_private_json(args.output, normalized, args.repo_root)


def command_preflight_root(args):
    ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=True,
    )


def command_request_operation(args):
    request_path = Path(args.request)
    require_outside_repo(request_path, args.repo_root, "request file")
    request = load_json_file(
        request_path,
        "request file",
        private=True,
    )
    if not isinstance(request, dict) or set(request) != REQUEST_KEYS:
        fail("request has an unexpected schema")
    validate_scalar_string(
        request["operation"],
        "request operation",
        allow_empty=False,
    )
    print(request["operation"])


def command_write_inputs(args):
    normalized = load_json_file(
        args.normalized,
        "normalized request",
        private=True,
    )
    if not isinstance(normalized, dict) or set(normalized) != NORMALIZED_KEYS:
        fail("normalized request has an unexpected schema")
    if normalized["schemaVersion"] != NORMALIZED_SCHEMA:
        fail("normalized request schema version is unsupported")
    output = Path(args.output)
    if not output.is_absolute():
        fail("input payload output path must be absolute")
    require_outside_repo(output, args.repo_root, "input payload")
    if output.exists() or output.is_symlink():
        fail("input payload output already exists")
    descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        payload = canonical_json(normalized["dispatchInputs"]).encode("utf-8")
        with os.fdopen(descriptor, "wb", closefd=True) as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        try:
            os.close(descriptor)
        except OSError:
            pass
        try:
            output.unlink()
        except FileNotFoundError:
            pass
        raise


def git_is_ancestor(repo_root, ancestor, descendant):
    try:
        result = subprocess.run(
            [
                "git", "-C", str(repo_root), "merge-base",
                "--is-ancestor", ancestor, descendant,
            ],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        fail("incident continuation control ancestry is unavailable")
    if result.returncode not in {0, 1}:
        fail("incident continuation control ancestry is unavailable")
    return result.returncode == 0


def order_legacy_incident_leaves(leaves, repo_root):
    if not leaves:
        return []
    if repo_root is None:
        fail("incident continuation control ancestry is unavailable")
    if any(
        record["schemaVersion"] != RECORD_SCHEMA_V1
        or record["state"] != "consumed"
        or record["inflightApproval"] is not None
        or not any(
            receipt["operation"] == INCIDENT_OPERATION
            and str(receipt["runId"]) == str(record["runId"])
            for receipt in record["approvals"]
        )
        for record in leaves
    ):
        fail("incident continuation authority lineage is ambiguous")
    ordered = sorted(
        leaves,
        key=lambda record: (
            parse_utc(record["createdAt"], "authority creation time"),
            int(record["runId"]),
        ),
    )
    if len({record["controlSha"] for record in ordered}) != len(ordered):
        fail("incident continuation authority lineage is ambiguous")
    for earlier, later in zip(ordered, ordered[1:]):
        if (
            int(earlier["runId"]) >= int(later["runId"])
            or not git_is_ancestor(
                repo_root, earlier["controlSha"], later["controlSha"]
            )
        ):
            fail("incident continuation authority lineage is ambiguous")
    return ordered


def incident_continuation_resolution(
    directory, normalized, repo_root=None
):
    if normalized["operation"] != INCIDENT_OPERATION:
        return None, []
    eligible = []
    referenced = set()
    for candidate in sorted(directory.glob("*.json")):
        run_id = candidate.stem
        if (
            run_id.startswith("request-")
            or run_id.startswith("spent-")
            or run_id.startswith("incident-spent-")
            or not POSITIVE_INTEGER.fullmatch(run_id)
        ):
            continue
        record = load_record(directory, run_id)
        if (
            record["repository"] != normalized["repository"]
            or record["operation"] != INCIDENT_OPERATION
        ):
            continue
        if record["schemaVersion"] == RECORD_SCHEMA_V6:
            referenced.add(str(record["continuation"]["predecessorRunId"]))
            referenced.update(
                str(item["runId"])
                for item in record["continuation"]["accessCleanupLineage"]
            )
        if (
            record["state"] in {"issued", "consumed"}
            and incident_lineage_inputs(record["inputs"])
            == incident_lineage_inputs(normalized["inputs"])
        ):
            eligible.append(record)
    leaves = [
        record
        for record in eligible
        if str(record["runId"]) not in referenced
    ]
    if not eligible:
        return None, []
    if len(leaves) == 1:
        return leaves[0], leaves
    ordered = order_legacy_incident_leaves(leaves, repo_root)
    return ordered[-1], ordered


def incident_continuation_candidate(
    directory, normalized, repo_root=None
):
    candidate, _ = incident_continuation_resolution(
        directory, normalized, repo_root
    )
    return candidate


def load_incident_predecessor_run(path, predecessor):
    run = load_json_file(
        path,
        "incident continuation predecessor run",
        private=True,
    )
    validate_run_against_record(run, predecessor)
    if (
        run.get("status") != "completed"
        or run.get("conclusion") not in {"failure", "cancelled"}
        or int(run.get("run_attempt", 0)) != 1
    ):
        fail(
            "incident continuation predecessor must be an exact "
            "first-attempt terminal failure or cancellation"
        )
    return run


def load_incident_control_handoff(
    repo_root, directory, predecessor_control, current_control
):
    verifier = Path(repo_root) / INCIDENT_VERIFIER_PATH
    if not verifier.is_file() or verifier.is_symlink():
        fail("incident continuation control verifier is unavailable")
    try:
        with tempfile.TemporaryDirectory(
            prefix=".incident-handoff-",
            dir=directory,
        ) as scratch:
            environment = dict(os.environ)
            environment["TMPDIR"] = scratch
            result = subprocess.run(
                [
                    sys.executable,
                    str(verifier),
                    "verify-control-handoff",
                    "--repo-root",
                    str(repo_root),
                    "--from-control-sha",
                    predecessor_control,
                    "--to-control-sha",
                    current_control,
                    "--scratch-dir",
                    scratch,
                ],
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=environment,
            )
    except OSError:
        fail("unable to execute incident continuation control verifier")
    if result.returncode != 0:
        fail("incident continuation control handoff was rejected")
    proof = load_json_text(
        result.stdout, "incident continuation control handoff"
    )
    return validate_control_handoff_proof(proof)


def load_incident_exclusivity(path, normalized, predecessor_run_id):
    proof = validate_incident_exclusivity(
        load_json_file(
            path,
            "incident continuation exclusivity proof",
            private=True,
        )
    )
    observed = parse_utc(
        proof["observedAt"], "incident continuation exclusivity time"
    )
    age = (utc_now() - observed).total_seconds()
    if age < -5 or age > 300:
        fail("incident continuation exclusivity proof is not current")
    if (
        proof["repository"] != normalized["repository"]
        or proof["controlSha"] != normalized["controlSha"]
        or str(proof["predecessorRunId"]) != str(predecessor_run_id)
    ):
        fail("incident continuation exclusivity binding differs")
    return proof


def build_incident_continuation(
    args, policy, normalized, directory, predecessor
):
    if (
        args.incident_predecessor_run_json is None
        or args.incident_exclusivity_json is None
    ):
        fail(
            "incident continuation requires exact predecessor and "
            "production exclusivity evidence"
        )
    verify_record(
        predecessor,
        policy,
        args.repository,
        predecessor["controlSha"],
        predecessor["workflowId"],
        predecessor["workflowBlobSha"],
        retirement_only=True,
    )
    if predecessor["state"] == "consumed" and not any(
        receipt["operation"] == INCIDENT_OPERATION
        and str(receipt["runId"]) == str(predecessor["runId"])
        for receipt in predecessor["approvals"]
    ):
        fail("consumed incident predecessor lacks its exact approval receipt")
    selected, lineage_predecessors = incident_continuation_resolution(
        directory, normalized, getattr(args, "repo_root", None)
    )
    if (
        selected is None
        or evidence_digest(selected) != evidence_digest(predecessor)
    ):
        fail("incident continuation predecessor changed")
    for lineage_predecessor in lineage_predecessors:
        verify_record(
            lineage_predecessor,
            policy,
            args.repository,
            lineage_predecessor["controlSha"],
            lineage_predecessor["workflowId"],
            lineage_predecessor["workflowBlobSha"],
            retirement_only=True,
        )
    predecessor_run = load_incident_predecessor_run(
        args.incident_predecessor_run_json, predecessor
    )
    handoff = load_incident_control_handoff(
        args.repo_root,
        directory,
        predecessor["controlSha"],
        normalized["controlSha"],
    )
    exclusivity = load_incident_exclusivity(
        args.incident_exclusivity_json,
        normalized,
        predecessor["runId"],
    )
    access_cleanup_lineage = build_incident_access_cleanup_lineage(
        predecessor,
        lineage_predecessors=lineage_predecessors,
    )
    generation = len(access_cleanup_lineage)
    continuation = {
        "schemaVersion": INCIDENT_CONTINUATION_SCHEMA,
        "generation": generation,
        "predecessorRunId": predecessor["runId"],
        "predecessorAuthoritySha256": evidence_digest(predecessor),
        "predecessorAuthorityState": predecessor["state"],
        "predecessorRunSha256": evidence_digest(predecessor_run),
        "predecessorConclusion": predecessor_run["conclusion"],
        "predecessorControlSha": predecessor["controlSha"],
        "predecessorInputHash": predecessor["inputHash"],
        "predecessorWorkflowId": predecessor["workflowId"],
        "predecessorWorkflowBlobSha": predecessor["workflowBlobSha"],
        "manifestSha256": handoff["manifestSha256"],
        "manifestOwnerRunId": handoff["journalIdentity"]["ownerRunId"],
        "journalIdentitySha256": handoff["journalIdentitySha256"],
        "controlHandoff": handoff,
        "controlHandoffSha256": evidence_digest(handoff),
        "exclusivity": exclusivity,
        "exclusivitySha256": evidence_digest(exclusivity),
        "accessCleanupLineage": access_cleanup_lineage,
        "accessCleanupLineageSha256": evidence_digest(
            access_cleanup_lineage
        ),
        "dispatchInputs": {
            "incident_continuation_run_id": str(predecessor["runId"]),
            "incident_continuation_authority_sha256":
                evidence_digest(predecessor),
            "incident_continuation_control_sha":
                predecessor["controlSha"],
            "incident_continuation_journal_identity_sha256":
                handoff["journalIdentitySha256"],
            "incident_continuation_generation": str(generation),
            "incident_access_cleanup_lineage_json": json.dumps(
                access_cleanup_lineage,
                sort_keys=True,
                separators=(",", ":"),
            ),
        },
    }
    return validate_incident_continuation_shape(continuation)


def build_dispatch_record(
    normalized,
    policy,
    repository,
    workflow_id,
    workflow_blob_sha,
    run_id,
    run_url,
    continuation=None,
):
    request = {key: normalized[key] for key in REQUEST_KEYS}
    request["schemaVersion"] = REQUEST_SCHEMA
    display_title = render_template(
        policy["titleTemplate"],
        request,
        run_id=run_id,
    )
    created_at = utc_now()
    record = {
        "schemaVersion": (
            RECORD_SCHEMA_V6
            if continuation is not None
            else RECORD_SCHEMA
        ),
        "repository": repository,
        "operation": policy["operation"],
        "workflow": policy["workflow"],
        "workflowId": int(workflow_id),
        "workflowBlobSha": workflow_blob_sha,
        "event": policy["event"],
        "environment": policy["environment"],
        "runId": int(run_id),
        "runUrl": run_url,
        "runAttempt": 1,
        "displayTitle": display_title,
        "controlSha": normalized["controlSha"],
        "subjectSha": normalized["subjectSha"],
        "targetSha": normalized["targetSha"],
        "inputs": normalized["inputs"],
        "inputHash": normalized["inputHash"],
        "authorityOwner": AUTHORITY_OWNER,
        "createdAt": utc_text(created_at),
        "expiresAt": utc_text(
            created_at + dt.timedelta(seconds=AUTHORITY_TTL_SECONDS)
        ),
        "state": "claimed",
        "version": 1,
        "approvals": [],
        "inflightApproval": None,
    }
    if continuation is not None:
        record["continuation"] = continuation
    return record


def claim_request_under_lock(
    args,
    policy,
    normalized,
    directory,
    workflow_id,
    key,
    path,
    prepared=None,
):
    replace_retired = False
    replace_incident = False
    spent_intent = None
    continuation = None
    predecessor = (
        incident_continuation_candidate(
            directory, normalized, getattr(args, "repo_root", None)
        )
    )
    if predecessor is not None:
        continuation = build_incident_continuation(
            args, policy, normalized, directory, predecessor
        )
    elif (
        getattr(args, "incident_predecessor_run_json", None) is not None
        or getattr(args, "incident_exclusivity_json", None) is not None
    ):
        fail("incident continuation evidence has no exact predecessor")
    if path.exists() or path.is_symlink():
        intent = verify_intent(
            load_intent(directory, key),
            normalized,
            policy,
            args.repository,
            args.current_master,
            workflow_id,
            args.workflow_blob_sha,
        )
        if continuation is not None:
            if (
                intent["schemaVersion"]
                == INCIDENT_CONTINUATION_INTENT_SCHEMA
                and intent["continuation"] == continuation
            ):
                print(
                    canonical_json(
                        {
                            "capturePath": str(
                                directory / intent["captureFile"]
                            ),
                            "continuationInputs": continuation[
                                "dispatchInputs"
                            ],
                            "created": False,
                            "requestKey": key,
                            "state": intent["state"],
                            "version": intent["version"],
                        }
                    )
                )
                return
            if (
                intent["state"] != "bound"
                or str(intent["runId"])
                != str(continuation["predecessorRunId"])
            ):
                fail(
                    "incident continuation cannot replace a different "
                    "dispatch generation"
                )
            replace_incident = True
            spent_intent = intent
        replace_retired = prepared is not None and retired_bound_intent(directory, intent)
        if replace_retired:
            spent_intent = intent
        if not replace_retired and not replace_incident:
            print(
                canonical_json(
                    {
                        "capturePath": str(directory / intent["captureFile"]),
                        "continuationInputs": (
                            intent["continuation"]["dispatchInputs"]
                            if intent["schemaVersion"]
                            == INCIDENT_CONTINUATION_INTENT_SCHEMA
                            else {}
                        ),
                        "created": False,
                        "requestKey": key,
                        "state": intent["state"],
                        "version": intent["version"],
                    }
                )
            )
            return
    blocking_matches = find_blocking_authorities(
        directory, normalized, getattr(args, "repo_root", None)
    )
    if continuation is not None:
        blocking_matches = [
            match
            for match in blocking_matches
            if not (
                str(match[0])
                == str(continuation["predecessorRunId"])
                and match[1]
                == continuation["predecessorAuthorityState"]
            )
        ]
    if blocking_matches:
        authority, state = blocking_matches[0]
        fail(
            f"dispatch is blocked by {state} authority {authority}; "
            "do not redispatch"
        )
    capture_name = f"dispatch-{secrets.token_hex(16)}.log"
    capture_path = directory / capture_name
    create_private_file(capture_path)
    created_at = utc_now()
    intent = {
        "schemaVersion": (
            PREPARED_INTENT_SCHEMA
            if prepared is not None
            else (
                INCIDENT_CONTINUATION_INTENT_SCHEMA
                if continuation is not None
                else INTENT_SCHEMA
            )
        ),
        "requestKey": key,
        "repository": args.repository,
        "operation": policy["operation"],
        "workflow": policy["workflow"],
        "workflowId": int(workflow_id),
        "workflowBlobSha": args.workflow_blob_sha,
        "event": policy["event"],
        "environment": policy["environment"],
        "controlSha": normalized["controlSha"],
        "subjectSha": normalized["subjectSha"],
        "targetSha": normalized["targetSha"],
        "inputs": normalized["inputs"],
        "inputHash": normalized["inputHash"],
        "displayTitleTemplate": normalized["displayTitleTemplate"],
        "authorityOwner": AUTHORITY_OWNER,
        "createdAt": utc_text(created_at),
        "expiresAt": utc_text(
            created_at + dt.timedelta(seconds=(
                PREPARED_TTL_SECONDS if prepared is not None else AUTHORITY_TTL_SECONDS
            ))
        ),
        "state": "prepared" if prepared is not None else "dispatching",
        "version": 1,
        "ownerPid": args.owner_pid,
        "captureFile": capture_name,
        "dispatchStatus": None,
        "runId": None,
        "runUrl": None,
    }
    if continuation is not None:
        intent["continuation"] = continuation
    if prepared is not None:
        seal = {
            **prepared,
            **{name: intent[name] for name in (
                "requestKey", "inputHash", "controlSha", "workflowId",
                "workflowBlobSha", "captureFile", "createdAt", "expiresAt", "ownerPid",
            )},
            "workflowPath": PREPARED_TRANSITION_WORKFLOWS[policy["workflow"]],
            "captureIdentity": file_identity(capture_path),
            "intentIdentitySha256": immutable_intent_digest(intent),
        }
        seal["sealSha256"] = evidence_digest(seal)
        intent["preparedSeal"] = seal
        validate_prepared_seal(intent)
    try:
        if replace_retired:
            preserve_spent_intent(directory, spent_intent)
            atomic_replace(path, intent)
        elif replace_incident:
            preserve_incident_spent_intent(
                directory, spent_intent, predecessor
            )
            atomic_replace(path, intent)
        else:
            atomic_create(path, intent)
    except BaseException:
        try:
            durable_unlink(capture_path)
        except FileNotFoundError:
            pass
        raise
    print(
        canonical_json(
            {
                "capturePath": str(capture_path),
                "continuationInputs": (
                    continuation["dispatchInputs"]
                    if continuation is not None
                    else {}
                ),
                "created": True,
                "requestKey": key,
                "state": intent["state"],
                "version": intent["version"],
            }
        )
    )


def command_claim_request(args):
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    normalized = load_normalized(
        args.normalized,
        policy,
        args.repository,
        args.current_master,
    )
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=True,
    )
    workflow_id = str(args.workflow_id)
    if not POSITIVE_INTEGER.fullmatch(workflow_id):
        fail("workflow ID must be a positive integer")
    if not re.fullmatch(r"[0-9a-f]{40}", args.workflow_blob_sha):
        fail("workflow blob SHA must be a full lowercase Git object ID")
    if args.owner_pid < 1:
        fail("dispatch intent owner PID must be positive")
    key = request_key(normalized)
    path = intent_path(directory, key)
    with repository_claim_lock(directory):
        claim_request_under_lock(
            args,
            policy,
            normalized,
            directory,
            workflow_id,
            key,
            path,
        )


def special_request(args, policy, normalized):
    require_outside_repo(args.request, args.repo_root, "request file")
    request = load_json_file(args.request, "request file", exact_mode=0o600)
    if validate_request_data(request, policy, args.repository, args.current_master) != normalized:
        fail("prepared request changed after normalization")
    # Recheck the exact transport file, not just the request it was derived from.
    inputs = load_json_file(args.inputs_file, "dispatch inputs", exact_mode=0o600)
    if inputs != normalized["dispatchInputs"]:
        fail("prepared dispatch inputs changed")
    return request


def special_context(args):
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    if policy["workflow"] not in PREPARED_TRANSITION_WORKFLOWS:
        fail(
            "prepared lifecycle is restricted to policy-resolved frozen "
            "disabled-transition operations"
        )
    if not POSITIVE_INTEGER.fullmatch(str(args.workflow_id)) or not FULL_SHA.fullmatch(args.workflow_blob_sha):
        fail("prepared workflow identity is malformed")
    normalized = load_normalized(
        args.normalized, policy, args.repository, args.current_master,
    )
    request = special_request(args, policy, normalized)
    return policy, normalized, request


def read_transition_observation(args, state, workflow):
    if workflow not in PREPARED_TRANSITION_WORKFLOWS:
        fail("transition observation target is not a frozen disabled-transition workflow")
    expected_path = PREPARED_TRANSITION_WORKFLOWS[workflow]
    observation = load_json_file(args.observation_json, "transition observation", exact_mode=0o600)
    if not isinstance(observation, dict) or set(observation) != {
        "schemaVersion", "repository", "controlSha", "inventorySha256",
        "target", "candidates", "workflows", "blockers",
    }:
        fail("transition observation schema is invalid")
    if (
        observation["schemaVersion"] != TRANSITION_OBSERVATION_SCHEMA
        or observation["repository"] != args.repository
        or observation["controlSha"] != args.current_master
        or observation["blockers"] != []
    ):
        fail("transition observation does not prove exclusive current control")
    if observation["target"] != {"workflow": workflow, "path": expected_path}:
        fail("transition observation target does not match the requested operation")
    validate_candidates(observation["candidates"])
    require_digest(observation["inventorySha256"], "inventory policy")
    expected_workflow = {"id": int(args.workflow_id), "path": expected_path, "state": state}
    if observation["workflows"] != [expected_workflow] * len(observation["candidates"]):
        fail("transition observed workflow identity/state mismatch")
    return observation


def command_prepare_disabled_ghosts(args):
    policy, normalized, request = special_context(args)
    observation = read_transition_observation(args, "disabled_manually", policy["workflow"])
    require_exact_integer(args.owner_pid, "prepared owner PID", minimum=1)
    directory = ensure_authority_dir(args.authority_dir, args.repo_root, create=True)
    key = request_key(normalized)
    with repository_claim_lock(directory, nonblocking=True):
        # Includes every repository intent, including stale/expired prepares.
        # A repeated prepare must never renew a prepared generation. Only an
        # exact retired bound record can admit a distinct, newly sealed one.
        if find_blocking_authorities(
            directory, normalized, getattr(args, "repo_root", None)
        ):
            fail("prepared request is blocked by existing repository authority")
        special_request(args, policy, normalized)
        prepared = {
            "requestSha256": evidence_digest(request),
            "requestFile": file_identity(args.request),
            "policySha256": evidence_digest(policy),
            "inventorySha256": observation["inventorySha256"],
            "candidates": observation["candidates"],
            "candidateSetSha256": evidence_digest(observation["candidates"]),
        }
        claim_request_under_lock(
            args, policy, normalized, directory, args.workflow_id,
            key, intent_path(directory, key), prepared=prepared,
        )


def prepared_snapshot(directory, key, intent):
    # File identity closes replacement/ABA races even if the JSON is identical.
    return evidence_digest({"intent": intent, "file": file_identity(intent_path(directory, key))})


def require_prepared_capture(directory, intent):
    if intent["schemaVersion"] != PREPARED_INTENT_SCHEMA or intent["state"] != "prepared":
        fail("only a prepared v2 intent is eligible")
    if intent["dispatchStatus"] is not None or intent["runId"] is not None or intent["runUrl"] is not None:
        fail("prepared intent has ambiguous dispatch metadata")
    if without_device(file_identity(directory / intent["captureFile"])) != without_device(
        intent["preparedSeal"]["captureIdentity"]
    ):
        fail("prepared capture generation changed or is not pristine")


def require_prepared_lifetime(intent):
    now = utc_now()
    if not parse_utc(intent["createdAt"], "prepared creation") <= now < parse_utc(intent["expiresAt"], "prepared expiry"):
        fail("prepared intent is expired or not yet valid; disable and discard explicitly")


def verify_prepared_checkpoint(args, *, dispatch):
    policy, normalized, request = special_context(args)
    observation = read_transition_observation(args, "active", policy["workflow"])
    directory = ensure_authority_dir(args.authority_dir, args.repo_root, create=False)
    key = request_key(normalized)
    # Never wait behind another operation with already-collected POST evidence.
    # Contention is a pre-CAS failure and requires a fresh whole checkpoint.
    with repository_claim_lock(directory, nonblocking=True):
        intent = verify_intent(
            load_intent(directory, key), normalized, policy, args.repository,
            args.current_master, args.workflow_id, args.workflow_blob_sha,
        )
        require_prepared_capture(directory, intent)
        seal = intent["preparedSeal"]
        require_prepared_lifetime(intent)
        special_request(args, policy, normalized)
        if (
            seal["requestSha256"] != evidence_digest(request)
            or seal["requestFile"] != file_identity(args.request)
            or seal["policySha256"] != evidence_digest(policy)
            or seal["inventorySha256"] != observation["inventorySha256"]
            or seal["candidates"] != observation["candidates"]
        ):
            fail("prepared sealed request/policy/inventory/evidence drift")
        blockers = find_blocking_authorities(
            directory, normalized, getattr(args, "repo_root", None)
        )
        if blockers != [(f"intent:{key}", "prepared")]:
            fail("prepared intent no longer owns repository exclusivity")
        snapshot = prepared_snapshot(directory, key, intent)
        if dispatch:
            if snapshot != args.expected_snapshot:
                fail("prepared intent generation/version changed between checkpoints")
            require_exact_integer(args.owner_pid, "dispatch owner PID", minimum=1)
            # Request and repository scans can be slow. Their entry-time clock
            # cannot authorize a CAS at or after the exact expiry boundary.
            require_prepared_lifetime(intent)
            intent["state"] = "dispatching"
            intent["ownerPid"] = args.owner_pid
            intent["version"] += 1
            atomic_replace(intent_path(directory, key), intent)
        print(canonical_json({
            "snapshot": snapshot,
            "state": intent["state"],
            "version": intent["version"],
            "capturePath": str(directory / intent["captureFile"]),
            "continuationInputs": (
                intent["continuation"]["dispatchInputs"]
                if "continuation" in intent
                else {}
            ),
        }))


def command_verify_prepared(args):
    verify_prepared_checkpoint(args, dispatch=False)


def command_dispatch_prepared(args):
    verify_prepared_checkpoint(args, dispatch=True)


def matching_prepared_request(args, directory, *, bound=False):
    require_outside_repo(args.request, args.repo_root, "request file")
    request = load_json_file(args.request, "request file", exact_mode=0o600)
    if not isinstance(request, dict) or set(request) != REQUEST_KEYS or request["schemaVersion"] != REQUEST_SCHEMA:
        fail("discard request schema is invalid")
    if request["repository"] != args.repository:
        fail("discard repository mismatch")
    key = request_key({**request, "inputHash": canonical_input_hash(workflow_dispatch_inputs(request["inputs"]))})
    intent = load_intent(directory, key)
    if bound:
        if intent["schemaVersion"] != PREPARED_INTENT_SCHEMA or intent["state"] != "bound":
            fail("zero-execution retirement requires an exact bound prepared intent")
    else:
        require_prepared_capture(directory, intent)
    if (
        intent["workflowId"] != int(args.workflow_id)
        or intent["workflow"] not in PREPARED_TRANSITION_WORKFLOWS
        or args.workflow_path != PREPARED_TRANSITION_WORKFLOWS[intent["workflow"]]
        or any(request[name] != intent[name] for name in REQUEST_KEYS - {"schemaVersion"})
        or intent["preparedSeal"]["requestSha256"] != evidence_digest(request)
        or intent["preparedSeal"]["requestFile"] != file_identity(args.request)
    ):
        fail("discard request/intent identity or safe metadata mismatch")
    return key, intent


def command_prepared_context(args):
    directory = ensure_authority_dir(args.authority_dir, args.repo_root, create=False)
    with repository_claim_lock(directory, nonblocking=True):
        key, intent = matching_prepared_request(args, directory)
        print(prepared_snapshot(directory, key, intent))


def command_discard_prepared(args):
    directory = ensure_authority_dir(args.authority_dir, args.repo_root, create=False)
    with repository_claim_lock(directory, nonblocking=True):
        key, intent = matching_prepared_request(args, directory)
        if prepared_snapshot(directory, key, intent) != args.expected_snapshot:
            fail("prepared generation/version changed before discard")
        # No provider mutation. Age and old control SHA do not release authority
        # implicitly, but also cannot prevent this explicit, disabled cleanup.
        durable_unlink(intent_path(directory, key))
        durable_unlink(directory / intent["captureFile"])
    print("dispatch=DISCARDED authority_state=absent")


def zero_execution_capture(directory, intent):
    path = directory / intent["captureFile"]
    identity = file_identity(path)
    if not same_persisted_generation(identity, intent["preparedSeal"]["captureIdentity"]):
        fail("zero-execution capture generation was replaced")
    contents = path.read_bytes()
    run_ids = set(re.findall(
        rf"https://github\.com/{re.escape(intent['repository'])}/actions/runs/([1-9][0-9]*)",
        contents.decode("utf-8", errors="replace"),
    ))
    if run_ids != {str(intent["runId"])} or file_identity(path) != identity:
        fail("zero-execution capture does not identify the exact stable bound run")
    return {"identity": identity, "sha256": hashlib.sha256(contents).hexdigest()}


def zero_execution_context(args, directory):
    key, intent = matching_prepared_request(args, directory, bound=True)
    record = bound_intent_record(directory, intent)
    if record["schemaVersion"] != RECORD_SCHEMA_V1 or record["state"] != "consumed":
        fail("zero-execution retirement requires consumed v1 authority")
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    if intent["preparedSeal"]["policySha256"] != evidence_digest(policy):
        fail("zero-execution policy differs from the prepared seal")
    verify_record(
        record, policy, args.repository, record["controlSha"],
        args.workflow_id, intent["workflowBlobSha"], retirement_only=True,
    )
    validate_zero_execution_receipts(record)
    capture = zero_execution_capture(directory, intent)
    snapshot = evidence_digest({
        "intent": prepared_snapshot(directory, key, intent),
        "record": record, "recordFile": file_identity(record_path(directory, record["runId"])),
        "capture": capture, "requestFile": file_identity(args.request),
    })
    return key, intent, record, policy, capture, snapshot


def command_zero_execution_context(args):
    directory = ensure_authority_dir(args.authority_dir, args.repo_root, create=False)
    with repository_claim_lock(directory, nonblocking=True):
        _, _, record, _, _, snapshot = zero_execution_context(args, directory)
        print(canonical_json({
            "runId": record["runId"], "version": record["version"],
            "controlSha": record["controlSha"], "workflowBlobSha": record["workflowBlobSha"],
            "snapshot": snapshot,
        }))


def validate_zero_execution_receipts(record):
    if not record["approvals"] or record["inflightApproval"] is not None:
        fail("zero-execution retirement requires preserved approval and no inflight claim")
    for approval in record["approvals"]:
        if (
            approval["runId"] != record["runId"]
            or approval["operation"] != record["operation"]
            or parse_utc(approval["approvedAt"], "approval time")
            < parse_utc(record["createdAt"], "authority creation time")
        ):
            fail("zero-execution receipt is not bound to the original run and operation")


def validate_zero_execution_observation(record, observation, current_master):
    if (
        not isinstance(observation, dict)
        or set(observation) != ZERO_EXECUTION_OBSERVATION_KEYS
        or observation["schemaVersion"] != ZERO_EXECUTION_EVIDENCE_SCHEMA
        or record["workflow"] not in PREPARED_TRANSITION_WORKFLOWS
        or not isinstance(current_master, str)
        or not FULL_SHA.fullmatch(current_master)
    ):
        fail("zero-execution observation schema or control is invalid")
    path = PREPARED_TRANSITION_WORKFLOWS[record["workflow"]]
    workflow = observation["workflow"]
    if not isinstance(workflow, dict) or any(workflow.get(name) != value for name, value in (
        ("id", record["workflowId"]), ("path", path), ("state", "disabled_manually"),
    )):
        fail("zero-execution workflow identity or disabled state mismatch")
    specification, _ = validate_historical_unmaterialized_workflow(
        path, observation["historicalWorkflow"], blob_sha=record["workflowBlobSha"],
    )
    source, _ = decode_historical_workflow(
        observation["historicalWorkflow"], path, expected_blob_sha=record["workflowBlobSha"],
    )
    job_guard = (
        rf"^  {re.escape(specification['job'])}:\n"
        r"    if: github\.run_attempt == 1[ \t]*$"
    )
    if len(re.findall(job_guard, source, re.MULTILINE)) != 1:
        fail("zero-execution historical workflow lacks its exact first-attempt job guard")
    # A duplicate job-level condition could override the first-attempt guard.
    if len(re.findall(r"^    if:", source, re.MULTILINE)) != 1:
        fail("zero-execution historical workflow has ambiguous job conditions")
    if current_master == record["controlSha"]:
        if observation["compare"] is not None:
            fail("same-control retirement has unexpected ancestry evidence")
    else:
        validate_strict_ancestor_compare(
            observation["compare"], record["controlSha"], current_master,
        )

    latest = observation["run"]
    if not isinstance(latest, dict):
        fail("zero-execution latest run is malformed")
    count = require_exact_integer(latest.get("run_attempt"), "latest attempt", minimum=1)
    if count > ZERO_EXECUTION_MAX_ATTEMPTS:
        fail("zero-execution attempt history exceeds the bounded limit")
    validate_run_against_record(latest, record, expected_attempt=count)
    attempts = observation["attempts"]
    if not isinstance(attempts, list) or len(attempts) != count:
        fail("zero-execution attempt history is incomplete")
    nonsuccess = {
        "failure", "cancelled", "timed_out", "action_required",
        "startup_failure", "stale", "skipped", "neutral",
    }
    job_ids = set()
    for number, attempt in enumerate(attempts, 1):
        if not isinstance(attempt, dict) or set(attempt) != {"run", "jobs"}:
            fail("zero-execution attempt evidence is malformed")
        run = attempt["run"]
        if not isinstance(run, dict):
            fail("zero-execution attempt run is malformed")
        if require_exact_integer(run.get("run_attempt"), "run attempt", minimum=1) != number:
            fail("zero-execution attempts are missing, duplicated or reordered")
        validate_run_against_record(run, record, expected_attempt=number)
        allowed = nonsuccess if number == 1 else {"skipped"}
        if run.get("status") != "completed" or run.get("conclusion") not in allowed:
            fail("zero-execution attempt is active, successful or not skipped")
        jobs = attempt["jobs"]
        if (
            not isinstance(jobs, dict)
            or type(jobs.get("total_count")) is not int
            or jobs["total_count"] != 1
            or not isinstance(jobs.get("jobs"), list)
            or len(jobs["jobs"]) != 1
        ):
            fail("zero-execution jobs do not completely identify the one protected job")
        job = jobs["jobs"][0]
        if not isinstance(job, dict):
            fail("zero-execution job is malformed")
        job_id = require_exact_integer(job.get("id"), "job ID", minimum=1)
        if job_id in job_ids:
            fail("zero-execution history contains duplicate jobs")
        job_ids.add(job_id)
        if (
            type(job.get("run_id")) is not int or job["run_id"] != record["runId"]
            or type(job.get("run_attempt")) is not int or job["run_attempt"] != number
            or job.get("name") != specification["job"]
            or job.get("status") != "completed" or job.get("conclusion") not in allowed
            or "steps" not in job or job["steps"] != []
            or "runner_id" not in job
            or not (job["runner_id"] is None or type(job["runner_id"]) is int and job["runner_id"] == 0)
            or "runner_name" not in job or job["runner_name"] not in (None, "")
        ):
            fail("zero-execution job has execution evidence or incomplete identity")
    if latest.get("status") != "completed" or latest.get("conclusion") != attempts[-1]["run"]["conclusion"]:
        fail("zero-execution latest run disagrees with its terminal attempt")
    if observation["pending"] != []:
        fail("zero-execution run still has pending deployments")
    artifacts = observation["artifacts"]
    if (
        not isinstance(artifacts, dict)
        or type(artifacts.get("total_count")) is not int
        or artifacts["total_count"] != 0
        or artifacts.get("artifacts") != []
    ):
        fail("zero-execution run has artifacts or incomplete artifact evidence")
    if not isinstance(observation["approvals"], list) or not all(
        isinstance(review, dict) for review in observation["approvals"]
    ):
        fail("zero-execution approval history is malformed")


def zero_execution_retirement_digest(record, retirement):
    return evidence_digest({
        "schemaVersion": RECORD_SCHEMA_V4,
        "authority": {name: record[name] for name in RECORD_V1_KEYS - {"schemaVersion", "state", "version"}},
        "retirement": {name: value for name, value in retirement.items() if name != "evidenceDigest"},
    })


def validate_zero_execution_retirement(record):
    retirement = record["retirement"]
    if (
        record["state"] != "retired"
        or not isinstance(retirement, dict)
        or set(retirement) != ZERO_EXECUTION_RETIREMENT_KEYS
        or retirement["reason"] != "approved-zero-execution"
        or type(retirement["recordVersion"]) is not int
        or retirement["recordVersion"] < 1
        or record["version"] != retirement["recordVersion"] + 1
    ):
        fail("approved-zero-execution retirement has an invalid schema or version")
    for name in ("evidenceDigest", "intentDigest", "captureSha256", "secondObservationDigest"):
        require_digest(retirement[name], name)
    validate_zero_execution_receipts(record)
    verify_record(
        record, retirement["policy"], record["repository"], record["controlSha"],
        record["workflowId"], record["workflowBlobSha"],
    )
    retired_at = parse_utc(retirement["retiredAt"], "zero-execution retirement time")
    if any(retired_at < parse_utc(receipt["approvedAt"], "approval time") for receipt in record["approvals"]):
        fail("zero-execution retirement predates approval")
    validate_zero_execution_observation(
        record, retirement["evidence"], retirement["masterShaAtRetirement"],
    )
    if (
        retirement["secondObservationDigest"] != evidence_digest(retirement["evidence"])
        or retirement["evidenceDigest"] != zero_execution_retirement_digest(record, retirement)
    ):
        fail("zero-execution retirement digest does not match its full evidence")


def command_retire_zero_execution(args):
    directory = ensure_authority_dir(args.authority_dir, args.repo_root, create=False)
    first = load_json_file(args.first_observation, "first zero-execution observation", exact_mode=0o600)
    second = load_json_file(args.second_observation, "second zero-execution observation", exact_mode=0o600)
    if file_identity(args.first_observation) == file_identity(args.second_observation):
        fail("zero-execution retirement requires two separately collected observations")
    with repository_claim_lock(directory, nonblocking=True):
        key, intent, record, policy, capture, snapshot = zero_execution_context(args, directory)
        require_lock(directory, record["runId"], args.token)
        if snapshot != args.expected_snapshot:
            fail("zero-execution authority/request/capture/version changed before retirement")
        normalized = validate_request_data(
            {name: (REQUEST_SCHEMA if name == "schemaVersion" else intent[name]) for name in REQUEST_KEYS},
            policy, args.repository, record["controlSha"],
        )
        if find_blocking_authorities(
            directory, normalized, getattr(args, "repo_root", None)
        ) != [
            (f"intent:{key}", "bound"), (str(record["runId"]), "consumed"),
        ]:
            fail("zero-execution retirement is blocked by other repository authority")
        for observation in (first, second):
            validate_zero_execution_observation(record, observation, args.current_master)
        if canonical_json(first) != canonical_json(second):
            fail("zero-execution terminal observations changed")

        def retire(current):
            if current != record:
                fail("zero-execution authority changed before CAS")
            retirement = {
                "reason": "approved-zero-execution", "recordVersion": current["version"],
                "retiredAt": utc_text(utc_now()), "masterShaAtRetirement": args.current_master,
                "policy": policy, "intentDigest": evidence_digest(intent),
                "captureSha256": capture["sha256"], "evidence": first,
                "secondObservationDigest": evidence_digest(second),
            }
            retirement["evidenceDigest"] = zero_execution_retirement_digest(current, retirement)
            current.update(
                schemaVersion=RECORD_SCHEMA_V4, state="retired",
                version=current["version"] + 1, retirement=retirement,
            )
            validate_zero_execution_retirement(current)
            return current

        updated = update_record_with_lock(directory, record["runId"], args.token, retire)
        print(canonical_json({
            "runId": updated["runId"], "state": updated["state"], "version": updated["version"],
            "evidenceDigest": updated["retirement"]["evidenceDigest"],
        }))


def preflight_read_context(args, directory):
    key, intent = matching_prepared_request(args, directory, bound=True)
    record = bound_intent_record(directory, intent)
    if (
        record["operation"] != PREFLIGHT_READ_OPERATION
        or record["schemaVersion"] != RECORD_SCHEMA_V1
        or record["state"] != "consumed"
        or record["workflow"] != "oci-live-data-rollout.yml"
        or record["workflowBlobSha"] not in {
            PREFLIGHT_READ_BLOBS[args.workflow_path],
            PROVENANCE_READ_BLOBS[args.workflow_path],
        }
    ):
        fail("preflight-read retirement requires the exact consumed resume-deploy generation")
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    if intent["preparedSeal"]["policySha256"] != evidence_digest(policy):
        fail("preflight-read policy differs from the prepared seal")
    verify_record(
        record, policy, args.repository, record["controlSha"],
        args.workflow_id, intent["workflowBlobSha"], retirement_only=True,
    )
    validate_preflight_read_receipts(record)
    capture = zero_execution_capture(directory, intent)
    snapshot = evidence_digest({
        "intent": prepared_snapshot(directory, key, intent), "record": record,
        "recordFile": file_identity(record_path(directory, record["runId"])),
        "capture": capture, "requestFile": file_identity(args.request),
    })
    return key, intent, record, policy, capture, snapshot


def command_preflight_read_context(args):
    directory = ensure_authority_dir(args.authority_dir, args.repo_root, create=False)
    with repository_claim_lock(directory, nonblocking=True):
        _, _, record, _, _, snapshot = preflight_read_context(args, directory)
        context = {
            "runId": record["runId"], "version": record["version"],
            "controlSha": record["controlSha"], "workflowBlobSha": record["workflowBlobSha"],
            "snapshot": snapshot, "closureProfile": PREFLIGHT_READ_ARCHIVE_BLOBS,
            "actionPins": PREFLIGHT_READ_ACTIONS,
        }
        if record["workflowBlobSha"] == PROVENANCE_READ_BLOBS[
            ".github/workflows/oci-live-data-rollout.yml"
        ]:
            context.update(
                closureProfile=PROVENANCE_READ_BLOBS,
                currentClosureProfile=provenance_read_current_profile(
                    args.current_master, validate_checkout=True,
                ),
                actionPins=PROVENANCE_READ_ACTIONS,
            )
        print(canonical_json(context))


def validate_preflight_read_receipts(record):
    if not record["approvals"] or record["inflightApproval"] is not None:
        fail("preflight-read retirement requires consumed approval and no inflight claim")
    for receipt in record["approvals"]:
        if (
            receipt["runId"] != record["runId"]
            or receipt["operation"] != PREFLIGHT_READ_OPERATION
            or parse_utc(receipt["approvedAt"], "approval time")
            < parse_utc(record["createdAt"], "authority creation time")
        ):
            fail("preflight-read receipt is not bound to the original run and operation")


def provenance_read_current_profile(current_master, *, validate_checkout=False):
    if not isinstance(current_master, str) or not FULL_SHA.fullmatch(current_master):
        fail("provenance-read retirement requires the exact current source")
    root = Path(__file__).resolve().parents[3]
    environment = {
        name: value for name, value in os.environ.items() if not name.startswith("GIT_")
    }
    environment["GIT_NO_REPLACE_OBJECTS"] = "1"

    def git(*arguments):
        try:
            result = subprocess.run(
                ["git", "-C", str(root), *arguments], capture_output=True,
                text=True, check=False, env=environment, timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired):
            fail("provenance-read immutable retirement source is unavailable")
        if result.returncode:
            fail("provenance-read immutable retirement source is unavailable")
        return result.stdout.strip()

    profile = dict(PROVENANCE_READ_CURRENT_BLOBS)
    for path, expected in profile.items():
        if git("rev-parse", "--verify", f"{current_master}:{path}") != expected:
            fail("provenance-read current source differs from the reviewed dependency closure")
    authority_path = "infra/azure/agents/copilot_cli_authority_stan.py"
    authority_blob = git("rev-parse", "--verify", f"{current_master}:{authority_path}")
    if not FULL_SHA.fullmatch(authority_blob):
        fail("provenance-read retirement authority blob is invalid")
    profile[authority_path] = authority_blob
    if validate_checkout:
        raw = Path(__file__).read_bytes()
        observed = hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest()
        if (
            Path(__file__).is_symlink() or observed != authority_blob
            or git("rev-parse", "HEAD") != current_master
            or git("status", "--porcelain", "--untracked-files=all")
        ):
            fail("provenance-read executing authority is not the clean exact retirement source")
    return profile


def validate_preflight_read_execution(record, observation, expected_steps):
    attempts = observation["attempts"]
    if (
        not isinstance(attempts, list) or len(attempts) != 1
        or not isinstance(attempts[0], dict) or set(attempts[0]) != {"run", "jobs"}
    ):
        fail("preflight-read retirement requires only the complete first attempt")
    windows = []
    for run in (observation["run"], attempts[0]["run"]):
        if not isinstance(run, dict) or not isinstance(run.get("head_repository"), dict):
            fail("preflight-read run identity is incomplete")
        for name in ("id", "workflow_id", "run_attempt"):
            require_exact_integer(run.get(name), name, minimum=1)
        validate_run_against_record(run, record)
        if run.get("status") != "completed" or run.get("conclusion") != "failure":
            fail("preflight-read run is not an exact first-attempt failure")
        window = tuple(parse_utc(run.get(name), name) for name in (
            "created_at", "run_started_at", "updated_at",
        ))
        if not window[0] <= window[1] <= window[2]:
            fail("preflight-read run timestamps are incoherent")
        windows.append(window)
    if windows[0][:2] != windows[1][:2]:
        fail("preflight-read latest run and first attempt disagree")
    jobs = attempts[0]["jobs"]
    if (
        not isinstance(jobs, dict) or type(jobs.get("total_count")) is not int
        or jobs["total_count"] != 1 or not isinstance(jobs.get("jobs"), list)
        or len(jobs["jobs"]) != 1 or not isinstance(jobs["jobs"][0], dict)
    ):
        fail("preflight-read jobs do not completely identify exactly one rollout job")
    job = jobs["jobs"][0]
    require_exact_integer(job.get("id"), "preflight-read job ID", minimum=1)
    require_exact_integer(job.get("runner_id"), "preflight-read assigned runner", minimum=1)
    if (
        type(job.get("run_id")) is not int or job["run_id"] != record["runId"]
        or type(job.get("run_attempt")) is not int or job["run_attempt"] != 1
        or job.get("name") != "rollout" or job.get("status") != "completed"
        or job.get("conclusion") != "failure" or job.get("head_sha") != record["controlSha"]
        or not isinstance(job.get("runner_name"), str) or not job["runner_name"].strip()
    ):
        fail("preflight-read rollout job or assigned runner identity mismatch")
    started = parse_utc(job.get("started_at"), "job start")
    completed = parse_utc(job.get("completed_at"), "job completion")
    if not all(window[1] <= started <= completed <= window[2] for window in windows):
        fail("preflight-read job timestamps are outside the failed run")
    steps = job.get("steps")
    if not isinstance(steps, list) or len(steps) != len(expected_steps):
        fail("preflight-read step inventory is incomplete or extended")
    previous = started
    for step, expected in zip(steps, expected_steps):
        if (
            not isinstance(step, dict) or type(step.get("number")) is not int
            or tuple(step.get(name) for name in ("number", "name", "conclusion")) != expected
            or step.get("status") != "completed"
            or "started_at" not in step or "completed_at" not in step
        ):
            fail(f"preflight-read steps differ from the exact reviewed {len(expected_steps)}-step sequence")
        if step["conclusion"] == "skipped" and step["started_at"] is None and step["completed_at"] is None:
            continue
        step_start = parse_utc(step["started_at"], "step start")
        step_end = parse_utc(step["completed_at"], "step completion")
        if not started <= step_start <= step_end <= completed:
            fail("preflight-read step timestamps are outside the job")
        if step["conclusion"] != "skipped":
            if step_start < previous:
                fail("preflight-read executed steps run backward")
            previous = step_end
    if observation["pending"] != []:
        fail("preflight-read run still has pending deployments")


def validate_provenance_read_observation(record, observation):
    """Leaf native proof shared by owned retirement and portable history."""
    path = ".github/workflows/oci-live-data-rollout.yml"
    if (
        not isinstance(observation, dict) or set(observation) != PREFLIGHT_READ_OBSERVATION_KEYS
        or observation["schemaVersion"] != PREFLIGHT_READ_EVIDENCE_SCHEMA
        or record["workflow"] != "oci-live-data-rollout.yml"
        or record["event"] != "workflow_dispatch"
    ):
        fail("provenance-read native observation is incomplete")
    workflow = observation["workflow"]
    if (
        not isinstance(workflow, dict) or type(workflow.get("id")) is not int
        or workflow["id"] != record["workflowId"] or workflow.get("path") != path
        or workflow.get("state") not in {"active", "disabled_manually"}
    ):
        fail("provenance-read native workflow identity differs")
    closure = observation["closure"]
    native_keys = {
        "historicalControl", "historicalCommit", "historical", "actions",
        "dispatchInputs", "archive", "capture",
    }
    local_keys = {"currentControl", "current", "currentAuthority"}
    if (
        not isinstance(closure, dict) or not native_keys <= set(closure)
        or set(closure) - native_keys not in (set(), local_keys)
        or closure["historicalControl"] != record["controlSha"]
        or not isinstance(closure["historicalCommit"], dict)
        or closure["historicalCommit"].get("sha") != record["controlSha"]
        or not isinstance(closure["historicalCommit"].get("tree"), dict)
        or closure["historicalCommit"]["tree"].get("sha") != PROVENANCE_READ_TREE
        or not isinstance(closure["historical"], dict)
        or set(closure["historical"]) != set(PROVENANCE_READ_BLOBS)
        or closure["actions"] != list(PROVENANCE_READ_ACTIONS)
        or closure["historical"].get(path) != observation["historicalWorkflow"]
    ):
        fail("provenance-read historical execution closure differs")
    source = None
    for name, pin in PROVENANCE_READ_BLOBS.items():
        decoded, _ = decode_historical_workflow(
            closure["historical"][name], name, expected_blob_sha=pin,
        )
        if name == path:
            source = decoded
    for action in PROVENANCE_READ_ACTIONS:
        if not re.search(r"^[ \t]+uses: " + re.escape(action) + r"[ \t]*(?:#[^\n]*)?$", source, re.MULTILINE):
            fail("provenance-read executed action pin differs")
    validate_preflight_read_execution(record, observation, PROVENANCE_READ_STEPS)
    specification = importlib.util.spec_from_file_location(
        "provenance_read_binding",
        Path(__file__).resolve().parents[2] / "oci/scripts/upstream_run_binding_stan.py",
    )
    if specification is None or specification.loader is None:
        fail("provenance-read artifact validator is unavailable")
    binding = importlib.util.module_from_spec(specification)
    previous_bytecode = sys.dont_write_bytecode
    try:
        sys.dont_write_bytecode = True
        specification.loader.exec_module(binding)
    finally:
        sys.dont_write_bytecode = previous_bytecode
    native = binding.live_data_native_inputs(closure["dispatchInputs"], {
        "approved_sha", "resume_source_sha", "build_run_id", "infrastructure_run_id",
        "checkpoint_source_sha", "disk_checkpoint_run_id", "phase", "prerequisite_run_id",
        "baseline_recovery_run_id", "baseline_recovery_source_sha", "failed_deploy_run_id",
        "failed_activation_run_id", "failed_activation_user_id", "confirmation",
    })
    if (
        native["approved_sha"] != record["controlSha"]
        or native["phase"] != "apply-slip-index"
        or native["confirmation"] != "RESUME APPLIED LIVE DATA EXACT SHA"
        or native["failed_activation_run_id"] != "0"
        or native["failed_activation_user_id"] != "0"
        or native["baseline_recovery_run_id"] != "0"
        or native["baseline_recovery_source_sha"] != "none"
        or any(FULL_SHA.fullmatch(native[key]) is None for key in (
            "approved_sha", "resume_source_sha", "checkpoint_source_sha",
        ))
        or any(POSITIVE_INTEGER.fullmatch(native[key]) is None for key in (
            "build_run_id", "infrastructure_run_id", "disk_checkpoint_run_id",
            "prerequisite_run_id", "failed_deploy_run_id",
        ))
    ):
        fail("provenance-read native inputs do not derive the exact resume operation")

    def archive(encoded, label):
        if not isinstance(encoded, str) or not 0 < len(encoded) <= 2 * binding.MAX_ARTIFACT_ARCHIVE_BYTES:
            fail(f"{label} native archive is absent or oversized")
        try:
            raw = base64.b64decode(encoded, validate=True)
        except ValueError:
            fail(f"{label} native archive is malformed")
        if len(raw) > binding.MAX_ARTIFACT_ARCHIVE_BYTES:
            fail(f"{label} native archive is oversized")
        return binding.zip_files(raw, label)

    def artifacts(inventory, run_id, source_sha, names):
        if (
            not isinstance(inventory, dict) or type(inventory.get("total_count")) is not int
            or inventory["total_count"] != len(names)
            or not isinstance(inventory.get("artifacts"), list)
            or len(inventory["artifacts"]) != len(names)
        ):
            fail("provenance-read native artifact inventory is incomplete or extended")
        selected, seen = {}, set()
        for item in inventory["artifacts"]:
            if not isinstance(item, dict):
                fail("provenance-read native artifact is malformed")
            artifact_id = require_exact_integer(item.get("id"), "artifact ID", minimum=1)
            run = item.get("workflow_run")
            if (
                artifact_id in seen or item.get("name") not in names or item["name"] in selected
                or item.get("expired") is not False
                or type(item.get("size_in_bytes")) is not int
                or not 0 < item["size_in_bytes"] <= binding.MAX_ARTIFACT_ARCHIVE_BYTES
                or not isinstance(run, dict) or type(run.get("id")) is not int
                or run["id"] != int(run_id) or run.get("head_sha") != source_sha
                or run.get("head_branch") != "master"
            ):
                fail("provenance-read artifact is replaced, expired, or bound to another native run")
            seen.add(artifact_id)
            selected[item["name"]] = item
        return selected

    failed_name = f"oci-live-data-baselines-{record['runId']}-1"
    failed_artifact = artifacts(
        observation["artifacts"], record["runId"], record["controlSha"], {failed_name},
    )[failed_name]
    if (
        not isinstance(closure["archive"], dict)
        or set(closure["archive"]) != {"artifactId", "bytes"}
        or type(closure["archive"]["artifactId"]) is not int
        or closure["archive"]["artifactId"] != failed_artifact["id"]
    ):
        fail("provenance-read failed artifact bytes are not natively bound")
    failed_files = archive(closure["archive"]["bytes"], "provenance-read before baseline")
    if set(failed_files) != {
        f"oci-data-baseline-before/{name}" for name in PROVENANCE_READ_BASELINE_MEMBERS
    }:
        fail("provenance-read archive is not the exact fourteen-member before-only capture")
    before = binding.original_before_baseline(failed_files, "provenance-read before baseline")
    checksum = binding.validate_checksum_manifest(before, "provenance-read before baseline")
    capture = closure["capture"]
    if not isinstance(capture, dict) or set(capture) != {
        "run", "attempt", "workflow", "artifacts", "dataArchive", "baselineArchive",
    }:
        fail("provenance-read native capture proof is incomplete")
    capture_id, capture_source = native["prerequisite_run_id"], native["resume_source_sha"]
    capture_identity = {
        **record, "runId": int(capture_id), "controlSha": capture_source,
        "displayTitle": f"oci-live-data apply-slip-index {capture_source}",
    }
    capture_workflow = capture["workflow"]
    if (
        not isinstance(capture_workflow, dict)
        or type(capture_workflow.get("id")) is not int
        or capture_workflow["id"] != record["workflowId"]
        or capture_workflow.get("path") != path
    ):
        fail("provenance-read capture workflow identity differs")
    capture_windows = []
    failed_start = min(parse_utc(item["created_at"], "failed creation") for item in (
        observation["run"], observation["attempts"][0]["run"],
    ))
    for item in (capture["run"], capture["attempt"]):
        if not isinstance(item, dict):
            fail("provenance-read capture identity is incomplete")
        for key in ("id", "workflow_id", "run_attempt"):
            require_exact_integer(item.get(key), key, minimum=1)
        validate_run_against_record(item, capture_identity)
        window = tuple(parse_utc(item.get(key), key) for key in (
            "created_at", "run_started_at", "updated_at",
        ))
        if (
            item.get("status") != "completed" or item.get("conclusion") != "success"
            or not window[0] <= window[1] <= window[2] <= failed_start
        ):
            fail("provenance-read captured predecessor is not an earlier successful first attempt")
        capture_windows.append(window)
    if capture_windows[0][:2] != capture_windows[1][:2]:
        fail("provenance-read capture endpoints disagree")
    data_name = f"oci-live-data-rollout-{capture_id}-1"
    baseline_name = f"oci-live-data-baselines-{capture_id}-1"
    captured_artifacts = artifacts(
        capture["artifacts"], capture_id, capture_source, {data_name, baseline_name},
    )
    for key, name in (("dataArchive", data_name), ("baselineArchive", baseline_name)):
        if (
            not isinstance(capture[key], dict) or set(capture[key]) != {"artifactId", "bytes"}
            or type(capture[key]["artifactId"]) is not int
            or capture[key]["artifactId"] != captured_artifacts[name]["id"]
        ):
            fail("provenance-read capture artifact bytes are not natively bound")
    data_files = archive(capture["dataArchive"]["bytes"], "provenance-read captured evidence")
    binding.validate_checksum_manifest(data_files, "provenance-read captured evidence")
    _, data_raw = binding.unique_artifact_file(data_files, "provenance.env", "captured evidence")
    data = binding.parse_env(data_raw, "captured evidence", binding.LIVE_V6_KEYS)
    data_expected = {
        "schema_version": "live-betting-v6", "source_sha": capture_source,
        "workflow_run_id": capture_id, "workflow_run_attempt": "1",
        "phase": "apply-slip-index", "status": "PASS", "baseline_sha256": checksum,
        **{key: native[key] for key in (
            "build_run_id", "infrastructure_run_id", "checkpoint_source_sha",
            "disk_checkpoint_run_id", "baseline_recovery_run_id", "baseline_recovery_source_sha",
        )},
        **{key: "true" for key in (
            "backfill_complete", "index_ready", "event_reschedule_complete",
            "backoffice_pre_september_cleanup_complete", "maintenance_fence_enforced",
            "writers_quiesced", "runtime_held_for_deploy", "operation_lock_enforced",
            "operation_lock_handoff",
        )},
    }
    if any(data.get(key) != value for key, value in data_expected.items()):
        fail("provenance-read capture substitutes its authenticated release tuple or checksum")
    captured_baseline = binding.original_before_baseline(
        archive(capture["baselineArchive"]["bytes"], "provenance-read captured baseline"),
        "provenance-read captured baseline",
    )
    if before != captured_baseline:
        fail("provenance-read supplied bytes differ from the authenticated predecessor capture")
    baseline = binding.parse_env(
        before["baseline-provenance.env"], "provenance-read captured baseline",
        binding.BASELINE_PROVENANCE_KEYS,
    )
    if (
        baseline["baseline_capture_run_id"] != capture_id
        or baseline["baseline_capture_run_attempt"] != "1"
        or FULL_SHA.fullmatch(baseline["baseline_source_sha"]) is None
        or POSITIVE_INTEGER.fullmatch(baseline["baseline_deploy_run_id"]) is None
        or baseline["baseline_deploy_run_attempt"] != "1"
        or baseline["baseline_recovery_run_id"] != native["baseline_recovery_run_id"]
        or baseline["registry_provider"] != "ghcr"
        or baseline["registry_host"] != "ghcr.io"
        or baseline["registry_repository"] != binding.APPLICATION_REPOSITORY
        or baseline["registry_public_anonymous"] != "true"
    ):
        fail("provenance-read native baseline capture identity differs")
    reviews = observation["approvals"]
    if not isinstance(reviews, list) or len(reviews) != 1:
        fail("provenance-read native approval history is incomplete or extended")
    review = reviews[0]
    if (
        not isinstance(review, dict) or review.get("state") != "approved"
        or not isinstance(review.get("user"), dict)
        or not isinstance(review["user"].get("login"), str) or not review["user"]["login"].strip()
        or not isinstance(review.get("comment"), str) or not review["comment"].strip()
        or not isinstance(review.get("environments"), list) or len(review["environments"]) != 1
        or not isinstance(review["environments"][0], dict)
        or review["environments"][0].get("name") != "oci-migration"
    ):
        fail("provenance-read native approval identity is incomplete")
    require_exact_integer(review["user"].get("id"), "native approval user", minimum=1)
    require_exact_integer(review["environments"][0].get("id"), "native approval environment", minimum=1)
    return native


def validate_preflight_read_observation(
    record, observation, current_master, *,
    admitted_profiles=(PREFLIGHT_READ_ARCHIVE_BLOBS,),
):
    path = ".github/workflows/oci-live-data-rollout.yml"
    if record["workflowBlobSha"] == PROVENANCE_READ_BLOBS[path]:
        if len(canonical_json(observation).encode("utf-8")) > PROVENANCE_READ_OBSERVATION_MAX_BYTES:
            fail("provenance-read observation is too large")
        native = validate_provenance_read_observation(record, observation)
        if (
            record["operation"] != PREFLIGHT_READ_OPERATION
            or observation["workflow"]["state"] != "disabled_manually"
            or native != {"approved_sha": record["controlSha"], **record["inputs"]}
        ):
            fail("provenance-read native operation differs from the owned consumed request")
        profile = provenance_read_current_profile(current_master)
        closure = observation["closure"]
        if (
            closure.get("currentControl") != current_master
            or closure.get("current") != {
                name: {"local": sha, "github": sha} for name, sha in profile.items()
            }
        ):
            fail("provenance-read current dependency closure is incomplete or unreviewed")
        decode_historical_workflow(
            closure.get("currentAuthority"), "infra/azure/agents/copilot_cli_authority_stan.py",
            expected_blob_sha=profile["infra/azure/agents/copilot_cli_authority_stan.py"],
        )
        if current_master == record["controlSha"]:
            if observation["compare"] is not None:
                fail("same-control provenance retirement has unexpected ancestry evidence")
        else:
            validate_strict_ancestor_compare(observation["compare"], record["controlSha"], current_master)
        validate_preflight_read_receipts(record)
        if (
            len(record["approvals"]) != 1
            or str(observation["approvals"][0]["environments"][0]["id"])
                != str(record["approvals"][0]["environmentId"])
        ):
            fail("provenance-read native approval differs from the preserved same-run receipt")
        return
    if (
        not isinstance(observation, dict)
        or set(observation) != PREFLIGHT_READ_OBSERVATION_KEYS
        or observation["schemaVersion"] != PREFLIGHT_READ_EVIDENCE_SCHEMA
        or record["operation"] != PREFLIGHT_READ_OPERATION
        or record["workflow"] != "oci-live-data-rollout.yml"
        or record["workflowBlobSha"] != PREFLIGHT_READ_BLOBS[path]
        or not isinstance(current_master, str) or not FULL_SHA.fullmatch(current_master)
    ):
        fail("preflight-read observation schema or exact operation is invalid")
    workflow = observation["workflow"]
    if (
        not isinstance(workflow, dict) or type(workflow.get("id")) is not int
        or any(workflow.get(name) != value for name, value in (
            ("id", record["workflowId"]), ("path", path), ("state", "disabled_manually"),
        ))
    ):
        fail("preflight-read workflow identity or disabled state mismatch")
    source, _ = decode_historical_workflow(
        observation["historicalWorkflow"], path, expected_blob_sha=PREFLIGHT_READ_BLOBS[path],
    )
    for action in PREFLIGHT_READ_ACTIONS:
        if not re.search(r"^[ \t]+uses: " + re.escape(action) + r"[ \t]*(?:#[^\n]*)?$", source, re.MULTILINE):
            fail("preflight-read executed action pin differs from the reviewed closure")
    for profile in admitted_profiles:
        expected_files = {name: {"local": sha, "github": sha} for name, sha in profile.items()}
        if observation["closure"] == {
            "historicalControl": record["controlSha"], "currentControl": current_master,
            "historical": expected_files, "current": expected_files,
            "actions": list(PREFLIGHT_READ_ACTIONS),
        }:
            break
    else:
        fail("preflight-read historical/current dependency closure differs from the reviewed profile")
    if current_master == record["controlSha"]:
        if observation["compare"] is not None:
            fail("same-control preflight retirement has unexpected ancestry evidence")
    else:
        validate_strict_ancestor_compare(observation["compare"], record["controlSha"], current_master)

    validate_preflight_read_execution(record, observation, PREFLIGHT_READ_STEPS)
    artifacts = observation["artifacts"]
    if (
        not isinstance(artifacts, dict) or type(artifacts.get("total_count")) is not int
        or artifacts["total_count"] != 0 or artifacts.get("artifacts") != []
    ):
        fail("preflight-read uploads produced artifacts or artifact evidence is incomplete")
    validate_preflight_read_receipts(record)
    reviews = observation["approvals"]
    if not isinstance(reviews, list) or len(reviews) != len(record["approvals"]):
        fail("preflight-read native approval count differs from preserved receipts")
    environments, seen = [], set()
    for review in reviews:
        if (
            not isinstance(review, dict) or review.get("state") != "approved"
            or not isinstance(review.get("user"), dict)
            or not isinstance(review["user"].get("login"), str) or not review["user"]["login"].strip()
            or not isinstance(review.get("comment"), str)
            or not isinstance(review.get("environments"), list) or len(review["environments"]) != 1
            or not isinstance(review["environments"][0], dict)
        ):
            fail("preflight-read native approval is incomplete or ambiguous")
        require_exact_integer(review["user"].get("id"), "native approval user", minimum=1)
        environment = require_exact_integer(review["environments"][0].get("id"), "native approval environment", minimum=1)
        digest = evidence_digest(review)
        if digest in seen:
            fail("preflight-read native approval history contains duplicate reviews")
        seen.add(digest)
        environments.append(str(environment))
    if sorted(environments) != sorted(str(receipt["environmentId"]) for receipt in record["approvals"]):
        fail("preflight-read approval environment multiplicity differs from preserved receipts")
    if len(set(environments)) != len(environments):
        fail("preflight-read approval-to-receipt correspondence is ambiguous")


def preflight_read_retirement_digest(record, retirement):
    return evidence_digest({
        "schemaVersion": RECORD_SCHEMA_V5,
        "authority": {name: record[name] for name in RECORD_V1_KEYS - {"schemaVersion", "state", "version"}},
        "retirement": {name: value for name, value in retirement.items() if name != "evidenceDigest"},
    })


def validate_preflight_read_retirement(record):
    retirement = record["retirement"]
    if (
        record["state"] != "retired" or not isinstance(retirement, dict)
        or set(retirement) != PREFLIGHT_READ_RETIREMENT_KEYS
        or retirement["reason"] != "preflight-read-only-failure"
        or type(retirement["recordVersion"]) is not int or retirement["recordVersion"] < 1
        or record["version"] != retirement["recordVersion"] + 1
    ):
        fail("preflight-read retirement has an invalid schema or version")
    for name in ("evidenceDigest", "intentDigest", "captureSha256", "secondObservationDigest"):
        require_digest(retirement[name], name)
    verify_record(
        record, retirement["policy"], record["repository"], record["controlSha"],
        record["workflowId"], record["workflowBlobSha"], retirement_only=True,
    )
    retired_at = parse_utc(retirement["retiredAt"], "preflight-read retirement time")
    if any(retired_at < parse_utc(receipt["approvedAt"], "approval time") for receipt in record["approvals"]):
        fail("preflight-read retirement predates approval")
    validate_preflight_read_observation(
        record, retirement["evidence"], retirement["masterShaAtRetirement"],
        admitted_profiles=PREFLIGHT_READ_PROFILES,
    )
    if (
        retirement["secondObservationDigest"] != evidence_digest(retirement["evidence"])
        or retirement["evidenceDigest"] != preflight_read_retirement_digest(record, retirement)
    ):
        fail("preflight-read retirement digest does not match its complete evidence")


def command_retire_preflight_read(args):
    directory = ensure_authority_dir(args.authority_dir, args.repo_root, create=False)
    if file_identity(args.first_observation) == file_identity(args.second_observation):
        fail("preflight-read retirement requires independently collected observations")
    with repository_claim_lock(directory, nonblocking=True):
        key, intent, record, policy, capture, snapshot = preflight_read_context(args, directory)
        require_lock(directory, record["runId"], args.token)
        if snapshot != args.expected_snapshot:
            fail("preflight-read authority/request/capture/version changed before retirement")
        normalized = validate_request_data(
            {name: (REQUEST_SCHEMA if name == "schemaVersion" else intent[name]) for name in REQUEST_KEYS},
            policy, args.repository, record["controlSha"],
        )
        if find_blocking_authorities(
            directory, normalized, getattr(args, "repo_root", None)
        ) != [
            (f"intent:{key}", "bound"), (str(record["runId"]), "consumed"),
        ]:
            fail("preflight-read retirement is blocked by other repository authority")
        limit = JSON_MAX_BYTES
        if record["workflowBlobSha"] == PROVENANCE_READ_BLOBS[args.workflow_path]:
            limit = PROVENANCE_READ_OBSERVATION_MAX_BYTES
        first = load_json_file(
            args.first_observation, "first preflight-read observation",
            exact_mode=0o600, max_bytes=limit,
        )
        second = load_json_file(
            args.second_observation, "second preflight-read observation",
            exact_mode=0o600, max_bytes=limit,
        )
        for observation in (first, second):
            validate_preflight_read_observation(record, observation, args.current_master)
        if canonical_json(first) != canonical_json(second):
            fail("preflight-read terminal observations changed")

        def retire(current):
            if current != record or preflight_read_context(args, directory)[-1] != snapshot:
                fail("preflight-read generation changed before CAS")
            retirement = {
                "reason": "preflight-read-only-failure", "recordVersion": current["version"],
                "retiredAt": utc_text(utc_now()), "masterShaAtRetirement": args.current_master,
                "policy": policy, "intentDigest": evidence_digest(intent),
                "captureSha256": capture["sha256"], "evidence": first,
                "secondObservationDigest": evidence_digest(second),
            }
            retirement["evidenceDigest"] = preflight_read_retirement_digest(current, retirement)
            current.update(
                schemaVersion=RECORD_SCHEMA_V5, state="retired",
                version=current["version"] + 1, retirement=retirement,
            )
            validate_preflight_read_retirement(current)
            return current

        updated = update_record_with_lock(directory, record["runId"], args.token, retire)
        print(canonical_json({
            "runId": updated["runId"], "state": updated["state"], "version": updated["version"],
            "evidenceDigest": updated["retirement"]["evidenceDigest"],
        }))


@contextlib.contextmanager
def intent_mutation_guard(directory, key, expected_capture_file, *, require_capture=False):
    original = load_intent(directory, key)
    if original["schemaVersion"] == INTENT_SCHEMA:
        yield
        return
    if require_capture and expected_capture_file is None:
        fail("v2 dispatch status requires the captured generation")
    capture = expected_capture_file or original["captureFile"]
    # Serialize v2 bind/status with replacement. A delayed old process must not
    # write through a same-request, same-version ABA into the new generation.
    with repository_claim_lock(directory):
        if load_intent(directory, key)["captureFile"] != capture:
            fail("dispatch capture generation changed before intent mutation")
        yield


def command_record_dispatch_status(args):
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    normalized = load_normalized(
        args.normalized,
        policy,
        args.repository,
        args.current_master,
    )
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    workflow_id = str(args.workflow_id)
    if not POSITIVE_INTEGER.fullmatch(workflow_id):
        fail("workflow ID must be a positive integer")
    if not re.fullmatch(r"[0-9a-f]{40}", args.workflow_blob_sha):
        fail("workflow blob SHA must be a full lowercase Git object ID")
    key = request_key(normalized)
    with intent_mutation_guard(
        directory, key, args.expected_capture_file, require_capture=True,
    ):
        record_dispatch_status_under_lock(args, policy, normalized, directory, workflow_id, key)


def record_dispatch_status_under_lock(args, policy, normalized, directory, workflow_id, key):
    intent = verify_intent(
        load_intent(directory, key),
        normalized,
        policy,
        args.repository,
        args.current_master,
        workflow_id,
        args.workflow_blob_sha,
    )
    if intent["state"] != "dispatching":
        fail("only a dispatching intent can record command status")
    if intent["version"] != args.expected_version:
        fail("dispatch intent changed before command status was recorded")
    if args.dispatch_status < 0 or args.dispatch_status > 255:
        fail("dispatch command status is invalid")
    if intent["schemaVersion"] == PREPARED_INTENT_SCHEMA:
        identity = file_identity(directory / intent["captureFile"])
        if not same_persisted_generation(identity, intent["preparedSeal"]["captureIdentity"]):
            fail("dispatch capture generation was replaced")
    fsync_private_capture(directory / intent["captureFile"])
    intent["dispatchStatus"] = args.dispatch_status
    intent["version"] += 1
    atomic_replace(intent_path(directory, key), intent)
    print(intent["version"])


def command_cancel_intent(args):
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    normalized = load_normalized(
        args.normalized,
        policy,
        args.repository,
        args.current_master,
    )
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    workflow_id = str(args.workflow_id)
    if not POSITIVE_INTEGER.fullmatch(workflow_id):
        fail("workflow ID must be a positive integer")
    if not re.fullmatch(r"[0-9a-f]{40}", args.workflow_blob_sha):
        fail("workflow blob SHA must be a full lowercase Git object ID")
    key = request_key(normalized)
    intent = verify_intent(
        load_intent(directory, key),
        normalized,
        policy,
        args.repository,
        args.current_master,
        workflow_id,
        args.workflow_blob_sha,
    )
    if (
        intent["schemaVersion"]
        not in {INTENT_SCHEMA, INCIDENT_CONTINUATION_INTENT_SCHEMA}
        or intent["state"] != "dispatching"
        or intent["version"] != args.expected_version
        or intent["ownerPid"] != args.owner_pid
        or intent["dispatchStatus"] is not None
    ):
        fail("dispatch intent is not a pristine owned pre-dispatch claim")
    capture_path = directory / intent["captureFile"]
    metadata = require_private_capture(capture_path)
    if metadata.st_size != 0:
        fail("pre-dispatch capture is not empty")
    durable_unlink(intent_path(directory, key))
    try:
        durable_unlink(capture_path)
    except FileNotFoundError:
        pass


def command_bind_intent(args):
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    normalized = load_normalized(
        args.normalized,
        policy,
        args.repository,
        args.current_master,
    )
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    workflow_id = str(args.workflow_id)
    if not POSITIVE_INTEGER.fullmatch(workflow_id):
        fail("workflow ID must be a positive integer")
    if not re.fullmatch(r"[0-9a-f]{40}", args.workflow_blob_sha):
        fail("workflow blob SHA must be a full lowercase Git object ID")
    if args.expected_run_id is not None and not POSITIVE_INTEGER.fullmatch(
        str(args.expected_run_id)
    ):
        fail("expected run ID must be a positive integer")
    key = request_key(normalized)
    path = intent_path(directory, key)
    if not path.exists() and not path.is_symlink():
        if args.allow_missing:
            return
        fail("dispatch intent does not exist")
    with intent_mutation_guard(directory, key, args.expected_capture_file):
        bind_intent_under_lock(args, policy, normalized, directory, workflow_id, key, path)


def bind_intent_under_lock(args, policy, normalized, directory, workflow_id, key, path):
    intent = verify_intent(
        load_intent(directory, key),
        normalized,
        policy,
        args.repository,
        args.current_master,
        workflow_id,
        args.workflow_blob_sha,
    )
    if intent["state"] == "prepared":
        fail("prepared authority cannot bind or resume a run")
    capture_path = directory / intent["captureFile"]
    require_private_capture(capture_path)
    if intent["schemaVersion"] == PREPARED_INTENT_SCHEMA:
        identity = file_identity(capture_path)
        if not same_persisted_generation(identity, intent["preparedSeal"]["captureIdentity"]):
            fail("dispatch capture generation was replaced")
    text = capture_path.read_text(encoding="utf-8", errors="replace")
    pattern = re.compile(
        rf"https://github\.com/{re.escape(args.repository)}/actions/runs/"
        r"([1-9][0-9]*)"
    )
    run_ids = list(dict.fromkeys(pattern.findall(text)))
    if len(run_ids) != 1:
        fail("dispatch capture does not contain exactly one repository run URL")
    run_id = run_ids[0]
    if args.expected_run_id is not None and run_id != str(args.expected_run_id):
        fail("dispatch capture run ID does not match the requested resume run")
    run_url = f"https://github.com/{args.repository}/actions/runs/{run_id}"
    if intent["state"] == "dispatching":
        intent["state"] = "bound"
        intent["runId"] = int(run_id)
        intent["runUrl"] = run_url
        intent["version"] += 1
        atomic_replace(path, intent)
    elif str(intent["runId"]) != run_id or intent["runUrl"] != run_url:
        fail("bound dispatch intent identifies a different run")
    record = build_dispatch_record(
        normalized,
        policy,
        args.repository,
        workflow_id,
        args.workflow_blob_sha,
        run_id,
        run_url,
        continuation=intent.get("continuation"),
    )
    record_file = record_path(directory, run_id)
    if record_file.exists() or record_file.is_symlink():
        existing = load_record(directory, run_id)
        verify_record(
            existing,
            policy,
            args.repository,
            args.current_master,
            workflow_id,
            args.workflow_blob_sha,
        )
        if (
            existing["operation"] != record["operation"]
            or existing["inputHash"] != record["inputHash"]
            or existing["runUrl"] != record["runUrl"]
        ):
            fail("existing authority record does not match dispatch intent")
    else:
        atomic_create(record_file, record)
    if intent["schemaVersion"] in {
        INTENT_SCHEMA,
        INCIDENT_CONTINUATION_INTENT_SCHEMA,
    }:
        durable_unlink(path)
        try:
            durable_unlink(capture_path)
        except FileNotFoundError:
            pass
    print(run_id)


def command_ensure_automatic_record(args):
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    if policy["authority"] not in {"promotion", "promotion-upstream"}:
        fail("policy does not use automatic standalone authority")
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=True,
    )
    run = load_json_file(
        args.run_json,
        "workflow run response",
        private=True,
    )
    run_id = str(args.run_id)
    if not POSITIVE_INTEGER.fullmatch(run_id):
        fail("run ID must be a positive integer")
    workflow_id = str(args.workflow_id)
    if not POSITIVE_INTEGER.fullmatch(workflow_id):
        fail("workflow ID must be a positive integer")
    if not re.fullmatch(r"[0-9a-f]{40}", args.workflow_blob_sha):
        fail("workflow blob SHA must be a full lowercase Git object ID")
    path = record_path(directory, run_id)
    if path.exists() or path.is_symlink():
        record = load_record(directory, run_id)
        verified = verify_record(
            record,
            policy,
            args.repository,
            args.current_master,
            workflow_id,
            args.workflow_blob_sha,
        )
        validate_run_against_record(run, verified)
    else:
        created_at = utc_now()
        display_title = run.get("display_title") if isinstance(run, dict) else None
        validate_scalar_string(
            display_title,
            "workflow run display title",
            allow_empty=False,
        )
        record = {
            "schemaVersion": RECORD_SCHEMA,
            "repository": args.repository,
            "operation": policy["operation"],
            "workflow": policy["workflow"],
            "workflowId": int(workflow_id),
            "workflowBlobSha": args.workflow_blob_sha,
            "event": policy["event"],
            "environment": policy["environment"],
            "runId": int(run_id),
            "runUrl": (
                f"https://github.com/{args.repository}/actions/runs/{run_id}"
            ),
            "runAttempt": 1,
            "displayTitle": display_title,
            "controlSha": args.current_master,
            "subjectSha": None,
            "targetSha": None,
            "inputs": {},
            "inputHash": canonical_input_hash({}),
            "authorityOwner": AUTHORITY_OWNER,
            "createdAt": utc_text(created_at),
            "expiresAt": utc_text(
                created_at + dt.timedelta(seconds=AUTHORITY_TTL_SECONDS)
            ),
            "state": "issued",
            "version": 1,
            "approvals": [],
            "inflightApproval": None,
        }
        validate_run_against_record(run, record)
        atomic_create(path, record)
        verified = record
    print(canonical_json({
        "controlSha": verified["controlSha"],
        "continuation": verified.get("continuation"),
        "dispatchInputs": effective_dispatch_inputs(verified),
        "displayTitle": verified["displayTitle"],
        "environment": verified["environment"],
        "inputHash": verified["inputHash"],
        "inflightApproval": verified["inflightApproval"],
        "inputs": verified["inputs"],
        "operation": verified["operation"],
        "runId": verified["runId"],
        "state": verified["state"],
        "subjectSha": verified["subjectSha"],
        "targetSha": verified["targetSha"],
        "version": verified["version"],
        "workflow": verified["workflow"],
    }))


def bound_intent_record(directory, intent):
    record = load_record(directory, intent["runId"])
    if any(record[name] != intent[name] for name in (
        "repository", "operation", "workflow", "event", "environment", "controlSha",
        "subjectSha", "targetSha", "inputs", "inputHash", "workflowId",
        "workflowBlobSha", "runId", "runUrl", "authorityOwner",
    )) or record["runAttempt"] != 1 or record["displayTitle"] != render_template(
        intent["displayTitleTemplate"], intent, run_id=intent["runId"],
    ):
        fail("bound prepared intent/record mismatch")
    if intent["schemaVersion"] == INCIDENT_CONTINUATION_INTENT_SCHEMA:
        if (
            record["schemaVersion"] != RECORD_SCHEMA_V6
            or record["continuation"] != intent["continuation"]
        ):
            fail("bound incident continuation intent/record mismatch")
    return record


def retired_bound_intent(directory, intent):
    if intent["schemaVersion"] != PREPARED_INTENT_SCHEMA or intent["state"] != "bound":
        return False
    record = bound_intent_record(directory, intent)
    if record["schemaVersion"] == RECORD_SCHEMA_V5:
        retirement = record["retirement"]
        if (
            retirement["intentDigest"] != evidence_digest(intent)
            or retirement["captureSha256"] != zero_execution_capture(directory, intent)["sha256"]
            or intent["preparedSeal"]["policySha256"] != evidence_digest(retirement["policy"])
        ):
            fail("preflight-read retirement does not match its preserved generation")
        return True
    if record["schemaVersion"] == RECORD_SCHEMA_V4:
        retirement = record["retirement"]
        if (
            retirement["intentDigest"] != evidence_digest(intent)
            or retirement["captureSha256"] != zero_execution_capture(directory, intent)["sha256"]
            or intent["preparedSeal"]["policySha256"] != evidence_digest(retirement["policy"])
        ):
            fail("approved-zero-execution retirement does not match its preserved generation")
        return True
    return (
        record["state"] == "retired"
        and record["approvals"] == []
        and record["inflightApproval"] is None
    )


def preserve_spent_intent(directory, intent):
    if not retired_bound_intent(directory, intent):
        fail("only an exact retired bound generation may be preserved for replacement")
    identity = file_identity(directory / intent["captureFile"])
    if not same_persisted_generation(identity, intent["preparedSeal"]["captureIdentity"]):
        fail("spent capture generation was replaced")
    archive = directory / f"spent-{intent['requestKey']}-{Path(intent['captureFile']).stem}.json"
    if archive.exists() or archive.is_symlink():
        if load_intent_file(archive, intent["requestKey"]) != intent:
            fail("spent generation archive does not match the exact retired intent")
    else:
        # Persist BEFORE replacing the current slot. A crash leaves either the
        # old bound slot or the new prepared slot, never reopens the spent one.
        atomic_create(archive, intent)


def preserve_incident_spent_intent(directory, intent, predecessor):
    if (
        intent["state"] != "bound"
        or str(intent["runId"]) != str(predecessor["runId"])
    ):
        fail("incident continuation may preserve only its exact predecessor")
    record = bound_intent_record(directory, intent)
    if (
        record["state"] not in {"issued", "consumed"}
        or evidence_digest(record) != evidence_digest(predecessor)
    ):
        fail("incident continuation predecessor intent is not terminal authority")
    archive = directory / (
        "incident-spent-"
        f"{intent['requestKey']}-"
        f"{Path(intent['captureFile']).stem}.json"
    )
    if archive.exists() or archive.is_symlink():
        if load_intent_file(archive, intent["requestKey"]) != intent:
            fail("incident predecessor archive differs")
    else:
        atomic_create(archive, intent)


def find_blocking_authorities(
    directory, normalized, repo_root=None
):
    matches = []
    incident_candidate = (
        incident_continuation_candidate(directory, normalized, repo_root)
        if normalized["operation"] == INCIDENT_OPERATION
        else None
    )
    for candidate in sorted(directory.glob("request-*.json")):
        key = candidate.stem.removeprefix("request-")
        intent = load_intent(directory, key)
        if intent["repository"] == normalized["repository"]:
            if intent["schemaVersion"] == PREPARED_INTENT_SCHEMA and intent["state"] == "bound":
                # Retain this one-use generation, without globally fencing later
                # operations after the bound record is resolved. The record scan
                # below still fences claimed/inflight/rejecting runs.
                if retired_bound_intent(directory, intent) or key != request_key(normalized):
                    continue
            if (
                incident_candidate is not None
                and intent["state"] == "bound"
                and str(intent["runId"])
                == str(incident_candidate["runId"])
            ):
                continue
            matches.append((f"intent:{key}", intent["state"]))
    for candidate in sorted(directory.glob("*.json")):
        run_id = candidate.stem
        if run_id.startswith("request-"):
            continue
        incident_spent = re.fullmatch(
            r"incident-spent-([0-9a-f]{64})-"
            r"(dispatch-[0-9a-f]{32})",
            run_id,
        )
        if incident_spent:
            intent = load_intent_file(candidate, incident_spent[1])
            if (
                Path(intent["captureFile"]).stem != incident_spent[2]
                or intent["state"] != "bound"
            ):
                fail("incident predecessor archive is invalid")
            record = bound_intent_record(directory, intent)
            if record["state"] not in {"issued", "consumed"}:
                fail("incident predecessor archive authority is unresolved")
            continue
        spent = re.fullmatch(r"spent-([0-9a-f]{64})-(dispatch-[0-9a-f]{32})", run_id)
        if spent:
            intent = load_intent_file(candidate, spent[1])
            if (
                Path(intent["captureFile"]).stem != spent[2]
                or not retired_bound_intent(directory, intent)
            ):
                fail("spent generation lacks exact retired bound authority")
            continue
        if not POSITIVE_INTEGER.fullmatch(run_id):
            fail("authority directory contains an unexpected JSON file")
        record = load_record(directory, run_id)
        if record["repository"] != normalized["repository"]:
            continue
        globally_unresolved = record["state"] in {
            "claimed",
            "inflight",
            "rejecting",
        }
        exact_one_use = (
            record["controlSha"] == normalized["controlSha"]
            and record["operation"] == normalized["operation"]
            and record["inputHash"] == normalized["inputHash"]
            and record["state"] in {"issued", "consumed"}
            and (
                normalized["operation"] != INCIDENT_OPERATION
                or (
                    incident_candidate is not None
                    and str(record["runId"])
                    == str(incident_candidate["runId"])
                )
            )
        )
        if globally_unresolved or exact_one_use:
            matches.append((run_id, record["state"]))
    return matches


def command_blocking_record(args):
    authority_path = Path(args.authority_dir)
    if not authority_path.exists():
        return
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    normalized = load_json_file(
        args.normalized,
        "normalized request",
        private=True,
    )
    if not isinstance(normalized, dict) or set(normalized) != NORMALIZED_KEYS:
        fail("normalized request has an unexpected schema")
    if normalized["schemaVersion"] != NORMALIZED_SCHEMA:
        fail("normalized request schema version is unsupported")
    matches = find_blocking_authorities(
        directory, normalized, args.repo_root
    )
    if matches:
        print(f"{matches[0][0]}\t{matches[0][1]}")


def command_incident_continuation_candidate(args):
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    normalized = load_normalized(
        args.normalized,
        policy,
        args.repository,
        args.current_master,
    )
    if normalized["operation"] != INCIDENT_OPERATION:
        return
    authority_path = Path(args.authority_dir)
    if not authority_path.exists():
        return
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    predecessor = incident_continuation_candidate(
        directory, normalized, args.repo_root
    )
    if predecessor is None:
        return
    print(
        canonical_json(
            {
                "predecessorRunId": predecessor["runId"],
                "predecessorControlSha": predecessor["controlSha"],
                "predecessorAuthoritySha256": evidence_digest(predecessor),
                "predecessorAuthorityState": predecessor["state"],
            }
        )
    )


def command_verify_incident_continuation(args):
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    record = load_record(directory, args.run_id)
    verify_record(
        record,
        policy,
        args.repository,
        args.current_master,
        args.workflow_id,
        args.workflow_blob_sha,
    )
    if record["schemaVersion"] != RECORD_SCHEMA_V6:
        fail("authority record is not an incident continuation")
    continuation = record["continuation"]
    predecessor = load_record(
        directory, continuation["predecessorRunId"]
    )
    predecessor_run = load_incident_predecessor_run(
        args.predecessor_run_json, predecessor
    )
    if evidence_digest(predecessor_run) != continuation[
        "predecessorRunSha256"
    ]:
        fail("incident continuation predecessor run response changed")
    print(
        canonical_json(
            {
                "generation": continuation["generation"],
                "journalIdentitySha256": continuation[
                    "journalIdentitySha256"
                ],
                "predecessorControlSha": continuation[
                    "predecessorControlSha"
                ],
                "predecessorRunId": continuation["predecessorRunId"],
            }
        )
    )


def command_issue(args):
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    owns_lock = args.token is None
    token = (
        acquire_lock_file(directory, args.run_id, os.getpid())
        if owns_lock
        else args.token
    )
    try:
        run = load_json_file(args.run_json, "workflow run response", private=True)
        policy = validate_policy(load_json_text(args.policy_json, "policy"))

        def issue(record):
            verify_record(
                record,
                policy,
                args.repository,
                args.current_master,
                args.workflow_id,
                args.workflow_blob_sha,
            )
            if (
                args.expected_version is not None
                and record["version"] != args.expected_version
            ):
                fail("claimed authority changed before issuance")
            if record["state"] != "claimed":
                fail("only a claimed authority record can be issued")
            validate_run_against_record(run, record)
            active = (
                run.get("status")
                in {"queued", "waiting", "pending", "requested", "in_progress"}
                and run.get("conclusion") in {None, ""}
            )
            # Ungated runs start or finish before materialization; record the
            # exercised authority as spent instead of leaving a global claim.
            terminal = (
                args.allow_terminal
                and run.get("status") == "completed"
                and run.get("conclusion") not in {None, ""}
            )
            if not (active or terminal):
                fail("claimed authority run is not active")
            record["state"] = "issued"
            issued_at = utc_now()
            record["createdAt"] = utc_text(issued_at)
            record["expiresAt"] = utc_text(
                issued_at + dt.timedelta(seconds=AUTHORITY_TTL_SECONDS)
            )
            record["version"] += 1
            return record

        update_record_with_lock(directory, args.run_id, token, issue)
    finally:
        if owns_lock:
            try:
                require_lock(directory, args.run_id, token).unlink()
            except FileNotFoundError:
                pass


REJECTED_TERMINAL_JOB_CONCLUSIONS = {"cancelled", "skipped"}
SAFE_REJECTION_STEP_CONCLUSIONS = {None, "", "cancelled", "skipped"}


def load_job_list(path, label):
    payload = load_json_file(path, label, private=True)
    if (
        not isinstance(payload, dict)
        or not isinstance(payload.get("total_count"), int)
        or not isinstance(payload.get("jobs"), list)
        or payload["total_count"] != len(payload["jobs"])
    ):
        fail(f"{label} has an unexpected shape")
    for job in payload["jobs"]:
        if not isinstance(job, dict):
            fail(f"{label} contains a malformed job")
    return payload["jobs"]


def load_pending_deployments(path, label):
    payload = load_json_file(path, label, private=True)
    if not isinstance(payload, list):
        fail(f"{label} must be a list")
    return payload


def load_approval_reviews(path, label):
    payload = load_json_file(path, label, private=True)
    if not isinstance(payload, list):
        fail(f"{label} must be a list")
    return payload


def validate_rejection_job_steps(job, label):
    if "steps" not in job or "conclusion" not in job:
        fail(f"{label} contains incomplete job evidence")
    steps = job["steps"]
    if not isinstance(steps, list):
        fail(f"{label} contains malformed job steps")
    for step in steps:
        if (
            not isinstance(step, dict)
            or "conclusion" not in step
            or step["conclusion"] not in SAFE_REJECTION_STEP_CONCLUSIONS
        ):
            fail(f"{label} proves a job step completed before cancellation")


def validate_rejection_jobs_shape(jobs, label):
    job_ids = []
    for job in jobs:
        if (
            "status" not in job
            or "conclusion" not in job
            or not POSITIVE_INTEGER.fullmatch(str(job.get("id", "")))
        ):
            fail(f"{label} contains incomplete job identity")
        job_ids.append(int(job["id"]))
        validate_rejection_job_steps(job, label)
    if len(job_ids) != len(set(job_ids)):
        fail(f"{label} contains duplicate job identity")


def validate_prerequisite_rejection_preconditions(
    record,
    run,
    jobs,
    pending,
    approvals,
):
    validate_run_against_record(run, record)
    validate_rejection_jobs_shape(
        jobs,
        "prerequisite-rejected jobs response",
    )
    if run.get("status") != "waiting" or run.get("conclusion") not in {None, ""}:
        fail("prerequisite-rejected run is not waiting at its protected gate")
    if len(pending) != 1:
        fail("prerequisite-rejected run does not have one pending deployment")
    environment = pending[0].get("environment")
    if (
        not isinstance(environment, dict)
        or environment.get("name") != record["environment"]
        or not POSITIVE_INTEGER.fullmatch(str(environment.get("id", "")))
    ):
        fail("prerequisite-rejected run is waiting on a different environment")
    waiting_job_ids = []
    for job in jobs:
        waiting_safe = (
            job.get("status") == "waiting"
            and job.get("conclusion") in {None, ""}
            and POSITIVE_INTEGER.fullmatch(str(job.get("id", "")))
        )
        skipped_safe = (
            job.get("status") == "completed"
            and job.get("conclusion") == "skipped"
        )
        if not waiting_safe and not skipped_safe:
            fail("prerequisite-rejected run has a started or terminal job")
        if waiting_safe:
            waiting_job_ids.append(int(job["id"]))
    if len(waiting_job_ids) != 1:
        fail("prerequisite-rejected run does not have one waiting job")
    if approvals:
        fail("prerequisite-rejected run already has an environment review")
    return {
        "environmentId": int(environment["id"]),
        "waitingJobIds": waiting_job_ids,
    }


def validate_prerequisite_rejection_terminal(
    record,
    run,
    jobs,
    pending,
    approvals,
):
    validate_run_against_record(run, record)
    validate_rejection_jobs_shape(
        jobs,
        "cancelled prerequisite-rejected jobs response",
    )
    if run.get("status") != "completed" or run.get("conclusion") != "cancelled":
        fail("prerequisite-rejected run did not terminate as cancelled")
    if pending:
        fail("cancelled prerequisite-rejected run still has a pending deployment")
    if approvals:
        fail("cancelled prerequisite-rejected run has an environment review")
    for job in jobs:
        if (
            job.get("status") != "completed"
            or job.get("conclusion") not in REJECTED_TERMINAL_JOB_CONCLUSIONS
        ):
            fail("cancelled prerequisite-rejected run has an unsafe job outcome")
    observed_job_ids = {
        int(job["id"])
        for job in jobs
        if POSITIVE_INTEGER.fullmatch(str(job.get("id", "")))
    }
    if not set(record["rejection"]["waitingJobIds"]).issubset(observed_job_ids):
        fail("cancelled prerequisite-rejected run lost its waiting job identity")


def load_prerequisite_rejection_policy(args):
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    return directory, policy


def command_begin_prerequisite_rejection(args):
    directory, policy = load_prerequisite_rejection_policy(args)
    validate_scalar_string(
        args.failure_reason,
        "prerequisite rejection failure reason",
        allow_empty=False,
    )
    if len(args.failure_reason) > 4096:
        fail("prerequisite rejection failure reason is too long")
    if not re.fullmatch(r"[0-9a-f]{64}", args.failure_evidence_sha256):
        fail("prerequisite rejection failure evidence digest is invalid")
    run = load_json_file(
        args.pre_run_json,
        "prerequisite-rejected run response",
        private=True,
    )
    jobs = load_job_list(
        args.pre_jobs_json,
        "prerequisite-rejected jobs response",
    )
    pending = load_pending_deployments(
        args.pre_pending_json,
        "prerequisite-rejected pending deployments response",
    )
    approvals = load_approval_reviews(
        args.pre_approvals_json,
        "prerequisite-rejected approval reviews response",
    )
    pre_digests = {
        "runSha256": evidence_digest(run),
        "jobsSha256": evidence_digest(jobs),
        "pendingSha256": evidence_digest(pending),
        "approvalsSha256": evidence_digest(approvals),
    }
    pre_evidence = {
        "run": run,
        "jobs": jobs,
        "pending": pending,
        "approvals": approvals,
    }

    def begin(record):
        verified = verify_record(
            record,
            policy,
            args.repository,
            args.current_master,
            args.workflow_id,
            args.workflow_blob_sha,
        )
        if verified["state"] != "claimed":
            fail("only a claimed authority can begin prerequisite rejection")
        if verified["version"] != args.expected_version:
            fail("claimed authority changed before prerequisite rejection")
        facts = validate_prerequisite_rejection_preconditions(
            verified,
            run,
            jobs,
            pending,
            approvals,
        )
        started_at = utc_text(utc_now())
        rejection = {
            "reason": "prerequisite-rejected",
            "failureReason": args.failure_reason,
            "failureEvidenceSha256": args.failure_evidence_sha256,
            "evidence": pre_evidence,
            "evidenceDigest": prerequisite_rejection_digest(
                args.repository,
                args.current_master,
                verified["inputHash"],
                verified["runId"],
                verified["version"],
                args.failure_reason,
                args.failure_evidence_sha256,
                pre_evidence,
            ),
            "startedAt": started_at,
            "masterShaAtRejection": args.current_master,
            "recordVersion": verified["version"],
            "inputHash": verified["inputHash"],
            "environmentId": facts["environmentId"],
            "waitingJobIds": facts["waitingJobIds"],
            **pre_digests,
        }
        record["schemaVersion"] = RECORD_SCHEMA_V3
        record["state"] = "rejecting"
        record["version"] += 1
        record["rejection"] = rejection
        record["retirement"] = None
        return record

    updated = update_record_with_lock(
        directory,
        args.run_id,
        args.token,
        begin,
    )
    print(
        canonical_json(
            {
                "runId": updated["runId"],
                "state": updated["state"],
                "version": updated["version"],
                "rejection": updated["rejection"],
            }
        )
    )


def command_retire_prerequisite_rejected_claim(args):
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    terminal_run = load_json_file(
        args.terminal_run_json,
        "cancelled prerequisite-rejected run response",
        private=True,
    )
    terminal_jobs = load_job_list(
        args.terminal_jobs_json,
        "cancelled prerequisite-rejected jobs response",
    )
    terminal_pending = load_pending_deployments(
        args.terminal_pending_json,
        "cancelled prerequisite-rejected pending deployments response",
    )
    terminal_approvals = load_approval_reviews(
        args.terminal_approvals_json,
        "cancelled prerequisite-rejected approval reviews response",
    )
    terminal_digests = {
        "runSha256": evidence_digest(terminal_run),
        "jobsSha256": evidence_digest(terminal_jobs),
        "pendingSha256": evidence_digest(terminal_pending),
        "approvalsSha256": evidence_digest(terminal_approvals),
    }
    if not FULL_SHA.fullmatch(args.live_master_sha):
        fail("prerequisite rejection live master SHA is invalid")
    terminal_evidence = {
        "run": terminal_run,
        "jobs": terminal_jobs,
        "pending": terminal_pending,
        "approvals": terminal_approvals,
    }

    def retire(record):
        request = load_matching_rejection_request(args, record)
        verified = verify_rejection_continuation_record(
            record,
            request,
            args.repository,
            args.control_sha,
            args.workflow_id,
            args.workflow_blob_sha,
        )
        if verified["version"] != args.expected_version:
            fail("rejecting authority changed before prerequisite retirement")
        validate_prerequisite_rejection_terminal(
            verified,
            terminal_run,
            terminal_jobs,
            terminal_pending,
            terminal_approvals,
        )
        record["state"] = "retired"
        record["version"] += 1
        record["retirement"] = {
            "reason": "prerequisite-rejected",
            "evidence": terminal_evidence,
            "evidenceDigest": prerequisite_rejection_retirement_digest(
                args.repository,
                args.control_sha,
                args.live_master_sha,
                verified["rejection"]["evidenceDigest"],
                terminal_evidence,
            ),
            "retiredAt": utc_text(utc_now()),
            "masterShaAtRetirement": args.live_master_sha,
            "controlShaAtRetirement": args.control_sha,
            **terminal_digests,
        }
        return record

    updated = update_record_with_lock(
        directory,
        args.run_id,
        args.token,
        retire,
    )
    print(
        canonical_json(
            {
                "runId": updated["runId"],
                "state": updated["state"],
                "version": updated["version"],
                "retirement": updated["retirement"],
            }
        )
    )


def command_retire_inert_claim(args):
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    run = load_json_file(args.run_json, "workflow run response", private=True)
    jobs = load_json_file(args.jobs_json, "workflow jobs response", private=True)
    pending = load_json_file(
        args.pending_json,
        "pending deployments response",
        private=True,
    )
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    if (
        not isinstance(jobs, dict)
        or jobs.get("total_count") != 0
        or jobs.get("jobs") != []
    ):
        fail("terminal claimed run is not jobless")
    if not isinstance(pending, list) or pending:
        fail("terminal claimed run still has pending deployments")
    token = acquire_lock_file(directory, args.run_id, os.getpid())
    try:
        def retire(record):
            verify_record(
                record,
                policy,
                args.repository,
                args.current_master,
                args.workflow_id,
                args.workflow_blob_sha,
            )
            if record["state"] != "claimed":
                fail("only a claimed authority record can be retired")
            validate_run_against_record(run, record)
            if (
                run.get("status") != "completed"
                or run.get("conclusion") in {None, ""}
            ):
                fail("claimed authority run is not terminal")
            record["state"] = "retired"
            record["version"] += 1
            return record

        update_record_with_lock(directory, args.run_id, token, retire)
    finally:
        try:
            require_lock(directory, args.run_id, token).unlink()
        except FileNotFoundError:
            pass


def command_operation(args):
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    print(load_record(directory, args.run_id)["operation"])


def load_matching_rejection_request(args, record):
    request_path = Path(args.request)
    require_outside_repo(request_path, args.repo_root, "request file")
    request = load_json_file(
        request_path,
        "request file",
        private=True,
    )
    if (
        not isinstance(request, dict)
        or set(request) != REQUEST_KEYS
        or request["schemaVersion"] != REQUEST_SCHEMA
    ):
        fail("request has an unexpected schema")
    expected = {
        "repository": record["repository"],
        "operation": record["operation"],
        "controlSha": record["controlSha"],
        "subjectSha": record["subjectSha"],
        "targetSha": record["targetSha"],
        "inputs": record["inputs"],
    }
    for key, value in expected.items():
        if request.get(key) != value:
            if key == "inputs":
                fail("resume request does not match the authority record input hash")
            fail(f"resume request {key} does not match the authority record")
    return request


def verify_rejection_continuation_record(
    record,
    request,
    repository,
    control_sha,
    workflow_id,
    workflow_blob_sha,
):
    if not FULL_SHA.fullmatch(control_sha):
        fail("rejection continuation control SHA is invalid")
    if not POSITIVE_INTEGER.fullmatch(str(workflow_id)):
        fail("rejection continuation workflow ID is invalid")
    if not FULL_SHA.fullmatch(workflow_blob_sha):
        fail("rejection continuation workflow blob SHA is invalid")
    if record["state"] != "rejecting":
        fail("only a rejecting authority can continue prerequisite cancellation")
    if (
        record["schemaVersion"] != RECORD_SCHEMA_V3
        or record["rejection"]["reason"] != "prerequisite-rejected"
    ):
        fail("authority is not a prerequisite-rejection record")
    checks = {
        "repository": (record["repository"], repository),
        "control SHA": (record["controlSha"], control_sha),
        "workflow ID": (record["workflowId"], int(workflow_id)),
        "workflow blob SHA": (
            record["workflowBlobSha"],
            workflow_blob_sha,
        ),
        "request repository": (request["repository"], repository),
        "request control SHA": (request["controlSha"], control_sha),
    }
    for label, (observed, expected) in checks.items():
        if observed != expected:
            fail(f"rejection continuation {label} mismatch")
    return record


def command_read_resume_context(args):
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    record = load_record(directory, args.run_id)
    load_matching_rejection_request(args, record)
    prerequisite_rejection = (
        record["schemaVersion"] == RECORD_SCHEMA_V3
        and record["rejection"]["reason"] == "prerequisite-rejected"
    )
    print(
        canonical_json(
            {
                "controlSha": record["controlSha"],
                "environment": record["environment"],
                "inputHash": record["inputHash"],
                "operation": record["operation"],
                "prerequisiteRejection": prerequisite_rejection,
                "runId": record["runId"],
                "state": record["state"],
                "subjectSha": record["subjectSha"],
                "targetSha": record["targetSha"],
                "version": record["version"],
                "workflow": record["workflow"],
                "workflowBlobSha": record["workflowBlobSha"],
                "workflowId": record["workflowId"],
            }
        )
    )


def command_verify(args):
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    policy = validate_policy(load_json_text(args.policy_json, "policy"))
    record = load_record(directory, args.run_id)
    verified = verify_record(
        record,
        policy,
        args.repository,
        args.current_master,
        args.workflow_id,
        args.workflow_blob_sha,
    )
    print(canonical_json({
        "controlSha": verified["controlSha"],
        "continuation": verified.get("continuation"),
        "dispatchInputs": effective_dispatch_inputs(verified),
        "displayTitle": verified["displayTitle"],
        "environment": verified["environment"],
        "inputHash": verified["inputHash"],
        "inflightApproval": verified["inflightApproval"],
        "inputs": verified["inputs"],
        "operation": verified["operation"],
        "runId": verified["runId"],
        "state": verified["state"],
        "subjectSha": verified["subjectSha"],
        "targetSha": verified["targetSha"],
        "version": verified["version"],
        "workflow": verified["workflow"],
    }))


def command_acquire_lock(args):
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=True,
    )
    if args.owner_pid < 1:
        fail("lock owner PID must be positive")
    token = acquire_lock_file(directory, args.run_id, args.owner_pid)
    print(token)


def command_release_lock(args):
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    require_lock(directory, args.run_id, args.token).unlink()


def command_clear_stale_lock(args):
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    _, lock = load_lock(directory, args.run_id)
    if process_is_alive(lock["ownerPid"]):
        fail("authority lock is still held by a live process")
    require_lock(directory, args.run_id, lock["token"]).unlink()


def command_claim_approval(args):
    if not POSITIVE_INTEGER.fullmatch(str(args.approval_run_id)):
        fail("approval run ID must be a positive integer")
    if not POSITIVE_INTEGER.fullmatch(str(args.environment_id)):
        fail("environment ID must be a positive integer")
    if not re.fullmatch(r"[0-9a-f]{64}", args.gate_key):
        fail("gate key must be a lowercase SHA-256")
    validate_scalar_string(
        args.approval_operation,
        "approval operation",
        allow_empty=False,
    )
    validate_scalar_string(
        args.reviewer,
        "approval reviewer",
        allow_empty=False,
    )
    validate_scalar_string(
        args.approval_comment,
        "approval comment",
        allow_empty=False,
    )
    if args.approval_count_before < 0:
        fail("approval history baseline must be zero or positive")
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )

    def claim(record):
        if record["version"] != args.expected_version:
            fail("authority record changed before approval claim")
        if record["state"] not in {"issued", "consumed"}:
            fail("authority record is not available for a new approval")
        tuple_key = (
            str(args.approval_run_id),
            str(args.environment_id),
            args.gate_key,
        )
        if any(
            (
                str(receipt["runId"]),
                str(receipt["environmentId"]),
                receipt["gateKey"],
            )
            == tuple_key
            for receipt in record["approvals"]
        ):
            fail("authority record already approved this exact gate")
        record["inflightApproval"] = {
            "runId": int(args.approval_run_id),
            "operation": args.approval_operation,
            "environmentId": int(args.environment_id),
            "gateKey": args.gate_key,
            "claimedAt": utc_text(utc_now()),
            "previousState": record["state"],
            "reviewer": args.reviewer,
            "approvalComment": args.approval_comment,
            "approvalCountBefore": args.approval_count_before,
        }
        record["state"] = "inflight"
        record["version"] += 1
        return record

    updated = update_record_with_lock(
        directory,
        args.run_id,
        args.token,
        claim,
    )
    print(updated["version"])


def command_release_approval(args):
    if not POSITIVE_INTEGER.fullmatch(str(args.approval_run_id)):
        fail("approval run ID must be a positive integer")
    if not POSITIVE_INTEGER.fullmatch(str(args.environment_id)):
        fail("environment ID must be a positive integer")
    if not re.fullmatch(r"[0-9a-f]{64}", args.gate_key):
        fail("gate key must be a lowercase SHA-256")
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )

    def release(record):
        inflight = record["inflightApproval"]
        if record["state"] != "inflight" or not isinstance(inflight, dict):
            fail("authority record has no inflight approval")
        if (
            str(inflight["runId"]) != str(args.approval_run_id)
            or str(inflight["environmentId"]) != str(args.environment_id)
            or inflight["operation"] != args.approval_operation
            or inflight["gateKey"] != args.gate_key
        ):
            fail("inflight approval does not match the requested release")
        record["state"] = inflight["previousState"]
        record["inflightApproval"] = None
        record["version"] += 1
        return record

    update_record_with_lock(directory, args.run_id, args.token, release)


def command_complete_approval(args):
    if not POSITIVE_INTEGER.fullmatch(str(args.approval_run_id)):
        fail("approval run ID must be a positive integer")
    if not POSITIVE_INTEGER.fullmatch(str(args.environment_id)):
        fail("environment ID must be a positive integer")
    if not re.fullmatch(r"[0-9a-f]{64}", args.gate_key):
        fail("gate key must be a lowercase SHA-256")
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )

    def complete(record):
        if record["version"] != args.expected_version:
            fail("authority record changed after approval claim")
        inflight = record["inflightApproval"]
        if record["state"] != "inflight" or not isinstance(inflight, dict):
            fail("authority record has no inflight approval")
        if (
            str(inflight["runId"]) != str(args.approval_run_id)
            or str(inflight["environmentId"]) != str(args.environment_id)
            or inflight["operation"] != args.approval_operation
            or inflight["gateKey"] != args.gate_key
        ):
            fail("inflight approval does not match GitHub acceptance")
        record["approvals"].append(
            {
                "runId": int(args.approval_run_id),
                "operation": args.approval_operation,
                "environmentId": int(args.environment_id),
                "gateKey": args.gate_key,
                "approvedAt": utc_text(utc_now()),
            }
        )
        record["state"] = "consumed"
        record["inflightApproval"] = None
        record["version"] += 1
        return record

    update_record_with_lock(
        directory,
        args.run_id,
        args.token,
        complete,
    )


def command_reconcile_approval(args):
    if not POSITIVE_INTEGER.fullmatch(str(args.approval_run_id)):
        fail("approval run ID must be a positive integer")
    validate_scalar_string(
        args.approval_operation,
        "approval operation",
        allow_empty=False,
    )
    if args.pending_environment_id < 0:
        fail("pending environment ID must be zero or positive")
    if args.pending_environment_id == 0:
        if args.pending_gate_key != "none":
            fail("absent pending environment must use gate key none")
    elif not re.fullmatch(r"[0-9a-f]{64}", args.pending_gate_key):
        fail("pending gate key must be a lowercase SHA-256")
    if args.observed_approval_count < 0:
        fail("observed approval count must be zero or positive")
    active_statuses = {
        "queued",
        "in_progress",
        "waiting",
        "pending",
        "requested",
    }
    if args.run_status not in {*active_statuses, "completed"}:
        fail("reconciliation run status is invalid")
    directory = ensure_authority_dir(
        args.authority_dir,
        args.repo_root,
        create=False,
    )
    require_lock(directory, args.run_id, args.token)
    path = record_path(directory, args.run_id)
    record = load_record(directory, args.run_id)
    if record["version"] != args.expected_version:
        fail("authority record changed before approval reconciliation")
    inflight = record["inflightApproval"]
    if record["state"] != "inflight" or not isinstance(inflight, dict):
        fail("authority record has no inflight approval")
    if (
        str(inflight["runId"]) != str(args.approval_run_id)
        or inflight["operation"] != args.approval_operation
    ):
        fail("inflight approval does not match the reconciliation target")
    if args.observed_approval_count < inflight["approvalCountBefore"]:
        fail("approval history count moved backwards")

    same_pending_gate = (
        args.pending_environment_id > 0
        and str(inflight["environmentId"])
        == str(args.pending_environment_id)
        and inflight["gateKey"] == args.pending_gate_key
    )
    approval_observed = (
        args.observed_approval_count > inflight["approvalCountBefore"]
    )
    reconciled_at = utc_now()
    if approval_observed:
        tuple_key = (
            str(inflight["runId"]),
            str(inflight["environmentId"]),
            inflight["gateKey"],
        )
        if any(
            (
                str(receipt["runId"]),
                str(receipt["environmentId"]),
                receipt["gateKey"],
            )
            == tuple_key
            for receipt in record["approvals"]
        ):
            fail("inflight approval already has a consumed receipt")
        record["approvals"].append(
            {
                "runId": inflight["runId"],
                "operation": inflight["operation"],
                "environmentId": inflight["environmentId"],
                "gateKey": inflight["gateKey"],
                "approvedAt": utc_text(reconciled_at),
            }
        )
        record["state"] = "consumed"
        record["inflightApproval"] = None
        outcome = "consumed"
    elif same_pending_gate and args.run_status in active_statuses:
        record["state"] = inflight["previousState"]
        record["inflightApproval"] = None
        record["createdAt"] = utc_text(reconciled_at)
        record["expiresAt"] = utc_text(
            reconciled_at + dt.timedelta(seconds=AUTHORITY_TTL_SECONDS)
        )
        outcome = "retry"
    else:
        print("unresolved")
        return
    record["version"] += 1
    atomic_replace(path, record)
    print(outcome)


def common_authority_arguments(parser):
    parser.add_argument("--authority-dir", required=True)
    parser.add_argument("--repo-root", required=True)


def build_parser():
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)

    validate_request = subparsers.add_parser("validate-request")
    validate_request.add_argument("--request", required=True)
    validate_request.add_argument("--policy-json", required=True)
    validate_request.add_argument("--repository", required=True)
    validate_request.add_argument("--current-master", required=True)
    validate_request.add_argument("--repo-root", required=True)
    validate_request.add_argument("--output", required=True)
    validate_request.set_defaults(function=command_validate_request)

    preflight_root = subparsers.add_parser("preflight-root")
    common_authority_arguments(preflight_root)
    preflight_root.set_defaults(function=command_preflight_root)

    request_operation = subparsers.add_parser("request-operation")
    request_operation.add_argument("--request", required=True)
    request_operation.add_argument("--repo-root", required=True)
    request_operation.set_defaults(function=command_request_operation)

    write_inputs = subparsers.add_parser("write-inputs")
    write_inputs.add_argument("--normalized", required=True)
    write_inputs.add_argument("--output", required=True)
    write_inputs.add_argument("--repo-root", required=True)
    write_inputs.set_defaults(function=command_write_inputs)

    claim_request = subparsers.add_parser("claim-request")
    claim_request.add_argument("--normalized", required=True)
    claim_request.add_argument("--policy-json", required=True)
    claim_request.add_argument("--repository", required=True)
    claim_request.add_argument("--current-master", required=True)
    claim_request.add_argument("--workflow-id", required=True)
    claim_request.add_argument("--workflow-blob-sha", required=True)
    claim_request.add_argument("--owner-pid", required=True, type=int)
    claim_request.add_argument("--incident-predecessor-run-json")
    claim_request.add_argument("--incident-exclusivity-json")
    common_authority_arguments(claim_request)
    claim_request.set_defaults(function=command_claim_request)

    for name, function in (
        ("prepare-disabled-ghosts", command_prepare_disabled_ghosts),
        ("verify-prepared", command_verify_prepared),
        ("dispatch-prepared", command_dispatch_prepared),
    ):
        special = subparsers.add_parser(name)
        common_authority_arguments(special)
        for argument in (
            "request", "normalized", "inputs-file", "policy-json", "repository",
            "current-master", "workflow-id", "workflow-blob-sha", "observation-json",
        ):
            special.add_argument(f"--{argument}", required=True)
        if name != "verify-prepared":
            special.add_argument("--owner-pid", required=True, type=int)
        if name == "prepare-disabled-ghosts":
            special.add_argument("--incident-predecessor-run-json")
            special.add_argument("--incident-exclusivity-json")
        if name == "dispatch-prepared":
            special.add_argument("--expected-snapshot", required=True)
        special.set_defaults(function=function)

    for name, function in (
        ("prepared-context", command_prepared_context),
        ("discard-prepared", command_discard_prepared),
    ):
        special = subparsers.add_parser(name)
        common_authority_arguments(special)
        for argument in ("request", "repository", "workflow-id", "workflow-path"):
            special.add_argument(f"--{argument}", required=True)
        if name == "discard-prepared":
            special.add_argument("--expected-snapshot", required=True)
        special.set_defaults(function=function)

    for name, function in (
        ("zero-execution-context", command_zero_execution_context),
        ("retire-zero-execution", command_retire_zero_execution),
        ("preflight-read-context", command_preflight_read_context),
        ("retire-preflight-read-only-failure", command_retire_preflight_read),
    ):
        special = subparsers.add_parser(name)
        common_authority_arguments(special)
        for argument in ("request", "repository", "workflow-id", "workflow-path", "policy-json"):
            special.add_argument(f"--{argument}", required=True)
        if name == "preflight-read-context":
            special.add_argument("--current-master")
        if name in {"retire-zero-execution", "retire-preflight-read-only-failure"}:
            for argument in (
                "current-master", "expected-snapshot", "token",
                "first-observation", "second-observation",
            ):
                special.add_argument(f"--{argument}", required=True)
        special.set_defaults(function=function)

    record_dispatch_status = subparsers.add_parser(
        "record-dispatch-status"
    )
    record_dispatch_status.add_argument("--normalized", required=True)
    record_dispatch_status.add_argument("--policy-json", required=True)
    record_dispatch_status.add_argument("--repository", required=True)
    record_dispatch_status.add_argument("--current-master", required=True)
    record_dispatch_status.add_argument("--workflow-id", required=True)
    record_dispatch_status.add_argument(
        "--workflow-blob-sha",
        required=True,
    )
    record_dispatch_status.add_argument(
        "--expected-version",
        required=True,
        type=int,
    )
    record_dispatch_status.add_argument(
        "--dispatch-status",
        required=True,
        type=int,
    )
    record_dispatch_status.add_argument("--expected-capture-file")
    common_authority_arguments(record_dispatch_status)
    record_dispatch_status.set_defaults(
        function=command_record_dispatch_status
    )

    cancel_intent = subparsers.add_parser("cancel-intent")
    cancel_intent.add_argument("--normalized", required=True)
    cancel_intent.add_argument("--policy-json", required=True)
    cancel_intent.add_argument("--repository", required=True)
    cancel_intent.add_argument("--current-master", required=True)
    cancel_intent.add_argument("--workflow-id", required=True)
    cancel_intent.add_argument("--workflow-blob-sha", required=True)
    cancel_intent.add_argument("--expected-version", required=True, type=int)
    cancel_intent.add_argument("--owner-pid", required=True, type=int)
    common_authority_arguments(cancel_intent)
    cancel_intent.set_defaults(function=command_cancel_intent)

    bind_intent = subparsers.add_parser("bind-intent")
    bind_intent.add_argument("--normalized", required=True)
    bind_intent.add_argument("--policy-json", required=True)
    bind_intent.add_argument("--repository", required=True)
    bind_intent.add_argument("--current-master", required=True)
    bind_intent.add_argument("--workflow-id", required=True)
    bind_intent.add_argument("--workflow-blob-sha", required=True)
    bind_intent.add_argument("--expected-run-id")
    bind_intent.add_argument("--expected-capture-file")
    bind_intent.add_argument("--allow-missing", action="store_true")
    common_authority_arguments(bind_intent)
    bind_intent.set_defaults(function=command_bind_intent)

    ensure_automatic_record = subparsers.add_parser(
        "ensure-automatic-record"
    )
    ensure_automatic_record.add_argument("--run-id", required=True)
    ensure_automatic_record.add_argument("--run-json", required=True)
    ensure_automatic_record.add_argument("--policy-json", required=True)
    ensure_automatic_record.add_argument("--repository", required=True)
    ensure_automatic_record.add_argument("--current-master", required=True)
    ensure_automatic_record.add_argument("--workflow-id", required=True)
    ensure_automatic_record.add_argument(
        "--workflow-blob-sha",
        required=True,
    )
    common_authority_arguments(ensure_automatic_record)
    ensure_automatic_record.set_defaults(
        function=command_ensure_automatic_record
    )

    blocking_record = subparsers.add_parser("blocking-record")
    blocking_record.add_argument("--normalized", required=True)
    common_authority_arguments(blocking_record)
    blocking_record.set_defaults(function=command_blocking_record)

    continuation_candidate = subparsers.add_parser(
        "incident-continuation-candidate"
    )
    continuation_candidate.add_argument("--normalized", required=True)
    continuation_candidate.add_argument("--policy-json", required=True)
    continuation_candidate.add_argument("--repository", required=True)
    continuation_candidate.add_argument("--current-master", required=True)
    continuation_candidate.add_argument("--workflow-id", required=True)
    continuation_candidate.add_argument(
        "--workflow-blob-sha", required=True
    )
    common_authority_arguments(continuation_candidate)
    continuation_candidate.set_defaults(
        function=command_incident_continuation_candidate
    )

    verify_continuation = subparsers.add_parser(
        "verify-incident-continuation"
    )
    verify_continuation.add_argument("--run-id", required=True)
    verify_continuation.add_argument(
        "--predecessor-run-json", required=True
    )
    verify_continuation.add_argument("--policy-json", required=True)
    verify_continuation.add_argument("--repository", required=True)
    verify_continuation.add_argument("--current-master", required=True)
    verify_continuation.add_argument("--workflow-id", required=True)
    verify_continuation.add_argument(
        "--workflow-blob-sha", required=True
    )
    common_authority_arguments(verify_continuation)
    verify_continuation.set_defaults(
        function=command_verify_incident_continuation
    )

    issue = subparsers.add_parser("issue")
    issue.add_argument("--run-id", required=True)
    issue.add_argument("--run-json", required=True)
    issue.add_argument("--policy-json", required=True)
    issue.add_argument("--repository", required=True)
    issue.add_argument("--current-master", required=True)
    issue.add_argument("--workflow-id", required=True)
    issue.add_argument("--workflow-blob-sha", required=True)
    issue.add_argument("--token")
    issue.add_argument("--expected-version", type=int)
    issue.add_argument("--allow-terminal", action="store_true")
    common_authority_arguments(issue)
    issue.set_defaults(function=command_issue)

    begin_prerequisite_rejection = subparsers.add_parser(
        "begin-prerequisite-rejection"
    )
    begin_prerequisite_rejection.add_argument("--run-id", required=True)
    begin_prerequisite_rejection.add_argument("--token", required=True)
    begin_prerequisite_rejection.add_argument(
        "--failure-reason",
        required=True,
    )
    begin_prerequisite_rejection.add_argument(
        "--failure-evidence-sha256",
        required=True,
    )
    begin_prerequisite_rejection.add_argument(
        "--expected-version",
        required=True,
        type=int,
    )
    begin_prerequisite_rejection.add_argument(
        "--pre-run-json",
        required=True,
    )
    begin_prerequisite_rejection.add_argument(
        "--pre-jobs-json",
        required=True,
    )
    begin_prerequisite_rejection.add_argument(
        "--pre-pending-json",
        required=True,
    )
    begin_prerequisite_rejection.add_argument(
        "--pre-approvals-json",
        required=True,
    )
    begin_prerequisite_rejection.add_argument("--policy-json", required=True)
    begin_prerequisite_rejection.add_argument("--repository", required=True)
    begin_prerequisite_rejection.add_argument(
        "--current-master",
        required=True,
    )
    begin_prerequisite_rejection.add_argument(
        "--workflow-id",
        required=True,
    )
    begin_prerequisite_rejection.add_argument(
        "--workflow-blob-sha",
        required=True,
    )
    common_authority_arguments(begin_prerequisite_rejection)
    begin_prerequisite_rejection.set_defaults(
        function=command_begin_prerequisite_rejection
    )

    retire_rejected = subparsers.add_parser(
        "retire-prerequisite-rejected-claim"
    )
    retire_rejected.add_argument("--run-id", required=True)
    retire_rejected.add_argument(
        "--expected-version",
        required=True,
        type=int,
    )
    retire_rejected.add_argument("--token", required=True)
    retire_rejected.add_argument("--terminal-run-json", required=True)
    retire_rejected.add_argument("--terminal-jobs-json", required=True)
    retire_rejected.add_argument("--terminal-pending-json", required=True)
    retire_rejected.add_argument("--terminal-approvals-json", required=True)
    retire_rejected.add_argument("--request", required=True)
    retire_rejected.add_argument("--repository", required=True)
    retire_rejected.add_argument("--control-sha", required=True)
    retire_rejected.add_argument("--live-master-sha", required=True)
    retire_rejected.add_argument("--workflow-id", required=True)
    retire_rejected.add_argument("--workflow-blob-sha", required=True)
    common_authority_arguments(retire_rejected)
    retire_rejected.set_defaults(
        function=command_retire_prerequisite_rejected_claim
    )

    classify_unmaterialized = subparsers.add_parser(
        "classify-unmaterialized-run"
    )
    classify_unmaterialized.add_argument("--run-json", required=True)
    classify_unmaterialized.add_argument("--workflow-json", required=True)
    classify_unmaterialized.add_argument("--jobs-json", required=True)
    classify_unmaterialized.add_argument("--pending-json", required=True)
    classify_unmaterialized.add_argument("--approvals-json", required=True)
    classify_unmaterialized.add_argument("--artifacts-json", required=True)
    classify_unmaterialized.add_argument("--compare-json", required=True)
    classify_unmaterialized.add_argument(
        "--historical-workflow-json",
        required=True,
    )
    classify_unmaterialized.add_argument("--repository", required=True)
    classify_unmaterialized.add_argument("--current-master", required=True)
    classify_unmaterialized.add_argument("--expected-run-id", required=True)
    classify_unmaterialized.add_argument(
        "--expected-workflow-id",
        required=True,
    )
    classify_unmaterialized.add_argument("--expected-path", required=True)
    classify_unmaterialized.add_argument(
        "--expected-head-sha",
        required=True,
    )
    classify_unmaterialized.add_argument(
        "--require-disabled-workflow",
        action="store_true",
    )
    classify_unmaterialized.add_argument("--allow-retired-workflow", action="store_true")
    classify_unmaterialized.add_argument(
        "--minimum-age-seconds",
        required=True,
        type=int,
    )
    classify_unmaterialized.add_argument("--now-epoch", type=int)
    classify_unmaterialized.add_argument("--semantic-evidence", action="store_true")
    classify_unmaterialized.set_defaults(
        function=command_classify_unmaterialized_run
    )

    retire_unmaterialized_claim = subparsers.add_parser(
        "retire-unmaterialized-claim"
    )
    retire_unmaterialized_claim.add_argument("--run-id", required=True)
    retire_unmaterialized_claim.add_argument("--run-json", required=True)
    retire_unmaterialized_claim.add_argument("--workflow-json", required=True)
    retire_unmaterialized_claim.add_argument("--jobs-json", required=True)
    retire_unmaterialized_claim.add_argument("--pending-json", required=True)
    retire_unmaterialized_claim.add_argument("--approvals-json", required=True)
    retire_unmaterialized_claim.add_argument("--artifacts-json", required=True)
    retire_unmaterialized_claim.add_argument("--compare-json", required=True)
    retire_unmaterialized_claim.add_argument(
        "--historical-workflow-json",
        required=True,
    )
    retire_unmaterialized_claim.add_argument("--policy-json", required=True)
    retire_unmaterialized_claim.add_argument("--repository", required=True)
    retire_unmaterialized_claim.add_argument("--current-master", required=True)
    retire_unmaterialized_claim.add_argument(
        "--expected-version",
        required=True,
        type=int,
    )
    retire_unmaterialized_claim.add_argument(
        "--minimum-age-seconds",
        required=True,
        type=int,
    )
    retire_unmaterialized_claim.add_argument("--now-epoch", type=int)
    common_authority_arguments(retire_unmaterialized_claim)
    retire_unmaterialized_claim.set_defaults(
        function=command_retire_unmaterialized_claim
    )

    retire_inert_claim = subparsers.add_parser("retire-inert-claim")
    retire_inert_claim.add_argument("--run-id", required=True)
    retire_inert_claim.add_argument("--run-json", required=True)
    retire_inert_claim.add_argument("--jobs-json", required=True)
    retire_inert_claim.add_argument("--pending-json", required=True)
    retire_inert_claim.add_argument("--policy-json", required=True)
    retire_inert_claim.add_argument("--repository", required=True)
    retire_inert_claim.add_argument("--current-master", required=True)
    retire_inert_claim.add_argument("--workflow-id", required=True)
    retire_inert_claim.add_argument("--workflow-blob-sha", required=True)
    common_authority_arguments(retire_inert_claim)
    retire_inert_claim.set_defaults(function=command_retire_inert_claim)

    operation = subparsers.add_parser("operation")
    operation.add_argument("--run-id", required=True)
    common_authority_arguments(operation)
    operation.set_defaults(function=command_operation)

    resume_context = subparsers.add_parser("read-resume-context")
    resume_context.add_argument("--run-id", required=True)
    resume_context.add_argument("--request", required=True)
    common_authority_arguments(resume_context)
    resume_context.set_defaults(function=command_read_resume_context)

    verify = subparsers.add_parser("verify")
    verify.add_argument("--run-id", required=True)
    verify.add_argument("--policy-json", required=True)
    verify.add_argument("--repository", required=True)
    verify.add_argument("--current-master", required=True)
    verify.add_argument("--workflow-id", required=True)
    verify.add_argument("--workflow-blob-sha", required=True)
    common_authority_arguments(verify)
    verify.set_defaults(function=command_verify)

    acquire_lock = subparsers.add_parser("acquire-lock")
    acquire_lock.add_argument("--run-id", required=True)
    acquire_lock.add_argument("--owner-pid", required=True, type=int)
    common_authority_arguments(acquire_lock)
    acquire_lock.set_defaults(function=command_acquire_lock)

    release_lock = subparsers.add_parser("release-lock")
    release_lock.add_argument("--run-id", required=True)
    release_lock.add_argument("--token", required=True)
    common_authority_arguments(release_lock)
    release_lock.set_defaults(function=command_release_lock)

    clear_stale_lock = subparsers.add_parser("clear-stale-lock")
    clear_stale_lock.add_argument("--run-id", required=True)
    common_authority_arguments(clear_stale_lock)
    clear_stale_lock.set_defaults(function=command_clear_stale_lock)

    claim_approval = subparsers.add_parser("claim-approval")
    claim_approval.add_argument("--run-id", required=True)
    claim_approval.add_argument("--token", required=True)
    claim_approval.add_argument("--expected-version", required=True, type=int)
    claim_approval.add_argument("--approval-run-id", required=True)
    claim_approval.add_argument("--approval-operation", required=True)
    claim_approval.add_argument("--environment-id", required=True)
    claim_approval.add_argument("--gate-key", required=True)
    claim_approval.add_argument("--reviewer", required=True)
    claim_approval.add_argument("--approval-comment", required=True)
    claim_approval.add_argument(
        "--approval-count-before",
        required=True,
        type=int,
    )
    common_authority_arguments(claim_approval)
    claim_approval.set_defaults(function=command_claim_approval)

    release_approval = subparsers.add_parser("release-approval")
    release_approval.add_argument("--run-id", required=True)
    release_approval.add_argument("--token", required=True)
    release_approval.add_argument("--approval-run-id", required=True)
    release_approval.add_argument("--approval-operation", required=True)
    release_approval.add_argument("--environment-id", required=True)
    release_approval.add_argument("--gate-key", required=True)
    common_authority_arguments(release_approval)
    release_approval.set_defaults(function=command_release_approval)

    complete_approval = subparsers.add_parser("complete-approval")
    complete_approval.add_argument("--run-id", required=True)
    complete_approval.add_argument("--token", required=True)
    complete_approval.add_argument("--expected-version", required=True, type=int)
    complete_approval.add_argument("--approval-run-id", required=True)
    complete_approval.add_argument("--approval-operation", required=True)
    complete_approval.add_argument("--environment-id", required=True)
    complete_approval.add_argument("--gate-key", required=True)
    common_authority_arguments(complete_approval)
    complete_approval.set_defaults(function=command_complete_approval)

    reconcile_approval = subparsers.add_parser("reconcile-approval")
    reconcile_approval.add_argument("--run-id", required=True)
    reconcile_approval.add_argument("--token", required=True)
    reconcile_approval.add_argument(
        "--expected-version",
        required=True,
        type=int,
    )
    reconcile_approval.add_argument("--approval-run-id", required=True)
    reconcile_approval.add_argument("--approval-operation", required=True)
    reconcile_approval.add_argument(
        "--pending-environment-id",
        required=True,
        type=int,
    )
    reconcile_approval.add_argument("--pending-gate-key", required=True)
    reconcile_approval.add_argument(
        "--observed-approval-count",
        required=True,
        type=int,
    )
    reconcile_approval.add_argument("--run-status", required=True)
    common_authority_arguments(reconcile_approval)
    reconcile_approval.set_defaults(function=command_reconcile_approval)

    return parser


def main():
    arguments = build_parser().parse_args()
    arguments.function(arguments)


if __name__ == "__main__":
    main()
