"""Public-source image builds and inspected, signed digest receipts (linux/amd64)."""

import argparse
import hashlib
import io
import json
import os
import re
import shlex
import stat
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import urllib.request
import zipfile
from fnmatch import fnmatchcase
from pathlib import Path, PurePosixPath
from time import monotonic, sleep

from image_registry_retry import (
    TRANSIENT,
    CosignPublicationFailure,
    last_diagnostic,
    registry_output,
)

ROOT = Path(__file__).resolve().parents[2]
REPOSITORY = "WasalX/wasalx-platform"
SOURCE = "https://github.com/" + REPOSITORY
MAIN_PUBLISHER = SOURCE + "/.github/workflows/branch-image.yml@refs/heads/main"
CATALOG_PATH = "scripts/release/product-images.json"
INSTALLER_CATALOG_PATH = "release/installer-images.json"
PRODUCTION_SIDECAR = "production-secret-sidecar"
CI_WORKFLOW = ".github/workflows/ci.yml"
BUILDKIT_CONFIG = ".github/buildkit.toml"
PR_BASE = "HEAD^1"
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
SHA = re.compile(r"[0-9a-f]{40}")
RECEIPT_MAX_BYTES = 1024 * 1024
# Leave time for process cleanup and error reporting under the workflow's one-minute cap.
RECEIPT_DOWNLOAD_SECONDS = 55
RECEIPT_REQUEST_SECONDS = 10
RECEIPT_RETRY_DELAYS = (0.5, 1)
GH_HTTP_ERROR = re.compile(r"^gh: (?:[^\n]* \()?HTTP ([45][0-9]{2})\)?$", re.MULTILINE)
ADDON_STAGED = (
    "zammad-package/",
    "build/zammad/",
    "build/addon-licenses/",
    "tests/fixtures/",
)
RERUN_ALL = {
    "scripts/release/images-by-digest.py",  # Selects, builds, and inspects images.
    "scripts/release/image_registry_retry.py",  # Shared by image builds and publishing.
    CI_WORKFLOW,  # Configures the PR image build jobs and their inputs.
    BUILDKIT_CONFIG,
    ".github/actions/ci-buildx/action.yml",
    "scripts/release/prepare-buildx-cache.sh",
    "scripts/release/fetch-verified-asset.sh",
    CATALOG_PATH,  # Supplies the Dockerfile and image matrix.
    "zammad-addon.json",  # Pins the public add-on source passed to image builds.
}
CACHED_IMAGES = {
    "foundation-keycloak",
    "production-alertmanager",
    "production-prometheus",
    "zammad",
    "production-otel",
    "control-api",
    "connector-worker",
    "portal",
    "tenant-provisioner",
    "tenant-workspace-controller",
    "workspace-provider",
    "identity-policy-activator",
    "invitation-mailer",
}
CREDENTIAL = re.compile(
    rb"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----\r?\n"
    rb"[A-Za-z0-9+/=]{40,128}\r?\n[A-Za-z0-9+/=]{40,128}|\bgh[pousr]_[A-Za-z0-9]{36,}\b"
)
PEM = re.compile(
    rb"-----BEGIN ((?:RSA |EC |OPENSSH )?PRIVATE KEY)-----\r?\n"
    rb"(?:[A-Za-z0-9+/=]+\r?\n)+-----END \1-----"
)
# Public built-in hello-world TLS key: cloudflared 2026.9.1, tlsconfig/hello_ca.go.
CLOUDFLARED_SOURCE = (
    "cloudflare/cloudflared f11dea9cb7079e90a982c1a2d5548ab40847fdcf "
    "5802775588be800e2c5e82f2f1bfe33ddee69d898bc50eec08f283d93bd792f5"
)
PUBLIC_KEYS = {
    "production-cloudflared": {
        "usr/local/bin/cloudflared": {
            "17ac4c2ca3deb87202cd2c101d4da9d4f4c0ec3d51a0381729329102b28e61a4"
        }
    }
}
ZAMMAD_PUBLIC_BASE = "ghcr.io/zammad/zammad@sha256:0aa8ea67e553a34187b9c80d5eab201eb9d3774a30c0ad22a83f22f1037ac100"
_zammad_public_contract = None
_tracked_path_cache = None
_tracked_path_cache_root = None
_tree_entry_cache = {}


class HashingReader:
    def __init__(self, stream):
        self.stream = stream
        self.digest = hashlib.sha256()

    def read(self, size=-1):
        raw = self.stream.read(size)
        self.digest.update(raw)
        return raw


def restricted_path(path):
    return any(
        part in {".git", ".ssh", ".aws", ".kube", ".env"}
        or (part.startswith(".env.") and part != ".env.example")
        for part in PurePosixPath(path).parts
    )


def _safe_source_file(path, tracked_paths=None):
    """Accept regular files and in-tree symlinks to regular files only."""
    try:
        resolved = path.resolve(strict=True)
        inside = os.path.commonpath((str(ROOT), str(resolved))) == str(ROOT)
    except (OSError, RuntimeError, ValueError):
        return False
    if not inside or not resolved.is_file():
        return False
    if path.is_symlink() and tracked_paths is not None:
        try:
            target = resolved.relative_to(ROOT).as_posix()
        except ValueError:
            return False
        return target in tracked_paths
    return True


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(*args, cwd=None):
    return subprocess.check_output(args, cwd=cwd, text=True).strip()


def write(path, value):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def sha256(raw):
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def catalog(*, commit=None):
    raw = (
        (ROOT / CATALOG_PATH).read_text()
        if commit is None
        else run("git", "show", f"{commit}:{CATALOG_PATH}", cwd=ROOT)
    )
    rows = json.loads(raw)
    require(
        rows and len({r["image"] for r in rows}) == len(rows), "Invalid image catalog"
    )
    if commit is None:
        require(len(rows) == 21, "Invalid image catalog")
    for row in rows:
        require(re.fullmatch(r"[a-z]+(?:-[a-z]+)*", row["image"]), "Invalid image name")
        require(
            type(row.get("stagesAddon", False)) is bool, "Invalid add-on staging flag"
        )
        if commit is None:
            require(
                row["dockerfile"]
                == (
                    "infra/docker/Dockerfile.zammad"
                    if row["image"] == "zammad"
                    else "Dockerfile." + row["image"]
                ),
                "Invalid Dockerfile",
            )
            require((ROOT / row["dockerfile"]).is_file(), "Missing Dockerfile")
    if commit is None and any(row["image"] == "zammad" for row in rows):
        zammad_pin_contract()
    return rows


def ci_catalog():
    rows = catalog()
    installer = json.loads((ROOT / INSTALLER_CATALOG_PATH).read_text())
    dockerfile = "Dockerfile." + PRODUCTION_SIDECAR
    require(
        installer["productionSecretSidecar"]["dockerfile"] == dockerfile
        and (ROOT / dockerfile).is_file()
        and all(row["image"] != PRODUCTION_SIDECAR for row in rows),
        "Invalid productionSecretSidecar build configuration",
    )
    return [*rows, {"image": PRODUCTION_SIDECAR, "dockerfile": dockerfile}]


def addon_images(rows):
    return {row["image"] for row in rows if row.get("stagesAddon", False)}


def _validate_zammad_pin(pin):
    required = {
        "repository": r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+",
        "commit": r"[0-9a-f]{40}",
        "tarballSha256": r"[0-9a-f]{64}",
        "packageVersion": r"[0-9]+\.[0-9]+\.[0-9]+",
        "packageSha256": r"[0-9a-f]{64}",
    }
    require(isinstance(pin, dict), "Invalid Zammad add-on pin")
    for field, pattern in required.items():
        require(
            isinstance(pin.get(field), str) and re.fullmatch(pattern, pin[field]),
            f"Invalid Zammad add-on pin field: {field}",
        )
    return pin


def zammad_pin_contract():
    """Require every Docker add-on pin to come from zammad-addon.json."""
    pin = _validate_zammad_pin(
        json.loads((ROOT / "zammad-addon.json").read_text(encoding="utf-8"))
    )
    dockerfile = (ROOT / "infra/docker/Dockerfile.zammad").read_text(encoding="utf-8")
    docker_fields = {
        "repository": "WASALX_ADDON_REPOSITORY",
        "commit": "WASALX_ADDON_COMMIT",
        "tarballSha256": "WASALX_ADDON_TARBALL_SHA256",
        "packageVersion": "WASALX_PACKAGE_VERSION",
        "packageSha256": "WASALX_PACKAGE_SHA256",
    }
    for field, argument in docker_fields.items():
        matches = re.findall(rf"^ARG {argument}=([^\s]+)$", dockerfile, re.MULTILINE)
        require(
            len(matches) == 1 and matches[0] == pin[field],
            f"Zammad Docker pin differs from zammad-addon.json: {field}",
        )
    return pin


