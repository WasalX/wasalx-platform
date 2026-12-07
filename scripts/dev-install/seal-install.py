#!/usr/bin/env python3
"""Render and seal the install packet for an admitted D1 handover."""

import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
from runpy import run_path
import shutil
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
TEMPLATES = HERE / "templates"
RENDER = run_path(str(HERE / "render.py"))
RECEIPTS = run_path(str(TEMPLATES / "pull-agent.py"))
HOST = run_path(str(TEMPLATES / "host-maintenance.py"))
DISK = run_path(str(TEMPLATES / "frozen-disk.py"))
NATIVE_STAGE = ("images-manifest.json",)
HOST_STAGE = (
    *RENDER["HOST_ENTRIES"].values(),
    "overlay-action.sh",
    "frozen-disk.py",
    "generation-promotion.sh",
    "host-maintenance.py",
    "native-cycle.sh",
    "native-driver.py",
    "host.env",
    "dev-guest-phase.sh",
    "dev-step-lock.sh",
    "probe-up.py",
    "run-id",
)
SEAL_NAMESPACE = "wasalx-dev-seal"
AT_FDCWD = -100
RENAME_NOREPLACE = 1


def private_bytes(path):
    HOST["private_file"](path)
    return path.read_bytes()


def owner_only(path):
    if HOST["private_file"](path).st_mode & 0o077:
        raise ValueError("expected an owner-only file")


def private_directory(path):
    if path != path.resolve(strict=True) or not HOST["private_directory"](path):
        raise ValueError("invalid directory custody")


def sha256(data):
    return RECEIPTS["content_digest"](data).removeprefix("sha256:")


def verify_main_publication(api, deploy, offer, manifest, token, work):
    commit, tree = (RECEIPTS["object_sha"](offer[name]) for name in ("commit", "tree"))
    previous = RECEIPTS["object_sha"](offer["previousCommit"])
    run_id, attempt = offer["run"], offer["attempt"]
    if (
        type(offer["version"]) is not int
        or offer["version"] != 1
        or not all(RECEIPTS["positive_int"](value) for value in (run_id, attempt))
        or offer["id"] != f"{commit}-{run_id}-{attempt}"
        or RECEIPTS["content_digest"](manifest) != offer["manifestDigest"]
    ):
        raise ValueError("main candidate binding mismatch")

    exact = api.json(f"/actions/runs/{run_id}")
    if (
        exact["id"] != run_id
        or exact["run_attempt"] != attempt
        or exact["head_sha"] != commit
        or exact["head_branch"] != "main"
        or exact["event"] != "push"
        or exact["path"] != ".github/workflows/ci.yml"
        or exact["head_repository"]["full_name"] != RECEIPTS["REPO"]
        or exact["status"] != "completed"
        or exact["conclusion"] != "success"
        or RECEIPTS["main_tree"](api, commit) != tree
    ):
        raise ValueError("main run identity, result or tree mismatch")
    try:
        if not deploy["forward"](api, previous, commit):
            raise ValueError("main candidate must descend from the installed commit")
        if deploy["qualified_tier3_run"](api, commit) is None:
            raise ValueError("missing successful exact-SHA Tier 3 CI run")
        deploy["PULL"]["require_publication_job"](api, exact, commit)
        # Verify the admitted artifact and compare its verified bytes with the local manifest.
        admitted = deploy["fetch_manifest"](api, offer, work, token)
    except deploy["PULL"]["Pending"]:
        # The deployment module loads its own copy of the pull agent.
        raise ValueError("invalid or incomplete main CI evidence") from None
    checked = work / RECEIPTS["ASSET"]
    checked.write_bytes(admitted)
    refs = deploy["verify_manifest"](work, offer, token)
    if checked.read_bytes() != manifest or refs != offer["images"]:
        raise ValueError("main publication manifest or images mismatch")


def checkout_env(source):
    return RECEIPTS["command_env"](source.parent) | {
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_ALLOW_PROTOCOL": "",
        "GIT_NO_LAZY_FETCH": "1",
    }


