"""Publish and verify pinned image mirrors from the Compose inventory."""

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from email.utils import parsedate_to_datetime
from http.client import HTTPException
from pathlib import Path

from image_registry_retry import registry_output

COMPOSE = Path("compose.full.yaml")
BASE_COMPOSE = Path("compose.yaml")
INVENTORY = "x-object-storage-mirrors"
FIXTURES = "x-ci-fixture-mirrors"
REPOSITORY = r"[a-z0-9.-]+(?:/[a-z0-9._-]+)+"
DIGEST = r"sha256:[0-9a-f]{64}"
IMAGE = re.compile(rf"({REPOSITORY})(?::[\w.-]+)?@({DIGEST})")
MIRROR = re.compile(r"ghcr\.io/wasalx/[a-z0-9._-]+")
IMAGE_TYPES = (
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
)
INDEX_TYPES = (
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
)
MANIFEST_TYPES = IMAGE_TYPES + INDEX_TYPES
REGISTRY_BACKOFF = (1, 2, 4)
VISIBILITY_BACKOFF = (10, 20)
MAX_RETRY_AFTER = 60


class RegistryError(ValueError):
    def __init__(self, repository, action, result):
        self.repository = repository
        super().__init__(f"{repository}: {action} failed ({result})")


def https_url(url):
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    return parts.scheme == "https" and parts.hostname and parts.username is None


class RegistryRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if req.get_method() not in {"GET", "HEAD"} or not https_url(newurl):
            return None
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        redirected.remove_header("Authorization")
        redirected.method = req.get_method()
        return redirected


REGISTRY_OPENER = urllib.request.build_opener(RegistryRedirect())


def retry_after(headers):
    value = (headers.get("Retry-After") or "").strip()
    try:
        if value.isascii() and value.isdecimal():
            return int(value)
        retry_at = parsedate_to_datetime(value)
        return max(0, retry_at.timestamp() - time.time()) if retry_at.tzinfo else 0
    except (ValueError, OverflowError, OSError):
        return 0


def registry_request(
    request,
    repository,
    action,
    *,
    expected=(200,),
    download=None,
    published=False,
    timeout=30,
):
    if not https_url(request.full_url):
        raise RegistryError(repository, action, "invalid HTTPS endpoint")
    delays = VISIBILITY_BACKOFF if published else REGISTRY_BACKOFF
    for attempt in range(len(delays) + 1):
        if hasattr(request.data, "seek"):
            request.data.seek(0)
        if download is not None:
            download.seek(0)
            download.truncate()
        status, headers = None, {}
        invalid_exchange = False
        try:
            with REGISTRY_OPENER.open(request, timeout=timeout) as response:
                status, headers = response.status, response.headers
                if status in expected:
                    if download is not None:
                        shutil.copyfileobj(response, download)
                        return status, headers, None
                    return status, headers, response.read()
        except urllib.error.HTTPError as error:
            status, headers = error.code, error.headers or {}
            error.close()
            if status in expected:
                return status, headers, b""
        except (OSError, HTTPException):
            status = None
        except ValueError:
            invalid_exchange = True
        # URLs, response bodies, and the underlying errors can contain credentials.
        if invalid_exchange:
            raise RegistryError(repository, action, "invalid request or response")
        result = f"HTTP {status}" if status is not None else "transport error"
        transient = status in (None, 408, 429) or 500 <= status < 600
        if attempt == len(delays) or not (transient or (published and status == 404)):
            raise RegistryError(
                repository, action, f"{result}, attempt {attempt + 1}/{len(delays) + 1}"
            )
        wait = max(delays[attempt], retry_after(headers))
        if wait > MAX_RETRY_AFTER:
            raise RegistryError(
                repository, action, f"{result}, Retry-After exceeds retry budget"
            )
        print(
            f"{repository}: {action} returned {result}. Retrying in {wait:g} seconds.",
            file=sys.stderr,
        )
        time.sleep(wait)


def query_url(url, **parameters):
    parts = urllib.parse.urlsplit(url)
    query = "&".join(filter(None, (parts.query, urllib.parse.urlencode(parameters))))
    return parts._replace(query=query).geturl()


def response_record(raw, reference, action):
    try:
        record = json.loads(raw)
    except (ValueError, RecursionError):
        record = None
    if not isinstance(record, dict):
        raise ValueError(f"{reference}: invalid {action} response")
    return record


