#!/usr/bin/python3 -IB
"""Prepare, install and recover the dev agent's exact candidate."""

from base64 import b64encode
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
from runpy import run_path
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile


INSTALL_ROOT = Path("/opt/wasalx-dev-deploy")
TOOLS = INSTALL_ROOT / "platform/scripts/dev-install"
FULL_ENV = Path("scripts/release/preflight-full-env.mjs")
ENV_SNAPSHOTS = Path("/var/lib/wasalx-dev-environments")
CONFIG = Path("/etc/wasalx-dev-deploy")
STATE = Path("/var/lib/wasalx-dev-deploy")
HEX = r"[0-9a-f]{40}"
DIGEST = r"sha256:[0-9a-f]{64}"
MAX_LEASE = 16 * 3600
PULL_SECONDS = 600
LEASE_RECEIPTS = {
    ("install", 0): "DEV_DEPLOY_HEALTHY",
    ("recover", 0): "DEV_DEPLOY_HEALTHY",
    ("recover", 20): "DEV_DEPLOY_RESTORED",
    ("recover", 21): "DEV_DEPLOY_UNCHANGED",
}


class Hold(ValueError):
    pass


class EnvironmentRefused(Hold):
    def __init__(self):
        super().__init__("HOLD_DEV_DRIVER_GUEST_ENV")


def require(condition, token):
    if not condition:
        raise Hold(token)


def custody(path, kind):
    for member in (path, *path.parents):
        info = member.lstat()
        require(
            info.st_uid == 0
            and not info.st_mode & 0o022
            and (kind if member == path else stat.S_ISDIR)(info.st_mode),
            "HOLD_DEV_DRIVER_CUSTODY",
        )
    if kind is stat.S_ISDIR:
        require(stat.S_IMODE(path.lstat().st_mode) == 0o700, "HOLD_DEV_DRIVER_CUSTODY")
    else:
        require(path.lstat().st_nlink == 1, "HOLD_DEV_DRIVER_CUSTODY")


def private(path):
    custody(path, stat.S_ISREG)
    require(stat.S_IMODE(path.lstat().st_mode) == 0o600, "HOLD_DEV_DRIVER_CUSTODY")
    return path


def command(args, seconds, **options):
    return subprocess.run(args, stdin=subprocess.DEVNULL, timeout=seconds, **options)


def candidate(work):
    require(
        work.parent == STATE
        and re.fullmatch(rf"{HEX}-[1-9][0-9]*-[1-9][0-9]*", work.name),
        "HOLD_DEV_DRIVER_WORK",
    )
    custody(work, stat.S_ISDIR)
    raw = private(work / "candidate.json").read_bytes()
    offer = json.loads(raw)
    coordinates = f"{offer['commit']}-{offer['run']}-{offer['attempt']}"
    require(offer["id"] == work.name == coordinates, "HOLD_DEV_DRIVER_CANDIDATE")
    for key in ("commit", "tree", "previousCommit"):
        require(re.fullmatch(HEX, offer[key]), "HOLD_DEV_DRIVER_CANDIDATE")
    require(
        all(type(offer[key]) is int and offer[key] > 0 for key in ("run", "attempt"))
        and type(offer["version"]) is int
        and offer["version"] == 1,
        "HOLD_DEV_DRIVER_CANDIDATE",
    )
    manifest = private(work / "images-manifest.json").read_bytes()
    require(
        offer["manifestDigest"] == "sha256:" + hashlib.sha256(manifest).hexdigest(),
        "HOLD_DEV_DRIVER_MANIFEST",
    )
    return offer, raw, manifest


def guest_command(identity, script):
    argv = [
        "ssh",
        "-n",
        "-T",
        "-F",
        "/dev/null",
        "-o",
        "BatchMode=yes",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "GlobalKnownHostsFile=/dev/null",
        "-o",
        f"UserKnownHostsFile={identity['ssh_known_hosts']}",
        "-o",
        "ConnectTimeout=12",
        "-i",
        identity["ssh_key"],
        "-p",
        str(identity["guest_port"]),
        f"{identity['guest_user']}@{identity['guest_address']}",
        f'test "$(hostname)" = {shlex.quote(identity["expected_hostname"])} && {script}',
    ]
    return command(argv, 60, stdout=subprocess.PIPE, check=True).stdout.decode("ascii")