def verify_source(source, offer):
    private_directory(source)
    git = ["git", "--no-replace-objects", "-C", source]
    env = checkout_env(source)

    def read_git(*args):
        return subprocess.check_output(
            [*git, *args],
            stdin=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env,
            timeout=30,
        )

    commit, tree = offer["commit"], offer["tree"]
    if read_git("rev-parse", "HEAD", "HEAD^{tree}").decode().splitlines() != [
        commit,
        tree,
    ]:
        raise ValueError("candidate checkout mismatch")
    # Render with the reviewed installed kit only after matching its inputs to the candidate tree.
    names = (
        Path("scripts/dev-install/render.py"),
        *(
            Path("scripts/dev-install/templates") / name
            for name in (*RENDER["SCRIPTS"], *RENDER["HOST_SCRIPTS"])
        ),
        RENDER["STAGE_CONFIG"],
        *RENDER["ARCHIVE_SOURCES"],
    )
    for name in names:
        if (
            read_git("show", f"{commit}:{name.as_posix()}")
            != (HERE.parents[1] / name).read_bytes()
        ):
            raise ValueError("candidate render kit differs from installed kit")
    validator = RENDER["ENV_VALIDATOR"]
    if (
        read_git("show", f"{commit}:{validator.as_posix()}")
        != (source / validator).read_bytes()
    ):
        raise ValueError("candidate environment validator differs from its tree")


def bind_active_generation(identity, previous):
    state = Path(identity["DISK_STATE"])
    private_directory(state)
    journal = state / "frozen-top.json"
    if not os.path.lexists(journal):
        return
    receipt = DISK["read_receipt"](journal)
    if "prune_pending" in receipt:
        raise ValueError("previous generation cleanup is incomplete")
    if "retired" not in receipt:
        if receipt["chain"] != identity["TOP_CHAIN"]:
            raise ValueError("dev generation does not match the configured baseline")
        return
    top, *backing = receipt["chain"]
    if (
        receipt["phase"] != "writable"
        or receipt["commit"] != previous
        or backing != identity["TOP_CHAIN"][1:]
        or Path(top)
        != Path(identity["DIR"]) / f"disk-generation-{receipt['accepted_run']}.qcow2"
        or not DISK["same_inode"](DISK["identity"](Path(top)), receipt["identity"])
    ):
        raise ValueError("dev generation does not match the last healthy deployment")
    identity.update(
        TOP=top,
        TOP_DRIVE=identity["TOP_DRIVE"].replace(
            f"file={identity['TOP']}", f"file={top}", 1
        ),
        TOP_CHAIN=receipt["chain"],
        ORIGINAL_SHA=receipt["dropin_sha256"],
    )


def verify_packet(directory, name, *, timeout=30):
    subprocess.run(
        ["sha256sum", "--check", "--strict", "--quiet", name],
        cwd=directory,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=timeout,
    )
    return sha256((directory / name).read_bytes())


def seal_guest_payload(guest, source, manifest, archive):
    (guest / "images-manifest.json").write_bytes(manifest)
    subprocess.run(
        [
            "git",
            "--no-replace-objects",
            "-C",
            source,
            "bundle",
            "create",
            guest / "source.bundle",
            "HEAD",
        ],
        env=checkout_env(source),
        stdin=subprocess.DEVNULL,
        check=True,
        timeout=300,
    )
    names = ["source.bundle", "images-manifest.json"]
    if archive is not None:
        owner_only(archive)
        shutil.copyfile(archive, guest / "images.tar")
        names.append("images.tar")
    with (guest / "SHA256SUMS").open("ab") as sums:
        for name in names:
            with (guest / name).open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            sums.write(f"{digest}  {name}\n".encode("ascii"))
    return verify_packet(guest, "SHA256SUMS", timeout=1200)


def publish_packet(packet, output):
    rename = getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
    if rename is None:
        raise OSError("no-replace rename unavailable")
    if rename(
        AT_FDCWD, os.fsencode(packet), AT_FDCWD, os.fsencode(output), RENAME_NOREPLACE
    ):
        raise OSError(ctypes.get_errno(), "no-replace publish failed")
    try:
        DISK["sync_dir"](output.parent)
    except OSError:
        print("HOLD_DEV_INSTALL_SEAL_PARENT_FSYNC", file=sys.stderr)
        return 1
    return 0


def verified_offer(args):
    raw = private_bytes(args.job / "verified.json")
    offer = json.loads(raw)
    if raw != RECEIPTS["json_bytes"](offer) or sha256(raw) != args.verified_sha256:
        raise ValueError("handover digest mismatch")
    if args.pull_allowed_signers:
        RECEIPTS["validate_handover"](offer)
        HOST["private_file"](args.pull_allowed_signers)
        RECEIPTS["verify_receipt"](
            offer,
            args.pull_allowed_signers,
            args.job,
            principal="wasalx-dev-pull",
            namespace=RECEIPTS["PULL_NAMESPACE"],
        )
    return raw, offer