class Registry:
    def __init__(self, repository, *, authenticated=False, push=False):
        self.repository = repository
        host, self.name = repository.split("/", 1)
        # Docker Hub uses a distinct host for the Distribution API.
        self.host = "registry-1.docker.io" if host == "docker.io" else host
        self.api = f"https://{self.host}/v2/{self.name}"
        self.authenticated = authenticated
        self.scope = f"repository:{self.name}:" + ("pull,push" if push else "pull")
        self.token = None

    def authenticate(self, challenge):
        scheme, _, parameters = challenge.partition(" ")
        fields = dict(re.findall(r'(\w+)="([^"]*)"', parameters))
        realm = fields.get("realm", "")
        if scheme.lower() != "bearer" or not https_url(realm):
            raise RegistryError(
                self.repository, "registry authentication", "invalid challenge"
            )
        if self.authenticated and urllib.parse.urlsplit(realm).netloc != self.host:
            raise RegistryError(
                self.repository, "registry authentication", "unexpected credential host"
            )
        request = urllib.request.Request(
            query_url(realm, service=fields.get("service", ""), scope=self.scope)
        )
        if self.authenticated:
            login = f"{os.environ['GITHUB_ACTOR']}:{os.environ['GH_TOKEN']}"
            request.add_unredirected_header(
                "Authorization", "Basic " + base64.b64encode(login.encode()).decode()
            )
        _, _, raw = registry_request(
            request, self.repository, "registry authentication"
        )
        record = response_record(raw, self.repository, "registry authentication")
        token = record.get("token") or record.get("access_token")
        if not isinstance(token, str) or not re.fullmatch(
            r"[A-Za-z0-9._~+/=-]+", token
        ):
            raise RegistryError(
                self.repository, "registry authentication", "invalid token"
            )
        self.token = token

    def request(
        self,
        method,
        url,
        action,
        *,
        data=None,
        headers=None,
        expected=(200,),
        download=None,
        published=False,
    ):
        request = urllib.request.Request(
            url, data=data, headers=headers or {}, method=method
        )
        if self.token:
            request.add_unredirected_header("Authorization", f"Bearer {self.token}")
        kwargs = {"download": download, "published": published}
        response = registry_request(
            request, self.repository, action, expected=(*expected, 401), **kwargs
        )
        if response[0] == 401:
            self.authenticate(response[1].get("WWW-Authenticate", ""))
            request.add_unredirected_header("Authorization", f"Bearer {self.token}")
            return registry_request(
                request, self.repository, action, expected=expected, **kwargs
            )
        return response

    def manifest(self, digest, *, published=False):
        _, headers, raw = self.request(
            "GET",
            f"{self.api}/manifests/{digest}",
            f"read manifest {digest}",
            headers={"Accept": ", ".join(MANIFEST_TYPES)},
            published=published,
        )
        verify_digest(f"{self.repository}@{digest}", raw)
        media_type = headers.get("Content-Type", "").split(";", 1)[0].strip()
        if media_type not in MANIFEST_TYPES:
            raise ValueError(
                f"{self.repository}@{digest}: unsupported manifest media type"
            )
        return raw, media_type

    def copy_blob(self, source, digest):
        if self.has_blob(digest):
            return
        # Buffer one blob on disk so a retried upload sends the same complete body.
        with tempfile.TemporaryFile() as blob:
            source.request(
                "GET",
                f"{source.api}/blobs/{digest}",
                f"read blob {digest}",
                download=blob,
            )
            size = blob.tell()
            blob.seek(0)
            if f"sha256:{hashlib.file_digest(blob, 'sha256').hexdigest()}" != digest:
                raise ValueError(
                    f"{source.repository}: digest mismatch for blob {digest}"
                )
            uploads = f"{self.api}/blobs/uploads/"
            _, headers, _ = self.request(
                "POST",
                uploads,
                f"start blob upload {digest}",
                data=b"",
                expected=(202,),
            )
            # The registry owns the session URL and may encode its state in the query.
            # Only send the blob and bearer token to the original HTTPS origin.
            try:
                location = urllib.parse.urljoin(uploads, headers.get("Location") or "")
                endpoint = urllib.parse.urlsplit(location)
                valid_location = (
                    location != uploads
                    and https_url(location)
                    and endpoint.hostname == self.host
                    and endpoint.port in (None, 443)
                    and not endpoint.fragment
                )
            except ValueError:
                valid_location = False
            if not valid_location:
                raise RegistryError(
                    self.repository, f"upload blob {digest}", "invalid upload location"
                )
            status, _, _ = self.request(
                "PUT",
                query_url(location, digest=digest),
                f"upload blob {digest}",
                data=blob,
                headers={
                    "Content-Type": "application/octet-stream",
                    "Content-Length": str(size),
                },
                expected=(201, 404),
            )
            # A lost final response can leave a committed blob and a closed session.
            if status == 404 and not self.has_blob(digest):
                raise RegistryError(
                    self.repository, f"upload blob {digest}", "upload session missing"
                )

    def has_blob(self, digest):
        status, _, _ = self.request(
            "HEAD",
            f"{self.api}/blobs/{digest}",
            f"check blob {digest}",
            expected=(200, 404),
        )
        return status == 200

    def copy_manifest(self, source, digest, reference, raw, media_type, copied):
        manifest = response_record(raw, f"{source.repository}@{digest}", "manifest")
        if (
            manifest.get("schemaVersion") != 2
            or manifest.get("mediaType", media_type) != media_type
        ):
            raise ValueError(f"{source.repository}@{digest}: invalid manifest metadata")
        if media_type in INDEX_TYPES:
            for child in manifest["manifests"]:
                child_digest = descriptor_digest(child)
                if ("manifest", child_digest) not in copied:
                    self.copy_manifest(
                        source,
                        child_digest,
                        child_digest,
                        *source.manifest(child_digest),
                        copied,
                    )
        else:
            for descriptor in (manifest["config"], *manifest["layers"]):
                blob = descriptor_digest(descriptor)
                if ("blob", blob) not in copied:
                    self.copy_blob(source, blob)
                    copied.add(("blob", blob))
        self.request(
            "PUT",
            f"{self.api}/manifests/{reference}",
            f"publish manifest {digest}",
            data=raw,
            headers={"Content-Type": media_type},
            expected=(201,),
        )
        copied.add(("manifest", digest))


