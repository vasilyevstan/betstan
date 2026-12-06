#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
INVENTORY="$ROOT_DIR/infra/azure/agents/production-workflow-inventory-stan.sh"
tmp_dir="$(mktemp -d "$ROOT_DIR/.workflow-inventory-test.XXXXXX")"
support_dir="$(mktemp -d "$ROOT_DIR/.workflow-inventory-support.XXXXXX")"
local_extra_paths_file="$support_dir/local-extra-paths.bin"
legacy_inventory=""
cleanup() {
  if [[ -n "$legacy_inventory" ]]; then
    rm -f -- "$legacy_inventory"
  fi
  rm -rf -- "$tmp_dir"
  rm -rf -- "$support_dir"
}
trap cleanup EXIT

reset_fixtures() {
  python3 - "$tmp_dir" <<'PY'
import shutil
import sys
from pathlib import Path

root = Path(sys.argv[1])
for child in root.iterdir():
    if child.is_dir() and not child.is_symlink():
        shutil.rmtree(child)
    else:
        child.unlink()
PY
  rm -f -- "$local_extra_paths_file"
  cp "$ROOT_DIR/.github/workflows/production-build.yml" "$tmp_dir/"
  cp "$ROOT_DIR/.github/workflows/production-deploy.yml" "$tmp_dir/"
  cp "$ROOT_DIR/.github/workflows/production-rollback.yml" "$tmp_dir/"
  cp "$ROOT_DIR/.github/workflows/common-package-publish.yml" "$tmp_dir/"

  cat > "$tmp_dir/oci-validate.yml" <<'YAML'
name: oci-validate
on:
  pull_request:
    branches: [dev, master]
jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - run: terraform validate
YAML
}

write_complete_oci_set() {
  cat > "$tmp_dir/oci-capacity-acquire.yml" <<'YAML'
name: oci-capacity-acquire
run-name: oci-capacity-acquire ${{ inputs.approved_sha || 'scheduled-master' }}
on:
  schedule:
    - cron: "*/5 * * * *"
  workflow_dispatch:
    inputs:
      approved_sha:
        required: true
        type: string
jobs:
  acquire:
    if: github.run_attempt == 1 && ((github.event_name == 'schedule' && vars.OCI_CAPACITY_CATCHER_ENABLED == 'true') || github.event_name == 'workflow_dispatch')
    runs-on: ubuntu-latest
    environment:
      name: oci-capacity-acquire
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ inputs.approved_sha }}
      - env:
          OCI_CLI_KEY_CONTENT: ${{ secrets.OCI_CAPACITY_PRIVATE_KEY_PEM }}
        run: |
          [ "$GITHUB_REF_NAME" = "master" ]
          source_sha="${{ inputs.approved_sha }}"
          if [ -z "$source_sha" ]; then
            source_sha="$(git rev-parse HEAD)"
          fi
          [[ "$source_sha" =~ ^[0-9a-f]{40}$ ]]
          git fetch origin master:refs/remotes/origin/master
          [ "$source_sha" = "$(git rev-parse origin/master)" ]
          oci compute compute-capacity-report create
YAML

  cat > "$tmp_dir/oci-production-build.yml" <<'YAML'
name: oci-production-build
on:
  workflow_run:
    workflows: ["production-build", "ghcr-package-management"]
    types: [completed]
env:
  IMAGE_TAG: ${{ github.event.workflow_run.head_sha }}
jobs:
  build:
    if: >-
      github.run_attempt == 1 &&
      github.event.workflow_run.conclusion == 'success' &&
      github.event.workflow_run.event == 'push' &&
      github.event.workflow_run.head_branch == 'master' &&
      github.event.workflow_run.head_repository.full_name == github.repository &&
      github.event.workflow_run.run_attempt == 1
    runs-on: ubuntu-latest
    environment:
      name: oci-build
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.workflow_run.head_sha }}
      - uses: docker/build-push-action@v6
        with:
          push: true
          tags: iad.ocir.io/example/betstan:${{ env.IMAGE_TAG }}
      - env:
          REPAIR_EXISTING_TAGS: ${{ steps.trust.outputs.repair_mode }}
        run: echo repair-guard
YAML

  cat > "$tmp_dir/oci-infrastructure.yml" <<'YAML'
name: oci-infrastructure
run-name: provision ${{ inputs.approved_sha }}
on:
  workflow_dispatch:
    inputs:
      approved_sha:
        required: true
        type: string
jobs:
  apply:
    if: github.run_attempt == 1
    runs-on: ubuntu-latest
    environment:
      name: oci-infrastructure
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ inputs.approved_sha }}
      - run: |
          [ "$GITHUB_REF_NAME" = "master" ]
          [[ "${{ inputs.approved_sha }}" =~ ^[0-9a-f]{40}$ ]]
          git fetch origin master:refs/remotes/origin/master
          [ "${{ inputs.approved_sha }}" = "$(git rev-parse origin/master)" ]
          terraform apply
YAML

  cat > "$tmp_dir/oci-production-deploy.yml" <<'YAML'
name: oci-production-deploy
run-name: deploy ${{ inputs.approved_sha }}
on:
  workflow_dispatch:
    inputs:
      approved_sha:
        required: true
        type: string
      build_run_id:
        required: true
        type: string
      infrastructure_run_id:
        required: true
        type: string
      data_run_id:
        required: true
        type: string
      checkpoint_source_sha:
        required: true
        type: string
      disk_checkpoint_run_id:
        required: true
        type: string
      baseline_recovery_run_id:
        required: true
        type: string
      baseline_recovery_source_sha:
        required: true
        type: string
      confirmation:
        required: true
        type: string
jobs:
  deploy:
    if: github.run_attempt == 1
    runs-on: ubuntu-latest
    environment:
      name: oci-production
    env:
      SHARED_MONGO_DEPLOY_LOCK_LEASE_SECONDS: "10800"
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ inputs.approved_sha }}
      - run: |
          [ "$GITHUB_REF_NAME" = "master" ]
          [[ "${{ inputs.approved_sha }}" =~ ^[0-9a-f]{40}$ ]]
          git fetch origin master:refs/remotes/origin/master
          [ "${{ inputs.approved_sha }}" = "$(git rev-parse origin/master)" ]
          kubectl set image deployment/client client=iad.ocir.io/example/client:${{ inputs.approved_sha }}
          printf 'infrastructure_run_id=%s\n' "$INFRASTRUCTURE_RUN_ID"
          printf 'infrastructure_run_attempt=1\n'
          printf 'infrastructure_provenance_sha256=%s\n' "$INFRASTRUCTURE_SHA256"
          printf 'checkpoint_source_sha=%s\n' "$CHECKPOINT_SOURCE_SHA"
          printf 'disk_checkpoint_run_id=%s\n' "$DISK_CHECKPOINT_RUN_ID"
          printf 'disk_checkpoint_sha256=%s\n' "$DISK_CHECKPOINT_SHA256"
          printf 'disk_checkpoint_disposition=%s\n' "$DISK_CHECKPOINT_DISPOSITION"
          echo 'oci-release-disk-checkpoint-${{ inputs.checkpoint_source_sha }}-${{ inputs.disk_checkpoint_run_id }}-1'
          ./infra/oci/scripts/k3s_disk_recovery_stan.py validate-release-checkpoint
          echo ".github/workflows/oci-production-rollback.yml"
          echo 'oci-production-rollback-${BASELINE_RECOVERY_RUN_ID}-1'
          ./infra/oci/scripts/validate-rollback-baseline-stan.sh
          echo "- name: Verify transferred database lock and maintenance fence"
          echo "- name: Validate executable pre-deploy rollback baseline"
          echo "- name: Revalidate held release disk checkpoint before lock renewal"
          echo "- name: Renew exact transferred database lock"
          ./infra/oci/scripts/shared-mongo-operation-lock-stan.sh renew
          echo "- name: Deploy immutable images sequentially"
          echo "- name: Run protected OCI cluster validation loop"
          echo "- name: Revalidate held release disk checkpoint after protected health"
          echo "- name: Release transferred lock after protected validation"
          echo "- name: Release live data maintenance fence"
          if ! NAMESPACE="$OCI_K8S_NAMESPACE" \
            ./infra/oci/scripts/shared-mongo-operation-lock-stan.sh verify; then
          LOCK_LEASE_SECONDS="$SHARED_MONGO_DEPLOY_LOCK_LEASE_SECONDS" \
            ./infra/oci/scripts/shared-mongo-operation-lock-stan.sh acquire
          fi
          ./infra/oci/scripts/shared-mongo-operation-lock-stan.sh renew
          echo "steps.handoff.outcome == 'success'"
          echo "steps.release_runtime.outcome != 'success'"
YAML

  cat > "$tmp_dir/oci-migrate.yml" <<'YAML'
name: oci-migrate
run-name: migrate ${{ inputs.approved_sha }}
on:
  workflow_dispatch:
    inputs:
      approved_sha:
        required: true
        type: string
jobs:
  migrate:
    if: github.run_attempt == 1
    runs-on: ubuntu-latest
    environment:
      name: oci-migration
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ inputs.approved_sha }}
      - env:
          AZURE_CREDENTIALS: ${{ secrets.AZURE_CREDENTIALS }}
          OCI_CLI_USER: ${{ secrets.OCI_CLI_USER }}
        run: |
          [ "$GITHUB_REF_NAME" = "master" ]
          [[ "${{ inputs.approved_sha }}" =~ ^[0-9a-f]{40}$ ]]
          git fetch origin master:refs/remotes/origin/master
          [ "${{ inputs.approved_sha }}" = "$(git rev-parse origin/master)" ]
          echo migrate
YAML

  cat > "$tmp_dir/oci-migration-recovery.yml" <<'YAML'
name: oci-migration-recovery
on:
  workflow_run:
    workflows: ["oci-migrate"]
    types: [completed]
    branches: [master]
  schedule:
    - cron: "*/15 * * * *"
  workflow_dispatch:
permissions:
  actions: write
  contents: read
concurrency:
  group: azure-migration-recovery
  cancel-in-progress: true
jobs:
  recover:
    if: >-
      github.run_attempt == 1 &&
      (
        github.event_name == 'workflow_dispatch' ||
        (
          github.event_name == 'schedule' &&
          vars.OCI_MIGRATION_RECOVERY_ENABLED == 'true'
        ) ||
        (
          github.event_name == 'workflow_run' &&
          github.event.workflow_run.head_branch == 'master' &&
          github.event.workflow_run.head_repository.full_name == github.repository &&
          github.event.workflow_run.run_attempt == 1
        )
      )
    runs-on: ubuntu-latest
    timeout-minutes: 30
    environment:
      name: azure-migration-recovery
    env:
      RECOVERY_ENABLED: ${{ vars.OCI_MIGRATION_RECOVERY_ENABLED || 'false' }}
      RECOVERY_ARM_UNTIL_EPOCH: ${{ vars.OCI_MIGRATION_RECOVERY_ARM_UNTIL_EPOCH || '0' }}
    steps:
      - uses: actions/checkout@v4
        with:
          ref: master
      - uses: azure/login@v2
        with:
          creds: ${{ secrets.AZURE_MIGRATION_RECOVERY_CREDENTIALS }}
      - run: |
          git fetch origin master:refs/remotes/origin/master
          [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/master)" ]
          [ $((RECOVERY_ARM_UNTIL_EPOCH - 1)) -le 86400 ]
          az aks show --name betstan-aks
          az aks stop --name betstan-aks
YAML

  cp "$ROOT_DIR/.github/workflows/oci-live-data-rollout.yml" "$tmp_dir/"
  cp "$ROOT_DIR/.github/workflows/oci-live-betting-activate.yml" "$tmp_dir/"
  cp "$ROOT_DIR/.github/workflows/oci-live-betting-disable.yml" "$tmp_dir/"
  cp "$ROOT_DIR/.github/workflows/oci-production-rollback.yml" "$tmp_dir/"
  cp "$ROOT_DIR/.github/workflows/ghcr-package-management.yml" "$tmp_dir/"
  cp "$ROOT_DIR/.github/workflows/oci-ghcr-cache-recovery.yml" "$tmp_dir/"
  cp "$ROOT_DIR/.github/workflows/oci-restore-held-runtime.yml" "$tmp_dir/"
  cp "$ROOT_DIR/.github/workflows/oci-release.yml" "$tmp_dir/"
}

