#!/usr/bin/env python3
"""Build and validate bounded k3s node-disk recovery evidence."""

import argparse
import hashlib
import json
import re
from datetime import datetime, timezone
from pathlib import Path

FULL_SHA = re.compile(r"^[0-9a-f]{40}$")
IMAGE_ID = re.compile(r"^sha256:[0-9a-f]{64}$")
POSITIVE_INTEGER = re.compile(r"^[1-9][0-9]*$")
FILESYSTEM_UUID = re.compile(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
REPOSITORY = "ghcr.io/vasilyevstan/betstan-images"
REPOSITORY_DIGEST = re.compile(
    rf"{re.escape(REPOSITORY)}@(sha256:[0-9a-f]{{64}})"
)
THRESHOLD = 70
JOURNAL_PATH = "/var/log/journal"
JOURNAL_TARGET_BYTES = 536870912
DNS_LABEL = re.compile(r"^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$")
CURRENT_SERVICES = frozenset(
    ("auth", "bet", "backoffice", "client", "event", "gamemaster",
     "moderation", "resulting", "slip", "telemetry")
)
MONGO_LIMITS = {
    "databases": 32, "collections": 256, "commandMilliseconds": 2000,
    "collectionMilliseconds": 30000, "transportSeconds": 35, "outputBytes": 262144,
}
MONGO_METRICS = ("documentCount", "logicalBytes", "allocatedDataBytes", "allocatedIndexBytes")
MONGO_ERRORS = frozenset((
    "DATABASE_LIMIT", "COLLECTION_LIMIT", "TIME_LIMIT", "OUTPUT_LIMIT",
    "UNAUTHORIZED", "NAMESPACE_MISSING", "COMMAND_FAILED", "INVALID_METADATA",
    "INVALID_STATISTICS", "VERSION_MISMATCH", "TIMESERIES_LOGICAL_UNAVAILABLE",
    "CURSOR_CLEANUP_FAILED", "TRANSPORT_FAILED", "MALFORMED_OUTPUT",
))
MONGO_PUBLIC_COLLECTIONS = {
    "gaming_auth": {"users", "loginattempts"},
    "gaming_backoffice": {"events"},
    "gaming_bet": {"bets", "betplacementconflicts", "pendingbetupdates"},
    "gaming_event": {"events", "eventrescheduleoperations"},
    "gaming_gamemaster": {"events", "eventarchives"},
    "gaming_moderation": {"bets", "liveeventmirrors", "parkedplacebets", "resulteds"},
    "gaming_resulting": {"bets", "betarchives", "finalscoreledgers",
                        "livesettlementledgers", "pendingmoderationresults", "retryrecords"},
    "gaming_slip": {"slips", "sliparchives"},
    "gaming_telemetry": {"telemetryrecords"},
    "admin": {"system.version"},
    "config": {"system.sessions", "system.indexBuilds", "system.preimages"},
    "local": {"startup_log", "oplog.rs", "system.replset"},
}
MONGO_SYSTEM_DATABASES = {"admin", "config", "local"}
MONGO_SAFE_INTEGER = 9007199254740991


def fail(message):
    raise SystemExit(f"k3s disk evidence rejected: {message}")


def load_json(path, label):
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"{label} is unavailable or malformed: {exc}")
    if not isinstance(value, dict):
        fail(f"{label} must be an object")
    return value


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def checksum(value):
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


def add_checksum(value):
    result = dict(value)
    result["contentChecksumSha256"] = checksum(result)
    return result


def validate_checksum(value, label):
    observed = value.get("contentChecksumSha256")
    if not isinstance(observed, str) or not re.fullmatch(r"[0-9a-f]{64}", observed):
        fail(f"{label} checksum is missing or malformed")
    content = dict(value)
    del content["contentChecksumSha256"]
    if checksum(content) != observed:
        fail(f"{label} checksum does not match its canonical content")


def require_positive(value, label):
    if not POSITIVE_INTEGER.fullmatch(str(value)):
        fail(f"{label} must be a positive integer")
    return str(value)


def require_sha(value, label):
    if not isinstance(value, str) or not FULL_SHA.fullmatch(value):
        fail(f"{label} must be a full lowercase SHA")
    return value


def validate_candidate_images(rows):
    if not isinstance(rows, list) or len(rows) != len(CURRENT_SERVICES):
        fail("candidate image evidence must contain all ten current services")
    for row in rows:
        if not isinstance(row, dict) or set(row) != {
            "service", "imageRef", "manifestDigest", "platformDigest"
        }:
            fail("candidate image evidence has an unexpected record schema")
        if (
            not isinstance(row["service"], str)
            or row["service"] not in CURRENT_SERVICES
            or not isinstance(row["manifestDigest"], str)
            or not IMAGE_ID.fullmatch(row["manifestDigest"])
            or not isinstance(row["platformDigest"], str)
            or not IMAGE_ID.fullmatch(row["platformDigest"])
            or row["imageRef"] != f"{REPOSITORY}@{row['manifestDigest']}"
        ):
            fail("candidate image evidence contains an invalid immutable image")
    if {row["service"] for row in rows} != CURRENT_SERVICES:
        fail("candidate image evidence must contain every current service exactly once")


def parse_candidate_images(path):
    rows = []
    try:
        lines = Path(path).read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        fail(f"candidate image evidence is unavailable: {exc}")
    for line in lines:
        fields = line.split("\t")
        if len(fields) != 5:
            fail("candidate image evidence must contain five columns")
        service, repository, image_ref, manifest_digest, platform_digest = fields
        if repository != REPOSITORY:
            fail("candidate image evidence contains an invalid repository")
        rows.append(
            {
                "service": service,
                "imageRef": image_ref,
                "manifestDigest": manifest_digest,
                "platformDigest": platform_digest,
            }
        )
    validate_candidate_images(rows)
    return sorted(rows, key=lambda row: row["service"])


def validate_capacity(capacity):
    expected = {
        "schemaVersion",
        "nodeName",
        "capacityBytes",
        "usedBytes",
        "availableBytes",
        "usedPercent",
        "thresholdPercent",
        "withinLimit",
    }
    if set(capacity) != expected:
        fail("kubelet capacity evidence has an unexpected schema")
    if (
        not isinstance(capacity["nodeName"], str)
        or not DNS_LABEL.fullmatch(capacity["nodeName"])
    ):
        fail("kubelet capacity evidence names an invalid node")
    if capacity["thresholdPercent"] != THRESHOLD:
        fail("kubelet capacity threshold must remain 70")
    for name in ("capacityBytes", "usedBytes", "availableBytes"):
        if type(capacity[name]) is not int or capacity[name] < 0:
            fail(f"kubelet capacity {name} is invalid")
    if capacity["capacityBytes"] <= 0 or capacity["usedBytes"] > capacity["capacityBytes"]:
        fail("kubelet capacity byte values are inconsistent")
    calculated = round(capacity["usedBytes"] / capacity["capacityBytes"] * 100, 2)
    if abs(float(capacity["usedPercent"]) - calculated) > 0.01:
        fail("kubelet capacity percentage is inconsistent")
    if capacity["withinLimit"] != (
        capacity["usedBytes"] * 100 <= capacity["capacityBytes"] * THRESHOLD
    ):
        fail("kubelet capacity limit result is inconsistent")


def validate_runtime(runtime, expected_profile=None):
    schema = runtime.get("schemaVersion")
    held_version = schema == "k3s-node-disk-held-runtime.v1"
    version_three = schema == "k3s-node-disk-runtime.v3"
    application_version = schema in {
        "k3s-node-disk-runtime.v2", "k3s-node-disk-runtime.v3"
    }
    if held_version:
        required = {
            "schemaVersion",
            "snapshotProfile",
            "applicationRepository",
            "root",
            "mongo",
            "images",
            "runtime",
        }
        profile = "held"
    else:
        required = {
            "schemaVersion",
            "applicationRepository",
            "root",
            "mongo",
            "consumers",
            "images",
            "containerImageReferences",
            "kubernetesImageReferences",
            "workload",
            "queue",
            "publicRead",
            "runtime",
        }
        if application_version:
            required.update(("snapshotProfile", "applicationImages"))
        profile = runtime.get("snapshotProfile", "public")
    if set(runtime) != required:
        fail("runtime snapshot has an unexpected schema")
    if schema not in {
        "k3s-node-disk-runtime.v1",
        "k3s-node-disk-runtime.v2",
        "k3s-node-disk-runtime.v3",
        "k3s-node-disk-held-runtime.v1",
    }:
        fail("runtime snapshot schema version is unsupported")
    if (
        profile not in {"public", "held"}
        or (held_version and runtime["snapshotProfile"] != "held")
        or (not held_version and profile != "public")
        or (expected_profile is not None and profile != expected_profile)
    ):
        fail("runtime snapshot profile is invalid")
    if runtime["applicationRepository"] != REPOSITORY:
        fail("runtime snapshot application repository differs")
    root = runtime["root"]
    mongo = runtime["mongo"]
    if (
        not isinstance(root, dict)
        or set(root) != {"mount", "df"}
        or not isinstance(mongo, dict)
        or set(mongo) not in (
            {"mount", "separateFromRoot"},
            {"mount", "separateFromRoot", "volumeIdSha256"},
        )
    ):
        fail("runtime mount evidence is malformed")
    for label, mount, target in (
        ("root", root["mount"], "/"),
        ("Mongo", mongo["mount"], "/var/lib/betstan/mongo"),
    ):
        if (
            not isinstance(mount, dict)
            or set(mount) not in (
                {"target", "source", "fstype", "size", "used", "avail"},
                {"target", "source", "fstype", "size", "used", "avail", "uuid"},
            )
            or mount.get("target") != target
        ):
            fail(f"{label} mount target is invalid")
        for name in ("source", "fstype"):
            if not isinstance(mount.get(name), str) or not mount[name]:
                fail(f"{label} mount {name} is missing")
        for name in ("size", "used", "avail"):
            if type(mount.get(name)) is not int or mount[name] < 0:
                fail(f"{label} mount {name} is invalid")
        if "uuid" in mount and (
            not isinstance(mount["uuid"], str)
            or FILESYSTEM_UUID.fullmatch(mount["uuid"]) is None
        ):
            fail(f"{label} filesystem UUID is invalid")
    if ("uuid" in root["mount"]) != ("uuid" in mongo["mount"]):
        fail("filesystem UUID evidence is incomplete")
    if "uuid" in root["mount"] and root["mount"]["uuid"] == mongo["mount"]["uuid"]:
        fail("Mongo and root filesystem UUIDs are not distinct")
    if "volumeIdSha256" in mongo and (
        "uuid" not in mongo["mount"]
        or not isinstance(mongo["volumeIdSha256"], str)
        or re.fullmatch(r"[0-9a-f]{64}", mongo["volumeIdSha256"]) is None
    ):
        fail("Mongo volume identity is invalid")
    if (
        mongo["separateFromRoot"] is not True
        or root["mount"]["source"] == mongo["mount"]["source"]
    ):
        fail("Mongo data is not proven to use a separate filesystem")
    root_df = root["df"]
    if not isinstance(root_df, dict) or set(root_df) != {
        "capacityBytes",
        "usedBytes",
        "availableBytes",
        "usedPercent",
    }:
        fail("root df evidence is malformed")
    for name in ("capacityBytes", "usedBytes", "availableBytes"):
        if type(root_df[name]) is not int or root_df[name] < 0:
            fail(f"root df {name} is invalid")
    if root_df["capacityBytes"] <= 0 or root_df["usedBytes"] > root_df["capacityBytes"]:
        fail("root df byte values are inconsistent")

    images = runtime["images"]
    if not isinstance(images, list):
        fail("CRI image inventory is malformed")
    seen_ids = set()
    for image in images:
        if set(image) != {"id", "repoTags", "repoDigests", "sizeBytes", "pinned"}:
            fail("CRI image record has an unexpected schema")
        if not IMAGE_ID.fullmatch(image["id"]) or image["id"] in seen_ids:
            fail("CRI image inventory contains an invalid or duplicate ID")
        seen_ids.add(image["id"])
        if (
            not isinstance(image["repoTags"], list)
            or not all(isinstance(item, str) for item in image["repoTags"])
            or not isinstance(image["repoDigests"], list)
            or not all(isinstance(item, str) for item in image["repoDigests"])
            or type(image["sizeBytes"]) is not int
            or image["sizeBytes"] < 0
            or type(image["pinned"]) is not bool
        ):
            fail("CRI image ownership evidence is invalid")
    identity = runtime["runtime"]
    if (
        not isinstance(identity, dict)
        or set(identity)
        != {"nodeName", "k3sVersion", "containerRuntimeVersion", "k3sActive"}
        or not isinstance(identity["nodeName"], str)
        or not DNS_LABEL.fullmatch(identity["nodeName"])
        or not isinstance(identity["k3sVersion"], str)
        or not re.fullmatch(r"k3s version v[0-9][^\r\n]*", identity["k3sVersion"])
        or not isinstance(identity["containerRuntimeVersion"], str)
        or not re.fullmatch(
            r"containerd://[A-Za-z0-9.+_-]+",
            identity["containerRuntimeVersion"],
        )
        or identity["k3sActive"] is not True
    ):
        fail("runtime identity is invalid")
    if held_version:
        return

    expected_consumers = {
        "apt-package-cache": "/var/cache/apt",
        "k3s-containerd": "/var/lib/rancher/k3s/agent/containerd",
        "k3s-server": "/var/lib/rancher/k3s/server",
        "kubelet": "/var/lib/kubelet",
        "mongo-data": "/var/lib/betstan/mongo",
        "system-logs": "/var/log",
    }
    if version_three:
        expected_consumers["system-journal"] = JOURNAL_PATH
    consumers = runtime["consumers"]
    if (
        not isinstance(consumers, list)
        or len(consumers) != len(expected_consumers)
        or not all(isinstance(item, dict) for item in consumers)
        or {item.get("category") for item in consumers} != set(expected_consumers)
    ):
        fail("fixed-path aggregate consumer evidence is incomplete")
    for item in consumers:
        keys = {"category", "path", "bytes"}
        if item["category"] == "system-journal":
            keys.update(("isDirectory", "onRootFilesystem"))
            if any(type(item.get(key)) is not bool
                   for key in ("isDirectory", "onRootFilesystem")):
                fail("system journal directory evidence is invalid")
        if (
            set(item) != keys
            or item["path"] != expected_consumers[item["category"]]
            or type(item["bytes"]) is not int
            or item["bytes"] < 0
        ):
            fail("fixed-path aggregate consumer evidence is invalid")
    refs = runtime["containerImageReferences"]
    if not isinstance(refs, list):
        fail("CRI container reference evidence is malformed")
    for ref in refs:
        if set(ref) != {"imageRef", "requestedImage", "state"} or not all(
            isinstance(ref[name], str) for name in ref
        ):
            fail("CRI container reference evidence is invalid")
    if not isinstance(runtime["kubernetesImageReferences"], list) or not all(
        isinstance(item, str) and item
        for item in runtime["kubernetesImageReferences"]
    ):
        fail("Kubernetes image reference evidence is invalid")
    if application_version:
        validate_application_images(runtime["applicationImages"])
    workload = runtime["workload"]
    if (
        not isinstance(workload, dict)
        or set(workload) != {"podCount", "unhealthyPodCount", "restartCount"}
        or not all(type(workload[name]) is int and workload[name] >= 0 for name in workload)
        or workload["unhealthyPodCount"] != 0
    ):
        fail("workload baseline is unhealthy or malformed")
    queue = runtime["queue"]
    if (
        not isinstance(queue, dict)
        or set(queue) != {"queueCount", "backlog", "consumersHealthy"}
        or type(queue["queueCount"]) is not int
        or queue["queueCount"] < 1
        or type(queue["backlog"]) is not int
        or queue["backlog"] < 0
        or type(queue["consumersHealthy"]) is not bool
        or queue["consumersHealthy"] is not True
    ):
        fail("queue baseline is unhealthy or malformed")
    public_read = runtime["publicRead"]
    public_valid = (
        isinstance(public_read, list)
        and {item.get("name") for item in public_read}
        == {"home", "api-event", "api-backoffice"}
        and all(
            set(item) == {"name", "status"} and item["status"] == 200
            for item in public_read
        )
    )
    if not public_valid:
        fail("public read baseline is unhealthy or malformed")


