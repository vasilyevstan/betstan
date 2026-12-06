#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SCRIPT="$ROOT_DIR/infra/oci/scripts/revalidate-live-activation-stan.sh"
WORKFLOW="$ROOT_DIR/.github/workflows/oci-live-betting-activate.yml"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

SOURCE_SHA="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
CHECKPOINT_SOURCE_SHA="$SOURCE_SHA"
DISK_CHECKPOINT_RUN_ID=105
DISK_CHECKPOINT_SHA256="cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
DISK_CHECKPOINT_DISPOSITION=READY_NO_RECLAIM
mkdir -p "$WORK_DIR/bin"
cat >"$WORK_DIR/deployment.env" <<EOF
source_sha=$SOURCE_SHA
build_run_id=101
infrastructure_run_id=102
deployment_run_id=103
deployment_run_attempt=1
checkpoint_source_sha=$CHECKPOINT_SOURCE_SHA
disk_checkpoint_run_id=$DISK_CHECKPOINT_RUN_ID
disk_checkpoint_sha256=$DISK_CHECKPOINT_SHA256
disk_checkpoint_disposition=$DISK_CHECKPOINT_DISPOSITION
EOF
cat >"$WORK_DIR/live-schema.env" <<EOF
schema_version=live-betting-v6
source_sha=$SOURCE_SHA
build_run_id=101
infrastructure_run_id=102
checkpoint_source_sha=$CHECKPOINT_SOURCE_SHA
disk_checkpoint_run_id=$DISK_CHECKPOINT_RUN_ID
disk_checkpoint_sha256=$DISK_CHECKPOINT_SHA256
disk_checkpoint_disposition=$DISK_CHECKPOINT_DISPOSITION
EOF

fail() {
  echo "live activation revalidation contract failed: $*" >&2
  exit 1
}

cat >"$WORK_DIR/bin/git" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "fetch" ]]; then
  exit 0
fi
if [[ "$1" == "rev-parse" && "$2" == "HEAD" ]]; then
  printf '%s\n' "${STUB_HEAD_SHA:?}"
  exit 0
fi
if [[ "$1" == "rev-parse" && "$2" == "origin/master" ]]; then
  printf '%s\n' "${STUB_MASTER_SHA:?}"
  exit 0
fi
if [[ "$1" == "merge-base" && "$2" == "--is-ancestor" ]]; then
  [[ "$3" == "${STUB_CHECKPOINT_SHA:?}" && "$4" == "${STUB_HEAD_SHA:?}" ]]
  exit
fi
if [[ "$1" == "diff" && "$2" == "--name-only" && "$3" == "-z" ]]; then
  [[ "$4" == "${STUB_CHECKPOINT_SHA:?}..${STUB_HEAD_SHA:?}" ]]
  if [[ -n "${STUB_DIFF_PATH:-}" ]]; then
    printf '%s\0' "$STUB_DIFF_PATH"
  fi
  exit 0
fi
echo "unexpected git invocation: $*" >&2
exit 1
STUB

cat >"$WORK_DIR/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
endpoint="$2"
run_id="${endpoint##*/}"
case "$run_id" in
  101)
    path=".github/workflows/oci-production-build.yml"
    event="workflow_run"
    run_sha="${STUB_BUILD_RUN_SHA:-${STUB_CHECKPOINT_RUN_SHA:?}}"
    ;;
  102)
    path=".github/workflows/oci-infrastructure.yml"
    event="workflow_dispatch"
    run_sha="${STUB_CHECKPOINT_RUN_SHA:?}"
    ;;
  103)
    path=".github/workflows/oci-production-deploy.yml"
    event="workflow_dispatch"
    run_sha="${STUB_RUN_SHA:?}"
    ;;
  104)
    path="${STUB_SAME_RUN_PATH:-.github/workflows/oci-release.yml}"
    event="workflow_dispatch"
    run_sha="${STUB_RUN_SHA:?}"
    status="${STUB_SAME_RUN_STATUS:-in_progress}"
    conclusion="${STUB_SAME_RUN_CONCLUSION:-none}"
    ;;
  *) echo "unexpected run ID: $run_id" >&2; exit 1 ;;
