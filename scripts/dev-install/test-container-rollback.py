"""Prove container recovery on a disposable hosted runner with real PostgreSQL."""

import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from runpy import run_path

PROJECT = "wasalx-nightly-rollback"
PG_TOOLS = ("psql", "pg_dump", "pg_restore")


def docker(*args, verb=None):
    result = subprocess.run(
        ["docker", *args],
        stdin=subprocess.DEVNULL,
        text=True,
        capture_output=True,
        check=False,
        timeout=90,
    )
    if result.returncode:
        # Keep Docker's own error for the failure report.
        raise RuntimeError(
            f"docker {verb or args[0]} exited {result.returncode}: {result.stderr.strip()}"
        )
    return result.stdout.strip("\n")


def compose(root, *args):
    return docker(
        "compose",
        "--project-name",
        PROJECT,
        "--env-file",
        str(root / "deploy/dev.env"),
        "--file",
        str(root / "deploy/runtime.json"),
        *args,
        verb="compose " + args[0],
    )


def compose_stream(root, *args, stdin=None, stdout=None):
    result = subprocess.run(
        [
            "docker",
            "compose",
            "--project-name",
            PROJECT,
            "--env-file",
            str(root / "deploy/dev.env"),
            "--file",
            str(root / "deploy/runtime.json"),
            *args,
        ],
        stdin=sys.stdin.buffer if stdin is None else stdin,
        stdout=sys.stdout.buffer if stdout is None else stdout,
        stderr=subprocess.PIPE,
        check=False,
        timeout=1200,
    )
    if result.returncode:
        raise RuntimeError(
            f"docker compose {args[0]} exited {result.returncode}: "
            f"{result.stderr.decode(errors='replace').strip()}"
        )


def fixture_command():
    tool = Path(sys.argv[0])
    root = tool.parent
    args = sys.argv[1:]
    if tool.name == "node":
        # The application stand-ins do not serve a public OIDC endpoint.
        if len(args) > 1 and args[1] == "verify-sign-in":
            print("{}")
            return
        node = (root / "real-node").read_text()
        os.execv(node, [node, *args])
    routes = json.loads((root / "images.json").read_bytes())
    if args == ["pg-ledger"]:
        fixture = run_path(str(Path(__file__).with_name("container-install.py")))
        output = compose(
            root,
            "exec",
            "-T",
            "postgres",
            "/bin/sh",
            "-ec",
            "set -eu; "
            'if [ -n "${POSTGRES_PASSWORD_FILE:-}" ] && [ -r "$POSTGRES_PASSWORD_FILE" ]; '
            'then PGPASSWORD="$(cat "$POSTGRES_PASSWORD_FILE")"; export PGPASSWORD; '
            'elif [ -n "${POSTGRES_PASSWORD:-}" ]; '
            'then PGPASSWORD="$POSTGRES_PASSWORD"; export PGPASSWORD; fi; '
            'exec psql -XqwAt -U "$POSTGRES_USER" --dbname=wasalx '
            '-v ON_ERROR_STOP=1 -c "$1"',
            "--",
            fixture["PG_QUERY"],
        )
        print(output)
        return
    if len(args) == 2 and args[0] in ("pg-dump", "pg-restore"):
        services = json.loads(
            subprocess.check_output(
                [
                    (root / "real-node").read_text(),
                    Path(__file__).with_name("container-stack.mjs"),
                    "host-env",
                ],
                input=json.dumps({"envFile": str(root / "deploy/dev.env")}),
                text=True,
                timeout=15,
            )
        )
        databases = {row["service"]: row for row in services}
        service = args[1]
        if service not in databases:
            raise ValueError("Unexpected PostgreSQL service")
        auth = (
            "set -eu; "
            'if [ -n "${POSTGRES_PASSWORD_FILE:-}" ] && [ -r "$POSTGRES_PASSWORD_FILE" ]; '
            'then PGPASSWORD="$(cat "$POSTGRES_PASSWORD_FILE")"; export PGPASSWORD; '
            'elif [ -n "${POSTGRES_PASSWORD:-}" ]; '
            'then PGPASSWORD="$POSTGRES_PASSWORD"; export PGPASSWORD; fi; '
        )
        if args[0] == "pg-dump":
            compose_stream(
                root,
                "exec",
                "-T",
                service,
                "/bin/sh",
                "-ec",
                auth
                + 'exec pg_dump -Fc -w -U "$POSTGRES_USER" --dbname="$POSTGRES_DB"',
                stdin=subprocess.DEVNULL,
            )
        else:
            compose_stream(
                root,
                "exec",
                "-T",
                service,
                "/bin/sh",
                "-ec",
                auth + "exec pg_restore --clean --if-exists --create --exit-on-error "
                '-w -U "$POSTGRES_USER" --dbname=postgres',
                stdout=subprocess.DEVNULL,
            )
        return
    if tool.name in PG_TOOLS:
        # Keep the client at the pinned server major and stream archives unchanged.
        os.execvp(
            "docker",
            [
                "docker",
                "run",
                "--rm",
                "-i",
                "--network",
                "host",
                "--pull",
                "never",
                *[
                    part
                    for key in (
                        "PGHOST",
                        "PGPORT",
                        "PGUSER",
                        "PGPASSWORD",
                        "PGCONNECT_TIMEOUT",
                    )
                    for part in ("--env", key)
                ],
                "--entrypoint",
                tool.name,
                routes["postgres"],
                *args,
            ],
        )
    model = json.loads((root / "deploy/compose.yaml").read_bytes())
    declared = {name: row["image"] for name, row in model["services"].items()}
    for row in model["services"].values():
        row["image"] = routes.get(row["image"], row["image"])
    (root / "deploy/runtime.json").write_text(json.dumps(model), encoding="utf-8")
    verb = args[0]
    if args == ["ps"]:
        header, *rows = compose(root, "ps", "--all", "--no-trunc").splitlines()
        image, command = (header.index(field) for field in ("IMAGE", "COMMAND"))
        service, created = (header.index(field) for field in ("SERVICE", "CREATED"))
        listed = [("IMAGE", header)]
        for row in rows:
            name = row[service:created].strip()
            pinned = declared[name]
            if row[image:command].strip() != routes.get(pinned, pinned):
                raise ValueError("Compose image disagrees with the fixture publication")
            listed.append((pinned, row))
        # A published pin can be longer than the routed reference Compose printed.
        width = max(command - image, *(len(pinned) + 3 for pinned, _ in listed))
        for pinned, row in listed:
            print(row[:image] + pinned.ljust(width) + row[command:])
    elif len(args) == 3 and verb == "exec" and args[2] == "health":
        compose(root, "exec", "-T", args[1], "test", "-f", "/tmp/healthy")
    elif args in (["config"], ["pull"], ["up", "-d", "--wait"], ["down"]):
        print(compose(root, *args))
    else:
        raise ValueError("Unexpected installer command")


