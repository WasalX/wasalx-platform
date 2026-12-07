#!/usr/bin/env python3
"""Exercise the report agent with fake GitHub and real receipt signatures."""

import argparse
import base64
from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
import fcntl
from hashlib import sha256
import importlib.util
import io
import json
import os
from pathlib import Path
from runpy import run_path
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch
import zipfile
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request
from urllib.response import addinfourl


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    "pull_agent", HERE / "templates/pull-agent.py"
)
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)
spec = importlib.util.spec_from_file_location("render", HERE / "render.py")
render = importlib.util.module_from_spec(spec)
spec.loader.exec_module(render)
spec = importlib.util.spec_from_file_location(
    "bundle_stager", HERE.parent / "release/installer-hosted-bundles.py"
)
stager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stager)
COMMIT, TREE, TAG, MOVED = "1" * 40, "2" * 40, "v1.2.3-rc.1", "4" * 40
COMPOSE_DIGEST = "sha256:" + "ab" * 32
COMPOSE_REF = f"postgres@{COMPOSE_DIGEST}"
PRODUCT_DIGEST = "sha256:" + "6" * 64
CATALOG = json.loads((HERE.parents[1] / "release/installer-images.json").read_bytes())
PUBLISHER = f"https://github.com/{agent.REPO}/.github/workflows/branch-image.yml@refs/heads/main"
IMAGES = {
    image["id"]: {
        "image": image["id"],
        "commit": COMMIT,
        "tree": TREE,
        "platform": "linux/amd64",
        "verified": True,
        "status": "published",
        "digest": PRODUCT_DIGEST,
        "configDigest": PRODUCT_DIGEST,
        "inspection": {"configDigest": PRODUCT_DIGEST},
        "workflow": PUBLISHER,
        "pullReference": f"{agent.PRODUCT_PREFIX}{image['id']}@{PRODUCT_DIGEST}",
    }
    for image in CATALOG["images"]
}
PRODUCT_REFS = [image["pullReference"] for image in IMAGES.values()]
RAW = json.dumps(
    {
        "schemaVersion": 1,
        "repository": agent.REPO,
        "platform": "linux/amd64",
        "commit": COMMIT,
        "tree": TREE,
        "publicationComplete": True,
        "pending": {},
        "images": IMAGES,
        "verifiedProvenance": [PRODUCT_DIGEST],
    }
).encode()
DIGEST = "sha256:" + sha256(RAW).hexdigest()
RELEASE_AUTHOR = {"login": "github-actions[bot]", "type": "Bot"}


def provision_fixture_guest_tools(identity, directory, node):
    tools = directory / "guest-tools"
    packet = directory / "guest-tools-packet"
    render.render_guest_tools(identity, packet)
    _, body = (packet / "cloud-config.yaml").read_text().split("\n", 1)
    for entry in json.loads(body)["write_files"]:
        path = Path(entry["path"])
        if not path.is_relative_to(render.GUEST_TOOLS):
            continue
        target = tools / path.relative_to(render.GUEST_TOOLS)
        target.parent.mkdir(parents=True, exist_ok=True)
        content = entry["content"]
        if path.name == "env-snapshot":
            content = content.replace(
                "/var/lib/wasalx-dev-environments", str(directory / "snapshots")
            ).replace(
                "/usr/local/bin:/usr/bin:/bin", f"{Path(node).parent}:/usr/bin:/bin"
            )
        if path.name == "validate":
            content = content.replace(str(render.GUEST_TOOLS), shlex.quote(str(tools)))
        target.write_text(content)
        target.chmod(int(entry["permissions"], 8))
    return tools


class MainDeploymentTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.state = Path(self.scratch.name)
        self.module = run_path(str(HERE / "templates/dev-deploy.py"))
        self.run = {
            "id": 12,
            "run_attempt": 3,
            "run_number": 11,
            "status": "completed",
            "conclusion": "success",
            "event": "push",
            "head_branch": "main",
            "head_sha": COMMIT,
            "head_repository": {"full_name": agent.REPO},
            "path": ".github/workflows/ci.yml",
        }
        self.pushes = [
            dict(self.run, event="pull_request", run_number=13),
            dict(self.run, head_sha=MOVED, run_number=10),
            self.run,
        ]
        self.tier3 = dict(self.run, id=20, run_attempt=2, event="schedule")
        self.qualifications = {COMMIT: [self.tier3]}
        self.direction = {"status": "ahead", "base_commit": {"sha": MOVED}}
        self.tier3_jobs = [
            {
                "name": name,
                "head_sha": COMMIT,
                "status": "completed",
                "conclusion": "success",
            }
            for name in ("ci-gate", "code-scanning-gate")
        ]
        self.api = Mock()
        self.api.json.side_effect = self.api_result
        self.subject = self.module["Deployment"](
            self.api,
            self.state,
            "/fixture/driver",
            "fixture-token",
            MOVED,
            clock=lambda: "2000-01-01T00:00:00Z",
        )
        self.identifier = f"{COMMIT}-12-3"
        self.receipt = self.state / "records" / f"{self.identifier}.json"

    def api_result(self, path):
        if path.startswith("/actions/workflows/ci.yml/runs?"):
            filters = dict(part.split("=", 1) for part in path.split("?")[1].split("&"))
            self.assertEqual(filters["branch"], "main")
            self.assertEqual(filters["status"], "success")
            commit, event = filters.get("head_sha"), filters.get("event")
            if event == "push":
                runs = [
                    run for run in self.pushes if not commit or run["head_sha"] == commit
                ]
            else:
                runs = [
                    run
                    for rows in self.qualifications.values()
                    for run in rows
                    if (not commit or run["head_sha"] == commit)
                    and (not event or run["event"] == event)
                ]
            return {
                "workflow_runs": sorted(
                    runs, key=lambda run: run["run_number"], reverse=True
                )[: int(filters["per_page"])]
            }
        if path == "/actions/runs/20/attempts/2/jobs?per_page=100":
            return {"jobs": self.tier3_jobs, "total_count": len(self.tier3_jobs)}
        if path.startswith(f"/compare/{MOVED}...{COMMIT}"):
            return self.direction
        if path.startswith(f"/compare/{COMMIT}...main"):
            return {
                "status": "ahead",
                "base_commit": {"sha": COMMIT, "commit": {"tree": {"sha": TREE}}},
            }
        if path == f"/actions/runs/12/attempts/{self.run['run_attempt']}/jobs?per_page=100":
            return {
                "jobs": [
                    {
                        "name": "publish / Image digest manifest",
                        "head_sha": COMMIT,
                        "conclusion": "success",
                    }
                ]
            }
        self.fail(f"unexpected API route: {path}")

    def tick(self, responses, *, gate_ok=True):
        scope = self.subject.tick.__globals__
        verify = Mock(return_value=PRODUCT_REFS)
        if not gate_ok:
            verify.side_effect = ValueError("unverified")
        with (
            patch.dict(
                scope,
                {"fetch_manifest": Mock(return_value=RAW), "verify_manifest": verify},
            ),
            patch.object(self.subject, "invoke", side_effect=responses) as install,
            redirect_stdout(io.StringIO()),
        ):
            self.subject.tick()
        return install

    def test_tier3_discovery_reaches_qualified_commit_beyond_five_newer_pushes(self):
        self.pushes.extend(
            dict(self.run, head_sha=f"{number:040x}", run_number=number)
            for number in range(14, 21)
        )
        install = self.tick([self.module["PREPARED"], b"DEV_DEPLOY_HEALTHY"])
        self.assertEqual(
            [call.args[0] for call in install.call_args_list], ["prepare", "install"]
        )
        self.assertEqual(json.loads(self.subject.good.read_bytes())["commit"], COMMIT)
        publication_queries = [
            call.args[0]
            for call in self.api.json.call_args_list
            if "event=push" in call.args[0]
        ]
        self.assertEqual(len(publication_queries), 1)
        self.assertIn(f"head_sha={COMMIT}", publication_queries[0])

    def test_push_only_tip_and_qualification_on_baseline_hold_last_good(self):
        self.qualifications = {MOVED: [dict(self.tier3, head_sha=MOVED)]}
        last_good = {"commit": MOVED}
        self.module["record"](self.subject.good, last_good)
        self.assertIsNone(self.module["latest"](self.api, MOVED))
        self.tick([]).assert_not_called()
        self.assertEqual(json.loads(self.subject.good.read_bytes()), last_good)
        self.assertEqual(list(self.subject.records.iterdir()), [])
        self.assertFalse(self.subject.active.exists())

    def test_at_or_behind_baseline_never_queries_jobs_or_push_publications(self):
        self.tier3["run_number"] = 13
        self.qualifications[MOVED] = [dict(self.tier3, head_sha=MOVED, run_number=12)]
        self.direction.update(status="behind", base_commit={"sha": COMMIT})
        latest = self.module["latest"]
        self.assertIsNone(latest(self.api, MOVED))
        queries = [call.args[0] for call in self.api.json.call_args_list]
        self.assertEqual(len(queries), 3)
        self.assertIn(f"/compare/{MOVED}...{COMMIT}?per_page=1", queries)
        self.assertFalse(
            any("/jobs?" in query or "event=push" in query for query in queries)
        )

    def test_maintenance_attempt_does_not_hide_the_full_run_for_the_same_commit(self):
        maintenance = dict(self.tier3, event="workflow_dispatch", id=21, run_number=12)
        api = Mock()
        api.json.side_effect = [
            {"workflow_runs": [self.tier3]},
            {"workflow_runs": [maintenance]},
            self.direction,
            {"jobs": [], "total_count": 0},
            {"jobs": self.tier3_jobs, "total_count": len(self.tier3_jobs)},
            {"workflow_runs": [self.run]},
        ]
        self.assertEqual(self.module["latest"](api, MOVED), (COMMIT, self.run))
        queries = [call.args[0] for call in api.json.call_args_list]
        self.assertEqual(len(queries), 6)
        self.assertEqual(queries[2], f"/compare/{MOVED}...{COMMIT}?per_page=1")
        self.assertEqual(queries[3:5], [
            "/actions/runs/21/attempts/2/jobs?per_page=100",
            "/actions/runs/20/attempts/2/jobs?per_page=100",
        ])

    def test_tier3_qualification_without_a_main_push_publication_holds(self):
        self.pushes.remove(self.run)
        self.assertIsNone(self.module["latest"](self.api, MOVED))
        self.tick([]).assert_not_called()
        self.assertFalse(self.subject.good.exists())

    def test_tier3_requires_both_successful_exact_sha_jobs_in_one_attempt(self):
        first, second = self.tier3_jobs
        for jobs in (
            [second],
            [dict(first, conclusion="skipped"), second],
            [first, dict(second, head_sha=MOVED)],
            [first, dict(second, status="in_progress")],
            [first, dict(second, conclusion="failure")],
            [first, second, second],
        ):
            with self.subTest(jobs=jobs):
                self.tier3_jobs = jobs
                self.tier3["event"] = "workflow_dispatch"
                self.tick([]).assert_not_called()
                self.assertFalse(self.subject.good.exists())
        self.tier3_jobs = [first, second]
        install = self.tick([self.module["PREPARED"], b"DEV_DEPLOY_HEALTHY"])
        self.assertEqual(install.call_count, 2)
        self.assertEqual(json.loads(self.subject.good.read_bytes())["commit"], COMMIT)

    def test_tier3_checks_all_job_pages_for_the_attempt(self):
        path = "/actions/runs/20/attempts/2/jobs?per_page=100"
        ci_gate, scanning_gate = self.tier3_jobs
        unrelated = [{"name": f"suite-{index}"} for index in range(99)]
        first_page = {"jobs": [*unrelated, ci_gate], "total_count": 101}
        for second_page, qualifies in (
            ({"jobs": [scanning_gate], "total_count": 101}, True),
            ({"jobs": [], "total_count": 101}, False),
        ):
            with self.subTest(qualifies=qualifies):
                api = Mock()
                api.json.side_effect = [
                    {"workflow_runs": [self.tier3]},
                    {"workflow_runs": []},
                    first_page,
                    second_page,
                ]
                qualify = self.module["qualified_tier3_run"]
                if qualifies:
                    self.assertEqual(qualify(api, COMMIT), self.tier3)
                else:
                    with self.assertRaises(self.module["PULL"]["Pending"]):
                        qualify(api, COMMIT)
                api.json.assert_called_with(f"{path}&page=2")
                queries = [call.args[0] for call in api.json.call_args_list[:2]]
                for query, event in zip(
                    queries, ("schedule", "workflow_dispatch"), strict=True
                ):
                    self.assertIn(f"event={event}", query)
                    self.assertIn(f"head_sha={COMMIT}", query)

    def test_success_records_exact_images_and_does_not_redeploy(self):
        self.assertEqual(
            [
                call.args[0]
                for call in self.tick(
                    [self.module["PREPARED"], b"DEV_DEPLOY_HEALTHY"]
                ).call_args_list
            ],
            ["prepare", "install"],
        )
        data = json.loads(self.receipt.read_bytes())
        self.assertEqual(data["result"], "DEPLOYED")
        self.assertEqual(data["images"], PRODUCT_REFS)
        self.assertEqual(data["manifestDigest"], DIGEST)
        self.assertEqual(
            json.loads(self.subject.good.read_bytes()),
            {"commit": COMMIT, "id": self.identifier},
        )
        self.assertFalse(self.subject.active.exists())
        self.tick([]).assert_not_called()

    def test_retryable_failure_leaves_publication_eligible(self):
        self.tick([self.module["PREPARED"], self.module["RETRYABLE"]])
        self.assertFalse(self.subject.active.exists())
        self.assertFalse(self.receipt.exists())
        self.assertFalse(self.subject.good.exists())
        self.tick([self.module["PREPARED"], b"DEV_DEPLOY_HEALTHY"])
        self.assertEqual(json.loads(self.receipt.read_bytes())["result"], "DEPLOYED")

    def test_persistent_pre_cutover_failure_records_a_terminal_receipt(self):
        for _ in range(2):
            self.tick([self.module["PREPARED"], self.module["RETRYABLE"]])
            self.assertFalse(self.receipt.exists())
        self.subject = self.module["Deployment"](
            self.api,
            self.state,
            self.subject.driver,
            self.subject.token,
            self.subject.baseline,
            clock=self.subject.clock,
        )
        self.tick([self.module["PREPARED"], self.module["RETRYABLE"]])
        data = json.loads(self.receipt.read_bytes())
        self.assertEqual(data["id"], self.identifier)
        self.assertEqual(data["result"], "DEPLOY_FAILED")
        self.assertFalse(self.subject.active.exists())
        self.assertFalse(self.subject.good.exists())
        self.tick([]).assert_not_called()

    def test_interrupted_retry_cleanup_keeps_the_publication_deployable(self):
        unlink = Path.unlink

        def interrupt_active_cleanup(path, *args, **kwargs):
            if path == self.subject.active:
                raise RuntimeError("interrupted before clearing active state")
            return unlink(path, *args, **kwargs)

        with (
            patch.object(Path, "unlink", interrupt_active_cleanup),
            self.assertRaisesRegex(RuntimeError, "interrupted before clearing"),
        ):
            self.tick([self.module["PREPARED"], self.module["RETRYABLE"]])
        self.assertTrue(self.subject.active.exists())
        self.subject = self.module["Deployment"](
            self.api,
            self.state,
            self.subject.driver,
            self.subject.token,
            self.subject.baseline,
            clock=self.subject.clock,
        )

        recovery = self.tick([b"DEV_DEPLOY_UNCHANGED"])
        self.assertFalse(self.receipt.exists(), "retry cleanup wrote a terminal receipt")
        recovery.assert_not_called()
        self.assertFalse(self.subject.active.exists())
        self.tick([self.module["PREPARED"], self.module["RETRYABLE"]])
        self.assertFalse(self.receipt.exists(), "resuming counted the same failure twice")
        self.tick([self.module["PREPARED"], b"DEV_DEPLOY_HEALTHY"])
        self.assertEqual(json.loads(self.receipt.read_bytes())["result"], "DEPLOYED")
        self.assertEqual(json.loads(self.subject.good.read_bytes())["id"], self.identifier)

    def test_interleaved_publication_attempts_keep_independent_retry_counts(self):
        retry = [self.module["PREPARED"], self.module["RETRYABLE"]]
        for _ in range(2):
            self.tick(retry)
        self.assertFalse(self.receipt.exists())

        with patch.dict(self.run, run_attempt=4):
            self.tick(retry)
        other_receipt = self.receipt.with_name(f"{COMMIT}-12-4.json")
        self.assertFalse(other_receipt.exists())

        self.tick(retry)
        self.assertTrue(self.receipt.is_file(), "interleaving reset the first retry count")
        self.assertEqual(json.loads(self.receipt.read_bytes())["result"], "DEPLOY_FAILED")
        self.assertFalse(other_receipt.exists())
        with patch.dict(self.run, run_attempt=4):
            self.tick(retry)
            self.assertFalse(other_receipt.exists())
            self.tick(retry)
        self.assertEqual(
            json.loads(other_receipt.read_bytes())["result"], "DEPLOY_FAILED"
        )

    def test_saved_single_publication_count_keeps_its_budget(self):
        self.module["record"](
            self.state / "retry.json", {"id": self.identifier, "attempts": 2}
        )
        self.tick([self.module["PREPARED"], self.module["RETRYABLE"]])
        self.assertEqual(json.loads(self.receipt.read_bytes())["result"], "DEPLOY_FAILED")

    def test_in_flight_retry_still_recovers_with_a_saved_failure_count(self):
        self.tick([self.module["PREPARED"], self.module["RETRYABLE"]])
        candidate = {"id": self.identifier, "commit": COMMIT, "previousCommit": MOVED}
        self.module["record"](self.subject.active, candidate)
        self.api.json.reset_mock()
        recovered = self.tick([b"DEV_DEPLOY_UNCHANGED"])
        recovered.assert_called_once_with("recover", candidate)
        self.api.json.assert_not_called()
        self.assertEqual(json.loads(self.receipt.read_bytes())["result"], "DEPLOY_FAILED")

    def test_real_environment_admission_controls_native_dispatch(self):
        node = shutil.which("node")
        self.assertIsNotNone(node)
        validator = HERE.parent.parent / render.ENV_VALIDATOR
        fields = json.loads(
            subprocess.check_output(
                [
                    node,
                    "--input-type=module",
                    "--eval",
                    "const mod = await import(process.argv[1]); "
                    "console.log(JSON.stringify(mod.fullEnvironmentCredentialNames));",
                    validator.as_uri(),
                ],
                stdin=subprocess.DEVNULL,
                timeout=10,
            )
        )
        settings = {key: f"fixture-{index}" for index, key in enumerate(fields)}
        settings.update(
            PUBLIC_WEBHOOK_BASE_URL="https://release.home.arpa",
            WASALX_FULL_INVITATION_EMAIL_PROVIDER_URL="https://release.home.arpa/mail",
            WASALX_FULL_INVITATION_EMAIL_FROM="sender" + "@" + "release.home.arpa",
            WASALX_FULL_KEYCLOAK_SMTP_FROM="identity" + "@" + "release.home.arpa",
            WASALX_FULL_QUALIFICATION_OWNER_EMAIL="owner" + "@" + "release.home.arpa",
            WASALX_FULL_KEYCLOAK_SMTP_PORT="587",
            DEV_SECRET_STORE_ENCRYPTION_KEY=base64.b64encode(b"x" * 32).decode(),
            WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST="[]",
            WASALX_KEYCLOAK_PASSWORD_RESET_ENABLED="false",
        )
        driver = run_path(str(HERE / "templates/native-driver.py"))
        driver_scope = driver["run"].__globals__
        agent_scope = self.subject.tick.__globals__
        config = self.state / "config"
        config.mkdir()
        dropin = config / "drive.conf"
        dropin.touch()
        (config / "host-identity.json").write_text(
            json.dumps(
                {
                    "GHCR_PULL_HOURS_UTC": [23, 15],
                    "ROOT_FLOOR_BYTES": 1,
                    "DEV_STEP_LOCK": "/fixture/lock",
                    "TOP": "/fixture/top.qcow2",
                    "TOP_DRIVE": "file=/fixture/top.qcow2,format=qcow2",
                    "DROPIN": str(dropin),
                    "LEASE_PREFIX": "fixture",
                }
            )
        )
        env_file = config / "dev.env"
        snapshots = config / "snapshots"
        step_record = config / "dev-step.run"
        identity = {"original_env": str(env_file)}
        tools = provision_fixture_guest_tools(
            identity | {"guest_user": "fixture"}, config, node
        )
        events = []
        probes = []

        def guest_shell(script):
            return 'sudo() { shift; "$@"; }\n' + script.replace(
                str(render.GUEST_TOOLS), shlex.quote(str(tools))
            )

        def guest_command(_identity, script):
            if f"{render.GUEST_TOOLS}/validate" in script:
                probes.append("validate")
            return subprocess.check_output(
                ["bash", "-c", guest_shell(script)],
                stdin=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=15,
                text=True,
            )

        def checkout(work, *_):
            source = work / "source"
            path = source / render.ENV_VALIDATOR
            path.parent.mkdir(parents=True)
            data = validator.read_bytes()
            if phase == "candidate":
                data = data.replace(
                    b"const invalid = new Set();",
                    b'const invalid = new Set(["D1_FIXTURE_REQUIRED"]);',
                )
                self.assertNotEqual(data, validator.read_bytes())
            path.write_bytes(data + b"\n// candidate validator fixture\n")
            digest = sha256(path.read_bytes()).hexdigest()
            installed = tools / "validators" / f"{digest}.mjs"
            if phase == "unprovisioned":
                self.assertFalse(installed.exists())
            else:
                installed.write_bytes(
                    b"// corrupt validator\n"
                    if phase == "corrupt"
                    else path.read_bytes()
                )
            events.append("checkout")
            return source

        def dispatch(args, work):
            host = work / "sealed/host"
            packet = json.loads((work / "sealed/guest/packet.json").read_bytes())
            run = packet["run"]
            snapshot = Path(run["env_snapshot"])
            remote = Mock(return_value=f"{run['env_sha256']}  {snapshot}\n")
            with patch.dict(driver_scope, {"guest_command": remote}):
                driver_scope["check_environment"](
                    packet, host / "preflight-full-env.mjs"
                )
            script = guest_shell(remote.call_args.args[1])
            write_settings(False, snapshot)
            source = (HERE / "templates/native-cycle.sh").read_text()
            check = (
                '/usr/bin/python3 -I -B "$STATE/native-driver.py" --check-environment'
            )
            self.assertEqual(source.count(check), 1)
            source = source.replace(check, "environment_check --check-environment")
            (host / "host.env").write_text(
                "LEASE_PREFIX=fixture\nENGINE_FREE=/bin/true\n"
                "ENGINE_RUN=20000101T000000Z\nINSTALL_SECONDS=60\n"
            )
            (host / "host-maintenance.py").write_text("print(60)\n")
            (host / "dev-step-lock.sh").write_text(
                'dev_step_flock() { touch "$STATE/flock-attempt"; }\n'
            )
            bin_dir = host / "bin"
            bin_dir.mkdir()
            launch = bin_dir / "systemd-run"
            launch.write_text('#!/bin/sh\ntouch "$FIXTURE_LEASE_TRACE"\n')
            launch.chmod(0o700)
            prelude = (
                "stat() { echo directory:0:700; }\n"
                "environment_check() {\n"
                f'  if (\n{script}\n  ) > /dev/null 2> "$STATE/validator-output"; then return; fi\n'
                "  echo DEV_DEPLOY_ENV_REFUSED\n"
                "  return 75\n"
                "}\n"
            )

            def run_cycle(program):
                return subprocess.run(
                    ["bash", "-c", prelude + program, "fixture", *map(str, args[2:])],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    timeout=15,
                    env=os.environ
                    | {
                        "PATH": f"{bin_dir}:{os.environ['PATH']}",
                        "FIXTURE_LEASE_TRACE": str(host / "lease-attempt"),
                    },
                )

            result = run_cycle(source)
            self.assertEqual(
                (result.returncode, result.stdout), (22, b""), result.stderr
            )
            self.assertIn(
                "WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST",
                (host / "validator-output").read_text(),
            )
            self.assertFalse((host / "lease-attempt").exists())
            self.assertFalse((host / "flock-attempt").exists())
            self.assertEqual(source.count("    install_environment\n"), 1)
            run_cycle(source.replace("    install_environment\n", "    :\n"))
            self.assertTrue((host / "lease-attempt").exists())
            print(
                "DEV_HOST_MUTATION_RED environment-dispatch",
                flush=True,
                file=sys.stderr,
            )
            return result

        def native_command(args, *_args, **_kwargs):
            work = self.state / self.identifier
            if args[0] == "systemctl":
                return subprocess.CompletedProcess(args, 0, stdout=b"inactive\n")
            if args[1] == "-c":
                self.assertFalse(self.subject.active.exists())
                events.append("seal-lock")
                digest = sha256(env_file.read_bytes()).hexdigest()
                self.assertEqual(
                    args[args.index("--env-sha256") + 1],
                    digest,
                )
                snapshot = snapshots / f"{digest}.env"
                self.assertEqual(snapshot.read_bytes(), env_file.read_bytes())
                self.assertEqual(snapshot.stat().st_mode & 0o777, 0o600)
                packet = work / "sealed/guest"
                packet.mkdir(parents=True)
                host = work / "sealed/host"
                host.mkdir()
                (host / "preflight-full-env.mjs").write_bytes(
                    (work / "source" / render.ENV_VALIDATOR).read_bytes()
                )
                (host / "run-id").write_text("20000101T000000Z\n")
                (host / "SHA256SUMS").write_text(
                    sha256((host / "run-id").read_bytes()).hexdigest() + "  run-id\n"
                )
                (packet / "packet.json").write_text(
                    json.dumps(
                        {
                            "identity": identity,
                            "run": {
                                "env_sha256": digest,
                                "env_snapshot": str(snapshot),
                            },
                        }
                    )
                )
                if phase == "journal":
                    write_settings(False, snapshot)
            else:
                self.assertTrue(self.subject.active.is_file())
                self.assertEqual(Path(args[1]).name, "native-cycle.sh")
                self.assertEqual(args[2], "install")
                events.append("native-dispatch")
                if phase == "dispatch":
                    return dispatch(args, work)
            return subprocess.CompletedProcess(args, 0)

        def write_settings(complete, path=env_file):
            path.write_text(
                "".join(
                    f"{key}={value}\n"
                    for key, value in settings.items()
                    if complete
                    or key
                    not in (
                        "WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST",
                        "WASALX_KEYCLOAK_PASSWORD_RESET_ENABLED",
                    )
                )
            )

        def sealed_snapshot():
            work = self.state / self.identifier
            packet = json.loads((work / "sealed/guest/packet.json").read_bytes())
            return Path(packet["run"]["env_snapshot"])

        def image_archive(*_):
            events.append("image-preparation")
            if phase == "images":
                write_settings(False)

        def call_driver(args, *_):
            events.append(args[1])
            if args[1] == "install":
                if phase == "lease":
                    write_settings(False, sealed_snapshot())
                elif phase in ("valid", "dispatch"):
                    write_settings(False)
                elif phase == "recovering":
                    raise RuntimeError("interrupted before dispatch")
            argv = [args[1], str(args[2]), *args[3:]]
            previous = os.umask(0o077)
            try:
                with (
                    redirect_stdout(io.StringIO()) as output,
                    redirect_stderr(io.StringIO()),
                    patch.object(os, "geteuid", return_value=0),
                ):
                    status = driver["main"](argv)
            finally:
                os.umask(previous)
            raw = output.getvalue().encode()
            if status:
                self.assertEqual(
                    (status, raw.strip()), (75, self.module["ENV_REFUSED"])
                )
                raise subprocess.CalledProcessError(status, args, output=raw)
            return raw

        seal = {
            "RECEIPTS": agent_scope["PULL"] | {"GITHUB_WEB": "https://github.com/"},
            "RENDER": {
                "load_identity": lambda _path: identity,
                "write_packet": render.write_packet,
                "absolute_path": lambda value: value.startswith("/"),
            },
            "checkout_env": lambda _work: {"PATH": "/usr/bin"},
            "NODE_BIN": str(Path(node).parent),
            "verify_source": lambda *_: None,
            "bind_active_generation": lambda *_: None,
            "sha256": lambda value: sha256(value).hexdigest(),
            "DISK": run_path(str(HERE / "templates/frozen-disk.py")),
            "HOST": {
                "dev_step_record_path": lambda _profile: step_record,
                "step_receipt": lambda path: (json.loads(path.read_bytes()), ""),
            },
        }
        with (
            patch.dict(
                driver_scope,
                {
                    "TOOLS": HERE,
                    "CONFIG": config,
                    "STATE": self.state,
                    "ENV_SNAPSHOTS": snapshots,
                    "custody": lambda *_: None,
                    "private": lambda path: path,
                    "run_path": lambda _path: seal,
                    "guest_command": guest_command,
                    "checkout": checkout,
                    "image_archive": image_archive,
                    "command": native_command,
                    "verified_packet": lambda work, *_: work / "sealed/host",
                },
            ),
            patch.dict(
                agent_scope,
                {
                    "fetch_manifest": Mock(return_value=RAW),
                    "verify_manifest": Mock(return_value=PRODUCT_REFS),
                    "command": call_driver,
                },
            ),
            redirect_stdout(io.StringIO()),
        ):
            expected = {
                "initial": (["prepare"], 1),
                "candidate": (["prepare", "checkout"], 2),
                "unprovisioned": (["prepare", "checkout"], 2),
                "corrupt": (["prepare", "checkout"], 2),
                "images": (["prepare", "checkout", "image-preparation"], 3),
                "journal": (
                    ["prepare", "checkout", "image-preparation", "seal-lock"],
                    4,
                ),
                "lease": (
                    [
                        "prepare",
                        "checkout",
                        "image-preparation",
                        "seal-lock",
                        "install",
                    ],
                    5,
                ),
                "dispatch": (
                    [
                        "prepare",
                        "checkout",
                        "image-preparation",
                        "seal-lock",
                        "install",
                        "native-dispatch",
                    ],
                    5,
                ),
                "valid": (
                    [
                        "prepare",
                        "checkout",
                        "image-preparation",
                        "seal-lock",
                        "install",
                        "native-dispatch",
                    ],
                    5,
                ),
            }
            for phase, (order, probe_count) in expected.items():
                with self.subTest(phase=phase):
                    for snapshot in snapshots.glob("*.env"):
                        snapshot.unlink()
                    write_settings(phase != "initial")
                    events.clear()
                    probes.clear()
                    self.subject.tick()
                    self.assertFalse(self.subject.active.exists())
                    result = json.loads(self.receipt.read_bytes())["result"]
                    if phase == "valid":
                        self.assertEqual(result, "DEPLOYED")
                    else:
                        self.assertEqual(result, "DEPLOY_FAILED")
                        self.assertFalse((self.state / self.identifier).exists())
                        self.receipt.unlink()
                    self.assertEqual(events, order)
                    self.assertEqual(probes, ["validate"] * probe_count)

            phase = "recovering"
            self.receipt.unlink()
            self.subject.good.unlink()
            shutil.rmtree(self.state / self.identifier)
            write_settings(True)
            with self.assertRaisesRegex(RuntimeError, "interrupted before dispatch"):
                self.subject.tick()
            self.assertTrue(self.subject.active.is_file())
            snapshot = sealed_snapshot()
            write_settings(False, snapshot)
            step_record.write_text(json.dumps({"run_id": "20000101T000100Z"}))
            events.clear()
            probes.clear()
            self.subject.tick()
            self.assertEqual(events, ["recover"])
            self.assertEqual(probes, ["validate"])
            self.assertEqual(
                json.loads(self.receipt.read_bytes())["result"], "DEPLOY_FAILED"
            )
            self.assertFalse(self.subject.active.exists())
            self.assertFalse((self.state / self.identifier).exists())
            self.assertEqual(
                json.loads(step_record.read_bytes())["run_id"], "20000101T000100Z"
            )

    def test_gate_failure_never_invokes_installer(self):
        self.tick([], gate_ok=False).assert_not_called()
        self.assertEqual(len(self.receipt.read_bytes().splitlines()), 1)
        self.assertEqual(json.loads(self.receipt.read_bytes())["result"], "GATE_FAILED")
        self.assertFalse(self.subject.good.exists())
        self.assertFalse((self.state / self.identifier).exists())

    def test_new_last_good_replaces_old_work_and_preserves_receipts(self):
        old = self.state / f"{MOVED}-11-2"
        old_receipt = self.subject.records / f"{old.name}.json"
        orphan = self.state / f"{'9' * 40}-9-1"
        unrelated = self.state / "kept"
        for folder in (old, orphan, unrelated):
            (folder / "cache").mkdir(parents=True)
            (folder / "cache" / "data").write_bytes(b"fixture")
        self.module["record"](old_receipt, {"result": "DEPLOYED"})
        self.module["record"](self.subject.good, {"commit": MOVED})
        with patch.object(self.subject, "deploy"):
            self.subject.tick()
        self.assertTrue((old / "cache" / "data").is_file())
        self.assertFalse(orphan.exists())
        self.assertEqual(
            self.tick([self.module["PREPARED"], b"DEV_DEPLOY_HEALTHY"]).call_count,
            2,
        )
        self.assertFalse(old.exists())
        self.assertTrue(old_receipt.is_file())
        self.assertTrue((self.state / self.identifier / "candidate.json").is_file())
        self.assertTrue(unrelated.is_dir())

    def test_refusal_after_prepare_clears_the_journal_without_recovery(self):
        calls = self.tick([self.module["PREPARED"], self.module["ENV_REFUSED"]])
        self.assertEqual(
            [call.args[0] for call in calls.call_args_list], ["prepare", "install"]
        )
        self.assertEqual(
            json.loads(self.receipt.read_bytes())["result"], "DEPLOY_FAILED"
        )
        self.assertFalse(self.subject.active.exists())
        self.assertFalse((self.state / self.identifier).exists())

    def test_failed_install_recovers_previous_build(self):
        install = self.tick([self.module["PREPARED"], None, b"DEV_DEPLOY_RESTORED"])
        self.assertEqual(
            [call.args[0] for call in install.call_args_list],
            ["prepare", "install", "recover"],
        )
        self.assertEqual(json.loads(self.receipt.read_bytes())["result"], "ROLLED_BACK")
        self.assertFalse(self.subject.good.exists())
        self.assertFalse(self.subject.active.exists())

    def test_native_adapter_always_receives_the_dev_target(self):
        candidate = {"id": self.identifier}
        work = self.state / self.identifier
        invoke = self.subject.invoke
        for action in ("prepare", "install", "recover"):
            with self.subTest(action=action):
                run = Mock(return_value=b"DEV_DEPLOY_HEALTHY\n")
                with patch.dict(invoke.__globals__, {"command": run}):
                    self.assertEqual(invoke(action, candidate), b"DEV_DEPLOY_HEALTHY")
                run.assert_called_once_with(
                    [self.subject.driver, action, work, "--target", "dev"],
                    work,
                    self.module["NATIVE_TIMEOUT"],
                )

    def test_interrupted_install_recovers_before_discovery(self):
        candidate = {"id": self.identifier, "commit": COMMIT, "previousCommit": MOVED}
        self.module["record"](self.subject.active, candidate)
        install = self.tick([b"DEV_DEPLOY_UNCHANGED"])
        install.assert_called_once_with("recover", candidate)
        self.api.json.assert_not_called()
        self.assertEqual(
            json.loads(self.receipt.read_bytes())["result"], "DEPLOY_FAILED"
        )

    def test_unstarted_recovery_environment_refusal_closes_active_journal(self):
        candidate = {"id": self.identifier, "commit": COMMIT, "previousCommit": MOVED}
        self.module["record"](self.subject.active, candidate)
        recovered = self.tick([self.module["ENV_REFUSED"]])
        recovered.assert_called_once_with("recover", candidate)
        self.assertEqual(
            json.loads(self.receipt.read_bytes())["result"], "DEPLOY_FAILED"
        )
        self.assertFalse(self.subject.active.exists())

    def test_persisted_deployment_finishes_before_new_discovery(self):
        candidate = {"id": self.identifier, "commit": COMMIT, "previousCommit": MOVED}
        receipt = {
            **candidate,
            "result": "DEPLOYED",
            "observedAt": "2000-01-01T00:00:00Z",
        }
        self.module["record"](self.subject.active, candidate)
        self.module["record"](self.receipt, receipt)
        self.tick([]).assert_not_called()
        self.api.json.assert_not_called()
        self.assertEqual(
            json.loads(self.subject.good.read_bytes()),
            {"commit": COMMIT, "id": self.identifier},
        )
        self.assertEqual(json.loads(self.receipt.read_bytes()), receipt)
        self.assertFalse(self.subject.active.exists())

    def test_unverified_rollback_blocks_later_install(self):
        self.tick([self.module["PREPARED"], None, None])
        self.assertEqual(
            json.loads(self.receipt.read_bytes())["result"], "RECOVERY_REQUIRED"
        )
        self.assertTrue(self.subject.active.exists())
        self.assertTrue((self.state / self.identifier / "candidate.json").is_file())
        self.api.json.reset_mock()
        self.tick([]).assert_not_called()
        self.api.json.assert_not_called()

    def test_manual_recovery_keeps_the_proven_candidate_work(self):
        self.tick([self.module["PREPARED"], None, None])
        receipt = json.loads(self.receipt.read_bytes())
        self.assertEqual(receipt["result"], "RECOVERY_REQUIRED")
        proven = {key: receipt[key] for key in ("id", "commit")}
        self.module["record"](self.subject.good, proven)
        self.subject.active.unlink()
        self.tick([]).assert_not_called()
        self.assertTrue((self.state / self.identifier / "candidate.json").is_file())
        self.assertEqual(json.loads(self.receipt.read_bytes()), receipt)

    def test_transient_evidence_failure_leaves_candidate_for_next_tick(self):
        token = self.state / "token"
        baseline = self.state / "baseline"
        token.write_text("fixture-token", encoding="utf-8")
        baseline.write_text(MOVED, encoding="utf-8")
        args = [
            "dev-deploy",
            "--driver",
            str(self.state / "driver"),
            "--token-file",
            str(token),
            "--baseline-file",
            str(baseline),
        ]
        scope = self.subject.tick.__globals__
        transport_error = Mock(
            side_effect=subprocess.CalledProcessError(1, "attestation")
        )
        failures = [
            {
                "fetch_manifest": Mock(
                    side_effect=subprocess.CalledProcessError(1, "gh")
                )
            },
            {
                "fetch_manifest": Mock(return_value=RAW),
                "verify_manifest": Mock(
                    side_effect=subprocess.TimeoutExpired("attestation", 1)
                ),
            },
            {"fetch_manifest": Mock(return_value=RAW), "command": transport_error},
            {"fetch_manifest": Mock(side_effect=scope["PULL"]["RateLimit"](1))},
        ]
        for failure in failures:
            with (
                patch.dict(scope, failure),
                patch.dict(scope["PULL"], {"GitHub": lambda: self.api}),
                patch.object(sys, "argv", args),
                patch.dict(os.environ, {"STATE_DIRECTORY": str(self.state)}),
                redirect_stderr(io.StringIO()) as errors,
            ):
                self.assertEqual(self.module["main"](), 1)
            self.assertIn("DEV_DISCOVERY_FAILED", errors.getvalue())
            self.assertFalse(self.receipt.exists())
            self.assertFalse(self.subject.active.exists())
            self.assertFalse((self.state / "backoff-until").exists())
            self.assertFalse((self.state / self.identifier).exists())
        transport_error.assert_called_once()
        self.assertEqual(
            self.tick([self.module["PREPARED"], b"DEV_DEPLOY_HEALTHY"]).call_count,
            2,
        )

    def test_attestation_data_error_records_gate_failure(self):
        scope = self.subject.tick.__globals__
        reject = Mock(
            side_effect=subprocess.CalledProcessError(os.EX_DATAERR, "attestation")
        )
        with (
            patch.dict(
                scope, {"fetch_manifest": Mock(return_value=RAW), "command": reject}
            ),
            patch.object(self.subject, "invoke") as install,
            redirect_stdout(io.StringIO()),
        ):
            self.subject.tick()
        reject.assert_called_once()
        install.assert_not_called()
        self.assertEqual(json.loads(self.receipt.read_bytes())["result"], "GATE_FAILED")

    def test_local_verified_manifest_mismatch_is_a_gate_failure(self):
        verify = self.module["verify_manifest"]
        with patch.dict(
            verify.__globals__,
            {
                "command": Mock(
                    side_effect=[RAW, subprocess.CalledProcessError(1, "node")]
                )
            },
        ):
            with self.assertRaisesRegex(
                ValueError, "verified image manifest is invalid"
            ):
                verify(self.state, {"commit": COMMIT, "tree": TREE}, "fixture-token")

    def test_forward_refuses_candidate_behind_or_diverged(self):
        forward = self.module["forward"]
        api = Mock()
        api.json.return_value = {"status": "behind", "base_commit": {"sha": COMMIT}}
        self.assertFalse(forward(api, MOVED, COMMIT))
        api.json.return_value = {"status": "diverged", "base_commit": {"sha": "7" * 40}}
        with self.assertRaises(self.module["PULL"]["Pending"]):
            forward(api, MOVED, COMMIT)

    def archive(self, *, extra=False, compose=None, **changes):
        manifest = json.loads(RAW)
        del manifest["verifiedProvenance"]
        manifest.update(changes)
        body = json.dumps(manifest).encode()
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as files:
            files.writestr(agent.ASSET, body)
            binding = {
                "runId": "12",
                "runAttempt": "3",
                "manifestSha256": agent.content_digest(body),
            }
            if compose is not None:
                files.writestr("dev-compose.json", compose)
                binding["composeSha256"] = agent.content_digest(compose)
            files.writestr(
                "images-manifest-attempt.json", json.dumps(binding)
            )
            if extra:
                files.writestr("extra.json", "{}")
        return archive.getvalue(), body

    def test_archive_binds_manifest_bytes_and_selected_attempt(self):
        raw, body = self.archive()
        digest = agent.content_digest(raw)
        parse = self.module["manifest_archive"]
        source = {"run": 12, "attempt": 3, "commit": COMMIT, "tree": TREE}
        self.assertEqual(parse(raw, digest, source), body)
        with self.assertRaisesRegex(ValueError, "attempt mismatch"):
            parse(raw, digest, {**source, "attempt": 4})
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            parse(raw, DIGEST, source)
        for changes in (
            {"commit": MOVED},
            {"tree": MOVED},
            {"publicationComplete": False},
        ):
            with self.subTest(changes=changes):
                raw, _ = self.archive(**changes)
                with self.assertRaisesRegex(ValueError, "identity or completeness"):
                    parse(raw, agent.content_digest(raw), source)
        raw, _ = self.archive(extra=True)
        with self.assertRaisesRegex(ValueError, "artifact members"):
            parse(raw, agent.content_digest(raw), source)

    def test_archive_binds_candidate_compose_to_the_same_publication(self):
        raw, manifest = self.archive()
        source = {"run": 12, "attempt": 3, "commit": COMMIT, "tree": TREE}
        parse = self.module["manifest_archive"]
        for commit in (COMMIT, MOVED):
            compose = json.dumps(
                {
                    "commit": commit,
                    "tree": TREE,
                    "manifestDigest": agent.content_digest(manifest),
                }
            ).encode()
            publication, _ = self.archive(compose=compose)
            checksum = agent.content_digest(publication)
            if commit == COMMIT:
                self.assertEqual(
                    parse(publication, checksum, source, self.state), manifest
                )
                self.assertEqual(
                    (self.state / "dev-compose.json").read_bytes(), compose
                )
            else:
                with self.assertRaisesRegex(
                    ValueError, "Compose publication identity mismatch"
                ):
                    parse(publication, checksum, source, self.state)

    def test_fetch_manifest_requires_provenance_for_exact_compose_bytes(self):
        fetch = self.module["fetch_manifest"]
        _, manifest = self.archive()
        source = {"run": 12, "attempt": 3, "commit": COMMIT, "tree": TREE}
        compose = {
            "commit": COMMIT,
            "tree": TREE,
            "manifestDigest": agent.content_digest(manifest),
            "model": {
                "services": {
                    "dev-assets": {"command": ["seed", "a" * 64, "fixture-bytes"]},
                    "postgres": {"image": "postgres@sha256:" + "b" * 64},
                },
            },
        }
        approved = json.dumps(compose).encode()
        bundle = b'{"fixture": "approved subject"}'
        bundle_zip = io.BytesIO()
        with zipfile.ZipFile(bundle_zip, "w") as files:
            files.writestr("dev-compose.sigstore.json", bundle)
        bundle_archive = bundle_zip.getvalue()

        def artifact(name, identifier, data):
            return {
                "id": identifier,
                "name": name,
                "expired": False,
                "digest": agent.content_digest(data),
                "size_in_bytes": len(data),
            }

        for model, with_bundle, error in (
            (approved, False, "missing dev-compose-attestation artifact"),
            (approved, True, None),
            (
                approved.replace(b"fixture-bytes", b"different-bytes"),
                True,
                "invalid DEV Compose attestation",
            ),
            (
                approved.replace(b"b" * 64, b"c" * 64),
                True,
                "invalid DEV Compose attestation",
            ),
        ):
            with self.subTest(digest=agent.content_digest(model), bundle=with_bundle):
                raw, _ = self.archive(compose=model)
                api = Mock()
                published = {
                    "images-manifest": [artifact("images-manifest", 5, raw)],
                    "dev-compose-attestation": (
                        [artifact("dev-compose-attestation", 6, bundle_archive)]
                        if with_bundle
                        else []
                    ),
                }

                def list_artifacts(path):
                    name = path.removeprefix("/actions/runs/12/artifacts?name=")
                    entries = published[name]
                    return {"total_count": len(entries), "artifacts": entries}

                api.json.side_effect = list_artifacts

                def command(args, work, timeout, *, env):
                    if args[:2] == ["gh", "api"]:
                        return {"5": raw, "6": bundle_archive}[args[2].split("/")[-2]]
                    self.assertEqual(args[:2], ["bash", "-c"])
                    subject = work / "dev-compose.json"
                    proof = work / "dev-compose.sigstore.json"
                    self.assertEqual(
                        args[5:],
                        [subject, COMMIT, "--bundle", proof, "--deny-self-hosted-runners"],
                    )
                    self.assertEqual(proof.read_bytes(), bundle)
                    if subject.read_bytes() != approved:
                        raise subprocess.CalledProcessError(os.EX_DATAERR, args)
                    return b""

                with patch.dict(fetch.__globals__, {"command": command}):
                    if error:
                        with self.assertRaisesRegex(ValueError, error):
                            fetch(api, source, self.state, "fixture-token")
                        if with_bundle:
                            self.assertEqual(
                                (self.state / "dev-compose.json").read_bytes(), approved
                            )
                        else:
                            self.assertFalse((self.state / "dev-compose.json").exists())
                    else:
                        self.assertEqual(
                            fetch(api, source, self.state, "fixture-token"), manifest
                        )
                        self.assertEqual(
                            (self.state / "dev-compose.json").read_bytes(), approved
                        )

    def test_fetch_manifest_refuses_invalid_artifacts_before_download(self):
        fetch = self.module["fetch_manifest"]
        raw, body = self.archive()
        source = {"run": 12, "attempt": 3, "commit": COMMIT, "tree": TREE}
        artifact = {
            "id": 5,
            "name": "images-manifest",
            "expired": False,
            "digest": agent.content_digest(raw),
            "size_in_bytes": len(raw),
        }
        invalid = [
            {"total_count": 2, "artifacts": [artifact]},
            {"total_count": 1, "artifacts": [artifact, artifact]},
        ]
        invalid.extend(
            {"total_count": 1, "artifacts": [{**artifact, **change}]}
            for change in (
                {"name": "other"},
                {"expired": True},
                {"id": 0},
                {"digest": "invalid"},
                {"size_in_bytes": 0},
                {"size_in_bytes": self.module["LIMIT"] + 1},
            )
        )
        download = Mock(return_value=raw)
        api = Mock()
        with patch.dict(fetch.__globals__, {"command": download}):
            for payload in invalid:
                with self.subTest(payload=payload):
                    api.json.return_value = payload
                    with self.assertRaises(
                        (ValueError, self.module["PULL"]["Pending"])
                    ):
                        fetch(api, source, self.state, "fixture-token")
                    download.assert_not_called()
            api.json.return_value = {"total_count": 1, "artifacts": [artifact]}
            self.assertEqual(fetch(api, source, self.state, "fixture-token"), body)
            download.assert_called_once()