esac
printf '%s\t%s\t%s\tmaster\texample/repo\t%s\t%s\t%s\n' \
  "$path" "$event" "$run_sha" "${status:-completed}" "${conclusion:-success}" \
  "${STUB_RUN_ATTEMPT:-1}"
STUB
chmod +x "$WORK_DIR/bin/git" "$WORK_DIR/bin/gh"

run_revalidation() {
  local schema_file="${LIVE_SCHEMA_EVIDENCE_FILE:-$WORK_DIR/live-schema.env}"
  local deployment_file="${DEPLOYMENT_PROVENANCE_FILE_OVERRIDE:-$WORK_DIR/deployment.env}"
  PATH="$WORK_DIR/bin:$PATH" \
  STUB_HEAD_SHA="${STUB_HEAD_SHA:-$SOURCE_SHA}" \
  STUB_MASTER_SHA="${STUB_MASTER_SHA:-$SOURCE_SHA}" \
  STUB_RUN_SHA="${STUB_RUN_SHA:-$SOURCE_SHA}" \
  STUB_CHECKPOINT_SHA="${STUB_CHECKPOINT_SHA:-$CHECKPOINT_SOURCE_SHA}" \
  STUB_CHECKPOINT_RUN_SHA="${STUB_CHECKPOINT_RUN_SHA:-$CHECKPOINT_SOURCE_SHA}" \
  STUB_DIFF_PATH="${STUB_DIFF_PATH:-}" \
  STUB_RUN_ATTEMPT="${STUB_RUN_ATTEMPT:-1}" \
  SOURCE_SHA="$SOURCE_SHA" \
  BUILD_RUN_ID=101 \
  INFRASTRUCTURE_RUN_ID=102 \
  DEPLOYMENT_RUN_ID="${DEPLOYMENT_RUN_ID_OVERRIDE:-103}" \
  CHECKPOINT_SOURCE_SHA="$CHECKPOINT_SOURCE_SHA" \
  DISK_CHECKPOINT_RUN_ID="$DISK_CHECKPOINT_RUN_ID" \
  DISK_CHECKPOINT_SHA256="$DISK_CHECKPOINT_SHA256" \
  DISK_CHECKPOINT_DISPOSITION="$DISK_CHECKPOINT_DISPOSITION" \
  DEPLOYMENT_PROVENANCE_FILE="$deployment_file" \
  LIVE_SCHEMA_EVIDENCE_FILE="$schema_file" \
  REPOSITORY=example/repo \
  GITHUB_REF_NAME=master \
  GITHUB_RUN_ATTEMPT=1 \
  GITHUB_RUN_ID=104 \
    "$SCRIPT"
}

run_revalidation >/dev/null

# oci-release deploys and activates in one run: its deployment is the current run.
sed 's/^deployment_run_id=103$/deployment_run_id=104/' "$WORK_DIR/deployment.env" \
  >"$WORK_DIR/same-run-deployment.env"
DEPLOYMENT_RUN_ID_OVERRIDE=104 \
DEPLOYMENT_PROVENANCE_FILE_OVERRIDE="$WORK_DIR/same-run-deployment.env" \
  run_revalidation >/dev/null || fail "same-run oci-release deployment was rejected"
for same_run_case in path status; do
  if [[ "$same_run_case" == path ]]; then
    export STUB_SAME_RUN_PATH=.github/workflows/oci-production-deploy.yml
  else
    export STUB_SAME_RUN_STATUS=completed STUB_SAME_RUN_CONCLUSION=success
  fi
  if DEPLOYMENT_RUN_ID_OVERRIDE=104 \
    DEPLOYMENT_PROVENANCE_FILE_OVERRIDE="$WORK_DIR/same-run-deployment.env" \
    run_revalidation >/dev/null 2>&1; then
    fail "same-run deployment accepted with wrong $same_run_case"
  fi
  unset STUB_SAME_RUN_PATH STUB_SAME_RUN_STATUS STUB_SAME_RUN_CONCLUSION
