import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import client_release_stan as release


BASE = "a" * 40
HEAD = "b" * 40
SERVICES = "auth bet backoffice client event gamemaster moderation resulting slip telemetry".split()


def rows(client):
    repository = "ghcr.io/vasilyevstan/betstan-images"
    result = []
    for index, service in enumerate(SERVICES):
        digest = f"sha256:{client if service == 'client' else index:064x}"
        result.append(f"{service}\t{repository}\t{repository}@{digest}\t{digest}\t{digest}\n")
    return "".join(result).encode()


def record(**values):
    return "".join(f"{key}={value}\n" for key, value in values.items()).encode()


class ClientReleaseTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(directory.name)
        release.BUILD.mkdir(parents=True)
        release.DEPLOY.mkdir()
        release.PATCH_STARTED.parent.mkdir()
        self.chain = dict(image_mode="client", source_sha=HEAD, build_run_id=22, build_run_attempt=1,
                          reuse_source_sha=BASE, reuse_build_run_id=11)
        (release.BUILD / "build-chain.txt").write_bytes(record(**self.chain))
        (release.DEPLOY / "images.tsv").write_bytes(rows(42))
        Path("infra").write_bytes(b"approved")
        environment = patch.dict(os.environ, SOURCE_SHA=HEAD, BUILD_RUN_ID="22", FENCE_AT_START="false",
                                 INFRASTRUCTURE_RUN_ID="7", INFRA_PROVENANCE_FILE="infra",
                                 IMAGE_PROVENANCE_FILE=str(release.DEPLOY / "images.tsv"),
                                 GITHUB_REPOSITORY="test/repo", GITHUB_RUN_ID="23",
                                 GITHUB_REF="refs/heads/master", OCI_K8S_NAMESPACE="test")
        environment.start()
        self.addCleanup(environment.stop)
        provenance = record(source_sha=BASE, source_ref="refs/heads/master", build_run_id=11,
                            release_workflow="oci-release", deployment_run_id=12, deployment_run_attempt=1,
                            image_provenance_sha256=hashlib.sha256(rows(3)).hexdigest(),
                            infrastructure_run_id=7, infrastructure_run_attempt=1, checkpoint_source_sha=BASE,
                            infrastructure_provenance_sha256=hashlib.sha256(b"approved").hexdigest(),
                            rabbitmq_baseline_sha256=hashlib.sha256(b"queues").hexdigest(),
                            data_run_id=12, data_run_attempt=1, data_evidence_sha256="c" * 64,
                            runtime_mode="k3s", runtime_fingerprint="fixture", public_host="fixture",
                            canonical_host="fixture", redirect_host="fixture", diagnostic_host="fixture",
                            registry_provider="ghcr", registry_host="ghcr.io", registry_repository="fixture",
                            registry_public_anonymous="true")
        self.schema = record(source_sha=BASE, data_run_id=12, data_run_attempt=1, index_ready="true",
                             backfill_complete="true")
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("oci-deploy/provenance.txt", provenance)
            bundle.writestr("oci-deploy/live-schema.env", self.schema)
            bundle.writestr("oci-deploy/images.tsv", rows(3))
            bundle.writestr("oci-deploy/rabbitmq-baseline.txt", "queues")
        self.archive = archive.getvalue()
        self.run = dict(id=12, workflow_id=7, status="completed", conclusion="success", run_attempt=1, head_sha=BASE,
                        head_repository={"full_name": "test/repo"}, path=".github/workflows/oci-release.yml",
                        head_branch="master", event="workflow_dispatch", display_title=f"oci-release {BASE}")
        self.paths = b"client/src/App.js\0docs/wiki/Guide.md\0"
        self.client = {"metadata": {"name": "gaming-client-depl", "resourceVersion": "15", "generation": 4},
                       "status": {"observedGeneration": 4, "replicas": 1, "updatedReplicas": 1,
                                  "readyReplicas": 1, "availableReplicas": 1}, "spec": {
            "replicas": 1, "strategy": {"type": "RollingUpdate", "rollingUpdate": {"maxUnavailable": 0, "maxSurge": 1}},
            "template": {"spec": {"containers": [{"name": "gaming-client", "readinessProbe": {"httpGet": {}},
                                                "image": release.images(rows(3))["client"][0]}]}}}}
        self.flags = [{"name": "LIVE_KICKOFFS_ENABLED", "value": "true"}]
        self.live = {"metadata": {"name": "gaming-gamemaster-depl", "annotations": {
            "betstan.dev/live-control-action": "commit", "betstan.dev/live-control-run-id": "12",
            "betstan.dev/live-control-source-sha": BASE}}, "spec": {"template": {"spec": {
                "containers": [{"name": "gaming-gamemaster", "env": self.flags}]}}}}
        for stub in (patch.object(release.subprocess, "check_output", side_effect=self.output),
                     patch.object(release.subprocess, "run")):
            self.command = stub.start()
            self.addCleanup(stub.stop)
        self.command.return_value.returncode = 0

    def output(self, args, **kwargs):
        if args[:2] == ["git", "diff"]:
            self.assertIn("--no-renames", args)
            return self.paths
        if args[:2] == ["git", "rev-parse"]:
            return HEAD
        if args[0] == "kubectl" and "get" in args:
            return json.dumps({"items": [self.client, self.live]})
        if "workflows/oci-release.yml/runs?" in args[-1]:
            return json.dumps({"workflow_runs": [self.run]})
        if args[-1].endswith("workflows/oci-release.yml"):
            return json.dumps({"id": 7})
        for run_id, run, archive in [(12, self.run, self.archive), *getattr(self, "failed_runs", [])]:
            if args[-1].endswith(f"/runs/{run_id}"):
                return json.dumps(run)
            if f"/runs/{run_id}/artifacts?" in args[-1]:
                return json.dumps({"total_count": 1, "artifacts": [{
                    "id": run_id + 1, "expired": False, "name": f"oci-release-evidence-{run_id}-1",
                    "size_in_bytes": len(archive), "digest": "sha256:" + hashlib.sha256(archive).hexdigest()}]})
            if args[-1].endswith(f"/artifacts/{run_id + 1}/zip"):
                return archive
        self.fail(f"unexpected command: {args}")

    def select(self, action):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            release.select(action)
        return output.getvalue().strip()

    def test_only_client_image_is_changed_and_data_provenance_is_preserved(self):
        self.assertEqual(self.select("build"), f"{BASE} 11")
        self.assertEqual(self.select("release"), "client")
        release.rollout()
        calls = [call.args[0] for call in self.command.call_args_list if call.args[0][0] == "kubectl"]
        self.assertEqual([args[3] for args in calls], ["patch", "rollout"])
        self.assertEqual(calls[0][4:6], ["deployment", "gaming-client-depl"])
        operations = json.loads(calls[0][-1])
        self.assertEqual([op["op"] for op in operations], ["test", "test", "replace"])
        self.assertEqual(operations[-1]["value"], release.images(rows(42))["client"][0])
        self.assertEqual((release.DEPLOY / "live-schema.env").read_bytes(), self.schema)
        deployed = release.read_env((release.DEPLOY / "provenance.txt").read_bytes(), "release")
        self.assertEqual((deployed["source_sha"], deployed["data_run_id"], deployed["base_release_run_id"]),
                         (HEAD, "12", "12"))

    def test_backend_changes_unproven_releases_and_held_recovery_do_not_take_the_shortcut(self):
        for self.paths in (b"client/app\0common/types\0", b"client/app\0event/old\nname\0",
                           b"docs/page\0", b"client/app\0.github/workflows/oci-release.yml\0"):
            self.assertEqual(self.select("build"), "")
        self.paths = b"client/app\0"
        self.run["conclusion"] = "failure"
        self.assertEqual(self.select("build"), "")
        with self.assertRaisesRegex(SystemExit, "safe client base"):
            self.select("release")
        os.environ["FENCE_AT_START"] = "true"
        self.assertEqual(self.select("release"), "full")

    def test_changed_backend_platform_or_infrastructure_blocks_rollout(self):
        candidate = release.DEPLOY / "images.tsv"
        candidate.write_bytes(rows(42).rstrip(b"\n")[:-1] + b"a\n")
        with self.assertRaisesRegex(SystemExit, "telemetry digest"):
            self.select("release")
        candidate.write_bytes(rows(42))
        Path("infra").write_bytes(b"other")
        with self.assertRaisesRegex(SystemExit, "infrastructure changed"):
            self.select("release")

    def test_new_manifest_with_same_client_platform_and_unknown_image_modes_fail_closed(self):
        client = rows(42).splitlines()[3]
        old_platform = rows(3).splitlines()[3].rsplit(b"\t", 1)[1]
        candidate = client.rsplit(b"\t", 1)[0] + b"\t" + old_platform
        (release.DEPLOY / "images.tsv").write_bytes(rows(42).replace(client, candidate))
        with self.assertRaisesRegex(SystemExit, "not rebuilt"):
            self.select("release")
        self.chain["image_mode"] = "other"
        (release.BUILD / "build-chain.txt").write_bytes(record(**self.chain))
        for state in ("true", "false"):
            os.environ["FENCE_AT_START"] = state
            with self.assertRaisesRegex(SystemExit, "unknown image mode"):
                self.select("release")

    def test_repair_is_pinned_to_the_failed_build_not_current_release_history(self):
        os.environ.update(FAILED_BUILD_RUN_ID="22", UPSTREAM_RUN_ID="10")
        self.run["conclusion"] = "failure"
        plan = Path("plan")
        plan.write_bytes(record(mode="client", source_sha=HEAD, build_run_id=22,
                                upstream_run_id=10, reuse_source_sha=BASE, reuse_build_run_id=11))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            release.repair_plan(plan)
        self.assertEqual(output.getvalue().strip(), f"client {BASE} 11")
        self.paths = b"client/app\0bet/model\0"
        with self.assertRaisesRegex(SystemExit, "not a client-only repair"):
            release.repair_plan(plan)
        os.environ["FAILED_BUILD_RUN_ID"] = "21"
        with self.assertRaisesRegex(SystemExit, "original build decision"):
            release.repair_plan(plan)

    def test_release_consumers_cannot_accept_another_source_workflow_or_attempt(self):
        release.download_release(BASE, "12", "download")
        self.assertEqual(Path("download/images.tsv").read_bytes(), rows(3))
        release.download_release(BASE, "12", "disable", disable=True)
        self.assertEqual(Path("disable/images.tsv").read_bytes(), rows(3))
        for change in (dict(head_sha=HEAD), dict(workflow_id=8), dict(run_attempt=2), dict(conclusion="failure")):
            with patch.dict(self.run, change), self.assertRaises(SystemExit):
                release.download_release(BASE, "12", "bad")
        self.assertFalse(Path("bad").exists())

    def test_failed_patch_is_disable_only_and_requires_the_exact_successful_backend(self):
        self.select("release")
        self.command.side_effect = [None, TimeoutError()]
        with self.assertRaises(TimeoutError):
            release.rollout()
        self.command.side_effect = None
        failed = dict(self.run, id=23, head_sha=HEAD, display_title=f"oci-release {HEAD}", conclusion="failure")
        provenance = release.read_env((release.DEPLOY / "provenance.txt").read_bytes(), "candidate")
        provenance.update(release_workflow="oci-release", build_run_id="22", infrastructure_run_id="7",
                          infrastructure_run_attempt="1", checkpoint_source_sha=BASE,
                          infrastructure_provenance_sha256=hashlib.sha256(b"approved").hexdigest())

        def upload(marker=release.PATCH_STARTED.read_bytes(), candidate=rows(42), **changes):
            archive = io.BytesIO()
            with zipfile.ZipFile(archive, "w") as bundle:
                bundle.writestr("release/client-patch-started", marker)
                bundle.writestr("oci-deploy/images.tsv", candidate)
                bundle.writestr("oci-deploy/provenance.txt", record(**dict(
                    provenance, image_provenance_sha256=hashlib.sha256(candidate).hexdigest(), **changes)))
                for name in ("live-schema.env", "rabbitmq-baseline.txt"):
                    bundle.write(release.DEPLOY / name, f"oci-deploy/{name}")
            self.failed_runs = [(23, failed, archive.getvalue())]

        upload()
        release.download_release(HEAD, "23", "stop", disable=True)
        self.assertEqual(Path("stop/images.tsv").read_bytes(), rows(42))
        with self.assertRaisesRegex(SystemExit, "identity mismatch"):
            release.download_release(HEAD, "23", "ordinary")
        with patch.dict(self.run, conclusion="failure"), self.assertRaisesRegex(SystemExit, "identity mismatch"):
            release.download_release(HEAD, "23", "bad", disable=True)
        for change in (dict(marker=b"24"), dict(release_lane="full"), dict(data_run_id="9"),
                       dict(reuse_build_run_id="9"), dict(candidate=rows(3)),
                       dict(candidate=rows(42)[:-2] + b"f\n")):
            upload(**change)
            with self.subTest(change=change.keys()), self.assertRaises(SystemExit):
                release.download_release(HEAD, "23", "bad", disable=True)
        self.assertFalse(Path("bad").exists())

    def test_lost_response_requires_the_exact_converged_client_and_committed_live_owner(self):
        self.select("release")
        new_image = release.images(rows(42))["client"][0]
        self.command.side_effect = [None, TimeoutError()]
        with self.assertRaises(TimeoutError):
            release.rollout()
        self.assertEqual(release.PATCH_STARTED.read_text(), "23")
        with self.assertRaisesRegex(SystemExit, "running image"):
            release.running_client(new_image)
        self.client["spec"]["template"]["spec"]["containers"][0]["image"] = new_image
        self.client["metadata"]["generation"] = 5
        with self.assertRaisesRegex(SystemExit, "not converged"):
            release.running_client(new_image)
        self.client["status"]["observedGeneration"] = 5
        release.running_client(new_image)
        self.live["metadata"]["annotations"]["betstan.dev/live-control-run-id"] = "23"
        with self.assertRaisesRegex(SystemExit, "permanently committed"):
            release.running_client(new_image)

    def test_live_lease_or_disruptive_rollout_strategy_rejected_before_writes(self):
        self.select("release")
        self.flags.append({"name": "LIVE_KICKOFFS_LEASE_UNTIL_EPOCH", "value": "9999999999"})
        with self.assertRaisesRegex(SystemExit, "permanently committed"):
            release.rollout()
        self.flags.pop()
        self.client["spec"]["strategy"]["rollingUpdate"]["maxUnavailable"] = 1
        with self.assertRaisesRegex(SystemExit, "rollout strategy"):
            release.rollout()
        self.assertFalse(any(call.args[0][0] == "kubectl" for call in self.command.call_args_list))
        self.assertFalse(release.PATCH_STARTED.exists())


if __name__ == "__main__":
    unittest.main()
