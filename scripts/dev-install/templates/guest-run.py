#!/usr/bin/env python3
"""Run the sealed dev install entry in the pinned guest."""

import hashlib
import json
import os
from pathlib import Path
import re
from runpy import run_path
import subprocess
import sys
import tarfile


HERE = Path(__file__).resolve().parent
STAGES = (
    "preflight",
    "verify-hosted",
    "preload-hosted",
    "admit-hosted",
    "replace",
    "smoke",
)
BOOTSTRAPS = ("keycloak", "keycloak-bootstrap", "zammad-runtime-bootstrap")
KEYCLOAK_MODE = "WASALX_KEYCLOAK_BOOTSTRAP_MODE"
CAPTURE_PREIMAGE_SECONDS = 90


def stage_command(stage, env_file, project, *args):
    if stage not in STAGES or "--target" in args:
        raise ValueError("invalid dev installer stage")
    return [
        "node",
        "scripts/release/installer-stages.mjs",
        stage,
        "--env-file",
        env_file,
        "--project-name",
        project,
        "--target",
        "dev",
        *args,
    ]


def bootstrap_binding(rows, *, expected=None):
    keycloak = rows["keycloak"]
    bootstrap = rows["keycloak-bootstrap"]
    keycloak_id, bootstrap_id = keycloak["Id"], bootstrap["Id"]
    if (
        not all(
            re.fullmatch("[a-f0-9]{64}", item) for item in (keycloak_id, bootstrap_id)
        )
        or keycloak["State"]["Status"] != "running"
        or bootstrap["HostConfig"]["NetworkMode"] != f"container:{keycloak_id}"
        or bootstrap["State"]["Status"] != "exited"
        or bootstrap["State"]["ExitCode"] != 0
        or (expected is not None and keycloak_id != expected)
    ):
        raise ValueError("existing Keycloak bootstrap binding is unverified")
    return f"KEYCLOAK_BOOTSTRAP_NETWORK=PASS keycloak={keycloak_id} bootstrap={bootstrap_id}"


def identity_snapshot(rows):
    return tuple(
        (rows[name]["Id"], rows[name]["State"]["StartedAt"]) for name in BOOTSTRAPS
    )