done

# oci-release builds images at the release SHA and deploys them onto
# infrastructure finalized at an ancestor, so application changes after the
# finalize source are expected; the build must be the release SHA's own build.
RELEASE_INFRA_SHA="eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
for evidence in same-run-deployment live-schema; do
  sed "s/checkpoint_source_sha=$SOURCE_SHA/checkpoint_source_sha=$RELEASE_INFRA_SHA/" \
    "$WORK_DIR/$evidence.env" >"$WORK_DIR/$evidence-release-infra.env"
done
release_infra_run() {
  CHECKPOINT_SOURCE_SHA="$RELEASE_INFRA_SHA" \
  DEPLOYMENT_RUN_ID_OVERRIDE=104 \
  DEPLOYMENT_PROVENANCE_FILE_OVERRIDE="$WORK_DIR/same-run-deployment-release-infra.env" \
  LIVE_SCHEMA_EVIDENCE_FILE="$WORK_DIR/live-schema-release-infra.env" \
  STUB_DIFF_PATH=client/src/App.jsx \
    run_revalidation "$@"
}
STUB_BUILD_RUN_SHA="$SOURCE_SHA" release_infra_run >/dev/null ||
  fail "release run rejected its own build on ancestor infrastructure"
if release_infra_run >/dev/null 2>&1; then
  fail "release run accepted a build from the infrastructure source"
fi
if STUB_BUILD_RUN_SHA="$SOURCE_SHA" STUB_CHECKPOINT_RUN_SHA="$SOURCE_SHA" \
    release_infra_run >/dev/null 2>&1; then
  fail "release run accepted infrastructure from another source"
fi

ruby -ryaml -rjson - "$WORKFLOW" >"$WORK_DIR/caller-environments.json" <<'RUBY'
job = YAML.load_file(ARGV.fetch(0)).fetch("jobs").fetch("activate-and-validate")
names = [
  "Revalidate current master before live mutation",
  "Arm owner-bound activation abort",
  "Exercise complete production live journey",
  "Revalidate release head before acceptance",
  "Revalidate release head before permanent activation",
]
paths = %w[DEPLOYMENT_PROVENANCE_FILE LIVE_SCHEMA_EVIDENCE_FILE]
expected = {
  "DEPLOYMENT_PROVENANCE_FILE" => "artifacts/deploy/provenance.txt",
  "LIVE_SCHEMA_EVIDENCE_FILE" => "artifacts/deploy/live-schema.env",
}
abort "job evidence paths differ" unless job.fetch("env").slice(*paths) == expected
callers = names.to_h do |name|
  step = job.fetch("steps").find { |item| item["name"] == name }
  abort "caller missing: #{name}" unless step
  local = step.fetch("env", {})
  abort "step still overrides moved evidence paths" if local.keys.any? { |key| paths.include?(key) }
  [name, job.fetch("env").merge(local).slice(*paths)]
end
puts JSON.generate(callers)
RUBY
PYTHONDONTWRITEBYTECODE=1 python3 -I - "$WORK_DIR" "$SCRIPT" \
  "$ROOT_DIR/infra/oci/scripts/cash-back-acceptance-recovery-stan.js" "$SOURCE_SHA" <<'PY'
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

