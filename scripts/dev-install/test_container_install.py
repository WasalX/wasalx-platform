"""Exercise the installer using only the receiving wrapper's command surface."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


HERE = Path(__file__).resolve().parent
FAKE = r"""
import json
import os
from pathlib import Path
import sys

root = Path(__file__).absolute().parent
tool = Path(sys.argv[0]).name
args = sys.argv[1:]
with (root / "calls").open("a") as out:
    out.write(json.dumps([tool, *args[:3]]) + "\n")
if tool != "compose-wrapper":
    if (os.environ["PGHOST"], os.environ["PGPORT"], os.environ["PGUSER"]) != ("127.0.0.1", "15432", "wasalx"):
        raise SystemExit(44)
    if tool == "pg_dump":
        sys.stdout.buffer.write(b"fixture database")
    elif tool == "psql":
        print((root / "ledger").read_text())
    elif tool == "pg_restore" and sys.stdin.buffer.read() != b"fixture database":
        raise SystemExit(91)
    raise SystemExit(0)

verb = args[0]
if not (args in (["config"], ["pull"], ["up", "-d", "--wait"], ["down"], ["ps"], ["logs"])
        or (len(args) == 3 and verb == "exec" and args[2] == "health")):
    raise SystemExit(92)
model = json.loads((root / "deploy/compose.yaml").read_bytes())
identifier = model["services"].get("migrate", {}).get("environment", {}).get("WASALX_DEV_MIGRATION_ATTEMPT", "")
new = identifier.endswith("-2-1")
scenario = (root / "scenario").read_text()
if verb == "up":
    (root / "running").write_text(identifier)
    if new and scenario == "restore":
        (root / "migration").write_text("migrate fixture | DEV_MIGRATION_STARTED=" + identifier)
elif verb == "down":
    (root / "running").unlink(missing_ok=True)
    (root / "migration").unlink(missing_ok=True)
elif verb == "ps":
    def row(*values):
        return "  ".join(str(value).ljust(width) for value, width in zip(values, (15, 110, 10, 15, 10, 15, 5)))
    print(row("NAME", "IMAGE", "COMMAND", "SERVICE", "CREATED", "STATUS", "PORTS"))
    for name, service in model["services"].items():
        if name != "migrate":
            print(row(name, service["image"], "node", name, "-", "Up", ""))
elif verb == "logs" and (root / "migration").exists():
    print((root / "migration").read_text())
elif verb == "exec" and new and scenario in ("bad-health", "restore"):
    raise SystemExit(93)
