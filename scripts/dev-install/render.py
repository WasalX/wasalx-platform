#!/usr/bin/env python3
"""Render the portable DEV install plumbing from an operator-owned identity."""

import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path, PurePosixPath
import re
from runpy import run_path
import shlex


TEMPLATES = Path(__file__).with_name("templates")
ROOT = TEMPLATES.parents[2]
PULL_PATHS = ("install_dir", "receipt_key")
PULL_SERVICE = "wasalx-dev-pull.service"
PULL_TIMER = "wasalx-dev-pull.timer"
GUEST_ENTRY = "guest-run.py"
GUEST_CHECKS = ("transfer.sh", "guard-closed.py", "old-held-readback.py")
SCRIPTS = ("dispatch.py", "probe.py", "receive.py", GUEST_ENTRY, *GUEST_CHECKS)
STAGE_CONFIG = Path("scripts/release/compose-stage-config.json")
ENV_VALIDATOR = Path("scripts/release/preflight-full-env.mjs")
GUEST_TOOLS = PurePosixPath("/usr/local/lib/wasalx-kit")
ARCHIVE_SOURCES = tuple(
    Path("scripts/release") / name
    for name in ("image_archive.py", "installer-stages.mjs")
)
HOST_ENTRIES = {
    "ENGINE_FREE": "engine-free.py",
    "POWEROFF_HELPER": "qmp-poweroff.py",
}
HOST_SCRIPTS = (
    *HOST_ENTRIES.values(),
    "dev-guest-phase.sh",
    "dev-step-lock.sh",
    "frozen-disk.py",
    "generation-promotion.sh",
    "host-maintenance.py",
    "native-cycle.sh",
    "native-driver.py",
    "install-or-discard.sh",
    "overlay-action.sh",
    "probe-up.py",
    "register.sh",
    "run-install.sh",
)
HOST_PATHS = (
    "ALLOW_START",
    "DEV_STEP_LOCK",
    "DIR",
    "DISK_MOUNT_SOURCE",
    "DISK_STATE",
    "DROPIN",
    "GUEST_KEY",
    "GUEST_KNOWN_HOSTS",
    "MARKER_DIRECTORY",
    "OVERLAY",
    "QMP",
    "STAGING",
    "STATE_MOUNT_SOURCE",
    "TOP",
)
HOST_PATTERNS = {
    "VM": r"[A-Za-z0-9_.@-]+\.service",
    "VM_USER": r"[a-z_][a-z0-9_-]*",
    "VM_GROUP": r"[a-z_][a-z0-9_-]*",
    "VM_NAME": r"[a-zA-Z0-9_.-]+",
    "VM_NETDEV": r"[A-Za-z0-9_.:,=+\[\]-]+",
    "GUEST_HOSTNAME": r"[a-zA-Z0-9_.-]+",
    "GUEST_USER": r"[a-z_][a-z0-9_-]*",
    "GUEST_ADDRESS": r"[0-9.]+",
    "REVIEW_SUFFIX": r"\.[a-zA-Z0-9.-]+",
    "PORTAL_ORIGIN": r"https://[a-z0-9][a-z0-9.-]+(?::[0-9]+)?",
    "IDENTITY_ORIGIN": r"https://[a-z0-9][a-z0-9.-]+(?::[0-9]+)?",
    "ENGINE_RUN": r"[0-9]{8}T[0-9]{6}(?:\.[0-9]+)?Z",
    "LEASE_PREFIX": r"[a-z0-9][a-z0-9-]*",
    "MARKER_PREFIX": r"[a-z0-9][a-z0-9-]*",
    "TOOLING_SHA": r"[0-9a-f]{40}",
    **dict.fromkeys(("ORIGINAL_SHA", "MANIFEST_SHA"), r"[0-9a-f]{64}"),
    **dict.fromkeys(
        ("INSTALL_NOT_BEFORE", "INSTALL_CUTOFF", "DISCARD_LIMIT"),
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z",
    ),
    **dict.fromkeys(
        ("TOP_DRIVE", "OVERLAY_DRIVE", "SEED_DRIVE"), r"file=/[a-zA-Z0-9_./,=-]+"
    ),
}
HOST_NUMBERS = (
    "ROOT_FLOOR_BYTES",
    "OVERLAY_FLOOR_BYTES",
    "VIRTUAL_BYTES",
    "GUEST_PORT",
)
PATH_FIELDS = ("probe_home", "original_env", "ssh_key", "ssh_known_hosts")
PATTERNS = {
    "expected_hostname": r"[a-z0-9][a-z0-9.-]{0,252}",
    "guest_user": r"[a-z_][a-z0-9_-]{0,31}",
    "review_origin_suffix": r"\.[a-z0-9][a-z0-9.-]{0,251}",
    "project": r"[a-z0-9][a-z0-9_.-]{0,62}",
    "guard_unit": r"[a-zA-Z0-9_.@-]+\.service",
    "guard_table": r"[a-zA-Z0-9_]+",
    "guard_sha256": r"[a-f0-9]{64}",
    "portal_origin": r"https://[a-z0-9][a-z0-9.-]+(?::[0-9]+)?",
    "identity_origin": r"https://[a-z0-9][a-z0-9.-]+(?::[0-9]+)?",
}


