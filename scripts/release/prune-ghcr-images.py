#!/usr/bin/env python3
"""Prune stale WasalX commit-tagged GHCR versions without touching releases."""

from __future__ import annotations

import argparse
import io
import json
import re
import subprocess
import sys
import zipfile
from datetime import UTC, datetime, timedelta
from pathlib import Path

REPOSITORY = "WasalX/wasalx-platform"
CATALOG = Path(__file__).with_name("product-images.json")
COMMIT_TAG = re.compile(r"[0-9a-f]{40}\Z")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
REFERRER_TAG = re.compile(r"sha256-([0-9a-f]{64})\.(?:sig|att)\Z")
PROTECTED_TAGS = {"main", "dev", "stg", "prod", "latest"}
RETENTION_DAYS = 30
RECENT_MANIFESTS = 20
DELETE_GRACE = timedelta(hours=24)


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def _pages(raw: str | bytes, subject: str) -> list[dict]:
    try:
        value = json.loads(raw)
    except (TypeError, json.JSONDecodeError) as error:
        raise ValueError(f"Invalid GitHub API response for {subject}") from error
    require(
        isinstance(value, list)
        and value
        and all(isinstance(page, list) for page in value),
        f"Incomplete GitHub API pagination for {subject}",
    )
    result = [item for page in value for item in page]
    require(
        all(isinstance(item, dict) for item in result),
        f"Invalid GitHub API rows for {subject}",
    )
    return result


def gh_api(args: list[str], *, binary: bool = False) -> bytes | str:
    command = ["gh", "api", *args]
    try:
        output = subprocess.check_output(command, stderr=subprocess.PIPE, timeout=30)
    except (OSError, subprocess.CalledProcessError) as error:
        raise RuntimeError("GitHub API request failed") from error
    return output if binary else output.decode("utf-8")


def paginated(endpoint: str, subject: str) -> list[dict]:
    raw = gh_api(["--paginate", "--slurp", endpoint])
    return _pages(raw, subject)


def catalog_images() -> list[str]:
    rows = json.loads(CATALOG.read_text(encoding="utf-8"))
    require(
        isinstance(rows, list)
        and len(rows) == 21
        and all(
            isinstance(row, dict) and isinstance(row.get("image"), str) for row in rows
        ),
        "Invalid image catalog",
    )
    images = [row["image"] for row in rows]
    require(len(set(images)) == len(images), "Duplicate image catalog entry")
    return images