"""


def write_json(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")


class ContainerInstallerTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.state = self.root / "state"
        self.snapshots = self.root / "snapshots"
        (self.root / "deploy").mkdir(mode=0o700)
        for path in (self.state, self.snapshots):
            path.mkdir(mode=0o700)
        self.config = self.root / "config.json"
        env = self.root / "deploy/dev.env"
        env.touch(mode=0o600)
        env.write_text(
            "PORTAL_PORT=13000\nIDENTITY_PORT=13001\nWASALX_DEV_POSTGRES_PORT=15432\n"
            "WASALX_ADMIN_PASSWORD='synthetic # value'\n"
            "WASALX_DEV_KEYCLOAK_BOOTSTRAP_URL=http://keycloak:8080\n"
        )
        lock = self.state / "install.lock"
        lock.touch(mode=0o600)
        wrapper = self.root / "compose-wrapper"
        wrapper.write_text(f"#!{sys.executable}\n" + FAKE, encoding="utf-8")
        wrapper.chmod(0o700)
        for name in ("pg_dump", "pg_restore", "psql"):
            (self.root / name).symlink_to(wrapper)
        self.recipe = self.root / "recipe.json"
        self.config.touch(mode=0o600)
        write_json(
            self.config,
            {
                "project": "wasalx-dev",
                "project_dir": str(self.root),
                "state_dir": str(self.state),
                "cgroup_parent": "sandbox.slice",
                "compose_command": [str(wrapper)],
                "env_file": str(env),
                "lock_file": str(lock),
                "snapshot_dir": str(self.snapshots),
                "baseline_candidate": None,
                "recipe": str(self.recipe),
            },
        )
        self.names = ("control-api", "portal")
        self.reference = "postgres@sha256:" + "9" * 64

    def git(self, source, *args):
        return subprocess.check_output(
            ["git", *args],
            cwd=source,
            timeout=15,
            text=True,
            stderr=subprocess.DEVNULL,
            env={
                **os.environ,
                "GIT_AUTHOR_DATE": "2000-01-01T00:00:00Z",
                "GIT_COMMITTER_DATE": "2000-01-01T00:00:00Z",
            },
        )

    def make_candidate(self, run, previous, *, pending=False, destructive=False):
        work = self.state / f"work-{run}"
        work.mkdir(mode=0o700)
        source = work / "source"
        source.mkdir()
        release = source / "scripts/release"
        release.mkdir(parents=True)
        (release / "preflight-full-env.mjs").write_text("", encoding="utf-8")
        migrations = source / "services/control-api/migrations"
        migrations.mkdir(parents=True)
        entries = []
        for index in range(1, 3 if pending else 2):
            path = migrations / f"{index:04d}_fixture.sql"
            path.write_text(f"SELECT {index};\n", encoding="utf-8")
            entries.append(
                {
                    "file": path.name,
                    "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                    "destructive": destructive and index == 2,
                }
            )
        write_json(release / "migration-reviewed.json", entries)
        (source / "release").mkdir()
        write_json(
            source / "release/installer-images.json",
            {"images": [{"id": name} for name in self.names]},
        )
        self.git(source, "init", "-q", "--object-format=sha1")
        self.git(source, "add", ".")
        self.git(
            source,
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            "commit",
            "-qm",
            f"fixture {run}",
        )
        commit, tree = self.git(source, "rev-parse", "HEAD", "HEAD^{tree}").splitlines()
        identifier = f"{commit}-{run}-1"
        dest = self.state / identifier
        work.rename(dest)
        images = {}
        for index, name in enumerate(self.names, 1):
            digest = "sha256:" + hashlib.sha256(f"{commit}:{name}".encode()).hexdigest()
            config = "sha256:" + str(index) * 64
            images[name] = {
                "image": name,
                "commit": commit,
                "tree": tree,
                "platform": "linux/amd64",
                "status": "published",
                "verified": True,
                "digest": digest,
                "configDigest": config,
                "pullReference": f"ghcr.io/wasalx/{name}@{digest}",
                "workflow": "https://github.com/WasalX/wasalx-platform/.github/workflows/branch-image.yml@refs/heads/main",
                "inspection": {"configDigest": config},
            }
        manifest = dest / "images-manifest.json"
        write_json(
            manifest,
            {
                "schemaVersion": 1,
                "repository": "WasalX/wasalx-platform",
                "platform": "linux/amd64",
                "commit": commit,
                "tree": tree,
                "publicationComplete": True,
                "pending": {},
                "images": images,
                "verifiedProvenance": sorted(row["digest"] for row in images.values()),
            },
        )
        write_json(
            dest / "candidate.json",
            {
                "version": 1,
                "id": identifier,
                "commit": commit,
                "tree": tree,
                "previousCommit": previous,
                "run": run,
                "attempt": 1,
                "manifestDigest": "sha256:"
                + hashlib.sha256(manifest.read_bytes()).hexdigest(),
                "images": sorted(row["pullReference"] for row in images.values()),
            },
        )
        if run == 1:
            write_json(
                self.root / "ledger",
                [{"name": entries[0]["file"], "checksum_sha256": entries[0]["sha256"]}],
            )
        return dest, commit

    def fixtures(self, *, pending=False, destructive=False):
        baseline, commit = self.make_candidate(1, "a" * 40)
        write_json(
            self.state / "last-good.json", {"commit": commit, "id": baseline.name}
        )
        paths = ["release/installer-images.json"]
        material = self.git(baseline / "source", "ls-tree", "HEAD", "--", *paths)
        write_json(
            self.recipe,
            {
                "model": {
                    "services": {
                        name: {
                            "image": self.reference,
                            "cgroup_parent": "sandbox.slice",
                            "mem_limit": 1048576,
                            "environment": {},
                        }
                        for name in (*self.names, "migrate", "postgres", "keycloak")
                    }
                },
                "products": {
                    "portal": "portal",
                    "control-api": "control-api",
                    "migrate": "control-api",
                },
                "sourcePaths": paths,
                "sourceHash": hashlib.sha256(material.encode()).hexdigest(),
            },
        )
        fixture = json.loads(self.recipe.read_bytes())
        fixture["model"]["services"]["control-api"]["depends_on"] = {
            "migrate": {"condition": "service_completed_successfully"},
        }
        write_json(self.recipe, fixture)
        return self.make_candidate(2, commit, pending=pending, destructive=destructive)[
            0
        ]

    def invoke(self, action, work, scenario="healthy"):
        (self.root / "scenario").write_text(scenario)
        return subprocess.run(
            [
                sys.executable,
                "-I",
                "-B",
                HERE / "container-install.py",
                action,
                work,
                "--target",
                "dev",
            ],
            env={
                **os.environ,
                "WASALX_DEV_CONTAINER_CONFIG": str(self.config),
                "PATH": str(self.root) + os.pathsep + os.environ["PATH"],
            },
            text=True,
            capture_output=True,
            timeout=30,
        )

    def expect(self, action, work, outcome, scenario="healthy"):
        result = self.invoke(action, work, scenario)
        self.assertEqual(
            (result.returncode, result.stdout.strip()),
            (0, "DEV_DEPLOY_" + outcome),
            result.stderr,
        )

    def calls(self):
        return [
            json.loads(line) for line in (self.root / "calls").read_text().splitlines()
        ]

    def test_install_pin_health_and_keep_two_snapshots(self):
        work = self.fixtures()
        for revision in ("a", "b"):
            dump = self.snapshots / f"{revision * 40}-1-1.dump"
            dump.write_bytes(revision.encode())
            os.utime(dump, (1, 1 if revision == "a" else 2))
        self.expect("prepare", work, "PREPARED")
        self.expect("install", work, "HEALTHY")
        services = json.loads((self.root / "deploy/compose.yaml").read_bytes())[
            "services"
        ]
        self.assertEqual(services["migrate"]["image"], services["control-api"]["image"])
        self.assertTrue(
            services["portal"]["image"].startswith("ghcr.io/wasalx/portal@sha256:")
        )
        self.assertEqual(
            sorted(path.stem for path in self.snapshots.glob("*.dump")),
            sorted([work.name, "b" * 40 + "-1-1"]),
        )
        before = self.calls().count(["compose-wrapper", "up", "-d", "--wait"])
        self.expect("install", work, "HEALTHY")
        self.assertEqual(
            self.calls().count(["compose-wrapper", "up", "-d", "--wait"]), before
        )

    def test_failed_health_reups_previous_without_restore(self):
        work = self.fixtures()
        result = self.invoke("install", work, "bad-health")
        self.assertEqual((result.returncode, result.stdout), (1, ""), result.stderr)
        self.expect("recover", work, "RESTORED", "bad-health")
        self.assertTrue((self.root / "running").read_text().endswith("-1-1"))
        self.assertFalse(any(call[0] == "pg_restore" for call in self.calls()))

    def test_migration_restore_precedes_previous_up(self):
        work = self.fixtures(pending=True)
        result = self.invoke("install", work, "restore")
        self.assertEqual((result.returncode, result.stdout), (1, ""), result.stderr)
        self.assertIn("Compose exec failed", result.stderr)
        self.expect("recover", work, "RESTORED", "restore")
        calls = self.calls()
        restore = next(
            i for i, call in enumerate(calls) if call[:2] == ["pg_restore", "--clean"]
        )
        self.assertIn(["compose-wrapper", "down"], calls[:restore])
        self.assertIn(["compose-wrapper", "up", "-d", "--wait"], calls[restore + 1 :])
        self.expect("recover", work, "RESTORED", "restore")
        self.assertEqual(
            sum(call[:2] == ["pg_restore", "--clean"] for call in self.calls()), 1
        )

    def test_destructive_admission_has_no_runtime_cutover(self):
        work = self.fixtures(pending=True, destructive=True)
        self.expect("install", work, "GATE_FAILED")
        self.assertFalse(any(call[1] in ("up", "down") for call in self.calls()))

    def test_declared_images_must_match_verified_manifest(self):
        work = self.fixtures()
        path = work / "candidate.json"
        offer = json.loads(path.read_bytes())
        offer["images"] = []
        write_json(path, offer)
        result = self.invoke("prepare", work)
        self.assertEqual(
            result.stdout, "", "prepare admitted broken candidate image list"
        )
        self.assertEqual(result.returncode, 1)
        self.assertFalse((self.root / "deploy/compose.yaml").exists())


if __name__ == "__main__":
    unittest.main()