def validate_application_images(application_images):
    if not isinstance(application_images, list):
        fail("application image evidence is malformed")
    services = set()
    for item in application_images:
        if (
            not isinstance(item, dict)
            or set(item) != {"service", "imageRef"}
            or item["service"] not in CURRENT_SERVICES
            or item["service"] in services
            or not isinstance(item["imageRef"], str)
            or REPOSITORY_DIGEST.fullmatch(item["imageRef"]) is None
        ):
            fail("application image evidence is invalid")
        services.add(item["service"])
    if not (CURRENT_SERVICES - {"telemetry"}).issubset(services):
        fail("application image evidence is missing a rollback service")


def crosscheck_filesystem(runtime, capacity):
    if runtime["runtime"]["nodeName"] != capacity["nodeName"]:
        fail("runtime and kubelet capacity evidence name different nodes")
    root = runtime["root"]["df"]
    capacity_delta = abs(root["capacityBytes"] - capacity["capacityBytes"])
    used_delta = abs(root["usedBytes"] - capacity["usedBytes"])
    if capacity_delta > max(1024**3, capacity["capacityBytes"] // 50):
        fail("root df capacity differs materially from kubelet nodefs capacity")
    if used_delta > max(2 * 1024**3, capacity["capacityBytes"] // 20):
        fail("root df usage differs materially from kubelet nodefs usage")


def reference_variants(value):
    values = {value}
    if "@sha256:" in value:
        values.add(value.rsplit("@", 1)[1])
    if value.startswith("docker-pullable://"):
        stripped = value.removeprefix("docker-pullable://")
        values.update(reference_variants(stripped))
    if value.startswith("docker://"):
        values.add(value.removeprefix("docker://"))
    return {item for item in values if item}


def immutable_tag_source(value):
    match = re.fullmatch(
        rf"{re.escape(REPOSITORY)}:[a-z][a-z0-9-]*-([0-9a-f]{{40}})",
        value,
    )
    return match.group(1) if match else None


def classify(runtime, candidate_images, protected_sources=None, generation_map=None):
    protected_sources = set(protected_sources or [])
    generation_map = generation_map or {}
    protected_refs = set()
    for item in runtime["containerImageReferences"]:
        protected_refs.update(reference_variants(item["imageRef"]))
        protected_refs.update(reference_variants(item["requestedImage"]))
    for item in runtime["kubernetesImageReferences"]:
        protected_refs.update(reference_variants(item))
    for item in candidate_images:
        protected_refs.update(reference_variants(item["imageRef"]))
        protected_refs.add(item["manifestDigest"])
        protected_refs.add(item["platformDigest"])

    candidates = []
    protected_ids = []
    preserved_ids = []
    candidate_cached_bytes = 0
    for image in runtime["images"]:
        image_refs = {image["id"]}
        for value in image["repoTags"] + image["repoDigests"]:
            image_refs.update(reference_variants(value))
        references = image["repoTags"] + image["repoDigests"]
        owned = bool(references) and bool(image["repoDigests"]) and all(
            value.startswith(f"{REPOSITORY}:")
            or value.startswith(f"{REPOSITORY}@sha256:")
            for value in references
        )
        tag_sources = [immutable_tag_source(value) for value in image["repoTags"]]
        source_attributed = bool(tag_sources) and all(tag_sources)
        digest_attribution = []
        for value in image["repoDigests"]:
            match = REPOSITORY_DIGEST.fullmatch(value)
            digest_attribution.append(
                generation_map.get(match.group(1)) if match else None
            )
        digest_sources = {
            source
            for attribution in digest_attribution
            if attribution is not None
            for source in attribution["sources"]
        }
        if not image["repoTags"] and digest_attribution and all(digest_attribution):
            source_attributed = len(
                {attribution["service"] for attribution in digest_attribution}
            ) == 1
        generation_protected = bool(
            protected_sources & (set(tag_sources) | digest_sources)
        )
        protected = bool(image_refs & protected_refs)
        protected = protected or generation_protected
        if any(
            image_refs
            & {
                item["manifestDigest"],
                item["platformDigest"],
                item["imageRef"],
            }
            for item in candidate_images
        ):
            candidate_cached_bytes += image["sizeBytes"]
        if owned and source_attributed and not protected and not image["pinned"]:
            candidates.append(
                {
                    "id": image["id"],
                    "repoDigests": sorted(image["repoDigests"]),
                    "repoTags": sorted(image["repoTags"]),
                    "sizeBytesEstimateNonAdditive": image["sizeBytes"],
                }
            )
        elif protected:
            protected_ids.append(image["id"])
        else:
            preserved_ids.append(image["id"])
    return {
        "protectedImageIds": sorted(protected_ids),
        "preservedUnknownForeignOrPinnedImageIds": sorted(preserved_ids),
        "criOwnedUnusedImages": sorted(candidates, key=lambda item: item["id"]),
        "candidateCachedImageBytesEstimateNonAdditive": candidate_cached_bytes,
        "imageSizeEstimatesAreNonAdditive": True,
        "rollbackProtectionSource": (
            "bound-ghcr-protected-generations-and-runtime-references"
            if protected_sources
            else "unproven-requires-bound-ghcr-protected-generations"
        ),
        "rollbackProtectionProven": bool(protected_sources),
        "criReclaimRequiresBoundProtectedGenerations": not bool(protected_sources),
        "futureCandidateHeadroomProven": False,
    }


def parse_protected_generations(path, diagnosis, generation_map_path):
    value = load_json(path, "GHCR protected-generation evidence")
    if (
        value.get("schema") != "betstan.ghcr-package-management.v1"
        or value.get("terminal_status") != "VALIDATED"
        or value.get("mode") != "validate"
        or value.get("registry_provider") != "ghcr"
        or value.get("registry_host") != "ghcr.io"
        or value.get("repository") != REPOSITORY
        or value.get("package_visibility") != "public"
        or value.get("repository_linked") is not True
        or str(value.get("candidate_build_run_id")) != diagnosis["ghcrBuildRunId"]
    ):
        fail("GHCR protected-generation evidence identity is invalid")
    sources = value.get("protected_sources")
    if (
        not isinstance(sources, list)
        or not sources
        or not all(isinstance(item, str) and FULL_SHA.fullmatch(item) for item in sources)
        or len(sources) != len(set(sources))
        or diagnosis["sourceSha"] not in sources
    ):
        fail("GHCR protected-generation source set is invalid")
    return sorted(sources), parse_generation_map(generation_map_path, value, sources)


def parse_generation_map(path, summary, protected_sources):
    table = Path(path)
    if table.is_symlink() or not table.is_file():
        fail("GHCR generation map must be a regular file")
    try:
        raw = table.read_bytes()
    except OSError:
        fail("GHCR generation map is unavailable")
    expected = summary.get("generations_sha256")
    if (
        not isinstance(expected, str)
        or not re.fullmatch(r"[0-9a-f]{64}", expected)
        or hashlib.sha256(raw).hexdigest() != expected
    ):
        fail("GHCR generation map checksum does not match the validation summary")
    try:
        lines = raw.decode("utf-8").splitlines()
    except UnicodeDecodeError:
        fail("GHCR generation map is not valid UTF-8")
    if not lines:
        fail("GHCR generation map is empty")
    rows = set()
    sources = set()
    attribution = {}
    for line in lines:
        fields = line.split("\t")
        if len(fields) != 4:
            fail("GHCR generation map must contain four columns")
        source, service, version, digest = fields
        require_sha(source, "GHCR generation source")
        require_positive(version, "GHCR generation version")
        if service not in CURRENT_SERVICES or not IMAGE_ID.fullmatch(digest):
            fail("GHCR generation map service or manifest digest is invalid")
        row = tuple(fields)
        if row in rows:
            fail("GHCR generation map contains a duplicate row")
        rows.add(row)
        sources.add(source)
        if digest not in attribution:
            attribution[digest] = {"service": service, "sources": set()}
        elif attribution[digest]["service"] != service:
            fail("GHCR generation map assigns one digest to multiple services")
        attribution[digest]["sources"].add(source)
    if not set(protected_sources).issubset(sources):
        fail("GHCR generation map is missing a protected source")
    return attribution


def security_state(runtime, classification):
    value = {
        "root": {
            "sourceSha256": hashlib.sha256(
                runtime["root"]["mount"]["source"].encode()
            ).hexdigest(),
            "fsType": runtime["root"]["mount"]["fstype"],
            "capacityBytes": runtime["root"]["mount"]["size"],
        },
        "mongo": {
            "sourceSha256": hashlib.sha256(
                runtime["mongo"]["mount"]["source"].encode()
            ).hexdigest(),
            "fsType": runtime["mongo"]["mount"]["fstype"],
            "capacityBytes": runtime["mongo"]["mount"]["size"],
            "separateFromRoot": runtime["mongo"]["separateFromRoot"],
        },
        "images": sorted(
            [
                {
                    "id": image["id"],
                    "repoTags": sorted(image["repoTags"]),
                    "repoDigests": sorted(image["repoDigests"]),
                    "pinned": image["pinned"],
                }
                for image in runtime["images"]
            ],
            key=lambda item: item["id"],
        ),
        "containerImageReferences": sorted(
            runtime["containerImageReferences"],
            key=lambda item: (
                item["imageRef"],
                item["requestedImage"],
                item["state"],
            ),
        ),
        "kubernetesImageReferences": sorted(runtime["kubernetesImageReferences"]),
        "runtime": runtime["runtime"],
        "reclaimCandidateIds": [
            item["id"] for item in classification["criOwnedUnusedImages"]
        ],
    }
    return checksum(value), value


def public_node_identity(identity):
    return {
        **identity,
        "nodeName": "k3s-node",
        "nodeNameSha256": hashlib.sha256(identity["nodeName"].encode()).hexdigest(),
    }


def sanitized_runtime(runtime, private_node=False):
    result = {
        "root": {
            "mountSourceSha256": hashlib.sha256(
                runtime["root"]["mount"]["source"].encode()
            ).hexdigest(),
            "fsType": runtime["root"]["mount"]["fstype"],
            "capacityBytes": runtime["root"]["df"]["capacityBytes"],
            "usedBytes": runtime["root"]["df"]["usedBytes"],
            "availableBytes": runtime["root"]["df"]["availableBytes"],
            "usedPercent": runtime["root"]["df"]["usedPercent"],
        },
        "mongo": {
            "mountSourceSha256": hashlib.sha256(
                runtime["mongo"]["mount"]["source"].encode()
            ).hexdigest(),
            "fsType": runtime["mongo"]["mount"]["fstype"],
            "capacityBytes": runtime["mongo"]["mount"]["size"],
            "usedBytes": runtime["mongo"]["mount"]["used"],
            "separateFromRoot": runtime["mongo"]["separateFromRoot"],
        },
        "consumers": runtime["consumers"],
        "images": runtime["images"],
        "containerImageReferences": runtime["containerImageReferences"],
        "kubernetesImageReferences": runtime["kubernetesImageReferences"],
        "workload": runtime["workload"],
        "queue": runtime["queue"],
        "publicRead": runtime["publicRead"],
        "runtime": runtime["runtime"],
    }
    if "applicationImages" in runtime:
        result["applicationImages"] = runtime["applicationImages"]
    if private_node:
        result["runtime"] = public_node_identity(result["runtime"])
    return result


def require_storage(condition):
    if not condition:
        raise ValueError("invalid Mongo storage evidence")


def storage_timestamp(value):
    require_storage(isinstance(value, str) and re.fullmatch(
        r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z", value
    ))
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def storage_scope(database, collection="", kind="collection"):
    if database in MONGO_SYSTEM_DATABASES:
        return "system"
    if collection.startswith("system.") and kind != "timeseries-buckets":
        return "system"
    return "application" if database in MONGO_PUBLIC_COLLECTIONS else "unattributed"


def validate_storage_row(row):
    require_storage(row["kind"] in {"collection", "view", "timeseries", "timeseries-buckets"})
    require_storage(row["status"] in {"MEASURED", "NON_STORAGE", "UNAVAILABLE"})
    if row["status"] == "MEASURED":
        require_storage(row["kind"] in {"collection", "timeseries-buckets"})
        require_storage(row["countUnit"] ==
                        ("buckets" if row["kind"] == "timeseries-buckets" else "documents"))
        require_storage(row["errorCode"] is None)
        storage_timestamp(row["observedAt"])
        for key in MONGO_METRICS:
            require_storage(type(row[key]) is int and 0 <= row[key] <= MONGO_SAFE_INTEGER)
    else:
        require_storage(all(row[key] is None for key in MONGO_METRICS))
        require_storage(row["observedAt"] is None and row["countUnit"] is None)
        if row["status"] == "NON_STORAGE":
            require_storage(row["kind"] == "view" and row["errorCode"] is None)
        else:
            require_storage(row["errorCode"] in MONGO_ERRORS)


def storage_totals(storage):
    totals = []
    for scope in ("application", "system", "unattributed"):
        rows = [row for row in storage["collections"]
                if row["scope"] == scope and row["status"] == "MEASURED"]
        complete = storage["status"] == "COMPLETE"
        total = {"scope": scope, "complete": complete, "measuredCollections": len(rows)}
        for field in MONGO_METRICS[1:]:
            value = sum(row[field] for row in rows)
            require_storage(value <= MONGO_SAFE_INTEGER)
            total[field] = value if rows or complete else None
        totals.append(total)
    return totals


def validate_mongo_storage(storage):
    require_storage(isinstance(storage, dict) and set(storage) == {
        "schemaVersion", "expectedServerVersion", "observedServerVersion",
        "startedAt", "finishedAt", "limits", "status", "discoveryComplete",
        "truncated", "errors", "databases", "collections", "totals",
    })
    require_storage(storage["schemaVersion"] == "mongo-collection-storage.v1")
    require_storage(storage["expectedServerVersion"] == "8.2.12")
    version = storage["observedServerVersion"]
    require_storage(version is None or
                    (isinstance(version, str) and re.fullmatch(r"\d+\.\d+\.\d+", version)))
    start, finish = storage["startedAt"], storage["finishedAt"]
    if start is not None:
        require_storage(storage_timestamp(start) <= storage_timestamp(finish))
    else:
        storage_timestamp(finish)
    require_storage(storage["limits"] == MONGO_LIMITS)
    require_storage(storage["status"] in {"COMPLETE", "PARTIAL", "UNAVAILABLE"})
    require_storage(type(storage["discoveryComplete"]) is bool and
                    type(storage["truncated"]) is bool)
    errors = storage["errors"]
    require_storage(isinstance(errors, list) and all(isinstance(item, str) for item in errors))
    require_storage(len(errors) == len(set(errors)) and set(errors) <= MONGO_ERRORS)
    databases, rows = storage["databases"], storage["collections"]
    require_storage(isinstance(databases, list) and len(databases) <= MONGO_LIMITS["databases"])
    require_storage(isinstance(rows, list) and len(rows) <= MONGO_LIMITS["collections"])
    labels = set()
    for database in databases:
        require_storage(isinstance(database, dict) and set(database) ==
                        {"label", "scope", "discoveryComplete"})
        label = database["label"]
        require_storage(isinstance(label, str) and label not in labels and
                        (label in MONGO_PUBLIC_COLLECTIONS or
                         re.fullmatch(r"database-\d{3}", label)))
        require_storage(database["scope"] == storage_scope(label))
        require_storage(type(database["discoveryComplete"]) is bool)
        labels.add(label)
    namespaces = set()
    for row in rows:
        require_storage(isinstance(row, dict) and set(row) == {
            "databaseLabel", "collectionLabel", "scope", "kind", "status", "observedAt",
            "documentCount", "countUnit", "logicalBytes", "allocatedDataBytes",
            "allocatedIndexBytes", "errorCode",
        })
        database, collection = row["databaseLabel"], row["collectionLabel"]
        require_storage(database in labels and isinstance(collection, str) and
                        (collection in MONGO_PUBLIC_COLLECTIONS.get(database, set()) or
                         re.fullmatch(r"collection-\d{3}", collection)))
        require_storage((database, collection) not in namespaces)
        namespaces.add((database, collection))
        require_storage(row["scope"] in {"application", "system", "unattributed"})
        if database in MONGO_SYSTEM_DATABASES:
            require_storage(row["scope"] == "system")
        elif database not in MONGO_PUBLIC_COLLECTIONS:
            require_storage(row["scope"] in {"system", "unattributed"})
        else:
            require_storage(row["scope"] in {"application", "system"})
        validate_storage_row(row)
        require_storage(row["errorCode"] is None or row["errorCode"] in errors)
    if storage["discoveryComplete"]:
        require_storage(not storage["truncated"] and
                        all(item["discoveryComplete"] for item in databases))
    if storage["status"] == "UNAVAILABLE":
        require_storage(not databases and not rows and errors)
    elif storage["status"] == "PARTIAL":
        require_storage(databases and start is not None)
    complete = storage["discoveryComplete"] and not errors
    require_storage((storage["status"] == "COMPLETE") == complete)
    if complete:
        require_storage(version == "8.2.12" and start is not None and
                        all(row["status"] != "UNAVAILABLE" for row in rows))
    require_storage(storage["totals"] == storage_totals(storage))


def unavailable_mongo_storage(code):
    result = {
        "schemaVersion": "mongo-collection-storage.v1",
        "expectedServerVersion": "8.2.12", "observedServerVersion": None,
        "startedAt": None,
        "finishedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "limits": dict(MONGO_LIMITS), "status": "UNAVAILABLE",
        "discoveryComplete": False, "truncated": code == "OUTPUT_LIMIT",
        "errors": [code], "databases": [], "collections": [],
    }
    result["totals"] = storage_totals(result)
    return result


def read_mongo_storage(path, failure=""):
    try:
        input_path = Path(path)
        require_storage(not input_path.is_symlink())
        with input_path.open("rb") as handle:
            data = handle.read(MONGO_LIMITS["outputBytes"] + 1)
        if len(data) > MONGO_LIMITS["outputBytes"]:
            return unavailable_mongo_storage("OUTPUT_LIMIT")
        if failure:
            return unavailable_mongo_storage("TRANSPORT_FAILED")
        raw = json.loads(data)
        require_storage(isinstance(raw, dict) and set(raw) == {
            "schemaVersion", "expectedServerVersion", "observedServerVersion",
            "startedAt", "finishedAt", "limits", "status", "discoveryComplete",
            "truncated", "errors", "databases", "collections",
        })
        require_storage(raw["schemaVersion"] == "mongo-collection-storage-raw.v1")
        require_storage(isinstance(raw["databases"], list) and
                        len(raw["databases"]) <= MONGO_LIMITS["databases"])
        require_storage(isinstance(raw["collections"], list) and
                        len(raw["collections"]) <= MONGO_LIMITS["collections"])
        result = {**raw, "schemaVersion": "mongo-collection-storage.v1",
                  "databases": [], "collections": []}
        database_labels, collection_counts, seen = {}, {}, set()
        for index, database in enumerate(raw["databases"], 1):
            require_storage(isinstance(database, dict) and set(database) == {"name", "complete"})
            name = database["name"]
            require_storage(isinstance(name, str) and 0 < len(name.encode("utf-8")) <= 1024)
            require_storage(name not in database_labels and type(database["complete"]) is bool)
            label = name if name in MONGO_PUBLIC_COLLECTIONS else f"database-{index:03d}"
            database_labels[name] = label
            collection_counts[name] = 0
            result["databases"].append({
                "label": label, "scope": storage_scope(name),
                "discoveryComplete": database["complete"],
            })
        for row in raw["collections"]:
            require_storage(isinstance(row, dict) and set(row) == {
                "database", "collection", "kind", "status", "observedAt",
                "documentCount", "countUnit", "logicalBytes", "allocatedDataBytes",
                "allocatedIndexBytes", "errorCode",
            })
            database, collection = row["database"], row["collection"]
            require_storage(isinstance(database, str) and database in database_labels)
            require_storage(isinstance(collection, str) and
                            0 < len(collection.encode("utf-8")) <= 1024)
            require_storage((database, collection) not in seen)
            seen.add((database, collection))
            validate_storage_row(row)
            require_storage((row["kind"] == "timeseries-buckets") ==
                            collection.startswith("system.buckets."))
            collection_counts[database] += 1
            label = collection if collection in MONGO_PUBLIC_COLLECTIONS.get(database, set()) \
                else f"collection-{collection_counts[database]:03d}"
            projected = {key: value for key, value in row.items()
                         if key not in {"database", "collection"}}
            result["collections"].append({
                **projected, "databaseLabel": database_labels[database],
                "collectionLabel": label,
                "scope": storage_scope(database, collection, row["kind"]),
            })
        result["totals"] = storage_totals(result)
        validate_mongo_storage(result)
        return result
    except (OSError, ValueError, UnicodeError, KeyError, TypeError, RecursionError):
        return unavailable_mongo_storage("TRANSPORT_FAILED" if failure else "MALFORMED_OUTPUT")


BASELINE_HASHES = (
    "identitySha256", "instanceFingerprintSha256", "volumeFingerprintSha256",
    "attachmentFingerprintSha256", "deviceFingerprintSha256", "candidateImagesSha256",
)


def validate_baseline_proof(value, source_sha, control_sha, run_id, candidates):
    require_storage(isinstance(value, dict) and set(value) == {
        "schemaVersion", "sourceSha", "controlSha", "workflowRunId", "observedAt",
        *BASELINE_HASHES,
    })
    require_storage(value["schemaVersion"] == "k3s-observed-baseline.v1")
    require_storage(value["sourceSha"] == source_sha and value["controlSha"] == control_sha)
    require_storage(value["workflowRunId"] == str(run_id))
    storage_timestamp(value["observedAt"])
    for field in BASELINE_HASHES:
        require_storage(isinstance(value[field], str) and
                        re.fullmatch(r"[0-9a-f]{64}", value[field]))
    require_storage(value["candidateImagesSha256"] == checksum(candidates))


def build_baseline_proof(args):
    try:
        cloud = load_json(args.cloud, "private cloud baseline")
        node = load_json(args.node, "private node baseline")
        candidates = parse_candidate_images(args.candidate_images)
        require_storage(set(cloud) == {
            "instanceId", "instanceFingerprint", "volumeId", "attachmentId",
            "device", "volumeSizeBytes",
        })
        for key in ("instanceId", "volumeId", "attachmentId"):
            require_storage(isinstance(cloud[key], str) and
                            re.fullmatch(r"ocid1\.[a-z0-9.-]+", cloud[key]))
        require_storage(cloud["instanceFingerprint"] ==
                        hashlib.sha256(cloud["instanceId"].encode()).hexdigest())
        require_storage(cloud["device"] == "/dev/oracleoci/oraclevdb" and
                        cloud["volumeSizeBytes"] == 50 * 1073741824)
        require_storage(node["schemaVersion"] == "k3s-baseline-node.v1")
        require_storage(node["expectedNode"] == args.expected_node)
        require_storage(isinstance(node["nodes"], list) and len(node["nodes"]) == 1)
        identity = node["nodes"][0]
        require_storage(identity["name"] == args.expected_node and identity["ready"] is True)
        require_storage(isinstance(identity["uid"], str) and identity["uid"])
        require_storage(node["requestedDevice"] == cloud["device"])
        device = node["resolvedDevice"]
        require_storage(isinstance(device, str) and re.fullmatch(r"/dev/[A-Za-z0-9_-]+", device))
        require_storage(node["mountedDevice"] == device)
        block = node["blockDevice"]
        require_storage(block["path"] == device and block["type"] == "disk" and
                        block["size"] == cloud["volumeSizeBytes"])
        require_storage(isinstance(block["deviceNumber"], str) and
                        re.fullmatch(r"[0-9]+:[0-9]+", block["deviceNumber"]))
        require_storage(isinstance(node["rootDeviceNumber"], str) and
                        re.fullmatch(r"[0-9]+:[0-9]+", node["rootDeviceNumber"]))
        require_storage(block["deviceNumber"] != node["rootDeviceNumber"])
        require_storage(node["mongoMount"]["target"] == "/var/lib/betstan/mongo" and
                        node["mongoMount"]["fstype"] == "ext4")
        claim, volume = node["claim"], node["volume"]
        require_storage(claim["name"] == volume["name"] == claim["volumeName"] ==
                        "gaming-auth-mongo-data")
        require_storage(claim["phase"] == volume["phase"] == "Bound")
        require_storage(volume["localPath"] == "/var/lib/betstan/mongo")
        require_storage(volume["claim"]["namespace"] == "betstan-oci" and
                        volume["claim"]["name"] == claim["name"] and
                        volume["claim"]["uid"] == claim["uid"] and
                        isinstance(claim["uid"], str) and claim["uid"])
        expected = {f"gaming-{item['service']}": item for item in candidates}
        auxiliaries = {"gaming-auth-mongo", "gaming-rabbitmq"}
        deployments = node["deployments"]
        require_storage(isinstance(deployments, list) and len(deployments) <= 64)
        app_deployments = {}
        for deployment in deployments:
            name = deployment["name"]
            require_storage(isinstance(name, str) and name.endswith("-depl"))
            app = name[:-5]
            if app in auxiliaries:
                continue
            require_storage(app in expected and app not in app_deployments)
            require_storage(deployment["deleting"] is False)
            for field in ("generation", "observedGeneration", "replicas", "readyReplicas",
                          "availableReplicas", "updatedReplicas"):
                require_storage(type(deployment[field]) is int and deployment[field] >= 0)
            require_storage(deployment["replicas"] > 0 and
                            deployment["observedGeneration"] == deployment["generation"])
            require_storage(all(deployment[field] >= deployment["replicas"]
                                for field in ("readyReplicas", "availableReplicas", "updatedReplicas")))
            require_storage(deployment["containers"] ==
                            [{"name": app, "image": expected[app]["imageRef"]}])
            require_storage(isinstance(deployment["uid"], str) and deployment["uid"])
            app_deployments[app] = deployment
        require_storage(set(app_deployments) == set(expected))
        require_storage(isinstance(node["pods"], list) and len(node["pods"]) <= 128)
        app_pods = {name: [] for name in expected}
        mongo_pods = []
        for pod in node["pods"]:
            if pod["phase"] in {"Succeeded", "Failed"}:
                continue
            app = pod["app"]
            require_storage(app in expected or app in auxiliaries)
            if app == "gaming-rabbitmq":
                continue
            require_storage(pod["deleting"] is False)
            require_storage(pod["phase"] == "Running" and pod["ready"] is True and
                            pod["nodeName"] == args.expected_node)
            require_storage(isinstance(pod["uid"], str) and pod["uid"])
            require_storage(len(pod["containers"]) == len(pod["statuses"]) == 1)
            container, status = pod["containers"][0], pod["statuses"][0]
            require_storage(container["name"] == status["name"] == app and status["ready"] is True)
            if app == "gaming-auth-mongo":
                mongo_pods.append(pod)
                require_storage(container["defaultCommand"] is True)
                mounts = [item for item in container["mounts"] if item["mountPath"] == "/data/db"]
                require_storage(len(mounts) == 1)
                mount = mounts[0]
                require_storage(mount["readOnly"] is False and mount["subPath"] == "" and
                                mount["subPathExpr"] == "")
                volumes = [item for item in pod["volumes"] if item["name"] == mount["name"]]
                require_storage(len(volumes) == 1 and volumes[0]["claimName"] == claim["name"])
                continue
            candidate = expected[app]
            require_storage(container["image"] == candidate["imageRef"])
            require_storage(isinstance(status["imageID"], str) and any(
                status["imageID"].endswith("@" + digest)
                for digest in (candidate["manifestDigest"], candidate["platformDigest"])
            ))
            app_pods[app].append({
                "uid": pod["uid"], "image": container["image"], "imageID": status["imageID"],
            })
        require_storage(len(mongo_pods) == 1)
        require_storage(all(len(app_pods[name]) >= app_deployments[name]["replicas"]
                            for name in expected))
        stable = {
            "cloud": cloud, "node": identity, "device": device,
            "deviceNumber": block["deviceNumber"], "rootDeviceNumber": node["rootDeviceNumber"],
            "claimUid": claim["uid"], "mongoPodUid": mongo_pods[0]["uid"],
            "deployments": [app_deployments[name] for name in sorted(expected)],
            "pods": {name: sorted(app_pods[name], key=lambda row: row["uid"])
                     for name in sorted(expected)},
        }
        proof = {
            "schemaVersion": "k3s-observed-baseline.v1",
            "sourceSha": require_sha(args.source_sha, "baseline subject SHA"),
            "controlSha": require_sha(args.control_sha, "baseline control SHA"),
            "workflowRunId": require_positive(args.workflow_run_id, "baseline workflow run"),
            "observedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "identitySha256": checksum(stable),
            "instanceFingerprintSha256": cloud["instanceFingerprint"],
            "volumeFingerprintSha256": hashlib.sha256(cloud["volumeId"].encode()).hexdigest(),
            "attachmentFingerprintSha256": hashlib.sha256(cloud["attachmentId"].encode()).hexdigest(),
            "deviceFingerprintSha256": hashlib.sha256(device.encode()).hexdigest(),
            "candidateImagesSha256": checksum(candidates),
        }
        validate_baseline_proof(proof, args.source_sha, args.control_sha, args.workflow_run_id, candidates)
    except (KeyError, TypeError, ValueError, IndexError, RecursionError):
        fail("historical baseline identity, storage binding, or live image generation is invalid")
    Path(args.output).write_text(canonical(proof) + "\n", encoding="utf-8")


def validate_diagnosis(value, observation=False):
    required = {
        "schemaVersion",
        "phase",
        "sourceSha",
        "infrastructureRunId",
        "ghcrBuildRunId",
        "workflowRunId",
        "workflowRunAttempt",
        "thresholdPercent",
        "kubeletCapacity",
        "runtime",
        "candidateImages",
        "protection",
        "securityStateSha256",
        "terminalStatus",
        "contentChecksumSha256",
    }
    version_two = value.get("schemaVersion") == "k3s-node-disk-diagnosis.v2"
    if version_two:
        required.add("mongoStorage")
    if observation:
        required.update(("controlSha", "baselineValidation"))
    if set(value) != required:
        fail("diagnosis manifest has an unexpected schema")
    validate_checksum(value, "diagnosis manifest")
    if (
        value["schemaVersion"] not in {"k3s-node-disk-diagnosis.v1", "k3s-node-disk-diagnosis.v2"}
        or value["phase"] != "diagnose-disk"
        or value["workflowRunAttempt"] != "1"
        or value["thresholdPercent"] != THRESHOLD
        or value["terminalStatus"] != ("OBSERVED" if observation else "DIAGNOSED")
    ):
        fail("diagnosis manifest identity is invalid")
    require_sha(value["sourceSha"], "diagnosis source SHA")
    if observation:
        require_sha(value["controlSha"], "observation control SHA")
        if not version_two or value["controlSha"] == value["sourceSha"]:
            fail("historical observation control and subject identities are invalid")
        try:
            proofs = value["baselineValidation"]
            require_storage(isinstance(proofs, dict) and set(proofs) == {"before", "after"})
            for proof in proofs.values():
                validate_baseline_proof(proof, value["sourceSha"], value["controlSha"],
                                        value["workflowRunId"], value["candidateImages"])
            require_storage(all(proofs["before"][key] == proofs["after"][key]
                                for key in BASELINE_HASHES))
            require_storage(storage_timestamp(proofs["before"]["observedAt"]) <=
                            storage_timestamp(proofs["after"]["observedAt"]))
        except (KeyError, TypeError, ValueError):
            fail("historical observation baseline proof is missing or drifted")
    for name in ("infrastructureRunId", "ghcrBuildRunId", "workflowRunId"):
        require_positive(value[name], f"diagnosis {name}")
    if not re.fullmatch(r"[0-9a-f]{64}", value["securityStateSha256"]):
        fail("diagnosis security-state checksum is invalid")
    capacity = value["kubeletCapacity"]
    if version_two:
        try:
            validate_mongo_storage(value["mongoStorage"])
            identity = value["runtime"]["runtime"]
            fingerprint = capacity["nodeNameSha256"]
            require_storage(isinstance(fingerprint, str) and
                            re.fullmatch(r"[0-9a-f]{64}", fingerprint))
            require_storage(identity["nodeNameSha256"] == fingerprint and
                            identity["nodeName"] == capacity["nodeName"] == "k3s-node")
            require_storage(set(identity) == {
                "nodeName", "nodeNameSha256", "k3sVersion", "containerRuntimeVersion", "k3sActive",
            })
            capacity = {key: item for key, item in capacity.items() if key != "nodeNameSha256"}
        except (ValueError, KeyError, TypeError):
            fail("Mongo storage or public node evidence is malformed")
    validate_capacity(capacity)
    validate_candidate_images(value["candidateImages"])
    protection = value["protection"]
    if (
        not isinstance(protection, dict)
        or protection.get("imageSizeEstimatesAreNonAdditive") is not True
        or protection.get("futureCandidateHeadroomProven") is not False
        or protection.get("rollbackProtectionProven") is not False
        or protection.get("rollbackProtectionSource")
        != "unproven-requires-bound-ghcr-protected-generations"
        or protection.get("criReclaimRequiresBoundProtectedGenerations") is not True
        or not isinstance(protection.get("criOwnedUnusedImages"), list)
    ):
        fail("diagnosis protection evidence is malformed")


def build_diagnosis(args):
    runtime = load_json(args.runtime, "runtime snapshot")
    capacity = load_json(args.capacity, "kubelet capacity evidence")
    validate_runtime(runtime)
    validate_capacity(capacity)
    crosscheck_filesystem(runtime, capacity)
    candidate_images = parse_candidate_images(args.candidate_images)
    classification = classify(runtime, candidate_images)
    state_sha, _ = security_state(runtime, classification)
    storage_path = getattr(args, "mongo_storage", None)
    content = {
            "schemaVersion": "k3s-node-disk-diagnosis.v2" if storage_path else "k3s-node-disk-diagnosis.v1",
            "phase": "diagnose-disk",
            "sourceSha": require_sha(args.source_sha, "source SHA"),
            "infrastructureRunId": require_positive(
                args.infrastructure_run_id, "infrastructure run ID"
            ),
            "ghcrBuildRunId": require_positive(
                args.ghcr_build_run_id, "GHCR build run ID"
            ),
            "workflowRunId": require_positive(args.workflow_run_id, "workflow run ID"),
            "workflowRunAttempt": "1",
            "thresholdPercent": THRESHOLD,
            "kubeletCapacity": public_node_identity(capacity) if storage_path else capacity,
            "runtime": sanitized_runtime(runtime, private_node=bool(storage_path)),
            "candidateImages": candidate_images,
            "protection": classification,
            "securityStateSha256": state_sha,
            "terminalStatus": "DIAGNOSED",
        }
    if storage_path:
        content["mongoStorage"] = read_mongo_storage(
            storage_path, getattr(args, "mongo_storage_failure", "")
        )
    control_sha = getattr(args, "control_sha", None) or args.source_sha
    observation = control_sha != args.source_sha
    if observation:
        if not storage_path or not getattr(args, "baseline_before", None) or \
                not getattr(args, "baseline_after", None):
            fail("historical observations require fresh before/after baseline proofs")
        content.update({
            "controlSha": require_sha(control_sha, "observation control SHA"),
            "terminalStatus": "OBSERVED",
            "baselineValidation": {
                "before": load_json(args.baseline_before, "before-observation baseline"),
                "after": load_json(args.baseline_after, "after-observation baseline"),
            },
        })
    result = add_checksum(content)
    validate_diagnosis(result, observation=observation)
    Path(args.output).write_text(canonical(result) + "\n", encoding="utf-8")


def selected_ids(raw):
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        fail("selected image IDs are malformed JSON")
    if (
        not isinstance(value, list)
        or len(value) != len(set(value))
        or not all(isinstance(item, str) and IMAGE_ID.fullmatch(item) for item in value)
    ):
        fail("selected image IDs must be a unique array of exact CRI IDs")
    return value


def validate_fresh_against_diagnosis(diagnosis, runtime, capacity):
    validate_runtime(runtime)
    validate_capacity(capacity)
    crosscheck_filesystem(runtime, capacity)
    if diagnosis["schemaVersion"] == "k3s-node-disk-diagnosis.v2":
        if public_node_identity(runtime["runtime"]) != diagnosis["runtime"]["runtime"]:
            fail("runtime node identity drifted since diagnosis")
    classification = classify(runtime, diagnosis["candidateImages"])
    state_sha, _ = security_state(runtime, classification)
    if state_sha != diagnosis["securityStateSha256"]:
        fail("runtime ownership, references, mounts, or identity drifted since diagnosis")
    return classification


def journal_bytes(runtime):
    consumers = runtime.get("consumers")
    if not isinstance(consumers, list):
        fail("system journal evidence is missing")
    journals = [
        item for item in consumers
        if isinstance(item, dict) and item.get("category") == "system-journal"
    ]
    if len(journals) != 1:
        fail("system journal evidence is missing or ambiguous")
    journal = journals[0]
    if (
        set(journal) != {"category", "path", "bytes", "isDirectory", "onRootFilesystem"}
        or journal["path"] != JOURNAL_PATH
        or journal["isDirectory"] is not True
        or journal["onRootFilesystem"] is not True
        or type(journal["bytes"]) is not int
        or journal["bytes"] < 0
    ):
        fail("system journal is not a real directory on the root filesystem")
    return journal["bytes"]


def plan_reclaim(args):
    diagnosis = load_json(args.diagnosis, "diagnosis manifest")
    validate_diagnosis(diagnosis)
    runtime = load_json(args.runtime, "fresh runtime snapshot")
    capacity = load_json(args.capacity, "fresh kubelet capacity")
    classification = validate_fresh_against_diagnosis(diagnosis, runtime, capacity)
    ids = selected_ids(args.image_ids)
    if args.category == "apt-package-cache":
        if ids:
            fail("apt package-cache reclaim cannot select image IDs")
        apt = next(
            item for item in runtime["consumers"]
            if item["category"] == "apt-package-cache"
        )
        if apt["bytes"] <= 0:
            fail("apt package-cache has no evidenced reclaim candidate")
    elif args.category == "system-journal":
        if ids:
            fail("system journal reclaim cannot select image IDs")
        bound_bytes = journal_bytes(diagnosis["runtime"])
        fresh_bytes = journal_bytes(runtime)
        if min(bound_bytes, fresh_bytes) <= JOURNAL_TARGET_BYTES:
            fail("system journal does not exceed the fixed vacuum target")
        # Gross bytes are only an impossibility bound, not predicted recoverability.
        excess = max(
            0,
            runtime["root"]["df"]["usedBytes"]
            - runtime["root"]["df"]["capacityBytes"] * THRESHOLD // 100,
            capacity["usedBytes"] - capacity["capacityBytes"] * THRESHOLD // 100,
        )
        if fresh_bytes < excess:
            fail("system journal bytes cannot cover the fresh filesystem excess")
    elif args.category == "cri-owned-unused-images":
        if not ids:
            fail("CRI reclaim requires at least one exact image ID")
        if not args.protected_generations:
            fail("CRI reclaim requires bound GHCR protected-generation evidence")
        if not args.generation_map:
            fail("CRI reclaim requires a bound GHCR generation map")
        protected_sources, generation_map = parse_protected_generations(
            args.protected_generations, diagnosis, args.generation_map
        )
        proven_classification = classify(
            runtime, diagnosis["candidateImages"], protected_sources, generation_map
        )
        candidates = {
            item["id"] for item in proven_classification["criOwnedUnusedImages"]
        }
        if not set(ids).issubset(candidates):
            fail(
                "selected CRI image IDs are not exact owned unused candidates "
                "after protected-generation validation"
            )
    else:
        fail("reclaim category is unsupported")
    plan = add_checksum(
        {
            "schemaVersion": "k3s-node-disk-reclaim-plan.v1",
            "sourceSha": diagnosis["sourceSha"],
            "diagnosisWorkflowRunId": diagnosis["workflowRunId"],
            "category": args.category,
            "selectedImageIds": sorted(ids),
            "securityStateSha256": diagnosis["securityStateSha256"],
            "preRootUsedBytes": runtime["root"]["df"]["usedBytes"],
            "preRootUsedPercent": runtime["root"]["df"]["usedPercent"],
            "terminalStatus": "AUTHORIZED",
        }
    )
    Path(args.output).write_text(canonical(plan) + "\n", encoding="utf-8")


def finalize_reclaim(args):
    diagnosis = load_json(args.diagnosis, "diagnosis manifest")
    validate_diagnosis(diagnosis)
    post = load_json(args.post_runtime, "post-reclaim runtime snapshot")
    capacity = load_json(args.post_capacity, "post-reclaim kubelet capacity")
    validate_runtime(post)
    validate_capacity(capacity)
    crosscheck_filesystem(post, capacity)
    ids = sorted(selected_ids(args.image_ids))
    mutation_succeeded = args.mutation_succeeded == "true"
    before = diagnosis["runtime"]
    post_ids = {item["id"] for item in post["images"]}
    before_ids = {item["id"] for item in before["images"]}
    removed = sorted(before_ids - post_ids)
    raw_added = sorted(post_ids - before_ids)
    unexpected_added = raw_added
    stable = (
        before["root"]["mountSourceSha256"]
        == hashlib.sha256(post["root"]["mount"]["source"].encode()).hexdigest()
        and before["mongo"]["mountSourceSha256"]
        == hashlib.sha256(post["mongo"]["mount"]["source"].encode()).hexdigest()
        and before["mongo"]["separateFromRoot"] is True
        and before["containerImageReferences"] == post["containerImageReferences"]
        and before["kubernetesImageReferences"] == post["kubernetesImageReferences"]
        and before["runtime"] == (
            public_node_identity(post["runtime"])
            if diagnosis["schemaVersion"] == "k3s-node-disk-diagnosis.v2"
            else post["runtime"]
        )
        and before["workload"]["restartCount"] == post["workload"]["restartCount"]
        and post["workload"]["unhealthyPodCount"] == 0
        and before["queue"]["queueCount"] == post["queue"]["queueCount"]
        and post["queue"]["consumersHealthy"] is True
        and all(item["status"] == 200 for item in post["publicRead"])
    )
    if args.category == "cri-owned-unused-images":
        category_converged = removed == ids and not unexpected_added
    elif args.category in {"apt-package-cache", "system-journal"}:
        if ids:
            fail("non-CRI reclaim cannot select image IDs")
        proven_candidate_ids = set()
        for candidate in diagnosis["candidateImages"]:
            try:
                residency = resident_image(post, candidate["imageRef"])
            except ValueError:
                continue
            proven_candidate_ids.add(residency["residentImageId"])
        unexpected_added = sorted(set(raw_added) - proven_candidate_ids)
        if args.category == "system-journal":
            if not getattr(args, "pre_runtime", None):
                fail("system journal finalization requires the fresh pre-mutation snapshot")
            fresh = load_json(args.pre_runtime, "pre-reclaim runtime snapshot")
            validate_runtime(fresh)
            fresh_state, _ = security_state(fresh, classify(fresh, diagnosis["candidateImages"]))
            if fresh_state != diagnosis["securityStateSha256"]:
                fail("pre-reclaim journal runtime identity differs from diagnosis")
            before_bytes = journal_bytes(before)
            fresh_bytes = journal_bytes(fresh)
            post_bytes = journal_bytes(post)
            cleanup_converged = (
                min(before_bytes, fresh_bytes) > JOURNAL_TARGET_BYTES
                and post_bytes < min(before_bytes, fresh_bytes)
            )
            stable = stable and (
                before["root"]["fsType"] == post["root"]["mount"]["fstype"]
                and before["root"]["capacityBytes"] == post["root"]["df"]["capacityBytes"]
                and before["root"]["capacityBytes"] == post["root"]["mount"]["size"]
                and before["mongo"]["fsType"] == post["mongo"]["mount"]["fstype"]
                and before["mongo"]["capacityBytes"] == post["mongo"]["mount"]["size"]
                and before["workload"] == post["workload"]
                and before["queue"] == post["queue"]
                and before["publicRead"] == post["publicRead"]
                and before.get("applicationImages") == post.get("applicationImages")
            )
        else:
            before_bytes = next(
                item["bytes"] for item in before["consumers"]
                if item["category"] == args.category
            )
            post_bytes = next(
                item["bytes"] for item in post["consumers"]
                if item["category"] == args.category
            )
            cleanup_converged = post_bytes <= before_bytes
        category_converged = not removed and not unexpected_added and cleanup_converged
    else:
        fail("reclaim category is unsupported")
    within_limit = capacity["withinLimit"] is True
    if args.category == "system-journal":
        within_limit = within_limit and raw_root_within_limit(post)
    success = mutation_succeeded and category_converged and stable and within_limit
    result = add_checksum(
        {
            "schemaVersion": "k3s-node-disk-reclaim.v1",
            "phase": "reclaim-disk",
            "sourceSha": diagnosis["sourceSha"],
            "diagnosisWorkflowRunId": diagnosis["workflowRunId"],
            "category": args.category,
            "selectedImageIds": ids,
            "removedImageIds": removed,
            "unexpectedAddedImageIds": unexpected_added,
            "mutationCommandSucceeded": mutation_succeeded,
            "categoryConverged": category_converged,
            "securityRelevantStateStable": stable,
            "thresholdPercent": THRESHOLD,
            "postKubeletCapacity": capacity,
            "actualRootUsedBytesBefore": before["root"]["usedBytes"],
            "actualRootUsedBytesAfter": post["root"]["df"]["usedBytes"],
            "actualMeasuredRootBytesFreed": max(
                0, before["root"]["usedBytes"] - post["root"]["df"]["usedBytes"]
            ),
            "imageSizeEstimatesWereNonAdditive": True,
            "futureCandidateHeadroomProven": False,
            "terminalStatus": "RECLAIMED" if success else "INCOMPLETE",
        }
    )
    Path(args.output).write_text(canonical(result) + "\n", encoding="utf-8")
    if not success:
        fail("reclaim did not satisfy the fixed post-state contract")


def validate_reclaim_result(value):
    required = {
        "schemaVersion",
        "phase",
        "sourceSha",
        "diagnosisWorkflowRunId",
        "category",
        "selectedImageIds",
        "removedImageIds",
        "unexpectedAddedImageIds",
        "mutationCommandSucceeded",
        "categoryConverged",
        "securityRelevantStateStable",
        "thresholdPercent",
        "postKubeletCapacity",
        "actualRootUsedBytesBefore",
        "actualRootUsedBytesAfter",
        "actualMeasuredRootBytesFreed",
        "imageSizeEstimatesWereNonAdditive",
        "futureCandidateHeadroomProven",
        "terminalStatus",
        "contentChecksumSha256",
    }
    if set(value) != required:
        fail("reclaim result has an unexpected schema")
    validate_checksum(value, "reclaim result")
    if (
        value["schemaVersion"] != "k3s-node-disk-reclaim.v1"
        or value["phase"] != "reclaim-disk"
        or value["terminalStatus"] != "RECLAIMED"
        or value["thresholdPercent"] != THRESHOLD
        or value["mutationCommandSucceeded"] is not True
        or value["categoryConverged"] is not True
        or value["securityRelevantStateStable"] is not True
        or value["imageSizeEstimatesWereNonAdditive"] is not True
        or value["futureCandidateHeadroomProven"] is not False
    ):
        fail("reclaim result is not release eligible")
    require_sha(value["sourceSha"], "reclaim source SHA")
    require_positive(value["diagnosisWorkflowRunId"], "reclaim diagnosis run")
    validate_capacity(value["postKubeletCapacity"])
    for name in (
        "actualRootUsedBytesBefore",
        "actualRootUsedBytesAfter",
        "actualMeasuredRootBytesFreed",
    ):
        if type(value[name]) is not int or value[name] < 0:
            fail(f"reclaim {name} is invalid")
    for name in ("selectedImageIds", "removedImageIds", "unexpectedAddedImageIds"):
        if (
            not isinstance(value[name], list)
            or len(value[name]) != len(set(value[name]))
            or not all(isinstance(item, str) and IMAGE_ID.fullmatch(item) for item in value[name])
        ):
            fail(f"reclaim {name} is invalid")


def resident_image(runtime, image_ref):
    matches = [
        (image, digest)
        for image in runtime["images"]
        for digest in image["repoDigests"]
        if digest == image_ref
    ]
    if len(matches) != 1:
        raise ValueError(f"immutable CRI residency is not unique for {image_ref}")
    image, digest = matches[0]
    return {
        "residentImageId": image["id"],
        "residentRepoDigest": digest,
    }


def checkpoint_residency(runtime, candidate_images, rollback_images=None):
    candidate_residency = []
    for item in candidate_images:
        candidate_residency.append(
            {
                **item,
                **resident_image(runtime, item["imageRef"]),
            }
        )
    if rollback_images is None:
        rollback_images = runtime["applicationImages"]
    rollback_residency = []
    for item in sorted(rollback_images, key=lambda row: row["service"]):
        rollback_residency.append(
            {
                "service": item["service"],
                "imageRef": item["imageRef"],
                **resident_image(runtime, item["imageRef"]),
            }
        )
    return candidate_residency, rollback_residency


# Kernel block-device names (for example /dev/sdX) are not persistent across
# node reboots. They remain sealed as evidence, while revalidation relies on
# node, filesystem type/capacity, separation and runtime identity.
REBOOT_VOLATILE_IDENTITY_KEYS = frozenset(
    {"rootMountSourceSha256", "mongoMountSourceSha256"}
)
STORAGE_IDENTITY_KEYS = frozenset(
    {"rootFsUuidSha256", "mongoFsUuidSha256", "mongoVolumeIdSha256"}
)


def checkpoint_stable_identity(runtime, capacity):
    identity = {
        "nodeNameSha256": hashlib.sha256(capacity["nodeName"].encode()).hexdigest(),
        "rootMountSourceSha256": hashlib.sha256(
            runtime["root"]["mount"]["source"].encode()
        ).hexdigest(),
        "rootFsType": runtime["root"]["mount"]["fstype"],
        "rootMountCapacityBytes": runtime["root"]["mount"]["size"],
        "mongoMountSourceSha256": hashlib.sha256(
            runtime["mongo"]["mount"]["source"].encode()
        ).hexdigest(),
        "mongoFsType": runtime["mongo"]["mount"]["fstype"],
        "mongoMountCapacityBytes": runtime["mongo"]["mount"]["size"],
        "mongoSeparateFromRoot": runtime["mongo"]["separateFromRoot"],
        "k3sVersion": runtime["runtime"]["k3sVersion"],
        "containerRuntimeVersion": runtime["runtime"]["containerRuntimeVersion"],
        "k3sActive": runtime["runtime"]["k3sActive"],
    }
    for label in ("root", "mongo"):
        if "uuid" in runtime[label]["mount"]:
            identity[f"{label}FsUuidSha256"] = hashlib.sha256(
                runtime[label]["mount"]["uuid"].encode()
            ).hexdigest()
    if "volumeIdSha256" in runtime["mongo"]:
        identity["mongoVolumeIdSha256"] = runtime["mongo"]["volumeIdSha256"]
    return identity


def checkpoint_root(capacity):
    return {
        "capacityBytes": capacity["capacityBytes"],
        "usedBytes": capacity["usedBytes"],
    }


def raw_root_within_limit(runtime):
    root = runtime["root"]["df"]
    return root["usedBytes"] * 100 <= root["capacityBytes"] * THRESHOLD


def validate_release_checkpoint(value):
    common = {
        "schemaVersion",
        "sourceSha",
        "controlSha",
        "infrastructureRunId",
        "ghcrBuildRunId",
        "producerRunId",
        "producerRunAttempt",
        "runtimeMode",
        "disposition",
        "terminalStatus",
        "contentChecksumSha256",
    }
    if value.get("runtimeMode") == "oke":
        if set(value) != common:
            fail("OKE release checkpoint contains fabricated disk fields")
        validate_checksum(value, "release checkpoint")
        if (
            value["schemaVersion"] != "k3s-release-disk-checkpoint.v1"
            or value["producerRunAttempt"] != "1"
            or value["disposition"] != "NOT_APPLICABLE"
            or value["terminalStatus"] != "RELEASE_ELIGIBLE"
        ):
            fail("OKE release checkpoint identity is invalid")
        require_sha(value["sourceSha"], "release checkpoint source SHA")
        require_sha(value["controlSha"], "release checkpoint control SHA")
        if value["sourceSha"] != value["controlSha"]:
            fail("OKE release checkpoint was not produced from current control")
        for name in ("infrastructureRunId", "ghcrBuildRunId", "producerRunId"):
            require_positive(value[name], f"release checkpoint {name}")
        if value["producerRunId"] != value["infrastructureRunId"]:
            fail("OKE release checkpoint producer and infrastructure run differ")
        return

    required = common | {
        "root",
        "thresholdPercent",
        "stableIdentity",
        "candidateResidency",
        "rollbackResidency",
        "publicStateStatus",
        "diagnosisRunId",
        "diagnosisChecksumSha256",
        "reclaimRunId",
        "reclaimChecksumSha256",
        "reclaimCategory",
    }
    if set(value) != required:
        fail("k3s release checkpoint has an unexpected schema")
    validate_checksum(value, "release checkpoint")
    if (
        value["schemaVersion"] != "k3s-release-disk-checkpoint.v1"
        or value["runtimeMode"] != "k3s"
        or value["producerRunAttempt"] != "1"
        or value["disposition"] not in {"READY_NO_RECLAIM", "READY_RECLAIMED"}
        or value["terminalStatus"] != "RELEASE_ELIGIBLE"
        or value["thresholdPercent"] != THRESHOLD
        or value["publicStateStatus"] not in {"PASS", "HELD"}
    ):
        fail("k3s release checkpoint identity is invalid")
    # HELD: produced while production was fenced, so public reads and queue
    # consumers were not observed; consumers revalidate fresh node state.
    if value["publicStateStatus"] == "HELD" and (
        value["disposition"] != "READY_NO_RECLAIM"
        or value["producerRunId"] != value["infrastructureRunId"]
    ):
        fail("held release checkpoint lineage is invalid")
    require_sha(value["sourceSha"], "release checkpoint source SHA")
    require_sha(value["controlSha"], "release checkpoint control SHA")
    if value["sourceSha"] != value["controlSha"]:
        fail("k3s release checkpoint was not produced from current control")
    for name in ("infrastructureRunId", "ghcrBuildRunId", "producerRunId"):
        require_positive(value[name], f"release checkpoint {name}")
    root = value["root"]
    if (
        not isinstance(root, dict)
        or set(root) != {"capacityBytes", "usedBytes"}
        or type(root["capacityBytes"]) is not int
        or root["capacityBytes"] <= 0
        or type(root["usedBytes"]) is not int
        or root["usedBytes"] < 0
        or root["usedBytes"] > root["capacityBytes"]
        or root["usedBytes"] * 100 > root["capacityBytes"] * THRESHOLD
    ):
        fail("release checkpoint byte threshold evidence is invalid")
    identity = value["stableIdentity"]
    identity_keys = {
        "nodeNameSha256",
        "rootMountSourceSha256",
        "rootFsType",
        "rootMountCapacityBytes",
        "mongoMountSourceSha256",
        "mongoFsType",
        "mongoMountCapacityBytes",
        "mongoSeparateFromRoot",
        "k3sVersion",
        "containerRuntimeVersion",
        "k3sActive",
    }
    if (
        not isinstance(identity, dict)
        or set(identity) not in (identity_keys, identity_keys | STORAGE_IDENTITY_KEYS)
        or not re.fullmatch(r"[0-9a-f]{64}", str(identity["nodeNameSha256"]))
        or not re.fullmatch(
            r"[0-9a-f]{64}", str(identity["rootMountSourceSha256"])
        )
        or not re.fullmatch(
            r"[0-9a-f]{64}", str(identity["mongoMountSourceSha256"])
        )
        or not isinstance(identity["rootFsType"], str)
        or not identity["rootFsType"]
        or not isinstance(identity["mongoFsType"], str)
        or not identity["mongoFsType"]
        or type(identity["rootMountCapacityBytes"]) is not int
        or identity["rootMountCapacityBytes"] <= 0
        or type(identity["mongoMountCapacityBytes"]) is not int
        or identity["mongoMountCapacityBytes"] <= 0
        or identity["mongoSeparateFromRoot"] is not True
        or identity["rootMountSourceSha256"]
        == identity["mongoMountSourceSha256"]
        or not isinstance(identity["k3sVersion"], str)
        or not re.fullmatch(r"k3s version v[0-9][^\r\n]*", identity["k3sVersion"])
        or not isinstance(identity["containerRuntimeVersion"], str)
        or not re.fullmatch(
            r"containerd://[A-Za-z0-9.+_-]+",
            identity["containerRuntimeVersion"],
        )
        or identity["k3sActive"] is not True
        or identity["rootMountCapacityBytes"] != root["capacityBytes"]
    ):
        fail("release checkpoint stable identity is invalid")
    if STORAGE_IDENTITY_KEYS <= identity.keys() and (
        any(
            not isinstance(identity[key], str)
            or re.fullmatch(r"[0-9a-f]{64}", identity[key]) is None
            for key in STORAGE_IDENTITY_KEYS
        )
        or identity["rootFsUuidSha256"] == identity["mongoFsUuidSha256"]
    ):
        fail("release checkpoint storage identity is invalid")
    candidates = value["candidateResidency"]
    if not isinstance(candidates, list):
        fail("release checkpoint candidate residency is malformed")
    plain_candidates = []
    for item in candidates:
        if not isinstance(item, dict) or set(item) != {
            "service",
            "imageRef",
            "manifestDigest",
            "platformDigest",
            "residentImageId",
            "residentRepoDigest",
        }:
            fail("release checkpoint candidate residency has an unexpected schema")
        plain_candidates.append(
            {key: item[key] for key in (
                "service", "imageRef", "manifestDigest", "platformDigest"
            )}
        )
        if (
            not IMAGE_ID.fullmatch(str(item["residentImageId"]))
            or item["residentRepoDigest"] != item["imageRef"]
        ):
            fail("release checkpoint candidate CRI identity is invalid")
    validate_candidate_images(plain_candidates)
    if [item["service"] for item in candidates] != sorted(CURRENT_SERVICES):
        fail("release checkpoint candidate residency order is invalid")
    rollback = value["rollbackResidency"]
    if not isinstance(rollback, list):
        fail("release checkpoint rollback residency is malformed")
    rollback_services = set()
    for item in rollback:
        if (
            not isinstance(item, dict)
            or set(item) != {
                "service",
                "imageRef",
                "residentImageId",
                "residentRepoDigest",
            }
            or item["service"] not in CURRENT_SERVICES
            or item["service"] in rollback_services
            or REPOSITORY_DIGEST.fullmatch(str(item["imageRef"])) is None
            or not IMAGE_ID.fullmatch(str(item["residentImageId"]))
            or item["residentRepoDigest"] != item["imageRef"]
        ):
            fail("release checkpoint rollback residency is invalid")
        rollback_services.add(item["service"])
    if (
        frozenset(rollback_services) != CURRENT_SERVICES
        or [item["service"] for item in rollback] != sorted(rollback_services)
    ):
        fail("release checkpoint rollback residency is incomplete")
    if (
        not POSITIVE_INTEGER.fullmatch(str(value["diagnosisRunId"]))
        or not re.fullmatch(
            r"[0-9a-f]{64}", str(value["diagnosisChecksumSha256"])
        )
    ):
        fail("release checkpoint diagnosis lineage is invalid")
    if value["disposition"] == "READY_NO_RECLAIM":
        if (
            value["diagnosisRunId"] != value["producerRunId"]
            or value["reclaimRunId"] != "0"
            or value["reclaimChecksumSha256"] != "none"
            or value["reclaimCategory"] != "none"
        ):
            fail("no-reclaim checkpoint producer lineage is invalid")
    else:
        if (
            value["reclaimRunId"] != value["producerRunId"]
            or value["reclaimCategory"] not in {"apt-package-cache", "system-journal"}
            or not re.fullmatch(
                r"[0-9a-f]{64}", str(value["reclaimChecksumSha256"])
            )
        ):
            fail("reclaimed checkpoint producer lineage is invalid")


def write_release_checkpoint(args):
    output = Path(args.output)
    output.unlink(missing_ok=True)
    diagnosis = load_json(args.diagnosis, "diagnosis manifest")
    validate_diagnosis(diagnosis)
    runtime = load_json(args.runtime, "release runtime snapshot")
    capacity = load_json(args.capacity, "release kubelet capacity")
    validate_runtime(runtime, "public")
    validate_capacity(capacity)
    crosscheck_filesystem(runtime, capacity)
    if (
        runtime.get("schemaVersion") not in {
            "k3s-node-disk-runtime.v2", "k3s-node-disk-runtime.v3"
        }
        or diagnosis["sourceSha"] != args.source_sha
        or args.control_sha != args.source_sha
        or "controlSha" in diagnosis
        or diagnosis["terminalStatus"] != "DIAGNOSED"
        or capacity["withinLimit"] is not True
        or not raw_root_within_limit(runtime)
    ):
        print("k3s_release_disk_checkpoint=INELIGIBLE")
        return
    disposition = "READY_NO_RECLAIM"
    reclaim_run_id = "0"
    reclaim_sha256 = "none"
    reclaim_category = "none"
    producer_run_id = require_positive(args.producer_run_id, "checkpoint producer run")
    if args.reclaim:
        reclaim = load_json(args.reclaim, "reclaim result")
        validate_reclaim_result(reclaim)
        if (
            reclaim["sourceSha"] != diagnosis["sourceSha"]
            or reclaim["diagnosisWorkflowRunId"] != diagnosis["workflowRunId"]
            or reclaim["category"] not in {"apt-package-cache", "system-journal"}
            or reclaim["selectedImageIds"] != []
            or reclaim["removedImageIds"] != []
            or reclaim["unexpectedAddedImageIds"] != []
            or reclaim["postKubeletCapacity"] != capacity
        ):
            print("k3s_release_disk_checkpoint=INELIGIBLE")
            return
        if reclaim["category"] == "system-journal" and not (
            journal_bytes(diagnosis["runtime"]) > JOURNAL_TARGET_BYTES
            and journal_bytes(runtime) < journal_bytes(diagnosis["runtime"])
        ):
            print("k3s_release_disk_checkpoint=INELIGIBLE")
            return
        disposition = "READY_RECLAIMED"
        reclaim_run_id = producer_run_id
        reclaim_sha256 = reclaim["contentChecksumSha256"]
        reclaim_category = reclaim["category"]
    elif (
        diagnosis["workflowRunId"] != producer_run_id
        or diagnosis["kubeletCapacity"]["capacityBytes"] != capacity["capacityBytes"]
        or diagnosis["kubeletCapacity"]["usedBytes"] != capacity["usedBytes"]
    ):
        print("k3s_release_disk_checkpoint=INELIGIBLE")
        return
    candidates = diagnosis["candidateImages"]
    try:
        candidate_residency, rollback_residency = checkpoint_residency(
            runtime, candidates
        )
    except ValueError:
        print("k3s_release_disk_checkpoint=INELIGIBLE")
        return
    checkpoint = add_checksum(
        {
            "schemaVersion": "k3s-release-disk-checkpoint.v1",
            "sourceSha": require_sha(args.source_sha, "checkpoint source SHA"),
            "controlSha": require_sha(args.control_sha, "checkpoint control SHA"),
            "infrastructureRunId": diagnosis["infrastructureRunId"],
            "ghcrBuildRunId": diagnosis["ghcrBuildRunId"],
            "producerRunId": producer_run_id,
            "producerRunAttempt": "1",
            "runtimeMode": "k3s",
            "disposition": disposition,
            "terminalStatus": "RELEASE_ELIGIBLE",
            "thresholdPercent": THRESHOLD,
            "root": checkpoint_root(capacity),
            "stableIdentity": checkpoint_stable_identity(runtime, capacity),
            "candidateResidency": candidate_residency,
            "rollbackResidency": rollback_residency,
            "publicStateStatus": "PASS",
            "diagnosisRunId": diagnosis["workflowRunId"],
            "diagnosisChecksumSha256": diagnosis["contentChecksumSha256"],
            "reclaimRunId": reclaim_run_id,
            "reclaimChecksumSha256": reclaim_sha256,
            "reclaimCategory": reclaim_category,
        }
    )
    validate_release_checkpoint(checkpoint)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(canonical(checkpoint) + "\n", encoding="utf-8")
    print(f"k3s_release_disk_checkpoint={disposition}")


def write_held_release_checkpoint(args):
    output = Path(args.output)
    output.unlink(missing_ok=True)
    runtime = load_json(args.runtime, "held release runtime snapshot")
    application_evidence = load_json(
        args.application_images, "held release application images"
    )
    if set(application_evidence) != {"applicationImages"}:
        fail("held release application image evidence has an unexpected schema")
    application_images = application_evidence["applicationImages"]
    capacity = load_json(args.capacity, "held release kubelet capacity")
    validate_runtime(runtime, "held")
    validate_application_images(application_images)
    validate_capacity(capacity)
    crosscheck_filesystem(runtime, capacity)
    candidates = parse_candidate_images(args.candidate_images)
    producer_run_id = require_positive(args.producer_run_id, "checkpoint producer run")
    infrastructure_run_id = require_positive(
        args.infrastructure_run_id, "checkpoint infrastructure run"
    )
    if (
        args.control_sha != args.source_sha
        or producer_run_id != infrastructure_run_id
        or capacity["withinLimit"] is not True
        or not raw_root_within_limit(runtime)
    ):
        print("k3s_release_disk_checkpoint=INELIGIBLE")
        return
    try:
        candidate_residency, rollback_residency = checkpoint_residency(
            runtime, candidates, application_images
        )
    except ValueError:
        print("k3s_release_disk_checkpoint=INELIGIBLE")
        return
    checkpoint = add_checksum(
        {
            "schemaVersion": "k3s-release-disk-checkpoint.v1",
            "sourceSha": require_sha(args.source_sha, "checkpoint source SHA"),
            "controlSha": require_sha(args.control_sha, "checkpoint control SHA"),
            "infrastructureRunId": infrastructure_run_id,
            "ghcrBuildRunId": require_positive(
                args.ghcr_build_run_id, "checkpoint GHCR build run"
            ),
            "producerRunId": producer_run_id,
            "producerRunAttempt": "1",
            "runtimeMode": "k3s",
            "disposition": "READY_NO_RECLAIM",
            "terminalStatus": "RELEASE_ELIGIBLE",
            "thresholdPercent": THRESHOLD,
            "root": checkpoint_root(capacity),
            "stableIdentity": checkpoint_stable_identity(runtime, capacity),
            "candidateResidency": candidate_residency,
            "rollbackResidency": rollback_residency,
            "publicStateStatus": "HELD",
            "diagnosisRunId": producer_run_id,
            "diagnosisChecksumSha256": checksum(
                {
                    "runtime": runtime,
                    "applicationImages": application_images,
                    "capacity": capacity,
                }
            ),
            "reclaimRunId": "0",
            "reclaimChecksumSha256": "none",
            "reclaimCategory": "none",
        }
    )
    validate_release_checkpoint(checkpoint)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(canonical(checkpoint) + "\n", encoding="utf-8")
    print("k3s_release_disk_checkpoint=READY_NO_RECLAIM public_state=HELD")


def write_not_applicable_checkpoint(args):
    checkpoint = add_checksum(
        {
            "schemaVersion": "k3s-release-disk-checkpoint.v1",
            "sourceSha": require_sha(args.source_sha, "checkpoint source SHA"),
            "controlSha": require_sha(args.control_sha, "checkpoint control SHA"),
            "infrastructureRunId": require_positive(
                args.infrastructure_run_id, "checkpoint infrastructure run"
            ),
            "ghcrBuildRunId": require_positive(
                args.ghcr_build_run_id, "checkpoint GHCR build run"
            ),
            "producerRunId": require_positive(
                args.producer_run_id, "checkpoint producer run"
            ),
            "producerRunAttempt": "1",
            "runtimeMode": "oke",
            "disposition": "NOT_APPLICABLE",
            "terminalStatus": "RELEASE_ELIGIBLE",
        }
    )
    validate_release_checkpoint(checkpoint)
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(canonical(checkpoint) + "\n", encoding="utf-8")


def load_checkpoint_argument(args):
    if getattr(args, "checkpoint_json", None):
        try:
            value = json.loads(args.checkpoint_json)
        except json.JSONDecodeError as exc:
            fail(f"release checkpoint is malformed: {exc}")
        if not isinstance(value, dict):
            fail("release checkpoint must be an object")
        return value
    return load_json(args.checkpoint, "release checkpoint")


def validate_release_checkpoint_command(args):
    checkpoint = load_checkpoint_argument(args)
    validate_release_checkpoint(checkpoint)
    if checkpoint["sourceSha"] != args.source_sha:
        fail("release checkpoint source SHA differs from the bound value")
    if checkpoint["producerRunId"] != str(args.producer_run_id):
        fail("release checkpoint producer run differs from the bound value")
    if checkpoint["runtimeMode"] != args.runtime_mode:
        fail("release checkpoint runtime mode differs from the protected environment")
    if (
        args.infrastructure_run_id
        and checkpoint["infrastructureRunId"] != str(args.infrastructure_run_id)
    ):
        fail("release checkpoint infrastructure run differs from the bound value")
    if (
        args.ghcr_build_run_id
        and checkpoint["ghcrBuildRunId"] != str(args.ghcr_build_run_id)
    ):
        fail("release checkpoint GHCR build run differs from the bound value")
    expected_candidates = args.expected_candidate_images_sha256
    if expected_candidates:
        if checkpoint["runtimeMode"] != "k3s":
            fail("OKE release checkpoint cannot bind candidate image evidence")
        sealed_candidates = [
            {
                key: item[key]
                for key in (
                    "service",
                    "imageRef",
                    "manifestDigest",
                    "platformDigest",
                )
            }
            for item in checkpoint["candidateResidency"]
        ]
        if checksum(sealed_candidates) != expected_candidates:
            fail("release checkpoint candidate image set differs from the bound build")
    if args.candidate_images:
        candidates = parse_candidate_images(args.candidate_images)
        sealed_candidates = [
            {
                key: item[key]
                for key in (
                    "service",
                    "imageRef",
                    "manifestDigest",
                    "platformDigest",
                )
            }
            for item in checkpoint.get("candidateResidency", [])
        ]
        if (
            checkpoint["runtimeMode"] != "k3s"
            or sealed_candidates != candidates
        ):
            fail("release checkpoint candidate image set differs")
    print(
        canonical(
            {
                "sha256": checkpoint["contentChecksumSha256"],
                "disposition": checkpoint["disposition"],
            }
        )
    )


def revalidate_release_checkpoint(args):
    checkpoint = load_json(args.checkpoint, "release checkpoint")
    validate_release_checkpoint(checkpoint)
    if checkpoint["runtimeMode"] != "k3s":
        fail("only k3s release checkpoints have a node state to revalidate")
    if checkpoint["sourceSha"] != args.source_sha:
        fail("release checkpoint source SHA differs during revalidation")
    if checkpoint["producerRunId"] != str(args.producer_run_id):
        fail("release checkpoint producer run differs during revalidation")
    runtime = load_json(args.runtime, "fresh release runtime snapshot")
    capacity = load_json(args.capacity, "fresh release kubelet capacity")
    validate_runtime(
        runtime, "public" if args.profile == "released-runtime" else args.profile
    )
    validate_capacity(capacity)
    crosscheck_filesystem(runtime, capacity)
    if capacity["withinLimit"] is not True:
        fail("fresh release checkpoint kubelet byte threshold is exceeded")
    if not raw_root_within_limit(runtime):
        fail("fresh release checkpoint raw root byte threshold is exceeded")
    candidates = parse_candidate_images(args.candidate_images)
    sealed_candidates = [
        {
            key: item[key]
            for key in (
                "service",
                "imageRef",
                "manifestDigest",
                "platformDigest",
            )
        }
        for item in checkpoint["candidateResidency"]
    ]
    if sealed_candidates != candidates:
        fail("fresh candidate image set differs from the release checkpoint")
    if args.profile == "released-runtime":
        if "applicationImages" not in runtime:
            fail("released-runtime revalidation requires application image evidence")
        selected_images = [
            {"service": item["service"], "imageRef": item["imageRef"]}
            for item in candidates
        ]
        if sorted(
            runtime["applicationImages"], key=lambda item: item["service"]
        ) != selected_images:
            fail("fresh released-runtime application images differ from selected candidates")
    if capacity["capacityBytes"] != checkpoint["root"]["capacityBytes"]:
        fail("fresh release checkpoint filesystem capacity differs")
    fresh_identity = checkpoint_stable_identity(runtime, capacity)
    differing_identity = sorted(
        key
        for key, sealed in checkpoint["stableIdentity"].items()
        if key not in REBOOT_VOLATILE_IDENTITY_KEYS and fresh_identity.get(key) != sealed
    )
    if differing_identity:
        fail(
            "fresh release checkpoint stable identity differs: "
            + ",".join(differing_identity)
        )
    rollback_images = (
        runtime["applicationImages"]
        if args.profile == "public"
        else checkpoint["rollbackResidency"]
    )
    try:
        candidate_residency, rollback_residency = checkpoint_residency(
            runtime,
            candidates,
            rollback_images,
        )
    except ValueError as exc:
        fail(str(exc))
    if candidate_residency != checkpoint["candidateResidency"]:
        fail("fresh candidate CRI residency differs from the release checkpoint")
    if rollback_residency != checkpoint["rollbackResidency"]:
        fail("fresh rollback CRI residency differs from the release checkpoint")
    print(
        f"k3s_release_disk_checkpoint_revalidation={args.profile.upper()}_READY "
        f"used_bytes={capacity['usedBytes']} capacity_bytes={capacity['capacityBytes']}"
    )


def validate_diagnosis_command(args):
    diagnosis = load_json(args.diagnosis, "diagnosis manifest")
    validate_diagnosis(diagnosis)
    if args.source_sha and diagnosis["sourceSha"] != args.source_sha:
        fail("diagnosis source SHA differs from the bound value")
    if args.infrastructure_run_id and diagnosis["infrastructureRunId"] != args.infrastructure_run_id:
        fail("diagnosis infrastructure run differs from the bound value")
    if args.ghcr_build_run_id and diagnosis["ghcrBuildRunId"] != args.ghcr_build_run_id:
        fail("diagnosis GHCR build run differs from the bound value")
    if args.workflow_run_id and diagnosis["workflowRunId"] != args.workflow_run_id:
        fail("diagnosis workflow run differs from the bound value")


def validate_observation_command(args):
    observation = load_json(args.diagnosis, "historical observation")
    validate_diagnosis(observation, observation=True)
    if observation["controlSha"] != args.control_sha:
        fail("observation control SHA differs from the bound value")
    if observation["sourceSha"] != args.source_sha:
        fail("observation baseline SHA differs from the bound value")


def write_incomplete_reclaim(args):
    diagnosis = load_json(args.diagnosis, "diagnosis manifest")
    validate_diagnosis(diagnosis)
    ids = sorted(selected_ids(args.image_ids))
    if args.category in {"apt-package-cache", "system-journal"} and ids:
        fail("non-CRI reclaim cannot select image IDs")
    if args.category not in {"apt-package-cache", "system-journal", "cri-owned-unused-images"}:
        fail("reclaim category is unsupported")
    result = add_checksum(
        {
            "schemaVersion": "k3s-node-disk-reclaim.v1",
            "phase": "reclaim-disk",
            "sourceSha": diagnosis["sourceSha"],
            "diagnosisWorkflowRunId": diagnosis["workflowRunId"],
            "category": args.category,
            "selectedImageIds": ids,
            "thresholdPercent": THRESHOLD,
            "reason": args.reason,
            "terminalStatus": "INCOMPLETE",
        }
    )
    Path(args.output).write_text(canonical(result) + "\n", encoding="utf-8")


def candidate_image_refs(args):
    candidates = parse_candidate_images(args.candidate_images)
    print(canonical([candidate["imageRef"] for candidate in candidates]))


def diagnosis_candidate_image_refs(args):
    diagnosis = load_json(args.diagnosis, "diagnosis manifest")
    validate_diagnosis(diagnosis)
    candidates = sorted(
        diagnosis["candidateImages"], key=lambda candidate: candidate["service"]
    )
    print(canonical([candidate["imageRef"] for candidate in candidates]))


def main():
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)

    refs = subparsers.add_parser("candidate-image-refs")
    refs.add_argument("--candidate-images", required=True)
    refs.set_defaults(handler=candidate_image_refs)

    diagnosis_refs = subparsers.add_parser("diagnosis-candidate-image-refs")
    diagnosis_refs.add_argument("--diagnosis", required=True)
    diagnosis_refs.set_defaults(handler=diagnosis_candidate_image_refs)

    diagnose = subparsers.add_parser("diagnose")
    diagnose.add_argument("--runtime", required=True)
    diagnose.add_argument("--capacity", required=True)
    diagnose.add_argument("--candidate-images", required=True)
    diagnose.add_argument("--source-sha", required=True)
    diagnose.add_argument("--infrastructure-run-id", required=True)
    diagnose.add_argument("--ghcr-build-run-id", required=True)
    diagnose.add_argument("--workflow-run-id", required=True)
    diagnose.add_argument("--mongo-storage")
    diagnose.add_argument("--mongo-storage-failure", choices=("", "TRANSPORT_FAILED"), default="")
    diagnose.add_argument("--control-sha")
    diagnose.add_argument("--baseline-before")
    diagnose.add_argument("--baseline-after")
    diagnose.add_argument("--output", required=True)
    diagnose.set_defaults(handler=build_diagnosis)

    validate = subparsers.add_parser("validate-diagnosis")
    validate.add_argument("--diagnosis", required=True)
    validate.add_argument("--source-sha")
    validate.add_argument("--infrastructure-run-id")
    validate.add_argument("--ghcr-build-run-id")
    validate.add_argument("--workflow-run-id")
    validate.set_defaults(handler=validate_diagnosis_command)

    baseline = subparsers.add_parser("validate-baseline")
    baseline.add_argument("--cloud", required=True)
    baseline.add_argument("--node", required=True)
    baseline.add_argument("--candidate-images", required=True)
    baseline.add_argument("--expected-node", required=True)
    baseline.add_argument("--source-sha", required=True)
    baseline.add_argument("--control-sha", required=True)
    baseline.add_argument("--workflow-run-id", required=True)
    baseline.add_argument("--output", required=True)
    baseline.set_defaults(handler=build_baseline_proof)

    observation = subparsers.add_parser("validate-observation")
    observation.add_argument("--diagnosis", required=True)
    observation.add_argument("--source-sha", required=True)
    observation.add_argument("--control-sha", required=True)
    observation.set_defaults(handler=validate_observation_command)

    plan = subparsers.add_parser("plan-reclaim")
    plan.add_argument("--diagnosis", required=True)
    plan.add_argument("--runtime", required=True)
    plan.add_argument("--capacity", required=True)
    plan.add_argument("--category", required=True)
    plan.add_argument("--image-ids", required=True)
    plan.add_argument("--protected-generations")
    plan.add_argument("--generation-map")
    plan.add_argument("--output", required=True)
    plan.set_defaults(handler=plan_reclaim)

    finalize = subparsers.add_parser("finalize-reclaim")
    finalize.add_argument("--diagnosis", required=True)
    finalize.add_argument("--pre-runtime")
    finalize.add_argument("--post-runtime", required=True)
    finalize.add_argument("--post-capacity", required=True)
    finalize.add_argument("--category", required=True)
    finalize.add_argument("--image-ids", required=True)
    finalize.add_argument(
        "--mutation-succeeded", required=True, choices=("true", "false")
    )
    finalize.add_argument("--output", required=True)
    finalize.set_defaults(handler=finalize_reclaim)

    incomplete = subparsers.add_parser("write-incomplete-reclaim")
    incomplete.add_argument("--diagnosis", required=True)
    incomplete.add_argument("--category", required=True)
    incomplete.add_argument("--image-ids", required=True)
    incomplete.add_argument("--reason", required=True)
    incomplete.add_argument("--output", required=True)
    incomplete.set_defaults(handler=write_incomplete_reclaim)

    checkpoint = subparsers.add_parser("write-release-checkpoint")
    checkpoint.add_argument("--diagnosis", required=True)
    checkpoint.add_argument("--reclaim")
    checkpoint.add_argument("--runtime", required=True)
    checkpoint.add_argument("--capacity", required=True)
    checkpoint.add_argument("--source-sha", required=True)
    checkpoint.add_argument("--control-sha", required=True)
    checkpoint.add_argument("--producer-run-id", required=True)
    checkpoint.add_argument("--output", required=True)
    checkpoint.set_defaults(handler=write_release_checkpoint)

    held_checkpoint = subparsers.add_parser("write-held-release-checkpoint")
    held_checkpoint.add_argument("--runtime", required=True)
    held_checkpoint.add_argument("--application-images", required=True)
    held_checkpoint.add_argument("--capacity", required=True)
    held_checkpoint.add_argument("--candidate-images", required=True)
    held_checkpoint.add_argument("--source-sha", required=True)
    held_checkpoint.add_argument("--control-sha", required=True)
    held_checkpoint.add_argument("--infrastructure-run-id", required=True)
    held_checkpoint.add_argument("--ghcr-build-run-id", required=True)
    held_checkpoint.add_argument("--producer-run-id", required=True)
    held_checkpoint.add_argument("--output", required=True)
    held_checkpoint.set_defaults(handler=write_held_release_checkpoint)

    not_applicable = subparsers.add_parser("write-not-applicable-checkpoint")
    not_applicable.add_argument("--source-sha", required=True)
    not_applicable.add_argument("--control-sha", required=True)
    not_applicable.add_argument("--infrastructure-run-id", required=True)
    not_applicable.add_argument("--ghcr-build-run-id", required=True)
    not_applicable.add_argument("--producer-run-id", required=True)
    not_applicable.add_argument("--output", required=True)
    not_applicable.set_defaults(handler=write_not_applicable_checkpoint)

    validate_checkpoint = subparsers.add_parser("validate-release-checkpoint")
    checkpoint_source = validate_checkpoint.add_mutually_exclusive_group(required=True)
    checkpoint_source.add_argument("--checkpoint")
    checkpoint_source.add_argument("--checkpoint-json")
    validate_checkpoint.add_argument("--source-sha", required=True)
    validate_checkpoint.add_argument("--producer-run-id", required=True)
    validate_checkpoint.add_argument("--runtime-mode", required=True, choices=("k3s", "oke"))
    validate_checkpoint.add_argument("--infrastructure-run-id")
    validate_checkpoint.add_argument("--ghcr-build-run-id")
    validate_checkpoint.add_argument("--candidate-images")
    validate_checkpoint.add_argument("--expected-candidate-images-sha256")
    validate_checkpoint.set_defaults(handler=validate_release_checkpoint_command)

    revalidate_checkpoint = subparsers.add_parser("revalidate-release-checkpoint")
    revalidate_checkpoint.add_argument("--checkpoint", required=True)
    revalidate_checkpoint.add_argument("--runtime", required=True)
    revalidate_checkpoint.add_argument("--capacity", required=True)
    revalidate_checkpoint.add_argument("--candidate-images", required=True)
    revalidate_checkpoint.add_argument("--source-sha", required=True)
    revalidate_checkpoint.add_argument("--producer-run-id", required=True)
    revalidate_checkpoint.add_argument(
        "--profile", required=True, choices=("public", "held", "released-runtime")
    )
    revalidate_checkpoint.set_defaults(handler=revalidate_release_checkpoint)

    args = parser.parse_args()
    args.handler(args)


if __name__ == "__main__":
    main()
