"""Bind an image-only client rollout and its consumers to verified OCI releases."""

import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import zipfile

BASE = Path("artifacts/client-base")
BUILD = Path("artifacts/build")
DEPLOY = Path("artifacts/oci-deploy")
PATCH_STARTED = Path("artifacts/release/client-patch-started")
SERVICES = set("auth bet backoffice client event gamemaster moderation resulting slip telemetry".split())


def require(condition, message):
    if not condition:
        raise SystemExit(f"client release: {message}")


def read_env(raw, label):
    values = {}
    for line in raw.decode().splitlines():
        key, separator, value = line.partition("=")
        require(separator and key not in values and re.fullmatch(r"[a-z_][a-z0-9_]*", key),
                f"invalid {label} record")
        values[key] = value
    return values


def client_only(base, source):
    ancestry = subprocess.run(["git", "merge-base", "--is-ancestor", base, source])
    require(ancestry.returncode in (0, 1), "cannot verify release ancestry")
    if base == source or ancestry.returncode:
        return False
    # Include both sides of renames and do not let quoting or newlines hide a path.
    paths = subprocess.check_output([
        "git", "diff", "--name-only", "--no-renames", "--ignore-submodules=none",
        "-z", base, source, "--",
    ]).split(b"\0")
    return (any(path.startswith(b"client/") for path in paths)
            and all(path.startswith((b"client/", b"docs/")) for path in paths if path))


def api(repository, path):
    return subprocess.check_output(["gh", "api", f"repos/{repository}/actions/{path}"])


def release_base(repository, source):
    runs = json.loads(api(repository, "workflows/oci-release.yml/runs?branch=master&event=workflow_dispatch"
                          "&status=completed&per_page=1"))["workflow_runs"]
    if not runs or runs[0]["conclusion"] != "success" or runs[0]["run_attempt"] != 1:
        return None
    run = runs[0]
    base = run["head_sha"]
    require(re.fullmatch("[0-9a-f]{40}", base), "invalid release source")
    if not client_only(base, source):
        return None
    return release_evidence(repository, run, base, str(run["id"]), optional=True)


def release_evidence(repository, run, base, run_id, *, optional=False, failed_client=False):
    require(re.fullmatch("[1-9][0-9]*", run_id) and str(run["id"]) == run_id
            and re.fullmatch("[0-9a-f]{40}", base) and run["head_sha"] == base
            and run["head_repository"]["full_name"] == repository and run["run_attempt"] == 1
            and run["path"] == ".github/workflows/oci-release.yml" and run["head_branch"] == "master"
            and run["event"] == "workflow_dispatch" and run["status"] == "completed"
            and run["conclusion"] == ("failure" if failed_client else "success")
            and run["display_title"] == f"oci-release {base}",
            "release identity mismatch")
    name = f"oci-release-evidence-{run_id}-1"
    inventory = json.loads(api(repository, f"runs/{run_id}/artifacts?name={name}"))
    if not inventory["total_count"] or (inventory["total_count"] == 1 and inventory["artifacts"][0]["expired"]):
        require(optional, "release evidence is missing or expired")
        print("Previous release evidence unavailable; full build required", file=sys.stderr)
        return None
    artifact = inventory["artifacts"][0]
    require(inventory["total_count"] == 1 and artifact["name"] == name
            and 0 < artifact["size_in_bytes"] <= 50 * 1024 * 1024,
            "ambiguous or oversized release evidence")
    archive = api(repository, f"artifacts/{artifact['id']}/zip")
    require(artifact["digest"] == "sha256:" + hashlib.sha256(archive).hexdigest(),
            "release artifact checksum mismatch")
    files = {}
    with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
        if failed_client:
            marker = "release/client-patch-started"
            require(bundle.namelist().count(marker) == 1 and bundle.getinfo(marker).file_size == len(run_id)
                    and bundle.read(marker) == run_id.encode(), "missing exact client patch attempt")
        for filename in ("provenance.txt", "images.tsv", "rabbitmq-baseline.txt", "live-schema.env"):
            path = f"oci-deploy/{filename}"
            require(bundle.namelist().count(path) == 1
                    and 0 < bundle.getinfo(path).file_size <= 1024 * 1024,
                    f"invalid {filename} in release evidence")
            files[filename] = bundle.read(path)
    prior = read_env(files["provenance.txt"], "client base")
    require(prior["source_sha"] == base and prior["source_ref"] == "refs/heads/master"
            and prior["release_workflow"] == "oci-release" and prior["deployment_run_id"] == run_id
            and prior["deployment_run_attempt"] == "1" and re.fullmatch("[1-9][0-9]*", prior["build_run_id"]),
            "previous deployment is not the released master build")
    for filename, key in (("images.tsv", "image_provenance_sha256"),
                          ("rabbitmq-baseline.txt", "rabbitmq_baseline_sha256")):
        require(hashlib.sha256(files[filename]).hexdigest() == prior[key], f"unbound {filename}")
    candidate = images(files["images.tsv"])
    if failed_client:
        require(prior.get("release_lane") == "client", "failed release is not a client rollout")
        parent_id, parent_sha = prior["base_release_run_id"], prior["reuse_source_sha"]
        require(re.fullmatch("[1-9][0-9]*", parent_id) and parent_id != run_id
                and re.fullmatch("[0-9a-f]{40}", parent_sha) and client_only(parent_sha, base),
                "invalid failed client base")
        parent = json.loads(api(repository, f"runs/{parent_id}"))
        require(parent["workflow_id"] == run["workflow_id"], "wrong base release workflow")
        released, original = release_evidence(repository, parent, parent_sha, parent_id)
        require(prior["reuse_build_run_id"] == released["build_run_id"]
                and all(prior[key] == released[key] for key in (
                    "infrastructure_run_id", "infrastructure_run_attempt", "infrastructure_provenance_sha256",
                    "checkpoint_source_sha", "runtime_fingerprint", "data_run_id", "data_run_attempt",
                    "data_evidence_sha256", "rabbitmq_baseline_sha256"))
                and files["live-schema.env"] == original["live-schema.env"],
                "failed rollout differs from the released backend")
        verify_client_delta(images(original["images.tsv"]), candidate)
    return prior, files