def descriptor_digest(descriptor):
    digest = descriptor.get("digest") if isinstance(descriptor, dict) else None
    if not isinstance(digest, str) or not re.fullmatch(DIGEST, digest):
        raise ValueError("Invalid OCI descriptor digest")
    return digest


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
        repository, digest = parse_reference(
            compose["services"][service]["image"], service
        )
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


def verify_digest(reference, raw):
    actual = "sha256:" + hashlib.sha256(raw).hexdigest()
    if actual != reference.rsplit("@", 1)[1]:
        raise ValueError(f"Digest mismatch for {reference}: got {actual}")


def verify_manifest(reference, *, timeout=10, delays=()):
    raw = registry_output(
        "docker",
        "buildx",
        "imagetools",
        "inspect",
        "--raw",
        reference,
        timeout=timeout,
        delays=delays,
    )
    verify_digest(reference, raw)


def package_repository(mirror):
    _, owner, package = mirror.split("/")
    api = os.environ["GITHUB_API_URL"]
    request = urllib.request.Request(
        f"{api}/orgs/{owner}/packages/container/{package}",
        headers={"Accept": "application/vnd.github+json"},
    )
    request.add_unredirected_header("Authorization", f"Bearer {os.environ['GH_TOKEN']}")
    status, _, raw = registry_request(
        request, mirror, "package lookup", expected=(200, 404), timeout=5
    )
    if status == 404:
        return None
    repository = response_record(raw, mirror, "package lookup").get("repository")
    if repository is None:
        return ""
    if isinstance(repository, dict) and isinstance(repository.get("full_name"), str):
        return repository["full_name"]
    raise ValueError(f"{mirror}: invalid package lookup response")


def ensure_package_link(mirror):
    repository = os.environ["GITHUB_REPOSITORY"]
    linked = package_repository(mirror)
    if linked is None:
        source = f"{os.environ['GITHUB_SERVER_URL']}/{repository}"
        # Upload one config blob and its manifest before copying any image layers.
        dockerfile = f'FROM scratch\nLABEL org.opencontainers.image.source="{source}"\n'
        try:
            subprocess.run(
                [
                    "docker",
                    "buildx",
                    "build",
                    "--platform=linux/amd64",
                    "--provenance=false",
                    "--sbom=false",
                    "--push",
                    "--tag",
                    f"{mirror}:mirror-bootstrap",
                    "-",
                ],
                input=dockerfile.encode(),
                check=True,
                capture_output=True,
                timeout=60,
            )
        except (OSError, subprocess.SubprocessError) as error:
            result = (
                f"exit {error.returncode}"
                if isinstance(error, subprocess.CalledProcessError)
                else type(error).__name__
            )
            raise ValueError(
                f"{mirror}: initial package push failed ({result})"
            ) from None
        linked = package_repository(mirror)

    for delay in (1, 2, 4, 8):
        if linked:
            break
        time.sleep(delay)
        linked = package_repository(mirror)
    if not linked or linked.casefold() != repository.casefold():
        raise ValueError(
            f"{mirror}: package link to {repository} could not be confirmed"
        )