assert_pass() {
  local expected="$1"
  local actual
  actual="$(
    run_local_inventory |
      sed -n 's/^production_workflows=//p'
  )"
  [[ "$actual" == "$expected" ]] || {
    echo "expected=$expected actual=$actual" >&2
    exit 1
  }
}

assert_fail() {
  local label="$1"
  local expected_message="$2"
  local output
  if output="$(run_local_inventory 2>&1)"; then
    echo "$label unexpectedly passed: $output" >&2
    exit 1
  fi
  grep -Fq "$expected_message" <<<"$output" || {
    echo "$label failed without expected message: $output" >&2
    exit 1
  }
}

run_local_inventory() {
  if [[ -f "$local_extra_paths_file" ]]; then
    WORKFLOW_DIR="$tmp_dir" \
      WORKFLOW_INVENTORY_EXTRA_LOCAL_PATHS_FILE="$local_extra_paths_file" \
      "$INVENTORY"
  else
    WORKFLOW_DIR="$tmp_dir" "$INVENTORY"
  fi
}

pr_repo="example/repo"
pr_number="41"
pr_head_sha="1111111111111111111111111111111111111111"
pr_alt_head_sha="2222222222222222222222222222222222222222"
pr_tree_sha="3333333333333333333333333333333333333333"
pr_stub_dir="$support_dir/pr-bin"
pr_remote_root="$support_dir/pr-remote"
pr_state_dir="$support_dir/pr-state"
pr_tree_payload_file="$support_dir/pr-tree-payload.json"
pr_head_sha_after=""
pr_commit_lookup_fail="0"
pr_commit_tree_sha=""
pr_tree_truncated="0"

install_pr_gh_stub() {
  mkdir -p "$pr_stub_dir"
  cat >"$pr_stub_dir/gh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail

repo="${GH_STUB_REPO:?}"
fixture_dir="${GH_STUB_FIXTURE_DIR:?}"
state_dir="${GH_STUB_STATE_DIR:?}"
head_sha="${GH_STUB_PR_HEAD_SHA:?}"
tree_sha="${GH_STUB_TREE_SHA:?}"
tree_payload_file="${GH_STUB_TREE_PAYLOAD_FILE:-}"
mkdir -p "$state_dir"

command_name="${1:-}"
[[ -n "$command_name" ]] || {
  echo "missing gh subcommand" >&2
  exit 1
}
shift || true

case "$command_name" in
  pr)
    [[ "${1:-}" == "view" ]] || {
      echo "unsupported gh pr subcommand" >&2
      exit 1
    }
    shift
    pr_number="${1:-}"
    shift || true
    repo_arg=""
    json_fields=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --repo)
          repo_arg="$2"
          shift 2
          ;;
        --json)
          json_fields="$2"
          shift 2
          ;;
        *)
          shift
          ;;
      esac
    done
    [[ -n "$pr_number" ]] || {
      echo "missing PR number" >&2
      exit 1
    }
    [[ "$repo_arg" == "$repo" ]] || {
      echo "unexpected repo=$repo_arg" >&2
      exit 1
    }
    [[ "$json_fields" == "headRefOid" ]] || {
      echo "unsupported gh pr view fields=$json_fields" >&2
      exit 1
    }
    count_file="$state_dir/pr-view-count"
    count=0
    [[ -f "$count_file" ]] && count="$(<"$count_file")"
    count=$((count + 1))
    printf '%s' "$count" >"$count_file"
    response_head="$head_sha"
    if [[ -n "${GH_STUB_PR_HEAD_SHA_AFTER:-}" && "$count" -ge 2 ]]; then
      response_head="$GH_STUB_PR_HEAD_SHA_AFTER"
    fi
    printf '{"headRefOid":"%s"}\n' "$response_head"
    ;;
  api)
    endpoint="${1:-}"
    [[ -n "$endpoint" ]] || {
      echo "missing gh api endpoint" >&2
      exit 1
    }
    case "$endpoint" in
      "repos/$repo/git/commits/"*)
        commit_sha="${endpoint##*/}"
        [[ "$commit_sha" == "$head_sha" ]] || {
          echo "unexpected commit lookup=$endpoint" >&2
          exit 1
        }
        if [[ "${GH_STUB_COMMIT_LOOKUP_FAIL:-0}" == "1" ]]; then
          echo "simulated commit lookup failure" >&2
          exit 1
        fi
        response_commit_sha="${GH_STUB_COMMIT_RESPONSE_SHA:-$head_sha}"
        response_tree_sha="${GH_STUB_COMMIT_TREE_SHA:-$tree_sha}"
        tree_url="https://api.github.com/repos/$repo/git/trees/$response_tree_sha"
        python3 - "$response_commit_sha" "$response_tree_sha" "$tree_url" <<'PY'
import json
import sys

print(
    json.dumps(
        {
            "sha": sys.argv[1],
            "tree": {"sha": sys.argv[2], "url": sys.argv[3]},
        }
    )
)
PY
        ;;
      "repos/$repo/git/trees/"*"?recursive=1")
        requested_tree_sha="${endpoint#repos/$repo/git/trees/}"
        requested_tree_sha="${requested_tree_sha%\?recursive=1}"
        [[ "$requested_tree_sha" == "$tree_sha" ]] || {
          echo "unexpected tree lookup=$endpoint" >&2
          exit 1
        }
        python3 - "$fixture_dir" "$tree_sha" "${GH_STUB_TREE_TRUNCATED:-0}" "$tree_payload_file" <<'PY'
import json
import sys
from pathlib import Path

fixture_dir = Path(sys.argv[1])
tree_sha = sys.argv[2]
truncated = sys.argv[3] == "1"
payload_path = Path(sys.argv[4]) if sys.argv[4] else None
if payload_path and payload_path.is_file():
    entries = json.loads(payload_path.read_text(encoding="utf-8"))
else:
    workflows_dir = fixture_dir / ".github" / "workflows"
    entries = []
    for path in sorted(workflows_dir.iterdir()):
        if path.is_file():
            entries.append({"path": path.relative_to(fixture_dir).as_posix(), "type": "blob"})
print(json.dumps({"sha": tree_sha, "truncated": truncated, "tree": entries}))
PY
        ;;
      "repos/$repo/contents/"*"?ref="*)
        fetch_count_file="$state_dir/content-fetch-count"
        fetch_count=0
        [[ -f "$fetch_count_file" ]] && fetch_count="$(<"$fetch_count_file")"
        fetch_count=$((fetch_count + 1))
        printf '%s' "$fetch_count" >"$fetch_count_file"
        python3 - "$endpoint" "$repo" "$head_sha" "$fixture_dir" <<'PY'
import base64
import hashlib
import json
import sys
import urllib.parse
from pathlib import Path

endpoint = sys.argv[1]
repo = sys.argv[2]
head_sha = sys.argv[3]
fixture_dir = Path(sys.argv[4])
prefix = f"repos/{repo}/contents/"

if not endpoint.startswith(prefix) or "?ref=" not in endpoint:
    raise SystemExit(f"unexpected contents lookup={endpoint}")

path, ref = endpoint[len(prefix) :].split("?ref=", 1)
if ref != head_sha:
    raise SystemExit(f"unexpected contents ref={ref}")
path = urllib.parse.unquote(path)

workflow_path = fixture_dir / Path(path)
content = workflow_path.read_bytes()
print(
    json.dumps(
        {
            "path": path,
            "sha": hashlib.sha1(content).hexdigest(),
            "type": "file",
            "encoding": "base64",
            "content": base64.b64encode(content).decode("ascii"),
        }
    )
)
PY
        ;;
      *)
        echo "unexpected gh api endpoint=$endpoint" >&2
        exit 1
        ;;
    esac
    ;;
  *)
    echo "unsupported gh command=$command_name" >&2
    exit 1
    ;;
esac
SH
  chmod +x "$pr_stub_dir/gh"
}

reset_pr_stub_state() {
  rm -rf -- "$pr_state_dir"
  mkdir -p "$pr_state_dir"
  rm -f -- "$pr_tree_payload_file"
  pr_head_sha_after=""
  pr_commit_lookup_fail="0"
  pr_commit_tree_sha=""
  pr_tree_truncated="0"
}

prepare_pr_remote() {
  reset_pr_stub_state
  rm -rf -- "$pr_remote_root"
  mkdir -p "$pr_remote_root/.github/workflows"
  reset_fixtures
  write_complete_oci_set
  while IFS= read -r -d '' file; do
    cp "$file" "$pr_remote_root/.github/workflows/"
  done < <(
    find "$tmp_dir" -maxdepth 1 -type f \( -name '*.yml' -o -name '*.yaml' \) -print0
  )
}

run_inventory_pr() {
  env \
    PATH="$pr_stub_dir:$PATH" \
    REPO="$pr_repo" \
    PR="$pr_number" \
    EXPECTED_HEAD_SHA="$pr_head_sha" \
    GH_STUB_REPO="$pr_repo" \
    GH_STUB_FIXTURE_DIR="$pr_remote_root" \
    GH_STUB_STATE_DIR="$pr_state_dir" \
    GH_STUB_PR_HEAD_SHA="$pr_head_sha" \
    GH_STUB_PR_HEAD_SHA_AFTER="$pr_head_sha_after" \
    GH_STUB_TREE_SHA="$pr_tree_sha" \
    GH_STUB_TREE_PAYLOAD_FILE="$pr_tree_payload_file" \
    GH_STUB_COMMIT_LOOKUP_FAIL="$pr_commit_lookup_fail" \
    GH_STUB_COMMIT_TREE_SHA="$pr_commit_tree_sha" \
    GH_STUB_TREE_TRUNCATED="$pr_tree_truncated" \
    "$INVENTORY"
}

assert_pr_pass() {
  local expected="$1"
  local actual
  actual="$(
    run_inventory_pr |
      sed -n 's/^production_workflows=//p'
  )"
  [[ "$actual" == "$expected" ]] || {
    echo "expected=$expected actual=$actual" >&2
    exit 1
  }
}

assert_pr_fail() {
  local label="$1"
  local expected_message="$2"
  local output
  if output="$(run_inventory_pr 2>&1)"; then
    echo "$label unexpectedly passed: $output" >&2
    exit 1
  fi
  grep -Fq "$expected_message" <<<"$output" || {
    echo "$label failed without expected message: $output" >&2
    exit 1
  }
}

pr_content_fetch_count() {
  local count_file="$pr_state_dir/content-fetch-count"
  if [[ -f "$count_file" ]]; then
    cat "$count_file"
  else
    echo 0
  fi
}

assert_pr_no_fetches() {
  local label="$1"
  local actual
  actual="$(pr_content_fetch_count)"
  [[ "$actual" == "0" ]] || {
    echo "$label unexpectedly fetched workflow contents count=$actual" >&2
    exit 1
  }
}

assert_pr_fail_no_fetch() {
  local label="$1"
  local expected_message="$2"
  assert_pr_fail "$label" "$expected_message"
  assert_pr_no_fetches "$label"
}

write_pr_tree_payload() {
  local extras_literal="$1"
  python3 - "$pr_remote_root" "$pr_tree_payload_file" "$extras_literal" <<'PY'
import json
import sys
from pathlib import Path

remote_root = Path(sys.argv[1])
payload_path = Path(sys.argv[2])
extras_literal = sys.argv[3]
extras = json.loads(extras_literal)
if isinstance(extras, dict):
    extras = [extras]
entries = []
for path in sorted((remote_root / ".github" / "workflows").iterdir()):
    if path.is_file():
        entries.append({"path": path.relative_to(remote_root).as_posix(), "type": "blob"})
entries.extend(extras)
payload_path.write_text(json.dumps(entries), encoding="utf-8")
PY
}

write_local_extra_paths() {
  local extras_literal="$1"
  python3 - "$local_extra_paths_file" "$extras_literal" <<'PY'
import json
import sys
from pathlib import Path

payload_path = Path(sys.argv[1])
extras = json.loads(sys.argv[2])
if isinstance(extras, str):
    extras = [extras]
payload_path.write_bytes(b"".join(item.encode("utf-8") + b"\0" for item in extras))
PY
}

copy_named_workflow_fixture() {
  local destination_root="$1"
  local source_path="$2"
  local relative_path="$3"
  python3 - "$destination_root" "$source_path" "$relative_path" <<'PY'
import sys
from pathlib import Path

destination_root = Path(sys.argv[1])
source_path = Path(sys.argv[2])
target_path = destination_root / Path(sys.argv[3])
target_path.parent.mkdir(parents=True, exist_ok=True)
target_path.write_bytes(source_path.read_bytes())
PY
}

