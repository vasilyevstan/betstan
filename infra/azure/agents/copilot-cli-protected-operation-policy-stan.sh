#!/usr/bin/env bash
set -euo pipefail

# Shared policy for Copilot CLI dispatch and protected-environment approval.
# Keep operation definitions here so dispatch and approval cannot drift.

python3 - "$@" <<'PY'
import json
import sys


def dispatch(
    operation,
    workflow,
    environment,
    title,
    inputs,
    *,
    fixed=None,
    booleans=None,
    allow_empty=None,
    positive=None,
    zero_or_positive=None,
    optional_positive=None,
    full_shas=None,
    object_id_or_literals=None,
    patterns=None,
    templates=None,
    forbidden=None,
    subject_input=None,
    subject_relation="none",
    target_input=None,
    target_relation="none",
    upstream_run_bindings=None,
    derived_operations=None,
):
    return {
        "operation": operation,
        "workflow": workflow,
        "event": "workflow_dispatch",
        "environment": environment,
        "authority": "dispatch-record",
        "titleTemplate": title,
        "inputNames": inputs,
        "fixedInputs": fixed or {},
        "booleanInputs": booleans or [],
        "allowEmptyInputs": allow_empty or [],
        "positiveIntegerInputs": positive or [],
        "zeroOrPositiveIntegerInputs": zero_or_positive or [],
        "optionalPositiveIntegerInputs": optional_positive or [],
        "fullShaInputs": full_shas or [],
        "objectIdOrLiterals": object_id_or_literals or {},
        "inputPatterns": patterns or {},
        "inputTemplates": templates or {},
        "forbiddenInputValues": forbidden or {},
        "subjectInput": subject_input,
        "subjectRelation": subject_relation,
        "targetInput": target_input,
        "targetRelation": target_relation,
        "upstreamWorkflow": None,
        "upstreamEvent": None,
        "upstreamConclusion": None,
        "upstreamOperations": [],
        "requiresConsumedUpstream": False,
        "upstreamRunBindings": upstream_run_bindings or [],
        "derivedOperations": derived_operations or [],
    }


def automatic(
    operation,
    workflow,
    event,
    environment,
    authority,
    title=None,
    *,
    upstream_workflow=None,
    upstream_event=None,
    upstream_conclusion=None,
    upstream_operations=None,
    requires_consumed_upstream=False,
):
    return {
        "operation": operation,
        "workflow": workflow,
        "event": event,
        "environment": environment,
        "authority": authority,
        "titleTemplate": title,
        "inputNames": [],
        "fixedInputs": {},
        "booleanInputs": [],
        "allowEmptyInputs": [],
        "positiveIntegerInputs": [],
        "zeroOrPositiveIntegerInputs": [],
        "optionalPositiveIntegerInputs": [],
        "fullShaInputs": [],
        "objectIdOrLiterals": {},
        "inputPatterns": {},
        "inputTemplates": {},
        "forbiddenInputValues": {},
        "subjectInput": None,
        "subjectRelation": "none",
        "targetInput": None,
        "targetRelation": "none",
        "upstreamWorkflow": upstream_workflow,
        "upstreamEvent": upstream_event,
        "upstreamConclusion": upstream_conclusion,
        "upstreamOperations": upstream_operations or [],
        "requiresConsumedUpstream": requires_consumed_upstream,
        "upstreamRunBindings": [],
        "derivedOperations": [],
    }


PRODUCTION_ROLLBACK_INPUTS = [
    "target_sha",
    "baseline_source_run_id",
    "baseline_source_run_attempt",
    "baseline_artifact_name",
    "confirmation",
]

OCI_DEPLOY_INPUTS = [
    "approved_sha",
    "build_run_id",
    "infrastructure_run_id",
    "data_run_id",
    "checkpoint_source_sha",
    "disk_checkpoint_run_id",
    "baseline_recovery_run_id",
    "baseline_recovery_source_sha",
    "confirmation",
]

OCI_ROLLBACK_INPUTS = [
    "target_sha",
    "baseline_source_run_id",
    "baseline_source_run_attempt",
    "baseline_artifact_name",
    "infrastructure_run_id",
    "partial_rollback_run_id",
    "pre_recovery_build_run_id",
    "fenced_deploy_run_id",
    "fenced_data_run_id",
    "deployed_source_sha",
    "allow_legacy_admin_auth",
    "legacy_admin_auth_reason",
    "confirmation",
]

OCI_INFRASTRUCTURE_INPUTS = [
    "approved_sha",
    "confirmation",
    "phase",
    "candidate_build_run_id",
    "obsolete_sha",
    "obsolete_build_run_id",
    "obsolete_generations",
    "deployed_sha",
    "deployed_run_id",
    "fallback_sha",
    "fallback_build_run_id",
    "validation_run_id",
    "ghcr_build_run_id",
    "ghcr_package_validation_run_id",
    "capacity_acquisition_run_id",
    "runtime_mode",
]

OCI_K3S_DISK_INPUTS = OCI_INFRASTRUCTURE_INPUTS + [
    "infrastructure_run_id",
    "diagnosis_run_id",
    "reclaim_category",
    "reclaim_image_ids",
]

CAPACITY_BINDING = {
    "input": "capacity_acquisition_run_id",
    "afterInput": "ghcr_package_validation_run_id",
    "workflow": "oci-capacity-acquire.yml",
    "titleTemplates": {
        "workflow_dispatch": "oci-capacity-acquire {subject_sha}",
        "schedule": "oci-capacity-acquire scheduled-master",
    },
    "artifactTemplate": "oci-capacity-provenance-{run_id}-1",
    "artifactContent": {
        "fileName": "provenance.env",
        "format": "env",
        "equals": {
            "source_sha": "{subject_sha}",
            "acquisition_run_id": "{run_id}",
            "runtime_mode": "k3s",
            "shape": "VM.Standard.A1.Flex",
            "ocpus": "2",
            "memory_gb": "12",
            "boot_volume_gb": "50",
            "boot_volume_vpus_per_gb": "10",
        },
    },
}

GHCR_BUILD_BINDING = {
    "input": "ghcr_build_run_id",
    "workflow": "oci-production-build.yml",
    # The build title embeds an unpredictable upstream run ID, so identity is
    # bound by an artifact naming both the subject SHA and the exact run.
    "titleTemplates": {"workflow_run": None},
    "artifactTemplate": "oci-image-provenance-{subject_sha}-{run_id}-1",
    "artifactContent": {
        "fileName": "build-chain.txt",
        "format": "env",
        "equals": {
            "source_sha": "{subject_sha}",
            "build_run_id": "{run_id}",
            "build_run_attempt": "1",
            "registry_provider": "ghcr",
            "registry_host": "ghcr.io",
            "registry_repository": "ghcr.io/vasilyevstan/betstan-images",
            "registry_public": "true",
            "anonymous_pull": "pass",
        },
    },
}

GHCR_PACKAGE_BINDING = {
    "input": "ghcr_package_validation_run_id",
    "afterInput": "ghcr_build_run_id",
    "workflow": "ghcr-package-management.yml",
    "titleTemplates": {
        "workflow_dispatch": "ghcr-package validate {subject_sha}",
    },
    "artifactTemplate": "ghcr-package-management-validate-{run_id}-1",
    "artifactContent": {
        "fileName": "validation-summary.json",
        "format": "json",
        "equals": {
            "terminal_status": "VALIDATED",
            "registry_provider": "ghcr",
            "registry_host": "ghcr.io",
            "repository": "ghcr.io/vasilyevstan/betstan-images",
            "package_visibility": "public",
            "repository_linked": True,
            "candidate_build_run_id": "{input:ghcr_build_run_id}",
        },
    },
}