def download_release(source, run_id, directory, *, disable=False):
    repository = os.environ["GITHUB_REPOSITORY"]
    require(re.fullmatch("[1-9][0-9]*", run_id), "invalid release run")
    run = json.loads(api(repository, f"runs/{run_id}"))
    workflow = json.loads(api(repository, "workflows/oci-release.yml"))
    require(run["workflow_id"] == workflow["id"], "wrong release workflow")
    _, files = release_evidence(repository, run, source, run_id,
                                failed_client=disable and run["conclusion"] == "failure")
    save_evidence(Path(directory), files)


def save_evidence(directory, files):
    directory.mkdir(parents=True, exist_ok=True)
    for filename, raw in files.items():
        with (directory / filename).open("xb") as handle:
            handle.write(raw)


def images(raw):
    rows = {}
    for line in raw.decode().splitlines():
        service, repository, image, manifest, platform = line.split("\t")
        require(service not in rows and repository == "ghcr.io/vasilyevstan/betstan-images"
                and image == f"{repository}@{manifest}"
                and all(re.fullmatch("sha256:[a-f0-9]{64}", digest) for digest in (manifest, platform)),
                "invalid application digest set")
        rows[service] = (image, platform)
    require(rows.keys() == SERVICES, "unexpected application service set")
    return rows


def verify_client_delta(previous, candidate):
    require(candidate.keys() == previous.keys(), "application service set changed")
    for service in candidate.keys() - {"client"}:
        require(candidate[service] == previous[service], f"{service} digest differs from the live generation")
    require(candidate["client"][0] != previous["client"][0]
            and candidate["client"][1] != previous["client"][1], "client was not rebuilt")