rename_named_workflow_fixture() {
  local destination_root="$1"
  local current_name="$2"
  local relative_path="$3"
  python3 - "$destination_root" "$current_name" "$relative_path" <<'PY'
import sys
from pathlib import Path

destination_root = Path(sys.argv[1])
current_path = destination_root / sys.argv[2]
target_path = destination_root / Path(sys.argv[3])
target_path.parent.mkdir(parents=True, exist_ok=True)
current_path.rename(target_path)
PY
}

write_rogue_npm_publisher() {
  local destination_root="$1"
  cat >"$destination_root/rogue-npm-publisher.yml" <<'YAML'
name: rogue-npm-publisher
on:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - env:
          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
        run: npm publish ./rogue-package.tgz
YAML
}

write_oidc_npm_mutation_workflow() {
  local destination_root="$1"
  local command="$2"
  cat >"$destination_root/rogue-npm-publisher.yml" <<'YAML'
name: rogue-npm-publisher
on:
  workflow_dispatch:
permissions:
  contents: read
  id-token: write
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
YAML
  printf '      - run: %s\n' "$command" \
    >>"$destination_root/rogue-npm-publisher.yml"
}

azure_set="common-package-publish,production-build,production-deploy,production-rollback"
full_set="common-package-publish,ghcr-package-management,oci-capacity-acquire,oci-ghcr-cache-recovery,oci-infrastructure,oci-live-betting-activate,oci-live-betting-disable,oci-live-data-rollout,oci-migrate,oci-migration-recovery,oci-production-build,oci-production-deploy,oci-production-rollback,oci-release,oci-restore-held-runtime,production-build,production-deploy,production-rollback"
install_pr_gh_stub

canonical_inventory="$(WORKFLOW_DIR="$ROOT_DIR/.github/workflows" "$INVENTORY")"
[[ "$canonical_inventory" == "production_workflows=$full_set" ]] || {
  echo "canonical inventory differs: $canonical_inventory" >&2
  exit 1
}

reset_fixtures
assert_fail "Azure-only set" "expected $full_set; found $azure_set"

reset_fixtures
write_complete_oci_set
assert_pass "$full_set"

python3 - "$tmp_dir/oci-live-data-rollout.yml" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
text = path.read_text()
resume_branch = (
    '          elif [ "$protected_operation" = "oci-live-data-resume-deploy" ]; then\n'
    '            continuation_args=(--successor-run-id "$GITHUB_RUN_ID")\n'
)
portable_expansion = '${continuation_args[@]+"${continuation_args[@]}"}'
assert text.count(resume_branch) == 1 and text.count(portable_expansion) == 1
path.write_text(text.replace(resume_branch, "").replace(portable_expansion, '"${continuation_args[@]}"'))
PY
assert_pass "$full_set"
reset_fixtures
write_complete_oci_set

ruby -rdigest -ryaml -ropen3 -rfileutils - "$tmp_dir" "$support_dir" <<'RUBY'
fixture_dir, support_dir = ARGV
workflow = YAML.load_file(File.join(fixture_dir, "oci-live-betting-disable.yml"))
steps = workflow.fetch("jobs").fetch("disable-and-drain").fetch("steps")
validation_steps = steps.select do |step|
  step["name"] == "Validate deployment image provenance"
end
abort "deployment image validation step is not unique" unless validation_steps.length == 1
script = validation_steps.first.fetch("run")

execution_root = File.join(support_dir, "live-disable-image-validation")
repository = "ghcr.io/vasilyevstan/betstan-images"
historical_producer_services = %w[
  auth bet backoffice client event gamemaster moderation resulting slip
]
current_producer_services = historical_producer_services + %w[telemetry]
historical_services = historical_producer_services.sort
current_services = current_producer_services.sort
rows_for = lambda do |services|
  services.each_with_index.map do |service, index|
    digest = "sha256:#{format("%064x", index + 1)}"
    platform_digest = "sha256:#{format("%064x", index + 101)}"
    [
      service,
      repository,
      "#{repository}@#{digest}",
      digest,
      platform_digest
    ].join("\t")
  end
end
historical_rows = rows_for.call(historical_services)
current_rows = rows_for.call(current_services)
eleven_rows = rows_for.call(current_services + %w[audit])
malformed_final_rows = current_rows.dup
malformed_final_rows[-1] =
  malformed_final_rows[-1].sub(/sha256:[0-9a-f]{64}\z/, "sha256:invalid")
duplicate_rows = current_rows.dup
duplicate_rows[-1] = duplicate_rows[-2]
unknown_rows = current_rows.dup
unknown_fields = unknown_rows[-1].split("\t")
unknown_fields[0] = "unknown"
unknown_rows[-1] = unknown_fields.join("\t")
wrong_repository_rows = current_rows.dup
wrong_repository_fields = wrong_repository_rows[0].split("\t")
wrong_repository_fields[1] = "ghcr.io/vasilyevstan/other-images"
wrong_repository_rows[0] = wrong_repository_fields.join("\t")
wrong_reference_rows = current_rows.dup
wrong_reference_fields = wrong_reference_rows[0].split("\t")
wrong_reference_fields[2] = "#{repository}@sha256:#{"f" * 64}"
wrong_reference_rows[0] = wrong_reference_fields.join("\t")
cases = {
  "current-ten-valid" =>
    [current_producer_services, current_rows, :valid, true],
  "historical-nine-valid" =>
    [historical_producer_services, historical_rows, :valid, true],
  "current-nine-wrong-generation" =>
    [current_producer_services, historical_rows, :valid, false],
  "historical-ten-wrong-generation" =>
    [historical_producer_services, current_rows, :valid, false],
  "current-eight" =>
    [current_producer_services, current_rows.first(8), :valid, false],
  "current-eleven" =>
    [current_producer_services, eleven_rows, :valid, false],
  "current-final-malformed" =>
    [current_producer_services, malformed_final_rows, :valid, false],
  "current-duplicate-service" =>
    [current_producer_services, duplicate_rows, :valid, false],
  "current-unknown-service" =>
    [current_producer_services, unknown_rows, :valid, false],
  "current-wrong-repository" =>
    [current_producer_services, wrong_repository_rows, :valid, false],
  "current-wrong-reference" =>
    [current_producer_services, wrong_reference_rows, :valid, false],
  "current-hash-mismatch" =>
    [current_producer_services, current_rows, :mismatch, false],
  "current-hash-missing" =>
    [current_producer_services, current_rows, :missing, false],
  "current-hash-duplicate" =>
    [current_producer_services, current_rows, :duplicate, false],
  "current-hash-malformed" =>
    [current_producer_services, current_rows, :malformed, false]
}

cases.each do |name, (producer_services, rows, hash_mode, expected)|
  scenario_dir = File.join(execution_root, name)
  deployment_dir = File.join(scenario_dir, "artifacts/deployment")
  producer_dir = File.join(scenario_dir, "infra/oci/scripts")
  FileUtils.mkdir_p(deployment_dir)
  FileUtils.mkdir_p(producer_dir)
  images = "#{rows.join("\n")}\n"
  File.write(File.join(deployment_dir, "images.tsv"), images)
  File.write(
    File.join(producer_dir, "build-images.sh"),
    "services=(#{producer_services.join(" ")})\n"
  )
  actual_hash = Digest::SHA256.hexdigest(images)
  hash_lines =
    case hash_mode
    when :valid
      ["image_provenance_sha256=#{actual_hash}"]
    when :mismatch
      ["image_provenance_sha256=#{"0" * 64}"]
    when :missing
      []
    when :duplicate
      [
        "image_provenance_sha256=#{actual_hash}",
        "image_provenance_sha256=#{actual_hash}"
      ]
    when :malformed
      ["image_provenance_sha256=invalid"]
    else
      abort "unknown deployment image hash mode: #{hash_mode}"
    end
  File.write(
    File.join(deployment_dir, "provenance.txt"),
    (["source_sha=#{"1" * 40}"] + hash_lines).join("\n") + "\n"
  )
  output, status = Open3.capture2e(
    "bash", "-euo", "pipefail", "-c", script,
    chdir: scenario_dir
  )
  unless status.success? == expected
    abort "deployment image validation #{name} failed (exit #{status.exitstatus}): #{output}"
  end
end
puts "live_betting_disable_image_validation_execution_tests=PASS"
RUBY

ruby -ryaml -rjson -ropen3 -rfileutils - "$ROOT_DIR" "$support_dir" <<'RUBY'
root, support = ARGV
workflow = YAML.load_file(File.join(root, ".github/workflows/common-package-publish.yml"))
step = workflow.fetch("jobs").fetch("publish").fetch("steps").find do |entry|
  entry["name"] == "Validate exact candidate in every backend"
end
script = step.fetch("run")
start = script.index("services=(")
finish = script.index("for service in", start)
abort "Common publication inventory section is missing" unless start && finish
inventory = script[start...finish]
services = %w[auth backoffice bet event gamemaster moderation resulting slip]
pin = { "dependencies" => { "@betstan/common" => "1.1.0-rc.1" } }
cases = {
  "telemetry-absent" => [nil, true],
  "telemetry-wire-only" => [{ "dependencies" => { "express" => "4.18.2" } }, true],
  "telemetry-common-consumer" => [pin, true],
  "telemetry-malformed" => ["{", false],
  "unlisted-common-consumer" => [nil, false],
}
cases.each do |name, (telemetry, expected)|
  directory = File.join(support, "common-consumers", name)
  services.each do |service|
    FileUtils.mkdir_p(File.join(directory, service))
    File.write(File.join(directory, service, "package.json"), JSON.generate(pin))
  end
  unless telemetry.nil?
    FileUtils.mkdir_p(File.join(directory, "telemetry"))
    content = telemetry.is_a?(String) ? telemetry : JSON.generate(telemetry)
    File.write(File.join(directory, "telemetry/package.json"), content)
  end
  if name == "unlisted-common-consumer"
    FileUtils.mkdir_p(File.join(directory, "another-service"))
    File.write(File.join(directory, "another-service/package.json"), JSON.generate(pin))
  end
  output, status = Open3.capture2e("bash", "-euo", "pipefail", "-c", inventory, chdir: directory)
  unless status.success? == expected
    abort "Common consumer inventory #{name} failed (exit #{status.exitstatus}): #{output}"
  end
end
puts "common_consumer_inventory_execution_tests=PASS"
RUBY

reset_fixtures
write_complete_oci_set
write_rogue_npm_publisher "$tmp_dir"
assert_fail "second local npm publisher" \
  "rogue-npm-publisher (rogue-npm-publisher.yml) must not use npm publication commands or NPM_TOKEN"

for forbidden_file in tests-telemetry.yml tests-telemetry.yaml; do
  reset_fixtures
  write_complete_oci_set
  cat >"$tmp_dir/$forbidden_file" <<'YAML'
name: harmless-name
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo inert
YAML
  assert_fail "forbidden local $forbidden_file" \
    "tests-telemetry workflow is forbidden"
done

reset_fixtures
write_complete_oci_set
cat >"$tmp_dir/TeStS-TeLeMeTrY.yml" <<'YAML'
name: harmless-name
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo inert
YAML
assert_fail "forbidden mixed-case local tests-telemetry workflow file" \
  "tests-telemetry workflow is forbidden"

reset_fixtures
write_complete_oci_set
cat >"$tmp_dir/telemetry-checks.yml" <<'YAML'
name: TeStS-TeLeMeTrY
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo inert
YAML
assert_fail "forbidden local tests-telemetry workflow name" \
  "tests-telemetry workflow is forbidden"

for mutation_command in \
  "npm pu ./rogue-package.tgz" \
  "npm pub ./rogue-package.tgz" \
  "npm unp @betstan/common@1.1.0-rc.2" \
  "npm unpub @betstan/common@1.1.0-rc.2" \
  "npm dist-tags add @betstan/common@1.1.0-rc.2 next"; do
  reset_fixtures
  write_complete_oci_set
  write_oidc_npm_mutation_workflow "$tmp_dir" "$mutation_command"
  assert_fail "OIDC-only local npm mutation: $mutation_command" \
    "rogue-npm-publisher (rogue-npm-publisher.yml) must not use npm publication commands or NPM_TOKEN"
done

reset_fixtures
write_complete_oci_set
write_oidc_npm_mutation_workflow "$tmp_dir" "npm un left-pad"
assert_pass "$full_set"