def bound_guest_identity(args, identity):
    owner_only(args.guest_identity)
    guest_identity = RENDER["load_identity"](args.guest_identity)
    bindings = {
        "GUEST_HOSTNAME": "expected_hostname",
        "GUEST_USER": "guest_user",
        "GUEST_ADDRESS": "guest_address",
        "GUEST_PORT": "guest_port",
        "GUEST_KEY": "ssh_key",
        "GUEST_KNOWN_HOSTS": "ssh_known_hosts",
        "REVIEW_SUFFIX": "review_origin_suffix",
        "PORTAL_ORIGIN": "portal_origin",
        "IDENTITY_ORIGIN": "identity_origin",
    }
    if any(
        identity[host_key] != guest_identity[guest_key]
        for host_key, guest_key in bindings.items()
    ):
        raise ValueError("host and guest packet identities disagree")
    return guest_identity


def admit_d1_environment(args):
    if not args.pull_allowed_signers or args.env_sha256 is not None:
        raise ValueError("invalid D1 environment admission")
    _, offer = verified_offer(args)
    verify_source(args.source, offer)
    owner_only(args.host_identity)
    host = json.loads(args.host_identity.read_bytes())
    lock = host["DEV_STEP_LOCK"]
    if not RENDER["absolute_path"](lock) or os.environ.get("DEV_STEP_LOCK") != lock:
        raise ValueError("D1 step lock identity mismatch")
    guest = bound_guest_identity(args, host)
    driver = run_path(str(TEMPLATES / "native-driver.py"))
    try:
        return driver["freeze_environment"](
            guest, args.source / RENDER["ENV_VALIDATOR"]
        )
    except driver["EnvironmentRefused"] as error:
        print(error, file=sys.stderr)
        return None


