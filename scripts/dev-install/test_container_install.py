"""Exercise the unattended container driver with recording Docker and PostgreSQL commands."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


HERE = Path(__file__).resolve().parent
DRIVER = HERE / "container-install.py"
FIXTURE_DOCKER = r"""
import hashlib
import json
import os
from pathlib import Path
import sys

args = sys.argv[1:]
scenario = os.environ["FIXTURE_SCENARIO"]
root = Path(os.environ["FIXTURE_ROOT"])
with (root / "calls").open("a") as log:
    log.write(json.dumps(args) + "\n")
source = Path.cwd()
offer = json.loads((source.parent / "candidate.json").read_bytes())
manifest = json.loads((source.parent / "images-manifest.json").read_bytes())
new = offer["run"] == 2
names = ("postgres", "control-api", "portal", "migrate", "keycloak", "keycloak-bootstrap")
ids = {name: str(i) * 64 for i, name in enumerate(names, 1)}
dependency = "postgres@sha256:" + "9" * 64

if args[0] == "compose":
    if args[2] != "wasalx-dev":
        raise SystemExit(36)
    files = [args[i + 1] for i, flag in enumerate(args) if flag == "-f"]
    verbs = ("config", "ps", "exec", "pull", "up", "stop")
    operation = next(i for i, arg in enumerate(args) if arg in verbs)
    verb, *rest = args[operation:]
    if verb == "config":
        model = {"services": {name: {"image": dependency} for name in names}}
        for name, product in (("portal", "portal"), ("control-api", "control-api"), ("migrate", "control-api")):
            model["services"][name]["build"] = {"context": str(source), "dockerfile": "Dockerfile." + product}
        for name in ("portal", "control-api"):
            model["services"][name]["healthcheck"] = {"test": ["CMD", "node", "-e", "probe"]}
        model["services"]["control-api"]["depends_on"] = {"migrate": {"condition": "service_completed_successfully"}}
        model["services"]["portal"]["depends_on"] = {"keycloak-bootstrap": {"condition": "service_completed_successfully"}}
        if len(files) == 3:
            for name, pins in json.loads(Path(files[2]).read_bytes())["services"].items():
                model["services"][name].update(pins)
        print(json.dumps(model))
    elif verb == "ps":
        if rest == ["--status", "running", "--services"]:
            print("postgres\nportal\ncontrol-api")
        elif rest[-1] in ids:
            print(ids[rest[-1]])
        else:
            print("\n".join(ids.values()))
    elif verb == "exec":
        service, tool = rest[1:3]
        if tool == "pg_dump":
            sys.stdout.buffer.write(b"fixture database")
        elif tool == "pg_restore":
            if sys.stdin.buffer.read() != b"fixture database":
                raise SystemExit(91)
        elif tool == "node" and new and scenario in ("bad-health", "restore"):
            raise SystemExit(92)
    elif verb == "up" and new and "migrate" in rest:
        (root / "migration").unlink(missing_ok=True)
elif args[:2] == ["image", "inspect"]:
    reference = args[2]
    row = next((row for row in manifest["images"].values() if row["pullReference"] == reference), None)
    print(json.dumps([{"Id": row["configDigest"] if row else "sha256:" + "9" * 64, "RepoDigests": [reference],
                       "Config": {"Labels": {"org.opencontainers.image.revision": offer["commit"],
                                             "io.wasalx.source.tree": offer["tree"]}}}]))
elif args[0] == "inspect":
    if args[1] == "--format":
        if args[-1] == ids["keycloak-bootstrap"]:
            print(f'{ids["keycloak-bootstrap"]} created container:{ids["keycloak"]} preserve-existing')
        elif (root / "migration").exists():
            print("exited 2000-01-01T00:00:00.000Z")
        else:
            print("created 0001-01-01T00:00:00Z")
    else:
        rows = []
        for name, identifier in ids.items():
            product = {"portal": "portal", "control-api": "control-api", "migrate": "control-api"}.get(name)
            row = manifest["images"].get(product)
            one_shot = name in {"migrate", "keycloak-bootstrap"}
            rows.append({
                "Id": identifier, "Image": row["configDigest"] if row else "sha256:" + "9" * 64,
                "Config": {"Image": row["pullReference"] if row else dependency,
                           "Labels": {"com.docker.compose.project": "wasalx-dev", "com.docker.compose.service": name},
                           "Healthcheck": {"Test": ["CMD", "node", "-e", "probe"]} if name in ("portal", "control-api") else None},
                "RestartCount": 0, "HostConfig": {}, "State": {
                    "Status": "exited" if one_shot else "running", "Running": not one_shot,
                    "Paused": False, "ExitCode": 0, "Health": {"Status": "healthy"},
                },
            })
        print(json.dumps(rows))
