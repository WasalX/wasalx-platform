"""Bind main-seeded workspace outputs to the exact key returned by restore."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import sys


def roots(kind, temp):
    if kind == "modules":
        yield temp / "ci-pnpm/lockfile-verified.jsonl"
        yield Path("node_modules")
    else:
        yield Path("packages/core/packages/core/tsconfig.domain.tsbuildinfo")
    for folder in ("services", "packages"):
        for project in sorted(Path(folder).glob("*")):
            if not project.is_dir() or project.is_symlink():
                continue
            if kind == "modules":
                yield project / "node_modules"
            else:
                yield project / "dist"
                yield from sorted(project.glob("*.tsbuildinfo"))


def fingerprint(paths):
    digest = hashlib.sha256()

    def visit(path, label):
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            value = os.readlink(path)
        elif stat.S_ISREG(mode):
            with path.open("rb") as stream:
                value = hashlib.file_digest(stream, "sha256").hexdigest()
        elif stat.S_ISDIR(mode):
            value = None
            for child in sorted(path.iterdir()):
                visit(child, label + "/" + child.name)
        else:
            raise ValueError("unexpected cache entry")
        digest.update(json.dumps([label, mode, value]).encode())

    for path in paths:
        if path.exists() or path.is_symlink():
            visit(path, path.name if path.is_absolute() else str(path))
    return digest.hexdigest()


def main(mode, kind):
    if kind not in ("modules", "services"):
        raise ValueError("invalid cache kind")
    temp = Path(os.environ["RUNNER_TEMP"])
    proof = temp / (kind + "-identity.json")
    paths = list(roots(kind, temp))
    key = os.environ["CACHE_KEY"]
    if mode == "seal":
        if not key or proof.is_symlink():
            raise ValueError("invalid cache identity")
        proof.write_text(json.dumps(dict(key=key, digest=fingerprint(paths))))
        return
    if mode != "restore":
        raise ValueError("invalid cache operation")
    verified = False
    prefix = os.environ.get("ALLOWED_PREFIX")
    if key and (
        key == os.environ["EXPECTED_KEY"]
        or (kind == "services" and prefix and key.startswith(prefix))
    ):
        try:
            verified = (
                not proof.is_symlink()
                and proof.is_file()
                and proof.stat().st_size < 4096
                and json.loads(proof.read_text())
                == dict(key=key, digest=fingerprint(paths))
            )
        except (OSError, ValueError):
            verified = False
    if not verified:
        for path in paths + [proof]:
            if path.is_symlink() or not path.is_dir():
                path.unlink(missing_ok=True)
            else:
                shutil.rmtree(path)
        if key:
            event = dict(
                id="ci.cache_mismatch",
                status="WARN",
                complete=True,
                evidence="discarded restore",
                metrics=dict(cache=kind, fallback="uncached"),
            )
            print("::warning::" + json.dumps(event))
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as stream:
        print("verified=" + str(verified).lower(), file=stream)


if __name__ == "__main__":
    main(*sys.argv[1:])
