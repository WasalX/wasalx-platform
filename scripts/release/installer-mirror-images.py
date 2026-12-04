"""Publish and verify pinned image mirrors from the Compose inventory."""

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

from image_registry_retry import registry_output

COMPOSE = Path("compose.full.yaml")
BASE_COMPOSE = Path("compose.yaml")
INVENTORY = "x-object-storage-mirrors"
FIXTURES = "x-ci-fixture-mirrors"
REPOSITORY = r"[a-z0-9.-]+(?:/[a-z0-9._-]+)+"
IMAGE = re.compile(rf"({REPOSITORY})(?::[\w.-]+)?@(sha256:[0-9a-f]{{64}})")
MIRROR = re.compile(r"ghcr\.io/wasalx/[a-z0-9._-]+")


def load_compose(raw):
    # Use the same YAML parser as the Compose pin checks in validate-infra.sh.
    data = subprocess.check_output(
        [
            "ruby",
            "-rjson",
            "-ryaml",
            "-e",
            "puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true))",
        ],
        input=raw,
        timeout=5,
    )
    return json.loads(data)


def parse_reference(value, service):
    match = IMAGE.fullmatch(value) if isinstance(value, str) else None
    if not match:
        raise ValueError(f"{service}: expected an exact image digest")
    return match.groups()


def inventory(compose):
    rows = compose.get(INVENTORY)
    if not isinstance(rows, dict) or not rows:
        raise ValueError(f"Missing {INVENTORY} in {COMPOSE}")
    for service, row in rows.items():
        if not isinstance(row, dict) or row.keys() != {"mirror", "fallback", "staged"}:
            raise ValueError(f"{service}: expected mirror, fallback and staged fields")
        repository, digest = parse_reference(compose["services"][service]["image"], service)
        mirror = row["mirror"]
        fallback = row["fallback"]
        if not isinstance(mirror, str) or not MIRROR.fullmatch(mirror):
            raise ValueError(f"{service}: invalid mirror repository")
        if repository != mirror:
            raise ValueError(f"{service}: active image must use the configured mirror")
        if (
            not isinstance(fallback, str)
            or not re.fullmatch(REPOSITORY, fallback)
            or fallback == mirror
        ):
            raise ValueError(f"{service}: invalid fallback repository")
        staged = row["staged"]
        if staged is not None:
            staged_repository, staged_digest = parse_reference(staged, service)
            if staged_repository != fallback or staged_digest == digest:
                raise ValueError(
                    f"{service}: stage a different digest from the fallback repository"
                )
        yield service, f"{mirror}@{digest}", fallback, staged


def fixture_inventory(full, base):
    rows = full.get(FIXTURES)
    if not isinstance(rows, dict) or not rows:
        raise ValueError(f"Missing {FIXTURES} in {COMPOSE}")
    services = {"base-service": base["services"], "full-service": full["services"]}
    for name, row in rows.items():
        if not isinstance(row, dict):
            raise ValueError(f"{name}: expected a fixture mirror row")
        source_fields = row.keys() - {"mirror", "staged"}
        if len(source_fields) != 1 or not source_fields <= {"source", *services}:
            raise ValueError(f"{name}: configure exactly one source or Compose service")
        field = next(iter(source_fields))
        mirror = row.get("mirror")
        if not isinstance(mirror, str) or not MIRROR.fullmatch(mirror):
            raise ValueError(f"{name}: invalid mirror repository")
        source = row[field]
        if field in services:
            if not isinstance(source, str) or source not in services[field]:
                raise ValueError(f"{name}: unknown {field}: {source}")
            source = services[field][source]["image"]
            if isinstance(source, str) and "/" not in source:
                source = f"docker.io/library/{source}"
        upstream, digest = parse_reference(source, name)
        if upstream == mirror:
            raise ValueError(f"{name}: source already uses its mirror repository")
        staged = row.get("staged")
        if staged is not None:
            staged_upstream, staged_digest = parse_reference(staged, name)
            if staged_upstream != upstream or staged_digest == digest:
                raise ValueError(f"{name}: stage a different digest from {upstream}")
        yield name, upstream, f"{mirror}@{digest}", staged


