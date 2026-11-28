#!/usr/bin/env python3
"""Render and seal the install packet for an admitted D1 handover."""

import argparse
import ctypes
import json
import os
from pathlib import Path
from runpy import run_path
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
TEMPLATES = HERE / "templates"
RENDER = run_path(str(HERE / "render.py"))
RECEIPTS = run_path(str(TEMPLATES / "pull-agent.py"))
HOST = run_path(str(TEMPLATES / "host-maintenance.py"))
DISK = run_path(str(TEMPLATES / "frozen-disk.py"))
NATIVE_STAGE = (
    "guard-closed.py",
    "images-manifest.json",
    "old-held-readback.py",
    "transfer.sh",
)
HOST_STAGE = (
    "overlay-action.sh",
    "frozen-disk.py",
    "host-maintenance.py",
    "host.env",
    "dev-guest-phase.sh",
    "dev-step-lock.sh",
    "probe-up.py",
    "run-id",
)
EVIDENCE = ("host-staging.log", "host-export.json", "restore-proof.json")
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


def verify_source(source, offer):
    private_directory(source)
    git = ["git", "--no-replace-objects", "-C", source]
    env = RECEIPTS["command_env"](source.parent) | {
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_ALLOW_PROTOCOL": "",
    }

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
        "render.py",
        *(
            f"templates/{name}"
            for name in (*RENDER["SCRIPTS"], *RENDER["HOST_SCRIPTS"])
        ),
    )
    for name in names:
        if (
            read_git("show", f"{commit}:scripts/dev-install/{name}")
            != (HERE / name).read_bytes()
        ):
            raise ValueError("candidate render kit differs from installed kit")


def verify_packet(directory, name):
    subprocess.run(
        ["sha256sum", "--check", "--strict", "--quiet", name],
        cwd=directory,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=30,
    )
    return sha256((directory / name).read_bytes())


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


def seal(args):
    for path in (args.job, args.job / "staging", args.output.parent):
        private_directory(path)
    if not RENDER["absolute_path"](str(args.output)) or os.path.lexists(args.output):
        raise ValueError("expected a fresh absolute output directory")
    if not HOST["RUN_ID"].fullmatch(args.run_id):
        raise ValueError("invalid run ID")
    raw = private_bytes(args.job / "verified.json")
    offer = json.loads(raw)
    RECEIPTS["validate_handover"](offer)
    if raw != RECEIPTS["json_bytes"](offer) or sha256(raw) != args.verified_sha256:
        raise ValueError("D1 handover digest mismatch")
    HOST["private_file"](args.pull_allowed_signers)
    RECEIPTS["verify_receipt"](
        offer,
        args.pull_allowed_signers,
        args.job,
        principal="wasalx-dev-pull",
        namespace=RECEIPTS["PULL_NAMESPACE"],
    )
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
    manifest_sha = offer["release_asset_digest"].removeprefix("sha256:")
    if sha256(files["images-manifest.json"]) != manifest_sha:
        raise ValueError("release manifest mismatch")
    evidence = {name: private_bytes(args.job / name) for name in EVIDENCE}
    original = private_bytes(args.job / "original-dropin.conf")
    staged_marker = f" HOST_STAGING_PASS images={offer['counts']['product']}".encode(
        "ascii"
    )
    if not all(evidence.values()) or not any(
        row.endswith(staged_marker) for row in evidence["host-staging.log"].splitlines()
    ):
        raise ValueError("D1 stage or rollback evidence missing")
    if sha256(original) != identity["ORIGINAL_SHA"]:
        raise ValueError("D1 original drop-in digest mismatch")
    owner_only(args.guest_identity)
    if HOST["private_file"](args.seal_key).st_mode & 0o077:
        print("HOLD_DEV_SEAL_KEY_CUSTODY", file=sys.stderr)
        return 1
    for path in args.lease_receipt:
        HOST["private_file"](path)
    run = {
        "tag": args.run_id[:8] + "-" + args.run_id[9:15],
        "commit": offer["commit"],
        "tree": offer["tree"],
        "env_sha256": args.env_sha256,
    }
    output = args.output
    identity.update(
        STAGING=str(output / "staging"),
        MANIFEST_SHA=manifest_sha,
        HOST_EXPORT_RECEIPT=str(output / "evidence/host-export.json"),
        HOST_STAGING_RECEIPT=str(output / "evidence/host-staging.log"),
    )
    with tempfile.TemporaryDirectory(prefix=".seal-", dir=output.parent) as temporary:
        packet = Path(temporary) / "packet"
        guest, host, staged = (packet / name for name in ("guest", "host", "staging"))
        RENDER["render"](RENDER["load_identity"](args.guest_identity), run, guest)
        RENDER["render_host"](
            identity, args.run_id, run["commit"], args.lease_receipt, host
        )
        files.update({name: (host / name).read_bytes() for name in HOST_STAGE})
        RENDER["write_packet"](staged, files)
        (staged / "SHA256SUMS").rename(staged / "DEV-SHA256SUMS")
        retained = packet / "evidence"
        RENDER["write_packet"](retained, evidence | {"verified.json": raw})
        (host / "original-dropin.conf").write_bytes(original)
        with (host / "SHA256SUMS").open("ab") as sums:
            sums.write(f"{sha256(original)}  original-dropin.conf\n".encode("ascii"))
        data = {
            "schema": "ot3.wasalx.dev-install-seal/v1",
            "status": "STAGED/SEALED",
            "tag": offer["tag"],
            "commit": run["commit"],
            "tree": run["tree"],
            "release_asset_digest": offer["release_asset_digest"],
            "run_id": args.run_id,
            "receipt": {
                "prev_hash": RECEIPTS["content_digest"](raw),
                "produced_utc": RECEIPTS["stamp"](),
            },
            "sha256": {
                "guest": verify_packet(guest, "SHA256SUMS"),
                "host": verify_packet(host, "SHA256SUMS"),
                "staging": verify_packet(staged, "DEV-SHA256SUMS"),
                "evidence": verify_packet(retained, "SHA256SUMS"),
                "original_dropin": sha256(original),
            },
        }
        signed = RECEIPTS["sign_receipt"](
            data, args.seal_key, packet, namespace=SEAL_NAMESPACE
        )
        if signed["signer"] == offer["signer"]:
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
        "pull-allowed-signers",
    ):
        parser.add_argument(f"--{name}", type=Path, required=True)
    for name in ("run-id", "env-sha256", "verified-sha256"):
        parser.add_argument(f"--{name}", required=True)
    parser.add_argument("--lease-receipt", type=Path, action="append", default=[])
    os.umask(0o077)
    try:
        return seal(parser.parse_args())
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        raise SystemExit(
            "HOLD_DEV_INSTALL_SEAL: invalid or incomplete D1 inputs"
        ) from None


if __name__ == "__main__":
    raise SystemExit(main())
