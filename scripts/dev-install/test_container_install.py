"""Exercise the installer using only the receiving wrapper's command surface."""

import fcntl
import hashlib
import io
import json
import os
import shutil
import signal
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from unittest.mock import MagicMock, call, patch

HERE = Path(__file__).resolve().parent
FAKE = r"""
import json
import os
from pathlib import Path
import subprocess
import sys

root = Path(__file__).absolute().parent
tool = Path(sys.argv[0]).name
args = sys.argv[1:]
if tool == "node":
    if len(args) > 1 and args[1] == "verify-sign-in":
        if (root / "scenario").read_text() == "wrong-issuer":
            raise SystemExit(91)
        print("{}")
        raise SystemExit(0)
    os.execv(REAL_NODE_PATH, [REAL_NODE_PATH, *args])
with (root / "calls").open("a") as out:
    out.write(json.dumps([tool, *args[:3]]) + "\n")
if tool != "compose-wrapper":
    if tool == "pg_restore" and args == ["--list"]:
        if not sys.stdin.buffer.read():
            raise SystemExit(91)
        raise SystemExit(0)
    raise SystemExit(92)

verb = args[0]
if verb == "pg-ledger" and len(args) == 1:
    if (root / "scenario").read_text() in ("psql-offline", "pg-ledger-offline"):
        print("synthetic connection refusal", file=sys.stderr)
        raise SystemExit(46)
    print((root / "ledger").read_text())
    raise SystemExit(0)
if verb == "pg-dump" and len(args) == 2:
    service = args[1]
    users = {"postgres": "wasalx", "keycloak-postgresql": "keycloak", "zammad-postgresql": "zammad"}
    if service not in users:
        raise SystemExit(92)
    sys.stdout.buffer.write(users[service].encode())
    raise SystemExit(0)
if verb == "pg-restore" and len(args) == 2:
    service = args[1]
    users = {"postgres": "wasalx", "keycloak-postgresql": "keycloak", "zammad-postgresql": "zammad"}
    if service not in users or sys.stdin.buffer.read() != users[service].encode():
        raise SystemExit(91)
    if service == "keycloak-postgresql" and (root / "scenario").read_text() == "restore-interrupted":
        raise SystemExit(95)
    with (root / "restored-databases").open("a") as restored:
        restored.write(users[service] + "\n")
    raise SystemExit(0)
if not (args in (["config"], ["pull"], ["up", "-d", "--wait"], ["down"], ["ps"], ["logs"])
        or (len(args) == 3 and verb == "exec" and args[2] == "health")
        or (len(args) == 3 and verb == "prune-assets")):
    raise SystemExit(92)
model = json.loads((root / "deploy/compose.yaml").read_bytes())
identifier = model["services"].get("migrate", {}).get("environment", {}).get("WASALX_DEV_MIGRATION_ATTEMPT", "")
new = identifier.endswith("-2-1")
scenario = (root / "scenario").read_text()
if verb == "pull" and new and scenario == "pull-offline":
    print("synthetic registry refusal", file=sys.stderr)
    raise SystemExit(94)
if verb == "up":
    (root / "running").write_text(identifier)
    if new and scenario == "restore":
        (root / "migration").write_text("migrate fixture | DEV_MIGRATION_STARTED=" + identifier)
elif verb == "down":
    (root / "running").unlink(missing_ok=True)
    (root / "migration").unlink(missing_ok=True)
elif verb == "ps":
    def row(*values):
        return "  ".join(str(value).ljust(width) for value, width in zip(values, (32, 110, 10, 32, 10, 15, 5)))
    print(row("NAME", "IMAGE", "COMMAND", "SERVICE", "CREATED", "STATUS", "PORTS"))
    for name, service in model["services"].items():
        if name != "migrate":
            status = "Exited (0)" if name == "dev-assets" else "Up"
            print(row(name, service["image"], "node", name, "-", status, ""))
elif verb == "logs" and (root / "migration").exists():
    print((root / "migration").read_text())
elif verb == "exec" and new and scenario in ("bad-health", "restore"):
    raise SystemExit(93)
elif verb == "prune-assets":
    journal = root / "state" / identifier / "container-install.json"
    if json.loads(journal.read_bytes())["phase"] != "healthy":
        raise SystemExit(96)
    model["name"] = "wasalx-dev"
    model["volumes"]["dev-assets"]["name"] = "wasalx-dev_dev-assets"
    job = subprocess.check_output(
        [REAL_NODE_PATH, STACK_HELPER_PATH, "asset-prune-model"],
        input=json.dumps({"model": model, "currentKey": args[1], "previousKey": args[2]}),
        text=True,
    )
    service = json.loads(job)["services"]["dev-assets"]
    subprocess.run(
        [REAL_NODE_PATH, *service["entrypoint"][1:], *service["command"]],
        cwd=root / "dev-assets",
        check=True,
    )
"""