def verify_candidate(chain, prior, files, candidate):
    require(chain["source_sha"] == os.environ["SOURCE_SHA"] and chain["build_run_id"] == os.environ["BUILD_RUN_ID"]
            and chain["build_run_attempt"] == "1" and chain["reuse_source_sha"] == prior["source_sha"]
            and chain["reuse_build_run_id"] == prior["build_run_id"], "build and release bases differ")
    verify_client_delta(images(files["images.tsv"]), candidate)
    require(prior["infrastructure_run_id"] == os.environ["INFRASTRUCTURE_RUN_ID"]
            and prior["infrastructure_provenance_sha256"] == hashlib.sha256(
                Path(os.environ["INFRA_PROVENANCE_FILE"]).read_bytes()).hexdigest(),
            "infrastructure changed since the previous deployment")
    schema = read_env(files["live-schema.env"], "released schema")
    require(schema["data_run_id"] == prior["data_run_id"] and schema["data_run_attempt"] == prior["data_run_attempt"] == "1"
            and re.fullmatch("[0-9a-f]{40}", schema["source_sha"])
            and (prior.get("release_lane") == "client" or
                 (schema["source_sha"] == prior["source_sha"] and prior["data_run_id"] == prior["deployment_run_id"]))
            and schema["index_ready"] == schema["backfill_complete"] == "true",
            "previous release did not complete data migration")


def repair_plan(path):
    plan = read_env(Path(path).read_bytes(), "image publication plan")
    require(plan["source_sha"] == os.environ["SOURCE_SHA"]
            and plan["build_run_id"] == os.environ["FAILED_BUILD_RUN_ID"]
            and plan["upstream_run_id"] == os.environ["UPSTREAM_RUN_ID"]
            and plan["mode"] in ("build", "client", "reuse"), "original build decision differs")
    base, build = plan["reuse_source_sha"], plan["reuse_build_run_id"]
    if plan["mode"] == "build":
        require(not base and not build, "full build cannot carry a reuse base")
    else:
        require(re.fullmatch("[0-9a-f]{40}", base) and re.fullmatch("[1-9][0-9]*", build),
                "invalid original reuse base")
        if plan["mode"] == "client":
            require(client_only(base, plan["source_sha"]), "not a client-only repair")
    print(plan["mode"], base, build)


def select(action):
    env = os.environ
    if action == "release":
        chain = read_env((BUILD / "build-chain.txt").read_bytes(), "build chain")
        require(chain["image_mode"] in ("build", "reuse", "client"), "unknown image mode")
        require(env["FENCE_AT_START"] in ("true", "false"), "unknown fence state")
        if chain["image_mode"] != "client" or env["FENCE_AT_START"] == "true":
            print("full")
            return
    base = release_base(env["GITHUB_REPOSITORY"], env["SOURCE_SHA"])
    if action == "build":
        if base:
            prior, _ = base
            print(prior["source_sha"], prior["build_run_id"])
        return
    require(base, "latest completed release is no longer a safe client base")
    prior, files = base
    raw = Path(env["IMAGE_PROVENANCE_FILE"]).read_bytes()
    verify_candidate(chain, prior, files, images(raw))
    save_evidence(BASE, files)
    prepare_client_evidence(prior, files, raw)
    print("client")


def verify_activation(gamemaster, schema):
    live = gamemaster["metadata"]["annotations"]
    containers = gamemaster["spec"]["template"]["spec"]["containers"]
    flags = [v for c in containers if c["name"] == "gaming-gamemaster" for v in c["env"]
             if v["name"] in ("LIVE_KICKOFFS_ENABLED", "LIVE_KICKOFFS_LEASE_UNTIL_EPOCH")]
    require(flags == [{"name": "LIVE_KICKOFFS_ENABLED", "value": "true"}]
            and live["betstan.dev/live-control-action"] == "commit"
            and live["betstan.dev/live-control-run-id"] == schema["data_run_id"]
            and live["betstan.dev/live-control-source-sha"] == schema["source_sha"],
            "live betting is not permanently committed on the released backend")


