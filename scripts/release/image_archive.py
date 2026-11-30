"""Verify the image identities and config bytes in an untagged Docker export."""

import hashlib
import json
import re
import tarfile


DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
JSON_LIMIT = 4 * 1024 * 1024
MEMBERS_PER_IMAGE = 256
ARCHIVE_OVERHEAD = 32
IMAGE_MANIFESTS = {
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
}


def blob_name(digest):
    if not isinstance(digest, str) or not DIGEST.fullmatch(digest):
        raise ValueError("Invalid archive digest")
    return "blobs/sha256/" + digest.removeprefix("sha256:")


def archive_json(archive, members, name, digest=None):
    member = members[name]
    if not member.isfile() or not 0 < member.size <= JSON_LIMIT:
        raise ValueError("Invalid archive metadata member")
    with archive.extractfile(member) as stream:
        raw = stream.read()
    if digest and "sha256:" + hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("Archive metadata digest mismatch")
    return json.loads(raw)


def verify_image_archive(path, references, exact_manifests=frozenset()):
    try:
        return read_image_archive(path, references, exact_manifests)
    except RecursionError as error:
        raise ValueError("Archive metadata nesting is too deep") from error


def read_image_archive(path, references, exact_manifests):
    want = {ref.rpartition("@")[2]: config for ref, config in references.items()}
    configs = set(want.values())
    if not configs or not all(DIGEST.fullmatch(digest) for digest in want):
        raise ValueError("Expected attested archive images")
    # Two entries per Docker layer, with room for archive metadata.
    member_limit = ARCHIVE_OVERHEAD + MEMBERS_PER_IMAGE * len(references)
    with tarfile.open(path, "r:") as archive:
        members = {}
        for member in archive:
            if len(members) >= member_limit:
                raise ValueError("Archive has too many members")
            if member.name in members:
                raise ValueError("Duplicate archive member")
            members[member.name] = member
        index = archive_json(archive, members, "index.json")
        if index["schemaVersion"] != 2:
            raise ValueError("Invalid archive image index")

        indexed = {}
        for entry in index["manifests"]:
            digest = entry["digest"]
            image = archive_json(archive, members, blob_name(digest), digest)
            config = image["config"]["digest"]
            if (
                entry["mediaType"] not in IMAGE_MANIFESTS
                or image["mediaType"] != entry["mediaType"]
                or image["schemaVersion"] != 2
                or digest in indexed
                or (digest in want and want[digest] != config)
            ):
                raise ValueError("Archive manifest binding mismatch")
            indexed[digest] = config

        legacy = archive_json(archive, members, "manifest.json")
        if (
            len(legacy) != len(indexed)
            or {row["Config"] for row in legacy}
            != {blob_name(config) for config in configs}
            or any(row.get("RepoTags") not in (None, []) for row in legacy)
        ):
            raise ValueError("Archive does not contain the exact untagged configs")
        if not exact_manifests <= indexed.keys() or set(indexed.values()) != configs:
            raise ValueError(
                "Archive index is missing an admitted config or includes an extra one"
            )
        for config in configs:
            document = archive_json(archive, members, blob_name(config), config)
            if not isinstance(document, dict):
                raise ValueError("Invalid archive image config")
            if (document.get("os"), document.get("architecture")) != ("linux", "amd64"):
                raise ValueError("Archive image platform is not linux/amd64")
    return indexed