def write_json(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")


class ContainerInstallerFixture:
    install_timeout = 30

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
        portal = "https://dev.example.test:24100"
        identity = "https://dev.example.test:24101"
        env.write_text(
            "PORTAL_PORT=24100\nIDENTITY_PORT=24101\nWASALX_DEV_POSTGRES_PORT=25432\n"
            "WASALX_DEV_KEYCLOAK_POSTGRES_PORT=25433\nWASALX_DEV_ZAMMAD_POSTGRES_PORT=25434\n"
            "WASALX_ADMIN_PASSWORD='synthetic # value'\nWASALX_FULL_KEYCLOAK_DB_PASSWORD=synthetic\n"
            "WASALX_FULL_ZAMMAD_DB_PASSWORD=synthetic\nWASALX_DEV_CGROUP_PARENT=sandbox.slice\n"
            "WASALX_DEV_KEYCLOAK_BOOTSTRAP_URL=http://keycloak:8080\n"
            f"WASALX_DEV_REVIEW_IDENTITY_ORIGIN={identity}\n"
            "WASALX_DEV_REVIEW_ORIGIN_SUFFIX=.example.test\n"
            f"WASALX_DEV_REVIEW_PORTAL_PUBLIC_ORIGIN={portal}\n"
            "WASALX_DEV_REVIEW_PORTAL_COOKIE_SECURE=true\n"
            "WASALX_DEV_REVIEW_VINEXT_TRUSTED_HOSTS=dev.example.test:24100\n"
            f"WASALX_DEV_REVIEW_OIDC_ISSUER={identity}/realms/wasalx\n"
            f"WASALX_DEV_REVIEW_OIDC_AUTHORIZATION_ENDPOINT={identity}/realms/wasalx/protocol/openid-connect/auth\n"
            f"WASALX_DEV_REVIEW_OIDC_REDIRECT_URI={portal}/auth/callback\n"
            f"WASALX_DEV_REVIEW_OIDC_INVITATION_REDIRECT_URI={portal}/invitations/callback\n"
            f"WASALX_DEV_REVIEW_PLATFORM_OPERATOR_OIDC_ISSUER={identity}/realms/wasalx-platform\n"
            f"WASALX_DEV_REVIEW_PLATFORM_OPERATOR_OIDC_AUTHORIZATION_ENDPOINT={identity}/realms/wasalx-platform/protocol/openid-connect/auth\n"
            f"WASALX_DEV_REVIEW_PLATFORM_OPERATOR_OIDC_REDIRECT_URI={portal}/platform/auth/callback\n"
        )
        lock = self.state / "install.lock"
        lock.touch(mode=0o600)
        wrapper = self.root / "compose-wrapper"
        self.config.touch(mode=0o600)
        write_json(
            self.config,
            {
                "project": "wasalx-dev",
                "project_dir": str(self.root),
                "state_dir": str(self.state),
                "compose_command": [str(wrapper)],
                "env_file": str(env),
                "lock_file": str(lock),
                "snapshot_dir": str(self.snapshots),
                "baseline_candidate": None,
            },
        )
        self.names = ("control-api", "portal")
        self.reference = "postgres@sha256:" + "9" * 64

    def write_commands(self, body, tools):
        wrapper = self.root / "compose-wrapper"
        wrapper.write_text(f"#!{sys.executable}\n" + body, encoding="utf-8")
        wrapper.chmod(0o700)
        for name in tools:
            (self.root / name).symlink_to(wrapper)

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

    def make_candidate(
        self,
        run,
        previous,
        *,
        pending=False,
        destructive=False,
        migration_env=None,
        asset_key=None,
        mount_key=None,
    ):
        work = self.state / f"work-{run}"
        work.mkdir(mode=0o700)
        source = work / "source"
        source.mkdir()
        release = source / "scripts/release"
        release.mkdir(parents=True)
        (release / "preflight-full-env.mjs").write_text("", encoding="utf-8")
        (source / "compose.yaml").write_text(f"# fixture model {run}\n")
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
        for name in self.names:
            digest, config = self.publication_digests(run, commit, name)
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
                "verifiedProvenance": sorted(
                    {row["digest"] for row in images.values()}
                ),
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
        offer_path = dest / "candidate.json"
        offer = json.loads(offer_path.read_bytes())
        compose = dest / "dev-compose.json"
        services = {
            name: {
                "image": self.reference,
                "cgroup_parent": "$"
                + "{WASALX_DEV_CGROUP_PARENT:?Required DEV setting}",
                "mem_limit": 1048576,
                "environment": {},
            }
            for name in (
                *self.names,
                "migrate",
                "postgres",
                "keycloak",
                "keycloak-postgresql",
                "zammad-postgresql",
            )
        }
        products = {
            "portal": "portal",
            "control-api": "control-api",
            "migrate": "control-api",
        }
        for name, product in products.items():
            services[name]["image"] = images[product]["pullReference"]
        if migration_env is not None:
            services["migrate"]["environment"] = migration_env
        services["control-api"]["depends_on"] = {
            "migrate": {"condition": "service_completed_successfully"}
        }
        volumes = {}
        if asset_key is not None:
            volumes["dev-assets"] = {}
            mount = {
                "type": "volume",
                "source": "dev-assets",
                "target": "/seed",
                "volume": {"nocopy": True},
            }
            services["dev-assets"] = {
                **services["postgres"],
                "entrypoint": ["node", "-e"],
                "command": ["seed fixture", asset_key, "fixture"],
                "volumes": [mount],
            }
            services["control-api"]["depends_on"]["dev-assets"] = {
                "condition": "service_completed_successfully"
            }
            services["control-api"]["volumes"] = [
                {
                    **mount,
                    "target": "/fixture",
                    "read_only": True,
                    "volume": {
                        "nocopy": True,
                        "subpath": f"{mount_key or asset_key}/fixture",
                    },
                }
            ]
        if run == 1:
            services["retired"] = services["postgres"]
        services, volumes = self.publication_model(run, services, volumes)
        payload = json.dumps(
            [[entry["file"], entry["sha256"]] for entry in entries],
            separators=(",", ":"),
        )
        write_json(
            compose,
            {
                "commit": commit,
                "tree": tree,
                "manifestDigest": offer["manifestDigest"],
                "model": {"services": services, "volumes": volumes},
                "products": products,
                "migrationDigest": hashlib.sha256(payload.encode()).hexdigest(),
            },
        )
        offer["publishedManifestDigest"] = offer["manifestDigest"]
        offer["composeDigest"] = (
            "sha256:" + hashlib.sha256(compose.read_bytes()).hexdigest()
        )
        write_json(offer_path, offer)
        if run == 1:
            write_json(
                self.root / "ledger",
                [{"name": entries[0]["file"], "checksum_sha256": entries[0]["sha256"]}],
            )
        return dest, commit

    def publication_digests(self, run, commit, name):
        digest = "sha256:" + hashlib.sha256(f"{commit}:{name}".encode()).hexdigest()
        return digest, "sha256:" + str(self.names.index(name) + 1) * 64

    def publication_model(self, run, services, volumes):
        return services, volumes

    def fixtures(
        self,
        *,
        pending=False,
        destructive=False,
        asset_keys=(None, None),
        mount_key=None,
    ):
        previous_key, current_key = asset_keys
        baseline, commit = self.make_candidate(1, "a" * 40, asset_key=previous_key)
        write_json(
            self.state / "last-good.json", {"commit": commit, "id": baseline.name}
        )
        self.expect("prepare", baseline, "PREPARED")
        shutil.rmtree(baseline / "source")
        work, _ = self.make_candidate(
            2,
            commit,
            pending=pending,
            destructive=destructive,
            asset_key=current_key,
            mount_key=mount_key,
        )
        self.expect("prepare", work, "PREPARED")
        return work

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
            check=False,
            env={
                **os.environ,
                "WASALX_DEV_CONTAINER_CONFIG": str(self.config),
                "PATH": str(self.root) + os.pathsep + os.environ["PATH"],
            },
            text=True,
            capture_output=True,
            timeout=self.install_timeout,
        )

    def expect(self, action, work, outcome, scenario="healthy"):
        result = self.invoke(action, work, scenario)
        self.assertEqual(
            (result.returncode, result.stdout.strip()),
            (0, "DEV_DEPLOY_" + outcome),
            result.stderr,
        )