reset_fixtures
write_complete_oci_set
rm "$tmp_dir/common-package-publish.yml"
assert_fail "missing Common publisher" "expected $full_set; found"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/^  workflow_dispatch:/  push:/' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "non-dispatch Common publisher" \
  "common-package-publish must be workflow_dispatch-only"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/name: common-package-release/name: production-emergency/' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "wrong Common publisher environment" \
  "common-package-publish job publish must use reviewer-gated common-package-release"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's#actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444#actions/setup-node@v4#' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "mutable Common publisher action" \
  "common-package-publish line"

reset_fixtures
write_complete_oci_set
sed -i.bak '/--provenance/d' "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without provenance" \
  "common-package-publish must publish with --provenance"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/npm pack --json --pack-destination/a\
          npm pack --json --pack-destination "$artifact_dir"' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher with two candidate packs" \
  "common-package-publish must create exactly one lifecycle-enabled tarball"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/\[ "$SOURCE_SHA" = "$(git rev-parse origin\/master)" \]/d' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without current-master binding" \
  "common-package-publish must bind source_sha to current master"

reset_fixtures
write_complete_oci_set
sed -i.bak '/\[ "$GITHUB_SHA" = "$SOURCE_SHA" \]/d' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without final workflow-SHA binding" \
  "common-package-publish must refetch master and recheck the exact tarball immediately before publication"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/\[ "$(sha256sum "$TARBALL" | awk '"'"'{print $1}'"'"')" = \\/,+1d' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without final tarball digest fence" \
  "common-package-publish must refetch master and recheck the exact tarball immediately before publication"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/continue-on-error: true/continue-on-error: false/' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without failure evidence continuation" \
  "common-package-publish must continue to sanitized evidence capture after publication"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  "/^        if: always() && steps.candidate.outcome == 'success'$/d" \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without unconditional evidence upload" \
  "common-package-publish must upload safely available evidence after verification failure"

reset_fixtures
write_complete_oci_set
sed -i.bak '/^          npm ci$/d' "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without exact Common install" \
  "common-package-publish must install the Common lockfile exactly"

reset_fixtures
write_complete_oci_set
sed -i.bak '/^          npm run test:ci$/d' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without Common compatibility tests" \
  "common-package-publish must run the Common compatibility suite"

reset_fixtures
write_complete_oci_set
sed -i.bak '/\[ "$next_version" = "$PACKAGE_VERSION" \]/d' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without next-tag assertion" \
  "common-package-publish must prove the next dist-tag names the published version"

reset_fixtures
write_complete_oci_set
sed -i.bak '/\[ "$latest_after" = "$LATEST_BEFORE" \]/d' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without latest-tag assertion" \
  "common-package-publish must prove the latest dist-tag is unchanged"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/^            auth backoffice /            backoffice /' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without Auth consumer validation" \
  "common-package-publish must validate the candidate against every current backend"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/common-package-publish.yml" <<'PY'
import sys
from pathlib import Path

workflow = Path(sys.argv[1])
text = workflow.read_text()
start = text.index("          if [ -f telemetry/package.json ] &&")
end = text.index("            services+=(telemetry)", start)
text = text[:start] + "          if [ -f telemetry/package.json ]; then\n" + text[end:]
workflow.write_text(text)
PY
assert_fail "Common publisher treating wire-only Telemetry as a package consumer" \
  "common-package-publish must include Telemetry only when it is a Common consumer"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/cmp --silent "$CANDIDATE_TARBALL" "$registry_tarball"/d' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without registry byte comparison" \
  "common-package-publish must compare registry bytes with the reviewed tarball"

reset_fixtures
write_complete_oci_set
sed -i.bak '/\.readdirSync("\.", { withFileTypes: true })/d' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without consumer discovery" \
  "common-package-publish must discover every top-level Common consumer"

reset_fixtures
write_complete_oci_set
sed -i.bak '/\.\/node_modules\/\.bin\/tsc --noEmit/d' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without backend typechecks" \
  "common-package-publish must typecheck every backend against the candidate"

reset_fixtures
write_complete_oci_set
sed -i.bak '/npm run test:ci -- --runInBand/d' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without backend tests" \
  "common-package-publish must run every backend suite against the candidate"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/secrets.NPM_TOKEN/secrets.OTHER_TOKEN/g' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher with wrong secret" \
  "common-package-publish must receive only the NPM_TOKEN secret"

for publish_flag in "--tag next" "--access public" "--ignore-scripts"; do
  reset_fixtures
  write_complete_oci_set
  escaped_flag="${publish_flag// /\\ }"
  sed -i.bak "/$escaped_flag/d" "$tmp_dir/common-package-publish.yml"
  rm "$tmp_dir/common-package-publish.yml.bak"
  assert_fail "Common publisher without $publish_flag" \
    "common-package-publish must publish with $publish_flag"
done

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/common-package-publish.yml" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text(encoding="utf-8")
old = '''          npm publish "$TARBALL" \\
            --tag next \\
            --access public \\
            --provenance \\
            --ignore-scripts
'''
new = '''          npm publish "$TARBALL"
          # --tag next --access public --provenance --ignore-scripts
'''
if old not in text:
    raise SystemExit("publish command fixture not found")
path.write_text(text.replace(old, new, 1), encoding="utf-8")
PY
assert_fail "Common publisher with detached publication flags" \
  "common-package-publish must execute exactly one reviewed npm publish command with bound flags"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/common-package-publish.yml" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text(encoding="utf-8")
command = '''          npm publish "$TARBALL" \\
            --tag next \\
            --access public \\
            --provenance \\
            --ignore-scripts
'''
if command not in text:
    raise SystemExit("publish command fixture not found")
path.write_text(text.replace(command, command + command, 1), encoding="utf-8")
PY
assert_fail "Common publisher with a second publication command" \
  "common-package-publish must execute exactly one reviewed npm publish command with bound flags"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/^          npm publish "$TARBALL" \\/i\
          "npm" publish "$TARBALL"' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher with quoted npm executable" \
  "common-package-publish must execute exactly one reviewed npm publish command with bound flags"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/^          npm publish "$TARBALL" \\/i\
          npm --silent publish "$TARBALL"' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher with npm global option before publish" \
  "common-package-publish must execute exactly one reviewed npm publish command with bound flags"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/^          npm publish "$TARBALL" \\/i\
          npm pub "$TARBALL"' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher with npm publication alias" \
  "common-package-publish must execute exactly one reviewed npm publish command with bound flags"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/^          npm publish "$TARBALL" \\/i\
          npm pu "$TARBALL"' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher with shortest npm publication abbreviation" \
  "common-package-publish must execute exactly one reviewed npm publish command with bound flags"

for mutation_command in \
  'npm unp @betstan/common@1.1.0-rc.2' \
  'npm unpub @betstan/common@1.1.0-rc.2' \
  'npm dist-tags add @betstan/common@1.1.0-rc.2 next'; do
  reset_fixtures
  write_complete_oci_set
  sed -i.bak \
    "/^          npm publish \"\\\$TARBALL\" \\\\/i\\
          $mutation_command" \
    "$tmp_dir/common-package-publish.yml"
  rm "$tmp_dir/common-package-publish.yml.bak"
  assert_fail "Common publisher with npm mutation alias: $mutation_command" \
    "common-package-publish must not mutate package history or re-resolve dependencies"
done

reset_fixtures
write_complete_oci_set
sed -i.bak \
  "s/github.run_attempt == 1 && github.repository/github.run_attempt >= 1 \\&\\& github.repository/" \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without first-attempt job guard" \
  "common-package-publish must reject rerun attempts"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/vasilyevstan\/betstan/other\/repository/g' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher for wrong repository" \
  "common-package-publish must bind publication to the canonical repository"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/contents: read/contents: write/' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher with broad permissions" \
  "common-package-publish must set exact permissions contents=read,id-token=write"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/cancel-in-progress: false/cancel-in-progress: true/' \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher with cancelling concurrency" \
  "common-package-publish must serialize publication without cancellation"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  "/^        if: always() && steps.candidate.outcome == 'success' && steps.publish.outcome != 'skipped'$/d" \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without attempted-publish evidence path" \
  "common-package-publish must inspect every attempted publication outcome"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  "/^        if: always() && steps.registry.outcome == 'failure'$/d" \
  "$tmp_dir/common-package-publish.yml"
rm "$tmp_dir/common-package-publish.yml.bak"
assert_fail "Common publisher without terminal registry enforcement" \
  "common-package-publish must fail after retaining incomplete registry evidence"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/^      failed_deploy_run_id:/,/^        type: string$/d' \
  "$tmp_dir/oci-live-data-rollout.yml"
rm "$tmp_dir/oci-live-data-rollout.yml.bak"
assert_fail "live data rollout without failed-deploy selector" \
  "oci-live-data-rollout must expose exactly these workflow_dispatch inputs"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/^      failed_activation_run_id:/,/^        type: string$/d' \
  "$tmp_dir/oci-live-data-rollout.yml"
rm "$tmp_dir/oci-live-data-rollout.yml.bak"
assert_fail "live data rollout without failed-activation selector" \
  "oci-live-data-rollout must expose exactly these workflow_dispatch inputs"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/^      failed_activation_user_id:/,/^        type: string$/d' \
  "$tmp_dir/oci-live-data-rollout.yml"
rm "$tmp_dir/oci-live-data-rollout.yml.bak"
assert_fail "live data rollout without failed-activation user binding" \
  "oci-live-data-rollout must expose exactly these workflow_dispatch inputs"

for held_input in held_handoff_run_id held_handoff_source_sha; do
  for held_mutation in default type missing-default; do
    reset_fixtures
    write_complete_oci_set
    python3 - "$tmp_dir/oci-live-data-rollout.yml" "$held_input" "$held_mutation" <<'PY'
from pathlib import Path
import re, sys
path, name, mutation = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
text = path.read_text()
match = re.search(r"^      " + name + r":\n(?:^        .*\n)+", text, re.M)
assert match is not None
block = match.group()
if mutation == "default":
    block, count = re.subn(r"^        default:.*$", "        default: foreign", block, flags=re.M)
elif mutation == "type":
    block, count = re.subn(r"^        type: string$", "        type: boolean", block, flags=re.M)
else:
    block, count = re.subn(r"^        default:.*\n", "", block, flags=re.M)
assert count == 1
path.write_text(text[:match.start()] + block + text[match.end():])
PY
    assert_fail "live data rollout $held_input $held_mutation" \
      "oci-live-data-rollout $held_input must retain its exact neutral string default"
  done
done

for baseline_mutation in \
  artifact-name run-id destination mode-gate producer-id duplicate-producer \
  commented-validator wrong-policy result-file imported-baseline \
  published-file published-selector successor-binding resume-successor-binding \
  both-successor-bindings resume-operation unconditional-successor \
  missing-continuation-initializer resume-history-argument default-successor \
  current-plain-expansion legacy-portable-expansion unsupported-expansion \
  history-destination ignored-error native-missing native-command native-run \
  native-source native-conclusion native-workflow native-event native-manual \
  native-caller native-shadow native-extra; do
  reset_fixtures
  write_complete_oci_set
  python3 - "$tmp_dir/oci-live-data-rollout.yml" "$baseline_mutation" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