class Reply(io.BytesIO):
    def __init__(self, raw, headers=None):
        super().__init__(raw)
        self.headers = headers or {}


class PublicAPI:
    def __init__(self):
        self.requests = []
        self.tag = TAG
        self.author = RELEASE_AUTHOR
        self.status = "ahead"
        self.raw = RAW
        self.digest = DIGEST
        self.commit = COMMIT
        self.compose = f"    image: wasalx/portal:local\n    image: {COMPOSE_REF}\n"
        self.limit = False

    def open(self, request, timeout):
        self.requests.append(request)
        url = urlsplit(request.full_url)
        if self.limit:
            raise HTTPError(
                request.full_url, 429, "limit", {"Retry-After": "2700"}, None
            )
        if url.netloc == "github.com":
            assert not request.has_header("Authorization")
            assert url.path.endswith(f"/{self.tag}/{agent.ASSET}")
            return Reply(self.raw)
        if url.netloc != "api.github.com":
            if url.path == "/token":
                assert url.netloc == "ghcr.io" and not request.has_header(
                    "Authorization"
                )
                return Reply(b'{"token":"fixture"}')
            assert request.get_method() == "HEAD" and "/manifests/sha256:" in url.path
            if url.netloc == "ghcr.io":
                if request.get_header("Authorization") is None:
                    raise HTTPError(request.full_url, 401, "", {}, None)
                assert request.get_header("Authorization") == "Bearer fixture"
                return Reply(
                    b"",
                    {}
                    if "/portal/" in url.path
                    else {"Content-Type": agent.MEDIA_TYPES[2]},
                )
            return Reply(
                b"", {"Content-Type": "application/vnd.oci.image.index.v1+json"}
            )
        assert not request.has_header("Authorization")
        path = url.path.removeprefix("/repos/" + agent.REPO)
        headers = {"X-RateLimit-Remaining": "40", "ETag": '"listing"'}
        if path == "/releases":
            if request.get_header("If-none-match"):
                raise HTTPError(request.full_url, 304, "", headers, None)
            value = [
                {
                    "tag_name": self.tag,
                    "prerelease": True,
                    "draft": False,
                    "author": self.author,
                    "assets": [
                        {
                            "name": agent.ASSET,
                            "state": "uploaded",
                            "digest": self.digest,
                        }
                    ],
                }
            ]
        elif path == f"/git/ref/tags/{self.tag}":
            value = {
                "ref": f"refs/tags/{self.tag}",
                "object": {"sha": "3" * 40, "type": "tag"},
            }
        elif path == f"/git/tags/{'3' * 40}":
            value = {"sha": "3" * 40, "object": {"sha": self.commit, "type": "commit"}}
        elif path == f"/compare/{self.commit}...main":
            value = {
                "status": self.status,
                "base_commit": {"sha": self.commit, "commit": {"tree": {"sha": TREE}}},
            }
        elif path == "/actions/workflows/ci.yml/runs":
            assert (
                url.query
                == f"head_sha={self.commit}&status=success&per_page=10&event=push&branch=main"
            )
            value = {
                "workflow_runs": [
                    {
                        "head_sha": self.commit,
                        "status": "completed",
                        "conclusion": "success",
                        "id": 1,
                        "run_attempt": 1,
                        "head_branch": "main",
                        "head_repository": {"full_name": agent.REPO},
                        "event": "push",
                    }
                ]
            }
        elif path == "/actions/runs/1/attempts/1/jobs":
            value = {
                "jobs": [
                    {
                        "name": "publish / Image digest manifest",
                        "head_sha": self.commit,
                        "conclusion": "success",
                    }
                ]
            }
        elif path in {"/contents/compose.yaml", "/contents/compose.full.yaml"}:
            assert url.query == f"ref={COMMIT}"
            assert request.get_header("Accept") == "application/vnd.github.raw+json"
            return Reply(self.compose.encode(), headers)
        else:
            raise AssertionError(path)
        return Reply(json.dumps(value).encode(), headers)