def snapshot_path(digest):
    if not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise EnvironmentRefused()
    return ENV_SNAPSHOTS / f"{digest}.env"


def snapshot_command(path, source=""):
    # Env bytes stay inside the guest. Only publish the exact validated bytes.
    program = """
import hashlib, os, stat, sys, tempfile
from pathlib import Path

path, source = Path(sys.argv[1]), sys.argv[2]
if source:
    path.parent.mkdir(mode=0o700, exist_ok=True)
directory = path.parent.lstat()
if (path.parent.resolve() != path.parent or not stat.S_ISDIR(directory.st_mode)
    or (directory.st_uid, directory.st_gid) != (os.geteuid(), os.getegid())
    or stat.S_IMODE(directory.st_mode) != 0o700):
    sys.exit(75)
if source and not os.path.lexists(path):
    data = Path(source).read_bytes()
    if hashlib.sha256(data).hexdigest() != path.stem:
        sys.exit(75)
    with tempfile.TemporaryDirectory(dir=path.parent) as scratch:
        temp = Path(scratch) / "environment"
        with temp.open("xb") as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp, path)
    folder = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(folder)
    finally:
        os.close(folder)
info = path.lstat()
if (not stat.S_ISREG(info.st_mode)
    or (info.st_uid, info.st_gid) != (os.geteuid(), os.getegid())
    or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
    sys.exit(75)
if source and hashlib.sha256(path.read_bytes()).hexdigest() != path.stem:
    sys.exit(75)
"""
    return "sudo -n /usr/bin/python3 -I -B -c " + shlex.join(
        [program, str(path), source]
    )


def guest_env_digest(identity, validator, snapshot=None):
    selected = str(snapshot) if snapshot is not None else identity["original_env"]
    path = shlex.quote(selected)
    digest = f"sudo -n sha256sum -- {path}"
    script = digest
    if validator is not None:
        payload = b64encode(validator.read_bytes()).decode("ascii")
        program = (
            "const {checkFullEnvironmentFile} = await import("
            f"'data:text/javascript;base64,{payload}'); "
            "if (!checkFullEnvironmentFile(process.argv[1])) process.exitCode = 1;"
        )
        check = (
            "sudo -n /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin LC_ALL=C "
            "timeout -k 2s 10s node --input-type=module --eval "
            f"{shlex.quote(program)} -- {path}"
        )
        script = (
            f"before=$({digest}) && {check} >&2 && after=$({digest}) && "
            'test "$before" = "$after" && printf "%s\\n" "$after"'
        )
    if snapshot is not None:
        script = f"{snapshot_command(snapshot)} && {script}"
    try:
        line = guest_command(identity, script)
    except subprocess.SubprocessError as error:
        raise EnvironmentRefused() from error
    digest, _, name = line.rstrip("\n").partition("  ")
    if not re.fullmatch(r"[0-9a-f]{64}", digest) or name != selected:
        raise EnvironmentRefused()
    return digest


def freeze_environment(identity, validator, expected=None):
    digest = guest_env_digest(identity, validator)
    if expected is not None and expected != digest:
        raise EnvironmentRefused()
    try:
        guest_command(
            identity, snapshot_command(snapshot_path(digest), identity["original_env"])
        )
    except subprocess.SubprocessError as error:
        raise EnvironmentRefused() from error
    return digest


def check_environment(packet, validator):
    run = packet["run"]
    digest = run["env_sha256"]
    snapshot = snapshot_path(digest)
    if (
        run.get("env_snapshot") != str(snapshot)
        or guest_env_digest(packet["identity"], validator, snapshot) != digest
    ):
        raise EnvironmentRefused()