def parse_time(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError as error:
        raise ValueError("Invalid GHCR version timestamp") from error
    require(parsed.tzinfo is not None, "GHCR version timestamp must include a timezone")
    return parsed.astimezone(UTC)


def version_digest(version: dict) -> str | None:
    name = version.get("name")
    return name if isinstance(name, str) and DIGEST.fullmatch(name) else None


def version_tags(version: dict) -> list[str]:
    metadata = version.get("metadata")
    container = metadata.get("container") if isinstance(metadata, dict) else None
    tags = container.get("tags") if isinstance(container, dict) else None
    require(
        isinstance(tags, list) and all(isinstance(tag, str) for tag in tags),
        "Invalid GHCR tag metadata",
    )
    return tags


def protected_tag(tag: str, releases: set[str]) -> bool:
    return (
        tag in PROTECTED_TAGS or tag.startswith(("v", "buildcache")) or tag in releases
    )


def plan_prune(
    versions: list[dict],
    *,
    protected_digests: set[str],
    release_tags: set[str] | None = None,
    now: datetime | None = None,
) -> list[dict]:
    """Return deletion decisions. No registry calls occur in this function."""
    release_tags = set() if release_tags is None else release_tags
    now = (now or datetime.now(UTC)).astimezone(UTC)
    cutoff = now - timedelta(days=RETENTION_DAYS)
    normalized = []
    for version in versions:
        require(isinstance(version, dict), "Invalid GHCR version")
        version_id = version.get("id")
        require(
            isinstance(version_id, int) and version_id > 0, "Invalid GHCR version ID"
        )
        created = parse_time(version.get("created_at", ""))
        tags = version_tags(version)
        normalized.append(
            {
                "version": version,
                "id": version_id,
                "digest": version_digest(version),
                "tags": tags,
                "created": created,
                "protected": any(protected_tag(tag, release_tags) for tag in tags),
            }
        )

    stale_parent_ids = set()
    for row in normalized:
        commit_tags = [tag for tag in row["tags"] if COMMIT_TAG.fullmatch(tag)]
        if (
            row["digest"]
            and commit_tags
            and row["created"] < cutoff
            and not row["protected"]
            and row["digest"] not in protected_digests
            and all(COMMIT_TAG.fullmatch(tag) for tag in row["tags"])
        ):
            stale_parent_ids.add(row["id"])

    decisions = []
    for row in normalized:
        reason = "protected"
        delete = False
        if not row["protected"] and row["digest"] in protected_digests:
            reason = "referenced by a retained main manifest"
        elif row["id"] in stale_parent_ids:
            delete, reason = True, "stale commit-tagged image"
        elif not row["protected"] and row["created"] < cutoff:
            parents = [
                "sha256:" + match.group(1)
                for tag in row["tags"]
                if (match := REFERRER_TAG.fullmatch(tag))
            ]
            if parents and all(
                any(
                    parent == candidate["digest"]
                    and candidate["id"] in stale_parent_ids
                    for candidate in normalized
                )
                for parent in parents
            ):
                delete, reason = True, "stale referrer for deleted commit image"
            elif parents:
                reason = "referrer parent is retained or unavailable"
            else:
                reason = "unidentified or non-commit version"
        decisions.append(
            {
                "id": row["id"],
                "digest": row["digest"],
                "tags": row["tags"],
                "delete": delete,
                "reason": reason,
            }
        )
    return decisions


def release_protection() -> tuple[set[str], set[str]]:
    releases = paginated(f"repos/{REPOSITORY}/releases?per_page=100", "releases")
    tags = set()
    digests = set()
    for release in releases:
        tag = release.get("tag_name")
        require(isinstance(tag, str) and tag, "Invalid GitHub release tag")
        tags.add(tag)
        release_id = release.get("id")
        require(
            isinstance(release_id, int) and release_id > 0, "Invalid GitHub release ID"
        )
        assets = paginated(
            f"repos/{REPOSITORY}/releases/{release_id}/assets?per_page=100",
            f"assets for release {release_id}",
        )
        for asset in assets:
            require(isinstance(asset, dict), "Invalid GitHub release asset")
            if asset.get("name") != "images-manifest.json":
                continue
            asset_id = asset.get("id")
            require(
                isinstance(asset_id, int) and asset_id > 0,
                "Invalid release manifest asset ID",
            )
            raw = gh_api(
                [
                    f"repos/{REPOSITORY}/releases/assets/{asset_id}",
                    "-H",
                    "Accept: application/octet-stream",
                ]
            )
            try:
                manifest = json.loads(raw)
            except json.JSONDecodeError as error:
                raise ValueError("Invalid release image manifest asset") from error
            require(
                manifest.get("schemaVersion") == 1
                and manifest.get("repository") == REPOSITORY
                and manifest.get("publicationComplete") is True
                and isinstance(manifest.get("images"), dict),
                "Invalid release image manifest asset",
            )
            for row in manifest["images"].values():
                digest = row.get("digest") if isinstance(row, dict) else None
                require(DIGEST.fullmatch(digest or ""), "Invalid release image digest")
                digests.add(digest)
    return tags, digests


def recent_manifest_digests(now: datetime) -> set[str]:
    runs = paginated(
        f"repos/{REPOSITORY}/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=100",
        "successful main runs",
    )
    valid = []
    for run in runs:
        run_id, head_sha, created = (
            run.get("id"),
            run.get("head_sha"),
            run.get("created_at"),
        )
        require(isinstance(run_id, int) and run_id > 0, "Invalid main run ID")
        require(
            isinstance(head_sha, str) and COMMIT_TAG.fullmatch(head_sha),
            "Invalid main run SHA",
        )
        valid.append((parse_time(created), run_id, head_sha))
    valid.sort(reverse=True)
    # Re-runs of one commit must not consume one of the twenty distinct
    # publication slots.
    unique = {}
    for created, run_id, head_sha in valid:
        unique.setdefault(head_sha, (created, run_id, head_sha))
    valid = list(unique.values())
    valid.sort(reverse=True)
    cutoff = now - timedelta(days=RETENTION_DAYS)
    selected = valid[:RECENT_MANIFESTS] + [
        row for row in valid[RECENT_MANIFESTS:] if row[0] >= cutoff
    ]
    selected = {(run_id, head_sha) for _, run_id, head_sha in selected}
    protected = set()
    for run_id, head_sha in selected:
        artifacts = paginated(
            f"repos/{REPOSITORY}/actions/runs/{run_id}/artifacts?name=images-manifest&per_page=100",
            f"images-manifest artifacts for run {run_id}",
        )
        candidates = [
            artifact for artifact in artifacts if artifact.get("expired") is False
        ]
        require(
            len(candidates) == 1,
            f"Expected one retained manifest artifact for run {run_id}",
        )
        artifact_id = candidates[0].get("id")
        require(
            isinstance(artifact_id, int) and artifact_id > 0,
            "Invalid manifest artifact ID",
        )
        raw_zip = gh_api(
            [f"repos/{REPOSITORY}/actions/artifacts/{artifact_id}/zip"], binary=True
        )
        try:
            with zipfile.ZipFile(io.BytesIO(raw_zip)) as archive:
                names = archive.namelist()
                require(
                    names == ["images-manifest.json"],
                    "Unexpected manifest artifact members",
                )
                manifest = json.loads(archive.read(names[0]))
        except (OSError, json.JSONDecodeError, zipfile.BadZipFile) as error:
            raise ValueError(
                f"Invalid images-manifest artifact for run {run_id}"
            ) from error
        require(
            manifest.get("schemaVersion") == 1
            and manifest.get("repository") == REPOSITORY
            and manifest.get("platform") == "linux/amd64"
            and manifest.get("commit") == head_sha
            and manifest.get("publicationComplete") is True
            and isinstance(manifest.get("images"), dict),
            f"Invalid publication manifest for run {run_id}",
        )
        for image, row in manifest["images"].items():
            require(
                isinstance(image, str) and isinstance(row, dict),
                "Invalid manifest image row",
            )
            digest = row.get("digest")
            require(DIGEST.fullmatch(digest or ""), "Invalid manifest image digest")
            require(
                row.get("pullReference") == f"ghcr.io/wasalx/{image}@{digest}",
                "Invalid manifest pull reference",
            )
            protected.add(digest)
    return protected


def prune(*, dry_run: bool, now: datetime | None = None) -> int:
    now = (now or datetime.now(UTC)).astimezone(UTC)
    releases, release_digests = release_protection()
    protected = recent_manifest_digests(now) | release_digests
    decisions = []
    for image in catalog_images():
        versions = paginated(
            f"repos/{REPOSITORY}/packages/container/{image}/versions?per_page=100",
            f"GHCR versions for {image}",
        )
        decisions.extend(
            (image, decision)
            for decision in plan_prune(
                versions, protected_digests=protected, release_tags=releases, now=now
            )
        )
    for image, decision in decisions:
        print(json.dumps({"image": image, **decision}, sort_keys=True))
        if decision["delete"] and not dry_run:
            delete_version_safely(
                image,
                decision["id"],
                now=now,
            )
    return sum(decision["delete"] for _, decision in decisions)


def delete_version_safely(image: str, version_id: int, *, now: datetime) -> None:
    """Revalidate one live GHCR version immediately before deletion."""
    endpoint = f"repos/{REPOSITORY}/packages/container/{image}/versions/{version_id}"
    raw = gh_api([endpoint])
    try:
        version = json.loads(raw)
    except json.JSONDecodeError as error:
        raise ValueError("Invalid live GHCR version metadata") from error
    require(isinstance(version, dict), "Invalid live GHCR version metadata")
    require(version.get("id") == version_id, "GHCR version identity changed")
    tags = version_tags(version)
    digest = version_digest(version)
    require(digest is not None, "GHCR version lost its digest during prune")
    current_releases, current_release_digests = release_protection()
    require(
        not any(protected_tag(tag, current_releases) for tag in tags),
        "GHCR version acquired a protected tag during prune",
    )
    current_protected = recent_manifest_digests(now) | current_release_digests
    require(
        not any(protected_tag(tag, current_releases) for tag in tags)
        and digest not in current_protected,
        "GHCR version became protected during prune",
    )
    created = parse_time(version.get("created_at", ""))
    require(
        created <= now - DELETE_GRACE,
        "GHCR version is inside the deletion safety grace window",
    )
    gh_api(["--method", "DELETE", endpoint])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--now", help="UTC timestamp for deterministic planning tests")
    args = parser.parse_args(argv)
    try:
        now = parse_time(args.now) if args.now else None
        count = prune(dry_run=args.dry_run, now=now)
    except (RuntimeError, ValueError) as error:
        print(
            f"::error::GHCR retention stopped without deleting versions: {error}",
            file=sys.stderr,
        )
        return 1
    print(
        f"GHCR retention {'planned' if args.dry_run else 'deleted'} {count} stale version(s)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