class RegistryStagingTest(unittest.TestCase):
    def setUp(self):
        manifest = json.dumps(
            {
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "config": {"digest": PRODUCT_DIGEST},
            }
        ).encode()
        self.digest = "sha256:" + sha256(manifest).hexdigest()
        self.objects = {("manifests", self.digest): manifest}
        self.referrers = {}
        bundle_type = "application/vnd.dev.sigstore.bundle.v0.3+json"
        for predicate in (
            "https://sigstore.dev/cosign/sign/v1",
            "https://slsa.dev/provenance/v0.2",
        ):
            payload = base64.b64encode(
                json.dumps({"predicateType": predicate}).encode()
            ).decode()
            blob = json.dumps({"dsseEnvelope": {"payload": payload}}).encode()
            blob_digest = "sha256:" + sha256(blob).hexdigest()
            self.objects["blobs", blob_digest] = blob
            referrer = json.dumps(
                {
                    "artifactType": bundle_type,
                    "subject": {"digest": self.digest},
                    "layers": [{"digest": blob_digest}],
                }
            ).encode()
            referrer_digest = "sha256:" + sha256(referrer).hexdigest()
            self.objects["manifests", referrer_digest] = referrer
            self.referrers[predicate] = {"digest": referrer_digest}

    def stage_fixture(self, *, redirect_host=None):
        requests = []

        def https_open(_handler, request):
            requests.append(request)
            path = urlsplit(request.full_url).path
            status, headers = 200, {}
            if path == "/token":
                body = b'{"token":"fixture"}'
            else:
                kind, reference = path.rsplit("/", 2)[-2:]
                if kind == "referrers":
                    body = json.dumps(
                        {"manifests": list(self.referrers.values())}
                    ).encode()
                elif kind == "blobs" and redirect_host:
                    status, body = 307, b""
                    headers["location"] = (
                        f"https://{redirect_host}/download/{reference}"
                    )
                else:
                    body = self.objects[
                        "blobs" if kind == "download" else kind, reference
                    ]
            response = addinfourl(io.BytesIO(body), headers, request.full_url, status)
            response.msg = "fixture"
            return response

        inventory = json.loads(RAW)
        for row in inventory["images"].values():
            row["digest"] = self.digest
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "images-manifest.json"
            path.write_text(json.dumps(inventory), encoding="utf-8")
            with patch.object(
                stager.urllib.request.HTTPSHandler,
                "https_open",
                autospec=True,
                side_effect=https_open,
            ):
                stager.stage_hosted_bundles(path, {})
        return requests

    def test_blob_redirects_keep_authorization_only_on_the_registry_host(self):
        for host, expected in (
            ("ghcr.io", "Bearer fixture"),
            ("ghcr.io:443", "Bearer fixture"),
            ("download.example.test", None),
            ("ghcr.io:8443", None),
        ):
            with self.subTest(host=host):
                requests = self.stage_fixture(redirect_host=host)
                blob_headers = {
                    req.get_header("Authorization")
                    for req in requests
                    if "/blobs/" in req.full_url
                }
                download_headers = {
                    req.get_header("Authorization")
                    for req in requests
                    if "/download/" in req.full_url
                }
                self.assertEqual(blob_headers, {"Bearer fixture"})
                self.assertEqual(download_headers, {expected})

    def test_staging_requires_both_bundles(self):
        for predicate in list(self.referrers):
            with self.subTest(missing=predicate), patch.dict(self.referrers):
                del self.referrers[predicate]
                with self.assertRaisesRegex(
                    ValueError, "^Signature and provenance bundles required$"
                ):
                    self.stage_fixture()

    def test_staging_rejects_mismatched_oci_object_digest(self):
        self.objects["manifests", self.digest] += b"\n"
        with self.assertRaisesRegex(ValueError, "^OCI object digest mismatch$"):
            self.stage_fixture()

    def test_oci_response_is_limited_to_one_mib(self):
        request = Request("https://example.test/v2/portal/blobs/" + self.digest)
        raw = b"x" * 2**20
        opener = Mock()
        reply = Reply(raw)
        reply.status = 200
        opener.open.return_value = reply
        self.assertEqual(
            stager.registry_bytes(opener, request, "wasalx/portal", {}), raw
        )
        reply = Reply(raw + b"x")
        reply.status = 200
        opener.open.return_value = reply
        with self.assertRaisesRegex(ValueError, "^OCI metadata exceeds staging limit$"):
            stager.registry_bytes(opener, request, "wasalx/portal", {})

    def test_redacted_request_errors_identify_http_status_and_read_phase(self):
        request = Request(
            "https://ghcr.io/token?scope=synthetic-private-value",
            headers={"Authorization": "Bearer fixture-value"},
        )
        for response_error, expected in (
            (
                HTTPError(
                    "https://example.invalid/?signed=fixture-value",
                    429,
                    "fixture-value",
                    {},
                    None,
                ),
                "phase=headers http_status=429",
            ),
            (
                URLError(ConnectionResetError(104, "fixture-value")),
                "phase=headers socket_error=ConnectionResetError errno=104",
            ),
            (None, "phase=body socket_error=TimeoutError"),
        ):
            with self.subTest(expected=expected):
                opener = Mock()
                if response_error is None:
                    response = Mock()
                    response.read.side_effect = TimeoutError("fixture-value")
                    opener.open.return_value.__enter__ = Mock(return_value=response)
                    opener.open.return_value.__exit__ = Mock(return_value=False)
                else:
                    opener.open.side_effect = response_error
                timings = {}
                with self.assertRaises(stager.RegistryRequestError) as failed:
                    stager.registry_bytes(opener, request, "wasalx/portal", timings)
                reason = str(failed.exception)
                self.assertRegex(
                    reason,
                    r"^GET /token repo=wasalx/portal " + expected + r" elapsed_ms=\d+$",
                )
                self.assertNotIn("fixture-value", reason)
                self.assertNotIn("synthetic-private-value", reason)
                self.assertEqual(
                    timings["token"][0][1],
                    429 if isinstance(response_error, HTTPError) else None,
                )
                opener.open.assert_called_once_with(request, timeout=30)


class PullTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.key = self.work / "key"
        subprocess.run(
            ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", self.key], check=True
        )
        self.directory = self.work / "handover-outbox"
        self.outbox = agent.Outbox(self.directory, self.key)
        self.fake = PublicAPI()
        self.trusted_root = self.work / "trusted_root.json"
        original_root = b'{"root":"original"}'
        self.trusted_root.write_bytes(original_root)
        self.config = {
            "mode": "report",
            "cosign": "/example/cosign",
            "trusted_root": str(self.trusted_root),
            "trusted_root_sha256": sha256(original_root).hexdigest(),
        }

    def tick(self):
        agent.tick(agent.GitHub(self.fake.open), self.outbox, self.work)

    def make_offer(self, tag=TAG):
        return agent.handover(
            agent.GitHub(self.fake.open), tag, COMMIT, TREE, DIGEST, PRODUCT_REFS
        )

    def records(self):
        return sorted(self.directory.glob("*.json"))

    def run_main(self, config, key=None):
        path = self.work / "config"
        path.write_text(json.dumps(config))
        args = ["pull-agent", "--config", str(path), "--key", str(key or self.key)]
        with (
            patch.object(agent, "GitHub", return_value=agent.GitHub(self.fake.open)),
            patch.dict(os.environ, {"STATE_DIRECTORY": str(self.work)}),
            patch("sys.argv", args),
        ):
            return agent.main()

    def test_verified_handover_without_image_blob_downloads(self):
        with patch.object(agent, "verify", return_value=PRODUCT_REFS) as verify:
            self.tick()
            self.tick()
        verify.assert_called_once()
        self.assertEqual(verify.call_args.args[1:3], (COMMIT, TREE))
        self.assertEqual(len(self.records()), 1)
        record = json.loads(self.records()[0].read_bytes())
        self.assertEqual(
            (
                record["tag"],
                record["commit"],
                record["tree"],
                record["release_asset_digest"],
            ),
            (TAG, COMMIT, TREE, DIGEST),
        )
        self.assertNotIn("nightly", record)
        self.assertEqual(record["counts"], {"product": 21, "compose": 1})
        self.assertEqual(
            [row["ref"] for row in record["refs"]], sorted(PRODUCT_REFS + [COMPOSE_REF])
        )
        by_ref = {row["ref"]: row for row in record["refs"]}
        self.assertEqual(
            by_ref[COMPOSE_REF]["mediaType"], "application/vnd.oci.image.index.v1+json"
        )
        self.assertIsNone(
            by_ref[f"{agent.PRODUCT_PREFIX}portal@{PRODUCT_DIGEST}"]["mediaType"]
        )
        self.assertEqual(
            by_ref[f"{agent.PRODUCT_PREFIX}control-api@{PRODUCT_DIGEST}"]["mediaType"],
            agent.MEDIA_TYPES[2],
        )
        self.assertFalse(any("/blobs/" in req.full_url for req in self.fake.requests))
        self.assertTrue(
            any(
                req.get_header("If-none-match") == '"listing"'
                for req in self.fake.requests
            )
        )

    def test_rc_tag_at_consumer_limits_creates_receipt(self):
        self.fake.tag = f"v{'a' * 108}-rc.{'b' * 16}"
        with patch.object(agent, "verify", return_value=PRODUCT_REFS):
            self.tick()
        self.assertEqual(
            [json.loads(path.read_bytes())["tag"] for path in self.records()],
            [self.fake.tag],
        )
        self.assertEqual(self.outbox.seq, 1)

    def test_oversized_rc_tags_leave_receipt_chain_unchanged(self):
        self.outbox.add(self.make_offer())
        records = [path.read_bytes() for path in self.records()]
        seq, last = self.outbox.seq, self.outbox.last
        for prefix, suffix in ((109, 15), (107, 17)):
            with self.subTest(prefix=prefix, suffix=suffix):
                self.fake.tag = f"v{'a' * prefix}-rc.{'b' * suffix}"
                (self.work / "releases.json").unlink(missing_ok=True)
                with patch.object(agent.subprocess, "check_output") as sign:
                    self.tick()
                sign.assert_not_called()
                self.assertEqual(
                    [path.read_bytes() for path in self.records()], records
                )
                self.assertEqual((self.outbox.seq, self.outbox.last), (seq, last))

    def test_handover_normalizes_and_sorts_unique_compose_refs(self):
        second_digest = "sha256:" + "c" * 64
        self.fake.compose += (
            f"    image: docker.io/vendor/image:stable@{COMPOSE_DIGEST}\n"
            f"    image: quay.io/vendor/image:Release_1@sha256:{'AB' * 32}\n"
            f"    image: docker.io/library/postgres:17@{COMPOSE_DIGEST}\n"
            f"    image: docker.io/postgres@{COMPOSE_DIGEST}\n"
            f"    image: index.docker.io/library/postgres:17@{COMPOSE_DIGEST}\n"
            f"    image: registry-1.docker.io/postgres@{COMPOSE_DIGEST}\n"
            f"    image: library/{COMPOSE_REF}\n"
            f"    image: postgres:18@{second_digest}\n"
        )
        offer = self.make_offer()
        self.assertEqual(offer["counts"], {"product": 21, "compose": 4})
        self.assertEqual(
            [row["ref"] for row in offer["refs"]],
            sorted(
                [
                    *PRODUCT_REFS,
                    COMPOSE_REF,
                    f"postgres@{second_digest}",
                    f"quay.io/vendor/image@{COMPOSE_DIGEST}",
                    f"vendor/image@{COMPOSE_DIGEST}",
                ]
            ),
        )

    def test_discovery_refuses_mismatched_refs_and_tree_identity(self):
        tag_ref = {"ref": f"refs/tags/{TAG}", "object": {"type": "tag", "sha": TREE}}
        detail = {"sha": TREE, "object": {"type": "commit", "sha": COMMIT}}
        for value in (None, "bad"):
            with self.subTest(sha=value), self.assertRaises(agent.Pending):
                agent.object_sha(value)
        for reason, responses in (
            ("wrong ref", [tag_ref | {"ref": "refs/tags/elsewhere"}, detail]),
            (
                "unsupported object",
                [tag_ref | {"object": {"type": "tree", "sha": TREE}}, detail],
            ),
            ("wrong annotation", [tag_ref, detail | {"sha": MOVED}]),
            (
                "too many annotations",
                [tag_ref] + [detail | {"object": tag_ref["object"]}] * 3,
            ),
        ):
            with self.subTest(reason=reason), self.assertRaises(agent.Pending):
                agent.tag_commit(Mock(json=Mock(side_effect=responses)), TAG)
        compared = {
            "status": "ahead",
            "base_commit": {"sha": MOVED, "commit": {"tree": {"sha": TREE}}},
        }
        with self.assertRaises(agent.Pending):
            agent.main_tree(Mock(json=Mock(return_value=compared)), COMMIT)

    def test_discovery_refuses_unbound_run_and_job_metadata(self):
        run = {
            "id": 2,
            "run_attempt": 4,
            "head_sha": COMMIT,
            "status": "completed",
            "conclusion": "success",
            "head_repository": {"full_name": agent.REPO},
            "event": "push",
            "head_branch": "main",
        }
        job = {
            "name": "publish / Image digest manifest",
            "head_sha": COMMIT,
            "conclusion": "success",
        }
        cases = (
            (run | {"head_repository": {"full_name": "fixture/foreign"}}, [job]),
            (run | {"id": 0}, [job]),
            (run | {"run_attempt": True}, [job]),
            (run, [job, job]),
            (run, [job | {"name": "other"}]),
            (run, [job | {"head_sha": MOVED}]),
            (run, [job | {"conclusion": "failure"}]),
        )
        for row, jobs in cases:
            with self.subTest(run=row, jobs=jobs), self.assertRaises(agent.Pending):
                api = Mock(
                    json=Mock(side_effect=[{"workflow_runs": [row]}, {"jobs": jobs}])
                )
                agent.require_main_publication(api, COMMIT)

    def test_discovery_skips_unavailable_or_ambiguous_release_assets(self):
        asset = {"name": agent.ASSET, "state": "uploaded", "digest": DIGEST}
        for label, assets in (
            ("ambiguous", [asset, asset]),
            ("wrong name", [asset | {"name": "other.json"}]),
            ("not uploaded", [asset | {"state": "pending"}]),
            ("invalid digest", [asset | {"digest": "bad"}]),
        ):
            with self.subTest(label=label):
                self.assertIsNone(agent.release_asset({"assets": assets}))
        release = {
            "tag_name": TAG,
            "prerelease": True,
            "draft": False,
            "author": RELEASE_AUTHOR,
            "assets": [asset],
        }
        for change in ({"prerelease": False}, {"draft": True}, {"assets": []}):
            with (
                self.subTest(change=change),
                patch.object(agent, "cache_releases", return_value=[release | change]),
                patch.object(agent, "tag_commit") as tag_commit,
            ):
                self.tick()
                tag_commit.assert_not_called()
        with (
            patch.object(agent, "cache_releases", return_value=[release]),
            patch.object(agent, "tag_commit") as tag_commit,
            self.assertRaises(agent.RateLimit),
        ):
            api = agent.GitHub(self.fake.open)
            api.remaining = 12
            agent.tick(api, self.outbox, self.work)
        tag_commit.assert_not_called()

    def test_public_requests_bound_redirects_response_size_and_budget(self):
        allowed = "https://release-assets.githubusercontent.com/fixture"
        for source, target in (
            ("https://example.test/fixture", allowed),
            ("https://github.com/fixture", allowed.replace("https:", "http:")),
            ("https://github.com/fixture", "https://example.test/fixture"),
        ):
            with self.subTest(source=source, target=target):
                self.assertIsNone(
                    agent.AssetRedirect().redirect_request(
                        Request(source), None, 302, "", {}, target
                    )
                )
        opener = Mock(return_value=Reply(b"x" * (2**20 + 1)))
        api = agent.GitHub(opener)
        api.remaining = 0
        with self.assertRaises(agent.RateLimit):
            api.request("/releases")
        opener.assert_not_called()
        with self.assertRaises(agent.Pending):
            api.request(TAG, asset=True)
        opener.side_effect = HTTPError(agent.API + "/fixture", 404, "", {}, None)
        api.remaining = None
        with self.assertRaises(agent.Pending):
            api.request("/fixture")
        with self.assertRaises(ValueError):
            agent.cache_releases(
                Mock(request=Mock(return_value=(b"{}", None))), self.work
            )

    def test_registry_hints_require_known_registry_valid_digest_and_token(self):
        good = {"Content-Type": agent.MEDIA_TYPES[0]}
        cases = (
            (
                "unknown registry",
                f"example.test/image@{COMPOSE_DIGEST}",
                [Reply(b"", good)],
                0,
            ),
            (
                "mismatched digest",
                COMPOSE_REF,
                [Reply(b"", good | {"Docker-Content-Digest": PRODUCT_DIGEST})],
                1,
            ),
            (
                "invalid token",
                COMPOSE_REF,
                [
                    HTTPError("https://example.test", 401, "", {}, None),
                    Reply(b'{"token":"bad token"}'),
                    Reply(b"", good),
                ],
                2,
            ),
            (
                "non-auth error",
                COMPOSE_REF,
                [
                    HTTPError("https://example.test", 403, "", {}, None),
                    Reply(b'{"token":"fixture"}'),
                    Reply(b"", good),
                ],
                1,
            ),
        )
        for label, ref, responses, count in cases:
            api = Mock(open=Mock(side_effect=responses))
            with self.subTest(label=label):
                self.assertIsNone(agent.media_type(api, ref))
                self.assertEqual(api.open.call_count, count)

    def test_compose_inventory_requires_third_party_pins(self):
        for compose in (
            "    image: wasalx/portal:local\n",
            f"    image: library/library/postgres@{COMPOSE_DIGEST}\n",
            f"    image: {agent.PRODUCT_PREFIX}portal@{PRODUCT_DIGEST}\n",
        ):
            with self.subTest(compose=compose), self.assertRaises(agent.Pending):
                self.fake.compose = compose
                self.make_offer()

    def test_foreign_commit_or_tampered_asset_is_pending(self):
        with patch.object(agent, "verify") as verify:
            self.fake.status = "diverged"
            with self.assertRaises(agent.Pending):
                self.tick()
            self.fake.status, self.fake.raw = "ahead", b"changed bytes"
            with self.assertRaises(agent.Pending):
                self.tick()
            verify.assert_not_called()
        self.assertEqual(self.records(), [])

    def test_live_failure_reports_a_redacted_reason(self):
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                "-B",
                __file__,
                "--live",
                "--candidate",
                "private-fixture-value",
                "--manifest",
                "unused",
                "--cosign",
                "unused",
                "--trust",
                "unused",
            ],
            cwd=HERE,
            text=True,
            capture_output=True,
            timeout=15,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn(
            "command=python3 -I -B scripts/dev-install/test_pull_agent.py --live exit=1 "
            "reason=live tooling is not the exact PR commit",
            result.stderr,
        )
        self.assertNotIn("private-fixture-value", result.stderr)

    def test_repointed_tag_keeps_existing_receipt(self):
        self.outbox.add(self.make_offer())
        first = self.records()[0].read_bytes()
        self.fake.commit = MOVED
        with patch.object(agent, "verify") as verify, self.assertRaises(agent.Pending):
            self.tick()
        verify.assert_not_called()
        self.assertEqual([path.read_bytes() for path in self.records()], [first])

    def test_repointed_tag_with_unchanged_asset_fails_real_inventory_check(self):
        self.fake.commit = MOVED
        check_output = subprocess.check_output

        def capture(*args, **kwargs):
            self.assertIsNone(kwargs.get("stderr"))
            return check_output(*args, **(kwargs | {"stderr": subprocess.PIPE}))

        with (
            patch.object(agent, "TOOLS", HERE),
            patch.object(agent.subprocess, "check_output", side_effect=capture),
            self.assertRaises(subprocess.CalledProcessError) as result,
        ):
            self.tick()
        self.assertIn(b"hosted source commit mismatch", result.exception.stderr)
        self.assertEqual(self.records(), [])

    def test_handover_refuses_a_release_by_another_author(self):
        with patch.object(agent, "verify") as verify:
            for author in (
                {"login": "other-release[bot]", "type": "Bot"},
                {"login": "operator", "type": "User"},
                None,
            ):
                with self.subTest(author=author), self.assertRaises(agent.Pending):
                    (self.work / "releases.json").unlink(missing_ok=True)
                    self.fake.author = author
                    self.tick()
            verify.assert_not_called()
        self.assertEqual(self.records(), [])
        self.assertFalse(
            any("/releases/download/" in req.full_url for req in self.fake.requests)
        )

    def test_handover_refuses_a_release_asset_without_provenance_coverage(self):
        manifest = json.loads(self.fake.raw)
        manifest["verifiedProvenance"] = []
        self.fake.raw = agent.json_bytes(manifest)
        self.fake.digest = agent.content_digest(self.fake.raw)
        with (
            patch.object(agent, "TOOLS", HERE),
            self.assertRaises(subprocess.CalledProcessError),
        ):
            self.tick()
        self.assertEqual(self.records(), [])

    def test_product_verification_failure_alerts_without_creating_handover(self):
        stderr = io.StringIO()
        with (
            patch.object(
                agent, "verify", side_effect=subprocess.CalledProcessError(1, "cosign")
            ) as verify,
            redirect_stderr(stderr),
        ):
            self.assertEqual(self.run_main(self.config), 1)
        verify.assert_called_once()
        self.assertEqual(stderr.getvalue(), "<3>REPORT_FAILED\n")
        self.assertEqual(self.records(), [])

    def test_repointed_tag_during_verification_creates_no_handover(self):
        def verify(*_args):
            self.fake.commit = MOVED
            return PRODUCT_REFS

        with (
            patch.object(agent, "verify", side_effect=verify),
            self.assertRaises(agent.Pending),
        ):
            self.tick()
        self.assertEqual(self.records(), [])

    def test_tag_only_third_party_ref_is_pending(self):
        self.fake.compose += "    image: redis:8\n"
        with (
            patch.object(agent, "verify", return_value=PRODUCT_REFS),
            self.assertRaises(agent.Pending),
        ):
            self.tick()
        self.assertEqual(self.records(), [])

    def test_rate_limit_persists_without_polling(self):
        self.fake.limit = True
        self.assertEqual(self.run_main(self.config), 0)
        self.assertEqual(self.run_main(self.config), 0)
        self.assertEqual(len(self.fake.requests), 1)
        self.assertGreater(
            json.loads((self.work / "releases.json").read_bytes())["backoff_until"],
            time.time() + 2600,
        )
        self.assertEqual(self.records(), [])

    def test_main_rejects_mode_missing_keys_and_sequence_gap(self):
        with patch.object(agent, "verify") as verify:
            self.assertEqual(self.run_main([]), 1)
            self.assertEqual(self.run_main(self.config | {"mode": "unattended"}), 1)
            self.assertEqual(self.run_main({}), 1)
            self.assertEqual(self.run_main(self.config, self.work / "missing-key"), 1)
            for tag in (TAG, "v1.2.3-rc.2", "v1.2.3-rc.3"):
                self.outbox.add(self.make_offer(tag))
            self.records()[1].unlink()
            self.fake.requests.clear()
            self.assertEqual(self.run_main(self.config), 1)
            verify.assert_not_called()
        self.assertEqual(self.fake.requests, [])
        self.assertEqual(
            [
                json.loads(path.read_bytes())["receipt"]["seq"]
                for path in self.records()
            ],
            [1, 3],
        )

    def test_tick_respects_the_lock_and_keeps_state_private(self):
        marker = self.work / "tick.lock"
        with marker.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.run_main(self.config), 0)
        self.assertEqual(self.fake.requests, [])
        marker.unlink()
        original_umask = os.umask(0o022)
        try:
            with patch.object(agent, "verify", return_value=PRODUCT_REFS):
                self.assertEqual(self.run_main(self.config), 0)
        finally:
            os.umask(original_umask)
        for path in (marker, self.work / "releases.json", *self.records()):
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_schema_refuses_unknown_missing_duplicate_refs_and_wrong_counts(self):
        self.outbox.add(self.make_offer())
        record = json.loads(self.records()[0].read_bytes())
        agent.validate_handover(record)
        for parent in (None, "receipt", "signer", "counts", "refs"):
            altered = deepcopy(record)
            target = altered if parent is None else altered[parent]
            if parent == "refs":
                target = target[0]
            with self.subTest(parent=parent):
                target["unknown"] = 1
                with self.assertRaises(ValueError):
                    agent.validate_handover(altered)
                target.pop("unknown")
                target.pop(next(iter(target)))
                with self.assertRaises(ValueError):
                    agent.validate_handover(altered)
        counts = {"product": 21, "compose": 2}
        with self.assertRaisesRegex(ValueError, "invalid hand-over counts"):
            agent.validate_handover(record | {"counts": counts})
        duplicate = next(row for row in record["refs"] if row["origin"] == "compose")
        refs = sorted([*record["refs"], duplicate], key=lambda row: row["ref"])
        with self.assertRaisesRegex(ValueError, "invalid hand-over ref"):
            agent.validate_handover(record | {"counts": counts, "refs": refs})

    def test_schema_refuses_noncanonical_or_unsorted_refs(self):
        self.outbox.add(self.make_offer())
        record = json.loads(self.records()[0].read_bytes())
        for ref in (
            f"postgres:17@{COMPOSE_DIGEST}",
            f"docker.io/library/{COMPOSE_REF}",
            f"docker.io/{COMPOSE_REF}",
            f"index.docker.io/{COMPOSE_REF}",
            f"registry-1.docker.io/library/{COMPOSE_REF}",
            f"library/{COMPOSE_REF}",
            f"postgres@sha256:{'AB' * 32}",
        ):
            with (
                self.subTest(ref=ref),
                self.assertRaisesRegex(ValueError, "invalid hand-over ref"),
            ):
                refs = [
                    row | {"ref": ref} if row["origin"] == "compose" else row
                    for row in record["refs"]
                ]
                agent.validate_handover(
                    record | {"refs": sorted(refs, key=lambda row: row["ref"])}
                )
        with self.assertRaisesRegex(ValueError, "invalid hand-over ref"):
            agent.validate_handover(record | {"refs": list(reversed(record["refs"]))})

    def test_schema_requires_b2_release_asset_digest(self):
        self.outbox.add(self.make_offer())
        record = json.loads(self.records()[0].read_bytes())
        for value in (None, "", "sha512:" + "a" * 64, "sha256:" + "A" * 64):
            with (
                self.subTest(value=value),
                self.assertRaisesRegex(ValueError, "invalid hand-over identity"),
            ):
                agent.validate_handover(record | {"release_asset_digest": value})
        del record["release_asset_digest"]
        with self.assertRaisesRegex(ValueError, "invalid hand-over identity"):
            agent.validate_handover(record)

    def test_schema_checks_receipt_field_values(self):
        self.outbox.add(self.make_offer())
        record = json.loads(self.records()[0].read_bytes())
        armor = base64.b64decode(record["signature"]).splitlines(keepends=True)
        cases = (
            ((), "schema", "unsupported"),
            ((), "source", "operator"),
            ((), "tag", "v1.2.3"),
            ((), "tag", None),
            ((), "commit", "bad"),
            ((), "tree", "bad"),
            ((), "refs", {}),
            ((), "refs", tuple(record["refs"])),
            ((), "counts", []),
            (("refs", 0), "mediaType", 1),
            (("refs", -1), "origin", "external"),
            (("counts",), "compose", True),
            (("receipt",), "seq", 0),
            (("receipt",), "prev_hash", "bad"),
            (("receipt",), "produced_utc", "invalid"),
            (("signer",), "alg", "rsa"),
            (("signer",), "key_id", "fake"),
            ((), "signature", 7),
            ((), "signature", record["signature"] + "!"),
            ((), "signature", base64.b64encode(b"".join(armor[1:])).decode("ascii")),
            ((), "signature", base64.b64encode(b"".join(armor[:-1])).decode("ascii")),
        )
        with self.assertRaises(ValueError):
            agent.validate_handover([])
        for path, field, value in cases:
            with self.subTest(path=path, field=field, value=value):
                altered = deepcopy(record)
                target = altered
                for part in path:
                    target = target[part]
                target[field] = value
                with self.assertRaises(ValueError):
                    agent.validate_handover(altered)
        first_product = next(
            row for row in record["refs"] if row["origin"] == "product"
        )
        compose = next(row for row in record["refs"] if row["origin"] == "compose")
        changed_origin = {first_product["ref"]: "compose", compose["ref"]: "product"}
        with self.assertRaisesRegex(ValueError, "invalid hand-over ref"):
            agent.validate_handover(
                record
                | {
                    "refs": [
                        row | {"origin": changed_origin.get(row["ref"], row["origin"])}
                        for row in record["refs"]
                    ]
                }
            )
        with self.assertRaisesRegex(ValueError, "invalid hand-over counts"):
            agent.validate_handover(
                record
                | {
                    "refs": [row for row in record["refs"] if row != first_product],
                    "counts": {"product": 20, "compose": 1},
                }
            )

    def test_receipt_signature_requires_canonical_encoding_and_matching_key(self):
        self.outbox.add(self.make_offer())
        record = json.loads(self.records()[0].read_bytes())
        allowed = self.work / "allowed-signers"
        allowed.write_bytes(
            b"wasalx-dev-pull " + self.key.with_suffix(".pub").read_bytes()
        )
        options = {"principal": "wasalx-dev-pull", "namespace": agent.PULL_NAMESPACE}
        with self.assertRaises(ValueError):
            agent.verify_receipt(
                record | {"signature": record["signature"] + "!"},
                allowed,
                self.work,
                **options,
            )
        del record["signature"]
        record["signer"]["key_id"] = "SHA256:" + "a" * 43
        signature = subprocess.check_output(
            ["ssh-keygen", "-Y", "sign", "-f", self.key, "-n", agent.PULL_NAMESPACE],
            input=agent.json_bytes(record),
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
        record["signature"] = base64.b64encode(signature).decode("ascii")
        with self.assertRaisesRegex(ValueError, "receipt key fingerprint mismatch"):
            agent.verify_receipt(record, allowed, self.work, **options)

    def test_signing_rejects_invalid_key_output(self):
        for public_key in (
            b"ssh-ed25519",
            b"ssh-rsa dGVzdA==",
            b"ssh-ed25519 dGVzdA==!",
        ):
            with (
                self.subTest(public_key=public_key),
                patch.object(agent.subprocess, "check_output", return_value=public_key),
                self.assertRaises(ValueError),
            ):
                agent.sign_receipt({}, self.key, self.work)

    def test_outbox_refuses_invalid_sequence_and_duplicate_tags(self):
        offer = self.make_offer()
        self.outbox.add(offer)
        (first,) = self.records()
        raw = first.read_bytes()
        record = json.loads(raw)
        with self.assertRaisesRegex(ValueError, "receipt already exists"):
            self.outbox.add(offer)
        for label, invalid in (
            ("noncanonical", raw + b"\n"),
            ("schema", agent.json_bytes(record | {"source": "operator"})),
            (
                "sequence",
                agent.json_bytes(record | {"receipt": record["receipt"] | {"seq": 2}}),
            ),
        ):
            with self.subTest(label=label):
                first.write_bytes(invalid)
                with self.assertRaises(ValueError):
                    agent.Outbox(self.directory, self.key)
        first.write_bytes(raw)
        renamed = first.with_name("foreign.json")
        first.rename(renamed)
        with self.assertRaisesRegex(ValueError, "broken receipt chain"):
            agent.Outbox(self.directory, self.key)
        renamed.rename(first)
        second_offer = self.make_offer("v1.2.3-rc.2")
        with self.assertRaisesRegex(ValueError, "invalid hand-over identity"):
            self.outbox.add(second_offer | {"source": "operator"})
        self.assertEqual(self.records(), [first])
        self.outbox.add(second_offer)
        second = self.records()[1]
        second.write_bytes(
            agent.json_bytes(json.loads(second.read_bytes()) | {"tag": TAG})
        )
        with self.assertRaisesRegex(ValueError, "broken receipt chain"):
            agent.Outbox(self.directory, self.key)

    def test_canonical_chain_survives_restart_and_verifies_ed25519(self):
        self.assertEqual(
            agent.json_bytes({"z": 1, "a": "\u00e9"}), b'{"a":"\\u00e9","z":1}'
        )
        self.outbox.add(self.make_offer())
        restarted = agent.Outbox(self.directory, self.key)
        restarted.add(self.make_offer("v1.2.3-rc.2"))
        first, second = self.records()
        first_raw, second_raw = first.read_bytes(), second.read_bytes()
        self.assertIsNone(json.loads(first_raw)["receipt"]["prev_hash"])
        second_record = json.loads(second_raw)
        self.assertEqual(
            second_record["receipt"]["prev_hash"],
            "sha256:" + sha256(first_raw).hexdigest(),
        )
        public_key = self.key.with_suffix(".pub")
        fingerprint = subprocess.check_output(
            ["ssh-keygen", "-lf", public_key], text=True
        ).split()[1]
        allowed = self.work / "allowed_signers"
        allowed.write_bytes(b"wasalx-dev-pull " + public_key.read_bytes())
        for raw in (first_raw, second_raw):
            record = json.loads(raw)
            self.assertEqual(raw, agent.json_bytes(record))
            self.assertEqual(
                record["signer"], {"key_id": fingerprint, "alg": "ed25519"}
            )
            agent.verify_receipt(
                record,
                allowed,
                self.work,
                principal="wasalx-dev-pull",
                namespace=agent.PULL_NAMESPACE,
            )
        second_record["receipt"]["prev_hash"] = "sha256:" + "0" * 64
        second.write_bytes(agent.json_bytes(second_record))
        with self.assertRaises(ValueError):
            agent.Outbox(self.directory, self.key)

    def test_rendered_packet_is_sealed_capped_and_report_only(self):
        identity = {field: f"/example/{field}" for field in render.PULL_PATHS}
        identity.update(mode="report", trusted_root_sha256="a" * 64)
        bundle = self.work / "package"
        render.render_pull(identity, bundle)
        seals = (bundle / "SHA256SUMS").read_text().splitlines()
        for file in (
            "scripts/release/cosign-pin.json",
            "scripts/release/installer-hosted-bundles.py",
            "scripts/installer-evidence.mjs",
        ):
            self.assertEqual(
                (bundle / file).read_bytes(), (HERE.parents[1] / file).read_bytes()
            )
            self.assertTrue(any(entry.endswith(f"  {file}") for entry in seals))
        for entry in seals:
            digest, name = entry.split("  ")
            self.assertEqual(digest, sha256((bundle / name).read_bytes()).hexdigest())
        unit = (bundle / render.PULL_SERVICE).read_text().splitlines()
        for setting in (
            "ProtectSystem=strict",
            "NoNewPrivileges=yes",
            "CPUQuota=100%",
            "MemoryMax=2G",
            "TasksMax=64",
            "IOWeight=10",
            "Nice=10",
            "TimeoutStartSec=15min",
            "LoadCredential=receipt-key:/example/receipt_key",
            "StandardError=journal",
        ):
            self.assertIn(setting, unit)
        self.assertFalse(
            any("@" in line or line.startswith("ReadWritePaths=") for line in unit)
        )
        self.assertEqual(
            json.loads((bundle / "pull-config.json").read_bytes()).keys(),
            agent.CONFIG_FIELDS,
        )
        with self.assertRaises(ValueError):
            render.render_pull({**identity, "mode": "unattended"}, self.work / "bad")


class MainPublicationTest(unittest.TestCase):
    def test_exact_green_run_and_manifest_are_required(self):
        verify = run_path(str(HERE / "seal-install.py"))["verify_main_publication"]
        implementation = run_path(str(HERE / "templates/dev-deploy.py"))
        offer = {
            "version": 1,
            "id": f"{COMMIT}-42-3",
            "commit": COMMIT,
            "tree": TREE,
            "previousCommit": MOVED,
            "run": 42,
            "attempt": 3,
            "manifestDigest": DIGEST,
            "images": PRODUCT_REFS,
        }
        run = {
            "id": 42,
            "run_attempt": 3,
            "head_sha": COMMIT,
            "head_branch": "main",
            "event": "push",
            "path": ".github/workflows/ci.yml",
            "head_repository": {"full_name": agent.REPO},
            "status": "completed",
            "conclusion": "success",
        }
        comparison = {
            "status": "ahead",
            "base_commit": {"sha": COMMIT, "commit": {"tree": {"sha": TREE}}},
        }
        direction = {"status": "ahead", "base_commit": {"sha": MOVED}}
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            api = Mock()
            api.json.side_effect = {
                "/actions/runs/42": run,
                "/actions/runs/43": run,
                f"/compare/{COMMIT}...main?per_page=1": comparison,
                f"/compare/{MOVED}...{COMMIT}?per_page=1": direction,
            }.__getitem__
            fetch = Mock(return_value=RAW)
            job = Mock()
            tier3 = Mock(return_value=dict(run, event="schedule"))
            pending = implementation["PULL"]["Pending"]
            deploy = {
                "PULL": {"require_publication_job": job, "Pending": pending},
                "fetch_manifest": fetch,
                "forward": implementation["forward"],
                "qualified_tier3_run": tier3,
                "verify_manifest": Mock(return_value=PRODUCT_REFS),
            }
            verify(api, deploy, offer, RAW, "fixture", work)
            tier3.assert_called_once_with(api, COMMIT)
            job.assert_called_once_with(api, run, COMMIT)
            fetch.reset_mock()
            job.reset_mock()
            for qualify, diagnostic in (
                (Mock(return_value=None), "Tier 3"),
                (Mock(side_effect=pending), "incomplete main CI evidence"),
            ):
                with self.assertRaisesRegex(ValueError, diagnostic):
                    verify(
                        api,
                        deploy | {"qualified_tier3_run": qualify},
                        offer,
                        RAW,
                        "fixture",
                        work,
                    )
                job.assert_not_called()
                fetch.assert_not_called()
            for field, value, coordinate in (
                ("run", 43, {"id": f"{COMMIT}-43-3"}),
                ("attempt", 4, {"id": f"{COMMIT}-42-4"}),
                ("manifestDigest", "sha256:" + "0" * 64, {}),
                ("commit", MOVED, {"id": f"{MOVED}-42-3"}),
                ("tree", MOVED, {}),
            ):
                with self.subTest(field=field):
                    fetch.reset_mock()
                    with self.assertRaises(ValueError):
                        verify(
                            api,
                            deploy,
                            {**offer, field: value, **coordinate},
                            RAW,
                            "fixture",
                            work,
                        )
                    fetch.assert_not_called()
            forged = RAW + b"\n"
            with self.assertRaisesRegex(ValueError, "publication manifest or images"):
                verify(
                    api,
                    deploy,
                    {**offer, "manifestDigest": agent.content_digest(forged)},
                    forged,
                    "fixture",
                    work,
                )
            fetch.reset_mock()
            run["conclusion"] = "failure"
            with self.assertRaisesRegex(ValueError, "run identity, result or tree"):
                verify(api, deploy, offer, RAW, "fixture", work)
            fetch.assert_not_called()
            run["conclusion"] = "success"
            direction["status"] = "behind"
            for previous in (MOVED, COMMIT):
                with (
                    self.subTest(previous=previous),
                    self.assertRaisesRegex(ValueError, "must descend"),
                ):
                    verify(
                        api,
                        deploy,
                        {**offer, "previousCommit": previous},
                        RAW,
                        "fixture",
                        work,
                    )
            fetch.assert_not_called()


class SealTest(unittest.TestCase):
    def prepare(self):
        temporary = tempfile.TemporaryDirectory(prefix="wasalx-seal-", dir="/tmp")
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name).resolve()
        kit_root = self.work / "kit"
        kit = kit_root / "scripts/dev-install"
        shutil.copytree(HERE / "templates", kit / "templates")
        for root in (kit_root, self.work / "source"):
            for name in (
                render.STAGE_CONFIG,
                render.ENV_VALIDATOR,
                *render.ARCHIVE_SOURCES,
            ):
                destination = root / name
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(render.ROOT / name, destination)
        for name in ("render.py", "seal-install.py"):
            shutil.copyfile(HERE / name, kit / name)
        self.sealer = kit / "seal-install.py"
        self.local = run_path(str(self.sealer))
        self.job = self.work / "job"
        self.staging = self.job / "staging"
        self.job.mkdir(mode=0o700)
        self.staging.mkdir(mode=0o700)
        self.source = self.work / "source"
        self.source.chmod(0o700)
        self.native_files = self.local["NATIVE_STAGE"]
        self.git("init", "-q")
        for name in (
            "render.py",
            *(f"templates/{name}" for name in (*render.SCRIPTS, *render.HOST_SCRIPTS)),
        ):
            destination = self.source / "scripts/dev-install" / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes((HERE / name).read_bytes())
        self.git("add", "scripts")
        self.git("commit", "-qm", "Candidate render kit")
        self.commit, self.tree = (
            self.git("rev-parse", "HEAD", "HEAD^{tree}").decode().splitlines()
        )
        self.output = self.work / "sealed"
        lock_directory = self.work / "lock"
        lock_directory.mkdir(mode=0o700)
        self.lock = lock_directory / "dev-step"
        self.lock.touch()
        self.key = self.work / "seal-key"
        self.pull_key = self.work / "pull-key"
        for path in (self.key, self.pull_key):
            subprocess.run(
                ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", path], check=True
            )
        self.allowed = self.work / "allowed-signers"
        self.allowed.write_bytes(
            b"wasalx-dev-pull " + self.pull_key.with_suffix(".pub").read_bytes()
        )
        manifest = RAW.replace(COMMIT.encode(), self.commit.encode()).replace(
            TREE.encode(), self.tree.encode()
        )
        offer = agent.handover(
            agent.GitHub(PublicAPI().open),
            TAG,
            COMMIT,
            TREE,
            agent.content_digest(manifest),
            PRODUCT_REFS,
        )
        outbox = self.work / "handover-outbox"
        with patch.object(agent, "stamp", return_value="2000-01-01T00:00:00Z"):
            agent.Outbox(outbox, self.pull_key).add(
                offer | {"commit": self.commit, "tree": self.tree}
            )
        self.verified = (outbox / "00000000000000000001.json").read_bytes()
        (self.job / "verified.json").write_bytes(self.verified)
        for name in self.native_files:
            (self.staging / name).write_bytes(
                manifest if name == "images-manifest.json" else b"fixture\n"
            )
        self.stage_checksums()
        original = b"[Service]\n"
        (self.job / "original-dropin.conf").write_bytes(original)
        self.host = self.work / "host-identity.json"
        identity = json.loads(
            (HERE / "fixtures/host-identity.example.json").read_bytes()
        )
        guest = self.work / "guest-identity.json"
        guest.write_bytes((HERE / "fixtures/identity.example.json").read_bytes())
        guest_data = json.loads(guest.read_bytes())
        identity.update(
            {
                "GUEST_USER": guest_data["guest_user"],
                "GUEST_HOSTNAME": guest_data["expected_hostname"],
                "GUEST_ADDRESS": guest_data["guest_address"],
                "GUEST_PORT": guest_data["guest_port"],
                "GUEST_KEY": guest_data["ssh_key"],
                "GUEST_KNOWN_HOSTS": guest_data["ssh_known_hosts"],
                "REVIEW_SUFFIX": guest_data["review_origin_suffix"],
                "PORTAL_ORIGIN": guest_data["portal_origin"],
                "IDENTITY_ORIGIN": guest_data["identity_origin"],
            }
        )
        self.record = self.work / "custody/dev-step.run"
        self.host.write_text(
            json.dumps(
                identity
                | {
                    "DEV_STEP_LOCK": str(self.lock),
                    "DISK_STATE": str(self.work),
                    "DEV_STEP_RECORD": str(self.record),
                    "ORIGINAL_SHA": sha256(original).hexdigest(),
                }
            )
        )
        self.record.parent.mkdir(mode=0o700)
        for path in (guest, self.host):
            path.chmod(0o600)
        self.args = [
            sys.executable,
            "-I",
            "-B",
            self.sealer,
            "--job",
            self.job,
            "--source",
            self.source,
            "--guest-identity",
            guest,
            "--host-identity",
            self.host,
            "--output",
            self.output,
            "--pull-allowed-signers",
            self.allowed,
            "--run-id",
            "20000101T000000Z",
            "--env-sha256",
            "e" * 64,
        ]

    def test_d1_environment_refusal_never_attempts_the_step_lock(self):
        self.prepare()
        trace = self.work / "lock-attempt"
        kit = self.sealer.parent
        runner = kit / "seal-d1.sh"
        script = (HERE / runner.name).read_text()
        boundary = "\ndev_step_flock\n"
        self.assertEqual(script.count(boundary), 1)
        runner.write_text(
            script.replace(boundary, '\ntouch "$FIXTURE_LOCK_TRACE"\ndev_step_flock\n')
        )
        guest_path = self.args[self.args.index("--guest-identity") + 1]
        guest = json.loads(guest_path.read_bytes())
        invalid_environment = self.work / "env"
        invalid_environment.touch()
        guest["original_env"] = str(invalid_environment)
        guest_path.write_text(json.dumps(guest))
        bin_dir = self.work / "bin"
        bin_dir.mkdir()
        ssh = bin_dir / "ssh"
        node = shutil.which("node")
        self.assertIsNotNone(node)
        tools = provision_fixture_guest_tools(guest, self.work, node)
        ssh.write_text(
            "#!/usr/bin/python3 -IB\n"
            "import os,sys\n"
            "script = sys.argv[-1]\n"
            'prefix = \'hostname() { printf %s "$FIXTURE_GUEST_HOSTNAME"; }; '
            'sudo() { shift; "$@"; }; \'\n'
            f"script = script.replace({str(render.GUEST_TOOLS)!r}, "
            "os.environ['FIXTURE_GUEST_TOOLS'])\n"
            "os.execv('/bin/bash',['bash','-c',prefix+script])\n"
        )
        ssh.chmod(0o700)
        result = subprocess.run(
            [
                "bash",
                runner,
                *self.args[4:-2],
                "--seal-key",
                self.key,
                "--verified-sha256",
                sha256(self.verified).hexdigest(),
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=30,
            env=os.environ
            | {
                "PATH": f"{bin_dir}:{os.environ['PATH']}",
                "DEV_STEP_LOCK": str(self.lock),
                "FIXTURE_LOCK_TRACE": str(trace),
                "FIXTURE_GUEST_HOSTNAME": guest["expected_hostname"],
                "FIXTURE_GUEST_TOOLS": shlex.quote(str(tools)),
            },
        )
        self.assertEqual(result.returncode, 75, result.stderr)
        self.assertIn("WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST", result.stderr)
        self.assertFalse(trace.exists())
        self.assertFalse(self.output.exists())

    def stage_checksums(self):
        (self.staging / "DEV-SHA256SUMS").write_text(
            "".join(
                f"{sha256((self.staging / name).read_bytes()).hexdigest()}  {name}\n"
                for name in self.native_files
            ),
            encoding="ascii",
        )

    def git(self, *args):
        return subprocess.check_output(
            [
                "git",
                "-C",
                self.source,
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.test",
                "-c",
                "commit.gpgsign=false",
                *args,
            ],
            stderr=subprocess.DEVNULL,
            env=agent.command_env(self.work)
            | {
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": "/dev/null",
                "GIT_AUTHOR_DATE": "2000-01-01T00:00:00Z",
                "GIT_COMMITTER_DATE": "2000-01-01T00:00:00Z",
            },
        )

    def invoke(self, *, descriptor="locked", key=None, digest=None):
        args = [
            *self.args,
            "--seal-key",
            key or self.key,
            "--verified-sha256",
            digest or sha256(self.verified).hexdigest(),
        ]
        options = dict(text=True, capture_output=True, timeout=30)
        with self.lock.open("rb") as lock:
            if descriptor != "unlocked":
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if descriptor == "absent":
                return subprocess.run(args, **options)
            fd = lock.fileno()
            return subprocess.run(
                [
                    "bash",
                    "-c",
                    'exec 7<&"$1"; shift; exec "$@"',
                    "fixture",
                    str(fd),
                    *args,
                ],
                pass_fds=(fd,),
                **options,
            )

    def test_guest_render_includes_each_execution_member(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        packet = Path(work.name) / "guest"
        identity = render.load_identity(HERE / "fixtures/identity.example.json")
        render.render(
            identity,
            dict(tag="20000101-000000", commit=COMMIT, tree=TREE, env_sha256="e" * 64),
            packet,
        )
        for name in (
            "guest-run.py",
            "transfer.sh",
            "guard-closed.py",
            "old-held-readback.py",
        ):
            with self.subTest(name=name):
                self.assertTrue((packet / name).is_file())
                digest = sha256((packet / name).read_bytes()).hexdigest()
                self.assertIn(
                    f"{digest}  {name}",
                    (packet / "SHA256SUMS").read_text().splitlines(),
                )

    def test_seal_stages_the_rendered_checks_and_transfer(self):
        self.prepare()
        result = self.invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        for name in ("transfer.sh", "guard-closed.py", "old-held-readback.py"):
            with self.subTest(name=name):
                guest = (self.output / "guest" / name).read_bytes()
                self.assertEqual((self.output / "staging" / name).read_bytes(), guest)
                digest = sha256(guest).hexdigest()
                self.assertIn(
                    f"{digest}  {name}",
                    (self.output / "staging/DEV-SHA256SUMS").read_text().splitlines(),
                )

    def test_seal_binds_runner_to_rendered_guest_entry(self):
        self.prepare()
        result = self.invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(
            "export GUEST_RUN_SCRIPT=/var/lib/wasalx-dev-install/20000101-000000/guest-run.py",
            (self.output / "host/host.env").read_text().splitlines(),
        )

    def test_seal_binds_the_installed_host_entries(self):
        self.prepare()
        result = self.invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        host, staging = self.output / "host", self.output / "staging"
        env = (host / "host.env").read_text().splitlines()
        self.assertFalse(any(line.startswith("export NATIVE_DRIVER=") for line in env))
        for variable, name in (
            (None, "native-driver.py"),
            ("ENGINE_FREE", "engine-free.py"),
            ("POWEROFF_HELPER", "qmp-poweroff.py"),
        ):
            with self.subTest(entry=variable):
                path = host / name
                if variable is not None:
                    self.assertIn(f"export {variable}={path}", env)
                self.assertEqual(path.stat().st_mode & 0o777, 0o700)
                self.assertEqual(path.read_bytes(), (staging / name).read_bytes())
                digest = sha256(path.read_bytes()).hexdigest()
                self.assertIn(f"{digest}  {name}", (host / "SHA256SUMS").read_text())
                self.assertIn(
                    f"{digest}  {name}", (staging / "DEV-SHA256SUMS").read_text()
                )
        digest = sha256((host / "qmp-poweroff.py").read_bytes()).hexdigest()
        self.assertIn(f"export POWEROFF_SHA={digest}", env)

    def test_rendered_guard_refuses_changed_rules(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "guest"
            identity = render.load_identity(HERE / "fixtures/identity.example.json")
            render.render(
                identity,
                dict(
                    tag="20000101-000000", commit=COMMIT, tree=TREE, env_sha256="e" * 64
                ),
                path,
            )
            guard = run_path(str(path / "guard-closed.py"))
        rules = {
            "nftables": [{"chain": {"hook": "output"}}, {"chain": {"hook": "forward"}}]
        }
        raw = json.dumps(rules).encode()
        with (
            patch("socket.gethostname", return_value=identity["expected_hostname"]),
            patch("subprocess.run"),
            patch("subprocess.check_output", return_value=raw) as nft,
        ):
            guard["GUARD"]["guard_sha256"] = guard["rule_digest"](raw)
            guard["verify_guard"]()
            rules["nftables"][0]["chain"]["policy"] = "accept"
            nft.return_value = json.dumps(rules).encode()
            with self.assertRaisesRegex(ValueError, "differs"):
                guard["verify_guard"]()
            nft.return_value = b'{"nftables":[]}'
            with self.assertRaisesRegex(ValueError, "cover output and forwarding"):
                guard["verify_guard"]()

    def test_every_guest_stage_requires_explicit_dev_target(self):
        runner = run_path(str(HERE / "templates/guest-run.py"))
        command = runner["stage_command"]
        for stage in (
            "preflight",
            "verify-hosted",
            "preload-hosted",
            "admit-hosted",
            "replace",
            "smoke",
        ):
            with self.subTest(stage=stage):
                argv = command(stage, "/fixture/full.env", "fixture")
                self.assertEqual(
                    argv[2:],
                    [
                        stage,
                        "--env-file",
                        "/fixture/full.env",
                        "--project-name",
                        "fixture",
                        "--target",
                        "dev",
                    ],
                )
                with self.assertRaises(ValueError):
                    command(stage, "/fixture/full.env", "fixture", "--target", "stg")

    def test_d1_handover_creates_native_packets_and_a_signed_seal(self):
        self.prepare()
        result = self.invoke()
        self.assertEqual(
            (result.returncode, result.stdout), (0, "STAGED/SEALED\n"), result.stderr
        )
        seal = json.loads((self.output / "seal.json").read_bytes())
        self.assertEqual(
            (seal["status"], seal["tag"], seal["commit"], seal["tree"]),
            ("STAGED/SEALED", TAG, self.commit, self.tree),
        )
        self.assertEqual(
            seal["receipt"]["prev_hash"], agent.content_digest(self.verified)
        )
        allowed = self.work / "seal-allowed"
        allowed.write_bytes(
            b"wasalx-dev-seal " + self.key.with_suffix(".pub").read_bytes()
        )
        agent.verify_receipt(
            seal,
            allowed,
            self.work,
            principal="wasalx-dev-seal",
            namespace="wasalx-dev-seal",
        )
        for name in ("guest", "host", "staging", "evidence"):
            directory = self.output / name
            sums = "DEV-SHA256SUMS" if name == "staging" else "SHA256SUMS"
            self.assertEqual(
                seal["sha256"][name],
                sha256((directory / sums).read_bytes()).hexdigest(),
            )
            subprocess.run(
                ["sha256sum", "-c", "--strict", "--quiet", sums],
                cwd=directory,
                check=True,
            )
        host_env = (self.output / "host/host.env").read_text().splitlines()
        self.assertIn(f"export STAGING={self.output}/staging", host_env)
        self.assertIn(f"export GUEST_PACKET_SHA256={seal['sha256']['guest']}", host_env)
        self.assertEqual(
            (self.output / "guest/images-manifest.json").read_bytes(),
            (self.staging / "images-manifest.json").read_bytes(),
        )
        (bundle_head,) = subprocess.check_output(
            ["git", "bundle", "list-heads", self.output / "guest/source.bundle"],
            text=True,
        ).splitlines()
        self.assertEqual(bundle_head, f"{self.commit} HEAD")
        self.assertEqual(
            (self.output / "host/overlay-action.sh").read_bytes(),
            (self.output / "staging/overlay-action.sh").read_bytes(),
        )
        self.assertIn(
            f"{seal['sha256']['original_dropin']}  original-dropin.conf",
            (self.output / "host/SHA256SUMS").read_text().splitlines(),
        )
        self.assertNotEqual(self.invoke().returncode, 0)
        self.assertEqual(
            (self.output / "seal.json").read_bytes(), agent.json_bytes(seal)
        )

    def reject_case(self, case):
        match case:
            case "fd absent":
                return self.invoke(descriptor="absent")
            case "fd unlocked":
                return self.invoke(descriptor="unlocked")
            case "unresolved run":
                marker = self.lock.stat()
                self.record.write_text(
                    json.dumps(
                        {
                            "run_id": "20000101T000001Z",
                            "step": "install",
                            "started_at": "2000-01-01T00:00:00Z",
                            "claim": "1" * 32,
                            "lock_device": marker.st_dev,
                            "lock_inode": marker.st_ino,
                        }
                    ),
                    encoding="ascii",
                )
            case "release manifest":
                manifest = self.staging / "images-manifest.json"
                manifest.write_bytes(manifest.read_bytes() + b"\n")
                self.stage_checksums()
            case "original drop-in":
                (self.job / "original-dropin.conf").write_bytes(b"[Service]\nNice=5\n")
            case "host identity mode":
                self.host.chmod(0o640)
            case "guest identity mode":
                (self.work / "guest-identity.json").chmod(0o640)
            case "output parent mode":
                self.work.chmod(0o750)
            case "job mode":
                self.job.chmod(0o750)
            case "staging mode":
                self.staging.chmod(0o750)
            case "source mode":
                self.source.chmod(0o750)
            case "allowed signers mode":
                self.allowed.chmod(0o664)
            case "lease receipt mode":
                receipt = self.work / "lease.raw"
                receipt.write_bytes(b"fixture lease\n")
                receipt.chmod(0o664)
                identity = json.loads(self.host.read_bytes())
                identity["LEASE_RECEIPT_SHA256S"] = [
                    sha256(receipt.read_bytes()).hexdigest()
                ]
                self.host.write_text(json.dumps(identity))
                self.args += ["--lease-receipt", receipt]
            case "noncanonical job":
                alias = self.work / "alias"
                alias.symlink_to(self.work, target_is_directory=True)
                self.args += ["--job", alias / self.job.name]
            case "seal key mode":
                self.key.chmod(0o640)
            case "same signing key":
                return self.invoke(key=self.pull_key)
            case "installed kit":
                template = self.sealer.parent / "templates/dispatch.py"
                template.write_bytes(
                    template.read_bytes() + b"\n# local fixture change\n"
                )
            case "canonical handover":
                raw = self.verified + b"\n"
                (self.job / "verified.json").write_bytes(raw)
                return self.invoke(digest=sha256(raw).hexdigest())
            case "handover signature":
                record = json.loads(self.verified)
                wrong = agent.sign_receipt(
                    {k: v for k, v in record.items() if k != "signature"},
                    self.key,
                    self.work,
                )
                raw = agent.json_bytes(record | {"signature": wrong["signature"]})
                (self.job / "verified.json").write_bytes(raw)
                return self.invoke(digest=sha256(raw).hexdigest())
            case "handover schema":
                record = json.loads(self.verified)
                del record["signature"]
                raw = agent.json_bytes(
                    agent.sign_receipt(
                        record | {"source": "operator"}, self.pull_key, self.work
                    )
                )
                (self.job / "verified.json").write_bytes(raw)
                return self.invoke(digest=sha256(raw).hexdigest())
            case "handover digest":
                return self.invoke(digest="0" * 64)
            case "stage checksums":
                (self.staging / "images-manifest.json").write_bytes(
                    b"changed after staging\n"
                )
            case "candidate commit":
                self.git(
                    "commit",
                    "--allow-empty",
                    "-qm",
                    "Different candidate on the same tree",
                )
            case _:
                raise AssertionError(case)
        return self.invoke()

    def test_refusal_keeps_packet_unpublished(self):
        lock_holds = {
            "fd absent": "HOLD_DEV_STEP_DESCRIPTOR",
            "fd unlocked": "HOLD_DEV_STEP_DESCRIPTOR",
            "unresolved run": "HOLD_DEV_STEP_UNRESOLVED run_id=20000101T000001Z",
        }
        for case in (
            *lock_holds,
            "release manifest",
            "original drop-in",
            "seal key mode",
            "same signing key",
            "installed kit",
            "canonical handover",
            "handover signature",
            "handover digest",
            "stage checksums",
            "candidate commit",
            "host identity mode",
            "guest identity mode",
            "output parent mode",
            "job mode",
            "staging mode",
            "source mode",
            "allowed signers mode",
            "lease receipt mode",
            "noncanonical job",
            "handover schema",
        ):
            with self.subTest(case=case):
                self.prepare()
                result = self.reject_case(case)
                if case in lock_holds:
                    self.assertEqual(
                        (result.returncode, result.stdout),
                        (75, lock_holds[case] + "\n"),
                        result.stderr,
                    )
                else:
                    marker = (
                        "HOLD_DEV_SEAL_KEY_CUSTODY"
                        if case == "seal key mode"
                        else "HOLD_DEV_INSTALL_SEAL: invalid or incomplete D1 inputs"
                    )
                    self.assertEqual(
                        (result.returncode, result.stderr),
                        (1, marker + "\n"),
                        result.stdout,
                    )
                self.assertFalse(self.output.exists())
                self.assertFalse((self.output / "seal.json").exists())

    def test_publish_refuses_replacement_and_reports_visible_packet_after_sync_failure(
        self,
    ):
        self.prepare()
        packet = self.work / "temporary-packet"
        packet.mkdir()
        (packet / "seal.json").write_bytes(b"fixture")
        publish = self.local["publish_packet"]
        with (
            patch.object(self.local["ctypes"], "CDLL", return_value=object()),
            self.assertRaisesRegex(OSError, "no-replace rename unavailable"),
        ):
            publish(packet, self.output)
        self.output.mkdir()
        with self.assertRaises(FileExistsError):
            publish(packet, self.output)
        self.assertEqual(list(self.output.iterdir()), [])
        self.assertTrue((packet / "seal.json").exists())
        self.output.rmdir()
        stderr = io.StringIO()
        sync = Mock(side_effect=OSError("fixture fsync failure"))
        with (
            patch.dict(self.local["DISK"], {"sync_dir": sync}),
            redirect_stderr(stderr),
        ):
            self.assertEqual(publish(packet, self.output), 1)
        sync.assert_called_once_with(self.work)
        self.assertEqual(stderr.getvalue(), "HOLD_DEV_INSTALL_SEAL_PARENT_FSYNC\n")
        self.assertEqual((self.output / "seal.json").read_bytes(), b"fixture")

    def test_packet_readback_refuses_a_checksum_mismatch(self):
        self.prepare()
        (self.job / "SHA256SUMS").write_text(
            f"{'0' * 64}  verified.json\n", encoding="ascii"
        )
        with self.assertRaises(subprocess.CalledProcessError):
            self.local["verify_packet"](self.job, "SHA256SUMS")

    def test_sealer_propagates_a_sync_hold_after_publishing(self):
        self.prepare()
        sync = self.local["DISK"]["sync_dir"]

        def fail_parent_sync(path):
            if path == self.work:
                raise OSError("fixture sync failure")
            sync(path)

        args = [
            *self.args[3:],
            "--seal-key",
            self.key,
            "--verified-sha256",
            sha256(self.verified).hexdigest(),
        ]
        stderr, stdout = io.StringIO(), io.StringIO()
        original_umask = os.umask(0o077)
        try:
            with (
                patch("sys.argv", list(map(str, args))),
                patch.dict(os.environ),
                patch.dict(self.local["HOST"], {"dev_step": Mock(return_value=None)}),
                patch.dict(self.local["DISK"], {"sync_dir": fail_parent_sync}),
                redirect_stderr(stderr),
                redirect_stdout(stdout),
            ):
                self.assertEqual(self.local["main"](), 1)
        finally:
            os.umask(original_umask)
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(stderr.getvalue(), "HOLD_DEV_INSTALL_SEAL_PARENT_FSYNC\n")
        self.assertTrue((self.output / "seal.json").is_file())


LIVE_COMMAND = "python3 -I -B scripts/dev-install/test_pull_agent.py --live"


class LiveParser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(
            2,
            f"command={LIVE_COMMAND} exit=2 reason=invalid or missing CLI arguments\n",
        )


def live():
    parser = LiveParser(
        description="Exercise exact PR tooling against a public main publication."
    )
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--cosign", required=True)
    parser.add_argument("--trust", type=Path, required=True)
    args = parser.parse_args()
    command, reason = (
        "git rev-parse HEAD HEAD^{tree}",
        "cannot read the checked-out PR commit and tree",
    )
    exit_code = 1
    try:
        source = subprocess.check_output(
            command.split(), text=True, stderr=subprocess.DEVNULL, timeout=10
        ).splitlines()
        command, reason = LIVE_COMMAND, "live tooling is not the exact PR commit"
        if len(source) != 2 or source[0] != args.candidate:
            raise ValueError
        agent.TOOLS = HERE
        api = agent.GitHub()
        reason = "anonymous API did not bind the exact PR tree"
        candidate = api.json(f"/commits/{agent.object_sha(args.candidate)}")
        if [candidate["sha"], candidate["commit"]["tree"]["sha"]] != source:
            raise ValueError
        reason = "cannot read or validate the main publication manifest"
        manifest_bytes = args.manifest.read_bytes()
        commit = agent.object_sha(json.loads(manifest_bytes)["commit"])
        reason = "anonymous API did not bind the publication to main"
        tree = agent.main_tree(api, commit)
        reason = "cannot prepare the pinned Sigstore root"
        trust_sha = sha256(args.trust.read_bytes()).hexdigest()
        command, reason = (
            "node scripts/dev-install/pull-verify.mjs",
            "cannot verify the main publication signatures",
        )
        refs = json.loads(
            subprocess.check_output(
                [
                    "node",
                    HERE / "pull-verify.mjs",
                    args.manifest,
                    commit,
                    tree,
                    args.cosign,
                    args.trust,
                    trust_sha,
                    "--staged",
                ],
                stdin=subprocess.DEVNULL,
                env=agent.command_env(args.manifest.parent),
                timeout=300,
            )
        )
        command, reason = (
            LIVE_COMMAND,
            "cannot validate the publication's Compose image references",
        )
        compose = agent.compose_refs(api, commit, refs)
        print(
            f"PR_TOOLING={args.candidate} SIGNED_MAIN_PUBLICATION={commit} PRODUCT={len(refs)} COMPOSE={len(compose)} ANONYMOUS_API_GHCR_SIGSTORE=PASS"
        )
        return 0
    except subprocess.CalledProcessError as error:
        exit_code = error.returncode if error.returncode > 0 else 128 - error.returncode
    except subprocess.TimeoutExpired:
        exit_code = 124
        reason += " (command deadline expired)"
    except HTTPError as error:
        reason += f" (HTTP {error.code})"
    except agent.RateLimit:
        reason += " (anonymous GitHub API rate limit)"
    except (URLError, TimeoutError):
        reason += " (network request failed or timed out)"
    except OSError as error:
        reason += f" (OS error {error.errno})"
    except (agent.Pending, ValueError, TypeError, KeyError):
        pass
    print(f"command={command} exit={exit_code} reason={reason}", file=sys.stderr)
    return exit_code


if __name__ == "__main__":
    if "--live" in sys.argv:
        sys.exit(live())
    else:
        unittest.main()