def running_client(expected_image):
    data = json.loads(subprocess.check_output([
        "kubectl", "-n", os.environ["OCI_K8S_NAMESPACE"], "get", "deployment",
        "gaming-client-depl", "gaming-gamemaster-depl", "-o", "json",
    ]))
    deployments = {d["metadata"]["name"]: d for d in data["items"]}
    schema = read_env((BASE / "live-schema.env").read_bytes(), "released schema")
    verify_activation(deployments["gaming-gamemaster-depl"], schema)
    client = deployments["gaming-client-depl"]
    spec = client["spec"]
    containers = spec["template"]["spec"]["containers"]
    require(spec["replicas"] == 1 and not spec.get("paused") and spec["strategy"]["type"] == "RollingUpdate"
            and spec["strategy"]["rollingUpdate"] == {"maxUnavailable": 0, "maxSurge": 1}
            and len(containers) == 1 and containers[0]["name"] == "gaming-client"
            and containers[0].get("readinessProbe") and containers[0]["image"] == expected_image,
            "client rollout strategy or running image differs from the released baseline")
    status = client["status"]
    require(status["observedGeneration"] == client["metadata"]["generation"]
            and status["replicas"] == status["updatedReplicas"] == status["readyReplicas"] == status["availableReplicas"] == 1
            and not status.get("unavailableReplicas") and not status.get("terminatingReplicas"),
            "client rollout has not converged")
    return client


def client_patch(client, old_image, new_image):
    path = "/spec/template/spec/containers/0/image"
    return [
        {"op": "test", "path": "/metadata/resourceVersion", "value": client["metadata"]["resourceVersion"]},
        {"op": "test", "path": path, "value": old_image},
        {"op": "replace", "path": path, "value": new_image},
    ]


def verify_head():
    subprocess.run(["git", "fetch", "--quiet", "--no-tags", "origin", "master:refs/remotes/origin/master"], check=True)
    for ref in ("HEAD", "origin/master"):
        require(subprocess.check_output(["git", "rev-parse", ref], text=True).strip() == os.environ["SOURCE_SHA"],
                "approved source is no longer current master")


def rollout():
    env = os.environ
    kubectl = ["kubectl", "-n", env["OCI_K8S_NAMESPACE"]]
    before = images((BASE / "images.tsv").read_bytes())
    raw = Path(env["IMAGE_PROVENANCE_FILE"]).read_bytes()
    verify_head()
    client = "gaming-client-depl"
    old_image, new_image = before["client"][0], images(raw)["client"][0]
    patch = client_patch(running_client(old_image), old_image, new_image)
    # A lost patch response is not proof of no mutation. Reconcile before unlocking.
    with PATCH_STARTED.open("x") as marker:
        marker.write(env["GITHUB_RUN_ID"])
    subprocess.run(kubectl + ["patch", "deployment", client, "--type=json", "-p", json.dumps(patch)], check=True)
    subprocess.run(kubectl + ["rollout", "status", f"deployment/{client}", "--timeout=10m"], check=True)


def prepare_client_evidence(prior, files, raw):
    # Bind the candidate before patching: a lost response must not erase recovery evidence.
    env = os.environ
    values = {key: prior[key] for key in (
        "runtime_mode", "runtime_fingerprint", "public_host", "canonical_host", "redirect_host",
        "diagnostic_host", "registry_provider", "registry_host", "registry_repository",
        "registry_public_anonymous", "data_run_id", "data_run_attempt", "data_evidence_sha256",
        "rabbitmq_baseline_sha256",
    )}
    values.update(source_sha=env["SOURCE_SHA"], source_ref=env["GITHUB_REF"], run_attempt="1",
                  deployment_workflow="oci-release", deployment_run_id=env["GITHUB_RUN_ID"],
                  deployment_run_attempt="1", release_lane="client", base_release_run_id=prior["deployment_run_id"],
                  reuse_source_sha=prior["source_sha"], reuse_build_run_id=prior["build_run_id"],
                  image_provenance_sha256=hashlib.sha256(raw).hexdigest())
    (DEPLOY / "provenance.txt").write_text("".join(f"{k}={v}\n" for k, v in values.items()))
    for filename in ("live-schema.env", "rabbitmq-baseline.txt"):
        (DEPLOY / filename).write_bytes(files[filename])


if __name__ == "__main__":
    action = sys.argv[1]
    if action in ("build", "release"):
        select(action)
    elif action in ("evidence", "disable-evidence"):
        download_release(*sys.argv[2:], disable=action == "disable-evidence")
    elif action == "repair":
        repair_plan(sys.argv[2])
    elif action == "rollout":
        rollout()
    elif action == "verify-client":
        verify_head()
        running_client(images(Path(os.environ["IMAGE_PROVENANCE_FILE"]).read_bytes())["client"][0])
    else:
        raise SystemExit("unknown client release action")