root, guard, recovery, source = sys.argv[1:]
root = Path(root)
work = root / "workflow-callers"
evidence = work / "artifacts/deploy"
evidence.mkdir(parents=True)
callers = json.loads((root / "caller-environments.json").read_text())
base = dict(os.environ, PATH=str(root / "bin") + os.pathsep + os.environ["PATH"],
    SOURCE_SHA=source, BUILD_RUN_ID="101", INFRASTRUCTURE_RUN_ID="102",
    DEPLOYMENT_RUN_ID="103", CHECKPOINT_SOURCE_SHA=source,
    DISK_CHECKPOINT_RUN_ID="105", DISK_CHECKPOINT_SHA256="c" * 64,
    DISK_CHECKPOINT_DISPOSITION="READY_NO_RECLAIM",
    REPOSITORY="example/repo", GITHUB_REF_NAME="master", GITHUB_RUN_ATTEMPT="1",
    GITHUB_RUN_ID="104", STUB_HEAD_SHA=source, STUB_MASTER_SHA=source,
    STUB_RUN_SHA=source, STUB_CHECKPOINT_SHA=source, STUB_CHECKPOINT_RUN_SHA=source,
    STUB_RUN_ATTEMPT="1", STUB_DIFF_PATH="")
for key in ("DEPLOYMENT_PROVENANCE_FILE", "LIVE_SCHEMA_EVIDENCE_FILE",
            "CASH_BACK_ACCEPTANCE_EVIDENCE_FILE"):
    base.pop(key, None)
def restore():
    for path in evidence.iterdir():
        path.unlink()
    shutil.copyfile(root / "deployment.env", evidence / "provenance.txt")
    shutil.copyfile(root / "live-schema.env", evidence / "live-schema.env")
def run(env, argv=None):
    return subprocess.run(argv or [guard], cwd=work, env=env,
                          capture_output=True, text=True, timeout=20)
negative = 0
for name, inherited in callers.items():
    restore()
    env = dict(base, **inherited)
    result = run(env)
    assert result.returncode == 0, (name, result.stderr)
    for key in inherited:
        for case in ("omitted", "empty", "missing", "symlink", "mismatch"):
            restore()
            changed = dict(env)
            if case == "omitted":
                del changed[key]
            elif case == "empty":
                changed[key] = ""
            elif case == "missing":
                changed[key] += ".absent"
            elif case == "symlink":
                target = work / inherited[key]
                original = target.read_bytes()
                target.unlink()
                backing = evidence / "regular-backing"
                backing.write_bytes(original)
                target.symlink_to(backing)
            else:
                target = work / inherited[key]
                target.write_text(target.read_text().replace("source_sha=" + source,
                                                            "source_sha=" + "b" * 40))
            assert run(changed).returncode != 0, (name, key, case)
            negative += 1
    restore()
    assert run(dict(env, STUB_MASTER_SHA="b" * 40)).returncode != 0, name
    negative += 1

probe = root / "bin/kubectl"
probe.write_text("""#!/usr/bin/env bash
set -euo pipefail
[[ " $* " == *" get deployment gaming-resulting-depl "* ]]
echo read >>"$KUBE_PROBE_LOG"
if [[ "$(wc -l <"$KUBE_PROBE_LOG" | tr -d ' ')" == "1" ]]; then
  echo '{"metadata":{"annotations":{}}}'
else
  exit 7
fi
""")
probe.chmod(0o755)
for action, caller, expected in (
    ("arm", "Arm owner-bound activation abort", "deployment read failed (7)"),
    ("pause", "Exercise complete production live journey",
     "Interruption requires unused pre-activation abort authority"),
):
    restore()
    log = root / "kube-probe.log"
    log.unlink(missing_ok=True)
    env = dict(base, **callers[caller], GITHUB_ACTIONS="true",
        GITHUB_WORKFLOW="oci-live-betting-activate", GITHUB_SHA=source,
        OCI_K8S_NAMESPACE="fixture", RUNNER_TEMP=str(work), OUTPUT_DIR=str(work / "output"),
        KUBE_PROBE_LOG=str(log), PROBE_ACTION=action)
    argv = ["node", "-e",
        "try { require(process.argv[1]).recovery(process.env.OUTPUT_DIR)[process.env.PROBE_ACTION]();"
        " process.exitCode=2; } catch (e) { console.error(e.message); process.exitCode=1; }",
        recovery]
    result = run(env, argv)
    assert result.returncode == 1 and expected in result.stderr, (action, result.stderr)
    assert "source revalidation failed" not in result.stderr
    assert not (work / "cash-back-interruption-104-1.json").exists()
    log.unlink(missing_ok=True)
    result = run(dict(env, DEPLOYMENT_PROVENANCE_FILE=""), argv)
    assert result.returncode == 1 and "source revalidation failed (1)" in result.stderr
    assert len(log.read_text().splitlines()) == 1 if log.exists() else action == "pause"
    assert not (work / "cash-back-interruption-104-1.json").exists()