K3S_INFRASTRUCTURE_BINDING = {
    "input": "infrastructure_run_id",
    "afterInput": "ghcr_build_run_id",
    "workflow": "oci-infrastructure.yml",
    "titleTemplates": {
        "workflow_dispatch": "oci-infrastructure finalize k3s {subject_sha}",
    },
    "artifactTemplate": "oci-infrastructure-provenance-{run_id}-1",
    "artifactContent": {
        "fileName": "provenance.env",
        "format": "env",
        "equals": {
            "source_sha": "{subject_sha}",
            "infrastructure_run_id": "{run_id}",
            "infrastructure_run_attempt": "1",
            "infrastructure_finalized": "true",
            "runtime_mode": "k3s",
            "ghcr_build_run_id": "{input:ghcr_build_run_id}",
        },
    },
}

K3S_INFRASTRUCTURE_PROTECTED_BINDING = {
    **K3S_INFRASTRUCTURE_BINDING,
    "afterInput": "ghcr_package_validation_run_id",
    "artifactContent": {
        **K3S_INFRASTRUCTURE_BINDING["artifactContent"],
        "equals": {
            **K3S_INFRASTRUCTURE_BINDING["artifactContent"]["equals"],
            "ghcr_package_validation_run_id":
                "{input:ghcr_package_validation_run_id}",
        },
    },
}

K3S_DISK_DIAGNOSIS_BINDING = {
    "input": "diagnosis_run_id",
    "afterInput": "infrastructure_run_id",
    "workflow": "oci-infrastructure.yml",
    "titleTemplates": {
        "workflow_dispatch": "oci-infrastructure diagnose-disk k3s {subject_sha}",
    },
    "artifactTemplate": "oci-k3s-disk-diagnosis-{run_id}-1",
    "artifactContent": {
        "fileName": "diagnosis.json",
        "format": "json",
        "equals": {
            "schemaVersion": "k3s-node-disk-diagnosis.v2",
            "phase": "diagnose-disk",
            "sourceSha": "{subject_sha}",
            "infrastructureRunId": "{input:infrastructure_run_id}",
            "ghcrBuildRunId": "{input:ghcr_build_run_id}",
            "workflowRunId": "{run_id}",
            "workflowRunAttempt": "1",
            "thresholdPercent": 70,
            "terminalStatus": "DIAGNOSED",
        },
    },
}

OCI_BUILD_RUN_BINDING = {
    **GHCR_BUILD_BINDING,
    "input": "build_run_id",
    "expectedHeadShaInput": "checkpoint_source_sha",
    "artifactContent": {
        **GHCR_BUILD_BINDING["artifactContent"],
        "equals": {
            **GHCR_BUILD_BINDING["artifactContent"]["equals"],
            "build_run_id": "{run_id}",
        },
    },
}

OCI_CURRENT_INFRASTRUCTURE_BINDING = {
    "input": "infrastructure_run_id",
    "afterInput": "build_run_id",
    "expectedHeadShaInput": "checkpoint_source_sha",
    "workflow": "oci-infrastructure.yml",
    "titleTemplates": {"workflow_dispatch": None},
    "artifactTemplate": "oci-infrastructure-provenance-{run_id}-1",
    "artifactContent": {
        "fileName": "provenance.env",
        "format": "env",
        "equals": {
            "source_sha": "{subject_sha}",
            "infrastructure_run_id": "{run_id}",
            "infrastructure_run_attempt": "1",
            "infrastructure_finalized": "true",
            "ghcr_build_run_id": "{input:build_run_id}",
        },
    },
}

OCI_DISK_CHECKPOINT_BINDING = {
    "input": "disk_checkpoint_run_id",
    "expectedHeadShaInput": "checkpoint_source_sha",
    "workflow": "oci-infrastructure.yml",
    "titleTemplates": {"workflow_dispatch": None},
    "artifactTemplate":
        "oci-release-disk-checkpoint-{subject_sha}-{run_id}-1",
    "artifactValidatorProfile": "oci-release-disk-checkpoint-v1",
}


def live_data_binding(input_name, phase, *, expected_head_input=None):
    result = {
        "input": input_name,
        "workflow": "oci-live-data-rollout.yml",
        "titleTemplates": {
            "workflow_dispatch":
                f"oci-live-data {phase} {{subject_sha}}",
        },
        "artifactTemplate": "oci-live-data-rollout-{run_id}-1",
        "artifactContent": {
            "fileName": "provenance.env",
            "format": "env",
            "equals": {
                "schema_version": "live-betting-v6",
                "phase": phase,
                "source_sha": "{subject_sha}",
                "workflow_run_id": "{run_id}",
                "workflow_run_attempt": "1",
                "checkpoint_source_sha": "{input:checkpoint_source_sha}",
                "disk_checkpoint_run_id": "{input:disk_checkpoint_run_id}",
            },
        },
    }
    if expected_head_input is not None:
        result["expectedHeadShaInput"] = expected_head_input
    return result


def failed_deploy_binding(profile):
    return {
        "input": "failed_deploy_run_id",
        "expectedHeadShaInput": "resume_source_sha",
        "expectedConclusion": "failure",
        "runProfile": profile,
        "workflow": "oci-production-deploy.yml",
        "titleTemplates": {
            "workflow_dispatch": "oci-deploy {subject_sha}",
        },
        "artifactTemplate": "oci-production-baseline-{run_id}-1",
    }


FAILED_ACTIVATION_BINDING = {
    "input": "failed_activation_run_id",
    "expectedHeadShaInput": "resume_source_sha",
    "expectedConclusion": "failure",
    "runProfile": "oci-failed-activation-cleanup-v1",
    "workflow": "oci-live-betting-activate.yml",
    "titleTemplates": {
        "workflow_dispatch": "oci-live-activate {subject_sha}",
    },
    "artifactTemplate": "oci-live-activation-recovery-{run_id}-1",
    "artifactContent": {
        "fileName": "provenance.env",
        "format": "env",
        "equals": {
            "source_sha": "{subject_sha}",
            "activation_run_id": "{run_id}",
            "activation_run_attempt": "1",
            "workflow_result": "failure",
            "activation_state": "dark",
            "live_kickoffs_enabled": "false",
            "live_acceptance_user_id": "{input:failed_activation_user_id}",
        },
    },
}

GHCR_INPUTS = [
    "approved_sha",
    "phase",
    "confirmation",
    "candidate_build_run_id",
    "deployed_sha",
    "deployed_build_run_id",
    "deployed_deploy_run_id",
    "deployed_recovery_run_id",
    "last_known_good_sha",
    "last_known_good_build_run_id",
    "last_known_good_deploy_run_id",
    "last_known_good_recovery_run_id",
    "obsolete_generations",
    "validation_run_id",
    "failed_build_run_id",
    "trusted_upstream_run_id",
]

LIVE_DATA_INPUTS = [
    "approved_sha",
    "resume_source_sha",
    "build_run_id",
    "infrastructure_run_id",
    "checkpoint_source_sha",
    "disk_checkpoint_run_id",
    "phase",
    "prerequisite_run_id",
    "baseline_recovery_run_id",
    "baseline_recovery_source_sha",
    "failed_deploy_run_id",
    "failed_activation_run_id",
    "failed_activation_user_id",
    "confirmation",
]

OCI_MIGRATE_INPUTS = [
    "approved_sha",
    "build_run_id",
    "deploy_run_id",
    "infrastructure_run_id",
    "replace_oci_data",
    "recover_closed_oci",
    "recovery_deploy_source_sha",
    "confirmation",
]

GHCR_OPTIONAL = [
    "candidate_build_run_id",
    "deployed_sha",
    "deployed_build_run_id",
    "deployed_deploy_run_id",
    "deployed_recovery_run_id",
    "last_known_good_sha",
    "last_known_good_build_run_id",
    "last_known_good_deploy_run_id",
    "last_known_good_recovery_run_id",
    "obsolete_generations",
    "validation_run_id",
    "failed_build_run_id",
    "trusted_upstream_run_id",
]

GHCR_OPTIONAL_RUN_IDS = [
    "deployed_build_run_id",
    "deployed_deploy_run_id",
    "deployed_recovery_run_id",
    "last_known_good_build_run_id",
    "last_known_good_deploy_run_id",
    "last_known_good_recovery_run_id",
]

