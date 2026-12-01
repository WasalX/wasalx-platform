#!/usr/bin/python3 -IB
"""Guest-side environment admission for the root-provisioned dev kit."""

from hashlib import file_digest, sha256
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory


KIT = Path(__file__).parent
SNAPSHOTS = Path("/var/lib/wasalx-dev-environments")
DIGEST = r"[0-9a-f]{64}"
SELECTOR = rf"(?:original|{DIGEST})"


def require(condition):
    if not condition:
        raise ValueError("guest environment admission")


def snapshot(selector, data=None):
    path = SNAPSHOTS / f"{selector}.env"
    if data is not None:
        SNAPSHOTS.mkdir(mode=0o700, exist_ok=True)
    directory = SNAPSHOTS.lstat()
    owner = (os.geteuid(), os.getegid())
    require(
        SNAPSHOTS.resolve() == SNAPSHOTS
        and stat.S_ISDIR(directory.st_mode)
        and (directory.st_uid, directory.st_gid) == owner
        and stat.S_IMODE(directory.st_mode) == 0o700
    )
    if data is not None and not os.path.lexists(path):
        with TemporaryDirectory(dir=SNAPSHOTS) as scratch:
            temp = Path(scratch) / "environment"
            with temp.open("xb") as output:
                os.fchmod(output.fileno(), 0o600)
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temp, path)
        folder = os.open(SNAPSHOTS, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(folder)
        finally:
            os.close(folder)
    info = path.lstat()
    require(
        stat.S_ISREG(info.st_mode)
        and (info.st_uid, info.st_gid) == owner
        and stat.S_IMODE(info.st_mode) == 0o600
        and info.st_nlink == 1
    )
    return path


def digest(path):
    with path.open("rb") as source:
        return file_digest(source, "sha256").hexdigest()


def original():
    return Path((KIT / "original-env").read_text(encoding="ascii").rstrip("\n"))


def validate(validator, path):
    module = KIT / "validators" / f"{validator}.mjs"
    require(digest(module) == validator)
    subprocess.run(
        ["/usr/bin/timeout", "-k", "2s", "10s", "node", module, "--env-file", path],
        env={"PATH": "/usr/local/bin:/usr/bin:/bin", "LC_ALL": "C"},
        cwd="/",
        stdin=subprocess.DEVNULL,
        stdout=sys.stderr,
        check=True,
    )


def main(args):
    os.umask(0o077)
    try:
        request = sys.stdin.readline(131).removesuffix("\n")
        if args == ["validate"]:
            require(re.fullmatch(rf"{DIGEST} {SELECTOR}", request))
            validator, selector = request.split(" ")
        else:
            require(not args)
            require(re.fullmatch(rf"(?:digest {SELECTOR}|freeze {DIGEST})", request))
            action, selector = request.split(" ")
            if action == "freeze":
                data = original().read_bytes()
                require(sha256(data).hexdigest() == selector)
                require(digest(snapshot(selector, data)) == selector)
                return 0
            validator = None
        path = original() if selector == "original" else snapshot(selector)
        before = digest(path)
        if validator is not None:
            validate(validator, path)
            require(digest(path) == before)
        print(f"{before}  {path}")
    except (OSError, ValueError, subprocess.SubprocessError):
        print("HOLD_DEV_DRIVER_GUEST_ENV", file=sys.stderr)
        return 75
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