def load_identity(path):
    identity = json.loads(path.read_bytes())
    scalar_fields = {
        "guest_address",
        "guest_port",
        "private_umask",
        "checkout_umask",
        "probe_seconds",
    }
    if (
        not isinstance(identity, dict)
        or set(identity) != set(PATH_FIELDS) | PATTERNS.keys() | scalar_fields
    ):
        raise ValueError("invalid identity fields")
    for name in PATH_FIELDS:
        value = identity[name]
        if not isinstance(value, str) or not re.fullmatch(r"/[a-zA-Z0-9_./-]+", value):
            raise ValueError(f"invalid identity path: {name}")
        parsed = PurePosixPath(value)
        if str(parsed) != value or ".." in parsed.parts or parsed.anchor != "/":
            raise ValueError(f"noncanonical identity path: {name}")
    for name, pattern in PATTERNS.items():
        if not isinstance(identity[name], str) or not re.fullmatch(
            pattern, identity[name]
        ):
            raise ValueError(f"invalid identity field: {name}")
    if not isinstance(identity["guest_address"], str):
        raise ValueError("invalid guest address")
    ipaddress.IPv4Address(identity["guest_address"])
    for name, minimum, maximum in (("guest_port", 1, 65535), ("probe_seconds", 1, 600)):
        if type(identity[name]) is not int or not minimum <= identity[name] <= maximum:
            raise ValueError(f"invalid identity field: {name}")
    if identity["private_umask"] != "077" or identity["checkout_umask"] != "022":
        raise ValueError("invalid private or checkout umask")
    return identity


def render(identity, run, bundle):
    for name, pattern in {
        "tag": r"[0-9]{8}-[a-z0-9-]{1,39}",
        "commit": r"[0-9a-f]{40}",
        "tree": r"[0-9a-f]{40}",
        "env_sha256": r"[0-9a-f]{64}",
    }.items():
        if not re.fullmatch(pattern, run[name]):
            raise ValueError(f"invalid run field: {name}")

    files = {
        name: (TEMPLATES / name).read_text(encoding="utf-8").encode()
        for name in SCRIPTS
    }
    files.update(render_guest_checks(identity))
    files["packet.json"] = (
        json.dumps({"identity": identity, "run": run}, indent=2, sort_keys=True) + "\n"
    ).encode()
    write_packet(bundle, files)