def zammad_build_contract(dockerfile, pin=None):
    """Validate the build-arg-driven Zammad source and package plan."""
    if pin is None:
        pin = zammad_pin_contract()
    _validate_zammad_pin(pin)
    text = Path(dockerfile).read_text(encoding="utf-8")
    docker_fields = {
        "repository": "WASALX_ADDON_REPOSITORY",
        "commit": "WASALX_ADDON_COMMIT",
        "tarballSha256": "WASALX_ADDON_TARBALL_SHA256",
        "packageVersion": "WASALX_PACKAGE_VERSION",
        "packageSha256": "WASALX_PACKAGE_SHA256",
    }
    for field, argument in docker_fields.items():
        declarations = re.findall(
            rf"^ARG {argument}(?:=([^\s]+))?$", text, re.MULTILINE
        )
        require(
            declarations.count(pin[field]) == 1 and declarations.count("") >= 1,
            f"Zammad Docker build argument differs from source contract: {field}",
        )
    normalized = [" ".join(line.split()) for line in instructions(text)]

    source = (
        "RUN sh /usr/local/bin/fetch-source-archive "
        '"$WASALX_ADDON_REPOSITORY" "$WASALX_ADDON_COMMIT" '
        '"$WASALX_ADDON_TARBALL_SHA256" /src'
    )
    require(
        normalized.count(source) == 1,
        "Zammad source downloader command differs from source contract",
    )

    package_copy = (
        "COPY --chown=1000:1000 --from=node-toolchain /src/build/zammad/ "
        "/tmp/zammad-packages/"
    )
    require(
        normalized.count(package_copy) == 1,
        "Zammad package copy command differs from source contract",
    )
    package_install = (
        'RUN test -f "/tmp/zammad-packages/wasalx-${WASALX_PACKAGE_VERSION}.zpm" '
        '&& install -m 0644 "/tmp/zammad-packages/wasalx-${WASALX_PACKAGE_VERSION}.zpm" '
        "/tmp/wasalx.zpm && rm -rf /tmp/zammad-packages"
    )
    require(
        normalized.count(package_install) == 1,
        "Zammad package install command differs from source contract",
    )
    package_verify = (
        'RUN test -n "${WASALX_PACKAGE_SHA256}" '
        '&& echo "${WASALX_PACKAGE_SHA256} /tmp/wasalx.zpm" '
        "> /tmp/wasalx.sha256 && sha256sum --check --strict /tmp/wasalx.sha256 "
    )
    require(
        sum(line.startswith(package_verify) for line in normalized) == 1,
        "Zammad package checksum command differs from source contract",
    )
    return pin


def public_addon_source(raw=None):
    pin = json.loads((ROOT / "zammad-addon.json").read_text())
    expected = {
        "repository": "https://github.com/" + pin["repository"],
        "commit": pin["commit"],
    }
    raw = os.environ.get("PUBLIC_ADDON_SOURCE", "") if raw is None else raw
    source = json.loads(raw) if raw else expected
    require(
        isinstance(source, dict) and set(source) == {"repository", "commit"},
        "Invalid public add-on source fields",
    )
    require(
        isinstance(source["repository"], str)
        and re.fullmatch(
            r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", source["repository"]
        ),
        "Public add-on source requires a GitHub HTTPS repository URL",
    )
    require(
        isinstance(source["commit"], str) and SHA.fullmatch(source["commit"]),
        "Public add-on source requires a full commit",
    )
    source = {**source, "repository": source["repository"].removesuffix(".git")}
    require(source == expected, "Public add-on source differs from the pin")
    return source


def matrix(changed_paths=None, *, pull_request=False, ci=False):
    rows = ci_catalog() if ci else catalog()
    if changed_paths is not None:
        rows = changed_images(rows, changed_paths, pull_request=pull_request)
    source = public_addon_source() if rows else None
    addons = addon_images(rows)
    return {
        "include": [
            {
                "image": row["image"],
                "dockerfile": row["dockerfile"],
                "pending": row["image"] in addons and source is None,
                "addonSource": source if row["image"] in addons else None,
            }
            for row in rows
        ]
    }


def coordinates():
    commit = run("git", "rev-parse", "HEAD", cwd=ROOT)
    tree = run("git", "rev-parse", "HEAD^{tree}", cwd=ROOT)
    require(SHA.fullmatch(commit) and SHA.fullmatch(tree), "Invalid source identity")
    require(
        run("git", "status", "--porcelain", "--untracked-files=no", cwd=ROOT) == "",
        "Dirty source",
    )
    require(
        os.environ.get("GITHUB_REPOSITORY") == REPOSITORY, "Wrong public repository"
    )
    return commit, tree


def instructions(text):
    return re.sub(r"\\\n", " ", text).splitlines()


def context_sources(text):
    # shortcut: map literal default-context sources, build all for other context syntax.
    if re.search(r"(?im)^\s*#\s*escape\s*=", text):
        return None
    paths = set()
    text = re.sub(r"(?m)^[ \t]*(?:#[^\n]*)?\n", "", text)
    for line in re.sub(r"\\[ \t]*\n", "", text).splitlines():
        fields = line.split(maxsplit=1)
        if len(fields) != 2:
            continue
        instruction, arguments = fields
        instruction = instruction.upper()
        if instruction == "ONBUILD" or (
            instruction == "RUN"
            and re.search(r"(?:^|\s)--mount(?:\s|=)(?!type=cache(?:,|\s|$))", arguments)
        ):
            return None
        if instruction not in {"COPY", "ADD"}:
            continue
        fields = arguments.split()
        options = []
        while fields and fields[0].startswith("--"):
            options.append(fields.pop(0))
        if len(fields) < 2 or any(
            not re.fullmatch(r"--(?:from|chmod|chown|checksum)=[\w:./@+-]+", flag)
            for flag in options
        ):
            return None
        if any(flag.startswith("--from=") for flag in options):
            continue
        for source in fields[:-1]:
            if instruction == "ADD" and source.startswith("https://"):
                continue
            path = PurePosixPath(source).as_posix().lstrip("/")
            if (
                not re.fullmatch(r"[\w./+-]+", source)
                or not path
                or path == "."
                or ".." in path.split("/")
            ):
                return None
            paths.add(path)
    return paths