POLICIES = {
    "common-package-publish": dispatch(
        "common-package-publish",
        "common-package-publish.yml",
        "common-package-release",
        "common-package publish {subject_sha}",
        ["source_sha", "confirmation"],
        fixed={"confirmation": "PUBLISH COMMON PACKAGE EXACT SHA"},
        full_shas=["source_sha"],
        subject_input="source_sha",
        subject_relation="current",
    ),
    "production-build": automatic(
        "production-build",
        "production-build.yml",
        "push",
        "production-emergency",
        "promotion",
    ),
    "production-deploy": dispatch(
        "production-deploy",
        "production-deploy.yml",
        "production-emergency",
        "deploy {subject_sha}",
        ["approved_sha", "build_run_id"],
        positive=["build_run_id"],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
    ),
    "production-rollback": dispatch(
        "production-rollback",
        "production-rollback.yml",
        "production-emergency",
        "rollback {target_sha}",
        PRODUCTION_ROLLBACK_INPUTS,
        fixed={
            "baseline_source_run_attempt": "1",
            "confirmation": "ROLLBACK PRODUCTION EXACT DIGEST",
        },
        positive=["baseline_source_run_id"],
        full_shas=["target_sha"],
        templates={
            "baseline_artifact_name":
                "production-baseline-{input:baseline_source_run_id}-"
                "{input:baseline_source_run_attempt}",
        },
        target_input="target_sha",
        target_relation="ancestor",
    ),
    "oci-production-build": automatic(
        "oci-production-build",
        "oci-production-build.yml",
        "workflow_run",
        "oci-build",
        "promotion-upstream",
        "oci-build {control_sha} upstream-{upstream_run_id}",
        upstream_workflow="production-build.yml",
        upstream_event="push",
        upstream_conclusion="success",
    ),
    "oci-production-build-repair": automatic(
        "oci-production-build-repair",
        "oci-production-build.yml",
        "workflow_run",
        "oci-build",
        "record-upstream",
        "oci-build {control_sha} repair-{upstream_run_id}",
        upstream_workflow="ghcr-package-management.yml",
        upstream_event="workflow_dispatch",
        upstream_conclusion="success",
        upstream_operations=["ghcr-package-repair-build"],
        requires_consumed_upstream=True,
    ),
    "oci-production-deploy-automatic": automatic(
        "oci-production-deploy-automatic",
        "oci-production-deploy.yml",
        "workflow_run",
        "oci-production",
        "record-upstream",
        "oci-deploy {control_sha} data-{upstream_run_id}",
        upstream_workflow="oci-live-data-rollout.yml",
        upstream_event="workflow_dispatch",
        upstream_conclusion="success",
        upstream_operations=[
            "oci-live-data-apply-slip-index",
            "oci-live-data-resume-deploy",
            "oci-live-data-continue-held-handoff",
            "oci-live-data-resume-deploy-released",
            "oci-live-data-resume-activation",
            "oci-live-data-resume-activation-released",
        ],
        requires_consumed_upstream=True,
    ),
    "oci-production-deploy": dispatch(
        "oci-production-deploy",
        "oci-production-deploy.yml",
        "oci-production",
        "oci-deploy {subject_sha}",
        OCI_DEPLOY_INPUTS,
        fixed={
            "baseline_recovery_run_id": "0",
            "baseline_recovery_source_sha": "none",
            "confirmation": "DEPLOY OCI EXACT SHA",
        },
        positive=[
            "build_run_id",
            "infrastructure_run_id",
            "data_run_id",
            "disk_checkpoint_run_id",
        ],
        full_shas=["approved_sha", "checkpoint_source_sha"],
        subject_input="approved_sha",
        subject_relation="current",
        upstream_run_bindings=[
            OCI_BUILD_RUN_BINDING,
            OCI_CURRENT_INFRASTRUCTURE_BINDING,
            OCI_DISK_CHECKPOINT_BINDING,
            {
                **live_data_binding("data_run_id", "apply-slip-index"),
                "afterInput": "disk_checkpoint_run_id",
            },
        ],
    ),
    "oci-production-deploy-recovered": dispatch(
        "oci-production-deploy-recovered",
        "oci-production-deploy.yml",
        "oci-production",
        "oci-deploy {subject_sha}",
        OCI_DEPLOY_INPUTS,
        fixed={"confirmation": "DEPLOY OCI EXACT SHA"},
        positive=[
            "build_run_id",
            "infrastructure_run_id",
            "data_run_id",
            "disk_checkpoint_run_id",
            "baseline_recovery_run_id",
        ],
        full_shas=[
            "approved_sha",
            "checkpoint_source_sha",
            "baseline_recovery_source_sha",
        ],
        subject_input="approved_sha",
        subject_relation="current",
        target_input="baseline_recovery_source_sha",
        target_relation="ancestor-or-current",
        upstream_run_bindings=[
            OCI_BUILD_RUN_BINDING,
            OCI_CURRENT_INFRASTRUCTURE_BINDING,
            OCI_DISK_CHECKPOINT_BINDING,
            {
                **live_data_binding("data_run_id", "apply-slip-index"),
                "afterInput": "disk_checkpoint_run_id",
            },
        ],
    ),
    "oci-production-rollback": dispatch(
        "oci-production-rollback",
        "oci-production-rollback.yml",
        "oci-production",
        "oci-rollback {target_sha}",
        OCI_ROLLBACK_INPUTS,
        fixed={
            "baseline_source_run_attempt": "1",
            "partial_rollback_run_id": "0",
            "pre_recovery_build_run_id": "0",
            "allow_legacy_admin_auth": False,
            "legacy_admin_auth_reason": "not-requested",
            "fenced_deploy_run_id": "0",
            "fenced_data_run_id": "0",
            "deployed_source_sha": "none",
            "confirmation": "ROLLBACK OCI EXACT DIGEST",
        },
        booleans=["allow_legacy_admin_auth"],
        positive=["baseline_source_run_id", "infrastructure_run_id"],
        full_shas=["target_sha"],
        templates={
            "baseline_artifact_name":
                "oci-production-baseline-{input:baseline_source_run_id}-"
                "{input:baseline_source_run_attempt}",
        },
        target_input="target_sha",
        target_relation="ancestor",
    ),
    "oci-production-rollback-legacy-admin": dispatch(
        "oci-production-rollback-legacy-admin",
        "oci-production-rollback.yml",
        "oci-production",
        "oci-rollback {target_sha}",
        OCI_ROLLBACK_INPUTS,
        fixed={
            "baseline_source_run_attempt": "1",
            "partial_rollback_run_id": "0",
            "pre_recovery_build_run_id": "0",
            "allow_legacy_admin_auth": True,
            "fenced_deploy_run_id": "0",
            "fenced_data_run_id": "0",
            "deployed_source_sha": "none",
            "confirmation": "ROLLBACK OCI EXACT DIGEST",
        },
        booleans=["allow_legacy_admin_auth"],
        positive=["baseline_source_run_id", "infrastructure_run_id"],
        full_shas=["target_sha"],
        templates={
            "baseline_artifact_name":
                "oci-production-baseline-{input:baseline_source_run_id}-"
                "{input:baseline_source_run_attempt}",
        },
        forbidden={"legacy_admin_auth_reason": ["not-requested"]},
        target_input="target_sha",
        target_relation="ancestor",
    ),
    "oci-production-rollback-recovery": dispatch(
        "oci-production-rollback-recovery",
        "oci-production-rollback.yml",
        "oci-production",
        "oci-rollback {target_sha}",
        OCI_ROLLBACK_INPUTS,
        fixed={
            "baseline_source_run_attempt": "1",
            "allow_legacy_admin_auth": False,
            "legacy_admin_auth_reason": "not-requested",
            "fenced_deploy_run_id": "0",
            "fenced_data_run_id": "0",
            "deployed_source_sha": "none",
            "confirmation": "RECOVER OCI PARTIAL ROLLBACK",
        },
        booleans=["allow_legacy_admin_auth"],
        positive=[
            "baseline_source_run_id",
            "infrastructure_run_id",
            "partial_rollback_run_id",
            "pre_recovery_build_run_id",
        ],
        full_shas=["target_sha"],
        templates={
            "baseline_artifact_name":
                "oci-production-baseline-{input:baseline_source_run_id}-"
                "{input:baseline_source_run_attempt}",
        },
        target_input="target_sha",
        target_relation="ancestor",
    ),
    "oci-production-rollback-fenced": dispatch(
        "oci-production-rollback-fenced",
        "oci-production-rollback.yml",
        "oci-production",
        "oci-rollback {target_sha}",
        OCI_ROLLBACK_INPUTS,
        fixed={
            "baseline_source_run_attempt": "1",
            "partial_rollback_run_id": "0",
            "allow_legacy_admin_auth": False,
            "legacy_admin_auth_reason": "not-requested",
            "confirmation": "RECOVER OCI FENCED ROLLBACK",
        },
        booleans=["allow_legacy_admin_auth"],
        positive=[
            "baseline_source_run_id",
            "infrastructure_run_id",
            "pre_recovery_build_run_id",
            "fenced_deploy_run_id",
            "fenced_data_run_id",
        ],
        full_shas=["target_sha", "deployed_source_sha"],
        templates={
            "baseline_artifact_name":
                "oci-production-baseline-{input:baseline_source_run_id}-"
                "{input:baseline_source_run_attempt}",
        },
        target_input="target_sha",
        target_relation="ancestor",
    ),
    "oci-live-betting-activate": dispatch(
        "oci-live-betting-activate",
        "oci-live-betting-activate.yml",
        "oci-production",
        "oci-live-activate {subject_sha}",
        [
            "approved_sha",
            "build_run_id",
            "infrastructure_run_id",
            "deployment_run_id",
            "confirmation",
        ],
        fixed={"confirmation": "ACTIVATE OCI LIVE BETTING"},
        positive=["build_run_id", "infrastructure_run_id", "deployment_run_id"],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
    ),
    "oci-live-betting-disable": dispatch(
        "oci-live-betting-disable",
        "oci-live-betting-disable.yml",
        "oci-production",
        "oci-live-betting-disable {subject_sha}",
        [
            "approved_sha",
            "deployment_run_id",
            "infrastructure_run_id",
            "confirmation",
        ],
        fixed={"confirmation": "DISABLE OCI LIVE BETTING"},
        positive=["deployment_run_id", "infrastructure_run_id"],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="ancestor-or-current",
    ),
    "oci-restore-held-runtime": dispatch(
        "oci-restore-held-runtime",
        "oci-restore-held-runtime.yml",
        "oci-migration",
        "oci-restore-held-runtime {subject_sha}",
        ["approved_sha", "failed_run_id", "confirmation"],
        fixed={"confirmation": "RESTORE FAILED HOLD BASELINE"},
        positive=["failed_run_id"],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
    ),
    "oci-release": dispatch(
        "oci-release",
        "oci-release.yml",
        "oci-production",
        "oci-release {subject_sha}",
        ["approved_sha"],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
    ),
    "oci-capacity-acquire": dispatch(
        "oci-capacity-acquire",
        "oci-capacity-acquire.yml",
        "oci-capacity-acquire",
        "oci-capacity-acquire {subject_sha}",
        ["approved_sha"],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
    ),
    "oci-infrastructure-prepare-k3s": dispatch(
        "oci-infrastructure-prepare-k3s",
        "oci-infrastructure.yml",
        "oci-infrastructure",
        "oci-infrastructure prepare k3s {subject_sha}",
        OCI_INFRASTRUCTURE_INPUTS,
        fixed={
            "confirmation": "PROVISION OCI ZERO COST",
            "phase": "prepare",
            "candidate_build_run_id": "",
            "obsolete_sha": "",
            "obsolete_build_run_id": "",
            "obsolete_generations": "",
            "deployed_sha": "",
            "deployed_run_id": "",
            "fallback_sha": "",
            "fallback_build_run_id": "",
            "validation_run_id": "",
            "ghcr_build_run_id": "",
            "ghcr_package_validation_run_id": "",
            # Capacity acquisition is a k3s-only Free Tier concern and is never
            # a prepare prerequisite in either runtime mode.
            "capacity_acquisition_run_id": "",
            "runtime_mode": "k3s",
        },
        allow_empty=OCI_INFRASTRUCTURE_INPUTS[3:15],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
    ),
    "oci-infrastructure-prepare-oke": dispatch(
        "oci-infrastructure-prepare-oke",
        "oci-infrastructure.yml",
        "oci-infrastructure",
        "oci-infrastructure prepare oke {subject_sha}",
        OCI_INFRASTRUCTURE_INPUTS,
        fixed={
            "confirmation": "PROVISION OCI ZERO COST",
            "phase": "prepare",
            "candidate_build_run_id": "",
            "obsolete_sha": "",
            "obsolete_build_run_id": "",
            "obsolete_generations": "",
            "deployed_sha": "",
            "deployed_run_id": "",
            "fallback_sha": "",
            "fallback_build_run_id": "",
            "validation_run_id": "",
            "ghcr_build_run_id": "",
            "ghcr_package_validation_run_id": "",
            # Capacity acquisition is a k3s-only Free Tier concern and is never
            # a prepare prerequisite in either runtime mode.
            "capacity_acquisition_run_id": "",
            "runtime_mode": "oke",
        },
        allow_empty=OCI_INFRASTRUCTURE_INPUTS[3:15],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
    ),
    "oci-infrastructure-finalize-k3s": dispatch(
        "oci-infrastructure-finalize-k3s",
        "oci-infrastructure.yml",
        "oci-infrastructure",
        "oci-infrastructure finalize k3s {subject_sha}",
        OCI_INFRASTRUCTURE_INPUTS,
        fixed={
            "confirmation": "PROVISION OCI ZERO COST",
            "phase": "finalize",
            "candidate_build_run_id": "",
            "obsolete_sha": "",
            "obsolete_build_run_id": "",
            "obsolete_generations": "",
            "deployed_sha": "",
            "deployed_run_id": "",
            "fallback_sha": "",
            "fallback_build_run_id": "",
            "validation_run_id": "",
            "runtime_mode": "k3s",
        },
        allow_empty=OCI_INFRASTRUCTURE_INPUTS[3:12],
        positive=[
            "ghcr_build_run_id",
            "ghcr_package_validation_run_id",
            "capacity_acquisition_run_id",
        ],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
        upstream_run_bindings=[
            GHCR_BUILD_BINDING,
            GHCR_PACKAGE_BINDING,
            CAPACITY_BINDING,
        ],
    ),
    "oci-infrastructure-finalize-oke": dispatch(
        "oci-infrastructure-finalize-oke",
        "oci-infrastructure.yml",
        "oci-infrastructure",
        "oci-infrastructure finalize oke {subject_sha}",
        OCI_INFRASTRUCTURE_INPUTS,
        fixed={
            "confirmation": "PROVISION OCI ZERO COST",
            "phase": "finalize",
            "candidate_build_run_id": "",
            "obsolete_sha": "",
            "obsolete_build_run_id": "",
            "obsolete_generations": "",
            "deployed_sha": "",
            "deployed_run_id": "",
            "fallback_sha": "",
            "fallback_build_run_id": "",
            "validation_run_id": "",
            # OKE has no Free Tier capacity acquisition; a supplied capacity run
            # is rejected because this fixed value forces the empty string.
            "capacity_acquisition_run_id": "",
            "runtime_mode": "oke",
        },
        allow_empty=OCI_INFRASTRUCTURE_INPUTS[3:12] + ["capacity_acquisition_run_id"],
        positive=["ghcr_build_run_id", "ghcr_package_validation_run_id"],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
        upstream_run_bindings=[GHCR_BUILD_BINDING, GHCR_PACKAGE_BINDING],
    ),
    "oci-k3s-disk-diagnose": dispatch(
        "oci-k3s-disk-diagnose",
        "oci-infrastructure.yml",
        "oci-infrastructure",
        "oci-infrastructure diagnose-disk k3s {subject_sha}",
        OCI_K3S_DISK_INPUTS,
        fixed={
            "confirmation": "DIAGNOSE K3S ROOT DISK",
            "phase": "diagnose-disk",
            "candidate_build_run_id": "",
            "obsolete_sha": "",
            "obsolete_build_run_id": "",
            "obsolete_generations": "",
            "deployed_sha": "",
            "deployed_run_id": "",
            "fallback_sha": "",
            "fallback_build_run_id": "",
            "validation_run_id": "",
            "ghcr_package_validation_run_id": "",
            "capacity_acquisition_run_id": "",
            "runtime_mode": "k3s",
            "diagnosis_run_id": "",
            "reclaim_category": "none",
            "reclaim_image_ids": "[]",
        },
        allow_empty=OCI_INFRASTRUCTURE_INPUTS[3:12] + [
            "ghcr_package_validation_run_id",
            "capacity_acquisition_run_id",
            "diagnosis_run_id",
        ],
        positive=["ghcr_build_run_id", "infrastructure_run_id"],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="ancestor-or-current",
        upstream_run_bindings=[
            GHCR_BUILD_BINDING,
            K3S_INFRASTRUCTURE_BINDING,
        ],
    ),
    "oci-k3s-disk-reclaim-apt": dispatch(
        "oci-k3s-disk-reclaim-apt",
        "oci-infrastructure.yml",
        "oci-infrastructure",
        "oci-infrastructure reclaim-disk k3s {subject_sha}",
        OCI_K3S_DISK_INPUTS,
        fixed={
            "confirmation": "RECLAIM EVIDENCED K3S ROOT DISK",
            "phase": "reclaim-disk",
            "candidate_build_run_id": "",
            "obsolete_sha": "",
            "obsolete_build_run_id": "",
            "obsolete_generations": "",
            "deployed_sha": "",
            "deployed_run_id": "",
            "fallback_sha": "",
            "fallback_build_run_id": "",
            "validation_run_id": "",
            "ghcr_package_validation_run_id": "",
            "capacity_acquisition_run_id": "",
            "runtime_mode": "k3s",
            "reclaim_category": "apt-package-cache",
            "reclaim_image_ids": "[]",
        },
        allow_empty=OCI_INFRASTRUCTURE_INPUTS[3:12] + [
            "ghcr_package_validation_run_id",
            "capacity_acquisition_run_id",
        ],
        positive=[
            "ghcr_build_run_id",
            "infrastructure_run_id",
            "diagnosis_run_id",
        ],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
        upstream_run_bindings=[
            GHCR_BUILD_BINDING,
            K3S_INFRASTRUCTURE_BINDING,
            K3S_DISK_DIAGNOSIS_BINDING,
        ],
    ),
    "oci-k3s-disk-reclaim-cri": dispatch(
        "oci-k3s-disk-reclaim-cri",
        "oci-infrastructure.yml",
        "oci-infrastructure",
        "oci-infrastructure reclaim-disk k3s {subject_sha}",
        OCI_K3S_DISK_INPUTS,
        fixed={
            "confirmation": "RECLAIM EVIDENCED K3S ROOT DISK",
            "phase": "reclaim-disk",
            "candidate_build_run_id": "",
            "obsolete_sha": "",
            "obsolete_build_run_id": "",
            "obsolete_generations": "",
            "deployed_sha": "",
            "deployed_run_id": "",
            "fallback_sha": "",
            "fallback_build_run_id": "",
            "validation_run_id": "",
            "capacity_acquisition_run_id": "",
            "runtime_mode": "k3s",
            "reclaim_category": "cri-owned-unused-images",
        },
        allow_empty=OCI_INFRASTRUCTURE_INPUTS[3:12] + [
            "capacity_acquisition_run_id",
        ],
        positive=[
            "ghcr_build_run_id",
            "ghcr_package_validation_run_id",
            "infrastructure_run_id",
            "diagnosis_run_id",
        ],
        full_shas=["approved_sha"],
        patterns={
            "reclaim_image_ids":
                r'^\["sha256:[0-9a-f]{64}"'
                r'(,"sha256:[0-9a-f]{64}")*\]$',
        },
        subject_input="approved_sha",
        subject_relation="current",
        upstream_run_bindings=[
            GHCR_BUILD_BINDING,
            GHCR_PACKAGE_BINDING,
            K3S_INFRASTRUCTURE_PROTECTED_BINDING,
            K3S_DISK_DIAGNOSIS_BINDING,
        ],
    ),
    "ghcr-package-bootstrap": dispatch(
        "ghcr-package-bootstrap",
        "ghcr-package-management.yml",
        "oci-infrastructure",
        "ghcr-package bootstrap {subject_sha}",
        GHCR_INPUTS,
        fixed={
            "phase": "bootstrap",
            "confirmation": "BOOTSTRAP GHCR PACKAGE SENTINEL",
            **{name: "" for name in GHCR_OPTIONAL},
        },
        allow_empty=GHCR_OPTIONAL,
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
    ),
    "ghcr-package-validate": dispatch(
        "ghcr-package-validate",
        "ghcr-package-management.yml",
        "oci-infrastructure",
        "ghcr-package validate {subject_sha}",
        GHCR_INPUTS,
        fixed={
            "phase": "validate",
            "confirmation": "VALIDATE PUBLIC GHCR PACKAGE",
            "validation_run_id": "",
            "failed_build_run_id": "",
            "trusted_upstream_run_id": "",
        },
        allow_empty=GHCR_OPTIONAL,
        positive=["candidate_build_run_id"],
        optional_positive=GHCR_OPTIONAL_RUN_IDS,
        full_shas=["approved_sha", "deployed_sha", "last_known_good_sha"],
        subject_input="approved_sha",
        subject_relation="current",
    ),
    "ghcr-package-prune": dispatch(
        "ghcr-package-prune",
        "ghcr-package-management.yml",
        "oci-infrastructure",
        "ghcr-package prune {subject_sha}",
        GHCR_INPUTS,
        fixed={
            "phase": "prune",
            "confirmation": "PRUNE OBSOLETE GHCR PACKAGE GENERATIONS",
            "failed_build_run_id": "",
            "trusted_upstream_run_id": "",
        },
        allow_empty=GHCR_OPTIONAL,
        positive=["candidate_build_run_id", "validation_run_id"],
        optional_positive=GHCR_OPTIONAL_RUN_IDS,
        full_shas=["approved_sha", "deployed_sha", "last_known_good_sha"],
        subject_input="approved_sha",
        subject_relation="current",
    ),
    "ghcr-package-repair-build": dispatch(
        "ghcr-package-repair-build",
        "ghcr-package-management.yml",
        "oci-infrastructure",
        "ghcr-package repair-build {subject_sha} "
        "upstream-{input:trusted_upstream_run_id} "
        "failed-{input:failed_build_run_id}",
        GHCR_INPUTS,
        fixed={
            "phase": "repair-build",
            "confirmation": "REPAIR PARTIAL GHCR BUILD",
            "candidate_build_run_id": "",
            "deployed_sha": "",
            "deployed_build_run_id": "",
            "deployed_deploy_run_id": "",
            "deployed_recovery_run_id": "",
            "last_known_good_sha": "",
            "last_known_good_build_run_id": "",
            "last_known_good_deploy_run_id": "",
            "last_known_good_recovery_run_id": "",
            "obsolete_generations": "",
            "validation_run_id": "",
        },
        allow_empty=GHCR_OPTIONAL,
        positive=["failed_build_run_id", "trusted_upstream_run_id"],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
        derived_operations=["oci-production-build-repair"],
    ),
    "oci-ghcr-cache-recovery": dispatch(
        "oci-ghcr-cache-recovery",
        "oci-ghcr-cache-recovery.yml",
        "oci-production",
        "oci-ghcr-cache-recovery {subject_sha}",
        [
            "baseline_source_sha",
            "trusted_build_run_id",
            "trusted_deploy_run_id",
            "infrastructure_run_id",
            "resume_recovery_run_id",
            "confirmation",
        ],
        fixed={"confirmation": "RECOVER K3S CACHED BASELINE TO GHCR"},
        positive=[
            "trusted_build_run_id",
            "trusted_deploy_run_id",
            "infrastructure_run_id",
        ],
        zero_or_positive=["resume_recovery_run_id"],
        full_shas=["baseline_source_sha"],
        subject_input="baseline_source_sha",
        subject_relation="ancestor-or-current",
    ),
    "oci-live-data-dry-run": dispatch(
        "oci-live-data-dry-run",
        "oci-live-data-rollout.yml",
        "oci-migration",
        "oci-live-data dry-run {subject_sha}",
        LIVE_DATA_INPUTS,
        fixed={
            "phase": "dry-run",
            "prerequisite_run_id": "0",
            "failed_deploy_run_id": "0",
            "failed_activation_run_id": "0",
            "failed_activation_user_id": "0",
            "confirmation": "DRY RUN LIVE DATA EXACT SHA",
        },
        positive=[
            "build_run_id", "infrastructure_run_id", "disk_checkpoint_run_id"
        ],
        zero_or_positive=["baseline_recovery_run_id"],
        full_shas=["approved_sha", "resume_source_sha", "checkpoint_source_sha"],
        patterns={
            "baseline_recovery_source_sha": r"^(?:none|[0-9a-f]{40})$",
        },
        templates={
            "resume_source_sha": "{subject_sha}",
            "checkpoint_source_sha": "{subject_sha}",
        },
        subject_input="approved_sha",
        subject_relation="current",
        upstream_run_bindings=[
            OCI_BUILD_RUN_BINDING,
            OCI_CURRENT_INFRASTRUCTURE_BINDING,
            OCI_DISK_CHECKPOINT_BINDING,
        ],
    ),
    "oci-live-data-incident-restore": dispatch(
        "oci-live-data-incident-restore",
        "oci-live-data-rollout.yml",
        "oci-migration",
        "oci-live-data incident-restore {subject_sha}",
        LIVE_DATA_INPUTS + [
            "held_handoff_run_id",
            "held_handoff_source_sha",
            "incident_continuation_run_id",
            "incident_continuation_authority_sha256",
            "incident_continuation_control_sha",
            "incident_continuation_journal_identity_sha256",
            "incident_continuation_generation",
            "incident_access_cleanup_lineage_json",
        ],
        fixed={
            "resume_source_sha": "70679a6179df2167cb39f185cb0c26dca2ce649d",
            "build_run_id": "37576331905",
            "infrastructure_run_id": "37582984293",
            "checkpoint_source_sha":
                "1bf86112ba2458161e6039091b1aa6289fdfce1d",
            "disk_checkpoint_run_id": "37582984293",
            "phase": "incident-restore",
            "prerequisite_run_id": "39945618182",
            "baseline_recovery_run_id": "0",
            "baseline_recovery_source_sha": "none",
            "failed_deploy_run_id": "0",
            "failed_activation_run_id": "0",
            "failed_activation_user_id": "0",
            "held_handoff_run_id": "39945618182",
            "held_handoff_source_sha":
                "70679a6179df2167cb39f185cb0c26dca2ce649d",
            "confirmation":
                "RESTORE AUTHENTICATED HELD BASELINE EXACT SHA",
            "incident_continuation_run_id": "0",
            "incident_continuation_authority_sha256": "none",
            "incident_continuation_control_sha": "none",
            "incident_continuation_journal_identity_sha256": "none",
            "incident_continuation_generation": "0",
            "incident_access_cleanup_lineage_json": "[]",
        },
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
    ),
    "oci-live-data-apply-backfills": dispatch(
        "oci-live-data-apply-backfills",
        "oci-live-data-rollout.yml",
        "oci-migration",
        "oci-live-data apply-backfills {subject_sha}",
        LIVE_DATA_INPUTS,
        fixed={
            "phase": "apply-backfills",
            "failed_deploy_run_id": "0",
            "failed_activation_run_id": "0",
            "failed_activation_user_id": "0",
            "confirmation": "APPLY LIVE BACKFILLS EXACT SHA",
        },
        positive=[
            "build_run_id",
            "infrastructure_run_id",
            "prerequisite_run_id",
            "disk_checkpoint_run_id",
        ],
        zero_or_positive=["baseline_recovery_run_id"],
        full_shas=["approved_sha", "resume_source_sha", "checkpoint_source_sha"],
        patterns={
            "baseline_recovery_source_sha": r"^(?:none|[0-9a-f]{40})$",
        },
        templates={
            "resume_source_sha": "{subject_sha}",
            "checkpoint_source_sha": "{subject_sha}",
        },
        subject_input="approved_sha",
        subject_relation="current",
        upstream_run_bindings=[
            OCI_BUILD_RUN_BINDING,
            OCI_CURRENT_INFRASTRUCTURE_BINDING,
            OCI_DISK_CHECKPOINT_BINDING,
            {
                **live_data_binding(
                    "prerequisite_run_id",
                    "dry-run",
                    expected_head_input="resume_source_sha",
                ),
                "afterInput": "disk_checkpoint_run_id",
            },
        ],
    ),
    "oci-live-data-reconcile-risk-accounting": dispatch(
        "oci-live-data-reconcile-risk-accounting",
        "oci-live-data-rollout.yml",
        "oci-migration",
        "oci-live-data reconcile-risk-accounting {subject_sha}",
        LIVE_DATA_INPUTS,
        fixed={
            "phase": "reconcile-risk-accounting",
            "failed_deploy_run_id": "0",
            "failed_activation_run_id": "0",
            "failed_activation_user_id": "0",
            "confirmation": "RECONCILE RISK ACCOUNTING EXACT SHA",
        },
        positive=[
            "build_run_id", "infrastructure_run_id",
            "prerequisite_run_id", "disk_checkpoint_run_id",
        ],
        zero_or_positive=["baseline_recovery_run_id"],
        full_shas=["approved_sha", "resume_source_sha", "checkpoint_source_sha"],
        patterns={
            "baseline_recovery_source_sha": r"^(?:none|[0-9a-f]{40})$",
        },
        templates={
            "resume_source_sha": "{subject_sha}",
            "checkpoint_source_sha": "{subject_sha}",
        },
        subject_input="approved_sha",
        subject_relation="current",
        upstream_run_bindings=[
            OCI_BUILD_RUN_BINDING,
            OCI_CURRENT_INFRASTRUCTURE_BINDING,
            OCI_DISK_CHECKPOINT_BINDING,
            {
                **live_data_binding(
                    "prerequisite_run_id", "dry-run",
                    expected_head_input="resume_source_sha",
                ),
                "afterInput": "disk_checkpoint_run_id",
            },
        ],
    ),
    "oci-live-data-apply-slip-index": dispatch(
        "oci-live-data-apply-slip-index",
        "oci-live-data-rollout.yml",
        "oci-migration",
        "oci-live-data apply-slip-index {subject_sha}",
        LIVE_DATA_INPUTS,
        fixed={
            "phase": "apply-slip-index",
            "failed_deploy_run_id": "0",
            "failed_activation_run_id": "0",
            "failed_activation_user_id": "0",
            "confirmation": "APPLY LIVE SLIP INDEX EXACT SHA",
        },
        positive=[
            "build_run_id",
            "infrastructure_run_id",
            "prerequisite_run_id",
            "disk_checkpoint_run_id",
        ],
        zero_or_positive=["baseline_recovery_run_id"],
        full_shas=["approved_sha", "resume_source_sha", "checkpoint_source_sha"],
        patterns={
            "baseline_recovery_source_sha": r"^(?:none|[0-9a-f]{40})$",
        },
        templates={
            "resume_source_sha": "{subject_sha}",
            "checkpoint_source_sha": "{subject_sha}",
        },
        subject_input="approved_sha",
        subject_relation="current",
        derived_operations=["oci-production-deploy-automatic"],
        upstream_run_bindings=[
            OCI_BUILD_RUN_BINDING,
            OCI_CURRENT_INFRASTRUCTURE_BINDING,
            OCI_DISK_CHECKPOINT_BINDING,
            {
                **live_data_binding(
                    "prerequisite_run_id",
                    "apply-backfills",
                    expected_head_input="resume_source_sha",
                ),
                "afterInput": "disk_checkpoint_run_id",
            },
        ],
    ),
    "oci-live-data-resume-deploy": dispatch(
        "oci-live-data-resume-deploy",
        "oci-live-data-rollout.yml",
        "oci-migration",
        "oci-live-data apply-slip-index {subject_sha}",
        LIVE_DATA_INPUTS,
        fixed={
            "phase": "apply-slip-index",
            "failed_activation_run_id": "0",
            "failed_activation_user_id": "0",
            "confirmation": "RESUME APPLIED LIVE DATA EXACT SHA",
        },
        positive=[
            "build_run_id",
            "infrastructure_run_id",
            "prerequisite_run_id",
            "failed_deploy_run_id",
            "disk_checkpoint_run_id",
        ],
        zero_or_positive=["baseline_recovery_run_id"],
        full_shas=["approved_sha", "resume_source_sha", "checkpoint_source_sha"],
        patterns={
            "baseline_recovery_source_sha": r"^(?:none|[0-9a-f]{40})$",
        },
        subject_input="approved_sha",
        subject_relation="current",
        derived_operations=["oci-production-deploy-automatic"],
        upstream_run_bindings=[
            OCI_BUILD_RUN_BINDING,
            OCI_CURRENT_INFRASTRUCTURE_BINDING,
            OCI_DISK_CHECKPOINT_BINDING,
            {
                **live_data_binding(
                    "prerequisite_run_id",
                    "apply-slip-index",
                    expected_head_input="resume_source_sha",
                ),
                "afterInput": "disk_checkpoint_run_id",
            },
            {
                **failed_deploy_binding(
                    "oci-failed-deploy-retained-hold-v1"
                ),
                "afterInput": "prerequisite_run_id",
            },
        ],
    ),
    "oci-live-data-continue-held-handoff": dispatch(
        "oci-live-data-continue-held-handoff",
        "oci-live-data-rollout.yml",
        "oci-migration",
        "oci-live-data apply-slip-index {subject_sha}",
        LIVE_DATA_INPUTS + ["held_handoff_run_id", "held_handoff_source_sha"],
        fixed={
            "phase": "apply-slip-index",
            "failed_activation_run_id": "0",
            "failed_activation_user_id": "0",
            "confirmation": "CONTINUE SUCCESSFUL HELD LIVE DATA EXACT SHA",
        },
        positive=[
            "build_run_id", "infrastructure_run_id", "prerequisite_run_id",
            "failed_deploy_run_id", "disk_checkpoint_run_id", "held_handoff_run_id",
        ],
        zero_or_positive=["baseline_recovery_run_id"],
        full_shas=[
            "approved_sha", "resume_source_sha", "checkpoint_source_sha", "held_handoff_source_sha",
        ],
        patterns={"baseline_recovery_source_sha": r"^(?:none|[0-9a-f]{40})$"},
        subject_input="approved_sha",
        subject_relation="current",
        derived_operations=["oci-production-deploy-automatic"],
        upstream_run_bindings=[
            OCI_BUILD_RUN_BINDING, OCI_CURRENT_INFRASTRUCTURE_BINDING, OCI_DISK_CHECKPOINT_BINDING,
            {
                **live_data_binding("prerequisite_run_id", "apply-slip-index",
                                    expected_head_input="resume_source_sha"),
                "afterInput": "disk_checkpoint_run_id",
            },
            {
                **failed_deploy_binding("oci-failed-deploy-retained-hold-v1"),
                "afterInput": "prerequisite_run_id",
            },
            {
                **live_data_binding("held_handoff_run_id", "apply-slip-index",
                                    expected_head_input="held_handoff_source_sha"),
                "expectedConclusion": "success",
                "runProfile": "oci-successful-held-handoff-v1",
                "afterInput": "failed_deploy_run_id",
            },
        ],
    ),
    "oci-live-data-resume-deploy-released": dispatch(
        "oci-live-data-resume-deploy-released",
        "oci-live-data-rollout.yml",
        "oci-migration",
        "oci-live-data apply-slip-index {subject_sha}",
        LIVE_DATA_INPUTS,
        fixed={
            "phase": "apply-slip-index",
            "failed_activation_run_id": "0",
            "failed_activation_user_id": "0",
            "confirmation":
                "RESUME APPLIED LIVE DATA FROM RELEASED RUNTIME EXACT SHA",
        },
        positive=[
            "build_run_id",
            "infrastructure_run_id",
            "prerequisite_run_id",
            "failed_deploy_run_id",
            "disk_checkpoint_run_id",
        ],
        zero_or_positive=["baseline_recovery_run_id"],
        full_shas=["approved_sha", "resume_source_sha", "checkpoint_source_sha"],
        patterns={
            "baseline_recovery_source_sha": r"^(?:none|[0-9a-f]{40})$",
        },
        subject_input="approved_sha",
        subject_relation="current",
        derived_operations=["oci-production-deploy-automatic"],
        upstream_run_bindings=[
            OCI_BUILD_RUN_BINDING,
            OCI_CURRENT_INFRASTRUCTURE_BINDING,
            OCI_DISK_CHECKPOINT_BINDING,
            {
                **live_data_binding(
                    "prerequisite_run_id",
                    "apply-slip-index",
                    expected_head_input="resume_source_sha",
                ),
                "afterInput": "disk_checkpoint_run_id",
            },
            {
                **failed_deploy_binding(
                    "oci-failed-deploy-released-runtime-v1"
                ),
                "afterInput": "prerequisite_run_id",
            },
        ],
    ),
    "oci-live-data-resume-activation": dispatch(
        "oci-live-data-resume-activation",
        "oci-live-data-rollout.yml",
        "oci-migration",
        "oci-live-data apply-slip-index {subject_sha}",
        LIVE_DATA_INPUTS,
        fixed={
            "phase": "apply-slip-index",
            "confirmation":
                "RESUME APPLIED LIVE DATA AND CLEAN FAILED ACTIVATION EXACT SHA",
        },
        positive=[
            "build_run_id",
            "infrastructure_run_id",
            "prerequisite_run_id",
            "failed_activation_run_id",
            "disk_checkpoint_run_id",
        ],
        zero_or_positive=["baseline_recovery_run_id", "failed_deploy_run_id"],
        full_shas=["approved_sha", "resume_source_sha", "checkpoint_source_sha"],
        patterns={
            "baseline_recovery_source_sha": r"^(?:none|[0-9a-f]{40})$",
        },
        object_id_or_literals={"failed_activation_user_id": []},
        subject_input="approved_sha",
        subject_relation="current",
        derived_operations=["oci-production-deploy-automatic"],
        upstream_run_bindings=[
            OCI_BUILD_RUN_BINDING,
            OCI_CURRENT_INFRASTRUCTURE_BINDING,
            OCI_DISK_CHECKPOINT_BINDING,
            {
                **live_data_binding(
                    "prerequisite_run_id",
                    "apply-slip-index",
                    expected_head_input="resume_source_sha",
                ),
                "afterInput": "disk_checkpoint_run_id",
            },
            {
                **FAILED_ACTIVATION_BINDING,
                "afterInput": "prerequisite_run_id",
            },
        ],
    ),
    "oci-live-data-resume-activation-released": dispatch(
        "oci-live-data-resume-activation-released",
        "oci-live-data-rollout.yml",
        "oci-migration",
        "oci-live-data apply-slip-index {subject_sha}",
        LIVE_DATA_INPUTS,
        fixed={
            "phase": "apply-slip-index",
            "confirmation":
                "RESUME APPLIED LIVE DATA FROM RELEASED RUNTIME AND CLEAN "
                "FAILED ACTIVATION EXACT SHA",
        },
        positive=[
            "build_run_id",
            "infrastructure_run_id",
            "prerequisite_run_id",
            "failed_activation_run_id",
            "disk_checkpoint_run_id",
        ],
        zero_or_positive=["baseline_recovery_run_id", "failed_deploy_run_id"],
        full_shas=["approved_sha", "resume_source_sha", "checkpoint_source_sha"],
        patterns={
            "baseline_recovery_source_sha": r"^(?:none|[0-9a-f]{40})$",
        },
        object_id_or_literals={"failed_activation_user_id": ["0"]},
        subject_input="approved_sha",
        subject_relation="current",
        derived_operations=["oci-production-deploy-automatic"],
        upstream_run_bindings=[
            OCI_BUILD_RUN_BINDING,
            OCI_CURRENT_INFRASTRUCTURE_BINDING,
            OCI_DISK_CHECKPOINT_BINDING,
            {
                **live_data_binding(
                    "prerequisite_run_id",
                    "apply-slip-index",
                    expected_head_input="resume_source_sha",
                ),
                "afterInput": "disk_checkpoint_run_id",
            },
            {
                **FAILED_ACTIVATION_BINDING,
                "runProfile": "oci-failed-activation-released-resume-v1",
                "afterInput": "prerequisite_run_id",
            },
        ],
    ),
    "oci-migrate": dispatch(
        "oci-migrate",
        "oci-migrate.yml",
        "oci-migration",
        "oci-migrate {subject_sha}",
        OCI_MIGRATE_INPUTS,
        fixed={
            "replace_oci_data": True,
            "recover_closed_oci": False,
            "recovery_deploy_source_sha": "",
            "confirmation": "REPLACE OCI DATA FROM AZURE",
        },
        booleans=["replace_oci_data", "recover_closed_oci"],
        allow_empty=["recovery_deploy_source_sha"],
        positive=["build_run_id", "deploy_run_id", "infrastructure_run_id"],
        full_shas=["approved_sha"],
        subject_input="approved_sha",
        subject_relation="current",
        derived_operations=["oci-migration-recovery-automatic"],
    ),
    "oci-migrate-recover-closed": dispatch(
        "oci-migrate-recover-closed",
        "oci-migrate.yml",
        "oci-migration",
        "oci-migrate {subject_sha}",
        OCI_MIGRATE_INPUTS,
        fixed={
            "replace_oci_data": True,
            "recover_closed_oci": True,
            "confirmation": "RECOVER CLOSED OCI DATA FROM AZURE",
        },
        booleans=["replace_oci_data", "recover_closed_oci"],
        positive=["build_run_id", "deploy_run_id", "infrastructure_run_id"],
        full_shas=["approved_sha", "recovery_deploy_source_sha"],
        subject_input="approved_sha",
        subject_relation="current",
        target_input="recovery_deploy_source_sha",
        target_relation="ancestor",
        derived_operations=["oci-migration-recovery-automatic"],
    ),
    "oci-migration-recovery": dispatch(
        "oci-migration-recovery",
        "oci-migration-recovery.yml",
        "azure-migration-recovery",
        "azure migration recovery {run_id}",
        [
            "source_sha",
            "migration_run_id",
            "migration_run_attempt",
            "migration_id",
            "fencing_generation",
            "confirmation",
        ],
        fixed={
            "migration_run_attempt": "1",
            "confirmation": "STOP AZURE FOR EXACT MIGRATION",
        },
        positive=["migration_run_id", "fencing_generation"],
        full_shas=["source_sha"],
        patterns={
            "migration_id": r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
        },
        templates={
            "migration_id":
                "{input:migration_run_id}-{input:migration_run_attempt}",
        },
        subject_input="source_sha",
        subject_relation="ancestor-or-current",
    ),
    "oci-migration-recovery-automatic": automatic(
        "oci-migration-recovery-automatic",
        "oci-migration-recovery.yml",
        "workflow_run",
        "azure-migration-recovery",
        "record-upstream",
        "azure migration recovery {upstream_run_id}",
        upstream_workflow="oci-migrate.yml",
        upstream_event="workflow_dispatch",
        upstream_conclusion="non-success",
        upstream_operations=["oci-migrate", "oci-migrate-recover-closed"],
        requires_consumed_upstream=True,
    ),
}