def render_guest_checks(identity):
    guard = {
        name: identity[name]
        for name in ("expected_hostname", "guard_unit", "guard_table", "guard_sha256")
    }
    config = json.loads((ROOT / STAGE_CONFIG).read_bytes())
    policy = {"project": identity["project"], "held": config["devHeldServices"]}
    return {
        name: (TEMPLATES / name)
        .read_text(encoding="utf-8")
        .encode()
        .replace(marker, repr(value).encode())
        for name, marker, value in (
            ("guard-closed.py", b"None  # render:guard", guard),
            ("old-held-readback.py", b"None  # render:held", policy),
        )
    }


def render_guest_tools(identity, bundle):
    validator = (ROOT / ENV_VALIDATOR).read_bytes()
    digest = hashlib.sha256(validator).hexdigest()
    snapshot = GUEST_TOOLS / "env-snapshot"
    validate = GUEST_TOOLS / "validate"
    sudoers = "".join(
        f'{identity["guest_user"]} ALL=(root) NOPASSWD: NOSETENV: {command} ""\n'
        for command in (snapshot, validate)
    )
    files = (
        (snapshot, "0555", (TEMPLATES / "env-snapshot.py").read_text(encoding="utf-8")),
        (validate, "0555", f'#!/bin/sh\nexec {snapshot} validate "$@"\n'),
        (GUEST_TOOLS / "original-env", "0400", identity["original_env"] + "\n"),
        (GUEST_TOOLS / f"validators/{digest}.mjs", "0444", validator.decode("utf-8")),
        ("/etc/sudoers.d/wasalx-kit", "0440", sudoers),
    )
    cloud_config = {
        "write_files": [
            {
                "path": str(path),
                "owner": "root:root",
                "permissions": mode,
                "content": content,
            }
            for path, mode, content in files
        ],
    }
    contents = "#cloud-config\n" + json.dumps(cloud_config, indent=2) + "\n"
    write_packet(bundle, {"cloud-config.yaml": contents.encode()})


def absolute_path(value):
    return (
        isinstance(value, str)
        and re.fullmatch(r"/[a-zA-Z0-9_./-]+", value)
        and str(PurePosixPath(value)) == value
        and ".." not in PurePosixPath(value).parts
        and PurePosixPath(value).anchor == "/"
    )


def guest_tag(run_id):
    return run_id[:8] + "-" + run_id[9:15]