def check_manual_environment(host, *, validate=True):
    guest = Path(os.environ["STAGING"]).parent / "guest"
    sums = private(guest / "SHA256SUMS").read_bytes()
    raw = private(guest / "packet.json").read_bytes()
    expected = f"{hashlib.sha256(raw).hexdigest()}  packet.json".encode()
    require(
        hashlib.sha256(sums).hexdigest() == os.environ["GUEST_PACKET_SHA256"]
        and sums.splitlines().count(expected) == 1,
        "HOLD_DEV_DRIVER_SEAL",
    )
    validator = private(host / "preflight-full-env.mjs") if validate else None
    check_environment(json.loads(raw), validator)


def unstarted_recovery(render, identity, previous):
    scripts = render["render_guest_checks"](identity)
    commands = []
    for name in ("guard-closed.py", "old-held-readback.py"):
        payload = b64encode(scripts[name]).decode("ascii")
        commands.append(
            f"printf %s '{payload}' | base64 -d | "
            f"sudo -n env EXPECTED_DEV_COMMIT={previous} /usr/bin/python3 -I -B -",
        )
    guest_command(identity, " && ".join(commands))
    return LEASE_RECEIPTS["recover", 21]


def checkout(work, url, offer, env):
    source = work / "source"
    source.mkdir(mode=0o700)
    git = ["git", "--no-replace-objects", "-C", source]
    env = env | {"GIT_ALLOW_PROTOCOL": "https", "GIT_TERMINAL_PROMPT": "0"}
    for args, seconds in (
        (["init", "--quiet"], 30),
        (
            [
                "fetch",
                "--quiet",
                "--no-tags",
                url,
                "refs/heads/main:refs/remotes/origin/main",
            ],
            600,
        ),
        (
            [
                "merge-base",
                "--is-ancestor",
                offer["commit"],
                "refs/remotes/origin/main",
            ],
            30,
        ),
        (["checkout", "--quiet", "--detach", offer["commit"]], 60),
    ):
        command([*git, *args], seconds, env=env, check=True)
    return source


def admit_pull(hours, now):
    require(
        isinstance(hours, list)
        and len(hours) == 2
        and all(type(hour) is int and 0 <= hour <= 23 for hour in hours)
        and hours[0] != hours[1],
        "HOLD_DEV_DRIVER_PULL_POLICY",
    )
    start, end = hours
    seconds = now.hour * 3600 + now.minute * 60 + now.second
    elapsed = (seconds - start * 3600) % 86400
    remaining = ((end - start) % 24) * 3600 - elapsed
    require(remaining >= PULL_SECONDS, "HOLD_TIME_WINDOW")