print(f"workflow_evidence_inheritance=PASS callers={len(callers)} negative_cases={negative} nested_guards=2")
PY

ANCESTOR_SHA="dddddddddddddddddddddddddddddddddddddddd"
sed "s/checkpoint_source_sha=$SOURCE_SHA/checkpoint_source_sha=$ANCESTOR_SHA/" \
  "$WORK_DIR/deployment.env" >"$WORK_DIR/deployment-ancestor.env"
sed "s/checkpoint_source_sha=$SOURCE_SHA/checkpoint_source_sha=$ANCESTOR_SHA/" \
  "$WORK_DIR/live-schema.env" >"$WORK_DIR/live-schema-ancestor.env"
CHECKPOINT_SOURCE_SHA="$ANCESTOR_SHA" \
DEPLOYMENT_PROVENANCE_FILE_OVERRIDE="$WORK_DIR/deployment-ancestor.env" \
LIVE_SCHEMA_EVIDENCE_FILE="$WORK_DIR/live-schema-ancestor.env" \
STUB_DIFF_PATH=infra/oci/checkpoint.md \
  run_revalidation >/dev/null
if CHECKPOINT_SOURCE_SHA="$ANCESTOR_SHA" \
    DEPLOYMENT_PROVENANCE_FILE_OVERRIDE="$WORK_DIR/deployment-ancestor.env" \
    LIVE_SCHEMA_EVIDENCE_FILE="$WORK_DIR/live-schema-ancestor.env" \
    STUB_DIFF_PATH=client/src/App.jsx \
    run_revalidation >/dev/null 2>&1; then
  fail "activation accepted an application-changing checkpoint descendant"
fi
if CHECKPOINT_SOURCE_SHA="$ANCESTOR_SHA" \
    DEPLOYMENT_PROVENANCE_FILE_OVERRIDE="$WORK_DIR/deployment-ancestor.env" \
    LIVE_SCHEMA_EVIDENCE_FILE="$WORK_DIR/live-schema-ancestor.env" \
    STUB_CHECKPOINT_RUN_SHA="$SOURCE_SHA" \
    STUB_DIFF_PATH=infra/oci/checkpoint.md \
    run_revalidation >/dev/null 2>&1; then
  fail "activation accepted a new byte-equivalent build or infrastructure run"
fi

if STUB_MASTER_SHA="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" \
  run_revalidation >/dev/null 2>&1; then
  echo "revalidation accepted an advanced master" >&2
  exit 1
fi

if STUB_RUN_ATTEMPT=2 run_revalidation >/dev/null 2>&1; then
  echo "revalidation accepted rerun provenance" >&2
  exit 1
fi

cp "$WORK_DIR/live-schema.env" "$WORK_DIR/live-schema-substituted.env"
sed -i.bak \
  's/disk_checkpoint_run_id=105/disk_checkpoint_run_id=106/' \
  "$WORK_DIR/live-schema-substituted.env"
rm -f "$WORK_DIR/live-schema-substituted.env.bak"
if LIVE_SCHEMA_EVIDENCE_FILE="$WORK_DIR/live-schema-substituted.env" \
    run_revalidation >/dev/null 2>&1; then
  fail "revalidation accepted substituted checkpoint lineage"
fi