def render_host(
    identity,
    run_id,
    commit,
    receipts,
    bundle,
    *,
    guest_sha256=None,
    installed=None,
    validator=None,
):
    fields = set(HOST_PATHS) | HOST_PATTERNS.keys() | set(HOST_NUMBERS) | {"TOP_CHAIN"}
    optional = {"DEV_STEP_RECORD", "LEASE_RECEIPT_SHA256S", "LEASE_RECEIPT_POLICY"}
    if isinstance(identity, dict):
        # Older operator inputs still include these retired evidence paths.
        identity = {
            key: value
            for key, value in identity.items()
            if key
            not in {
                "GUEST_RUN_SCRIPT",
                "GUEST_VOLUME_SOURCE",
                "HOST_EXPORT_RECEIPT",
                "HOST_STAGING_RECEIPT",
                "POWEROFF_SHA",
                *HOST_ENTRIES,
            }
        }
    if not isinstance(identity, dict) or set(identity) - optional != fields:
        raise ValueError("invalid host identity fields")
    for key in HOST_PATHS:
        if not absolute_path(identity[key]):
            raise ValueError(f"invalid host path: {key}")
    for key, pattern in HOST_PATTERNS.items():
        if not isinstance(identity[key], str) or not re.fullmatch(
            pattern, identity[key]
        ):
            raise ValueError(f"invalid host field: {key}")
    for key in HOST_NUMBERS:
        if type(identity[key]) is not int or not 0 < identity[key] < 2**63:
            raise ValueError(f"invalid host number: {key}")
    if identity["GUEST_PORT"] > 65535:
        raise ValueError("invalid guest port")
    ipaddress.IPv4Address(identity["GUEST_ADDRESS"])
    for disk in ("TOP", "OVERLAY"):
        if (
            PurePosixPath(identity[disk]).parent != PurePosixPath(identity["DIR"])
            or identity[f"{disk}_DRIVE"].split(",", 1)[0] != f"file={identity[disk]}"
        ):
            raise ValueError("unbound VM drive")
    chain = identity["TOP_CHAIN"]
    if (
        not isinstance(chain, list)
        or not chain
        or not all(absolute_path(path) for path in chain)
        or chain[0] != identity["TOP"]
        or len(set(chain)) != len(chain)
        or identity["OVERLAY"] in chain
    ):
        raise ValueError("invalid TOP chain")
    if not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", run_id or "") or not re.fullmatch(
        r"[0-9a-f]{40}", commit or ""
    ):
        raise ValueError("invalid host run identity")
    expected = identity.get("LEASE_RECEIPT_SHA256S", [])
    if (
        not isinstance(expected, list)
        or not all(
            isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value)
            for value in expected
        )
        or len(expected) != len(receipts)
    ):
        raise ValueError(
            "lease receipts require an ordered list of expected SHA-256 hashes"
        )
    raw_receipts = [path.read_bytes() for path in receipts]
    if [hashlib.sha256(raw).hexdigest() for raw in raw_receipts] != expected:
        raise ValueError("lease receipt SHA-256 mismatch")
    maintenance = run_path(str(TEMPLATES / "host-maintenance.py"))
    record_path = maintenance["dev_step_record_path"](identity)
    if not absolute_path(record_path) or PurePosixPath(record_path).is_relative_to(
        PurePosixPath(identity["DEV_STEP_LOCK"]).parent
    ):
        raise ValueError("invalid host path: DEV_STEP_RECORD")
    policy = identity.get("LEASE_RECEIPT_POLICY")
    texts = [raw.decode("utf-8") for raw in raw_receipts]
    leases = maintenance["lease_budgets"](
        texts if maintenance["lease_receipts_match"](texts, policy) else []
    )
    for key in ("INSTALL_SECONDS", "DISCARD_SECONDS"):
        if not 0 < leases[key] < 2**31:
            raise ValueError(f"invalid lease duration: {key}")

    installed = installed if installed is not None else bundle.absolute()
    if not absolute_path(str(installed)):
        raise ValueError("invalid installed host packet path")
    files = {
        name: (TEMPLATES / name).read_text(encoding="utf-8").encode()
        for name in HOST_SCRIPTS
    }
    files[ENV_VALIDATOR.name] = (
        ROOT / ENV_VALIDATOR if validator is None else validator
    ).read_bytes()
    env = {
        **identity,
        **leases,
        **{key: str(installed / name) for key, name in HOST_ENTRIES.items()},
        "POWEROFF_SHA": hashlib.sha256(
            files[HOST_ENTRIES["POWEROFF_HELPER"]]
        ).hexdigest(),
        "TOP_CHAIN": json.dumps(chain),
        "REV": commit,
        "DEV_STEP_RECORD": record_path,
        "GUEST_RUN_SCRIPT": f"/var/lib/wasalx-dev-install/{guest_tag(run_id)}/{GUEST_ENTRY}",
        "LEASE_RECEIPT_SHA256S": json.dumps(expected),
    }
    if guest_sha256 is not None:
        env["GUEST_PACKET_SHA256"] = guest_sha256
    if "LEASE_RECEIPT_POLICY" in identity:
        env["LEASE_RECEIPT_POLICY"] = json.dumps(policy, sort_keys=True)
    files["run-id"] = (run_id + "\n").encode()
    files["host.env"] = "".join(
        f"export {key}={shlex.quote(str(value))}\n"
        for key, value in sorted(env.items())
    ).encode()
    write_packet(bundle, files)
    for name in (*HOST_ENTRIES.values(), "native-driver.py"):
        (bundle / name).chmod(0o700)