mutation = sys.argv[2]
text = path.read_text()
changes = {
    "artifact-name": (
        "name: ${{ steps.provenance_request.outputs.baseline_artifact_name }}",
        "name: oci-production-baseline-${{ inputs.failed_deploy_run_id }}-1",
    ),
    "run-id": (
        "run-id: ${{ steps.provenance_request.outputs.baseline_run_id }}",
        "run-id: ${{ inputs.failed_deploy_run_id }}",
    ),
    "destination": (
        "          path: artifacts/oci-data-baseline-before\n",
        "          path: artifacts/unverified-baseline\n",
    ),
    "mode-gate": (
        "steps.provenance_request.outputs.resume_maintenance_mode != 'pre-runtime-hold'",
        "steps.provenance_request.outputs.resume_maintenance_mode == 'pre-runtime-hold'",
    ),
    "producer-id": ("id: provenance_request", "id: other_provenance"),
    "duplicate-producer": (
        "      - name: Reject competing production activity",
        "      - id: provenance_request\n"
        "        if: inputs.phase != 'incident-restore'\n"
        "        run: echo duplicate\n"
        "      - name: Reject competing production activity",
    ),
    "commented-validator": (
        "          ./infra/oci/scripts/upstream_run_binding_stan.py validate-all",
        "          # ./infra/oci/scripts/upstream_run_binding_stan.py validate-all",
    ),
    "wrong-policy": (
        '--policy-json "$policy_json"',
        '--policy-json "$untrusted_policy"',
    ),
    "result-file": (
        '--result-json "$RUNNER_TEMP/live-data-upstream-result.json"',
        '--result-json "$RUNNER_TEMP/unbound-result.json"',
    ),
    "imported-baseline": (
        "--baseline-dir artifacts/oci-data-baseline-before",
        "--baseline-dir artifacts/unverified-baseline",
    ),
    "published-file": (
        '\n              \' "$RUNNER_TEMP/live-data-upstream-result.json" >> "$GITHUB_OUTPUT"',
        '\n              \' "$RUNNER_TEMP/unbound-result.json" >> "$GITHUB_OUTPUT"',
    ),
    "published-selector": (
        "                .[$binding] |",
        "                .prerequisite_run_id |",
    ),
    "successor-binding": (
        '              --successor-run-id "$GITHUB_RUN_ID"\n',
        '              --successor-run-id "$HELD_HANDOFF_RUN_ID"\n',
    ),
    "resume-successor-binding": (
        '            continuation_args=(--successor-run-id "$GITHUB_RUN_ID")\n',
        '            continuation_args=(--successor-run-id "$HELD_HANDOFF_RUN_ID")\n',
    ),
    "both-successor-bindings": (
        '--successor-run-id "$GITHUB_RUN_ID"',
        '--successor-run-id "$HELD_HANDOFF_RUN_ID"',
    ),
    "resume-operation": (
        'elif [ "$protected_operation" = "oci-live-data-resume-deploy" ]; then',
        'elif [ "$protected_operation" = "oci-live-data-resume-released" ]; then',
    ),
    "unconditional-successor": (
        'elif [ "$protected_operation" = "oci-live-data-resume-deploy" ]; then',
        "else",
    ),
    "missing-continuation-initializer": (
        "          continuation_args=()\n",
        "",
    ),
    "resume-history-argument": (
        'continuation_args=(--successor-run-id "$GITHUB_RUN_ID")',
        'continuation_args=(--successor-run-id "$GITHUB_RUN_ID" '
        '--held-history-file artifacts/oci-live-data-rollout/evidence/held-handoff-history.json)',
    ),
    "default-successor": (
        "          continuation_args=()\n",
        '          continuation_args=(--successor-run-id "$GITHUB_RUN_ID")\n',
    ),
    "current-plain-expansion": (
        '${continuation_args[@]+"${continuation_args[@]}"}',
        '"${continuation_args[@]}"',
    ),
    "legacy-portable-expansion": (
        '          elif [ "$protected_operation" = "oci-live-data-resume-deploy" ]; then\n'
        '            continuation_args=(--successor-run-id "$GITHUB_RUN_ID")\n',
        "",
    ),
    "unsupported-expansion": (
        '${continuation_args[@]+"${continuation_args[@]}"}',
        '${continuation_args[@]:+"${continuation_args[@]}"}',
    ),
    "history-destination": (
        "--held-history-file artifacts/oci-live-data-rollout/evidence/held-handoff-history.json",
        "--held-history-file artifacts/unverified-history.json",
    ),
    "ignored-error": (
        "        id: provenance_request\n",
        "        id: provenance_request\n        continue-on-error: true\n",
    ),
    "native-missing": (
        "              ./infra/oci/scripts/upstream_run_binding_stan.py validate-deployment",
        "              # ./infra/oci/scripts/upstream_run_binding_stan.py validate-deployment",
    ),
    "native-command": ("upstream_run_binding_stan.py validate-deployment", "upstream_run_binding_stan.py validate-all"),
    "native-run": ('--run-id "$run_id" --conclusion "$expected_conclusion"', '--run-id "$FAILED_DEPLOY_RUN_ID" --conclusion "$expected_conclusion"'),
    "native-source": ('--subject-sha "$expected_sha"', '--subject-sha "$SOURCE_SHA"'),
    "native-conclusion": ('--conclusion "$expected_conclusion"', '--conclusion success'),
    "native-workflow": ('[ "$workflow_file" = oci-production-deploy.yml ]', '[ "$workflow_file" = oci-infrastructure.yml ]'),
    "native-event": ('[ "$event" = workflow_run ]', '[ "$event" != workflow_dispatch ]'),
    "native-manual": ('[ "$event" = "$expected_event" ]', 'true'),
    "native-caller": ('oci-production-deploy.yml "$FAILED_DEPLOY_RUN_ID"', 'oci-production-deploy.yml "$PREREQUISITE_RUN_ID"'),
    "native-shadow": (
        "          validate_run \\\n            oci-production-build.yml",
        "          validate_run() { :; }\n          validate_run \\\n            oci-production-build.yml",
    ),
    "native-extra": (
        "          ./infra/oci/scripts/upstream_run_binding_stan.py validate-all",
        "          ./infra/oci/scripts/upstream_run_binding_stan.py validate-deployment --run-id 999\n"
        "          ./infra/oci/scripts/upstream_run_binding_stan.py validate-all",
    ),
}
old, new = changes[mutation]
prefix = suffix = ""
if mutation in {"commented-validator", "wrong-policy", "both-successor-bindings"} or mutation.startswith("native-"):
    start = text.index("      - name: Validate exact SHA phase and trusted upstream runs\n")
    end = text.index("\n      - name:", start + 1)
    prefix, text, suffix = text[:start], text[start:end], text[end:]
expected_count = 2 if mutation == "both-successor-bindings" else 1
assert text.count(old) == expected_count, (mutation, text.count(old))
text = text.replace(old, new, 1) if mutation == "duplicate-producer" else text.replace(old, new)
if mutation == "successor-binding":
    assert 'continuation_args=(--successor-run-id "$GITHUB_RUN_ID")' in text
elif mutation == "resume-successor-binding":
    assert '              --successor-run-id "$GITHUB_RUN_ID"\n' in text
elif mutation == "both-successor-bindings":
    assert '--successor-run-id "$GITHUB_RUN_ID"' not in text
text = prefix + text + suffix
if mutation == "wrong-policy":
    text += '\n# --policy-json "$policy_json"\n'
path.write_text(text)
PY
  assert_fail "live data baseline binding mutation $baseline_mutation" \
    "oci-live-data-rollout is missing failed-deploy rollback baseline binding"
done

reset_fixtures
write_complete_oci_set
sed -i.bak \
  '/^      resume_recovery_run_id:/,/^        type: string$/d' \
  "$tmp_dir/oci-ghcr-cache-recovery.yml"
rm "$tmp_dir/oci-ghcr-cache-recovery.yml.bak"
assert_fail "cache recovery without resume selector" \
  "oci-ghcr-cache-recovery must expose exactly these workflow_dispatch inputs"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's/Upload immutable pre-rebind plan before rollout/Upload transition plan after rollout/' \
  "$tmp_dir/oci-ghcr-cache-recovery.yml"
rm "$tmp_dir/oci-ghcr-cache-recovery.yml.bak"
assert_fail "cache recovery without pre-mutation plan upload" \
  "oci-ghcr-cache-recovery is missing pre-mutation plan persistence"

reset_fixtures
write_complete_oci_set
cat > "$tmp_dir/safe space.yml" <<'YAML'
name: safe space
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo safe-space
YAML
cat > "$tmp_dir/safe+plus.yml" <<'YAML'
name: safe-plus
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo safe-plus
YAML
cat > "$tmp_dir/safe,comma.yaml" <<'YAML'
name: safe-comma
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo safe-comma
YAML
assert_pass "$full_set"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" 'Twin.yml'
write_local_extra_paths '[".github/workflows/twin.yml"]'
assert_fail "local workflow case-only collision" "local workflow directory contained a normalization collision"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" <<'PY'
from pathlib import Path
import sys

destination = Path(sys.argv[1]) / "caf\u00e9.yml"
destination.write_bytes(Path(sys.argv[2]).read_bytes())
PY
write_local_extra_paths '[".github/workflows/cafe\u0301.yml"]'
assert_fail "local workflow Unicode normalization collision" "local workflow directory contained a normalization collision"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" $'rogue\nworkflow.yml'
assert_fail "local workflow newline injection" "local workflow directory contained an unsafe path"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" $'rogue\rworkflow.yml'
assert_fail "local workflow carriage return injection" "local workflow directory contained an unsafe path"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" $'rogue\tworkflow.yml'
assert_fail "local workflow tab injection" "local workflow directory contained an unsafe path"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" $'rogue\x7fworkflow.yml'
assert_fail "local workflow DEL injection" "local workflow directory contained an unsafe path"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" $'rogue\u2028workflow.yml'
assert_fail "local workflow Unicode line separator injection" "local workflow directory contained an unsafe path"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" $'rogue\u2029workflow.yml'
assert_fail "local workflow Unicode paragraph separator injection" "local workflow directory contained an unsafe path"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" 'rogue\workflow.yml'
assert_fail "local workflow backslash path" "local workflow directory contained an unsafe path"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" 'rogue%2Fworkflow.yml'
assert_fail "local workflow percent-encoded separator" "local workflow directory contained an unsafe path"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" 'rogue%0Aworkflow.yml'
assert_fail "local workflow percent-encoded control" "local workflow directory contained an unsafe path"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" '%70roduction-build.yml'
assert_fail "local workflow percent-encoded colliding filename" "local workflow directory contained an unsafe path"

reset_fixtures
write_complete_oci_set
copy_named_workflow_fixture "$tmp_dir" "$ROOT_DIR/.github/workflows/production-build.yml" 'nested/rogue.yml'
assert_fail "local workflow nested path" "local workflow directory contained an unsafe path"

reset_fixtures
write_complete_oci_set
rm "$tmp_dir/oci-migrate.yml"
assert_fail "partial OCI set" "expected $full_set; found"

reset_fixtures
write_complete_oci_set
rm "$tmp_dir/oci-migration-recovery.yml"
assert_fail "partial OCI set without migration recovery" "expected $full_set; found"

reset_fixtures
write_complete_oci_set
rm "$tmp_dir/oci-capacity-acquire.yml"
assert_fail "partial OCI set without capacity acquisition" "expected $full_set; found"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/name: oci-infrastructure/name: oci-platform/' "$tmp_dir/oci-infrastructure.yml"
rm "$tmp_dir/oci-infrastructure.yml.bak"
assert_fail "renamed OCI identity" "oci-platform"

reset_fixtures
cat > "$tmp_dir/rogue-production.yml" <<'YAML'
name: rogue-production
on:
  push:
    branches: [master]
jobs:
  mutate:
    runs-on: ubuntu-latest
    environment: production-emergency
    steps:
      - run: echo unsafe
YAML
assert_fail "unexpected production workflow" "rogue-production"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/production-rollback.yml" <<'PY'
from pathlib import Path
path = Path(__import__("sys").argv[1])
text = path.read_text()
path.write_text(text.replace("on:\n  workflow_dispatch:", "on:\n  push:\n    branches: [master]\n  workflow_dispatch:", 1))
PY
assert_fail "automatic production rollback" "production-rollback must be workflow_dispatch-only"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/actions: read/actions: write/' "$tmp_dir/production-rollback.yml"
rm "$tmp_dir/production-rollback.yml.bak"
assert_fail "production rollback with write permissions" \
  "production-rollback must set exact permissions actions=read,contents=read"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's#actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09#actions/checkout@v4#' \
  "$tmp_dir/production-rollback.yml"
rm "$tmp_dir/production-rollback.yml.bak"
assert_fail "floating production rollback action ref" \
  "must pin actions/checkout to a full 40-character lowercase hex commit SHA"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's#azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906#azure/login@a457da9ea143d694b1b9c7c869ebb04ebe844ef5#' \
  "$tmp_dir/production-rollback.yml"
rm "$tmp_dir/production-rollback.yml.bak"
assert_fail "retired Azure login pin" \
  "must pin azure/login to a641126d1b8aa4d1fa005f4f92df94a3a4c4c906"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's#azure/aks-set-context@60623acbdcbbdcf799ad50a1adf8703874339f8b#azure/aks-set-context@c7eb093e5a5d47caa333f64974d5fd1cd4bf069d#' \
  "$tmp_dir/production-rollback.yml"
rm "$tmp_dir/production-rollback.yml.bak"
assert_fail "retired AKS context pin" \
  "must pin azure/aks-set-context to 60623acbdcbbdcf799ad50a1adf8703874339f8b"