python3 - "$WORK_DIR" <<'PY'
import copy
import json
from pathlib import Path
import sys
root = Path(sys.argv[1])
def financial(remaining, closed, revision, status="CONFIRMED"):
    return {"originalStakeMinor": 1000, "remainingStakeMinor": remaining,
            "cumulativeClosedStakeMinor": closed, "cumulativeReturnMinor": closed,
            "revision": revision, "status": status}
def accepted(mode, remaining, closed, revision):
    return {"state": "ACCEPTED", "receipt": {
        "outcome": "ACCEPTED", "mode": mode,
        "financial": financial(remaining, closed, revision, "CASH_BACK" if mode == "FULL" else "CONFIRMED"),
    }}
compatibility = {"runId": "104", "cashBack": {"mode": "compatibility", "compatibility": {
    "newAdmissionRefused": True, "historyReadable": True, "noPendingIdentifier": True,
}}}
active = {"runId": "104", "cashBack": {
    "mode": "active", "liveFull": {"operation": accepted("FULL", 0, 1000, 1)},
    "preMatchFull": {"operation": accepted("FULL", 0, 1000, 1), "confirmedThroughUI": True},
    "partial": {
        "operations": [accepted("PARTIAL", 900, 100, 1), accepted("PARTIAL", 800, 200, 2)],
        "settlement": financial(800, 200, 3, "WIN"),
    },
    "recovery": {
        "interruption": {
            "sourceSha": "a" * 40, "runId": "104", "stopped": True, "restored": True,
            "replicas": 1, "beforePodFingerprints": ["a" * 64], "afterPodFingerprints": ["b" * 64],
            "checkpoint": {"pendingObservedWithZeroWorkers": True, "operationId": "c" * 64},
        },
        "operation": {"state": "REJECTED", "operationId": "c" * 64, "receipt": {
            "outcome": "REJECTED", "reason": "QUOTE_EXPIRED", "financial": financial(1000, 0, 1),
        }},
        "sameIdentityReplay": True,
        "drained": {key: True for key in ("rootPresent", "slotDrained", "terminalHistory",
                                        "outcomePublished", "projectionComplete", "receiptMatches")},
    },
    "fullImmutableAfterResults": True,
}}
for name, value in (("compatibility", compatibility), ("active", active)):
    (root / f"{name}.json").write_text(json.dumps(value))
mutations = {
    "missing-pending": lambda value: value["cashBack"]["recovery"]["interruption"]["checkpoint"].update(pendingObservedWithZeroWorkers=False),
    "stale-source": lambda value: value["cashBack"]["recovery"]["interruption"].update(sourceSha="b" * 40),
    "worker-overlap": lambda value: value["cashBack"]["recovery"]["interruption"].update(afterPodFingerprints=["a" * 64]),
    "pending-release": lambda value: value["cashBack"]["recovery"]["drained"].update(slotDrained=False),
    "principal-reset": lambda value: value["cashBack"]["partial"]["settlement"].update(remainingStakeMinor=1000),
    "mutable-full": lambda value: value["cashBack"].update(fullImmutableAfterResults=False),
    "unknown-receipt": lambda value: value["cashBack"]["liveFull"]["operation"]["receipt"].update(outcome="UNKNOWN"),
    "wrong-mode": lambda value: value["cashBack"].update(mode="compatibility"),
    "wrong-run": lambda value: value.update(runId="105"),
}
for name, mutate in mutations.items():
    value = copy.deepcopy(active)
    mutate(value)
    (root / f"{name}.json").write_text(json.dumps(value))
PY
for cash_back_mode in compatibility active; do
  CASH_BACK_ACCEPTANCE_MODE="$cash_back_mode" \
  CASH_BACK_ACCEPTANCE_EVIDENCE_FILE="$WORK_DIR/$cash_back_mode.json" \
    run_revalidation >/dev/null