def render_pull(identity, bundle):
    legacy_trust = {"cosign", "trusted_root", "trusted_root_sha256"}
    if not isinstance(identity, dict) or set(identity) - legacy_trust != {
        *PULL_PATHS,
        "mode",
    }:
        raise ValueError("invalid pull identity fields")
    if identity["mode"] != "report":
        raise ValueError("invalid pull mode or trust pin")
    for field in PULL_PATHS:
        if not absolute_path(identity[field]):
            raise ValueError(f"invalid pull path: {field}")
    config = {"mode": identity["mode"]}
    service = (TEMPLATES / PULL_SERVICE).read_text(encoding="utf-8")
    for field in ("install_dir", "receipt_key"):
        service = service.replace(f"@{field.upper()}@", identity[field])
    files = {
        "pull-agent.py": (TEMPLATES / "pull-agent.py")
        .read_text(encoding="utf-8")
        .encode(),
        PULL_SERVICE: service.encode(),
        PULL_TIMER: (TEMPLATES / PULL_TIMER).read_text(encoding="utf-8").encode(),
        "pull-config.json": (
            json.dumps(config, indent=2, sort_keys=True) + "\n"
        ).encode(),
    }
    for name in (
        "scripts/dev-install/pull-verify.mjs",
        "scripts/release/installer-hosted-images.mjs",
        "scripts/installer-evidence.mjs",
        "scripts/release/installer-hosted-bundles.py",
        "scripts/release/cosign-pin.json",
        "release/installer-images.json",
    ):
        files[name] = (ROOT / name).read_bytes()
    write_packet(bundle, files)


def write_packet(bundle, files):
    files["SHA256SUMS"] = "".join(
        f"{hashlib.sha256(data).hexdigest()}  {name}\n"
        for name, data in sorted(files.items())
    ).encode("ascii")
    os.umask(0o077)
    bundle.mkdir(parents=True, exist_ok=False)
    for name, data in files.items():
        path = bundle / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as output:
            output.write(data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    kind = parser.add_mutually_exclusive_group(required=True)
    kind.add_argument("--identity", type=Path)
    kind.add_argument("--host-identity", type=Path)
    kind.add_argument("--pull-identity", type=Path)
    kind.add_argument("--guest-tools-identity", type=Path)
    parser.add_argument("--run-id")
    parser.add_argument("--lease-receipt", type=Path, action="append", default=[])
    parser.add_argument("--output", type=Path, required=True)
    for name in ("tag", "commit", "tree", "env-sha256"):
        parser.add_argument(f"--{name}")
    args = parser.parse_args()
    if args.host_identity:
        if (
            not args.run_id
            or not args.commit
            or args.tag
            or args.tree
            or args.env_sha256
        ):
            parser.error(
                "host packets require --run-id and --commit and accept raw --lease-receipt inputs"
            )
        render_host(
            json.loads(args.host_identity.read_bytes()),
            args.run_id,
            args.commit,
            args.lease_receipt,
            args.output,
        )
    elif args.pull_identity or args.guest_tools_identity:
        if any(
            (
                args.run_id,
                args.lease_receipt,
                args.tag,
                args.commit,
                args.tree,
                args.env_sha256,
            )
        ):
            parser.error(
                "run coordinates and lease receipts do not apply to identity-only packets"
            )
        if args.pull_identity:
            render_pull(json.loads(args.pull_identity.read_bytes()), args.output)
        else:
            render_guest_tools(load_identity(args.guest_tools_identity), args.output)
    else:
        if (
            args.run_id
            or args.lease_receipt
            or not all((args.tag, args.commit, args.tree, args.env_sha256))
        ):
            parser.error(
                "guest packets require --tag, --commit, --tree and --env-sha256"
            )
        run = {
            key: getattr(args, key) for key in ("tag", "commit", "tree", "env_sha256")
        }
        render(load_identity(args.identity), run, args.output)


if __name__ == "__main__":
    main()