class ContainerInstallerTest(ContainerInstallerFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.write_commands(
            FAKE.replace("REAL_NODE_PATH", repr(shutil.which("node"))).replace(
                "STACK_HELPER_PATH", repr(str(HERE / "container-stack.mjs"))
            ),
            ("pg_dump", "pg_restore", "psql", "node"),
        )

    def calls(self):
        return [
            json.loads(line) for line in (self.root / "calls").read_text().splitlines()
        ]

    def asset_sets(self, *keys):
        root = self.root / "dev-assets"
        root.mkdir()
        for key in keys:
            (root / key).mkdir()
            (root / key / "fixture").write_text(key)
        return root

    def test_prepare_accepts_distinct_https_hosts_on_default_port(self):
        env = self.root / "deploy/dev.env"
        env.write_text(
            env.read_text()
            .replace("dev.example.test:24100", "app.example.test")
            .replace("dev.example.test:24101", "identity.example.test")
        )
        work, _ = self.make_candidate(1, "a" * 40)
        self.expect("prepare", work, "PREPARED")

    def test_tick_lock_excludes_discovery_without_blocking_installer_verify(self):
        work = self.fixtures()
        self.expect("install", work, "HEALTHY")
        agent = run_path(str(HERE / "templates/dev-deploy.py"))
        baseline = self.root / "baseline"
        baseline.write_text(
            json.loads((work / "candidate.json").read_bytes())["commit"]
        )
        token = self.root / "token"
        token.write_text("fixture")
        argv = [
            "dev-deploy.py",
            "--driver",
            str(self.root / "compose-wrapper"),
            "--token-file",
            str(token),
            "--baseline-file",
            str(baseline),
        ]
        discovery = MagicMock(side_effect=AssertionError("overlapping tick ran"))
        self.addCleanup(os.umask, os.umask(0o077))
        with (
            (self.state / "tick.lock").open("a") as lock,
            patch.dict(agent["PULL"], {"GitHub": discovery}),
            patch.dict(os.environ, {"STATE_DIRECTORY": str(self.state)}),
            patch.object(sys, "argv", argv),
            redirect_stdout(io.StringIO()) as output,
        ):
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(agent["main"](), 0)
            discovery.assert_not_called()
            self.assertEqual(output.getvalue(), "")
            self.assertFalse(list((self.state / "records").glob("*.json")))
            self.expect("verify", work, "HEALTHY")

    def test_prepare_serializes_migration_environment_list_overrides(self):
        work, _ = self.make_candidate(
            1,
            "a" * 40,
            migration_env=["KEPT=example", "WASALX_DEV_MIGRATION_ATTEMPT"],
        )
        self.expect("prepare", work, "PREPARED")
        publication = json.loads((work / "dev-compose.json").read_bytes())
        prepared = json.loads((work / "compose.prepared.json").read_bytes())
        self.assertEqual(
            prepared["services"]["migrate"]["environment"],
            [
                "KEPT=example",
                f"WASALX_DEV_MIGRATION_ATTEMPT={work.name}",
                f"WASALX_DEV_MIGRATION_DIGEST={publication['migrationDigest']}",
            ],
        )

    def test_install_pin_health_and_keep_two_snapshots(self):
        work = self.fixtures()
        for revision in ("a", "b"):
            for service in ("postgres", "keycloak-postgresql", "zammad-postgresql"):
                dump = self.snapshots / f"{revision * 40}-1-1.{service}.dump"
                dump.write_bytes(revision.encode())
                os.utime(dump, (1, 1 if revision == "a" else 2))
        (self.snapshots / f"{work.name}.postgres.tmp").write_bytes(b"interrupted")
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
            len(list(self.snapshots.glob("*.dump"))),
            6,
        )
        self.assertFalse(list(self.snapshots.glob("*.tmp")))
        self.assertNotIn("retired", services)
        before = self.calls().count(["compose-wrapper", "up", "-d", "--wait"])
        self.expect("install", work, "HEALTHY")
        self.assertEqual(
            self.calls().count(["compose-wrapper", "up", "-d", "--wait"]), before
        )

    def test_compose_change_installs_and_recovers_older_model_without_its_source(self):
        previous, current, stale = (letter * 64 for letter in "abc")
        work = self.fixtures(asset_keys=(previous, current))
        assets = self.asset_sets(previous, current, stale)
        result = self.invoke("install", work, "bad-health")
        self.assertEqual((result.returncode, result.stdout), (1, ""), result.stderr)
        self.expect("recover", work, "RESTORED", "bad-health")
        self.assertTrue((self.root / "running").read_text().endswith("-1-1"))
        self.assertIn(
            "retired",
            json.loads((self.root / "deploy/compose.yaml").read_bytes())["services"],
        )
        self.assertEqual(
            {path.name for path in assets.iterdir()}, {previous, current, stale}
        )
        self.assertFalse(any(call[1] == "prune-assets" for call in self.calls()))

    def test_verified_cutover_prunes_only_superseded_asset_directories(self):
        previous, current, stale, symlink, regular = (letter * 64 for letter in "abcde")
        work = self.fixtures(asset_keys=(previous, current))
        write_json(self.state / "active.json", {"id": work.name})
        unknown = ("unexpected", "C" * 64, stale + ".tmp", stale + "\n")
        assets = self.asset_sets(previous, current, stale, *unknown)
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "fixture").write_text("outside")
        (assets / symlink).symlink_to(outside, target_is_directory=True)
        (assets / stale / "link").symlink_to(outside, target_is_directory=True)
        (assets / regular).write_text("regular file")

        result = self.invoke("install", work)
        self.assertEqual(
            (result.returncode, result.stdout.strip()),
            (0, "DEV_DEPLOY_HEALTHY"),
            result.stderr,
        )
        self.assertIn("removed=1 deferred=false", result.stderr)
        self.assertNotIn(str(self.root), result.stderr)
        self.assertEqual(
            {path.name for path in assets.iterdir()},
            {previous, current, symlink, regular, *unknown},
        )
        for key in (previous, current, *unknown):
            self.assertEqual((assets / key / "fixture").read_text(), key)
        self.assertEqual((outside / "fixture").read_text(), "outside")
        self.assertEqual((assets / regular).read_text(), "regular file")
        self.assertTrue((assets / symlink).is_symlink())

        self.expect("install", work, "HEALTHY")
        self.assertEqual(
            self.calls().count(["compose-wrapper", "prune-assets", current, previous]),
            1,
        )

    def test_cutover_keeps_assets_when_previous_key_is_missing(self):
        current, stale = (letter * 64 for letter in "bc")
        work = self.fixtures(asset_keys=(None, current))
        assets = self.asset_sets(current, stale)
        self.expect("install", work, "HEALTHY")
        self.assertFalse(any(call[1] == "prune-assets" for call in self.calls()))
        self.assertTrue((assets / stale / "fixture").is_file())

    def test_cutover_keeps_assets_when_current_key_disagrees_with_a_mount(self):
        previous, current, ambiguous = (letter * 64 for letter in "abc")
        work = self.fixtures(asset_keys=(previous, current), mount_key=ambiguous)
        assets = self.asset_sets(previous, current, ambiguous)
        self.expect("install", work, "HEALTHY")
        self.assertFalse(any(call[1] == "prune-assets" for call in self.calls()))
        self.assertTrue((assets / ambiguous / "fixture").is_file())

    def test_cutover_keeps_assets_when_another_candidate_is_active(self):
        previous, current, active = (letter * 64 for letter in "abc")
        work = self.fixtures(asset_keys=(previous, current))
        write_json(self.state / "active.json", {"id": "c" * 40 + "-3-1"})
        assets = self.asset_sets(previous, current, active)
        self.expect("install", work, "HEALTHY")
        self.assertFalse(any(call[1] == "prune-assets" for call in self.calls()))
        self.assertTrue((assets / active / "fixture").is_file())

    def test_missing_volume_directory_keeps_healthy_cutover_and_preserves_assets(self):
        previous, current, stale = (letter * 64 for letter in "abc")
        work = self.fixtures(asset_keys=(previous, current))
        assets = self.asset_sets(current, stale)
        result = self.invoke("install", work)
        self.assertEqual(
            (result.returncode, result.stdout.strip()),
            (0, "DEV_DEPLOY_HEALTHY"),
            result.stderr,
        )
        self.assertIn("DEV_ASSET_PRUNE_FAILED", result.stderr)
        self.assertTrue((assets / stale / "fixture").is_file())

    def test_migration_restore_precedes_previous_up(self):
        work = self.fixtures(pending=True)
        result = self.invoke("install", work, "restore")
        self.assertEqual((result.returncode, result.stdout), (1, ""), result.stderr)
        self.assertIn("Compose exec failed", result.stderr)
        self.expect("recover", work, "RESTORED", "restore")
        calls = self.calls()
        restore = next(
            i
            for i, call in enumerate(calls)
            if call[:2] == ["compose-wrapper", "pg-restore"]
        )
        self.assertIn(["compose-wrapper", "down"], calls[:restore])
        self.assertIn(["compose-wrapper", "up", "-d", "--wait"], calls[restore + 1 :])
        self.expect("recover", work, "RESTORED", "restore")
        self.assertEqual(
            sum(call[:2] == ["compose-wrapper", "pg-restore"] for call in self.calls()),
            3,
        )

    def test_recovery_replays_the_snapshot_set_after_the_second_restore_fails(self):
        work = self.fixtures(pending=True)
        result = self.invoke("install", work, "restore")
        self.assertEqual(result.returncode, 1, result.stderr)

        result = self.invoke("recover", work, "restore-interrupted")
        self.assertEqual((result.returncode, result.stdout), (1, ""), result.stderr)
        self.assertIn("Compose pg-restore failed", result.stderr)
        journal = work / "container-install.json"
        self.assertEqual(json.loads(journal.read_bytes())["phase"], "restore-databases")
        restored = self.root / "restored-databases"
        self.assertEqual(restored.read_text().splitlines(), ["wasalx"])
        self.assertEqual((self.root / "running").read_text(), "")

        self.expect("recover", work, "RESTORED")
        self.assertEqual(
            restored.read_text().splitlines(),
            ["wasalx", "wasalx", "keycloak", "zammad"],
        )
        self.assertEqual(json.loads(journal.read_bytes())["phase"], "restored")
        self.assertTrue((self.root / "running").read_text().endswith("-1-1"))

    def test_recovery_refuses_corrupted_snapshot_before_replacing_containers(self):
        work = self.fixtures(pending=True)
        result = self.invoke("install", work, "restore")
        self.assertEqual((result.returncode, result.stdout), (1, ""), result.stderr)
        self.assertIn("Compose exec failed", result.stderr)
        journal = work / "container-install.json"
        before = journal.read_bytes()
        self.assertEqual(json.loads(before)["phase"], "replacing")
        snapshot = self.snapshots / f"{work.name}.keycloak-postgresql.dump"
        snapshot.write_bytes(snapshot.read_bytes() + b"corruption")
        calls = len(self.calls())

        result = self.invoke("recover", work)
        self.assertEqual((result.returncode, result.stdout), (1, ""), result.stderr)
        self.assertIn("snapshot checksum mismatch", result.stderr)
        self.assertEqual(journal.read_bytes(), before)
        self.assertFalse((self.root / "restored-databases").exists())
        self.assertFalse(
            any(command[0] == "compose-wrapper" for command in self.calls()[calls:])
        )

    def test_destructive_admission_has_no_runtime_cutover(self):
        work = self.fixtures(pending=True, destructive=True)
        self.expect("install", work, "GATE_FAILED")
        self.assertFalse(any(call[1] in ("up", "down") for call in self.calls()))

    def test_infrastructure_failures_are_retryable_and_log_privately(self):
        work = self.fixtures()
        for scenario in ("pg-ledger-offline", "pull-offline"):
            self.expect("install", work, "RETRYABLE", scenario)
        self.assertFalse(any(call[1] in ("up", "down") for call in self.calls()))
        log = self.state / "installer.stderr.log"
        self.assertEqual(log.stat().st_mode & 0o077, 0)
        self.assertIn("synthetic registry refusal", log.read_text())

    def test_postgres_routes_scoped_compose_verbs_and_streams_binary_archives(self):
        module = run_path(str(HERE / "container-install.py"))
        driver = object.__new__(module["Installation"])
        driver.databases = {
            "postgres": {"database": "wasalx"},
            "keycloak-postgresql": {"database": "keycloak"},
            "zammad-postgresql": {"database": "zammad"},
        }
        driver.compose = MagicMock(return_value=b"ledger")
        driver.run = MagicMock()
        query_args = (
            "-XqwAt",
            "--dbname=wasalx",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            module["PG_QUERY"],
        )

        self.assertEqual(driver.postgres("postgres", "psql", *query_args), b"ledger")
        driver.compose.assert_called_once_with("pg-ledger", seconds=30)
        driver.run.assert_not_called()

        archive = b"\x89PGDMP\xff\xfe\x00\x80binary archive"
        output = io.BytesIO()
        driver.compose.reset_mock()
        driver.compose.side_effect = lambda *args, **kwargs: (
            kwargs["output"].write(archive)
            if args[0] == "pg-dump"
            else self.assertEqual(kwargs["source"].read(), archive)
        )
        driver.postgres(
            "keycloak-postgresql",
            "pg_dump",
            "-Fc",
            "-w",
            "--dbname=keycloak",
            output=output,
            seconds=1200,
        )
        driver.compose.assert_called_once_with(
            "pg-dump", "keycloak-postgresql", seconds=1200, output=output
        )
        self.assertEqual(output.getvalue(), archive)
        driver.run.assert_not_called()

        source = io.BytesIO(archive)
        driver.compose.reset_mock()
        driver.postgres(
            "zammad-postgresql",
            "pg_restore",
            "--clean",
            "--if-exists",
            "--create",
            "--exit-on-error",
            "-w",
            "--dbname=postgres",
            source=source,
            seconds=1200,
        )
        driver.compose.assert_called_once_with(
            "pg-restore", "zammad-postgresql", seconds=1200, source=source
        )
        driver.run.assert_not_called()

    def test_pg_restore_list_runs_offline_without_compose(self):
        module = run_path(str(HERE / "container-install.py"))
        driver = object.__new__(module["Installation"])
        driver.databases = {"postgres": {"database": "wasalx"}}
        driver.compose = MagicMock()
        driver.run = MagicMock(return_value=b"")
        source = io.BytesIO(b"archive")

        driver.postgres("postgres", "pg_restore", "--list", source=source)

        driver.run.assert_called_once_with(
            ["pg_restore", "--list"], "pg_restore", seconds=30, source=source
        )
        driver.compose.assert_not_called()

    def test_postgres_refuses_unrecognized_invocations(self):
        module = run_path(str(HERE / "container-install.py"))
        driver = object.__new__(module["Installation"])
        driver.databases = {"postgres": {"database": "wasalx"}}
        driver.compose = MagicMock()
        driver.run = MagicMock()

        with self.assertRaisesRegex(module["Refusal"], "unsupported PostgreSQL"):
            driver.postgres("postgres", "psql", "-c", "SELECT 1")
        driver.compose.assert_not_called()
        driver.run.assert_not_called()

    def test_wrong_issuer_cannot_report_healthy(self):
        work = self.fixtures()
        result = self.invoke("install", work, "wrong-issuer")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertIn("verify-sign-in failed", result.stderr)

    def test_process_timeout_sends_term_before_kill(self):
        module = run_path(str(HERE / "container-install.py"))
        driver = object.__new__(module["Installation"])
        driver.config = {"project_dir": self.root}
        driver.log = self.state / "timeout.log"
        driver.env = {}
        driver.lock = 10
        child = MagicMock()
        child.pid = 123
        child.communicate.side_effect = [
            subprocess.TimeoutExpired("fixture", 1),
            subprocess.TimeoutExpired("fixture", 10),
            (b"", None),
        ]
        with (
            patch.object(subprocess, "Popen") as start,
            patch.object(os, "killpg") as kill,
        ):
            start.return_value.__enter__.return_value = child
            with self.assertRaisesRegex(module["Refusal"], "fixture failed"):
                driver.run(["fixture"], "fixture", seconds=1)
        self.assertEqual(
            kill.call_args_list, [call(123, signal.SIGTERM), call(123, signal.SIGKILL)]
        )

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