done
for negative in missing-pending stale-source worker-overlap pending-release principal-reset mutable-full unknown-receipt wrong-mode wrong-run missing-file; do
  if CASH_BACK_ACCEPTANCE_MODE=active \
      CASH_BACK_ACCEPTANCE_EVIDENCE_FILE="$WORK_DIR/$negative.json" \
      run_revalidation >/dev/null 2>&1; then
    fail "invalid cash-back acceptance passed: $negative"
  fi
done

for literal in \
  'Write accepted activation lease evidence' \
  'activation_state=leased' \
  'accepted.env' \
  'Upload protected accepted activation evidence' \
  'oci-live-activation-accepted-' \
  'steps.accepted_evidence_upload.outcome != '\''success'\''' \
  'Write final activation provenance' \
  'WORKFLOW_RESULT: ${{ job.status }}' \
  'activation_state=committed' \
  'post_commit_status=' \
  'live_acceptance_user_id=$live_acceptance_user_id' \
  'checkpoint_source_sha=$CHECKPOINT_SOURCE_SHA' \
  'Resolve original checkpoint build and infrastructure lineage' \
  'git merge-base --is-ancestor "$checkpoint_source_sha" "$SOURCE_SHA"' \
  'oci-image-provenance-${{ steps.deployment_lineage.outputs.checkpoint_source_sha }}-${{ inputs.build_run_id }}-1' \
  'SOURCE_SHA="$CHECKPOINT_SOURCE_SHA"' \
  '[ "$ghcr_build_run_id" = "$BUILD_RUN_ID" ]' \
  'workflow_result=' \
  '!cancelled()' \
  'steps.commit_preflight.outcome != '\''success'\''' \
  'failure() || cancelled()'; do
  grep -Fq "$literal" "$WORKFLOW" ||
    fail "activation workflow is missing safety contract: $literal"
done
grep -Fq 'CASH_BACK_ACCEPTANCE_EVIDENCE_FILE: artifacts/live-control/acceptance/evidence.json' "$WORKFLOW" ||
  fail "final activation revalidation is not bound to cash-back acceptance"

python3 - "$WORKFLOW" <<'PY'
from pathlib import Path
import sys

workflow = Path(sys.argv[1]).read_text(encoding="utf-8")
markers = [
    "Download exact dark deployment provenance",
    "Resolve original checkpoint build and infrastructure lineage",
    "Download exact OCI image provenance",
    "Download exact OCI infrastructure provenance",
    "Verify downloaded provenance",
]
positions = [workflow.index(marker) for marker in markers]
if positions != sorted(positions):
    raise SystemExit(
        "activation did not resolve original lineage before build/infra download"
    )
PY

if grep -Fq "steps.evidence_upload.outcome != 'success'" "$WORKFLOW"; then
  fail "activation workflow still disables live based on post-commit evidence upload"
fi

python3 - "$WORKFLOW" <<'PY'
import sys
from pathlib import Path

content = Path(sys.argv[1]).read_text(encoding="utf-8")


def require_order(markers: list[str], label: str) -> None:
    positions: list[int] = []
    for marker in markers:
        position = content.find(marker)
        if position < 0:
            raise SystemExit(f"{label} is missing ordered marker: {marker}")
        positions.append(position)
    if positions != sorted(positions):
        raise SystemExit(f"{label} ordered markers are out of sequence")


require_order(
    [
        "Write accepted activation lease evidence",
        "Upload protected accepted activation evidence",
        "Revalidate release head before permanent activation",
        "Commit accepted live activation",
        "Enforce dark mode unless activation committed",
        "Revoke exact OKE runner rule",
        "Close ephemeral OCI Bastion access",
        "Write final activation provenance",
        "Upload protected activation evidence",
    ],
    "activation workflow",
)
require_order(
    [
        "Verify declared cash-back generation mode",
        "Exercise complete production live journey",
        "Reconcile protected cash-back worker interruption",
        "Revoke and clean reusable validation account",
        "Revalidate release head before acceptance",
        "Write accepted activation lease evidence",
    ],
    "cash-back acceptance",
)
PY

echo "live activation revalidation contract: PASS"