def seal(args):
    for path in (args.job, args.job / "staging", args.output.parent):
        private_directory(path)
    if not RENDER["absolute_path"](str(args.output)) or os.path.lexists(args.output):
        raise ValueError("expected a fresh absolute output directory")
    if not HOST["RUN_ID"].fullmatch(args.run_id):
        raise ValueError("invalid run ID")
    raw, offer = verified_offer(args)
    if args.pull_allowed_signers:
        coordinate = {
            "tag": offer["tag"],
            "release_asset_digest": offer["release_asset_digest"],
        }
    owner_only(args.host_identity)
    identity = json.loads(args.host_identity.read_bytes())
    os.environ["DEV_STEP_LOCK"] = identity["DEV_STEP_LOCK"]
    os.environ["DEV_STEP_RECORD"] = HOST["dev_step_record_path"](identity)
    # Check D1's inherited descriptor and durable record in the same process.
    hold = HOST["dev_step"](argparse.Namespace(operation="check"))
    if hold:
        print(hold, flush=True)
        return 75
    verify_source(args.source, offer)

    stage = args.job / "staging"
    files = {name: private_bytes(stage / name) for name in NATIVE_STAGE}
    sums = private_bytes(stage / "DEV-SHA256SUMS").decode("ascii").splitlines()
    if sorted(sums) != sorted(
        f"{sha256(data)}  {name}" for name, data in files.items()
    ):
        raise ValueError("D1 staging seal mismatch")
    if args.main_actions_read:
        owner_only(args.main_actions_read)
        token = args.main_actions_read.read_text(encoding="ascii").strip()
        if not token:
            raise ValueError("missing Actions read credential")
        deploy = run_path(str(TEMPLATES / "dev-deploy.py"))
        with tempfile.TemporaryDirectory(prefix=".verify-", dir=args.job) as verify:
            verify_main_publication(
                RECEIPTS["GitHub"](),
                deploy,
                offer,
                files["images-manifest.json"],
                token,
                Path(verify),
            )
        bind_active_generation(
            identity, RECEIPTS["object_sha"](offer["previousCommit"])
        )
        coordinate = {
            "publication": {
                "run": offer["run"],
                "attempt": offer["attempt"],
                "manifestDigest": offer["manifestDigest"],
            }
        }
    manifest_sha = (
        offer["manifestDigest"]
        if args.main_actions_read
        else offer["release_asset_digest"]
    ).removeprefix("sha256:")
    if sha256(files["images-manifest.json"]) != manifest_sha:
        raise ValueError("release manifest mismatch")
    original = private_bytes(args.job / "original-dropin.conf")
    if sha256(original) != identity["ORIGINAL_SHA"]:
        raise ValueError("D1 original drop-in digest mismatch")
    guest_identity = bound_guest_identity(args, identity)
    if HOST["private_file"](args.seal_key).st_mode & 0o077:
        print("HOLD_DEV_SEAL_KEY_CUSTODY", file=sys.stderr)
        return 1
    for path in args.lease_receipt:
        HOST["private_file"](path)
    driver = run_path(str(TEMPLATES / "native-driver.py"))
    run = {
        "tag": RENDER["guest_tag"](args.run_id),
        "commit": offer["commit"],
        "tree": offer["tree"],
        "env_sha256": args.env_sha256,
        "env_snapshot": str(driver["snapshot_path"](args.env_sha256)),
    }
    output = args.output
    identity.update(
        STAGING=str(output / "staging"),
        MANIFEST_SHA=manifest_sha,
    )
    with tempfile.TemporaryDirectory(prefix=".seal-", dir=output.parent) as temporary:
        packet = Path(temporary) / "packet"
        guest, host, staged = (packet / name for name in ("guest", "host", "staging"))
        RENDER["render"](guest_identity, run, guest)
        guest_digest = seal_guest_payload(
            guest, args.source, files["images-manifest.json"], args.guest_image_archive
        )
        RENDER["render_host"](
            identity,
            args.run_id,
            run["commit"],
            args.lease_receipt,
            host,
            guest_sha256=guest_digest,
            installed=output / "host",
            validator=args.source / RENDER["ENV_VALIDATOR"],
        )
        files.update({name: (host / name).read_bytes() for name in HOST_STAGE})
        files.update(
            {name: (guest / name).read_bytes() for name in RENDER["GUEST_CHECKS"]}
        )
        RENDER["write_packet"](staged, files)
        (staged / "SHA256SUMS").rename(staged / "DEV-SHA256SUMS")
        retained = packet / "evidence"
        RENDER["write_packet"](retained, {"verified.json": raw})
        (host / "original-dropin.conf").write_bytes(original)
        with (host / "SHA256SUMS").open("ab") as sums:
            sums.write(f"{sha256(original)}  original-dropin.conf\n".encode("ascii"))
        data = {
            "schema": "ot3.wasalx.dev-main-install-seal/v1"
            if args.main_actions_read
            else "ot3.wasalx.dev-install-seal/v1",
            "status": "STAGED/SEALED",
            **coordinate,
            "commit": run["commit"],
            "tree": run["tree"],
            "run_id": args.run_id,
            "receipt": {
                "prev_hash": RECEIPTS["content_digest"](raw),
                "produced_utc": RECEIPTS["stamp"](),
            },
            "sha256": {
                "guest": guest_digest,
                "host": verify_packet(host, "SHA256SUMS"),
                "staging": verify_packet(staged, "DEV-SHA256SUMS"),
                "evidence": verify_packet(retained, "SHA256SUMS"),
                "original_dropin": sha256(original),
            },
        }
        signed = RECEIPTS["sign_receipt"](
            data, args.seal_key, packet, namespace=SEAL_NAMESPACE
        )
        if args.pull_allowed_signers and signed["signer"] == offer["signer"]:
            raise ValueError("seal key must differ from pull key")
        for directory in (guest, host, staged, retained):
            for path in directory.iterdir():
                with path.open("rb") as stream:
                    os.fsync(stream.fileno())
            DISK["sync_dir"](directory)
        RECEIPTS["durable_replace"](
            packet / "seal.json", RECEIPTS["json_bytes"](signed)
        )
        # Make the completed directory the only visible outcome.
        if status := publish_packet(packet, output):
            return status
    print("STAGED/SEALED", flush=True)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in (
        "job",
        "source",
        "guest-identity",
        "host-identity",
        "output",
        "seal-key",
    ):
        parser.add_argument(f"--{name}", type=Path, required=True)
    admission = parser.add_mutually_exclusive_group(required=True)
    admission.add_argument("--pull-allowed-signers", type=Path)
    admission.add_argument("--main-actions-read", type=Path)
    for name in ("run-id", "verified-sha256"):
        parser.add_argument(f"--{name}", required=True)
    parser.add_argument("--env-sha256")
    parser.add_argument("--admit-d1-environment", action="store_true")
    parser.add_argument("--lease-receipt", type=Path, action="append", default=[])
    parser.add_argument("--guest-image-archive", type=Path)
    os.umask(0o077)
    try:
        args = parser.parse_args()
        if args.admit_d1_environment:
            digest = admit_d1_environment(args)
            if digest is None:
                return 75
            print(digest, flush=True)
            return 0
        if not isinstance(args.env_sha256, str) or not re.fullmatch(
            r"[a-f0-9]{64}", args.env_sha256
        ):
            raise ValueError("missing environment admission digest")
        return seal(args)
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        subprocess.SubprocessError,
        RECEIPTS["Pending"],
        RECEIPTS["RateLimit"],
        DISK["Hold"],
    ):
        raise SystemExit(
            "HOLD_DEV_INSTALL_SEAL: invalid or incomplete D1 inputs"
        ) from None


if __name__ == "__main__":
    raise SystemExit(main())