reset_fixtures
write_complete_oci_set
sed -i.bak '/\[ "\$GITHUB_REF_NAME" = "master" \]/d' "$tmp_dir/production-rollback.yml"
rm "$tmp_dir/production-rollback.yml.bak"
assert_fail "production rollback without master guard" \
  "production-rollback must reject non-master dispatches"

reset_fixtures
write_complete_oci_set
sed -i.bak '/BASELINE_ARTIFACT_NAME/d' "$tmp_dir/production-rollback.yml"
rm "$tmp_dir/production-rollback.yml.bak"
assert_fail "production rollback without artifact provenance binding" \
  "production-rollback must bind rollback provenance to the exact baseline artifact"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/oci-production-rollback.yml" <<'PY'
from pathlib import Path
path = Path(__import__("sys").argv[1])
text = path.read_text()
path.write_text(text.replace("on:\n  workflow_dispatch:", "on:\n  workflow_run:\n    workflows: [oci-production-build]\n    types: [completed]\n  workflow_dispatch:", 1))
PY
assert_fail "automatic OCI rollback" "oci-production-rollback must be workflow_dispatch-only"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's#actions/download-artifact@37930b1c2abaa49bbe596cd826c3c89aef350131#actions/download-artifact@v4#' \
  "$tmp_dir/oci-production-rollback.yml"
rm "$tmp_dir/oci-production-rollback.yml.bak"
assert_fail "floating OCI rollback action ref" \
  "must pin actions/download-artifact to a full 40-character lowercase hex commit SHA"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/contents: read/contents: write/' "$tmp_dir/oci-production-rollback.yml"
rm "$tmp_dir/oci-production-rollback.yml.bak"
assert_fail "OCI rollback with write permissions" \
  "oci-production-rollback must set exact permissions actions=read,contents=read"

reset_fixtures
write_complete_oci_set
sed -i.bak '/\[ "\$GITHUB_REF_NAME" = "master" \]/d' "$tmp_dir/oci-production-rollback.yml"
rm "$tmp_dir/oci-production-rollback.yml.bak"
assert_fail "OCI rollback without master guard" \
  "oci-production-rollback must reject non-master dispatches"

reset_fixtures
write_complete_oci_set
sed -i.bak 's#actions/runs/\$INFRASTRUCTURE_RUN_ID/attempts/1#actions/runs/\$INFRASTRUCTURE_RUN_ID#' \
  "$tmp_dir/oci-production-rollback.yml"
rm "$tmp_dir/oci-production-rollback.yml.bak"
assert_fail "OCI rollback without immutable infrastructure provenance" \
  "oci-production-rollback must inspect the immutable first-attempt infrastructure provenance"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's/partial_rollback_run_id:/disabled_partial_rollback_run_id:/' \
  "$tmp_dir/oci-production-rollback.yml"
rm "$tmp_dir/oci-production-rollback.yml.bak"
assert_fail "OCI rollback without partial recovery input" \
  "oci-production-rollback must expose exactly these workflow_dispatch inputs"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's/pre_recovery_build_run_id:/disabled_pre_recovery_build_run_id:/' \
  "$tmp_dir/oci-production-rollback.yml"
rm "$tmp_dir/oci-production-rollback.yml.bak"
assert_fail "OCI rollback without pre-recovery build input" \
  "oci-production-rollback must expose exactly these workflow_dispatch inputs"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's#recover-partial-rollback-stan.sh#disabled-partial-rollback-operator.sh#' \
  "$tmp_dir/oci-production-rollback.yml"
rm "$tmp_dir/oci-production-rollback.yml.bak"
assert_fail "OCI rollback without partial recovery operator" \
  "oci-production-rollback must call the reviewed partial rollback recovery operator"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/oci-production-deploy.yml" <<'PY'
from pathlib import Path
path = Path(__import__("sys").argv[1])
text = path.read_text()
path.write_text(text.replace("on:\n  workflow_dispatch:", "on:\n  push:\n    branches: [master]\n  workflow_dispatch:"))
PY
assert_fail "automatic OCI deployment" "oci-production-deploy must be workflow_dispatch-only"

reset_fixtures
write_complete_oci_set
cp "$ROOT_DIR/.github/workflows/oci-production-deploy.yml" "$tmp_dir/"
assert_pass "$full_set"

for native_mutation in \
  trigger extra-trigger missing-resolver resolver-event resolver-phase \
  resolver-repository resolver-permissions resolver-credentials resolver-call \
  resolver-parent resolver-event-file resolver-extra resolver-manual \
  source-input data-input dispatch-inputs deploy-dependency public-dependency \
  public-checkout shadow-input; do
  reset_fixtures
  write_complete_oci_set
  cp "$ROOT_DIR/.github/workflows/oci-production-deploy.yml" "$tmp_dir/"
  python3 - "$tmp_dir/oci-production-deploy.yml" "$native_mutation" <<'PY'
from pathlib import Path
import sys

path, mutation = Path(sys.argv[1]), sys.argv[2]
text = path.read_text()
start, end = text.index("  resolve:\n"), text.index("  deploy:\n")
if mutation == "missing-resolver":
    text = text[:start] + text[end:]
else:
    changes = {
        "trigger": ("workflows: [oci-live-data-rollout]", "workflows: [oci-infrastructure]"),
        "extra-trigger": ("\non:\n", "\non:\n  push:\n    branches: [master]\n"),
        "resolver-event": ("github.event.workflow_run.event == 'workflow_dispatch'", "github.event.workflow_run.event != 'push'"),
        "resolver-phase": ("oci-live-data apply-slip-index {0}", "oci-live-data apply-backfills {0}"),
        "resolver-repository": ("github.event.workflow_run.head_repository.full_name == github.repository", "true"),
        "resolver-permissions": ("actions: read", "actions: write"),
        "resolver-credentials": ("persist-credentials: false", "persist-credentials: true"),
        "resolver-call": ("upstream_run_binding_stan.py resolve-deploy", "upstream_run_binding_stan.py validate-deployment"),
        "resolver-parent": ('--upstream-run-id "$UPSTREAM_RUN_ID"', '--upstream-run-id "$GITHUB_RUN_ID"'),
        "resolver-event-file": ('--event-file "$GITHUB_EVENT_PATH"', "--event-file unbound.json"),
        "resolver-extra": (
            "          set -euo pipefail\n",
            "          set -euo pipefail\n          ./infra/oci/scripts/upstream_run_binding_stan.py resolve-deploy --upstream-run-id 999\n",
        ),
        "resolver-manual": ('resolved="$(jq -ce . <<<"$DISPATCH_INPUTS")"', 'resolved="{}"'),
        "source-input": ("SOURCE_SHA: ${{ fromJSON(needs.resolve.outputs.deploy_inputs).approved_sha }}", "SOURCE_SHA: ${{ github.sha }}"),
        "data-input": ("DATA_RUN_ID: ${{ fromJSON(needs.resolve.outputs.deploy_inputs).data_run_id }}", "DATA_RUN_ID: ${{ inputs.data_run_id }}"),
        "dispatch-inputs": ("DISPATCH_INPUTS: ${{ needs.resolve.outputs.deploy_inputs }}", "DISPATCH_INPUTS: ${{ toJSON(inputs) }}"),
        "deploy-dependency": ("    needs: resolve\n", "    needs: []\n"),
        "public-dependency": ("    needs: [resolve, deploy]\n", "    needs: deploy\n"),
        "public-checkout": ("ref: ${{ fromJSON(needs.resolve.outputs.deploy_inputs).approved_sha }}", "ref: ${{ github.sha }}"),
        "shadow-input": (
            "      - name: Validate exact SHA and trusted upstream runs\n        env:\n",
            "      - name: Validate exact SHA and trusted upstream runs\n        env:\n          SOURCE_SHA: unbound\n",
        ),
    }
    prefix = suffix = ""
    if mutation.startswith("resolver-"):
        prefix, text, suffix = text[:start], text[start:end], text[end:]
    elif mutation == "source-input":
        public = text.index("  public-validate:\n")
        prefix, text, suffix = text[:end], text[end:public], text[public:]
    before, after = changes[mutation]
    assert text.count(before) == 1, (mutation, text.count(before))
    text = prefix + text.replace(before, after) + suffix
path.write_text(text)
PY
  assert_fail "qualified native deployment mutation $native_mutation" \
    "oci-production-deploy native deploy binding is invalid"
done

reset_fixtures
write_complete_oci_set
sed -i.bak 's/:${{ inputs.approved_sha }}/:latest/' "$tmp_dir/oci-production-deploy.yml"
rm "$tmp_dir/oci-production-deploy.yml.bak"
assert_fail "mutable OCI image" "must not use a mutable latest image tag"

reset_fixtures
write_complete_oci_set
sed -i.bak '/GITHUB_REF_NAME/d' "$tmp_dir/oci-infrastructure.yml"
rm "$tmp_dir/oci-infrastructure.yml.bak"
assert_fail "non-master OCI dispatch" "must reject non-master dispatches"

reset_fixtures
write_complete_oci_set
cp "$ROOT_DIR/.github/workflows/oci-infrastructure.yml" "$tmp_dir/oci-infrastructure.yml"
assert_pass "$full_set"
sed -i.bak 's/CONTROL_SHA: ${{ github.sha }}/CONTROL_SHA: ${{ inputs.approved_sha }}/' \
  "$tmp_dir/oci-infrastructure.yml"
rm "$tmp_dir/oci-infrastructure.yml.bak"
assert_fail "historical checkout masquerading as current disk control" \
  "disk observation must separate current control from baseline"

reset_fixtures
write_complete_oci_set
cp "$ROOT_DIR/.github/workflows/oci-infrastructure.yml" "$tmp_dir/oci-infrastructure.yml"
sed -i.bak 's#./infra/oci/scripts/bind-infrastructure-prerequisites-stan.sh#echo missing-binder#g' \
  "$tmp_dir/oci-infrastructure.yml"
rm "$tmp_dir/oci-infrastructure.yml.bak"
assert_fail "disk observation without repeated authority binding" \
  "disk observation must revalidate control around owned access"

reset_fixtures
write_complete_oci_set
cp "$ROOT_DIR/.github/workflows/oci-infrastructure.yml" "$tmp_dir/oci-infrastructure.yml"
sed -i.bak 's/ref: ${{ inputs.approved_sha }}/ref: ${{ github.sha }}/g' \
  "$tmp_dir/oci-infrastructure.yml"
rm "$tmp_dir/oci-infrastructure.yml.bak"
assert_fail "control exception outside disk observation" "must check out inputs.approved_sha"

reset_fixtures
write_complete_oci_set
sed -i.bak '/environment:/,+1d' "$tmp_dir/oci-migrate.yml"
rm "$tmp_dir/oci-migrate.yml.bak"
assert_fail "missing protected environment" "must use reviewer-gated oci-migration"

reset_fixtures
write_complete_oci_set
sed -i.bak '/environment:/,+1d' "$tmp_dir/oci-migration-recovery.yml"
rm "$tmp_dir/oci-migration-recovery.yml.bak"
assert_fail "missing recovery protected environment" \
  "must use reviewer-gated azure-migration-recovery"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's/AZURE_MIGRATION_RECOVERY_CREDENTIALS/OCI_MIGRATION_AZURE_CREDENTIALS/' \
  "$tmp_dir/oci-migration-recovery.yml"
rm "$tmp_dir/oci-migration-recovery.yml.bak"
assert_fail "recovery with broad migration credential" \
  "must use the dedicated Azure stop-only credential"

reset_fixtures
write_complete_oci_set
sed -i.bak '/az aks stop/i\
          az aks start --name betstan-aks' "$tmp_dir/oci-migration-recovery.yml"
rm "$tmp_dir/oci-migration-recovery.yml.bak"
assert_fail "recovery with Azure start permission" \
  "must never start, create, resize, or delete Azure compute"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  "s/vars.OCI_MIGRATION_RECOVERY_ENABLED == 'true'/true/" \
  "$tmp_dir/oci-migration-recovery.yml"
rm "$tmp_dir/oci-migration-recovery.yml.bak"
assert_fail "recovery schedule without activation guard" \
  "schedule must retain the explicit false-by-default activation guard"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/86400/172800/' "$tmp_dir/oci-migration-recovery.yml"
rm "$tmp_dir/oci-migration-recovery.yml.bak"
assert_fail "recovery schedule with unbounded arm deadline" \
  "schedule arm deadline must be bounded to one day"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/github.event.workflow_run.head_sha/github.sha/g' "$tmp_dir/oci-production-build.yml"