def verify_manifest(reference, *, published=False, timeout=10, delays=()):
    raw = registry_output(
        "docker",
        "buildx",
        "imagetools",
        "inspect",
        "--raw",
        reference,
        timeout=timeout,
        delays=(10, 20) if published else delays,
        retry_missing_manifest=published,
    )
    actual = "sha256:" + hashlib.sha256(raw).hexdigest()
    if actual != reference.rsplit("@", 1)[1]:
        raise ValueError(f"Digest mismatch for {reference}: got {actual}")


def publish(source, mirrored, fallback=None):
    mirror, digest = mirrored.split("@", 1)
    tag = f"{mirror}:sha256-{digest.removeprefix('sha256:')}"
    references = (source, f"{fallback}@{digest}") if fallback else (source,)
    for reference in references:
        try:
            verify_manifest(reference)
            if reference == mirrored:
                break
            # Preserve both single-manifest and index bytes.
            subprocess.run(
                [
                    "docker",
                    "buildx",
                    "imagetools",
                    "create",
                    "--prefer-index=false",
                    "--tag",
                    tag,
                    reference,
                ],
                check=True,
                timeout=120,
            )
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            if reference == references[-1]:
                raise
            print(
                f"Could not use {source}. Trying the same digest from {fallback}.",
                file=sys.stderr,
            )
        else:
            break
    verify_manifest(mirrored, published=True)
    print(f"Verified {mirrored}")


def verify_active(rows, base):
    base_rows = base.get(INVENTORY, {})
    if base_rows.keys() - {row[0] for row in rows}:
        raise ValueError("An object-storage mirror is missing from the inventory")
    for service, active, _, _ in rows:
        previous = base_rows.get(service, {})
        mirror, digest = active.split("@", 1)
        _, base_digest = parse_reference(base["services"][service]["image"], service)
        staged = previous.get("staged")
        staged_digest = parse_reference(staged, service)[1] if staged is not None else None
        if previous.get("mirror") != mirror or digest not in (base_digest, staged_digest):
            raise ValueError(
                f"{service}: stage this exact digest on main before activation"
            )
    for _, active, _, _ in rows:
        verify_manifest(active, timeout=4, delays=(1, 2))
        print(f"Verified {active}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["publish", "verify", "references", "fixture"])
    parser.add_argument("fixture", nargs="?")
    parser.add_argument("--pull", action="store_true")
    parser.add_argument("--base")
    args = parser.parse_args()
    if args.command == "verify" and not re.fullmatch("[0-9a-f]{40}", args.base or ""):
        parser.error("verify requires the exact protected base SHA")
    if args.command == "fixture" and not args.fixture:
        parser.error("fixture requires an inventory name")
    if args.command != "fixture" and (args.fixture or args.pull):
        parser.error("only fixture accepts a name or --pull")

    compose = load_compose(COMPOSE.read_bytes())
    if args.command in {"fixture", "publish"}:
        fixtures = {
            name: (upstream, reference, staged)
            for name, upstream, reference, staged in fixture_inventory(
                compose, load_compose(BASE_COMPOSE.read_bytes())
            )
        }
    if args.command == "fixture":
        if args.fixture not in fixtures:
            parser.error(f"unknown fixture: {args.fixture}")
        _, reference, _ = fixtures[args.fixture]
        if args.pull:
            subprocess.run(["docker", "pull", reference], check=True, stdout=sys.stderr)
        print(reference)
        return

    rows = list(inventory(compose))
    if args.command == "references":
        references = [
            {"source": active, "mirror": active} for _, active, _, _ in rows
        ]
        print(json.dumps(references))
    elif args.command == "verify":
        base = subprocess.check_output(
            ["git", "show", f"{args.base}:{COMPOSE}"], timeout=5
        )
        verify_active(rows, load_compose(base))
    else:
        for service, active, fallback, staged in rows:
            publish(active, active, fallback)
            if staged is not None:
                upstream, digest = parse_reference(staged, service)
                mirror = active.split("@", 1)[0]
                publish(f"{upstream}@{digest}", f"{mirror}@{digest}")
        for upstream, active, staged in fixtures.values():
            publish(active, active, upstream)
            if staged is not None:
                _, digest = parse_reference(staged, active)
                mirror = active.split("@", 1)[0]
                publish(f"{upstream}@{digest}", f"{mirror}@{digest}")


if __name__ == "__main__":
    try:
        main()
    except (
        KeyError,
        TypeError,
        ValueError,
        OSError,
        subprocess.SubprocessError,
    ) as error:
        sys.exit(f"Image mirrors: {error}")