class ContainerRollbackHarnessTest(unittest.TestCase):
    """Check the nightly rollback proof's fixture wrapper without a Docker daemon."""

    def setUp(self):
        self.harness = run_path(str(HERE / "test-container-rollback.py"))
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def test_docker_failure_reports_the_compose_verb_and_daemon_error(self):
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        fake = bin_dir / "docker"
        fake.write_text("#!/bin/sh\necho 'synthetic daemon refusal' >&2\nexit 3\n")
        fake.chmod(0o700)
        with (
            patch.dict(
                os.environ, {"PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}"}
            ),
            self.assertRaisesRegex(
                RuntimeError, r"^docker compose up exited 3: synthetic daemon refusal$"
            ),
        ):
            self.harness["compose"](self.root, "up", "-d", "--wait")

    def test_fixture_postgres_commands_use_container_authentication(self):
        fixture = self.harness["fixture_command"]
        (self.root / "deploy").mkdir()
        (self.root / "deploy/dev.env").write_text("fixture\n")
        write_json(self.root / "images.json", {})
        (self.root / "real-node").write_text(shutil.which("node"))
        services = [
            {
                "service": "postgres",
                "database": "wasalx",
                "user": "wasalx",
                "password": "synthetic",
            },
            {
                "service": "keycloak-postgresql",
                "database": "keycloak",
                "user": "keycloak",
                "password": "synthetic",
            },
            {
                "service": "zammad-postgresql",
                "database": "zammad",
                "user": "zammad",
                "password": "synthetic",
            },
        ]
        compose = MagicMock(return_value="ledger")
        stream = MagicMock()
        with (
            patch.dict(
                fixture.__globals__, {"compose": compose, "compose_stream": stream}
            ),
            patch.object(
                subprocess,
                "check_output",
                return_value=json.dumps(services),
            ),
            redirect_stdout(io.StringIO()),
        ):
            with patch.object(
                sys, "argv", [str(self.root / "compose-wrapper"), "pg-ledger"]
            ):
                fixture()
            ledger = compose.call_args.args[1:]
            self.assertEqual(ledger[:5], ("exec", "-T", "postgres", "/bin/sh", "-ec"))
            self.assertIn("set -eu", ledger[5])
            self.assertIn('-U "$POSTGRES_USER"', ledger[5])
            self.assertIn("POSTGRES_PASSWORD_FILE", ledger[5])
            self.assertIn("POSTGRES_PASSWORD", ledger[5])

            with patch.object(
                sys,
                "argv",
                [str(self.root / "compose-wrapper"), "pg-dump", "keycloak-postgresql"],
            ):
                fixture()
            dump = stream.call_args
            self.assertEqual(
                dump.args[1:6],
                ("exec", "-T", "keycloak-postgresql", "/bin/sh", "-ec"),
            )
            self.assertIn("set -eu", dump.args[6])
            self.assertIn('-U "$POSTGRES_USER"', dump.args[6])
            self.assertIn('--dbname="$POSTGRES_DB"', dump.args[6])
            self.assertIn("POSTGRES_PASSWORD_FILE", dump.args[6])
            self.assertIn("POSTGRES_PASSWORD", dump.args[6])
            self.assertIs(dump.kwargs["stdin"], subprocess.DEVNULL)

            with patch.object(
                sys,
                "argv",
                [str(self.root / "compose-wrapper"), "pg-restore", "zammad-postgresql"],
            ):
                fixture()
            restore = stream.call_args
            self.assertEqual(
                restore.args[1:6],
                ("exec", "-T", "zammad-postgresql", "/bin/sh", "-ec"),
            )
            self.assertIn("set -eu", restore.args[6])
            self.assertIn('-U "$POSTGRES_USER"', restore.args[6])
            self.assertIn("POSTGRES_PASSWORD_FILE", restore.args[6])
            self.assertIn("POSTGRES_PASSWORD", restore.args[6])
            self.assertIn("--dbname=postgres", restore.args[6])
            self.assertIs(restore.kwargs["stdout"], subprocess.DEVNULL)

    def test_ps_keeps_columns_when_a_pin_is_longer_than_its_routed_image(self):
        routed = "fixture@sha256:" + "1" * 64
        pinned = "ghcr.io/wasalx/control-api@sha256:" + "2" * 64
        model = {
            "services": {
                "control-api": {"image": pinned},
                "postgres": {"image": routed},
            }
        }
        (self.root / "deploy").mkdir()
        write_json(self.root / "deploy/compose.yaml", model)
        write_json(self.root / "images.json", {"postgres": routed, pinned: routed})
        widths = (30, len(routed) + 3, 34, 14, 17, 27)

        def row(*values):
            return (
                "".join(str(value).ljust(width) for value, width in zip(values, widths))
                + values[-1]
            )

        table = "\n".join(
            (
                row(
                    "NAME", "IMAGE", "COMMAND", "SERVICE", "CREATED", "STATUS", "PORTS"
                ),
                row(
                    "fixture-control-api-1",
                    routed,
                    '"/bin/sh -ec true"',
                    "control-api",
                    "9 seconds ago",
                    "Up 3 seconds",
                    "",
                ),
                row(
                    "fixture-postgres-1",
                    routed,
                    '"docker-entrypoint.sh postgres"',
                    "postgres",
                    "9 seconds ago",
                    "Up 8 seconds (healthy)",
                    "127.0.0.1:25432->5432/tcp",
                ),
            )
        )
        calls = []
        fixture = self.harness["fixture_command"]

        def compose(root, *args):
            calls.append(args)
            return table

        output = io.StringIO()
        with (
            patch.dict(fixture.__globals__, {"compose": compose}),
            patch.object(sys, "argv", [str(self.root / "compose-wrapper"), "ps"]),
            redirect_stdout(output),
        ):
            fixture()
        self.assertEqual(calls, [("ps", "--all", "--no-trunc")])
        verified = subprocess.run(
            [shutil.which("node"), HERE / "container-stack.mjs", "verify-stack"],
            input=json.dumps({"model": model, "output": output.getvalue()}),
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
        self.assertEqual(
            (verified.returncode, verified.stdout.strip()), (0, "true"), verified.stderr
        )

    def test_main_refuses_remote_docker_and_non_hosted_runners_before_docker(self):
        main = self.harness["main"]
        refused = MagicMock(side_effect=AssertionError("Docker must not be called"))
        hosted = {"GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted"}
        for environment, reason in (
            (
                {**hosted, "DOCKER_HOST": "tcp://192.0.2.1:2376"},
                "Remote Docker endpoints",
            ),
            ({**hosted, "DOCKER_CONTEXT": "remote"}, "Remote Docker endpoints"),
            (
                {"GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "self-hosted"},
                "hosted runner",
            ),
        ):
            with (
                self.subTest(environment=environment),
                patch.dict(os.environ, environment, clear=True),
                patch.dict(main.__globals__, {"docker": refused}),
                self.assertRaisesRegex(ValueError, reason),
            ):
                main(self.root)
        refused.assert_not_called()


if __name__ == "__main__":
    unittest.main()