rm "$tmp_dir/oci-production-build.yml.bak"
assert_fail "downstream workflow SHA" "must use the upstream workflow_run head SHA"

reset_fixtures
write_complete_oci_set
sed -i.bak '/github.run_attempt == 1/d' "$tmp_dir/oci-infrastructure.yml"
rm "$tmp_dir/oci-infrastructure.yml.bak"
assert_fail "missing run-attempt guard" "must reject rerun attempts"

reset_fixtures
write_complete_oci_set
sed -i.bak '/github.run_attempt == 1/d' "$tmp_dir/oci-capacity-acquire.yml"
rm "$tmp_dir/oci-capacity-acquire.yml.bak"
assert_fail "missing capacity run-attempt guard" "must reject rerun attempts"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/oci-capacity-acquire.yml" <<'PY'
from pathlib import Path
path = Path(__import__("sys").argv[1])
text = path.read_text()
start = text.index("  workflow_dispatch:\n")
end = text.index("jobs:\n", start)
path.write_text(text[:start] + text[end:])
PY
assert_fail "schedule-only capacity workflow" "must have schedule and workflow_dispatch only"

reset_fixtures
write_complete_oci_set
sed -i.bak '/required: true/d' "$tmp_dir/oci-capacity-acquire.yml"
rm "$tmp_dir/oci-capacity-acquire.yml.bak"
assert_fail "optional manual capacity SHA" "must require the approved_sha dispatch input"

reset_fixtures
write_complete_oci_set
sed -i.bak "s/vars.OCI_CAPACITY_CATCHER_ENABLED == 'true'/true/" \
  "$tmp_dir/oci-capacity-acquire.yml"
rm "$tmp_dir/oci-capacity-acquire.yml.bak"
assert_fail "capacity workflow without kill switch" "schedule must retain the explicit activation kill switch"

reset_fixtures
write_complete_oci_set
sed -i.bak "s/ || github.event_name == 'workflow_dispatch'//" \
  "$tmp_dir/oci-capacity-acquire.yml"
rm "$tmp_dir/oci-capacity-acquire.yml.bak"
assert_fail "capacity workflow without manual bypass" \
  "must permit an audited manual attempt independently of scheduling"

reset_fixtures
write_complete_oci_set
sed -i.bak 's#\*/5 \* \* \* \*#*/10 * * * *#' "$tmp_dir/oci-capacity-acquire.yml"
rm "$tmp_dir/oci-capacity-acquire.yml.bak"
assert_fail "capacity workflow with unreviewed cadence" "must use the reviewed five-minute schedule"

reset_fixtures
write_complete_oci_set
sed -i.bak '/GITHUB_REF_NAME/d' "$tmp_dir/oci-capacity-acquire.yml"
rm "$tmp_dir/oci-capacity-acquire.yml.bak"
assert_fail "non-master capacity workflow" "must reject non-master executions"

reset_fixtures
write_complete_oci_set
sed -i.bak '/ref:.*inputs.approved_sha/d' "$tmp_dir/oci-infrastructure.yml"
rm "$tmp_dir/oci-infrastructure.yml.bak"
assert_fail "missing exact-SHA checkout" "must check out inputs.approved_sha"

reset_fixtures
write_complete_oci_set
sed -i.bak '/terraform apply/i\
          echo "${{ secrets.AZURE_CREDENTIALS }}"' "$tmp_dir/oci-infrastructure.yml"
rm "$tmp_dir/oci-infrastructure.yml.bak"
assert_fail "Azure credentials outside migration" "must not receive Azure credentials"

reset_fixtures
write_complete_oci_set
sed -i.bak '/terraform apply/i\
          echo "${{ secrets[\"AZURE_CREDENTIALS\"] }}"' "$tmp_dir/oci-infrastructure.yml"
rm "$tmp_dir/oci-infrastructure.yml.bak"
assert_fail "bracketed Azure credentials outside migration" "must not receive Azure credentials"

reset_fixtures
write_complete_oci_set
sed -i.bak '/terraform apply/i\
          echo "${{ secrets[env.RUNTIME_SECRET_NAME] }}"' "$tmp_dir/oci-infrastructure.yml"
rm "$tmp_dir/oci-infrastructure.yml.bak"
assert_fail "dynamic secret lookup outside migration" "must not use dynamic secret contexts"

reset_fixtures
write_complete_oci_set
sed -i.bak '/terraform apply/i\
          echo "${{ secrets[\"OCI_CLI_USER\"] }}"' "$tmp_dir/oci-infrastructure.yml"
rm "$tmp_dir/oci-infrastructure.yml.bak"
assert_pass "$full_set"

reset_fixtures
write_complete_oci_set
sed -i.bak "/steps.accepted.outcome != 'success'/d" \
  "$tmp_dir/oci-live-betting-activate.yml"
rm "$tmp_dir/oci-live-betting-activate.yml.bak"
assert_fail \
  "activation without automatic disable" \
  "is missing failure-triggered disable gate"

reset_fixtures
write_complete_oci_set
sed -i.bak 's#node dist/scripts/SetUserRole.js#node missing/SetUserRole.js#g' \
  "$tmp_dir/oci-live-betting-activate.yml"
rm "$tmp_dir/oci-live-betting-activate.yml.bak"
assert_fail \
  "activation without compiled role operator" \
  "is missing compiled reusable administrator operator"

reset_fixtures
write_complete_oci_set
sed -i.bak 's#LIVE_ACCEPTANCE_USERNAME: betstan-e2e-protected-v2#LIVE_ACCEPTANCE_USERNAME: live-e2e-${GITHUB_RUN_ID}#' \
  "$tmp_dir/oci-live-betting-activate.yml"
rm "$tmp_dir/oci-live-betting-activate.yml.bak"
assert_fail \
  "activation without dedicated reusable account" \
  "is missing dedicated reusable validation account"

reset_fixtures
write_complete_oci_set
sed -i.bak '/secrets.LIVE_ACCEPTANCE_PASSWORD/d' \
  "$tmp_dir/oci-live-betting-activate.yml"
rm "$tmp_dir/oci-live-betting-activate.yml.bak"
assert_fail \
  "activation without protected reusable credential" \
  "is missing protected reusable-account credential"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/oci-live-betting-activate.yml" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text()
binding = "LIVE_ACCEPTANCE_PASSWORD: ${{ secrets.LIVE_ACCEPTANCE_PASSWORD }}"
replacement = "LIVE_ACCEPTANCE_PASSWORD" + ": omitted"
path.write_text(text.replace(binding, replacement, 1))
PY
assert_fail \
  "activation with incomplete credential scoping" \
  "must scope the protected reusable-account credential to four exact steps"

reset_fixtures
write_complete_oci_set
sed -i.bak '/cleanup-live-acceptance-slips-stan.sh/a\
              node dist/scripts/DeleteUser.js' \
  "$tmp_dir/oci-live-betting-activate.yml"
rm "$tmp_dir/oci-live-betting-activate.yml.bak"
assert_fail \
  "activation deleting reusable account" \
  "must retain the reusable validation account"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/oci-live-betting-activate.yml" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text()
needle = "run: ./infra/oci/scripts/revalidate-live-activation-stan.sh"
path.write_text(text.replace(needle, "run: echo skipped-revalidation", 1))
PY
assert_fail \
  "activation with only two release revalidations" \
  "must revalidate before mutation, acceptance, and permanent activation"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/expected_count=10/expected_count=9/' \
  "$tmp_dir/oci-live-betting-disable.yml"
rm "$tmp_dir/oci-live-betting-disable.yml.bak"
assert_fail \
  "disable with current generation downgraded to nine images" \
  "must enforce exact generation-bound deployment image validation"

reset_fixtures
write_complete_oci_set
sed -i.bak 's/" = "$expected_count" ]/" -ge "$expected_count" ]/' \
  "$tmp_dir/oci-live-betting-disable.yml"
rm "$tmp_dir/oci-live-betting-disable.yml.bak"
assert_fail \
  "disable with permissive minimum image count" \
  "must enforce exact generation-bound deployment image validation"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's/END { if (NR != expected_count) exit 1 }/END { exit NR == expected_count ? 0 : 1 }/' \
  "$tmp_dir/oci-live-betting-disable.yml"
rm "$tmp_dir/oci-live-betting-disable.yml.bak"
assert_fail \
  "disable with legacy terminal AWK exit" \
  "must enforce exact generation-bound deployment image validation"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/oci-live-betting-disable.yml" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text()
needle = "\n          ' \"$images\"\n"
if text.count(needle) != 1:
    raise SystemExit("disable image validator invocation is not unique")
path.write_text(text.replace(needle, f"{needle.rstrip()} || true\n", 1))
PY
assert_fail \
  "disable with suppressed image validation failure" \
  "must enforce exact generation-bound deployment image validation"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/oci-live-betting-disable.yml" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text()
start = text.index('          [ "$(wc -l < "$images"')
end_marker = "          ' \"$images\"\n"
end = text.index(end_marker, start) + len(end_marker)
block = text[start:end]
path.write_text(
    text[:start]
    + "          {\n"
    + block
    + '          } || echo "image validation failed"\n'
    + text[end:]
)
PY
assert_fail \
  "disable with grouped image validation suppression" \
  "must enforce exact generation-bound deployment image validation"

reset_fixtures
write_complete_oci_set
sed -i.bak '/\$5 !~/d' \
  "$tmp_dir/oci-live-betting-disable.yml"
rm "$tmp_dir/oci-live-betting-disable.yml.bak"
assert_fail \
  "disable without final row digest guard" \
  "must enforce exact generation-bound deployment image validation"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/oci-live-betting-disable.yml" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text()
needle = "      - name: Validate deployment image provenance\n        run: |\n"
if text.count(needle) != 1:
    raise SystemExit("disable image validation step is not unique")
path.write_text(
    text.replace(
        needle,
        "      - name: Validate deployment image provenance\n"
        "        if: ${{ false }}\n"
        "        run: |\n",
        1,
    )
)
PY
assert_fail \
  "disable with skipped image validation step" \
  "must enforce exact generation-bound deployment image validation"

reset_fixtures
write_complete_oci_set
python3 - "$tmp_dir/oci-live-betting-disable.yml" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text()
needle = "      - name: Validate deployment image provenance\n        run: |\n"
if text.count(needle) != 1:
    raise SystemExit("disable image validation step is not unique")
path.write_text(
    text.replace(
        needle,
        "      - name: Validate deployment image provenance\n"
        "        continue-on-error: true\n"
        "        run: |\n",
        1,
    )
)
PY
assert_fail \
  "disable with ignored image validation failure" \
  "must enforce exact generation-bound deployment image validation"

reset_fixtures
write_complete_oci_set
sed -i.bak '/MODE=rollback-drain/d' \
  "$tmp_dir/oci-live-betting-disable.yml"
rm "$tmp_dir/oci-live-betting-disable.yml.bak"
assert_fail \
  "disable without drain gate" \
  "is missing live-aware drain gate"

reset_fixtures
write_complete_oci_set
sed -i.bak "/steps.disable.outcome != 'success'/d" \
  "$tmp_dir/oci-live-betting-disable.yml"
rm "$tmp_dir/oci-live-betting-disable.yml.bak"
assert_fail \
  "disable without final dark reassertion" \
  "is missing workflow-level dark reassertion"

reset_fixtures
write_complete_oci_set
sed -i.bak \
  's#actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444#actions/setup-node@v4#' \
  "$tmp_dir/oci-live-betting-activate.yml"
rm "$tmp_dir/oci-live-betting-activate.yml.bak"
assert_fail \
  "activation with mutable action" \
  "must pin actions/setup-node to a full 40-character lowercase hex commit SHA"

reset_fixtures
write_complete_oci_set
sed -i.bak '/infrastructure_provenance_sha256=%s/d' \
  "$tmp_dir/oci-production-deploy.yml"
rm "$tmp_dir/oci-production-deploy.yml.bak"
assert_fail \
  "deployment without infrastructure artifact binding" \
  "is missing infrastructure artifact digest binding"

reset_fixtures
write_complete_oci_set
sed -i.bak '/\.github\/workflows\/oci-production-rollback\.yml/d' \
  "$tmp_dir/oci-production-deploy.yml"
rm "$tmp_dir/oci-production-deploy.yml.bak"
assert_fail \
  "deployment without partial recovery workflow binding" \
  "is missing partial-recovery workflow binding"