def image_archive(path, offer, manifest, root_floor, pull_hours, env):
    rows = json.loads(manifest)["images"]
    images = {row["pullReference"]: row["configDigest"] for row in rows.values()}
    require(
        images
        and len(images) == len(rows)
        and sorted(images) == offer["images"]
        and all(
            re.fullmatch(rf"ghcr\.io/wasalx/[a-z0-9][a-z0-9-]*@{DIGEST}", ref)
            and re.fullmatch(DIGEST, config)
            for ref, config in images.items()
        ),
        "HOLD_DEV_DRIVER_IMAGES",
    )
    docker = ["docker", "--host", "unix:///var/run/docker.sock"]
    root = (
        command(
            [*docker, "info", "--format", "{{.DockerRootDir}}"],
            30,
            stdout=subprocess.PIPE,
            check=True,
            env=env,
        )
        .stdout.decode()
        .strip()
    )
    require(Path(root).is_absolute(), "HOLD_DEV_DRIVER_IMAGES")
    sizes = []
    exact_manifests = set()
    for ref in images:
        inspect = [
            *docker,
            "image",
            "inspect",
            "--format",
            "{{.Size}} {{if .Descriptor}}{{.Descriptor.Digest}}{{end}}",
            ref,
        ]
        actual = command(inspect, 30, capture_output=True, env=env)
        if actual.returncode:
            admit_pull(pull_hours, datetime.now(timezone.utc))
            require(shutil.disk_usage(root).free > root_floor, "HOLD_ROOT_FLOOR")
            command(
                [*docker, "pull", "--platform", "linux/amd64", "--quiet", ref],
                PULL_SECONDS,
                stdout=subprocess.DEVNULL,
                check=True,
                env=env,
            )
            actual = command(inspect, 30, capture_output=True, check=True, env=env)
        fields = actual.stdout.split()
        require(1 <= len(fields) <= 2, "HOLD_DEV_DRIVER_IMAGES")
        size, *descriptor = fields
        require(size.isdigit(), "HOLD_DEV_DRIVER_IMAGES")
        sizes.append(int(size))
        if descriptor:
            manifest_digest = ref.rpartition("@")[2]
            require(
                descriptor == [manifest_digest.encode("ascii")],
                "HOLD_DEV_DRIVER_IMAGES",
            )
            exact_manifests.add(manifest_digest)
    # Sealing and transfer each need a complete copy of the archive.
    require(
        shutil.disk_usage(path.parent).free > root_floor + 3 * sum(sizes),
        "HOLD_ROOT_FLOOR",
    )
    with path.open("xb") as archive:
        command(
            [*docker, "image", "save", "--platform", "linux/amd64", *sorted(images)],
            1200,
            stdout=archive,
            check=True,
            env=env,
        )
    try:
        verify_archive(path, images, exact_manifests)
    except (KeyError, OSError, TypeError, ValueError, tarfile.TarError) as error:
        raise Hold("HOLD_DEV_DRIVER_IMAGES") from error


def verify_archive(path, images, exact_manifests):
    proof = run_path(str(TOOLS.parent / "release/image_archive.py"))
    proof["verify_image_archive"](path, images, exact_manifests)


def prepare(work, offer, raw, manifest, seal, env):
    render, evidence = seal["RENDER"], seal["RECEIPTS"]
    require(raw == evidence["json_bytes"](offer), "HOLD_DEV_DRIVER_CANDIDATE")
    identity = json.loads(private(CONFIG / "host-identity.json").read_bytes())
    pull_hours = identity.pop("GHCR_PULL_HOURS_UTC")
    guest = private(CONFIG / "guest-identity.packet.json")
    token = private(CONFIG / "actions-read")
    key = private(CONFIG / "seal-key")
    guest_identity = render["load_identity"](guest)
    validator = TOOLS.parent.parent / FULL_ENV
    env_digest = guest_env_digest(guest_identity, validator)
    job = work / "native-inputs"
    job.mkdir(mode=0o700)
    (job / "verified.json").write_bytes(raw)
    render["write_packet"](job / "staging", {"images-manifest.json": manifest})
    (job / "staging/SHA256SUMS").rename(job / "staging/DEV-SHA256SUMS")
    source = checkout(
        work, f"{evidence['GITHUB_WEB']}{evidence['REPO']}.git", offer, env
    )
    seal["verify_source"](source, offer)
    candidate_validator = source / FULL_ENV
    if candidate_validator.read_bytes() != validator.read_bytes():
        env_digest = guest_env_digest(guest_identity, candidate_validator)
    archive = job / "images.tar"
    image_archive(
        archive, offer, manifest, identity["ROOT_FLOOR_BYTES"], pull_hours, env
    )
    now = datetime.now(timezone.utc)
    utc = "%Y-%m-%dT%H:%M:%SZ"
    run = now.strftime("%Y%m%dT%H%M%SZ")
    lock = identity["DEV_STEP_LOCK"]
    require(render["absolute_path"](lock), "HOLD_DEV_DRIVER_LOCK")
    seal["bind_active_generation"](identity, offer["previousCommit"])
    top = Path(identity["TOP"])
    overlay = top.with_name(f"disk-install-{run}.qcow2")
    identity.update(
        OVERLAY=str(overlay),
        OVERLAY_DRIVE=identity["TOP_DRIVE"].replace(
            f"file={top},", f"file={overlay},", 1
        ),
        INSTALL_NOT_BEFORE=now.strftime(utc),
        INSTALL_CUTOFF=(now + timedelta(seconds=MAX_LEASE)).strftime(utc),
        DISCARD_LIMIT=(now + timedelta(seconds=2 * MAX_LEASE)).strftime(utc),
        ENGINE_RUN=run,
        TOOLING_SHA=offer["commit"],
        MANIFEST_SHA=offer["manifestDigest"].removeprefix("sha256:"),
        STAGING=str(work / "sealed/staging"),
    )
    dropin = Path(identity["DROPIN"])
    custody(dropin, stat.S_ISREG)
    (job / "original-dropin.conf").write_bytes(dropin.read_bytes())
    profile = job / "host-identity.json"
    profile.write_bytes(evidence["json_bytes"](identity))
    freeze_environment(guest_identity, candidate_validator, env_digest)
    command(
        [
            "/bin/bash",
            "-c",
            'source "$1"; shift; dev_step_flock; exec "$@"',
            "dev-seal",
            TOOLS / "templates/dev-step-lock.sh",
            sys.executable,
            "-I",
            "-B",
            TOOLS / "seal-install.py",
            "--job",
            job,
            "--source",
            source,
            "--host-identity",
            profile,
            "--guest-identity",
            guest,
            "--output",
            work / "sealed",
            "--seal-key",
            key,
            "--main-actions-read",
            token,
            "--run-id",
            run,
            "--env-sha256",
            env_digest,
            "--verified-sha256",
            seal["sha256"](raw),
            "--guest-image-archive",
            archive,
        ],
        2400,
        check=True,
        stdout=sys.stderr,
        env=env | {"DEV_STEP_LOCK": lock},
    )