def publish(source, mirrored, fallback=None):
    mirror, digest = mirrored.split("@", 1)
    tag = digest.replace(":", "-")
    references = (source, f"{fallback}@{digest}") if fallback else (source,)
    target = Registry(mirror, authenticated=True)
    for reference in references:
        repository, source_digest = parse_reference(reference, mirror)
        if source_digest != digest:
            raise ValueError(f"{reference}: source and mirror pins differ")
        upstream = (
            target
            if repository == mirror
            else Registry(
                repository,
                authenticated=repository.startswith(mirror.split("/", 1)[0] + "/"),
            )
        )
        try:
            raw, media_type = upstream.manifest(digest)
            if upstream is not target:
                ensure_package_link(mirror)
                Registry(mirror, authenticated=True, push=True).copy_manifest(
                    upstream, digest, tag, raw, media_type, set()
                )
        except RegistryError as error:
            if reference == references[-1] or error.repository != upstream.repository:
                raise
            print(
                f"Could not use {source}. Trying the same digest from {fallback}.",
                file=sys.stderr,
            )
        else:
            break
    target.manifest(digest, published=True)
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
        staged_digest = (
            parse_reference(staged, service)[1] if staged is not None else None
        )
        if previous.get("mirror") != mirror or digest not in (
            base_digest,
            staged_digest,
        ):
            raise ValueError(
                f"{service}: stage this exact digest on main before activation"
            )
    for _, active, _, _ in rows:
        verify_manifest(active, timeout=4, delays=(1, 2))
        print(f"Verified {active}")


def verify_fixture(name, candidate, base):
    fixtures = {row[0]: row[1:] for row in candidate}
    previous = {row[0]: row[1:] for row in base}
    if name not in fixtures:
        raise ValueError(f"{name}: active fixture is missing from the inventory")
    upstream, active, _ = fixtures[name]
    mirror, digest = parse_reference(active, name)
    if name not in previous:
        raise ValueError(f"{name}: stage this fixture on main before activation")
    old_upstream, old_active, old_staged = previous[name]
    old_mirror, old_digest = parse_reference(old_active, name)
    staged_digest = parse_reference(old_staged, name)[1] if old_staged else None
    if (upstream, mirror) != (old_upstream, old_mirror) or digest not in (
        old_digest,
        staged_digest,
    ):
        raise ValueError(f"{name}: stage this exact digest on main before activation")
    verify_manifest(active, timeout=8)
    print(f"Verified {active}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command", choices=["publish", "verify", "references", "fixture", "verify-fixture"]
    )
    parser.add_argument("fixture", nargs="?")
    parser.add_argument("--pull", action="store_true")
    parser.add_argument("--base")
    args = parser.parse_args()
    if args.command in {"verify", "verify-fixture"} and not re.fullmatch(
        "[0-9a-f]{40}", args.base or ""
    ):
        parser.error(f"{args.command} requires the exact protected base SHA")
    if (args.command in {"fixture", "verify-fixture"}) != bool(args.fixture):
        parser.error("an inventory name is required only for fixture and verify-fixture")
    if args.pull and args.command != "fixture":
        parser.error("only fixture accepts --pull")

    compose = load_compose(COMPOSE.read_bytes())
    if args.command == "verify-fixture":
        base = [
            load_compose(subprocess.check_output(["git", "show", f"{args.base}:{path}"], timeout=5))
            for path in (COMPOSE, BASE_COMPOSE)
        ]
        verify_fixture(
            args.fixture,
            fixture_inventory(compose, load_compose(BASE_COMPOSE.read_bytes())),
            fixture_inventory(*base),
        )
        return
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
        references = [{"source": active, "mirror": active} for _, active, _, _ in rows]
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