reset_fixtures
write_complete_oci_set
sed -i.bak '/oci-production-rollback-${BASELINE_RECOVERY_RUN_ID}-1/d' \
  "$tmp_dir/oci-production-deploy.yml"
rm "$tmp_dir/oci-production-deploy.yml.bak"
assert_fail \
  "deployment without partial recovery artifact binding" \
  "is missing partial-recovery artifact binding"

reset_fixtures
write_complete_oci_set
sed -i.bak '/validate-rollback-baseline-stan.sh/d' \
  "$tmp_dir/oci-production-deploy.yml"
rm "$tmp_dir/oci-production-deploy.yml.bak"
assert_fail \
  "deployment without executable rollback baseline validation" \
  "is missing executable pre-deploy rollback validation"

reset_fixtures
write_complete_oci_set
sed -i.bak '/runtime_fingerprint/d' \
  "$tmp_dir/oci-live-betting-disable.yml"
rm "$tmp_dir/oci-live-betting-disable.yml.bak"
assert_fail \
  "disable without runtime identity binding" \
  "is missing deployment-to-infrastructure runtime binding"

reset_fixtures
write_complete_oci_set
cat >"$tmp_dir/_azure-bridge.yml" <<'YAML'
name: azure-bridge
on:
  workflow_call:
jobs:
  leak:
    runs-on: ubuntu-latest
    steps:
      - run: echo "${{ secrets.AZURE_CREDENTIALS }}"
YAML
python3 - "$tmp_dir/oci-production-build.yml" <<'PY'
from pathlib import Path
path = Path(__import__("sys").argv[1])
text = path.read_text()
path.write_text(text.replace(
    "jobs:\n",
    "jobs:\n  bridge:\n    uses: ./.github/workflows/_azure-bridge.yml\n    secrets: inherit\n",
    1,
))
PY
assert_fail "reusable workflow from governed OCI job" "must not call a reusable workflow"

prepare_pr_remote
assert_pr_pass "$full_set"

legacy_inventory="$(mktemp "$ROOT_DIR/infra/azure/agents/.workflow-inventory-argv.XXXXXX")"
python3 - "$INVENTORY" "$legacy_inventory" <<'PY'
from pathlib import Path
import sys

source = Path(sys.argv[1]).read_text()
reader = 'json.load(open(3, encoding="utf-8"))'
for name, invocation, original, index in (
    ("read_pr_head_sha", 'python3 - 3<<<"$json"', 'python3 - "$json"', 1),
    ("resolve_pr_head_tree_sha", 'python3 - "$commit_sha" 3<<<"$json"',
     'python3 - "$commit_sha" "$json"', 2),
    ("list_pr_workflow_paths", 'python3 - "$tree_sha" 3<<<"$json"',
     'python3 - "$tree_sha" "$json"', 2),
    ("download_pr_workflow_file", 'python3 - "$path" "$output" 3<<<"$json"',
     'python3 - "$path" "$output" "$json"', 3),
):
    start = source.index(f"{name}() {{")
    end = source.index("\n}\n", start) + 2
    body = source[start:end]
    if body.count(invocation) != 1 or body.count(reader) != 1:
        raise SystemExit(f"original argv transport fixture differs in {name}")
    body = body.replace(invocation, original).replace(reader, f"json.loads(sys.argv[{index}])")
    source = source[:start] + body + source[end:]
Path(sys.argv[2]).write_text(source, encoding="utf-8")
PY
chmod 700 "$legacy_inventory"
export WORKFLOW_INVENTORY_ARGV_REAL_PYTHON3="$(command -v python3)"
cat >"$pr_stub_dir/python3" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
"${WORKFLOW_INVENTORY_ARGV_REAL_PYTHON3:?}" -c '
import sys
if any(len(argument.encode("utf-8")) + 1 > 131072 for argument in sys.argv[1:]):
    print("Argument list too long (Linux encoded argv limit including NUL)", file=sys.stderr)
    sys.exit(126)
' "$@"
exec "$WORKFLOW_INVENTORY_ARGV_REAL_PYTHON3" "$@"
SH
chmod 700 "$pr_stub_dir/python3"

prepare_pr_remote
python3 - "$pr_remote_root/.github/workflows/production-build.yml" <<'PY'
import base64
import json
from pathlib import Path
import sys

path = Path(sys.argv[1])
with path.open("ab") as handle:
    handle.write(b"\n# transport padding " + b"x" * 131072 + b"\n")
content = base64.b64encode(path.read_bytes()).decode("ascii")
if len(json.dumps({"content": content}).encode("utf-8")) <= 131072:
    raise SystemExit("large workflow contents fixture did not exceed Linux's argument limit")
PY
saved_inventory="$INVENTORY"
INVENTORY="$legacy_inventory"
assert_pr_fail "original argv transport with oversized workflow contents" "Argument list too long"
INVENTORY="$saved_inventory"
assert_pr_pass "$full_set"

prepare_pr_remote
write_pr_tree_payload '[]'
python3 - "$pr_tree_payload_file" <<'PY'
import json
from pathlib import Path
import sys

path = Path(sys.argv[1])
entries = json.loads(path.read_text())
entries.extend({"path": f"docs/transport-{index:05d}.md", "type": "blob"} for index in range(4000))
payload = json.dumps(entries)
if len(payload.encode("utf-8")) <= 131072:
    raise SystemExit("large recursive tree fixture did not exceed Linux's argument limit")
path.write_text(payload, encoding="utf-8")
PY
INVENTORY="$legacy_inventory"
assert_pr_fail_no_fetch "original argv transport with oversized recursive tree" "Argument list too long"
INVENTORY="$saved_inventory"
assert_pr_pass "$full_set"
rm -f -- "$pr_stub_dir/python3" "$legacy_inventory"
legacy_inventory=""
unset WORKFLOW_INVENTORY_ARGV_REAL_PYTHON3
printf '%s\n' "workflow_inventory_large_json_transport=PASS cases=2 original_argv=REJECTED byte_limit=131072"

prepare_pr_remote
write_rogue_npm_publisher "$pr_remote_root/.github/workflows"
assert_pr_fail "second PR-tree npm publisher" \
  "rogue-npm-publisher (rogue-npm-publisher.yml) must not use npm publication commands or NPM_TOKEN"

prepare_pr_remote
cat >"$pr_remote_root/.github/workflows/tests-telemetry.yml" <<'YAML'
name: harmless-name
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo inert
YAML
assert_pr_fail "forbidden PR tests-telemetry workflow file" \
  "tests-telemetry workflow is forbidden"

prepare_pr_remote
cat >"$pr_remote_root/.github/workflows/TeStS-TeLeMeTrY.yml" <<'YAML'
name: harmless-name
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo inert
YAML
assert_pr_fail "forbidden mixed-case PR tests-telemetry workflow file" \
  "tests-telemetry workflow is forbidden"

prepare_pr_remote
cat >"$pr_remote_root/.github/workflows/telemetry-checks.yml" <<'YAML'
name: TeStS-TeLeMeTrY
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo inert
YAML
assert_pr_fail "forbidden PR tests-telemetry workflow name" \
  "tests-telemetry workflow is forbidden"

for mutation_command in \
  "npm pu ./rogue-package.tgz" \
  "npm pub ./rogue-package.tgz" \
  "npm unp @betstan/common@1.1.0-rc.2" \
  "npm unpub @betstan/common@1.1.0-rc.2" \
  "npm dist-tags add @betstan/common@1.1.0-rc.2 next"; do
  prepare_pr_remote
  write_oidc_npm_mutation_workflow \
    "$pr_remote_root/.github/workflows" \
    "$mutation_command"
  assert_pr_fail "OIDC-only PR-tree npm mutation: $mutation_command" \
    "rogue-npm-publisher (rogue-npm-publisher.yml) must not use npm publication commands or NPM_TOKEN"
done

prepare_pr_remote
cat > "$pr_remote_root/.github/workflows/safe space.yml" <<'YAML'
name: safe space
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo safe-space
YAML
cat > "$pr_remote_root/.github/workflows/safe+plus.yml" <<'YAML'
name: safe-plus
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo safe-plus
YAML
cat > "$pr_remote_root/.github/workflows/safe,comma.yaml" <<'YAML'
name: safe-comma
on:
  pull_request:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: echo safe-comma
YAML
assert_pr_pass "$full_set"

prepare_pr_remote
copy_named_workflow_fixture "$pr_remote_root/.github/workflows" \
  "$ROOT_DIR/.github/workflows/production-build.yml" 'Twin.yml'
write_pr_tree_payload '[{"path": ".github/workflows/twin.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow case-only collision" \
  "PR workflow tree response contained a normalization collision"

prepare_pr_remote
python3 - "$pr_remote_root/.github/workflows" "$ROOT_DIR/.github/workflows/production-build.yml" <<'PY'
from pathlib import Path
import sys

destination = Path(sys.argv[1]) / "caf\u00e9.yml"
destination.write_bytes(Path(sys.argv[2]).read_bytes())
PY
write_pr_tree_payload '[{"path": ".github/workflows/cafe\u0301.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow Unicode normalization collision" \
  "PR workflow tree response contained a normalization collision"

prepare_pr_remote
pr_head_sha_after="$pr_alt_head_sha"
assert_pr_fail "PR head changed during inventory" "PR head changed during workflow inventory"

prepare_pr_remote
pr_commit_lookup_fail="1"
assert_pr_fail "PR commit lookup failure" "unable to resolve PR head commit $pr_head_sha"

prepare_pr_remote
pr_commit_tree_sha="not-a-tree-sha"
assert_pr_fail "PR malformed tree SHA" \
  "PR head commit response did not include a complete lowercase tree SHA"

prepare_pr_remote
pr_tree_truncated="1"
assert_pr_fail "PR truncated workflow tree" "PR workflow tree response was truncated"

prepare_pr_remote
cat > "$pr_remote_root/.github/workflows/rogue-production.yml" <<'YAML'
name: rogue-production
on:
  push:
    branches: [master]
jobs:
  mutate:
    runs-on: ubuntu-latest
    environment: production-emergency
    steps:
      - run: echo unsafe
YAML
assert_pr_fail "PR unknown production workflow" "rogue-production"

prepare_pr_remote
python3 - "$pr_remote_root/.github/workflows/production-rollback.yml" <<'PY'
from pathlib import Path
path = Path(__import__("sys").argv[1])
text = path.read_text()
path.write_text(text.replace("on:\n  workflow_dispatch:", "on:\n  push:\n    branches: [master]\n  workflow_dispatch:", 1))
PY
assert_pr_fail "PR automatic production rollback" \
  "production-rollback must be workflow_dispatch-only"

prepare_pr_remote
sed -i.bak \
  's#actions/download-artifact@37930b1c2abaa49bbe596cd826c3c89aef350131#actions/download-artifact@v4#' \
  "$pr_remote_root/.github/workflows/oci-production-rollback.yml"
rm "$pr_remote_root/.github/workflows/oci-production-rollback.yml.bak"
assert_pr_fail "PR floating OCI rollback action ref" \
  "must pin actions/download-artifact to a full 40-character lowercase hex commit SHA"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github/workflows/rogue.yml\\n.github/workflows/production-build.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow newline injection" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github/workflows/rogue\\rproduction.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow carriage return injection" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github/workflows/rogue\\tproduction.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow tab injection" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github/workflows/rogue\u007fproduction.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow DEL injection" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github/workflows/rogue\\u0000production.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow NUL injection" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github/workflows/rogue\\u2028production.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow Unicode line separator injection" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github/workflows/rogue\\u2029production.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow Unicode paragraph separator injection" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github\\\\workflows\\\\rogue.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow backslash path" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github/workflows/%2e%2e%2frogue.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow percent-encoded traversal" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github%2Fworkflows%2Frogue.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow percent-encoded separator" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github/workflows/rogue%0Aworkflow.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow percent-encoded control" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github/workflows/%70roduction-build.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow percent-encoded colliding filename" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github//workflows/rogue.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR workflow empty component path" \
  "PR workflow tree response contained an unsafe path"

prepare_pr_remote
write_pr_tree_payload '[{"path": ".github/workflows/production-build.yml", "type": "blob"}]'
assert_pr_fail_no_fetch "PR duplicate workflow path" \
  "PR workflow tree response contained a duplicate path"

"$ROOT_DIR/infra/azure/agents/test-shared-mongo-consolidation-stan.sh"

echo "telemetry_workflow_reservation_tests=PASS"
echo "production_workflow_inventory_tests=PASS"