def verified_packet(work, offer, raw, seal):
    packet = work / "sealed"
    custody(packet, stat.S_ISDIR)
    host = packet / "host"
    evidence = seal["RECEIPTS"]
    receipt = json.loads(private(packet / "seal.json").read_bytes())
    evidence["verify_receipt"](
        receipt,
        private(CONFIG / "seal-allowed-signers"),
        packet,
        principal="wasalx-dev-seal",
        namespace=seal["SEAL_NAMESPACE"],
    )
    require(
        receipt["schema"] == "ot3.wasalx.dev-main-install-seal/v1"
        and receipt["status"] == "STAGED/SEALED"
        and receipt["commit"] == offer["commit"]
        and receipt["tree"] == offer["tree"]
        and receipt["receipt"]["prev_hash"] == evidence["content_digest"](raw)
        and receipt["publication"]
        == {key: offer[key] for key in ("run", "attempt", "manifestDigest")},
        "HOLD_DEV_DRIVER_SEAL",
    )
    for name, sums in (
        ("host", "SHA256SUMS"),
        ("staging", "DEV-SHA256SUMS"),
        ("guest", "SHA256SUMS"),
        ("evidence", "SHA256SUMS"),
    ):
        custody(packet / name, stat.S_ISDIR)
        require(
            seal["verify_packet"](packet / name, sums, timeout=1200)
            == receipt["sha256"][name],
            "HOLD_DEV_DRIVER_SEAL",
        )
    require(
        (host / "run-id").read_text(encoding="ascii") == receipt["run_id"] + "\n"
        and (host / "native-driver.py").read_bytes() == Path(__file__).read_bytes()
        and (packet / "evidence/verified.json").read_bytes() == raw,
        "HOLD_DEV_DRIVER_SEAL",
    )
    return host