POLICIES["oci-k3s-disk-reclaim-journal"] = {
    **POLICIES["oci-k3s-disk-reclaim-apt"],
    "operation": "oci-k3s-disk-reclaim-journal",
    "fixedInputs": {
        **POLICIES["oci-k3s-disk-reclaim-apt"]["fixedInputs"],
        "reclaim_category": "system-journal",
    },
}

DISABLED_BEFORE_APPROVAL_WORKFLOWS = {
    "oci-capacity-acquire.yml",
    "oci-infrastructure.yml",
    "oci-live-betting-activate.yml",
    "oci-live-data-rollout.yml",
    "oci-migration-recovery.yml",
    "oci-production-deploy.yml",
}
for policy in POLICIES.values():
    policy["approvalWorkflowState"] = (
        "disabled_manually"
        if policy["workflow"] in DISABLED_BEFORE_APPROVAL_WORKFLOWS
        else "active"
    )


def fail(message):
    raise SystemExit(message)


required_fields = {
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

for name, policy in POLICIES.items():
    if name != policy["operation"]:
        fail(f"policy key mismatch for {name}")
    if set(policy) != required_fields:
        fail(f"policy field mismatch for {name}")
    if not policy["workflow"].endswith((".yml", ".yaml")):
        fail(f"unsafe workflow name for {name}")
    if policy["event"] == "schedule":
        fail(f"scheduled operation may not be auto-approved: {name}")
    if policy["approvalWorkflowState"] not in {
        "active",
        "disabled_manually",
    }:
        fail(f"invalid approval workflow state for {name}")
    if policy["authority"] == "dispatch-record":
        if policy["event"] != "workflow_dispatch" or not policy["titleTemplate"]:
            fail(f"invalid dispatch policy for {name}")
        if len(policy["inputNames"]) != len(set(policy["inputNames"])):
            fail(f"duplicate input name in {name}")
        known = set(policy["inputNames"])
        referenced = set(policy["fixedInputs"])
        referenced.update(policy["booleanInputs"])
        referenced.update(policy["allowEmptyInputs"])
        referenced.update(policy["positiveIntegerInputs"])
        referenced.update(policy["zeroOrPositiveIntegerInputs"])
        referenced.update(policy["optionalPositiveIntegerInputs"])
        referenced.update(policy["fullShaInputs"])
        referenced.update(policy["objectIdOrLiterals"])
        referenced.update(policy["inputPatterns"])
        referenced.update(policy["inputTemplates"])
        referenced.update(policy["forbiddenInputValues"])
        referenced.update(
            value
            for value in (policy["subjectInput"], policy["targetInput"])
            if value is not None
        )
        if not referenced.issubset(known):
            fail(f"unknown constrained input in {name}")
    elif policy["authority"] not in {
        "promotion",
        "promotion-upstream",
        "record-upstream",
    }:
        fail(f"unsupported authority mode for {name}")


command = sys.argv[1] if len(sys.argv) > 1 else "all"
if command == "get":
    if len(sys.argv) != 3:
        fail("usage: policy get <operation>")
    operation = sys.argv[2]
    if operation not in POLICIES:
        fail(f"unknown protected operation: {operation}")
    print(json.dumps(POLICIES[operation], sort_keys=True, separators=(",", ":")))
elif command == "all":
    print(json.dumps(
        [POLICIES[name] for name in sorted(POLICIES)],
        sort_keys=True,
        separators=(",", ":"),
    ))
elif command == "operations":
    print("\n".join(sorted(POLICIES)))
elif command == "workflows":
    print("\n".join(sorted({policy["workflow"] for policy in POLICIES.values()})))
else:
    fail(f"unknown policy command: {command}")
PY