def main(work):
    if os.environ.get("DOCKER_HOST") or os.environ.get("DOCKER_CONTEXT"):
        raise ValueError("Remote Docker endpoints are forbidden")
    if (os.environ.get("GITHUB_ACTIONS"), os.environ.get("RUNNER_ENVIRONMENT")) != (
        "true",
        "github-hosted",
    ) or docker("context", "show") != "default":
        raise ValueError(
            "Rollback proof requires the default Docker context on a hosted runner"
        )

    fixture = run_path(str(Path(__file__).with_name("test_container_install.py")))
    fixture_class = fixture["ContainerInstallerFixture"]
    write_json = fixture["write_json"]
    diagnostics = work / "diagnostics"
    (overlay,) = work.glob("held.env.*.registry.compose.json")
    services = json.loads(overlay.read_bytes())["services"]
    baseline, postgres = (services[name]["image"] for name in ("waha-gows", "postgres"))

    class ContainerRollbackProof(fixture_class, unittest.TestCase):
        install_timeout = 150

        def setUp(self):
            super().setUp()
            for resource in ("container", "volume", "network"):
                self.assertFalse(
                    docker(
                        resource,
                        "ls",
                        "--quiet",
                        "--filter",
                        f"label=com.docker.compose.project={PROJECT}",
                        *(("--all",) if resource == "container" else ()),
                    )
                )
            self.routes = {"postgres": postgres}
            self.images = {}
            for reference in (baseline, postgres):
                self.assertRegex(
                    reference,
                    r"^127\.0\.0\.1:[0-9]+/staged/[0-9a-f]{64}@sha256:[0-9a-f]{64}$",
                )
                docker("pull", "--platform", "linux/amd64", reference)
                (image,) = json.loads(docker("image", "inspect", reference))
                self.assertIn(reference, image["RepoDigests"])
                self.images[reference] = image["Id"]
            self.assertNotEqual(self.images[baseline], self.images[postgres])
            node = shutil.which("node")
            self.assertIsNotNone(node, "Node.js is required")
            self.write_commands(
                f"from runpy import run_path\nrun_path({str(Path(__file__).resolve())!r})['fixture_command']()\n",
                (*PG_TOOLS, "node"),
            )
            (self.root / "real-node").write_text(node, encoding="utf-8")
            databases = subprocess.check_output(
                [node, Path(__file__).with_name("container-stack.mjs"), "host-env"],
                input=json.dumps({"envFile": str(self.root / "deploy/dev.env")}),
                text=True,
                timeout=15,
            )
            self.databases = {row["service"]: row for row in json.loads(databases)}
            self.assertEqual(
                set(self.databases),
                {"postgres", "keycloak-postgresql", "zammad-postgresql"},
            )
            self.addCleanup(self.remove_stack)

        def invoke(self, action, work, scenario="healthy"):
            # Start a fresh installer log so a failure reports only this call.
            (self.state / "installer.stderr.log").unlink(missing_ok=True)
            return super().invoke(action, work, scenario)

        def installer_failure(self, result):
            log = self.state / "installer.stderr.log"
            detail = log.read_text(errors="replace") if log.exists() else ""
            return f"{result.stderr}installer stderr log:\n{detail[-8000:]}"

        def expect(self, action, work, outcome, scenario="healthy"):
            result = self.invoke(action, work, scenario)
            self.assertEqual(
                (result.returncode, result.stdout.strip()),
                (0, "DEV_DEPLOY_" + outcome),
                self.installer_failure(result),
            )

        def remove_stack(self):
            if (self.root / "deploy/runtime.json").exists():
                compose(self.root, "down", "--volumes", "--remove-orphans")

        def publication_digests(self, run, commit, name):
            reference = baseline if run == 1 else postgres
            digest = reference.rsplit("@", 1)[1]
            self.routes[f"ghcr.io/wasalx/{name}@{digest}"] = reference
            write_json(self.root / "images.json", self.routes)
            return digest, self.images[reference]

        def publication_model(self, run, services, volumes):
            services.pop("retired", None)
            for name, row in services.items():
                row["mem_limit"] = 256 * 1024**2
                row["init"] = True
                if name in self.databases:
                    db = self.databases[name]
                    volumes[name] = {}
                    row.update(
                        image=postgres,
                        init=False,
                        environment={
                            "POSTGRES_USER": db["user"],
                            "POSTGRES_DB": db["database"],
                            "POSTGRES_PASSWORD": db["password"],
                        },
                        ports=[
                            {
                                "host_ip": "127.0.0.1",
                                "published": db["port"],
                                "target": 5432,
                            }
                        ],
                        volumes=[
                            {
                                "type": "volume",
                                "source": name,
                                "target": "/var/lib/postgresql/data",
                            }
                        ],
                        healthcheck={
                            "test": [
                                "CMD-SHELL",
                                'test "$$(cat /proc/1/comm)" = postgres && pg_isready -q -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"',
                            ],
                            "interval": "1s",
                            "timeout": "3s",
                            "retries": 30,
                        },
                    )
                elif name in ("portal", "control-api", "keycloak"):
                    healthy = run == 1 or name != "portal"
                    if name == "keycloak":
                        row["image"] = postgres
                    row.update(
                        entrypoint=["/bin/sh", "-ec"],
                        command=[
                            ("touch /tmp/healthy; " if healthy else "")
                            + "exec tail -f /dev/null",
                        ],
                    )
            migration = services["migrate"]
            migration["entrypoint"] = ["/bin/sh", "-ec"]
            migration["command"] = ["true"]
            if run == 2:
                migration["depends_on"] = {
                    name: {"condition": "service_healthy"} for name in self.databases
                }
                # Candidate startup overwrites every database before its portal
                # health-refusal. The baseline's one-shot has no marker writes.
                migration["command"] = [
                    "\n".join(
                        f'PGPASSWORD="$$PASSWORD_{index}" psql -h {name} -U {db["user"]} -d {db["database"]} '
                        "-Xq -v ON_ERROR_STOP=1 -c \"UPDATE rollback_markers SET marker = 'candidate'\""
                        for index, (name, db) in enumerate(self.databases.items())
                    )
                ]
                migration["environment"] = {
                    f"PASSWORD_{index}": row["password"]
                    for index, row in enumerate(self.databases.values())
                }
            return services, volumes

        def sql(self, name, command):
            db = self.databases[name]
            return compose(
                self.root,
                "exec",
                "-T",
                name,
                "psql",
                "-XqAt",
                "-v",
                "ON_ERROR_STOP=1",
                "-U",
                db["user"],
                "-d",
                db["database"],
                "-c",
                command,
            )

        def assert_markers(self, expected):
            for name in self.databases:
                self.assertEqual(
                    self.sql(
                        name, "SELECT marker FROM rollback_markers ORDER BY marker"
                    ),
                    expected,
                    name,
                )

        def assert_running_digests(self, candidate):
            model = json.loads((candidate / "compose.prepared.json").read_bytes())
            ids = compose(
                self.root, "ps", "--status", "running", "--quiet"
            ).splitlines()
            self.assertEqual(len(ids), len(model["services"]) - 1)
            digests = {}
            for row in json.loads(docker("inspect", *ids)):
                labels = row["Config"]["Labels"]
                self.assertEqual(labels["com.docker.compose.project"], PROJECT)
                self.assertTrue(row["State"]["Running"])
                name = labels["com.docker.compose.service"]
                pinned = model["services"][name]["image"]
                source = self.routes.get(pinned, pinned)
                self.assertEqual(row["Config"]["Image"], source, name)
                self.assertEqual(row["Image"], self.images[source], name)
                digests[name] = source.rsplit("@", 1)[1]
            self.assertEqual(set(digests), set(model["services"]) - {"migrate"})
            return digests

        def test_failed_candidate_restores_databases_and_images(self):
            previous, commit = self.make_candidate(1, "a" * 40)
            self.expect("prepare", previous, "PREPARED")
            write_json(
                self.state / "last-good.json", {"commit": commit, "id": previous.name}
            )
            shutil.copyfile(
                previous / "compose.prepared.json", self.root / "deploy/compose.yaml"
            )
            docker_wrapper = self.root / "compose-wrapper"
            started = subprocess.run(
                [docker_wrapper, "up", "-d", "--wait"],
                capture_output=True,
                text=True,
                check=False,
                timeout=90,
            )
            self.assertEqual(started.returncode, 0, started.stderr)
            for name in self.databases:
                self.sql(
                    name,
                    "CREATE TABLE rollback_markers (marker text PRIMARY KEY); "
                    "INSERT INTO rollback_markers VALUES ('baseline')",
                )
            (ledger,) = json.loads((self.root / "ledger").read_bytes())
            self.sql(
                "postgres",
                "CREATE TABLE wasalx_schema_migrations "
                "(name text PRIMARY KEY, checksum_sha256 text NOT NULL); "
                f"INSERT INTO wasalx_schema_migrations VALUES ('{ledger['name']}', '{ledger['checksum_sha256']}')",
            )
            self.expect("verify", previous, "HEALTHY")
            self.assert_markers("baseline")
            baseline_digests = self.assert_running_digests(previous)

            current, _ = self.make_candidate(2, commit, pending=True)
            self.expect("prepare", current, "PREPARED")
            failed = self.invoke("install", current)
            self.assertEqual(
                (failed.returncode, failed.stdout, failed.stderr.strip()),
                (1, "", "DEV_CONTAINER_INSTALL_FAILED: Compose exec failed"),
                self.installer_failure(failed),
            )
            journal = current / "container-install.json"
            state = json.loads(journal.read_bytes())
            self.assertEqual(state["phase"], "replacing")
            self.assertEqual(set(state["snapshots"]), set(self.databases))
            self.assertNotEqual(self.assert_running_digests(current), baseline_digests)
            self.assert_markers("candidate")

            self.expect("recover", current, "RESTORED")
            self.assertEqual(json.loads(journal.read_bytes())["phase"], "restored")
            restored_digests = self.assert_running_digests(previous)
            self.assertEqual(restored_digests, baseline_digests)
            self.assert_markers("baseline")
            self.expect("verify", previous, "HEALTHY")
            write_json(
                diagnostics / "container-rollback.json",
                {
                    "status": "RESTORED",
                    "candidatePhase": "replacing",
                    "baselineDigests": baseline_digests,
                    "restoredDigests": restored_digests,
                    "databases": {
                        name: {"baselinePresent": True, "candidateAbsent": True}
                        for name in self.databases
                    },
                    "restoredHealth": "HEALTHY",
                },
            )

    result = unittest.TextTestRunner().run(
        unittest.defaultTestLoader.loadTestsFromTestCase(ContainerRollbackProof)
    )
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    os.umask(0o077)
    sys.exit(main(Path(sys.argv[1])))