elif args[0] == "ps":
    if args[1] != "-aq":
        raise SystemExit(93)
    if not any(item.startswith("name=") for item in args):
        print(ids["postgres"])
elif args[0] in {"run", "exec"}:
    migrations = []
    for path in sorted((source / "services/control-api/migrations").glob("*.sql")):
        raw = path.read_bytes()
        migrations.append({
            "name": path.name, "checksum_sha256": hashlib.sha256(raw).hexdigest(),
            "blob": hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest(),
        })
    if args[0] == "run":
        print(json.dumps(migrations))
    elif "to_regclass" in args[-1]:
        print("wasalx_schema_migrations")
    else:
        print(json.dumps([{k: v for k, v in migrations[0].items() if k != "blob"}]))
elif args[0] == "start":
    (root / "migration").touch()
else:
    raise SystemExit(94)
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
        for path in (self.state, self.snapshots):
            path.mkdir(mode=0o700)
        self.config_path = self.root / "config.json"
        self.env = self.root / "dev.env"
        self.env.touch(mode=0o600)
        lock = self.root / "lock"
        lock.touch(mode=0o600)
        fake = self.root / "docker"
        fake.write_text(f"#!{sys.executable}\n" + FIXTURE_DOCKER, encoding="utf-8")
        fake.chmod(0o700)
        self.config = {"project": "wasalx-dev", "docker_command": [str(fake)], "env_file": str(self.env),
                       "lock_file": str(lock), "snapshot_dir": str(self.snapshots), "baseline_candidate": None}
        self.config_path.touch(mode=0o600)
        write_json(self.config_path, self.config)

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
            entries.append({"file": path.name, "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                            "destructive": destructive and index == 2})
        write_json(release / "migration-reviewed.json", entries)
        catalog = [
            {"id": name, "dockerfile": f"Dockerfile.{name}"} for name in ("control-api", "portal")
        ]
        (source / "release").mkdir()
        write_json(source / "release/installer-images.json", {"images": catalog})

        def git(*args):
            return subprocess.check_output(
                ["git", *args], cwd=source, timeout=15, text=True, stderr=subprocess.DEVNULL,
            ).strip()

        git("init", "-q", "--object-format=sha1")
        git("add", ".")
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", f"fixture {run}")
        commit, tree = git("rev-parse", "HEAD", "HEAD^{tree}").splitlines()
        identifier = f"{commit}-{run}-1"
        dest = self.state / identifier
        work.rename(dest)
        images = {}
        for index, row in enumerate(catalog, 1):
            name = row["id"]
            reference = hashlib.sha256(f"{commit}:{name}".encode()).hexdigest()
            digest, config = f"sha256:{reference}", "sha256:" + str(index) * 64
            images[name] = {
                "image": name, "commit": commit, "tree": tree, "platform": "linux/amd64",
                "status": "published", "verified": True, "digest": digest, "configDigest": config,
                "pullReference": f"ghcr.io/wasalx/{name}@{digest}",
                "workflow": "https://github.com/WasalX/wasalx-platform/.github/workflows/branch-image.yml@refs/heads/main",
                "inspection": {"configDigest": config},
            }
        manifest = dest / "images-manifest.json"
        write_json(manifest, {"schemaVersion": 1, "repository": "WasalX/wasalx-platform", "platform": "linux/amd64",
                             "commit": commit, "tree": tree, "publicationComplete": True, "pending": {},
                             "images": images, "verifiedProvenance": sorted(row["digest"] for row in images.values())})
        write_json(dest / "candidate.json", {
            "version": 1, "id": identifier, "commit": commit, "tree": tree, "previousCommit": previous, "run": run,
            "attempt": 1, "manifestDigest": "sha256:" + hashlib.sha256(manifest.read_bytes()).hexdigest(),
            "images": sorted(row["pullReference"] for row in images.values()),
        })
        return dest, commit

    def fixtures(self, *, pending=False, destructive=False):
        baseline, commit = self.make_candidate(1, "a" * 40)
        write_json(self.state / "last-good.json", {"commit": commit, "id": baseline.name})
        return self.make_candidate(2, commit, pending=pending, destructive=destructive)[0]

    def invoke(self, action, work, scenario="healthy"):
        return subprocess.run(
            [sys.executable, "-I", "-B", DRIVER, action, work, "--target", "dev"],
            env={**os.environ, "WASALX_DEV_CONTAINER_CONFIG": str(self.config_path),
                 "FIXTURE_ROOT": str(self.root), "FIXTURE_SCENARIO": scenario},
            text=True, capture_output=True, timeout=25,
        )

    def expect(self, action, work, outcome, scenario="healthy"):
        result = self.invoke(action, work, scenario)
        self.assertEqual((result.returncode, result.stdout.strip()), (0, "DEV_DEPLOY_" + outcome), result.stderr)

    def calls(self):
        return [json.loads(line) for line in (self.root / "calls").read_text().splitlines()]

    def test_install_pin_health_and_keep_last_two_snapshots(self):
        work = self.fixtures()
        for revision in ("a", "b"):
            dump = self.snapshots / f"{revision * 40}-1-1.dump"
            dump.write_bytes(revision.encode())
            os.utime(dump, (1, 1 if revision == "a" else 2))
        self.expect("prepare", work, "PREPARED")
        self.expect("install", work, "HEALTHY")
        refs = json.loads((work / "compose.digests.json").read_text())["services"]
        self.assertEqual(set(refs), {"control-api", "migrate", "portal"})
        self.assertEqual(refs["migrate"], refs["control-api"])
        self.assertTrue(refs["portal"]["image"].startswith("ghcr.io/wasalx/portal@sha256:"))
        self.assertTrue(any("pg_dump" in call for call in self.calls()))
        self.assertEqual(sorted(path.stem for path in self.snapshots.glob("*.dump")), sorted([work.name, "b" * 40 + "-1-1"]))
        before = sum("up" in call for call in self.calls())
        self.expect("install", work, "HEALTHY")
        self.assertEqual(sum("up" in call for call in self.calls()), before)

    def test_failed_health_reups_previous_pins_without_restore(self):
        work = self.fixtures()
        result = self.invoke("install", work, "bad-health")
        self.assertEqual((result.returncode, result.stdout), (1, ""), result.stderr)
        self.expect("recover", work, "RESTORED", "bad-health")
        self.assertTrue(any("up" in call and "last-good.json" not in call for call in self.calls()))
        self.assertFalse(any("pg_restore" in call for call in self.calls()))

    def test_migration_failure_restores_snapshot_before_reup(self):
        work = self.fixtures(pending=True)
        result = self.invoke("install", work, "restore")
        self.assertEqual((result.returncode, result.stdout), (1, ""), result.stderr)
        self.assertTrue(any(call[:2] == ["start", "--attach"] for call in self.calls()), result.stderr)
        self.expect("recover", work, "RESTORED", "restore")
        calls = self.calls()
        restore = next(i for i, call in enumerate(calls) if "pg_restore" in call and "--create" in call)
        self.assertTrue(any("stop" in call for call in calls[:restore]))
        self.assertTrue(any("up" in call and "--wait" in call for call in calls[restore + 1:]))
        self.expect("recover", work, "RESTORED", "restore")
        self.assertEqual(sum("--create" in call and "pg_restore" in call for call in self.calls()), 1)

    def test_destructive_admission_has_no_runtime_cutover(self):
        work = self.fixtures(pending=True, destructive=True)
        self.expect("install", work, "GATE_FAILED")
        self.assertFalse(any("up" in call or "stop" in call for call in self.calls()))

    def test_declared_candidate_images_must_match_verified_manifest(self):
        work = self.fixtures()
        path = work / "candidate.json"
        offer = json.loads(path.read_bytes())
        offer["images"] = []
        write_json(path, offer)
        result = self.invoke("prepare", work)
        self.assertEqual(result.stdout, "", "prepare admitted broken candidate image list")
        self.assertEqual(result.returncode, 1)
        self.assertFalse((work / "compose.digests.json").exists())


if __name__ == "__main__":
    unittest.main()