def _tracked_paths():
    """Return the checked-in source set used for conservative input discovery."""
    global _tracked_path_cache, _tracked_path_cache_root
    if _tracked_path_cache is not None and _tracked_path_cache_root == str(ROOT):
        return _tracked_path_cache
    child = subprocess.Popen(
        ["git", "ls-files", "-z", "--cached"],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    raw, diagnostic = child.communicate()
    require(
        child.returncode == 0,
        "Could not establish the checked-in source inventory"
        + (f": {diagnostic.decode(errors='replace').strip()}" if diagnostic else ""),
    )
    paths = [os.fsdecode(path) for path in raw.split(b"\0") if path]
    tracked_paths = set(paths)
    require(
        all(
            path
            and not restricted_path(path)
            and _safe_source_file(ROOT / path, tracked_paths)
            for path in paths
        ),
        "Unprovable source input inventory",
    )
    _tracked_path_cache = set(paths)
    _tracked_path_cache_root = str(ROOT)
    return _tracked_path_cache


def _git_tree_entries(commit="HEAD"):
    """Return every checked-in blob's mode and content identity for a commit."""
    cache_key = (str(ROOT), commit)
    cached = _tree_entry_cache.get(cache_key)
    if cached is not None:
        return cached
    child = subprocess.Popen(
        ["git", "ls-tree", "-r", "-z", "--full-tree", commit],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        raw, diagnostic = child.communicate(timeout=20)
    except subprocess.TimeoutExpired:
        child.kill()
        child.communicate()
        raise ValueError("Git tree inventory timed out") from None
    require(
        child.returncode == 0,
        "Could not establish the Git tree inventory"
        + (f": {diagnostic.decode(errors='replace').strip()}" if diagnostic else ""),
    )
    raw_entries = []
    for raw_entry in raw.split(b"\0"):
        if not raw_entry:
            continue
        header, separator, encoded_path = raw_entry.partition(b"\t")
        require(separator, "Malformed Git tree entry")
        mode, kind, blob = header.decode("ascii").split(" ")
        path = os.fsdecode(encoded_path)
        raw_entries.append((mode, kind, blob, path))
    tree_paths = {path for _, _, _, path in raw_entries}
    entries = []
    for mode, kind, blob, path in raw_entries:
        require(kind == "blob" and SHA.fullmatch(blob), "Unsupported Git tree entry")
        file_path = ROOT / path
        require(
            _safe_source_file(file_path, tree_paths), "Missing Git tree file"
        )
        entries.append(
            {
                "path": path,
                "mode": mode,
                "blob": blob,
                "bytesSha256": sha256(file_path.read_bytes()),
            }
        )
    require(entries, "Empty Git tree")
    result = tuple(sorted(entries, key=lambda entry: entry["path"]))
    _tree_entry_cache[cache_key] = result
    return result


def source_tree_fingerprint(commit="HEAD"):
    """Hash Git paths, modes, blob IDs, and bytes used by the archive context."""
    return sha256(
        json.dumps(
            _git_tree_entries(commit), sort_keys=True, separators=(",", ":")
        ).encode()
    )


def _docker_base_inputs(text):
    return sorted(
        {
            line.split(None, 2)[1]
            for line in text.splitlines()
            if line.lstrip().startswith("FROM ") and len(line.split(None, 2)) >= 2
        }
    )


def source_input_paths(row, *, addon=False):
    """Resolve the files which can affect one Docker build.

    Dockerfile parsing deliberately falls back to the complete checked-in source
    set when a context expression cannot be proven. This keeps reuse fail closed
    as Docker syntax or a shared helper evolves.
    """
    dockerfile = row["dockerfile"]
    text = (ROOT / dockerfile).read_text(encoding="utf-8")
    sources = context_sources(text)
    tracked = _tracked_paths()
    if sources is None:
        selected = set(tracked)
    else:
        selected = {dockerfile}
        for source in sources:
            matches = {
                path
                for path in tracked
                if path == source or path.startswith(source + "/")
            }
            if addon and (
                source == "zammad-package"
                or source.startswith(
                    ("build/zammad", "build/addon-licenses", "tests/fixtures")
                )
                or (source.startswith("tests/") and source.endswith(".rb"))
            ):
                # fetch-zammad-addon.mjs materializes these paths from the
                # immutable zammad-addon.json pin before Docker sees them.
                continue
            require(matches, f"Unprovable Docker build input: {source}")
            selected.update(matches)

    # These files are interpreted before Docker receives the context or are
    # shared by every publication build. Include them for every image so a
    # helper change forces a complete rebuild instead of risking stale output.
    selected.update(
        {
            CATALOG_PATH,
            "scripts/release/images-by-digest.py",
            "scripts/release/image_registry_retry.py",
            "scripts/release/fetch-verified-asset.sh",
            "scripts/release/prepare-buildx-cache.sh",
            "scripts/release/image-manifest.sh",
            "scripts/fetch-zammad-addon.mjs",
            BUILDKIT_CONFIG,
            ".github/workflows/branch-image.yml",
            ".gitattributes",
            "pnpm-lock.yaml",
            "package.json",
        }
    )
    selected.update(path for path in tracked if path.endswith(".dockerignore"))
    if addon or row.get("stagesAddon"):
        selected.add("zammad-addon.json")
    if row["image"] == "foundation-postgres":
        selected.add("scripts/release/test-foundation-postgres.sh")
    if row["image"] == "foundation-keycloak":
        selected.update(
            {
                "scripts/release/test-foundation-keycloak.sh",
                "compose.full.yaml",
            }
        )
    if row["image"] == "zammad-redis":
        selected.add("compose.full.yaml")
    require(selected <= tracked, "Unprovable shared build input")
    return selected


def source_input_fingerprint(
    row,
    *,
    addon=False,
    contact_email_sha256=None,
    commit=None,
    tree=None,
    source_date_epoch=None,
):
    """Hash the canonical path/digest inventory used by an image build."""
    paths = source_input_paths(row, addon=addon)
    commit = commit or run("git", "rev-parse", "HEAD", cwd=ROOT)
    tree = tree or run("git", "rev-parse", "HEAD^{tree}", cwd=ROOT)
    epoch = source_date_epoch or run(
        "git", "log", "-1", "--format=%ct", commit, cwd=ROOT
    )
    dockerfile_text = (ROOT / row["dockerfile"]).read_text(encoding="utf-8")
    addon_pin = json.loads((ROOT / "zammad-addon.json").read_text(encoding="utf-8"))
    entries = []
    # The publication checkout is required to be at the coordinates above.
    # Reading HEAD keeps test fixtures and local callers deterministic while
    # the commit/tree values remain part of the signed fingerprint payload.
    tree_entries = _git_tree_entries()
    tree_by_path = {entry["path"]: entry for entry in tree_entries}
    for path in sorted(paths):
        entry = tree_by_path.get(path)
        require(entry is not None, f"Missing Git tree input: {path}")
        entries.append(entry)
    if row["image"] == "portal":
        # The contact address is a build input but must never be emitted in a
        # receipt or log. Binding its digest preserves that privacy boundary.
        contact_digest = contact_email_sha256
        if isinstance(contact_digest, str) and contact_digest.startswith("sha256:"):
            contact_digest = contact_digest[7:]
        if contact_digest is None:
            contact_digest = hashlib.sha256(
                os.environ.get(
                    "PUBLIC_CONTACT_EMAIL",
                    os.environ.get("WASALX_PORTAL_CONTACT", ""),
                ).encode()
            ).hexdigest()
        require(
            re.fullmatch(r"[0-9a-f]{64}", contact_digest),
            "Invalid portal contact email digest",
        )
        entries.append(
            {
                "path": "env:PUBLIC_CONTACT_EMAIL",
                "sha256": contact_digest,
            }
        )
    payload = json.dumps(
        {
            "version": 2,
            "image": row["image"],
            "commit": commit,
            "tree": tree,
            "sourceDateEpoch": source_date_epoch or epoch,
            # The build context is a canonical repository archive. Keep the complete
            # tree inventory, including executable modes and blob identities,
            # so no archive-affecting change can reuse a prior receipt.
            "gitTree": tree_entries,
            "gitTreeSha256": source_tree_fingerprint(),
            "files": entries,
            "buildArgs": {
                "WASALX_CANDIDATE_SHA": commit,
                "SOURCE_DATE_EPOCH": epoch,
                "COMMIT_SHA": commit,
                "WASALX_CANDIDATE_TREE": tree,
                "PUBLIC_CONTACT_EMAIL_SHA256": contact_digest
                if row["image"] == "portal"
                else None,
            },
            "baseInputs": _docker_base_inputs(dockerfile_text),
            "addonPin": addon_pin,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode()
    return hashlib.sha256(payload).hexdigest()


def isolated_installer_steps():
    """Check whether the PR changes only steps private to the installer dry run."""
    projection = r"""
def field(mapping, name)
  abort unless mapping.is_a?(Psych::Nodes::Mapping)
  pairs = mapping.children.each_slice(2).select do |key, _|
    key.is_a?(Psych::Nodes::Scalar) && key.value == name
  end
  abort unless pairs.size == 1
  pairs.first.last
end

def image_inputs(source)
  document = Psych.parse_stream(source)
  abort unless document.children.size == 1
  jobs = field(document.children.first.root, "jobs")
  steps = field(field(jobs, "dev-install-dryrun"), "steps")
  abort unless steps.is_a?(Psych::Nodes::Sequence)

  # An anchor or alias can connect a step to another workflow job.
  steps.children.reject! do |step|
    step.none? { |node| node.respond_to?(:anchor) && node.anchor }
  end
  document.to_yaml
end

base, candidate = STDIN.read.split("\0", 2)
exit(image_inputs(base) == image_inputs(candidate))
"""
    try:
        contents = [
            subprocess.check_output(
                ["git", "cat-file", "blob", ref + ":" + CI_WORKFLOW],
                cwd=ROOT,
                stderr=subprocess.DEVNULL,
                timeout=5,
            )
            for ref in (PR_BASE, "HEAD")
        ]
        if contents[0] == contents[1]:
            return False
        return (
            subprocess.run(
                ["ruby", "-rpsych", "-e", projection],
                input=b"\0".join(contents),
                stderr=subprocess.DEVNULL,
                timeout=5,
                check=False,
            ).returncode
            == 0
        )
    except (OSError, subprocess.SubprocessError):
        return False


def changed_images(rows, paths, *, pull_request=False):
    inputs = {}
    for row in rows:
        dockerfile = row["dockerfile"]
        sources = context_sources((ROOT / dockerfile).read_text())
        if sources is None:  # An unsupported Dockerfile context may depend on any path.
            return rows
        if row["image"] == "foundation-postgres":
            sources.add("scripts/release/test-foundation-postgres.sh")
        if row["image"] == "foundation-keycloak":
            sources.update(
                {
                    "scripts/release/test-foundation-keycloak.sh",
                    "compose.full.yaml",
                    "infra/docker/full/keycloak",
                }
            )
        if row["image"] == PRODUCTION_SIDECAR:
            sources.add(INSTALLER_CATALOG_PATH)
        inputs[row["image"]] = sources | {dockerfile}
        if row["image"] == "zammad-redis":
            inputs[row["image"]].add("compose.full.yaml")

    ignored = (
        "docs/*",
        ".github/workflows/release.yml",
        ".github/dependabot.yml",
        "scripts/hosted-ci*.mjs",
        "scripts/hosted-ci*.json",
        "scripts/test-unit.mjs",
        "tests/hosted-ci.test.mjs",
    )
    addons = addon_images(rows)
    selected = set()
    for path in paths:
        name = PurePosixPath(path).name
        if pull_request and (
            (
                path in RERUN_ALL
                and (path != CI_WORKFLOW or not isolated_installer_steps())
            )
            or name == ".gitattributes"
            or name.endswith(".dockerignore")
        ):
            return rows
        matches = {
            image
            for image, sources in inputs.items()
            if any(
                path == source or path.startswith(source + "/") for source in sources
            )
        }
        # The staging helper checks these paths before Docker reads the context.
        if pull_request and (
            path == "scripts/fetch-zammad-addon.mjs"
            or path.startswith(ADDON_STAGED)
            or re.fullmatch(r"tests/[^/]+\.rb", path)
        ):
            matches |= addons
        if (
            not pull_request
            and len(matches) != 1
            and (matches or not any(fnmatchcase(path, pattern) for pattern in ignored))
        ):
            return rows
        selected.update(matches)
    return [row for row in rows if row["image"] in selected]


def changed_paths(base):
    # Compare the checked-out test merge with its base, including both sides of renames.
    try:
        raw = subprocess.check_output(
            [
                "git",
                "diff",
                "--name-only",
                "-z",
                "--no-ext-diff",
                "--no-renames",
                base,
                "HEAD",
                "--",
            ],
            cwd=ROOT,
        )
    except subprocess.CalledProcessError:
        return None
    return [os.fsdecode(path) for path in raw.split(b"\0") if path]


def expand(text, values):
    def replace(match):
        key = match[1] or match[2]
        require(key in values, "Unknown metadata substitution")
        return values[key]

    return re.sub(r"\$\{(\w+)\}|\$(\w+)", replace, text)


def metadata_contract(text, commit, tree):
    """Only literal public Dockerfile metadata and pinned base metadata may ship."""
    values = {
        "WASALX_CANDIDATE_SHA": commit,
        "COMMIT_SHA": commit,
        "WASALX_CANDIDATE_TREE": tree,
    }
    labels, environment, base = {}, {}, None
    lines = instructions(text)
    final_stage = max(
        index for index, line in enumerate(lines) if line.startswith("FROM ")
    )
    for index, line in enumerate(lines):
        if line.startswith("ARG "):
            key, _, value = line[4:].partition("=")
            if key not in values and value:
                values[key] = value
        elif line.startswith("FROM "):
            base = expand(shlex.split(line)[1], values)
            labels, environment = {}, {}
        elif index > final_stage and line.startswith(("LABEL ", "ENV ")):
            target = labels if line.startswith("LABEL ") else environment
            for item in shlex.split(line.split(" ", 1)[1]):
                key, separator, value = item.partition("=")
                require(separator, "Unsupported metadata syntax")
                target[key] = expand(value, {**values, **environment})
    require(
        base == "scratch"
        or re.fullmatch(r"[a-z0-9./:_-]+@sha256:[0-9a-f]{64}", base or ""),
        "Final base must be pinned",
    )
    labels.update(
        {
            "org.opencontainers.image.source": SOURCE,
            "org.opencontainers.image.revision": commit,
            "io.wasalx.source.tree": tree,
        }
    )
    return base, labels, environment


def validate_metadata(config, base, labels, environment):
    require(
        config.get("Labels", {}) == {**(base.get("Labels") or {}), **labels},
        "Unapproved image labels",
    )
    expected_env = dict(item.split("=", 1) for item in base.get("Env") or [])
    expected_env.update(environment)
    require(
        dict(item.split("=", 1) for item in config.get("Env") or []) == expected_env,
        "Unapproved image environment",
    )
    require(not config.get("OnBuild"), "Deferred image instructions are forbidden")


def inspect_content(contents, public_keys=()):
    previous = b""
    while True:
        chunk = contents.read(1024 * 1024)
        data = previous + chunk
        boundary = max(0, len(data) - 65536) if chunk else len(data)
        for match in CREDENTIAL.finditer(data):
            if match.start() >= boundary:
                continue
            pem = PEM.match(data, match.start())
            require(
                pem is not None
                and hashlib.sha256(pem.group()).hexdigest() in public_keys,
                "Credential material in image layer",
            )
        previous = data[boundary:]
        if not chunk:
            return


def zammad_public_contract():
    """Bind copied public key content to verified public OCI bytes, without extracting files."""
    global _zammad_public_contract
    if _zammad_public_contract is not None:
        return _zammad_public_contract
    prefix = "https://ghcr.io/v2/zammad/zammad/"
    with urllib.request.urlopen(
        "https://ghcr.io/token?service=ghcr.io&scope=repository:zammad/zammad:pull",
        timeout=30,
    ) as response:
        token = json.load(response)["token"]
    headers = {
        "Authorization": "Bearer " + token,
        "Accept": ", ".join(
            [
                "application/vnd.oci.image.index.v1+json",
                "application/vnd.docker.distribution.manifest.list.v2+json",
                "application/vnd.oci.image.manifest.v1+json",
                "application/vnd.docker.distribution.manifest.v2+json",
            ]
        ),
    }

    def manifest(digest):
        with urllib.request.urlopen(
            urllib.request.Request(prefix + "manifests/" + digest, headers=headers),
            timeout=30,
        ) as response:
            raw = response.read()
        require(sha256(raw) == digest, "Public base manifest digest mismatch")
        return json.loads(raw)

    data = manifest(ZAMMAD_PUBLIC_BASE.split("@", 1)[1])
    if "manifests" in data:
        platforms = [
            m
            for m in data["manifests"]
            if m.get("platform", {}).get("os") == "linux"
            and m.get("platform", {}).get("architecture") == "amd64"
        ]
        require(len(platforms) == 1, "Unique public base platform required")
        data = manifest(platforms[0]["digest"])
    keys, members = {}, {}
    for layer in data["layers"]:
        require(
            layer["mediaType"]
            in {
                "application/vnd.oci.image.layer.v1.tar+gzip",
                "application/vnd.docker.image.rootfs.diff.tar.gzip",
                "application/vnd.oci.image.layer.v1.tar",
            },
            "Unsupported public base layer",
        )
        with urllib.request.urlopen(
            urllib.request.Request(
                prefix + "blobs/" + layer["digest"], headers=headers
            ),
            timeout=30,
        ) as response:
            reader = HashingReader(response)
            with tarfile.open(fileobj=reader, mode="r|*") as archive:
                for member in archive:
                    path = str(PurePosixPath(member.name)).lstrip("/")
                    if not path.startswith(("usr/local/", "opt/zammad/")):
                        continue
                    if not member.isfile():
                        if restricted_path(path):
                            require(
                                member.isdir() or member.issym() or member.islnk(),
                                "Unsupported public copied member",
                            )
                            members[path] = {
                                "type": "directory"
                                if member.isdir()
                                else "symlink"
                                if member.issym()
                                else "hardlink",
                                "target": member.linkname,
                            }
                        continue
                    previous = b""
                    with archive.extractfile(member) as contents:
                        content = HashingReader(contents)
                        while chunk := content.read(1024 * 1024):
                            value = previous + chunk
                            for match in PEM.finditer(value):
                                keys.setdefault(path, set()).add(
                                    hashlib.sha256(match.group()).hexdigest()
                                )
                            previous = value[-65536:]
                        if restricted_path(path):
                            members[path] = {
                                "type": "file",
                                "sha256": "sha256:" + content.digest.hexdigest(),
                            }
            while reader.read(1024 * 1024):
                pass
            require(
                "sha256:" + reader.digest.hexdigest() == layer["digest"],
                "Public base layer digest mismatch",
            )
    _zammad_public_contract = {"keys": keys, "members": members}
    return _zammad_public_contract


def inspect_layers(
    archive, layers, base_layers, public_keys=None, licenses=None, public_members=None
):
    """Inherited layers are admitted by pinned base; inspect all added layer members/content."""
    count = 0
    seen_licenses = {}
    for index, layer in enumerate(layers):
        if index < base_layers:
            continue
        with (
            archive.extractfile(layer) as raw,
            tarfile.open(fileobj=raw, mode="r|*") as members,
        ):
            for member in members:
                path = PurePosixPath(member.name)
                require(
                    not path.is_absolute() and ".." not in path.parts,
                    "Unsafe image layer path",
                )
                known = (
                    (public_members or {}).get(str(path))
                    if restricted_path(path)
                    else None
                )
                if restricted_path(path):
                    kind = (
                        "file"
                        if member.isfile()
                        else "directory"
                        if member.isdir()
                        else "symlink"
                        if member.issym()
                        else "hardlink"
                        if member.islnk()
                        else "unsupported"
                    )
                    require(
                        known and known["type"] == kind, "Unapproved image layer member"
                    )
                    if not member.isfile():
                        require(
                            known["target"] == member.linkname,
                            "Public copied link mismatch",
                        )
                if member.isfile():
                    with members.extractfile(member) as contents:
                        checked = HashingReader(contents)
                        if str(path) in (licenses or {}):
                            require(
                                member.size <= 1024 * 1024,
                                "Unexpected licence file size",
                            )
                            raw = checked.read()
                            seen_licenses[str(path)] = sha256(raw)
                            inspect_content(io.BytesIO(raw))
                        else:
                            inspect_content(
                                checked, (public_keys or {}).get(str(path), ())
                            )
                        if known:
                            require(
                                "sha256:" + checked.digest.hexdigest()
                                == known["sha256"],
                                "Public copied file mismatch",
                            )
                count += 1
    require(seen_licenses == (licenses or {}), "Add-on licence content mismatch")
    return count


def inspect_base(reference, directory):
    registry = reference.split("/", 1)[0]
    with (ROOT / BUILDKIT_CONFIG).open("rb") as config:
        mirrored_registries = tomllib.load(config)["registry"]
    if mirrored_registries.get(registry, {}).get("mirrors"):
        # Use the same resolver for the inspection baseline as for the build.
        base_tag = "wasalx/inspection-base:" + reference.rsplit("@sha256:", 1)[1]
        with tempfile.TemporaryDirectory(dir=directory) as context:
            (Path(context) / "Dockerfile").write_text(
                f"FROM {reference}\n", encoding="utf-8"
            )
            registry_output(
                "docker",
                "buildx",
                "build",
                "--progress=plain",
                "--platform",
                "linux/amd64",
                "--load",
                "--provenance=false",
                "--sbom=false",
                "--tag",
                base_tag,
                context,
                capture_stdout=False,
                stream_stderr=True,
            )
        reference = base_tag
    else:
        pull(reference)
    return json.loads(run("docker", "image", "inspect", reference))[0]


def inspect_image(reference, row, commit, tree, directory, licenses=None):
    text = (ROOT / row["dockerfile"]).read_text()
    if row["image"] in PUBLIC_KEYS:
        require(
            f"RUN sh /usr/local/bin/fetch-source-archive {CLOUDFLARED_SOURCE} /src"
            in (" ".join(line.split()) for line in instructions(text)),
            "Public key-content allowance requires the reviewed source commit",
        )
    public_keys = PUBLIC_KEYS.get(row["image"], {})
    public_members = {}
    if row["image"] == "zammad":
        require(
            "ARG ZAMMAD_BASE_IMAGE=" + ZAMMAD_PUBLIC_BASE in text,
            "Reviewed Zammad public base required",
        )
        contract = zammad_public_contract()
        public_keys, public_members = contract["keys"], contract["members"]
    base_ref, labels, environment = metadata_contract(text, commit, tree)
    base = {"Config": {}, "RootFS": {"Layers": []}}
    if base_ref != "scratch":
        base = inspect_base(base_ref, directory)
    inspected = json.loads(run("docker", "image", "inspect", reference))[0]
    validate_metadata(inspected["Config"], base["Config"], labels, environment)
    history = run(
        "docker", "history", "--no-trunc", "--format", "{{json .CreatedBy}}", reference
    )
    require(
        not CREDENTIAL.search(history.encode()), "Credential material in image history"
    )
    exported = Path(directory) / "image.tar"
    subprocess.run(["docker", "save", "--output", str(exported), reference], check=True)
    try:
        with tarfile.open(exported) as archive:
            manifests = json.load(archive.extractfile("manifest.json"))
            require(len(manifests) == 1, "Expected one platform image")
            manifest = manifests[0]
            raw_config = archive.extractfile(manifest["Config"]).read()
            config = json.loads(raw_config)
            validate_metadata(config["config"], base["Config"], labels, environment)
            base_diffids = base["RootFS"]["Layers"]
            diffids = config["rootfs"]["diff_ids"]
            require(
                diffids[: len(base_diffids)] == base_diffids,
                "Image base layers changed",
            )
            require(
                len(manifest["Layers"]) == len(diffids),
                "Image layer inventory mismatch",
            )
            for layer, expected in zip(manifest["Layers"], diffids):
                with archive.extractfile(layer) as contents:
                    require(
                        "sha256:" + hashlib.file_digest(contents, "sha256").hexdigest()
                        == expected,
                        "Image layer digest mismatch",
                    )
            members = inspect_layers(
                archive,
                manifest["Layers"],
                len(base_diffids),
                public_keys,
                licenses,
                public_members,
            )
            return {
                "configDigest": sha256(raw_config),
                "layers": diffids,
                "inspectedMembers": members,
                "addonLicenses": licenses or {},
                "publicContentContractSha256": sha256(
                    json.dumps(
                        {
                            "keys": {p: sorted(v) for p, v in public_keys.items()},
                            "members": public_members,
                        },
                        sort_keys=True,
                    ).encode()
                ),
                "historySha256": sha256(history.encode()),
            }
    finally:
        exported.unlink(missing_ok=True)


def pull(reference):
    registry_output(
        "docker", "pull", "--platform", "linux/amd64", reference, delays=(1, 2)
    )


def source_archive_digest(commit):
    """Hash the exact public repository snapshot without extracting it."""
    with tempfile.TemporaryDirectory() as directory:
        archive = Path(directory) / "source.tar"
        subprocess.run(
            [
                "git",
                "-c",
                "core.autocrlf=false",
                "archive",
                "--format=tar",
                "--output=" + str(archive),
                commit,
            ],
            cwd=ROOT,
            check=True,
        )
        return sha256(archive.read_bytes())


def cache_options(image, mode):
    if mode == "off":
        return []
    event = os.environ.get("GITHUB_EVENT_NAME")
    publishing = (
        event == "push"
        and os.environ.get("GITHUB_REF") == "refs/heads/main"
        and os.environ.get("GITHUB_REPOSITORY") == REPOSITORY
    )
    require(
        mode == "read"
        and event in {"pull_request", "merge_group", "schedule", "workflow_dispatch"}
        or mode == "read-write"
        and publishing
        or mode == "write"
        and publishing,
        "Cache imports are checks-only and cache exports are main-publish only",
    )
    if image not in CACHED_IMAGES:
        return []
    cache_ref = "type=registry,ref=ghcr.io/wasalx/buildcache:" + image
    if mode == "read":
        return ["--cache-from", cache_ref]
    if mode == "read-write":
        # Main publication keeps the hermetic image output and verification
        # path, while importing only BuildKit's layer cache to avoid rebuilding
        # identical work. The final image still carries current labels.
        return [
            "--cache-from",
            cache_ref,
            "--cache-to",
            cache_ref + ",mode=max,ignore-error=true",
        ]
    return ["--cache-to", cache_ref + ",mode=max,ignore-error=true"]


def built_image_version(reference, *, entrypoint=None):
    override = ("--entrypoint", entrypoint) if entrypoint else ()
    return run(
        "docker",
        "run",
        "--rm",
        "--network",
        "none",
        "--pull",
        "never",
        *override,
        reference,
        "--version",
    )


def build(image, output, cache="off", *, ci=False):
    rows = ci_catalog() if ci else catalog()
    row = next((r for r in rows if r["image"] == image), None)
    require(row is not None, f"Unknown build image: {image}")
    cache_args = cache_options(image, cache)
    build_args = ["--build-arg", "PUBLIC_CONTACT_EMAIL"] if image == "portal" else []
    commit, tree = coordinates()
    epoch = run("git", "log", "-1", "--format=%ct", commit, cwd=ROOT)
    reference = "ghcr.io/wasalx/" + image + ":" + commit
    stages_addon = row.get("stagesAddon", False)
    addon = public_addon_source() if stages_addon else None
    require(not stages_addon or addon is not None, "pending add-on source")
    input_sha256 = source_input_fingerprint(
        row,
        addon=addon is not None,
        commit=commit,
        tree=tree,
        source_date_epoch=epoch,
    )
    with tempfile.TemporaryDirectory() as directory:
        context = Path(directory) / "source"
        context.mkdir()
        archive_path = Path(directory) / "source.tar"
        print(
            f"[{image}] Prepare the exact source snapshot", file=sys.stderr, flush=True
        )
        subprocess.run(
            [
                "git",
                "-c",
                "core.autocrlf=false",
                "archive",
                "--format=tar",
                "--output=" + str(archive_path),
                commit,
            ],
            cwd=ROOT,
            check=True,
        )
        archive_digest = sha256(archive_path.read_bytes())
        with tarfile.open(archive_path) as archive:
            archive.extractall(context, filter="data")
        if addon:
            subprocess.run(
                ["node", "scripts/fetch-zammad-addon.mjs"], cwd=context, check=True
            )
        if image == "zammad":
            pin = json.loads((context / "zammad-addon.json").read_text())
            build_args.extend(
                [
                    "--build-arg",
                    "WASALX_ADDON_REPOSITORY=" + pin["repository"],
                    "--build-arg",
                    "WASALX_ADDON_COMMIT=" + pin["commit"],
                    "--build-arg",
                    "WASALX_ADDON_TARBALL_SHA256=" + pin["tarballSha256"],
                    "--build-arg",
                    "WASALX_PACKAGE_VERSION=" + pin["packageVersion"],
                    "--build-arg",
                    "WASALX_PACKAGE_SHA256=" + pin["packageSha256"],
                ]
            )
            dockerfile = context / row["dockerfile"]
            zammad_build_contract(dockerfile, pin)
        if addon:
            dockerfile = context / row["dockerfile"]
            dockerfile.write_text(
                dockerfile.read_text()
                + "\nCOPY --chown=0:0 build/addon-licenses/ /usr/share/licenses/wasalx-zammad-addon/\n"
            )
        licenses = (
            {
                "usr/share/licenses/wasalx-zammad-addon/" + name: sha256(
                    (context / "build/addon-licenses" / name).read_bytes()
                )
                for name in ["LICENSE", "COPYING", "THIRD-PARTY-NOTICES"]
            }
            if addon
            else {}
        )
        dockerfile_digest = sha256((context / row["dockerfile"]).read_bytes())
        print(f"[{image}] Build the image", file=sys.stderr, flush=True)
        # Publication builds never import a registry cache. Export it in a separate,
        # bounded solve so a GHCR cache outage cannot strand the image build before
        # its digest can be published and signed.
        build_cache_args = [] if cache == "write" else cache_args
        registry_output(
            "docker",
            "buildx",
            "build",
            "--progress=plain",
            "--platform",
            "linux/amd64",
            "--output",
            "type=docker,rewrite-timestamp=true",
            "--provenance=false",
            "--sbom=false",
            *build_cache_args,
            "--file",
            str(context / row["dockerfile"]),
            "--tag",
            reference,
            "--build-arg",
            "WASALX_CANDIDATE_SHA=" + commit,
            "--build-arg",
            "SOURCE_DATE_EPOCH=" + epoch,
            "--build-arg",
            "COMMIT_SHA=" + commit,
            "--build-arg",
            "WASALX_CANDIDATE_TREE=" + tree,
            *build_args,
            "--label",
            "org.opencontainers.image.source=" + SOURCE,
            "--label",
            "org.opencontainers.image.revision=" + commit,
            "--label",
            "io.wasalx.source.tree=" + tree,
            str(context),
            capture_stdout=False,
            stream_stderr=True,
            budget=420
            if cache == "write" and image == "production-prometheus"
            else None,
            retry_go_proxy=cache == "write",
        )
        if cache == "write" and cache_args:
            try:
                registry_output(
                    "docker",
                    "buildx",
                    "build",
                    "--progress=plain",
                    "--platform",
                    "linux/amd64",
                    "--output",
                    "type=cacheonly",
                    *cache_args,
                    "--file",
                    str(context / row["dockerfile"]),
                    "--build-arg",
                    "WASALX_CANDIDATE_SHA=" + commit,
                    "--build-arg",
                    "SOURCE_DATE_EPOCH=" + epoch,
                    "--build-arg",
                    "COMMIT_SHA=" + commit,
                    "--build-arg",
                    "WASALX_CANDIDATE_TREE=" + tree,
                    *build_args,
                    "--label",
                    "org.opencontainers.image.source=" + SOURCE,
                    "--label",
                    "org.opencontainers.image.revision=" + commit,
                    "--label",
                    "io.wasalx.source.tree=" + tree,
                    str(context),
                    capture_stdout=False,
                    stream_stderr=True,
                    timeout=120,
                    delays=(),
                )
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                diagnostic = last_diagnostic(getattr(error, "stderr", b""))
                print(
                    f"[{image}] cache export failed and was ignored{(': ' + diagnostic) if diagnostic else ''}",
                    file=sys.stderr,
                    flush=True,
                )
        print(f"[{image}] Inspect the image", file=sys.stderr, flush=True)
        inspection = inspect_image(reference, row, commit, tree, directory, licenses)
        if image == "foundation-postgres":
            version = built_image_version(reference)
            require(
                version.startswith("postgres (PostgreSQL) 18."),
                f"foundation-postgres must run PostgreSQL 18, got {version!r}",
            )
            print(version)
        if image == "zammad-redis":
            compose_pin = run(
                "ruby",
                "-ryaml",
                "-e",
                'puts YAML.safe_load_file(ARGV.fetch(0), aliases: true).fetch("services").fetch("zammad-redis").fetch("image")',
                str(context / "compose.full.yaml"),
            )
            expected = re.fullmatch(
                rf"redis:(\d+\.\d+)(?:\.\d+)?(?:-[\w.-]+)?@{DIGEST.pattern}",
                compose_pin,
            )
            require(
                expected,
                f"zammad-redis compose image must pin a Redis major.minor and digest, got {compose_pin!r}",
            )
            version = built_image_version(reference, entrypoint="redis-server")
            actual = re.match(r"Redis server v=(\d+\.\d+)\.\d+(?:\s|$)", version)
            require(
                actual and actual[1] == expected[1],
                f"zammad-redis must match Compose Redis {expected[1]}.x, got {version!r}",
            )
            print(version)
    receipt = {
        "image": image,
        "reference": reference,
        "commit": commit,
        "tree": tree,
        "status": "built",
        "platform": "linux/amd64",
        "sourceArchiveDigest": archive_digest,
        "input_sha256": input_sha256,
        "addonSource": addon,
        "dockerfileDigest": dockerfile_digest,
        "inspection": inspection,
    }
    if image == "portal":
        receipt["contactEmailSha256"] = sha256(
            os.environ.get("PUBLIC_CONTACT_EMAIL", "").encode()
        )
    write(output, receipt)


def pending(image, output):
    require(
        image in addon_images(catalog()) and public_addon_source() is None,
        "Only unset add-on source may be skipped",
    )
    commit, tree = coordinates()
    row = next(r for r in catalog() if r["image"] == image)
    write(
        output,
        {
            "image": image,
            "commit": commit,
            "tree": tree,
            "platform": "linux/amd64",
            "input_sha256": source_input_fingerprint(
                row, addon=True, commit=commit, tree=tree
            ),
            "status": "pending add-on source",
        },
    )
    print(image + ": pending add-on source (skipped)")


def verify_manifest(manifest, config_digest):
    require(
        manifest.get("mediaType")
        in {
            "application/vnd.oci.image.manifest.v1+json",
            "application/vnd.docker.distribution.manifest.v2+json",
        },
        "Expected single-platform manifest, not index",
    )
    require(
        manifest.get("config", {}).get("digest") == config_digest,
        "Published config digest mismatch",
    )


def loaded_config(stream, config_digest):
    require(
        DIGEST.fullmatch(config_digest or ""), "Exact loaded config digest required"
    )
    config_names = {config_digest[7:] + ".json", "blobs/sha256/" + config_digest[7:]}
    manifest, config, config_name = None, None, None
    with tarfile.open(fileobj=stream, mode="r|") as archive:
        for member in archive:
            if member.name != "manifest.json" and member.name not in config_names:
                continue
            require(
                member.isfile() and member.size <= 4 * 1024 * 1024,
                "Invalid loaded config member",
            )
            raw = archive.extractfile(member).read()
            if member.name == "manifest.json":
                require(manifest is None, "Duplicate loaded manifest")
                manifest = json.loads(raw)
            else:
                require(config is None, "Duplicate loaded config")
                require(sha256(raw) == config_digest, "Loaded config bytes mismatch")
                config, config_name = json.loads(raw), member.name
    require(
        isinstance(manifest, list) and len(manifest) == 1 and config is not None,
        "Expected one loaded image and its exact config bytes",
    )
    require(manifest[0].get("Config") == config_name, "Loaded manifest config mismatch")
    return {"configDigest": config_digest, "config": config}


def inspect_loaded_config(reference, config_digest):
    # Stream the actual Engine export; .Id may identify a manifest on containerd stores.
    with subprocess.Popen(
        ["docker", "image", "save", reference],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as child:
        try:
            result = loaded_config(child.stdout, config_digest)
            while child.stdout.read(1024 * 1024):
                pass
            require(child.wait() == 0, "Loaded image export failed")
            return result
        except Exception:
            child.kill()
            raise


def verify_signatures(reference, *, commit=None, retry_missing_bundle=False):
    common = [
        "--certificate-identity",
        MAIN_PUBLISHER,
        "--certificate-oidc-issuer",
        "https://token.actions.githubusercontent.com",
    ]
    if commit is not None:
        common += ["--certificate-github-workflow-sha", commit]
    for action, options in (
        ("verify", ()),
        ("verify-attestation", ("--type", "slsaprovenance")),
    ):
        limits = (
            {"timeout": 20, "budget": 90}
            if retry_missing_bundle and action == "verify-attestation"
            else {}
        )
        try:
            registry_output(
                "cosign",
                action,
                *common,
                *options,
                reference,
                retry_missing_bundle=retry_missing_bundle,
                **limits,
            )
        except subprocess.CalledProcessError as error:
            reason = last_diagnostic(error.stderr) or f"exit status {error.returncode}"
            raise RuntimeError(
                f"Cosign {action} failed for {reference} with expected signer {MAIN_PUBLISHER}: {reason}"
            ) from error
        except subprocess.TimeoutExpired as error:
            raise RuntimeError(
                f"Cosign {action} timed out for {reference} with expected signer {MAIN_PUBLISHER}"
            ) from error


def publication_predicate(receipt, commit, tree):
    contact_input = {}
    if receipt["image"] == "portal":
        contact_input["contactEmailSha256"] = receipt["contactEmailSha256"]
    return {
        "builder": {"id": receipt["workflow"]},
        "buildType": SOURCE + "/image-build/v1",
        "invocation": {
            "configSource": {
                "uri": "git+" + SOURCE,
                "digest": {"sha1": commit},
                "entryPoint": ".github/workflows/branch-image.yml",
            },
            "parameters": {
                "image": receipt["image"],
                "tree": tree,
                "configDigest": receipt["configDigest"],
                "sourceArchiveDigest": receipt["sourceArchiveDigest"],
                "inputSha256": receipt.get("input_sha256"),
                "addonSource": receipt["addonSource"],
                "dockerfileDigest": receipt["dockerfileDigest"],
                "inspectionSha256": sha256(
                    json.dumps(receipt["inspection"], sort_keys=True).encode()
                ),
                "workflowSha": receipt["workflowSha"],
                **contact_input,
            },
        },
        "metadata": {
            "buildInvocationId": SOURCE
            + "/actions/runs/"
            + receipt["runId"]
            + "/attempts/"
            + receipt["runAttempt"]
        },
        "materials": [
            {"uri": "git+" + SOURCE, "digest": {"sha1": commit, "gitTree": tree}}
        ],
    }


def carry_forward(manifest_path, image, output):
    """Carry one previously verified digest to the current commit alias.

    Every registry read and signature check happens before the new tag is
    created. Any failure raises so the workflow can take its hermetic build
    path without ever emitting a partial receipt.
    """
    # DEV admission compares these labels with the manifest's current commit
    # and tree in installer-hosted-images.mjs. A digest built for an older
    # commit cannot satisfy that invariant after retagging. Rebuild with
    # BuildKit cache acceleration instead of risking a rejected candidate.
    raise ValueError(
        "Carry-forward disabled: DEV requires image revision/tree labels to match the manifest"
    )
    require(
        os.environ.get("GITHUB_EVENT_NAME") == "push"
        and os.environ.get("GITHUB_REF") == "refs/heads/main",
        "Carry-forward requires a main push",
    )
    commit, tree = coordinates()
    manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
    prior = manifest.get("images", {}).get(image)
    require(
        isinstance(prior, dict)
        and manifest.get("publicationComplete") is True
        and SHA.fullmatch(manifest.get("commit", ""))
        and manifest.get("commit") != commit,
        "No complete prior publication manifest",
    )
    row = next((r for r in catalog() if r["image"] == image), None)
    require(row is not None, "Image is outside the publication catalog")
    input_sha256 = source_input_fingerprint(
        row,
        addon=isinstance(prior.get("addonSource"), dict),
        contact_email_sha256=(
            prior.get("contactEmailSha256") if image == "portal" else None
        ),
    )
    require(
        re.fullmatch(r"[0-9a-f]{64}", prior.get("input_sha256", ""))
        and prior["input_sha256"] == input_sha256,
        "Image source inputs changed",
    )
    repository = "ghcr.io/wasalx/" + image
    digest = prior.get("digest")
    previous = prior.get("pullReference")
    require(
        DIGEST.fullmatch(digest or "")
        and previous == repository + "@" + digest
        and prior.get("verified") is True,
        "Prior digest receipt is incomplete",
    )
    raw = registry_output(
        "docker",
        "buildx",
        "imagetools",
        "inspect",
        "--raw",
        previous,
        timeout=20,
        retry_missing_manifest=True,
    )
    require(sha256(raw) == digest, "Prior registry digest mismatch")
    verify_manifest(json.loads(raw), prior.get("configDigest"))
    verify_signatures(previous, retry_missing_bundle=True)

    reference = repository + ":" + commit
    registry_output(
        "docker",
        "buildx",
        "imagetools",
        "create",
        "--prefer-index=false",
        "--tag",
        reference,
        previous,
    )
    alias_raw = registry_output(
        "docker",
        "buildx",
        "imagetools",
        "inspect",
        "--raw",
        reference,
        timeout=20,
        retry_missing_manifest=True,
    )
    require(sha256(alias_raw) == digest, "Carry-forward alias digest mismatch")
    receipt = dict(prior)
    receipt.update(
        {
            "reference": reference,
            "commit": commit,
            "tree": tree,
            "input_sha256": input_sha256,
            "pullReference": repository + "@" + digest,
            "reusedFrom": manifest["commit"],
            "sourceArchiveDigest": source_archive_digest(commit),
            "workflow": MAIN_PUBLISHER,
            "workflowSha": os.environ["GITHUB_WORKFLOW_SHA"],
            "runId": os.environ["GITHUB_RUN_ID"],
            "runAttempt": os.environ["GITHUB_RUN_ATTEMPT"],
            "verified": True,
            "status": "published",
        }
    )
    predicate_path = str(output) + ".predicate.json"
    write(predicate_path, publication_predicate(receipt, commit, tree))
    signing_limits = dict(
        timeout=28,
        budget=60,
        delays=(2,),
        retry_actions_oidc=True,
        stack_dump_grace=1,
        report_final_failure=True,
    )
    with tempfile.TemporaryDirectory() as directory:
        for action, options in (
            ("sign", ("--upload=false",)),
            (
                "attest",
                (
                    "--no-upload",
                    "--type",
                    "slsaprovenance",
                    "--predicate",
                    predicate_path,
                ),
            ),
        ):
            registry_output(
                "cosign",
                action,
                "--yes",
                *options,
                previous,
                cosign_bundle=Path(directory) / f"{action}.sigstore.json",
                **signing_limits,
            )
    verify_signatures(previous, retry_missing_bundle=True)
    write(output, receipt)
    print(f"{image}: carried forward {digest}")


def publish(receipt_path, *, report_cosign_failure=False):
    ref = os.environ.get("GITHUB_REF")
    require(
        os.environ.get("GITHUB_EVENT_NAME") == "push" and ref == "refs/heads/main",
        "Publication requires a main push",
    )
    commit, tree = coordinates()
    receipt = json.loads(Path(receipt_path).read_text())
    require(
        (receipt["commit"], receipt["tree"]) == (commit, tree),
        "Stale inspection receipt",
    )
    row = next((r for r in catalog() if r["image"] == receipt["image"]), None)
    require(row is not None, "Image is outside the publication catalog")
    repository = "ghcr.io/wasalx/" + receipt["image"]
    require(
        receipt["reference"] == repository + ":" + commit, "Wrong publication reference"
    )
    if receipt["image"] == "portal":
        contact_digest = receipt.get("contactEmailSha256")
        require(
            isinstance(contact_digest, str) and DIGEST.fullmatch(contact_digest),
            "Invalid portal contact email digest",
        )
    result = registry_output(
        "docker", "push", receipt["reference"], retry_unknown_blob=True
    ).decode("utf-8")
    matches = re.findall(r"digest: (sha256:[0-9a-f]{64})", result)
    require(len(set(matches)) == 1, "Missing unique published digest")
    digest = matches[0]
    reference = repository + "@" + digest
    raw = registry_output(
        "docker",
        "buildx",
        "imagetools",
        "inspect",
        "--raw",
        reference,
        timeout=20,
        retry_missing_manifest=True,
    )
    # The digest is checked over registry bytes by the client; never hash whitespace-normalized JSON.
    verify_manifest(json.loads(raw), receipt["inspection"]["configDigest"])
    receipt.update(
        {
            "digest": digest,
            "configDigest": receipt["inspection"]["configDigest"],
            "pullReference": reference,
            "workflow": MAIN_PUBLISHER,
            "workflowSha": os.environ["GITHUB_WORKFLOW_SHA"],
            "runId": os.environ["GITHUB_RUN_ID"],
            "runAttempt": os.environ["GITHUB_RUN_ATTEMPT"],
        }
    )
    write(receipt_path, receipt)
    predicate = publication_predicate(receipt, commit, tree)
    predicate_path = str(receipt_path) + ".predicate.json"
    write(predicate_path, predicate)
    # Admit a retry only when the budget still covers a full attempt and cleanup.
    signing_limits = dict(
        timeout=28,
        budget=60,
        delays=(2,),
        retry_actions_oidc=True,
        stack_dump_grace=1,
        report_final_failure=report_cosign_failure,
    )
    with tempfile.TemporaryDirectory() as directory:
        for action, options in (
            ("sign", ("--upload=false",)),
            (
                "attest",
                (
                    "--no-upload",
                    "--type",
                    "slsaprovenance",
                    "--predicate",
                    predicate_path,
                ),
            ),
        ):
            registry_output(
                "cosign",
                action,
                "--yes",
                *options,
                reference,
                cosign_bundle=Path(directory) / f"{action}.sigstore.json",
                **signing_limits,
            )
    verify_signatures(reference, retry_missing_bundle=True)
    # Re-run the complete post-push inspection against the registry-selected
    # digest. The local pre-push result cannot establish that the registry
    # returned the same layer inventory or labels after upload.
    pull(reference)
    with tempfile.TemporaryDirectory() as directory:
        final = inspect_image(
            reference,
            row,
            commit,
            tree,
            directory,
            receipt["inspection"]["addonLicenses"],
        )
    require(
        final == receipt["inspection"], "Published image differs from inspected image"
    )
    receipt["verified"] = True
    receipt["status"] = "published"
    write(receipt_path, receipt)


def receipt_api_output(args, *, subject, deadline):
    deadline_error = f"Receipt download deadline exhausted while fetching {subject}"
    for attempt, delay in enumerate((*RECEIPT_RETRY_DELAYS, None), start=1):
        remaining = deadline - monotonic()
        require(remaining > 0, deadline_error)
        try:
            output = subprocess.check_output(
                ["gh", "api", *args],
                stderr=subprocess.PIPE,
                timeout=min(RECEIPT_REQUEST_SECONDS, remaining),
            )
        except subprocess.TimeoutExpired:
            reason, transient = "request timed out", True
        except subprocess.CalledProcessError as error:
            # GitHub CLI diagnostics can contain signed storage URLs. Only report a safe reason.
            diagnostic = (error.stderr or b"").decode("utf-8", errors="replace")
            status_match = GH_HTTP_ERROR.search(diagnostic)
            if status_match:
                status = int(status_match[1])
                reason = f"HTTP {status}"
                transient = status in (408, 429) or status >= 500
            else:
                last_line = last_diagnostic(error.stderr)
                reason = "GitHub CLI request failed"
                transient = bool(TRANSIENT.search(last_line)) or last_line.endswith(
                    (": EOF", "unexpected EOF")
                )
            transient = transient and error.returncode > 0
        except OSError:
            raise ValueError(
                f"Download failed for {subject}: could not start GitHub CLI"
            ) from None
        else:
            require(monotonic() < deadline, deadline_error)
            return output

        require(monotonic() < deadline, deadline_error)
        if not transient or delay is None:
            raise ValueError(
                f"Download failed for {subject} after {attempt} attempt(s): {reason}"
            )
        require(monotonic() + delay < deadline, deadline_error)
        print(
            f"Download attempt {attempt} for {subject} failed ({reason}). Retrying in {delay}s.",
            file=sys.stderr,
        )
        sleep(delay)


def download_published_receipts(records, run_id):
    require(re.fullmatch(r"[1-9][0-9]*", run_id), "Invalid GitHub workflow run ID")
    deadline = monotonic() + RECEIPT_DOWNLOAD_SECONDS
    prefix = "image-published-"
    expected = {prefix + row["image"]: row["image"] + ".json" for row in catalog()}
    api = f"repos/{REPOSITORY}/actions"
    pages = json.loads(
        receipt_api_output(
            ["--paginate", "--slurp", f"{api}/runs/{run_id}/artifacts?per_page=100"],
            subject=f"artifact list for workflow run {run_id}",
            deadline=deadline,
        )
    )
    artifacts = [
        artifact
        for page in pages
        for artifact in page["artifacts"]
        if artifact["name"].startswith(prefix)
    ]
    require(
        len(artifacts) == len(expected)
        and {artifact["name"] for artifact in artifacts} == expected.keys(),
        f"Expected exactly one receipt per catalog image in workflow run {run_id}",
    )

    destination = Path(records)
    require(
        not destination.exists() and not destination.is_symlink(),
        f"Receipt directory already exists: {destination}",
    )
    with tempfile.TemporaryDirectory(dir=destination.parent) as directory:
        staged = Path(directory) / "records"
        staged.mkdir()
        for artifact in artifacts:
            name, artifact_id = artifact["name"], artifact["id"]
            digest = artifact.get("digest")
            require(
                artifact.get("expired") is False
                and type(artifact_id) is int
                and artifact_id > 0
                and isinstance(digest, str)
                and DIGEST.fullmatch(digest),
                f"Unavailable or invalid metadata for receipt {name}",
            )
            size = artifact.get("size_in_bytes")
            require(
                type(size) is int and 0 < size <= RECEIPT_MAX_BYTES,
                f"Invalid archive size metadata for receipt {name}",
            )
            archive = receipt_api_output(
                [f"{api}/artifacts/{artifact_id}/zip"],
                subject=f"receipt {name} (artifact {artifact_id})",
                deadline=deadline,
            )
            require(
                len(archive) <= RECEIPT_MAX_BYTES,
                f"Archive too large for receipt {name}",
            )
            require(
                sha256(archive) == digest, f"Archive digest mismatch for receipt {name}"
            )
            member = expected[name]
            with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
                require(
                    bundle.namelist() == [member],
                    f"Unexpected archive members for receipt {name}",
                )
                info = bundle.getinfo(member)
                require(
                    stat.S_IFMT(info.external_attr >> 16) in (0, stat.S_IFREG)
                    and not (info.external_attr & 0x10),  # DOS directory flag
                    f"Non-regular archive member for receipt {name}",
                )
                # The artifact uploader uses deflate or stored entries. Other codecs
                # can inflate beyond the requested read size inside ZipExtFile.
                require(
                    info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED),
                    f"Unsupported archive compression for receipt {name}",
                )
                size_error = f"Decompressed member too large for receipt {name}"
                require(info.file_size <= RECEIPT_MAX_BYTES, size_error)
                with bundle.open(info) as stream:
                    contents = stream.read(RECEIPT_MAX_BYTES + 1)
                require(len(contents) <= RECEIPT_MAX_BYTES, size_error)
                (staged / member).write_bytes(contents)
        require(
            monotonic() < deadline,
            f"Receipt download deadline exhausted in workflow run {run_id}",
        )
        staged.rename(destination)
    print(
        f"Downloaded and verified {len(artifacts)} image receipts from workflow run {run_id}"
    )


def assemble(records, *, rows=None):
    rows = catalog() if rows is None else rows
    expected = {row["image"] for row in rows}
    addons = addon_images(rows)
    require(
        expected
        and len(records) == len(rows) == len(expected)
        and {r["image"] for r in records} == expected,
        "Complete unique image receipts required",
    )
    require(
        len({(r["commit"], r["tree"]) for r in records}) == 1, "Mixed source identities"
    )
    published, pending_images = {}, {}
    for row in records:
        require(
            SHA.fullmatch(row["commit"]) and SHA.fullmatch(row["tree"]),
            "Invalid receipt source identity",
        )
        if row.get("status") == "pending add-on source":
            require(
                row["image"] in addons
                and not any(
                    key in row for key in ["digest", "configDigest", "verified"]
                ),
                "Only add-on-dependent images may be pending without digest claims",
            )
            pending_images[row["image"]] = row
            continue
        require(
            row.get("verified") is True
            and DIGEST.fullmatch(row.get("digest", ""))
            and DIGEST.fullmatch(row.get("configDigest", "")),
            "Verified digest pair required",
        )
        require(
            row["pullReference"]
            == "ghcr.io/wasalx/" + row["image"] + "@" + row["digest"],
            "Wrong digest reference",
        )
        published[row["image"]] = row
    return {
        "schemaVersion": 1,
        "repository": REPOSITORY,
        "platform": "linux/amd64",
        "commit": records[0]["commit"],
        "tree": records[0]["tree"],
        "publicationComplete": not pending_images,
        "images": dict(sorted(published.items())),
        "pending": dict(sorted(pending_images.items())),
    }


def require_main_published_rows(rows):
    require(
        all(
            row.get("status") == "published" and row.get("workflow") == MAIN_PUBLISHER
            for row in rows
        ),
        "Main workflow publication required for every image",
    )


def verify_publication(manifest_path):
    commit, tree = coordinates()
    raw = Path(manifest_path).read_bytes()
    manifest = json.loads(raw)
    rows = list(manifest["images"].values())
    assembled = assemble(rows)
    require(
        assembled["publicationComplete"]
        and raw == (json.dumps(assembled, indent=2) + "\n").encode(),
        "Complete, unmodified publication manifest required",
    )
    require(
        (manifest["commit"], manifest["tree"]) == (commit, tree),
        "Publication source differs from tagged source",
    )
    require_main_published_rows(rows)
    for row in rows:
        reference = row["pullReference"]
        registry_manifest = subprocess.check_output(
            ["docker", "buildx", "imagetools", "inspect", "--raw", reference]
        )
        require(
            sha256(registry_manifest) == row["digest"],
            "Published manifest digest mismatch",
        )
        verify_manifest(json.loads(registry_manifest), row["configDigest"])
        verify_signatures(reference, commit=commit)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command",
        choices=[
            "matrix",
            "input-fingerprint",
            "build",
            "pending",
            "publish",
            "carry-forward",
            "download-receipts",
            "assemble",
            "verify-publication",
            "loaded-config",
        ],
    )
    parser.add_argument("--image")
    parser.add_argument(
        "--ci", action="store_true", help="Include CI-only image builds"
    )
    diff = parser.add_mutually_exclusive_group()
    diff.add_argument("--pull-request", action="store_true")
    diff.add_argument("--base-sha")
    parser.add_argument(
        "--cache", choices=["off", "read", "read-write", "write"], default="off"
    )
    parser.add_argument("--config-digest")
    parser.add_argument("--output", default="images-manifest.json")
    parser.add_argument("--records", default="records")
    parser.add_argument("--manifest", default="images-manifest.json")
    parser.add_argument("--prior-manifest")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    if args.command == "loaded-config":
        try:
            print(json.dumps(inspect_loaded_config(args.image, args.config_digest)))
        except Exception:
            sys.exit("Loaded image config verification failed")
    elif args.command == "input-fingerprint":
        row = next((r for r in catalog() if r["image"] == args.image), None)
        require(row is not None, "Image is outside the publication catalog")
        print(source_input_fingerprint(row, addon=row.get("stagesAddon", False)))
    elif args.command == "matrix":
        base = PR_BASE if args.pull_request else args.base_sha
        paths = changed_paths(base) if base is not None else None
        print(
            json.dumps(
                matrix(paths, pull_request=args.pull_request, ci=args.ci),
                separators=(",", ":"),
            )
        )
    elif args.command == "build":
        build(args.image, args.output, args.cache, ci=args.ci)
    elif args.command == "publish":
        try:
            publish(args.output, report_cosign_failure=True)
        except CosignPublicationFailure:
            # Tracebacks and interpreter shutdown can block on the same stderr sink.
            os._exit(1)
    elif args.command == "carry-forward":
        try:
            require(args.prior_manifest, "Prior manifest is required")
            carry_forward(args.prior_manifest, args.image, args.output)
        except (
            CosignPublicationFailure,
            subprocess.SubprocessError,
            OSError,
            ValueError,
        ) as error:
            print(f"Carry-forward unavailable: {error}", file=sys.stderr)
            sys.exit(1)
    elif args.command == "verify-publication":
        verify_publication(args.manifest)
    elif args.command == "pending":
        pending(args.image, args.output)
    elif args.command == "download-receipts":
        try:
            download_published_receipts(
                args.records, os.environ.get("GITHUB_RUN_ID", "")
            )
        except (ValueError, zipfile.BadZipFile, subprocess.SubprocessError) as error:
            sys.exit(str(error))
    else:
        write(
            args.output,
            assemble(
                [json.loads(p.read_text()) for p in Path(args.records).glob("*.json")]
            ),
        )


if __name__ == "__main__":
    main()