def load_candidate_images(archive, manifest):
    images = json.loads(manifest.read_bytes())["images"]
    refs = {row["pullReference"]: row["configDigest"] for row in images.values()}
    proof = run_path(str(HERE / "source/scripts/release/image_archive.py"))
    try:
        indexed = proof["verify_image_archive"](archive, refs)
    except (KeyError, OSError, TypeError, ValueError, tarfile.TarError) as error:
        raise ValueError("candidate archive identity verification failed") from error
    configs = set(refs.values())
    manifests = {ref.rsplit("@", 1)[1] for ref in refs}
    expected = [{f"Loaded image ID: {digest}" for digest in configs}]
    if manifests == indexed.keys():
        expected.append({f"Loaded image ID: {digest}" for digest in manifests})
    result = subprocess.run(
        ["docker", "image", "load", "--input", str(archive)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        text=True,
        check=True,
        timeout=1200,
    )
    lines = result.stdout.splitlines()
    if len(lines) != len(set(lines)) or set(lines) not in expected:
        raise ValueError(
            "image archive must load only the verified, untagged candidate image IDs"
        )


def run(preflight_only):
    if os.geteuid() != 0 or os.environ.get(KEYCLOAK_MODE) != "preserve-existing":
        raise ValueError(
            "dev guest execution requires preserve-existing mode and root custody"
        )
    guard = run_path(str(HERE / "guard-closed.py"))["verify_guard"]
    hold = run_path(str(HERE / "old-held-readback.py"))
    probe = run_path(str(HERE / "probe.py"))
    guard()
    packet = json.loads((HERE / "packet.json").read_bytes())
    identity, run = packet["identity"], packet["run"]
    rows = hold["containers"]()
    hold["verify_held"](rows)
    expected = (
        None if preflight_only else os.environ["WASALX_KEYCLOAK_EXPECTED_CONTAINER_ID"]
    )
    binding = bootstrap_binding(rows, expected=expected)
    repo, private = HERE / "source", HERE / "private"
    env_file = Path(identity["original_env"])
    private_umask = int(identity["private_umask"], 8)
    probe["verify_env"](env_file, run["env_sha256"], private_umask)
    environment = {
        "PATH": os.environ["PATH"],
        "HOME": str(private),
        "LC_ALL": "C",
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "WASALX_INSTALL_EXPECTED_HOSTNAME": identity["expected_hostname"],
        "WASALX_DEV_REVIEW_ORIGIN_SUFFIX": identity["review_origin_suffix"],
        "COMMIT_SHA": run["commit"],
        "WASALX_CANDIDATE_SHA": run["commit"],
        "WASALX_CANDIDATE_TREE": run["tree"],
        KEYCLOAK_MODE: "preserve-existing",
    }

    def stage(name, *flags, seconds):
        argv = stage_command(name, str(env_file), identity["project"], *flags)
        probe["capture"](repo, argv, environment, seconds)

    origins = (
        "--dev-review-origin",
        identity["portal_origin"],
        "--dev-review-identity-origin",
        identity["identity_origin"],
    )
    if preflight_only:
        stage("preflight", *origins, seconds=identity["probe_seconds"])
        probe["verify_env"](env_file, run["env_sha256"], private_umask)
        print(
            "NATIVE_PREFLIGHT=PASS stock_bind_mount_readability=true running_dev_state=true"
        )
        print(binding)
        return

    manifest = HERE / "images-manifest.json"
    hosted = (
        "--hosted-images",
        str(manifest),
        "--hosted-images-sha256",
        hashlib.sha256(manifest.read_bytes()).hexdigest(),
    )
    stage("verify-hosted", *hosted, seconds=60)
    api = rows["control-api"]
    if api["State"]["Status"] != "running" or not re.fullmatch(
        "[a-f0-9]{64}", api["Id"]
    ):
        raise ValueError("dev API cannot be quiesced")
    hold["docker"]("stop", "--time", "20", api["Id"])
    api_state = hold["containers"]()["control-api"]["State"]
    if (
        api_state["Status"] != "exited"
        or api_state["Pid"] != 0
        or api_state["ExitCode"] not in (0, 143)
    ):
        raise ValueError("dev API drain failed")

    stage("preflight", "--capture-preimage", *origins, seconds=CAPTURE_PREIMAGE_SECONDS)
    archive = HERE / "images.tar"
    if archive.is_file():
        load_candidate_images(archive, manifest)
    stage("preload-hosted", *hosted, seconds=180)
    stage("admit-hosted", *hosted, seconds=180)
    preimages = private / "preimages.json"
    stage(
        "preflight",
        "--capture-dev-preimages",
        str(preimages),
        *origins,
        seconds=identity["probe_seconds"],
    )
    bound = (
        "--dev-preimages",
        str(preimages),
        "--dev-preimages-sha256",
        hashlib.sha256(preimages.read_bytes()).hexdigest(),
    )
    stage("replace", *hosted, *bound, "--drained", seconds=900)
    stage("smoke", *hosted, *bound, seconds=300)
    guard()
    after = hold["containers"]()
    hold["verify_held"](after, never_started=True)
    probe["verify_env"](env_file, run["env_sha256"], private_umask)
    if (
        identity_snapshot(rows) != identity_snapshot(after)
        or bootstrap_binding(after, expected=expected) != binding
    ):
        raise ValueError("preserved identity containers changed")
    print(binding)
    print("BOOTSTRAP_RECREATE=PASS services=none")
    print("BOOTSTRAP_NON_EFFECTS=PASS unchanged_ids_and_started_at=3")
    print(
        "GUEST_HELD_INSTALL=PASS both_shipped_fences=PASS mailer=no/0/max1 release=HELD"
    )


if __name__ == "__main__":
    try:
        if sys.argv[1:] not in ([], ["--preflight"]):
            raise ValueError("invalid guest install arguments")
        run(preflight_only=bool(sys.argv[1:]))
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        raise SystemExit("HOLD_DEV_GUEST_EXECUTION") from None