def recovery_needs_lease(host, seal):
    profile = json.loads(private(CONFIG / "host-identity.json").read_bytes())
    run = (host / "run-id").read_text(encoding="ascii").strip()
    require(re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", run), "HOLD_DEV_DRIVER_SEAL")
    started = host / "native-started"
    if os.path.lexists(started):
        require(
            private(started).read_text(encoding="ascii") == run + "\n",
            "HOLD_DEV_DRIVER_SEAL",
        )
        return True
    helpers = seal["HOST"]
    try:
        record, _ = helpers["step_receipt"](
            Path(helpers["dev_step_record_path"](profile))
        )
    except FileNotFoundError:
        pass
    else:
        if record["run_id"] == run:
            return True
    unit = f"{profile['LEASE_PREFIX']}-native-install-{run}.service"
    state = command(
        ["systemctl", "show", "-p", "ActiveState", "--value", unit],
        10,
        capture_output=True,
        check=True,
    ).stdout.strip()
    require(state in (b"inactive", b"failed"), "HOLD_DEV_DRIVER_LEASE")
    return False


def run(action, work):
    offer, raw, manifest = candidate(work)
    path = TOOLS / "seal-install.py"
    deploy = TOOLS / "templates/dev-deploy.py"
    for member in (
        path,
        TOOLS / "render.py",
        deploy,
        TOOLS / "templates/pull-agent.py",
        TOOLS / "templates/host-maintenance.py",
        TOOLS / "templates/frozen-disk.py",
        TOOLS / "templates/dev-step-lock.sh",
        TOOLS.parent / "release/image_archive.py",
        TOOLS.parent.parent / FULL_ENV,
    ):
        custody(member, stat.S_ISREG)
    seal = run_path(str(path))
    env = seal["checkout_env"](work)
    env["PATH"] = f"{run_path(str(deploy))['NODE_BIN']}:{env['PATH']}"
    if not os.path.lexists(work / "sealed"):
        if action == "recover":
            render = seal["RENDER"]
            identity = render["load_identity"](
                private(CONFIG / "guest-identity.packet.json")
            )
            guest_env_digest(identity, TOOLS.parent.parent / FULL_ENV)
            return unstarted_recovery(render, identity, offer["previousCommit"])
        try:
            prepare(work, offer, raw, manifest, seal, env)
        except seal["DISK"]["Hold"] as error:
            raise Hold("HOLD_DEV_DRIVER_GENERATION") from error
    host = verified_packet(work, offer, raw, seal)
    if action in ("prepare", "install") or not recovery_needs_lease(host, seal):
        guest = json.loads(private(work / "sealed/guest/packet.json").read_bytes())
        check_environment(guest, private(host / "preflight-full-env.mjs"))
        if action == "prepare":
            return "DEV_DEPLOY_PREPARED"
        if action == "recover":
            return unstarted_recovery(
                seal["RENDER"], guest["identity"], offer["previousCommit"]
            )
    result = command(
        ["/bin/bash", host / "native-cycle.sh", action, host, offer["previousCommit"]],
        MAX_LEASE + 1800,
        env=env,
        stdout=sys.stderr,
    ).returncode
    if action == "install" and result == 22:
        raise EnvironmentRefused()
    receipt = LEASE_RECEIPTS.get((action, result))
    require(receipt, "HOLD_DEV_DRIVER_LEASE")
    return receipt


def main(args):
    os.umask(0o077)
    try:
        require(
            len(args) == 4
            and (
                args[0] in ("prepare", "install", "recover")
                or args[0] in ("--check-environment", "--verify-environment-snapshot")
            )
            and args[2:] == ["--target", "dev"],
            "HOLD_DEV_DRIVER_ARGUMENTS",
        )
        require(os.geteuid() == 0, "HOLD_DEV_DRIVER_CUSTODY")
        if args[0].startswith("--"):
            check_manual_environment(
                Path(args[1]), validate=args[0] == "--check-environment"
            )
        else:
            print(run(args[0], Path(args[1])))
    except EnvironmentRefused as error:
        print(error, file=sys.stderr)
        print("DEV_DEPLOY_ENV_REFUSED")
        return 75
    except Hold as error:
        print(error, file=sys.stderr)
        return 75
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        print("HOLD_DEV_DRIVER_INPUTS", file=sys.stderr)
        return 75
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
